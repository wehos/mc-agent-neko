import test from 'node:test';
import assert from 'node:assert/strict';
import { WSMessageServer } from '../src/websocket/ws_server.js';

function makeFakeClient() {
    const sent = [];
    const ws = {
        readyState: 1,
        OPEN: 1,
        send(raw) {
            sent.push(JSON.parse(raw));
        },
    };
    return { ws, sent };
}

function makeFakeAgent({ missionEnabled = true } = {}) {
    const submitted = [];
    const responded = [];
    const agent = {
        name: 'NekoTest',
        _missionEnabled: missionEnabled,
        supervised_skill: false,
        bot: {
            entity: { position: { x: 0, y: 64, z: 0 } },
            inventory: { items: () => [{ name: 'oak_log', count: 4 }] },
            chat() {},
        },
        adminMission: {
            submit(payload) {
                submitted.push(payload);
            },
        },
        respondFunc(sender, msg) {
            responded.push({ sender, msg });
        },
    };
    return { agent, submitted, responded };
}

test('WS task frame without requestKey keeps legacy behavior unchanged', () => {
    const server = new WSMessageServer(0);
    const { agent, submitted } = makeFakeAgent({ missionEnabled: true });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    server.handleMessage({ type: 'task', task: 'chop 3 trees', task_id: 'legacy-1' }, ws);
    server.handleMessage({ type: 'task', task: 'chop 3 trees', task_id: 'legacy-2' }, ws);

    assert.equal(submitted.length, 2);
    assert.deepEqual(submitted.map((s) => s.taskId), ['legacy-1', 'legacy-2']);
    assert.equal(sent.some((m) => m.type === 'task_accepted' || m.type === 'task_status'), false);
});

test('WS task frame with requestKey enforces goalHash idempotency and attach-on-retry', () => {
    const server = new WSMessageServer(0);
    const { agent, submitted } = makeFakeAgent({ missionEnabled: true });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    // 1. First submission accepts and dispatches once
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        task_id: 't-100',
        requestKey: 'rk-iron-1',
    }, ws);

    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].text, 'mine 5 iron ore');
    assert.equal(submitted[0].taskId, 't-100');
    assert.equal(submitted[0].requestKey, 'rk-iron-1');

    const accepted = sent.find((m) => m.type === 'task_accepted');
    assert.ok(accepted, 'should emit task_accepted');
    assert.equal(accepted.requestKey, 'rk-iron-1');
    assert.equal(accepted.task_id, 't-100');
    assert.equal(typeof server.runId, 'string');
    assert.ok(server.runId.length > 0);
    assert.equal(accepted.run_id, server.runId);
    assert.equal(accepted.cursor, 1);
    assert.equal(accepted.goal_hash, server.goalHash('mine 5 iron ore'));

    // 2. Duplicate submission with same requestKey + same goal converts to status/attach without re-running
    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: '  mine 5 iron ore  ',
        task_id: 't-101',
        requestKey: 'rk-iron-1',
    }, ws);

    assert.equal(submitted.length, 1, 'must NOT re-run task on duplicate requestKey');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'task_status');
    assert.equal(sent[0].attached, true);
    assert.equal(sent[0].replayed, true);
    assert.equal(sent[0].status, 'running');
    assert.equal(sent[0].task_id, 't-100');
    assert.equal(sent[0].run_id, server.runId);
    assert.equal(sent[0].cursor, 1);

    // 3. Same requestKey + different goal is rejected with REQUEST_KEY_CONFLICT
    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'build a castle',
        task_id: 't-102',
        requestKey: 'rk-iron-1',
    }, ws);

    assert.equal(submitted.length, 1, 'conflict must NOT re-run task');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'error');
    assert.equal(sent[0].code, 'REQUEST_KEY_CONFLICT');
    assert.equal(sent[0].requestKey, 'rk-iron-1');
    assert.notEqual(sent[0].existing_goal_hash, sent[0].goal_hash);

    // 4. After completion, retrying same requestKey returns terminal task_status with result
    sent.length = 0;
    server.finishMission('t-100', 'ok', '挖到了5个铁矿', { verified: true, requestKey: 'rk-iron-1' });
    const finished = sent.find((m) => m.type === 'task_finished');
    assert.ok(finished);
    assert.equal(finished.outcome_kind, 'completed');
    assert.equal(finished.requestKey, 'rk-iron-1');

    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        requestKey: 'rk-iron-1',
    }, ws);

    assert.equal(submitted.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'task_status');
    assert.equal(sent[0].status, 'ok');
    assert.equal(sent[0].outcome_kind, 'completed');
    assert.ok(sent[0].result);
    assert.equal(sent[0].result.cursor, finished.cursor);
});

test('monotonic run_id + cursor event stream supports reconnect resume, dedup, and run_changed detection', () => {
    const server = new WSMessageServer(0);
    const { agent } = makeFakeAgent({ missionEnabled: false });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    const initialRunId = server.runId;
    assert.equal(typeof initialRunId, 'string');
    assert.match(initialRunId, /^run-[a-f0-9]+-1$/);

    server.broadcast({ type: 'log', message: 'step 1' });
    server.broadcast({ type: 'log', message: 'step 2' });
    server.broadcast({ type: 'alert', message: 'low hp' });

    assert.equal(sent.length, 3);
    assert.deepEqual(sent.map((e) => e.run_id), [initialRunId, initialRunId, initialRunId]);
    assert.deepEqual(sent.map((e) => e.cursor), [1, 2, 3]);

    // Client reconnects after cursor 1 → receives only cursors 2 and 3 (deduped)
    const reconnectClient = makeFakeClient();
    server.handleReconnection(reconnectClient.ws, { run_id: initialRunId, after_cursor: 1 });
    assert.equal(reconnectClient.sent.length, 1);
    const replay = reconnectClient.sent[0];
    assert.equal(replay.type, 'events_replay');
    assert.equal(replay.run_id, initialRunId);
    assert.equal(replay.run_changed, false);
    assert.equal(replay.gap, false);
    assert.deepEqual(replay.events.map((e) => e.cursor), [2, 3]);
    assert.equal(replay.next_cursor, 3);

    // Explicit resume_events message at latest cursor returns empty list (no duplicates)
    reconnectClient.sent.length = 0;
    server.handleMessage({ type: 'resume_events', run_id: initialRunId, after_cursor: 3 }, reconnectClient.ws);
    assert.equal(reconnectClient.sent.length, 1);
    assert.equal(reconnectClient.sent[0].events.length, 0);
    assert.equal(reconnectClient.sent[0].next_cursor, 3);

    // Starting a new run strictly advances run_id and resets cursor
    const newRunId = server.startNewRun();
    assert.notEqual(newRunId, initialRunId);
    assert.match(newRunId, /^run-[a-f0-9]+-2$/);
    server.broadcast({ type: 'log', message: 'fresh run event' });

    reconnectClient.sent.length = 0;
    server.handleMessage({ type: 'resume_events', run_id: initialRunId, after_cursor: 3 }, reconnectClient.ws);
    assert.equal(reconnectClient.sent[0].run_changed, true);
    assert.equal(reconnectClient.sent[0].run_id, newRunId);
    assert.equal(reconnectClient.sent[0].gap, true);
    assert.deepEqual(reconnectClient.sent[0].events.map((e) => e.cursor), [1]);
});

test('task_finished distinguishes outcome_kind reported vs completed with run_id and cursor', () => {
    const server = new WSMessageServer(0);
    const { agent } = makeFakeAgent({ missionEnabled: false });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    // 1. Legacy chat-loop self-report → outcome_kind: 'reported'
    server.injectMessage('say hi', 'chat-1');
    server.markChatTaskComplete('Hi there, done!');
    const chatFrame = sent.find((m) => m.type === 'task_finished' && m.task_id === 'chat-1');
    assert.ok(chatFrame);
    assert.equal(chatFrame.outcome_kind, 'reported');
    assert.equal(chatFrame.run_id, server.runId);
    assert.ok(Number.isInteger(chatFrame.cursor) && chatFrame.cursor > 0);

    // 2. Mission end from LLM !endGoal (unverified) → outcome_kind: 'reported'
    server.beginMissionTask('chop wood', 'm-1', 'ws');
    server.finishMission('m-1', 'ok', '砍完了');
    const missionReported = sent.find((m) => m.type === 'task_finished' && m.task_id === 'm-1');
    assert.ok(missionReported);
    assert.equal(missionReported.outcome_kind, 'reported');
    assert.equal(missionReported.run_id, server.runId);
    assert.ok(missionReported.cursor > chatFrame.cursor);

    // 3. Verified mission end → outcome_kind: 'completed'
    server.beginMissionTask('craft pickaxe', 'm-2', 'ws');
    server.finishMission('m-2', 'ok', '已核验背包有石镐', { verified: true });
    const missionCompleted = sent.find((m) => m.type === 'task_finished' && m.task_id === 'm-2');
    assert.ok(missionCompleted);
    assert.equal(missionCompleted.outcome_kind, 'completed');
    assert.ok(missionCompleted.cursor > missionReported.cursor);

    // 4. Eval verifier completion with numeric score → outcome_kind: 'completed'
    // Reset mission dedup timestamp to simulate non-mission eval completion
    server._missionJustEndedAt = 0;
    server.onTaskCompleted({ message: 'Goal verified', score: 1, task_id: 'eval-1' });
    const evalFrame = sent.find((m) => m.type === 'task_finished' && m.task_id === 'eval-1');
    assert.ok(evalFrame);
    assert.equal(evalFrame.outcome_kind, 'completed');
    assert.ok(evalFrame.cursor > missionCompleted.cursor);

    // 5. ackDuplicateTask → outcome_kind: 'reported' + run_id + cursor
    server.ackDuplicateTask('dup-1', 'duplicate ignored');
    const dupFrame = sent.find((m) => m.type === 'task_finished' && m.task_id === 'dup-1');
    assert.ok(dupFrame);
    assert.equal(dupFrame.status, 'duplicate');
    assert.equal(dupFrame.outcome_kind, 'reported');
    assert.equal(dupFrame.run_id, server.runId);
    assert.ok(dupFrame.cursor > evalFrame.cursor);
});

test('ackDuplicateTask finalizes delegation record via task_id lookup so retrying same requestKey returns terminal status', () => {
    const server = new WSMessageServer(0);
    const { agent, submitted } = makeFakeAgent({ missionEnabled: true });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    // Active mission currently owns currentTask/currentTaskId/currentRequestKey
    server.beginMissionTask('chop wood', 'active-task-1', 'chat', 'rk-active-1');

    // 1. Incoming delegated task with explicit task_id gets accepted as running, then dropped by AdminMission._registerDrop
    //    which only passes (taskId, reason) to ackDuplicateTask (without opts.requestKey).
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        task_id: 'drop-task-1',
        requestKey: 'rk-dropped-1',
    }, ws);
    assert.equal(submitted.length, 1);

    sent.length = 0;
    const dropReason = '机器人正在执行玩家在游戏内下达的指令「chop wood」，暂不接受新的管理指令。';
    server.ackDuplicateTask('drop-task-1', dropReason);

    const droppedFrame = sent.find((m) => m.type === 'task_finished' && m.task_id === 'drop-task-1');
    assert.ok(droppedFrame, 'should broadcast terminal task_finished frame for dropped task');
    assert.equal(droppedFrame.status, 'duplicate');
    assert.equal(droppedFrame.outcome_kind, 'reported');
    assert.equal(droppedFrame.requestKey, 'rk-dropped-1');
    assert.equal(droppedFrame.message, dropReason);

    // Active mission bookkeeping must remain untouched
    assert.equal(server.currentTaskId, 'active-task-1');
    assert.equal(server.currentRequestKey, 'rk-active-1');

    // Retrying with the same requestKey + goal returns finalized status and terminal result (never stuck in running / null)
    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        requestKey: 'rk-dropped-1',
    }, ws);

    assert.equal(submitted.length, 1, 'retry must NOT re-dispatch dropped task');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'task_status');
    assert.equal(sent[0].attached, true);
    assert.equal(sent[0].replayed, true);
    assert.equal(sent[0].status, 'duplicate');
    assert.equal(sent[0].outcome_kind, 'reported');
    assert.equal(sent[0].message, dropReason);
    assert.ok(sent[0].result, 'terminal result must be populated');
    assert.equal(sent[0].result.cursor, droppedFrame.cursor);
    assert.equal(sent[0].result.requestKey, 'rk-dropped-1');

    // 2. Delegated task without explicit task_id (synthesized as req-<requestKey>) also finalizes via lookup
    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'smelt iron',
        requestKey: 'rk-dropped-auto',
    }, ws);
    const autoTaskId = submitted[1].taskId;
    assert.equal(autoTaskId, 'req-rk-dropped-auto');

    sent.length = 0;
    server.ackDuplicateTask(autoTaskId, '相同指令已在执行中，请勿重发。');
    const autoDropped = sent.find((m) => m.type === 'task_finished' && m.task_id === autoTaskId);
    assert.ok(autoDropped);
    assert.equal(autoDropped.requestKey, 'rk-dropped-auto');

    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'smelt iron',
        requestKey: 'rk-dropped-auto',
    }, ws);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'task_status');
    assert.equal(sent[0].status, 'duplicate');
    assert.equal(sent[0].result.cursor, autoDropped.cursor);
    assert.equal(sent[0].message, '相同指令已在执行中，请勿重发。');
});

test('restarted WSMessageServer gets a distinct run_id so reconnecting clients with old cursor receive new alerts', () => {
    const server1 = new WSMessageServer(0);
    for (let i = 1; i <= 10; i++) {
        server1.broadcast({ type: 'log', message: `old-process event ${i}` });
    }
    const oldRunId = server1.runId;
    assert.equal(server1.cursor, 10);

    // Simulate process restart with a brand new WSMessageServer instance
    const server2 = new WSMessageServer(0);
    assert.notEqual(server2.runId, oldRunId, 'restarted server must have a distinct run_id');
    server2.broadcast({ type: 'alert', message: 'creeper behind you' });
    assert.equal(server2.cursor, 1);

    // 1. Direct getEventsAfter with old server's run_id and cursor 10
    const page = server2.getEventsAfter({ run_id: oldRunId, after_cursor: 10 });
    assert.equal(page.run_changed, true);
    assert.equal(page.gap, true);
    assert.equal(page.run_id, server2.runId);
    assert.equal(page.requested_run_id, oldRunId);
    assert.equal(page.after_cursor, 0);
    assert.equal(page.next_cursor, 1);
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].type, 'alert');
    assert.equal(page.events[0].message, 'creeper behind you');
    assert.equal(page.events[0].run_id, server2.runId);
    assert.equal(page.events[0].cursor, 1);

    // 2. resume_events over WS message path
    const reconnectClient = makeFakeClient();
    server2.handleMessage({ type: 'resume_events', run_id: oldRunId, after_cursor: 10 }, reconnectClient.ws);
    assert.equal(reconnectClient.sent.length, 1);
    const replay = reconnectClient.sent[0];
    assert.equal(replay.type, 'events_replay');
    assert.equal(replay.run_changed, true);
    assert.equal(replay.gap, true);
    assert.equal(replay.run_id, server2.runId);
    assert.equal(replay.events.length, 1);
    assert.equal(replay.events[0].message, 'creeper behind you');

    // 3. handleReconnection path (used by WS upgrade query params)
    reconnectClient.sent.length = 0;
    server2.handleReconnection(reconnectClient.ws, { run_id: oldRunId, after_cursor: 10 });
    assert.equal(reconnectClient.sent.length, 1);
    assert.equal(reconnectClient.sent[0].run_changed, true);
    assert.equal(reconnectClient.sent[0].gap, true);
    assert.equal(reconnectClient.sent[0].events.length, 1);
    assert.equal(reconnectClient.sent[0].events[0].message, 'creeper behind you');
});

test('getEventsAfter reports gap=true for after_cursor=0 when event buffer overflows, and gap=false before overflow', () => {
    const server = new WSMessageServer(0);
    const runId = server.runId;

    // Before buffer overflow (<= 512 events): after_cursor=0 has oldest=1, so gap must be false
    for (let i = 1; i <= 10; i++) {
        server.broadcast({ type: 'log', message: `evt ${i}` });
    }
    const beforeOverflow = server.getEventsAfter({ run_id: runId, after_cursor: 0, limit: 64 });
    assert.equal(beforeOverflow.run_changed, false);
    assert.equal(beforeOverflow.gap, false);
    assert.equal(beforeOverflow.events[0].cursor, 1);

    // Emit more events so total > 512 and oldest retained cursor > 1
    for (let i = 11; i <= 520; i++) {
        server.broadcast({ type: 'log', message: `evt ${i}` });
    }
    assert.equal(server.cursor, 520);

    // Same run_id with after_cursor=0 must report gap=true because cursors 1..8 were evicted
    const afterOverflow = server.getEventsAfter({ run_id: runId, after_cursor: 0, limit: 64 });
    assert.equal(afterOverflow.run_changed, false);
    assert.equal(afterOverflow.gap, true);
    assert.equal(afterOverflow.events[0].cursor, 9);

    // Also verify via handleReconnection / resume_events WS paths
    const client = makeFakeClient();
    server.handleReconnection(client.ws, { run_id: runId, after_cursor: 0 });
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0].type, 'events_replay');
    assert.equal(client.sent[0].run_changed, false);
    assert.equal(client.sent[0].gap, true);
    assert.equal(client.sent[0].events[0].cursor, 9);

    // Exact boundary: after_cursor=8 expects cursor 9 (oldest retained) -> gap must be false
    const atBoundary = server.getEventsAfter({ run_id: runId, after_cursor: 8, limit: 64 });
    assert.equal(atBoundary.run_changed, false);
    assert.equal(atBoundary.gap, false);
    assert.equal(atBoundary.events[0].cursor, 9);
});

test('legacy chat-loop completion does not inherit or finalize a newer delegated task requestKey', () => {
    const server = new WSMessageServer(0);
    const { agent } = makeFakeAgent({ missionEnabled: false });
    server.agent = agent;
    const { ws, sent } = makeFakeClient();
    server.clients.add(ws);

    // 1. Legacy task A (no requestKey) is injected first while MC_ADMIN_MISSION=0
    server.handleMessage({
        type: 'task',
        task: 'say hello',
        task_id: 'legacy-a',
    }, ws);

    // 2. While A is still running, delegated task B (with requestKey) is injected
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        task_id: 'task-b',
        requestKey: 'key-b',
    }, ws);

    assert.equal(server._delegations.get('key-b')?.status, 'running');
    assert.equal(server.currentTaskId, 'task-b');
    assert.equal(server.currentRequestKey, 'key-b');

    // 3. Legacy task A completes first via markChatTaskComplete() (FIFO shifts 'legacy-a')
    sent.length = 0;
    server.markChatTaskComplete('Hello from legacy A!');

    const legacyFrame = sent.find((m) => m.type === 'task_finished');
    assert.ok(legacyFrame, 'legacy task A should emit task_finished');
    assert.equal(legacyFrame.task_id, 'legacy-a');
    assert.equal(legacyFrame.requestKey ?? null, null, 'unmapped legacy task must NOT inherit key-b');

    // B's delegation record must still be running and untouched
    const entryB = server._delegations.get('key-b');
    assert.ok(entryB);
    assert.equal(entryB.status, 'running');
    assert.equal(entryB.terminalFrame, null);
    assert.equal(server.currentTaskId, 'task-b');
    assert.equal(server.currentRequestKey, 'key-b');

    // 4. Retrying key-b still returns running status (not prematurely finalized with A's reply)
    sent.length = 0;
    server.handleMessage({
        type: 'task',
        task: 'mine 5 iron ore',
        requestKey: 'key-b',
    }, ws);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'task_status');
    assert.equal(sent[0].status, 'running');
    assert.equal(sent[0].result, null);

    // 5. When B actually completes, its delegation record finalizes cleanly
    sent.length = 0;
    server.onTaskCompleted({
        status: 'ok',
        outcome_kind: 'reported',
        message: 'Finished mining 5 iron ore',
        score: null,
        task_id: 'task-b',
    });
    const frameB = sent.find((m) => m.type === 'task_finished' && m.task_id === 'task-b');
    assert.ok(frameB);
    assert.equal(frameB.requestKey, 'key-b');
    assert.equal(server._delegations.get('key-b')?.status, 'ok');
    assert.equal(server._delegations.get('key-b')?.terminalFrame?.cursor, frameB.cursor);
    assert.equal(server.currentTaskId, null);
    assert.equal(server.currentRequestKey, null);
});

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
    assert.equal(accepted.run_id, 1);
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
    assert.equal(sent[0].run_id, 1);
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

    server.broadcast({ type: 'log', message: 'step 1' });
    server.broadcast({ type: 'log', message: 'step 2' });
    server.broadcast({ type: 'alert', message: 'low hp' });

    assert.equal(sent.length, 3);
    assert.deepEqual(sent.map((e) => e.run_id), [1, 1, 1]);
    assert.deepEqual(sent.map((e) => e.cursor), [1, 2, 3]);

    // Client reconnects after cursor 1 → receives only cursors 2 and 3 (deduped)
    const reconnectClient = makeFakeClient();
    server.handleReconnection(reconnectClient.ws, { run_id: 1, after_cursor: 1 });
    assert.equal(reconnectClient.sent.length, 1);
    const replay = reconnectClient.sent[0];
    assert.equal(replay.type, 'events_replay');
    assert.equal(replay.run_id, 1);
    assert.equal(replay.run_changed, false);
    assert.equal(replay.gap, false);
    assert.deepEqual(replay.events.map((e) => e.cursor), [2, 3]);
    assert.equal(replay.next_cursor, 3);

    // Explicit resume_events message at latest cursor returns empty list (no duplicates)
    reconnectClient.sent.length = 0;
    server.handleMessage({ type: 'resume_events', run_id: 1, after_cursor: 3 }, reconnectClient.ws);
    assert.equal(reconnectClient.sent.length, 1);
    assert.equal(reconnectClient.sent[0].events.length, 0);
    assert.equal(reconnectClient.sent[0].next_cursor, 3);

    // Starting a new run strictly increments run_id and resets cursor
    const newRunId = server.startNewRun();
    assert.equal(newRunId, 2);
    server.broadcast({ type: 'log', message: 'fresh run event' });

    reconnectClient.sent.length = 0;
    server.handleMessage({ type: 'resume_events', run_id: 1, after_cursor: 3 }, reconnectClient.ws);
    assert.equal(reconnectClient.sent[0].run_changed, true);
    assert.equal(reconnectClient.sent[0].run_id, 2);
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
    assert.equal(chatFrame.run_id, 1);
    assert.ok(Number.isInteger(chatFrame.cursor) && chatFrame.cursor > 0);

    // 2. Mission end from LLM !endGoal (unverified) → outcome_kind: 'reported'
    server.beginMissionTask('chop wood', 'm-1', 'ws');
    server.finishMission('m-1', 'ok', '砍完了');
    const missionReported = sent.find((m) => m.type === 'task_finished' && m.task_id === 'm-1');
    assert.ok(missionReported);
    assert.equal(missionReported.outcome_kind, 'reported');
    assert.equal(missionReported.run_id, 1);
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
    assert.equal(dupFrame.run_id, 1);
    assert.ok(dupFrame.cursor > evalFrame.cursor);
});

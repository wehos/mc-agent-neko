import test from 'node:test';
import assert from 'node:assert/strict';
import { capBlocks, boundedJsonReceipt, looksLikeToolError } from '../src/utils/receipt_budget.js';
import { ActionManager } from '../src/agent/action_manager.js';
import { History } from '../src/agent/history.js';
import { AdminMission } from '../src/agent/admin_mission.js';

test('boundedJsonReceipt preserves JSON structure and control/meta/identity fields without mutating input', () => {
    const original = {
        control: { action: 'mine', retryable: false },
        meta: { source: 'mc', version: 1 },
        execution: {
            id: 'exec-12345',
            requestId: 'req-999',
            status: 'ok',
            evidence: Array.from({ length: 40 }, (_, i) => `block_event_${i}_${'x'.repeat(40)}`),
        },
        text: 'A'.repeat(2000),
        events: Array.from({ length: 30 }, (_, i) => ({ seq: i, msg: 'event_payload_' + 'y'.repeat(30) })),
    };
    const snapshot = JSON.stringify(original);

    const out = boundedJsonReceipt(original, 450);
    assert.equal(JSON.stringify(original), snapshot, 'must not mutate caller object');

    const parsed = JSON.parse(out);
    assert.deepEqual(parsed.control, original.control);
    assert.deepEqual(parsed.meta, original.meta);
    assert.equal(parsed.execution.id, 'exec-12345');
    assert.equal(parsed.execution.requestId, 'req-999');
    assert.equal(parsed.projection.truncated, true);
    assert.ok(parsed.projection.originalChars > 450);
    assert.ok(Array.isArray(parsed.projection.partialFields) && parsed.projection.partialFields.length > 0);
});

test('capBlocks preserves JSON blocks and truncates oversized plain-text blocks within budget', () => {
    const jsonBlock = {
        type: 'text',
        text: JSON.stringify({
            control: { keep: true },
            id: 'item-1',
            logs: Array.from({ length: 25 }, (_, i) => `line-${i}-${'z'.repeat(40)}`),
        }),
    };
    const imageBlock = { type: 'image', data: 'base64...' };

    const cappedJson = capBlocks([jsonBlock, imageBlock], 350);
    assert.equal(cappedJson.length, 2);
    const parsed = JSON.parse(cappedJson[0].text);
    assert.equal(parsed.control.keep, true);
    assert.equal(parsed.id, 'item-1');
    assert.equal(parsed.projection.truncated, true);
    assert.deepEqual(cappedJson[1], imageBlock);

    const plainBlocks = capBlocks([{ type: 'text', text: 'hello '.repeat(100) }], 50);
    assert.match(plainBlocks[0].text, /回执已截断/);
    assert.ok(plainBlocks[0].text.startsWith('hello '));

    const headTailInput = 'START: searching for oak_log\n'
        + 'progress line ...\n'.repeat(80)
        + 'Collected 12 oak_log.\nInventory is full, could not collect more.';
    const headTailCapped = capBlocks([{ type: 'text', text: headTailInput }], 180);
    assert.ok(headTailCapped[0].text.includes('START: searching for oak_log'), 'must preserve head context');
    assert.match(headTailCapped[0].text, /回执已截断/);
    assert.ok(headTailCapped[0].text.includes('Collected 12 oak_log.'), 'must preserve terminal Collected summary');
    assert.ok(headTailCapped[0].text.includes('Inventory is full, could not collect more.'), 'must preserve trailing inventory-full error');
});

test('looksLikeToolError detects soft tool errors while ignoring normal outputs', () => {
    assert.equal(looksLikeToolError('tool error: mc_see unavailable — 视觉操作超时'), true);
    assert.equal(looksLikeToolError('ERROR: pathfinder failed'), true);
    assert.equal(looksLikeToolError({ message: 'tool error: not connected' }), true);
    assert.equal(looksLikeToolError({ ok: false, message: 'blocked' }), true);
    assert.equal(looksLikeToolError({ isError: true, text: 'denied' }), true);
    assert.equal(looksLikeToolError(JSON.stringify({ ok: false, error: 'inventory full' })), true);
    assert.equal(looksLikeToolError('操作失败：前方有岩浆'), true);

    assert.equal(looksLikeToolError('Collected 3 oak_log successfully.'), false);
    assert.equal(looksLikeToolError({ ok: true, message: 'done' }), false);
    assert.equal(looksLikeToolError(''), false);
    assert.equal(looksLikeToolError(null), false);
});

test('ActionManager integrates structure-preserving receipt truncation and soft error detection', async () => {
    const fakeAgent = {
        bot: {
            output: '',
            interrupt_code: false,
            emit() {},
        },
        clearBotLogs() {
            this.bot.output = '';
            this.bot.interrupt_code = false;
        },
        requestInterrupt() {
            this.bot.interrupt_code = true;
        },
        isIdle: () => true,
        self_prompter: { isActive: () => false },
    };
    const mgr = new ActionManager(fakeAgent);

    // 1. Oversized JSON output stays valid JSON after 'Action output:\n'
    const bigJson = JSON.stringify({
        control: { mode: 'dig' },
        id: 'act-42',
        data: 'd'.repeat(1200),
    });
    const okRes = await mgr.runAction('bigJsonAction', async () => {
        fakeAgent.bot.output = bigJson;
    });
    assert.equal(okRes.success, true);
    assert.equal(okRes.toolError, false);
    assert.ok(okRes.message.startsWith('Action output:\n'));
    const body = okRes.message.slice('Action output:\n'.length);
    const parsed = JSON.parse(body);
    assert.deepEqual(parsed.control, { mode: 'dig' });
    assert.equal(parsed.id, 'act-42');
    assert.equal(parsed.projection.truncated, true);

    // 2. Non-throwing action that outputs a tool error is flagged as toolError=true, success=false
    const errRes = await mgr.runAction('softFailAction', async () => {
        fakeAgent.bot.output = 'tool error: furnace unavailable — 操作超时';
    });
    assert.equal(errRes.success, false);
    assert.equal(errRes.toolError, true);

    // 3. Oversized plain-text action log (>500 chars) preserves both head and tail terminal outcomes
    const longPlainLog = 'Starting collectBlock(oak_log, 16)\n'
        + Array.from({ length: 40 }, (_, i) => `Moving to tree #${i} at (100, 64, ${i}) and digging...`).join('\n')
        + '\nCollected 12 oak_log.\nInventory is full, stopped collecting oak_log.';
    assert.ok(longPlainLog.length > 500);
    const plainRes = await mgr.runAction('longCollectAction', async () => {
        fakeAgent.bot.output = longPlainLog;
    });
    assert.equal(plainRes.success, true);
    assert.ok(plainRes.message.startsWith('Action output:\n'));
    assert.ok(plainRes.message.includes('Starting collectBlock(oak_log, 16)'), 'must keep head of plain-text log');
    assert.match(plainRes.message, /回执已截断/);
    assert.ok(plainRes.message.includes('Collected 12 oak_log.'), 'must keep terminal Collected outcome');
    assert.ok(plainRes.message.includes('Inventory is full, stopped collecting oak_log.'), 'must keep terminal inventory-full error');
});

test('History pinConstraint survives 500-char summarization truncation and clears cleanly', async () => {
    let promptSeenMemory = '';
    const fakeAgent = {
        name: 'TestBotConstraints',
        prompter: {
            async promptMemSaving() {
                promptSeenMemory = history.memory;
                // Simulate an LLM returning a huge 800-char summary that omits the constraint
                return 'S'.repeat(800);
            },
        },
        self_prompter: { state: 0, isStopped: () => true, prompt: null },
        task: { taskStartTime: 0 },
        last_sender: null,
    };

    const history = new History(fakeAgent);
    const constraint = '原地放工作台，不要挖旁边的墙，严格保持在坐标 12, 64, -8 附近，不要移动太远。';
    history.pinConstraint(constraint);
    history.pinConstraint(constraint); // exact duplicate ignored

    assert.deepEqual(history.getPinnedConstraints(), [constraint]);
    assert.ok(history.memory.includes(constraint));

    await history.summarizeMemories([{ role: 'user', content: 'admin: test' }]);

    assert.ok(promptSeenMemory.includes(constraint), 'promptMemSaving should see pinned constraints via $MEMORY');
    assert.ok(history.memory.includes(constraint), 'pinned constraint must survive 500-char truncation verbatim');
    assert.match(history.memory, /Memory truncated to 500 chars/);

    history.clearConstraints();
    assert.deepEqual(history.getPinnedConstraints(), []);
    assert.equal(history.memory.includes(constraint), false);
    assert.match(history.memory, /^S{500}/);
});

test('AdminMission pins task constraint on handoff/update and clears on end', async () => {
    const fakeAgent = {
        name: 'TestBotMission',
        bot: {
            entity: { position: { x: 0, y: 64, z: 0 } },
            inventory: { items: () => [] },
            chat() {},
        },
        prompter: {
            async promptMemSaving() { return 'summary'; },
        },
        self_prompter: {
            state: 0,
            owner: null,
            interrupt: false,
            isActive: () => false,
            isStopped: () => true,
            start() {},
            stop: async () => {},
            stopLoop() {},
        },
        task: { taskStartTime: 0 },
        last_sender: null,
        requestInterrupt() {},
        handleMessage: async () => false,
    };
    const history = new History(fakeAgent);
    fakeAgent.history = history;

    const mission = new AdminMission(fakeAgent);
    mission._handoff({ text: '在基地放工作台', taskId: 'm-1', origin: 'chat' });
    assert.deepEqual(history.getPinnedConstraints(), ['在基地放工作台']);
    assert.ok(history.memory.includes('在基地放工作台'));

    // Supersede / update with refined constraint
    mission._handoff({ text: '原地放工作台，不要挖旁边的墙', taskId: 'm-2', origin: 'chat' });
    assert.deepEqual(history.getPinnedConstraints(), ['原地放工作台，不要挖旁边的墙']);
    assert.equal(history.memory.includes('在基地放工作台'), false);

    // End mission → clears pinned constraints
    await mission.end('done', 'finished');
    assert.deepEqual(history.getPinnedConstraints(), []);
});

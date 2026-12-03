import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WAKE_DEFAULT,
    WAKE_ACTIVE_GOAL,
    configuredWake,
    classifyWake,
    classifyWakeFallback,
    ChatGuard,
    NoopRounds,
    MovementProgress,
    GoalProgressGuard,
    RetryEvidenceContext,
    decisionReviewNotice,
    observationDigest,
    RuntimeGuards,
} from '../src/agent/runtime_guards.js';
import { SelfPrompter } from '../src/agent/self_prompter.js';

// ── 1. Event-tiered wake classification ──────────────────────────────────────

test('classifyWake classifies whisper, mention, chat-other, self, system, danger, connection, task, goal', () => {
    assert.equal(classifyWake, classifyWakeFallback);
    const opts = { selfNames: ['Neko'], wakeOn: WAKE_DEFAULT };

    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: '[MC 私聊] Alice: hi', meta: { uname: 'Alice' } }, opts),
        { wake: true, category: 'whisper' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: '[MC 私聊发出] hi', meta: { uname: 'Neko' } }, opts),
        { wake: false, category: 'self' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: 'Neko come here', meta: { uname: 'Alice' } }, opts),
        { wake: true, category: 'mention' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: 'hello everyone', meta: { uname: 'Alice' } }, opts),
        { wake: true, category: 'chat-other' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: 'hello', meta: { uname: 'Neko' } }, opts),
        { wake: false, category: 'self' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.chat', text: 'Server saved' }, opts),
        { wake: false, category: 'system' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.event', trigger: 'flush', text: '角色生命值告急：生命 4/20' }, opts),
        { wake: true, category: 'danger' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.kicked', text: 'kicked' }, opts),
        { wake: true, category: 'connection' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.task', text: 'dig' }, opts),
        { wake: false, category: 'task' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.task', text: 'dig' }, { ...opts, wakeOn: WAKE_ACTIVE_GOAL }),
        { wake: true, category: 'task' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.goal.updated', text: 'goal' }, { ...opts, wakeOn: WAKE_ACTIVE_GOAL }),
        { wake: true, category: 'goal' }
    );
    assert.deepEqual(
        classifyWake({ type: 'mc.event', contextDelivery: 'archive-only', text: '生命 2/20' }, opts),
        { wake: false, category: 'piggyback' }
    );
});

test('configuredWake honors publicChat false/true overrides', () => {
    const noPublic = configuredWake(WAKE_DEFAULT, { publicChat: false });
    assert.ok(!noPublic.includes('chat-other'));
    assert.ok(noPublic.includes('mention'));

    const withPublic = configuredWake(['whisper', 'danger'], { publicChat: true });
    assert.ok(withPublic.includes('chat-other'));
});

// ── 2. ChatGuard rate limiting & send-failure refund ─────────────────────────

test('ChatGuard enforces maxPublicLines, goodbye reservation, minIntervalMs, and refund()', () => {
    let clock = 10000;
    const guard = new ChatGuard(
        { maxPublicLines: 3, minIntervalMs: 5000, goodbye: '下线啦' },
        () => clock
    );

    // Server commands are not metered as public speech
    assert.equal(guard.checkMessage('/login secret'), null);
    assert.equal(guard.checkMessage('/skin clear'), null);
    assert.equal(guard.sent, 0);

    // /say and ordinary text ARE metered
    assert.equal(guard.checkMessage('你好呀'), null);
    assert.equal(guard.sent, 1);

    // Too soon (< 5000ms) -> refused
    clock += 2000;
    const tooFast = guard.checkMessage('第二句');
    assert.match(tooFast, /不足 5 秒/);
    assert.equal(guard.sent, 1);

    // After interval -> admitted, then simulate send failure -> refund() restores budget & last timestamp
    clock += 4000;
    assert.equal(guard.checkMessage('/say 测试广播'), null);
    assert.equal(guard.sent, 2);
    guard.refund();
    assert.equal(guard.sent, 1);

    // Because last was restored to 10000 and clock is 16000, immediate retry succeeds
    assert.equal(guard.checkMessage('重试成功'), null);
    assert.equal(guard.sent, 2);

    // 3rd line blocked because 1 line is reserved for goodbye (allowed = 3 - 1 = 2)
    clock += 6000;
    const capped = guard.checkMessage('超出上限');
    assert.match(capped, /上限（2 句/);

    // Goodbye slot still available once
    assert.equal(guard.takeGoodbye(), '下线啦');
    assert.equal(guard.takeGoodbye(), null);
});

test('ChatGuard.check supports DSH-style _do batch steps', () => {
    let clock = 1000;
    const guard = new ChatGuard({ maxPublicLines: 1, minIntervalMs: 0 }, () => clock);
    assert.equal(guard.check('mc_do', { steps: [{ skill: 'chat', text: '/tp 0 64 0' }] }), null);
    assert.equal(guard.check('mc_do', { steps: [{ skill: 'chat', text: 'hello' }] }), null);
    assert.ok(guard.check('mc_do', { steps: [{ skill: 'chat', text: 'again' }] }));
});

// ── 3. NoopRounds, GoalProgressGuard, RetryEvidenceContext ───────────────────

test('NoopRounds tracks consecutive non-action rounds and resets on tool call', () => {
    const noop = new NoopRounds(3, (name) => name !== 'chat');
    assert.equal(noop.end(), false); // 1
    assert.equal(noop.end(), false); // 2
    noop.call('chat'); // ignored by filter
    assert.equal(noop.end(), true);  // 3 -> limit reached
    noop.call('collectBlocks');
    assert.equal(noop.end(), false); // reset to 0
    assert.equal(noop.streak, 0);
});

test('GoalProgressGuard detects repetitive movement, repeated observations, and call budget', () => {
    const progress = new MovementProgress({ window: 3, radius: 24, cellSize: 16 });
    const guard = new GoalProgressGuard({ progress, maxCalls: 5, closeAfter: 5 });
    const goal = { id: 'mine-iron', phase: 'active' };

    // Movement within small radius: 3rd step triggers notice, 5th triggers close
    let v = {};
    for (let i = 0; i < 3; i++) {
        v = guard.action(goal, [{ skill: 'goToCoordinates', at: [10 + i, 64, 10] }]);
    }
    assert.ok(v.notice, 'expected repetitive movement notice at window=3');
    assert.equal(v.close, undefined);

    guard.action(goal, [{ skill: 'goToCoordinates', at: [11, 64, 11] }]);
    v = guard.action(goal, [{ skill: 'goToCoordinates', at: [12, 64, 11] }]);
    assert.ok(v.close, 'expected close at closeAfter=5');

    // Non-movement work resets movement streak
    const afterWork = guard.action(goal, [{ skill: 'collectBlocks', at: [12, 64, 11] }]);
    assert.deepEqual(afterWork, {});

    // Meaningful numeric changes produce distinct digests; volatile timestamps/durations normalize
    const d1 = observationDigest('Inventory: 3 oak_log, 2 dirt');
    const d2 = observationDigest('Inventory: 5 oak_log, 1 dirt');
    assert.notEqual(d1, d2, 'observationDigest must preserve meaningful item counts');

    const t1 = observationDigest('[12:00:01] HP 20, pos 10 64 10 (15ms)');
    const t2 = observationDigest('[12:00:05] HP 20, pos 10 64 10 (42ms)');
    assert.equal(t1, t2, 'observationDigest should normalize volatile clock times and durations');

    guard.observe(goal, '[12:00:01] HP 20, pos 10 64 10');
    guard.observe(goal, '[12:00:02] HP 20, pos 10 64 10');
    guard.observe(goal, '[12:00:03] HP 20, pos 10 64 10');
    const obsVerdict = guard.observe(goal, '[12:00:04] HP 20, pos 10 64 10');
    assert.ok(obsVerdict.notice, 'expected repeated observation notice');

    // Call budget
    for (let i = 0; i < 5; i++) assert.equal(guard.step(goal), null);
    assert.match(guard.step(goal), /per-goal call budget/);
});

test('RetryEvidenceContext tracks failed commands, readOnly repeats, decisionReview, and TTL', () => {
    let clock = 1000;
    const ctx = new RetryEvidenceContext({ now: () => clock, ttlMs: 5000 });
    assert.equal(ctx.snapshot(), null);

    ctx.recordCommandOutcome({ goalId: 'g1', command: '!collectBlocks', rawCommand: '!collectBlocks("iron_ore", 3)', output: 'Could not find iron_ore nearby', posKey: '0,64,0' });
    ctx.recordCommandOutcome({ goalId: 'g1', command: '!collectBlocks', rawCommand: '!collectBlocks("iron_ore", 3)', output: 'Could not find iron_ore nearby', posKey: '0,64,0' });
    const snap = ctx.snapshot();
    assert.ok(snap);
    assert.equal(snap.evidence.length, 1);
    assert.equal(snap.evidence[0].attempts, 2);
    assert.equal(snap.evidence[0].phase, 'blocked');

    // Recording a no-command round attaches decisionReview.priority
    ctx.recordNoCommandRound({ goalId: 'g1', streak: 1, responseText: '好的我去挖矿' });
    const snap2 = ctx.snapshot();
    assert.equal(snap2.decisionReview.priority.protocol, 'agent-mc-decision-review/v1');
    assert.equal(snap2.decisionReview.priority.reviewNeeded, true);

    // Fresh successful command with different output clears failure & decisionReview
    ctx.recordCommandOutcome({ goalId: 'g1', command: '!collectBlocks', rawCommand: '!collectBlocks("iron_ore", 3)', output: 'Collected 3 iron_ore', ok: true, posKey: '5,60,0' });
    assert.equal(ctx.snapshot(), null);

    // TTL expiration
    ctx.recordCommandOutcome({ goalId: 'g1', command: '!stats', output: 'HP 20', posKey: '5,60,0' });
    assert.ok(ctx.snapshot());
    clock += 6000;
    assert.equal(ctx.snapshot(), null);
});

// ── 4. decisionReviewNotice & SelfPrompter bounded correction ────────────────

test('decisionReviewNotice formats structured review payload', () => {
    const notice = decisionReviewNotice({ protocol: 'agent-mc-decision-review/v1', noToolRounds: 1 });
    assert.match(notice, /自主回合行动核验/);
    assert.match(notice, /!command/);
    assert.match(notice, /"noToolRounds":1/);
});

test('SelfPrompter issues ONE bounded decisionReviewNotice repair on text-only turn, then resumes if repaired', async () => {
    const messages = [];
    let callCount = 0;
    const guards = new RuntimeGuards({ maxRepairsPerGoal: 1, noopLimit: 3 });

    const fakeAgent = {
        supervised_skill: false,
        runtimeGuards: guards,
        _lastTurnResponseText: '我准备去砍树了',
        actions: { stop: async () => {} },
        openChat: () => {},
        isIdle: () => true,
        handleMessage: async (_src, msg) => {
            messages.push(msg);
            callCount++;
            // Turn 1: text-only (no command)
            if (callCount === 1) return false;
            // Turn 2: bounded repair prompt -> model emits a command!
            if (callCount === 2) {
                sp.interrupt = true; // stop after verifying repair succeeded
                return true;
            }
            return true;
        },
    };

    const sp = new SelfPrompter(fakeAgent);
    sp.cooldown = 1;
    sp.prompt = '砍 5 棵橡树';
    sp.state = 1;
    await sp.startLoop();

    assert.equal(messages.length, 2);
    assert.match(messages[0], /You are self-prompting with the goal/);
    assert.match(messages[1], /自主回合行动核验/);
});

test('SelfPrompter bounds decisionReviewNotice to maxRepairsPerGoal and escalates to owner.onNoProgress', async () => {
    const messages = [];
    let onNoProgressCalled = 0;
    const guards = new RuntimeGuards({ maxRepairsPerGoal: 1, noopLimit: 3 });

    const fakeAgent = {
        supervised_skill: false,
        runtimeGuards: guards,
        _lastTurnResponseText: '好的收到',
        actions: { stop: async () => {} },
        openChat: () => {},
        isIdle: () => true,
        handleMessage: async (_src, msg) => {
            messages.push(msg);
            return false; // persistently refuses to emit !command
        },
    };

    const sp = new SelfPrompter(fakeAgent);
    sp.cooldown = 1;
    sp.prompt = '挖 3 块铁矿';
    sp.state = 1;
    sp.owner = {
        onNoProgress: async () => { onNoProgressCalled++; },
    };
    await sp.startLoop();

    // 3 normal self-prompts + exactly 1 bounded repair = 4 handleMessage calls total
    const repairCalls = messages.filter(m => m.includes('自主回合行动核验'));
    assert.equal(repairCalls.length, 1, 'must issue at most 1 bounded repair per goal');
    assert.equal(messages.length, 4);
    assert.equal(onNoProgressCalled, 1, 'must hand off to owner.onNoProgress after MAX_NO_COMMAND');
});

// ── 5. Cross-package contracts & Agent integration ───────────────────────────

test('Agent.openChat enforces ChatGuard, refunds on send failure, and honors bypassRateLimit', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');
    const context = vm.createContext({
        console, setTimeout, clearTimeout, Date,
        process: { env: {} },
        settings: { only_chat_with: [], speak: false, chat_ingame: true },
        handleTranslation: async (m) => m,
        containsCommand: () => null,
        sendOutputToServer: () => {},
        wsServer: { broadcastAgentResponse: () => {} },
    });
    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, { filename: agentUrl.pathname }).runInContext(context);

    let clock = 10000;
    const sent = [];
    let shouldThrow = false;
    const agent = Object.create(context.TestAgent.prototype);
    agent.name = 'Neko';
    agent.prompter = { profile: {} };
    agent.runtimeGuards = new RuntimeGuards({ now: () => clock, chat: { maxPublicLines: 2, minIntervalMs: 5000 } });
    agent.bot = {
        chat: (msg) => {
            if (shouldThrow) throw new Error('socket closed');
            sent.push(msg.trim());
        },
    };

    // 1st send succeeds
    await agent.openChat('第一句');
    assert.deepEqual(sent, ['第一句']);
    assert.equal(agent.runtimeGuards.chatGuard.sent, 1);

    // 2nd send within 5s is suppressed by ChatGuard
    clock += 1000;
    await agent.openChat('太快了');
    assert.deepEqual(sent, ['第一句']);
    assert.equal(agent.runtimeGuards.chatGuard.sent, 1);

    // Critical announcement with bypassRateLimit goes through even during cooldown
    await agent.openChat('我死了……这就重生。', { bypassRateLimit: true });
    assert.deepEqual(sent, ['第一句', '我死了……这就重生。']);
    assert.equal(agent.runtimeGuards.chatGuard.sent, 1);

    // After interval, send throws -> ChatGuard.refund() restores budget
    clock += 5000;
    shouldThrow = true;
    await agent.openChat('断线失败的一句');
    assert.equal(agent.runtimeGuards.chatGuard.sent, 1, 'failed bot.chat must refund ChatGuard budget');

    // Immediate retry succeeds because refund restored both sent and last timestamp
    shouldThrow = false;
    await agent.openChat('重发成功');
    assert.deepEqual(sent, ['第一句', '我死了……这就重生。', '重发成功']);
    assert.equal(agent.runtimeGuards.chatGuard.sent, 2);
});

test('Agent.handleMessage passes { retryEvidence } only when present and safely uses history.pinConstraint?.()', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');
    const context = vm.createContext({
        console, setTimeout, clearTimeout, Date,
        process: { env: { DEBUG_CHAT: '0' } },
        settings: { max_commands: 1, show_command_syntax: 'none', only_chat_with: [], speak: false, chat_ingame: false },
        handleTranslation: async (m) => m,
        handleEnglishTranslation: async (m) => m,
        containsCommand: () => null,
        commandExists: () => false,
        convoManager: { isOtherAgent: () => false, responseScheduledFor: () => false, inConversation: () => false },
        sendOutputToServer: () => {},
        wsServer: { broadcastAgentResponse: () => {}, markChatTaskComplete: () => {} },
    });
    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, { filename: agentUrl.pathname }).runInContext(context);

    const promptCalls = [];
    const pinned = [];
    const agent = Object.create(context.TestAgent.prototype);
    agent.name = 'Neko';
    agent.shut_up = false;
    agent.supervised_skill = false;
    agent._missionEnabled = false;
    agent.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {} };
    agent.self_prompter = { isActive: () => false, shouldInterrupt: () => false };
    agent.checkTaskDone = async () => false;
    agent.runtimeGuards = new RuntimeGuards();
    agent.history = {
        add: async () => {},
        save: () => {},
        getHistory: () => [{ role: 'user', content: 'hi' }],
        pinConstraint: (t) => pinned.push(t),
    };
    agent.prompter = {
        profile: {},
        promptConvo: async (...args) => { promptCalls.push(args); return '收到'; },
    };

    // Case 1: no retryEvidence -> 1-arg promptConvo(history), pinConstraint called
    await agent.handleMessage('admin', '原地放工作台，不要挖');
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].length, 1, 'no retryEvidence should call 1-arg promptConvo');
    assert.deepEqual(pinned, ['原地放工作台，不要挖']);

    // Case 2: retryEvidence present -> 2-arg promptConvo(history, { retryEvidence })
    agent.runtimeGuards.retryEvidence.recordCommandOutcome({
        goalId: 'g1', command: '!collectBlocks', rawCommand: '!collectBlocks("oak_log", 5)',
        output: 'Could not find oak_log', posKey: '0,64,0',
    });
    delete agent.history.pinConstraint; // verify optional chaining works when pinConstraint is absent
    await agent.handleMessage('admin', '再试一次');
    assert.equal(promptCalls.length, 2);
    assert.equal(promptCalls[1].length, 2);
    assert.ok(promptCalls[1][1].retryEvidence);
    assert.equal(promptCalls[1][1].retryEvidence.evidence.length, 1);
});

test('Cross-package: RuntimeGuards retryEvidence is consumed by EvidenceReflection (decisionReview & readOnly)', async () => {
    const { EvidenceReflection } = await import('../src/models/evidence_reflection.js');
    let saved = null;
    const guards = new RuntimeGuards({ noopLimit: 3, maxRepairsPerGoal: 1 });
    const reflection = new EvidenceReflection(
        { enabled: true, effort: 'low', attempts: 3, minIntervalMs: 1000, minRequests: 1 },
        { write: (s) => { saved = s; } }
    );

    // 1) Channel 2: 3 consecutive autonomous no-command rounds trigger EvidenceReflection
    guards.onAutonomousTurnNoCommand({ goalId: 'mine-iron', responseText: '好的我去挖' });
    guards.onAutonomousTurnNoCommand({ goalId: 'mine-iron', responseText: '这就去挖' });
    guards.onAutonomousTurnNoCommand({ goalId: 'mine-iron', responseText: '马上挖' });

    const snap1 = guards.getRetryEvidence();
    assert.equal(snap1.decisionReview.priority.toolsAvailable, 1);
    const decisionPick = reflection.selectThinking('off', snap1);
    assert.equal(decisionPick.selected, true);
    assert.equal(decisionPick.thinkingOverride, 'low');
    assert.equal(decisionPick.reason, 'repeated-autonomous-replies-without-tool-calls');

    // 2) Channel 3: 3 repeated unchanged readOnly queries have 64-hex selectorHash + revision and trigger EvidenceReflection
    const guards2 = new RuntimeGuards();
    let saved2 = null;
    const reflection2 = new EvidenceReflection(
        { enabled: true, effort: 'low', attempts: 3, minIntervalMs: 1000, minRequests: 1 },
        { write: (s) => { saved2 = s; } }
    );
    for (let i = 0; i < 3; i++) {
        guards2.onCommandExecuted({ goalId: 'check', commandName: '!stats', output: `[12:00:0${i}] HP 20, food 20`, pos: { x: 0, y: 64, z: 0 } });
    }
    const snap2 = guards2.getRetryEvidence();
    const ro = snap2.evidence.find(e => e.kind === 'readOnly');
    assert.match(ro.selectorHash, /^[a-f0-9]{64}$/);
    assert.match(ro.revision, /^[a-f0-9]{64}$/);

    const roPick = reflection2.selectThinking('off', snap2);
    assert.equal(roPick.selected, true);
    assert.equal(roPick.thinkingOverride, 'low');
    assert.equal(roPick.reason, 'repeated-unchanged-read-only-result');
    assert.equal(saved2.readsSeen.length, 1);
    assert.match(saved2.readsSeen[0], /^[A-Za-z0-9._:-]{1,160}:read-only:[a-f0-9]{64}:[a-f0-9]{64}$/);
});

test('PR #17: Agent.handleMessage + SelfPrompter strictly enforce MC_MAX_GOAL_CALLS across multi-round command chains', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');
    const context = vm.createContext({
        console, setTimeout, clearTimeout, Date,
        process: { env: { DEBUG_CHAT: '0', MC_ADMIN_MULTICMD: '0' } },
        settings: { max_commands: -1, show_command_syntax: 'none', only_chat_with: [], speak: false, chat_ingame: false },
        handleTranslation: async (m) => m,
        handleEnglishTranslation: async (m) => m,
        containsCommand: (text) => {
            const m = String(text || '').match(/![a-zA-Z]+/);
            return m ? m[0] : null;
        },
        commandExists: () => true,
        truncCommandMessage: (m) => m,
        isAction: () => false,
        executeCommand: async () => 'HP 20',
        convoManager: { isOtherAgent: () => false, responseScheduledFor: () => false, inConversation: () => false },
        sendOutputToServer: () => {},
        wsServer: { broadcastAgentResponse: () => {}, markChatTaskComplete: () => {} },
    });
    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, { filename: agentUrl.pathname }).runInContext(context);

    // Case 1: Model continuously outputs !stats inside a single handleMessage('system', msg, -1) loop.
    // With maxGoalCalls = 3, promptConvo must be called at most 3 times and SelfPrompter must escalate to owner.onNoProgress().
    let promptConvoCalls = 0;
    let onNoProgressCalls = 0;
    const agent = Object.create(context.TestAgent.prototype);
    agent.name = 'Neko';
    agent.shut_up = false;
    agent.supervised_skill = false;
    agent._missionEnabled = false;
    agent._goalBudgetReached = null;
    agent.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {}, entity: { position: { x: 0, y: 64, z: 0 } } };
    agent.actions = { stop: async () => {} };
    agent.checkTaskDone = async () => false;
    agent.runtimeGuards = new RuntimeGuards({ maxGoalCalls: 3 });
    agent.history = {
        add: async () => {},
        save: () => {},
        getHistory: () => [{ role: 'user', content: 'goal' }],
    };
    agent.prompter = {
        profile: {},
        promptConvo: async () => {
            promptConvoCalls++;
            return '!stats';
        },
    };
    agent.self_prompter = new SelfPrompter(agent);
    agent.self_prompter.cooldown = 1;
    agent.self_prompter.owner = {
        onNoProgress: async () => { onNoProgressCalls++; },
    };
    agent.self_prompter.prompt = '挖 10 块铁矿';
    agent.self_prompter.state = 1;

    await agent.self_prompter.startLoop();

    assert.equal(promptConvoCalls, 3, 'continuous !command chain must be capped at MC_MAX_GOAL_CALLS (3)');
    assert.equal(onNoProgressCalls, 1, 'SelfPrompter must hand off to owner.onNoProgress once goal budget is exhausted');
    assert.equal(agent.self_prompter.loop_active, false);

    // Case 2: Without owner, hitting maxGoalCalls=1 on a text-only turn also blocks the repair promptConvo and stops SelfPrompter.
    let promptConvoCalls2 = 0;
    const agent2 = Object.create(context.TestAgent.prototype);
    agent2.name = 'Neko';
    agent2.shut_up = false;
    agent2.supervised_skill = false;
    agent2._missionEnabled = false;
    agent2._goalBudgetReached = null;
    agent2.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {}, entity: { position: { x: 0, y: 64, z: 0 } } };
    agent2.actions = { stop: async () => {} };
    agent2.checkTaskDone = async () => false;
    agent2.runtimeGuards = new RuntimeGuards({ maxGoalCalls: 1, maxRepairsPerGoal: 1 });
    agent2.history = {
        add: async () => {},
        save: () => {},
        getHistory: () => [{ role: 'user', content: 'goal' }],
    };
    agent2.prompter = {
        profile: {},
        promptConvo: async () => {
            promptConvoCalls2++;
            return '我准备去砍树了';
        },
    };
    agent2.self_prompter = new SelfPrompter(agent2);
    agent2.self_prompter.cooldown = 1;
    agent2.self_prompter.prompt = '砍 5 棵橡树';
    agent2.self_prompter.state = 1;

    await agent2.self_prompter.startLoop();

    assert.equal(promptConvoCalls2, 1, 'bounded repair turn must not exceed MC_MAX_GOAL_CALLS (1)');
    assert.equal(agent2.self_prompter.isStopped(), true, 'SelfPrompter without owner must stop when budget is reached');
});

test('PR #17 (4778020236): GoalProgressGuard terminal close verdict breaks command loop and stops/escalates SelfPrompter', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');
    const context = vm.createContext({
        console, setTimeout, clearTimeout, Date,
        process: { env: { DEBUG_CHAT: '0', MC_ADMIN_MULTICMD: '1' } },
        settings: { max_commands: -1, show_command_syntax: 'none', only_chat_with: [], speak: false, chat_ingame: false },
        handleTranslation: async (m) => m,
        handleEnglishTranslation: async (m) => m,
        containsCommand: (text) => {
            const m = String(text || '').match(/![a-zA-Z]+/);
            return m ? m[0] : null;
        },
        parseCommandStrings: (text) => String(text || '').match(/![a-zA-Z]+(?:\([^)]*\))?/g) || [],
        truncCommandMessage: (m) => m,
        truncCommandMessageMulti: (m) => m,
        commandExists: () => true,
        isAction: () => false,
        executeCommand: async () => 'Moved to (10, 64, 10)',
        convoManager: { isOtherAgent: () => false, responseScheduledFor: () => false, inConversation: () => false },
        sendOutputToServer: () => {},
        wsServer: { broadcastAgentResponse: () => {}, markChatTaskComplete: () => {} },
    });
    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, { filename: agentUrl.pathname }).runInContext(context);

    // Case 1: Single-command branch with unlimited maxGoalCalls=0 and closeAfter=3, owned by AdminMission
    let promptCalls1 = 0;
    const ownerReasons = [];
    const agent1 = Object.create(context.TestAgent.prototype);
    agent1.name = 'Neko';
    agent1.shut_up = false;
    agent1.supervised_skill = false;
    agent1._missionEnabled = false;
    agent1._goalBudgetReached = null;
    agent1._goalCloseReason = null;
    agent1.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {}, entity: { position: { x: 10, y: 64, z: 10 } } };
    agent1.actions = { stop: async () => {} };
    agent1.checkTaskDone = async () => false;
    agent1.runtimeGuards = new RuntimeGuards({ maxGoalCalls: 0, closeAfter: 3, movement: { window: 2, radius: 24, cellSize: 16 } });
    agent1.history = { add: async () => {}, save: () => {}, getHistory: () => [{ role: 'user', content: 'goal' }] };
    agent1.prompter = {
        profile: {},
        promptConvo: async () => {
            promptCalls1++;
            if (promptCalls1 > 10) throw new Error('infinite loop not broken');
            return '!goToCoordinates(10, 64, 10)';
        },
    };
    agent1.self_prompter = new SelfPrompter(agent1);
    agent1.self_prompter.cooldown = 1;
    agent1.self_prompter.owner = {
        onNoProgress: async (reason) => { ownerReasons.push(reason); },
    };
    agent1.self_prompter.prompt = '去远处找铁矿';
    agent1.self_prompter.state = 1;

    await agent1.self_prompter.startLoop();

    assert.equal(promptCalls1, 3, 'single-command loop must break immediately on closeAfter=3 verdict');
    assert.equal(ownerReasons.length, 1, 'SelfPrompter must hand off terminal close verdict to owner.onNoProgress');
    assert.match(String(ownerReasons[0]), /movement-only actions/, 'onNoProgress must receive the close reason');
    assert.equal(agent1.self_prompter.loop_active, false);

    // Case 2: Multi-command batch branch without owner must break mid-batch and stop SelfPrompter
    let promptCalls2 = 0;
    let execCount2 = 0;
    context.executeCommand = async () => { execCount2++; return 'Moved to (10, 64, 10)'; };
    const agent2 = Object.create(context.TestAgent.prototype);
    agent2.name = 'Neko';
    agent2.shut_up = false;
    agent2.supervised_skill = false;
    agent2._missionEnabled = false;
    agent2._goalBudgetReached = null;
    agent2._goalCloseReason = null;
    agent2.bot = {
        _extIntentUntil: Date.now() + 60000,
        modes: { flushBehaviorLog: () => '' },
        chat: () => {},
        entity: { position: { x: 10, y: 64, z: 10 } },
    };
    agent2.actions = { stop: async () => {} };
    agent2.checkTaskDone = async () => false;
    agent2.runtimeGuards = new RuntimeGuards({ maxGoalCalls: 0, closeAfter: 2, movement: { window: 2, radius: 24, cellSize: 16 } });
    agent2.history = { add: async () => {}, save: () => {}, getHistory: () => [{ role: 'user', content: 'goal' }] };
    agent2.prompter = {
        profile: {},
        promptConvo: async () => {
            promptCalls2++;
            if (promptCalls2 > 5) throw new Error('infinite batch loop not broken');
            return '!goToCoordinates(10, 64, 10) !goToCoordinates(11, 64, 10) !goToCoordinates(12, 64, 10)';
        },
    };
    agent2.self_prompter = new SelfPrompter(agent2);
    agent2.self_prompter.cooldown = 1;
    agent2.self_prompter.prompt = '批量移动防死循环';
    agent2.self_prompter.state = 1;

    await agent2.self_prompter.startLoop();

    assert.equal(promptCalls2, 1, 'batch loop must not start another LLM round after verdict.close');
    assert.equal(execCount2, 2, 'batch loop must stop mid-batch once closeAfter=2 triggers');
    assert.equal(agent2.self_prompter.isStopped(), true, 'unowned SelfPrompter must stop on verdict.close');
});

test('PR #17 (4778020241): legacy MC_ADMIN_MISSION=0 clears pinned constraints on finish without leaking or breaking AdminMission', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = await import('node:vm');
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');
    let completedCount = 0;
    const context = vm.createContext({
        console, setTimeout, clearTimeout, Date,
        process: { env: { DEBUG_CHAT: '0', MC_ADMIN_MISSION: '0' } },
        settings: { max_commands: 1, show_command_syntax: 'none', only_chat_with: [], speak: false, chat_ingame: false },
        handleTranslation: async (m) => m,
        handleEnglishTranslation: async (m) => m,
        containsCommand: () => null,
        commandExists: () => false,
        convoManager: { isOtherAgent: () => false, responseScheduledFor: () => false, inConversation: () => false },
        sendOutputToServer: () => {},
        wsServer: {
            broadcastAgentResponse: () => {},
            markChatTaskComplete: () => { completedCount++; },
        },
    });
    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, { filename: agentUrl.pathname }).runInContext(context);

    const makeHistory = (initial = []) => {
        const state = { pinned: [...initial], savedSnapshots: [] };
        return {
            state,
            add: async () => {},
            save: () => { state.savedSnapshots.push([...state.pinned]); },
            getHistory: () => [{ role: 'user', content: 'hi' }],
            pinConstraint: (t) => {
                const s = String(t || '').trim();
                if (s && !state.pinned.includes(s)) state.pinned.push(s);
            },
            clearConstraints: () => { state.pinned = []; },
            getPinnedConstraints: () => [...state.pinned],
        };
    };

    // Case 1: MC_ADMIN_MISSION=0 (legacy) clears stale constraints before pinning and clears + saves on finish
    const observedDuringPrompt = [];
    const agent = Object.create(context.TestAgent.prototype);
    agent.name = 'Neko';
    agent.shut_up = false;
    agent.supervised_skill = false;
    agent._missionEnabled = false;
    agent.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {} };
    agent.self_prompter = { isActive: () => false, shouldInterrupt: () => false };
    agent.checkTaskDone = async () => false;
    agent.runtimeGuards = new RuntimeGuards();
    agent.history = makeHistory(['遗留旧任务约束']);
    agent.prompter = {
        profile: {},
        promptConvo: async () => {
            observedDuringPrompt.push(agent.history.getPinnedConstraints());
            return '收到，已完成';
        },
    };

    await agent.handleMessage('admin', '原地放工作台，不要挖');
    assert.deepEqual(observedDuringPrompt[0], ['原地放工作台，不要挖'], 'stale legacy constraint must be cleared before pinning new task');
    assert.deepEqual(agent.history.getPinnedConstraints(), [], 'legacy admin task must clear pinned constraints on completion');
    assert.deepEqual(agent.history.state.savedSnapshots.at(-1), [], 'cleared constraints must be persisted via history.save()');
    assert.equal(completedCount, 1);

    // Follow-up legacy task sees only its own constraint, never the previous one, and ends clean
    await agent.handleMessage('admin', '帮我砍 3 棵树');
    assert.deepEqual(observedDuringPrompt[1], ['帮我砍 3 棵树']);
    assert.deepEqual(agent.history.getPinnedConstraints(), []);
    assert.equal(completedCount, 2);

    // Case 2: Active AdminMission-managed turn preserves its own pin lifecycle (handleMessage must NOT clear)
    const missionAgent = Object.create(context.TestAgent.prototype);
    missionAgent.name = 'Neko';
    missionAgent.shut_up = false;
    missionAgent.supervised_skill = false;
    missionAgent._missionEnabled = true;
    missionAgent.adminMission = { turnManaged: true, isActive: () => true, _epoch: 1 };
    missionAgent.bot = { modes: { flushBehaviorLog: () => '' }, chat: () => {} };
    missionAgent.self_prompter = { isActive: () => false, shouldInterrupt: () => false };
    missionAgent.checkTaskDone = async () => false;
    missionAgent.runtimeGuards = new RuntimeGuards();
    missionAgent.history = makeHistory(['任务中已有约束']);
    missionAgent.prompter = { profile: {}, promptConvo: async () => '收到' };

    await missionAgent.handleMessage('admin', '任务中已有约束');
    assert.deepEqual(
        missionAgent.history.getPinnedConstraints(),
        ['任务中已有约束'],
        'AdminMission-managed turn must NOT clear pinned constraints in handleMessage finally'
    );
});

test('PR #17 (4778219824): observationDigest preserves progressing counts and still detects unchanged timestamp-only polls', () => {
    // Case 1: 13 successive !viewFurnace polls with increasing iron_ingot output must NOT trigger no-progress close
    const guardsProgress = new RuntimeGuards({ closeAfter: 12 });
    const goalId = 'smelt-iron';
    for (let count = 1; count <= 13; count++) {
        const verdict = guardsProgress.onCommandExecuted({
            goalId,
            commandName: '!viewFurnace',
            rawCommand: '!viewFurnace',
            output: `[12:00:${String(count).padStart(2, '0')}] Furnace status (elapsedMs=${20 + count}): input=${20 - count} raw_iron, fuel=4 coal, output=${count} iron_ingot`,
            ok: true,
            pos: { x: 10, y: 64, z: 10 },
        });
        assert.equal(verdict.close, undefined, `poll #${count} with increasing output must not close goal`);
        assert.equal(verdict.notice, undefined, `poll #${count} with increasing output must not warn as repetitive`);
    }

    // Also verify health and inventory count changes produce distinct digests
    assert.notEqual(
        observationDigest('HP: 20/20, Food: 18/20'),
        observationDigest('HP: 16/20, Food: 18/20'),
        'health changes must yield distinct digests'
    );
    assert.notEqual(
        observationDigest('Inventory: 2 iron_ingot, 8 cobblestone'),
        observationDigest('Inventory: 3 iron_ingot, 8 cobblestone'),
        'inventory count changes must yield distinct digests'
    );

    // Case 2: Unchanged read-only observations differing only by timestamps / volatile timing fields still trigger no-progress detection
    const guardsStall = new RuntimeGuards({ closeAfter: 12 });
    let lastVerdict = {};
    for (let i = 0; i <= 12; i++) {
        const tsIso = `2026-12-03T08:40:${String(i).padStart(2, '0')}.${String(100 + i)}Z`;
        const out = `{"timestamp":"${tsIso}","ts":${1764751200000 + i * 1000},"elapsedMs":${30 + i},"uptime":"${100 + i}s","text":"[${String(i).padStart(2, '0')}:00:00] Furnace (${10 + i}ms): input=0, fuel=0, output=0 iron_ingot"}`;
        lastVerdict = guardsStall.onCommandExecuted({
            goalId: 'stalled-smelt',
            commandName: '!viewFurnace',
            rawCommand: '!viewFurnace',
            output: out,
            ok: true,
            pos: { x: 10, y: 64, z: 10 },
        });
    }
    assert.ok(lastVerdict.close, 'repeated unchanged observations with only volatile timestamp changes must trigger close');
    assert.match(lastVerdict.close, /repeated look-arounds/);
});

test('PR #17 (4778309707): new observation resets no-progress streak while continuous repeats and A/B oscillation still close', () => {
    // Case 1: Furnace polling x1, x1, x2, x2, ..., x12, x12 (24 polls, 11 state increments)
    // must never trigger notice or close because each new state resets streak & repeat window.
    const guardsProgress = new RuntimeGuards({ closeAfter: 12 });
    const goalId = 'smelt-iron-paired-polls';
    for (let count = 1; count <= 12; count++) {
        for (let rep = 0; rep < 2; rep++) {
            const verdict = guardsProgress.onCommandExecuted({
                goalId,
                commandName: '!viewFurnace',
                rawCommand: '!viewFurnace',
                output: `Furnace status: input=${12 - count} raw_iron, fuel=4 coal, output=${count} iron_ingot`,
                ok: true,
                pos: { x: 10, y: 64, z: 10 },
            });
            assert.equal(verdict.close, undefined, `x${count} poll #${rep + 1} must not trigger close`);
            assert.equal(verdict.notice, undefined, `x${count} poll #${rep + 1} must not trigger repetitive notice`);
            assert.equal(guardsProgress.goalProgress.progress.streak, rep, `streak should be ${rep} on x${count} poll #${rep + 1}`);
        }
    }

    // Case 2: Unchanged x1 repeated 12 times after initial baseline must still trigger close
    const guardsStall = new RuntimeGuards({ closeAfter: 12 });
    let stallVerdict = {};
    for (let i = 0; i <= 12; i++) {
        stallVerdict = guardsStall.onCommandExecuted({
            goalId: 'stalled-x1',
            commandName: '!viewFurnace',
            rawCommand: '!viewFurnace',
            output: 'Furnace status: input=12 raw_iron, fuel=0, output=1 iron_ingot',
            ok: true,
            pos: { x: 10, y: 64, z: 10 },
        });
        if (i < 12) {
            assert.equal(stallVerdict.close, undefined, `repeat #${i} should not close before closeAfter=12`);
        }
    }
    assert.ok(stallVerdict.close, '12 consecutive repeated x1 observations must trigger close');
    assert.match(stallVerdict.close, /repeated look-arounds/);

    // Case 3: A/B oscillation (previously seen states alternating) must still accumulate streak and close
    const guardsOsc = new RuntimeGuards({ closeAfter: 12 });
    const states = [
        'Nearby blocks: stone at (10, 64, 10)',
        'Nearby blocks: stone at (11, 64, 10)',
    ];
    let oscVerdict = {};
    // 2 initial baseline states (A, B) + 12 alternating repeats (A, B, ...) -> close at 12th repeat
    for (let i = 0; i < 14; i++) {
        oscVerdict = guardsOsc.onCommandExecuted({
            goalId: 'oscillating-ab',
            commandName: '!nearbyBlocks',
            rawCommand: '!nearbyBlocks',
            output: states[i % 2],
            ok: true,
            pos: { x: 10 + (i % 2), y: 64, z: 10 },
        });
    }
    assert.ok(oscVerdict.close, 'A/B alternating repeated observations must still trigger close');
    assert.match(oscVerdict.close, /repeated look-arounds/);
});

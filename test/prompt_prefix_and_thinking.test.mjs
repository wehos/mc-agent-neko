import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { Prompter, isStaticPrefixOrdered, hasExplicitThinkingParams } from '../src/models/prompter.js';
import { executeCommand, getCommand } from '../src/agent/commands/index.js';
import Vec3 from 'vec3';
import { EvidenceReflection, normalizeEvidenceSnapshot } from '../src/models/evidence_reflection.js';
import { applyThinkingOverride, getProvider } from '../src/models/providers.js';
import { OpenAICompatible } from '../src/models/openai_compatible.js';
import { GPT } from '../src/models/gpt.js';
import { Claude } from '../src/models/claude.js';
import { Gemini } from '../src/models/gemini.js';
import { DeepSeek } from '../src/models/deepseek.js';
import { Qwen } from '../src/models/qwen.js';
import { OpenRouter } from '../src/models/openrouter.js';
import { listRegisteredApis } from '../src/models/_model_map.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROFILE = JSON.parse(
    readFileSync(path.join(__dirname, '../profiles/defaults/_default.json'), 'utf8')
);

// ── 1. 静态前缀重排（KV-Cache 修复）────────────────────────────────────────────

test('default profile templates place static rules/docs/examples before dynamic state', () => {
    const { conversing, coding } = DEFAULT_PROFILE;
    assert.equal(isStaticPrefixOrdered(conversing), true);
    assert.equal(isStaticPrefixOrdered(coding), true);

    for (const staticTok of ['$COMMAND_DOCS', '$EXAMPLES']) {
        const sIdx = conversing.indexOf(staticTok);
        assert.ok(sIdx >= 0, `conversing missing ${staticTok}`);
        for (const dynTok of ['$SELF_PROMPT', '$MEMORY', '$STATS', '$INVENTORY']) {
            const dIdx = conversing.indexOf(dynTok);
            assert.ok(dIdx > sIdx, `expected ${staticTok} (${sIdx}) before ${dynTok} (${dIdx}) in conversing`);
        }
    }

    for (const staticTok of ['$CODE_DOCS', '$EXAMPLES']) {
        const sIdx = coding.indexOf(staticTok);
        assert.ok(sIdx >= 0, `coding missing ${staticTok}`);
        for (const dynTok of ['$SELF_PROMPT', '$MEMORY', '$STATS', '$INVENTORY']) {
            const dIdx = coding.indexOf(dynTok);
            assert.ok(dIdx > sIdx, `expected ${staticTok} (${sIdx}) before ${dynTok} (${dIdx}) in coding`);
        }
    }
});

test('changing dynamic state ($SELF_PROMPT/$MEMORY/$STATS/$INVENTORY) preserves byte-identical static prefix', async () => {
    let dynamicState = {
        goal: 'Mine 10 iron',
        memory: 'Found a cave at x=10',
        stats: 'HP: 20/20, Pos: (10, 64, 10)',
        inventory: 'oak_log: 4',
    };

    const fakePrompter = Object.create(Prompter.prototype);
    fakePrompter.agent = {
        name: 'NekoBot',
        history: { get memory() { return dynamicState.memory; } },
        self_prompter: {
            isStopped: () => !dynamicState.goal,
            get prompt() { return dynamicState.goal; },
        },
        actions: { currentActionLabel: '' },
        npc: {},
    };

    // 使用受控模板直接验证静态前缀与动态后缀的边界稳定性
    const template = DEFAULT_PROFILE.conversing
        .replaceAll('$COMMAND_DOCS', 'STATIC_COMMAND_DOCS_BLOCK_V1')
        .replaceAll('$STATS', dynamicState.stats)
        .replaceAll('$INVENTORY', dynamicState.inventory);

    const fakeExamples = {
        async createExampleMessage() { return 'STATIC_EXAMPLES_BLOCK_V1'; },
    };

    const round1 = await fakePrompter.replaceStrings(template, [], fakeExamples);

    // 第 2 轮改变所有动态字段
    dynamicState = {
        goal: 'Smelt iron ingots',
        memory: 'Returned to base with 12 raw iron',
        stats: 'HP: 14/20, Pos: (-42, 70, 128)',
        inventory: 'raw_iron: 12, cobblestone: 64',
    };
    const template2 = DEFAULT_PROFILE.conversing
        .replaceAll('$COMMAND_DOCS', 'STATIC_COMMAND_DOCS_BLOCK_V1')
        .replaceAll('$STATS', dynamicState.stats)
        .replaceAll('$INVENTORY', dynamicState.inventory);
    const round2 = await fakePrompter.replaceStrings(template2, [], fakeExamples);

    const marker = 'STATIC_EXAMPLES_BLOCK_V1';
    const cut1 = round1.indexOf(marker) + marker.length;
    const cut2 = round2.indexOf(marker) + marker.length;
    assert.ok(cut1 > 100);
    assert.equal(cut1, cut2);
    assert.equal(round1.slice(0, cut1), round2.slice(0, cut2));
    assert.notEqual(round1.slice(cut1), round2.slice(cut2));
});

test('Prompter.replaceStrings preserves full $STATS/$INVENTORY across turns without polluting readout gate', async () => {
    const pos = new Vec3(10, 64, 10);
    const cow = { id: 1, name: 'cow', type: 'mob', position: new Vec3(13, 64, 10), height: 1.4 };
    const bot = {
        username: 'NekoBot',
        entity: { position: pos, height: 1.8 },
        entities: { 1: cow },
        players: {},
        game: { gameMode: 'survival' },
        health: 20,
        food: 18,
        rainState: 0,
        thunderState: 0,
        time: { timeOfDay: 1000 },
        world: { getBiome: () => 1 },
        modes: { getMiniDocs: () => 'MODES: self_preservation(ON)' },
        inventory: {
            slots: [
                null, null, null, null, null,
                null, null, null, null,
                { name: 'oak_log', count: 12 },
                { name: 'iron_pickaxe', count: 1 },
            ],
            items: () => [
                { name: 'oak_log', count: 12 },
                { name: 'iron_pickaxe', count: 1 },
            ],
        },
        findBlocks: () => [new Vec3(10, 63, 10)],
        blockAt: (p) => {
            if (Math.floor(p.y) === 63) return { name: 'grass_block', boundingBox: 'block', metadata: 0 };
            return { name: 'air', boundingBox: 'empty', metadata: 0 };
        },
    };
    const agent = {
        name: 'NekoBot',
        bot,
        isIdle: () => true,
        actions: { currentActionLabel: 'Idle' },
        history: { memory: '' },
        self_prompter: { isStopped: () => true, prompt: '' },
        npc: {},
    };

    const fakePrompter = Object.create(Prompter.prototype);
    fakePrompter.agent = agent;

    // !stats and !nearbyBlocks depend on module-level mcdata (initialized only after mineflayer login);
    // stub them minimally in this offline test while keeping !inventory and !entities 100% real,
    // and assert !nearbyBlocks receives { bypassReadoutGate: true } from Prompter.replaceStrings.
    const statsCmd = getCommand('!stats');
    const nearbyBlocksCmd = getCommand('!nearbyBlocks');
    const origStatsPerform = statsCmd.perform;
    const origNearbyPerform = nearbyBlocksCmd.perform;
    const nearbyBlocksOptsSeen = [];
    statsCmd.perform = (_agent, opts) => {
        assert.equal(opts?.bypassReadoutGate, true, '!stats prompt render should pass bypassReadoutGate');
        return '\nSTATS\n- Health: 20 / 20\n';
    };
    nearbyBlocksCmd.perform = (_agent, opts) => {
        nearbyBlocksOptsSeen.push(opts);
        return '\nNEARBY_BLOCKS\n- grass_block\n';
    };

    try {
        const template = 'Stats:\n$STATS\nInv:\n$INVENTORY';

        // Consecutive prompt renders must both include full inventory, entities, and nearby blocks
        const render1 = await fakePrompter.replaceStrings(template, []);
        const render2 = await fakePrompter.replaceStrings(template, []);

        for (const rendered of [render1, render2]) {
            assert.match(rendered, /oak_log: 12/);
            assert.match(rendered, /iron_pickaxe: 1/);
            assert.match(rendered, /1 cow\(s\)/);
            assert.match(rendered, /grass_block/);
            assert.doesNotMatch(rendered, /unchanged/i);
        }
        assert.equal(nearbyBlocksOptsSeen.length, 2);
        assert.ok(nearbyBlocksOptsSeen.every((o) => o && o.bypassReadoutGate === true));

        // First explicit !inventory after prompt renders must still return full readout (gate unpolluted)
        const inv1 = await executeCommand(agent, '!inventory');
        assert.match(inv1, /oak_log: 12/);
        assert.match(inv1, /iron_pickaxe: 1/);
        assert.doesNotMatch(inv1, /unchanged/i);

        // Second consecutive unchanged explicit !inventory must deduplicate
        const inv2 = await executeCommand(agent, '!inventory');
        assert.match(inv2, /unchanged since last readout/i);

        // Same isolation check for !entities rendered inside $STATS
        const ent1 = await executeCommand(agent, '!entities');
        assert.match(ent1, /1 cow\(s\)/);
        assert.doesNotMatch(ent1, /unchanged/i);
        const ent2 = await executeCommand(agent, '!entities');
        assert.match(ent2, /unchanged since last readout/i);

        // Even after explicit commands populate the gate, prompt rendering still returns full readouts
        const render3 = await fakePrompter.replaceStrings(template, []);
        assert.match(render3, /oak_log: 12/);
        assert.match(render3, /iron_pickaxe: 1/);
        assert.match(render3, /1 cow\(s\)/);
        assert.match(render3, /grass_block/);
        assert.doesNotMatch(render3, /unchanged/i);
    } finally {
        statsCmd.perform = origStatsPerform;
        nearbyBlocksCmd.perform = origNearbyPerform;
    }
});

// ── 2. EvidenceReflection 结构化证据与冷却 ───────────────────────────────────

test('EvidenceReflection validates bounds and is inert when disabled', () => {
    assert.throws(() => new EvidenceReflection({ enabled: true, effort: 'off' }));
    assert.throws(() => new EvidenceReflection({ enabled: true, effort: 'none' }));
    assert.throws(() => new EvidenceReflection({ enabled: true, minIntervalMs: 500 }));
    assert.throws(() => new EvidenceReflection({ enabled: true, minRequests: 0 }));
    assert.throws(() => new EvidenceReflection({ enabled: true, attempts: 1 }));

    const base = { provider: 'deepseek', model: 'deepseek-v4-flash', reasoningEffort: 'off' };
    const ev = { stuckCount: 4, key: 'stuck-1' };
    assert.equal(new EvidenceReflection().select(base, ev, { turn: 1, step: 1 }), base);
});

test('EvidenceReflection triggers single low thinking on stuck / consecutive errors / no-command and returns to off next beat', () => {
    let now = 10000;
    const ref = new EvidenceReflection(
        { enabled: true, minIntervalMs: 1000, minRequests: 2, attempts: 3 },
        { now: () => now }
    );
    const base = { provider: 'deepseek', model: 'deepseek-v4-flash', reasoningEffort: 'off' };

    // 1) 卡壳无进展（stuckCount >= 3）触发单次 low
    const r1 = ref.select(base, { stuckCount: 3, key: 'dig-loop' }, { turn: 1, step: 1 });
    assert.equal(r1.reasoningEffort, 'low');
    assert.equal(base.reasoningEffort, 'off', 'must not mutate base');

    // 下一拍：相同证据不再触发，自动归还 off
    const r2 = ref.select(base, { stuckCount: 3, key: 'dig-loop' }, { turn: 1, step: 2 });
    assert.equal(r2.reasoningEffort, 'off');

    // 2) 冷却测试：仅时间满足但请求数不足（requests - lastRequest = 2 - 1 = 1 < 2）不触发
    now += 2000;
    const r3 = ref.select(base, { consecutiveErrors: 3, key: 'err-a' }, { turn: 1, step: 3 });
    // requests=3, lastRequest=1 -> 3 - 1 = 2 >= 2 且时间满足 -> 触发！
    assert.equal(r3.reasoningEffort, 'low');
    assert.equal(ref.lastChoice.reason, 'repeated-consecutive-errors');

    // 3) 仅请求数满足但时间不足不触发
    now += 500;
    ref.select(base, null, { turn: 1, step: 4 });
    const r5 = ref.select(base, { noCommandRounds: 3, key: 'empty-1' }, { turn: 1, step: 5 });
    assert.equal(r5.reasoningEffort, 'off');

    // 4) 时间与请求数均满足后，空口无命令触发
    now += 1000;
    const r6 = ref.select(base, { noCommandRounds: 3, key: 'empty-1' }, { turn: 1, step: 6 });
    assert.equal(r6.reasoningEffort, 'low');
    assert.equal(ref.lastChoice.reason, 'repeated-replies-without-command');
});

test('EvidenceReflection never overrides explicit non-off thinking levels and respects AbortSignal', () => {
    const ref = new EvidenceReflection({ enabled: true });
    const ev = { stuckCount: 5, key: 'stuck-x' };

    for (const level of ['low', 'medium', 'high', 'auto', undefined]) {
        const base = { provider: 'openai', model: 'gpt-5', reasoningEffort: level };
        const out = ref.select(base, ev, { turn: 1, step: 1 });
        assert.equal(out.reasoningEffort, level);
    }
    assert.equal(ref.state.selections, 0);

    const ac = new AbortController();
    ac.abort();
    const offBase = { provider: 'openai', model: 'gpt-5', reasoningEffort: 'off' };
    assert.equal(ref.select(offBase, ev, { turn: 2, step: 1, signal: ac.signal }), offBase);
    assert.equal(ref.state.selections, 0);
});

test('EvidenceReflection lease restores off on next request and survives persistence reload', () => {
    let saved = null;
    const storage = { read: () => saved, write: (x) => { saved = structuredClone(x); } };
    const intent = { sessionId: 'sess-1', selectionSeq: 7 };
    const base = { provider: 'deepseek', model: 'deepseek-v4-flash', reasoningEffort: 'off' };
    const ev = { evidence: [{ kind: 'task', run: 'r1', taskId: 't1', observation: 'unchanged', phase: 'blocked', attempts: 3 }] };

    const p1 = new EvidenceReflection({ enabled: true }, storage);
    const low = p1.select(base, ev, { turn: 1, step: 1, intent });
    assert.equal(low.reasoningEffort, 'low');

    // 同一步幂等，不消耗第二次
    assert.equal(p1.select(low, ev, { turn: 1, step: 1, intent }).reasoningEffort, 'low');
    assert.equal(p1.state.selections, 1);

    // 即使上层把 low 持久传回来，下一拍也会凭 lease 自动归还 off
    const restored = p1.select(low, ev, { turn: 1, step: 2, intent });
    assert.equal(restored.reasoningEffort, 'off');

    // 进程重启后从持久化恢复仍能正确归还
    const p2 = new EvidenceReflection({ enabled: true }, storage);
    const restoredAfterReload = p2.select(low, ev, { turn: 1, step: 3, intent });
    assert.equal(restoredAfterReload.reasoningEffort, 'off');
});

test('normalizeEvidenceSnapshot unwraps .snapshot() objects', () => {
    const ctx = { snapshot: () => ({ stuckCount: 3, key: 'wrap-1' }) };
    const norm = normalizeEvidenceSnapshot(ctx);
    assert.equal(norm.evidence.length, 1);
    assert.equal(norm.evidence[0].kind, 'task');
    assert.equal(norm.evidence[0].attempts, 3);
});

test('EvidenceReflection handles DSH planReview (max 2 uses), decisionReview (1 use) and distinct method failures', () => {
    const ref = new EvidenceReflection({ enabled: true });
    const base = { provider: 'deepseek', model: 'deepseek-v4-flash', reasoningEffort: 'off' };

    // planReview: 同一 key 最多 2 次
    const planSnap = { planReview: { priority: { key: 'plan:mine-iron', count: 2 } } };
    assert.equal(ref.select(base, planSnap, { turn: 1, step: 1 }).reasoningEffort, 'low');
    assert.equal(ref.select(base, planSnap, { turn: 1, step: 2 }).reasoningEffort, 'low');
    assert.equal(ref.select(base, planSnap, { turn: 1, step: 3 }).reasoningEffort, 'off');

    // decisionReview: 同一 key 1 次
    const decKey = 'decision:' + 'a'.repeat(64);
    const decSnap = {
        decisionReview: {
            priority: {
                protocol: 'agent-mc-decision-review/v1',
                reviewNeeded: true,
                knownIdle: true,
                idleScope: 'registered-current-runtime',
                noToolRounds: 3,
                toolsAvailable: 5,
                key: decKey,
            },
        },
    };
    assert.equal(ref.select(base, decSnap, { turn: 2, step: 1 }).reasoningEffort, 'low');
    assert.equal(ref.select(base, decSnap, { turn: 2, step: 2 }).reasoningEffort, 'off');

    // method: 同一 sourceHash 需要 >=2 个不同 methodId
    const ref2 = new EvidenceReflection({ enabled: true });
    const m1 = { kind: 'method', run: 'r', methodId: 'm:1', sourceHash: 'b'.repeat(64) };
    assert.equal(ref2.select(base, { evidence: [m1, m1] }, { turn: 3, step: 1 }).reasoningEffort, 'off');
    assert.equal(ref2.select(base, { evidence: [m1, { ...m1, methodId: 'm:2' }] }, { turn: 3, step: 2 }).reasoningEffort, 'low');
});

// ── 3. Provider 单次 thinkingOverride 且不污染 this.params ───────────────────

test('applyThinkingOverride produces clean clones across dialects without mutating input', () => {
    const baseDeepseek = { thinking: { type: 'disabled' }, temperature: 0.7 };
    const dsLow = applyThinkingOverride(baseDeepseek, 'deepseek', 'low');
    assert.deepEqual(dsLow.thinking, { type: 'enabled' });
    assert.equal(dsLow.temperature, 0.7);
    assert.deepEqual(baseDeepseek.thinking, { type: 'disabled' }, 'original params mutated');

    const baseQwen = { enable_thinking: false };
    const qwLow = applyThinkingOverride(baseQwen, 'qwen', 'low');
    assert.equal(qwLow.enable_thinking, true);
    assert.equal(baseQwen.enable_thinking, false);

    // OpenAI gpt-4o 不支持 reasoning 参数，不应注入
    const gpt4o = applyThinkingOverride({}, 'openai', 'low', { model: 'gpt-4o', useChatCompletions: false });
    assert.equal(gpt4o.reasoning, undefined);
    assert.equal(gpt4o.reasoning_effort, undefined);

    // OpenAI gpt-5 Responses vs Chat Completions
    const gpt5Resp = applyThinkingOverride({ reasoning: { effort: 'none' } }, 'openai', 'low', { model: 'gpt-5', useChatCompletions: false });
    assert.deepEqual(gpt5Resp.reasoning, { effort: 'low' });
    const gpt5Chat = applyThinkingOverride({ reasoning_effort: 'none' }, 'openai', 'low', { model: 'gpt-5', useChatCompletions: true });
    assert.equal(gpt5Chat.reasoning_effort, 'low');

    // Gemini 2.5 vs 2.0
    const gem25 = applyThinkingOverride({ thinkingConfig: { thinkingBudget: 0 } }, 'google', 'low', { model: 'gemini-2.5-flash', nativeSdk: true });
    assert.deepEqual(gem25.thinkingConfig, { thinkingBudget: 512 });
    const gem20 = applyThinkingOverride({}, 'google', 'low', { model: 'gemini-2.0-flash', nativeSdk: true });
    assert.equal(gem20.thinkingConfig, undefined);

    // Anthropic: off -> disabled, low -> remove disabled
    const claudeOff = { thinking: { type: 'disabled' } };
    const claudeLow = applyThinkingOverride(claudeOff, 'anthropic', 'low', { model: 'claude-sonnet-4-6', nativeSdk: true });
    assert.equal(claudeLow.thinking, undefined);
    assert.deepEqual(claudeOff.thinking, { type: 'disabled' });
});

test('OpenAICompatible.sendRequest supports per-request thinkingOverride without mutating this.params', async () => {
    const calls = [];
    const instance = Object.create(OpenAICompatible.prototype);
    instance.spec = getProvider('deepseek');
    instance.model_name = 'deepseek-v4-flash';
    instance.params = { thinking: { type: 'disabled' } };
    instance._warned_reasoning = false;
    instance.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    calls.push(structuredClone(pack));
                    return { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] };
                },
            },
        },
    };

    const turns = [{ role: 'user', content: 'hi' }];
    await instance.sendRequest(turns, 'sys');
    await instance.sendRequest(turns, 'sys', '***', { thinkingOverride: 'low' });
    await instance.sendRequest(turns, 'sys');

    assert.deepEqual(calls[0].thinking, { type: 'disabled' });
    assert.deepEqual(calls[1].thinking, { type: 'enabled' });
    assert.deepEqual(calls[2].thinking, { type: 'disabled' });
    assert.deepEqual(instance.params, { thinking: { type: 'disabled' } });
});

test('OpenAICompatible and GPT fall back to base params without mutating this.params when thinkingOverride is rejected', async () => {
    // OpenAICompatible (openrouter dialect uses reasoning.effort)
    const oCalls = [];
    const oc = Object.create(OpenAICompatible.prototype);
    oc.spec = getProvider('openrouter');
    oc.model_name = 'openai/gpt-5';
    oc.params = { reasoning: { effort: 'none' } };
    oc._warned_reasoning = false;
    oc.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    oCalls.push(structuredClone(pack));
                    if (pack.reasoning?.effort === 'low') {
                        const err = new Error("Unsupported value: 'low' is not supported with the model. Supported values are: 'none'.");
                        err.code = 'unsupported_value';
                        err.param = 'reasoning.effort';
                        throw err;
                    }
                    return { choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }] };
                },
            },
        },
    };
    const out1 = await oc.sendRequest([{ role: 'user', content: 'hi' }], 'sys', '***', { thinkingOverride: 'low' });
    assert.equal(out1, 'recovered');
    assert.equal(oCalls.length, 2);
    assert.deepEqual(oCalls[0].reasoning, { effort: 'low' });
    assert.deepEqual(oCalls[1].reasoning, { effort: 'none' });
    assert.deepEqual(oc.params, { reasoning: { effort: 'none' } });

    // GPT Responses API
    const gCalls = [];
    const gpt = Object.create(GPT.prototype);
    gpt.model_name = 'gpt-5.4-mini';
    gpt.url = '';
    gpt.params = { reasoning: { effort: 'none' } };
    gpt.openai = {
        responses: {
            create: async (pack) => {
                gCalls.push(structuredClone(pack));
                if (pack.reasoning?.effort === 'low') {
                    const err = new Error("Unsupported value for reasoning.effort. Supported values are: 'none'.");
                    err.code = 'unsupported_value';
                    err.param = 'reasoning.effort';
                    throw err;
                }
                return { output_text: 'gpt-recovered' };
            },
        },
    };
    const out2 = await gpt.sendRequest([{ role: 'user', content: 'hi' }], 'sys', '***', { thinkingOverride: 'low' });
    assert.equal(out2, 'gpt-recovered');
    assert.equal(gCalls.length, 2);
    assert.deepEqual(gpt.params, { reasoning: { effort: 'none' } });
});

test('GPT.sendRequest supports per-request thinkingOverride on both Responses and Chat Completions without mutating this.params', async () => {
    // 1) Responses API (this.url falsy)
    const respCalls = [];
    const gptResp = Object.create(GPT.prototype);
    gptResp.model_name = 'gpt-5.4-mini';
    gptResp.url = '';
    gptResp.params = { reasoning: { effort: 'none' } };
    gptResp.openai = {
        responses: {
            create: async (pack) => {
                respCalls.push(structuredClone(pack));
                return { output_text: 'done' };
            },
        },
    };

    await gptResp.sendRequest([{ role: 'user', content: 'hi' }], 'sys', '***', { thinkingOverride: 'low' });
    await gptResp.sendRequest([{ role: 'user', content: 'hi' }], 'sys');
    assert.deepEqual(respCalls[0].reasoning, { effort: 'low' });
    assert.deepEqual(respCalls[1].reasoning, { effort: 'none' });
    assert.deepEqual(gptResp.params, { reasoning: { effort: 'none' } });

    // 2) Chat Completions API (this.url set)
    const chatCalls = [];
    const gptChat = Object.create(GPT.prototype);
    gptChat.model_name = 'gpt-5.4-mini';
    gptChat.url = 'https://proxy.example.com/v1';
    gptChat.params = { reasoning_effort: 'none' };
    gptChat.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    chatCalls.push(structuredClone(pack));
                    return { choices: [{ finish_reason: 'stop', message: { content: 'done' } }] };
                },
            },
        },
    };

    await gptChat.sendRequest([{ role: 'user', content: 'hi' }], 'sys', '***', { thinkingOverride: 'low' });
    await gptChat.sendRequest([{ role: 'user', content: 'hi' }], 'sys');
    assert.equal(chatCalls[0].reasoning_effort, 'low');
    assert.equal(chatCalls[1].reasoning_effort, 'none');
    assert.deepEqual(gptChat.params, { reasoning_effort: 'none' });
});

test('Claude.sendRequest supports per-request thinkingOverride without mutating this.params', async () => {
    const calls = [];
    const claude = Object.create(Claude.prototype);
    claude.model_name = 'claude-sonnet-4-6';
    claude.params = { thinking: { type: 'disabled' } };
    claude.anthropic = {
        messages: {
            create: async (pack) => {
                calls.push(structuredClone(pack));
                return { content: [{ type: 'text', text: 'hello' }] };
            },
        },
    };

    await claude.sendRequest([{ role: 'user', content: 'hi' }], 'sys', undefined, { thinkingOverride: 'low' });
    await claude.sendRequest([{ role: 'user', content: 'hi' }], 'sys');

    assert.equal(calls[0].thinking, undefined);
    assert.equal(calls[0].max_tokens, 4096);
    assert.deepEqual(calls[1].thinking, { type: 'disabled' });
    assert.deepEqual(claude.params, { thinking: { type: 'disabled' } }, 'Claude must not mutate this.params (including max_tokens)');
});

test('Gemini.sendRequest supports per-request thinkingOverride without mutating this.params', async () => {
    const calls = [];
    const gem = Object.create(Gemini.prototype);
    gem.model_name = 'gemini-2.5-flash';
    gem.params = { thinkingConfig: { thinkingBudget: 0 } };
    gem.genAI = {
        models: {
            generateContent: async (pack) => {
                calls.push(structuredClone(pack));
                return { text: 'ok' };
            },
        },
    };

    await gem.sendRequest([{ role: 'user', content: 'hi' }], 'sys', undefined, { thinkingOverride: 'low' });
    await gem.sendRequest([{ role: 'user', content: 'hi' }], 'sys');

    assert.deepEqual(calls[0].config.thinkingConfig, { thinkingBudget: 512 });
    assert.deepEqual(calls[1].config.thinkingConfig, { thinkingBudget: 0 });
    assert.deepEqual(gem.params, { thinkingConfig: { thinkingBudget: 0 } });
});

test('DeepSeek, Qwen, and OpenRouter sendRequest apply per-request thinkingOverride without mutating this.params', async () => {
    const turns = [{ role: 'user', content: 'hi' }];

    // 1) DeepSeek: thinking: { type: 'disabled' } -> { type: 'enabled' } -> { type: 'disabled' }
    const dsCalls = [];
    const ds = Object.create(DeepSeek.prototype);
    ds.model_name = 'deepseek-v4-flash';
    ds.params = { thinking: { type: 'disabled' } };
    ds.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    dsCalls.push(structuredClone(pack));
                    return { choices: [{ finish_reason: 'stop', message: { content: 'ds-ok' } }] };
                },
            },
        },
    };
    await ds.sendRequest(turns, 'sys');
    await ds.sendRequest(turns, 'sys', '***', { thinkingOverride: 'low' });
    await ds.sendRequest(turns, 'sys');
    assert.deepEqual(dsCalls[0].thinking, { type: 'disabled' });
    assert.deepEqual(dsCalls[1].thinking, { type: 'enabled' });
    assert.deepEqual(dsCalls[2].thinking, { type: 'disabled' });
    assert.deepEqual(ds.params, { thinking: { type: 'disabled' } });

    // 2) Qwen: enable_thinking: false -> true -> false
    const qwCalls = [];
    const qw = Object.create(Qwen.prototype);
    qw.model_name = 'qwen-plus';
    qw.params = { enable_thinking: false };
    qw.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    qwCalls.push(structuredClone(pack));
                    return { choices: [{ finish_reason: 'stop', message: { content: 'qw-ok' } }] };
                },
            },
        },
    };
    await qw.sendRequest(turns, 'sys');
    await qw.sendRequest(turns, 'sys', '***', { thinkingOverride: 'low' });
    await qw.sendRequest(turns, 'sys');
    assert.equal(qwCalls[0].enable_thinking, false);
    assert.equal(qwCalls[1].enable_thinking, true);
    assert.equal(qwCalls[2].enable_thinking, false);
    assert.deepEqual(qw.params, { enable_thinking: false });

    // 3) OpenRouter: reasoning: { effort: 'none' } -> { effort: 'low' } -> { effort: 'none' }
    const orCalls = [];
    const or = Object.create(OpenRouter.prototype);
    or.model_name = 'openai/gpt-5';
    or.params = { reasoning: { effort: 'none' } };
    or.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    orCalls.push(structuredClone(pack));
                    return { choices: [{ finish_reason: 'stop', message: { content: 'or-ok' } }] };
                },
            },
        },
    };
    await or.sendRequest(turns, 'sys');
    await or.sendRequest(turns, 'sys', '*', { thinkingOverride: 'low' });
    await or.sendRequest(turns, 'sys');
    assert.deepEqual(orCalls[0].reasoning, { effort: 'none' });
    assert.deepEqual(orCalls[1].reasoning, { effort: 'low' });
    assert.deepEqual(orCalls[2].reasoning, { effort: 'none' });
    assert.deepEqual(or.params, { reasoning: { effort: 'none' } });
});

test('DeepSeek, Qwen, and OpenRouter fall back to base params without mutating this.params when thinkingOverride is rejected', async () => {
    const turns = [{ role: 'user', content: 'hi' }];

    // 1) DeepSeek 400 rejection on thinking override
    const dsCalls = [];
    const ds = Object.create(DeepSeek.prototype);
    ds.model_name = 'deepseek-v4-flash';
    ds.params = { thinking: { type: 'disabled' } };
    ds.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    dsCalls.push(structuredClone(pack));
                    if (pack.thinking?.type === 'enabled') {
                        const err = new Error('Invalid parameter: thinking is not supported');
                        err.status = 400;
                        throw err;
                    }
                    return { choices: [{ finish_reason: 'stop', message: { content: 'ds-recovered' } }] };
                },
            },
        },
    };
    assert.equal(await ds.sendRequest(turns, 'sys', '***', { thinkingOverride: 'low' }), 'ds-recovered');
    assert.equal(dsCalls.length, 2);
    assert.deepEqual(dsCalls[0].thinking, { type: 'enabled' });
    assert.deepEqual(dsCalls[1].thinking, { type: 'disabled' });
    assert.deepEqual(ds.params, { thinking: { type: 'disabled' } });

    // 2) Qwen 400 rejection on enable_thinking override
    const qwCalls = [];
    const qw = Object.create(Qwen.prototype);
    qw.model_name = 'qwen-plus';
    qw.params = { enable_thinking: false };
    qw.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    qwCalls.push(structuredClone(pack));
                    if (pack.enable_thinking === true) {
                        const err = new Error('Invalid parameter: enable_thinking is not supported for this model');
                        err.status = 400;
                        throw err;
                    }
                    return { choices: [{ finish_reason: 'stop', message: { content: 'qw-recovered' } }] };
                },
            },
        },
    };
    assert.equal(await qw.sendRequest(turns, 'sys', '***', { thinkingOverride: 'low' }), 'qw-recovered');
    assert.equal(qwCalls.length, 2);
    assert.equal(qwCalls[0].enable_thinking, true);
    assert.equal(qwCalls[1].enable_thinking, false);
    assert.deepEqual(qw.params, { enable_thinking: false });

    // 3) OpenRouter unsupported_value rejection on reasoning.effort override
    const orCalls = [];
    const or = Object.create(OpenRouter.prototype);
    or.model_name = 'openai/gpt-5';
    or.params = { reasoning: { effort: 'none' } };
    or.openai = {
        chat: {
            completions: {
                create: async (pack) => {
                    orCalls.push(structuredClone(pack));
                    if (pack.reasoning?.effort === 'low') {
                        const err = new Error("Unsupported value: 'low' is not supported with the model. Supported values are: 'none'.");
                        err.code = 'unsupported_value';
                        err.param = 'reasoning.effort';
                        throw err;
                    }
                    return { choices: [{ finish_reason: 'stop', message: { content: 'or-recovered' } }] };
                },
            },
        },
    };
    assert.equal(await or.sendRequest(turns, 'sys', '*', { thinkingOverride: 'low' }), 'or-recovered');
    assert.equal(orCalls.length, 2);
    assert.deepEqual(orCalls[0].reasoning, { effort: 'low' });
    assert.deepEqual(orCalls[1].reasoning, { effort: 'none' });
    assert.deepEqual(or.params, { reasoning: { effort: 'none' } });
});

// ── 4. Prompter.promptConvo(messages, opts) 跨包契约 ────────────────────────

test('Prompter.promptConvo supports optional opts { thinkingOverride, retryEvidence } and preserves backward compatibility', async () => {
    const sendCalls = [];
    const makeFakePrompter = (baseThinking = 'off') => {
        const p = Object.create(Prompter.prototype);
        p.cooldown = 0;
        p.last_prompt_time = 0;
        p.thinking = baseThinking;
        p._chat_thinking = baseThinking;
        p._chat_provider = 'deepseek';
        p._chat_model_name = 'deepseek-v4-flash';
        p.evidence_reflection = new EvidenceReflection({ enabled: true, minIntervalMs: 1000, minRequests: 2, attempts: 3 });
        p.profile = { conversing: 'SYS $NAME' };
        p.convo_examples = null;
        p.agent = { name: 'Bot', task: { task_id: null } };
        p._saveLog = async () => {};
        p.chat_model = {
            sendRequest: async (...args) => {
                sendCalls.push(args);
                return 'reply';
            },
        };
        return p;
    };

    const msgs = [{ role: 'user', content: 'hello' }];

    // 1) 无 opts：保持 2 参数旧调用
    const p1 = makeFakePrompter('off');
    assert.equal(await p1.promptConvo(msgs), 'reply');
    assert.equal(sendCalls[0].length, 2);

    // 2) 显式 opts.thinkingOverride
    assert.equal(await p1.promptConvo(msgs, { thinkingOverride: 'low' }), 'reply');
    assert.equal(sendCalls[1].length, 4);
    assert.deepEqual(sendCalls[1][3], { thinkingOverride: 'low' });

    // 3) 结构化证据触发单次 low，下一拍自动归还 off（回退 2 参数）
    assert.equal(await p1.promptConvo(msgs, { retryEvidence: { stuckCount: 3, key: 'k1' } }), 'reply');
    assert.deepEqual(sendCalls[2][3], { thinkingOverride: 'low' });

    assert.equal(await p1.promptConvo(msgs, { retryEvidence: { stuckCount: 3, key: 'k1' } }), 'reply');
    assert.equal(sendCalls[3].length, 2, 'next beat must automatically return to off');

    // 4) 用户显式配置了非 off 思考档位：绝不覆盖
    const pHigh = makeFakePrompter('high');
    const prevLen = sendCalls.length;
    assert.equal(await pHigh.promptConvo(msgs, { retryEvidence: { stuckCount: 5, key: 'k2' } }), 'reply');
    assert.equal(sendCalls[prevLen].length, 2, 'explicit high thinking must never be overridden by reflection');
});

test('hasExplicitThinkingParams distinguishes explicit non-off params from off-dialect params', () => {
    // 显式非关闭参数 -> true
    assert.equal(hasExplicitThinkingParams({ reasoning: { effort: 'high' } }), true);
    assert.equal(hasExplicitThinkingParams({ reasoning: { effort: 'low' } }), true);
    assert.equal(hasExplicitThinkingParams({ reasoning_effort: 'high' }), true);
    assert.equal(hasExplicitThinkingParams({ thinking: { type: 'enabled', budget_tokens: 4096 } }), true);
    assert.equal(hasExplicitThinkingParams({ thinking: true }), true);
    assert.equal(hasExplicitThinkingParams({ enable_thinking: true }), true);
    assert.equal(hasExplicitThinkingParams({ thinking_budget: 2048 }), true);
    assert.equal(hasExplicitThinkingParams({ thinkingConfig: { thinkingBudget: 1024 } }), true);
    assert.equal(hasExplicitThinkingParams({ generationConfig: { thinkingConfig: { thinkingBudget: -1 } } }), true);
    assert.equal(hasExplicitThinkingParams({ extra_body: { google: { thinking_config: { thinking_budget: 512 } } } }), true);

    // 关闭参数或空参数 -> false（不能误拦截正常反思）
    assert.equal(hasExplicitThinkingParams(null), false);
    assert.equal(hasExplicitThinkingParams(undefined), false);
    assert.equal(hasExplicitThinkingParams({}), false);
    assert.equal(hasExplicitThinkingParams({ reasoning: { effort: 'none' } }), false);
    assert.equal(hasExplicitThinkingParams({ reasoning: { effort: 'off' } }), false);
    assert.equal(hasExplicitThinkingParams({ reasoning_effort: 'none' }), false);
    assert.equal(hasExplicitThinkingParams({ thinking: { type: 'disabled' } }), false);
    assert.equal(hasExplicitThinkingParams({ enable_thinking: false }), false);
    assert.equal(hasExplicitThinkingParams({ thinking_budget: 0 }), false);
    assert.equal(hasExplicitThinkingParams({ thinkingConfig: { thinkingBudget: 0 } }), false);
    assert.equal(hasExplicitThinkingParams({ generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }), false);
    assert.equal(hasExplicitThinkingParams({ extra_body: { google: { thinking_config: { thinking_budget: 0 } } } }), false);
});

test('Prompter.promptConvo never downgrades explicit model.params reasoning.effort=high when top-level thinking is unset', async () => {
    const msgs = [{ role: 'user', content: 'hello' }];

    const makePrompterWithParams = ({ profileModelParams, chatModelParams }) => {
        const calls = [];
        const p = Object.create(Prompter.prototype);
        p.cooldown = 0;
        p.last_prompt_time = 0;
        // 模拟未设顶层 thinking 时默认落成 'off'
        p.thinking = 'off';
        p._chat_thinking = 'off';
        p._chat_provider = 'openai';
        p._chat_model_name = 'gpt-5';
        p.evidence_reflection = new EvidenceReflection({ enabled: true, minIntervalMs: 1000, minRequests: 2, attempts: 3 });
        p.profile = {
            conversing: 'SYS $NAME',
            model: profileModelParams
                ? { api: 'openai', model: 'gpt-5', params: profileModelParams }
                : { api: 'openai', model: 'gpt-5' },
        };
        p.convo_examples = null;
        p.agent = { name: 'Bot', task: { task_id: null } };
        p._saveLog = async () => {};
        p.chat_model = {
            params: chatModelParams,
            sendRequest: async (...args) => {
                calls.push(args);
                return 'reply';
            },
        };
        return { p, calls };
    };

    // 1) profile.model.params 显式设 reasoning: { effort: 'high' }，未设顶层 thinking
    const caseProfile = makePrompterWithParams({
        profileModelParams: { reasoning: { effort: 'high' } },
        chatModelParams: { reasoning: { effort: 'high' } },
    });
    assert.equal(
        await caseProfile.p.promptConvo(msgs, { retryEvidence: { stuckCount: 5, key: 'explicit-high-1' } }),
        'reply'
    );
    assert.equal(caseProfile.calls.length, 1);
    assert.equal(caseProfile.calls[0].length, 2, 'must not pass thinkingOverride=low when model.params sets reasoning.effort=high');
    assert.equal(caseProfile.p.evidence_reflection.state.selections, 0);

    // 2) 仅 chat_model.params 存在显式思考参数（例如经由 _model_map 保留）也不得降级
    const caseModelOnly = makePrompterWithParams({
        profileModelParams: undefined,
        chatModelParams: { reasoning: { effort: 'high' } },
    });
    assert.equal(
        await caseModelOnly.p.promptConvo(msgs, { retryEvidence: { stuckCount: 5, key: 'explicit-high-2' } }),
        'reply'
    );
    assert.equal(caseModelOnly.calls[0].length, 2, 'must not override when chat_model.params sets reasoning.effort=high');

    // 3) 对照：_model_map 为 thinking='off' 注入的 reasoning: { effort: 'none' } 仍允许反思触发 low
    const caseOffInjected = makePrompterWithParams({
        profileModelParams: undefined,
        chatModelParams: { reasoning: { effort: 'none' } },
    });
    assert.equal(
        await caseOffInjected.p.promptConvo(msgs, { retryEvidence: { stuckCount: 3, key: 'off-injected-1' } }),
        'reply'
    );
    assert.deepEqual(caseOffInjected.calls[0][3], { thinkingOverride: 'low' });
});

// ── 5. _model_map 扫描安全 ──────────────────────────────────────────────────

test('_model_map does not misregister evidence_reflection.js as a provider', () => {
    const apis = listRegisteredApis();
    assert.ok(apis.includes('openai'));
    assert.ok(apis.includes('anthropic'));
    assert.ok(apis.includes('google'));
    assert.ok(apis.includes('deepseek'));
    assert.ok(!apis.includes('evidence_reflection'));
    assert.ok(!apis.includes('EvidenceReflection'));
});

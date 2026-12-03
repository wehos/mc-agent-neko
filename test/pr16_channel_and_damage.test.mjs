import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadAgentClass(overrides = {}) {
    const agentUrl = new URL('../src/agent/agent.js', import.meta.url);
    const source = readFileSync(agentUrl, 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace('export class Agent', 'class Agent');

    const chatCalls = [];
    const settingsMock = {
        chat_command_prefix: '@neko',
        chat_whitelist: [],
        only_chat_with: [],
        chat_ingame: true,
        speak: false,
        spawn_timeout: 30,
        render_bot_view: false,
        allow_vision: false,
        login_password: '',
        login_delay_ms: 10,
        ...overrides.settings,
    };

    const context = vm.createContext({
        console,
        setTimeout,
        clearTimeout,
        Date,
        process: { env: { MC_INGAME_CHAT_FLUSH_MS: '1', ...(overrides.env || {}) } },
        fs: { existsSync: () => true, writeFileSync: () => {}, appendFileSync: () => {}, readFileSync: () => '{}' },
        settings: settingsMock,
        serverProxy: { login: () => {}, getNumOtherAgents: () => 0, shutdown: () => {} },
        sendSkinStatusToServer: () => {},
        sendOutputToServer: () => {},
        wsServer: {
            forwardIngameChat: () => {},
            broadcast: () => {},
            broadcastAgentResponse: () => {},
            hasInflightTask: () => false,
            onTaskCompleted: () => {},
            markChatTaskComplete: () => {},
        },
        expandUserPath: (p) => p,
        isForgeServer: () => false,
        makeRespawnProbe: () => ({ onSpawn: () => {}, onDeath: () => {}, nearDeathPoint: () => false }),
        log: () => {},
        handleDisconnection: () => ({ msg: 'disconnected' }),
        deathAlertText: () => 'died',
        observeKeepInventory: () => null,
        countItems: () => 0,
        pickDeathLayers: () => ({}),
        handleTranslation: async (m) => m,
        handleEnglishTranslation: async (m) => m,
        containsCommand: () => null,
        dataPath: (...s) => s.join('/'),
        ...(overrides.globals || {}),
    });

    new vm.Script(`${source}\nglobalThis.TestAgent = Agent;`, {
        filename: agentUrl.pathname,
    }).runInContext(context);

    return { Agent: context.TestAgent, settingsMock, chatCalls };
}

function makeFakeBot(id = 100, username = 'Neko') {
    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.username = username;
    bot.entity = {
        id,
        position: {
            x: 0, y: 64, z: 0,
            offset(dx, dy, dz) { return { x: this.x + dx, y: this.y + dy, z: this.z + dz }; },
            distanceTo(other) {
                return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z);
            },
        },
        velocity: { x: 0, y: 0, z: 0 },
    };
    bot.entities = {};
    bot.players = {};
    bot.oxygenLevel = 20;
    bot.blockAt = () => ({ name: 'air' });
    bot._chatLog = [];
    bot.chat = (msg) => { bot._chatLog.push({ msg, at: Date.now() }); };
    return bot;
}

// ── 1. Chat command speaker passthrough ──────────────────────────────────────

test('PR #16: _routeIngameChat prefixes speaker into adminMission.submit text', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot();
    agent.bot.players = { Alice: { username: 'Alice' } };
    agent._missionEnabled = true;
    const submitted = [];
    agent.adminMission = { submit: (m) => submitted.push(m) };

    agent._routeIngameChat('Alice', '@neko 给我 10 个石头', { translate: 'chat.type.text' }, []);

    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].text, '[玩家 Alice 说] 给我 10 个石头');
    assert.equal(submitted[0].origin, 'chat');
});

test('PR #16: _routeIngameChat prefixes speaker into legacy respondFunc when mission disabled', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot();
    agent.bot.players = { Bob: { username: 'Bob' } };
    agent._missionEnabled = false;
    const calls = [];
    agent.respondFunc = (src, text) => calls.push({ src, text });

    agent._routeIngameChat('Bob', '@neko 帮我砍树', { translate: '<%s> %s' }, []);

    assert.deepEqual(calls, [{ src: 'admin', text: '[玩家 Bob 说] 帮我砍树' }]);
});

test('PR #17: _routeIngameChat keeps bare ! commands unprefixed for AdminMission lifecycle and legacy respondFunc', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot();
    agent.bot.players = { Alice: { username: 'Alice' }, Bob: { username: 'Bob' } };
    agent._missionEnabled = true;
    const submitted = [];
    agent.adminMission = { submit: (m) => submitted.push(m) };

    agent._routeIngameChat('Alice', '!endGoal', { translate: 'chat.type.text' }, []);
    agent._routeIngameChat('Alice', '!cannotComplete("blocked")', { translate: 'chat.type.text' }, []);
    agent._routeIngameChat('Alice', '@neko !endGoal', { translate: 'chat.type.text' }, []);

    assert.deepEqual(submitted.map(m => m.text), [
        '!endGoal',
        '!cannotComplete("blocked")',
        '!endGoal',
    ]);

    agent._missionEnabled = false;
    const calls = [];
    agent.respondFunc = (src, text) => calls.push({ src, text });
    agent._routeIngameChat('Bob', '!stats', { translate: '<%s> %s' }, []);
    assert.deepEqual(calls, [{ src: 'admin', text: '!stats' }]);
});

// ── 2. Auto /login guard & skin ordering (Defect #1) ─────────────────────────

test('PR #16 Defect #1: unset/empty login_password NEVER sends /login undefined and runs skin immediately', async () => {
    const { Agent } = loadAgentClass({
        settings: { login_password: undefined, login_delay_ms: 10 },
    });
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.prompter = { profile: { skin: null } };
    agent.bot = makeFakeBot();
    agent.setupBotEventHandlers(agent.bot);

    agent.bot.emit('login');
    await new Promise(r => setTimeout(r, 40));

    const msgs = agent.bot._chatLog.map(c => c.msg);
    assert.ok(!msgs.some(m => m.startsWith('/login')), `must never send /login when unconfigured, got: ${msgs}`);
    assert.deepEqual(msgs, ['/skin clear']);
    if (agent._spawnTimeout) clearTimeout(agent._spawnTimeout);
});

test('PR #16: configured login_password delays /login and schedules skin after /login', async () => {
    const { Agent } = loadAgentClass({
        settings: { login_password: 'secret123', login_delay_ms: 15 },
    });
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.prompter = { profile: { skin: null } };
    agent.bot = makeFakeBot();
    agent.setupBotEventHandlers(agent.bot);

    agent.bot.emit('login');
    // Immediately after login, neither /login nor /skin should have fired yet
    assert.equal(agent.bot._chatLog.length, 0);

    // After loginDelay (15ms) + margin, /login should have fired, /skin still pending (loginDelay + 2500ms)
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(agent.bot._chatLog.map(c => c.msg), ['/login secret123']);
    if (agent._spawnTimeout) clearTimeout(agent._spawnTimeout);
});

test('PR #16: stale login timer does not fire after reconnect swaps this.bot', async () => {
    const { Agent } = loadAgentClass({
        settings: { login_password: 'secret123', login_delay_ms: 30 },
    });
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.prompter = { profile: { skin: null } };
    const oldBot = makeFakeBot(100);
    agent.bot = oldBot;
    agent.setupBotEventHandlers(oldBot);

    oldBot.emit('login');
    // Swap bot before 30ms timer fires
    const newBot = makeFakeBot(200);
    agent.bot = newBot;
    oldBot._disposed = true;

    await new Promise(r => setTimeout(r, 60));
    assert.equal(oldBot._chatLog.length, 0);
    assert.equal(newBot._chatLog.length, 0);
    if (agent._spawnTimeout) clearTimeout(agent._spawnTimeout);
});

// ── 3. damage_event & _inferDamageCause (Defects #2, #3, #4, #5) ─────────────

test('PR #16 Defect #2: damage_event ignores packets for other entities (entityId !== bot.entity.id)', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot(100);
    agent.bot.entities = {
        50: { id: 50, type: 'mob', name: 'zombie', position: { x: 4, y: 64, z: 0 } },
    };
    agent._attachDamageEventListener(agent.bot);

    // Another entity (id=999) got hit by zombie (id=50 -> sourceCauseId=51)
    agent.bot._client.emit('damage_event', { entityId: 999, sourceCauseId: 51 });
    assert.equal(agent._lastDamageSource, null);

    // Now bot itself (id=100) gets hit by zombie (id=50 -> sourceCauseId=51)
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 51 });
    assert.equal(agent._lastDamageSource?.entityId, 50);
    assert.equal(agent._lastDamageSource?.name, 'zombie');
    assert.equal(agent._lastDamageSource?.isPlayer, false);
});

test('PR #16 Defect #3: reconnect attaches damage_event to new bot._client and resets stale _lastDamageSource', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.prompter = { profile: { skin: null } };

    const bot1 = makeFakeBot(100);
    bot1.entities = { 10: { id: 10, type: 'mob', name: 'creeper' } };
    agent.bot = bot1;
    agent.setupBotEventHandlers(bot1);
    bot1._client.emit('damage_event', { entityId: 100, sourceCauseId: 11 });
    assert.equal(agent._lastDamageSource?.name, 'creeper');

    // Simulate reconnect with a brand-new bot2
    bot1._disposed = true;
    const bot2 = makeFakeBot(200);
    bot2.entities = { 20: { id: 20, type: 'mob', name: 'skeleton' } };
    agent.bot = bot2;
    agent.setupBotEventHandlers(bot2);

    // Stale _lastDamageSource from bot1 must be cleared on reconnect
    assert.equal(agent._lastDamageSource, null);

    // Old bot1 events must be ignored
    bot1._client.emit('damage_event', { entityId: 100, sourceCauseId: 11 });
    assert.equal(agent._lastDamageSource, null);

    // New bot2 damage_event must work
    bot2._client.emit('damage_event', { entityId: 200, sourceCauseId: 21 });
    assert.equal(agent._lastDamageSource?.name, 'skeleton');
    assert.equal(agent._lastDamageSource?.entityId, 20);
    if (agent._spawnTimeout) clearTimeout(agent._spawnTimeout);
});

test('PR #16 Defect #4: environmental damage (sourceCauseId <= 0) clears old _lastDamageSource', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot(100);
    agent.bot.entities = {
        50: { id: 50, type: 'mob', name: 'zombie', position: { x: 10, y: 64, z: 0 } },
    };
    agent._attachDamageEventListener(agent.bot);

    // Hit by zombie first
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 51 });
    assert.equal(agent._lastDamageSource?.name, 'zombie');

    // 500ms later: environmental damage (e.g. fall/fire) arrives with sourceCauseId = 0
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 0 });
    assert.equal(agent._lastDamageSource, null, 'environmental damage must clear stale attacker');

    // Simulate standing in fire -> _inferDamageCause must NOT blame zombie
    agent.bot.blockAt = () => ({ name: 'fire' });
    const cause = agent._inferDamageCause();
    assert.equal(cause.environment, 'fire');
    assert.equal(cause.attacker, undefined);
});

test('PR #16 Defect #5: sourceCauseId is NOT conflated with sourceEntityId; verified mob wins over closer player', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot(100);
    agent.bot.entities = {
        50: { id: 50, type: 'mob', name: 'zombie', position: { x: 4, y: 64, z: 0 } },
        60: { id: 60, type: 'player', username: 'Wehos', position: { x: 1, y: 64, z: 0 } },
    };
    agent.bot.players = {
        Wehos: { username: 'Wehos', entity: agent.bot.entities[60] },
    };
    agent._attachDamageEventListener(agent.bot);

    // Packet with only sourceEntityId (no sourceCauseId / sourceDirectId) must NOT be misparsed as +1 offset
    agent.bot._client.emit('damage_event', { entityId: 100, sourceEntityId: 61 });
    assert.equal(agent._lastDamageSource, null);

    // Real damage_event from zombie (id=50 -> sourceCauseId=51) while player Wehos stands at distance 1
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 51, sourceDirectId: 51 });
    const cause = agent._inferDamageCause();
    assert.equal(cause.attacker.kind, 'zombie');
    assert.equal(cause.attacker.verified, true);
    assert.equal(cause.attacker.name, undefined);
});

test('PR #16: _inferDamageCause uses verified player attacker and falls back after 3s expiry', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot(100);
    agent.bot.entities = {
        50: { id: 50, type: 'mob', name: 'zombie', position: { x: 2, y: 64, z: 0 } },
        60: { id: 60, type: 'player', username: 'Alice', position: { x: 10, y: 64, z: 0 } },
    };
    agent._attachDamageEventListener(agent.bot);

    // Alice shoots arrow from 10 blocks away (sourceCauseId = 61) while zombie is 2 blocks away
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 61, sourceDirectId: 999 });
    const cause = agent._inferDamageCause();
    assert.equal(cause.attacker.kind, 'player');
    assert.equal(cause.attacker.name, 'Alice');
    assert.equal(cause.attacker.verified, true);

    // Expire _lastDamageSource past 3s -> heuristic should fall back to nearby zombie
    agent._lastDamageSource.at = Date.now() - 3500;
    const expiredCause = agent._inferDamageCause();
    assert.equal(expiredCause.attacker.kind, 'zombie');
    assert.equal(expiredCause.attacker.verified, undefined);
});

test('PR #17: damage_event prefers player username over generic ent.name="player" and announces real name on death', () => {
    const { Agent } = loadAgentClass();
    const agent = Object.create(Agent.prototype);
    agent.name = 'Neko';
    agent.bot = makeFakeBot(100);
    agent.bot.entities = {
        50: { id: 50, type: 'mob', name: 'Zombie', displayName: 'Zombie', position: { x: 4, y: 64, z: 0 } },
        60: { id: 60, type: 'player', name: 'player', displayName: 'Player', username: 'Alice', position: { x: 2, y: 64, z: 0 } },
    };
    agent._attachDamageEventListener(agent.bot);

    // Player entity has both name: 'player' and username: 'Alice'
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 61 });
    assert.equal(agent._lastDamageSource?.isPlayer, true);
    assert.equal(agent._lastDamageSource?.name, 'Alice');

    const playerCause = agent._inferDamageCause();
    assert.equal(playerCause.attacker.kind, 'player');
    assert.equal(playerCause.attacker.name, 'Alice');
    assert.equal(playerCause.attacker.verified, true);
    assert.equal(agent._deathCauseText(playerCause), '被 Alice 打死了');

    // Mob entity still uses lowercase mob name for MOB lookup
    agent.bot._client.emit('damage_event', { entityId: 100, sourceCauseId: 51 });
    assert.equal(agent._lastDamageSource?.isPlayer, false);
    assert.equal(agent._lastDamageSource?.name, 'zombie');

    const mobCause = agent._inferDamageCause();
    assert.equal(mobCause.attacker.kind, 'zombie');
    assert.equal(agent._deathCauseText(mobCause), '被僵尸打死了');
});

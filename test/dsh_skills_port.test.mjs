import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import minecraftData from 'minecraft-data';
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';

import * as skills from '../src/agent/library/skills.js';
import { getCommand, parseCommandMessage } from '../src/agent/commands/index.js';
import { actionsList } from '../src/agent/commands/actions.js';
import { queryList, createReadoutGate, resetReadoutGate } from '../src/agent/commands/queries.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fastSleep = async () => {};

function makeBot(overrides = {}) {
    const pos = new Vec3(0, 64, 0);
    return {
        username: 'TestBot',
        output: '',
        entity: { position: pos, height: 1.8 },
        entities: {},
        players: {},
        experience: { level: 30 },
        inventory: {
            slots: [],
            items: () => [],
        },
        findBlock: () => null,
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        setControlState: () => {},
        openFurnace: async () => { throw new Error('not mocked'); },
        openEnchantmentTable: async () => { throw new Error('not mocked'); },
        closeWindow: () => {},
        ...overrides,
    };
}

// ── 1. doEnchant & !enchant ───────────────────────────────────────────────────

test('doEnchant: prechecks missing item, table, lapis, and experience level', async () => {
    const bot = makeBot();

    let msg = await skills.doEnchant(bot, '', null, { sleep: fastSleep });
    assert.match(msg, /itemType is required/i);

    msg = await skills.doEnchant(bot, 'iron_sword', null, { sleep: fastSleep });
    assert.match(msg, /No iron_sword in inventory/i);

    bot.inventory.items = () => [{ name: 'iron_sword', count: 1 }];
    msg = await skills.doEnchant(bot, 'iron_sword', null, { sleep: fastSleep });
    assert.match(msg, /No enchanting table nearby/i);

    bot.findBlock = ({ matching }) => {
        const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
        return matching(blk) ? blk : null;
    };
    msg = await skills.doEnchant(bot, 'iron_sword', null, { sleep: fastSleep });
    assert.match(msg, /No lapis_lazuli in inventory/i);

    bot.inventory.items = () => [
        { name: 'iron_sword', count: 1 },
        { name: 'lapis_lazuli', count: 5 },
    ];
    bot.experience = { level: 0 };
    msg = await skills.doEnchant(bot, 'iron_sword', null, { sleep: fastSleep });
    assert.match(msg, /Not enough experience/i);
});

test('doEnchant: auto-picks highest affordable offer, waits for delayed offers, and closes table', async () => {
    let closed = false;
    let enchantedIdx = -1;
    let pollCount = 0;
    const et = {
        get enchantments() {
            pollCount++;
            // Simulate offers arriving on 2nd poll
            return pollCount < 2 ? [] : [{ level: 3 }, { level: 12 }, { level: 30 }];
        },
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async (idx) => { enchantedIdx = idx; },
        takeTargetItem: async () => ({ name: 'iron_sword' }),
        close: () => { closed = true; },
    };
    let openCalls = 0;
    const bot = makeBot({
        experience: { level: 15 },
        inventory: {
            items: () => [
                { name: 'iron_sword', count: 1 },
                { name: 'lapis_lazuli', count: 3 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => {
            openCalls++;
            if (openCalls === 1) throw new Error('Event windowOpen did not fire within timeout');
            return et;
        },
    });

    const msg = await skills.doEnchant(bot, 'iron_sword', null, {
        sleep: fastSleep,
        offerTimeoutMs: 500,
        offerPollMs: 1,
    });
    assert.equal(openCalls, 2, 'should retry once on windowOpen timeout');
    assert.equal(enchantedIdx, 1, 'should auto-pick level 12 offer (index 1)');
    assert.equal(closed, true, 'must close enchanting table in finally');
    assert.match(msg, /Enchanted iron_sword with option 2 \(cost 12 levels \+ lapis\)/);
});

test('doEnchant: explicit slot choice, insufficient level rejection, and empty offers timeout', async () => {
    let closed = 0;
    let enchantedIdx = -1;
    const makeTable = (offers) => ({
        enchantments: offers,
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async (idx) => { enchantedIdx = idx; },
        takeTargetItem: async () => ({ name: 'diamond_pickaxe' }),
        close: () => { closed++; },
    });

    const bot = makeBot({
        experience: { level: 10 },
        inventory: {
            items: () => [
                { name: 'diamond_pickaxe', count: 1 },
                { name: 'lapis_lazuli', count: 4 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchantment_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => makeTable([{ level: 4 }, { level: 9 }, { level: 22 }]),
    });

    // Explicit affordable choice (object form)
    let msg = await skills.doEnchant(bot, { itemType: 'diamond_pickaxe', choice: 0 }, { sleep: fastSleep });
    assert.equal(enchantedIdx, 0);
    assert.match(msg, /option 1 \(cost 4 levels/);

    // Explicit unaffordable choice (index 2 needs 22 > 10)
    msg = await skills.doEnchant(bot, 'diamond_pickaxe', 2, { sleep: fastSleep });
    assert.match(msg, /Option 3 costs level 22 but you have 10/);

    // All offers too expensive in auto mode
    bot.openEnchantmentTable = async () => makeTable([{ level: 15 }, { level: 20 }, { level: 30 }]);
    msg = await skills.doEnchant(bot, 'diamond_pickaxe', -1, { sleep: fastSleep });
    assert.match(msg, /All offers need more levels than you have \(10\)/);

    // No offers returned within timeout
    bot.openEnchantmentTable = async () => makeTable([]);
    msg = await skills.doEnchant(bot, 'diamond_pickaxe', null, {
        sleep: async () => new Promise((r) => setTimeout(r, 5)),
        offerTimeoutMs: 15,
        offerPollMs: 5,
    });
    assert.match(msg, /offered no enchantments/i);
    assert.equal(closed, 4, 'every exit path must close the enchanting table');
});

test('doEnchant: waits past Mineflayer level=-1 placeholder offers before selecting', async () => {
    let closed = false;
    let enchantedIdx = -1;
    let pollCount = 0;
    const et = {
        get enchantments() {
            pollCount++;
            // Poll 1: Mineflayer initial placeholder slots (all -1)
            if (pollCount === 1) return [{ level: -1 }, { level: -1 }, { level: -1 }];
            // Poll 2: partial packet arrival (only first slot updated)
            if (pollCount === 2) return [{ level: 6 }, { level: -1 }, { level: -1 }];
            // Poll 3: all three offers initialized
            return [{ level: 6 }, { level: 15 }, { level: 30 }];
        },
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async (idx) => { enchantedIdx = idx; },
        takeTargetItem: async () => ({ name: 'diamond_sword' }),
        close: () => { closed = true; },
    };
    const bot = makeBot({
        experience: { level: 30 },
        inventory: {
            items: () => [
                { name: 'diamond_sword', count: 1 },
                { name: 'lapis_lazuli', count: 3 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => et,
    });

    const msg = await skills.doEnchant(bot, 'diamond_sword', -1, {
        sleep: fastSleep,
        offerTimeoutMs: 500,
        offerPollMs: 1,
    });
    assert.equal(pollCount, 3, 'must keep waiting until all placeholder -1 offers become non-negative');
    assert.equal(enchantedIdx, 2, 'should select level 30 offer once initialized');
    assert.equal(closed, true, 'must close enchanting table in finally');
    assert.match(msg, /Enchanted diamond_sword with option 3 \(cost 30 levels \+ lapis\)/);
});

test('doEnchant: wakes via ready event when placeholder -1 offers become ready and cleans up listener', async () => {
    let closed = false;
    let enchantedIdx = -1;
    const et = new EventEmitter();
    et.enchantments = [{ level: -1 }, { level: -1 }, { level: -1 }];
    et.putTargetItem = async () => {};
    et.putLapis = async () => {
        setTimeout(() => {
            et.enchantments = [{ level: 5 }, { level: 14 }, { level: 28 }];
            et.emit('ready');
        }, 10);
    };
    et.enchant = async (idx) => { enchantedIdx = idx; };
    et.takeTargetItem = async () => ({ name: 'diamond_pickaxe' });
    et.close = () => { closed = true; };

    const bot = makeBot({
        experience: { level: 30 },
        inventory: {
            items: () => [
                { name: 'diamond_pickaxe', count: 1 },
                { name: 'lapis_lazuli', count: 3 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => et,
    });

    const msg = await skills.doEnchant(bot, 'diamond_pickaxe', -1, {
        offerTimeoutMs: 1000,
        offerPollMs: 250,
    });
    assert.equal(enchantedIdx, 2);
    assert.equal(closed, true);
    assert.equal(et.listenerCount('ready'), 0, 'ready listener must be removed after wait');
    assert.match(msg, /Enchanted diamond_pickaxe with option 3 \(cost 28 levels \+ lapis\)/);
});

test('doEnchant: times out cleanly and closes table if offers stay at level=-1', async () => {
    let closed = false;
    let enchantCalled = false;
    const et = {
        enchantments: [{ level: -1 }, { level: -1 }, { level: -1 }],
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async () => { enchantCalled = true; },
        takeTargetItem: async () => ({ name: 'iron_sword' }),
        close: () => { closed = true; },
    };
    const bot = makeBot({
        experience: { level: 30 },
        inventory: {
            items: () => [
                { name: 'iron_sword', count: 1 },
                { name: 'lapis_lazuli', count: 3 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => et,
    });

    const msg = await skills.doEnchant(bot, 'iron_sword', -1, {
        sleep: async () => new Promise((r) => setTimeout(r, 5)),
        offerTimeoutMs: 20,
        offerPollMs: 5,
    });
    assert.equal(enchantCalled, false, 'must not enchant when offers never initialized');
    assert.equal(closed, true, 'must close enchanting table on placeholder timeout');
    assert.match(msg, /offered no enchantments/i);
    assert.match(msg, /timed out/i);
});

test('doEnchant: auto-pick respects lapis count per slot (30 xp + 1 lapis picks slot 0)', async () => {
    let closed = false;
    let enchantedIdx = -1;
    const et = {
        enchantments: [{ level: 5 }, { level: 15 }, { level: 30 }],
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async (idx) => { enchantedIdx = idx; },
        takeTargetItem: async () => ({ name: 'diamond_sword' }),
        close: () => { closed = true; },
    };
    const bot = makeBot({
        experience: { level: 30 },
        inventory: {
            items: () => [
                { name: 'diamond_sword', count: 1 },
                { name: 'lapis_lazuli', count: 1 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => et,
    });

    const msg = await skills.doEnchant(bot, 'diamond_sword', -1, { sleep: fastSleep });
    assert.equal(enchantedIdx, 0, 'with only 1 lapis, auto mode must pick slot 0 instead of slot 2');
    assert.equal(closed, true, 'must close enchanting table in finally');
    assert.match(msg, /Enchanted diamond_sword with option 1 \(cost 5 levels \+ lapis\)/);
});

test('doEnchant: explicit slot choice rejects when lapis is insufficient without calling enchant and closes table', async () => {
    let closed = false;
    let enchantCalled = false;
    const et = {
        enchantments: [{ level: 5 }, { level: 15 }, { level: 30 }],
        lapisItem: { name: 'lapis_lazuli', count: 1 },
        putTargetItem: async () => {},
        putLapis: async () => {},
        enchant: async () => { enchantCalled = true; },
        takeTargetItem: async () => ({ name: 'diamond_sword' }),
        close: () => { closed = true; },
    };
    const bot = makeBot({
        experience: { level: 30 },
        inventory: {
            items: () => [
                { name: 'diamond_sword', count: 1 },
                { name: 'lapis_lazuli', count: 1 },
            ],
        },
        findBlock: ({ matching }) => {
            const blk = { name: 'enchanting_table', position: new Vec3(1, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openEnchantmentTable: async () => et,
    });

    const msg = await skills.doEnchant(bot, 'diamond_sword', 2, { sleep: fastSleep });
    assert.equal(enchantCalled, false, 'must never call et.enchant() when lapis is insufficient for chosen slot');
    assert.equal(closed, true, 'must safely close enchanting table on insufficient lapis rejection');
    assert.match(msg, /Option 3 requires 3 lapis_lazuli but you only have 1/i);
});

test('!enchant command is registered and validates arguments', async () => {
    const cmd = actionsList.find((c) => c.name === '!enchant');
    assert.ok(cmd, '!enchant should be registered in actionsList');
    assert.equal(getCommand('!enchant'), cmd);
    assert.equal(cmd.params.item_name.type, 'ItemName');
    assert.equal(cmd.params.choice.type, 'int');
    assert.deepEqual(cmd.params.choice.domain, [-1, 2, '[]']);

    // Verify wrong arity is rejected by parseCommandMessage
    const wrongArity = parseCommandMessage('!enchant("iron_sword")');
    assert.equal(typeof wrongArity, 'string');
    assert.match(wrongArity, /requires 2 args/);

    // Verify command dispatch invokes skills.doEnchant via agent.actions.runAction
    const bot = makeBot();
    const agent = {
        bot,
        actions: {
            runAction: async (_label, fn) => {
                await fn();
                return { interrupted: false, timedout: false, message: bot.output };
            },
        },
    };
    const out = await cmd.perform(agent, 'iron_sword', -1);
    assert.match(out, /No iron_sword in inventory/i);
});

// ── 2. viewFurnaceContent & !viewFurnace ──────────────────────────────────────

test('viewFurnaceContent: reports input/fuel/output/progressSeconds and always closes window', async () => {
    let closed = false;
    let openCalls = 0;
    const furnace = {
        inputItem: () => ({ name: 'raw_iron', count: 5 }),
        fuelItem: () => ({ name: 'coal', count: 3 }),
        outputItem: () => ({ name: 'iron_ingot', count: 2 }),
        progressSeconds: 7.2,
        close: () => { closed = true; },
    };
    const bot = makeBot({
        findBlock: ({ matching }) => {
            const blk = { name: 'blast_furnace', position: new Vec3(2, 64, 0) };
            return matching(blk) ? blk : null;
        },
        openFurnace: async () => {
            openCalls++;
            if (openCalls === 1) throw new Error('windowOpen did not fire');
            return furnace;
        },
    });

    const report = await skills.viewFurnaceContent(bot, 16, { sleep: fastSleep });
    assert.equal(openCalls, 2);
    assert.equal(closed, true);
    assert.match(report, /blast_furnace at \(2, 64, 0\):/);
    assert.match(report, /- input: raw_iron x5/);
    assert.match(report, /- fuel: coal x3/);
    assert.match(report, /- output: iron_ingot x2, ~8s left/);
});

test('viewFurnaceContent: handles missing furnace and empty slots cleanly', async () => {
    const bot = makeBot();
    const noMsg = await skills.viewFurnaceContent(bot, 16, { sleep: fastSleep });
    assert.match(noMsg, /No furnace\/blast_furnace\/smoker found nearby/i);

    let closeWindowCalled = false;
    const emptyFurnace = {
        inputItem: () => null,
        fuelItem: () => null,
        outputItem: () => null,
        progressSeconds: null,
    };
    bot.findBlock = ({ matching }) => {
        const blk = { name: 'smoker', position: new Vec3(1, 64, 1) };
        return matching(blk) ? blk : null;
    };
    bot.openFurnace = async () => emptyFurnace;
    bot.closeWindow = () => { closeWindowCalled = true; };

    const report = await skills.viewFurnaceContent(bot, 16, { sleep: fastSleep });
    assert.equal(closeWindowCalled, true, 'falls back to bot.closeWindow when furnace.close is absent');
    assert.match(report, /- input: empty/);
    assert.match(report, /- fuel: empty/);
    assert.match(report, /- output: empty/);
    assert.doesNotMatch(report, /left/);
});

test('!viewFurnace command is registered and parses with zero args', () => {
    const cmd = actionsList.find((c) => c.name === '!viewFurnace');
    assert.ok(cmd, '!viewFurnace should be registered in actionsList');
    assert.equal(getCommand('!viewFurnace'), cmd);

    const parsed = parseCommandMessage('!viewFurnace');
    assert.equal(typeof parsed, 'object');
    assert.deepEqual(parsed.args, []);
});

// ── 3. resyncPulse ────────────────────────────────────────────────────────────

test('resyncPulse: executes vertical jump + four-directional jump pulses and clears controls', async () => {
    const events = [];
    const state = {};
    const bot = makeBot({
        setControlState: (k, v) => {
            state[k] = v;
            events.push(`${k}:${v}`);
        },
    });

    const ok = await skills.resyncPulse(bot, { sleep: fastSleep });
    assert.equal(ok, true);
    assert.equal(events[0], 'jump:true');
    assert.equal(events[1], 'jump:false');
    for (const dir of ['forward', 'back', 'left', 'right']) {
        assert.ok(events.includes(`${dir}:true`), `missing ${dir}:true`);
        assert.ok(events.includes(`${dir}:false`), `missing ${dir}:false`);
        assert.equal(state[dir], false, `${dir} must be released`);
    }
    assert.equal(state.jump, false, 'jump must be released');
});

test('resyncPulse: stops early on interrupt_code and wires into goToGoal', async () => {
    const dirsPressed = [];
    const bot = makeBot({
        setControlState: (k, v) => {
            if (v && k !== 'jump') {
                dirsPressed.push(k);
                bot.interrupt_code = true;
            }
        },
    });
    await skills.resyncPulse(bot, { sleep: fastSleep });
    assert.equal(dirsPressed.length, 1, 'interrupt_code should stop remaining directions');

    const src = fs.readFileSync(path.join(root, 'src/agent/library/skills.js'), 'utf8');
    assert.match(src, /await resyncPulse\(bot\);/, 'goToGoal should invoke resyncPulse for wedged recovery');
});

// ── 4. Amanatides-Woo DDA hasLineOfSight ──────────────────────────────────────

test('hasLineOfSight: traverses transparently through glass/leaves/water/ice/cobweb and blocks on solid walls', () => {
    const makeGridBot = (blocks) => makeBot({
        blockAt: (p) => blocks[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`] || { name: 'air', boundingBox: 'empty' },
    });

    // Same cell -> true
    assert.equal(
        skills.hasLineOfSight(makeGridBot({}), { x: 0.2, y: 64.5, z: 0.2 }, { x: 0.8, y: 64.9, z: 0.8 }),
        true,
    );

    // Transparent blocks along x=1..5 -> true
    const transparentBot = makeGridBot({
        '1,64,0': { name: 'glass', boundingBox: 'block' },
        '2,64,0': { name: 'oak_leaves', boundingBox: 'block' },
        '3,64,0': { name: 'water', boundingBox: 'empty' },
        '4,64,0': { name: 'packed_ice', boundingBox: 'block' },
        '5,64,0': { name: 'cobweb', boundingBox: 'block' },
    });
    assert.equal(
        skills.hasLineOfSight(transparentBot, { x: 0.5, y: 64.5, z: 0.5 }, { x: 6.5, y: 64.5, z: 0.5 }),
        true,
    );

    // Solid stone wall at x=3 -> false
    const walledBot = makeGridBot({
        '3,64,0': { name: 'stone', boundingBox: 'block' },
    });
    assert.equal(
        skills.hasLineOfSight(walledBot, { x: 0.5, y: 64.5, z: 0.5 }, { x: 6.5, y: 64.5, z: 0.5 }),
        false,
    );

    // Diagonal 3D DDA: pillar at (2, 64, 2) occludes (0.5,64.5,0.5) -> (4.5,64.5,4.5)
    const diagBot = makeGridBot({
        '2,64,2': { name: 'cobblestone', boundingBox: 'block' },
    });
    assert.equal(
        skills.hasLineOfSight(diagBot, { x: 0.5, y: 64.5, z: 0.5 }, { x: 4.5, y: 64.5, z: 4.5 }),
        false,
    );
    // Offset ray misses pillar -> true
    assert.equal(
        skills.hasLineOfSight(diagBot, { x: 0.5, y: 64.5, z: 0.5 }, { x: 4.5, y: 64.5, z: 0.5 }),
        true,
    );
});

// ── 5. Base protection zone (exclusionAreasBreak) ─────────────────────────────

test('base protection: loadBaseProtectConfig, createBaseProtectExclusion, applyBaseProtection, and Movements hook', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-protect-test-'));
    try {
        const cfgFile = path.join(tmpDir, 'base-protect.json');
        fs.writeFileSync(cfgFile, JSON.stringify({ x: 100, y: 64, z: -50, r: 12 }), 'utf8');

        const zone = skills.loadBaseProtectConfig({ configPath: cfgFile });
        assert.deepEqual(zone, { x: 100, y: 64, z: -50, r: 12 });

        // Default radius = 16 when omitted
        const defaultFile = path.join(tmpDir, 'default.json');
        fs.writeFileSync(defaultFile, JSON.stringify({ x: 0, y: 64, z: 0 }), 'utf8');
        assert.equal(skills.loadBaseProtectConfig({ configPath: defaultFile }).r, 16);

        // Corrupt JSON fails open to null
        const badFile = path.join(tmpDir, 'bad.json');
        fs.writeFileSync(badFile, '{not-json', 'utf8');
        assert.equal(skills.loadBaseProtectConfig({ configPath: badFile }), null);

        // Exclusion cost checks
        const fn = skills.createBaseProtectExclusion(zone, 100);
        assert.equal(fn({ position: new Vec3(100, 64, -50) }), 100, 'center inside zone');
        assert.equal(fn({ position: new Vec3(112, 64, -50) }), 100, 'boundary inside zone');
        assert.equal(fn({ position: new Vec3(113, 64, -50) }), 0, 'outside zone');

        // applyBaseProtection pushes onto exclusionAreasBreak
        const fakeMovements = { exclusionAreasBreak: [] };
        assert.equal(skills.applyBaseProtection(fakeMovements, zone), true);
        assert.equal(fakeMovements.exclusionAreasBreak.length, 1);
        assert.equal(fakeMovements.exclusionAreasBreak[0]({ position: new Vec3(105, 64, -50) }), 100);

        // _NoScaffoldMovements automatically wires base protection via bot._baseProtectZone
        const botWithZone = {
            version: '1.20.4',
            registry: minecraftData('1.20.4'),
            inventory: { items: () => [] },
            _baseProtectZone: { x: 10, y: 64, z: 10, r: 8 },
        };
        const m = new pf.Movements(botWithZone);
        const totalBreakCost = (block) => m.exclusionAreasBreak.reduce((acc, f) => acc + f(block), 0);
        assert.ok(totalBreakCost({ name: 'oak_planks', position: new Vec3(12, 64, 10) }) >= 100);
        assert.equal(totalBreakCost({ name: 'oak_planks', position: new Vec3(50, 64, 50) }), 0);
    } finally {
        skills.resetBaseProtectCache();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

// ── 6. createReadoutGate & queries.js integration ─────────────────────────────

test('createReadoutGate: deduplicates within 120s window, passes on change/expiry/reset', () => {
    const gate = createReadoutGate(120_000);
    const t0 = 1_000_000;

    assert.equal(gate.duplicate('!inventory', 'wood:5', t0), false, 'first call passes');
    assert.equal(gate.duplicate('!inventory', 'wood:5', t0 + 30_000), true, 'same stamp within 120s short-circuits');
    assert.equal(gate.duplicate('!inventory', 'wood:6', t0 + 40_000), false, 'changed stamp passes');
    assert.equal(gate.duplicate('!inventory', 'wood:6', t0 + 40_000 + 120_001), false, 'expired window passes');
    assert.equal(gate.duplicate('!entities', 'wood:6', t0 + 40_000 + 120_002), false, 'different kind independent');

    assert.equal(gate.duplicate('!entities', 'wood:6', t0 + 40_000 + 120_003), true);
    gate.reset('!entities');
    assert.equal(gate.duplicate('!entities', 'wood:6', t0 + 40_000 + 120_004), false, 'reset(kind) clears entry');

    assert.equal(gate.duplicate('!entities', 'wood:6', t0 + 40_000 + 120_005), true);
    gate.reset();
    assert.equal(gate.duplicate('!entities', 'wood:6', t0 + 40_000 + 120_006), false, 'reset() clears all');
});

test('queries !entities filters wall-occluded mobs via hasLineOfSight and deduplicates unchanged readouts', () => {
    const entitiesCmd = queryList.find((q) => q.name === '!entities');
    assert.ok(entitiesCmd);

    const visibleCow = { id: 1, name: 'cow', type: 'mob', position: new Vec3(4, 64, 0), height: 1.4 };
    const walledZombie = { id: 2, name: 'zombie', type: 'mob', position: new Vec3(-5, 64, 0), height: 1.8 };
    const glassPig = { id: 3, name: 'pig', type: 'mob', position: new Vec3(0, 64, 4), height: 0.9 };

    const bot = makeBot({
        entities: { 1: visibleCow, 2: walledZombie, 3: glassPig },
        blockAt: (p) => {
            const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
            if (k === '-2,65,0' || k === '-2,64,0') return { name: 'stone', boundingBox: 'block' };
            if (k === '0,65,2' || k === '0,64,2') return { name: 'glass', boundingBox: 'block' };
            return { name: 'air', boundingBox: 'empty' };
        },
    });
    const agent = { name: 'TestBot', bot };

    const first = entitiesCmd.perform(agent);
    assert.match(first, /1 cow\(s\)/);
    assert.match(first, /1 pig\(s\)/);
    assert.doesNotMatch(first, /zombie/, 'wall-occluded zombie should be filtered out');

    // Second identical call within 120s should short-circuit via readout gate
    const second = entitiesCmd.perform(agent);
    assert.match(second, /unchanged since last readout/i);

    // After resetReadoutGate, full readout returns again
    resetReadoutGate(agent, '!entities');
    const third = entitiesCmd.perform(agent);
    assert.match(third, /1 cow\(s\)/);

    // bypassReadoutGate: true always returns full readout and never pollutes gate
    resetReadoutGate(agent);
    const bypassed1 = entitiesCmd.perform(agent, { bypassReadoutGate: true });
    const bypassed2 = entitiesCmd.perform(agent, { bypassReadoutGate: true });
    assert.match(bypassed1, /1 cow\(s\)/);
    assert.match(bypassed2, /1 cow\(s\)/);
    assert.doesNotMatch(bypassed2, /unchanged/i);

    const firstExplicit = entitiesCmd.perform(agent);
    assert.match(firstExplicit, /1 cow\(s\)/);
    assert.doesNotMatch(firstExplicit, /unchanged/i);
    const secondExplicit = entitiesCmd.perform(agent);
    assert.match(secondExplicit, /unchanged since last readout/i);
});

// ── 7. scripts/gen_viewer_assets.py presence & structure ──────────────────────

test('scripts/gen_viewer_assets.py exists and preserves offline 1.21.11+ baking primitives', () => {
    const scriptPath = path.join(root, 'scripts', 'gen_viewer_assets.py');
    assert.equal(fs.existsSync(scriptPath), true);
    const py = fs.readFileSync(scriptPath, 'utf8');
    assert.match(py, /DEFAULT_VERSION = '1\.21\.11'/);
    assert.match(py, /def next_power_of_two/);
    assert.match(py, /def get_model/);
    assert.match(py, /def prepare_model/);
    assert.match(py, /class Atlas/);
    assert.match(py, /prismarine-viewer/);
});

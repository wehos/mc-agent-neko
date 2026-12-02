import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Vec3 from 'vec3';

import {
    BAG_LOW_FREE_SLOTS,
    DEFAULT_PRIOR_WINDOW_MS,
    LOW_DURABILITY_RATIO,
    UNSTICK_AFTER_MS,
    createBlockedLedger,
    isHazardBlock,
    isNoFloorBlock,
    isProvenStuck,
    isSafeStepAhead,
    precheckAction,
    shouldDigDown,
} from '../src/agent/reflex_precheck.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ─────────────────────────────────────────────────────────────────────────────
// 1. precheckAction
// ─────────────────────────────────────────────────────────────────────────────

test('precheckAction: hard-rejects item-adding actions when inventory is full (emptySlots === 0)', () => {
    for (const act of ['mc_collect', 'mc_dig', 'mc_craft', 'collectBlocks', '!collectBlocks', 'mineOres', 'chopWood']) {
        const note = precheckAction(act, {}, { emptySlots: 0, heldDurabilityRatio: 0.9, hasItem: () => true });
        assert.ok(note, `expected hard note for ${act}`);
        assert.equal(note.severity, 'hard');
        assert.equal(note.code, 'inventory_full');
    }
    // Non-item-adding action is not blocked even when bag is full
    const moveNote = precheckAction('goToPlayer', {}, { emptySlots: 0, heldDurabilityRatio: 0.9, hasItem: () => true });
    assert.equal(moveNote, null);
});

test('precheckAction: hard inventory_full takes priority over soft tool_low_durability', () => {
    const note = precheckAction('mc_dig', {}, { emptySlots: 0, heldDurabilityRatio: 0.05, hasItem: () => true });
    assert.ok(note);
    assert.equal(note.severity, 'hard');
    assert.equal(note.code, 'inventory_full');
});

test('precheckAction: soft-warns when remaining empty slots <= 5 and stays silent at >= 6', () => {
    assert.equal(BAG_LOW_FREE_SLOTS, 5);
    const atOne = precheckAction('mc_collect', {}, { emptySlots: 1, heldDurabilityRatio: 1, hasItem: () => true });
    assert.equal(atOne?.severity, 'soft');
    assert.equal(atOne?.code, 'inventory_low');

    const atFive = precheckAction('collectBlocks', {}, { emptySlots: 5, heldDurabilityRatio: 1, hasItem: () => true });
    assert.equal(atFive?.severity, 'soft');
    assert.equal(atFive?.code, 'inventory_low');

    const atSix = precheckAction('collectBlocks', {}, { emptySlots: 6, heldDurabilityRatio: 1, hasItem: () => true });
    assert.equal(atSix, null);
});

test('precheckAction: soft-warns on low held tool durability (<= 15%) for dig/chop/collect actions', () => {
    assert.equal(LOW_DURABILITY_RATIO, 0.15);
    const atBoundary = precheckAction('mc_dig', {}, { emptySlots: 12, heldDurabilityRatio: 0.15, hasItem: () => true });
    assert.equal(atBoundary?.severity, 'soft');
    assert.equal(atBoundary?.code, 'tool_low_durability');
    assert.match(atBoundary.why, /15%/);

    const atZero = precheckAction('mineDown', {}, { emptySlots: 12, heldDurabilityRatio: 0, hasItem: () => true });
    assert.equal(atZero?.severity, 'soft');
    assert.equal(atZero?.code, 'tool_low_durability');

    const aboveBoundary = precheckAction('mc_dig', {}, { emptySlots: 12, heldDurabilityRatio: 0.16, hasItem: () => true });
    assert.equal(aboveBoundary, null);

    const nullDurability = precheckAction('mc_dig', {}, { emptySlots: 12, heldDurabilityRatio: null, hasItem: () => true });
    assert.equal(nullDurability, null);

    // Non-tool-wear action should not trigger tool durability warning
    const craftNote = precheckAction('mc_craft', {}, { emptySlots: 12, heldDurabilityRatio: 0.05, hasItem: () => true });
    assert.equal(craftNote, null);
});

test('precheckAction: soft-warns on equip when item is missing from inventory', () => {
    const missing = precheckAction('mc_equip', { item: 'iron_pickaxe' }, {
        emptySlots: 10,
        heldDurabilityRatio: null,
        hasItem: () => false,
    });
    assert.equal(missing?.severity, 'soft');
    assert.equal(missing?.code, 'missing_equip_item');
    assert.match(missing.why, /iron_pickaxe/);

    const present = precheckAction('!equip', { item: 'iron_pickaxe' }, {
        emptySlots: 10,
        heldDurabilityRatio: null,
        hasItem: (name) => name === 'iron_pickaxe',
    });
    assert.equal(present, null);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. createBlockedLedger
// ─────────────────────────────────────────────────────────────────────────────

test('createBlockedLedger: tracks 15-minute priorFailure window and expires old entries', () => {
    assert.equal(DEFAULT_PRIOR_WINDOW_MS, 15 * 60_000);
    const ledger = createBlockedLedger();
    const t0 = 1_000_000;

    assert.equal(ledger.priorFailure('mc_collect', t0), null);

    ledger.record({ action: 'mc_collect', outcome: 'blocked', why: 'path blocked', at: t0 });
    ledger.record({ action: 'mc_collect', outcome: 'noop', why: 'no oak_log nearby', at: t0 + 60_000 });

    const hit = ledger.priorFailure('mc_collect', t0 + 10 * 60_000);
    assert.deepEqual(hit, {
        count: 2,
        why: 'no oak_log nearby',
        outcome: 'noop',
        lastAt: t0 + 60_000,
    });

    // At t0 + 15m + 1ms, first entry expires but second (t0 + 1m) is still inside 15m window
    const partial = ledger.priorFailure('mc_collect', t0 + DEFAULT_PRIOR_WINDOW_MS + 1);
    assert.equal(partial?.count, 1);

    // Once both entries are older than 15m, priorFailure returns null
    const expired = ledger.priorFailure('mc_collect', t0 + 60_000 + DEFAULT_PRIOR_WINDOW_MS + 1);
    assert.equal(expired, null);
});

test('createBlockedLedger: counts consecutive streak per action and resets on done or window expiry', () => {
    const ledger = createBlockedLedger({ priorWindowMs: 10_000 });
    const t0 = 50_000;

    ledger.record({ action: 'mineOres', outcome: 'blocked', why: 'lava ahead', at: t0 });
    ledger.record({ action: 'chopWood', outcome: 'noop', why: 'no trees', at: t0 + 500 });
    ledger.record({ action: 'mineOres', outcome: 'noop', why: 'no ore found', at: t0 + 1_000 });

    assert.equal(ledger.streak('mineOres', t0 + 2_000), 2);
    assert.equal(ledger.streak('chopWood', t0 + 2_000), 1);

    // Recording `done` does not add to blocked entries, and resets streak for that action only
    const sizeBefore = ledger.size();
    ledger.record({ action: 'mineOres', outcome: 'done', at: t0 + 3_000 });
    assert.equal(ledger.size(), sizeBefore);
    assert.equal(ledger.streak('mineOres', t0 + 4_000), 0);
    assert.equal(ledger.streak('chopWood', t0 + 4_000), 1);

    // New failure after `done` starts fresh streak at 1
    ledger.record({ action: 'mineOres', outcome: 'blocked', why: 'tool broke', at: t0 + 5_000 });
    assert.equal(ledger.streak('mineOres', t0 + 6_000), 1);

    // Window expiry drops streak to 0
    assert.equal(ledger.streak('mineOres', t0 + 20_000), 0);
});

test('createBlockedLedger: headline respects minimum threshold, top-3 sorting, and ring cap', () => {
    const ledger = createBlockedLedger({ headlineMin: 3, size: 12 });
    const t0 = 100_000;

    for (let i = 0; i < 2; i++) {
        ledger.record({ action: 'a', outcome: 'blocked', why: 'below_threshold', at: t0 + i });
    }
    assert.deepEqual(ledger.headline(t0 + 100), []);

    for (let i = 0; i < 4; i++) {
        ledger.record({ action: 'a', outcome: 'blocked', why: 'reason_A', at: t0 + 10 + i });
    }
    for (let i = 0; i < 5; i++) {
        ledger.record({ action: 'b', outcome: 'blocked', why: 'reason_B', at: t0 + 20 + i });
    }
    for (let i = 0; i < 3; i++) {
        ledger.record({ action: 'c', outcome: 'blocked', why: 'reason_C', at: t0 + 30 + i });
    }

    // Ring cap = 12 evicted the 2 oldest (`below_threshold`)
    assert.equal(ledger.size(), 12);
    assert.deepEqual(ledger.headline(t0 + 100), [
        { why: 'reason_B', count: 5 },
        { why: 'reason_A', count: 4 },
        { why: 'reason_C', count: 3 },
    ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. isSafeStepAhead & UNSTICK_AFTER_MS
// ─────────────────────────────────────────────────────────────────────────────

test('UNSTICK_AFTER_MS and isProvenStuck match 8-minute threshold', () => {
    assert.equal(UNSTICK_AFTER_MS, 8 * 60_000);
    assert.equal(isProvenStuck(0), false);
    assert.equal(isProvenStuck(UNSTICK_AFTER_MS - 1), false);
    assert.equal(isProvenStuck(UNSTICK_AFTER_MS), true);
    assert.equal(isProvenStuck(UNSTICK_AFTER_MS + 10_000), true);
    assert.equal(isProvenStuck(NaN), false);
});

test('isSafeStepAhead (block bundle): rejects all step hazards and missing/air floors', () => {
    const solid = { name: 'stone', boundingBox: 'block' };
    const air = { name: 'air', boundingBox: 'empty' };

    assert.equal(isSafeStepAhead({ ahead: air, aheadBelow: solid }), true);
    assert.equal(isSafeStepAhead({ ahead: air, aheadHead: air, aheadBelow: { name: 'dirt' } }), true);

    for (const hazard of ['lava', 'flowing_lava', 'minecraft:water', 'flowing_water', 'fire', 'soul_fire', 'cactus', 'powder_snow']) {
        assert.equal(isHazardBlock({ name: hazard }), true, `hazard ${hazard}`);
        assert.equal(isSafeStepAhead({ ahead: { name: hazard }, aheadBelow: solid }), false, `ahead ${hazard}`);
        assert.equal(isSafeStepAhead({ ahead: air, aheadBelow: { name: hazard } }), false, `below ${hazard}`);
        assert.equal(isSafeStepAhead({ ahead: air, aheadHead: { name: hazard }, aheadBelow: solid }), false, `head ${hazard}`);
    }

    // Cliff / no-floor detection
    for (const noFloor of [null, undefined, { name: 'air' }, { name: 'minecraft:cave_air' }, { name: 'void_air' }, { name: 'short_grass', boundingBox: 'empty' }]) {
        assert.equal(isNoFloorBlock(noFloor), true);
        assert.equal(isSafeStepAhead({ ahead: air, aheadBelow: noFloor }), false);
    }
});

test('isSafeStepAhead (bot mode): probes ahead, aheadHead, and aheadBelow via bot.blockAt', () => {
    function makeBot(blocksMap, pos = new Vec3(10.4, 64, -5.2), yaw = 0) {
        return {
            entity: { position: pos, yaw },
            blockAt(coord) {
                const key = `${Math.floor(coord.x)},${Math.floor(coord.y)},${Math.floor(coord.z)}`;
                return blocksMap.get(key) ?? { name: 'air', boundingBox: 'empty' };
            },
        };
    }

    // Safe step to +X: (11,64,-6) air, (11,65,-6) air, (11,63,-6) stone
    const safeBot = makeBot(new Map([
        ['11,63,-6', { name: 'stone', boundingBox: 'block' }],
    ]));
    assert.equal(isSafeStepAhead(safeBot, 1, 0), true);

    // Cliff at +X: (11,63,-6) is air
    const cliffBot = makeBot(new Map());
    assert.equal(isSafeStepAhead(cliffBot, 1, 0), false);

    // Lava at foot level
    const lavaBot = makeBot(new Map([
        ['11,64,-6', { name: 'lava', boundingBox: 'empty' }],
        ['11,63,-6', { name: 'stone', boundingBox: 'block' }],
    ]));
    assert.equal(isSafeStepAhead(lavaBot, 1, 0), false);

    // Powder snow at floor
    const snowBot = makeBot(new Map([
        ['11,63,-6', { name: 'powder_snow', boundingBox: 'block' }],
    ]));
    assert.equal(isSafeStepAhead(snowBot, 1, 0), false);

    // Yaw-derived direction (yaw = 0 -> -Z => dx=0, dz=-1; floor(-6.5)=-7 -> z=-8)
    const yawBot = makeBot(new Map([
        ['10,63,-8', { name: 'grass_block', boundingBox: 'block' }],
    ]), new Vec3(10.5, 64, -6.5), 0);
    assert.equal(isSafeStepAhead(yawBot), true);

    // Fail-safe when bot.blockAt throws or entity position is missing
    assert.equal(isSafeStepAhead({ entity: {}, blockAt: () => ({ name: 'stone' }) }, 1, 0), false);
    assert.equal(isSafeStepAhead({
        entity: { position: new Vec3(0, 64, 0) },
        blockAt() { throw new Error('chunk unloaded'); },
    }, 1, 0), false);
});

test('shouldDigDown: allows diggable blocks and blocks hazards/undiggables', () => {
    assert.equal(shouldDigDown({ name: 'dirt' }), true);
    assert.equal(shouldDigDown({ name: 'minecraft:oak_leaves' }), true);
    assert.equal(shouldDigDown({ name: 'air' }), false);
    assert.equal(shouldDigDown({ name: 'cave_air' }), false);
    assert.equal(shouldDigDown({ name: 'lava' }), false);
    assert.equal(shouldDigDown({ name: 'bedrock' }), false);
    assert.equal(shouldDigDown({ name: 'obsidian' }), false);
    assert.equal(shouldDigDown(null), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. modes.js unstuck integration wiring
// ─────────────────────────────────────────────────────────────────────────────

test('modes.js wires isSafeStepAhead, isHazardBlock, and UNSTICK_AFTER_MS into unstuck mode without replacing arbiter', () => {
    const src = fs.readFileSync(path.join(root, 'src', 'agent', 'modes.js'), 'utf8');
    assert.match(
        src,
        /import\s+\{[^}]*isSafeStepAhead[^}]*isHazardBlock[^}]*UNSTICK_AFTER_MS[^}]*\}\s+from\s+['"]\.\/reflex_precheck\.js['"]/,
        'modes.js should import reflex_precheck helpers',
    );
    assert.match(src, /from\s+['"]\.\/framework\/arbiter\.js['"]/, 'arbiter.js integration must remain intact');

    const unstuckStart = src.indexOf("name: 'unstuck'");
    assert.ok(unstuckStart > 0, 'unstuck mode must exist in modes.js');
    const nextModeStart = src.indexOf("name: 'cowardice'", unstuckStart);
    assert.ok(nextModeStart > unstuckStart, 'cowardice mode should follow unstuck');
    const unstuckBlock = src.slice(unstuckStart, nextModeStart);

    assert.match(unstuckBlock, /proven_stuck_ms:\s*UNSTICK_AFTER_MS/, 'unstuck exposes UNSTICK_AFTER_MS');
    assert.match(unstuckBlock, /isHazardBlock\(/, 'unstuck uses isHazardBlock');
    assert.match(unstuckBlock, /isSafeStepAhead\(\{\s*ahead:\s*frontHead/, 'step-edge checks isSafeStepAhead');
    assert.match(unstuckBlock, /isSafeStepAhead\(bot,\s*dx,\s*dz\)/, 'notch post-dig step checks isSafeStepAhead(bot, dx, dz)');
});

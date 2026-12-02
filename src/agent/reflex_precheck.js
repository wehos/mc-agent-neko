/**
 * Reflex & execution precheck guards ported from dsh-minecraft-agent:
 *  1. `precheckAction`      — negative-only pre-execution gate (full bag hard reject,
 *                             low bag space <=5 / low held tool durability <=15% / missing equip soft warn).
 *  2. `createBlockedLedger` — 15-minute window prior-failure memory, streak counter, and headline tally.
 *  3. `isSafeStepAhead` & `UNSTICK_AFTER_MS` — hazard & cliff check before unstuck stepping,
 *                             plus proven-stuck threshold (8 min).
 *
 * Pure JS, zero heavy runtime dependencies (no mineflayer/vec3 import required).
 */

/** Proven-stuck threshold (8 min without progress), ported from dsh mc-reflex.ts. */
export const UNSTICK_AFTER_MS = 8 * 60_000;

export const BAG_LOW_FREE_SLOTS = 5;
export const LOW_DURABILITY_RATIO = 0.15;

export const DEFAULT_PRIOR_WINDOW_MS = 15 * 60_000;
export const DEFAULT_HEADLINE_WINDOW_MS = 60 * 60_000;
export const DEFAULT_HEADLINE_MIN = 5;
export const DEFAULT_LEDGER_CAP = 400;

/** Hazards that an unstuck step must never walk onto or into. */
export const STEP_HAZARD_RE = /lava|water|fire|cactus|powder_snow/i;

const AIR_LIKE_NAMES = new Set(['air', 'cave_air', 'void_air']);
const UNDIGGABLE_BELOW_RE = /lava|water|fire|bedrock|barrier|portal|obsidian/i;

/** Actions that add items to inventory (support both dsh and mc-agent-neko names). */
export const ADDS_ITEMS_ACTIONS = new Set([
    'mc_collect',
    'mc_craft',
    'mc_take_chest',
    'mc_pickup',
    'mc_smelt',
    'mc_dig',
    'mc_tunnel',
    'collectBlocks',
    'craftRecipe',
    'takeFromChest',
    'pickup',
    'smeltItem',
    'dig',
    'mineOres',
    'mineDown',
    'branchMine',
    'chopWood',
    'harvest',
]);

/** Dig / chop / collect actions that wear down the held tool. */
export const TOOL_WEAR_ACTIONS = new Set([
    'mc_dig',
    'mc_tunnel',
    'mc_collect',
    'dig',
    'collectBlocks',
    'mineOres',
    'mineDown',
    'branchMine',
    'chopWood',
]);

/** Equip actions whose target item can be pre-checked in inventory. */
export const EQUIP_ACTIONS = new Set(['mc_equip', 'equip']);

function normalizeActionName(action) {
    if (typeof action !== 'string') return '';
    return action.trim().replace(/^!+/, '');
}

function stripMinecraftPrefix(name) {
    if (typeof name !== 'string') return '';
    return name.replace(/^minecraft:/i, '').toLowerCase();
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Pre-execution negative-only gate (precheckAction)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Negative-only pre-execution gate: at most one note per call, hard before soft,
 * returns `null` when preconditions look healthy (never adds redundant positive tokens).
 *
 * @param {string} action
 * @param {Record<string, unknown>} [args]
 * @param {{
 *   emptySlots?: number,
 *   heldDurabilityRatio?: number | null,
 *   hasItem?: (name: string) => boolean,
 * }} [facts]
 * @returns {{ severity: 'hard' | 'soft', code: string, why: string } | null}
 */
export function precheckAction(action, args = {}, facts = {}) {
    const act = normalizeActionName(action);
    if (!act || !facts || typeof facts !== 'object') return null;

    const hasEmptySlots = typeof facts.emptySlots === 'number' && Number.isFinite(facts.emptySlots);
    const emptySlots = hasEmptySlots ? facts.emptySlots : null;

    // hard: bag has zero free slots and this action adds items -> guaranteed failure/drop
    if (ADDS_ITEMS_ACTIONS.has(act) && emptySlots !== null && emptySlots <= 0) {
        return {
            severity: 'hard',
            code: 'inventory_full',
            why: '背包一个空位都没有了，这一趟装不下——先卸货或合并同类再动手',
        };
    }

    // soft: bag almost full (<= 5 empty slots)
    if (ADDS_ITEMS_ACTIONS.has(act) && emptySlots !== null && emptySlots > 0 && emptySlots <= BAG_LOW_FREE_SLOTS) {
        return {
            severity: 'soft',
            code: 'inventory_low',
            why: `背包只剩 ${emptySlots} 个空位，这一趟可能中途装不下`,
        };
    }

    // soft: held tool nearly broken (<= 15% durability) for dig/chop/collect actions
    const ratio = facts.heldDurabilityRatio;
    if (
        TOOL_WEAR_ACTIONS.has(act)
        && typeof ratio === 'number'
        && Number.isFinite(ratio)
        && ratio >= 0
        && ratio <= LOW_DURABILITY_RATIO
    ) {
        return {
            severity: 'soft',
            code: 'tool_low_durability',
            why: `手上工具耐久只剩 ${Math.round(ratio * 100)}%，可能中途报废`,
        };
    }

    // soft: equip target item not present in inventory
    const item = args && typeof args.item === 'string' ? args.item.trim() : '';
    if (EQUIP_ACTIONS.has(act) && item && typeof facts.hasItem === 'function' && !facts.hasItem(item)) {
        return {
            severity: 'soft',
            code: 'missing_equip_item',
            why: `背包里没有 ${item}，这一装会落空`,
        };
    }

    return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Prior-failure & streak ledger (createBlockedLedger)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tracks non-`done` action outcomes in a sliding window to warn before repeating
 * recently blocked actions and count consecutive failure streaks.
 *
 * @param {{
 *   priorWindowMs?: number,
 *   headlineWindowMs?: number,
 *   headlineMin?: number,
 *   size?: number,
 * }} [cfg]
 */
export function createBlockedLedger(cfg = {}) {
    const priorWindowMs = typeof cfg.priorWindowMs === 'number' && cfg.priorWindowMs > 0
        ? cfg.priorWindowMs
        : DEFAULT_PRIOR_WINDOW_MS;
    const headlineWindowMs = typeof cfg.headlineWindowMs === 'number' && cfg.headlineWindowMs > 0
        ? cfg.headlineWindowMs
        : DEFAULT_HEADLINE_WINDOW_MS;
    const headlineMin = typeof cfg.headlineMin === 'number' && cfg.headlineMin > 0
        ? cfg.headlineMin
        : DEFAULT_HEADLINE_MIN;
    const cap = typeof cfg.size === 'number' && cfg.size > 0
        ? Math.floor(cfg.size)
        : DEFAULT_LEDGER_CAP;

    /** @type {Array<{ at: number, action: string, outcome: string, why: string, key?: string }>} */
    const entries = [];
    /** @type {Map<string, number>} latest `done` timestamp per action (breaks streak) */
    const lastDoneAt = new Map();

    return {
        /**
         * Record an action receipt. `outcome === 'done'` resets that action's streak
         * without polluting the blocked-entries list.
         * @param {{ action: string, outcome: string, why?: string, at?: number, key?: string }} receipt
         */
        record(receipt) {
            if (!receipt || typeof receipt.action !== 'string' || !receipt.action) return;
            const at = typeof receipt.at === 'number' && Number.isFinite(receipt.at) ? receipt.at : Date.now();
            if (receipt.outcome === 'done') {
                const prev = lastDoneAt.get(receipt.action);
                if (prev === undefined || at >= prev) lastDoneAt.set(receipt.action, at);
                return;
            }
            const why = typeof receipt.why === 'string' && receipt.why.length > 0
                ? receipt.why
                : String(receipt.outcome || 'blocked');
            const entry = { at, action: receipt.action, outcome: String(receipt.outcome || 'blocked'), why };
            if (receipt.key !== undefined) entry.key = receipt.key;
            entries.push(entry);
            if (entries.length > cap) entries.splice(0, entries.length - cap);
        },

        /**
         * Returns prior failure summary for `action` within `priorWindowMs`, or `null` if none.
         * @param {string} action
         * @param {number} [now]
         */
        priorFailure(action, now = Date.now()) {
            const hit = entries.filter((e) => e.action === action && now - e.at <= priorWindowMs);
            if (hit.length === 0) return null;
            const last = hit[hit.length - 1];
            return { count: hit.length, why: last.why, outcome: last.outcome, lastAt: last.at };
        },

        /**
         * Top-3 recurring failure reasons in `headlineWindowMs` reaching at least `headlineMin`.
         * @param {number} [now]
         */
        headline(now = Date.now()) {
            const inWin = entries.filter((e) => now - e.at <= headlineWindowMs);
            const tally = new Map();
            for (const e of inWin) tally.set(e.why, (tally.get(e.why) ?? 0) + 1);
            return [...tally.entries()]
                .filter(([, n]) => n >= headlineMin)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([why, count]) => ({ why, count }));
        },

        /**
         * Consecutive recent failures for `action` within `priorWindowMs` since its last `done`.
         * @param {string} action
         * @param {number} [now]
         */
        streak(action, now = Date.now()) {
            const doneAt = lastDoneAt.get(action);
            let n = 0;
            for (let i = entries.length - 1; i >= 0; i--) {
                const e = entries[i];
                if (e.action !== action) continue;
                if (now - e.at > priorWindowMs) break;
                if (doneAt !== undefined && e.at <= doneAt) break;
                if (e.outcome === 'done') break;
                n++;
            }
            return n;
        },

        all() {
            return entries.slice();
        },

        size() {
            return entries.length;
        },

        clear() {
            entries.length = 0;
            lastDoneAt.clear();
        },
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Unstuck step hazard & cliff guard (isSafeStepAhead, UNSTICK_AFTER_MS)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true if the block is a direct step hazard (`lava|water|fire|cactus|powder_snow`).
 * @param {{ name?: string } | null | undefined} block
 */
export function isHazardBlock(block) {
    return !!(block && typeof block.name === 'string' && STEP_HAZARD_RE.test(block.name));
}

/**
 * Returns true if the block cannot serve as a solid floor (missing, air/cave_air/void_air, or empty boundingBox).
 * @param {{ name?: string, boundingBox?: string } | null | undefined} block
 */
export function isNoFloorBlock(block) {
    if (!block || typeof block.name !== 'string' || !block.name) return true;
    if (block.boundingBox === 'empty') return true;
    const nm = stripMinecraftPrefix(block.name);
    return AIR_LIKE_NAMES.has(nm);
}

/**
 * Pure block-level check for whether stepping onto `(ahead, aheadBelow[, aheadHead])` is safe.
 * @param {{
 *   ahead?: { name?: string, boundingBox?: string } | null,
 *   aheadBelow?: { name?: string, boundingBox?: string } | null,
 *   aheadHead?: { name?: string, boundingBox?: string } | null,
 * }} blocks
 */
export function isSafeStepBlocks(blocks) {
    if (!blocks || typeof blocks !== 'object') return false;
    const { ahead, aheadBelow, aheadHead = null } = blocks;
    if (isHazardBlock(ahead) || isHazardBlock(aheadBelow) || isHazardBlock(aheadHead)) {
        return false;
    }
    if (isNoFloorBlock(aheadBelow)) {
        return false;
    }
    return true;
}

function safeBlockAt(bot, coord) {
    try {
        return bot.blockAt(coord) ?? null;
    } catch {
        return null;
    }
}

function offsetCoord(pos, dx, dy, dz) {
    if (typeof pos.floored === 'function') {
        const base = pos.floored();
        if (typeof base.offset === 'function') return base.offset(dx, dy, dz);
    }
    return {
        x: Math.floor(pos.x) + dx,
        y: Math.floor(pos.y) + dy,
        z: Math.floor(pos.z) + dz,
    };
}

/**
 * Checks whether stepping one block ahead is safe (no `lava|water|fire|cactus|powder_snow`
 * at target foot/head/floor and a solid floor beneath the target cell to prevent cliff falls).
 *
 * Accepts either:
 *  - a pre-fetched block bundle: `isSafeStepAhead({ ahead, aheadBelow, aheadHead })`
 *  - a mineflayer-like bot with `blockAt` and `entity.position`: `isSafeStepAhead(bot, dx, dz)`
 *    (if `dx`/`dz` are omitted, derives a unit step from `bot.entity.yaw`).
 *
 * @param {any} botOrBlocks
 * @param {number | { dx: number, dz: number }} [dxOrDir]
 * @param {number} [dzArg]
 * @returns {boolean}
 */
export function isSafeStepAhead(botOrBlocks, dxOrDir, dzArg) {
    if (!botOrBlocks || typeof botOrBlocks !== 'object') return false;

    if (typeof botOrBlocks.blockAt !== 'function') {
        return isSafeStepBlocks(botOrBlocks);
    }

    const pos = botOrBlocks.entity && botOrBlocks.entity.position;
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return false;
    }

    let dx;
    let dz;
    if (dxOrDir && typeof dxOrDir === 'object') {
        dx = dxOrDir.dx;
        dz = dxOrDir.dz;
    } else {
        dx = dxOrDir;
        dz = dzArg;
    }

    if (!Number.isFinite(dx) || !Number.isFinite(dz) || (dx === 0 && dz === 0)) {
        const yaw = typeof botOrBlocks.entity.yaw === 'number' && Number.isFinite(botOrBlocks.entity.yaw)
            ? botOrBlocks.entity.yaw
            : 0;
        const rx = -Math.sin(yaw);
        const rz = -Math.cos(yaw);
        if (Math.abs(rx) >= Math.abs(rz)) {
            dx = Math.sign(rx) || 1;
            dz = 0;
        } else {
            dx = 0;
            dz = Math.sign(rz) || 1;
        }
    }

    const ahead = safeBlockAt(botOrBlocks, offsetCoord(pos, dx, 0, dz));
    const aheadHead = safeBlockAt(botOrBlocks, offsetCoord(pos, dx, 1, dz));
    const aheadBelow = safeBlockAt(botOrBlocks, offsetCoord(pos, dx, -1, dz));
    return isSafeStepBlocks({ ahead, aheadHead, aheadBelow });
}

/**
 * Pure predicate for whether the block directly under feet is safe to dig through
 * during an unstick attempt (ported from dsh mc-reflex.ts).
 * @param {{ name?: string } | null | undefined} blockBelow
 */
export function shouldDigDown(blockBelow) {
    if (!blockBelow || typeof blockBelow.name !== 'string' || !blockBelow.name) return false;
    const nm = stripMinecraftPrefix(blockBelow.name);
    if (AIR_LIKE_NAMES.has(nm)) return false;
    return !UNDIGGABLE_BELOW_RE.test(nm);
}

/**
 * Returns true once `stalledMs` reaches the proven-stuck threshold (`UNSTICK_AFTER_MS`).
 * @param {number} stalledMs
 * @param {number} [thresholdMs]
 */
export function isProvenStuck(stalledMs, thresholdMs = UNSTICK_AFTER_MS) {
    return typeof stalledMs === 'number' && Number.isFinite(stalledMs) && stalledMs >= thresholdMs;
}

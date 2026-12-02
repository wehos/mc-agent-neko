import * as skills from './library/skills.js';
import { undergroundKitGate, digOneCapViable, smeltableUnits } from './framework/kit_gate.js';
import { equippedArmorNames, nextProtectionPiece, armorNightWarranted } from './framework/armor_gate.js';
import { FILL_RE } from './framework/filler.js';
import { readJsonCached } from '../utils/json_io.js';
import { woodBarrenTick, migrationRecommend } from './framework/migration_triggers.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import { bunkerCooldownReopen, combatHasPriority, armoredSoloBrawl, rangedUnreachableTrap, futileMobBlacklist, isFutileMob, unblacklistAttackers, recordFightOutcome, FUTILE_FIGHT_STRIKES, FUTILE_MOB_TTL_MS, FUTILE_CLOSE_EPS, meleeSwarmOutmatched, countMeleeNear, wearingArmor } from './combat_gates.js';
import settings from './settings.js'
import convoManager from './conversation.js';
import fs from 'fs';
import Vec3 from 'vec3';
import { appendTelemetry } from '../utils/telemetry.js';
import { installReflexBodyGate, reflexCtx, holdBodyForReflex, holderName } from './framework/reflex_body_gate.js';
import { goSleepInstinctEligible, sleepTargetDist } from './framework/sleep_instinct.js';
import { installDigAbortProbe } from './framework/dig_abort_probe.js';   // ★T-0260
import { bumpWedgeStreak } from './framework/wedge_streak.js';
// Framework v2 lava_guard — pure read predicate (no lane, no flag), safe to call
// from a reflex. Wires the blueprint §E.2 "never clutch over lava" guard into the
// live MLG reflex below (the inline floor-scan skipped lava: boundingBox 'empty'≠'block').
import { canClutchWater } from './framework/tools/lava_guard.js';
import {
    isUnderwaterMiningTask,
    shouldSuppressSwimJumpForUnderwaterDig,
} from './framework/tools/water_navigation.js';
// 身体所有权仲裁 (Phase 1, 设计稿 bots/_supervisor/arbitration-design.md): execute() 是
// 反射抢身体的唯一入口, 在这里挂接入点 A + 所有权令牌。
import { resolve as arbitrate, setBodyOwner, releaseBodyOwner, currentOwner as arbiterCurrentOwner, vitalNow as arbiterVitalNow } from './framework/arbiter.js';
// ★2026-07-08 用户令: auto_eat 的「补血 vs 补体力」开关 (临时禁用饥饿/食物本能)。见 contracts.foodInstinctsEnabled。
import { foodInstinctsEnabled } from './framework/contracts.js';
import { chooseHealingPotion, shouldAutoEat, pickAutoEatFood } from './framework/healing_reflex.js';
import { observeStallContext, recoveryMovedEnough } from './stall_recovery.js';
import { releaseExpiredLatches } from './mode_latch.js';
import { classifySwim, mobilityBaseState, sealedWaterTrapYield } from './swim_progress.js';
import { detectSealedRoom, chooseFleeHeading, planPocketEscape, sealedEscapeStep, backtrackTarget, creeperCorridorAssess, pickCreeperRunDir, creeperBackoffPreempts, tunnelWallOffWanted, fleeCoverFirst, fleeStuckAction, shieldDuelInsteadOfFlee, pickDryDigSpot , runNetStuck } from './mobility_geom.js';
// ★T-0124: was MISSING — f25d080/bc3acf2 called these unimported; every mobility tick threw ReferenceError
//   (pinned by test/modes_free_identifiers.test.mjs).
import { hostileActionable } from './framework/hostile_reach.js';
import { purposefulDigActive, noteSkillDig, withBurstDeadline, gravityHazard, settleGravityColumn, mobilityDigTimeoutMs, lowHpMovementProfile, isRescueDig, rescueMayPreempt, taskDigBlockedByRescue, unownedDangerAction, UNOWNED_DANGER_MS, unownedDangerThreshold, effectivelyOwned, lowHpHoldRecovers, bunkerTooLate, BUNKER_TOO_LATE_B, dangerBlocksHold, brawlHandoffReady, marchYieldAllowed, pinKickIntervalMs, pinKickEscalates } from './framework/mobility_signals.js';
import { surfaceGateAuto } from './framework/surface_gate.js';
import { enclosedAt } from './framework/surface_judge.js';
import { installFallProbe } from './framework/fall_probe.js';
import { DESCENT_MIN_HP } from './framework/food_floor.js';
import { decisionOwnsNightMining, pickFirstNotCooled, shelterOwnsBody } from './framework/night_owner.js';
import { recordSightings } from './framework/animal_sightings.js';
import { isSafeStepAhead, isHazardBlock, UNSTICK_AFTER_MS } from './reflex_precheck.js';

const FAMINE_FOOD_RE = /cooked_|_bread|^bread$|apple|golden_apple|carrot|potato|beef|porkchop|chicken|mutton|cod|salmon|melon_slice|sweet_berries|_stew|rabbit|baked_|rotten_flesh|spider_eye/;
const NORMAL_FOOD_RE = /cooked_|_bread|^bread$|apple|golden_apple|carrot|potato|beef|porkchop|chicken|mutton|cod|salmon|melon_slice|sweet_berries|_stew|rabbit|baked_/;
// ★T-0262: FILL_RE moved to framework/filler.js (shared with the decision layer's pre-dusk stocking) — add block families THERE only (C280).

// ★perf 2026-07-09: TTL-cached JSON reader for the small supervisor state files that were re-read
// from disk on the hot observe/decide ticks — advisory.json was read+parsed TWICE per single
// world_model.update() (lines ~6193 and ~6326) AND again in the SYNC tableRecoveryHold predicate,
// migrate_state.json once per update. These files are written by separate supervisor processes and
// change slowly (advisory already carries its own 45s freshness gate), and every consumer only READS
// fields off the result (never mutates it), so a shared ~1.5s cache is safe: it dedupes the in-tick
// double-read and drops the predicate's independent read WITHOUT pushing await into any sync decision
// chain. Returns null on any read/parse failure — every call site already null-guards, matching the
// old bare `try { JSON.parse(readFileSync(...)) } catch {}`.
// (implementation moved to src/utils/json_io.js — BOM-safe, pinned by test/bom_json.test.mjs, T-0116)

// Oracle files are larger and are refreshed by independent daemons. Never put their
// disk IO on the websocket/modes event loop: return the last immutable snapshot now,
// refresh it in the background, and fail closed until the first async read completes.
const _jsonAsyncReadCache = new Map(); // path -> { t, v, pending }
function readJsonCachedNonBlocking(path, ttlMs) {
    const now = Date.now();
    let c = _jsonAsyncReadCache.get(path);
    if (!c) { c = { t: 0, v: null, pending: null }; _jsonAsyncReadCache.set(path, c); }
    if (!c.pending && (now - c.t) >= ttlMs) {
        c.pending = fs.promises.readFile(path, 'utf8')
            .then((raw) => {
                if (raw && raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
                c.v = JSON.parse(raw);
            })
            .catch(() => { c.v = null; })
            .finally(() => { c.t = Date.now(); c.pending = null; });
    }
    return c.v;
}

function oracleSnapshotUsable(snapshot, worldState, ttlMs) {
    try {
        if (!snapshot || !Number.isFinite(snapshot.ts)) return false;
        const expiresAt = Number.isFinite(snapshot.expiresAt) ? snapshot.expiresAt : snapshot.ts + ttlMs;
        if (Date.now() >= expiresAt) return false;
        if (worldState && worldState.region) {
            if (!snapshot.worldRegion) return false; // legacy/unscoped cache: never trust across world switches
            const norm = (v) => String(v || '').replace(/\\/g, '/').toLowerCase();
            if (norm(worldState.region) !== norm(snapshot.worldRegion)) return false;
        }
        return true;
    } catch (e) { return false; }
}

async function say(agent, message) {
    agent.bot.modes.behavior_log += message + '\n';
    if (agent.shut_up || !settings.narrate_behavior) return;
    agent.openChat(message);
}

// ★2026-07-07 命令战斗覆盖 (用户令): 外部指令驱动战斗时置滚动戳 bot._commandedFightUntil
// (ws_server.runSkill 对战斗技能置/finally 清)。self_preservation.shouldFlee 据此 override "胆怯档"
// 常规逃跑让位，但仍对现实死局逃: 苦力怕8格内(贴脸爆炸秒杀) 或 ≥3围殴。
// 环境地板(arbiter.vitalNow: 溺水/着火/岩浆)独立生效、不受此旗影响。
function commandedFightActive(bot) {
    try { return !!(bot && bot._commandedFightUntil && Date.now() < bot._commandedFightUntil); } catch (e) { return false; }
}

// ★2026-07-08 用户令 (admin 意志 = 独占 / 绝对): 当一条 admin 指令/任务正在驱动 (bot._extIntentUntil 新鲜)
//   且【当前不是致命态】时 → 处于"admin 独占期"。此时除【致命/保命】外, 一切非致命本能、蓝图 (kernel)、
//   觅食 (feedUp/getFood) 全部冻结让位 admin。唯一放行的打断是 arbiter.vitalNow (溺水/着火/岩浆)。
//   调用方 (execute() 的本能门 + reflex_watchdog 的强制转移升级) 据此让位。饥饿已退环境, 永不作为让位条件。
function adminExclusiveActive(bot) {
    try {
        if (!(bot && bot._extIntentUntil && Date.now() < bot._extIntentUntil)) return false;
        let vital = false;
        try { vital = arbiterVitalNow(bot); } catch (e) {}
        return !vital;   // 致命时不独占 —— 放行保命反射
    } catch (e) { return false; }
}

// ★2026-07-08 用户令 (「周围有怪是否风筝/躲藏要看连通性, 别无脑逃跑」): 射手连通性 = 视线。从 bot 眼睛
//   到怪身体采样, 中途遇实心方块 = 箭被挡 = 射手够不到 → 不算威胁。近战怪不用视线用寻路 (world.isClearPath,
//   由 threat_radar 后台算)。fail-safe: 任何异常/不确定当【能看见】(返回 true), 绝不误判成"够不到"而压制逃跑。
function hasLineOfSight(bot, ent) {
    try {
        if (!bot || !bot.entity || !ent || !ent.position) return true;
        const from = bot.entity.position.offset(0, 1.62, 0);
        const hy = (typeof ent.height === 'number' ? ent.height : 1.8) * 0.9;
        const dx = ent.position.x - from.x, dy = (ent.position.y + hy) - from.y, dz = ent.position.z - from.z;
        const dist = Math.hypot(dx, dy, dz) || 1;
        const steps = Math.min(40, Math.max(2, Math.ceil(dist * 2)));   // ~0.5 格采样, 上限 40 步
        for (let s = 1; s < steps; s++) {
            const t = s / steps;
            const b = bot.blockAt(from.offset(dx * t, dy * t, dz * t));
            if (b && b.boundingBox === 'block') return false;   // 实心方块挡箭 = 无视线
        }
        return true;
    } catch (e) { return true; }
}

function famineBodyFreeze(agent, owner) {
    const bot = agent && agent.bot;
    if (!bot || !bot.entity) return false;
    // ★C228: yield to an explicitly-dispatched recovery VENTURE (③ missionNether's FAMINE
    // backoff dispatches forageExplore to walk OUT of a food desert). The skill-name allowlist
    // below CANNOT see it — a nested customSkill leaves bot._currentSkill = the sticky
    // ('missionNether'), so the freeze pinned the body and the dispatched forage couldn't move
    // → permanent absorbing-state freeze at food0/hp10 (the multi-hour lock). While the venture
    // flag is fresh the mover owns the body (forageExplore carries its own night/hostile/hp-abort
    // gates — proper exit, not a hole).
    if (Date.now() < (bot._recoveryVentureUntil || 0)) return false;
    if (bot.food > 0) return false;
    const skill = bot._currentSkill || '';
    // Food-acquisition / escape skills MUST be allowed to move the body even at food=0 — else
    // the freeze has no exit and the bot soft-locks forever (C210). forage carries its own
    // travel-budget safety gate (won't march into deep water / far targets at low food), so
    // whitelisting it here is the freeze's proper exit, not a hole. escapePlan likewise owns
    // movement authority when breaking a trap.
    if (/feedUp|surfaceUp|consume|auto_eat|forage|forageExplore|migrate|escapePlan|quickMeal/i.test(skill)) return false;
    // ★T-0069 (监工加急#3, 17:57:49Z 实录): FOOD_FLOOR 是食物本能关闭时唯一的觅食出口 — 冻身体会让"去拿食物"
    //   永远发生不了 (Normal 饿不死, 只会永久停滞)。承诺是 FOOD_FLOOR 时一律让路 (上浮/侦察/猎杀都要动身体)。
    if (bot._commitment && bot._commitment.kind === 'FOOD_FLOOR') return false;
    // ★T-0274: at food 0 freezing saves no hunger — never pin the body while it is digging in for the night.
    if (shelterOwnsBody({ skill, commitmentKind: bot._commitment && bot._commitment.kind })) return false;
    const edible = bot.inventory && bot.inventory.items().some(i => i && i.name && FAMINE_FOOD_RE.test(i.name));
    if (edible) return false;
    const p = bot.entity.position;
    const feet = bot.blockAt(p) || { name: 'air' };
    const head = bot.blockAt(p.offset(0, 1, 0)) || { name: 'air' };
    if (/water|lava|fire/.test(feet.name || '') || /water|lava|fire/.test(head.name || '')) return false;
    if (!bot.entity.onGround && bot.entity.velocity && bot.entity.velocity.y < -0.25) return false;
    if (Date.now() - (bot.lastDamageTime || 0) < 4000) return false;
    const hostile = Object.values(bot.entities || {}).some(e =>
        e && e !== bot.entity && e.position && mc.isHostile(e) && e.position.distanceTo(p) < 12);
    if (hostile) return false;
    try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
    try { bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop(); } catch (e) {}
    try { bot.clearControlStates(); } catch (e) {}
    if (Date.now() - (bot._lastFamineFreezeLogAt || 0) > 15000) {
        bot._lastFamineFreezeLogAt = Date.now();
        try {
            fs.appendFileSync('bots/_supervisor/progress.txt',
                `[${new Date().toISOString()}] [${owner}] FAMINE body freeze: food=${bot.food} hp=${Math.round(bot.health)} pos=${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)} skill=${skill || '-'}\n`);
        } catch (e) {}
    }
    return true;
}

// (C332/C367/C353/C354/C360 combat gates live in ./combat_gates.js — pinned by test/combat_gates.test.mjs)

// (C341 detectSealedRoom lives in ./mobility_geom.js — pinned by test/sealed_room.test.mjs)

// ★T-0101/T-0083 FROZEN-ALIVE 互锁破除 (worker-frozen) — 反射层这一端。
//   决策层(world_model.js isFamineStall)已破 HOLD@95 与 villageClose 否决,改派 GET_FOOD/
//   villageHarvest 去 village 觅食;kernelDriver reflexBusy 也已放行。但 self_preservation 反射
//   仍会每拍 execute 一个 hold(wait)抢占身体 → 派发的觅食 skill 跑不动(worker-food 9h 实锤:
//   "打破日志疯刷但 bot 从不真走")。所以反射层也必须在饥饿僵局+觅食 skill 运行时让位。
//   判据与 world_model.js / kernelDriver.js 同口径: food 见底(<=2)
//   + 无现实急症(贴脸 creeper<4.5 / 正在挨打 / swarm 围殴贴脸)。
//   ★安全约束(C32): LETHAL 急症一律压制——不放行,仍守 hold/backoff(出洞撞 creeper 送死)。
//   ★只在觅食 skill(feedUp/villageHarvest/forageExplore)真在跑时让位,空 commitment 不让位
//   (否则 bot 干站着,反射该接管避险)。
function famineForageActive(bot) {
    try {
        if (!bot || !bot.entity) return false;
        const cur = bot._currentSkill || '';
        if (!/feedUp|villageHarvest|forageExplore/i.test(cur)) return false;
        const food = bot.food != null ? bot.food : 20;
        if (food > 2) return false;
        // food<18 = 无自然回血(canRegen=false 的近似:这里直接用 food<18)。food<=2 已远低于此。
        // LETHAL 环境急症检测(就近实测,不依赖 bot._world 新鲜度)。
        if (Date.now() - (bot.lastDamageTime || 0) < 2500) return false;       // 正在挨打
        const p = bot.entity.position;
        let creeperD = Infinity, actionable = 0;
        for (const e of Object.values(bot.entities || {})) {
            if (!(e && e !== bot.entity && e.position && mc.isHostile(e))) continue;
            const d = e.position.distanceTo(p);
            if (/creeper/i.test(e.name || '') && d < creeperD) creeperD = d;
            // 可达威胁(与 world_model 4521 同口径: d<12 且 |dy|<=4),墙外/够不到的怪不算 LETHAL。
            if (d < 12 && Math.abs(e.position.y - p.y) <= 4) actionable++;
        }
        if (creeperD < 4.5) return false;                                       // 贴脸苦力怕
        if (actionable >= 2) return false;                                     // swarm 真·可达围殴
        return true;
    } catch (e) { return false; }
}

function tableRecoveryHold(bot) {
    if (!bot || !bot.entity) return null;
    let isNight = false;
    try {
        const t = bot.time && bot.time.timeOfDay;
        isNight = t >= 13000 && t <= 23000;
    } catch (e) {}
    if (bot.food < 14) return null;
    // ★T-0182 (普查 #3): this hold makes the ENTOMBED dig-out stand down for prepNether's table recovery — never
    //   while drowning or being hurt (it had no O2/damage check: with the swim reflex yielding to ENTOMBED, a
    //   capped water pocket ended up with NOBODY acting).
    try {
        const _hb = bot.blockAt(bot.entity.position.floored().offset(0, 1, 0));
        if (dangerBlocksHold({ headInWater: /water/.test((_hb && _hb.name) || ''), oxygen: bot.oxygenLevel, msSinceDamage: Date.now() - (bot.lastDamageTime || 0) })) return null;
    } catch (e) {}
    const mob = bot._mobility ? (bot._mobility.state || '') : '';
    const enclosed = !!(bot._mobility && bot._mobility.enclosed);
    if (!(/POCKET|ENTOMBED/.test(mob) || enclosed)) return null;
    const counts = {};
    try {
        for (const it of bot.inventory.items()) counts[it.name] = (counts[it.name] || 0) + it.count;
    } catch (e) {}
    const planksMax = Math.max(0, ...Object.keys(counts).filter(k => k.endsWith('_planks')).map(k => counts[k] || 0));
    const logs = Object.keys(counts).filter(k => k.endsWith('_log')).reduce((s, k) => s + (counts[k] || 0), 0);
    if ((counts.crafting_table || 0) > 0 || planksMax >= 4 || logs > 0) return null;
    let progressFresh = false;
    try {
        const p = 'bots/_supervisor/progress.txt';
        const stat = fs.statSync(p);
        if (Date.now() - stat.mtimeMs < 90000) {
            const len = Math.min(8192, stat.size);
            const fd = fs.openSync(p, 'r');
            try {
                const buf = Buffer.alloc(len);
                fs.readSync(fd, buf, 0, len, stat.size - len);
                progressFresh = /TABLE (gate|recovery) for /.test(buf.toString('utf8'));
            } finally {
                fs.closeSync(fd);
            }
        }
    } catch (e) {}
    if (!progressFresh) return null;
    let raw = 0, actionable = null, layered = 0, nearest = Infinity;
    try {
        const a = readJsonCached('bots/_supervisor/advisory.json', 1500);
        if (a && Date.now() - a.ts < 45000 && typeof a.actionableHostiles === 'number') {
            raw = typeof a.hostiles === 'number' ? a.hostiles : 0;
            actionable = a.actionableHostiles;
            layered = typeof a.layeredHostiles === 'number' ? a.layeredHostiles : 0;
            nearest = typeof a.nearest === 'number' ? a.nearest : Infinity;
        }
    } catch (e) {}
    if (actionable == null) {
        actionable = 0;
        const p = bot.entity.position;
        for (const e of Object.values(bot.entities || {})) {
            if (!(e && e !== bot.entity && e.position && mc.isHostile(e))) continue;
            const d = e.position.distanceTo(p);
            if (d >= 16) continue;
            raw++;
            if (d < nearest) nearest = d;
            const dy = Math.abs(e.position.y - p.y);
            const ranged = /skeleton|stray|pillager|witch|blaze|ghast/i.test(e.name || '');
            if (d < 4.25 || (/creeper/i.test(e.name || '') && d < 5.5) || dy < 5 || (ranged && dy < 8)) actionable++;
            else layered++;
        }
    }
    if (actionable > 0) return null;
    return { raw, actionable, layered, nearest, mob, enclosed, isNight };
}

// a mode is a function that is called every tick to respond immediately to the world
// it has the following fields:
// on: whether 'update' is called every tick
// active: whether an action has been triggered by the mode and hasn't yet finished
// paused: whether the mode is paused by another action that overrides the behavior (eg followplayer implements its own self defense)
// update: the function that is called every tick (if on is true)
// when a mode is active, it will trigger an action to be performed but won't wait for it to return output

// the order of this list matters! first modes will be prioritized
// while update functions are async, they should *not* be awaited longer than ~100ms as it will block the update loop
// to perform longer actions, use the execute function which won't block the update loop
const modes_list = [
    {
        name: 'self_preservation',
        description: 'Respond to drowning, burning, falls, and concrete threats. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        fall_blocks: ['sand', 'gravel', 'concrete_powder'], // includes matching substrings like 'sandstone' and 'red_sand'
        nearbyHostiles: function (bot) {
            try {
                // ★2026-07-08 用户令 连通性门 (「周围有怪是否触发风筝/躲藏要看连通性, 别无脑逃跑」):
                //   除旧的竖直够不到(|dy|≥5 近战)外, 再滤掉【水平寻路/视线够不到 bot】的怪 —— 隔墙/隔沟的
                //   怪不该触发风筝/躲藏。判据由 threat_radar 后台算入 bot._threatReach (近战 isClearPath /
                //   射手 hasLineOfSight)。仅在【最近4s没被打到】且缓存【新鲜(<4s)且明确 connected=false】时才
                //   抑制; 未知/过期一律【保留】(fail-safe: 绝不无证据地压制逃跑)。
                //   ★唯一兜底 (用户: "被打到后照常逃跑/防御/战斗, 其他情况不管, 越近判定越准所以没事"):
                //   4s 内被打到 = 铁证够得到 → 门 OFF, 全部照算。creeper 天然不进此门 (threat_radar 不给它
                //   算 reach → 永无 connected=false → 永不被滤; 主防御走 nearestCreeper)。
                const _hurt4 = Date.now() - (bot.lastDamageTime || 0) < 4000;
                const _reach = bot._threatReach;
                const _unreachable = (e) => {
                    if (_hurt4 || !_reach) return false;
                    const r = _reach[e.id];
                    return !!(r && (Date.now() - r.at) < 4000 && r.connected === false);
                };
                return Object.values(bot.entities).filter(e => {
                    if (!(e && e !== bot.entity && e.position && mc.isHostile(e))) return false;
                    if (e.position.distanceTo(bot.entity.position) >= 10) return false;
                    // ★REACHABILITY 竖直过滤 (怪窝实拍: 荫蔽破碎地形里怪挂在崖上/坑底,80%的
                    // "威胁"物理够不到bot(y71骷髅 vs y62bot 整夜零命中),却让 sp 永久占
                    // 身体,凿崖/作业层结构性饿死。近战怪隔≥5格高差打不到人;远程怪(skeleton/
                    // stray/pillager/witch)箭/药水越高差保留。creeper 走 nearestCreeper 不受影响。)
                    if (/skeleton|stray|pillager|witch|blaze|ghast/.test((e.name || '').toLowerCase())) return !_unreachable(e);
                    if (Math.abs(e.position.y - bot.entity.position.y) >= 5) return false;
                    return !_unreachable(e);   // ★水平连通性门 (见上): 隔墙/隔沟够不到 → 不算威胁
                });
            } catch (e) { return []; }
        },
        // Nearest CREEPER within range — the one mob you must NEVER bunker/melee next to
        // (it detonates). Wider scan than nearbyHostiles so the back-off reflex fires
        // EARLY (before it's in blast range) and preempts the night-shelter/flee branches.
        nearestCreeper: function (bot, range = 11) {
            try {
                let best = null, bd = range;
                for (const e of Object.values(bot.entities)) {
                    if (!e || !e.position || !e.name || !e.name.toLowerCase().includes('creeper')) continue;
                    const d = e.position.distanceTo(bot.entity.position);
                    if (d < bd) { bd = d; best = e; }
                }
                return best;
            } catch (e) { return null; }
        },
        creeperBackoffTarget: function (bot) {
            const cr = this.nearestCreeper(bot, 12);
            if (!cr) return null;
            const d = cr.position.distanceTo(bot.entity.position);
            const bunkerHold = this.coveredNightHoldStatus(bot);
            if (bunkerHold.hold && d > 3.6) return null;
            const swarmClose = this.nearbyHostiles(bot).some(e => e.position && e.position.distanceTo(bot.entity.position) < 8);
            if (this.isDay(bot)) {
                // Hysteresis: the backoff loop exits at >9m, so re-entering at 11m
                // produces day-long body theft around harmless distant creepers.
                return d <= (swarmClose ? 10 : 8.25) ? cr : null;
            }
            return d <= (swarmClose ? 11 : 9.5) ? cr : null;
        },
        hasOverheadCover: function (bot, minDy = 2, maxDy = 6) {
            try {
                const p = bot.entity.position;
                for (let dy = minDy; dy <= maxDy; dy++) {
                    const b = bot.blockAt(p.offset(0, dy, 0));
                    // ★C296: LEAVES/VINES are NOT cover — a jungle/forest canopy has boundingBox==='block'
                    // but leaves the ground open to mobs. Counting it made the bot "dwell" sheltered-but-
                    // exposed under canopies at night and die (用户实拍: 夜里愣在树冠下不挖三填一). Only a
                    // real solid roof counts (matches missionNether C281 + prepNether C296).
                    if (b && b.boundingBox === 'block' && !/_leaves$|^leaves$|vine|mangrove_roots|azalea/.test(b.name || '')) return true;
                }
            } catch (e) {}
            return false;
        },
        // ★T-0067 REAL SEAL CHECK — the close-body "are we actually boxed in?" test that the
        // staying-sealed hold MUST use instead of the loose hasOverheadCover(2,6). The loose
        // check only asks "is there ONE solid block somewhere 2-6 above us" — it says nothing
        // about the FOUR WALLS, so a bot under an open-sided ledge (or any spot with a roof but
        // no walls) reported "covered → staying sealed", stood still, and let a zombie walk
        // straight in and melee it to death (06-25 死亡: 假"Covered staying sealed" → 僵尸贴脸
        // 群杀). A real night box = the exact thing the seal layer builds (modes.js cap + 4 walls
        // feet+head): a CLOSE roof (dy=2, immediately overhead — not 6 blocks up) AND every one
        // of the 4 cardinal sides blocked at BOTH feet- and head-level so nothing can path in.
        // Returns true only when that box is genuinely closed → no false bunker, no station-
        // keeping while exposed. Leaves/vines never count as roof or wall (canopy ≠ shelter).
        sealedNightBox: function (bot) {
            try {
                const p = bot.entity.position;
                const solidBlock = (b) => b && b.boundingBox === 'block' && !/_leaves$|^leaves$|vine|mangrove_roots|azalea/.test(b.name || '');
                // CLOSE roof: a block right on top of us (dy=2), or one block higher (dy=3) for a
                // slightly tall box. NOT the loose 2-6 — a roof 6 blocks up with open sides is not
                // a sealed box, it's a ledge the swarm walks under.
                const roof = solidBlock(bot.blockAt(p.offset(0, 2, 0))) || solidBlock(bot.blockAt(p.offset(0, 3, 0)));
                if (!roof) return false;
                // FOUR WALLS — every cardinal direction must be blocked at BOTH feet (dy=0) and
                // head (dy=1) level. One open side = a mob can walk in and melee → not sealed.
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    if (!solidBlock(bot.blockAt(p.offset(dx, 0, dz)))) return false;
                    if (!solidBlock(bot.blockAt(p.offset(dx, 1, dz)))) return false;
                }
                return true;
            } catch (e) { return false; }
        },
        coveredNightHoldStatus: function (bot) {
            const status = {
                hold: false, covered: false, coverReal: false, recentDamage: false,
                hostiles: 0, closest: Infinity, creeperDist: Infinity
            };
            try {
                if (!bot || !bot.entity || this.isDay(bot)) return status;
                const p = bot.entity.position;
                const feet = bot.blockAt(p) || { name: 'air' };
                const head = bot.blockAt(p.offset(0, 1, 0)) || { name: 'air' };
                if (/water|lava|fire/.test(feet.name || '') || /water|lava|fire/.test(head.name || '')) return status;
                // ★T-0282: an owned night descent (commitment + live dispatcher + descent gate) is not ours to hold against.
                if (decisionOwnsNightMining(bot, { hostilesNear: this.nearbyHostiles(bot).length })) return status;
                status.covered = this.hasOverheadCover(bot, 2, 6);   // loose telemetry: a roof somewhere 2-6 above
                // ★T-0067: the HOLD decision must use the REAL seal (close roof + 4 walls), NOT the
                // loose overhead. A roof-but-open-sided ledge made the bot report "covered → staying
                // sealed", stand still, and get walked into & meleed dead. Only a genuinely closed box
                // earns a passive hold; otherwise fall through so the seal/flee branches keep working.
                status.coverReal = this.sealedNightBox(bot);
                if (!status.coverReal) return status;
                status.recentDamage = Date.now() - (bot.lastDamageTime || 0) < 4000;
                const hs = this.nearbyHostiles(bot);
                status.hostiles = hs.length;
                for (const h of hs) {
                    if (!h || !h.position) continue;
                    const d = h.position.distanceTo(p);
                    if (d < status.closest) status.closest = d;
                }
                const cr = this.nearestCreeper(bot, 12);
                if (cr && cr.position) status.creeperDist = cr.position.distanceTo(p);
                // A sealed/covered night bunker is safer than opening the body and running.
                // Only recent damage or a point-blank creeper is allowed to break the hold.
                // This is threat arbitration, not a generic night curfew: quiet enclosed
                // mines are already exempted by shouldNightShelter and should keep working.
                const threatPressure = status.hostiles > 0 || Number.isFinite(status.creeperDist);
                let hold = threatPressure && !status.recentDamage && status.creeperDist > 3.6;
                // ★C266 FALSE-BUNKER / PHANTOM guard (death evidence 06:34: "covered night hold"
                // while a phantom swooped hp 12→3 to death). hasOverheadCover() only requires ONE
                // block 2-6 above — that does NOT stop an aerial/angled attacker (phantom swoops in
                // diagonally; arrows come through gaps). The hold then sat PASSIVELY (wait 3000) as
                // HP bled out, never noticing the shelter was a lie. Mechanism fix: track HP across
                // the hold session — if we keep NET-LOSING HP while supposedly sheltered, the cover
                // is ineffective → break the hold so the bot actively defends/relocates (dig-in for
                // a REAL roof) instead of dying still. General (covers phantoms, through-gap arrows,
                // any false bunker), non-cheat. Phantoms recur here: no bed (snowy_taiga, no sheep)
                // → can't sleep → phantoms every few nights.
                const nowT = Date.now();
                if (hold) {
                    if (typeof bot._coverHoldHp !== 'number' || nowT - (bot._coverHoldAt || 0) > 12000) {
                        bot._coverHoldHp = bot.health; bot._coverHoldAt = nowT;   // (re)start session
                    }
                    if (bot.health <= bot._coverHoldHp - 2) {        // net HP loss while "sheltered" = false bunker
                        hold = false;
                        status.coverIneffective = true;
                    } else {
                        bot._coverHoldAt = nowT;                                 // session still working
                        if (bot.health > bot._coverHoldHp) bot._coverHoldHp = bot.health;   // track regen
                    }
                } else {
                    bot._coverHoldHp = null; bot._coverHoldAt = 0;
                }
                // ★C351 (T-0101): FOOD-CRISIS escape — a sealed box stops mobs but NOT starvation.
                // The hold above never checked food, so food≤2 + sealed = the bot dwells boxed-in
                // FOREVER, GET_FOOD suppressed, starving with no exit (live 06-27: hp5/food0 boxed-in
                // 跨多夜 pos 钉死 91,53,160, 28× "staying boxed in"/10min — worker-death's hunger-hold
                // fix修了反射hold路径却漏了THIS night-hold路径). When food is critical AND we've held
                // sealed past a grace window (the night/food isn't coming to us), break the hold so
                // GET_FOOD/forage runs — a forage gamble beats starving still. STILL gated by the
                // point-blank creeper guard (creeperDist>3.6, already in `hold`) so we never break a
                // sealed box into a creeper's face (C32 lesson). food>4 (ate something) re-arms it.
                if (hold && bot.food <= 2) {
                    if (!bot._foodHoldAt) bot._foodHoldAt = nowT;
                    else if (nowT - bot._foodHoldAt > 25000 && status.creeperDist > 3.6) { hold = false; status.foodCrisisBreak = true; }
                } else if (bot.food > 4) {
                    bot._foodHoldAt = 0;
                }
                status.hold = hold;
            } catch (e) {}
            return status;
        },
        // SMART ESCAPE ROUTING (uses the world block-scan — don't flee blindly!). The naive
        // "sprint opposite the mob centroid" kept running the bot INTO water (drown/slow) or
        // INTO another mob cluster just off-axis — that's how the zombie swarms cornered it.
        // Instead, sample candidate landing spots in a ring around us and SCORE each by:
        //   + distance from the nearest hostile (get away from the swarm)
        //   − running toward any cluster (heavy penalty per mob near the candidate)
        //   − water at/around the spot (never flee into/along water)
        //   − height change (don't leap into pits)
        // Returns the best standable spot (solid ground + 2 air) to path to, or null if none
        // scan up — caller then falls back to the simple away-vector.
        safeFleeTarget: function (bot) {
            try {
                const WSET = ['water', 'flowing_water'];
                const LAVA = ['lava', 'flowing_lava'];
                const isAirish = (b) => b && (b.name === 'air' || b.name === 'cave_air' || b.name.includes('grass') || b.name === 'fern' || b.name.includes('snow'));
                const isSolid = (b) => b && b.boundingBox === 'block' && !WSET.includes(b.name) && !LAVA.includes(b.name);
                const mobs = Object.values(bot.entities).filter(e => e && e.position && mc.isHostile(e) && e.position.distanceTo(bot.entity.position) < 22);
                if (mobs.length === 0) return null;
                const p = bot.entity.position.floored();
                let best = null, bestScore = -1e9;
                const DIRS = 10;
                for (let a = 0; a < DIRS; a++) {
                    const ang = (a / DIRS) * Math.PI * 2;
                    const ux = Math.cos(ang), uz = Math.sin(ang);
                    for (const dist of [6, 11]) {
                        const ddx = Math.round(ux * dist), ddz = Math.round(uz * dist);
                        // Find a standable spot in this column (first solid from top with 2 air above).
                        let cand = null;
                        for (let dy = 3; dy >= -4; dy--) {
                            const g = bot.blockAt(p.offset(ddx, dy, ddz));
                            if (!g) continue;
                            if (isSolid(g)) {
                                const a1 = bot.blockAt(p.offset(ddx, dy + 1, ddz));
                                const a2 = bot.blockAt(p.offset(ddx, dy + 2, ddz));
                                if (isAirish(a1) && isAirish(a2)) cand = p.offset(ddx, dy + 1, ddz);
                                break; // first solid top in column
                            }
                        }
                        if (!cand) continue;
                        let score = 0, minMob = 1e9, closeMobs = 0;
                        for (const m of mobs) {
                            const d = m.position.distanceTo(cand);
                            if (d < minMob) minMob = d;
                            if (d < 6) closeMobs++;
                        }
                        score += minMob * 3;            // farther from nearest threat = better
                        score -= closeMobs * 30;        // NEVER flee into a cluster
                        // water scoring: normally AVOID (drowned ambush / slow), but vs an
                        // angry ENDERMAN water is the sanctuary — it takes damage in water
                        // and will not pursue (死276+今日复发,激怒小黑追杀连击,走位甩不掉
                        // 瞬移;人类标准操作=跳水). Invert the water term in that case.
                        let water = 0;
                        for (const [ox, oz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
                            const f = bot.blockAt(cand.offset(ox, 0, oz));
                            const u = bot.blockAt(cand.offset(ox, -1, oz));
                            if (f && WSET.includes(f.name)) water += 2;
                            if (u && WSET.includes(u.name)) water += 1;
                        }
                        const endermanClose = mobs.some(m => /enderman/i.test(m.name || '') && m.position.distanceTo(bot.entity.position) < 8);
                        // 死278十分钟后就教了课: 水甩掉了 enderman 但溺尸在水里接锅(hp3 两下
                        // 带走)。水庇护只在该片水没有 drowned 时成立。
                        const drownedNearCand = mobs.some(m => /drowned/i.test(m.name || '') && m.position.distanceTo(cand) < 10);
                        score += (endermanClose && !drownedNearCand) ? water * 20 : -water * 15;   // enderman→water sanctuary (unless drowned); else avoid
                        score -= Math.abs((cand.y) - p.y) * 2; // prefer level ground
                        if (score > bestScore) { bestScore = score; best = cand; }
                    }
                }
                return best;
            } catch (e) { return null; }
        },
        // ★2026-07-07 甲兵贴脸僵尸死战 (用户令 · 尽量精准): 穿戴护甲时, 僵尸类怪(zombie/husk/drowned,
        // 含 zombie_villager)贴脸(<3.5b) → 站撸不逃、不夜宿, 让位 self_defense 的 shieldFight。
        // 依据: 护甲把僵尸近战伤压得很低, 而"贴脸时逃跑"=被同速僵尸背刺(逃跑反挨打更亏), 站撸更省血。
        // 精准边界:
        //   · 仅"贴脸"生效 — 怪一旦离身(>3.5b)立即恢复常规逃跑/夜宿判定, 不追不冒进。
        //   · 仅"穿戴"护甲(slot 5-8)成立 — 背包里的甲不减伤, 那时站撸=裸战送死, 不适用。
        //   · 铁律例外(绝不越): 8格内有苦力怕(贴脸爆炸秒杀, 甲无效)→ 不适用, 交常规逃跑分支拉开距离;
        //     hp≤4掉血/溺水/着火 硬地板由 arbiter.vitalNow 独立夺体逃命 — 顶着恐惧打, 但绝不站着自杀。
        armoredZombieBrawl: function (bot) {
            try {
                if (!bot || !bot.entity) return false;
                const p = bot.entity.position;
                let creeperClose = false, zombiePointBlank = false, zombies = 0;
                for (const e of Object.values(bot.entities || {})) {
                    if (!(e && e.position && e.name)) continue;
                    const d = e.position.distanceTo(p);
                    if (/creeper/i.test(e.name) && d < 8) { creeperClose = true; break; }   // 爆炸威胁优先, 直接不适用
                    if (/zombie|husk|drowned/i.test(e.name) && d < 3.5) { zombiePointBlank = true; zombies++; }
                }
                if (creeperClose || !zombiePointBlank) return false;
                // ★T-0182 (普查 #10): "stand and brawl" hands the body to self_defense — it must actually be able to
                //   take it: a weapon (sword/axe, or a usable fallback pick) and not a pack (self_defense refuses
                //   ≥3 → nobody acts, the death #8 shape with armour on).
                const _armed = bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name || ''))
                    || (() => { try { return !!skills.fallbackPickWeapon(bot.inventory.items()); } catch (e) { return false; } })();
                if (!brawlHandoffReady({ armed: _armed, pointBlankZombies: zombies })) return false;
                const armorRe = /_helmet$|_chestplate$|_leggings$|_boots$/;
                const sl = bot.inventory.slots || [];
                for (let i = 5; i <= 8; i++) { if (sl[i] && armorRe.test(sl[i].name || '')) return true; }   // 穿戴中才算甲
                return false;
            } catch (e) { return false; }
        },
        shouldFlee: function (bot) {
            const hostiles = this.nearbyHostiles(bot);
            // ★2026-07-07 命令战斗覆盖 (见 commandedFightActive): 外部指令死战时, 只在真死局才逃
            // (苦力怕8格内 或 ≥3围殴), 其余常规退避判断全顶过去继续打。
            // 溺水/着火/岩浆由 arbiter.vitalNow 独立处理, 不受此分支影响。
            if (commandedFightActive(bot)) {
                return hostiles.some(e => /creeper/i.test(e.name || '') && e.position.distanceTo(bot.entity.position) < 8)
                    || hostiles.length >= 3;
            }
            // RANGED THREAT (check FIRST — skeletons shoot from beyond the 10-block melee
            // bubble, so the nearbyHostiles check below would return false and we'd just stand
            // and get plinked from 14+ blocks: the repeated "shot by Skeleton" deaths). If a
            // skeleton/stray is within 16, we've been hit recently, and we have no shield to
            // block arrows → FLEE so the dispatch's run-fallback can 蛇皮走位 toward cover.
            const _hurt = Date.now() - bot.lastDamageTime < 3000;
            const _shield0 = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
            if (this.coveredNightHoldStatus(bot).hold) return false;
            // ★POINT-BLANK EXCEPTION (death #263, must beat the ranged-flee check below):
            // ONE non-creeper hostile already inside melee reach while we hold a weapon →
            // do NOT flee/wall — return false so self_defense takes it. At 1.6-4b a
            // skeleton beats every other option: walls don't block point-blank arrows,
            // shaft terrain blocks flight, and standing passive = shot dead (the #263
            // tape: 20s jittering in a 1-block box, sword in bag, never drawn). Melee
            // knockback interrupts the bow cycle — that duel is winnable at ANY hp.
            // Strictly ONE attacker <4.5b with no second hostile inside 8b: against a
            // pack, fleeing/walling is still right.
            {
                const _HR0 = /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|pillager|vindicator|cave_spider/i;
                const _near8 = Object.values(bot.entities).filter(e =>
                    e && e.position && e.name && _HR0.test(e.name) && e.position.distanceTo(bot.entity.position) < 8);
                if (_near8.length === 1 && !/creeper/i.test(_near8[0].name)
                    && _near8[0].position.distanceTo(bot.entity.position) < 4.5
                    && bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name))) return false;
            }
            // ★ARMORED ZOMBIE BRAWL (见 armoredZombieBrawl): 穿甲 + 僵尸类贴脸 → 死战不逃, 越过下方所有
            // 常规退避档(无盾被远程 / 无盾打不过 / 僵尸群围殴)。仅贴脸生效, creeper/vitalNow 硬地板不越。
            if (this.armoredZombieBrawl(bot)) return false;
            // ★ARMORED SOLO BRAWL (见模块级 armoredSoloBrawl): 穿甲 + 有武器 + 全场仅一只非苦力怕怪 →
            // 死战不逃, 越过下方所有常规退避档(无盾被远程 / 无盾打不过)。含骷髅远射。creeper/vitalNow 不越。
            if (armoredSoloBrawl(bot)) return false;
            if (!_shield0 && _hurt && Object.values(bot.entities).some(e => e && e.position && /skeleton|stray/i.test(e.name || '') && e.position.distanceTo(bot.entity.position) < 16)) return true;
            if (hostiles.length === 0) return false;
            // CREEPER: never let one get close — meleeing it = it explodes = death.
            // Always back away from a creeper within 6 (shieldFight also avoids, but
            // fleeing here is higher priority so we disengage before it detonates).
            if (hostiles.some(e => (e.name || '').toLowerCase().includes('creeper') && e.position.distanceTo(bot.entity.position) < 8)) return true;
            const hasWeapon = bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name));
            const hasShield = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
            const recentlyHurt = Date.now() - bot.lastDamageTime < 3000;
            // ★HEALTHY-UNARMED BOOTSTRAP EXIT (fix: respawn-unarmed perpetual dig-in livelock).
            // A fresh respawn carries no weapon. Fleeing / "digging in" forever vs a single melee
            // mob at full hp means the bot can NEVER chop wood and craft a sword — it just spams
            // "Outmatched — digging in!" ~3x/second, gets anchored→MAROONED, and stays locked until
            // it dies, respawns unarmed, and repeats (the whole multi-hour stall). Facing exactly
            // ONE non-ranged, non-creeper mob, do NOT flee: let the bot move and bootstrap
            // (or punch it). One melee mob can't kill a full-hp bot before it acts. Ranged/creeper/
            // swarm/recently-hurt-by-skeleton are all handled above and still flee.
            // ★T-0168: the exemption assumed "one melee mob can't kill a full-hp bot before it acts" —
            // once it is ALREADY hitting us and hp has dropped, that premise is gone and (with self_defense
            // refusing to fight unarmed) nobody owns the body: death #8 stood still 7s while a zombie took
            // hp14→0. Only exempt while not being hit, or still near-full hp; otherwise fall through to
            // flee (exposed) / dig-in (underground).
            let _fallbackPick = false;
            try { _fallbackPick = !!skills.fallbackPickWeapon(bot.inventory.items()); } catch (e) {}
            if (skills.unarmedSoloMeleeExempt({ hasWeapon, hostileCount: hostiles.length, hostileName: hostiles[0] && hostiles[0].name,
                recentlyHurt, hp: bot.health, hasFallbackPick: _fallbackPick })) return false;
            // With a sword AND shield we can actually WIN (block arrows/hits, close,
            // strike) — don't flee, let self_defense's shieldFight take it. Only flee
            // when truly outmatched: critically low, or genuinely swarmed (3+).
            if (hasWeapon && hasShield) return hostiles.length >= 3;
            // No shield: stay conservative (can't block arrows) — flee if can't win.
            const cantWin = !hasWeapon || hostiles.length >= 2;
            const closest = Math.min(...hostiles.map(e => e.position.distanceTo(bot.entity.position)));
            return cantWin && (recentlyHurt || closest < 5);
        },
        isDay: function (bot) { try { return !bot.time || bot.time.timeOfDay < 13000 || bot.time.timeOfDay > 23000; } catch (e) { return true; } },
        // ★SMART FLEE MOVE (fixes "逃跑乱跳卡台阶/树"): the old raw flee held jump=true every tick
        // → on jungle terraces/dug steps/trees the bot bounced erratically and snagged. A human
        // runs flat, hops ONLY a real 1-block step in front, and STEERS AROUND a 2-block obstacle
        // (tree/wall) instead of ramming it. Face target, forward+sprint always; jump only on a
        // foot-blocked-but-head-clear step; if foot+head both blocked, turn ~60° aside (don't ram).
        fleeMove: async function (bot, target) {
            // Run toward `target` (an away-from-threat point) but go AROUND obstacles, don't ram
            // them. (用户诊断: 前方上方树叶挡住,bot 一根筋直冲撞树叶卡死/原地挥手,而不是向左绕。)
            // The OLD logic only handled a FOOT block (foot-blocked→hop, foot+head→turn) and MISSED
            // the "head blocked, foot clear" case (overhanging leaves/branch) → it fell through to
            // jump=false and rammed straight into the canopy and snagged. NEW: probe the straight
            // heading, then fan out ±45°/±90°, and take the first heading whose HEAD is clear (a
            // blocked head = tree/leaves/wall — walking into it just snags). Jump ONLY for a real
            // 1-block step (foot blocked, head clear); never on flat ground (kills the乱跳). Steering
            // by choosing the heading (not look(yaw+offset) every tick) avoids fighting lookAt.
            const me = bot.entity.position;
            let dx = (target.x + 0.5) - me.x, dz = (target.z + 0.5) - me.z;
            const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
            const sol = (b) => b && b.boundingBox === 'block';
            // ★WATER-BLIND FLEE killed twice (198+202, same shape: night kite "Can't seal →
            // running" steered INTO a river — water probes as "clear" since it's not solid —
            // where the bot is slow and drowned mobs own the fight; caught at 1.5 blocks).
            // A fleeing human never jumps into water with melee mobs behind. Treat watery
            // headings (1 and 2 cells out) as BLOCKED in the fan-out; only swim if EVERY
            // heading is wet (peninsula/island — then water genuinely beats the swarm).
            const wet = (b) => b && /water/.test(b.name || '');
            // drop probe: >3 blocks of air under the 1-cell-ahead landing spot = a ledge
            // (death 214: hp6 night flee off an 18-block cave drop — the foot/head/water
            // probes never looked DOWN; #17's ledge logic lived in the old flee path only).
            const droppy = (ux, uz) => {
                for (let dd = 1; dd <= 4; dd++) {
                    const b = bot.blockAt(me.offset(ux * 1.6, -dd, uz * 1.6));
                    if (b && (b.boundingBox === 'block' || /water/.test(b.name || ''))) return false; // floor (or water cushion) within 4
                }
                return true;
            };
            const probe = (ux, uz) => ({
                foot: sol(bot.blockAt(me.offset(ux * 1.1, 0, uz * 1.1))),
                head: sol(bot.blockAt(me.offset(ux * 1.1, 1, uz * 1.1))),
                above: sol(bot.blockAt(me.offset(ux * 1.1, 2, uz * 1.1))),   // ★#1: y2 ahead — step-up 落脚后头顶空间
                water: wet(bot.blockAt(me.offset(ux * 1.1, 0, uz * 1.1))) || wet(bot.blockAt(me.offset(ux * 2.2, 0, uz * 2.2)))
                    || wet(bot.blockAt(me.offset(ux * 1.1, -1, uz * 1.1))),
                drop: droppy(ux, uz),
            });
            // (fan-out heading choice lives in mobility_geom.chooseFleeHeading — pinned by test/flee_heading.test.mjs)
            const { hx, hz, needJump, found: _found, hold: _edgeHold } = chooseFleeHeading(dx, dz, probe);
            if (_edgeHold) {
                // ★T-0180: boxed in AND the only push direction is a cliff → stop at the edge, never sprint off it.
                try { bot.setControlState('forward', false); bot.setControlState('sprint', false); bot.setControlState('jump', false); } catch (e) {}
                if (Date.now() - (this._edgeHoldLogAt || 0) > 5000) {
                    this._edgeHoldLogAt = Date.now();
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] flee: every heading blocked/droppy and straight ahead is a drop — holding at the edge, not jumping (T-0180) hp=${Math.round(bot.health)}\n`); } catch (e) {}
                }
                return;
            }
            // ★C334-A 真逼角(全 360° head 全堵/全 droppy)+有镐 → "翻越"=向 away 方向凿穿头层 1 格开口
            // (旧 fallback 只撞墙)。让被 2 格墙完全箱住的 bot 自己挖出逃生口而非原地被压死。一次一格,
            // 数拍凿通; 无镐则退回撞墙 fallback(总比不动强)。掘进方向=最贴近 away 的朝向(dx,dz)。
            if (!_found) {
                try {
                    const hasPick = bot.inventory.items().some(i => /_pickaxe$/.test(i.name || ''));
                    // 凿出 1x2 通道: 脚层优先(挡住行走的是脚层), 脚层已空才凿头层 → 两拍开一个可通行的口。
                    const footB = bot.blockAt(me.offset(dx * 1.1, 0, dz * 1.1));
                    const headB = bot.blockAt(me.offset(dx * 1.1, 1, dz * 1.1));
                    const tgt = (footB && footB.boundingBox === 'block') ? footB
                        : ((headB && headB.boundingBox === 'block') ? headB : null);
                    if (hasPick && tgt && bot.canDigBlock && bot.canDigBlock(tgt)) {
                        try { await bot.lookAt(tgt.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                        // ★Pattern3: 裸 bot.dig 在 self_preservation 反射串行体内 → 长挖会冻住整条 modes
                        //   循环 + 下一拍(最长 15s)。裹 raceInterrupt:死亡/取消 ≤200ms 抢占, 5s 封顶(canDigBlock
                        //   已保证可挖, 逼角翻越有镐时 <1s, 5s 极宽裕)。
                        try { await skills.raceInterrupt(bot, bot.dig(tgt), { timeoutMs: 5000 }); } catch (e) {}
                    }
                } catch (e) {}
            }
            try { await bot.lookAt(me.offset(hx * 4, 1.6, hz * 4), true); } catch (e) {}
            try {
                bot.setControlState('forward', true);
                bot.setControlState('sprint', true);
                bot.setControlState('jump', needJump);
                bot.setControlState('left', false); bot.setControlState('right', false); bot.setControlState('back', false); // clear stray strafe (skel weave), keep forward/sprint
            } catch (e) { try { bot.setControlState('jump', true); } catch (e2) {} }
        },
        // ★用户令 2026-07-09 "被攻击后不要停下来，加速逃跑": 一旦挨打且已决定逃跑 (shouldFlee=true — 已排除
        //   armoredSoloBrawl/armoredZombieBrawl/挨打必还手/能打赢, 见 Q2 只在已决定逃跑时生效, 不碰反击/死战),
        //   不再 bunkerDown 停下挖坑封箱 / no-regen hold 发呆, 而是【持续 sprint 逃离, 永不停顿】。方向 (Q1):
        //   原本有新鲜移动目标 → 继续冲刺奔向它 (继续前进); 没有 → 朝远离威胁方向跑 (而非原地发呆)。复用久经
        //   调优的 kite 机制 (fleeMove 绕障/跳台阶/不乱跳、骷髅蛇皮走位躲箭、边跑边吃、中断纪律), 白天黑夜都跑,
        //   退出 = 威胁清除 / 中断 / 死亡 / 真淹水(让位游泳)。仅由挨打+shouldFlee 分支调用 (creeper 专属规避在其上)。
        sprintFlee: async function (agent) {
            const bot = agent.bot;
            // "原本有移动目标?" — 读寻路层最近一次真正跟路的目标 (≤10s 新鲜); 挨打时优先"继续冲向该目标",
            // 而非掉头往威胁反方向乱跑 (用户 Q1 "如果原本有移动目标，被攻击后继续冲刺前进")。
            let goalPt = null;
            try {
                if (bot._lastPathGoalInfo && Date.now() - (bot._lastPathGoalAt || 0) < 10000) {
                    const g = bot._lastPathGoalInfo;
                    if (typeof g.x === 'number' && typeof g.z === 'number') {
                        goalPt = { x: g.x, y: (typeof g.y === 'number' ? g.y : bot.entity.position.y), z: g.z };
                    } else if (g.entity && g.entity.pos) {
                        goalPt = { x: g.entity.pos.x, y: g.entity.pos.y, z: g.entity.pos.z };
                    }
                }
            } catch (e) {}
            // ★2026-07-13 行军回退 (用户实观 "行军途中被打随机方向逃"): _lastPathGoalInfo 只在 skills.goToGoal
            //   寻路时写, raw-traverse/march/内部前进都不写 → 行军途中挨打 goalPt 常为空 → 旧代码直接落
            //   safeFleeTarget(离怪最远, 随怪抖动)=随机。这里回退到 heading_tracker 记的"挨打前真实行进方向"
            //   (≤4s), 投射一个 24 格远点当伪目标 → 继续朝原方向冲。此赋值在 for 循环外只算一次 = 入口快照,
            //   不被逃跑自身位移污染。仍受下方 towardThreat 守卫: 该方向正对近处威胁(迎面遇怪)才改逃离,
            //   怪在身后(行军被追的最常见形态)则照冲原向 → 正是用户要的"继续朝目标, 不乱窜"。
            // ★T-0180 ③: UNDERGROUND, back off along our own breadcrumbs (walked = no unknown drops / pointed
            //   dripstone) instead of continuing the pre-hit heading — death #12's pre-hit heading WAS into the cave.
            try {
                const _mePos = bot.entity.position;
                const _underground = _mePos.y < 50 || !!(bot._mobility && bot._mobility.enclosed);
                if (_underground) {
                    const _hs0 = this.nearbyHostiles(bot);
                    let _thr = null, _td = Infinity;
                    for (const e of _hs0) { if (e && e.position) { const d = e.position.distanceTo(_mePos); if (d < _td) { _td = d; _thr = { x: e.position.x, z: e.position.z }; } } }
                    const _bt = backtrackTarget(bot._breadcrumbs, _mePos, _thr);
                    if (_bt) {
                        goalPt = { x: _bt.x, y: _bt.y, z: _bt.z };
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] flee underground → backtrack along own path to ${Math.round(_bt.x)},${Math.round(_bt.y)},${Math.round(_bt.z)} (T-0180)\n`); } catch (e) {}
                    }
                }
            } catch (e) {}
            if (!goalPt) {
                try {
                    if (bot._recentMoveDir && Date.now() - (bot._recentMoveDirAt || 0) < 4000) {
                        const me0 = bot.entity.position, md = bot._recentMoveDir;
                        goalPt = { x: me0.x + md.x * 24, y: me0.y, z: me0.z + md.z * 24 };
                    }
                } catch (e) {}
            }
            // 消费本模式激活自身的 interrupt 一次 (与 kite 同纪律), 之后一旦有 NEW interrupt (死亡/停止) 立即退出;
            // 绝不在循环内 reset interrupt_code (否则顶掉 executor 的 stop → "refused stop 10s" 被看门狗杀进程)。
            try { bot.interrupt_code = false; } catch (e) {}
            this._fleeMovePos = null; this._fleeMoveAt = Date.now();             // ★T-0233 displacement watchdog baseline (per flee)
            this._fleePillarTried = false;                                       // ★T-0242 one swarm-pillar attempt per flee
            for (let step = 0; step < 4000; step++) {
                if (bot.interrupt_code || bot.health <= 0) break;                 // 真停止/死亡 → 立即返回
                if (bot.oxygenLevel !== undefined && bot.oxygenLevel <= 6) break; // 真淹水 → 让位游泳脱困反射
                const hs = this.nearbyHostiles(bot);
                const cr = this.nearestCreeper(bot, 12);
                if (hs.length === 0 && !cr) break;                               // 威胁清除 → 收手 (常规循环恢复→重新寻路奔目标)
                const me = bot.entity.position;
                // ★T-0242 (death #51): 被近战怪群围 (meleeSwarmOutmatched) 时跑不过也打不过 — 头顶 3 格净空且有方块 → 原地垫柱 3 格
                //   (僵尸够不着), 垫到 ≥2 格即止跑。每次逃跑只试一次; 头顶有遮挡 (树荫/阶梯坑) 时跳过, 交给下面的卡住看门狗。
                try {
                    if (!this._fleePillarTried && meleeSwarmOutmatched({ meleeNear: countMeleeNear(bot, 6), armored: wearingArmor(bot) })) {
                        this._fleePillarTried = true;
                        const _f = me.floored();
                        const _clear = [2, 3, 4].every(dy => { const b = bot.blockAt(_f.offset(0, dy, 0)); return !b || b.boundingBox !== 'block'; });
                        const _fb = skills.resolveCapBlock(bot, { emergency: true });
                        if (_clear && _fb && !(bot.blockAt(_f) && /water|lava/.test(bot.blockAt(_f).name || ''))) {
                            try { bot.clearControlStates(); } catch (e) {}
                            let _up = 0;
                            for (let k = 0; k < 3; k++) { try { if (await skills.placeBlockUnderFeet(bot, _fb, { retries: 1, settleMs: 160 })) _up++; } catch (e) {} }
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] outmatched by ${countMeleeNear(bot, 6)} melee hp=${Math.round(bot.health)} → pillar up ${_up}/3 with ${_fb} (T-0242)\n`); } catch (e) {}
                            if (_up >= 2) break;
                        }
                    }
                } catch (e) {}
                // ★T-0233 (#4/#5 挂起期): 逃跑零位移 = 背对怪站着挨打。卡住 ≥0.9s 且 4b 内有怪 → 两者之间垫块; 垫不住且近战怪
                //   ≤2.5b → 往上垫柱 2 格 (僵尸够不着)。
                try {
                    if (!this._fleeMovePos || me.distanceTo(this._fleeMovePos) > 0.6) { this._fleeMovePos = me.clone(); this._fleeMoveAt = Date.now(); }
                    let _nm = null, _nd = Infinity;
                    for (const e of hs) { if (e && e.position) { const d = e.position.distanceTo(me); if (d < _nd) { _nd = d; _nm = e; } } }
                    const _act = fleeStuckAction({ stuckMs: Date.now() - (this._fleeMoveAt || Date.now()), nearestMob: _nm ? { name: _nm.name, d: _nd } : null });
                    if (_act && Date.now() - (this._fleeStuckActAt || 0) > 1500) {
                        this._fleeStuckActAt = Date.now();
                        try { bot.clearControlStates(); } catch (e) {}
                        let _r = null;
                        try { _r = await skills.coverFromShooter(bot, _nm, { tag: 'flee-stuck' }); } catch (e) {}
                        let _pillar = 0;
                        if (!(_r && _r.covered) && _nd <= 2.5 && !/skeleton|stray|pillager|witch/i.test(_nm.name || '')) {
                            const _fb = skills.resolveCapBlock(bot, { emergency: true });
                            for (let k = 0; k < 2 && _fb; k++) { try { if (await skills.placeBlockUnderFeet(bot, _fb, { retries: 1, settleMs: 160 })) _pillar++; } catch (e) {} }
                        }
                        // ★T-0233 补 (death 02:38:59 10-11): 1 宽阶梯坑 + 头顶有遮挡 → 跳不起来垫不了柱, 僵尸 0.9b 中间也垫不下 → 原地站着挨打,
                        //   手里有铁剑+盾。逃不掉也挡不住时, 有武器就就地还手 (窄地形一次只来一两只), 绝不站桩。
                        let _fought = false;
                        if (!(_r && _r.covered) && _pillar < 2 && _nd <= 3 && !/creeper/i.test(_nm.name || '')) {
                            const _armed = bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name || '') && !/pickaxe/.test(i.name || ''));
                            if (_armed) {
                                _fought = true;
                                const _sh = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
                                try { if (_sh) await skills.customSkill(bot, 'shieldFight', 4); else await skills.defendSelf(bot, 4); } catch (e) { try { await skills.defendSelf(bot, 4); } catch (e2) {} }
                            }
                        }
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] flee stuck ${((Date.now() - this._fleeMoveAt) / 1000).toFixed(1)}s with ${_nm.name} ${_nd.toFixed(1)}b hp=${Math.round(bot.health)} → interpose ${_r ? `${_r.why} placed=${_r.placed}` : 'error'}${_pillar ? ` + pillar ${_pillar}` : ''}${_fought ? ' + fought back (cornered, armed)' : ''} (T-0233)\n`); } catch (e) {}
                        this._fleeMovePos = bot.entity.position.clone(); this._fleeMoveAt = Date.now();
                        if ((_r && _r.covered) || _pillar >= 2 || _fought) break;
                    }
                } catch (e) {}
                // ★T-0226 death #22 (04:51:13–25, 骷髅 4 箭 12→0): C382 的挡箭只挂在 self_defense 让位分支, 而身体一直在 sprintFlee 手里 →
                //   挡箭从没执行。在射程内冲刺 = 继续当靶子: 刚被射手打中 → 先挡视线 (coverFromShooter), 挡住就停跑躲在掩体后。
                try {
                    if (Date.now() - (bot.lastDamageTime || 0) < 2500 && Date.now() - (this._fleeCoverAt || 0) > 1500) {
                        let _sh = null, _sd = Infinity;
                        for (const e of Object.values(bot.entities || {})) {
                            if (!e || !e.position || !/skeleton|stray|pillager/i.test(e.name || '')) continue;
                            const d = e.position.distanceTo(me); if (d < 16 && d < _sd) { _sd = d; _sh = e; }
                        }
                        if (_sh && fleeCoverFirst({ shooterDist: _sd, meleeNear: hs.some(e => e && e.position && !/skeleton|stray|pillager|creeper/i.test(e.name || '') && e.position.distanceTo(me) < 4) })) {
                            this._fleeCoverAt = Date.now();
                            try { bot.clearControlStates(); } catch (e) {}
                            let _cv = null;
                            try { _cv = await skills.coverFromShooter(bot, _sh, { tag: 'flee-cover' }); } catch (e) {}
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] shot while fleeing by ${_sh.name} ${_sd.toFixed(1)}b hp=${Math.round(bot.health)} → cover first: ${_cv ? `${_cv.why} placed=${_cv.placed}` : 'error'} (T-0226)\n`); } catch (e) {}
                            if (_cv && _cv.covered) break;   // behind cover — stop being a moving target
                            // ★T-0226 续 (04:25 实录): no cover + a shield in hand → stop turning our back to the archer (the shield
                            //   only blocks the front and sprinting cancels the block); face it with the shield up and close in.
                            const _hasShield = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
                            if (shieldDuelInsteadOfFlee({ coverFailed: !(_cv && _cv.covered), hasShield: _hasShield, meleeNear: false })) {
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] no cover vs ${_sh.name} ${_sd.toFixed(1)}b, shield in hand → face it shield-up (shieldFight) instead of fleeing back-turned (T-0226)\n`); } catch (e) {}
                                try { bot.clearControlStates(); } catch (e) {}
                                try { await skills.customSkill(bot, 'shieldFight', 16, 14000); } catch (e) {}
                                break;
                            }
                        }
                    }
                } catch (e) {}
                // ★T-0223 death #20 (04:22:34): underground, a melee mob chasing us down a 1-wide tunnel (often our own dead-end
                //   mine) → turn and wall it off (2 blocks between us), the human move; running to the tunnel's end = cornered.
                try {
                    // corridor geometry is checked by tunnelWallOffWanted itself — a surface 1-wide stair (mineDown's first steps,
                    // death 02:38:59 y66) is the same trap as a deep tunnel, so no y<50/enclosed gate.
                    if (Date.now() - (this._wallOffAt || 0) > 1500) {
                        let _mm = null, _md = Infinity;
                        for (const e of hs) {
                            if (!e || !e.position || /creeper|skeleton|stray|pillager|witch/i.test(e.name || '')) continue;
                            const d = e.position.distanceTo(me); if (d < _md) { _md = d; _mm = e; }
                        }
                        const _solid = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!(b && b.boundingBox === 'block'); };
                        if (_mm && tunnelWallOffWanted(_solid, me, _mm.position)) {
                            this._wallOffAt = Date.now();
                            try { bot.clearControlStates(); } catch (e) {}
                            let _r = null;
                            try { _r = await skills.coverFromShooter(bot, _mm, { tag: 'tunnel-wall' }); } catch (e) {}
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] chased down a 1-wide tunnel by ${_mm.name} ${_md.toFixed(1)}b hp=${Math.round(bot.health)} → wall off: ${_r ? `${_r.why} placed=${_r.placed}` : 'error'} (T-0223)\n`); } catch (e) {}
                            if (_r && _r.covered) break;   // walled in — the pursuer can't reach us; the normal loop resumes
                        }
                    }
                } catch (e) {}
                // 最近威胁 (含 creeper) — 供"朝目标冲会不会撞进怪脸"守卫。
                let nx = null, nz = null, nd = Infinity;
                for (const e of hs) { if (!e || !e.position) continue; const d = e.position.distanceTo(me); if (d < nd) { nd = d; nx = e.position.x; nz = e.position.z; } }
                if (cr && cr.position) { const d = cr.position.distanceTo(me); if (d < nd) { nd = d; nx = cr.position.x; nz = cr.position.z; } }
                // 有目标且已接近 → 达成, 清掉转为常规离威胁逃。
                if (goalPt && Math.hypot(goalPt.x - me.x, goalPt.z - me.z) < 2.5) goalPt = null;
                // 目标方向若正对近处威胁 (<7b 且同向>0.35) → 本拍别往目标冲 (会撞进怪脸), 改逃离; 威胁不挡路才继续冲目标。
                let target = null;
                if (goalPt) {
                    let gx = goalPt.x - me.x, gz = goalPt.z - me.z; const gl = Math.hypot(gx, gz) || 1; gx /= gl; gz /= gl;
                    let towardThreat = false;
                    if (nx != null && nd < 7) {
                        let tx = nx - me.x, tz = nz - me.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
                        towardThreat = (gx * tx + gz * tz) > 0.35;
                    }
                    if (!towardThreat) target = goalPt;
                }
                // 无可用目标 → 智能离威胁点 (safeFleeTarget: 避水/避怪群/避坑); 再兜底朝威胁反方向。
                if (!target) {
                    const safe = this.safeFleeTarget(bot);
                    if (safe) target = safe;
                    else {
                        let cx = 0, cz = 0;
                        if (hs.length) { for (const e of hs) { cx += e.position.x; cz += e.position.z; } cx /= hs.length; cz /= hs.length; }
                        else if (nx != null) { cx = nx; cz = nz; }
                        let dx = me.x - cx, dz = me.z - cz; const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
                        target = me.offset(dx * 4, 0, dz * 4);
                    }
                }
                // 骷髅在场且非冲目标 → 蛇皮走位躲箭 (与 kite 同款), 否则 fleeMove 直冲 (绕障/跳台阶/不乱跳)。
                const skel = Object.values(bot.entities).some(e => e && e.position && /skeleton|stray/i.test(e.name || '') && e.position.distanceTo(me) < 16);
                if (skel && !goalPt && target && typeof target.offset === 'function') {
                    for (let s = 0; s < 3; s++) {
                        if (bot.interrupt_code || bot.health <= 0) break;
                        if (this.nearbyHostiles(bot).length === 0 && !this.nearestCreeper(bot, 12)) break;
                        try { await bot.lookAt(target.offset(0.5, 0, 0.5), true); } catch (e) {}
                        try { bot.clearControlStates(); } catch (e) {}
                        bot.setControlState('forward', true);
                        bot.setControlState('sprint', true);
                        bot.setControlState(s % 2 === 0 ? 'left' : 'right', true);
                        bot.setControlState('jump', s % 2 === 0);
                        await new Promise(r => setTimeout(r, 220));
                    }
                    try { bot.clearControlStates(); } catch (e) {}
                } else {
                    await this.fleeMove(bot, target);
                    await new Promise(r => setTimeout(r, 200));   // 持续 sprint — 不 clear (连续冲刺, 见 kite 注释: 每拍清会掐掉均速被追上)
                }
                // 边跑边吃 (不停下, 开始回血)。
                const food = bot.inventory.items().find(i => /cooked_|_bread|^bread$|^apple$|carrot|potato|^beef$|porkchop|^chicken$|^mutton$|cod|salmon|_stew|baked_|rabbit/.test(i.name));
                if (food && bot.food < 20) { try { await skills.consume(bot, food.name); } catch (e) {} }
                if (step % 8 === 7) { try { say(agent, 'Under attack — sprinting away!'); } catch (e) {} }   // agent.err 心跳 (看门狗存活信号)
            }
            try { bot.clearControlStates(); } catch (e) {}
        },
        shouldNightShelter: function (bot) {
            // ★PROACTIVE NIGHT INSTINCT (用户诊断: bot 没夜晚意识——天黑还慢悠悠挖,直到被怪偷袭
            // 致死;要"入夜主动转生存,而不是等到遇到怪再反应"). The OLD code required a mob to be
            // ALREADY near (`hostiles.length===0 → return false`) = purely REACTIVE → mobs spawn
            // in the dark and ambush before we'd ever detect them. NOW: at NIGHT on the EXPOSED
            // surface, shelter REGARDLESS of whether a mob is visible yet. This is a reflex (fires
            // EVERY tick) so it also triggers mid-operation — the resource-layer holeUpAtNight only
            // checked at task boundaries and missed nightfall during a long chop/mine (the
            // "挖着挖着天黑被偷袭" window). Underground (y<50) is already safe; daytime handled by isDay.
            if (this.isDay(bot)) return false;
            // ★ADMIN OVERRIDE (用户令 2026-07-08 "如果晚上 admin 要求挖矿, 可覆盖保命本能 / admin 命令可
            //   覆盖夜间保命本能"): while an admin command/mission is driving (bot._extIntentUntil — set
            //   ONLY for source==='admin' + AdminMission, NOT random player chat), the PROACTIVE night
            //   shelter instinct YIELDS — the bot keeps doing what admin asked (e.g. mine at night)
            //   instead of preventively bunkering. Mirror the kernel's admin-exclusive window.
            //   Environment floor (vitalNow: 溺水/着火/岩浆) + REACTIVE
            //   defenses (shouldFlee / creeper dodge) are UNAFFECTED — they fire regardless of admin.
            if (bot._extIntentUntil && Date.now() < bot._extIntentUntil) {
                // ★2026-07-08 用户令 (admin 独占/绝对 · 冻结所有非致命本能): 主动夜宿是【非致命预防本能】,
                //   admin 任务期间一律让位 —— 不再看 hp/food floor。环境自救 (vitalNow: 溺水/着火/岩浆) 走 self_preservation
                //   的硬地板分支、反应式 shouldFlee/creeper 死战防御独立生效, 均不受本让位影响 (它们不经此门)。
                return false;
            }
            if (bot.entity.position.y < 50) return false;
            // ★ENCLOSED override (用户: "全知视角判断是否处在封闭地穴——是的话夜里不需要
            // 停"。y<50 是"地下=安全"的代理变量,漏掉了 y≥50 的崖体隧道/封闭洞——bot 在
            // 全实心包围里被当地表暴露,整夜蹲坑停工。状态机的 enclosed(3x3列探测)直接
            // 回答这个问题: 封闭=夜晚白天没区别,继续干活。近身威胁仍由 shouldFlee/
            // bunkerDown 的怪压分支兜底——enclosed 只豁免"无怪也要预防性蹲坑"。)
            if (bot._mobility && bot._mobility.enclosed) return false;
            // ★T-0136: 决策层已承诺夜挖 (DUSK_MINE_NIGHT) + 派发器在线 + 无怪 → 下挖即庇护, 预防性封箱让位
            //   (否则 bunkerDown 抢身体 → mineDown 秒退 3 连败冷却 → 站着过夜)。判据见 framework/night_owner.js。
            if (decisionOwnsNightMining(bot, { hostilesNear: this.nearbyHostiles(bot).length })) return false;
            // ★甲兵贴脸僵尸死战 (见 armoredZombieBrawl): 穿甲 + 僵尸类贴脸 → 不夜宿封箱, 让位 self_defense
            //   站撸(与 shouldFlee 同步, 否则夜里会先 bunkerDown 把仗躲掉)。仅贴脸生效, 离身即恢复常规夜宿。
            if (this.armoredZombieBrawl(bot)) return false;
            // ★GEAR-AWARE (用户: 有铁剑+盾却被僵尸打死). The unconditional `return true` made
            // self_preservation bunker/flee EVERY night → self_defense (lower priority) never got
            // to fight → an EQUIPPED bot never used its sword+shield, just fled, and when the
            // bunker couldn't seal (water edge) it got caught by the swarm and died. Now mirror
            // shouldFlee's win-condition: if we can WIN (sword + shield, not a 3+
            // swarm) DON'T shelter — let self_defense stand and kill the mobs (a human with iron
            // sword+shield drops 1-2 zombies trivially). Only bunker when NAKED/weak/swarmed
            // (the early-game case the night instinct was actually for).
            const hasSword = bot.inventory.items().some(i => /_sword$/.test(i.name));
            const hasShield = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
            const hostiles = this.nearbyHostiles(bot);
            const swarm = hostiles.length;
            // ★C284 SINGLE-MELEE-MOB FINISHER (death_log 取证: 18/45 死=单个近战怪, 80% 死时手里没剑,
            // 78% 死在 self_preservation 中, 29 个近战死里 20 个在夜里). 机理: 下面的 canWin 要求
            // 有盾,但 bot 无铁→无盾,于是每晚面对一个僵尸都去 BUNKER 而不是砍死它——挖洞比"木剑
            // 4 下"更慢更脆,封不住时手握填充块(非剑)被打死(=那 80% 空手). 单个僵尸/尸壳/蜘蛛贴脸
            // 根本不需要盾(盾是防箭/防群的): 木剑几下解决. 所以当恰好 1 个可达、非苦力怕、非远程
            // 的怪已经 point-blank(<4.5格)、我们有剑时, 别 shelter——让位给 self_defense 的
            // point-blank 路径(任何血量在<4.5格都开打)去收尾. 砍死后下一拍正常 shelter(不抖动: 击杀
            // 是决定性的、直接移除威胁). 苦力怕/远程/成群仍照常 bunker.
            const _RANGED = /skeleton|stray|witch|ghast|blaze|pillager/i;
            const _me = bot.entity.position;
            const _closest = swarm ? Math.min(...hostiles.map(e => e.position.distanceTo(_me))) : 99;
            const soloMeleeFinisher = hasSword && swarm === 1 && _closest < 4.5
                && !/creeper/i.test(hostiles[0].name || '')
                && !_RANGED.test(hostiles[0].name || '');
            if (soloMeleeFinisher) return false;
            const canWin = hasSword && hasShield && swarm < 3;
            return !canWin;
        },
        // ★CREEPER PUNCH-BACK (P0 enclosed-pocket creeper death — proactive primitive #1).
        // The ONE anti-creeper action that needs NOTHING in inventory (the observed death
        // gear: no sword, no shield, no blocks, likely no pick). A melee hit — even a bare
        // fist — knocks the creeper back ~1-1.5 blocks: fired while it is 3.0-3.4m out it
        // keeps it OUTSIDE its ~3m ignition bubble (the fuse never starts); fired point-
        // blank it converts a hugging blast (~49HP, lethal unarmored) into a distance-
        // attenuated one (~8-16HP at 3.5-4.5m). Single use_entity packet — the codebase
        // itself documents bot.attack as fire-and-forget (skills.js attackEntity) — so this
        // adds ZERO blocking time to the flee loop: no await, no pathfinder, no dig, no
        // place. The lookAt is fire-and-forget cosmetics (vanilla gates melee on distance,
        // not facing). Punching does NOT ignite a creeper (ignition is proximity/flint
        // only) and does not speed its fuse. Caller owns the >=550ms throttle (clears the
        // 500ms hurt-invulnerability so every hit lands full knockback; a fist recharges
        // in 250ms) and the per-encounter cap (no infinite same-action retry).
        creeperPunchBack: function (agent, creeper) {
            try {
                const bot = agent.bot;
                if (!bot || !bot.entity || !creeper || !creeper.position) return false;
                if (creeper.isValid === false) return false;
                if (creeper.position.distanceTo(bot.entity.position) > 3.4) return false;   // melee reach
                try {
                    const lk = bot.lookAt(creeper.position.offset(0, 1, 0), true);
                    if (lk && lk.catch) lk.catch(() => {});
                } catch (e) {}
                const atk = bot.attack(creeper);
                if (atk && atk.catch) atk.catch(() => {});
                return true;
            } catch (e) { return false; }
        },
        // ★RAW ONE-BLOCK INTERPOSE (proactive primitive #2) — place EXACTLY ONE solid block
        // into the open cell between us and the creeper. A solid block between bot and
        // blast genuinely attenuates explosion damage (exposure-ray obstruction) even when
        // the creeper detonates anyway. This is NOT a "LOS break resets the fuse" claim —
        // an ignited fuse only reverses at >7m or on a lost path target.
        // HARD RULES (the round-1 rejection lessons, all enforced here):
        //   • NEVER skills.placeBlock: its <1.1 too-close branch runs pathfinder GoalInvert
        //     (multi-second stall) and its tickConfirm retries burn ~1.4-1.6s — both slower
        //     than the ~1.5s fuse this must beat. Raw single bot.placeBlock only (the same
        //     primitive the mobility MAROONED bridge already uses in this file).
        //   • NEVER dig: bare-hand stone is ~7.5s / deepslate ~15s — no dig op exists in
        //     this helper at all, so the no-pick stone-floor trap cannot fire.
        //   • Target cell verified AIR-ish AND outside the bot's, the creeper's, and any
        //     nearby mob's AABB BEFORE any network op (placing into an occupied cell throws
        //     'entity in the way' and burns the fuse) — and RE-verified after the equip.
        //   • Reference face must ALREADY be solid (floor-first — a stone cave floor is
        //     exactly the observed terrain); no movement, no pathfinder ever.
        //   • Every network op is raced: 150ms interrupt/health poll + hard timeout (equip
        //     <=350ms, place <=550ms); promise handlers attached at race start so a late
        //     server reply can never become an unhandled rejection.
        //   • At most TWO place attempts per call, budget-gated so an op is never STARTED
        //     that cannot finish inside budgetMs; then fast false → caller falls through
        //     (strategy change, no retry loop). Pure-read fail paths (no filler / no open
        //     cell / cell occupied) return in <5ms, so a point-blank call costs nothing.
        creeperInterpose: async function (agent, creeper, budgetMs = 1200) {
            const bot = agent.bot;
            const t0 = Date.now();
            try {
                if (!bot || !bot.entity || !creeper || !creeper.position) return false;
                if (bot.interrupt_code || bot.health <= 0) return false;
                const OPEN_RE = /^(air|cave_air|void_air|grass|short_grass|tall_grass|fern|snow|dead_bush)$/;
                // filler matcher: module-level FILL_RE (top of file) — one shared copy, C280 drift lesson.
                const GRAVITY_RE = /^(sand|red_sand|gravel)$/;
                const items = bot.inventory ? bot.inventory.items() : [];
                const fillers = items.filter(i => i && i.name && FILL_RE.test(i.name));
                const filler = fillers.find(i => !GRAVITY_RE.test(i.name)) || fillers[0];
                if (!filler) return false;                       // naked → fast false (punch-back still covers us)
                const raceOp = (fn, ms) => new Promise((resolve) => {
                    let done = false, iv = null, tm = null;
                    const finish = (v) => { if (done) return; done = true; clearInterval(iv); clearTimeout(tm); resolve(v); };
                    iv = setInterval(() => { try { if (bot.interrupt_code || bot.health <= 0) finish(false); } catch (e) {} }, 150);
                    tm = setTimeout(() => finish(false), ms);
                    let p;
                    try { p = Promise.resolve(fn()); } catch (e) { finish(false); return; }
                    p.then(() => finish(true), () => finish(false));
                });
                const cellHitsEntity = (cx, cy, cz, ent, w, h) => {
                    if (!ent || !ent.position) return false;
                    const ep = ent.position;
                    return ep.x + w > cx && ep.x - w < cx + 1
                        && ep.y + h > cy && ep.y < cy + 1
                        && ep.z + w > cz && ep.z - w < cz + 1;
                };
                const ETYPE_RE = /mob|player|animal|hostile|water_creature/i;
                const cellUsable = (cx, cy, cz) => {
                    const b = bot.blockAt(new Vec3(cx, cy, cz));
                    if (!b || !OPEN_RE.test(b.name || '')) return null;
                    if (cellHitsEntity(cx, cy, cz, bot.entity, 0.35, 1.85)) return null;    // our own AABB (0.3/1.8 + eps)
                    if (cellHitsEntity(cx, cy, cz, creeper, 0.5, 1.85)) return null;        // creeper AABB (0.3/1.7 + travel margin)
                    for (const e of Object.values(bot.entities || {})) {
                        if (!e || e === bot.entity || e === creeper || !e.position) continue;
                        if (e.type && !ETYPE_RE.test(String(e.type))) continue;             // items/orbs/arrows don't block placement
                        if (e.position.distanceTo(bot.entity.position) > 6) continue;
                        if (cellHitsEntity(cx, cy, cz, e, 0.5, 1.85)) return null;
                    }
                    for (const [ox, oy, oz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
                        const nb = bot.blockAt(new Vec3(cx + ox, cy + oy, cz + oz));
                        if (nb && nb.boundingBox === 'block') {
                            return { cell: new Vec3(cx, cy, cz), ref: nb, face: new Vec3(-ox, -oy, -oz) };
                        }
                    }
                    return null;
                };
                // Candidate cells: ONE step from our feet toward the creeper — dominant-axis
                // column first, then the secondary axis; FEET level first (the floor under it
                // is a guaranteed solid reference on the observed stone-pocket terrain, and a
                // feet-level block stops the ground-level hug), then head level (a later call
                // can build the head block off the placed feet block — a progressive seal).
                const base = bot.entity.position.floored();
                const dxr = creeper.position.x - bot.entity.position.x;
                const dzr = creeper.position.z - bot.entity.position.z;
                const stepX = dxr >= 0 ? 1 : -1, stepZ = dzr >= 0 ? 1 : -1;
                const cols = Math.abs(dxr) >= Math.abs(dzr) ? [[stepX, 0], [0, stepZ]] : [[0, stepZ], [stepX, 0]];
                const cands = [];
                for (const [ox, oz] of cols) {
                    cands.push([base.x + ox, base.y, base.z + oz]);
                    cands.push([base.x + ox, base.y + 1, base.z + oz]);
                }
                let equipped = !!(bot.heldItem && bot.heldItem.name === filler.name);
                let attempts = 0;
                for (const [cx, cy, cz] of cands) {
                    if (attempts >= 2) break;                                      // 2 strikes → change strategy (caller falls through)
                    if (bot.interrupt_code || bot.health <= 0) return false;
                    const needMs = equipped ? 560 : 920;                           // never START an op we can't afford to finish
                    if (Date.now() - t0 + needMs > budgetMs) break;
                    let spot = cellUsable(cx, cy, cz);
                    if (!spot) continue;
                    if (!equipped) {
                        await raceOp(() => bot.equip(filler, 'hand'), 350);
                        equipped = !!(bot.heldItem && bot.heldItem.name === filler.name);
                        if (!equipped) return false;                               // can't even hold the block → give up fast, no retry
                        spot = cellUsable(cx, cy, cz);                             // re-verify: the creeper moved during the equip
                        if (!spot) continue;
                    }
                    attempts++;
                    try { bot.clearControlStates(); } catch (e) {}
                    await raceOp(() => bot.placeBlock(spot.ref, spot.face), 550);  // raw place: internal lookAt, NO pathfinder
                    const after = bot.blockAt(spot.cell);                          // judge by WORLD STATE, not the promise
                    if (after && after.boundingBox === 'block') {
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [self_preservation] ★creeper interpose: ${filler.name} @${spot.cell.x},${spot.cell.y},${spot.cell.z} cdist=${creeper.position.distanceTo(bot.entity.position).toFixed(1)} hp=${Math.round(bot.health)} dt=${Date.now() - t0}ms\n`);
                        } catch (e) {}
                        return true;
                    }
                }
            } catch (e) {}
            return false;
        },
        // EMERGENCY BUNKER (shared by night-shelter AND the outmatched-at-night flee):
        // dig DOWN into solid ground and seal, breaking all contact with a mob swarm.
        // In this mob-dense water world, surface-fleeing just runs into MORE mobs and
        // eventually gets cornered/killed — digging down + capping is the only reliable
        // escape. Robust at a water edge (dig 4 to get below the water table into solid
        // rock; cap the head; seal open sides; blockless L-niche fallback when naked).
        // ★T-0248: T-0127 'hold' made real (death #52 03:16:04): sealed pocket + creeper outside → stay put. No digging, no pillaring, no
        //   walking — a creeper that can't see you won't ignite and the walls absorb most of a blast. Re-evaluate on any hit or
        //   when the creeper closes inside 3b (the next tick decides again, e.g. punch-back if the wall is gone).
        creeperHoldInPocket: async function (agent) {
            const bot = agent.bot;
            try { bot.clearControlStates(); } catch (e) {}
            try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
            for (let t = 0; t < 2000; t += 200) {
                await new Promise(r => setTimeout(r, 200));
                if (bot.interrupt_code || bot.health <= 0) break;
                if (Date.now() - (bot.lastDamageTime || 0) < 400) break;
                const c = this.nearestCreeper(bot, 3);
                if (c) break;
            }
        },
        bunkerDown: async function (agent) {
            const bot = agent.bot;
            // ★T-0248: bunkerDown digs / walks / pillars — every body-moving entry must leave a progress line (death 03:16:04 had
            //   none: dirt dig → path=1 → surface, unattributable). Rate-limited; the step markers below name the sub-branch.
            const _bdLog = (what) => {
                try {
                    const k = `_bdLogAt_${what}`;
                    if (Date.now() - (this[k] || 0) < 3000) return;
                    this[k] = Date.now();
                    const p = bot.entity.position;
                    fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] bunkerDown ${what} @${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)} hp=${Math.round(bot.health)} hostiles=${this.nearbyHostiles(bot).length} (T-0248)\n`);
                } catch (e) {}
            };
            _bdLog('enter');
            // ★OSCILLATION BREAKER (the 300ms "securing ↔ Can't seal ↔ running" thrash,
            // 03:47, 13min of standstill): with NO mobs around, a failed bunker re-fired
            // every mode tick, and each refire's interrupt starved the skill layer
            // (prepNether's own hole-up never got 2 consecutive seconds to run; progress
            // froze). After a no-mob failure, COOL DOWN 45s: the skill layer has a full
            // dug-in implementation (bare-hand capable) — let it work. Under actual mob
            // pressure the cooldown does not apply (kiting/sealing stays available).
            if (Date.now() < (this.bunkerCooldownUntil || 0)) {
                // during cooldown only a TRUE close threat (<5b, or creeper <8b) re-opens
                // bunkering; loitering mobs that can't reach us don't get to keep
                // preempting the escape work (the chimney-top 1.5h "one swing then stop").
                // ★C316-A (T-0050/#118): a RANGED attacker (skeleton/stray/witch/pillager) at
                // 5-15b is NOT "loitering" — it shoots from distance and KITES, so it never
                // walks into the <5b melee window. The old gate let a skeleton at 6b whittle the
                // bot for 47s during the no-mob seal-fail cooldown (self_defense fought it while
                // bunkering stayed suppressed) until a husk closed to <5b — too late, husk killed
                // her mid-reseal (#118, full iron armor, NO shield → canWin false → should've
                // sealed). Treat a ranged hostile within its engagement range as a live threat
                // that re-opens bunkering so we seal AWAY from the arrows instead of trading hits.
                // (C316-A / T-0067 reopen criteria live in combat_gates.bunkerCooldownReopen — test/combat_gates.test.mjs)
                const _close = bunkerCooldownReopen({
                    hostiles: this.nearbyHostiles(bot), pos: bot.entity.position,
                    creeperNear8: !!this.nearestCreeper(bot, 8),
                    // thunks, evaluated inside in the original order (sealedNightBox, then isDay)
                    sealedNow: () => this.sealedNightBox(bot), isDay: () => this.isDay(bot),
                });
                if (!_close) return;
            }
            // ★ALREADY-IN-A-CAVE: NO self-sealing (用户: "夜里在矿底下能不能别再封路了?
            // 封路后就出不来" — the bot sealed itself inside a deep cliff hole at night,
            // then spent the whole next day bare-hand chewing its own caps back out,
            // re-sealing them again each dusk: a self-built tomb-door loop). If we are
            // ALREADY in a genuinely sealed box (close roof + 4 walls), the terrain IS the
            // bunker — stay put, place nothing.
            // ★用户实录 (07-08 "树下乘凉等死"): the old gate keyed the dwell on LOOSE overhead
            // cover (ANY solid block 2-6 above) → a leaf canopy / a ledge / one block overhead
            // with OPEN SIDES counted as "sheltered", so the bot dwelled under it and NEVER dug
            // the 挖三填一 pocket — then a mob walked in from the open side and meleed it dead
            // (death_log 07-07T15:44, coveredAbove:2, zombie@1.8m; also idled 8min @hp20/food20).
            // Whether the thing overhead is a leaf or solid is IRRELEVANT — open sides = "a ledge
            // the swarm walks under" (T-0067), NOT shelter. So mirror the hold decision: only a
            // REAL sealedNightBox earns the passive dwell; not-really-boxed → fall through and
            // actually dig the pocket.
            try {
                const pC = bot.entity.position;
                const nightHold = this.coveredNightHoldStatus(bot);
                const quietCovered = this.sealedNightBox(bot) && !this.nearbyHostiles(bot).some(e => e.position && e.position.distanceTo(pC) < 6);
                if (nightHold.hold || quietCovered) {
                    // DWELL, don't fast-return: an instant return re-fires the mode every
                    // ~300ms ("Nightfall securing" spam round 3) and the interrupt storm
                    // starves every other system. We're sheltered — sit 5s per pass.
                    if (Date.now() - (this._nightDwellAt || 0) > 30000) {
                        this._nightDwellAt = Date.now();
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [self_preservation] night bunker dwell: sealedBox=true hold=${nightHold.hold} hp=${Math.round(bot.health)} food=${bot.food} hostiles=${this.nearbyHostiles(bot).length} closest=${Number.isFinite(nightHold.closest) ? nightHold.closest.toFixed(1) : '-'} creeper=${Number.isFinite(nightHold.creeperDist) ? nightHold.creeperDist.toFixed(1) : '-'}\n`);
                        } catch (e) {}
                    }
                    // ★Pattern1 分段可醒 dwell: 保留"不快返"的防刷屏语义(见上注释), 但危险
                    // (creeper 靠近 / 挨打 / 取消 / 死亡)时 ≤250ms 内跳出重评, 不再盲停 5s 眼瞎。
                    for (let _t = 0; _t < 5000; _t += 250) {
                        await new Promise(r => setTimeout(r, 250));
                        if (bot.interrupt_code || bot.health <= 0) break;
                        if (this.nearestCreeper(bot, 8)) break;
                        if (Date.now() - (bot.lastDamageTime || 0) < 300) break;
                    }
                    return;
                }
            } catch (e) {}
            const OPENISH = ['air', 'cave_air', 'water', 'flowing_water', 'short_grass', 'tall_grass'];
            // Use any matching filler except planks. Logs/wood remain emergency-capable, but
            // crafted planks are reserved for the tool/crafting chain and must never be sealed
            // into a bunker or consumed by the water-edge pillar fallback below.
            // ★C280: +red_sand|red_sandstone|sandstone — BADLANDS' abundant block. Without it
            // the bot dug 163 red_sand yet fillerOf()=undefined → couldn't seal → died 3× to
            // melee mobs in the open on one night (2026-06-20). terracotta was already in.
            // filler matcher: module-level FILL_RE (top of file) — one shared copy so this
            // list and creeperInterpose's can never drift apart again.
            // Gravity blocks (sand/red_sand/gravel) fall when capping over air → can drop on the
            // bot and suffocate. Prefer a non-gravity block for placement; gravity only as fallback.
            const GRAVITY_FILL = /^(sand|red_sand|gravel)$/;
            const fillerOf = () => {
                const c = world.getInventoryCounts(bot);
                // ★T-0113: logs are tool-chain material like planks — only spend them as wall/pillar
                // filler when wood is above the replenish baseline (skills.woodAboveReserve).
                const woodOk = skills.woodAboveReserve(bot);
                const all = Object.keys(c).filter(n => c[n] > 0 && FILL_RE.test(n) && !skills.isPlankBlock(n)
                    && (woodOk || !skills.isWoodBlockName(n)));
                return all.find(n => !GRAVITY_FILL.test(n) && !skills.isWoodBlockName(n))
                    || all.find(n => !GRAVITY_FILL.test(n)) || all[0];
            };
            try { bot.clearControlStates(); } catch (e) {}
            // ★ STEP ONTO DRY LAND FIRST (the human move at a water edge). The endless
            // "Can't seal" came from trying to dig DOWN where we stand — but the spawn is a
            // water edge, so the block below is water and digDown can't descend → never seals.
            // A human just steps a couple blocks onto solid ground and digs there. If our feet
            // aren't over diggable solid ground, scan ≤5 blocks for the nearest dry, solid,
            // standable spot and walk to it before digging. (Digging gives the dirt we cap with
            // — no pre-stocked blocks needed.)
            const _isWater = (b) => b && /water/.test(b.name || '');
            const _AIR = ['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'];
            const _diggableUnderFeet = () => { const below = bot.blockAt(bot.entity.position.offset(0, -1, 0)); return below && below.boundingBox === 'block' && !_isWater(below); };
            if (!_diggableUnderFeet()) {
                // ★INSTANT-BUNKER reach (user-requested): the water-edge spawn often has NO dry
                // ground within a few blocks — the old ≤5 scan failed, so the naked bot couldn't
                // dig+cap and bled out / ran into the swarm. Widen to ≤14 AND prefer DIRT-FAMILY
                // ground (grass/dirt/sand/gravel) — the only blocks a TOOL-LESS bot can dig to
                // yield its OWN cap material (the whole point of the instant bunker: mine your
                // ceiling as you descend, zero pre-stocked blocks). Stone is useless naked (digs
                // to nothing). Pick the nearest dirt-family standable spot; fall back to nearest
                // any-solid only if no dirt exists. Reaching diggable dirt is what makes the
                // dig-2-and-cap below reliably seal a naked respawn at this spawn.
                const DIRT_RE = /grass_block|^dirt$|coarse_dirt|rooted_dirt|dirt_path|podzol|mycelium|^mud$|^clay$|^sand$|red_sand|gravel|moss_block|snow_block|farmland/;
                const p0 = bot.entity.position.floored();
                let bestDirt = null, bdDirt = 1e9, bestAny = null, bdAny = 1e9;
                // ★Under an ACTIVE swarm, DON'T commit to a long relocate — walking 14 blocks
                // through zombies to find dirt got the naked bot cornered and killed (death rate
                // DOUBLED when this was unconditional ≤14). Keep it LOCAL (≤5) under threat so we
                // fail fast to kite/run; only search WIDE when the area is clearish (dusk, getting
                // ahead of night) where reaching dirt to instant-bunker is actually safe.
                const _HRE = /zombie|skeleton|spider|creeper|witch|drowned|husk|stray|enderman|slime|phantom|pillager|vindicator|silverfish/i;
                const _swarm = Object.values(bot.entities).filter(e => e && e.position && e.name && _HRE.test(e.name) && e.position.distanceTo(bot.entity.position) < 10).length;
                const R = _swarm >= 2 ? 5 : 14;
                for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
                    const d2 = dx * dx + dz * dz; if (d2 < 1) continue;
                    for (let dy = 3; dy >= -4; dy--) {
                        const g = bot.blockAt(p0.offset(dx, dy, dz));
                        if (!g) continue;
                        if (g.boundingBox === 'block' && !_isWater(g)) {   // first solid top in column
                            const a1 = bot.blockAt(p0.offset(dx, dy + 1, dz)), a2 = bot.blockAt(p0.offset(dx, dy + 2, dz));
                            if (a1 && _AIR.includes(a1.name) && a2 && _AIR.includes(a2.name)) {
                                const spot = p0.offset(dx, dy + 1, dz);
                                if (DIRT_RE.test(g.name)) { if (d2 < bdDirt) { bestDirt = spot; bdDirt = d2; } }
                                else if (d2 < bdAny) { bestAny = spot; bdAny = d2; }
                            }
                            break;
                        }
                    }
                }
                const best = bestDirt || bestAny;   // dirt first (diggable naked) → any solid fallback
                if (best) { _bdLog(`relocate→${best.x},${best.y},${best.z}`); try { await skills.goToPosition(bot, best.x, best.y, best.z, 0); } catch (e) {} }
            }
            const y0 = Math.floor(bot.entity.position.y);
            // SPEED MATTERS: under a swarm we lose ~1hp per dig-tick, so get SEALED ASAP.
            // Dig just 2 down (bot ends 2 below the surface, out of melee reach from above)
            // then IMMEDIATELY cap the opening. 2-deep+capped is fully safe (mobs can't path
            // in or hit down a 1-wide capped shaft); digging 4 took too long and the bot
            // bled out at ~hp6 mid-dig. Deeper/side-sealing happens AFTER we're capped.
            for (let d = 0; d < 2 && Math.floor(bot.entity.position.y) > y0 - 2; d++) {
                const before = Math.floor(bot.entity.position.y);
                try { await skills.digDown(bot, 1); } catch (e) {}
                if (Math.floor(bot.entity.position.y) >= before) break; // couldn't descend (water/lava/stuck) — stop
            }
            // ★T-0261 (death #54): not one block down here (water-adjacent guard / hard floor) and no melee mob on us yet →
            //   step to the nearest dry, diggable column (≤8b, nothing wet within 2) and dig there — the dug dirt/stone IS the
            //   cap material. Only after this fails do we fall through to pillar / run (kiting is the last resort).
            if (Math.floor(bot.entity.position.y) >= y0) {
                try {
                    const _me = bot.entity.position;
                    const _melee4 = Object.values(bot.entities || {}).some(e => e && e !== bot.entity && e.position && mc.isHostile(e) && !/skeleton|stray|pillager|creeper|witch/i.test(e.name || '') && e.position.distanceTo(_me) < 4);
                    if (!_melee4) {
                        const _hasPick = bot.inventory.items().some(i => /_pickaxe$/.test(i.name || ''));
                        const _spot = pickDryDigSpot((x, y, z) => bot.blockAt(new Vec3(x, y, z)), _me.floored(), { R: 8, hasPick: _hasPick });
                        if (_spot) {
                            _bdLog(`relocate-dry-dig→${_spot.x},${_spot.y},${_spot.z} (T-0261)`);
                            try { await skills.goToPosition(bot, _spot.x + 0.5, _spot.y, _spot.z + 0.5, 0); } catch (e) {}
                            const _y1 = Math.floor(bot.entity.position.y);
                            for (let d = 0; d < 2 && Math.floor(bot.entity.position.y) > _y1 - 2; d++) {
                                const before = Math.floor(bot.entity.position.y);
                                try { await skills.digDown(bot, 1); } catch (e) {}
                                if (Math.floor(bot.entity.position.y) >= before) break;
                            }
                        }
                    }
                } catch (e) {}
            }
            // CAP FIRST (highest priority — this is what actually stops the swarm).
            // ★T-0105 (seal-fail 根因): the old code placed the cap at a FIXED feet+2 after a fixed
            // 2-deep dig. On flat ground 2 deep puts feet+2 at the surface layer — every neighbour
            // is air and below it is our own head, so placeBlock had NOTHING to place against
            // ('no-build-off' = ~85% of ~3.3k historical head-cap attempts) and the 4×60ms retries
            // all hit the same floating cell → "Can't seal here" → death. skills.capOverhead reads
            // the geometry first (planOverheadCap): floating → deepen one (the cap cell sinks into
            // the ground layer, solid sides) or drop a support block beside it; never walks out of
            // the shaft to place (positioning:false); cap material re-resolved each try so the dirt
            // we just dug is used, gravity blocks never (sand cap falls onto our head).
            try { await skills.capOverhead(bot, { maxDeepen: 2, tag: 'bunkerDown' }); } catch (e) {}
            // Now (sealed/safer) dig 2 more down for water-table robustness, re-capping if the
            // descent reopened the head. Skip if we couldn't descend at all (hit water/rock).
            for (let d = 0; d < 2 && Math.floor(bot.entity.position.y) > y0 - 4; d++) {
                const before = Math.floor(bot.entity.position.y);
                try { await skills.digDown(bot, 1); } catch (e) {}
                if (Math.floor(bot.entity.position.y) >= before) break;
            }
            try { await skills.capOverhead(bot, { maxDeepen: 1, tag: 'bunkerDown' }); } catch (e) {}
            let p = bot.entity.position.floored();
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                for (const dy of [0, 1]) {
                    const c = bot.blockAt(p.offset(dx, dy, dz));
                    if (c && OPENISH.includes(c.name)) {
                        const f = fillerOf(); if (!f) break;
                        try { await skills.placeBlock(bot, f, p.x + dx, p.y + dy, p.z + dz, 'bottom', true, { positioning: false }); } catch (e) {}   // never path out of our own shaft to patch it
                    }
                }
            }
            const headOpen = () => { const h = bot.blockAt(bot.entity.position.offset(0, 2, 0)); return !h || OPENISH.includes(h.name); };
            if (headOpen() && !fillerOf()) {
                _bdLog('no-filler roof-niche dig+walk');
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    const pp = bot.entity.position.floored();
                    const roof = bot.blockAt(pp.offset(dx, 2, dz));
                    if (!roof || OPENISH.includes(roof.name)) continue;
                    for (let step = 1; step <= 2; step++) {
                        const q = bot.entity.position.floored();
                        for (const cell of [q.offset(dx, 1, dz), q.offset(dx, 0, dz)]) {
                            const b = bot.blockAt(cell);
                            // ★Pattern3: 反射串行体内裸 dig(裸生凿向天然顶盖)→ 徒手挖石可 7.5s/格 × 多格 =
                            //   长冻 modes 循环。裹 raceInterrupt:死亡/取消 ≤200ms 抢占, 8000ms 封顶(= safeDig
                            //   非硬块上限, 徒手石破 7.5s 仍能完成, 只截真卡死)。
                            if (b && !OPENISH.includes(b.name)) { try { await skills.raceInterrupt(bot, bot.dig(b), { timeoutMs: 8000 }); } catch (e) {} }
                        }
                        try { await skills.goToPosition(bot, q.x + dx, q.y, q.z + dz, 0); } catch (e) {}
                    }
                    break;
                }
            }
            // DID WE ACTUALLY SEAL? A fresh respawn is naked — no pickaxe, so digDown hits
            // stone it CAN'T break ("Don't have right tools to break stone"), and it often has
            // no placeable block either. Then every dig+cap above is a no-op: the bot stands in
            // a half-dug hole and the swarm whittles it to death while it spams "digging in"
            // (exactly the loop we kept seeing). Per the user's rule — "判断形势：打不过就
            // 一直跑或者造避难所" — building the shelter is plan A; if we COULDN'T build it,
            // plan B is to RUN, not stand here and bleed out.
            const headBlocked = () => { const h = bot.blockAt(bot.entity.position.offset(0, 2, 0)); return h && !OPENISH.includes(h.name); };
            // ★WATER-EDGE FALLBACK — build UP when we can't dig DOWN. This is THE fix for the
            // endless "bunkering → can't seal → running" thrash that got the bot killed ~1/min:
            // it's a WATER WORLD and the spawn is a water edge, so digging down just floods and
            // never seals. So pillar UP on our own blocks (2 high) and box ourselves in (cap +
            // 4 walls) = a sealed platform that zombies/skeletons/creepers can't reach. A naked
            // respawn has dirt from digging; works anywhere we have filler.
            if (!headBlocked() && fillerOf()) {
                _bdLog('cap failed → pillar-up fallback');
                for (let up = 0; up < 2 && fillerOf(); up++) {
                    const fb = fillerOf();
                    try { await skills.placeBlockUnderFeet(bot, fb, { retries: 1, settleMs: 160 }); } catch (e) { try { bot.setControlState('jump', false); } catch (e2) {} }
                    await new Promise(r => setTimeout(r, 160));
                }
                const q = bot.entity.position.floored();
                // ★T-0105: walls FIRST, cap LAST. On top of a fresh pillar the cap cell (q+2) has no
                // neighbour at all — capping first was always 'no-build-off'. A head-level wall block
                // gives capOverhead a support to stand a cap block on (planOverheadCap 'support').
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { // wall 4 sides (feet+head)
                    for (const dy of [0, 1]) {
                        const c = bot.blockAt(q.offset(dx, dy, dz));
                        if (c && OPENISH.includes(c.name)) { const f = fillerOf(); if (!f) break; try { await skills.placeBlock(bot, f, q.x + dx, q.y + dy, q.z + dz, 'bottom', true, { positioning: false }); } catch (e) {} }
                    }
                }
                try { await skills.capOverhead(bot, { maxDeepen: 0, tag: 'bunkerDown-pillar' }); } catch (e) {}
            }
            if (!headBlocked()) {
                const nightHold = this.coveredNightHoldStatus(bot);
                if (nightHold.hold) {
                    if (Date.now() - (this._coveredSealFailHoldAt || 0) > 12000) {
                        this._coveredSealFailHoldAt = Date.now();
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [self_preservation] covered seal-fail hold: hp=${Math.round(bot.health)} food=${bot.food} hostiles=${nightHold.hostiles} closest=${Number.isFinite(nightHold.closest) ? nightHold.closest.toFixed(1) : '-'} creeper=${Number.isFinite(nightHold.creeperDist) ? nightHold.creeperDist.toFixed(1) : '-'}\n`);
                        } catch (e) {}
                    }
                    try { bot.clearControlStates(); } catch (e) {}
                    // ★Pattern1 分段可醒 hold: 危险(creeper/挨打/取消/死亡)时 ≤250ms 跳出重评, 不盲停 3s。
                    for (let _t = 0; _t < 3000; _t += 250) {
                        await new Promise(r => setTimeout(r, 250));
                        if (bot.interrupt_code || bot.health <= 0) break;
                        if (this.nearestCreeper(bot, 8)) break;
                        if (Date.now() - (bot.lastDamageTime || 0) < 300) break;
                    }
                    return;
                }
                // seal failed with no mobs in sight → back off 45s (see cooldown at entry)
                // instead of kiting nothing / re-firing every tick.
                if (this.nearbyHostiles(bot).length === 0 && !this.nearestCreeper(bot, 12)) {
                    this.bunkerCooldownUntil = Date.now() + 45000;
                    say(agent, 'Can\'t seal here, no mobs — standing down, skill-layer dig-in owns it.');
                    return;
                }
                // ★WITH-MOB oscillation breaker (the C18 gap): mobs present + seal fails +
                // the kite exits instantly on a concurrent interrupt → re-fire every tick,
                // and EACH refire preempts whatever escape work (ceiling chew / pillar) was
                // running — "does one swing then stops" for 1.5h on a chimney top. If we
                // fail to seal at the SAME spot 3 times running, the environment hasn't
                // changed: cool down 30s so the skill layer gets a contiguous window.
                // self_defense / point-blank reflexes are untouched by this cooldown.
                {
                    const pk = `${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.z)}`;
                    if (this._sealFailPos === pk) this._sealFailN = (this._sealFailN || 0) + 1;
                    else { this._sealFailPos = pk; this._sealFailN = 1; }
                    if (this._sealFailN >= 3) {
                        this._sealFailN = 0;
                        this.bunkerCooldownUntil = Date.now() + 30000;
                        say(agent, 'Can\'t seal here (3x) — standing down 30s, let the escape work run.');
                        return;
                    }
                }
                say(agent, 'Can\'t seal here — running from the swarm.');
                _bdLog('seal failed → run from swarm');
                // Sprint directly AWAY from the hostiles' centroid, re-aiming each hop as they
                // move. Bounded (~12 hops) so it can never become its own loop; breaks the
                // instant we lose contact. Running relocates us — onto diggable dirt or out of
                // the spawn pocket — so the NEXT self_preservation tick may bunker successfully,
                // or the supervised grind resumes once we're clear. Staying ALIVE + moving beats
                // dying in place. Eat while moving to regen.
                //
                // INTERRUPT DISCIPLINE (do NOT reset interrupt_code inside this loop): when the
                // flee fails and the bot DIES mid-run, the executor requests a stop; the OLD code
                // reset interrupt_code every hop, which FOUGHT that stop, so "stop within 10s" was
                // refused and the whole agent process got KILLED ("Code execution refused stop
                // after 10 seconds") → restart → ~15s offline = churn by another name (a self-
                // inflicted death gap). Same class as the death_abort lesson: never battle the
                // stop. So: consume our own mode-activation interrupt ONCE on entry, then bail the
                // instant a NEW interrupt (death / respawn / framework stop) arrives.
                // ★KITE UNTIL DAWN (the human move — user: "真人遇险能一直灵活走位逃跑到天亮").
                // We CAN'T seal here (water edge). The OLD code ran 12 hops then RETURNED, so the
                // dispatch re-ran bunkerDown → tried to seal again → failed → ran again: that
                // pause-to-re-dig = standing still = caught and killed (the whole "bunkering ↔
                // Can't seal ↔ running" thrash). A human doesn't keep re-trying to dig in — they
                // just KEEP MOVING (flexible footwork toward the safest open ground, juking
                // skeletons) until DAWN, when the mobs burn. So: loop the WHOLE night, never
                // returning to re-bunker; exit only at daybreak (or interrupt/death/water).
                // Watchdog discipline: honor interrupt; say() periodically so agent.err stays
                // fresh (the freeze-watchdog's alive signal during this long loop).
                try { bot.interrupt_code = false; } catch (e) {}
                for (let kited = 0; kited < 4000 && !this.isDay(bot); kited++) {
                    if (bot.interrupt_code || bot.health <= 0) break;     // real stop / death — return promptly
                    // Only bail to the swim reflex if we're ACTUALLY DROWNING (low O2). Do NOT
                    // bail on merely standing in a shallow water-edge tile — that made the kite
                    // exit instantly at the water-edge spawn → re-bunker → kite → exit → a new
                    // thrash. safeFleeTarget already steers toward DRY land, so just keep kiting
                    // (wade out toward the dry target) unless we're truly going under.
                    if (bot.oxygenLevel !== undefined && bot.oxygenLevel <= 6) break;
                    const hs = this.nearbyHostiles(bot);
                    const cr = this.nearestCreeper(bot, 12);
                    if (hs.length === 0 && !cr) { // no mob → stop & keep watch (do NOT return = bunker-thrash)
                        try { bot.clearControlStates(); } catch (e) {}
                        // ★Pattern1 分段可醒 watch: 怪一出现 ≤250ms 内重入循环接战, 不盲停 1s。
                        for (let _t = 0; _t < 1000; _t += 250) {
                            await new Promise(r => setTimeout(r, 250));
                            if (bot.interrupt_code || bot.health <= 0) break;
                            if (this.nearestCreeper(bot, 12) || this.nearbyHostiles(bot).length) break;
                        }
                        continue;
                    }
                    // ★Do NOT clearControlStates here. The old per-iteration clear stopped forward/
                    // sprint right before fleeMove's lookAt(await) ran with forward=false — a stutter
                    // every cycle that cut average speed so a plain zombie caught the naked bot (died
                    // to mobs=1). Keep forward+sprint CONTINUOUS (like the creeper reflex that "sustains
                    // fine"); fleeMove just re-aims + manages jump. Strafe keys are cleared inside fleeMove.
                    const safe = this.safeFleeTarget(bot);
                    const skel = Object.values(bot.entities).some(e => e && e.position && /skeleton|stray/i.test(e.name || '') && e.position.distanceTo(bot.entity.position) < 16);
                    if (safe && skel) {
                        for (let s = 0; s < 3; s++) {                      // 蛇皮走位: weave toward safe ground, dodging arrows
                            if (bot.interrupt_code || bot.health <= 0 || this.nearbyHostiles(bot).length === 0) break;
                            try { await bot.lookAt(safe.offset(0.5, 0, 0.5), true); } catch (e) {}
                            try { bot.clearControlStates(); } catch (e) {}
                            bot.setControlState('forward', true);
                            bot.setControlState('sprint', true);
                            bot.setControlState(s % 2 === 0 ? 'left' : 'right', true);
                            bot.setControlState('jump', s % 2 === 0);
                            await new Promise(r => setTimeout(r, 220));
                        }
                        try { bot.clearControlStates(); } catch (e) {}
                    } else if (safe) {
                        // RAW sprint toward the safe spot (NOT goToPosition): pathfinder sets/
                        // checks interrupt_code and is slow to start, which broke the kite after
                        // ~1 iteration every time (Kiting count stayed 0 = never sustained → it
                        // returned → re-bunker thrash). Raw control keeps us continuously moving,
                        // like the creeper reflex (which sustains fine).
                        await this.fleeMove(bot, safe);   // smart: hop steps, steer around trees/walls, no乱跳
                        await new Promise(r => setTimeout(r, 200));   // keep moving — no clear (continuous sprint)
                    } else {
                        // No scanned-safe spot — sprint directly away from the swarm centroid.
                        let cx = 0, cz = 0; for (const e of hs) { cx += e.position.x; cz += e.position.z; } cx /= (hs.length || 1); cz /= (hs.length || 1);
                        const me = bot.entity.position;
                        let dx = me.x - cx, dz = me.z - cz; const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
                        await this.fleeMove(bot, me.offset(dx * 4, 0, dz * 4));   // smart: away from swarm, hop/steer not乱跳
                        await new Promise(r => setTimeout(r, 200));   // keep moving — no clear (continuous sprint)
                    }
                    const food = bot.inventory.items().find(i => /cooked_|_bread|^bread$|^apple$|carrot|potato|^beef$|porkchop|^chicken$|^mutton$|cod|salmon|_stew|baked_|rabbit/.test(i.name));
                    if (food && bot.food < 20) { try { await skills.consume(bot, food.name); } catch (e) {} }
                    if (kited % 8 === 7) { try { say(agent, 'Kiting the swarm till dawn…'); } catch (e) {} } // agent.err heartbeat (watchdog alive-signal)
                }
                try { bot.clearControlStates(); } catch (e) {}
                return;   // dawn / clear / interrupt — exit; the grind resumes by daylight
            }
            // Sealed OK — wait for daylight (bounded ~9 min), eating to regen meanwhile.
            // INTERRUPT DISCIPLINE (★the watchdog killer): action_manager.stop() calls
            // requestInterrupt() every 300ms (setting interrupt_code=true) and force-kills
            // the WHOLE process if our handler doesn't RETURN within 10s. mode handlers are
            // NOT auto-injected with interrupt checks (only LLM code is, via coder.js), so we
            // must honor it ourselves. The OLD loop RESET interrupt_code every 3s → it never
            // returned on a death/stop → "Code execution refused stop after 10s. Killing
            // process." → restart → ~15s offline = churn. Fix: consume our own activation
            // interrupt ONCE, then BREAK the instant a new one arrives (death/stop). Don't
            // reset inside. (If self_pres merely re-activates we just exit the wait and
            // re-evaluate next tick — safe; being killed mid-wait is not.)
            try { bot.interrupt_code = false; } catch (e) {}
            for (let w = 0; w < 110 && !this.isDay(bot); w++) {
                if (bot.interrupt_code || bot.health <= 0) break;   // real stop / death — return promptly, never refuse
                // ★T-0282: the decision layer committed a night descent and the descent gate passes → digging down is the
                //   shelter; hand the body to mineDown instead of holding it against it all night (06:46-06:52 zero descent).
                if (decisionOwnsNightMining(bot, { hostilesNear: this.nearbyHostiles(bot).length })) {
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] sealed night hold → yield to night descent ${(bot._commitment && bot._commitment.kind) || '?'} (w=${w}, T-0282)\n`); } catch (e) {}
                    break;
                }
                const food = bot.inventory.items().find(i => /cooked_|_bread|^bread$|^apple$|carrot|potato|^beef$|porkchop|^chicken$|^mutton$|baked_|_stew/.test(i.name));
                if (food && bot.food < 20) { try { await skills.consume(bot, food.name); } catch (e) {} }
                if (w % 10 === 0) {
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [self_preservation] sealed night hold: w=${w} hp=${Math.round(bot.health)} food=${bot.food}\n`);
                    } catch (e) {}
                }
                await skills.wait(bot, 3000);
            }
        },
        update: async function (agent) {
            const bot = agent.bot;
            if (famineBodyFreeze(agent, 'self_preservation')) return;
            // ★YIELD TO THE MARCH (the 60s act_trace tape: sp's night-bunker dwell held
            // `active` continuously, and the scheduler's active-break meant the MAROONED
            // march NEVER got a turn — right diagnosis, starved reaction. While the
            // mobility machine says we're entrapped, bunkering/fleeing are meaningless
            // (the terrain is the enemy); sp only keeps the body for a CLOSE threat.)
            if (bot._mobility && /MAROONED|ENTOMBED/.test(bot._mobility.state)) {
                const closeThreat = this.nearbyHostiles(bot).some(e => e.position && e.position.distanceTo(bot.entity.position) < 6);
                // ★T-0182 (普查 #1): the yield skipped EVERY branch below — lava/fire, and drowning when the swim yield's own
                //   head-capped check (sealedWaterTrapYield) wouldn't hold. The march/dig-out cannot handle fire or open
                //   water; keep those for us. (Capped-pocket drowning still yields via sealedWaterTrapYield below.)
                let _yield = !closeThreat;
                try {
                    const _fb = bot.blockAt(bot.entity.position.floored()), _hb = bot.blockAt(bot.entity.position.floored().offset(0, 1, 0));
                    _yield = marchYieldAllowed({
                        closeThreat,
                        inLavaOrFire: /lava|fire/.test(((_fb && _fb.name) || '') + ((_hb && _hb.name) || '')) || !!(bot.entity && bot.entity.onFire),
                        headInWater: /water/.test((_hb && _hb.name) || ''), oxygen: bot.oxygenLevel,
                    });
                } catch (e) {}
                if (_yield) return;
            }
            let block = bot.blockAt(bot.entity.position);
            let blockAbove = bot.blockAt(bot.entity.position.offset(0, 1, 0));
            if (!block) block = {name: 'air'}; // hacky fix when blocks are not loaded
            if (!blockAbove) blockAbove = {name: 'air'};
            const WSET = ['water', 'flowing_water'];
            const feetWater = WSET.includes(block.name);
            const headWater = WSET.includes(blockAbove.name);
            // ★get-out 进度阀门跟踪器: 离开水面即清零 (见下方 [B] 分支 _swimCrossing)
            if (!feetWater && !headWater) bot._swimYield = null;
            // ===== MLG WATER-BUCKET CLUTCH (highest-priority reflex) =================
            // Falling toward a fatal drop? If we carry a water bucket, slap water on the
            // block we're about to hit so we land in it and take ZERO fall damage — the
            // classic clutch a human does. This is the payoff of keeping a bucket after a
            // fall death (the adaptive prep). Fires before the water/hostile branches because
            // a long fall kills faster than anything. Re-fires each tick as we approach the
            // floor, so timing self-corrects; we scoop the water back after landing to keep
            // the bucket reusable.
            const _vy = bot.entity.velocity ? bot.entity.velocity.y : 0;
            if (!bot.entity.onGround && _vy < -0.45 && !feetWater && !headWater) {
                let drop = 0, floor = null;
                for (let d = 1; d <= 24; d++) {
                    const b = bot.blockAt(bot.entity.position.offset(0, -d, 0));
                    if (!b) continue;
                    if (WSET.includes(b.name)) { floor = null; break; }   // water below — already safe, no clutch
                    if (b.boundingBox === 'block') { drop = d; floor = b; break; }
                }
                if (floor && drop >= 4) {
                    const wb = bot.inventory.items().find(i => i.name === 'water_bucket');
                    // ★S2b (framework lava_guard, blueprint §E.2): never clutch over lava.
                    // The floor-scan above stops at boundingBox==='block', but LAVA's
                    // boundingBox is 'empty' → it scans THROUGH lava and locks onto the
                    // solid block beneath it, then places water there while the bot drops
                    // into the lava on the way down. canClutchWater reads the first
                    // non-air block by NAME, so it refuses correctly when lava is below.
                    const cw = canClutchWater(bot);
                    if (wb && !cw.ok && /lava/.test(cw.reason || '')) {
                        say(agent, 'No clutch — lava below');
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mlg] clutch vetoed — lava below (S2b lava_guard)\n`); } catch (e) {}
                    } else if (wb) {
                        execute(this, agent, async () => {
                            say(agent, 'MLG water clutch!');
                            try { await bot.equip(wb, 'hand'); } catch (e) {}
                            try { await bot.look(bot.entity.yaw, -Math.PI / 2, true); } catch (e) {} // straight down
                            try { bot.activateItem(); } catch (e) {}                                  // place water below
                            for (let w = 0; w < 8 && !bot.entity.onGround; w++) await new Promise(r => setTimeout(r, 120));
                            // landed — PAUSE a beat before scooping (用户: 队友在看,瞬间收水
                            // 像闪现挂; 顿1.8s让人看清"垫水→落水→收水"的完整机制), then scoop
                            // the water back so we keep the bucket for next time.
                            await new Promise(r => setTimeout(r, 1800));
                            try {
                                const src = await world.getNearestBlockAsync(bot, 'water', 4);
                                if (src) { await bot.lookAt(src.position.offset(0.5, 0.5, 0.5), true); bot.activateItem(); }
                            } catch (e) {}
                        });
                        return;
                    }
                }
            }
            if (feetWater || headWater) {
                // ★封顶水牢让位 mobility ENTOMBED (worker-death 06-28 实锤 drowning@y48 coveredAbove=2):
                //   bot 在封顶水牢(enc+水+头顶实心石), mobility ENTOMBED dig-out 挖穿干侧是唯一有效解,但
                //   self_preservation(优先级>mobility)的 drowning branch 'heading for air'(游上找 air——封顶
                //   水牢头顶是石头,游上撞顶无效)先抢控制互绞~26s(events 03:37:54→03:38:20)才轮到 mobility
                //   ENTOMBED dig → 挖出时间被吃掉 → 淹死. 修: 封顶水牢+正在drowning(氧气≤14=真困,非受控深潜)
                //   时 self_preservation SWIM/drowning 全让位(return),让 mobility ENTOMBED dig 早独占不被抢.
                //   跟 T-0100/T-0101 反射互绞让位同构. 边界: 开放水体头顶water/air(_headCapped=false)不让位、
                //   正常 SWIM 游岸/游上; 深潜氧气足不 drowning,不让位.
                try {
                    if (sealedWaterTrapYield(bot)) return;   // 封顶水牢溺水: 让 mobility ENTOMBED dig 独占 (swim_progress.js)
                } catch (e) {}
                // ★#10 (2026-07-06 实录 deaths #5/#8/#9 三次冰盖水溺死, 全图复发): 溺水且头顶【直接是
                //   ICE】时 — 深水分支(y<55)不触发(近地表 y60), swim 反射+edge_unstick 破冰太慢(氧气耗尽
                //   前没破穿)→淹死。冰破极快, 直接优先破冰盖上浮。ICE 专项(非石牢/开阔水): 只在头位/头顶
                //   确为冰时抢, 且需真溺水(oxy≤14); 深潜氧足或水/石盖不触发, 不动现有深水/开阔/石牢链。
                try {
                    const _iceRe = /(^|_)ice$|packed_ice|blue_ice|frosted_ice/;
                    const _drownIce = bot.oxygenLevel !== undefined && bot.oxygenLevel <= 14;
                    const _hi1 = bot.blockAt(bot.entity.position.offset(0, 1, 0));
                    const _hi2 = bot.blockAt(bot.entity.position.offset(0, 2, 0));
                    const _iceAbove = (_hi1 && _iceRe.test(_hi1.name || '')) || (_hi2 && _iceRe.test(_hi2.name || ''));
                    if (_drownIce && _iceAbove) {
                        say(agent, 'Drowning under ice — breaking through!');
                        execute(this, agent, async () => {
                            for (let i = 0; i < 6 && (bot.oxygenLevel === undefined || bot.oxygenLevel < 16); i++) {
                                if (bot.interrupt_code) break;
                                const c1 = bot.blockAt(bot.entity.position.offset(0, 1, 0));
                                const c2 = bot.blockAt(bot.entity.position.offset(0, 2, 0));
                                const tgt = (c1 && _iceRe.test(c1.name || '')) ? c1 : ((c2 && _iceRe.test(c2.name || '')) ? c2 : null);
                                if (!tgt) break;   // 冰已破穿 → 头顶通了, 跳出去上浮
                                try { await bot.lookAt(tgt.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                                try { if (bot.tool && bot.tool.equipForBlock) await bot.tool.equipForBlock(tgt); } catch (e) {}   // 镐破冰更快 (C314 同款 equip-first)
                                try { bot.setControlState('jump', true); } catch (e) {}
                                try { await bot.dig(tgt); } catch (e) {}
                                await new Promise(r => setTimeout(r, 100));
                            }
                            try { bot.setControlState('jump', true); } catch (e) {}   // 破穿后持续上浮
                            await new Promise(r => setTimeout(r, 300));
                        });
                        return;
                    }
                } catch (e) {}
                // ===== SWIMMING INSTINCT (hardcoded reflex, not a skill) ==========
                // The bot is in water. Three regimes, by situation:
                // ★Trigger EARLY (≤14, not ≤8). y51 deep-water deaths kept recurring (the death-
                // spiral IGNITER: drown underground with gear →裸装重生 → 连死): escaping a flooded
                // aquifer means chewing through rock toward the dug tunnel, which takes seconds. At
                // oxy≤8 there isn't enough air left to finish — by the time the reflex fired the bot
                // was already committed to dying. ≤14 ~doubles the escape window. Only affects y<55
                // deep water (the mining case); surface/river swims use the y≥55 branch, unaffected.
                const drowning = bot.oxygenLevel !== undefined && bot.oxygenLevel <= 14;
                const y0 = Math.floor(bot.entity.position.y);
                // ★用户令 (2026-07-08): goto 期间不因"在水里"就触发 get-out 本能 —— 随寻路走,
                // 只有真【淹掉血】才允许 get-out 抢身自救。("只要不淹死就行;只有淹掉血才触发 get out")
                //   drowningDamage = oxygenLevel≤0: mineflayer 氧气触 0 后每秒扣 HP = "淹掉血"。这是
                //     goto 期间唯一解除"随寻路走"让位、放行 surface get-out 自救的门槛。
                //   gotoActive = 寻路正在驱动身体。旧 `pathing` 直取 isMoving()(=path.length>0),但它
                //     在重规划 / 换 movement 集 / unstick 窗口会瞬断为 false(goToGoal 全程常见),叠加旧
                //     `pathing && !drowning` 让位一旦氧≤14(drowning) 就失效 → surface get-out 在行军途中
                //     抢身把 bot 拽回岸边、打断 goto(用户实观)。改: 记住 pathfinder 最近真正跟路的时刻,
                //     给一个短 grace 窗把这些秒级空档桥接过去(unstick 一轮 ~2-2.5s,5s 足够覆)。真正废弃
                //     的死 goal 不再产生 isMoving → 窗口自然衰减 → get-out 恢复(保留原"set-but-stuck 死
                //     goal 不得永久压制 swim 反射"的约束,不会永远 bob 在死 goal 后面)。
                const drowningDamage = bot.oxygenLevel !== undefined && bot.oxygenLevel <= 0;
                const _pfMoving = !!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving());
                if (_pfMoving) bot._swimPathMovingAt = Date.now();
                const gotoActive = _pfMoving || (!!bot._swimPathMovingAt && (Date.now() - bot._swimPathMovingAt) < 5000);
                // ★安全网 (用户令 2026-07-08 采纳): goto 让位分支 [B] 只按住 jump 骑水面 —— 但若被实心
                // 顶盖罩在水下(y≥55, jump 顶不上去), 一路让位会把氧白白按到 0 才交还 get-out, 比旧码
                // (氧≤14 就交给 [C]) 少 ~10s 逃生窗, 远岸下会淹死(验证 skeptic 实锤的窄角落)。补: 当
                // hold-jump 被【实测证明顶不动】(本拍相对上一拍净上浮 <0.05 格) 且 氧气临界(≤8) 时判
                // jumpFutile, 提前解除让位 → 落到下面 surface get-out([C]) 抢回逃生窗游岸/破顶/找竖井。
                //   为何不误伤正常横渡: 开阔水面 jump 恒有效(持续上浮 → _rising=true; 或已到水面头出水
                //   → 回氧 → 氧根本跌不到 8), 二者任一都令 jumpFutile=false, 故只在"顶盖罩水下将溺"这个
                //   用户已认可的角落生效, 不违背"只有淹掉血才触发 get out"的正常横渡语义。y<55 罩顶归上面
                //   deep 分支 [A](氧≤14 抢身), 本网只补 y≥55 的顶盖水下。
                const _posY = bot.entity.position.y;
                const _rising = _posY > ((bot._swimPrevY === undefined ? _posY : bot._swimPrevY) + 0.05);
                bot._swimPrevY = _posY;
                const _jumpFutile = bot.oxygenLevel !== undefined && bot.oxygenLevel <= 8 && !_rising;
                // ★get-out 进度阀门 (2026-07-08 用户实拍"跌进水里就不出来了 / 防hazard本能没了"): d2175d8 让
                // goto 期间不因在水里就 get-out, 但它把 get-out 压到【氧≤0 才触发】—— 于是头出水面的浅塘里
                // bob 一整趟(氧一直满、jump 一直有效)永远不满足解压条件, [C]"游上岸"整程不触发 = 泡水不出来。
                // 阀门: 只在【真在过水】(净水平位移 ≥2b/4s, 冲刺游泳 ~4-5b/s 轻松达标)时才继续让位随寻路走
                // (保 d2175d8 "过河不被拽出岸" 的本意); 若 <2b 泡了 >4s(在岸边扑腾上不去 / 路径死在水里 = 该
                // 掉进去的水), _swimCrossing 转 false → 跳过 [B] → 落到 [C] 游上岸。锚随前进滑动, 正常横渡永不误触。
                let _swimCrossing = true;
                {
                    const _p = bot.entity.position, _s = bot._swimYield;
                    if (!_s) bot._swimYield = { ax: _p.x, az: _p.z, at: Date.now() };
                    else if (Math.hypot(_p.x - _s.ax, _p.z - _s.az) >= 2) { _s.ax = _p.x; _s.az = _p.z; _s.at = Date.now(); }
                    else if (Date.now() - _s.at >= 4000) _swimCrossing = false;
                }
                // ★2026-07-09 修 (挖黑曜石站水边被反复拽出): 与 goto 让位同策 —— 正在挖/采集 (admin 任务
                //   或 mineflayer 正在 dig 一块) 且没在真淹血时, 不因站在水/岩浆边就 hijack 去"游上岸"。
                //   黑曜石 ~9.4s/块, 每个无打断窗口远短于此, [C] surface get-out 反复抢身 → collectBlocks
                //   全程返回 undefined、一块都挖不完 (实录 2026-07-09)。水面/悬浮时按 jump 保持呼吸，已落底
                //   则松 jump 站稳以免叠加悬空挖掘惩罚；挖矿交给动作本身。氧≤0 真扣血 (drowningDamage)
                //   或深水将溺 (上面 [A] 分支) 照常抢身。
                const underwaterMiningActive = isUnderwaterMiningTask(bot);
                const miningActive = !!bot.targetDigBlock || underwaterMiningActive;
                if (drowning && y0 < 55) {
                    // DEEP & out of air (flooded tunnel / aquifer): no shore to swim to.
                    // The OLD code only towered straight UP toward the distant surface —
                    // fatal at e.g. y-13 (76 blocks of rock to chew through while drowning),
                    // and it spun 11× "escaping up" while a cave spider finished us off. The
                    // air we actually need is the TUNNEL WE JUST DUG IN FROM — usually 2-3
                    // blocks HORIZONTALLY, not 76 up. So: seek the NEAREST reachable air
                    // pocket (biased horizontal, must have a solid floor to stand on) and
                    // path to it (pathfinder digs the short route). Tower-up only as a last
                    // resort when we're fully sealed in water/rock with no air anywhere near.
                    say(agent, 'Drowning — heading for air!');
                    execute(this, agent, async () => {
                        const AIRSET = ['air', 'cave_air', 'void_air'];
                        const isAirN = (b) => b && AIRSET.includes(b.name);
                        const nearestAir = () => {
                            const p = bot.entity.position.floored();
                            let best = null, bd = 1e9; const R = 6;
                            for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) for (let dy = R; dy >= -3; dy--) {
                                const d2 = dx * dx + dy * dy * 1.5 + dz * dz; // bias horizontal (cheaper/safer to reach than digging up)
                                if (d2 < 1 || d2 >= bd) continue;
                                const b = bot.blockAt(p.offset(dx, dy, dz));
                                if (isAirN(b)) {
                                    const below = bot.blockAt(p.offset(dx, dy - 1, dz));
                                    if (below && below.boundingBox === 'block') { best = p.offset(dx, dy, dz); bd = d2; } // standable air = our tunnel
                                }
                            }
                            return best;
                        };
                        for (let i = 0; i < 10 && (bot.oxygenLevel === undefined || bot.oxygenLevel < 16); i++) {
                            if (bot.interrupt_code) break;
                            const air = nearestAir();
                            if (air) {
                                try { await skills.goToPosition(bot, air.x, air.y, air.z, 0); } catch (e) {}
                                const hb = bot.blockAt(bot.entity.position.offset(0, 1, 0));
                                if (isAirN(hb) && bot.entity.onGround) break; // reached the air pocket
                            } else {
                                // ★C313-A (T-0049): in a DEEP water body the surface is >6b up, OUTSIDE
                                // nearestAir's R=6 box → air==null → this branch ran dig+pillar, which is
                                // far too slow IN WATER → she drowned (#116: y50 in open water, surface
                                // ~y63, "heading for air" never reached it). If the column above is open
                                // WATER (not sealed rock), just SWIM STRAIGHT UP — water lets you rise
                                // freely while jump is held; pillaring is only for rock-enclosure.
                                const upB = bot.blockAt(bot.entity.position.offset(0, 2, 0));
                                if (upB && /water/.test(upB.name || '')) {
                                    try { await bot.look(bot.entity.yaw, -1.45, false); } catch (e) {}
                                    bot.setControlState('forward', false);
                                    bot.setControlState('jump', true);
                                    await new Promise(r => setTimeout(r, 400));
                                } else {
                                    // Fully enclosed in ROCK — last resort: dig straight up + pillar.
                                    const head = bot.blockAt(bot.entity.position.offset(0, 2, 0));
                                    if (head && !['air', 'cave_air', 'water', 'flowing_water'].includes(head.name)) {
                                        // ★C314 (T-0056): equip a PICKAXE before the emergency seal-break. Bare-hand/
                                        // sword on stone is ~7.5s/block (see L1178) → a 7-block ceiling = 50s+, longer
                                        // than the drowning window (death 22:38 @y51 coveredAbove=7: said "heading for
                                        // air" but 70s wasn't enough to chew out → drowned). A pickaxe is ~3-4× faster,
                                        // making the rock-seal break feasible in time. Matches the equip-first pattern
                                        // every other dig site uses (1210/1845/1971/2282); only this drowning branch
                                        // omitted it. equipForBlock is a no-op if we hold no pickaxe → never worse.
                                        try { if (bot.tool && bot.tool.equipForBlock) await bot.tool.equipForBlock(head); } catch (e) {}
                                        try { await bot.dig(head); } catch (e) {}
                                    }
                                    try { await skills.pillarUp(bot, Math.floor(bot.entity.position.y) + 2); } catch (e) {}
                                    bot.setControlState('jump', true);
                                    await new Promise(r => setTimeout(r, 300));
                                }
                            }
                        }
                        try { bot.clearControlStates(); } catch (e) {}
                    });
                }
                else if (gotoActive && !miningActive && !drowningDamage && !_jumpFutile && _swimCrossing) {
                    // ★用户令 + 进度阀门 _swimCrossing (见上): 寻路在驱动、没在淹血、hold-jump 能自救、【且确在过水
                    // 前进】 → 绝不 hijack 去 get-out("In water — getting out")。只按住 jump 骑水面(不下沉、头出水面持续回氧),
                    // 方向/路径全交给 pathfinder。氧气真见底扣血(drowningDamage)、或 hold-jump 被实测顶
                    // 不动且氧临界(_jumpFutile, 见上安全网)时本分支才失效,落到下面 surface get-out 接管
                    // —— 即"只有淹掉血才触发 get out"的正常语义 + 顶盖将溺的窄角落保命。这覆盖旧 `pathing
                    // && !drowning`(crossing a river toward a goal 不 hijack),并把触发门从"氧≤14"放宽到
                    // "真扣血",同时用 gotoActive 的 grace 窗消除 isMoving() 闪断导致的误抢身。
                    // 注: 上面的 deep 溺水自救分支(drowning && y0<55,"heading for air")不受影响、照常在
                    // 氧≤14 抢身 —— 那是深水将溺的保命反射(y<55),关它会违背"只要不淹死就行"。
                    bot.setControlState('jump', true);
                }
                else if (miningActive && !drowningDamage && !combatHasPriority(bot)) {
                    // 水下矿务有自己的氧气控制器。赶往下一矿格时仍可像 goto 一样浮水移动；真正开始
                    // 挖掘/沉底时不再被本能反复按 jump（否则悬空惩罚与水下惩罚叠成 25×）。氧气阈值
                    // 到达后，执行器暂停同一个 goal，置 _underwaterMiningBreathing 并在呼吸孔换满气。
                    if (shouldSuppressSwimJumpForUnderwaterDig(bot)) bot.setControlState('jump', false);
                    else if (bot._underwaterMiningBreathing) bot.setControlState('jump', true);
                    else if (gotoActive && !_jumpFutile && _swimCrossing) bot.setControlState('jump', true);
                    else bot.setControlState('jump', true);
                }
                else if (y0 >= 55 && !combatHasPriority(bot)) {
                    // ★C332 (T-0063): when a killable non-creeper mob is point-blank and we can win,
                    // DON'T hijack to swim-to-shore — that higher-priority preempt is what shredded
                    // 'Fighting zombie!' with 'In water — getting out' and lost the fight. Let
                    // self_defense (lower priority, runs once we yield) stand in the shallows and kill
                    // it; the swim reflex re-engages the moment the mob is dead (combatHasPriority→false).
                    // SURFACE / OPEN WATER (lake, river, shallow pool) or idle-bobbing.
                    // This is the instinct the bot lacked: it used to float in place at a
                    // lake surface (blockAbove=air, so the old check never even fired) until
                    // night + mobs killed it. Now: SWIM to the nearest dry land and climb
                    // out, holding jump the whole way so we never sink or drown. Gated to
                    // y>=55 (near surface, where a shore is actually reachable) so it can't
                    // hijack a CONTROLLED DEEP DIVE — underground, mineDiamonds seals/dodges
                    // aquifers itself; yanking the bot "to shore" from y40 (no shore exists)
                    // would just tower it back up and undo the descent.
                    say(agent, 'In water — getting out.');
                    execute(this, agent, async () => {
                        // ★trace (the #264-family hang has never been pinned down: the
                        // execute wedges somewhere in here while the bot floats. Cheap
                        // breadcrumbs to progress.txt so the NEXT float tells us WHERE.)
                        const _tr = (s) => { try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [swim] ${s}\n`); } catch (e) {} };
                        // ★T-0277: say WHY the [B] "follow the pathfinder across the water" yield didn't hold (06:37-06:38 quickMeal
                        //   scout dragged ashore 6× in a row on a day lake crossing; the old trace couldn't tell which gate failed).
                        _tr(`enter y=${Math.floor(bot.entity.position.y)} why: goto=${gotoActive} pfMoving=${_pfMoving} pfAgo=${bot._swimPathMovingAt ? Date.now() - bot._swimPathMovingAt : -1}ms mining=${miningActive} drownDmg=${drowningDamage} futile=${_jumpFutile} crossing=${_swimCrossing} oxy=${bot.oxygenLevel} skill=${bot._currentSkill || '-'} goal=${!!(bot.pathfinder && bot.pathfinder.goal)}`);
                        const isWater = (b) => b && WSET.includes(b.name);
                        const AIRY = ['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'fern'];
                        const isAir = (b) => b && AIRY.includes(b.name);
                        const FILL = ['dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'stone', 'tuff', 'terracotta', 'sandstone', 'red_sandstone', 'netherrack', 'deepslate', 'gravel', 'sand', 'red_sand'];   // ★C280 +terracotta/sandstone/red_sand (badlands); gravity blocks last
                        const filler = () => { const c = world.getInventoryCounts(bot); return FILL.find(n => (c[n] || 0) > 0) || Object.keys(c).find(n => /_log$/.test(n) && c[n] > 0); };
                        const inWaterNow = () => isWater(bot.blockAt(bot.entity.position)) || isWater(bot.blockAt(bot.entity.position.offset(0, 1, 0)));
                        const findShore = () => {
                            const p = bot.entity.position.floored();
                            let best = null, bd = 1e9; const R = 20;
                            for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
                                const d2 = dx * dx + dz * dz; if (d2 < 2 || d2 >= bd) continue;
                                for (let dy = 3; dy >= -5; dy--) {
                                    const g = bot.blockAt(p.offset(dx, dy, dz));
                                    if (!g) continue;
                                    if (g.boundingBox === 'block' && !WSET.includes(g.name)) {
                                        const a1 = bot.blockAt(p.offset(dx, dy + 1, dz)), a2 = bot.blockAt(p.offset(dx, dy + 2, dz));
                                        if (isAir(a1) && isAir(a2)) { best = p.offset(dx, dy + 1, dz); bd = d2; }
                                        break;
                                    }
                                }
                            }
                            return best;
                        };
                        // ★FIX: the old code swam toward findShore's target forever — when the bank
                        // was unreachable (across deep water / behind a wall) it bobbed in place 80
                        // iters, re-fired, and NEVER got out ("swimming to shore" spam, water-locked).
                        // It only pillared when NO shore was found. Now: if we're NOT getting closer
                        // to the shore (stuck) OR there's no shore, and we carry blocks (we hoard
                        // dirt), PILLAR UP out of the water — the 100%-reliable escape. We have 40
                        // dirt; build a tower under our feet until we're standing dry. Swim only
                        // when we're actually making progress toward a reachable bank.
                        try { bot.interrupt_code = false; } catch (e) {}
                        let lastDist = 1e9, stall = 0, exploreTicks = 0, exploreYaw = bot.entity.yaw;
                        // ★C345-B (drowning 2026-07-02 12:46 postmortem): interrupt_code is ONE global
                        // flag — action_manager.stop() pulses it every 300ms until "the action" returns,
                        // and pulses aimed at a concurrently-running supervised skill murdered this
                        // rescue seven times in its last 9 seconds ([swim] enter/exit@2 interrupt=true
                        // ×7 → drowned). While OXYGEN IS CRITICAL this loop is the bot's life support:
                        // consume stray interrupts for up to 8s (well under the 10s force-kill budget),
                        // then honor them. Death and live supervisor-cancels always break immediately.
                        const _swimT0 = Date.now();
                        let boatTried = false;   // ★C350: 每次 execute 至多一次上船尝试 (闭包局部, 无模块态)
                        for (let i = 0; i < 80; i++) {
                            if (bot.interrupt_code || bot.health <= 0) {
                                const _oxyCrit = bot.oxygenLevel !== undefined && bot.oxygenLevel <= 8;
                                const _cancelWin = !!(bot._supervisorCancelAt && Date.now() - bot._supervisorCancelAt < 30000);
                                if (bot.health > 0 && _oxyCrit && !_cancelWin && Date.now() - _swimT0 < 8000) {
                                    _tr(`i=${i} consuming interrupt — oxygen critical (${bot.oxygenLevel}), rescue holds ${Math.round((8000 - (Date.now() - _swimT0)) / 1000)}s more`);
                                    try { bot.interrupt_code = false; } catch (e) {}
                                } else {
                                    _tr(`exit@${i} interrupt=${!!bot.interrupt_code}`);
                                    break;
                                }
                            }
                            if (!inWaterNow() && bot.entity.onGround) { _tr(`exit@${i} OUT ok`); break; }
                            if (i % 10 === 0) _tr(`i=${i} pos=${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)} stall=${stall}`);
                            const target = findShore();
                            let stuck = false;
                            if (target) {
                                const pp = bot.entity.position;
                                const d = Math.hypot((target.x + 0.5) - pp.x, (target.z + 0.5) - pp.z);
                                if (d >= lastDist - 0.15) stall++; else stall = 0; // not getting closer
                                lastDist = d;
                                if (stall >= 3) stuck = true;
                            }
                            // ★C350 BOAT (渡水根治 2026-07-03): 开阔深水 + 包里有船 → 不游 — 放船+
                            // mount+客户端权威 vehicle_move 直驶目标 (skills.boatEscape, 与 boatCross.js
                            // 共用; 反射内不能 customSkill 所以做成 skills 导出)。今日血账: 2 溺亡 +
                            // 3 水中被射/被啃 + 2 次 40min 水域 PIN — 深水里 swim/pillar 全乏力。
                            // 门: 未淹没 (氧气≥12; 更低的 vital 地板 boatEscape 内部先浮再船) + 脚下
                            // 2 格无实体块 (_deepBelow 同款, 浅滩岸边不烧船) + (无岸 / 岸远 >8b / 已
                            // stuck)。boatTried 保证每次 execute 至多一试, 失败原游泳链兜底, 不轮转。
                            if (!boatTried && (!target || stuck || lastDist > 8)) {
                                const _bOxyOK = bot.oxygenLevel === undefined || bot.oxygenLevel >= 12;
                                const _bDeep = _bOxyOK && (() => {
                                    try {
                                        for (let dyB = 1; dyB <= 2; dyB++) {
                                            const bB = bot.blockAt(bot.entity.position.offset(0, -dyB, 0));
                                            if (bB && bB.boundingBox === 'block') return false;
                                        }
                                        return true;
                                    } catch (e) { return false; }
                                })();
                                const _bItem = _bDeep && bot.inventory.items().find(it => /(_boat|_raft)$/.test(it.name || ''));
                                if (_bItem) {
                                    boatTried = true;
                                    // 瞄准: 岸目标 > 陆地地标 (C348 同款过滤) > 当前航向 64b 外
                                    let bAim = target ? { x: target.x + 0.5, z: target.z + 0.5 } : null;
                                    if (!bAim) {
                                        try {
                                            const pB = bot.entity.position;
                                            let bestB = null, bdB = Infinity;
                                            for (const kB in (bot._landmarks || {})) {
                                                const nB = bot._landmarks[kB];
                                                if (!nB || !/^(wood|village|bed|chest)$/.test(nB.kind || '')) continue;
                                                const dB = Math.hypot(nB.x - pB.x, nB.z - pB.z);
                                                if (dB >= 4 && dB < bdB) { bdB = dB; bestB = nB; }
                                            }
                                            if (bestB) bAim = { x: bestB.x, z: bestB.z };
                                        } catch (e) {}
                                    }
                                    if (!bAim) bAim = { x: bot.entity.position.x - Math.sin(exploreYaw) * 64, z: bot.entity.position.z - Math.cos(exploreYaw) * 64 };
                                    _tr(`BOAT gate: deep water + ${_bItem.name} → boatEscape → ${Math.round(bAim.x)},${Math.round(bAim.z)}`);
                                    try { bot.clearControlStates(); } catch (e) {}
                                    let bRes = false;
                                    try { bRes = await skills.boatEscape(bot, bAim.x, bAim.z, { tag: 'swim-reflex' }); } catch (eB) { _tr(`BOAT err ${eB.message}`); }
                                    _tr(`BOAT result ${bRes ? 'crossed=' + bRes.crossed : 'false'} → resume swim loop`);
                                    stall = 0; lastDist = 1e9;
                                    continue;
                                }
                            }
                            const f = filler();
                            // ★C318-A (T-0049, deaths #121/#122/#125): the stall>=3 pillar gate is
                            // DEFEATED by bobbing at a water EDGE — she oscillates y61↔63 trying to
                            // jump-climb onto the bank, `d` to shore wobbles so stall keeps resetting
                            // <3, pillar never fires, and she wedges (jump-fail) at the edge for 5min
                            // until a skeleton/drowning kills her (live -98,46: [swim] i=0..70 + edge_
                            // unstick wedged jump-fail, never OUT). FORCE the 100%-reliable pillar-up
                            // after ~6s still-in-water regardless of stall/target — swimming-to-shore
                            // has demonstrably failed by then, and pillaring up always clears the edge.
                            if ((!target || stuck || i >= 30) && f) {
                                // PILLAR UP — jump + place a block under our feet, rise out of water.
                                // ★C345 (drowning death 2026-07-02 12:46, x72 z27: y61→53 steady sink):
                                // in OPEN DEEP water placeBlockUnderFeet has nothing to anchor to and
                                // fails EVERY iteration — and the old catch turned jump OFF, which shut
                                // off buoyancy: the "100%-reliable pillar" became a 100%-reliable ANCHOR
                                // (1 block sunk per ~2 iters until drowned at the lake bed). Pillaring is
                                // only for standable/shallow spots; over a deep column, hold jump and
                                // look UP — water floats a jump-held bot to the surface for free.
                                const _deepBelow = (() => {
                                    try {
                                        for (let dyD = 1; dyD <= 2; dyD++) {
                                            const bD = bot.blockAt(bot.entity.position.offset(0, -dyD, 0));
                                            if (bD && bD.boundingBox === 'block') return false;
                                        }
                                        return true;
                                    } catch (e) { return false; }
                                })();
                                if (_deepBelow) {
                                    // ★C348b (16:00 live orbit: 14min pinned at -49,324 while 'Reflex
                                    // wedged' kicks fired): C345's look-up float is only right while
                                    // SUBMERGED. At the surface over deep water it parks the bot in a
                                    // stable bobbing orbit — the i>=30 forced-pillar branch swallows
                                    // every iteration so the C348 landmark-aiming explore never runs.
                                    // Surface + air fine ⇒ SWIM: at the shore target if any, else at
                                    // the nearest persistent land landmark.
                                    const _submerged = bot.oxygenLevel !== undefined && bot.oxygenLevel < 15;
                                    let aimP = _submerged ? null : target;
                                    if (!_submerged && !aimP) {
                                        try {
                                            const pA = bot.entity.position;
                                            let bestA = null, bdA = Infinity;
                                            for (const kA in (bot._landmarks || {})) {
                                                const nA = bot._landmarks[kA];
                                                if (!nA || !/^(wood|village|bed|chest)$/.test(nA.kind || '')) continue;
                                                const dA = Math.hypot(nA.x - pA.x, nA.z - pA.z);
                                                if (dA >= 4 && dA < bdA) { bdA = dA; bestA = nA; }
                                            }
                                            if (bestA) aimP = pA.floored().offset(bestA.x - pA.x, 0, bestA.z - pA.z);
                                        } catch (e) {}
                                    }
                                    if (aimP) {
                                        try { await bot.lookAt(aimP.offset(0.5, 0, 0.5), true); } catch (e) {}
                                        bot.setControlState('forward', true);
                                        bot.setControlState('sprint', true);
                                        bot.setControlState('jump', true);
                                        await new Promise(r => setTimeout(r, 300));
                                    } else {
                                        try { await bot.look(bot.entity.yaw, -1.45, false); } catch (e) {}
                                        bot.setControlState('forward', false);
                                        bot.setControlState('jump', true);   // buoyancy ON — surface first
                                        await new Promise(r => setTimeout(r, 300));
                                    }
                                } else {
                                    // ★T-0165: shallow water — feet can't rise to y+0.92 at the surface, so the under-feet
                                    //   pillar fails forever (live 20:42-20:46). Step out onto a block dropped next to us first.
                                    try {
                                        if (await skills.climbOutViaWaterStep(bot, f, target)) {
                                            _tr(`i=${i} water step → out`);
                                            continue;
                                        }
                                    } catch (e) {}
                                    bot.setControlState('forward', false);
                                    try { await skills.placeBlockUnderFeet(bot, f, { retries: 1, settleMs: 160 }); } catch (e) { try { bot.setControlState('jump', true); } catch (e2) {} }
                                    await new Promise(r => setTimeout(r, 160));
                                }
                                stall = 0; lastDist = 1e9;
                            } else if (target && !stuck) {
                                try { await bot.lookAt(target.offset(0.5, 0, 0.5), true); } catch (e) {}
                                bot.setControlState('forward', true);
                                bot.setControlState('sprint', true);
                                bot.setControlState('jump', true);             // ride the surface
                                await new Promise(r => setTimeout(r, 220));
                            } else {
                                // ★C346 (T-0091): VERTICAL-EXIT topology. When the ONLY opening is
                                // one air cell straight overhead and all four horizontal neighbors
                                // are water, no shore exists to swim to and (empty pack) we can't
                                // pillar — the old explore below would swim+rotate horizontally
                                // FOREVER, bobbing y60↔62.7, never climbing the hole (live 2026-06-
                                // 24 @51,62,2: "In water — getting out" ×∞, 15min+ pin, 2 kicks
                                // couldn't break it). Detect the hole and climb it: look straight up
                                // + hold jump so buoyancy lifts the body into the single-cell air
                                // exit. (mobility's SWIM_STUCK escalation backstops this after 12s;
                                // here the instinct self-rescues immediately when the hole exists.)
                                const m2 = bot.entity.position.floored();
                                const aboveB = bot.blockAt(m2.offset(0, 2, 0));
                                const ringB = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => bot.blockAt(m2.offset(dx, 1, dz)));
                                const verticalExit = isAir(aboveB) && ringB.every(b => isWater(b) || !b);
                                if (verticalExit) {
                                    bot.setControlState('forward', true);   // seat the body under the hole
                                    bot.setControlState('sprint', false);
                                    try { await bot.look(bot.entity.yaw, -1.45, true); } catch (e) {}
                                    bot.setControlState('jump', true);
                                    await new Promise(r => setTimeout(r, 320));
                                    bot.setControlState('forward', false);
                                    stall = 0; lastDist = 1e9;
                                } else {
                                    // ★FIX(water-lock + EMPTY inventory): no shore within R, OR stuck
                                    // against an obstacle, AND no block to pillar with. The old code
                                    // just bobbed in place ("stay afloat") → naked water-edge respawn
                                    // never escaped, collected 0 wood, deadlocked forever. A water body
                                    // is FINITE: COMMIT to a heading and swim hard (forward+sprint+jump
                                    // to ride the surface); whenever we stall, rotate the heading ~72°
                                    // to work around walls / out of a cove. This escapes any water-lock
                                    // with ZERO blocks — the instinct must not depend on carried filler.
                                    exploreTicks++;
                                    // ★C348 (checkpoint #17 live: bot floated ALL NIGHT in a cold ocean
                                    // 50b from a KNOWN wood landmark + a new village): the blind heading
                                    // swims great circles while the map already knows where land is.
                                    // Aim at the nearest persistent landmark (wood/village/bed/chest —
                                    // they only exist on land); re-aim every 12 ticks, blind 72° rotation
                                    // stays as the stall/no-landmark behavior so coves still get escaped.
                                    if (exploreTicks === 1 || exploreTicks % 12 === 0) {
                                        let aimed = false;
                                        try {
                                            const p9 = bot.entity.position;
                                            let best9 = null, bd9 = Infinity;
                                            for (const k9 in (bot._landmarks || {})) {
                                                const n9 = bot._landmarks[k9];
                                                if (!n9 || !/^(wood|village|bed|chest)$/.test(n9.kind || '')) continue;
                                                const d9 = Math.hypot(n9.x - p9.x, n9.z - p9.z);
                                                if (d9 >= 4 && d9 < bd9) { bd9 = d9; best9 = n9; }
                                            }
                                            if (best9) {
                                                await bot.lookAt(p9.offset(best9.x - p9.x, 0, best9.z - p9.z), true);
                                                exploreYaw = bot.entity.yaw; aimed = true;
                                                stall = 0; lastDist = 1e9;
                                                if (exploreTicks === 1) _tr(`explore aiming at ${best9.kind} landmark ${Math.round(best9.x)},${Math.round(best9.z)} (${Math.round(bd9)}b)`);
                                            }
                                        } catch (e) {}
                                        if (!aimed && exploreTicks % 6 === 0) { exploreYaw += Math.PI / 2.5; stall = 0; lastDist = 1e9; }
                                    } else if (exploreTicks % 6 === 0) { exploreYaw += Math.PI / 2.5; stall = 0; lastDist = 1e9; }
                                    try { await bot.look(exploreYaw, -0.05, true); } catch (e) {}
                                    bot.setControlState('forward', true);
                                    bot.setControlState('sprint', true);
                                    bot.setControlState('jump', true);             // ride the surface, don't sink
                                    await new Promise(r => setTimeout(r, 220));
                                }
                            }
                        }
                        try { bot.clearControlStates(); } catch (e) {}
                    });
                }
                else {
                    // DEEP (y<55), in water, oxygen still OK, no active path: a controlled
                    // dive is in progress (mineDiamonds handling the aquifer) or we're in a
                    // cave pool. Don't hijack — just hold jump so we don't passively sink and
                    // start drowning; if oxygen does run out the drowning branch above fires.
                    bot.setControlState('jump', true);
                }
            }
            else if (this.fall_blocks.some(name => blockAbove.name.includes(name))
                || (blockAbove.boundingBox === 'block' && blockAbove.name !== 'lava')
                || (block.boundingBox === 'block' && block.name !== 'lava'
                    && !/_bed$|chest$|anvil|enchant|_slab$|_stairs$|farmland|dirt_path|carpet$/.test(block.name || '')
                    && (!Array.isArray(block.shapes) || block.shapes.some(s => s && s[4] >= 0.99)))) {
                // (third clause: FEET wedged in a solid block — doesn't suffocate but
                // freezes all movement; seen entombed in a cliff alcove, pathfinder
                // half-dug nook + interrupt storm. Dig free exactly like a head wedge.
                // ★C361 (checkpoint #27 拆床验尸, 4案同源): beds/chests/slabs report
                // boundingBox='block' but are PARTIAL cubes (bed maxY=0.5625) — standing
                // ON one put the feet 'inside' it and this clause DUG THE RESPAWN BED out
                // from under the bot's own feet (once 2.7s after respawning on it). Partial
                // cubes neither suffocate nor movement-lock; keep-list + full-cube guard.)
                execute(this, agent, async () => {
                    // ANY solid block in the bot's HEAD space = suffocation in progress.
                    // Originally this branch only matched sand/gravel (falling columns) —
                    // death #262 (blackbox): head wedged into plain stone during a
                    // dig-to-surface stair climb, self_preservation was ACTIVE but this
                    // branch didn't match, and the bot stood still holding a stone pickaxe
                    // while 2dmg/1.2s ground 7hp to 0 in 3.6s. Generalized: head block is
                    // solid → equip the right tool FIRST (bare-hand stone is 7.5s/block,
                    // far slower than suffocation kills; with the pick it's 0.6s) → dig the
                    // head space clear, eating a falling column if one feeds it. Then a
                    // best-effort step aside (swallow PathfindingFailed so it never
                    // thrashes).
                    // ★STEP-OUT FIRST (death #271: wedged into own placed cobble, bare-hand
                    // dig is 7.5s/block but suffocation kills in ~6s at hp10 — digging
                    // CANNOT win without a pick. Walking out of the cell stops the damage
                    // in ~0.5s. Try a quick sidestep toward any open neighbor BEFORE
                    // committing to the dig.)
                    {
                        const m0 = bot.entity.position.floored();
                        for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                            const a1 = bot.blockAt(m0.offset(sx, 0, sz)), a2 = bot.blockAt(m0.offset(sx, 1, sz));
                            const ok = (b) => !b || b.boundingBox !== 'block';
                            if (!ok(a1) || !ok(a2)) continue;
                            const fl = bot.blockAt(m0.offset(sx, -1, sz));
                            if (!fl || fl.boundingBox !== 'block') continue;
                            try { await bot.lookAt(m0.offset(sx + 0.5, 1.6, sz + 0.5), true); } catch (e) {}
                            bot.setControlState('forward', true); bot.setControlState('sprint', true);
                            await new Promise(r => setTimeout(r, 700));
                            try { bot.clearControlStates(); } catch (e) {}
                            break;
                        }
                    }
                    for (let i = 0; i < 8; i++) {
                        // head first (suffocation damage), then feet (movement lock)
                        // ★C361: same partial-cube/keep guard as the trigger clause — the dig
                        // target selector used to re-pick the bed even if the trigger was fixed.
                        const _digOk = (b) => b && b.boundingBox === 'block'
                            && !/_bed$|chest$|anvil|enchant|_slab$|_stairs$|farmland|dirt_path|carpet$/.test(b.name || '')
                            && (!Array.isArray(b.shapes) || b.shapes.some(s => s && s[4] >= 0.99));
                        const head = bot.blockAt(bot.entity.position.offset(0, 1, 0));
                        const feet = bot.blockAt(bot.entity.position);
                        const tgt = _digOk(head) ? head : _digOk(feet) ? feet : null;
                        if (!tgt) break;
                        try { await bot.tool.equipForBlock(tgt); } catch (e) {}
                        try { await bot.dig(tgt); } catch (e) { break; }
                        await new Promise(r => setTimeout(r, 200)); // let the next block fall in
                    }
                    try { await skills.moveAway(bot, 1); } catch (e) {}
                });
            }
            else if (block.name === 'lava' || block.name === 'fire' ||
                blockAbove.name === 'lava' || blockAbove.name === 'fire') {
                say(agent, 'I\'m on fire!');
                // if you have a water bucket, use it
                let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                if (waterBucket) {
                    execute(this, agent, async () => {
                        let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                        if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                    });
                }
                else {
                    execute(this, agent, async () => {
                        let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                        if (waterBucket) {
                            let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                            if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                            return;
                        }
                        let nearestWater = await world.getNearestBlockAsync(bot, 'water', 64);   // ★B定点20→64+async(0714)
                        if (nearestWater) {
                            const pos = nearestWater.position;
                            let success = await skills.goToPosition(bot, pos.x, pos.y, pos.z, 0.2);
                            if (success) say(agent, 'Found some water, ahhhh that\'s better!');
                            return;
                        }
                        await skills.moveAway(bot, 5);
                    });
                }
            }
            // ★T-0101/T-0083 FROZEN-ALIVE 互锁破除 — 反射层让位 gate。放在所有真·物理急症
            //   (MLG水桶/淹水/坠落/suffocation/lava/fire,均在此之上的 if/else-if 分支)之后,
            //   但在所有"避险但非急症"的 hold/backoff/flee(covered night hold / creeper hunger-hold /
            //   flee,均在此之下)之前。当饥饿僵局(food<=2 + 无现实急症)且决策层已派觅食
            //   skill(feedUp/villageHarvest/forageExplore)在跑时,self_preservation 反射 NOT 抢身体——
            //   不 execute hold,直接 return,把身体让给觅食 skill 走向 village/食物源。这破除 worker-food
            //   实锤的"打破日志疯刷但 bot 从不真走"(反射每拍 hold 抵消觅食移动)。LETHAL 急症仍由
            //   famineForageActive 内部排除(creeper<4.5/挨打/swarm)→ 那些情形不让位,继续守 hold。
            else if (famineForageActive(bot)) {
                if (Date.now() - (this._famineForageYieldAt || 0) > 10000) {
                    this._famineForageYieldAt = Date.now();
                    try {
                        const p = bot.entity.position.floored();
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [self_preservation] ★famine-forage yield: food=${bot.food} hp=${Math.round(bot.health)} pos=${p.x},${p.y},${p.z} skill=${bot._currentSkill || '-'} — 让位给觅食 skill(无 LETHAL 急症),不抢身体\n`);
                    } catch (e) {}
                }
                return;   // 不 execute hold,把身体让给正在跑的觅食 skill
            }
            else if (this.coveredNightHoldStatus(bot).hold) {
                const hold0 = this.coveredNightHoldStatus(bot);
                if (Date.now() - (this._coveredNightHoldSayAt || 0) > 15000) {
                    this._coveredNightHoldSayAt = Date.now();
                    // ★T-0067: hold now requires sealedNightBox (real roof + 4 walls), so this is a
                    // GENUINE sealed box — the old "Covered ... staying sealed" fired on a loose roof
                    // with open sides and the bot stood still while a zombie walked in (06-25 死亡).
                    say(agent, `Real-sealed night hold (${hold0.hostiles} mob, nearest ${Number.isFinite(hold0.closest) ? hold0.closest.toFixed(1) : '-'}m) — staying boxed in.`);
                }
                execute(this, agent, async () => {
                    try { bot.clearControlStates(); } catch (e) {}
                    try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [self_preservation] covered night hold: hp=${Math.round(bot.health)} food=${bot.food} hostiles=${hold0.hostiles} closest=${Number.isFinite(hold0.closest) ? hold0.closest.toFixed(1) : '-'} creeper=${Number.isFinite(hold0.creeperDist) ? hold0.creeperDist.toFixed(1) : '-'}\n`);
                    } catch (e) {}
                    await skills.wait(bot, 3000);
                });
            }
            else if (this.creeperBackoffTarget(bot) && (() => {
                // ★T-0218 (death #19): a creeper 8b away is not urgent (it detonates at ~3b); a zombie at 1.7b IS the damage
                //   source. Don't preempt an armed melee fight unless the creeper is ≤5b or fusing (creeperBackoffPreempts).
                try {
                    const _me = bot.entity.position;
                    const _c = this.creeperBackoffTarget(bot) || this.nearestCreeper(bot);
                    const _cd = _c && _c.position ? _c.position.distanceTo(_me) : Infinity;
                    const _md = _c && _c.metadata ? _c.metadata : [];
                    const _fusing = Number(_md[16]) === 1 || _md[18] === true;
                    let _meleeD = Infinity;
                    for (const e of Object.values(bot.entities || {})) {
                        if (!e || e === bot.entity || !e.position || !mc.isHostile(e) || /creeper|skeleton|stray|pillager|witch/i.test(e.name || '')) continue;
                        if (Math.abs(e.position.y - _me.y) > 2) continue;
                        _meleeD = Math.min(_meleeD, e.position.distanceTo(_me));
                    }
                    const _armed = bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name || '') && !/pickaxe/.test(i.name || ''));
                    const _pre = creeperBackoffPreempts({ creeperDist: _cd, creeperFusing: _fusing, meleeNearDist: _meleeD, hasWeapon: _armed });
                    if (!_pre && Date.now() - (this._creeperYieldLogAt || 0) > 5000) {
                        this._creeperYieldLogAt = Date.now();
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] creeper ${_cd.toFixed(1)}m not fusing — melee mob ${_meleeD.toFixed(1)}m is the threat, leaving the fight to self_defense (T-0218)\n`); } catch (e) {}
                    }
                    return _pre;
                } catch (e) { return true; }
            })()) {
                // ===== CREEPER REFLEX (highest-priority hostile response) =============
                // A creeper is the ONE mob you must never bunker or melee beside: stopping
                // to dig a shelter (or trading blows) lets it close to ~3 blocks, fuse, and
                // detonate — which is exactly how we kept dying ("blown up by Creeper"). The
                // night-shelter / flee branches below would do precisely the wrong thing, so
                // this preempts them. The ONLY correct reflex is to put DISTANCE between us:
                // sprint directly away from the creeper until it's >9 blocks (fuse resets and
                // it stops tracking). No digging, no fighting — just back off. Watchdog
                // discipline: honor a real interrupt/death so we never refuse stop (churn).
                const cr0 = this.creeperBackoffTarget(bot) || this.nearestCreeper(bot);
                const cr0Dist = cr0 && cr0.position ? cr0.position.distanceTo(bot.entity.position) : Infinity;
                const hasNormalFood = bot.inventory.items().some(i => i && i.name && NORMAL_FOOD_RE.test(i.name));
                const coveredOrEnclosed = (bot._mobility && bot._mobility.enclosed) || this.hasOverheadCover(bot, 2, 6);
                const hungryNoFoodCovered = bot.food <= 8 && !hasNormalFood && coveredOrEnclosed;
                if (hungryNoFoodCovered && cr0Dist > 5.5) {
                    // ★停滞打破 (worker-death 06-26 实锤: bot 在此 hold 冻 150min @91,159 food=0 hp7,
                    //   苦力怕 6.2格静止不动). "no-calorie-burning hold" 假设威胁会过去/食物会来,但 food=0
                    //   永不回血 + 静止远苦力怕(>5.5格)不走 = 永久停滞(进度归零本身即罪). 修: 白天连续
                    //   hold >90s = 死锁非避险,打破 → fall-through 到下方 backoff(sprint away 远离苦力怕,
                    //   food 已0烧不掉更多/hp 饥饿在 normal 不致死),离开后 creeperBackoffTarget→null,
                    //   kernelDriver 接管派 feedUp 求食. 夜间(!isDay)仍 hold 等天亮(夜出送死),天亮再打破——
                    //   昼夜不对称: 夜避险 vs 昼必须 productive 求食.
                    if (this.isDay(bot)) {
                        if (!this._creeperHungerHoldSince) this._creeperHungerHoldSince = Date.now();
                    } else { this._creeperHungerHoldSince = 0; }   // 夜间重置,只累计白天连续 hold
                    const _hungerHoldStuck = this._creeperHungerHoldSince && (Date.now() - this._creeperHungerHoldSince > 90000);
                    if (!_hungerHoldStuck) {
                        if (Date.now() - (this._creeperCoveredHungerHoldAt || 0) > 5000) {
                            this._creeperCoveredHungerHoldAt = Date.now();
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [self_preservation] creeper covered hunger hold: cdist=${cr0Dist.toFixed(1)} food=${bot.food} enclosed=${!!(bot._mobility && bot._mobility.enclosed)} covered=${this.hasOverheadCover(bot, 2, 6)} — no calorie-burning backoff\n`);
                            } catch (e) {}
                        }
                        execute(this, agent, async () => {
                            try { bot.clearControlStates(); } catch (e) {}
                            try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
                            await skills.wait(bot, 2000);
                        });
                        return;
                    }
                    // 白天 hold >90s → 打破停滞. ★改进(worker-death 06-28,实战教训: bot 困死锁2.7天,
                    //   mobility 191min没update,最后靠被骷髅杀死重生才解,我原修的 backoff fall-through 没救成):
                    //   不再 fall-through 到 backoff(sprint away),而是 RETURN 让出 ModeController. 根因——
                    //   hunger hold 的 execute{wait} 让 self_preservation 永久 active → 独占 ModeController
                    //   (注释自证:breaks loop when ANY mode active) → mobility 永不评估 → 脱困反射(ENTOMBED
                    //   dig-out)失效. backoff sprint 同样是 execute(active),enclosed 困死时撞墙不动 →
                    //   self_preservation 仍独占 → mobility 还是不恢复. 唯一真解 = self_preservation RETURN
                    //   (本拍不 active),ModeController 才能评估 mobility(困则 ENTOMBED dig-out 挖出) + 之后
                    //   kernelDriver(FREE 则派 feedUp 求食). creeper 远(>5.5,本分支前置条件)时让位安全;
                    //   每拍 return,mobility 每拍有机会恢复脱困. 夜间(!isDay)不进此打破(上方 hold 等天亮避夜怪).
                    if (Date.now() - (this._creeperHungerHoldBreakAt || 0) > 30000) {
                        this._creeperHungerHoldBreakAt = Date.now();
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [self_preservation] ★creeper hunger hold 打破(白天停滞${Math.round((Date.now() - this._creeperHungerHoldSince) / 1000)}s): food=${bot.food} hp=${Math.round(bot.health)} cdist=${cr0Dist.toFixed(1)} — RETURN 让出 ModeController → mobility 恢复脱困 + kernelDriver 派 feedUp 求食\n`);
                        } catch (e) {}
                    }
                    return;   // ★让出 ModeController(不 hold 不 backoff,本拍 self_preservation 不 active): mobility 困则 dig-out / kernelDriver 派 feedUp
                }
                const tableHold = tableRecoveryHold(bot);
                if (tableHold && cr0Dist > 5.5) {
                    if (Date.now() - (this._creeperTableRecoveryHoldAt || 0) > 5000) {
                        this._creeperTableRecoveryHoldAt = Date.now();
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [self_preservation] creeper table-recovery hold: cdist=${cr0Dist.toFixed(1)} raw16=${tableHold.raw} layered16=${tableHold.layered} day=${!tableHold.isNight} — suppress raw backoff for advisory-nonactionable layered threat\n`);
                        } catch (e) {}
                    }
                    execute(this, agent, async () => {
                        try { bot.clearControlStates(); } catch (e) {}
                        try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
                        await skills.wait(bot, 2000);
                    });
                    return;
                }
                // ★T-0127: in a pocket with no horizontal exit, "backing off" is physically impossible —
                // the old path burned ~25s of 'creeper backoff wedged' (stuck counter) inside the fuse
                // window before reaching bunkerDown. Sealed → hold (bunkerDown dwells in a real box);
                // roof still open → bunkerDown caps it now. Only run when there is somewhere to run.
                {
                    let _cResp = 'backoff';
                    try { _cResp = skills.creeperResponseInPocket((p) => bot.blockAt(p), bot.entity.position.floored()); } catch (e) {}
                    if (_cResp !== 'backoff') {
                        if (Date.now() - (this._creeperPocketLogAt || 0) > 5000) {
                            this._creeperPocketLogAt = Date.now();
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [self_preservation] creeper ${cr0Dist.toFixed(1)}m but pocket has no horizontal exit → ${_cResp} (no backoff, T-0127) hp=${Math.round(bot.health)}\n`);
                            } catch (e) {}
                        }
                        // ★T-0248 death #52 03:16:04 (10-11, hp1 夜坑): 'hold' 也走 bunkerDown, 而 bunkerDown 只在 sealedNightBox 时驻留 —— 那一拍判据
                        //   没成立, 它挖、跳、往上垫, 03:16:01 挖到地表 y76 暴露 → 苦力怕 2.1b 炸死。'hold' 就是原地不动: 不挖不垫,
                        //   挨打/苦力怕 ≤3b 时提前返回重评 (creeperHoldInPocket)。只有 'bunker' (顶还开着) 才去封顶。
                        if (_cResp === 'hold') {
                            execute(this, agent, async () => { await this.creeperHoldInPocket(agent); });
                        } else {
                            execute(this, agent, async () => { await this.bunkerDown(agent); });
                        }
                        return;
                    }
                }
                say(agent, `Creeper ${Math.round(cr0.position.distanceTo(bot.entity.position))}m — backing off!`);
                execute(this, agent, async () => {
                    try { bot.interrupt_code = false; } catch (e) {}   // consume activation interrupt once
                    // FAST raw sprint (NOT pathfinder — a creeper fuses in ~1.5s; goToPosition's
                    // startup latency got us blown up). safeFleeTarget = direction hint (away from
                    // ALL mobs + water); ledge-check so we don't sprint off a cliff.
                    // ★UNIFIED WITH KITE: a lone short 14-iter backoff (then return) let the broader
                    // zombie/skeleton swarm kill us between re-fires (the "Creeper backing off"
                    // thrash, hp→2). So in DAY we back off until the creeper is clear then resume;
                    // at NIGHT we MERGE into kite-till-dawn — keep moving from creeper+swarm
                    // continuously until daybreak, never returning to re-thrash.
                    let lastRunPos = bot.entity.position.clone();
                    let stuckRun = 0;
                    let sideFlip = 1;
                    let lastWedgeLog = 0;
                    // ★enclosed-creeper defense state (P0): closure-locals — reset naturally per
                    // backoff run, no module-level mutable state (hot-reload safe by construction).
                    let lastCreeperPunchAt = 0;   // >=550ms spacing → full-charge knockback, clears 500ms hurt-invuln
                    let creeperPunches = 0;       // hard per-encounter cap — no infinite same-action retry
                    let gatedPunches = 0;         // ★T-0200 ②: no-lane knock-backs before falling back to bunker
                    const runTrail = [];          // ★T-0285: net-progress window (per-step <0.12b missed hop-jitter against a wall)
                    for (let i = 0; i < 4000; i++) {
                        if (bot.interrupt_code || bot.health <= 0) break;
                        if (bot.oxygenLevel !== undefined && bot.oxygenLevel <= 6) break; // drowning → swim reflex
                        const c = this.nearestCreeper(bot, 12);
                        const swarm = this.nearbyHostiles(bot).length > 0;
                        const me = bot.entity.position;
                        if (this.isDay(bot)) { if (!c || c.position.distanceTo(me) > 9) break; }  // day: clear of creeper → resume
                        else if (!c && !swarm) break;                                            // night: only stop when fully clear
                        try { bot.clearControlStates(); } catch (e) {}
                        const safe = this.safeFleeTarget(bot);
                        let dx, dz;
                        if (safe) { dx = (safe.x + 0.5) - me.x; dz = (safe.z + 0.5) - me.z; }
                        else if (c) { dx = me.x - c.position.x; dz = me.z - c.position.z; }
                        else { const hs = this.nearbyHostiles(bot); let sx = 0, sz = 0; for (const e of hs) { sx += e.position.x; sz += e.position.z; } sx /= (hs.length || 1); sz /= (hs.length || 1); dx = me.x - sx; dz = me.z - sz; }
                        const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
                        if (stuckRun >= 8) {
                            // Raw creeper backoff can wedge on cliff/step lips: it keeps
                            // forward+jump+sprint in the same cell until the fuse catches up.
                            // Rotate sideways first; if point-blank and still wedged, stop
                            // "running" and attempt an emergency seal/pillar instead.
                            const odx = dx, odz = dz;
                            dx = -odz * sideFlip; dz = odx * sideFlip;
                            if (i % 12 === 0) sideFlip *= -1;
                            if (Date.now() - lastWedgeLog > 1500) {
                                lastWedgeLog = Date.now();
                                try {
                                    fs.appendFileSync('bots/_supervisor/progress.txt',
                                        `[${new Date().toISOString()}] [self_preservation] creeper backoff wedged: stuck=${stuckRun} pos=${Math.floor(me.x)},${Math.floor(me.y)},${Math.floor(me.z)} cdist=${c ? c.position.distanceTo(me).toFixed(1) : '-'} rotate=${dx.toFixed(2)},${dz.toFixed(2)}\n`);
                                } catch (e) {}
                            }
                            // ★PROACTIVE ENCLOSED-CREEPER DEFENSE (P0: 1-2 wide cave-pocket creeper
                            // death @y47). stuckRun>=8 is ~1.3s of PROVEN blocked flee directions (8
                            // iterations x 160ms moving <0.12 blocks despite sprint+jump+rotation) —
                            // the enclosed-terrain signal, and exactly half-way to the old point-blank
                            // wedge. Act NOW, while the creeper is still outside/at the edge of its
                            // ~3m ignition bubble, so true point-blank ignition is never reached:
                            //  (a) PUNCH-BACK — needs NOTHING in inventory (observed death gear: no
                            //      sword/blocks/likely no pick). A full-charge hit knocks the creeper
                            //      ~1-1.5 blocks back out of the ignition bubble. Zero blocking time
                            //      (single fire-and-forget attack packet). Capped per encounter.
                            //  (b) INTERPOSE — when a filler block IS carried, raw-place ONE block
                            //      into the verified-open cell toward the creeper (solid obstruction
                            //      genuinely attenuates blast damage even if it detonates — NOT a
                            //      fuse-reset claim). Raw bot.placeBlock only; skills.placeBlock is
                            //      BANNED here (pathfinder GoalInvert too-close branch + ~1.4-1.6s
                            //      tickConfirm retries — the round-1 fuse-killers). Throttled repeat
                            //      successes progressively seal the approach face without bunkerDown.
                            if (c && typeof this.creeperPunchBack === 'function') {
                                const cdNow = c.position.distanceTo(me);
                                if (cdNow <= 3.4 && creeperPunches < 40 && Date.now() - lastCreeperPunchAt >= 550) {
                                    lastCreeperPunchAt = Date.now();
                                    creeperPunches++;
                                    try { this.creeperPunchBack(agent, c); } catch (e) {}
                                    if (creeperPunches === 1 || creeperPunches % 10 === 0) {
                                        try {
                                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                                `[${new Date().toISOString()}] [self_preservation] ★creeper punch-back #${creeperPunches}: cdist=${cdNow.toFixed(1)} stuck=${stuckRun} hp=${Math.round(bot.health)}\n`);
                                        } catch (e) {}
                                    }
                                }
                            }
                            if (c && typeof this.creeperInterpose === 'function'
                                && Date.now() - (this._creeperInterposeAt || 0) > 2500) {
                                const cdNow = c.position.distanceTo(me);
                                if (cdNow >= 2.0 && cdNow <= 5.5) {
                                    this._creeperInterposeAt = Date.now();
                                    try { bot.clearControlStates(); } catch (e) {}
                                    let placed = false;
                                    try { placed = await this.creeperInterpose(agent, c, 1200); } catch (e) {}
                                    if (placed) {
                                        // fresh geometry: keep defending from behind the block — hold
                                        // stuckRun at the proactive threshold so defense stays armed but
                                        // the pre-wall stall history alone can't trip the wedge branch.
                                        stuckRun = Math.min(stuckRun, 8);
                                    }
                                }
                            }
                            if (stuckRun >= 16 && c && c.position.distanceTo(me) < 5) {
                                try { bot.clearControlStates(); } catch (e) {}
                                // ★minimal point-blank hardening (bunkerDown stays the unchanged last
                                // resort below): one instant punch — at <=3.4m it shoves even an
                                // IGNITED creeper ~1-1.5 blocks out, and creeper blast damage falls
                                // steeply with distance (~49HP hugging → ~8-16HP at 3.5-4.5m) — then a
                                // 150ms settle so the knockback carries it clear of the target cell,
                                // then ONE fast-fail raw interpose (budget 1000ms; pure-read false in
                                // <5ms whenever it cannot help, e.g. naked inventory or the creeper
                                // still occupying the cell). Worst case this delays bunkerDown ~1.1s —
                                // bunkerDown could never finish inside the fuse anyway, and the
                                // punch+block convert a lethal hug-blast into a survivable one.
                                if (typeof this.creeperPunchBack === 'function' && Date.now() - lastCreeperPunchAt >= 550) {
                                    lastCreeperPunchAt = Date.now();
                                    let pbHit = false;
                                    try { pbHit = this.creeperPunchBack(agent, c); } catch (e) {}
                                    if (pbHit) await new Promise(r => setTimeout(r, 150));
                                }
                                if (typeof this.creeperInterpose === 'function' && !bot.interrupt_code && bot.health > 0
                                    && Date.now() - (this._creeperInterposeAt || 0) > 1200) {
                                    this._creeperInterposeAt = Date.now();
                                    try { await this.creeperInterpose(agent, c, 1000); } catch (e) {}
                                }
                                try {
                                    fs.appendFileSync('bots/_supervisor/progress.txt',
                                        `[${new Date().toISOString()}] [self_preservation] creeper backoff failed point-blank — emergency bunker fallback\n`);
                                } catch (e) {}
                                await this.bunkerDown(agent);
                                break;
                            }
                        }
                        try { await bot.lookAt(me.offset(dx * 4, 0, dz * 4), true); } catch (e) {}
                        const inspectRunDir = (rx, rz) => {
                            try {
                                const fwd = bot.entity.position.offset(rx, 0, rz).floored();
                                const foot = bot.blockAt(fwd);
                                const head = bot.blockAt(fwd.offset(0, 1, 0));
                                const bad = (b) => b && /water|lava|fire|cactus|magma/.test(b.name || '');
                                let drop = 5;
                                for (let d = 0; d <= 4; d++) {
                                    const b = bot.blockAt(fwd.offset(0, -d, 0));
                                    if (b && b.boundingBox === 'block') { drop = d; break; }
                                }
                                return { fwd, foot, head, drop, hazard: bad(foot) || bad(head) };
                            } catch (e) { return { fwd: null, foot: null, head: null, drop: 5, hazard: true }; }
                        };
                        const rotate = (rx, rz, a) => {
                            const ca = Math.cos(a), sa = Math.sin(a);
                            return [rx * ca - rz * sa, rx * sa + rz * ca];
                        };
                        const maxDrop = 3;   // ★T-0200: a ≤3-block fall deals no damage (MC: damage = fall − 3)
                        let runDir = null;
                        let runInfo = null;
                        let runRisk = null;
                        // ★T-0200 (death #14): a far creeper roughly ahead is a SOFT risk (rank, don't veto) — the old
                        //   all-or-nothing veto turned "run from the 7.8b creeper" into "bunker in place" because another
                        //   creeper stood 17b away in the same general direction. Hard risks still veto (creeperCorridorAssess).
                        const _creepers = [];
                        try {
                            for (const e of Object.values(bot.entities || {})) {
                                if (e && e.position && /creeper/i.test(e.name || '')) _creepers.push({ x: e.position.x, y: e.position.y, z: e.position.z, isTarget: e === c });
                            }
                        } catch (e) {}
                        // ★T-0218: melee mobs ≤3b (same level) are hard risks too — never back off INTO the zombie.
                        const _melee = [];
                        try {
                            const _mp = bot.entity.position;
                            for (const e of Object.values(bot.entities || {})) {
                                if (!e || e === bot.entity || !e.position || !mc.isHostile(e) || /creeper|skeleton|stray|pillager|witch/i.test(e.name || '')) continue;
                                if (Math.abs(e.position.y - _mp.y) <= 2 && e.position.distanceTo(_mp) <= 3) _melee.push({ x: e.position.x, z: e.position.z });
                            }
                        } catch (e) {}
                        const _cands = [];
                        // fan incl. perpendicular (±90°) and back-quarters (±135°): the hard target check still
                        // vetoes any lane that closes on the near creeper.
                        for (const a of [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, 3 * Math.PI / 4, -3 * Math.PI / 4]) {
                            const [tx, tz] = rotate(dx, dz, a);
                            const info = inspectRunDir(tx, tz);
                            _cands.push({ dir: [tx, tz], info, ok: !info.hazard && info.drop <= maxDrop, assess: creeperCorridorAssess(_creepers, bot.entity.position, tx, tz, _melee) });
                        }
                        const _pick = pickCreeperRunDir(_cands);
                        if (_pick) {
                            runDir = _pick.dir;
                            runInfo = _pick.info;
                            if (_pick.tier === 'soft' && Date.now() - (this._softRunLogAt || 0) > 4000) {
                                this._softRunLogAt = Date.now();
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] creeper backoff: no clean lane — taking least-bad lane (min projected ${_pick.assess.minProjected.toFixed(1)}b to any creeper) instead of bunkering (T-0200)\n`); } catch (e) {}
                            }
                        } else {
                            const _w = _cands.find(x => x.ok && x.assess.worst);
                            if (_w) runRisk = { risk: true, name: 'creeper', d: _w.assess.worst.d, projected: _w.assess.worst.projected, toward: _w.assess.worst.toward };
                        }
                        if (!runDir) {
                            try { bot.clearControlStates(); } catch (e) {}
                            // ★T-0200 ② (监工): 苦力怕 ≤3.4b 且无路可退 → bunker 3s 内建不完 = 没人接。人类: 拿剑把它打退
                            //   (击退把它推出引爆距离, 爆炸伤害随距离陡降), 垫一块挡, 再回循环重新选路。连续 6 次仍无路才 bunker。
                            const _cdG = c ? c.position.distanceTo(bot.entity.position) : Infinity;
                            if (c && _cdG <= 3.4 && gatedPunches < 6 && typeof this.creeperPunchBack === 'function') {
                                gatedPunches++;
                                try {
                                    const _sw = bot.inventory.items().find(it => /_sword$|_axe$/.test(it.name || '') && !/pickaxe/.test(it.name || ''));
                                    if (_sw && (!bot.heldItem || bot.heldItem.name !== _sw.name)) await Promise.race([bot.equip(_sw, 'hand'), new Promise(r => setTimeout(r, 250))]);
                                } catch (e) {}
                                let _hit = false;
                                try { _hit = this.creeperPunchBack(agent, c); } catch (e) {}
                                if (typeof this.creeperInterpose === 'function' && Date.now() - (this._creeperInterposeAt || 0) > 1200) {
                                    this._creeperInterposeAt = Date.now();
                                    try { await this.creeperInterpose(agent, c, 800); } catch (e) {}
                                }
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] creeper ≤3.4b and no lane — knock it back (${_hit ? 'hit' : 'miss'}) + interpose, then re-pick a lane (#${gatedPunches}, T-0200)\n`); } catch (e) {}
                                await new Promise(r => setTimeout(r, 200));
                                continue;
                            }
                            const bad = inspectRunDir(dx, dz);
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [self_preservation] creeper backoff gated: pos=${Math.floor(me.x)},${Math.floor(me.y)},${Math.floor(me.z)} cdist=${c ? c.position.distanceTo(me).toFixed(1) : '-'} drop=${bad.drop} hp=${Math.round(bot.health)} food=${bot.food} risk=${runRisk && runRisk.risk ? `${runRisk.name}@${runRisk.d.toFixed(1)} proj=${runRisk.projected.toFixed(1)} toward=${runRisk.toward.toFixed(2)}` : 'cliff'}; emergency bunker/hold\n`);
                            } catch (e) {}
                            await this.bunkerDown(agent);
                            break;
                        }
                        dx = runDir[0]; dz = runDir[1];
                        const ledge = runInfo.drop > 1;                     // cautious walk only on a small step-down
                        try { await bot.lookAt(me.offset(dx * 4, 0, dz * 4), true); } catch (e) {}
                        bot.setControlState('forward', true);
                        bot.setControlState('sprint', !ledge);
                        bot.setControlState('jump', !ledge);
                        await new Promise(r => setTimeout(r, 160));
                        const nowPos = bot.entity.position.clone();
                        const moved = Math.hypot(nowPos.x - lastRunPos.x, nowPos.z - lastRunPos.z);
                        runTrail.push({ x: nowPos.x, z: nowPos.z }); if (runTrail.length > 16) runTrail.shift();
                        if ((c || swarm) && runNetStuck(runTrail)) stuckRun = Math.max(stuckRun + 1, 8);   // ★T-0285: jittering in place = wedged now
                        else if (moved < 0.12 && (c || swarm)) stuckRun++;
                        else stuckRun = 0;
                        lastRunPos = nowPos;
                        if (i % 10 === 9) { try { say(agent, 'Kiting creeper+swarm till dawn…'); } catch (e) {} } // agent.err heartbeat (watchdog alive-signal)
                    }
                    try { bot.clearControlStates(); } catch (e) {}
                });
            }
            else if ((Date.now() - (bot.lastDamageTime || 0) < 4000) && this.shouldFlee(bot)) {
                // ★用户令 2026-07-09 "被攻击后不要停下来，加速逃跑": 正在挨打 (≤4s) 且已决定逃跑 (shouldFlee — 见 Q2
                //   只在已决定逃跑时生效, 已排除反击/死战/能打赢) → 压过下方【预防夜宿 bunkerDown】与【outmatched dig-in】,
                //   改为持续 sprint 逃离 (有移动目标继续冲向它, 否则离威胁跑; 永不停顿)。creeper 专属规避 (creeperBackoffTarget)
                //   在本枝之上, 不受影响。未挨打的预判 outmatched 仍走下方 dig-in (用户仅令"被攻击后"要跑)。
                if (Date.now() - (this._sprintFleeSayAt || 0) > 8000) {
                    this._sprintFleeSayAt = Date.now();
                    say(agent, `Hit (${this.nearbyHostiles(bot).length} mob, hp ${Math.round(bot.health)}) — sprinting away, not stopping!`);
                }
                execute(this, agent, () => this.sprintFlee(agent));
            }
            else if (this.shouldNightShelter(bot) && !this.shouldFlee(bot) && (() => {
                // ★T-0043 (death #15): a melee mob already within 4.5b → in-place bunker can't finish (dig 2 + cap ≥2s,
                //   the mob hits down into the hole). Open distance first; the next tick (mobs clear) bunkers.
                try {
                    const _me = bot.entity.position;
                    const _mobs = Object.values(bot.entities || {}).filter(e => e && e !== bot.entity && e.position && mc.isHostile(e))
                        .map(e => ({ name: e.name, d: e.position.distanceTo(_me), dy: e.position.y - _me.y }));
                    return bunkerTooLate(_mobs);
                } catch (e) { return false; }
            })()) {
                if (Date.now() - (this._bunkerTooLateLogAt || 0) > 8000) {
                    this._bunkerTooLateLogAt = Date.now();
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_preservation] night shelter wanted but a melee mob is <${BUNKER_TOO_LATE_B}b — sprinting clear before digging in (hp=${Math.round(bot.health)}, T-0043)\n`); } catch (e) {}
                }
                execute(this, agent, () => this.sprintFlee(agent));
            }
            else if (this.shouldNightShelter(bot) && !this.shouldFlee(bot)) {
                // ★用户令 2026-07-09 "遇怪要 flee 就优先逃跑, 不允许就地 bunkerDown": 预防夜宿 bunkerDown
                //   现在附加 !shouldFlee 门 —— 只有【没有够得到的、该逃的怪】时才主动蹲坑 (=用户的"周围暂时
                //   没怪"). 一旦出现够得到又打不赢的怪, shouldFlee=true → 本枝被跳过 → 落到下方 shouldFlee 逃跑枝
                //   (地表暴露 → sprint 逃离, 不再就地封坑)。能打赢的怪 shouldFlee=false 且 shouldNightShelter 的
                //   canWin 也 false → 让位 self_defense 站撸, 均不进本枝。
                // ★svnActive 压制(评审): sp 保留 claimant 是为早窗溺水/MLG 营救 — bunkerDown
                // 这类"环境整理"枝在灰区指挥官持体时必须让树拍板, 否则僵局制造者借道回归。
                if (Date.now() - (this._lastNightfallSayAt || 0) > 30000) {
                    this._lastNightfallSayAt = Date.now();
                    say(agent, 'Nightfall — securing till dawn (proactive, before mobs swarm).');
                }
                execute(this, agent, () => this.bunkerDown(agent));
            }
            else if (this.shouldFlee(bot)) {
                // ★svnActive 压制(评审): 同上 — dig-in 墙封/逃跑枝在灰区指挥官持体时让树拍板
                // (树的 FIGHT/RELOCATE/DEATH 自会处理), 否则 mexican-standoff 复发。
                // THREAT RETREAT — "judge you can't win, then run." Count nearby
                // hostiles and check for a weapon; if we're outmatched (no weapon /
                // low health / 2+ mobs) FLEE decisively and KEEP fleeing every tick
                // until clear, rather than trading one step for a hit and getting
                // caught (the old single moveAway let zombies catch up). Staying
                // ALIVE preserves the inventory so the re-entrant achieve run can
                // resume — far better than dying and rebuilding from nothing.
                // ★用户令 2026-07-09 "遇怪如果要 flee 就【优先逃跑】, 不允许就地 bunkerDown": 地表暴露
                //   (y≥50 且非封闭) → 直接持续 sprint 逃离, 不再走下方"Outmatched — digging in"就地封坑。
                //   唯一例外 = 深处/封闭 (无处可逃: 地表逃跑会撞进更多怪/被逼角, 见下方注释) → 沿用地下 dig-in
                //   (=bunkerDown + 挡箭墙, 这是"只允许 bunkerDown"的地下形态, 非地表封箱 shelter)。
                const _exposedFlee = bot.entity.position.y >= 50 && !(bot._mobility && bot._mobility.enclosed);
                if (_exposedFlee) {
                    if (Date.now() - (this._sprintFleeSayAt || 0) > 8000) {
                        this._sprintFleeSayAt = Date.now();
                        say(agent, `Outmatched (${this.nearbyHostiles(bot).length} mob, hp ${Math.round(bot.health)}) — fleeing, not bunkering!`);
                    }
                    execute(this, agent, () => this.sprintFlee(agent));
                    return;
                }
                const hostiles = this.nearbyHostiles(bot);
                say(agent, `Outmatched (${hostiles.length} mob, hp ${Math.round(bot.health)}) — digging in!`);
                execute(this, agent, async () => {
                    // ★UNDERGROUND RANGED WALL-OFF (deaths 196+197, same shape twice: cave
                    // "fall" with a skeleton ~8 blocks — arrow KNOCKBACK near mining shafts.
                    // Strafing/fleeing underground = getting knocked into a hole; pathfind-
                    // aware flee can't help because knockback ignores paths.) The human move:
                    // slam a 2-high block wall between you and the archer FIRST — arrows AND
                    // knockback vanish — then seal calmly. Bounded ~1s, only fires deep
                    // (y<60) with an actual skeleton/stray in range and a block in the bag.
                    try {
                        const me2 = bot.entity.position;
                        // 泛化 (223: 家底洞穴4怪窝,僵尸1.3格贴脸 — 原版只防骷髅): underground +
                        // outmatched → wall vs the NEAREST hostile of ANY type before sealing.
                        // Works on zombie pursuit and creeper LoS the same as arrows.
                        const HO2 = /zombie|skeleton|stray|creeper|spider|husk|drowned|witch|pillager|vindicator/i;
                        const skel2 = Object.values(bot.entities)
                            .filter(e => e && e.position && HO2.test(e.name || '') && e.position.distanceTo(me2) < 12)
                            .sort((a, b) => a.position.distanceTo(me2) - b.position.distanceTo(me2))[0];
                        if (skel2 && me2.y < 60) {
                            const mat = bot.inventory.items().find(i => /^(cobblestone|cobbled_deepslate|dirt|andesite|diorite|granite|tuff|netherrack)$/.test(i.name));
                            if (mat) {
                                let ddx = skel2.position.x - me2.x, ddz = skel2.position.z - me2.z;
                                const L = Math.hypot(ddx, ddz) || 1;
                                ddx = Math.round(ddx / L); ddz = Math.round(ddz / L);
                                const base = me2.floored().offset(ddx, 0, ddz);
                                for (const c of [base, base.offset(0, 1, 0)]) {
                                    const wb = bot.blockAt(c);
                                    if (wb && (wb.name === 'air' || wb.name === 'cave_air')) {
                                        try { await skills.placeBlock(bot, mat.name, c.x, c.y, c.z, 'bottom', true); } catch (e) {}
                                    }
                                }
                                say(agent, 'Walled off the archer.');
                            }
                        }
                    } catch (e) {}
                    // Outmatched = we can't win. Surface-fleeing in this mob-dense world just
                    // runs into MORE mobs and gets cornered — it killed us at hp1 in BROAD
                    // DAYLIGHT (skeletons/spiders/zombies in shade don't all burn off). The
                    // ONE reliable escape is to dig DOWN and seal, breaking all contact. At
                    // night bunkerDown also waits out the dark; in daytime its wait-loop is a
                    // no-op, so it just digs in, seals, and returns fast — then the grind
                    // resumes underground (where we want to be mining anyway). Eat first if
                    // we can, to start regen while we dig.
                    const food = bot.inventory.items().find(i => /cooked_|_bread|^bread$|apple|carrot|potato|beef|porkchop|chicken|mutton|cod|salmon|melon_slice|sweet_berries|_stew|rabbit|baked_/.test(i.name));
                    if (food && bot.food < 20) { try { await skills.consume(bot, food.name); } catch (e) {} }
                    await this.bunkerDown(agent);
                });
            }
            else if (agent.isIdle()) {
                bot.clearControlStates(); // clear jump if not in danger or doing anything else
            }
        }
    },
    {
        name: 'unstuck',
        description: 'Classify stalled body intent and recover only failed movement without stealing deliberate work or holds.',
        interrupts: ['all'],
        on: true,
        active: false,
        prev_location: null,
        distance: 2,
        stuck_time: 0,
        last_time: Date.now(),
        max_stuck_time: 20,
        proven_stuck_ms: UNSTICK_AFTER_MS,
        prev_dig_block: null, // legacy reset slot kept for mode-state compatibility
        rb_anchor: null,
        rb_prevPos: null,
        rb_sampleAt: 0,
        rb_awaySince: 0,
        rb_snaps: null,
        rb_lastFireAt: 0,
        step_prev_location: null,
        step_prev_time: 0,
        step_guard_until: 0,
        step_skip_key: null,
        step_skip_first_at: 0,
        step_skip_count: 0,
        step_skip_last_log_at: 0,
        prev_stall_key: null,
        last_report_at: 0,
        last_report_pos: null,
        update: async function (agent) {
            const bot = agent.bot;
            if (famineBodyFreeze(agent, 'unstuck')) {
                this.prev_location = null;
                this.stuck_time = 0;
                this.step_prev_location = null;
                return;
            }
            // ★2026-07-09 用户令 (newAction 期间禁止断线重连): 一条 !newAction 正在【编写+执行】代码时
            //   (coder.generateCode 打 bot._newActionActive), bot 常静止在等 LLM 出码 / 码在跑 —— 卡顿
            //   累计器会把这段静止误判成"卡住", 触发 'I'm stuck!'→moveAway, 15s 没脱出就 reconnectNow
            //   把整条 newAction 连同连接一起打断。这不是真卡住, 是"在等代码编写和执行"。此期间彻底不
            //   累计卡顿(码若真把身体卡死, 由 action code_timeout 作为确凿证据兜底, 而非本反射)。
            if (bot._newActionActive) {
                this.prev_location = null;
                this.stuck_time = 0;
                this.prev_dig_block = null;
                this.step_prev_location = null;
                return;
            }
            const tableHold = tableRecoveryHold(bot);
            if (tableHold) {
                try {
                    bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null);
                    bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop();
                    bot.clearControlStates();
                } catch (e) {}
                this.prev_location = null;
                this.stuck_time = 0;
                this.prev_dig_block = null;
                this.step_prev_location = null;
                if (Date.now() - (bot._lastUnstuckTableRecoveryHoldAt || 0) > 15000) {
                    bot._lastUnstuckTableRecoveryHoldAt = Date.now();
                    const p = bot.entity.position.floored();
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [unstuck] table recovery hold: pos=${p.x},${p.y},${p.z} mob=${tableHold.mob || '-'} raw16=${tableHold.raw} layered16=${tableHold.layered} day=${!tableHold.isNight} — suppress GoalInvert/step-edge until actionable threat\n`);
                    } catch (e) {}
                }
                return;
            }
            // ★night-shelter hold (checkpoint #8, 2026-07-02: the stuck machinery treated the
            // DELIBERATELY sealed night pocket as wedged — mob=ENTOMBED feeds the timer below —
            // and every ~20s fired GoalInvert+destructive moveAway, digging the bot SIX blocks
            // straight down out of its own shelter, three times in 95 seconds, until
            // nightShelter's drift sentinel declared the shelter void. A sealed pocket under a
            // committed shelter-night plan is the SUCCESS state, not a stall: suppress unstuck
            // while that commitment holds; nightShelter's own exits (drift >2b, taking hits,
            // hostile <4b, dawn-direct) own every way the state can actually go bad.)
            const shelterCommit = (() => { try { return !!(bot._commitment && /^(NIGHT_DIG_ONE|NIGHT_SEAL)$/.test(bot._commitment.kind || '')); } catch (e) { return false; } })();
            if (shelterCommit) {
                try {
                    bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null);
                    bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop();
                    bot.clearControlStates();
                } catch (e) {}
                this.prev_location = null;
                this.stuck_time = 0;
                this.prev_dig_block = null;
                this.step_prev_location = null;
                if (Date.now() - (bot._lastUnstuckShelterHoldAt || 0) > 30000) {
                    bot._lastUnstuckShelterHoldAt = Date.now();
                    const p = bot.entity.position.floored();
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [unstuck] night-shelter hold: committed ${bot._commitment.kind} @ ${p.x},${p.y},${p.z} — sealed pocket is the success state, suppress moveAway/GoalInvert\n`);
                    } catch (e) {}
                }
                return;
            }
            const pathingNow = !!(bot && bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving());
            const mobilityWorkNow = !!(bot && bot._mobility && /MAROONED|POCKET|ENTOMBED/.test(bot._mobility.state || ''));
            // The old fallback treated "same position" as proof of a stall. That conflated
            // deliberate holds, UI waits, slow digs and stopped/idle bots with failed travel.
            // Only observe a declared or derived MOVE intent here. DIG has pf_dig_watchdog,
            // interactions have their own timeouts, and HOLD/WORK must retain body ownership.
            const stallContext = observeStallContext(agent);
            if (!stallContext.watchMovement) {
                this.prev_location = null;
                this.stuck_time = 0;
                this.prev_dig_block = null;
                this.prev_stall_key = null;
                this.step_prev_location = null;
                return;
            }
            // ★rubber-band / 逆向幻影块探测 (2026-07-07 session#11 实录: 服务器认为 bot 脚位有块 —
            // 用户客户端实拍半身陷在闪长岩里 — bot 本地世界却是 air → pathfinder 每次冲出 2-3 格,
            // 1s 内被服务器纠正瞬移回锚点 (646.5,58,-219.5), 2 格顶棚又把跳跃封死在 +0.2 → 原地跳
            // 2.5min。经典 stuck 判据 (位移<distance 持续 20s) 被"冲出去再拉回"不断重置, 永不升级;
            // 被动 blockAt 重读也测不出 desync — 只有交互 (dig) 能逼服务器重发方块真相
            // (mineDown forceUnghost 同款手法, 5c3bce6, 但那只覆盖 mineDown 自己的井道)。
            // 判据: 60s 内 ≥3 次"离锚 >2.2b 后单采样步 ≥1.6b 瞬移回锚 <1.5b"(且当时在寻路),
            // 且 path goal 距锚 >4b (真想走却走不掉)。合法作业的往返靠"离锚 >4s 即换锚清零"洗掉。
            // 阈值经 10:01-10:02 act_trace 回放标定 (外冲实测 2.47-3.2b): away>2.5 会漏掉 1/3 外冲;
            // ≤2b 的微动本来就归经典 stuck 判据 (distance=2 持续 20s) 管, 两者互补不重叠。
            try {
                const rbNow = Date.now();
                const rp = bot.entity.position;
                if (rbNow - (this.rb_sampleAt || 0) >= 300) {
                    const rbPrev = this.rb_prevPos;
                    const rbPrevAt = this.rb_sampleAt || rbNow;
                    this.rb_prevPos = rp.clone();
                    this.rb_sampleAt = rbNow;
                    if (!this.rb_anchor) this.rb_anchor = rp.clone();
                    const distA = Math.hypot(rp.x - this.rb_anchor.x, rp.z - this.rb_anchor.z) + Math.abs(rp.y - this.rb_anchor.y);
                    if (distA > 2.2) {
                        if (!this.rb_awaySince) this.rb_awaySince = rbNow;
                        else if (rbNow - this.rb_awaySince > 4000) {
                            // 真离开了 → 锚点跟随当前位置, 计数清零 (正常移动永不积累 snap)
                            this.rb_anchor = rp.clone();
                            this.rb_awaySince = 0;
                            this.rb_snaps = [];
                        }
                    } else if (distA < 1.5) {
                        if (this.rb_awaySince && rbPrev && (pathingNow || mobilityWorkNow)) {
                            const rbJump = Math.hypot(rp.x - rbPrev.x, rp.z - rbPrev.z) + Math.abs(rp.y - rbPrev.y);
                            if (rbJump >= 1.6 && rbNow - rbPrevAt <= 1600) {
                                this.rb_snaps = (this.rb_snaps || []).filter(t => rbNow - t < 60000);
                                this.rb_snaps.push(rbNow);
                            }
                        }
                        this.rb_awaySince = 0;
                    }
                    const rbGoal = bot._lastPathGoalInfo;
                    const rbGoalFar = !!(rbGoal && typeof rbGoal.x === 'number' && typeof rbGoal.z === 'number'
                        && Math.hypot(rbGoal.x - this.rb_anchor.x, rbGoal.z - this.rb_anchor.z) > 4);
                    if ((this.rb_snaps || []).length >= 3 && rbGoalFar && bot.entity.onGround
                        && rbNow - (this.rb_lastFireAt || 0) > 90000) {
                        const snapCount = this.rb_snaps.length;
                        this.rb_snaps = [];
                        this.rb_lastFireAt = rbNow;
                        const anchorCell = this.rb_anchor.floored();
                        execute(this, agent, async () => {
                            // 交互式重同步: 对身体两格 + 朝 goal 的前方两格各戳一次 dig。客户端显示 air 的格
                            // 用裸 bot.dig — 只有真 blockUpdate 才 resolve; 两边都真是 air 就永不 resolve,
                            // 2s race 放弃 + stopDigging 清残留 (mineDown:329 同款)。客户端也显示实心的格
                            // (窒息楔) 直接工具挖。戳完 300ms 等纠正包落地, 再补挖"戳后变实心"的真幽灵。
                            const t0 = Date.now();
                            try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
                            try { bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop(); } catch (e) {}
                            try { bot.clearControlStates(); } catch (e) {}
                            const c = bot.entity.position.floored();
                            const g = bot._lastPathGoalInfo;
                            let fdx = 0, fdz = 0;
                            if (g && typeof g.x === 'number' && typeof g.z === 'number') {
                                const rx = g.x - (c.x + 0.5), rz = g.z - (c.z + 0.5);
                                if (Math.abs(rx) >= Math.abs(rz)) fdx = Math.sign(rx) || 1; else fdz = Math.sign(rz) || 1;
                            }
                            const cells = [c, c.offset(0, 1, 0)];
                            if (fdx || fdz) cells.push(c.offset(fdx, 0, fdz), c.offset(fdx, 1, fdz));
                            const rbSkip = (b) => !b || /water|lava|bedrock|obsidian|_portal/.test(b.name || '');
                            let rawPokes = 0, solidBreaks = 0;
                            for (const cc of cells) {
                                if (bot.interrupt_code) break;
                                const b = bot.blockAt(cc);
                                if (rbSkip(b)) continue;
                                try { await bot.lookAt(cc.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                                if (b.boundingBox === 'block') {
                                    try { if (bot.tool && bot.tool.equipForBlock) await bot.tool.equipForBlock(b); } catch (e) {}
                                    try {
                                        await Promise.race([bot.dig(b, true), new Promise((_, rej) => setTimeout(() => rej(new Error('rb-dig-timeout')), 4000))]);
                                        solidBreaks++;
                                    } catch (e) {} finally { try { bot.stopDigging(); } catch (e) {} }
                                } else {
                                    try {
                                        const dp = bot.dig(b, true);
                                        dp.catch(() => {});
                                        await Promise.race([dp, new Promise(r => setTimeout(r, 2000))]);
                                        rawPokes++;
                                    } catch (e) {} finally { try { bot.stopDigging(); } catch (e) {} }
                                }
                            }
                            await new Promise(r => setTimeout(r, 300));
                            let lateBreaks = 0;
                            for (const cc of cells) {
                                if (bot.interrupt_code) break;
                                const b2 = bot.blockAt(cc);
                                if (b2 && b2.boundingBox === 'block' && !rbSkip(b2)) {
                                    try { if ((await skills.breakBlockAt(bot, cc.x, cc.y, cc.z)) === true) lateBreaks++; } catch (e) {}
                                }
                            }
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [unstuck] rubber-band resync @${anchorCell.x},${anchorCell.y},${anchorCell.z} snaps=${snapCount} pokes=${rawPokes} solid=${solidBreaks} late=${lateBreaks} goal=${g ? `${Math.round(g.x)},${Math.round(g.z)}` : '-'} (${Date.now() - t0}ms)\n`);
                            } catch (e) {}
                        });
                        return;
                    }
                }
            } catch (e) {}
            const now = Date.now();
            try {
                const cs = bot.controlState || {};
                const p = bot.entity.position;
                if (!this.step_prev_location) {
                    this.step_prev_location = p.clone();
                    this.step_prev_time = now;
                } else if (now - this.step_prev_time >= 700) {
                    const moved = p.distanceTo(this.step_prev_location);
                    const skill = bot._currentSkill || '';
                    const yaw = bot.entity.yaw || 0;
                    const snapDir = (rx, rz) => {
                        if (!Number.isFinite(rx) || !Number.isFinite(rz) || Math.hypot(rx, rz) < 0.08) return null;
                        return Math.abs(rx) >= Math.abs(rz)
                            ? [Math.sign(rx) || 1, 0]
                            : [0, Math.sign(rz) || 1];
                    };
                    const candidates = [];
                    const addDir = (dir, source) => {
                        if (!dir) return;
                        const [cx, cz] = dir;
                        if (candidates.some(c => c.dx === cx && c.dz === cz)) return;
                        candidates.push({ dx: cx, dz: cz, source });
                    };
                    if (pathingNow && bot._lastPathGoalInfo && Date.now() - (bot._lastPathGoalAt || 0) < 10000) {
                        const g = bot._lastPathGoalInfo;
                        if (typeof g.x === 'number' && typeof g.z === 'number') addDir(snapDir(g.x - p.x, g.z - p.z), 'path-goal');
                        if (g.entity && g.entity.pos) addDir(snapDir(g.entity.pos.x - p.x, g.entity.pos.z - p.z), 'path-entity');
                        if (g.goal && typeof g.goal.x === 'number' && typeof g.goal.z === 'number') addDir(snapDir(g.goal.x - p.x, g.goal.z - p.z), 'path-inner-goal');
                    }
                    addDir(snapDir(p.x - this.step_prev_location.x, p.z - this.step_prev_location.z), 'recent-motion');
                    addDir(snapDir(-Math.sin(yaw), Math.cos(yaw)), 'yaw');
                    for (const d0 of [[1, 0], [0, 1], [-1, 0], [0, -1]]) addDir(d0, 'fallback');
                    let dx = candidates[0] ? candidates[0].dx : 1;
                    let dz = candidates[0] ? candidates[0].dz : 0;
                    let dirSource = candidates[0] ? candidates[0].source : 'default';
                    const cell = p.floored();
                    let targetCell, frontFoot, frontHead, frontAbove, frontBelow;
                    const refreshStepProbe = () => {
                        targetCell = cell.offset(dx, 0, dz);
                        frontFoot = bot.blockAt(targetCell);
                        frontHead = bot.blockAt(targetCell.offset(0, 1, 0));
                        frontAbove = bot.blockAt(targetCell.offset(0, 2, 0));
                        frontBelow = bot.blockAt(targetCell.offset(0, -1, 0));
                    };
                    refreshStepProbe();
                    const ownHead = bot.blockAt(cell.offset(0, 1, 0));
                    const ownAbove = bot.blockAt(cell.offset(0, 2, 0));
                    const solid = (b) => b && b.boundingBox === 'block';
                    const PASSABLE = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow']);
                    const open = (b) => !b || b.boundingBox === 'empty' || PASSABLE.has(b.name || '');
                    const bad = (b) => isHazardBlock(b) || !!(b && /magma/.test(b.name || ''));
                    const stationStep = (b) => b && /crafting_table|furnace|blast_furnace|smoker|chest|barrel|bed|anvil|enchanting_table|grindstone|stonecutter|loom|cartography_table|smithing_table|fletching_table|lectern|composter/i.test(b.name || '');
                    const hasPick = () => bot.inventory && bot.inventory.items().some(it => /_pickaxe$/.test(it.name || ''));
                    const clearableStepRoof = (b) => {
                        if (!b || b.boundingBox !== 'block') return false;
                        if (bad(b) || stationStep(b) || /bedrock|obsidian|end_portal|nether_portal/.test(b.name || '')) return false;
                        const stony = /stone|deepslate|andesite|diorite|granite|tuff|_ore$|cobble/.test(b.name || '');
                        return !stony || hasPick();
                    };
                    const isStepLikeNow = () => solid(frontFoot) && open(frontHead) && open(frontAbove) && open(ownHead) && !stationStep(frontFoot) && !bad(frontFoot) && !bad(frontHead) && !bad(frontAbove) && isSafeStepAhead({ ahead: frontHead, aheadHead: frontAbove, aheadBelow: frontFoot });
                    if (!isStepLikeNow()) {
                        for (const c of candidates) {
                            dx = c.dx; dz = c.dz; dirSource = c.source;
                            refreshStepProbe();
                            if (isStepLikeNow()) break;
                        }
                    }
                    const stepLike = isStepLikeNow();
                    const wantsForward = !!(cs.forward || pathingNow || mobilityWorkNow || /surfaceUp|feedUp|chopWood|branchMine/.test(skill));
                    // Step-edge assist is specifically for traversal stalls. The hard
                    // guard is active digging/mining, not the surrounding skill name:
                    // surfaceUp/branchMine are exactly where one-block lip stalls recur.
                    const hasBodyWork = !!(bot.targetDigBlock || bot._mineMotionActiveDig || (bot._bodyDigLockUntil && Date.now() < bot._bodyDigLockUntil));
                    const blockName = (b) => b ? `${b.name}@${b.position.x},${b.position.y},${b.position.z}` : 'null';
                    const famineCriticalNoStep = (() => {
                        try {
                            if (bot.food > 2) return false;
                            const edible = bot.inventory && bot.inventory.items().some(i => i && i.name && FAMINE_FOOD_RE.test(i.name));
                            if (edible) return false;
                            const feetNow = bot.blockAt(cell);
                            const headNow = bot.blockAt(cell.offset(0, 1, 0));
                            if (bad(feetNow) || bad(headNow)) return false;
                            if (!bot.entity.onGround && bot.entity.velocity && bot.entity.velocity.y < -0.25) return false;
                            if (Date.now() - (bot.lastDamageTime || 0) < 4000) return false;
                            return true;
                        } catch (e) { return false; }
                    })();
                    const stepSkipReason = () => {
                        if (!wantsForward || moved >= 0.12 || hasBodyWork || now <= this.step_guard_until) return null;
                        if (famineCriticalNoStep) return 'famine-hold';
                        if (!solid(frontFoot)) return 'front-not-step';
                        if (stationStep(frontFoot)) return 'front-functional-station';
                        if (!open(frontHead)) return 'target-foot-blocked';
                        if (!open(frontAbove)) return 'target-head-blocked';
                        if (!open(ownHead)) return 'own-head-blocked';
                        if (bad(frontFoot) || bad(frontHead) || bad(frontAbove) || !isSafeStepAhead({ ahead: frontHead, aheadHead: frontAbove, aheadBelow: frontFoot })) return 'hazard';
                        return null;
                    };
                    const skipReason = stepSkipReason();
                    if (skipReason) {
                        const skipKey = `${skipReason}:${targetCell.x},${targetCell.y},${targetCell.z}:${blockName(frontFoot)}:${blockName(frontHead)}:${blockName(frontAbove)}`;
                        const repeatedSkip = this.step_skip_key === skipKey && now - (this.step_skip_first_at || 0) < 20000;
                        this.step_skip_key = skipKey;
                        this.step_skip_first_at = repeatedSkip ? this.step_skip_first_at : now;
                        this.step_skip_count = repeatedSkip ? (this.step_skip_count || 0) + 1 : 1;
                        const structuralBlock = /target-foot-blocked|target-head-blocked|own-head-blocked|own-above-blocked|front-functional-station/.test(skipReason);
                        const guardMs = structuralBlock && this.step_skip_count >= 2 ? Math.min(15000, 2500 * this.step_skip_count) : 2500;
                        this.step_guard_until = now + guardMs;
                        if (guardMs > 2500 && now - (this.step_skip_last_log_at || 0) > 10000) {
                            this.step_skip_last_log_at = now;
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [step-edge] structural skip backoff reason=${skipReason} count=${this.step_skip_count} guard=${Math.ceil(guardMs / 1000)}s target=${targetCell.x},${targetCell.y},${targetCell.z} step=${frontFoot ? frontFoot.name : 'null'} foot=${frontHead ? frontHead.name : 'null'} head=${frontAbove ? frontAbove.name : 'null'} skill=${skill || '-'}\n`);
                            } catch (e) {}
                        }
                        try {
                            appendTelemetry('mine_motion.jsonl', {
                                ts: new Date().toISOString(),
                                event: 'step_edge.skip',
                                pos: { x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3) },
                                skill: bot._currentSkill || null,
                                mob: bot._mobility ? bot._mobility.state : null,
                                data: {
                                    reason: skipReason,
                                    moved: +moved.toFixed(3),
                                    dir: [dx, dz],
                                    dirSource,
                                    candidateDirs: candidates,
                                    pathGoal: bot._lastPathGoalInfo || null,
                                    targetCell: { x: targetCell.x, y: targetCell.y, z: targetCell.z },
                                    step: blockName(frontFoot),
                                    targetFoot: blockName(frontHead),
                                    targetHead: blockName(frontAbove),
                                    ownHead: blockName(ownHead),
                                    ownAbove: blockName(ownAbove),
                                    skipCount: this.step_skip_count,
                                    guardMs,
                                },
                            });
                        } catch (e) {}
                    }
                    if (wantsForward && stepLike && moved < 0.12 && !hasBodyWork && !famineCriticalNoStep && now > this.step_guard_until) {
                        this.step_guard_until = now + 3000;
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [step-edge] assist begin moved=${moved.toFixed(2)} dir=${dx},${dz}/${dirSource} target=${targetCell.x},${targetCell.y},${targetCell.z} step=${frontFoot ? frontFoot.name : 'null'} foot=${frontHead ? frontHead.name : 'null'} head=${frontAbove ? frontAbove.name : 'null'} below=${frontBelow ? frontBelow.name : 'null'} skill=${skill || '-'}\n`);
                        } catch (e) {}
                        execute(this, agent, async () => {
                            const exact = () => {
                                const q = bot.entity.position;
                                return { x: +q.x.toFixed(3), y: +q.y.toFixed(3), z: +q.z.toFixed(3) };
                            };
                            const envSnap = () => {
                                const c = bot.entity.position.floored();
                                const out = [];
                                for (let dy = -1; dy <= 2; dy++) {
                                    for (let dz0 = -1; dz0 <= 1; dz0++) {
                                        for (let dx0 = -1; dx0 <= 1; dx0++) {
                                            const b = bot.blockAt(c.offset(dx0, dy, dz0));
                                            out.push({
                                                d: [dx0, dy, dz0],
                                                n: b ? b.name : null,
                                                bb: b ? b.boundingBox : null,
                                            });
                                        }
                                    }
                                }
                                return out;
                            };
                            const motionLog = (event, data = {}) => {
                                try {
                                    appendTelemetry('mine_motion.jsonl', {
                                        ts: new Date().toISOString(),
                                        event,
                                        pos: exact(),
                                        skill: bot._currentSkill || null,
                                        mob: bot._mobility ? bot._mobility.state : null,
                                        env: envSnap(),
                                        data,
                                    });
                                } catch (e) {}
                            };
                            const centerOnCurrentCell = async () => {
                                const c = bot.entity.position.floored();
                                const center = c.offset(0.5, 0.05, 0.5);
                                const dist = Math.hypot(bot.entity.position.x - center.x, bot.entity.position.z - center.z);
                                if (dist < 0.24) return;
                                try {
                                    await bot.lookAt(center.offset(0, 1.45, 0), true);
                                    bot.setControlState('sprint', false);
                                    bot.setControlState('jump', false);
                                    bot.setControlState('forward', true);
                                    await new Promise(r => setTimeout(r, Math.min(260, Math.max(120, dist * 420))));
                                } finally {
                                    try { bot.clearControlStates(); } catch (e) {}
                                }
                            };
                            try {
                                bot._bodyMoveLockOwner = 'unstuck:step-edge';
                                bot._bodyMoveLockUntil = Date.now() + 2800;
                                const start = bot.entity.position.clone();
                                const freshCell = bot.entity.position.floored();
                                const freshTarget = freshCell.offset(dx, 0, dz);
                                const freshStep = bot.blockAt(freshTarget);
                                const freshFoot = bot.blockAt(freshTarget.offset(0, 1, 0));
                                const freshHead = bot.blockAt(freshTarget.offset(0, 2, 0));
                                const freshOwnHead = bot.blockAt(freshCell.offset(0, 1, 0));
                                let freshOwnAbove = bot.blockAt(freshCell.offset(0, 2, 0));
                                if (!open(freshOwnAbove)) {
                                    const clearable = clearableStepRoof(freshOwnAbove);
                                    motionLog('step_edge.own_above_notch.begin', {
                                        clearable,
                                        dir: [dx, dz],
                                        targetCell: { x: freshTarget.x, y: freshTarget.y, z: freshTarget.z },
                                        block: blockName(freshOwnAbove),
                                    });
                                    let notchOk = false;
                                    let notchErr = null;
                                    if (clearable) {
                                        try {
                                            bot._bodyDigLockOwner = 'unstuck:step-edge-own-above-notch';
                                            bot._bodyDigLockUntil = Date.now() + 5200;
                                            try { bot.clearControlStates(); } catch (e) {}
                                            try { if (bot.tool && bot.tool.equipForBlock) await bot.tool.equipForBlock(freshOwnAbove); } catch (e) {}
                                            try { await bot.lookAt(freshOwnAbove.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                                            await Promise.race([
                                                bot.dig(freshOwnAbove, true),
                                                new Promise((_, rej) => setTimeout(() => rej(new Error('own-above-notch-timeout')), 4800)),
                                            ]);
                                            await new Promise(r => setTimeout(r, 120));
                                            freshOwnAbove = bot.blockAt(freshCell.offset(0, 2, 0));
                                            notchOk = open(freshOwnAbove);
                                        } catch (e) {
                                            notchErr = e && e.message ? e.message : String(e);
                                        } finally {
                                            try { bot.clearControlStates(); } catch (e) {}
                                            if (bot._bodyDigLockOwner === 'unstuck:step-edge-own-above-notch') {
                                                bot._bodyDigLockOwner = null;
                                                bot._bodyDigLockUntil = 0;
                                            }
                                        }
                                    }
                                    motionLog('step_edge.own_above_notch.end', {
                                        ok: notchOk,
                                        error: notchErr,
                                        after: blockName(freshOwnAbove),
                                        dir: [dx, dz],
                                        targetCell: { x: freshTarget.x, y: freshTarget.y, z: freshTarget.z },
                                    });
                                }
                                if (!(solid(freshStep) && open(freshFoot) && open(freshHead) && open(freshOwnHead) && open(freshOwnAbove))
                                    || stationStep(freshStep) || bad(freshStep) || bad(freshFoot) || bad(freshHead)
                                    || !isSafeStepAhead({ ahead: freshFoot, aheadHead: freshHead, aheadBelow: freshStep })) {
                                    motionLog('step_edge.skip', {
                                        reason: stationStep(freshStep) ? 'functional-station-before-press' : 'stale-or-invalid-before-press',
                                        dir: [dx, dz],
                                        targetCell: { x: freshTarget.x, y: freshTarget.y, z: freshTarget.z },
                                        step: blockName(freshStep),
                                        targetFoot: blockName(freshFoot),
                                        targetHead: blockName(freshHead),
                                        ownHead: blockName(freshOwnHead),
                                        ownAbove: blockName(freshOwnAbove),
                                    });
                                    return;
                                }
                                motionLog('step_edge.begin', {
                                    dir: [dx, dz],
                                    dirSource,
                                    candidateDirs: candidates,
                                    pathGoal: bot._lastPathGoalInfo || null,
                                    targetCell: { x: targetCell.x, y: targetCell.y, z: targetCell.z },
                                    step: blockName(frontFoot),
                                    targetFoot: blockName(frontHead),
                                    targetHead: blockName(frontAbove),
                                    ownHead: blockName(ownHead),
                                    ownAbove: blockName(ownAbove),
                                });
                                try { bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null); } catch (e) {}
                                await centerOnCurrentCell();
                                let maxY = bot.entity.position.y;
                                const targetDistFrom = (q) => Math.hypot(q.x - (targetCell.x + 0.5), q.z - (targetCell.z + 0.5));
                                const roseEnoughAt = (q) => Math.floor(q.y) > cell.y || q.y > start.y + 0.72;
                                const settledInTarget = (q) => Math.floor(q.x) === targetCell.x && Math.floor(q.z) === targetCell.z && targetDistFrom(q) <= 0.9;
                                const stepSucceeded = (q) => roseEnoughAt(q) && settledInTarget(q);
                                for (let attempt = 0; attempt < 2; attempt++) {
                                    const c = bot.entity.position.floored();
                                    const tgt = c.offset(dx + 0.5, 1.15, dz + 0.5);
                                    await bot.lookAt(tgt, true);
                                    bot.setControlState('sprint', false);
                                    bot.setControlState('forward', true);
                                    bot.setControlState('jump', true);
                                    const t0 = Date.now();
                                    while (Date.now() - t0 < 820) {
                                        if (bot.entity.position.y > maxY) maxY = bot.entity.position.y;
                                        const cur = bot.entity.position;
                                        if (stepSucceeded(cur)) break;
                                        await new Promise(r => setTimeout(r, 40));
                                    }
                                    try { bot.clearControlStates(); } catch (e) {}
                                    await new Promise(r => setTimeout(r, 120));
                                    const cur = bot.entity.position;
                                    if (stepSucceeded(cur)) break;
                                }
                                let end = bot.entity.position.clone();
                                let ok = stepSucceeded(end);
                                if (!ok && roseEnoughAt(end) && !settledInTarget(end)) {
                                    motionLog('step_edge.edge_miss', {
                                        dir: [dx, dz],
                                        targetCell: { x: targetCell.x, y: targetCell.y, z: targetCell.z },
                                        at: { x: +end.x.toFixed(3), y: +end.y.toFixed(3), z: +end.z.toFixed(3) },
                                        floor: { x: Math.floor(end.x), y: Math.floor(end.y), z: Math.floor(end.z) },
                                        targetDist: +targetDistFrom(end).toFixed(3),
                                        recovery: 'center-press',
                                    });
                                    try {
                                        await bot.lookAt(targetCell.offset(0.5, 1.15, 0.5), true);
                                        bot.setControlState('sprint', false);
                                        bot.setControlState('jump', false);
                                        bot.setControlState('forward', true);
                                        await new Promise(r => setTimeout(r, 420));
                                    } finally {
                                        try { bot.clearControlStates(); } catch (e) {}
                                    }
                                    await new Promise(r => setTimeout(r, 120));
                                    end = bot.entity.position.clone();
                                    ok = stepSucceeded(end);
                                }
                                let notch = null;
                                if (!ok) {
                                    const c2 = bot.entity.position.floored();
                                    const t2 = c2.offset(dx, 0, dz);
                                    const step2 = bot.blockAt(t2);
                                    const below2 = bot.blockAt(t2.offset(0, -1, 0));
                                    const stonyStep = /stone|deepslate|andesite|diorite|granite|tuff|_ore$|obsidian|cobble/.test((step2 && step2.name) || '');
                                    const hasPick2 = () => bot.inventory.items().some(it => /_pickaxe$/.test(it.name || ''));
                                    const canNotch = step2 && step2.boundingBox === 'block'
                                        && below2 && below2.boundingBox === 'block'
                                        && !/bedrock|magma/.test(step2.name || '')
                                        && !isHazardBlock(step2)
                                        && !isHazardBlock(below2)
                                        && (!stonyStep || hasPick2());
                                    if (canNotch) {
                                        notch = {
                                            block: blockName(step2),
                                            below: blockName(below2),
                                            targetCell: { x: t2.x, y: t2.y, z: t2.z },
                                        };
                                        motionLog('step_edge.notch.begin', { dir: [dx, dz], ...notch });
                                        try {
                                            bot._bodyDigLockOwner = 'unstuck:step-edge-notch';
                                            bot._bodyDigLockUntil = Date.now() + 5000;
                                            try { bot.clearControlStates(); } catch (e) {}
                                            try { await bot.tool.equipForBlock(step2); } catch (e) {}
                                            try { await bot.lookAt(step2.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                                            await Promise.race([
                                                bot.dig(step2, true),
                                                new Promise((_, rej) => setTimeout(() => rej(new Error('notch-timeout')), 4500)),
                                            ]);
                                            await new Promise(r => setTimeout(r, 120));
                                            const afterStep = bot.blockAt(t2);
                                            notch.after = blockName(afterStep);
                                            if (!afterStep || afterStep.boundingBox !== 'block') {
                                                if (!isSafeStepAhead(bot, dx, dz)) {
                                                    notch.unsafeAhead = true;
                                                } else {
                                                    try { await bot.lookAt(t2.offset(0.5, 1.25, 0.5), true); } catch (e) {}
                                                    bot.setControlState('sprint', false);
                                                    bot.setControlState('jump', false);
                                                    bot.setControlState('forward', true);
                                                    await new Promise(r => setTimeout(r, 520));
                                                    try { bot.clearControlStates(); } catch (e) {}
                                                    await new Promise(r => setTimeout(r, 120));
                                                    end = bot.entity.position.clone();
                                                    ok = Math.hypot(end.x - (t2.x + 0.5), end.z - (t2.z + 0.5)) < 0.95
                                                        && end.y >= start.y - 0.35;
                                                }
                                            }
                                            notch.ok = ok;
                                        } catch (e) {
                                            notch.error = e.message;
                                            try { bot.clearControlStates(); } catch (e2) {}
                                        } finally {
                                            if (bot._bodyDigLockOwner === 'unstuck:step-edge-notch') {
                                                bot._bodyDigLockOwner = null;
                                                bot._bodyDigLockUntil = 0;
                                            }
                                        }
                                        motionLog('step_edge.notch.end', {
                                            dir: [dx, dz],
                                            ...notch,
                                            end: { x: +end.x.toFixed(3), y: +end.y.toFixed(3), z: +end.z.toFixed(3) },
                                        });
                                    }
                                }
                                motionLog('step_edge.end', {
                                    ok,
                                    dir: [dx, dz],
                                    start: { x: +start.x.toFixed(3), y: +start.y.toFixed(3), z: +start.z.toFixed(3) },
                                    end: { x: +end.x.toFixed(3), y: +end.y.toFixed(3), z: +end.z.toFixed(3) },
                                    maxRise: +(maxY - start.y).toFixed(3),
                                    targetDist: +targetDistFrom(end).toFixed(3),
                                    settledInTarget: settledInTarget(end),
                                    notch,
                                });
                                try {
                                    fs.appendFileSync('bots/_supervisor/progress.txt',
                                        `[${new Date().toISOString()}] [step-edge] assist end ok=${ok} y=${start.y.toFixed(2)}→${end.y.toFixed(2)} dist=${targetDistFrom(end).toFixed(2)} settled=${settledInTarget(end)}${notch ? ' notch=' + (notch.ok ? 'ok' : 'fail') : ''}\n`);
                                } catch (e) {}
                            } catch (e) {
                                try { bot.clearControlStates(); } catch (e2) {}
                                motionLog('step_edge.end', { ok: false, error: e.message, dir: [dx, dz] });
                            } finally {
                                if (bot._bodyMoveLockOwner === 'unstuck:step-edge') {
                                    bot._bodyMoveLockOwner = null;
                                    bot._bodyMoveLockUntil = 0;
                                }
                            }
                        });
                    }
                    this.step_prev_location = p.clone();
                    this.step_prev_time = now;
                }
            } catch (e) {}
            if (this.prev_location
                && this.prev_stall_key === stallContext.key
                && this.prev_location.distanceTo(bot.entity.position) < this.distance) {
                this.stuck_time += (Date.now() - this.last_time) / 1000;
            }
            else {
                this.prev_location = bot.entity.position.clone();
                this.prev_stall_key = stallContext.key;
                this.stuck_time = 0;
                this.prev_dig_block = null;
            }
            if (this.stuck_time > this.max_stuck_time) {
                this.stuck_time = 0;
                const stallPos = bot.entity.position.clone();
                const recovery = stallContext.recovery;
                const shouldReport = !this.last_report_pos
                    || this.last_report_pos.distanceTo(stallPos) > 4
                    || Date.now() - this.last_report_at > 60000;
                if (shouldReport) {
                    this.last_report_at = Date.now();
                    this.last_report_pos = stallPos.clone();
                }
                execute(this, agent, async () => {
                    try {
                        bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null);
                        bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop();
                        bot.clearControlStates();
                    } catch (e) { /* pathfinder may already be torn down */ }
                    await new Promise(resolve => setTimeout(resolve, 150));
                    const moved = recoveryMovedEnough(stallPos, bot.entity?.position, 1.5);
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [stall] intent=${stallContext.intent} owner=${stallContext.owner || '-'} recovery=${recovery} moved=${moved} @${Math.floor(stallPos.x)},${Math.floor(stallPos.y)},${Math.floor(stallPos.z)} — cancelled stale route; task/mobility will replan (no generic moveAway, no reconnect)\n`);
                    } catch (e) { /* diagnostics must never block recovery */ }
                    if (shouldReport) {
                        say(agent, recovery === 'yield-confinement'
                            ? 'That route is blocked in this confined space; yielding to local escape planning.'
                            : 'That route stopped making progress; cancelling it and replanning.');
                    }
                });
            }
            this.last_time = Date.now();
        },
        unpause: function () {
            this.prev_location = null;
            this.stuck_time = 0;
            this.prev_dig_block = null;
            this.prev_stall_key = null;
            this.step_prev_location = null;
            this.rb_anchor = null;
            this.rb_prevPos = null;
            this.rb_awaySince = 0;
            this.rb_snaps = [];
        }
    },
    {
        name: 'cowardice',
        description: 'Run away from enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: false, // off: conflicts with self_defense (caused flee/fight thrash and paralysis). Retreat is handled by self_preservation at low health.
        active: false,
        update: async function (agent) {
            const enemy = world.getNearestEntityWhere(agent.bot, entity => mc.isHostile(entity), 16);
            if (enemy && await world.isClearPath(agent.bot, enemy)) {
                say(agent, `Aaa! A ${enemy.name.replace("_", " ")}!`);
                execute(this, agent, async () => {
                    await skills.avoidEnemies(agent.bot, 24);
                });
            }
        }
    },
    {
        name: 'self_defense',
        description: 'Attack nearby enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            // Balance survival vs. getting work done (like a player):
            // - normally only clear CLOSE threats (<=5) so we don't abandon mining/
            //   chopping to chase every distant mob (that paralysis stopped all
            //   resource gathering).
            // - if we were just hit (skeleton arrow / zombie), expand to 12 and
            //   fight back so ranged/sneaky attackers don't get free damage.
            // isClearPath intentionally removed so corner/behind-block mobs count.
            const bot = agent.bot;
            // ★C360: entityHurt 监听懒注册(挂 bot, 随 bot 重建自然重挂) — 记"哪只怪最近掉过血",
            // 是 fight-cycle "打到了没有"的服务端实证信号 (recordFightOutcome 用)。
            if (!bot._futileHurtSub) {
                bot._futileHurtSub = true;
                bot.on('entityHurt', (ent) => {
                    try {
                        if (!ent || ent.id == null || (bot.entity && ent.id === bot.entity.id)) return;
                        let mh = bot._mobHurtAt;
                        if (!(mh instanceof Map)) { mh = new Map(); bot._mobHurtAt = mh; }
                        mh.set(ent.id, Date.now());
                        if (mh.size > 64) { const cut = Date.now() - 60000; for (const [k, v] of mh) { if (v < cut) mh.delete(k); } }
                    } catch (e) {}
                });
            }
            const recentlyHurt = Date.now() - bot.lastDamageTime < 2500;
            // ★C360 挨打必还手: 刚被打中 → 臂展内的黑名单 mob 立即恢复可打 (真威胁不豁免)。
            if (recentlyHurt) unblacklistAttackers(bot, 'self_defense');
            // ★T-0182 #11: armoredSoloBrawl (16b 内单怪) 让 shouldFlee 不逃 — 接收方 self_defense 的索敌半径必须同样覆盖
            //   16b, 否则 12–16b 的骷髅射过来时"不逃也不打"。
            const range = recentlyHurt ? (armoredSoloBrawl(bot) ? 16 : 12) : 5;
            // EXCLUDE creepers — meleeing one = it detonates = death ("Fighting creeper!"
            // was a suicidal conflict with self_preservation's back-off reflex). Creepers are
            // handled ONLY by self_pres (sprint to >9 blocks). self_defense never engages them.
            // ★C360: 黑名单(futile-fight 断路器)mob 不 engage — 见 recordFightOutcome 注释。
            const enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !/creeper/i.test(entity.name || '') && !isFutileMob(bot, entity), range);
            // Combat is selected from the live threat and available equipment, never
            // from an absolute-health gate. Without a weapon we leave the body to the
            // other threat handlers; a shield only selects the guarded combat path.
            let hasWeapon = bot.inventory.items().some(i => /_sword$|_axe$/.test(i.name));
            // ★T-0168 后续: no sword/axe but being hit by ONE melee mob → swing back with the best pick
            // (a human never stands there taking hits). Durability policy in skills.fallbackPickWeapon.
            // defendSelf's equipHighestAttack already falls back to picks once engaged.
            if (!hasWeapon && recentlyHurt && enemy && !/skeleton|stray|creeper|witch|ghast|blaze|pillager/i.test(enemy.name || '')) {
                try {
                    const _melee8 = Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && mc.isHostile(e) && e.position.distanceTo(bot.entity.position) < 8).length;
                    const _pick = _melee8 === 1 ? skills.fallbackPickWeapon(bot.inventory.items()) : null;
                    if (_pick) {
                        hasWeapon = true;
                        if (Date.now() - (this._pickFightLogAt || 0) > 8000) {
                            this._pickFightLogAt = Date.now();
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_defense] no sword — fighting ${enemy.name} with ${_pick} (T-0168) hp=${Math.round(bot.health)}\n`); } catch (e) {}
                        }
                    }
                } catch (e) {}
            }
            // ★T-0206 death #16 先手: 01:43:17–22 僵尸 15b→5.3b 走过来, bot 空手站着 (未挨打索敌只有 5b), 01:43:23 被先手 −3。
            //   人类看见怪走近就先把剑拿在手上 — 只换手持物, 不夺身体; 正在挖时不换 (会打断挖掘)。
            if (!enemy && hasWeapon && !bot.targetDigBlock && Date.now() - (this._preEquipAt || 0) > 3000) {
                try {
                    const _closing = world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !/creeper|skeleton|stray|pillager|witch/i.test(e.name || ''), 8);
                    const _held = bot.heldItem ? bot.heldItem.name : '';
                    if (_closing && !/_sword$|_axe$/.test(_held)) {
                        this._preEquipAt = Date.now();
                        const _w = bot.inventory.items().filter(i => /_sword$|_axe$/.test(i.name) && !/pickaxe/.test(i.name))
                            .sort((a, b) => (/_sword$/.test(b.name) ? 1 : 0) - (/_sword$/.test(a.name) ? 1 : 0))[0];
                        if (_w) bot.equip(_w, 'hand').catch(() => {});
                    }
                } catch (e) {}
            }
            const hasShield = bot.inventory.items().some(i => i.name === 'shield') || (bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield');
            // ★T-0182 (普查 #13/#23): count the swarm with the SAME reach/height-filtered set self_preservation uses
            //   (shouldFlee's "can win"/"swarmed" decision). Raw mc.isHostile counted walled/elevated mobs here but
            //   not there → self_preservation said "fight", self_defense said "swarmed, flee" → neither acted.
            let swarmed;
            try {
                const _spm = modes_list.find(m => m.name === 'self_preservation');
                const _hs = (_spm && typeof _spm.nearbyHostiles === 'function') ? _spm.nearbyHostiles(bot) : null;
                swarmed = _hs ? (_hs.filter(e => e.position && e.position.distanceTo(bot.entity.position) < 8).length >= 3
                        && _hs.some(e => e.position && e.position.distanceTo(bot.entity.position) < 6))
                    : (world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 6) &&
                        Object.values(bot.entities).filter(e => e && mc.isHostile(e) && e.position && e.position.distanceTo(bot.entity.position) < 8).length >= 3);
            } catch (e) { swarmed = false; }
            // ★C353 (T-0063): DISENGAGE the unreachable ranged trap. If we're boxed in a closed pocket
            // and the only threat is a wall-blocked skeleton/stray/pillager we can never melee, stop
            // whiffing at it — return so mobility's POCKET escape (idx 2948, otherwise starved by our
            // active=true break) and the kernel's GET_FOOD can take the wheel. Re-arms the instant a
            // melee/point-blank mob shows up or we break out of the pocket (rangedUnreachableTrap→false).
            if (rangedUnreachableTrap(bot)) {
                try {
                    if (!this._lastTrapLog || Date.now() - this._lastTrapLog > 8000) {
                        this._lastTrapLog = Date.now();
                        const p = bot.entity.position.floored();
                        fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_defense] DISENGAGE ranged-unreachable-trap mob=${bot._mobility ? bot._mobility.state : '-'} enclosed=${!!(bot._mobility && bot._mobility.enclosed)} pos=${p.x},${p.y},${p.z} — yield to escape/food\n`);
                    }
                } catch (e) {}
                // ★T-0182 #24 (death #13 00:23:44: 洞里被 6.4b 骷髅连射 hp12→4→0, 两次 DISENGAGE 让位, 接手方
                //   mobility=FREE 不动、kernel 在挖铁 → 无人掌舵)。让位 ≠ 放手挨射: 正在被远程命中时, 本拍自己接手 ——
                //   ① 朝射手垫块挡视线 (人类第一反应, 最便宜最快); ② 挡不住 → self_preservation.sprintFlee
                //   (地下沿面包屑回撤, backtrackTarget 已滤掉爬不回去的来路)。
                try {
                    const _shooter = recentlyHurt
                        ? world.getNearestEntityWhere(bot, e => mc.isHostile(e) && /skeleton|stray|pillager/i.test(e.name || ''), 16)
                        : null;
                    if (_shooter && Date.now() - (this._coverAt || 0) > 1500) {
                        this._coverAt = Date.now();
                        execute(this, agent, async () => {
                            let r = null;
                            try { r = await skills.coverFromShooter(bot, _shooter, { tag: 'self_defense' }); } catch (e) {}
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_defense] shot while disengaged by ${_shooter.name} d=${_shooter.position.distanceTo(bot.entity.position).toFixed(1)} hp=${Math.round(bot.health)} → cover ${r ? `${r.why} placed=${r.placed}` : 'error'}${r && r.covered ? '' : ' → backtrack/flee'} (T-0182 #24)\n`); } catch (e) {}
                            if (r && r.covered) return;
                            const _sp = modes_list.find(m => m.name === 'self_preservation');
                            if (_sp && typeof _sp.sprintFlee === 'function') await _sp.sprintFlee(agent);
                        });
                    }
                } catch (e) {}
                return;
            }
            // ★T-0242 (death #51): unarmored vs ≥3 melee (≥4 armored) within 6b = can't win — don't start, and abort mid-fight
            //   the moment it becomes true (self_preservation takes over: pillar / break away / wall off).
            const _outmatched = () => meleeSwarmOutmatched({ meleeNear: countMeleeNear(bot, 6), armored: wearingArmor(bot) });
            if (enemy && hasWeapon && !swarmed && _outmatched()) {
                if (Date.now() - (this._outmatchedLogAt || 0) > 8000) {
                    this._outmatchedLogAt = Date.now();
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [self_defense] outmatched: ${countMeleeNear(bot, 6)} melee ≤6b, armored=${wearingArmor(bot)} — not engaging, leaving it to self_preservation (T-0242)\n`); } catch (e) {}
                }
            }
            else if (enemy && hasWeapon && !swarmed) {
                say(agent, `Fighting ${enemy.name}!`);
                // ★C360: fight-cycle 快照 — cycle 结束时 recordFightOutcome 对照它判"这轮有无进展"。
                const cycle = { id: enemy.id, name: enemy.name, t0: Date.now(), dist0: enemy.position.distanceTo(bot.entity.position) };
                execute(this, agent, async () => {
                    try {
                        if (hasShield) { try { await skills.customSkill(bot, 'shieldFight', range, 14000, { abortIf: _outmatched }); } catch (e) { await skills.defendSelf(bot, range, { abortIf: _outmatched }); } }
                        else await skills.defendSelf(bot, range, { abortIf: _outmatched });
                    } finally {
                        recordFightOutcome(bot, cycle);
                    }
                });
            }
        }
    },
    {
        name: 'heading_tracker',
        description: 'Pure observer: record recent horizontal travel heading so flee can keep charging toward the original goal.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer: must tick even while a sticky skill / march is executing
        // ★2026-07-13 (用户实观 "行军途中被打却随机方向逃"): sprintFlee 的"朝原目标逃"原本只认
        //   bot._lastPathGoalInfo — 那只在 skills.goToGoal 主动寻路时才写。但很多行军是 land-bias
        //   raw-traverse / migrate march / skill 内部 setControlState 前进, 不写它 → 挨打瞬间 goalPt=null
        //   → 落 safeFleeTarget(纯离怪最远, 随怪每拍抖动)=看起来随机。这里每 tick 记录"真实行进方向"
        //   (~0.5s 净水平位移, 阈值滤掉原地微动/knockback), sprintFlee 无寻路目标时回退到它继续朝原向冲。
        _trail: [],
        update: function (agent) {
            try {
                const bot = agent.bot;
                const p = bot && bot.entity && bot.entity.position;
                if (!p) return;
                const now = Date.now();
                // ★T-0180 ③ breadcrumbs: cells we actually walked (every ≥2b, on ground, last 40) — sprintFlee backtracks
                //   along these underground instead of charging into an unexplored cave.
                try {
                    const bc = (bot._breadcrumbs = bot._breadcrumbs || []);
                    const lastC = bc[bc.length - 1];
                    if (bot.entity.onGround && (!lastC || Math.hypot(p.x - lastC.x, p.y - lastC.y, p.z - lastC.z) >= 2)) {
                        bc.push({ x: p.x, y: p.y, z: p.z, t: now });
                        if (bc.length > 40) bc.shift();
                    }
                } catch (e) {}
                this._trail.push({ x: p.x, z: p.z, t: now });
                while (this._trail.length && now - this._trail[0].t > 1200) this._trail.shift();
                const old = this._trail.find(q => now - q.t >= 500);
                if (!old) return;
                const dx = p.x - old.x, dz = p.z - old.z;
                const d = Math.hypot(dx, dz);
                if (d >= 0.6) {   // 显著行进才更新(≈>1.2格/s); 微动/knockback 抖动被滤掉, 保留最后一次真行进方向
                    bot._recentMoveDir = { x: dx / d, z: dz / d };
                    bot._recentMoveDirAt = now;
                }
            } catch (e) {}
        }
    },
    {
        name: 'threat_radar',
        description: 'See hostiles BEFORE they see us (24-block scan); flight-record every engagement.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer: must tick even while a sticky skill is executing
        last_tick: 0, known: {}, engaged: false, lastHp: 20, logSize: 0,
        update: async function (agent) {
            // ★威胁雷达+战斗黑匣子 (用户: ①索敌必须永远比怪先知道 ②怪一注意到就进详细
            // 日志模式,事后能还原图景). 24格扫描(超过怪16格仇恨半径=先手知情);任何敌对
            // 进入16格=交战,1Hz连拍快照进 combat_log.jsonl: 自身pos/hp/速度/手持/onGround
            // +全部敌对的名字/距离/坐标+受击事件 — 死因复盘从"遗体照片"升级为"全程录像"。
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.last_tick < 1000) return;
            this.last_tick = now;
            // ★DEV CHEAT CHANNEL (validation): always-on (works under any sticky incl. kernelDriver) — chat
            // each /command line from cheat.txt, then clear it. Lets the supervisor force time/give/setblock
            // to fast-validate new behaviors in-game (validation-not-mock, just faster than natural cycles).
            try {
                const _cf = 'bots/_supervisor/cheat.txt';
                if (fs.existsSync(_cf)) {
                    const _cmds = fs.readFileSync(_cf, 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
                    if (_cmds.length) {
                        try { fs.writeFileSync(_cf, ''); } catch (e) {}   // clear FIRST → never re-run a command
                        (async () => { for (const c of _cmds) { try { bot.chat(c); } catch (e) {} await new Promise(r => setTimeout(r, 150)); } })();
                    }
                }
            } catch (e) {}
            const HR = /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|phantom|slime|enderman|pillager|vindicator|silverfish|cave_spider/i;
            let mobs = [];
            try {
                const me = bot.entity.position;
                mobs = Object.values(bot.entities)
                    .filter(e => e && e.position && e.name && HR.test(e.name) && e.position.distanceTo(me) < 24)
                    .map(e => ({ id: e.id, name: e.name, d: +e.position.distanceTo(me).toFixed(1), x: Math.round(e.position.x), y: Math.round(e.position.y), z: Math.round(e.position.z) }));
            } catch (e) { return; }
            // ★2026-07-08 用户令 连通性判据 (「看连通性别无脑逃跑」): 后台每 ~1.5s 给最近几只【非 creeper】
            //   敌对算"够不够得到 bot" → 缓存 bot._threatReach[id]={connected,at}, 供 self_preservation 的
            //   nearbyHostiles 同步读, 过滤掉够不到的怪 (不再对隔墙/隔沟的怪风筝/躲藏)。近战怪 → world.isClearPath
            //   (走位连通); 射手 (skeleton/stray/pillager/witch/blaze/ghast) → hasLineOfSight (箭走直线)。
            //   creeper 不算 (归 nearestCreeper 全反应, 天然不进此门)。异步+限最近3只+1.5s 节流防 ELOOP
            //   ([[pathfinding-cost-tuning]]); 无怪时零成本。fail-safe 在 nearbyHostiles 侧: 未知/过期一律当能够到。
            try {
                if (!bot._threatReach) bot._threatReach = {};
                if (now - (this._reachAt || 0) >= 1500) {
                    this._reachAt = now;
                    const me3 = bot.entity.position;
                    const _RANGED = /skeleton|stray|pillager|witch|blaze|ghast/i;
                    const cand = Object.values(bot.entities)
                        .filter(e => e && e.position && e.name && mc.isHostile(e) && !/creeper/i.test(e.name)
                            && e.position.distanceTo(me3) < 12)
                        .sort((a, b) => a.position.distanceTo(me3) - b.position.distanceTo(me3))
                        .slice(0, 3);   // 只算最近 3 只 (够近才致命, 远怪误判也低风险)
                    for (const e of cand) {
                        let connected;
                        if (_RANGED.test(e.name)) connected = hasLineOfSight(bot, e);
                        else { try { connected = await world.isClearPath(bot, e); } catch (e2) { connected = true; } }
                        bot._threatReach[e.id] = { connected: !!connected, at: Date.now() };
                    }
                    for (const id of Object.keys(bot._threatReach)) {
                        if (Date.now() - bot._threatReach[id].at > 5000) delete bot._threatReach[id];   // 过期清理
                    }
                }
            } catch (e) {}
            // god's-eye feed: latest 24-block radar snapshot for the overseer process
            // (bots/_supervisor/overseer.mjs). Overwritten every 5s — cheap, and gives
            // the risk engine live mob positions even when nothing is engaged yet.
            if (!this.lastSnap || now - this.lastSnap > 5000) {
                this.lastSnap = now;
                try {
                    const p = bot.entity.position;
                    fs.writeFileSync('bots/_supervisor/radar.json', JSON.stringify({
                        ts: now, pos: [Math.round(p.x), Math.round(p.y), Math.round(p.z)], mobs,
                    }));
                } catch (e) {}
            }
            const W = (rec) => {
                try {
                    const line = JSON.stringify(rec) + '\n';
                    appendTelemetry('combat_log.jsonl', line, { json: false });
                } catch (e) {}
            };
            // 雷达: 新接触即记录 (先手知情)
            for (const m of mobs) {
                if (!this.known[m.id]) {
                    this.known[m.id] = now;
                    W({ t: new Date().toISOString(), ev: 'radar_contact', mob: m.name, d: m.d, at: [m.x, m.y, m.z] });
                }
            }
            for (const k of Object.keys(this.known)) { if (!mobs.some(m => m.id == k)) delete this.known[k]; }
            // 交战判定: 16格内有敌对(怪的仇恨半径) 或 本tick掉血
            const near = mobs.filter(m => m.d <= 16);
            const hurt = bot.health < this.lastHp - 0.4;
            if (hurt) {
                W({ t: new Date().toISOString(), ev: 'HURT', dmg: +(this.lastHp - bot.health).toFixed(1), hp: +bot.health.toFixed(1), mobs });
                // ★C360 挨打必还手(第二入口): threat_radar always:true, sticky 技能期间 self_defense.update
                // 可能不跑 — 这里兜底摘除臂展内黑名单 mob, 下一拍 self_defense 就能还手。
                unblacklistAttackers(bot, 'threat_radar');
            }
            this.lastHp = bot.health;
            if (near.length || hurt) {
                if (!this.engaged) { this.engaged = true; W({ t: new Date().toISOString(), ev: 'ENGAGE' }); }
                const me = bot.entity.position, v = bot.entity.velocity || {};
                W({
                    t: new Date().toISOString(), ev: 'tick',
                    pos: [+me.x.toFixed(1), +me.y.toFixed(1), +me.z.toFixed(1)],
                    hp: +bot.health.toFixed(1), food: bot.food,
                    held: (bot.heldItem && bot.heldItem.name) || 'empty',
                    ground: !!bot.entity.onGround,
                    vy: +(v.y || 0).toFixed(2),
                    act: (bot.modes && bot.modes.behavior_log ? '' : '') || (agent.actions && agent.actions.currentActionLabel) || '',
                    mobs,
                });
            } else if (this.engaged && mobs.every(m => m.d > 20)) {
                this.engaged = false;
                W({ t: new Date().toISOString(), ev: 'DISENGAGE', hp: +bot.health.toFixed(1) });
            }
        }
    },
    {
        name: 'reflex_watchdog',
        description: 'Force-release a wedged self_preservation execute (taking damage, standing still, reflex locked).',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure supervisor: must tick even while everything else is wedged
        lastPos: null, lastMove: 0, lastHp: 20, hurtAt: 0, releasedAt: 0,
        update: async function (agent) {
            // ★Death #264 (blackbox): bot floated DEAD STILL at y61 surface water for 30+s
            // and drowned at full daylight, zero mobs — act showed self_preservation active
            // the whole time, yet the (fully capable) y>=55 swim-to-shore branch never ran.
            // Mechanism: an earlier execute() (pathfinder await that never resolves) leaves
            // the mode active=true forever, and the scheduler's !mode.active gate means NO
            // new emergency can ever be handled. This is the mirror image of the blackbox
            // scheduler trap: there a mode never STARTED, here one never ENDS.
            // Detector: taking damage + hasn't moved 0.5 blocks in 8s + self_preservation
            // active = the life-saving reflex itself is wedged. Release: interrupt flag +
            // clear controls + pathfinder.setGoal(null) (the actual key for a hung
            // goToPosition promise). If still wedged 20s later, force active=false so the
            // scheduler can re-enter the correct branch — a re-entry race beats dying still.
            const bot = agent.bot;
            const now = Date.now();
            try {
                const p = bot.entity.position;
                // ★C346 (T-0091): lastMove must measure HORIZONTAL displacement only. The old
                // 3D distanceTo>0.5 was DEFEATED by a SWIM piston-bob: a bot at a head-hole +
                // all-water topology jumps up into the hole and falls back, y oscillating 60↔62.7
                // (Δy≈2.7 > 0.5) every tick → lastMove reset EVERY frame → frozen(8s)/idleWedge(30s)/
                // waterThreat(6s) NEVER trip → 15min+ pin, two kicks couldn't break it (live
                // 2026-06-24 @51,62,2 mob=SWIM, "In water — getting out" ×∞). Vertical bob is NOT
                // progress; net horizontal motion is. (Legit vertical work — pillaring, a mining
                // shaft — isn't a stall: those advance the goal and don't sit healthy-still; this
                // gate only feeds the wedge detectors, so ignoring Δy can only ADD coverage, never
                // mis-flag real progress. The 0.5 threshold already tolerated normal jump/step Δy.)
                const dxz = this.lastPos ? Math.hypot(p.x - this.lastPos.x, p.z - this.lastPos.z) : Infinity;
                if (!this.lastPos || dxz > 0.5) { this.lastPos = p.clone(); this.lastMove = now; }
                if (bot.health < this.lastHp - 0.4) this.hurtAt = now;
                this.lastHp = bot.health;
                // ★C287 SUFFOCATION SELF-RESCUE (always-on — T-0006: badlands bunkerDown digs DOWN
                // in sand → the unsupported red_sand column above the 1-wide shaft collapses onto the
                // head; death_log ×3 all coveredAbove+hostile0, hp 11→5.5→0 in 5s). The head-dig
                // reflex lives in self_preservation(1136)/mobility(ENTOMBED) — both NON-always-on, so
                // while bunkerDown's 5s night-dwell holds self_preservation ACTIVE, ModeController
                // (modes.js:61 `!mode.active` gate + `if active break`) SKIPS their update → the
                // reflex can't fire for ~5s → 2hp/s suffocation kills. This supervisor is always-on,
                // so it catches it in ~1 tick. Head solid (not water=drowning / lava=fire, handled
                // elsewhere) + just took damage + no melee mob in our face = suffocating → unstick the
                // execute holding the body (so it can't re-bury) and dig the head clear NOW (bounded,
                // so a hung dig can never wedge the supervisor itself).
                try {
                    const sp0 = bot.entity.position;
                    const headB = bot.blockAt(sp0.offset(0, 1, 0));
                    const solidHead = headB && headB.boundingBox === 'block' && !/water|lava/.test(headB.name || '');
                    const recentlyHurt = now - this.hurtAt < 2500;
                    const meleeAdj = Object.values(bot.entities || {}).some(e => e && e.position && mc.isHostile(e)
                        && !/skeleton|stray/i.test(e.name || '') && e.position.distanceTo(sp0) < 2.5);
                    if (solidHead && recentlyHurt && !meleeAdj && now - (this._suffocAt || 0) > 1500) {
                        this._suffocAt = now;
                        for (const mn of ['self_preservation', 'mobility']) { const m = modes_list.find(x => x.name === mn); if (m) m.active = false; }
                        try { bot.interrupt_code = true; } catch (e) {}
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [reflex_watchdog] ★SUFFOCATION self-rescue: head=${headB.name} hp=${Math.round(bot.health)} pos=${Math.floor(sp0.x)},${Math.floor(sp0.y)},${Math.floor(sp0.z)} — dig out NOW (always-on, bunker dwell can't gate this)\n`);
                        } catch (e) {}
                        // ★T-0172 ②: under a gravity COLUMN digging the head block just drops the next one in
                        // (death #9: 6 digs, hp13→1). Step sideways out from under it instead; only a single
                        // gravity block / no usable side column falls back to the old head dig.
                        let _escDir = null;
                        try { _escDir = skills.suffocationEscapeDir((q) => bot.blockAt(q), sp0.floored()); } catch (e) {}
                        if (_escDir) {
                            const f0 = sp0.floored();
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [reflex_watchdog] ★SUFFOCATION under a gravity column — sidestep ${_escDir.join(',')} instead of digging up (T-0172)\n`); } catch (e) {}
                            for (const q of [f0.offset(_escDir[0], 1, _escDir[1]), f0.offset(_escDir[0], 0, _escDir[1])]) {
                                const b = bot.blockAt(q);
                                if (b && b.boundingBox === 'block') {
                                    try { await bot.tool.equipForBlock(b); } catch (e) {}
                                    try { await Promise.race([bot.dig(b, true), new Promise((_, rej) => setTimeout(() => rej(new Error('suffoc-side-timeout')), 3000))]); }
                                    catch (e) { try { bot.stopDigging(); } catch (_) {} }
                                }
                            }
                            try {
                                await bot.lookAt(f0.offset(_escDir[0] + 0.5, 0.5, _escDir[1] + 0.5), true);
                                bot.setControlState('forward', true);
                                await new Promise(r => setTimeout(r, 600));
                            } catch (e) {} finally { try { bot.setControlState('forward', false); } catch (e) {} }
                            return;
                        }
                        // ★T-0268 (death #55 05:30:35-43Z: one head dig per 1.5s while the gravel column refilled it, mobility digging
                        //   other cells at the same time, T-0131 refusing at hp≤4 → dead in 8s): dig the head cell again and again until
                        //   it is air; other digs yield and gravity gates are exempt while it runs (skills.suffocationRescueActive).
                        let _sr = null;
                        try { _sr = await skills.digOutOfSuffocation(bot, { maxMs: skills.SUFFOCATION_RESCUE_MS }); } catch (e) {}
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [reflex_watchdog] ★SUFFOCATION dig-out: ${_sr && _sr.cleared ? 'head clear' : 'NOT clear'} after ${_sr ? _sr.digs : '?'} digs hp=${Math.round(bot.health)} (T-0268)\n`); } catch (e) {}
                        return;
                    }
                } catch (e) {}
                // ★T-0182 UNOWNED-DANGER FALLBACK (监工通律: 让位必须有人接). In danger (hurt ≤2.5s ago, or head in
                //   water with O2<10) and NOBODY is driving the body for ≥3s (no non-always mode active, no dig, no
                //   pathfinder motion, no movement key held) → take it back: swim up / flee (exposed) / bunker.
                //   Catches every "yield to X, but X isn't there yet" gap generically (T-0168 / T-0180 shapes).
                try {
                    const _sp1 = bot.entity.position;
                    const _hb1 = bot.blockAt(_sp1.floored().offset(0, 1, 0));
                    const _headInWater = /water/.test((_hb1 && _hb1.name) || '');
                    const _hurt = now - this.hurtAt < 2500;
                    const _drownNow = _headInWater && Number.isFinite(bot.oxygenLevel) && bot.oxygenLevel < 10;
                    // "owned" = something is EFFECTIVELY driving: real displacement (≥0.8b in the last 3s) or a dig in
                    // progress. (普查 #36: 'any mode active / any key held / pathfinder isMoving' counted a holding execute,
                    // a futile jump against a cap, or a stuck path as "owned" — exactly the gaps that kill.)
                    // ★C383: displacement only counts when something was actually driving (key held / pathfinder goal) —
                    //   arrow knockback + falling moved an idle bot ~4b in death #13 (effectivelyOwned).
                    const _tr = (this._ownTrail = (this._ownTrail || []).filter(q => now - q.t <= 3000));
                    let _drv = false;
                    try {
                        const _cs = bot.controlState || {};
                        _drv = !!(_cs.forward || _cs.back || _cs.left || _cs.right || _cs.jump || _cs.sprint || (bot.pathfinder && bot.pathfinder.goal));
                    } catch (e) {}
                    _tr.push({ t: now, x: _sp1.x, y: _sp1.y, z: _sp1.z, drv: _drv });
                    let _owned = effectivelyOwned(_tr, now);
                    try { if (!_owned && bot.targetDigBlock) _owned = true; } catch (e) {}
                    if (_owned || !(_hurt || _drownNow)) this._unownedSince = 0;
                    else if (!this._unownedSince) this._unownedSince = now;
                    const _act = unownedDangerAction({
                        unownedMs: this._unownedSince ? now - this._unownedSince : 0,
                        hurtRecently: _hurt, headInWater: _headInWater, oxygen: bot.oxygenLevel,
                        exposed: _sp1.y >= 50 && !(bot._mobility && bot._mobility.enclosed),
                        threshold: unownedDangerThreshold(bot.health),
                        hostileNear: (() => { try { return !!world.getNearestEntityWhere(bot, e => mc.isHostile(e), 10); } catch (e) { return true; } })(),
                    });
                    if (_act && now - (this._unownedActAt || 0) > 6000) {
                        this._unownedActAt = now; this._unownedSince = 0;
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [reflex_watchdog] ★UNOWNED DANGER ≥${UNOWNED_DANGER_MS}ms (hp=${Math.round(bot.health)} O2=${bot.oxygenLevel} headInWater=${_headInWater} mob=${(bot._mobility && bot._mobility.state) || '-'}) — nobody driving, taking back: ${_act} (T-0182)\n`); } catch (e) {}
                        const _spMode = modes_list.find(x => x.name === 'self_preservation');
                        if (_act === 'swim') {
                            try { bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false); } catch (e) {} }, 1500); } catch (e) {}
                        } else if (_spMode && _act === 'flee' && typeof _spMode.sprintFlee === 'function') {
                            execute(_spMode, agent, () => _spMode.sprintFlee(agent));
                        } else if (_spMode && typeof _spMode.bunkerDown === 'function') {
                            _spMode.bunkerCooldownUntil = 0;   // 普查 #17: a no-mob seal-fail cooldown would make this a no-op
                            execute(_spMode, agent, () => _spMode.bunkerDown(agent));
                        }
                        return;
                    }
                } catch (e) {}
                // ★PIN-BREAKER (layer-independent): pinned within ~10b for 15+ min means
                // SOME long loop (any layer — prepNether night-hold, chopWood, a skill
                // await) is holding control while making zero progress. Fire a forced
                // interrupt once a minute: every well-behaved loop honors interrupt_code
                // and returns, control flows back to missionNether's top-of-loop where
                // the BREAKOUT last-resort lives. (The mission-layer stagnation timer
                // could never fire while a child loop held the stack — same trap as the
                // chopWood deep-dig; an always-mode is the only layer that sees it all.)
                // ★2026-07-09 用户令 (admin 意志 = 独占 / 绝对 · 全程让位): admin LLM 任务【全程】pin-breaker
                //   整体让位 —— 任务可能正当地在 ~10 格内久留 (原地建造 / 小范围采集 / LLM 思考间隙), 15min
                //   "钉住" 是任务在干活不是死锁。此反射 always-on、直接在 update 里干活不走 execute(), 所以
                //   execute() 的 admin 独占门 (7208) 覆盖不到它 —— 这里单独补门。强制 interrupt 会夺走 admin 的
                //   身体 / 打断 LLM 在途动作 (正是用户报的 bug: "全程 admin llm 任务情况下根本不该触发这个")。
                //   走 reset 分支: 每拍把 pin 窗口钉到 now (admin 时间绝不累计成 kick) 且跳过下方 kick body;
                //   任务真卡死由 AdminMission 的 deadline + onNoProgress 自评兜底, 不靠 watchdog 强拆。致命态
                //   adminExclusiveActive 自返回 false → 放行 (下方"受伤/溺水 wedged-reflex"保命网照常运行)。
                const _adminHold = adminExclusiveActive(bot);
                if (_adminHold || !this.pinAnchor || bot.entity.position.distanceTo(this.pinAnchor) > 10) {
                    // Moved out of the pin zone (or admin owns the body) — the wedge/livelock broke.
                    // Clear the kick counter and persistent-pin escalation flags so the next pin gets a
                    // fresh window (and a fresh, un-backed-off cadence).
                    this.pinAnchor = bot.entity.position.clone(); this.pinAt = now; this.pinKick = 0; this.pinKickCount = 0;
                    try { bot._persistentPinKicks = 0; bot._persistentPinSince = 0; } catch (e) {}
                    if (_adminHold) {
                        // Also clear the pocket-fuse anchor so its 12-min budget doesn't count admin time,
                        // and drop a throttled breadcrumb that the pin-breaker stood down for admin.
                        try { bot._exemptAnchor = null; } catch (e) {}
                        if (now - (bot._lastPinAdminExemptAt || 0) > 60000) {
                            bot._lastPinAdminExemptAt = now;
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] admin 独占期 pin-breaker 让位: extIntent 新鲜 — 不强制 interrupt (任务卡死由 AdminMission deadline/onNoProgress 兜底)\n`);
                            } catch (e) {}
                        }
                    }
                } else if (now - this.pinAt > 5 * 60 * 1000
                           // ★BACKOFF (livelock fix, C2xx): the kick used to fire every 60s
                           // forever. When the underlying pin can't be broken by a forced
                           // interrupt (food desert / no wood — C229/C233), re-kicking every
                           // minute is pure churn: cancel→bridge re-arms the SAME sticky in 8s→
                           // re-deadlock→kick again, stacking with reconnect storms. Grow the
                           // interval with each ineffective kick (1m→2m→4m→8m cap) so the reflex
                           // CONVERGES instead of spinning; once kicks prove useless we escalate
                           // to a signal (see the kick block below). The counter resets the
                           // instant the bot leaves the pin zone, so a kick that DOES work pays
                           // no backoff penalty next time.
                           && now - (this.pinKick || 0) > pinKickIntervalMs(this.pinKickCount || 0)) {   // framework/mobility_signals.js
                    // ★BUNKER EXEMPTION (idle-wedge 同款,pin-breaker 漏了这层 — 实拍: 夜间
                    // 蹲坑驻留>5min 被判 pinned,每60s强拆一次,bot被踢到夜间地表乱跑,撞上
                    // enderman 拉响 risk83。正当夜蹲(夜间+头顶有盖)的"钉住"是庇护不是死锁。)
                    let nightBunker = false;
                    let coveredNow = false;
                    const tP = (bot.time && bot.time.timeOfDay) || 0;
                    for (let dyP = 1; dyP <= 6; dyP++) {
                        const bP = bot.blockAt(bot.entity.position.offset(0, dyP, 0));
                        if (bP && bP.boundingBox === 'block') { coveredNow = true; break; }
                    }
                    // ★C302 (T-0022): the geometric 6-block overhead probe MISSES sealed bunkers whose cap
                    // isn't directly within 6 blocks overhead (off-axis seal, or the probe lands in a
                    // transient pre-seal tick) → coveredNow=false → nightBunker=false → the pin-breaker
                    // KICKS the bot out of a legit night shelter (live: tod~19500 night, "dug-in bunker
                    // SEALED y=70", hp20/food20, yet kick #1 — the cancel-skill night hazard, occ=20). The
                    // mobility state-machine's `enclosed` is a more robust "surrounded" signal than the
                    // probe; an enclosed bot at night is sheltered (mobs can't reach) and the ENTOMBED
                    // reflex owns digging out — the pin-breaker kick wouldn't help anyway. Dawn flips tP
                    // out of range → kicking resumes if still stuck, so this stays bounded.
                    const enclosedReflex = !!(bot._mobility && bot._mobility.enclosed);
                    if (tP >= 12000 && tP <= 23500 && (coveredNow || enclosedReflex)) nightBunker = true;
                    let lowFoodShelter = false;
                    let tableRecoveryHold = false;
                    let nightStandDownHold = false;
                    let killBoxLowFoodHold = false;
                    let closestHostile = Infinity;
                    let closestCreeper = Infinity;
                    try {
                        const normalEdible = bot.inventory.items().some(i => i && i.name && NORMAL_FOOD_RE.test(i.name));
                        const emergencyEdible = bot.inventory.items().some(i => i && i.name && /rotten_flesh|spider_eye/.test(i.name));
                        const edible = normalEdible || emergencyEdible;
                        for (const e of Object.values(bot.entities || {})) {
                            if (!(e && e.position && e.name && /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|pillager|cave_spider/i.test(e.name))) continue;
                            const d = e.position.distanceTo(bot.entity.position);
                            if (d < closestHostile) closestHostile = d;
                            if (/creeper/i.test(e.name) && d < closestCreeper) closestCreeper = d;
                        }
                        const hostileNear = closestHostile < 12;
                        const pointBlankHostile = closestHostile < 4.25 || closestCreeper < 5.5;
                        lowFoodShelter = coveredNow && bot.food < 12 && !edible && !hostileNear;
                        const pNow = bot.entity.position;
                        const feetNow = bot.blockAt(pNow) || { name: 'air' };
                        const headNow = bot.blockAt(pNow.offset(0, 1, 0)) || { name: 'air' };
                        const fluidNow = /water|lava|fire/.test(feetNow.name || '') || /water|lava|fire/.test(headNow.name || '');
                        const fallingNow = !bot.entity.onGround && bot.entity.velocity && bot.entity.velocity.y < -0.25;
                        const enclosedNow = !!(bot._mobility && bot._mobility.enclosed);
                        const containedMob = !!(bot._mobility && /POCKET|MAROONED|ENTOMBED/.test(bot._mobility.state || ''));
                        let progressTail = '';
                        let progressFresh = false;
                        let progressAgeMs = Infinity;
                        try {
                            const progressFile = 'bots/_supervisor/progress.txt';
                            const stat = fs.statSync(progressFile);
                            progressAgeMs = now - stat.mtimeMs;
                            progressFresh = progressAgeMs < 90000;
                            const len = Math.min(8192, stat.size);
                            const fd = fs.openSync(progressFile, 'r');
                            try {
                                const buf = Buffer.alloc(len);
                                fs.readSync(fd, buf, 0, len, stat.size - len);
                                progressTail = buf.toString('utf8');
                            } finally {
                                fs.closeSync(fd);
                            }
                        } catch (e) {}
                        killBoxLowFoodHold = progressFresh
                            && /\[mission\] ★KILL-BOX gated: low-food pocket recovery/.test(progressTail)
                            && ((bot._currentSkill || '') === 'missionNether' || /==== missionNether START/.test(progressTail))
                            && bot.food <= 6
                            && !normalEdible
                            && (coveredNow || enclosedNow || containedMob)
                            && !pointBlankHostile
                            && !fluidNow
                            && !fallingNow;
                        if (bot.food >= 14 && !fluidNow && !fallingNow) {
                            const tableProgressHold = progressFresh && /TABLE (gate|recovery) for /.test(progressTail);
                            const progressSaysNoActionable = /TABLE gate for [^\n]*actionable12=0/.test(progressTail)
                                || /TABLE recovery for [^\n]*daylight safe window/.test(progressTail);
                            const missionOwnsProgress = /==== prepNether START|\[mission\] not kitted .*prepNether|TABLE (gate|recovery) for /.test(progressTail);
                            tableRecoveryHold = tableProgressHold
                                && ((bot._currentSkill || '') === 'missionNether' || missionOwnsProgress)
                                && (progressSaysNoActionable || closestHostile >= 16);
                        }
                        // ★C306 (T-0022): the FATAL gap behind death #106. A HEALTHY bot deliberately
                        // standing still at NIGHT (table-recovery, or can't-seal-no-cover-material, or a
                        // night stand-down) STOPS writing progress.txt — nothing happens while it waits for
                        // dawn — so after 90s every progressFresh-gated hold (tableRecoveryHold etc.) drops
                        // and the pin-breaker KICKS it out of its night hold → cancel missionNether → C292
                        // marooned road-out pillars it onto a ledge → fatal FALL (16:05 → death #106). At
                        // night a healthy, unthreatened, standing-still bot IS doing the right thing. Exempt
                        // with a LONGER staleness tolerance (idle holds don't log), hard-gated on healthy +
                        // no actionable hostile + not fluid/falling. Dawn flips tP out of the night window →
                        // kicking resumes if still pinned → bounded to at most one night.
                        const nightNow = tP >= 12000 && tP <= 23500;
                        const nightHoldSig = /night stand-down|★NIGHT 入夜|hole up|dug-in bunker|spawn-proof|TABLE (gate|recovery) for|bunker (already )?(covered|SEALED|veto|unsealed)/.test(progressTail);
                        const nightNoActionable = /actionable12=0|actionable=0|night stand-down/.test(progressTail) || closestHostile >= 12;
                        nightStandDownHold = nightNow && nightHoldSig && nightNoActionable
                            && progressAgeMs < 8 * 60000
                            && closestHostile >= 6
                            && !fluidNow && !fallingNow;
                    } catch (e) {}
                    const activeBodyWork = !!(bot.targetDigBlock || bot._mineMotionActiveDig || (bot._bodyDigLockUntil && Date.now() < bot._bodyDigLockUntil));
                    const activeEscapeWork = /surfaceUp|feedUp/.test(bot._currentSkill || '');
                    // ★2026-07-05 口袋均衡熔断 (2h 沟壑实录: 8 类 hold 轮番豁免 + STUCK 重启原地
                    // 重连 = 谁都不动谁都不死的均衡, 3 次 25min 重启全免疫)。同锚 10b 内豁免
                    // 累计 >12min → 停止豁免, 放行普通卡死恢复链，避免无限驻守。
                    let pocketFuse = false;
                    try {
                        const pp = bot.entity.position;
                        if (!bot._exemptAnchor || Math.hypot(pp.x - bot._exemptAnchor.x, pp.z - bot._exemptAnchor.z) > 10) {
                            bot._exemptAnchor = { x: pp.x, z: pp.z, at: now };
                        } else if (now - bot._exemptAnchor.at > 720000) {
                            pocketFuse = true;
                            if (now - (bot._exemptFuseLogAt || 0) > 60000) {
                                bot._exemptFuseLogAt = now;
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [reflex_watchdog] ★口袋均衡熔断: 同锚 10b 内豁免 >12min — 停止豁免, 放行强制链\n`); } catch (e) {}
                            }
                        }
                    } catch (e) {}
                    if ((nightBunker || lowFoodShelter || tableRecoveryHold || nightStandDownHold || killBoxLowFoodHold) && !activeBodyWork && !activeEscapeWork && !pocketFuse) {
                        // Legit sheltering is deliberate immobility, not a stale stack.
                        // Reset the pin window so dawn/food recovery gets a fresh grace
                        // period instead of being kicked immediately by old shelter time.
                        if (killBoxLowFoodHold && now - (bot._lastPinKillBoxLowFoodExemptAt || 0) > 60000) {
                            bot._lastPinKillBoxLowFoodExemptAt = now;
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] pinned kill-box low-food hold exempt: food=${bot.food} hp=${Math.round(bot.health || 0)} mob=${bot._mobility ? bot._mobility.state : '-'} enclosed=${!!(bot._mobility && bot._mobility.enclosed)} closestHostile=${Number.isFinite(closestHostile) ? closestHostile.toFixed(1) : 'none'} — no forced interrupt\n`);
                            } catch (e) {}
                        }
                        if (tableRecoveryHold && now - (bot._lastPinTableRecoveryExemptAt || 0) > 60000) {
                            bot._lastPinTableRecoveryExemptAt = now;
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] pinned table recovery hold exempt: food=${bot.food} hp=${Math.round(bot.health || 0)} mob=${bot._mobility ? bot._mobility.state : '-'} closestHostile=${Number.isFinite(closestHostile) ? closestHostile.toFixed(1) : 'none'} — no forced interrupt\n`);
                            } catch (e) {}
                        }
                        if (nightStandDownHold && now - (bot._lastPinNightStandDownExemptAt || 0) > 60000) {
                            bot._lastPinNightStandDownExemptAt = now;
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] ★C306 pinned NIGHT stand-down hold exempt: hp=${Math.round(bot.health || 0)} food=${bot.food} tod=${tP} closestHostile=${Number.isFinite(closestHostile) ? closestHostile.toFixed(1) : 'none'} mob=${bot._mobility ? bot._mobility.state : '-'} — no forced interrupt (death#106 fix; dawn lifts)\n`);
                            } catch (e) {}
                        }
                        this.pinAnchor = bot.entity.position.clone();
                        this.pinAt = now;
                        this.pinKick = 0;
                        this.pinKickCount = 0;
                        try { bot._persistentPinKicks = 0; bot._persistentPinSince = 0; } catch (e) {}
                    }
                    if (!nightBunker && !lowFoodShelter && !tableRecoveryHold && !nightStandDownHold && !killBoxLowFoodHold && !activeBodyWork && !activeEscapeWork) {
                        this.pinKick = now;
                        this.pinKickCount = (this.pinKickCount || 0) + 1;
                        const kicks = this.pinKickCount;
                        if (!pinKickEscalates(kicks)) {
                            // Early kicks: a forced interrupt often DOES break a merely-stuck
                            // loop (a hung await returns to missionNether's top-of-loop BREAKOUT).
                            // Give it a few tries — but already at the backed-off cadence above.
                            say(agent, `Pinned 15min+ — kicking the stack (forced interrupt, kick #${kicks}).`);
                        } else {
                            // ★ESCALATE (livelock fix): the kick has fired 4+ times and the bot is
                            // STILL pinned in the same 10-block box — the interrupt is NOT breaking
                            // this. Repeating it forever is exactly the per-minute livelock the user
                            // reported. Stop the chatty per-kick narration; raise ONE loud
                            // persistent-pin signal a higher layer (overseer / supervisor) can act on
                            // — the real fix for an unbreakable pin is a RELOCATING recovery venture
                            // (forageExplore / escapePlan) that walks the bot out of the box, which
                            // the reflex layer doesn't dispatch itself. Meanwhile the interrupt keeps
                            // firing only at the 8-min backed-off cadence, so the reflex stops
                            // churning cancel→re-arm against the bridge's sticky loop.
                            bot._persistentPinKicks = kicks;
                            if (!bot._persistentPinSince) bot._persistentPinSince = this.pinAt;
                            const pinMin = Math.round((now - this.pinAt) / 60000);
                            say(agent, `PERSISTENT PIN — ${kicks} kicks ineffective over ${pinMin}min; the forced interrupt can't break this (needs a relocating recovery venture).`);
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] ★PERSISTENT PIN — ${kicks} kicks ineffective, pinned ${pinMin}min hp=${Math.round(bot.health || 0)} food=${bot.food} skill=${bot._currentSkill || '-'} mob=${bot._mobility ? bot._mobility.state : '-'} — kick alone won't break it; escalate: dispatch a relocating recovery (forageExplore/escapePlan)\n`);
                            } catch (e) {}
                            // ★C349 ESCALATION EXECUTOR (checkpoint#19 2026-07-02 18:39): the line above
                            // ASKED for a relocating recovery but NO layer ever dispatched one — overseer/
                            // supervisor have no dispatch path — so the swim loop ran 26+min more at
                            // (22,62,110), hp20→13 food11→4. The watchdog now dispatches it ITSELF through
                            // the kernel's supervised contract (kernel.js:337): sync owner-tagged lock
                            // ('watchdog') → detached IIFE → customSkill → finally releases OWN tag only.
                            // escapePlan(execute) is the planner-gated relocation; if it declines ("no
                            // paralysis") while we ARE pinned, forageExplore is the generic leg-walking
                            // venture. 10-min self-cooldown so the escalation can't become its own storm;
                            // every failure path degrades to the old log-only behavior — never throws.
                            // ★2026-07-08 用户令 (admin 意志 = 独占 / 绝对): admin 任务期间【不】强制转移 ——
                            //   forageExplore/escapePlan 会把身体从 admin 手里夺走 (正是用户禁止的"夺舍")。真·致命
                            //   走 vitalNow (adminExclusiveActive 内含该判据: 致命时返回 false → 放行救援)。任务卡
                            //   死由 AdminMission 的 onNoProgress 自评 (!endGoal / !cannotComplete) + 30min deadline
                            //   兜底, 不靠 watchdog 强拖。上面的 kick(interrupt) 保留 —— 它只让任务原地重规划, 不移身。
                            if (now >= (bot._watchdogEscalateAt || 0) && !adminExclusiveActive(bot)) {
                                bot._watchdogEscalateAt = now + 10 * 60000;
                                const wasBusy = !!(agent.supervised_skill || (agent.actions && agent.actions.executing) || bot._currentSkill);
                                (async () => {
                                    try {
                                        // Sleep past this tick in ALL cases: the shared kick lines just below
                                        // (outside this else) set bot.interrupt_code=true synchronously right
                                        // after this IIFE parks — clearing it before they run would be undone
                                        // and the fresh dispatch would abort at its first stop() poll.
                                        if (wasBusy) { try { bot.interrupt_code = true; } catch (e) {} }
                                        await new Promise(r => setTimeout(r, wasBusy ? 2000 : 800));
                                        const prevOwner = agent.supervised_skill;
                                        agent.supervised_skill = 'watchdog'; // sync set → ms.busy blocks kernel/ws re-dispatch
                                        try {
                                            // Let the recovery own the body: silence the kick's interrupt, drop
                                            // pathfinder/controls so the swim reflex's holds yield.
                                            try { bot.interrupt_code = false; } catch (e) {}
                                            try { bot.pathfinder.stop(); } catch (e) {}
                                            try { bot.pathfinder.setGoal(null); } catch (e) {}
                                            try { bot.clearControlStates(); } catch (e) {}
                                            try { bot._recoveryVentureUntil = Date.now() + 5 * 60000; } catch (e) {}
                                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                                `[${new Date().toISOString()}] [reflex_watchdog] ★ESCALATION EXECUTE: dispatching escapePlan(execute) as 'watchdog'${prevOwner ? ` (lock '${prevOwner}' didn't release in 2s — taking over; owner-tag keeps releases safe)` : ''}\n`);
                                            const res = await skills.customSkill(bot, 'escapePlan', { execute: true });
                                            const relocated = !!(res && res.plan && res.plan.action === 'relocate_surface' && (res.movedTotal == null || res.movedTotal >= 8));
                                            if (!relocated && !bot.interrupt_code) {
                                                await skills.customSkill(bot, 'forageExplore', {});
                                            }
                                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                                `[${new Date().toISOString()}] [reflex_watchdog] escalation settled: escapePlan ${relocated ? 'relocated' : 'declined/short → forageExplore fallback ran'} pos=${(() => { try { const q = bot.entity.position; return `${Math.round(q.x)},${Math.round(q.y)},${Math.round(q.z)}`; } catch (e) { return '?'; } })()}\n`);
                                        } finally {
                                            if (agent.supervised_skill === 'watchdog') agent.supervised_skill = false;
                                        }
                                    } catch (e) {
                                        try {
                                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                                `[${new Date().toISOString()}] [reflex_watchdog] escalation error (degraded to log-only): ${e && e.message || e}\n`);
                                        } catch (e2) {}
                                    }
                                })();
                            }
                        }
                        try { bot.interrupt_code = true; } catch (e) {}
                        try { bot._chopGen = (bot._chopGen || 0) + 1; } catch (e) {}
                        try { bot._supervisorCancelAt = Date.now(); } catch (e) {}
                        try { bot.pathfinder.setGoal(null); } catch (e) {}
                        try { bot.clearControlStates(); } catch (e) {}
                        // ★C285 MARCH WEDGE BREAKER (取证 2026-06-20: bot 冻在 MAROONED 25min+,
                        // act_trace ctrl/dig 全空,mission 永远 "standing down: march owns body").
                        // 机理: 身体冻结但 mob 状态卡在 MAROONED/ENTOMBED/POCKET——要么 mobility
                        // execute 卡 await 把 mode.active latch 住(ModeController 就跳过它的 update),
                        // 要么 st 因 sticky(refreshing noPath)反复锁住而 march 零位移. 上面的 kick 只
                        // 置 interrupt_code 取消 SKILL,这个 wedged 的 MODE 状态它碰不到 → 身体继续冻.
                        // reflex_watchdog 是 always-on(ModeController:54 确认 active 时仍每拍跑),且
                        // this.pinAt 是与 mobility 状态无关的"位置冻结>10b 计时"(working march 一直在动
                        // → pinAt 不断重置 → 不会误伤). 所以在这里(已确认真冻 5min+ 且非任何 legit hold)
                        // 强制 unstick: 解 mobility mode 的 active latch + mob 态 →FREE + 清 march 字段,
                        // 让下一拍 mobility 从头重算. 这是任意成因 wedge 的通用兜底(25min 进程重启之前).
                        try {
                            if (bot._mobility && /MAROONED|ENTOMBED|POCKET/.test(bot._mobility.state || '')) {
                                const mobMode = modes_list.find(m => m.name === 'mobility');
                                if (mobMode) {
                                    mobMode.active = false;                 // unstick a latched execute
                                    mobMode.maroonedAt = 0; mobMode.noPathTimes = [];
                                    mobMode.lastState = 'FREE';
                                    try { mobMode.regAnchor = bot.entity.position.clone(); mobMode.regAt = now; } catch (e) {}
                                }
                                bot._mobility = { ...bot._mobility, state: 'FREE' };
                                bot._marchDir = null; bot._marchFails = 0; bot._maroonedMarchOrigin = null;
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [reflex_watchdog] ★MARCH WEDGE BREAKER: pinned ${Math.round((now - this.pinAt) / 60000)}min in contained state — force mob→FREE + unstick mobility mode (kick alone leaves the march wedged)\n`);
                            }
                        } catch (e) {}
                    }
                }
                const sp = modes_list.find(m => m.name === 'self_preservation');
                if (!sp || !sp.active) { this.releasedAt = 0; return; }
                const beingHurt = now - this.hurtAt < 2500;
                const frozen = now - this.lastMove > 8000;
                // ★IN-WATER variant (death #268): floating dead-still while two drowned
                // closed from 4.5b to 2.1b — hp wasn't actively dropping, so the
                // being-hurt gate never opened, and the final hit was lethal. In water
                // there is NO legitimate stand-still-while-locked state (bunkering is
                // impossible in water), so a closing hostile + frozen reflex = wedged.
                let waterThreat = false;
                try {
                    const WS = ['water', 'flowing_water'];
                    const inWater = WS.includes((bot.blockAt(p) || {}).name) || WS.includes((bot.blockAt(p.offset(0, 1, 0)) || {}).name);
                    if (inWater && now - this.lastMove > 6000) {
                        const HRW = /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|pillager|cave_spider/i;
                        waterThreat = Object.values(bot.entities).some(e =>
                            e && e.position && e.name && HRW.test(e.name) && e.position.distanceTo(p) < 8);
                    }
                } catch (e) {}
                // ★IDLE-WEDGE variant (3rd form, caught live by act_trace: act=
                // self_preservation pinned for minutes with ZERO keys pressed and zero
                // movement — an execute hanging on an await with no control output,
                // while no damage and no water meant neither earlier detector fired).
                // sp active + 30s still + every control key off = wedged, period.
                let idleWedge = false;
                try {
                    if (now - this.lastMove > 30000) {
                        const cs = bot.controlState || {};
                        // no keys at all = wedged; ALSO jump-only with zero displacement
                        // (the lake-float form: swim branch holds jump to stay afloat
                        // while its shore-swim execute hangs — real swimming always has
                        // forward; bobbing in place for 30s+ is never legitimate)
                        const horiz = ['forward', 'back', 'left', 'right', 'sprint'].some(k => cs[k]);
                        idleWedge = !horiz;   // with or without jump — 30s still + no horizontal intent = wedged
                        // ★BUNKER EXEMPTION (the watchdog-vs-bunker death spiral, 300ms
                        // "securing ↔ releasing" pairs flooding agent.err: a NIGHT bunker
                        // wait IS still + keyless + sp-active — that's what sheltering
                        // looks like. Releasing it re-fires bunkerDown, which gets
                        // released again: an interrupt storm that froze EVERYTHING,
                        // act_trace included. Covered overhead at night = legitimate.)
                        if (idleWedge) {
                            const t = (bot.time && bot.time.timeOfDay) || 0;
                            if (t >= 12000 && t <= 23500) {
                                for (let dyB = 1; dyB <= 6; dyB++) {
                                    const bB = bot.blockAt(bot.entity.position.offset(0, dyB, 0));
                                    if (bB && bB.boundingBox === 'block') { idleWedge = false; break; }
                                }
                            }
                        }
                    }
                } catch (e) {}
                if (!(beingHurt && frozen) && !waterThreat && !idleWedge) return;
                // ★2026-07-05 EAT-VOID 根因终章 (x34 实录 + 自带诊断 win=none using=false
                // held=rotten_flesh): 进食守卫本来就清控制+停寻路 — 静止进食在这里被误诊为
                // "受伤卡死", interrupt_code=true 掐死 consume; 受伤时恰是最需要吃的时刻,
                // 于是每次开吃→掐死→重试→再掐死的 x34 连环。进食窗(≤2.6s 自过期)内豁免:
                // 真卡死的反射最多晚 2.6s 被释放, 安全网延迟有界。
                if (bot._eatingUntil && Date.now() < bot._eatingUntil) return;
                if (!this.releasedAt) {
                    this.releasedAt = now;
                    say(agent, 'Reflex wedged while taking damage — force releasing!');
                    try { bot.interrupt_code = true; } catch (e) {}
                    try { bot.clearControlStates(); } catch (e) {}
                    try { bot.pathfinder.setGoal(null); } catch (e) {}
                    // ★C311-A (T-0049): a WATER wedge force-released here only CLEARED controls — she
                    // then floated PASSIVE in deep water and kept drowning (deaths #112/#114/#115 are all
                    // "drowning" paired with this exact "Reflex wedged" line). Clearing ≠ escaping. When
                    // the wedge is in water, actively SWIM UP: hold jump + look up until she surfaces
                    // (bounded ~4s, then release jump) so she reaches air instead of drowning where freed.
                    try {
                        const _wsN = (q) => ['water', 'flowing_water'].includes((bot.blockAt(q) || {}).name);
                        if (_wsN(p) || _wsN(p.offset(0, 1, 0))) {
                            (async () => {
                                try {
                                    bot.setControlState('jump', true);
                                    try { await bot.look(bot.entity.yaw, -1.4, false); } catch (e) {}
                                    const _t0 = Date.now();
                                    while (Date.now() - _t0 < 4000) {
                                        const _pp = bot.entity.position.floored();
                                        if (!_wsN(_pp) && !_wsN(_pp.offset(0, 1, 0))) break;
                                        await new Promise(r => setTimeout(r, 120));
                                    }
                                } finally { try { bot.setControlState('jump', false); } catch (e) {} }
                            })();
                        }
                    } catch (e) {}
                } else if (now - this.releasedAt > 20000) {
                    this.releasedAt = 0;
                    say(agent, 'Reflex still wedged — hard reset.');
                    try { bot.pathfinder.setGoal(null); } catch (e) {}
                    try { bot.clearControlStates(); } catch (e) {}
                    sp.active = false;
                }
            } catch (e) {}
        }
    },
    {
        name: 'mobility_observer',
        description: 'Always-on mobility classifier (state/exits/enclosed → bot._mobility); never moves the body.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // ★T-0166 pure observer: must tick even while self_preservation/another mode is active
        update: async function (agent) {
            const mob = modes_list.find(m => m.name === 'mobility');
            // own burst running: its state stays as the burst saw it. NOT gated on mob.on — surfaceUp etc. setOn(false)
            //   to freeze the REFLEX; the model must keep observing (live 21:17:18→21:18:00 mobAge 21 during surfaceUp).
            if (!mob || mob.active) return;
            const now = Date.now();
            if (now - (mob._classifiedAt || 0) < 2000) return;
            mob.classify(agent, now);
        }
    },
    {
        name: 'mobility',
        maxBurstMs: 90000,   // ★T-0122: longest legit burst ≈ 2×20s capped digs + acquire; past this it's a hung await (mode_latch.js)
        description: 'Continuous god-view modeling of the bot\'s freedom of movement; instant dig-out when entombed.',
        interrupts: ['all'],
        on: true,
        active: false,
        lastEval: 0, lastState: '', stateSince: 0, _classifiedAt: 0, _classifiedSt: null,
        // ★T-0166: classification (state/exits/enclosed → bot._mobility) split from the reflex actions. It never
        //   touches the body; the always-on mobility_observer calls it every 2s so an active earlier mode
        //   (self_preservation swim/night hold) can no longer starve it (live 20:46:43: stale 460s+). update() reuses
        //   the same-tick result. Returns st, or null when classification threw (T-0124 logging kept).
        classify: function (agent, now = Date.now()) {
            const bot = agent.bot;
            // ★MAROONED detection inputs (用户: "FREE只管了最小的——寻路找不到路径持续
            // 原地打转怎么判?" 答案=bot自己已有的两个信号流的交集):
            //   ① pathfinder 失败流: path_update 事件里 noPath/timeout 的滚动计数
            //   ② 净位移锚: 离锚>20格才重锚 — 微观晃动骗不过(watchdog v2 同款搬进bot)
            // FREE(局部能动) + 锚定>8min(宏观没动) + 10min内寻路失败≥4 = MAROONED
            if (!this._pathHooked) {
                this._pathHooked = true;
                this.noPathTimes = [];
                try {
                    bot.on('path_update', (r) => {
                        try { if (r && (r.status === 'noPath' || r.status === 'timeout')) { this.noPathTimes.push(Date.now()); if (this.noPathTimes.length > 50) this.noPathTimes.shift(); } } catch (e) {}
                    });
                } catch (e) {}
            }
            let st;
            try {
                const m = bot.entity.position.floored();
                const solid = (b) => b && b.boundingBox === 'block';
                const exits = [];
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    if (solid(bot.blockAt(m.offset(dx, 0, dz))) || solid(bot.blockAt(m.offset(dx, 1, dz)))) continue;
                    let floor = false;
                    for (let dd = 1; dd <= 4; dd++) { const fb = bot.blockAt(m.offset(dx, -dd, dz)); if (solid(fb) || /water/.test((fb && fb.name) || '')) { floor = true; break; } }
                    if (floor) exits.push([dx, dz]);
                }
                const upOpen = !solid(bot.blockAt(m.offset(0, 2, 0)));
                const inWater = /water/.test((bot.blockAt(m) || {}).name || '') || /water/.test((bot.blockAt(m.offset(0, 1, 0)) || {}).name || '');
                // ★C231: sky-visibility probe (3x3 cols up 36) — authoritative "truly covered above"
                // signal. Computed BEFORE state so an OPEN-SKY ledge/pillar (no walkable exits because
                // neighbors are drops, but sky visible) is NOT mislabeled POCKET. Live bug: bot at open
                // y94 surface → exits=0 + upOpen → POCKET → bogus pillar/dig-up reflex + enclosed→surfaceUp
                // competing with the famine VENTURE → stuck. POCKET now requires upOpen AND enc(covered);
                // upOpen but sky-visible ⇒ FREE (exposed ledge, can travel). !upOpen ⇒ ENTOMBED (unchanged).
                // ★T-0265: canopy (leaves/logs) is not a roof — surface_judge.enclosedAt is the one scan.
                let enc = true;
                try { enc = enclosedAt((q) => bot.blockAt(new Vec3(q.x, q.y, q.z)), bot.entity.position.floored()); } catch (e) { enc = false; }
                st = mobilityBaseState({ inWater, exitsN: exits.length, upOpen, enc });
                // ★C346 (T-0091): SWIM_STUCK sub-state. Plain SWIM hands the body to the swim
                // instinct (self_preservation in-water branch) and walks away. But the
                // "head-hole + all-water" topology (only exit is one air cell straight up, all
                // four horizontal neighbors water, no shore within R=20, EMPTY inventory so the
                // instinct's pillar gate `&& f` is false) leaves the instinct piston-bobbing
                // forever — it only swims horizontally + rotates yaw, never climbs the vertical
                // hole. Model it: if we've been SWIM with <1b net HORIZONTAL displacement for
                // ≥12s, escalate to SWIM_STUCK so a dedicated vertical-escape reflex (below) owns
                // it instead of the topology-blind instinct. (Anchor on horizontal only — the
                // y-bob is exactly the false motion the old 3D anchor was fooled by.)
                if (st === 'SWIM') {
                    const sp2 = bot.entity.position;
                    // ★SUBMERGED-TRAP (T-0096 续 / 溺死实锤 06-25T11:29 @235,51: 自己挖矿钻进一个被
                    // 实心石从上方封死的灌水水袋(enc=true 全程),困 y49-56 上下 bob 13min 后溺死).
                    // 机理: `inWater` 在上面的 st 三元里短路掉了 ENTOMBED——水袋本质是"灌了水的活埋",
                    // 唯一出路是像 ENTOMBED 一样朝干侧挖穿石头,但它被判成 SWIM 交给"游泳找岸"反射:
                    // findShore 在封顶水袋里返回 null、pillar 柱上撞石头天花板、vertical-exit 要头顶
                    // air(这里是石)、SWIM_STUCK 升级又被水平晃动(徒劳找岸 >1b/拍)反复清零 anchor →
                    // 全失效空转到淹死。修: enc(3x3 列上探 36 格全实心=水与天空隔离=封顶水牢) 时,
                    // 水平晃动不再清零,困 ≥12s 直接升 ENTOMBED,复用其 AQUIFER-AWARE 轮转 dig-out
                    // (避 floody 朝向、挖穿干侧、向上兜底"air is above water")——那段正是为含水层写的。
                    // 边界: 开放湖/河/海 enc=false 走原 SWIM/SWIM_STUCK 不变; 头顶有竖井时 (0,0) 列
                    // 见天 → enc=false → 自动让位 SWIM_STUCK 爬竖井; 受控深潜瞬时穿水踩不到 12s 门。
                    // (logic in swim_progress.js classifySwim — pinned by test/swim_progress.test.mjs)
                    st = classifySwim(this, { enc, now, x: sp2.x, z: sp2.z, oxygen: bot.oxygenLevel });   // ★T-0180 drowning → ENTOMBED now
                } else { if (this._swimTrack) this._swimTrack.reset(); this._submTrapAt = 0; }
                // ★C341 (T-0074): SEALED-ROOM override. Locally FREE/POCKET (interior air to move in) but
                // covered above (enc) — the ONLY situation that can be a walled-in room. Flood-fill the
                // reachable air; if fully bounded (no exit, no chimney to sky), it's a sealed room → escalate
                // to SEALED so the dig-out reflex below mines through the nearest wall. Structural + immediate
                // (unlike MAROONED's 90s timer) — a sealed bot must dig NOW, not wait. Runs only here (FREE/
                // POCKET + enc) so it's free in the open. Takes precedence over the FREE→MAROONED escalation.
                // FREE only (NOT POCKET): a sealed ROOM has interior air → horizontal exits → FREE; a
                // POCKET (no horizontal exits, upOpen) has its own pillar/dig-up reflex, leave it alone.
                // ★DAYLIGHT-ONLY (live regression 12:10 @tod15206: dug OUT of the night bunker into the
                // dark → hp20→4→dead). At NIGHT a small enclosed space IS the shelter (C336 bunker seals
                // ON PURPOSE) — unsealing it = exposure death, the exact opposite of survival. SEALED escape
                // directly opposes the night-bunker, so gate it to DAYLIGHT: by day a seal is a trap to break
                // out of; a genuine night trap simply waits till dawn (matches the ticket's "next-day chew-out").
                const _todMob = (() => { try { return bot.time.timeOfDay; } catch (e) { return 0; } })();
                const _isNightMob = _todMob >= 13000 && _todMob <= 23000;
                // ★T-0135: during a confirmed escape episode a breach cell can read POCKET (1-wide) — keep escaping.
                if ((st === 'FREE' || (this._sealedEpisode && st === 'POCKET')) && enc && !inWater && !_isNightMob) {
                    let _srObj = { sealed: false };
                    try { _srObj = detectSealedRoom(bot); } catch (e) {}
                    const _sr = !!_srObj.sealed;
                    let _debounceSealed = false;
                    // ★STUCK-DEBOUNCE (C341 daytime FP fix): a MINING bot is constantly in transiently-bounded
                    // pockets (dig a chamber → flood momentarily <CAP → "sealed") and advances through them; the
                    // raw check fired SEALED↔FREE every 10-30s underground (live 12:36-42, 7×), making it dig
                    // toward the anchor instead of mining = wander/churn. A REAL trap (the ticket's walled-in
                    // room) is PERSISTENT + the bot can't move. So only escalate when the sealed condition has
                    // held ~10s AND the bot barely moved (<3b) — mining moves on, a trap doesn't. (Distinct from
                    // MAROONED's 90s: a true seal must still be escaped fast, just not flapped on every pocket.)
                    const _pp = bot.entity.position;
                    // ★2026-09-09 (用户实录: "像疯子一样放熔炉、拿起来、挖地板"): 站着不动 ≠ 被困住。
                    //   上面那条去抖的判据是「有界 + 位移<3格 + 持续>10s」，而**炼铁/合成本来就要
                    //   站在炉子前不动**（8 个粗铁要 80s+），三个条件全中 → 误判 SEALED → 去凿墙 →
                    //   炼铁被打断 → 铁永远炼不完 → 15min 无进展 → Pinned kick → kernelDriver 再派
                    //   smelting → 自激死循环（实录 line 41→130→149→160→370，三轮）。
                    //   真被困时不会同时有一个正在跑的原地技能；真卡死另有 Pinned 15min 那条独立防线。
                    const _stationaryTask = (() => {
                        try {
                            const lbl = String((agent.actions && agent.actions.currentActionLabel) || '');
                            // ★T-0163: supervised_skill is 'kernel' under kernelDriver — `||` never reached the smelt/craft child.
                            const skl = String(agent.supervised_skill || '') + ' ' + String(bot._currentSkill || '');
                            return /smelt|craft|cook|furnace|sleep|standby|brew|enchant/i.test(lbl + ' ' + skl);
                        } catch (e) { return false; }
                    })();
                    if (_sr && _stationaryTask && Date.now() - (bot._sealedSuppressSayAt || 0) > 60000) {
                        bot._sealedSuppressSayAt = Date.now();
                        console.log('🔒 SEALED 升级已抑制 — 正在执行原地技能(炼铁/合成等)，站着不动是任务本身，不是被困。');
                    }
                    // ★T-0163: branchMine/mineDown/pathfinder digging (non-reflex dig-slot owner) = working, not trapped.
                    const _sealedWorking = _stationaryTask || purposefulDigActive(bot, now);
                    if (!_sr || _sealedWorking) { this._sealedSince = 0; this._sealedAnchor = null; }
                    else if (!this._sealedSince || (this._sealedAnchor && _pp.distanceTo(this._sealedAnchor) > 3)) {
                        this._sealedSince = now; this._sealedAnchor = _pp.clone();   // newly sealed / moved (mining) → (re)start timer
                    } else if (now - this._sealedSince > 10000) {
                        _debounceSealed = true;                                      // bounded + stuck ≥10s = genuine trap
                    }
                    // ★T-0135: a confirmed trap opens an escape episode — no 10s re-debounce per dug cell.
                    const _esc = sealedEscapeStep({ episode: this._sealedEpisode, sr: _srObj, enc, night: _isNightMob, now,
                        debounceSealed: _debounceSealed && !_sealedWorking, working: _sealedWorking });
                    if (!this._sealedEpisode && _esc.episode) { try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0135 sealed escape episode START @${Math.round(_pp.x)},${Math.round(_pp.y)},${Math.round(_pp.z)}\n`); } catch (e) {} }
                    if (this._sealedEpisode && !_esc.episode) { try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0135 sealed escape episode END (${_srObj.reason || 'open'}) after ${Math.round((now - this._sealedEpisode.since) / 1000)}s, moved ${this._sealedEpisodeFrom ? Math.round(_pp.distanceTo(this._sealedEpisodeFrom)) : '?'}b\n`); } catch (e) {} }
                    if (!this._sealedEpisode && _esc.episode) this._sealedEpisodeFrom = _pp.clone();
                    this._sealedEpisode = _esc.episode;
                    if (_esc.st) st = _esc.st;
                } else if (this._sealedEpisode && (_isNightMob || !enc || inWater)) {
                    this._sealedEpisode = null;                                      // night = shelter, sky = out, water = other reflex
                }
                // regional entrapment check (only escalates FREE — the others have own reflexes)
                const p = bot.entity.position;
                if (!this.regAnchor || p.distanceTo(this.regAnchor) > 20) { this.regAnchor = p.clone(); this.regAt = now; }
                if (st === 'FREE') {
                    // ★MARCH VETO CONSUMER (screenshot 07-08 活锁修): !vetoInstinct("march"/"mobility")
                    // drops bot._maroonedVetoUntil (framework/instinct.js). While it's live, refuse to
                    // (re-)escalate the SOFT (纯寻路信号型) MAROONED — re-anchor, clear maroonedAt + the
                    // noPath history so neither the primary (90s+≥3 noPath) nor the STICKY(lastState=
                    // MAROONED) branch below can re-trip — handing the body back to the task layer for a
                    // real window. Only reachable when st computed FREE (has exits/open sky), so genuine
                    // POCKET/ENTOMBED/SEALED entrapment (st!='FREE') never enters here → real dig-out intact.
                    if (bot._maroonedVetoUntil && now < bot._maroonedVetoUntil) {
                        this.regAnchor = p.clone(); this.regAt = now;
                        this.maroonedAt = 0; this.noPathTimes = [];
                        bot._marchDir = null; bot._marchFails = 0; bot._maroonedMarchOrigin = null;
                    } else {
                    // ★CLIMBING heartbeat (凿崖让步: chopWood dig-staircase 是垂直工程,水平
                    // 位移小,正好踩 MAROONED 判定(90s没挪20格)——行军插队把凿崖斩在半路,
                    // FREE窗口(~2min)<凿崖启动(3-4min)=结构性饿死。爬山=有目的工程不是被困:
                    // 心跳2分钟内 → 重置锚,不判。)
                    if (bot._climbingAt && now - bot._climbingAt < 120000) { this.regAnchor = bot.entity.position.clone(); this.regAt = now; }
                    // ★夜间封顶让位 (worker-death 06-26 反射互绞修): prepNether 建夜庇护时 set bot._nightSealingUntil.
                    // mobility MAROONED 会把"站着封顶"误判为"被困"抢身体挖路,中断 prepNether 的 digDown(实锤: 25次
                    // 封顶失败 dugOk=false + 同刻 [mobility] MAROONED dig-timeout = 反射互绞,夜死最大头真根因,非
                    // "无参考面"表象). 封顶活跃(信号 12s 新鲜)时重置锚不升 MAROONED,让封顶独占身体(类比上面 climbing
                    // heartbeat). 仅 FREE(有出口=非困死)让位; 真困走 ENTOMBED/SEALED(st!='FREE',根本不进此分支)
                    // 不受影响; 信号 12s 过期+夜间双门,封顶 skill 不活跃/天亮即恢复正常脱困。
                    if (_isNightMob && bot._nightSealingUntil && now < bot._nightSealingUntil) { this.regAnchor = bot.entity.position.clone(); this.regAt = now; }
                    // speedrun-grade thresholds (用户: "8分钟你要上天吧" — 正确。代价分析:
                    // 误判 MAROONED 无害(行军=朝锚挖几格路,顺路),漏判昂贵(原地空转分钟级)
                    // → 阈值激进: 90秒没挪出20格 + 3分钟内寻路失败≥3 = 困,开挖。人类试三
                    // 个方向走不通也就这个耗时。)
                    // ★T-0121 采矿心跳: 非反射技能正在持续挖 (branchMine/mineDown/chopWood…) = 有目的工程不是被困 →
                    //   重锚且不升 MAROONED, 已在 MAROONED 的也不 sticky 续命 (与上面 climbing 心跳同理)。
                    const _purposefulDig = purposefulDigActive(bot, now);
                    if (_purposefulDig) { this.regAnchor = bot.entity.position.clone(); this.regAt = now; }
                    const noPathRecent = (this.noPathTimes || []).filter(t => now - t < 180000).length;
                    if (_purposefulDig) { /* mining — not marooned */ }
                    else if (now - this.regAt > 90 * 1000 && noPathRecent >= 3) st = 'MAROONED';
                    // ★STICKY MAROONED (打转机理之一: 行军挖出20格→重锚FREE→寻路依然全堵
                    // →90s后再判MAROONED→方向已被清,重选可能反向→挖回去 = FREE↔MAROONED
                    // 振荡。修: 退出不光看位移,还要寻路真恢复;且最短驻留3分钟——因为移动
                    // 独占门拦掉任务层寻路后 noPath 信号断流,纯信号判定会被自己饿死。)
                    else if (this.lastState === 'MAROONED'
                        && ((this.noPathTimes || []).some(t => now - t < 120000)
                            || now - (this.maroonedAt || 0) < 180000)) st = 'MAROONED';
                    if (st === 'MAROONED' && this.lastState !== 'MAROONED') {
                        this.maroonedAt = now;
                        try { bot._maroonedMarchOrigin = p.clone(); } catch (e) {}
                    }
                    }   // ← close ★MARCH VETO CONSUMER else (soft-MAROONED escalation)
                }
                // ★C285: the MARCH WEDGE BREAKER was MOVED to reflex_watchdog (always-on) — see
                // its pin-kick block. Putting it here (in the mobility mode's own update) was
                // unreliable: ModeController breaks the mode loop when ANY mode is active, and a
                // wedged mobility execute would skip its own update entirely, so a breaker living
                // here can't fire exactly when it's needed. reflex_watchdog ticks every frame
                // regardless and owns position-freeze detection (pinAt) immune to st flicker.
                if (st !== this.lastState) {
                    this.lastState = st; this.stateSince = now;
                    // ★C347 (T-0096): UNSTICK-EVENT LEDGER. Every fresh entry into an entrapment state
                    // (ENTOMBED/SEALED/MAROONED/SWIM_STUCK/POCKET) stamps a timestamp. The migration
                    // decision below reads this ledger: high-frequency thrashing that persists for
                    // minutes — while net mining progress is ~0 — is the "treading-water in bad local
                    // terrain" the biome-only migrate.recommend can't see (savanna passes badBiome).
                    if (/ENTOMBED|SEALED|MAROONED|SWIM_STUCK|POCKET/.test(st)) {
                        bot._stuckEvents = (bot._stuckEvents || []).filter(t => now - t < 600000);   // 10min rolling window
                        bot._stuckEvents.push(now);
                        if (bot._stuckEvents.length > 200) bot._stuckEvents.shift();
                    }
                    if (st !== 'MAROONED') { bot._marchDir = null; bot._marchFails = 0; bot._maroonedMarchOrigin = null; }   // fresh heading next entrapment
                    // ★C347 (T-0096): clear the rotating dig-out bearing state when leaving ENTOMBED/SEALED so
                    // a fresh entrapment starts from the anchor bearing (not a stale wet-wall pointer).
                    if (st !== 'ENTOMBED') { bot._entombDir = null; bot._entombAnchor = null; bot._entombDirIdx = 0; bot._entombStuckBursts = 0; }
                    if (st !== 'SEALED') { bot._sealedAnchorPos = null; bot._sealedDirIdx = 0; bot._sealedStuckBursts = 0; }
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] → ${st}${exits.length ? ' exits=' + JSON.stringify(exits) : ''}\n`); } catch (e) {}
                }
                // ★ENCLOSED 正交属性 (用户: "全知视角判断自己是否处在封闭地穴(与地面联通
                // 很远)——是的话夜里就不需要停下来"。夜门们用 tod+y≥50 当"夜间暴露"的代理
                // 变量是错的: 崖体隧道里的 bot 是封闭环境,夜晚白天没区别,却被停工/蹲坑/
                // 驻留。判定: 3x3采样网格(间隔4格,覆盖±4格),每列向上探35格,全部有实心
                // = 与开放天空隔离(开口至少在远处/高处)。进入需连续2次评定(防单格屋檐误
                // 判),退出即时(怀疑暴露就按暴露处理,保守方向不对称)。每2s一评,~315次
                // blockAt,毫秒级。消费方: sp蹲坑/prepNether夜hold/chopWood NIGHT-BAIL。)
                // enc computed above (moved before state determination for the C231 POCKET sky-check)
                this._encStreak = enc ? (this._encStreak || 0) + 1 : 0;
                const enclosed = this._encStreak >= 2;
                if (enclosed !== this._lastEnc) {
                    this._lastEnc = enclosed;
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] enclosed → ${enclosed}\n`); } catch (e) {}
                }
                // at = 本次分类成功的时间戳 → vitals.mobAge → botwatch MOBILITY-STALE (T-0124: 分类器停摆 1.5h 无人察觉)
                bot._mobility = { state: st, since: this.stateSince, exits, enclosed, at: Date.now() };
            } catch (e) {
                // ★T-0124: this used to be a bare `return` — a ReferenceError here silently killed the whole
                //   mobility state machine for 1h+ (bot._mobility frozen/'?'). Never swallow silently: log
                //   (throttled) and mark the model stale so consumers stop trusting it.
                if (Date.now() - (this._classifyErrAt || 0) > 60000) {
                    this._classifyErrAt = Date.now();
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★CLASSIFY ERROR — state machine not updating: ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e}\n`); } catch (e2) {}
                }
                try { bot._mobility = { ...(bot._mobility || {}), state: '?', since: now }; } catch (e2) {}
                return null;
            }
            this._classifiedAt = now; this._classifiedSt = st;
            return st;
        },
        update: async function (agent) {
            // ★机动性状态机 (用户: "bot应该通过上帝视角时刻对周围环境程序化建模,维护
            // 一个状态机" — 活埋事故的机理: 身体两格是空气(窒息反射不触发)但四面+顶
            // 全实心(一切移动失败),这个状态在bot的认知里根本不存在,于是它"转身但出
            // 不去"几小时。blockAt 就是零成本上帝视角 — 每2秒分类:
            //   FREE     有≥1个可走出口(2高空间+4内落脚)     → 正常
            //   POCKET   无水平出口但头顶开(可垫/可跳)        → 60s未变则垫/挖上
            //   ENTOMBED 出口零且头顶实心(活埋)               → 立即挖,不等任何计时
            //   SWIM     在水里                                → 交给游泳本能
            // 状态写 bot._mobility(vitals广播给监工),变化记 progress。)
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.lastEval < 2000) return;
            this.lastEval = now;
            // ★T-0166: mobility_observer (always-on, runs first in the tick) normally classified just now — reuse it;
            //   re-classifying would double-advance the debounce/ledger side effects. Fallback: classify here.
            let st = (now - (this._classifiedAt || 0) < 1000) ? this._classifiedSt : this.classify(agent, now);
            if (st == null) return;
            if (famineBodyFreeze(agent, 'mobility')) return;
            // ★C294: terracotta + sandstone are PICK-REQUIRED (badlands/mesa terrain) but were absent
            // here, so canMarchDig() read them as bare-handable → a pickless MAROONED bot endlessly
            // bare-handed terracotta@y60 ("Digging aborted" ×∞, never escaping) instead of turning to
            // dig the HAND-DIGGABLE red_sand all around it (live 2026-06-20: sealed in a terracotta
            // pocket with 283 red_sand it never touched; deaths 53→79 night death-loop). Treating them
            // as stony makes the march TURN AWAY from terracotta toward an escapable (red_sand/open)
            // bearing — the precise fix for the badlands-pocket no-pick seal.
            const STONY_MOBILITY = /stone|deepslate|andesite|diorite|granite|tuff|_ore$|obsidian|cobble|terracotta|sandstone/;
            const hasPick = () => bot.inventory.items().some(it => /_pickaxe$/.test(it.name));
            const heldIsPick = () => !!(bot.heldItem && /_pickaxe$/.test(bot.heldItem.name));
            const plannedNoPickStone = () => Date.now() < (bot._mobilityPlannedNoPickStoneUntil || 0);
            const invCounts = () => {
                try {
                    const out = {};
                    for (const it of bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count;
                    return out;
                } catch (e) { return {}; }
            };
            const reachableCraftingTable = () => {
                try {
                    const c = invCounts();
                    if ((c.crafting_table || 0) > 0) return true;
                    const near = world.getNearestBlock(bot, 'crafting_table', 4);
                    return !!(near && bot.entity.position.distanceTo(near.position) <= 4.5);
                } catch (e) {
                    return false;
                }
            };
            const hasTableMaterials = (c) => Object.keys(c || {}).some(n => /_planks$/.test(n) && c[n] >= 4);
            const emergencyPickBlocked = (why, reason, extra = '') => {
                const now = Date.now();
                bot._emergencyPickBlockedUntil = now + 10000;
                if (now - (bot._lastEmergencyPickBlockedLogAt || 0) > 10000) {
                    bot._lastEmergencyPickBlockedLogAt = now;
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [mobility] emergency pick blocked (${why}): ${reason}${extra ? ' ' + extra : ''}\n`);
                    } catch (e) {}
                }
                return false;
            };
            const ensureEmergencyPick = async (why = '') => {
                if (hasPick()) return true;
                if (Date.now() < (bot._emergencyPickBlockedUntil || 0)) return false;
                const c = invCounts();
                const plankName = Object.keys(c).find(n => /_planks$/.test(n) && c[n] >= 3);
                let recipe = null;
                if ((c.cobblestone || 0) >= 3 && (c.stick || 0) >= 2) recipe = 'stone_pickaxe';
                else if (plankName && (c.stick || 0) >= 2) recipe = 'wooden_pickaxe';
                if (!recipe) return false;
                if (!reachableCraftingTable()) {
                    if (!hasTableMaterials(c)) {
                        return emergencyPickBlocked(why, `${recipe} needs reachable crafting_table`, `cobble=${c.cobblestone || 0} stick=${c.stick || 0} table=${c.crafting_table || 0}`);
                    }
                    try {
                        const madeTable = await (skills.craftRecipeLocal || skills.craftRecipe)(bot, 'crafting_table', 1);
                        if (madeTable === false || !reachableCraftingTable()) {
                            return emergencyPickBlocked(why, `${recipe} cannot place/reach crafting_table`, `planks=${plankName ? c[plankName] : 0}`);
                        }
                    } catch (e) {
                        return emergencyPickBlocked(why, `crafting_table prep failed: ${e && e.message ? e.message : String(e)}`);
                    }
                }
                try {
                    fs.appendFileSync('bots/_supervisor/progress.txt',
                        `[${new Date().toISOString()}] [mobility] emergency pick craft (${why}): ${recipe}\n`);
                } catch (e) {}
                try {
                    const craftLocal = skills.craftRecipeLocal || skills.craftRecipe;
                    const ok = await Promise.race([
                        craftLocal(bot, recipe, 1),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('emergency-pick-timeout')), 12000)),
                    ]);
                    if (ok === false) emergencyPickBlocked(why, `${recipe} craft returned false`);
                } catch (e) {
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [mobility] emergency pick failed (${why}): ${e && e.message ? e.message : String(e)}\n`);
                    } catch (_) {}
                    try { bot.pathfinder && bot.pathfinder.stop(); } catch (_) {}
                    try { bot.clearControlStates(); } catch (_) {}
                }
                return hasPick();
            };
            const ensurePickForStone = async (block, why = '') => {
                if (!block || !STONY_MOBILITY.test(block.name || '')) return true;
                if (!hasPick()) await ensureEmergencyPick(why);
                // Sealed inside an enclosed cavity with no pick = trapped: allow bare-hand stone
                // breakout (slow, no drop, but the block disappears and the bot escapes). Without
                // this the reflex gates every direction (all stone) and the bot rots sealed-in
                // (observed: 1.5h frozen at y79, POCKET no-pick stone gate looping). breakBlockAt/
                // bot.dig now permit bounded bare-hand stone; only obsidian/bedrock stay refused.
                if (!hasPick()) return plannedNoPickStone() || !!(bot._mobility && bot._mobility.enclosed);
                if (heldIsPick()) return true;
                const pick = bot.inventory.items().find(it => /_pickaxe$/.test(it.name));
                try { if (pick) await skills.equip(bot, pick.name); } catch (e) {}
                await new Promise(r => setTimeout(r, 80));
                if (heldIsPick()) return true;
                try { await bot.tool.equipForBlock(block); } catch (e) {}
                await new Promise(r => setTimeout(r, 80));
                if (heldIsPick()) return true;
                // ★石棺豁免 (2026-07-03 00:07 实锤 @99,10-12,204 ENTOMBED 轮转 30min+ 零进展):
                // hasPick() 看得见一把装备不上的镐(库存幽灵条目/equip 风暴), 两次 equip 都拿
                // 不到手 → 旧逻辑 return false; 而 3788 的 pickless+enclosed 豁免因 hasPick()
                // ==true 根本走不到 — 两个豁免之间的缝隙就是永锁. 真困(ENTOMBED/SEALED 或
                // enclosed 且零出口)时拿什么挖什么: 徒手/杂物挖 stone ~7.5s 破块(无掉落),
                // guardedDig 的 C223 动态超时已按实际挖速放宽. obsidian/bedrock 仍拒绝(徒手
                // 250s+ 必超时死循环). 有镐且装备成功的原路径(上方提前 return true)不变.
                const mbT = bot._mobility || {};
                const trappedT = /ENTOMBED|SEALED/.test(mbT.state || '')
                    || (!!mbT.enclosed && (!mbT.exits || mbT.exits.length === 0));
                if (trappedT && !/obsidian|bedrock/.test(block.name || '')) {
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [mobility] stone dig bare-hand exemption (${why}): ${block.name} @${block.position.x},${block.position.y},${block.position.z} held=${bot.heldItem ? bot.heldItem.name : 'empty'} mob=${mbT.state || '-'} enclosed=${!!mbT.enclosed}\n`);
                    } catch (e) {}
                    return true;
                }
                try {
                    fs.appendFileSync('bots/_supervisor/progress.txt',
                        `[${new Date().toISOString()}] [mobility] stone dig blocked (${why}): ${block.name} @${block.position.x},${block.position.y},${block.position.z} held=${bot.heldItem ? bot.heldItem.name : 'empty'}\n`);
                } catch (e) {}
                return false;
            };
            const guardedDig = async (block, why = '') => {
                if (!block) return false;
                // ★T-0268: a suffocation dig-out owns the digging — anything but the head cell waits (two diggers cancel each other)
                const _isHeadCell = (b) => { try { const f = bot.entity.position.floored(); return !!(b && b.position && b.position.x === f.x && b.position.y === f.y + 1 && b.position.z === f.z); } catch (e) { return false; } };
                if (skills.suffocationRescueActive(bot) && !_isHeadCell(block)) {
                    return false;
                }
                // ★T-0174: drowning promotes ANY mobility dig to a rescue dig (owner 'mobility:DROWN-<why>').
                let _drown = false;
                try {
                    const _fp = bot.entity.position.floored();
                    _drown = skills.drowningPriority({ headInWater: /water/.test((bot.blockAt(_fp.offset(0, 1, 0)) || {}).name || ''),
                        feetInWater: /water/.test((bot.blockAt(_fp) || {}).name || ''), oxygen: bot.oxygenLevel });
                } catch (e) {}
                const owner = _drown ? `mobility:DROWN-${why || 'dig'}` : `mobility:${why || 'dig'}`;
                const _rescue = isRescueDig(owner, _drown);
                const acquire = async () => {
                    const t0 = Date.now();
                    // ★T-0174 dig-slot rule (mobility_signals.rescueMayPreempt): a rescue dig (ENTOMBED/SEALED escape,
                    // drowning) outranks any task dig holding the slot (death #10: mineDown kept chipping stone
                    // underwater, 'dig slot busy' ×6, drowned) → stopDigging + take the slot.
                    const _busy0 = bot.targetDigBlock || (bot._bodyDigLockUntil && Date.now() < bot._bodyDigLockUntil && bot._bodyDigLockOwner !== owner);
                    const _inDanger = _drown || (Date.now() - (bot.lastDamageTime || 0) < 3000);
                    if (_busy0 && rescueMayPreempt({ claimantOwner: owner, drowning: _drown, holderOwner: bot._bodyDigLockOwner, inDanger: _inDanger })) {
                        try { bot.stopDigging(); } catch (e) {}
                        bot._bodyDigLockOwner = owner;
                        bot._bodyDigLockUntil = Date.now() + 6000;
                        bot._rescuePreemptUntil = Date.now() + 6000;   // gate lock only after a real preemption
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★rescue dig preempts task dig (${owner}, O2=${bot.oxygenLevel}, was ${bot.targetDigBlock ? 'targetDigBlock' : '-'}) (T-0174)\n`); } catch (e) {}
                        return true;
                    }
                    while (Date.now() - t0 < 900) {
                        const busy = bot.targetDigBlock || (bot._bodyDigLockUntil && Date.now() < bot._bodyDigLockUntil);
                        if (!busy || bot._bodyDigLockOwner === owner) {
                            bot._bodyDigLockOwner = owner;
                            bot._bodyDigLockUntil = Date.now() + 6000;
                            return true;
                        }
                        await new Promise(r => setTimeout(r, 80));
                    }
                    try {
                        fs.appendFileSync('bots/_supervisor/progress.txt',
                            `[${new Date().toISOString()}] [mobility] dig slot busy (${why}) target=${block.name}@${block.position.x},${block.position.y},${block.position.z} heldBy=${bot._bodyDigLockOwner || 'targetDigBlock'}\n`);
                    } catch (e) {}
                    return false;
                };
                if (!(await acquire())) return false;
                if (_rescue) bot._rescueDigToken = owner;   // ★T-0174: our own digs pass the rescue slot lock in the bot.dig gate
                try {
                    for (let n = 0; n < 2; n++) {
                        const fresh = bot.blockAt(block.position);
                        if (!fresh || fresh.boundingBox !== 'block') return true;
                        // ★T-0131 ②: near death, never open a collapsing column — one block of gravel on the head is lethal.
                        //   ★T-0268 death #55 05:30:43 (10-11, 窒息 y-8): exception — when the head is ALREADY inside a block (suffocating),
                        //   the worst case has happened; refusing every gravity-adjacent dig (head gravel, side diorite under gravel)
                        //   left no way out at hp4→0. Digging may drop more gravel; not digging is certain death.
                        const _headB = bot.blockAt(bot.entity.position.floored().offset(0, 1, 0));
                        const _suffocating = !!(_headB && _headB.boundingBox === 'block');
                        if ((bot.health || 20) <= 4 && !_suffocating && gravityHazard((p) => bot.blockAt(p), fresh.position, fresh.name)) {
                            bot._gravityHoldUntil = Date.now() + 4000;
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0131 gravity dig refused at hp=${Math.round(bot.health || 0)} (${why}) ${fresh.name}@${fresh.position.x},${fresh.position.y},${fresh.position.z} — pick another bearing\n`); } catch (e) {}
                            return false;
                        }
                        bot._mobDigStep = `equip-pick:${why}`;   // ★T-0123 截止时间日志定位挂在哪一步
                        if (!(await ensurePickForStone(fresh, why))) return false;
                        bot._mobDigStep = `equip-tool:${why}`;
                        if (!STONY_MOBILITY.test(fresh.name || '')) { try { await bot.tool.equipForBlock(fresh); } catch (e) {} }
                        try { bot.clearControlStates(); } catch (e) {}
                        bot._mobDigStep = `lookAt:${why}`;
                        try { await bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true); } catch (e) {}
                        bot._mobDigStep = `dig:${why}`;
                        // ★DIG TIMEOUT must scale with ACTUAL dig time (C223). A fixed 5000ms aborts
                        // any dig slower than 5s — but bare-hand stone is ~7.5s (deepslate ~16.5s).
                        // Since C221 opened bare-hand stone digging to escape entombment, this fixed
                        // timeout SILENTLY DEFEATED it: every bare-hand stone dig hit 5s → stopDigging
                        // → "Digging aborted" → 0 progress → re-fire → PERMANENT entombment (act_trace:
                        // bot dug seq 126→129 on the SAME stone block, ok:false ms:5005 each, never
                        // broke free). Scale the cutoff to the block's real digTime×1.4 + 1.5s (cap 20s)
                        // and extend the body-dig lock to match so no other owner steals the slot mid-dig.
                        // ★T-0142: equip the FASTEST tool for THIS block in THIS situation before timing the dig —
                        // death #4 held a wooden pick (stone floating in water: 28150ms, > the 15s air supply)
                        // while an iron pick (9400ms) sat in the pack; ensurePickForStone accepts ANY held pick.
                        try {
                            const fp0 = bot.entity.position.floored();
                            const _inWater = !!bot.entity.isInWater || /water/.test((bot.blockAt(fp0.offset(0, 1, 0)) || {}).name || '') || /water/.test((bot.blockAt(fp0) || {}).name || '');
                            const tools = bot.inventory.items().filter(it => /_pickaxe$|_shovel$|_axe$/.test(it.name || '')).map(it => ({ name: it.name, type: it.type }));
                            if (bot.heldItem) tools.push({ name: bot.heldItem.name, type: bot.heldItem.type });
                            const plan = skills.escapeDigPlan(fresh, tools, { inWater: _inWater, onGround: !!bot.entity.onGround });
                            if (plan && (!bot.heldItem || bot.heldItem.name !== plan.tool)) { try { await skills.equip(bot, plan.tool); } catch (e) {} }
                        } catch (e) {}
                        // ★T-0143: same clock bot.dig really uses (in water / airborne each ×5, enchant/effects).
                        const digMs = mobilityDigTimeoutMs(bot, fresh);
                        bot._bodyDigLockUntil = Date.now() + digMs + 2000;
                        try {
                            const _gravity = gravityHazard((p) => bot.blockAt(p), fresh.position, fresh.name);
                            await Promise.race([
                                bot.dig(fresh, true),
                                new Promise((_, rej) => setTimeout(() => rej(new Error('dig-timeout')), digMs)),
                            ]);
                            // ★T-0268b: every mobility rescue dig (MAROONED-climb, ENTOMBED/SEALED/POCKET dig-out …) leaves a line with the
                            //   gravity column it opened under — death #55 couldn't tell which dig dropped the gravel. 1s throttle.
                            if (Date.now() - (bot._mobDigLogAt || 0) >= 1000) {
                                bot._mobDigLogAt = Date.now();
                                const _gc = [];
                                for (let _gy = 1; _gy <= 4; _gy++) { const _gb = bot.blockAt(fresh.position.offset(0, _gy, 0)); if (_gb && skills.GRAVITY_BLOCK_RE.test(_gb.name || '')) _gc.push(`${_gb.name}@y${fresh.position.y + _gy}`); }
                                const _fp = bot.entity.position;
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] dug ${fresh.name}@${fresh.position.x},${fresh.position.y},${fresh.position.z} (${why}) feet=${Math.floor(_fp.x)},${Math.floor(_fp.y)},${Math.floor(_fp.z)} gravityAbove=${_gc.join('/') || '-'} hp=${Math.round(bot.health || 0)} (T-0268b)\n`); } catch (e) {}
                            }
                            // ★T-0131 ①: the cell is open but its gravity column may still be coming down — drain it
                            //   (re-dig what lands) before ANY step into it; unresolved → hold steps, report failure.
                            if (_gravity) {
                                bot._mobDigStep = `gravity-settle:${why}`;
                                bot._bodyDigLockUntil = Date.now() + 20000;
                                const st = await settleGravityColumn({
                                    blockAt: (p) => bot.blockAt(p), entities: () => bot.entities,
                                    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
                                    dig: (b) => Promise.race([bot.dig(b, true), new Promise((_, rej) => setTimeout(() => rej(new Error('dig-timeout')), 4000))]),
                                    cell: fresh.position,
                                });
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0131 gravity column (${why}) ${fresh.name}@${fresh.position.x},${fresh.position.y},${fresh.position.z}: ${st.ok ? 'settled' : 'UNSETTLED ' + st.reason} redug=${st.redug}\n`); } catch (e) {}
                                if (!st.ok) { bot._gravityHoldUntil = Date.now() + 4000; return false; }
                            }
                            return true;
                        } catch (e) {
                            try { bot.stopDigging(); } catch (_) {}
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [mobility] dig retry ${n} (${why}) ${fresh.name}@${fresh.position.x},${fresh.position.y},${fresh.position.z}: ${e && e.message ? e.message : String(e)}\n`);
                            } catch (_) {}
                            await new Promise(r => setTimeout(r, 140));
                        }
                    }
                    return false;
                } finally {
                    if (bot._rescueDigToken === owner) { bot._rescueDigToken = null; bot._rescuePreemptUntil = 0; }
                    if (bot._bodyDigLockOwner === owner) {
                        bot._bodyDigLockOwner = null;
                        bot._bodyDigLockUntil = 0;
                    }
                }
            };
            // ★T-0131: set by guardedDig when a dug cell's gravity column hasn't settled (or a gravity dig was refused at
            //   low hp) — every dig-out/march step below honours it instead of walking under falling gravel.
            const gravityHeld = () => (bot._gravityHoldUntil || 0) > Date.now();
            // ── reactions ──
            if (st === 'SWIM_STUCK') {
                // ★C346 (T-0091): the swim instinct piston-bobs forever in a "head-hole + all-
                // water" topology — the only exit is one air cell straight up, all 4 horizontal
                // neighbors are water, no shore in range, and (when the pack is empty) it can't
                // pillar either, so it just jump-bobs y60↔62.7 with zero net horizontal motion
                // (live 2026-06-24 @51,62,2). The instinct is topology-blind to a VERTICAL exit;
                // model it here and climb out vertically instead of swimming in circles.
                execute(this, agent, async () => {
                    try { bot.interrupt_code = false; } catch (e) {}
                    const WS2 = ['water', 'flowing_water'];
                    const isWater2 = (b) => b && WS2.includes(b.name || '');
                    const isAir2 = (b) => b && ['air', 'cave_air', 'void_air'].includes(b.name || '');
                    const FILL2 = ['dirt', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'stone', 'tuff', 'gravel', 'sand', 'red_sand', 'sandstone', 'netherrack', 'deepslate'];
                    const filler2 = () => { try { const c = world.getInventoryCounts(bot); return FILL2.find(n => (c[n] || 0) > 0) || Object.keys(c).find(n => /_log$/.test(n) && c[n] > 0); } catch (e) { return null; } };
                    if (Date.now() - (bot._lastSwimStuckSayAt || 0) > 15000) { bot._lastSwimStuckSayAt = Date.now(); say(agent, 'Water-locked — climbing the vertical exit.'); }
                    const m2 = bot.entity.position.floored();
                    // VERTICAL-EXIT topology: air directly overhead (the one hole) + all four
                    // horizontal neighbors at head height are water (no shore to swim to).
                    const above = bot.blockAt(m2.offset(0, 2, 0));
                    const headRing = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => bot.blockAt(m2.offset(dx, 1, dz)));
                    const verticalExit = isAir2(above) && headRing.every(b => isWater2(b) || !b);
                    const f2 = filler2();
                    if (verticalExit && f2) {
                        // have blocks → pillar the feet straight up into the hole (100% reliable).
                        try { await bot.look(bot.entity.yaw, -1.4, false); } catch (e) {}
                        bot.setControlState('forward', false);
                        try { await skills.placeBlockUnderFeet(bot, f2, { retries: 2, settleMs: 180 }); } catch (e) { try { bot.setControlState('jump', false); } catch (e2) {} }
                        await new Promise(r => setTimeout(r, 200));
                    } else if (verticalExit) {
                        // EMPTY pack, no shore: water buoyancy + held jump + look-up lets the body
                        // rise into a single-cell air hole. Hold jump and grind up; re-evaluated
                        // each tick, leaves SWIM_STUCK the instant onGround in the hole.
                        try { await bot.look(bot.entity.yaw, -1.45, false); } catch (e) {}
                        bot.setControlState('forward', true);   // a touch of forward bias seats the body under the hole
                        bot.setControlState('jump', true);
                        await new Promise(r => setTimeout(r, 700));
                        try { bot.setControlState('forward', false); } catch (e) {}
                        // if we surfaced (head now air + onGround), release
                        const hb = bot.blockAt(bot.entity.position.offset(0, 1, 0));
                        if (isAir2(hb) && bot.entity.onGround) { try { bot.clearControlStates(); } catch (e) {} }
                    } else {
                        // Not a clean vertical hole. If we carry blocks, pillar up anyway (always
                        // escapes water). Otherwise swim hard toward the NEAREST solid block (a
                        // water body is finite; commit to a heading) — the EMPTY-pack last resort,
                        // mirrors the instinct's explore but state-driven so the bob can't resume.
                        if (f2) {
                            try { await bot.look(bot.entity.yaw, -1.4, false); } catch (e) {}
                            bot.setControlState('forward', false);
                            try { await skills.placeBlockUnderFeet(bot, f2, { retries: 2, settleMs: 180 }); } catch (e) {}
                            await new Promise(r => setTimeout(r, 200));
                        } else {
                            // find nearest solid (non-water) block in a 12-radius shell, swim at it.
                            let tgt = null, bd = 1e9;
                            for (let dx = -12; dx <= 12; dx++) for (let dz = -12; dz <= 12; dz++) {
                                const d2 = dx * dx + dz * dz; if (d2 < 1 || d2 >= bd) continue;
                                for (let dy = 2; dy >= -3; dy--) {
                                    const g = bot.blockAt(m2.offset(dx, dy, dz));
                                    if (g && g.boundingBox === 'block' && !WS2.includes(g.name)) { tgt = m2.offset(dx, dy + 1, dz); bd = d2; break; }
                                }
                            }
                            if (tgt) { try { await bot.lookAt(tgt.offset(0.5, 0, 0.5), true); } catch (e) {} }
                            else { try { await bot.look((this._swimExploreYaw = (this._swimExploreYaw || bot.entity.yaw) + Math.PI / 2.5), -0.05, true); } catch (e) {} }
                            bot.setControlState('forward', true);
                            bot.setControlState('sprint', true);
                            bot.setControlState('jump', true);   // ride the surface, don't sink
                            await new Promise(r => setTimeout(r, 320));
                            try { bot.clearControlStates(); } catch (e) {}
                        }
                    }
                    // ★T-0091: NO re-anchor here — the swim tracker stays latched until real headway,
                    // so this reflex keeps the body burst after burst instead of 1 burst per 12s.
                    try { bot._mobility = { ...(bot._mobility || {}), state: 'SWIM_STUCK', since: this.stateSince }; } catch (e) {}
                });
            } else if (st === 'ENTOMBED' && (() => {
                // ★T-0105: a breathable 1×1 pocket at night is the night shelter itself (nightShelter /
                // bunkerDown built it on purpose) — do NOT dig it open. Taking damage / water / daylight
                // → falls through to the normal instant dig-out below.
                try {
                    const fp = bot.entity.position.floored();
                    const shelter = skills.entombedIsNightShelter({
                        timeOfDay: bot.time && bot.time.timeOfDay,
                        feetName: (bot.blockAt(fp) || {}).name,
                        headName: (bot.blockAt(fp.offset(0, 1, 0)) || {}).name,
                        msSinceDamage: Date.now() - (bot.lastDamageTime || 0),
                    });
                    if (shelter && Date.now() - (this._entNightShelterLogAt || 0) > 30000) {
                        this._entNightShelterLogAt = Date.now();
                        try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ENTOMBED at night in a breathable pocket @${fp.x},${fp.y},${fp.z} — treating as night shelter, no dig-out (T-0105)\n`); } catch (e) {}
                    }
                    return shelter;
                } catch (e) { return false; }
            })()) {
                try { bot._mobility = { ...(bot._mobility || {}), state: 'ENTOMBED', since: this.stateSince, nightShelter: true }; } catch (e) {}
            } else if (st === 'ENTOMBED') {
                // instant dig-out, reflex priority — no stagnation timer, no material
                // gate (entombed = the gate's exception BY DEFINITION). Head toward the
                // anchor; one 2-cell column per execute burst, state re-evaluated next tick.
                // ★T-0123: burst 有截止时间 — 任何无超时 await (equip/lookAt) 挂住都不能冻住模式循环。
                execute(this, agent, withBurstDeadline(async () => {
                    const tableHold = tableRecoveryHold(bot);
                    if (tableHold) {
                        try {
                            bot.pathfinder && bot.pathfinder.setGoal && bot.pathfinder.setGoal(null);
                            bot.pathfinder && bot.pathfinder.stop && bot.pathfinder.stop();
                            bot.clearControlStates();
                        } catch (e) {}
                        if (Date.now() - (bot._lastEntombedTableRecoveryGateAt || 0) > 15000) {
                            bot._lastEntombedTableRecoveryGateAt = Date.now();
                            const p = bot.entity.position.floored();
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [mobility] ENTOMBED table recovery hold pos=${p.x},${p.y},${p.z} raw16=${tableHold.raw} layered16=${tableHold.layered} nearest=${Number.isFinite(tableHold.nearest) ? tableHold.nearest.toFixed(1) : '-'} day=${!tableHold.isNight} — hold shaft while prepNether owns surface recovery\n`);
                            } catch (e) {}
                        }
                        try { bot._mobility = { ...(bot._mobility || {}), state: 'ENTOMBED', since: this.stateSince }; } catch (e) {}
                        return;
                    }
                    say(agent, 'Entombed — digging out!');
                    // 锚点只用来挑「先凿哪个朝向」，不是直线奔向该坐标（下面 bearings 有轮转兜底）。默认值原本
                    // 写死 (96,-34) —— 那是开发机世界的坐标，对新用户毫无意义。改成自身位置：读不到
                    // bed/spawn 时退化成一个确定的默认朝向，由轮转逻辑找出真正凿得穿的那面。
                    let bx = bot.entity.position.x, bz = bot.entity.position.z;
                    try { const bj = JSON.parse(fs.readFileSync('bots/_supervisor/bed.json', 'utf8')); if (typeof bj.x === 'number') { bx = bj.x; bz = bj.z; } } catch (e) {}
                    // ghost-bed guard: 距床>60(缰绳外)=床大概率已无效(死276后 bed.json 还是
                    // 崖壁区老坐标,挖出方向被幽灵床带偏) → spawn_pos 兜底(真锚)
                    try { if (Math.hypot(bx - bot.entity.position.x, bz - bot.entity.position.z) > 60) { const sj = JSON.parse(fs.readFileSync('bots/_supervisor/spawn_pos.json', 'utf8')); if (typeof sj.x === 'number') { bx = sj.x; bz = sj.z; } } } catch (e) {}
                    const me = bot.entity.position;
                    const m2 = me.floored();
                    // ★C347 (T-0096): AQUIFER-AWARE ROTATING DIG-OUT. The old code dug ONE fixed
                    // anchor-bearing column every burst. In a savanna-shallow AQUIFER that's a death
                    // loop: break the anchor-side wall → water from the breach + neighbors floods the
                    // cell → re-seals → next tick re-evaluates ENTOMBED → dig the SAME refilling water
                    // wall again (live 06-25: 229× "Entombed/Sealed" in 69min, mining-signal ~0). Two
                    // fixes: (1) NEVER tunnel toward a cell whose dig opens onto water/lava — that just
                    // floods us; skip those bearings. (2) When the anchor bearing is blocked (water or
                    // no net progress), ROTATE through all four horizontals + straight UP, so we punch
                    // out the DRY side of the pocket instead of grinding the wet one forever. UP is
                    // tried last-resort: in an aquifer the dry escape is usually a horizontal land cell,
                    // but if every horizontal is water, mining up reaches air/surface.
                    const anchorSx = Math.abs(bx - me.x) > Math.abs(bz - me.z) ? (Math.sign(bx - me.x) || 1) : 0;
                    const anchorSz = anchorSx === 0 ? (Math.sign(bz - me.z) || 1) : 0;
                    // candidate bearings: anchor-first, then rotate; [0,0]=straight up
                    const bearings = [[anchorSx, anchorSz], [anchorSz, -anchorSx], [-anchorSz, anchorSx], [-anchorSx, -anchorSz], [0, 0]];
                    const isWet = (c) => { const b = bot.blockAt(c); return !!(b && /water|lava/.test(b.name || '')); };
                    // a bearing is FLOODY if the column we'd open (foot+head) OR what lies just beyond
                    // it is water — digging it only lets water in. Reject those outright.
                    const floodyBearing = (dx, dz) => {
                        if (dx === 0 && dz === 0) return isWet(m2.offset(0, 2, 0)) || isWet(m2.offset(0, 3, 0));
                        return isWet(m2.offset(dx, 0, dz)) || isWet(m2.offset(dx, 1, dz)) || isWet(m2.offset(dx * 2, 0, dz)) || isWet(m2.offset(dx * 2, 1, dz));
                    };
                    // net-progress rotation: if we haven't moved >1.5b since the last burst, advance the
                    // bearing pointer so we stop grinding a wall that won't open (refilling water / bedrock-
                    // backed). Persisted on bot so it survives the per-burst execute re-entry.
                    const _ep = me;
                    if (!bot._entombDir || !bot._entombAnchor || _ep.distanceTo(bot._entombAnchor) > 1.5) {
                        // moved >1.5b since last burst (or first entry) → re-anchor, keep the current bearing pointer
                        bot._entombAnchor = _ep.clone(); if (!bot._entombDir) bot._entombDirIdx = 0; bot._entombStuckBursts = 0;
                    } else {
                        bot._entombStuckBursts = (bot._entombStuckBursts || 0) + 1;
                        if (bot._entombStuckBursts >= 2) { bot._entombDirIdx = ((bot._entombDirIdx || 0) + 1) % bearings.length; bot._entombStuckBursts = 0; }
                    }
                    // pick the first NON-FLOODY bearing starting at the current pointer; if all four
                    // horizontals flood, fall through to UP ([0,0], never floody unless capped by water).
                    let chosen = null;
                    for (let k = 0; k < bearings.length; k++) {
                        const idx = ((bot._entombDirIdx || 0) + k) % bearings.length;
                        const [dx, dz] = bearings[idx];
                        if (!floodyBearing(dx, dz)) { chosen = [dx, dz]; bot._entombDirIdx = idx; break; }
                    }
                    if (!chosen) chosen = [0, 0];   // everything wet → dig up regardless, air is above water
                    bot._entombDir = chosen;
                    const [sx, sz] = chosen;
                    const cells = (sx === 0 && sz === 0)
                        ? [m2.offset(0, 2, 0), m2.offset(0, 3, 0)]   // straight up: clear head + above-head
                        : [m2.offset(sx, 1, sz), m2.offset(sx, 0, sz)];
                    for (const c of cells) {
                        const b = bot.blockAt(c);
                        if (b && b.boundingBox === 'block' && !/bedrock|water|lava/.test(b.name)) {
                            await guardedDig(b, 'ENTOMBED');
                        }
                    }
                    if (sx === 0 && sz === 0) {
                        // dig-up step: jump into the cleared column
                        try { await bot.lookAt(m2.offset(0.5, 2.4, 0.5), true); } catch (e) {}
                        if (!gravityHeld()) bot.setControlState('jump', true);   // ★T-0131 no step into a collapsing column
                        bot.setControlState('forward', false);
                    } else {
                        try { await bot.lookAt(m2.offset(sx + 0.5, 1.6, sz + 0.5), true); } catch (e) {}
                        if (!gravityHeld()) bot.setControlState('forward', true);   // ★T-0131 no step into a collapsing column
                    }
                    await new Promise(r => setTimeout(r, 600));
                    try { bot.clearControlStates(); } catch (e) {}
                }, undefined, () => {
                    try { bot.clearControlStates(); bot.stopDigging(); } catch (e) {}
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0123 ENTOMBED dig-out burst exceeded deadline (step=${bot._mobDigStep || '?'}) — releasing the mode slot so state re-evaluates\n`); } catch (e) {}
                }));
            } else if (st === 'SEALED') {
                // ★C341 (T-0074): walled into a room with interior air — mine OUT through the nearest wall
                // toward the home anchor, then step into the breach. Re-evaluated each tick; the moment a
                // wall is breached the flood spills and st leaves SEALED (→ FREE). Mirrors the ENTOMBED
                // dig-out but the adjacent cell toward the anchor may be room-interior AIR, so scan a few
                // cells for the first solid wall before digging. guardedDig material-gates + reach-handles.
                // ★T-0123: 同 ENTOMBED, burst 有截止时间。
                execute(this, agent, withBurstDeadline(async () => {
                    try { bot.interrupt_code = false; } catch (e) {}
                    if (Date.now() - (bot._lastSealedSayAt || 0) > 20000) { bot._lastSealedSayAt = Date.now(); say(agent, 'Sealed in a room — mining out!'); }
                    // 锚点只用来挑「先凿哪个朝向」，不是直线奔向该坐标（下面 bearings 有轮转兜底）。默认值原本
                    // 写死 (96,-34) —— 那是开发机世界的坐标，对新用户毫无意义。改成自身位置：读不到
                    // bed/spawn 时退化成一个确定的默认朝向，由轮转逻辑找出真正凿得穿的那面。
                    let bx = bot.entity.position.x, bz = bot.entity.position.z;
                    try { const bj = JSON.parse(fs.readFileSync('bots/_supervisor/bed.json', 'utf8')); if (typeof bj.x === 'number') { bx = bj.x; bz = bj.z; } } catch (e) {}
                    try { if (Math.hypot(bx - bot.entity.position.x, bz - bot.entity.position.z) > 60) { const sj = JSON.parse(fs.readFileSync('bots/_supervisor/spawn_pos.json', 'utf8')); if (typeof sj.x === 'number') { bx = sj.x; bz = sj.z; } } } catch (e) {}
                    const me = bot.entity.position;
                    const anchorSx = Math.abs(bx - me.x) > Math.abs(bz - me.z) ? (Math.sign(bx - me.x) || 1) : 0;
                    const anchorSz = anchorSx === 0 ? (Math.sign(bz - me.z) || 1) : 0;
                    const m2 = me.floored();
                    // ★C347 (T-0096): AQUIFER-AWARE SEALED dig-out (mirrors the ENTOMBED fix). The old code
                    // ground the anchor bearing's wall (then any wall) with no water-avoidance and no
                    // rotation — in a flooded room the breach floods, re-seals, and we re-mine the same
                    // wet wall forever ("Sealed in a room — mining out!" 229× in the live loop). Skip
                    // bearings whose breach opens onto water; rotate the chosen bearing when no net
                    // progress so we punch out the DRY wall instead of the refilling one.
                    const isWet = (c) => { const b = bot.blockAt(c); return !!(b && /water|lava/.test(b.name || '')); };
                    const bearings = [[anchorSx, anchorSz], [anchorSz, -anchorSx], [-anchorSz, anchorSx], [-anchorSx, -anchorSz]];
                    // probe up to 3 cells along a bearing for the first solid wall; FLOODY if that wall
                    // (or what's beyond it) is water — opening it just lets the room re-flood.
                    const wallAlong = (dx, dz) => {
                        for (let step = 1; step <= 3; step++) {
                            for (const c of [m2.offset(dx * step, 1, dz * step), m2.offset(dx * step, 0, dz * step)]) {
                                const b = bot.blockAt(c);
                                if (b && /water|lava/.test(b.name || '')) return { floody: true };   // hit water before a dry wall
                                if (b && b.boundingBox === 'block' && !/bedrock/.test(b.name || '')) {
                                    const beyond = bot.blockAt(c.offset(dx, 0, dz));
                                    return { floody: !!(beyond && /water|lava/.test(beyond.name || '')), cell: c, block: b };
                                }
                            }
                        }
                        return null;   // all air for 3 cells along this bearing → not a wall to breach
                    };
                    const _sp = me;
                    if (!bot._sealedAnchorPos || _sp.distanceTo(bot._sealedAnchorPos) > 1.5) {
                        bot._sealedAnchorPos = _sp.clone(); bot._sealedStuckBursts = 0;
                    } else {
                        bot._sealedStuckBursts = (bot._sealedStuckBursts || 0) + 1;
                        if (bot._sealedStuckBursts >= 2) { bot._sealedDirIdx = ((bot._sealedDirIdx || 0) + 1) % bearings.length; bot._sealedStuckBursts = 0; }
                    }
                    let dug = false, sx = anchorSx, sz = anchorSz;
                    // ★T-0132: a breach column with gravity blocks in/over it re-fills (gravel cascade) and
                    // drops onto whoever steps in. Two passes: first only gravity-free walls, then (no other
                    // choice) gravity walls — which we mine from where we stand without stepping in (below).
                    const _gravCol = (w) => { try { return skills.gravityOverColumn((p) => bot.blockAt(p), w.cell.x, m2.y, w.cell.z); } catch (e) { return false; } };
                    let _gravBreach = false;
                    // try bearings from the current pointer, dig the first DRY breachable wall
                    for (let pass = 0; pass < 2 && !dug; pass++)
                    for (let k = 0; k < bearings.length && !dug; k++) {
                        const idx = ((bot._sealedDirIdx || 0) + k) % bearings.length;
                        const [dx, dz] = bearings[idx];
                        const w = wallAlong(dx, dz);
                        if (w && !w.floody && w.block && (pass === 1 || !_gravCol(w))) {
                            _gravBreach = _gravCol(w);
                            await guardedDig(w.block, 'SEALED'); dug = true; sx = dx; sz = dz; bot._sealedDirIdx = idx;
                            // clear the rest of the 2-high column at that wall cell
                            const other = w.cell.y === m2.y + 1 ? bot.blockAt(w.cell.offset(0, -1, 0)) : bot.blockAt(w.cell.offset(0, 1, 0));
                            if (other && other.boundingBox === 'block' && !/bedrock|water|lava/.test(other.name || '')) { try { await guardedDig(other, 'SEALED'); } catch (e) {} }
                        }
                    }
                    // every horizontal bearing is wet or air-only → mine straight UP toward the surface/air
                    if (!dug) {
                        // ★T-0132: never mine UP under a gravity column — whatever we free falls into our head cell.
                        const _gravUp = (() => { try { return skills.gravityOverColumn((p) => bot.blockAt(p), m2.x, m2.y + 2, m2.z); } catch (e) { return true; } })();
                        if (!_gravUp) {
                            for (const c of [m2.offset(0, 2, 0), m2.offset(0, 3, 0)]) {
                                const b = bot.blockAt(c);
                                if (b && b.boundingBox === 'block' && !/bedrock|water|lava/.test(b.name || '')) { await guardedDig(b, 'SEALED-up'); dug = true; }
                            }
                        }
                        if (dug) { sx = 0; sz = 0; }
                    }
                    // ★T-0132: after breaching a gravity wall, only step in once the column has stopped
                    // falling (breach cells empty AND nothing gravity left over them). Otherwise stay put —
                    // the next burst digs the refilled cell again from outside (gravel only falls straight
                    // down the breach column, never onto a bot standing beside it).
                    if (dug && (sx !== 0 || sz !== 0) && _gravBreach) {
                        await new Promise(r => setTimeout(r, 400));   // let the cascade land
                        const bx2 = m2.x + sx, bz2 = m2.z + sz;
                        let stillFalling = true;
                        try { stillFalling = skills.gravityOverColumn((p) => bot.blockAt(p), bx2, m2.y, bz2); } catch (e) {}
                        if (stillFalling) {
                            if (Date.now() - (bot._sealedGravLogAt || 0) > 8000) {
                                bot._sealedGravLogAt = Date.now();
                                try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] SEALED breach @${bx2},${m2.y},${bz2} under a gravity column — mining it from outside, not stepping in (T-0132) hp=${Math.round(bot.health)}\n`); } catch (e) {}
                            }
                            try { bot.clearControlStates(); } catch (e) {}
                            return;
                        }
                    }
                    if (sx === 0 && sz === 0) {
                        try { await bot.lookAt(m2.offset(0.5, 2.4, 0.5), true); } catch (e) {}
                        if (!gravityHeld()) bot.setControlState('jump', true);   // ★T-0131 no step into a collapsing column
                    } else {
                        try { await bot.lookAt(m2.offset(sx + 0.5, 1.6, sz + 0.5), true); } catch (e) {}
                        if (!gravityHeld()) bot.setControlState('forward', true);   // ★T-0131 no step into a collapsing column
                    }
                    await new Promise(r => setTimeout(r, 500));
                    try { bot.clearControlStates(); } catch (e) {}
                }, undefined, () => {
                    try { bot.clearControlStates(); bot.stopDigging(); } catch (e) {}
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0123 SEALED dig-out burst exceeded deadline (step=${bot._mobDigStep || '?'}) — releasing the mode slot\n`); } catch (e) {}
                }));
            } else if (st === 'MAROONED') {
                // ★ENGINEERED MARCH — locally free but every pathfind dead-ends (shattered
                // cliff/lake terrain): stop asking the planner, BUILD the road. Locked
                // heading toward the anchor; per segment: clear the 2-high cell ahead
                // (material-gated: no-pick never bare-hands stone), bridge a gap
                // (place into the NEIGHBOR cell at foot height, body-clearance checked,
                // no self-place race), step in. ~6 cells per burst, state re-evaluated
                // between bursts; >20 blocks of net displacement re-anchors to FREE.
                execute(this, agent, async () => {
                    // ★C285 consume the activation interrupt ONCE on entry (same discipline as
                    // 826/891/1283): the seg loop below honors `if(bot.interrupt_code)break`, so a
                    // watchdog "Pinned — kicking the stack" forced interrupt that set interrupt_code
                    // would otherwise break EVERY seg the instant the march starts → march runs but
                    // digs/moves nothing → the 25min body-freeze. Clear once here; new interrupts
                    // (death/real stop) set AFTER this still break the loop promptly.
                    try { bot.interrupt_code = false; } catch (e) {}
                    // ★T-0154 残血 hold: the march climbs (forward+jump) and steps over ledges — at hp<=6 one
                    //   missed landing is lethal (death #6: canopy climb to y76.2 at hp1, fell ~3.5). A trapped-but-
                    //   safe bot loses nothing by waiting for food/regen; a falling one loses the whole kit.
                    if (!lowHpMovementProfile(bot.health).allowJump) {
                        try { bot.clearControlStates(); } catch (e) {}
                        // ★T-0182 #25: the hold only makes sense if waiting actually heals (food≥regen line or
                        //   something to eat). Otherwise kernelDriver (yielding to MAROONED) never dispatches feedUp
                        //   and the bot freezes until a mob <6b wakes someone — release to FREE like the famine gate.
                        const _edible = bot.inventory.items().some(i => FAMINE_FOOD_RE.test(i.name || ''));
                        if (!lowHpHoldRecovers({ hp: bot.health, food: bot.food, hasEdible: _edible })) {
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] MAROONED low-hp hold would never heal (hp=${Math.round(bot.health || 0)} food=${bot.food} no food) — release to FREE so feedUp can dispatch (T-0182 #25)\n`); } catch (e) {}
                            this.lastState = 'FREE';
                            this.stateSince = Date.now();
                            this.regAnchor = bot.entity.position.clone();
                            this.regAt = Date.now();
                            this.maroonedAt = 0;
                            bot._marchDir = null;
                            bot._marchFails = 0;
                            bot._maroonedMarchOrigin = null;
                            try { bot._mobility = { ...(bot._mobility || {}), state: 'FREE', since: this.stateSince }; } catch (e) {}
                            return;
                        }
                        if (Date.now() - (bot._lowHpMarchHoldLogAt || 0) > 30000) {
                            bot._lowHpMarchHoldLogAt = Date.now();
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [mobility] ★T-0154 MAROONED low-hp hold hp=${Math.round(bot.health || 0)} food=${bot.food} — no climb/jump/ledge march until hp>6
`); } catch (e) {}
                        }
                        return;
                    }
                    const noEdible = !bot.inventory.items().some(i => FAMINE_FOOD_RE.test(i.name || ''));
                    if (bot.food <= 6 && noEdible) {
                        try { bot.clearControlStates(); } catch (e) {}
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] MAROONED famine gate food=${bot.food} hp=${Math.round(bot.health || 0)} — release to feedUp, no road dig\n`);
                        } catch (e) {}
                        this.lastState = 'FREE';
                        this.stateSince = Date.now();
                        this.regAnchor = bot.entity.position.clone();
                        this.regAt = Date.now();
                        this.maroonedAt = 0;
                        bot._marchDir = null;
                        bot._marchFails = 0;
                        bot._maroonedMarchOrigin = null;
                        try { bot._mobility = { ...(bot._mobility || {}), state: 'FREE', since: this.stateSince }; } catch (e) {}
                        return;
                    }
                    say(agent, 'Marooned — engineering a road out.');
                    try { if (!bot._maroonedMarchOrigin) bot._maroonedMarchOrigin = bot.entity.position.clone(); } catch (e) {}
                    // ★LOCKED MARCH DIRECTION (用户实拍"左挖一下右挖一下像无头苍蝇": 旧版每
                    // burst 重算方向,而"距锚<25反向"的翻转边界正好骑在 bot 的徘徊半径上 —
                    // 每轮翻一次=方向振荡。修: 方向第一次算好就挂 bot._marchDir 锁死,全程
                    // 不重算;只有该方向连续2个burst位移<2格(真走不动)才右转90°。)
                    if (!bot._marchDir) {
                        // ★MARCH TOWARD A TREE first (宏观钟摆机理: "距床<25反向开拓"把行军
                        // 派进东侧迷宫,>25又派回——25格边界两侧反复横跳;而锚区整体是寻路孤岛
                        // (树全在崖顶,11棵拉黑,任务层在哪都 noPath 累积),MAROONED 必然复发,
                        // 行军成了无目的钟摆。人类被困+缺木头不会盲目开拓——朝看得见的树修路。
                        // 拉黑树="寻路不可达",行军不用寻路,修路恰恰可达。y差>6的崖顶冠不追
                        // (水平行军够不着),无低位树才回退朝床/背床。)
                        try { bot._marchTargetY = null; } catch (e) {}   // C307-A(T-0039): reset elevation target each fresh direction lock; set below only if a log is targeted
                        const me0 = bot.entity.position;
                        let ux = null, uz = null;
                        try {
                            const logIds = Object.values(bot.registry.blocksByName)
                                .filter(b => /_log$/.test(b.name)).map(b => b.id);
                            const hits = await world.getNearestBlocksWhereAsync(bot, logIds, 64, 8);
                            const reachable = (hits || []).map(b => b.position).filter(p => Math.abs(p.y - me0.y) <= 6)
                                .sort((a, b) => me0.distanceTo(a) - me0.distanceTo(b));
                            if (reachable.length) {
                                ux = reachable[0].x - me0.x; uz = reachable[0].z - me0.z;
                                try { bot._marchTargetY = reachable[0].y; } catch (e) {}   // C307-A(T-0039): remember log elevation so the seg loop stair-climbs to it
                                say(agent, `March target: log @${reachable[0].x},${reachable[0].y},${reachable[0].z}`);
                            }
                        } catch (e) {}
                        if (ux === null) {
                            // 锚点只用来挑「先凿哪个朝向」，不是直线奔向该坐标（下面 bearings 有轮转兜底）。默认值原本
                    // 写死 (96,-34) —— 那是开发机世界的坐标，对新用户毫无意义。改成自身位置：读不到
                    // bed/spawn 时退化成一个确定的默认朝向，由轮转逻辑找出真正凿得穿的那面。
                    let bx = bot.entity.position.x, bz = bot.entity.position.z;
                            try { const bj = JSON.parse(fs.readFileSync('bots/_supervisor/bed.json', 'utf8')); if (typeof bj.x === 'number') { bx = bj.x; bz = bj.z; } } catch (e) {}
                            // ghost-bed guard: 距床>60=床大概率已无效(死276后 bed.json 还是崖壁区
                            // 老坐标,行军被幽灵床带偏朝东远离 spawn 的树) → spawn_pos 兜底
                            try { if (Math.hypot(bx - me0.x, bz - me0.z) > 60) { const sj = JSON.parse(fs.readFileSync('bots/_supervisor/spawn_pos.json', 'utf8')); if (typeof sj.x === 'number') { bx = sj.x; bz = sj.z; } } } catch (e) {}
                            const dHome = Math.hypot(bx - me0.x, bz - me0.z);
                            ux = (bx - me0.x); uz = (bz - me0.z);
                            if (dHome < 25) { ux = -ux; uz = -uz; }
                        }
                        const sx0 = Math.abs(ux) > Math.abs(uz) ? Math.sign(ux) || 1 : 0;
                        bot._marchDir = [sx0, sx0 === 0 ? Math.sign(uz) || 1 : 0];
                        bot._marchFails = 0;
                    }
                    const [sx, sz] = bot._marchDir;
                    const _mStart = bot.entity.position.clone();
                    const _origin = bot._maroonedMarchOrigin || _mStart;
                    const _foodTight = bot.food <= 10 && noEdible;
                    const _maxSeg = _foodTight ? 2 : 6;
                    const FILLR = /^dirt$|cobblestone|cobbled|granite|andesite|diorite|^stone$|tuff|gravel|_log$/;
                    const canMarchDig = (b) => b
                        && b.boundingBox === 'block'
                        && !/bedrock|water|lava/.test(b.name)
                        && (hasPick() || !STONY_MOBILITY.test(b.name));
                    for (let seg = 0; seg < _maxSeg; seg++) {
                        if (bot.interrupt_code || bot.health <= 0) break;
                        const m2 = bot.entity.position.floored();
                        let stoneBlocked = null;
                        // ★C307-A (T-0039): STAIR-CLIMB toward an ELEVATED target (log on a hillside).
                        // The old march only cleared the 2-high cell AHEAD at the SAME level, so on
                        // rising terrain it tunnelled HORIZONTALLY under an elevated log (e.g. target
                        // dy+3) and never reached it → keystone wood deadlock (and the same horizontal-
                        // only road-out that fall-killed #106 chasing an elevated target). When the
                        // locked target is above us and the foot-ahead is a solid STEP whose head/above
                        // can be cleared, climb the step instead of tunnelling under it.
                        // ★STEP-UP FIX (live "狂挖泥土" 用户实拍: 每步把身前 2 格一起挖掉,身前台阶
                        // 永远还是 2 格): the old march cleared the 2-high cell ahead — digging BOTH the
                        // foot-level and head-level block — so on a RISING slope it carved the step down to
                        // its own foot level and walked forward at the SAME Y; the hill kept rising, the next
                        // face was again 2-high, and it burrowed dirt horizontally forever, never gaining the
                        // 1 block it needed to jump up. Fix: whenever a SOLID STEP is ahead (foot-ahead solid)
                        // and we're not headed clearly downhill, CLIMB it — keep the foot-ahead block as the
                        // step, clear head/above, and jump ONTO it (feet rise 1). Only when the climb is capped
                        // (unbreakable above) do we fall back to the horizontal clear, and even then we NEVER
                        // dig away a climbable step's foot block. (Generalises the old C307-A climb, which only
                        // fired toward a log target it already knew was elevated — bot._marchTargetY.)
                        const _footAhead = bot.blockAt(m2.offset(sx, 0, sz));
                        // ★T-0152: leaves are an obstacle to tunnel through, never a road to climb onto (death #6:
                        // marched up a spruce canopy to y76 and fell off its 1-wide edge at hp1).
                        const _stepSolid = _footAhead && _footAhead.boundingBox === 'block' && skills.marchStepClimbable(_footAhead.name);
                        const _tgtY = bot._marchTargetY;
                        const _tgtBelow = Number.isFinite(_tgtY) && _tgtY < m2.y - 1.5;   // target clearly downhill → tunnel through, don't climb over
                        let _climbedStep = false;
                        if (_stepSolid && !_tgtBelow) {
                            let _climbBlocked = false;
                            // clear head-ahead (dy1), above-ahead (dy2) and own-above (dy2) so there is room to rise onto the step
                            for (const c of [m2.offset(sx, 1, sz), m2.offset(sx, 2, sz), m2.offset(0, 2, 0)]) {
                                const b = bot.blockAt(c);
                                if (b && b.boundingBox === 'block' && !/bedrock|water|lava/.test(b.name)) {
                                    if (!canMarchDig(b)) { _climbBlocked = true; break; }
                                    await guardedDig(b, 'MAROONED-climb');
                                }
                            }
                            if (!_climbBlocked) {
                                _climbedStep = true;   // keep the foot-ahead block as the step — never dual-dig it away below
                                try { await bot.lookAt(m2.offset(sx + 0.5, 1.2, sz + 0.5), true); } catch (e) {}
                                if (!gravityHeld()) bot.setControlState('forward', true);   // ★T-0131 no step into a collapsing column
                                if (!gravityHeld()) bot.setControlState('jump', true);   // ★T-0131 no step into a collapsing column
                                // ★T-0152: stop pushing forward the moment we stand on the step — a fixed 420ms
                                // of forward carried the bot across a 1-wide step (canopy/pillar top) and off its far edge.
                                for (let _w = 0; _w < 420; _w += 40) {
                                    await new Promise(r => setTimeout(r, 40));
                                    if (skills.climbLanded({ startY: m2.y, y: bot.entity.position.y, onGround: bot.entity.onGround })) break;
                                }
                                try { bot.clearControlStates(); } catch (e) {}
                                if (bot.entity.position.floored().y > m2.y) continue;   // rose a level → re-evaluate from higher up
                            }
                        }
                        // clear the cell ahead. A climbable step keeps its foot block (we jump ONTO it);
                        // only carve the foot-level block when we're NOT stepping up (flat / tunnel-through).
                        const _clearCells = _climbedStep ? [m2.offset(sx, 1, sz)] : [m2.offset(sx, 1, sz), m2.offset(sx, 0, sz)];
                        for (const c of _clearCells) {
                            const b = bot.blockAt(c);
                            if (b && b.boundingBox === 'block' && !/bedrock|water|lava/.test(b.name)) {
                                if (!canMarchDig(b)) { stoneBlocked = b; break; }
                                await guardedDig(b, 'MAROONED');
                            }
                        }
                        if (stoneBlocked) {
                            if (!hasPick() && await ensureEmergencyPick('MAROONED-gate')) {
                                stoneBlocked = null;
                                continue;
                            }
                            try { bot.clearControlStates(); } catch (e) {}
                            try { bot._maroonedNoPickBlockedAt = Date.now(); } catch (e) {}
                            const nearbyLog = (() => {
                                try {
                                    const names = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'];
                                    for (const n of names) {
                                        const id = bot.registry && bot.registry.blocksByName[n] ? bot.registry.blocksByName[n].id : null;
                                        if (id == null) continue;
                                        const hits = bot.findBlocks({ matching: id, maxDistance: 16, count: 1 }) || [];
                                        if (hits.length) return { name: n, pos: hits[0] };
                                    }
                                } catch (e) {}
                                return null;
                            })();
                            if (!hasPick() && nearbyLog) {
                                try {
                                    fs.appendFileSync('bots/_supervisor/progress.txt',
                                        `[${new Date().toISOString()}] [mobility] MAROONED no-pick stone gate but ${nearbyLog.name} nearby @${nearbyLog.pos.x},${nearbyLog.pos.y},${nearbyLog.pos.z} — handoff to chopWood\n`);
                                } catch (e) {}
                                try { bot._maroonedWoodHandoffUntil = Date.now() + 120000; } catch (e) {}
                                try { bot._mobility = { ...(bot._mobility || {}), state: 'FREE', since: Date.now() }; } catch (e) {}
                                this.lastState = 'FREE';
                                this.regAnchor = bot.entity.position.clone();
                                this.regAt = Date.now();
                                this.maroonedAt = 0;
                                bot._marchDir = null;
                                bot._marchFails = 0;
                                break;
                            }
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [mobility] MAROONED no-pick stone gate: ${stoneBlocked.name} @${stoneBlocked.position.x},${stoneBlocked.position.y},${stoneBlocked.position.z}\n`);
                            } catch (e) {}
                            bot._marchDir = [-sz, sx];
                            bot._marchFails = 0;
                            await new Promise(r => setTimeout(r, 1200));
                            break;
                        }
                        // bridge: require a confirmed safe landing before walking. The old
                        // code checked for floor within 3, attempted a bridge if absent, but
                        // walked even when placement failed; on cliff-top MAROONED marches
                        // that became a fatal fall path.
                        const safeLandingAhead = () => {
                            for (let dd = 1; dd <= 2; dd++) {
                                const fb = bot.blockAt(m2.offset(sx, -dd, sz));
                                if (fb && /water|lava/.test(fb.name || '')) return false;
                                if (fb && fb.boundingBox === 'block') return true;
                            }
                            return false;
                        };
                        let floorOK = safeLandingAhead();
                        if (!floorOK) {
                            // MAROONED 架桥禁止木板；石土优先，原木仅作末位脱困料。
                            const fill = bot.inventory.items().find(it => FILLR.test(it.name) && !/_log$|_wood$/.test(it.name))
                                || bot.inventory.items().find(it => FILLR.test(it.name));
                            const bp = bot.entity.position;
                            let placedBridge = false;
                            if (fill && Math.hypot(bp.x - (m2.x + sx + 0.5), bp.z - (m2.z + sz + 0.5)) >= 0.85) {
                                let ref = bot.blockAt(m2.offset(sx, -1, sz)), face = Vec3 ? new Vec3(0, 1, 0) : null;
                                if (!(ref && ref.boundingBox === 'block')) { ref = bot.blockAt(m2.offset(0, -1, 0)); face = Vec3 ? new Vec3(sx, 0, sz) : null; }
                                if (ref && ref.boundingBox === 'block' && face) {
                                    try { await bot.equip(fill, 'hand'); } catch (e) {}
                                    try { await bot.placeBlock(ref, face); placedBridge = true; } catch (e) {}
                                }
                            }
                            await new Promise(r => setTimeout(r, 120));
                            floorOK = placedBridge && safeLandingAhead();
                        }
                        if (!floorOK) {
                            try {
                                fs.appendFileSync('bots/_supervisor/progress.txt',
                                    `[${new Date().toISOString()}] [mobility] MAROONED ledge veto dir=${sx},${sz} at ${m2.x},${m2.y},${m2.z} — rotate, no blind step\n`);
                            } catch (e) {}
                            bot._marchDir = [-sz, sx];
                            bot._marchFails = 0;
                            break;
                        }
                        try { await bot.lookAt(m2.offset(sx + 0.5, 1.6, sz + 0.5), true); } catch (e) {}
                        if (!gravityHeld()) bot.setControlState('forward', true);   // ★T-0131 no step into a collapsing column
                        await new Promise(r => setTimeout(r, 260));
                        try { bot.clearControlStates(); } catch (e) {}
                    }
                    // heading review: rotate 90° only after 2 consecutive dead bursts
                    const burstMoved = bot.entity.position.distanceTo(_mStart);
                    const originMoved = bot.entity.position.distanceTo(_origin);
                    const releaseDist = _foodTight ? 10 : 22;
                    if (originMoved >= releaseDist) {
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] MAROONED release: moved ${originMoved.toFixed(1)}b from march origin food=${bot.food} maxSeg=${_maxSeg} — re-anchor FREE\n`);
                        } catch (e) {}
                        this.lastState = 'FREE';
                        this.stateSince = Date.now();
                        this.regAnchor = bot.entity.position.clone();
                        this.regAt = Date.now();
                        this.maroonedAt = 0;
                        bot._marchDir = null;
                        bot._marchFails = 0;
                        bot._maroonedMarchOrigin = null;
                        try { bot._mobility = { ...(bot._mobility || {}), state: 'FREE', since: this.stateSince }; } catch (e) {}
                        return;
                    }
                    if (burstMoved < 2) {
                        bot._marchFails = (bot._marchFails || 0) + 1;
                        if (bot._marchFails >= 2) { bot._marchDir = [-sz, sx]; bot._marchFails = 0; }   // rotate 90°
                    } else bot._marchFails = 0;
                });
            } else if (st === 'POCKET' && now - this.stateSince > 30000) {
                // stuck in a roofless pit >60s: dig a step-out toward the anchor side
                execute(this, agent, async () => {
                    const noEdible = !bot.inventory.items().some(i => FAMINE_FOOD_RE.test(i.name || ''));
                    const isNight = (() => { try { const t = bot.time && bot.time.timeOfDay; return t >= 13000 && t <= 23000; } catch (e) { return false; } })();
                    const actionableHostileNear = (() => {
                        try {
                            const me = bot.entity.position;
                            const hostile = /zombie|skeleton|creeper|spider|witch|drowned|husk|stray|pillager|cave_spider/i;
                            return Object.values(bot.entities || {}).some(e => {
                                if (!(e && e.position && e.name && hostile.test(e.name))) return false;
                                const d = e.position.distanceTo(me);
                                const dy = Math.abs(e.position.y - me.y);
                                return d <= 12 && dy <= 4;
                            });
                        } catch (e) {
                            return false;
                        }
                    })();
                    // ★T-0101/T-0083: 饥饿觅食 skill 在跑且无 LETHAL 急症时,不 hold pocket——
                    //   让 mobility step-out + 觅食移动通过(否则封箱 POCKET 把觅食又卡死,FROZEN-ALIVE 复发)。
                    if (!isNight && bot.food <= 6 && noEdible && !actionableHostileNear && !famineForageActive(bot)) {
                        try { bot.clearControlStates(); } catch (e) {}
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] POCKET low-food daylight gate food=${bot.food} hp=${Math.round(bot.health || 0)} — hold pocket, no step-out dig without food signal\n`);
                        } catch (e) {}
                        this.stateSince = Date.now();
                        try { bot._mobility = { ...(bot._mobility || {}), state: 'POCKET', since: this.stateSince }; } catch (e) {}
                        return;
                    }
                    if (isNight && bot.food <= 6 && noEdible) {
                        try { bot.clearControlStates(); } catch (e) {}
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] POCKET famine-night gate food=${bot.food} hp=${Math.round(bot.health || 0)} — hold bunker, no step-out dig\n`);
                        } catch (e) {}
                        this.stateSince = Date.now();
                        try { bot._mobility = { ...(bot._mobility || {}), state: 'POCKET', since: this.stateSince }; } catch (e) {}
                        return;
                    }
                    say(agent, 'Pocketed — carving a step out.');
                    // C305-A (T-0036): the old carve scanned ONLY head-level (dy+1) neighbors to
                    // dig. Live failure: bot dug itself into a 1-deep FOOT-slot (neighbor foot=dy0
                    // stone walls, neighbor head=dy1 ALL air after she cleared them) — head-only
                    // scan found nothing solid to dig → loop no-op → "carving a step out" spun
                    // ~4min/2.15s with zero motion until pathfinder/mining happened to dislodge her.
                    // She just needed to JUMP onto the adjacent step (foot solid + head air = a
                    // climbable 1-block step that regains surface level). Now: A) climb-out first
                    // (jump-forward onto a clear step, no digging, instant), B) dig a step-out
                    // (foot OR head wall, not head-only) only when no ready climb exists.
                    const m2 = bot.entity.position.floored();
                    const enclosedTrapped = !!(bot._mobility && bot._mobility.enclosed);
                    // Skip no-pick stone ONLY when NOT enclosed (bare-hand stone is slow/no-drop, not
                    // worth it for a normal step-out). When ENCLOSED (sealed in a cavity) the bot MUST
                    // dig out even bare-handed (ensurePickForStone permits enclosed no-pick stone).
                    let _pActed = false;
                    // (A climb / B dig choice lives in mobility_geom.planPocketEscape — pinned by test/pocket_escape.test.mjs)
                    const _plan = planPocketEscape((q) => bot.blockAt(q), m2, { hasPick: hasPick(), enclosed: enclosedTrapped, stonyRe: STONY_MOBILITY });
                    for (const gw of _plan.gated) {
                        try { bot._pocketNoPickBlockedAt = Date.now(); } catch (e) {}
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] POCKET no-pick stone gate: ${gw.name} @${gw.position.x},${gw.position.y},${gw.position.z}\n`);
                        } catch (e) {}
                    }
                    if (_plan.action && _plan.action.kind === 'climb') {
                        const { dx, dz, onto } = _plan.action;
                        try {
                            await bot.lookAt(m2.offset(dx, 1, dz).offset(0.5, 0.4, 0.5), true);
                            bot.setControlState('forward', true);
                            bot.setControlState('jump', true);
                            await new Promise(r => setTimeout(r, 500));
                        } finally { try { bot.clearControlStates(); } catch (e) {} }
                        try {
                            fs.appendFileSync('bots/_supervisor/progress.txt',
                                `[${new Date().toISOString()}] [mobility] POCKET step-up climb dir=${dx},${dz} onto ${onto} y=${Math.floor(bot.entity.position.y)}\n`);
                        } catch (e) {}
                        _pActed = true;
                    } else if (_plan.action && _plan.action.kind === 'dig') {
                        const { dx, dz, wall, other } = _plan.action;
                        await guardedDig(wall, 'POCKET');
                        // clear the OTHER cell of the 2-tall passage so she can actually walk in
                        if (other) { try { await guardedDig(other, 'POCKET'); } catch (e) {} }
                        try {
                            await bot.lookAt(m2.offset(dx, 1, dz).offset(0.5, 0, 0.5), true);
                            if (!gravityHeld()) bot.setControlState('forward', true);   // ★T-0131 no step into a collapsing column
                            await new Promise(r => setTimeout(r, 350));
                        } finally { try { bot.clearControlStates(); } catch (e) {} }
                        _pActed = true;
                    }
                });
            }
        }
    },
    {
        name: 'mine_motion_audit',
        description: 'Telemetry: wraps dig/placeBlock with structured operation logs for cave movement debugging.',
        interrupts: [],
        on: true,
        active: false,
        always: true,
        update: async function (agent) {
            const bot = agent.bot;
            const AUDIT_VERSION = 3;
            if (!bot || (bot._mineMotionAuditPatched && (bot._mineMotionAuditVersion || 1) >= AUDIT_VERSION)) return;
            bot._mineMotionAuditPatched = true;
            bot._mineMotionAuditVersion = AUDIT_VERSION;
            bot._mineMotionSeq = bot._mineMotionSeq || 0;
            const file = 'bots/_supervisor/mine_motion.jsonl';
            const posObj = (p) => p ? ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }) : null;
            const exactPos = () => {
                const p = bot.entity && bot.entity.position;
                return p ? { x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), z: Number(p.z.toFixed(3)) } : null;
            };
            const blockObj = (b) => b ? ({
                name: b.name,
                position: posObj(b.position),
                boundingBox: b.boundingBox,
            }) : null;
            const blockAt = (p) => {
                try { return blockObj(bot.blockAt(p)); } catch (e) { return null; }
            };
            const envSnap = () => {
                const m = bot.entity && bot.entity.position && bot.entity.position.floored();
                if (!m) return [];
                const cells = [];
                for (const dy of [-1, 0, 1, 2]) {
                    for (const dz of [-1, 0, 1]) {
                        for (const dx of [-1, 0, 1]) {
                            const b = bot.blockAt(m.offset(dx, dy, dz));
                            cells.push({ d: [dx, dy, dz], n: b ? b.name : 'unknown', bb: b ? b.boundingBox : '?' });
                        }
                    }
                }
                return cells;
            };
            const supportObj = () => {
                try {
                    const m = bot.entity && bot.entity.position && bot.entity.position.floored();
                    if (!m) return { stable: false, block: null };
                    const b = bot.blockAt(m.offset(0, -1, 0));
                    const bad = b && /water|lava|fire|cactus|magma/.test(b.name || '');
                    return { stable: !!(b && b.boundingBox === 'block' && !bad), block: blockObj(b) };
                } catch (e) {
                    return { stable: false, block: null, error: e.message };
                }
            };
            const write = (event, data = {}) => {
                try {
                    appendTelemetry('mine_motion.jsonl', {
                        ts: new Date().toISOString(),
                        event,
                        seq: data.seq,
                        pos: exactPos(),
                        foot: blockAt(bot.entity.position),
                        head: blockAt(bot.entity.position.offset(0, 1, 0)),
                        above: blockAt(bot.entity.position.offset(0, 2, 0)),
                        held: bot.heldItem ? bot.heldItem.name : 'empty',
                        hp: Math.round(bot.health || 0),
                        food: bot.food,
                        skill: bot._currentSkill || null,
                        mob: bot._mobility ? bot._mobility.state : null,
                        data,
                    });
                } catch (e) {}
            };
            const stony = /stone|deepslate|andesite|diorite|granite|tuff|_ore$|obsidian|cobble/;
            const heldIsPick = () => !!(bot.heldItem && /_pickaxe$/.test(bot.heldItem.name));
            const pickItem = () => bot.inventory.items().find(it => /_pickaxe$/.test(it.name));
            const delay = (ms) => new Promise(r => setTimeout(r, ms));
            const isStonyBlock = (block) => !!(block && stony.test(block.name || ''));
            const itemName = (item) => typeof item === 'string' ? item : (item && item.name);
            // ★2026-07-06 用户令: 挖泥土/软土类必须空手 (省镐/剑/斧耐久 — 这些工具挖土同样掉 1 耐久
            // 却零收益), 挖完防抖切回原道具。植入 bot.dig 主钩子 = 每条 dig 路径生效 (collectblock/
            // guardedDig/direct-chop/寻路开路)。防抖: 连续挖泥保持空手 (equipForBlock 对泥土不会重装
            // 工具), 停挖 600ms 才切回 — 否则每块 卸→装 会复现"换手抖动"(review-2026-07-06 #6)。
            const DIRT_RE = /^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|mud|farmland|dirt_path)$/;
            const RESTORE_TOOL_RE = /_pickaxe$|_axe$|_sword$|_shovel$|_hoe$/;
            const scheduleDirtRestore = () => {
                if (bot._dirtRestoreTimer) { clearTimeout(bot._dirtRestoreTimer); bot._dirtRestoreTimer = null; }
                bot._dirtRestoreTimer = setTimeout(async () => {
                    bot._dirtRestoreTimer = null;
                    const want = bot._dirtRestore; bot._dirtRestore = null;
                    if (!want) return;
                    try {
                        // 只在仍空手时切回 — 若 bot 已为下个任务(如挖石)装好工具, 别覆盖它(防抖)
                        if (bot.heldItem) return;
                        const it = bot.inventory.items().find(i => i.type === want.type)
                            || bot.inventory.items().find(i => i.name === want.name);
                        if (it) await bot.equip(it, 'hand');
                    } catch (e) {}
                }, 600);
            };
            const isWaterBlock = (block) => !!(block && /^(flowing_)?water$/.test(block.name || ''));
            const inWaterNow = () => isWaterBlock(bot.blockAt(bot.entity.position))
                || isWaterBlock(bot.blockAt(bot.entity.position.offset(0, 1, 0)));
            const activeStonyDig = () => {
                const d = bot._mineMotionActiveDig;
                if (!d || !d.stony) return null;
                if (Date.now() - d.startedAt > 15000) { bot._mineMotionActiveDig = null; return null; }
                return d;
            };
            const waitForStonyDig = async (event, seq, data = {}) => {
                let d = activeStonyDig();
                if (!d) return true;
                write(event + '.deferred', { seq, activeDig: d, ...data });
                const until = Date.now() + 9000;
                while ((d = activeStonyDig()) && Date.now() < until) await delay(50);
                if (!activeStonyDig()) return true;
                write(event + '.blocked', { seq, activeDig: activeStonyDig(), ...data });
                return false;
            };
            const ensurePickForDig = async (block, seq) => {
                if (!block || !stony.test(block.name || '')) return true;
                // ★MASTER dig gate (wraps bot.dig — ALL digging passes here). No-pick stone is
                // normally refused unless a planned breach window is open. EXCEPTION: when sealed
                // inside an enclosed cavity (bot._mobility.enclosed), allow bare-hand stone — the
                // bot MUST be able to dig out of its own cobble bunker even pickless, or it rots
                // sealed forever (observed 1.5h). This is the lowest gate; without it the higher
                // breakBlockAt/surfaceUp/POCKET-reflex fixes are all still blocked here.
                if (!pickItem()) return (Date.now() < (bot._plannedNoPickStoneUntil || 0)) || !!(bot._mobility && bot._mobility.enclosed);
                if (heldIsPick()) return true;
                try { await bot.equip(pickItem(), 'hand'); } catch (e) {}
                await new Promise(r => setTimeout(r, 80));
                if (heldIsPick()) return true;
                try { await bot.tool.equipForBlock(block); } catch (e) {}
                await new Promise(r => setTimeout(r, 80));
                if (heldIsPick()) return true;
                // ★石棺豁免 (同 mobility ensurePickForStone 的缝隙, 2026-07-03 实锤): 库存里
                // 有一把装备不上的镐(幽灵条目/equip 风暴)时, 上面的 !pickItem() 豁免走不到,
                // equip 又永远失败 → 真困的 bot 连徒手挖都被这里一刀切死. 真困(ENTOMBED/
                // SEALED 或 enclosed 且零出口)放行杂物/徒手挖非黑曜石/基岩的石头.
                const mbG = bot._mobility || {};
                const trappedG = /ENTOMBED|SEALED/.test(mbG.state || '')
                    || (!!mbG.enclosed && (!mbG.exits || mbG.exits.length === 0));
                if (trappedG && !/obsidian|bedrock/.test(block.name || '')) {
                    write('dig.barehand_exemption', { seq, target: blockObj(block), mobility: mbG.state || '', enclosed: !!mbG.enclosed, held: bot.heldItem ? bot.heldItem.name : 'empty' });
                    return true;
                }
                write('dig.blocked', { seq, target: blockObj(block), reason: 'stony-without-held-pick' });
                return false;
            };
            const originalDig = bot.dig.bind(bot);
            bot.dig = async (block, ...args) => {
                const seq = ++bot._mineMotionSeq;
                const startedAt = Date.now();
                try { noteSkillDig(bot, agent && agent.actions && agent.actions.currentActionLabel, startedAt); } catch (e) {}
                const support = supportObj();
                write('dig.begin', { seq, target: blockObj(block), args, support, env: envSnap() });
                if (!support.stable) {
                    write('dig.unsupported_before', { seq, target: blockObj(block), args, support, env: envSnap() });
                }
                // ★C360-XR (2026-07-09 用户: "还是会经常穿墙挖矿"): 物理层反 x-ray 总闸。上层闸
                // (C304/C305/C337) 只覆盖各自技能路径, 而 LLM newAction 代码/寻路器/杂散调用点
                // 拿着臂展内的矿照样隔墙抠 — 服务器不查视线, 只有这里能一网打尽。只管【矿】:
                // >2.2 格且 canSeeBlock=false = 隔墙抠矿 → throw (调用方按挖矿失败换目标)。
                // ≤2.2 豁免 (贴脸/刚凿开的面, canSeeBlock 抽风保护, 与 chopWood C339 同约定);
                // 非矿一律放行 (脱困/幽灵格/凿柱/开路全不受影响)。
                if (block && block.position && /_ore$|ancient_debris/.test(block.name || '')) {
                    const _xd = bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5));
                    if (_xd > 2.2) {
                        const _xsee = (() => { try { return bot.canSeeBlock(block); } catch (e) { return true; } })();
                        if (!_xsee) {
                            appendTelemetry('mine_dbg.log', `[${new Date().toISOString()}] ★XRAY-BLOCK dig ${block.name}@${block.position.x},${block.position.y},${block.position.z} d=${_xd.toFixed(1)} occluded — refused\n`, { json: false });
                            const err = new Error(`xray dig blocked: ${block.name} occluded at ${_xd.toFixed(1)}b`);
                            write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: err.message, env: envSnap() });
                            throw err;
                        }
                    }
                }
                // ★T-0174 RESCUE SLOT LOCK: while a rescue dig (ENTOMBED/SEALED escape, drowning) holds the dig slot,
                //   refuse any OTHER dig — the task the rescue just preempted would otherwise restart its dig next tick.
                try {
                    if (taskDigBlockedByRescue({ preemptUntil: bot._rescuePreemptUntil, rescueToken: bot._rescueDigToken })) {
                        const err = new Error(`rescue dig holds the slot (${bot._bodyDigLockOwner}) — task dig refused`);
                        write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: err.message, env: envSnap() });
                        throw err;
                    }
                } catch (e) { if (/rescue dig holds the slot/.test(e && e.message || '')) throw e; }
                // ★T-0172③ OVERHEAD-GRAVITY 总闸 (重力族第 4 次换入口出事后的收口: death #3 SEALED / #7 mineDown /
                //   #9 surfaceUp+窒息自救; 普查 11 处挖头顶/挖了往上爬的调用点无重力检查)。挖 bot 身体所占列脚上方
                //   2..4 格、且其本身或上方 3 格有重力块 = 整列塌进身上 → 拒挖 (throw, 调用方按挖掘失败换路/横挪)。
                //   头格(脚+1)不拦 (已在窒息, 不挡自救)。
                if (block && block.position) {
                    let _ogrCell = null;   // ★T-0268b: the real gravity cell (the dug block itself may be tuff/stone)
                    try { _ogrCell = skills.overheadGravityCell((p) => bot.blockAt(p), bot.entity.position, block.position); } catch (e) {}
                    const _ogr = !!_ogrCell;
                    if (_ogr && !skills.suffocationRescueActive(bot)) {   // ★T-0268 suffocation dig-out exempt
                        const _ogrWhy = `overhead gravity column: ${_ogrCell ? `${_ogrCell.name}@${_ogrCell.x},${_ogrCell.y},${_ogrCell.z} in the column above ` : ''}${block.name}@${block.position.x},${block.position.y},${block.position.z} (feet y=${Math.floor(bot.entity.position.y)})`;
                        if (Date.now() - (bot._ogrLogAt || 0) > 5000) {
                            bot._ogrLogAt = Date.now();
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [dig-gate] ★refused dig — ${_ogrWhy} skill=${bot._currentSkill || '-'} (T-0172)\n`); } catch (e) {}
                        }
                        const err = new Error(`${_ogrWhy} — sidestep first`);
                        write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: err.message, env: envSnap() });
                        throw err;
                    }
                }
                // ★2026-07-14 PICK-TIER ORE GATE (用户: "偶发性用石镐挖钻石"): 破坏矿石(_ore/ancient_debris)时,
                //   手上的镐必须能【真正采下】它 —— 石镐挖钻矿/金矿/红石矿会把方块敲碎且零掉落 = 纯浪费。这是
                //   bot.dig 总闸的 BACKSTOP: 技能层(skills.js breakBlockAt 干净 return false / safeDig 返回
                //   'wrong-tool' / mineDown 矿环显式 continue)已把挖矿路径就地拦下, 这里只兜住【不走技能层清洁闸】
                //   的路径 —— 寻路器 canDig 顺手拆矿、LLM newAction 直调 bot.dig、以及各生存/脱困反射(fleeMove/
                //   edge_unstick/step-edge/entombed guardedDig 等直调 bot.dig 的点)。用 block.canHarvest(镐id) 做
                //   权威判据(免 nether_gold_ore 之类名字正则误伤)。手上镐采不下 → 先尝试换库存里够品级的镐(治
                //   "拥有铁镐却握着石镐挖钻"); 换不出(真没铁镐+)→ throw 拒挖(调用方按挖矿失败换目标/绕路, 矿留到
                //   拿到好镐再采)。★真困豁免: ENTOMBED/SEALED/enclosed-无出口/planned-breach 时脱困优先(与
                //   ensurePickForDig 徒手脱困同款判据), 放行破矿保命 —— 绝不因护矿把 bot 封死(anti-石棺)。
                if (block && block.position && /_ore$|ancient_debris/.test(block.name || '')
                    && bot.game && bot.game.gameMode !== 'creative') {
                    const _canH = (id) => { try { return !!block.canHarvest(id); } catch (e) { return true; } };
                    if (!_canH(bot.heldItem ? bot.heldItem.type : null)) {
                        // 手上镐采不下 → 换库存里能采下的镐(够品级里剩余耐久最低的先用, 护高级镐)
                        try {
                            const _rem = (it) => { const m = it.maxDurability || 0, u = (typeof it.durabilityUsed === 'number') ? it.durabilityUsed : 0; return m > 0 ? (m - u) : Infinity; };
                            const _cap = bot.inventory.items()
                                .filter(it => /_pickaxe$/.test(it.name || '') && _canH(it.type))
                                .sort((a, b) => _rem(a) - _rem(b))[0];
                            if (_cap) { await originalEquip(_cap, 'hand'); await new Promise(r => setTimeout(r, 60)); }
                        } catch (e) {}
                        if (!_canH(bot.heldItem ? bot.heldItem.type : null)) {
                            // 全仓库无镐能采 → 除非真困, 否则拒挖(保矿不浪费)
                            const _mbO = bot._mobility || {};
                            const _trapO = /ENTOMBED|SEALED/.test(_mbO.state || '')
                                || (!!_mbO.enclosed && (!_mbO.exits || _mbO.exits.length === 0))
                                || (Date.now() < (bot._plannedNoPickStoneUntil || 0));
                            if (!_trapO) {
                                appendTelemetry('mine_dbg.log', `[${new Date().toISOString()}] ★PICKTIER-BLOCK dig ${block.name}@${block.position.x},${block.position.y},${block.position.z} held=${bot.heldItem ? bot.heldItem.name : 'empty'} — 无够品级镐可采, 拒挖(保矿不浪费)\n`, { json: false });
                                const err = new Error(`pick-tier dig blocked: ${block.name} not harvestable by any owned pickaxe`);
                                write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: err.message, env: envSnap() });
                                throw err;
                            }
                            write('dig.oretier_exemption', { seq, target: blockObj(block), mobility: _mbO.state || '', enclosed: !!_mbO.enclosed });
                        }
                    }
                }
                if (!(await ensurePickForDig(block, seq))) {
                    const err = new Error(`stone dig blocked without held pick: ${block ? block.name : 'unknown'}`);
                    write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: err.message, env: envSnap() });
                    throw err;
                }
                // ★泥土空手闸: 还在挖泥则取消待切回(保持空手); 首次手持工具则暂存并卸到空手。
                //   连续挖泥时 equipForBlock 对泥土不会重装工具, 故只有首块会真正 unequip, 之后保持空手。
                try {
                    if (DIRT_RE.test((block && block.name) || '')) {
                        if (bot._dirtRestoreTimer) { clearTimeout(bot._dirtRestoreTimer); bot._dirtRestoreTimer = null; }
                        if (bot.heldItem && RESTORE_TOOL_RE.test(bot.heldItem.name)) {
                            if (!bot._dirtRestore) bot._dirtRestore = { type: bot.heldItem.type, name: bot.heldItem.name };
                            write('dig.dirt_barehand', { seq, target: blockObj(block), stash: bot._dirtRestore.name });
                            await bot.unequip('hand');
                        }
                    }
                } catch (e) {}
                bot._mineMotionActiveDig = { seq, stony: isStonyBlock(block), target: blockObj(block), startedAt };
                try {
                    const result = await originalDig(block, ...args);
                    write('dig.end', { seq, ok: true, ms: Date.now() - startedAt, target: blockObj(block), env: envSnap() });
                    return result;
                } catch (e) {
                    write('dig.end', { seq, ok: false, ms: Date.now() - startedAt, target: blockObj(block), error: e.message, env: envSnap() });
                    throw e;
                } finally {
                    if (bot._mineMotionActiveDig && bot._mineMotionActiveDig.seq === seq) bot._mineMotionActiveDig = null;
                    // ★挖完防抖切回原道具: 若挖过泥土卸了工具, 停挖 600ms 后(仍空手时)切回
                    if (bot._dirtRestore) scheduleDirtRestore();
                }
            };
            const originalEquip = bot.equip.bind(bot);
            bot.equip = async (item, destination, ...args) => {
                try { if (skills.closeStrayContainerWindow(bot)) write('equip.closed_stray_window', { item: itemName(item) }); } catch (e) {}   // ★T-0179
                const name = itemName(item);
                const hand = !destination || destination === 'hand';
                if (hand && name && !/_pickaxe$/.test(name) && activeStonyDig()) {
                    const seq = ++bot._mineMotionSeq;
                    if (!(await waitForStonyDig('equip', seq, { item: name, destination }))) {
                        throw new Error(`equip ${name} blocked during stony dig`);
                    }
                }
                return await originalEquip(item, destination, ...args);
            };
            // ★T-0269 窗口总闸 (最外层): equip/unequip/toss/tossStack 遇容器窗口开着先等它关, 超时关掉再操作 — 不在容器窗口上按玩家编号点格
            try { skills.installWindowGate(bot); } catch (e) {}
            // ★T-0272 饥饿禁疾跑总闸: food≤10 且无可动敌对 → 只走不跑 (疾跑 0.1 消耗/格, 侦察找食物把自己跑饿死)
            try { skills.installHungerSprintGate(bot); } catch (e) {}
            const originalPlaceBlock = bot.placeBlock.bind(bot);
            bot.placeBlock = async (referenceBlock, faceVector, ...args) => {
                const seq = ++bot._mineMotionSeq;
                const startedAt = Date.now();
                const placeAt = referenceBlock && referenceBlock.position && faceVector
                    ? referenceBlock.position.offset(faceVector.x, faceVector.y, faceVector.z)
                    : null;
                write('place.begin', {
                    seq,
                    reference: blockObj(referenceBlock),
                    face: faceVector ? { x: faceVector.x, y: faceVector.y, z: faceVector.z } : null,
                    placeAt: posObj(placeAt),
                    args,
                    env: envSnap(),
                });
                if (inWaterNow()) {
                    const err = new Error('place blocked while swimming');
                    write('place.blocked', {
                        seq,
                        reason: 'in-water',
                        placeAt: posObj(placeAt),
                        placeBlock: blockObj(placeAt ? bot.blockAt(placeAt) : null),
                        env: envSnap(),
                    });
                    write('place.end', { seq, ok: false, ms: Date.now() - startedAt, placeAt: posObj(placeAt), error: err.message, env: envSnap() });
                    throw err;
                }
                if (!(await waitForStonyDig('place', seq, { placeAt: posObj(placeAt) }))) {
                    const err = new Error('place blocked during stony dig');
                    write('place.end', { seq, ok: false, ms: Date.now() - startedAt, placeAt: posObj(placeAt), error: err.message, env: envSnap() });
                    throw err;
                }
                try {
                    const result = await originalPlaceBlock(referenceBlock, faceVector, ...args);
                    write('place.end', { seq, ok: true, ms: Date.now() - startedAt, placeAt: posObj(placeAt), env: envSnap() });
                    return result;
                } catch (e) {
                    write('place.end', { seq, ok: false, ms: Date.now() - startedAt, placeAt: posObj(placeAt), error: e.message, env: envSnap() });
                    throw e;
                }
            };
            write('audit.installed', {});
        }
    },
    {
        name: 'act_trace',
        description: 'Telemetry: 1Hz dump of control states + current action — the missing "what keys is it pressing" feed.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer
        lastW: 0, sz: 0,
        update: async function (agent) {
            // ★监控系统自身的盲区修复 (用户: "你的监控与纠错系统也存在系统问题"——
            // bot 原地蹦跶 8 小时,我用死后黑匣子猜了 4 个机理全错,因为根本看不见
            // "它正在按什么键、哪个 action 在按"。这是行为心电图: 1Hz 落盘控制状态/
            // 当前动作/寻路状态/挖掘目标,任何"反复做 X"的怪行为直接读出主使者。)
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.lastW < 1000) return;
            this.lastW = now;
            try {
                const cs = bot.controlState || {};
                const p = bot.entity.position;
                const line = JSON.stringify({
                    t: new Date().toISOString().slice(11, 19),
                    pos: [+p.x.toFixed(1), +p.y.toFixed(1), +p.z.toFixed(1)],
                    g: bot.entity.onGround ? 1 : 0,
                    ctrl: ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'].filter(k => cs[k]).join(',') || '-',
                    act: (agent.actions && agent.actions.currentActionLabel) || '-',
                    path: (bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()) ? 1 : 0,
                    dig: (bot.targetDigBlock && bot.targetDigBlock.name) || '-',
                }) + '\n';
                appendTelemetry('act_trace.jsonl', line, { json: false });
            } catch (e) {}
        }
    },
    {
        name: 'motion_quality',
        description: 'Telemetry: movement+action QUALITY — air-swing rate, edge-stall ms, cross-efficiency. Lets us verify locomotion fixes with numbers, not eyeballs.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer
        installed: false,
        lastW: 0, sz: 0,
        swings: [], hits: [],
        lastPos: null, stallStart: 0, edgeStallMs: 0,
        winStart: 0, _disp: 0, _elapsed: 0,
        update: async function (agent) {
            // ★走位质量心电图 (用户第三视角实拍: bot 卡台阶边、对空挥、跨地形难). act_trace
            // 记"按了什么键"但看不出"挥了却没打中(空挥)"或"想走却没位移(卡边)"。这里一次性
            // 包裹 bot.attack 计挥击、监听 entityHurt 计命中,5s 汇总: 空挥率 / 台阶卡死 ms /
            // 平均移动速度(跨地形效率)。修完 locomotion 用数字验证,而非肉眼"感觉好点了"。
            const bot = agent.bot;
            const now = Date.now();
            if (!this.installed && bot && bot.entity) {
                this.installed = true;
                try {
                    const self = this;
                    const origAttack = bot.attack.bind(bot);
                    bot.attack = function (entity, ...rest) {
                        try { self.swings.push({ t: Date.now(), id: entity && entity.id }); } catch (e) {}
                        return origAttack(entity, ...rest);
                    };
                    bot.on('entityHurt', (e) => {
                        try { if (e && e !== bot.entity) self.hits.push({ t: Date.now(), id: e.id }); } catch (er) {}
                    });
                } catch (e) {}
                this.winStart = now;
            }
            if (now - this.lastW < 1000) return;
            this.lastW = now;
            try {
                const cs = bot.controlState || {};
                const p = bot.entity.position;
                const moving = (bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()) || !!cs.forward;
                // ★edgeStall must measure ONLY a real travel WEDGE (trying to walk, zero horizontal
                // progress, NOT digging). The raw "horizontal d<0.1 while moving" conflated 3 things:
                // (a) real step-wedge [the bug], (b) vertical mining (digDown — x/z static by design),
                // (c) destructive-path dig-through (pathfinder mines the block in its way). (b)+(c)
                // are PROGRESS, not stalls — excluding targetDigBlock leaves only (a), the metric we
                // verify edge_unstick against. (Mirrors edge_unstick's own targetDigBlock gate.)
                if (this.lastPos) {
                    const d = Math.hypot(p.x - this.lastPos.x, p.z - this.lastPos.z);
                    if (moving && d < 0.1 && !bot.targetDigBlock) { if (!this.stallStart) this.stallStart = now; this.edgeStallMs = now - this.stallStart; }
                    else { this.stallStart = 0; this.edgeStallMs = 0; }
                    this._disp += d; this._elapsed += 1;
                }
                this.lastPos = { x: p.x, z: p.z };

                if (now - this.winStart >= 5000) {
                    const since = this.winStart;
                    const swings = this.swings.filter(s => s.t >= since);
                    let air = 0;
                    for (const s of swings) {
                        const hit = this.hits.some(h => h.id === s.id && h.t >= s.t - 50 && h.t <= s.t + 700);
                        if (!hit) air++;
                    }
                    const crossEff = this._elapsed ? +(this._disp / this._elapsed).toFixed(2) : 0; // avg blocks/sec
                    const line = JSON.stringify({
                        t: new Date().toISOString().slice(11, 19),
                        swings: swings.length,
                        airSwings: air,
                        airRate: swings.length ? +(air / swings.length).toFixed(2) : 0,
                        edgeStallMs: this.edgeStallMs,
                        crossEff,
                        path: moving ? 1 : 0,
                        act: (agent.actions && agent.actions.currentActionLabel) || '-',
                        mob: (bot._mobility && bot._mobility.state) || '-',
                    }) + '\n';
                    this.swings = this.swings.filter(s => s.t >= now - 10000);
                    this.hits = this.hits.filter(h => h.t >= now - 10000);
                    this._disp = 0; this._elapsed = 0; this.winStart = now;
                    appendTelemetry('motion_quality.jsonl', line, { json: false });
                }
            } catch (e) {}
        }
    },
    {
        name: 'edge_unstick',
        description: 'Recovery reflex for the step-stall the user reported for a week: when the pathfinder WANTS to travel but the body is wedged against a 1-2 block step (zero horizontal progress), jump to mount it like a human; if still wedged, drop the path so the caller replans. Closes the loop motion_quality only measured.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // continuous low-level reflex — sets control states, never takes over execution
        lastTick: 0, lastPos: null, wedgeStart: 0, jumpUntil: 0, lastReset: 0, resetStreak: 0, lastJumpLogAt: 0, jumpCount: 0,
        update: async function (agent) {
            // ★用户第三视角实拍+怒斥(观察一周,喊修4-5次未果): bot 上 1 格台阶"有时卡住",2 格更久。
            // 取证(motion_quality.jsonl): edgeStallMs>1000 历史 1609 次,最严重 path=1 crossEff=0 楔死
            // 20822ms / 18389ms(含 self_preservation 中)。机理: prismarine-physics stepHeight=0.6,
            // bot 走路登不上整 1 格,必须靠 pathfinder 主动 jump;角落/斜approach/raw控制时 jump 没排上
            // 或错时 → 顶着台阶 d≈0 楔死。motion_quality 只测不动(纯observer,注释自陈"修完用数字验证")
            // → 缺的就是这个恢复反射。人类做法=遇台阶就跳;跳不出(墙/角)就换路。stepHeight 不动(真人
            // 不能不跳滑上整格=作弊感),只补"跳"这个人类动作。
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.lastTick < 250) return;   // ~4Hz: 够快反应,够轻
            this.lastTick = now;
            const releaseJump = () => { if (this.jumpUntil) { this.jumpUntil = 0; try { bot.setControlState('jump', false); } catch (e) {} } };
            try {
                if (!bot || !bot.entity || !bot.entity.position) return;
                // ★2026-07-07 卡死修 Fix A ([[branchmine-stepwedge-returntrue-2026-07-07]]): branchMine 自持身体
                // 平挖时让位。branchMine 有自己的 stepEdgeAssist + 恒-y 平挖(挖穿抬升石头, 不抬 y)前进; 本反射
                // 在旁边乱跳/破天花板 + 用裸 bot.dig 抢 targetDigBlock → branchMine 前向挖 acquire 撞 'busy' 中止,
                // 石头永不挖掉, 且注入 0.3b 摇摆重置双方 stale 计数 = 永动机 (session#12 钉死 623,52,-166 30min)。
                // 仅对 /^branchMine/ 的 body move-lock 生效期完全 stand down(清跳+清 wedge 态), 让 branchMine 独占
                // 平挖; 平挖恒 y 无新台阶可追 → 不会引入"挖平又冒 2 格"死锁。窄门控: surfaceUp/feedUp/chopWood/
                // pathfinder-stepEdge 的 move-lock 不在此列, 行为不变; unstuck 自己的 step-edge 也不受影响。
                {
                    const _mvOwner = bot._bodyMoveLockOwner || '';
                    if (/^branchMine/.test(_mvOwner) && bot._bodyMoveLockUntil && now < bot._bodyMoveLockUntil) {
                        this.wedgeStart = 0; this.lastPos = null; this._chStuckSince = 0;
                        releaseJump();
                        return;
                    }
                }
                // ★CAPPED-HEAD BREAKER (用户 2026-06-20 实拍: 脚底薄水+头顶一块土+面前台阶,
                // self_preservation 原地狂跳想出水却被头顶封住,出不来). 独立于下面所有门控(尤其
                // SWIM 的 early-return)运行 —— 只要 bot 想上升(按jump/在水里/寻路在走)却被头顶一块
                // 可破实心块封住且~静止,就破掉它(土/沙/砾石徒手秒破;陶瓦/石头需镐;破不动则不动)。
                // 这是"破块"能力,self_preservation/mobility 的水逃/挖反射都不具备 → 必须独立兜底。
                {
                    const _solid = (b) => b && b.boundingBox === 'block';
                    const p0 = bot.entity.position, fl0 = p0.floored();
                    const moved0 = this._chLastPos ? Math.hypot(p0.x - this._chLastPos.x, p0.z - this._chLastPos.z) : 1;
                    this._chLastPos = { x: p0.x, y: p0.y, z: p0.z };
                    let wantsUp = false;
                    try { wantsUp = !!(bot.entity.controlState && bot.entity.controlState.jump); } catch (e) {}
                    if (!wantsUp) { try { wantsUp = !!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()); } catch (e) {} }
                    if (!wantsUp) { try { wantsUp = /water/.test((bot.blockAt(fl0) || {}).name || ''); } catch (e) {} }
                    const cap0 = bot.blockAt(fl0.offset(0, 2, 0));
                    if (!this._chDigBusy && wantsUp && _solid(cap0) && moved0 < 0.06 && !bot.targetDigBlock) {
                        if (!this._chStuckSince) this._chStuckSince = now;
                        const hasPick0 = (() => { try { return bot.inventory.items().some(i => /_pickaxe$/.test(i.name || '')); } catch (e) { return false; } })();
                        const hard0 = (b) => /stone|deepslate|terracotta|andesite|diorite|granite|tuff|_ore$|obsidian|cobble|basalt|blackstone|netherrack|end_stone|prismarine|brick|concrete|amethyst|copper/.test((b && b.name) || '');
                        const keep0 = (b) => /bedrock|barrier|chest|furnace|crafting_table|_bed$|door|sign|portal|spawner|enchanting/.test((b && b.name) || '');
                        // ★T-0105: never break a cap that holds back fluid (underwater pocket roof → self-flood),
                        // nor our own night-shelter roof while the shelter flag is live.
                        const floods0 = (() => { try { return skills.breakWouldFlood((q) => bot.blockAt(q), cap0.position); } catch (e) { return true; } })();
                        const nightSealed0 = (bot._nightSealedUntil || 0) > now;
                        if (now - this._chStuckSince > 900 && now - (this._chLastBreakAt || 0) > 700 && !keep0(cap0) && (!hard0(cap0) || hasPick0) && !floods0 && !nightSealed0) {
                            this._chLastBreakAt = now; this._chDigBusy = true;
                            const ob0 = cap0;
                            (async () => { try { await bot.dig(ob0, true); } catch (e) {} finally { this._chDigBusy = false; this._chStuckSince = 0; } })();
                            if (now - (this._chLogAt || 0) > 8000) { this._chLogAt = now; try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [edge_unstick] capped-head break ${ob0.name}@${ob0.position.x},${ob0.position.y},${ob0.position.z} (jump/swim/path blocked)\n`); } catch (e) {} }
                        }
                    } else if (!(wantsUp && _solid(cap0) && moved0 < 0.06)) { this._chStuckSince = 0; }
                }
                // 介入条件 = "想动却动不了"。寻路器在走是权威信号,但★用户 2026-06-20 实拍证明
                // 不够: bot 脚底薄水+头顶土块,self_preservation 原地狂跳想出水却被头顶封住,pathfinder
                // 没在走 → 旧门控漏掉 → headroom-break 永不触发。所以放宽: 按着 jump(想上升)或在水里
                // (想出水)也算"想动",让 headroom-break/replan 在 self_preservation 等驱动下也能解困。
                // 仍靠下面 600ms 零水平位移的 wedge 判定区分真楔死 vs 正常移动,不误伤。
                const pfMoving = !!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving());
                let jumpPressed = false; try { jumpPressed = !!(bot.entity.controlState && bot.entity.controlState.jump); } catch (e) {}
                let inWater = false; try { const _fb = bot.blockAt(bot.entity.position.floored()); inWater = /water/.test((_fb && _fb.name) || ''); } catch (e) {}
                const moving = pfMoving || jumpPressed || inWater;
                // ★T-0239: 不在此清 resetStreak — pathfinder 停→下一条腿之间 isMoving 短暂为 false, 清零使升级永远停在 #1
                //   (live 01:58 ×16)。楔死计数按地点+30s 窗累加 (framework/wedge_streak.js), 走开 >3b 或隔久了才算新一处。
                if (!moving) { this.wedgeStart = 0; this.lastPos = null; releaseJump(); return; }
                // 别跟有意的静止打架: 正在挖块/游泳/被困(POCKET/ENTOMBED 有各自反射)
                if (bot.targetDigBlock) { this.wedgeStart = 0; this.lastPos = null; releaseJump(); return; }
                const mob = (bot._mobility && bot._mobility.state) || '';
                if (/^SWIM/.test(mob) || mob === 'POCKET' || mob === 'ENTOMBED') { this.wedgeStart = 0; this.lastPos = null; releaseJump(); return; }   // ★T-0276 SWIM_STUCK too: water belongs to the swim reflex (live 06:26-06:28 back-off dragged the bot off the bank)
                const p = bot.entity.position;
                if (this.lastPos) {
                    const d = Math.hypot(p.x - this.lastPos.x, p.z - this.lastPos.z);
                    if (d < 0.05) { if (!this.wedgeStart) this.wedgeStart = now; }
                    else { this.wedgeStart = 0; releaseJump(); }   // 在前进 → 清 wedge 计时 (streak 由地点窗决定, T-0239)
                }
                this.lastPos = { x: p.x, y: p.y, z: p.z };
                if (!this.wedgeStart) return;
                const stalled = now - this.wedgeStart;
                const solid = (b) => b && b.boundingBox === 'block';
                // 楔住 ≥600ms + 在地面 + 头顶有空间可起跳 → 跳(人遇台阶就跳)。不分析具体朝向几何:
                // 多余的跳无害(原地一跳),关键是覆盖所有 step/角落;头顶实心(overSelf)才不跳(只会顶头)。
                if (stalled >= 600 && bot.entity.onGround) {
                    const overSelf = bot.blockAt(p.floored().offset(0, 2, 0));
                    if (!solid(overSelf)) {
                        this.jumpUntil = now + 450;
                        try { bot.setControlState('jump', true); } catch (e) {}
                        this.jumpCount = (this.jumpCount || 0) + 1;
                        // throttled positive-verification log (jumps are normally silent to avoid spam):
                        // proves the reflex is firing on real wedges and how often.
                        if (now - this.lastJumpLogAt > 15000) {
                            this.lastJumpLogAt = now;
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [edge_unstick] step-jump #${this.jumpCount} (wedged ${Math.round(stalled)}ms) @${p.x.toFixed(1)},${Math.round(p.y)},${p.z.toFixed(1)}\n`); } catch (e) {}
                        }
                    }
                }
                if (this.jumpUntil && now > this.jumpUntil) releaseJump();
                // ★HEADROOM-BREAK (用户 2026-06-20 实拍: "她头顶有一个方块,通道不够跳起来过去"):
                // 楔住的不是普通台阶 —— 头顶有块(overSelf 实心→上面的 jump 分支被跳过,永远不跳)或
                // 台阶上方天花板太低,跳也钻不过去。跳永远解不了,要**破掉那个挡住爬升的块**(土/沙/砾石
                // 徒手秒破;陶瓦/石头/无镐则破不动→落到下面 replan 重路)。精确 gate: 必须"前方有台阶
                // (脚位实心)+爬升被头顶/台阶顶天花板挡住"才破,不乱挖普通隧道顶。busy-guard 异步挖。
                if (stalled >= 900 && bot.entity.onGround && !this._digBusy) {
                    const fl = p.floored();
                    const hasPick = (() => { try { return bot.inventory.items().some(i => /_pickaxe$/.test(i.name || '')); } catch (e) { return false; } })();
                    const hard = (b) => /stone|deepslate|terracotta|andesite|diorite|granite|tuff|_ore$|obsidian|cobble|basalt|blackstone|netherrack|end_stone|prismarine|brick|concrete|amethyst|copper/.test((b && b.name) || '');
                    const keep = (b) => /bedrock|barrier|chest|furnace|crafting_table|_bed$|door|sign|portal|spawner|enchanting/.test((b && b.name) || '');
                    // ★T-0105 (溺死 2026-10-09 15:51:34 "headroom-break dirt@-49,59,23" in a flooded pocket):
                    // a block whose top/sides touch fluid is a DAM — breaking it floods us. Never.
                    const floods = (b) => { try { return skills.breakWouldFlood((q) => bot.blockAt(q), b.position); } catch (e) { return true; } };
                    const breakable = (b) => solid(b) && !keep(b) && (!hard(b) || hasPick) && !floods(b);
                    const _nightSealed = (bot._nightSealedUntil || 0) > now;   // our own shelter roof — not an obstacle
                    const overSelf2Raw = bot.blockAt(fl.offset(0, 2, 0));
                    const overSelf2 = _nightSealed ? null : overSelf2Raw;
                    let obstr = null;
                    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                        const fFoot = bot.blockAt(fl.offset(dx, 0, dz));
                        if (!solid(fFoot)) continue;                       // 需前方脚位有台阶(实心)
                        if (breakable(overSelf2)) { obstr = overSelf2; break; }   // 头顶挡住起跳
                        const fCeil = bot.blockAt(fl.offset(dx, 2, dz));
                        if (breakable(fCeil)) { obstr = fCeil; break; }    // 台阶上方天花板挡住钻过
                    }
                    // ★#2 (用户 2026-07-07 实拍截图: 蓝线路径把 bot 塞进只有 1 格高的横向缝——脚能进、
                    //   头顶前方一块方块挡住 → 顶着走不动). 上面的 loop 只处理"前方脚位是实心台阶"的登高;
                    //   这里处理"前方脚位可走(空)+前方头位实心"的 1 格高通道: 破前方头顶那块使路径变 2 高。
                    //   只朝 bot yaw 前向的那一个 cardinal 破(不乱挖侧墙/身后), 需前方有地板(不踩空)+非液体。
                    if (!obstr) {
                        const _yaw = bot.entity.yaw;
                        const _fxx = -Math.sin(_yaw), _fzz = -Math.cos(_yaw);
                        const [_fdx, _fdz] = Math.abs(_fxx) >= Math.abs(_fzz) ? [Math.sign(_fxx) || 1, 0] : [0, Math.sign(_fzz) || 1];
                        const _floorAhead = bot.blockAt(fl.offset(_fdx, -1, _fdz));
                        const _footAhead = bot.blockAt(fl.offset(_fdx, 0, _fdz));
                        const _headAhead = bot.blockAt(fl.offset(_fdx, 1, _fdz));
                        const _walkFoot = _footAhead && _footAhead.boundingBox !== 'block' && !/water|lava/.test(_footAhead.name || '');
                        if (_floorAhead && _floorAhead.boundingBox === 'block' && _walkFoot && breakable(_headAhead)) obstr = _headAhead;
                    }
                    if (obstr) {
                        this._digBusy = true;
                        const ob = obstr;
                        (async () => {
                            try { await bot.dig(ob, true); } catch (e) {}
                            finally { this._digBusy = false; this.wedgeStart = 0; }
                        })();
                        if (now - (this.lastBreakLogAt || 0) > 8000) {
                            this.lastBreakLogAt = now;
                            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [edge_unstick] headroom-break ${ob.name}@${ob.position.x},${ob.position.y},${ob.position.z} (wedged ${Math.round(stalled)}ms, low-ceiling step)\n`); } catch (e) {}
                        }
                    }
                }
                // 升级: 跳了还楔死(墙/角陷阱/错路). 第1次 replan 丢当前路径让寻路重算;但 live 实测
                // (07:13 @-35.5,48): 同一处重算又选同样堵死路线→原地弹跳 5×replan/20s。所以**再楔
                // (resetStreak≥2)就物理后退+侧移脱离楔死几何**,让下一次重算从不同位置出发选不同路线。
                // 后退方向=bot 来时的已知可通行地(它正朝前楔住),低风险;600ms 后清控制让寻路/march 接管。
                if (stalled >= 2200 && now - this.lastReset > 2500) {
                    this.lastReset = now;
                    this.resetStreak = bumpWedgeStreak(this, p, now);
                    releaseJump();
                    // ★T-0239: setGoal(null) 立停 (stop() 只置延迟标志, 见 T-0207)。
                    try { bot.pathfinder.setGoal(null); } catch (e) {}
                    if (this.resetStreak >= 2) {
                        try {
                            // ★T-0239: 本反射是 always 模式不持身 — 侦察下一条腿的 setGoal 当拍就把 back/侧移键覆盖掉。
                            //   短时持身 700ms, T-0231 闸拒技能链寻路/按键, 后退侧移真正走完。
                            holdBodyForReflex(bot, 'edge_unstick', 700, now);
                            bot.clearControlStates();
                            bot.setControlState('back', true);
                            bot.setControlState(this.resetStreak % 2 ? 'left' : 'right', true);
                            setTimeout(() => { try { bot.clearControlStates(); } catch (e) {} }, 600);
                        } catch (e) {}
                    }
                    try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [edge_unstick] wedged ${Math.round(stalled)}ms (jump-fail, replan #${this.resetStreak}${this.resetStreak >= 2 ? ' +back-off relocate' : ''}) @${p.x.toFixed(1)},${Math.round(p.y)},${p.z.toFixed(1)}\n`); } catch (e) {}
                    this.wedgeStart = 0;
                }
            } catch (e) {}
        }
    },
    {
        name: 'pf_dig_watchdog',
        description: 'Backstop the ONE dig case no reflex covers: a PATHFINDER-driven destructive dig (isMoving + targetDigBlock) hung on the SAME block with zero body progress. mineflayer-pathfinder digs path blocks via an UN-timed bot.dig (index.js:507) and its own 3.5s stuck-timer (index.js:655) is bypassed while digging (lastNodeTime keeps resetting), so a block the router mis-approved (occluded / bare-hand hard / server-rejected) grinds forever = 用户"贴墙挥半天挖不到". edge_unstick BAILS on targetDigBlock (its 5343 gate) and reflex_watchdog only kicks at 15min → this is the seconds-timescale filler. Abort the hung dig + drop the goal so the DRIVER (goToPosition / a mode) replans a route that does not hinge on that block.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure supervisor: must tick even while a hung dig wedges everything below it
        lastTick: 0, tgtKey: null, tgtSince: 0, tgtPos: null, lastFireAt: 0, sameSpotFires: 0, lastSpotKey: null, spotWindowAt: 0,
        update: async function (agent) {
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.lastTick < 250) return;   // ~4Hz, matches edge_unstick
            this.lastTick = now;
            try {
                if (!bot || !bot.entity || !bot.entity.position) return;
                const tdb = bot.targetDigBlock;
                const pfMoving = !!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving());
                // ★Gate 1 — pathfinder-driven ONLY. safeDig's own digs (skills.js:975) run with the
                // pathfinder IDLE (goToPosition returned before the dig) and self-cap at 8s; a mode's
                // raceInterrupt digs (modes.js:896/1321) are timeout-wrapped. Requiring isMoving()
                // isolates the un-backstopped pathfinder-toBreak dig and touches nothing already bounded.
                if (!tdb || !tdb.position || !pfMoving) { this.tgtKey = null; this.tgtSince = 0; return; }
                // ★Gate 2 — never preempt confinement recovery or the MAROONED march (step-aware climb
                // at 4604-4649 owns its own guardedDig; POCKET/ENTOMBED have their mobility dig-out).
                const mob = (bot._mobility && bot._mobility.state) || '';
                if (/POCKET|ENTOMBED|MAROONED/.test(mob)) { this.tgtKey = null; this.tgtSince = 0; return; }
                // ★Gate 3 — leave deliberate long breaks alone (nether-portal obsidian ~9.4s w/ diamond).
                if (/obsidian|ancient_debris|reinforced|bedrock/.test(tdb.name || '')) { this.tgtKey = null; this.tgtSince = 0; return; }
                const bp = tdb.position;
                const key = `${bp.x},${bp.y},${bp.z}`;
                if (this.tgtKey !== key) { this.tgtKey = key; this.tgtSince = now; this.tgtPos = bot.entity.position.clone(); return; }
                const heldMs = now - this.tgtSince;
                const movedXZ = this.tgtPos ? Math.hypot(bot.entity.position.x - this.tgtPos.x, bot.entity.position.z - this.tgtPos.z) : 0;
                // ★Threshold — SAME block, body static, ≥9s. The slowest LEGIT single break the router
                // would ever attempt is bare-hand stone (7.5s); 9s clears it with margin, so only a dig
                // that genuinely never completes trips this. A normal multi-block travel-dig advances
                // to a new toBreak block within a second (key changes → timer resets → never fires).
                if (heldMs < 9000 || movedXZ > 0.6) return;
                if (now - this.lastFireAt < 3000) return;   // at most once/3s — leave room for the driver's own replan
                this.lastFireAt = now;
                // Release: same gentle unwedge reflex_watchdog's pin-breaker uses, at a 9s dig timescale.
                try { bot.stopDigging(); } catch (e) {}
                try { bot.pathfinder.setGoal(null); } catch (e) {}
                try { bot.clearControlStates(); } catch (e) {}
                // ★Escalate only if the router keeps re-selecting the SAME dead block (3× in 30s): cancel
                // the driving skill so it picks a different target (mirrors reflex_watchdog's forced kick).
                if (this.lastSpotKey === key && now - (this.spotWindowAt || 0) < 45000) this.sameSpotFires++;
                else { this.sameSpotFires = 1; this.spotWindowAt = now; }
                this.lastSpotKey = key;
                let escalated = false;
                if (this.sameSpotFires >= 3) { try { bot.interrupt_code = true; } catch (e) {} escalated = true; this.sameSpotFires = 0; }
                this.tgtKey = null; this.tgtSince = 0;
                try {
                    fs.appendFileSync('bots/_supervisor/progress.txt',
                        `[${new Date().toISOString()}] [pf_dig_watchdog] hung pathfinder dig ${tdb.name}@${key} (${Math.round(heldMs)}ms, body moved ${movedXZ.toFixed(2)}b, mob=${mob || 'FREE'}) — stopDig + drop goal${escalated ? ' + CANCEL skill (3× same dead block)' : ''}\n`);
                } catch (e) {}
            } catch (e) {}
        }
    },
    {
        name: 'world_model',
        description: 'Phase-2 READ-ONLY central WORLD MODEL (docs/world-model.md): god-view aggregation of situational truth — time/mobility/threat/vitals/kit/cover/surfaceGate — into bot._world, broadcast to world_model.json. Single source of truth for the LLM supervisor + all layers. Phase 2 computes+broadcasts ONLY; changes NO behavior (the surfaceGate is advisory here, wired to act in Phase 3+).',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer in Phase 2
        lastEval: 0, lastWrite: 0, lastHp: null, hpDropAt: 0,
        update: async function (agent) {
            const bot = agent.bot;
            const now = Date.now();
            if (now - this.lastEval < 2000) return;
            this.lastEval = now;
            try {
                if (!bot || !bot.entity || !bot.entity.position) return;
                const p = bot.entity.position;
                const m = p.floored();
                const solid = (b) => b && b.boundingBox === 'block';
                // --- time ---
                const tod = (bot.time && bot.time.timeOfDay) ?? 0;
                const isNight = tod >= 13000 && tod < 23000;
                const isDusk = tod >= 12000 && tod < 13000;
                const isDawn = tod >= 23000;
                const phase = isNight ? 'night' : (isDusk ? 'dusk' : (isDawn ? 'dawn' : 'day'));
                // --- vitals ---
                const hp = Math.round(bot.health ?? 0);
                const food = bot.food ?? 0;
                let armor = 0;
                try { for (const it of bot.inventory.items()) { if (/_helmet$|_chestplate$|_leggings$|_boots$/.test(it.name || '')) armor++; } } catch (e) {}
                try { const sl = bot.inventory.slots || []; for (let i = 5; i <= 8; i++) { const s = sl[i]; if (s && /_helmet$|_chestplate$|_leggings$|_boots$/.test(s.name || '')) armor++; } } catch (e) {}
                let normalEdible = false;
                try { normalEdible = bot.inventory.items().some(i => i && i.name && NORMAL_FOOD_RE.test(i.name)); } catch (e) {}
                const canRegen = food >= 18;
                if (this.lastHp === null) this.lastHp = hp;
                if (hp < this.lastHp) this.hpDropAt = now;
                this.lastHp = hp;
                const takingDamage = (now - (bot.lastDamageTime || 0) < 4000) || (now - this.hpDropAt < 4000);
                // --- threat ---
                let hostiles = 0, closest = Infinity, creeperDist = Infinity, swarm = 0, phantomNear = false, actionable = 0;
                try {
                    for (const id in bot.entities) {
                        const e = bot.entities[id];
                        if (!e || e === bot.entity || !e.position || !mc.isHostile(e)) continue;
                        const d = e.position.distanceTo(p);
                        if (d < 16) hostiles++;
                        if (d < closest) closest = d;
                        if (/creeper/.test(e.name || '') && d < creeperDist) creeperDist = d;
                        if (/phantom/.test(e.name || '') && d < 16) phantomNear = true;
                        if (d < 10) swarm++;
                        if (d < 12 && hostileActionable(bot, e, 12)) actionable++;   // ★T-0222 reachable / in-view threat (was d<12 && |dy|<=4 — counted the skeleton behind the wall)
                    }
                } catch (e) {}
                // --- mobility (★Phase-3: SELF-computed so the model never shows "?" when the
                // mobility interrupt mode is starved during a self_preservation hold — an always:true
                // observer must not depend on a starvable interrupt mode for a core field. MAROONED
                // needs pathfinder-failure history the mobility mode owns → defer to it for that.) ---
                let mob;
                try {
                    const exits = [];
                    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                        if (solid(bot.blockAt(m.offset(dx, 0, dz))) || solid(bot.blockAt(m.offset(dx, 1, dz)))) continue;
                        let floor = false;
                        for (let dd = 1; dd <= 4; dd++) { const fb = bot.blockAt(m.offset(dx, -dd, dz)); if (solid(fb) || /water/.test((fb && fb.name) || '')) { floor = true; break; } }
                        if (floor) exits.push([dx, dz]);
                    }
                    const upOpen = !solid(bot.blockAt(m.offset(0, 2, 0)));
                    const inWater = /water/.test((bot.blockAt(m) || {}).name || '') || /water/.test((bot.blockAt(m.offset(0, 1, 0)) || {}).name || '');
                    const enc = enclosedAt((q) => bot.blockAt(new Vec3(q.x, q.y, q.z)), m);   // ★T-0265 canopy-blind
                    let st = inWater ? 'SWIM' : (exits.length ? 'FREE' : ((upOpen && enc) ? 'POCKET' : (upOpen ? 'FREE' : 'ENTOMBED')));
                    if (bot._mobility && bot._mobility.state === 'MAROONED') st = 'MAROONED';
                    mob = { state: st, enclosed: enc, exits };
                } catch (e) { mob = bot._mobility || { state: '?', enclosed: false, exits: [] }; }
                // --- cover --- (real roof = solid CLOSE above; blocks aerial/phantom, vs the loose 2-6 "overhead")
                let overhead = false;
                // ★C296: leaves/vines are NOT a roof (jungle/forest canopy ≠ shelter) — exclude them so
                // the world model doesn't report cover.overhead/coverReal under foliage, which made the
                // bunker layer skip digging in and the bot dwell exposed-but-"covered" at night (用户实拍).
                const roofSolid = (b) => solid(b) && !/_leaves$|^leaves$|vine|mangrove_roots|azalea/.test((b && b.name) || '');
                try { for (let dy = 2; dy <= 6; dy++) { if (roofSolid(bot.blockAt(m.offset(0, dy, 0)))) { overhead = true; break; } } } catch (e) {}
                const coverReal = roofSolid(bot.blockAt(m.offset(0, 2, 0))) || roofSolid(bot.blockAt(m.offset(0, 3, 0)));
                // --- kit ---
                let picks = 0; let bestTier = 0;
                const tierRank = { wooden: 1, stone: 2, golden: 1, iron: 3, diamond: 4, netherite: 5 };
                const tierName = ['none', 'wooden', 'stone', 'iron', 'diamond', 'netherite'];
                try {
                    for (const it of bot.inventory.items()) {
                        if (!/_pickaxe$/.test(it.name)) continue;
                        const max = it.maxDurability || 0;
                        const used = (typeof it.durabilityUsed === 'number') ? it.durabilityUsed : 0;
                        if (!max || (used / max) < 0.85) picks++;   // effective picks (mirror vitals pickFx)
                        const t = tierRank[(it.name.split('_')[0])] || 0;
                        if (t > bestTier) bestTier = t;
                    }
                } catch (e) {}
                let counts = {}; try { counts = world.getInventoryCounts(bot); } catch (e) {}
                const planksMax = Math.max(0, ...Object.keys(counts).filter(k => k.endsWith('_planks')).map(k => counts[k] || 0));
                const logs = Object.keys(counts).filter(k => k.endsWith('_log')).reduce((s, k) => s + (counts[k] || 0), 0);
                let tableNear = false; try { tableNear = !!(await world.getNearestBlockAsync(bot, 'crafting_table', 4)); } catch (e) {}
                const hasTablePath = (counts['crafting_table'] || 0) > 0 || tableNear || planksMax >= 4 || logs > 0;
                const cobble = counts['cobblestone'] || 0;
                const torches = counts['torch'] || 0;
                const foodSufficient = food >= 14 || normalEdible;
                // ★镐够本下矿: ≥1 有效镐 且 (有备镐 或 能就地补镐) — 不在"最后一把镐"红线(memory resource-floor)
                // ★C290 (bare-kit-gate, T-0025): a SINGLE WOODEN pick is NOT enough to venture under-
                // ground — it snaps in ~59 uses, and the bot ends up pickless in a cramped pocket
                // where it can't even PLACE a table to re-craft (live 2026-06-20: wooden pick broke at
                // y35, MAROONED, had cobble14+stick9+table2 but "★C258 table unplaceable in pocket" →
                // "NO KNOWN WAY to obtain stone_pickaxe" → re-deadlock, the recurring tomb). hasTablePath
                // is a LIE underground (tables won't place in 1-wide shafts). Align the descent gate with
                // isBootstrapDone (which already requires stone-tier): require a DURABLE pick (stone+) OR
                // a spare (picks>=2), so one breaking underground never strands the bot. A lone wooden
                // pick now keeps the bot on the SURFACE (where tables DO place) to craft stone tools first.
                const durablePick = bot.inventory.items().some(it => /^(stone|iron|diamond|netherite)_pickaxe$/.test(it.name || ''));
                // ★RECOVERY-KIT GATE (resource-floor root fix, T-0060 石棺死锁): the comment above
                // PROMISES "spare pick OR 能就地补镐(can-recraft-in-place)" but the gate only ever checked
                // the pick — a bot with ONE durable pick + no wood descended, wore it out deep, and could
                // NOT craft a replacement (no carried table, no planks for sticks underground; a far
                // surface table is useless deep) → the recurring no-pick tomb. Add the missing half:
                // to keep mining deep on a LONE pick the bot must be able to recraft one WITHOUT surfacing
                // — cobble (gathered free underground) + sticks(or planks for them) + a CARRIED table (or
                // enough planks to make one; tableNear is a lie deep). Crucially this closes the gate while
                // the pick STILL WORKS and wood is merely low, so the bot surfaces to restock WITH a pick
                // (can dig back up) instead of getting stranded pickless. A real spare (picks>=2) still
                // passes outright (existing allowance).
                // (formula lives in framework/kit_gate.js — pinned by test/kit_gate.test.mjs)
                // ★T-0088/T-0012 BYPASS GAP (tier-wood relapse smoking gun, 06-25): the old tail was
                // `(picks >= 2 || canRecraftPick)` — a raw picks>=2 count bypassed the can-recraft check.
                // But N picks ALL break: a bot descended with 4 (worn) stone picks + 136 cobble + 2 planks
                // + NO table, ground every pick to dust underground (tool_keeper couldn't recraft — a stone
                // pick needs a 3x3 table and 2 planks can't build one), went pickless → tier relapsed to
                // wood → enclosed石棺. A spare only protects you if you can MAKE the NEXT one once it wears:
                // that means a CARRIED TABLE (turn mined cobble+sticks into picks anywhere) — not just a
                // count. So the spare allowance now also requires carriedTable; without it, fall through to
                // canRecraftPick (which already demands enough wood to BUILD a table). Healthy bots are
                // unaffected: 2+ picks WITH a carried table still pass; a table-less bot that can craft one
                // (≥4 planks / a log) passes via canRecraftPick; only "multi-pick + no table + no wood to
                // make one" is now correctly gated to surface for wood FIRST (resource-floor kit, T-0060).
                const { sufficientForUnderground } = undergroundKitGate({ picks, durablePick, counts });
                // --- depth band ---
                const y = Math.round(p.y);
                const depthBand = y >= 62 ? 'surface' : (y >= 40 ? 'shallow' : (y >= 16 ? 'mid' : 'deep'));
                // --- migration (coarse) ---
                let inDeathZone = false, biome = 'unknown';
                try {
                    const adv = readJsonCached('bots/_supervisor/advisory.json', 1500);
                    if (adv && adv.dzone) inDeathZone = Math.hypot(p.x - adv.dzone.cx, p.z - adv.dzone.cz) <= (adv.dzone.r || 0);
                } catch (e) {}
                try { biome = world.getBiomeName(bot); } catch (e) {}
                // recommend migration when the biome itself is unlivable (snowy/frozen/ice → no land
                // animals → no sheep → no bed → respawn forever returns to the death-zone; THE unlock
                // is migrating to a temperate biome with sheep, see migrate.js/C263) OR inside the
                // death cluster.
                const badBiome = /snow|frozen|ice|ocean|deep_/i.test(biome || '');
                // ★C347 (T-0096): STUCK-TERRAIN RELOCATE. The biome-only recommend can't see "net
                // progress ≈ 0 because local terrain (aquifer / shattered shallow) keeps interrupting
                // mining" — savanna passes badBiome=false so the bot grinds the same wet pocket for
                // hours (live 06-25: 229 ENTOMBED/SEALED unstick events in 69min, raw_iron 0/7,
                // mining-signal ~0, migrate.recommend stayed false). Add a third trigger orthogonal to
                // biome: a HIGH unstick frequency that PERSISTS while NET mining progress stalls.
                //   net-progress proxy = raw_iron count + whether we've reached the deep iron band (y<16).
                //   Tracked across ticks on bot; when it climbs we reset the stall clock (real progress
                //   → don't relocate). When unstick-thrash is high AND the proxy hasn't moved for ~8min,
                //   recommend relocate so the decision layer (MIGRATE) moves the bot to fresh ground
                //   instead of treading water. Gated to NON-deep bands: a bot that actually descended to
                //   y<16 is mining, not stuck on the surface aquifer.
                let stuckTerrain = false;
                try {
                    const rawIron = (counts['raw_iron'] || 0) + (counts['iron_ore'] || 0) + (counts['deepslate_iron_ore'] || 0);
                    const reachedDeep = y < 16;
                    const progressProxy = rawIron + (reachedDeep ? 100 : 0);   // descending to the iron band counts as progress
                    const recentStuck = (bot._stuckEvents || []).filter(t => now - t < 480000).length;   // unstick events in last 8min
                    if (!bot._netProg || progressProxy > bot._netProg.proxy) {
                        bot._netProg = { proxy: progressProxy, since: now };   // progress climbed → reset the stall clock
                    }
                    const stalledMs = now - (bot._netProg.since || now);
                    // ≥12 unstick events in 8min (thrash) + proxy flat ≥8min + not already in the deep
                    // mining band + on the surface/shallow/mid where relocating actually helps.
                    // Latch for ~5min once tripped so the MIGRATE commitment isn't yanked away mid-walk
                    // by the rolling window briefly dipping under threshold (migrate.js needs a stable
                    // recommend to finish the relocate); cleared when it actually reaches a fresh spot.
                    // ★T-0060 (worker-sync 0701): the unstick-thrash gate (recentStuck>=12) MISSED the bot's
                    // DOMINANT stuck — wool-wander/mineDown-no-op at a spawn-area bad spot freezes NET progress
                    // for HOURS with LOW unstick-thrash (live: 2h stall @-15,71 y72, recentStuck<12 → stuckTerrain
                    // stayed false → never relocated → soft-permanent spawn-anchor, even watchdog restarts returned
                    // it). Add a PURE net-progress-stall trigger orthogonal to thrash: 30min flat proxy (no iron
                    // mined, not descended) on the surface/shallow = genuinely stuck → relocate. Mirrors the
                    // monitor's NO-NET-PROGRESS@30min. Latch+movedClear (below) bound it to one ~32b hop.
                    const rawTrip = ((recentStuck >= 12 && stalledMs >= 480000) || stalledMs >= 900000) && !reachedDeep && y >= 30;   // pure-stall threshold 15min (NOT 30/20): the watchdog STUCK detection ALERTs at 40 ticks=20min + restarts ~25min, resetting bot._netProg (the stall clock is per-process). Must fire+migrate (the walk takes ~2min) BELOW the watchdog's 20min alert. 15min gives ~5min margin so stuckTerrain→MIGRATE→movedClear completes before the watchdog acts.
                    if (rawTrip && now - (bot._stuckTerrainLatchAt || 0) > 300000) {
                        bot._stuckTerrainLatchAt = now;
                        bot._stuckTerrainOrigin = { x: Math.round(p.x), z: Math.round(p.z) };
                    }
                    // active while latched AND we haven't yet travelled clear of the stuck origin (>32b)
                    if (bot._stuckTerrainLatchAt && now - bot._stuckTerrainLatchAt < 300000) {
                        const o = bot._stuckTerrainOrigin;
                        const movedClear = o && Math.hypot(p.x - o.x, p.z - o.z) > 32;
                        if (movedClear || reachedDeep) {
                            // relocated to fresh ground (or finally descended) → drop the latch + reset clocks
                            bot._stuckTerrainLatchAt = 0; bot._stuckEvents = []; bot._netProg = { proxy: progressProxy, since: now };
                        } else {
                            stuckTerrain = true;
                        }
                    }
                } catch (e) {}
                // ★T-0102 WOOD-BARREN RELOCATE (first-order bootstrap unlock): a biome that passes
                // badBiome=false (beach/desert/savanna) can still be TREE-SPARSE — the bot runs out of
                // wood, can't craft sticks→pickaxe/table, and HARD-deadlocks pickless while
                // badBiome/inDeathZone/stuckTerrain all stay false (live 06-28: beach @102,49,140,
                // pickless, 0 planks/0 logs/0 sticks, only a 63h-STALE wood landmark, migrate.recommend
                // stayed false → perpetual pickless churn, net progress 0). This is THE first-order root —
                // every tier fix above it is空中楼阁 until the bot can get wood. Orthogonal trigger (mirror
                // stuckTerrain): PICKLESS + effectively no wood in pack (can't even make 2 sticks for one
                // pick), SUSTAINED ~5min → the local terrain can't bootstrap a pickaxe; relocate to find
                // trees. Latched 5min so MIGRATE finishes the walk (recommendation/proposal are day-gated,
                // so the latch rides through the night and fires the relocate at dawn); cleared the moment
                // a pickaxe is back (recovered locally → no need to move) or we've travelled clear (>48b).
                // (latch logic lives in framework/migration_triggers.js — pinned by test/migration_triggers.test.mjs)
                let woodBarren = false;
                try { woodBarren = woodBarrenTick(bot, { picks, counts, p, now }); } catch (e) {}
                // ★T-0106 MIGRATE-COOLDOWN NO-OP-SPIN FIX (06-30 live, root-caused from migrate.log):
                //   the badBiome/inDeathZone triggers dispatch migrate with NO force, so migrate.js's
                //   start-gate REFUSES every call within its 20-min post-migrate cooldown ("migrated
                //   Nmin ago < cooldown") → instant no-op return. But the decision layer was BLIND to
                //   that cooldown: inDeathZone never clears while standing in the dzone → recommend
                //   stayed true → MIGRATE stayed the sticky+emergency commitment nothing could preempt
                //   (isGoalDone(MIGRATE)=!recommend; the only emergency was MIGRATE itself, excluded by
                //   p.kind!==c.kind) → kernelDriver re-dispatched migrate every 1.5s for the WHOLE
                //   cooldown: frozen-alive, net progress 0, never bootstrapping (live: pickless in
                //   dzone@6,-8 spinning, would have spun ~20min). FIX: while migrate is within its
                //   cooldown, the NON-FORCE triggers (badBiome/inDeathZone) literally CAN'T act, so they
                //   must not drive recommend. recommend then drops → MIGRATE proposal not pushed +
                //   isGoalDone(MIGRATE)=!recommend releases the sticky commitment → the decision layer
                //   falls to BOOTSTRAP_KIT@90 (chop wood / make tools) during the daytime-safe cooldown,
                //   and MIGRATE re-enables the instant the cooldown lifts. The FORCE triggers
                //   (stuckTerrain/woodBarren) bypass migrate's cooldown by design (shouldMigrate returns
                //   go:true on force BEFORE the cooldown check), so they are deliberately left UNGATED.
                let migrateOnCooldown = false;
                try {
                    const _ms = readJsonCached('bots/_supervisor/migrate_state.json', 1500);
                    // non-force dispatch (args=[]) uses migrate.js's default cooldownMin=20 → mirror it.
                    migrateOnCooldown = (now - ((_ms && _ms.lastMigrateAt) || 0)) < 1200000;
                } catch (e) {}
                // force dispatch (bypasses migrate.js's conservative start-gate, incl. its 20min cooldown
                // AND night gate) ONLY for decision-layer-only triggers (stuck/woodBarren) in a biome
                // migrate.js wouldn't independently flee (mirror world_model forceRelocate). A NON-force
                // migrate respects the cooldown → on cooldown it no-ops every dispatch (the live frozen-alive
                // spin: woodBarren+inDeathZone went NON-force, hit cooldown, no-op'd, and MIGRATE+inDeathZone
                // re-preempted BOOTSTRAP every tick). So a NON-force trigger only recommends OFF cooldown.
                // Day-gate recommend (mirror the proposal's time.phase==='day'): at dusk/night migrate is
                // never the move (night=shelter), and gating recommend=false there releases any stale MIGRATE
                // commitment (isGoalDone(MIGRATE)=!recommend) so the night plan takes over instead of the bot
                // no-op-spinning migrate against the night gate. woodBarren/stuckTerrain LATCHES still ride
                // through the night and re-fire at dawn (the latch is a separate timestamp, not recommend).
                const migration = { biome, badBiome, inDeathZone, stuckTerrain, woodBarren, migrateOnCooldown,
                    recommend: migrationRecommend({ phase, badBiome, inDeathZone, stuckTerrain, woodBarren, migrateOnCooldown }) };
                // --- surfaceGate (AUTO; supervisor override read from advisory.surfaceGate) ---
                let gateMode = 'free', gateReason = 'safe day', decidedBy = 'auto', gateUntil = 0;
                try {
                    const adv = readJsonCached('bots/_supervisor/advisory.json', 1500);
                    const sg = adv && adv.surfaceGate;
                    if (sg && sg.mode === 'committed_underground' && (!sg.until || now < sg.until)) {
                        gateMode = 'committed_underground'; gateReason = sg.reason || 'supervisor commit'; decidedBy = 'supervisor'; gateUntil = sg.until || 0;
                    }
                } catch (e) {}
                if (decidedBy === 'auto') {
                    // ★C289 (pickless bot surfaces, never held) + ★T-0125 ('low food' hold only when food
                    // instincts are on — with them off nothing can raise food, so the hold never clears and
                    // the whole tier chain idles at FREE_PLAY). Logic lives in framework/surface_gate.js.
                    const _sg = surfaceGateAuto({ isNight, isDusk, actionable, sufficientForUnderground, picks, foodSufficient, foodInstincts: foodInstinctsEnabled() });
                    gateMode = _sg.mode; gateReason = _sg.reason;
                }
                const allowSurface = gateMode === 'free';
                // --- recommendation ---
                let action;
                if (gateMode === 'committed_underground') action = 'GO_UNDERGROUND';
                else if (gateMode === 'hold') action = 'HOLD';
                else if (migration.recommend && phase === 'day') action = 'MIGRATE';
                else if (!foodSufficient) action = 'FORAGE_SURFACE';
                else if (picks === 0) action = 'FORAGE_SURFACE';   // ★C289 bootstrap: surface for wood→pick, never auto-descend pickless
                else action = 'GO_UNDERGROUND';
                // ★C328 (用户架构批评"世界模型对资源把握差"): RESOURCE/LANDMARK MEMORY. The world model
                // had ZERO spatial memory — no village/bed/water tracking — so the bot kept "forgetting"
                // a village with beds ~30b away (用户实证: 附近村庄有床却不知道/不用). Scan key landmarks on
                // a throttle, accumulate them in a PERSISTENT store (landmarks.json, survives respawn/
                // restart), and surface nearest-known to bot._world.landmarks so skills (C327 sleep) + the
                // proposer can navigate BACK to remembered resources instead of only live-sensing 24b.
                try {
                    if (!bot._landmarks) { try { bot._landmarks = JSON.parse(fs.readFileSync('bots/_supervisor/landmarks.json', 'utf8')); } catch (e) { bot._landmarks = {}; } }
                    // ★2026-07-06 session#7 ELOOP 根治(满视距丝滑): 这段 landmark 扫描是全 agent 最重的
                    //   单拍同步块 — 6 个 findBlocks(bed/craft maxDist48 count16/8 + wood/crops32 + chest48
                    //   + ore16)原先背靠背同步跑, 探针实测单拍冻结 550-665ms, 每 12s 一次(= ⏱ELOOP 主源, 不是
                    //   chunk 解析: chunkParse=0ms chunks=0 而 modes≈580ms)。findBlocks 用谓词函数 → 稀有目标
                    //   (bed/chest 常不达 count)时把整个八面体扫穿, 每命中 palette 的 section 迭代 4096 block×
                    //   new Block(满视距下加载 section 更多 → 更重, 且大量 Block 分配触发 GC = 扫描后紧跟的
                    //   other 卡顿)。
                    //   修: 每 2s tick 只跑 1 组, round-robin 6 组；当前进一步把所有 section 遍历放进
                    //   block-scan Worker，主线程只做 <=8ms 快照切片。行为等价:
                    //   同 12s 刷新周期、同 reg 口径/范围/count、同落盘 — 只是把一次性 burst 摊到 6 拍。互斥
                    //   _lmScanning 防重入(上一组还在跑就跳过本 tick)。
                    if (!bot._lmScanning) {
                        // 每 2000ms 推进一组(与 world_model 2s tick 同频); 一轮 6 组 = 12s(= 旧全量周期)。
                        if (!bot._lmGroupAt || now - bot._lmGroupAt >= 2000) {
                            bot._lmGroupAt = now;
                            const gi = (bot._lmGroupIdx = ((bot._lmGroupIdx || 0)) % 6);
                            bot._lmGroupIdx = gi + 1;
                            bot._lmScanning = true;
                            const _reg = (kind, x, y, z, meta) => {
                                const key = `${kind}@${Math.round(x)},${Math.round(y)},${Math.round(z)}`;
                                if (!bot._landmarks[key]) { bot._landmarks[key] = { kind, x: Math.round(x), y: Math.round(y), z: Math.round(z), ts: now, seen: now, meta: meta || null }; return true; }
                                bot._landmarks[key].seen = now; if (meta) bot._landmarks[key].meta = meta; return false;
                            };
                            // ★2026-07-06 session#7: 谓词函数 matcher → 缓存的方块 ID 数组。Worker 用 state-id Set
                            //   匹配而非每格 new String + 正则。ID 表由 mc.getAllBlocks
                            //   按同一正则枚举一次, 挂 bot._lmIds 缓存(热重载红线: 状态在 bot 上)。语义严格等价(同方块集)。
                            if (!bot._lmIds) {
                                try {
                                    const idsBy = (re) => mc.getAllBlocks().filter(b => re.test(b.name || '')).map(b => b.id);
                                    bot._lmIds = {
                                        bed: idsBy(/_bed$/),
                                        craft: idsBy(/^(crafting_table|furnace|bell)$/),
                                        wood: idsBy(/_log$/),
                                        crops: idsBy(/^(hay_block|wheat|carrots|potatoes|beetroots|farmland)$/),
                                        chest: idsBy(/^(chest|barrel)$/),
                                        ore: idsBy(/(^|_)(iron|diamond)_ore$/),
                                    };
                                } catch (e) { bot._lmIds = null; }
                            }
                            const _ids = bot._lmIds || {};
                            (async () => {
                              let dirty = false;
                              const reg = (...a) => { if (_reg(...a)) dirty = true; };
                              try {
                                // 6 组, 每 tick 跑一组。每组至多提交一个 Worker 扫描任务。
                                switch (gi) {
                                  case 0: // bed (最贵: maxDist48 count16 稀有)
                                    if (_ids.bed) try { for (const b of await world.getNearestBlocksWhereAsync(bot, _ids.bed, 64, 16)) { const bp = b.position; reg('bed', bp.x, bp.y, bp.z); } } catch (e) {}
                                    break;
                                  case 1: // craft/furnace/bell (maxDist48 count8) + villager 实体(便宜)
                                    try { for (const e of Object.values(bot.entities || {})) { if (e && /villager/.test(e.name || '') && e.position) reg('village', e.position.x, e.position.y, e.position.z); } } catch (e) {}
                                    if (_ids.craft) try { for (const bn of await world.getNearestBlocksWhereAsync(bot, _ids.craft, 64, 8)) { const bp = bn.position; reg(bn.name === 'bell' ? 'village' : (bn.name || 'craft'), bp.x, bp.y, bp.z); } } catch (e) {}
                                    break;
                                  case 2: // wood(maxDist32 count8) — ★C328 记住最近树做 bootstrap
                                    if (_ids.wood) try { for (const b of await world.getNearestBlocksWhereAsync(bot, _ids.wood, 128, 8)) { const bp = b.position; reg('wood', bp.x, bp.y, bp.z); } } catch (e) {}
                                    break;
                                  case 3: // crops/farmland(maxDist32 count8) — 村庄食物
                                    if (_ids.crops) try { for (const b of await world.getNearestBlocksWhereAsync(bot, _ids.crops, 128, 8)) { const bp = b.position; reg('crops', bp.x, bp.y, bp.z); } } catch (e) {}
                                    break;
                                  case 4: // chest/barrel(maxDist48 count8 稀有 → 较贵) + 动物实体(便宜)
                                    if (_ids.chest) try { for (const b of await world.getNearestBlocksWhereAsync(bot, _ids.chest, 64, 8)) { const bp = b.position; reg('chest', bp.x, bp.y, bp.z); } } catch (e) {}
                                    try { for (const e of Object.values(bot.entities || {})) { if (e && /^(cow|pig|sheep|chicken|mooshroom)$/.test(e.name || '') && e.position) reg('animal', e.position.x, e.position.y, e.position.z, (e.name || '')); } } catch (e) {}
                                    try { if (recordSightings(bot._landmarks, bot.entities, now, bot.entity && bot.entity.position)) dirty = true; } catch (e) {}   // ★T-0209 目击记忆 (种类+区块去重, 24h); ★T-0273 亲眼看空的近处记录删掉
                                    break;
                                  case 5: // ore(maxDist16 count12 便宜) + 流浪商人(便宜) — ★task-queue Phase B 机会源
                                    if (_ids.ore) try { for (const bn of await world.getNearestBlocksWhereAsync(bot, _ids.ore, 16, 12)) { const bp = bn.position; reg('ore', bp.x, bp.y, bp.z, /diamond/.test(bn.name || '') ? 'diamond' : 'iron'); } } catch (e) {}
                                    try { for (const e of Object.values(bot.entities || {})) { if (e && /^(wandering_trader|trader_llama)$/.test(e.name || '') && e.position) reg('trader', e.position.x, e.position.y, e.position.z, e.name); } } catch (e) {}
                                    break;
                                }
                                if (dirty) { try { fs.writeFileSync('bots/_supervisor/landmarks.json', JSON.stringify(bot._landmarks)); } catch (e) {} }
                              } finally { bot._lmScanning = false; }
                            })();
                        }
                    }
                } catch (e) {}
                // ★TRANSIENT freshness (task-queue Phase C opp-completion): ore/animal/trader/crops get
                //   CONSUMED (mined vein / killed mob / despawned trader). Their landmark lingers in
                //   bot._landmarks with a stale `seen`, so without a freshness filter an OPP task's cond
                //   stays true forever → infinite re-dispatch on a dead locus (villageHarvest-pin class).
                //   C328 re-scans every 12s, so a present resource is re-seen ≤12s ago; drop transient
                //   landmarks not re-seen in 25s = consumed/gone. Persistent kinds (bed/village/wood/chest)
                //   are unaffected (they don't deplete that fast).
                const _TRANSIENT_LM = /^(ore|animal|trader|crops)$/;
                // ★T-0055 (wood landmark 可达性盲): optional yBand={below,above} filters landmarks whose
                //   base y is outside [botY-below, botY+above] — a cheap reachability proxy (mirror of
                //   migrate.js:226 reachableTrees). Without it, _nearLm('wood') returns the nearest tree by
                //   3D dist, which can still be a plateau-top / water-far-side trunk we CAN'T reach (dy huge
                //   but 3D dist <woodReachDist), so opening flips _woodKnownReach=true → WOOD_BUFFER ↔
                //   chop-fail thrash forever. yBand is opt-in: callers that pass nothing keep the old
                //   behavior exactly (zero regression for bed/village/chest/etc.).
                const _nearLm = (kind, yBand) => { let best = null, bd = Infinity; for (const k in (bot._landmarks || {})) { const n = bot._landmarks[k]; if (kind && n.kind !== kind) continue; if (_TRANSIENT_LM.test(n.kind) && (now - (n.seen || 0)) > 25000) continue; if (yBand) { const dy = n.y - p.y; if (dy > (yBand.above || 0) || dy < -(yBand.below || 0)) continue; } const d = Math.hypot(n.x - p.x, n.y - p.y, n.z - p.z); if (d < bd) { bd = d; best = { x: n.x, y: n.y, z: n.z, dist: +d.toFixed(1), meta: n.meta || null, age: now - (n.seen || 0) }; } } return best; };
                const _lmCounts = (() => { const c = {}; for (const k in (bot._landmarks || {})) { const kd = bot._landmarks[k].kind; c[kd] = (c[kd] || 0) + 1; } return c; })();
                // ─────────────────────────────────────────────────────────────────────────────
                // ★ FRAMEWORK-V2 DECISION PREDICATES (纯本能 / 确定性 / 无 LLM): compute the night-
                // plan + opening intent HERE as world-model OUTPUTS so proposeTasks degrades to a
                // pure translator (modes.js owns "how a human reasons", the proposer just labels it).
                // None of this touches the保命反射 instinct modes — these are read-only derivations
                // feeding bot._world.{nightPlan,opening} and the extended kit/landmarks. ──────────
                const _nowDec = now;
                const readDecisionConfig = () => {
                    const DEFAULTS = { woodBuffer: 8, mineNightPickBudget: 200, mineNightFood: 10, bedReachDist: 64, woodReachDist: 24,
                        // ── task-queue migration flags (framework-v2 Phase A/B/C; all default OFF = Phase A shadow) ──
                        taskqInsert: false,   // Phase B: backlog + opportunistic tasks survive in the shadow queue
                        taskqLive: false,     // Phase C: kernelDriver dispatches the QUEUE HEAD instead of bot._commitment
                        llmGate: false };     // LLM ask-on-trigger gate (default OFF = pure instinct)
                    try {
                        if (this._decCfg && (_nowDec - (this._decCfgAt || 0) < 8000)) return this._decCfg;
                        let cfg = DEFAULTS;
                        try {
                            let raw = fs.readFileSync('bots/_supervisor/decision-config.json', 'utf8');
                            if (raw && raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);   // ★BOM-safe (memory: BOM→silent JSON.parse kill)
                            const parsed = JSON.parse(raw);
                            cfg = Object.assign({}, DEFAULTS, parsed && typeof parsed === 'object' ? parsed : {});
                        } catch (e) {
                            // ENOENT → silently use defaults; a PARSE error is a real misconfig — never swallow it (memory: BOM-kill)
                            if (e && e.code !== 'ENOENT') {
                                try { fs.appendFileSync('bots/_supervisor/events.log', `[${new Date().toISOString()}] decision-config parse FAILED (${e.message}) — using defaults\n`); } catch (_e) {}
                            }
                        }
                        this._decCfg = cfg; this._decCfgAt = _nowDec;
                        return cfg;
                    } catch (e) { return DEFAULTS; }
                };
                const cfg = readDecisionConfig();
                // pick durability budget: Σ(maxDurability − durabilityUsed) over ALL pickaxes (not the
                // effective-pick count) — the night-mine gate is about whether the TOTAL remaining pick
                // life can outlast a full night underground, so a fresh+worn pair still counts.
                let picksBudget = 0;
                try {
                    for (const it of bot.inventory.items()) {
                        if (!/_pickaxe$/.test(it.name || '')) continue;
                        const mx = it.maxDurability || 0;
                        const ud = (typeof it.durabilityUsed === 'number') ? it.durabilityUsed : 0;
                        picksBudget += Math.max(0, mx - ud);
                    }
                } catch (e) {}
                const dirtCt = counts.dirt || 0;
                // ★night-dive rations (checkpoint #8: DUSK_MINE_NIGHT bypassed d4b8d1d's day-dive
                // ration gate and took the bot to y=-29 with ZERO carried food — hp4 famine at
                // depth. Whole-night mining carries takeaway food like it carries picks.)
                const rationsCt = Object.entries(counts).filter(([n]) => /^(cooked_\w+|bread|apple|baked_potato|carrot|beef|porkchop|mutton)$/.test(n)).reduce((s, [, c]) => s + c, 0);
                // ★2026-07-06 (用户前期公式: 夜里 oracle 直奔矿): rationsCt>=2 的硬门在口粮经济
                //   未立时把整夜挖矿一票否决(实录: 满腹19满血夜宿空转)。放宽 — 满腹(>=16)且
                //   满血(>=16)可免随身口粮: 8min 夜耗 ~3-5 饱食, 上浮时仍 >=12; 且"深处饥荒"
                //   如今由灰区指挥官兜底(food<8 触发 → 吃/觅食/转移/重置), 非当年无阀 y-29 盲远征。
                // ★镐预算双档 (2026-07-06, picksBudget=150<200 夜宿空转实录): 200 档为无再造
                //   能力的盲远征校准; sufficientForUnderground 已含"备镐/野外再造"能力(312 圆石
                //   +台通路时井下随时补镐), 此时 60 耐久足够开工 — oracle 短程直采更不在话下。
                const canMineWholeNight = (picksBudget >= cfg.mineNightPickBudget || (sufficientForUnderground && picksBudget >= 60))
                    && sufficientForUnderground && food >= cfg.mineNightFood && (cobble + dirtCt) >= 4
                    && (rationsCt >= 2 || food >= 14);
                // gravity-pit trap (mirror prepNether C334): digging into a sand/red_sand/gravel column
                // collapses onto the head → suffocation. Below dy-1/dy-2 (dug) + dy+2 (drops into head gap).
                const _GRAV_DEC = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$/;
                const _gravityPitTrap = () => {
                    try {
                        const b1 = bot.blockAt(m.offset(0, -1, 0));
                        const b2 = bot.blockAt(m.offset(0, -2, 0));
                        const ab = bot.blockAt(m.offset(0, 2, 0));
                        return [b1, b2, ab].some(b => b && _GRAV_DEC.test(b.name || ''));
                    } catch (e) { return false; }
                };
                // DIG_ONE_CAP viability: ≥1 pick, OR bare-hand-diggable floor (dirt/gravel) underfoot;
                // never in a gravity column; never below y16 (deep — DIG_ONE is a shallow night-shelter).
                let _floorBareDig = false;
                try { const fb = bot.blockAt(m.offset(0, -1, 0)); _floorBareDig = !!(fb && /^(dirt|coarse_dirt|grass_block|gravel|sand|red_sand)$/.test(fb.name || '')); } catch (e) {}
                // ★T-0107 (06-30 live root): DIG_ONE_CAP 是"挖矿型庇护"(往下挖+封顶)。原 `|| _floorBareDig`
                //   (脚下 dirt/草/沙徒手可挖)让一个 PICKLESS bot 夜里也判 dig_one viable → 往下挖软土把自己
                //   埋到地表树下面(实机: 出生森林@y66 → dig_one 到 y62+capped → 天亮森林树全变"抬高+4不可达"
                //   → chopWood 全 blacklist → wood=0 bootstrap 死锁)。pickless 不能挖矿,dig_one 对它只剩
                //   "埋自己"的恶果; SEAL_FORT(原地封顶不下挖)同样安全(keepInv + 天亮树仍可达),严格更优。
                //   故 dig_one 现在要求真镐; pickless 落 SEAL_FORT。(_floorBareDig 仍用于上方 gravity-pit 语义。)
                // ★T-0043: pickless + bare-hand soft floor (not sand/gravel) also qualifies (kit_gate.digOneCapViable).
                let _floorSoft = false;
                try { const fb = bot.blockAt(m.offset(0, -1, 0)); _floorSoft = !!(fb && /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|clay|mud|moss_block|dirt_path|farmland)$/.test(fb.name || '')); } catch (e) {}
                const digOneViable = digOneCapViable({ picks, gravityPit: _gravityPitTrap(), y, softFloor: _floorSoft });   // framework/kit_gate.js
                // landmark navigation costs (manhattan-ish straight-line; bedReachCost surfaced for skills)
                const _bedLm = _nearLm('bed');
                const _bedReachCost = _bedLm ? _bedLm.dist : null;
                // ★deep-no-bed-climb (2026-07-02 13:25: a pickless bot at y=45 in a flooded cave
                // was sent to a surface bed 25 blocks up — pathfinder flailed 30s and burned the
                // kind into cooldown, three dispatches a night. A bot deep underground shelters
                // in place (DIG_ONE/SEAL both work down there); beds are a surface-dweller's plan.
                // ★P0-2 断链修 (2026-07-04 取证): 07-03T11:22 幽灵床地标清空后 _bedLm 恒 null →
                // bedAffordable 恒假 → DUSK_GO_BED 此后 0 提案 = 夜间黑洞的提案侧断链。
                // 背包带床是天然 affordable (goBedSleep 已支持就地放床): 无需地标、无需爬升门
                // (床就在手里, 不存在 deep-no-bed-climb 的 30s 寻路空转问题)。
                const _bedInPack = (() => { try { return bot.inventory.items().some(i => /_bed$/.test(i.name || '')); } catch (e) { return false; } })();
                // Absolute health is intentionally absent; actionable threat already captures the travel risk.
                const bedAffordable = (!!_bedLm && _bedLm.dist <= cfg.bedReachDist && !inDeathZone && actionable === 0
                    && (y >= 50 || _bedLm.y <= y + 8))
                    || (_bedInPack && !inDeathZone && actionable === 0);
                // FIGHT (commitToFight): a melee-able, point-blank NON-creeper threat we can win — sword
                // in hand, not boxed in (enclosed → can't kite, prefer seal). creeper is
                // excluded (it suicides on contact → the defense reflex layer kites it, not us).
                const hasSwordDec = (() => { try { return bot.inventory.items().some(i => /_sword$/.test(i.name || '')); } catch (e) { return false; } })();
                const _creeperPB = Number.isFinite(creeperDist) && creeperDist < 3.2;
                const _meleePB = Number.isFinite(closest) && closest < 3.2;
                const commitToFight = _meleePB && !_creeperPB && hasSwordDec && !(mob && mob.enclosed);
                // ── computeNightPlan(): short-circuit priority chain (user spec 2026-07-08, verbatim order):
                //    FIGHT > GO_BED(near≤15) > [SMELT_IRON·kept] > MINE_THROUGH_NIGHT > DIG_ONE_CAP(in-place|≤15b search)
                //    > GO_BED(far, DUSK-only) > SEAL_FORT(bare hold) ; non-night → NONE.
                // ★ALREADY-SAFE-UNDERGROUND: the strict picksBudget≥200 gate above is for the DUSK choice
                // "should I descend to mine all night". A bot ALREADY deep+enclosed with a pickaxe is already
                // mining safely — it must KEEP MINING, not surface-bootstrap (can't, at night) nor shelter
                // (already covered). Live fix: committed BOOTSTRAP_KIT stalled the bot at y50 all night trying
                // to reach the surface for wood; MINE_THROUGH_NIGHT here keeps it productively descending.
                const alreadyDeepEnclosed = (y < 50 || (mob && mob.enclosed)) && picks >= 1 && food > 6;
                // ★TIER LOCK-IN (T-0097, tier-relapse root-fix): if we're safely settled at stone tier with
                // BANKABLE iron but no iron pick yet, spend the night CONVERTING it (smelt → craft iron
                // pickaxe+sword+shield) instead of mining MORE loose ore. Why this must be a NIGHT decision
                // (not the day-only GET_IRON_TOOLS@47 rung): the bot mines through the night (nightPlan=
                // MINE_THROUGH_NIGHT), accumulating raw_iron it can't convert until dawn — and commitGoal
                // makes the MINE commitment sticky, so no proposal can preempt it mid-night. So raw_iron
                // rode as droppable ore until a pre-dawn death / pick-break wiped it (实锤 06-25: held
                // raw_iron×7 at night 10:40, dead 10:42, iron gone → never a persistent tier-up). Converting
                // here (1) locks banked iron into a PERSISTENT iron pickaxe (tier up, not relapse to wood),
                // and (2) yields an iron sword+shield — a big upgrade over the stone sword that keeps losing
                // to the skeleton swarms that dominate the death log. Smelt+craft are IN-PLACE (no surfacing),
                // so they're valid underground at night. Gate hard: only when SAFE (no reachable threat) and
                // the conversion is actually achievable in place — a stone+ pick to keep mining after, ≥3
                // iron (ingots, or raw_iron with fuel + a furnace-or-cobble to smelt), a table path, food
                // headroom, and not stuck (ENTOMBED/POCKET can't stand at a furnace). Sits ABOVE mining in
                // the chain (FIGHT > SMELT_IRON > MINE) — lock the iron in before grinding out more.
                const _hasIronPickDec = ((counts.iron_pickaxe || 0) + (counts.diamond_pickaxe || 0) + (counts.netherite_pickaxe || 0)) > 0;
                const _ironIngotsDec = counts.iron_ingot || 0;
                const _rawIronDec = counts.raw_iron || 0;
                // ★T-0150: 燃料与 smeltItem 同口径 (木头也是燃料, 1.5 件/个, 扣 2 原木留棍/台) — 旧口径只数煤, 无煤有木的
                //   bot 夜间永不冶炼 (19:49Z: raw_iron 10 + 原木 17 + 0 煤 → 粗铁锁在包里)。
                const _canSmeltHere = (counts.furnace || 0) >= 1 || cobble >= 8;   // smeltSafe places a carried furnace, else craft one from cobble
                const _ironConvAchievable = _ironIngotsDec >= 3 || (_rawIronDec >= 3 && smeltableUnits(counts) >= 3 && _canSmeltHere);
                const _stuckMob = /ENTOMBED|POCKET/.test(mob || '');
                // an iron pickaxe needs 2 sticks for the handle — require sticks on hand OR a plank/log
                // source to craft them, else we'd smelt the ore then stall stickless at the craft step.
                const _stickPathDec = (counts.stick || 0) >= 2 || planksMax >= 2 || logs >= 1;
                const smeltIronWarranted = !_hasIronPickDec && durablePick && _ironConvAchievable && _stickPathDec
                    && actionable === 0 && food > 6 && hasTablePath && !_stuckMob;
                // ★T-0151 先甲后钻 (监工拍板): 铁镐已到手 + 还有造得起的下一件甲 (胸>腿>盔>靴) → 夜里接着冶炼造甲,
                //   排在整夜下矿之前 (地下封闭坑里冶炼合成是安全的; keepInventory=false 无甲下深层最贵)。
                const _armorHave = [...equippedArmorNames(bot), ...Object.keys(counts).filter(k => /_(helmet|chestplate|leggings|boots|sword)$/.test(k) && counts[k] > 0), ...(counts['shield'] > 0 ? ['shield'] : [])];   // ★T-0170 含剑 (铁剑在防护序里); ★T-0229 含盾
                const _armorNightWarranted = armorNightWarranted({ hasIronPick: _hasIronPickDec, actionable, food, hasTablePath, stuckMob: _stuckMob, canSmeltHere: _canSmeltHere,
                    armorHave: _armorHave, rawIron: _rawIronDec, ingots: _ironIngotsDec, fuelUnits: smeltableUnits(counts) });   // ★T-0192 抽纯函数 (armor_gate), 不变量测试钉住
                // ── ★用户令 2026-07-08 夜间行为白名单参数 ──
                // NEAR_BED: 近床阈值 6→15 (第①项, 最高优先级); DIG_SEARCH: 挖三填一"找地"半径 (第④项).
                const NEAR_BED = 15;
                const DIG_SEARCH = 15;
                // 近床可睡(第①项, 最高优先级): bedAffordable(可达+无威胁+非深处爬升) 且 (已知床≤15格 或 背包床在近地表).
                //   背包床=零步近床(goBedSleep 就地放床睡), 归"近"; 但只在【近地表 y>=50】归最高优 —— 深处(y<50)带镐的
                //   矿工不该被一张背包床拽出整夜下矿(alreadyDeepEnclosed 铁律), 深处背包床改由下方"兜底放床睡"(在挖矿/挖三填一之下)接管.
                const nearBed = bedAffordable && ((_bedLm && Number.isFinite(_bedLm.dist) && _bedLm.dist <= NEAR_BED) || (_bedInPack && y >= 50));
                // ★挖三填一"15格找地"(第④项): 就地不可挖(重力柱/含水落点)但半径内有"可挖三填一的地面"时, relocate 去挖.
                //   由近及远环扫, 命中即停 (返回 true 后由执行层 nightShelter relocate 同参数走位再挖). 材料按镐分档:
                //   徒手→只认软土; 有镐→石系也算. 排除 sand/gravel 重力柱 (digOneCapOne 会拒) + y≤16 (dig_one 是浅层夜庇护).
                //   仅在链子走到挖三填一档才调用 (lazy, 见 computeNightPlan), 省每 tick 全扫开销.
                const _hasDiggableGroundWithin = (R) => {
                    try {
                        const hasPickNow = picks >= 1;
                        for (let r = 1; r <= R; r++) {
                            for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
                                if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;   // 只扫第 r 环
                                for (const dy of [0, -1, 1]) {
                                    const feet = bot.blockAt(m.offset(dx, dy, dz));
                                    if (!(feet && feet.boundingBox === 'empty')) continue;
                                    const head = bot.blockAt(m.offset(dx, dy + 1, dz));
                                    if (!(head && head.boundingBox === 'empty')) continue;
                                    const floor = bot.blockAt(m.offset(dx, dy - 1, dz));
                                    if (!(floor && floor.boundingBox === 'block')) continue;
                                    if ((m.y + dy - 1) <= 16) continue;   // dig_one 是浅层夜庇护, 不在深处
                                    const fn = floor.name || '';
                                    if (/^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$/.test(fn)) continue;   // 重力柱, digOneCapOne 会拒
                                    const soft = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|clay|mud|moss_block|dirt_path|farmland)$/.test(fn);
                                    const stone = /(stone|deepslate|tuff|andesite|diorite|granite|cobbled|blackstone|basalt|calcite|dripstone|_ore$)/.test(fn);
                                    if (soft || (stone && hasPickNow)) return true;
                                }
                            }
                        }
                    } catch (e) {}
                    return false;
                };
                const computeNightPlan = () => {
                    if (phase !== 'dusk' && phase !== 'night') return { decision: 'NONE' };
                    // (0) 贴脸能打的怪 → 让位常驻防御反射 (只是"本 tick 不派夜间任务"的协调, 不新增行为; self_defense 反射另在别处常驻).
                    if (commitToFight) return { decision: 'FIGHT', reason: `point-blank melee d=${Number.isFinite(closest) ? closest.toFixed(1) : '?'}` };
                    // ── 用户令 2026-07-08 夜间行为白名单 (有优先级): 近床(≤15) > [炼铁·保留] > 下矿 > 挖三填一(就地|≤15格找地) > 黄昏远床 > 裸hold ──
                    // ★T-0180 (监工: T-0185 推广到整条链): 链写成候选数组, pickFirstNotCooled 挑第一个"条件成立且 kind 未在派发冷却"的档 —
                    //   否则某档冷却时决策仍返它 → 提案被冷却过滤 → 整夜无夜计划。条件保持懒求值 (冷却档的扫描不跑)。链序/条件/理由与原链一致。
                    // ★监工加急#6 (18:26:50Z 实录: hp=1 夜链选 MINE_THROUGH_NIGHT → mineDiamonds): 下矿门同口径 hp<10 关 —
                    //   回落到挖三填一封闭; 否则提案端剔掉夜挖后夜里无提案 = 站在外面过夜。
                    const _hpOkForNightMine = !Number.isFinite(bot.health) || bot.health >= DESCENT_MIN_HP;
                    return pickFirstNotCooled([
                        // ① 近床(≤15格, 寻路可达, 可睡)或近地表背包床 → 睡到天亮. 最高优先级 (原 ≤6 → 15). 睡觉直接跳过夜险+断粮死环.
                        { decision: 'GO_BED', when: nearBed,
                          build: () => ({ decision: 'GO_BED', reason: (_bedLm && Number.isFinite(_bedLm.dist) && _bedLm.dist <= NEAR_BED) ? `bed ${_bedLm.dist}b ≤${NEAR_BED} — sleep to dawn (highest priority)` : 'bed in pack — place & sleep (near, zero-walk)', target: _bedLm }) },
                        // ★炼铁保留 (用户令 2026-07-08: 夜间炼铁/升级铁装保留). 仍排在下矿之上 (T-0097: 先把囤铁锁成铁镐/剑/盾, 再多挖).
                        { decision: 'SMELT_IRON', when: smeltIronWarranted,
                          build: () => ({ decision: 'SMELT_IRON', reason: `${_ironIngotsDec >= 3 ? _ironIngotsDec + ' ingots' : _rawIronDec + ' raw_iron'} + no iron pick — lock in iron tier (persistent + iron sword/shield)`, targetY: y }) },
                        { decision: 'SMELT_IRON', when: _armorNightWarranted,
                          build: () => ({ decision: 'SMELT_IRON', reason: `armor before diamonds: iron pick + ${_rawIronDec + _ironIngotsDec} iron → craft protection-first & wear (T-0151)`, targetY: y }) },
                        // ★T-0175 (监工, 第十四夜实录 -15,63,11: 2 木镐 + 8 板 + 3 原木整夜 DIG_ONE_CAP 零产出): 木镐预算 ~118 < 200 夜挖门。
                        //   人类: 坑底往下挖几格拿圆石, 用木板现做台, 当场造石镐(+石剑), 整夜靠石镐挖。
                        //   无怪 + 不在重力柱上 + 非封死 + 血/食够 (同夜挖门) 才做。(T-0185 冷却回落由 pickFirstNotCooled 统一管)
                        // ★T-0196 (00:26:40-00:27:40Z 实录: 6 圆石 + 2 木镐 + 18 木料, 木镐+可再造让整夜下矿先成立 → 拿木镐去挖, 石镐始终没造):
                        //   排到整夜下矿之前 — 先花几秒升石镐再挖 (有圆石当场造, 没有就下挖几格取); 已有石镐+ 则 !durablePick 不成立, 不影响。
                        { decision: 'STONE_BOOTSTRAP',
                          when: () => !durablePick && picks >= 1 && hasTablePath && _hpOkForNightMine && food > 6 && actionable === 0
                              && y > 20 && !/ENTOMBED|SEALED/.test(mob || '') && !_gravityPitTrap(),
                          build: () => ({ decision: 'STONE_BOOTSTRAP', reason: `wood picks only (budget ${picksBudget}) — dig down for cobble, craft stone pick+sword in place, then mine the night`, targetY: Math.max(17, y - 6) }) },
                        // ② 镐(资源)充足 → 整夜下矿.
                        { decision: 'MINE_THROUGH_NIGHT', when: canMineWholeNight && _hpOkForNightMine,
                          build: () => ({ decision: 'MINE_THROUGH_NIGHT', reason: `pickBudget=${picksBudget}>=${cfg.mineNightPickBudget}`, targetY: 12 }) },
                        { decision: 'MINE_THROUGH_NIGHT', when: alreadyDeepEnclosed && _hpOkForNightMine,
                          build: () => ({ decision: 'MINE_THROUGH_NIGHT', reason: `already deep/enclosed y=${y} pick=${picks} — keep mining, don't surface-bootstrap`, targetY: 12 }) },
                        // ③④ 挖三填一: 就地可挖(digOneViable), 或 ≤15格内有"可挖三填一的地面"(执行层 nightShelter relocate 去挖). 排在【黄昏远床之上】(用户令顺序).
                        //     lazy 扫描: 只在链子走到这里(近床/炼铁/下矿都没命中)时才扫, 命中即停. 硬门 picks>=1 卡在 when 里(不在扫描函数内) —
                        //     §7.3 红线: 无镐 bot 走 dig_one 会徒手挖软土把自己埋到树底 → 天亮树抬高不可达 → wood=0 bootstrap 死锁. 与 digOneViable 同守卫.
                        // ★T-0043: the ≤15b ground search already filters soft-only when pickless — no separate pick gate.
                        { decision: 'DIG_ONE_CAP', when: () => digOneViable || (y > 16 && _hasDiggableGroundWithin(DIG_SEARCH)),
                          build: () => ({ decision: 'DIG_ONE_CAP', reason: digOneViable ? `dig-one shelter y=${y}` : `dig-one via ≤${DIG_SEARCH}b ground search` }) },
                        // 背包床兜底: 深处/够不到别的但背包里【有床】→ 就地放床睡 (零步无跋涉, 不受第⑤项"仅黄昏"限 —— 那是给"走去远床"的跋涉风险设的).
                        //   排在下矿/挖三填一【之下】(深处矿工先挖), 黄昏远床【之上】(就地放床比走去远床更安全). 近地表背包床已在上面 nearBed 走最高优.
                        { decision: 'GO_BED', when: _bedInPack && bedAffordable,
                          build: () => ({ decision: 'GO_BED', reason: 'pack bed — place & sleep in place (zero-walk, last resort before dusk-travel/hold)', target: _bedLm }) },
                        // ⑤ 黄昏才前往"远床"(>15格, ≤${cfg.bedReachDist}): 趁天光去更远的已知床 (用户令: 黄昏可去更远找床). 深夜【绝不】奔远床 (跨图风筝死环). 最低优先.
                        { decision: 'GO_BED', when: phase === 'dusk' && bedAffordable,
                          build: () => ({ decision: 'GO_BED', reason: `dusk far bed@${_bedReachCost}b (>${NEAR_BED}, dusk-only)`, target: _bedLm }) },
                        // ★SURFACE WALL-BOX ("seal"/封箱) 仍禁用 — 用户令 2026-07-07 维持 + 07-08 复述"shelter机制临时禁用" (docs/shelter-mechanism-disabled.md).
                        //   终兜底照旧返回 SEAL_FORT (勿改 NONE / 勿盲转 DIG_ONE_CAP — 见红线; 冷却也照返, terminal):
                        //     • SEAL_FORT@91 必须压过白天 BOOTSTRAP_KIT@90 (world_model §night switch), 否则无镐/无床 bot 夜里没提案 → 黑灯砍树;
                        //     • unstuck 抑制门 (~modes.js:2802) 认 NIGHT_SEAL 提交, 阻止看门狗把 bot 从 hold 里拖出去。
                        //   执行层 nightShelter('seal') 不砌墙 = 原地【裸 hold】(站住/饿了吃/挨打即让位 self-defense 反射)。
                        //   挖三填一(③④) 已优先且带 15 格找地, 这里只剩"无镐/无软土可迁/无床"的物理下限 (§7 已知并接受的 stranding gap).
                        { decision: 'SEAL_FORT', terminal: true,
                          build: () => ({ decision: 'SEAL_FORT', reason: 'hold in place — surface wall-box disabled (dig_one preferred when viable)' }) },
                    ], bot._kindCooldownUntil);
                };
                const nightPlan = computeNightPlan();
                // ── computeOpening(): bootstrap-phase intent (SCOUT/WOOD_BUFFER/VILLAGE_HARVEST/DONE).
                const woodUnits = Math.floor(((planksMax || 0) + (logs || 0)) / 4);
                let bootstrapDone = false;
                try { bootstrapDone = (typeof isBootstrapDone === 'function') ? !!isBootstrapDone(bot) : (sufficientForUnderground && foodSufficient); }
                catch (e) { bootstrapDone = sufficientForUnderground && foodSufficient; }
                // ★T-0055: opening decisions must use a REACHABLE tree, not just the nearest visible one.
                //   _woodLmReach applies the y-band reachability proxy (base y within step-up/dig-down range
                //   of our standing level, mirror of migrate.js:226: below 6 / above 2). _woodLm (no band)
                //   is kept for telemetry only so the snapshot can still show "a tree exists nearby" even
                //   when it's out of reach. The WOOD_BUFFER/SCOUT gates below key off _woodLmReach so a
                //   plateau-top / water-far-side trunk no longer flips _woodKnownReach=true (the
                //   WOOD_BUFFER ↔ chop-fail thrash root).
                const _woodLmAny = _nearLm('wood');
                const _woodLmReach = _nearLm('wood', { below: 6, above: 2 });
                const _woodLm = _woodLmReach || _woodLmAny;   // prefer a reachable tree as the WOOD_BUFFER target
                const _villLm = _nearLm('village');
                const _woodKnownReach = !!_woodLmReach && _woodLmReach.dist <= cfg.woodReachDist;
                const computeOpening = () => {
                    if (bootstrapDone) return { phase: 'DONE', need: null, woodTarget: null, villageTarget: null, woodUnits };
                    const day = phase === 'day';
                    // VILLAGE_HARVEST: a near, known village we haven't urgently-kit-gated away from.
                    // ★ANTI-FREEZE (T-villageHarvest pin): skip while a fresh harvest cooldown is set —
                    // villageHarvest stamps bot._villageHarvestCooldownUntil after each pass, so an
                    // EXHAUSTED/empty village doesn't keep re-proposing → no-op re-dispatch → frozen.
                    const _villCooldown = (() => { try { return Date.now() < (bot._villageHarvestCooldownUntil || 0); } catch (e) { return false; } })();
                    if (_villLm && _villLm.dist < 32 && !_villCooldown && !(picks === 0 && woodUnits < 1)) {
                        return { phase: 'VILLAGE_HARVEST', need: 'village', woodTarget: _woodLm, villageTarget: _villLm, woodUnits };
                    }
                    // WOOD_BUFFER: wood is known/reachable but we're short of the buffer → go top it up.
                    if (woodUnits < cfg.woodBuffer && _woodKnownReach) {
                        return { phase: 'WOOD_BUFFER', need: 'wood', woodTarget: _woodLm, villageTarget: _villLm, woodUnits };
                    }
                    // SCOUT: bare, daylight, on the surface, no known reachable wood/village → go explore.
                    if (day && y >= 55 && !_woodKnownReach && !(_villLm && _villLm.dist < 32)) {
                        const need = (!_woodLm && !_villLm) ? 'both' : (!_woodLm ? 'wood' : 'village');
                        return { phase: 'SCOUT', need, woodTarget: _woodLm, villageTarget: _villLm, woodUnits };
                    }
                    // default while bootstrapping but conditions for an explicit phase aren't met
                    return { phase: woodUnits < cfg.woodBuffer ? 'WOOD_BUFFER' : 'DONE', need: woodUnits < cfg.woodBuffer ? 'wood' : null, woodTarget: _woodLm, villageTarget: _villLm, woodUnits };
                };
                const opening = computeOpening();
                // ── ★ORACLE (2026-07-05 用户授权信息级全图挂): oracle-daemon.mjs 经 RCON 只读
                //    /locate 滚动写 oracle.json (当前维度最近 village/ruined_portal/fortress/bastion
                //    + 静态 seed/stronghold)。这里挂成 bot._world.oracle 一等字段, 提案层/技能层
                //    统一消费。严格 fail-closed: 过 TTL/跨世界快照直接丢弃；文件 IO 在后台 promise
                //    中刷新，world-model/WS tick 永不做同步磁盘读取。
                const _oracleWorld = readJsonCachedNonBlocking('bots/_supervisor/world-id.json', 5000);
                const _oraclePending = readJsonCachedNonBlocking('bots/_supervisor/oracle-world-pending.json', 1000);
                const _oracleBlocked = !!(_oraclePending && Number.isFinite(_oraclePending.expiresAt) && now < _oraclePending.expiresAt);
                const _oracleRaw = readJsonCachedNonBlocking('bots/_supervisor/oracle.json', 10000);
                const _oracle = !_oracleBlocked && oracleSnapshotUsable(_oracleRaw, _oracleWorld, 90000)
                    ? Object.assign({}, _oracleRaw, { fresh: true }) : null;
                // ── ★FARM 锚点 (2026-07-05 用户四连问: 农场坐标持久化): wheatFarm 写 farm.json,
                //    这里挂 w.farm 供提案层熟期巡逻 (种子播完=0 时收获巡逻分支的依据)。──
                const _farm = readJsonCachedNonBlocking('bots/_supervisor/farm.json', 10000);
                // ── ★ORE ORACLE (2026-07-05 用户令2: 全图挂锁定最近钻石): ore-oracle.mjs 离线扫
                //    region 文件 → oracle-ores.json → 挂 w.oracleOres, mineDiamonds 直奔坐标。──
                const _oreRaw = readJsonCachedNonBlocking('bots/_supervisor/oracle-ores.json', 5000);
                const _oracleOres = !_oracleBlocked && oracleSnapshotUsable(_oreRaw, _oracleWorld, 120000) ? _oreRaw : null;
                bot._world = {
                    ts: now,
                    time: { tod, phase, isDay: !isNight && !isDusk },
                    pos: { x: Math.round(p.x), y, z: Math.round(p.z), depthBand },
                    mobility: { state: mob.state, enclosed: !!mob.enclosed, exits: mob.exits || [] },
                    vitals: { hp, food, canRegen, armor },
                    threat: { hostiles, closest: Number.isFinite(closest) ? +closest.toFixed(1) : null, creeperDist: Number.isFinite(creeperDist) ? +creeperDist.toFixed(1) : null, phantomNear, swarm, actionable, takingDamage },
                    cover: { overhead, coverReal },
                    kit: { picks, pickTier: tierName[bestTier] || 'none', hasTablePath, foodSufficient, cobbleBuffer: cobble, torches, sufficientForUnderground, picksBudget, canMineWholeNight },
                    migration,
                    surfaceGate: { mode: gateMode, allowSurface, reason: gateReason, decidedBy, until: gateUntil },
                    recommendation: { action, reason: gateReason },
                    nightPlan,   // ★framework-v2 deterministic night decision (FIGHT/MINE_THROUGH_NIGHT/GO_BED/DIG_ONE_CAP/SEAL_FORT/NONE)
                    opening,     // ★framework-v2 deterministic opening intent (SCOUT/WOOD_BUFFER/VILLAGE_HARVEST/DONE)
                    landmarks: { bed: _bedLm, village: _villLm, wood: _woodLmAny, woodReach: _woodLmReach, woodKnownReach: _woodKnownReach, crops: _nearLm('crops'), chest: _nearLm('chest'), animal: _nearLm('animal'), ore: _nearLm('ore'), trader: _nearLm('trader'), bedReachCost: _bedReachCost, counts: _lmCounts },   // ★C328 resource memory (multi-kind + Phase B ore/trader); ★T-0055 wood split into wood(any, telemetry) vs woodReach(y-band reachable, decision)
                    oracle: _oracle,   // ★全知情报 (oracle-daemon → oracle.json → 这里; null=daemon 未跑/无数据, fresh=false=陈旧)
                    farm: _farm,       // ★农场锚点 (wheatFarm → farm.json; {x,y,z,sownAt} — 熟期巡逻依据)
                    oracleOres: _oracleOres,   // ★矿石先知 (ore-oracle region 扫描; {ts,diamonds:[{x,y,z}..]} — mineDiamonds 直奔)
                };
                // ── S4.1/4.3 COMMITMENT (decision-speed / don't-yo-yo, user #1): compute the
                //    sticky committed goal as a world-model OUTPUT so ALL layers read it (the
                //    blueprint's "world model propose → layers consume"). commitGoal holds the
                //    goal until done; skills (feedUp/forageExplore) read bot._commitment and
                //    defer while BOOTSTRAP_KIT is committed (the suppress hooks). No kernel
                //    takeover needed — this runs in the always-on world_model mode. ──
                // ★_nightSeq — monotonic night counter, +1 on the day→dusk edge. AUTHORITATIVE night
                //   clock for the task-queue trigger lifecycle: bot.time.timeOfDay wraps to 0 each dawn
                //   so it CANNOT key "once-per-night/next-night-independent" episodes (design §3.1).
                try {
                    const _ph = bot._world.time.phase;
                    if (bot._lastPhaseSeen === 'day' && _ph === 'dusk') bot._nightSeq = (bot._nightSeq | 0) + 1;
                    bot._lastPhaseSeen = _ph;
                } catch (e) {}
                try {
                    if (!this._fw) this._fw = await import('./framework/index.js');
                    const props = this._fw.proposeTasks(bot._world, bot);
                    const committed = this._fw.commitGoal(bot, props, bot._world);   // mutates bot._commitment (authoritative Phase A/B)
                    bot._world.commitment = committed ? { kind: committed.kind, skill: committed.skill, rationale: committed.rationale, preemptedFrom: committed.preemptedFrom || null } : null;
                    // ── TASK QUEUE (framework-v2 Phase A/B, design docs/framework-v2-task-queue.md) ──
                    //   Build the queue from the SAME proposals. SHADOW (taskqLive=false): commitGoal stays
                    //   authoritative (wrote bot._commitment above); commitQueue only fills bot._taskQueue +
                    //   the head it computes is logged for PARITY (kernel._shadowObserve). taskqInsert lets
                    //   the backlog + opportunistic tasks survive in the shadow queue. taskqLive (Phase C,
                    //   default OFF) hands dispatch to the queue head (overwrites bot._commitment). Flags via
                    //   decision-config.json → flip needs only a watchdog-restart, no code redeploy.
                    try {
                        const taskqLive = !!(cfg && cfg.taskqLive);
                        const taskqInsert = !!(cfg && cfg.taskqInsert);
                        this._fw.commitQueue(bot, props, bot._world, { live: taskqLive, insert: taskqInsert });
                        // ── Phase B OPPORTUNISTIC INSERTION (design §5; gated by taskqInsert, default OFF) ──
                        //   Splices opportunistic tasks (ore/trader/village/animal/wheat-farm) into the
                        //   queue. ALL ≤87 (under the survival chain). Behind the flag = zero behaviour
                        //   change until flipped; until taskqLive, these live in the SHADOW queue only.
                        if (taskqInsert && this._fw.spliceOpportunistic) try {
                            const Wd = bot._world, lm = Wd.landmarks || {}, mb = Wd.mobility || {};
                            const globalOk = !/ENTOMBED|POCKET|MAROONED|SEALED|SWIM/.test(mb.state || '')
                                && now >= (bot._recoveryVentureUntil || 0);
                            const isNightNowB = Wd.time.phase === 'dusk' || Wd.time.phase === 'night';
                            const emergNow = (Wd.vitals.food <= 4) || (Wd.migration && Wd.migration.inDeathZone);
                            const fresh = (set, key) => { bot[set] = bot[set] || {}; return now >= (bot[set][key] || 0); };
                            const stamp = (set, key, ttl) => { bot[set] = bot[set] || {}; bot[set][key] = now + ttl; };
                            // ★OPP cond builder (fixes the unreachable-ore no-op FREEZE: live -38,73 pinned 450s
                            //   while collectBlock re-dispatched on iron@y58 it couldn't reach). The old conds
                            //   checked the NEAREST landmark (so any ore nearby kept a DEAD task alive). This
                            //   checks (a) a hard TTL — a stuck opp task auto-expires, the _oppXSeen cooldown
                            //   then blocks re-insert, so a no-op can't freeze the bot past ttlMs; and (b) the
                            //   bot's distance to THIS task's OWN locus — drop once we've moved away / mined it out.
                            const condFor = (loc, dropDist, ttlMs) => { const exp = now + ttlMs, lx = loc.x, ly = loc.y, lz = loc.z; return (w, b) => { try { if (Date.now() > exp) return false; const p = b.entity.position; return Math.hypot(p.x - lx, p.y - ly, p.z - lz) <= dropDist; } catch (e) { return false; } }; };
                            const C = counts || {};
                            const meatStock = (C.cooked_beef || 0) + (C.cooked_porkchop || 0) + (C.cooked_mutton || 0) + (C.cooked_chicken || 0) + (C.bread || 0);
                            if (globalOk) {
                                // #4 TRADER → kill for lead @87 head (毫不犹豫). night only if point-blank.
                                const tr = lm.trader;
                                if (tr && tr.dist <= 24 && (!isNightNowB || tr.dist <= 4)) {
                                    const k = `tr@${tr.x},${tr.y},${tr.z}`;
                                    if (fresh('_oppTraderSeen', k)) { this._fw.spliceOpportunistic(bot, { kind: 'OPP_TRADER_LEAD', priority: 87, position: 'head', skill: 'attackNearest', args: [tr.meta || 'wandering_trader', true], locus: tr, rationale: '毫不犹豫杀流浪商人取栓绳', lifecycle: 'encounter', cond: condFor(tr, 28, 45000) }); stamp('_oppTraderSeen', k, 7200000); }
                                }
                                // #1 ORE → mine vein @86 (diamond head / iron priority). pick-tier hard gate.
                                const ore = lm.ore;
                                // ★dist≤8 (was 16): only fire when the bot is RIGHT AT the vein (genuinely passing
                                //   it underground), so collectBlock can actually reach it — a far/buried ore the
                                //   bot can't tunnel to was the no-op-freeze source. condFor drops at >12 / 45s TTL.
                                if (ore && ore.dist <= 8 && this._fw.pickTierSatisfies(bot, ore.meta) && !emergNow) {
                                    const isDia = /diamond/.test(ore.meta || '');
                                    const ironNightOk = !isNightNowB || ((Wd.kit && Wd.kit.picks >= 1) && (y < 50 || mb.enclosed));
                                    if (isDia || ironNightOk) { const k = `or@${ore.x},${ore.y},${ore.z}`; if (fresh('_oppOreSeen', k)) { this._fw.spliceOpportunistic(bot, { kind: 'OPP_MINE_VEIN_ORE', priority: 86, position: isDia ? 'head' : 'priority', skill: 'collectBlock', args: [ore.meta, 64, null, true], locus: ore, rationale: `路过${ore.meta}矿脉立即挖`, lifecycle: 'node', cond: condFor(ore, 12, 45000) }); stamp('_oppOreSeen', k, 1800000); } }
                                }
                                // #2 VILLAGE → seize (always wheat) @76 before-current. day, non-emergency, cooldown, no-pick/no-wood guard.
                                // ★vil.y>=55 + age<15s + bot near-surface: village landmarks PERSIST (navigation anchors,
                                //   not transient-filtered), so 554 accumulated entries include BOGUS/stale ones — a y21
                                //   "village" (mis-scanned / never re-seen) made villageHarvest no-op-freeze the bot deep
                                //   underground. Require a SURFACE village (y>=55) that was FRESHLY re-seen (age<15s = the
                                //   bot is actually at a live village now) AND the bot itself near-surface.
                                const vil = lm.village;
                                if (vil && vil.dist < 32 && vil.y >= 55 && (vil.age || 0) < 15000 && y >= 50 && !isNightNowB && !emergNow && now >= (bot._villageHarvestCooldownUntil || 0) && !(((Wd.kit && Wd.kit.picks) || 0) === 0 && woodUnits < 1)) {
                                    this._fw.spliceOpportunistic(bot, { kind: 'OPP_SEIZE_VILLAGE', priority: 76, position: 'before-current', skill: 'villageHarvest', args: [{ priorityCrop: 'wheat' }], locus: vil, rationale: '路过村庄夺取(永远囤小麦)', lifecycle: 'encounter', cond: condFor(vil, 34, 30000) });
                                }
                                // #3 ANIMAL → cost/benefit → push-current or tail. day-gated.
                                const an = lm.animal;
                                if (an && an.dist <= 24 && !isNightNowB && !emergNow) {
                                    const fd = Wd.vitals.food, sheep = /sheep/.test(an.meta || '');
                                    const benefit = (fd <= 6 ? 100 : fd < 12 ? 50 : 20) * (meatStock < 4 ? 1.0 : 0.3) + (sheep && !lm.bed ? 60 : 0);
                                    const cost = an.dist * 2 + ((Wd.threat.actionable | 0) > 0 ? 40 : 0);
                                    const score = benefit - cost;
                                    if (score > 0) { const k = `an@${Math.round(an.x)},${Math.round(an.z)}`; if (fresh('_oppHuntSeen', k)) { const pri = Math.max(30, Math.min(72, Math.round(30 + score))); const cur = bot._commitment; const pushable = cur && pri > 50 && !/^(NIGHT_|DUSK_|HOLD|GET_FOOD|MIGRATE|OPP_MINE)/.test(cur.kind || ''); this._fw.spliceOpportunistic(bot, { kind: 'OPP_HUNT_ANIMAL', priority: pri, position: pushable ? 'before-current' : 'tail', skill: 'attackNearest', args: [(an.meta || 'cow').replace(/[^a-z_]/g, ''), true], locus: an, rationale: `猎${an.meta}(score=${Math.round(score)})`, lifecycle: 'encounter', cond: condFor(an, 28, 30000) }); stamp('_oppHuntSeen', k, 300000); } }
                                }
                                // #5 WHEAT FARM → @40 tail. bedKnown + day + safe + breadStock<dynamicTarget + cooldown.
                                if (lm.bed && !isNightNowB && !emergNow && now >= (bot._wheatFarmCooldownUntil || 0)) {
                                    const target = this._fw.dynamicBreadTarget(bot, Wd);
                                    if ((C.bread || 0) < target) { this._fw.spliceOpportunistic(bot, { kind: 'OPP_WHEAT_FARM', priority: 40, position: 'tail', skill: 'wheatFarm', args: [{ breadTarget: target }], locus: lm.bed, rationale: `种麦烤面包到${target}`, lifecycle: 'persistent-recurring', cond: condFor(lm.bed, 99999, 120000) }); }
                                }
                            }
                        } catch (eo) {}
                    } catch (e2) {}
                } catch (e) {}
                // ★C331 (用户 architecture directive): GO-TO-BED-SLEEP as an INSTINCT under the
                // execute-first / ask-LLM / veto-suppress-for-cycle contract (framework instinct.runInstinct).
                // "去村庄睡觉是本能,本能总是先触发执行,再在执行过程中询问llm,如果llm否决了,本周期内不再触发。"
                // Sleeping at a KNOWN bed/village (C328 landmark memory) is a reflex that ACTS first; the
                // LLM may veto (via !vetoInstinct), which suppresses it for this trigger episode (this night).
                try {
                    if (this._fw && this._fw.instinct && this._fw.instinct.runInstinct) {
                        if (!this._goSleepInstinct) this._goSleepInstinct = {
                            name: 'go_to_bed_sleep', priority: 60,
                            // ★T-0284 (death #56): yields to ANY live kernel commitment (was only DUSK_MINE_NIGHT/DUSK_GO_BED/NIGHT_DIG_ONE/
                            //   NIGHT_SEAL — NIGHT_SMELT_IRON slipped through and the instinct ran a 272b goto over smeltSafe), never when
                            //   hurt/healing, never >64b; the 07-02 yield-to-night-plan and 07-08 near/far rules are kept (framework/sleep_instinct.js).
                            test: (w, b) => goSleepInstinctEligible(w, b),
                            // ★T-0290: travelling instinct — runInstinct enforces the shared guard (instinct_travel.js) and runs the act under
                            //   the hurt/commitment watcher (c.hurt): a fall/hit or the kernel committing meanwhile halts the walk now
                            travels: true,
                            travelDist: (w) => sleepTargetDist(w),
                            onHalt: (h0, h1, why) => { try { bot._bedSleepFailAt = Date.now(); fs.appendFileSync('bots/_supervisor/instinct.log', `[${new Date().toISOString()}] [本能] go_to_bed_sleep 途中${why ? '让位 ' + why : '受伤'} hp ${h0}→${h1} — 停止赶路 (T-0284/T-0290)\n`); } catch (e) {} },
                            act: async (w, b, c) => {
                                const lm = (w && w.landmarks) || {}; const tgt = lm.bed || lm.village; if (!tgt) return;
                                const hp = b.entity.position;
                                if (Math.hypot(hp.x - tgt.x, hp.z - tgt.z) > 2.5 && !b.interrupt_code) {
                                    try { await c.skills.goToPosition(b, tgt.x, tgt.y, tgt.z, 2); } catch (e) {}
                                    if (c.hurt && c.hurt.fired()) return;
                                }
                                if (b.interrupt_code) return;
                                const bed = b.findBlock({ matching: (bl) => bl && /_bed$/.test(bl.name || ''), maxDistance: 6 });
                                if (bed && w.time && w.time.phase === 'night' && b.entity.position.distanceTo(bed.position) <= 2.6) {
                                    try { await b.sleep(bed); } catch (e) { try { b._bedSleepFailAt = Date.now(); } catch (e2) {} }
                                } else if (w.time && w.time.phase === 'night') {
                                    // Walked there at night and no usable bed within reach — memo so the
                                    // instinct doesn't re-drag the bot here every few seconds.
                                    try { b._bedSleepFailAt = Date.now(); } catch (e2) {}
                                }
                            },
                            askLLM: async (w, b, c) => { try { c.notify && c.notify('[本能] 去睡觉执行中:夜间往已知床/村庄睡(跳过危险夜)。如不该睡(关键作业中)请否决: !vetoInstinct("go_to_bed_sleep")'); } catch (e) {} return { veto: false }; },
                        };
                        this._fw.instinct.runInstinct(bot, this._goSleepInstinct, bot._world, {
                            skills,
                            // ★SILENT notify (用户: "LLM全程不出声 / s4先不管"): the ask-LLM half of the
                            // mechanism is WIRED but DORMANT — it logs the veto-request to a file instead
                            // of openChat (no bot speech, no LLM invocation yet). When S4 turns the LLM on,
                            // route this to the kernel/prompter; for now the instinct just executes (纯本能)
                            // and the !vetoInstinct command stays available for when the LLM is live.
                            notify: (m) => { try { fs.appendFileSync('bots/_supervisor/instinct.log', `[${new Date().toISOString()}] ${m}\n`); } catch (e) {} },
                            interrupt: () => { try { bot.interrupt_code = true; } catch (e) {} },
                        });
                    }
                } catch (e) {}
                if (now - this.lastWrite >= 2000) {
                    this.lastWrite = now;
                    try { fs.writeFileSync('bots/_supervisor/world_model.json', JSON.stringify(bot._world)); } catch (e) {}
                }
            } catch (e) {}
        }
    },
    {
        name: 'bare_stone_alarm',
        description: 'Alert the supervisor the moment the bot digs stone bare-handed.',
        interrupts: [],
        on: true,
        active: false,
        always: true,   // pure observer
        lastAlert: 0,
        update: async function (agent) {
            // 用户实拍怒斥"你见过哪个人类玩家这样挖石头的?" — bare-hand stone digging is
            // 5-10x slower AND drops nothing, so it's ALWAYS a planning bug upstream
            // (lost pick + material-blind dig call). Alert instantly via ALERTS.txt (the
            // [ALERT] monitor tails it) so the supervisor sees the state within seconds,
            // with position + target so the offending code path can be hunted down.
            const bot = agent.bot;
            const tgt = bot.targetDigBlock;
            if (!tgt || !tgt.name) return;
            const held = bot.heldItem;
            if (held && /_pickaxe$/.test(held.name)) return;
            if (!/stone|deepslate|andesite|diorite|granite|tuff|_ore$|obsidian|cobble/.test(tgt.name)) return;
            if (bot._plannedNoPickStoneUntil && Date.now() < bot._plannedNoPickStoneUntil) return;
            // REGIONAL dedupe: a legit NOPICK climb chews stone for many minutes in one
            // area — per-block 30s dedupe pushed 5+ alerts per climb (pure noise once
            // the supervisor knows). One alert per ~16-block region per 10 minutes; a
            // NEW region still alerts immediately (that's the signal that matters).
            const rk = `${Math.round(tgt.position.x / 16)},${Math.round(tgt.position.z / 16)}`;
            if (!this.regions) this.regions = {};
            if (this.regions[rk] && Date.now() - this.regions[rk] < 600000) return;
            this.regions[rk] = Date.now();
            this.lastAlert = Date.now();
            try { bot.interrupt_code = true; } catch (e) {}
            try { bot._chopGen = (bot._chopGen || 0) + 1; } catch (e) {}
            try { bot._supervisorCancelAt = Date.now(); } catch (e) {}
            try { bot.pathfinder && bot.pathfinder.stop(); } catch (e) {}
            try { bot.clearControlStates(); } catch (e) {}
            try {
                const p = bot.entity.position;
                fs.appendFileSync('ALERTS.txt',
                    `[${new Date().toISOString()}] BARE-HAND STONE DIG: ${tgt.name} @${tgt.position.x},${tgt.position.y},${tgt.position.z} held=${held ? held.name : 'empty'} botY=${Math.floor(p.y)}\n`);
            } catch (e) {}
        }
    },
    {
        name: 'tool_keeper',
        description: 'Watch held tool durability every few seconds; craft a spare BEFORE it snaps.',
        // 'all': same scheduler trap as the combat blackbox — with interrupts:[] this mode
        // NEVER ran while a sticky skill was executing (the agent is never idle), so both
        // pickaxes ground to dust mid-dig with 200 cobblestone in the bag (01:34, deaths
        // stayed 261 but kit hit zero). It must be allowed to interrupt: a 2s craft pause
        // every ~250 dig-uses is exactly what a human does mid-mining.
        interrupts: ['all'],
        on: true,
        active: false,
        last_check: 0,
        update: async function (agent) {
            // ★人类的耐久感是 TICK 级反射,不是任务边界策略 (用户怒斥"连看耐久度都没有"——
            // 备镐规则确实写过,但挂在 prepNether 边界,镐总在边界之间的长挖掘里磨断,检查
            // 永远慢半拍,且查时常没料。人类每挥几下瞄一眼耐久条 → 放①层,5s一查,磨损>80%
            // 且无健康同类备件 → 用随身料(圆石+棍+手持工作台)当场补造,2秒换不死一把镐)。
            const bot = agent.bot;
            if (Date.now() - this.last_check < 5000) return;
            this.last_check = Date.now();
            const held = bot.heldItem;
            if (!held || !/_pickaxe$|_axe$|_shovel$/.test(held.name)) return;
            const max = held.maxDurability || 0;
            const used = (typeof held.durabilityUsed === 'number') ? held.durabilityUsed : 0;
            if (!max || used / max < 0.8) return;
            const cls = held.name.split('_').pop();   // pickaxe / axe / shovel
            const healthySpare = bot.inventory.items().some(i =>
                i.slot !== held.slot && i.name.endsWith('_' + cls)
                && (!i.maxDurability || ((typeof i.durabilityUsed === 'number' ? i.durabilityUsed : 0) / i.maxDurability) < 0.5));
            if (healthySpare) return;
            const c = {};
            for (const it of bot.inventory.items()) c[it.name] = (c[it.name] || 0) + it.count;
            const stone = (c.cobblestone || 0) + (c.cobbled_deepslate || 0) + (c.blackstone || 0);
            // ★T-0097-persist (iron→stone tier-regression fix, 06-28 live): tool_keeper used to ALWAYS
            // recraft a STONE spare. When the worn pick is IRON, that DOWNGRADES the bot to stone the
            // moment the iron pick snaps → tier regresses iron→stone (observed: reached iron r3, iron
            // pick wore to 100%, fell back to a stone spare → r2). If we hold an iron-tier pick AND have
            // ≥3 ready iron INGOTS (smelting raw_iron is too slow for a tick-reflex), recraft IRON to HOLD
            // the tier; else fall back to a stone spare (recoverable — the tier chain re-smelts to iron).
            const heldIronTier = /^(iron|diamond|netherite)_/.test(held.name || '');
            const ironIngots = c.iron_ingot || 0;
            // ★T-0060 iron-drain plug (worker-sync, safe-compound-fix): recraft a cheap STONE spare for
            // ROUTINE pick wear; recraft IRON only when no stone is makeable (last-pick fallback). Stops the
            // 0↔12 iron oscillation (routine tunneling was burning 3 iron per recraft). The iron pick STAYS
            // in the bag as the reserved ore-pick (tier reads best-owned, no regression). Strictly downstream
            // of the unchanged sticks>=2 guard → cannot starve picks (anti-石棺: stone-preferred only RAISES
            // iron availability for the last-pick iron fallback).
            const canMakeStoneSpare = stone >= 3 && (c.stick || 0) >= 2;
            const makeIron = heldIronTier && ironIngots >= 3 && (c.stick || 0) >= 2 && !canMakeStoneSpare;
            const spareTier = makeIron ? 'iron' : 'stone';
            if ((makeIron || stone >= 3) && (c.stick || 0) >= 2) {
                const planks = Object.entries(c).reduce((s, [n, v]) => s + (n.endsWith('_planks') ? v : 0), 0);
                const logs = Object.entries(c).reduce((s, [n, v]) => s + (/_log$/.test(n) ? v : 0), 0);
                let tableNearby = false; try { tableNearby = !!(await world.getNearestBlockAsync(bot, 'crafting_table', 4)); } catch (e) {}
                // ★T-0012/T-0088 (tier-wood relapse smoking gun, 06-25): a stone pickaxe needs a 3x3 grid
                // (a crafting table). With NO carried/nearby table AND <4 planks + 0 logs, this craft CANNOT
                // succeed — but the old code still emitted "crafting a spare" then silently swallowed the
                // failure, hiding the drain: held pick snaps → next pick becomes held → wears → same false
                // log → all N picks ground to dust → pickless石棺 → tier relapses to wood (live: 4 stone
                // picks drained underground with 136 cobble + 2 planks, just short of a table). Don't lie:
                // when recraft is impossible, emit an HONEST throttled event so the deadlock is VISIBLE
                // (botwatch/overseer can catch it) — the decision layer's canRecraftPick→FORAGE_SURFACE
                // already owns the actual recovery (surface for wood).
                const canGetTable = (c.crafting_table || 0) > 0 || tableNearby || planks >= 4 || logs >= 1;
                if (!canGetTable) {
                    if (Date.now() - (this._noTableWarnAt || 0) > 30000) {
                        this._noTableWarnAt = Date.now();
                        say(agent, `${held.name} at ${Math.round(used / max * 100)}% wear + NO craft table (planks=${planks} logs=${logs}) — can't recraft underground, need surface wood (pick-drain → tier-wood relapse risk).`);
                    }
                    return;
                }
                // ★C347 fail backoff (PROCESS-KILLER postmortem 2026-07-02 13:48: getNearestBlock
                // ('crafting_table', 4) is pure DISTANCE — it saw a stranded table through solid
                // stone, canGetTable read true, and craftRecipeLocal ground against the unreachable
                // table every 5s: 81%→95% wear in a five-failure spam loop, until mobility tried to
                // interrupt mid-craft, the craft didn't return within the action-manager's 10s stop
                // budget, and the watchdog KILLED THE WHOLE PROCESS ('Code execution refused stop
                // after 10 seconds' → exit 1 → mindserver restart — the ~30min transport-close
                // restart disease). A failed recraft means the situation won't change in 5s; try
                // again in 60s, and bound each attempt to 8s so a stuck path can never outlive the
                // stop budget.)
                if (Date.now() < (this._failBackoffUntil || 0)) return;
                execute(this, agent, async () => {
                    const cnt = () => bot.inventory.items().filter(i => i.name.endsWith('_' + cls)).reduce((s, i) => s + i.count, 0);
                    const before = cnt();
                    say(agent, `${held.name} at ${Math.round(used / max * 100)}% wear — crafting a spare before it snaps.`);
                    // crafting needs a table: if none in the bag/nearby, build one from planks
                    // (and planks from logs) first — the mid-dig rebuild case after a death wipe.
                    // ★T-0079: recraft via craftRecipeLocal (not craftRecipe) — it places the CARRIED
                    // table at arm's reach (works in 1-wide shafts where craftRecipe's getNearestFreeSpace
                    // fails) AND reclaims it after, so the carried table cycles WITH the bot instead of
                    // being stranded at each mining face. ★spareTier: 'iron' when we hold an iron pick
                    // + have ≥3 ingots (hold the tier), else 'stone'.
                    // ★C347: the whole craft body races an 8s bound — a pathfinder wedge against a
                    // through-wall 'nearby' table must never refuse the 10s stop budget again. A
                    // raced-out craft keeps finishing detached (harmless — verify below is honest).
                    try {
                        await Promise.race([
                            (async () => {
                                if (!c.crafting_table && !tableNearby) {
                                    if (planks < 4 && logs >= 1) { try { await skills.craftRecipe(bot, 'oak_planks', 1); } catch (e) {} }
                                    try { await skills.craftRecipe(bot, 'crafting_table', 1); } catch (e) {}
                                }
                                await skills.craftRecipeLocal(bot, spareTier + '_' + cls, 1);
                            })(),
                            new Promise((_, rej) => setTimeout(() => rej(new Error('tool_keeper craft 8s bound')), 8000)),
                        ]);
                    } catch (e) {}
                    // ★verify, don't assume: a swallowed craft error used to read as success. If the spare
                    // count didn't rise, say so plainly AND back off 60s (C347) so the failure can't spam.
                    if (cnt() <= before) {
                        this._failBackoffUntil = Date.now() + 60000;
                        say(agent, `spare ${cls} craft FAILED (still ${before}) — no reachable table; backing off 60s (surface wood needed before the pick snaps).`);
                    }
                });
            }
        }
    },
    {
        name: 'hunting',
        description: 'Hunt nearby animals when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        update: async function (agent) {
            const huntable = world.getNearestEntityWhere(agent.bot, entity => mc.isHuntable(entity), 8);
            if (huntable && await world.isClearPath(agent.bot, huntable)) {
                execute(this, agent, async () => {
                    say(agent, `Hunting ${huntable.name}!`);
                    await skills.attackEntity(agent.bot, huntable);
                });
            }
        }
    },
    {
        name: 'auto_heal',
        description: 'Drink a carried healing or regeneration potion when badly hurt.',
        interrupts: ['all'],
        on: true,
        active: false,
        last_heal: 0,
        update: async function (agent) {
            const bot = agent.bot;
            if (!Number.isFinite(bot.health) || bot.health <= 0 || bot.health > 12 || Date.now() - this.last_heal <= 8000) return;
            const potion = chooseHealingPotion(bot.inventory.items());
            if (!potion) return;
            this.last_heal = Date.now();
            execute(this, agent, async () => { try { await skills.consume(bot, potion); } catch (e) {} });
        }
    },
    {
        name: 'auto_eat',
        description: 'Eat food when hungry to keep health regenerating.',
        // 'all': third member of the scheduler-trap family (threat_radar, tool_keeper) —
        // with interrupts:[] this never ran while a sticky skill executed, so the bot
        // starved to food=0 WITH food in the bag. Hunger-bled hp was the shared root
        // cause of deaths #260 (6.8hp vs zombie) and #262 (7hp vs suffocation): regen
        // stops below food 18, so every scratch becomes permanent. Eating is a 1.6s
        // pause — a human eats mid-mining without thinking about it.
        interrupts: ['all'],
        on: true,
        active: false,
        last_eat: 0,
        update: async function (agent) {
            const bot = agent.bot;
            // ★2026-07-08 用户令: auto_eat 只服务「补血」(让 HP 能自然回复), 不服务「补体力」(把饥饿条填满)。
            //   MC 机制: food>=18 才自然回血。所以食物本能禁用时, 只在「受伤(hp<20) 且 饥饿条<18 导致回不了
            //   血」时才吃背包食物, 把 food 顶过 18 让 HP 回复, 到线即停 —— 绝不为填满饥饿条而吃; health 满
            //   或 food>=18(已能回血) 都不吃。食物本能启用(MC_FOOD_INSTINCTS=1)时回退原逻辑(food<=17 就吃,
            //   主动维持饥饿条)。见 contracts.foodInstinctsEnabled / docs/food-instincts-disabled.md。
            // Healing from carried food is the explicit exception to low-HP reflex retirement.
            // It never forages, shelters, relocates, or interrupts for an alternate survival plan.
            const shouldEat = shouldAutoEat({ health: bot.health, food: bot.food, foodInstincts: foodInstinctsEnabled() });
            if (shouldEat && Date.now() - this.last_eat > 8000) {
                // ★T-0155: 挑食收口到 pickAutoEatFood (纯函数可测; 两档语义同下注释, 另排除生鸡肉)。
                const food = pickAutoEatFood(bot.inventory.items(), { health: bot.health, food: bot.food });
                // EMERGENCY TIER — rotten flesh / raw meats / spider eye. The hp3/food0
                // deadlock (post-#267): feedUp found no animals all day, but the bot HAD
                // killed zombies whose flesh it refused to eat because the regex above
                // doesn't match it. A human at food<=6 eats rotten flesh without blinking
                // (80% hunger-effect chance, ~zero real danger; it's the classic MC
                // famine food). Raw meat/fish are even safer. Only at food<=6 so we never
                // pick junk over real food.
                // ★C315-A (T-0046): the emergency tier was gated food<=6, but a LOW-HP bot at food
                // 15-17 holding ONLY rotten_flesh can't regen (regen needs food>=18) yet won't touch
                // the famine food (food>6) → hp frozen (live: hp4/food16 deadlock, rotten_flesh in bag,
                // stuck 12min). When hp is low AND food<18 (regen-blocked) AND no normal food, eat the
                // emergency food to reach the regen threshold — a brief hunger effect beats bleeding out.
                if (food) {
                    this.last_eat = Date.now();
                    execute(this, agent, async () => { try { await skills.consume(bot, food); } catch (e) {} });
                }
            }
        }
    },
    {
        name: 'item_collecting',
        description: 'Collect nearby uncollected items, even mid-task (gated safe).',
        // ★用户要求(2026-06-19): "周围有还没捡干净的物品时,捡一下"。原 interrupts:['action:followPlayer']
        // 只在跟随玩家(idle)时跑——Neko 常驻 sticky missionNether,所以它几乎从不触发,打怪/挖矿/死亡
        // 残留的掉落物没人捡。改 'all'(同 auto_eat/tool_keeper 的 scheduler-trap 家族修法)让作业中也捡。
        // 已有节流: 2s notice-wait + isClearPath + empty_inv_slots>1 + prev_item 去重。
        interrupts: ['all'],
        on: true,
        active: false,

        wait: 2, // number of seconds to wait after noticing an item to pick it up
        prev_item: null,
        noticed_at: -1,
        attempts: null, // Map<entityId, {n, until}> — 每个掉落物最多试 3 次
        update: async function (agent) {
            const bot = agent.bot;
            // ★安全 gate (消费世界模型 bot._world): 别为捡东西破掉保命/掩护。
            //   ① 战斗/受击中不分心捡; ② 夜间已真封顶(coverReal)时不破掩护出去捡。
            const w = bot._world;
            if (w && w.threat && (w.threat.actionable > 0 || w.threat.takingDamage)) { this.noticed_at = -1; return; }
            if (w && w.time && !w.time.isDay && w.cover && w.cover.coverReal) { this.noticed_at = -1; return; }
            // ★放弃计数 (2026-07-07 session#11: 两个够不着的掉落物 A/B 让 prev_item 单槽去重乒乓失效,
            // "Picking up item!" 无限刷屏反复抢身体, 叠在 rubber-band 卡死上加剧循环)。同一 entity id
            // 试满 3 次仍在地上 → 拉黑 3min。捡到手的 entity 会消失, id 不复现, 黑名单无副作用。
            if (!this.attempts) this.attempts = new Map();
            const acNow = Date.now();
            let item = world.getNearestEntityWhere(agent.bot, entity => {
                if (entity.name !== 'item') return false;
                // ★don't chase items the bot itself just threw away on purpose (discard/discardAway) —
                // otherwise this instinct notices its own fresh drop and walks right back to re-collect it.
                if (skills.isSelfDiscardedItem(agent.bot, entity)) return false;
                const a = this.attempts.get(entity.id);
                return !(a && a.n >= 3 && acNow < a.until);
            }, 8);
            let empty_inv_slots = agent.bot.inventory.emptySlotCount();
            if (item && item !== this.prev_item && await world.isClearPath(agent.bot, item) && empty_inv_slots > 1) {
                if (this.noticed_at === -1) {
                    this.noticed_at = Date.now();
                }
                if (Date.now() - this.noticed_at > this.wait * 1000) {
                    say(agent, `Picking up item!`);
                    this.prev_item = item;
                    const rec = this.attempts.get(item.id) || { n: 0, until: 0 };
                    rec.n++;
                    rec.until = acNow + 180000;
                    this.attempts.set(item.id, rec);
                    if (this.attempts.size > 64) {
                        for (const [k, v] of this.attempts) if (acNow > v.until) this.attempts.delete(k);
                    }
                    execute(this, agent, async () => {
                        await skills.pickupNearbyItems(agent.bot);
                    });
                    this.noticed_at = -1;
                }
            }
            else {
                this.noticed_at = -1;
            }
        }
    },
    {
        name: 'torch_placing',
        description: 'Place torches when idle and there are no torches nearby.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        cooldown: 5,
        last_place: Date.now(),
        update: function (agent) {
            if (world.shouldPlaceTorch(agent.bot)) {
                if (Date.now() - this.last_place < this.cooldown * 1000) return;
                execute(this, agent, async () => {
                    const pos = agent.bot.entity.position;
                    await skills.placeBlock(agent.bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
                });
                this.last_place = Date.now();
            }
        }
    },
    {
        name: 'elbow_room',
        description: 'Move away from nearby players when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        distance: 0.5,
        update: async function (agent) {
            const player = world.getNearestEntityWhere(agent.bot, entity => entity.type === 'player', this.distance);
            if (player) {
                execute(this, agent, async () => {
                    // wait a random amount of time to avoid identical movements with other bots
                    const wait_time = Math.random() * 1000;
                    await new Promise(resolve => setTimeout(resolve, wait_time));
                    if (player.position.distanceTo(agent.bot.entity.position) < this.distance) {
                        await skills.moveAwayFromEntity(agent.bot, player, this.distance);
                    }
                });
            }
        }
    },
    {
        name: 'idle_staring',
        description: 'Animation to look around at entities when idle.',
        interrupts: [],
        on: true,
        active: false,

        staring: false,
        last_entity: null,
        next_change: 0,
        update: function (agent) {
            const entity = agent.bot.nearestEntity();
            let entity_in_view = entity && entity.position.distanceTo(agent.bot.entity.position) < 10 && entity.name !== 'enderman';
            if (entity_in_view && entity !== this.last_entity) {
                this.staring = true;
                this.last_entity = entity;
                this.next_change = Date.now() + Math.random() * 1000 + 4000;
            }
            if (entity_in_view && this.staring) {
                let isbaby = entity.type !== 'player' && entity.metadata[16];
                let height = isbaby ? entity.height/2 : entity.height;
                agent.bot.lookAt(entity.position.offset(0, height, 0));
            }
            if (!entity_in_view)
                this.last_entity = null;
            if (Date.now() > this.next_change) {
                // look in random direction
                this.staring = Math.random() < 0.3;
                if (!this.staring) {
                    const yaw = Math.random() * Math.PI * 2;
                    const pitch = (Math.random() * Math.PI/2) - Math.PI/4;
                    agent.bot.look(yaw, pitch, false);
                }
                this.next_change = Date.now() + Math.random() * 10000 + 2000;
            }
        }
    },
    {
        name: 'cheat',
        description: 'Use cheats to instantly place blocks and teleport.',
        interrupts: [],
        on: false,
        active: false,
        update: function (agent) { /* do nothing */ }
    }
];

async function execute(mode, agent, func, timeout=-1) {
    // ★2026-07-08 用户令 (admin 意志 = 独占 / 绝对 · 冻结所有非致命本能): admin 任务 (bot._extIntentUntil
    //   新鲜) 执行期间, 只有【致命 / 保命本能】能抢身体 —— arbiter.vitalNow 致命地板, 以及 self_preservation /
    //   self_defense (二者内含 creeper 闪避 / 贴脸死战 / shouldFlee 逃跑的自门, 是真·反应式保命) 与 auto_eat
    //   (原地从背包进食, 用户令"auto_eat 不用 kill"); mobility 仅在真被封死 (ENTOMBED/SEALED) 时放行脱困自救。
    //   其余机会主义本能一律让位 admin: hunting / item_collecting / mobility 的 MAROONED march (FREE/SWIM/POCKET
    //   巡游) / torch_placing / edge_unstick / elbow_room / idle_staring / tool_keeper …—— 这些正是"砍最近的树
    //   却夺舍去追羊、往水边瞎跑"的元凶。蓝图 (prepNether/proposeTasks) 冻结在 kernel._survivalTick; 本门只冻本能。
    //   门开在唯一公共入口 execute() (用户原则"门要加公共入口不是单个调用方")。任务结束清 _extIntentUntil →
    //   本能自然恢复 (冻结 = 暂停, 非永久禁用)。
    try {
        const _bot = agent && agent.bot;
        if (adminExclusiveActive(_bot)) {
            const _mobState = (_bot._mobility && _bot._mobility.state) || '';
            const _adminAllowed = mode.name === 'self_preservation' || mode.name === 'self_defense'
                || mode.name === 'auto_eat'
                || (mode.name === 'mobility' && /ENTOMBED|SEALED/.test(_mobState));
            if (!_adminAllowed) return;   // 非致命本能 → admin 独占, 冻结这一拍 (不抢身体)
        }
    } catch (e) {}
    // ★仲裁接入点 A (Phase 1, 签核设计 bots/_supervisor/arbitration-design.md): 反射经
    // 这里抢身体 (runAction→stop() 的 interrupt 脉冲) 之前, 先过所有权仲裁。今天的血账:
    // 反射每 8s 抢 pathfinder goal, surfaceUp 夜爬 8min 走 3y (checkpoint#16)。
    //  - holder 是 supervised 技能 (kernel/ws/watchdog) → 执法: claimant 胜 / vital 地板
    //    才放行; holder 胜 / pending (LLM 在路上) → 本 tick 跳过该反射, 不置 interrupt,
    //    下一拍反射条件仍在会重试 (届时矩阵/LLM 缓存已有答案)。
    //  - holder 是另一个 mode → Phase 1 只观测 (记 log 不执法、不问 LLM), 原路照旧。
    // 异常全吞 → 退化为今天的行为 (反射照抢)。
    try {
        const _claimantName = `mode:${mode.name}`;
        const _holder = arbiterCurrentOwner(agent);
        if (_holder && _holder.name !== _claimantName) {
            const _enforce = _holder.kind !== 'mode';
            const _verdict = arbitrate(_holder, { name: _claimantName, kind: 'mode', vital: arbiterVitalNow(agent.bot) },
                { agent, enforce: _enforce, detail: `reflex ${mode.name} wants to interrupt ${_holder.name}` });
            if (_enforce && _verdict.winner !== 'claimant') return;
        }
    } catch (e) {}
    if (agent.self_prompter.isActive())
        agent.self_prompter.stopLoop();
    let interrupted_action = agent.actions.currentActionLabel;
    mode.active = true;
    // ★T-0122: burst 序号 + 起始时间 — ModeController 对超过 maxBurstMs 的 latch 强制解锁; 被放弃的旧 burst
    //   事后才 settle 时, finally 凭序号判断"不是我的"而不去清掉新 burst 的 active。
    const _burst = mode._burstSeq = (mode._burstSeq || 0) + 1;
    mode.activeSince = Date.now();
    // ★所有权令牌: 与 mode.active 同生同灭; finally 只释放自己的 (owner-tag 语义 —
    // 若期间被后来者覆写, release 是 no-op)。
    // ★T-0231: the supervised skill (ws/kernelDriver child) does not run inside ActionManager, so runAction's stop() never
    //   reaches it — drop its stale pathfinder goal now; the reflex body gate then refuses its setGoal/keys until we release.
    try {
        if (!(agent.bot._reflexGateParts && agent.bot._reflexGateParts.pf)) installReflexBodyGate(agent.bot);   // late pathfinder load
        const _prev = agent.bot._bodyOwner;
        if (!(_prev && _prev.kind === 'mode') && agent.bot.pathfinder && agent.bot.pathfinder.goal) agent.bot.pathfinder.setGoal(null);
    } catch (e) {}
    setBodyOwner(agent.bot, `mode:${mode.name}`, 'mode');
    let code_return;
    try {
        code_return = await reflexCtx.run({ mode: mode.name }, () => agent.actions.runAction(`mode:${mode.name}`, async () => {
            await func();
        }, { timeout }));
    } finally {
        if (mode._burstSeq === _burst) {
            mode.active = false;
            mode.activeSince = 0;
            releaseBodyOwner(agent.bot, `mode:${mode.name}`);
        }
    }
    
    // Only log mode completion for non-interrupted actions or when there's meaningful output
    if (!code_return.interrupted) {
        const outputPreview = code_return.message ? code_return.message.substring(0, 100) : '';
        console.log(`Mode ${mode.name} finished: ${outputPreview}`);
    }

    let should_reprompt = 
        interrupted_action && // it interrupted a previous action
        !agent.actions.resume_func && // there is no resume function
        !agent.self_prompter.isActive() && // self prompting is not on
        !code_return.interrupted; // this mode action was not interrupted by something else

    if (should_reprompt) {
        // auto prompt to respond to the interruption
        let role = convoManager.inConversation() ? agent.last_sender : 'system';
        let logs = agent.bot.modes.flushBehaviorLog();
        agent.handleMessage(role, `(AUTO MESSAGE)Your previous action '${interrupted_action}' was interrupted by ${mode.name}.
        Your behavior log: ${logs}\nRespond accordingly.`);
    }
}

let _agent = null;
const modes_map = {};
for (let mode of modes_list) {
    modes_map[mode.name] = mode;
}

class ModeController {
    /*
    SECURITY WARNING:
    ModesController must be reference isolated. Do not store references to external objects like `agent`.
    This object is accessible by LLM generated code, so any stored references are also accessible.
    This can be used to expose sensitive information by malicious prompters.
    */
    constructor() {
        this.behavior_log = '';
    }

    exists(mode_name) {
        return modes_map[mode_name] != null;
    }

    setOn(mode_name, on) {
        modes_map[mode_name].on = on;
    }

    isOn(mode_name) {
        return modes_map[mode_name].on;
    }

    pause(mode_name) {
        modes_map[mode_name].paused = true;
    }

    unpause(mode_name) {
        const mode = modes_map[mode_name];
        //if  unpause func is defined and mode is currently paused
        if (mode.unpause && mode.paused) {
            mode.unpause();
        }
        mode.paused = false;
    }

    unPauseAll() {
        for (let mode of modes_list) {
            if (mode.paused) console.log(`Unpausing mode ${mode.name}`);
            this.unpause(mode.name);
        }
    }

    getMiniDocs() { // no descriptions
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on})`;
        }
        return res;
    }

    getDocs() {
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on}): ${mode.description}`;
        }
        return res;
    }

    async update() {
        if (_agent.isIdle()) {
            this.unPauseAll();
        }
        // ★T-0122: release reflex latches held past their declared maxBurstMs (a hung await inside a burst
        //   would otherwise freeze the mode's model AND starve every reflex after it — see mode_latch.js).
        try {
            const _bot = _agent.bot;
            releaseExpiredLatches(modes_list, Date.now(), (m, heldMs) => {
                try { releaseBodyOwner(_bot, `mode:${m.name}`); } catch (e) {}
                // the hung burst still occupies the ActionManager slot — free it too, else the next reflex's
                // runAction→stop() waits 15s for it and then force-reconnects ("action-refused-stop").
                const _am = _agent.actions;
                const _slotLabel = _am.currentActionLabel;
                if (_am.executing && _slotLabel === `mode:${m.name}`) { _am.executing = false; _am.currentActionLabel = ''; _am.currentActionFn = null; }
                const held = _bot.heldItem ? _bot.heldItem.name : 'empty';
                const dig = _bot.targetDigBlock ? `${_bot.targetDigBlock.name}@${_bot.targetDigBlock.position}` : '-';
                const win = _bot.currentWindow ? (_bot.currentWindow.type || 'open') : '-';
                const mob = _bot._mobility ? _bot._mobility.state : '-';
                fs.appendFileSync('bots/_supervisor/progress.txt',
                    `[${new Date().toISOString()}] [modes] ★LATCH RELEASE ${m.name} held ${Math.round(heldMs / 1000)}s > maxBurst ${Math.round(m.maxBurstMs / 1000)}s — hung await abandoned (T-0122). mob=${mob} held=${held} targetDig=${dig} window=${win} slot=${_slotLabel || '-'}\n`);
            });
        } catch (e) {}
        // always-on observers (e.g. threat_radar) run every tick regardless of what the
        // agent is executing — they only record, never act, so they bypass the
        // idle/interruptible gate and the active-mode break below. Without this, a
        // sticky skill keeps the agent non-idle ~100% of the time and the combat
        // blackbox only catches stray frames between skills.
        // ★ELOOP per-mode 归因(诊断): 计时每个 mode.update(), 单拍 modes 总耗 >=80ms 时打出最慢的
        //   几个 mode(把 ⏱ELOOP 的 modes= 82-1366ms 残留定位到具体 observer/reflex)。
        //   仅计时+条件 warn, 不改控制流/错误隔离语义;MC_ELOOP_PROBE=0 关。
        const _mProf = [];
        for (let mode of modes_list) {
            if (mode.always && mode.on && !mode.active) {
                const _mt0 = Date.now();
                try { await mode.update(_agent); } catch (e) {}
                const _mdt = Date.now() - _mt0; if (_mdt >= 8) _mProf.push([mode.name, _mdt]);
            }
        }
        for (let mode of modes_list) {
            if (mode.always) continue;
            let interruptible = mode.interrupts.some(i => i === 'all') || mode.interrupts.some(i => i === _agent.actions.currentActionLabel);
            if (mode.on && !mode.paused && !mode.active && (_agent.isIdle() || interruptible)) {
                // ★2026-07-03 验尸修: 原来裸 await — 排前面的 mode 一抛异常整条链断头,
                // 后面的 self_defense/auto_eat 全部饿死 (03:10 spider 贴脸 12s act="" 无人
                // 接战的实锤形态), 且异常会穿透 agent.update() 的 while(true) 把整个
                // update 循环永久杀死。单 mode 异常只废自己这一拍, 不许废掉应急链。
                const _mt0 = Date.now();
                try { await mode.update(_agent); }
                catch (e) { console.error(`mode ${mode.name} update error:`, e); }
                const _mdt = Date.now() - _mt0; if (_mdt >= 8) _mProf.push([mode.name, _mdt]);
            }
            if (mode.active) break;
        }
        if (process.env.MC_ELOOP_PROBE !== '0' && _mProf.length) {
            const _tot = _mProf.reduce((s, x) => s + x[1], 0);
            if (_tot >= 80) {
                _mProf.sort((a, b) => b[1] - a[1]);
                console.warn(`⏱MODES ${_tot}ms | ${_mProf.slice(0, 4).map(x => x[0] + '=' + x[1] + 'ms').join(' ')}`);
            }
        }
    }

    flushBehaviorLog() {
        const log = this.behavior_log;
        this.behavior_log = '';
        return log;
    }

    getJson() {
        let res = {};
        for (let mode of modes_list) {
            res[mode.name] = mode.on;
        }
        return res;
    }

    loadJson(json) {
        for (let mode of modes_list) {
            if (json[mode.name] != undefined) {
                mode.on = json[mode.name];
            }
        }
    }
}

export function initModes(agent) {
    _agent = agent;
    // the mode controller is added to the bot object so it is accessible from anywhere the bot is used
    agent.bot.modes = new ModeController();
    // ★T-0260: name the caller of every bot.stopDigging() from the first dig on (was installed only when mineDown ran).
    try { installDigAbortProbe(agent.bot); } catch (e) {}
    // ★T-0288: name the body owner / skill / keys / goal at the take-off of every ≥5-block fall (death #56 24-block drop, mover unknown).
    try {
        installFallProbe(agent.bot, {
            holder: holderName,
            log: (s) => { try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] ${s}\n`); } catch (e) {} },
        });
    } catch (e) {}
    // ★T-0231: one owner drives the body — while a reflex mode holds it, skill-chain setGoal/keys are refused.
    try {
        installReflexBodyGate(agent.bot, { onBlock: (kind, detail) => {
            const b = agent.bot;
            if (Date.now() - (b._reflexGateLogAt || 0) < 5000) return;
            b._reflexGateLogAt = Date.now();
            try { fs.appendFileSync('bots/_supervisor/progress.txt', `[${new Date().toISOString()}] [body-gate] skill ${b._currentSkill || '-'} ${kind}(${detail}) ${/-deferred$/.test(kind) ? 'deferred to hold end' : 'refused'} — ${holderName(b)} holds the body (T-0231)\n`); } catch (e) {}
        } });
    } catch (e) {}
    if (agent.task) {
        agent.bot.restrict_to_inventory = agent.task.restrict_to_inventory;
    }
    let modes_json = agent.prompter.getInitModes();
    if (modes_json) {
        agent.bot.modes.loadJson(modes_json);
    }
}

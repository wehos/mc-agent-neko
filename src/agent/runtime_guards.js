import { createHash } from 'node:crypto';

/**
 * Runtime guards ported from dsh-minecraft-agent for mc-agent-neko.
 * Pure helpers / stateful guards with zero I/O or mineflayer coupling.
 *
 * Includes:
 *   1. Event-tiered wake classification (WAKE_DEFAULT / WAKE_ACTIVE_GOAL / classifyWake)
 *   2. Code-level public chat rate limiter with send-failure refund (ChatGuard)
 *   3. Stall / no-progress detection (NoopRounds, MovementProgress, GoalProgressGuard, RetryEvidenceContext)
 *   4. Bounded autonomous text-only correction prompt (decisionReviewNotice)
 *   5. Unified RuntimeGuards facade for Agent & SelfPrompter
 */

// ── 1. Event-tiered wake classification ──────────────────────────────────────

export const WAKE_DEFAULT = ['whisper', 'mention', 'chat-other', 'danger', 'connection'];
export const WAKE_ACTIVE_GOAL = [...WAKE_DEFAULT, 'task', 'goal'];

export function configuredWake(defaults = WAKE_DEFAULT, policy = {}) {
    const base = policy.on ?? defaults;
    if (policy.publicChat === false) {
        return base.filter(category => category !== 'chat-other');
    }
    if (policy.publicChat === true) {
        return [...new Set([...base, 'chat-other'])];
    }
    return [...base];
}

const DANGER_RE = /濒死|生命 ?\d+\/20|受到|被.{0,12}(攻击|打|伤)|敌对|有害|中了「|死了[^(（]|你死|重生点失效|溺水|着火|岩浆|服务器(停|出问题)|下线|断开|Boss 血条/u;
const CONNECTION_RE = /disconnect|lifecycle|kicked|leave_self|reconnect|spawn-timeout/i;

export function classifyWakeFallback(event, options = {}) {
    if (!event || typeof event !== 'object') {
        return { wake: false, category: 'ambient' };
    }
    const wakeOn = new Set(options.wakeOn ?? WAKE_DEFAULT);
    const decide = (category) => ({ wake: wakeOn.has(category), category });
    const rawType = String(event.type ?? '');
    const dotIdx = rawType.indexOf('.');
    const kind = dotIdx >= 0 ? rawType.slice(dotIdx + 1) : rawType;
    const text = String(event.text ?? event.message ?? '');
    const names = (options.selfNames ?? []).filter(Boolean).map(n => String(n).toLocaleLowerCase());

    if (event.contextDelivery === 'archive-only') {
        return { wake: false, category: 'piggyback' };
    }
    if (CONNECTION_RE.test(kind)) {
        return decide('connection');
    }
    if (kind === 'whisper') {
        const speaker = typeof (event.meta?.uname ?? event.username) === 'string'
            ? (event.meta?.uname ?? event.username)
            : undefined;
        if (speaker && names.includes(speaker.toLocaleLowerCase())) {
            return { wake: false, category: 'self' };
        }
        return decide('whisper');
    }
    if (kind === 'chat') {
        if (text.startsWith('[MC 私聊发出]')) return { wake: false, category: 'self' };
        if (text.startsWith('[MC 私聊]')) return decide('whisper');
        const speaker = typeof (event.meta?.uname ?? event.username) === 'string'
            ? (event.meta?.uname ?? event.username)
            : undefined;
        if (!speaker) return { wake: false, category: 'system' };
        if (names.includes(speaker.toLocaleLowerCase())) return { wake: false, category: 'self' };
        const body = text.replace(/^\[MC[^\]]*\]\s*[^:：]*[:：]\s*/u, '').toLocaleLowerCase();
        const isMention = names.some(n => body.includes(n) || body.includes('@' + n));
        return decide(isMention ? 'mention' : 'chat-other');
    }
    if (event.trigger === 'piggyback') {
        return { wake: false, category: 'piggyback' };
    }
    if (kind === 'task') return decide('task');
    if (kind.startsWith('task.')) return { wake: false, category: 'ambient' };
    if (kind.startsWith('goal')) return decide('goal');
    if (kind === 'death' || kind === 'danger') return decide('danger');
    if ((kind === 'event' || kind === 'body' || kind === 'health' || kind === 'alert')
        && (event.trigger === 'flush' || event.severity === 'critical' || event.severity === 'warn')
        && (event.danger === true || DANGER_RE.test(text))) {
        return decide('danger');
    }
    return { wake: false, category: 'ambient' };
}

export const classifyWake = classifyWakeFallback;

// ── 2. Code-level public chat rate limiter (ChatGuard) ───────────────────────

// Meter ordinary public speech and vanilla broadcast commands (/say, /me);
// do not confuse server commands (/login, /skin, /gamerule, /tp, etc.) with speech.
const SERVER_COMMAND_RE = /^\/(?!((?:minecraft:)?(?:say|me))(?:\s|$))\S+/i;

export class ChatGuard {
    constructor({ maxPublicLines = 0, minIntervalMs = 5000, goodbye = null } = {}, now = Date.now) {
        this.reserve = goodbye ? 1 : 0;
        this.max = Number.isFinite(maxPublicLines) && maxPublicLines > 0 ? Math.floor(maxPublicLines) : 0;
        this.minIntervalMs = Number.isFinite(minIntervalMs) && minIntervalMs >= 0 ? minIntervalMs : 5000;
        this.goodbye = goodbye || null;
        this.now = typeof now === 'function' ? now : Date.now;
        this.sent = 0;
        this.last = -Infinity;
        this.undo = null;
    }

    static isPublicSpeech(text) {
        if (typeof text !== 'string') return false;
        const trimmed = text.trim();
        if (!trimmed) return false;
        return !SERVER_COMMAND_RE.test(trimmed);
    }

    static publicLines(name, args) {
        if (typeof name !== 'string' || !name.endsWith('_do') || !Array.isArray(args?.steps)) return [];
        return args.steps.filter(s => s?.skill === 'chat' && ChatGuard.isPublicSpeech(s.text));
    }

    /**
     * Check a direct outgoing chat message (used by Agent.openChat).
     * Returns a refusal string if blocked, or null after recording the send.
     */
    checkMessage(text) {
        this.undo = null;
        if (!ChatGuard.isPublicSpeech(text)) return null;
        return this._admit(1);
    }

    /**
     * DSH-compatible check for batch tool steps.
     * Returns a refusal string if blocked, or null after recording the lines.
     */
    check(name, args) {
        this.undo = null;
        const lines = ChatGuard.publicLines(name, args);
        if (!lines.length) return null;
        return this._admit(lines.length);
    }

    _admit(lineCount) {
        const allowed = this.max > 0 ? Math.max(0, this.max - this.reserve) : Infinity;
        if (this.max > 0 && this.sent + lineCount > allowed) {
            return `公屏发言已达本次上限（${allowed} 句${this.reserve ? '，另留 1 句下线道别由宿主发送' : ''}）。本次先继续游戏行动；不要改用私聊绕过限额，也不假定服务器支持私聊命令。`;
        }
        const elapsed = this.now() - this.last;
        if (this.minIntervalMs > 0 && elapsed < this.minIntervalMs) {
            return `距上一句公屏发言不足 ${Math.max(1, Math.round(this.minIntervalMs / 1000))} 秒。先别接着说，避免前后矛盾；需要时稍后再说。`;
        }
        this.undo = { sent: this.sent, last: this.last };
        this.sent += lineCount;
        this.last = this.now();
        return null;
    }

    /** Restore budget when the checked send failed or was rejected. */
    refund() {
        if (this.undo) {
            this.sent = this.undo.sent;
            this.last = this.undo.last;
            this.undo = null;
        }
    }

    takeGoodbye() {
        if (!this.goodbye || (this.max > 0 && this.sent >= this.max)) return null;
        this.sent++;
        const text = this.goodbye;
        this.goodbye = null;
        return text;
    }

    reset() {
        this.sent = 0;
        this.last = -Infinity;
        this.undo = null;
    }

    snapshot() {
        return {
            max: this.max,
            reserve: this.reserve,
            minIntervalMs: this.minIntervalMs,
            sent: this.sent,
            last: Number.isFinite(this.last) ? this.last : null,
        };
    }
}

// ── 3. Stall / No-progress Detection ─────────────────────────────────────────

/** Counts consecutive goal rounds that issued no game command / tool call. */
export class NoopRounds {
    constructor(limit = 3, isGameTool = () => true) {
        this.limit = limit;
        this.isGameTool = typeof isGameTool === 'function' ? isGameTool : () => true;
        this.streak = 0;
        this.acted = false;
    }

    call(name) {
        if (this.isGameTool(name)) {
            this.acted = true;
        }
    }

    /** Call at each turn end; returns true when the streak reaches the limit. */
    end() {
        this.streak = this.acted ? 0 : this.streak + 1;
        this.acted = false;
        return this.limit > 0 && this.streak >= this.limit;
    }

    reset() {
        this.streak = 0;
        this.acted = false;
    }
}

const VOLATILE_KV_RE = /(["']?\b(?:ts|timestamp|elapsed_?ms|duration_?ms|uptime(?:_?ms)?|time_?ms)\b["']?\s*[:=]\s*)(?:["'][^"']*["']|-?\d+(?:\.\d+)?(?:ms|s)?\b)/gi;
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;
const CLOCK_TIME_RE = /\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const DURATION_MS_RE = /\b\d+(?:\.\d+)?\s*ms\b/gi;

export function observationDigest(text) {
    const norm = String(text ?? '')
        .replace(VOLATILE_KV_RE, '$1<ts>')
        .replace(ISO_TIMESTAMP_RE, '<ts>')
        .replace(CLOCK_TIME_RE, '<time>')
        .replace(DURATION_MS_RE, '<ms>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 4000);
    let h = 2166136261;
    for (let i = 0; i < norm.length; i++) {
        h ^= norm.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

const DEFAULT_MOVEMENT_SKILLS = [
    'goto', 'look', 'observe', 'walk', 'wander', 'face',
    'goToCoordinates', 'goToPlayer', 'followPlayer', 'moveAway', 'goToRememberedPlace',
    'goToSurface', 'goToBed', 'searchForBlock', 'searchForEntity',
];

export class MovementProgress {
    constructor({ window = 6, radius = 24, cellSize = 16, movementSkills = DEFAULT_MOVEMENT_SKILLS } = {}) {
        this.window = window;
        this.radius = radius;
        this.cellSize = cellSize;
        this.movement = new Set(movementSkills.map(s => String(s).toLowerCase()));
        this.cells = new Set();
        this.recent = [];
        this.streak = 0;
        this.seen = new Set();
    }

    reset() {
        this.streak = 0;
        this.recent = [];
        this.cells.clear();
        this.seen = new Set();
    }

    recordObservation(digest) {
        this.seen ??= new Set();
        if (this.seen.has(digest)) {
            this.streak++;
            this.recent = [...this.recent, { points: [], newCells: 0 }].slice(-this.window);
        } else {
            this.seen.add(digest);
            this.streak = 0;
            this.recent = [];
        }
        return this.verdict();
    }

    record(steps) {
        if (!Array.isArray(steps)) return this.verdict();
        const work = steps
            .map(s => typeof s?.skill === 'string' ? s.skill.replace(/^!/, '').toLowerCase() : '')
            .filter(k => k && k !== 'chat');
        if (!work.length || work.some(k => !this.movement.has(k))) {
            if (work.length) {
                this.streak = 0;
                this.recent = [];
            }
            return this.verdict();
        }
        const points = steps
            .map(s => s?.at)
            .filter(p => Array.isArray(p) && p.length === 3 && p.every(n => typeof n === 'number' && Number.isFinite(n)));
        let newCells = 0;
        for (const [x, , z] of points) {
            const key = `${Math.floor(x / this.cellSize)},${Math.floor(z / this.cellSize)}`;
            if (!this.cells.has(key)) {
                this.cells.add(key);
                newCells++;
            }
        }
        this.streak++;
        this.recent = [...this.recent, { points, newCells }].slice(-this.window);
        return this.verdict();
    }

    verdict() {
        const points = this.recent.flatMap(e => e.points);
        const newCells = this.recent.reduce((s, e) => s + e.newCells, 0);
        let spread = 0;
        if (points.length) {
            const cx = points.reduce((s, p) => s + p[0], 0) / points.length;
            const cz = points.reduce((s, p) => s + p[2], 0) / points.length;
            spread = Math.round(Math.max(...points.map(p => Math.hypot(p[0] - cx, p[2] - cz))));
        }
        return {
            streak: this.streak,
            spread,
            newCells,
            repetitive: this.streak >= this.window && (spread <= this.radius || newCells === 0),
        };
    }
}

export const DEFAULT_MAX_GOAL_CALLS = 80;

export class GoalProgressGuard {
    constructor({
        progress = new MovementProgress(),
        maxCalls = DEFAULT_MAX_GOAL_CALLS,
        closeAfter = 12,
        digest = observationDigest,
    } = {}) {
        this.progress = progress;
        this.maxCalls = maxCalls;
        this.closeAfter = closeAfter;
        this.digest = digest;
        this.goalId = null;
        this.calls = 0;
    }

    reset() {
        this.goalId = null;
        this.calls = 0;
        this.progress.reset();
    }

    /** Call once per model step; returns a close reason or null. */
    step(goal) {
        if (goal?.phase !== 'active') return null;
        if (goal.id !== this.goalId) {
            this.goalId = goal.id;
            this.calls = 0;
            this.progress.reset();
        }
        this.calls++;
        return this.maxCalls > 0 && this.calls > this.maxCalls
            ? `per-goal call budget (${this.maxCalls}) used up`
            : null;
    }

    /** Call for each action tool; returns { notice?, close? }. */
    action(goal, steps) {
        if (goal?.phase !== 'active' || !Array.isArray(steps)) return {};
        return this.judge(this.progress.record(steps), 'move');
    }

    /** Call for each look-around / query tool with its result text. */
    observe(goal, text, revision) {
        if (goal?.phase !== 'active' || typeof this.progress.recordObservation !== 'function') return {};
        const digest = typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)
            ? revision
            : this.digest(text);
        return this.judge(this.progress.recordObservation(digest), 'look');
    }

    read(goal, evidence) {
        if (goal?.phase !== 'active' || evidence?.kind !== 'readOnly' || evidence.knownIdle !== true) return {};
        return this.judge(evidence, 'read');
    }

    judge(v, kind) {
        if (!v || !v.repetitive) return {};
        if (kind === 'read') {
            if (this.closeAfter > 0 && v.streak >= this.closeAfter) {
                return { close: `${v.streak} repeated read-only queries without new information or registered work` };
            }
            return {
                notice: `[宿主提示] 最近 ${v.streak} 次只读查询没有新增信息，也没有登记在途执行。请根据已有事实选择有用行动、补查不同的缺失信息或明确等待条件，不要重复读同一状态。`,
            };
        }
        const control = v.kind === 'control' || kind === 'control';
        const what = kind === 'look'
            ? '张望/侦察没有新发现'
            : control
                ? '反复蹲下、跳跃等控制请求尚无新的进展依据'
                : `只在约 ${v.spread} 格范围内走动/张望，没有到达新地方`;
        if (this.closeAfter > 0 && v.streak >= this.closeAfter) {
            return {
                close: kind === 'look'
                    ? `${v.streak} actions without progress, ending in repeated look-arounds with nothing new`
                    : control
                        ? `${v.streak} control-only actions without observed task progress`
                        : `${v.streak} movement-only actions in one ~${v.spread}-block area without new ground`,
            };
        }
        return {
            notice: `[宿主提示] 最近 ${v.streak} 次${what}。目标若已达成请调用 !endGoal 结束；若确实无法完成请调用 !cannotComplete("原因")；否则换一种具体行动或前往新区域。`,
        };
    }
}

// ── 4. RetryEvidenceContext & decisionReviewNotice ───────────────────────────

function sha256Hex(value) {
    return createHash('sha256').update(String(value ?? '')).digest('hex');
}

const OBSERVATION_COMMANDS = new Set([
    'stats', 'inventory', 'nearbyblocks', 'craftable', 'entities', 'modes',
    'savedplaces', 'getcraftingplan', 'viewfurnace', 'help',
]);

const FAILURE_OUTPUT_RE = /(?:cannot|can't|failed|could not|unable to|no such|not found|does not exist|invalid|error|无法|失败|没有找到|不存在|不足)/i;

/**
 * Tracks structured negative/repetitive evidence across turns so the prompter
 * (and Pkg-1 EvidenceReflection) can see concrete retry/idle evidence without
 * scanning full history.
 */
export class RetryEvidenceContext {
    constructor({ now = Date.now, limit = 5, ttlMs = 900000 } = {}) {
        this.now = typeof now === 'function' ? now : Date.now;
        this.limit = limit;
        this.ttlMs = ttlMs;
        this.goalId = null;
        this.items = new Map();
        this.observations = new Map();
        this.decisionReview = null;
    }

    bindGoal(goalId) {
        const next = goalId ?? null;
        if (this.goalId !== next) {
            this.goalId = next;
            this.items.clear();
            this.observations.clear();
            this.decisionReview = null;
        }
    }

    recordCommandOutcome({ goalId = this.goalId, command, rawCommand = '', output = '', ok = null, posKey = null } = {}) {
        if (!command) return null;
        if (goalId !== undefined && goalId !== null) this.bindGoal(goalId);
        const now = this.now();
        const cmdName = String(command).replace(/^!/, '').toLowerCase();
        const outStr = String(output ?? '').trim();
        const failed = ok === false || (ok === null && FAILURE_OUTPUT_RE.test(outStr));
        const digest = observationDigest(outStr);

        if (OBSERVATION_COMMANDS.has(cmdName)) {
            const key = `obs:${cmdName}`;
            const selectorHash = sha256Hex(cmdName);
            const revision = sha256Hex(digest);
            const prev = this.observations.get(key);
            const same = prev && now - prev.at <= this.ttlMs && prev.revision === revision && prev.posKey === posKey;
            const attempts = same ? prev.attempts + 1 : 1;
            const entry = {
                kind: 'readOnly',
                command: cmdName,
                selectorHash,
                revision,
                posKey: posKey ?? null,
                attempts,
                knownIdle: true,
                at: now,
            };
            this.observations.delete(key);
            this.observations.set(key, entry);
            this._trimMap(this.observations, this.limit);
            return entry;
        }

        const sig = sha256Hex(`${cmdName}|${rawCommand.trim()}`);
        const key = `cmd:${cmdName}:${sig.slice(0, 12)}`;
        const prev = this.items.get(key);
        if (!failed && (!prev || prev.revision !== digest || prev.posKey !== posKey)) {
            // Fresh successful outcome with changed state clears prior failure/unchanged record
            this.items.delete(key);
            this.decisionReview = null;
            return null;
        }
        const same = prev && now - prev.at <= this.ttlMs && prev.revision === digest && prev.posKey === posKey;
        const attempts = same ? prev.attempts + 1 : 1;
        const entry = {
            kind: 'task',
            command: cmdName,
            taskId: key,
            phase: failed ? 'blocked' : 'completed',
            observation: same ? 'unchanged' : 'changed',
            revision: digest,
            posKey: posKey ?? null,
            attempts,
            at: now,
            receipt: outStr.slice(0, 240),
        };
        this.items.delete(key);
        this.items.set(key, entry);
        this._trimMap(this.items, this.limit);
        return entry;
    }

    recordNoCommandRound({ goalId = this.goalId, streak = 1, responseText = '', toolsAvailable = 1 } = {}) {
        if (goalId !== undefined && goalId !== null) this.bindGoal(goalId);
        const now = this.now();
        const key = `decision:${sha256Hex(`${this.goalId ?? ''}|${streak}`)}`;
        const safeToolsAvailable = Number.isSafeInteger(toolsAvailable) && toolsAvailable > 0 ? toolsAvailable : 1;
        this.decisionReview = {
            protocol: 'agent-mc-decision-review/v1',
            key,
            goalId: this.goalId,
            reviewNeeded: true,
            knownIdle: true,
            idleScope: 'registered-current-runtime',
            noToolRounds: streak,
            toolsAvailable: safeToolsAvailable,
            responseHash: sha256Hex(responseText),
            responseChars: String(responseText ?? '').length,
            at: now,
        };
        return this.decisionReview;
    }

    clearDecisionReview() {
        this.decisionReview = null;
    }

    _trimMap(map, maxSize) {
        while (map.size > maxSize) {
            map.delete(map.keys().next().value);
        }
    }

    _pruneExpired() {
        const now = this.now();
        for (const map of [this.items, this.observations]) {
            for (const [k, v] of map) {
                if (now - v.at > this.ttlMs) map.delete(k);
            }
        }
        if (this.decisionReview && now - this.decisionReview.at > this.ttlMs) {
            this.decisionReview = null;
        }
    }

    snapshot() {
        this._pruneExpired();
        const evidence = [...this.items.values(), ...this.observations.values()];
        if (!evidence.length && !this.decisionReview) return null;
        return {
            source: 'mc-agent-neko runtime guards',
            goalId: this.goalId,
            evidence,
            ...(this.decisionReview ? { decisionReview: { priority: this.decisionReview } } : {}),
            guidance: '以上是近期重复失败、无变化查询或空口未调用命令的运行时证据。请先核对实际回执与当前背包/位置，避免原样重发已失败或无进展的命令；若目标已完成请调用 !endGoal，若无法完成请调用 !cannotComplete("原因")。',
        };
    }

    reset() {
        this.goalId = null;
        this.items.clear();
        this.observations.clear();
        this.decisionReview = null;
    }
}

export function decisionReviewNotice(review) {
    return '自主回合行动核验：刚才的文字回复没有提交 !command 命令调用，不能当作执行结果。原目标仍在进行，以下是当前运行的真实空转证据。请核对原回执后直接通过可用 !command 执行你选择的下一步；如果目标已完成请调用 !endGoal，如果确实无法完成请调用 !cannotComplete("原因")。不要只再确认收到、口头承诺执行或宣称完成；不要重投结果未知的旧操作。这是同一目标内一次有界纠偏，不是新用户任务。\n'
        + JSON.stringify(review ?? {});
}

// ── 5. Unified RuntimeGuards facade ──────────────────────────────────────────

export class RuntimeGuards {
    constructor(options = {}) {
        const now = typeof options.now === 'function' ? options.now : Date.now;
        this.now = now;
        this.selfNames = Array.isArray(options.selfNames) ? options.selfNames.filter(Boolean) : [];
        this.wakePolicy = options.wakePolicy ?? {};

        const envMaxLines = parseInt(process.env.MC_CHAT_MAX_PUBLIC_LINES, 10);
        const envMinInterval = parseInt(process.env.MC_CHAT_MIN_INTERVAL_MS, 10);
        const maxPublicLines = options.chat?.maxPublicLines
            ?? (Number.isFinite(envMaxLines) && envMaxLines > 0 ? envMaxLines : 0);
        const minIntervalMs = options.chat?.minIntervalMs
            ?? (Number.isFinite(envMinInterval) && envMinInterval >= 0 ? envMinInterval : 0);

        this.chatGuard = new ChatGuard(
            { maxPublicLines, minIntervalMs, goodbye: options.chat?.goodbye ?? null },
            now
        );

        const noopLimit = options.noopLimit ?? 3;
        this.noopRounds = new NoopRounds(noopLimit, options.isGameCommand);

        const envMaxGoalCalls = parseInt(process.env.MC_MAX_GOAL_CALLS, 10);
        const maxGoalCalls = options.maxGoalCalls
            ?? (Number.isFinite(envMaxGoalCalls) && envMaxGoalCalls >= 0 ? envMaxGoalCalls : 0);
        this.goalProgress = new GoalProgressGuard({
            progress: new MovementProgress(options.movement ?? {}),
            maxCalls: maxGoalCalls,
            closeAfter: options.closeAfter ?? 12,
        });

        this.retryEvidence = new RetryEvidenceContext({
            now,
            limit: options.evidenceLimit ?? 5,
            ttlMs: options.evidenceTtlMs ?? 900000,
        });

        this.maxRepairsPerGoal = Number.isInteger(options.maxRepairsPerGoal) && options.maxRepairsPerGoal >= 0
            ? options.maxRepairsPerGoal
            : 1;
        this._repairsServed = new Map(); // goalId -> count
    }

    classifyWake(event, { activeGoal = false, wakeOn = null, selfNames = null } = {}) {
        const defaults = activeGoal ? WAKE_ACTIVE_GOAL : WAKE_DEFAULT;
        const resolvedWakeOn = wakeOn ?? configuredWake(defaults, this.wakePolicy);
        return classifyWake(event, {
            wakeOn: resolvedWakeOn,
            selfNames: selfNames ?? this.selfNames,
        });
    }

    resetGoal(goalId) {
        const key = String(goalId ?? '');
        this.noopRounds.reset();
        this.goalProgress.reset();
        this.retryEvidence.bindGoal(key || null);
        if (key) this._repairsServed.delete(key);
    }

    stepGoal(goalId) {
        if (!goalId) return null;
        return this.goalProgress.step({ id: String(goalId), phase: 'active' });
    }

    onCommandExecuted({ goalId = null, commandName, rawCommand = '', output = '', ok = null, pos = null } = {}) {
        if (!commandName) return {};
        const cleanName = String(commandName).replace(/^!/, '');
        this.noopRounds.call(cleanName);
        this.noopRounds.reset();
        this.retryEvidence.clearDecisionReview();

        const at = (pos && typeof pos.x === 'number' && typeof pos.y === 'number' && typeof pos.z === 'number')
            ? [Math.round(pos.x), Math.round(pos.y), Math.round(pos.z)]
            : null;
        const posKey = at ? at.join(',') : null;

        this.retryEvidence.recordCommandOutcome({
            goalId,
            command: cleanName,
            rawCommand,
            output,
            ok,
            posKey,
        });

        if (!goalId) return {};
        const goal = { id: String(goalId), phase: 'active' };
        if (OBSERVATION_COMMANDS.has(cleanName.toLowerCase())) {
            return this.goalProgress.observe(goal, String(output ?? ''));
        }
        return this.goalProgress.action(goal, [{ skill: cleanName, at }]);
    }

    /**
     * Called when an autonomous self-prompt turn produces text with no !command.
     * Issues at most `maxRepairsPerGoal` bounded decisionReviewNotice repairs per goal,
     * then lets the caller escalate when `exhausted` becomes true.
     */
    onAutonomousTurnNoCommand({ goalId = '', responseText = '' } = {}) {
        const key = String(goalId ?? '');
        const exhausted = this.noopRounds.end();
        const streak = this.noopRounds.streak;
        const review = this.retryEvidence.recordNoCommandRound({
            goalId: key || null,
            streak,
            responseText,
        });
        const served = this._repairsServed.get(key) ?? 0;
        let repairNotice = null;
        if (!exhausted && served < this.maxRepairsPerGoal) {
            this._repairsServed.set(key, served + 1);
            while (this._repairsServed.size > 16) {
                this._repairsServed.delete(this._repairsServed.keys().next().value);
            }
            repairNotice = decisionReviewNotice(review);
        }
        return { repairNotice, exhausted, streak, review };
    }

    getRetryEvidence() {
        return this.retryEvidence.snapshot();
    }
}

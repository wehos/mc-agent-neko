// evidence_reflection.js — 按结构化证据动态切单次 low 思考（源自 dsh-minecraft-agent/src/harness-reflection.mjs）。
//
// 核心约束：
//   1. 仅在基准思考档位为 'off' / 'none' 时才介入；绝不覆盖用户显式设置的非 off 思考档位。
//   2. 基于卡壳 / 连续报错 / 空口无命令 / 重复无效查询等结构化证据触发单次 low 思考。
//   3. 受 minIntervalMs 与 minRequests 双重冷却限制（冷却不阻塞请求，只返回原档位）。
//   4. 单次触发后，下一拍自动归还 off（并支持 lease 恢复，防止临时档位泄漏到后续请求）。
//   5. 绝不原地修改入参对象；不带 static prefix，避免被 _model_map.js 误扫描为 provider。

const OFF_EFFORTS = new Set(['off', 'none']);

function isOffEffort(effort) {
    return typeof effort === 'string' && OFF_EFFORTS.has(effort.trim().toLowerCase());
}

function stableKey(prefix, rawKey, fallback) {
    if (typeof rawKey === 'string' && rawKey.trim()) {
        return rawKey.trim().slice(0, 300);
    }
    return `${prefix}:${fallback}`;
}

/**
 * 将 DSH snapshot 或 Neko 简洁结构化 retryEvidence 统一规范化为 EvidenceReflection 可消费的 snapshot。
 * @param {any} input
 * @returns {object|null}
 */
export function normalizeEvidenceSnapshot(input) {
    if (!input || typeof input !== 'object') return null;
    const raw = typeof input.snapshot === 'function' ? input.snapshot() : input;
    if (!raw || typeof raw !== 'object') return null;

    // 已经是标准 snapshot（含 planReview / decisionReview / evidence 数组），直接拷贝一层避免 mutate 入参
    const out = {
        planReview: raw.planReview ?? null,
        decisionReview: raw.decisionReview ?? null,
        evidence: Array.isArray(raw.evidence) ? [...raw.evidence] : [],
    };

    const run = typeof raw.run === 'string' && raw.run ? raw.run : 'runtime';

    // 兼容单条证据对象：{ kind: 'stuck' | 'task' | 'consecutive_errors' | 'no_command' | ... }
    if (typeof raw.kind === 'string' && !Array.isArray(raw.evidence)) {
        const k = raw.kind.trim().toLowerCase();
        if (k === 'stuck' || k === 'noop') {
            out.evidence.push({
                kind: 'task',
                run,
                taskId: stableKey('stuck', raw.key || raw.signature || raw.taskId, raw.reason || 'stuck'),
                observation: 'unchanged',
                phase: raw.phase || 'blocked',
                attempts: Number.isSafeInteger(raw.attempts) ? raw.attempts : (Number.isSafeInteger(raw.count) ? raw.count : 0),
            });
        } else if (k === 'consecutive_errors' || k === 'error' || k === 'errors') {
            out.evidence.push({
                kind: 'consecutive_error',
                run,
                taskId: stableKey('error', raw.key || raw.signature || raw.sourceHash, raw.reason || 'error'),
                attempts: Number.isSafeInteger(raw.attempts) ? raw.attempts : (Number.isSafeInteger(raw.count) ? raw.count : 0),
            });
        } else if (k === 'no_command' || k === 'no_tool') {
            const rounds = Number.isSafeInteger(raw.noCommandRounds) ? raw.noCommandRounds
                : (Number.isSafeInteger(raw.noToolRounds) ? raw.noToolRounds
                    : (Number.isSafeInteger(raw.attempts) ? raw.attempts : (Number.isSafeInteger(raw.count) ? raw.count : 0)));
            out.evidence.push({
                kind: 'no_command',
                run,
                taskId: stableKey('no-command', raw.key || raw.signature, raw.reason || 'empty-reply'),
                attempts: rounds,
            });
        } else {
            out.evidence.push(raw);
        }
    }

    // 兼容 Neko 简洁计数型 retryEvidence：{ stuckCount, noopRounds, consecutiveErrors, noCommandRounds, noToolRounds, key }
    const stuckAttempts = Number.isSafeInteger(raw.stuckCount) ? raw.stuckCount
        : (Number.isSafeInteger(raw.noopRounds) ? raw.noopRounds : 0);
    if (stuckAttempts > 0) {
        out.evidence.push({
            kind: 'task',
            run,
            taskId: stableKey('stuck', raw.stuckKey || raw.key || raw.signature, raw.reason || 'stuck'),
            observation: 'unchanged',
            phase: raw.phase || 'blocked',
            attempts: stuckAttempts,
        });
    }

    if (Number.isSafeInteger(raw.consecutiveErrors) && raw.consecutiveErrors > 0) {
        out.evidence.push({
            kind: 'consecutive_error',
            run,
            taskId: stableKey('error', raw.errorKey || raw.key || raw.signature, raw.lastError || raw.reason || 'error'),
            attempts: raw.consecutiveErrors,
        });
    }

    const noCmdRounds = Number.isSafeInteger(raw.noCommandRounds) ? raw.noCommandRounds
        : (Number.isSafeInteger(raw.noToolRounds) ? raw.noToolRounds : 0);
    if (noCmdRounds > 0) {
        out.evidence.push({
            kind: 'no_command',
            run,
            taskId: stableKey('no-command', raw.noCommandKey || raw.key || raw.signature, raw.reason || 'no-command'),
            attempts: noCmdRounds,
        });
    }

    return out;
}

export class EvidenceReflection {
    constructor(config = {}, { now = Date.now, read = () => null, write = () => {} } = {}) {
        this.enabled = config.enabled === true;
        this.effort = config.effort ?? 'low';
        this.now = now;
        this.write = write;
        this.repairOnly = config.repairOnly === true;
        this.minIntervalMs = config.minIntervalMs ?? 180000;
        this.minRequests = config.minRequests ?? 24;
        this.attempts = config.attempts ?? 3;

        if (typeof this.effort !== 'string' || !this.effort.trim() || isOffEffort(this.effort)) {
            throw new Error('Reflection requires an explicit non-off thinking effort');
        }
        for (const [k, min] of [['minIntervalMs', 1000], ['minRequests', 1], ['attempts', 2]]) {
            if (!Number.isSafeInteger(this[k]) || this[k] < min) {
                throw new Error('Invalid reflection bound: ' + k);
            }
        }

        const saved = read();
        this.state = {
            schema: 'neko-mc-reflection/v1',
            requests: 0,
            selections: 0,
            lastAt: null,
            lastRequest: 0,
            lastEvidence: null,
            readbacksSeen: [],
            observationsSeen: [],
            eventWaitsSeen: [],
            readsSeen: [],
        };

        const validSchema = saved?.schema === this.state.schema || saved?.schema === 'dsh-mc-reflection/v1';
        if (
            validSchema
            && Number.isSafeInteger(saved.requests) && saved.requests >= 0
            && Number.isSafeInteger(saved.selections) && saved.selections >= 0
            && Number.isSafeInteger(saved.lastRequest) && saved.lastRequest >= 0
            && (saved.lastAt === null || Number.isFinite(saved.lastAt))
            && (saved.lastEvidence === null || typeof saved.lastEvidence === 'string')
        ) {
            this.state = {
                ...this.state,
                requests: saved.requests,
                selections: saved.selections,
                lastAt: saved.lastAt,
                lastRequest: saved.lastRequest,
                lastEvidence: saved.lastEvidence,
            };
        }

        this.state.readbacksSeen = Array.isArray(saved?.readbacksSeen)
            ? saved.readbacksSeen.filter(x => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,160}:readback:[a-f0-9]{64}:[a-f0-9]{64}$/.test(x)).slice(-8)
            : [];
        this.state.observationsSeen = Array.isArray(saved?.observationsSeen)
            ? saved.observationsSeen.filter(x => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,160}:observation:[a-f0-9]{64}:[a-f0-9]{64}(?::[a-f0-9]{64})?$/.test(x)).slice(-8)
            : [];
        this.state.eventWaitsSeen = Array.isArray(saved?.eventWaitsSeen)
            ? saved.eventWaitsSeen.filter(x => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,160}:event-wait:[a-f0-9]{64}$/.test(x)).slice(-8)
            : [];
        this.state.readsSeen = Array.isArray(saved?.readsSeen)
            ? saved.readsSeen.filter(x => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,160}:read-only:[a-f0-9]{64}:[a-f0-9]{64}$/.test(x)).slice(-8)
            : [];

        this.planRepairs = Array.isArray(saved?.planRepairs)
            ? saved.planRepairs.filter(x => typeof x?.key === 'string' && x.key.length <= 300 && Number.isSafeInteger(x.uses) && x.uses >= 0 && x.uses <= 2).slice(-16)
            : [];
        this.decisionRepairs = Array.isArray(saved?.decisionRepairs)
            ? saved.decisionRepairs.filter(x => typeof x?.key === 'string' && x.key.length <= 300 && x.uses === 1).slice(-16)
            : [];

        const lease = saved?.lease;
        this.lease = (
            lease
            && typeof lease.sessionId === 'string'
            && Number.isSafeInteger(lease.selectionSeq)
            && typeof lease.provider === 'string'
            && typeof lease.model === 'string'
            && isOffEffort(lease.originalEffort)
            && typeof lease.temporaryEffort === 'string'
        ) ? lease : null;

        this.lastStep = null;
        this.lastChoice = null;
        this._autoStep = 0;
    }

    get needsIntent() {
        return this.enabled || this.lease !== null;
    }

    save() {
        this.write({
            ...this.state,
            lease: this.lease,
            planRepairs: this.planRepairs,
            decisionRepairs: this.decisionRepairs,
        });
    }

    /**
     * 核心路由判定：给定当前请求基线配置 base 与结构化证据 snapshot，决定是否对本次请求切单次 low 思考。
     * @param {object} base  含 reasoningEffort（或 thinking）、provider、model 等字段的只读基线对象
     * @param {object|null} rawSnapshot  结构化证据或带 .snapshot() 的对象
     * @param {object} [meta]  { turn, step, signal, intent }
     * @returns {object} 若触发则返回新对象（绝不修改 base）；否则返回 resolved（或 base）
     */
    select(base, rawSnapshot, { turn, step, signal, intent } = {}) {
        if (signal?.aborted) return base;

        const effortKey = (base && typeof base === 'object' && 'reasoningEffort' in base)
            ? 'reasoningEffort'
            : ((base && typeof base === 'object' && 'thinking' in base) ? 'thinking' : 'reasoningEffort');
        const baseEffort = base?.[effortKey];

        // Lease 恢复：若上一次签发的临时 low 档位被调用方持久化传了回来，且归属未变，先自动归还 originalEffort。
        const owned = this.lease
            && intent?.sessionId === this.lease.sessionId
            && intent.selectionSeq === this.lease.selectionSeq
            && base?.provider === this.lease.provider
            && base?.model === this.lease.model;

        if (this.lease && !owned) {
            this.lease = null;
            this.save();
        }

        let resolved = base;
        if (owned && baseEffort === this.lease.temporaryEffort) {
            resolved = { ...base, [effortKey]: this.lease.originalEffort };
        } else if (owned && !isOffEffort(baseEffort)) {
            this.lease = null;
            this.save();
        }

        if (!this.enabled) return resolved;

        const id = (turn !== undefined || step !== undefined)
            ? `${turn ?? 0}:${step ?? 0}`
            : `auto:${++this._autoStep}`;
        const intentJson = JSON.stringify(intent ?? null);
        const sameIntent = this.lastChoice?.intent === intentJson;

        if (this.lastStep === id) {
            return sameIntent && this.lastChoice?.selected && isOffEffort(resolved?.[effortKey])
                ? { ...resolved, [effortKey]: this.effort }
                : resolved;
        }

        this.lastStep = id;
        this.lastChoice = { selected: false, reason: null, intent: intentJson };
        this.state.requests++;

        // 硬性守卫：用户显式设置的非 off 思考档位（low/medium/high/auto/undefined）绝不覆盖或降级。
        if (!isOffEffort(resolved?.[effortKey])) {
            return resolved;
        }

        const snapshot = normalizeEvidenceSnapshot(rawSnapshot);
        if (!snapshot) return resolved;

        const emitSelected = (reason, nextState = null) => {
            if (nextState) {
                this.state = nextState;
            } else {
                this.state = {
                    ...this.state,
                    selections: this.state.selections + 1,
                    lastAt: this.now(),
                    lastRequest: this.state.requests,
                };
            }
            this.lease = intent ? {
                ...intent,
                provider: resolved?.provider ?? '',
                model: resolved?.model ?? '',
                originalEffort: resolved[effortKey],
                temporaryEffort: this.effort,
            } : null;
            this.lastChoice = { selected: true, intent: intentJson, reason };
            this.save();
            return { ...resolved, [effortKey]: this.effort };
        };

        // 通道 1：连续失败计划修复（同一 key 最多 2 次，免普通冷却）
        const plan = snapshot.planReview?.priority;
        if (plan && typeof plan.key === 'string' && plan.key.length <= 300 && Number.isSafeInteger(plan.count) && plan.count >= 2) {
            let served = this.planRepairs.find(x => x.key === plan.key);
            if (!served) {
                served = { key: plan.key, uses: 0 };
                this.planRepairs.push(served);
                this.planRepairs = this.planRepairs.slice(-16);
            }
            if (served.uses < 2) {
                served.uses++;
                return emitSelected('repeated-failed-plan');
            }
        }

        // 通道 2：自主回合连续纯文字无工具/命令调用（同一 key 1 次，免普通冷却）
        const decision = snapshot.decisionReview?.priority;
        if (
            decision?.reviewNeeded === true
            && Number.isSafeInteger(decision.noToolRounds) && decision.noToolRounds >= 3
            && typeof decision.key === 'string' && decision.key.length > 0 && decision.key.length <= 300
            && (decision.protocol === undefined || (
                decision.protocol === 'agent-mc-decision-review/v1'
                && decision.knownIdle === true
                && decision.idleScope === 'registered-current-runtime'
                && Number.isSafeInteger(decision.toolsAvailable) && decision.toolsAvailable > 0
            ))
            && !this.decisionRepairs.some(x => x.key === decision.key)
        ) {
            this.decisionRepairs = [...this.decisionRepairs, { key: decision.key, uses: 1 }].slice(-16);
            return emitSelected('repeated-autonomous-replies-without-tool-calls');
        }

        if (this.repairOnly) return resolved;

        // 通道 3：常规结构化证据（受 minIntervalMs 与 minRequests 双重冷却）
        const evidence = snapshot.evidence ?? [];
        const rev = [...evidence].reverse();

        const task = rev.find(x => x.kind === 'task' && x.observation === 'unchanged' && x.attempts >= this.attempts);
        const method = rev.find(x => x.kind === 'method'
            && new Set(evidence.filter(y => y.kind === 'method' && y.sourceHash === x.sourceHash).map(y => y.methodId)).size >= 2);
        const consecutiveError = rev.find(x => x.kind === 'consecutive_error' && x.attempts >= this.attempts);
        const noCommand = rev.find(x => x.kind === 'no_command' && x.attempts >= this.attempts);
        const admission = rev.find(x => x.kind === 'admission' && x.dispatched === false && x.rejectionKind === 'repeat' && x.attempts >= this.attempts);
        const validation = rev.find(x => x.kind === 'validation' && x.dispatched === false && x.attempts >= this.attempts);

        const signatureOf = (item) => {
            const runPrefix = item.run ?? 'runtime';
            if (item.kind === 'readback') return `${runPrefix}:readback:${item.resourceHash}:${item.revision}`;
            if (item.kind === 'observation') return `${runPrefix}:observation:${item.selection}:${item.revision}${item.scopeHash ? ':' + item.scopeHash : ''}`;
            if (item.kind === 'eventWait') return `${runPrefix}:event-wait:${item.revision}`;
            if (item.kind === 'readOnly') return `${runPrefix}:read-only:${item.selectorHash}:${item.revision}`;
            if (item.kind === 'validation') return `${runPrefix}:validation:${item.tool}:${item.schemaHash}:${item.argsHash}`;
            return `${runPrefix}:${item.kind}:${item.taskId ?? item.sourceHash ?? item.requestId ?? 'default'}`;
        };

        const readback = rev.find(x => x.kind === 'readback' && x.historical === true && x.attempts >= this.attempts
            && !this.state.readbacksSeen.includes(signatureOf(x)));
        const observation = rev.find(x => x.kind === 'observation' && x.historical === false && x.attempts >= this.attempts
            && !this.state.observationsSeen.includes(signatureOf(x)));
        const eventWait = rev.find(x => x.kind === 'eventWait' && x.historical === false && x.attempts >= this.attempts
            && !this.state.eventWaitsSeen.includes(signatureOf(x)));
        const readOnly = rev.find(x => x.kind === 'readOnly' && x.knownIdle === true && x.attempts >= this.attempts
            && !this.state.readsSeen.includes(signatureOf(x)));

        const primary = validation ?? task ?? method ?? consecutiveError ?? noCommand ?? admission;
        const item = (primary && signatureOf(primary) !== this.state.lastEvidence)
            ? primary
            : (readback ?? observation ?? eventWait ?? readOnly);
        if (!item) return resolved;

        const signature = signatureOf(item);
        const now = this.now();
        if (
            this.state.selections > 0
            && (now - this.state.lastAt < this.minIntervalMs || this.state.requests - this.state.lastRequest < this.minRequests)
        ) {
            return resolved;
        }

        const isQueryKind = ['readback', 'observation', 'eventWait', 'readOnly'].includes(item.kind);
        const nextState = {
            ...this.state,
            selections: this.state.selections + 1,
            lastAt: now,
            lastRequest: this.state.requests,
            lastEvidence: isQueryKind ? this.state.lastEvidence : signature,
            readbacksSeen: item.kind === 'readback' ? [...this.state.readbacksSeen, signature].slice(-8) : this.state.readbacksSeen,
            observationsSeen: item.kind === 'observation' ? [...this.state.observationsSeen, signature].slice(-8) : this.state.observationsSeen,
            eventWaitsSeen: item.kind === 'eventWait' ? [...this.state.eventWaitsSeen, signature].slice(-8) : this.state.eventWaitsSeen,
            readsSeen: item.kind === 'readOnly' ? [...this.state.readsSeen, signature].slice(-8) : this.state.readsSeen,
        };

        const reason = item.kind === 'validation' ? 'repeated-core-schema-rejection'
            : item.kind === 'readOnly' ? 'repeated-unchanged-read-only-result'
            : item.kind === 'eventWait' ? 'repeated-events-without-current-execution'
            : item.kind === 'observation' ? 'repeated-unchanged-current-observation'
            : item.kind === 'readback' ? 'repeated-unchanged-historical-readback'
            : item.kind === 'admission' ? 'repeated-core-admission-rejection'
            : item.kind === 'method' ? 'repeated-method-error'
            : item.kind === 'consecutive_error' ? 'repeated-consecutive-errors'
            : item.kind === 'no_command' ? 'repeated-replies-without-command'
            : item.phase === 'completed' ? 'repeated-completed-without-observed-change'
            : 'repeated-blocked-without-observed-change';

        return emitSelected(reason, nextState);
    }

    /**
     * Prompter 便捷封装：给定基准思考档位与结构化证据，返回本次是否需要单次 thinkingOverride。
     * @param {string} baseThinking  例如 'off' / 'low' / 'auto'
     * @param {object|null} retryEvidence
     * @param {object} [meta]  { turn, step, signal, provider, model }
     * @returns {{ thinkingOverride: string|null, selected: boolean, reason: string|null }}
     */
    selectThinking(baseThinking, retryEvidence, meta = {}) {
        const base = {
            provider: meta.provider ?? '',
            model: meta.model ?? '',
            reasoningEffort: baseThinking,
        };
        const out = this.select(base, retryEvidence, meta);
        const selected = this.lastChoice?.selected === true && out.reasoningEffort !== baseThinking;
        return {
            thinkingOverride: selected ? out.reasoningEffort : null,
            selected,
            reason: selected ? (this.lastChoice?.reason ?? null) : null,
        };
    }

    snapshot() {
        return {
            enabled: this.enabled,
            effort: this.effort,
            requestSelections: this.state.selections,
            requestsConsidered: this.state.requests,
            lastAt: this.state.lastAt,
            lastReason: this.lastChoice?.reason ?? null,
            minIntervalMs: this.minIntervalMs,
            minRequests: this.minRequests,
            note: 'selection metadata; dispatched inference and usage are measured by the model client',
        };
    }
}

export default { EvidenceReflection, normalizeEvidenceSnapshot };

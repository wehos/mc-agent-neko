/**
 * Structure-preserving tool receipt budgeting and soft-error detection.
 *
 * Adapted from dsh-minecraft-agent (`harness-budget.mjs` & `mc-execution.ts`):
 * - `boundedJsonReceipt`: shrinks large JSON receipts by progressively trimming
 *   large strings/arrays and bulk fields while keeping root control/meta/identity
 *   fields intact and guaranteeing the output remains valid parseable JSON.
 * - `capBlocks`: enforces a character budget across `{ type: 'text', text }`
 *   blocks without slicing JSON objects into broken fragments.
 * - `looksLikeToolError`: detects tool/action outputs that report failure in
 *   their return value without throwing an exception.
 */

const PROTECTED_ROOT_KEYS = new Set(['projection', 'control', 'meta']);
const PROTECTED_IDENTITY_KEYS = new Set([
    'id',
    'requestId',
    'requestKey',
    'run',
    'run_id',
    'task_id',
    'cursor',
    'protocol',
    'kind',
    'phase',
    'revision',
    'sourceHash',
    'outcome_kind',
    'status',
]);
const BULK_DROP_KEYS = ['blobs', 'events', 'text', 'data', 'output', 'logs'];

/**
 * Keep the model boundary parseable. Typed root metadata/control and execution
 * identities are never cut into JSON fragments. The budget is soft only if
 * those irreducible identities exceed it.
 *
 * @param {Record<string, unknown>} value
 * @param {number} max
 * @param {number} [originalChars]
 * @returns {string}
 */
export function boundedJsonReceipt(value, max, originalChars) {
    const clone = JSON.parse(JSON.stringify(value));
    const initialText = JSON.stringify(clone);
    const origLen = Number.isFinite(originalChars) ? originalChars : initialText.length;

    if (Number.isFinite(max) && max > 0 && initialText.length <= max) {
        return initialText;
    }

    const partial = new Set();
    const note = {
        truncated: true,
        originalChars: origLen,
        original: 'action/event archive',
        partialFields: [],
    };
    clone.projection = note;

    const mark = (path) => {
        if (path && path.length > 0) {
            partial.add(path[0]);
            note.partialFields = [...partial];
        }
    };

    const candidates = (object, path = [], out = []) => {
        if (!object || typeof object !== 'object') return out;
        for (const [key, v] of Object.entries(object)) {
            const p = [...path, key];
            if (PROTECTED_ROOT_KEYS.has(p[0])) continue;
            if (p[0] === 'execution' && p[1] !== 'evidence') continue;

            if (typeof v === 'string' && v.length > 81 && !PROTECTED_IDENTITY_KEYS.has(key)) {
                out.push({
                    object,
                    key,
                    path: p,
                    size: v.length,
                    reduce: () => v.slice(0, Math.max(80, Math.floor(v.length / 2))) + '…',
                });
            } else if (Array.isArray(v) && v.length > 0) {
                out.push({
                    object,
                    key,
                    path: p,
                    size: JSON.stringify(v).length,
                    reduce: () => v.slice(0, Math.floor(v.length / 2)),
                });
            }
            if (v && typeof v === 'object') {
                candidates(v, p, out);
            }
        }
        return out;
    };

    const budget = Math.max(0, Number.isFinite(max) ? max : 0);
    let text = JSON.stringify(clone);
    for (let i = 0; i < 64 && text.length > budget; i++) {
        const item = candidates(clone).sort((a, b) => b.size - a.size)[0];
        if (!item) break;
        item.object[item.key] = item.reduce();
        mark(item.path);
        text = JSON.stringify(clone);
    }

    for (const key of BULK_DROP_KEYS) {
        if (text.length > budget && key in clone) {
            delete clone[key];
            mark([key]);
            text = JSON.stringify(clone);
        }
    }

    if (text.length > budget && clone.execution && typeof clone.execution === 'object' && 'evidence' in clone.execution) {
        delete clone.execution.evidence;
        mark(['execution']);
        text = JSON.stringify(clone);
    }

    return text;
}

function truncateHeadTail(text, budget) {
    const kept = Math.max(0, Math.floor(budget));
    if (text.length <= kept) return text;
    const omitted = Math.max(0, text.length - kept);
    if (kept === 0) {
        return `…[回执已截断 ${omitted} 字]`;
    }
    const headLen = Math.ceil(kept / 2);
    const tailLen = kept - headLen;
    if (tailLen <= 0) {
        return text.slice(0, headLen) + `…[回执已截断 ${omitted} 字]`;
    }
    return `${text.slice(0, headLen)}\n…[回执已截断 ${omitted} 字]\n${text.slice(text.length - tailLen)}`;
}

/**
 * Model-visible receipt cap across content blocks.
 * JSON object blocks are shrunk via `boundedJsonReceipt` so JSON is never shredded.
 * Plain-text blocks preserve both head and tail so terminal outcomes/errors are not lost.
 *
 * @param {Array<{ type: string, text?: string, [k: string]: unknown }>} blocks
 * @param {number} [max=1500]
 */
export function capBlocks(blocks, max = 1500) {
    if (!Array.isArray(blocks) || !(max > 0)) return blocks;
    let left = max;
    return blocks.map((block) => {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
        if (block.text.length <= left) {
            left -= block.text.length;
            return block;
        }

        let json;
        try {
            json = JSON.parse(block.text);
        } catch {
            json = null;
        }
        if (json && typeof json === 'object' && !Array.isArray(json)) {
            const text = boundedJsonReceipt(json, Math.max(0, left), block.text.length);
            left = Math.max(0, left - text.length);
            return { ...block, text };
        }

        const text = truncateHeadTail(block.text, left);
        left = 0;
        return { ...block, text };
    });
}

/**
 * Convenience wrapper for capping a single receipt string.
 *
 * @param {string} rawText
 * @param {number} [max=1500]
 * @returns {string}
 */
export function capReceiptText(rawText, max = 1500) {
    const str = rawText == null ? '' : String(rawText);
    if (!(max > 0) || str.length <= max) return str;
    const capped = capBlocks([{ type: 'text', text: str }], max);
    return capped[0]?.text ?? str;
}

/**
 * Detect tool/action results that report failure in their returned payload
 * without throwing an exception.
 *
 * @param {unknown} result
 * @returns {boolean}
 */
export function looksLikeToolError(result) {
    if (result == null) return false;

    if (typeof result === 'object') {
        if (result.isError === true || result.ok === false || result.failed === true) {
            return true;
        }
        if (typeof result.error === 'string' && result.error.trim().length > 0) {
            return true;
        }
    }

    const probe = () => {
        if (typeof result === 'string') return result;
        if (result && typeof result === 'object') {
            if (typeof result.message === 'string') return result.message;
            if (typeof result.text === 'string') return result.text;
        }
        return '';
    };

    const raw = probe().trim();
    if (!raw) return false;

    if (
        raw.startsWith('tool error:') ||
        raw.startsWith('ERROR:') ||
        raw.startsWith('Error:') ||
        raw.startsWith('!!Code threw exception!!')
    ) {
        return true;
    }

    if (raw.startsWith('{') && raw.endsWith('}')) {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                if (parsed.isError === true || parsed.ok === false || parsed.failed === true) {
                    return true;
                }
                if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
                    return true;
                }
            }
        } catch {
            // Fall through to text heuristics
        }
    }

    return /unavailable|not connected|尚未|失败|超时|timeout/i.test(raw.slice(0, 120)) && raw.length < 400;
}

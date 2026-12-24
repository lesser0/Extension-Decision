/**
 * Decision Engine client supporting Gemini Decisions, Jev / System One, and OpenAI Decisions.
 * Handles question normalization, validation, wire-format translation, chunked fail-fast concurrency,
 * and threshold/confidence scoring.
 * Production routes requests through SillyTavern v1.20+ Keyed Provider Requests so keys stay server-side.
 */

import { tr } from './i18n.js';

export const API_FORMATS = Object.freeze({
    GEMINI: 'gemini',
    JEV: 'jev',
    OPENAI: 'openai',
});

export const AUTH_MODES = Object.freeze({
    X_GOOG_API_KEY: 'x-goog-api-key',
    BEARER: 'bearer',
});

export const QUESTION_TYPES = Object.freeze({
    NOUL: 'noul',
    CHOICE: 'choice',
    SCORE: 'score',
});

export const FORMAT_DEFAULTS = Object.freeze({
    [API_FORMATS.GEMINI]: Object.freeze({
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        model: 'gemini-decision-2',
        authMode: AUTH_MODES.X_GOOG_API_KEY,
        placeholderEndpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        maxContextLength: 50000,
        questionContextReserve: 10000,
        maxQuestionsPerRequest: 1000,
    }),
    [API_FORMATS.JEV]: Object.freeze({
        endpoint: 'https://api.typesafe.ai/v1/systemone',
        model: 'jev-latest',
        authMode: AUTH_MODES.BEARER,
        placeholderEndpoint: 'https://api.typesafe.ai/v1/systemone',
        maxContextLength: 64000,
        maxPerQuestionContext: 32000,
        questionContextReserve: 10000,
        maxQuestionsPerRequest: 1000,
    }),
    [API_FORMATS.OPENAI]: Object.freeze({
        endpoint: 'https://api.openai.com/v1/decisions',
        model: 'gpt-6-luna',
        authMode: AUTH_MODES.BEARER,
        placeholderEndpoint: 'https://api.openai.com/v1/decisions',
        maxContextLength: 128000,
        questionContextReserve: 20000,
        maxQuestionsPerRequest: 400,
    }),
});

export const MIN_CONTEXT_LENGTH = 1024;
export const MAX_CONTEXT_LENGTH_LIMIT = 2000000;
export const MIN_QUESTIONS_PER_REQUEST = 1;
export const MAX_QUESTIONS_PER_REQUEST_LIMIT = 10000;
export const MIN_QUESTION_CONTEXT_RESERVE = 64;
export const MAX_QUESTION_CONTEXT_RESERVE_LIMIT = MAX_CONTEXT_LENGTH_LIMIT;
const DEFAULT_QUESTION_CONTEXT_RESERVE = 10000;

const BASE_FRAMING_TOKENS = 128;
const SAFETY_MARGIN_RATIO = 0.08;
const QUESTION_FRAMING_TOKENS = 16;
const TRUNCATION_MARKER = '\n...\n';
const DEFAULT_CONCURRENCY = 4;
const REQUEST_ERROR_META_KEYS = ['url', 'status', 'responseBody', 'keyId', 'keyIndex', 'keyCount'];

/**
 * Attaches non-secret request context metadata onto an error object so callers can attribute
 * failures to both source and (in multi-key mode) key ID without exposing secrets.
 * @param {any} error Original thrown value
 * @param {Record<string, any>} meta Metadata fields to merge
 * @returns {Error}
 */
function attachRequestErrorMeta(error, meta) {
    const err = error instanceof Error
        ? error
        : new Error(String(error ?? 'Unknown error'));
    const existing = err.decisionRequest && typeof err.decisionRequest === 'object'
        ? err.decisionRequest
        : {};
    /** @type {Record<string, any>} */
    const next = { ...existing };
    if (meta && typeof meta === 'object') {
        for (const key of REQUEST_ERROR_META_KEYS) {
            if (meta[key] !== undefined) {
                next[key] = meta[key];
            }
        }
    }
    err.decisionRequest = next;
    return err;
}

/**
 * Formats an error with its calling source, distinguishing Decision request errors
 * (including multi-key `keyId` when present) from local extension errors.
 * @param {string} source Human-readable or API source label
 * @param {any} error Thrown error or value
 * @returns {string}
 */
export function formatDecisionError(source, error) {
    const rawMessage = error instanceof Error
        ? (error.message || error.name)
        : String(error ?? 'Unknown error');
    const requestMeta = error?.decisionRequest && typeof error.decisionRequest === 'object'
        ? error.decisionRequest
        : null;
    if (requestMeta) {
        const detail = requestMeta.keyId
            ? tr('{error} (key ID: {keyId})', { error: rawMessage, keyId: requestMeta.keyId })
            : rawMessage;
        return tr('Decision ({source}): Request failed: {error}', { source, error: detail });
    }
    return tr('Decision ({source}) failed: {error}', { source, error: rawMessage });
}

/**
 * Creates a deduplicating error reporter that logs to console and optionally notifies via toast
 * at most once per error object across nested call chains.
 * @param {object} [options={}] Reporter callbacks
 * @param {(message: string) => void} [options.notifyError] Toast notifier
 * @param {(...args: any[]) => void} [options.logError] Console logger
 * @param {() => boolean} [options.shouldNotify] Predicate controlling whether toast notifications are shown
 * @returns {(source: string, error: any, meta?: Record<string, any>|null, options?: { forceNotify?: boolean }) => boolean}
 */
export function createErrorReporter({
    notifyError = msg => globalThis.toastr?.error?.(msg),
    logError = (...args) => console.error(...args),
    shouldNotify = () => true,
} = {}) {
    const reportedErrors = new WeakSet();

    return function reportError(source, error, meta = null, { forceNotify = false } = {}) {
        if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
            if (reportedErrors.has(error)) {
                return false;
            }
            reportedErrors.add(error);
        }

        const requestMeta = error?.decisionRequest && typeof error.decisionRequest === 'object'
            ? error.decisionRequest
            : null;
        /** @type {Record<string, any>} */
        const consoleMeta = {};
        if (requestMeta) {
            for (const key of REQUEST_ERROR_META_KEYS) {
                if (requestMeta[key] !== undefined) {
                    consoleMeta[key] = requestMeta[key];
                }
            }
        }
        if (meta && typeof meta === 'object') {
            Object.assign(consoleMeta, meta);
        }

        const prefix = requestMeta
            ? `[Decision] ${source} — Decision request failed:`
            : `[Decision] ${source} failed:`;
        if (Object.keys(consoleMeta).length > 0) {
            logError(prefix, error, consoleMeta);
        } else {
            logError(prefix, error);
        }
        if (forceNotify || shouldNotify()) {
            notifyError(formatDecisionError(source, error));
        }
        return true;
    };
}

const lastUsedKeyIdByHost = new Map();
const hostRotationQueues = new Map();

/**
 * Clears round-robin cursor state for a specific host or all hosts.
 * @param {string|null} [host=null] Lowercased or raw host name; omit to clear all
 */
export function resetKeyRotationState(host = null) {
    if (host) {
        lastUsedKeyIdByHost.delete(String(host).trim().toLowerCase());
    } else {
        lastUsedKeyIdByHost.clear();
    }
}

function normalizeKeyEntries(rawKeys) {
    if (!Array.isArray(rawKeys)) {
        return [];
    }
    return rawKeys.filter(entry => entry && typeof entry.id === 'string' && entry.id.length > 0);
}

function selectNextKey(host, keys) {
    const lastUsedId = lastUsedKeyIdByHost.get(host);
    if (lastUsedId !== undefined) {
        const lastIndex = keys.findIndex(k => k.id === lastUsedId);
        if (lastIndex !== -1) {
            const index = (lastIndex + 1) % keys.length;
            return { key: keys[index], index };
        }
    }
    const activeIndex = keys.findIndex(k => k.active === true);
    const index = activeIndex !== -1 ? activeIndex : 0;
    return { key: keys[index], index };
}

function createAbortError(signal) {
    return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

function waitForPromiseOrAbort(promise, signal) {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        return Promise.reject(createAbortError(signal));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            () => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            },
            () => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            },
        );
    });
}

async function withHostRotationLock(host, signal, fn) {
    const prev = hostRotationQueues.get(host) ?? Promise.resolve();
    let releaseGate;
    const gate = new Promise((resolve) => {
        releaseGate = resolve;
    });
    // Chain the queue tail before awaiting so an early abort never unlocks subsequent waiters prematurely.
    const tail = prev.then(() => gate, () => gate);
    hostRotationQueues.set(host, tail);

    try {
        await waitForPromiseOrAbort(prev, signal);
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        return await fn();
    } finally {
        releaseGate();
        if (hostRotationQueues.get(host) === tail) {
            hostRotationQueues.delete(host);
        }
    }
}

/**
 * Conservatively estimates token count synchronously without network/tokenizer overhead.
 * ASCII characters count ~0.3 tokens (approx. 3.33 chars/token); non-ASCII/CJK count ~1.2 tokens.
 * @param {any} text Input text
 * @returns {number}
 */
export function estimateTokens(text) {
    if (!text) {
        return 0;
    }
    const str = typeof text === 'string' ? text : String(text);
    if (!str) {
        return 0;
    }
    let asciiCount = 0;
    let nonAsciiCount = 0;
    for (let i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) <= 0x7f) {
            asciiCount++;
        } else {
            nonAsciiCount++;
        }
    }
    return Math.ceil((asciiCount * 3 + nonAsciiCount * 12) / 10);
}

function findMaxPrefixLength(str, budget, estimate) {
    if (budget <= 0 || !str) {
        return 0;
    }
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (estimate(str.slice(0, mid)) <= budget) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return lo;
}

function findMaxSuffixStart(str, budget, estimate) {
    if (budget <= 0 || !str) {
        return str.length;
    }
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (estimate(str.slice(mid)) <= budget) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    return lo;
}

/**
 * Truncates text to fit within `maxTokens`, preserving the head and tail when possible.
 * Returns the original string untouched when it already fits.
 * @param {any} text Input text
 * @param {number} maxTokens Maximum allowed tokens
 * @param {{ estimate?: (s: string) => number, headRatio?: number }} [options={}] Truncation options
 * @returns {string}
 */
export function truncateTextToTokenBudget(text, maxTokens, { estimate = estimateTokens, headRatio = 0.2 } = {}) {
    if (!text || maxTokens <= 0) {
        return '';
    }
    const str = typeof text === 'string' ? text : String(text);
    if (estimate(str) <= maxTokens) {
        return str;
    }
    if (headRatio <= 0) {
        return str.slice(findMaxSuffixStart(str, maxTokens, estimate));
    }
    const markerTokens = estimate(TRUNCATION_MARKER);
    if (maxTokens <= markerTokens + 4) {
        return str.slice(findMaxSuffixStart(str, maxTokens, estimate));
    }
    const usable = maxTokens - markerTokens;
    const headBudget = Math.floor(usable * headRatio);
    const tailBudget = usable - headBudget;
    const headEnd = findMaxPrefixLength(str, headBudget, estimate);
    const tailStart = findMaxSuffixStart(str, tailBudget, estimate);
    if (headEnd >= tailStart) {
        return str;
    }
    return `${str.slice(0, headEnd)}${TRUNCATION_MARKER}${str.slice(tailStart)}`;
}

/**
 * Estimates total token weight of a normalized question item including protocol framing and criteria.
 * @param {{ id?: string, type?: string, instructions?: string, criteria?: any }} item Question item
 * @param {(s: string) => number} [estimate=estimateTokens] Token estimator
 * @returns {number}
 */
function estimateQuestionTokens(item, estimate = estimateTokens) {
    if (!item || typeof item !== 'object') {
        return 0;
    }
    let total = QUESTION_FRAMING_TOKENS + estimate(item.id) + estimate(item.instructions);
    if (item.type === QUESTION_TYPES.CHOICE) {
        const { list } = normalizeChoiceCriteria(item.criteria);
        for (const option of list) {
            total += 4 + estimate(option.value) + estimate(option.description);
        }
    } else if (item.type === QUESTION_TYPES.SCORE) {
        const { strings } = normalizeScoreCriteria(item.criteria);
        for (const level of strings) {
            total += 2 + estimate(level);
        }
    } else if (item.criteria && typeof item.criteria === 'object' && !Array.isArray(item.criteria)) {
        total += estimate(JSON.stringify(item.criteria));
    }
    return total;
}

/**
 * Splits a configured context window into safe per-request, per-question, and input budgets
 * after subtracting safety margin, framing overhead, and reserved question space.
 * @param {object} params Budget parameters
 * @param {number} params.maxContextLength Total request context limit
 * @param {number} [params.maxPerQuestionContext] Optional per-question context limit (e.g. Jev)
 * @param {number|null} [params.questionContextReserve=null] Optional explicit max tokens reserved for questions
 * @param {number} [params.defaultQuestionContextReserve=DEFAULT_QUESTION_CONTEXT_RESERVE] Format default fixed reserve used when unset
 * @param {number} [params.totalQuestionTokens=0] Sum of estimated tokens across all candidate questions
 * @param {number} [params.largestQuestionTokens=0] Largest single question's estimated tokens
 * @returns {{ effectiveBudget: number, effectivePerQuestionBudget: number, maxInputTokens: number, singleQuestionCap: number, maxQuestionReserve: number }}
 */
function computeContextBudget({
    maxContextLength,
    maxPerQuestionContext = maxContextLength,
    questionContextReserve = null,
    defaultQuestionContextReserve = DEFAULT_QUESTION_CONTEXT_RESERVE,
    totalQuestionTokens = 0,
    largestQuestionTokens = 0,
}) {
    const effectiveBudget = Math.max(
        128,
        maxContextLength - Math.ceil(maxContextLength * SAFETY_MARGIN_RATIO) - BASE_FRAMING_TOKENS,
    );
    const perQBase = maxPerQuestionContext ?? maxContextLength;
    const effectivePerQuestionBudget = Math.max(
        128,
        perQBase - Math.ceil(perQBase * SAFETY_MARGIN_RATIO) - BASE_FRAMING_TOKENS,
    );
    const hasExplicitReserve = questionContextReserve !== null
        && questionContextReserve !== undefined
        && Number.isFinite(Number(questionContextReserve));
    const maxAllowedReserve = Math.max(64, effectiveBudget - 64);
    let maxReserve;
    if (hasExplicitReserve) {
        maxReserve = Math.min(maxAllowedReserve, Math.max(MIN_QUESTION_CONTEXT_RESERVE, Math.floor(Number(questionContextReserve))));
    } else {
        const baseDefault = Number.isFinite(Number(defaultQuestionContextReserve))
            ? Math.max(MIN_QUESTION_CONTEXT_RESERVE, Math.floor(Number(defaultQuestionContextReserve)))
            : DEFAULT_QUESTION_CONTEXT_RESERVE;
        maxReserve = Math.min(baseDefault, Math.max(64, Math.floor(effectiveBudget * 0.5)));
    }
    const desiredReserve = totalQuestionTokens > 0
        ? Math.min(maxReserve, Math.max(largestQuestionTokens + 64, Math.min(totalQuestionTokens + 64, maxReserve)))
        : maxReserve;

    let maxInputTokens = Math.max(64, effectiveBudget - desiredReserve);
    if (effectivePerQuestionBudget < effectiveBudget) {
        const perQMaxReserve = hasExplicitReserve
            ? Math.min(Math.max(64, effectivePerQuestionBudget - 64), maxReserve)
            : Math.min(maxReserve, Math.max(64, Math.floor(effectivePerQuestionBudget * 0.5)));
        const perQReserve = Math.min(perQMaxReserve, Math.max(64, largestQuestionTokens + 64));
        maxInputTokens = Math.min(maxInputTokens, Math.max(64, effectivePerQuestionBudget - perQReserve));
    }

    const singleQuestionCap = hasExplicitReserve
        ? Math.max(64, Math.min(Math.max(64, effectivePerQuestionBudget - 64), maxReserve))
        : Math.max(64, Math.min(Math.floor(effectivePerQuestionBudget * 0.5), maxReserve));

    return {
        effectiveBudget,
        effectivePerQuestionBudget,
        maxInputTokens,
        singleQuestionCap,
        maxQuestionReserve: maxReserve,
    };
}

function resolveOptionalPositiveInt(rawValue, minValue, maxValue) {
    if (rawValue === null || rawValue === undefined || typeof rawValue === 'boolean') {
        return null;
    }
    const text = String(rawValue).trim();
    if (text === '') {
        return null;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
        return null;
    }
    return Math.min(maxValue, Math.max(minValue, Math.floor(parsed)));
}

function resolveFormatLimits(defaults, rawMaxContextLength, rawMaxQuestionsPerRequest, rawQuestionContextReserve) {
    const explicitMaxContext = resolveOptionalPositiveInt(rawMaxContextLength, MIN_CONTEXT_LENGTH, MAX_CONTEXT_LENGTH_LIMIT);
    const maxContextLength = explicitMaxContext ?? defaults.maxContextLength;
    const maxPerQuestionContext = (
        defaults.maxPerQuestionContext !== undefined
        && !(explicitMaxContext !== null && explicitMaxContext > defaults.maxContextLength)
    )
        ? Math.min(maxContextLength, defaults.maxPerQuestionContext)
        : maxContextLength;
    const maxQuestionsPerRequest = resolveOptionalPositiveInt(
        rawMaxQuestionsPerRequest,
        MIN_QUESTIONS_PER_REQUEST,
        MAX_QUESTIONS_PER_REQUEST_LIMIT,
    ) ?? defaults.maxQuestionsPerRequest;
    const explicitQuestionReserve = resolveOptionalPositiveInt(
        rawQuestionContextReserve,
        MIN_QUESTION_CONTEXT_RESERVE,
        MAX_QUESTION_CONTEXT_RESERVE_LIMIT,
    );
    const questionContextReserve = explicitQuestionReserve ?? defaults.questionContextReserve;
    const isQuestionContextReserveCustom = explicitQuestionReserve !== null;

    return { maxContextLength, maxPerQuestionContext, maxQuestionsPerRequest, questionContextReserve, isQuestionContextReserveCustom };
}

function resolveEffectiveLimits(apiConfig, { maxContextLength, maxQuestionsPerRequest, questionContextReserve } = {}) {
    const defaults = FORMAT_DEFAULTS[apiConfig.apiFormat] ?? FORMAT_DEFAULTS[API_FORMATS.GEMINI];
    const overrideLimits = resolveFormatLimits(defaults, maxContextLength, maxQuestionsPerRequest);
    const effectiveMaxContextLength = maxContextLength !== undefined && maxContextLength !== null
        ? overrideLimits.maxContextLength
        : apiConfig.maxContextLength;
    const effectiveMaxPerQuestionContext = maxContextLength !== undefined && maxContextLength !== null
        ? overrideLimits.maxPerQuestionContext
        : (apiConfig.maxPerQuestionContext ?? apiConfig.maxContextLength);
    const effectiveMaxQuestionsPerRequest = maxQuestionsPerRequest !== undefined && maxQuestionsPerRequest !== null
        ? overrideLimits.maxQuestionsPerRequest
        : apiConfig.maxQuestionsPerRequest;
    const hasExplicitReserveOverride = questionContextReserve !== undefined && questionContextReserve !== null;
    const effectiveExplicitReserve = questionContextReserve === null
        ? null
        : (hasExplicitReserveOverride
            ? resolveOptionalPositiveInt(questionContextReserve, MIN_QUESTION_CONTEXT_RESERVE, MAX_QUESTION_CONTEXT_RESERVE_LIMIT)
            : (apiConfig.isQuestionContextReserveCustom ? apiConfig.questionContextReserve : null));
    return {
        defaults,
        maxContextLength: effectiveMaxContextLength,
        maxPerQuestionContext: effectiveMaxPerQuestionContext,
        maxQuestionsPerRequest: effectiveMaxQuestionsPerRequest,
        effectiveExplicitReserve,
        defaultQuestionContextReserve: defaults.questionContextReserve,
    };
}

function summarizeTokenCounts(itemTokenCounts) {
    let totalQuestionTokens = 0;
    let largestQuestionTokens = 0;
    for (const count of itemTokenCounts) {
        totalQuestionTokens += count;
        if (count > largestQuestionTokens) {
            largestQuestionTokens = count;
        }
    }
    return { totalQuestionTokens, largestQuestionTokens };
}

/**
 * Resolves the effective request/input token budget and per-question cap for a config and question list.
 * @param {ReturnType<typeof resolveApiConfig> | object} configOrSettings Resolved API config or raw settings
 * @param {Array<{ id?: string, type?: string, instructions?: string, criteria?: any }>} [items=[]] Question items
 * @param {object} [options={}] Optional per-call overrides and token estimator
 * @param {number|null} [options.maxContextLength] Optional max context length override
 * @param {number|null} [options.questionContextReserve] Optional reserve override (null reverts to format default)
 * @param {number|null} [options.maxQuestionsPerRequest] Optional batch question cap override
 * @param {(s: string) => number} [options.estimateTokens=estimateTokens] Token estimator
 * @returns {{ apiConfig: object, defaults: object, maxContextLength: number, maxPerQuestionContext: number, maxQuestionsPerRequest: number, effectiveExplicitReserve: number|null, defaultQuestionContextReserve: number, totalQuestionTokens: number, largestQuestionTokens: number, itemTokenCounts: number[], budget: ReturnType<typeof computeContextBudget> }}
 */
export function resolveRequestBudget(configOrSettings, items = [], options = {}) {
    const apiConfig = (configOrSettings && typeof configOrSettings === 'object' && configOrSettings.isEndpointValid !== undefined)
        ? configOrSettings
        : resolveApiConfig(configOrSettings);
    const estimate = typeof options.estimateTokens === 'function' ? options.estimateTokens : estimateTokens;
    const limits = resolveEffectiveLimits(apiConfig, options);
    const itemTokenCounts = Array.isArray(items)
        ? items.map(item => estimateQuestionTokens(item, estimate))
        : [];
    const { totalQuestionTokens, largestQuestionTokens } = summarizeTokenCounts(itemTokenCounts);
    const budget = computeContextBudget({
        maxContextLength: limits.maxContextLength,
        maxPerQuestionContext: limits.maxPerQuestionContext,
        questionContextReserve: limits.effectiveExplicitReserve,
        defaultQuestionContextReserve: limits.defaultQuestionContextReserve,
        totalQuestionTokens,
        largestQuestionTokens,
    });
    return {
        apiConfig,
        ...limits,
        totalQuestionTokens,
        largestQuestionTokens,
        itemTokenCounts,
        budget,
    };
}

/**
 * Returns the SillyTavern v1 `providerRequests` API when supported, otherwise null.
 * @returns {any|null}
 */
export function getProviderRequests() {
    const providerRequests = globalThis.SillyTavern?.getContext?.()?.providerRequests;
    if (!providerRequests || providerRequests.apiVersion !== 1) {
        return null;
    }
    return providerRequests;
}

/**
 * Normalizes a question type alias into one of `QUESTION_TYPES`.
 * @param {string|undefined} rawType Raw question type string
 * @returns {'noul'|'choice'|'score'}
 */
function normalizeQuestionType(rawType) {
    const normalized = String(rawType ?? '').trim().toLowerCase();
    if (normalized === 'predicate' || normalized === QUESTION_TYPES.NOUL) {
        return QUESTION_TYPES.NOUL;
    }
    if (normalized === QUESTION_TYPES.CHOICE) {
        return QUESTION_TYPES.CHOICE;
    }
    if (normalized === QUESTION_TYPES.SCORE) {
        return QUESTION_TYPES.SCORE;
    }
    return QUESTION_TYPES.NOUL;
}

/**
 * Normalizes `choice` options into both map form (Gemini/Jev) and list form (OpenAI).
 * Accepts `{ value: description }`, `string[]`, or `Array<{ value|label, description? }>`.
 * @param {any} criteria Choice options definition
 * @returns {{ map: Record<string, string>, list: Array<{ value: string, description: string }> }}
 */
function normalizeChoiceCriteria(criteria) {
    /** @type {Record<string, string>} */
    const map = {};
    /** @type {Array<{ value: string, description: string }>} */
    const list = [];

    if (Array.isArray(criteria)) {
        for (const item of criteria) {
            if (typeof item === 'string') {
                const value = item.trim();
                if (value && !Object.hasOwn(map, value)) {
                    map[value] = '';
                    list.push({ value, description: '' });
                }
            } else if (item && typeof item === 'object') {
                const value = String(item.value ?? item.label ?? '').trim();
                const description = String(item.description ?? '').trim();
                if (value && !Object.hasOwn(map, value)) {
                    map[value] = description;
                    list.push({ value, description });
                }
            }
        }
    } else if (criteria && typeof criteria === 'object') {
        for (const [key, rawDesc] of Object.entries(criteria)) {
            const value = String(key).trim();
            const description = String(rawDesc ?? '').trim();
            if (value && !Object.hasOwn(map, value)) {
                map[value] = description;
                list.push({ value, description });
            }
        }
    }

    return { map, list };
}

/**
 * Normalizes `score` rubric levels into both string array form (Gemini/Jev) and object array form (OpenAI).
 * Accepts `string[]` or `Array<{ label|value, description? }>`.
 * @param {any} criteria Ordered rubric levels
 * @returns {{ strings: string[], levels: Array<{ label: string, description: string }> }}
 */
function normalizeScoreCriteria(criteria) {
    /** @type {string[]} */
    const strings = [];
    /** @type {Array<{ label: string, description: string }>} */
    const levels = [];

    if (Array.isArray(criteria)) {
        for (const item of criteria) {
            if (typeof item === 'string') {
                const label = item.trim();
                if (label) {
                    strings.push(label);
                    levels.push({ label, description: '' });
                }
            } else if (item && typeof item === 'object') {
                const label = String(item.label ?? item.value ?? '').trim();
                const description = String(item.description ?? '').trim();
                if (label) {
                    strings.push(description ? `${label}: ${description}` : label);
                    levels.push({ label, description });
                }
            }
        }
    }

    return { strings, levels };
}

/**
 * Normalizes and validates a single question descriptor object.
 * @param {object} item Raw question object
 * @param {string} fallbackId Fallback identifier
 * @returns {{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria: any, meta: any }|null}
 */
function normalizeQuestionDescriptor(item, fallbackId) {
    const instructions = String(item?.instructions ?? '').trim();
    if (!instructions) {
        return null;
    }
    const type = normalizeQuestionType(item?.type);
    const id = String(item?.id ?? item?.name ?? fallbackId).trim() || fallbackId;
    const criteria = item?.criteria ?? item?.choices ?? item?.levels;

    if (type === QUESTION_TYPES.CHOICE) {
        const { list } = normalizeChoiceCriteria(criteria);
        if (list.length < 2) {
            throw new RangeError(tr('Choice question "{id}" requires at least 2 options.', { id }));
        }
    } else if (type === QUESTION_TYPES.SCORE) {
        const { levels } = normalizeScoreCriteria(criteria);
        if (levels.length < 2) {
            throw new RangeError(tr('Score question "{id}" requires at least 2 rubric levels.', { id }));
        }
    }

    return { id, type, instructions, criteria, meta: item?.meta };
}

/**
 * Normalizes a single question string, single question object, array, or object map
 * into a list of uniquely identified typed question items.
 * @param {string | object | Array<string | object> | Record<string, string | object>} questions Raw questions input
 * @param {Set<string>} usedIds Shared set guaranteeing unique IDs across batches
 * @returns {Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria: any, meta: any }>}
 */
function normalizeQuestionsInput(questions, usedIds) {
    /** @type {Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria: any, meta: any }>} */
    const rawItems = [];

    if (typeof questions === 'string') {
        const instructions = questions.trim();
        if (instructions) {
            rawItems.push({ id: 'q_0', type: QUESTION_TYPES.NOUL, instructions, criteria: undefined, meta: undefined });
        }
    } else if (Array.isArray(questions)) {
        questions.forEach((item, index) => {
            if (typeof item === 'string') {
                const instructions = item.trim();
                if (instructions) {
                    rawItems.push({ id: `q_${index}`, type: QUESTION_TYPES.NOUL, instructions, criteria: undefined, meta: undefined });
                }
            } else if (item && typeof item === 'object') {
                const normalized = normalizeQuestionDescriptor(item, `q_${index}`);
                if (normalized) {
                    rawItems.push(normalized);
                }
            }
        });
    } else if (questions && typeof questions === 'object') {
        // Treat `{ instructions, type?, criteria? }` directly as a single question object.
        if (typeof questions.instructions === 'string') {
            const single = normalizeQuestionDescriptor(questions, 'q_0');
            if (single) {
                rawItems.push(single);
            }
        } else {
            for (const [key, value] of Object.entries(questions)) {
                if (typeof value === 'string') {
                    const instructions = value.trim();
                    if (instructions) {
                        rawItems.push({
                            id: String(key).trim() || `q_${rawItems.length}`,
                            type: QUESTION_TYPES.NOUL,
                            instructions,
                            criteria: undefined,
                            meta: undefined,
                        });
                    }
                } else if (value && typeof value === 'object') {
                    const normalized = normalizeQuestionDescriptor(
                        { ...value, id: key },
                        `q_${rawItems.length}`,
                    );
                    if (normalized) {
                        rawItems.push(normalized);
                    }
                }
            }
        }
    }

    return rawItems.map((item) => {
        let uniqueId = item.id;
        let suffix = 1;
        while (usedIds.has(uniqueId)) {
            uniqueId = `${item.id}_${suffix++}`;
        }
        usedIds.add(uniqueId);
        return { ...item, id: uniqueId };
    });
}

/**
 * Validates that a URL is an http(s) address without embedded credentials.
 * @param {string} rawUrl Raw URL string
 * @returns {{ valid: boolean, url: string, host: string }}
 */
function validateEndpointUrl(rawUrl) {
    const text = String(rawUrl ?? '').trim();
    if (!text) {
        return { valid: false, url: '', host: '' };
    }
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return { valid: false, url: '', host: '' };
        }
        if (parsed.username || parsed.password) {
            return { valid: false, url: '', host: '' };
        }
        return {
            valid: true,
            url: parsed.toString(),
            host: parsed.host.toLowerCase(),
        };
    } catch {
        return { valid: false, url: '', host: '' };
    }
}

/**
 * Resolves effective endpoint URL, model, format, auth mode, and context/batch limits from extension settings.
 * @param {object} [settings={}] Extension settings object
 * @returns {{ apiFormat: string, endpointUrl: string, host: string, isEndpointEmpty: boolean, isEndpointValid: boolean, model: string, authMode: string, maxContextLength: number, maxPerQuestionContext: number, maxQuestionsPerRequest: number, questionContextReserve: number, isQuestionContextReserveCustom: boolean }}
 */
export function resolveApiConfig({ apiFormat, apiEndpoint, model, authMode, maxContextLength, maxQuestionsPerRequest, questionContextReserve } = {}) {
    const format = Object.values(API_FORMATS).includes(apiFormat)
        ? apiFormat
        : API_FORMATS.GEMINI;
    const defaults = FORMAT_DEFAULTS[format];

    const rawEndpoint = String(apiEndpoint ?? '').trim() || defaults.endpoint;
    const isEndpointEmpty = rawEndpoint === '';
    const validated = validateEndpointUrl(rawEndpoint);

    const resolvedModel = String(model ?? '').trim() || defaults.model;
    const resolvedAuthMode = Object.values(AUTH_MODES).includes(authMode)
        ? authMode
        : defaults.authMode;
    const limits = resolveFormatLimits(defaults, maxContextLength, maxQuestionsPerRequest, questionContextReserve);

    return {
        apiFormat: format,
        endpointUrl: validated.url,
        host: validated.host,
        isEndpointEmpty,
        isEndpointValid: validated.valid,
        model: resolvedModel,
        authMode: resolvedAuthMode,
        ...limits,
    };
}

/**
 * Returns the number of saved API keys for the given endpoint URL's host.
 * Uses the transport adapter's `listKeys` when available, otherwise falls back to `hasKey`.
 * @param {string} endpointUrl Full endpoint URL
 * @param {{ hasKey?: (url: string) => boolean, listKeys?: (url: string) => any[] }|null} [transport=null] Optional injected transport adapter
 * @returns {number}
 */
export function getEndpointApiKeyCount(endpointUrl, transport = null) {
    const validated = validateEndpointUrl(endpointUrl);
    if (!validated.valid) {
        return 0;
    }
    const activeTransport = transport ?? getProviderRequests();
    if (typeof activeTransport?.listKeys === 'function') {
        return normalizeKeyEntries(activeTransport.listKeys(validated.url)).length;
    }
    return activeTransport?.hasKey?.(validated.url) ? 1 : 0;
}

/**
 * Checks whether a key is saved for the given endpoint URL's host.
 * @param {string} endpointUrl Full endpoint URL
 * @param {{ hasKey: (url: string) => boolean }|null} [transport=null] Optional injected transport adapter
 * @returns {boolean}
 */
export function hasEndpointApiKey(endpointUrl, transport = null) {
    const validated = validateEndpointUrl(endpointUrl);
    if (!validated.valid) {
        return false;
    }
    const activeTransport = transport ?? getProviderRequests();
    return Boolean(activeTransport?.hasKey(validated.url));
}

/**
 * Converts an extension auth mode into the `providerRequests.send()` auth config.
 * @param {string} authMode Auth mode enum value
 * @returns {{ mode: 'bearer' } | { mode: 'header', name: 'x-goog-api-key' }}
 */
function buildAuthConfig(authMode) {
    if (authMode === AUTH_MODES.BEARER) {
        return { mode: 'bearer' };
    }
    return { mode: 'header', name: 'x-goog-api-key' };
}

/**
 * Constructs a request body conforming to the chosen decision API format for `noul`, `choice`, and `score`.
 * @param {object} params Body parameters
 * @param {string} params.apiFormat One of API_FORMATS
 * @param {string} params.model Model identifier
 * @param {string} params.input Shared context text
 * @param {Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria?: any }>} params.items Question items
 * @returns {object}
 */
function buildDecisionRequestBody({ apiFormat, model, input, items }) {
    if (apiFormat === API_FORMATS.OPENAI) {
        const questions = items.map(({ id, type, instructions, criteria }) => {
            if (type === QUESTION_TYPES.CHOICE) {
                const { list } = normalizeChoiceCriteria(criteria);
                if (list.length < 2) {
                    throw new RangeError(tr('Choice question "{id}" requires at least 2 options.', { id }));
                }
                return { type: 'choice', name: id, instructions, choices: list };
            }
            if (type === QUESTION_TYPES.SCORE) {
                const { levels } = normalizeScoreCriteria(criteria);
                if (levels.length < 2) {
                    throw new RangeError(tr('Score question "{id}" requires at least 2 rubric levels.', { id }));
                }
                return { type: 'score', name: id, instructions, levels };
            }
            return { type: 'predicate', name: id, instructions };
        });

        return { model, input, questions };
    }

    /** @type {Record<string, object>} */
    const questions = {};
    for (const item of items) {
        if (item.type === QUESTION_TYPES.CHOICE) {
            const { map } = normalizeChoiceCriteria(item.criteria);
            if (Object.keys(map).length < 2) {
                throw new RangeError(tr('Choice question "{id}" requires at least 2 options.', { id: item.id }));
            }
            questions[item.id] = {
                type: QUESTION_TYPES.CHOICE,
                instructions: item.instructions,
                criteria: map,
            };
        } else if (item.type === QUESTION_TYPES.SCORE) {
            const { strings } = normalizeScoreCriteria(item.criteria);
            if (strings.length < 2) {
                throw new RangeError(tr('Score question "{id}" requires at least 2 rubric levels.', { id: item.id }));
            }
            questions[item.id] = {
                type: QUESTION_TYPES.SCORE,
                instructions: item.instructions,
                criteria: strings,
            };
        } else {
            const qObj = {
                type: QUESTION_TYPES.NOUL,
                instructions: item.instructions,
            };
            if (item.criteria && typeof item.criteria === 'object' && !Array.isArray(item.criteria)) {
                qObj.criteria = item.criteria;
            }
            questions[item.id] = qObj;
        }
    }

    if (apiFormat === API_FORMATS.JEV) {
        return { model, state: input, questions };
    }

    return { model, input, questions };
}

/**
 * Normalizes probability maps from object form (Gemini/Jev) or array form (OpenAI).
 * @param {any} rawProbabilities Raw probabilities field
 * @returns {Record<string, number>|null}
 */
function normalizeProbabilities(rawProbabilities) {
    if (!rawProbabilities || typeof rawProbabilities !== 'object') {
        return null;
    }

    /** @type {Record<string, number>} */
    const map = {};
    if (Array.isArray(rawProbabilities)) {
        for (const item of rawProbabilities) {
            if (!item || typeof item !== 'object' || typeof item.probability !== 'number') {
                continue;
            }
            const key = typeof item.value === 'string'
                ? item.value
                : (typeof item.label === 'string' ? item.label : '');
            if (key) {
                map[key] = item.probability;
            }
        }
        return Object.keys(map).length > 0 ? map : null;
    }

    for (const [key, value] of Object.entries(rawProbabilities)) {
        if (typeof value === 'number') {
            map[key] = value;
        }
    }
    return Object.keys(map).length > 0 ? map : null;
}

/**
 * Normalizes `score` legend from array form or index-keyed object form (e.g. `{ "0": "low", "1": "high" }`).
 * @param {any} rawLegend Raw legend field
 * @returns {string[]|null}
 */
function normalizeLegend(rawLegend) {
    if (Array.isArray(rawLegend)) {
        const labels = rawLegend.filter(item => typeof item === 'string');
        return labels.length > 0 ? labels : null;
    }
    if (!rawLegend || typeof rawLegend !== 'object') {
        return null;
    }
    const entries = Object.entries(rawLegend).filter(([, value]) => typeof value === 'string');
    if (entries.length === 0) {
        return null;
    }
    entries.sort(([keyA], [keyB]) => {
        const numA = Number(keyA);
        const numB = Number(keyB);
        if (Number.isFinite(numA) && Number.isFinite(numB)) {
            return numA - numB;
        }
        return keyA.localeCompare(keyB);
    });
    return entries.map(([, value]) => value);
}

/**
 * Normalizes a single answer object across Gemini, Jev, and OpenAI response shapes.
 * @param {any} answer Raw answer object
 * @returns {{ type: 'noul'|'choice'|'score', noul: number|null, choice: string|null, score: number|null, probabilities: Record<string, number>|null, legend: string[]|null, confidence: number|null, raw: any }|null}
 */
function normalizeAnswerObject(answer) {
    if (!answer || typeof answer !== 'object') {
        return null;
    }

    let type;
    if (typeof answer.type === 'string') {
        type = normalizeQuestionType(answer.type);
    } else if (typeof answer.choice === 'string') {
        type = QUESTION_TYPES.CHOICE;
    } else if (typeof answer.noul === 'number' || typeof answer.probability === 'number') {
        type = QUESTION_TYPES.NOUL;
    } else if (typeof answer.score === 'number') {
        type = QUESTION_TYPES.SCORE;
    } else {
        return null;
    }

    const noul = typeof answer.noul === 'number'
        ? answer.noul
        : (typeof answer.probability === 'number' ? answer.probability : null);
    const choice = typeof answer.choice === 'string' ? answer.choice : null;
    const score = typeof answer.score === 'number' ? answer.score : null;
    const probabilities = normalizeProbabilities(answer.probabilities);
    const legend = normalizeLegend(answer.legend);
    const confidence = typeof answer.confidence === 'number' ? answer.confidence : null;

    if (noul === null && choice === null && score === null) {
        return null;
    }

    return {
        type,
        noul,
        choice,
        score,
        probabilities,
        legend,
        confidence,
        raw: answer,
    };
}

/**
 * Parses decision answers from Gemini/Jev object-map responses or OpenAI array responses.
 * @param {any} data Parsed JSON response body
 * @returns {Map<string, { type: 'noul'|'choice'|'score', noul: number|null, choice: string|null, score: number|null, probabilities: Record<string, number>|null, legend: string[]|null, confidence: number|null, raw: any }>}
 */
function parseDecisionAnswers(data) {
    const parsed = new Map();
    const rawAnswers = data?.answers;
    if (!rawAnswers || typeof rawAnswers !== 'object') {
        return parsed;
    }

    if (Array.isArray(rawAnswers)) {
        for (const answer of rawAnswers) {
            if (typeof answer?.name !== 'string') {
                continue;
            }
            const normalized = normalizeAnswerObject(answer);
            if (normalized) {
                parsed.set(answer.name, normalized);
            }
        }
        return parsed;
    }

    for (const [qid, answer] of Object.entries(rawAnswers)) {
        const normalized = normalizeAnswerObject(answer);
        if (normalized) {
            parsed.set(qid, normalized);
        }
    }

    return parsed;
}

/**
 * Extracts input token count across Gemini, OpenAI, and Jev-like usage payloads.
 * @param {any} usage Response usage object
 * @returns {number}
 */
function extractInputTokens(usage) {
    if (!usage || typeof usage !== 'object') {
        return 0;
    }
    if (typeof usage.total_input_tokens === 'number') {
        return usage.total_input_tokens;
    }
    if (typeof usage.input_tokens === 'number') {
        return usage.input_tokens;
    }
    if (typeof usage.total_tokens === 'number') {
        return usage.total_tokens;
    }
    return 0;
}

/**
 * Applies activation and confidence thresholds to a single normalized answer.
 * Missing `confidence` (`null`) is treated as satisfying any explicit confidence threshold.
 * @param {{ id: string, type: 'noul'|'choice'|'score' }} item Normalized question item
 * @param {any} answer Normalized answer object or undefined
 * @param {{ activationThreshold: number, confidenceThreshold: number|null }} thresholds Effective thresholds
 * @returns {object}
 */
function scoreQuestionAnswer(item, answer, { activationThreshold, confidenceThreshold }) {
    const confidence = typeof answer?.confidence === 'number' ? answer.confidence : null;
    const meetsConfidence = confidenceThreshold === null
        || confidence === null
        || confidence >= confidenceThreshold;

    if (item.type === QUESTION_TYPES.CHOICE) {
        const choice = typeof answer?.choice === 'string' ? answer.choice : null;
        return {
            type: QUESTION_TYPES.CHOICE,
            choice,
            probabilities: answer?.probabilities ?? null,
            confidence,
            meetsConfidence,
            activated: choice !== null && meetsConfidence,
            raw: answer?.raw ?? null,
        };
    }

    if (item.type === QUESTION_TYPES.SCORE) {
        const score = typeof answer?.score === 'number' ? answer.score : null;
        return {
            type: QUESTION_TYPES.SCORE,
            score,
            probabilities: answer?.probabilities ?? null,
            legend: answer?.legend ?? null,
            confidence,
            meetsConfidence,
            activated: score !== null && meetsConfidence,
            raw: answer?.raw ?? null,
        };
    }

    const noul = typeof answer?.noul === 'number'
        ? answer.noul
        : (typeof answer?.score === 'number' ? answer.score : null);
    return {
        type: QUESTION_TYPES.NOUL,
        noul,
        confidence,
        activated: noul !== null && noul >= activationThreshold && meetsConfidence,
        raw: answer?.raw ?? null,
    };
}

/**
 * Resolves the HTTP transport adapter (injected test adapter or SillyTavern providerRequests v1).
 * @param {{ send: Function, hasKey: Function, listKeys?: Function, rotateKey?: Function }|null|undefined} injectedTransport Optional adapter
 * @returns {{ send: Function, hasKey: Function, listKeys?: Function, rotateKey?: Function }}
 */
function resolveTransport(injectedTransport) {
    if (injectedTransport) {
        return {
            send: injectedTransport.send,
            hasKey: injectedTransport.hasKey,
            listKeys: injectedTransport.listKeys,
            rotateKey: injectedTransport.rotateKey,
        };
    }
    const providerRequests = getProviderRequests();
    if (!providerRequests) {
        throw new Error(tr('Requires SillyTavern 1.20.0 or newer.'));
    }
    return {
        send: request => providerRequests.send(request),
        hasKey: url => providerRequests.hasKey(url),
        listKeys: undefined,
        rotateKey: undefined,
    };
}

/**
 * Executes a single chunk request through the transport adapter.
 * When multiple keys are configured for the endpoint host, serializes key rotation and sending
 * per host so concurrent calls never overwrite the server's active key before it is read.
 * @param {object} params Chunk parameters
 * @param {{ send: Function, hasKey: Function, listKeys?: Function, rotateKey?: Function }} params.transport Transport adapter
 * @param {ReturnType<typeof resolveApiConfig>} params.config Resolved API configuration
 * @param {string} params.input Shared context text
 * @param {Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria?: any }>} params.items Chunk items
 * @param {AbortSignal} params.signal Abort signal for fail-fast cancellation
 * @param {boolean} [params.debug=false] Whether to log full request and response payloads to console
 * @returns {Promise<{ answersMap: ReturnType<typeof parseDecisionAnswers>, usage: any }>}
 */
async function sendChunk({ transport, config, input, items, signal, debug = false, debugMeta = null }) {
    const requestBody = buildDecisionRequestBody({
        apiFormat: config.apiFormat,
        model: config.model,
        input,
        items,
    });

    async function executeSend(extraDebugMeta) {
        if (debug) {
            console.log('[Decision][Debug] Request', {
                url: config.endpointUrl,
                method: 'POST',
                apiFormat: config.apiFormat,
                authMode: config.authMode,
                model: config.model,
                ...(debugMeta ?? {}),
                ...(extraDebugMeta ?? {}),
                body: requestBody,
            });
        }

        let response;
        try {
            response = await transport.send({
                url: config.endpointUrl,
                method: 'POST',
                body: requestBody,
                // Credential headers must be specified via `auth`, never inside `headers`.
                auth: buildAuthConfig(config.authMode),
                signal,
            });
        } catch (error) {
            if (!signal?.aborted) {
                throw attachRequestErrorMeta(error, { url: config.endpointUrl });
            }
            throw error;
        }

        if (!response.ok) {
            const rawText = await response.text().catch(() => '');
            if (debug) {
                console.log('[Decision][Debug] Response (error)', {
                    url: config.endpointUrl,
                    status: response.status,
                    body: rawText,
                });
            }
            const bodyText = rawText.trim();
            throw attachRequestErrorMeta(
                new Error(bodyText ? `HTTP ${response.status}: ${bodyText}` : `HTTP ${response.status}`),
                {
                    url: config.endpointUrl,
                    status: response.status,
                    responseBody: rawText,
                },
            );
        }

        let data;
        try {
            data = await response.json();
        } catch (error) {
            if (!signal?.aborted) {
                throw attachRequestErrorMeta(error, {
                    url: config.endpointUrl,
                    status: response.status,
                });
            }
            throw error;
        }
        if (debug) {
            console.log('[Decision][Debug] Response', {
                url: config.endpointUrl,
                status: response.status,
                body: data,
            });
        }
        return {
            answersMap: parseDecisionAnswers(data),
            usage: data?.usage ?? null,
        };
    }

    const canRotate = typeof transport.listKeys === 'function' && typeof transport.rotateKey === 'function';
    if (canRotate && normalizeKeyEntries(transport.listKeys(config.endpointUrl)).length > 1) {
        return withHostRotationLock(config.host, signal, async () => {
            const keys = normalizeKeyEntries(transport.listKeys(config.endpointUrl));
            if (keys.length > 1) {
                const { key: selected, index } = selectNextKey(config.host, keys);
                const keyMeta = {
                    keyIndex: index + 1,
                    keyCount: keys.length,
                    keyId: selected.id,
                };
                try {
                    if (!selected.active) {
                        await transport.rotateKey(config.endpointUrl, selected.id, signal);
                    }
                    lastUsedKeyIdByHost.set(config.host, selected.id);
                    return await executeSend(keyMeta);
                } catch (error) {
                    if (!signal?.aborted) {
                        throw attachRequestErrorMeta(error, {
                            url: config.endpointUrl,
                            ...keyMeta,
                        });
                    }
                    throw error;
                }
            }
            return executeSend(null);
        });
    }

    return executeSend(null);
}

/**
 * Unified Decision Engine evaluation entry point.
 * Accepts either a single `{ input, questions }` batch or an array of batches, performs
 * question normalization, validation, wire-format translation, chunked fail-fast concurrency,
 * and threshold/confidence scoring.
 * @param {{ input: string, questions: any } | Array<{ input: string, questions: any }>} inputOrBatches Single batch or batch list
 * @param {object} [options={}] Evaluation options
 * @param {ReturnType<typeof resolveApiConfig> | object} [options.config] Resolved API config or raw settings object
 * @param {number} [options.activationThreshold=0.5] Minimum `noul` probability required for activation (0–1)
 * @param {number|null} [options.confidenceThreshold=null] Optional minimum confidence (0–1)
 * @param {number} [options.concurrency=DEFAULT_CONCURRENCY] Maximum parallel chunk requests
 * @param {AbortSignal} [options.signal] Optional abort signal
 * @param {{ send: Function, hasKey: Function }} [options.transport] Optional HTTP-level transport adapter
 * @param {boolean} [options.debug=false] Whether to log full request and response payloads to console
 * @returns {Promise<{ results: Record<string, any>, items: Array<object>, activatedItems: Array<object>, activatedIds: string[], usage: { requestCount: number, totalInputTokens: number } }>}
 */
export async function evaluateDecisions(inputOrBatches, options = {}) {
    const {
        config,
        activationThreshold = 0.5,
        confidenceThreshold = null,
        maxContextLength: maxContextOverride,
        maxQuestionsPerRequest: maxQuestionsOverride,
        questionContextReserve: questionReserveOverride,
        estimateTokens: customEstimateTokens = estimateTokens,
        concurrency = DEFAULT_CONCURRENCY,
        signal,
        transport: injectedTransport,
        debug = false,
    } = options;

    const estimate = typeof customEstimateTokens === 'function' ? customEstimateTokens : estimateTokens;

    const rawBatches = Array.isArray(inputOrBatches)
        ? inputOrBatches
        : (inputOrBatches && typeof inputOrBatches === 'object' ? [inputOrBatches] : []);

    const usedIds = new Set();
    /** @type {Array<{ input: string, items: Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria: any, meta: any }> }>} */
    const runnableBatches = [];

    // Validate all questions before short-circuiting on empty input or checking transport.
    for (const batch of rawBatches) {
        if (!batch || typeof batch !== 'object') {
            continue;
        }
        const normalizedItems = normalizeQuestionsInput(batch.questions, usedIds);
        const trimmedInput = String(batch.input ?? '').trim();
        if (trimmedInput && normalizedItems.length > 0) {
            runnableBatches.push({
                input: trimmedInput,
                items: normalizedItems,
            });
        }
    }

    if (runnableBatches.length === 0) {
        return {
            results: {},
            items: [],
            activatedItems: [],
            activatedIds: [],
            usage: { requestCount: 0, totalInputTokens: 0 },
        };
    }

    const apiConfig = (config && typeof config === 'object' && config.isEndpointValid !== undefined)
        ? config
        : resolveApiConfig(config);

    if (!apiConfig.isEndpointValid) {
        throw new Error(tr('Invalid API endpoint URL.'));
    }

    const transport = resolveTransport(injectedTransport);
    if (!transport.hasKey(apiConfig.endpointUrl)) {
        throw new Error(tr('Save an API key for this endpoint first.'));
    }

    const limitOverrides = {
        maxContextLength: maxContextOverride,
        maxQuestionsPerRequest: maxQuestionsOverride,
        questionContextReserve: questionReserveOverride,
    };
    const limits = resolveEffectiveLimits(apiConfig, limitOverrides);
    const effectiveMaxContextLength = limits.maxContextLength;
    const effectiveMaxQuestionsPerRequest = limits.maxQuestionsPerRequest;

    /** @type {Array<{ input: string, items: Array<{ id: string, type: 'noul'|'choice'|'score', instructions: string, criteria: any, meta: any }>, debugMeta: { estimatedTokens: number, maxContextLength: number, questionContextReserve: number, maxQuestionsPerRequest: number, truncated: boolean } }>} */
    const chunks = [];
    for (const batch of runnableBatches) {
        let truncated = false;
        const resolved = resolveRequestBudget(apiConfig, batch.items, { ...limitOverrides, estimateTokens: estimate });
        const itemTokenCounts = resolved.itemTokenCounts;
        let budget = resolved.budget;

        // Cap any single oversized question so it cannot exceed the per-question budget on its own.
        const preparedItems = batch.items.map((item, idx) => {
            if (itemTokenCounts[idx] <= budget.singleQuestionCap) {
                return item;
            }
            const overhead = Math.max(0, itemTokenCounts[idx] - estimate(item.instructions));
            const maxInstrTokens = Math.max(16, budget.singleQuestionCap - overhead);
            const nextInstructions = truncateTextToTokenBudget(item.instructions, maxInstrTokens, { estimate });
            if (nextInstructions !== item.instructions) {
                truncated = true;
                const updatedItem = { ...item, instructions: nextInstructions };
                itemTokenCounts[idx] = estimateQuestionTokens(updatedItem, estimate);
                return updatedItem;
            }
            return item;
        });

        if (truncated) {
            // Keep batch.items referencing the prepared items so answersByItem lookups match during scoring.
            batch.items = preparedItems;
            const { totalQuestionTokens, largestQuestionTokens } = summarizeTokenCounts(itemTokenCounts);
            budget = computeContextBudget({
                maxContextLength: limits.maxContextLength,
                maxPerQuestionContext: limits.maxPerQuestionContext,
                questionContextReserve: limits.effectiveExplicitReserve,
                defaultQuestionContextReserve: limits.defaultQuestionContextReserve,
                totalQuestionTokens,
                largestQuestionTokens,
            });
        }

        let finalInput = batch.input;
        let inputTokens = estimate(finalInput);
        if (inputTokens > budget.maxInputTokens) {
            finalInput = truncateTextToTokenBudget(finalInput, budget.maxInputTokens, { estimate });
            inputTokens = estimate(finalInput);
            truncated = true;
        }

        const availableForQuestions = Math.max(1, budget.effectiveBudget - inputTokens);
        let chunkItems = [];
        let chunkQuestionTokens = 0;

        for (let i = 0; i < preparedItems.length; i++) {
            const item = preparedItems[i];
            const itemTokens = itemTokenCounts[i];
            const exceedsCount = chunkItems.length >= effectiveMaxQuestionsPerRequest;
            const exceedsTokens = chunkItems.length > 0 && (chunkQuestionTokens + itemTokens > availableForQuestions);
            if (exceedsCount || exceedsTokens) {
                chunks.push({
                    input: finalInput,
                    items: chunkItems,
                    debugMeta: {
                        estimatedTokens: inputTokens + chunkQuestionTokens,
                        maxContextLength: effectiveMaxContextLength,
                        questionContextReserve: budget.maxQuestionReserve,
                        maxQuestionsPerRequest: effectiveMaxQuestionsPerRequest,
                        truncated,
                    },
                });
                chunkItems = [];
                chunkQuestionTokens = 0;
            }
            chunkItems.push(item);
            chunkQuestionTokens += itemTokens;
        }

        if (chunkItems.length > 0) {
            chunks.push({
                input: finalInput,
                items: chunkItems,
                debugMeta: {
                    estimatedTokens: inputTokens + chunkQuestionTokens,
                    maxContextLength: effectiveMaxContextLength,
                    questionContextReserve: budget.maxQuestionReserve,
                    maxQuestionsPerRequest: effectiveMaxQuestionsPerRequest,
                    truncated,
                },
            });
        }
    }

    const batchController = new AbortController();
    const onCallerAbort = () => batchController.abort(signal.reason);
    if (signal) {
        if (signal.aborted) {
            batchController.abort(signal.reason);
        } else {
            signal.addEventListener('abort', onCallerAbort, { once: true });
        }
    }

    const answersByItem = new Map();
    let totalInputTokens = 0;
    const canRotate = typeof transport.listKeys === 'function' && typeof transport.rotateKey === 'function';
    const activeKeyCount = canRotate ? normalizeKeyEntries(transport.listKeys(apiConfig.endpointUrl)).length : 0;
    // Serialize chunks when rotating multiple keys so requests follow deterministic round-robin order with immediate fail-fast.
    const workerCount = activeKeyCount > 1
        ? 1
        : Math.min(Math.max(1, Math.floor(concurrency)), chunks.length);
    let nextIndex = 0;

    async function runWorker() {
        while (nextIndex < chunks.length) {
            if (batchController.signal.aborted) {
                throw batchController.signal.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const current = nextIndex++;
            const chunk = chunks[current];

            try {
                const { answersMap, usage } = await sendChunk({
                    transport,
                    config: apiConfig,
                    input: chunk.input,
                    items: chunk.items,
                    signal: batchController.signal,
                    debug,
                    debugMeta: chunk.debugMeta,
                });

                totalInputTokens += extractInputTokens(usage);

                for (const item of chunk.items) {
                    const answer = answersMap.get(item.id);
                    if (answer) {
                        answersByItem.set(item, answer);
                    }
                }
            } catch (error) {
                // Fail fast: abort remaining in-flight chunk requests when any chunk fails.
                if (!batchController.signal.aborted) {
                    batchController.abort(error);
                }
                throw error;
            }
        }
    }

    try {
        const workers = Array.from({ length: workerCount }, () => runWorker());
        await Promise.all(workers);
    } finally {
        if (signal) {
            signal.removeEventListener('abort', onCallerAbort);
        }
    }

    /** @type {Record<string, any>} */
    const results = {};
    /** @type {Array<object>} */
    const items = [];
    /** @type {Array<object>} */
    const activatedItems = [];
    /** @type {string[]} */
    const activatedIds = [];

    for (const batch of runnableBatches) {
        for (const item of batch.items) {
            const scored = scoreQuestionAnswer(item, answersByItem.get(item), {
                activationThreshold,
                confidenceThreshold,
            });
            results[item.id] = scored;

            const fullItem = { id: item.id, meta: item.meta, ...scored };
            items.push(fullItem);
            if (scored.activated) {
                activatedItems.push(fullItem);
                activatedIds.push(item.id);
            }
        }
    }

    return {
        results,
        items,
        activatedItems,
        activatedIds,
        usage: {
            requestCount: chunks.length,
            totalInputTokens,
        },
    };
}

/**
 * Sends a minimal single-question request to verify endpoint, key configuration, and connectivity.
 * @param {ReturnType<typeof resolveApiConfig> | object} config Resolved API config or raw settings object
 * @param {object} [options={}] Optional transport and abort signal
 * @param {{ send: Function, hasKey: Function }} [options.transport] Optional HTTP-level transport adapter
 * @param {AbortSignal} [options.signal] Optional abort signal
 * @param {boolean} [options.debug=false] Whether to log full request and response payloads to console
 * @returns {Promise<{ noul: number|null, confidence: number|null, usage: { requestCount: number, totalInputTokens: number } }>}
 */
export async function testDecisionsConnection(config, options = {}) {
    const outcome = await evaluateDecisions(
        {
            input: 'Ping test.',
            questions: [
                {
                    id: 'ping',
                    type: QUESTION_TYPES.NOUL,
                    instructions: 'Is this a connectivity test?',
                },
            ],
        },
        {
            config,
            transport: options.transport,
            signal: options.signal,
            debug: Boolean(options.debug),
        },
    );

    const ping = outcome.results.ping;
    return {
        noul: typeof ping?.noul === 'number' ? ping.noul : null,
        confidence: typeof ping?.confidence === 'number' ? ping.confidence : null,
        usage: outcome.usage,
    };
}

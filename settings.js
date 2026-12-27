/**
 * Single source of truth for Decision extension settings defaults,
 * non-secret projection, patching, and numeric parsing/validation.
 * Kept free of browser/SillyTavern imports for standalone testing.
 */

import {
    API_FORMATS,
    AUTH_MODES,
    FORMAT_DEFAULTS,
    MIN_CONTEXT_LENGTH,
    MAX_CONTEXT_LENGTH_LIMIT,
    MIN_QUESTIONS_PER_REQUEST,
    MAX_QUESTIONS_PER_REQUEST_LIMIT,
    MIN_QUESTION_CONTEXT_RESERVE,
    MAX_QUESTION_CONTEXT_RESERVE_LIMIT,
} from './decision-api.js';

const SETTINGS_KEY = 'decision';
const MAX_RECURSION_DEPTH_LIMIT = 100;

export const DEFAULT_API_ENTRY = Object.freeze({
    id: 'default',
    name: '',
    enabled: true,
    apiFormat: API_FORMATS.GEMINI,
    apiEndpoint: '',
    model: '',
    authMode: AUTH_MODES.X_GOOG_API_KEY,
    maxContextLength: null,
    questionContextReserve: null,
    maxQuestionsPerRequest: null,
});

const LEGACY_API_KEYS = Object.freeze([
    'apiFormat',
    'apiEndpoint',
    'model',
    'authMode',
    'maxContextLength',
    'questionContextReserve',
    'maxQuestionsPerRequest',
]);

const API_ENTRY_FIELDS = Object.freeze({
    name: 'string',
    enabled: 'boolean',
    apiFormat: 'format',
    apiEndpoint: 'string',
    model: 'string',
    authMode: 'authMode',
    maxContextLength: Object.freeze({ kind: 'optionalInt', min: MIN_CONTEXT_LENGTH, max: MAX_CONTEXT_LENGTH_LIMIT }),
    questionContextReserve: Object.freeze({ kind: 'optionalInt', min: MIN_QUESTION_CONTEXT_RESERVE, max: MAX_QUESTION_CONTEXT_RESERVE_LIMIT }),
    maxQuestionsPerRequest: Object.freeze({ kind: 'optionalInt', min: MIN_QUESTIONS_PER_REQUEST, max: MAX_QUESTIONS_PER_REQUEST_LIMIT }),
});

/**
 * Per-call-only override specs kept outside top-level persisted settings
 * so each API entry owns its own context and batch limits.
 */
const CALL_ONLY_OVERRIDE_SPECS = Object.freeze({
    maxContextLength: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_CONTEXT_LENGTH,
        max: MAX_CONTEXT_LENGTH_LIMIT,
        patchable: false,
        overridable: true,
    }),
    questionContextReserve: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_QUESTION_CONTEXT_RESERVE,
        max: MAX_QUESTION_CONTEXT_RESERVE_LIMIT,
        patchable: false,
        overridable: true,
    }),
    maxQuestionsPerRequest: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_QUESTIONS_PER_REQUEST,
        max: MAX_QUESTIONS_PER_REQUEST_LIMIT,
        patchable: false,
        overridable: true,
    }),
});

/**
 * Declarative schema for top-level persisted extension settings.
 * Drives defaults, public projection, patch allowlists, UI coercion, overrides, and numeric bounds.
 */
const SETTING_SPECS = Object.freeze({
    apis: Object.freeze({
        kind: 'apis',
        defaultValue: Object.freeze([DEFAULT_API_ENTRY]),
        patchable: false,
        overridable: false,
    }),
    worldInfoEnabled: Object.freeze({ kind: 'boolean', defaultValue: true, patchable: true, overridable: false }),
    activationThreshold: Object.freeze({
        kind: 'unit',
        defaultValue: 0.5,
        min: 0,
        max: 1,
        patchable: true,
        overridable: true,
    }),
    confidenceThreshold: Object.freeze({
        kind: 'optionalUnit',
        defaultValue: 0.2,
        min: 0,
        max: 1,
        patchable: true,
        overridable: true,
    }),
    scanDepth: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: 0,
        maxFromScanDepth: true,
        patchable: true,
        overridable: true,
    }),
    maxRecursionDepth: Object.freeze({
        kind: 'optionalInt',
        defaultValue: 2,
        min: 0,
        max: MAX_RECURSION_DEPTH_LIMIT,
        patchable: true,
        overridable: true,
    }),
    showErrorToasts: Object.freeze({ kind: 'boolean', defaultValue: true, patchable: true, overridable: false }),
    debug: Object.freeze({ kind: 'boolean', defaultValue: false, patchable: true, overridable: false }),
});

const SETTING_ENTRIES = Object.entries(SETTING_SPECS);
const ALL_OVERRIDE_SPECS = Object.freeze({
    ...SETTING_SPECS,
    ...CALL_ONLY_OVERRIDE_SPECS,
});

export const DEFAULT_SETTINGS = Object.freeze(
    Object.fromEntries(SETTING_ENTRIES.map(([key, spec]) => [key, spec.defaultValue])),
);

const CLEAR_TOKENS = new Set(['none', 'clear', 'null']);
const PATCHABLE_SETTINGS_KEYS = Object.freeze(
    SETTING_ENTRIES.filter(([, spec]) => spec.patchable).map(([key]) => key),
);
export const OVERRIDABLE_SETTING_KEYS = Object.freeze(
    Object.entries(ALL_OVERRIDE_SPECS).filter(([, spec]) => spec.overridable).map(([key]) => key),
);

function getNumericSpec(field) {
    if (Object.hasOwn(ALL_OVERRIDE_SPECS, field)) {
        return ALL_OVERRIDE_SPECS[field];
    }
    return null;
}

/**
 * Generates a unique identifier for an API configuration entry.
 * @returns {string}
 */
export function generateApiId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `api_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Normalizes a raw API entry into a clean, whitelisted non-secret configuration object.
 * @param {any} raw Raw API entry object
 * @param {string} [fallbackId='default'] ID used when `raw.id` is missing or blank
 * @returns {{ id: string, name: string, enabled: boolean, apiFormat: string, apiEndpoint: string, model: string, authMode: string, maxContextLength: number|null, questionContextReserve: number|null, maxQuestionsPerRequest: number|null }}
 */
export function normalizeApiEntry(raw, fallbackId = 'default') {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawId = typeof src.id === 'string' ? src.id.trim() : '';
    const rawFormat = String(src.apiFormat ?? DEFAULT_API_ENTRY.apiFormat);
    const apiFormat = Object.values(API_FORMATS).includes(rawFormat)
        ? rawFormat
        : API_FORMATS.GEMINI;
    const rawAuth = String(src.authMode ?? '');
    const authMode = Object.values(AUTH_MODES).includes(rawAuth)
        ? rawAuth
        : FORMAT_DEFAULTS[apiFormat].authMode;

    return {
        id: rawId || String(fallbackId || 'default'),
        name: String(src.name ?? '').trim(),
        enabled: src.enabled !== false,
        apiFormat,
        apiEndpoint: String(src.apiEndpoint ?? '').trim(),
        model: String(src.model ?? '').trim(),
        authMode,
        maxContextLength: clampOptionalInt(src.maxContextLength, MAX_CONTEXT_LENGTH_LIMIT, MIN_CONTEXT_LENGTH),
        questionContextReserve: clampOptionalInt(src.questionContextReserve, MAX_QUESTION_CONTEXT_RESERVE_LIMIT, MIN_QUESTION_CONTEXT_RESERVE),
        maxQuestionsPerRequest: clampOptionalInt(src.maxQuestionsPerRequest, MAX_QUESTIONS_PER_REQUEST_LIMIT, MIN_QUESTIONS_PER_REQUEST),
    };
}

/**
 * Creates a new normalized API entry with a generated ID by default.
 * @param {object} [overrides={}] Partial API entry fields
 * @returns {ReturnType<typeof normalizeApiEntry>}
 */
export function createApiEntry(overrides = {}) {
    const src = overrides && typeof overrides === 'object' ? overrides : {};
    return normalizeApiEntry({
        ...DEFAULT_API_ENTRY,
        ...src,
        id: (typeof src.id === 'string' && src.id.trim()) ? src.id.trim() : generateApiId(),
    });
}

/**
 * Returns a whitelisted non-secret copy of a single API entry.
 * @param {object} entry API entry object
 * @returns {ReturnType<typeof normalizeApiEntry>}
 */
export function projectPublicApiEntry(entry) {
    return normalizeApiEntry(entry);
}

/**
 * Coerces and writes a single field onto an API entry in place.
 * Changing `apiFormat` automatically syncs `authMode` to that format's default.
 * @param {object} apiEntry Mutable API entry object
 * @param {string} field Field name inside an API entry
 * @param {any} rawValue Raw control value from the DOM
 * @returns {any} Normalized value stored on `apiEntry`
 */
export function applyApiUiSetting(apiEntry, field, rawValue) {
    if (!Object.hasOwn(API_ENTRY_FIELDS, field)) {
        throw new RangeError(`Unknown API entry field: ${field}`);
    }
    const spec = API_ENTRY_FIELDS[field];
    if (spec === 'boolean') {
        apiEntry[field] = Boolean(rawValue);
        return apiEntry[field];
    }
    if (spec === 'string') {
        apiEntry[field] = String(rawValue ?? '').trim();
        return apiEntry[field];
    }
    if (spec === 'format') {
        const selected = String(rawValue);
        const apiFormat = Object.values(API_FORMATS).includes(selected)
            ? selected
            : API_FORMATS.GEMINI;
        apiEntry.apiFormat = apiFormat;
        apiEntry.authMode = FORMAT_DEFAULTS[apiFormat].authMode;
        return apiFormat;
    }
    if (spec === 'authMode') {
        const value = String(rawValue);
        apiEntry.authMode = Object.values(AUTH_MODES).includes(value) ? value : AUTH_MODES.X_GOOG_API_KEY;
        return apiEntry.authMode;
    }
    if (spec && typeof spec === 'object' && spec.kind === 'optionalInt') {
        apiEntry[field] = clampOptionalInt(rawValue, spec.max, spec.min);
        return apiEntry[field];
    }
    throw new RangeError(`Unknown API entry field: ${field}`);
}

/**
 * Returns all enabled API entries in their configured priority order.
 * @param {object} settings Live settings object
 * @returns {Array<object>}
 */
export function getEnabledApiEntries(settings) {
    return (Array.isArray(settings?.apis) ? settings.apis : []).filter(entry => entry && entry.enabled !== false);
}

/**
 * Returns the numeric `{ min, max }` bounds for a setting key, or `null` for non-numeric settings.
 * @param {string} field Setting key
 * @param {{ maxScanDepth?: number }} [bounds={}] Dynamic bounds
 * @returns {{ min: number, max: number }|null}
 */
export function getSettingBounds(field, { maxScanDepth = 1000 } = {}) {
    const spec = getNumericSpec(field);
    if (!spec || typeof spec.min !== 'number') {
        return null;
    }
    return {
        min: spec.min,
        max: spec.maxFromScanDepth ? maxScanDepth : spec.max,
    };
}

/**
 * Strictly parses a setting value according to its schema without clamping; returns `null` if invalid.
 * @param {string} field Setting key
 * @param {any} raw Raw input value
 * @param {{ maxScanDepth?: number }} [bounds={}] Dynamic bounds
 * @returns {number|null}
 */
export function parseStrictSettingValue(field, raw, { maxScanDepth = 1000 } = {}) {
    const spec = getNumericSpec(field);
    if (!spec) {
        return null;
    }
    if (spec.kind === 'unit' || spec.kind === 'optionalUnit') {
        return parseStrictThreshold(raw);
    }
    if (spec.kind === 'optionalInt') {
        const maxValue = spec.maxFromScanDepth ? maxScanDepth : spec.max;
        return parseStrictInt(raw, maxValue, spec.min);
    }
    return null;
}

function normalizeApiList(rawList) {
    const usedIds = new Set();
    return rawList.map((entry, idx) => {
        const fallbackBase = idx === 0 ? 'default' : `api_${idx + 1}`;
        const normalized = normalizeApiEntry(entry, fallbackBase);
        let uniqueId = normalized.id;
        let suffix = 2;
        while (usedIds.has(uniqueId)) {
            uniqueId = `${normalized.id}_${suffix++}`;
        }
        usedIds.add(uniqueId);
        return uniqueId === normalized.id ? normalized : { ...normalized, id: uniqueId };
    });
}

/**
 * Ensures `extensionSettings[SETTINGS_KEY]` exists, migrates legacy single-API fields into
 * `apis[0]`, and backfills missing default keys, returning the live object reference.
 * @param {Record<string, any>} extensionSettings SillyTavern `extensionSettings` bag
 * @returns {Record<string, any>}
 */
export function readSettings(extensionSettings) {
    if (!extensionSettings[SETTINGS_KEY] || typeof extensionSettings[SETTINGS_KEY] !== 'object') {
        extensionSettings[SETTINGS_KEY] = {
            ...DEFAULT_SETTINGS,
            apis: [{ ...DEFAULT_API_ENTRY }],
        };
        return extensionSettings[SETTINGS_KEY];
    }

    const settings = extensionSettings[SETTINGS_KEY];

    if (!Array.isArray(settings.apis)) {
        const migrated = normalizeApiEntry({
            id: 'default',
            name: '',
            enabled: true,
            apiFormat: settings.apiFormat,
            apiEndpoint: settings.apiEndpoint,
            model: settings.model,
            authMode: settings.authMode,
            maxContextLength: settings.maxContextLength,
            questionContextReserve: settings.questionContextReserve,
            maxQuestionsPerRequest: settings.maxQuestionsPerRequest,
        });
        settings.apis = [migrated];
        for (const key of LEGACY_API_KEYS) {
            delete settings[key];
        }
    } else {
        settings.apis = normalizeApiList(settings.apis);
    }

    for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
        if (key === 'apis') {
            continue;
        }
        if (!Object.hasOwn(settings, key)) {
            settings[key] = defaultValue;
        }
    }

    return settings;
}

/**
 * Returns a whitelisted non-secret copy of settings.
 * API keys are managed exclusively by SillyTavern's server-side secrets store and never exposed here.
 * @param {object} settings Live settings object
 * @returns {Record<string, any>}
 */
export function projectPublicSettings(settings) {
    /** @type {Record<string, any>} */
    const projected = {};
    for (const [key, spec] of SETTING_ENTRIES) {
        if (spec.kind === 'apis') {
            projected[key] = (Array.isArray(settings?.apis) ? settings.apis : []).map(projectPublicApiEntry);
        } else {
            projected[key] = spec.kind === 'boolean' ? Boolean(settings[key]) : settings[key];
        }
    }
    return projected;
}

/**
 * Projects a caller-supplied settings patch down to recognized programmatic keys
 * so debug logs never echo unknown or credential-named properties.
 * @param {any} patch Raw caller patch
 * @returns {Record<string, any>}
 */
export function projectSettingsPatch(patch) {
    /** @type {Record<string, any>} */
    const safe = {};
    if (!patch || typeof patch !== 'object') {
        return safe;
    }
    for (const key of PATCHABLE_SETTINGS_KEYS) {
        if (Object.hasOwn(patch, key) && patch[key] !== undefined) {
            safe[key] = patch[key];
        }
    }
    return safe;
}

function assertSettingValue(field, rawValue, { maxScanDepth = 1000 } = {}) {
    const spec = getNumericSpec(field);
    switch (spec?.kind) {
        case 'boolean':
            return Boolean(rawValue);
        case 'unit':
            return assertUnitNumber(rawValue, field);
        case 'optionalUnit':
            return assertOptionalUnitNumber(rawValue, field);
        case 'optionalInt': {
            const maxValue = spec.maxFromScanDepth ? maxScanDepth : spec.max;
            return assertOptionalInt(rawValue, maxValue, field, spec.min);
        }
        default:
            throw new RangeError(`Unsupported patch setting field: ${field}`);
    }
}

/**
 * Validates and applies a partial patch covering all schema-marked patchable setting fields.
 * Unknown or credential-related fields are ignored.
 * @param {object} settings Live settings object to mutate in place
 * @param {object} [patch={}] Partial settings patch
 * @param {{ maxScanDepth?: number }} [options={}] Validation bounds
 * @returns {boolean} True if at least one recognized field was updated
 */
export function applySettingsPatch(settings, patch = {}, { maxScanDepth = 1000 } = {}) {
    if (!patch || typeof patch !== 'object') {
        throw new TypeError('Settings patch must be an object.');
    }

    let changed = false;
    for (const key of PATCHABLE_SETTINGS_KEYS) {
        if (Object.hasOwn(patch, key) && patch[key] !== undefined) {
            settings[key] = assertSettingValue(key, patch[key], { maxScanDepth });
            changed = true;
        }
    }

    return changed;
}

/**
 * Removes extension settings from SillyTavern's `extensionSettings` bag.
 * @param {Record<string, any>} extensionSettings SillyTavern `extensionSettings` bag
 */
export function cleanSettings(extensionSettings) {
    delete extensionSettings[SETTINGS_KEY];
}

/**
 * Resolves per-call evaluation overrides against saved settings without mutating them.
 * Call-only limit overrides return `undefined` when omitted so each API uses its own configured limits.
 * @param {object} settings Live settings object
 * @param {object} [overrides={}] Per-call option overrides
 * @param {{ maxScanDepth?: number }} [bounds={}] Validation bounds
 * @returns {Record<string, any>}
 */
export function resolveEffectiveOptions(settings, overrides = {}, { maxScanDepth = 1000 } = {}) {
    /** @type {Record<string, any>} */
    const effective = {};
    for (const key of OVERRIDABLE_SETTING_KEYS) {
        const isCallOnly = Object.hasOwn(CALL_ONLY_OVERRIDE_SPECS, key);
        if (overrides[key] !== undefined) {
            effective[key] = assertSettingValue(key, overrides[key], { maxScanDepth });
        } else {
            effective[key] = isCallOnly ? undefined : settings[key];
        }
    }
    return effective;
}

/**
 * Coerces and writes a single top-level settings UI control value in place.
 * @param {object} settings Live settings object to mutate
 * @param {string} field Setting key
 * @param {any} rawValue Raw control value from the DOM
 * @param {{ maxScanDepth?: number }} [options={}] Validation bounds
 * @returns {any} Normalized value stored on `settings`
 */
export function applyUiSetting(settings, field, rawValue, { maxScanDepth = 1000 } = {}) {
    if (!Object.hasOwn(SETTING_SPECS, field) || field === 'apis') {
        throw new RangeError(`Unknown setting field: ${field}`);
    }
    const spec = SETTING_SPECS[field];
    switch (spec.kind) {
        case 'boolean':
            settings[field] = Boolean(rawValue);
            return settings[field];
        case 'unit':
            settings[field] = clampUnitNumber(rawValue, spec.defaultValue);
            return settings[field];
        case 'optionalUnit':
            settings[field] = clampOptionalUnitNumber(rawValue);
            return settings[field];
        case 'optionalInt': {
            const maxValue = spec.maxFromScanDepth ? maxScanDepth : spec.max;
            settings[field] = clampOptionalInt(rawValue, maxValue, spec.min);
            return settings[field];
        }
        default:
            throw new RangeError(`Unknown setting field: ${field}`);
    }
}

/**
 * Returns clamped activation and optional confidence thresholds for evaluation.
 * @param {object} settings Live settings object
 * @returns {{ activationThreshold: number, confidenceThreshold: number|null }}
 */
export function resolveThresholds(settings) {
    return {
        activationThreshold: clampUnitNumber(settings?.activationThreshold, DEFAULT_SETTINGS.activationThreshold),
        confidenceThreshold: clampOptionalUnitNumber(settings?.confidenceThreshold),
    };
}

/**
 * Parses a required probability threshold clamped to [0, 1], falling back when empty/invalid.
 * @param {any} rawValue Input string or number
 * @param {number} [fallback=DEFAULT_SETTINGS.activationThreshold] Fallback value
 * @returns {number}
 */
function clampUnitNumber(rawValue, fallback = DEFAULT_SETTINGS.activationThreshold) {
    const text = String(rawValue ?? '').trim();
    if (text === '') {
        return fallback;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.min(1, Math.max(0, parsed));
}

/**
 * Parses an optional probability threshold clamped to [0, 1], returning null when empty/invalid.
 * @param {any} rawValue Input string or number
 * @returns {number|null}
 */
function clampOptionalUnitNumber(rawValue) {
    const text = String(rawValue ?? '').trim();
    if (text === '') {
        return null;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
        return null;
    }
    return Math.min(1, Math.max(0, parsed));
}

/**
 * Parses an optional integer clamped to [minValue, maxValue], returning null when empty/invalid.
 * @param {any} rawValue Input string or number
 * @param {number} maxValue Upper bound
 * @param {number} [minValue=0] Lower bound
 * @returns {number|null}
 */
function clampOptionalInt(rawValue, maxValue, minValue = 0) {
    const text = String(rawValue ?? '').trim();
    if (text === '') {
        return null;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
        return null;
    }
    return Math.min(maxValue, Math.max(minValue, Math.floor(parsed)));
}

/**
 * Validates and clamps a required numeric threshold in [0, 1], throwing RangeError if invalid.
 * @param {any} value Input value
 * @param {string} fieldName Field name for error context
 * @returns {number}
 */
function assertUnitNumber(value, fieldName) {
    if (value === null || value === '' || typeof value === 'boolean') {
        throw new RangeError(`${fieldName} must be a number between 0 and 1.`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        throw new RangeError(`${fieldName} must be a number between 0 and 1.`);
    }
    return Math.min(1, Math.max(0, num));
}

/**
 * Validates and clamps an optional threshold in [0, 1]; null or blank clears the value.
 * @param {any} value Input value
 * @param {string} fieldName Field name for error context
 * @returns {number|null}
 */
function assertOptionalUnitNumber(value, fieldName) {
    if (value === null || String(value).trim() === '') {
        return null;
    }
    if (typeof value === 'boolean') {
        throw new RangeError(`${fieldName} must be a number between 0 and 1, or null.`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        throw new RangeError(`${fieldName} must be a number between 0 and 1, or null.`);
    }
    return Math.min(1, Math.max(0, num));
}

/**
 * Validates and clamps an optional integer to [minValue, maxValue]; null or blank clears the value.
 * @param {any} value Input value
 * @param {number} maxValue Upper bound
 * @param {string} fieldName Field name for error context
 * @param {number} [minValue=0] Lower bound
 * @returns {number|null}
 */
function assertOptionalInt(value, maxValue, fieldName, minValue = 0) {
    if (value === null || String(value).trim() === '') {
        return null;
    }
    if (typeof value === 'boolean') {
        throw new RangeError(`${fieldName} must be an integer between ${minValue} and ${maxValue}, or null.`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
        throw new RangeError(`${fieldName} must be an integer between ${minValue} and ${maxValue}, or null.`);
    }
    return Math.min(maxValue, Math.max(minValue, Math.floor(num)));
}

/**
 * Checks whether a token explicitly requests clearing an optional setting.
 * @param {any} raw Input token
 * @returns {boolean}
 */
export function isClearToken(raw) {
    return CLEAR_TOKENS.has(String(raw ?? '').trim().toLowerCase());
}

/**
 * Strictly parses a numeric threshold in [0, 1] without clamping; returns null if invalid.
 * @param {any} raw Input value
 * @returns {number|null}
 */
function parseStrictThreshold(raw) {
    const text = String(raw ?? '').trim();
    if (text === '') {
        return null;
    }
    const num = Number(text);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
        return null;
    }
    return num;
}

/**
 * Strictly parses an integer in [minValue, maxValue] without clamping; returns null if invalid.
 * @param {any} raw Input value
 * @param {number} maxValue Upper bound
 * @param {number} [minValue=0] Lower bound
 * @returns {number|null}
 */
function parseStrictInt(raw, maxValue, minValue = 0) {
    const text = String(raw ?? '').trim();
    if (text === '') {
        return null;
    }
    const num = Number(text);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < minValue || num > maxValue) {
        return null;
    }
    return num;
}

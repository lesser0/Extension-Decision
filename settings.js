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

/**
 * Declarative schema for extension settings.
 * Drives defaults, public projection, patch allowlists, UI coercion, overrides, and numeric bounds.
 */
const SETTING_SPECS = Object.freeze({
    apiFormat: Object.freeze({ kind: 'format', defaultValue: API_FORMATS.GEMINI, patchable: false, overridable: false }),
    apiEndpoint: Object.freeze({ kind: 'string', defaultValue: '', patchable: false, overridable: false }),
    model: Object.freeze({ kind: 'string', defaultValue: '', patchable: false, overridable: false }),
    authMode: Object.freeze({ kind: 'authMode', defaultValue: AUTH_MODES.X_GOOG_API_KEY, patchable: false, overridable: false }),
    maxContextLength: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_CONTEXT_LENGTH,
        max: MAX_CONTEXT_LENGTH_LIMIT,
        patchable: true,
        overridable: true,
    }),
    questionContextReserve: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_QUESTION_CONTEXT_RESERVE,
        max: MAX_QUESTION_CONTEXT_RESERVE_LIMIT,
        patchable: true,
        overridable: true,
    }),
    maxQuestionsPerRequest: Object.freeze({
        kind: 'optionalInt',
        defaultValue: null,
        min: MIN_QUESTIONS_PER_REQUEST,
        max: MAX_QUESTIONS_PER_REQUEST_LIMIT,
        patchable: true,
        overridable: true,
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

export const DEFAULT_SETTINGS = Object.freeze(
    Object.fromEntries(SETTING_ENTRIES.map(([key, spec]) => [key, spec.defaultValue])),
);

const CLEAR_TOKENS = new Set(['none', 'clear', 'null']);
const PATCHABLE_SETTINGS_KEYS = Object.freeze(
    SETTING_ENTRIES.filter(([, spec]) => spec.patchable).map(([key]) => key),
);
export const OVERRIDABLE_SETTING_KEYS = Object.freeze(
    SETTING_ENTRIES.filter(([, spec]) => spec.overridable).map(([key]) => key),
);

/**
 * Returns the numeric `{ min, max }` bounds for a setting key, or `null` for non-numeric settings.
 * @param {string} field Setting key
 * @param {{ maxScanDepth?: number }} [bounds={}] Dynamic bounds
 * @returns {{ min: number, max: number }|null}
 */
export function getSettingBounds(field, { maxScanDepth = 1000 } = {}) {
    const spec = Object.hasOwn(SETTING_SPECS, field) ? SETTING_SPECS[field] : null;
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
    const spec = Object.hasOwn(SETTING_SPECS, field) ? SETTING_SPECS[field] : null;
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

/**
 * Ensures `extensionSettings[SETTINGS_KEY]` exists and contains all default keys,
 * returning the live object reference.
 * @param {Record<string, any>} extensionSettings SillyTavern `extensionSettings` bag
 * @returns {Record<string, any>}
 */
export function readSettings(extensionSettings) {
    if (!extensionSettings[SETTINGS_KEY] || typeof extensionSettings[SETTINGS_KEY] !== 'object') {
        extensionSettings[SETTINGS_KEY] = { ...DEFAULT_SETTINGS };
        return extensionSettings[SETTINGS_KEY];
    }

    const settings = extensionSettings[SETTINGS_KEY];
    for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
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
        projected[key] = spec.kind === 'boolean' ? Boolean(settings[key]) : settings[key];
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
    const spec = SETTING_SPECS[field];
    switch (spec.kind) {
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
 * @param {object} settings Live settings object
 * @param {object} [overrides={}] Per-call option overrides
 * @param {{ maxScanDepth?: number }} [bounds={}] Validation bounds
 * @returns {Record<string, any>}
 */
export function resolveEffectiveOptions(settings, overrides = {}, { maxScanDepth = 1000 } = {}) {
    /** @type {Record<string, any>} */
    const effective = {};
    for (const key of OVERRIDABLE_SETTING_KEYS) {
        effective[key] = overrides[key] !== undefined
            ? assertSettingValue(key, overrides[key], { maxScanDepth })
            : settings[key];
    }
    return effective;
}

/**
 * Coerces and writes a single settings UI control value in place.
 * Centralizes format-to-auth syncing and numeric clamping inside `settings.js`.
 * @param {object} settings Live settings object to mutate
 * @param {string} field Setting key
 * @param {any} rawValue Raw control value from the DOM
 * @param {{ maxScanDepth?: number }} [options={}] Validation bounds
 * @returns {any} Normalized value stored on `settings`
 */
export function applyUiSetting(settings, field, rawValue, { maxScanDepth = 1000 } = {}) {
    if (!Object.hasOwn(SETTING_SPECS, field)) {
        throw new RangeError(`Unknown setting field: ${field}`);
    }
    const spec = SETTING_SPECS[field];
    switch (spec.kind) {
        case 'boolean':
            settings[field] = Boolean(rawValue);
            return settings[field];
        case 'format': {
            const selected = String(rawValue);
            const apiFormat = Object.values(API_FORMATS).includes(selected)
                ? selected
                : API_FORMATS.GEMINI;
            settings.apiFormat = apiFormat;
            settings.authMode = FORMAT_DEFAULTS[apiFormat].authMode;
            return apiFormat;
        }
        case 'string':
            settings[field] = String(rawValue ?? '').trim();
            return settings[field];
        case 'authMode': {
            const value = String(rawValue);
            settings.authMode = Object.values(AUTH_MODES).includes(value) ? value : AUTH_MODES.X_GOOG_API_KEY;
            return settings.authMode;
        }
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

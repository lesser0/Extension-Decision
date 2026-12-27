/**
 * STscript slash-command handlers for the Decision extension.
 * Kept free of browser/SillyTavern imports for standalone testing.
 */

import { QUESTION_TYPES, formatDecisionError, formatDecisionToast } from './decision-api.js';
import { DEFAULT_MAX_SCAN_DEPTH } from './prompt-builder.js';
import {
    OVERRIDABLE_SETTING_KEYS,
    getSettingBounds,
    parseStrictSettingValue,
    isClearToken,
} from './settings.js';
import { tr } from './i18n.js';

const VALID_QUESTION_TYPES = new Set([...Object.values(QUESTION_TYPES), 'predicate']);
const TRUE_BOOLEAN_TOKENS = new Set(['on', 'true', '1']);
const FALSE_BOOLEAN_TOKENS = new Set(['off', 'false', '0']);
const DECIDE_NAMED_ARG_KEYS = Object.freeze([
    'type',
    'criteria',
    'input',
    'threshold',
    'confidence',
    'scan_depth',
    'max_recursion',
    'max_context',
    'question_reserve',
    'max_questions',
    'return',
]);

function projectDecideArgsForDebug(args) {
    /** @type {Record<string, any>} */
    const safe = {};
    if (!args || typeof args !== 'object') {
        return safe;
    }
    for (const key of DECIDE_NAMED_ARG_KEYS) {
        if (Object.hasOwn(args, key) && args[key] !== undefined) {
            safe[key] = args[key];
        }
    }
    return safe;
}

function defaultIsTrueBoolean(arg) {
    return TRUE_BOOLEAN_TOKENS.has(String(arg ?? '').trim().toLowerCase());
}

function defaultIsFalseBoolean(arg) {
    return FALSE_BOOLEAN_TOKENS.has(String(arg ?? '').trim().toLowerCase());
}

/**
 * Creates the slash-command callback handlers bound to extension callbacks and optional host adapters.
 * @param {object} options Handler dependencies
 * @param {() => object} options.getDecisionSettings Returns current non-secret settings copy
 * @param {(patch: object) => object} options.setDecisionSettings Updates and persists settings
 * @param {(questions: any, options?: object) => Promise<any>} options.decide Executes a decision evaluation
 * @param {number} [options.maxScanDepth=DEFAULT_MAX_SCAN_DEPTH] Upper bound for scan depth
 * @param {(arg: string) => boolean} [options.isTrueBoolean] Optional true-boolean token matcher
 * @param {(arg: string) => boolean} [options.isFalseBoolean] Optional false-boolean token matcher
 * @param {(returnType: string, results: any) => string|Promise<string>} [options.formatObjectReturn] Optional non-scalar return formatter
 * @param {(message: string) => void} [options.notifyError] Optional error notifier
 * @param {((source: string, error: any) => void)|null} [options.onError=null] Optional deduplicated error reporter
 * @param {((source: string, outcome: { level: 'error'|'warning'|'success', error?: any, errors?: any[], summary?: string }) => void)|null} [options.onOutcome=null] Optional final outcome notifier
 */
export function createCommandHandlers({
    getDecisionSettings,
    setDecisionSettings,
    decide,
    maxScanDepth = DEFAULT_MAX_SCAN_DEPTH,
    isTrueBoolean = defaultIsTrueBoolean,
    isFalseBoolean = defaultIsFalseBoolean,
    formatObjectReturn = (_returnType, results) => JSON.stringify(results),
    notifyError = msg => globalThis.toastr?.error?.(msg),
    onError = null,
    onOutcome = null,
}) {
    function reportCommandError(commandName, error) {
        const source = `/${commandName}`;
        if (typeof onError === 'function') {
            onError(source, error);
            return;
        }
        console.error(`[Decision] ${source} failed:`, error);
        notifyError(formatDecisionError(source, error));
    }

    function reportValidationError(commandName, message) {
        const source = `/${commandName}`;
        const err = new Error(message);
        if (typeof onOutcome === 'function') {
            onOutcome(source, { level: 'error', error: err });
            return;
        }
        notifyError(formatDecisionToast(source, { level: 'error', error: err }).message);
    }
    const boundsOptions = { maxScanDepth };
    const formatSettingError = (field) => {
        const bounds = getSettingBounds(field, boundsOptions);
        switch (field) {
            case 'activationThreshold':
                return tr('Threshold must be a number between 0 and 1.');
            case 'confidenceThreshold':
                return tr('Confidence threshold must be a number between 0 and 1.');
            case 'scanDepth':
                return tr('Scan depth must be an integer between 0 and {max}.', { max: bounds.max });
            case 'maxRecursionDepth':
                return tr('Max recursion depth must be an integer between 0 and {max}.', { max: bounds.max });
            case 'maxContextLength':
                return tr('Max context length must be an integer between {min} and {max}.', { min: bounds.min, max: bounds.max });
            case 'questionContextReserve':
                return tr('Question context reserve must be an integer between {min} and {max}.', { min: bounds.min, max: bounds.max });
            case 'maxQuestionsPerRequest':
                return tr('Max questions per batch must be an integer between {min} and {max}.', { min: bounds.min, max: bounds.max });
            default:
                return '';
        }
    };

    const OVERRIDE_SPECS = [
        { arg: 'threshold', field: 'activationThreshold', allowClear: false },
        { arg: 'confidence', field: 'confidenceThreshold', allowClear: true },
        { arg: 'scan_depth', field: 'scanDepth', allowClear: true },
        { arg: 'max_recursion', field: 'maxRecursionDepth', allowClear: true },
        { arg: 'max_context', field: 'maxContextLength', allowClear: true },
        { arg: 'question_reserve', field: 'questionContextReserve', allowClear: true },
        { arg: 'max_questions', field: 'maxQuestionsPerRequest', allowClear: true },
    ];

    function createOptionalSettingHandler(commandName, field) {
        return (_args, value) => {
            try {
                const currentSettings = getDecisionSettings();
                if (currentSettings?.debug) {
                    console.log(`[Decision][Debug] Slash command: /${commandName}`, {
                        explicit: { value },
                        inherited: currentSettings,
                    });
                }
                const raw = String(value ?? '').trim();
                if (!raw) {
                    const current = currentSettings[field];
                    return current === null || current === undefined ? '' : String(current);
                }
                if (isClearToken(raw)) {
                    setDecisionSettings({ [field]: null });
                    return '';
                }
                const parsed = parseStrictSettingValue(field, raw, boundsOptions);
                if (parsed === null) {
                    reportValidationError(commandName, formatSettingError(field));
                    return '';
                }
                const updated = setDecisionSettings({ [field]: parsed });
                return String(updated[field]);
            } catch (error) {
                reportCommandError(commandName, error);
                return '';
            }
        };
    }

    function parseOverride(rawValue, field, allowClear) {
        const text = String(rawValue ?? '').trim();
        if (!text) {
            return { provided: false, valid: true, value: undefined, error: '' };
        }
        if (allowClear && isClearToken(text)) {
            return { provided: true, valid: true, value: null, error: '' };
        }
        const parsed = parseStrictSettingValue(field, text, boundsOptions);
        if (parsed === null) {
            return { provided: true, valid: false, value: undefined, error: formatSettingError(field) };
        }
        return { provided: true, valid: true, value: parsed, error: '' };
    }

    function handleWorldInfoEnabled(_args, value) {
        try {
            const currentSettings = getDecisionSettings();
            if (currentSettings?.debug) {
                console.log('[Decision][Debug] Slash command: /decision-wi-enabled', {
                    explicit: { value },
                    inherited: currentSettings,
                });
            }
            const raw = String(value ?? '').trim();
            if (!raw) {
                return String(Boolean(currentSettings.worldInfoEnabled));
            }
            if (raw.toLowerCase() === 'toggle') {
                const next = !currentSettings.worldInfoEnabled;
                setDecisionSettings({ worldInfoEnabled: next });
                return String(next);
            }
            if (isTrueBoolean(raw)) {
                setDecisionSettings({ worldInfoEnabled: true });
                return 'true';
            }
            if (isFalseBoolean(raw)) {
                setDecisionSettings({ worldInfoEnabled: false });
                return 'false';
            }
            reportValidationError('decision-wi-enabled', tr('Invalid boolean value: {value}', { value: raw }));
            return '';
        } catch (error) {
            reportCommandError('decision-wi-enabled', error);
            return '';
        }
    }

    function handleThreshold(_args, value) {
        try {
            const currentSettings = getDecisionSettings();
            if (currentSettings?.debug) {
                console.log('[Decision][Debug] Slash command: /decision-threshold', {
                    explicit: { value },
                    inherited: currentSettings,
                });
            }
            const raw = String(value ?? '').trim();
            if (!raw) {
                return String(currentSettings.activationThreshold);
            }
            const parsed = parseStrictSettingValue('activationThreshold', raw, boundsOptions);
            if (parsed === null) {
                reportValidationError('decision-threshold', formatSettingError('activationThreshold'));
                return '';
            }
            const updated = setDecisionSettings({ activationThreshold: parsed });
            return String(updated.activationThreshold);
        } catch (error) {
            reportCommandError('decision-threshold', error);
            return '';
        }
    }

    const handleConfidence = createOptionalSettingHandler('decision-confidence', 'confidenceThreshold');
    const handleScanDepth = createOptionalSettingHandler('decision-scan-depth', 'scanDepth');
    const handleMaxRecursion = createOptionalSettingHandler('decision-wi-max-recursion', 'maxRecursionDepth');

    async function handleDecide(args, questionsText) {
        try {
            const currentSettings = getDecisionSettings();
            const debug = Boolean(currentSettings?.debug);
            const logValidationFailure = (validationError) => {
                if (debug) {
                    console.log('[Decision][Debug] Slash command: /decision-decide', {
                        explicit: { args: projectDecideArgsForDebug(args), questionsText },
                        inherited: currentSettings,
                        validationError,
                    });
                }
            };

            const rawQuestions = String(questionsText ?? '').trim();
            if (!rawQuestions) {
                const msg = tr('Questions text is required.');
                logValidationFailure(msg);
                reportValidationError('decision-decide', msg);
                return '';
            }

            /** @type {any} */
            let parsedQuestions = rawQuestions;
            const looksLikeJson = (rawQuestions.startsWith('[') && rawQuestions.endsWith(']'))
                || (rawQuestions.startsWith('{') && rawQuestions.endsWith('}'));
            if (looksLikeJson) {
                try {
                    parsedQuestions = JSON.parse(rawQuestions);
                } catch (error) {
                    const msg = tr('Invalid JSON for questions: {error}', { error: error?.message ?? error });
                    logValidationFailure(msg);
                    reportValidationError('decision-decide', msg);
                    return '';
                }
            } else if (args?.type || args?.criteria) {
                const qType = String(args.type ?? 'noul').trim().toLowerCase() || 'noul';
                if (!VALID_QUESTION_TYPES.has(qType)) {
                    const msg = tr('Invalid question type: {type}', { type: qType });
                    logValidationFailure(msg);
                    reportValidationError('decision-decide', msg);
                    return '';
                }
                /** @type {any} */
                let parsedCriteria = undefined;
                if (args?.criteria !== undefined && String(args.criteria).trim() !== '') {
                    try {
                        parsedCriteria = JSON.parse(String(args.criteria));
                    } catch (error) {
                        const msg = tr('Invalid JSON for criteria: {error}', { error: error?.message ?? error });
                        logValidationFailure(msg);
                        reportValidationError('decision-decide', msg);
                        return '';
                    }
                }
                parsedQuestions = {
                    type: qType,
                    instructions: rawQuestions,
                    criteria: parsedCriteria,
                };
            }

            /** @type {Record<string, any>} */
            const options = {};
            if (args?.input !== undefined && String(args.input).length > 0) {
                options.input = String(args.input);
            }

            for (const { arg, field, allowClear } of OVERRIDE_SPECS) {
                const parsed = parseOverride(args?.[arg], field, allowClear);
                if (!parsed.valid) {
                    logValidationFailure(allowClear ? `invalid_${arg}` : parsed.error);
                    reportValidationError('decision-decide', parsed.error);
                    return '';
                }
                if (parsed.provided) {
                    options[field] = parsed.value;
                }
            }

            const returnType = String(args?.return ?? 'object').trim().toLowerCase() || 'object';
            if (debug) {
                const effective = { returnType };
                for (const key of OVERRIDABLE_SETTING_KEYS) {
                    effective[key] = Object.hasOwn(options, key) ? options[key] : currentSettings[key];
                }
                console.log('[Decision][Debug] Slash command: /decision-decide', {
                    explicit: { args: projectDecideArgsForDebug(args), questionsText, parsedQuestions, options, returnType },
                    inherited: currentSettings,
                    effective,
                });
            }

            const outcome = await decide(parsedQuestions, options);
            const outcomeErrors = Array.isArray(outcome.errors) ? outcome.errors : [];
            const requestCount = Number(outcome.usage?.requestCount) || 0;
            if (outcomeErrors.length > 0 || requestCount > 0) {
                const total = Object.keys(outcome.results ?? {}).length;
                const activated = Array.isArray(outcome.activatedIds) ? outcome.activatedIds.length : 0;
                const summary = total > 0 ? tr('{activated}/{total} activated', { activated, total }) : '';
                onOutcome?.('/decision-decide', {
                    level: outcomeErrors.length > 0 ? 'warning' : 'success',
                    errors: outcomeErrors,
                    summary,
                });
            }
            const firstEntry = Object.values(outcome.results)[0];

            if (returnType === 'bool') {
                return String(Boolean(firstEntry?.activated));
            }
            if (returnType === 'noul') {
                return typeof firstEntry?.noul === 'number' ? String(firstEntry.noul) : '';
            }
            if (returnType === 'choice') {
                return firstEntry?.choice ?? '';
            }
            if (returnType === 'score') {
                return typeof firstEntry?.score === 'number' ? String(firstEntry.score) : '';
            }
            if (returnType === 'ids') {
                return JSON.stringify(outcome.activatedIds);
            }

            const formatted = await formatObjectReturn(returnType, outcome.results);
            return typeof formatted === 'string' ? formatted : '';
        } catch (error) {
            reportCommandError('decision-decide', error);
            return '';
        }
    }

    return {
        handleWorldInfoEnabled,
        handleThreshold,
        handleConfidence,
        handleScanDepth,
        handleMaxRecursion,
        handleDecide,
    };
}

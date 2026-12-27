/**
 * Public `window.Decision` client orchestration module.
 * Kept free of browser/SillyTavern imports for standalone testing.
 */

import {
    QUESTION_TYPES,
    resolveApiConfigs,
    evaluateDecisions as defaultEvaluateDecisions,
} from './decision-api.js';
import {
    DEFAULT_MAX_SCAN_DEPTH,
    buildContextInput,
    resolveEffectiveScanDepth,
} from './prompt-builder.js';
import {
    OVERRIDABLE_SETTING_KEYS,
    projectPublicSettings,
    projectSettingsPatch,
    applySettingsPatch,
    resolveEffectiveOptions,
} from './settings.js';
import { tr } from './i18n.js';

const BUILD_DEFAULT_INPUT_OPTION_KEYS = Object.freeze(['scanDepth']);
const DECIDE_OPTION_KEYS = Object.freeze(['input', ...OVERRIDABLE_SETTING_KEYS, 'signal']);
const DECIDE_NOUL_OPTION_KEYS = Object.freeze([...DECIDE_OPTION_KEYS, 'criteria']);

function formatOptionsForDebug(options, allowedKeys) {
    /** @type {Record<string, any>} */
    const safe = {};
    if (!options || typeof options !== 'object') {
        return safe;
    }
    for (const key of allowedKeys) {
        if (!Object.hasOwn(options, key) || options[key] === undefined) {
            continue;
        }
        if (key === 'signal' && options.signal) {
            safe.signal = { aborted: Boolean(options.signal.aborted) };
        } else {
            safe[key] = options[key];
        }
    }
    return safe;
}

/**
 * Creates the public Decision client bound to runtime host callbacks.
 * @param {object} host Runtime host callbacks
 * @param {() => object} host.getSettings Returns the mutable persistent settings object
 * @param {() => object} host.getWorldInfoSettings Returns global World Info settings
 * @param {() => object[]} host.getChat Returns the active chat message list
 * @param {(text: string, meta: { isUser: boolean, depth: number }) => string} host.applyChatRegex Applies prompt regexes to chat message text
 * @param {() => Promise<object[]>} host.collectScanInjections Collects scannable extension prompts
 * @param {() => object} host.getAuthorsNoteContext Returns Author's Note placement metadata
 * @param {() => void} host.saveSettingsDebounced Persists settings changes
 * @param {() => void} host.syncSettingsUi Syncs mounted settings controls after programmatic updates
 * @param {Function} [host.evaluateDecisions] Optional Decision Engine evaluator seam
 * @param {number} [host.maxScanDepth=DEFAULT_MAX_SCAN_DEPTH] Upper bound for scan depth
 * @param {((source: string, error: any) => void)|null} [host.onError=null] Optional deduplicated error reporter
 * @param {((source: string, outcome: { level: 'error'|'warning'|'success', error?: any, errors?: any[], summary?: string }) => void)|null} [host.onOutcome=null] Optional final outcome notifier
 */
export function createDecisionClient({
    getSettings,
    getWorldInfoSettings,
    getChat,
    applyChatRegex,
    collectScanInjections,
    getAuthorsNoteContext,
    saveSettingsDebounced,
    syncSettingsUi,
    evaluateDecisions = defaultEvaluateDecisions,
    maxScanDepth = DEFAULT_MAX_SCAN_DEPTH,
    onError = null,
    onOutcome = null,
}) {
    function wrapPublicCall(source, fn, { isAborted = () => false } = {}) {
        return function (...args) {
            try {
                const result = fn(...args);
                if (result && typeof result.then === 'function') {
                    return result.catch((error) => {
                        if (!isAborted(args)) {
                            onError?.(source, error);
                        }
                        throw error;
                    });
                }
                return result;
            } catch (error) {
                if (!isAborted(args)) {
                    onError?.(source, error);
                }
                throw error;
            }
        };
    }
    function summarizeApisForDebug(settings) {
        return resolveApiConfigs(settings, { enabledOnly: false }).map(cfg => ({
            id: cfg.id || undefined,
            name: cfg.name || undefined,
            enabled: cfg.enabled,
            apiFormat: cfg.apiFormat,
            endpointUrl: cfg.endpointUrl,
            model: cfg.model,
            authMode: cfg.authMode,
            maxContextLength: cfg.maxContextLength,
            questionContextReserve: cfg.questionContextReserve,
            maxQuestionsPerRequest: cfg.maxQuestionsPerRequest,
        }));
    }

    function getInheritedDecisionContext(settings) {
        const wiSettings = getWorldInfoSettings();
        return {
            ...projectPublicSettings(settings),
            resolvedApis: summarizeApisForDebug(settings),
            globalWorldInfoDepth: wiSettings.world_info_depth,
        };
    }

    function readPublicSettings() {
        return projectPublicSettings(getSettings());
    }

    function updateSettings(patch = {}) {
        const settings = getSettings();
        const changed = applySettingsPatch(settings, patch, { maxScanDepth });

        if (changed) {
            saveSettingsDebounced();
            syncSettingsUi();
        }

        return projectPublicSettings(settings);
    }

    /**
     * Returns a whitelisted copy of non-secret Decision settings.
     * API keys are managed exclusively by SillyTavern's server-side secrets store and never exposed here.
     * @returns {Record<string, any>}
     */
    function getDecisionSettings() {
        const publicSettings = readPublicSettings();
        if (publicSettings.debug) {
            console.log('[Decision][Debug] Call: getDecisionSettings', {
                explicit: {},
                inherited: publicSettings,
            });
        }
        return publicSettings;
    }

    /**
     * Updates and persists extension settings, keeping the settings UI in sync when mounted.
     * @param {object} [patch={}] Partial settings object
     * @returns {Record<string, any>}
     */
    function setDecisionSettings(patch = {}) {
        const before = readPublicSettings();
        const after = updateSettings(patch);
        if (before.debug || after.debug) {
            console.log('[Decision][Debug] Call: setDecisionSettings', {
                explicit: { patch: projectSettingsPatch(patch) },
                inherited: before,
                effective: after,
            });
        }
        return after;
    }

    async function buildDefaultInputInternal(options = {}) {
        const settings = getSettings();
        const wiSettings = getWorldInfoSettings();
        const rawChat = getChat();
        const chat = Array.isArray(rawChat) ? rawChat : [];

        const visibleRaw = chat.filter(msg => msg && !msg.is_system);
        const visibleMessages = visibleRaw.map((msg, index) => {
            const rawText = String(msg.mes ?? '');
            const depth = visibleRaw.length - index - 1;
            const regexed = applyChatRegex(rawText, { isUser: Boolean(msg.is_user), depth });
            return {
                role: msg.is_user ? 'user' : 'assistant',
                content: String(regexed ?? '').trim(),
            };
        });

        const overrideDepth = options.scanDepth !== undefined
            ? resolveEffectiveOptions(settings, { scanDepth: options.scanDepth }, { maxScanDepth }).scanDepth
            : settings.scanDepth;
        const effectiveScanDepth = resolveEffectiveScanDepth({}, {
            globalScanDepth: wiSettings.world_info_depth,
            extensionScanDepth: overrideDepth,
            maxScanDepth,
        });

        const scanInjections = await collectScanInjections();
        const authorsNoteContext = getAuthorsNoteContext();

        const input = buildContextInput({
            visibleMessages,
            effectiveScanDepth,
            entry: {},
            globalScanData: {},
            scanInjections,
            activatedContextEntries: [],
            authorsNoteContext,
            isContinue: false,
        });

        return {
            input,
            effectiveScanDepth,
            overrideDepth,
            globalScanDepth: wiSettings.world_info_depth,
        };
    }

    /**
     * Builds the default context input string from the active chat, applying prompt regexes
     * and excluding hidden messages.
     * @param {object} [options={}] Context build options
     * @param {number|null} [options.scanDepth] Optional scan depth override for this call only
     * @returns {Promise<string>}
     */
    async function buildDefaultInput(options = {}) {
        const result = await buildDefaultInputInternal(options);
        const settings = getSettings();
        if (settings.debug) {
            console.log('[Decision][Debug] Call: buildDefaultInput', {
                explicit: formatOptionsForDebug(options, BUILD_DEFAULT_INPUT_OPTION_KEYS),
                inherited: {
                    scanDepth: settings.scanDepth,
                    globalWorldInfoDepth: result.globalScanDepth,
                },
                effective: {
                    effectiveScanDepth: result.effectiveScanDepth,
                },
            });
        }
        return result.input;
    }

    async function runDecide(questions, options = {}) {
        const settings = getSettings();
        const effectiveOptions = resolveEffectiveOptions(settings, options, { maxScanDepth });
        const {
            activationThreshold: effectiveActivationThreshold,
            confidenceThreshold: effectiveConfidenceThreshold,
            scanDepth: effectiveScanDepth,
        } = effectiveOptions;

        const isObviouslyEmpty = questions === null
            || questions === undefined
            || (typeof questions === 'string' && !questions.trim())
            || (Array.isArray(questions) && questions.length === 0)
            || (typeof questions === 'object' && !Array.isArray(questions) && Object.keys(questions).length === 0);

        if (isObviouslyEmpty) {
            return {
                results: {},
                activatedIds: [],
                input: '',
                usage: { requestCount: 0, totalInputTokens: 0 },
                effectiveOptions,
                errors: [],
            };
        }

        const resolvedInput = (options.input !== undefined && options.input !== null)
            ? String(options.input).trim()
            : (await buildDefaultInputInternal({ scanDepth: effectiveScanDepth })).input;

        const apiConfigs = resolveApiConfigs(settings, { enabledOnly: true });
        const outcome = await evaluateDecisions(
            { input: resolvedInput, questions },
            {
                configs: apiConfigs,
                activationThreshold: effectiveActivationThreshold,
                confidenceThreshold: effectiveConfidenceThreshold,
                maxContextLength: effectiveOptions.maxContextLength,
                questionContextReserve: effectiveOptions.questionContextReserve,
                maxQuestionsPerRequest: effectiveOptions.maxQuestionsPerRequest,
                signal: options.signal,
                debug: Boolean(settings.debug),
            },
        );
        const errors = Array.isArray(outcome.errors) ? outcome.errors : [];

        if (outcome.items.length === 0) {
            return {
                results: {},
                activatedIds: [],
                input: '',
                usage: outcome.usage,
                effectiveOptions,
                errors,
            };
        }

        return {
            results: outcome.results,
            activatedIds: outcome.activatedIds,
            input: resolvedInput,
            usage: outcome.usage,
            effectiveOptions,
            errors,
        };
    }

    function notifyDecideOutcome(source, outcome) {
        const errors = Array.isArray(outcome?.errors) ? outcome.errors : [];
        const requestCount = Number(outcome?.usage?.requestCount) || 0;
        if (requestCount === 0 && errors.length === 0) {
            return;
        }
        const total = Object.keys(outcome?.results ?? {}).length;
        const activated = Array.isArray(outcome?.activatedIds) ? outcome.activatedIds.length : 0;
        const summary = tr('{activated}/{total} activated', { activated, total });
        onOutcome?.(source, {
            level: errors.length > 0 ? 'warning' : 'success',
            errors,
            summary,
        });
    }

    function logPublicDecideCall(name, explicitBase, options, allowedOptionKeys = DECIDE_OPTION_KEYS) {
        const settings = getSettings();
        if (!settings.debug) {
            return;
        }
        const effectiveOptions = resolveEffectiveOptions(settings, options, { maxScanDepth });
        console.log(`[Decision][Debug] Call: ${name}`, {
            explicit: {
                ...explicitBase,
                options: formatOptionsForDebug(options, allowedOptionKeys),
            },
            inherited: getInheritedDecisionContext(settings),
            effective: {
                ...effectiveOptions,
                apis: summarizeApisForDebug(settings).filter(api => api.enabled),
            },
        });
    }

    /**
     * Runs an ad-hoc decision evaluation supporting `noul`, `choice`, and `score` questions.
     * Optional parameter overrides apply only to this call and do not mutate saved settings.
     * @param {string | object | Array<string | object> | Record<string, string | object>} questions Question or collection of questions
     * @param {object} [options={}] Per-call options
     * @returns {Promise<{ results: Record<string, any>, activatedIds: string[], input: string, usage: { requestCount: number, totalInputTokens: number }, effectiveOptions: object }>}
     */
    async function decide(questions, options = {}) {
        logPublicDecideCall('decide', { questions }, options);
        const outcome = await runDecide(questions, options);
        notifyDecideOutcome('Decision.decide', outcome);
        const { errors: _errors, ...publicOutcome } = outcome;
        return publicOutcome;
    }

    /**
     * Convenience helper for a single `noul` (yes/no probability) question.
     * @param {string} instructions Question instructions
     * @param {object} [options={}] Per-call options (plus optional `criteria`)
     * @returns {Promise<{ noul: number|null, confidence: number|null, activated: boolean, input: string, usage: { requestCount: number, totalInputTokens: number }, effectiveOptions: object, raw: any }>}
     */
    async function decideNoul(instructions, options = {}) {
        const { criteria, ...restOptions } = options;
        logPublicDecideCall('decideNoul', { instructions }, options, DECIDE_NOUL_OPTION_KEYS);
        const outcome = await runDecide(
            { id: 'q_0', type: QUESTION_TYPES.NOUL, instructions, criteria },
            restOptions,
        );
        notifyDecideOutcome('Decision.decideNoul', outcome);
        const entry = outcome.results.q_0 ?? { noul: null, confidence: null, activated: false, raw: null };
        return {
            noul: entry.noul,
            confidence: entry.confidence,
            activated: entry.activated,
            input: outcome.input,
            usage: outcome.usage,
            effectiveOptions: outcome.effectiveOptions,
            raw: entry.raw,
        };
    }

    /**
     * Convenience helper for a single `choice` (pick one option) question.
     * @param {string} instructions Question instructions
     * @param {Record<string, string> | Array<string | { value?: string, label?: string, description?: string }>} choicesOrCriteria Options definition
     * @param {object} [options={}] Per-call options
     * @returns {Promise<{ choice: string|null, probabilities: Record<string, number>|null, confidence: number|null, meetsConfidence: boolean, activated: boolean, input: string, usage: { requestCount: number, totalInputTokens: number }, effectiveOptions: object, raw: any }>}
     */
    async function decideChoice(instructions, choicesOrCriteria, options = {}) {
        logPublicDecideCall('decideChoice', { instructions, choicesOrCriteria }, options);
        const outcome = await runDecide(
            { id: 'q_0', type: QUESTION_TYPES.CHOICE, instructions, criteria: choicesOrCriteria },
            options,
        );
        notifyDecideOutcome('Decision.decideChoice', outcome);
        const entry = outcome.results.q_0 ?? {
            choice: null,
            probabilities: null,
            confidence: null,
            meetsConfidence: false,
            activated: false,
            raw: null,
        };
        return {
            choice: entry.choice,
            probabilities: entry.probabilities,
            confidence: entry.confidence,
            meetsConfidence: entry.meetsConfidence,
            activated: entry.activated,
            input: outcome.input,
            usage: outcome.usage,
            effectiveOptions: outcome.effectiveOptions,
            raw: entry.raw,
        };
    }

    /**
     * Convenience helper for a single `score` (ordered rubric rating) question.
     * @param {string} instructions Question instructions
     * @param {Array<string | { label?: string, value?: string, description?: string }>} levelsOrCriteria Ordered rubric levels
     * @param {object} [options={}] Per-call options
     * @returns {Promise<{ score: number|null, probabilities: Record<string, number>|null, legend: string[]|null, confidence: number|null, meetsConfidence: boolean, activated: boolean, input: string, usage: { requestCount: number, totalInputTokens: number }, effectiveOptions: object, raw: any }>}
     */
    async function decideScore(instructions, levelsOrCriteria, options = {}) {
        logPublicDecideCall('decideScore', { instructions, levelsOrCriteria }, options);
        const outcome = await runDecide(
            { id: 'q_0', type: QUESTION_TYPES.SCORE, instructions, criteria: levelsOrCriteria },
            options,
        );
        notifyDecideOutcome('Decision.decideScore', outcome);
        const entry = outcome.results.q_0 ?? {
            score: null,
            probabilities: null,
            legend: null,
            confidence: null,
            meetsConfidence: false,
            activated: false,
            raw: null,
        };
        return {
            score: entry.score,
            probabilities: entry.probabilities,
            legend: entry.legend,
            confidence: entry.confidence,
            meetsConfidence: entry.meetsConfidence,
            activated: entry.activated,
            input: outcome.input,
            usage: outcome.usage,
            effectiveOptions: outcome.effectiveOptions,
            raw: entry.raw,
        };
    }

    return {
        getDecisionSettings: wrapPublicCall('Decision.getDecisionSettings', getDecisionSettings),
        setDecisionSettings: wrapPublicCall('Decision.setDecisionSettings', setDecisionSettings),
        buildDefaultInput: wrapPublicCall('Decision.buildDefaultInput', buildDefaultInput),
        decide: wrapPublicCall('Decision.decide', decide, {
            isAborted: ([, opts]) => Boolean(opts?.signal?.aborted),
        }),
        decideNoul: wrapPublicCall('Decision.decideNoul', decideNoul, {
            isAborted: ([, opts]) => Boolean(opts?.signal?.aborted),
        }),
        decideChoice: wrapPublicCall('Decision.decideChoice', decideChoice, {
            isAborted: ([, , opts]) => Boolean(opts?.signal?.aborted),
        }),
        decideScore: wrapPublicCall('Decision.decideScore', decideScore, {
            isAborted: ([, , opts]) => Boolean(opts?.signal?.aborted),
        }),
        readPublicSettings,
        updateSettings,
        runDecide,
    };
}

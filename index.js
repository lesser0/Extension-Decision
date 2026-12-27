import { extension_prompt_types, extension_prompt_roles } from '../../../../script.js';
import { getWorldInfoSettings, scan_state, world_info_logic, world_info_position, DEFAULT_DEPTH, MAX_SCAN_DEPTH } from '../../../world-info.js';
import { NOTE_MODULE_NAME, shouldWIAddPrompt, metadata_keys } from '../../../authors-note.js';
import { evaluateCharacterFilter } from '../../../world-info-character-filter.js';
import { getRegexedString, regex_placement } from '../../../extensions/regex/engine.js';
import { copyText, getCharaFilename, getStringHash } from '../../../utils.js';
import { getTagKeyForEntity } from '../../../tags.js';
import { user_avatar } from '../../../personas.js';
import { GENERATION_TYPE_TRIGGERS } from '../../../constants.js';
import { secret_state } from '../../../secrets.js';
import {
    API_FORMATS,
    AUTH_MODES,
    QUESTION_TYPES,
    getProviderRequests,
    resetKeyRotationState,
    resolveApiConfig,
    resolveApiConfigs,
    hasEndpointApiKey,
    evaluateDecisions,
    evaluateDecisionsOnApi,
    createNotificationReporter,
} from './decision-api.js';
import { createDecisionClient } from './decision-client.js';
import { substituteSideEffectFreeMacros } from './safe-macros.js';
import { createWorldInfoScanner } from './world-info-scan.js';
import {
    DEFAULT_SETTINGS,
    readSettings,
    cleanSettings,
} from './settings.js';
import { createSettingsUi } from './settings-ui.js';
import { initI18n, tr } from './i18n.js';
import { registerSlashCommands } from './slash-commands.js';

const EXTENSION_FOLDER = 'third-party/Extension-Decision';

const providerTransport = {
    isSupported: () => Boolean(getProviderRequests()),
    send(request) {
        const providerRequests = getProviderRequests();
        if (!providerRequests) {
            throw new Error(tr('Requires SillyTavern 1.20.0 or newer.'));
        }
        return providerRequests.send(request);
    },
    hasKey: url => Boolean(getProviderRequests()?.hasKey(url)),
    listKeys(url) {
        const providerRequests = getProviderRequests();
        if (!providerRequests) {
            return [];
        }
        const keyName = providerRequests.getKeyName(url);
        const list = secret_state?.[keyName];
        return Array.isArray(list) ? list : [];
    },
    async rotateKey(url, id, signal) {
        const providerRequests = getProviderRequests();
        if (!providerRequests) {
            throw new Error(tr('Requires SillyTavern 1.20.0 or newer.'));
        }
        const keyName = providerRequests.getKeyName(url);
        const { getRequestHeaders } = SillyTavern.getContext();
        const response = await fetch('/api/secrets/rotate', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ key: keyName, id }),
            signal,
        });
        if (!response.ok) {
            throw new Error(tr('Failed to rotate API key (HTTP {status}).', { status: response.status }));
        }
        // Keep the live secret_state array aligned without triggering SillyTavern's main_api reconnect.
        const list = secret_state?.[keyName];
        if (Array.isArray(list)) {
            for (const entry of list) {
                if (entry) {
                    entry.active = entry.id === id;
                }
            }
        }
    },
    createKeyButton(url, options) {
        const providerRequests = getProviderRequests();
        return providerRequests ? providerRequests.createKeyButton(url, options) : null;
    },
};

const evaluateWithProvider = (batch, options = {}) => evaluateDecisions(batch, {
    ...options,
    transport: options.transport ?? providerTransport,
});

const evaluateOnApiWithProvider = (batches, apiConfig, options = {}) => evaluateDecisionsOnApi(batches, apiConfig, {
    ...options,
    transport: options.transport ?? providerTransport,
});

async function copyErrorDetails(details) {
    try {
        await copyText(details);
        toastr.info(tr('Copied error details.'), '', { timeOut: 2000, escapeHtml: true });
    } catch (error) {
        console.error('[Decision] Failed to copy error details:', error);
    }
}

function showDecisionToast({ level, message, details = null }) {
    const notify = typeof toastr?.[level] === 'function' ? toastr[level].bind(toastr) : toastr.error.bind(toastr);
    notify(message, '', {
        escapeHtml: true,
        ...(details ? { onclick: () => { void copyErrorDetails(details); } } : {}),
    });
}

const { reportError, reportOutcome } = createNotificationReporter({
    notifyToast: showDecisionToast,
    shouldNotifyError: () => {
        try {
            const settings = getSettings();
            return Boolean(settings.showErrorToasts || settings.debug);
        } catch {
            return true;
        }
    },
    shouldNotifyDebug: () => {
        try {
            return Boolean(getSettings().debug);
        } catch {
            return false;
        }
    },
});

const settingsUi = createSettingsUi({
    extensionFolder: EXTENSION_FOLDER,
    getSettings,
    providerTransport,
    onError: reportError,
    onOutcome: reportOutcome,
});

/**
 * Returns the persistent extension settings object initialized from defaults.
 * @returns {{ apis: Array<object>, worldInfoEnabled: boolean, activationThreshold: number, confidenceThreshold: number|null, scanDepth: number|null, maxRecursionDepth: number|null, showErrorToasts: boolean, debug: boolean }}
 */
function getSettings() {
    return readSettings(SillyTavern.getContext().extensionSettings);
}

/**
 * Returns the resolved enabled API configs from current settings in priority order.
 * @returns {ReturnType<typeof resolveApiConfigs>}
 */
function getResolvedApiConfigs() {
    return resolveApiConfigs(getSettings(), { enabledOnly: true });
}

/**
 * Returns the first resolved enabled API config, or a default config if none are enabled.
 * @returns {ReturnType<typeof resolveApiConfig>}
 */
function getResolvedApiConfig() {
    return getResolvedApiConfigs()[0] ?? resolveApiConfig({});
}

const decisionClient = createDecisionClient({
    getSettings,
    getWorldInfoSettings,
    getChat: () => SillyTavern.getContext().chat,
    applyChatRegex: (text, { isUser, depth }) => getRegexedString(
        text,
        isUser ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT,
        { isPrompt: true, depth },
    ),
    collectScanInjections,
    getAuthorsNoteContext,
    saveSettingsDebounced: () => SillyTavern.getContext().saveSettingsDebounced(),
    syncSettingsUi: () => settingsUi.sync(),
    evaluateDecisions: evaluateWithProvider,
    maxScanDepth: MAX_SCAN_DEPTH,
    onError: reportError,
    onOutcome: reportOutcome,
});

export const {
    getDecisionSettings,
    setDecisionSettings,
    buildDefaultInput,
    decide,
    decideNoul,
    decideChoice,
    decideScore,
} = decisionClient;

globalThis.Decision = Object.freeze({
    QUESTION_TYPES,
    API_FORMATS,
    AUTH_MODES,
    getDecisionSettings,
    setDecisionSettings,
    buildDefaultInput,
    decide,
    decideNoul,
    decideChoice,
    decideScore,
});

/**
 * Collects extension prompts marked with `scan: true` along with their placement metadata,
 * matching `getExtensionPrompt()` alphabetical key ordering.
 * @returns {Promise<Array<{ key: string, text: string, position: number, depth: number, role: number }>>}
 */
async function collectScanInjections() {
    const context = SillyTavern.getContext();
    const { extensionPrompts, substituteParams, name1, name2 } = context;
    if (!extensionPrompts || typeof extensionPrompts !== 'object') {
        return [];
    }

    const injections = [];
    for (const key of Object.keys(extensionPrompts).sort()) {
        const prompt = extensionPrompts[key];
        if (!prompt?.scan || !prompt.value) {
            continue;
        }
        if (typeof prompt.filter === 'function' && !await prompt.filter()) {
            continue;
        }
        const text = substituteSideEffectFreeMacros(String(prompt.value), {
            substituteParams,
            name1: name1 ?? '',
            name2: name2 ?? '',
            context,
        }).trim();
        if (text) {
            injections.push({
                key,
                text,
                position: prompt.position,
                depth: Number(prompt.depth ?? 0),
                role: prompt.role ?? extension_prompt_roles.SYSTEM,
            });
        }
    }
    return injections;
}

/**
 * Returns Author's Note placement metadata so activated ANTop/ANBottom WI entries
 * can be positioned identically to SillyTavern's prompt builder.
 * @returns {{ active: boolean, moduleName: string, position: number, depth: number, role: number }}
 */
function getAuthorsNoteContext() {
    const { chatMetadata } = SillyTavern.getContext();
    return {
        active: Boolean(shouldWIAddPrompt),
        moduleName: NOTE_MODULE_NAME,
        position: chatMetadata?.[metadata_keys.position] ?? extension_prompt_types.IN_CHAT,
        depth: Number(chatMetadata?.[metadata_keys.depth] ?? DEFAULT_DEPTH),
        role: chatMetadata?.[metadata_keys.role] ?? extension_prompt_roles.SYSTEM,
    };
}

const worldInfoScanner = createWorldInfoScanner({
    getSettings,
    getWorldInfoSettings,
    getApiConfig: getResolvedApiConfig,
    getApiConfigs: getResolvedApiConfigs,
    hasApiKey: url => hasEndpointApiKey(url, providerTransport),
    getContext: () => SillyTavern.getContext(),
    collectScanInjections,
    getAuthorsNoteContext,
    getVectorsWorldInfoState: () => {
        const { extensionSettings } = SillyTavern.getContext();
        const disabledExtensions = Array.isArray(extensionSettings?.disabledExtensions)
            ? extensionSettings.disabledExtensions
            : [];
        const active = !disabledExtensions.includes('vectors')
            && typeof globalThis.vectors_rearrangeChat === 'function';
        return {
            enabledWorldInfo: active && Boolean(extensionSettings?.vectors?.enabled_world_info),
            enabledForAll: active && Boolean(extensionSettings?.vectors?.enabled_for_all),
        };
    },
    getCharacterFilterContext: () => {
        const context = SillyTavern.getContext();
        const tagKey = getTagKeyForEntity(context.characterId);
        const tagMapEntry = tagKey ? context.tagMap?.[tagKey] : null;
        return {
            character: getCharaFilename(),
            tags: Array.isArray(tagMapEntry) ? tagMapEntry : [],
            persona: user_avatar,
        };
    },
    evaluateCharacterFilter,
    applyWorldInfoRegex: (text, depth) => getRegexedString(text, regex_placement.WORLD_INFO, {
        depth,
        isMarkdown: false,
        isPrompt: true,
    }),
    hashEntry: getStringHash,
    evaluateDecisions: evaluateWithProvider,
    evaluateDecisionsOnApi: evaluateOnApiWithProvider,
    forceActivate: async (entries) => {
        const { eventSource, eventTypes } = SillyTavern.getContext();
        await eventSource.emit(eventTypes.WORLDINFO_FORCE_ACTIVATE, entries);
    },
    notifyError: (phase, error, extra) => {
        reportError(tr('World Info'), error, { phase }, {
            errors: extra?.errors ?? [],
            passPhase: extra?.passPhase,
        });
    },
    notifyComplete: ({ status, matchedCount, evaluatedCount, errors }) => {
        reportOutcome(tr('World Info'), {
            level: status,
            summary: tr('{matched}/{evaluated} matched', { matched: matchedCount, evaluated: evaluatedCount }),
            errors,
        });
    },
    constants: {
        scanState: scan_state,
        wiLogic: world_info_logic,
        atDepthPosition: world_info_position.atDepth,
        defaultDepth: DEFAULT_DEPTH,
        maxScanDepth: MAX_SCAN_DEPTH,
        generationTypeTriggers: GENERATION_TYPE_TRIGGERS,
    },
});

/**
 * Generation interceptor registered in `manifest.json`.
 * Captures the non-dry-run chat context for the upcoming `checkWorldInfo()` scan.
 * Skips quiet generations, disabled state, and missing API key.
 * @param {object[]} coreChat Prompt chat messages in chronological order
 * @param {number} _contextSize Unused context size
 * @param {Function} _abort Unused abort callback
 * @param {string} type Generation trigger type
 */
globalThis.decisionWorldInfoInterceptor = async function (coreChat, _contextSize, _abort, type) {
    await worldInfoScanner.beginGeneration(coreChat, type);
};

let isActivated = false;

/**
 * Extension activation lifecycle hook. Safe to invoke more than once.
 * @returns {Promise<void>}
 */
export async function onActivate() {
    if (isActivated) {
        return;
    }
    isActivated = true;

    await initI18n();

    const { eventSource, eventTypes } = SillyTavern.getContext();

    await settingsUi.mount();
    registerSlashCommands({
        getDecisionSettings: decisionClient.readPublicSettings,
        setDecisionSettings: decisionClient.updateSettings,
        decide: decisionClient.runDecide,
        onError: reportError,
        onOutcome: reportOutcome,
    });

    if (typeof eventSource.makeFirst === 'function') {
        eventSource.makeFirst(eventTypes.WORLDINFO_FORCE_ACTIVATE, worldInfoScanner.onForceActivate);
    } else {
        eventSource.on(eventTypes.WORLDINFO_FORCE_ACTIVATE, worldInfoScanner.onForceActivate);
    }
    eventSource.on(eventTypes.WORLDINFO_ENTRIES_LOADED, worldInfoScanner.onEntriesLoaded);
    eventSource.on(eventTypes.WORLDINFO_SCAN_DONE, worldInfoScanner.onScanDone);

    if (eventTypes.GENERATION_STARTED) {
        eventSource.on(eventTypes.GENERATION_STARTED, (type, _options, dryRun) => {
            if (!dryRun) {
                worldInfoScanner.prepareForGeneration(type);
            }
        });
    }

    [
        eventTypes.GENERATION_ENDED,
        eventTypes.GENERATION_STOPPED,
        eventTypes.CHAT_CHANGED,
    ].forEach(eventName => {
        if (eventName) {
            eventSource.on(eventName, worldInfoScanner.reset);
        }
    });

    if (eventTypes.SECRET_ROTATED) {
        eventSource.on(eventTypes.SECRET_ROTATED, () => {
            resetKeyRotationState();
            settingsUi.refresh();
        });
    }

    [
        eventTypes.APP_READY,
        eventTypes.SECRET_WRITTEN,
        eventTypes.SECRET_DELETED,
        eventTypes.WORLDINFO_SETTINGS_UPDATED,
        eventTypes.SETTINGS_UPDATED,
    ].forEach(eventName => {
        if (eventName) {
            eventSource.on(eventName, settingsUi.refresh);
        }
    });
}

/**
 * Extension cleanup lifecycle hook invoked by "Clean extension data".
 */
export function onClean() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
    cleanSettings(extensionSettings);
    saveSettingsDebounced();
    // Pass DEFAULT_SETTINGS explicitly so UI refresh does not re-create extensionSettings.decision.
    settingsUi.sync(DEFAULT_SETTINGS);
}

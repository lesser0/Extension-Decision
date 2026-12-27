/**
 * World Info semantic scan controller.
 * Manages scan lifecycle, filtering, single-step fallback, recursion/delay control,
 * entry formatting, context bucketing, and lazy global scan data construction.
 * Kept free of browser/SillyTavern imports for standalone testing.
 */

import { resolveThresholds } from './settings.js';
import { resolveRequestBudget, buildAllApisFailedError, expandErrorRecords } from './decision-api.js';
import { tr } from './i18n.js';
import {
    MATCH_SOURCE_FIELDS,
    WORLD_INFO_POSITION,
    DEFAULT_DEPTH,
    DEFAULT_MAX_SCAN_DEPTH,
    resolveEffectiveScanDepth,
    buildContextParts,
    packContextBodyItems,
} from './prompt-builder.js';
import { substituteSideEffectFreeMacros } from './safe-macros.js';

const DEFAULT_SCAN_STATE = Object.freeze({
    NONE: 0,
    INITIAL: 1,
    RECURSION: 2,
});

const DEFAULT_WI_LOGIC = Object.freeze({
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
});

const DEFAULT_GENERATION_TYPE_TRIGGERS = Object.freeze([
    'normal',
    'continue',
    'impersonate',
    'swipe',
    'regenerate',
    'quiet',
]);

const MAX_ENTRY_CONTENT_CHARS = 5000;
const MAX_LOG_ENTRY_CONTENT_CHARS = 80;
const UNLIMITED_RECURSION_SAFETY_CAP = 50;
const GROUP_GENERATION_MODE_APPEND_DISABLED = 2;
const KNOWN_DECORATORS = ['@@activate', '@@dont_activate'];
// Matches single ASCII `~` or full-width `～` wrapped keywords (including mixed ends),
// while excluding double-tilde patterns like Markdown strikethrough (`~~...~~`) or bare `~~`.
const MARKED_KEY_REGEX = /^[~～](?![~～])([\s\S]*?)(?<![~～])[~～]$/;

/**
 * Builds the stable `${world}.${uid}` entry identifier used by SillyTavern World Info.
 * @param {object} entry World Info entry
 * @returns {string}
 */
function getEntryKey(entry) {
    return `${entry.world}.${entry.uid}`;
}

/**
 * Normalizes `delayUntilRecursion` to a numeric level matching `world-info.js`.
 * @param {object} entry World Info entry
 * @returns {number}
 */
function getDelayLevel(entry) {
    if (!entry?.delayUntilRecursion) {
        return 0;
    }
    return entry.delayUntilRecursion === true ? 1 : (Number(entry.delayUntilRecursion) || 0);
}

/**
 * Recomputes the initial `delayUntilRecursion` level queue matching `world-info.js`.
 * @param {object[]} sortedEntries Entries loaded for the current scan
 * @returns {{ availableLevels: number[], currentLevel: number }}
 */
function getInitialRecursionDelayState(sortedEntries) {
    const availableLevels = [...new Set(
        sortedEntries
            .filter(entry => entry.delayUntilRecursion)
            .map(entry => getDelayLevel(entry))
            .filter(level => level > 0),
    )].sort((a, b) => a - b);
    const currentLevel = availableLevels.shift() ?? 0;
    return { availableLevels, currentLevel };
}

/**
 * Parses leading decorators from World Info content, mirroring `world-info.js`.
 * @param {string} content Raw entry content
 * @returns {[string[], string]}
 */
function parseDecorators(content) {
    const isKnownDecorator = (line) => {
        const candidate = line.startsWith('@@@') ? line.substring(1) : line;
        return KNOWN_DECORATORS.some(prefix => candidate.startsWith(prefix));
    };

    if (!content.startsWith('@@')) {
        return [[], content];
    }

    const lines = content.split('\n');
    const decorators = [];
    let newContent = content;
    let fallbacked = false;

    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('@@')) {
            if (lines[i].startsWith('@@@') && !fallbacked) {
                continue;
            }
            if (isKnownDecorator(lines[i])) {
                decorators.push(lines[i].startsWith('@@@') ? lines[i].substring(1) : lines[i]);
                fallbacked = false;
            } else {
                fallbacked = true;
            }
        } else {
            newContent = lines.slice(i).join('\n');
            break;
        }
    }

    return [decorators, newContent];
}

/**
 * Pre-collects active sticky/cooldown entry hashes from chat metadata in O(M) time
 * so the single-step fallback can check timed effects in O(1) per entry.
 * @param {object|undefined} bucket `chatMetadata.timedWorldInfo.sticky|cooldown`
 * @param {number} chatLength Current visible chat length
 * @returns {Set<string>}
 */
function buildActiveTimedHashSet(bucket, chatLength) {
    const active = new Set();
    if (!bucket || typeof bucket !== 'object') {
        return active;
    }
    for (const effect of Object.values(bucket)) {
        if (!effect || typeof effect !== 'object') {
            continue;
        }
        if (chatLength <= Number(effect.start) && !effect.protected) {
            continue;
        }
        if (chatLength < Number(effect.end)) {
            active.add(String(effect.hash));
        }
    }
    return active;
}

/**
 * Builds a deterministic context signature so entries with identical input context share one request.
 * @param {object} entry World Info entry
 * @param {number} effectiveScanDepth Resolved scan depth
 * @returns {string}
 */
function getEntryContextSignature(entry, effectiveScanDepth) {
    let flagsMask = 0;
    MATCH_SOURCE_FIELDS.forEach(({ flag }, index) => {
        if (entry?.[flag]) {
            flagsMask |= (1 << index);
        }
    });
    return `${effectiveScanDepth}|${flagsMask}`;
}

/**
 * Truncates long lore content to keep decision prompts compact.
 * @param {string} content Prompt-ready entry content
 * @returns {string}
 */
function truncateContent(content) {
    const trimmed = content.trim();
    if (trimmed.length <= MAX_ENTRY_CONTENT_CHARS) {
        return trimmed;
    }
    return `${trimmed.slice(0, MAX_ENTRY_CONTENT_CHARS)}...`;
}

/**
 * Formats an activated entry concisely for per-round console summary logs,
 * keeping its title and an opening content snippet when long.
 * @param {object} entry Activated World Info entry
 * @returns {string}
 */
function formatMatchedEntryForLog(entry) {
    const key = getEntryKey(entry);
    const title = String(entry?.comment ?? '').trim();
    const normalizedContent = String(entry?.content ?? '').replace(/\s+/g, ' ').trim();
    const snippet = normalizedContent.length > MAX_LOG_ENTRY_CONTENT_CHARS
        ? `${normalizedContent.slice(0, MAX_LOG_ENTRY_CONTENT_CHARS)}...`
        : normalizedContent;
    if (title && snippet) {
        return `[${key}] ${title}: ${snippet}`;
    }
    if (title) {
        return `[${key}] ${title}`;
    }
    if (snippet) {
        return `[${key}] ${snippet}`;
    }
    return `[${key}]`;
}

/**
 * Builds a lazy, side-effect-free `globalScanData` object exposing only the 5 card/persona
 * fields used by World Info matching. Avoids eager full-card macro evaluation.
 * @param {object} context Runtime context snapshot
 * @param {string} trigger Normalized generation trigger type
 * @returns {object}
 */
function createSafeGlobalScanData(context, trigger) {
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const characterId = context.characterId;
    const character = characters[characterId] ?? null;
    const personaRaw = context.powerUserSettings?.persona_description;
    const chatScenarioRaw = context.chatMetadata?.scenario;
    const groupId = context.groupId;
    const groups = Array.isArray(context.groups) ? context.groups : [];
    const group = groupId ? (groups.find(g => g?.id === groupId) ?? null) : null;
    const substituteParams = context.substituteParams;
    const name1 = context.name1 ?? '';
    const name2 = context.name2 ?? '';
    const collapseNewlines = Boolean(context.powerUserSettings?.collapse_newlines);
    const useGroupCards = Boolean(
        group
        && group.generation_mode
        && Array.isArray(group.members)
        && group.members.length > 0
        && character,
    );

    const safeCardReplace = (rawValue, name2Override = undefined) => {
        if (!rawValue) {
            return '';
        }
        let result = substituteSideEffectFreeMacros(String(rawValue), {
            substituteParams,
            name1,
            name2: name2Override ?? name2,
            replaceCharacterCard: false,
            context,
        });
        if (collapseNewlines) {
            result = result.replace(/\n{3,}/g, '\n\n');
        }
        return result.replace(/\r/g, '');
    };

    const customGroupTransform = (value, fieldName, charName, shouldTrim) => {
        if (!value) {
            return '';
        }
        let text = String(value).replace(/<FIELDNAME>/gi, fieldName);
        if (shouldTrim) {
            text = text.trim();
        }
        return safeCardReplace(text, charName);
    };

    const collectGroupField = (fieldName, getter) => {
        if (!useGroupCards) {
            return '';
        }
        const disabledMembers = Array.isArray(group.disabled_members) ? group.disabled_members : [];
        const values = [];
        for (const member of group.members) {
            const idx = characters.findIndex(c => c?.avatar === member);
            const charObj = characters[idx];
            if (idx === -1 || !charObj) {
                continue;
            }
            if (
                disabledMembers.includes(member)
                && Number(characterId) !== idx
                && group.generation_mode !== GROUP_GENERATION_MODE_APPEND_DISABLED
            ) {
                continue;
            }
            const trimmed = String(getter(charObj) ?? '').trim();
            if (!trimmed) {
                continue;
            }
            const prefix = customGroupTransform(group.generation_mode_join_prefix, fieldName, charObj.name, false);
            const suffix = customGroupTransform(group.generation_mode_join_suffix, fieldName, charObj.name, false);
            const body = customGroupTransform(trimmed, fieldName, charObj.name, true);
            values.push(`${prefix}${body}${suffix}`);
        }
        return values.filter(Boolean).join('\n');
    };

    const resolvers = {
        personaDescription: () => safeCardReplace(String(personaRaw ?? '').trim()),
        characterDescription: () => {
            if (useGroupCards) {
                return collectGroupField('Description', c => c.description);
            }
            return character ? safeCardReplace(String(character.description ?? '').trim()) : '';
        },
        characterPersonality: () => {
            if (useGroupCards) {
                return collectGroupField('Personality', c => c.personality);
            }
            return character ? safeCardReplace(String(character.personality ?? '').trim()) : '';
        },
        characterDepthPrompt: () => (
            character ? safeCardReplace(String(character.data?.extensions?.depth_prompt?.prompt ?? '').trim()) : ''
        ),
        scenario: () => {
            if (useGroupCards) {
                return safeCardReplace(String(chatScenarioRaw ?? '').trim()) || collectGroupField('Scenario', c => c.scenario);
            }
            return character ? safeCardReplace(String(chatScenarioRaw || character.scenario || '').trim()) : '';
        },
    };

    const globalScanData = { trigger };
    for (const [key, resolver] of Object.entries(resolvers)) {
        let resolved = false;
        let cached = '';
        Object.defineProperty(globalScanData, key, {
            enumerable: true,
            get() {
                if (!resolved) {
                    cached = resolver();
                    resolved = true;
                }
                return cached;
            },
        });
    }
    return globalScanData;
}

/**
 * Creates the World Info semantic scanner bound to runtime host callbacks.
 * @param {object} host Runtime host callbacks and optional constants
 * @returns {{ prepareForGeneration: (type: string) => void, beginGeneration: (coreChat: any[], type: string) => Promise<void>, onEntriesLoaded: (lore: object) => Promise<void>, onForceActivate: (entries: object[]) => void, onScanDone: (args: object) => Promise<void>, reset: () => void }}
 */
export function createWorldInfoScanner(host) {
    const constants = host.constants ?? {};
    const scanStateEnum = constants.scanState ?? DEFAULT_SCAN_STATE;
    const wiLogicEnum = constants.wiLogic ?? DEFAULT_WI_LOGIC;
    const atDepthPosition = constants.atDepthPosition ?? WORLD_INFO_POSITION.atDepth;
    const defaultDepth = constants.defaultDepth ?? DEFAULT_DEPTH;
    const maxScanDepth = constants.maxScanDepth ?? DEFAULT_MAX_SCAN_DEPTH;
    const generationTypeTriggers = constants.generationTypeTriggers ?? DEFAULT_GENERATION_TYPE_TRIGGERS;

    /**
     * Unified scan lifecycle state for a single non-dry-run generation (`null` = idle).
     * Stages: `'preparing'` (between `prepareForGeneration` and `beginGeneration`) -> `'active'`.
     * @type {{ stage: 'preparing'|'active', deferredExternalActivations: object[], [key: string]: any }|null}
     */
    let currentScan = null;
    let isInternalForceActivate = false;

    function isSessionCurrent(activeScan) {
        return Boolean(activeScan && currentScan === activeScan && activeScan.stage === 'active');
    }

    function clearSession(activeScan) {
        if (currentScan === activeScan) {
            currentScan = null;
        }
    }

    function notifySessionComplete(activeScan) {
        if (!activeScan || activeScan.resultNotified || activeScan.evaluatedPassCount === 0) {
            return;
        }
        activeScan.resultNotified = true;
        host.notifyComplete?.({
            status: activeScan.errors.length > 0 ? 'warning' : 'success',
            matchedCount: activeScan.matchedKeys.size,
            evaluatedCount: activeScan.evaluatedKeys.size,
            errors: activeScan.errors,
        });
    }

    function finishSession(activeScan) {
        notifySessionComplete(activeScan);
        clearSession(activeScan);
    }

    function getConfiguredApiList() {
        if (typeof host.getApiConfigs === 'function') {
            const list = host.getApiConfigs();
            return Array.isArray(list) ? list.filter(Boolean) : [];
        }
        const single = typeof host.getApiConfig === 'function' ? host.getApiConfig() : null;
        return single ? [single] : [];
    }

    function summarizeApiConfigsForDebug(apiConfigs) {
        return apiConfigs.map(cfg => ({
            id: cfg.id || undefined,
            name: cfg.name || undefined,
            apiFormat: cfg.apiFormat,
            endpointUrl: cfg.endpointUrl,
            model: cfg.model,
            authMode: cfg.authMode,
            isEndpointValid: Boolean(cfg.isEndpointValid),
            hasApiKey: Boolean(cfg.isEndpointValid && host.hasApiKey(cfg.endpointUrl)),
            maxContextLength: cfg.maxContextLength,
            questionContextReserve: cfg.questionContextReserve,
            maxQuestionsPerRequest: cfg.maxQuestionsPerRequest,
        }));
    }

    function getSkippedReason(type, settings, apiConfigs) {
        if (!settings.worldInfoEnabled) {
            return 'disabled';
        }
        if (type === 'quiet') {
            return 'quiet';
        }
        if (apiConfigs.length === 0) {
            return 'no_enabled_api';
        }
        if (!apiConfigs.some(cfg => cfg.isEndpointValid)) {
            return 'invalid_endpoint';
        }
        if (!apiConfigs.some(cfg => cfg.isEndpointValid && host.hasApiKey(cfg.endpointUrl))) {
            return 'missing_api_key';
        }
        return null;
    }

    async function emitInternalForceActivate(entries) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return;
        }
        isInternalForceActivate = true;
        try {
            await host.forceActivate(entries);
        } finally {
            isInternalForceActivate = false;
        }
    }

    async function applyMatchedEntries(activeScan, matched) {
        for (const entry of matched) {
            activeScan.forcedKeys.add(getEntryKey(entry));
        }
        // Pass exact entry references to preserve native sorting and hashes.
        await emitInternalForceActivate(matched);
        return isSessionCurrent(activeScan);
    }

    async function recoverNativeFallback(activeScan, {
        phase,
        entries,
        sortedEntries = entries,
        activatedEntries = null,
        budgetOverflowed = false,
        stateObj = null,
        notifyPhase,
        error,
    }) {
        if (!isSessionCurrent(activeScan)) {
            return;
        }
        const restored = restoreOriginalKeys(activeScan, entries);
        const priorErrors = Array.isArray(activeScan.errors) ? [...activeScan.errors] : [];
        const failPassPhase = activeScan.currentPassPhase;
        activeScan.resultNotified = true;
        // Clear currentScan before replaying deferred entries so subsequent external emissions pass through.
        clearSession(activeScan);
        const restoredExternal = budgetOverflowed
            ? 0
            : await restoreDeferredExternalActivations(activeScan, {
                sortedEntries,
                activatedEntries,
            });
        const nextState = budgetOverflowed
            ? scanStateEnum.NONE
            : (phase === 'initial' ? scanStateEnum.INITIAL : scanStateEnum.RECURSION);
        if (stateObj) {
            stateObj.next = nextState;
        }
        if (host.getSettings().debug) {
            console.log('[Decision][Debug] World Info fallback: native', {
                phase,
                restoredEntries: restored,
                restoredExternalActivations: restoredExternal,
                ...(stateObj ? { nextState } : {}),
            });
        }
        if (priorErrors.length > 0 || failPassPhase) {
            host.notifyError(notifyPhase, error, {
                errors: priorErrors,
                ...(failPassPhase ? { passPhase: failPassPhase } : {}),
            });
        } else {
            host.notifyError(notifyPhase, error);
        }
    }

    async function restoreDeferredExternalActivations(activeSession, { sortedEntries = null, activatedEntries = null } = {}) {
        const deferred = activeSession?.deferredExternalActivations;
        if (!Array.isArray(deferred) || deferred.length === 0) {
            return 0;
        }
        const sortedByKey = Array.isArray(sortedEntries)
            ? new Map(sortedEntries.map(entry => [getEntryKey(entry), entry]))
            : null;
        const seen = new Set();
        const toRestore = [];
        for (const entry of deferred) {
            if (!entry || typeof entry !== 'object') {
                continue;
            }
            const key = getEntryKey(entry);
            if (seen.has(key) || activatedEntries?.has(key)) {
                continue;
            }
            seen.add(key);
            toRestore.push(sortedByKey?.get(key) ?? entry);
        }
        deferred.length = 0;
        if (toRestore.length > 0) {
            await emitInternalForceActivate(toRestore);
        }
        return toRestore.length;
    }

    /**
     * Restores backed-up `key` and `keysecondary` arrays onto non-constant entries
     * so SillyTavern's native World Info activation can run as a fallback.
     * @param {object} activeSession Active scan session
     * @param {object[]} entries World Info entries to restore
     * @returns {number} Number of entries restored
     */
    function restoreOriginalKeys(activeSession, entries) {
        if (!activeSession?.originalKeysMap || !Array.isArray(entries)) {
            return 0;
        }
        let restored = 0;
        for (const entry of entries) {
            if (!entry || entry.constant) {
                continue;
            }
            const original = activeSession.originalKeysMap.get(getEntryKey(entry));
            if (!original) {
                continue;
            }
            entry.key = [...original.key];
            entry.keysecondary = [...original.keysecondary];
            restored++;
        }
        return restored;
    }

    async function getSessionPromptContext(activeSession) {
        if (!activeSession.scanInjections) {
            const scanInjections = await host.collectScanInjections();
            if (!isSessionCurrent(activeSession)) {
                return null;
            }
            activeSession.scanInjections = scanInjections;
            activeSession.authorsNoteContext = host.getAuthorsNoteContext();
        }
        return {
            scanInjections: activeSession.scanInjections,
            authorsNoteContext: activeSession.authorsNoteContext,
        };
    }

    function formatSelectiveLogicLabel(selectiveLogic) {
        switch (selectiveLogic) {
            case wiLogicEnum.AND_ALL:
                return 'AND ALL (all must apply)';
            case wiLogicEnum.NOT_ANY:
                return 'NOT ANY (must NOT apply)';
            case wiLogicEnum.NOT_ALL:
                return 'NOT ALL (not all apply)';
            case wiLogicEnum.AND_ANY:
            default:
                return 'AND ANY (at least one must apply)';
        }
    }

    function formatEntryPromptContent(entry, { alreadySubstituted = false, substituteParams, name1 = '', name2 = '', context } = {}) {
        const raw = String(entry?.content ?? '');
        const prepared = alreadySubstituted
            ? raw
            : substituteSideEffectFreeMacros(raw, { substituteParams, name1, name2, context });
        const regexDepth = entry?.position === atDepthPosition
            ? (entry.depth ?? defaultDepth)
            : null;
        return String(host.applyWorldInfoRegex(prepared, regexDepth) ?? '').trim();
    }

    function prepareKeys(keys, { substituteParams, name1 = '', name2 = '', context }) {
        if (!Array.isArray(keys) || keys.length === 0) {
            return { keys: [], hasMarked: false };
        }
        const prepared = keys
            .map(key => substituteSideEffectFreeMacros(String(key ?? ''), { substituteParams, name1, name2, context }).trim())
            .filter(Boolean);
        const marked = [];
        for (const item of prepared) {
            const match = MARKED_KEY_REGEX.exec(item);
            if (!match) {
                continue;
            }
            const unwrapped = match[1].trim();
            if (unwrapped) {
                marked.push(unwrapped);
            }
        }
        return {
            keys: marked.length > 0 ? marked : prepared,
            hasMarked: marked.length > 0,
        };
    }

    function buildEntryInstructions(entry, { originalKeys, substituteParams, name1 = '', name2 = '', context }) {
        const lines = [
            'Based on the provided context excerpt, should the following entry be included?',
        ];

        const title = substituteSideEffectFreeMacros(String(entry?.comment ?? ''), { substituteParams, name1, name2, context }).trim();
        if (title) {
            lines.push(`Title: ${title}`);
        }

        const primary = prepareKeys(originalKeys?.key, { substituteParams, name1, name2, context });
        if (primary.keys.length > 0) {
            lines.push(`Trigger hints: ${primary.keys.join(', ')}`);
        }

        const secondary = prepareKeys(originalKeys?.keysecondary, { substituteParams, name1, name2, context });
        if (entry?.selective && secondary.keys.length > 0 && (!primary.hasMarked || secondary.hasMarked)) {
            const logicLabel = formatSelectiveLogicLabel(entry?.selectiveLogic ?? wiLogicEnum.AND_ANY);
            lines.push(`Filter condition (${logicLabel}): ${secondary.keys.join(', ')}`);
        }

        const promptContent = formatEntryPromptContent(entry, {
            alreadySubstituted: false,
            substituteParams,
            name1,
            name2,
            context,
        });
        const contentSnippet = truncateContent(promptContent);
        if (contentSnippet) {
            lines.push(`Content: ${contentSnippet}`);
        }

        return lines.join('\n');
    }

    function groupEntriesIntoBuckets(entries, {
        visibleMessages,
        globalScanDepth,
        extensionScanDepth,
        globalScanData,
        scanInjections,
        activatedContextEntries,
        authorsNoteContext,
        isContinue,
        originalKeysMap,
        substituteParams,
        name1,
        name2,
        context,
        recursionMode = false,
    }) {
        /** @type {Map<string, { representative: object, effectiveScanDepth: number, items: Array<{ id: string, type: string, instructions: string, meta: object }> }>} */
        const grouped = new Map();
        let questionIndex = 0;

        for (const entry of entries) {
            // Recursion passes exclude chat history, so entries differing only in scanDepth share one bucket.
            const effectiveScanDepth = recursionMode
                ? 0
                : resolveEffectiveScanDepth(entry, {
                    globalScanDepth,
                    extensionScanDepth,
                    maxScanDepth,
                });
            const signature = getEntryContextSignature(entry, effectiveScanDepth);

            let group = grouped.get(signature);
            if (!group) {
                group = {
                    representative: entry,
                    effectiveScanDepth,
                    items: [],
                };
                grouped.set(signature, group);
            }

            const originalKeys = originalKeysMap?.get(getEntryKey(entry));
            const instructions = buildEntryInstructions(entry, {
                originalKeys,
                substituteParams,
                name1,
                name2,
                context,
            });

            group.items.push({
                id: `e_${questionIndex++}`,
                type: 'noul',
                instructions,
                meta: entry,
            });
        }

        /** @type {Array<{ parts: { additionalBlock: string, bodyItems: Array<{ text: string, subTexts: string[]|null }>, fullText: string }, items: Array<{ id: string, type: string, instructions: string, meta: object }> }>} */
        const buckets = [];
        for (const group of grouped.values()) {
            const parts = buildContextParts({
                visibleMessages: recursionMode ? [] : visibleMessages,
                effectiveScanDepth: recursionMode ? 0 : group.effectiveScanDepth,
                entry: group.representative,
                globalScanData,
                scanInjections: recursionMode ? [] : scanInjections,
                activatedContextEntries,
                authorsNoteContext,
                isContinue: recursionMode ? false : isContinue,
            });
            if (parts.fullText) {
                buckets.push({ parts, items: group.items });
            }
        }
        return buckets;
    }

    /**
     * Creates a per-pass character filter checker that fetches filter context at most once per pass.
     * @returns {(entry: object) => boolean}
     */
    function createCharacterFilterMatcher() {
        let filterContext = null;
        let fetched = false;

        return (entry) => {
            if (!Array.isArray(entry.characterFilter) || entry.characterFilter.length === 0) {
                return true;
            }
            if (!fetched) {
                filterContext = host.getCharacterFilterContext();
                fetched = true;
            }
            const result = host.evaluateCharacterFilter(entry.characterFilter, filterContext);
            return Boolean(result?.pass);
        };
    }

    function recordActivatedContextEntries(activeSession, entries, { alreadySubstituted = true } = {}) {
        if (!isSessionCurrent(activeSession) || !Array.isArray(entries) || entries.length === 0) {
            return [];
        }

        const context = host.getContext();
        const substituteParams = context.substituteParams;
        const name1 = context.name1 ?? '';
        const name2 = context.name2 ?? '';
        const newlyRecorded = [];

        for (const entry of entries) {
            if (!entry || entry.preventRecursion || entry.position === WORLD_INFO_POSITION.outlet) {
                continue;
            }
            const key = getEntryKey(entry);
            if (activeSession.activatedContextKeys.has(key)) {
                continue;
            }
            activeSession.activatedContextKeys.add(key);

            const content = formatEntryPromptContent(entry, {
                alreadySubstituted,
                substituteParams,
                name1,
                name2,
                context,
            });
            if (content) {
                const record = { entry, content };
                activeSession.activatedContextEntries.push(record);
                newlyRecorded.push(record);
            }
        }

        return newlyRecorded;
    }

    function isCandidate(entry, {
        isRecursion,
        currentDelayLevel,
        onlyCurrentDelayLevel = false,
        worldInfoRecursive,
        activatedEntries,
        forcedKeys,
        timedEffects,
        globalScanData,
        passesCharacterFilter,
    }) {
        const entryKey = getEntryKey(entry);
        if (entry.constant || entry.disable) {
            return false;
        }
        if (activatedEntries?.has(entryKey) || forcedKeys.has(entryKey)) {
            return false;
        }

        if (Array.isArray(entry.triggers) && entry.triggers.length > 0) {
            if (!entry.triggers.includes(globalScanData.trigger)) {
                return false;
            }
        }

        if (!passesCharacterFilter(entry)) {
            return false;
        }

        if (
            timedEffects
            && (
                timedEffects.isEffectActive('delay', entry)
                || timedEffects.isEffectActive('sticky', entry)
                || timedEffects.isEffectActive('cooldown', entry)
            )
        ) {
            return false;
        }

        const decorators = Array.isArray(entry.decorators) ? entry.decorators : [];
        if (decorators.includes('@@activate') || decorators.includes('@@dont_activate')) {
            return false;
        }

        const delayLevel = getDelayLevel(entry);
        if (!isRecursion) {
            if (delayLevel > 0) {
                return false;
            }
        } else if (onlyCurrentDelayLevel) {
            // Context did not change since the previous pass; only newly unlocked entries at this delay level need evaluation.
            if (delayLevel !== currentDelayLevel) {
                return false;
            }
            if (worldInfoRecursive && entry.excludeRecursion) {
                return false;
            }
        } else if (!worldInfoRecursive) {
            // Respect ST's global recursive toggle: only delayed-recursion entries run when recursion is off.
            if (delayLevel === 0 || delayLevel > currentDelayLevel) {
                return false;
            }
        } else {
            if (delayLevel > currentDelayLevel) {
                return false;
            }
            if (entry.excludeRecursion) {
                return false;
            }
        }

        return true;
    }

    async function evaluateCandidates(activeSession, candidates, {
        scanInjections,
        activatedContextEntries,
        authorsNoteContext,
        phase = 'scan',
        meta = null,
        recursionMode = false,
    }) {
        if (!isSessionCurrent(activeSession) || candidates.length === 0) {
            return [];
        }

        const settings = host.getSettings();
        const apiConfigs = getConfiguredApiList();
        const wiSettings = host.getWorldInfoSettings();
        const context = host.getContext();

        const groups = groupEntriesIntoBuckets(candidates, {
            visibleMessages: activeSession.visibleMessages,
            globalScanDepth: wiSettings.world_info_depth,
            extensionScanDepth: settings.scanDepth,
            globalScanData: activeSession.globalScanData,
            scanInjections,
            activatedContextEntries,
            authorsNoteContext,
            isContinue: activeSession.isContinue,
            originalKeysMap: activeSession.originalKeysMap,
            substituteParams: context.substituteParams,
            name1: context.name1 ?? '',
            name2: context.name2 ?? '',
            context,
            recursionMode,
        });

        if (groups.length === 0) {
            return [];
        }

        const { activationThreshold, confidenceThreshold } = resolveThresholds(settings);
        const debug = Boolean(settings.debug);
        const passPhase = phase === 'recursion'
            ? `recursion #${meta?.recursionRound ?? activeSession.recursionRound + 1}`
            : phase;
        activeSession.currentPassPhase = passPhase;

        if (debug) {
            console.log(`[Decision][Debug] World Info pass: ${phase}`, {
                explicit: {
                    candidateCount: candidates.length,
                    bucketCount: groups.length,
                    ...(recursionMode ? { recursionMode: true } : {}),
                    ...(meta ?? {}),
                },
                inherited: {
                    activationThreshold,
                    confidenceThreshold,
                    scanDepth: settings.scanDepth,
                    maxRecursionDepth: settings.maxRecursionDepth,
                    globalWorldInfoDepth: wiSettings.world_info_depth,
                    globalWorldInfoRecursive: wiSettings.world_info_recursive,
                    globalMaxRecursionSteps: wiSettings.world_info_max_recursion_steps,
                    apis: summarizeApiConfigsForDebug(apiConfigs),
                },
            });
        }

        const matchedSet = new Set();
        const remainingBodyEnd = new Map();
        const allItems = [];
        for (const group of groups) {
            const initialEnd = group.parts.bodyItems.length > 0 ? group.parts.bodyItems.length : 1;
            for (const item of group.items) {
                remainingBodyEnd.set(item, initialEnd);
                allItems.push(item);
            }
        }

        let totalRequestCount = 0;
        let totalInputTokens = 0;
        const apiErrors = [];
        const passErrors = [];

        async function runApiEvaluation(evalBatches, apiConfig) {
            if (typeof host.evaluateDecisionsOnApi === 'function') {
                const attempt = await host.evaluateDecisionsOnApi(evalBatches, apiConfig, {
                    activationThreshold,
                    confidenceThreshold,
                    debug,
                });
                if (!isSessionCurrent(activeSession)) {
                    return null;
                }
                totalRequestCount += Number(attempt?.usage?.requestCount) || 0;
                totalInputTokens += Number(attempt?.usage?.totalInputTokens) || 0;
                return attempt;
            }

            try {
                const outcome = await host.evaluateDecisions(evalBatches, {
                    config: apiConfig,
                    activationThreshold,
                    confidenceThreshold,
                    debug,
                });
                if (!isSessionCurrent(activeSession)) {
                    return null;
                }
                totalRequestCount += Number(outcome?.usage?.requestCount) || 0;
                totalInputTokens += Number(outcome?.usage?.totalInputTokens) || 0;
                const completedItems = new Set();
                for (const batch of evalBatches) {
                    const list = Array.isArray(batch?.questions) ? batch.questions : [];
                    for (const item of list) {
                        completedItems.add(item);
                    }
                }
                return {
                    completedItems,
                    activatedItems: Array.isArray(outcome?.activatedItems) ? outcome.activatedItems : [],
                    usage: outcome?.usage ?? { requestCount: 0, totalInputTokens: 0 },
                    error: null,
                    errors: Array.isArray(outcome?.errors) ? outcome.errors : [],
                };
            } catch (error) {
                if (error instanceof RangeError) {
                    throw error;
                }
                if (!isSessionCurrent(activeSession)) {
                    return null;
                }
                return {
                    completedItems: new Set(),
                    activatedItems: [],
                    usage: { requestCount: 0, totalInputTokens: 0 },
                    error,
                    errors: [],
                };
            }
        }

        function markCompleted(attempt, targetEndIndex) {
            const activatedEntries = new Set();
            for (const item of attempt.activatedItems ?? []) {
                if (item?.meta) {
                    matchedSet.add(item.meta);
                    activatedEntries.add(item.meta);
                }
            }
            for (const item of attempt.completedItems ?? []) {
                if (activatedEntries.has(item.meta) || matchedSet.has(item.meta)) {
                    remainingBodyEnd.set(item, 0);
                } else {
                    const prev = remainingBodyEnd.get(item) ?? 0;
                    remainingBodyEnd.set(item, Math.min(prev, targetEndIndex));
                }
            }
        }

        function buildActiveSubGroups(apiConfig) {
            const subGroups = [];
            for (const group of groups) {
                const byEnd = new Map();
                for (const item of group.items) {
                    const endIndex = remainingBodyEnd.get(item) ?? 0;
                    if (matchedSet.has(item.meta) || endIndex <= 0) {
                        continue;
                    }
                    let bucket = byEnd.get(endIndex);
                    if (!bucket) {
                        bucket = [];
                        byEnd.set(endIndex, bucket);
                    }
                    bucket.push(item);
                }
                for (const [endIndex, items] of byEnd.entries()) {
                    const subBodyItems = group.parts.bodyItems.length > 0
                        ? group.parts.bodyItems.slice(0, endIndex)
                        : [];
                    const subFullText = subBodyItems.length > 0
                        ? [group.parts.additionalBlock, ...subBodyItems.map(b => b.text)].filter(Boolean).join('\n\n').trim()
                        : group.parts.fullText;
                    const maxInputTokens = resolveRequestBudget(apiConfig, items).budget.maxInputTokens;
                    const slices = packContextBodyItems(
                        {
                            additionalBlock: group.parts.additionalBlock,
                            bodyItems: subBodyItems,
                            fullText: subFullText,
                        },
                        { maxInputTokens },
                    ).filter(slice => slice.text);
                    if (slices.length > 0) {
                        subGroups.push({ group, endIndex, items, slices });
                    }
                }
            }
            return subGroups;
        }

        apiLoop: for (const apiConfig of apiConfigs) {
            if (!isSessionCurrent(activeSession)) {
                return [];
            }

            const hasUnfinished = allItems.some(item => !matchedSet.has(item.meta) && (remainingBodyEnd.get(item) ?? 0) > 0);
            if (!hasUnfinished) {
                break;
            }

            if (!apiConfig.isEndpointValid) {
                const err = new Error(tr('Invalid API endpoint URL.'));
                apiErrors.push({ apiConfig, error: err });
                passErrors.push(...expandErrorRecords(err, apiConfig, passPhase));
                continue;
            }
            if (!host.hasApiKey(apiConfig.endpointUrl)) {
                const err = new Error(tr('Save an API key for this endpoint first.'));
                apiErrors.push({ apiConfig, error: err });
                passErrors.push(...expandErrorRecords(err, apiConfig, passPhase));
                continue;
            }

            const subGroups = buildActiveSubGroups(apiConfig);
            if (subGroups.length === 0) {
                break;
            }

            const singleSliceSubGroups = subGroups.filter(sg => sg.slices.length === 1);
            if (singleSliceSubGroups.length > 0) {
                const attempt = await runApiEvaluation(
                    singleSliceSubGroups.map(sg => ({
                        input: sg.slices[0].text,
                        questions: sg.items,
                    })),
                    apiConfig,
                );
                if (!attempt) {
                    return [];
                }
                if (Array.isArray(attempt.errors) && attempt.errors.length > 0) {
                    for (const errRecord of attempt.errors) {
                        passErrors.push(...expandErrorRecords(errRecord, apiConfig, passPhase));
                    }
                }
                markCompleted(attempt, 0);
                if (attempt.error) {
                    apiErrors.push({ apiConfig, error: attempt.error });
                    passErrors.push(...expandErrorRecords(attempt.error, apiConfig, passPhase));
                    continue apiLoop;
                }
            }

            // Evaluate oversized slices newest-to-oldest, dropping entries activated or finished in earlier slices.
            for (const sg of subGroups) {
                if (sg.slices.length <= 1) {
                    continue;
                }
                for (let i = sg.slices.length - 1; i >= 0; i--) {
                    const slice = sg.slices[i];
                    const activeItems = sg.items.filter(
                        item => !matchedSet.has(item.meta) && (remainingBodyEnd.get(item) ?? 0) > 0,
                    );
                    if (activeItems.length === 0) {
                        break;
                    }
                    const attempt = await runApiEvaluation(
                        [{ input: slice.text, questions: activeItems }],
                        apiConfig,
                    );
                    if (!attempt) {
                        return [];
                    }
                    if (Array.isArray(attempt.errors) && attempt.errors.length > 0) {
                        for (const errRecord of attempt.errors) {
                            passErrors.push(...expandErrorRecords(errRecord, apiConfig, passPhase));
                        }
                    }
                    markCompleted(attempt, slice.startIndex);
                    if (attempt.error) {
                        apiErrors.push({ apiConfig, error: attempt.error });
                        passErrors.push(...expandErrorRecords(attempt.error, apiConfig, passPhase));
                        continue apiLoop;
                    }
                }
            }
        }

        const stillUnfinished = allItems.some(item => !matchedSet.has(item.meta) && (remainingBodyEnd.get(item) ?? 0) > 0);
        if (stillUnfinished) {
            throw buildAllApisFailedError(apiErrors);
        }

        const matched = candidates.filter(entry => matchedSet.has(entry));

        activeSession.evaluatedPassCount++;
        if (passErrors.length > 0) {
            activeSession.errors.push(...passErrors);
        }
        for (const entry of candidates) {
            activeSession.evaluatedKeys.add(getEntryKey(entry));
        }
        for (const entry of matched) {
            activeSession.matchedKeys.add(getEntryKey(entry));
        }

        const summary = `[Decision] Evaluated ${candidates.length} entries in ${totalRequestCount} request(s), `
            + `${totalInputTokens} input tokens, matched ${matched.length}`;
        if (matched.length > 0) {
            console.debug(`${summary}:\n${matched.map(entry => `  - ${formatMatchedEntryForLog(entry)}`).join('\n')}`);
        } else {
            console.debug(`${summary}.`);
        }

        return matched;
    }

    function advanceDelayLevel(activeSession, args) {
        if (!isSessionCurrent(activeSession) || activeSession.remainingDelayLevels.length === 0) {
            return false;
        }
        activeSession.currentDelayLevel = activeSession.remainingDelayLevels.shift();
        args.recursionDelay.currentLevel = activeSession.currentDelayLevel;
        args.recursionDelay.availableLevels.splice(
            0,
            args.recursionDelay.availableLevels.length,
            ...activeSession.remainingDelayLevels,
        );
        return true;
    }

    function prepareForGeneration(type) {
        try {
            reset();
            const settings = host.getSettings();
            const apiConfigs = getConfiguredApiList();
            if (!getSkippedReason(type, settings, apiConfigs)) {
                currentScan = {
                    stage: 'preparing',
                    sawPreActiveEntriesLoad: false,
                    deferredExternalActivations: [],
                };
            }
        } catch (error) {
            reset();
            host.notifyError('prepare', error);
        }
    }

    function onForceActivate(entries) {
        try {
            if (isInternalForceActivate || currentScan === null || !Array.isArray(entries) || entries.length === 0) {
                return;
            }
            const vectorState = host.getVectorsWorldInfoState?.() ?? {
                enabledWorldInfo: false,
                enabledForAll: false,
            };
            if (!vectorState.enabledWorldInfo) {
                return;
            }

            const kept = [];
            const deferred = [];
            for (const entry of entries) {
                if (entry && !entry.constant && (entry.vectorized || vectorState.enabledForAll)) {
                    deferred.push(entry);
                } else {
                    kept.push(entry);
                }
            }
            if (deferred.length === 0) {
                return;
            }

            currentScan.deferredExternalActivations.push(...deferred);
            entries.splice(0, entries.length, ...kept);

            if (host.getSettings().debug) {
                console.log('[Decision][Debug] World Info deferred external activations', {
                    count: deferred.length,
                });
            }
        } catch (error) {
            host.notifyError('force_activate', error);
        }
    }

    async function beginGeneration(coreChat, type) {
        try {
            const settings = host.getSettings();
            const apiConfigs = getConfiguredApiList();
            const wiSettings = host.getWorldInfoSettings();
            const skippedReason = getSkippedReason(type, settings, apiConfigs);

            if (settings.debug) {
                const { activationThreshold, confidenceThreshold } = resolveThresholds(settings);
                console.log('[Decision][Debug] Call: decisionWorldInfoInterceptor', {
                    explicit: {
                        type,
                        messageCount: Array.isArray(coreChat) ? coreChat.length : 0,
                    },
                    inherited: {
                        worldInfoEnabled: Boolean(settings.worldInfoEnabled),
                        apis: summarizeApiConfigsForDebug(apiConfigs),
                        activationThreshold,
                        confidenceThreshold,
                        scanDepth: settings.scanDepth,
                        maxRecursionDepth: settings.maxRecursionDepth,
                        globalWorldInfoDepth: wiSettings.world_info_depth,
                        globalWorldInfoRecursive: wiSettings.world_info_recursive,
                        globalMaxRecursionSteps: wiSettings.world_info_max_recursion_steps,
                    },
                    skippedReason,
                });
            }

            const sawPreActiveEntriesLoad = Boolean(currentScan?.sawPreActiveEntriesLoad);
            const priorDeferred = currentScan?.deferredExternalActivations ?? [];
            if (skippedReason) {
                reset();
                if (priorDeferred.length > 0) {
                    await emitInternalForceActivate(priorDeferred);
                }
                return;
            }

            const context = host.getContext();

            // Exclude hidden (is_system) messages so they are neither sent nor counted toward scan depth.
            // Generate() has already applied USER_INPUT, AI_OUTPUT, and REASONING prompt regexes to coreChat.
            const visibleMessages = Array.isArray(coreChat)
                ? coreChat
                    .filter(msg => msg && !msg.is_system)
                    .map(msg => ({
                        role: msg.is_user ? 'user' : 'assistant',
                        content: String(msg.mes ?? '').trim(),
                    }))
                : [];

            const trigger = generationTypeTriggers.includes(type) ? type : 'normal';
            const globalScanData = createSafeGlobalScanData(context, trigger);

            const vectorState = host.getVectorsWorldInfoState?.() ?? { enabledWorldInfo: false, enabledForAll: false };
            const expectPostBeginVectorsLoad = vectorState.enabledWorldInfo
                && !sawPreActiveEntriesLoad
                && priorDeferred.length === 0;

            currentScan = {
                stage: 'active',
                entriesLoaded: false,
                entriesLoadCount: 0,
                maxEntriesLoads: expectPostBeginVectorsLoad ? 2 : 1,
                singleStepEvaluated: false,
                maskedEntryCount: 0,
                ownedSortedEntries: null,
                deferredExternalActivations: priorDeferred,
                scanInjections: null,
                authorsNoteContext: null,
                visibleMessages,
                chatLength: visibleMessages.length,
                isContinue: type === 'continue',
                globalScanData,
                originalKeysMap: new Map(),
                forcedKeys: new Set(),
                activatedContextEntries: [],
                lastActivatedContextEntries: [],
                activatedContextKeys: new Set(),
                evaluatedDelayLevelContextSize: new Map(),
                initialDone: false,
                recursionRound: 0,
                currentDelayLevel: 0,
                remainingDelayLevels: [],
                fallbackSingleStep: wiSettings.world_info_max_recursion_steps === 1,
                errors: [],
                evaluatedPassCount: 0,
                currentPassPhase: null,
                evaluatedKeys: new Set(),
                matchedKeys: new Set(),
                resultNotified: false,
            };
        } catch (error) {
            const pending = currentScan?.deferredExternalActivations ?? [];
            reset();
            if (pending.length > 0) {
                await emitInternalForceActivate(pending).catch(() => {});
            }
            host.notifyError('interceptor', error);
        }
    }

    async function onEntriesLoaded(lore) {
        const activeSession = currentScan;
        if (activeSession?.stage === 'preparing') {
            activeSession.sawPreActiveEntriesLoad = true;
            return;
        }
        // Re-mask if another interceptor (e.g. Vector Storage) called getSortedEntries() before checkWorldInfo().
        if (!isSessionCurrent(activeSession)
            || activeSession.ownedSortedEntries !== null
            || activeSession.entriesLoadCount >= activeSession.maxEntriesLoads) {
            return;
        }
        activeSession.entriesLoadCount++;
        activeSession.entriesLoaded = true;
        activeSession.maskedEntryCount = 0;

        const groups = [lore?.globalLore, lore?.characterLore, lore?.chatLore, lore?.personaLore];
        let allEntries = null;
        const maskedEntries = [];

        try {
            const collectEntries = activeSession.fallbackSingleStep
                && !activeSession.singleStepEvaluated
                && activeSession.entriesLoadCount === activeSession.maxEntriesLoads;
            allEntries = collectEntries ? [] : null;

            for (const list of groups) {
                if (!Array.isArray(list)) {
                    continue;
                }
                for (const entry of list) {
                    if (!entry || typeof entry !== 'object') {
                        continue;
                    }
                    const entryKey = getEntryKey(entry);
                    // Preserve original keys across repeated WORLDINFO_ENTRIES_LOADED calls on shared entry objects.
                    if (!activeSession.originalKeysMap.has(entryKey)) {
                        activeSession.originalKeysMap.set(entryKey, {
                            key: Array.isArray(entry.key) ? [...entry.key] : [],
                            keysecondary: Array.isArray(entry.keysecondary) ? [...entry.keysecondary] : [],
                        });
                    }
                    // Clearing deterministically keeps entry.hash stable across turns for sticky/cooldown.
                    if (!entry.constant) {
                        if ((Array.isArray(entry.key) && entry.key.length > 0)
                            || (Array.isArray(entry.keysecondary) && entry.keysecondary.length > 0)) {
                            activeSession.maskedEntryCount++;
                        }
                        entry.key = [];
                        entry.keysecondary = [];
                        maskedEntries.push(entry);
                    }
                    if (allEntries) {
                        allEntries.push(entry);
                    }
                }
            }
        } catch (error) {
            restoreOriginalKeys(activeSession, maskedEntries);
            clearSession(activeSession);
            host.notifyError('entries_loaded', error);
            return;
        }

        if (!allEntries) {
            return;
        }

        try {
            const context = host.getContext();
            const timedWorldInfo = context.chatMetadata?.timedWorldInfo;
            const activeStickyHashes = buildActiveTimedHashSet(timedWorldInfo?.sticky, activeSession.chatLength);
            const activeCooldownHashes = buildActiveTimedHashSet(timedWorldInfo?.cooldown, activeSession.chatLength);
            const passesCharacterFilter = createCharacterFilterMatcher();
            const promptContext = await getSessionPromptContext(activeSession);
            if (!promptContext) {
                return;
            }
            const { scanInjections, authorsNoteContext } = promptContext;
            const trigger = activeSession.globalScanData.trigger;
            const candidates = [];
            const preActivatedEntries = [];

            for (const entry of allEntries) {
                // Short-circuit cheap filters before decorator parsing and JSON hashing.
                if (entry.disable) {
                    continue;
                }
                if (Array.isArray(entry.triggers) && entry.triggers.length > 0 && !entry.triggers.includes(trigger)) {
                    continue;
                }
                if (!passesCharacterFilter(entry)) {
                    continue;
                }
                if (entry.delay && activeSession.chatLength < entry.delay) {
                    continue;
                }

                const [decorators, content] = parseDecorators(String(entry.content ?? ''));
                const hash = host.hashEntry(JSON.stringify({ ...entry, decorators, content }));
                const hashKey = String(hash);
                const isSticky = activeStickyHashes.has(hashKey);
                const isCooldown = activeCooldownHashes.has(hashKey);

                if (isCooldown && !isSticky) {
                    continue;
                }
                if (getDelayLevel(entry) > 0 && !isSticky) {
                    continue;
                }
                if (decorators.includes('@@dont_activate')) {
                    continue;
                }

                const decoratedEntry = { ...entry, decorators, content, hash };
                if (entry.constant || decorators.includes('@@activate') || isSticky) {
                    preActivatedEntries.push(decoratedEntry);
                    continue;
                }

                candidates.push(decoratedEntry);
            }

            recordActivatedContextEntries(activeSession, preActivatedEntries, { alreadySubstituted: false });

            const matched = await evaluateCandidates(activeSession, candidates, {
                scanInjections,
                activatedContextEntries: activeSession.activatedContextEntries,
                authorsNoteContext,
                phase: 'single_step',
                meta: { preActivatedCount: preActivatedEntries.length },
            });
            if (!isSessionCurrent(activeSession)) {
                return;
            }
            activeSession.singleStepEvaluated = true;
            activeSession.initialDone = true;

            if (matched.length > 0) {
                await applyMatchedEntries(activeSession, matched);
                if (!isSessionCurrent(activeSession)) {
                    return;
                }
            }
            notifySessionComplete(activeSession);
        } catch (error) {
            await recoverNativeFallback(activeSession, {
                phase: 'single_step',
                entries: allEntries,
                sortedEntries: null,
                notifyPhase: 'single_step',
                error,
            });
        }
    }

    async function onScanDone(args) {
        const activeSession = currentScan;
        let currentPhase = 'scan';
        try {
            if (!isSessionCurrent(activeSession) || !activeSession.entriesLoaded) {
                return;
            }
            if (!Array.isArray(args?.sortedEntries) || args.sortedEntries.length === 0) {
                return;
            }
            if (activeSession.ownedSortedEntries !== null) {
                if (args.sortedEntries !== activeSession.ownedSortedEntries) {
                    return;
                }
            } else {
                // Reject unmasked concurrent dryRun scans before claiming this checkWorldInfo() run.
                if (activeSession.maskedEntryCount > 0) {
                    const hasUnmaskedKeys = args.sortedEntries.some(
                        entry => entry && !entry.constant && (
                            (Array.isArray(entry.key) && entry.key.length > 0)
                            || (Array.isArray(entry.keysecondary) && entry.keysecondary.length > 0)
                        ),
                    );
                    if (hasUnmaskedKeys) {
                        return;
                    }
                }
                activeSession.ownedSortedEntries = args.sortedEntries;
            }

            const enteredFromInitial = !activeSession.initialDone;
            currentPhase = enteredFromInitial ? 'initial' : 'recursion';
            const wiSettings = host.getWorldInfoSettings();
            const settings = host.getSettings();
            const passesCharacterFilter = createCharacterFilterMatcher();

            if (enteredFromInitial) {
                // Include permanent/sticky/@@activate entries (without preventRecursion) in initial decision context.
                const loop1Activated = Array.from(args.activated?.entries?.values?.() ?? []);
                activeSession.lastActivatedContextEntries = recordActivatedContextEntries(activeSession, loop1Activated);

                // Track delayUntilRecursion levels locally because ST may shift levels on empty loops.
                const initialDelay = getInitialRecursionDelayState(args.sortedEntries);
                activeSession.currentDelayLevel = initialDelay.currentLevel;
                activeSession.remainingDelayLevels = [...initialDelay.availableLevels];
                args.recursionDelay.availableLevels.splice(
                    0,
                    args.recursionDelay.availableLevels.length,
                    ...activeSession.remainingDelayLevels,
                );
                args.recursionDelay.currentLevel = activeSession.currentDelayLevel;

                activeSession.initialDone = true;

                if (args.budget?.overflowed) {
                    args.state.next = scanStateEnum.NONE;
                    finishSession(activeSession);
                    return;
                }

                const promptContext = await getSessionPromptContext(activeSession);
                if (!promptContext) {
                    return;
                }
                const { scanInjections, authorsNoteContext } = promptContext;
                const candidates = args.sortedEntries.filter(entry => isCandidate(entry, {
                    isRecursion: false,
                    currentDelayLevel: 0,
                    worldInfoRecursive: wiSettings.world_info_recursive,
                    activatedEntries: args.activated?.entries ?? null,
                    forcedKeys: activeSession.forcedKeys,
                    timedEffects: args.timedEffects ?? null,
                    globalScanData: activeSession.globalScanData,
                    passesCharacterFilter,
                }));

                const matched = await evaluateCandidates(activeSession, candidates, {
                    scanInjections,
                    activatedContextEntries: activeSession.activatedContextEntries,
                    authorsNoteContext,
                    phase: 'initial',
                    meta: { loopCount: args.state?.loopCount ?? 1, delayLevel: 0 },
                });
                if (!isSessionCurrent(activeSession)) {
                    return;
                }
                if (matched.length > 0) {
                    if (!await applyMatchedEntries(activeSession, matched)) {
                        return;
                    }
                    args.state.next = scanStateEnum.INITIAL;
                    return;
                }
                // No initial matches; fall through so constant/sticky entries can still trigger recursion.
            }

            // Recursion passes
            currentPhase = 'recursion';
            args.recursionDelay.availableLevels.splice(
                0,
                args.recursionDelay.availableLevels.length,
                ...activeSession.remainingDelayLevels,
            );
            args.recursionDelay.currentLevel = activeSession.currentDelayLevel;

            // Loop #1 entries already participated in the initial decision pass, so only new activations trigger recursion.
            // Exclude entries skipped by token budget overflow (present in args.new.successful but absent from args.activated.entries).
            let hasNewRecursionContent = false;
            if (!enteredFromInitial) {
                const activatedMap = args.activated?.entries;
                const newlyActivated = Array.isArray(args.new?.successful)
                    ? args.new.successful.filter(entry => !activatedMap || activatedMap.has(getEntryKey(entry)))
                    : [];
                const newlyRecorded = recordActivatedContextEntries(activeSession, newlyActivated);
                activeSession.lastActivatedContextEntries = newlyRecorded;
                hasNewRecursionContent = newlyRecorded.length > 0;
            }

            if (args.budget?.overflowed) {
                args.state.next = scanStateEnum.NONE;
                finishSession(activeSession);
                return;
            }

            // Recursion ends immediately when there are no newly activated entries, even if additionalLines exist.
            if (activeSession.lastActivatedContextEntries.length === 0) {
                args.state.next = scanStateEnum.NONE;
                finishSession(activeSession);
                return;
            }

            // Stop before calling API if ST's global max recursion steps will break the next loop anyway.
            if (wiSettings.world_info_max_recursion_steps > 0 && args.state.loopCount >= wiSettings.world_info_max_recursion_steps) {
                args.state.next = scanStateEnum.NONE;
                finishSession(activeSession);
                return;
            }

            let maxRounds;
            if (!wiSettings.world_info_recursive) {
                // Normal recursion is disabled by ST global switch; only delayed-recursion levels may run.
                maxRounds = UNLIMITED_RECURSION_SAFETY_CAP;
            } else if (settings.maxRecursionDepth === 0) {
                // 0 = no limit (bounded by safety cap).
                maxRounds = UNLIMITED_RECURSION_SAFETY_CAP;
            } else if (settings.maxRecursionDepth !== null && settings.maxRecursionDepth !== undefined) {
                maxRounds = settings.maxRecursionDepth;
            } else if (wiSettings.world_info_max_recursion_steps > 0) {
                maxRounds = Math.max(0, wiSettings.world_info_max_recursion_steps - 2);
            } else {
                maxRounds = UNLIMITED_RECURSION_SAFETY_CAP;
            }

            if (activeSession.recursionRound >= maxRounds) {
                args.state.next = scanStateEnum.NONE;
                finishSession(activeSession);
                return;
            }

            const promptContext = await getSessionPromptContext(activeSession);
            if (!promptContext) {
                return;
            }
            const { scanInjections, authorsNoteContext } = promptContext;
            let canUseCurrentContent = hasNewRecursionContent && wiSettings.world_info_recursive;

            while (activeSession.recursionRound < maxRounds) {
                const currentContextSize = activeSession.activatedContextEntries.length;
                const currentDelayLevel = args.recursionDelay.currentLevel;
                const lastEvaluatedSize = activeSession.evaluatedDelayLevelContextSize.get(currentDelayLevel);
                const canEvaluateDelayedLevel = currentDelayLevel > 0
                    && (lastEvaluatedSize === undefined || currentContextSize > lastEvaluatedSize);

                if (!canUseCurrentContent && !canEvaluateDelayedLevel) {
                    if (advanceDelayLevel(activeSession, args)) {
                        canUseCurrentContent = false;
                        continue;
                    }
                    args.state.next = scanStateEnum.NONE;
                    finishSession(activeSession);
                    return;
                }

                const onlyCurrentDelayLevel = !canUseCurrentContent && lastEvaluatedSize === undefined;
                const candidates = args.sortedEntries.filter(entry => isCandidate(entry, {
                    isRecursion: true,
                    currentDelayLevel,
                    onlyCurrentDelayLevel,
                    worldInfoRecursive: wiSettings.world_info_recursive,
                    activatedEntries: args.activated?.entries ?? null,
                    forcedKeys: activeSession.forcedKeys,
                    timedEffects: args.timedEffects ?? null,
                    globalScanData: activeSession.globalScanData,
                    passesCharacterFilter,
                }));

                if (candidates.length === 0) {
                    if (advanceDelayLevel(activeSession, args)) {
                        canUseCurrentContent = false;
                        continue;
                    }
                    args.state.next = scanStateEnum.NONE;
                    finishSession(activeSession);
                    return;
                }

                const matched = await evaluateCandidates(activeSession, candidates, {
                    scanInjections,
                    activatedContextEntries: activeSession.lastActivatedContextEntries,
                    authorsNoteContext,
                    phase: 'recursion',
                    recursionMode: true,
                    meta: {
                        loopCount: args.state?.loopCount,
                        recursionRound: activeSession.recursionRound + 1,
                        maxRounds,
                        delayLevel: currentDelayLevel,
                    },
                });
                if (!isSessionCurrent(activeSession)) {
                    return;
                }
                activeSession.recursionRound++;
                if (currentDelayLevel > 0) {
                    activeSession.evaluatedDelayLevelContextSize.set(currentDelayLevel, currentContextSize);
                }

                if (matched.length > 0) {
                    if (!await applyMatchedEntries(activeSession, matched)) {
                        return;
                    }
                    args.state.next = scanStateEnum.RECURSION;
                    return;
                }

                if (advanceDelayLevel(activeSession, args)) {
                    canUseCurrentContent = false;
                    continue;
                }

                args.state.next = scanStateEnum.NONE;
                finishSession(activeSession);
                return;
            }

            args.state.next = scanStateEnum.NONE;
            finishSession(activeSession);
        } catch (error) {
            if (isSessionCurrent(activeSession)) {
                await recoverNativeFallback(activeSession, {
                    phase: currentPhase,
                    entries: args?.sortedEntries,
                    activatedEntries: args?.activated?.entries ?? null,
                    budgetOverflowed: Boolean(args?.budget?.overflowed),
                    stateObj: args?.state ?? null,
                    notifyPhase: 'scan',
                    error,
                });
            } else {
                host.notifyError('scan', error);
            }
        }
    }

    function reset() {
        currentScan = null;
    }

    return {
        prepareForGeneration,
        beginGeneration,
        onEntriesLoaded,
        onForceActivate,
        onScanDone,
        reset,
    };
}

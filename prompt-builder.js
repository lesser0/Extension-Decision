/**
 * Builds position-aware decision context inputs matching SillyTavern's prompt layout.
 * Kept free of browser/SillyTavern imports for standalone testing.
 */

import { estimateTokens as defaultEstimateTokens, truncateTextToTokenBudget } from './decision-api.js';

export const EXTENSION_PROMPT_ROLES = Object.freeze({
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
});

export const EXTENSION_PROMPT_TYPES = Object.freeze({
    NONE: -1,
    IN_PROMPT: 0,
    IN_CHAT: 1,
    BEFORE_PROMPT: 2,
});

export const WORLD_INFO_POSITION = Object.freeze({
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
    outlet: 7,
});

export const DEFAULT_DEPTH = 4;
export const DEFAULT_MAX_SCAN_DEPTH = 1000;
const ENTRY_SEPARATOR = '\n\n';

export const MATCH_SOURCE_FIELDS = [
    { flag: 'matchCharacterDescription', dataKey: 'characterDescription' },
    { flag: 'matchCharacterPersonality', dataKey: 'characterPersonality' },
    { flag: 'matchScenario', dataKey: 'scenario' },
    { flag: 'matchPersonaDescription', dataKey: 'personaDescription' },
    { flag: 'matchCharacterDepthPrompt', dataKey: 'characterDepthPrompt' },
];

const ROLE_ORDER = [
    EXTENSION_PROMPT_ROLES.SYSTEM,
    EXTENSION_PROMPT_ROLES.USER,
    EXTENSION_PROMPT_ROLES.ASSISTANT,
];

const ROLE_NAMES = {
    [EXTENSION_PROMPT_ROLES.SYSTEM]: 'system',
    [EXTENSION_PROMPT_ROLES.USER]: 'user',
    [EXTENSION_PROMPT_ROLES.ASSISTANT]: 'assistant',
};

/**
 * Resolves the effective scan depth for an entry.
 * When `extensionScanDepth` is set, it globally overrides both global and per-entry scan depth.
 * @param {object} entry World Info entry
 * @param {object} options Depth settings
 * @param {number} options.globalScanDepth SillyTavern global `world_info_depth`
 * @param {number|null|undefined} options.extensionScanDepth Optional override from extension settings
 * @param {number} [options.maxScanDepth=DEFAULT_MAX_SCAN_DEPTH] Upper bound for scan depth
 * @returns {number} Clamped non-negative scan depth
 */
export function resolveEffectiveScanDepth(entry, { globalScanDepth, extensionScanDepth, maxScanDepth = DEFAULT_MAX_SCAN_DEPTH }) {
    const raw = (extensionScanDepth !== null && extensionScanDepth !== undefined)
        ? extensionScanDepth
        : (entry?.scanDepth ?? globalScanDepth ?? 0);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return 0;
    }
    return Math.min(maxScanDepth, Math.floor(parsed));
}

/**
 * Adds a text snippet into the nested depth -> role -> texts map.
 * @param {Map<number, Map<number, string[]>>} depthBuckets Target bucket map
 * @param {number} depth Insertion depth from chat bottom
 * @param {number} role Extension prompt role enum
 * @param {string} text Content to inject
 */
function addToDepthBucket(depthBuckets, depth, role, text) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
        return;
    }
    const safeDepth = Math.max(0, Number(depth) || 0);
    const safeRole = ROLE_ORDER.includes(role) ? role : EXTENSION_PROMPT_ROLES.SYSTEM;

    let roleMap = depthBuckets.get(safeDepth);
    if (!roleMap) {
        roleMap = new Map();
        depthBuckets.set(safeDepth, roleMap);
    }

    let list = roleMap.get(safeRole);
    if (!list) {
        list = [];
        roleMap.set(safeRole, list);
    }

    list.push(cleanText);
}

/**
 * Places a text snippet into the bucket matching an `extension_prompt_types` position.
 * @param {number} position Extension prompt position enum
 * @param {number} depth Depth when position is IN_CHAT
 * @param {number} role Role when position is IN_CHAT
 * @param {string} text Content to place
 * @param {{ beforeLines: string[], afterLines: string[], depthBuckets: Map<number, Map<number, string[]>> }} targets Output buckets
 */
function placeAtExtensionPosition(position, depth, role, text, { beforeLines, afterLines, depthBuckets }) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) {
        return;
    }
    switch (position) {
        case EXTENSION_PROMPT_TYPES.BEFORE_PROMPT:
            beforeLines.push(cleanText);
            break;
        case EXTENSION_PROMPT_TYPES.IN_CHAT:
            addToDepthBucket(depthBuckets, depth, role, cleanText);
            break;
        case EXTENSION_PROMPT_TYPES.IN_PROMPT:
        case EXTENSION_PROMPT_TYPES.NONE:
        default:
            afterLines.push(cleanText);
            break;
    }
}

/**
 * Builds position-aware context ingredients (`additionalBlock`, ordered atomic `bodyItems`,
 * and combined `fullText`) without slicing to a token budget yet.
 * Callers can pass the result to `packContextBodyItems` for each API's budget.
 * @param {object} params Input builder parameters
 * @param {Array<{ role: 'user'|'assistant', content: string }>} params.visibleMessages Non-hidden chat messages ordered oldest to newest
 * @param {number} params.effectiveScanDepth Number of most recent visible messages to include
 * @param {object} params.entry Representative entry for the bucket's `match*` flags
 * @param {object} params.globalScanData Character/persona card scan data
 * @param {Array<{ key: string, text: string, position: number, depth: number, role: number }>} [params.scanInjections=[]] Scannable extension prompts sorted by key
 * @param {Array<{ entry: object, content: string }>} [params.activatedContextEntries=[]] Activated WI entries with prompt regex applied
 * @param {{ active: boolean, moduleName: string, position: number, depth: number, role: number }|null} [params.authorsNoteContext=null] Author's Note placement info
 * @param {boolean} [params.isContinue=false] Whether this generation is a continue request
 * @returns {{ additionalBlock: string, bodyItems: Array<{ text: string, subTexts: string[]|null }>, fullText: string }}
 */
export function buildContextParts({
    visibleMessages,
    effectiveScanDepth,
    entry,
    globalScanData,
    scanInjections = [],
    activatedContextEntries = [],
    authorsNoteContext = null,
    isContinue = false,
}) {
    const beforeLines = [];
    const afterLines = [];
    const emTopLines = [];
    const emBottomLines = [];
    const anTopTexts = [];
    const anBottomTexts = [];
    const wiBeforeLines = [];
    const wiAfterLines = [];
    /** @type {Map<number, Map<number, string[]>>} */
    const depthBuckets = new Map();

    // Sort ascending by order to match world-info.js (descending sort + unshift).
    // Default missing order to SillyTavern's DEFAULT_ORDER (100), preserving an explicit 0.
    const getOrder = (item) => {
        const parsed = Number(item.entry.order);
        return Number.isFinite(parsed) ? parsed : 100;
    };
    const sortedActivated = [...activatedContextEntries]
        .filter(item => item?.entry && item.content)
        .sort((a, b) => getOrder(a) - getOrder(b));

    for (const { entry: wiEntry, content } of sortedActivated) {
        // Outlet entries are left to SillyTavern's post-scan assembly and do not feed into scan/recursion context.
        if (wiEntry.position === WORLD_INFO_POSITION.outlet) {
            continue;
        }
        const cleanContent = String(content).trim();
        if (!cleanContent) {
            continue;
        }
        switch (wiEntry.position) {
            case WORLD_INFO_POSITION.before:
                wiBeforeLines.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.after:
                wiAfterLines.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.ANTop:
                anTopTexts.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.ANBottom:
                anBottomTexts.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.EMTop:
                emTopLines.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.EMBottom:
                emBottomLines.push(cleanContent);
                break;
            case WORLD_INFO_POSITION.atDepth:
                addToDepthBucket(
                    depthBuckets,
                    wiEntry.depth ?? DEFAULT_DEPTH,
                    wiEntry.role ?? EXTENSION_PROMPT_ROLES.SYSTEM,
                    cleanContent,
                );
                break;
            default:
                break;
        }
    }

    const anModuleName = authorsNoteContext?.moduleName || '';
    const anIsActive = Boolean(authorsNoteContext?.active);
    let anCombinedHandled = false;
    const preContextTargets = { beforeLines, afterLines, depthBuckets };

    for (const injection of scanInjections) {
        if (!injection?.text) {
            continue;
        }
        const cleanText = String(injection.text).trim();
        if (!cleanText) {
            continue;
        }
        // Wrap scannable Author's Note with activated ANTop/ANBottom WI entries at its real position,
        // keeping each part separate so oversized @d or prompt blocks split cleanly into complete entries.
        if (anIsActive && anModuleName && injection.key === anModuleName) {
            for (const part of [...anTopTexts, cleanText, ...anBottomTexts]) {
                placeAtExtensionPosition(authorsNoteContext.position, authorsNoteContext.depth, authorsNoteContext.role, part, preContextTargets);
            }
            anCombinedHandled = true;
            continue;
        }
        placeAtExtensionPosition(injection.position, injection.depth, injection.role, cleanText, preContextTargets);
    }

    // If AN is active without allowWIScan, still insert activated ANTop/ANBottom entries at AN's position.
    if (anIsActive && !anCombinedHandled && (anTopTexts.length > 0 || anBottomTexts.length > 0)) {
        for (const part of [...anTopTexts, ...anBottomTexts]) {
            placeAtExtensionPosition(authorsNoteContext.position, authorsNoteContext.depth, authorsNoteContext.role, part, preContextTargets);
        }
    }

    const hasDepthPromptInInjections = scanInjections.some(
        inj => inj && (inj.key === 'DEPTH_PROMPT' || inj.key.startsWith('DEPTH_PROMPT_')),
    );

    const additionalLines = [];
    if (globalScanData && typeof globalScanData === 'object') {
        for (const { flag, dataKey } of MATCH_SOURCE_FIELDS) {
            // Avoid duplicating Character Note when it is already injected at its real chat depth.
            if (flag === 'matchCharacterDepthPrompt' && hasDepthPromptInInjections) {
                continue;
            }
            if (entry?.[flag] && globalScanData[dataKey]) {
                const value = String(globalScanData[dataKey]).trim();
                if (value) {
                    additionalLines.push(value);
                }
            }
        }
    }

    const postContextLines = [
        ...beforeLines,
        ...wiBeforeLines,
        ...wiAfterLines,
        ...afterLines,
        ...emTopLines,
        ...emBottomLines,
    ].filter(Boolean);

    const messages = effectiveScanDepth > 0 && Array.isArray(visibleMessages)
        ? visibleMessages.slice(-effectiveScanDepth).map(msg => ({
            role: msg.role,
            parts: [String(msg.content).trim()].filter(Boolean),
        }))
        : [];

    if (depthBuckets.size > 0) {
        // Replicate script.js doChatInject() insertion order and depth accounting.
        messages.reverse();
        const sortedDepths = [...depthBuckets.keys()].sort((a, b) => a - b);
        let totalInserted = 0;

        for (const d of sortedDepths) {
            const roleMap = depthBuckets.get(d);
            const roleMessages = [];
            for (const role of ROLE_ORDER) {
                const texts = roleMap.get(role);
                if (texts && texts.length > 0) {
                    const parts = texts.map(t => String(t).trim()).filter(Boolean);
                    if (parts.length > 0) {
                        roleMessages.push({
                            role: ROLE_NAMES[role] ?? 'system',
                            parts,
                        });
                    }
                }
            }
            if (roleMessages.length > 0) {
                const effectiveDepth = (isContinue && d === 0) ? 1 : d;
                const injectIdx = Math.min(effectiveDepth + totalInserted, messages.length);
                messages.splice(injectIdx, 0, ...roleMessages);
                totalInserted += roleMessages.length;
            }
        }

        messages.reverse();
    }

    const additionalBlock = additionalLines.join(ENTRY_SEPARATOR).trim();
    /** @type {Array<{ text: string, subTexts: string[]|null }>} */
    const bodyItems = [];
    for (const line of postContextLines) {
        bodyItems.push({ text: line, subTexts: null });
    }
    for (const msg of messages) {
        if (msg.parts.length === 0) {
            continue;
        }
        bodyItems.push({
            text: `${msg.role}: ${msg.parts.join(ENTRY_SEPARATOR)}`,
            subTexts: msg.parts.length > 1 ? msg.parts.map(part => `${msg.role}: ${part}`) : null,
        });
    }

    const fullText = [additionalBlock, ...bodyItems.map(item => item.text)].filter(Boolean).join(ENTRY_SEPARATOR).trim();
    return { additionalBlock, bodyItems, fullText };
}

/**
 * Greedily packs ordered `bodyItems` (keeping `additionalBlock` in every slice) within
 * `maxInputTokens`, returning slice texts along with their `[startIndex, endIndex)` coverage
 * in `bodyItems` so callers can repack remaining older items for another API's budget.
 * @param {{ additionalBlock: string, bodyItems: Array<{ text: string, subTexts: string[]|null }>, fullText: string }} parts Context parts from `buildContextParts`
 * @param {object} [options={}] Packing options
 * @param {number|null} [options.maxInputTokens=null] Optional token budget per input slice
 * @param {(s: string) => number} [options.estimateTokens=defaultEstimateTokens] Token estimator
 * @returns {Array<{ text: string, startIndex: number, endIndex: number }>}
 */
export function packContextBodyItems(
    { additionalBlock = '', bodyItems = [], fullText = '' },
    { maxInputTokens = null, estimateTokens = defaultEstimateTokens } = {},
) {
    if (!fullText) {
        return [];
    }

    const tokenEstimator = typeof estimateTokens === 'function' ? estimateTokens : defaultEstimateTokens;
    const totalEndIndex = bodyItems.length > 0 ? bodyItems.length : 1;
    if (!maxInputTokens || maxInputTokens <= 0 || tokenEstimator(fullText) <= maxInputTokens) {
        return [{ text: fullText, startIndex: 0, endIndex: totalEndIndex }];
    }

    if (bodyItems.length === 0) {
        return [{
            text: truncateTextToTokenBudget(additionalBlock, maxInputTokens, { estimate: tokenEstimator }),
            startIndex: 0,
            endIndex: 1,
        }];
    }

    // Preserve additionalLines in every chunk; only cap it if it would starve body items completely.
    const minBodyRoom = Math.min(64, Math.max(16, Math.floor(maxInputTokens * 0.25)));
    let effectiveAdditional = additionalBlock;
    if (effectiveAdditional && tokenEstimator(effectiveAdditional) > maxInputTokens - minBodyRoom) {
        effectiveAdditional = truncateTextToTokenBudget(
            effectiveAdditional,
            Math.max(16, maxInputTokens - minBodyRoom),
            { estimate: tokenEstimator },
        );
    }

    const isSubAdditive = tokenEstimator === defaultEstimateTokens;
    const baseTokens = effectiveAdditional ? tokenEstimator(effectiveAdditional) : 0;
    const separatorTokens = tokenEstimator(ENTRY_SEPARATOR);
    const joinChunk = (parts) => (effectiveAdditional ? [effectiveAdditional, ...parts] : parts).join(ENTRY_SEPARATOR).trim();
    const fitsChunk = (parts) => tokenEstimator(joinChunk(parts)) <= maxInputTokens;

    /** @type {Array<{ text: string, startIndex: number, endIndex: number }>} */
    const chunks = [];
    /** @type {string[]} */
    let currentParts = [];
    let currentTokens = baseTokens;
    /** @type {number|null} */
    let currentStartIndex = null;
    let currentEndIndex = 0;

    const flushCurrent = () => {
        if (currentParts.length > 0) {
            chunks.push({
                text: joinChunk(currentParts),
                startIndex: currentStartIndex ?? 0,
                endIndex: currentEndIndex,
            });
            currentParts = [];
            currentTokens = baseTokens;
            currentStartIndex = null;
            currentEndIndex = 0;
        }
    };

    const pushAtomicText = (text, startIndex, endIndex) => {
        if (!text) {
            return;
        }
        const itemTokens = tokenEstimator(text);
        if (currentParts.length > 0) {
            const candidateUpper = currentTokens + separatorTokens + itemTokens;
            if ((isSubAdditive && candidateUpper <= maxInputTokens) || fitsChunk([...currentParts, text])) {
                currentParts.push(text);
                currentTokens = candidateUpper;
                currentEndIndex = Math.max(currentEndIndex, endIndex);
                return;
            }
            flushCurrent();
        }

        const singleUpper = baseTokens + (effectiveAdditional ? separatorTokens : 0) + itemTokens;
        if ((isSubAdditive && singleUpper <= maxInputTokens) || fitsChunk([text])) {
            currentParts.push(text);
            currentTokens = singleUpper;
            currentStartIndex = startIndex;
            currentEndIndex = endIndex;
            return;
        }

        // Single atomic item exceeds the entire body budget: truncate only this item in its own chunk.
        let singleBodyBudget = Math.max(16, maxInputTokens - baseTokens - (effectiveAdditional ? separatorTokens : 0));
        let safeText = truncateTextToTokenBudget(text, singleBodyBudget, { estimate: tokenEstimator });
        while (safeText && !fitsChunk([safeText]) && singleBodyBudget > 1) {
            const nextBudget = Math.floor(singleBodyBudget * 0.85);
            singleBodyBudget = nextBudget < singleBodyBudget ? nextBudget : singleBodyBudget - 1;
            safeText = truncateTextToTokenBudget(text, singleBodyBudget, { estimate: tokenEstimator });
        }
        if (safeText) {
            chunks.push({
                text: joinChunk([safeText]),
                startIndex,
                endIndex,
            });
        }
    };

    for (let idx = 0; idx < bodyItems.length; idx++) {
        const item = bodyItems[idx];
        if (item.subTexts && !fitsChunk([item.text])) {
            // Unpack merged same-depth/same-role @d entries so each complete entry stays intact and ordered.
            // Subsequent sub-texts starting a new slice use idx + 1 so failover keeps item[idx] covered for earlier sub-texts.
            for (let subIdx = 0; subIdx < item.subTexts.length; subIdx++) {
                const subStartIndex = subIdx === 0 ? idx : idx + 1;
                pushAtomicText(item.subTexts[subIdx], subStartIndex, idx + 1);
            }
        } else {
            pushAtomicText(item.text, idx, idx + 1);
        }
    }

    flushCurrent();
    return chunks.length > 0
        ? chunks
        : [{
            text: truncateTextToTokenBudget(fullText, maxInputTokens, { estimate: tokenEstimator }),
            startIndex: 0,
            endIndex: totalEndIndex,
        }];
}

/**
 * Builds one or more ordered `input` strings for the Decisions API covering the full context
 * without dropping messages or World Info entries. When the combined text exceeds `maxInputTokens`,
 * `additionalLines` are included in every slice while `postContextLines` and chat messages
 * (including `@d` injections) are packed greedily as complete entries in original order.
 * @param {object} params Input builder parameters
 * @param {Array<{ role: 'user'|'assistant', content: string }>} params.visibleMessages Non-hidden chat messages ordered oldest to newest
 * @param {number} params.effectiveScanDepth Number of most recent visible messages to include
 * @param {object} params.entry Representative entry for the bucket's `match*` flags
 * @param {object} params.globalScanData Character/persona card scan data
 * @param {Array<{ key: string, text: string, position: number, depth: number, role: number }>} [params.scanInjections=[]] Scannable extension prompts sorted by key
 * @param {Array<{ entry: object, content: string }>} [params.activatedContextEntries=[]] Activated WI entries with prompt regex applied
 * @param {{ active: boolean, moduleName: string, position: number, depth: number, role: number }|null} [params.authorsNoteContext=null] Author's Note placement info
 * @param {boolean} [params.isContinue=false] Whether this generation is a continue request
 * @param {number|null} [params.maxInputTokens=null] Optional token budget per input slice
 * @param {(s: string) => number} [params.estimateTokens=defaultEstimateTokens] Token estimator
 * @returns {string[]}
 */
export function buildContextInputs(params) {
    return packContextBodyItems(buildContextParts(params), {
        maxInputTokens: params.maxInputTokens,
        estimateTokens: params.estimateTokens,
    }).map(slice => slice.text);
}

/**
 * Formats the single unsplit `input` text evaluated by the Decisions API for a context bucket.
 * Places scannable extension prompts and activated World Info entries at their real
 * SillyTavern prompt positions without adding extra section headers or field prefixes.
 * @param {object} params Input builder parameters
 * @returns {string}
 */
export function buildContextInput(params) {
    return buildContextInputs({ ...params, maxInputTokens: null })[0] ?? '';
}

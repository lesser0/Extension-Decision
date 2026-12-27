import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createWorldInfoScanner } from '../world-info-scan.js';

const SCAN_STATE = { NONE: 0, INITIAL: 1, RECURSION: 2 };

function createFakeHost(overrides = {}) {
    const calls = {
        evaluateDecisions: [],
        forceActivate: [],
        notifyError: [],
        notifyComplete: [],
        hashEntry: [],
        getCharacterFilterContext: 0,
        substituteCalls: [],
    };

    const settings = {
        worldInfoEnabled: true,
        activationThreshold: 0.5,
        confidenceThreshold: null,
        scanDepth: null,
        maxRecursionDepth: null,
        ...(overrides.settings ?? {}),
    };

    const wiSettings = {
        world_info_depth: 4,
        world_info_recursive: true,
        world_info_max_recursion_steps: 0,
        ...(overrides.wiSettings ?? {}),
    };

    const context = {
        characters: [{ name: 'Alice', avatar: 'alice.png', description: 'Alice desc', personality: 'Brave', scenario: 'Castle', data: { extensions: { depth_prompt: { prompt: 'Depth note' } } } }],
        characterId: 0,
        groups: [],
        groupId: null,
        chatMetadata: {},
        powerUserSettings: { persona_description: 'Traveler', collapse_newlines: false },
        name1: 'Bob',
        name2: 'Alice',
        substituteParams: (text, opts) => {
            calls.substituteCalls.push({ text, opts });
            return String(text ?? '')
                .replace(/\{\{user\}\}/gi, opts?.name1Override ?? context.name1 ?? '')
                .replace(/\{\{char\}\}/gi, opts?.name2Override ?? context.name2 ?? '');
        },
        ...(overrides.context ?? {}),
    };

    const host = {
        getSettings: () => settings,
        getWorldInfoSettings: () => wiSettings,
        getApiConfig: () => ({
            apiFormat: 'gemini',
            endpointUrl: 'https://example.test/v1/decisions',
            host: 'example.test',
            isEndpointEmpty: false,
            isEndpointValid: true,
            model: 'gemini-decision-2',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
            ...(overrides.apiConfig ?? {}),
        }),
        hasApiKey: overrides.hasApiKey ?? (() => true),
        getContext: () => context,
        collectScanInjections: overrides.collectScanInjections ?? (async () => []),
        getAuthorsNoteContext: overrides.getAuthorsNoteContext ?? (() => ({ active: false, moduleName: '2_floating_prompt', position: 1, depth: 4, role: 0 })),
        getVectorsWorldInfoState: overrides.getVectorsWorldInfoState ?? (() => ({ enabledWorldInfo: false, enabledForAll: false })),
        getCharacterFilterContext: () => {
            calls.getCharacterFilterContext++;
            return overrides.filterContext ?? { character: 'alice.png', tags: ['hero'], persona: 'bob.png' };
        },
        evaluateCharacterFilter: overrides.evaluateCharacterFilter ?? (filter => ({ pass: filter.includes('hero') })),
        applyWorldInfoRegex: overrides.applyWorldInfoRegex ?? (text => text),
        hashEntry: (str) => {
            calls.hashEntry.push(str);
            let h = 0;
            for (let i = 0; i < str.length; i++) {
                h = ((h << 5) - h + str.charCodeAt(i)) | 0;
            }
            return h;
        },
        evaluateDecisions: async (batches, options) => {
            calls.evaluateDecisions.push({ batches, options });
            if (overrides.evaluateDecisions) {
                return overrides.evaluateDecisions(batches, options);
            }
            return {
                results: {},
                items: [],
                activatedItems: [],
                activatedIds: [],
                usage: { requestCount: batches.length, totalInputTokens: 10 },
            };
        },
        forceActivate: async (entries) => {
            calls.forceActivate.push(entries);
        },
        notifyError: (phase, error, extra) => {
            calls.notifyError.push({ phase, error, ...(extra ? { extra } : {}) });
        },
        notifyComplete: (outcome) => {
            calls.notifyComplete.push(outcome);
        },
    };

    return { host, calls, settings, wiSettings, context };
}

function makeEntry(overrides = {}) {
    return {
        world: 'lore',
        uid: 1,
        comment: '',
        content: 'Entry content',
        key: ['kw'],
        keysecondary: [],
        constant: false,
        disable: false,
        preventRecursion: false,
        excludeRecursion: false,
        delayUntilRecursion: 0,
        position: 0,
        decorators: [],
        ...overrides,
    };
}

function makeScanArgs(sortedEntries, {
    activated = [],
    newSuccessful = [],
    loopCount = 1,
    overflowed = false,
    timedEffects = null,
    currentLevel = 0,
    availableLevels = [],
} = {}) {
    const activatedMap = new Map(activated.map(e => [`${e.world}.${e.uid}`, e]));
    return {
        state: { current: SCAN_STATE.INITIAL, next: SCAN_STATE.NONE, loopCount },
        new: { all: newSuccessful, successful: newSuccessful },
        activated: { entries: activatedMap, text: '' },
        sortedEntries,
        recursionDelay: { availableLevels: [...availableLevels], currentLevel },
        budget: { current: 1000, overflowed },
        timedEffects,
    };
}

describe('world-info-scan normal scan, recursion, and bounds', () => {
    it('backs up and masks non-constant keys while preserving constant keys and excluding preventRecursion from context', async () => {
        const constantShown = makeEntry({ uid: 1, constant: true, key: ['keep'], content: 'Permanent rule' });
        const constantHidden = makeEntry({ uid: 2, constant: true, preventRecursion: true, content: 'Secret rule' });
        const candidate = makeEntry({ uid: 3, key: ['dragon'], keysecondary: ['fire'], selective: true, content: 'Dragon lore' });

        const { host, calls } = createFakeHost({
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                assert.equal(items.length, 1);
                assert.equal(items[0].meta, candidate);
                assert.match(items[0].instructions, /Trigger hints: dragon/);
                assert.match(items[0].instructions, /fire/);
                assert.match(batches[0].input, /Permanent rule/);
                assert.doesNotMatch(batches[0].input, /Secret rule/);
                assert.doesNotMatch(batches[0].input, /hidden msg/);
                return {
                    activatedItems: [items[0]],
                    usage: { requestCount: 1, totalInputTokens: 42 },
                };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([
            { is_user: true, is_system: true, mes: 'hidden msg' },
            { is_user: true, is_system: false, mes: 'Look up!' },
        ], 'normal');

        await scanner.onEntriesLoaded({ globalLore: [constantShown, constantHidden, candidate] });
        assert.deepEqual(constantShown.key, ['keep']);
        assert.deepEqual(candidate.key, []);
        assert.deepEqual(candidate.keysecondary, []);

        const args = makeScanArgs([constantShown, constantHidden, candidate], {
            activated: [constantShown, constantHidden],
        });
        await scanner.onScanDone(args);

        assert.equal(calls.forceActivate.length, 1);
        assert.strictEqual(calls.forceActivate[0][0], candidate);
        assert.equal(args.state.next, SCAN_STATE.INITIAL);
    });

    it('filters budget-overflowed entries out of recursion context and stops at maxRecursionDepth', async () => {
        const e1 = makeEntry({ uid: 1, content: 'Entry 1' });
        const e2 = makeEntry({ uid: 2, content: 'Entry 2' });
        const overflowedEntry = makeEntry({ uid: 3, content: 'Overflowed entry' });
        const e4 = makeEntry({ uid: 4, content: 'Entry 4' });

        let round = 0;
        const { host, calls } = createFakeHost({
            settings: { maxRecursionDepth: 1 },
            evaluateDecisions: async (batches) => {
                round++;
                const items = batches.flatMap(b => b.questions);
                if (round === 1) {
                    return { activatedItems: items.filter(i => i.meta === e1), usage: { requestCount: 1, totalInputTokens: 10 } };
                }
                assert.match(batches[0].input, /Entry 1/);
                assert.doesNotMatch(batches[0].input, /Overflowed entry/);
                return { activatedItems: items.filter(i => i.meta === e2), usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        const sortedEntries = [e1, e2, overflowedEntry, e4];
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        const args1 = makeScanArgs(sortedEntries, { loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);

        const args2 = makeScanArgs(sortedEntries, {
            activated: [e1],
            newSuccessful: [e1, overflowedEntry],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);
        assert.equal(args2.state.next, SCAN_STATE.RECURSION);

        // maxRecursionDepth=1 reached; next scan stops with no extra API call.
        const args3 = makeScanArgs(sortedEntries, {
            activated: [e1, e2],
            newSuccessful: [e2],
            loopCount: 3,
        });
        await scanner.onScanDone(args3);
        assert.equal(args3.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 2);
    });

    it('respects global world_info_max_recursion_steps (globalSteps - 2 and loopCount guard)', async () => {
        const e1 = makeEntry({ uid: 1, content: 'A' });
        const e2 = makeEntry({ uid: 2, content: 'B' });

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_max_recursion_steps: 2 },
            evaluateDecisions: async () => ({ activatedItems: [], usage: { requestCount: 1, totalInputTokens: 5 } }),
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });

        const args = makeScanArgs([e1, e2], { loopCount: 2 });
        await scanner.onScanDone(args);
        assert.equal(args.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 1);
    });

    it('advances delayUntilRecursion levels, skips re-evaluating unchanged context, and honors world_info_recursive=false', async () => {
        const constant = makeEntry({ uid: 0, constant: true, content: 'Loop 1 constant' });
        const normal = makeEntry({ uid: 1, content: 'Normal' });
        const delayed1 = makeEntry({ uid: 2, delayUntilRecursion: 1, content: 'Delay 1' });
        const delayed2 = makeEntry({ uid: 3, delayUntilRecursion: 2, content: 'Delay 2' });
        const evaluatedOrder = [];

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_recursive: false, world_info_max_recursion_steps: 0 },
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                evaluatedOrder.push(items.map(i => i.meta.uid));
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 5 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [constant, normal, delayed1, delayed2] });

        // Initial pass evaluates only normal; no match falls through to level 1 ([2]) then newly unlocked level 2 ([3]).
        const args = makeScanArgs([constant, normal, delayed1, delayed2], { activated: [constant], loopCount: 1 });
        await scanner.onScanDone(args);
        assert.deepEqual(evaluatedOrder, [[1], [2], [3]]);
        assert.equal(args.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 3);
    });

    it('ends recursion immediately when no newly activated entries exist even if additionalLines are non-empty', async () => {
        const normal = makeEntry({ uid: 1, matchCharacterDescription: true, content: 'Normal' });
        const delayed1 = makeEntry({ uid: 2, matchCharacterDescription: true, delayUntilRecursion: 1, content: 'Delay 1' });
        const evaluatedOrder = [];

        const { host, calls } = createFakeHost({
            context: {
                characters: [{ description: 'NON_EMPTY_CARD_DESC', avatar: 'a.png', name: 'Hero' }],
                characterId: 0,
                name1: 'User',
                name2: 'Hero',
            },
            wiSettings: { world_info_recursive: false, world_info_max_recursion_steps: 0 },
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                evaluatedOrder.push(items.map(i => i.meta.uid));
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 5 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [normal, delayed1] });

        const args = makeScanArgs([normal, delayed1], { loopCount: 1 });
        await scanner.onScanDone(args);
        assert.deepEqual(evaluatedOrder, [[1]]);
        assert.equal(args.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 1);
    });

    it('ends multi-round recursion immediately when the previous round only activated preventRecursion entries even with additionalLines', async () => {
        const e1 = makeEntry({ uid: 1, preventRecursion: true, matchCharacterDescription: true, content: 'No recurse' });
        const e2 = makeEntry({ uid: 2, matchCharacterDescription: true, content: 'Candidate 2' });
        let round = 0;

        const { host, calls } = createFakeHost({
            context: {
                characters: [{ description: 'NON_EMPTY_CARD_DESC', avatar: 'a.png', name: 'Hero' }],
                characterId: 0,
                name1: 'User',
                name2: 'Hero',
            },
            wiSettings: { world_info_recursive: true, world_info_max_recursion_steps: 0 },
            evaluateDecisions: async (batches) => {
                round++;
                const items = batches.flatMap(b => b.questions);
                if (round === 1) {
                    return { activatedItems: items.filter(i => i.meta === e1), usage: { requestCount: 1, totalInputTokens: 5 } };
                }
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 5 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        const sortedEntries = [e1, e2];
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        const args1 = makeScanArgs(sortedEntries, { loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);

        const args2 = makeScanArgs(sortedEntries, {
            activated: [e1],
            newSuccessful: [e1],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);
        assert.equal(args2.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 1);
    });

    it('narrows multi-round recursion inputs to additionalLines plus previous round newly activated entries and merges scanDepth buckets', async () => {
        const constant = makeEntry({ uid: 0, constant: true, content: 'LOOP1_CONSTANT' });
        const e1 = makeEntry({ uid: 1, scanDepth: 1, matchCharacterDescription: true, content: 'ROUND1_ENTRY' });
        const e2 = makeEntry({ uid: 2, scanDepth: 5, matchCharacterDescription: true, content: 'ROUND2_ENTRY' });
        const e3 = makeEntry({ uid: 3, scanDepth: 2, matchCharacterDescription: true, content: 'ROUND3_ENTRY' });
        const capturedPasses = [];

        const { host } = createFakeHost({
            context: {
                characters: [{ description: 'CARD_DESC', avatar: 'a.png', name: 'Hero' }],
                characterId: 0,
                name1: 'User',
                name2: 'Hero',
            },
            collectScanInjections: async () => [{ key: 'ext_inj', text: 'EXT_SCAN_INJ', position: 2, depth: 0, role: 0 }],
            wiSettings: { world_info_recursive: true, world_info_max_recursion_steps: 0 },
            evaluateDecisions: async (batches) => {
                capturedPasses.push({
                    bucketCount: batches.length,
                    inputs: batches.map(b => b.input),
                });
                const items = batches.flatMap(b => b.questions);
                if (capturedPasses.length === 1) {
                    return { activatedItems: items.filter(i => i.meta === e1), usage: { requestCount: batches.length, totalInputTokens: 10 } };
                }
                if (capturedPasses.length === 2) {
                    return { activatedItems: items.filter(i => i.meta === e2), usage: { requestCount: batches.length, totalInputTokens: 10 } };
                }
                return { activatedItems: [], usage: { requestCount: batches.length, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'CHAT_MSG_TEXT' }], 'normal');
        const sortedEntries = [constant, e1, e2, e3];
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        // Round 1 (initial): full context with chat, scanInjections, constant, and additionalLines.
        const args1 = makeScanArgs(sortedEntries, { activated: [constant], loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(capturedPasses.length, 1);
        const initialAll = capturedPasses[0].inputs.join('\n');
        assert.match(initialAll, /CARD_DESC/);
        assert.match(initialAll, /EXT_SCAN_INJ/);
        assert.match(initialAll, /LOOP1_CONSTANT/);
        assert.match(initialAll, /CHAT_MSG_TEXT/);

        // Round 2 (recursion #1): ONLY additionalLines + e1, merged into 1 bucket despite scanDepth 5 vs 2.
        const args2 = makeScanArgs(sortedEntries, {
            activated: [constant, e1],
            newSuccessful: [e1],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);
        assert.equal(capturedPasses.length, 2);
        assert.equal(capturedPasses[1].bucketCount, 1);
        assert.equal(capturedPasses[1].inputs[0], 'CARD_DESC\n\nROUND1_ENTRY');

        // Round 3 (recursion #2): ONLY additionalLines + e2 (no e1, no constant, no chat, no scanInjections).
        const args3 = makeScanArgs(sortedEntries, {
            activated: [constant, e1, e2],
            newSuccessful: [e2],
            loopCount: 3,
        });
        await scanner.onScanDone(args3);
        assert.equal(capturedPasses.length, 3);
        assert.equal(capturedPasses[2].bucketCount, 1);
        assert.equal(capturedPasses[2].inputs[0], 'CARD_DESC\n\nROUND2_ENTRY');
    });

    it('only evaluates newly unlocked delayUntilRecursion entries when advancing delay levels on unchanged context with recursion enabled', async () => {
        const normal1 = makeEntry({ uid: 1, content: 'Normal 1' });
        const normal2 = makeEntry({ uid: 2, content: 'Normal 2' });
        const delayed1 = makeEntry({ uid: 3, delayUntilRecursion: 1, content: 'Delay 1' });
        const delayed2 = makeEntry({ uid: 4, delayUntilRecursion: 2, content: 'Delay 2' });
        const evaluatedOrder = [];
        let pass = 0;

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_recursive: true, world_info_max_recursion_steps: 0 },
            evaluateDecisions: async (batches) => {
                pass++;
                const items = batches.flatMap(b => b.questions);
                evaluatedOrder.push(items.map(i => i.meta.uid));
                if (pass === 1) {
                    return { activatedItems: items.filter(i => i.meta === normal1), usage: { requestCount: 1, totalInputTokens: 5 } };
                }
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 5 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        const sortedEntries = [normal1, normal2, delayed1, delayed2];
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        const args1 = makeScanArgs(sortedEntries, { loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);

        const args2 = makeScanArgs(sortedEntries, {
            activated: [normal1],
            newSuccessful: [normal1],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);
        assert.deepEqual(evaluatedOrder, [[1, 2], [2, 3], [4]]);
        assert.equal(args2.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 3);
    });

    it('stops immediately on token budget overflow without calling evaluateDecisions', async () => {
        const e1 = makeEntry({ uid: 1, content: 'A' });
        const { host, calls } = createFakeHost();

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1] });

        const args = makeScanArgs([e1], { overflowed: true });
        await scanner.onScanDone(args);
        assert.equal(args.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 0);
    });
});

describe('world-info-scan single-step fallback, isolation, and lazy globalScanData', () => {
    it('handles single-step fallback, skips hashing disabled entries, and pre-builds timed effect sets', async () => {
        const disabled = makeEntry({ uid: 1, disable: true, content: 'Disabled' });
        const constant = makeEntry({ uid: 2, constant: true, content: 'Always on {{char}}' });
        const active = makeEntry({ uid: 3, key: ['magic'], content: 'Magic lore' });
        const onCooldown = makeEntry({ uid: 4, key: ['cool'], content: 'Cooldown lore' });

        // Pre-compute hash for onCooldown exactly as world-info-scan does (after key clearing).
        const { host: helperHost } = createFakeHost();
        const cooldownHash = helperHost.hashEntry(JSON.stringify({ ...onCooldown, key: [], keysecondary: [], decorators: [], content: 'Cooldown lore' }));

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_max_recursion_steps: 1 },
            context: {
                chatMetadata: {
                    timedWorldInfo: {
                        cooldown: { c1: { hash: cooldownHash, start: 0, end: 10, protected: false } },
                        sticky: {},
                    },
                },
            },
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                assert.deepEqual(items.map(i => i.meta.uid), [3]);
                assert.match(batches[0].input, /Always on Alice/);
                return { activatedItems: items, usage: { requestCount: 1, totalInputTokens: 20 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'Cast spell' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [disabled, constant, active, onCooldown] });

        // Disabled entry was short-circuited before hashing (only 3 entries hashed).
        assert.equal(calls.hashEntry.length, 3);
        assert.equal(calls.forceActivate.length, 1);
        assert.equal(calls.forceActivate[0][0].world, 'lore');
        assert.equal(calls.forceActivate[0][0].uid, 3);
        assert.deepEqual(calls.forceActivate[0][0].decorators, []);
        assert.equal(typeof calls.forceActivate[0][0].hash, 'number');
    });

    it('isolates dry runs via reset() and skips quiet, disabled, and missing-key generations', async () => {
        const entry = makeEntry({ uid: 1, key: ['keepme'] });
        const { host, calls } = createFakeHost();
        const scanner = createWorldInfoScanner(host);

        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        scanner.reset();
        await scanner.onEntriesLoaded({ globalLore: [entry] });
        await scanner.onScanDone(makeScanArgs([entry]));
        assert.deepEqual(entry.key, ['keepme']);
        assert.equal(calls.evaluateDecisions.length, 0);

        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'quiet');
        await scanner.onEntriesLoaded({ globalLore: [entry] });
        assert.deepEqual(entry.key, ['keepme']);

        const disabledHost = createFakeHost({ settings: { worldInfoEnabled: false } });
        const disabledScanner = createWorldInfoScanner(disabledHost.host);
        await disabledScanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await disabledScanner.onEntriesLoaded({ globalLore: [entry] });
        assert.deepEqual(entry.key, ['keepme']);

        const noKeyHost = createFakeHost({ hasApiKey: () => false });
        const noKeyScanner = createWorldInfoScanner(noKeyHost.host);
        await noKeyScanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await noKeyScanner.onEntriesLoaded({ globalLore: [entry] });
        assert.deepEqual(entry.key, ['keepme']);
    });

    it('lazily resolves only matched group card fields and caches character filter context once per pass', async () => {
        const e1 = makeEntry({
            uid: 1,
            matchCharacterDescription: true,
            characterFilter: ['hero'],
        });
        const e2 = makeEntry({
            uid: 2,
            matchCharacterDescription: true,
            characterFilter: ['hero'],
        });
        const e3 = makeEntry({
            uid: 3,
            characterFilter: ['villain'],
        });

        const { host, calls } = createFakeHost({
            context: {
                characterId: 0,
                groupId: 'grp1',
                characters: [
                    { name: 'Alice', avatar: 'alice.png', description: '{{char}} leads', personality: 'Unused P', scenario: 'Unused S', data: { extensions: { depth_prompt: { prompt: 'Unused D' } } } },
                    { name: 'Cara', avatar: 'cara.png', description: '{{char}} scouts', personality: 'Unused P2', scenario: 'Unused S2' },
                ],
                groups: [{
                    id: 'grp1',
                    generation_mode: 2, // APPEND_DISABLED
                    generation_mode_join_prefix: '<FIELDNAME>: ',
                    generation_mode_join_suffix: '',
                    members: ['alice.png', 'cara.png'],
                    disabled_members: ['cara.png'],
                }],
            },
            evaluateDecisions: async (batches) => {
                assert.match(batches[0].input, /Description: Alice leads\nDescription: Cara scouts/);
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 15 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2, e3] });
        await scanner.onScanDone(makeScanArgs([e1, e2, e3]));

        // Only description was substituted (never personality/scenario/depth_prompt).
        assert.equal(calls.substituteCalls.every(c => !c.text.includes('Unused')), true);
        // Filter context fetched exactly once across all 3 entries with characterFilter.
        assert.equal(calls.getCharacterFilterContext, 1);
    });

    it('logs interceptor entry and scan pass details with debug=true and forwards debug flag', async () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };

        try {
            const entry = makeEntry({ uid: 1, content: 'Lore' });
            const { host, calls } = createFakeHost({
                settings: { debug: true },
                evaluateDecisions: async (batches, options) => {
                    assert.equal(options.debug, true);
                    return { activatedItems: [], usage: { requestCount: batches.length, totalInputTokens: 5 } };
                },
            });

            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'quiet');
            assert.equal(logs.length, 1);
            assert.equal(logs[0][0], '[Decision][Debug] Call: decisionWorldInfoInterceptor');
            assert.equal(logs[0][1].skippedReason, 'quiet');

            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [entry] });
            await scanner.onScanDone(makeScanArgs([entry]));

            assert.equal(calls.evaluateDecisions.length, 1);
            const passLog = logs.find(args => args[0] === '[Decision][Debug] World Info pass: initial');
            assert.ok(passLog);
            assert.equal(passLog[1].explicit.candidateCount, 1);
            assert.equal(passLog[1].inherited.activationThreshold, 0.5);
        } finally {
            console.log = origLog;
        }
    });

    it('keeps concurrent dryRun unmasked on native WI flow without disrupting an in-flight real scan', async () => {
        const realEntry = makeEntry({ uid: 1, key: ['secret'], content: 'Real lore' });
        const dryRunEntry = makeEntry({ uid: 1, key: ['dragon'], content: 'Dry run lore' });
        let resolveReal;
        const realDeferred = new Promise((resolve) => { resolveReal = resolve; });

        const { host, calls } = createFakeHost({
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                await realDeferred;
                return { activatedItems: items, usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'regenerate');
        await scanner.onEntriesLoaded({ globalLore: [realEntry] });
        assert.deepEqual(realEntry.key, []);

        // Simulate an unmasked dryRun reaching onScanDone even BEFORE Loop #1 of the real scan.
        await scanner.onEntriesLoaded({ globalLore: [dryRunEntry] });
        assert.deepEqual(dryRunEntry.key, ['dragon']);
        const earlyDryRunArgs = makeScanArgs([dryRunEntry]);
        await scanner.onScanDone(earlyDryRunArgs);
        assert.equal(calls.evaluateDecisions.length, 0);
        assert.equal(earlyDryRunArgs.state.next, SCAN_STATE.NONE);

        // Mirror SillyTavern's structuredClone(entries) boundary in getSortedEntries().
        const clonedRealEntries = structuredClone([realEntry]);
        const realArgs = makeScanArgs(clonedRealEntries);
        const realScanPromise = scanner.onScanDone(realArgs);
        // Yield so realScanPromise enters evaluateDecisions and awaits realDeferred.
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(calls.evaluateDecisions.length, 1);

        // Concurrent dryRun calls onEntriesLoaded and onScanDone while real scan is awaiting HTTP.
        await scanner.onEntriesLoaded({ globalLore: [dryRunEntry] });
        assert.deepEqual(dryRunEntry.key, ['dragon']);
        const dryRunArgs = makeScanArgs([dryRunEntry]);
        await scanner.onScanDone(dryRunArgs);
        assert.equal(calls.evaluateDecisions.length, 1);
        assert.equal(dryRunArgs.state.next, SCAN_STATE.NONE);

        resolveReal();
        await realScanPromise;
        assert.equal(calls.notifyError.length, 0);
        assert.equal(calls.forceActivate.length, 1);
        assert.strictEqual(calls.forceActivate[0][0], clonedRealEntries[0]);
        assert.equal(realArgs.state.next, SCAN_STATE.INITIAL);
    });

    it('exits cleanly without throwing or force-activating if reset() is called mid-flight during await', async () => {
        const entry = makeEntry({ uid: 1, key: ['kw'], content: 'Lore' });
        let resolveEval;
        const evalDeferred = new Promise((resolve) => { resolveEval = resolve; });

        const { host, calls } = createFakeHost({
            evaluateDecisions: async (batches) => {
                const items = batches.flatMap(b => b.questions);
                await evalDeferred;
                return { activatedItems: items, usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [entry] });

        const args = makeScanArgs([entry]);
        const scanPromise = scanner.onScanDone(args);
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(calls.evaluateDecisions.length, 1);

        scanner.reset();
        resolveEval();
        await scanPromise;

        assert.equal(calls.notifyError.length, 0);
        assert.equal(calls.forceActivate.length, 0);
        assert.equal(args.state.next, SCAN_STATE.NONE);
    });

    it('snapshots scanInjections and authorsNoteContext once per scan so mid-scan AN mutations do not duplicate markers', async () => {
        let injectCalls = 0;
        const anTop = makeEntry({ uid: 1, constant: true, position: 2, order: 10, content: 'AN_TOP' });
        const anBot = makeEntry({ uid: 2, constant: true, position: 3, order: 20, content: 'AN_BOT' });
        const e1 = makeEntry({ uid: 3, key: ['k1'], content: 'Entry 1' });
        const e2 = makeEntry({ uid: 4, key: ['k2'], content: 'Entry 2' });
        const sortedEntries = [anTop, anBot, e1, e2];
        let round = 0;
        let initialInput = '';
        let recursionInput = '';

        const { host } = createFakeHost({
            collectScanInjections: async () => {
                injectCalls++;
                if (injectCalls === 1) {
                    return [{ key: '2_floating_prompt', text: 'AN_BODY', position: 1, depth: 1, role: 0 }];
                }
                return [{ key: '2_floating_prompt', text: 'AN_TOP\nAN_BODY\nAN_BOT', position: 1, depth: 1, role: 0 }];
            },
            getAuthorsNoteContext: () => ({
                active: true,
                moduleName: '2_floating_prompt',
                position: 1,
                depth: 1,
                role: 0,
            }),
            evaluateDecisions: async (batches) => {
                round++;
                const items = batches.flatMap(b => b.questions);
                if (round === 1) {
                    initialInput = batches[0].input;
                    return { activatedItems: items.filter(i => i.meta === e1), usage: { requestCount: 1, totalInputTokens: 10 } };
                }
                recursionInput = batches[0].input;
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hello' }], 'regenerate');
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        const args1 = makeScanArgs(sortedEntries, { activated: [anTop, anBot], loopCount: 1 });
        await scanner.onScanDone(args1);

        const args2 = makeScanArgs(sortedEntries, { activated: [anTop, anBot, e1], newSuccessful: [e1], loopCount: 2 });
        await scanner.onScanDone(args2);

        assert.equal(injectCalls, 1);
        assert.equal(initialInput.split('AN_TOP').length - 1, 1);
        assert.equal(initialInput.split('AN_BODY').length - 1, 1);
        assert.equal(initialInput.split('AN_BOT').length - 1, 1);
        assert.equal(recursionInput, 'Entry 1');
    });
});

describe('world-info-scan native fallback on decision error', () => {
    it('restores original keys and schedules native INITIAL loop when initial decision pass fails', async () => {
        const constantEntry = makeEntry({ uid: 1, constant: true, key: ['const_k'], content: 'Const' });
        const candidate = makeEntry({ uid: 2, key: ['dragon'], keysecondary: ['fire'], content: 'Dragon lore' });

        const { host, calls } = createFakeHost({
            evaluateDecisions: async () => {
                throw new Error('HTTP 502');
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'dragon fire' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [constantEntry, candidate] });
        assert.deepEqual(candidate.key, []);

        const sortedEntries = structuredClone([constantEntry, candidate]);
        const args1 = makeScanArgs(sortedEntries, { activated: [sortedEntries[0]], loopCount: 1 });
        await scanner.onScanDone(args1);

        assert.deepEqual(sortedEntries[1].key, ['dragon']);
        assert.deepEqual(sortedEntries[1].keysecondary, ['fire']);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);
        assert.equal(calls.notifyError.length, 1);
        assert.equal(calls.notifyError[0].phase, 'scan');

        // Follow-up loop runs natively without re-entering Decisions API.
        const args2 = makeScanArgs(sortedEntries, { activated: [sortedEntries[0]], loopCount: 2 });
        await scanner.onScanDone(args2);
        assert.equal(calls.evaluateDecisions.length, 1);
    });

    it('restores original keys and schedules native RECURSION loop when recursion decision pass fails', async () => {
        const e1 = makeEntry({ uid: 1, key: ['k1'], content: 'Entry 1' });
        const e2 = makeEntry({ uid: 2, key: ['k2'], keysecondary: ['s2'], content: 'Entry 2' });
        let round = 0;

        const { host, calls } = createFakeHost({
            evaluateDecisions: async (batches) => {
                round++;
                if (round === 1) {
                    const items = batches.flatMap(b => b.questions);
                    return { activatedItems: items.filter(i => i.meta.uid === 1), usage: { requestCount: 1, totalInputTokens: 5 } };
                }
                throw new Error('HTTP 502');
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });

        const sortedEntries = structuredClone([e1, e2]);
        const args1 = makeScanArgs(sortedEntries, { loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);

        const args2 = makeScanArgs(sortedEntries, {
            activated: [sortedEntries[0]],
            newSuccessful: [sortedEntries[0]],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);

        assert.deepEqual(sortedEntries[1].key, ['k2']);
        assert.deepEqual(sortedEntries[1].keysecondary, ['s2']);
        assert.equal(args2.state.next, SCAN_STATE.RECURSION);
        assert.equal(calls.notifyError.length, 1);
        assert.equal(calls.notifyError[0].phase, 'scan');

        const args3 = makeScanArgs(sortedEntries, {
            activated: [sortedEntries[0]],
            loopCount: 3,
        });
        await scanner.onScanDone(args3);
        assert.equal(calls.evaluateDecisions.length, 2);
    });

    it('restores original keys directly in onEntriesLoaded when single_step decision pass fails', async () => {
        const e1 = makeEntry({ uid: 1, key: ['magic'], keysecondary: ['fire'], content: 'Magic lore' });

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_max_recursion_steps: 1 },
            evaluateDecisions: async () => {
                throw new Error('HTTP 502');
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'Cast magic' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1] });

        assert.deepEqual(e1.key, ['magic']);
        assert.deepEqual(e1.keysecondary, ['fire']);
        assert.equal(calls.notifyError.length, 1);
        assert.equal(calls.notifyError[0].phase, 'single_step');
    });

    it('forwards maxContextLength and maxQuestionsPerRequest, evaluates oversized slices newest-to-oldest, and prunes activated entries', async () => {
        const e1 = makeEntry({ uid: 1, key: ['k1'], matchCharacterDescription: true, content: 'Recent lore' });
        const e2 = makeEntry({ uid: 2, key: ['k2'], matchCharacterDescription: true, content: 'Older lore' });
        const seenSlices = [];
        const { host, calls } = createFakeHost({
            context: {
                characters: [{ description: 'CARD_HEADER', avatar: 'a.png', name: 'Hero' }],
                characterId: 0,
                name1: 'User',
                name2: 'Hero',
            },
            apiConfig: {
                maxContextLength: 1024,
                maxPerQuestionContext: 1024,
                maxQuestionsPerRequest: 5,
            },
            wiSettings: { world_info_depth: 5 },
            evaluateDecisions: async (batches, options) => {
                assert.equal(options.config.maxContextLength, 1024);
                assert.equal(options.config.maxQuestionsPerRequest, 5);
                assert.equal(options.maxContextLength, undefined);
                assert.equal(options.maxQuestionsPerRequest, undefined);
                assert.equal(batches.length, 1);
                assert.match(batches[0].input, /^CARD_HEADER\n\n/);
                seenSlices.push({
                    input: batches[0].input,
                    uids: batches[0].questions.map(q => q.meta.uid),
                });
                const activatedItems = seenSlices.length === 1
                    ? batches[0].questions.filter(q => q.meta.uid === 1)
                    : batches[0].questions;
                return {
                    activatedItems,
                    usage: { requestCount: 1, totalInputTokens: 10 },
                };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([
            { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(1400) },
            { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(1400) },
        ], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });
        await scanner.onScanDone(makeScanArgs([e1, e2]));

        assert.equal(calls.evaluateDecisions.length, 2);
        assert.match(seenSlices[0].input, /LATEST_SHORT_MESSAGE/);
        assert.deepEqual(seenSlices[0].uids, [1, 2]);
        assert.match(seenSlices[1].input, /OLD_VERY_LONG_MESSAGE/);
        assert.deepEqual(seenSlices[1].uids, [2]);
        assert.equal(calls.forceActivate.length, 1);
        assert.equal(calls.forceActivate[0].length, 2);
        assert.strictEqual(calls.forceActivate[0][0], e1);
        assert.strictEqual(calls.forceActivate[0][1], e2);
    });

    it('stops evaluating older slices early when all candidates activate on the newest slice', async () => {
        const e1 = makeEntry({ uid: 1, key: ['k1'], content: 'Lore 1' });
        const { host, calls } = createFakeHost({
            apiConfig: {
                maxContextLength: 1024,
                maxPerQuestionContext: 1024,
                maxQuestionsPerRequest: 5,
            },
            wiSettings: { world_info_depth: 5 },
            evaluateDecisions: async (batches) => {
                assert.equal(batches.length, 1);
                assert.match(batches[0].input, /LATEST_SHORT_MESSAGE/);
                return {
                    activatedItems: batches[0].questions,
                    usage: { requestCount: 1, totalInputTokens: 10 },
                };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([
            { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(1400) },
            { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(1400) },
        ], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1] });
        await scanner.onScanDone(makeScanArgs([e1]));

        assert.equal(calls.evaluateDecisions.length, 1);
        assert.equal(calls.forceActivate.length, 1);
        assert.deepEqual(calls.forceActivate[0], [e1]);
    });

    it('evaluates oversized initial slices sequentially and falls back natively without leaking partial matches on slice error', async () => {
        const e1 = makeEntry({ uid: 1, key: ['kw1'], keysecondary: ['sec1'], content: 'Normal lore' });
        const vecEntry = makeEntry({ uid: 2, key: ['vec'], content: 'Vector lore', vectorized: true });
        const seenInputs = [];
        const { host, calls } = createFakeHost({
            getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
            apiConfig: {
                maxContextLength: 1024,
                maxPerQuestionContext: 1024,
                maxQuestionsPerRequest: 5,
            },
            wiSettings: { world_info_depth: 5 },
            evaluateDecisions: async (batches) => {
                seenInputs.push(batches[0].input);
                if (seenInputs.length === 1) {
                    return {
                        activatedItems: batches[0].questions.filter(q => q.meta === e1),
                        usage: { requestCount: 1, totalInputTokens: 10 },
                    };
                }
                throw new Error('HTTP 429: TPM limit exceeded');
            },
        });

        const scanner = createWorldInfoScanner(host);
        scanner.prepareForGeneration('normal');
        await scanner.beginGeneration([
            { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(1400) },
            { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(1400) },
        ], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, vecEntry] });
        const externalEntries = [vecEntry];
        scanner.onForceActivate(externalEntries);
        assert.equal(externalEntries.length, 0);

        const args = makeScanArgs([e1, vecEntry]);
        await scanner.onScanDone(args);

        assert.equal(calls.evaluateDecisions.length, 2);
        assert.match(seenInputs[0], /LATEST_SHORT_MESSAGE/);
        assert.match(seenInputs[1], /OLD_VERY_LONG_MESSAGE/);
        assert.deepEqual(e1.key, ['kw1']);
        assert.deepEqual(e1.keysecondary, ['sec1']);
        assert.equal(args.state.next, SCAN_STATE.INITIAL);
        assert.equal(calls.forceActivate.length, 1);
        assert.deepEqual(calls.forceActivate[0], [vecEntry]);
        assert.equal(calls.notifyError.length, 1);
        assert.equal(calls.notifyError[0].phase, 'scan');
        assert.match(calls.notifyError[0].error.message, /HTTP 429: TPM limit exceeded/);
    });

    it('evaluates oversized single_step slices sequentially across both slice failure fallback and success', async () => {
        // Failure path: slice 1 matches e1, slice 2 fails with TPM error -> restore keys & replay only vecEntry
        {
            const e1 = makeEntry({ uid: 1, key: ['magic'], keysecondary: ['fire'], content: 'Magic lore' });
            const vecEntry = makeEntry({ uid: 2, key: ['vec'], content: 'Vector lore', vectorized: true });
            const seenInputs = [];
            const { host, calls } = createFakeHost({
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
                apiConfig: {
                    maxContextLength: 1024,
                    maxPerQuestionContext: 1024,
                    maxQuestionsPerRequest: 5,
                },
                wiSettings: { world_info_depth: 5, world_info_max_recursion_steps: 1 },
                evaluateDecisions: async (batches) => {
                    seenInputs.push(batches[0].input);
                    if (seenInputs.length === 1) {
                        return {
                            activatedItems: batches[0].questions.filter(q => q.meta.uid === 1),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    throw new Error('HTTP 429: TPM limit exceeded');
                },
            });

            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            await scanner.beginGeneration([
                { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(1400) },
                { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(1400) },
            ], 'normal');
            // Order A: first load before Vector Storage force-activate, second load runs single_step.
            await scanner.onEntriesLoaded({ globalLore: [e1, vecEntry] });
            const externalEntries = [vecEntry];
            scanner.onForceActivate(externalEntries);
            assert.equal(externalEntries.length, 0);

            await scanner.onEntriesLoaded({ globalLore: [e1, vecEntry] });

            assert.equal(calls.evaluateDecisions.length, 2);
            assert.match(seenInputs[0], /LATEST_SHORT_MESSAGE/);
            assert.match(seenInputs[1], /OLD_VERY_LONG_MESSAGE/);
            assert.deepEqual(e1.key, ['magic']);
            assert.deepEqual(e1.keysecondary, ['fire']);
            assert.equal(calls.forceActivate.length, 1);
            assert.deepEqual(calls.forceActivate[0], [vecEntry]);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'single_step');
            assert.match(calls.notifyError[0].error.message, /HTTP 429: TPM limit exceeded/);
        }

        // Success path: all slices succeed sequentially newest-to-oldest and activate matched entries
        {
            const e1 = makeEntry({ uid: 1, key: ['magic'], content: 'Magic lore' });
            const e2 = makeEntry({ uid: 2, key: ['old'], content: 'Old lore' });
            const seenInputs = [];
            const { host, calls } = createFakeHost({
                apiConfig: {
                    maxContextLength: 1024,
                    maxPerQuestionContext: 1024,
                    maxQuestionsPerRequest: 5,
                },
                wiSettings: { world_info_depth: 5, world_info_max_recursion_steps: 1 },
                evaluateDecisions: async (batches) => {
                    seenInputs.push(batches[0].input);
                    if (seenInputs.length === 1) {
                        return {
                            activatedItems: batches[0].questions.filter(q => q.meta.uid === 1),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    return {
                        activatedItems: batches[0].questions.filter(q => q.meta.uid === 2),
                        usage: { requestCount: 1, totalInputTokens: 10 },
                    };
                },
            });

            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([
                { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(1400) },
                { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(1400) },
            ], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [e1, e2] });

            assert.equal(calls.evaluateDecisions.length, 2);
            assert.match(seenInputs[0], /LATEST_SHORT_MESSAGE/);
            assert.match(seenInputs[1], /OLD_VERY_LONG_MESSAGE/);
            assert.equal(calls.forceActivate.length, 1);
            assert.deepEqual(calls.forceActivate[0].map(e => e.uid), [1, 2]);
            assert.equal(calls.notifyError.length, 0);
        }
    });

    it('runs single-slice buckets before multi-slice buckets and falls back cleanly without leaking matches on slice error', async () => {
        // Success path: single-slice bucket runs first, then multi-slice bucket newest-to-oldest
        {
            const shortBucketEntry = makeEntry({ uid: 1, key: ['k1'], scanDepth: 1, content: 'Short bucket' });
            const oversizedBucketEntry = makeEntry({ uid: 2, key: ['k2'], scanDepth: 5, content: 'Oversized bucket' });
            const seenBatches = [];
            const { host, calls } = createFakeHost({
                apiConfig: {
                    maxContextLength: 1024,
                    maxPerQuestionContext: 1024,
                    maxQuestionsPerRequest: 5,
                },
                wiSettings: { world_info_depth: 5 },
                evaluateDecisions: async (batches) => {
                    seenBatches.push(batches.map(b => b.input));
                    if (seenBatches.length === 1) {
                        return {
                            activatedItems: batches[0].questions.filter(q => q.meta === shortBucketEntry),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    if (seenBatches.length === 3) {
                        return {
                            activatedItems: batches[0].questions.filter(q => q.meta === oversizedBucketEntry),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } };
                },
            });

            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([
                { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(2400) },
                { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(200) },
            ], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [shortBucketEntry, oversizedBucketEntry] });
            await scanner.onScanDone(makeScanArgs([shortBucketEntry, oversizedBucketEntry]));

            assert.equal(calls.evaluateDecisions.length, 3);
            assert.equal(seenBatches[0].length, 1);
            assert.match(seenBatches[0][0], /LATEST_SHORT_MESSAGE/);
            assert.doesNotMatch(seenBatches[0][0], /OLD_VERY_LONG_MESSAGE/);
            assert.match(seenBatches[1][0], /LATEST_SHORT_MESSAGE/);
            assert.match(seenBatches[2][0], /OLD_VERY_LONG_MESSAGE/);
            assert.equal(calls.forceActivate.length, 1);
            assert.deepEqual(calls.forceActivate[0], [shortBucketEntry, oversizedBucketEntry]);
            assert.equal(calls.notifyError.length, 0);
        }

        // Failure path: single-slice bucket succeeds, multi-slice bucket fails -> zero forceActivate and keys restored
        {
            const shortBucketEntry = makeEntry({ uid: 1, key: ['k1'], scanDepth: 1, content: 'Short bucket' });
            const oversizedBucketEntry = makeEntry({ uid: 2, key: ['k2'], scanDepth: 5, content: 'Oversized bucket' });
            let callIndex = 0;
            const { host, calls } = createFakeHost({
                apiConfig: {
                    maxContextLength: 1024,
                    maxPerQuestionContext: 1024,
                    maxQuestionsPerRequest: 5,
                },
                wiSettings: { world_info_depth: 5 },
                evaluateDecisions: async (batches) => {
                    callIndex++;
                    if (callIndex === 1) {
                        return {
                            activatedItems: batches[0].questions.filter(q => q.meta === shortBucketEntry),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    throw new Error('HTTP 429: TPM limit exceeded');
                },
            });

            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([
                { is_user: true, mes: 'OLD_VERY_LONG_MESSAGE ' + 'a'.repeat(2400) },
                { is_user: true, mes: 'LATEST_SHORT_MESSAGE ' + 'b'.repeat(200) },
            ], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [shortBucketEntry, oversizedBucketEntry] });
            const mixedArgs = makeScanArgs([shortBucketEntry, oversizedBucketEntry]);
            await scanner.onScanDone(mixedArgs);

            assert.equal(calls.evaluateDecisions.length, 2);
            assert.equal(calls.forceActivate.length, 0);
            assert.deepEqual(shortBucketEntry.key, ['k1']);
            assert.deepEqual(oversizedBucketEntry.key, ['k2']);
            assert.equal(mixedArgs.state.next, SCAN_STATE.INITIAL);
            assert.equal(calls.notifyError.length, 1);
            assert.match(calls.notifyError[0].error.message, /HTTP 429: TPM limit exceeded/);
        }
    });

    it('forwards questionContextReserve and produces more context slices when reserve is larger', async () => {
        const makeEntries = () => Array.from({ length: 4 }, (_, i) => makeEntry({
            uid: i + 1,
            key: [`k${i}`],
            content: 'Q'.repeat(800),
        }));
        const smallBatches = [];
        const largeBatches = [];

        const makeChat = () => [
            { is_user: true, mes: 'MSG_1 ' + 'a'.repeat(900) },
            { is_user: true, mes: 'MSG_2 ' + 'b'.repeat(900) },
            { is_user: true, mes: 'NEW_MSG' },
        ];

        const smallHost = createFakeHost({
            apiConfig: {
                maxContextLength: 1200,
                maxPerQuestionContext: 1200,
                questionContextReserve: 100,
                isQuestionContextReserveCustom: true,
                maxQuestionsPerRequest: 5,
            },
            wiSettings: { world_info_depth: 5 },
            evaluateDecisions: async (batches, options) => {
                assert.equal(options.config.questionContextReserve, 100);
                assert.equal(options.questionContextReserve, undefined);
                smallBatches.push(...batches);
                return { activatedItems: [], usage: { requestCount: batches.length, totalInputTokens: 10 } };
            },
        });
        const largeHost = createFakeHost({
            apiConfig: {
                maxContextLength: 1200,
                maxPerQuestionContext: 1200,
                questionContextReserve: 800,
                isQuestionContextReserveCustom: true,
                maxQuestionsPerRequest: 5,
            },
            wiSettings: { world_info_depth: 5 },
            evaluateDecisions: async (batches, options) => {
                assert.equal(options.config.questionContextReserve, 800);
                assert.equal(options.questionContextReserve, undefined);
                largeBatches.push(...batches);
                return { activatedItems: [], usage: { requestCount: batches.length, totalInputTokens: 10 } };
            },
        });

        const smallEntries = makeEntries();
        const smallScanner = createWorldInfoScanner(smallHost.host);
        await smallScanner.beginGeneration(makeChat(), 'normal');
        await smallScanner.onEntriesLoaded({ globalLore: smallEntries });
        await smallScanner.onScanDone(makeScanArgs(smallEntries));

        const largeEntries = makeEntries();
        const largeScanner = createWorldInfoScanner(largeHost.host);
        await largeScanner.beginGeneration(makeChat(), 'normal');
        await largeScanner.onEntriesLoaded({ globalLore: largeEntries });
        await largeScanner.onScanDone(makeScanArgs(largeEntries));

        assert.ok(largeBatches.length > smallBatches.length);
        const largeJoined = largeBatches.map(b => b.input).join('\n');
        assert.match(largeJoined, /MSG_1/);
        assert.match(largeJoined, /MSG_2/);
        assert.match(largeJoined, /NEW_MSG/);
    });
});

describe('world-info-scan Vector Storage deferral & native fallback', () => {
    it('defers vectorized entries, handles double WORLDINFO_ENTRIES_LOADED, and discards deferred entries on success', async () => {
        const vecEntry = makeEntry({ uid: 1, key: ['vec'], content: 'Vector lore', vectorized: true });
        const otherExt = makeEntry({ uid: 2, key: ['ext'], content: 'External non-vector lore', vectorized: false });
        const { host, calls } = createFakeHost({
            getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
            evaluateDecisions: async () => ({ activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } }),
        });

        const scanner = createWorldInfoScanner(host);
        scanner.prepareForGeneration('normal');
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');

        // First load triggered by Vector Storage interceptor
        const vecLoadCopy = [structuredClone(vecEntry), structuredClone(otherExt)];
        await scanner.onEntriesLoaded({ globalLore: vecLoadCopy });
        assert.deepEqual(vecLoadCopy[0].key, []);

        // Vector Storage emits WORLDINFO_FORCE_ACTIVATE containing one vectorized and one non-vectorized entry
        const emitted = [structuredClone(vecEntry), structuredClone(otherExt)];
        scanner.onForceActivate(emitted);
        assert.deepEqual(emitted.map(e => e.uid), [2]);

        // Second load triggered by checkWorldInfo() must still be masked
        const wiLoadCopy = [structuredClone(vecEntry), structuredClone(otherExt)];
        await scanner.onEntriesLoaded({ globalLore: wiLoadCopy });
        assert.deepEqual(wiLoadCopy[0].key, []);
        assert.deepEqual(wiLoadCopy[1].key, []);

        const args = makeScanArgs(structuredClone(wiLoadCopy));
        await scanner.onScanDone(args);
        assert.equal(calls.evaluateDecisions.length, 1);
        assert.equal(calls.forceActivate.length, 0);
        assert.equal(args.state.next, SCAN_STATE.NONE);
    });

    it('replays deferred vector entries mapped to sortedEntries on initial failure (Order A and Order B)', async () => {
        for (const order of ['decision-first', 'vectors-first']) {
            const vecEntry = makeEntry({ uid: 1, key: ['vec'], keysecondary: ['s1'], content: 'Vector lore', vectorized: true });
            const { host, calls } = createFakeHost({
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
                evaluateDecisions: async () => {
                    throw new Error('HTTP 502');
                },
            });

            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');

            if (order === 'vectors-first') {
                const emitted = [structuredClone(vecEntry)];
                scanner.onForceActivate(emitted);
                assert.equal(emitted.length, 0);
                await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            } else {
                await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
                const emitted = [structuredClone(vecEntry)];
                scanner.onForceActivate(emitted);
                assert.equal(emitted.length, 0);
            }

            const wiLoadCopy = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: wiLoadCopy });
            const sortedEntries = structuredClone(wiLoadCopy);
            const args = makeScanArgs(sortedEntries);
            await scanner.onScanDone(args);

            assert.deepEqual(sortedEntries[0].key, ['vec']);
            assert.deepEqual(sortedEntries[0].keysecondary, ['s1']);
            assert.equal(args.state.next, SCAN_STATE.INITIAL);
            assert.equal(calls.forceActivate.length, 1);
            assert.strictEqual(calls.forceActivate[0][0], sortedEntries[0]);
            assert.equal(calls.notifyError.length, 1);
        }
    });

    it('handles single_step mode with Vector Storage across success and both failure orders', async () => {
        // Order A success: defers single_step until checkWorldInfo()'s second load after Vector Storage finishes
        {
            const vecEntry = makeEntry({ uid: 1, key: ['vec'], content: 'Vector lore', vectorized: true });
            const { host, calls } = createFakeHost({
                wiSettings: { world_info_max_recursion_steps: 1 },
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
                evaluateDecisions: async (batches) => ({
                    activatedItems: [{ meta: batches[0].questions[0].meta }],
                    usage: { requestCount: 1, totalInputTokens: 10 },
                }),
            });

            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');

            const firstLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: firstLoad });
            assert.deepEqual(firstLoad[0].key, []);
            assert.equal(calls.evaluateDecisions.length, 0);

            const emitted = [structuredClone(vecEntry)];
            scanner.onForceActivate(emitted);
            assert.equal(emitted.length, 0);

            const secondLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: secondLoad });
            assert.deepEqual(secondLoad[0].key, []);
            assert.equal(calls.evaluateDecisions.length, 1);
            assert.equal(calls.forceActivate.length, 1);
        }

        // Order A failure: defers evaluation until second load and replays intact post-getSortedEntries vector entry
        {
            const vecEntry = makeEntry({ uid: 1, key: ['vec'], content: '@@unknown\nRaw vector lore', vectorized: true });
            const intactVectorEntry = {
                ...structuredClone(vecEntry),
                decorators: ['@@activate'],
                content: 'Clean vector lore',
                hash: 98765,
            };
            const { host, calls } = createFakeHost({
                wiSettings: { world_info_max_recursion_steps: 1 },
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
                evaluateDecisions: async () => {
                    throw new Error('HTTP 502');
                },
            });

            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');

            const firstLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: firstLoad });
            assert.deepEqual(firstLoad[0].key, []);
            assert.equal(calls.evaluateDecisions.length, 0);

            const emitted = [intactVectorEntry];
            scanner.onForceActivate(emitted);
            assert.equal(emitted.length, 0);

            const secondLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: secondLoad });
            assert.deepEqual(secondLoad[0].key, ['vec']);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.forceActivate.length, 1);
            assert.strictEqual(calls.forceActivate[0][0], intactVectorEntry);
            assert.equal(calls.forceActivate[0][0].hash, 98765);
            assert.deepEqual(calls.forceActivate[0][0].decorators, ['@@activate']);
            assert.equal(calls.forceActivate[0][0].content, 'Clean vector lore');
        }

        // Order B failure: tracks preparing-stage load, runs single_step on the single checkWorldInfo load,
        // replays intact deferred vector entry, and leaves subsequent concurrent dryRun unmasked
        {
            const vecEntry = makeEntry({ uid: 1, key: ['vec'], content: '@@unknown\nRaw B', vectorized: true });
            const intactVectorEntry = {
                ...structuredClone(vecEntry),
                decorators: [],
                content: 'Clean B',
                hash: 54321,
            };
            const { host, calls } = createFakeHost({
                wiSettings: { world_info_max_recursion_steps: 1 },
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: false }),
                evaluateDecisions: async () => {
                    throw new Error('HTTP 502');
                },
            });

            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');

            const preparingLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: preparingLoad });
            assert.deepEqual(preparingLoad[0].key, ['vec']);

            const deferredBeforeBegin = [intactVectorEntry];
            scanner.onForceActivate(deferredBeforeBegin);
            assert.equal(deferredBeforeBegin.length, 0);

            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            const load = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: load });

            assert.deepEqual(load[0].key, ['vec']);
            assert.equal(calls.evaluateDecisions.length, 1);
            assert.equal(calls.forceActivate.length, 1);
            assert.strictEqual(calls.forceActivate[0][0], intactVectorEntry);
            assert.equal(calls.forceActivate[0][0].hash, 54321);
            assert.equal(calls.forceActivate[0][0].content, 'Clean B');
            assert.equal(calls.notifyError.length, 1);

            const concurrentDryRunLoad = [structuredClone(vecEntry)];
            await scanner.onEntriesLoaded({ globalLore: concurrentDryRunLoad });
            assert.deepEqual(concurrentDryRunLoad[0].key, ['vec']);
        }
    });

    it('terminates recursion immediately when only an outlet entry activates even with additionalLines', async () => {
        const outletEntry = makeEntry({ uid: 1, key: ['o'], position: 7, preventRecursion: false, content: 'Outlet content' });
        const followUp = makeEntry({ uid: 2, key: ['f'], matchCharacterDescription: true, content: 'Follow-up' });
        let round = 0;

        const { host, calls } = createFakeHost({
            wiSettings: { world_info_recursive: true },
            context: {
                characters: [{ description: 'Hero bio', avatar: 'a.png', name: 'Hero' }],
                characterId: 0,
                name1: 'User',
                name2: 'Hero',
            },
            evaluateDecisions: async (batches) => {
                round++;
                if (round === 1) {
                    return {
                        activatedItems: batches.flatMap(b => b.questions).filter(q => q.meta.uid === 1),
                        usage: { requestCount: 1, totalInputTokens: 10 },
                    };
                }
                throw new Error('Should not run recursion pass for outlet-only activation');
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        const sortedEntries = [outletEntry, followUp];
        await scanner.onEntriesLoaded({ globalLore: sortedEntries });

        const args1 = makeScanArgs(sortedEntries, { loopCount: 1 });
        await scanner.onScanDone(args1);
        assert.equal(args1.state.next, SCAN_STATE.INITIAL);

        const args2 = makeScanArgs(sortedEntries, {
            activated: [outletEntry],
            newSuccessful: [outletEntry],
            loopCount: 2,
        });
        await scanner.onScanDone(args2);
        assert.equal(args2.state.next, SCAN_STATE.NONE);
        assert.equal(calls.evaluateDecisions.length, 1);
    });

    it('honors enabledForAll, skips deferral when disabled, and replays pending entries when beginGeneration skips', async () => {
        const plainEntry = makeEntry({ uid: 10, key: ['p'], content: 'Plain lore', vectorized: false });
        const constEntry = makeEntry({ uid: 11, key: ['c'], content: 'Constant lore', constant: true, vectorized: false });

        // enabledForAll: true defers non-constant non-vectorized entries, keeps constants
        {
            const { host } = createFakeHost({
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: true }),
            });
            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            const emitted = [structuredClone(plainEntry), structuredClone(constEntry)];
            scanner.onForceActivate(emitted);
            assert.deepEqual(emitted.map(e => e.uid), [11]);
        }

        // enabledWorldInfo: false leaves external activations untouched
        {
            const { host } = createFakeHost({
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: false, enabledForAll: true }),
            });
            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            const emitted = [structuredClone(plainEntry)];
            scanner.onForceActivate(emitted);
            assert.equal(emitted.length, 1);
        }

        // beginGeneration skips (missing_api_key) after prepareForGeneration captured entries -> replays them
        {
            let keyPresent = true;
            const { host, calls } = createFakeHost({
                hasApiKey: () => keyPresent,
                getVectorsWorldInfoState: () => ({ enabledWorldInfo: true, enabledForAll: true }),
            });
            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            const emitted = [structuredClone(plainEntry)];
            scanner.onForceActivate(emitted);
            assert.equal(emitted.length, 0);

            keyPresent = false;
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            assert.equal(calls.forceActivate.length, 1);
            assert.equal(calls.forceActivate[0][0].uid, 10);
        }
    });

    it('catches unexpected errors across prepare, begin, forceActivate, and masking hooks and notifies with phase', async () => {
        // prepareForGeneration
        {
            const { host, calls } = createFakeHost();
            host.getApiConfig = () => { throw new Error('prepare boom'); };
            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'prepare');
        }

        // beginGeneration
        {
            const { host, calls } = createFakeHost();
            host.getWorldInfoSettings = () => { throw new Error('interceptor boom'); };
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'interceptor');
        }

        // onForceActivate
        {
            const { host, calls } = createFakeHost({
                getVectorsWorldInfoState: () => { throw new Error('vector state boom'); },
            });
            const scanner = createWorldInfoScanner(host);
            scanner.prepareForGeneration('normal');
            scanner.onForceActivate([makeEntry({ uid: 1, vectorized: true })]);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'force_activate');
        }

        // onEntriesLoaded masking restores already-masked keys and notifies entries_loaded
        {
            const goodEntry = makeEntry({ uid: 1, key: ['restore-me'], content: 'Good' });
            const badEntry = {
                world: 'lore',
                uid: 2,
                get key() { throw new Error('mask boom'); },
                keysecondary: [],
            };
            const { host, calls } = createFakeHost();
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [goodEntry, badEntry] });
            assert.deepEqual(goodEntry.key, ['restore-me']);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'entries_loaded');
        }
    });

    it('masks, activates, and natively falls back across globalLore, characterLore, chatLore, and personaLore with colliding UIDs', async () => {
        const makeFourBooks = () => ({
            g: makeEntry({ world: 'globalBook', uid: 1, key: ['g_key'], content: 'Global lore' }),
            c: makeEntry({ world: 'charBook', uid: 1, key: ['c_key'], content: 'Char lore' }),
            ch: makeEntry({ world: 'chatBook', uid: 1, key: ['chat_key'], content: 'Chat lore' }),
            p: makeEntry({ world: 'personaBook', uid: 1, key: ['p_key'], content: 'Persona lore' }),
        });

        // Normal success path
        {
            const { g, c, ch, p } = makeFourBooks();
            const { host, calls } = createFakeHost({
                evaluateDecisions: async (batches) => {
                    const items = batches.flatMap(b => b.questions);
                    assert.deepEqual(
                        items.map(i => `${i.meta.world}.${i.meta.uid}`).sort(),
                        ['charBook.1', 'chatBook.1', 'globalBook.1', 'personaBook.1'],
                    );
                    return {
                        activatedItems: items.filter(i => i.meta.world === 'charBook' || i.meta.world === 'chatBook'),
                        usage: { requestCount: 1, totalInputTokens: 20 },
                    };
                },
            });
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({
                globalLore: [g],
                characterLore: [c],
                chatLore: [ch],
                personaLore: [p],
            });
            assert.deepEqual(g.key, []);
            assert.deepEqual(c.key, []);
            assert.deepEqual(ch.key, []);
            assert.deepEqual(p.key, []);

            const sortedEntries = structuredClone([ch, p, c, g]);
            const args = makeScanArgs(sortedEntries);
            await scanner.onScanDone(args);
            assert.equal(calls.forceActivate.length, 1);
            assert.equal(calls.forceActivate[0].length, 2);
            assert.strictEqual(calls.forceActivate[0][0], sortedEntries[0]);
            assert.strictEqual(calls.forceActivate[0][1], sortedEntries[2]);
            assert.equal(args.state.next, SCAN_STATE.INITIAL);
        }

        // Normal initial failure fallback restores each book's exact original keys
        {
            const { g, c, ch, p } = makeFourBooks();
            const { host, calls } = createFakeHost({
                evaluateDecisions: async () => {
                    throw new Error('HTTP 500');
                },
            });
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({
                globalLore: [g],
                characterLore: [c],
                chatLore: [ch],
                personaLore: [p],
            });

            const sortedEntries = structuredClone([ch, p, c, g]);
            const args = makeScanArgs(sortedEntries);
            await scanner.onScanDone(args);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(args.state.next, SCAN_STATE.INITIAL);
            assert.deepEqual(sortedEntries[0].key, ['chat_key']);
            assert.deepEqual(sortedEntries[1].key, ['p_key']);
            assert.deepEqual(sortedEntries[2].key, ['c_key']);
            assert.deepEqual(sortedEntries[3].key, ['g_key']);
        }

        // single_step failure fallback restores each book's exact original keys directly in onEntriesLoaded
        {
            const { g, c, ch, p } = makeFourBooks();
            const { host, calls } = createFakeHost({
                wiSettings: { world_info_max_recursion_steps: 1 },
                evaluateDecisions: async () => {
                    throw new Error('HTTP 500');
                },
            });
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({
                globalLore: [g],
                characterLore: [c],
                chatLore: [ch],
                personaLore: [p],
            });
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].phase, 'single_step');
            assert.deepEqual(g.key, ['g_key']);
            assert.deepEqual(c.key, ['c_key']);
            assert.deepEqual(ch.key, ['chat_key']);
            assert.deepEqual(p.key, ['p_key']);
        }
    });
});

describe('world-info-scan marked keyword overrides', () => {
    it('extracts ASCII, full-width, and mixed marked primary keys, excludes green-light keys, preserves internal tildes, and resolves macros', async () => {
        const entry = makeEntry({
            uid: 1,
            key: [
                'dragon',
                'fire',
                '~HP在10~20之间~',
                '～讨论古老遗迹～',
                '~{{user}}提起{{char}}的过去～',
                '～当战斗进入尾声~',
            ],
            content: 'Conditional lore',
        });

        let capturedInstructions = '';
        const { host } = createFakeHost({
            evaluateDecisions: async (batches) => {
                capturedInstructions = batches[0].questions[0].instructions;
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [entry] });
        await scanner.onScanDone(makeScanArgs([entry]));

        assert.match(
            capturedInstructions,
            /Trigger hints: HP在10~20之间, 讨论古老遗迹, Bob提起Alice的过去, 当战斗进入尾声/,
        );
        assert.doesNotMatch(capturedInstructions, /dragon/);
        assert.doesNotMatch(capturedInstructions, /fire/);
        assert.doesNotMatch(capturedInstructions, /\{\{user\}\}/);
        assert.doesNotMatch(capturedInstructions, /\{\{char\}\}/);
    });

    it('links primary and secondary keys: omits unmarked secondary keys when primary is marked, and keeps marked secondary keys independently', async () => {
        const primaryMarkedSecondaryUnmarked = makeEntry({
            uid: 1,
            selective: true,
            key: ['normal', '~primary cond~'],
            keysecondary: ['filter_a', 'filter_b'],
            content: 'Entry 1',
        });
        const bothMarked = makeEntry({
            uid: 2,
            selective: true,
            key: ['normal', '~primary cond~'],
            keysecondary: ['filter_a', '～secondary cond～'],
            content: 'Entry 2',
        });
        const primaryUnmarkedSecondaryMarked = makeEntry({
            uid: 3,
            selective: true,
            key: ['normal_a', 'normal_b'],
            keysecondary: ['filter_a', '~secondary only~'],
            content: 'Entry 3',
        });

        const instructionsByUid = new Map();
        const { host } = createFakeHost({
            evaluateDecisions: async (batches) => {
                for (const q of batches.flatMap(b => b.questions)) {
                    instructionsByUid.set(q.meta.uid, q.instructions);
                }
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const entries = [primaryMarkedSecondaryUnmarked, bothMarked, primaryUnmarkedSecondaryMarked];
        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: entries });
        await scanner.onScanDone(makeScanArgs(entries));

        const inst1 = instructionsByUid.get(1);
        assert.match(inst1, /Trigger hints: primary cond/);
        assert.doesNotMatch(inst1, /normal/);
        assert.doesNotMatch(inst1, /Filter condition/);

        const inst2 = instructionsByUid.get(2);
        assert.match(inst2, /Trigger hints: primary cond/);
        assert.doesNotMatch(inst2, /normal/);
        assert.match(inst2, /Filter condition \(AND ANY \(at least one must apply\)\): secondary cond/);
        assert.doesNotMatch(inst2, /filter_a/);

        const inst3 = instructionsByUid.get(3);
        assert.match(inst3, /Trigger hints: normal_a, normal_b/);
        assert.match(inst3, /Filter condition \(AND ANY \(at least one must apply\)\): secondary only/);
        assert.doesNotMatch(inst3, /filter_a/);
    });

    it('ignores partial, infix, double-tilde, and whitespace-only tildes without false triggering override', async () => {
        const partialKeys = ['嗯~', '啊～', '10~20岁', '~约100米', '你好~~'];
        const doubleAndEmptyKeys = ['normal', '~~deleted~~', '～～删除线～～', '~foo~~', '~~foo~', '~~', '~~~', '~   ~', '～ ～'];

        const e1 = makeEntry({ uid: 1, key: [...partialKeys], content: 'Partial' });
        const e2 = makeEntry({ uid: 2, key: [...doubleAndEmptyKeys], content: 'Double and empty' });

        const instructionsByUid = new Map();
        const { host } = createFakeHost({
            evaluateDecisions: async (batches) => {
                for (const q of batches.flatMap(b => b.questions)) {
                    instructionsByUid.set(q.meta.uid, q.instructions);
                }
                return { activatedItems: [], usage: { requestCount: 1, totalInputTokens: 10 } };
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });
        await scanner.onScanDone(makeScanArgs([e1, e2]));

        assert.match(instructionsByUid.get(1), new RegExp(`Trigger hints: ${partialKeys.join(', ')}`));
        assert.match(instructionsByUid.get(2), new RegExp(`Trigger hints: ${doubleAndEmptyKeys.map(k => k.trim()).join(', ')}`));
    });

    it('restores both green-light and marked original keys on native fallback', async () => {
        const originalKey = ['dragon', '~when fighting a dragon~'];
        const originalSecondary = ['fire', '～near volcano～'];
        const entry = makeEntry({
            uid: 1,
            selective: true,
            key: [...originalKey],
            keysecondary: [...originalSecondary],
            content: 'Dragon lore',
        });

        const { host, calls } = createFakeHost({
            evaluateDecisions: async () => {
                throw new Error('HTTP 502');
            },
        });

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'dragon fire' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [entry] });
        assert.deepEqual(entry.key, []);
        assert.deepEqual(entry.keysecondary, []);

        const args = makeScanArgs([entry]);
        await scanner.onScanDone(args);

        assert.equal(calls.notifyError.length, 1);
        assert.equal(args.state.next, SCAN_STATE.INITIAL);
        assert.deepEqual(entry.key, originalKey);
        assert.deepEqual(entry.keysecondary, originalSecondary);
    });
});

describe('world-info-scan multi-API failover and budget reslicing', () => {
    it('skips only when no enabled API is valid with a key, and allows scan when a later API has a key', async () => {
        const apiInvalid = {
            id: 'inv',
            name: 'Invalid',
            apiFormat: 'gemini',
            endpointUrl: 'ftp://bad.example/v1',
            isEndpointValid: false,
            model: 'm0',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };
        const apiNoKey = {
            id: 'nk',
            name: 'NoKey',
            apiFormat: 'gemini',
            endpointUrl: 'https://nokey.example/v1/decisions',
            isEndpointValid: true,
            model: 'm1',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };
        const apiValid = {
            id: 'ok',
            name: 'Valid',
            apiFormat: 'gemini',
            endpointUrl: 'https://ok.example/v1/decisions',
            isEndpointValid: true,
            model: 'm2',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };

        const calledApis = [];
        const { host, calls } = createFakeHost({
            hasApiKey: url => url === apiValid.endpointUrl,
        });
        host.getApiConfigs = () => [apiInvalid, apiNoKey, apiValid];
        host.evaluateDecisionsOnApi = async (batches, apiConfig) => {
            calledApis.push(apiConfig.id);
            const items = batches.flatMap(b => b.questions);
            return {
                completedItems: new Set(items),
                activatedItems: items,
                usage: { requestCount: 1, totalInputTokens: 10 },
                error: null,
            };
        };

        const entry = makeEntry({ uid: 1, key: ['kw'], content: 'Lore' });
        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'hello' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [entry] });
        await scanner.onScanDone(makeScanArgs([entry]));

        assert.deepEqual(calledApis, ['ok']);
        assert.equal(calls.forceActivate.length, 1);
    });

    it('repacks remaining older slices when failing over from a small-context API to a large-context API', async () => {
        const smallApi = {
            id: 'small',
            name: 'Small',
            apiFormat: 'gemini',
            endpointUrl: 'https://small.example/v1/decisions',
            isEndpointValid: true,
            model: 'small-m',
            authMode: 'x-goog-api-key',
            maxContextLength: 1024,
            maxPerQuestionContext: 1024,
            questionContextReserve: 256,
            isQuestionContextReserveCustom: true,
            maxQuestionsPerRequest: 1000,
        };
        const largeApi = {
            id: 'large',
            name: 'Large',
            apiFormat: 'gemini',
            endpointUrl: 'https://large.example/v1/decisions',
            isEndpointValid: true,
            model: 'large-m',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            questionContextReserve: 5000,
            isQuestionContextReserveCustom: true,
            maxQuestionsPerRequest: 1000,
        };

        const trace = [];
        const { host, calls } = createFakeHost({
            settings: { scanDepth: 10 },
        });
        host.getApiConfigs = () => [smallApi, largeApi];
        host.evaluateDecisionsOnApi = async (batches, apiConfig) => {
            const batch = batches[0];
            trace.push({
                api: apiConfig.id,
                input: batch.input,
                uids: batch.questions.map(q => q.meta.uid),
            });
            if (apiConfig.id === 'small') {
                // Succeed newest slice activating uid 1, then fail on the next older slice.
                if (trace.filter(t => t.api === 'small').length === 1) {
                    const hit = batch.questions.find(q => q.meta.uid === 1);
                    return {
                        completedItems: new Set(batch.questions),
                        activatedItems: hit ? [hit] : [],
                        usage: { requestCount: 1, totalInputTokens: 10 },
                        error: null,
                    };
                }
                return {
                    completedItems: new Set(),
                    activatedItems: [],
                    usage: { requestCount: 0, totalInputTokens: 0 },
                    error: new Error('HTTP 429'),
                };
            }
            // Large API receives remaining older messages packed into a single request without uid 1.
            return {
                completedItems: new Set(batch.questions),
                activatedItems: batch.questions.filter(q => q.meta.uid === 2),
                usage: { requestCount: 1, totalInputTokens: 25 },
                error: null,
            };
        };

        const e1 = makeEntry({ uid: 1, key: ['a'], content: 'E1' });
        const e2 = makeEntry({ uid: 2, key: ['b'], content: 'E2' });
        const pad = 'X'.repeat(1200);
        const chat = [
            { is_user: true, mes: `OLD_1 ${pad}` },
            { is_user: false, mes: `OLD_2 ${pad}` },
            { is_user: true, mes: `OLD_3 ${pad}` },
            { is_user: false, mes: `NEWEST ${pad}` },
        ];

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration(chat, 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });
        await scanner.onScanDone(makeScanArgs([e1, e2]));

        const largeCalls = trace.filter(t => t.api === 'large');
        assert.equal(largeCalls.length, 1);
        assert.deepEqual(largeCalls[0].uids, [2]);
        assert.match(largeCalls[0].input, /OLD_1/);
        assert.match(largeCalls[0].input, /OLD_2/);
        assert.match(largeCalls[0].input, /OLD_3/);
        assert.doesNotMatch(largeCalls[0].input, /NEWEST/);
        assert.deepEqual(calls.forceActivate.map(arr => arr.map(e => e.uid)), [[1, 2]]);
    });

    it('splits mid-slice partial progress cleanly and reslices unanswered items on a smaller API', async () => {
        const largeApi = {
            id: 'large',
            name: 'Large',
            apiFormat: 'gemini',
            endpointUrl: 'https://large.example/v1/decisions',
            isEndpointValid: true,
            model: 'large-m',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };
        const smallApi = {
            id: 'small',
            name: 'Small',
            apiFormat: 'gemini',
            endpointUrl: 'https://small.example/v1/decisions',
            isEndpointValid: true,
            model: 'small-m',
            authMode: 'x-goog-api-key',
            maxContextLength: 1024,
            maxPerQuestionContext: 1024,
            questionContextReserve: 256,
            isQuestionContextReserveCustom: true,
            maxQuestionsPerRequest: 1000,
        };

        const trace = [];
        const { host, calls } = createFakeHost({ settings: { scanDepth: 10 } });
        host.getApiConfigs = () => [largeApi, smallApi];
        host.evaluateDecisionsOnApi = async (batches, apiConfig) => {
            const batch = batches[0];
            trace.push({ api: apiConfig.id, uids: batch.questions.map(q => q.meta.uid) });
            if (apiConfig.id === 'large') {
                // Only uid 1 completes (activated); uid 2 fails mid-batch.
                const hit = batch.questions.find(q => q.meta.uid === 1);
                return {
                    completedItems: new Set(hit ? [hit] : []),
                    activatedItems: hit ? [hit] : [],
                    usage: { requestCount: 1, totalInputTokens: 20 },
                    error: new Error('HTTP 502'),
                };
            }
            return {
                completedItems: new Set(batch.questions),
                activatedItems: batch.input.includes('M1') ? batch.questions.filter(q => q.meta.uid === 2) : [],
                usage: { requestCount: 1, totalInputTokens: 10 },
                error: null,
            };
        };

        const e1 = makeEntry({ uid: 1, key: ['a'], content: 'E1' });
        const e2 = makeEntry({ uid: 2, key: ['b'], content: 'E2' });
        const pad = 'Y'.repeat(1200);
        const chat = [
            { is_user: true, mes: `M1 ${pad}` },
            { is_user: false, mes: `M2 ${pad}` },
            { is_user: true, mes: `M3 ${pad}` },
        ];

        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration(chat, 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });
        await scanner.onScanDone(makeScanArgs([e1, e2]));

        const smallCalls = trace.filter(t => t.api === 'small');
        assert.ok(smallCalls.length >= 2);
        assert.ok(smallCalls.every(c => c.uids.length === 1 && c.uids[0] === 2));
        assert.deepEqual(calls.forceActivate.map(arr => arr.map(e => e.uid)), [[1, 2]]);
    });

    it('falls back natively without leaking partial activations when every API fails', async () => {
        const api1 = {
            id: 'a1',
            name: 'First',
            apiFormat: 'gemini',
            endpointUrl: 'https://a1.example/v1/decisions',
            isEndpointValid: true,
            model: 'm1',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };
        const api2 = {
            id: 'a2',
            name: 'Second',
            apiFormat: 'gemini',
            endpointUrl: 'https://a2.example/v1/decisions',
            isEndpointValid: true,
            model: 'm2',
            authMode: 'x-goog-api-key',
            maxContextLength: 50000,
            maxPerQuestionContext: 50000,
            maxQuestionsPerRequest: 1000,
        };

        const { host, calls } = createFakeHost();
        host.getApiConfigs = () => [api1, api2];
        host.evaluateDecisionsOnApi = async (batches, apiConfig) => {
            if (apiConfig.id === 'a1') {
                const hit = batches[0].questions[0];
                return {
                    completedItems: new Set([hit]),
                    activatedItems: [hit],
                    usage: { requestCount: 1, totalInputTokens: 10 },
                    error: new Error('HTTP 500: first'),
                };
            }
            return {
                completedItems: new Set(),
                activatedItems: [],
                usage: { requestCount: 0, totalInputTokens: 0 },
                error: new Error('HTTP 503: second'),
            };
        };

        const e1 = makeEntry({ uid: 1, key: ['kw1'], content: 'E1' });
        const e2 = makeEntry({ uid: 2, key: ['kw2'], content: 'E2' });
        const scanner = createWorldInfoScanner(host);
        await scanner.beginGeneration([{ is_user: true, mes: 'kw1 kw2' }], 'normal');
        await scanner.onEntriesLoaded({ globalLore: [e1, e2] });
        const args = makeScanArgs([e1, e2]);
        await scanner.onScanDone(args);

        assert.equal(calls.forceActivate.length, 0);
        assert.equal(calls.notifyError.length, 1);
        assert.match(calls.notifyError[0].error.message, /All configured APIs failed \(2\)/);
        assert.deepEqual(e1.key, ['kw1']);
        assert.deepEqual(e2.key, ['kw2']);
        assert.equal(args.state.next, SCAN_STATE.INITIAL);
    });
});

describe('world-info-scan completion notifications and matched entry logs', () => {
    it('logs activated entry titles and truncated opening snippets in console.debug and keeps 0-match clean', async () => {
        const debugLogs = [];
        const origDebug = console.debug;
        console.debug = (...args) => { debugLogs.push(args[0]); };

        try {
            const longText = `Opening line\n${'A'.repeat(120)}`;
            const titled = makeEntry({ uid: 1, comment: 'Dragon Rule', content: longText });
            const untitled = makeEntry({ uid: 2, comment: '', content: 'Short rule' });
            const { host } = createFakeHost({
                evaluateDecisions: async (batches) => ({
                    activatedItems: batches.flatMap(b => b.questions),
                    usage: { requestCount: 1, totalInputTokens: 10 },
                }),
            });

            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [titled, untitled] });
            await scanner.onScanDone(makeScanArgs([titled, untitled]));

            assert.equal(debugLogs.length, 1);
            assert.match(debugLogs[0], /matched 2:\n/);
            assert.match(debugLogs[0], /\[lore\.1\] Dragon Rule: Opening line A+\.\.\./);
            assert.ok(!debugLogs[0].includes('A'.repeat(90)));
            assert.match(debugLogs[0], /\[lore\.2\] Short rule/);

            debugLogs.length = 0;
            const emptyHost = createFakeHost({
                evaluateDecisions: async () => ({
                    activatedItems: [],
                    usage: { requestCount: 1, totalInputTokens: 5 },
                }),
            });
            const emptyScanner = createWorldInfoScanner(emptyHost.host);
            await emptyScanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await emptyScanner.onEntriesLoaded({ globalLore: [titled] });
            await emptyScanner.onScanDone(makeScanArgs([titled]));

            assert.equal(debugLogs.length, 1);
            assert.match(debugLogs[0], /matched 0\.$/);
        } finally {
            console.debug = origDebug;
        }
    });

    it('emits notifyComplete once per scan (success, warning on recovered error, single_step) and passes prior errors on later failure', async () => {
        // Multi-pass recursion: single warning notification after a recovered initial-pass error
        {
            const e1 = makeEntry({ uid: 1, content: 'E1' });
            const e2 = makeEntry({ uid: 2, content: 'E2' });
            let round = 0;
            const { host, calls } = createFakeHost({
                settings: { maxRecursionDepth: 1 },
                evaluateDecisions: async (batches) => {
                    round++;
                    const items = batches.flatMap(b => b.questions);
                    return {
                        activatedItems: round === 1 ? items.filter(i => i.meta === e1) : [],
                        usage: { requestCount: 1, totalInputTokens: 10 },
                        errors: round === 1 ? [{ status: 429, keyId: 'k1', message: 'HTTP 429: limit' }] : [],
                    };
                },
            });
            const sortedEntries = [e1, e2];
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: sortedEntries });
            await scanner.onScanDone(makeScanArgs(sortedEntries, { loopCount: 1 }));
            assert.equal(calls.notifyComplete.length, 0);

            await scanner.onScanDone(makeScanArgs(sortedEntries, { activated: [e1], newSuccessful: [e1], loopCount: 2 }));
            assert.equal(calls.notifyComplete.length, 1);
            assert.equal(calls.notifyComplete[0].status, 'warning');
            assert.equal(calls.notifyComplete[0].matchedCount, 1);
            assert.equal(calls.notifyComplete[0].evaluatedCount, 2);
            assert.equal(calls.notifyComplete[0].errors.length, 1);
            assert.equal(calls.notifyComplete[0].errors[0].phase, 'initial');
        }

        // single_step mode notifies once on success
        {
            const e1 = makeEntry({ uid: 1, content: 'E1' });
            const { host, calls } = createFakeHost({
                wiSettings: { world_info_max_recursion_steps: 1 },
                evaluateDecisions: async (batches) => ({
                    activatedItems: batches.flatMap(b => b.questions),
                    usage: { requestCount: 1, totalInputTokens: 10 },
                    errors: [],
                }),
            });
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: [e1] });
            assert.equal(calls.notifyComplete.length, 1);
            assert.equal(calls.notifyComplete[0].status, 'success');
            assert.equal(calls.notifyComplete[0].matchedCount, 1);
        }

        // Later recursion failure passes prior pass errors without duplicate notifyComplete
        {
            const e1 = makeEntry({ uid: 1, content: 'E1' });
            const e2 = makeEntry({ uid: 2, content: 'E2' });
            let round = 0;
            const { host, calls } = createFakeHost({
                settings: { maxRecursionDepth: 2 },
                evaluateDecisions: async (batches) => {
                    round++;
                    if (round === 1) {
                        const items = batches.flatMap(b => b.questions);
                        return {
                            activatedItems: items.filter(i => i.meta === e1),
                            usage: { requestCount: 1, totalInputTokens: 10 },
                            errors: [{ status: 429, keyId: 'k1', message: 'HTTP 429: recovered' }],
                        };
                    }
                    throw new Error('HTTP 500: boom');
                },
            });
            const sortedEntries = [e1, e2];
            const scanner = createWorldInfoScanner(host);
            await scanner.beginGeneration([{ is_user: true, mes: 'hi' }], 'normal');
            await scanner.onEntriesLoaded({ globalLore: sortedEntries });
            await scanner.onScanDone(makeScanArgs(sortedEntries, { loopCount: 1 }));
            await scanner.onScanDone(makeScanArgs(sortedEntries, { activated: [e1], newSuccessful: [e1], loopCount: 2 }));
            assert.equal(calls.notifyComplete.length, 0);
            assert.equal(calls.notifyError.length, 1);
            assert.equal(calls.notifyError[0].extra?.errors?.length, 1);
            assert.equal(calls.notifyError[0].extra.errors[0].keyId, 'k1');
            assert.equal(calls.notifyError[0].extra.errors[0].phase, 'initial');
            assert.equal(calls.notifyError[0].extra.passPhase, 'recursion #1');
        }
    });
});

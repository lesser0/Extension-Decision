import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    EXTENSION_PROMPT_ROLES,
    EXTENSION_PROMPT_TYPES,
    WORLD_INFO_POSITION,
    DEFAULT_DEPTH,
    DEFAULT_MAX_SCAN_DEPTH,
    MATCH_SOURCE_FIELDS,
    resolveEffectiveScanDepth,
    buildContextParts,
    packContextBodyItems,
    buildContextInput,
    buildContextInputs,
} from '../prompt-builder.js';

describe('prompt-builder constants and resolveEffectiveScanDepth', () => {
    it('exports SillyTavern-matching frozen enum defaults and match source fields', () => {
        assert.deepEqual(EXTENSION_PROMPT_ROLES, { SYSTEM: 0, USER: 1, ASSISTANT: 2 });
        assert.deepEqual(EXTENSION_PROMPT_TYPES, { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 });
        assert.deepEqual(WORLD_INFO_POSITION, {
            before: 0,
            after: 1,
            ANTop: 2,
            ANBottom: 3,
            atDepth: 4,
            EMTop: 5,
            EMBottom: 6,
            outlet: 7,
        });
        assert.equal(DEFAULT_DEPTH, 4);
        assert.equal(DEFAULT_MAX_SCAN_DEPTH, 1000);
        assert.equal(MATCH_SOURCE_FIELDS.length, 5);
        assert.ok(Object.isFrozen(EXTENSION_PROMPT_ROLES));
        assert.ok(Object.isFrozen(EXTENSION_PROMPT_TYPES));
        assert.ok(Object.isFrozen(WORLD_INFO_POSITION));
    });

    it('resolves extension override, entry override, global fallback, clamping, and flooring', () => {
        assert.equal(
            resolveEffectiveScanDepth({ scanDepth: 12 }, { globalScanDepth: 4, extensionScanDepth: 7 }),
            7,
        );
        assert.equal(
            resolveEffectiveScanDepth({ scanDepth: 12 }, { globalScanDepth: 4, extensionScanDepth: 0 }),
            0,
        );
        assert.equal(
            resolveEffectiveScanDepth({ scanDepth: 12 }, { globalScanDepth: 4, extensionScanDepth: null }),
            12,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: 4, extensionScanDepth: undefined }),
            4,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: -5, extensionScanDepth: null }),
            0,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: NaN, extensionScanDepth: null }),
            0,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: 2500, extensionScanDepth: null }),
            DEFAULT_MAX_SCAN_DEPTH,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: 50, extensionScanDepth: null, maxScanDepth: 20 }),
            20,
        );
        assert.equal(
            resolveEffectiveScanDepth({}, { globalScanDepth: 6.9, extensionScanDepth: null }),
            6,
        );
    });
});

describe('buildContextInput non-chat ordering and card matching', () => {
    it('orders additional fields, prompt injections, order-sorted WI entries, EM blocks, and sliced chat', () => {
        const result = buildContextInput({
            visibleMessages: [
                { role: 'user', content: 'old message' },
                { role: 'assistant', content: 'recent reply' },
                { role: 'user', content: 'latest ask' },
            ],
            effectiveScanDepth: 2,
            entry: {
                matchCharacterDescription: true,
                matchCharacterPersonality: true,
                matchScenario: true,
                matchPersonaDescription: true,
                matchCharacterDepthPrompt: true,
            },
            globalScanData: {
                characterDescription: 'CHAR_DESC',
                characterPersonality: 'CHAR_PERS',
                scenario: 'SCENARIO',
                personaDescription: 'PERSONA_DESC',
                characterDepthPrompt: 'CHAR_NOTE',
            },
            scanInjections: [
                { key: 'before_inj', text: 'INJ_BEFORE', position: EXTENSION_PROMPT_TYPES.BEFORE_PROMPT, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
                { key: 'in_prompt_inj', text: 'INJ_IN_PROMPT', position: EXTENSION_PROMPT_TYPES.IN_PROMPT, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
                { key: 'none_inj', text: 'INJ_NONE', position: EXTENSION_PROMPT_TYPES.NONE, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.EMBottom, order: 10 }, content: 'EM_BOTTOM' },
                { entry: { position: WORLD_INFO_POSITION.EMTop, order: 10 }, content: 'EM_TOP' },
                { entry: { position: WORLD_INFO_POSITION.after, order: 50 }, content: 'WI_AFTER_50' },
                { entry: { position: WORLD_INFO_POSITION.before }, content: 'WI_BEFORE_DEFAULT_100' },
                { entry: { position: WORLD_INFO_POSITION.before, order: 0 }, content: 'WI_BEFORE_0' },
                { entry: { position: WORLD_INFO_POSITION.before, order: 20 }, content: 'WI_BEFORE_20' },
            ],
        });

        assert.equal(result, [
            'CHAR_DESC',
            'CHAR_PERS',
            'SCENARIO',
            'PERSONA_DESC',
            'CHAR_NOTE',
            'INJ_BEFORE',
            'WI_BEFORE_0',
            'WI_BEFORE_20',
            'WI_BEFORE_DEFAULT_100',
            'WI_AFTER_50',
            'INJ_IN_PROMPT',
            'INJ_NONE',
            'EM_TOP',
            'EM_BOTTOM',
            'assistant: recent reply',
            'user: latest ask',
        ].join('\n\n'));
    });

    it('suppresses matchCharacterDepthPrompt when DEPTH_PROMPT or DEPTH_PROMPT_* is injected', () => {
        const base = {
            visibleMessages: [{ role: 'user', content: 'hi' }],
            effectiveScanDepth: 1,
            entry: { matchCharacterDepthPrompt: true },
            globalScanData: { characterDepthPrompt: 'CHAR_NOTE' },
        };

        const withExactDepthPrompt = buildContextInput({
            ...base,
            scanInjections: [
                { key: 'DEPTH_PROMPT', text: 'LIVE_NOTE', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
        });
        assert.doesNotMatch(withExactDepthPrompt, /CHAR_NOTE/);
        assert.match(withExactDepthPrompt, /LIVE_NOTE/);

        const withPrefixedDepthPrompt = buildContextInput({
            ...base,
            scanInjections: [
                { key: 'DEPTH_PROMPT_1', text: 'GROUP_NOTE', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
        });
        assert.doesNotMatch(withPrefixedDepthPrompt, /CHAR_NOTE/);
        assert.match(withPrefixedDepthPrompt, /GROUP_NOTE/);

        const withoutDepthPrompt = buildContextInput({
            ...base,
            scanInjections: [
                { key: 'OTHER', text: 'OTHER_INJ', position: EXTENSION_PROMPT_TYPES.BEFORE_PROMPT, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
        });
        assert.match(withoutDepthPrompt, /^CHAR_NOTE\n\nOTHER_INJ\n\nuser: hi$/);
    });
});

describe('buildContextInput Author Note wrapping and outlet pass-through', () => {
    it('wraps scannable Author Note with ANTop and ANBottom at its configured position without duplication', () => {
        const inChatResult = buildContextInput({
            visibleMessages: [
                { role: 'user', content: 'm1' },
                { role: 'assistant', content: 'm2' },
            ],
            effectiveScanDepth: 2,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: true,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.IN_CHAT,
                depth: 1,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            },
            scanInjections: [
                { key: '2_floating_prompt', text: 'AN_BODY', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 1, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 20 }, content: 'AN_BOT_20' },
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 10 }, content: 'AN_TOP_10' },
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 5 }, content: 'AN_TOP_5' },
            ],
        });

        assert.equal(inChatResult, [
            'user: m1',
            'system: AN_TOP_5\n\nAN_TOP_10\n\nAN_BODY\n\nAN_BOT_20',
            'assistant: m2',
        ].join('\n\n'));
        assert.equal(inChatResult.split('AN_BODY').length - 1, 1);

        const beforeResult = buildContextInput({
            visibleMessages: [{ role: 'user', content: 'm1' }],
            effectiveScanDepth: 1,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: true,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.BEFORE_PROMPT,
                depth: 0,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            },
            scanInjections: [
                { key: '2_floating_prompt', text: 'AN_BODY', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 4, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 1 }, content: 'AN_TOP' },
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 1 }, content: 'AN_BOTTOM' },
            ],
        });
        assert.equal(beforeResult, 'AN_TOP\n\nAN_BODY\n\nAN_BOTTOM\n\nuser: m1');
    });

    it('inserts ANTop/ANBottom when Author Note is active without scan injection, and ignores them when inactive', () => {
        const activeNoScan = buildContextInput({
            visibleMessages: [
                { role: 'user', content: 'm1' },
                { role: 'assistant', content: 'm2' },
            ],
            effectiveScanDepth: 2,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: true,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.IN_CHAT,
                depth: 1,
                role: EXTENSION_PROMPT_ROLES.USER,
            },
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 1 }, content: 'AN_TOP' },
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 1 }, content: 'AN_BOTTOM' },
            ],
        });
        assert.equal(activeNoScan, 'user: m1\n\nuser: AN_TOP\n\nAN_BOTTOM\n\nassistant: m2');

        const inactive = buildContextInput({
            visibleMessages: [{ role: 'user', content: 'm1' }],
            effectiveScanDepth: 1,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: false,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.BEFORE_PROMPT,
                depth: 0,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            },
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 1 }, content: 'AN_TOP' },
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 1 }, content: 'AN_BOTTOM' },
            ],
        });
        assert.equal(inactive, 'user: m1');
    });

    it('omits outlet entries from scan context and leaves outlet macros untouched for SillyTavern', () => {
        const result = buildContextInput({
            visibleMessages: [{ role: 'user', content: 'Ask {{outlet::Lore}}' }],
            effectiveScanDepth: 1,
            entry: { matchCharacterDescription: true },
            globalScanData: { characterDescription: 'Card {{OUTLET::Lore}}' },
            scanInjections: [
                {
                    key: 'custom_inj',
                    text: 'Start [{{OUTLET:: Lore }}] [{{outlet::Missing}}] End',
                    position: EXTENSION_PROMPT_TYPES.BEFORE_PROMPT,
                    depth: 0,
                    role: EXTENSION_PROMPT_ROLES.SYSTEM,
                },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.before, order: 1 }, content: 'WI {{outlet::Lore}}' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 2 }, content: 'Depth {{outlet::Lore}}' },
                { entry: { position: WORLD_INFO_POSITION.outlet, outletName: 'Lore', order: 30 }, content: 'SECOND' },
                { entry: { position: WORLD_INFO_POSITION.outlet, outletName: 'Lore', order: 10 }, content: 'FIRST' },
                { entry: { position: WORLD_INFO_POSITION.outlet, outletName: 'Unused', order: 10 }, content: 'NEVER_SHOWN' },
            ],
        });

        assert.equal(result, [
            'Card {{OUTLET::Lore}}',
            'Start [{{OUTLET:: Lore }}] [{{outlet::Missing}}] End',
            'WI {{outlet::Lore}}',
            'user: Ask {{outlet::Lore}}',
            'system: Depth {{outlet::Lore}}',
        ].join('\n\n'));
        assert.doesNotMatch(result, /FIRST|SECOND|NEVER_SHOWN/);
    });
});

describe('buildContextInput IN_CHAT / atDepth splicing', () => {
    it('merges multi-depth and multi-role injections from bottom without mutating visibleMessages', () => {
        const visibleMessages = [
            { role: 'user', content: 'm0' },
            { role: 'assistant', content: 'm1' },
            { role: 'user', content: 'm2' },
        ];
        const snapshot = visibleMessages.map(m => ({ ...m }));

        const result = buildContextInput({
            visibleMessages,
            effectiveScanDepth: 3,
            entry: {},
            globalScanData: {},
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.ASSISTANT, order: 1 }, content: 'D0_A' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 1 }, content: 'D0_S' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.USER, order: 1 }, content: 'D0_U' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 1, role: 99, order: 2 }, content: 'D1_FALLBACK_2' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 1, order: 1 }, content: 'D1_FALLBACK_1' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, order: 1 }, content: 'DEFAULT_DEPTH_4' },
            ],
        });

        assert.deepEqual(visibleMessages, snapshot);
        // After reversing m2,m1,m0:
        // d=0 inserts [system, user, assistant] at index 0 -> totalInserted=3
        // d=1 inserts [system] at min(1+3, 6)=4 (between m2 and m1) -> totalInserted=4
        // d=4 inserts [system] at min(4+4, 7)=7 (before m0)
        assert.equal(result, [
            'system: DEFAULT_DEPTH_4',
            'user: m0',
            'assistant: m1',
            'system: D1_FALLBACK_1\n\nD1_FALLBACK_2',
            'user: m2',
            'assistant: D0_A',
            'user: D0_U',
            'system: D0_S',
        ].join('\n\n'));
    });

    it('shifts depth 0 injections to depth 1 when isContinue is true and leaves depth > 0 unchanged', () => {
        const result = buildContextInput({
            visibleMessages: [
                { role: 'user', content: 'm0' },
                { role: 'assistant', content: 'm1' },
            ],
            effectiveScanDepth: 2,
            entry: {},
            globalScanData: {},
            isContinue: true,
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 1 }, content: 'SHIFTED_D0' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 1, role: EXTENSION_PROMPT_ROLES.USER, order: 1 }, content: 'KEEP_D1' },
            ],
        });

        // Reversed: [m1, m0]
        // d=0 -> effectiveDepth=1 -> injectIdx=1 -> [m1, SHIFTED_D0, m0] (totalInserted=1)
        // d=1 -> effectiveDepth=1 -> injectIdx=2 -> [m1, SHIFTED_D0, KEEP_D1, m0]
        assert.equal(result, [
            'user: m0',
            'user: KEEP_D1',
            'system: SHIFTED_D0',
            'assistant: m1',
        ].join('\n\n'));
    });

    it('omits chat history when effectiveScanDepth is 0 while keeping IN_CHAT injections and additionalLines', () => {
        const result = buildContextInput({
            visibleMessages: [
                { role: 'user', content: 'should not appear' },
            ],
            effectiveScanDepth: 0,
            entry: { matchScenario: true },
            globalScanData: { scenario: 'SCENARIO_ONLY' },
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 2, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 1 }, content: 'AT_DEPTH_KEPT' },
            ],
        });

        assert.equal(result, 'SCENARIO_ONLY\n\nsystem: AT_DEPTH_KEPT');
    });
});

describe('buildContextInputs ordered multi-input splitting', () => {
    const charEstimator = text => text ? text.length : 0;

    it('returns a single element matching buildContextInput when content fits within maxInputTokens', () => {
        const params = {
            visibleMessages: [
                { role: 'user', content: 'm1' },
                { role: 'assistant', content: 'm2' },
            ],
            effectiveScanDepth: 2,
            entry: { matchCharacterDescription: true },
            globalScanData: { characterDescription: 'CARD' },
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.before, order: 1 }, content: 'WI_A' },
            ],
        };
        const single = buildContextInput(params);
        const multi = buildContextInputs({ ...params, maxInputTokens: 200, estimateTokens: charEstimator });
        assert.deepEqual(multi, [single]);
    });

    it('repeats additionalLines in every slice and preserves complete postContextLines and messages in order', () => {
        const slices = buildContextInputs({
            visibleMessages: [
                { role: 'user', content: 'MSG_1' },
                { role: 'assistant', content: 'MSG_2' },
                { role: 'user', content: 'MSG_3' },
            ],
            effectiveScanDepth: 3,
            entry: { matchCharacterDescription: true },
            globalScanData: { characterDescription: 'CARD' },
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.before, order: 1 }, content: 'WI_LINE_ONE' },
                { entry: { position: WORLD_INFO_POSITION.before, order: 2 }, content: 'WI_LINE_TWO' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 1, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 3 }, content: 'AT_D1' },
            ],
            maxInputTokens: 32,
            estimateTokens: charEstimator,
        });

        assert.ok(slices.length >= 3);
        for (const slice of slices) {
            assert.ok(slice.length <= 32, `slice exceeded budget: ${slice.length}`);
            assert.match(slice, /^CARD\n\n/);
        }
        const stripped = slices.map(s => s.slice('CARD\n\n'.length)).join('\n\n');
        assert.equal(stripped, [
            'WI_LINE_ONE',
            'WI_LINE_TWO',
            'user: MSG_1',
            'assistant: MSG_2',
            'system: AT_D1',
            'user: MSG_3',
        ].join('\n\n'));
    });

    it('unpacks merged same-depth same-role @d entries when the combined group exceeds budget', () => {
        const slices = buildContextInputs({
            visibleMessages: [
                { role: 'user', content: 'HELLO' },
            ],
            effectiveScanDepth: 1,
            entry: {},
            globalScanData: {},
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 1 }, content: 'D0_ENTRY_ONE_AAA' },
                { entry: { position: WORLD_INFO_POSITION.atDepth, depth: 0, role: EXTENSION_PROMPT_ROLES.SYSTEM, order: 2 }, content: 'D0_ENTRY_TWO_BBB' },
            ],
            maxInputTokens: 30,
            estimateTokens: charEstimator,
        });

        assert.deepEqual(slices, [
            'user: HELLO',
            'system: D0_ENTRY_ONE_AAA',
            'system: D0_ENTRY_TWO_BBB',
        ]);
    });

    it('truncates only a single oversized atomic message while keeping neighboring messages intact', () => {
        const giant = 'HEAD_' + 'x'.repeat(200) + '_TAIL';
        const slices = buildContextInputs({
            visibleMessages: [
                { role: 'user', content: 'BEFORE_MSG' },
                { role: 'assistant', content: giant },
                { role: 'user', content: 'AFTER_MSG' },
            ],
            effectiveScanDepth: 3,
            entry: {},
            globalScanData: {},
            maxInputTokens: 90,
            estimateTokens: charEstimator,
        });

        assert.equal(slices.length, 3);
        assert.equal(slices[0], 'user: BEFORE_MSG');
        assert.ok(slices[1].length <= 90);
        assert.match(slices[1], /^assistant: HEAD_/);
        assert.match(slices[1], /\n\.\.\.\n/);
        assert.match(slices[1], /_TAIL$/);
        assert.equal(slices[2], 'user: AFTER_MSG');
    });

    it('caps oversized additionalLines so body items still fit and emit', () => {
        const slices = buildContextInputs({
            visibleMessages: [{ role: 'user', content: 'KEEP_ME' }],
            effectiveScanDepth: 1,
            entry: { matchCharacterDescription: true },
            globalScanData: { characterDescription: 'C'.repeat(300) },
            maxInputTokens: 80,
            estimateTokens: charEstimator,
        });

        assert.ok(slices.length >= 1);
        for (const slice of slices) {
            assert.ok(slice.length <= 80);
        }
        assert.match(slices.at(-1), /user: KEEP_ME$/);
    });

    it('keeps ANTop, Author Note, and ANBottom at @d and splits them as separate complete entries when oversized', () => {
        const slices = buildContextInputs({
            visibleMessages: [
                { role: 'user', content: 'M1' },
                { role: 'assistant', content: 'M2' },
            ],
            effectiveScanDepth: 2,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: true,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.IN_CHAT,
                depth: 1,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            },
            scanInjections: [
                { key: '2_floating_prompt', text: 'AN_BODY_TEXT_12345', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 1, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 1 }, content: 'AN_TOP_TEXT_12345' },
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 1 }, content: 'AN_BOT_TEXT_12345' },
            ],
            maxInputTokens: 30,
            estimateTokens: charEstimator,
        });

        assert.deepEqual(slices, [
            'user: M1',
            'system: AN_TOP_TEXT_12345',
            'system: AN_BODY_TEXT_12345',
            'system: AN_BOT_TEXT_12345',
            'assistant: M2',
        ]);
    });

    it('tracks bodyItems slice index ranges and preserves subText coverage boundaries on packContextBodyItems', () => {
        const parts = buildContextParts({
            visibleMessages: [
                { role: 'user', content: 'M1' },
                { role: 'assistant', content: 'M2' },
            ],
            effectiveScanDepth: 2,
            entry: {},
            globalScanData: {},
            authorsNoteContext: {
                active: true,
                moduleName: '2_floating_prompt',
                position: EXTENSION_PROMPT_TYPES.IN_CHAT,
                depth: 1,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            },
            scanInjections: [
                { key: '2_floating_prompt', text: 'AN_BODY_TEXT_12345', position: EXTENSION_PROMPT_TYPES.IN_CHAT, depth: 1, role: EXTENSION_PROMPT_ROLES.SYSTEM },
            ],
            activatedContextEntries: [
                { entry: { position: WORLD_INFO_POSITION.ANTop, order: 1 }, content: 'AN_TOP_TEXT_12345' },
                { entry: { position: WORLD_INFO_POSITION.ANBottom, order: 1 }, content: 'AN_BOT_TEXT_12345' },
            ],
        });

        const packed = packContextBodyItems(parts, { maxInputTokens: 30, estimateTokens: charEstimator });
        assert.deepEqual(
            packed.map(slice => ({ text: slice.text, startIndex: slice.startIndex, endIndex: slice.endIndex })),
            [
                { text: 'user: M1', startIndex: 0, endIndex: 1 },
                { text: 'system: AN_TOP_TEXT_12345', startIndex: 1, endIndex: 2 },
                { text: 'system: AN_BODY_TEXT_12345', startIndex: 2, endIndex: 2 },
                { text: 'system: AN_BOT_TEXT_12345', startIndex: 2, endIndex: 2 },
                { text: 'assistant: M2', startIndex: 2, endIndex: 3 },
            ],
        );
    });
});

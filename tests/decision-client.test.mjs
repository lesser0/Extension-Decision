import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDecisionClient } from '../decision-client.js';
import { DEFAULT_SETTINGS } from '../settings.js';

function createHarness(overrides = {}) {
    const settings = { ...DEFAULT_SETTINGS, ...(overrides.settings ?? {}) };
    const wiSettings = { world_info_depth: 4, ...(overrides.wiSettings ?? {}) };
    const calls = {
        save: 0,
        sync: 0,
        regex: [],
        evaluate: [],
    };
    const chat = overrides.chat ?? [
        { is_user: true, is_system: false, mes: 'old msg' },
        { is_user: true, is_system: true, mes: 'hidden msg' },
        { is_user: false, is_system: false, mes: 'assistant msg' },
        { is_user: true, is_system: false, mes: 'latest msg' },
    ];

    const client = createDecisionClient({
        getSettings: () => settings,
        getWorldInfoSettings: () => wiSettings,
        getChat: () => chat,
        applyChatRegex: (text, meta) => {
            calls.regex.push({ text, ...meta });
            return overrides.applyChatRegex ? overrides.applyChatRegex(text, meta) : text;
        },
        collectScanInjections: overrides.collectScanInjections ?? (async () => []),
        getAuthorsNoteContext: overrides.getAuthorsNoteContext ?? (() => ({ active: false, moduleName: '2_floating_prompt', position: 1, depth: 4, role: 0 })),
        saveSettingsDebounced: () => { calls.save++; },
        syncSettingsUi: () => { calls.sync++; },
        evaluateDecisions: async (batch, options) => {
            calls.evaluate.push({ batch, options });
            if (overrides.evaluateDecisions) {
                return overrides.evaluateDecisions(batch, options);
            }
            return {
                results: {
                    q_0: { type: 'noul', noul: 0.9, confidence: 0.8, activated: true, raw: { noul: 0.9 } },
                },
                items: [{ id: 'q_0', activated: true }],
                activatedIds: ['q_0'],
                usage: { requestCount: 1, totalInputTokens: 12 },
            };
        },
        maxScanDepth: overrides.maxScanDepth ?? 1000,
        onError: overrides.onError ?? null,
        onOutcome: overrides.onOutcome ?? null,
    });

    return { client, settings, wiSettings, calls };
}

describe('decision-client settings surface', () => {
    it('returns an isolated non-secret copy and logs only when debug is enabled', () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            const { client, settings } = createHarness({ settings: { apiKey: 'secret-leak', debug: false } });
            const copy = client.getDecisionSettings();
            assert.deepEqual(Object.keys(copy).sort(), Object.keys(DEFAULT_SETTINGS).sort());
            assert.equal(Object.hasOwn(copy, 'apiKey'), false);
            copy.activationThreshold = 0.01;
            assert.equal(settings.activationThreshold, DEFAULT_SETTINGS.activationThreshold);
            assert.equal(logs.length, 0);

            settings.debug = true;
            client.readPublicSettings();
            assert.equal(logs.length, 0);

            client.getDecisionSettings();
            assert.equal(logs.length, 1);
            assert.equal(logs[0][0], '[Decision][Debug] Call: getDecisionSettings');
        } finally {
            console.log = origLog;
        }
    });

    it('applies valid patches, skips persistence on unrecognized patches, and safely projects debug logs', () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            const { client, settings, calls } = createHarness({ settings: { debug: false } });
            client.setDecisionSettings({ unknownKey: 123, apiKey: 'secret' });
            assert.equal(calls.save, 0);
            assert.equal(calls.sync, 0);

            client.setDecisionSettings({ debug: true, scanDepth: 6, apiKey: 'secret' });
            assert.equal(settings.debug, true);
            assert.equal(settings.scanDepth, 6);
            assert.equal(calls.save, 1);
            assert.equal(calls.sync, 1);
            assert.equal(logs.length, 1);
            assert.equal(logs[0][0], '[Decision][Debug] Call: setDecisionSettings');
            assert.deepEqual(logs[0][1].explicit.patch, { debug: true, scanDepth: 6 });

            client.updateSettings({ scanDepth: 2 });
            assert.equal(calls.save, 2);
            assert.equal(calls.sync, 2);
            assert.equal(logs.length, 1);
        } finally {
            console.log = origLog;
        }
    });
});

describe('decision-client buildDefaultInput', () => {
    it('excludes hidden messages, passes bottom-up depth to applyChatRegex, and honors scanDepth override', async () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            const { client, calls } = createHarness({
                settings: { debug: true, scanDepth: null },
                wiSettings: { world_info_depth: 2 },
                applyChatRegex: (text) => text.replace('latest msg', 'latest regexed'),
                collectScanInjections: async () => [
                    { key: 'custom', text: 'SCAN_INJ', position: 2, depth: 0, role: 0 },
                ],
            });

            const input = await client.buildDefaultInput();
            assert.equal(input, 'SCAN_INJ\n\nassistant: assistant msg\n\nuser: latest regexed');
            assert.deepEqual(calls.regex.map(c => [c.text, c.isUser, c.depth]), [
                ['old msg', true, 2],
                ['assistant msg', false, 1],
                ['latest msg', true, 0],
            ]);
            assert.equal(logs.length, 1);
            assert.equal(logs[0][0], '[Decision][Debug] Call: buildDefaultInput');
            assert.equal(logs[0][1].effective.effectiveScanDepth, 2);

            const overrideInput = await client.buildDefaultInput({ scanDepth: 1 });
            assert.equal(overrideInput, 'SCAN_INJ\n\nuser: latest regexed');

            await assert.rejects(() => client.buildDefaultInput({ scanDepth: 'invalid' }), RangeError);
        } finally {
            console.log = origLog;
        }
    });
});

describe('decision-client decide* orchestration', () => {
    it('short-circuits empty questions without calling evaluateDecisions', async () => {
        const { client, calls } = createHarness();
        for (const empty of [null, undefined, '   ', [], {}]) {
            const outcome = await client.decide(empty);
            assert.deepEqual(outcome.results, {});
            assert.deepEqual(outcome.activatedIds, []);
            assert.equal(outcome.input, '');
        }
        assert.equal(calls.evaluate.length, 0);
    });

    it('forwards per-call overrides without mutating settings and emits a single Call: log per helper', async () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            const { client, settings, calls } = createHarness({
                settings: {
                    debug: true,
                    activationThreshold: 0.5,
                    confidenceThreshold: 0.2,
                    scanDepth: 3,
                    maxContextLength: null,
                    questionContextReserve: null,
                    maxQuestionsPerRequest: null,
                },
                evaluateDecisions: async (batch) => {
                    const q = batch.questions;
                    if (q.type === 'choice') {
                        return {
                            results: { q_0: { type: 'choice', choice: 'a', probabilities: { a: 0.9 }, confidence: 0.8, meetsConfidence: true, activated: true, raw: { choice: 'a' } } },
                            items: [{ id: 'q_0', activated: true }],
                            activatedIds: ['q_0'],
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    if (q.type === 'score') {
                        return {
                            results: { q_0: { type: 'score', score: 1, probabilities: { high: 0.9 }, legend: ['low', 'high'], confidence: 0.7, meetsConfidence: true, activated: true, raw: { score: 1 } } },
                            items: [{ id: 'q_0', activated: true }],
                            activatedIds: ['q_0'],
                            usage: { requestCount: 1, totalInputTokens: 10 },
                        };
                    }
                    return {
                        results: { q_0: { type: 'noul', noul: 0.85, confidence: 0.9, activated: true, raw: { noul: 0.85 } } },
                        items: [{ id: 'q_0', activated: true }],
                        activatedIds: ['q_0'],
                        usage: { requestCount: 1, totalInputTokens: 10 },
                    };
                },
            });

            const noulRes = await client.decideNoul('Relevant?', {
                input: 'custom ctx',
                criteria: { true: 'yes', false: 'no' },
                activationThreshold: 0.8,
                maxContextLength: 2048,
                questionContextReserve: 512,
                maxQuestionsPerRequest: 10,
            });
            assert.equal(noulRes.noul, 0.85);
            assert.equal(noulRes.activated, true);
            assert.deepEqual(calls.evaluate[0].batch.questions.criteria, { true: 'yes', false: 'no' });
            assert.equal(calls.evaluate[0].options.configs.length, 1);
            assert.equal(calls.evaluate[0].options.maxContextLength, 2048);
            assert.equal(calls.evaluate[0].options.questionContextReserve, 512);
            assert.equal(calls.evaluate[0].options.maxQuestionsPerRequest, 10);
            assert.equal(settings.activationThreshold, 0.5);
            assert.equal(settings.apis[0].maxContextLength, null);

            const choiceRes = await client.decideChoice('Pick', ['a', 'b']);
            assert.equal(choiceRes.choice, 'a');
            assert.match(choiceRes.input, /latest msg/);
            assert.equal(calls.evaluate[1].options.maxContextLength, undefined);
            assert.equal(calls.evaluate[1].options.questionContextReserve, undefined);
            assert.equal(calls.evaluate[1].options.maxQuestionsPerRequest, undefined);

            const scoreRes = await client.decideScore('Rate', ['low', 'high'], { input: 'ctx' });
            assert.equal(scoreRes.score, 1);

            await client.runDecide('Silent internal call', { input: 'ctx' });

            const callLogs = logs.filter(args => String(args[0]).startsWith('[Decision][Debug] Call:'));
            assert.deepEqual(callLogs.map(args => args[0]), [
                '[Decision][Debug] Call: decideNoul',
                '[Decision][Debug] Call: decideChoice',
                '[Decision][Debug] Call: decideScore',
            ]);
        } finally {
            console.log = origLog;
        }
    });

    it('reports errors with exact public source names, re-throws, and skips intentional aborts', async () => {
        const reported = [];
        const onError = (source, error) => reported.push({ source, message: error.message });

        const { client } = createHarness({
            onError,
            collectScanInjections: async () => { throw new Error('inject fail'); },
            evaluateDecisions: async () => { throw new Error('eval fail'); },
        });

        assert.throws(() => client.setDecisionSettings({ activationThreshold: 'bad' }), /activationThreshold/);
        await assert.rejects(() => client.buildDefaultInput(), /inject fail/);
        await assert.rejects(() => client.decide('Q', { input: 'ctx' }), /eval fail/);
        await assert.rejects(() => client.decideNoul('Q', { input: 'ctx' }), /eval fail/);
        await assert.rejects(() => client.decideChoice('Q', ['a', 'b'], { input: 'ctx' }), /eval fail/);
        await assert.rejects(() => client.decideScore('Q', ['low', 'high'], { input: 'ctx' }), /eval fail/);

        // Synchronous getDecisionSettings error
        const getErrClient = createDecisionClient({
            getSettings: () => { throw new Error('read fail'); },
            getWorldInfoSettings: () => ({}),
            getChat: () => [],
            applyChatRegex: text => text,
            collectScanInjections: async () => [],
            getAuthorsNoteContext: () => ({ active: false }),
            saveSettingsDebounced: () => {},
            syncSettingsUi: () => {},
            onError,
        });
        assert.throws(() => getErrClient.getDecisionSettings(), /read fail/);

        assert.deepEqual(reported.map(r => r.source), [
            'Decision.setDecisionSettings',
            'Decision.buildDefaultInput',
            'Decision.decide',
            'Decision.decideNoul',
            'Decision.decideChoice',
            'Decision.decideScore',
            'Decision.getDecisionSettings',
        ]);

        // Intentional AbortSignal cancellation must not trigger onError
        const controller = new AbortController();
        controller.abort(new DOMException('Cancelled', 'AbortError'));
        const beforeAbortCount = reported.length;
        await assert.rejects(() => client.decide('Q', { input: 'ctx', signal: controller.signal }));
        await assert.rejects(() => client.decideNoul('Q', { input: 'ctx', signal: controller.signal }));
        await assert.rejects(() => client.decideChoice('Q', ['a', 'b'], { input: 'ctx', signal: controller.signal }));
        await assert.rejects(() => client.decideScore('Q', ['low', 'high'], { input: 'ctx', signal: controller.signal }));
        assert.equal(reported.length, beforeAbortCount);
    });

    it('emits onOutcome once per public decide* call without leaking errors onto public return objects', async () => {
        const outcomes = [];
        let callIndex = 0;
        const { client } = createHarness({
            onOutcome: (source, outcome) => outcomes.push({ source, ...outcome }),
            evaluateDecisions: async () => {
                callIndex++;
                return {
                    results: { q_0: { type: 'noul', noul: 0.9, confidence: 0.8, activated: true, raw: { noul: 0.9 } } },
                    items: [{ id: 'q_0', activated: true }],
                    activatedIds: ['q_0'],
                    usage: { requestCount: 1, totalInputTokens: 12 },
                    errors: callIndex === 2 ? [{ status: 429, keyId: 'k1', message: 'HTTP 429: limit' }] : [],
                };
            },
        });

        client.getDecisionSettings();
        await client.decide('');
        assert.equal(outcomes.length, 0);

        const decideRes = await client.decide('Q1', { input: 'ctx' });
        assert.equal(Object.hasOwn(decideRes, 'errors'), false);
        const noulRes = await client.decideNoul('Q2', { input: 'ctx' });
        assert.equal(noulRes.activated, true);

        assert.equal(outcomes.length, 2);
        assert.equal(outcomes[0].source, 'Decision.decide');
        assert.equal(outcomes[0].level, 'success');
        assert.equal(outcomes[0].summary, '1/1 activated');
        assert.equal(outcomes[1].source, 'Decision.decideNoul');
        assert.equal(outcomes[1].level, 'warning');
        assert.equal(outcomes[1].errors.length, 1);
    });
});

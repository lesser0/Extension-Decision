import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_SETTINGS,
    OVERRIDABLE_SETTING_KEYS,
    getSettingBounds,
    parseStrictSettingValue,
    readSettings,
    projectPublicSettings,
    projectSettingsPatch,
    applySettingsPatch,
    applyUiSetting,
    cleanSettings,
    resolveEffectiveOptions,
    resolveThresholds,
    isClearToken,
} from '../settings.js';

describe('settings persistence & projection', () => {
    it('initializes defaults, backfills missing keys, and reuses the live reference', () => {
        const bag = {};
        const created = readSettings(bag);
        assert.deepEqual(created, DEFAULT_SETTINGS);
        assert.strictEqual(readSettings(bag), created);

        const partial = { decision: { worldInfoEnabled: false, customUnknown: 'keep' } };
        const backfilled = readSettings(partial);
        assert.strictEqual(backfilled, partial.decision);
        assert.equal(backfilled.worldInfoEnabled, false);
        assert.equal(backfilled.activationThreshold, DEFAULT_SETTINGS.activationThreshold);
        assert.equal(backfilled.showErrorToasts, true);
        assert.equal(backfilled.customUnknown, 'keep');
    });

    it('projects only whitelisted non-secret fields', () => {
        const pub = projectPublicSettings({
            ...DEFAULT_SETTINGS,
            apiKey: 'secret-value',
            extraToken: 'should-not-leak',
        });
        assert.deepEqual(Object.keys(pub).sort(), Object.keys(DEFAULT_SETTINGS).sort());
        assert.equal(Object.hasOwn(pub, 'apiKey'), false);
        assert.equal(Object.hasOwn(pub, 'extraToken'), false);
    });

    it('projects only patchable non-undefined fields for debug logging', () => {
        const projected = projectSettingsPatch({
            worldInfoEnabled: false,
            maxContextLength: 32000,
            questionContextReserve: 8000,
            maxQuestionsPerRequest: 200,
            activationThreshold: 0.7,
            confidenceThreshold: null,
            scanDepth: 4,
            maxRecursionDepth: undefined,
            showErrorToasts: false,
            debug: true,
            apiKey: 'secret-value',
            secret: 'other-secret',
            apiFormat: 'openai',
            apiEndpoint: 'https://example.test',
            unknownField: 123,
        });
        assert.deepEqual(projected, {
            worldInfoEnabled: false,
            maxContextLength: 32000,
            questionContextReserve: 8000,
            maxQuestionsPerRequest: 200,
            activationThreshold: 0.7,
            confidenceThreshold: null,
            scanDepth: 4,
            showErrorToasts: false,
            debug: true,
        });
        assert.deepEqual(projectSettingsPatch(null), {});
        assert.deepEqual(projectSettingsPatch(undefined), {});
        assert.deepEqual(projectSettingsPatch('bad'), {});
    });

    it('applies valid patches, ignores unknown or non-programmatic fields, and rejects invalid values', () => {
        const settings = { ...DEFAULT_SETTINGS };
        assert.equal(applySettingsPatch(settings, { enabled: false, apiEndpoint: 'https://x.test', apiKey: 'k' }), false);
        assert.equal(settings.worldInfoEnabled, true);
        assert.equal(settings.apiEndpoint, '');

        const changed = applySettingsPatch(settings, {
            worldInfoEnabled: false,
            maxContextLength: 500,
            questionContextReserve: 10,
            maxQuestionsPerRequest: 99999,
            activationThreshold: 1.4,
            confidenceThreshold: '0.65',
            scanDepth: 12.9,
            maxRecursionDepth: 150,
        }, { maxScanDepth: 1000 });
        assert.equal(changed, true);
        assert.equal(settings.worldInfoEnabled, false);
        assert.equal(settings.maxContextLength, getSettingBounds('maxContextLength').min);
        assert.equal(settings.questionContextReserve, getSettingBounds('questionContextReserve').min);
        assert.equal(settings.maxQuestionsPerRequest, getSettingBounds('maxQuestionsPerRequest').max);
        assert.equal(settings.activationThreshold, 1);
        assert.equal(settings.confidenceThreshold, 0.65);
        assert.equal(settings.scanDepth, 12);
        assert.equal(settings.maxRecursionDepth, getSettingBounds('maxRecursionDepth').max);
        assert.equal(settings.debug, false);

        const debugChanged = applySettingsPatch(settings, { debug: true });
        assert.equal(debugChanged, true);
        assert.equal(settings.debug, true);

        applySettingsPatch(settings, {
            maxContextLength: null,
            questionContextReserve: '',
            maxQuestionsPerRequest: '',
            confidenceThreshold: '',
            scanDepth: null,
            maxRecursionDepth: '   ',
        });
        assert.equal(settings.maxContextLength, null);
        assert.equal(settings.questionContextReserve, null);
        assert.equal(settings.maxQuestionsPerRequest, null);
        assert.equal(settings.confidenceThreshold, null);
        assert.equal(settings.scanDepth, null);
        assert.equal(settings.maxRecursionDepth, null);

        assert.throws(() => applySettingsPatch(settings, null), TypeError);
        assert.throws(() => applySettingsPatch(settings, { activationThreshold: '' }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { activationThreshold: false }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { confidenceThreshold: true }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { confidenceThreshold: Infinity }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { scanDepth: 'abc' }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { maxContextLength: 'abc' }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { questionContextReserve: 'abc' }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { maxQuestionsPerRequest: true }), RangeError);
    });

    it('resolves per-call overrides without mutating saved settings and cleans storage', () => {
        const bag = {};
        const settings = readSettings(bag);
        const effective = resolveEffectiveOptions(settings, {
            maxContextLength: 20000,
            questionContextReserve: 4096,
            maxQuestionsPerRequest: 250,
            activationThreshold: 0.8,
            confidenceThreshold: 0.9,
            scanDepth: 5,
            maxRecursionDepth: 0,
        }, { maxScanDepth: 1000 });

        assert.deepEqual(effective, {
            maxContextLength: 20000,
            questionContextReserve: 4096,
            maxQuestionsPerRequest: 250,
            activationThreshold: 0.8,
            confidenceThreshold: 0.9,
            scanDepth: 5,
            maxRecursionDepth: 0,
        });
        assert.deepEqual(settings, DEFAULT_SETTINGS);

        cleanSettings(bag);
        assert.equal(Object.hasOwn(bag, 'decision'), false);
    });
});

describe('applyUiSetting, resolveThresholds, and strict parsers', () => {
    it('coerces UI fields, syncs format auth mode, and rejects unknown fields', () => {
        const settings = { ...DEFAULT_SETTINGS };

        assert.equal(applyUiSetting(settings, 'worldInfoEnabled', 0), false);
        assert.equal(applyUiSetting(settings, 'apiFormat', 'jev'), 'jev');
        assert.equal(settings.authMode, 'bearer');
        assert.equal(applyUiSetting(settings, 'apiFormat', 'unknown'), 'gemini');
        assert.equal(settings.authMode, 'x-goog-api-key');
        assert.equal(applyUiSetting(settings, 'apiEndpoint', '  https://example.test  '), 'https://example.test');
        assert.equal(applyUiSetting(settings, 'model', '  custom-model  '), 'custom-model');
        assert.equal(applyUiSetting(settings, 'authMode', 'bearer'), 'bearer');
        assert.equal(applyUiSetting(settings, 'authMode', 'invalid'), 'x-goog-api-key');

        assert.equal(applyUiSetting(settings, 'maxContextLength', ''), null);
        assert.equal(applyUiSetting(settings, 'maxContextLength', '500'), getSettingBounds('maxContextLength').min);
        assert.equal(applyUiSetting(settings, 'maxContextLength', 9999999), getSettingBounds('maxContextLength').max);
        assert.equal(applyUiSetting(settings, 'maxContextLength', '40000.9'), 40000);

        assert.equal(applyUiSetting(settings, 'questionContextReserve', ''), null);
        assert.equal(applyUiSetting(settings, 'questionContextReserve', '10'), getSettingBounds('questionContextReserve').min);
        assert.equal(applyUiSetting(settings, 'questionContextReserve', 9999999), getSettingBounds('questionContextReserve').max);
        assert.equal(applyUiSetting(settings, 'questionContextReserve', '8192.8'), 8192);

        assert.equal(applyUiSetting(settings, 'maxQuestionsPerRequest', ''), null);
        assert.equal(applyUiSetting(settings, 'maxQuestionsPerRequest', '0'), getSettingBounds('maxQuestionsPerRequest').min);
        assert.equal(applyUiSetting(settings, 'maxQuestionsPerRequest', 50000), getSettingBounds('maxQuestionsPerRequest').max);
        assert.equal(applyUiSetting(settings, 'maxQuestionsPerRequest', '120.7'), 120);

        assert.equal(applyUiSetting(settings, 'activationThreshold', ''), 0.5);
        assert.equal(applyUiSetting(settings, 'activationThreshold', 'abc'), 0.5);
        assert.equal(applyUiSetting(settings, 'activationThreshold', -0.2), 0);
        assert.equal(applyUiSetting(settings, 'activationThreshold', 1.7), 1);

        assert.equal(applyUiSetting(settings, 'confidenceThreshold', ''), null);
        assert.equal(applyUiSetting(settings, 'confidenceThreshold', 'NaN'), null);
        assert.equal(applyUiSetting(settings, 'confidenceThreshold', 1.2), 1);

        assert.equal(applyUiSetting(settings, 'scanDepth', '', { maxScanDepth: 100 }), null);
        assert.equal(applyUiSetting(settings, 'scanDepth', '9.8', { maxScanDepth: 100 }), 9);
        assert.equal(applyUiSetting(settings, 'scanDepth', 500, { maxScanDepth: 100 }), 100);
        assert.equal(applyUiSetting(settings, 'scanDepth', -5, { maxScanDepth: 100 }), 0);

        assert.equal(applyUiSetting(settings, 'maxRecursionDepth', ''), null);
        assert.equal(applyUiSetting(settings, 'maxRecursionDepth', 250), getSettingBounds('maxRecursionDepth').max);
        assert.equal(applyUiSetting(settings, 'showErrorToasts', 0), false);
        assert.equal(applyUiSetting(settings, 'showErrorToasts', 1), true);
        assert.equal(applyUiSetting(settings, 'debug', 1), true);
        assert.equal(applyUiSetting(settings, 'debug', 0), false);

        assert.throws(() => applyUiSetting(settings, 'apiKey', 'secret'), RangeError);
    });

    it('clamps evaluation thresholds via resolveThresholds with safe fallbacks', () => {
        assert.deepEqual(resolveThresholds({}), {
            activationThreshold: DEFAULT_SETTINGS.activationThreshold,
            confidenceThreshold: null,
        });
        assert.deepEqual(resolveThresholds({ activationThreshold: 1.8, confidenceThreshold: -0.3 }), {
            activationThreshold: 1,
            confidenceThreshold: 0,
        });
        assert.deepEqual(resolveThresholds({ activationThreshold: 'oops', confidenceThreshold: '0.7' }), {
            activationThreshold: 0.5,
            confidenceThreshold: 0.7,
        });
    });

    it('strictly validates setting values and bounds through the schema interface', () => {
        assert.equal(OVERRIDABLE_SETTING_KEYS.length, 7);
        assert.equal(getSettingBounds('apiEndpoint'), null);
        assert.deepEqual(getSettingBounds('scanDepth', { maxScanDepth: 250 }), { min: 0, max: 250 });

        assert.equal(parseStrictSettingValue('activationThreshold', '0.5'), 0.5);
        assert.equal(parseStrictSettingValue('activationThreshold', ''), null);
        assert.equal(parseStrictSettingValue('activationThreshold', '1.1'), null);
        assert.equal(parseStrictSettingValue('confidenceThreshold', '-0.1'), null);

        assert.equal(parseStrictSettingValue('scanDepth', '0', { maxScanDepth: 100 }), 0);
        assert.equal(parseStrictSettingValue('scanDepth', '100', { maxScanDepth: 100 }), 100);
        assert.equal(parseStrictSettingValue('scanDepth', '10.5', { maxScanDepth: 100 }), null);
        assert.equal(parseStrictSettingValue('scanDepth', '101', { maxScanDepth: 100 }), null);
        assert.equal(parseStrictSettingValue('scanDepth', '', { maxScanDepth: 100 }), null);
        assert.equal(parseStrictSettingValue('maxContextLength', '1023'), null);
        assert.equal(parseStrictSettingValue('maxContextLength', '1024'), 1024);
        assert.equal(parseStrictSettingValue('questionContextReserve', '63'), null);
        assert.equal(parseStrictSettingValue('questionContextReserve', '64'), 64);

        const base = { ...DEFAULT_SETTINGS };
        assert.equal(resolveEffectiveOptions(base, { scanDepth: null }).scanDepth, null);
        assert.throws(() => resolveEffectiveOptions(base, { scanDepth: 'nope' }), RangeError);

        assert.equal(isClearToken(' NONE '), true);
        assert.equal(isClearToken('clear'), true);
        assert.equal(isClearToken('null'), true);
        assert.equal(isClearToken('0'), false);
    });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_SETTINGS,
    DEFAULT_API_ENTRY,
    OVERRIDABLE_SETTING_KEYS,
    getSettingBounds,
    parseStrictSettingValue,
    readSettings,
    projectPublicSettings,
    projectSettingsPatch,
    applySettingsPatch,
    applyUiSetting,
    applyApiUiSetting,
    createApiEntry,
    normalizeApiEntry,
    getEnabledApiEntries,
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
            apis: [],
            unknownField: 123,
        });
        assert.deepEqual(projected, {
            worldInfoEnabled: false,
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
        const settings = { ...DEFAULT_SETTINGS, apis: [{ ...DEFAULT_API_ENTRY }] };
        assert.equal(
            applySettingsPatch(settings, {
                enabled: false,
                apiEndpoint: 'https://x.test',
                apiKey: 'k',
                maxContextLength: 32000,
                questionContextReserve: 4000,
                maxQuestionsPerRequest: 50,
            }),
            false,
        );
        assert.equal(settings.worldInfoEnabled, true);
        assert.equal(settings.apis[0].apiEndpoint, '');

        const changed = applySettingsPatch(settings, {
            worldInfoEnabled: false,
            activationThreshold: 1.4,
            confidenceThreshold: '0.65',
            scanDepth: 12.9,
            maxRecursionDepth: 150,
        }, { maxScanDepth: 1000 });
        assert.equal(changed, true);
        assert.equal(settings.worldInfoEnabled, false);
        assert.equal(settings.activationThreshold, 1);
        assert.equal(settings.confidenceThreshold, 0.65);
        assert.equal(settings.scanDepth, 12);
        assert.equal(settings.maxRecursionDepth, getSettingBounds('maxRecursionDepth').max);
        assert.equal(settings.debug, false);

        const debugChanged = applySettingsPatch(settings, { debug: true });
        assert.equal(debugChanged, true);
        assert.equal(settings.debug, true);

        applySettingsPatch(settings, {
            confidenceThreshold: '',
            scanDepth: null,
            maxRecursionDepth: '   ',
        });
        assert.equal(settings.confidenceThreshold, null);
        assert.equal(settings.scanDepth, null);
        assert.equal(settings.maxRecursionDepth, null);

        assert.throws(() => applySettingsPatch(settings, null), TypeError);
        assert.throws(() => applySettingsPatch(settings, { activationThreshold: '' }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { activationThreshold: false }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { confidenceThreshold: true }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { confidenceThreshold: Infinity }), RangeError);
        assert.throws(() => applySettingsPatch(settings, { scanDepth: 'abc' }), RangeError);
    });

    it('resolves per-call overrides without mutating saved settings and keeps omitted call-only limits undefined', () => {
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
            activationThreshold: 0.8,
            confidenceThreshold: 0.9,
            scanDepth: 5,
            maxRecursionDepth: 0,
            maxContextLength: 20000,
            questionContextReserve: 4096,
            maxQuestionsPerRequest: 250,
        });

        const omittedLimits = resolveEffectiveOptions(settings, {});
        assert.equal(omittedLimits.maxContextLength, undefined);
        assert.equal(omittedLimits.questionContextReserve, undefined);
        assert.equal(omittedLimits.maxQuestionsPerRequest, undefined);
        assert.throws(() => resolveEffectiveOptions(settings, { maxContextLength: 'abc' }), RangeError);
        assert.throws(() => resolveEffectiveOptions(settings, { questionContextReserve: 'abc' }), RangeError);
        assert.throws(() => resolveEffectiveOptions(settings, { maxQuestionsPerRequest: true }), RangeError);

        assert.deepEqual(settings, DEFAULT_SETTINGS);

        cleanSettings(bag);
        assert.equal(Object.hasOwn(bag, 'decision'), false);
    });

    it('migrates legacy single-API fields into apis[0] and preserves explicit empty apis arrays', () => {
        const legacyBag = {
            decision: {
                apiFormat: 'jev',
                apiEndpoint: 'https://legacy.example/v1',
                model: 'jev-custom',
                authMode: 'bearer',
                maxContextLength: 40000,
                questionContextReserve: 6000,
                maxQuestionsPerRequest: 300,
                activationThreshold: 0.6,
                customUnknown: 'keep',
            },
        };
        const migrated = readSettings(legacyBag);
        assert.equal(Array.isArray(migrated.apis), true);
        assert.equal(migrated.apis.length, 1);
        assert.deepEqual(migrated.apis[0], {
            id: 'default',
            name: '',
            enabled: true,
            apiFormat: 'jev',
            apiEndpoint: 'https://legacy.example/v1',
            model: 'jev-custom',
            authMode: 'bearer',
            maxContextLength: 40000,
            questionContextReserve: 6000,
            maxQuestionsPerRequest: 300,
        });
        assert.equal(Object.hasOwn(migrated, 'apiFormat'), false);
        assert.equal(Object.hasOwn(migrated, 'apiEndpoint'), false);
        assert.equal(Object.hasOwn(migrated, 'model'), false);
        assert.equal(Object.hasOwn(migrated, 'authMode'), false);
        assert.equal(Object.hasOwn(migrated, 'maxContextLength'), false);
        assert.equal(Object.hasOwn(migrated, 'questionContextReserve'), false);
        assert.equal(Object.hasOwn(migrated, 'maxQuestionsPerRequest'), false);
        assert.equal(migrated.activationThreshold, 0.6);
        assert.equal(migrated.customUnknown, 'keep');

        const emptyBag = { decision: { apis: [] } };
        assert.deepEqual(readSettings(emptyBag).apis, []);

        const dupBag = {
            decision: {
                apis: [
                    { id: 'dup', name: 'One', apiKey: 'leak' },
                    { id: 'dup', name: 'Two', enabled: false },
                ],
            },
        };
        const normalized = readSettings(dupBag);
        assert.equal(normalized.apis[0].id, 'dup');
        assert.equal(normalized.apis[1].id, 'dup_2');
        assert.equal(Object.hasOwn(normalized.apis[0], 'apiKey'), false);
        assert.equal(getEnabledApiEntries(normalized).length, 1);
    });
});

describe('applyUiSetting, applyApiUiSetting, resolveThresholds, and strict parsers', () => {
    it('coerces top-level and per-API UI fields, syncs format auth mode, and rejects unknown fields', () => {
        const settings = { ...DEFAULT_SETTINGS, apis: [createApiEntry({ id: 'a1' })] };
        const apiEntry = settings.apis[0];

        assert.equal(applyUiSetting(settings, 'worldInfoEnabled', 0), false);
        assert.equal(applyApiUiSetting(apiEntry, 'name', '  Backup API  '), 'Backup API');
        assert.equal(applyApiUiSetting(apiEntry, 'enabled', 0), false);
        assert.equal(applyApiUiSetting(apiEntry, 'apiFormat', 'jev'), 'jev');
        assert.equal(apiEntry.authMode, 'bearer');
        assert.equal(applyApiUiSetting(apiEntry, 'apiFormat', 'unknown'), 'gemini');
        assert.equal(apiEntry.authMode, 'x-goog-api-key');
        assert.equal(applyApiUiSetting(apiEntry, 'apiEndpoint', '  https://example.test  '), 'https://example.test');
        assert.equal(applyApiUiSetting(apiEntry, 'model', '  custom-model  '), 'custom-model');
        assert.equal(applyApiUiSetting(apiEntry, 'authMode', 'bearer'), 'bearer');
        assert.equal(applyApiUiSetting(apiEntry, 'authMode', 'invalid'), 'x-goog-api-key');

        assert.equal(applyApiUiSetting(apiEntry, 'maxContextLength', ''), null);
        assert.equal(applyApiUiSetting(apiEntry, 'maxContextLength', '500'), getSettingBounds('maxContextLength').min);
        assert.equal(applyApiUiSetting(apiEntry, 'maxContextLength', 9999999), getSettingBounds('maxContextLength').max);
        assert.equal(applyApiUiSetting(apiEntry, 'maxContextLength', '40000.9'), 40000);

        assert.equal(applyApiUiSetting(apiEntry, 'questionContextReserve', ''), null);
        assert.equal(applyApiUiSetting(apiEntry, 'questionContextReserve', '10'), getSettingBounds('questionContextReserve').min);
        assert.equal(applyApiUiSetting(apiEntry, 'questionContextReserve', 9999999), getSettingBounds('questionContextReserve').max);
        assert.equal(applyApiUiSetting(apiEntry, 'questionContextReserve', '8192.8'), 8192);

        assert.equal(applyApiUiSetting(apiEntry, 'maxQuestionsPerRequest', ''), null);
        assert.equal(applyApiUiSetting(apiEntry, 'maxQuestionsPerRequest', '0'), getSettingBounds('maxQuestionsPerRequest').min);
        assert.equal(applyApiUiSetting(apiEntry, 'maxQuestionsPerRequest', 50000), getSettingBounds('maxQuestionsPerRequest').max);
        assert.equal(applyApiUiSetting(apiEntry, 'maxQuestionsPerRequest', '120.7'), 120);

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

        assert.throws(() => applyUiSetting(settings, 'apiFormat', 'jev'), RangeError);
        assert.throws(() => applyUiSetting(settings, 'apis', []), RangeError);
        assert.throws(() => applyUiSetting(settings, 'apiKey', 'secret'), RangeError);
        assert.throws(() => applyApiUiSetting(apiEntry, 'apiKey', 'secret'), RangeError);
        assert.equal(normalizeApiEntry({ apiKey: 'secret', name: ' x ' }).name, 'x');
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

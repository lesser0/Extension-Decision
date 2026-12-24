import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createCommandHandlers } from '../command-handlers.js';
import { createErrorReporter } from '../decision-api.js';

function makeHarness(initial = {}, overrides = {}) {
    const state = {
        worldInfoEnabled: true,
        activationThreshold: 0.5,
        confidenceThreshold: null,
        scanDepth: null,
        maxRecursionDepth: null,
        ...initial,
    };
    const warnings = [];
    const errors = [];
    const decideCalls = [];

    const handlers = createCommandHandlers({
        getDecisionSettings: () => ({ ...state }),
        setDecisionSettings: (patch) => {
            Object.assign(state, patch);
            return { ...state };
        },
        decide: async (questions, options) => {
            decideCalls.push({ questions, options });
            if (overrides.decide) {
                return overrides.decide(questions, options);
            }
            return {
                results: {
                    q_0: { activated: true, noul: 0.87, choice: 'alpha', score: 2 },
                },
                activatedIds: ['q_0'],
            };
        },
        maxScanDepth: overrides.maxScanDepth ?? 1000,
        notifyWarning: msg => warnings.push(msg),
        notifyError: msg => errors.push(msg),
        ...(overrides.formatObjectReturn ? { formatObjectReturn: overrides.formatObjectReturn } : {}),
    });

    return { handlers, state, warnings, errors, decideCalls };
}

describe('command-handlers setting commands', () => {
    it('handles /decision-wi-enabled read, toggle, booleans, and invalid values', () => {
        const { handlers, state, warnings } = makeHarness({ worldInfoEnabled: true });

        assert.equal(handlers.handleWorldInfoEnabled({}, ''), 'true');
        assert.equal(handlers.handleWorldInfoEnabled({}, 'toggle'), 'false');
        assert.equal(state.worldInfoEnabled, false);

        for (const truthy of ['on', 'true', '1', 'ON']) {
            assert.equal(handlers.handleWorldInfoEnabled({}, truthy), 'true');
            assert.equal(state.worldInfoEnabled, true);
        }
        for (const falsy of ['off', 'false', '0', 'Off']) {
            assert.equal(handlers.handleWorldInfoEnabled({}, falsy), 'false');
            assert.equal(state.worldInfoEnabled, false);
        }

        assert.equal(handlers.handleWorldInfoEnabled({}, 'maybe'), '');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /Invalid boolean value: maybe/);
    });

    it('handles /decision-threshold read, valid update, and strict validation', () => {
        const { handlers, state, warnings } = makeHarness({ activationThreshold: 0.4 });

        assert.equal(handlers.handleThreshold({}, ''), '0.4');
        assert.equal(handlers.handleThreshold({}, '0.75'), '0.75');
        assert.equal(state.activationThreshold, 0.75);

        assert.equal(handlers.handleThreshold({}, '1.2'), '');
        assert.equal(handlers.handleThreshold({}, '-0.1'), '');
        assert.equal(handlers.handleThreshold({}, 'bad'), '');
        assert.equal(warnings.length, 3);
        assert.equal(state.activationThreshold, 0.75);
    });

    it('handles optional /decision-confidence, /decision-scan-depth, and /decision-wi-max-recursion', () => {
        const { handlers, state, warnings } = makeHarness({}, { maxScanDepth: 200 });

        assert.equal(handlers.handleConfidence({}, ''), '');
        assert.equal(handlers.handleConfidence({}, '0.6'), '0.6');
        assert.equal(handlers.handleConfidence({}, ''), '0.6');
        assert.equal(handlers.handleConfidence({}, 'none'), '');
        assert.equal(state.confidenceThreshold, null);
        assert.equal(handlers.handleConfidence({}, '1.5'), '');

        assert.equal(handlers.handleScanDepth({}, ''), '');
        assert.equal(handlers.handleScanDepth({}, '200'), '200');
        assert.equal(handlers.handleScanDepth({}, 'clear'), '');
        assert.equal(state.scanDepth, null);
        assert.equal(handlers.handleScanDepth({}, '201'), '');
        assert.equal(handlers.handleScanDepth({}, '4.5'), '');

        assert.equal(handlers.handleMaxRecursion({}, ''), '');
        assert.equal(handlers.handleMaxRecursion({}, '0'), '0');
        assert.equal(handlers.handleMaxRecursion({}, '100'), '100');
        assert.equal(handlers.handleMaxRecursion({}, 'null'), '');
        assert.equal(state.maxRecursionDepth, null);
        assert.equal(handlers.handleMaxRecursion({}, '101'), '');

        assert.equal(handlers.handleMaxContext({}, ''), '');
        assert.equal(handlers.handleMaxContext({}, '32000'), '32000');
        assert.equal(handlers.handleMaxContext({}, 'clear'), '');
        assert.equal(state.maxContextLength, null);
        assert.equal(handlers.handleMaxContext({}, '500'), '');
        assert.equal(handlers.handleMaxContext({}, '2500000'), '');

        assert.equal(handlers.handleQuestionReserve({}, ''), '');
        assert.equal(handlers.handleQuestionReserve({}, '8192'), '8192');
        assert.equal(handlers.handleQuestionReserve({}, 'clear'), '');
        assert.equal(state.questionContextReserve, null);
        assert.equal(handlers.handleQuestionReserve({}, '63'), '');
        assert.equal(handlers.handleQuestionReserve({}, '2500000'), '');

        assert.equal(handlers.handleMaxQuestions({}, ''), '');
        assert.equal(handlers.handleMaxQuestions({}, '400'), '400');
        assert.equal(handlers.handleMaxQuestions({}, 'none'), '');
        assert.equal(state.maxQuestionsPerRequest, null);
        assert.equal(handlers.handleMaxQuestions({}, '0'), '');
        assert.equal(handlers.handleMaxQuestions({}, '10001'), '');

        assert.equal(warnings.length, 10);
    });
});

describe('command-handlers /decision-decide', () => {
    it('validates question text, JSON payloads, question types, and criteria JSON', async () => {
        const { handlers, warnings, decideCalls } = makeHarness();

        assert.equal(await handlers.handleDecide({}, '   '), '');
        assert.match(warnings.at(-1), /Questions text is required/);

        assert.equal(await handlers.handleDecide({}, '[invalid json]'), '');
        assert.match(warnings.at(-1), /Invalid JSON for questions/);

        assert.equal(await handlers.handleDecide({}, '{"a":"Q1"}'), '{"q_0":{"activated":true,"noul":0.87,"choice":"alpha","score":2}}');
        assert.deepEqual(decideCalls.at(-1).questions, { a: 'Q1' });

        await handlers.handleDecide({}, '["Q1","Q2"]');
        assert.deepEqual(decideCalls.at(-1).questions, ['Q1', 'Q2']);

        assert.equal(await handlers.handleDecide({ type: 'unknown' }, 'Plain Q'), '');
        assert.match(warnings.at(-1), /Invalid question type: unknown/);

        assert.equal(await handlers.handleDecide({ type: 'choice', criteria: '{bad}' }, 'Pick one'), '');
        assert.match(warnings.at(-1), /Invalid JSON for criteria/);

        await handlers.handleDecide({ type: 'predicate' }, 'Yes or no?');
        assert.deepEqual(decideCalls.at(-1).questions, {
            type: 'predicate',
            instructions: 'Yes or no?',
            criteria: undefined,
        });

        await handlers.handleDecide({ type: 'score', criteria: '["low","high"]' }, 'Rate it');
        assert.deepEqual(decideCalls.at(-1).questions, {
            type: 'score',
            instructions: 'Rate it',
            criteria: ['low', 'high'],
        });
    });

    it('parses per-call overrides and short-circuits invalid overrides before calling decide', async () => {
        const { handlers, warnings, decideCalls } = makeHarness();

        await handlers.handleDecide({
            input: 'ctx',
            threshold: '0.8',
            confidence: '0.7',
            scan_depth: '12',
            max_recursion: '3',
            max_context: '40000',
            question_reserve: '8000',
            max_questions: '200',
        }, 'Check');
        assert.deepEqual(decideCalls.at(-1).options, {
            input: 'ctx',
            activationThreshold: 0.8,
            confidenceThreshold: 0.7,
            scanDepth: 12,
            maxRecursionDepth: 3,
            maxContextLength: 40000,
            questionContextReserve: 8000,
            maxQuestionsPerRequest: 200,
        });

        await handlers.handleDecide({
            confidence: 'clear',
            scan_depth: 'none',
            max_recursion: 'null',
            max_context: 'clear',
            question_reserve: 'null',
            max_questions: 'none',
        }, 'Check');
        assert.deepEqual(decideCalls.at(-1).options, {
            confidenceThreshold: null,
            scanDepth: null,
            maxRecursionDepth: null,
            maxContextLength: null,
            questionContextReserve: null,
            maxQuestionsPerRequest: null,
        });

        const callsBefore = decideCalls.length;
        assert.equal(await handlers.handleDecide({ threshold: '2' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ confidence: '-1' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ scan_depth: '1.5' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ max_recursion: '999' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ max_context: '100' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ question_reserve: '10' }, 'Check'), '');
        assert.equal(await handlers.handleDecide({ max_questions: '0' }, 'Check'), '');
        assert.equal(decideCalls.length, callsBefore);
        assert.equal(warnings.length, 7);
    });

    it('dispatches all return formats and handles decide errors cleanly', async () => {
        const { handlers } = makeHarness({}, {
            formatObjectReturn: async (returnType, results) => `${returnType}:${Object.keys(results).join(',')}`,
        });

        assert.equal(await handlers.handleDecide({ return: 'bool' }, 'Q'), 'true');
        assert.equal(await handlers.handleDecide({ return: 'noul' }, 'Q'), '0.87');
        assert.equal(await handlers.handleDecide({ return: 'choice' }, 'Q'), 'alpha');
        assert.equal(await handlers.handleDecide({ return: 'score' }, 'Q'), '2');
        assert.equal(await handlers.handleDecide({ return: 'ids' }, 'Q'), '["q_0"]');
        assert.equal(await handlers.handleDecide({ return: 'object' }, 'Q'), 'object:q_0');

        const failing = makeHarness({}, {
            decide: async () => { throw new Error('network down'); },
        });
        assert.equal(await failing.handlers.handleDecide({}, 'Q'), '');
        assert.equal(failing.errors.length, 1);
        assert.match(failing.errors[0], /network down/);
    });

    it('logs command name, explicit args, inherited settings, and effective params only when debug is true', async () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };

        try {
            const offHarness = makeHarness({ debug: false });
            offHarness.handlers.handleThreshold({}, '0.6');
            await offHarness.handlers.handleDecide({}, 'Q');
            assert.equal(logs.length, 0);

            const onHarness = makeHarness({ debug: true, activationThreshold: 0.4, scanDepth: 8 });
            onHarness.handlers.handleThreshold({}, '0.6');
            await onHarness.handlers.handleDecide({
                scan_depth: '12',
                return: 'bool',
                _scope: {},
                _parserFlags: {},
                _abortController: {},
                _hasUnnamedArgument: true,
            }, 'Check?');

            assert.equal(logs.length, 2);
            assert.equal(logs[0][0], '[Decision][Debug] Slash command: /decision-threshold');
            assert.deepEqual(logs[0][1].explicit, { value: '0.6' });
            assert.equal(logs[0][1].inherited.activationThreshold, 0.4);

            assert.equal(logs[1][0], '[Decision][Debug] Slash command: /decision-decide');
            assert.deepEqual(logs[1][1].explicit.args, { scan_depth: '12', return: 'bool' });
            assert.equal(logs[1][1].explicit.questionsText, 'Check?');
            assert.equal(logs[1][1].inherited.scanDepth, 8);
            assert.equal(logs[1][1].effective.scanDepth, 12);
            assert.equal(logs[1][1].effective.activationThreshold, 0.6);
            assert.equal(logs[1][1].effective.returnType, 'bool');
        } finally {
            console.log = origLog;
        }
    });

    it('catches and reports thrown errors with slash-command source and deduplicates via createErrorReporter', async () => {
        const logs = [];
        const toasts = [];
        const reportError = createErrorReporter({
            logError: (...args) => logs.push(args),
            notifyError: msg => toasts.push(msg),
        });

        const reqError = new Error('HTTP 500: boom');
        reqError.decisionRequest = { status: 500, responseBody: 'boom', keyId: 'k-1', keyIndex: 1, keyCount: 2 };

        const handlers = createCommandHandlers({
            getDecisionSettings: () => ({ worldInfoEnabled: true, activationThreshold: 0.5 }),
            setDecisionSettings: () => { throw new Error('storage failed'); },
            decide: async () => { throw reqError; },
            onError: reportError,
        });

        assert.equal(handlers.handleWorldInfoEnabled({}, 'off'), '');
        assert.equal(handlers.handleThreshold({}, '0.8'), '');
        assert.equal(handlers.handleMaxContext({}, '4096'), '');
        assert.equal(await handlers.handleDecide({}, 'Q'), '');
        assert.equal(reportError('/decision-decide', reqError), false);

        assert.deepEqual(toasts, [
            'Decision (/decision-wi-enabled) failed: storage failed',
            'Decision (/decision-threshold) failed: storage failed',
            'Decision (/decision-max-context) failed: storage failed',
            'Decision (/decision-decide): Request failed: HTTP 500: boom (key ID: k-1)',
        ]);
        assert.equal(logs.length, 4);

        // Fallback without injected onError still includes source label
        const fallbackErrors = [];
        const origErr = console.error;
        console.error = () => {};
        try {
            const fallbackHandlers = createCommandHandlers({
                getDecisionSettings: () => ({ activationThreshold: 0.5 }),
                setDecisionSettings: () => { throw new Error('write fail'); },
                decide: async () => ({ results: {}, activatedIds: [] }),
                notifyError: msg => fallbackErrors.push(msg),
            });
            assert.equal(fallbackHandlers.handleThreshold({}, '0.6'), '');
            assert.deepEqual(fallbackErrors, ['Decision (/decision-threshold) failed: write fail']);
        } finally {
            console.error = origErr;
        }
    });
});

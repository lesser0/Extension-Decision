import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    API_FORMATS,
    AUTH_MODES,
    QUESTION_TYPES,
    FORMAT_DEFAULTS,
    estimateTokens,
    truncateTextToTokenBudget,
    resolveRequestBudget,
    resolveApiConfig,
    resolveApiConfigs,
    resetKeyRotationState,
    getEndpointApiKeyCount,
    hasEndpointApiKey,
    evaluateDecisions,
    evaluateDecisionsOnApi,
    buildAllApisFailedError,
    testDecisionsConnection,
    formatDecisionError,
    formatDecisionBriefError,
    formatDecisionErrorDetails,
    formatDecisionToast,
    createNotificationReporter,
    createErrorReporter,
} from '../decision-api.js';

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return body;
        },
        async text() {
            return typeof body === 'string' ? body : JSON.stringify(body);
        },
    };
}

function createMockTransport(handler, { hasKey = () => true } = {}) {
    const calls = [];
    return {
        calls,
        hasKey,
        async send(request) {
            calls.push(request);
            return handler(request, calls.length - 1);
        },
    };
}

describe('resolveApiConfig & hasEndpointApiKey', () => {
    it('returns format defaults when optional fields are blank', () => {
        const gemini = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI });
        assert.equal(gemini.endpointUrl, FORMAT_DEFAULTS.gemini.endpoint);
        assert.equal(gemini.model, FORMAT_DEFAULTS.gemini.model);
        assert.equal(gemini.authMode, AUTH_MODES.X_GOOG_API_KEY);
        assert.equal(gemini.maxContextLength, 50000);
        assert.equal(gemini.questionContextReserve, 10000);
        assert.equal(gemini.isQuestionContextReserveCustom, false);
        assert.equal(gemini.maxQuestionsPerRequest, 1000);
        assert.equal(gemini.isEndpointValid, true);
        assert.equal(gemini.host, 'generativelanguage.googleapis.com');

        const customGemini = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, questionContextReserve: 16000 });
        assert.equal(customGemini.questionContextReserve, 16000);
        assert.equal(customGemini.isQuestionContextReserveCustom, true);

        const clampedLow = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, questionContextReserve: 10 });
        assert.equal(clampedLow.questionContextReserve, 64);
        assert.equal(clampedLow.isQuestionContextReserveCustom, true);

        const jev = resolveApiConfig({ apiFormat: API_FORMATS.JEV });
        assert.equal(jev.endpointUrl, FORMAT_DEFAULTS.jev.endpoint);
        assert.equal(jev.isEndpointEmpty, false);
        assert.equal(jev.isEndpointValid, true);
        assert.equal(jev.authMode, AUTH_MODES.BEARER);
        assert.equal(jev.maxContextLength, 64000);
        assert.equal(jev.maxPerQuestionContext, 32000);
        assert.equal(jev.questionContextReserve, 10000);
        assert.equal(jev.isQuestionContextReserveCustom, false);
        assert.equal(jev.maxQuestionsPerRequest, 1000);

        const jevLong = resolveApiConfig({ apiFormat: API_FORMATS.JEV, maxContextLength: 100000 });
        assert.equal(jevLong.maxContextLength, 100000);
        assert.equal(jevLong.maxPerQuestionContext, 100000);

        const openai = resolveApiConfig({ apiFormat: API_FORMATS.OPENAI });
        assert.equal(openai.endpointUrl, FORMAT_DEFAULTS.openai.endpoint);
        assert.equal(openai.model, FORMAT_DEFAULTS.openai.model);
        assert.equal(openai.authMode, AUTH_MODES.BEARER);
        assert.equal(openai.maxContextLength, 128000);
        assert.equal(openai.questionContextReserve, 20000);
        assert.equal(openai.isQuestionContextReserveCustom, false);
        assert.equal(openai.maxQuestionsPerRequest, 400);

        const custom = resolveApiConfig({
            apiFormat: API_FORMATS.GEMINI,
            maxContextLength: 500,
            maxQuestionsPerRequest: 99999,
        });
        assert.equal(custom.maxContextLength, 1024);
        assert.equal(custom.maxQuestionsPerRequest, 10000);
    });

    it('rejects non-http(s) URLs and URLs with embedded credentials', () => {
        assert.equal(resolveApiConfig({ apiEndpoint: 'ftp://example.com/decisions' }).isEndpointValid, false);
        assert.equal(resolveApiConfig({ apiEndpoint: 'https://user:pass@example.com/decisions' }).isEndpointValid, false);
        assert.equal(resolveApiConfig({ apiEndpoint: 'not a url' }).isEndpointValid, false);
    });

    it('checks API key presence through injected transport', () => {
        const transport = createMockTransport(() => jsonResponse({}), {
            hasKey: url => url.startsWith('https://allowed.example/'),
        });
        assert.equal(hasEndpointApiKey('https://allowed.example/v1/decisions', transport), true);
        assert.equal(hasEndpointApiKey('https://blocked.example/v1/decisions', transport), false);
        assert.equal(hasEndpointApiKey('ftp://allowed.example/v1/decisions', transport), false);
    });
});

describe('wire formats (Gemini, Jev, OpenAI)', () => {
    it('encodes and decodes Gemini noul, choice, and score questions', async () => {
        const transport = createMockTransport(() => jsonResponse({
            answers: {
                q_noul: { type: 'noul', noul: 0.82, confidence: 0.91 },
                q_choice: {
                    type: 'choice',
                    choice: 'fight',
                    probabilities: { fight: 0.7, flee: 0.3 },
                    confidence: 0.75,
                },
                q_score: {
                    type: 'score',
                    score: 2,
                    probabilities: { low: 0.1, mid: 0.2, high: 0.7 },
                    legend: ['low', 'mid', 'high'],
                    confidence: 0.8,
                },
            },
            usage: { total_input_tokens: 123, total_output_tokens: 0 },
        }));

        const outcome = await evaluateDecisions(
            {
                input: 'The dragon lands nearby.',
                questions: [
                    { id: 'q_noul', type: QUESTION_TYPES.NOUL, instructions: 'Is danger present?' },
                    {
                        id: 'q_choice',
                        type: QUESTION_TYPES.CHOICE,
                        instructions: 'Best action?',
                        criteria: { fight: 'Engage', flee: 'Run away' },
                    },
                    {
                        id: 'q_score',
                        type: QUESTION_TYPES.SCORE,
                        instructions: 'Threat level?',
                        criteria: ['low', 'mid', 'high'],
                    },
                ],
            },
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                activationThreshold: 0.5,
                transport,
            },
        );

        assert.equal(transport.calls.length, 1);
        const req = transport.calls[0];
        assert.deepEqual(req.auth, { mode: 'header', name: 'x-goog-api-key' });
        assert.equal(req.body.input, 'The dragon lands nearby.');
        assert.equal(req.body.questions.q_noul.type, 'noul');
        assert.deepEqual(req.body.questions.q_choice.criteria, { fight: 'Engage', flee: 'Run away' });
        assert.deepEqual(req.body.questions.q_score.criteria, ['low', 'mid', 'high']);

        assert.equal(outcome.results.q_noul.activated, true);
        assert.equal(outcome.results.q_noul.noul, 0.82);
        assert.equal(Object.hasOwn(outcome.results.q_noul, 'score'), false);
        assert.equal(outcome.results.q_choice.choice, 'fight');
        assert.equal(outcome.results.q_choice.activated, true);
        assert.equal(outcome.results.q_score.score, 2);
        assert.deepEqual(outcome.results.q_score.legend, ['low', 'mid', 'high']);
        assert.deepEqual(outcome.activatedIds, ['q_noul', 'q_choice', 'q_score']);
        assert.deepEqual(outcome.usage, { requestCount: 1, totalInputTokens: 123 });
    });

    it('normalizes Gemini index-keyed score legend objects and treats empty legends as null', async () => {
        const rawLegend = { '2': 'high', '0': 'low', '1': 'mid', '10': 'extreme' };
        const transport = createMockTransport(() => jsonResponse({
            answers: {
                q_obj: { type: 'score', score: 1.5, legend: rawLegend, confidence: 0.9 },
                q_empty_obj: { type: 'score', score: 0, legend: {}, confidence: 0.5 },
                q_empty_arr: { type: 'score', score: 0, legend: [], confidence: 0.5 },
            },
        }));

        const outcome = await evaluateDecisions(
            {
                input: 'Check severity.',
                questions: [
                    { id: 'q_obj', type: QUESTION_TYPES.SCORE, instructions: 'Severity?', criteria: ['low', 'mid', 'high', 'extreme'] },
                    { id: 'q_empty_obj', type: QUESTION_TYPES.SCORE, instructions: 'Empty obj?', criteria: ['a', 'b'] },
                    { id: 'q_empty_arr', type: QUESTION_TYPES.SCORE, instructions: 'Empty arr?', criteria: ['a', 'b'] },
                ],
            },
            { config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }), transport },
        );

        assert.deepEqual(outcome.results.q_obj.legend, ['low', 'mid', 'high', 'extreme']);
        assert.deepEqual(outcome.results.q_obj.raw.legend, rawLegend);
        assert.equal(outcome.results.q_empty_obj.legend, null);
        assert.equal(outcome.results.q_empty_arr.legend, null);
    });

    it('encodes Jev / System One requests using state and bearer auth', async () => {
        const transport = createMockTransport(() => jsonResponse({
            answers: {
                mood: { type: 'noul', noul: 0.64, confidence: 0.7 },
            },
            usage: { total_tokens: 88 },
        }));

        const outcome = await evaluateDecisions(
            { input: 'Rain falls softly.', questions: { mood: 'Is it calm?' } },
            {
                config: resolveApiConfig({
                    apiFormat: API_FORMATS.JEV,
                    apiEndpoint: 'https://jev.example/v1/systemone',
                }),
                activationThreshold: 0.6,
                transport,
            },
        );

        assert.equal(transport.calls.length, 1);
        assert.deepEqual(transport.calls[0].auth, { mode: 'bearer' });
        assert.equal(transport.calls[0].body.state, 'Rain falls softly.');
        assert.equal(Object.hasOwn(transport.calls[0].body, 'input'), false);
        assert.equal(outcome.results.mood.activated, true);
        assert.deepEqual(outcome.usage, { requestCount: 1, totalInputTokens: 88 });
    });

    it('encodes and decodes OpenAI array format including label-keyed score probabilities', async () => {
        const transport = createMockTransport(() => jsonResponse({
            answers: [
                { name: 'pred', type: 'predicate', probability: 0.77, confidence: 0.85 },
                {
                    name: 'pick',
                    type: 'choice',
                    choice: 'a',
                    probabilities: [
                        { value: 'a', probability: 0.8 },
                        { value: 'b', probability: 0.2 },
                    ],
                },
                {
                    name: 'rate',
                    type: 'score',
                    score: 1,
                    probabilities: [
                        { label: 'poor', probability: 0.1 },
                        { label: 'ok', probability: 0.7 },
                        { label: 'great', probability: 0.2 },
                    ],
                },
            ],
            usage: { input_tokens: 55 },
        }));

        const outcome = await evaluateDecisions(
            {
                input: 'Sample context.',
                questions: [
                    { id: 'pred', type: 'predicate', instructions: 'Applies?' },
                    { id: 'pick', type: 'choice', instructions: 'Pick one', criteria: ['a', 'b'] },
                    {
                        id: 'rate',
                        type: 'score',
                        instructions: 'Rate it',
                        criteria: [
                            { label: 'poor', description: 'Low' },
                            { label: 'ok', description: 'Medium' },
                            { label: 'great', description: 'High' },
                        ],
                    },
                ],
            },
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.OPENAI }),
                activationThreshold: 0.5,
                confidenceThreshold: 0.9,
                transport,
            },
        );

        const body = transport.calls[0].body;
        assert.ok(Array.isArray(body.questions));
        assert.equal(body.questions[0].type, 'predicate');
        assert.equal(body.questions[1].name, 'pick');
        assert.deepEqual(body.questions[2].levels[1], { label: 'ok', description: 'Medium' });

        assert.equal(outcome.results.pred.noul, 0.77);
        assert.equal(outcome.results.pred.activated, false); // confidence 0.85 < 0.9
        assert.deepEqual(outcome.results.pick.probabilities, { a: 0.8, b: 0.2 });
        assert.equal(outcome.results.pick.activated, true); // missing confidence counts as passing
        assert.deepEqual(outcome.results.rate.probabilities, { poor: 0.1, ok: 0.7, great: 0.2 });
        assert.equal(outcome.results.rate.activated, true);
        assert.deepEqual(outcome.usage, { requestCount: 1, totalInputTokens: 55 });
    });
});

describe('thresholds, validation, and input normalization', () => {
    it('applies exact threshold boundaries and treats missing confidence as passing', async () => {
        const transport = createMockTransport(() => jsonResponse({
            answers: {
                exact: { type: 'noul', noul: 0.5, confidence: 0.6 },
                zero: { type: 'noul', noul: 0, confidence: 1 },
                lowConf: { type: 'noul', noul: 0.95, confidence: 0.59 },
                noConf: { type: 'noul', noul: 0.9 },
                choiceLow: { type: 'choice', choice: 'yes', confidence: 0.4 },
                scoreOk: { type: 'score', score: 0 },
            },
        }));

        const outcome = await evaluateDecisions(
            {
                input: 'Context',
                questions: [
                    { id: 'exact', instructions: 'Exact match' },
                    { id: 'zero', instructions: 'Zero score' },
                    { id: 'lowConf', instructions: 'Low confidence' },
                    { id: 'noConf', instructions: 'No confidence' },
                    { id: 'choiceLow', type: 'choice', instructions: 'Choice', criteria: ['yes', 'no'] },
                    { id: 'scoreOk', type: 'score', instructions: 'Score', criteria: ['a', 'b'] },
                ],
            },
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                activationThreshold: 0.5,
                confidenceThreshold: 0.6,
                transport,
            },
        );

        assert.equal(outcome.results.exact.activated, true);
        assert.equal(outcome.results.zero.activated, false);
        assert.equal(outcome.results.lowConf.activated, false);
        assert.equal(outcome.results.noConf.activated, true);
        assert.equal(outcome.results.choiceLow.meetsConfidence, false);
        assert.equal(outcome.results.choiceLow.activated, false);
        assert.equal(outcome.results.scoreOk.meetsConfidence, true);
        assert.equal(outcome.results.scoreOk.activated, true);
    });

    it('supports string, single object, array, and map inputs and deduplicates IDs', async () => {
        const transport = createMockTransport((req) => {
            const answers = {};
            for (const qid of Object.keys(req.body.questions)) {
                answers[qid] = { type: 'noul', noul: 0.8 };
            }
            return jsonResponse({ answers });
        });

        const cfg = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI });
        const fromStr = await evaluateDecisions({ input: 'ctx', questions: 'Single?' }, { config: cfg, transport });
        assert.deepEqual(Object.keys(fromStr.results), ['q_0']);

        const fromObj = await evaluateDecisions({ input: 'ctx', questions: { instructions: 'Object?' } }, { config: cfg, transport });
        assert.deepEqual(Object.keys(fromObj.results), ['q_0']);

        const fromDupes = await evaluateDecisions(
            {
                input: 'ctx',
                questions: [
                    { id: 'dup', instructions: 'First' },
                    { id: 'dup', instructions: 'Second' },
                    { id: 'dup', instructions: 'Third' },
                ],
            },
            { config: cfg, transport },
        );
        assert.deepEqual(Object.keys(fromDupes.results), ['dup', 'dup_1', 'dup_2']);
    });

    it('short-circuits empty input/questions without calling transport, yet still validates criteria', async () => {
        const transport = createMockTransport(() => {
            throw new Error('should not be called');
        });
        const cfg = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI });

        const empty = await evaluateDecisions({ input: '   ', questions: ['Valid?'] }, { config: cfg, transport });
        assert.equal(transport.calls.length, 0);
        assert.deepEqual(empty.results, {});
        assert.deepEqual(empty.usage, { requestCount: 0, totalInputTokens: 0 });

        await assert.rejects(
            () => evaluateDecisions(
                { input: '', questions: { type: 'choice', instructions: 'Pick', criteria: ['only-one'] } },
                { config: cfg, transport },
            ),
            RangeError,
        );

        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: { type: 'score', instructions: 'Rate', criteria: ['single'] } },
                { config: cfg, transport },
            ),
            RangeError,
        );
    });
});

describe('multi-bucket chunking, fail-fast cancellation, and connection test', () => {
    it('chunks batches over 1000 questions, sums tokens, and preserves meta on activatedItems', async () => {
        const transport = createMockTransport((req) => {
            const answers = {};
            for (const qid of Object.keys(req.body.questions)) {
                answers[qid] = { type: 'noul', noul: qid === 'e_0' || qid === 'e_1004' ? 0.9 : 0.1 };
            }
            return jsonResponse({ answers, usage: { total_input_tokens: 100 } });
        });

        const questions = Array.from({ length: 1005 }, (_, i) => ({
            id: `e_${i}`,
            type: 'noul',
            instructions: `Question ${i}`,
            meta: { uid: i },
        }));

        const outcome = await evaluateDecisions(
            [
                { input: 'Bucket A', questions },
                { input: 'Bucket B', questions: [{ id: 'b_0', instructions: 'Extra', meta: { uid: 'b' } }] },
            ],
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                activationThreshold: 0.5,
                transport,
            },
        );

        assert.equal(transport.calls.length, 3);
        const chunkSizes = transport.calls.map(c => Object.keys(c.body.questions).length).sort((a, b) => b - a);
        assert.deepEqual(chunkSizes, [1000, 5, 1]);
        assert.deepEqual(outcome.usage, { requestCount: 3, totalInputTokens: 300 });
        assert.deepEqual(outcome.activatedItems.map(item => item.meta), [{ uid: 0 }, { uid: 1004 }]);
    });

    it('preserves full untruncated HTTP error body and aborts sibling chunks on failure', async () => {
        let siblingAborted = false;
        const longError = `boom ${'x'.repeat(500)}`;

        const transport = createMockTransport((req, idx) => {
            if (idx === 0) {
                return Promise.resolve(jsonResponse(longError, 500));
            }
            return new Promise((_resolve, reject) => {
                req.signal.addEventListener('abort', () => {
                    siblingAborted = true;
                    reject(new Error('aborted'));
                }, { once: true });
            });
        });

        await assert.rejects(
            () => evaluateDecisions(
                [
                    { input: 'First', questions: 'Q1?' },
                    { input: 'Second', questions: 'Q2?' },
                ],
                {
                    config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                    concurrency: 2,
                    transport,
                },
            ),
            (error) => {
                assert.equal(error.message, `HTTP 500: ${longError}`);
                assert.equal(error.decisionRequest?.status, 500);
                assert.equal(error.decisionRequest?.responseBody, longError);
                assert.equal(error.decisionRequest?.keyId, undefined);
                assert.equal(
                    formatDecisionError('World Info', error),
                    `Decision (World Info): Request failed: HTTP 500: ${longError}`,
                );
                return true;
            },
        );

        assert.equal(siblingAborted, true);
    });

    it('validates endpoint URL, API key presence, and pre-aborted caller signal', async () => {
        const transport = createMockTransport(() => jsonResponse({}));

        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: 'Q?' },
                { config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: 'ftp://invalid.example' }), transport },
            ),
            /Invalid API endpoint URL/,
        );

        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: 'Q?' },
                {
                    config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                    transport: createMockTransport(() => jsonResponse({}), { hasKey: () => false }),
                },
            ),
            /Save an API key/,
        );

        const controller = new AbortController();
        controller.abort(new Error('cancelled by caller'));
        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: 'Q?' },
                {
                    config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                    signal: controller.signal,
                    transport,
                },
            ),
            /cancelled by caller/,
        );
        assert.equal(transport.calls.length, 0);
    });

    it('testDecisionsConnection sends ping question and returns score, confidence, and usage', async () => {
        const transport = createMockTransport(() => jsonResponse({
            answers: { ping: { type: 'noul', noul: 0.99, confidence: 0.95 } },
            usage: { total_input_tokens: 12 },
        }));

        const result = await testDecisionsConnection(
            resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
            { transport },
        );

        assert.equal(transport.calls.length, 1);
        assert.equal(transport.calls[0].body.input, 'Ping test.');
        assert.deepEqual(result, {
            noul: 0.99,
            confidence: 0.95,
            usage: { requestCount: 1, totalInputTokens: 12 },
            errors: [],
        });
    });

    it('logs full request and response payloads only when debug is true', async () => {
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };

        try {
            const okTransport = createMockTransport(() => jsonResponse({
                answers: { ping: { type: 'noul', noul: 0.88, confidence: 0.9 } },
                usage: { total_input_tokens: 7 },
            }));
            const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI });

            await testDecisionsConnection(config, { transport: okTransport, debug: false });
            assert.equal(logs.length, 0);

            await testDecisionsConnection(config, { transport: okTransport, debug: true });
            assert.equal(logs.length, 2);
            assert.equal(logs[0][0], '[Decision][Debug] Request');
            assert.equal(logs[0][1].body.input, 'Ping test.');
            assert.equal(logs[1][0], '[Decision][Debug] Response');
            assert.equal(logs[1][1].status, 200);
            assert.equal(logs[1][1].body.answers.ping.noul, 0.88);
            assert.equal(JSON.stringify(logs).includes('x-goog-api-key'), true);
            assert.equal(JSON.stringify(logs).includes('Authorization'), false);

            logs.length = 0;
            const errTransport = createMockTransport(() => new Response('bad gateway', { status: 502 }));
            await assert.rejects(
                () => testDecisionsConnection(config, { transport: errTransport, debug: true }),
                /HTTP 502/,
            );
            assert.equal(logs.length, 2);
            assert.equal(logs[1][0], '[Decision][Debug] Response (error)');
            assert.equal(logs[1][1].status, 502);
            assert.equal(logs[1][1].body, 'bad gateway');
        } finally {
            console.log = origLog;
        }
    });
});

describe('token estimation, context budgets, and dual-constraint chunking', () => {
    it('estimates ASCII and CJK tokens conservatively and truncates head+tail', () => {
        assert.equal(estimateTokens(''), 0);
        assert.equal(estimateTokens('a'.repeat(100)), 30);
        assert.equal(estimateTokens('你'.repeat(10)), 12);

        const text = 'START_' + 'm'.repeat(300) + '_END';
        assert.equal(truncateTextToTokenBudget(text, 200), text);
        const truncated = truncateTextToTokenBudget(text, 30);
        assert.ok(estimateTokens(truncated) <= 30);
        assert.match(truncated, /^START_/);
        assert.match(truncated, /\n\.\.\.\n/);
        assert.match(truncated, /_END$/);
    });

    it('caps Jev input budget using per-question limit', () => {
        const items = Array.from({ length: 25 }, () => ({ id: '', type: 'noul', instructions: 'x'.repeat(184) }));
        const { budget } = resolveRequestBudget(
            { apiFormat: API_FORMATS.JEV },
            items,
            { estimateTokens: s => s.length },
        );
        assert.ok(budget.effectivePerQuestionBudget < budget.effectiveBudget);
        assert.ok(budget.maxInputTokens < budget.effectivePerQuestionBudget);
    });

    it('splits batches by both token budget and maxQuestionsPerRequest (incl. OpenAI 400 default)', async () => {
        const openaiTransport = createMockTransport((req) => {
            const answers = req.body.questions.map(q => ({ name: q.name, type: 'predicate', probability: 0.2 }));
            return jsonResponse({ answers, usage: { input_tokens: 10 } });
        });
        const openaiQuestions = Array.from({ length: 450 }, (_, i) => ({ id: `q_${i}`, instructions: 'Short?' }));
        const openaiOutcome = await evaluateDecisions(
            { input: 'Context text', questions: openaiQuestions },
            { config: resolveApiConfig({ apiFormat: API_FORMATS.OPENAI }), transport: openaiTransport },
        );
        assert.equal(openaiTransport.calls.length, 2);
        assert.equal(openaiTransport.calls[0].body.questions.length, 400);
        assert.equal(openaiTransport.calls[1].body.questions.length, 50);
        assert.equal(openaiOutcome.usage.requestCount, 2);

        // Token-budget-driven splitting with custom small maxContextLength
        const tokenTransport = createMockTransport((req) => {
            const answers = Object.fromEntries(
                Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.6 }]),
            );
            return jsonResponse({ answers, usage: { total_input_tokens: 50 } });
        });
        const bigQuestions = Array.from({ length: 6 }, (_, i) => ({
            id: `b_${i}`,
            instructions: 'Q'.repeat(800),
        }));
        const tokenOutcome = await evaluateDecisions(
            { input: 'Short context', questions: bigQuestions },
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                maxContextLength: 1024,
                maxQuestionsPerRequest: 100,
                transport: tokenTransport,
            },
        );
        assert.ok(tokenTransport.calls.length >= 2);
        assert.equal(tokenOutcome.items.length, 6);
    });

    it('truncates oversized input and single oversized question instructions safely', async () => {
        const transport = createMockTransport((req) => {
            const answers = Object.fromEntries(
                Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.9 }]),
            );
            return jsonResponse({ answers, usage: { total_input_tokens: 20 } });
        });
        const outcome = await evaluateDecisions(
            {
                input: 'HEAD_' + 'x'.repeat(5000) + '_TAIL',
                questions: [{ id: 'huge', instructions: 'QSTART_' + 'y'.repeat(5000) + '_QEND' }],
            },
            {
                config: resolveApiConfig({ apiFormat: API_FORMATS.GEMINI }),
                maxContextLength: 1024,
                transport,
            },
        );
        const body = transport.calls[0].body;
        assert.ok(estimateTokens(body.input) < 1024);
        assert.match(body.input, /^HEAD_/);
        assert.match(body.input, /_TAIL$/);
        assert.ok(estimateTokens(body.questions.huge.instructions) < 512);
        assert.match(body.questions.huge.instructions, /^QSTART_/);
        assert.match(body.questions.huge.instructions, /_QEND$/);
        assert.equal(outcome.results.huge.activated, true);
    });

    it('computes fixed default and explicit questionContextReserve across formats and debug metadata', async () => {
        const charEstimate = s => s.length;
        const makeItems = (count, totalEach) => Array.from({ length: count }, () => ({
            id: '',
            type: 'noul',
            instructions: 'x'.repeat(totalEach - 16),
        }));

        const geminiDefault = resolveRequestBudget({ apiFormat: API_FORMATS.GEMINI }).budget;
        assert.equal(geminiDefault.maxQuestionReserve, 10000);
        assert.equal(geminiDefault.maxInputTokens, 35872);

        const jevDefault = resolveRequestBudget({ apiFormat: API_FORMATS.JEV }).budget;
        assert.equal(jevDefault.maxQuestionReserve, 10000);
        assert.equal(jevDefault.maxInputTokens, 29248);

        const openaiDefault = resolveRequestBudget({ apiFormat: API_FORMATS.OPENAI }).budget;
        assert.equal(openaiDefault.maxQuestionReserve, 20000);
        assert.equal(openaiDefault.maxInputTokens, 97632);

        const tinyWindowDefault = resolveRequestBudget({ apiFormat: API_FORMATS.GEMINI, maxContextLength: 1024 }).budget;
        assert.equal(tinyWindowDefault.maxQuestionReserve, 407);
        assert.equal(tinyWindowDefault.singleQuestionCap, 407);

        const largerReserve = resolveRequestBudget(
            { apiFormat: API_FORMATS.GEMINI, maxContextLength: 10000, questionContextReserve: 5000 },
            makeItems(40, 100),
            { estimateTokens: charEstimate },
        ).budget;
        assert.equal(largerReserve.maxQuestionReserve, 5000);
        assert.equal(largerReserve.maxInputTokens, 5008);
        assert.equal(largerReserve.singleQuestionCap, 5000);

        const smallerReserve = resolveRequestBudget(
            { apiFormat: API_FORMATS.GEMINI, maxContextLength: 10000, questionContextReserve: 500 },
            makeItems(40, 100),
            { estimateTokens: charEstimate },
        ).budget;
        assert.equal(smallerReserve.maxQuestionReserve, 500);
        assert.equal(smallerReserve.maxInputTokens, 8572);
        assert.equal(smallerReserve.singleQuestionCap, 500);

        const clampedReserve = resolveRequestBudget(
            { apiFormat: API_FORMATS.GEMINI, maxContextLength: 10000, questionContextReserve: 99999 },
            [],
            { estimateTokens: charEstimate },
        ).budget;
        assert.equal(clampedReserve.maxQuestionReserve, 9008);
        assert.equal(clampedReserve.maxInputTokens, 64);
        assert.equal(clampedReserve.singleQuestionCap, 9008);

        const smallQuestions = resolveRequestBudget(
            { apiFormat: API_FORMATS.GEMINI, maxContextLength: 10000, questionContextReserve: 5000 },
            makeItems(4, 50),
            { estimateTokens: charEstimate },
        ).budget;
        assert.equal(smallQuestions.maxQuestionReserve, 5000);
        assert.equal(smallQuestions.maxInputTokens, 8808);

        const jevReserve = resolveRequestBudget(
            { apiFormat: API_FORMATS.JEV, maxContextLength: 64000, questionContextReserve: 20000 },
            makeItems(15, 1000),
            { estimateTokens: charEstimate },
        ).budget;
        assert.equal(jevReserve.maxInputTokens, 28248);
        assert.equal(jevReserve.singleQuestionCap, 20000);

        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            const transport = createMockTransport((req) => {
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.7 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 15 } });
            });
            const cfgWithSavedReserve = resolveApiConfig({
                apiFormat: API_FORMATS.GEMINI,
                maxContextLength: 50000,
                questionContextReserve: 500,
            });
            await evaluateDecisions(
                { input: 'Context text', questions: [{ id: 'q_0', instructions: 'Test?' }] },
                { config: cfgWithSavedReserve, transport, debug: true },
            );
            assert.equal(logs[0][1].questionContextReserve, 500);

            logs.length = 0;
            await evaluateDecisions(
                { input: 'Context text', questions: [{ id: 'q_0', instructions: 'Test?' }] },
                { config: cfgWithSavedReserve, questionContextReserve: null, transport, debug: true },
            );
            assert.equal(logs[0][1].questionContextReserve, 10000);
        } finally {
            console.log = origLog;
        }
    });

    it('resolves per-call budget and override merging through resolveRequestBudget', () => {
        const cfg = resolveApiConfig({
            apiFormat: API_FORMATS.GEMINI,
            maxContextLength: 50000,
            questionContextReserve: 500,
        });
        const items = [{ id: 'q_0', type: 'noul', instructions: 'Check context.' }];
        const saved = resolveRequestBudget(cfg, items);
        assert.equal(saved.effectiveExplicitReserve, 500);
        assert.equal(saved.budget.maxQuestionReserve, 500);

        const reset = resolveRequestBudget(cfg, items, { questionContextReserve: null });
        assert.equal(reset.effectiveExplicitReserve, null);
        assert.equal(reset.budget.maxQuestionReserve, 10000);
    });
});

describe('multi-key round-robin rotation and serialization', () => {
    it('counts configured keys via transport.listKeys and falls back to hasKey', () => {
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        assert.equal(getEndpointApiKeyCount('ftp://invalid.example'), 0);
        assert.equal(getEndpointApiKeyCount(url, { hasKey: () => false }), 0);
        assert.equal(getEndpointApiKeyCount(url, { hasKey: () => true }), 1);
        assert.equal(
            getEndpointApiKeyCount(url, {
                hasKey: () => true,
                listKeys: () => [{ id: 'k1' }, { id: '' }, null, { id: 'k2' }, { id: 'k3' }],
            }),
            3,
        );
        assert.equal(
            getEndpointApiKeyCount(url, {
                hasKey: () => true,
                listKeys: () => [{ id: 'p1' }, { id: 'p2' }],
            }),
            2,
        );
    });

    it('rotates across 3 keys across chunks and sequential calls, skips rotate when already active, and resets cleanly', async () => {
        resetKeyRotationState();
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        const keys = [
            { id: 'k1', active: false },
            { id: 'k2', active: true },
            { id: 'k3', active: false },
        ];
        const rotateCalls = [];
        const sentActiveIds = [];

        const transport = {
            hasKey: () => keys.length > 0,
            listKeys: () => keys,
            async rotateKey(_u, id) {
                rotateCalls.push(id);
                for (const k of keys) {
                    k.active = k.id === id;
                }
            },
            async send(req) {
                const active = keys.find(k => k.active);
                sentActiveIds.push(active?.id);
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.8 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 5 } });
            },
        };

        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });
        const logs = [];
        const origLog = console.log;
        console.log = (...args) => { logs.push(args); };
        try {
            // 3 chunks with maxQuestionsPerRequest=1: starts on already-active k2 (no rotate), then k3, then k1.
            await evaluateDecisions(
                { input: 'ctx', questions: ['Q1', 'Q2', 'Q3'] },
                { config, maxQuestionsPerRequest: 1, concurrency: 3, transport, debug: true },
            );
            assert.deepEqual(sentActiveIds, ['k2', 'k3', 'k1']);
            assert.deepEqual(rotateCalls, ['k3', 'k1']);

            const requestLogs = logs.filter(args => args[0] === '[Decision][Debug] Request');
            assert.equal(requestLogs.length, 3);
            assert.deepEqual(
                requestLogs.map(args => [args[1].keyIndex, args[1].keyCount, args[1].keyId]),
                [[2, 3, 'k2'], [3, 3, 'k3'], [1, 3, 'k1']],
            );

            // Next sequential call continues at k2.
            await evaluateDecisions(
                { input: 'ctx', questions: ['Q4'] },
                { config, transport },
            );
            assert.deepEqual(sentActiveIds, ['k2', 'k3', 'k1', 'k2']);

            // Dynamically shrink key pool between calls (matching SillyTavern reactivating index 0 on delete).
            keys.splice(1, 2); // only k1 left
            keys[0].active = true;
            await evaluateDecisions(
                { input: 'ctx', questions: ['Q5'] },
                { config, transport },
            );
            assert.deepEqual(sentActiveIds, ['k2', 'k3', 'k1', 'k2', 'k1']);

            // Dynamically grow back and reset cursor -> picks currently active key (k5).
            keys[0].active = false;
            keys.push({ id: 'k4', active: false }, { id: 'k5', active: true });
            resetKeyRotationState(config.host);
            await evaluateDecisions(
                { input: 'ctx', questions: ['Q6'] },
                { config, transport },
            );
            assert.equal(sentActiveIds.at(-1), 'k5');
        } finally {
            console.log = origLog;
            resetKeyRotationState();
        }
    });

    it('serializes concurrent evaluateDecisions calls per host so rotateKey and send never interleave', async () => {
        resetKeyRotationState();
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        const keys = [
            { id: 'k1', active: true },
            { id: 'k2', active: false },
        ];
        const timeline = [];

        const transport = {
            hasKey: () => true,
            listKeys: () => keys,
            async rotateKey(_u, id) {
                timeline.push(`rotate-start:${id}`);
                await new Promise(resolve => setTimeout(resolve, 10));
                for (const k of keys) {
                    k.active = k.id === id;
                }
                timeline.push(`rotate-end:${id}`);
            },
            async send(req) {
                const active = keys.find(k => k.active)?.id;
                timeline.push(`send-start:${active}`);
                await new Promise(resolve => setTimeout(resolve, 15));
                timeline.push(`send-end:${active}`);
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.6 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 5 } });
            },
        };

        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });
        try {
            await Promise.all([
                evaluateDecisions({ input: 'c1', questions: 'Q1' }, { config, transport }),
                evaluateDecisions({ input: 'c2', questions: 'Q2' }, { config, transport }),
            ]);
            assert.deepEqual(timeline, [
                'send-start:k1',
                'send-end:k1',
                'rotate-start:k2',
                'rotate-end:k2',
                'send-start:k2',
                'send-end:k2',
            ]);
        } finally {
            resetKeyRotationState();
        }
    });

    it('uses single-key fast path with zero rotations and preserves parallel concurrency', async () => {
        resetKeyRotationState();
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        let rotateCount = 0;
        let inFlight = 0;
        let maxInFlight = 0;

        const transport = {
            hasKey: () => true,
            listKeys: () => [{ id: 'only-key', active: true }],
            async rotateKey() {
                rotateCount++;
            },
            async send(req) {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await new Promise(resolve => setTimeout(resolve, 20));
                inFlight--;
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.5 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 5 } });
            },
        };

        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });
        try {
            await evaluateDecisions(
                { input: 'ctx', questions: ['Q1', 'Q2'] },
                { config, maxQuestionsPerRequest: 1, concurrency: 2, transport },
            );
            assert.equal(rotateCount, 0);
            assert.equal(maxInFlight, 2);
        } finally {
            resetKeyRotationState();
        }
    });

    it('aborts queued rotation waiter cleanly without letting subsequent waiters run prematurely', async () => {
        resetKeyRotationState();
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        const keys = [
            { id: 'k1', active: true },
            { id: 'k2', active: false },
        ];
        let releaseFirst;
        const firstGate = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        const started = [];
        const finished = [];

        const transport = {
            hasKey: () => true,
            listKeys: () => keys,
            async rotateKey(_u, id) {
                for (const k of keys) {
                    k.active = k.id === id;
                }
            },
            async send(req) {
                const label = req.body.input;
                started.push(label);
                if (label === 'first') {
                    await firstGate;
                }
                finished.push(label);
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.5 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 5 } });
            },
        };

        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });
        const secondController = new AbortController();
        try {
            const p1 = evaluateDecisions({ input: 'first', questions: 'Q1' }, { config, transport });
            const p2 = evaluateDecisions({ input: 'second', questions: 'Q2' }, { config, signal: secondController.signal, transport });
            const p3 = evaluateDecisions({ input: 'third', questions: 'Q3' }, { config, transport });

            await new Promise(resolve => setTimeout(resolve, 10));
            secondController.abort(new DOMException('Cancelled', 'AbortError'));
            await assert.rejects(() => p2);

            // Third call must still wait for first call to finish.
            await new Promise(resolve => setTimeout(resolve, 10));
            assert.deepEqual(started, ['first']);

            releaseFirst();
            await Promise.all([p1, p3]);
            assert.deepEqual(started, ['first', 'third']);
            assert.deepEqual(finished, ['first', 'third']);
        } finally {
            resetKeyRotationState();
        }
    });

    it('attaches keyId on multi-key errors (without secrets) and omits keyId on single-key errors', async () => {
        resetKeyRotationState();
        const url = FORMAT_DEFAULTS.gemini.endpoint;
        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });

        const multiKeys = [
            { id: 'key-alpha', active: true, value: 'SUPER_SECRET_ALPHA' },
            { id: 'key-beta', active: false, value: 'SUPER_SECRET_BETA' },
        ];
        try {
            // HTTP 429 retries remaining untried keys before throwing last key error metadata.
            const tried429 = [];
            await assert.rejects(
                () => evaluateDecisions(
                    { input: 'ctx', questions: 'Q1' },
                    {
                        config,
                        transport: {
                            hasKey: () => true,
                            listKeys: () => multiKeys,
                            rotateKey: async (_u, id) => {
                                for (const k of multiKeys) k.active = k.id === id;
                            },
                            send: async () => {
                                tried429.push(multiKeys.find(k => k.active)?.id);
                                return jsonResponse('Quota exceeded', 429);
                            },
                        },
                    },
                ),
                (error) => {
                    assert.deepEqual(tried429, ['key-alpha', 'key-beta']);
                    assert.equal(error.decisionRequest?.keyId, 'key-beta');
                    assert.equal(error.decisionRequest?.keyIndex, 2);
                    assert.equal(error.decisionRequest?.keyCount, 2);
                    assert.equal(error.decisionRequest?.status, 429);
                    assert.equal(JSON.stringify(error.decisionRequest).includes('SUPER_SECRET'), false);
                    const formatted = formatDecisionError('World Info', error);
                    assert.equal(
                        formatted,
                        'Decision (World Info): Request failed: HTTP 429: Quota exceeded (key ID: key-beta)',
                    );
                    assert.equal(formatted.includes('SUPER_SECRET'), false);
                    return true;
                },
            );

            // Rotate error retries the remaining key before throwing.
            const rotateAttempts = [];
            for (const k of multiKeys) k.active = false;
            resetKeyRotationState();
            await assert.rejects(
                () => evaluateDecisions(
                    { input: 'ctx', questions: 'Q2' },
                    {
                        config,
                        transport: {
                            hasKey: () => true,
                            listKeys: () => multiKeys,
                            rotateKey: async (_u, id) => {
                                rotateAttempts.push(id);
                                throw new Error('Rotate boom');
                            },
                            send: async () => { throw new Error('Should not send'); },
                        },
                    },
                ),
                (error) => {
                    assert.deepEqual(rotateAttempts, ['key-alpha', 'key-beta']);
                    assert.equal(error.decisionRequest?.keyId, 'key-beta');
                    assert.equal(error.decisionRequest?.keyIndex, 2);
                    assert.equal(error.decisionRequest?.keyCount, 2);
                    assert.match(formatDecisionError('/decision-decide', error), /\(key ID: key-beta\)/);
                    return true;
                },
            );
            multiKeys[0].active = true;

            // Transport error retries untried key and preserves keyId metadata.
            await assert.rejects(
                () => evaluateDecisions(
                    { input: 'ctx', questions: 'Q3' },
                    {
                        config,
                        transport: {
                            hasKey: () => true,
                            listKeys: () => multiKeys,
                            rotateKey: async (_u, id) => {
                                for (const k of multiKeys) k.active = k.id === id;
                            },
                            send: async () => { throw new TypeError('Failed to fetch'); },
                        },
                    },
                ),
                (error) => {
                    assert.equal(error.decisionRequest?.keyId, 'key-beta');
                    assert.equal(error.decisionRequest?.url, url);
                    assert.match(formatDecisionError('Test Connection', error), /Request failed: Failed to fetch \(key ID: key-beta\)/);
                    return true;
                },
            );

            // Single-key HTTP error omits keyId
            await assert.rejects(
                () => evaluateDecisions(
                    { input: 'ctx', questions: 'Q4' },
                    {
                        config,
                        transport: {
                            hasKey: () => true,
                            listKeys: () => [{ id: 'only-key', active: true }],
                            rotateKey: async () => {},
                            send: async () => jsonResponse('Bad request', 400),
                        },
                    },
                ),
                (error) => {
                    assert.equal(error.decisionRequest?.keyId, undefined);
                    assert.equal(
                        formatDecisionError('World Info', error),
                        'Decision (World Info): Request failed: HTTP 400: Bad request',
                    );
                    return true;
                },
            );
        } finally {
            resetKeyRotationState();
        }
    });

    it('retries remaining keys on 429 and skips already-failed keys for later chunks, while skipping key retry on 400/404', async () => {
        resetKeyRotationState();
        const url = 'https://retry.example/v1/decisions';
        const keys = [
            { id: 'k1', active: true },
            { id: 'k2', active: false },
            { id: 'k3', active: false },
        ];
        const sent = [];
        const config = resolveApiConfig({ apiFormat: API_FORMATS.GEMINI, apiEndpoint: url, maxQuestionsPerRequest: 1 });
        const transport = {
            hasKey: () => true,
            listKeys: () => keys,
            rotateKey: async (_u, id) => {
                for (const k of keys) k.active = k.id === id;
            },
            send: async (req) => {
                const active = keys.find(k => k.active)?.id;
                sent.push({ key: active, q: Object.keys(req.body.questions)[0] });
                if (active === 'k1') {
                    return jsonResponse('Rate limited', 429);
                }
                const answers = Object.fromEntries(
                    Object.keys(req.body.questions).map(id => [id, { type: 'noul', noul: 0.7 }]),
                );
                return jsonResponse({ answers, usage: { total_input_tokens: 5 } });
            },
        };

        try {
            const outcome = await evaluateDecisions(
                { input: 'ctx', questions: ['Q1', 'Q2', 'Q3'] },
                { configs: [config], transport },
            );
            assert.equal(outcome.activatedIds.length, 3);
            assert.deepEqual(sent, [
                { key: 'k1', q: 'q_0' },
                { key: 'k2', q: 'q_0' },
                { key: 'k3', q: 'q_1' },
                { key: 'k2', q: 'q_2' },
            ]);

            // Non-key 404 skips remaining keys and fails over immediately to API #2.
            const backupCalls = [];
            const primary404Calls = [];
            const backupConfig = resolveApiConfig({
                name: 'Backup',
                apiFormat: API_FORMATS.GEMINI,
                apiEndpoint: 'https://backup.example/v1/decisions',
            });
            const outcome404 = await evaluateDecisions(
                { input: 'ctx', questions: 'Q1' },
                {
                    configs: [config, backupConfig],
                    transport: {
                        hasKey: () => true,
                        listKeys: reqUrl => (reqUrl === url ? keys : [{ id: 'b1', active: true }]),
                        rotateKey: async () => {},
                        send: async (req) => {
                            if (req.url === url) {
                                primary404Calls.push(req.url);
                                return jsonResponse('Model not found', 404);
                            }
                            backupCalls.push(req.url);
                            return jsonResponse({ answers: { q_0: { type: 'noul', noul: 0.9 } }, usage: { total_input_tokens: 4 } });
                        },
                    },
                },
            );
            assert.equal(primary404Calls.length, 1);
            assert.equal(backupCalls.length, 1);
            assert.equal(outcome404.results.q_0.noul, 0.9);
        } finally {
            resetKeyRotationState();
        }
    });

    it('fails over only unfinished items across APIs, preserves untruncated questions for larger APIs, skips invalid/keyless APIs, and aggregates errors', async () => {
        resetKeyRotationState();
        const longQuestion = 'L'.repeat(4000);
        const apiDisabled = resolveApiConfig({ id: 'd', name: 'Disabled', enabled: false, apiEndpoint: 'https://disabled.example/v1' });
        const apiInvalid = resolveApiConfig({ id: 'i', name: 'Invalid', apiEndpoint: 'ftp://bad.example/v1' });
        const apiNoKey = resolveApiConfig({ id: 'n', name: 'NoKey', apiEndpoint: 'https://nokey.example/v1' });
        const api1 = resolveApiConfig({
            id: 'a1',
            name: 'SmallAPI',
            apiFormat: API_FORMATS.GEMINI,
            apiEndpoint: 'https://small.example/v1/decisions',
            maxContextLength: 1024,
            questionContextReserve: 200,
            maxQuestionsPerRequest: 1,
        });
        const api2 = resolveApiConfig({
            id: 'a2',
            name: 'LargeAPI',
            apiFormat: API_FORMATS.OPENAI,
            apiEndpoint: 'https://large.example/v1/decisions',
            maxContextLength: 128000,
            questionContextReserve: 20000,
            maxQuestionsPerRequest: 10,
        });

        assert.equal(resolveApiConfigs({ apis: [apiDisabled, api1, api2] }).length, 2);

        const seenByApi2 = [];
        const outcome = await evaluateDecisions(
            {
                input: 'shared context',
                questions: [
                    { id: 'short_q', instructions: 'Short question' },
                    { id: 'long_q', instructions: longQuestion },
                ],
            },
            {
                configs: [apiDisabled, apiInvalid, apiNoKey, api1, api2],
                concurrency: 1,
                transport: {
                    hasKey: reqUrl => reqUrl !== apiNoKey.endpointUrl,
                    send: async (req) => {
                        if (req.url === api1.endpointUrl) {
                            if (Object.hasOwn(req.body.questions, 'short_q')) {
                                return jsonResponse({
                                    answers: { short_q: { type: 'noul', noul: 0.8 } },
                                    usage: { total_input_tokens: 10 },
                                });
                            }
                            assert.ok(req.body.questions.long_q.instructions.length < longQuestion.length);
                            return jsonResponse('Upstream down', 503);
                        }
                        seenByApi2.push(...req.body.questions);
                        return jsonResponse({
                            answers: req.body.questions.map(q => ({ name: q.name, type: 'predicate', probability: 0.9 })),
                            usage: { input_tokens: 20 },
                        });
                    },
                },
            },
        );

        assert.equal(seenByApi2.length, 1);
        assert.equal(seenByApi2[0].name, 'long_q');
        assert.equal(seenByApi2[0].instructions, longQuestion);
        assert.deepEqual(outcome.activatedIds, ['short_q', 'long_q']);
        assert.deepEqual(outcome.usage, { requestCount: 2, totalInputTokens: 30 });

        // Aggregated error contains non-secret attempt info when all APIs fail.
        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: 'Q1' },
                {
                    configs: [api1, api2],
                    transport: {
                        hasKey: () => true,
                        listKeys: reqUrl => (reqUrl === api1.endpointUrl ? [{ id: 's-key', active: true }] : [{ id: 'l-key', active: true }]),
                        rotateKey: async () => {},
                        send: async req => jsonResponse(req.url === api1.endpointUrl ? 'Small fail' : 'Large fail', 500),
                    },
                },
            ),
            (err) => {
                assert.match(err.message, /All configured APIs failed \(2\)/);
                assert.match(err.message, /SmallAPI: HTTP 500: Small fail/);
                assert.match(err.message, /LargeAPI: HTTP 500: Large fail/);
                assert.equal(err.decisionRequest?.attempts?.length, 2);
                return true;
            },
        );

        // External AbortSignal stops immediately without failing over to API #2.
        const controller = new AbortController();
        let api2Called = false;
        await assert.rejects(
            () => evaluateDecisions(
                { input: 'ctx', questions: 'Q1' },
                {
                    configs: [api1, api2],
                    signal: controller.signal,
                    transport: {
                        hasKey: () => true,
                        send: async (req) => {
                            if (req.url === api1.endpointUrl) {
                                controller.abort(new DOMException('Stopped', 'AbortError'));
                                throw new DOMException('Stopped', 'AbortError');
                            }
                            api2Called = true;
                            return jsonResponse({});
                        },
                    },
                },
            ),
        );
        assert.equal(api2Called, false);

        // Local RangeError does not fail over to API #2.
        await assert.rejects(
            () => evaluateDecisionsOnApi(
                { input: 'ctx', questions: [{ id: 'bad', type: 'choice', instructions: 'Pick', criteria: ['only-one'] }] },
                api1,
                { transport: { hasKey: () => true, send: async () => jsonResponse({}) } },
            ),
            RangeError,
        );

        // testDecisionsConnection stays isolated to one API config.
        await assert.rejects(
            () => testDecisionsConnection(api1, {
                transport: {
                    hasKey: () => true,
                    send: async () => jsonResponse('Down', 502),
                },
            }),
            /HTTP 502: Down/,
        );

        // buildAllApisFailedError with empty list throws clear message.
        assert.match(buildAllApisFailedError([]).message, /No enabled API configuration/);
    });

    it('createErrorReporter deduplicates repeated error objects and formats brief toast with full copyable details', () => {
        const logs = [];
        const toasts = [];
        const reportError = createErrorReporter({
            logError: (...args) => logs.push(args),
            notifyToast: toast => toasts.push(toast),
        });

        const reqError = new Error('HTTP 502: Upstream error');
        reqError.decisionRequest = { url: 'https://example.test/api', status: 502, responseBody: 'Upstream error', keyId: 'k2', keyIndex: 2, keyCount: 3 };
        assert.equal(reportError('World Info', reqError, { phase: 'initial' }), true);
        assert.equal(reportError('/decision-decide', reqError), false);
        assert.equal(logs.length, 1);
        assert.equal(toasts.length, 1);
        assert.equal(logs[0][0], '[Decision] World Info — Decision request failed:');
        assert.equal(logs[0][2].phase, 'initial');
        assert.equal(logs[0][2].keyId, 'k2');
        assert.equal(toasts[0].level, 'error');
        assert.equal(toasts[0].message, 'Decision (World Info) failed: HTTP 502: Upstream error. Click to copy details.');
        assert.match(toasts[0].details, /Decision \(World Info\): Request failed: HTTP 502: Upstream error \(key ID: k2\)/);
        assert.match(toasts[0].details, /Context: initial, https:\/\/example\.test\/api, key ID: k2 \(2\/3\)/);

        const localError = new Error('bad state');
        assert.equal(reportError('/decision-threshold', localError), true);
        assert.equal(reportError('/decision-threshold', localError), false);
        assert.equal(logs.length, 2);
        assert.equal(toasts.length, 2);
        assert.equal(logs[1][0], '[Decision] /decision-threshold failed:');
        assert.equal(toasts[1].message, 'Decision (/decision-threshold) failed: bad state. Click to copy details.');
        assert.match(toasts[1].details, /Decision \(\/decision-threshold\) failed: bad state/);

        assert.equal(reportError('Decision.getDecisionSettings', 'primitive boom'), true);
        assert.equal(toasts[2].message, 'Decision (Decision.getDecisionSettings) failed: primitive boom. Click to copy details.');
    });

    it('createErrorReporter suppresses toasts when shouldNotify is false unless forceNotify is true', () => {
        const logs = [];
        const toasts = [];
        const reportError = createErrorReporter({
            logError: (...args) => logs.push(args),
            notifyError: msg => toasts.push(msg),
            shouldNotify: () => false,
        });

        const backgroundError = new Error('bg failure');
        assert.equal(reportError('World Info', backgroundError), true);
        assert.equal(reportError('World Info', backgroundError), false);
        assert.equal(logs.length, 1);
        assert.equal(toasts.length, 0);

        const connectionError = new Error('conn failure');
        assert.equal(reportError('Test Connection', connectionError, null, { forceNotify: true }), true);
        assert.equal(logs.length, 2);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0], 'Decision (Test Connection) failed: conn failure. Click to copy details.');
    });

    it('createNotificationReporter gates error vs debug warning/success toasts and supports forceNotify', () => {
        const logs = [];
        const toasts = [];
        let errorEnabled = false;
        let debugEnabled = false;
        const { reportError, reportOutcome } = createNotificationReporter({
            logError: (...args) => logs.push(args),
            notifyToast: toast => toasts.push(toast),
            shouldNotifyError: () => errorEnabled,
            shouldNotifyDebug: () => debugEnabled,
        });

        assert.equal(reportOutcome('World Info', { level: 'success', summary: '1/2 matched' }), false);
        assert.equal(reportOutcome('World Info', { level: 'warning', summary: '1/2 matched', errors: [{ message: 'HTTP 429' }] }), false);
        assert.equal(reportOutcome('/decision-threshold', { level: 'error', error: new Error('bad') }), false);
        assert.equal(toasts.length, 0);

        // forceNotify overrides gating for Test Connection
        assert.equal(reportOutcome('Test Connection', { level: 'success', summary: 'noul: 0.9000, confidence: 0.8000' }, { forceNotify: true }), true);
        assert.equal(toasts.at(-1).level, 'success');
        assert.equal(toasts.at(-1).details, null);

        // Error-only mode emits errors but suppresses warnings/successes
        errorEnabled = true;
        assert.equal(reportError('World Info', new Error('fatal')), true);
        assert.equal(reportOutcome('World Info', { level: 'warning', errors: [{ message: 'recovered' }] }), false);
        assert.equal(reportOutcome('World Info', { level: 'success', summary: '2/3 matched' }), false);
        assert.equal(logs.length, 1);
        assert.equal(toasts.length, 2);

        // Debug mode enables warnings and successes without console spam
        debugEnabled = true;
        assert.equal(reportOutcome('World Info', { level: 'warning', summary: '2/3 matched', errors: [{ status: 429, keyId: 'k1', message: 'HTTP 429: limit' }] }), true);
        assert.equal(toasts.at(-1).level, 'warning');
        assert.equal(toasts.at(-1).message, 'Decision (World Info) succeeded with 1 error(s): HTTP 429: limit (2/3 matched). Click to copy details.');
        assert.match(toasts.at(-1).details, /\[1\] \(key ID: k1\) HTTP 429: limit/);
        assert.equal(reportOutcome('World Info', { level: 'warning', summary: '2/3 matched', errors: [{ status: 429, keyId: 'k1', message: 'HTTP 429: limit' }, { errorName: 'TypeError', keyId: 'k2', message: 'Failed to fetch' }] }), true);
        assert.equal(toasts.at(-1).message, 'Decision (World Info) succeeded with 2 error(s): HTTP 429, TypeError (2/3 matched). Click to copy details.');
        assert.equal(reportOutcome('World Info', { level: 'success', summary: '2/3 matched' }), true);
        assert.equal(toasts.at(-1).level, 'success');
        assert.equal(toasts.at(-1).message, 'Decision (World Info) succeeded (2/3 matched).');
        assert.equal(logs.length, 1);
    });

    it('formats brief errors, full untruncated details, and records recovered multi-key/multi-API errors', async () => {
        resetKeyRotationState();
        assert.equal(formatDecisionBriefError(new Error('x'.repeat(120))).length, 83);
        const httpErr = new Error('HTTP 502: ' + 'z'.repeat(300));
        httpErr.decisionRequest = { status: 502, url: 'https://example.test/v1', keyId: 'k-1' };
        assert.equal(formatDecisionBriefError(httpErr), `HTTP 502: ${'z'.repeat(80)}...`);
        const detail = formatDecisionErrorDetails('World Info', { level: 'error', error: httpErr });
        assert.ok(detail.includes('z'.repeat(300)));
        assert.equal(formatDecisionToast('World Info', { level: 'error', error: httpErr }).message, `Decision (World Info) failed: HTTP 502: ${'z'.repeat(80)}.... Click to copy details.`);

        // Repeated identical error across multiple keys still shows both code and message
        const sameKindErr = new Error('HTTP 429: Rate limit');
        sameKindErr.decisionRequest = {
            keyErrors: [
                { status: 429, keyId: 'k1', message: 'HTTP 429: Rate limit' },
                { status: 429, keyId: 'k2', message: 'HTTP 429: Rate limit' },
            ],
        };
        assert.equal(formatDecisionBriefError(sameKindErr), 'HTTP 429: Rate limit');

        // Multi-key retry recovers on k2 -> outcome.errors captures k1 failure without secrets
        const url = 'https://recover.example/v1/decisions';
        const keys = [
            { id: 'rk1', active: true, value: 'TOP_SECRET_1' },
            { id: 'rk2', active: false, value: 'TOP_SECRET_2' },
        ];
        const cfg1 = resolveApiConfig({ name: 'Primary', apiFormat: API_FORMATS.GEMINI, apiEndpoint: url });
        const cfg2 = resolveApiConfig({ name: 'Backup', apiFormat: API_FORMATS.GEMINI, apiEndpoint: 'https://backup2.example/v1/decisions' });
        try {
            const recovered = await evaluateDecisions(
                { input: 'ctx', questions: 'Q?' },
                {
                    configs: [cfg1, cfg2],
                    transport: {
                        hasKey: () => true,
                        listKeys: reqUrl => (reqUrl === url ? keys : [{ id: 'bk1', active: true }]),
                        rotateKey: async (_u, id) => {
                            for (const k of keys) k.active = k.id === id;
                        },
                        send: async () => {
                            const active = keys.find(k => k.active)?.id;
                            if (active === 'rk1') {
                                return jsonResponse('Rate limited', 429);
                            }
                            return jsonResponse({ answers: { q_0: { type: 'noul', noul: 0.9 } }, usage: { total_input_tokens: 5 } });
                        },
                    },
                },
            );
            assert.equal(recovered.errors.length, 1);
            assert.equal(recovered.errors[0].keyId, 'rk1');
            assert.equal(recovered.errors[0].status, 429);
            assert.equal(JSON.stringify(recovered.errors).includes('TOP_SECRET'), false);

            // Multi-API failover where all APIs fail preserves per-key keyErrors in details without duplication
            await assert.rejects(
                () => evaluateDecisions(
                    { input: 'ctx', questions: 'Q?' },
                    {
                        configs: [cfg1, cfg2],
                        transport: {
                            hasKey: () => true,
                            listKeys: reqUrl => (reqUrl === url ? keys : [{ id: 'bk1', active: true }]),
                            rotateKey: async (_u, id) => {
                                for (const k of keys) k.active = k.id === id;
                            },
                            send: async req => {
                                if (req.url === url) {
                                    const active = keys.find(k => k.active)?.id;
                                    return jsonResponse(active === 'rk1' ? 'Key 1 rate limited' : 'Key 2 forbidden', active === 'rk1' ? 429 : 403);
                                }
                                return jsonResponse('Backup fail', 503);
                            },
                        },
                    },
                ),
                (error) => {
                    assert.equal(formatDecisionBriefError(error), 'HTTP 429, HTTP 403, HTTP 503');
                    assert.equal(error.decisionRequest.attempts[0].keyErrors.length, 2);
                    const full = formatDecisionErrorDetails('World Info', { level: 'error', error });
                    assert.match(full, /Decision \(World Info\) failed: All 2 APIs failed/);
                    assert.match(full, /API attempts:/);
                    assert.equal(full.split('Key 1 rate limited').length - 1, 1);
                    assert.equal(full.split('Key 2 forbidden').length - 1, 1);
                    assert.equal(full.split('Backup fail').length - 1, 1);
                    assert.equal(full.split('key ID: rk2').length - 1, 1);
                    assert.equal(full.split('HTTP 429').length - 1, 1);
                    assert.equal(full.split('HTTP 403').length - 1, 1);
                    assert.equal(full.split('HTTP 503').length - 1, 1);
                    assert.equal(full.includes('TOP_SECRET'), false);
                    return true;
                },
            );

            // Chronological ordering with phase labels when earlier passes recovered before final failure
            const earlier = [
                { phase: 'initial', apiName: 'Primary', status: 429, keyId: 'rk1', keyIndex: 1, keyCount: 2, message: 'HTTP 429: Transient limit' },
            ];
            const finalMultiApi = new Error('All configured APIs failed (2)');
            finalMultiApi.decisionRequest = {
                attempts: [
                    {
                        apiName: 'Primary',
                        keyErrors: [
                            { status: 429, keyId: 'rk1', keyIndex: 1, keyCount: 2, message: 'HTTP 429: Rate limit' },
                            { status: 403, keyId: 'rk2', keyIndex: 2, keyCount: 2, message: 'HTTP 403: Forbidden' },
                        ],
                    },
                    { apiName: 'Backup', status: 503, message: 'HTTP 503: Unavailable' },
                ],
            };
            const orderedDetails = formatDecisionErrorDetails('World Info', {
                level: 'error',
                error: finalMultiApi,
                errors: earlier,
                meta: { phase: 'scan' },
                passPhase: 'recursion #1',
            });
            const earlierIdx = orderedDetails.indexOf('Earlier errors:');
            const finalIdx = orderedDetails.indexOf('Final failure (recursion #1):');
            assert.ok(earlierIdx !== -1 && finalIdx !== -1 && earlierIdx < finalIdx);
            assert.match(orderedDetails, /\[1\] \(initial, Primary, key ID: rk1 \(1\/2\)\) HTTP 429: Transient limit/);
            assert.match(orderedDetails, /Final failure \(recursion #1\):/);
            assert.doesNotMatch(orderedDetails, /\bround \d+/);

            const singleFinal = new Error('HTTP 500: Boom');
            singleFinal.decisionRequest = { status: 500, apiName: 'Primary' };
            const orderedSingle = formatDecisionErrorDetails('World Info', {
                level: 'error',
                error: singleFinal,
                errors: earlier,
                passPhase: 'recursion #1',
            });
            assert.match(orderedSingle, /Decision \(World Info\) failed: HTTP 429, HTTP 500/);
            assert.ok(orderedSingle.indexOf('Earlier errors:') < orderedSingle.indexOf('Final failure (recursion #1):'));
            assert.equal(orderedSingle.split('Boom').length - 1, 1);
        } finally {
            resetKeyRotationState();
        }
    });
});

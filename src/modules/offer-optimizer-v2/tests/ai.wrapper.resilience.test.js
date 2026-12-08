const test = require('node:test');
const assert = require('node:assert/strict');
const { ThinkingLevel } = require('@google/genai');

const aiWrapper = require('../ai.wrapper');
const aiMetricsService = require('../../../core/ai.metrics.service');
const { getFallbackModelsForModel } = require('../config/nodes.config');

test('ADR-0219: isTransientGeminiError rozpoznaje 503 UNAVAILABLE, 429, timeouty oraz odrzuca 400/403/412', () => {
    const spikeErr = new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}');
    assert.deepEqual(aiWrapper.isTransientGeminiError(spikeErr), { transient: true, isTimeout: false });

    const rateErr = Object.assign(new Error('Resource exhausted'), { status: 429 });
    assert.deepEqual(aiWrapper.isTransientGeminiError(rateErr), { transient: true, isTimeout: false });

    const netErr = new Error('read ECONNRESET');
    assert.deepEqual(aiWrapper.isTransientGeminiError(netErr), { transient: true, isTimeout: false });

    const timeoutErr = new Error('[DEFENSIVE AI TIMEOUT] Przekroczono limit czasu (90s)');
    assert.deepEqual(aiWrapper.isTransientGeminiError(timeoutErr), { transient: true, isTimeout: true });

    const badArgErr = Object.assign(new Error('INVALID_ARGUMENT: Unknown field'), { status: 400 });
    assert.deepEqual(aiWrapper.isTransientGeminiError(badArgErr), { transient: false, isTimeout: false });

    const regionErr = Object.assign(new Error('412 FAILED_PRECONDITION: User location is not supported'), { status: 412 });
    assert.deepEqual(aiWrapper.isTransientGeminiError(regionErr), { transient: false, isTimeout: false });

    const authErr = Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
    assert.deepEqual(aiWrapper.isTransientGeminiError(authErr), { transient: false, isTimeout: false });

    // "400" w nazwie produktu nie może być mylone z HTTP 400
    const textWith400Ml = new Error('503 UNAVAILABLE while processing 400 ml item');
    assert.deepEqual(aiWrapper.isTransientGeminiError(textWith400Ml), { transient: true, isTimeout: false });
});

test('ADR-0219: generateContentWithTimeout ponawia 503 na modelu głównym i wygrywa przy 3 próbie', async () => {
    const origGenerate = aiWrapper.ai.models.generateContent;
    const calls = [];
    const logs = [];

    aiWrapper.ai.models.generateContent = async (req) => {
        calls.push(req.model);
        if (calls.length < 3) {
            throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
        }
        return {
            text: '{"ok":true}',
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
        };
    };

    try {
        let resolvedModel = null;
        const res = await aiWrapper.generateContentWithTimeout(
            { model: 'gemini-3.8-flash', contents: 'test', config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } },
            5000,
            'Agent_6_Standard',
            {
                retryDelaysMs: [1, 1, 1],
                disableJitter: true,
                onLog: (msg) => logs.push(msg),
                onModelResolved: (m) => { resolvedModel = m; }
            }
        );
        assert.equal(res.text, '{"ok":true}');
        assert.equal(resolvedModel, 'gemini-3.8-flash');
        assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.8-flash']);
        assert.equal(logs.filter(l => l.includes('DEFENSIVE AI RETRY')).length, 2);
    } finally {
        aiWrapper.ai.models.generateContent = origGenerate;
    }
});

test('ADR-0219: po wyczerpaniu retry na 503 przełącza automatycznie na łańcuch fallback i usuwa thinkingLevel dla gemini-2.5-*', async () => {
    const origGenerate = aiWrapper.ai.models.generateContent;
    const seenRequests = [];
    const logs = [];

    aiWrapper.ai.models.generateContent = async (req) => {
        seenRequests.push({ model: req.model, hasThinking: Boolean(req.config?.thinkingConfig) });
        if (req.model !== 'gemini-3-flash-preview') {
            throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
        }
        return {
            text: '{"section_1_html":"<p>OK</p>"}',
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 }
        };
    };

    try {
        let resolvedModel = null;
        const res = await aiWrapper.generateContentWithTimeout(
            {
                model: 'gemini-3.8-flash',
                contents: 'test',
                config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }, responseMimeType: 'application/json' }
            },
            5000,
            'Agent_6_Standard',
            {
                retryDelaysMs: [1, 1],
                disableJitter: true,
                onLog: (msg) => logs.push(msg),
                onModelResolved: (m) => { resolvedModel = m; }
            }
        );

        assert.equal(res.text, '{"section_1_html":"<p>OK</p>"}');
        assert.equal(resolvedModel, 'gemini-3-flash-preview');

        const expectedChain = getFallbackModelsForModel('gemini-3.8-flash');
        assert.deepEqual(expectedChain, ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview']);

        const adapted25 = aiWrapper.adaptConfigForFallbackModel({ thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }, 'gemini-2.5-pro');
        assert.equal(adapted25.thinkingConfig, undefined, 'thinkingConfig musi zostać usunięty dla serii gemini-2.5-*');

        const req37 = seenRequests.find(r => r.model === 'gemini-3.7-flash');
        assert.equal(req37?.hasThinking, true, 'thinkingConfig pozostaje zachowany dla gemini-3.7-flash');
        assert.ok(logs.some(l => l.includes('DEFENSIVE AI FALLBACK') && l.includes('gemini-3-flash-preview')));
    } finally {
        aiWrapper.ai.models.generateContent = origGenerate;
    }
});

test('ADR-0219: błędy trwałe (400 / 403) nie uruchamiają retry ani fallbacku', async () => {
    const origGenerate = aiWrapper.ai.models.generateContent;
    const calls = [];

    aiWrapper.ai.models.generateContent = async (req) => {
        calls.push(req.model);
        const err = new Error('PERMISSION_DENIED: invalid API key');
        err.status = 403;
        throw err;
    };

    try {
        await assert.rejects(
            () => aiWrapper.generateContentWithTimeout(
                { model: 'gemini-3.8-flash', contents: 'test', config: {} },
                5000,
                'Agent_6_Standard',
                { retryDelaysMs: [1, 1, 1], disableJitter: true }
            ),
            /PERMISSION_DENIED/
        );
        assert.deepEqual(calls, ['gemini-3.8-flash']);
    } finally {
        aiWrapper.ai.models.generateContent = origGenerate;
    }
});

test('ADR-0219: callAgentWithTelemetry dla A6 przetrwa awarię 503 poprzez fallback modelowy i zapisze użyty model w telemetrii', async () => {
    const origGenerate = aiWrapper.ai.models.generateContent;
    const origLogUsage = aiMetricsService.logUsage;
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key';

    const loggedMetrics = [];
    aiMetricsService.logUsage = async (agentId, modelUsed, usage, isSuccess, attempts, errorMsg) => {
        loggedMetrics.push({ agentId, modelUsed, isSuccess, errorMsg });
    };

    aiWrapper.ai.models.generateContent = async (req) => {
        if (req.model === 'gemini-3.8-flash') {
            throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}');
        }
        return {
            text: '{"section_1_html":"<p>Test</p>","section_2_html":"<ul></ul>","section_4_html":"<p>Tip</p>"}',
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 15, totalTokenCount: 35 }
        };
    };

    try {
        const res = await aiWrapper.callAgentWithTelemetry({
            agentId: 6,
            prompt: 'Wygeneruj sekcje testowe',
            schema: {
                type: 'object',
                properties: {
                    section_1_html: { type: 'string' },
                    section_2_html: { type: 'string' },
                    section_4_html: { type: 'string' }
                }
            },
            retryDelaysMs: [1],
            disableJitter: true
        });
        assert.equal(res.result.section_1_html, '<p>Test</p>');
        assert.equal(loggedMetrics.length, 1);
        assert.equal(loggedMetrics[0].agentId, 6);
        assert.equal(loggedMetrics[0].modelUsed, 'gemini-3.7-flash');
        assert.equal(loggedMetrics[0].isSuccess, true);
    } finally {
        aiWrapper.ai.models.generateContent = origGenerate;
        aiMetricsService.logUsage = origLogUsage;
        if (origKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origKey;
    }
});

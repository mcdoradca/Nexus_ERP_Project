const { ThinkingLevel, MediaResolution } = require('@google/genai');

const nodesConfig = {
    0: { model: 'gemini-3.8-flash', thinkingLevel: ThinkingLevel.LOW, mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH },
    '0_pro': { model: 'gemini-3.1-pro-preview', thinkingLevel: ThinkingLevel.MEDIUM, mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH },
    1: { model: 'gemini-3.8-flash', grounding: true },
    2: { model: 'gemini-3.8-flash' },
    4: { model: 'gemini-3.8-flash', thinkingLevel: ThinkingLevel.LOW },
    5: { model: 'gemini-3.8-flash' },
    6: { model: 'gemini-3.8-flash', thinkingLevel: ThinkingLevel.LOW },
    7: { model: 'gemini-3.8-flash' },
    9: { model: 'gemini-3.8-flash' },
    10: { model: 'gemini-3.1-pro-preview', thinkingLevel: ThinkingLevel.MEDIUM },
    11: { model: 'gemini-3.8-flash', thinkingLevel: ThinkingLevel.LOW }
};

function getNodeConfig(agentId) {
    if (!nodesConfig[agentId]) {
        throw new Error(`Brak konfiguracji w nodes.config.js dla agenta: ${agentId}`);
    }
    return nodesConfig[agentId];
}

const MODEL_FALLBACK_CHAINS = Object.freeze({
    'gemini-3.8-flash': ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview'],
    'gemini-3.1-pro-preview': ['gemini-2.5-pro', 'gemini-3.8-flash']
});

function getFallbackModelsForModel(modelName) {
    return Array.isArray(MODEL_FALLBACK_CHAINS[modelName]) ? [...MODEL_FALLBACK_CHAINS[modelName]] : [];
}

const FORBIDDEN_SOURCES = [
    'allegro\\.pl', 'allegrolokalnie\\.pl', 'olx\\.pl', 'empik\\.com',
    'ebay\\..*', 'amazon\\..*', 'aliexpress\\..*', 'ceneo\\.pl',
    'incibeauty\\..*', 'inci\\.beauty'
];

const DATA_SOURCE_MODE = process.env.NODE_ENV === 'test' || process.argv.some(arg => arg.includes('test')) ? 'fixture' : 'api';

module.exports = {
    nodesConfig,
    getNodeConfig,
    MODEL_FALLBACK_CHAINS,
    getFallbackModelsForModel,
    FORBIDDEN_SOURCES,
    DATA_SOURCE_MODE
};

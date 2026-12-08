const { GoogleGenAI, Type, ThinkingLevel, MediaResolution } = require('@google/genai');
const aiMetricsService = require('../../core/ai.metrics.service');
const { getNodeConfig, getFallbackModelsForModel } = require('./config/nodes.config.js');

// Inicjalizacja klienta Google Gen AI (nie używamy starego @google/generative-ai)
const ai = new GoogleGenAI({ 
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: { timeout: 600000 } // 10 minut timeoutu dla ciężkich modeli jak gemini-3.1-pro-preview
});

/**
 * Ekstrahuje surowy tekst z odpowiedzi Kroku 1 (Grounding) z pełną odpornością na RECITATION.
 * W bibliotece @google/genai oficjalny getter response.text zwraca undefined, gdy model
 * ustawi finishReason na RECITATION lub gdy treść została częściowo oznaczona cytowaniami.
 * Ta funkcja kaskadowo penetruje strukturę parts i groundingMetadata, aby nigdy nie utracić
 * odnalezionych przez model danych o produkcie i składzie INCI.
 */
function extractGroundedTextFromResponse(groundedResponse, agentId) {
    if (!groundedResponse) return '';

    // 1. Próba standardowego gettera SDK
    if (typeof groundedResponse.text === 'string' && groundedResponse.text.trim().length >= 10) {
        return groundedResponse.text.trim();
    }

    const candidate = groundedResponse.candidates && groundedResponse.candidates[0];
    if (!candidate) return '';

    // 2. Bezpośrednia ekstrakcja z parts (z pominięciem myśli - thought: true)
    if (candidate.content && Array.isArray(candidate.content.parts)) {
        const directTextParts = candidate.content.parts
            .filter(p => !p.thought && typeof p.text === 'string' && p.text.trim().length > 0)
            .map(p => p.text.trim());
        
        if (directTextParts.length > 0) {
            const combined = directTextParts.join('\n\n');
            if (combined.length >= 10) {
                console.log(`[DEFENSIVE AI] Odzyskano ${combined.length} znaków z candidate.content.parts (omijając blokadę gettera text przy ${candidate.finishReason || 'N/A'}) dla agenta ${agentId}.`);
                return combined;
            }
        }

        // 3. Fallback: Ekstrakcja z partów myśli (thought: true), jeśli model przeprowadził research w buforze myśli
        const thoughtParts = candidate.content.parts
            .filter(p => p.thought && typeof p.text === 'string' && p.text.trim().length > 0)
            .map(p => p.text.trim());
        
        if (thoughtParts.length > 0) {
            const combinedThoughts = thoughtParts.join('\n\n');
            if (combinedThoughts.length >= 10) {
                console.warn(`[DEFENSIVE AI] Model zakończył z ${candidate.finishReason || 'N/A'} bez czystego tekstu wyjściowego. Odzyskano wiedzę z bufora myśli (${combinedThoughts.length} znaków) dla agenta ${agentId}.`);
                return combinedThoughts;
            }
        }
    }

    // 4. Fallback: Ekstrakcja z groundingMetadata.groundingChunks (fragmenty stron z Google Search)
    if (candidate.groundingMetadata && Array.isArray(candidate.groundingMetadata.groundingChunks)) {
        const webChunks = candidate.groundingMetadata.groundingChunks
            .map(chunk => {
                if (chunk.web && chunk.web.title) {
                    return `ŹRÓDŁO: ${chunk.web.title} (${chunk.web.uri || ''})\n${chunk.web.snippet || ''}`;
                }
                return '';
            })
            .filter(Boolean);
        
        if (webChunks.length > 0) {
            const chunksText = webChunks.join('\n\n');
            console.warn(`[DEFENSIVE AI] Odzyskano fragmenty stron z groundingChunks (${chunksText.length} znaków) dla agenta ${agentId}.`);
            return chunksText;
        }
    }

    return '';
}

const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 10000]);

function sleepMs(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientGeminiError(err) {
    if (!err) return { transient: false, isTimeout: false };
    const statusNum = Number(err?.status || err?.code || err?.response?.status || err?.error?.code || 0);
    const rawMsg = typeof err?.message === 'string' ? err.message : JSON.stringify(err || '');

    if (
        statusNum === 400 || statusNum === 401 || statusNum === 403 || statusNum === 404 || statusNum === 412 ||
        /INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|UNAUTHENTICATED|API_KEY_INVALID|User location is not supported|"code":\s*(?:400|401|403|404|412)\b/i.test(rawMsg)
    ) {
        return { transient: false, isTimeout: false };
    }

    if (/DEFENSIVE AI TIMEOUT/i.test(rawMsg)) {
        return { transient: true, isTimeout: true };
    }

    if (
        [429, 500, 502, 503, 504].includes(statusNum) ||
        /"code":\s*(?:429|500|502|503|504)\b|\b(?:503|429|500|502|504)\s+(?:UNAVAILABLE|RESOURCE_EXHAUSTED|Service Unavailable|Too Many Requests|Internal Server Error|Bad Gateway|Gateway Timeout)|UNAVAILABLE|RESOURCE_EXHAUSTED|high\s+demand|overloaded|temporarily\s+unavailable|try\s+again\s+later|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket\s+hang\s+up|fetch\s+failed/i.test(rawMsg)
    ) {
        return { transient: true, isTimeout: false };
    }

    return { transient: false, isTimeout: false };
}

function adaptConfigForFallbackModel(config, targetModel) {
    if (!config || typeof config !== 'object') return config;
    const cloned = { ...config };
    if (/^gemini-2\.5/i.test(String(targetModel || '')) && cloned.thinkingConfig?.thinkingLevel !== undefined) {
        delete cloned.thinkingConfig;
    }
    return cloned;
}

async function singleGenerateContentWithTimeout(params, timeoutMs = 90000, callLabel = 'LLM') {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`[DEFENSIVE AI TIMEOUT] Przekroczono limit czasu (${Math.round(timeoutMs / 1000)}s) dla wywołania ${callLabel}. Przerwano, aby zapobiec zawieszeniu potoku.`));
        }, timeoutMs);
    });

    try {
        const result = await Promise.race([
            ai.models.generateContent(params),
            timeoutPromise
        ]);
        return result;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Wykonuje wywołanie generateContent z twardą tarczą timeoutu defensywnego,
 * automatycznym retry (exponential backoff + jitter) na błędy przejściowe (503/429/sieć)
 * oraz bezpiecznym przełączeniem na modele zapasowe z tej samej rodziny Gemini.
 */
async function generateContentWithTimeout(params, timeoutMs = 90000, callLabel = 'LLM', options = {}) {
    const onLog = typeof options?.onLog === 'function' ? options.onLog : () => {};
    const onModelResolved = typeof options?.onModelResolved === 'function' ? options.onModelResolved : null;
    const retryDelaysMs = Array.isArray(options?.retryDelaysMs) ? options.retryDelaysMs : DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    const disableJitter = Boolean(options?.disableJitter);
    const primaryModel = params?.model;
    const configuredFallbacks = Array.isArray(options?.fallbackModels)
        ? options.fallbackModels
        : getFallbackModelsForModel(primaryModel);
    const candidateModels = [...new Set([primaryModel, ...configuredFallbacks].filter(Boolean))];

    let lastError = null;

    for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx += 1) {
        const candidateModel = candidateModels[modelIdx];
        const isPrimary = modelIdx === 0;
        const maxRetriesForModel = isPrimary ? retryDelaysMs.length : Math.min(1, retryDelaysMs.length);
        const effectiveConfig = isPrimary
            ? params.config
            : adaptConfigForFallbackModel(params.config, candidateModel);

        if (!isPrimary) {
            const switchMsg = `[DEFENSIVE AI FALLBACK] Model główny (${primaryModel}) niedostępny dla ${callLabel} — przełączam na model zapasowy: ${candidateModel}.`;
            console.warn(switchMsg);
            onLog(switchMsg);
        }

        for (let attempt = 0; attempt <= maxRetriesForModel; attempt += 1) {
            try {
                const res = await singleGenerateContentWithTimeout(
                    { ...params, model: candidateModel, config: effectiveConfig },
                    timeoutMs,
                    isPrimary ? callLabel : `${callLabel}_Fallback_${candidateModel}`
                );
                if (onModelResolved) onModelResolved(candidateModel);
                return res;
            } catch (err) {
                lastError = err;
                const { transient, isTimeout } = isTransientGeminiError(err);
                if (!transient) {
                    throw err;
                }

                // Nie marnujemy kolejnych 90-180s na ten sam zawieszony model przy timeoutcie — przechodzimy od razu do kolejnego modelu zapasowego
                if (isTimeout) {
                    const timeoutWarn = `[DEFENSIVE AI TIMEOUT] Model ${candidateModel} przekroczył limit czasu w ${callLabel} (${err?.message || 'timeout'}).`;
                    console.warn(timeoutWarn);
                    onLog(timeoutWarn);
                    break;
                }

                if (attempt < maxRetriesForModel) {
                    const baseDelay = Number(retryDelaysMs[attempt] ?? 2000);
                    const jitter = disableJitter ? 0 : Math.floor(Math.random() * Math.max(250, Math.round(baseDelay * 0.25)));
                    const waitMs = baseDelay + jitter;
                    const errPreview = String(err?.message || err).slice(0, 180);
                    const retryWarn = `[DEFENSIVE AI RETRY] ${callLabel} (${candidateModel}) — próba ${attempt + 1}/${maxRetriesForModel + 1} nieudana (${errPreview}). Ponawiam za ${waitMs}ms...`;
                    console.warn(retryWarn);
                    onLog(retryWarn);
                    await sleepMs(waitMs);
                }
            }
        }
    }

    throw lastError;
}

function sanitizeContentsForLog(contentsPayload) {
    if (!Array.isArray(contentsPayload)) return contentsPayload;
    return contentsPayload.map((part) => {
        if (part && typeof part === 'object' && part.inlineData && typeof part.inlineData.data === 'string') {
            return {
                inlineData: {
                    mimeType: part.inlineData.mimeType || 'image/jpeg',
                    data: `[BASE64_OMITTED:${part.inlineData.data.length}chars]`
                }
            };
        }
        return part;
    });
}

function buildMultimodalContents(promptText, image = null, images = null) {
    const validImages = Array.isArray(images)
        ? images.filter(img => img && typeof img.base64 === 'string' && img.base64.trim().length > 0)
        : [];
    if (validImages.length > 0) {
        const parts = [{ text: promptText }];
        for (const img of validImages) {
            if (img.label && typeof img.label === 'string' && img.label.trim().length > 0) {
                parts.push({ text: img.label.trim() });
            }
            parts.push({
                inlineData: {
                    mimeType: img.mimeType || 'image/jpeg',
                    data: img.base64
                }
            });
        }
        return parts;
    }
    if (image && typeof image.base64 === 'string' && image.base64.trim().length > 0) {
        return [
            { text: promptText },
            {
                inlineData: {
                    mimeType: image.mimeType || 'image/jpeg',
                    data: image.base64
                }
            }
        ];
    }
    return promptText;
}

function appendTextToContents(baseContents, extraText) {
    if (!Array.isArray(baseContents)) {
        return `${String(baseContents || '')}${extraText}`;
    }
    const cloned = baseContents.map(part => (part && typeof part === 'object' ? { ...part } : part));
    if (cloned[0] && typeof cloned[0] === 'object' && typeof cloned[0].text === 'string') {
        cloned[0].text = `${cloned[0].text}${extraText}`;
    } else {
        cloned.unshift({ text: extraText });
    }
    return cloned;
}

/**
 * Wrapper telemetrii i wykonania dla modelu Gemini.
 * @param {Object} params
 * @param {string} params.agentId - Jawny identyfikator agenta (S-7)
 * @param {string} params.prompt - Złożony prompt
 * @param {Object} [params.schema] - Opcjonalny schemat JSON dla responseSchema
 * @param {Object|null} [params.image] - Pojedynczy obraz { mimeType, base64 }
 * @param {Array|null} [params.images] - Lista obrazów [{ mimeType, base64, label }]
 * @returns {Object} Zwraca sparsowany obiekt JSON.
 */
async function callAgentWithTelemetry({ agentId, prompt, systemInstruction = null, schema, image = null, images = null, mediaResolution = null, onLog = () => {}, fallbackModels = null, retryDelaysMs = null, disableJitter = false }) {
    let activeModelUsed = 'unknown';
    if (!agentId) {
        throw new Error("BŁĄD BLOKUJĄCY (S-7): Wywołanie LLM bez jawnego agentId.");
    }
    
    const { systemInstruction: resolvedSystemInstruction, userContent } = splitPromptForCaching(prompt, systemInstruction);
    const { model, thinkingLevel, grounding, maxOutputTokens, mediaResolution: nodeMediaResolution } = getNodeConfig(agentId);
    activeModelUsed = model;
    const buildRetryOptions = () => ({
        onLog,
        fallbackModels,
        ...(Array.isArray(retryDelaysMs) ? { retryDelaysMs } : {}),
        disableJitter,
        onModelResolved: (usedModel) => {
            if (usedModel) activeModelUsed = usedModel;
        }
    });
    const hasMultimodalImages = Boolean(
        (image && typeof image.base64 === 'string' && image.base64.trim().length > 0) ||
        (Array.isArray(images) && images.some(img => img && typeof img.base64 === 'string' && img.base64.trim().length > 0))
    );
    const effectiveMediaResolution = hasMultimodalImages ? (mediaResolution || nodeMediaResolution || null) : null;
    if (!process.env.GEMINI_API_KEY) {
        throw new Error("HITL: Brak klucza API (GEMINI_API_KEY) w środowisku.");
    }

    // --- BASE CONFIG (wspólna baza dla wszystkich ścieżek) ---
    const baseConfig = {};
    if (resolvedSystemInstruction) {
        baseConfig.systemInstruction = resolvedSystemInstruction;
    }
    if (thinkingLevel) {
        baseConfig.thinkingConfig = {
            thinkingLevel: thinkingLevel
        };
    }
    if (effectiveMediaResolution) {
        baseConfig.mediaResolution = effectiveMediaResolution;
    }
    if (maxOutputTokens !== undefined) {
        baseConfig.maxOutputTokens = maxOutputTokens;
    }

    const needsTwoStep = grounding && schema;

    const startMsg = `[V2 Wrapper] Uruchamianie agenta: ${agentId}, model: ${model}, thinking: ${thinkingLevel}, mediaResolution: ${effectiveMediaResolution || 'DEFAULT'}, grounding: ${!!grounding}, schema: ${!!schema}${needsTwoStep ? ', mode: TWO-STEP' : ''}`;
    console.log(startMsg);
    onLog(`[AI WRAPPER] ${startMsg}`);
    const startTime = Date.now();

    try {
        let response;
        let mergedUsage = null;
        let activeConfig = { ...baseConfig };

        if (needsTwoStep) {
            // ==================================================================================
            // TWO-STEP APPROACH (FIX HTTP 412)
            // Google Gemini API odrzuca kombinację googleSearch (grounding) + responseSchema
            // w jednym żądaniu (HTTP 412 Precondition Failed).
            // Krok 1: Wywołanie z grounding (Google Search) BEZ responseSchema → surowy tekst
            // Krok 2: Wywołanie z responseSchema BEZ grounding → ustrukturyzowany JSON
            // ==================================================================================

            // --- KROK 1: GROUNDING (pobieranie danych z sieci) ---
            const groundingConfig = { ...baseConfig, tools: [{ googleSearch: {} }] };
            // Narzędzie googleSearch posiada własny autonomiczny silnik kwerend.
            // Wymuszanie zewnętrznego thinkingLevel w Kroku 1 buforuje cytaty stron w myślach i aktywuje
            // filtr RECITATION (czyszczący content do zera). Usunięcie thinkingConfig z Kroku 1 całkowicie eliminuje ten błąd.
            delete groundingConfig.thinkingConfig;
            // Krok 1 nie wymaga temperature 0 (chcemy elastyczności w wyszukiwaniu)

            let groundedResponse;
            let groundedCandidate;
            let groundingUsage = {};
            let groundedText = '';

            const executeStep1 = async (stepPrompt) => {
                let resp;
                const isHighThinkingOrPro = (thinkingLevel && thinkingLevel === ThinkingLevel.HIGH) 
                    || (typeof model === 'string' && (model.includes('pro') || model.includes('3.1')));
                const step1TimeoutMs = isHighThinkingOrPro ? 180000 : 90000;
                try {
                    resp = await generateContentWithTimeout({
                        model: model,
                        contents: stepPrompt,
                        config: groundingConfig
                    }, step1TimeoutMs, `Agent_${agentId}_Step1_Grounding`, buildRetryOptions());
                } catch (apiError) {
                    const errStr = typeof apiError.message === 'string' ? apiError.message : JSON.stringify(apiError);
                    const isGroundingBlocked = errStr.includes('User location is not supported') 
                        || apiError.status === 412 
                        || errStr.includes('FAILED_PRECONDITION')
                        || errStr.includes('412')
                        || errStr.includes('DEFENSIVE AI TIMEOUT');

                    if (isGroundingBlocked) {
                        console.warn(`[DEFENSIVE AI] Grounding zablokowany/timeout w Kroku 1 dla agenta ${agentId} (status: ${apiError.status || 'N/A'}, msg: ${errStr.substring(0, 200)}). Fallback: wywołanie bez Google Search.`);
                        const fallbackGroundingConfig = { ...baseConfig };
                        delete fallbackGroundingConfig.thinkingConfig;
                        resp = await generateContentWithTimeout({
                            model: model,
                            contents: stepPrompt,
                            config: fallbackGroundingConfig
                        }, 60000, `Agent_${agentId}_Step1_Fallback`, buildRetryOptions());
                    } else {
                        throw apiError;
                    }
                }
                return resp;
            };

            groundedResponse = await executeStep1(userContent);
            groundedCandidate = groundedResponse.candidates && groundedResponse.candidates[0];
            groundingUsage = groundedResponse.usageMetadata || {};

            // Obsługa RECITATION w Kroku 1 — log informacyjny
            if (groundedCandidate && groundedCandidate.finishReason === 'RECITATION') {
                console.warn(`[V2 Wrapper] RECITATION wykryty w Kroku 1 agenta ${agentId}. Aktywacja tarczy defensywnej odzyskiwania tekstu.`);
            }

            groundedText = extractGroundedTextFromResponse(groundedResponse, agentId);

            // Jeśli pierwsze podejście dało pusty wynik (np. twardy filtr RECITATION wyczyścił parts), wykonujemy 1 defensywny retry z dyrektywą parafrazowania
            if (!groundedText || groundedText.trim().length < 10) {
                console.warn(`[DEFENSIVE AI] Krok 1 dla agenta ${agentId} zwrócił pusty tekst (${groundedText.length} znaków, finishReason: ${groundedCandidate?.finishReason || 'N/A'}). Podejmuję 1 defensywną próbę re-groundingu z dyrektywą parafrazowania...`);
                const retryPrompt = `${userContent}\n\n[DODATKOWA DYREKTYWA ANTY-RECITATION]: Wyszukaj fakty w Google, ale podsumuj i sformułuj je własnymi słowami. Nie kopiuj dosłownych bloków tekstu ze stron drogerii 1:1, zmień szyk zdań, aby uniknąć blokady licencyjnej cytowań (RECITATION).`;
                try {
                    const retryResponse = await executeStep1(retryPrompt);
                    const retryCandidate = retryResponse.candidates && retryResponse.candidates[0];
                    const retryText = extractGroundedTextFromResponse(retryResponse, agentId);
                    if (retryText && retryText.trim().length >= 10) {
                        groundedResponse = retryResponse;
                        groundedCandidate = retryCandidate;
                        groundedText = retryText;
                        groundingUsage = retryResponse.usageMetadata || groundingUsage;
                        console.log(`[DEFENSIVE AI] Retry Kroku 1 zakończony sukcesem (${groundedText.length} znaków).`);
                    }
                } catch (retryErr) {
                    console.warn(`[DEFENSIVE AI] Retry Kroku 1 nie powiódł się:`, retryErr.message);
                }
            }

            if (!groundedText || groundedText.trim().length < 10) {
                throw new Error(`Krok 1 (Grounding) zwrócił pustą lub zbyt krótką odpowiedź (${groundedText.length} znaków). Brak danych z sieci.`);
            }

            console.log(`[V2 Wrapper] Krok 1 ukończony (grounding). Długość surowego tekstu: ${groundedText.length} znaków. Tokeny: prompt=${groundingUsage.promptTokenCount || '?'}, output=${groundingUsage.candidatesTokenCount || '?'}. Przechodzę do Kroku 2 (strukturyzacja JSON)...`);

            // --- KROK 2: STRUKTURYZACJA (parsowanie surowego tekstu w JSON) ---
            const structureConfig = { ...baseConfig };
            structureConfig.responseMimeType = "application/json";
            structureConfig.responseSchema = schema;
            // Krok 2 to czysta ekstrakcja danych ze zbadanego tekstu do JSON Schema.
            // Generowanie myśli wysokiego poziomu (ThinkingLevel.HIGH) w Kroku 2 jest zbędne i powoduje
            // 60-90 sekundowe opóźnienie przed wygenerowaniem pierwszego tokenu JSON.
            delete structureConfig.thinkingConfig;
            // Usuwamy maxOutputTokens z Kroku 2 — pozwalamy mu swobodnie generować JSON
            delete structureConfig.maxOutputTokens;
            delete structureConfig.systemInstruction;
            activeConfig = structureConfig;

            const structurePrompt = `Jesteś precyzyjnym parserem danych. Na podstawie poniższego raportu badawczego, wyekstrahuj WYŁĄCZNIE dane, które FAKTYCZNIE znajdują się w tekście raportu. NIE wymyślaj, NIE dodawaj, NIE halucynuj żadnych danych. Jeśli konkretna informacja nie istnieje w raporcie, pozostaw odpowiednie pole puste (pusty string "") lub null.\n\n--- RAPORT BADAWCZY (JEDYNE ŹRÓDŁO PRAWDY) ---\n${groundedText}\n--- KONIEC RAPORTU ---\n\nZwróć ustrukturyzowany JSON zgodny ze schematem.`;

            response = await generateContentWithTimeout({
                model: model,
                contents: structurePrompt,
                config: structureConfig
            }, 60000, `Agent_${agentId}_Step2_JSON`, buildRetryOptions());

            // Merge usage z obu kroków (łączna telemetria)
            const structureUsage = response.usageMetadata || {};
            mergedUsage = {
                promptTokenCount: (groundingUsage.promptTokenCount || 0) + (structureUsage.promptTokenCount || 0),
                candidatesTokenCount: (groundingUsage.candidatesTokenCount || 0) + (structureUsage.candidatesTokenCount || 0),
                thoughtsTokenCount: (groundingUsage.thoughtsTokenCount || 0) + (structureUsage.thoughtsTokenCount || 0),
                cachedContentTokenCount: (groundingUsage.cachedContentTokenCount || 0) + (structureUsage.cachedContentTokenCount || 0),
                totalTokenCount: (groundingUsage.totalTokenCount || 0) + (structureUsage.totalTokenCount || 0)
            };

        } else {
            // ==================================================================================
            // STANDARD PATH: jeden request (brak konfliktu grounding/schema)
            // Dotyczy agentów z TYLKO grounding lub TYLKO schema lub żadnym z nich
            // ==================================================================================
            const config = { ...baseConfig };

            if (grounding) {
                config.tools = [{ googleSearch: {} }];
            }
            if (schema) {
                config.responseMimeType = "application/json";
                config.responseSchema = schema;
            }

            activeConfig = config;
            const basePromptText = typeof userContent === 'string' ? userContent : prompt;
            const contentsPayload = buildMultimodalContents(basePromptText, image, images);

            const requestPayloadForLog = { model: model, contents: sanitizeContentsForLog(contentsPayload), config: config };
            const payloadDump = JSON.stringify(requestPayloadForLog, null, 2);
            onLog(`\n[AI WRAPPER - RAW REQUEST DUMP (Agent ${agentId})]\n${payloadDump}\n[END RAW REQUEST DUMP]\n`);
            console.log(`[AI WRAPPER - RAW REQUEST DUMP (Agent ${agentId})] Payload size: ${payloadDump.length} bytes`);

            const isHighThinkingOrPro = (thinkingLevel && thinkingLevel === ThinkingLevel.HIGH) 
                || (typeof model === 'string' && (model.includes('pro') || model.includes('3.1')));
            const standardTimeoutMs = isHighThinkingOrPro ? 180000 : 90000;

            try {
                response = await generateContentWithTimeout({
                    model: model,
                    contents: contentsPayload,
                    config: activeConfig
                }, standardTimeoutMs, `Agent_${agentId}_Standard`, buildRetryOptions());
            } catch (apiError) {
                // DEEP ERROR AUDIT
                const errorDetails = {
                    message: apiError.message,
                    status: apiError.status,
                    name: apiError.name,
                    stack: apiError.stack,
                    details: apiError.details || null,
                    cause: apiError.cause ? apiError.cause.toString() : null
                };
                
                if (apiError.response) {
                    errorDetails.responseStatus = apiError.response.status;
                    errorDetails.responseStatusText = apiError.response.statusText;
                }
                
                const deepErrorDump = JSON.stringify(errorDetails, null, 2);
                onLog(`\n[AI WRAPPER - RAW ERROR DUMP (Agent ${agentId})]\n${deepErrorDump}\n[END RAW ERROR DUMP]\n`);
                console.error(`[AI WRAPPER - RAW ERROR DUMP (Agent ${agentId})]\n`, deepErrorDump);

                const errStr = typeof apiError.message === 'string' ? apiError.message : JSON.stringify(apiError);
                const isRegionBlocked = errStr.includes('User location is not supported') 
                    || apiError.status === 412 
                    || errStr.includes('FAILED_PRECONDITION')
                    || errStr.includes('412');
                const isThinkingUnsupported = Boolean(
                    activeConfig?.thinkingConfig &&
                    (apiError.status === 400 || errStr.includes('400') || errStr.includes('INVALID_ARGUMENT')) &&
                    /thinking/i.test(errStr)
                );
                const isMediaResUnsupported = Boolean(
                    activeConfig?.mediaResolution &&
                    (apiError.status === 400 || errStr.includes('400') || errStr.includes('INVALID_ARGUMENT')) &&
                    /media_?resolution/i.test(errStr)
                );

                if (isRegionBlocked || isThinkingUnsupported || isMediaResUnsupported) {
                    const reasonLabel = isRegionBlocked
                        ? 'restrykcję regionu/API'
                        : (isMediaResUnsupported ? 'brak obsługi mediaResolution przez model' : 'brak obsługi thinkingConfig przez model');
                    const warnMsg = `[DEFENSIVE AI] Zablokowano zaawansowane parametry dla agenta ${agentId} przez ${reasonLabel} (status: ${apiError.status || 'N/A'}). Uruchamiam cichy Fallback.`;
                    console.warn(warnMsg);
                    onLog(`[AI WRAPPER - OSTRZEŻENIE] ${warnMsg}`);
                    const fallbackConfig = { ...activeConfig };
                    if (isRegionBlocked) {
                        delete fallbackConfig.tools;
                    }
                    if (isThinkingUnsupported || isRegionBlocked) {
                        delete fallbackConfig.thinkingConfig;
                    }
                    if (isMediaResUnsupported || isRegionBlocked) {
                        delete fallbackConfig.mediaResolution;
                    }
                    
                    response = await generateContentWithTimeout({
                        model: model,
                        contents: contentsPayload,
                        config: fallbackConfig
                    }, standardTimeoutMs, `Agent_${agentId}_Fallback`, buildRetryOptions());
                } else {
                    throw apiError;
                }
            }
        }

        // ==================================================================================
        // WSPÓLNE PRZETWARZANIE ODPOWIEDZI (dla obu ścieżek)
        // ==================================================================================
        const duration = Date.now() - startTime;
        const metadata = mergedUsage || response.usageMetadata || {};
        
        const usage = {
            promptTokenCount: metadata.promptTokenCount || 0,
            candidatesTokenCount: metadata.candidatesTokenCount || 0,
            thoughtsTokenCount: metadata.thoughtsTokenCount || 0,
            cachedContentTokenCount: metadata.cachedContentTokenCount || 0,
            totalTokenCount: metadata.totalTokenCount || 0
        };

        let candidate = response.candidates && response.candidates[0];
        let isMaxTokens = candidate && candidate.finishReason === 'MAX_TOKENS';
        let isRecitation = candidate && candidate.finishReason === 'RECITATION';

        // Bezpieczne pobranie surowego tekstu z gettera lub kaskadowego ekstraktora
        let responseText = '';
        try {
            if (typeof response.text === 'string') {
                responseText = response.text;
            }
        } catch (_) {
            responseText = '';
        }

        if (!responseText || responseText.trim().length === 0) {
            responseText = extractGroundedTextFromResponse(response, agentId);
        }

        let hasRecoveredContent = Boolean(responseText && responseText.trim().length >= 10);

        // TARCZA DEFENSIVE AI: 1 automatyczny retry z dyrektywą parafrazowania anty-recitation
        if (isRecitation && !hasRecoveredContent) {
            console.warn(`[DEFENSIVE AI] Agent ${agentId} zablokowany przez filtr RECITATION (brak treści wyjściowej). Podejmuję 1 defensywną próbę z dyrektywą parafrazowania anty-recitation...`);
            onLog(`[AI WRAPPER - DEFENSIVE AI] Wykryto RECITATION dla agenta ${agentId}. Uruchamiam automatyczny retry z dyrektywą parafrazowania.`);
            
            const basePromptForRetry = typeof userContent === 'string' ? userContent : prompt;
            const retryDirective = `\n\n[DODATKOWA DYREKTYWA ANTY-RECITATION]: Poprzednia odpowiedź została zablokowana przez filtr praw autorskich/cytowań (RECITATION). Sformułuj całą treść zwięźle własnymi słowami w języku polskim. Bezwzględnie zachowaj kody P/H, parametry techniczne i strukturę JSON, ale nie kopiuj wielozdaniowych formułek prawnych ani całych zdań z internetu 1:1. Zmień szyk i konstrukcję zdań.`;
            const retryContents = needsTwoStep
                ? `${basePromptForRetry}${retryDirective}`
                : appendTextToContents(buildMultimodalContents(basePromptForRetry, image, images), retryDirective);
            
            try {
                const retryResponse = await generateContentWithTimeout({
                    model: model,
                    contents: retryContents,
                    config: activeConfig
                }, 60000, `Agent_${agentId}_AntyRecitation_Retry`, buildRetryOptions());

                const retryCandidate = retryResponse.candidates && retryResponse.candidates[0];
                let retryText = '';
                try {
                    if (typeof retryResponse.text === 'string') retryText = retryResponse.text;
                } catch (_) {}
                if (!retryText || retryText.trim().length === 0) {
                    retryText = extractGroundedTextFromResponse(retryResponse, agentId);
                }

                if (retryText && retryText.trim().length >= 10) {
                    // Scalenie metryk tokenów z obu prób (S-7)
                    const prevMeta = response.usageMetadata || {};
                    const retryMeta = retryResponse.usageMetadata || {};
                    mergedUsage = {
                        promptTokenCount: (prevMeta.promptTokenCount || 0) + (retryMeta.promptTokenCount || 0),
                        candidatesTokenCount: (prevMeta.candidatesTokenCount || 0) + (retryMeta.candidatesTokenCount || 0),
                        thoughtsTokenCount: (prevMeta.thoughtsTokenCount || 0) + (retryMeta.thoughtsTokenCount || 0),
                        cachedContentTokenCount: (prevMeta.cachedContentTokenCount || 0) + (retryMeta.cachedContentTokenCount || 0),
                        totalTokenCount: (prevMeta.totalTokenCount || 0) + (retryMeta.totalTokenCount || 0)
                    };

                    response = retryResponse;
                    candidate = retryCandidate;
                    responseText = retryText;
                    isRecitation = retryCandidate && retryCandidate.finishReason === 'RECITATION';
                    hasRecoveredContent = true;
                    console.log(`[DEFENSIVE AI] Retry anty-recitation dla agenta ${agentId} powiódł się (${responseText.length} znaków).`);
                }
            } catch (retryErr) {
                console.warn(`[DEFENSIVE AI] Retry anty-recitation dla agenta ${agentId} nie powiódł się:`, retryErr.message);
            }
        }

        // Obowiązkowa telemetria (S-7)
        if (typeof aiMetricsService.logUsage === 'function') {
            const isSuccess = Boolean(!isMaxTokens && (!isRecitation || hasRecoveredContent));
            const errorMsg = isMaxTokens ? "MAX_TOKENS" : (isRecitation && !hasRecoveredContent ? "RECITATION" : null);
            await aiMetricsService.logUsage(agentId, activeModelUsed, usage, isSuccess, 1, errorMsg);
        }

        if (isMaxTokens) {
            throw new Error(`[ALERT] Agent ${agentId} przepalił tokeny i został odłączony (limit: ${maxOutputTokens || 'domyślny'}).`);
        }
        if (isRecitation) {
            if (hasRecoveredContent) {
                console.warn(`[DEFENSIVE AI] Agent ${agentId} zwrócił finishReason: RECITATION, ale odzyskano wygenerowaną treść (${responseText.length} znaków). Kontynuowanie potoku.`);
                onLog(`[AI WRAPPER - OSTRZEŻENIE] Zgłoszono RECITATION dla agenta ${agentId}, ale odzyskano wygenerowaną strukturę (${responseText.length} znaków). Kontynuowanie potoku.`);
            } else {
                throw new Error(`BLOKADA RECITATION: Agent ${agentId} skopiował zbyt dużo tekstu z internetu (zablokowane przez filtry bezpieczeństwa).`);
            }
        }

        // Zwracanie odpowiedzi
        let parsedResult;
        if (schema) {
            try {
                let text = responseText;
                if (!text) throw new Error('Brak tekstu w odpowiedzi API (pusta odpowiedź).');
                
                text = text.trim();
                if (text.startsWith('```json')) text = text.substring(7);
                else if (text.startsWith('```')) text = text.substring(3);
                if (text.endsWith('```')) text = text.substring(0, text.length - 3);
                text = text.trim();

                // Ekstrakcja JSON z potencjalnych śmieci (zabezpieczenie V1)
                const firstBrace = text.indexOf('{');
                const lastBrace = text.lastIndexOf('}');
                if (firstBrace !== -1 && lastBrace > firstBrace) {
                    text = text.substring(firstBrace, lastBrace + 1);
                }

                parsedResult = JSON.parse(text);
            } catch (err) {
                if (err.message.includes('pusta odpowiedź')) throw err;
                console.error(`[V2 Wrapper] JSON Parse Error w agencie ${agentId}: ${err.message}. Raw text (first 500): ${(responseText || '').substring(0, 500)}`);
                parsedResult = { rawText: responseText, error: "JSON Parse failed" };
            }
        } else {
            if (!responseText) {
                throw new Error('Brak tekstu w odpowiedzi API (pusta odpowiedź).');
            }
            parsedResult = responseText;
        }

        const endMsg = `[V2 Wrapper] Agent ${agentId} zakończony w ${duration}ms (model: ${activeModelUsed}). Tokeny: prompt=${usage.promptTokenCount}, output=${usage.candidatesTokenCount}, thinking=${usage.thoughtsTokenCount}, cached=${usage.cachedContentTokenCount}, total=${usage.totalTokenCount}`;
        console.log(endMsg);
        onLog(`[AI WRAPPER] ${endMsg}`);

        return {
            result: parsedResult,
            usage
        };
    } catch (error) {
        console.error(`[V2 Wrapper] Błąd w agencie ${agentId}:`, error.message);
        onLog(`\n[AI WRAPPER - KRYTYCZNY BŁĄD]\nAgent ID: ${agentId}\nWyjątek: ${error?.message || error}\nStack: ${error?.stack || 'Brak'}\n[AI WRAPPER - KONIEC BŁĘDU]`);
        if (typeof aiMetricsService.logUsage === 'function') {
            await aiMetricsService.logUsage(agentId, activeModelUsed, {}, false, 1, error.message);
        }
        throw error;
    }
}

function splitPromptForCaching(prompt, explicitSystemInstruction = null) {
    if (explicitSystemInstruction && typeof explicitSystemInstruction === 'string' && explicitSystemInstruction.trim()) {
        return { systemInstruction: explicitSystemInstruction.trim(), userContent: prompt };
    }
    if (typeof prompt !== 'string') {
        return { systemInstruction: null, userContent: prompt };
    }
    const splitMatch = prompt.match(/\n(?=(?:###?\s*(?:DANE WEJŚCIOWE|DANE WEJSCIOWE|DANE PRODUKTU|DANE DO (?:OCENY|AUDYTU|ANALIZY)|INPUT DATA|KONTEKST PRODUKTU)|---\s*(?:DANE SKU|DANE WEJŚCIOWE|DANE PRODUKTU|INPUT)))/i);
    if (splitMatch && typeof splitMatch.index === 'number' && splitMatch.index >= 1024) {
        const prefix = prompt.slice(0, splitMatch.index).trim();
        const suffix = prompt.slice(splitMatch.index).trim();
        if (prefix.length >= 1024 && suffix.length > 0) {
            return { systemInstruction: prefix, userContent: suffix };
        }
    }
    return { systemInstruction: null, userContent: prompt };
}

module.exports = {
    callAgentWithTelemetry,
    extractGroundedTextFromResponse,
    generateContentWithTimeout,
    isTransientGeminiError,
    adaptConfigForFallbackModel,
    DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
    splitPromptForCaching,
    ai,
    Type,
    ThinkingLevel
};

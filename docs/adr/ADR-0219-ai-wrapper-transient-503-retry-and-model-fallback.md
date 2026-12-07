# ADR-0219: Tarcza Retry (Exponential Backoff) i Fallback Modelowy dla Przeciążeń Gemini API (`503 UNAVAILABLE` / `429`)

**Status:** Zaakceptowano i wdrożono  
**Data:** 2026-12-07  
**Obszar:** `offer-optimizer-v2` ([`ai.wrapper.js`](../../src/modules/offer-optimizer-v2/ai.wrapper.js), [`nodes.config.js`](../../src/modules/offer-optimizer-v2/config/nodes.config.js))

## 1. Kontekst incydentu
Podczas generowania oferty w węźle **A6** zewnętrzne API Google Gemini zwróciło błąd przejściowy:
`{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}`.

Dotychczasowa funkcja `generateContentWithTimeout` w `ai.wrapper.js` wykonywała wyłącznie 1 próbę na jednym modelu (`gemini-3.8-flash`), przez co pojedynczy skok obciążenia u dostawcy natychmiast zatrzymywał cały potok w stanie HITL.

## 2. Decyzja architektoniczna
1. **Łańcuchy modeli zapasowych w [`src/modules/offer-optimizer-v2/config/nodes.config.js`](../../src/modules/offer-optimizer-v2/config/nodes.config.js):**
   - Konfiguracja główna węzłów (`nodesConfig`) pozostaje nienaruszona (`config.test.js` w 100% zgodny).
   - Dodano `MODEL_FALLBACK_CHAINS` oraz `getFallbackModelsForModel(modelName)` na podstawie modeli aktywnych na kluczu API:
     - `gemini-3.8-flash` -> `['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-2.5-flash']`
     - `gemini-3.1-pro-preview` -> `['gemini-2.5-pro', 'gemini-3.8-flash']`
2. **Odporna obsługa retry + fallback w [`src/modules/offer-optimizer-v2/ai.wrapper.js`](../../src/modules/offer-optimizer-v2/ai.wrapper.js):**
   - `isTransientGeminiError(err)`: wykrywa wyłącznie błędy przejściowe (`503`, `429`, `500`, `502`, `504`, `UNAVAILABLE`, `RESOURCE_EXHAUSTED`, `high demand`, `overloaded`, błędy sieciowe oraz `DEFENSIVE AI TIMEOUT`), nigdy nie ponawiając błędów trwałych (`400 INVALID_ARGUMENT`, `401`, `403`, `404`, `412 FAILED_PRECONDITION`).
   - `generateContentWithTimeout`: na modelu głównym wykonuje próbę początkową oraz do 3 ponowień z opóźnieniem `2s -> 5s -> 10s` + losowym jitterem (przy `DEFENSIVE AI TIMEOUT` nie dubluje czekania na zawieszonym modelu, tylko od razu przełącza na kolejny model zapasowy). Po wyczerpaniu prób przełącza się automatycznie na łańcuch zapasowy.
   - `adaptConfigForFallbackModel(config, targetModel)`: automatycznie usuwa `thinkingConfig.thinkingLevel` przy przejściu na serię `gemini-2.5-*`, zapobiegając błędowi `400 INVALID_ARGUMENT`.
   - `callAgentWithTelemetry`: przekazuje faktycznie użyty `activeModelUsed` do `aiMetricsService.logUsage` i logów diagnostycznych we wszystkich ścieżkach (`Step1_Grounding`, `Step1_Fallback`, `Step2_JSON`, `Standard`, `Fallback`, `AntyRecitation_Retry`).

## 3. Weryfikacja
- `node --check` na `nodes.config.js` oraz `ai.wrapper.js`: **PASS**.
- [`ai.wrapper.resilience.test.js`](../../src/modules/offer-optimizer-v2/tests/ai.wrapper.resilience.test.js) + `config.test.js`: **10/10 PASS**.
- Pełna suita `node --test src/modules/offer-optimizer-v2/tests/*.test.js`: **`432/432 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), przywrócono `google_suggest_faq_cache.json`.

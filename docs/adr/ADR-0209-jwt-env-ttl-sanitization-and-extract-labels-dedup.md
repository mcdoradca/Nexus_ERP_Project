# ADR-0209: Sanityzacja `JWT_EXPIRES_IN` (Sekundy vs Milisekundy, Podłoga `12h`), Deduplikacja Payloadu `extract-labels` i Diagnostyka TTL

- **Status:** Wdrożono i zweryfikowano testami (`392/392 PASS`, ESLint `0` nowych błędów, `vite build` PASS `17.10s`)
- **Data:** 2026-12-01
- **Powiązania:** ADR-0207, ADR-0208

## 1. Kontekst i analiza problemu
Po wdrożeniu na produkcję (`n-e-s.it`, build `index-DvAm3T8w.js`) świeżo zalogowany użytkownik po załadowaniu zdjęcia produktu i kliknięciu skanowania Vision (`POST /api/offer-optimizer/extract-labels`) został natychmiast wylogowany z odpowiedzią `401` (`code: "AUTH_TOKEN_EXPIRED"`, `error: "Sesja wygasła. Zaloguj się ponownie."`) oraz błędem `net::ERR_CONNECTION_RESET`.

Analiza kodu ujawniła trzy przyczyny:
1. **Pułapka `jsonwebtoken` dla numerycznego `process.env.JWT_EXPIRES_IN` ([auth.service.js](file:///z:/Nexus_ERP_Project/src/modules/auth/auth.service.js)):** od ADR-0207 funkcja `getJwtExpiresIn()` przekazywała surowy string `process.env.JWT_EXPIRES_IN` bezpośrednio do `jwt.sign(..., { expiresIn })`. W bibliotece `jsonwebtoken` (`ms`) czysto numeryczny string bez jednostki (np. `"86400"` lub `"3600"`) jest interpretowany jako **milisekundy**, przez co `"86400"` dawało **86 sekund** ważności tokena (a `"3600"` — zaledwie **3 sekundy**), powodując wygaśnięcie świeżej sesji niemal od razu po zalogowaniu.
2. **3-krotna duplikacja zdjęć base64 w `extract-labels` ([UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx)):** `handleExtractLabels` wysyłało jednocześnie `backImageUrl`, `backImageUrls` oraz `backImageSlots`, chociaż [offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js#L1608-L1627) przy podanym `backImageSlots` w ogóle nie używa dwóch pozostałych pól — co potrajało payload JSON i sprzyjało błędom `net::ERR_CONNECTION_RESET`.
3. **Nieczytelna diagnostyka `401` w konsoli Chrome ([App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx)):** `console.warn(..., authDiag)` bez serializacji wypisywało zwinięte `Object` bez informacji o faktycznym TTL (`exp - iat`) tokena.

## 2. Decyzja architektoniczna

1. **Sanityzacja `process.env.JWT_EXPIRES_IN` i twarda podłoga `12h` ([auth.service.js](file:///z:/Nexus_ERP_Project/src/modules/auth/auth.service.js)):**
   - Dodano `MIN_ENV_JWT_TTL_SEC = 12 * 3600`, `parseJwtExpiresInToSeconds(rawValue)` oraz `resolveSafeJwtExpiresIn(rawValue)`.
   - Czysto numeryczne stringi (`/^\d+$/`, np. `'86400'`, `'604800'`) są konwertowane na liczbę sekund (`Number`), aby `jsonwebtoken` traktował je jako sekundy, a nie milisekundy.
   - Wartości niepoprawne lub krótsze niż `12h` wymuszają fallback do `DEFAULT_JWT_EXPIRES_IN = '7d'` z jednorazowym ostrzeżeniem `console.warn`. Jawne wywołania `issueUserToken(user, { expiresIn })` zachowują respektowanie przekazanego parametru.

2. **Deduplikacja payloadu `extract-labels` ([UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx)):**
   - W `handleExtractLabels` usunięto redundantne `backImageUrl` i `backImageUrls`, pozostawiając `frontImageUrl` oraz `backImageSlots`.

3. **Inspekcja TTL JWT i czytelne logi `401` ([authSession.js](file:///z:/Nexus_ERP_Project/frontend/src/utils/authSession.js), [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx)):**
   - Wydzielono wspólny dekoder `parseJwtPayload` oraz funkcję `inspectJwtClaims(jwtToken, nowMs)` zwracającą `{ iatSec, expSec, ttlSec, remainingSec }`.
   - W `App.jsx`: `handleLogin` ostrzega w konsoli, jeśli serwer wystawił token o `ttlSec < 3600`, a response interceptor rozszerza `authDiag` o `tokenTtlSec` i `tokenRemainingSec` i wypisuje go przez `JSON.stringify(authDiag)`.

## 3. Weryfikacja
- `node --check` na `auth.service.js` oraz `auth.session.resilience.test.js` — **PASS (`exit 0`)**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`392/392 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`, w tym nowy test `ADR-0209` w [auth.session.resilience.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/auth.session.resilience.test.js)); po testach przywrócono `google_suggest_faq_cache.json`.
- ESLint (`frontend/`): `authSession.js` — **`0` błędów**; `App.jsx` — **`0` nowych błędów** (`34` wcześniejsze i `1` ostrzeżenie na nietkniętych liniach `132..1030`); `UnifiedProductPipelineView.jsx` — **`0` nowych błędów** (`17` wcześniejszych na nietkniętych liniach `72..2202`).
- `npm --prefix frontend run build` (`vite build`) — **PASS** (`17.10s`).

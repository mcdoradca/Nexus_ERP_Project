# ADR-0210: Monotoniczny Strażnik Rotacji Tokena JWT i Zakaz Cachowania Odpowiedzi API (`no-store` / `Vary` / `etag: false`)

- **Status:** Wdrożono i zweryfikowano testami (`393/393 PASS`, ESLint `0` nowych błędów, `vite build` PASS `2.37s`)
- **Data:** 2026-12-01
- **Powiązania:** ADR-0207, ADR-0208, ADR-0209

## 1. Kontekst i analiza problemu
Po wdrożeniu ADR-0209 (`index-BqbZMNGi.js`) diagnostyka TTL z `App.jsx` ujawniła, dlaczego świeżo zalogowany użytkownik nadal dostawał natychmiastowe `401 AUTH_TOKEN_EXPIRED` na `POST /api/offer-optimizer/extract-labels`:
- Log z konsoli: `{"url":"https://n-e-s.it/api/offer-optimizer/extract-labels","code":"AUTH_TOKEN_EXPIRED","error":"Sesja wygasła. Zaloguj się ponownie.","tokenTtlSec":86400,"tokenRemainingSec":-71646}`.
- Mimo świeżego logowania (token `7d`), w `tokenRef.current` znalazł się stary token 24h (`86400s`), wygasły ~20h wcześniej (`-71646s`).
- Przyczyną było połączenie dwóch mechanizmów:
  1. [server.js](file:///z:/Nexus_ERP_Project/src/server.js) miał włączony domyślny Express `ETag` i nie ustawiał `Cache-Control: no-store` dla odpowiedzi API. Przeglądarka zapisywała odpowiedź `GET` wraz z nagłówkiem `X-Nexus-Refreshed-Token` z poprzedniej sesji, a przy kolejnym żądaniu po `304 Not Modified` zwracała zbuforowany nagłówek `X-Nexus-Refreshed-Token` ze starym, już wygasłym tokenem.
  2. `applyRefreshedTokenSilently` w [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx) nie sprawdzał, czy kandydat z nagłówka `X-Nexus-Refreshed-Token` jest ważny oraz nowszy niż obecnie aktywny token (`candidateExpMs > currentExpMs`), przez co przestarzały nagłówek z cache nadpisywał świeży token `7d` martwym tokenem.

## 2. Decyzja architektoniczna

1. **Monotoniczny strażnik rotacji tokena na frontendzie ([authSession.js](file:///z:/Nexus_ERP_Project/frontend/src/utils/authSession.js), [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx)):**
   - Dodano `shouldAcceptRefreshedToken(candidateToken, currentToken, nowMs)`: odrzuca każdy kandydat niepoprawny, wygasły (`candidateExpMs <= nowMs`), identyczny z aktualnym albo o wygaśnięciu wcześniejszym lub równym obecnemu (`candidateExpMs <= currentExpMs`).
   - W `applyRefreshedTokenSilently` wpięto `shouldAcceptRefreshedToken(clean, tokenRef.current)` z logowaniem ostrzeżenia (`candidateRemainingSec`, `currentRemainingSec`) w razie odrzucenia zbuforowanego/przestarzałego nagłówka.

2. **Zakaz cachowania uwierzytelnionych odpowiedzi API na backendzie ([auth.middleware.js](file:///z:/Nexus_ERP_Project/src/middlewares/auth.middleware.js), [server.js](file:///z:/Nexus_ERP_Project/src/server.js)):**
   - W `server.js` wyłączono domyślne `ETag` Expressa (`app.set('etag', false)`).
   - W `createAuthenticateToken` dla żądań z nagłówkiem `Authorization` (bez naruszania obrazków z `?token=`) ustawiono `Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`, `Expires: 0` oraz dopisywanie `Authorization` do nagłówka `Vary` przez `appendVaryHeader` (bez nadpisywania `Vary: Origin`).

## 3. Weryfikacja
- `node --check` na `auth.middleware.js`, `server.js` oraz `auth.session.resilience.test.js` — **PASS (`exit 0`)**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`393/393 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`, w tym nowy test `ADR-0210` w [auth.session.resilience.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/auth.session.resilience.test.js)); po testach przywrócono `google_suggest_faq_cache.json`.
- ESLint (`frontend/`): `authSession.js` — **`0` błędów**; `App.jsx` — **`0` nowych błędów** (`34` wcześniejsze i `1` ostrzeżenie na nietkniętych liniach `142..1040`).
- `npm --prefix frontend run build` (`vite build`) — **PASS** (`2.37s`).

# ADR-0208: Walidacja Wygaśnięcia JWT Przy Starcie, Ochrona Przed Spóźnionym `401`, Czyszczenie Legacy `token` oraz Sesja `7d`

- **Status:** Wdrożono i zweryfikowano testami (`391/391 PASS`, ESLint `0` nowych błędów, `vite build` PASS `15.65s`)
- **Data:** 2026-11-30
- **Powiązania:** ADR-0207

## 1. Kontekst i analiza problemu
Po wdrożeniu na produkcję (`n-e-s.it`, build `index-Bqb7vV80.js`) zmian z ADR-0207 konsola przeglądarki ujawniła serię błędów `401` oraz podwójne wywołanie komunikatu `[Axios Interceptor] Wykryto wygasłą sesję (401). Automatyczne wylogowanie.` przy starcie aplikacji po przerwie dłuższej niż 24h (m.in. na `/api/chat/unread`, `/api/brands`, `/api/products/:id`, `/api/allegro/auth/accounts`, `/api/vonhalsky/accounts`, `/api/workspaces/:id/integrations?provider=BASELINKER`).

Analiza kodu ujawniła 5 nakładających się luk:
1. **Brak walidacji `exp` przy inicjalizacji stanu w [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx#L51):** `useState(() => getActiveAuthToken())` nie sprawdzało, czy zapisany w `localStorage` token JWT już wygasł, przez co aplikacja omijała bramkę `renderLogin()`, montowała `UnifiedProductPipelineView` i wysyłała 5–6 nieautoryzowanych żądań przed zadziałaniem efektów rodzica.
2. **Wyciek starego klucza `localStorage['token']`:** `handleLogout()` w [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx) usuwał wyłącznie `aps_token`, pozostawiając ewentualny starszy klucz `token`, do którego `getActiveAuthToken()` w [authSession.js](file:///z:/Nexus_ERP_Project/frontend/src/utils/authSession.js) wracał jako fallback w `reqInterceptor` i `window.fetch`.
3. **Wyścig spóźnionych odpowiedzi `401` i kompatybilność z `AxiosHeaders`:** response interceptor nie porównywał tokena użytego w `error.config.headers` z aktualnym `tokenRef.current` (spóźnione `401` ze starego tokena mogło wylogować świeżo zalogowaną lub odświeżoną sesję) ani nie logował diagnostyki (`url`, `code`, `error`). W `reqInterceptor` nie stosowano też `config.headers.set(...)` (Axios `1.13.6`) oraz brakowało strażnika `!isLoggingOutRef.current`.
4. **Zbyt krótki domyślny TTL sesji na przerwę weekendową:** domyślny `DEFAULT_JWT_EXPIRES_IN = '24h'` wygasał w ciągu weekendu (piątek → poniedziałek `>60h`), zanim mógł zadziałać sliding refresh.
5. **Brak strażnika `!token` w [UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx):** dwa `useEffect` (ładowanie marek/kont integracji oraz `GET /api/products/:id`) uruchamiały zapytania niezależnie od pustego `token`.

## 2. Decyzja architektoniczna

1. **Wydłużenie domyślnego cyklu życia sesji JWT (backend + próg UI):**
   - W [auth.service.js](file:///z:/Nexus_ERP_Project/src/modules/auth/auth.service.js) podniesiono `DEFAULT_JWT_EXPIRES_IN` z `'24h'` do `'7d'` (i wyeksportowano stałą).
   - W [auth.middleware.js](file:///z:/Nexus_ERP_Project/src/middlewares/auth.middleware.js) podniesiono domyślny `SLIDING_REFRESH_THRESHOLD_SEC` z `12h` do `3d` (`3 * 24 * 3600`).
   - W [authSession.js](file:///z:/Nexus_ERP_Project/frontend/src/utils/authSession.js) podniesiono `PROACTIVE_REFRESH_WINDOW_MS` z `4h` do `24h`.

2. **Walidacja startowa, unifikacja czyszczenia kluczy i ochrona przed spóźnionym `401` ([authSession.js](file:///z:/Nexus_ERP_Project/frontend/src/utils/authSession.js), [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx)):**
   - Dodano czyste funkcje w `authSession.js`: `clearStoredAuthTokens` (usuwa `aps_token` i legacy `token`), `getValidStartupAuthToken` (odrzuca wygasły token przy starcie i czyści `aps_token`, `token` oraz `aps_user` z zachowaniem `aps_editing_product`; dla ważnego tokena migruje i usuwa legacy `token`), `extractBearerTokenFromHeaders` (obsługuje `AxiosHeaders.get` i zwykłe obiekty nagłówków) oraz `isStaleTokenAuthError`.
   - W `App.jsx`: inicjalizacja `token` przez `getValidStartupAuthToken()` oraz zależnego `currentUser`; czyszczenie legacy `token` przy logowaniu (`handleLogin`), cichej rotacji (`applyRefreshedTokenSilently`) i wylogowaniu (`handleLogout` -> `clearStoredAuthTokens()`); stosowanie `config.headers.set(...)` i blokady `!isLoggingOutRef.current` w `reqInterceptor` / `window.fetch`; ignorowanie spóźnionych `401` w response interceptorze (`isStaleTokenAuthError`) z logowaniem `{ url, code, error }` w `console.warn`.

3. **Strażniki `useEffect` w [UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx):**
   - Dodano `if (!token) return;` na wejściu do `useEffect` ładującego `/api/brands`, `/api/allegro/auth/accounts`, integrację BaseLinker i `/api/vonhalsky/accounts` oraz przed `GET /api/products/:editingProduct`.

## 3. Weryfikacja
- `node --check` na `auth.service.js`, `auth.middleware.js` oraz `auth.session.resilience.test.js` — **PASS (`exit 0`)**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`391/391 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`, w tym rozszerzony [auth.session.resilience.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/auth.session.resilience.test.js)); po testach przywrócono `google_suggest_faq_cache.json`.
- ESLint (`frontend/`): `authSession.js` — **`0` błędów**; `App.jsx` — **`0` nowych błędów** (`34` wcześniejsze błędy i `1` ostrzeżenie na nietkniętych liniach `131..1022`); `UnifiedProductPipelineView.jsx` — **`0` nowych błędów** (`17` wcześniejszych na nietkniętych liniach `72..2204`).
- `npm --prefix frontend run build` (`vite build`) — **PASS** (`15.65s`).

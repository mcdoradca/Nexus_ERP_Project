# ADR-0211: Bezstratna Deduplikacja TOAST w `Product`, Lekkie `SELECT`, RAM-Cache Miniaturek Katalogu i Globalny Singleton `PrismaClient`

- **Status:** Wdrożono i zweryfikowano testami (`397/397 PASS`, ESLint `0` nowych błędów, `vite build` PASS `2.52s`)
- **Data:** 2026-12-01
- **Powiązania:** ADR-0206, ADR-0210

## 1. Kontekst i analiza problemu
Po ustabilizowaniu sesji JWT (`ADR-0210`) na produkcji (`n-e-s.it`) po zapisaniu stanu pracy skanerów i kliknięciu tworzenia opisów (`OPIS` / `URUCHOM AGENTA`) pojawiły się błędy:
- `PATCH /api/products/:id -> 500` z wyjątkiem PostgreSQL `57014`: `canceling statement due to statement timeout` na [server.js](file:///z:/Nexus_ERP_Project/src/server.js#L1305);
- `GET /api/products -> 500`, `PATCH /api/products/:id -> 503` oraz `/api/notifications -> 503` (`Utrata połączenia z bazą danych lub błąd weryfikacji`).

Analiza kodu ujawniła dwie współistniejące przyczyny:
1. **Zwielokrotniony zapis i odczyt TOAST (60–80 MB w jednym rekordzie `Product`):**
   - `saveDraft` w [offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js) zapisywał w jednym wierszu `Product` identyczne wielomegabajtowe tablice Base64 zarówno w `offerDraft.visionTickets`, jak i w `offerDraft.images` oraz `product.images`, a także kopię zdjęć etykiet w `offerDraft.features` obok `product.features`.
   - Kliknięcie `OPIS` wywoływało `handleCreateProduct` (`PATCH /api/products/:id` z pełnym `RETURNING *` łącznie z `offerDraft`), przesyłając ponownie wielomegabajtowe zdjęcia i uruchamiając równolegle `fetchAppGlobalData()` -> `GET /api/products`, który pobierał surowe `imageUrl` (`data:image/png...`) dla wszystkich produktów naraz — co przekraczało 8-sekundowy `statement_timeout` w Supabase.
2. **Rozproszone pule połączeń (`>30` osobnych `new PrismaClient()`):**
   - Ponad 30 modułów runtime backendu (w tym `server.js`, `offer-optimizer.controller.js`, `orchestrator.js`, `campaigns.controller.js`, `pricing.controller.js`) tworzyło własne instancje `new PrismaClient()` zamiast korzystać z [prisma.js](file:///z:/Nexus_ERP_Project/src/core/prisma.js), wysycając pulę połączeń przy równoległym obciążeniu.

## 2. Decyzja architektoniczna (z twardą gwarancją 100% bezstratnej jakości eksportu)

1. **Globalny singleton `PrismaClient` i mikro-retry w `auth.middleware.js`:**
   - W [prisma.js](file:///z:/Nexus_ERP_Project/src/core/prisma.js) zastosowano `globalThis.__nexusPrismaSingleton`, a wszystkie moduły runtime w `src/` przełączono na wspólny singleton (1 pula połączeń zamiast >30).
   - W [auth.middleware.js](file:///z:/Nexus_ERP_Project/src/middlewares/auth.middleware.js) dodano jednorazowe ponowienie `prismaClient.user.findUnique` po `150 ms` przy chwilowym błędzie puli połączeń.

2. **Bezstratna deduplikacja zapisu/odczytu w [productPayloadGuard.js](file:///z:/Nexus_ERP_Project/src/utils/productPayloadGuard.js) (ZERO zmian w `prisma/schema.prisma`, ZERO utraty jakości zdjęć):**
   - `deduplicateOfferDraftForStorage`: usuwa nadmiarową kopię `offerDraft.images` (gdy istnieje `offerDraft.visionTickets`) oraz ciężkie Base64 etykiet z `offerDraft.features`, **pozostawiając `offerDraft.visionTickets` w 100% oryginalnej, nieskompresowanej wersji 1:1**.
   - `deduplicatePimGalleryAgainstDraft`: nie powiela wielomegabajtowych `data:image/` w `product.images`, gdy oryginały znajdują się już w `offerDraft.visionTickets`.
   - `preserveExistingLabelImagesInFeatures`: zachowuje w 100% oryginalne 4 sloty zdjęć etykiet w `product.features` przy odchudzonych mutacjach `PATCH`/`saveDraft` (z respektowaniem jawnego `null`/`""`).
   - `LIGHT_PRODUCT_MUTATION_SELECT`: `prisma.product.update` w `PATCH /api/products/:id` oraz `saveDraft` zwraca wyłącznie lekkie metadane zamiast odczytywać ciężki `offerDraft` z TOAST przy `RETURNING`.
   - `hydrateCatalogThumbnailsForProducts` + `resolveCatalogPreviewImageDataUrl`: w `GET /api/products` generuje wyłącznie w pamięci RAM (z LRU cache po `updatedAt`, w paczkach po 5 produktów) lekkie miniaturki `160x160` JPEG do tabeli katalogu, **nie modyfikując bazy danych**; edytor (`GET /api/products/:id`) i eksporty zawsze operują na 100% oryginałach.

3. **Kompatybilność eksportów i lekki start potoku:**
   - W [baselinker.export.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/baselinker.export.service.js) (`buildPayloadWithDiagnostics`) oraz [offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js) (`exportToBaselinker`) zapewniono odczyt `offerDraft.visionTickets || offerDraft.images`.
   - W [UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx) zachowano skanowanie etykiet `2400px / 0.94`, a przed startem potoku (`handleTriggerPipeline` -> `handleCreateProduct`) zastosowano lekki `PATCH` (`_skipMediaFields: true`, `stripHeavyImagesFromFeatures`, `skipGlobalRefresh: true`) oraz usunięto duplikat `images` z body `handleSaveDraft`.

## 3. Weryfikacja
- `node --check` na wszystkich zmodyfikowanych i dodanych plikach `src/**/*.js` — **PASS (`exit 0`)**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`397/397 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`, w tym [product.payload.guard.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/product.payload.guard.test.js)); po testach przywrócono `google_suggest_faq_cache.json`.
- ESLint (`frontend/`): `UnifiedProductPipelineView.jsx` — **`0` nowych błędów** (`17` wcześniejszych na nietkniętych liniach `72..2215`).
- `npm --prefix frontend run build` (`vite build`) — **PASS** (`2.52s`).

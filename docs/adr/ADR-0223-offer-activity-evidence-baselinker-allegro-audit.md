# ADR-0223: Moduł Śladu Dowodowego Operacji na Ofertach i Produktach (BaseLinker API + Allegro REST API + Nexus ERP)

**Data:** 2026-12-11  
**Status:** Wdrożone i zweryfikowane (`449/449 PASS`, `vite build` PASS)  
**Powiązane dokumenty:** [ADR-0222](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0222-permanent-product-delete-and-clear-content-resilience.md)

---

## 1. Cel biznesowy

Zapewnienie operatorowi przycisku w systemie Nexus ERP umożliwiającego pobranie wiarygodnego **śladu dowodowego operacji na produktach i ofertach** (z wyłączeniem obsługi zamówień): wystawienia, wznowienia, zmiany opisów, zmiany parametrów, zmiany galerii zdjęć i powiązań, z dokładną datą, godziną i oznaczeniem profilu wykonawcy (np. `Mariusz Ciechański`, `API`).

---

## 2. Architektura i wykorzystane oficjalne interfejsy API

1. **BaseLinker API (`POST https://api.baselinker.com/connector.php`):**
   - `getInventoryProductsList` – listowanie katalogu produktów z wybranego `inventory_id`.
   - `getInventoryProductLogs` – pobranie historii edycji produktu (parametry `product_id`, `date_from`, `date_to`, `log_type`, `sort`, `page`), zwracające dokładne znaczniki czasu Unix (`date`), nazwę profilu (`profile`: np. `Mariusz Ciechański` lub `API`) oraz kody typów operacji (`1..10`, gdzie domyślnie dla EAN Pipeline wybrane są `3` utworzenie, `4` usunięcie, `5` pola tekstowe/opisy/parametry, `7` powiązania, `8` galeria zdjęć, `9` warianty, `10` zestawy).
   - Wykorzystuje wspólną barierę limitów `callBaseLinkerApi` (`50 req / 120s` per workspace + konto) z obsługą przerwania w locie bez utraty zebranych wierszy.
2. **Allegro REST API:**
   - `GET /sale/offers` – historyczne daty wystawienia/wznowienia (`publication.startedAt`) i zakończenia emisji (`publication.endedAt`) również powyżej 24 godzin.
   - `GET /sale/offer-events` – zdarzenia `OFFER_ACTIVATED`, `OFFER_ENDED`, `OFFER_CHANGED`, `OFFER_ARCHIVED` z ostatnich 24 godzin (oficjalna retencja API Allegro).
   - Nowy strażnik `ensureSellerReadToken` wymagający wyłącznie uprawnienia odczytu ofert (`allegro:api:sale:offers:read`).
3. **Lokalny dziennik Nexus ERP (`SecurityAuditLog`):**
   - Rekordy `EXPORT_BASELINKER`, `EXPORT_ALLEGRO_PARAMS`, `EXPORT_ALLEGRO_CONTENT`, `EXPORT_VONHALSKY` wzbogacone o dane użytkownika i powiązany produkt (`EAN`, `SKU`, nazwa).

---

## 3. Wdrożone komponenty

- **[baselinker.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/baselinker.service.js):** dodano `getInventoryProductsList` i `getInventoryProductLogs`.
- **[allegro.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/allegro.service.js):** dodano `ensureSellerReadToken`, `fetchOfferEvents` oraz `fetchOffersPublicationHistory`.
- **[offer-evidence.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-evidence.service.js):** agregator śladu dowodowego z zadaniami asynchronicznymi w pamięci (`evidenceJobs`, TTL 30 min, timer `.unref()`), twardą izolacją po `workspaceId`, filtrowaniem po profilach/datach/typach/EAN i eksportem CSV z BOM UTF-8 oraz ochroną przed formula injection.
- **[offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js) & [offer-optimizer.routes.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.routes.js):** endpointy `GET /api/offer-optimizer/evidence/meta`, `POST /api/offer-optimizer/evidence/start`, `GET /api/offer-optimizer/evidence/status/:jobId`, `POST /api/offer-optimizer/evidence/cancel/:jobId`.
- **[OfferActivityEvidenceModal.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/OfferActivityEvidenceModal.jsx), [ProductsView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/ProductsView.jsx), [App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx):** przycisk **„Ślad Dowodowy”** w Katalogu SKU (PIM), modal z filtrami (zakres dat, `Mariusz Ciechański, API` / Wszyscy, EAN/SKU, zakres produktów, typy zmian BL), paskiem postępu z opcją przerwania, podsumowaniem KPI, tabelą osi czasu oraz eksportem do **CSV (Excel)** i **wydruku / PDF**.

---

## 4. Weryfikacja

- Nowe testy jednostkowe: [offer.evidence.service.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/offer.evidence.service.test.js) (`5/5 PASS`).
- Pełna paczka testów backendowych (`node --test --test-concurrency=4 src/modules/offer-optimizer-v2/tests/*.test.js`): **`449/449 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`).
- ESLint (`OfferActivityEvidenceModal.jsx`: `0` błędów; brak nowych błędów w `ProductsView.jsx` i `App.jsx`); `npm --prefix frontend run build` (`vite build`): **PASS** (`2625 modules`, `12.31s`).

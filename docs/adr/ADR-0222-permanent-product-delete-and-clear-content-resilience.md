# ADR-0222: Trwałe usuwanie produktu bez „duchów”, bezstratne czyszczenie opisów/zdjęć oraz opcja czystego startu przy Interpolacji EAN

**Data:** 2026-12-08  
**Status:** Wdrożone i zweryfikowane (`444/444 PASS`, `vite build` PASS)  
**Powiązane dokumenty:** [ADR-0211](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0211-pim-payload-stability-and-pool-exhaustion-fix.md), [ADR-0217](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0217-unified-packaging-ssot-and-full-label-override.md)

---

## 1. Zdiagnozowane przyczyny źródłowe („wskrzeszania” produktów, opisów i zdjęć)

1. **Przycisk „Usuń” zostawiał stan i szkice w przeglądarce:** W [UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx) usunięcie produktu (`DELETE /api/products/:id`) zamykało jedynie zakładkę (`onClose`), ale nie czyściło `editingProduct`, `localStorage['aps_editing_product']` ani szkiców `nexus_pipeline_draft_<id>` / `nexus_pipeline_draft_new`. Po otwarciu nowej karty szkice natychmiast przywracały stary formularz, zdjęcia i HTML.
2. **Usuwanie na backendzie zostawiało cache miniatury, kolejkę i pliki potoku:** Endpoint `DELETE /api/products/:id` w [server.js](file:///z:/Nexus_ERP_Project/src/server.js) usuwał tylko wiersz `Product`, pozostawiając wpis w `catalogThumbCache`, zadania `AgentQueue` oraz pliki stanu `logs/state_PL-*.json` i `output/offer_*.json`, które przy ponownym dodaniu tego samego EAN były wznawiane przez `resumeFromState`.
3. **„Interpoluj EAN” przywracał stare zdjęcia/opis z BaseLinkera i ze starego stanu edytora:** Ponowne wpisanie EAN po usunięciu produktu odpytywało BaseLinker (`fetchDeepProductData`), pobierając z powrotem stare `images` i `descriptionHtml` oraz nie czyszcząc poprzedniego `editorHtml` / `liveTitle`.
4. **Ciche blokowanie wyczyszczenia w `saveDraft`:** W [offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js) mechanizm obrony przed pustymi polami traktował wyczyszczony opis oraz puste sloty zdjęć jako brak danych i nadpisywał je z powrotem starymi wartościami z `existingDraft`.
5. **Ciche przywracanie usuniętych zdjęć etykiet i starych danych z `localStorage`:** Przyciski kasowania zdjęć etykiet usuwały klucze (`delete updated[key]`), przez co `preserveExistingLabelImagesInFeatures` w [productPayloadGuard.js](file:///z:/Nexus_ERP_Project/src/utils/productPayloadGuard.js) kopiował je z powrotem z bazy, a logika otwierania karty z bazy nadpisywała wyczyszczone sloty/sekcje przestarzałym szkicem z `localStorage` lub `p.descriptionHtml`.

---

## 2. Wdrożone zmiany

### 2.1. Backend (`productPayloadGuard.js`, `server.js`, `offer-optimizer.controller.js`)
- **[productPayloadGuard.js](file:///z:/Nexus_ERP_Project/src/utils/productPayloadGuard.js):**
  - Dodano `invalidateCatalogThumbCache(productId)` oraz `cleanupProductPipelineArtifacts({ ean, workspaceId, isDefaultWorkspace })` usuwające pliki stanu w `logs/` i wyniki w `output/` wyłącznie w zakresie właściwego klienta (`workspaceId`).
  - W `preserveExistingLabelImagesInFeatures` dodano finalne czyszczenie kluczy wewnętrznych z wartością `""` / `null`, aby markery usunięcia nie zostawały w JSONB.
- **[server.js](file:///z:/Nexus_ERP_Project/src/server.js):**
  - W `DELETE /api/products/:id`: bezpieczne odpięcie opcjonalnych relacji `Campaign.productId = null`, usunięcie rekordu `Product`, wyczyszczenie `catalogThumbCache`, usunięcie starych wpisów `AgentQueue` dla tego EAN oraz wywołanie `cleanupProductPipelineArtifacts`.
  - W `PATCH /api/products/:id`: jawne czyszczenie pustych `imageUrl: null` / `descriptionHtml: null` (gdy `!skipMediaFields`) oraz `invalidateCatalogThumbCache(req.params.id)`.
- **[offer-optimizer.controller.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/offer-optimizer.controller.js):**
  - Dodano obsługę flag `allowEmptyHtml` i `allowEmptyPhotos` w `saveDraft` oraz flag trwałych `htmlCleared` / `photosCleared` w `offerDraft`.
  - Przy jawnym wyczyszczeniu opisu lub zdjęć `saveDraft` zeruje `descriptionHtml: null`, `images: []`, `imageUrl: null` (a przy skasowaniu samego Slotu 1 ustawia `imageUrl: null` bez przesuwania Slotu 2 na pozycję główną), zamiast przywracać stare treści z `existingDraft`.
  - Dodano `.unref()` na `lifestyleCleanupTimer`, aby procesy i testy kończyły się czysto bez wiszącego uchwytu.

### 2.2. Frontend (`allegroParamFormatter.js`, `App.jsx`, `UnifiedProductPipelineView.jsx`)
- **[allegroParamFormatter.js](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js):**
  - Dodano opcję `{ preserveExplicitClear: true }` do `stripHeavyImagesFromFeatures` (zachowuje znaczniki `""` usuniętych zdjęć etykiet przy wysyłce do backendu).
  - Dodano przetestowane funkcje pomocnicze `clearProductLocalDrafts` i `shouldUseLocalDraftOverDb`.
- **[App.jsx](file:///z:/Nexus_ERP_Project/frontend/src/App.jsx):** `onClose` widoku `UnifiedProductPipelineView` zeruje `setEditingProduct(null)` przed powrotem do katalogu.
- **[UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx):**
  - Przycisk **„Usuń”** blokuje autosave (`isDeletingRef`), czyści wszystkie powiązane klucze w `localStorage` przez `clearProductLocalDrafts`, zeruje `editingProduct` i zamyka kartę.
  - Dodano przycisk **„Wyczyść Opisy i Zdjęcia”** (`handleClearContentAndPhotos`) trwale zerujący sekcje HTML, wszystkie sloty zdjęć i zdjęcia etykiet zarówno w React state / `localStorage`, jak i w bazie (`allowEmptyHtml`, `allowEmptyPhotos`, markery `""`).
  - Przyciski kasowania zdjęć etykiet (Front / pozostałe strony) ustawiają jawne `""`, dzięki czemu zmiany utrwalają się w DB.
  - Otwarcie karty z bazy respektuje `dbDraft.htmlCleared` / `dbDraft.photosCleared` oraz porównuje znacznik czasu `savedAt` z `p.updatedAt` (`shouldUseLocalDraftOverDb`), zapobiegając wskrzeszaniu wyczyszczonych danych z `localStorage`.
  - W sekcji **„Interpoluj EAN”** dodano reset starego `editorHtml`/`liveTitle` oraz checkbox *„Bez starych zdjęć i opisu z BaseLinkera (pobierz tylko dane podstawowe)”*, pozwalający wystartować z czystym opisem i zdjęciami mimo obecności produktu w BaseLinkerze.

---

## 3. Weryfikacja

- **Nowe testy regresyjne:** [product.delete.and.clear.resilience.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/product.delete.and.clear.resilience.test.js) (`6/6 PASS`) + [product.payload.guard.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/product.payload.guard.test.js) + [label.front.back.lossless.merge.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/label.front.back.lossless.merge.test.js) (`13/13 PASS`).
- **Pełny zestaw testów backendowych (`--test-concurrency=4`):** **`444/444 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`).
- **Frontend:** ESLint (`allegroParamFormatter.js`: `0` błędów; brak nowych błędów w `App.jsx` i `UnifiedProductPipelineView.jsx`); `npm --prefix frontend run build` (`vite build`): **PASS** (`2624 modules`, `9.42s`).

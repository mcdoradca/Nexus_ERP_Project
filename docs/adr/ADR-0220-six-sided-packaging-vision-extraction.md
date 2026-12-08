# ADR-0220: Pełna Ekstrakcja 6 Stron Opakowania (Front + Tył, Bok 1, Bok 2, Góra, Dół) w Vision AI i UI

**Status:** Zaakceptowano i wdrożono  
**Data:** 2026-12-08  
**Obszar:** `offer-optimizer-v2` (Vision Extractor, Orchestrator V2, Filtry Eksportu, Frontend Skanera Etykiet)

## 1. Kontekst biznesowy
W opakowaniach kartonowych, słoikach i wyrobach specjalnych producenci nadrukowują krytyczne informacje (skład INCI/WE 648/2004, kod EAN, symbol PAO, kod UFI, pojemność/wagę netto, instrukcję otwierania lub ostrzeżenia) również na **górnym wieczku (Góra)** oraz **spodzie opakowania (Dół)**. Dotychczasowy układ 4 stron (**1 Front + 3 sloty `Zdjęcie tyłu opakowania 1–3`**) nie pozwalał wgrać i odczytać 6 ścianek w jednym przebiegu.

## 2. Decyzja architektoniczna
1. **SSOT 5 dodatkowych ścianek i ochrona przed wyciekiem (`base64`) w eksporcie/promptach:**
   - [`label-truth.helpers.js`](../../src/modules/offer-optimizer-v2/services/label-truth.helpers.js): rozszerzono `BACK_LABEL_IMAGE_KEYS` i `BACK_LABEL_LEGACY_ALIAS_KEYS` do 5 pozycji (`Zdjęcie tyłu opakowania` + `2`, `3`, `4`, `5` oraz `_backImageUrl`–`_backImageUrl5`), zaktualizowano `INTERNAL_LABEL_IMAGE_KEY_RE`, `FRONT_PROTECTED_BACK_KEYS` oraz domyślne `maxCount = 5` w `collectBackLabelImagesFromFeatures`.
   - Rozszerzono filtry blokujące wyciek slotów `4` i `5` w [`baselinker.export.service.js`](../../src/modules/offer-optimizer-v2/baselinker.export.service.js), [`deterministic-pipeline.engine.js`](../../src/modules/offer-optimizer-v2/services/deterministic-pipeline.engine.js) (`cleanFeaturesForPrompt`), [`workspaceContentProfile.service.js`](../../src/services/workspaceContentProfile.service.js) oraz [`vonhalsky_mapper.js`](../../src/utils/vonhalsky_mapper.js).
2. **Holistyczny odczyt 5 ścianek (`Tył`, `Bok 1`, `Bok 2`, `Góra`, `Dół`) w Vision AI + Audyt 6 stron:**
   - [`vision-extractor.service.js`](../../src/modules/offer-optimizer-v2/vision-extractor.service.js): ustawiono `MAX_BACK_LABEL_SIDES = 5`, zaktualizowano `BACK_PACK_INCI_PROMPT` o analizę nadruków na górze/wieczku i dole/spodzie, dodano jednoznaczne tytuły kadrów (`BACK_SIDE_FULL_TITLES` / `BACK_SIDE_SHORT_LABELS`) oraz podniesiono `MAX_MULTIMODAL_BASE64_CHARS` do `18 MB`. Dla 2–3 ujęć cylindrycznych automatyczne składanie panoramy pozostaje niezmienione (`cylindrical-label-stitcher.service.js` bezpiecznie pomija `> 3` obrazy).
   - [`orchestrator.js`](../../src/modules/offer-optimizer-v2/orchestrator.js) (`_resolveAuditImages`): przekazano dedykowane etykiety dla wszystkich 6 stron (łącznie z `GÓRA / WIECZKO` i `DÓŁ / SPÓD`) do audytorów A11/A10.
3. **Interfejs 6-stronny na frontendzie:**
   - [`allegroParamFormatter.js`](../../frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js): rozszerzono `BACK_LABEL_SLOT_KEYS`, `BACK_LABEL_LEGACY_ALIAS_KEYS_FE`, `INTERNAL_LABEL_IMAGE_KEY_RE_FE` oraz `FRONT_SCAN_PROTECTED_BACK_KEYS_FE` na 5 slotów.
   - [`UnifiedProductPipelineView.jsx`](../../frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx): przebudowano panel skanera na 5 slotów (`Tył`, `Bok 1`, `Bok 2`, `Góra`, `Dół`) w siatce `sm:grid-cols-5`, z licznikiem `X/5`, multi-uploadem do 5 plików naraz i przyciskiem `Skanuj wszystkie 6 stron (AI SSOT)`.

## 3. Weryfikacja
- `node --check` na wszystkich zmodyfikowanych plikach backendu: **PASS**.
- [`label.front.back.lossless.merge.test.js`](../../src/modules/offer-optimizer-v2/tests/label.front.back.lossless.merge.test.js) + [`vision.six.sides.packaging.test.js`](../../src/modules/offer-optimizer-v2/tests/vision.six.sides.packaging.test.js): **5/5 PASS**.
- Pełna suita `node --test --test-concurrency=4 src/modules/offer-optimizer-v2/tests/*.test.js`: **`434/434 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), przywrócono `google_suggest_faq_cache.json`.
- ESLint (`allegroParamFormatter.js`: `0` błędów; `UnifiedProductPipelineView.jsx`: `0` nowych błędów) oraz `npm --prefix frontend run build` (`vite build`, `2624 modules`, `built in 8.60s`): **PASS**.

# ADR-0217: Unified Packaging SSOT Passport & Full Label Override

**Status:** Zaakceptowano i wdrożono  
**Data:** 2026-12-03  
**Obszar:** `offer-optimizer-v2` (Vision Extractor przód/tył, Packaging SSOT, Allegro Auto-Mapper, Orchestrator V2, Deterministic Section 5, Frontend Param Sync)

## 1. Kontekst problemu
Na produkcyjnym produkcie EAN `8004395009459` (pianka do golenia Proraso `50 ml` / `48 g` w puszce aerozolowej) zidentyfikowano architektoniczną asymetrię ekstrakcji oraz nieszczelne nadpisywanie nieaktualnych danych katalogowych BaseLinker/Allegro:
1. `backPackInciSchema` oraz `BACK_PACK_INCI_PROMPT` nie odczytywały pojemności (`pojemnosc_waga`), wagi netto (`waga_netto`), marki (`marka_kontretykieta`), linii (`linia_produktowa_kontretykieta`), wariantu (`wariant_kontretykieta`), zapachu (`zapach_kontretykieta`), formatu (`wielkosc_format`), dozownika, typu skóry/włosów, działania/właściwości, kluczowych składników, deklaracji Free-From ani metadanych PAO/UFI/EAN/adresu GPSR. Analogicznie `frontVisionSchema` nie wyodrębniał wagi netto, formatu, typu skóry, działania, deklaracji Free-From ani awaryjnego INCI/ostrzeżeń z etykiet jednostronnych.
2. Trzy rozproszone listy kluczy (`copyBackKeys` w kontrolerze, dwie pętle `backSyncKeys` w `orchestrator.js`) gubiły część nowych pól oraz nie unifikowały `Pojemność / Waga (Etykieta)` do kanonicznego `Pojemność / Waga`.
3. `mapPackagingFeaturesToAllegroSchema` nadpisywał tylko część pól i przedkładał dopasowanie `atomizer` przed `puszka (spray)`, pozostawiając błędne wartości katalogowe (`Pojemność: 400`, `Opakowanie: atomizer`, `Wielkość: Produkt pełnowymiarowy`, `Rodzaj: żel`, `Marka: inna`).
4. `buildDeterministicSection5` oraz frontend `detectLabelAllegroConflicts` również przedkładały przestarzałe wartości wejściowe lub nie wykrywały konfliktów na `Rodzaj`, `Marka`, `Opakowanie`, `Wielkość`, `Waga` i `Pojemność / Waga (Etykieta)`.

## 2. Decyzja architektoniczna (Single Source of Truth)
1. **Nowy moduł SSOT [`src/modules/offer-optimizer-v2/services/packaging-ssot.service.js`](../../src/modules/offer-optimizer-v2/services/packaging-ssot.service.js):**
   - `PACKAGING_BACK_SYNC_KEYS`: jedna centralna lista kluczy synchronizowanych z kontretykiety (z fallbackiem z frontu).
   - `syncBackScanFeaturesIntoTarget`: jedno wspólne API dla kontrolera i `orchestrator.js` (obsługa `Skład/INCI`, `Ostrzeżenia`, `Sposób użycia`, czyszczenie diagnostyki OCR oraz unifikacja `Pojemność / Waga (Etykieta)` -> `Pojemność / Waga`).
   - `inferTravelMiniSize`: konserwatywne wykrywanie `Miniaturka` wyłącznie z jawnych deklaracji etykiety lub dla `<= 75 ml/g` w kategoriach wysokopojemnościowych (pianki/żele do golenia, szampony, dezodoranty, detergenty), z twardym wykluczeniem kremów do twarzy/serum/perfum/wód po goleniu.
   - `resolveUnifiedPackagingPassport`: jednolity paszport opakowania łączący fakty `(Front)` i `(Etykieta)` ponad przestarzałymi polami katalogowymi.
2. **Symetryczna ekstrakcja Vision AI przód/tył ([`vision-extractor.service.js`](../../src/modules/offer-optimizer-v2/vision-extractor.service.js)):**
   - Rozszerzone `FRONT_VISION_PROMPT` / `frontVisionSchema` oraz `BACK_PACK_INCI_PROMPT` (sekcja 6) / `backPackInciSchema`.
   - Rozszerzone `extractFrontPackFeatures` (w tym jawne `Marka (Front)` i `Zapach (Front)`), `mergeProEscalationResult` oraz `buildBackPackParsedOutput`.
   - Bezpieczna ochrona kluczy kontretykiety podczas ponownego skanu frontu (`mergeFrontScanFeaturesSafely` w `label-truth.helpers.js` z jawną obsługą `Postać (Etykieta)` i kluczy `(Front)`).
3. **Pełne pierwszeństwo prawdy z opakowania w Allegro, Orchestratorze V2, Sekcji 5 i UI:**
   - `allegro-param-automapper.service.js`: priorytet aerozolu `puszka (spray)` przed `atomizer`, pełne nadpisywanie `Pojemność`, `Waga`, `Rodzaj`, `Marka`, `Linia`, `Wielkość`, `Opakowanie`, `Kraj pochodzenia`, `Zapach`, `Liczba sztuk`, `Liczba prań`, `Typ skóry` / `Właściwości` / `Działanie`, `Zastosowanie do`, `Rodzaj prania`, `Produkt nie zawiera` i `Produkt zawiera` / `Szczególne składniki`.
   - `orchestrator.js`: użycie `syncBackScanFeaturesIntoTarget` w obu ścieżkach back-scan oraz aktualizacja `extracted.capacity` / `extracted.brand` z paszportu SSOT.
   - `deterministic-pipeline.engine.js`: `normalizeCapacityValue`, `resolveCanonicalProductName` oraz `buildDeterministicSection5` czytają najpierw zweryfikowaną pojemność, markę i linię z paszportu SSOT.
   - `frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js`: rozszerzone `FRONT_SCAN_PROTECTED_BACK_KEYS_FE` i `detectLabelAllegroConflicts` / `syncFeaturesFromLabelTruth` (dodane `Pojemność / Waga (Etykieta)`, `Waga`, `Rodzaj`, `Marka`, `Opakowanie`, `Wielkość`, `Liczba sztuk`, `Zapach`).

## 3. Weryfikacja
- `node --check` na wszystkich 7 zmodyfikowanych/nowych plikach backendu: brak błędów składni.
- `node --test src/modules/offer-optimizer-v2/tests/packaging.ssot.unified.test.js`: `6/6 PASS`.
- Pełny pakiet regresyjny `node --test src/modules/offer-optimizer-v2/tests/*.test.js`: `427/427 PASS` (`fail: 0`, `cancelled: 0`, `skipped: 0`).
- `npx eslint src/views/OfferOptimizer/utils/allegroParamFormatter.js`: `0` błędów.
- `npm --prefix frontend run build`: `vite build` (`2624 modules`, `built in 7.36s`) PASS.

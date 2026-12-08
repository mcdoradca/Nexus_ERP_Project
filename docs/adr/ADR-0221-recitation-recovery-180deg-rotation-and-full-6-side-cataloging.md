# ADR-0221: Odporny odczyt 6 ścianek opakowań — odzysk anty-RECITATION, automatyczny obrót 180° i pełne katalogowanie (Piramida zapachowa / Recykling / Ref.)

**Data:** 2026-12-08  
**Status:** Wdrożone i zweryfikowane (LIVE E2E na 6 zdjęciach *Felce Azzurra* + pełna regresja `438/438 PASS`)  
**Powiązane dokumenty:** [ADR-0217](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0217-unified-packaging-ssot-and-full-label-override.md), [ADR-0219](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0219-ai-wrapper-transient-503-retry-and-model-fallback.md), [ADR-0220](file:///z:/Nexus_ERP_Project/docs/adr/ADR-0220-six-side-packaging-vision-ocr.md)

---

## 1. Kontekst i zdiagnozowane błędy krytyczne (Root Causes)

Po wdrożeniu 6-ściennego skanera w ADR-0220 rzeczywisty test produkcyjny na 6 zdjęciach produktu *Felce Azzurra Aria di Casa Ricarica per Elettrico Fiori di Ciliegio e Peonia 20 ml* (EAN `8001280308420`) wykazał brak ekstrakcji składu, sposobu użycia i ostrzeżeń. Analiza logów na żywo oraz wywołań Gemini API ujawniła **cztery równoległe przyczyny źródłowe**:

1. **Twarda blokada Google `finishReason: RECITATION` zrywała cały skan holistyczny 5 ścianek:**
   - Tylna etykieta zawierająca 22 alergeny zapachowe (`Contiene: Linalool, ...`) oraz standardowy tekst CLP wywoływała w `gemini-3.8-flash` natychmiastową blokadę praw autorskich / RECITATION (`candidatesTokenCount = 0`).
   - Jednoczesne wysłanie 5 ścianek (`Tył + Bok 1 + Bok 2 + Góra + Dół`) w jednym żądaniu powodowało odrzucenie **wszystkich 5 ścianek naraz**, bez fallbacku na niezależny odczyt każdej ścianki.
2. **Brak automatycznego obrotu 180° dla odwróconych ścianek (np. `Góra / Wieczko`):**
   - Zdjęcie górnego wieczka zawierało instrukcję krok po kroku (`1 Svitare il tappo...`, `2 Ruotare il regolatore...`) wydrukowaną do góry nogami. Pierwsze przejście zwracało puste `usage_instructions`, przez co kroki montażu przepadały.
3. **Niejawna utrata ścianek wyłącznie z metadanymi i brak pól katalogowych:**
   - Ścianka dolna (`Dół`) zawierała wyłącznie kod EAN (`8001280308420`), tabelę segregacji materiałowej (`PAP 21 / PP 5 / GL 70`) oraz kod referencyjny (`Ref. 0019`), natomiast `Bok 1` zawierał piramidę zapachową (`Testa / Cuore / Fondo`). Warunek `hasAnyData` w starszej pętli ignorował ścianki bez INCI/ostrzeżeń/użycia, a SSOT nie miał dedykowanych pól dla piramidy zapachowej ani kodu producenta z etykiety.
4. **Błąd typu `isSuccess` dla Prisma oraz nieaktualny model fallbackowy `gemini-2.5-flash`:**
   - W [ai.wrapper.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/ai.wrapper.js) w gałęzi `RECITATION` wyrażenie `hasRecoveredContent && ...` przekazywało do `aiMetricsService.logUsage` pusty string `""` zamiast wartości `boolean`, co powodowało błąd zapisu telemetrii w Prisma.
   - W [nodes.config.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/config/nodes.config.js) łańcuch zapasowy zawierał `gemini-2.5-flash` (zwracający `404 Not Found` dla bieżącego klucza API).

---

## 2. Podjęte decyzje architektoniczne i wdrożone zmiany

### 2.1. Ustrukturyzowany odzysk anty-RECITATION (`A–Z` + polskie streszczenie CLP) i fallback per-ścianka
- W [vision-extractor.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/vision-extractor.service.js):
  - Dodano schemat `backPackAntiRecitationSchema`, funkcję `convertRecoveryResultToBackPackShape` oraz wywołanie `extractBackPackStructuredRecovery`. Zamiast dosłownego cytowania akapitów CLP/Contiene (co uruchamia filtr `RECITATION`), model zwraca tablicę substancji posortowaną alfabetycznie `ingredients_sorted_az` oraz zwięzłe punkty ostrzeżeń (`signal_word_pl`, `hazards_pl`, `precautions_pl`) i kroków (`usage_steps_pl`) po polsku.
  - Gdy holistyczny skan 2–5 ścianek w `extractInciFromBackPack` rzuci wyjątek (np. `RECITATION`) lub zwróci `hasAnyData === false`, system automatycznie przechodzi do sekwencyjnego skanu każdej ścianki przez `scanSingleSideWithRecovery` i scala wyniki bezstratnie funkcją `mergeMultiSideParsedResults`.
  - Gdy skan holistyczny zadziała, ale nie odczyta instrukcji użycia mimo obecności `>= 4` ścianek, system dodatkowo doskanowuje ściankę `Góra` (indeks 3) z auto-obrotem.

### 2.2. Automatyczny obrót `180°` oraz pełne wykrywanie ścianek metadanowych
- W `scanSingleSideWithRecovery`: jeśli pierwsze przejście dla zdjęcia o wymiarach `width >= 200 && height >= 200` nie wykryje danych (`!passRes.hasAnyData`), `sharp(buffer).rotate(180)` obraca obraz i ponawia analizę automatycznie (omijając sztuczne mikromocki testowe `< 200px`).
- Warunek `hasAnyData` uwzględnia teraz również `Object.keys(parsed.pimFeatures).length > 0`, dzięki czemu ścianki czysto metadanowe (`Dół` z EAN/recyklingiem/Ref., `Bok 1` z piramidą zapachową) nigdy nie są odrzucane.

### 2.3. Rozszerzenie katalogowania w schemacie Vision, Packaging SSOT, Automapperze i Frontendzie
- W `BACK_PACK_INCI_PROMPT` oraz `backPackInciSchema` / `backPackAntiRecitationSchema` dodano pola:
  - `piramida_zapachowa` -> `Nuty zapachowe (Etykieta)`
  - `material_opakowania_recykling` -> `Materiał opakowania (Etykieta)`
  - `kod_producenta_ref` -> `Kod producenta (Etykieta)`
  - oraz normalizację cyfr `ean_kod_kreskowy` (usunięcie spacji z kodów kreskowych typu `8 001280 308420`).
- W [packaging-ssot.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/packaging-ssot.service.js) rozszerzono `PACKAGING_BACK_SYNC_KEYS` oraz `resolveUnifiedPackagingPassport` o `olfactoryNotes` (`Nuty zapachowe (Etykieta)`) i `manufacturerRefCode` (`Kod producenta (Etykieta)`).
- W [allegro-param-automapper.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/allegro-param-automapper.service.js) parametr `kod producenta` priorytetyzuje `passport.manufacturerRefCode`.
- W [allegroParamFormatter.js](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js) chronione klucze tylnego skanu (`FRONT_SCAN_PROTECTED_BACK_KEYS_FE`) wzbogacono o `'Kod producenta (Etykieta)'` i `'Nuty zapachowe (Etykieta)'`.

### 2.4. Higiena `ai.wrapper.js` i aktywny łańcuch modeli
- W [ai.wrapper.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/ai.wrapper.js) jawnie skonwertowano `hasRecoveredContent` i `isSuccess` przez `Boolean(...)`, eliminując przekazywanie `""` do telemetrii Prisma przy błędzie `RECITATION`.
- W [nodes.config.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/config/nodes.config.js) zastąpiono nieaktywny `gemini-2.5-flash` aktywnymi modelami `gemini-3.5-flash` oraz `gemini-3-flash-preview`.

---

## 3. Weryfikacja

- **Test LIVE E2E na 6 zdjęciach użytkownika (`8001280308420`, *Felce Azzurra*):**
  - Holistyczny skan trafił na `RECITATION` (tylna etykieta) -> automatyczny fallback per-ścianka -> `Tył` odzyskany trybem anty-RECITATION A–Z (`1099` tokenów wyjściowych), następnie odczytane `Bok 1`, `Bok 2`, `Góra` (z krokami `1` i `2`), `Dół`.
  - Wynik końcowy: **`FOUND: true`**, `CAPTURED_LABELS: ['Tył', 'Bok 1', 'Bok 2', 'Góra', 'Dół']`, **`41` spójnych cech PIM**: pełne `22` alergeny w `Skład/INCI`, `Piktogramy CLP (Etykieta): GHS07`, pełne polskie ostrzeżenia CLP (`Hasło ostrzegawcze – UWAGA.`), pełny `Sposób użycia` (`Bok 2` + instrukcja `1–2` z `Góry`), `Nuty zapachowe (Etykieta)`, `Materiał opakowania (Etykieta)` (`PAP 21 / PP 5 / GL 70`), `Kod producenta (Etykieta)` (`Ref. 0019`), `Kod EAN (Etykieta)` (`8001280308420`), `Pojemność: 20 ml`, `Producent: PAGLIERI S.p.A.`, `Kraj pochodzenia: Włochy`.
- **Nowe testy regresyjne:** [vision.six.sides.packaging.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/vision.six.sides.packaging.test.js) (`6/6 PASS` — w tym test fallbacku `RECITATION -> A–Z`, test auto-obrotu `180°`, test bezstratnego scalania 5 ścianek i SSOT oraz test ścisłego boolean `false` w telemetrii `ai.wrapper`) + [ai.wrapper.resilience.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/ai.wrapper.resilience.test.js) (`5/5 PASS`).
- **Pełny zestaw testów backendowych (`--test-concurrency=4`):** **`438/438 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`).
- **Frontend:** ESLint na `allegroParamFormatter.js` `0` błędów; `npm --prefix frontend run build` (`vite build`) **PASS** (`2624 modules`, `2.34s`).

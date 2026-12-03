# ADR-0215: Rozwijanie Projekcji Cylindrycznej i Automatyczne Składanie Panoramy Etykiet z Wielu Ujęć (Vision OCR + Audyt A11/A10)

- **Data:** 2026-12-03
- **Status:** Wdrożone i zweryfikowane (`414/414 PASS`)
- **Kontekst produkcyjny:** Okrągłe puszki aerozolowe / butelki wielokierunkowe (np. *Proraso pianka do golenia 50 ml*) vs płaskie pudełka kartonowe (*Bioform Anticalcare*)

## Kontekst i Problem
W przypadku produktów w opakowaniach cylindrycznych (puszki, tuby, wąskie butelki), których pełny obwód etykiety nie mieści się na jednym ujęciu (np. 3 ujęcia obrócone w prawo / środek / w lewo):
1. Krawędzie tekstu na krzywiźnie walca są optycznie ściśnięte w poziomie ($x \propto \sin\theta$), co ucina pierwsze/ostatnie znaki wierszy `INGREDIENTS` / `AVVERTENZE`.
2. Dotychczasowe [prepareBackLabelImageSet](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/vision-extractor.service.js#L181-L277) obcinało `4%` z lewej i prawej krawędzi po `.trim()`, dodatkowo ucinając skrajne znaki zawiniętej etykiety.
3. Model Vision musiał samodzielnie mentalnie zszywać pocięte fragmenty linii między 3 oddzielnymi zdjęciami wgranymi w dowolnej kolejności (np. `[Środek, Prawy, Lewy]`), bez płaskiej panoramy ciągłej.

## Podjęte Decyzje i Zmiany
1. **Nowy silnik geometryczny 100% Node.js + `sharp` ([cylindrical-label-stitcher.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/cylindrical-label-stitcher.service.js)) — ZERO nowych zależności npm:**
   - `unwrapCylinderImage`: przycięcie jednolitych marginesów tła (`.trim()`), normalizacja wysokości (`targetHeight = 960`), odwrotna projekcja cylindryczna $\arcsin$ (`thetaMaxDeg = 76°`) z interpolacją dwuliniową i przygotowaniem proxy gradientu + pełnorozdzielczościowej luminancji `fullGray`.
   - `findOptimalOverlap` & `stitchCylindricalLabelImages`: automatyczna detekcja kolejności 2 lub 3 ujęć z dowolnego układu wejściowego (przeszukanie wszystkich permutacji `2!` / `3!`, ZNCC na proxy krawędzi/luminancji + precyzyjne dociągnięcie full-res `±8 px` dx / `±3 px` dy).
   - **Tarcza anty-falszowa dla płaskich pudełek:** spójność proporcji obiektów (`maxAspect / minAspect <= 1.45`) oraz progi korelacji (`minLink >= 0.36`, `avgLink >= 0.42`, `minGrad >= 0.28`) bezpiecznie zwracają `{ stitched: false }` dla osobnych ścianek kartonu, pozostawiając je w trybie wielościennym.
   - **Komponowanie bez „duchów” tekstu:** cięcie szwu w punkcie środkowym najmniejszego zniekształcenia między środkami kadrów z wąskim wygładzeniem `8 px` oraz generowanie trzech obrazów: `panoramaImage` (pełny rozwinięty kadr), `panoramaLowerZoom` (powiększona i wyostrzona strefa dolna `y: 45%–100%`, `>= 1800 px`) oraz `panoramaUpperZoom` (strefa górna `y: 14%–62%`).
2. **Integracja z Vision OCR, Orkiestratorem i UI ([vision-extractor.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/vision-extractor.service.js), [orchestrator.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/orchestrator.js), [UnifiedProductPipelineView.jsx](file:///z:/Nexus_ERP_Project/frontend/src/views/OfferOptimizer/UnifiedProductPipelineView.jsx)):**
   - Usunięto przycinanie bocznych `4%` w `prepareBackLabelImageSet` (`cropLeft = 0`, `cropWidth = workW`).
   - W `extractInciFromBackPack` (tryb wieloobrazowy `combineAllImages`) po wykryciu etykiety cylindrycznej Gemini Flash otrzymuje `[panoramaImage, panoramaLowerZoom, ...fullImages]` (a eskalacja Pro również `panoramaUpperZoom` + `dosageCrops`) w limicie `capMultimodalImagePayload`, a `BACK_PACK_INCI_PROMPT` jawnie instruuje o odczycie rozwiniętej panoramy oraz napisów pionowych `90°` (`Made in Italy`, `TESTATO DERMATOLOGICAMENTE`, `ALU 41` / `PP 5`).
   - W `orchestrator.js` dodano `this._stitchedBackPanorama` (RAM-only, bez zapisu w DB / TOAST i bez ingerencji w zdjęcia eksportowe) oraz przekazanie panoramy do `_resolveAuditImages` dla A11/A10.
   - W `ocrDiagnostics` dodano lekkie metadane `cylindricalStitch` i wyświetlono je w panelu diagnostyki OCR w `UnifiedProductPipelineView.jsx`.

## Weryfikacja
- `node --check` na `cylindrical-label-stitcher.service.js`, `vision-extractor.service.js`, `orchestrator.js`, `cylindrical.label.stitcher.test.js` — **PASS**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`414/414 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), w tym nowa suita [cylindrical.label.stitcher.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/cylindrical.label.stitcher.test.js) (syntetyczna projekcja 3 i 2 ujęć w odwróconej kolejności, odmowa dla pudełek kartonowych i jednolitych kadrów, brak ucinania 4% krawędzi, test integracyjny `extractInciFromBackPack`).
- Przywrócono `src/modules/offer-optimizer-v2/data/google_suggest_faq_cache.json` przez `git checkout -- ...`.

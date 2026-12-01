# ADR-0213: Pierwszeństwo Etykiety CLP 1:1 (`H`/`P`/`P280` bez dopowiadania), Detekcja IUPAC Lilialu i Tarcza `Bezpieczny dla skóry`

- **Status:** Wdrożono i zweryfikowano testami (`404/404 PASS`)
- **Data:** 2026-12-01
- **Powiązania:** ADR-0165, ADR-0168, ADR-0173, ADR-0174, ADR-0194, ADR-0201

## 1. Kontekst i diagnoza problemu
Audyt wygenerowanego opisu dla **EAN `8003640080038`** (*Soft Profumatore Sogni di Passione* / zdjęcie kontretykiety *Soft Profumo Intenso Magic Passion*) wykazał 4 usterki w warstwie bezpieczeństwa CLP/GPSR, detekcji składników i mapowania parametrów Allegro:
1. **Dopowiadanie zwrotów spoza etykiety i przycinanie `P280`:** Gdy pełna etykieta CLP podawała zagrożenia słownie bez kodów numerycznych (np. *„Powoduje poważne uszkodzenie oczu”* zamiast `H318`, *„Może powodować reakcję alergiczną skóry”* zamiast `H317`), `gpsrSafetyService.generateGpsrWarnings` dopisywał brakujące na etykiecie `P264`, `P301+P312`, `P302+P352`, `P337+P313` i `Nie połykać.`, natomiast `sanitizeSection6Html` i `sanitizeHtmlClaimsAndStopwords` skracały etykietowe `P280` (*„Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.”*) do samych rękawic ochronnych.
2. **Fałszywa detekcja kapsułek do prania przez słowo `podłóg`:** RegExp `/(kapsułk|kapsulk|capsule|pod[s]?)/i` w `gpsr.safety.service.js` nie miał granic wyrazów wokół `pod[s]?`, przez co słowo `podłóg` w nazwie produktu aktywowało ostrzeżenia dla kapsułek (*„Nie przekłuwać, nie rozrywać i nie rozcinać kapsułki”*).
3. **Brak detekcji nazw IUPAC zakazanego Lilialu:** `LILIAL_REGEX` i `gate1` w `validators/index.js` wykrywały wyłącznie `Butylphenyl Methylpropional`, `Lilial`, `p-BMHCA` i `2-(4-tert-butylbenzyl)propionaldehyde`, pomijając równoważny zapis IUPAC obecny w `8003640080038` (`3-(4-tert-butylphenyl)-2-methylpropanal` / włoskie `3-(4-tert-butilfenil)-2-metilpropanale`).
4. **Sprzeczny parametr `Bezpieczny dla skóry: Tak`:** Automapper i `autofillMissingParameters` nie blokowały wartości `Bezpieczny dla skóry: Tak` dla mieszanin klasyfikowanych jako żrące/uczulające skórę (`H317`, `GHS05`, `P280`).

## 2. Decyzja architektoniczna
1. **Pierwszeństwo etykiety CLP 1:1 ([gpsr.safety.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/gpsr.safety.service.js), [deterministic-pipeline.engine.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/deterministic-pipeline.engine.js), [orchestrator.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/orchestrator.js)):**
   - Dodano metody DRY `hasCompleteBackLabelClp(rawPimWarnings)` oraz `extractExactLabelP280(rawPimWarnings)`.
   - W trybie `hasCompleteLabelClp === true` generowane są wyłącznie zwroty `H` (kodowe i słowne: `H314`/`H318`/`H315`/`H319`/`H317`/`H411`/`H412`) oraz zwroty `P` (`P101`, `P102`, `Nie połykać.`, `P103`, `P264`, pełne 1:1 `P280`, `P301`, `P302/P303`, `P305`, `P310`, `P337`, `P501`) faktycznie odczytane z etykiety producenta; tryb fallbackowy z INCI/SDS zachowano wyłącznie przy braku pełnej etykiety.
   - Naprawiono `isLaundryCapsules` granicami wyrazu wokół `capsules?|pods?`, eliminując fałszywe trafienia dla słowa `podłóg`.
   - W `sanitizeSection6Html`, `sanitizeHtmlClaimsAndStopwords` (dla `isSafetySection: true`) oraz `buildDeterministicSection6` usunięto przycinanie `P280` i sztuczne wstrzykiwanie `Nie połykać.` przy obecności kompletnego bloku CLP z etykiety.
2. **Spójność walidatorów i detekcja IUPAC Lilialu ([validators/index.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/validators/index.js)):**
   - Rozszerzono `LILIAL_REGEX` i `gate_ingredients` (`gate1`) o nazwy IUPAC (`3-(4-tert-butylphenyl)-2-methylpropanal`, `3-(4-tert-butilfenil)-2-metilpropanale`, `3-(4-tert-butylofenylo)-2-metylopropanal`).
   - Zaktualizowano `validate_section6_compliance` (`options.pim_warnings`) oraz `validate_domain_and_chemical_logic` (pkt 6 i 16), aby honorowały kompletny odczyt CLP z etykiety (brak wymuszania `P264`/`Nie połykać.` spoza etykiety oraz akceptacja etykietowego `ochronę oczu / ochronę twarzy`).
3. **Tarcza parametru `Bezpieczny dla skóry` ([allegro-param-automapper.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/allegro-param-automapper.service.js), [ai.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/ai.service.js)):**
   - Dodano współdzielony helper `hasSkinOrCorrosiveClpHazard`; przy obecności `H314`/`H315`/`H317`/`GHS05`/`P280` automatycznie koryguje `Bezpieczny dla skóry: Tak` na `Nie` (lub usuwa przy braku opcji słownikowej) i blokuje zwracanie `Tak` przez fallback AI.

## 3. Weryfikacja
- `node --check` na wszystkich 7 zmodyfikowanych/nowych plikach `.js` — **PASS**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`404/404 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), w tym nowa suita [clp.label.fidelity.and.safety.guards.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/clp.label.fidelity.and.safety.guards.test.js).
- Przywrócono `src/modules/offer-optimizer-v2/data/google_suggest_faq_cache.json`.

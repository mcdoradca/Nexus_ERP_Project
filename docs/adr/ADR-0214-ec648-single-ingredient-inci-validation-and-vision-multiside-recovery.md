# ADR-0214: Akceptacja Jednoskładnikowych Deklaracji WE 648/2004, Normalizacja Przedziałów Stężeń i Wielościenna Tarcza Składu Vision OCR

- **Data:** 2026-12-01
- **Status:** Wdrożone i zweryfikowane (`406/406 PASS`)
- **Kontekst produkcyjny:** EAN `8003640019250` (*Bioform Plus Anticalcare Lavatrice 240 g / 20 szt.*)

## Kontekst i Przyczyna Błędu
Podczas skanowania etykiet produktu **EAN `8003640019250`** z 3 ujęciami tylno-bocznymi (`Tył`, `Bok 1`, `Bok 2`) Vision AI poprawnie odczytał z ciemnoniebieskiego boku opakowania (*Bok 2*) zarówno sekcję *CONSIGLI UTILI / DOSAGGIO* (`Sposób użycia`), jak i dolną sekcję *PAP21 / www.cleanright.eu* (`Wyróżniki / Certyfikaty (Etykieta)`), natomiast **skład z tej samej ścianki**:
> `COMPOSIZIONE CHIMICA (REG. CE 648/2004): tra 5% e 15%: Policarbossilati` → `5-15% Polycarboxylates`

nie trafiał do PIM (`Skład/INCI`). Analiza łańcucha walidacji wykazała trzy powiązane luki:
1. **Zbyt wąska bramka jednoskładnikowa w [vision-extractor.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/vision-extractor.service.js):** `buildBackPackParsedOutput` dla `itemCount === 1` akceptowało tylko wąską listę słów (`surfactants|sodium|acid|aqua|...`), odrzucając oficjalne klasy WE 648/2004 takie jak `Polycarboxylates`, `Phosphonates`, `Zeolites`, `Oxygen-based bleaching agents`, `Enzymes` czy `Optical brighteners`, bez fallbacku do `raw_composition_text`.
2. **Niezgodność formatu w [baselinker.extract.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/baselinker.extract.js):** `isValidInciValue` dopasowywało wyłącznie wzorzec `\d+%\s*-\s*\d+%` (wymagający znaku `%` przed myślnikiem), odrzucając kanoniczny format `5-15% Polycarboxylates` (wymagany przez własny prompt Vision AI), a `INCI_POSITIVE_PATTERNS` nie obejmowało grup detergentowych WE 648/2004.
3. **Brak normalizacji słownych przedziałów stężeń w [normalization.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/normalization.js) i brak eskalacji Pro dla brakującego składu CLP:** `normalizeInciToLegalEnglish` nie konwertowało wiodącego nagłówka `Composizione chimica (Reg. CE 648/2004):` ani słownych przedziałów (`tra 5% e 15%:`, `od 5% do 15%:`, `poniżej 5%:`, `powyżej 30%:`), a `evaluateBackPackEscalationReasons` nie uruchamiało celowanej eskalacji na `0_pro`, gdy produkt chemiczny z wyraźnymi ostrzeżeniami CLP zwrócił brak składu z modelu Flash.

## Podjęte Decyzje i Zmiany
1. **[baselinker.extract.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/baselinker.extract.js):**
   - Rozszerzono `INCI_POSITIVE_PATTERNS` o pełny zestaw oficjalnych klas detergentowych i substancji WE 648/2004 (`Polycarboxylates`, `Phosphonates`, `Phosphates`, `Zeolites`, `Silicates`, `Bleaching agents`, `Optical brighteners`, `Enzymes`, `Soap`, `EDTA`, `NTA`, `Amine oxides` i pochodne EN/PL/IT/DE/FR).
   - Dodano `DET_PERCENT_RANGE_PATTERNS` (`5-15%`, `5–15%`, `5%-15%`, `<5%`, `>30%`, `tra 5% e 15%`, `poniżej 5%`) z wymogiem obecności nazwy składnika oraz ujemnym filtrem `NON_CHEMICAL_PERCENT_CONTEXT_REGEX` (blokującym `"100% skuteczności"`, `"10-20% rabatu"`, `"5-15% mniej plastiku"`, `"20 sztuk"`).
2. **[normalization.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/normalization.js):**
   - W `normalizeInciToLegalEnglish` dodano bezpieczne usuwanie nagłówka sekcji na początku ciągu (`Composizione chimica (Reg. CE 648/2004):`), normalizację słownych i en-dashowych przedziałów stężeń WE 648/2004 (`tra 5% e 15%: Policarbossilati` → `5-15% Polycarboxylates`, `poniżej 5%: Fosfoniany` → `<5% Phosphonates`) z zachowaniem idempotentności oraz uzupełniono słownik aliasów (`Sulfamic Acid`, `Phosphoric Acid`, `Sodium Percarbonate`, itp.).
3. **[vision-extractor.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/vision-extractor.service.js):**
   - Wydzielono wspólny helper DRY `resolveNormalizedBackPackInci(result)` (sprawdza `inci` i fallback `raw_composition_text`, normalizuje przez `normalizeInciToLegalEnglish` i waliduje pojedynczym źródłem prawdy `baselinkerExtract.isValidInciValue`), eliminując rozbieżny regex w `buildBackPackParsedOutput`.
   - Rozszerzono `BACK_PACK_INCI_PROMPT` o jawne wytyczne dla krótkich, 1-linijkowych deklaracji WE 648/2004 na wszystkich ściankach opakowania (w tym ciemnych bokach kartonu).
   - Dodano w `evaluateBackPackEscalationReasons` celowaną auto-eskalację `MISSING_INCI_ON_CHEMICAL_BACK_LABEL` do `0_pro` (wyłącznie przy sygnale CLP + obecnych ostrzeżeniach/instrukcji użycia i braku kontekstu wyrobu niechemicznego typu szczoteczka/gąbka) z dedykowaną wskazówką w `buildProEscalationPrompt` oraz zachowaniem `raw_composition_text` / `has_ingredients_label` w `mergeProEscalationResult`.

## Weryfikacja
- `node --check` na wszystkich 5 zmodyfikowanych plikach — **PASS**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`406/406 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), w tym nowe testy regresyjne w [baselinker.extract.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/baselinker.extract.test.js) i [vision_extractor.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/vision_extractor.test.js).
- Przywrócono `src/modules/offer-optimizer-v2/data/google_suggest_faq_cache.json` przez `git checkout -- ...`.

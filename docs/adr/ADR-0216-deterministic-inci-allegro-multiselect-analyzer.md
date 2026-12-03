# ADR-0216: Deterministyczny Analizator INCI dla Parametrów Wielokrotnego Wyboru Allegro (`Produkt nie zawiera`, `Produkt zawiera` / `Szczególne składniki`, `Cechy dodatkowe`)

- **Data:** 2026-12-03
- **Status:** Wdrożone i zweryfikowane (`421/421 PASS`)
- **Kontekst produkcyjny:** Kategorie kosmetyczne i drogeryjne Allegro z parametrami wielokrotnego wyboru (`Produkt nie zawiera` — 29 kategorii / 19 opcji słownika, `Cechy dodatkowe`, `Produkt zawiera`, `Szczególne składniki`)

## Kontekst i Problem
Dotychczasowy automapper parametrów Allegro ([allegro-param-automapper.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/allegro-param-automapper.service.js)) wykrywał wartości `Produkt nie zawiera` wyłącznie na podstawie jawnych haseł reklamowych z frontu/tyłu opakowania (np. *„bez parabenów”*, *„senza coloranti”*), wykorzystując INCI wyłącznie jako blokadę negatywną. W efekcie na produktach o pełnym składzie kosmetycznym (np. *Proraso pianka do golenia 50 ml*) z 18 opcji słownikowych zaznaczało się np. tylko `barwników`, mimo że pełny skład INCI jednoznacznie potwierdza brak parabenów, silikonów, SLS/SLES, olejów mineralnych, parafiny czy soli aluminium.

Równocześnie wdrożenie wymagało trybu **ultra-konserwatywnego**, aby uniknąć sporów z klientami na Allegro (np. nie wolno zaznaczać `nie zawiera alkoholu` przy obecności `Benzyl Alcohol` lub alkoholi tłuszczowych ani `składników pochodzenia zwierzęcego` bez jawnej deklaracji `Vegan`).

## Podjęte Decyzje i Zmiany
1. **Nowy deterministyczny analizator INCI ([inci-allegro-analyzer.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/inci-allegro-analyzer.service.js)) — ZERO wywołań LLM, `< 1 ms`:**
   - **Bramka Kosmetyk WE 1223/2009 vs Detergent WE 648/2004 (`isCompleteCosmeticInci`):** dedukcja z nieobecności składnika w INCI uruchamia się wyłącznie dla pełnych list INCI (`>= 4` składniki, brak ucięć `...`, brak przedziałów procentowych WE 648/2004 typu `5-15%` / `<5%` / `surfactants`). Dla detergentów działają wyłącznie jawne deklaracje z etykiety (np. *bez chloru*, *bez fosforanów*) ze strażą `presentInInci`.
   - **Tryb ultra-konserwatywny dla wszystkich 18 realnych opcji `Produkt nie zawiera` (z pominięciem `'nie dotyczy'`):**
     - `alkoholu` — blokowane przy każdym słowie `*alcohol*` w INCI (w tym `Benzyl Alcohol`, `Cetearyl Alcohol`, `Cetyl Alcohol`);
     - `składników pochodzenia zwierzęcego` — **nigdy z samego INCI**; zaznaczane wyłącznie przy jawnej deklaracji `Vegan` / `Wegański` na etykiecie i braku składników odzwierzęcych (`Cera Alba`, `Lanolin`, `Mel`, `Collagen`, `Silk`, `Lac`, `CI 75470` itd.);
     - `PEG` — blokowane przy `PEG-\d+`, `Polysorbate`, `Poloxamer` oraz etoksylatach (`Laureth-*`, `Ceteareth-*`, `Steareth-*`, `Oleth-*`);
     - `mydła` — blokowane przez sole mydlane, zmydlanie *in situ* (`hasInSituSoapFormation`: kwas tłuszczowy `Stearic/Palmitic Acid` + zasada `Triethanolamine/KOH/NaOH`) oraz kontekst produktu typu *Mydło w płynie* bez deklaracji `soap-free`;
     - pełne reguły dla `aluminium`, `amoniaku`, `barwników` (`CI \d+`, `Mica`, `Titanium Dioxide` itd.), `fosforanów`, `olejów mineralnych`, `parabenów`, `parafiny`, `PPG`, `siarczanów`, `silikonów`, `SLES`, `SLS`, `soli`, `substancji zapachowych` (`Parfum`, alergeny, `Menthol`, `Eucalyptol`, olejki eteryczne) oraz `bez chloru` / `bez fluoru` w `Cechy dodatkowe`.
   - **Matryca dodatnia (`CONTAINS_INGREDIENT_RULES`):** deterministyczne mapowanie nazw łacińskich INCI (z priorytetem wyróżniających ekstraktów i olejów typu `aloes`, `olej arganowy`, `masło shea`, `płatki owsiane` przed wszechobecną `gliceryna`) dla pól `Produkt zawiera`, `Szczególne składniki`, `Składnik wiodący`, `Składniki aktywne`.
2. **Integracja w jednym punkcie prawdy ([allegro-param-automapper.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/services/allegro-param-automapper.service.js), [ai.service.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer/ai.service.js)):**
   - Zasilenie wszystkich 3 ścieżek (`/extract-labels`, `Orchestrator V2`, `autofillMissingParameters`): automatyczne scalanie nowych opcji z INCI w `Produkt nie zawiera` i `Cechy dodatkowe` wraz z usuwaniem przestarzałych/sprzecznych wartości (`filterContradictoryFreeFromTokens`) oraz placeholderów `'nie dotyczy'` / `'brak'`.
   - Usunięcie zduplikowanej lokalnej tabeli reguł `extractFreeFromDeclarations` (DRY).
   - W `autofillMissingParameters` (`ai.service.js`) dodano filtrację propozycji LLM dla `Produkt nie zawiera` przez `filterContradictoryFreeFromTokens`.

## Weryfikacja
- `node --check` na wszystkich 4 zmodyfikowanych/dodanych plikach JS — **PASS**.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`421/421 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), w tym nowa suita [inci.allegro.analyzer.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/inci.allegro.analyzer.test.js) (Proraso INCI, scalanie i czyszczenie sprzeczności, Vegan + brak alkoholu, `Cera Alba`, `Dermomed Mydło w płynie`, blokada detergentów WE 648/2004).
- Przywrócono `src/modules/offer-optimizer-v2/data/google_suggest_faq_cache.json` przez `git checkout -- ...`.

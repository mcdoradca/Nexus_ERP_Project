# ADR-0212: Przywrócenie i Upgrade Sekcji 2 (FAQ) pod Wyszukiwarki AI (GEO/AEO 2026)

- **Status:** Wdrożono i zweryfikowano testami (`401/401 PASS`)
- **Data:** 2026-12-01
- **Powiązania:** ADR-0131, ADR-0168, ADR-0191, ADR-0193, ADR-0198, ADR-0201

## 1. Kontekst i diagnoza problemu
Audyt wygenerowanej Sekcji 2 (`sekcja2` / `section_2_html`) na przykładzie produkcyjnym *Soft Marsiglia 2250 ml* ujawnił regresję jakościową pod wyszukiwarki i agentów zakupowych AI (Google AI Overviews, ChatGPT Search/Shopping, Perplexity, Allegro AI):
1. **Brak cytowalności encji w odpowiedziach (0/4 odpowiedzi z marką):** Podczas odchudzania promptu w `ADR-0191` usunięto dyrektywy **4-filarowego GEO/AEO** i **Entity-First Atomic Citation**, a zaostrzona w `v4.11` reguła anty-stuffingowa wyrugowała nazwę marki z par 2–4. W rezultacie nawet Odpowiedź 1 zaczynała się bezosobowo (*„Płyn łączy…”*, *„Detergent…”*, *„Butelka 2250 ml…”*). Po wycięciu fragmentu Q&A przez silnik RAG wyszukiwarki AI odpowiedź nie identyfikowała produktu.
2. **Sieroce pytania i brak intencji Discovery:** Pytania typu *„Czy produkt nadaje się do wszystkich rodzajów odzieży?”* lub *„Na ile prań wystarcza jedno opakowanie 2250 ml?”* były oderwane od realnych zapytań wpisywanych w wyszukiwarki. Jednocześnie `buildFourPillarQuestions` w `google-suggest-faq.service.js` ignorował pobrane `googleSuggestions` i zdradzał wynik w nawiasie pytania (`(50 prań)`).
3. **Brak audytu jakości GEO/AEO:** Walidator `aeo_faq_check` sprawdzał wyłącznie poprawność składniową tagów i znak `?`, a Agenci `11` i `10` nie mieli reguł wykrywania i łatania sierocych pytań ani braku cytowalności encji.

## 2. Decyzja architektoniczna
Wdrożono spójny standard **GEO/AEO 2026 (Hybrid Atomic Citation bez Keyword Stuffingu)**:

1. **Generator intencji i sygnałów Google (`src/modules/offer-optimizer-v2/services/google-suggest-faq.service.js`, `orchestrator.js`):**
   - Dodano helpery `buildShortProductEntity` (krótka naturalna encja marki/linii bez pojemności i bez literówek ERP), `extractGeoFeatureHints` (poprawne fleksyjnie wyróżniki z etykiety w narzędniku, przymiotnik pochodzenia, niskotemperaturowość) oraz `matchSafeGoogleIntentSignals` (bezpieczne domenowo mapowanie podpowiedzi Google Autocomplete, blokujące np. kamień w chlorowym żelu WC).
   - Przebudowano `buildFourPillarQuestions` dla grup `LAUNDRY`, `SURFACE_CLEANER`, `DISH_CLEANER`, `ORAL_CARE`, `BODY_CARE/HAIR_CARE`: Filar 1 generuje pytanie non-branded **AI Shopping Discovery**, Filary 2–3 adresują realne użycie (z sygnałami Google Suggest) i obiekcje materiałowe/tkaninowe, Filar 4 usuwa nawiasowe zdradzanie liczby prań/płukań z treści pytania. Rozszerzono zwracany kontrakt o `entity_full`, `entity_short`, `matched_google_signals` oraz `geo_pillar_plan` przy 100% wstecznej kompatybilności `recommended_search_questions`.
   - W `orchestrator.js` przekazano `countryOfOrigin` do `harvestSearchIntentFaq`.

2. **Prompty Agentów (`docs/Agent_6_prompt_v4.md`, `docs/Agent_11_prompt_v4.md`, `docs/Agent_10_prompt_v4.md` + `prompt-compiler.js`):**
   - W `Agent_6` przywrócono i doprecyzowano zasady **4-Filarowego GEO 2026**, **Answer-First**, **Atomic Citation** (`entity_full` w Odpowiedzi 1, naturalne `entity_short` w Odpowiedziach 2–4 bez powtarzania pełnego ciągu z pojemnością), twardych liczb z etykiety (`pim_usage_instructions`) oraz obowiązkowych pogrubień `<b>` w odpowiedziach.
   - W `Agent_11` i `Agent_10` dodano audyt uwag `[Sekcja 2 GEO/AEO]` i łatania sierocych pytań, braku encji lub braku `<b>`.

3. **Walidator jakości GEO/AEO i wpięcie w audyt (`src/modules/offer-optimizer-v2/validators/index.js`, `orchestrator.js`):**
   - Wydzielono współdzielony helper DRY `extractAeoFaqPairs` dla `aeo_faq_check` (100% wsteczna kompatybilność) i nowego walidatora `validate_section2_geo_quality(html, context)`.
   - `validate_section2_geo_quality` wykrywa sieroce pytania, zdradzanie liczby prań w nawiasie pytania, brak encji w Odpowiedzi 1 i niski udział odpowiedzi z encją, Keyword Stuffing pełnej nazwy z pojemnością w ≥3 odpowiedziach (ignorując dawki/wsady typu `45 ml` czy `4–5 kg`), brak pytania Discovery oraz brak pogrubień `<b>`.
   - Wpięto `s2GeoCheck` do `computeComplianceAuditForSections` w `orchestrator.js` (`uxWarnings` oraz blok `UWAGI GEO/AEO SEKCJA 2` w `preAuditReport`).

## 3. Weryfikacja
- `node src/modules/offer-optimizer-v2/prompt-compiler.js` — kompilacja 10 promptów PASS (`4059` polskich diakrytyków, brak słów `gemini`/`thinking` w `Agent_*_compiled.md`).
- `node --check` na wszystkich zmodyfikowanych plikach `.js` — PASS.
- `node --test src/modules/offer-optimizer-v2/tests/*.test.js` — **`401/401 PASS`** (`fail: 0`, `cancelled: 0`, `skipped: 0`), w tym nowa suita [section2.geo.aeo.quality.test.js](file:///z:/Nexus_ERP_Project/src/modules/offer-optimizer-v2/tests/section2.geo.aeo.quality.test.js).
- Przywrócono `src/modules/offer-optimizer-v2/data/google_suggest_faq_cache.json` (`git checkout -- ...`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
    aeo_faq_check,
    validate_section2_geo_quality
} = require('../validators');
const googleSuggestFaqService = require('../services/google-suggest-faq.service');
const deterministicEngine = require('../services/deterministic-pipeline.engine');
const { computeComplianceAuditForSections } = require('../orchestrator');

const V2_DIR = path.join(__dirname, '..');

test('ADR-0212: Regresja Soft Marsiglia 2250 ml — wykrycie słabego Q&A i walidacja wzorca GEO/AEO 2026', () => {
    const weakUserExampleHtml = `
        <h2>❓ Płyn do prania z mydłem marsylskim – najczęstsze pytania</h2>
        <ul>
            <li>❓ <b>Pytanie:</b> Jak płyn do prania Soft Marsiglia radzi sobie z zabrudzeniami i jaki zapach pozostawia?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn łączy enzymy piorące z tradycyjnym mydłem marsylskim o właściwościach odtłuszczających, co pozwala usuwać codzienne plamy już w 30°C oraz nadaje tkaninom klasyczny, czysty zapach marsylskiego mydła.</li>
            <li>❓ <b>Pytanie:</b> Czy produkt nadaje się do wszystkich rodzajów odzieży?</li>
            <li>✔️ <b>Odpowiedź:</b> Detergent przeznaczony jest do tkanin białych i kolorowych. Ze względu na enzymy i rozjaśniacze optyczne nie należy go stosować do wełny, jedwabiu oraz ubrań czarnych.</li>
            <li>❓ <b>Pytanie:</b> W jaki sposób dozować płyn podczas prania automatycznego?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn wlewa się do komory prania zasadniczego w szufladzie pralki lub do dozownika umieszczanego bezpośrednio w bębnie pralki.</li>
            <li>❓ <b>Pytanie:</b> Na ile prań wystarcza jedno opakowanie 2250 ml?</li>
            <li>✔️ <b>Odpowiedź:</b> Butelka 2250 ml zapewnia 50 prań przy standardowym załadunku 4–5 kg tkanin w wodzie o średniej twardości.</li>
        </ul>
    `;

    const aeoSyntax = aeo_faq_check(weakUserExampleHtml);
    assert.equal(aeoSyntax.valid, true, 'Składnia Q&A jest formalnie poprawna');

    const weakGeoAudit = validate_section2_geo_quality(weakUserExampleHtml, {
        brand: 'Soft',
        productName: 'Soft Detersivo Płyn do prania Marsiglia 2250 ml',
        capacity: '2250 ml',
        yield: '50 prań'
    });
    assert.equal(weakGeoAudit.valid, false, 'Słabe Q&A musi zostać oflagowane przez audyt GEO/AEO');
    assert.ok(weakGeoAudit.metrics.orphanQuestions >= 2, `Oczekiwano >= 2 sierocych pytań, otrzymano ${weakGeoAudit.metrics.orphanQuestions}`);
    assert.equal(weakGeoAudit.metrics.answersWithEntity, 0, 'Żadna odpowiedź ze zgłoszonego przykładu nie zawiera marki Soft');
    assert.equal(weakGeoAudit.metrics.answersWithBold, 0, 'Brak pogrubień <b> wewnątrz odpowiedzi');
    assert.equal(weakGeoAudit.metrics.hasDiscoveryQuestion, false, 'Brak pytania Discovery w zgłoszonym przykładzie');
    assert.ok(weakGeoAudit.warnings.some(w => w.includes('Odpowiedź 1 nie wymienia nazwy marki')), 'Brak ostrzeżenia o cytowalności Odpowiedzi 1');

    const strongGeo2026Html = `
        <h2>❓ Włoski płyn do prania z mydłem marsylskim bez plam – najczęstsze pytania</h2>
        <ul>
            <li>❓ <b>Pytanie:</b> Jaki włoski płyn do prania z mydłem marsylskim skutecznie usuwa codzienne plamy już w 30°C?</li>
            <li>✔️ <b>Odpowiedź:</b> Włoski płyn do prania <b>Soft Marsiglia 2250 ml</b> łączy <b>enzymy piorące z tradycyjnym mydłem marsylskim</b> o właściwościach odtłuszczających, usuwając codzienne zabrudzenia już w <b>30°C</b> i pozostawiając czysty zapach marsylskiego mydła.</li>
            <li>❓ <b>Pytanie:</b> Czy płyn do prania Soft Marsiglia z rozjaśniaczami można stosować do czarnych ubrań, wełny i jedwabiu?</li>
            <li>✔️ <b>Odpowiedź:</b> Nie — płyn <b>Soft Marsiglia</b> przeznaczony jest wyłącznie do <b>tkanin białych i kolorowych</b>; ze względu na <b>enzymy oraz rozjaśniacze optyczne</b> nie należy go używać do wełny, jedwabiu ani ubrań czarnych.</li>
            <li>❓ <b>Pytanie:</b> Czy płyn do prania Soft Marsiglia wlewa się do szuflady pralki czy do bębna i jaką dawkę odmierzyć?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn <b>Soft Marsiglia</b> wlewa się do <b>komory prania zasadniczego</b> lub do dozownika bezpośrednio w bębnie — przy standardowym wsadzie <b>4–5 kg</b> w wodzie średniej odmierza się <b>45 ml</b> płynu.</li>
            <li>❓ <b>Pytanie:</b> Na ile prań wystarcza butelka Soft Marsiglia 2250 ml i jakie składniki aktywne odpowiadają za skuteczność?</li>
            <li>✔️ <b>Odpowiedź:</b> Butelka <b>Soft Marsiglia 2250 ml</b> wystarcza na <b>50 prań</b> (4–5 kg w wodzie średniej), a za skuteczne rozpuszczanie plam odpowiadają <b>anionowe i niejonowe surfaktanty</b>, mydło oraz enzymy.</li>
        </ul>
    `;

    const strongGeoAudit = validate_section2_geo_quality(strongGeo2026Html, {
        brand: 'Soft',
        productName: 'Soft Detersivo Płyn do prania Marsiglia 2250 ml',
        capacity: '2250 ml',
        yield: '50 prań'
    });
    assert.equal(strongGeoAudit.valid, true, `Wzorcowe GEO/AEO 2026 musi przechodzić bez uwag: ${strongGeoAudit.warnings.join('; ')}`);
    assert.equal(strongGeoAudit.metrics.answersWithEntity, 4);
    assert.equal(strongGeoAudit.metrics.answersWithBold, 4);
    assert.equal(strongGeoAudit.metrics.hasDiscoveryQuestion, true);

    const faqSchema = deterministicEngine.extractFaqJsonLdFromSection2(strongGeo2026Html);
    assert.ok(faqSchema.jsonLdObject && faqSchema.mainEntity.length === 4, 'Schema.org FAQPage JSON-LD musi zawierać wszystkie 4 pary');
});

test('ADR-0212: Ochrona przed Keyword Stuffingiem Allegro oraz zdradzaniem wyniku w pytaniu', () => {
    const stuffedHtml = `
        <h2>❓ Płyn do prania – najczęstsze pytania</h2>
        <ul>
            <li>❓ <b>Pytanie:</b> Jaki płyn do prania skutecznie usuwa plamy?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn <b>Soft Marsiglia 2250 ml</b> usuwa plamy w <b>30°C</b>.</li>
            <li>❓ <b>Pytanie:</b> Czy płyn Soft można stosować do kolorów?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn <b>Soft Marsiglia 2250 ml</b> jest przeznaczony do <b>bieli i kolorów</b>.</li>
            <li>❓ <b>Pytanie:</b> Jak dozować płyn Soft?</li>
            <li>✔️ <b>Odpowiedź:</b> Płyn <b>Soft Marsiglia 2250 ml</b> dozuje się po <b>45 ml</b> do szuflady.</li>
            <li>❓ <b>Pytanie:</b> Na ile prań wystarcza butelka Soft (50 prań)?</li>
            <li>✔️ <b>Odpowiedź:</b> Butelka <b>Soft Marsiglia 2250 ml</b> zapewnia <b>50 prań</b>.</li>
        </ul>
    `;

    const res = validate_section2_geo_quality(stuffedHtml, {
        brand: 'Soft',
        productName: 'Soft Marsiglia 2250 ml',
        capacity: '2250 ml'
    });
    assert.equal(res.valid, false);
    assert.ok(res.warnings.some(w => w.includes('Keyword Stuffing')), `Oczekiwano ostrzeżenia anty-stuffingowego: ${res.warnings.join(' | ')}`);
    assert.ok(res.warnings.some(w => w.includes('zdradza wynik liczbowy')), `Oczekiwano ostrzeżenia o zdradzaniu wyniku w pytaniu: ${res.warnings.join(' | ')}`);
});

test('ADR-0212: buildFourPillarQuestions generuje pytania Discovery, używa Google Suggest, odmienia wyróżniki i nie zdradza wydajności', () => {
    const catInfo = googleSuggestFaqService.detectCanonicalSearchCategory({
        productName: 'Soft Detersivo Płyn do prania Marsiglia 2250 ml',
        category: 'Płyny do prania',
        isChemical: true,
        visionFeatures: { 'Postać (Etykieta)': 'Płyn' }
    });
    const naturalName = googleSuggestFaqService.formatNaturalProductName(
        'Soft Detersivo Płyn do prania Marsiglia 2250 ml',
        'Soft',
        '2250 ml'
    );

    const faqBlueprint = googleSuggestFaqService.buildFourPillarQuestions({
        catInfo,
        naturalName,
        brand: 'Soft',
        capacity: '2250 ml',
        scent: 'mydło marsylskie',
        countryOfOrigin: 'Włochy',
        visionFeatures: {
            'Linia produktowa (Front)': 'Marsiglia',
            'Składniki wiodące (Front)': 'Mydło marsylskie, enzymy',
            'Wyróżniki (Etykieta Front)': 'Skuteczny w 30°C',
            'Wydajność': '50 prań'
        },
        detergentComposition: '5-15% Anionic Surfactants, <5% Non-Ionic Surfactants, Soap, Enzymes, Optical Brighteners, Parfum',
        googleSuggestions: [
            'czy płyn do prania można wlać do bębna',
            'czy płyn do prania wlewa się tam gdzie proszek',
            'płyn do prania który długo pachnie'
        ],
        variantIndex: 0
    });

    assert.equal(faqBlueprint.recommended_search_questions.length, 4);
    assert.equal(faqBlueprint.geo_pillar_plan.length, 4);
    assert.equal(faqBlueprint.entity_short, 'Soft Marsiglia');
    assert.ok(!/\b2250\s*ml\b/i.test(faqBlueprint.entity_short), 'Krótka encja nie może zawierać pojemności');
    assert.ok(faqBlueprint.matched_google_signals.length > 0, 'Sygnały Google Suggest powinny być aktywnie zmapowane');

    const [q1, q2, q3, q4] = faqBlueprint.recommended_search_questions;
    assert.match(q1, /^Jaki\s+włoski\s+płyn\s+do\s+prania\s+z\s+mydłem\s+marsylskim/i, `Q1 powinien być pytaniem Discovery z poprawną fleksją: ${q1}`);
    assert.match(q1, /30°C/, `Q1 powinien zawierać niskotemperaturowość z etykiety: ${q1}`);
    assert.equal(/z\s+Mydło\s+marsylskie/i.test(q1), false, 'Niedopuszczalna nieodmieniona kalka "z Mydło marsylskie"');
    assert.match(q2, /szuflad|bębn/i, `Q2 powinien aktywnie używać intencji z Google Suggest (szuflada/bęben): ${q2}`);
    assert.match(q3, /czarnych|wełny|jedwabiu/i, `Q3 powinien adresować wykluczenia dla rozjaśniaczy optycznych: ${q3}`);
    assert.equal(/\(\s*50\s*prań\s*\)/i.test(q4), false, `Q4 nie może zdradzać "(50 prań)" w pytaniu: ${q4}`);
    assert.ok(q4.includes('Soft Marsiglia'), `Q4 powinien zachowywać encję Soft Marsiglia: ${q4}`);

    // Różnicowanie multi-workspace (warianty 0..3) i brak "(o zapachu ...)"
    const seenQ1 = new Set();
    for (const vIdx of [0, 1, 2, 3]) {
        const resV = googleSuggestFaqService.buildFourPillarQuestions({
            catInfo,
            naturalName,
            brand: 'Soft',
            capacity: '2250 ml',
            scent: 'mydło marsylskie',
            countryOfOrigin: 'Włochy',
            visionFeatures: { 'Linia produktowa (Front)': 'Marsiglia', 'Składniki wiodące (Front)': 'Mydło marsylskie', 'Wydajność': '50 prań' },
            googleSuggestions: ['czy płyn do prania można wlać do bębna'],
            variantIndex: vIdx
        });
        assert.equal(/\(\s*o\s+zapachu\s+/i.test(JSON.stringify(resV)), false, 'Brak robotycznych nawiasów (o zapachu ...)');
        seenQ1.add(resV.recommended_search_questions[0]);
    }
    assert.equal(seenQ1.size, 4, 'Wszystkie 4 warianty Q1 dla różnych klientów muszą być stylistycznie unikalne');

    // Izolacja domenowa Google Suggest dla chlorowego żelu WC
    const wcSignals = googleSuggestFaqService.matchSafeGoogleIntentSignals({
        googleSuggestions: [
            'czy żel do czyszczenia wc można myć w zmywarce',
            'czy żel do czyszczenia wc usuwa kamień',
            'czy żel do wc zawiera chlor'
        ],
        catInfo: { key: 'wc_cleaner', group: 'SURFACE_CLEANER' },
        hasBleach: true,
        hasAcid: false
    });
    assert.equal(wcSignals.flags.removesLimescale, false, 'Chlorowy żel WC bez kwasu nie może przejąć intencji usuwania kamienia');
    assert.equal(wcSignals.signals.some(s => /zmywark|kamieni/i.test(s)), false, 'Brudne podpowiedzi Google nie mogą przeniknąć do sygnałów WC');
});

test('ADR-0212: Integracja validate_section2_geo_quality z computeComplianceAuditForSections oraz czystość skompilowanych promptów', () => {
    const auditRes = computeComplianceAuditForSections({
        section_1_html: '<h2>⭐ Soft Marsiglia płyn do prania 2250 ml</h2><p>Skuteczny <b>płyn do prania 2250 ml</b> z mydłem marsylskim.</p><ul><li>✔️ <b>Skuteczność:</b> Usuwa plamy w <b>30°C</b>.</li></ul>',
        section_2_html: '<h2>❓ Płyn do prania – najczęstsze pytania</h2><ul><li>❓ <b>Pytanie:</b> Jak płyn radzi sobie z plamami?</li><li>✔️ <b>Odpowiedź:</b> Płyn usuwa plamy w 30°C.</li><li>❓ <b>Pytanie:</b> Czy produkt nadaje się do wszystkich ubrań?</li><li>✔️ <b>Odpowiedź:</b> Do bieli i kolorów.</li><li>❓ <b>Pytanie:</b> W jaki sposób dozować płyn podczas prania automatycznego?</li><li>✔️ <b>Odpowiedź:</b> Do szuflady pralki.</li><li>❓ <b>Pytanie:</b> Na ile prań wystarcza jedno opakowanie 2250 ml?</li><li>✔️ <b>Odpowiedź:</b> Na 50 prań.</li></ul>',
        section_3_html: '<h2>⚙️ Składniki aktywne</h2><p>Składniki piorące.</p><ul><li>⚙️ <b>Mydło:</b> Wspiera usuwanie tłustych plam.</li></ul>',
        section_4_html: '<h2>✍️ Sposób użycia</h2><p>Przed użyciem zapoznaj się z etykietą.</p><ol><li>✍️ <b>Krok 1 – Dozowanie:</b> Odmierz <b>45 ml</b> na wsad 4-5 kg.</li></ol><p>Butelka 2250 ml wystarcza na 50 prań.</p><p>⚠️ <b>WYKLUCZENIE ZASTOSOWANIA:</b> Nie stosować do wełny, jedwabiu i tkanin czarnych.</p>',
        section_5_html: '<h2>⚖️ Parametry techniczne</h2><ul><li>➡️ <b>Marka:</b> Soft</li><li>➡️ <b>Producent:</b> Soft Italia S.r.l.</li><li>➡️ <b>Pojemność:</b> 2250 ml</li></ul>',
        section_6_html: '<h2>⚠️ Bezpieczeństwo stosowania i informacje GPSR</h2><ul><li>➡️ <b>Ostrzeżenie CLP/GPSR:</b> P102 – Chronić przed dziećmi.</li></ul>'
    }, {
        brand: 'Soft',
        productName: 'Soft Marsiglia Płyn do prania 2250 ml',
        canonicalProductName: 'Soft Marsiglia Płyn do prania 2250 ml',
        manufacturer: 'Soft Italia S.r.l.',
        isChemical: false,
        capacity: '2250 ml',
        yield: '50 prań'
    });

    assert.equal(auditRes.s2GeoCheck.valid, false);
    assert.ok(auditRes.uxWarnings.some(w => w.includes('[Sekcja 2 GEO/AEO]')), 'Uwagi GEO/AEO muszą trafić do uxWarnings dla A11');
    assert.ok(auditRes.preAuditReport.includes('UWAGI GEO/AEO SEKCJA 2'), 'Raport pre-audytu musi przekazywać uwagi GEO/AEO do A11/A10');

    for (const id of [6, 10, 11]) {
        const compiled = fs.readFileSync(path.join(V2_DIR, 'prompts', `Agent_${id}_compiled.md`), 'utf8');
        assert.equal(/gemini|thinking/i.test(compiled), false, `Agent_${id}_compiled.md nie może zawierać słów gemini/thinking`);
        assert.ok(compiled.trimEnd().endsWith('{{SKU_DATA}}'));
    }
    const compiled6 = fs.readFileSync(path.join(V2_DIR, 'prompts', 'Agent_6_compiled.md'), 'utf8');
    assert.ok(compiled6.includes('Answer-First') && compiled6.includes('entity_short'), 'Agent_6_compiled.md musi zawierać standard GEO/AEO 2026');
});

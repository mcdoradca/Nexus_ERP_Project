const test = require('node:test');
const assert = require('node:assert/strict');

const gpsrSafetyService = require('../services/gpsr.safety.service');
const deterministicEngine = require('../services/deterministic-pipeline.engine');
const { sanitizeSection6Html } = require('../orchestrator');
const {
    hasBannedLilial,
    gate_ingredients,
    validate_section6_compliance,
    validate_domain_and_chemical_logic
} = require('../validators');
const {
    mapPackagingFeaturesToAllegroSchema,
    hasSkinOrCorrosiveClpHazard
} = require('../services/allegro-param-automapper.service');

const SOFT_MAGIC_PASSION_LABEL_WARNINGS = [
    'NIEBEZPIECZEŃSTWO. Powoduje poważne uszkodzenie oczu. Może powodować reakcję alergiczną skóry. Działa toksycznie na organizmy wodne, powodując długotrwałe skutki.',
    'Zawartość/pojemnik usuwać zgodnie z obowiązującymi przepisami.',
    'Chronić przed dziećmi.',
    'W PRZYPADKU DOSTANIA SIĘ DO OCZU: Ostrożnie płukać wodą przez kilka minut. Wyjąć soczewki kontaktowe, jeżeli są i można je łatwo usunąć. Nadal płukać.',
    'Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.',
    'Natychmiast skontaktować się z OŚRODKIEM ZATRUĆ.',
    'W razie konieczności zasięgnięcia porady lekarza należy pokazać pojemnik lub etykietę.'
].join('\n');

test('ADR-0213: Pierwszeństwo etykiety CLP 1:1 (Soft Magic Passion 8003640080038) — bez dopowiadania i bez obcinania P280', () => {
    const features = {
        'Piktogramy CLP (Etykieta)': 'GHS05, GHS09, GHS07',
        'Ostrzeżenia (Etykieta)': SOFT_MAGIC_PASSION_LABEL_WARNINGS,
        'Ostrzeżenia': SOFT_MAGIC_PASSION_LABEL_WARNINGS
    };

    assert.equal(gpsrSafetyService.hasCompleteBackLabelClp(SOFT_MAGIC_PASSION_LABEL_WARNINGS), true);
    assert.equal(
        gpsrSafetyService.extractExactLabelP280(SOFT_MAGIC_PASSION_LABEL_WARNINGS),
        'P280 – Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.'
    );

    const gpsr = gpsrSafetyService.generateGpsrWarnings({
        productName: 'Soft Profumatore Sogni di Passione Perfum do prania i podłóg 250 ml',
        inci: '15-30% Non-ionic surfactants, Parfum, Coumarin, Limonene, Linalool',
        isChemical: true,
        features
    });

    const joined = gpsr.warnings.join('\n');

    // Zwroty faktycznie obecne na etykiecie muszą zostać zachowane 1:1
    assert.ok(gpsr.warnings.some(w => w.includes('GHS05')), 'Brak piktogramu GHS05');
    assert.ok(gpsr.warnings.some(w => w.includes('GHS07')), 'Brak piktogramu GHS07');
    assert.ok(gpsr.warnings.some(w => w.includes('GHS09')), 'Brak piktogramu GHS09');
    assert.ok(gpsr.warnings.includes('Hasło ostrzegawcze – NIEBEZPIECZEŃSTWO'), 'Brak hasła NIEBEZPIECZEŃSTWO');
    assert.ok(gpsr.warnings.some(w => w.startsWith('H318 – ')), 'Brak słownego H318 z etykiety');
    assert.ok(gpsr.warnings.some(w => w.startsWith('H317 – ')), 'Brak H317 (reakcja alergiczna skóry) z etykiety');
    assert.ok(gpsr.warnings.some(w => w.startsWith('H411 – ')), 'Brak H411 z etykiety');
    assert.ok(gpsr.warnings.includes('P280 – Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.'), `Ucięto lub zmieniono treść P280 z etykiety: ${joined}`);
    assert.ok(gpsr.warnings.some(w => w.startsWith('P305+P351+P338 – ')), 'Brak P305+P351+P338 z etykiety');
    assert.ok(gpsr.warnings.some(w => w.startsWith('P310 – ')), 'Brak P310 z etykiety');
    assert.ok(gpsr.warnings.some(w => w.startsWith('P501 – ')), 'Brak P501 z etykiety');

    // Zakaz dopowiadania zwrotów nieobecnych na pełnej etykiecie producenta
    assert.equal(gpsr.warnings.some(w => /^H315\b/i.test(w)), false, `Nie wolno dopowiadać H315 spoza etykiety: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /^H319\b/i.test(w)), false, `Nie wolno dopowiadać H319 spoza etykiety przy H318: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /^P264\b/i.test(w)), false, `Nie wolno dopowiadać P264 spoza etykiety: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /^P301/i.test(w)), false, `Nie wolno dopowiadać P301+P312 spoza etykiety: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /^P302/i.test(w)), false, `Nie wolno dopowiadać P302+P352 spoza etykiety: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /^P337/i.test(w)), false, `Nie wolno dopowiadać P337+P313 spoza etykiety: ${joined}`);
    assert.equal(gpsr.warnings.some(w => /Nie połykać/i.test(w)), false, `Nie wolno dopowiadać "Nie połykać." spoza etykiety: ${joined}`);

    const rawS6 = deterministicEngine.buildDeterministicSection6({
        productName: 'Soft Profumatore Sogni di Passione Perfum do prania i podłóg 250 ml',
        isChemical: true,
        euResponsiblePerson: { name: 'Biochimica S.p.A.', address_eu: 'Via Roma 49, 40069 Zola Predosa (BO), Włochy' },
        mandatorySafetyWarnings: gpsr.warnings,
        compliance: { clp_signal_word: 'NIEBEZPIECZEŃSTWO', clp_pictograms: ['GHS05', 'GHS09', 'GHS07'] },
        features,
        visionFeatures: features
    });
    const cleanS6 = sanitizeSection6Html(rawS6);

    assert.ok(cleanS6.includes('P280 – Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.'), `sanitizeSection6Html nie może skracać P280 z etykiety: ${cleanS6}`);
    assert.equal(/Nie połykać/i.test(cleanS6), false, 'buildDeterministicSection6 nie może dopisywać "Nie połykać." przy pełnej etykiecie bez tego zwrotu');

    const s6Val = validate_section6_compliance(cleanS6, {
        is_chemical: true,
        has_eye_irritation: true,
        pim_warnings: SOFT_MAGIC_PASSION_LABEL_WARNINGS
    });
    assert.equal(s6Val.valid, true, `validate_section6_compliance odrzuciło etykietowe S6: ${s6Val.errors.join(' | ')}`);

    const domVal = validate_domain_and_chemical_logic({
        section_1_html: '<h2>⭐ Soft Profumatore Sogni di Passione 250 ml</h2><p>Koncentrat zapachowy.</p>',
        section_4_html: '<h2>✍️ Sposób użycia</h2><ol><li>✍️ <b>Krok 1 – Ochrona:</b> Stosować rękawice ochronne i ochronę oczu / ochronę twarzy.</li></ol>',
        section_6_html: cleanS6
    }, {
        productName: 'Soft Profumatore Sogni di Passione Perfum do prania i podłóg 250 ml',
        isChemical: true,
        requiresProtectiveGloves: true,
        pimWarnings: SOFT_MAGIC_PASSION_LABEL_WARNINGS,
        features
    });
    assert.equal(domVal.valid, true, `validate_domain_and_chemical_logic odrzuciło etykietowe S6/S4: ${domVal.errors.join(' | ')}`);
});

test('ADR-0213: Detekcja zakazanego Lilialu w zapisach IUPAC (EN / IT / PL)', () => {
    const sample8003640080038 = '15-30% Non-ionic surfactants, Parfum, Coumarin, Limonene, Linalool. Contains: 1-Heptanol, 2-propyl, 7EO, Linalool, 3-(4-tert-butylphenyl)-2-methylpropanal, Coumarin';

    assert.equal(hasBannedLilial('3-(4-tert-butylphenyl)-2-methylpropanal'), true);
    assert.equal(hasBannedLilial('3-(4-tert-butilfenil)-2-metilpropanale'), true);
    assert.equal(hasBannedLilial('3-(4-tert-butylofenylo)-2-metylopropanal'), true);
    assert.equal(hasBannedLilial(sample8003640080038), true);

    const gateRes = gate_ingredients([
        'Parfum',
        'Linalool',
        '3-(4-tert-butylphenyl)-2-methylpropanal'
    ]);
    assert.equal(gateRes.status, 'BANNED_SUBSTANCE_DETECTED');
});

test('ADR-0213: Tarcza parametru "Bezpieczny dla skóry" przy zagrożeniach CLP (H317 / GHS05 / P280)', () => {
    assert.equal(hasSkinOrCorrosiveClpHazard({
        warningsText: SOFT_MAGIC_PASSION_LABEL_WARNINGS,
        clpPictograms: 'GHS05, GHS09, GHS07'
    }), true);
    assert.equal(hasSkinOrCorrosiveClpHazard({
        warningsText: 'P102 – Chronić przed dziećmi.',
        clpPictograms: ''
    }), false);

    const schema = [
        {
            id: 'bezpieczny',
            name: 'Bezpieczny dla skóry',
            type: 'dictionary',
            required: false,
            dictionary: [{ id: '1', value: 'Tak' }, { id: '2', value: 'Nie' }]
        }
    ];

    const hazardousRes = mapPackagingFeaturesToAllegroSchema({
        allegroSchema: schema,
        currentFeatures: { 'Bezpieczny dla skóry': 'Tak' },
        visionBack: {
            'Piktogramy CLP (Etykieta)': 'GHS05, GHS09, GHS07',
            'Ostrzeżenia (Etykieta)': SOFT_MAGIC_PASSION_LABEL_WARNINGS
        },
        product: { name: 'Soft Magic Passion 250 ml', ean: '8003640080038' }
    });
    assert.equal(hazardousRes.updatedFeatures['Bezpieczny dla skóry'], 'Nie');
    assert.equal(hazardousRes.overriddenParams['Bezpieczny dla skóry']?.reason, 'clp_skin_hazard_contradicts_safe_for_skin');

    const mildRes = mapPackagingFeaturesToAllegroSchema({
        allegroSchema: schema,
        currentFeatures: { 'Bezpieczny dla skóry': 'Tak' },
        visionBack: { 'Ostrzeżenia (Etykieta)': 'P102 – Chronić przed dziećmi.' },
        product: { name: 'Łagodny płyn do płukania 1 L', ean: '8000000000001' }
    });
    assert.equal(mildRes.updatedFeatures['Bezpieczny dla skóry'], 'Tak');
});

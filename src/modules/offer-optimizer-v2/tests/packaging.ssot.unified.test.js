const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const visionExtractor = require('../vision-extractor.service');
const {
    PACKAGING_BACK_SYNC_KEYS,
    inferTravelMiniSize,
    syncBackScanFeaturesIntoTarget,
    resolveUnifiedPackagingPassport
} = require('../services/packaging-ssot.service');
const { mapPackagingFeaturesToAllegroSchema } = require('../services/allegro-param-automapper.service');
const { buildDeterministicSection5 } = require('../services/deterministic-pipeline.engine');
const { FRONT_PROTECTED_BACK_KEYS, mergeFrontScanFeaturesSafely } = require('../services/label-truth.helpers');

const buildProrasoSchema = () => ([
    { id: '248811', name: 'Marka', type: 'dictionary', dictionary: [{ value: 'Proraso' }, { value: 'Nivea' }, { value: 'inna' }] },
    { id: '1', name: 'Rodzaj', type: 'dictionary', dictionary: [{ value: 'pianka' }, { value: 'żel' }, { value: 'krem' }] },
    { id: '2', name: 'Pojemność', type: 'integer', unit: 'ml' },
    { id: '3', name: 'Waga', type: 'integer', unit: 'g' },
    { id: '4', name: 'Opakowanie', type: 'dictionary', dictionary: [{ value: 'atomizer' }, { value: 'puszka (spray)' }, { value: 'butelka' }, { value: 'tubka' }] },
    { id: '5', name: 'Wielkość', type: 'dictionary', dictionary: [{ value: 'Miniaturka' }, { value: 'Produkt pełnowymiarowy' }] },
    { id: '6', name: 'Kraj pochodzenia', type: 'dictionary', dictionary: [{ value: 'Włochy' }, { value: 'Niemcy' }, { value: 'Polska' }] },
    { id: '7', name: 'Zapach', type: 'string' },
    { id: '8', name: 'Właściwości', type: 'dictionary', restrictions: { multipleChoices: true }, dictionary: [{ value: 'do skóry wrażliwej' }, { value: 'efekt chłodzenia' }, { value: 'nawilżające' }] },
    { id: '9', name: 'Linia', type: 'string' }
]);

test('ADR-0217: back-only extraction + packaging SSOT overrides ALL stale BaseLinker/Allegro catalog parameters', () => {
    const parsedBack = visionExtractor.buildBackPackParsedOutput({
        has_ingredients_label: true,
        has_back_label: true,
        inci: 'Aqua, Stearic Acid, Triethanolamine, Butane, Glycerin, Eucalyptus Globulus Leaf Oil, Menthol, Parfum',
        warnings: 'Pojemnik pod ciśnieniem: ogrzanie grozi wybuchem.',
        usage_instructions: 'Zwilżyć twarz ciepłą wodą, wstrząsnąć puszką przed użyciem i nanieść piankę.',
        oficjalna_nazwa_kontretykieta: 'Proraso Schiuma da Barba Rinfrescante',
        marka_kontretykieta: 'Proraso',
        linia_produktowa_kontretykieta: 'Verde',
        wariant_kontretykieta: 'Rinfrescante',
        pojemnosc_waga: '50 ml e',
        waga_netto: '48 g',
        wielkosc_format: null,
        dozownik: 'brak',
        zapach_kontretykieta: 'Eukaliptus i mentol',
        postac_kontretykieta: 'pianka',
        target_surfaces: 'do golenia, do skóry normalnej i wrażliwej',
        typ_skory_wlosow: 'do skóry wrażliwej',
        dzialanie_wlasciwosci: ['efekt chłodzenia', 'odświeżające'],
        kluczowe_skladniki: ['Olej eukaliptusowy', 'Mentol'],
        deklaracje_free_from: ['bez parabenów', 'bez barwników'],
        manufacturer_name: 'Ludovico Martelli S.p.A.',
        manufacturer_address_contact: 'Via Faentina 169/12, 50014 Fiesole (FI), Italy',
        country_of_origin: 'Włochy',
        packaging_type: 'puszka (spray)',
        pao_trwalosc: '12M',
        ean_kod_kreskowy: '8004395009459'
    });

    assert.equal(parsedBack.pimFeatures['Pojemność / Waga (Etykieta)'], '50 ml');
    assert.equal(parsedBack.pimFeatures['Waga netto (Etykieta)'], '48 g');
    assert.equal(parsedBack.pimFeatures['Marka (Etykieta)'], 'Proraso');
    assert.equal(parsedBack.pimFeatures['Opakowanie (Etykieta)'], 'puszka (spray)');

    const staleFeatures = {
        Marka: 'inna',
        Rodzaj: 'żel',
        Pojemność: '400',
        Waga: '400',
        Opakowanie: 'atomizer',
        Wielkość: 'Produkt pełnowymiarowy',
        'Kraj pochodzenia': 'Niemcy',
        Właściwości: 'efekt chłodzenia',
        Linia: 'Stara Linia'
    };

    syncBackScanFeaturesIntoTarget({
        updatedFeatures: staleFeatures,
        backFeatures: parsedBack.pimFeatures,
        extractionBackRes: {
            found: true,
            inci: parsedBack.validInci,
            warnings: parsedBack.validWarnings,
            usageInstructions: parsedBack.validUsage
        }
    });

    assert.equal(staleFeatures['Pojemność / Waga'], '50 ml');

    const mapResult = mapPackagingFeaturesToAllegroSchema({
        allegroSchema: buildProrasoSchema(),
        currentFeatures: staleFeatures,
        visionFront: {},
        visionBack: parsedBack.pimFeatures,
        product: {
            ean: '8004395009459',
            name: 'Proraso Pianka do golenia eukaliptus i mentol 50 ml',
            category: { name: 'Pianki do golenia' },
            brand: { name: 'inna' }
        }
    });

    assert.equal(mapResult.updatedFeatures['Pojemność'], '50');
    assert.equal(mapResult.updatedFeatures['Waga'], '48');
    assert.equal(mapResult.updatedFeatures['Opakowanie'], 'puszka (spray)');
    assert.equal(mapResult.updatedFeatures['Wielkość'], 'Miniaturka');
    assert.equal(mapResult.updatedFeatures['Rodzaj'], 'pianka');
    assert.equal(mapResult.updatedFeatures['Marka'], 'Proraso');
    assert.equal(mapResult.updatedFeatures['Kraj pochodzenia'], 'Włochy');
    assert.equal(mapResult.updatedFeatures['Zapach'], 'Eukaliptus i mentol');
    assert.equal(mapResult.updatedFeatures['Linia'], 'Verde');
    assert.ok(String(mapResult.updatedFeatures['Właściwości']).includes('do skóry wrażliwej'));
    assert.ok(String(mapResult.updatedFeatures['Właściwości']).includes('efekt chłodzenia'));
    assert.equal(mapResult.overriddenParams['Pojemność']?.from, '400');
    assert.equal(mapResult.overriddenParams['Pojemność']?.to, '50');
    assert.equal(mapResult.overriddenParams['Opakowanie']?.to, 'puszka (spray)');
    assert.equal(mapResult.overriddenParams['Wielkość']?.to, 'Miniaturka');
});

test('ADR-0217: inferTravelMiniSize only marks Miniaturka for <=75ml on high-volume categories, never on face creams/serums', () => {
    assert.equal(inferTravelMiniSize('50 ml', 'Pianki do golenia'), 'Miniaturka');
    assert.equal(inferTravelMiniSize('50 ml', 'Szampony do włosów'), 'Miniaturka');
    assert.equal(inferTravelMiniSize('50 ml', 'Kremy do twarzy'), '');
    assert.equal(inferTravelMiniSize('30 ml', 'Serum do twarzy'), '');
    assert.equal(inferTravelMiniSize('50 ml', 'Perfumy męskie'), '');
    assert.equal(inferTravelMiniSize('400 ml', 'Pianki do golenia'), 'Produkt pełnowymiarowy');
});

test('ADR-0217: Section 5 prioritizes verified label capacity and brand over stale BaseLinker arguments', () => {
    const html = buildDeterministicSection5({
        productName: 'Proraso Pianka do golenia 50 ml',
        brand: 'inna',
        line: 'StaraLinia',
        capacity: '400 ml',
        visionFeatures: {
            'Marka (Etykieta)': 'Proraso',
            'Linia produktowa (Etykieta)': 'Verde',
            'Pojemność / Waga (Etykieta)': '50 ml',
            'Postać (Etykieta)': 'pianka'
        },
        features: {
            'Marka (Etykieta)': 'Proraso',
            'Linia produktowa (Etykieta)': 'Verde',
            'Pojemność / Waga (Etykieta)': '50 ml'
        }
    });

    assert.ok(html.includes('Proraso'));
    assert.ok(html.includes('50 ml'));
    assert.ok(!html.includes('400 ml'));
});

test('ADR-0217: Front-Back symmetry in schemas, Pro escalation merge, front-INCI fallback, and front-scan protection', () => {
    const frontProps = visionExtractor.frontVisionSchema.properties;
    for (const k of ['waga_netto', 'wielkosc_format', 'typ_skory_wlosow', 'dzialanie_wlasciwosci', 'deklaracje_free_from', 'numeric_ph', 'pao_trwalosc', 'ufi_code', 'manufacturer_name', 'manufacturer_address_contact', 'ean_kod_kreskowy', 'inci', 'warnings', 'usage_instructions']) {
        assert.ok(Object.prototype.hasOwnProperty.call(frontProps, k), `frontVisionSchema missing ${k}`);
    }

    for (const syncKey of PACKAGING_BACK_SYNC_KEYS) {
        assert.ok(FRONT_PROTECTED_BACK_KEYS.has(syncKey), `FRONT_PROTECTED_BACK_KEYS missing ${syncKey}`);
    }

    const mergedEsc = visionExtractor.mergeProEscalationResult(
        { inci: null, pojemnosc_waga: '50 ml', marka_kontretykieta: 'Proraso', country_of_origin: 'Włochy' },
        { inci: 'Aqua, Stearic Acid', pojemnosc_waga: null, marka_kontretykieta: null, country_of_origin: null }
    );
    assert.equal(mergedEsc.pojemnosc_waga, '50 ml');
    assert.equal(mergedEsc.marka_kontretykieta, 'Proraso');
    assert.equal(mergedEsc.country_of_origin, 'Włochy');

    const target = {};
    syncBackScanFeaturesIntoTarget({
        updatedFeatures: target,
        backFeatures: {},
        extractionBackRes: null,
        frontFeatures: {
            'Skład/INCI (Front)': 'AQUA, GLYCERIN, PARFUM',
            'Ostrzeżenia (Front)': 'Unikać kontaktu z oczami.',
            'Sposób użycia (Front)': 'Nałożyć niewielką ilość.'
        }
    });
    assert.equal(target['Skład/INCI'], 'AQUA, GLYCERIN, PARFUM');
    assert.equal(target['Ostrzeżenia'], 'Unikać kontaktu z oczami.');
    assert.equal(target['Sposób użycia'], 'Nałożyć niewielką ilość.');

    const mergedSafe = mergeFrontScanFeaturesSafely(
        {
            Pojemność: '0.9',
            'Pojemność / Waga (Etykieta)': '50 ml',
            'Waga netto (Etykieta)': '48 g'
        },
        {
            'Pojemność / Waga': '900 ml',
            Pojemność: '0.9',
            Postać: 'płyn',
            'Postać (Etykieta)': 'płyn'
        }
    );
    assert.equal(mergedSafe.updatedFeatures['Pojemność / Waga (Etykieta)'], '50 ml');
    assert.equal(mergedSafe.updatedFeatures['Waga netto (Etykieta)'], '48 g');
    assert.equal(mergedSafe.updatedFeatures['Postać (Front)'], 'płyn');
    assert.equal(mergedSafe.updatedFeatures['Pojemność'], '0.9');
});

test('ADR-0217: resolveUnifiedPackagingPassport exposes full passport across front and back', () => {
    const passport = resolveUnifiedPackagingPassport({
        'Marka (Etykieta)': 'Proraso',
        'Pojemność / Waga (Etykieta)': '50 ml',
        'Waga netto (Etykieta)': '48 g',
        'Opakowanie (Etykieta)': 'puszka (spray)',
        'Deklaracje Free-From (Etykieta)': 'Vegan, bez parabenów'
    }, { categoryName: 'Pianki do golenia' });

    assert.equal(passport.brand, 'Proraso');
    assert.equal(passport.brandFromLabel, true);
    assert.equal(passport.capacityRaw, '50 ml');
    assert.equal(passport.sizeFormat, 'Miniaturka');
    assert.equal(passport.isVegan, true);
});

test('ADR-0217: Frontend syncFeaturesFromLabelTruth repairs stale catalog parameters from back-label SSOT', async () => {
    const fePath = path.resolve(__dirname, '../../../../frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js');
    const feMod = await import(pathToFileURL(fePath).href);

    const synced = feMod.syncFeaturesFromLabelTruth({
        Marka: 'inna',
        Rodzaj: 'żel',
        Pojemność: '400',
        Waga: '400',
        Opakowanie: 'atomizer',
        Wielkość: 'Produkt pełnowymiarowy',
        'Kraj pochodzenia': 'Niemcy',
        Kategoria: 'Pianki do golenia',
        'Marka (Etykieta)': 'Proraso',
        'Postać (Etykieta)': 'pianka',
        'Pojemność / Waga (Etykieta)': '50 ml',
        'Waga netto (Etykieta)': '48 g',
        'Opakowanie (Etykieta)': 'puszka (spray)',
        'Kraj pochodzenia (Etykieta)': 'Włochy'
    }, buildProrasoSchema());

    assert.equal(synced.features['Pojemność'], '50');
    assert.equal(synced.features['Waga'], '48');
    assert.equal(synced.features['Opakowanie'], 'puszka (spray)');
    assert.equal(synced.features['Wielkość'], 'Miniaturka');
    assert.equal(synced.features['Rodzaj'], 'pianka');
    assert.equal(synced.features['Marka'], 'Proraso');
    assert.equal(synced.features['Kraj pochodzenia'], 'Włochy');
    assert.ok(synced.appliedCount >= 7);
});

const test = require('node:test');
const assert = require('node:assert');
const {
    isCompleteCosmeticInci,
    hasInSituSoapFormation,
    analyzeInciForAllegroParams,
    filterContradictoryFreeFromTokens
} = require('../services/inci-allegro-analyzer.service');
const {
    mapPackagingFeaturesToAllegroSchema
} = require('../services/allegro-param-automapper.service');

const ALL_FREE_FROM_DICT = [
    'PEG', 'PPG', 'SLES', 'SLS', 'alkoholu', 'aluminium', 'amoniaku',
    'barwników', 'fosforanów', 'mydła', 'nie dotyczy', 'olejów mineralnych',
    'parabenów', 'parafiny', 'siarczanów', 'silikonów',
    'składników pochodzenia zwierzęcego', 'soli', 'substancji zapachowych'
].map((v, idx) => ({ id: String(idx + 1), value: v }));

const SAMPLE_SCHEMA = [
    {
        id: 'p_free_from',
        name: 'Produkt nie zawiera',
        type: 'dictionary',
        restrictions: { multipleChoices: true },
        dictionary: ALL_FREE_FROM_DICT
    },
    {
        id: 'p_contains',
        name: 'Produkt zawiera',
        type: 'dictionary',
        restrictions: { multipleChoices: true },
        dictionary: [
            { id: 'c1', value: 'aloes' },
            { id: 'c2', value: 'masło shea' },
            { id: 'c3', value: 'gliceryna' },
            { id: 'c4', value: 'olej arganowy' }
        ]
    },
    {
        id: 'p_special',
        name: 'Szczególne składniki',
        type: 'dictionary',
        restrictions: { multipleChoices: false },
        dictionary: [
            { id: 's1', value: 'aloes' },
            { id: 's2', value: 'masło shea' },
            { id: 's3', value: 'gliceryna' },
            { id: 's4', value: 'brak' }
        ]
    },
    {
        id: 'p_traits',
        name: 'Cechy dodatkowe',
        type: 'dictionary',
        restrictions: { multipleChoices: true },
        dictionary: [
            { id: 't1', value: 'bez alkoholu' },
            { id: 't2', value: 'bez parabenów' },
            { id: 't3', value: 'bez silikonów' },
            { id: 't4', value: 'bez SLS' },
            { id: 't5', value: 'bez barwników' },
            { id: 't6', value: 'bez chloru' },
            { id: 't7', value: 'bez fosforanów' }
        ]
    }
];

const PRORASO_FOAM_INCI =
    'Aqua (Water/Eau), Stearic Acid, Triethanolamine, Butane, Glycerin, Laureth-23, Propane, Isobutane, ' +
    'Sodium Lauroyl Sarcosinate, Macadamia ternifolia Seed Oil, Parfum (Fragrance), Menthol, Eucalyptus globulus Leaf Oil, ' +
    'Eucalyptol, Camphor, Sodium Metasilicate, Tetrasodium Glutamate Diacetate, ' +
    'Pentaerythrityl Tetra-di-t-butyl Hydroxyhydrocinnamate, Phenoxyethanol, Benzyl Alcohol.';

test('ADR-0216: Deterministyczny analizator INCI pod listy wielokrotnego wyboru Allegro', async (t) => {
    await t.test('1. Proraso pianka do golenia: tryb ultra-konserwatywny blokuje alkoholu/PEG/mydła/zapach/zwierzęce, a zaznacza pewne braki', () => {
        assert.strictEqual(isCompleteCosmeticInci(PRORASO_FOAM_INCI), true);
        assert.strictEqual(hasInSituSoapFormation(PRORASO_FOAM_INCI.toLowerCase()), true);

        const res = analyzeInciForAllegroParams({
            inciText: PRORASO_FOAM_INCI,
            labelClaimsText: 'Testowany dermatologicznie, bez barwników',
            productName: 'Proraso Pianka do golenia odświeżająca 50 ml'
        });

        assert.strictEqual(res.isCompleteCosmetic, true);

        // Opcje ZABLOKOWANE w trybie konserwatywnym
        assert.strictEqual(res.freeFromOptions.includes('alkoholu'), false, 'Benzyl Alcohol musi blokować alkoholu');
        assert.strictEqual(res.freeFromOptions.includes('PEG'), false, 'Laureth-23 (etoksylat) musi blokować PEG');
        assert.strictEqual(res.freeFromOptions.includes('mydła'), false, 'Stearic Acid + Triethanolamine tworzą mydło in-situ');
        assert.strictEqual(res.freeFromOptions.includes('substancji zapachowych'), false, 'Parfum/Menthol/Eucalyptus muszą blokować substancji zapachowych');
        assert.strictEqual(res.freeFromOptions.includes('składników pochodzenia zwierzęcego'), false, 'Brak jawnej deklaracji Vegan musi blokować opcję wegańską');

        // Opcje POTWIERDZONIE NIEOBECNE w pełnym INCI Proraso
        const expectedFreeFrom = [
            'aluminium', 'amoniaku', 'barwników', 'fosforanów',
            'olejów mineralnych', 'parabenów', 'parafiny', 'PPG',
            'siarczanów', 'silikonów', 'SLES', 'SLS', 'soli'
        ];
        for (const opt of expectedFreeFrom) {
            assert.ok(res.freeFromOptions.includes(opt), `Oczekiwano zaznaczenia "${opt}" na podstawie INCI Proraso`);
        }
    });

    await t.test('2. Scalanie i czyszczenie sprzeczności w istniejącym "Produkt nie zawiera" + filtr AI', () => {
        const mapped = mapPackagingFeaturesToAllegroSchema({
            allegroSchema: SAMPLE_SCHEMA,
            currentFeatures: {
                'Skład/INCI': PRORASO_FOAM_INCI,
                'Produkt nie zawiera': 'barwników, alkoholu, parabenów, nie dotyczy',
                'Cechy dodatkowe': 'bez alkoholu, bez parabenów'
            },
            product: {
                ean: '8004395001613',
                name: 'Proraso Pianka do golenia 50 ml'
            }
        });

        const tokens = mapped.updatedFeatures['Produkt nie zawiera'].split(',').map(s => s.trim());
        assert.ok(tokens.includes('barwników'));
        assert.ok(tokens.includes('parabenów'));
        assert.ok(tokens.includes('silikonów'));
        assert.ok(tokens.includes('SLS'));
        assert.strictEqual(tokens.includes('alkoholu'), false, 'Sprzeczna wartość alkoholu musi zostać usunięta przy Benzyl Alcohol');
        assert.strictEqual(tokens.includes('nie dotyczy'), false, 'Placeholder nie dotyczy musi zniknąć');

        const cechTokens = mapped.updatedFeatures['Cechy dodatkowe'].split(',').map(s => s.trim());
        assert.strictEqual(cechTokens.includes('bez alkoholu'), false, 'Sprzeczna cecha bez alkoholu musi zostać usunięta');
        assert.ok(cechTokens.includes('bez parabenów'));
        assert.ok(cechTokens.includes('bez silikonów'));
        assert.ok(cechTokens.includes('bez SLS'));

        // Bezpośredni filtr propozycji LLM
        const filteredAi = filterContradictoryFreeFromTokens(['alkoholu', 'silikonów', 'PEG', 'nie dotyczy'], {
            inciText: PRORASO_FOAM_INCI
        });
        assert.deepStrictEqual(filteredAi, ['silikonów']);
    });

    await t.test('3. Kosmetyk z jawnym "100% Vegan" i bez jakichkolwiek alkoholi zaznacza wegańskie + alkoholu + składniki dodatnie z priorytetem', () => {
        const veganInci = 'Aqua, Glycerin, Butyrospermum Parkii Butter, Aloe Barbadensis Leaf Juice, Panthenol, Tocopherol';
        const mapped = mapPackagingFeaturesToAllegroSchema({
            allegroSchema: SAMPLE_SCHEMA,
            currentFeatures: {
                'Skład/INCI': veganInci,
                'Wyróżniki (Etykieta Front)': '100% Vegan, Formuła nawilżająca'
            },
            product: {
                ean: '8000137000001',
                name: 'Krem nawilżający z aloesem'
            }
        });

        const pnc = mapped.updatedFeatures['Produkt nie zawiera'].split(',').map(s => s.trim());
        assert.ok(pnc.includes('alkoholu'), 'Brak jakichkolwiek *alcohol* w INCI zezwala na zaznaczenie alkoholu');
        assert.ok(pnc.includes('składników pochodzenia zwierzęcego'), 'Jawna deklaracja 100% Vegan + czyste INCI zezwala na opcję wegańską');
        assert.ok(pnc.includes('parabenów'));
        assert.ok(pnc.includes('silikonów'));

        assert.strictEqual(mapped.updatedFeatures['Szczególne składniki'], 'aloes', 'Single-choice powinien preferować aloes przed gliceryną');
        assert.strictEqual(mapped.updatedFeatures['Produkt zawiera'], 'aloes, masło shea, gliceryna');
    });

    await t.test('4. Fałszywe roszczenie Vegan przy obecności Cera Alba / Mel w INCI musi zablokować składników pochodzenia zwierzęcego', () => {
        const res = analyzeInciForAllegroParams({
            inciText: 'Aqua, Cera Alba, Butyrospermum Parkii Butter, Tocopherol',
            labelClaimsText: 'Vegan',
            productName: 'Balsam z woskiem pszczelim'
        });
        assert.strictEqual(res.freeFromOptions.includes('składników pochodzenia zwierzęcego'), false);
    });

    await t.test('5. Pułapka produktowa "Mydło w płynie" blokuje zaznaczenie "nie zawiera mydła" bez deklaracji soap-free', () => {
        const mapped = mapPackagingFeaturesToAllegroSchema({
            allegroSchema: SAMPLE_SCHEMA,
            currentFeatures: {
                'Skład/INCI': 'Aqua, Sodium Lauryl Sulfate, Sodium Laureth Sulfate, Cocamidopropyl Betaine, Glycerin, Parfum'
            },
            product: {
                ean: '8032680390036',
                name: 'Dermomed Talco e Iris Mydło w płynie 750 ml'
            }
        });
        const pnc = mapped.updatedFeatures['Produkt nie zawiera'].split(',').map(s => s.trim());
        assert.strictEqual(pnc.includes('mydła'), false);
        assert.strictEqual(pnc.includes('SLS'), false);
        assert.strictEqual(pnc.includes('SLES'), false);
        assert.strictEqual(pnc.includes('substancji zapachowych'), false);
        assert.ok(pnc.includes('parabenów'));
        assert.strictEqual(mapped.updatedFeatures['Szczególne składniki'], 'gliceryna');
    });

    await t.test('6. Detergent WE 648/2004: zakaz zgadywania z braku w składzie — wyłącznie jawne deklaracje z etykiety', () => {
        const detergentInci = '5-15% Anionic surfactants, <5% Non-ionic surfactants, Parfum';
        assert.strictEqual(isCompleteCosmeticInci(detergentInci), false);

        const withoutClaims = analyzeInciForAllegroParams({
            inciText: detergentInci,
            labelClaimsText: 'Skuteczny w 30°C',
            productName: 'Płyn do prania 1500 ml'
        });
        assert.deepStrictEqual(withoutClaims.freeFromOptions, []);

        const withExplicitClaims = analyzeInciForAllegroParams({
            inciText: detergentInci,
            labelClaimsText: 'bez fosforanów, bez chloru',
            productName: 'Żel do prania bez fosforanów'
        });
        assert.deepStrictEqual(withExplicitClaims.freeFromOptions, ['fosforanów']);
        assert.ok(withExplicitClaims.freeFromCechyOptions.includes('bez fosforanów'));
        assert.ok(withExplicitClaims.freeFromCechyOptions.includes('bez chloru'));
    });
});

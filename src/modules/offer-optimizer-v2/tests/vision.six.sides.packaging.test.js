const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const aiWrapper = require('../ai.wrapper');
const aiMetricsService = require('../../../core/ai.metrics.service');
const visionExtractor = require('../vision-extractor.service');
const { cleanFeaturesForPrompt } = require('../services/deterministic-pipeline.engine');
const { isInternalLabelImageKey } = require('../services/label-truth.helpers');
const {
    syncBackScanFeaturesIntoTarget,
    resolveUnifiedPackagingPassport
} = require('../services/packaging-ssot.service');

async function makePngDataUri(r, g, b) {
    const buf = await sharp({
        create: { width: 120, height: 120, channels: 3, background: { r, g, b } }
    }).png().toBuffer();
    return `data:image/png;base64,${buf.toString('base64')}`;
}

test('ADR-0220: extractInciFromBackPack w trybie combineAllImages analizuje łącznie 5 ścianek (Tył, Bok 1, Bok 2, Góra, Dół) — łącznie 6 stron z Frontem', async () => {
    assert.equal(visionExtractor.MAX_BACK_LABEL_SIDES, 5);

    const sides = await Promise.all([
        makePngDataUri(240, 240, 240),
        makePngDataUri(220, 235, 240),
        makePngDataUri(230, 220, 240),
        makePngDataUri(240, 230, 220),
        makePngDataUri(210, 240, 220)
    ]);

    const origCall = aiWrapper.callAgentWithTelemetry;
    let capturedPayload = null;
    aiWrapper.callAgentWithTelemetry = async (payload) => {
        capturedPayload = payload;
        return {
            result: {
                has_ingredients_label: true,
                has_back_label: true,
                inci: 'AQUA, GLYCERIN, SODIUM LAURETH SULFATE, PARFUM',
                warnings: 'Chronić przed dziećmi.',
                usage_instructions: 'Nałożyć na wilgotną skórę i spłukać.',
                ean_kod_kreskowy: '8001234567890',
                pao_trwalosc: '12M'
            },
            usage: { promptTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 140 }
        };
    };

    try {
        const res = await visionExtractor.extractInciFromBackPack(
            sides,
            '8001234567890',
            () => {},
            null,
            {
                combineAllImages: true,
                disableProEscalation: true
            }
        );

        assert.equal(res.found, true);
        assert.ok(capturedPayload, 'Model Vision musiał otrzymać żądanie');
        const fullFrameLabels = capturedPayload.images
            .map(img => img.label || '')
            .filter(lbl => lbl.includes('PEŁNY KADR'));

        assert.equal(fullFrameLabels.length, 5);
        assert.ok(fullFrameLabels[0].includes('TYŁ OPAKOWANIA'));
        assert.ok(fullFrameLabels[1].includes('BOK 1'));
        assert.ok(fullFrameLabels[2].includes('BOK 2'));
        assert.ok(fullFrameLabels[3].includes('GÓRA / WIECZKO'));
        assert.ok(fullFrameLabels[4].includes('DÓŁ / SPÓD'));

        assert.equal(res.capturedImages.length, 5);
        assert.deepEqual(res.capturedImages.map(c => c.label), ['Tył', 'Bok 1', 'Bok 2', 'Góra', 'Dół']);
        assert.equal(res.pimFeatures['Kod EAN (Etykieta)'], '8001234567890');
        assert.equal(res.pimFeatures['PAO (Etykieta)'], '12M');
    } finally {
        aiWrapper.callAgentWithTelemetry = origCall;
    }
});

test('ADR-0220: filtry promptów i klucze wewnętrzne blokują wyciek slotów 4 (Góra) i 5 (Dół)', () => {
    assert.equal(isInternalLabelImageKey('Zdjęcie tyłu opakowania 4'), true);
    assert.equal(isInternalLabelImageKey('Zdjęcie tyłu opakowania 5'), true);
    assert.equal(isInternalLabelImageKey('_backImageUrl4'), true);
    assert.equal(isInternalLabelImageKey('_backImageUrl5'), true);

    const cleaned = cleanFeaturesForPrompt({
        'Marka': 'Proraso',
        'Zdjęcie frontu opakowania': 'data:image/png;base64,AAA',
        'Zdjęcie tyłu opakowania': 'data:image/png;base64,BBB',
        'Zdjęcie tyłu opakowania 4': 'data:image/png;base64,TOP',
        'Zdjęcie tyłu opakowania 5': 'data:image/png;base64,BOTTOM',
        '_backImageUrl4': 'https://example.com/top.jpg',
        '_backImageUrl5': 'https://example.com/bottom.jpg'
    });

    assert.equal(cleaned['Marka'], 'Proraso');
    assert.equal(cleaned['Zdjęcie tyłu opakowania 4'], undefined);
    assert.equal(cleaned['Zdjęcie tyłu opakowania 5'], undefined);
    assert.equal(cleaned['_backImageUrl4'], undefined);
    assert.equal(cleaned['_backImageUrl5'], undefined);
});


test('ADR-0221: holistic RECITATION spada na tryb per-ścianka z ustrukturyzowanym odzyskiem A–Z i konwersją convertRecoveryResultToBackPackShape', async () => {
    const sampleShape = visionExtractor.convertRecoveryResultToBackPackShape({
        has_ingredients_label: true,
        has_back_label: true,
        ingredients_sorted_az: ['Citronellol', 'Geraniol', 'Linalool'],
        signal_word_pl: 'UWAGA',
        hazards_pl: ['Działa drażniąco na skórę.'],
        precautions_pl: ['Chronić przed dziećmi.'],
        clp_pictograms: ['GHS07'],
        usage_steps_pl: ['Zdjąć nakrętkę i umieścić wkład w dyfuzorze.'],
        piramida_zapachowa: 'Nuty głowy: grejpfrut, mandarynka; Nuty serca: wiśnia, piwonia',
        material_opakowania_recykling: 'PAP 21 (karton), PP 5 (nakrętka), GL 70 (flakon)',
        kod_producenta_ref: 'Ref. 0019',
        ean_kod_kreskowy: '8001280308420'
    });
    assert.equal(sampleShape.inci, 'Citronellol, Geraniol, Linalool');
    assert.match(sampleShape.warnings, /UWAGA/);
    assert.match(sampleShape.warnings, /Działa drażniąco na skórę\./);
    assert.deepEqual(sampleShape.clp_pictograms, ['GHS07']);
    assert.equal(sampleShape.kod_producenta_ref, 'Ref. 0019');

    const sides = await Promise.all([
        makePngDataUri(240, 240, 240),
        makePngDataUri(220, 235, 240)
    ]);

    const origCall = aiWrapper.callAgentWithTelemetry;
    let callIdx = 0;
    aiWrapper.callAgentWithTelemetry = async (payload) => {
        callIdx += 1;
        // Call 1: holistic 2-side scan -> RECITATION
        if (callIdx === 1) {
            throw new Error('BLOKADA RECITATION: Agent 0 skopiował zbyt dużo tekstu z internetu');
        }
        // Call 2: Tył standard -> RECITATION
        if (callIdx === 2) {
            throw new Error('BLOKADA RECITATION: Agent 0 skopiował zbyt dużo tekstu z internetu');
        }
        // Call 3: Tył structured anti-RECITATION recovery -> OK
        if (callIdx === 3) {
            assert.match(payload.prompt, /ZASADA ANTY-RECITATION/);
            return {
                    result: {
                        has_ingredients_label: true,
                        has_back_label: true,
                        ingredients_sorted_az: [
                            'Citrus Aurantium Bergamia Peel Oil',
                            'Citronellol',
                            'Coumarin',
                            'Geraniol',
                            'Hexyl cinnamal',
                            'Limonene',
                            'Linalool'
                        ],
                        signal_word_pl: 'UWAGA',
                        hazards_pl: ['Może powodować reakcję alergiczną skóry.'],
                        precautions_pl: ['W razie kontaktu z oczami ostrożnie płukać wodą.'],
                        clp_pictograms: ['GHS07'],
                        pojemnosc_waga: '20 ml',
                        producent_dystrybutor: 'Paglieri S.p.A.'
                    },
                    usage: { promptTokenCount: 120, candidatesTokenCount: 80, totalTokenCount: 200 }
                };
        }
        // Call 4: Bok 1 normal -> olfactory pyramid + metadata
        return {
            result: {
                has_ingredients_label: false,
                has_back_label: true,
                piramida_zapachowa: 'Nuty głowy: grejpfrut, mandarynka; Nuty serca: wiśnia, konwalia, piwonia; Nuty bazy: bursztyn, wanilia',
                material_opakowania_recykling: 'PAP 21 (karton), PP 5 (nakrętka), GL 70 (flakon)',
                kod_producenta_ref: 'Ref. 0019',
                ean_kod_kreskowy: '8001280308420'
            },
            usage: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }
        };
    };

    try {
        const res = await visionExtractor.extractInciFromBackPack(
            sides,
            '8001280308420',
            () => {},
            null,
            { combineAllImages: true, disableProEscalation: true }
        );

        assert.equal(callIdx, 4);
        assert.equal(res.found, true);
        assert.equal(
            res.inci,
            'Citrus Aurantium Bergamia Peel Oil, Citronellol, Coumarin, Geraniol, Hexyl cinnamal, Limonene, Linalool'
        );
        assert.deepEqual(res.clpPictograms, ['GHS07']);
        assert.match(res.warnings, /Hasło ostrzegawcze – UWAGA/);
        assert.equal(res.pimFeatures['Nuty zapachowe (Etykieta)'], 'Nuty głowy: grejpfrut, mandarynka; Nuty serca: wiśnia, konwalia, piwonia; Nuty bazy: bursztyn, wanilia');
        assert.equal(res.pimFeatures['Materiał opakowania (Etykieta)'], 'PAP 21 (karton), PP 5 (nakrętka), GL 70 (flakon)');
        assert.equal(res.pimFeatures['Kod producenta (Etykieta)'], 'Ref. 0019');
        assert.equal(res.pimFeatures['Kod EAN (Etykieta)'], '8001280308420');
    } finally {
        aiWrapper.callAgentWithTelemetry = origCall;
    }
});

test('ADR-0221: automatyczny obrót o 180 stopni dla ścianki >=200px odzyskuje pusty odczyt góry opakowania', async () => {
    const rawRgb = Buffer.alloc(240 * 240 * 3, 255);
    // Top half black so rotate(180) guarantees a different PNG payload
    rawRgb.fill(0, 0, 240 * 120 * 3);
    const largeTopBuf = await sharp(rawRgb, { raw: { width: 240, height: 240, channels: 3 } }).png().toBuffer();
    const largeTopDataUri = `data:image/png;base64,${largeTopBuf.toString('base64')}`;

    const origCall = aiWrapper.callAgentWithTelemetry;
    const seenDataUrls = [];
    aiWrapper.callAgentWithTelemetry = async (payload) => {
        seenDataUrls.push(payload.images?.[0]?.base64 || payload.image?.base64);
        if (seenDataUrls.length === 1) {
            return {
                result: { has_ingredients_label: false, has_back_label: false },
                usage: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 }
            };
        }
        return {
            result: {
                has_ingredients_label: false,
                has_back_label: true,
                usage_instructions: '1. Odkręcić nakrętkę i wcisnąć flakon. 2. Obracać pokrętło intensywności.'
            },
            usage: { promptTokenCount: 55, candidatesTokenCount: 25, totalTokenCount: 80 }
        };
    };

    try {
        const res = await visionExtractor.extractInciFromBackPack(
            [largeTopDataUri],
            '8001280308420',
            () => {},
            null,
            { combineAllImages: false, disableProEscalation: true }
        );

        assert.equal(seenDataUrls.length, 2);
        assert.ok(seenDataUrls[0]);
        assert.ok(seenDataUrls[1]);
        assert.notEqual(seenDataUrls[1], seenDataUrls[0], 'Druga próba powinna wysłać obrócony o 180° obraz');
        assert.equal(res.found, true);
        assert.match(res.usageInstructions, /1\. Odkręcić nakrętkę/);
    } finally {
        aiWrapper.callAgentWithTelemetry = origCall;
    }
});

test('ADR-0221: mergeMultiSideParsedResults oraz Packaging SSOT scalają bezstratnie wszystkie 5 tylnych ścianek (Tył, Bok 1, Bok 2, Góra, Dół)', () => {
    const merged = visionExtractor.mergeMultiSideParsedResults([
        {
            label: 'Tył',
            usage: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
            parsed: {
                validInci: 'Citronellol, Limonene, Linalool',
                validWarnings: 'Hasło ostrzegawcze – UWAGA.',
                validUsage: null,
                validPictograms: ['GHS07'],
                pimFeatures: {
                    'Pojemność (Etykieta)': '20 ml',
                    'Producent / Dystrybutor (Etykieta)': 'Paglieri S.p.A.'
                }
            }
        },
        {
            label: 'Bok 1',
            usage: { promptTokenCount: 80, candidatesTokenCount: 40, totalTokenCount: 120 },
            parsed: {
                validInci: null,
                validWarnings: null,
                validUsage: null,
                validPictograms: [],
                pimFeatures: {
                    'Nuty zapachowe (Etykieta)': 'Głowa: grejpfrut; Serce: wiśnia, piwonia; Baza: wanilia'
                }
            }
        },
        {
            label: 'Bok 2',
            usage: { promptTokenCount: 80, candidatesTokenCount: 40, totalTokenCount: 120 },
            parsed: {
                validInci: null,
                validWarnings: 'Nie stawiać w pobliżu powierzchni lakierowanych.',
                validUsage: 'Przechowywać flakon zawsze w pozycji pionowej.',
                validPictograms: [],
                pimFeatures: {}
            }
        },
        {
            label: 'Góra',
            usage: { promptTokenCount: 80, candidatesTokenCount: 40, totalTokenCount: 120 },
            parsed: {
                validInci: null,
                validWarnings: null,
                validUsage: '1. Odkręcić nakrętkę i umieścić w urządzeniu. 2. Ustawić intensywność.',
                validPictograms: [],
                pimFeatures: {}
            }
        },
        {
            label: 'Dół',
            usage: { promptTokenCount: 80, candidatesTokenCount: 30, totalTokenCount: 110 },
            parsed: {
                validInci: null,
                validWarnings: null,
                validUsage: null,
                validPictograms: [],
                pimFeatures: {
                    'Materiał opakowania (Etykieta)': 'PAP 21, PP 5, GL 70',
                    'Kod EAN (Etykieta)': '8001280308420',
                    'Kod producenta (Etykieta)': 'Ref. 0019'
                }
            }
        }
    ]);

    assert.equal(merged.validInci, 'Citronellol, Limonene, Linalool');
    assert.match(merged.validUsage, /pozycji pionowej/);
    assert.match(merged.validUsage, /Odkręcić nakrętkę/);
    assert.match(merged.validWarnings, /UWAGA/);
    assert.match(merged.validWarnings, /powierzchni lakierowanych/);
    assert.equal(merged.pimFeatures['Nuty zapachowe (Etykieta)'], 'Głowa: grejpfrut; Serce: wiśnia, piwonia; Baza: wanilia');
    assert.equal(merged.pimFeatures['Materiał opakowania (Etykieta)'], 'PAP 21, PP 5, GL 70');
    assert.equal(merged.pimFeatures['Kod EAN (Etykieta)'], '8001280308420');
    assert.equal(merged.pimFeatures['Kod producenta (Etykieta)'], 'Ref. 0019');

    const target = { 'Marka': 'Felce Azzurra' };
    syncBackScanFeaturesIntoTarget({
        updatedFeatures: target,
        backFeatures: merged.pimFeatures,
        extractionBackRes: {
            inci: merged.validInci,
            warnings: merged.validWarnings,
            usageInstructions: merged.validUsage,
            clpPictograms: merged.validPictograms
        }
    });
    const passport = resolveUnifiedPackagingPassport(target);
    assert.equal(passport.olfactoryNotes, 'Głowa: grejpfrut; Serce: wiśnia, piwonia; Baza: wanilia');
    assert.equal(passport.packagingMaterial, 'PAP 21, PP 5, GL 70');
    assert.equal(passport.manufacturerRefCode, 'Ref. 0019');
    assert.equal(passport.ean, '8001280308420');
});

test('ADR-0221: ai.wrapper przekazuje ścisły boolean false do aiMetricsService.logUsage przy blokadzie RECITATION', async () => {
    const origGenerate = aiWrapper.ai.models.generateContent;
    const origLogUsage = aiMetricsService.logUsage;
    const origKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key';

    const logged = [];
    aiMetricsService.logUsage = async (agentId, modelUsed, usage, isSuccess, attempts, errorMsg) => {
        logged.push({ agentId, modelUsed, isSuccess, errorMsg });
    };

    aiWrapper.ai.models.generateContent = async () => ({
        candidates: [{ finishReason: 'RECITATION' }],
        text: '',
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 0, totalTokenCount: 50 }
    });

    try {
        await assert.rejects(
            () => aiWrapper.callAgentWithTelemetry({
                agentId: '0',
                prompt: 'Odczytaj etykietę testową',
                schema: {
                    type: 'object',
                    properties: { inci: { type: 'string' } }
                },
                retryDelaysMs: [1],
                disableJitter: true
            }),
            /BLOKADA RECITATION/
        );

        assert.ok(logged.length >= 1, 'Telemetria musi zapisać wywołanie po RECITATION');
        for (const entry of logged) {
            assert.strictEqual(typeof entry.isSuccess, 'boolean');
            assert.strictEqual(entry.isSuccess, false);
        }
    } finally {
        aiWrapper.ai.models.generateContent = origGenerate;
        aiMetricsService.logUsage = origLogUsage;
        if (origKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origKey;
    }
});

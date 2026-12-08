const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const aiWrapper = require('../ai.wrapper');
const visionExtractor = require('../vision-extractor.service');
const { cleanFeaturesForPrompt } = require('../services/deterministic-pipeline.engine');
const { isInternalLabelImageKey } = require('../services/label-truth.helpers');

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

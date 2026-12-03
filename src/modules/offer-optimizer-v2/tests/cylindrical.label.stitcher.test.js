const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const {
    unwrapCylinderImage,
    findOptimalOverlap,
    stitchCylindricalLabelImages
} = require('../services/cylindrical-label-stitcher.service');
const {
    extractInciFromBackPack,
    prepareBackLabelImageSet
} = require('../vision-extractor.service');

/**
 * Generates a wide synthetic cylindrical label RGB buffer (wrapW x labelH)
 * with dense high-contrast pseudo-text bars, headers, and barcode-like stripes
 * across the entire 360-degree surface.
 */
function buildSyntheticWrapTexture(wrapW = 1200, labelH = 760) {
    const buf = Buffer.alloc(wrapW * labelH * 3, 240);

    const fillRect = (x0, y0, w, h, r, g, b) => {
        const x1 = Math.min(wrapW, Math.max(0, Math.round(x0 + w)));
        const y1 = Math.min(labelH, Math.max(0, Math.round(y0 + h)));
        for (let y = Math.max(0, Math.round(y0)); y < y1; y++) {
            for (let x = Math.max(0, Math.round(x0)); x < x1; x++) {
                const idx = (y * wrapW + x) * 3;
                buf[idx] = r;
                buf[idx + 1] = g;
                buf[idx + 2] = b;
            }
        }
    };

    // Dark green lower body band + white upper label band
    fillRect(0, 0, wrapW, 120, 15, 110, 65);
    fillRect(0, 120, wrapW, 290, 246, 247, 245);
    fillRect(0, 410, wrapW, labelH - 410, 18, 42, 30);

    // Asymmetric diagonal ribbon / emblem per angular sector
    for (let x = 0; x < wrapW; x++) {
        const waveY = Math.round(180 + 45 * Math.sin((x / wrapW) * Math.PI * 4));
        fillRect(x, waveY, 1, 22, 185, 32, 38);
    }

    // Pseudo-text blocks across the entire wrap width so ZNCC locks unambiguously at each angle
    let seed = 1337;
    const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };

    for (let row = 0; row < 11; row++) {
        const y = 145 + row * 22;
        let x = 25;
        while (x < wrapW - 35) {
            const wordW = 14 + Math.floor(nextRand() * 32);
            const gap = 8 + Math.floor(nextRand() * 14);
            fillRect(x, y, wordW, 11, 28, 32, 30);
            x += wordW + gap;
        }
    }

    for (let row = 0; row < 13; row++) {
        const y = 435 + row * 22;
        let x = 20;
        while (x < wrapW - 30) {
            const wordW = 12 + Math.floor(nextRand() * 28);
            const gap = 7 + Math.floor(nextRand() * 12);
            fillRect(x, y, wordW, 10, 238, 240, 234);
            x += wordW + gap;
        }
    }

    // Vertical stripe landmarks spaced irregularly
    [160, 390, 580, 790, 995].forEach((vx, idx) => {
        fillRect(vx, 340, 16 + idx * 3, 290, 210 - idx * 25, 190, 70 + idx * 30);
    });

    return buf;
}

/**
 * Projects a flat texture wrapped around a cylinder centered at `centerDeg`
 * using orthographic horizontal projection onto a 640x860 frame with white studio margins.
 */
async function renderProjectedCylinderView(texture, wrapW, labelH, centerDeg, { frameW = 640, frameH = 860, cylW = 280, cylH = 760 } = {}) {
    const out = Buffer.alloc(frameW * frameH * 3, 255);
    const padX = Math.floor((frameW - cylW) * 0.5);
    const padY = Math.floor((frameH - cylH) * 0.5);
    const radiusPx = cylW * 0.5;
    const pxPerDeg = wrapW / 360;

    for (let cy = 0; cy < cylH; cy++) {
        const ty = Math.min(labelH - 1, Math.floor((cy / cylH) * labelH));
        const dstRow = (padY + cy) * frameW;
        for (let cx = 0; cx < cylW; cx++) {
            const normX = (cx - radiusPx) / radiusPx;
            const thetaRad = Math.asin(Math.max(-0.999, Math.min(0.999, normX)));
            const deg = centerDeg + (thetaRad * 180) / Math.PI;
            const wrappedDeg = ((deg % 360) + 360) % 360;
            const tx = Math.min(wrapW - 1, Math.floor(wrappedDeg * pxPerDeg));

            const srcIdx = (ty * wrapW + tx) * 3;
            const dstIdx = (dstRow + padX + cx) * 3;
            out[dstIdx] = texture[srcIdx];
            out[dstIdx + 1] = texture[srcIdx + 1];
            out[dstIdx + 2] = texture[srcIdx + 2];
        }
    }

    return sharp(out, { raw: { width: frameW, height: frameH, channels: 3 } })
        .jpeg({ quality: 92 })
        .toBuffer();
}

test('ADR-0215: Rozwijanie i automatyczne składanie etykiet cylindrycznych (puszki/butelki)', async (t) => {
    const wrapW = 1200;
    const labelH = 760;
    const texture = buildSyntheticWrapTexture(wrapW, labelH);

    const leftViewBuf = await renderProjectedCylinderView(texture, wrapW, labelH, 132);
    const centerViewBuf = await renderProjectedCylinderView(texture, wrapW, labelH, 180);
    const rightViewBuf = await renderProjectedCylinderView(texture, wrapW, labelH, 228);

    await t.test('1. Wykrywa właściwą kolejność 3 ujęć z losowego ułożenia [Środek, Prawy, Lewy] -> [2, 0, 1] i składa panoramę', async () => {
        const singleUnwrapped = await unwrapCylinderImage(centerViewBuf);
        assert.ok(singleUnwrapped && singleUnwrapped.width > 80);

        const stitchRes = await stitchCylindricalLabelImages([
            { buffer: centerViewBuf, mimeType: 'image/jpeg' },
            { buffer: rightViewBuf, mimeType: 'image/jpeg' },
            { buffer: leftViewBuf, mimeType: 'image/jpeg' }
        ]);

        assert.strictEqual(stitchRes.stitched, true, `Oczekiwano stitched=true, otrzymano: ${JSON.stringify(stitchRes)}`);
        assert.deepStrictEqual(stitchRes.order, [2, 0, 1]);
        assert.strictEqual(stitchRes.imagesStitched, 3);
        assert.ok(stitchRes.confidence >= 0.42, `Confidence ZNCC powinno być >= 0.42, jest: ${stitchRes.confidence}`);
        assert.ok(stitchRes.panoramaWidth > singleUnwrapped.width * 1.4, `Panorama (${stitchRes.panoramaWidth}) powinna być istotnie szersza niż pojedynczy kadr (${singleUnwrapped.width})`);

        const fullMeta = await sharp(Buffer.from(stitchRes.panoramaImage.base64, 'base64')).metadata();
        const lowerMeta = await sharp(Buffer.from(stitchRes.panoramaLowerZoom.base64, 'base64')).metadata();
        const upperMeta = await sharp(Buffer.from(stitchRes.panoramaUpperZoom.base64, 'base64')).metadata();
        assert.strictEqual(fullMeta.format, 'jpeg');
        assert.strictEqual(lowerMeta.format, 'jpeg');
        assert.strictEqual(upperMeta.format, 'jpeg');
        assert.ok(lowerMeta.width >= 1800, `Dolne zbliżenie powinno mieć >= 1800px szerokości, ma: ${lowerMeta.width}`);
    });

    await t.test('2. Obsługuje również parę 2 ujęć w odwróconej kolejności [Prawy, Środek] -> [1, 0]', async () => {
        const stitchRes = await stitchCylindricalLabelImages([
            { buffer: rightViewBuf, mimeType: 'image/jpeg' },
            { buffer: centerViewBuf, mimeType: 'image/jpeg' }
        ]);

        assert.strictEqual(stitchRes.stitched, true, `Oczekiwano stitched=true dla 2 ujęć, otrzymano: ${stitchRes.reason}`);
        assert.deepStrictEqual(stitchRes.order, [1, 0]);
        assert.strictEqual(stitchRes.imagesStitched, 2);
    });

    await t.test('3. Bezpieczna odmowa sklejenia dla płaskich ścianek kartonu o różnych proporcjach', async () => {
        const backBox = await sharp({
            create: { width: 680, height: 780, channels: 3, background: { r: 245, g: 245, b: 245 } }
        }).composite([{
            input: await sharp({ create: { width: 580, height: 700, channels: 3, background: { r: 30, g: 60, b: 140 } } }).png().toBuffer(),
            left: 50,
            top: 40
        }]).jpeg().toBuffer();

        const sideBox1 = await sharp({
            create: { width: 430, height: 1020, channels: 3, background: { r: 245, g: 245, b: 245 } }
        }).composite([{
            input: await sharp({ create: { width: 340, height: 940, channels: 3, background: { r: 220, g: 220, b: 220 } } }).png().toBuffer(),
            left: 45,
            top: 40
        }]).jpeg().toBuffer();

        const sideBox2 = await sharp({
            create: { width: 430, height: 1020, channels: 3, background: { r: 245, g: 245, b: 245 } }
        }).composite([{
            input: await sharp({ create: { width: 340, height: 940, channels: 3, background: { r: 20, g: 30, b: 65 } } }).png().toBuffer(),
            left: 45,
            top: 40
        }]).jpeg().toBuffer();

        const res = await stitchCylindricalLabelImages([backBox, sideBox1, sideBox2]);
        assert.strictEqual(res.stitched, false);
        assert.strictEqual(res.reason, 'INCOMPATIBLE_ASPECT_RATIOS');
    });

    await t.test('4. Bezpieczna odmowa sklejenia dla 3 jednolitych kwadratów bez tekstury (LOW_OVERLAP_CONFIDENCE)', async () => {
        const makeSolid = (r, g, b) => sharp({
            create: { width: 300, height: 700, channels: 3, background: { r, g, b } }
        }).jpeg().toBuffer();

        const res = await stitchCylindricalLabelImages([
            await makeSolid(20, 40, 80),
            await makeSolid(80, 40, 20),
            await makeSolid(40, 80, 20)
        ]);
        assert.strictEqual(res.stitched, false);
        assert.strictEqual(res.reason, 'LOW_OVERLAP_CONFIDENCE');
    });

    await t.test('5. prepareBackLabelImageSet nie obcina skrajnych lewych i prawych 4% krawędzi etykiety', async () => {
        const leftStripe = await sharp({ create: { width: 12, height: 600, channels: 3, background: { r: 230, g: 20, b: 20 } } }).png().toBuffer();
        const rightStripe = await sharp({ create: { width: 12, height: 600, channels: 3, background: { r: 20, g: 20, b: 230 } } }).png().toBuffer();
        const centerBody = await sharp({ create: { width: 376, height: 600, channels: 3, background: { r: 245, g: 245, b: 245 } } }).png().toBuffer();

        const labelImg = await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 245, g: 245, b: 245 } } })
            .composite([
                { input: leftStripe, left: 0, top: 0 },
                { input: centerBody, left: 12, top: 0 },
                { input: rightStripe, left: 388, top: 0 }
            ])
            .jpeg({ quality: 96 })
            .toBuffer();

        const prepared = await prepareBackLabelImageSet(labelImg, 'image/jpeg');
        assert.ok(prepared.mainLabelCrop && prepared.mainLabelCrop.base64);

        const cropRaw = await sharp(Buffer.from(prepared.mainLabelCrop.base64, 'base64'))
            .raw()
            .toBuffer({ resolveWithObject: true });
        const midY = Math.floor(cropRaw.info.height / 2);
        const leftPxIdx = (midY * cropRaw.info.width + 4) * 3;
        const rightPxIdx = (midY * cropRaw.info.width + (cropRaw.info.width - 5)) * 3;

        assert.ok(cropRaw.data[leftPxIdx] > 160 && cropRaw.data[leftPxIdx + 1] < 90, 'Skrajny lewy czerwony pasek musi zostać zachowany w mainLabelCrop');
        assert.ok(cropRaw.data[rightPxIdx + 2] > 160 && cropRaw.data[rightPxIdx] < 90, 'Skrajny prawy niebieski pasek musi zostać zachowany w mainLabelCrop');
    });

    await t.test('6. Integracja extractInciFromBackPack przekazuje złożoną panoramę + powiększony pas dolny + 3 oryginalne kadry i metryki UI', async () => {
        const aiWrapper = require('../ai.wrapper.js');
        const orgCall = aiWrapper.callAgentWithTelemetry;

        const uriCenter = `data:image/jpeg;base64,${centerViewBuf.toString('base64')}`;
        const uriRight = `data:image/jpeg;base64,${rightViewBuf.toString('base64')}`;
        const uriLeft = `data:image/jpeg;base64,${leftViewBuf.toString('base64')}`;

        const calls = [];
        aiWrapper.callAgentWithTelemetry = async (payload) => {
            calls.push(payload);
            return {
                result: {
                    has_ingredients_label: true,
                    has_back_label: true,
                    inci: 'Aqua, Stearic Acid, Triethanolamine, Butane, Glycerin, Laureth-23, Propane, Isobutane, Menthol, Eucalyptus Globulus Leaf Oil',
                    warnings: 'UWAGA. Pojemnik pod ciśnieniem: ogrzanie grozi wybuchem.',
                    clp_pictograms: ['GHS02', 'GHS07'],
                    usage_instructions: 'Wstrząsnąć przed użyciem.',
                    dosage_table_legibility: 'NOT_PRESENT',
                    cap_capacity_legible: null,
                    unreadable_fields: [],
                    manufacturer_name: 'Ludovico Martelli S.p.A.',
                    country_of_origin: 'Włochy'
                },
                usage: { totalTokenCount: 280 }
            };
        };

        try {
            const res = await extractInciFromBackPack([uriCenter, uriRight, uriLeft], '8004395001613', () => {}, null, {
                combineAllImages: true,
                productName: 'Proraso Pianka do golenia 50 ml'
            });

            assert.strictEqual(calls.length, 1);
            const sentImages = calls[0].images;
            assert.strictEqual(sentImages.length, 5, 'Flash powinien otrzymać panoramę + zbliżenie dolne + 3 oryginalne kadry');
            assert.ok(sentImages[0].label.includes('ZDJĘCIE PANORAMICZNE'));
            assert.ok(sentImages[1].label.includes('ZBLIŻENIE PANORAMICZNE'));
            assert.ok(/GEOMETRIA CYLINDRYCZNA/.test(calls[0].prompt));

            assert.strictEqual(res.found, true);
            assert.strictEqual(res.capturedImages?.length, 3, 'Liczba oryginalnych ujęć dla audytu powinna pozostać równa 3');
            assert.ok(res.stitchedPanorama?.base64, 'Powinien zostać zwrócony obraz panoramy dla audytu A11/A10');
            assert.strictEqual(res.ocrDiagnostics?.cylindricalStitch?.detected, true);
            assert.deepStrictEqual(res.ocrDiagnostics?.cylindricalStitch?.order, [2, 0, 1]);
            assert.ok(res.ocrDiagnostics?.cylindricalStitch?.confidence >= 0.42);
            assert.strictEqual(res.pimFeatures['Kraj pochodzenia (Etykieta)'], 'Włochy');
        } finally {
            aiWrapper.callAgentWithTelemetry = orgCall;
        }
    });

    await t.test('7. findOptimalOverlap zwraca spójny wynik przy bezpośrednim wywołaniu pary ujęć', async () => {
        const left = await unwrapCylinderImage(leftViewBuf);
        const center = await unwrapCylinderImage(centerViewBuf);
        const res = findOptimalOverlap(left, center);
        assert.ok(res.score >= 0.45);
        assert.ok(res.overlapFull > 40);
    });
});

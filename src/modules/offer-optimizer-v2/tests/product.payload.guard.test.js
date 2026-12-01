const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const prismaSingleton = require('../../../core/prisma');
const { createAuthenticateToken } = require('../../../middlewares/auth.middleware');
const baselinkerExportService = require('../baselinker.export.service');
const {
    LIGHT_PRODUCT_MUTATION_SELECT,
    preserveExistingLabelImagesInFeatures,
    deduplicateOfferDraftForStorage,
    deduplicatePimGalleryAgainstDraft,
    resolveCatalogPreviewImageDataUrl,
    hydrateCatalogThumbnailsForProducts,
    clearCatalogThumbCache
} = require('../../../utils/productPayloadGuard');

test('ADR-0211: 100% bezstratny eksport zdjęć do BaseLinkera po deduplikacji offerDraft', async () => {
    const rawPngBuffer = await sharp({
        create: {
            width: 32,
            height: 32,
            channels: 4,
            background: { r: 240, g: 120, b: 20, alpha: 1 }
        }
    }).png().toBuffer();
    const rawPngBase64 = rawPngBuffer.toString('base64');
    const rawDataUrl1 = `data:image/png;base64,${rawPngBase64}`;
    const rawDataUrl2 = `data:image/png;base64,${rawPngBase64}`;

    const rawDraft = {
        title: 'Soft Koncentrat do Plukania Argan 680 ml',
        htmlContent: {
            sekcja1: '<h2>Soft Argan 680 ml</h2><p>Skoncentrowany płyn do płukania tkanin.</p>',
            sekcja2: '',
            sekcja3: '',
            sekcja4: '',
            sekcja5: '',
            sekcja7: '<p>Dystrybucja włoska.</p>'
        },
        visionTickets: [
            { originalUrl: 'Slot #1', replacedUrl: rawDataUrl1, isCompliant: true, alerts: [] },
            { originalUrl: 'Slot #2', replacedUrl: rawDataUrl2, isCompliant: true, alerts: [] }
        ],
        images: [
            { originalUrl: 'Slot #1', replacedUrl: rawDataUrl1, isCompliant: true, alerts: [] },
            { originalUrl: 'Slot #2', replacedUrl: rawDataUrl2, isCompliant: true, alerts: [] }
        ],
        features: {
            Marka: 'Soft',
            'Pojemność': '0.68',
            'Zdjęcie frontu opakowania': rawDataUrl1,
            'Zdjęcie tyłu opakowania': rawDataUrl2
        }
    };

    const dedupedDraft = deduplicateOfferDraftForStorage(rawDraft);
    assert.equal(dedupedDraft.images, undefined, 'Duplikat offerDraft.images musi zostać usunięty');
    assert.equal(dedupedDraft.visionTickets.length, 2);
    assert.equal(dedupedDraft.visionTickets[0].replacedUrl, rawDataUrl1, 'Oryginał zdjęcia #1 w visionTickets musi być 1:1');
    assert.equal(dedupedDraft.visionTickets[1].replacedUrl, rawDataUrl2, 'Oryginał zdjęcia #2 w visionTickets musi być 1:1');
    assert.equal(dedupedDraft.features['Zdjęcie frontu opakowania'], undefined);
    assert.equal(dedupedDraft.features['Zdjęcie tyłu opakowania'], undefined);
    assert.equal(dedupedDraft.features.Marka, 'Soft');

    const origFetchInventoryParams = baselinkerExportService.fetchInventoryParameters.bind(baselinkerExportService);
    baselinkerExportService.fetchInventoryParameters = async () => [];
    try {
        const { payload } = await baselinkerExportService.buildPayloadWithDiagnostics(
            '307',
            'bl-123',
            dedupedDraft,
            {
                id: 'prod-1',
                ean: '8001480025311',
                sku: 'SOFT-680',
                name: 'Soft Argan 680 ml',
                salePrice: 19.99,
                taxRate: 23,
                brand: { name: 'Soft' },
                features: dedupedDraft.features,
                imageUrl: null,
                images: []
            },
            { workspaceId: 'default' }
        );
        assert.equal(payload.images['0'], `data:${rawPngBase64}`);
        assert.equal(payload.images['1'], `data:${rawPngBase64}`);
    } finally {
        baselinkerExportService.fetchInventoryParameters = origFetchInventoryParams;
    }
});

test('ADR-0211: zachowanie wszystkich 4 slotów zdjęć etykiet w DB przy odchudzonym PATCH/saveDraft', () => {
    const existingFeatures = {
        Marka: 'Soft',
        'Zdjęcie frontu opakowania': 'data:image/jpeg;base64,FRONT_ORIG_123',
        'Zdjęcie tyłu opakowania': 'data:image/jpeg;base64,BACK1_ORIG_456',
        'Zdjęcie tyłu opakowania 2': 'data:image/jpeg;base64,BACK2_ORIG_789',
        'Zdjęcie tyłu opakowania 3': 'data:image/jpeg;base64,BACK3_ORIG_000',
        _backImageUrl: 'data:image/jpeg;base64,LEGACY_BACK_1'
    };

    const preserved = preserveExistingLabelImagesInFeatures(existingFeatures, {
        Marka: 'Soft Italia',
        Pojemność: '0.68',
        'Zdjęcie tyłu opakowania 2': ''
    });

    assert.equal(preserved.Marka, 'Soft Italia');
    assert.equal(preserved.Pojemność, '0.68');
    assert.equal(preserved['Zdjęcie frontu opakowania'], 'data:image/jpeg;base64,FRONT_ORIG_123');
    assert.equal(preserved['Zdjęcie tyłu opakowania'], 'data:image/jpeg;base64,BACK1_ORIG_456');
    assert.equal(preserved['Zdjęcie tyłu opakowania 2'], undefined, 'Jawne wyczyszczenie pustym stringiem usuwa slot');
    assert.equal(preserved['Zdjęcie tyłu opakowania 3'], 'data:image/jpeg;base64,BACK3_ORIG_000');
    assert.equal(preserved._backImageUrl, 'data:image/jpeg;base64,LEGACY_BACK_1');
    assert.equal(LIGHT_PRODUCT_MUTATION_SELECT.offerDraft, undefined, 'Lekki select nie zwraca ciężkiego offerDraft');
});

test('ADR-0211: deduplikacja product.images oraz RAM-cache miniaturek katalogu bez modyfikacji bazy', async () => {
    const largeBuffer = await sharp({
        create: {
            width: 800,
            height: 800,
            channels: 3,
            background: { r: 25, g: 110, b: 220 }
        }
    }).png({ compressionLevel: 0 }).toBuffer();
    const largeDataUrl = `data:image/png;base64,${largeBuffer.toString('base64')}`;
    assert.ok(largeDataUrl.length > 45000, 'Obraz testowy powinien przekraczać próg miniaturki RAM');

    const galleryDedup = deduplicatePimGalleryAgainstDraft(
        [largeDataUrl, 'https://cdn.example.com/extra.jpg', largeDataUrl],
        true
    );
    assert.equal(galleryDedup.imageUrl, largeDataUrl);
    assert.deepEqual(galleryDedup.images, ['https://cdn.example.com/extra.jpg']);

    const thumbFromRaw = await resolveCatalogPreviewImageDataUrl(largeDataUrl);
    assert.ok(typeof thumbFromRaw === 'string' && thumbFromRaw.startsWith('data:image/jpeg;base64,'));
    assert.ok(thumbFromRaw.length < largeDataUrl.length);

    clearCatalogThumbCache();
    let dbSelectCalls = 0;
    const updatedAt = new Date('2026-12-01T10:00:00.000Z');
    const mockPrisma = {
        product: {
            findMany: async ({ where }) => {
                dbSelectCalls += 1;
                return where.id.in.map((id) => ({
                    id,
                    imageUrl: id === 'p-heavy' ? largeDataUrl : 'https://cdn.example.com/light.jpg',
                    updatedAt
                }));
            }
        }
    };

    const listInput = [
        { id: 'p-heavy', name: 'Heavy Product', updatedAt },
        { id: 'p-url', name: 'Light Product', updatedAt }
    ];

    const firstPass = await hydrateCatalogThumbnailsForProducts(mockPrisma, listInput);
    assert.equal(dbSelectCalls, 1);
    assert.ok(firstPass[0].imageUrl.startsWith('data:image/jpeg;base64,'));
    assert.ok(firstPass[0].imageUrl.length < 25000);
    assert.equal(firstPass[1].imageUrl, 'https://cdn.example.com/light.jpg');

    const secondPass = await hydrateCatalogThumbnailsForProducts(mockPrisma, listInput);
    assert.equal(dbSelectCalls, 1, 'Drugie wywołanie dla niezmienionego updatedAt powinno trafić w RAM cache');
    assert.equal(secondPass[0].imageUrl, firstPass[0].imageUrl);
});

test('ADR-0211: globalny singleton prisma.js, brak nowych instancji w runtime oraz mikro-retry auth.middleware', async () => {
    assert.equal(globalThis.__nexusPrismaSingleton, prismaSingleton);

    const srcRoot = path.resolve(__dirname, '../../../');
    const runtimeViolations = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'tests' || entry.name === 'scripts' || entry.name === 'docs') continue;
                walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.js')) {
                if (full.endsWith(path.join('core', 'prisma.js')) || path.basename(full) === 'check_db.js') continue;
                const content = fs.readFileSync(full, 'utf8');
                if (/new\s+PrismaClient\s*\(/.test(content)) {
                    runtimeViolations.push(path.relative(srcRoot, full));
                }
            }
        }
    };
    walk(srcRoot);
    assert.deepEqual(runtimeViolations, [], 'W modułach runtime nie mogą istnieć zduplikowane instancje new PrismaClient()');

    // Mikro-retry przy chwilowym błędzie połączenia w createAuthenticateToken
    const secret = 'test-retry-secret-key-32bytes-long!';
    const validTok = jwt.sign({ id: 'u-retry' }, secret, { expiresIn: '2d' });
    let lookupAttempts = 0;
    const retryPrisma = {
        user: {
            findUnique: async () => {
                lookupAttempts += 1;
                if (lookupAttempts === 1) {
                    throw new Error('P1001 transient connection pool saturation');
                }
                return { id: 'u-retry', role: 'ADMIN' };
            }
        }
    };
    const middleware = createAuthenticateToken({
        prismaClient: retryPrisma,
        getSecret: () => secret
    });
    const req = { headers: { authorization: `Bearer ${validTok}` }, query: {} };
    const headers = {};
    const res = {
        statusCode: 200,
        headersSent: false,
        setHeader: (k, v) => { headers[String(k).toLowerCase()] = v; },
        getHeader: (k) => headers[String(k).toLowerCase()],
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; this.headersSent = true; return this; }
    };
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.equal(lookupAttempts, 2);
    assert.equal(nextCalled, true);
    assert.equal(req.user.id, 'u-retry');
});

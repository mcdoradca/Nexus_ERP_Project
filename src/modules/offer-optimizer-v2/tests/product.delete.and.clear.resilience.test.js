const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const prisma = require('../../../core/prisma');
const EventBus = require('../../../core/EventBus');
const offerOptimizerController = require('../../offer-optimizer/offer-optimizer.controller');
const {
    preserveExistingLabelImagesInFeatures,
    cleanupProductPipelineArtifacts
} = require('../../../utils/productPayloadGuard');

async function loadFormatterModule() {
    const moduleUrl = pathToFileURL(
        path.resolve(__dirname, '../../../../frontend/src/views/OfferOptimizer/utils/allegroParamFormatter.js')
    ).href;
    return import(moduleUrl);
}

function createMemoryStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    return {
        get length() {
            return store.size;
        },
        key(index) {
            return Array.from(store.keys())[index] ?? null;
        },
        getItem(k) {
            return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
            store.set(k, String(v));
        },
        removeItem(k) {
            store.delete(k);
        }
    };
}

test('ADR-0222: preserveExistingLabelImagesInFeatures usuwa jawnie wyczyszczone sloty bez pozostawiania pustych kluczy i chroni nietknięte', () => {
    const existing = {
        Marka: 'Felce Azzurra',
        'Zdjęcie frontu opakowania': 'data:image/jpeg;base64,FRONT',
        'Zdjęcie tyłu opakowania': 'data:image/jpeg;base64,BACK1',
        'Zdjęcie tyłu opakowania 2': 'data:image/jpeg;base64,BACK2',
        _frontImageUrl: 'data:image/jpeg;base64,LEGACY_FRONT'
    };

    const incoming = {
        Marka: 'Felce Azzurra',
        'Zdjęcie frontu opakowania': '',
        '_frontImageUrl': '',
        'Zdjęcie tyłu opakowania 2': null,
        'Zdjęcie tyłu opakowania 4': ''
    };

    const result = preserveExistingLabelImagesInFeatures(existing, incoming);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'Zdjęcie frontu opakowania'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, '_frontImageUrl'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'Zdjęcie tyłu opakowania 2'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'Zdjęcie tyłu opakowania 4'), false);
    assert.equal(result['Zdjęcie tyłu opakowania'], 'data:image/jpeg;base64,BACK1');
});

test('ADR-0222: frontendowy stripHeavyImagesFromFeatures z preserveExplicitClear zachowuje markery czyszczenia i usuwa ciężkie obrazy', async () => {
    const fmt = await loadFormatterModule();
    const cleaned = fmt.stripHeavyImagesFromFeatures({
        Marka: 'Proraso',
        'Zdjęcie frontu opakowania': '',
        'Zdjęcie tyłu opakowania': null,
        'Zdjęcie tyłu opakowania 2': 'data:image/jpeg;base64,HEAVY_PAYLOAD',
        'Zdjęcie tyłu opakowania 3': 'data:image/png;base64,ALSO_HEAVY'
    }, { preserveExplicitClear: true });

    assert.equal(cleaned.Marka, 'Proraso');
    assert.equal(cleaned['Zdjęcie frontu opakowania'], '');
    assert.equal(cleaned['Zdjęcie tyłu opakowania'], '');
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, 'Zdjęcie tyłu opakowania 2'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, 'Zdjęcie tyłu opakowania 3'), false);
});

test('ADR-0222: clearProductLocalDrafts usuwa aps_editing_product i wszystkie szkice usuwanego produktu bez ruszania innych produktów', async () => {
    const fmt = await loadFormatterModule();
    const storage = createMemoryStorage({
        aps_editing_product: 'prod-123',
        nexus_pipeline_draft_prod_old: JSON.stringify({ newProductForm: { id: 'prod-999', ean: '5900000000001' } }),
        'nexus_pipeline_draft_prod-123': JSON.stringify({ newProductForm: { id: 'prod-123', ean: '8001280308420' } }),
        nexus_pipeline_draft_new: JSON.stringify({ newProductForm: { ean: '8001280308420' } }),
        'nexus_pipeline_draft_legacy-copy': JSON.stringify({ newProductForm: { ean: '8001280308420' } })
    });

    fmt.clearProductLocalDrafts(storage, { productId: 'prod-123', ean: '8001280308420' });

    assert.equal(storage.getItem('aps_editing_product'), null);
    assert.equal(storage.getItem('nexus_pipeline_draft_prod-123'), null);
    assert.equal(storage.getItem('nexus_pipeline_draft_new'), null);
    assert.equal(storage.getItem('nexus_pipeline_draft_legacy-copy'), null);
    assert.ok(storage.getItem('nexus_pipeline_draft_prod_old'), 'Szkic innego produktu nie może zostać usunięty');
});

test('ADR-0222: shouldUseLocalDraftOverDb odrzuca przestarzałe szkice i szkice bez savedAt oraz akceptuje nowsze', async () => {
    const fmt = await loadFormatterModule();
    const dbTime = '2026-12-08T16:00:00.000Z';
    const dbMs = new Date(dbTime).getTime();

    assert.equal(fmt.shouldUseLocalDraftOverDb(null, dbTime), false);
    assert.equal(fmt.shouldUseLocalDraftOverDb({ liveTitle: 'Stary szkic bez savedAt' }, dbTime), false);
    assert.equal(fmt.shouldUseLocalDraftOverDb({ savedAt: dbMs - 1000 }, dbTime), false);
    assert.equal(fmt.shouldUseLocalDraftOverDb({ savedAt: dbMs }, dbTime), false);
    assert.equal(fmt.shouldUseLocalDraftOverDb({ savedAt: dbMs + 1000 }, dbTime), true);
});

test('ADR-0222: cleanupProductPipelineArtifacts usuwa logi i wyniki usuwanego produktu w jego workspace bez naruszania innych klientów', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-clean-test-'));
    const logsDir = path.join(tmpRoot, 'logs');
    const outputDir = path.join(tmpRoot, 'output');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });

    const wsA = 'wsAlpha123456789';
    const wsATag = wsA.slice(0, 12);
    const wsBTag = 'wsBeta999999';
    const targetEan = '8001280308420';

    const targetLog = path.join(logsDir, `state_PL-${wsATag}-${targetEan}-run1.json`);
    const otherWsLog = path.join(logsDir, `state_PL-${wsBTag}-${targetEan}-run2.json`);
    const legacyLog = path.join(logsDir, `state_PL-${targetEan}-legacy.json`);
    const targetOut = path.join(outputDir, `offer_${wsATag}_${targetEan}.json`);
    const otherWsOut = path.join(outputDir, `offer_${wsBTag}_${targetEan}.json`);

    for (const f of [targetLog, otherWsLog, legacyLog, targetOut, otherWsOut]) {
        fs.writeFileSync(f, '{}', 'utf8');
    }

    try {
        const res = cleanupProductPipelineArtifacts({
            ean: targetEan,
            workspaceId: wsA,
            isDefaultWorkspace: false,
            logsDir,
            outputDir
        });

        assert.deepEqual(res.removedLogs, [path.basename(targetLog)]);
        assert.deepEqual(res.removedOutputs, [path.basename(targetOut)]);
        assert.equal(fs.existsSync(targetLog), false);
        assert.equal(fs.existsSync(targetOut), false);
        assert.equal(fs.existsSync(otherWsLog), true, 'Log innego workspace musi pozostać nietknięty');
        assert.equal(fs.existsSync(otherWsOut), true, 'Output innego workspace musi pozostać nietknięty');
        assert.equal(fs.existsSync(legacyLog), true, 'Legacy log nie powinien być usuwany z poziomu nie-domyślnego workspace');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('ADR-0222: Controller.saveDraft z allowEmptyHtml/allowEmptyPhotos trwale czyści opisy, zdjęcia, Slot 1 oraz zachowuje kompatybilność wsteczną', async () => {
    const origFindFirst = prisma.product.findFirst;
    const origFindUnique = prisma.product.findUnique;
    const origUpdate = prisma.product.update;
    const origPublish = EventBus.publish;

    const capturedUpdates = [];
    const baseDbProduct = {
        id: 'prod-clear-1',
        workspaceId: 'ws-default',
        ean: '8001280308420',
        features: { Marka: 'Felce Azzurra' },
        offerDraft: {
            title: 'Stary tytuł',
            htmlContent: { sekcja1: '<p>Stary opis</p>', sekcja2: '', sekcja3: '', sekcja4: '', sekcja5: '', sekcja6: '', sekcjaTips: '', sekcja7: '' },
            visionTickets: [
                { originalUrl: 'https://cdn.example.com/old1.jpg', isCompliant: true },
                { originalUrl: 'https://cdn.example.com/old2.jpg', isCompliant: true }
            ]
        }
    };

    prisma.product.findFirst = async () => ({ ...baseDbProduct });
    prisma.product.findUnique = async () => ({ ...baseDbProduct });
    prisma.product.update = async ({ data }) => {
        capturedUpdates.push(data);
        return { id: baseDbProduct.id, workspaceId: baseDbProduct.workspaceId, ean: baseDbProduct.ean, ...data };
    };
    EventBus.publish = () => {};

    const createMockRes = () => {
        const out = { statusCode: 200, body: null };
        return {
            res: {
                status(code) {
                    out.statusCode = code;
                    return this;
                },
                json(payload) {
                    out.body = payload;
                    return this;
                }
            },
            out
        };
    };

    try {
        // 1. Jawne czyszczenie całości opisów i zdjęć
        const r1 = createMockRes();
        await offerOptimizerController.saveDraft({
            workspaceId: 'ws-default',
            body: {
                ean: '8001280308420',
                productId: 'prod-clear-1',
                allowEmptyHtml: true,
                allowEmptyPhotos: true,
                draftData: {
                    htmlContent: { sekcja1: '', sekcja2: '', sekcja3: '', sekcja4: '', sekcja5: '', sekcja6: '', sekcjaTips: '', sekcja7: '' },
                    visionTickets: [{ originalUrl: '', alerts: ['Wymagany nowy packshot wysokiej jakości'], isCompliant: false, replacedUrl: null }]
                }
            }
        }, r1.res);

        assert.equal(r1.out.statusCode, 200);
        assert.equal(capturedUpdates[0].descriptionHtml, null);
        assert.deepEqual(capturedUpdates[0].images, []);
        assert.equal(capturedUpdates[0].imageUrl, null);
        assert.equal(capturedUpdates[0].offerDraft.htmlCleared, true);
        assert.equal(capturedUpdates[0].offerDraft.photosCleared, true);

        // 2. Usunięcie samego Slotu 1 przy pozostawieniu Slotu 2 nie może przesuwać Slotu 2 jako imageUrl
        const r2 = createMockRes();
        await offerOptimizerController.saveDraft({
            workspaceId: 'ws-default',
            body: {
                ean: '8001280308420',
                productId: 'prod-clear-1',
                allowEmptyHtml: true,
                allowEmptyPhotos: true,
                draftData: {
                    htmlContent: { sekcja1: '<p>Nowy opis</p>', sekcja2: '', sekcja3: '', sekcja4: '', sekcja5: '', sekcja6: '', sekcjaTips: '', sekcja7: '' },
                    visionTickets: [
                        { originalUrl: '', alerts: ['Wymagany nowy packshot wysokiej jakości'], isCompliant: false, replacedUrl: null },
                        { originalUrl: 'https://cdn.example.com/slot2.jpg', isCompliant: true }
                    ]
                }
            }
        }, r2.res);

        assert.equal(r2.out.statusCode, 200);
        assert.equal(capturedUpdates[1].imageUrl, null);
        assert.deepEqual(capturedUpdates[1].images, ['https://cdn.example.com/slot2.jpg']);
        assert.equal(capturedUpdates[1].offerDraft.htmlCleared, false);
        assert.equal(capturedUpdates[1].offerDraft.photosCleared, false);

        // 3. Wywołanie bez flag allowEmpty* zachowuje dotychczasową ochronę z bazy
        const r3 = createMockRes();
        await offerOptimizerController.saveDraft({
            workspaceId: 'ws-default',
            body: {
                ean: '8001280308420',
                productId: 'prod-clear-1',
                draftData: {
                    htmlContent: { sekcja1: '', sekcja2: '', sekcja3: '', sekcja4: '', sekcja5: '', sekcja6: '', sekcjaTips: '', sekcja7: '' },
                    visionTickets: []
                }
            }
        }, r3.res);

        assert.equal(r3.out.statusCode, 200);
        assert.equal(capturedUpdates[2].offerDraft.htmlContent.sekcja1, '<p>Stary opis</p>');
        assert.equal(capturedUpdates[2].offerDraft.visionTickets.length, 2);
    } finally {
        prisma.product.findFirst = origFindFirst;
        prisma.product.findUnique = origFindUnique;
        prisma.product.update = origUpdate;
        EventBus.publish = origPublish;
    }
});

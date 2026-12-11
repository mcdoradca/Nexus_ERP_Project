const test = require('node:test');
const assert = require('node:assert/strict');

const BaseLinkerService = require('../../offer-optimizer/baselinker.service');
const offerEvidenceService = require('../../offer-optimizer/offer-evidence.service');

test('ADR-0223: BaseLinkerService.getInventoryProductLogs wysyła poprawne parametry getInventoryProductLogs (singular)', async () => {
    const origRawCall = BaseLinkerService.rawCall;
    let capturedCall = null;
    BaseLinkerService.rawCall = async (method, parameters, context) => {
        capturedCall = { method, parameters, context };
        return {
            status: 'SUCCESS',
            logs: [
                {
                    profile: 'Mariusz Ciechański',
                    date: 1765440000,
                    entries: [{ type: 5, info: 'description', from: 'A', to: 'B' }]
                }
            ]
        };
    };

    try {
        const logs = await BaseLinkerService.getInventoryProductLogs(
            '2685',
            {
                dateFrom: 1765000000,
                dateTo: 1765500000,
                logTypes: [3, 5, 8],
                sort: 'DESC',
                page: 2
            },
            { workspaceId: 'ws-1', accountId: 'acc-1' }
        );

        assert.equal(capturedCall.method, 'getInventoryProductLogs');
        assert.deepEqual(capturedCall.parameters, {
            product_id: 2685,
            sort: 'DESC',
            page: 2,
            date_from: 1765000000,
            date_to: 1765500000,
            log_type: [3, 5, 8]
        });
        assert.deepEqual(capturedCall.context, { workspaceId: 'ws-1', accountId: 'acc-1' });
        assert.equal(logs.length, 1);
    } finally {
        BaseLinkerService.rawCall = origRawCall;
    }
});

test('ADR-0223: normalizeBaselinkerProductLogEntries filtruje po profilu, datach i typach operacji katalogowych', () => {
    const sampleLogs = [
        {
            profile: 'Mariusz Ciechański',
            date: 1765440000, // w zakresie
            entries: [
                { type: 1, info: 'bl_205', from: 10, to: 15 }, // stan -> pominięty
                { type: 5, info: 'description|pl', from: 'stary', to: 'nowy' },
                { type: 8, info: 'gallery', from: '2', to: '6' }
            ]
        },
        {
            profile: 'API',
            date: 1765443600, // w zakresie
            entries: [
                { type: 7, info: 'allegro_123', from: '', to: 'linked' }
            ]
        },
        {
            profile: 'Inny Operator',
            date: 1765447200,
            entries: [
                { type: 5, info: 'title', from: 'a', to: 'b' }
            ]
        },
        {
            profile: 'API',
            date: 1700000000, // poza zakresem dateFromSec
            entries: [
                { type: 3, info: 'created', from: '', to: '1' }
            ]
        }
    ];

    const rows = offerEvidenceService.normalizeBaselinkerProductLogEntries({
        logs: sampleLogs,
        productMeta: { baselinkerId: '2685', ean: '8001280308420', sku: 'FA-001', name: 'Felce Azzurra' },
        logTypes: offerEvidenceService.DEFAULT_PIPELINE_BL_LOG_TYPES,
        dateFromSec: 1765000000,
        dateToSec: 1765500000,
        profileTokens: ['mariusz ciechański', 'api']
    });

    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(r => r.actionCode), ['BL_TYPE_5', 'BL_TYPE_8', 'BL_TYPE_7']);
    assert.equal(rows[0].actor, 'Mariusz Ciechański');
    assert.equal(rows[0].ean, '8001280308420');
    assert.equal(rows[2].actor, 'API');
});

test('ADR-0223: normalizeAllegroEvidenceEntries obsługuje zdarzenia 24h, historyczne publikacje i deduplikację', () => {
    const productMap = new Map([
        ['SKU-99', { ean: '5901234567890', sku: 'SKU-99', baselinkerId: '991', name: 'Produkt Allegro' }]
    ]);

    const rows = offerEvidenceService.normalizeAllegroEvidenceEntries({
        events: [
            { id: 'ev-1', occurredAt: '2026-12-10T10:15:00.000Z', type: 'OFFER_ACTIVATED', offerId: '1500100900', externalId: 'SKU-99' },
            { id: 'ev-2', occurredAt: '2026-12-10T10:15:00.000Z', type: 'OFFER_ACTIVATED', offerId: '1500100900', externalId: 'SKU-99' }, // duplikat
            { id: 'ev-3', occurredAt: '2026-12-10T11:00:00.000Z', type: 'OFFER_CHANGED', offerId: '1500100900', externalId: 'SKU-99' }
        ],
        publicationEntries: [
            { offerId: '1500100900', name: 'Produkt Allegro', externalId: 'SKU-99', status: 'ACTIVE', occurredAt: '2026-12-01T08:00:00.000Z', eventType: 'OFFER_PUBLISHED_OR_RESUMED' }
        ],
        accountLabel: 'Konto Główne',
        dateFromMs: new Date('2026-12-01T00:00:00.000Z').getTime(),
        dateToMs: new Date('2026-12-11T23:59:59.999Z').getTime(),
        productLookupByExternalId: productMap
    });

    assert.equal(rows.length, 3);
    assert.equal(rows[0].actionCode, 'OFFER_ACTIVATED');
    assert.equal(rows[0].ean, '5901234567890');
    assert.equal(rows[1].actionCode, 'OFFER_CHANGED');
    assert.equal(rows[2].actionCode, 'OFFER_PUBLISHED_OR_RESUMED');
});

test('ADR-0223: normalizeNexusAuditEntries mapuje eksporty z EAN Pipeline oraz formatEvidenceRowsToCsv generuje bezpieczny CSV z BOM', () => {
    const usersById = new Map([['u-1', { id: 'u-1', name: 'Mariusz Ciechański' }]]);
    const prodsById = new Map([['8001280308420', { ean: '8001280308420', sku: 'FA-001', baselinkerId: '2685', name: 'Felce Azzurra' }]]);

    const nxRows = offerEvidenceService.normalizeNexusAuditEntries({
        auditRows: [
            {
                id: 'aud-1',
                userId: 'u-1',
                action: 'EXPORT_ALLEGRO_CONTENT',
                entityId: '1500100900',
                createdAt: new Date('2026-12-10T12:00:00.000Z'),
                details: { ean: '8001280308420', uploadedImagesCount: 6, exportedTitle: 'Tytuł testowy; edycja' }
            }
        ],
        usersById,
        productsByIdOrEan: prodsById,
        profileTokens: ['mariusz']
    });

    assert.equal(nxRows.length, 1);
    assert.equal(nxRows[0].offerId, '1500100900');
    assert.equal(nxRows[0].productId, '2685');

    const csv = offerEvidenceService.formatEvidenceRowsToCsv([
        ...nxRows,
        {
            occurredAtMs: 1765440000000,
            occurredAtIso: '2026-12-11T08:00:00.000Z',
            sourceLabel: 'Test',
            actor: 'API',
            actionLabel: '=CMD()',
            ean: '123',
            sku: 'SKU',
            productName: 'Nazwa "z cudzysłowem"',
            details: 'a;b'
        }
    ]);

    assert.ok(csv.startsWith('\uFEFF'), 'CSV musi zaczynać się od UTF-8 BOM dla Excela');
    assert.match(csv, /'=CMD\(\)/, 'Ochrona przed wstrzyknięciem formuł w CSV');
    assert.match(csv, /"Nazwa ""z cudzysłowem"""/);
});

test('ADR-0223: startEvidenceJob i getEvidenceJobStatus egzekwują izolację między klientami (workspaceId)', async () => {
    const fakePrisma = {
        product: { findMany: async () => [] },
        securityAuditLog: { findMany: async () => [] }
    };

    const started = offerEvidenceService.startEvidenceJob({
        prisma: fakePrisma,
        workspaceId: 'ws-alpha',
        userId: 'u-1',
        options: {
            includeBaselinker: false,
            includeAllegro: false,
            includeNexusAudit: true
        }
    });

    await new Promise(r => setTimeout(r, 20));

    const ownState = offerEvidenceService.getEvidenceJobStatus(started.jobId, 'ws-alpha');
    assert.ok(ownState);
    assert.equal(ownState.status, 'COMPLETED');

    assert.equal(offerEvidenceService.getEvidenceJobStatus(started.jobId, 'ws-beta'), null);
    assert.equal(offerEvidenceService.cancelEvidenceJob(started.jobId, 'ws-beta'), null);
});

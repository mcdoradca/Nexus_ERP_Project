const crypto = require('crypto');
const BaseLinkerService = require('./baselinker.service');
const AllegroService = require('./allegro.service');

const BASELINKER_LOG_TYPE_LABELS = Object.freeze({
    1: 'Zmiana stanu magazynowego',
    2: 'Zmiana ceny',
    3: 'Utworzenie produktu',
    4: 'Usunięcie produktu',
    5: 'Modyfikacja opisów / pól tekstowych / parametrów',
    6: 'Modyfikacja lokalizacji',
    7: 'Modyfikacja powiązań ofertowych',
    8: 'Modyfikacja galerii zdjęć',
    9: 'Modyfikacja wariantów',
    10: 'Modyfikacja zestawów (bundle)'
});

const DEFAULT_PIPELINE_BL_LOG_TYPES = Object.freeze([3, 4, 5, 7, 8, 9, 10]);

const ALLEGRO_EVENT_TYPE_LABELS = Object.freeze({
    OFFER_ACTIVATED: 'Wystawienie / wznowienie oferty (Allegro)',
    OFFER_ENDED: 'Zakończenie oferty (Allegro)',
    OFFER_CHANGED: 'Zmiana opisu / zdjęć / parametrów (Allegro)',
    OFFER_PRICE_CHANGED: 'Zmiana ceny oferty (Allegro)',
    OFFER_STOCK_CHANGED: 'Zmiana stanu oferty (Allegro)',
    OFFER_ARCHIVED: 'Archiwizacja oferty (Allegro)',
    OFFER_PUBLISHED_OR_RESUMED: 'Wystawienie / wznowienie oferty (data publikacji Allegro)',
    OFFER_ENDED_PUBLICATION: 'Zakończenie emisji oferty (data publikacji Allegro)'
});

const NEXUS_AUDIT_ACTION_LABELS = Object.freeze({
    EXPORT_BASELINKER: 'Wysyłka zmian do BaseLinkera (EAN Pipeline)',
    EXPORT_ALLEGRO_PARAMS: 'Wysyłka parametrów / tytułu do Allegro (EAN Pipeline)',
    EXPORT_ALLEGRO_CONTENT: 'Wysyłka opisu i zdjęć do Allegro (EAN Pipeline)',
    EXPORT_VONHALSKY: 'Wysyłka oferty do InPost / Von Halsky'
});

const DEFAULT_MAX_PRODUCTS_LIMIT = 300;
const EVIDENCE_JOB_TTL_MS = 30 * 60 * 1000;
const evidenceJobs = new Map();

const evidenceCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of evidenceJobs.entries()) {
        if (now - job.createdAt > EVIDENCE_JOB_TTL_MS) {
            evidenceJobs.delete(id);
        }
    }
}, 5 * 60 * 1000);
if (typeof evidenceCleanupTimer.unref === 'function') evidenceCleanupTimer.unref();

/**
 * Normalizuje filtr dat od/do na znaczniki czasu ms i sekundy Unix.
 * @param {string|number|null} dateFrom
 * @param {string|number|null} dateTo
 * @returns {{ dateFromMs: number, dateToMs: number, dateFromSec: number, dateToSec: number, dateFromIso: string, dateToIso: string }}
 */
function parseEvidenceDateBounds(dateFrom = null, dateTo = null) {
    const now = new Date();
    const defaultToMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();
    const defaultFromMs = defaultToMs - (30 * 24 * 60 * 60 * 1000) + 1;

    const parseBound = (raw, isEnd) => {
        if (raw === null || raw === undefined || String(raw).trim() === '') return null;
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            return raw < 1e12 ? raw * 1000 : raw;
        }
        const s = String(raw).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
            const suffix = isEnd ? 'T23:59:59.999' : 'T00:00:00.000';
            const parsed = new Date(`${s}${suffix}`).getTime();
            return Number.isFinite(parsed) ? parsed : null;
        }
        const parsed = new Date(s).getTime();
        return Number.isFinite(parsed) ? parsed : null;
    };

    const resolvedFrom = parseBound(dateFrom, false) ?? defaultFromMs;
    const resolvedTo = parseBound(dateTo, true) ?? defaultToMs;
    const dateFromMs = Math.min(resolvedFrom, resolvedTo);
    const dateToMs = Math.max(resolvedFrom, resolvedTo);

    return {
        dateFromMs,
        dateToMs,
        dateFromSec: Math.floor(dateFromMs / 1000),
        dateToSec: Math.ceil(dateToMs / 1000),
        dateFromIso: new Date(dateFromMs).toISOString(),
        dateToIso: new Date(dateToMs).toISOString()
    };
}

function parseProfileTokens(profileFilter = '') {
    if (Array.isArray(profileFilter)) {
        return profileFilter.map(v => String(v || '').trim().toLowerCase()).filter(Boolean);
    }
    return String(profileFilter || '')
        .split(/[,;]/)
        .map(v => v.trim().toLowerCase())
        .filter(Boolean);
}

function matchesProfileFilter(actorName = '', profileTokens = []) {
    if (!Array.isArray(profileTokens) || profileTokens.length === 0) {
        return true;
    }
    const cleanActor = String(actorName || '').trim().toLowerCase();
    if (!cleanActor) return false;
    return profileTokens.some(tok => cleanActor.includes(tok));
}

function summarizeTransitionValue(val) {
    if (val === undefined || val === null || val === '') return '';
    const str = String(val).replace(/\s+/g, ' ').trim();
    return str.length > 60 ? `${str.slice(0, 57)}...` : str;
}

/**
 * Spłaszcza i filtruje odpowiedź `getInventoryProductLogs` BaseLinkera do jednolitych rekordów śladu dowodowego.
 */
function normalizeBaselinkerProductLogEntries({
    logs = [],
    productMeta = {},
    logTypes = null,
    dateFromSec = null,
    dateToSec = null,
    profileTokens = []
} = {}) {
    if (!Array.isArray(logs) || logs.length === 0) return [];
    const allowedTypeSet = (Array.isArray(logTypes) && logTypes.length > 0)
        ? new Set(logTypes.map(t => Number(t)).filter(n => Number.isFinite(n)))
        : null;

    const blProductId = productMeta?.baselinkerId || productMeta?.productId || null;
    const ean = productMeta?.ean ? String(productMeta.ean).trim() : '';
    const sku = productMeta?.sku ? String(productMeta.sku).trim() : '';
    const productName = productMeta?.name ? String(productMeta.name).trim() : '';
    const out = [];

    for (let li = 0; li < logs.length; li++) {
        const logGroup = logs[li];
        if (!logGroup) continue;
        const tsSec = Number(logGroup.date);
        if (!Number.isFinite(tsSec) || tsSec <= 0) continue;
        if (Number.isFinite(dateFromSec) && tsSec < dateFromSec) continue;
        if (Number.isFinite(dateToSec) && tsSec > dateToSec) continue;

        const actor = logGroup.profile ? String(logGroup.profile).trim() : 'Nieznany profil BaseLinker';
        if (!matchesProfileFilter(actor, profileTokens)) continue;

        const entries = Array.isArray(logGroup.entries) ? logGroup.entries : [];
        const occurredAtMs = tsSec * 1000;
        const occurredAtIso = new Date(occurredAtMs).toISOString();

        for (let ei = 0; ei < entries.length; ei++) {
            const entry = entries[ei];
            if (!entry) continue;
            const typeNum = Number(entry.type);
            if (allowedTypeSet && !allowedTypeSet.has(typeNum)) continue;

            const actionLabel = BASELINKER_LOG_TYPE_LABELS[typeNum] || `Zmiana katalogowa (typ ${entry.type})`;
            const fromTxt = summarizeTransitionValue(entry.from);
            const toTxt = summarizeTransitionValue(entry.to);
            const infoTxt = entry.info !== undefined && entry.info !== null && String(entry.info).trim() !== ''
                ? `kontekst: ${String(entry.info).trim()}`
                : '';
            const deltaTxt = (fromTxt || toTxt) ? `${fromTxt || '∅'} -> ${toTxt || '∅'}` : '';
            const details = [infoTxt, deltaTxt].filter(Boolean).join(' | ');

            out.push({
                id: `bl_${blProductId || 'x'}_${tsSec}_${typeNum}_${li}_${ei}`,
                occurredAtIso,
                occurredAtMs,
                source: 'BASELINKER_API',
                sourceLabel: 'BaseLinker (Katalog)',
                actor,
                actionCode: `BL_TYPE_${typeNum}`,
                actionLabel,
                productId: blProductId ? String(blProductId) : null,
                offerId: null,
                ean,
                sku,
                productName,
                details
            });
        }
    }

    return out;
}

/**
 * Normalizuje zdarzenia Allegro (`/sale/offer-events` oraz daty `publication.startedAt`/`endedAt`)
 * z deduplikacją identycznych wpisów i powiązaniem po `externalId` (SKU / BaseLinker ID).
 */
function normalizeAllegroEvidenceEntries({
    events = [],
    publicationEntries = [],
    accountLabel = 'Allegro',
    dateFromMs = null,
    dateToMs = null,
    productLookupByExternalId = new Map()
} = {}) {
    const out = [];
    const seenKeys = new Set();

    const resolveMeta = (externalId, fallbackName = '') => {
        const cleanExt = externalId ? String(externalId).trim() : '';
        const matched = cleanExt ? productLookupByExternalId.get(cleanExt) : null;
        return {
            ean: matched?.ean || '',
            sku: matched?.sku || cleanExt,
            productId: matched?.baselinkerId ? String(matched.baselinkerId) : null,
            productName: matched?.name || fallbackName || ''
        };
    };

    const pushRow = (row, dedupKey) => {
        if (seenKeys.has(dedupKey)) return;
        seenKeys.add(dedupKey);
        out.push(row);
    };

    for (const ev of (Array.isArray(events) ? events : [])) {
        if (!ev || !ev.occurredAt) continue;
        const ms = new Date(ev.occurredAt).getTime();
        if (!Number.isFinite(ms)) continue;
        if (Number.isFinite(dateFromMs) && ms < dateFromMs) continue;
        if (Number.isFinite(dateToMs) && ms > dateToMs) continue;

        const meta = resolveMeta(ev.externalId);
        const typeCode = String(ev.type || 'OFFER_CHANGED');
        const dedupKey = `${ev.offerId}:${Math.floor(ms / 1000)}:${typeCode}`;
        pushRow({
            id: `al_ev_${ev.id || dedupKey}`,
            occurredAtIso: new Date(ms).toISOString(),
            occurredAtMs: ms,
            source: 'ALLEGRO_OFFER_EVENTS',
            sourceLabel: `Allegro API 24h (${accountLabel})`,
            actor: accountLabel,
            actionCode: typeCode,
            actionLabel: ALLEGRO_EVENT_TYPE_LABELS[typeCode] || `Zdarzenie Allegro (${typeCode})`,
            productId: meta.productId,
            offerId: ev.offerId ? String(ev.offerId) : null,
            ean: meta.ean,
            sku: meta.sku,
            productName: meta.productName,
            details: ev.offerId ? `Oferta Allegro #${ev.offerId}` : ''
        }, dedupKey);
    }

    for (const pub of (Array.isArray(publicationEntries) ? publicationEntries : [])) {
        if (!pub || !pub.occurredAt) continue;
        const ms = new Date(pub.occurredAt).getTime();
        if (!Number.isFinite(ms)) continue;
        if (Number.isFinite(dateFromMs) && ms < dateFromMs) continue;
        if (Number.isFinite(dateToMs) && ms > dateToMs) continue;

        const meta = resolveMeta(pub.externalId, pub.name);
        const typeCode = String(pub.eventType || 'OFFER_PUBLISHED_OR_RESUMED');
        const dedupKey = `${pub.offerId}:${Math.floor(ms / 1000)}:${typeCode}`;
        pushRow({
            id: `al_pub_${pub.offerId}_${Math.floor(ms / 1000)}_${typeCode}`,
            occurredAtIso: new Date(ms).toISOString(),
            occurredAtMs: ms,
            source: 'ALLEGRO_PUBLICATION',
            sourceLabel: `Allegro Publikacje (${accountLabel})`,
            actor: accountLabel,
            actionCode: typeCode,
            actionLabel: ALLEGRO_EVENT_TYPE_LABELS[typeCode] || 'Publikacja oferty Allegro',
            productId: meta.productId,
            offerId: pub.offerId ? String(pub.offerId) : null,
            ean: meta.ean,
            sku: meta.sku,
            productName: meta.productName,
            details: `Oferta #${pub.offerId} | status bieżący: ${pub.status || 'UNKNOWN'}`
        }, dedupKey);
    }

    return out;
}

/**
 * Konwertuje rekordy z lokalnej tabeli `SecurityAuditLog` (eksporty z EAN Pipeline) do wspólnego formatu raportu.
 */
function normalizeNexusAuditEntries({
    auditRows = [],
    usersById = new Map(),
    productsByIdOrEan = new Map(),
    profileTokens = []
} = {}) {
    const out = [];
    for (const row of (Array.isArray(auditRows) ? auditRows : [])) {
        if (!row) continue;
        const ms = row.createdAt ? new Date(row.createdAt).getTime() : NaN;
        if (!Number.isFinite(ms)) continue;

        const userObj = row.userId ? usersById.get(String(row.userId)) : null;
        const actor = userObj?.name ? `${userObj.name} (Nexus API)` : 'Nexus API';
        if (!matchesProfileFilter(actor, profileTokens)) continue;

        const detailsObj = (row.details && typeof row.details === 'object') ? row.details : {};
        const cleanEan = detailsObj.ean ? String(detailsObj.ean).trim() : '';
        const cleanEntity = row.entityId ? String(row.entityId).trim() : '';
        const prodMeta = (cleanEan && productsByIdOrEan.get(cleanEan))
            || (cleanEntity && productsByIdOrEan.get(cleanEntity))
            || null;

        const isAllegroOffer = String(row.action || '').startsWith('EXPORT_ALLEGRO');
        const infoParts = [];
        if (detailsObj.categoryId) infoParts.push(`kategoria: ${detailsObj.categoryId}`);
        if (detailsObj.inventoryId) infoParts.push(`katalog BL: ${detailsObj.inventoryId}`);
        if (detailsObj.uploadedImagesCount !== undefined) infoParts.push(`zdjęć: ${detailsObj.uploadedImagesCount}`);
        if (detailsObj.exportedTitle) infoParts.push(`tytuł: ${summarizeTransitionValue(detailsObj.exportedTitle)}`);

        out.push({
            id: `nx_${row.id}`,
            occurredAtIso: new Date(ms).toISOString(),
            occurredAtMs: ms,
            source: 'NEXUS_AUDIT',
            sourceLabel: 'Nexus ERP (EAN Pipeline)',
            actor,
            actionCode: String(row.action || 'EXPORT'),
            actionLabel: NEXUS_AUDIT_ACTION_LABELS[row.action] || String(row.action || 'Operacja Nexus'),
            productId: !isAllegroOffer ? (prodMeta?.baselinkerId || cleanEntity || null) : (prodMeta?.baselinkerId || null),
            offerId: isAllegroOffer ? cleanEntity : null,
            ean: cleanEan || prodMeta?.ean || '',
            sku: prodMeta?.sku || '',
            productName: prodMeta?.name || '',
            details: infoParts.join(' | ')
        });
    }
    return out;
}

function escapeCsvCell(raw) {
    let str = raw === undefined || raw === null ? '' : String(raw);
    if (/^[=+\-@]/.test(str)) {
        str = `'${str}`;
    }
    if (/[;"\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function formatEvidenceRowsToCsv(rows = []) {
    const header = [
        'Data i godzina (PL)',
        'Data ISO (UTC)',
        'Źródło',
        'Wykonawca / Profil',
        'Operacja',
        'EAN',
        'SKU',
        'BaseLinker ID',
        'Oferta Allegro ID',
        'Nazwa produktu',
        'Szczegóły'
    ];
    const lines = [header.map(escapeCsvCell).join(';')];

    for (const r of (Array.isArray(rows) ? rows : [])) {
        const localPlDate = r.occurredAtMs
            ? new Date(r.occurredAtMs).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' })
            : '';
        lines.push([
            localPlDate,
            r.occurredAtIso || '',
            r.sourceLabel || r.source || '',
            r.actor || '',
            r.actionLabel || r.actionCode || '',
            r.ean || '',
            r.sku || '',
            r.productId || '',
            r.offerId || '',
            r.productName || '',
            r.details || ''
        ].map(escapeCsvCell).join(';'));
    }

    return `\uFEFF${lines.join('\r\n')}`;
}

function buildEvidenceSummary(rows = []) {
    const bySource = {};
    const byDay = {};
    const byActor = {};
    const uniqueRefs = new Set();

    for (const r of rows) {
        const srcKey = r.sourceLabel || r.source || 'Inne';
        bySource[srcKey] = (bySource[srcKey] || 0) + 1;

        const actorKey = r.actor || 'Nieznany';
        byActor[actorKey] = (byActor[actorKey] || 0) + 1;

        if (r.occurredAtMs) {
            const dayPl = new Date(r.occurredAtMs).toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' });
            byDay[dayPl] = (byDay[dayPl] || 0) + 1;
        }

        const ref = r.offerId ? `offer:${r.offerId}` : (r.productId ? `bl:${r.productId}` : (r.ean ? `ean:${r.ean}` : ''));
        if (ref) uniqueRefs.add(ref);
    }

    return {
        totalEvents: rows.length,
        activeDaysCount: Object.keys(byDay).length,
        uniqueItemsCount: uniqueRefs.size,
        bySource,
        byActor,
        byDay
    };
}

async function resolveMetadata({ prisma, workspaceId } = {}) {
    const cleanWsId = workspaceId ? String(workspaceId).trim() : null;
    const workspaceService = require('../../services/workspace.service');

    const [blAccounts, allegroAccounts, pimBaselinkerCount] = await Promise.all([
        cleanWsId ? workspaceService.listIntegrationAccounts(prisma, cleanWsId, 'BASELINKER').catch(() => []) : Promise.resolve([]),
        AllegroService.listConnectedAllegroAccounts(prisma, cleanWsId).catch(() => []),
        prisma?.product && cleanWsId
            ? prisma.product.count({ where: { workspaceId: cleanWsId, baselinkerId: { not: null } } }).catch(() => 0)
            : Promise.resolve(0)
    ]);

    let inventories = [];
    let inventoriesError = null;
    try {
        const invRes = await BaseLinkerService.getAllInventoriesData({ workspaceId: cleanWsId });
        if (Array.isArray(invRes?.inventories)) {
            inventories = invRes.inventories.map(inv => ({
                inventoryId: String(inv.inventory_id),
                name: inv.name || `Katalog #${inv.inventory_id}`,
                isDefault: Boolean(inv.is_default)
            }));
        }
    } catch (err) {
        inventoriesError = err.message;
    }

    return {
        baselinkerAccounts: blAccounts,
        baselinkerInventories: inventories,
        inventoriesError,
        allegroAccounts: allegroAccounts.map(a => ({
            id: a.id || a.accountId,
            accountId: a.accountId,
            label: a.label,
            isDefault: Boolean(a.isDefault)
        })),
        pimProductsWithBaselinkerId: pimBaselinkerCount,
        defaultBaselinkerLogTypes: DEFAULT_PIPELINE_BL_LOG_TYPES,
        baselinkerLogTypeLabels: BASELINKER_LOG_TYPE_LABELS
    };
}

function startEvidenceJob({ prisma, workspaceId, userId = null, options = {} } = {}) {
    if (!workspaceId) {
        throw new Error('Brak aktywnego klienta (workspaceId).');
    }

    const jobId = `ev_${crypto.randomUUID()}`;
    const bounds = parseEvidenceDateBounds(options.dateFrom, options.dateTo);
    const profileTokens = parseProfileTokens(options.profileFilter);
    const includeBaselinker = options.includeBaselinker !== false;
    const includeAllegro = options.includeAllegro !== false;
    const includeNexusAudit = options.includeNexusAudit !== false;
    const productScope = options.productScope === 'inventory' ? 'inventory' : 'pim';
    const filterEanOrSku = options.filterEanOrSku ? String(options.filterEanOrSku).trim().toLowerCase() : '';
    const requestedMaxProducts = parseInt(options.maxProducts, 10);
    const maxProducts = (Number.isFinite(requestedMaxProducts) && requestedMaxProducts > 0)
        ? Math.min(requestedMaxProducts, 2000)
        : DEFAULT_MAX_PRODUCTS_LIMIT;

    const rawBlLogTypes = Array.isArray(options.blLogTypes) && options.blLogTypes.length > 0
        ? options.blLogTypes.map(t => parseInt(t, 10)).filter(n => Number.isFinite(n) && n >= 1 && n <= 10)
        : [...DEFAULT_PIPELINE_BL_LOG_TYPES];

    const job = {
        jobId,
        workspaceId: String(workspaceId),
        requestedByUserId: userId ? String(userId) : null,
        status: 'PROCESSING',
        cancelled: false,
        createdAt: Date.now(),
        options: {
            ...bounds,
            profileFilter: options.profileFilter || '',
            includeBaselinker,
            includeAllegro,
            includeNexusAudit,
            productScope,
            filterEanOrSku,
            maxProducts,
            blLogTypes: rawBlLogTypes
        },
        progress: {
            phase: 'INIT',
            phaseLabel: 'Inicjalizacja zlecenia...',
            processedProducts: 0,
            totalProducts: 0,
            eventsFound: 0
        },
        warnings: [],
        rows: [],
        summary: null,
        error: null
    };

    evidenceJobs.set(jobId, job);

    (async () => {
        try {
            const pimProducts = prisma?.product
                ? await prisma.product.findMany({
                    where: { workspaceId: job.workspaceId },
                    select: { id: true, ean: true, sku: true, name: true, baselinkerId: true }
                })
                : [];

            const productsByIdOrEan = new Map();
            const productLookupByExternalId = new Map();
            for (const p of pimProducts) {
                if (p.id) productsByIdOrEan.set(String(p.id), p);
                if (p.ean) productsByIdOrEan.set(String(p.ean).trim(), p);
                if (p.baselinkerId) productsByIdOrEan.set(String(p.baselinkerId).trim(), p);
                if (p.sku) productLookupByExternalId.set(String(p.sku).trim(), p);
                if (p.baselinkerId) productLookupByExternalId.set(String(p.baselinkerId).trim(), p);
            }

            // Faza 1: Lokalny ślad audytowy Nexusa (SecurityAuditLog)
            if (includeNexusAudit && !job.cancelled && prisma?.securityAuditLog) {
                job.progress.phase = 'NEXUS_AUDIT';
                job.progress.phaseLabel = 'Odczyt lokalnego dziennika eksportów Nexus ERP...';

                const auditRows = await prisma.securityAuditLog.findMany({
                    where: {
                        workspaceId: job.workspaceId,
                        action: { in: Object.keys(NEXUS_AUDIT_ACTION_LABELS) },
                        createdAt: {
                            gte: new Date(bounds.dateFromMs),
                            lte: new Date(bounds.dateToMs)
                        }
                    },
                    orderBy: { createdAt: 'desc' },
                    take: 5000
                });

                const userIds = [...new Set(auditRows.map(r => r.userId).filter(Boolean))];
                const usersById = new Map();
                if (userIds.length > 0 && prisma?.user) {
                    const users = await prisma.user.findMany({
                        where: { id: { in: userIds } },
                        select: { id: true, name: true, email: true }
                    });
                    for (const u of users) usersById.set(String(u.id), u);
                }

                const nexusRows = normalizeNexusAuditEntries({
                    auditRows,
                    usersById,
                    productsByIdOrEan,
                    profileTokens
                });
                job.rows.push(...nexusRows);
                job.progress.eventsFound = job.rows.length;
            }

            // Faza 2: Allegro REST API (/sale/offers daty publikacji + /sale/offer-events 24h)
            if (includeAllegro && !job.cancelled) {
                job.progress.phase = 'ALLEGRO';
                job.progress.phaseLabel = 'Pobieranie dat wystawień i zmian ofert z Allegro API...';

                let targetAllegroAccounts = [];
                try {
                    const allAccs = await AllegroService.listConnectedAllegroAccounts(prisma, job.workspaceId);
                    if (options.allegroAccountId && String(options.allegroAccountId).toUpperCase() !== 'ALL') {
                        targetAllegroAccounts = allAccs.filter(a =>
                            String(a.id) === String(options.allegroAccountId) ||
                            String(a.accountId) === String(options.allegroAccountId)
                        );
                    } else {
                        targetAllegroAccounts = allAccs;
                    }
                } catch (err) {
                    job.warnings.push(`Allegro: nie udało się wczytać listy kont (${err.message}).`);
                }

                if (targetAllegroAccounts.length === 0 && (!options.allegroAccountId || String(options.allegroAccountId).toUpperCase() === 'ALL')) {
                    job.warnings.push('Allegro: brak podłączonych kont sprzedawcy w tym obszarze roboczym.');
                }

                for (const acc of targetAllegroAccounts) {
                    if (job.cancelled) break;
                    const accId = acc.integrationAccountId || acc.accountId;
                    try {
                        const [pubRes, evRes] = await Promise.all([
                            AllegroService.fetchOffersPublicationHistory({
                                accountId: accId,
                                workspaceId: job.workspaceId,
                                dateFromMs: bounds.dateFromMs,
                                dateToMs: bounds.dateToMs
                            }),
                            AllegroService.fetchOfferEvents({
                                accountId: accId,
                                workspaceId: job.workspaceId,
                                types: ['OFFER_ACTIVATED', 'OFFER_ENDED', 'OFFER_CHANGED', 'OFFER_ARCHIVED']
                            }).catch(evErr => {
                                job.warnings.push(`Allegro (${acc.label}): ostrzeżenie /sale/offer-events — ${evErr.message}`);
                                return { events: [] };
                            })
                        ]);

                        const allegroRows = normalizeAllegroEvidenceEntries({
                            events: evRes.events || [],
                            publicationEntries: pubRes.entries || [],
                            accountLabel: acc.label || pubRes.accountLabel || 'Allegro',
                            dateFromMs: bounds.dateFromMs,
                            dateToMs: bounds.dateToMs,
                            productLookupByExternalId
                        });
                        job.rows.push(...allegroRows);
                        job.progress.eventsFound = job.rows.length;
                    } catch (accErr) {
                        job.warnings.push(`Allegro (${acc.label || accId}): ${accErr.message}`);
                    }
                }
                job.warnings.push('Uwaga API Allegro: endpoint /sale/offer-events przechowuje historię edycji z ostatnich 24h; starsze daty wystawień/wznowień pochodzą z publication.startedAt i dziennika Nexusa.');
            }

            // Faza 3: BaseLinker getInventoryProductLogs
            if (includeBaselinker && !job.cancelled) {
                job.progress.phase = 'BASELINKER_LIST';
                job.progress.phaseLabel = 'Przygotowywanie listy produktów BaseLinker do audytu logów...';

                const blContext = {
                    workspaceId: job.workspaceId,
                    ...(options.baselinkerAccountId ? { accountId: String(options.baselinkerAccountId).trim() } : {})
                };

                let targetProducts = [];
                if (productScope === 'inventory') {
                    let targetInvId = options.baselinkerInventoryId ? String(options.baselinkerInventoryId).trim() : null;
                    if (!targetInvId) {
                        targetInvId = String(await BaseLinkerService.getInventories(blContext));
                    }
                    const collected = [];
                    for (let page = 1; page <= 10; page++) {
                        if (job.cancelled) break;
                        const { productsList } = await BaseLinkerService.getInventoryProductsList(targetInvId, { page }, blContext);
                        if (!productsList || productsList.length === 0) break;
                        collected.push(...productsList);
                        if (productsList.length < 1000) break;
                    }
                    targetProducts = collected.map(p => ({
                        baselinkerId: p.productId,
                        ean: p.ean,
                        sku: p.sku,
                        name: p.name
                    }));
                } else {
                    targetProducts = pimProducts
                        .filter(p => p.baselinkerId && /^\d+$/.test(String(p.baselinkerId).trim()))
                        .map(p => ({
                            baselinkerId: String(p.baselinkerId).trim(),
                            ean: p.ean || '',
                            sku: p.sku || '',
                            name: p.name || ''
                        }));
                }

                if (filterEanOrSku) {
                    targetProducts = targetProducts.filter(p =>
                        String(p.ean || '').toLowerCase().includes(filterEanOrSku) ||
                        String(p.sku || '').toLowerCase().includes(filterEanOrSku) ||
                        String(p.baselinkerId || '').toLowerCase() === filterEanOrSku
                    );
                }

                if (targetProducts.length > maxProducts) {
                    job.warnings.push(`Ograniczono listę produktów BaseLinker do pierwszych ${maxProducts} z ${targetProducts.length} (możesz zawęzić po EAN/SKU lub podnieść limit).`);
                    targetProducts = targetProducts.slice(0, maxProducts);
                }

                if (targetProducts.length > 45) {
                    const estMin = Math.ceil(targetProducts.length / 25);
                    job.warnings.push(`BaseLinker API limituje zapytania (50 req / 120s) — odczyt ${targetProducts.length} produktów potrwa ok. ${estMin} min. Możesz kliknąć „Przerwij” w dowolnym momencie, zachowując zebrane wyniki.`);
                }

                job.progress.phase = 'BASELINKER_LOGS';
                job.progress.totalProducts = targetProducts.length;
                job.progress.processedProducts = 0;

                for (let idx = 0; idx < targetProducts.length; idx++) {
                    if (job.cancelled) break;
                    const prod = targetProducts[idx];
                    job.progress.phaseLabel = `BaseLinker getInventoryProductLogs: ${idx + 1}/${targetProducts.length} (${prod.sku || prod.ean || prod.baselinkerId})`;

                    try {
                        const collectedLogs = [];
                        for (let logPage = 1; logPage <= 10; logPage++) {
                            if (job.cancelled) break;
                            const batchLogs = await BaseLinkerService.getInventoryProductLogs(
                                prod.baselinkerId,
                                {
                                    dateFrom: bounds.dateFromSec,
                                    dateTo: bounds.dateToSec,
                                    logTypes: rawBlLogTypes,
                                    sort: 'DESC',
                                    page: logPage
                                },
                                blContext
                            );
                            if (!Array.isArray(batchLogs) || batchLogs.length === 0) break;
                            collectedLogs.push(...batchLogs);
                            if (batchLogs.length < 100) break;
                        }

                        const normalized = normalizeBaselinkerProductLogEntries({
                            logs: collectedLogs,
                            productMeta: prod,
                            logTypes: rawBlLogTypes,
                            dateFromSec: bounds.dateFromSec,
                            dateToSec: bounds.dateToSec,
                            profileTokens
                        });
                        if (normalized.length > 0) {
                            job.rows.push(...normalized);
                        }
                    } catch (prodErr) {
                        job.warnings.push(`BaseLinker produkt #${prod.baselinkerId} (${prod.sku || prod.ean || 'brak SKU'}): ${prodErr.message}`);
                    }

                    job.progress.processedProducts = idx + 1;
                    job.progress.eventsFound = job.rows.length;
                }
            }

            if (filterEanOrSku) {
                job.rows = job.rows.filter(r =>
                    String(r.ean || '').toLowerCase().includes(filterEanOrSku) ||
                    String(r.sku || '').toLowerCase().includes(filterEanOrSku) ||
                    String(r.productId || '').toLowerCase() === filterEanOrSku ||
                    String(r.offerId || '').toLowerCase() === filterEanOrSku
                );
            }

            job.rows.sort((a, b) => (b.occurredAtMs || 0) - (a.occurredAtMs || 0));
            job.summary = buildEvidenceSummary(job.rows);
            job.progress.phase = 'DONE';
            job.progress.eventsFound = job.rows.length;
            job.progress.phaseLabel = job.cancelled
                ? `Przerwano przez użytkownika (zebrano ${job.rows.length} wpisów).`
                : `Zakończono pomyślnie (${job.rows.length} wpisów).`;
            job.status = job.cancelled ? 'CANCELLED' : 'COMPLETED';
        } catch (err) {
            job.status = 'ERROR';
            job.error = err.message || 'Nieznany błąd pobierania śladu dowodowego.';
            job.progress.phase = 'ERROR';
            job.progress.phaseLabel = job.error;
        }
    })();

    return {
        jobId,
        status: job.status,
        options: job.options
    };
}

function getEvidenceJobStatus(jobId, workspaceId) {
    const job = evidenceJobs.get(String(jobId || '').trim());
    if (!job) return null;
    if (workspaceId && job.workspaceId !== String(workspaceId).trim()) {
        return null;
    }
    return {
        jobId: job.jobId,
        status: job.status,
        cancelled: job.cancelled,
        progress: job.progress,
        warnings: job.warnings,
        summary: job.summary || buildEvidenceSummary(job.rows),
        rows: job.rows,
        error: job.error,
        options: job.options
    };
}

function cancelEvidenceJob(jobId, workspaceId) {
    const job = evidenceJobs.get(String(jobId || '').trim());
    if (!job) return null;
    if (workspaceId && job.workspaceId !== String(workspaceId).trim()) {
        return null;
    }
    job.cancelled = true;
    if (job.status === 'PROCESSING') {
        job.progress.phaseLabel = 'Zatrzymywanie zlecenia...';
    }
    return { jobId: job.jobId, cancelled: true, status: job.status };
}

module.exports = {
    BASELINKER_LOG_TYPE_LABELS,
    DEFAULT_PIPELINE_BL_LOG_TYPES,
    ALLEGRO_EVENT_TYPE_LABELS,
    NEXUS_AUDIT_ACTION_LABELS,
    parseEvidenceDateBounds,
    parseProfileTokens,
    matchesProfileFilter,
    normalizeBaselinkerProductLogEntries,
    normalizeAllegroEvidenceEntries,
    normalizeNexusAuditEntries,
    formatEvidenceRowsToCsv,
    buildEvidenceSummary,
    resolveMetadata,
    startEvidenceJob,
    getEvidenceJobStatus,
    cancelEvidenceJob
};

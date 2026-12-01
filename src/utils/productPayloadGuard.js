const {
    isInternalLabelImageKey,
    sanitizeClientCurrentFeatures
} = require('../modules/offer-optimizer-v2/services/label-truth.helpers');

const LIGHT_PRODUCT_MUTATION_SELECT = Object.freeze({
    id: true,
    workspaceId: true,
    ean: true,
    sku: true,
    name: true,
    brandId: true,
    stock: true,
    salePrice: true,
    basePrice: true,
    inboundTransportCost: true,
    packagingCost: true,
    bdoEprCost: true,
    outboundTransportCost: true,
    status: true,
    subiektId: true,
    baselinkerId: true,
    baselinkerInventoryId: true,
    allegroCategoryId: true,
    lastContentSource: true,
    updatedAt: true
});

const MAX_INLINE_CATALOG_IMAGE_CHARS = 45000;
const CATALOG_THUMB_CACHE_MAX_ENTRIES = 300;
const CATALOG_THUMB_BATCH_SIZE = 5;
const catalogThumbCache = new Map();

function parseFeaturesObjectSafe(rawFeatures) {
    if (!rawFeatures) return {};
    if (typeof rawFeatures === 'string') {
        try {
            const parsed = JSON.parse(rawFeatures);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch {
            return {};
        }
    }
    if (typeof rawFeatures === 'object' && !Array.isArray(rawFeatures)) {
        return rawFeatures;
    }
    return {};
}

function preserveExistingLabelImagesInFeatures(existingFeatures = null, incomingFeatures = null) {
    const existingObj = parseFeaturesObjectSafe(existingFeatures);
    const incomingObj = parseFeaturesObjectSafe(incomingFeatures);
    const next = { ...incomingObj };

    for (const [key, val] of Object.entries(existingObj)) {
        if (!isInternalLabelImageKey(key)) continue;
        if (typeof val !== 'string' || !val.trim()) continue;

        if (!Object.prototype.hasOwnProperty.call(incomingObj, key)) {
            next[key] = val;
        } else if (incomingObj[key] === null || incomingObj[key] === '') {
            delete next[key];
        }
    }

    return next;
}

function deduplicateOfferDraftForStorage(draftObj = {}) {
    if (!draftObj || typeof draftObj !== 'object' || Array.isArray(draftObj)) {
        return {};
    }
    const out = { ...draftObj };

    if (Array.isArray(out.visionTickets) && out.visionTickets.length > 0) {
        delete out.images;
    }

    if (out.features && typeof out.features === 'object' && !Array.isArray(out.features)) {
        out.features = sanitizeClientCurrentFeatures(out.features);
    }

    return out;
}

function deduplicatePimGalleryAgainstDraft(imageUrls = [], hasDraftVisionTickets = false) {
    const cleanList = Array.isArray(imageUrls)
        ? imageUrls.map((u) => (typeof u === 'string' ? u.trim() : '')).filter(Boolean)
        : [];
    const primaryImageUrl = cleanList[0] || null;

    const images = hasDraftVisionTickets
        ? cleanList.filter((u) => !u.startsWith('data:image'))
        : cleanList;

    return {
        imageUrl: primaryImageUrl,
        images
    };
}

function setCatalogThumbCacheEntry(productId, entry) {
    if (catalogThumbCache.has(productId)) {
        catalogThumbCache.delete(productId);
    }
    catalogThumbCache.set(productId, entry);
    if (catalogThumbCache.size > CATALOG_THUMB_CACHE_MAX_ENTRIES) {
        const oldestKey = catalogThumbCache.keys().next().value;
        if (oldestKey !== undefined) {
            catalogThumbCache.delete(oldestKey);
        }
    }
}

async function resolveCatalogPreviewImageDataUrl(rawImageUrl, sharpLib = null) {
    if (!rawImageUrl || typeof rawImageUrl !== 'string') return null;
    const trimmed = rawImageUrl.trim();
    if (!trimmed) return null;

    if (!trimmed.startsWith('data:image/') || trimmed.length <= MAX_INLINE_CATALOG_IMAGE_CHARS) {
        return trimmed;
    }

    const commaIdx = trimmed.indexOf(',');
    if (commaIdx === -1) return null;
    const base64Body = trimmed.slice(commaIdx + 1).trim();
    if (!base64Body) return null;

    try {
        const sharpFn = sharpLib || require('sharp');
        const inputBuffer = Buffer.from(base64Body, 'base64');
        const thumbBuffer = await sharpFn(inputBuffer)
            .resize(160, 160, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 80 })
            .toBuffer();
        return `data:image/jpeg;base64,${thumbBuffer.toString('base64')}`;
    } catch {
        return null;
    }
}

async function hydrateCatalogThumbnailsForProducts(prisma, products = [], sharpLib = null) {
    if (!Array.isArray(products) || products.length === 0) {
        return Array.isArray(products) ? products : [];
    }

    const previewById = new Map();
    const missingIds = [];

    for (const prod of products) {
        if (!prod || !prod.id) continue;
        const updatedAtMs = prod.updatedAt ? new Date(prod.updatedAt).getTime() : 0;
        const cached = catalogThumbCache.get(prod.id);
        if (cached && cached.updatedAtMs === updatedAtMs) {
            setCatalogThumbCacheEntry(prod.id, cached);
            previewById.set(prod.id, cached.previewUrl);
        } else {
            missingIds.push(prod.id);
        }
    }

    if (missingIds.length > 0 && prisma?.product && typeof prisma.product.findMany === 'function') {
        for (let i = 0; i < missingIds.length; i += CATALOG_THUMB_BATCH_SIZE) {
            const chunkIds = missingIds.slice(i, i + CATALOG_THUMB_BATCH_SIZE);
            try {
                const rows = await prisma.product.findMany({
                    where: { id: { in: chunkIds } },
                    select: { id: true, imageUrl: true, updatedAt: true }
                });
                for (const row of rows) {
                    const previewUrl = await resolveCatalogPreviewImageDataUrl(row.imageUrl, sharpLib);
                    const updatedAtMs = row.updatedAt ? new Date(row.updatedAt).getTime() : 0;
                    setCatalogThumbCacheEntry(row.id, { updatedAtMs, previewUrl });
                    previewById.set(row.id, previewUrl);
                }
            } catch (thumbErr) {
                console.warn('[ProductPayloadGuard] Ostrzeżenie ładowania miniaturek katalogu:', thumbErr.message);
            }
        }
    }

    return products.map((prod) => ({
        ...prod,
        imageUrl: previewById.has(prod.id) ? previewById.get(prod.id) : (prod.imageUrl ?? null)
    }));
}

function clearCatalogThumbCache() {
    catalogThumbCache.clear();
}

module.exports = {
    LIGHT_PRODUCT_MUTATION_SELECT,
    preserveExistingLabelImagesInFeatures,
    deduplicateOfferDraftForStorage,
    deduplicatePimGalleryAgainstDraft,
    resolveCatalogPreviewImageDataUrl,
    hydrateCatalogThumbnailsForProducts,
    clearCatalogThumbCache
};

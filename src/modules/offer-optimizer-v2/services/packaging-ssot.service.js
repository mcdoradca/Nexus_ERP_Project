/**
 * ADR-0217: Unified Packaging SSOT Passport & Full Label Override
 *
 * Single Source of Truth for packaging facts extracted symmetrically from
 * Front, Back, Side, or Panoramic bottle images. Ensures label-verified facts
 * propagate consistently across PIM features, Allegro catalog parameters,
 * Orchestrator V2 / Section 5 descriptions, GPSR metadata, and Frontend UI sync.
 */

const PACKAGING_BACK_SYNC_KEYS = Object.freeze([
    'Postać (Etykieta)',
    'Forma aplikacji (Etykieta)',
    'Przeznaczenie (Etykieta)',
    'Typ skóry / włosów (Etykieta)',
    'Kluczowe składniki (Etykieta)',
    'Wskazania / Działanie (Etykieta)',
    'Liczba prań (Etykieta)',
    'Wydajność (Etykieta)',
    'Wydajność / Liczba sztuk (Etykieta)',
    'Liczba sztuk (Etykieta)',
    'Liczba sztuk w opakowaniu (Etykieta)',
    'Typ dozownika (Etykieta)',
    'Dozownik (Etykieta)',
    'Sposób spłukiwania (Etykieta)',
    'Bez spłukiwania (Etykieta)',
    'Twardość włosia (Etykieta)',
    'Pojemność / Waga (Etykieta)',
    'Pojemność nakrętki (Etykieta)',
    'Waga netto (Etykieta)',
    'Wielkość / Format (Etykieta)',
    'Marka (Etykieta)',
    'Nazwa produktu (Kontretykieta)',
    'Linia produktowa (Etykieta)',
    'Wariant (Etykieta)',
    'Zapach (Etykieta)',
    'Deklaracje Free-From (Etykieta)',
    'Wegański (Etykieta)',
    'pH (Etykieta)',
    'PAO (Etykieta)',
    'UFI (Etykieta)',
    'Kod EAN (Etykieta)',
    'Kod producenta (Etykieta)',
    'Nuty zapachowe (Etykieta)',
    'Opakowanie (Etykieta)',
    'Materiał opakowania (Etykieta)',
    'Kraj pochodzenia',
    'Kraj pochodzenia (Etykieta)',
    'Producent',
    'Adres producenta / Kontakt (Etykieta)',
    'Certyfikaty (Etykieta)',
    'Wyróżniki / Certyfikaty (Etykieta)',
    'Nagłówki ostrzeżeń (Etykieta)',
    'Ostrzeżenie OCR (Etykieta)',
    'Piktogramy CLP',
    'Piktogramy CLP (Etykieta)',
    'Hasło ostrzegawcze CLP',
    'Zwroty H (CLP)',
    'Zwroty EUH (CLP)',
    'Zwroty P (CLP)',
    'Klasa / Kategoria zagrożenia CLP',
    'Składniki niebezpieczne (CLP)',
    'Detergent 648/2004 (Skład procentowy)',
    'Oświadczenie o bezpieczeństwie (Etykieta)',
    'Skład/INCI (Front)',
    'Ostrzeżenia (Front)',
    'Sposób użycia (Front)'
]);

const OCR_DIAGNOSTIC_KEYS = Object.freeze([
    'OCR Back-Label Status',
    'OCR Diagnostyka',
    'OCR Diagnostyka Etykiety'
]);

const HIGH_VOLUME_MINI_CATEGORIES_RE = /(piank|żel|zel|krem)\w*\s+do\s+golenia|golenie|szampon|żel\w*\s+pod\s+prysznic|kąpiel|lakier\w*\s+do\s+włosów|dezodorant|antyperspirant|płyn\w*\s+do\s+(prania|płukania|mycia\s+naczyń|kąpieli)/i;
const SMALL_VESSEL_EXCLUDED_RE = /(krem\w*\s+(do\s+(twarzy|rąk|stóp|oczu|ciała)|przeciwzmarszcz|nawilżaj)|serum|olejek|perfum|woda\s+(toaletowa|perfumowana|po\s+goleniu)|aftershave|balsam\s+po\s+goleniu|pomadk|szmink|tusz|podkład|korektor|pasta\s+do\s+zębów)/i;

function cleanValue(val) {
    if (val === null || val === undefined) return '';
    if (Array.isArray(val)) {
        return val.map(v => String(v || '').trim()).filter(Boolean).join(', ');
    }
    const str = String(val).trim();
    if (!str) return '';
    if (/^(missing|null|undefined|brak\s+danych|nie\s+podano|n\/a|none)$/i.test(str)) return '';
    return str;
}

function pickFirst(features, keys = []) {
    if (!features || typeof features !== 'object') return { value: '', sourceKey: '' };
    for (const k of keys) {
        if (!k) continue;
        const val = cleanValue(features[k]);
        if (val) {
            return { value: val, sourceKey: k };
        }
    }
    return { value: '', sourceKey: '' };
}

function defaultIsValidInci(val) {
    const s = cleanValue(val);
    if (!s || s.length < 4) return false;
    return /aqua|water|sodium|parfum|glycerin|alcohol|acid|butane|propane|isobutane|stearic|laureth|cocamidopropyl|extract|oil|citric|benzoate|sorbate|limonene|linalool|%|skład|inci/i.test(s);
}

/**
 * Parses a capacity/weight string like "50 ml", "0.4 l", "150 g" into base ml or g.
 */
function parseVolumeToBaseMlOrG(raw) {
    const s = cleanValue(raw).replace(',', '.');
    if (!s) return null;
    const m = s.match(/(\d+(?:\.\d+)?)\s*(ml|l|g|kg)\b/i);
    if (!m) {
        const bare = s.match(/^(\d+(?:\.\d+)?)$/);
        if (!bare) return null;
        const num = parseFloat(bare[1]);
        return Number.isFinite(num) && num > 0 ? { value: num, unit: '' } : null;
    }
    const num = parseFloat(m[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = m[2].toLowerCase();
    if (unit === 'l' || unit === 'kg') {
        return { value: num * 1000, unit };
    }
    return { value: num, unit };
}

/**
 * Infers Allegro `Wielkość` ('Miniaturka' vs 'Produkt pełnowymiarowy') conservatively:
 * 1) Explicit label declarations always win ("travel size", "mini", "full size", etc.)
 * 2) High-volume categories (shaving foams, shampoos, shower gels, deodorants, detergents)
 *    with capacity <= 75 ml map to 'Miniaturka'; >= 150 ml map to 'Produkt pełnowymiarowy'.
 *    Small-vessel categories (face creams, serums, perfumes, aftershaves) NEVER auto-map to Miniaturka.
 */
function inferTravelMiniSize(capacityRaw, categoryName = '', explicitFormat = '') {
    try {
        const exp = cleanValue(explicitFormat);
        if (exp) {
            if (/miniatur|travel\s*size|podr[oó]żn|pocket|sample|pr[oó]bk|saszetk|sachet|\bmini\b/i.test(exp)) {
                return 'Miniaturka';
            }
            if (/pełnowymiar|pelnowymiar|full\s*size|standardow|family|mega|ekonomicz|jumbo|duż[eya]\s+opak/i.test(exp)) {
                return 'Produkt pełnowymiarowy';
            }
        }

        const parsed = parseVolumeToBaseMlOrG(capacityRaw);
        if (!parsed) return '';

        const cat = String(categoryName || '');
        if (!cat) return '';
        if (SMALL_VESSEL_EXCLUDED_RE.test(cat)) return '';
        if (!HIGH_VOLUME_MINI_CATEGORIES_RE.test(cat)) return '';

        if (parsed.value > 0 && parsed.value <= 75) {
            return 'Miniaturka';
        }
        if (parsed.value >= 150) {
            return 'Produkt pełnowymiarowy';
        }
        return '';
    } catch (_e) {
        return '';
    }
}

/**
 * Synchronizes all extracted back-label fields (plus front fallbacks for INCI/warnings/usage)
 * into `updatedFeatures`, eliminating duplicated hardcoded key lists across controllers and orchestrators.
 */
function syncBackScanFeaturesIntoTarget({
    updatedFeatures,
    backFeatures = {},
    extractionBackRes = null,
    frontFeatures = null,
    removedKeysSet = null,
    keepLegacyInciAliases = false,
    isValidInci = null
} = {}) {
    const appliedKeys = [];
    const removedKeys = [];
    let copiedCapacity = '';

    try {
        if (!updatedFeatures || typeof updatedFeatures !== 'object') {
            return { appliedKeys, removedKeys, copiedCapacity };
        }

        const inciValidator = typeof isValidInci === 'function' ? isValidInci : defaultIsValidInci;
        const hasBackPayload = Boolean(
            extractionBackRes?.found ||
            extractionBackRes?.inci ||
            (backFeatures && Object.keys(backFeatures).length > 0)
        );

        if (hasBackPayload) {
            for (const diagKey of OCR_DIAGNOSTIC_KEYS) {
                if (Object.prototype.hasOwnProperty.call(updatedFeatures, diagKey)) {
                    delete updatedFeatures[diagKey];
                    removedKeys.push(diagKey);
                    if (removedKeysSet && typeof removedKeysSet.add === 'function') {
                        removedKeysSet.add(diagKey);
                    }
                }
            }
        }

        const backInci = cleanValue(extractionBackRes?.inci || backFeatures?.['Skład/INCI']);
        if (backInci && inciValidator(backInci)) {
            updatedFeatures['Skład/INCI'] = backInci;
            appliedKeys.push('Skład/INCI');
            if (!keepLegacyInciAliases) {
                for (const alias of ['INCI', 'Skład']) {
                    if (Object.prototype.hasOwnProperty.call(updatedFeatures, alias)) {
                        delete updatedFeatures[alias];
                        removedKeys.push(alias);
                    }
                    if (removedKeysSet && typeof removedKeysSet.add === 'function') {
                        removedKeysSet.add(alias);
                    }
                }
            }
        } else if (!cleanValue(updatedFeatures['Skład/INCI'])) {
            const frontInci = cleanValue(frontFeatures?.['Skład/INCI (Front)'] || updatedFeatures['Skład/INCI (Front)']);
            if (frontInci && inciValidator(frontInci)) {
                updatedFeatures['Skład/INCI'] = frontInci;
                appliedKeys.push('Skład/INCI');
            }
        }

        const backWarnings = cleanValue(extractionBackRes?.warnings || backFeatures?.['Ostrzeżenia'] || backFeatures?.['Ostrzeżenia (Etykieta)']);
        if (backWarnings) {
            updatedFeatures['Ostrzeżenia'] = backWarnings;
            updatedFeatures['Ostrzeżenia (Etykieta)'] = backWarnings;
            appliedKeys.push('Ostrzeżenia', 'Ostrzeżenia (Etykieta)');
        } else if (!cleanValue(updatedFeatures['Ostrzeżenia'])) {
            const frontWarnings = cleanValue(frontFeatures?.['Ostrzeżenia (Front)'] || updatedFeatures['Ostrzeżenia (Front)']);
            if (frontWarnings) {
                updatedFeatures['Ostrzeżenia'] = frontWarnings;
                updatedFeatures['Ostrzeżenia (Etykieta)'] = frontWarnings;
                appliedKeys.push('Ostrzeżenia', 'Ostrzeżenia (Etykieta)');
            }
        }

        const backUsage = cleanValue(extractionBackRes?.usageInstructions || backFeatures?.['Sposób użycia'] || backFeatures?.['Sposób użycia (Etykieta)']);
        if (backUsage) {
            updatedFeatures['Sposób użycia'] = backUsage;
            updatedFeatures['Sposób użycia (Etykieta)'] = backUsage;
            appliedKeys.push('Sposób użycia', 'Sposób użycia (Etykieta)');
        } else if (!cleanValue(updatedFeatures['Sposób użycia'])) {
            const frontUsage = cleanValue(frontFeatures?.['Sposób użycia (Front)'] || updatedFeatures['Sposób użycia (Front)']);
            if (frontUsage) {
                updatedFeatures['Sposób użycia'] = frontUsage;
                updatedFeatures['Sposób użycia (Etykieta)'] = frontUsage;
                appliedKeys.push('Sposób użycia', 'Sposób użycia (Etykieta)');
            }
        }

        if (backFeatures && typeof backFeatures === 'object') {
            for (const key of PACKAGING_BACK_SYNC_KEYS) {
                const val = cleanValue(backFeatures[key]);
                if (!val) continue;
                updatedFeatures[key] = val;
                appliedKeys.push(key);
            }

            const backCap = cleanValue(backFeatures['Pojemność / Waga (Etykieta)']);
            if (backCap) {
                copiedCapacity = backCap;
                if (!cleanValue(updatedFeatures['Pojemność / Waga'])) {
                    updatedFeatures['Pojemność / Waga'] = backCap;
                    appliedKeys.push('Pojemność / Waga');
                }
            }
        }
    } catch (err) {
        console.warn('[PackagingSSOT] syncBackScanFeaturesIntoTarget warning:', err?.message || err);
    }

    return {
        appliedKeys: Array.from(new Set(appliedKeys)),
        removedKeys: Array.from(new Set(removedKeys)),
        copiedCapacity
    };
}

/**
 * Resolves the unified SSOT Packaging Passport from all label-extracted keys
 * (Front + Back + Sides + Panorama), falling back to extracted/catalog context
 * ONLY when verified label evidence is absent.
 */
function resolveUnifiedPackagingPassport(features = {}, context = {}) {
    try {
        const f = features && typeof features === 'object' ? features : {};
        const ext = context.extracted && typeof context.extracted === 'object' ? context.extracted : {};
        const categoryName = String(context.categoryName || f['Kategoria Allegro'] || '');

        const brandLabel = pickFirst(f, ['Marka (Front)', 'Marka (Etykieta)']);
        const brandFallback = cleanValue(f['Marka'] || f['Brand'] || ext.brand);

        const lineLabel = pickFirst(f, ['Linia produktowa (Front)', 'Linia produktowa (Etykieta)']);
        const lineFallback = cleanValue(f['Linia'] || ext.line);

        const variantLabel = pickFirst(f, ['Wariant (Front)', 'Wariant (Etykieta Front)', 'Wariant (Etykieta)']);
        const variantFallback = cleanValue(ext.variant);

        const capLabel = pickFirst(f, [
            'Pojemność / Waga',
            'Pojemność / Waga (Etykieta)'
        ]);
        const capFallback = cleanValue(ext.capacity || f['Pojemność']);

        const weightLabel = pickFirst(f, [
            'Waga netto (Etykieta)',
            'Waga netto (Front)'
        ]);

        const formatLabel = pickFirst(f, [
            'Wielkość / Format (Front)',
            'Wielkość / Format (Etykieta)'
        ]);
        const inferredSizeFormat = inferTravelMiniSize(
            capLabel.value || capFallback,
            categoryName,
            formatLabel.value
        );

        const formLabel = pickFirst(f, [
            'Postać (Etykieta)',
            'Postać (Front)'
        ]);
        const dispenserLabel = pickFirst(f, [
            'Typ dozownika (Etykieta)',
            'Dozownik (Etykieta)',
            'Typ dozownika (Front)',
            'Dozownik (Front)',
            'Dozownik',
            'Forma aplikacji (Etykieta)'
        ]);
        const packagingLabel = pickFirst(f, [
            'Opakowanie (Etykieta)',
            'Opakowanie (Front)'
        ]);
        const packagingMaterialLabel = pickFirst(f, [
            'Materiał opakowania (Etykieta)',
            'Materiał opakowania (Front)'
        ]);
        const countryLabel = pickFirst(f, [
            'Kraj pochodzenia (Etykieta)',
            'Kraj pochodzenia (Front)',
            'Kraj pochodzenia'
        ]);
        const scentLabel = pickFirst(f, [
            'Zapach (Etykieta)',
            'Zapach (Front)',
            'Nuty zapachowe (Etykieta)'
        ]);
        const usageAreaLabel = pickFirst(f, [
            'Przeznaczenie (Etykieta)',
            'Przeznaczenie (Front)'
        ]);
        const skinHairLabel = pickFirst(f, [
            'Typ skóry / włosów (Etykieta)',
            'Typ skóry / włosów (Front)'
        ]);
        const effectsLabel = pickFirst(f, [
            'Wskazania / Działanie (Etykieta)',
            'Wskazania / Działanie (Front)'
        ]);
        const heroLabel = pickFirst(f, [
            'Kluczowe składniki (Etykieta)',
            'Kluczowe składniki (Front)',
            'Składniki wiodące (Front)'
        ]);
        const freeFromLabel = pickFirst(f, [
            'Deklaracje Free-From (Etykieta)',
            'Deklaracje Free-From (Front)'
        ]);
        const veganLabel = pickFirst(f, [
            'Wegański (Etykieta)',
            'Wegański (Front)'
        ]);
        const leaveInLabel = pickFirst(f, [
            'Sposób spłukiwania (Etykieta)',
            'Bez spłukiwania (Etykieta)',
            'Bez spłukiwania (Etykieta Front)',
            'Sposób spłukiwania (Front)'
        ]);
        const yieldLabel = pickFirst(f, [
            'Wydajność (Etykieta)',
            'Wydajność / Liczba sztuk (Etykieta)',
            'Wydajność'
        ]);
        const washesLabel = pickFirst(f, [
            'Liczba prań (Etykieta)',
            'Liczba prań'
        ]);
        const piecesLabel = pickFirst(f, [
            'Liczba sztuk (Etykieta)',
            'Liczba sztuk w opakowaniu (Etykieta)',
            'Liczba sztuk (Front)',
            'Liczba sztuk w opakowaniu (Front)',
            'Liczba sztuk'
        ]);
        const bristleLabel = pickFirst(f, [
            'Twardość włosia (Etykieta)',
            'Twardość włosia (Front)',
            'Twardość włosia'
        ]);
        const phLabel = pickFirst(f, ['pH (Etykieta)', 'pH (Front)']);
        const paoLabel = pickFirst(f, ['PAO (Etykieta)', 'PAO (Front)']);
        const ufiLabel = pickFirst(f, ['UFI (Etykieta)', 'UFI (Front)']);
        const eanLabel = pickFirst(f, ['Kod EAN (Etykieta)', 'Kod EAN (Front)']);
        const mfgRefLabel = pickFirst(f, ['Kod producenta (Etykieta)', 'Kod producenta (Front)']);
        const olfactoryLabel = pickFirst(f, ['Nuty zapachowe (Etykieta)', 'Nuty zapachowe (Front)']);
        const mfgNameLabel = pickFirst(f, ['Producent', 'Producent (Front)']);
        const mfgAddrLabel = pickFirst(f, ['Adres producenta / Kontakt (Etykieta)', 'Adres producenta / Kontakt (Front)']);
        const inciLabel = pickFirst(f, ['Skład/INCI', 'Skład/INCI (Front)']);
        const warningsLabel = pickFirst(f, ['Ostrzeżenia (Etykieta)', 'Ostrzeżenia', 'Ostrzeżenia (Front)']);
        const usageInstrLabel = pickFirst(f, ['Sposób użycia (Etykieta)', 'Sposób użycia', 'Sposób użycia (Front)']);

        const evidenceSources = [];
        for (const candidate of [
            brandLabel, lineLabel, variantLabel, capLabel, weightLabel, formatLabel,
            formLabel, dispenserLabel, packagingLabel, packagingMaterialLabel, countryLabel, scentLabel, olfactoryLabel,
            usageAreaLabel, skinHairLabel, effectsLabel, heroLabel, freeFromLabel,
            veganLabel, yieldLabel, washesLabel, piecesLabel, eanLabel, mfgRefLabel, inciLabel, warningsLabel
        ]) {
            if (candidate.sourceKey) evidenceSources.push(candidate.sourceKey);
        }

        return {
            brand: brandLabel.value || brandFallback,
            brandFromLabel: Boolean(brandLabel.value),
            line: lineLabel.value || lineFallback,
            lineFromLabel: Boolean(lineLabel.value),
            variant: variantLabel.value || variantFallback,
            variantFromLabel: Boolean(variantLabel.value),
            capacityRaw: capLabel.value || capFallback,
            capacityFromLabel: Boolean(capLabel.value),
            weightNetRaw: weightLabel.value || cleanValue(f['Waga']),
            weightNetFromLabel: Boolean(weightLabel.value),
            sizeFormat: formatLabel.value || inferredSizeFormat,
            sizeFormatFromLabel: Boolean(formatLabel.value || inferredSizeFormat),
            formRaw: formLabel.value,
            formFromLabel: Boolean(formLabel.value),
            dispenser: dispenserLabel.value,
            packagingRaw: packagingLabel.value,
            packagingMaterial: packagingMaterialLabel.value,
            packagingFromLabel: Boolean(packagingLabel.value || packagingMaterialLabel.value || dispenserLabel.value),
            country: countryLabel.value,
            countryFromLabel: Boolean(countryLabel.value),
            scentRaw: scentLabel.value,
            scentFromLabel: Boolean(scentLabel.value),
            usageArea: usageAreaLabel.value,
            skinHairType: skinHairLabel.value,
            effects: effectsLabel.value,
            heroIngredients: heroLabel.value,
            freeFromClaims: freeFromLabel.value,
            isVegan: /^(tak|yes|true|1|vegan|wegański)$/i.test(veganLabel.value) || /vegan|wegań/i.test(freeFromLabel.value),
            isLeaveIn: leaveInLabel.value,
            yieldRaw: yieldLabel.value,
            washesCount: washesLabel.value,
            pieceCount: piecesLabel.value,
            bristleHardness: bristleLabel.value,
            ph: phLabel.value,
            pao: paoLabel.value,
            ufi: ufiLabel.value,
            ean: eanLabel.value,
            manufacturerRefCode: mfgRefLabel.value,
            olfactoryNotes: olfactoryLabel.value,
            manufacturerName: mfgNameLabel.value,
            manufacturerAddress: mfgAddrLabel.value,
            inci: inciLabel.value,
            warnings: warningsLabel.value,
            usageInstructions: usageInstrLabel.value,
            clp: {
                signalWord: cleanValue(f['Hasło ostrzegawcze CLP']),
                pictograms: cleanValue(f['Piktogramy CLP']),
                hPhrases: cleanValue(f['Zwroty H (CLP)']),
                euhPhrases: cleanValue(f['Zwroty EUH (CLP)']),
                pPhrases: cleanValue(f['Zwroty P (CLP)']),
                hazardClasses: cleanValue(f['Klasa / Kategoria zagrożenia CLP']),
                dangerousIngredients: cleanValue(f['Składniki niebezpieczne (CLP)']),
                detergentComposition: cleanValue(f['Detergent 648/2004 (Skład procentowy)']),
                safetyStatement: cleanValue(f['Oświadczenie o bezpieczeństwie (Etykieta)'])
            },
            evidenceSources: Array.from(new Set(evidenceSources))
        };
    } catch (err) {
        console.warn('[PackagingSSOT] resolveUnifiedPackagingPassport warning:', err?.message || err);
        return {
            brand: '',
            brandFromLabel: false,
            line: '',
            lineFromLabel: false,
            variant: '',
            variantFromLabel: false,
            capacityRaw: '',
            capacityFromLabel: false,
            weightNetRaw: '',
            weightNetFromLabel: false,
            sizeFormat: '',
            sizeFormatFromLabel: false,
            formRaw: '',
            formFromLabel: false,
            dispenser: '',
            packagingRaw: '',
            packagingMaterial: '',
            packagingFromLabel: false,
            country: '',
            countryFromLabel: false,
            scentRaw: '',
            scentFromLabel: false,
            usageArea: '',
            skinHairType: '',
            effects: '',
            heroIngredients: '',
            freeFromClaims: '',
            isVegan: false,
            isLeaveIn: '',
            yieldRaw: '',
            washesCount: '',
            pieceCount: '',
            bristleHardness: '',
            ph: '',
            pao: '',
            ufi: '',
            ean: '',
            manufacturerName: '',
            manufacturerAddress: '',
            inci: '',
            warnings: '',
            usageInstructions: '',
            clp: {},
            evidenceSources: []
        };
    }
}

module.exports = {
    PACKAGING_BACK_SYNC_KEYS,
    OCR_DIAGNOSTIC_KEYS,
    cleanValue,
    parseVolumeToBaseMlOrG,
    inferTravelMiniSize,
    syncBackScanFeaturesIntoTarget,
    resolveUnifiedPackagingPassport
};

const fs = require('fs');
const path = require('path');
const { classifyProductPhysicalForm } = require('./product-form.classifier');
const { sanitizeOfferTitle, resolveCanonicalProductName, isNoRinseFormula } = require('./deterministic-pipeline.engine');

const CACHE_FILE_PATH = path.join(__dirname, '..', 'data', 'google_suggest_faq_cache.json');
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dni

/**
 * Lista znanych marek konkurencyjnych i detalistów, które należy odfiltrować z surowych podpowiedzi Google,
 * jeśli nie są marką aktualnie przetwarzanego produktu.
 */
const THIRD_PARTY_BRANDS_AND_RETAILERS = [
    'ariel', 'persil', 'perwoll', 'woolite', 'coccolino', 'lenor', 'bryza', 'purox', 'domol', 'wirek',
    'kłębuszek', 'klebuszek', 'vizir', 'lovela', 'bobo', 'jelen', 'jeleń', 'dove', 'palmolive', 'nivea',
    'lensil', 'proszek e', 'prania e ', 'jest zdrowe', 'jest żrące',
    'ziaja', 'garnier', 'loreal', 'l\'oreal', 'head & shoulders', 'pantene', 'syoss', 'gliss', 'elseve',
    'ajax', 'ludwik', 'fairy', 'pur', 'finish', 'somat', 'calgon', 'vanish', 'dr beckmann', 'pronto',
    'sidolux', 'domestos', 'bref', 'harpic', 'tytan', 'clin', 'meglio', 'frosch', 'gallus', 'savo',
    'cif', 'chanteclair', 'chante clair', 'tesori', 'felce azzurra', 'borotalco', 'spuma di sciampagna',
    'omino bianco', 'quasar', 'winni', 'amuchina', 'ace', 'dash', 'soft', 'dixan', 'vernel', 'coccolatevi',
    'neutro roberts', 'intesa', 'malizia', 'bilboa', 'prep', 'marvis', 'pasta del capitano', 'biorepair',
    'elmex', 'meridol', 'colgate', 'sensodyne', 'lacalut', 'blend-a-med', 'oral-b', 'curaprox', 'listerine',
    // Detaliści i portale ogłoszeniowe / śmieciowe zapytania
    'biedronka', 'rossmann', 'lidl', 'hebe', 'pepco', 'action', 'dealz', 'kaufland', 'auchan', 'carrefour',
    'dino', 'żabka', 'zabka', 'media expert', 'empik', 'allegro', 'ceneo', 'olx', 'wizaz', 'wizaż',
    'karta charakterystyki', 'sds', 'msds', 'krzyżówka', 'krzyzowka', 'jak zrobić', 'jak zrobic',
    'domowy', 'samemu', 'cena', 'promocja', 'gdzie kupić', 'gdzie kupic', 'opinie', 'forum', 'odpowiednik'
];

/**
 * Zakazane słowa biobójcze, medyczne i superlatywy Allegro, które nie mogą trafić z Google Suggest do pytań.
 */
const PROHIBITED_SUGGEST_TERMS_REGEX = /\b(?:dezynfekuj[a-ząćęłńóśźż]*|odkaża[a-ząćęłńóśźż]*|sterylizuj[a-ząćęłńóśźż]*|bakteri[a-ząćęłńóśźż]*|wirus[a-ząćęłńóśźż]*|zarazk[a-ząćęłńóśźż]*|grzyb[a-ząćęłńóśźż]*|pleś[ńn][a-ząćęłńóśźż]*|biobójcz[a-ząćęłńóśźż]*|lecz[a-ząćęłńóśźż]*|łuszczyc[a-ząćęłńóśźż]*|egzem[a-ząćęłńóśźż]*|trądzik[a-ząćęłńóśźż]*|100\s*%|99[.,]9\s*%|najlepsz[a-ząćęłńóśźż]*|najtańsz[a-ząćęłńóśźż]*|szkodliw[a-ząćęłńóśźż]*|trując[a-ząćęłńóśźż]*|rakotwórcz[a-ząćęłńóśźż]*)\b/i;

function loadSuggestCache() {
    try {
        if (fs.existsSync(CACHE_FILE_PATH)) {
            return JSON.parse(fs.readFileSync(CACHE_FILE_PATH, 'utf8'));
        }
    } catch (err) {
        console.warn('[GoogleSuggestFAQ] Ostrzeżenie odczytu cache:', err.message);
    }
    return {};
}

function saveSuggestCache(cacheObj) {
    try {
        const dir = path.dirname(CACHE_FILE_PATH);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify(cacheObj, null, 2), 'utf8');
    } catch (err) {
        console.warn('[GoogleSuggestFAQ] Ostrzeżenie zapisu cache:', err.message);
    }
}

/**
 * Wykrywa kanoniczną frazę kategorii konsumenckiej po polsku (taką, jaką klienci wpisują w pasek Google).
 */
function detectCanonicalSearchCategory({ productName = '', category = '', visionFeatures = {}, features = {}, isChemical = false, inci = '', detergentComposition = '' } = {}) {
    const combined = [
        productName,
        category,
        visionFeatures?.['Przeznaczenie (Front)'],
        visionFeatures?.['Postać'],
        features?.['Postać'],
        features?.['Rodzaj'],
        features?.['Typ'],
        features?.['Zastosowanie']
    ].filter(Boolean).join(' ').toLowerCase();

    const physicalForm = classifyProductPhysicalForm({
        productName,
        category,
        visionFeatures,
        features,
        inci,
        detergentComposition
    });

    if (/(mleczko\s+do\s+czyszczenia|mleczko\s+czyszczące|mleczko\s+cif|crema\s+pulente)/i.test(combined)) {
        return { key: 'scouring_cream', labelPl: 'mleczko do czyszczenia', group: 'SURFACE_CLEANER' };
    }
    if (/(odtłuszczacz|odtluszczacz|sgrassatore)/i.test(combined)) {
        return { key: 'degreaser', labelPl: 'odtłuszczacz uniwersalny', group: 'SURFACE_CLEANER' };
    }
    if (/(odkamieniacz|anticalcare|kamie[ńn]\s+i\s+rdz)/i.test(combined)) {
        return { key: 'descaler', labelPl: 'odkamieniacz do łazienki i armatury', group: 'SURFACE_CLEANER' };
    }
    if (/(płyn\s+do\s+wc|żel\s+do\s+wc|kostk[ai]\s+do\s+wc|toalet)/i.test(combined)) {
        return { key: 'wc_cleaner', labelPl: 'żel do czyszczenia WC', group: 'SURFACE_CLEANER' };
    }
    if (/(do\s+łazienek|do\s+łazienki|do\s+lazienek|do\s+lazienki|łazienkow|lazienkow|powierzchni\s+sanitarnych|sanitar|bagno)/i.test(combined) && !/(kuchni|cucina)/i.test(combined)) {
        return { key: 'bathroom_cleaner', labelPl: 'środek do czyszczenia łazienki i sanitariatów', group: 'SURFACE_CLEANER' };
    }
    if (/(do\s+kuchni|kuchenn|cucina|piekarnik|grill)/i.test(combined) && !/(łazienk|lazienk|bagno)/i.test(combined)) {
        return { key: 'kitchen_cleaner', labelPl: 'środek do czyszczenia kuchni', group: 'SURFACE_CLEANER' };
    }
    if (/(płyn\s+do\s+podłóg|plyn\s+do\s+podlog|pavimenti)/i.test(combined)) {
        return { key: 'floor_cleaner', labelPl: 'płyn do mycia podłóg', group: 'SURFACE_CLEANER' };
    }
    if (/(płyn\s+do\s+szyb|plyn\s+do\s+szyb|luster|vetri)/i.test(combined)) {
        return { key: 'glass_cleaner', labelPl: 'płyn do mycia szyb i luster', group: 'SURFACE_CLEANER' };
    }
    if (/(płyn\s+do\s+naczyń|plyn\s+do\s+naczyn|piatti)/i.test(combined)) {
        return { key: 'dish_soap', labelPl: 'płyn do mycia naczyń', group: 'DISH_CLEANER' };
    }
    if (/(proszek\s+do\s+prania|fustino|polvere\s+lavatrice)/i.test(combined)) {
        return { key: 'laundry_powder', labelPl: 'proszek do prania', group: 'LAUNDRY' };
    }
    if (/(kapsułk[ai]\s+do\s+prania|caps|pods|pacs)/i.test(combined)) {
        return { key: 'laundry_capsules', labelPl: 'kapsułki do prania', group: 'LAUNDRY' };
    }
    if (/(perfumy\s+do\s+prania|profumo\s+bucato|eliksir\s+do\s+prania)/i.test(combined)) {
        return { key: 'laundry_perfume', labelPl: 'perfumy do prania', group: 'LAUNDRY' };
    }
    if (/(płyn[a-ząćęłńóśźż]*\s+do\s+płukania|plyn[a-z]*\s+do\s+plukania|koncentrat[a-ząćęłńóśźż]*\s+do\s+płukania|ammorbidente|zmiękczacz[a-ząćęłńóśźż]*\s+do\s+tkanin)/i.test(combined)) {
        return { key: 'fabric_softener', labelPl: 'płyn do płukania tkanin', group: 'LAUNDRY' };
    }
    if (/(płyn\s+do\s+prania|plyn\s+do\s+prania|żel\s+do\s+prania|zel\s+do\s+prania|detergent\s+do\s+prania|lavatrice|bucato)/i.test(combined)) {
        return { key: 'laundry_liquid', labelPl: 'płyn do prania', group: 'LAUNDRY' };
    }
    if (/(odplamiacz|smacchiatore)/i.test(combined)) {
        return { key: 'stain_remover', labelPl: 'odplamiacz do tkanin', group: 'LAUNDRY' };
    }
    if (/(środek\s+wielofunkcyjny|spray\s+do\s+czyszczenia|kuchni|łazienk|candeggina|wybielacz|czyszczenia\s+powierzchni)/i.test(combined) || isChemical) {
        return { key: 'multipurpose_cleaner', labelPl: 'środek do czyszczenia powierzchni', group: 'SURFACE_CLEANER' };
    }
    if (/(szczoteczk[ai]\s+do\s+zębów|toothbrush)/i.test(combined)) {
        return { key: 'toothbrush', labelPl: 'szczoteczka do zębów', group: 'ORAL_CARE' };
    }
    if (/(pasta\s+do\s+zębów|dentifricio|toothpaste)/i.test(combined)) {
        return { key: 'toothpaste', labelPl: 'pasta do zębów', group: 'ORAL_CARE' };
    }
    if (/(płyn\s+do\s+płukania\s+jamy\s+ustnej|collutorio|mouthwash)/i.test(combined)) {
        return { key: 'mouthwash', labelPl: 'płyn do płukania jamy ustnej', group: 'ORAL_CARE' };
    }
    if (/(dezodorant|antyperspirant|roll-on|deodorante)/i.test(combined)) {
        return { key: 'deodorant', labelPl: 'dezodorant', group: 'BODY_CARE', physicalForm };
    }
    if (/(mydło|mydlo|sapone)/i.test(combined)) {
        return { key: 'soap', labelPl: 'mydło do rąk i ciała', group: 'BODY_CARE', physicalForm };
    }
    if (/(żel\s+pod\s+prysznic|zel\s+pod\s+prysznic|płyn\s+do\s+kąpieli|bagnodoccia|docciaschiuma|bagnoschiuma)/i.test(combined)) {
        return { key: 'shower_gel', labelPl: 'żel pod prysznic i płyn do kąpieli', group: 'BODY_CARE', physicalForm };
    }
    if (/(szampon|shampoo)/i.test(combined)) {
        return { key: 'shampoo', labelPl: 'szampon do włosów', group: 'HAIR_CARE', physicalForm };
    }
    if (/(odżywk[ai]\s+do\s+włosów|maska\s+do\s+włosów|balsamo\s+capelli)/i.test(combined)) {
        return { key: 'hair_conditioner', labelPl: 'odżywka do włosów', group: 'HAIR_CARE', physicalForm };
    }
    if (/(krem\s+do\s+rąk|krem\s+do\s+twarzy|balsam\s+do\s+ciała|mleczko\s+do\s+ciała|crema\s+corpo|crema\s+mani)/i.test(combined)) {
        return { key: 'body_cream', labelPl: 'balsam i krem pielęgnacyjny', group: 'BODY_CARE', physicalForm };
    }
    if (physicalForm.isDryPowder && /(talk|puder\s+do\s+ciała|talco)/i.test(combined)) {
        return { key: 'talcum_powder', labelPl: 'talk kosmetyczny do ciała', group: 'BODY_CARE', physicalForm };
    }

    return { key: 'general_cosmetic', labelPl: 'kosmetyk pielęgnacyjny', group: 'BODY_CARE', physicalForm };
}

/**
 * Buduje naturalną, czytelnie odmienioną polską nazwę produktu (bez WIELKICH LITER z katalogu ERP i bez literówek).
 */
function formatNaturalProductName(productName = '', brand = '', capacity = '', options = {}) {
    const baseSource = options?.canonicalName && String(options.canonicalName).trim()
        ? String(options.canonicalName).trim()
        : String(productName || '').trim();
    if (!baseSource) return brand || 'ten produkt';

    let clean = sanitizeOfferTitle(baseSource);

    // Przywrócenie poprawnej wielkiej litery dla marki
    if (brand && typeof brand === 'string' && brand.trim().length > 1) {
        const brandTrim = brand.trim();
        const escapedBrand = brandTrim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        clean = clean.replace(new RegExp(`\\b${escapedBrand}\\b`, 'gi'), brandTrim);
    }

    clean = clean
        .replace(/\bWC\b/gi, 'WC')
        .replace(/\s{2,}/g, ' ')
        .trim();

    if (capacity && !/\b\d+\s*(?:ml|l|g|kg|szt)\b/i.test(clean)) {
        clean = `${clean} ${capacity}`.trim();
    }

    return clean;
}

/**
 * Odmienia przymiotnik lub rzeczownik zapachowy do poprawnej polszczyzny (eliminuje kalkę "w wariancie zapachowym cytrynowy" -> "o zapachu cytrynowym").
 */
function formatPolishScentPhrase(rawScent = '') {
    const s = String(rawScent || '').replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (!s || /^(brak|neutralny|bezzapachowy|classic|classico)$/i.test(s)) return '';
    const lower = s.toLowerCase();

    // 1. Przymiotniki zakończone na -y (np. cytrynowy, świeży, cytrusowy, lawendowy, leśny, sosnowy, itp.)
    if (/^[a-ząćęłńóśźż]+y$/i.test(lower)) {
        return `o zapachu ${lower.replace(/y$/i, 'ym')}`;
    }
    // 2. Przymiotniki zakończone na -i (np. morski, niebieski, rześki)
    if (/^[a-ząćęłńóśźż]+i$/i.test(lower)) {
        return `o zapachu ${lower.replace(/i$/i, 'im')}`;
    }
    // 3. Rzeczowniki rodzaju żeńskiego na -a (np. cytryna -> o zapachu cytryny, lawenda -> o zapachu lawendy, wanilia -> o zapachu wanilii)
    if (/^[a-ząćęłńóśźż]+a$/i.test(lower)) {
        if (/ia$/i.test(lower)) return `o zapachu ${lower.replace(/ia$/i, 'ii')}`;
        if (/[k|g]a$/i.test(lower)) return `o zapachu ${lower.replace(/a$/i, 'i')}`;
        return `o zapachu ${lower.replace(/a$/i, 'y')}`;
    }
    // 4. Rzeczowniki męskie / ogólne / złożone (np. eukaliptus, jaśmin, drzewo sandałowe)
    return `o zapachu ${lower}`;
}

/**
 * Odpytuje oficjalny endpoint Google Autocomplete (suggestqueries.google.com) z twardym timeoutem.
 */
async function fetchGoogleAutocompleteSingle(query) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
        const url = `https://suggestqueries.google.com/complete/search?client=firefox&hl=pl&gl=pl&q=${encodeURIComponent(query)}`;
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
                'Accept': 'application/json'
            }
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data?.[1]) ? data[1] : [];
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Filtruje surowe podpowiedzi Google: odrzuca sklepy, ceny, obce marki, zwroty zakazane przez Allegro i BPR.
 */
function filterAndCleanGoogleSuggestions(rawSuggestions = [], currentBrand = '') {
    const brandLower = String(currentBrand || '').toLowerCase().trim();
    const brandTokens = brandLower.split(/\s+/).filter(t => t.length >= 3);

    const cleaned = [];
    const seen = new Set();

    for (const raw of rawSuggestions) {
        if (!raw || typeof raw !== 'string') continue;
        const s = raw.trim().toLowerCase();
        if (s.length < 10 || s.length > 110) continue;

        // Odrzucenie zwrotów zakazanych przez Allegro / BPR / prawo kosmetyczne
        if (PROHIBITED_SUGGEST_TERMS_REGEX.test(s)) continue;

        // Odrzucenie obcych marek i detalistów
        let hasForeignBrandOrRetailer = false;
        for (const forbidden of THIRD_PARTY_BRANDS_AND_RETAILERS) {
            if (brandLower && (brandLower.includes(forbidden) || forbidden.includes(brandLower) || brandTokens.includes(forbidden))) {
                continue; // To marka naszego produktu (np. Cif, Chanteclair, Soft, Tesori)
            }
            const regex = new RegExp(`(?:^|\\s)${forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s)`, 'i');
            if (regex.test(s)) {
                hasForeignBrandOrRetailer = true;
                break;
            }
        }
        if (hasForeignBrandOrRetailer) continue;

        if (!seen.has(s)) {
            seen.add(s);
            cleaned.push(s);
        }
    }

    return cleaned.slice(0, 12);
}

/**
 * Buduje krótką, naturalną encję produktu (Marka + wyróżniająca linia/wariant, bez pojemności i bez literówek ERP)
 * do cytowania w Odpowiedziach 2–4 w standardzie GEO 2026 bez ryzyka keyword stuffingu Allegro.
 */
function buildShortProductEntity({
    brand = '',
    naturalName = '',
    visionFeatures = {},
    features = {},
    catInfo = {}
} = {}) {
    const cleanBrand = String(brand || '').trim();
    const officialLine = String(
        visionFeatures?.['Linia produktowa (Front)'] ||
        features?.['Linia produktowa (Front)'] ||
        features?.['Linia'] ||
        ''
    ).trim();
    const officialVariant = String(
        visionFeatures?.['Wariant (Etykieta Front)'] ||
        features?.['Wariant (Etykieta Front)'] ||
        ''
    ).trim();

    const genericStopWords = new Set([
        'płyn', 'plyn', 'żel', 'zel', 'proszek', 'mleczko', 'mydło', 'mydlo', 'szampon',
        'balsam', 'krem', 'odżywka', 'odzywka', 'odkamieniacz', 'odtłuszczacz', 'odtluszczacz',
        'odplamiacz', 'środek', 'srodek', 'preparat', 'spray', 'kapsułki', 'kapsulki', 'perfumy',
        'szczoteczka', 'pasta', 'dezodorant', 'talk', 'kosmetyk', 'koncentrat', 'detergent',
        'detersivo', 'ammorbidente', 'sgrassatore', 'anticalcare', 'bagnoschiuma', 'docciaschiuma',
        'sapone', 'crema', 'lavatrice', 'bucato', 'pavimenti', 'piatti', 'multiuso',
        'do', 'w', 'z', 'o', 'i', 'oraz', 'na', 'dla', 'pod', 'po', 'bez',
        'prania', 'płukania', 'plukania', 'tkanin', 'ubrań', 'czyszczenia', 'mycia',
        'naczyń', 'naczyn', 'łazienki', 'lazienki', 'łazienek', 'lazienek', 'kuchni',
        'podłóg', 'podlog', 'szyb', 'luster', 'powierzchni', 'wc', 'toalet', 'toalety',
        'rąk', 'rak', 'ciała', 'ciala', 'włosów', 'wlosow', 'zębów', 'zebow', 'prysznic',
        'kąpieli', 'kapieli', 'płynie', 'plynie', 'sprayu', 'proszku', 'żelu', 'zelu', 'kostce',
        'zapachu', 'uniwersalny', 'wielofunkcyjny', 'skoncentrowany', 'pielęgnacyjny', 'mineralny',
        'expres', 'fi'
    ]);

    const stripNoise = (str) => sanitizeOfferTitle(String(str || '').trim())
        .replace(/\b\d+(?:[.,]\d+)?\s*(?:ml|l|litr[a-ząćęłńóśźż]*|g|kg|gram[a-ząćęłńóśźż]*|szt\.?|kaps\.?|pra[ńn]|płuka[ńn])\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

    const extractDistinctiveTokens = (source) => {
        const cleaned = stripNoise(source);
        if (!cleaned) return [];
        const brandLowerWords = cleanBrand.toLowerCase().split(/\s+/).filter(Boolean);
        return cleaned
            .split(/\s+/)
            .map(w => w.replace(/^[,.;:()\-–—]+|[,.;:()\-–—]+$/g, ''))
            .filter(w => {
                if (!w || w.length < 2) return false;
                const low = w.toLowerCase();
                if (brandLowerWords.includes(low)) return false;
                if (genericStopWords.has(low)) return false;
                if (/^\d+$/.test(low)) return false;
                return true;
            });
    };

    const lineTokens = extractDistinctiveTokens(officialLine);
    const variantTokens = extractDistinctiveTokens(officialVariant);
    const nameTokens = extractDistinctiveTokens(naturalName);

    const chosenTokens = [];
    const seenLower = new Set();
    for (const token of [...lineTokens, ...variantTokens, ...nameTokens]) {
        const low = token.toLowerCase();
        if (!seenLower.has(low)) {
            seenLower.add(low);
            chosenTokens.push(token);
        }
        if (chosenTokens.length >= 2) break;
    }

    if (cleanBrand) {
        if (chosenTokens.length > 0) {
            return `${cleanBrand} ${chosenTokens.join(' ')}`.trim();
        }
        return cleanBrand;
    }

    if (chosenTokens.length > 0) {
        return chosenTokens.join(' ');
    }
    return String(catInfo?.labelPl || 'ten środek').trim();
}

/**
 * Wyciąga poprawne fleksyjnie polskie wyróżniki produktowe (składnik wiodący w narzędniku,
 * przymiotnik pochodzenia oraz niskotemperaturowość) pod pytania AI Shopping Discovery.
 */
function extractGeoFeatureHints({
    productName = '',
    visionFeatures = {},
    features = {},
    scent = '',
    inci = '',
    detergentComposition = '',
    countryOfOrigin = '',
    catInfo = {}
} = {}) {
    const frontContext = [
        visionFeatures?.['Składniki wiodące (Front)'],
        features?.['Składniki wiodące (Front)'],
        visionFeatures?.['Wariant (Etykieta Front)'],
        features?.['Wariant (Etykieta Front)'],
        productName,
        scent,
        inci,
        detergentComposition
    ].filter(Boolean).join(' ');

    const ingredientMatchers = [
        { re: /(?:mydł[oa]\s+marsylsk|marsiglia|savon\s+de\s+marseille)/i, phrase: 'z mydłem marsylskim' },
        { re: /enzym/i, phrase: 'z enzymami' },
        { re: /(?:sod[aąęy]\s+oczyszczon|bicarbonato)/i, phrase: 'z sodą oczyszczoną' },
        { re: /(?:\bocet\b|\boctem\b|\baceto\b)/i, phrase: 'z octem' },
        { re: /(?:kwas\s+cytrynowy|citric\s+acid)/i, phrase: 'z kwasem cytrynowym' },
        { re: /argan/i, phrase: 'z olejkiem arganowym' },
        { re: /(?:aloes|aloe)/i, phrase: 'z aloesem' },
        { re: /(?:aktywn[a-ząćęłńóśźż]*\s+wybielacz|\bchlor(?:em)?\b|candeggin|sodium\s+hypochlorite)/i, phrase: 'z aktywnym wybielaczem' },
        { re: /(?:węglan\s+wapnia|calcium\s+carbonate|mikrocząsteczk|mikrokryształk)/i, phrase: 'z mikrocząsteczkami czyszczącymi' },
        { re: /keratyn/i, phrase: 'z keratyną' },
        { re: /(?:kwas\s+hialuronow|hyaluronic\s+acid)/i, phrase: 'z kwasem hialuronowym' },
        { re: /(?:biał[ey]\s+piżm|muschio\s+bianco)/i, phrase: 'z nutą białego piżma' },
        { re: /(?:lawend|lavanda)/i, phrase: 'z nutą lawendy' }
    ];

    let heroIngredientWithPhrase = '';
    for (const item of ingredientMatchers) {
        if (item.re.test(frontContext)) {
            heroIngredientWithPhrase = item.phrase;
            break;
        }
    }

    const originRaw = [
        countryOfOrigin,
        visionFeatures?.['Kraj pochodzenia (Etykieta)'],
        features?.['Kraj pochodzenia']
    ].filter(Boolean).join(' ').toLowerCase();

    let originAdjective = '';
    if (/(?:włoch|wlosk|italy|italia)/i.test(originRaw)) {
        const catLabel = String(catInfo?.labelPl || '').toLowerCase();
        if (/^(?:pasta|szczoteczka|odżywka)\b/i.test(catLabel)) {
            originAdjective = 'włoska';
        } else if (/^(?:mleczko|mydło)\b/i.test(catLabel)) {
            originAdjective = 'włoskie';
        } else if (/^(?:kapsułki|perfumy)\b/i.test(catLabel)) {
            originAdjective = 'włoskie';
        } else {
            originAdjective = 'włoski';
        }
    }

    const tempContext = [
        visionFeatures?.['Wyróżniki (Etykieta Front)'],
        visionFeatures?.['Sposób użycia (Etykieta)'],
        features?.['Wyróżniki'],
        features?.['Sposób użycia'],
        productName
    ].filter(Boolean).join(' ');

    let lowTempHint = '';
    if (/\b30\s*°\s*c\b/i.test(tempContext)) {
        lowTempHint = 'już w 30°C';
    } else if (/\b20\s*°\s*c\b/i.test(tempContext)) {
        lowTempHint = 'już w 20°C';
    } else if (/(?:niskich\s+temperaturach|na\s+zimno|freddo)/i.test(tempContext)) {
        lowTempHint = 'w niskich temperaturach';
    }

    return {
        heroIngredientWithPhrase,
        originAdjective,
        lowTempHint
    };
}

/**
 * Mapuje bezpieczne, zweryfikowane domenowo sygnały intencji z Google Autocomplete,
 * odrzucając absurdy i wycieki międzykategorialne (np. kamień w chlorowym żelu WC).
 */
function matchSafeGoogleIntentSignals({
    googleSuggestions = [],
    catInfo = {},
    noRinse = false,
    hasBleach = false,
    hasAcid = false
} = {}) {
    const flags = {
        drumVsDrawer: false,
        longLastingScent: false,
        scratchesSurface: false,
        removesLimescale: false,
        delicateSurfaces: false,
        containsBleach: false,
        noAluminum: false,
        handWash: false,
        sensitiveSkin: false
    };
    const signals = [];
    const addSignal = (text) => {
        if (text && !signals.includes(text)) {
            signals.push(text);
        }
    };

    const list = Array.isArray(googleSuggestions) ? googleSuggestions : [];
    const isLaundry = catInfo?.group === 'LAUNDRY';
    const isSurface = catInfo?.group === 'SURFACE_CLEANER' || catInfo?.group === 'DISH_CLEANER';
    const isWc = catInfo?.key === 'wc_cleaner';

    for (const raw of list) {
        const s = String(raw || '').toLowerCase();
        if (!s) continue;

        if (isLaundry && ['laundry_liquid', 'laundry_powder', 'laundry_capsules'].includes(catInfo?.key) && /b[eę]bna|szuflad/i.test(s)) {
            flags.drumVsDrawer = true;
            addSignal('dozowanie do szuflady pralki lub bezpośrednio do bębna');
        }
        if (/długo\s+pachn|ładnie\s+pachn|pięknie\s+pachn|trwałość\s+zapachu/i.test(s)) {
            flags.longLastingScent = true;
            addSignal('trwałość zapachu po zastosowaniu');
        }
        if (catInfo?.key === 'scouring_cream' && /rysuje/i.test(s)) {
            flags.scratchesSurface = true;
            addSignal('bezpieczeństwo przed zarysowaniem delikatnych powierzchni');
        }
        if (isSurface && !isWc && !(hasBleach && !hasAcid) && /kamie[ńn]/i.test(s)) {
            flags.removesLimescale = true;
            addSignal('skuteczność usuwania kamienia wodnego');
        }
        if (isSurface && !isWc && /(?:chrom|inox|matow|lakierowan|emaliowan|metalow)/i.test(s)) {
            flags.delicateSurfaces = true;
            addSignal('bezpieczeństwo powierzchni chromowanych, inox, matowych i lakierowanych');
        }
        if (isSurface && /(?:chlor|wybielacz)/i.test(s)) {
            flags.containsBleach = true;
            addSignal('obecność wybielacza i wykluczenia materiałowe');
        }
        if (catInfo?.key === 'deodorant' && /(?:alumin|glin|ślad)/i.test(s)) {
            flags.noAluminum = true;
            addSignal('skład pod kątem soli aluminium i śladów na odzieży');
        }
        if (isLaundry && /(?:ręczn|rękach|namaczan)/i.test(s)) {
            flags.handWash = true;
            addSignal('zastosowanie w praniu automatycznym i ręcznym');
        }
        if (['BODY_CARE', 'HAIR_CARE', 'ORAL_CARE'].includes(catInfo?.group) && /(?:wrażliw|delikatn|codzienn)/i.test(s)) {
            flags.sensitiveSkin = true;
            addSignal('dopasowanie do skóry wrażliwej i codziennego stosowania');
        }
    }

    if (noRinse) {
        addSignal('aplikacja bez konieczności spłukiwania wodą');
    }

    return {
        signals: signals.slice(0, 4),
        flags
    };
}

/**
 * Buduje 4-filarową matrycę pytań wyszukiwarkowych (Google Search + AI Shopping Agents: ChatGPT, Perplexity, Google AI Overviews, Allegro)
 * dopasowaną 1:1 do konkretnego produktu, jego składników i cech z frontu opakowania.
 */
function buildFourPillarQuestions({
    catInfo,
    naturalName,
    brand = '',
    capacity = '',
    scent = '',
    visionFeatures = {},
    features = {},
    inci = '',
    detergentComposition = '',
    countryOfOrigin = '',
    googleSuggestions = [],
    variantIndex = 0
} = {}) {
    const combinedInci = `${inci || ''} ${detergentComposition || ''} ${JSON.stringify(visionFeatures || {})}`.toLowerCase();
    const hasBleach = /(sodium\s+hypochlorite|podchloryn\s+sodu|candeggin|wybielacz)/i.test(combinedInci + ' ' + naturalName);
    const hasAcid = /(citric\s+acid|kwas\s+cytrynowy|sulfamic|amidosulfonow|formic|mrówkow|phosphoric|fosforow|hydrochloric|solny|lactic|mlekow|acetic|octow|anticalcare|odkamieniacz)/i.test(combinedInci + ' ' + naturalName);
    const hasOpticalBrighteners = /(optical\s+brightener|fluorescent\s+brightener|rozjaśniacz)/i.test(combinedInci);
    const hasAluminum = /(aluminum\s+chlorohydrate|aluminum\s+sesquichlorohydrate|sole\s+aluminium)/i.test(combinedInci);
    const noRinse = isNoRinseFormula({ productName: naturalName, visionFeatures, features });
    const frontPurpose = visionFeatures?.['Przeznaczenie (Front)'] || '';
    const frontWashCount = visionFeatures?.['Wydajność'] || '';
    const cleanScent = String(scent || '').replace(/\s*\([^)]*\)\s*/g, '').trim();
    const scentPhrase = formatPolishScentPhrase(cleanScent);
    const shortEntity = buildShortProductEntity({ brand, naturalName, visionFeatures, features, catInfo });
    const geoHints = extractGeoFeatureHints({
        productName: naturalName,
        visionFeatures,
        features,
        scent: cleanScent,
        inci,
        detergentComposition,
        countryOfOrigin,
        catInfo
    });
    const googleIntent = matchSafeGoogleIntentSignals({
        googleSuggestions,
        catInfo,
        noRinse,
        hasBleach,
        hasAcid
    });

    const altVariant = Math.abs(Number(variantIndex) || 0) % 4;
    const isWcSpecific = catInfo.key === 'wc_cleaner';
    const isBathroomSpecific = catInfo.key === 'bathroom_cleaner' ||
        (/(łazienk|lazienk|sanitar|bagno)/i.test(`${naturalName} ${frontPurpose}`) && !isWcSpecific && !/(kuchni|cucina)/i.test(`${naturalName} ${frontPurpose}`));
    const isKitchenSpecific = catInfo.key === 'kitchen_cleaner' ||
        (/(kuchni|kuchenn|cucina|piekarnik|grill)/i.test(`${naturalName} ${frontPurpose}`) && !/(łazienk|lazienk|bagno)/i.test(`${naturalName} ${frontPurpose}`));

    const pickVariant = (v0, v1, v2, v3) => {
        if (altVariant === 1 && v1) return v1;
        if (altVariant === 2 && v2) return v2;
        if (altVariant === 3 && v3) return v3;
        return v0;
    };

    const originPrefix = geoHints.originAdjective ? `${geoHints.originAdjective} ` : '';
    const heroSuffix = geoHints.heroIngredientWithPhrase ? ` ${geoHints.heroIngredientWithPhrase}` : '';
    const tempSuffix = geoHints.lowTempHint ? ` ${geoHints.lowTempHint}` : '';
    const scentClause = scentPhrase ? ` i zostawia świeżość ${scentPhrase}` : '';

    const questions = [];

    if (catInfo.group === 'LAUNDRY') {
        if (catInfo.key === 'fabric_softener' || catInfo.key === 'laundry_perfume') {
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} zmiękcza tkaniny podczas płukania${scentPhrase ? ` i utrwala zapach ${scentPhrase.replace(/^o\s+zapachu\s+/i, '')}` : ''}?`,
                `Który ${originPrefix}${catInfo.labelPl}${heroSuffix} ułatwia prasowanie i pielęgnuje włókna w ostatnim płukaniu${scentPhrase ? ` ${scentPhrase}` : ''}?`,
                `Na jaki ${originPrefix}koncentrat do płukania tkanin warto postawić, aby ubrania po wysuszeniu mniej się elektryzowały?`,
                `Czym wyróżnia się ${originPrefix}${catInfo.labelPl} ${shortEntity} podczas płukania codziennej odzieży i ręczników?`
            ));
        } else {
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} skutecznie usuwa codzienne plamy${tempSuffix}${scentClause}?`,
                `Który ${originPrefix}${catInfo.labelPl}${heroSuffix} sprawdzi się w codziennym praniu${tempSuffix} i odświeży tkaniny${scentPhrase ? ` ${scentPhrase}` : ''}?`,
                `Na jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} warto postawić przy szukaniu wydajnego detergentu${tempSuffix}?`,
                `Czym wyróżnia się ${originPrefix}${catInfo.labelPl} ${shortEntity}${heroSuffix} przy regularnym praniu ubrań${tempSuffix}?`
            ));
        }

        if (catInfo.key === 'laundry_powder') {
            questions.push(pickVariant(
                `Czy proszek do prania ${shortEntity} wsypuje się do szuflady pralki czy do bębna i jak dobrać dawkę do twardości wody?`,
                `Ile proszku ${shortEntity} odmierzyć na pojedynczy wsad pralki w zależności od stopnia zabrudzenia tkanin?`,
                `Jak prawidłowo dozować proszek do prania ${shortEntity} w pralce automatycznej i podczas namaczania ręcznego?`,
                `Do której komory szuflady pralki wsypać proszek ${shortEntity} przy pełnym załadunku bębna?`
            ));
        } else if (catInfo.key === 'fabric_softener' || catInfo.key === 'laundry_perfume') {
            questions.push(pickVariant(
                `Gdzie wlać ${catInfo.labelPl} ${shortEntity} w szufladzie pralki i jaką dawkę odmierzyć na jeden cykl płukania?`,
                `Jak prawidłowo dozować ${catInfo.labelPl} ${shortEntity} do przegródki zmiękczacza, aby nie przeciążyć włókien?`,
                `Ile mililitrów płynu do płukania ${shortEntity} stosować na standardowy załadunek i do ostatniego płukania ręcznego?`,
                `W jaki sposób aplikować koncentrat do płukania ${shortEntity} w pralce automatycznej i podczas płukania ręcznego?`
            ));
        } else {
            questions.push(pickVariant(
                googleIntent.flags.drumVsDrawer
                    ? `Czy ${catInfo.labelPl} ${shortEntity} wlewa się do szuflady pralki czy bezpośrednio do bębna i jaką dawkę odmierzyć?`
                    : `Jak prawidłowo dozować ${catInfo.labelPl} ${shortEntity} do szuflady pralki lub do bębna i jaką porcję odmierzyć?`,
                `Ile mililitrów płynu ${shortEntity} wlać na jedno pranie w zależności od twardości wody i stopnia zabrudzeń?`,
                `Jak dostosować dawkę płynu do prania ${shortEntity} do wielkości wsadu w pralce automatycznej i praniu ręcznym?`,
                `W jaki sposób aplikować ${catInfo.labelPl} ${shortEntity} w programach krótkich i standardowych, aby skutecznie dopierać plamy?`
            ));
        }

        if (catInfo.key === 'fabric_softener' || catInfo.key === 'laundry_perfume') {
            questions.push(pickVariant(
                `Do jakich tkanin i ubrań nadaje się ${catInfo.labelPl} ${shortEntity} oraz przy jakich materiałach funkcyjnych zachować ostrożność?`,
                `Czy po użyciu płynu do płukania ${shortEntity} włókna łatwiej się rozprostowują podczas suszenia i prasowania?`,
                `Jakie tekstylia domowe można płukać z użyciem formuły ${shortEntity} bez ryzyka utraty chłonności lub elastyczności?`,
                `Czy koncentrat zmiękczający ${shortEntity} sprawdzi się do bawełny, ręczników i codziennej odzieży?`
            ));
        } else if (hasOpticalBrighteners) {
            questions.push(pickVariant(
                `Czy ${catInfo.labelPl} ${shortEntity} z rozjaśniaczami optycznymi można stosować do czarnych ubrań, wełny i jedwabiu?`,
                `Do jakich tkanin i kolorów przeznaczony jest ${catInfo.labelPl} ${shortEntity} i jakich delikatnych włókien należy unikać?`,
                `Dlaczego formuły ${shortEntity} z enzymami i rozjaśniaczami nie należy używać do wełny, jedwabiu oraz odzieży czarnej?`,
                `Jakie wsady prania najlepiej prać w płynie ${shortEntity}, aby chronić biel i kolory bez niszczenia włókien?`
            ));
        } else {
            questions.push(pickVariant(
                `Do jakich tkanin i kolorów nadaje się ${catInfo.labelPl} ${shortEntity} i jakich delikatnych włókien jak wełna czy jedwab unikać?`,
                `Czy ${catInfo.labelPl} ${shortEntity} można stosować do bawełny, tkanin mieszanych i ubrań kolorowych na co dzień?`,
                `Jakie rodzaje odzieży bezpiecznie wypierzesz w formule ${shortEntity}, a które wymagają specjalistycznego środka do wełny i jedwabiu?`,
                `Dla jakich kolorów tkanin opracowano recepturę ${shortEntity} i na co uważać przy praniu delikatnych materiałów?`
            ));
        }

        if (catInfo.key === 'fabric_softener' || catInfo.key === 'laundry_perfume') {
            questions.push(pickVariant(
                `Na ile cykli płukania wystarcza butelka ${shortEntity}${capacity ? ` ${capacity}` : ''} i jakie składniki dbają o miękkość tkanin?`,
                `Jaka jest wydajność opakowania ${shortEntity}${capacity ? ` ${capacity}` : ''} przy standardowym dozowaniu do płukania?`,
                `Ile płukań zapewnia jedna butelka ${shortEntity}${capacity ? ` ${capacity}` : ''} i co odpowiada za wygładzenie włókien?`,
                `Co wpływa na wydajność płynu do płukania ${shortEntity}${capacity ? ` ${capacity}` : ''} przy różnej twardości wody?`
            ));
        } else {
            questions.push(pickVariant(
                `Na ile prań wystarcza butelka ${shortEntity}${capacity ? ` ${capacity}` : ''} przy standardowym wsadzie i jakie składniki aktywne odpowiadają za skuteczność?`,
                `Jaka jest wydajność opakowania ${shortEntity}${capacity ? ` ${capacity}` : ''} oraz które surfaktanty i dodatki z etykiety usuwają zabrudzenia?`,
                `Ile cykli prania wykonasz z opakowania ${shortEntity}${capacity ? ` ${capacity}` : ''} i jakie składniki budują jego działanie piorące?`,
                `Co znajduje się w bazie myjącej ${shortEntity} i na jak długo wystarcza pojemność${capacity ? ` ${capacity}` : ''} przy regularnym praniu?`
            ));
        }
    } else if (catInfo.group === 'SURFACE_CLEANER' || catInfo.group === 'DISH_CLEANER') {
        if (isWcSpecific) {
            if (hasBleach && !hasAcid) {
                questions.push(pickVariant(
                    `Jaki ${originPrefix}żel do WC z aktywnym wybielaczem skutecznie usuwa przebarwienia, zżółknięcia i osady organiczne w muszli toaletowej?`,
                    `Który środek do toalety bez kwasów radzi sobie z osadami organicznymi w muszli klozetowej i przywraca ceramice WC higieniczną czystość?`,
                    `Co najlepiej usuwa zżółknięcia i przebarwienia wewnątrz muszli toaletowej bez ryzyka działania kwasów?`,
                    `Jaki gęsty żel do muszli WC utrzymuje higieniczną czystość ceramiki toaletowej i usuwa osady organiczne?`
                ));
            } else {
                questions.push(pickVariant(
                    `Jaki ${originPrefix}żel do WC skutecznie rozpuszcza osady i zabrudzenia wewnątrz muszli toaletowej oraz pod jej kołnierzem?`,
                    `Który środek do czyszczenia toalety przywraca ceramice WC higieniczną czystość i usuwa codzienne osady?`,
                    `Co sprawdza się do czyszczenia wnętrza muszli klozetowej i trudno dostępnych miejsc pod obrzeżem WC?`,
                    `Czym wyróżnia się formuła żelu do WC ${shortEntity} przy usuwaniu zanieczyszczeń z ceramiki toaletowej?`
                ));
            }
        } else if (isBathroomSpecific) {
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} skutecznie usuwa osady z kamienia i nalot z mydła w łazience bez zacieków?`,
                `Który środek do czyszczenia łazienki dobrze radzi sobie z zaciekami z wody na kabinie prysznicowej, wannie i umywalce?`,
                `Co najlepiej usuwa codzienne osady sanitarne z ceramiki łazienkowej i armatury bez konieczności szorowania?`,
                `Czym wyróżnia się ${originPrefix}${catInfo.labelPl} ${shortEntity} przy porządkach w łazience?`
            ));
        } else if (isKitchenSpecific) {
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} szybko usuwa zabrudzenia tłuszczowe i osady w kuchni bez smug?`,
                `Który środek do kuchni skutecznie rozbija zaschnięty tłuszcz na blatach, płycie i okapie kuchennym?`,
                `Co najlepiej sprawdza się do usuwania lepkiego tłuszczu i codziennych plam kuchennych bez uciążliwego polerowania?`,
                `Czym wyróżnia się ${originPrefix}${catInfo.labelPl} ${shortEntity} przy czyszczeniu powierzchni kuchennych?`
            ));
        } else if (frontPurpose) {
            const cleanPurpose = String(frontPurpose).replace(/^(?:do\s+)?/i, 'do ').trim();
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} skutecznie usuwa zabrudzenia w zastosowaniach ${cleanPurpose}?`,
                `Który ${catInfo.labelPl}${heroSuffix} najlepiej sprawdza się ${cleanPurpose} i szybko rozpuszcza osady?`,
                `Co wybrać do czyszczenia powierzchni ${cleanPurpose}, aby uzyskać czystość bez zacieków?`,
                `Jak działa formuła ${shortEntity} przy zadaniach ${cleanPurpose} i jakie zanieczyszczenia usuwa?`
            ));
        } else {
            questions.push(pickVariant(
                `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} skutecznie usuwa codzienne zabrudzenia i tłuste osady z powierzchni zmywalnych?`,
                `Który ${catInfo.labelPl}${heroSuffix} sprawdza się przy domowym sprzątaniu bez pozostawiania smug?`,
                `W jaki sposób aktywna formuła ${shortEntity} rozbija plamy, osady i naloty na domowych powierzchniach?`,
                `Czym wyróżnia się ${originPrefix}${catInfo.labelPl} ${shortEntity} w codziennym czyszczeniu?`
            ));
        }

        if (catInfo.key === 'scouring_cream') {
            questions.push(pickVariant(
                `Czy mleczko czyszczące ${shortEntity} rysuje powierzchnie i na jakich materiałach można je bezpiecznie stosować?`,
                `Jak dobrać gąbkę lub ściereczkę do mleczka ${shortEntity}, aby czyścić emalię i ceramikę bez zarysowań?`,
                `Na jakich powierzchniach sprawdza się mleczko ${shortEntity} z mikrocząsteczkami, a jakich delikatnych tworzyw unikać?`,
                `Czy mleczko do czyszczenia ${shortEntity} nadaje się do stali nierdzewnej, ceramiki oraz powierzchni emaliowanych?`
            ));
        } else if (hasBleach) {
            questions.push(pickVariant(
                `Na jakich powierzchniach można stosować ${shortEntity} z aktywnym wybielaczem i dlaczego trzeba omijać armaturę chromowaną, metale, drewno, marmur oraz tkaniny?`,
                `Jakich materiałów nie należy czyścić preparatem ${shortEntity} zawierającym podchloryn sodu (armatura, metale, tekstylia, kamień naturalny)?`,
                `Gdzie wolno bezpiecznie aplikować środek z aktywnym chlorem ${shortEntity}, a przed czym chronić baterie, aluminium i ubrania?`,
                `Dlaczego przy używaniu formuły ${shortEntity} z wybielaczem należy bezwzględnie unikać armatury, metali i tkanin?`
            ));
        } else if (catInfo.key === 'descaler') {
            questions.push(pickVariant(
                `Czy odkamieniacz ${shortEntity} skutecznie usuwa kamień wodny oraz osady z mydła i na jakich powierzchniach kwasowrażliwych jak marmur czy wapień nie należy go stosować?`,
                `Które powierzchnie w łazience można bezpiecznie odkamieniać środkiem ${shortEntity}, a dlaczego marmur, trawertyn i aluminium są wykluczone?`,
                `Jak bezpiecznie stosować odkamieniacz ${shortEntity} na kabinach i armaturze oraz jakich kamieni naturalnych unikać?`,
                `Na jakich materiałach nie wolno stosować kwasowej formuły ${shortEntity} ze względu na ryzyko zmatowienia?`
            ));
        } else if (googleIntent.flags.delicateSurfaces) {
            questions.push(pickVariant(
                `Czy ${catInfo.labelPl} ${shortEntity} nadaje się do powierzchni chromowanych, inox, matowych i lakierowanych oraz na jakich materiałach wykonać próbę?`,
                `Jakie powierzchnie zmywalne w domu można bezpiecznie myć środkiem ${shortEntity}, a gdzie zachować ostrożność?`,
                `Czy preparat ${shortEntity} sprawdzi się na stali nierdzewnej, elementach emaliowanych i tworzywach bez zmatowień?`,
                `Do jakich materiałów przeznaczony jest ${catInfo.labelPl} ${shortEntity} zgodnie z etykietą producenta?`
            ));
        } else if (frontPurpose) {
            questions.push(pickVariant(
                `Do jakich elementów i powierzchni przeznaczony jest ${catInfo.labelPl} ${shortEntity} oraz jakich delikatnych materiałów należy unikać?`,
                `Jakie powierzchnie domowe tolerują aplikację środka ${shortEntity}, a kiedy warto zrobić próbę w mało widocznym miejscu?`,
                `Gdzie najlepiej stosować ${catInfo.labelPl} ${shortEntity}, aby uzyskać czystą powierzchnię bez uszkodzenia podłoża?`,
                `Które materiały można myć preparatem ${shortEntity} zgodnie z zaleceniami z etykiety?`
            ));
        } else {
            questions.push(pickVariant(
                `Do jakich powierzchni przeznaczony jest ${catInfo.labelPl} ${shortEntity} i na jakich delikatnych materiałach należy zachować ostrożność?`,
                `Na jakich powierzchniach zmywalnych sprawdzi się ${shortEntity} i gdzie warto wykonać próbę na małym fragmencie?`,
                `Czy ${catInfo.labelPl} ${shortEntity} nadaje się do codziennych zmywalnych powierzchni i jakich tworzyw unikać?`,
                `Jak dopasować czyszczoną powierzchnię do działania preparatu ${shortEntity}, aby uniknąć zmatowień?`
            ));
        }

        if (isWcSpecific) {
            questions.push(pickVariant(
                `Jak prawidłowo aplikować i spłukiwać żel do WC ${shortEntity} pod obrzeżem muszli toaletowej oraz pod linią wody?`,
                `Jak długo pozostawić żel ${shortEntity} w muszli klozetowej przed wyszczotkowaniem i spłukaniem?`,
                `W jaki sposób nanieść żel do WC ${shortEntity} pod kołnierz muszli toaletowej dla równomiernego pokrycia ceramiki?`,
                `Jak przebiega krok po kroku stosowanie żelu do toalety ${shortEntity} zgodnie z etykietą?`
            ));
        } else if (isBathroomSpecific) {
            const formWord = catInfo.physicalForm?.formAccusativePl || classifyProductPhysicalForm({
                productName: naturalName,
                postac: visionFeatures?.['Postać'],
                dozownik: visionFeatures?.['Dozownik']
            }).formAccusativePl || 'ten preparat';
            if (noRinse) {
                questions.push(pickVariant(
                    `Czy ${catInfo.labelPl} ${shortEntity} wymaga spłukiwania wodą po czyszczeniu ceramiki sanitarnej, wanny i umywalki?`,
                    `Jak prawidłowo aplikować i przecierać ${shortEntity} o formule bez spłukiwania, aby uniknąć smug na armaturze?`,
                    `Jak używać ${shortEntity} bez spłukiwania w kabinie prysznicowej i na ceramice łazienkowej?`,
                    `Czy po użyciu formuły bez spłukiwania ${shortEntity} wystarczy przetrzeć powierzchnię ściereczką?`
                ));
            } else {
                questions.push(pickVariant(
                    `Jak prawidłowo aplikować i spłukiwać ${shortEntity} (${formWord.replace(/^ten\s+/i, '')}) na ceramice sanitarnej, wannach, umywalkach i fugach?`,
                    `Po jakim czasie zmyć wodą preparat ${shortEntity} z powierzchni wanny, umywalki i glazury, aby nie pozostały smugi?`,
                    `Jak używać ${shortEntity} podczas mycia kabiny prysznicowej i ceramiki sanitarnej dla czystości bez zacieków?`,
                    `Jaki czas kontaktu zaleca etykieta środka ${shortEntity} przed spłukaniem wodą w łazience?`
                ));
            }
        } else if (noRinse) {
            questions.push(pickVariant(
                `Czy ${catInfo.labelPl} ${shortEntity} wymaga spłukiwania wodą po zastosowaniu na zmywalnej powierzchni?`,
                `Jak prawidłowo rozpylić i przetrzeć formułę bez spłukiwania ${shortEntity}, aby nie zostawiać smug?`,
                `Jak używać środka bez spłukiwania ${shortEntity} podczas szybkiego codziennego sprzątania?`,
                `W jaki sposób wykończyć czyszczenie za pomocą ${shortEntity} bez konieczności spłukiwania wodą?`
            ));
        } else {
            questions.push(pickVariant(
                `Jak prawidłowo aplikować i zmywać ${catInfo.labelPl} ${shortEntity}, aby usunąć zabrudzenia oraz osady bez zacieków?`,
                `Czy po aplikacji preparatu ${shortEntity} wystarczy przetrzeć powierzchnię wilgotną ściereczką i wytrzeć do sucha?`,
                `Jak nanosić środek ${shortEntity} na pionowe i poziome powierzchnie zmywalne zgodnie z etykietą?`,
                `Jaka kolejność nanoszenia i spłukiwania środka ${shortEntity} daje najlepszy efekt bez smug?`
            ));
        }

        questions.push(pickVariant(
            `Jakie składniki aktywne odpowiadają za działanie formuły ${shortEntity} i jak wydajne jest opakowanie${capacity ? ` ${capacity}` : ''}?`,
            `Które związki czynne w składzie ${shortEntity} budują siłę czyszczącą oraz na jak długo wystarcza pojemność${capacity ? ` ${capacity}` : ''}?`,
            `Co odpowiada za rozpuszczanie brudu w preparacie ${shortEntity} i jaka jest praktyczna wydajność opakowania${capacity ? ` ${capacity}` : ''}?`,
            `Jak przechowywać opakowanie ${shortEntity}${capacity ? ` ${capacity}` : ''} i jakie kluczowe składniki aktywne pracują podczas czyszczenia?`
        ));
    } else if (catInfo.group === 'ORAL_CARE') {
        questions.push(pickVariant(
            `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} wspiera codzienną higienę jamy ustnej i uczucie czystości zębów?`,
            `Jakie korzyści w porannej i wieczornej higienie jamy ustnej zapewnia ${catInfo.labelPl} ${shortEntity}?`,
            `Co wyróżnia stosowanie ${shortEntity} przy codziennym dbaniu o czystość zębów i świeży oddech?`,
            `Jakie funkcje higieniczne spełnia ${catInfo.labelPl} ${shortEntity} w codziennej pielęgnacji jamy ustnej?`
        ));
        questions.push(pickVariant(
            `Jak prawidłowo stosować ${catInfo.labelPl} ${shortEntity} podczas codziennego mycia zębów, aby zadbać o dziąsła i świeży oddech?`,
            `Na jaki czas i sposób aplikacji zwrócić uwagę przy używaniu ${shortEntity} w rutynie higienicznej?`,
            `Jak włączyć ${catInfo.labelPl} ${shortEntity} do codziennej higieny jamy ustnej, aby skutecznie usuwać osad nazębny?`,
            `W jaki sposób aplikować produkt ${shortEntity} rano i wieczorem zgodnie z zaleceniem producenta?`
        ));
        questions.push(pickVariant(
            `Dla kogo przeznaczony jest ${catInfo.labelPl} ${shortEntity} i czy sprawdza się przy wrażliwych zębach oraz dziąsłach?`,
            `Kto szczególnie skorzysta z parametrów użytkowych ${shortEntity} w codziennej higienie jamy ustnej?`,
            `Czy ${catInfo.labelPl} ${shortEntity} nadaje się do delikatnej linii dziąseł i codziennego szczotkowania?`,
            `Jakie właściwości z etykiety ${shortEntity} decydują o dopasowaniu do potrzeb użytkownika?`
        ));
        questions.push(pickVariant(
            `Na jak długo wystarcza opakowanie ${shortEntity}${capacity ? ` ${capacity}` : ''} przy regularnym stosowaniu rano i wieczorem?`,
            `Jak wygląda wydajność ${shortEntity}${capacity ? ` ${capacity}` : ''} i jakie składniki aktywne wspierają higienę jamy ustnej?`,
            `Jak przechowywać ${catInfo.labelPl} ${shortEntity}${capacity ? ` ${capacity}` : ''} po otwarciu, aby zachować higienę i właściwości użytkowe?`,
            `Co zyskujesz pod względem wydajności w opakowaniu ${shortEntity}${capacity ? ` ${capacity}` : ''} przy regularnym używaniu?`
        ));
    } else {
        questions.push(pickVariant(
            `Jaki ${originPrefix}${catInfo.labelPl}${heroSuffix} sprawdza się w codziennym myciu i pielęgnacji${scentPhrase ? ` ${scentPhrase}` : ''}?`,
            `Który ${originPrefix}${catInfo.labelPl}${heroSuffix} oczyszcza skórę w codziennej pielęgnacji i wyróżnia się profilem${scentPhrase ? ` ${scentPhrase}` : ' łagodnym dla naskórka'}?`,
            `Dlaczego ${catInfo.labelPl} ${shortEntity} sprawdza się pod prysznicem lub w pielęgnacji dłoni na co dzień?`,
            `Jakie właściwości pielęgnacyjne i odczucia na skórze oferuje ${catInfo.labelPl} ${shortEntity} przy regularnym stosowaniu?`
        ));
        questions.push(pickVariant(
            `Jak prawidłowo stosować ${catInfo.labelPl} ${shortEntity} podczas codziennej kąpieli lub pielęgnacji, aby zachować komfort naskórka?`,
            `W jaki sposób aplikować ${catInfo.labelPl} ${shortEntity} na wilgotną skórę i jak dokładnie go spłukać po umyciu?`,
            `Jaka ilość ${shortEntity} wystarcza na jedno mycie, aby uzyskać miękką pianę i komfort skóry?`,
            `Jak wpleść ${catInfo.labelPl} ${shortEntity} w codzienny rytuał pielęgnacyjny zgodnie z zaleceniem na etykiecie?`
        ));
        if (catInfo.key === 'deodorant') {
            questions.push(pickVariant(
                `Czy dezodorant ${shortEntity} ${hasAluminum ? 'zawiera sole glinu (aluminium)' : 'ma formułę bez soli aluminium'} i czy pozostawia ślady na ubraniach?`,
                `Jak formuła dezodorantu ${shortEntity} zachowuje się na skórze oraz tekstyliach pod kątem komfortu noszenia?`,
                `Czy receptura dezodorantu ${shortEntity} ${hasAluminum ? 'z solami glinu' : 'bez soli aluminium'} szybko wysycha po aplikacji pod pachami?`,
                `Co warto wiedzieć o składzie i aplikacji dezodorantu ${shortEntity} przed założeniem ciemnej lub białej odzieży?`
            ));
        } else if (catInfo.key === 'talcum_powder') {
            questions.push(pickVariant(
                `Do jakiego typu skóry przeznaczony jest puder ${shortEntity} i jak bezpiecznie aplikować sypki talk mineralny po kąpieli?`,
                `Jak nakładać sypki puder pielęgnacyjny ${shortEntity} po osuszeniu skóry i na co uważać przy aplikacji blisko twarzy?`,
                `Czy talk mineralny ${shortEntity} sprawdza się do odświeżania i osuszania skóry po kąpieli?`,
                `Dla jakich partii ciała i jakiego rodzaju skóry przewidziano sypki talk kosmetyczny ${shortEntity}?`
            ));
        } else {
            questions.push(pickVariant(
                `Do jakiego typu skóry lub włosów najlepiej sprawdza się ${catInfo.labelPl} ${shortEntity} i czy nadaje się do codziennego użytku?`,
                `Czy formuła pielęgnacyjna ${shortEntity} może być używana każdego dnia przez domowników przy częstym myciu?`,
                `Dla jakiej skóry opracowano ${catInfo.labelPl} ${shortEntity} i czy zapewnia uczucie miękkości po spłukaniu?`,
                `Kto najlepiej wykorzysta właściwości oczyszczająco-kondycjonujące ${shortEntity} w codziennej rutynie?`
            ));
        }
        questions.push(pickVariant(
            `Jakie składniki kondycjonujące zawiera ${shortEntity} i na jak długo wystarcza opakowanie${capacity ? ` ${capacity}` : ''}?`,
            `Które składniki ze składu INCI w ${shortEntity} odpowiadają za komfort skóry oraz na ile użyć wystarcza${capacity ? ` ${capacity}` : ''}?`,
            `Jakie substancje myjące i nawilżające zastosowano w formule ${shortEntity} oraz jak wydajne jest opakowanie${capacity ? ` ${capacity}` : ''}?`,
            `Jak przechowywać opakowanie ${shortEntity}${capacity ? ` ${capacity}` : ''} i które składniki INCI wspierają kondycję naskórka?`
        ));
    }

    const secondPillarName = catInfo.group === 'LAUNDRY' || catInfo.group === 'ORAL_CARE' || catInfo.group === 'BODY_CARE' || catInfo.group === 'HAIR_CARE'
        ? 'HOW_TO_USAGE'
        : 'COMPATIBILITY_OBJECTION';
    const thirdPillarName = secondPillarName === 'HOW_TO_USAGE'
        ? 'COMPATIBILITY_OBJECTION'
        : 'HOW_TO_USAGE';

    const geoPillarPlan = [
        {
            pillar: 'DISCOVERY_NON_BRANDED',
            question_hint: questions[0],
            answer_directive: `Answer-First + pełna encja "${naturalName}" w 1. zdaniu + kluczowy mechanizm i konkret z etykiety z pogrubieniami <b>.`
        },
        {
            pillar: secondPillarName,
            question_hint: questions[1],
            answer_directive: `Answer-First + krótka naturalna encja "${shortEntity}" (bez powtarzania pełnego ciągu katalogowego z pojemnością) + twardy konkret z etykiety z <b>.`
        },
        {
            pillar: thirdPillarName,
            question_hint: questions[2],
            answer_directive: `Answer-First + krótka naturalna encja "${shortEntity}" + jednoznaczne rozstrzygnięcie/instrukcja z etykiety z <b>.`
        },
        {
            pillar: 'VALUE_AND_COMPOSITION',
            question_hint: questions[3],
            answer_directive: `Answer-First + encja "${shortEntity}"${capacity ? ` (${capacity})` : ''} + twarda wydajność z etykiety i realne składniki aktywne z a4 (bez konserwantów BIT/MIT i bez słów-straszaków §K) z <b>.`
        }
    ];

    return {
        detected_category_pl: catInfo.labelPl,
        detected_group: catInfo.group,
        natural_product_name: naturalName,
        entity_full: naturalName,
        entity_short: shortEntity,
        front_purpose_hint: frontPurpose || undefined,
        matched_google_signals: googleIntent.signals,
        google_autocomplete_queries: googleSuggestions,
        recommended_search_questions: questions,
        geo_pillar_plan: geoPillarPlan
    };
}

/**
 * Główna funkcja serwisowa (0 tokenów LLM):
 * Pobiera (lub odczytuje z lokalnego cache) realne zapytania z Google Autocomplete dla danej kategorii/marki
 * i buduje 4-filarowy blueprint pytań pod wyszukiwarkę Google, Allegro oraz boty zakupowe AI (GEO/AEO).
 */
async function harvestSearchIntentFaq({
    productName = '',
    brand = '',
    capacity = '',
    scent = '',
    category = '',
    isChemical = false,
    visionFeatures = {},
    features = {},
    inci = '',
    detergentComposition = '',
    countryOfOrigin = '',
    variantIndex = 0
} = {}) {
    const catInfo = detectCanonicalSearchCategory({ productName, category, visionFeatures, features, isChemical, inci, detergentComposition });
    const canonicalName = resolveCanonicalProductName({ productName, brand, capacity, visionFeatures, features });
    const naturalName = formatNaturalProductName(productName, brand, capacity, { canonicalName });
    const cleanBrand = String(brand || '').trim().toLowerCase();
    const cacheKey = `${cleanBrand || 'generic'}::${catInfo.key}`;

    const cache = loadSuggestCache();
    let googleSuggestions = [];

    const cachedEntry = cache[cacheKey];
    if (cachedEntry && Array.isArray(cachedEntry.suggestions) && (Date.now() - (cachedEntry.timestamp || 0) < CACHE_TTL_MS)) {
        googleSuggestions = cachedEntry.suggestions;
    } else {
        try {
            const seedQueries = [
                `czy ${catInfo.labelPl} `,
                `jak stosować ${catInfo.labelPl}`,
                `${catInfo.labelPl} który `
            ];
            if (cleanBrand && cleanBrand.length >= 2) {
                seedQueries.unshift(`czy ${cleanBrand} ${catInfo.labelPl.split(' ')[0]} `);
                seedQueries.push(`${cleanBrand} ${catInfo.labelPl.split(' ')[0]} `);
            }

            const results = await Promise.all(seedQueries.map(q => fetchGoogleAutocompleteSingle(q)));
            const flatRaw = results.flat();
            googleSuggestions = filterAndCleanGoogleSuggestions(flatRaw, brand);

            cache[cacheKey] = {
                timestamp: Date.now(),
                category_pl: catInfo.labelPl,
                suggestions: googleSuggestions
            };
            saveSuggestCache(cache);
        } catch (err) {
            console.warn('[GoogleSuggestFAQ] Fallback po błędzie sieci Google Suggest:', err.message);
            googleSuggestions = [];
        }
    }

    return buildFourPillarQuestions({
        catInfo,
        naturalName,
        brand,
        capacity,
        scent,
        visionFeatures,
        features,
        inci,
        detergentComposition,
        countryOfOrigin,
        googleSuggestions,
        variantIndex
    });
}

/**
 * Zbiera zakupowe frazy wyszukiwań klientów PL pod budowę tytułów Allegro SEO i Allegro Ads.
 * W trybie `offlineOnly` (lub DATA_SOURCE_MODE === 'fixture') nie wykonuje zapytań sieciowych i nie mutuje cache.
 */
async function harvestTitleKeywordSignals({
    productName = '',
    brand = '',
    category = '',
    scent = '',
    isChemical = false,
    visionFeatures = {},
    features = {},
    inci = '',
    detergentComposition = '',
    offlineOnly = false
} = {}) {
    const catInfo = detectCanonicalSearchCategory({
        productName,
        category,
        visionFeatures,
        features,
        isChemical,
        inci,
        detergentComposition
    });
    const cleanBrand = String(brand || '').trim();
    const cleanBrandLower = cleanBrand.toLowerCase();
    const isFixture = offlineOnly === true || process.env.DATA_SOURCE_MODE === 'fixture';

    let rawSuggestions = [];
    const cacheKey = `title::${cleanBrandLower || 'generic'}::${catInfo.key}`;
    const cache = loadSuggestCache();
    const cachedEntry = cache[cacheKey];

    if (cachedEntry && Array.isArray(cachedEntry.suggestions) && (Date.now() - (cachedEntry.timestamp || 0) < CACHE_TTL_MS)) {
        rawSuggestions = cachedEntry.suggestions;
    } else if (!isFixture) {
        try {
            const baseCat = catInfo.labelPl;
            const seedQueries = [
                `${baseCat} `,
                `${baseCat} do `
            ];
            if (cleanBrand.length >= 2) {
                seedQueries.push(`${cleanBrand} ${baseCat.split(' ')[0]} `);
            }
            const results = await Promise.all(seedQueries.map(q => fetchGoogleAutocompleteSingle(q)));
            rawSuggestions = filterAndCleanGoogleSuggestions(results.flat(), cleanBrand);
            cache[cacheKey] = {
                timestamp: Date.now(),
                category_pl: catInfo.labelPl,
                suggestions: rawSuggestions
            };
            saveSuggestCache(cache);
        } catch (err) {
            console.warn('[GoogleSuggestTitle] Fallback offline po błędzie sieci:', err.message);
            rawSuggestions = [];
        }
    }

    const phraseSet = new Set();
    const addSafePhrase = (val) => {
        const s = sanitizeOfferTitle(String(val || '').trim()).toLowerCase();
        if (!s || s.length < 4 || s.length > 45) return;
        if (PROHIBITED_SUGGEST_TERMS_REGEX.test(s)) return;
        if (/\b(?:opinie|cena|skład|forum|rossmann|biedronka|lidl|hebe|allegro|ceneo|olx)\b/i.test(s)) return;
        phraseSet.add(s);
    };

    addSafePhrase(catInfo.labelPl);
    if (catInfo.key === 'descaler') {
        addSafePhrase('odkamieniacz do łazienki');
        addSafePhrase('odkamieniacz do kabin i armatury');
    } else if (catInfo.key === 'bathroom_cleaner') {
        addSafePhrase('płyn do czyszczenia łazienki');
        addSafePhrase('spray do armatury i ceramiki');
    } else if (catInfo.key === 'fabric_softener') {
        addSafePhrase('płyn do płukania tkanin');
        addSafePhrase('koncentrat do płukania ubrań');
    } else if (catInfo.key === 'soap') {
        addSafePhrase('mydło w płynie do rąk');
    } else if (catInfo.key === 'shower_gel') {
        addSafePhrase('żel pod prysznic do ciała');
    }

    const cleanScentStr = String(scent || visionFeatures?.['Zapach'] || features?.['Zapach'] || '').replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (cleanScentStr && !/^(?:brak|neutralny|bezzapachowy|classic|classico)$/i.test(cleanScentStr)) {
        addSafePhrase(formatPolishScentPhrase(cleanScentStr));
    }

    for (const s of rawSuggestions) {
        addSafePhrase(s);
    }

    return {
        category_key: catInfo.key,
        category_pl: catInfo.labelPl,
        group: catInfo.group,
        suggested_phrases: [...phraseSet].slice(0, 8),
        source: rawSuggestions.length > 0 ? 'google_suggest_cache_or_live' : 'offline_canonical_taxonomy'
    };
}

module.exports = {
    detectCanonicalSearchCategory,
    formatNaturalProductName,
    formatPolishScentPhrase,
    filterAndCleanGoogleSuggestions,
    buildShortProductEntity,
    extractGeoFeatureHints,
    matchSafeGoogleIntentSignals,
    buildFourPillarQuestions,
    harvestSearchIntentFaq,
    harvestTitleKeywordSignals
};

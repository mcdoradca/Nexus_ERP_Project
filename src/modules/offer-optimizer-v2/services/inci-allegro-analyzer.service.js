function normalizeTokenKey(str = '') {
    return String(str || '')
        .toLowerCase()
        .replace(/ł/g, 'l')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const INCI_TRUNCATION_REGEX = /(?:\.\.\.|…|\bitd\.?\b|\betc\.?\b|nieczytel)/i;
const DETERGENT_EC648_REGEX = /(?:\d+\s*%?\s*[-–]\s*\d+\s*%|<\s*\d+(?:[.,]\d+)?\s*%|>\s*\d+(?:[.,]\d+)?\s*%|\b(?:anionic|non-?ionic|amphoteric|cationic)\s+surfactants\b|\b(?:polycarboxylat|phosphonat|zeolit)\w*|\b(?:oxygen|chlorine)-based\s+bleaching\s+agents\b|\boptical\s+brighteners?\b|środki\s+powierzchniowo\s+czynne|związki\s+wybielające|\btensioattivi\b|sodium\s+hypochlorite)/i;

const FATTY_ACID_REGEX = /\b(?:stearic\s+acid|palmitic\s+acid|myristic\s+acid|lauric\s+acid|coconut\s+acid|oleic\s+acid)\b/i;
const SAPONIFYING_BASE_REGEX = /\b(?:triethanolamine|potassium\s+hydroxide|sodium\s+hydroxide|aminomethyl\s+propanol)\b/i;
const SOAP_SALTS_REGEX = /(?:(?:sodium|potassium|tea)[\s-]+(?:cocoate|palmate|palm\s+kernelate|tallowate|olivate|stearate|palmitate|myristate|laurate|castorate)|\bsoap\b)/i;
const ANIMAL_INCI_REGEX = /\b(?:cera\s+alba|beeswax|lanolin|mel|honey|collagen|elastin|keratin|silk|serica|lac|milk|caprae\s+lac|carmine|ci\s*75470|tallow|sodium\s+tallowate|shellac|propolis|royal\s+jelly|snail\s+secretion|mucin|chitosan|guanine|caviar|squalene)\b/i;

/**
 * Checks whether an INCI string represents a complete cosmetic ingredient declaration
 * under Reg. EC 1223/2009 (at least 4 listed ingredients, not truncated, not an EC 648/2004 detergent bracket list).
 */
function isCompleteCosmeticInci(inciText = '') {
    if (!inciText || typeof inciText !== 'string') return false;
    const trimmed = inciText.trim();
    if (!trimmed) return false;
    if (INCI_TRUNCATION_REGEX.test(trimmed)) return false;
    if (DETERGENT_EC648_REGEX.test(trimmed)) return false;

    const tokens = trimmed
        .split(/[,;\n]+/)
        .map(t => t.trim())
        .filter(Boolean);
    return tokens.length >= 4;
}

/**
 * Detects shaving-foam / cream formulas where fatty acids react with an alkaline base to form soap in situ.
 */
function hasInSituSoapFormation(inciLower = '') {
    if (!inciLower) return false;
    return FATTY_ACID_REGEX.test(inciLower) && SAPONIFYING_BASE_REGEX.test(inciLower);
}

const FREE_FROM_RULES = [
    {
        option: 'alkoholu',
        cechOption: 'bez alkoholu',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+alkoholu|nie\s+zawiera\s+alkoholu|alcohol\s*-?\s*free|senza\s+alcool|0%\s+alkoholu)\b/i,
        // Ultra-conservative: ANY *alcohol* token in INCI (including Benzyl/Cetearyl Alcohol) blocks free-of-alcohol
        presentInInci: (inciLower) => /\b[a-z]*alcohol[a-z]*\b|\b(?:ethanol|methanol|propanol|isopropanol|sd\s+alcohol)\b/i.test(inciLower)
    },
    {
        option: 'aluminium',
        cechOption: 'bez aluminium',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+soli\s+aluminium|bez\s+aluminium|aluminium\s*-?\s*free|0%\s+aluminium)\b/i,
        presentInInci: (inciLower) => /(?:\balumin(?:i)?um\b|\balumina\b|potassium\s+alum|ammonium\s+alum)/i.test(inciLower)
    },
    {
        option: 'amoniaku',
        cechOption: 'bez amoniaku',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+amoniaku|senza\s+ammoniaca|ammonia\s*-?\s*free)\b/i,
        presentInInci: (inciLower) => /(?:\bammonia\b|ammonium\s+hydroxide|ammonium\s+carbonate|ammonium\s+bicarbonate)/i.test(inciLower)
    },
    {
        option: 'barwników',
        cechOption: 'bez barwników',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+barwnik[oó]w|dye\s*-?\s*free|senza\s+coloranti)\b/i,
        presentInInci: (inciLower) => /(?:\bci\s*\d{4,6}\b|colorant|caramel|\b(?:acid|basic|hc|direct|solvent|pigment)\s+(?:red|blue|yellow|violet|orange|green|brown|black)\b|ultramarines|iron\s+oxides|chromium\s+oxide|ferric\s+ferrocyanide|\bmica\b|titanium\s+dioxide)/i.test(inciLower)
    },
    {
        option: 'fosforanów',
        cechOption: 'bez fosforanów',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+fosforan[oó]w|senza\s+fosfati|phosphate\s*-?\s*free)\b/i,
        presentInInci: (inciLower) => /(?:phosphate\b|phosphonate|phosphoric|triphosphate|pyrophosphate|metaphosphate)/i.test(inciLower)
    },
    {
        option: 'mydła',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+mydła|soap\s*-?\s*free|senza\s+sapone)\b/i,
        presentInInci: (inciLower, ctx = {}) => {
            if (SOAP_SALTS_REGEX.test(inciLower) || hasInSituSoapFormation(inciLower)) {
                return true;
            }
            const contextStr = `${ctx.productName || ''} ${ctx.categoryName || ''}`;
            const mentionsSoapInProduct = /\b(?:mydł[oa]|sapone|soap)\b/i.test(contextStr);
            const explicitSoapFree = /\b(?:bez\s+mydła|soap\s*-?\s*free|senza\s+sapone)\b/i.test(ctx.labelClaimsText || '');
            return Boolean(mentionsSoapInProduct && !explicitSoapFree);
        }
    },
    {
        option: 'olejów mineralnych',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+olej[oó]w\s+mineralnych|mineral\s+oil\s*-?\s*free|senza\s+oli\s+minerali)\b/i,
        presentInInci: (inciLower) => /(?:paraffinum\s+liquidum|mineral\s+oil|petrolatum|vaseline|isoparaffin|cera\s+microcristallina|microcrystalline\s+wax|ozokerite|ceresin|hydrogenated\s+polyisobutene|synthetic\s+wax)/i.test(inciLower)
    },
    {
        option: 'parabenów',
        cechOption: 'bez parabenów',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+paraben[oó]w|paraben\s*-?\s*free|senza\s+parabeni)\b/i,
        presentInInci: (inciLower) => /paraben\b/i.test(inciLower)
    },
    {
        option: 'parafiny',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+parafiny|senza\s+paraffina|paraffin\s*-?\s*free)\b/i,
        presentInInci: (inciLower) => /(?:paraffin|paraffinum|petrolatum|isoparaffin|cera\s+microcristallina|ozokerite|ceresin)/i.test(inciLower)
    },
    {
        option: 'PEG',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+peg|peg\s*-?\s*free|senza\s+peg)\b/i,
        // Ultra-conservative: blocks PEG when explicit PEG-*, Polysorbate, Poloxamer, or *-eth-* ethoxylates are present
        presentInInci: (inciLower) => /(?:\bpeg(?:-\d+|\b)|polyethylene\s+glycol|polysorbate|\bpoloxamer\b|\b(?:laur|cetear|stear|ol|cet|myr|behen|tridec|pareth|isocet|dec|glycer)eth-\d+|ethoxylated)/i.test(inciLower)
    },
    {
        option: 'PPG',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+ppg|ppg\s*-?\s*free|senza\s+ppg)\b/i,
        presentInInci: (inciLower) => /(?:\bppg(?:-\d+|\b)|polypropylene\s+glycol|\bpoloxamer\b|propoxylated)/i.test(inciLower)
    },
    {
        option: 'siarczanów',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+siarczan[oó]w|sulfate\s*-?\s*free|senza\s+solfati)\b/i,
        presentInInci: (inciLower) => /(?:\bsulfat(?:e|es)\b|\bsulphat(?:e|es)\b|lauryl\s+sulfate|laureth\s+sulfate|coco-?sulfate)/i.test(inciLower)
    },
    {
        option: 'silikonów',
        cechOption: 'bez silikonów',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+silikon[oó]w|silicone\s*-?\s*free|senza\s+siliconi)\b/i,
        presentInInci: (inciLower) => /(?:dimethicone|methicone|siloxane|cyclopentasiloxane|cyclohexasiloxane|cyclomethicone|amodimethicone|simethicone|dimethiconol|polysilicone|silsesquioxane|trimethicone|\bsilicone\b)/i.test(inciLower)
    },
    {
        option: 'składników pochodzenia zwierzęcego',
        cechOption: null,
        explicitOnly: true,
        labelRegex: /\b(?:wegańsk[aieą]?|vegan|bez\s+składników\s+pochodzenia\s+zwierzęcego|100%\s*vegan)\b/i,
        presentInInci: (inciLower) => ANIMAL_INCI_REGEX.test(inciLower)
    },
    {
        option: 'SLES',
        cechOption: 'bez SLES',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+sles|sles\s*-?\s*free|senza\s+sles)\b/i,
        presentInInci: (inciLower) => /(?:sodium|ammonium|magnesium)[\s-]+(?:laureth|myreth)\s+sulfate/i.test(inciLower)
    },
    {
        option: 'SLS',
        cechOption: 'bez SLS',
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+sls|sls\s*-?\s*free|senza\s+sls)\b/i,
        presentInInci: (inciLower) => /(?:sodium|ammonium|magnesium|tea)[\s-]+lauryl\s+sulfate/i.test(inciLower)
    },
    {
        option: 'soli',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+soli|salt\s*-?\s*free|senza\s+sale)\b/i,
        presentInInci: (inciLower) => /(?:sodium\s+chloride|maris\s+sal|sea\s+salt|potassium\s+chloride|magnesium\s+chloride|magnesium\s+sulfate)/i.test(inciLower)
    },
    {
        option: 'substancji zapachowych',
        cechOption: null,
        explicitOnly: false,
        labelRegex: /\b(?:bez\s+kompozycji\s+zapachowej|bez\s+substancji\s+zapachowych|bezzapachow[yae]|fragrance\s*-?\s*free|senza\s+profumo)\b/i,
        presentInInci: (inciLower) => /(?:\bparfum\b|\bfragrance\b|\baroma\b|\blinalool\b|\blimonene\b|\bgeraniol\b|\bcitronellol\b|\bcoumarin\b|\beugenol\b|\bcitral\b|benzyl\s+salicylate|hexyl\s+cinnamal|\bmenthol\b|\beucalyptol\b|\bcamphor\b|essential\s+oil|leaf\s+oil|flower\s+oil|peel\s+oil)/i.test(inciLower)
    },
    // Cechy dodatkowe-only explicit rules
    {
        option: null,
        cechOption: 'bez chloru',
        explicitOnly: true,
        labelRegex: /\b(?:bez\s+chloru|nie\s+zawiera\s+chloru|senza\s+cloro|chlorine\s*-?\s*free)\b/i,
        presentInInci: (inciLower) => /(?:sodium\s+hypochlorite|troclosene|hypochlorite|chlorine)/i.test(inciLower)
    },
    {
        option: null,
        cechOption: 'bez fluoru',
        explicitOnly: true,
        labelRegex: /\b(?:bez\s+fluoru|fluoride\s*-?\s*free|senza\s+fluoro)\b/i,
        presentInInci: (inciLower) => /(?:fluoride|stannous\s+fluoride|sodium\s+monofluorophosphate)/i.test(inciLower)
    }
];

// Positive botanical/active mapping ordered by distinctiveness; ubiquitous "gliceryna" intentionally last
const CONTAINS_INGREDIENT_RULES = [
    { regex: /aloe\s+barbadensis/i, label: 'aloes' },
    { regex: /argania\s+spinosa/i, label: 'olej arganowy' },
    { regex: /butyrospermum\s+parkii/i, label: 'masło shea' },
    { regex: /avena\s+sativa/i, label: 'płatki owsiane' },
    { regex: /chamomilla\s+recutita|\bbisabolol\b/i, label: 'rumianek' },
    { regex: /lavandula\s+(?:angustifolia|hybrida|officinalis)/i, label: 'lawenda' },
    { regex: /rosa\s+(?:damascena|canina|centifolia|gallica)/i, label: 'róża' },
    { regex: /eucalyptus\s+globulus|\beucalyptol\b/i, label: 'eukaliptus' },
    { regex: /\bmenthol\b|mentha\s+piperita/i, label: 'mentol' },
    { regex: /camellia\s+sinensis/i, label: 'zielona herbata' },
    { regex: /macadamia\s+ternifolia/i, label: 'olej makadamia' },
    { regex: /prunus\s+amygdalus\s+dulcis/i, label: 'olej ze słodkich migdałów' },
    { regex: /cocos\s+nucifera/i, label: 'olej kokosowy' },
    { regex: /olea\s+europaea/i, label: 'oliwa z oliwek' },
    { regex: /\bmel\b|\bhoney\b/i, label: 'miód' },
    { regex: /charcoal\s+powder|\bcharcoal\b/i, label: 'węgiel' },
    { regex: /\b(?:kaolin|bentonite|montmorillonite|illite)\b/i, label: 'glinka' },
    { regex: /caprae\s+lac/i, label: 'kozie mleko' },
    { regex: /hydrolyzed\s+silk|\bserica\b|\bsilk\b/i, label: 'jedwab' },
    { regex: /\bgossypium\b/i, label: 'bawełna' },
    { regex: /linum\s+usitatissimum/i, label: 'len' },
    { regex: /\b(?:algae|laminaria|spirulina|chlorella)\b/i, label: 'algi' },
    { regex: /saponaria\s+officinalis/i, label: 'mydlnica lekarska' },
    { regex: /\bsulfur\b/i, label: 'siarka' },
    { regex: /maris\s+sal|sea\s+salt/i, label: 'sól morska' },
    { regex: /sodium\s+hyaluronate|hyaluronic\s+acid/i, label: 'kwas hialuronowy' },
    { regex: /\bpanthenol\b/i, label: 'pantenol' },
    { regex: /\bniacinamide\b/i, label: 'niacynamid' },
    { regex: /tocopherol|tocopheryl\s+acetate/i, label: 'witamina E' },
    { regex: /ascorbic\s+acid|sodium\s+ascorbyl\s+phosphate/i, label: 'witamina C' },
    { regex: /salicylic\s+acid/i, label: 'kwas salicylowy' },
    { regex: /\burea\b/i, label: 'mocznik' },
    { regex: /\ballantoin\b/i, label: 'alantoina' },
    { regex: /\bceramide\b/i, label: 'ceramidy' },
    { regex: /\bglycerin\b/i, label: 'gliceryna' }
];

function pushUnique(arr, val) {
    if (!val) return;
    const norm = normalizeTokenKey(val);
    if (!norm) return;
    if (!arr.some(item => normalizeTokenKey(item) === norm)) {
        arr.push(val);
    }
}

/**
 * Deterministic INCI analyzer for Allegro multi-select & dictionary parameters
 * ("Produkt nie zawiera", "Produkt zawiera", "Szczególne składniki", "Cechy dodatkowe").
 */
function analyzeInciForAllegroParams({
    inciText = '',
    labelClaimsText = '',
    productName = '',
    categoryName = ''
} = {}) {
    const rawInci = String(inciText || '').trim();
    const inciLower = rawInci.toLowerCase();
    const claimsSource = `${labelClaimsText || ''} ${productName || ''}`.trim();
    const isCompleteCosmetic = isCompleteCosmeticInci(rawInci);

    const ctx = { productName, categoryName, labelClaimsText: claimsSource };
    const freeFromOptions = [];
    const freeFromCechyOptions = [];
    const blockedFreeFromOptions = new Set();

    for (const rule of FREE_FROM_RULES) {
        const isPresent = inciLower ? Boolean(rule.presentInInci(inciLower, ctx)) : false;
        if (isPresent) {
            if (rule.option) blockedFreeFromOptions.add(normalizeTokenKey(rule.option));
            if (rule.cechOption) blockedFreeFromOptions.add(normalizeTokenKey(rule.cechOption));
            continue;
        }

        const hasExplicitClaim = Boolean(claimsSource && rule.labelRegex.test(claimsSource));
        const shouldDeduceFromInci = isCompleteCosmetic && !rule.explicitOnly;

        if (hasExplicitClaim || shouldDeduceFromInci) {
            if (rule.option) pushUnique(freeFromOptions, rule.option);
            if (rule.cechOption) pushUnique(freeFromCechyOptions, rule.cechOption);
        }
    }

    const containsOptions = [];
    if (inciLower) {
        for (const rule of CONTAINS_INGREDIENT_RULES) {
            if (rule.regex.test(inciLower)) {
                pushUnique(containsOptions, rule.label);
            }
        }
    }

    return {
        isCompleteCosmetic,
        freeFromOptions,
        blockedFreeFromOptions,
        freeFromCechyOptions,
        containsOptions
    };
}

/**
 * Removes placeholder values ("nie dotyczy") when real tokens exist and scrubs
 * any token whose chemical absence claim is contradicted by INCI or context.
 */
function filterContradictoryFreeFromTokens(tokensOrString = [], context = {}) {
    const rawList = Array.isArray(tokensOrString)
        ? tokensOrString
        : String(tokensOrString || '').split(/[,;|]+/);

    const { blockedFreeFromOptions } = analyzeInciForAllegroParams(context);
    const cleaned = [];

    for (const rawTok of rawList) {
        const trimmed = String(rawTok || '').trim();
        if (!trimmed) continue;
        const norm = normalizeTokenKey(trimmed);
        if (!norm || norm === 'nie dotyczy' || norm === 'brak') continue;
        if (blockedFreeFromOptions.has(norm)) continue;
        pushUnique(cleaned, trimmed);
    }

    return cleaned;
}

module.exports = {
    isCompleteCosmeticInci,
    hasInSituSoapFormation,
    analyzeInciForAllegroParams,
    filterContradictoryFreeFromTokens
};

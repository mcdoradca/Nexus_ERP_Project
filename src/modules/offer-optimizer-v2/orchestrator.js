const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const aiWrapper = require('./ai.wrapper');
const { ean_checksum, route_chemical, validate_eu_responsible_person, gate_ingredients, hasBannedLilial } = require('./validators');
const { FORBIDDEN_SOURCES, DATA_SOURCE_MODE } = require('./config/nodes.config');
const baselinkerExtract = require('./baselinker.extract.js');
const { normalizeIngredientName, normalizeInciToLegalEnglish, stripRawInciFooterFromSection3, stripMarketingScareAndFillerBulletsFromSection3 } = require('./normalization.js');
const ragService = require('./knowledge.rag.service.js');
const { validate_html_whitelist, scan_medical_claims_lexical, scan_biocidal_claims_lexical, scan_stopwords, scan_allegro_implicit_risks, emoji_structure_check, normalize_aeo_faq_labels, aeo_faq_check, validate_section2_geo_quality, validate_section5_compliance, validate_section6_compliance, validate_section3_ingredients_closed_world, validate_domain_and_chemical_logic, validate_section1_above_the_fold } = require('./validators');
const prisma = require('../../core/prisma');
const visionExtractorService = require('./vision-extractor.service');
const brandResponsibleService = require('./brand.responsible.service');
const deterministicEngine = require('./services/deterministic-pipeline.engine');
const googleSuggestFaqService = require('./services/google-suggest-faq.service');
const titleOptimizer = require('./services/title-optimizer.service');
const { classifyProductPhysicalForm } = require('./services/product-form.classifier');
const { mapPackagingFeaturesToAllegroSchema } = require('./services/allegro-param-automapper.service');
const { sanitizeLabelHighlights } = require('./services/allegro-compliance.policy');
const {
    isGenericCategoryWordNotLine,
    resolveLabelPhysicalForm,
    normalizeFabricSoftenerTerminology,
    isFabricSoftenerProduct,
    validateDosageYieldMath,
    extractLabelEvidenceSubsets,
    collectBackLabelImagesFromFeatures
} = require('./services/label-truth.helpers');
const gpsrSafetyService = require('./services/gpsr.safety.service');
const {
    resolveWorkspaceContentProfile,
    loadSiblingPackagingFactsForEan,
    loadSiblingCopyFingerprints,
    evaluateCrossWorkspaceDuplication
} = require('../../services/workspaceContentProfile.service');

const PHASE_1_GROUNDING = 'PHASE_1_GROUNDING';
const PHASE_2_LEGAL = 'PHASE_2_LEGAL';
const PHASE_3_CREATION = 'PHASE_3_CREATION';
const PHASE_4_AUDIT = 'PHASE_4_AUDIT';

const WRITE_BACK_ENABLED = false;

const safeStringify = (obj) => {
    const seen = new WeakSet();
    const str = JSON.stringify(obj, (key, value) => {
        if (typeof value === 'object' && value !== null) {
            if (seen.has(value)) return "[Circular]";
            seen.add(value);
        }
        return value;
    }, 2);
    if (str && str.length > 50000) {
        return JSON.stringify({
            _sys: "TRUNCATED_PAYLOAD",
            message: "Payload exceeded 50000 chars and was truncated to protect Socket.IO limit.",
            originalSize: str.length
        }, null, 2);
    }
    return str;
};

const traceInci = (ean, step, data) => {
    try {
        const logDir = path.join(__dirname, 'logs');
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
        const filePath = path.join(logDir, `INCI_TRACE_${ean}.log`);
        const time = new Date().toISOString();
        const strData = typeof data === 'object' ? safeStringify(data) : data;
        const msg = `[${time}] [${step}]\n${strData}\n\n`;
        fs.appendFileSync(filePath, msg, 'utf8');
        
        // WYŚWIETLANIE NA FRONTENDZIE UŻYTKOWNIKA (Złapie to globalny hook console.log i prześle przez WebSockety)
        console.log(`\n\n=== 🕵️ INCI TRACE [${step}] ===\n${strData}\n==================================\n`);
    } catch(e) {
        console.error("Blad traceInci", e);
    }
};

const traceNode = (nodeId, gtin, step, data) => {
    try {
        const logDir = path.join(__dirname, 'logs', 'nodes_trace');
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
        const filePath = path.join(logDir, `Node_${nodeId}_Execution_Trace_${gtin}.log`);
        const time = new Date().toISOString();
        const strData = typeof data === 'object' ? safeStringify(data) : data;
        const msg = `[${time}] [${step}]\n${strData}\n\n`;
        fs.appendFileSync(filePath, msg, 'utf8');
        
        // WYŚWIETLANIE NA FRONTENDZIE UŻYTKOWNIKA (Przez hook console.log -> WebSocket)
        console.log(`\n\n=== 🕵️ NODE TRACE [${step}] ===\n${strData}\n==================================\n`);
    } catch(e) {
        console.error("Blad traceNode", e.message);
    }
};

const normalizeTags = (htmlStr) => {
    if (!htmlStr) return htmlStr;
    return htmlStr.replace(/<(\d)/g, '< $1')
                  .replace(/<b>/g, '<strong>').replace(/<\/b>/g, '</strong>')
                  .replace(/<i>/g, '<em>').replace(/<\/i>/g, '</em>');
};

const sanitizeSection5Html = (htmlStr, pimData = {}) => {
    if (!htmlStr || typeof htmlStr !== 'string') return htmlStr;
    let res = htmlStr;

    // 1. BEZWZGLĘDNY ZAKAZ ZNAKU CE DLA KOSMETYKÓW I CHEMII GOSPODARCZEJ (Rozp. 1223/2009 & 765/2008):
    // Znak CE dotyczy wyrobów medycznych MDR (2017/745), zabawek, elektroniki itp.
    // Kosmetyki i chemia gospodarcza NIE posiadają i nie mogą posiadać oznaczenia CE.
    const isMedicalDevice = pimData?.is_medical_device === true ||
                            pimData?.medical_device === true ||
                            /\b(?:wyr[oó]b\s+medyczny|medical\s+device)\b/i.test(JSON.stringify(pimData || {}));

    if (!isMedicalDevice) {
        // Usuń cały punkt <li>, jeśli jedynym certyfikatem jest CE (np. "Certyfikaty: CE", "Certyfikat: Oznakowanie CE", "Certyfikaty: <b>CE</b>")
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Certyfikat(?:y)?:?\s*(?:<\/b>|<\/strong>)?\s*(?:<b>|<strong>)?\s*(?:Oznakowanie\s+)?CE\b\s*(?:<\/b>|<\/strong>)?\s*<\/li>/gi, '');

        // Jeśli w liście certyfikatów CE występuje obok innych certyfikatów (np. "ECOCERT, CE" lub "CE, Vegan"), wytnij wyłącznie samo "CE"
        res = res.replace(/(<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Certyfikat(?:y)?:?\s*(?:<\/b>|<\/strong>)?[\s\S]*?)(?:,\s*CE\b|\bCE\s*,\s*)/gi, '$1');
    }

    // 2. RYGOR FIZYKOCHEMICZNY PARAMETRU pH (Definicja: pH = -log[H3O+] w roztworze wodnym):
    // Odczyn pH istnieje wyłącznie w obecności wolnej fazy wodnej.
    // Czyste pudry mineralne (talk w proszku), pudry sypkie/prasowane, cienie do powiek, artykuły stałe (szczoteczki, nici), czyste oleje bezwodne fizykochemicznie NIE POSIADAJĄ pH.
    const isAnhydrousOrArticle = classifyProductPhysicalForm({
        productName: pimData?.product_name || pimData?.name,
        name: pimData?.name || pimData?.product_name,
        category: pimData?.category,
        postac: pimData?.postac || pimData?.features?.['Postać'],
        packaging: pimData?.features?.['Opakowanie'],
        features: pimData?.features || {},
        visionFeatures: pimData?.vision_features || pimData?.visionFeatures || {},
        rawText: htmlStr
    }).isAnhydrousOrArticle;

    if (isAnhydrousOrArticle) {
        // Dla wyrobów bezwodnych / pudrów / artykułów usuwamy CAŁY punkt <li> z pH bez względu na treść
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*pH:?\s*(?:<\/b>|<\/strong>)?[\s\S]*?<\/li>/gi, '');
    } else {
        // Dla pozostałych wyrobów: usuwamy marketingowy bełkot niemający wartości liczbowej (np. "pH: Zbilansowane", "pH: Neutralne", "pH: Odpowiednie", "pH: Brak danych")
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*pH:?\s*(?:<\/b>|<\/strong>)?\s*(?:<b>|<strong>)?\s*(?:zbilansowane|neutralne|fizjologiczne|odpowiednie|w[lł]a[sś]ciwe|optymalne|przyjazne|brak\s+danych|null)\s*(?:<\/b>|<\/strong>)?\s*<\/li>/gi, '');
    }

    // 3. OCHRONA I UZUPEŁNIENIE PODMIOTU WYTWÓRCZEGO (GPSR / Specyfikacja Techniczna):
    // Eliminacja placeholderów typu "nieznany producent" / "brak danych" i zastąpienie podmiotem odpowiedzialnym z GPSR lub marką.
    const isInvalidProducerVal = (v) => !v || /^(?:null|undefined|brak|brak\s+danych|nieznany|nieznany\s+producent|unknown|n\/a|-)$/i.test(String(v).trim());
    const validManufacturerCandidates = [
        pimData?.manufacturer,
        pimData?.producer,
        pimData?.eu_responsible_person?.name,
        pimData?.brand
    ].filter(v => typeof v === 'string' && !isInvalidProducerVal(v));
    const manufacturerName = validManufacturerCandidates[0] || '';

    // Usuń lub podmień <li ...>Producent: nieznany producent</li>
    res = res.replace(/(<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Producent:?\s*(?:<\/b>|<\/strong>)?\s*)(?:nieznany(?:\s+producent)?|brak(?:\s+danych)?|unknown|n\/a|null|undefined|-)\s*(<\/li>)/gi, (full, prefix, suffix) => {
        return manufacturerName ? `${prefix}${manufacturerName.trim()}${suffix}` : '';
    });

    // Usuń ogólnikowe wypełniacze Wydajności deklarowanej pozbawione twardych liczb (np. "Długi czas użytkowania")
    res = res.replace(/<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Wydajność(?:\s+deklarowana)?:?\s*(?:<\/b>|<\/strong>)?\s*([^<\d]+)<\/li>/gi, '');

    if (manufacturerName && typeof manufacturerName === 'string' && manufacturerName.trim().length > 1) {
        const cleanManuf = manufacturerName.trim();
        const hasProducerTag = /<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Producent:?\s*(?:<\/b>|<\/strong>)?/i.test(res);
        if (!hasProducerTag) {
            const brandPattern = /(<li[^>]*>\s*(?:➡️|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)?\s*Marka:?\s*(?:<\/b>|<\/strong>)?[\s\S]*?<\/li>)/i;
            const producerLi = `<li>➡️ <b>Producent:</b> ${cleanManuf}</li>`;
            if (brandPattern.test(res)) {
                res = res.replace(brandPattern, `$1\n${producerLi}`);
            } else if (res.includes('</ul>')) {
                res = res.replace('</ul>', `${producerLi}</ul>`);
            }
        }
    }

    // 3b. Puryzm techniczny wiersza "Właściwości i wyróżniki" w Sekcji 5 (odfiltrowanie sloganów, duplikatów semantycznych, obcych marek i hype'u XXL)
    res = res.replace(/(<li[^>]*>\s*(?:➡️|☑️|✔️|✅|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)\s*(?:Właściwości\s+i\s+wyróżniki|Wyróżniki(?:\s+i\s+cechy)?|Cechy\s+dodatkowe)\s*:?\s*(?:<\/b>|<\/strong>)\s*)([\s\S]*?)(<\/li>)/gi, (_, prefix, rawBody, suffix) => {
        const plainBody = String(rawBody || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();
        const filtered = sanitizeLabelHighlights(plainBody, {
            isMedicalDevice,
            brand: pimData?.brand,
            productName: pimData?.product_name || pimData?.name,
            normalizeCase: true,
            maxItems: 5
        });
        return filtered.text ? `${prefix}${filtered.text}${suffix}` : '';
    });

    // 3c. Puryzm domenowy Sekcji 5: usuwanie generycznej linii produktu, korekta postaci z etykiety (np. żel -> płyn dla Detersivo) oraz terminologii płynów do płukania
    res = res.replace(/<li[^>]*>\s*(?:➡️|☑️|✔️|✅|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)\s*Linia\s+produktowa:?\s*(?:<\/b>|<\/strong>)\s*([\s\S]*?)<\/li>/gi, (full, body) => {
        const plainLine = String(body || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();
        return isGenericCategoryWordNotLine(plainLine) ? '' : full;
    });

    const labelFormS5 = resolveLabelPhysicalForm({
        visionFeatures: pimData?.vision_features || pimData?.visionFeatures || {},
        features: pimData?.features || {},
        officialLabelName: (pimData?.vision_features || pimData?.visionFeatures || {})?.['Nazwa produktu (Etykieta Front)']
            || pimData?.features?.['Nazwa produktu (Etykieta Front)']
            || pimData?.features?.['Nazwa produktu (Kontretykieta)']
            || '',
        rawProductName: pimData?.product_name || pimData?.name || ''
    });

    if (labelFormS5.isVerifiedFromLabel && labelFormS5.canonicalForm === 'płyn') {
        res = res.replace(/(<li[^>]*>\s*(?:➡️|☑️|✔️|✅|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)\s*Postać(?:\s+fizyczna)?:?\s*(?:<\/b>|<\/strong>)\s*)(?:<b>|<strong>)?\s*(?:żel|w\s+żelu|płyn\s+żel|żel\s+płyn)\s*(?:<\/b>|<\/strong>)?(\s*<\/li>)/gi, '$1płyn$2');
        res = res.replace(/(<li[^>]*>\s*(?:➡️|☑️|✔️|✅|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)\s*Nazwa\s+produktu:?\s*(?:<\/b>|<\/strong>)\s*[\s\S]*?<\/li>)/gi, (full) =>
            full.replace(/(?<![a-zA-ZąćęłńóśźżĄĆĘŁŃÓŚŹŻ])(?:płyn\s*[\/+-]?\s*żel|żel\s*[\/+-]?\s*płyn)(?![a-zA-ZąćęłńóśźżĄĆĘŁŃÓŚŹŻ])/gi, 'płyn')
        );
    }

    const isSoftenerS5 = isFabricSoftenerProduct({
        productName: pimData?.product_name || pimData?.name || '',
        category: pimData?.category || pimData?.features?.['Kategoria'] || '',
        visionFeatures: pimData?.vision_features || pimData?.visionFeatures || {},
        features: pimData?.features || {},
        contextStr: res
    });
    if (isSoftenerS5) {
        res = res.replace(/(<li[^>]*>\s*(?:➡️|☑️|✔️|✅|⚖️|📊|\*|-)?\s*(?:<b>|<strong>)\s*(?:Zastosowanie\s+i\s+powierzchnie|Przeznaczenie|Nazwa\s+produktu|Wydajność(?:\s+deklarowana)?)\s*:?\s*(?:<\/b>|<\/strong>)\s*[\s\S]*?<\/li>)/gi, (full) =>
            normalizeFabricSoftenerTerminology(full)
        );
    }

    // 4. Eliminacja ewentualnych pustych list <ul></ul> powstałych po usunięciu elementów
    res = res.replace(/<ul[^>]*>\s*<\/ul>/gi, '');

    return res;
};

const sanitizeSection3Html = (htmlStr, allowedSourcesStr = '') => {
    if (!htmlStr || typeof htmlStr !== 'string') return htmlStr;
    let res = htmlStr;

    // Eliminacja halucynacji konserwantów kosmetycznych w detergentach (np. Phenoxyethanol)
    const allowedLower = String(allowedSourcesStr || '').toLowerCase();
    const knownHallucinablePreservatives = [
        { name: 'Phenoxyethanol', regex: /\b(?:phenoxyethanol|fenoksyetanol)\b/i }
    ];

    for (const item of knownHallucinablePreservatives) {
        if (item.regex.test(res) && !item.regex.test(allowedLower)) {
            console.warn(`[Orchestrator V2] Wykryto halucynację ${item.name} w Sekcji 3. Wycinanie nieautoryzowanego składnika.`);
            res = res.replace(new RegExp(`<li[^>]*>\\s*(?:⚙️|⚡)?\\s*<(?:b|strong)>\\s*(?:Składnik:?\\s*)?${item.name}[^<]*<\\/(?:b|strong)>[\\s\\S]*?<\\/li>`, 'gi'), '');
        }
    }

    // Eliminacja duplikacji dwóch osobnych punktów zapachowych (⚙️ Parfum + ⚙️ Nuty aromatyczne)
    if (/Parfum/i.test(res) && /Nuty\s+aromatyczne/i.test(res)) {
        const nutyMatch = res.match(/<li[^>]*>\s*⚙️\s*<(?:b|strong)>\s*Nuty\s+aromatyczne\s*(\([^)]*\))?:\s*<\/(?:b|strong)>[\s\S]*?<\/li>\s*/i);
        if (nutyMatch) {
            const allergensParen = nutyMatch[1] ? `: ${nutyMatch[1].replace(/[()]/g, '').trim()}` : '';
            res = res.replace(nutyMatch[0], '');
            if (allergensParen) {
                res = res.replace(/(<(?:b|strong)>)\s*Parfum\s*\(Kompozycja\s+zapachowa\)\s*:/i, `$1Kompozycja zapachowa i nuty aromatyczne (Parfum${allergensParen}):`);
            }
        }
    }

    // Eliminacja surowej stopki pełnego składu INCI / WE 648/2004 oraz słów-straszaków i wypełniaczy z Sekcji 3 (pełny skład pozostaje w PIM i parametrach Allegro)
    res = stripRawInciFooterFromSection3(res);
    res = stripMarketingScareAndFillerBulletsFromSection3(res);

    return res;
};

const sanitizeSection6Html = (htmlStr) => {
    if (!htmlStr || typeof htmlStr !== 'string') return htmlStr;
    let res = htmlStr;

    // 1. Standaryzacja językowa, korekta literówek (KONTATKU, DO OCZÓW) oraz Medical Whitelisting
    res = res
        .replace(/\bDO OCZÓW\b/gi, 'DO OCZU')
        .replace(/\bKONTATKT?U\b/gi, 'KONTAKTU')
        .replace(/W\s+PRZYPADKU\s+(?:KONTAKTU|KONTATKU)\s+ZE\s+SKÓRĄ/gi, 'W PRZYPADKU STYCZNOŚCI ZE SKÓRĄ');

    // 2. Normalizacja tagu do jednolitego standardu ekosystemu Allegro (Ostrzeżenie CLP/GPSR)
    res = res.replace(/<(b|strong)>\s*Ostrzeżenie\s+CLP:\s*<\/\1>/gi, '<$1>Ostrzeżenie CLP/GPSR:</$1>');

    // 2.1. Standaryzacja hasła ostrzegawczego (myślnik zamiast dwukropka)
    res = res.replace(/Hasło\s+ostrzegawcze:\s*(UWAGA|NIEBEZPIECZEŃSTWO)/gi, 'Hasło ostrzegawcze – $1');
    res = res.replace(/(W\s+PRZYPADKU\s+(?:POŁKNIĘCIA|DOSTANIA\s+SIĘ\s+DO\s+OCZU|STYCZNOŚCI\s+ZE\s+SKÓRĄ)(?:\s*\([^)]+\))?)\s*[–-]\s*/gi, '$1: ');
    res = res.replace(/(W\s+przypadku\s+utrzymywania\s+się\s+działania\s+drażniącego\s+na\s+oczy)\s*[–-]\s*/g, '$1: ');

    // 3. Rozklejanie sklejonych procedur medycznych kodów P w punktach <li>
    // np. "<li>➡️ <b>Ostrzeżenie CLP/GPSR:</b> P305+P351+P338 + P337+P313: ...</li>"
    const gpsrSafetyService = require('./services/gpsr.safety.service');
    res = res.replace(/<li[^>]*>\s*(?:⚠️|➡️|🛡️|\*|-)?\s*(?:<(?:b|strong)>\s*Ostrzeżenie\s*(?:\((?:CLP|GPSR)\)|CLP\/GPSR)?:?\s*<\/(?:b|strong)>\s*)?(P\d{3}(?:\+P\d{3})*\s*(?:\+|\/|\band\b|\boraz\b)\s*P\d{3}[^<]*)<\/li>/gi, (match, pGroup) => {
        const splitPhrases = gpsrSafetyService.splitCombinedPPhrases(pGroup);
        if (splitPhrases.length > 1) {
            const tag = /<strong>/i.test(match) ? 'strong' : 'b';
            return splitPhrases.map(phrase => `<li>➡️ <${tag}>Ostrzeżenie CLP/GPSR:</${tag}> ${phrase}</li>`).join('\n');
        }
        return match;
    });

    // 4. Likwidacja zbitych dwukropków lub brakującej półpauzy WYŁĄCZNIE po kodach CLP (P/H/EUH),
    // bez zamiany słów "Zawiera:" lub "Uwaga:" na "Zawiera –" / "Uwaga –"!
    res = res.replace(/(<(?:b|strong)>\s*(?:Ostrzeżenie\s*(?:\((?:CLP|GPSR)\)|CLP\/GPSR)?|Wytyczne\s+bezpieczeństwa\s*(?:\(GPSR\)|CLP\/GPSR)?|Środki\s+ostrożności\s*(?:\(GPSR\)|CLP\/GPSR)?):?\s*<\/(?:b|strong)>\s*)((?:P\d{3}(?:\+P\d{3})*|H\d{3}(?:\+H\d{3})*|EUH\d{3}))\s*(?:[–:-]\s*|\s+)/gi, '$1$2 – ');

    // 5. Likwidacja podwójnych dwukropków "::" w całym stringu
    res = res.replace(/::+/g, ':');

    // 6. Standaryzacja zwrotu EUH208 / EUH206
    res = res.replace(/(EUH208|EUH206)\s*:/gi, '$1 –');

    // 7. Normalizacja formatu P280 z bezwzględnym zachowaniem treści 1:1 z etykiety (bez ucinania ochrony oczu/twarzy)
    res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?P280\s*[–:-]\s*([^<]+)<\/li>\s*/gi, (match, body) => {
        const cleanBody = String(body || '').replace(/\s+/g, ' ').trim();
        if (!cleanBody) return '';
        const normalizedBody = /[.!?]$/.test(cleanBody) ? cleanBody : `${cleanBody}.`;
        return `<li>➡️ <b>Ostrzeżenie CLP/GPSR:</b> P280 – ${normalizedBody}</li>\n`;
    });

    // 7a. Scalenie urwanej procedury P303+P361+P353 do pełnej kanonicznej formuły CLP
    res = res.replace(/(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*P303\+P361\+P353\s*[–:-]\s*)([^<]+)(<\/li>)/gi, (m, prefix, body, suffix) => {
        if (!/Spłukać\s+skórę/i.test(body)) {
            return `${prefix}W PRZYPADKU STYCZNOŚCI ZE SKÓRĄ (lub z włosami): Natychmiast zdjąć całą zanieczyszczoną odzież. Spłukać skórę pod strumieniem wody lub prysznicem.${suffix}`;
        }
        return m;
    });

    // 7b. Eliminacja osieroconych nagłówków okolicznościowych, jeśli w opisie jest już pełna formuła
    if (/P301\+(?:P312|P330\+P331)/.test(res)) {
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?P301\s*–\s*W\s+PRZYPADKU\s+POŁKNIĘCIA:\s*<\/li>/gi, '');
    }
    if (/P305\+P351\+P338/.test(res)) {
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?P305\s*–\s*W\s+PRZYPADKU\s+DOSTANIA\s+SIĘ\s+DO\s+OCZU:\s*<\/li>/gi, '');
    }
    if (/P337\+P313/.test(res)) {
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?P337\s*–\s*W\s+przypadku\s+utrzymywania\s+się\s+działania\s+drażniącego\s+na\s+oczy:\s*<\/li>/gi, '');
    }

    // 8. Eliminacja redundancji semantycznej, urwanych zdań wieloczęściowych CLP oraz surowych nazw składników chemicznych
    const hasP305 = /P305/i.test(res);
    if (hasP305) {
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*(?:<(?:b|strong)>\s*(?:Ostrzeżenie\s*(?:\((?:CLP|GPSR)\)|CLP\/GPSR)?|Wytyczne\s+bezpieczeństwa\s*(?:\(GPSR\)|CLP\/GPSR)?|Środki\s+ostrożności\s*(?:\(GPSR\)|CLP\/GPSR)?):?\s*<\/(?:b|strong)>\s*)?W przypadku dostania się produktu do oczu natychmiast przepłukać je obficie czystą, letnią wodą\.?\s*<\/li>/gi, '');
    }

    const stripWarningTagPrefix = (text) => String(text || '')
        .replace(/<\/?[a-zA-Z][^>]*>/g, '')
        .replace(/^(?:➡️|⚠️|🛡️|\*|-)\s*/g, '')
        .replace(/^(?:Ostrzeżenie\s+CLP\/GPSR|Ostrzeżenie\s+CLP|Wytyczne\s+bezpieczeństwa\s*\(GPSR\)|Środki\s+ostrożności\s*\(GPSR\)|Środki\s+ostrożności)\s*:?\s*/i, '')
        .trim();

    const seenLiCodes = new Set();
    const seenLiBodies = new Set();
    const hasCorrosiveIngestion = /P301\+P330\+P331/i.test(res);
    const hasCorrosiveSkin = /P303\+P361\+P353/i.test(res);

    res = res.replace(/<li[^>]*>([\s\S]*?)<\/li>\s*/gi, (fullLi, inner) => {
        if (/Podmiot\s+odpowiedzialny\s+w\s+UE/i.test(inner)) return fullLi;
        const bodyText = stripWarningTagPrefix(inner);
        if (/^Zawiera\s*[–:-]/i.test(bodyText) || gpsrSafetyService.isOrphanClpOrRawIngredientFragment(bodyText)) {
            return '';
        }
        if (hasCorrosiveIngestion && /^P301\+P312\b/i.test(bodyText)) {
            return '';
        }
        if (hasCorrosiveSkin && /^P302\+P352\b/i.test(bodyText)) {
            return '';
        }
        const codeMatch = bodyText.match(/^(P\d{3}(?:\+P\d{3})*|H\d{3}(?:\+H\d{3})*|EUH\d{3})\b/i);
        if (codeMatch) {
            const codeKey = codeMatch[1].toUpperCase();
            if (seenLiCodes.has(codeKey)) return '';
            seenLiCodes.add(codeKey);
        }
        const normalizedBody = bodyText
            .replace(/^(?:P\d{3}(?:\+P\d{3})*|H\d{3}(?:\+H\d{3})*|EUH\d{3}|Uwaga)\s*[–:-]?\s*/i, '')
            .toLowerCase()
            .replace(/[^a-ząćęłńóśźż0-9]/g, '');
        if (normalizedBody.length >= 10) {
            if (seenLiBodies.has(normalizedBody)) return '';
            seenLiBodies.add(normalizedBody);
        }
        return fullLi;
    });

    // Analogiczne czyszczenie akapitów <p> z wyciekami surowych składników INCI / list alergenów z INCI (poza Podmiotem UE i tekstem przechowywania)
    res = res.replace(/<p[^>]*>([\s\S]*?)<\/p>\s*/gi, (fullP, inner) => {
        const rawStripped = String(inner || '').replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();
        if (/Podmiot\s+odpowiedzialny\s+w\s+UE|^Przechowywa[ćc]\b/i.test(rawStripped)) return fullP;
        const isPrefixedWarning = /^(?:➡️|⚠️|🛡️|Ostrzeżenie|Środki\s+ostrożności|Wytyczne\s+bezpieczeństwa|Produkt\s+zawiera|Skład\s*INCI|INCI|Zawiera\s*[–:-])/i.test(rawStripped);
        if (!isPrefixedWarning) return fullP;
        const bodyText = stripWarningTagPrefix(inner);
        if (gpsrSafetyService.isOrphanClpOrRawIngredientFragment(bodyText)) {
            return '';
        }
        return fullP;
    });

    // 8a. Przeniesienie "Nie połykać." z wnętrza procedur P3xx do sekcji prewencyjnej (bezpośrednio po P102)
    const p102LiMatch = res.match(/<li[^>]*>[^<]*(?:<[^>]+>[^<]*<\/[^>]+>)?[^<]*\bP102\b[\s\S]*?<\/li>/i);
    const swallowLiMatch = res.match(/<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?Nie\s+połykać\.?\s*<\/li>\s*/i);
    if (p102LiMatch && swallowLiMatch) {
        const p102Idx = res.indexOf(p102LiMatch[0]);
        const swallowIdx = res.indexOf(swallowLiMatch[0]);
        if (swallowIdx > p102Idx + p102LiMatch[0].length + 5 && /P3\d{2}/.test(res.slice(p102Idx, swallowIdx))) {
            res = res.replace(swallowLiMatch[0], '');
            res = res.replace(p102LiMatch[0], `${p102LiMatch[0]}${swallowLiMatch[0].trim()}`);
        }
    }

    // 8b. Dla łagodnych nieklasyfikowanych mieszanin chemicznych (posiadających wyłącznie P101/P102/P103/EUH208, bez H314/H315/H318/H319 i bez hasła ostrzegawczego)
    // usuwamy ewentualne dopisane patchem LLM zwroty P301+P312 oraz "Nie połykać." spoza etykiety:
    const hasClassifiedHazardInHtml = /\b(?:H314|H315|H317|H318|H319|H411|H412|GHS05|GHS07|GHS09|Hasło\s+ostrzegawcze)\b|Powoduje\s+poważne\s+uszkodzenie\s+oczu|Powoduje\s+poważne\s+oparzenia\s+skóry/i.test(res);
    if (!hasClassifiedHazardInHtml && /Ostrzeżenie\s+CLP\/GPSR/i.test(res)) {
        res = res.replace(/<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*(?:<(?:b|strong)>[^<]*<\/(?:b|strong)>\s*)?(?:P301\+P312\b[^<]*|Nie\s+połykać\.?\s*)<\/li>\s*/gi, '');
        res = res.replace(/(<p[^>]*>[\s\S]*?)\s*Nie\s+połykać\.?\s*([\s\S]*?<\/p>)/gi, '$1$2');
    }

    // 9. Eliminacja redundancji między <p> wstępnym a listą punktowaną dot. dzieci:
    const hasP102 = /P102|Chronić przed dziećmi/i.test(res);
    if (hasP102) {
        res = res.replace(/(<p[^>]*>[\s\S]*?)(?:Przechowywać poza zasięgiem dzieci\.?|Chronić przed dziećmi\.?)\s*([\s\S]*?<\/p>)/gi, (m, before, after) => {
            const combined = (before + ' ' + after).replace(/\s\s+/g, ' ').replace(/<p>\s+/, '<p>').replace(/\s+<\/p>/, '</p>');
            return combined;
        });
    }

    // 10. Twarda tarcza anty-kontaktowa Allegro (zakaz e-mail, telefonów, stron www w opisie oferty pod rygorem bana)
    res = brandResponsibleService.stripContactInfo(res);

    return res;
};

const a1Schema = {
    type: "object",
    properties: {
        country_of_origin: { type: "string" },
        research_sources_used: { type: "array", items: { type: "string" }, maxItems: 8 },
        extracted_inci_candidates: { type: "array", items: { type: "array", items: { type: "string" } } },
        eu_responsible_person: { 
            type: "object", 
            properties: {
                name: { type: "string" },
                address_eu: { type: "string" },
                contact: { type: "string" }
            },
            required: ["name", "address_eu"]
        },
        logistics: {
            type: "object",
            properties: {
                net_capacity_or_weight: { type: "string" },
                gross_weight_kg: { type: "number" },
                dimensions_cm: {
                    type: "object",
                    properties: { length_x: { type: "number" }, width_y: { type: "number" }, height_z: { type: "number" } }
                }
            }
        },
        compliance: {
            type: "object",
            properties: {
                clp_signal_word: { type: "string" },
                clp_h_phrases: { type: "array", items: { type: "string" } },
                clp_p_phrases: { type: "array", items: { type: "string" } }
            }
        },
        missing_parameters: { type: "object", additionalProperties: { type: "string" } }
    },
    required: [
        "country_of_origin",
        "research_sources_used"
    ]
};

const a2Schema = {
    type: "object",
    properties: {
        sentiment_available: { type: "boolean" },
        total_reviews_analyzed: { type: "number" },
        average_rating: { type: "number" },
        social_proof_matrix: {
            type: "object",
            properties: {
                raw_customer_delights: { type: "array", items: { type: "string" } },
                real_life_use_cases: { type: "array", items: { type: "string" } },
                competitor_pain_points_eliminated: { type: "array", items: { type: "string" } },
                authentic_minor_flaws: { type: "array", items: { type: "string" } }
            }
        },
        safety_signals_detected: { type: "array", items: { type: "string" } },
        scraped_sources: { type: "array", items: { type: "string" } }
    },
    required: [
        "sentiment_available",
        "total_reviews_analyzed",
        "average_rating",
        "social_proof_matrix",
        "safety_signals_detected",
        "scraped_sources"
    ]
};

function generateInciVariants(rawInci) {
    let cleaned = rawInci.replace(/[.,;]+$/, '').trim();
    let variants = [];
    if (cleaned.includes('(') && cleaned.includes(')')) {
        variants.push(normalizeIngredientName(cleaned));
        
        const beforeParen = cleaned.substring(0, cleaned.indexOf('(')).trim();
        if (beforeParen) variants.push(normalizeIngredientName(beforeParen));
        
        const insideParenMatch = cleaned.match(/\(([^)]+)\)/);
        if (insideParenMatch && insideParenMatch[1]) {
            variants.push(normalizeIngredientName(insideParenMatch[1].trim()));
        }

        const withoutParen = cleaned.replace(/\([^)]+\)/g, '').replace(/\s+/g, ' ').trim();
        if (withoutParen && withoutParen !== beforeParen) {
            variants.push(normalizeIngredientName(withoutParen));
        }
    } else {
        variants.push(normalizeIngredientName(cleaned));
    }
    
    // Piąty wariant (wariant z dodanym/odjętym 's' na bazie wynikowych wariantów)
    const extraVariants = [];
    for (let v of variants) {
        if (!v.endsWith('s')) extraVariants.push(v + 's');
        if (v.endsWith('s')) extraVariants.push(v.slice(0, -1));
    }
    
    return [...variants, ...extraVariants];
}

async function loadProductDataAsync(ean, pimData) {
    if (pimData && pimData.text_fields) {
        return pimData;
    }
    if (DATA_SOURCE_MODE === 'api') {
        throw new Error(`Brak kompletnych danych PIM dla EAN ${ean}. Automatyczne pobieranie w locie z API BaseLinkera zostało ZABLOKOWANE przez politykę (ochrona przed banem limitów 429).`);
    }
    const dir = path.join(__dirname, 'tests', 'fixtures');
    const files = fs.readdirSync(dir);
    const eanFiles = files.filter(f => f.includes(ean));
    if (eanFiles.length === 0) {
        throw new Error('Brak fixture dla EAN: ' + ean);
    }
    const targetFile = eanFiles.find(f => f.endsWith('.raw.json')) || eanFiles[0];
    const data = fs.readFileSync(path.join(dir, targetFile), 'utf8');
    return JSON.parse(data);
}

// --- Globalny hook logów dla frontendu ---
const originalLog = console.log;
console.log = (...args) => {
    originalLog(...args);
    try {
        const socketService = require('../../core/socket');
        // Przechwytujemy wszystko do konsoli webowej, aby widać było pracę V2
        socketService.broadcast('nexus-notification', { type: 'PIPELINE_LOG', agentId: 'Orchestrator V2', message: args.map(a => typeof a === 'object' ? safeStringify(a) : a).join(' ') });
    } catch(e) {}
};

const applyDeterministicSectionSanitizers = (sectionsObj, ctx = {}) => {
    if (!sectionsObj || typeof sectionsObj !== 'object') return sectionsObj;
    for (let i = 1; i <= 6; i++) {
        const secKey = `section_${i}_html`;
        if (sectionsObj[secKey]) {
            let s = sectionsObj[secKey];
            s = brandResponsibleService.stripContactInfo(s);
            s = deterministicEngine.sanitizeHtmlClaimsAndStopwords(s, {
                productName: ctx.productName,
                brand: ctx.brand,
                inci: ctx.inci,
                detergentComposition: ctx.detergentComposition,
                pimWarnings: ctx.pimWarnings,
                pimUsage: ctx.pimUsage,
                isSafetySection: i === 6,
                sectionType: i === 6 ? 'section6' : (i === 5 ? 'section5' : 'description')
            });
            if (i === 3) {
                s = stripRawInciFooterFromSection3(s);
                s = stripMarketingScareAndFillerBulletsFromSection3(s);
            }
            if (i === 5) {
                s = sanitizeSection5Html(s, {
                    product_name: ctx.productName,
                    brand: ctx.brand,
                    manufacturer: ctx.manufacturer,
                    is_medical_device: ctx.isMedicalDevice,
                    category: ctx.category,
                    features: ctx.features,
                    vision_features: ctx.visionFeatures
                });
            }
            if (i === 6) s = sanitizeSection6Html(s);
            if (ctx.isFullPipelineRun !== false) {
                s = deterministicEngine.normalizeEmojiAndStructure(s, i);
            }
            if (i === 2) s = normalize_aeo_faq_labels(s);
            s = normalizeTags(s);
            sectionsObj[secKey] = s;
        }
    }
    if (sectionsObj.section_tips_html && typeof sectionsObj.section_tips_html === 'string') {
        let sTips = brandResponsibleService.stripContactInfo(sectionsObj.section_tips_html);
        sTips = deterministicEngine.sanitizeHtmlClaimsAndStopwords(sTips, {
            productName: ctx.productName,
            brand: ctx.brand,
            inci: ctx.inci,
            detergentComposition: ctx.detergentComposition,
            pimWarnings: ctx.pimWarnings,
            pimUsage: ctx.pimUsage,
            isSafetySection: false,
            sectionType: 'description'
        });
        if (ctx.isFullPipelineRun !== false) {
            sTips = deterministicEngine.normalizeEmojiAndStructure(sTips, 1);
        }
        sectionsObj.section_tips_html = normalizeTags(sTips);
    }
    return sectionsObj;
};

const computeComplianceAuditForSections = (sectionsObj = {}, ctx = {}) => {
    const detectedStopwords = [];
    const detectedImplicitRisks = [];
    const detectedMedical = [];
    const detectedBiocidal = [];
    const structuralErrors = [];
    let allSixPresent = true;

    for (let i = 1; i <= 6; i++) {
        const secHtml = sectionsObj ? sectionsObj[`section_${i}_html`] : null;
        if (!secHtml || typeof secHtml !== 'string' || secHtml.trim() === '') {
            allSixPresent = false;
            continue;
        }
        const hitsStop = scan_stopwords(secHtml);
        detectedStopwords.push(...hitsStop.map(h => ({ section: `section_${i}_html`, word: h.word })));

        const secType = i === 6 ? 'section6' : (i === 5 ? 'section5' : 'description');
        const hitsImplicit = scan_allegro_implicit_risks(secHtml, {
            sectionType: secType,
            brand: ctx.brand,
            productName: ctx.productName
        });
        for (const h of hitsImplicit) {
            if (!hitsStop.some(s => s.word.toLowerCase() === h.word.toLowerCase())) {
                detectedImplicitRisks.push({ section: `section_${i}_html`, word: h.word, category: h.category, label: h.label });
            }
        }

        const hitsMed = scan_medical_claims_lexical(secHtml);
        detectedMedical.push(...hitsMed.map(h => ({ section: `section_${i}_html`, word: h.word })));

        const hitsBio = scan_biocidal_claims_lexical(secHtml);
        detectedBiocidal.push(...hitsBio.map(h => ({ section: `section_${i}_html`, word: h.word })));

        const htmlVal = validate_html_whitelist(secHtml);
        if (!htmlVal.valid) {
            structuralErrors.push(`[Sekcja ${i} HTML] ${htmlVal.errors.join(', ')}`);
        }
        const emojiVal = emoji_structure_check(secHtml);
        if (!emojiVal.valid) {
            structuralErrors.push(`[Sekcja ${i} Emoji] ${emojiVal.errors.join(', ')}`);
        }
    }

    if (sectionsObj?.section_tips_html && typeof sectionsObj.section_tips_html === 'string' && sectionsObj.section_tips_html.trim()) {
        const tipsHtml = sectionsObj.section_tips_html;
        const tipsStops = scan_stopwords(tipsHtml);
        detectedStopwords.push(...tipsStops.map(h => ({ section: 'section_tips_html', word: h.word })));
        for (const h of scan_allegro_implicit_risks(tipsHtml, { sectionType: 'description', brand: ctx.brand, productName: ctx.productName })) {
            if (!tipsStops.some(s => s.word.toLowerCase() === h.word.toLowerCase())) {
                detectedImplicitRisks.push({ section: 'section_tips_html', word: h.word, category: h.category, label: h.label });
            }
        }
        detectedMedical.push(...scan_medical_claims_lexical(tipsHtml).map(h => ({ section: 'section_tips_html', word: h.word })));
        detectedBiocidal.push(...scan_biocidal_claims_lexical(tipsHtml).map(h => ({ section: 'section_tips_html', word: h.word })));
        const tipsHtmlVal = validate_html_whitelist(tipsHtml);
        if (!tipsHtmlVal.valid) structuralErrors.push(`[Sekcja Porady HTML] ${tipsHtmlVal.errors.join(', ')}`);
        const tipsEmojiVal = emoji_structure_check(tipsHtml);
        if (!tipsEmojiVal.valid) structuralErrors.push(`[Sekcja Porady Emoji] ${tipsEmojiVal.errors.join(', ')}`);
    }

    if (sectionsObj?.section_2_html) {
        const faqPreCheck = aeo_faq_check(sectionsObj.section_2_html);
        if (!faqPreCheck.valid) {
            structuralErrors.push(`[Sekcja 2 FAQ] ${faqPreCheck.errors.join(', ')}`);
        }
    }

    const s1AboveFoldCheck = sectionsObj?.section_1_html
        ? validate_section1_above_the_fold(sectionsObj.section_1_html)
        : { valid: true, warnings: [], leadLength: 0, bulletCount: 0 };

    const s2GeoCheck = sectionsObj?.section_2_html
        ? validate_section2_geo_quality(sectionsObj.section_2_html, {
            brand: ctx.brand,
            productName: ctx.canonicalProductName || ctx.productName,
            capacity: ctx.capacity,
            yield: ctx.yield
        })
        : { valid: true, warnings: [], metrics: { pairCount: 0, answersWithEntity: 0, answersWithBold: 0, orphanQuestions: 0 } };

    const s5Check = validate_section5_compliance(sectionsObj?.section_5_html, {
        is_medical_device: ctx.isMedicalDevice,
        product_name: ctx.canonicalProductName || ctx.productName,
        brand: ctx.brand,
        manufacturer: ctx.manufacturer,
        require_manufacturer: Boolean(ctx.manufacturer),
        features: ctx.features,
        vision_features: ctx.visionFeatures
    });
    const s6Check = validate_section6_compliance(sectionsObj?.section_6_html, {
        has_eye_irritation: ctx.hasEyeIrritation,
        has_sensitizers: ctx.hasSensitizers,
        is_chemical: ctx.isChemical,
        pim_warnings: ctx.pimWarnings
    });
    const s3Check = validate_section3_ingredients_closed_world(sectionsObj?.section_3_html, ctx.allowedSourcesList || []);
    const domainCheck = validate_domain_and_chemical_logic(sectionsObj || {}, {
        productName: ctx.canonicalProductName || ctx.productName,
        canonicalProductName: ctx.canonicalProductName || ctx.productName,
        rawProductName: ctx.rawProductName,
        inci: ctx.inci,
        detergentComposition: ctx.detergentComposition,
        isChemical: ctx.isChemical,
        pimWarnings: ctx.pimWarnings,
        pimUsage: ctx.pimUsage,
        requiresProtectiveGloves: ctx.requiresProtectiveGloves,
        isNoRinse: ctx.isNoRinse,
        visionFeatures: ctx.visionFeatures,
        features: ctx.features,
        clpPictograms: ctx.clpPictograms,
        capacity: ctx.capacity,
        yield: ctx.yield
    });

    const complianceIssues = [
        ...s5Check.errors.map(e => `[Sekcja 5] ${e}`),
        ...s6Check.errors.map(e => `[Sekcja 6] ${e}`),
        ...s3Check.errors.map(e => `[Sekcja 3] ${e}`),
        ...domainCheck.errors,
        ...structuralErrors
    ];

    const s1Warnings = Array.isArray(s1AboveFoldCheck?.warnings) ? s1AboveFoldCheck.warnings : [];
    const s2GeoWarnings = Array.isArray(s2GeoCheck?.warnings) ? s2GeoCheck.warnings : [];
    const uxWarnings = [...s1Warnings, ...s2GeoWarnings];

    let preAuditReport = '';
    if (detectedBiocidal.length > 0) {
        preAuditReport += `WYKRYTO NIELEGALNE ROSZCZENIA BIOBÓJCZE / ANTYBAKTERYJNE (Rozp. BPR 528/2012): ${detectedBiocidal.map(d => `${d.section}: "${d.word}"`).join(', ')}. BEZWZGLĘDNY OBOWIĄZEK ZASTĄPIENIA ZWROTAMI O HIGIENICZNEJ CZYSTOŚCI / GŁĘBOKIM OCZYSZCZANIU.\n`;
    }
    if (detectedMedical.length > 0) {
        preAuditReport += `WYKRYTO ZAKAZANE ROSZCZENIA MEDYCZNE / LECZNICZE (Rozp. 655/2013 & 1223/2009): ${detectedMedical.map(d => `${d.section}: "${d.word}"`).join(', ')}. BEZWZGLĘDNY OBOWIĄZEK SAMONAPRAWY PATCHEM.\n`;
    }
    if (detectedStopwords.length > 0) {
        preAuditReport += `WYKRYTO SŁOWA ZAKAZANE REGULAMINEM ALLEGRO (§A): ${detectedStopwords.map(d => `${d.section}: "${d.word}"`).join(', ')}. BEZWZGLĘDNY OBOWIĄZEK SAMONAPRAWY PATCHEM W patches NA NEUTRALNE ODPOWIEDNIKI LUB USUNIĘCIA.\n`;
    }
    if (detectedImplicitRisks.length > 0) {
        preAuditReport += `WYKRYTO RYZYKOWNE SLOGANY MARKETINGOWE / BOT-TRIGGERY ALLEGRO 2026: ${detectedImplicitRisks.map(d => `${d.section}: "${d.word}" [${d.label}]`).join(', ')}. USUŃ LUB PRZEREDAGUJ NA RZECZOWY FAKT TECHNICZNY BEZ OBCEJ MARKI, RANKINGU, FORMATU XXL I PITCHU.\n`;
    }
    if (complianceIssues.length > 0) {
        preAuditReport += `WYKRYTO NIEZGODNOŚCI PRAWNE I FORMALNE: ${complianceIssues.join(' | ')}. BEZWZGLĘDNY OBOWIĄZEK SAMONAPRAWY PATCHEM W patches.\n`;
    }
    if (s1Warnings.length > 0) {
        preAuditReport += `UWAGI UX ABOVE-THE-FOLD (Allegro 2026): ${s1Warnings.join(' | ')}.\n`;
    }
    if (s2GeoWarnings.length > 0) {
        preAuditReport += `UWAGI GEO/AEO SEKCJA 2 (Wyszukiwarki AI): ${s2GeoWarnings.join(' | ')}.\n`;
    }
    if (!preAuditReport) {
        preAuditReport = 'Automated checks passed.';
    }

    return {
        detectedStopwords,
        detectedImplicitRisks,
        detectedMedical,
        detectedBiocidal,
        structuralErrors,
        allSixPresent,
        s1AboveFoldCheck,
        s2GeoCheck,
        s5Check,
        s6Check,
        s3Check,
        domainCheck,
        complianceIssues,
        uxWarnings,
        preAuditReport
    };
};

/**
 * Deterministycznie aplikuje patch typu find_exact -> replace_with na HTML sekcji.
 * Obsługuje dopasowanie dosłowne oraz równoważność tagów <b>/<strong>, <i>/<em>
 * i drobnych różnic białych znaków, aby patche A11/A10 nie przepadały po cichu.
 */
const applySectionPatch = (htmlStr, findExact, replaceWith = '') => {
    if (!htmlStr || typeof htmlStr !== 'string' || !findExact || typeof findExact !== 'string') {
        return { html: htmlStr, applied: false, mode: 'none' };
    }
    const replacement = replaceWith === undefined || replaceWith === null ? '' : String(replaceWith);
    if (htmlStr.includes(findExact)) {
        return {
            html: htmlStr.split(findExact).join(replacement),
            applied: true,
            mode: 'exact'
        };
    }

    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagTokenRe = /(<\/?(?:b|strong|i|em)>)/gi;
    const buildPattern = (str, normalizeSpaces = false) => str.split(tagTokenRe).map((part) => {
        if (!part) return '';
        if (/^<(?:b|strong)>$/i.test(part)) return '<(?:b|strong)>';
        if (/^<\/(?:b|strong)>$/i.test(part)) return '<\\/(?:b|strong)>';
        if (/^<(?:i|em)>$/i.test(part)) return '<(?:i|em)>';
        if (/^<\/(?:i|em)>$/i.test(part)) return '<\\/(?:i|em)>';
        if (normalizeSpaces) {
            return part.split(/\s+/).map(escapeRegex).join('\\s+');
        }
        return escapeRegex(part);
    }).join('');

    try {
        const tagEquivRe = new RegExp(buildPattern(findExact, false), 'g');
        if (tagEquivRe.test(htmlStr)) {
            tagEquivRe.lastIndex = 0;
            return {
                html: htmlStr.replace(tagEquivRe, () => replacement),
                applied: true,
                mode: 'tag_equivalent'
            };
        }
        if (findExact.trim().length >= 12) {
            const wsRe = new RegExp(buildPattern(findExact.trim(), true), 'g');
            if (wsRe.test(htmlStr)) {
                wsRe.lastIndex = 0;
                return {
                    html: htmlStr.replace(wsRe, () => replacement),
                    applied: true,
                    mode: 'whitespace_tag_equivalent'
                };
            }
        }
    } catch {
        // fallback: no match
    }
    return { html: htmlStr, applied: false, mode: 'none' };
};

const shouldEscalateToAgent10 = ({
    rawInputText = '',
    rawDraftHtml = '',
    postA11Audit = null,
    a11Result = null,
    a11Status = 'OK',
    isMedicalDevice = false,
    isHighRiskChemistry = false,
    hasFrontBackUsageConflict = false,
    unappliedPatchesCount = 0
} = {}) => {
    if (a11Status !== 'OK') {
        return { escalate: true, reason: `A11_STATUS_${a11Status}` };
    }
    if (!a11Result || !a11Result.product_identity || !a11Result.product_identity.exact_product_type) {
        return { escalate: true, reason: 'A11_INCOMPLETE_PRODUCT_IDENTITY' };
    }
    if (a11Result?.escalate_to_pro === true) {
        return { escalate: true, reason: a11Result.escalation_reason || 'A11_ESCALATE_TO_PRO' };
    }
    if (Number(unappliedPatchesCount) > 0) {
        return { escalate: true, reason: `A11_UNAPPLIED_PATCHES (${Number(unappliedPatchesCount)})` };
    }
    if (hasFrontBackUsageConflict && (!postA11Audit || (postA11Audit.domainCheck?.errors || []).some(e => /spłukiwania|FAQ vs Sposób użycia/i.test(e)))) {
        return { escalate: true, reason: 'FRONT_BACK_RINSE_CONFLICT_UNRESOLVED' };
    }
    if (postA11Audit) {
        if (!postA11Audit.allSixPresent) {
            return { escalate: true, reason: 'MISSING_SECTIONS' };
        }
        if (postA11Audit.detectedBiocidal?.length > 0) {
            return { escalate: true, reason: `BIOCIDAL_POST_A11: ${postA11Audit.detectedBiocidal.map(d => d.word).join(', ')}` };
        }
        if (postA11Audit.detectedMedical?.length > 0) {
            return { escalate: true, reason: `MEDICAL_POST_A11: ${postA11Audit.detectedMedical.map(d => d.word).join(', ')}` };
        }
        if (postA11Audit.detectedStopwords?.length > 0) {
            return { escalate: true, reason: `STOPWORDS_POST_A11: ${postA11Audit.detectedStopwords.map(d => d.word).join(', ')}` };
        }
        if (postA11Audit.detectedImplicitRisks?.length > 0) {
            return { escalate: true, reason: `IMPLICIT_ALLEGRO_RISK_POST_A11: ${postA11Audit.detectedImplicitRisks.slice(0, 5).map(d => d.word).join(', ')}` };
        }
        if (postA11Audit.complianceIssues?.length > 0) {
            return { escalate: true, reason: `COMPLIANCE_POST_A11: ${postA11Audit.complianceIssues[0]}` };
        }
    }
    if (isMedicalDevice === true) {
        return { escalate: true, reason: 'MEDICAL_DEVICE_MDR' };
    }
    if (isHighRiskChemistry === true) {
        return { escalate: true, reason: 'HIGH_RISK_CLP_OR_CORROSIVE' };
    }
    const combinedRaw = `${rawInputText || ''} ${rawDraftHtml || ''}`;
    if (combinedRaw.trim()) {
        const rawBio = scan_biocidal_claims_lexical(combinedRaw);
        const rawMed = scan_medical_claims_lexical(combinedRaw);
        const rawStop = scan_stopwords(combinedRaw);
        if (rawBio.length > 0 || rawMed.length > 0 || rawStop.length > 0) {
            const tags = [
                rawBio.length ? `biocidal(${rawBio.map(x => x.word).join(',')})` : '',
                rawMed.length ? `medical(${rawMed.map(x => x.word).join(',')})` : '',
                rawStop.length ? `stopwords(${rawStop.map(x => x.word).join(',')})` : ''
            ].filter(Boolean).join('; ');
            return { escalate: true, reason: `RAW_RISK_DETECTED: ${tags}` };
        }
    }
    return { escalate: false, reason: 'A11_AND_DETERMINISTIC_AUDIT_CLEAN' };
};

class Orchestrator {
    constructor(gtin, options = {}) {
        this.gtin = gtin;
        this.workspaceId = options?.workspaceId || null;
        this.workspaceIsDefault = options?.workspaceIsDefault;
        this.workspaceSlug = options?.workspaceSlug || null;
        this.workspaceSettings = options?.workspaceSettings || null;
        this.workspaceContentProfile = resolveWorkspaceContentProfile(
            this.workspaceId
                ? {
                    id: this.workspaceId,
                    isDefault: this.workspaceIsDefault,
                    slug: this.workspaceSlug,
                    settings: this.workspaceSettings
                }
                : null
        );
        const wsTag = this.workspaceId ? String(this.workspaceId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) : '';
        this._frontImageAsset = null;
        this._backImageAsset = null;
        this._backImageAssets = [];
        this._stitchedBackPanorama = null;
        this.state = {
            pipeline_id: wsTag ? `PL-${wsTag}-${gtin}-${Date.now()}` : `PL-${gtin}-${Date.now()}`,
            timestamp_utc: new Date().toISOString(),
            current_phase: PHASE_1_GROUNDING,
            node_status: {},
            revision_loop_count: 0,
            next_action: 'RUN_EXTRACT',
            hitl_alert: null,
            hitl_log: [],
            frozen_hashes: { s3: null, s5: null, s6: null },
            token_usage_per_node: {},
            chemical_route: false,
            chemical_route_reasons: []
        };
    }

    resolveProductPurpose(product) {
        const feats = product?.text_fields?.features || {};
        return (
            this.state.vision_extracted_features?.['Przeznaczenie (Front)'] ||
            feats['Przeznaczenie (Etykieta)'] ||
            feats['Przeznaczenie'] ||
            feats['Przeznaczenie (Front)'] ||
            undefined
        );
    }

    resolveCanonicalNameForProduct(product) {
        const extracted = product ? baselinkerExtract.extractFromFeatures(product) : {};
        const rawName = product?.text_fields?.name || this.state?.extracted_data?.product_name?.value || this.state?.product_name || '';
        return deterministicEngine.resolveCanonicalProductName({
            productName: rawName,
            brand: extracted.brand?.value || product?.brand?.name || this.state?.extracted_data?.brand?.value || '',
            capacity: extracted.capacity?.value || this.state?.vision_extracted_features?.['Pojemność / Waga'] || this.state?.vision_extracted_features?.['Pojemność'] || '',
            visionFeatures: {
                ...(this.state?.vision_back_features || {}),
                ...(this.state?.vision_extracted_features || {})
            },
            features: product?.text_fields?.features || {},
            line: extracted.line?.value || this.state?.extracted_data?.line?.value || ''
        });
    }

    async _resolveAuditImages(product, pimData = null) {
        const auditImages = [];
        if (this._frontImageAsset?.base64) {
            auditImages.push({
                label: 'ZDJĘCIE FRONTU OPAKOWANIA (ŹRÓDŁO PRAWDY)',
                mimeType: this._frontImageAsset.mimeType || 'image/jpeg',
                base64: this._frontImageAsset.base64
            });
        }
        if (this._stitchedBackPanorama?.base64) {
            auditImages.push({
                label: 'ZDJĘCIE PANORAMICZNE KONTRETYKIETY (ROZWINIĘTA ETYKIETA CYLINDRYCZNA — SKŁAD, CLP, SPOSÓB UŻYCIA)',
                mimeType: this._stitchedBackPanorama.mimeType || 'image/jpeg',
                base64: this._stitchedBackPanorama.base64
            });
        }
        if (Array.isArray(this._backImageAssets) && this._backImageAssets.length > 0) {
            this._backImageAssets.forEach((asset, idx) => {
                if (asset?.base64) {
                    auditImages.push({
                        label: idx === 0
                            ? 'ZDJĘCIE TYŁU / KONTRETYKIETY (SKŁAD, CLP, SPOSÓB UŻYCIA)'
                            : `ZDJĘCIE BOKU ${idx} / KONTRETYKIETY (SKŁAD, CLP, SPOSÓB UŻYCIA)`,
                        mimeType: asset.mimeType || 'image/jpeg',
                        base64: asset.base64
                    });
                }
            });
        } else if (this._backImageAsset?.base64) {
            auditImages.push({
                label: 'ZDJĘCIE TYŁU / KONTRETYKIETY (SKŁAD, CLP, SPOSÓB UŻYCIA)',
                mimeType: this._backImageAsset.mimeType || 'image/jpeg',
                base64: this._backImageAsset.base64
            });
        }
        if (auditImages.length > 0) {
            return auditImages;
        }

        const candidateSpecs = [];
        const frontUrl = pimData?.frontLabelImageUrl
            || product?.text_fields?.features?.['Zdjęcie frontu opakowania']
            || product?.text_fields?.features?.['_frontImageUrl']
            || pimData?.imageUrl
            || product?.imageUrl
            || (Array.isArray(pimData?.images) ? pimData.images[0] : null)
            || (Array.isArray(product?.images) ? product.images[0] : null);
        const dedicatedBackUrls = collectBackLabelImagesFromFeatures(
            product?.text_fields?.features || {},
            [
                pimData?.backImageUrl,
                ...(Array.isArray(pimData?.backImageUrls) ? pimData.backImageUrls : []),
                product?.backImageUrl,
                ...(Array.isArray(product?.backImageUrls) ? product.backImageUrls : [])
            ]
        );
        if (dedicatedBackUrls.length === 0) {
            const galleryFallback = (Array.isArray(pimData?.images) ? pimData.images[1] : null)
                || (Array.isArray(product?.images) ? product.images[1] : null);
            if (galleryFallback) dedicatedBackUrls.push(galleryFallback);
        }
        const cacheResolvedAsset = (isFrontFlag, mimeType, base64) => {
            if (!base64) return;
            if (isFrontFlag && !this._frontImageAsset?.base64) {
                this._frontImageAsset = { mimeType: mimeType || 'image/jpeg', base64 };
            } else if (!isFrontFlag) {
                const assetObj = { mimeType: mimeType || 'image/jpeg', base64 };
                if (!this._backImageAsset?.base64) {
                    this._backImageAsset = assetObj;
                }
                if (!Array.isArray(this._backImageAssets)) {
                    this._backImageAssets = [];
                }
                this._backImageAssets.push(assetObj);
            }
        };
        if (frontUrl) candidateSpecs.push({ url: frontUrl, label: 'ZDJĘCIE FRONTU OPAKOWANIA (ŹRÓDŁO PRAWDY)', isFront: true });
        dedicatedBackUrls.forEach((bUrl, bIdx) => {
            if (bUrl && bUrl !== frontUrl) {
                candidateSpecs.push({
                    url: bUrl,
                    label: bIdx === 0
                        ? 'ZDJĘCIE TYŁU / KONTRETYKIETY (SKŁAD, CLP, SPOSÓB UŻYCIA)'
                        : `ZDJĘCIE BOKU ${bIdx} / KONTRETYKIETY (SKŁAD, CLP, SPOSÓB UŻYCIA)`,
                    isFront: false
                });
            }
        });

        for (const spec of candidateSpecs.slice(0, 4)) {
            try {
                const rawUrl = String(spec.url || '').trim();
                if (!rawUrl) continue;
                const dataMatch = rawUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
                if (dataMatch) {
                    cacheResolvedAsset(spec.isFront, dataMatch[1], dataMatch[2]);
                    auditImages.push({
                        label: spec.label,
                        mimeType: dataMatch[1],
                        base64: dataMatch[2]
                    });
                    continue;
                }
                if (DATA_SOURCE_MODE !== 'fixture' && /^https?:\/\//i.test(rawUrl)) {
                    if (typeof visionExtractorService.fetchImageAsBase64 === 'function') {
                        const fetched = await visionExtractorService.fetchImageAsBase64(rawUrl);
                        if (fetched?.base64) {
                            const mime = fetched.mimeType || 'image/jpeg';
                            cacheResolvedAsset(spec.isFront, mime, fetched.base64);
                            auditImages.push({
                                label: spec.label,
                                mimeType: mime,
                                base64: fetched.base64
                            });
                        }
                    } else if (typeof fetch === 'function') {
                        const resp = await fetch(rawUrl, { signal: AbortSignal.timeout(8000) });
                        if (resp.ok) {
                            const buf = Buffer.from(await resp.arrayBuffer());
                            const mime = (resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
                            const b64 = buf.toString('base64');
                            cacheResolvedAsset(spec.isFront, mime, b64);
                            auditImages.push({
                                label: spec.label,
                                mimeType: mime,
                                base64: b64
                            });
                        }
                    }
                }
            } catch (imgErr) {
                console.warn(`[Orchestrator V2] Ostrzeżenie ładowania obrazu audytu (${spec.label}): ${imgErr.message}`);
            }
        }
        return auditImages.length > 0 ? auditImages : null;
    }

    emitState() {
        const logDir = path.join(__dirname, 'logs');
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
        fs.writeFileSync(path.join(logDir, `state_${this.state.pipeline_id}.json`), JSON.stringify(this.state, null, 2), 'utf8');
        
        try {
            const socketService = require('../../core/socket');
            socketService.emitToWorkspace(this.workspaceId, 'nexus-notification', { 
                type: 'PIPELINE_STATUS', 
                ean: this.gtin, 
                payload: {
                    pipeline_id: this.state.pipeline_id,
                    current_phase: this.state.current_phase,
                    active_nodes: [this.state.next_action],
                    node_status: this.state.node_status,
                    next_action: this.state.next_action,
                    hitl_alert: this.state.hitl_alert,
                    hitl_inci_candidates: this.state.hitl_inci_candidates,
                    extracted_data: this.state.extracted_data
                } 
            });
        } catch(e) {
            console.error('[Orchestrator] Błąd wysyłania socketu:', e.message);
        }
    }

    async run(pimData) {
        const chk = ean_checksum(this.gtin);
        if (!chk.valid) {
            this.state.node_status['PRE'] = 'CRITICAL_INPUT_ERROR';
            this.state.next_action = 'HALT';
            this.emitState();
            return;
        }

        this.state.node_status['PRE'] = 'OK';
        this.emitState();

        if (this.state.current_phase === PHASE_1_GROUNDING) {
            await this.runPhase1(pimData);
        }
    }

    resumeFromState(savedState) {
        if (!savedState) return;
        this.state = savedState;
        console.log(`[Orchestrator V2] Wznowiono stan dla potoku: ${this.state.pipeline_id}`);
    }

    async runPhase1(pimData) {
        if (this.state.next_action === 'RUN_EXTRACT') {
            this.state.is_full_pipeline_run = true;
        }
        const isFullPipelineRun = Boolean(this.state.is_full_pipeline_run);
        this.state.node_status['EXTRACT'] = 'RUNNING';
        this.emitState();

        if (this.workspaceId && !this.workspaceSettings && prisma?.workspace?.findUnique) {
            try {
                const wsRow = await prisma.workspace.findUnique({
                    where: { id: this.workspaceId },
                    select: { id: true, slug: true, isDefault: true, settings: true }
                });
                if (wsRow) {
                    this.workspaceIsDefault = wsRow.isDefault;
                    this.workspaceSlug = wsRow.slug;
                    this.workspaceSettings = wsRow.settings;
                    this.workspaceContentProfile = resolveWorkspaceContentProfile(wsRow);
                }
            } catch (wsErr) {
                console.warn(`[Orchestrator V2] Ostrzeżenie odczytu profilu klienta: ${wsErr.message}`);
            }
        }

        const blData = await loadProductDataAsync(this.gtin, pimData);
        let product = null;
        if (blData && blData.products) {
            product = Object.values(blData.products)[0];
        } else {
            product = blData;
        }

        // Współdzielenie WYŁĄCZNIE obiektywnych, potwierdzonych faktów z etykiety opakowania (nigdy opisów ani zdjęć!)
        if (this.workspaceId && prisma?.product?.findMany) {
            try {
                const siblingFacts = await loadSiblingPackagingFactsForEan(prisma, {
                    ean: this.gtin,
                    currentWorkspaceId: this.workspaceId
                });
                if (siblingFacts.siblingCount > 0 && siblingFacts.features && Object.keys(siblingFacts.features).length > 0) {
                    if (!product) product = { text_fields: {} };
                    if (!product.text_fields) product.text_fields = {};
                    const currFeats = { ...(product.text_fields.features || {}) };
                    let copiedFactsCount = 0;
                    for (const [fk, fv] of Object.entries(siblingFacts.features)) {
                        if (fv && (!currFeats[fk] || String(currFeats[fk]).trim() === '')) {
                            currFeats[fk] = fv;
                            copiedFactsCount++;
                        }
                    }
                    if (copiedFactsCount > 0) {
                        const siblingLabelForm = resolveLabelPhysicalForm({
                            visionFeatures: currFeats,
                            features: currFeats,
                            officialLabelName: currFeats['Nazwa produktu (Etykieta Front)'] || currFeats['Nazwa produktu (Kontretykieta)'] || ''
                        });
                        if (siblingLabelForm.isVerifiedFromLabel && siblingLabelForm.canonicalForm) {
                            const currFormNorm = String(currFeats['Postać'] || '').toLowerCase().trim();
                            if (!currFormNorm || /^(?:płyn\s+żel|żel\s+płyn)$/i.test(currFormNorm) || (siblingLabelForm.canonicalForm === 'płyn' && /^(?:żel|zel|w\s+żelu)$/i.test(currFormNorm))) {
                                currFeats['Postać'] = siblingLabelForm.canonicalForm;
                            }
                        }
                        product.text_fields.features = currFeats;
                        if (pimData) {
                            pimData.features = { ...(pimData.features || {}), ...currFeats };
                            if (pimData.text_fields) pimData.text_fields.features = currFeats;
                        }
                        console.log(`[Orchestrator V2] Uzupełniono ${copiedFactsCount} brakujących faktów z etykiety produktu EAN ${this.gtin} na podstawie zweryfikowanych danych opakowania.`);
                    }
                }
            } catch (factErr) {
                console.warn(`[Orchestrator V2] Ostrzeżenie odczytu współdzielonych faktów opakowania: ${factErr.message}`);
            }
        }

        // =========================================================================
        // KROK 0: ANALIZA WIZUALNA PRZEDNIEJ ETYKIETY (GEMINI VISION AI -> PIM SSOT)
        // =========================================================================
        const candidateImages = [];
        const dedicatedFrontImg = pimData?.frontLabelImageUrl
            || product?.text_fields?.features?.['Zdjęcie frontu opakowania']
            || product?.text_fields?.features?.['_frontImageUrl']
            || null;
        if (dedicatedFrontImg) candidateImages.push(dedicatedFrontImg);
        if (pimData?.imageUrl && !candidateImages.includes(pimData.imageUrl)) candidateImages.push(pimData.imageUrl);
        if (Array.isArray(pimData?.images)) {
            for (const img of pimData.images) {
                if (img && !candidateImages.includes(img)) candidateImages.push(img);
            }
        }
        const frontImageUrl = candidateImages.length > 0 ? candidateImages[0] : null;

        const hasFreshPreScannedFront = Boolean(
            product?.text_fields?.features?.['_labelsPreScannedAt'] &&
            product?.text_fields?.features?.['Nazwa produktu (Etykieta Front)'] &&
            !product?.text_fields?.features?.['Ostrzeżenie OCR (Etykieta)'] &&
            DATA_SOURCE_MODE !== 'fixture'
        );
        if (hasFreshPreScannedFront && this.state.node_status['A0'] !== 'OK') {
            this.state.node_status['A0'] = 'OK';
            console.log('[Orchestrator V2] Wykorzystuję wstępnie zeskanowane dane etykiety frontowej (_labelsPreScannedAt). Pomijam duplikujący skan A0.');
        }

        if (frontImageUrl && this.state.node_status['A0'] !== 'OK') {
            this.state.node_status['A0'] = 'RUNNING';
            this.emitState();

            try {
                console.log(`[Orchestrator V2] Uruchamianie Agenta 0 (Vision Extractor) dla zdjęć frontu (${candidateImages.length} kandydatów, główny: ${frontImageUrl})`);
                const visionResult = await visionExtractorService.extractFrontPackFeatures(
                    candidateImages,
                    this.gtin,
                    (msg) => console.log(msg)
                );

                if (visionResult?.capturedImage?.base64) {
                    this._frontImageAsset = visionResult.capturedImage;
                }

                if (!visionResult.skipped && visionResult.pimFeatures && Object.keys(visionResult.pimFeatures).length > 0) {
                    let currentFeatures = { ...(product?.text_fields?.features || {}) };
                    let hasNew = false;
                    const frontVisionForm = resolveLabelPhysicalForm({
                        visionFeatures: visionResult.pimFeatures,
                        features: currentFeatures,
                        officialLabelName: visionResult.pimFeatures['Nazwa produktu (Etykieta Front)'] || currentFeatures['Nazwa produktu (Etykieta Front)'] || ''
                    });
                    for (const [k, v] of Object.entries(visionResult.pimFeatures)) {
                        const isDedicatedLabelKey = /\((?:Front|Etykieta|Etykieta Front|Kontretykieta)\)$/i.test(k);
                        if (!v) continue;
                        if (!currentFeatures[k] || String(currentFeatures[k]).trim() === '') {
                            currentFeatures[k] = v;
                            hasNew = true;
                        } else if (isDedicatedLabelKey && String(currentFeatures[k]).trim() !== String(v).trim()) {
                            currentFeatures[k] = v;
                            hasNew = true;
                        } else if (k === 'Postać' && frontVisionForm.isVerifiedFromLabel && frontVisionForm.canonicalForm) {
                            const currFormLower = String(currentFeatures[k] || '').toLowerCase().trim();
                            if (/^(?:płyn\s+żel|żel\s+płyn)$/i.test(currFormLower) || (frontVisionForm.canonicalForm === 'płyn' && /^(?:żel|zel|w\s+żelu)$/i.test(currFormLower))) {
                                currentFeatures[k] = frontVisionForm.canonicalForm;
                                hasNew = true;
                            }
                        }
                    }

                    if (hasNew) {
                        try {
                            await prisma.product.updateMany({
                                where: this.workspaceId ? { workspaceId: this.workspaceId, ean: this.gtin } : { ean: this.gtin },
                                data: { features: currentFeatures }
                            });
                            console.log(`[Orchestrator V2] Zapisano ${Object.keys(visionResult.pimFeatures).length} cech z etykiety frontowej do bazy PIM (Prisma).`);
                        } catch (dbErr) {
                            console.warn(`[Orchestrator V2] Ostrzeżenie zapisu cech do bazy PIM: ${dbErr.message}`);
                        }

                        if (!product) product = { text_fields: {} };
                        if (!product.text_fields) product.text_fields = {};
                        product.text_fields.features = currentFeatures;

                        if (pimData) {
                            pimData.features = { ...(pimData.features || {}), ...currentFeatures };
                            if (pimData.text_fields) pimData.text_fields.features = currentFeatures;
                        }
                    }

                    this.state.vision_extracted_features = visionResult.pimFeatures;
                    this.state.node_status['A0'] = 'OK';
                    if (visionResult.usage) {
                        this.state.token_usage_per_node['A0'] = visionResult.usage;
                    }
                } else {
                    const skipReason = visionResult.error || visionResult.reason || 'Brak czytelnych cech na etykiecie';
                    console.warn(`[Orchestrator V2] Agent 0 nie odczytał cech (${skipReason}). Fallback do danych tekstowych PIM.`);
                    this.state.node_status['A0'] = 'FAILED_FALLBACK_TO_PIM';
                    this.state.node_warnings = this.state.node_warnings || {};
                    this.state.node_warnings['A0'] = `Brak odczytu z etykiety (${skipReason}). Zastosowano dane tekstowe PIM.`;
                }
            } catch (vErr) {
                console.warn(`[Orchestrator V2] Błąd analizy wizualnej: ${vErr.message}. Fallback do danych tekstowych PIM.`);
                this.state.node_status['A0'] = 'FAILED_FALLBACK_TO_PIM';
                this.state.node_warnings = this.state.node_warnings || {};
                this.state.node_warnings['A0'] = `Błąd analizy wizualnej: ${vErr.message}`;
            }

            if (!this.state.vision_extracted_features || Object.keys(this.state.vision_extracted_features).length === 0) {
                const featMap = product?.text_fields?.features || {};
                const seededVision = {};
                for (const [fk, fv] of Object.entries(featMap)) {
                    if (fv === undefined || fv === null || String(fv).trim() === '') continue;
                    if (/\((?:Front|Etykieta|Etykieta\s*Front|Etykieta\s*Tył|Kontretykieta)\)/i.test(fk)) {
                        seededVision[fk] = fv;
                    }
                }
                if (Object.keys(seededVision).length > 0) {
                    this.state.vision_extracted_features = seededVision;
                }
            }

            const resolveResponsiblePerson = (extractedBrand, productName, descResult) => {
                if (descResult && descResult.name && descResult.address_eu && descResult.contact) {
                    return { source: 'description', data: descResult };
                }
                const matched = brandResponsibleService.findResponsibleEntity(extractedBrand, productName);
                if (matched) {
                    return { source: 'brand_registry', data: matched };
                }
                return {
                    source: descResult?.raw_fragment ? 'description' : null,
                    data: descResult || { name: null, address_eu: null, contact: null }
                };
            };

            const interimExtracted = baselinkerExtract.extractFromFeatures(product);
            const interimDesc = baselinkerExtract.extractResponsiblePersonFromDescription(product?.text_fields?.description);
            const interimBrandName = interimExtracted.brand?.value || product?.brand?.name || '';
            const productName = product?.text_fields?.name || '';
            const interimEu = resolveResponsiblePerson(interimBrandName, productName, interimDesc);

            // --- BACK-OF-PACK VISION OCR (Skład/INCI + Ostrzeżenia + Sposób użycia) ---
            const dedicatedBackImgs = collectBackLabelImagesFromFeatures(
                product?.text_fields?.features || {},
                [
                    pimData?.backImageUrl,
                    ...(Array.isArray(pimData?.backImageUrls) ? pimData.backImageUrls : [])
                ]
            );
            const dedicatedBackImg = dedicatedBackImgs[0] || null;
            const useCombinedMultiSide = dedicatedBackImgs.length > 1;
            const backPackCandidates = [...dedicatedBackImgs];
            if (!useCombinedMultiSide) {
                for (const img of candidateImages) {
                    if (img && !backPackCandidates.includes(img)) backPackCandidates.push(img);
                }
            }

            const hasValidInci = Boolean(interimExtracted.inci?.value && baselinkerExtract.isValidInciValue(interimExtracted.inci.value));
            const hasValidWarnings = Boolean(interimExtracted.warnings?.value && String(interimExtracted.warnings.value).trim().length > 5);
            const rawExistingUsage = interimExtracted.usage?.value ? String(interimExtracted.usage.value).trim() : '';
            const hasVerifiedLabelUsage = Boolean(product?.text_fields?.features?.['Sposób użycia (Etykieta)']);
            const dosageMathCheckPhase1 = validateDosageYieldMath({
                capacityText: interimExtracted.capacity?.value || this.state.vision_extracted_features?.['Pojemność / Waga'] || product?.text_fields?.features?.['Pojemność'] || product?.text_fields?.name || '',
                yieldText: this.state.vision_extracted_features?.['Wydajność'] || product?.text_fields?.features?.['Wydajność'] || product?.text_fields?.features?.['Liczba prań'] || '',
                usageText: rawExistingUsage
            });
            let hasValidUsage = Boolean(rawExistingUsage.length > 5 && dosageMathCheckPhase1.valid);
            if (hasValidUsage && !hasVerifiedLabelUsage && DATA_SOURCE_MODE !== 'fixture' && (dedicatedBackImg || backPackCandidates.length > 1)) {
                hasValidUsage = false;
            }
            if (!dosageMathCheckPhase1.valid) {
                console.warn(`[Orchestrator V2] Wykryto niezgodność matematyczną starej instrukcji użycia (${dosageMathCheckPhase1.reason}). Wymuszam ponowny odczyt z kontretykiety!`);
                this.state.back_pack_vision_done = false;
            }

            if ((!hasValidInci || !hasValidWarnings || !hasValidUsage) && backPackCandidates.length > 0 && !this.state.back_pack_vision_done) {
                this.state.back_pack_vision_done = true;
                try {
                    console.log(`[Orchestrator V2] Brak pełnych lub spójnych danych tylnej etykiety w PIM (INCI:${hasValidInci}, Ostrzeżenia:${hasValidWarnings}, Sposób użycia:${hasValidUsage}). Uruchamianie Agenta 0 (Vision Back-of-Pack OCR) na ${backPackCandidates.length} zdjęciach...`);
                    const backFrontCtx = {
                        ...(product?.text_fields?.features || {}),
                        ...(this.state.vision_extracted_features || {}),
                        ...(interimExtracted.capacity?.value ? { 'Pojemność': interimExtracted.capacity.value } : {})
                    };
                    const visionInciRes = await visionExtractorService.extractInciFromBackPack(
                        backPackCandidates,
                        this.gtin,
                        (msg) => console.log(msg),
                        frontImageUrl,
                        {
                            frontContext: backFrontCtx,
                            frontImage: this._frontImageAsset || null,
                            productName: product?.text_fields?.name || '',
                            combineAllImages: useCombinedMultiSide
                        }
                    );

                    if (Array.isArray(visionInciRes?.capturedImages) && visionInciRes.capturedImages.length > 0) {
                        this._backImageAssets = visionInciRes.capturedImages;
                        this._backImageAsset = visionInciRes.capturedImage || visionInciRes.capturedImages[0];
                    } else if (visionInciRes?.capturedImage?.base64) {
                        this._backImageAsset = visionInciRes.capturedImage;
                        this._backImageAssets = [visionInciRes.capturedImage];
                    }
                    this._stitchedBackPanorama = visionInciRes?.stitchedPanorama?.base64 ? visionInciRes.stitchedPanorama : null;

                    if (visionInciRes && visionInciRes.found) {
                        this.state.vision_back_features = visionInciRes.pimFeatures || {};
                        if (!product) product = { text_fields: {} };
                        if (!product.text_fields) product.text_fields = {};
                        const updatedFeatures = { ...(product.text_fields.features || {}) };
                        let changed = false;

                        if (dedicatedBackImg && !updatedFeatures['Zdjęcie tyłu opakowania']) {
                            updatedFeatures['Zdjęcie tyłu opakowania'] = dedicatedBackImg;
                            changed = true;
                        }

                        if (visionInciRes.inci && !hasValidInci) {
                            const vInci = visionInciRes.inci;
                            console.log(`[Orchestrator V2] Vision Extractor odczytał Skład/INCI ze zdjęcia tyłu: ${vInci.substring(0, 80)}...`);
                            updatedFeatures['Skład/INCI'] = vInci;
                            updatedFeatures['INCI'] = vInci;
                            updatedFeatures['Skład'] = vInci;
                            interimExtracted.inci = { value: vInci, source: 'vision_packshot', matched_key: 'Skład/INCI' };
                            changed = true;
                        }

                        if (visionInciRes.warnings) {
                            const vWarn = visionInciRes.warnings;
                            if (!hasValidWarnings || !updatedFeatures['Ostrzeżenia (Etykieta)']) {
                                console.log(`[Orchestrator V2] Vision Extractor odczytał Ostrzeżenia ze zdjęcia tyłu: ${vWarn.substring(0, 80)}...`);
                                updatedFeatures['Ostrzeżenia'] = vWarn;
                                updatedFeatures['Ostrzeżenia (Etykieta)'] = vWarn;
                                interimExtracted.warnings = { value: vWarn, source: 'vision_packshot', matched_key: 'Ostrzeżenia' };
                                changed = true;
                            }
                        }

                        if (visionInciRes.usageInstructions) {
                            const vUsage = visionInciRes.usageInstructions;
                            console.log(`[Orchestrator V2] Vision Extractor odczytał Sposób użycia ze zdjęcia tyłu: ${vUsage.substring(0, 80)}...`);
                            updatedFeatures['Sposób użycia'] = vUsage;
                            updatedFeatures['Sposób użycia (Etykieta)'] = vUsage;
                            interimExtracted.usage = { value: vUsage, source: 'vision_packshot', matched_key: 'Sposób użycia' };
                            changed = true;
                        }

                        if (visionInciRes.pimFeatures) {
                            const backSyncKeys = [
                                'Przeznaczenie (Etykieta)',
                                'Wyróżniki / Certyfikaty (Etykieta)',
                                'Producent',
                                'Kraj pochodzenia (Etykieta)',
                                'Opakowanie (Etykieta)',
                                'Liczba sztuk (Etykieta)',
                                'pH (Etykieta)',
                                'Piktogramy CLP (Etykieta)',
                                'Nazwa produktu (Kontretykieta)',
                                'Pojemność nakrętki (Etykieta)',
                                'Postać (Etykieta)',
                                'Sposób użycia (Etykieta)',
                                'Ostrzeżenia (Etykieta)',
                                'Ostrzeżenie OCR (Etykieta)'
                            ];
                            for (const bk of backSyncKeys) {
                                if (visionInciRes.pimFeatures[bk]) {
                                    updatedFeatures[bk] = visionInciRes.pimFeatures[bk];
                                    changed = true;
                                }
                            }
                            if (visionInciRes.ocrDiagnostics && !visionInciRes.ocrDiagnostics.ocrQualityWarning && updatedFeatures['Ostrzeżenie OCR (Etykieta)']) {
                                delete updatedFeatures['Ostrzeżenie OCR (Etykieta)'];
                                changed = true;
                            }
                            if (visionInciRes.ocrDiagnostics?.dosageTableLegibility === 'LOW_UNREADABLE' && !visionInciRes.ocrDiagnostics?.dosageMathValid) {
                                delete updatedFeatures['Sposób użycia'];
                                delete updatedFeatures['Sposób użycia (Etykieta)'];
                                delete updatedFeatures['Pojemność nakrętki (Etykieta)'];
                                changed = true;
                            }
                            const backLabelForm = resolveLabelPhysicalForm({
                                visionFeatures: { ...(this.state.vision_extracted_features || {}), ...(visionInciRes.pimFeatures || {}) },
                                features: updatedFeatures,
                                officialLabelName: updatedFeatures['Nazwa produktu (Etykieta Front)'] || updatedFeatures['Nazwa produktu (Kontretykieta)'] || ''
                            });
                            if (backLabelForm.isVerifiedFromLabel && backLabelForm.canonicalForm) {
                                const currFormNorm = String(updatedFeatures['Postać'] || '').toLowerCase().trim();
                                if (!currFormNorm || /^(?:płyn\s+żel|żel\s+płyn)$/i.test(currFormNorm) || (backLabelForm.canonicalForm === 'płyn' && /^(?:żel|zel|w\s+żelu)$/i.test(currFormNorm))) {
                                    updatedFeatures['Postać'] = backLabelForm.canonicalForm;
                                    changed = true;
                                }
                            }
                        }

                        const detectedNoRinseFront = deterministicEngine.isNoRinseFormula({
                            productName: product?.text_fields?.name,
                            visionFeatures: this.state.vision_extracted_features || {},
                            features: updatedFeatures
                        });
                        const usageForConflictCheck = String(visionInciRes.usageInstructions || updatedFeatures['Sposób użycia'] || '').trim();
                        const hasBackRinseStep = /\b(?:dokładnie\s+spłucz|spłucz(?:\s+(?:powierzchnię|ceramikę|armaturę|całość))?\s+(?:czystą\s+)?wodą|należy\s+(?:następnie\s+)?spłukać(?:\s+(?:czystą\s+)?wodą)?|i\s+spłukać)\b/i.test(usageForConflictCheck) &&
                            !/(?:bez\s+(?:konieczności\s+)?spłukiwania|nie\s+wymaga\s+spłukiwania|bez\s+spłukiwania)/i.test(usageForConflictCheck) &&
                            !/\bspłucz\s+(?:ręce|dłonie|oczy|skórę)\b/i.test(usageForConflictCheck);
                        if (detectedNoRinseFront && hasBackRinseStep) {
                            this.state.front_back_usage_conflict = true;
                            this.state.normalization_warnings = this.state.normalization_warnings || [];
                            if (!this.state.normalization_warnings.includes('FRONT_BACK_RINSE_CONFLICT_DETECTED')) {
                                this.state.normalization_warnings.push('FRONT_BACK_RINSE_CONFLICT_DETECTED');
                            }
                            console.warn('[Orchestrator V2] Wykryto konflikt między etykietą frontową (Bez spłukiwania) a odczytem instrukcji tylnej (spłukać). Oznaczam front_back_usage_conflict.');
                        }

                        if (changed) {
                            product.text_fields.features = updatedFeatures;
                            if (pimData) {
                                pimData.features = { ...(pimData.features || {}), ...updatedFeatures };
                                if (pimData.text_fields) pimData.text_fields.features = updatedFeatures;
                            }

                            try {
                                await prisma.product.updateMany({
                                    where: this.workspaceId ? { workspaceId: this.workspaceId, ean: this.gtin } : { ean: this.gtin },
                                    data: { features: updatedFeatures }
                                });
                                console.log(`[Orchestrator V2] Zapisano odczytane z tylnej etykiety parametry (Skład/INCI, Ostrzeżenia, Sposób użycia) do bazy PIM (Prisma).`);
                            } catch (dbErr) {
                                console.warn(`[Orchestrator V2] Ostrzeżenie zapisu danych tylnej etykiety do bazy PIM: ${dbErr.message}`);
                            }
                        }
                    }
                } catch (vInciErr) {
                    console.warn(`[Orchestrator V2] Błąd skanowania Vision Back-of-Pack: ${vInciErr.message}`);
                }
            }

            const canonicalInterimName = this.resolveCanonicalNameForProduct(product);
            this.state.raw_erp_product_name = product?.text_fields?.name || null;
            this.state.extracted_data = {
                inci: interimExtracted.inci,
                mpn: interimExtracted.mpn,
                brand: interimExtracted.brand,
                capacity: interimExtracted.capacity,
                usage: interimExtracted.usage,
                warnings: interimExtracted.warnings,
                line: interimExtracted.line,
                truncated: interimExtracted.truncated,
                recovered_keys: interimExtracted.recovered_keys,
                eu_responsible_person: interimEu,
                product_name: {
                    value: canonicalInterimName || (product?.text_fields?.name ? deterministicEngine.sanitizeOfferTitle(product.text_fields.name) : null),
                    source: product?.text_fields?.name ? 'baselinker' : null,
                    matched_key: null
                },
                features: product?.text_fields?.features || {},
                vision_features: this.state.vision_extracted_features || {}
            };
            this.emitState();
        }

        const standaloneBackImgs = collectBackLabelImagesFromFeatures(
            product?.text_fields?.features || {},
            [
                pimData?.backImageUrl,
                ...(Array.isArray(pimData?.backImageUrls) ? pimData.backImageUrls : [])
            ]
        );
        const standaloneBackImg = standaloneBackImgs[0] || null;
        if (standaloneBackImgs.length > 0) {
            const checkExtracted = baselinkerExtract.extractFromFeatures(product);
            const hasVInci = Boolean(checkExtracted.inci?.value && baselinkerExtract.isValidInciValue(checkExtracted.inci.value));
            const hasVWarn = Boolean(checkExtracted.warnings?.value && String(checkExtracted.warnings.value).trim().length > 5);
            const rawStandaloneUsage = checkExtracted.usage?.value ? String(checkExtracted.usage.value).trim() : '';
            const standaloneMath = validateDosageYieldMath({
                capacityText: checkExtracted.capacity?.value || product?.text_fields?.features?.['Pojemność'] || product?.text_fields?.name || '',
                yieldText: product?.text_fields?.features?.['Wydajność'] || product?.text_fields?.features?.['Liczba prań'] || '',
                usageText: rawStandaloneUsage
            });
            let hasVUsage = Boolean(rawStandaloneUsage.length > 5 && standaloneMath.valid);
            if (hasVUsage && !product?.text_fields?.features?.['Sposób użycia (Etykieta)'] && DATA_SOURCE_MODE !== 'fixture') {
                hasVUsage = false;
            }
            if (!standaloneMath.valid) {
                this.state.back_pack_vision_done = false;
            }
            if ((!hasVInci || !hasVWarn || !hasVUsage) && !this.state.back_pack_vision_done) {
                this.state.back_pack_vision_done = true;
                try {
                    const standaloneFrontCtx = {
                        ...(product?.text_fields?.features || {}),
                        ...(this.state.vision_extracted_features || {}),
                        ...(checkExtracted.capacity?.value ? { 'Pojemność': checkExtracted.capacity.value } : {})
                    };
                    const visionInciRes = await visionExtractorService.extractInciFromBackPack(
                        standaloneBackImgs,
                        this.gtin,
                        (msg) => console.log(msg),
                        frontImageUrl,
                        {
                            frontContext: standaloneFrontCtx,
                            frontImage: this._frontImageAsset || null,
                            productName: product?.text_fields?.name || '',
                            combineAllImages: standaloneBackImgs.length > 1
                        }
                    );
                    if (Array.isArray(visionInciRes?.capturedImages) && visionInciRes.capturedImages.length > 0) {
                        this._backImageAssets = visionInciRes.capturedImages;
                        this._backImageAsset = visionInciRes.capturedImage || visionInciRes.capturedImages[0];
                    } else if (visionInciRes?.capturedImage?.base64) {
                        this._backImageAsset = visionInciRes.capturedImage;
                        this._backImageAssets = [visionInciRes.capturedImage];
                    }
                    this._stitchedBackPanorama = visionInciRes?.stitchedPanorama?.base64 ? visionInciRes.stitchedPanorama : null;
                    if (visionInciRes && visionInciRes.found) {
                        this.state.vision_back_features = visionInciRes.pimFeatures || {};
                        if (!product) product = { text_fields: {} };
                        if (!product.text_fields) product.text_fields = {};
                        const updatedFeatures = { ...(product.text_fields.features || {}) };
                        if (standaloneBackImg && !updatedFeatures['Zdjęcie tyłu opakowania']) {
                            updatedFeatures['Zdjęcie tyłu opakowania'] = standaloneBackImg;
                        }
                        if (visionInciRes.inci && !hasVInci) {
                            updatedFeatures['Skład/INCI'] = visionInciRes.inci;
                            updatedFeatures['INCI'] = visionInciRes.inci;
                            updatedFeatures['Skład'] = visionInciRes.inci;
                        }
                        if (visionInciRes.warnings && (!hasVWarn || !updatedFeatures['Ostrzeżenia (Etykieta)'])) {
                            updatedFeatures['Ostrzeżenia'] = visionInciRes.warnings;
                            updatedFeatures['Ostrzeżenia (Etykieta)'] = visionInciRes.warnings;
                        }
                        if (visionInciRes.usageInstructions) {
                            updatedFeatures['Sposób użycia'] = visionInciRes.usageInstructions;
                            updatedFeatures['Sposób użycia (Etykieta)'] = visionInciRes.usageInstructions;
                        }
                        if (visionInciRes.pimFeatures) {
                            for (const bk of ['Piktogramy CLP (Etykieta)', 'Nazwa produktu (Kontretykieta)', 'Przeznaczenie (Etykieta)', 'Wyróżniki / Certyfikaty (Etykieta)', 'Pojemność nakrętki (Etykieta)', 'Postać (Etykieta)', 'Ostrzeżenie OCR (Etykieta)']) {
                                if (visionInciRes.pimFeatures[bk]) {
                                    updatedFeatures[bk] = visionInciRes.pimFeatures[bk];
                                }
                            }
                            if (visionInciRes.ocrDiagnostics && !visionInciRes.ocrDiagnostics.ocrQualityWarning && updatedFeatures['Ostrzeżenie OCR (Etykieta)']) {
                                delete updatedFeatures['Ostrzeżenie OCR (Etykieta)'];
                            }
                            if (visionInciRes.ocrDiagnostics?.dosageTableLegibility === 'LOW_UNREADABLE' && !visionInciRes.ocrDiagnostics?.dosageMathValid) {
                                delete updatedFeatures['Sposób użycia'];
                                delete updatedFeatures['Sposób użycia (Etykieta)'];
                                delete updatedFeatures['Pojemność nakrętki (Etykieta)'];
                            }
                        }
                        const standaloneNoRinseFront = deterministicEngine.isNoRinseFormula({
                            productName: product?.text_fields?.name,
                            visionFeatures: this.state.vision_extracted_features || {},
                            features: updatedFeatures
                        });
                        const standaloneUsage = String(visionInciRes.usageInstructions || updatedFeatures['Sposób użycia'] || '').trim();
                        const standaloneBackRinse = /\b(?:dokładnie\s+spłucz|spłucz(?:\s+(?:powierzchnię|ceramikę|armaturę|całość))?\s+(?:czystą\s+)?wodą|należy\s+(?:następnie\s+)?spłukać(?:\s+(?:czystą\s+)?wodą)?|i\s+spłukać)\b/i.test(standaloneUsage) &&
                            !/(?:bez\s+(?:konieczności\s+)?spłukiwania|nie\s+wymaga\s+spłukiwania|bez\s+spłukiwania)/i.test(standaloneUsage) &&
                            !/\bspłucz\s+(?:ręce|dłonie|oczy|skórę)\b/i.test(standaloneUsage);
                        if (standaloneNoRinseFront && standaloneBackRinse) {
                            this.state.front_back_usage_conflict = true;
                            this.state.normalization_warnings = this.state.normalization_warnings || [];
                            if (!this.state.normalization_warnings.includes('FRONT_BACK_RINSE_CONFLICT_DETECTED')) {
                                this.state.normalization_warnings.push('FRONT_BACK_RINSE_CONFLICT_DETECTED');
                            }
                        }
                        product.text_fields.features = updatedFeatures;
                        if (pimData) {
                            pimData.features = { ...(pimData.features || {}), ...updatedFeatures };
                            if (pimData.text_fields) pimData.text_fields.features = updatedFeatures;
                        }
                        try {
                            await prisma.product.updateMany({
                                where: this.workspaceId ? { workspaceId: this.workspaceId, ean: this.gtin } : { ean: this.gtin },
                                data: { features: updatedFeatures }
                            });
                        } catch (dbErr) {
                            console.warn(`[Orchestrator V2] Ostrzeżenie zapisu danych tylnej etykiety do bazy PIM: ${dbErr.message}`);
                        }
                    }
                } catch (vErr) {
                    console.warn(`[Orchestrator V2] Błąd samodzielnego skanowania tylnej etykiety: ${vErr.message}`);
                }
            }
        }

        if (Array.isArray(pimData?.allegro_schema) && pimData.allegro_schema.length > 0) {
            try {
                if (!product) product = { text_fields: {} };
                if (!product.text_fields) product.text_fields = {};
                const labelSubsets = extractLabelEvidenceSubsets(
                    product.text_fields.features || {},
                    this.state.vision_extracted_features || {},
                    this.state.vision_back_features || {}
                );
                const autoMapRes = mapPackagingFeaturesToAllegroSchema({
                    allegroSchema: pimData.allegro_schema,
                    currentFeatures: product.text_fields.features || {},
                    visionFront: labelSubsets.visionFront,
                    visionBack: labelSubsets.visionBack,
                    product
                });
                this.state.auto_mapped_allegro_params = autoMapRes.mappedParams || {};
                const mappedKeys = Object.keys(this.state.auto_mapped_allegro_params);
                const overriddenKeys = Object.keys(autoMapRes.overriddenParams || {});
                const cleanedInvalid = Array.isArray(autoMapRes.cleanedInvalidParams) ? autoMapRes.cleanedInvalidParams : [];
                if (mappedKeys.length > 0 || overriddenKeys.length > 0 || cleanedInvalid.length > 0) {
                    product.text_fields.features = autoMapRes.updatedFeatures;
                    if (pimData) {
                        pimData.features = { ...(pimData.features || {}), ...autoMapRes.updatedFeatures };
                        if (pimData.text_fields) pimData.text_fields.features = autoMapRes.updatedFeatures;
                    }
                    try {
                        await prisma.product.updateMany({
                            where: this.workspaceId ? { workspaceId: this.workspaceId, ean: this.gtin } : { ean: this.gtin },
                            data: { features: autoMapRes.updatedFeatures }
                        });
                    } catch (dbErr) {
                        console.warn(`[Orchestrator V2] Auto-mapper Allegro: ostrzeżenie zapisu do bazy PIM: ${dbErr.message}`);
                    }
                    console.log(`[Orchestrator V2] Auto-mapper Allegro uzupełnił ${mappedKeys.length} parametrów z etykiety (nadpisania: ${overriddenKeys.length}, wyczyszczono błędne: ${cleanedInvalid.length}): ${[...mappedKeys, ...cleanedInvalid].join(', ')}`);
                }
            } catch (autoMapErr) {
                console.warn(`[Orchestrator V2] Ostrzeżenie auto-mappera parametrów Allegro: ${autoMapErr.message}`);
            }
        }

        const resolveResponsiblePerson = (extractedBrand, productName, descResult) => {
            if (descResult && descResult.name && /unilever\s+europe\s+b\.?v\.?/i.test(descResult.name)) {
                const itUnilever = brandResponsibleService.findResponsibleEntity('unilever', productName);
                if (itUnilever) {
                    return { source: 'brand_registry', data: itUnilever };
                }
            }
            if (descResult && descResult.name && descResult.address_eu && descResult.contact) {
                return { source: 'description', data: descResult };
            }
            const matched = brandResponsibleService.findResponsibleEntity(extractedBrand, productName);
            if (matched) {
                return { source: 'brand_registry', data: matched };
            }
            return {
                source: descResult?.raw_fragment ? 'description' : null,
                data: descResult || { name: null, address_eu: null, contact: null }
            };
        };

        const extracted = baselinkerExtract.extractFromFeatures(product);
        const descResult = baselinkerExtract.extractResponsiblePersonFromDescription(product?.text_fields?.description);
        const brandName = extracted.brand?.value || product?.brand?.name || '';
        const productName = product?.text_fields?.name || '';
        const finalEu = resolveResponsiblePerson(brandName, productName, descResult);

        if (extracted.capacity?.value) {
            const normCap = deterministicEngine.normalizeCapacityValue(
                extracted.capacity.value,
                productName,
                this.state.vision_extracted_features || {}
            );
            if (normCap) {
                extracted.capacity.value = normCap;
            }
        }
        
        const canonicalProductName = this.resolveCanonicalNameForProduct(product);
        this.state.raw_erp_product_name = product?.text_fields?.name || this.state.raw_erp_product_name || null;
        this.state.extracted_data = {
            inci: extracted.inci,
            mpn: extracted.mpn,
            brand: extracted.brand,
            capacity: extracted.capacity,
            usage: extracted.usage,
            warnings: extracted.warnings,
            line: extracted.line,
            clp_signal_word: extracted.clp_signal_word,
            clp_h_phrases: extracted.clp_h_phrases,
            clp_p_phrases: extracted.clp_p_phrases,
            clp_euh_phrases: extracted.clp_euh_phrases,
            detergent_composition: extracted.detergent_composition,
            truncated: extracted.truncated,
            recovered_keys: extracted.recovered_keys,
            eu_responsible_person: finalEu,
            product_name: {
                value: canonicalProductName || product?.text_fields?.name || null,
                source: product?.text_fields?.name ? 'baselinker' : null,
                matched_key: null
            },
            features: product?.text_fields?.features || {},
            vision_features: this.state.vision_extracted_features || {}
        };

        // --- TRASA (KROK 1) ---
        const reasons = [];
        if (this.state.extracted_data.inci?.value) {
            reasons.push('HAS_INCI');
        }
        const catKeys = ['category', 'category_id', 'group'];
        for (let key of catKeys) {
            if (product && product[key]) {
                const valStr = String(product[key]).toLowerCase();
                if (/(chemia|chemical|biob[oó]jcz|biocid|prani|laundry|detergent|czyszcz|czysto[sś][cć]|myci|odkamien|zmywark|dishwash|p[lł]yn do |kapsu[lł]k)/i.test(valStr)) {
                    reasons.push('CATEGORY_CHEMICAL');
                    break;
                }
            }
        }
        const isDetectedChemical = deterministicEngine.detectHouseholdChemical({
            productName: product?.text_fields?.name,
            category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || product?.category || product?.group,
            inci: extracted.inci?.value,
            detergentComposition: extracted.detergent_composition?.value,
            visionFeatures: this.state.vision_extracted_features || {},
            features: product?.text_fields?.features || product?.features || {},
            isChemical: Boolean(extracted.clp_signal_word?.value || product?.clp_signal_word || product?.sds_required)
        });
        if (isDetectedChemical && !reasons.includes('CATEGORY_CHEMICAL')) {
            reasons.push('CATEGORY_CHEMICAL');
        }
        reasons.push('SDS_STATUS_UNKNOWN');
        
        this.state.chemical_route_reasons = reasons;
        this.state.chemical_route = reasons.length > 0;
        // --- KONIEC TRASY ---

        // Skonsolidowany obiekt cech produktu (PIM + product + vision features)
        let featuresObj = {};
        if (pimData && pimData.features && typeof pimData.features === 'object') Object.assign(featuresObj, pimData.features);
        if (pimData && pimData['features|pl'] && typeof pimData['features|pl'] === 'object') Object.assign(featuresObj, pimData['features|pl']);
        if (typeof pimData?.text_fields?.features === 'object' && pimData?.text_fields?.features !== null) {
            Object.assign(featuresObj, pimData.text_fields.features);
        } else if (typeof pimData?.text_fields?.features === 'string') {
            try {
                Object.assign(featuresObj, JSON.parse(pimData.text_fields.features));
            } catch(e) {}
        }
        if (product?.text_fields?.features && typeof product.text_fields.features === 'object') {
            Object.assign(featuresObj, product.text_fields.features);
        }
        if (this.state.vision_extracted_features && typeof this.state.vision_extracted_features === 'object') {
            Object.assign(featuresObj, this.state.vision_extracted_features);
        }

        const missingFields = [];
        if (!this.state.extracted_data.brand.source && !product?.brand?.name && !featuresObj['Marka']) missingFields.push('brand');
        if (!this.state.extracted_data.product_name.source && !product?.text_fields?.name) missingFields.push('product_name');
        if (!this.state.extracted_data.line.source && !featuresObj['Linia']) missingFields.push('line');
        const hasOrigin = featuresObj['Kraj pochodzenia'] || featuresObj['Kraj produkcji'] || featuresObj['country_of_origin'] || featuresObj['Kraj'] || this.state.extracted_data['Kraj pochodzenia']?.value;
        if (!hasOrigin) missingFields.push('country_of_origin');
        if (!extracted?.inci?.value) missingFields.push('inci');
        if (!this.state.extracted_data.eu_responsible_person.source) missingFields.push('eu_responsible_person');

        const hasInci = Boolean(extracted?.inci?.value && baselinkerExtract.isValidInciValue(extracted.inci.value));
        const hasResponsible = Boolean(this.state.extracted_data.eu_responsible_person?.source && (this.state.extracted_data.eu_responsible_person?.data?.name || typeof this.state.extracted_data.eu_responsible_person?.data === 'string'));
        const hasBrand = Boolean(this.state.extracted_data.brand?.source || product?.brand?.name || featuresObj['Marka']);
        const hasName = Boolean(this.state.extracted_data.product_name?.source || product?.text_fields?.name);

        const criticalMissing = [];
        if (!hasInci) criticalMissing.push('inci');
        if (!hasResponsible) criticalMissing.push('eu_responsible_person');
        if (!hasBrand) criticalMissing.push('brand');
        if (!hasName) criticalMissing.push('product_name');

        // Dynamiczne wykrywanie brakujących parametrów Allegro
        if (pimData && pimData.allegro_schema) {
            const configExtract = require('./baselinker.extract.config.json');

            for (let param of pimData.allegro_schema) {
                const nameKey = param.name;
                const normNameKey = baselinkerExtract.normalizeFeatureKey(nameKey);
                
                const isInciParam = configExtract.featureSynonyms.inci.includes(normNameKey) || normNameKey.includes('sklad') || normNameKey.includes('inci');
                if (isInciParam && extracted?.inci?.value) {
                    continue;
                }

                let found = false;
                for (let k in featuresObj) {
                    if (k.toLowerCase() === nameKey.toLowerCase() && featuresObj[k]) {
                        found = true;
                        break;
                    }
                    if (baselinkerExtract.normalizeFeatureKey(k) === normNameKey && featuresObj[k]) {
                        found = true;
                        break;
                    }
                }

                // Specjalne mapowanie synonimów fizycznych packshotu z Agenta 0 (Pojemność, Postać, Zapach, Dozownik, Składniki wiodące)
                if (!found) {
                    if ((normNameKey.includes('pojemnosc') || normNameKey.includes('waga') || normNameKey === 'pojemnosc ml') && 
                        (featuresObj['Pojemność'] || featuresObj['Pojemność / Waga'] || featuresObj['Waga'] || extracted?.capacity?.value)) {
                        found = true;
                    } else if ((normNameKey.includes('postac') || normNameKey.includes('forma')) && featuresObj['Postać']) {
                        found = true;
                    } else if ((normNameKey.includes('zapach') || normNameKey.includes('aromat') || normNameKey.includes('wariant zapachowy')) && featuresObj['Zapach']) {
                        found = true;
                    } else if ((normNameKey.includes('dozownik') || normNameKey.includes('opakowanie')) && featuresObj['Dozownik']) {
                        found = true;
                    } else if ((normNameKey.includes('skladnik wiodacy') || normNameKey.includes('skladniki aktywne')) && featuresObj['Składniki wiodące (Front)']) {
                        found = true;
                    }
                }

                if (!found && param.required) {
                    missingFields.push(nameKey);
                }
            }
        }

        if (criticalMissing.length > 0 && this.state.node_status['EXTRACT'] !== 'HITL_OVERRIDDEN') {
            const osintScraper = require('../offer-optimizer/osint.scraper.service');
            const productNameForOsint = product?.text_fields?.name || "Nieznany Produkt";
            console.log(`[Orchestrator] Brakujące parametry krytyczne: ${criticalMissing.join(', ')}. Uruchamiam OSINT Scraper...`);
            const osintText = await osintScraper.searchAndExtract(this.gtin, productNameForOsint, criticalMissing);
            
            if (osintText) {
                this.state.osint_data = osintText;
                console.log(`[Orchestrator] Pomyślnie pobrano dane z OSINT (skrypt JS). Przekazywanie do Agenta 1.`);
            } else {
                console.log(`[Orchestrator] Pre-Scraper (JS) nie znalazł danych (lub wystąpił błąd pobierania). Ustawiam osint_data na pusty, Agent 1 musi użyć narzędzia googleSearch samodzielnie!`);
                this.state.osint_data = "";
            }
        }

        if (extracted?.inci?.value) {
            const inciArray = extracted.inci.value.split(',').map(i => normalizeIngredientName(i.trim())).filter(i => i);
            const gateRes = gate_ingredients(inciArray);
            if ((gateRes.status === 'BANNED_SUBSTANCE_DETECTED' || gateRes.status === 'INGREDIENT_NOT_COSMETIC') && this.state.node_status['EXTRACT'] !== 'HITL_OVERRIDDEN') {
                this.state.node_status['EXTRACT'] = 'HALTED_HITL_REQUIRED';
                this.state.hitl_alert = gateRes.status;
                this.state.hitl_substance = gateRes.substance;
                this.state.next_action = 'HALT';
                this.emitState();
                return;
            }
        }

        const inciRefService = require('./inci.reference.service.js');
        const notInGlossary = [];
        let rawInciArray = (extracted.inci.value || '').split(',').map(i => i.trim()).filter(i => i);
        
        const checkHit = (phrase) => {
            const variants = generateInciVariants(phrase);
            for (let v of variants) {
                if (inciRefService.isOfficialIngredient(v)) return true;
            }
            return false;
        };

        let i = 0;
        while (i < rawInciArray.length) {
            let rawI = rawInciArray[i];
            let found = checkHit(rawI);
            
            const checkHitExact = (phrase) => {
                let cleaned = phrase.replace(/[.,;]+$/, '').trim();
                let v = normalizeIngredientName(cleaned);
                let variants = [v];
                if (!v.endsWith('s')) variants.push(v + 's');
                if (v.endsWith('s')) variants.push(v.slice(0, -1));
                for (let variant of variants) {
                    if (inciRefService.isOfficialIngredient(variant)) return true;
                }
                return false;
            };

            if (!found) {
                if (i + 1 < rawInciArray.length) {
                    let gluedNext = rawI + ',' + rawInciArray[i+1];
                    if (checkHitExact(gluedNext)) {
                        rawInciArray[i] = gluedNext;
                        rawInciArray.splice(i+1, 1);
                        found = true;
                    }
                }
                
                if (!found && i - 1 >= 0) {
                    let gluedPrev = rawInciArray[i-1] + ',' + rawI;
                    if (checkHitExact(gluedPrev)) {
                        rawInciArray[i-1] = gluedPrev;
                        rawInciArray.splice(i, 1);
                        i--;
                        found = true;
                    }
                }
            }
            
            if (!found) {
                notInGlossary.push(rawI);
            }
            i++;
        }
        
        if (notInGlossary.length > 0) {
            this.state.normalization_warnings = this.state.normalization_warnings || [];
            this.state.normalization_warnings.push('INGREDIENT_NOT_IN_GLOSSARY: ' + notInGlossary.join(', '));
            // Omijamy halt (Zgodnie z D25 potok idzie dalej)
        }

        const eu = descResult;
        // WALIDACJA EU PRZENIESIONA NA KONIEC A1 ABY POZWOLIĆ AGENTOWI ZNALEŹĆ TE DANE
        
        this.state.node_status['EXTRACT'] = 'OK';
        this.emitState();

        // missingFields is now calculated earlier

        if (this.state.next_action === 'RUN_EXTRACT') {
            if (criticalMissing.length === 0 && !this.state.osint_data) {
                this.state.next_action = 'RUN_A2';
                this.state.node_status['A1'] = 'SKIPPED';
                this.state.token_usage_per_node['A1'] = { 
                    tokens_saved: true, 
                    reason: 'Dane krytyczne (INCI, GPSR / Podmiot Odpowiedzialny, Marka, Nazwa) obecne w PIM/rejestrze. Pominięto OSINT i Agenta 1.' 
                };
            } else {
                this.state.next_action = 'RUN_A1';
            }
            this.emitState();
        }
        
        while (this.state.next_action === 'RUN_A1') {
            const hasPimInci = Boolean(extracted?.inci?.value && baselinkerExtract.isValidInciValue(extracted.inci.value));
            const hasResponsible = Boolean(this.state.extracted_data.eu_responsible_person?.source && (this.state.extracted_data.eu_responsible_person?.data?.name || typeof this.state.extracted_data.eu_responsible_person?.data === 'string'));
            const agentData = {
                gtin_ean: this.gtin,
                product_name: product?.text_fields?.name || undefined,
                brand: extracted.brand?.value || undefined,
                manufacturer: extracted.manufacturer?.value || product?.text_fields?.features?.['Producent'] || this.state.extracted_data?.eu_responsible_person?.data?.name || undefined,
                scent: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'] || undefined,
                capacity: extracted.capacity?.value || this.state.vision_extracted_features?.['Pojemność'] || this.state.vision_extracted_features?.['Pojemność / Waga'] || undefined,
                existing_pim_inci: hasPimInci ? extracted.inci.value : undefined,
                existing_eu_responsible_person: hasResponsible ? this.state.extracted_data.eu_responsible_person.data : undefined,
                features: deterministicEngine.cleanFeaturesForPrompt(product?.text_fields?.features || {}),
                vision_features: this.state.vision_extracted_features || undefined,
                missingFields: missingFields,
                criticalMissing: criticalMissing,
                revision_loop_count: this.state.revision_loop_count
            };
            
            traceNode('1', this.gtin, 'A1_START', { missingFields, criticalMissing, osint_data: !!this.state.osint_data, loop: this.state.revision_loop_count, hasPimInci, hasResponsible });
            this.state.node_status['A1'] = this.state.revision_loop_count > 0 ? 'RETRYING' : 'RUNNING';
            this.emitState();
            
            if (this.state.osint_data) {
                agentData.osint_data = this.state.osint_data;
            }
            if (this.state.revision_loop_count > 0) {
                if (hasPimInci) {
                    agentData.revision_warning = `Poprzednie próby odnalezienia brakujących danych (GPSR / Podmiot Odpowiedzialny / logistyka) były niepełne (Próba ${this.state.revision_loop_count+1}/3). Zbadaj MINIMUM 5 KOLEJNYCH UNIKALNYCH STRON, skupiając się na podmiocie odpowiedzialnym w UE i parametrach brakujących. ZAKAZ szukania składu INCI.`;
                } else {
                    agentData.revision_warning = `Poprzednie znaleziska INCI się różniły lub były niepełne (Próba ${this.state.revision_loop_count+1}/3). Zbadaj MINIMUM 5 KOLEJNYCH UNIKALNYCH STRON. Użyj międzynarodowych synonimów w Google: 'ingredienti', 'inhaltsstoffe', 'ingredients', 'composizione' i sprawdź bezpośrednio oficjalny serwis marki lub zagraniczne drogerie, by znaleźć wariant pozwalający ustalić bezbłędny konsensus powtarzalności.`;
                }
            }
            
            const compiledA1Path = path.join(__dirname, 'prompts', 'Agent_1_compiled.md');
            const docA1Path = path.join(__dirname, 'docs', 'Agent_1_prompt_v4.md');
            let promptTemplate = fs.readFileSync(fs.existsSync(compiledA1Path) ? compiledA1Path : docA1Path, 'utf8');
            
            if (hasPimInci) {
                promptTemplate = promptTemplate.replace(
                    /(\s*\*\s*Skład INCI \(absolutny priorytet\)\.)/,
                    '\n     * Skład INCI: POMIŃ (Skład INCI został już w 100% podany w PIM - KATEGORYCZNY ZAKAZ wyszukiwania składu).'
                );
                promptTemplate = promptTemplate.replace(
                    /- WIELOJĘZYCZNA MATRYCA KWEREND[\s\S]*?(?=- CELE WYSZUKIWANIA:)/,
                    '- WIELOJĘZYCZNA MATRYCA KWEREND (MULTILINGUAL OPERATORS): Skład INCI jest już znany z PIM. KATEGORYCZNY ZAKAZ generowania kwerend o składniki w Google Search (np. ingredienti, inhaltsstoffe, ingredients)! Skup się wyłącznie na pozostałych brakach: Podmiot Odpowiedzialny w UE (GPSR), logistyka, CLP oraz missingFields.\n   '
                );
                promptTemplate = promptTemplate.replace(
                    /1\. INCI \(Skład\):[\s\S]*?(?=2\. LOGISTYKA:)/,
                    '1. INCI (Skład): ZIGNORUJ. Skład produktu został już podany i zatwierdzony w PIM (Karta Techniczna i Skład). KATEGORYCZNY ZAKAZ wyszukiwania składu w sieci, skanowania etykiet pod kątem INCI i marnowania tokenów wyszukiwarki. Zwróć pustą tablicę [] w `extracted_inci_candidates`.\n'
                );
            }

            if (hasResponsible) {
                const respData = this.state.extracted_data.eu_responsible_person.data;
                const respName = (respData && respData.name) || (typeof respData === 'string' ? respData : 'Zarejestrowany w bazie');
                promptTemplate = promptTemplate.replace(
                    /(\s*\*\s*Podmiot Odpowiedzialny w UE \(wymóg GPSR - nazwa, pełny adres, mail\/WWW\)\.)/,
                    '\n     * Podmiot Odpowiedzialny w UE: POMIŃ (Podmiot odpowiedzialny został już w 100% zidentyfikowany i zarejestrowany w bazie - KATEGORYCZNY ZAKAZ wyszukiwania w sieci).'
                );
                const beforeGpsrReplace = promptTemplate;
                promptTemplate = promptTemplate.replace(
                    /3\. GPSR & PODMIOT ODPOWIEDZIALNY W UE[\s\S]*?(?=4\. CLP\b)/,
                    `3. GPSR & PODMIOT ODPOWIEDZIALNY W UE (eu_responsible_person): ZNANY I ZMAPOWANY Z REJESTRU BAZY (${respName}).\n   - Podmiot odpowiedzialny w UE został już w 100% zidentyfikowany i zweryfikowany w rejestrze bazy: ${JSON.stringify(respData)}.\n   - KATEGORYCZNY ZAKAZ wykonywania jakichkolwiek zapytań w Google Search o podmiot odpowiedzialny, producenta, ich adresy lub telefony! Nie marnuj na to żadnych zapytań ani tokenów.\n   - W polu \`eu_responsible_person\` przepisz dokładnie ten obiekt przekazany w danych lub null, skupiając się wyłącznie na pozostałych brakach.\n`
                );
                if (beforeGpsrReplace === promptTemplate) {
                    promptTemplate += `\n\n### 🛡️ PODMIOT ODPOWIEDZIALNY W UE (GPSR) ZAPISANY W BAZIE:\nPodmiot odpowiedzialny: ${respName} (${JSON.stringify(respData)}). KATEGORYCZNY ZAKAZ generowania kwerend w Google Search dotyczących podmiotu odpowiedzialnego, producenta lub ich adresów.\n`;
                }
            }

            if (this.state.vision_extracted_features && Object.keys(this.state.vision_extracted_features).length > 0) {
                const keysList = Object.entries(this.state.vision_extracted_features).map(([k, v]) => `${k}: "${v}"`).join(', ');
                promptTemplate += `\n\n### 🛡️ ZWERYFIKOWANE CECHY FIZYCZNE PACKSHOTU (AGENT 0 - VISION AI):\nNastępujące cechy fizyczne zostały odczytane w 100% ze zdjęcia frontowego packshotu: ${keysList}.\nKATEGORYCZNY ZAKAZ ich wyszukiwania w Google ani nadpisywania halucynacjami z sieci. Skup się wyłącznie na pozostałych brakach (GPSR, Podmiot Odpowiedzialny w UE, logistyka, wymiary).\n`;
            }

            const prompt = promptTemplate.replace('{{SKU_DATA}}', JSON.stringify(agentData, null, 2));
            
            try {
                const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                    agentId: "1",
                    prompt,
                    schema: a1Schema
                });
                
                traceNode('1', this.gtin, 'A1_RAW_RESULT', result);
                
                const warnings = [];
                const deepNormalize = (obj, path = "") => {
                    for (let k in obj) {
                        if (obj[k] !== null && typeof obj[k] === 'object' && !Array.isArray(obj[k])) {
                            deepNormalize(obj[k], path ? `${path}.${k}` : k);
                        } else if (typeof obj[k] === 'string') {
                            const t = obj[k].trim().toLowerCase();
                            if (t === '' || ['null', 'none', 'n/a', 'brak'].includes(t)) {
                                obj[k] = null;
                                warnings.push(path ? `${path}.${k}` : k);
                            }
                        }
                    }
                };
                deepNormalize(result);

                if (result.research_sources_used && Array.isArray(result.research_sources_used)) {
                    const originalSources = [...result.research_sources_used];
                    result.research_sources_used = result.research_sources_used.filter(src => {
                        try {
                            const u = new URL(src.startsWith('http') ? src : 'http://' + src);
                            if (!u.hostname.includes('.') || u.hostname.includes('..') || u.hostname.startsWith('.')) throw new Error('invalid');
                            const domain = u.hostname.toLowerCase();
                            if (FORBIDDEN_SOURCES.some(f => new RegExp(f, 'i').test(domain))) return false;
                            return true;
                        } catch {
                            warnings.push('INVALID_SOURCE_DOMAIN: ' + src);
                            return false;
                        }
                    });
                    const removed = originalSources.filter(s => !result.research_sources_used.includes(s));
                    if (removed.length > 0) warnings.push('removed_forbidden_sources: ' + removed.join(', '));
                    // P1_SOURCE_CHECK usunięty zgodnie z żądaniem (adres URL nie musi zawierać nazwy marki)
                }

                if (result.pipeline_id !== this.state.pipeline_id) {
                    result.pipeline_id = this.state.pipeline_id;
                    warnings.push('pipeline_id_overwritten');
                }

                const allowedKeys = ['country_of_origin', 'research_sources_used', 'extracted_inci_candidates', 'eu_responsible_person', 'logistics', 'compliance', 'missing_parameters'];
                const finalResult = {};
                for (let k of Object.keys(result)) {
                    if (allowedKeys.includes(k)) finalResult[k] = { value: result[k], source: "a1" };
                    else warnings.push('A1_FIELD_REJECTED: ' + k);
                }
                for (let k in result) delete result[k];
                Object.assign(result, finalResult);

                if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];
                traceNode('1', this.gtin, 'A1_WARNINGS_AND_NORMALIZATION', warnings);
                this.state.token_usage_per_node['A1'] = usage;
                this.state.a1_result = result;

                if (result.country_of_origin && result.country_of_origin.value) {
                    let countryVal = result.country_of_origin.value;
                    const mfrName = String(result.eu_responsible_person?.value?.name || this.state.extracted_data.eu_responsible_person?.data?.name || product?.text_fields?.features?.['Producent'] || '');
                    const prodName = String(extracted.product_name?.value || product?.text_fields?.name || '');
                    const regEntity = brandResponsibleService.findResponsibleEntity(extracted.brand?.value || product?.brand?.name, prodName);
                    const isKnownItalianRegistry = Boolean(regEntity && /italia|w[łl]och|italy/i.test(`${regEntity.address_eu || ''} ${regEntity.country || ''}`));
                    if ((isKnownItalianRegistry || /unilever\s+italia/i.test(mfrName) || /italia|włoch/i.test(mfrName) || /anticalcare|candeggina|sgrassatore|con\s+aceto/i.test(prodName)) && /niderland|holand/i.test(countryVal)) {
                        countryVal = 'Włochy';
                    }
                    this.state.extracted_data.country_of_origin = {
                        value: countryVal,
                        source: 'osint_a1'
                    };
                    this.state.extracted_data['Kraj pochodzenia'] = {
                        value: countryVal,
                        source: 'osint_a1'
                    };
                }

                if (result.missing_parameters && typeof result.missing_parameters.value === 'object') {
                    for (let key of Object.keys(result.missing_parameters.value)) {
                        this.state.extracted_data[key] = {
                            value: result.missing_parameters.value[key],
                            source: 'osint_a1'
                        };
                    }
                }
                
                if (result.eu_responsible_person && result.eu_responsible_person.value && typeof result.eu_responsible_person.value === 'object' && result.eu_responsible_person.value.name) {
                    this.state.extracted_data.eu_responsible_person = {
                        data: result.eu_responsible_person.value,
                        source: 'osint_a1'
                    };
                    const activeBrand = extracted.brand?.value || product?.brand?.name || '';
                    if (activeBrand) {
                        brandResponsibleService.registerDiscoveredEntity(activeBrand, result.eu_responsible_person.value);
                    }
                }
                
                if (result.logistics && result.logistics.value && typeof result.logistics.value === 'object') {
                    this.state.extracted_data.logistics = {
                        data: result.logistics.value,
                        source: 'osint_a1'
                    };
                    if (result.logistics.value.net_capacity_or_weight) {
                        this.state.extracted_data['Pojemność'] = {
                            value: result.logistics.value.net_capacity_or_weight,
                            source: 'osint_a1'
                        };
                        this.state.extracted_data['capacity'] = {
                            value: result.logistics.value.net_capacity_or_weight,
                            source: 'osint_a1'
                        };
                    }
                }
                
                if (result.compliance && result.compliance.value && typeof result.compliance.value === 'object') {
                    this.state.extracted_data.compliance = {
                        data: result.compliance.value,
                        source: 'osint_a1'
                    };
                }
                
                // --- WERYFIKACJA INCI ZE SKRYPTU (Zlecona przez A1 OSINT) ---
                traceInci(this.gtin, 'A1_RAW_OUTPUT_CANDIDATES', result.extracted_inci_candidates);

                if (hasPimInci) {
                    console.log(`[Orchestrator] Skład INCI podany w PIM (${extracted.inci.value.substring(0, 50)}...). Pomijam ewaluację kandydatów OSINT i chronię stan PIM przed nadpisaniem.`);
                    this.state.extracted_data.inci = extracted.inci;
                    traceInci(this.gtin, 'INCI_PRESERVED_FROM_PIM', this.state.extracted_data.inci);
                } else {
                    const candidatesRaw = (result.extracted_inci_candidates && result.extracted_inci_candidates.value && Array.isArray(result.extracted_inci_candidates.value)) ? result.extracted_inci_candidates.value : [];
                    let candidates = candidatesRaw.map(c => Array.isArray(c) ? c.map(i => i.replace(/^\d+\.\s*/, '')).join(', ') : (typeof c === 'string' ? c.replace(/^\d+\.\s*/, '') : c));
                    
                    // --- FILTRACJA STARYCH / WYCOFANYCH FORMUŁ (Lilial / Butylphenyl Methylpropional - zakaz UE od 01.03.2022) ---
                    if (candidates.length > 0) {
                        const legalCandidates = candidates.filter(c => !hasBannedLilial(c));
                        if (legalCandidates.length > 0 && legalCandidates.length < candidates.length) {
                            const discarded = candidates.filter(c => hasBannedLilial(c));
                            console.log(`[Orchestrator V2] Odrzucono ${discarded.length} starych/wycofanych wariantów INCI zawierających zakazany BUTYLPHENYL METHYLPROPIONAL (Lilial, zakaz UE od 2022). Pozostało ${legalCandidates.length} wariantów nowej formuły.`);
                            traceInci(this.gtin, 'A1_DISCARDED_LILIAL_CANDIDATES', discarded);
                            candidates = legalCandidates;
                        } else if (legalCandidates.length === 0 && candidates.some(c => hasBannedLilial(c))) {
                            console.warn(`[Orchestrator V2] Wszyscy kandydaci INCI (${candidates.length}) zawierają zakazany BUTYLPHENYL METHYLPROPIONAL (Lilial). Wymagana reformulacja lub weryfikacja HITL.`);
                            traceInci(this.gtin, 'A1_ALL_CANDIDATES_HAVE_LILIAL', candidates);
                        }
                    }

                    if (candidates.length > 0) {
                        this.state.last_inci_candidates = candidates;
                    } else if (this.state.last_inci_candidates && this.state.last_inci_candidates.length > 0) {
                        candidates.push(...this.state.last_inci_candidates);
                        this.state.revision_loop_count = 2; // Wymuś koniec prób i przejście do HITL
                    }

                    traceInci(this.gtin, 'A1_MAPPED_CANDIDATES', candidates);

                    if (candidates.length > 0) {
                        let selectedInci = candidates[0];
                        let foundMatch = false;
                        
                        if (candidates.length > 1) {
                            const getWords = (str) => new Set(str.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(w => w.length > 2));
                            for (let i = 0; i < candidates.length; i++) {
                                const wordsI = getWords(candidates[i]);
                                for (let j = i + 1; j < candidates.length; j++) {
                                    const wordsJ = getWords(candidates[j]);
                                    let intersection = new Set([...wordsI].filter(x => wordsJ.has(x)));
                                    let union = new Set([...wordsI, ...wordsJ]);
                                    let sim = intersection.size / (union.size || 1);
                                    
                                    // Uelastyczniony próg konsensusu: 0.65 (65% powtarzalności)
                                    // Pokrywa synonimy (np. optical brightener vs fluorescent brightener) oraz drobne reformulacje
                                    if (sim >= 0.65) { 
                                        selectedInci = candidates[i].length > candidates[j].length ? candidates[i] : candidates[j];
                                        foundMatch = true;
                                        console.log(`[Orchestrator V2] Znaleziono spójną parę INCI (podobieństwo: ${(sim * 100).toFixed(1)}%). Akceptacja dłuższego wariantu.`);
                                        break;
                                    }
                                }
                                if (foundMatch) break;
                            }

                            // Fallback gdy żaden match nie przekroczył 0.65, ale kandydaci są poprawnymi składami
                            if (!foundMatch) {
                                const validCandidates = candidates.filter(c => 
                                    baselinkerExtract.isValidInciValue(c) && 
                                    !hasBannedLilial(c) && 
                                    ((c.match(/,/g) || []).length + 1) >= 4
                                );

                                if (validCandidates.length >= 2) {
                                    for (let i = 0; i < validCandidates.length; i++) {
                                        const wordsI = getWords(validCandidates[i]);
                                        for (let j = i + 1; j < validCandidates.length; j++) {
                                            const wordsJ = getWords(validCandidates[j]);
                                            let intersection = new Set([...wordsI].filter(x => wordsJ.has(x)));
                                            let union = new Set([...wordsI, ...wordsJ]);
                                            let sim = intersection.size / (union.size || 1);
                                            
                                            if (sim >= 0.45) {
                                                selectedInci = validCandidates[i].length > validCandidates[j].length ? validCandidates[i] : validCandidates[j];
                                                foundMatch = true;
                                                console.log(`[Orchestrator V2] Wykryto warianty składu z tego samego produktu (podobieństwo: ${(sim * 100).toFixed(1)}%). Akceptacja bezpiecznego, pełniejszego wariantu bez blokowania potoku.`);
                                                break;
                                            }
                                        }
                                        if (foundMatch) break;
                                    }
                                }
                            }
                        } else if (candidates.length === 1) {
                            // Pojedynczy, ale kompletny skład z zaufanego źródła
                            const singleCandidate = candidates[0];
                            const singleItemCount = (singleCandidate.match(/,/g) || []).length + 1;
                            const isStructurallyValid = baselinkerExtract.isValidInciValue(singleCandidate);
                            const hasNoLilial = !hasBannedLilial(singleCandidate);
                            
                            // Jeśli skład ma co najmniej 4 składniki, jest poprawną strukturą INCI i nie zawiera Lilialu
                            if (isStructurallyValid && singleItemCount >= 4 && hasNoLilial) {
                                selectedInci = singleCandidate;
                                foundMatch = true;
                                console.log(`[Orchestrator V2] Znaleziono 1 kompletny, poprawny skład INCI (${singleItemCount} składników) spełniający normy. Akceptacja bez wymuszania retry.`);
                            }
                        }
                        
                        if (!foundMatch && this.state.node_status['A1'] !== 'HITL_OVERRIDDEN') {
                            if (this.state.revision_loop_count < 2) {
                                this.state.revision_loop_count++;
                                this.state.next_action = 'RUN_A1';
                                this.state.node_status['A1'] = 'RETRYING';
                                traceNode('1', this.gtin, 'A1_INCI_CONFLICT_RETRY', { count: this.state.revision_loop_count });
                                console.log(`[Orchestrator] Sprzeczne/pojedyncze INCI z OSINT (próba ${this.state.revision_loop_count}). Brak spójnej pary. Ponawiam OSINT...`);
                                continue; // Pętla wraca do RUN_A1
                            } else {
                                this.state.hitl_inci_candidates = candidates;
                                const preview1 = candidates[0] ? candidates[0].substring(0, 150) + (candidates[0].length > 150 ? '...' : '') : 'Brak';
                                const preview2 = candidates.length > 1 ? candidates[1].substring(0, 150) + (candidates[1].length > 150 ? '...' : '') : 'Brak drugiego wariantu';
                                this.state.hitl_alert = `OSINT_CONFLICTING_INCI_MAX_RETRYS: Po ${this.state.revision_loop_count + 1} próbach nie udało się znaleźć spójnej pary składów (lub znaleziono tylko jedno źródło). Sprawdź ręcznie i zatwierdź.\n[Wersja 1]: ${preview1}\n[Wersja 2]: ${preview2}`;
                                this.state.node_status['A1'] = 'HALTED_HITL_REQUIRED';
                                traceNode('1', this.gtin, 'A1_HALT_TRIGGERED', 'Brak spójnej pary INCI po max próbach. Wersja 1: ' + preview1 + ', Wersja 2: ' + preview2);
                                this.state.next_action = 'HALT';
                                this.emitState();
                                return;
                            }
                        }
                        
                        const polishPattern = /\b(woda|kwas|ekstrakt|olej|sok|gliceryna|masło|maslo|liść|lisc|korzeń|korzen|wyciąg|wyciag)\b/i;
                        if (polishPattern.test(selectedInci) && this.state.node_status['A1'] !== 'HITL_OVERRIDDEN') {
                            this.state.hitl_alert = 'OSINT_TRANSLATED_INCI_ERROR: Wykryto polskie tłumaczenie w składzie INCI (niedozwolone). Zaktualizuj na oryginalny skład łaciński/angielski.';
                            this.state.node_status['A1'] = 'HALTED_HITL_REQUIRED';
                            traceNode('1', this.gtin, 'A1_HALT_TRIGGERED', 'Wykryto polskie tłumaczenie w składzie INCI: ' + selectedInci);
                            this.state.next_action = 'HALT';
                            this.emitState();
                            return;
                        }

                        // --- WALIDACJA SPÓJNOŚCI COSING PO OSINT (KRYTYCZNE ZABEZPIECZENIE V2) ---
                        const rawInciArrOSINT = selectedInci.split(',').map(i => i.trim()).filter(i => i);
                        const gateResOSINT = gate_ingredients(rawInciArrOSINT.map(normalizeIngredientName));
                        if ((gateResOSINT.status === 'BANNED_SUBSTANCE_DETECTED' || gateResOSINT.status === 'INGREDIENT_NOT_COSMETIC')) {
                            // Nie przerywamy od razu, dodamy do zagregowanego błędu poniżej
                            this.state.hitl_substance = gateResOSINT.substance;
                            this.state.aggregated_hitl_errors = this.state.aggregated_hitl_errors || [];
                            this.state.aggregated_hitl_errors.push(gateResOSINT.status + ' FOUND IN OSINT INCI (CMR / Banned)');
                            traceNode('1', this.gtin, 'A1_COSING_GATE_HIT', gateResOSINT);
                        }
                        
                        const inciRefOSINT = require('./inci.reference.service.js');
                        let oIdx = 0;
                        const notInGlossaryOSINT = [];
                        const checkHitExactOSINT = (phrase) => {
                            let cleaned = phrase.replace(/[.,;]+$/, '').trim();
                            let v = normalizeIngredientName(cleaned);
                            let variants = [v];
                            if (!v.endsWith('s')) variants.push(v + 's');
                            if (v.endsWith('s')) variants.push(v.slice(0, -1));
                            for (let variant of variants) {
                                if (inciRefOSINT.isOfficialIngredient(variant)) return true;
                            }
                            return false;
                        };
                        
                        while (oIdx < rawInciArrOSINT.length) {
                            let rawI = rawInciArrOSINT[oIdx];
                            let found = checkHitExactOSINT(rawI);
                            if (!found) {
                                if (oIdx + 1 < rawInciArrOSINT.length) {
                                    let gluedNext = rawI + ',' + rawInciArrOSINT[oIdx+1];
                                    if (checkHitExactOSINT(gluedNext)) {
                                        rawInciArrOSINT[oIdx] = gluedNext;
                                        rawInciArrOSINT.splice(oIdx+1, 1);
                                        found = true;
                                    }
                                }
                                if (!found && oIdx - 1 >= 0) {
                                    let gluedPrev = rawInciArrOSINT[oIdx-1] + ',' + rawI;
                                    if (checkHitExactOSINT(gluedPrev)) {
                                        rawInciArrOSINT[oIdx-1] = gluedPrev;
                                        rawInciArrOSINT.splice(oIdx, 1);
                                        oIdx--;
                                        found = true;
                                    }
                                }
                            }
                            if (!found) notInGlossaryOSINT.push(rawI);
                            oIdx++;
                        }
                        if (notInGlossaryOSINT.length > 0) {
                            this.state.normalization_warnings = this.state.normalization_warnings || [];
                            this.state.normalization_warnings.push('INGREDIENT_NOT_IN_GLOSSARY_OSINT: ' + notInGlossaryOSINT.join(', '));
                            traceNode('1', this.gtin, 'A1_GLOSSARY_WARNING', notInGlossaryOSINT);
                        }
                        
                        // Nadpisanie zmiennej przefiltrowanym, spójnym tekstem
                        selectedInci = rawInciArrOSINT.join(', ');
                        // --------------------------------------------------------
                        
                        this.state.extracted_data.inci = { value: selectedInci, source: 'osint_a1' };
                        traceInci(this.gtin, 'INCI_SAVED_TO_STATE', this.state.extracted_data.inci);
                    } else {
                        traceInci(this.gtin, 'A1_RETURNED_EMPTY_CANDIDATES', 'Brak kandydatów INCI w odp.');
                    }
                }
                
                // Sprawdzamy czy po OSINCIE nadal brakuje kluczowych pól i agregujemy błędy
                const stillMissing = [];
                if (!this.state.extracted_data.inci?.value) stillMissing.push('INCI');
                
                // Weryfikacja EU Responsible Person po A1
                const finalEu = this.state.extracted_data.eu_responsible_person?.data || {};
                if (!finalEu.name || !finalEu.address_eu || !finalEu.contact) {
                    stillMissing.push('Osoba Odpowiedzialna (Brak/Niepełne)');
                } else {
                    const euSanity = validate_eu_responsible_person(finalEu);
                    if (!euSanity.valid) stillMissing.push('Osoba Odpowiedzialna (Zły format)');
                }
                
                // Weryfikacja braków dynamicznych Allegro (jeśli A1 ich nie znalazł, ale miały być z osint_a1)
                for (let missingOfAllegro of missingFields) {
                    if (missingOfAllegro !== 'brand' && missingOfAllegro !== 'product_name' && missingOfAllegro !== 'line' && missingOfAllegro !== 'country_of_origin' && missingOfAllegro !== 'inci' && missingOfAllegro !== 'eu_responsible_person') {
                        if (!this.state.extracted_data[missingOfAllegro]?.value) {
                            stillMissing.push(missingOfAllegro);
                        }
                    }
                }
                
                this.state.aggregated_hitl_errors = this.state.aggregated_hitl_errors || [];
                if (stillMissing.length > 0) {
                    this.state.aggregated_hitl_errors.push('Brakuje: ' + stillMissing.join(', '));
                    traceNode('1', this.gtin, 'A1_STILL_MISSING', stillMissing);
                }
                
                if (this.state.aggregated_hitl_errors.length > 0 && this.state.node_status['A1'] !== 'HITL_OVERRIDDEN') {
                    this.state.hitl_alert = 'Wymagana uwaga operatora. Wykryto problemy: ' + this.state.aggregated_hitl_errors.join(' | ');
                    this.state.node_status['A1'] = 'HALTED_HITL_REQUIRED';
                    traceNode('1', this.gtin, 'A1_HALT_TRIGGERED', 'Zagregowane błędy: ' + this.state.aggregated_hitl_errors.join(' | '));
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return;
                }
                
                if (this.state.next_action !== 'HALT') {
                    traceNode('1', this.gtin, 'A1_COMPLETED_SUCCESSFULLY', 'Przejście do A2');
                    this.state.node_status['A1'] = 'OK';
                    this.state.next_action = 'RUN_A2';
                    this.emitState();
                }
            } catch (e) {
                console.log('⚠️ BŁĄD PHASE 1 (OSINT): ' + e.message);
                
                try {
                    const errorLogDir = path.join(__dirname, 'logs', 'agents_errors');
                    if (!fs.existsSync(errorLogDir)) fs.mkdirSync(errorLogDir, { recursive: true });
                    const errorLogPath = path.join(errorLogDir, `Agent_1_Error_${this.gtin}.log`);
                    const timestamp = new Date().toISOString();
                    const errorPayload = `[${timestamp}] PIPELINE: ${this.state.pipeline_id}\nERROR: ${e.message}\nSTACK: ${e.stack}\n======================================\n`;
                    fs.appendFileSync(errorLogPath, errorPayload, 'utf8');
                } catch (fsError) {
                    console.error('⚠️ KRYTYCZNY BŁĄD SYSTEMU PLIKÓW - Nie udało się zapisać logu błędu Agenta 1:', fsError.message);
                }

                this.state.a1_result = {};
                if (!this.state.extracted_data.inci?.value) {
                    console.log('⚠️ BRAK INCI PO BŁĘDZIE A1 -> ZATRZYMUJĘ POTOK.');
                    this.state.node_status['A1'] = 'HALTED_HITL_REQUIRED';
                    traceNode('1', this.gtin, 'A1_HALT_TRIGGERED', 'Błąd OSINT i brak INCI w systemie. Exception: ' + e.message);
                    this.state.hitl_alert = 'CRITICAL_MISSING_INCI: Brak składu (INCI) w PIM i błąd OSINT (' + e.message + '). Uzupełnij dane.';
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return;
                } else {
                    console.log('⚠️ BŁĄD PHASE 1 (OSINT) -> Pomijam i idę do A2 (INCI JEST).');
                    traceNode('1', this.gtin, 'A1_ERROR_IGNORED', 'Błąd OSINT zignorowany (INCI było już wcześniej): ' + e.message);
                    this.state.node_status['A1'] = 'ERROR_IGNORED';
                    this.state.hitl_alert = 'OSINT Pominęty: ' + e.message;
                    this.state.next_action = 'RUN_A2';
                    this.emitState();
                }
            }
        }

        // --- KROK 2: A2 ---
        if (this.state.next_action === 'RUN_A2') {
            this.state.node_status['A2'] = 'RUNNING';
            this.emitState();
            if (!this.state.extracted_data.inci?.value) {
                console.log('⚠️ BLOKADA KRYTYCZNA: Próba przejścia do A2 bez INCI.');
                this.state.node_status['A1'] = 'CRITICAL_MISSING_INCI';
                this.state.hitl_alert = 'Nie można kontynuować potoku bez składu INCI. Zaktualizuj PIM.';
                this.state.next_action = 'HALT';
                this.emitState();
                return;
            }
            const hasExternalReviews = Array.isArray(pimData?.reviews) && pimData.reviews.length > 0;
            if (isFullPipelineRun && !hasExternalReviews) {
                console.log(`[Orchestrator V2] ⚡ Deterministyczny moduł VoC/Pratfall dla EAN ${this.gtin} (brak zewnętrznych recenzji w PIM -> 0 tokenów).`);
                this.state.a2_result = deterministicEngine.buildDeterministicA2Result({
                    productName: product?.text_fields?.name,
                    brand: extracted.brand?.value || product?.brand?.name,
                    isChemical: Boolean(this.state.chemical_route_reasons?.includes('CATEGORY_CHEMICAL')),
                    inci: this.state.extracted_data.inci?.value,
                    detergentComposition: this.state.extracted_data.detergent_composition?.value,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || {}
                });
                this.state.token_usage_per_node['A2'] = {
                    promptTokenCount: 0,
                    candidatesTokenCount: 0,
                    totalTokenCount: 0,
                    tokens_saved: true,
                    reason: 'Deterministyczny moduł VoC/Pratfall (brak zewnętrznych recenzji w PIM)'
                };
                this.state.node_status['A2'] = 'OK';
                this.state.next_action = 'RUN_A4';
                this.emitState();
            } else {
                const agent2Data = {
                    gtin_ean: this.gtin,
                    product_name: product?.text_fields?.name || undefined,
                    brand: extracted.brand?.value || undefined
                };
                if (this.state.vision_extracted_features && Object.keys(this.state.vision_extracted_features).length > 0) {
                    const cleanedVisionA2 = deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features);
                    if (Object.keys(cleanedVisionA2).length > 0) {
                        agent2Data.physical_grounding_context = {
                            ...cleanedVisionA2,
                            _instruction: "UWAGA: Poniższe parametry fizyczne z etykiety frontowej packshotu służą wyłącznie jako kotwica weryfikacyjna wariantu (aby odrzucić opinie dotyczące innych formatów, np. saszetek uzupełniających lub innych wariantów zapachowych). ZAKAZ ograniczania analizy VoC tylko do nich. Przeanalizuj pełne, holistyczne doświadczenia klientów z działania, właściwości i użytkowania produktu na rynku."
                        };
                    }
                }
                
                const prompt2Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_2_compiled.md'), 'utf8');
                const prompt2 = prompt2Template.replace('{{SKU_DATA}}', JSON.stringify(agent2Data, null, 2));

                try {
                    const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                        agentId: "2",
                        prompt: prompt2,
                        schema: a2Schema
                    });
                    
                    const warnings = [];
                    
                    if (result.pipeline_id) {
                        warnings.push('A2_FIELD_REJECTED: pipeline_id');
                        delete result.pipeline_id;
                    }
                    if (result.gtin_ean) {
                        warnings.push('A2_FIELD_REJECTED: gtin_ean');
                        delete result.gtin_ean;
                    }

                    const allowedKeysA2 = [
                        'sentiment_available', 'total_reviews_analyzed', 'average_rating',
                        'social_proof_matrix', 'safety_signals_detected', 'scraped_sources'
                    ];
                    for (let k of Object.keys(result)) {
                        if (!allowedKeysA2.includes(k)) {
                            warnings.push('A2_FIELD_REJECTED: ' + k);
                            delete result[k];
                        }
                    }

                    if (result.social_proof_matrix) {
                        const spm = result.social_proof_matrix;
                        if (Array.isArray(spm.raw_customer_delights) && spm.raw_customer_delights.length > 5) {
                            spm.raw_customer_delights = spm.raw_customer_delights.slice(0, 5);
                            warnings.push('A2_LIMIT_TRUNCATED: raw_customer_delights');
                        }
                        if (Array.isArray(spm.real_life_use_cases) && spm.real_life_use_cases.length > 4) {
                            spm.real_life_use_cases = spm.real_life_use_cases.slice(0, 4);
                            warnings.push('A2_LIMIT_TRUNCATED: real_life_use_cases');
                        }
                        if (Array.isArray(spm.competitor_pain_points_eliminated) && spm.competitor_pain_points_eliminated.length > 4) {
                            spm.competitor_pain_points_eliminated = spm.competitor_pain_points_eliminated.slice(0, 4);
                            warnings.push('A2_LIMIT_TRUNCATED: competitor_pain_points_eliminated');
                        }
                        if (Array.isArray(spm.authentic_minor_flaws) && spm.authentic_minor_flaws.length > 2) {
                            spm.authentic_minor_flaws = spm.authentic_minor_flaws.slice(0, 2);
                            warnings.push('A2_LIMIT_TRUNCATED: authentic_minor_flaws');
                        }
                    }
                    if (Array.isArray(result.scraped_sources)) {
                        result.scraped_sources = result.scraped_sources.filter(src => {
                            try {
                                const u = new URL(src.startsWith('http') ? src : 'http://' + src);
                                if (!u.hostname.includes('.') || u.hostname.includes('..') || u.hostname.startsWith('.')) throw new Error('invalid');
                                return true;
                            } catch {
                                warnings.push('INVALID_SOURCE_DOMAIN: ' + src);
                                return false;
                            }
                        });
                        if (result.scraped_sources.length > 6) {
                            result.scraped_sources = result.scraped_sources.slice(0, 6);
                            warnings.push('A2_LIMIT_TRUNCATED: scraped_sources');
                        }
                    }
                    if (Array.isArray(result.safety_signals_detected) && result.safety_signals_detected.length > 3) {
                        result.safety_signals_detected = result.safety_signals_detected.slice(0, 3);
                        warnings.push('A2_LIMIT_TRUNCATED: safety_signals_detected');
                    }

                    if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];
                    this.state.token_usage_per_node['A2'] = usage;
                    this.state.a2_result = result;
                    
                    if (result.safety_signals_detected && result.safety_signals_detected.length > 0) {
                        if (this.state.node_status['A2'] !== 'HITL_OVERRIDDEN') {
                            this.state.node_status['A2'] = 'HALTED_HITL_REQUIRED';
                            this.state.hitl_alert = 'SAFETY_SIGNAL_IN_REVIEWS';
                            this.state.next_action = 'HALT';
                            this.emitState();
                            return;
                        }
                    }

                    this.state.node_status['A2'] = 'OK';
                    this.state.next_action = 'RUN_A4';
                    this.emitState();
                } catch (e) {
                    this.state.node_status['A2'] = 'ERROR';
                    this.state.hitl_alert = e.message;
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return;
                }
            }
        }
        
        // --- KROK 3: A4 ---
        if (this.state.next_action === 'RUN_A4') {
            if (!this.state.chemical_route) {
                this.state.node_status['A4'] = 'SKIPPED';
                this.state.next_action = 'RUN_A5';
                this.emitState();
            } else {
                this.state.node_status['A4'] = 'RUNNING';
                this.emitState();
                const isActualHouseholdChemicalA4 = deterministicEngine.detectHouseholdChemical({
                    isChemical: Boolean(
                        this.state.chemical_route_reasons?.includes('CATEGORY_CHEMICAL') || 
                        product?.sds_required || 
                        product?.clp_signal_word ||
                        this.state.extracted_data.clp_signal_word?.value ||
                        this.state.extracted_data.compliance?.data
                    ),
                    productName: product?.text_fields?.name,
                    category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                    inci: this.state.extracted_data.inci?.value,
                    detergentComposition: this.state.extracted_data.detergent_composition?.value,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || product?.features || {}
                });
                try {
                    const complianceData = this.state.extracted_data.compliance?.data || {
                        clp_signal_word: this.state.extracted_data.clp_signal_word?.value,
                        clp_h_phrases: this.state.extracted_data.clp_h_phrases?.value ? (Array.isArray(this.state.extracted_data.clp_h_phrases.value) ? this.state.extracted_data.clp_h_phrases.value : [this.state.extracted_data.clp_h_phrases.value]) : [],
                        clp_p_phrases: this.state.extracted_data.clp_p_phrases?.value ? (Array.isArray(this.state.extracted_data.clp_p_phrases.value) ? this.state.extracted_data.clp_p_phrases.value : [this.state.extracted_data.clp_p_phrases.value]) : []
                    };

                    // ARCHITEKTURA UNIWERSALNA (v4.18): Agent 4 (Flash) analizuje skład INCI / WE 648/2004 kontekstowo
                    // z pełną świadomością zastosowania, postaci i sposobu użycia wyrobu (brak ślepych kalek ze statycznego JSON-a).
                    // tryBuildDeterministicSection3 pozostaje wyłącznie bezpiecznym fallbackiem przy awarii LLM.
                    const rawInciArray = (this.state.extracted_data.inci.value || '').split(',').map(i => i.trim()).filter(i => i);
                    const inciRefService = require('./inci.reference.service.js');
                    const mechDb = deterministicEngine.loadMechanismsDb ? deterministicEngine.loadMechanismsDb() : null;
                    const warnings = [];
                    let ragText = '';

                    for (let rawI of rawInciArray) {
                        const variants = generateInciVariants(rawI);
                        let functionFound = false;
                        for (let v of variants) {
                            const data = inciRefService.getInciFunctionData(v);
                            if (data && data.functions && data.functions.length > 0) {
                                ragText += `[INCI_DICT_COSING] ${data.inci_name || v}: ${data.functions.join(', ')}\n`;
                                functionFound = true;
                                break;
                            }
                        }
                        if (!functionFound && mechDb && mechDb.ingredients) {
                            const lowerI = rawI.toLowerCase().trim();
                            for (const [mKey, mEntry] of Object.entries(mechDb.ingredients)) {
                                const names = (mEntry.names || [mKey]).map(n => n.toLowerCase());
                                if (names.some(n => lowerI.includes(n))) {
                                    ragText += `[DET_GROUP_CHEM] ${rawI}: role=${mEntry.role || mKey}\n`;
                                    functionFound = true;
                                    break;
                                }
                            }
                        }
                        if (!functionFound) {
                            warnings.push('INGREDIENT_NO_FUNCTION: ' + rawI);
                        }
                    }
                    if (ragText) {
                        ragText += `\n[WYTYCZNA REKONTEKSTUALIZACJI DZIEDZINOWEJ DLA A4]: Słownik CosIng pochodzi z bazy kosmetycznej (WE 1223/2009), natomiast tutaj dopasowujesz mechanizm fizykochemiczny ściśle do produktu: "${product?.text_fields?.name || ''}" (${this.resolveProductPurpose(product) || 'wg danych SKU'}), postać: "${this.state.vision_extracted_features?.['Postać'] || product?.text_fields?.features?.['Postać'] || 'nieokreślona'}". ZAKAZ przenoszenia cudzych zastosowań (np. kamienia wodnego i osadów z mydła do frytkownic lub kuchni, fug do WC, prania do powierzchni twardych) oraz ZAKAZ nazywania roztworów jednofazowych "dwufazowymi"!\n`;
                    }

                    const englishInciForA4 = normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '');
                    const englishDetCompForA4 = this.state.extracted_data.detergent_composition?.value
                        ? normalizeInciToLegalEnglish(this.state.extracted_data.detergent_composition.value)
                        : undefined;
                    const canonicalNameForA4 = this.resolveCanonicalNameForProduct(product);
                    const agent4Data = {
                        gtin_ean: this.gtin,
                        product_name: canonicalNameForA4 || product?.text_fields?.name || undefined,
                        raw_erp_product_name: product?.text_fields?.name || this.state.raw_erp_product_name || undefined,
                        product_purpose: this.resolveProductPurpose(product),
                        physical_form: this.state.vision_extracted_features?.['Postać'] || product?.text_fields?.features?.['Postać'] || undefined,
                        dispenser_type: this.state.vision_extracted_features?.['Dozownik'] || product?.text_fields?.features?.['Dozownik'] || undefined,
                        usage_instructions: this.state.extracted_data.usage?.value || product?.text_fields?.features?.['Sposób użycia'] || undefined,
                        brand: extracted.brand?.value || undefined,
                        category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || undefined,
                        inci: englishInciForA4 || undefined,
                        detergent_composition: englishDetCompForA4,
                        compliance: complianceData
                    };
                    if (this.state.vision_extracted_features && Object.keys(this.state.vision_extracted_features).length > 0) {
                        const cleanedVisionA4 = deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features);
                        if (Object.keys(cleanedVisionA4).length > 0) {
                            agent4Data.physical_grounding_context = {
                                ...cleanedVisionA4,
                                _instruction: "UWAGA: Poniższe cechy fizyczne (postać, zapach, przeznaczenie) wyznaczają realny obiekt użycia i stan skupienia formuły. Opisz mechanizm działania składników z INCI ściśle w kontekście tego produktu i powierzchni z instrukcji — bez kalek z innych kategorii i bez zmyślania składników."
                            };
                        }
                    }

                    const prompt4Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_4_compiled.md'), 'utf8');
                    let prompt4 = prompt4Template.replace('{{SKU_DATA}}', JSON.stringify(agent4Data, null, 2));
                    prompt4 = prompt4.replace('--- BLOK RAG + DANE SKU (dynamiczne) ---', `--- BLOK RAG ---\n${ragText}\n\n--- DANE SKU ---\n`);

                    const a4Schema = {
                        type: "object",
                        properties: {
                            category_type: { type: "string" },
                            technical_benefits_aeo: { type: "array", items: { type: "string" } },
                            detected_synergies: { type: "array", items: { type: "string" } },
                            mandatory_clp_warnings: { type: "array", items: { type: "string" }, nullable: true }
                        },
                        required: ["category_type", "technical_benefits_aeo", "detected_synergies", "mandatory_clp_warnings"]
                    };

                    const creatorImagesA4 = await this._resolveAuditImages(product, pimData);
                    const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                        agentId: "4",
                        prompt: prompt4,
                        schema: a4Schema,
                        ...(creatorImagesA4 ? { images: creatorImagesA4 } : {})
                    });

                    const allowedKeysA4 = ['category_type', 'technical_benefits_aeo', 'detected_synergies', 'mandatory_clp_warnings'];
                    for (let k of Object.keys(result)) {
                        if (!allowedKeysA4.includes(k)) {
                            warnings.push('A4_FIELD_REJECTED: ' + k);
                            delete result[k];
                        }
                    }

                    let a4FallbackUsed = false;
                    if (!Array.isArray(result.technical_benefits_aeo) || result.technical_benefits_aeo.length === 0) {
                        const emptyFallbackDetS3 = deterministicEngine.tryBuildDeterministicSection3({
                            inci: englishInciForA4 || this.state.extracted_data.inci?.value,
                            detergentComposition: englishDetCompForA4 || this.state.extracted_data.detergent_composition?.value,
                            productName: product?.text_fields?.name,
                            category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                            isChemical: isActualHouseholdChemicalA4,
                            visionFeatures: this.state.vision_extracted_features || {},
                            features: product?.text_fields?.features || {},
                            compliance: complianceData
                        });
                        if (emptyFallbackDetS3 && emptyFallbackDetS3.a4_result && emptyFallbackDetS3.section_3_html) {
                            console.warn(`[Orchestrator V2] A4 zwrócił puste technical_benefits_aeo — używam oczyszczonego fallbacku deterministycznego Sekcji 3.`);
                            if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];
                            this.state.token_usage_per_node['A4'] = usage;
                            this.state.a4_result = emptyFallbackDetS3.a4_result;
                            if (Array.isArray(emptyFallbackDetS3.a4_result.mandatory_clp_warnings) && emptyFallbackDetS3.a4_result.mandatory_clp_warnings.length > 0 && !(this.state.mandatory_clp_warnings?.length > 0)) {
                                this.state.mandatory_clp_warnings = emptyFallbackDetS3.a4_result.mandatory_clp_warnings;
                            }
                            this.state.deterministic_section_3_html = emptyFallbackDetS3.section_3_html;
                            this.state.node_status['A4'] = 'WARNING_FALLBACK';
                            this.state.next_action = 'RUN_A5';
                            this.emitState();
                            a4FallbackUsed = true;
                        }
                    }

                    if (result.technical_benefits_aeo && Array.isArray(result.technical_benefits_aeo)) {
                        let htmlStr = result.technical_benefits_aeo.join('');
                        if (htmlStr.length > 2500) {
                            warnings.push('A4_LIMIT_TRUNCATED: technical_benefits_aeo');
                        }
                    }

                    if (result.detected_synergies && Array.isArray(result.detected_synergies) && result.detected_synergies.length > 4) {
                        result.detected_synergies = result.detected_synergies.slice(0, 4);
                        warnings.push('A4_LIMIT_TRUNCATED: detected_synergies');
                    }

                    if (result.mandatory_clp_warnings && Array.isArray(result.mandatory_clp_warnings) && result.mandatory_clp_warnings.length > 0) {
                        this.state.mandatory_clp_warnings = result.mandatory_clp_warnings;
                    }

                    if (!a4FallbackUsed) {
                        if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];

                        this.state.token_usage_per_node['A4'] = usage;
                        this.state.a4_result = result;
                    }

                    const a4SanitizeCtx = {
                        productName: product?.text_fields?.name || this.state.product_name,
                        inci: englishInciForA4 || this.state.extracted_data.inci?.value,
                        detergentComposition: englishDetCompForA4 || this.state.extracted_data.detergent_composition?.value,
                        visionFeatures: this.state.vision_extracted_features || {}
                    };

                    if (result.detected_synergies && Array.isArray(result.detected_synergies)) {
                        result.detected_synergies = result.detected_synergies.map(synStr =>
                            normalizeTags(deterministicEngine.sanitizeHtmlClaimsAndStopwords(String(synStr || ''), a4SanitizeCtx))
                        );
                    }

                    // Walidatory A4
                    if (result.technical_benefits_aeo && Array.isArray(result.technical_benefits_aeo)) {
                        for (let idx = 0; idx < result.technical_benefits_aeo.length; idx++) {
                            let htmlStr = result.technical_benefits_aeo[idx];
                            htmlStr = deterministicEngine.sanitizeHtmlClaimsAndStopwords(htmlStr, a4SanitizeCtx);
                            htmlStr = normalizeTags(htmlStr);
                            result.technical_benefits_aeo[idx] = htmlStr;

                            const v1 = validate_html_whitelist(htmlStr);
                            if (!v1.valid) {
                                if (this.state.node_status['A4'] !== 'HITL_OVERRIDDEN') {
                                    const msg = 'A4_OUTPUT_REJECTED: validate_html_whitelist (' + v1.errors.join(', ') + ')';
                                    this.state.hitl_alert = msg;
                                    this.state.normalization_warnings.push(msg);
                                    this.state.node_status['A4'] = 'HALTED_HITL_REQUIRED';
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }

                            const v2 = scan_medical_claims_lexical(htmlStr);
                            if (v2.length > 0) {
                                if (this.state.node_status['A4'] !== 'HITL_OVERRIDDEN') {
                                    const msg = 'A4_OUTPUT_REJECTED: scan_medical_claims_lexical (' + v2.map(h => h.word).join(', ') + ')';
                                    this.state.hitl_alert = msg;
                                    this.state.normalization_warnings.push(msg);
                                    this.state.node_status['A4'] = 'HALTED_HITL_REQUIRED';
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }

                            const vBiocidal = scan_biocidal_claims_lexical(htmlStr);
                            if (vBiocidal.length > 0) {
                                if (this.state.node_status['A4'] !== 'HITL_OVERRIDDEN') {
                                    const msg = 'A4_OUTPUT_REJECTED: scan_biocidal_claims_lexical (' + vBiocidal.map(h => h.word).join(', ') + ')';
                                    this.state.hitl_alert = msg;
                                    this.state.normalization_warnings.push(msg);
                                    this.state.node_status['A4'] = 'HALTED_HITL_REQUIRED';
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }

                            const v3 = scan_stopwords(htmlStr);
                            if (v3.length > 0) {
                                if (this.state.node_status['A4'] !== 'HITL_OVERRIDDEN') {
                                    const msg = 'A4_OUTPUT_REJECTED: scan_stopwords (' + v3.map(h => h.word).join(', ') + ')';
                                    this.state.hitl_alert = msg;
                                    this.state.normalization_warnings.push(msg);
                                    this.state.node_status['A4'] = 'HALTED_HITL_REQUIRED';
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }
                        }
                    }

                    if (!a4FallbackUsed) {
                        this.state.node_status['A4'] = 'OK';
                        this.state.next_action = 'RUN_A5';
                        this.emitState();
                    }
                } catch (e) {
                    const fallbackDetS3 = deterministicEngine.tryBuildDeterministicSection3({
                        inci: normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '') || this.state.extracted_data.inci?.value,
                        detergentComposition: this.state.extracted_data.detergent_composition?.value ? normalizeInciToLegalEnglish(this.state.extracted_data.detergent_composition.value) : undefined,
                        productName: product?.text_fields?.name,
                        category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                        isChemical: isActualHouseholdChemicalA4,
                        visionFeatures: this.state.vision_extracted_features || {},
                        features: product?.text_fields?.features || {},
                        compliance: this.state.extracted_data.compliance?.data || null
                    });
                    if (fallbackDetS3 && fallbackDetS3.a4_result && fallbackDetS3.section_3_html) {
                        console.warn(`[Orchestrator V2] Fallback deterministyczny Sekcji 3 po błędzie A4 (${e.message}).`);
                        this.state.a4_result = fallbackDetS3.a4_result;
                        if (Array.isArray(fallbackDetS3.a4_result.mandatory_clp_warnings) && fallbackDetS3.a4_result.mandatory_clp_warnings.length > 0 && !(this.state.mandatory_clp_warnings?.length > 0)) {
                            this.state.mandatory_clp_warnings = fallbackDetS3.a4_result.mandatory_clp_warnings;
                        }
                        this.state.deterministic_section_3_html = fallbackDetS3.section_3_html;
                        this.state.node_status['A4'] = 'WARNING_FALLBACK';
                        this.state.next_action = 'RUN_A5';
                        this.emitState();
                    } else {
                        this.state.node_status['A4'] = 'ERROR';
                        this.state.hitl_alert = e.message;
                        this.state.next_action = 'HALT';
                        this.emitState();
                        return;
                    }
                }
            }
        }
        

        // --- KROK 5: A5 ---
        if (this.state.next_action === 'RUN_A5') {
            this.state.node_status['A5'] = 'RUNNING';
            this.emitState();
            const gpsrSafetyService = require('./services/gpsr.safety.service');
            const isActualHouseholdChemical = deterministicEngine.detectHouseholdChemical({
                isChemical: Boolean(
                    this.state.chemical_route_reasons?.includes('CATEGORY_CHEMICAL') || 
                    product?.sds_required || 
                    product?.clp_signal_word ||
                    this.state.extracted_data.clp_signal_word?.value ||
                    this.state.extracted_data.compliance?.data
                ),
                a4CategoryType: this.state.a4_result?.category_type,
                productName: product?.text_fields?.name,
                category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                inci: this.state.extracted_data.inci?.value,
                detergentComposition: this.state.extracted_data.detergent_composition?.value,
                visionFeatures: this.state.vision_extracted_features || {},
                features: product?.text_fields?.features || product?.features || {}
            });
            const complianceData = this.state.extracted_data.compliance?.data || {
                clp_signal_word: this.state.extracted_data.clp_signal_word?.value,
                clp_h_phrases: this.state.extracted_data.clp_h_phrases?.value ? (Array.isArray(this.state.extracted_data.clp_h_phrases.value) ? this.state.extracted_data.clp_h_phrases.value : [this.state.extracted_data.clp_h_phrases.value]) : [],
                clp_p_phrases: this.state.extracted_data.clp_p_phrases?.value ? (Array.isArray(this.state.extracted_data.clp_p_phrases.value) ? this.state.extracted_data.clp_p_phrases.value : [this.state.extracted_data.clp_p_phrases.value]) : []
            };
            const gpsrBaseline = gpsrSafetyService.generateGpsrWarnings({
                inci: this.state.extracted_data.inci?.value || this.state.extracted_data.detergent_composition?.value,
                productName: product?.text_fields?.name,
                isChemical: isActualHouseholdChemical,
                compliance: complianceData,
                hPhrases: complianceData.clp_h_phrases,
                pPhrases: complianceData.clp_p_phrases,
                features: {
                    ...(product?.features || {}),
                    ...(product?.text_fields?.features || {}),
                    ...(this.state.vision_extracted_features || {})
                }
            });

            if (this.state.mandatory_clp_warnings && Array.isArray(this.state.mandatory_clp_warnings)) {
                for (const rawW of this.state.mandatory_clp_warnings) {
                    const w = gpsrSafetyService.normalizeClpPhraseText(String(rawW || ''));
                    if (!w || gpsrSafetyService.isOrphanClpOrRawIngredientFragment(w)) continue;
                    if (/^(?:P101|P102|P103|P264|P280|P301|P302|P303|P305|P310|P337|P501|H314|H315|H317|H318|H319|H411|H412|EUH206|EUH208|Zawiera\b|Contains\b|Contiene\b)/i.test(w)) {
                        if (/^P103\b/i.test(w) && !gpsrBaseline.warnings.some(bw => /\bP103\b/i.test(bw))) {
                            gpsrBaseline.warnings.push("P103 – Uważnie przeczytać wszystkie instrukcje i zastosować się do nich.");
                        }
                        continue;
                    }
                    if (/(?:pokazać pojemnik lub etykietę|chronić przed dziećmi|uważnie przeczytać wszystkie instrukcje|dokładnie umyć ręce|nie połykać|dostania się do oczu|styczności ze skórą|kontaktu ze skórą|działa drażniąco na oczy|poważne uszkodzenie oczu|poważne oparzenia skóry|reakcję alergiczną skóry|organizmy wodne|zawartość\/pojemnik usuwać|ośrodkiem zatruć|reakcji alergicznej|izotiazol|isothiazol|niebezpieczne gazy|wywoływać wymiotów)/i.test(w)) {
                        continue;
                    }
                    const codePrefix = w.match(/^(P\d{3}(?:\+P\d{3})*|H\d{3}(?:\+H\d{3})*|EUH\d{3})\b/i);
                    if (codePrefix && gpsrBaseline.warnings.some(bw => bw.toUpperCase().startsWith(codePrefix[1].toUpperCase()))) {
                        continue;
                    }
                    if (!gpsrBaseline.warnings.includes(w)) {
                        gpsrBaseline.warnings.push(w);
                    }
                }
            }
            this.state.gpsr_baseline = gpsrBaseline;

            if (isFullPipelineRun) {
                console.log(`[Orchestrator V2] ⚡ Deterministyczna bramka GPSR/CLP i generator matrycy AEO FAQ dla EAN ${this.gtin} (0 tokenów).`);
                this.state.a5_result = deterministicEngine.buildDeterministicA5Result({
                    productName: product?.text_fields?.name,
                    brand: extracted.brand?.value || product?.brand?.name,
                    capacity: extracted.capacity?.value || this.state.vision_extracted_features?.['Pojemność'] || this.state.vision_extracted_features?.['Pojemność / Waga'],
                    isChemical: isActualHouseholdChemical,
                    gpsrBaseline,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || {},
                    a2Result: this.state.a2_result,
                    a4Result: this.state.a4_result
                });
                this.state.token_usage_per_node['A5'] = {
                    promptTokenCount: 0,
                    candidatesTokenCount: 0,
                    totalTokenCount: 0,
                    tokens_saved: true,
                    reason: 'Deterministyczna bramka GPSR/CLP + generator matrycy AEO FAQ'
                };
                this.state.node_status['A5'] = 'OK';
                this.state.next_action = 'RUN_A6';
                this.emitState();
            } else {
                const agent5Data = {
                    gtin_ean: this.gtin,
                    product_name: product?.text_fields?.name || undefined,
                    brand: extracted.brand?.value || undefined,
                    inci: this.state.extracted_data.inci?.value || undefined,
                    detergent_composition: this.state.extracted_data.detergent_composition?.value || undefined,
                    pim_safety_warnings: this.state.extracted_data.warnings?.value || product?.text_fields?.features?.['Ostrzeżenia'] || undefined,
                    pim_usage_instructions: this.state.extracted_data.usage?.value || product?.text_fields?.features?.['Sposób użycia'] || undefined,
                    compliance: complianceData,
                    gpsr_safety_baseline: gpsrBaseline,
                    a1: this.state.a1_result ? { country_of_origin: this.state.a1_result.country_of_origin?.value || this.state.a1_result.country_of_origin || undefined, logistics: this.state.a1_result.logistics?.value || this.state.a1_result.logistics || undefined } : undefined,
                    a2: this.state.a2_result,
                    a4: this.state.a4_result
                };
                if (this.state.vision_extracted_features && Object.keys(this.state.vision_extracted_features).length > 0) {
                    const cleanedVisionA5 = deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features);
                    if (Object.keys(cleanedVisionA5).length > 0) {
                        agent5Data.physical_grounding_context = {
                            ...cleanedVisionA5,
                            _instruction: "UWAGA: W parach pytań i odpowiedzi FAQ (Sekcja 2) zachowaj pełną różnorodność tematyczną (skuteczność, typ skóry/powierzchni, sposób aplikacji, przechowywanie, bezpieczeństwo składników). Maksymalnie jedno pytanie może nawiązywać do dozownika/opakowania. ZAKAZ tworzenia powtarzalnych, szablonowych pytań wyłącznie o butelkę lub dozownik."
                        };
                    }
                }
                const prompt5Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_5_compiled.md'), 'utf8');
                const prompt5 = prompt5Template.replace('{{SKU_DATA}}', JSON.stringify(agent5Data, null, 2));

                const a5Schema = {
                    type: "object",
                    properties: {
                        sanitization_status: { type: "string" },
                        mandatory_safety_warnings: { type: "array", items: { type: "string" } },
                        preserved_minor_flaws_for_pratfall: { type: "array", items: { type: "string" } },
                        safe_aeo_questions: { type: "array", items: { type: "string" } },
                        safe_aeo_answers: { type: "array", items: { type: "string" } }
                    },
                    required: ["sanitization_status", "mandatory_safety_warnings", "preserved_minor_flaws_for_pratfall", "safe_aeo_questions", "safe_aeo_answers"]
                };

                try {
                    const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                        agentId: "5", prompt: prompt5, schema: a5Schema
                    });
                    
                    const warnings = [];
                    const allowedKeysA5 = ['sanitization_status', 'mandatory_safety_warnings', 'preserved_minor_flaws_for_pratfall', 'safe_aeo_questions', 'safe_aeo_answers'];
                    for (let k of Object.keys(result)) {
                        if (!allowedKeysA5.includes(k)) {
                            warnings.push('A5_FIELD_REJECTED: ' + k);
                            delete result[k];
                        }
                    }

                    // Tarcza Defensive AI dla FAQ SEO/GEO (Sekcja 2): pary pytań i odpowiedzi muszą być 1:1.
                    // Brak par → A6 buduje FAQ samodzielnie wg reguł promptu (fallback), z ostrzeżeniem w logu.
                    const aeoQuestions = Array.isArray(result.safe_aeo_questions) ? result.safe_aeo_questions.filter(q => typeof q === 'string' && q.trim() !== '') : [];
                    const aeoAnswers = Array.isArray(result.safe_aeo_answers) ? result.safe_aeo_answers.filter(a => typeof a === 'string' && a.trim() !== '') : [];
                    if (aeoQuestions.length === 0 || aeoAnswers.length === 0) {
                        warnings.push('A5_AEO_FAQ_MISSING: A6 zbuduje FAQ samodzielnie');
                        console.warn(`[A5] Brak par FAQ SEO/GEO dla ${this.gtin} (pytania: ${aeoQuestions.length}, odpowiedzi: ${aeoAnswers.length})`);
                        result.safe_aeo_questions = [];
                        result.safe_aeo_answers = [];
                    } else {
                        const pairCount = Math.min(aeoQuestions.length, aeoAnswers.length);
                        if (aeoQuestions.length !== aeoAnswers.length) {
                            warnings.push(`A5_AEO_FAQ_LENGTH_MISMATCH: ${aeoQuestions.length}/${aeoAnswers.length} -> przycięto do ${pairCount}`);
                            console.warn(`[A5] Niezgodna liczba pytań/odpowiedzi FAQ dla ${this.gtin}: ${aeoQuestions.length}/${aeoAnswers.length}`);
                        }
                        result.safe_aeo_questions = aeoQuestions.slice(0, pairCount);
                        result.safe_aeo_answers = aeoAnswers.slice(0, pairCount);
                    }
                    
                    // Tarcza Defensive AI: jeśli A5 zwrócił pustą listę ostrzeżeń, wstrzykujemy bazowe ostrzeżenia z SDS GPSR
                    if (!result.mandatory_safety_warnings || !Array.isArray(result.mandatory_safety_warnings) || result.mandatory_safety_warnings.length === 0) {
                        if (gpsrBaseline.warnings && gpsrBaseline.warnings.length > 0) {
                            result.mandatory_safety_warnings = gpsrBaseline.warnings;
                        }
                    } else {
                        result.mandatory_safety_warnings = result.mandatory_safety_warnings.map(w => 
                            w.replace(/\bDO OCZÓW\b/gi, 'DO OCZU')
                             .replace(/^(P\d{3}(?:\+P\d{3})*|H\d{3}(?:\+H\d{3})*|EUH\d{3}):\s*/i, '$1 – ')
                             .replace(/(W\s+PRZYPADKU\s+(?:POŁKNIĘCIA|DOSTANIA\s+SIĘ\s+DO\s+OCZU|KONTAKTU\s+ZE\s+SKÓRĄ))\s*[–-]\s*/g, '$1: ')
                             .replace(/(W\s+przypadku\s+utrzymywania\s+się\s+działania\s+drażniącego\s+na\s+oczy)\s*[–-]\s*/g, '$1: ')
                        );
                    }

                    if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];
                    this.state.token_usage_per_node['A5'] = usage;
                    this.state.a5_result = result;

                    if (result.sanitization_status === 'BLOCKED_CRITICAL_LEGAL_BREACH') {
                        if (this.state.node_status['A5'] !== 'HITL_OVERRIDDEN') {
                            this.state.node_status['A5'] = 'HALTED_HITL_REQUIRED';
                            this.state.hitl_alert = 'BLOCKED_CRITICAL_LEGAL_BREACH';
                            this.state.next_action = 'HALT';
                            this.emitState();
                            return;
                        }
                    }

                    this.state.node_status['A5'] = 'OK';
                    this.state.next_action = 'RUN_A6';
                    this.emitState();
                } catch (e) {
                    const isRecitationBlocked = typeof e.message === 'string' && (e.message.includes('RECITATION') || e.message.includes('skopiował zbyt dużo tekstu'));
                    if (isRecitationBlocked) {
                        console.warn(`[DEFENSIVE AI - A5] Zgłoszono blokadę RECITATION dla węzła A5 (EAN: ${this.gtin}). Aktywacja deterministycznej tarczy GPSR baseline.`);
                        const fallbackWarnings = (gpsrBaseline && Array.isArray(gpsrBaseline.warnings) && gpsrBaseline.warnings.length > 0)
                            ? gpsrBaseline.warnings
                            : ['Chronić przed dziećmi.', 'Stosować zgodnie z przeznaczeniem.'];

                        this.state.a5_result = {
                            sanitization_status: 'PASSED_CLEAN',
                            mandatory_safety_warnings: fallbackWarnings,
                            preserved_minor_flaws_for_pratfall: [],
                            safe_aeo_questions: [],
                            safe_aeo_answers: []
                        };
                        this.state.token_usage_per_node['A5'] = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
                        this.state.normalization_warnings = [
                            ...(this.state.normalization_warnings || []),
                            'A5_RECITATION_DEFENSIVE_FALLBACK: Zastosowano deterministyczne ostrzeżenia GPSR z bazy PIM (filtr RECITATION Google)'
                        ];
                        this.state.node_status['A5'] = 'OK';
                        this.state.next_action = 'RUN_A6';
                        this.emitState();
                        return;
                    }

                    this.state.node_status['A5'] = 'ERROR';
                    this.state.hitl_alert = e.message;
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return;
                }
            }
        }

        const runHtmlValidators = (htmlStr, nodeName) => {
            htmlStr = normalizeTags(htmlStr);
            const v1 = validate_html_whitelist(htmlStr);
            if (!v1.valid) return nodeName + '_OUTPUT_REJECTED: validate_html_whitelist (' + v1.errors.join(', ') + ')';
            const v2 = scan_medical_claims_lexical(htmlStr);
            if (v2.length > 0) return nodeName + '_OUTPUT_REJECTED: scan_medical_claims_lexical (' + v2.map(h => h.word).join(', ') + ')';
            const vBiocidal = scan_biocidal_claims_lexical(htmlStr);
            if (vBiocidal.length > 0) return nodeName + '_OUTPUT_REJECTED: scan_biocidal_claims_lexical (' + vBiocidal.map(h => h.word).join(', ') + ')';
            const v3 = scan_stopwords(htmlStr);
            if (v3.length > 0) return nodeName + '_OUTPUT_REJECTED: scan_stopwords (' + v3.map(h => h.word).join(', ') + ')';
            return null;
        };

        // BRAMKA FAQ SEO/GEO (Sekcja 2): deterministyczna normalizacja etykiet (Problem→Pytanie,
        // Rozwiązanie/Answer→Odpowiedź, emoji ❓/✔️) + walidacja struktury (pary 1:1, pytanie z '?').
        // Zwraca { html, halted }. halted=true → węzeł zatrzymany do HITL (wywołujący robi return).
        const applyAeoFaqGate = (sectionHtml, nodeName) => {
            const fixedHtml = normalize_aeo_faq_labels(sectionHtml);
            if (fixedHtml !== sectionHtml) {
                this.state.normalization_warnings = [...(this.state.normalization_warnings || []), nodeName + '_AEO_FAQ_LABELS_NORMALIZED'];
                console.log(`[${nodeName}] Sekcja 2: znormalizowano etykiety FAQ (Pytanie/Odpowiedź) dla ${this.gtin}`);
            }
            const faqCheck = aeo_faq_check(fixedHtml);
            if (!faqCheck.valid) {
                const err = nodeName + '_OUTPUT_REJECTED: aeo_faq_check (' + faqCheck.errors.join(', ') + ')';
                console.warn(`[${nodeName}] ${err}`);
                this.state.normalization_warnings = [...(this.state.normalization_warnings || []), err];
                if (this.state.node_status[nodeName] !== 'HITL_OVERRIDDEN') {
                    this.state.node_status[nodeName] = 'HALTED_HITL_REQUIRED';
                    this.state.hitl_alert = err;
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return { html: fixedHtml, halted: true };
                }
            }
            return { html: fixedHtml, halted: false };
        };

        // --- KROK 6: A6 ---
        if (this.state.next_action === 'RUN_A6') {
            this.state.node_status['A6'] = 'RUNNING';
            this.emitState();
            const canonicalNameForA6 = this.resolveCanonicalNameForProduct(product);
            const sanitizedNameForA6 = canonicalNameForA6 || (product?.text_fields?.name
                ? deterministicEngine.sanitizeOfferTitle(product.text_fields.name)
                : undefined);
            const isNoRinseForA6 = deterministicEngine.isNoRinseFormula({
                productName: sanitizedNameForA6 || product?.text_fields?.name,
                visionFeatures: this.state.vision_extracted_features || {},
                features: product?.text_fields?.features || {}
            });
            const isActualHouseholdChemicalA6 = deterministicEngine.detectHouseholdChemical({
                isChemical: Boolean(
                    this.state.chemical_route_reasons?.includes('CATEGORY_CHEMICAL') || 
                    product?.sds_required || 
                    product?.clp_signal_word ||
                    this.state.extracted_data.clp_signal_word?.value ||
                    this.state.extracted_data.compliance?.data
                ),
                a4CategoryType: this.state.a4_result?.category_type,
                productName: product?.text_fields?.name,
                category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                inci: this.state.extracted_data.inci?.value,
                detergentComposition: this.state.extracted_data.detergent_composition?.value,
                visionFeatures: this.state.vision_extracted_features || {},
                features: product?.text_fields?.features || product?.features || {}
            });
            const rawCapForA6 = extracted.capacity?.value || this.state.vision_extracted_features?.['Pojemność'] || this.state.vision_extracted_features?.['Pojemność / Waga'] || undefined;
            const normalizedCapForA6 = rawCapForA6
                ? deterministicEngine.normalizeCapacityValue(rawCapForA6, product?.text_fields?.name, this.state.vision_extracted_features || {})
                : undefined;

            const wsContentProfile = this.workspaceContentProfile || resolveWorkspaceContentProfile(null);
            let searchIntentFaqBlueprint = undefined;
            try {
                searchIntentFaqBlueprint = await googleSuggestFaqService.harvestSearchIntentFaq({
                    productName: sanitizedNameForA6 || product?.text_fields?.name,
                    brand: extracted.brand?.value || product?.brand?.name,
                    capacity: normalizedCapForA6 || rawCapForA6,
                    scent: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'],
                    category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                    isChemical: isActualHouseholdChemicalA6,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || {},
                    inci: this.state.extracted_data.inci?.value,
                    detergentComposition: this.state.extracted_data.detergent_composition?.value,
                    countryOfOrigin: this.state.a1_result?.country_of_origin?.value || this.state.a1_result?.country_of_origin || product?.text_fields?.features?.['Kraj pochodzenia'] || this.state.vision_extracted_features?.['Kraj pochodzenia (Etykieta)'] || '',
                    variantIndex: wsContentProfile.presetIndex || 0
                });
                this.state.search_intent_faq_blueprint = searchIntentFaqBlueprint;
            } catch (faqErr) {
                console.warn('[Orchestrator V2] Ostrzeżenie harvestera Google Suggest FAQ:', faqErr.message);
            }

            let siblingFingerprints = { count: 0, used_titles: [], used_s1_openings: [], used_faq_questions: [], used_s4_openings: [], used_tips_openings: [], _siblingPlainBlocks: [] };
            if (this.workspaceId && prisma?.product?.findMany) {
                siblingFingerprints = await loadSiblingCopyFingerprints(prisma, {
                    ean: this.gtin,
                    currentWorkspaceId: this.workspaceId
                });
            }

            const pimWarningsVal = this.state.extracted_data.warnings?.value || product?.text_fields?.features?.['Ostrzeżenia'] || undefined;
            const pimUsageVal = this.state.extracted_data.usage?.value || product?.text_fields?.features?.['Sposób użycia'] || undefined;
            const requiresGlovesFlag = Boolean(
                this.state.gpsr_baseline?.detected_risks?.includes('PROTECTIVE_GLOVES_REQUIRED') ||
                /(?:sodium\s+hydroxide|potassium\s+hydroxide|wodorotlenek\s+sodu|wodorotlenek\s+potasu|sodium\s+hypochlorite|podchloryn\s+sodu|candeggina|wybielacz|kwas\s+solny|hydrochloric\s+acid|kwas\s+fosforowy|phosphoric\s+acid|kwas\s+amidosulfonowy|sulfamic\s+acid|\bH314\b|\bH315\b|piekarnik|komink|grill|przypale[ńn]|muffa|pleś[ńn]|żrąc|rękawic|guanti)/i.test(`${product?.text_fields?.name || ''} ${this.state.extracted_data.inci?.value || ''} ${this.state.extracted_data.detergent_composition?.value || ''} ${pimWarningsVal || ''} ${pimUsageVal || ''}`)
            );

            const euDataForA6 = this.state.extracted_data.eu_responsible_person?.data;
            const canBuildDeterministicS3 = Boolean(
                isFullPipelineRun && (
                    this.state.deterministic_section_3_html ||
                    (Array.isArray(this.state.a4_result?.technical_benefits_aeo) && this.state.a4_result.technical_benefits_aeo.length > 0)
                )
            );
            const canBuildDeterministicS5S6 = Boolean(
                isFullPipelineRun && this.state.extracted_data.inci?.value && euDataForA6?.name
            );
            const a6SchemaProps = {
                section_1_html: { type: "string" },
                section_2_html: { type: "string" },
                section_4_html: { type: "string" }
            };
            const a6RequiredKeys = ["section_1_html", "section_2_html", "section_4_html"];
            if (!canBuildDeterministicS3) {
                a6SchemaProps.section_3_html = { type: "string" };
                a6RequiredKeys.push("section_3_html");
            }
            if (!canBuildDeterministicS5S6) {
                a6SchemaProps.section_5_html = { type: "string" };
                a6SchemaProps.section_6_html = { type: "string" };
                a6RequiredKeys.push("section_5_html", "section_6_html");
            }
            if (wsContentProfile.includeTipsSection) {
                a6SchemaProps.section_tips_html = { type: "string" };
                a6RequiredKeys.push("section_tips_html");
            }
            // Tytuł SEO/Ads jest generowany w A6 dla wszystkich kont (bez wymuszania w required[], by nie psuć wąskich kontraktów)
            a6SchemaProps.suggested_offer_title = { type: "string" };

            let allegroCatalogInfoA6 = null;
            if (DATA_SOURCE_MODE !== 'fixture' && this.gtin && !this.state.allegro_catalog_name) {
                try {
                    const allegroSvc = require('../offer-optimizer/allegro.service');
                    if (typeof allegroSvc.getCatalogProductInfoByEan === 'function') {
                        allegroCatalogInfoA6 = await allegroSvc.getCatalogProductInfoByEan(this.gtin, {
                            workspaceId: this.workspaceId || null
                        });
                        if (allegroCatalogInfoA6?.found && allegroCatalogInfoA6.name) {
                            this.state.allegro_catalog_name = allegroCatalogInfoA6.name;
                            if (allegroCatalogInfoA6.categoryId) {
                                this.state.allegro_catalog_category_id = allegroCatalogInfoA6.categoryId;
                            }
                        }
                    }
                } catch (catErr) {
                    console.warn(`[Orchestrator V2] Ostrzeżenie odczytu karty Katalogu Allegro dla ${this.gtin}: ${catErr.message}`);
                }
            }

            let titleSignalsA6 = { suggested_phrases: [] };
            try {
                titleSignalsA6 = await googleSuggestFaqService.harvestTitleKeywordSignals({
                    productName: sanitizedNameForA6 || product?.text_fields?.name,
                    brand: extracted.brand?.value || product?.brand?.name,
                    category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                    scent: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'],
                    isChemical: isActualHouseholdChemicalA6,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || {},
                    inci: this.state.extracted_data.inci?.value,
                    detergentComposition: this.state.extracted_data.detergent_composition?.value,
                    offlineOnly: DATA_SOURCE_MODE === 'fixture'
                });
            } catch (sigErr) {
                console.warn(`[Orchestrator V2] Ostrzeżenie harvestera fraz tytułu dla ${this.gtin}: ${sigErr.message}`);
            }
            this.state.title_keyword_hints = Array.isArray(titleSignalsA6?.suggested_phrases) ? titleSignalsA6.suggested_phrases : [];

            const titleSeoContext = {
                target_length: '58-74 znaki (twardy limit max 75 znaków)',
                title_instruction: wsContentProfile.titleInstruction,
                allegro_catalog_name: this.state.allegro_catalog_name || undefined,
                google_buyer_phrases: this.state.title_keyword_hints
            };

            const hasNonDefaultStyle = Boolean(
                this.workspaceId ||
                wsContentProfile.presetId !== 'DEFAULT_CLASSIC' ||
                wsContentProfile.includeTipsSection
            );
            const stylePayloadBlock = hasNonDefaultStyle ? {
                preset_id: wsContentProfile.presetId,
                writing_tone: wsContentProfile.writingTone,
                heading_style: wsContentProfile.headingStyle,
                title_instruction: wsContentProfile.titleInstruction,
                bullet_emoji: wsContentProfile.bulletEmoji,
                include_tips_section: wsContentProfile.includeTipsSection,
                tips_section_title: wsContentProfile.tipsSectionTitle
            } : undefined;

            const antiDuplicationBlock = siblingFingerprints.count > 0 ? {
                sibling_offers_count: siblingFingerprints.count,
                used_titles: siblingFingerprints.used_titles,
                used_s1_openings: siblingFingerprints.used_s1_openings,
                used_faq_questions: siblingFingerprints.used_faq_questions,
                used_s4_openings: siblingFingerprints.used_s4_openings,
                used_tips_openings: siblingFingerprints.used_tips_openings
            } : undefined;

            const agent6Data = {
                gtin_ean: this.gtin,
                product_name: sanitizedNameForA6 || undefined,
                official_label_name: this.state.vision_extracted_features?.['Nazwa produktu (Etykieta Front)'] || product?.text_fields?.features?.['Nazwa produktu (Etykieta Front)'] || sanitizedNameForA6 || undefined,
                is_no_rinse_formula: isNoRinseForA6,
                product_category: isActualHouseholdChemicalA6 ? 'HOUSEHOLD_CHEMISTRY' : 'COSMETICS_BEAUTY',
                brand: extracted.brand?.value || undefined,
                capacity: normalizedCapForA6 || rawCapForA6 || undefined,
                line: extracted.line?.value || undefined,
                hero_ingredients_front: this.state.vision_extracted_features?.['Składniki wiodące (Front)'] || product?.text_fields?.features?.['Składniki wiodące (Front)'] || undefined,
                inci: normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '') || undefined,
                detergent_composition: this.state.extracted_data.detergent_composition?.value ? normalizeInciToLegalEnglish(this.state.extracted_data.detergent_composition.value) : undefined,
                pim_safety_warnings: pimWarningsVal,
                pim_usage_instructions: pimUsageVal,
                requires_protective_gloves: requiresGlovesFlag,
                compliance: this.state.extracted_data.compliance?.data || undefined,
                eu_responsible_person: this.state.extracted_data.eu_responsible_person?.data ? {
                    name: this.state.extracted_data.eu_responsible_person.data.name,
                    address_eu: this.state.extracted_data.eu_responsible_person.data.address_eu
                } : undefined,
                features: deterministicEngine.cleanFeaturesForPrompt(product?.text_fields?.features || {}),
                vision_features: deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features || {}),
                search_intent_faq_blueprint: searchIntentFaqBlueprint,
                title_seo_context: titleSeoContext,
                a1: this.state.a1_result ? { country_of_origin: this.state.a1_result.country_of_origin?.value || this.state.a1_result.country_of_origin || undefined, logistics: this.state.a1_result.logistics?.value || this.state.a1_result.logistics || undefined } : undefined,
                a2: this.state.a2_result ? {
                    sentiment_available: this.state.a2_result.sentiment_available,
                    average_rating: this.state.a2_result.average_rating,
                    social_proof_matrix: this.state.a2_result.social_proof_matrix,
                    safety_signals_detected: this.state.a2_result.safety_signals_detected
                } : undefined,
                a4: this.state.a4_result,
                a5: this.state.a5_result,
                workspace_style_profile: stylePayloadBlock,
                cross_workspace_anti_duplication: antiDuplicationBlock,
                _required_sections: (canBuildDeterministicS3 || canBuildDeterministicS5S6 || wsContentProfile.includeTipsSection) ? a6RequiredKeys : undefined
            };
            const prompt6Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_6_compiled.md'), 'utf8');
            const prompt6 = prompt6Template.replace('{{SKU_DATA}}', JSON.stringify(agent6Data, null, 2));

            const a6Schema = {
                type: "object",
                properties: a6SchemaProps,
                required: a6RequiredKeys
            };

            try {
                const creatorImagesA6 = await this._resolveAuditImages(product, pimData);
                let { result, usage } = await aiWrapper.callAgentWithTelemetry({
                    agentId: "6",
                    prompt: prompt6,
                    schema: a6Schema, // temp domyślne dla copywritera
                    ...(creatorImagesA6 ? { images: creatorImagesA6 } : {})
                });

                if (siblingFingerprints.count > 0 && result && typeof result === 'object') {
                    const dupCheck = evaluateCrossWorkspaceDuplication(result, siblingFingerprints, 0.45);
                    this.state.anti_duplication_report = dupCheck;
                    if (dupCheck.isTooSimilar) {
                        console.warn(`[Orchestrator V2] Antyduplikacja między kontami: wykryto podobieństwo ${Math.round(dupCheck.maxSimilarity * 100)}% dla sekcji ${dupCheck.flaggedSections.map(f => f.section).join(', ')} (EAN: ${this.gtin}). Uruchamiam przeformułowanie marketingowe (1 próba).`);
                        const retryData = {
                            ...agent6Data,
                            anti_duplication_retry_feedback: `Poprzedni szkic był zbyt podobny do opisów na innych kontach (${dupCheck.flaggedSections.map(f => `${f.section}: ${Math.round(f.similarity * 100)}%`).join(', ')}). Przepisz CAŁKOWICIE OD NOWA szyk zdań, nagłówki i sformułowania w sekcjach marketingowych i FAQ, bez zmiany faktów z etykiety i bez dotykania Sekcji 6 (Ostrzeżenia).`
                        };
                        const retryPrompt6 = prompt6Template.replace('{{SKU_DATA}}', JSON.stringify(retryData, null, 2));
                        const retryRes = await aiWrapper.callAgentWithTelemetry({
                            agentId: "6",
                            prompt: retryPrompt6,
                            schema: a6Schema,
                            ...(creatorImagesA6 ? { images: creatorImagesA6 } : {})
                        });
                        if (retryRes && retryRes.result && typeof retryRes.result === 'object') {
                            result = retryRes.result;
                            if (retryRes.usage) {
                                usage = {
                                    ...(usage || {}),
                                    promptTokenCount: (usage?.promptTokenCount || 0) + (retryRes.usage.promptTokenCount || 0),
                                    candidatesTokenCount: (usage?.candidatesTokenCount || 0) + (retryRes.usage.candidatesTokenCount || 0),
                                    totalTokenCount: (usage?.totalTokenCount || 0) + (retryRes.usage.totalTokenCount || 0)
                                };
                            }
                            this.state.anti_duplication_report = {
                                ...evaluateCrossWorkspaceDuplication(result, siblingFingerprints, 0.45),
                                retried: true
                            };
                        }
                    }
                }
                
                const warnings = [];
                const allowedKeysA6 = ['section_1_html', 'section_2_html', 'section_3_html', 'section_4_html', 'section_5_html', 'section_6_html', 'section_tips_html', 'suggested_offer_title'];
                for (let k of Object.keys(result)) {
                    if (!allowedKeysA6.includes(k)) {
                        warnings.push('A6_FIELD_REJECTED: ' + k);
                        delete result[k];
                    }
                }
                this.state.suggested_offer_title = null;
                if (typeof result.suggested_offer_title === 'string' && result.suggested_offer_title.trim()) {
                    const candidateSugTitle = titleOptimizer.compressTitleToAllegroLimit(result.suggested_offer_title.trim(), {
                        maxLen: titleOptimizer.MAX_ALLEGRO_TITLE_LEN,
                        brand: extracted.brand?.value || product?.brand?.name || '',
                        capacity: normalizedCapForA6 || rawCapForA6 || ''
                    });
                    const titleVal = titleOptimizer.validateAllegroOfferTitle(candidateSugTitle, {
                        brand: extracted.brand?.value || product?.brand?.name || ''
                    });
                    const alreadyUsed = siblingFingerprints.used_titles.some(t => t.toLowerCase() === String(candidateSugTitle || '').toLowerCase());
                    if (titleVal.valid && !alreadyUsed) {
                        this.state.suggested_offer_title = candidateSugTitle;
                    } else {
                        warnings.push(`A6_TITLE_REJECTED: ${!titleVal.valid ? titleVal.errors.join('; ') : 'duplicate_title'}`);
                    }
                    delete result.suggested_offer_title;
                }
                if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];

                // Kompilacja deterministycznych sekcji techniczno-prawnych (Sekcja 3 fallback, Sekcja 5, Sekcja 6) w pełnym przebiegu potoku
                const euData = this.state.extracted_data.eu_responsible_person?.data;

                if (isFullPipelineRun && result.section_1_html) {
                    if (this.state.deterministic_section_3_html) {
                        result.section_3_html = this.state.deterministic_section_3_html;
                    } else if ((!result.section_3_html || !String(result.section_3_html).trim()) && Array.isArray(this.state.a4_result?.technical_benefits_aeo) && this.state.a4_result.technical_benefits_aeo.length > 0) {
                        result.section_3_html = deterministicEngine.buildSection3FromA4Result(this.state.a4_result, isActualHouseholdChemicalA6, wsContentProfile, {
                            productName: sanitizedNameForA6 || product?.text_fields?.name,
                            category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                            visionFeatures: this.state.vision_extracted_features || {},
                            features: product?.text_fields?.features || {}
                        });
                    }

                    if (result.section_3_html) {
                        result.section_3_html = stripRawInciFooterFromSection3(result.section_3_html);
                        result.section_3_html = stripMarketingScareAndFillerBulletsFromSection3(result.section_3_html);
                    }

                    if (this.state.extracted_data.inci?.value && euData && euData.name) {
                        const isPlaceholderManuf = (m) => !m || /^(?:null|undefined|brak|brak\s+danych|nieznany|nieznany\s+producent|unknown|n\/a|-)$/i.test(String(m).trim());
                        const validManufacturerA6 = [
                            extracted.manufacturer?.value,
                            product?.text_fields?.features?.['Producent'],
                            this.state.vision_extracted_features?.['Producent'],
                            euData?.name,
                            extracted.brand?.value || product?.brand?.name
                        ].find(m => !isPlaceholderManuf(m));

                        result.section_5_html = deterministicEngine.buildDeterministicSection5({
                            gtin: this.gtin,
                            productName: sanitizedNameForA6 || product?.text_fields?.name,
                            brand: extracted.brand?.value || product?.brand?.name,
                            manufacturer: validManufacturerA6,
                            capacity: extracted.capacity?.value || this.state.extracted_data?.['Pojemność']?.value || this.state.vision_extracted_features?.['Pojemność'] || this.state.vision_extracted_features?.['Pojemność / Waga'],
                            countryOfOrigin: this.state.extracted_data?.country_of_origin?.value || this.state.a1_result?.country_of_origin?.value || product?.text_fields?.features?.['Kraj pochodzenia'],
                            line: extracted.line?.value || product?.text_fields?.features?.['Linia'],
                            inci: this.state.extracted_data.inci?.value,
                            detergentComposition: this.state.extracted_data.detergent_composition?.value,
                            visionFeatures: {
                                ...(this.state.vision_back_features || {}),
                                ...(this.state.vision_extracted_features || {})
                            },
                            features: product?.text_fields?.features || {},
                            isMedicalDevice: product?.is_medical_device,
                            grossWeight: product?.weight || product?.text_fields?.features?.['Waga brutto'] || product?.text_fields?.features?.['Waga z opakowaniem jednostkowym'] || this.state.extracted_data?.logistics?.data?.gross_weight_kg || this.state.extracted_data?.['Waga']?.value,
                            weight: product?.weight,
                            contentProfile: wsContentProfile
                        });

                        result.section_6_html = deterministicEngine.buildDeterministicSection6({
                            productName: sanitizedNameForA6 || product?.text_fields?.name,
                            isChemical: isActualHouseholdChemicalA6,
                            euResponsiblePerson: euData,
                            mandatorySafetyWarnings: this.state.a5_result?.mandatory_safety_warnings || [],
                            compliance: this.state.extracted_data.compliance?.data || {
                                clp_signal_word: this.state.extracted_data.clp_signal_word?.value
                            },
                            inci: this.state.extracted_data.inci?.value,
                            features: product?.text_fields?.features || {},
                            visionFeatures: {
                                ...(this.state.vision_back_features || {}),
                                ...(this.state.vision_extracted_features || {})
                            }
                        });
                    }
                }

                // TARCZA DEFENSYWNA DLA GPSR (Podmiot odpowiedzialny w Sekcji 6):
                // Gwarantujemy, że Sekcja 6 HTML zawiera pełny fizyczny adres pocztowy i nazwę,
                // bez jakichkolwiek danych kontaktowych (zakaz e-mail, telefonów, stron WWW wg regulaminu Allegro).
                if (euData && euData.name && euData.address_eu && result.section_6_html) {
                    const fullEuString = brandResponsibleService.formatForHtmlDescription(euData);
                    const euPattern = /(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>\s*Podmiot odpowiedzialny w UE:?\s*<\/(?:b|strong)>\s*)(.*?)(<\/li>)/i;
                    if (euPattern.test(result.section_6_html)) {
                        result.section_6_html = result.section_6_html.replace(euPattern, (match, prefix, content, suffix) => {
                            return `${prefix}${fullEuString}${suffix}`;
                        });
                    } else if (result.section_6_html.includes('</ul>')) {
                        result.section_6_html = result.section_6_html.replace('</ul>', `<li>➡️ <b>Podmiot odpowiedzialny w UE:</b> ${fullEuString}</li></ul>`);
                    }
                }

                // TARCZA DETERMINISTYCZNA DLA SEKCJI 3 (Closed-World INCI):
                // Eliminacja halucynacji kosmetycznych konserwantów (np. Phenoxyethanol w detergentach)
                if (result.section_3_html) {
                    const allowedSourcesStr = [
                        this.state.extracted_data.inci?.value,
                        this.state.extracted_data.detergent_composition?.value,
                        JSON.stringify(product?.text_fields?.features || {}),
                        JSON.stringify(this.state.a4_result || {})
                    ].filter(Boolean).join(' ');
                    result.section_3_html = sanitizeSection3Html(result.section_3_html, allowedSourcesStr);
                }

                // TARCZA DETERMINISTYCZNA DLA SEKCJI 5 (Parametry Techniczne ⚖️):
                // Eliminacja fałszywych certyfikatów CE w kosmetykach oraz marketingowych halucynacji pH w pudrach i formach bezwodnych
                if (result.section_5_html) {
                    const pimPayload = {
                        ...(this.state.pim_data || {}),
                        product_name: sanitizedNameForA6 || product?.text_fields?.name || this.state.product_name,
                        name: sanitizedNameForA6 || product?.text_fields?.name || this.state.product_name,
                        category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || this.state.category_path,
                        features: product?.text_fields?.features || this.state.features || {},
                        vision_features: {
                            ...(this.state.vision_back_features || {}),
                            ...(this.state.vision_extracted_features || {})
                        },
                        manufacturer: extracted.manufacturer?.value || product?.text_fields?.features?.['Producent'] || this.state.extracted_data?.eu_responsible_person?.data?.name,
                        brand: extracted.brand?.value || this.state.extracted_data?.brand?.value,
                        eu_responsible_person: this.state.extracted_data?.eu_responsible_person?.data
                    };
                    result.section_5_html = sanitizeSection5Html(result.section_5_html, pimPayload);
                }

                // TARCZA DETERMINISTYCZNA POPRAWNOŚCI JĘZYKOWEJ I HIGIENY INTERPUNKCYJNEJ DLA SEKCJI 6:
                if (result.section_6_html) {
                    result.section_6_html = sanitizeSection6Html(result.section_6_html);
                }

                // TARCZA DETERMINISTYCZNA RĘKAWIC OCHRONNYCH (P280) W SEKCJI 4 I SEKCJI 6:
                if (requiresGlovesFlag) {
                    if (result.section_4_html && !/rękawic/i.test(result.section_4_html)) {
                        if (/(<(?:b|strong)>\s*Krok\s+1\s*:?\s*<\/(?:b|strong)>\s*)/i.test(result.section_4_html)) {
                            result.section_4_html = result.section_4_html.replace(/(<(?:b|strong)>\s*Krok\s+1\s*:?\s*<\/(?:b|strong)>\s*)/i, '$1Załóż rękawice ochronne. ');
                        } else if (/<\/p>/i.test(result.section_4_html)) {
                            result.section_4_html = result.section_4_html.replace(/<\/p>/i, ' Podczas dozowania i aplikacji preparatu stosuj rękawice ochronne.</p>');
                        }
                    }
                    if (result.section_6_html && !/rękawic/i.test(result.section_6_html)) {
                        const p280Item = '<li>➡️ <b>Ostrzeżenie CLP/GPSR:</b> P280 – Stosować rękawice ochronne.</li>';
                        if (/(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>\s*Podmiot odpowiedzialny w UE)/i.test(result.section_6_html)) {
                            result.section_6_html = result.section_6_html.replace(/(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>\s*Podmiot odpowiedzialny w UE)/i, `${p280Item}\n$1`);
                        } else if (result.section_6_html.includes('</ul>')) {
                            result.section_6_html = result.section_6_html.replace('</ul>', `${p280Item}</ul>`);
                        }
                    }
                }

                // Globalna tarcza językowa, prawna (BPR Biobójcze / Kosmetyczne 655/2013 / Stop-words §A) i anty-kontaktowa Allegro dla wszystkich sekcji:
                for (let idx = 1; idx <= 6; idx++) {
                    const k = `section_${idx}_html`;
                    if (result[k] && typeof result[k] === 'string') {
                        result[k] = brandResponsibleService.stripContactInfo(result[k]);
                        result[k] = deterministicEngine.sanitizeHtmlClaimsAndStopwords(result[k], {
                            productName: product?.text_fields?.name || this.state.product_name,
                            brand: extracted.brand?.value || product?.brand?.name,
                            inci: this.state.extracted_data.inci?.value,
                            detergentComposition: this.state.extracted_data.detergent_composition?.value,
                            pimWarnings: pimWarningsVal,
                            pimUsage: pimUsageVal,
                            isSafetySection: idx === 6,
                            sectionType: idx === 6 ? 'section6' : (idx === 5 ? 'section5' : 'description')
                        });
                        if (idx === 3) {
                            result[k] = stripRawInciFooterFromSection3(result[k]);
                            result[k] = stripMarketingScareAndFillerBulletsFromSection3(result[k]);
                        }
                        if (isFullPipelineRun) {
                            result[k] = deterministicEngine.normalizeEmojiAndStructure(result[k], idx);
                        }
                        result[k] = result[k].replace(/\bDO OCZÓW\b/gi, 'DO OCZU').replace(/::+/g, ':');
                    }
                }
                if (result.section_tips_html && typeof result.section_tips_html === 'string') {
                    let tips = brandResponsibleService.stripContactInfo(result.section_tips_html);
                    tips = deterministicEngine.sanitizeHtmlClaimsAndStopwords(tips, {
                        productName: product?.text_fields?.name || this.state.product_name,
                        brand: extracted.brand?.value || product?.brand?.name,
                        inci: this.state.extracted_data.inci?.value,
                        detergentComposition: this.state.extracted_data.detergent_composition?.value,
                        pimWarnings: pimWarningsVal,
                        pimUsage: pimUsageVal,
                        isSafetySection: false,
                        sectionType: 'description'
                    });
                    if (isFullPipelineRun) {
                        tips = deterministicEngine.normalizeEmojiAndStructure(tips, 1);
                    }
                    result.section_tips_html = tips.replace(/\bDO OCZÓW\b/gi, 'DO OCZU').replace(/::+/g, ':');
                }

                this.state.token_usage_per_node['A6'] = usage;
                this.state.a6_result = result;

                // Hash
                const hashS3 = crypto.createHash('sha256').update(result.section_3_html || '').digest('hex');
                const hashS5 = crypto.createHash('sha256').update(result.section_5_html || '').digest('hex');
                const hashS6 = crypto.createHash('sha256').update(result.section_6_html || '').digest('hex');
                this.state.frozen_hashes = { s3: hashS3, s5: hashS5, s6: hashS6 };

                // Validate
                for (let i=1; i<=6; i++) {
                    let sec = result['section_' + i + '_html'];
                    if (sec) {
                        sec = normalizeTags(sec);
                        result['section_' + i + '_html'] = sec;
                        const err = runHtmlValidators(sec, 'A6');
                        if (err) {
                            if (this.state.node_status['A6'] !== 'HITL_OVERRIDDEN') {
                                this.state.node_status['A6'] = 'HALTED_HITL_REQUIRED';
                                this.state.hitl_alert = err;
                                this.state.normalization_warnings.push(err);
                                this.state.next_action = 'HALT';
                                this.emitState();
                                return;
                            }
                        }
                    }
                }
                if (result.section_tips_html) {
                    const secTips = normalizeTags(result.section_tips_html);
                    result.section_tips_html = secTips;
                    const errTips = runHtmlValidators(secTips, 'A6');
                    if (errTips && this.state.node_status['A6'] !== 'HITL_OVERRIDDEN') {
                        this.state.node_status['A6'] = 'HALTED_HITL_REQUIRED';
                        this.state.hitl_alert = errTips;
                        this.state.normalization_warnings.push(errTips);
                        this.state.next_action = 'HALT';
                        this.emitState();
                        return;
                    }
                }

                const faqGateA6 = applyAeoFaqGate(result.section_2_html, 'A6');
                result.section_2_html = faqGateA6.html;
                if (faqGateA6.halted) return;

                this.state.node_status['A6'] = 'OK';
                this.state.next_action = 'RUN_A7';
                this.emitState();
            } catch (e) {
                this.state.node_status['A6'] = 'ERROR';
                this.state.hitl_alert = e.message;
                this.state.next_action = 'HALT';
                this.emitState();
                return;
            }
        }

        // --- KROK 7: A7 ---
        if (this.state.next_action === 'RUN_A7') {
            this.state.node_status['A7'] = 'RUNNING';
            this.emitState();
            if (isFullPipelineRun) {
                console.log(`[Orchestrator V2] ⚡ Węzeł A7 zunifikowany z A6 dla EAN ${this.gtin} (Inżynieria Konwersji i Sensoryka zintegrowana w A6 -> 0 tokenów).`);
                this.state.a7_result = { ...this.state.a6_result };
                this.state.token_usage_per_node['A7'] = {
                    promptTokenCount: 0,
                    candidatesTokenCount: 0,
                    totalTokenCount: 0,
                    tokens_saved: true,
                    reason: 'Zunifikowano z węzłem A6 (Inżynieria Konwersji i Sensoryka wykonana w A6)'
                };
                this.state.node_status['A7'] = 'OK';
                this.state.next_action = 'RUN_A11';
                this.emitState();
            } else {
                const agent7Data = {
                    product_category: this.state.a4_result?.category_type || (this.state.is_chemical ? 'HOUSEHOLD_CHEMISTRY' : 'COSMETICS_BEAUTY'),
                    net_capacity: extracted?.capacity?.value || this.state.extracted_data?.['Pojemność']?.value || this.state.extracted_data?.capacity?.value || this.state.vision_extracted_features?.['Pojemność'] || this.state.vision_extracted_features?.['Pojemność / Waga'] || undefined,
                    dozowanie: extracted?.usage?.value || product?.text_fields?.features?.['Dozowanie'] || product?.text_fields?.features?.['Sposób użycia'] || undefined,
                    preserved_minor_flaws: this.state.a5_result?.preserved_minor_flaws_for_pratfall || [],
                    customer_delights: this.state.a2_result?.social_proof_matrix?.raw_customer_delights || undefined,
                    real_life_use_cases: this.state.a2_result?.social_proof_matrix?.real_life_use_cases || undefined,
                    gtin_ean: this.gtin,
                    product_name: product?.text_fields?.name || undefined,
                    brand: extracted.brand?.value || undefined,
                    scent_variant: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'] || undefined,
                    vision_features: deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features || {}),
                    section_1_html: this.state.a6_result.section_1_html,
                    section_2_html: this.state.a6_result.section_2_html,
                    section_4_html: this.state.a6_result.section_4_html
                };
                const prompt7Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_7_compiled.md'), 'utf8');
                const prompt7 = prompt7Template.replace('{{SKU_DATA}}', JSON.stringify(agent7Data, null, 2));

                const a7Schema = {
                    type: "object",
                    properties: {
                        section_1_html: { type: "string" },
                        section_2_html: { type: "string" },
                        section_4_html: { type: "string" }
                    },
                    required: ["section_1_html", "section_2_html", "section_4_html"]
                };

                try {
                    const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                        agentId: "7", prompt: prompt7, schema: a7Schema
                    });
                    
                    const warnings = [];
                    const allowedKeysA7 = ['section_1_html', 'section_2_html', 'section_4_html'];
                    for (let k of Object.keys(result)) {
                        if (['section_3_html', 'section_5_html', 'section_6_html'].includes(k)) {
                            if (this.state.node_status['A7'] !== 'HITL_OVERRIDDEN') {
                                this.state.node_status['A7'] = 'HALTED_HITL_REQUIRED';
                                this.state.hitl_alert = 'FROZEN_SECTION_VIOLATION';
                                this.state.next_action = 'HALT';
                                this.emitState();
                                return;
                            }
                        }
                        if (!allowedKeysA7.includes(k)) {
                            warnings.push('A7_FIELD_REJECTED: ' + k);
                            delete result[k];
                        }
                    }
                    if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];
                    this.state.token_usage_per_node['A7'] = usage;
                    
                    // Złóż dokument
                    const a7_res_full = {
                        section_1_html: result.section_1_html,
                        section_2_html: result.section_2_html,
                        section_3_html: this.state.a6_result.section_3_html, // frozen
                        section_4_html: result.section_4_html,
                        section_5_html: this.state.a6_result.section_5_html, // frozen
                        section_6_html: this.state.a6_result.section_6_html, // frozen
                        ...(this.state.a6_result.section_tips_html ? { section_tips_html: this.state.a6_result.section_tips_html } : {})
                    };
                    this.state.a7_result = a7_res_full;

                    // Validate A7
                    for (let i of [1,2,4]) {
                        let sec = a7_res_full['section_' + i + '_html'];
                        if (sec) {
                            sec = deterministicEngine.sanitizeHtmlClaimsAndStopwords(sec, {
                                productName: product?.text_fields?.name || this.state.product_name,
                                inci: this.state.extracted_data.inci?.value,
                                detergentComposition: this.state.extracted_data.detergent_composition?.value,
                                pimWarnings: this.state.extracted_data.warnings?.value || product?.text_fields?.features?.['Ostrzeżenia'],
                                pimUsage: this.state.extracted_data.usage?.value || product?.text_fields?.features?.['Sposób użycia']
                            });
                            sec = normalizeTags(sec);
                            a7_res_full['section_' + i + '_html'] = sec;
                            const err = runHtmlValidators(sec, 'A7');
                            if (err) {
                                if (this.state.node_status['A7'] !== 'HITL_OVERRIDDEN') {
                                    this.state.node_status['A7'] = 'HALTED_HITL_REQUIRED';
                                    this.state.hitl_alert = err;
                                    this.state.normalization_warnings.push(err);
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }
                        }
                    }

                    const faqGateA7 = applyAeoFaqGate(a7_res_full.section_2_html, 'A7');
                    a7_res_full.section_2_html = faqGateA7.html;
                    if (faqGateA7.halted) return;

                    this.state.node_status['A7'] = 'OK';
                    this.state.next_action = 'RUN_A11';
                    this.emitState();
                } catch (e) {
                    this.state.node_status['A7'] = 'ERROR';
                    this.state.hitl_alert = e.message;
                    this.state.next_action = 'HALT';
                    this.emitState();
                    return;
                }
            }
        }

        const buildPhase4AuditContext = () => {
            const pimWarningsVal = this.state.extracted_data.warnings?.value || product?.text_fields?.features?.['Ostrzeżenia'] || undefined;
            const pimUsageVal = this.state.extracted_data.usage?.value || product?.text_fields?.features?.['Sposób użycia'] || undefined;
            const requiresGloves = Boolean(
                this.state.gpsr_baseline?.detected_risks?.includes('PROTECTIVE_GLOVES_REQUIRED') ||
                /(?:sodium\s+hydroxide|potassium\s+hydroxide|wodorotlenek\s+sodu|wodorotlenek\s+potasu|sodium\s+hypochlorite|podchloryn\s+sodu|candeggina|wybielacz|kwas\s+solny|hydrochloric\s+acid|kwas\s+fosforowy|phosphoric\s+acid|kwas\s+amidosulfonowy|sulfamic\s+acid|\bH314\b|\bH315\b|piekarnik|komink|grill|przypale[ńn]|muffa|pleś[ńn]|żrąc|rękawic|guanti)/i.test(`${product?.text_fields?.name || ''} ${this.state.extracted_data.inci?.value || ''} ${this.state.extracted_data.detergent_composition?.value || ''} ${pimWarningsVal || ''} ${pimUsageVal || ''}`)
            );
            const isActualHouseholdChemical = deterministicEngine.detectHouseholdChemical({
                isChemical: Boolean(this.state.chemical_route_reasons?.includes('CATEGORY_CHEMICAL')),
                a4CategoryType: this.state.a4_result?.category_type,
                productName: product?.text_fields?.name,
                category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name,
                inci: this.state.extracted_data.inci?.value,
                detergentComposition: this.state.extracted_data.detergent_composition?.value,
                visionFeatures: this.state.vision_extracted_features || {},
                features: product?.text_fields?.features || product?.features || {}
            });
            const isPlaceholderManuf = (m) => !m || /^(?:null|undefined|brak|brak\s+danych|nieznany|nieznany\s+producent|unknown|n\/a|-)$/i.test(String(m).trim());
            const validManufacturer = [
                extracted.manufacturer?.value,
                product?.text_fields?.features?.['Producent'],
                this.state.vision_extracted_features?.['Producent'],
                this.state.extracted_data?.eu_responsible_person?.data?.name,
                extracted.brand?.value || product?.brand?.name
            ].find(m => !isPlaceholderManuf(m));

            const hasEyeIrritation = Boolean(
                this.state.gpsr_baseline?.warnings?.some(w => /\b(?:H319|H318)\b/i.test(String(w)))
            );
            const hasSensitizers = Boolean(
                this.state.gpsr_baseline?.warnings?.some(w => /\bEUH208\b/i.test(String(w))) ||
                /\bEUH208\b/i.test(String(pimWarningsVal || ''))
            );
            const allowedSourcesList = (this.state.extracted_data.inci?.value || '').split(',').map(s => s.trim());
            if (this.state.extracted_data.detergent_composition?.value) {
                allowedSourcesList.push(...this.state.extracted_data.detergent_composition.value.split(',').map(s => s.trim()));
            }
            const hazardStrings = [
                ...(Array.isArray(this.state.gpsr_baseline?.warnings) ? this.state.gpsr_baseline.warnings : []),
                ...(Array.isArray(this.state.extracted_data.compliance?.data?.clp_h_phrases) ? this.state.extracted_data.compliance.data.clp_h_phrases : []),
                String(this.state.extracted_data.clp_signal_word?.value || ''),
                String(this.state.extracted_data.compliance?.data?.clp_signal_word || ''),
                String(pimWarningsVal || '')
            ].join(' ');
            const isHighRiskChemistry = Boolean(
                /\b(?:H314|H318)\b|NIEBEZPIECZE[ŃN]STWO|PERICOLO|DANGER/i.test(hazardStrings) ||
                product?.sds_required === true ||
                requiresGloves
            );
            const canonicalProductName = this.resolveCanonicalNameForProduct(product);
            const rawProductName = product?.text_fields?.name || this.state.raw_erp_product_name || this.state.product_name || this.state.extracted_data?.product_name?.value || '';
            const mergedFeaturesForAudit = {
                ...(product?.features || {}),
                ...(product?.text_fields?.features || {})
            };
            const visionFeatsForAudit = {
                ...(this.state.vision_back_features || {}),
                ...(this.state.vision_extracted_features || {})
            };
            const isNoRinse = deterministicEngine.isNoRinseFormula({
                productName: canonicalProductName || rawProductName,
                visionFeatures: visionFeatsForAudit,
                features: mergedFeaturesForAudit
            });
            const clpPictograms = gpsrSafetyService.resolveClpPictogramsList(
                this.state.extracted_data?.compliance?.data || null,
                { ...mergedFeaturesForAudit, ...visionFeatsForAudit }
            );
            const hasBackRinseInUsage = /\b(?:dokładnie\s+spłucz|spłucz(?:\s+(?:powierzchnię|ceramikę|armaturę|całość))?\s+(?:czystą\s+)?wodą|należy\s+(?:następnie\s+)?spłukać(?:\s+(?:czystą\s+)?wodą)?|i\s+spłukać)\b/i.test(String(pimUsageVal || '')) &&
                !/(?:bez\s+(?:konieczności\s+)?spłukiwania|nie\s+wymaga\s+spłukiwania|bez\s+spłukiwania)/i.test(String(pimUsageVal || '')) &&
                !/\bspłucz\s+(?:ręce|dłonie|oczy|skórę)\b/i.test(String(pimUsageVal || ''));
            const hasFrontBackUsageConflict = Boolean(this.state.front_back_usage_conflict || (isNoRinse && hasBackRinseInUsage));
            const resolvedFormCtx = resolveLabelPhysicalForm({
                visionFeatures: visionFeatsForAudit,
                features: mergedFeaturesForAudit,
                officialLabelName: visionFeatsForAudit['Nazwa produktu (Etykieta Front)'] || visionFeatsForAudit['Nazwa produktu (Kontretykieta)'] || mergedFeaturesForAudit['Nazwa produktu (Etykieta Front)'] || mergedFeaturesForAudit['Nazwa produktu (Kontretykieta)'] || '',
                rawProductName: rawProductName
            });
            const capacityCtx = extracted?.capacity?.value || visionFeatsForAudit['Pojemność / Waga'] || visionFeatsForAudit['Pojemność'] || mergedFeaturesForAudit['Pojemność / Waga'] || mergedFeaturesForAudit['Pojemność'] || undefined;
            const yieldCtx = visionFeatsForAudit['Wydajność'] || mergedFeaturesForAudit['Wydajność'] || mergedFeaturesForAudit['Liczba prań'] || undefined;

            return {
                isMedicalDevice: Boolean(product?.is_medical_device),
                productName: canonicalProductName || product?.text_fields?.name || this.state.product_name || this.state.extracted_data?.product_name?.value,
                canonicalProductName: canonicalProductName || undefined,
                rawProductName: rawProductName || undefined,
                brand: extracted.brand?.value || product?.brand?.name || this.state.extracted_data?.brand?.value,
                manufacturer: validManufacturer,
                hasEyeIrritation,
                hasSensitizers,
                isChemical: isActualHouseholdChemical,
                inci: this.state.extracted_data.inci?.value,
                detergentComposition: this.state.extracted_data.detergent_composition?.value,
                pimWarnings: pimWarningsVal,
                pimUsage: pimUsageVal,
                requiresProtectiveGloves: requiresGloves,
                allowedSourcesList,
                isHighRiskChemistry,
                isNoRinse,
                visionFeatures: visionFeatsForAudit,
                features: mergedFeaturesForAudit,
                clpPictograms,
                hasFrontBackUsageConflict,
                physicalForm: resolvedFormCtx.canonicalForm || mergedFeaturesForAudit['Postać'] || visionFeatsForAudit['Postać'] || undefined,
                capacity: capacityCtx,
                yield: yieldCtx
            };
        };

        // --- KROK 11: A11 (Kognitywny Inspektor Domenowo-Produktowy, Fact-Checker i Allegro UX) ---
        if (this.state.next_action === 'RUN_A11') {
            if (this.state.node_status['A11'] === 'HITL_OVERRIDDEN') {
                console.log('[Orchestrator] Węzeł A11 oznaczony jako HITL_OVERRIDDEN. Pomijam wywołanie LLM i kieruję do A10.');
                this.state.a11_escalation_reason = 'A11_HITL_OVERRIDDEN';
                this.state.next_action = 'RUN_A10';
                this.emitState();
            } else {
                this.state.node_status['A11'] = 'RUNNING';
                this.emitState();

                const auditCtxA11 = buildPhase4AuditContext();
                const rawDraftHtmlA11 = [1, 2, 3, 4, 5, 6].map(i => this.state.a7_result?.[`section_${i}_html`] || '').join(' ');
                const rawInputTextA11 = [
                    product?.text_fields?.name || '',
                    auditCtxA11.pimWarnings || '',
                    auditCtxA11.pimUsage || ''
                ].filter(Boolean).join(' ');
                const preA11Audit = computeComplianceAuditForSections(this.state.a7_result || {}, auditCtxA11);

                const agent11Data = {
                    gtin_ean: this.gtin,
                    product_name: auditCtxA11.canonicalProductName || product?.text_fields?.name || undefined,
                    canonical_product_name: auditCtxA11.canonicalProductName || undefined,
                    raw_erp_product_name: auditCtxA11.rawProductName || undefined,
                    is_no_rinse_formula: auditCtxA11.isNoRinse,
                    clp_pictograms: auditCtxA11.clpPictograms,
                    front_back_usage_conflict: auditCtxA11.hasFrontBackUsageConflict,
                    product_purpose: this.resolveProductPurpose(product),
                    physical_form: auditCtxA11.physicalForm || product?.text_fields?.features?.['Postać'] || this.state.vision_extracted_features?.['Postać'] || undefined,
                    net_capacity: auditCtxA11.capacity || undefined,
                    product_yield: auditCtxA11.yield || undefined,
                    brand: extracted.brand?.value || undefined,
                    manufacturer: auditCtxA11.manufacturer || undefined,
                    category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || undefined,
                    scent_variant: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'] || undefined,
                    inci: normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '') || undefined,
                    detergent_composition: this.state.extracted_data.detergent_composition?.value ? normalizeInciToLegalEnglish(this.state.extracted_data.detergent_composition.value) : undefined,
                    pim_safety_warnings: auditCtxA11.pimWarnings,
                    pim_usage_instructions: auditCtxA11.pimUsage,
                    requires_protective_gloves: auditCtxA11.requiresProtectiveGloves,
                    vision_features: deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features || {}),
                    pre_audit_issues: [...preA11Audit.complianceIssues, ...preA11Audit.uxWarnings],
                    section_1_html: this.state.a7_result?.section_1_html,
                    section_2_html: this.state.a7_result?.section_2_html,
                    section_3_html: this.state.a7_result?.section_3_html,
                    section_4_html: this.state.a7_result?.section_4_html,
                    section_5_html: this.state.a7_result?.section_5_html,
                    section_6_html: this.state.a7_result?.section_6_html,
                    ...(this.state.a7_result?.section_tips_html ? { section_tips_html: this.state.a7_result.section_tips_html } : {})
                };

                const a11Schema = {
                    type: "object",
                    properties: {
                        product_identity: {
                            type: "object",
                            properties: {
                                exact_product_type: { type: "string" },
                                primary_regime: { type: "string" },
                                target_surfaces_and_exclusions: { type: "string" },
                                primary_active_chemistry: {
                                    type: "array",
                                    items: { type: "string" }
                                }
                            },
                            required: ["exact_product_type", "primary_regime"]
                        },
                        domain_issues_detected: {
                            type: "array",
                            items: { type: "string" }
                        },
                        patches: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    target_section: { type: "string" },
                                    find_exact: { type: "string" },
                                    replace_with: { type: "string" },
                                    justification: { type: "string" }
                                },
                                required: ["target_section", "find_exact", "replace_with", "justification"]
                            }
                        },
                        escalate_to_pro: { type: "boolean" },
                        escalation_reason: { type: "string" }
                    },
                    required: ["product_identity", "patches"]
                };

                const prompt11Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_11_compiled.md'), 'utf8');
                const prompt11 = prompt11Template.replace('{{SKU_DATA}}', JSON.stringify(agent11Data, null, 2));

                try {
                    const auditImagesA11 = await this._resolveAuditImages(product, pimData);
                    const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                        agentId: "11",
                        prompt: prompt11,
                        schema: a11Schema,
                        ...(auditImagesA11 ? { images: auditImagesA11 } : {})
                    });

                    this.state.token_usage_per_node['A11'] = usage;
                    this.state.a11_result = result;

                    console.log(`[Orchestrator V2] Agent 11 zidentyfikował produkt: "${result.product_identity?.exact_product_type}", reżim: "${result.product_identity?.primary_regime}". Wykryte kwestie:`, result.domain_issues_detected || []);

                    const patchesA11 = result.patches || [];
                    const allowedSectionsA11 = ['section_1_html', 'section_2_html', 'section_3_html', 'section_4_html', 'section_5_html', 'section_6_html', 'section_tips_html'];
                    const unappliedPatchesA11 = [];

                    if (this.state.a7_result) {
                        for (let p of patchesA11) {
                            if (!allowedSectionsA11.includes(p?.target_section)) {
                                unappliedPatchesA11.push(p?.target_section || 'UNKNOWN_SECTION');
                                const warnMsg = `A11_PATCH_NOT_FOUND: nieznana sekcja "${p?.target_section || ''}"`;
                                console.warn(`[Orchestrator V2] [A11 PATCH] ${warnMsg}`);
                                this.state.normalization_warnings = [...(this.state.normalization_warnings || []), warnMsg];
                                continue;
                            }
                            if (this.state.a7_result[p.target_section] && p.find_exact) {
                                const patchRes = applySectionPatch(this.state.a7_result[p.target_section], p.find_exact, p.replace_with);
                                if (patchRes.applied) {
                                    this.state.a7_result[p.target_section] = patchRes.html;
                                    console.log(`[Orchestrator V2] [A11 PATCH] Zaaplikowano patch (${patchRes.mode}) w ${p.target_section}: "${p.justification}"`);
                                } else {
                                    unappliedPatchesA11.push(`${p.target_section}:${p.justification || 'no_match'}`);
                                    const warnMsg = `A11_PATCH_NOT_FOUND: ${p.target_section} (${p.justification || 'brak dopasowania find_exact'})`;
                                    console.warn(`[Orchestrator V2] [A11 PATCH] ${warnMsg}`);
                                    this.state.normalization_warnings = [...(this.state.normalization_warnings || []), warnMsg];
                                }
                            } else {
                                unappliedPatchesA11.push(`${p.target_section}:empty_target_or_find`);
                                const warnMsg = `A11_PATCH_NOT_FOUND: ${p.target_section} (pusta sekcja lub find_exact)`;
                                console.warn(`[Orchestrator V2] [A11 PATCH] ${warnMsg}`);
                                this.state.normalization_warnings = [...(this.state.normalization_warnings || []), warnMsg];
                            }
                        }
                        if (isFullPipelineRun) {
                            applyDeterministicSectionSanitizers(this.state.a7_result, {
                                ...auditCtxA11,
                                isFullPipelineRun
                            });
                        }
                    }

                    this.state.node_status['A11'] = 'OK';
                    const postA11Audit = computeComplianceAuditForSections(this.state.a7_result || {}, auditCtxA11);
                    const decision = shouldEscalateToAgent10({
                        rawInputText: rawInputTextA11,
                        rawDraftHtml: rawDraftHtmlA11,
                        postA11Audit,
                        a11Result: result,
                        a11Status: this.state.node_status['A11'],
                        isMedicalDevice: auditCtxA11.isMedicalDevice,
                        isHighRiskChemistry: auditCtxA11.isHighRiskChemistry,
                        hasFrontBackUsageConflict: auditCtxA11.hasFrontBackUsageConflict,
                        unappliedPatchesCount: unappliedPatchesA11.length
                    });

                    if (decision.escalate) {
                        this.state.a11_escalation_reason = decision.reason;
                        this.state.next_action = 'RUN_A10';
                        this.emitState();
                    } else {
                        for (let i of [1, 2, 3, 4, 5, 6]) {
                            let sec = this.state.a7_result?.[`section_${i}_html`];
                            if (sec) {
                                sec = normalizeTags(sec);
                                this.state.a7_result[`section_${i}_html`] = sec;
                                const err = runHtmlValidators(sec, 'A11');
                                if (err && this.state.node_status['A11'] !== 'HITL_OVERRIDDEN') {
                                    this.state.node_status['A11'] = 'HALTED_HITL_REQUIRED';
                                    this.state.hitl_alert = err;
                                    this.state.normalization_warnings.push(err);
                                    this.state.next_action = 'HALT';
                                    this.emitState();
                                    return;
                                }
                            }
                        }
                        const faqGateA11 = applyAeoFaqGate(this.state.a7_result?.section_2_html, 'A11');
                        if (this.state.a7_result) this.state.a7_result.section_2_html = faqGateA11.html;
                        if (faqGateA11.halted) return;

                        this.state.a10_result = { ...(this.state.a7_result || {}) };
                        this.state.node_status['A10'] = 'SKIPPED_CLEAN';
                        this.state.token_usage_per_node['A10'] = {
                            promptTokenCount: 0,
                            candidatesTokenCount: 0,
                            thoughtsTokenCount: 0,
                            cachedContentTokenCount: 0,
                            totalTokenCount: 0,
                            tokens_saved: true,
                            skip_reason: decision.reason
                        };
                        this.state.next_action = 'FINISH';
                        console.log(`[Orchestrator V2] A10 pominięty warunkowo (${decision.reason}) — sekcje czyste po A11 i audycie kodowym.`);
                        this.emitState();
                    }
                } catch (e) {
                    console.warn(`[Orchestrator V2] Ostrzeżenie: Błąd podczas wykonania Agenta 11 (${e.message}). Eskaluję stan do Agenta 10.`);
                    this.state.node_status['A11'] = 'WARNING_FALLBACK';
                    this.state.a11_escalation_reason = `A11_ERROR: ${e.message}`;
                    this.state.next_action = 'RUN_A10';
                    this.emitState();
                }
            }
        }

        // --- KROK 10: A10 ---
        if (this.state.next_action === 'RUN_A10') {
            if (this.state.node_status['A10'] === 'HITL_OVERRIDDEN') {
                console.log('[Orchestrator] Węzeł A10 oznaczony jako HITL_OVERRIDDEN. Pomijam wywołanie LLM, przyjmuję sekcje z A7.');
                this.state.a10_result = { ...(this.state.a7_result || {}) };
                this.state.next_action = 'FINISH';
                this.emitState();
            } else {
                this.state.node_status['A10'] = 'RUNNING';
                this.emitState();

                const auditCtxA10 = buildPhase4AuditContext();
                const pimWarningsA10 = auditCtxA10.pimWarnings;
                const pimUsageA10 = auditCtxA10.pimUsage;
                const requiresGlovesA10 = auditCtxA10.requiresProtectiveGloves;

                // W pełnym przebiegu potoku wykonaj deterministyczną samonaprawę przed audytem
                if (isFullPipelineRun && this.state.a7_result) {
                    applyDeterministicSectionSanitizers(this.state.a7_result, {
                        ...auditCtxA10,
                        isFullPipelineRun
                    });
                }

                // Generowanie raportu pre-audytu kodowego przez współdzielony audytor DRY
                const { preAuditReport } = computeComplianceAuditForSections(this.state.a7_result || {}, auditCtxA10);

                    const agent10Data = {
                        gtin_ean: this.gtin,
                        product_name: auditCtxA10.canonicalProductName || product?.text_fields?.name || undefined,
                        canonical_product_name: auditCtxA10.canonicalProductName || undefined,
                        raw_erp_product_name: auditCtxA10.rawProductName || undefined,
                        is_no_rinse_formula: auditCtxA10.isNoRinse,
                        clp_pictograms: auditCtxA10.clpPictograms,
                        front_back_usage_conflict: auditCtxA10.hasFrontBackUsageConflict,
                        product_purpose: this.resolveProductPurpose(product),
                        physical_form: auditCtxA10.physicalForm || product?.text_fields?.features?.['Postać'] || this.state.vision_extracted_features?.['Postać'] || undefined,
                        net_capacity: auditCtxA10.capacity || undefined,
                        product_yield: auditCtxA10.yield || undefined,
                        brand: extracted.brand?.value || undefined,
                        manufacturer: auditCtxA10.manufacturer || undefined,
                        scent_variant: extracted.scent?.value || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || this.state.vision_extracted_features?.['Zapach'] || undefined,
                        inci: normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '') || undefined,
                        detergent_composition: this.state.extracted_data.detergent_composition?.value ? normalizeInciToLegalEnglish(this.state.extracted_data.detergent_composition.value) : undefined,
                        pim_safety_warnings: pimWarningsA10,
                        pim_usage_instructions: pimUsageA10,
                        requires_protective_gloves: requiresGlovesA10,
                        vision_features: deterministicEngine.cleanFeaturesForPrompt(this.state.vision_extracted_features || {}),
                        a11_escalation_reason: this.state.a11_escalation_reason || undefined,
                        section_1_html: this.state.a7_result.section_1_html,
                        section_2_html: this.state.a7_result.section_2_html,
                        section_3_html: this.state.a7_result.section_3_html,
                        section_4_html: this.state.a7_result.section_4_html,
                        section_5_html: this.state.a7_result.section_5_html,
                        section_6_html: this.state.a7_result.section_6_html,
                        ...(this.state.a7_result?.section_tips_html ? { section_tips_html: this.state.a7_result.section_tips_html } : {}),
                        audit_report: preAuditReport
                    };
                    
                    traceInci(this.gtin, 'AGENT_10_INPUT', agent10Data);
                    
                    const prompt10Template = fs.readFileSync(path.join(__dirname, 'prompts', 'Agent_10_compiled.md'), 'utf8');
                    const prompt10 = prompt10Template.replace('{{SKU_DATA}}', JSON.stringify(agent10Data, null, 2));

                    const a10Schema = {
                        type: "object",
                        properties: {
                            patches: {
                                type: "array",
                                items: {
                                    type: "object",
                                    properties: {
                                        target_section: { type: "string" },
                                        find_exact: { type: "string" },
                                        replace_with: { type: "string" },
                                        justification: { type: "string" }
                                    },
                                    required: ["target_section", "find_exact", "replace_with", "justification"]
                                }
                            }
                        },
                        required: ["patches"]
                    };

                    try {
                        const auditImagesA10 = await this._resolveAuditImages(product, pimData);
                        const { result, usage } = await aiWrapper.callAgentWithTelemetry({
                            agentId: "10",
                            prompt: prompt10,
                            schema: a10Schema,
                            ...(auditImagesA10 ? { images: auditImagesA10 } : {})
                        });
                        
                        const warnings = [];
                        const allowedKeysA10 = ['patches'];
                        for (let k of Object.keys(result)) {
                            if (!allowedKeysA10.includes(k)) {
                                warnings.push('A10_FIELD_REJECTED: ' + k);
                                delete result[k];
                            }
                        }
                        this.state.token_usage_per_node['A10'] = usage;
                        
                        let finalDoc = { ...this.state.a7_result };
                        console.log("[DEBUG A10] a7_result na poczatku:", this.state.a7_result);
                        const patches = result.patches || [];
                        
                        const allowedSectionsA10 = ['section_1_html', 'section_2_html', 'section_3_html', 'section_4_html', 'section_5_html', 'section_6_html', 'section_tips_html'];
                        for (let p of patches) {
                            if (!allowedSectionsA10.includes(p.target_section)) {
                                warnings.push('A10_PATCH_ON_UNKNOWN_SECTION: ' + p.target_section);
                                continue;
                            }
                            if (finalDoc[p.target_section] && p.find_exact) {
                                const patchRes = applySectionPatch(finalDoc[p.target_section], p.find_exact, p.replace_with);
                                if (patchRes.applied) {
                                    finalDoc[p.target_section] = patchRes.html;
                                    console.log("[DEBUG A10] finalDoc po patchu (" + patchRes.mode + ") na " + p.target_section + ":", finalDoc[p.target_section]);
                                } else {
                                    warnings.push('A10_PATCH_NOT_FOUND: ' + p.target_section);
                                    console.warn(`[Orchestrator V2] [A10 PATCH] A10_PATCH_NOT_FOUND w ${p.target_section}: "${p.justification || ''}"`);
                                }
                            }
                        }

                        // Reinforcement post-patch sanitizers
                        if (finalDoc.section_3_html) {
                            const allowedSourcesStr = [
                                this.state.extracted_data.inci?.value,
                                this.state.extracted_data.detergent_composition?.value,
                                JSON.stringify(product?.text_fields?.features || {}),
                                JSON.stringify(this.state.a4_result || {})
                            ].filter(Boolean).join(' ');
                            finalDoc.section_3_html = sanitizeSection3Html(finalDoc.section_3_html, allowedSourcesStr);
                        }
                        if (finalDoc.section_5_html) {
                            finalDoc.section_5_html = sanitizeSection5Html(finalDoc.section_5_html, {
                                product_name: auditCtxA10.canonicalProductName || product?.text_fields?.name || this.state.product_name,
                                name: auditCtxA10.canonicalProductName || product?.text_fields?.name || this.state.product_name,
                                category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || this.state.category_path,
                                features: product?.text_fields?.features || this.state.features || {},
                                vision_features: auditCtxA10.visionFeatures || {},
                                manufacturer: auditCtxA10.manufacturer || extracted.manufacturer?.value || product?.text_fields?.features?.['Producent'] || this.state.extracted_data?.eu_responsible_person?.data?.name,
                                brand: auditCtxA10.brand || extracted.brand?.value || this.state.extracted_data?.brand?.value,
                                eu_responsible_person: this.state.extracted_data?.eu_responsible_person?.data
                            });
                        }
                        if (finalDoc.section_6_html) {
                            finalDoc.section_6_html = sanitizeSection6Html(finalDoc.section_6_html);
                        }
                        if (requiresGlovesA10) {
                            if (finalDoc.section_4_html && !/rękawic/i.test(finalDoc.section_4_html)) {
                                if (/(<(?:b|strong)>\s*Krok\s+1\s*:?\s*<\/(?:b|strong)>\s*)/i.test(finalDoc.section_4_html)) {
                                    finalDoc.section_4_html = finalDoc.section_4_html.replace(/(<(?:b|strong)>\s*Krok\s+1\s*:?\s*<\/(?:b|strong)>\s*)/i, '$1Załóż rękawice ochronne. ');
                                } else if (/<\/p>/i.test(finalDoc.section_4_html)) {
                                    finalDoc.section_4_html = finalDoc.section_4_html.replace(/<\/p>/i, ' Podczas dozowania i aplikacji preparatu stosuj rękawice ochronne.</p>');
                                }
                            }
                            if (finalDoc.section_6_html && !/rękawic/i.test(finalDoc.section_6_html)) {
                                const p280Item = '<li>➡️ <b>Ostrzeżenie CLP/GPSR:</b> P280 – Stosować rękawice ochronne.</li>';
                                if (/(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>\s*Podmiot odpowiedzialny w UE)/i.test(finalDoc.section_6_html)) {
                                    finalDoc.section_6_html = finalDoc.section_6_html.replace(/(<li[^>]*>\s*(?:➡️|⚠️|🛡️|\*|-)?\s*<(?:b|strong)>\s*Podmiot odpowiedzialny w UE)/i, `${p280Item}\n$1`);
                                } else if (finalDoc.section_6_html.includes('</ul>')) {
                                    finalDoc.section_6_html = finalDoc.section_6_html.replace('</ul>', `${p280Item}</ul>`);
                                }
                            }
                        }

                        console.log("[DEBUG A10] finalDoc przed walidacja:", finalDoc);
                        
                        this.state.a10_result = finalDoc;
                        
                        traceInci(this.gtin, 'AGENT_10_OUTPUT_PATCHES', patches);
                        traceInci(this.gtin, 'AGENT_10_FINAL_HTML', this.state.a10_result);

                        if (warnings.length > 0) this.state.normalization_warnings = [...(this.state.normalization_warnings || []), ...warnings];

                        for (let i of [1, 2, 3, 4, 5, 6]) {
                            let sec = finalDoc['section_' + i + '_html'];
                            if (sec) {
                                sec = deterministicEngine.sanitizeHtmlClaimsAndStopwords(sec, {
                                    productName: product?.text_fields?.name || this.state.product_name,
                                    brand: extracted.brand?.value || product?.brand?.name,
                                    inci: this.state.extracted_data.inci?.value,
                                    detergentComposition: this.state.extracted_data.detergent_composition?.value,
                                    pimWarnings: pimWarningsA10,
                                    pimUsage: pimUsageA10,
                                    isSafetySection: i === 6,
                                    sectionType: i === 6 ? 'section6' : (i === 5 ? 'section5' : 'description')
                                });
                                if (i === 3) {
                                    sec = stripRawInciFooterFromSection3(sec);
                                    sec = stripMarketingScareAndFillerBulletsFromSection3(sec);
                                }
                                if (i === 5) {
                                    sec = sanitizeSection5Html(sec, {
                                        product_name: auditCtxA10.canonicalProductName || product?.text_fields?.name || this.state.product_name,
                                        name: auditCtxA10.canonicalProductName || product?.text_fields?.name || this.state.product_name,
                                        category: product?.text_fields?.features?.['Kategoria'] || product?.category?.name || this.state.category_path,
                                        features: product?.text_fields?.features || this.state.features || {},
                                        vision_features: auditCtxA10.visionFeatures || {},
                                        manufacturer: auditCtxA10.manufacturer,
                                        brand: auditCtxA10.brand,
                                        is_medical_device: auditCtxA10.isMedicalDevice
                                    });
                                }
                                if (i === 6) sec = sanitizeSection6Html(sec);
                                if (isFullPipelineRun) {
                                    sec = deterministicEngine.normalizeEmojiAndStructure(sec, i);
                                }
                                sec = normalizeTags(sec);
                                finalDoc['section_' + i + '_html'] = sec;
                                const err = runHtmlValidators(sec, 'A10');
                                if (err) {
                                    if (this.state.node_status['A10'] !== 'HITL_OVERRIDDEN') {
                                        this.state.node_status['A10'] = 'HALTED_HITL_REQUIRED';
                                        this.state.hitl_alert = err;
                                        this.state.normalization_warnings.push(err);
                                        this.state.next_action = 'HALT';
                                        this.emitState();
                                        return;
                                    }
                                }
                            }
                        }

                        const faqGateA10 = applyAeoFaqGate(finalDoc.section_2_html, 'A10');
                        finalDoc.section_2_html = faqGateA10.html;
                        if (faqGateA10.halted) return;

                        this.state.node_status['A10'] = 'OK';
                        this.state.next_action = 'FINISH';
                        this.emitState();
                    } catch (e) {
                        if (this.state.node_status['A10'] === 'HITL_OVERRIDDEN') {
                            console.warn(`[Orchestrator] Błąd A10 zignorowany ze względu na HITL_OVERRIDDEN: ${e.message}`);
                            this.state.a10_result = { ...(this.state.a7_result || {}) };
                            this.state.next_action = 'FINISH';
                            this.emitState();
                        } else {
                            this.state.node_status['A10'] = 'HALTED_HITL_REQUIRED';
                            this.state.hitl_alert = e.message;
                            this.state.next_action = 'HALT';
                            this.emitState();
                            return;
                        }
                    }
            }
        }
        
        // --- FINISH: Składanie ---
        if (this.state.next_action === 'FINISH') {
            if (!this.state.a10_result) {
                this.state.a10_result = { ...(this.state.a7_result || {}) };
            }
            const s5 = this.state.a10_result['section_5_html'] || '';
            const s6 = this.state.a10_result['section_6_html'] || '';
            const canonicalTitleFinish = this.resolveCanonicalNameForProduct(product);
            const fallbackExtractedTitle = this.state.extracted_data.product_name?.value
                ? deterministicEngine.sanitizeOfferTitle(this.state.extracted_data.product_name.value)
                : this.state.extracted_data.product_name?.value;
            const resolvedCanonicalName = canonicalTitleFinish || fallbackExtractedTitle || '';
            this.state.canonical_product_name = resolvedCanonicalName;
            if (this.state.extracted_data.product_name && resolvedCanonicalName) {
                this.state.extracted_data.product_name.value = resolvedCanonicalName;
            }

            const finishBrand = this.state.extracted_data.brand?.value || product?.brand?.name || '';
            const finishCap = this.state.extracted_data.capacity?.value || this.state.vision_extracted_features?.['Pojemność / Waga'] || this.state.vision_extracted_features?.['Pojemność'] || '';
            const finishScent = this.state.vision_extracted_features?.['Zapach'] || product?.text_fields?.features?.['Zapach'] || product?.text_fields?.features?.['Nuta zapachowa'] || '';
            const finishCategory = product?.text_fields?.features?.['Kategoria'] || product?.category?.name || '';

            let finalAllegroTitle = '';
            let usedA6SeoTitle = false;
            if (this.state.suggested_offer_title && typeof this.state.suggested_offer_title === 'string') {
                const compressedSug = titleOptimizer.compressTitleToAllegroLimit(this.state.suggested_offer_title, {
                    maxLen: titleOptimizer.MAX_ALLEGRO_TITLE_LEN,
                    brand: finishBrand,
                    capacity: finishCap
                });
                const sugVal = titleOptimizer.validateAllegroOfferTitle(compressedSug, { brand: finishBrand });
                if (sugVal.valid) {
                    finalAllegroTitle = compressedSug;
                    usedA6SeoTitle = true;
                }
            }
            if (!finalAllegroTitle) {
                finalAllegroTitle = titleOptimizer.buildDeterministicAllegroTitle({
                    canonicalName: resolvedCanonicalName,
                    rawName: product?.text_fields?.name || this.state.raw_erp_product_name || '',
                    allegroCatalogName: this.state.allegro_catalog_name || '',
                    brand: finishBrand,
                    capacity: finishCap,
                    scent: finishScent,
                    category: finishCategory,
                    visionFeatures: this.state.vision_extracted_features || {},
                    features: product?.text_fields?.features || {},
                    keywordHints: this.state.title_keyword_hints || [],
                    maxLen: titleOptimizer.MAX_ALLEGRO_TITLE_LEN
                });
            }
            if ([...String(finalAllegroTitle || '')].length > titleOptimizer.MAX_ALLEGRO_TITLE_LEN) {
                finalAllegroTitle = titleOptimizer.compressTitleToAllegroLimit(finalAllegroTitle, {
                    maxLen: titleOptimizer.MAX_ALLEGRO_TITLE_LEN,
                    brand: finishBrand,
                    capacity: finishCap
                });
            }

            const faqSchema = deterministicEngine.extractFaqJsonLdFromSection2(this.state.a10_result['section_2_html'] || '');
            this.state.faq_schema_jsonld = faqSchema.jsonLdObject;
            
            const wsProfileFinish = this.workspaceContentProfile || resolveWorkspaceContentProfile(null);
            const rawSec7Finish = this.state.a10_result['section_7_html'] || wsProfileFinish.defaultSekcja7 || '';
            const rawTipsFinish = this.state.a10_result['section_tips_html'] || '';
            const offer = {
                title: finalAllegroTitle || resolvedCanonicalName,
                canonical_product_name: resolvedCanonicalName || finalAllegroTitle,
                description: brandResponsibleService.stripContactInfo(this.state.a10_result['section_1_html'] || ''),
                description_extra1: brandResponsibleService.stripContactInfo(this.state.a10_result['section_2_html'] || ''),
                description_extra2: brandResponsibleService.stripContactInfo(stripRawInciFooterFromSection3(this.state.a10_result['section_3_html'] || '')),
                description_extra3: brandResponsibleService.stripContactInfo(this.state.a10_result['section_4_html'] || ''),
                description_extra4: brandResponsibleService.stripContactInfo(s5),
                extra_field_4245: brandResponsibleService.stripContactInfo(rawSec7Finish),
                section_tips_html: brandResponsibleService.stripContactInfo(rawTipsFinish),
                faq_schema_jsonld: faqSchema.jsonLdObject || undefined,
                faq_schema_script_tag: faqSchema.scriptTag || undefined,
                ingredients_inci: normalizeInciToLegalEnglish(this.state.extracted_data.inci?.value || '') || this.state.extracted_data.inci?.value,
                eu_responsible_person: this.state.extracted_data.eu_responsible_person,
                safety_warnings: this.state.a5_result?.mandatory_safety_warnings || [],
                source_map: {
                    title: { source: usedA6SeoTitle ? 'a6_seo_title' : 'deterministic_seo_title', matched_key: null },
                    description: { source: 'pipeline', matched_key: 'section_1' },
                    description_extra1: { source: 'pipeline', matched_key: 'section_2' },
                    description_extra2: { source: 'pipeline', matched_key: 'section_3' },
                    description_extra3: { source: 'pipeline', matched_key: 'section_4' },
                    description_extra4: { source: 'pipeline', matched_key: 'section_5' },
                    extra_field_4245: { source: 'pipeline', matched_key: 'section_7' },
                    section_tips_html: { source: 'pipeline', matched_key: 'section_tips' },
                    ingredients_inci: { source: 'baselinker', matched_key: null },
                    eu_responsible_person: { source: this.state.extracted_data.eu_responsible_person.source, matched_key: null },
                    safety_warnings: { source: 'a5', matched_key: null }
                }
            };
            
            this.state.final_offer = offer;
            
            traceInci(this.gtin, 'FINAL_OFFER_OBJECT', offer);
            
            const outDir = path.join(__dirname, 'out');
            if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
            const outWsTag = this.workspaceId ? `${String(this.workspaceId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)}_` : '';
            fs.writeFileSync(path.join(outDir, `offer_${outWsTag}${this.gtin}.json`), JSON.stringify(offer, null, 2));
            
            try {
                this.writeBackToBaseLinker(offer);
            } catch (err) {
                console.error('[WRITE_BACK] Odmowa zapisu wymuszona przez operatora:', err.message);
            }
        }

        if (this.state.final_offer) {
            try {
                const socketService = require('../../core/socket');
                socketService.emitToWorkspace(this.workspaceId, 'nexus-notification', {
                    type: 'PIPELINE_COMPLETE',
                    ean: this.gtin,
                    result: {
                        title: this.state.final_offer.title,
                        editorHtml: {
                            sekcja1: this.state.final_offer.description,
                            sekcja2: this.state.final_offer.description_extra1,
                            sekcja3: this.state.final_offer.description_extra2,
                            sekcja4: this.state.final_offer.description_extra3,
                            sekcja5: this.state.final_offer.description_extra4,
                            sekcja6: brandResponsibleService.stripContactInfo(this.state.a10_result?.['section_6_html'] || ''),
                            sekcjaTips: this.state.final_offer.section_tips_html || '',
                            sekcja7: this.state.final_offer.extra_field_4245
                        },
                        features: { 
                            ...(this.state.auto_mapped_allegro_params || {}),
                            "Skład/INCI": this.state.final_offer.ingredients_inci,
                            ...(this.state.extracted_data.warnings?.value ? { "Ostrzeżenia": this.state.extracted_data.warnings.value } : {}),
                            ...(this.state.extracted_data.usage?.value ? { "Sposób użycia": this.state.extracted_data.usage.value } : {})
                        }
                    }
                });
            } catch(e) {
                console.error('[Orchestrator] Błąd wysyłania PIPELINE_COMPLETE:', e.message);
            }
        }

        this.emitState();
    }
    
    resolveHitl({ node, decision, operator_note, resolved_at }) {
        if (!this.state.hitl_alert) throw new Error("No active HITL alert to resolve.");
        if (!operator_note || typeof operator_note !== 'string' || operator_note.trim().length === 0) {
            throw new Error("operator_note is missing or empty.");
        }
        
        if (!this.state.hitl_log) this.state.hitl_log = [];
        this.state.hitl_log.push({
            node,
            alert: this.state.hitl_alert,
            decision,
            note: operator_note.trim(),
            timestamp: resolved_at || new Date().toISOString()
        });

        if (decision === 'ACCEPT_AND_CONTINUE') {
            this.state.hitl_alert = null;
            this.state.node_status[node] = 'HITL_OVERRIDDEN';
            if (node === 'A10' && !this.state.a10_result) {
                this.state.a10_result = { ...(this.state.a7_result || {}) };
            }
            
            const nextNodeMap = {
                'EXTRACT': 'RUN_A1',
                'A1': 'RUN_A2',
                'A2': 'RUN_A4',
                'A4': 'RUN_A5',
                'A5': 'RUN_A6',
                'A6': 'RUN_A7',
                'A7': 'RUN_A11',
                'A11': 'RUN_A10',
                'A10': 'FINISH'
            };
            this.state.next_action = nextNodeMap[node] || 'HALT';
        } else if (decision === 'REJECT_AND_HALT') {
            // HALT zostaje
        } else {
            throw new Error("Invalid decision: " + decision);
        }
        this.emitState();
    }

    writeBackToBaseLinker(offer) {
        if (!WRITE_BACK_ENABLED) {
            console.log('[WRITE_BACK] Zablokowane stałą WRITE_BACK_ENABLED = false.');
            return;
        }
        
        const payload = {
            inventory_id: 1, // Domyślnie
            product_id: "", 
            ean: this.gtin,
            text_fields: {
                name: offer.title,
                description: offer.description,
                description_extra1: offer.description_extra1,
                description_extra2: offer.description_extra2,
                description_extra3: offer.description_extra3,
                description_extra4: offer.description_extra4,
                extra_field_4245: offer.extra_field_4245
            },
            features: {
                INCI: offer.ingredients_inci
            }
        };
        
        // request to https://api.baselinker.com/connector.php with addInventoryProduct
        return payload;
    }

}

module.exports = {
    Orchestrator,
    PHASE_1_GROUNDING,
    PHASE_2_LEGAL,
    PHASE_3_CREATION,
    PHASE_4_AUDIT,
    normalizeTags,
    sanitizeSection5Html,
    sanitizeSection6Html,
    applyDeterministicSectionSanitizers,
    computeComplianceAuditForSections,
    shouldEscalateToAgent10,
    applySectionPatch
};

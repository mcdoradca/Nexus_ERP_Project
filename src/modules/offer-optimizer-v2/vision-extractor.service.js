const axios = require('axios');
const https = require('https');
const sharp = require('sharp');
const aiWrapper = require('./ai.wrapper.js');
const baselinkerExtract = require('./baselinker.extract.js');
const { normalizeInciToLegalEnglish } = require('./normalization.js');
const { sanitizeLabelHighlights, sanitizeAllegroMarketingText } = require('./services/allegro-compliance.policy');
const { stitchCylindricalLabelImages } = require('./services/cylindrical-label-stitcher.service');
const {
    isGenericCategoryWordNotLine,
    isFabricSoftenerProduct,
    normalizeFabricSoftenerTerminology,
    resolveLabelPhysicalForm,
    validateDosageYieldMath,
    sanitizeScentValue,
    filterHeroIngredients,
    extractVerifiedLabelYield
} = require('./services/label-truth.helpers');

const imageHttpsAgent = new https.Agent({ 
    rejectUnauthorized: false,
    family: 4 
});

/**
 * Bezpieczne i odporne na WAF pobranie bufora obrazu z obsługą Data URI,
 * wielopoziomowej kaskady nagłówków (Tier 1-4) oraz weryfikacji MIME.
 */
async function fetchImageBuffer(url, timeoutMs = 15000, onLog = () => {}) {
    if (!url || typeof url !== 'string') {
        throw new Error('Brak poprawnego adresu URL obrazu.');
    }

    if (url.startsWith('data:')) {
        const matches = url.match(/^data:([^;]+);base64,(.+)$/);
        if (matches) {
            return {
                buffer: Buffer.from(matches[2], 'base64'),
                mimeType: matches[1],
                tierUsed: 'Data URI'
            };
        }
    }

    let refererHeader = undefined;
    try {
        const parsedUrl = new URL(url);
        refererHeader = `${parsedUrl.protocol}//${parsedUrl.host}/`;
    } catch (_) {
        // Ignorujemy błędy parsowania nieprawidłowych stringów URL
    }

    const fetchTiers = [
        {
            name: 'Tier 1 (Browser + Referer)',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7,it;q=0.6',
                ...(refererHeader ? { 'Referer': refererHeader } : {})
            }
        },
        {
            name: 'Tier 2 (Googlebot-Image WAF Whitelist)',
            headers: {
                'User-Agent': 'Googlebot-Image/1.0',
                'Accept': 'image/*,*/*;q=0.8'
            }
        },
        {
            name: 'Tier 3 (No User-Agent / Minimal HTTP)',
            headers: {
                'Accept': '*/*'
            }
        },
        {
            name: 'Tier 4 (cURL Native)',
            headers: {
                'User-Agent': 'curl/7.88.1',
                'Accept': '*/*'
            }
        }
    ];

    const perAttemptTimeout = Math.max(3500, Math.floor(timeoutMs / fetchTiers.length));
    let lastError = null;

    for (let i = 0; i < fetchTiers.length; i++) {
        const tier = fetchTiers[i];
        try {
            const response = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: perAttemptTimeout,
                httpsAgent: imageHttpsAgent,
                headers: tier.headers
            });

            const contentType = response.headers['content-type'] || 'image/jpeg';
            const rawMime = contentType.split(';')[0].trim().toLowerCase();

            // Tarcza weryfikacji MIME: eliminacja fałszywych stron błędów HTML z kodem 200
            if (rawMime.includes('text/html') || rawMime.includes('text/plain') || rawMime.includes('application/json')) {
                throw new Error(`Serwer zwrócił dokument tekstowy (${rawMime}) zamiast pliku graficznego.`);
            }

            if (!response.data || response.data.length < 100) {
                throw new Error(`Pobrany bufor obrazu jest zbyt mały lub pusty (${response.data ? response.data.length : 0} B).`);
            }

            if (i > 0) {
                onLog(`[VISION EXTRACTOR] Obraz pobrany pomyślnie za pomocą tarczy awaryjnej: ${tier.name}.`);
            }

            return {
                buffer: Buffer.from(response.data),
                mimeType: rawMime.startsWith('image/') ? rawMime : 'image/jpeg',
                tierUsed: tier.name
            };
        } catch (err) {
            lastError = err;
            const errStatus = err.response ? `HTTP ${err.response.status}` : (err.code || err.message);
            if (i < fetchTiers.length - 1) {
                onLog(`[VISION EXTRACTOR] ${tier.name} odrzucony (${errStatus}). Przełączam na ${fetchTiers[i + 1].name}...`);
            }
        }
    }

    throw new Error(`Wszystkie ${fetchTiers.length} strategie pobierania obrazu zawiodły. Ostatni błąd: ${lastError ? lastError.message : 'Brak odpowiedzi'}`);
}

/**
 * Przycina zbędne białe marginesy packshotu dla etykiety frontowej, zachowując pełną czytelność tekstu.
 */
async function prepareFrontLabelImage(buffer, mimeType = 'image/jpeg') {
    const fallback = {
        mimeType: mimeType || 'image/jpeg',
        base64: buffer.toString('base64'),
        width: null,
        height: null,
        trimmed: false
    };
    try {
        const meta = await sharp(buffer).metadata();
        const width = meta?.width || null;
        const height = meta?.height || null;
        if (!width || !height || width < 160 || height < 160) {
            return { ...fallback, width, height };
        }
        let workBuf = buffer;
        let trimmed = false;
        try {
            const trimmedRes = await sharp(buffer)
                .trim({ threshold: 20 })
                .jpeg({ quality: 93, mozjpeg: true })
                .toBuffer({ resolveWithObject: true });
            const tw = trimmedRes?.info?.width || 0;
            const th = trimmedRes?.info?.height || 0;
            if (tw >= 140 && th >= 140 && (tw * th) <= (width * height * 0.92)) {
                workBuf = trimmedRes.data;
                trimmed = true;
            }
        } catch (_) {
            // Bezpieczny fallback do pełnego obrazu frontu
        }
        return {
            mimeType: trimmed ? 'image/jpeg' : (mimeType || 'image/jpeg'),
            base64: workBuf.toString('base64'),
            width,
            height,
            trimmed
        };
    } catch (_) {
        return fallback;
    }
}

/**
 * Przygotowuje zestaw obrazów kontretykiety (pełne ujęcie + zbliżenia ROI z powiększeniem Lanczos3),
 * aby drobny druk składu INCI i tabeli dozowania nie gubił się na białych marginesach packshotu.
 */
async function prepareBackLabelImageSet(buffer, mimeType = 'image/jpeg') {
    const fallback = {
        fullImage: {
            label: 'ZDJĘCIE 1 (PEŁNA KONTRETYKIETA PRODUKTU):',
            mimeType: mimeType || 'image/jpeg',
            base64: buffer.toString('base64')
        },
        mainLabelCrop: null,
        dosageZoomCrop: null,
        width: null,
        height: null,
        isLowResolution: false,
        trimmed: false
    };
    try {
        const meta = await sharp(buffer).metadata();
        const width = meta?.width || null;
        const height = meta?.height || null;
        if (!width || !height || width < 160 || height < 160) {
            return { ...fallback, width, height };
        }
        const isLowResolution = Math.max(width, height) < 1000;

        let workBuf = buffer;
        let workW = width;
        let workH = height;
        let trimmed = false;
        try {
            const trimmedRes = await sharp(buffer).trim({ threshold: 20 }).png().toBuffer({ resolveWithObject: true });
            const tw = trimmedRes?.info?.width || 0;
            const th = trimmedRes?.info?.height || 0;
            if (tw >= 120 && th >= 120 && (tw * th) <= (width * height * 0.92)) {
                workBuf = trimmedRes.data;
                workW = tw;
                workH = th;
                trimmed = true;
            }
        } catch (_) {
            // Obraz bez jednolitych marginesów
        }

        const cropLeft = 0;
        const cropWidth = workW;

        let mainLabelCrop = null;
        try {
            const mainTop = Math.max(0, Math.floor(workH * 0.22));
            const mainHeight = Math.max(80, Math.min(workH - mainTop, Math.ceil(workH * 0.75)));
            const mainTargetWidth = Math.min(2000, Math.max(cropWidth, 1400));
            const mainBuf = await sharp(workBuf)
                .extract({ left: cropLeft, top: mainTop, width: cropWidth, height: mainHeight })
                .resize({ width: mainTargetWidth, kernel: 'lanczos3', withoutEnlargement: false })
                .sharpen({ sigma: 0.9 })
                .jpeg({ quality: 93 })
                .toBuffer();
            mainLabelCrop = {
                label: 'ZBLIŻENIE 1 (GŁÓWNA STREFA KONTRETYKIETY – OSTRZEŻENIA, INCI, TABELA):',
                mimeType: 'image/jpeg',
                base64: mainBuf.toString('base64')
            };
        } catch (_) {
            mainLabelCrop = null;
        }

        let dosageZoomCrop = null;
        try {
            const doseTop = Math.max(0, Math.floor(workH * 0.48));
            const doseHeight = Math.max(60, Math.min(workH - doseTop, Math.ceil(workH * 0.49)));
            const doseTargetWidth = Math.min(2200, Math.max(cropWidth, 1600));
            const doseBuf = await sharp(workBuf)
                .extract({ left: cropLeft, top: doseTop, width: cropWidth, height: doseHeight })
                .resize({ width: doseTargetWidth, kernel: 'lanczos3', withoutEnlargement: false })
                .sharpen({ sigma: 1.1 })
                .jpeg({ quality: 94 })
                .toBuffer();
            dosageZoomCrop = {
                label: 'ZBLIŻENIE 2 (POWIĘKSZONA DOLNA CZĘŚĆ ETYKIETY – TABELA DOZOWANIA, IKONA NAKRĘTKI, POJEMNOŚĆ):',
                mimeType: 'image/jpeg',
                base64: doseBuf.toString('base64')
            };
        } catch (_) {
            dosageZoomCrop = null;
        }

        return {
            fullImage: fallback.fullImage,
            mainLabelCrop,
            dosageZoomCrop,
            width,
            height,
            isLowResolution,
            trimmed
        };
    } catch (_) {
        return fallback;
    }
}

const FRONT_VISION_PROMPT = `# [AGENT 0 - FRONT-PACK VISION EXTRACTOR v1.0]
Jesteś precyzyjnym systemem komputerowej analizy wizualnej opakowań produktów e-commerce.
Twoim zadaniem jest odczytanie wyłącznie twardych faktów widocznych na załączonym zdjęciu przedniej części opakowania (etykieta frontowa / packshot).

DOKTRYNA ZAMKNIĘTEGO ŚWIATA I ONTOLOGII PRODUKTU:
- Kategoryczny zakaz konfabulacji, domysłów i szacowania "na oko".
- Zanim przypiszesz parametry, USTAL CZYM FIZYCZNIE JEST PRZEDMIOT NA ZDJĘCIU:
  * Jeśli to artykuł higieniczny, przybór lub narzędzie (np. szczoteczka do zębów, nić, gąbka, pęseta), jest to wyrób bezwonny! KATEGORYCZNY ZAKAZ przypisywania zapachu (zapach_wariant = null).
  * Oznaczenia na szczoteczkach i akcesoriach typu "Medium", "Soft", "Hard", "Ultra Soft", "Średnia", "Miękka", "Twarda" to TWARDOŚĆ WŁOSIA (twardosc_wlosia), a NIE wariant zapachowy!
- Jeśli dana cecha lub parametr nie jest wyraźnie widoczny na etykiecie frontowej, zwróć dla niego wartość null.
- Zwracaj wyłącznie dane w 100% pewne i czytelne z grafiki.

KRYTYCZNE ZADANIA EKSTRAKCJI:
0. Oficjalna identyfikacja produktu z przedniej etykiety:
   - "marka_front": dokładna nazwa marki z logo na froncie (np. "Viakal", "Cif", "Chanteclair", "Felce Azzurra", "Soft").
   - "linia_produktowa_front": nazwa submarki lub kolekcji produktu z frontu (np. "Bagno Express", "Vetro Doccia Express", "i Concentrati", "Classico"). KATEGORYCZNY ZAKAZ wpisywania ogólnych włoskich lub polskich słów oznaczających sam rodzaj produktu ("Detersivo", "Detersivo Liquido", "Ammorbidente", "Lavatrice", "Bucato", "Detergente", "Płyn do prania", "Płyn do płukania")! Jeśli na etykiecie obok marki i wariantu widnieje tylko nazwa kategorii (np. "Soft Detersivo Total Black"), zwróć null.
   - "wariant_etykieta_front": oryginalna, pełna nazwa wariantu zapachowego lub wersji z frontu (np. "Fiori di Primavera", "Lavanda", "Classico", "Total Black"). Jeśli brak, null.
   - "pelna_nazwa_etykieta": spójna oficjalna nazwa produktu odczytana 1:1 z opakowania (Marka + Linia + Wariant, np. "Viakal Bagno Express Fiori di Primavera", "Soft Detersivo Total Black"). BEZWZGLĘDNIE pomijaj hasła reklamowe typu "Nr 1", "N°1 Contro il Calcare", "Nowość", "Format XXL".
   - "bez_splukiwania": ustaw true WYŁĄCZNIE wtedy, gdy na froncie widnieje wyraźne oznaczenie formuły bez spłukiwania ("SENZA RISCIACQUO", "Bez spłukiwania", "No Rinse", "Sans rinçage", "Ohne Ausspülen"); w przeciwnym razie false lub null.
1. Pojemność lub waga: odczytaj dokładną wartość z jednostką (np. "650 ml", "750 ml", "1.5 l", "2,25 l", "2250 ml", "500 g", "1.5 kg"). Jeśli brak, null.
2. Wyłącznie rzeczywista nuta zapachowa ("zapach_wariant"): podaj WYŁĄCZNIE rzeczywistą nutę zapachową zadeklarowaną na etykiecie i przetłumaczoną na język polski (np. "Lawenda", "Białe piżmo", "Mydło marsylskie", "Cytryna i mięta", "Wiosenne kwiaty", "Talk i irys").
   - JEŚLI PRODUKT NIE POSIADA WYRAŹNIE WSKAZANEJ NUTY ZAPACHOWEJ (lub jest artykułem bezwonnym typu szczoteczka do zębów), ZWRÓĆ NULL!
   - KATEGORYCZNY ZAKAZ wpisywania w zapach_wariant nazwy wariantu/funkcji produktu, przeznaczenia kolorystycznego ani ogólnych określeń reklamowych: "Pulito Profondo", "Głębokie czyszczenie", "Extra Smacchiante", "Sgrassatore", "Total Black", "Color", "Bianchi", "Classico", "Universale", "Delicato", "Delikatny", "Sensitive", "Concentrato", "Lavatrice", "Profumo di pulito"!
   - KATEGORYCZNY ZAKAZ wpisywania składników chemicznych/czyszczących jako zapachu! Napisy typu "con Candeggina" (z wybielaczem), "con Bicarbonato" (z sodą), "con Aceto" (z octem), "con Ammoniaca" (z amoniakiem) oznaczają SKŁADNIK AKTYWNY (wpisz "Wybielacz", "Soda oczyszczona" lub "Ocet" do kluczowe_skladniki_front), a dla zapach_wariant zwróć null (chyba że obok podano rzeczywistą nutę zapachową np. Cytryna, Eukaliptus).
3. Twardość włosia (dla szczoteczek do zębów i pędzli): odczytaj stopień twardości (np. "Soft", "Medium", "Hard", "Ultra Soft", "Średnia", "Miękka", "Twarda"). Jeśli produkt nie posiada włosia, null.
4. Postać fizyczna: precyzyjnie określ postać po polsku na podstawie tego, co widnieje na etykiecie ("płyn", "żel", "pianka", "spray", "proszek", "kapsułki", "tabletki", "krem", "balsam", "mleczko", "chusteczki", "szczoteczka manualna", "wyrób higieniczny"). KRYTYCZNA ZASADA ETYKIETOWA: włoski detergent płynny opisany jako "Detersivo", "Detersivo liquido" lub "Ammorbidente" w butelce BEZ wyraźnego napisu "Gel" / "Żel" na froncie ma postać "płyn" (NIGDY nie wpisuj "żel" ani hybrydy "płyn żel"!). "żel" zwracaj WYŁĄCZNIE wtedy, gdy etykieta wyraźnie deklaruje formę żelową ("Gel" / "Żel").
5. Typ dozownika / zamknięcia: wskaż widoczny mechanizm po polsku (np. "pompka", "atomizer / spray", "korek / nakrętka", "nakrętka z miarką", "brak").
6. Wydajność lub liczba użyć: jeśli podano liczbę prań, kapsułek lub doz (np. "40 prań", "60 kapsułek", "100 doz"), wpisz po polsku. W przeciwnym razie null.
7. Przeznaczenie frontowe: główne docelowe zastosowanie podane na froncie, przetłumaczone w 100% na język polski bez obcojęzycznych wtrąceń w nawiasach (np. "uniwersalne czyszczenie powierzchni", "do czyszczenia kuchni i łazienki", "do higieny jamy ustnej", "do tkanin kolorowych"). Jeśli brak, null.
8. Zweryfikowane wyróżniki i certyfikaty użytkowe z etykiety ("glowne_hasla_front"): lista WYŁĄCZNIE obiektywnych, weryfikowalnych faktów użytkowych, testów i certyfikatów widocznych na froncie PRZETŁUMACZONYCH W 100% NA RZECZOWY JĘZYK POLSKI (np. ["Bez spłukiwania", "Testowany dermatologicznie", "Bez smug", "Bez chloru", "Butelka w 30% z plastiku z recyklingu", "Ogranicza powstawanie kropel i zacieków", "Neutralizuje nieprzyjemne zapachy"]). Jeśli na froncie widnieje "SENZA RISCIACQUO", OBOWIĄZKOWO umieść "Bez spłukiwania" na liście. KATEGORYCZNY ZAKAZ przepisywania haseł reklamowych, rankingów ("Nr 1", "N°1", "Najlepiej sprzedający się", "Il più venduto", "Bestseller"), rekomendacji obcych marek ("Raccomandato da Ideal Standard", "Polecany przez..."), etykiet rozmiaru/hype ("Format XXL", "Mega", "Nowość", "Ulepszona formuła", "Formula potente", "Luxury", "Premium", "100%"), zwrotów sprzedażowych ("do Twojej łazienki") ani obcojęzycznych sloganów! Jeśli na froncie są wyłącznie slogany reklamowe, zwróć pustą tablicę [].
9. Kluczowe składniki wyróżnione na froncie (Hero Ingredients): lista WYŁĄCZNIE rzeczywistych substancji aktywnych, ekstraktów, olejków lub związków chemicznych eksponowanych na przedniej etykiecie, przetłumaczona na język polski (np. ["Wybielacz", "Olej arganowy", "Mydło marsylskie", "Kwas hialuronowy", "Aktywny tlen", "Soda oczyszczona", "Aloes"]). KATEGORYCZNY ZAKAZ wpisywania do kluczowe_skladniki_front ogólnych nazw funkcji/kategorii produktu typu "Odtłuszczacz" ("con Sgrassatore"), "Odplamiacz" ("Smacchiante"), "Odkamieniacz" lub "Detergent" — te umieść w glowne_hasla_front (np. "Formuła odtłuszczająca", "Działanie odplamiające"). Jeśli brak rzeczywistych składników wyróżnionych na froncie, zwróć pustą tablicę [].
10. Rodzaj opakowania ("opakowanie_rodzaj"): określ po polsku typ pojemnika ze zdjęcia (np. "plastikowa butelka z atomizerem", "butelka z pompką", "plastikowa butelka", "zapas / worek / doypack", "kartonik", "plastikowe pudełko", "puszka (spray)", "tubka", "słoik", "kanister"). Jeśli niepewne, null.
11. Liczba sztuk ("liczba_sztuk"): wyłącznie jeśli na froncie wyraźnie podano liczbę sztuk/tabletek/kapsułek/wkładów (np. "40 szt.", "25 kapsułek", "12 szt."). Dla pojedynczej butelki bez oznaczenia wielopaku zwróć null.
12. Kraj produkcji ("kraj_produkcji_etykieta"): wyłącznie jeśli wyraźnie widoczny na froncie (np. "Made in Italy" -> "Włochy", "Made in Germany" -> "Niemcy"). W przeciwnym razie null.
13. Waga netto ("waga_netto"): jeśli oprócz lub zamiast objętości na froncie widnieje waga netto w gramach/kilogramach (np. "48 g", "150 g", "1.5 kg"), podaj dokładną wartość z jednostką; inaczej null.
14. Wielkość / format opakowania ("wielkosc_format"): jeśli etykieta wyraźnie oznacza format (np. "Travel Size", "Mini", "Miniaturka", "Format podróżny", "Produkt pełnowymiarowy", "Family Size", "Mega"), zwróć ją; inaczej null.
15. Typ skóry / włosów / tkanin ("typ_skory_wlosow"): typ docelowy widoczny na froncie przetłumaczony na polski (np. "skóra wrażliwa", "włosy suche", "tkaniny ciemne"); inaczej null.
16. Działanie i właściwości ("dzialanie_wlasciwosci"): lista zweryfikowanych właściwości z frontu po polsku (np. ["nawilżające", "kojące", "chłodzące", "bez smug"]); inaczej [].
17. Deklaracje Free-From / Cechy specjalne ("deklaracje_free_from"): wyłącznie deklaracje wyraźnie napisane na etykiecie po polsku (np. ["Vegan", "bez parabenów", "bez silikonów", "bez alkoholu", "testowany dermatologicznie"]); jeśli brak, zwróć [].
18. Oznaczenia regulacyjne i kody jeśli widoczne z przodu: "numeric_ph" (liczba pH np. "5.5"), "pao_trwalosc" (symbol otwartego słoiczka np. "12M"), "ufi_code" (kod UFI), "manufacturer_name" (nazwa producenta), "manufacturer_address_contact" (adres/kontakt producenta), "ean_kod_kreskowy" (cyfry kodu EAN); jeśli niewidoczne, null.
19. Jeśli na froncie (np. przy etykiecie 1-stronnej lub owijanej puszce/butelce) widoczny jest również skład INCI, ostrzeżenia bezpieczeństwa lub sposób użycia: podaj je analogicznie w "inci" (angielska nomenklatura INCI / WE 648/2004), "warnings" (po polsku) oraz "usage_instructions" (po polsku); w przeciwnym razie null.
UWAGA PRAWNA (BPR 528/2012 & Allegro 2026): Jeśli na zagranicznym opakowaniu widnieje słowo "Igienizzante", "Antibatterico", "Sanitizing", "Antibacterial" lub "Antybakteryjny", tłumacz je wyłącznie jako "Higieniczna czystość" lub "Głębokie oczyszczanie" (zakaz przypisywania właściwości biobójczych/antybakteryjnych/przeciwwirusowych). Pomijaj wszelkie hasła reklamowe producenta, rankingi rynkowe i nazwy obcych firm rekomendujących.`;

const frontVisionSchema = {
    type: "object",
    properties: {
        marka_front: { type: ["string", "null"] },
        linia_produktowa_front: { type: ["string", "null"] },
        wariant_etykieta_front: { type: ["string", "null"] },
        pelna_nazwa_etykieta: { type: ["string", "null"] },
        bez_splukiwania: { type: ["boolean", "null"] },
        pojemnosc_waga: { type: ["string", "null"] },
        waga_netto: { type: ["string", "null"] },
        wielkosc_format: { type: ["string", "null"] },
        zapach_wariant: { type: ["string", "null"] },
        twardosc_wlosia: { type: ["string", "null"] },
        postac: { type: ["string", "null"] },
        dozownik: { type: ["string", "null"] },
        wydajnosc_liczba_uzyc: { type: ["string", "null"] },
        przeznaczenie_front: { type: ["string", "null"] },
        typ_skory_wlosow: { type: ["string", "null"] },
        dzialanie_wlasciwosci: {
            type: "array",
            items: { type: "string" }
        },
        glowne_hasla_front: {
            type: "array",
            items: { type: "string" }
        },
        kluczowe_skladniki_front: {
            type: "array",
            items: { type: "string" }
        },
        deklaracje_free_from: {
            type: "array",
            items: { type: "string" }
        },
        opakowanie_rodzaj: { type: ["string", "null"] },
        liczba_sztuk: { type: ["string", "null"] },
        kraj_produkcji_etykieta: { type: ["string", "null"] },
        numeric_ph: { type: ["string", "null"] },
        pao_trwalosc: { type: ["string", "null"] },
        ufi_code: { type: ["string", "null"] },
        manufacturer_name: { type: ["string", "null"] },
        manufacturer_address_contact: { type: ["string", "null"] },
        ean_kod_kreskowy: { type: ["string", "null"] },
        inci: { type: ["string", "null"] },
        warnings: { type: ["string", "null"] },
        usage_instructions: { type: ["string", "null"] }
    },
    required: ["postac", "dozownik"]
};

/**
 * Chroni oficjalne nazwy własne i warianty z etykiety (np. "Pulito Profondo", "Extra Smacchiante", "Total Black")
 * wyłącznie przed naruszeniami BPR 528/2012, "100%" oraz hasłami marketingowymi ("Nr 1", "Format XXL"),
 * NIE tłumacząc oryginalnych włoskich/angielskich nazw linii ani wariantów.
 */
function sanitizeVisionOfficialName(str) {
    if (!str || typeof str !== 'string') return str;
    let cleaned = str
        .replace(/\b(antybakteryjn[a-ząćęłńóśźż]*|przeciwbakteryjn[a-ząćęłńóśźż]*|antibatteric[oaie]|antibacterial)\b/gi, 'higienicznie oczyszczający')
        .replace(/\b(przeciwwirusow[a-ząćęłńóśźż]*|antywirusow[a-ząćęłńóśźż]*|wirusobójcz[a-ząćęłńóśźż]*|antiviral)\b/gi, 'głęboko oczyszczający')
        .replace(/\b(biobójcz[a-ząćęłńóśźż]*|bakteriobójcz[a-ząćęłńóśźż]*|grzybobójcz[a-ząćęłńóśźż]*|pleśniobójcz[a-ząćęłńóśźż]*)\b/gi, 'intensywnie czyszczący')
        .replace(/\b(dezynfekuj[a-ząćęłńóśźż]*|dezynfekcj[a-ząćęłńóśźż]*|odkażaj[a-ząćęłńóśźż]*|odkaża[a-ząćęłńóśźż]*|igienizzante|disinfettante|sanitizing)\b/gi, 'zapewniający higieniczną czystość')
        .replace(/\b(zabija|usuwa|eliminuje|likwiduje)\s+(?:do\s+)?99[.,]9%\s*(?:bakterii|wirusów|zarazków|drobnoustrojów|mikrobów)\b/gi, 'skutecznie usuwa zanieczyszczenia i osady')
        .replace(/(?<!\d)(?:100|99[.,]9)\s*%\s*/g, '');
    cleaned = sanitizeAllegroMarketingText(cleaned, { isFeatureHighlight: false })
        .replace(/\s{2,}/g, ' ')
        .trim();
    return cleaned;
}

function sanitizeVisionFrontText(str) {
    if (!str || typeof str !== 'string') return str;
    let cleaned = str
        // 1. Tarcza BPR 528/2012 (Biobójcze -> Higieniczne)
        .replace(/\b(antybakteryjn[a-ząćęłńóśźż]*|przeciwbakteryjn[a-ząćęłńóśźż]*|antibatteric[oaie]|antibacterial)\b/gi, 'higienicznie oczyszczający')
        .replace(/\b(przeciwwirusow[a-ząćęłńóśźż]*|antywirusow[a-ząćęłńóśźż]*|wirusobójcz[a-ząćęłńóśźż]*|antiviral)\b/gi, 'głęboko oczyszczający')
        .replace(/\b(biobójcz[a-ząćęłńóśźż]*|bakteriobójcz[a-ząćęłńóśźż]*|grzybobójcz[a-ząćęłńóśźż]*|pleśniobójcz[a-ząćęłńóśźż]*)\b/gi, 'intensywnie czyszczący')
        .replace(/\b(dezynfekuj[a-ząćęłńóśźż]*|dezynfekcj[a-ząćęłńóśźż]*|odkażaj[a-ząćęłńóśźż]*|odkaża[a-ząćęłńóśźż]*|igienizzante|disinfettante|sanitizing)\b/gi, 'zapewniający higieniczną czystość')
        .replace(/\b(zabija|usuwa|eliminuje|likwiduje)\s+(?:do\s+)?99[.,]9%\s*(?:bakterii|wirusów|zarazków|drobnoustrojów|mikrobów)\b/gi, 'skutecznie usuwa zanieczyszczenia i osady')
        // 2. Eliminacja zakazanych przez Allegro deklaracji "100%" i "99,9%" z etykiety frontowej (z zachowaniem fleksji polskiej)
        .replace(/\busuwa\s+(?:nawet\s+|do\s+)?100\s*%\s+uporczywego\s+brudu\b/gi, (m) => /^[A-Z]/.test(m) ? 'Skutecznie usuwa uporczywy brud' : 'skutecznie usuwa uporczywy brud')
        .replace(/\busuwa\s+(?:nawet\s+|do\s+)?100\s*%\s+tłuszczu\b/gi, (m) => /^[A-Z]/.test(m) ? 'Skutecznie usuwa tłuszcz' : 'skutecznie usuwa tłuszcz')
        .replace(/\busuwa\s+(?:nawet\s+|do\s+)?100\s*%\s+kamienia\b/gi, (m) => /^[A-Z]/.test(m) ? 'Skutecznie usuwa kamień' : 'skutecznie usuwa kamień')
        .replace(/\busuwa\s+(?:nawet\s+|do\s+)?100\s*%/gi, (m) => /^[A-Z]/.test(m) ? 'Skutecznie usuwa całość' : 'skutecznie usuwa całość')
        .replace(/\bw\s+100\s*%/gi, 'w pełni')
        .replace(/(?<!\d)(?:100|99[.,]9)\s*%\s*/g, '')
        // 3. Usuwanie obcojęzycznych wtrąceń i czystych sloganów z etykiety
        .replace(/\s*\(\s*(?:multiuso|potere\s+sbiancante|schiuma\s+potente|spray\s+attivo|formula\s+migliorata|azione\s+sgrassante|senza\s+aloni|senza\s+risciacquo|con\s+candeggina|candeggina|z\s+wybielaczem|pulito\s+profondo|profumo\s+di\s+pulito)\s*\)/gi, '')
        // 4. Neutralizacja włoskich haseł z etykiety na rzeczowe fakty użytkowe (bez sloganów reklamowych)
        .replace(/\bformula\s+migliorata\b/gi, '')
        .replace(/\bspray\s+attivo\b/gi, '')
        .replace(/\bpotere\s+sbiancante\b/gi, '')
        .replace(/\bschiuma\s+potente\b/gi, '')
        .replace(/\bazione\s+sgrassante\b/gi, 'Działanie odtłuszczające')
        .replace(/\bsenza\s+aloni\b/gi, 'Bez smug')
        .replace(/\bsenza\s+risciacquo\b/gi, 'Bez spłukiwania')
        .replace(/\bprofumo\s+di\s+pulito\b/gi, '')
        .replace(/\bpulito\s+profondo\b/gi, 'Głębokie czyszczenie')
        .replace(/\bcon\s+candeggina\b/gi, 'z wybielaczem')
        .replace(/\bcandeggina\b/gi, 'Wybielacz')
        .replace(/\bmultiuso\b/gi, 'wielofunkcyjny');
    cleaned = sanitizeAllegroMarketingText(cleaned, { isFeatureHighlight: true })
        .replace(/\s{2,}/g, ' ')
        .trim();
    if (cleaned.length > 0 && /^[a-ząćęłńóśźż]/.test(cleaned) && /^[A-ZĄĆĘŁŃÓŚŹŻ0-9]/.test(str.trim())) {
        cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    }
    return cleaned;
}

/**
 * Ekstrahuje cechy fizyczne i wizualne z przedniego zdjęcia produktu za pomocą Gemini 3.8 Flash Vision.
 * Obsługuje pojedynczy adres URL oraz tablicę alternatywnych ujęć packshotu z galerii PIM.
 */
async function extractFrontPackFeatures(imageUrlOrCandidates, ean = null, onLog = () => {}) {
    const candidateUrls = Array.isArray(imageUrlOrCandidates)
        ? imageUrlOrCandidates.filter(u => typeof u === 'string' && u.trim().length > 0)
        : (typeof imageUrlOrCandidates === 'string' && imageUrlOrCandidates.trim().length > 0 ? [imageUrlOrCandidates.trim()] : []);

    if (candidateUrls.length === 0) {
        return { raw: null, pimFeatures: {}, skipped: true, reason: 'Brak dostępnego adresu URL zdjęcia w PIM' };
    }

    let buffer = null;
    let mimeType = 'image/jpeg';
    let tierUsed = 'N/A';
    let lastError = null;
    let successfulUrl = null;

    for (let idx = 0; idx < candidateUrls.length; idx++) {
        const currentUrl = candidateUrls[idx];
        const candidateLabel = candidateUrls.length > 1 ? ` (Zdjęcie ${idx + 1}/${candidateUrls.length})` : '';
        try {
            onLog(`[VISION EXTRACTOR] Pobieranie obrazu do analizy etykiety frontowej dla EAN: ${ean || 'N/A'}${candidateLabel}...`);
            const fetchRes = await fetchImageBuffer(currentUrl, 15000, onLog);
            buffer = fetchRes.buffer;
            mimeType = fetchRes.mimeType;
            tierUsed = fetchRes.tierUsed;
            successfulUrl = currentUrl;
            break;
        } catch (fetchErr) {
            lastError = fetchErr;
            onLog(`[VISION EXTRACTOR OSTRZEŻENIE] Niepowodzenie pobierania zdjęcia${candidateLabel}: ${fetchErr.message}`);
        }
    }

    if (!buffer) {
        const errMsg = `Nie udało się pobrać żadnego z ${candidateUrls.length} dostępnych zdjęć packshotu: ${lastError ? lastError.message : 'Brak danych'}`;
        console.warn(`[VISION EXTRACTOR BŁĄD] ${errMsg}`);
        onLog(`[VISION EXTRACTOR OSTRZEŻENIE] ${errMsg}. Potok kontynuuje na danych tekstowych PIM.`);
        return {
            raw: null,
            pimFeatures: {},
            skipped: true,
            error: errMsg
        };
    }

    try {
        onLog(`[VISION EXTRACTOR] Obraz pobrany pomyślnie (${(buffer.length / 1024).toFixed(1)} KB, MIME: ${mimeType}, ${tierUsed}). Uruchamianie analizy Vision AI (Agent 0)...`);
        
        const base64Data = buffer.toString('base64');
        const preparedFront = await prepareFrontLabelImage(buffer, mimeType);
        const { result, usage } = await aiWrapper.callAgentWithTelemetry({
            agentId: "0",
            systemInstruction: FRONT_VISION_PROMPT,
            prompt: `Odczytaj cechy fizyczne z przedniej etykiety produktu (EAN: ${ean || 'N/A'}) zgodnie z instrukcjami systemowymi.`,
            schema: frontVisionSchema,
            image: {
                mimeType: preparedFront.mimeType,
                base64: preparedFront.base64
            },
            onLog
        });

        const pimFeatures = {};
        if (result.marka_front && String(result.marka_front).trim().length > 0) {
            const cleanBrand = String(result.marka_front).trim();
            pimFeatures['Marka'] = cleanBrand;
            pimFeatures['Marka (Front)'] = cleanBrand;
        }
        if (result.linia_produktowa_front && String(result.linia_produktowa_front).trim().length > 0) {
            const cleanLine = sanitizeVisionOfficialName(String(result.linia_produktowa_front).trim());
            if (cleanLine && !isGenericCategoryWordNotLine(cleanLine)) {
                pimFeatures['Linia produktowa (Front)'] = cleanLine;
            }
        }
        if (result.wariant_etykieta_front && String(result.wariant_etykieta_front).trim().length > 0) {
            const cleanVariant = sanitizeVisionOfficialName(String(result.wariant_etykieta_front).trim());
            if (cleanVariant) pimFeatures['Wariant (Etykieta Front)'] = cleanVariant;
        }
        if (result.pelna_nazwa_etykieta && String(result.pelna_nazwa_etykieta).trim().length > 0) {
            const cleanOfficial = sanitizeVisionOfficialName(String(result.pelna_nazwa_etykieta).trim());
            if (cleanOfficial) pimFeatures['Nazwa produktu (Etykieta Front)'] = cleanOfficial;
        }
        if (result.pojemnosc_waga && String(result.pojemnosc_waga).trim().length > 0) {
            const val = String(result.pojemnosc_waga).trim();
            pimFeatures['Pojemność / Waga'] = val;
            
            // Mapowanie kanoniczne dla BaseLinkera i Allegro
            const lowerVal = val.toLowerCase();
            if (/\b(ml|l|litr|litra|litrów|fl\s*oz)\b/i.test(lowerVal) || (!/\b(kg|g|gram)\b/i.test(lowerVal))) {
                pimFeatures['Pojemność'] = val;
            }
            if (/\b(kg|g|gram|gramów)\b/i.test(lowerVal)) {
                pimFeatures['Waga'] = val;
            }
        }
        if (result.waga_netto && String(result.waga_netto).trim().length > 0) {
            const weightVal = String(result.waga_netto).trim();
            pimFeatures['Waga netto (Front)'] = weightVal;
            if (!pimFeatures['Waga']) {
                pimFeatures['Waga'] = weightVal;
            }
        }
        if (result.wielkosc_format && String(result.wielkosc_format).trim().length > 0) {
            pimFeatures['Wielkość / Format (Front)'] = String(result.wielkosc_format).trim();
        }
        if (result.twardosc_wlosia && String(result.twardosc_wlosia).trim().length > 0) {
            pimFeatures['Twardość włosia'] = String(result.twardosc_wlosia).trim();
        }
        if (result.zapach_wariant && String(result.zapach_wariant).trim().length > 0) {
            const rawZapach = sanitizeVisionOfficialName(String(result.zapach_wariant).trim());
            // Tarcza ontologiczna 1: Jeśli do zapachu omyłkowo trafiło oznaczenie twardości włosia (np. MEDIUM, SOFT, HARD), przenieś do Twardość włosia
            if (/^(soft|medium|hard|ultra\s*soft|extra\s*soft|średni[a|e]?|miękki[a|e]?|tward[y|a|e]?)$/i.test(rawZapach)) {
                pimFeatures['Twardość włosia'] = rawZapach;
            } else if (/^(?:(?:z\s+)?wybielacz(?:em)?|candeggina|con\s+candeggina|(?:z\s+)?sod[ąa]|bicarbonato|(?:z\s+)?octem|aceto|(?:z\s+)?amoniakiem|ammoniaca)$/i.test(rawZapach)) {
                // Tarcza ontologiczna 2: Składniki chemiczne (np. wybielacz / soda / ocet) to NIE nuta zapachowa -> przenieś do Składników wiodących
                const heroList = Array.isArray(result.kluczowe_skladniki_front) ? result.kluczowe_skladniki_front : [];
                const cleanHero = /wybielacz|candeggina/i.test(rawZapach) ? 'Wybielacz' : rawZapach;
                if (!heroList.some(h => String(h).toLowerCase().includes(cleanHero.toLowerCase()))) {
                    result.kluczowe_skladniki_front = [...heroList, cleanHero];
                }
            } else {
                const scentRes = sanitizeScentValue(rawZapach);
                if (scentRes.valid && scentRes.value) {
                    pimFeatures['Zapach'] = scentRes.value;
                    pimFeatures['Zapach (Front)'] = scentRes.value;
                }
            }
        }
        if (result.postac && String(result.postac).trim().length > 0) {
            const cleanPostac = sanitizeVisionFrontText(String(result.postac).trim());
            if (cleanPostac) {
                pimFeatures['Postać'] = cleanPostac;
                pimFeatures['Postać (Etykieta)'] = cleanPostac;
            }
        }
        const labelFormResolved = resolveLabelPhysicalForm({
            visionFeatures: pimFeatures,
            officialLabelName: pimFeatures['Nazwa produktu (Etykieta Front)'] || ''
        });
        if (labelFormResolved.isVerifiedFromLabel && labelFormResolved.canonicalForm &&
            (!pimFeatures['Postać (Etykieta)'] || /^(?:żel|zel|płyn\s+żel)$/i.test(pimFeatures['Postać (Etykieta)']))) {
            pimFeatures['Postać (Etykieta)'] = labelFormResolved.canonicalForm;
            pimFeatures['Postać'] = labelFormResolved.canonicalForm;
        }
        if (result.dozownik && String(result.dozownik).trim().length > 0) {
            const cleanDozownik = String(result.dozownik).trim();
            pimFeatures['Dozownik'] = cleanDozownik;
            pimFeatures['Dozownik (Etykieta)'] = cleanDozownik;
        }
        if (result.wydajnosc_liczba_uzyc && String(result.wydajnosc_liczba_uzyc).trim().length > 0) {
            pimFeatures['Wydajność'] = String(result.wydajnosc_liczba_uzyc).trim();
        }
        if (result.przeznaczenie_front && String(result.przeznaczenie_front).trim().length > 0) {
            const cleanPurpose = sanitizeVisionFrontText(String(result.przeznaczenie_front).trim());
            if (cleanPurpose) pimFeatures['Przeznaczenie (Front)'] = cleanPurpose;
        }
        if (Array.isArray(result.glowne_hasla_front) && result.glowne_hasla_front.length > 0) {
            const cleanedHighlights = sanitizeLabelHighlights(
                result.glowne_hasla_front.map(s => String(s || '').trim()).filter(Boolean)
            );
            if (cleanedHighlights.text) {
                pimFeatures['Wyróżniki (Etykieta Front)'] = cleanedHighlights.text;
            }
        }
        const isFrontNoRinse = result.bez_splukiwania === true ||
            /(?:senza\s+risciacquo|bez\s+spłukiwania|no\s+rinse)/i.test(JSON.stringify(result.glowne_hasla_front || []));
        if (isFrontNoRinse) {
            pimFeatures['Bez spłukiwania (Etykieta Front)'] = 'Tak';
            const existingHighlights = pimFeatures['Wyróżniki (Etykieta Front)'] || '';
            if (!/\bbez\s+spłukiwania\b/i.test(existingHighlights)) {
                pimFeatures['Wyróżniki (Etykieta Front)'] = existingHighlights
                    ? `Bez spłukiwania, ${existingHighlights}`
                    : 'Bez spłukiwania';
            }
        }
        if (Array.isArray(result.kluczowe_skladniki_front) && result.kluczowe_skladniki_front.length > 0) {
            const rawHero = result.kluczowe_skladniki_front
                .map(s => sanitizeVisionFrontText(String(s).trim()))
                .filter(Boolean);
            const filteredHero = filterHeroIngredients(rawHero);
            if (filteredHero.ingredients.length > 0) {
                pimFeatures['Składniki wiodące (Front)'] = filteredHero.ingredients.join(', ');
            }
            if (filteredHero.movedToHighlights.length > 0) {
                const currentHL = pimFeatures['Wyróżniki (Etykieta Front)'] ? [pimFeatures['Wyróżniki (Etykieta Front)']] : [];
                const mergedHL = sanitizeLabelHighlights([...currentHL, ...filteredHero.movedToHighlights]);
                if (mergedHL.text) {
                    pimFeatures['Wyróżniki (Etykieta Front)'] = mergedHL.text;
                }
            }
        }
        if (result.opakowanie_rodzaj && String(result.opakowanie_rodzaj).trim().length > 0) {
            pimFeatures['Opakowanie (Front)'] = String(result.opakowanie_rodzaj).trim();
        }
        if (result.liczba_sztuk && String(result.liczba_sztuk).trim().length > 0) {
            pimFeatures['Liczba sztuk (Front)'] = String(result.liczba_sztuk).trim();
        }
        if (result.kraj_produkcji_etykieta && String(result.kraj_produkcji_etykieta).trim().length > 0) {
            pimFeatures['Kraj pochodzenia (Front)'] = String(result.kraj_produkcji_etykieta).trim();
        }
        if (result.typ_skory_wlosow && String(result.typ_skory_wlosow).trim().length > 0) {
            const cleanSkinHair = sanitizeVisionFrontText(String(result.typ_skory_wlosow).trim());
            if (cleanSkinHair) pimFeatures['Typ skóry / włosów (Front)'] = cleanSkinHair;
        }
        if (Array.isArray(result.dzialanie_wlasciwosci) && result.dzialanie_wlasciwosci.length > 0) {
            const cleanEffects = sanitizeLabelHighlights(
                result.dzialanie_wlasciwosci.map(s => String(s || '').trim()).filter(Boolean)
            );
            if (cleanEffects.text) pimFeatures['Wskazania / Działanie (Front)'] = cleanEffects.text;
        }
        if (Array.isArray(result.deklaracje_free_from) && result.deklaracje_free_from.length > 0) {
            const freeList = result.deklaracje_free_from.map(s => sanitizeVisionFrontText(String(s || '').trim())).filter(Boolean);
            if (freeList.length > 0) {
                pimFeatures['Deklaracje Free-From (Front)'] = freeList.join(', ');
                if (freeList.some(item => /\b(vegan|wegań)\b/i.test(item))) {
                    pimFeatures['Wegański (Front)'] = 'Tak';
                }
            }
        }
        if (result.numeric_ph && /^\d+(?:[.,]\d+)?$/.test(String(result.numeric_ph).trim())) {
            pimFeatures['pH (Front)'] = String(result.numeric_ph).trim().replace(',', '.');
        }
        if (result.pao_trwalosc && String(result.pao_trwalosc).trim().length > 0) {
            pimFeatures['PAO (Front)'] = String(result.pao_trwalosc).trim();
        }
        if (result.ufi_code && String(result.ufi_code).trim().length > 0) {
            pimFeatures['UFI (Front)'] = String(result.ufi_code).trim().toUpperCase();
        }
        if (result.manufacturer_name && String(result.manufacturer_name).trim().length >= 2) {
            pimFeatures['Producent (Front)'] = String(result.manufacturer_name).trim();
        }
        if (result.manufacturer_address_contact && String(result.manufacturer_address_contact).trim().length >= 4) {
            pimFeatures['Adres producenta / Kontakt (Front)'] = String(result.manufacturer_address_contact).trim();
        }
        if (result.ean_kod_kreskowy && /^\d{8,14}$/.test(String(result.ean_kod_kreskowy).replace(/\s+/g, ''))) {
            pimFeatures['Kod EAN (Front)'] = String(result.ean_kod_kreskowy).replace(/\s+/g, '');
        }
        if (result.inci && String(result.inci).trim().length >= 4) {
            const normalizedFrontInci = resolveNormalizedBackPackInci({ inci: result.inci });
            if (normalizedFrontInci.validInci) {
                pimFeatures['Skład/INCI (Front)'] = normalizedFrontInci.validInci;
            }
        }
        if (result.warnings && String(result.warnings).trim().length >= 5) {
            const cleanFrontWarn = sanitizeVisionFrontText(String(result.warnings).trim());
            if (cleanFrontWarn) pimFeatures['Ostrzeżenia (Front)'] = cleanFrontWarn;
        }
        if (result.usage_instructions && String(result.usage_instructions).trim().length >= 5) {
            const cleanFrontUsage = sanitizeVisionFrontText(String(result.usage_instructions).trim());
            if (cleanFrontUsage) pimFeatures['Sposób użycia (Front)'] = cleanFrontUsage;
        }

        onLog(`[VISION EXTRACTOR] Pomyślnie odczytano ${Object.keys(pimFeatures).length} cech z etykiety frontowej: ${Object.keys(pimFeatures).join(', ')}.`);

        return {
            raw: result,
            pimFeatures,
            usage,
            imageUrl: successfulUrl,
            sourceResolution: preparedFront.width && preparedFront.height
                ? { width: preparedFront.width, height: preparedFront.height }
                : null,
            capturedImage: {
                mimeType,
                base64: base64Data,
                url: successfulUrl
            },
            skipped: false
        };
    } catch (err) {
        const errMsg = `[VISION EXTRACTOR BŁĄD] Model Vision nie zdołał przeanalizować etykiety: ${err.message}`;
        console.warn(errMsg);
        onLog(`[VISION EXTRACTOR OSTRZEŻENIE] ${errMsg}. Potok kontynuuje na danych tekstowych PIM.`);
        return {
            raw: null,
            pimFeatures: {},
            skipped: true,
            error: err.message
        };
    }
}

const MAX_BACK_LABEL_SIDES = 5;
const BACK_SIDE_FULL_TITLES = [
    'TYŁ OPAKOWANIA',
    'BOK 1 / DODATKOWA ŚCIANKA',
    'BOK 2 / DODATKOWA ŚCIANKA',
    'GÓRA / WIECZKO OPAKOWANIA',
    'DÓŁ / SPÓD OPAKOWANIA'
];
const BACK_SIDE_SHORT_LABELS = ['Tył', 'Bok 1', 'Bok 2', 'Góra', 'Dół'];

const BACK_PACK_INCI_PROMPT = `Jesteś eksperckim analitykiem etykiet produktów konsumenckich i chemii gospodarczej (kosmetyki, detergenty, środki czyszczące, artykuły gospodarstwa domowego).
Twoim zadaniem jest zbadanie przesłanego zdjęcia lub zestawu 1–5 zdjęć pozostałych ścianek opakowania (np. kartonu lub słoika/butelki opisanego nawet na wszystkich 6 stronach: przód + tył + bok 1 + bok 2 + góra/wieczko + dół/spód) i precyzyjne odczytanie 3 kluczowych sekcji informacyjnych oraz pełnych danych technicznych ze wszystkich dostarczonych ścianek łącznie:
1. SKŁAD (INCI / Składniki / Ingredients / Composizione chimica / Inhaltsstoffe / skład detergentu wg Rozp. WE 648/2004 / substancje czynne CLP).
2. OSTRZEŻENIA BEZPIECZEŃSTWA (Hasło ostrzegawcze UWAGA / NIEBEZPIECZEŃSTWO / ATTENZIONE / PERICOLO, zwroty H, zwroty P, zwroty EUH, wymagane środki ochrony indywidualnej np. rękawice ochronne, ochrona oczu, ostrzeżenia o nierozpylaniu lub niemieszaniu z innymi środkami).
3. SPOSÓB UŻYCIA (Instrukcja stosowania, dozowanie, czas działania, spłukiwanie, zalecenia aplikacyjne i wykluczenia powierzchni z etykiety).

ZASADY ANALIZY (DOKTRYNA ZAMKNIĘTEGO ŚWIATA – ZERO ZGADYWANIA):
1. JEŚLI NA ŻADNYM Z PRZESŁANYCH ZDJĘĆ NIE MA ŻADNEJ TYLNEJ, BOCZNEJ, GÓRNEJ ANI DOLNEJ ETYKIETY INFORMACYJNEJ (jest to wyłącznie czysty front bez instrukcji/składu/ostrzeżeń/parametrów lub tekst jest całkowicie nieczytelny):
   - Ustaw: "has_ingredients_label": false
   - Ustaw: "has_back_label": false
   - Ustaw: "inci": null, "raw_composition_text": null, "warnings": null, "usage_instructions": null
   - Jeśli otrzymasz kilka zdjęć różnych ścianek opakowania (np. tył, bok 1, bok 2, góra/wieczko oraz dół/spód opakowania), przeanalizuj WSZYSTKIE zdjęcia łącznie i połącz odnalezione na różnych ściankach informacje (np. skład z boku 1 lub dołu, tabelę dozowania z tyłu, ostrzeżenia CLP i dane producenta z boku 2, nadruk/instrukcję z wieczka lub kod EAN/PAO/pojemność ze spodu) w jeden spójny, pozbawiony duplikatów wynik JSON.
   - NADRUKI NA GÓRZE (WIECZKO) I DOLE (SPÓD) ORAZ TEKST DO GÓRY NOGAMI (180°): Uważnie sprawdzaj zdjęcia oznaczone jako GÓRA / WIECZKO oraz DÓŁ / SPÓD — producenci często umieszczają tam kod kreskowy EAN, symbol PAO, pojemność/wagę netto, kod UFI, kody recyklingu (np. PAP 21, PP 5, GL 70), numer referencyjny producenta (Ref. ...), kraj pochodzenia, dane producenta, a nawet pełną listę INCI lub instrukcję otwierania/użycia. Odczytuj również napisy obrócone o 90° lub 180° (do góry nogami)!
   - ETYKIETA CYLINDRYCZNA / ZDJĘCIE PANORAMICZNE: Jeśli w pakiecie załączono obraz oznaczony jako "ZDJĘCIE PANORAMICZNE" lub "ZBLIŻENIE PANORAMICZNE" (płaskie rozwinięcie okrągłej puszki lub butelki złożone z kilku ujęć), traktuj go jako główne, ciągłe źródło pełnych wierszy tekstu (zwłaszcza długich akapitów INGREDIENTS / Composizione chimica, AVVERTENZE / CLP, sposobu użycia i danych producenta), a oryginalne kadry wykorzystuj do weryfikacji liter na łączeniu. Odczytuj również napisy obrócone pionowo o 90° wzdłuż krawędzi etykiety (np. "Made in Italy", "TESTATO DERMATOLOGICAMENTE", kody recyklingu ALU 41 / PP 5).

2. EKSTRAKCJA SKŁADU ("inci" oraz "raw_composition_text"):
   - Jeśli na zdjęciu widoczny jest skład (kosmetyczne INCI, skład detergentu wg WE 648/2004 lub lista substancji niebezpiecznych CLP):
     * Ustaw "has_ingredients_label": true oraz "has_back_label": true.
     * W "raw_composition_text" przepisz dosłowny tekst składu z etykiety (1:1).
     * W "inci" zwróć znormalizowaną listę WSZYSTKICH składników i przedziałów stężeń w OFICJALNEJ NOMENKLATURZE ANGIELSKIEJ INCI / WE 648/2004 (np. dla kosmetyków: "AQUA, SODIUM LAURETH SULFATE, COCAMIDOPROPYL BETAINE, PARFUM, CITRIC ACID"; dla detergentów: "5-15% Anionic surfactants, <5% Non-ionic surfactants, Parfum, Preservatives (Benzisothiazolinone, Methylchloroisothiazolinone, Methylisothiazolinone)" albo "<5% Phosphonates, Chlorine-based bleaching agents, Anionic surfactants, Amphoteric surfactants, Parfum. Contains: Sodium Hydroxide, Alcohols, C12-14, ethoxylated, sulfates, sodium salts"). Nazwy chemiczne z języka włoskiego, niemieckiego, francuskiego czy polskiego (np. "Idrossido di sodio", "Ipoclorito di sodio", "Tensioattivi anionici", "Policarbossilati", "Wodorotlenek sodu", "Woda") BEZWZGLĘDNIE tłumacz na standardową nomenklaturę angielską INCI / IUPAC zgodnie z prawem UE! ZAKAZ wstawiania polskich tłumaczeń składników w polu "inci"!
     * JEDNOSKŁADNIKOWY / 1-LINIJKOWY SKŁAD WE 648/2004 TO PEŁNY SKŁAD: wiele preparatów specjalnych (np. odkamieniacze do pralki, sole, wybielacze tlenowe) ma na jednej z bocznych ścianek krótki blok typu "COMPOSIZIONE CHIMICA (REG. CE 648/2004): tra 5% e 15%: Policarbossilati" lub "<5% Fosfonati". Zawsze przeszukaj WSZYSTKIE dostarczone ścianki (w tym ciemne/granatowe boki kartonu oraz strefę między sekcją DOSAGGIO a ikonami recyklingu/Cleanright), przepisz dokładnie ten tekst do "raw_composition_text", w "inci" wpisz znormalizowaną formę angielską (np. "5-15% Polycarboxylates", "<5% Phosphonates") i ustaw "has_ingredients_label": true!
     * ZASADA 1:1 (ABC -> ABC): Przepisz każdy składnik i konserwant obecny na etykiecie bez dodawania ani pomijania jakiegokolwiek związku.
   - Jeśli skład nie jest widoczny lub nieczytelny: ustaw "has_ingredients_label": false oraz "inci": null.

3. EKSTRAKCJA OSTRZEŻEŃ BEZPIECZEŃSTWA ("warnings") I PIKTOGRAMÓW ("clp_pictograms"):
   - W "clp_pictograms" zwróć tablicę oficjalnych kodów widocznych na etykiecie piktogramów zagrożenia CLP w czerwonej rombowej ramce:
     * wykrzyknik = "GHS07"
     * substancja żrąca = "GHS05"
     * płomień = "GHS02"
     * środowisko = "GHS09"
     * zagrożenie zdrowia = "GHS08"
     * czaszka = "GHS06"
     * utleniacz = "GHS03", butla gazu = "GHS04", wybuchowy = "GHS01"
     * Jeśli brak piktogramów CLP na etykiecie, zwróć [].
   - Jeśli na etykiecie widoczne są ostrzeżenia bezpieczeństwa, piktogramy z opisem CLP lub środki ostrożności:
     * Ustaw "has_back_label": true.
     * Przetłumacz je wiernie w 100% na język polski (1:1 dokładnie to, co deklaruje producent na etykiecie) z zachowaniem oficjalnych, kompletnych kodów H/P/EUH (np. P101, P102, P103, P301+P330+P331, P303+P361+P353, P305+P351+P338, EUH206, EUH208 — zachowaj oba zdania w jednym zwrocie bez rozdzielania!).
     * Każdy odrębny punkt bezpieczeństwa oraz dodatkowe zdania z kontretykiety (np. "Nie wdychać rozpylonej cieczy.", "Nie mieszać z wybielaczami ani z innymi produktami czyszczącymi.", "Dokładnie umyć ręce po użyciu.") oddzielaj znakiem nowej linii (\n) lub pełną kropką i wielką literą.
     * KATEGORYCZNY ZAKAZ wrzucania do pola "warnings" sekcji składników chemicznych ("Contains / Zawiera: wodorotlenek sodu, alkohole C12-14..." / "Composizione chimica") ani numerów alarmowych Centro Antiveleni — skład należy wyłącznie do pola "inci"! (UWAGA: zwrot uczuleniowy EUH208 typu "Zawiera mieszaninę ... Może powodować wystąpienie reakcji alergicznej" JEST ostrzeżeniem i należy do "warnings" w dokładnym zakresie podanym przez producenta — nie dopisuj substancji spoza EUH208!).
     * KATEGORYCZNY ZAKAZ ZGADYWANIA I DOPISYWANIA ŚRODKÓW OCHRONY LUB ZAGROŻEŃ SPOZA ETYKIETY (np. zakaz dopisywania P280/rękawic ochronnych, maski, okularów czy H319, jeśli etykieta ich wyraźnie nie wymienia!).
   - Jeśli brak widocznych ostrzeżeń na zdjęciu, ustaw "warnings": null.

4. EKSTRAKCJA SPOSOBU UŻYCIA I OCENA CZYTELNOŚCI ("usage_instructions", "cap_capacity_ml", "cap_capacity_legible", "dosage_table_legibility", "unreadable_fields"):
   - Jeśli otrzymasz dodatkowe zdjęcie zbliżenia ("ZBLIŻENIE 1" / "ZBLIŻENIE 2"), wykorzystaj je równolegle z pełnym zdjęciem do precyzyjnego odczytu drobnego druku w tabeli dozowania i przy ikonie nakrętki.
   - DOKTRYNA ZERO ZGADYWANIA (KRYTYCZNE):
     * Odczytaj każdą liczbę i każdą komórkę tabeli WYŁĄCZNIE wtedy, gdy jej cyfry są faktycznie rozróżnialne na zdjęciu!
     * Oceń czytelność tabeli dozowania w polu "dosage_table_legibility":
       - "HIGH": wszystkie nagłówki i liczby w ml są wyraźne i jednoznaczne;
       - "MEDIUM": większość liczb jest czytelna, pojedyncze cyfry wymagają uważnego odczytu ze zbliżenia;
       - "LOW_UNREADABLE": rozdzielczość lub kompresja powoduje rozmycie bądź zlewanie się cyfr w komórkach;
       - "NOT_PRESENT": na etykiecie w ogóle nie ma tabeli dozowania w ml.
     * Pojemność nakrętki ("cap_capacity_ml", "cap_capacity_legible"): odczytaj wartość przy ikonie nakrętki WYŁĄCZNIE wtedy, gdy cyfry są wyraźnie czytelne. Jeśli rysunek lub liczba przy nakrętce są nieostre albo nieczytelne, ustaw "cap_capacity_legible": false, "cap_capacity_ml": null, dopisz "cap_capacity_ml" do "unreadable_fields" i NIE WPISUJ żadnej objętości nakrętki do "usage_instructions"!
     * Jeśli "dosage_table_legibility" ma wartość "LOW_UNREADABLE", dopisz "dosage_table" do "unreadable_fields" i NIE KONFABULUJ liczb w komórkach tabeli z pamięci — przepisz wyłącznie czytelne zalecenia słowne lub oznacz wątpliwe wartości jako "[nieczytelne na zdjęciu]".
   - Jeśli tabela dozowania jest czytelna ("HIGH" lub "MEDIUM"):
     * Przepisz i przetłumacz DOKŁADNIE każdą komórkę tabeli dozowania — wiersz po wierszu i kolumna po kolumnie!
     * Rozróżnij wszystkie poziomy zabrudzeń ("sporco normale / średnie zabrudzenia" i "molto sporco / mocne zabrudzenia"), twardość wody ("dolce/miękka", "media/średnia", "dura/twarda"), wszystkie wsady pralki (np. "4-5 kg", "6-8 kg", dopiski typu "MAXI 9-10 kg") oraz pranie/płukanie ręczne ("a mano" w litrach wody).
   - Dla płynów i koncentratów do płukania tkanin ("Ammorbidente") tłumacz nagłówki ikonek pralki i miski ("In lavatrice" / "A mano") wyłącznie jako "Płukanie w pralce" oraz "Płukanie ręczne" — KATEGORYCZNY ZAKAZ pisania "Pranie w pralce" lub "prać w pralce"!
   - Zachowaj wszystkie temperatury (np. "nawet na zimno"), czasy działania, spłukiwanie lub BRAK spłukiwania (np. gdy kafelki pokazują "SPRUZZA -> PASSA -> FATTO!" albo front deklaruje "SENZA RISCIACQUO / Bez spłukiwania") oraz uwagi typu "postępować zgodnie z instrukcją obsługi urządzenia". KATEGORYCZNY ZAKAZ halucynowania etapu "i spłukać" z pamięci o innym produkcie tej samej marki!
   - Zastosuj zgodność z BPR: słowa typu "igienizzante/antibatterico" tłumacz jako "higienicznie czyszczący".
   - Jeśli brak widocznej instrukcji użycia na zdjęciu, ustaw "usage_instructions": null.

5. EKSTRAKCJA NAZWY Z KONTRETYKIETY, POSTACI, POWIERZCHNI DOCELOWYCH, CERTYFIKATÓW / TESTÓW, PRODUCENTA I KRAJU ("oficjalna_nazwa_kontretykieta", "postac_kontretykieta", "target_surfaces", "certifications_and_claims", "manufacturer_name", "country_of_origin", "packaging_type", "pieces_count", "numeric_ph"):
   - W "oficjalna_nazwa_kontretykieta" podaj dokładną nazwę produktu występującą w nagłówku opisu na kontretykiecie (np. "Viakal Bagno Express", "Soft Detersivo Total Black"). W przeciwnym razie null.
   - W "postac_kontretykieta" podaj postać fizyczną wynikającą z tekstu etykiety ("płyn" dla "Detersivo liquido"/"Ammorbidente" bez słowa "Gel", "żel" tylko gdy etykieta wyraźnie pisze "Gel"/"Żel").
   - W "target_surfaces" wypisz po polsku wszystkie powierzchnie i zastosowania wymienione w opisie na tylnej etykiecie (dla płynu do płukania: "tkaniny, płukanie w pralce i płukanie ręczne" — nigdy "pranie w pralce"!).
   - W "certifications_and_claims" wypisz po polsku WYŁĄCZNIE obiektywne, weryfikowalne certyfikaty, testy laboratoryjne i fakty materiałowe z tylnej etykiety (np. "certyfikat Air Label Score A+ (minimalna emisja substancji do powietrza), testowany dermatologicznie, testowany na obecność niklu, rtęci, ołowiu i chromu, odpowiedni do planów H.A.C.C.P., butelka zawiera 30% plastiku z recyklingu"). KATEGORYCZNY ZAKAZ przepisywania haseł reklamowych, rankingów rynkowych ("Najlepiej sprzedający się produkt we Włoszech", "*il più venduto in Italia", "Nr 1"), rekomendacji obcych marek ani obietnic skuteczności! Jeśli brak zweryfikowanych certyfikatów/faktów, ustaw null.
   - W "manufacturer_name" podaj pełną nazwę producenta z kontretykiety (np. "Italchimica S.r.l.").
   - W "country_of_origin" podaj kraj produkcji po polsku wyłącznie jeśli wyraźnie widoczny na etykiecie (np. "Made in Italy" -> "Włochy"). W przeciwnym razie null.
   - W "packaging_type" podaj rodzaj opakowania jeśli wyraźnie widoczny na etykiecie (np. "plastikowa butelka z atomizerem", "worek uzupełniający", "kartonik"). W przeciwnym razie null.
   - W "pieces_count" podaj liczbę fizycznych sztuk/tabletek/kapsułek WYŁĄCZNIE gdy jest to produkt sztukowy (np. "40 kapsułek", "25 tabletek"). Dla płynów i żeli w butelce NIE wpisuj liczby prań do pieces_count — zwróć null!
   - W "numeric_ph" podaj wyłącznie wydrukowaną na etykiecie liczbę pH (np. "5.5", "3.0"), NIE zgaduj! W przeciwnym razie null.

6. PEŁNY PASZPORT OPAKOWANIA ZE ZDJĘĆ TYLNYCH I BOCZNYCH ("marka_kontretykieta", "linia_produktowa_kontretykieta", "wariant_kontretykieta", "pojemnosc_waga", "waga_netto", "wydajnosc_liczba_uzyc", "wielkosc_format", "dozownik", "bez_splukiwania", "twardosc_wlosia", "zapach_kontretykieta", "typ_skory_wlosow", "dzialanie_wlasciwosci", "kluczowe_skladniki", "deklaracje_free_from", "manufacturer_address_contact", "pao_trwalosc", "ufi_code", "ean_kod_kreskowy"):
   - Czytaj WSZYSTKIE fakty niezależnie od tego, czy zostały wydrukowane z przodu, z tyłu czy na boku opakowania! Jeśli cokolwiek z poniższych jest widoczne na tylnym/bocznym zdjęciu lub na rozwinięciu panoramicznym, ZAWSZE to wyodrębnij:
   - "pojemnosc_waga": dokładna pojemność nominalna lub waga z etykiety (np. "50 ml e", "400 ml", "1.5 l", "500 g", "1.7 oz") — NIGDY nie zgaduj, przepisz dokładnie z symbolu "e" / "ml" / "g" / "l". W przeciwnym razie null.
   - "waga_netto": jeśli oprócz objętości podano też masę netto w g lub kg (np. "48 g", "NET WT. 1.7 oz 48 g"), podaj wartość metryczną z jednostką (np. "48 g"); inaczej null.
   - "marka_kontretykieta": dokładna nazwa marki widoczna na kontretykiecie lub przy danych producenta (np. "Proraso", "Chanteclair", "Viakal"); inaczej null.
   - "linia_produktowa_kontretykieta": nazwa linii produktowej / submarki widoczna na tylnej/bocznej etykiecie (z zachowaniem zakazu wpisywania samych nazw kategorii typu "Detersivo"); inaczej null.
   - "wariant_kontretykieta": nazwa wariantu produktu z kontretykiety (np. "Rinfrescante", "Sensibile", "Classico"); inaczej null.
   - "zapach_kontretykieta": wyłącznie rzeczywista nuta zapachowa zadeklarowana na etykiecie po polsku (np. "Eukaliptus i mentol", "Lawenda", "Białe piżmo"). Jeśli brak wyraźnej nuty zapachowej lub występują tylko składniki myjące, zwróć null!
   - "wydajnosc_liczba_uzyc": podana na etykiecie liczba prań/zastosowań/porcji (np. "40 prań", "60 doz"); inaczej null.
   - "wielkosc_format": wyraźnie nadrukowane oznaczenie formatu ("Travel Size", "Miniaturka", "Format podróżny", "Produkt pełnowymiarowy", "Family"); inaczej null.
   - "dozownik": widoczny/opisany na zdjęciu mechanizm dozowania po polsku (np. "atomizer / spray", "pompka", "korek / nakrętka", "nakrętka z miarką", "brak"); inaczej null.
   - "bez_splukiwania": true wyłącznie przy wyraźnym "Senza risciacquo / Bez spłukiwania / No rinse", inaczej false lub null.
   - "twardosc_wlosia": dla szczoteczek i pędzli ("Soft", "Medium", "Hard", "Ultra Soft"); inaczej null.
   - "typ_skory_wlosow": docelowy typ skóry, włosów lub tkanin z kontretykiety po polsku (np. "do skóry wrażliwej", "wszystkie typy skóry", "włosy suche i zniszczone", "tkaniny białe i kolorowe"); inaczej null.
   - "dzialanie_wlasciwosci": tablica właściwości i działania z kontretykiety po polsku (np. ["chłodzące", "tonizujące", "nawilżające", "kojące"]); inaczej [].
   - "kluczowe_skladniki": tablica rzeczywistych składników aktywnych wyróżnionych opisowo na etykiecie (np. ["Olej eukaliptusowy", "Mentol", "Aloes", "Masło shea"]); inaczej [].
   - "deklaracje_free_from": tablica wyraźnych deklaracji producenta z etykiety (np. ["Vegan", "bez parabenów", "bez silikonów", "bez olejów mineralnych", "bez barwników", "bez SLES", "testowany dermatologicznie"]); jeśli brak na etykiecie, [].
   - "manufacturer_address_contact": pełny adres pocztowy, e-mail lub strona kontaktowa producenta/podmiotu odpowiedzialnego GPSR (np. "Ludovico Martelli S.p.A., Via Faentina 169/12, 50014 Fiesole (FI), Italy"); inaczej null.
   - "pao_trwalosc": wartość PAO przy ikonie otwartego słoiczka (np. "12M", "6M", "24M"); inaczej null.
   - "ufi_code": kod UFI mieszaniny niebezpiecznej jeśli nadrukowany (np. "UFI: XXXX-XXXX-XXXX-XXXX"); inaczej null.
   - "ean_kod_kreskowy": 8-14 cyfrowy kod kreskowy EAN/GTIN jeśli czytelny na etykiecie (same cyfry bez spacji); inaczej null.
   - "piramida_zapachowa": jeśli na opakowaniu widnieje piramida zapachowa / nuty głowy, serca i bazy (np. "Nuty głowy: Grejpfrut, Mandarynka; Nuty serca: Wiśnia, Konwalia, Piwonia; Nuty bazy: Ambra, Wanilia"), przetłumacz i zapisz je w całości po polsku; inaczej null.
   - "material_opakowania_recykling": jeśli widoczne są kody materiałowe / segregacji odpadów (np. "Kartonik: PAP 21 (Papier), Korek: PP 5 (Plastik), Flakon: GL 70 (Szkło)"), wypisz je czytelnie po polsku; inaczej null.
   - "kod_producenta_ref": numer referencyjny / kod artykułu producenta z etykiety (np. "Ref. 0019", "0030019"); inaczej null.`;

const backPackInciSchema = {
    type: "object",
    properties: {
        has_ingredients_label: { type: "boolean" },
        has_back_label: { type: "boolean" },
        inci: { type: ["string", "null"] },
        raw_composition_text: { type: ["string", "null"] },
        warnings: { type: ["string", "null"] },
        clp_pictograms: {
            type: "array",
            items: { type: "string" }
        },
        usage_instructions: { type: ["string", "null"] },
        cap_capacity_ml: { type: ["string", "null"] },
        cap_capacity_legible: { type: ["boolean", "null"] },
        dosage_table_legibility: { type: ["string", "null"] },
        unreadable_fields: {
            type: "array",
            items: { type: "string" }
        },
        oficjalna_nazwa_kontretykieta: { type: ["string", "null"] },
        marka_kontretykieta: { type: ["string", "null"] },
        linia_produktowa_kontretykieta: { type: ["string", "null"] },
        wariant_kontretykieta: { type: ["string", "null"] },
        pojemnosc_waga: { type: ["string", "null"] },
        waga_netto: { type: ["string", "null"] },
        wydajnosc_liczba_uzyc: { type: ["string", "null"] },
        wielkosc_format: { type: ["string", "null"] },
        dozownik: { type: ["string", "null"] },
        bez_splukiwania: { type: ["boolean", "null"] },
        twardosc_wlosia: { type: ["string", "null"] },
        zapach_kontretykieta: { type: ["string", "null"] },
        postac_kontretykieta: { type: ["string", "null"] },
        target_surfaces: { type: ["string", "null"] },
        typ_skory_wlosow: { type: ["string", "null"] },
        dzialanie_wlasciwosci: {
            type: "array",
            items: { type: "string" }
        },
        kluczowe_skladniki: {
            type: "array",
            items: { type: "string" }
        },
        deklaracje_free_from: {
            type: "array",
            items: { type: "string" }
        },
        certifications_and_claims: { type: ["string", "null"] },
        manufacturer_name: { type: ["string", "null"] },
        manufacturer_address_contact: { type: ["string", "null"] },
        country_of_origin: { type: ["string", "null"] },
        packaging_type: { type: ["string", "null"] },
        pieces_count: { type: ["string", "null"] },
        numeric_ph: { type: ["string", "null"] },
        pao_trwalosc: { type: ["string", "null"] },
        ufi_code: { type: ["string", "null"] },
        ean_kod_kreskowy: { type: ["string", "null"] },
        piramida_zapachowa: { type: ["string", "null"] },
        material_opakowania_recykling: { type: ["string", "null"] },
        kod_producenta_ref: { type: ["string", "null"] }
    },
    required: ["has_ingredients_label", "inci"]
};

const MAX_MULTIMODAL_BASE64_CHARS = 18 * 1024 * 1024;

/**
 * Buduje paczkę obrazów w granicach limitu rozmiaru żądania Gemini:
 * gwarantuje obecność wszystkich pełnych zdjęć głównych, a zbliżenia ROI dokłada w ramach budżetu base64.
 */
function capMultimodalImagePayload(primaryImages = [], secondaryImages = [], maxTotalBase64Chars = MAX_MULTIMODAL_BASE64_CHARS) {
    const selected = [];
    let totalBase64Chars = 0;

    for (const img of primaryImages) {
        if (!img || typeof img.base64 !== 'string' || !img.base64.trim()) continue;
        selected.push(img);
        totalBase64Chars += img.base64.length;
    }

    for (const crop of secondaryImages) {
        if (!crop || typeof crop.base64 !== 'string' || !crop.base64.trim()) continue;
        if (totalBase64Chars + crop.base64.length > maxTotalBase64Chars) continue;
        selected.push(crop);
        totalBase64Chars += crop.base64.length;
    }

    return selected;
}

function resolveNormalizedBackPackInci(result) {
    if (!result || typeof result !== 'object') {
        return { validInci: null, rejectedSnippet: null };
    }
    const candidates = [result.inci, result.raw_composition_text]
        .filter(v => typeof v === 'string' && v.trim().length > 0)
        .map(v => v.trim());

    let firstRejected = null;
    for (const rawCandidate of candidates) {
        const cleaned = normalizeInciToLegalEnglish(rawCandidate);
        if (cleaned && baselinkerExtract.isValidInciValue(cleaned)) {
            return { validInci: cleaned, rejectedSnippet: null };
        }
        if (!firstRejected) {
            firstRejected = cleaned || rawCandidate;
        }
    }

    return { validInci: null, rejectedSnippet: firstRejected };
}

function evaluateBackPackEscalationReasons(result, { frontCapVal = '', frontYieldVal = '', isLowResolution = false, width = null, height = null, productName = '' } = {}) {
    const reasons = [];
    if (!result) return reasons;
    const rawLegibility = String(result.dosage_table_legibility || '').toUpperCase().trim();
    const rawUsageProbe = typeof result.usage_instructions === 'string' ? result.usage_instructions.trim() : '';
    const hasDosingSignal = /(?:pral|wsad|dozow|woda\s+(?:miękk|średn|tward)|\d+\s*ml)/i.test(rawUsageProbe);
    const capIllegible = result.cap_capacity_legible === false && hasDosingSignal;
    const flashMath = (frontCapVal && frontYieldVal && rawUsageProbe)
        ? validateDosageYieldMath({ capacityText: frontCapVal, yieldText: frontYieldVal, usageText: rawUsageProbe })
        : { valid: true };

    if (rawLegibility === 'LOW_UNREADABLE') reasons.push('DOSAGE_TABLE_LOW_UNREADABLE');
    if (capIllegible) reasons.push('CAP_CAPACITY_ILLEGIBLE');
    if (!flashMath.valid) reasons.push(`DOSAGE_MATH_MISMATCH: ${flashMath.reason}`);
    if (isLowResolution && rawLegibility === 'MEDIUM' && hasDosingSignal) {
        reasons.push(`LOW_SOURCE_RESOLUTION (${width}x${height})`);
    }

    const { validInci } = resolveNormalizedBackPackInci(result);
    const hasBackContent = Boolean(
        (typeof result.warnings === 'string' && result.warnings.trim().length >= 5) ||
        rawUsageProbe.length >= 5
    );
    const hasClpSignal = (Array.isArray(result.clp_pictograms) && result.clp_pictograms.length > 0) ||
        /\b(?:UWAGA|NIEBEZPIECZEŃSTWO|ATTENZIONE|PERICOLO|H3\d\d|H4\d\d|P10[123]|P30\d|drażniąco\s+na\s+oczy|uszkodzenie\s+oczu|żrąc|reakcj[ęa]\s+alergiczn)\b/i.test(String(result.warnings || ''));
    const nonChemicalContext = /\b(?:szczoteczk|gąbk|zmywak|ściereczk|pęset|rękawic[ek]\s+gumow|worki\s+na\s+śmieci|folia\s+aluminiow|papier\s+do\s+pieczenia)\b/i.test(
        `${productName || ''} ${result.oficjalna_nazwa_kontretykieta || ''} ${result.postac_kontretykieta || ''}`
    );

    if (!validInci && hasBackContent && hasClpSignal && !nonChemicalContext) {
        reasons.push('MISSING_INCI_ON_CHEMICAL_BACK_LABEL');
    }

    return reasons;
}

function buildProEscalationPrompt(backPromptText, escalationReasons = [], isMultiSide = false) {
    const scopeHint = isMultiSide ? 'wszystkich ścianek i zbliżenia etykiety' : 'zbliżenia etykiety';
    let prompt = `${backPromptText}\n\nUWAGA AUDYTORA JAKOŚCI: Pierwszy odczyt oznaczył niepewność (${escalationReasons.map(r => r.split(':')[0]).join(', ')}). Zweryfikuj uważnie załączone zdjęcia ${scopeHint}. Jeśli konkretne cyfry nakrętki lub komórek tabeli są na obrazie nieostre albo nieczytelne, KATEGORYCZNIE NIE ZGADUJ — ustaw cap_capacity_legible: false oraz/lub dosage_table_legibility: "LOW_UNREADABLE".`;
    if (escalationReasons.some(r => r.startsWith('MISSING_INCI_ON_CHEMICAL_BACK_LABEL'))) {
        prompt += `\nUWAGA SKŁAD (WE 648/2004 / INCI): Pierwszy odczyt wykrył ostrzeżenia CLP produktu chemicznego, lecz pominął blok składu. Sprawdź uważnie WSZYSTKIE ścianki i zbliżenia (w tym ciemne boki opakowania oraz strefę między instrukcją dozowania a piktogramami recyklingu) pod kątem nawet 1-linijkowego składu (np. "COMPOSIZIONE CHIMICA (REG. CE 648/2004): tra 5% e 15%: Policarbossilati") i zwróć go w "raw_composition_text" oraz znormalizowany po angielsku w "inci".`;
    }
    return prompt;
}

function mergeProEscalationResult(baseResult, proResult) {
    const mergedRawComp = proResult.raw_composition_text || baseResult.raw_composition_text || null;
    const mergedInci = proResult.inci || baseResult.inci || null;
    const pickNonEmptyScalar = (key) => {
        const pVal = proResult?.[key];
        if (typeof pVal === 'string' && pVal.trim().length > 0) return pVal;
        if (typeof pVal === 'boolean') return pVal;
        const bVal = baseResult?.[key];
        if (typeof bVal === 'string' && bVal.trim().length > 0) return bVal;
        if (typeof bVal === 'boolean') return bVal;
        return null;
    };
    const pickNonEmptyArray = (key) => (
        Array.isArray(proResult?.[key]) && proResult[key].length > 0
            ? proResult[key]
            : (Array.isArray(baseResult?.[key]) ? baseResult[key] : [])
    );
    return {
        ...baseResult,
        ...proResult,
        has_ingredients_label: Boolean(
            proResult.has_ingredients_label ||
            baseResult.has_ingredients_label ||
            mergedInci ||
            mergedRawComp
        ),
        inci: mergedInci,
        raw_composition_text: mergedRawComp,
        warnings: proResult.warnings || baseResult.warnings,
        clp_pictograms: pickNonEmptyArray('clp_pictograms'),
        usage_instructions: proResult.usage_instructions !== undefined ? proResult.usage_instructions : baseResult.usage_instructions,
        cap_capacity_ml: proResult.cap_capacity_ml !== undefined ? proResult.cap_capacity_ml : baseResult.cap_capacity_ml,
        cap_capacity_legible: proResult.cap_capacity_legible !== undefined ? proResult.cap_capacity_legible : baseResult.cap_capacity_legible,
        dosage_table_legibility: proResult.dosage_table_legibility || baseResult.dosage_table_legibility,
        unreadable_fields: Array.isArray(proResult.unreadable_fields) ? proResult.unreadable_fields : baseResult.unreadable_fields,
        oficjalna_nazwa_kontretykieta: pickNonEmptyScalar('oficjalna_nazwa_kontretykieta'),
        marka_kontretykieta: pickNonEmptyScalar('marka_kontretykieta'),
        linia_produktowa_kontretykieta: pickNonEmptyScalar('linia_produktowa_kontretykieta'),
        wariant_kontretykieta: pickNonEmptyScalar('wariant_kontretykieta'),
        pojemnosc_waga: pickNonEmptyScalar('pojemnosc_waga'),
        waga_netto: pickNonEmptyScalar('waga_netto'),
        wydajnosc_liczba_uzyc: pickNonEmptyScalar('wydajnosc_liczba_uzyc'),
        wielkosc_format: pickNonEmptyScalar('wielkosc_format'),
        dozownik: pickNonEmptyScalar('dozownik'),
        bez_splukiwania: pickNonEmptyScalar('bez_splukiwania'),
        twardosc_wlosia: pickNonEmptyScalar('twardosc_wlosia'),
        zapach_kontretykieta: pickNonEmptyScalar('zapach_kontretykieta'),
        postac_kontretykieta: pickNonEmptyScalar('postac_kontretykieta'),
        target_surfaces: pickNonEmptyScalar('target_surfaces'),
        typ_skory_wlosow: pickNonEmptyScalar('typ_skory_wlosow'),
        dzialanie_wlasciwosci: pickNonEmptyArray('dzialanie_wlasciwosci'),
        kluczowe_skladniki: pickNonEmptyArray('kluczowe_skladniki'),
        deklaracje_free_from: pickNonEmptyArray('deklaracje_free_from'),
        certifications_and_claims: pickNonEmptyScalar('certifications_and_claims'),
        manufacturer_name: pickNonEmptyScalar('manufacturer_name'),
        manufacturer_address_contact: pickNonEmptyScalar('manufacturer_address_contact'),
        country_of_origin: pickNonEmptyScalar('country_of_origin'),
        packaging_type: pickNonEmptyScalar('packaging_type'),
        pieces_count: pickNonEmptyScalar('pieces_count'),
        numeric_ph: pickNonEmptyScalar('numeric_ph'),
        pao_trwalosc: pickNonEmptyScalar('pao_trwalosc'),
        ufi_code: pickNonEmptyScalar('ufi_code'),
        ean_kod_kreskowy: pickNonEmptyScalar('ean_kod_kreskowy'),
        piramida_zapachowa: pickNonEmptyScalar('piramida_zapachowa'),
        material_opakowania_recykling: pickNonEmptyScalar('material_opakowania_recykling'),
        kod_producenta_ref: pickNonEmptyScalar('kod_producenta_ref')
    };
}

function sumTokenUsage(baseUsage, extraUsage) {
    if (!extraUsage) return baseUsage;
    return {
        promptTokenCount: (baseUsage?.promptTokenCount || 0) + (extraUsage.promptTokenCount || 0),
        candidatesTokenCount: (baseUsage?.candidatesTokenCount || 0) + (extraUsage.candidatesTokenCount || 0),
        thoughtsTokenCount: (baseUsage?.thoughtsTokenCount || 0) + (extraUsage.thoughtsTokenCount || 0),
        totalTokenCount: (baseUsage?.totalTokenCount || 0) + (extraUsage.totalTokenCount || 0)
    };
}

function buildBackPackParsedOutput(result, {
    prepared,
    label = '',
    isSoftenerFromFront = false,
    frontCapVal = '',
    frontYieldVal = '',
    modelUsed = 'gemini-3.8-flash',
    escalatedToPro = false,
    escalationReasons = [],
    onLog = () => {}
} = {}) {
    let validInci = null;
    let validWarnings = null;
    let validUsage = null;
    let validPictograms = [];
    const pimFeatures = {};

    const { validInci: resolvedInci, rejectedSnippet } = resolveNormalizedBackPackInci(result);
    if (resolvedInci) {
        validInci = resolvedInci;
        pimFeatures['Skład/INCI'] = validInci;
    } else if (rejectedSnippet) {
        const itemCount = (rejectedSnippet.match(/[,;]/g) || []).length + 1;
        onLog(`[VISION BACK-PACK OCR INFO] Zdjęcie${label} zawierało tekst składu, ale nie spełnia on wymogów strukturalnych INCI (liczba: ${itemCount}, fragment: "${rejectedSnippet.substring(0, 120)}").`);
    }

    if (Array.isArray(result.clp_pictograms) && result.clp_pictograms.length > 0) {
        validPictograms = [...new Set(
            result.clp_pictograms
                .map(c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''))
                .filter(c => /^GHS0[1-9]$/.test(c))
        )];
        if (validPictograms.length > 0) {
            pimFeatures['Piktogramy CLP (Etykieta)'] = validPictograms.join(', ');
        }
    }

    if (result.warnings && typeof result.warnings === 'string' && result.warnings.trim().length >= 5) {
        validWarnings = result.warnings.trim()
            .replace(/\bDO OCZÓW\b/gi, 'DO OCZU')
            .replace(/\bKONTATKT?U\b/gi, 'KONTAKTU')
            .replace(/W\s+PRZYPADKU\s+(?:KONTAKTU|KONTATKU)\s+ZE\s+SKÓRĄ/gi, 'W PRZYPADKU STYCZNOŚCI ZE SKÓRĄ')
            .replace(/\s*(?:Zawiera|Contains|Contiene|Skład\s+chemiczny|Composizione\s+chimica)\s*[:–-]?\s*(?:wodorotlenek|alkohol|sodium|alcoli|fosfonian)[^.\n]*\.?/gi, '')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();
        pimFeatures['Ostrzeżenia'] = validWarnings;
        pimFeatures['Ostrzeżenia (Etykieta)'] = validWarnings;
    }

    if (result.usage_instructions && typeof result.usage_instructions === 'string' && result.usage_instructions.trim().length >= 5) {
        validUsage = sanitizeVisionFrontText(result.usage_instructions.trim());
        if (isSoftenerFromFront) {
            validUsage = normalizeFabricSoftenerTerminology(validUsage);
        }
        if (result.cap_capacity_legible === false) {
            validUsage = validUsage
                .replace(/\(\s*(?:1\s*)?(?:nakrętka|pojemność\s+nakrętki(?:\s+wynosi)?)\s*(?:=|wynosi|:)?\s*\d+(?:[.,]\d+)?\s*ml\s*\)/gi, '')
                .replace(/\s{2,}/g, ' ')
                .trim();
        }
        pimFeatures['Sposób użycia'] = validUsage;
        pimFeatures['Sposób użycia (Etykieta)'] = validUsage;
        const backYield = extractVerifiedLabelYield({
            visionBack: { 'Sposób użycia (Etykieta)': validUsage }
        });
        if (backYield.count !== null) {
            pimFeatures['Liczba prań (Etykieta)'] = String(backYield.count);
        }
    }

    if (result.cap_capacity_legible !== false && result.cap_capacity_ml && typeof result.cap_capacity_ml === 'string' && result.cap_capacity_ml.trim().length >= 1) {
        const capVal = String(result.cap_capacity_ml).trim();
        const capDigits = capVal.match(/\d+(?:[.,]\d+)?/);
        if (capDigits) {
            pimFeatures['Pojemność nakrętki (Etykieta)'] = `${capDigits[0].replace(',', '.')} ml`;
        }
    }

    if (result.oficjalna_nazwa_kontretykieta && typeof result.oficjalna_nazwa_kontretykieta === 'string' && result.oficjalna_nazwa_kontretykieta.trim().length >= 2) {
        const cleanBackName = sanitizeVisionOfficialName(result.oficjalna_nazwa_kontretykieta.trim());
        if (cleanBackName) pimFeatures['Nazwa produktu (Kontretykieta)'] = cleanBackName;
    }

    if (result.postac_kontretykieta && typeof result.postac_kontretykieta === 'string' && result.postac_kontretykieta.trim().length >= 2) {
        const cleanBackPostac = sanitizeVisionFrontText(result.postac_kontretykieta.trim());
        if (cleanBackPostac && !/^(?:płyn\s+żel|żel\s+płyn)$/i.test(cleanBackPostac)) {
            pimFeatures['Postać (Etykieta)'] = cleanBackPostac;
        }
    }

    if (result.target_surfaces && typeof result.target_surfaces === 'string' && result.target_surfaces.trim().length >= 5) {
        let cleanSurfaces = sanitizeVisionFrontText(result.target_surfaces.trim());
        if (isSoftenerFromFront) {
            cleanSurfaces = normalizeFabricSoftenerTerminology(cleanSurfaces);
        }
        if (cleanSurfaces) pimFeatures['Przeznaczenie (Etykieta)'] = cleanSurfaces;
    }

    if (result.certifications_and_claims && typeof result.certifications_and_claims === 'string' && result.certifications_and_claims.trim().length >= 5) {
        const filteredCerts = sanitizeLabelHighlights(result.certifications_and_claims.trim());
        if (filteredCerts.text) {
            pimFeatures['Wyróżniki / Certyfikaty (Etykieta)'] = filteredCerts.text;
        }
    }

    if (result.manufacturer_name && typeof result.manufacturer_name === 'string' && result.manufacturer_name.trim().length >= 3) {
        pimFeatures['Producent'] = result.manufacturer_name.trim();
    }
    if (result.country_of_origin && typeof result.country_of_origin === 'string' && result.country_of_origin.trim().length >= 3) {
        pimFeatures['Kraj pochodzenia (Etykieta)'] = result.country_of_origin.trim();
    }
    if (result.packaging_type && typeof result.packaging_type === 'string' && result.packaging_type.trim().length >= 3) {
        pimFeatures['Opakowanie (Etykieta)'] = result.packaging_type.trim();
    }
    if (result.pieces_count && typeof result.pieces_count === 'string' && result.pieces_count.trim().length > 0) {
        const cleanPieces = result.pieces_count.trim();
        if (!/\b(?:pra[nń]|pranie|płuka[nń]|płukanie|lavagg|wash|cykl)/i.test(cleanPieces)) {
            pimFeatures['Liczba sztuk (Etykieta)'] = cleanPieces;
        }
    }
    if (result.numeric_ph && typeof result.numeric_ph === 'string' && /^\d+(?:[.,]\d+)?$/.test(result.numeric_ph.trim())) {
        pimFeatures['pH (Etykieta)'] = result.numeric_ph.trim().replace(',', '.');
    }

    if (result.marka_kontretykieta && typeof result.marka_kontretykieta === 'string' && result.marka_kontretykieta.trim().length >= 2) {
        pimFeatures['Marka (Etykieta)'] = result.marka_kontretykieta.trim();
    }
    if (result.linia_produktowa_kontretykieta && typeof result.linia_produktowa_kontretykieta === 'string' && result.linia_produktowa_kontretykieta.trim().length >= 2) {
        const cleanBackLine = sanitizeVisionOfficialName(result.linia_produktowa_kontretykieta.trim());
        if (cleanBackLine && !isGenericCategoryWordNotLine(cleanBackLine)) {
            pimFeatures['Linia produktowa (Etykieta)'] = cleanBackLine;
        }
    }
    if (result.wariant_kontretykieta && typeof result.wariant_kontretykieta === 'string' && result.wariant_kontretykieta.trim().length >= 2) {
        const cleanBackVariant = sanitizeVisionOfficialName(result.wariant_kontretykieta.trim());
        if (cleanBackVariant) pimFeatures['Wariant (Etykieta)'] = cleanBackVariant;
    }
    if (result.pojemnosc_waga && typeof result.pojemnosc_waga === 'string' && result.pojemnosc_waga.trim().length >= 2) {
        const rawBackCap = result.pojemnosc_waga.trim().replace(/\s+e$/i, '').trim();
        if (rawBackCap) pimFeatures['Pojemność / Waga (Etykieta)'] = rawBackCap;
    }
    if (result.waga_netto && typeof result.waga_netto === 'string' && result.waga_netto.trim().length >= 2) {
        pimFeatures['Waga netto (Etykieta)'] = result.waga_netto.trim();
    }
    if (result.wydajnosc_liczba_uzyc && typeof result.wydajnosc_liczba_uzyc === 'string' && result.wydajnosc_liczba_uzyc.trim().length >= 2) {
        pimFeatures['Wydajność (Etykieta)'] = result.wydajnosc_liczba_uzyc.trim();
    }
    if (result.wielkosc_format && typeof result.wielkosc_format === 'string' && result.wielkosc_format.trim().length >= 2) {
        pimFeatures['Wielkość / Format (Etykieta)'] = result.wielkosc_format.trim();
    }
    if (result.dozownik && typeof result.dozownik === 'string' && result.dozownik.trim().length >= 2) {
        pimFeatures['Typ dozownika (Etykieta)'] = result.dozownik.trim();
    }
    if (result.bez_splukiwania === true) {
        pimFeatures['Sposób spłukiwania (Etykieta)'] = 'Bez spłukiwania';
    }
    if (result.twardosc_wlosia && typeof result.twardosc_wlosia === 'string' && result.twardosc_wlosia.trim().length >= 2) {
        pimFeatures['Twardość włosia (Etykieta)'] = result.twardosc_wlosia.trim();
    }
    if (result.zapach_kontretykieta && typeof result.zapach_kontretykieta === 'string' && result.zapach_kontretykieta.trim().length >= 2) {
        const rawBackScent = sanitizeVisionOfficialName(result.zapach_kontretykieta.trim());
        const scentRes = sanitizeScentValue(rawBackScent);
        if (scentRes.valid && scentRes.value) {
            pimFeatures['Zapach (Etykieta)'] = scentRes.value;
        }
    }
    if (result.typ_skory_wlosow && typeof result.typ_skory_wlosow === 'string' && result.typ_skory_wlosow.trim().length >= 3) {
        const cleanSkin = sanitizeVisionFrontText(result.typ_skory_wlosow.trim());
        if (cleanSkin) pimFeatures['Typ skóry / włosów (Etykieta)'] = cleanSkin;
    }
    if (Array.isArray(result.dzialanie_wlasciwosci) && result.dzialanie_wlasciwosci.length > 0) {
        const cleanEffects = sanitizeLabelHighlights(
            result.dzialanie_wlasciwosci.map(s => String(s || '').trim()).filter(Boolean)
        );
        if (cleanEffects.text) pimFeatures['Wskazania / Działanie (Etykieta)'] = cleanEffects.text;
    }
    if (Array.isArray(result.kluczowe_skladniki) && result.kluczowe_skladniki.length > 0) {
        const rawBackHero = result.kluczowe_skladniki
            .map(s => sanitizeVisionFrontText(String(s).trim()))
            .filter(Boolean);
        const filteredBackHero = filterHeroIngredients(rawBackHero);
        if (filteredBackHero.ingredients.length > 0) {
            pimFeatures['Kluczowe składniki (Etykieta)'] = filteredBackHero.ingredients.join(', ');
        }
    }
    if (Array.isArray(result.deklaracje_free_from) && result.deklaracje_free_from.length > 0) {
        const freeBackList = result.deklaracje_free_from.map(s => sanitizeVisionFrontText(String(s || '').trim())).filter(Boolean);
        if (freeBackList.length > 0) {
            pimFeatures['Deklaracje Free-From (Etykieta)'] = freeBackList.join(', ');
            if (freeBackList.some(item => /\b(vegan|wegań)\b/i.test(item))) {
                pimFeatures['Wegański (Etykieta)'] = 'Tak';
            }
        }
    }
    if (result.manufacturer_address_contact && typeof result.manufacturer_address_contact === 'string' && result.manufacturer_address_contact.trim().length >= 4) {
        pimFeatures['Adres producenta / Kontakt (Etykieta)'] = result.manufacturer_address_contact.trim();
    }
    if (result.pao_trwalosc && typeof result.pao_trwalosc === 'string' && result.pao_trwalosc.trim().length >= 2) {
        pimFeatures['PAO (Etykieta)'] = result.pao_trwalosc.trim();
    }
    if (result.ufi_code && typeof result.ufi_code === 'string' && result.ufi_code.trim().length >= 4) {
        pimFeatures['UFI (Etykieta)'] = result.ufi_code.trim().toUpperCase();
    }
    if (result.ean_kod_kreskowy && typeof result.ean_kod_kreskowy === 'string') {
        const cleanEan = result.ean_kod_kreskowy.replace(/[^0-9]/g, '');
        if (/^\d{8,14}$/.test(cleanEan)) {
            pimFeatures['Kod EAN (Etykieta)'] = cleanEan;
        }
    }
    if (result.piramida_zapachowa && typeof result.piramida_zapachowa === 'string' && result.piramida_zapachowa.trim().length >= 3) {
        pimFeatures['Nuty zapachowe (Etykieta)'] = sanitizeVisionFrontText(result.piramida_zapachowa.trim());
    }
    if (result.material_opakowania_recykling && typeof result.material_opakowania_recykling === 'string' && result.material_opakowania_recykling.trim().length >= 2) {
        pimFeatures['Materiał opakowania (Etykieta)'] = result.material_opakowania_recykling.trim();
    }
    if (result.kod_producenta_ref && typeof result.kod_producenta_ref === 'string' && result.kod_producenta_ref.trim().length >= 2) {
        pimFeatures['Kod producenta (Etykieta)'] = result.kod_producenta_ref.trim();
    }

    const finalLegibility = String(result.dosage_table_legibility || '').toUpperCase().trim() || null;
    const finalUnreadableFields = Array.isArray(result.unreadable_fields)
        ? result.unreadable_fields.map(x => String(x || '').trim()).filter(Boolean)
        : [];
    const finalMathCheck = (frontCapVal && frontYieldVal && validUsage)
        ? validateDosageYieldMath({ capacityText: frontCapVal, yieldText: frontYieldVal, usageText: validUsage })
        : { valid: true };

    let ocrQualityWarning = null;
    if (finalLegibility === 'LOW_UNREADABLE' || !finalMathCheck.valid || (result.cap_capacity_legible === false && /(?:pral|wsad|dozow)/i.test(validUsage || ''))) {
        const resInfo = prepared?.width && prepared?.height ? `${prepared.width}x${prepared.height} px` : 'nieznana rozdzielczość';
        const warnReasons = [];
        if (finalLegibility === 'LOW_UNREADABLE') {
            warnReasons.push(`tabela dozowania na zdjęciu tyłu (${resInfo}) jest nieostra/nieczytelna`);
        }
        if (result.cap_capacity_legible === false) {
            warnReasons.push('objętość nakrętki przy ikonie korka nie jest czytelna na zdjęciu');
        }
        if (!finalMathCheck.valid && finalMathCheck.reason) {
            warnReasons.push(finalMathCheck.reason);
        }
        ocrQualityWarning = `Wymagana weryfikacja lub ostrzejsze zdjęcie tyłu (>=1600 px): ${warnReasons.join('; ')}.`;
        pimFeatures['Ostrzeżenie OCR (Etykieta)'] = ocrQualityWarning;

        if (finalLegibility === 'LOW_UNREADABLE' && !finalMathCheck.valid) {
            validUsage = null;
            delete pimFeatures['Sposób użycia'];
            delete pimFeatures['Sposób użycia (Etykieta)'];
        }
    }

    const ocrDiagnostics = {
        modelUsed,
        escalatedToPro,
        escalationReasons,
        dosageTableLegibility: finalLegibility,
        capCapacityLegible: result.cap_capacity_legible !== undefined ? result.cap_capacity_legible : null,
        unreadableFields: finalUnreadableFields,
        sourceWidth: prepared?.width ?? null,
        sourceHeight: prepared?.height ?? null,
        isLowResolution: Boolean(prepared?.isLowResolution),
        imagesAnalyzedCount: prepared?.imagesAnalyzedCount || 1,
        ...(Array.isArray(prepared?.sideResolutions) ? { sideResolutions: prepared.sideResolutions } : {}),
        ...(prepared?.cylindricalStitch ? { cylindricalStitch: prepared.cylindricalStitch } : {}),
        dosageMathValid: finalMathCheck.valid,
        dosageMathReason: finalMathCheck.reason || null,
        ocrQualityWarning
    };

    return {
        validInci,
        validWarnings,
        validUsage,
        validPictograms,
        pimFeatures,
        ocrDiagnostics
    };
}

const backPackAntiRecitationSchema = {
    type: "object",
    properties: {
        has_ingredients_label: { type: "boolean" },
        has_back_label: { type: "boolean" },
        ingredients_sorted_az: {
            type: "array",
            items: { type: "string" }
        },
        clp_pictograms: {
            type: "array",
            items: { type: "string" }
        },
        signal_word_pl: { type: ["string", "null"] },
        hazards_pl: {
            type: "array",
            items: { type: "string" }
        },
        precautions_pl: {
            type: "array",
            items: { type: "string" }
        },
        usage_steps_pl: {
            type: "array",
            items: { type: "string" }
        },
        cap_capacity_ml: { type: ["string", "null"] },
        cap_capacity_legible: { type: ["boolean", "null"] },
        dosage_table_legibility: { type: ["string", "null"] },
        oficjalna_nazwa_kontretykieta: { type: ["string", "null"] },
        marka_kontretykieta: { type: ["string", "null"] },
        linia_produktowa_kontretykieta: { type: ["string", "null"] },
        wariant_kontretykieta: { type: ["string", "null"] },
        pojemnosc_waga: { type: ["string", "null"] },
        waga_netto: { type: ["string", "null"] },
        wydajnosc_liczba_uzyc: { type: ["string", "null"] },
        wielkosc_format: { type: ["string", "null"] },
        dozownik: { type: ["string", "null"] },
        bez_splukiwania: { type: ["boolean", "null"] },
        twardosc_wlosia: { type: ["string", "null"] },
        zapach_kontretykieta: { type: ["string", "null"] },
        postac_kontretykieta: { type: ["string", "null"] },
        target_surfaces: { type: ["string", "null"] },
        typ_skory_wlosow: { type: ["string", "null"] },
        dzialanie_wlasciwosci: { type: "array", items: { type: "string" } },
        kluczowe_skladniki: { type: "array", items: { type: "string" } },
        deklaracje_free_from: { type: "array", items: { type: "string" } },
        certifications_and_claims: { type: ["string", "null"] },
        manufacturer_name: { type: ["string", "null"] },
        manufacturer_address_contact: { type: ["string", "null"] },
        country_of_origin: { type: ["string", "null"] },
        packaging_type: { type: ["string", "null"] },
        pieces_count: { type: ["string", "null"] },
        numeric_ph: { type: ["string", "null"] },
        pao_trwalosc: { type: ["string", "null"] },
        ufi_code: { type: ["string", "null"] },
        ean_kod_kreskowy: { type: ["string", "null"] },
        piramida_zapachowa: { type: ["string", "null"] },
        material_opakowania_recykling: { type: ["string", "null"] },
        kod_producenta_ref: { type: ["string", "null"] }
    },
    required: ["has_ingredients_label", "ingredients_sorted_az", "clp_pictograms"]
};

function convertRecoveryResultToBackPackShape(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const ingList = Array.isArray(rec.ingredients_sorted_az)
        ? rec.ingredients_sorted_az.map(s => String(s || '').trim()).filter(Boolean)
        : [];
    const inciStr = ingList.length > 0 ? ingList.join(', ') : null;

    const warnLines = [];
    const seenWarn = new Set();
    const pushWarn = (txt) => {
        const s = String(txt || '').trim();
        if (!s) return;
        const norm = s.toLowerCase();
        if (seenWarn.has(norm)) return;
        seenWarn.add(norm);
        warnLines.push(s);
    };
    if (rec.signal_word_pl && String(rec.signal_word_pl).trim()) {
        pushWarn(`Hasło ostrzegawcze – ${String(rec.signal_word_pl).trim().toUpperCase()}.`);
    }
    if (Array.isArray(rec.hazards_pl)) {
        for (const h of rec.hazards_pl) pushWarn(h);
    }
    if (Array.isArray(rec.precautions_pl)) {
        for (const p of rec.precautions_pl) pushWarn(p);
    }

    const usageList = Array.isArray(rec.usage_steps_pl)
        ? rec.usage_steps_pl.map(s => String(s || '').trim()).filter(Boolean)
        : [];

    return {
        has_ingredients_label: Boolean(rec.has_ingredients_label || inciStr),
        has_back_label: Boolean(rec.has_back_label || inciStr || warnLines.length > 0 || usageList.length > 0),
        inci: inciStr,
        raw_composition_text: null,
        warnings: warnLines.length > 0 ? warnLines.join('\n') : null,
        clp_pictograms: Array.isArray(rec.clp_pictograms) ? rec.clp_pictograms : [],
        usage_instructions: usageList.length > 0 ? usageList.join(' ') : null,
        cap_capacity_ml: rec.cap_capacity_ml || null,
        cap_capacity_legible: rec.cap_capacity_legible ?? null,
        dosage_table_legibility: rec.dosage_table_legibility || 'NOT_PRESENT',
        unreadable_fields: [],
        oficjalna_nazwa_kontretykieta: rec.oficjalna_nazwa_kontretykieta || null,
        marka_kontretykieta: rec.marka_kontretykieta || null,
        linia_produktowa_kontretykieta: rec.linia_produktowa_kontretykieta || null,
        wariant_kontretykieta: rec.wariant_kontretykieta || null,
        pojemnosc_waga: rec.pojemnosc_waga || null,
        waga_netto: rec.waga_netto || null,
        wydajnosc_liczba_uzyc: rec.wydajnosc_liczba_uzyc || null,
        wielkosc_format: rec.wielkosc_format || null,
        dozownik: rec.dozownik || null,
        bez_splukiwania: rec.bez_splukiwania ?? null,
        twardosc_wlosia: rec.twardosc_wlosia || null,
        zapach_kontretykieta: rec.zapach_kontretykieta || null,
        postac_kontretykieta: rec.postac_kontretykieta || null,
        target_surfaces: rec.target_surfaces || null,
        typ_skory_wlosow: rec.typ_skory_wlosow || null,
        dzialanie_wlasciwosci: Array.isArray(rec.dzialanie_wlasciwosci) ? rec.dzialanie_wlasciwosci : [],
        kluczowe_skladniki: Array.isArray(rec.kluczowe_skladniki) ? rec.kluczowe_skladniki : [],
        deklaracje_free_from: Array.isArray(rec.deklaracje_free_from) ? rec.deklaracje_free_from : [],
        certifications_and_claims: rec.certifications_and_claims || null,
        manufacturer_name: rec.manufacturer_name || null,
        manufacturer_address_contact: rec.manufacturer_address_contact || null,
        country_of_origin: rec.country_of_origin || null,
        packaging_type: rec.packaging_type || null,
        pieces_count: rec.pieces_count || null,
        numeric_ph: rec.numeric_ph || null,
        pao_trwalosc: rec.pao_trwalosc || null,
        ufi_code: rec.ufi_code || null,
        ean_kod_kreskowy: rec.ean_kod_kreskowy || null,
        piramida_zapachowa: rec.piramida_zapachowa || null,
        material_opakowania_recykling: rec.material_opakowania_recykling || null,
        kod_producenta_ref: rec.kod_producenta_ref || null
    };
}

async function extractBackPackStructuredRecovery({ images = null, image = null, ean = null, sideContextLabel = 'etykieta', frontContextNote = '', onLog = () => {} } = {}) {
    onLog(`[VISION BACK-PACK OCR RECOVERY] Wykryto filtr RECITATION (${sideContextLabel}) — uruchamiam ustrukturyzowany odzysk danych A–Z i streszczenie CLP po polsku...`);
    const recoveryPrompt = `Przeanalizuj załączone zdjęcie (${sideContextLabel}, EAN: ${ean || 'N/A'}) i wyodrębnij wszystkie czytelne fakty techniczne produktu do ustrukturyzowanego JSON.
KRYTYCZNA ZASADA ANTY-RECITATION (BEZ KOPIOWANIA AKAPITÓW 1:1):
1. "ingredients_sorted_az": wypisz KAŻDĄ nazwę substancji chemicznej / alergenu / składnika INCI z etykiety w oficjalnej nomenklaturze angielskiej jako osobny element tablicy, OBOWIĄZKOWO posortowany alfabetycznie A–Z (nigdy w oryginalnej kolejności zdania!). Jeśli skład jest procentowy (np. WE 648/2004), zapisz przedział + nazwę angielską w tablicy.
2. "clp_pictograms": kody piktogramów widoczne na etykiecie (np. ["GHS07"]).
3. "signal_word_pl": polskie hasło ostrzegawcze ("UWAGA" lub "NIEBEZPIECZEŃSTWO"), jeśli widoczne.
4. "hazards_pl" i "precautions_pl": przełóż zagrożenia i środki ostrożności z etykiety własnymi zwięzłymi zdaniami po polsku w tablicy punktów (nie cytuj długich zdań 1:1).
5. "usage_steps_pl": zwięzłe kroki instrukcji użycia po polsku (czytaj również napisy obrócone o 90° lub 180° do góry nogami).
6. Uzupełnij wszystkie widoczne pola opakowania: pojemność, wagę, markę, linię, wariant, zapach, piramidę zapachową ("piramida_zapachowa"), materiały i kody recyklingu ("material_opakowania_recykling"), kod referencyjny producenta ("kod_producenta_ref"), kod EAN, PAO, UFI, producenta i jego adres kontaktowy, kraj produkcji.${frontContextNote}`;

    const recRes = await aiWrapper.callAgentWithTelemetry({
        agentId: '0',
        prompt: recoveryPrompt,
        schema: backPackAntiRecitationSchema,
        ...(Array.isArray(images) && images.length > 0 ? { images } : { image }),
        onLog
    });

    return {
        convertedResult: convertRecoveryResultToBackPackShape(recRes?.result),
        usage: recRes?.usage || null
    };
}

function mergeDistinctBlocks(blocks = [], separator = '\n') {
    const out = [];
    const seenNorm = [];
    for (const raw of blocks) {
        if (!raw || typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const norm = trimmed.toLowerCase().replace(/\s+/g, ' ');
        if (seenNorm.some(prev => prev === norm || prev.includes(norm))) {
            continue;
        }
        seenNorm.push(norm);
        out.push(trimmed);
    }
    return out.join(separator);
}

function mergeMultiSideParsedResults(sideEntries = []) {
    const validEntries = (Array.isArray(sideEntries) ? sideEntries : []).filter(e => e && e.parsed);
    const mergedFeatures = {};
    const inciCandidates = [];
    const warningBlocks = [];
    const usageBlocks = [];
    const pictogramsSet = new Set();
    const escalationSet = new Set();
    const unreadableSet = new Set();
    let anyEscalated = false;
    let totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 0 };
    let primaryModelUsed = 'gemini-3.8-flash';
    let anyLowRes = false;
    const multiCommaKeys = new Set([
        'Przeznaczenie (Etykieta)',
        'Wskazania / Działanie (Etykieta)',
        'Kluczowe składniki (Etykieta)',
        'Deklaracje Free-From (Etykieta)',
        'Wyróżniki / Certyfikaty (Etykieta)',
        'Materiał opakowania (Etykieta)'
    ]);

    for (const entry of validEntries) {
        const p = entry.parsed;
        if (entry.usage) totalUsage = sumTokenUsage(totalUsage, entry.usage);
        if (p.ocrDiagnostics?.modelUsed) primaryModelUsed = p.ocrDiagnostics.modelUsed;
        if (p.ocrDiagnostics?.escalatedToPro) anyEscalated = true;
        if (p.ocrDiagnostics?.isLowResolution) anyLowRes = true;
        for (const r of (p.ocrDiagnostics?.escalationReasons || [])) escalationSet.add(r);
        for (const u of (p.ocrDiagnostics?.unreadableFields || [])) unreadableSet.add(u);

        if (p.validInci) inciCandidates.push(p.validInci);
        if (p.validWarnings) warningBlocks.push(p.validWarnings);
        if (p.validUsage) usageBlocks.push(p.validUsage);
        for (const pic of (p.validPictograms || [])) pictogramsSet.add(pic);

        for (const [fk, fv] of Object.entries(p.pimFeatures || {})) {
            if (fv === undefined || fv === null || String(fv).trim() === '') continue;
            const valStr = String(fv).trim();
            if (!mergedFeatures[fk]) {
                mergedFeatures[fk] = valStr;
                continue;
            }
            if (multiCommaKeys.has(fk)) {
                const existingTokens = mergedFeatures[fk].split(/[,;]/).map(s => s.trim()).filter(Boolean);
                const seenTokens = new Set(existingTokens.map(s => s.toLowerCase()));
                for (const tok of valStr.split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
                    if (!seenTokens.has(tok.toLowerCase())) {
                        seenTokens.add(tok.toLowerCase());
                        existingTokens.push(tok);
                    }
                }
                mergedFeatures[fk] = existingTokens.join(', ');
            } else if (mergedFeatures[fk].length <= 3 && valStr.length > mergedFeatures[fk].length) {
                mergedFeatures[fk] = valStr;
            }
        }
    }

    let mergedInci = null;
    if (inciCandidates.length > 0) {
        const sortedInci = [...inciCandidates].sort((a, b) => b.length - a.length);
        mergedInci = sortedInci[0];
        mergedFeatures['Skład/INCI'] = mergedInci;
    }

    const mergedWarnings = mergeDistinctBlocks(warningBlocks, '\n') || null;
    if (mergedWarnings) {
        mergedFeatures['Ostrzeżenia'] = mergedWarnings;
        mergedFeatures['Ostrzeżenia (Etykieta)'] = mergedWarnings;
    }

    const mergedUsage = mergeDistinctBlocks(usageBlocks, '\n\n') || null;
    if (mergedUsage) {
        mergedFeatures['Sposób użycia'] = mergedUsage;
        mergedFeatures['Sposób użycia (Etykieta)'] = mergedUsage;
    }

    const mergedPictograms = Array.from(pictogramsSet);
    if (mergedPictograms.length > 0) {
        mergedFeatures['Piktogramy CLP (Etykieta)'] = mergedPictograms.join(', ');
    }

    const firstQualityWarning = validEntries
        .map(e => e.parsed?.ocrDiagnostics?.ocrQualityWarning)
        .find(Boolean) || null;

    return {
        validInci: mergedInci,
        validWarnings: mergedWarnings,
        validUsage: mergedUsage,
        validPictograms: mergedPictograms,
        pimFeatures: mergedFeatures,
        usage: totalUsage,
        ocrDiagnostics: {
            modelUsed: primaryModelUsed,
            escalatedToPro: anyEscalated,
            escalationReasons: Array.from(escalationSet),
            dosageTableLegibility: null,
            capCapacityLegible: null,
            unreadableFields: Array.from(unreadableSet),
            sourceWidth: validEntries[0]?.parsed?.ocrDiagnostics?.sourceWidth ?? null,
            sourceHeight: validEntries[0]?.parsed?.ocrDiagnostics?.sourceHeight ?? null,
            isLowResolution: anyLowRes,
            imagesAnalyzedCount: validEntries.length,
            perSideFallbackUsed: true,
            ocrQualityWarning: firstQualityWarning
        }
    };
}

async function scanSingleSideWithRecovery({
    bufferRes,
    url,
    label = '',
    sideTitle = 'TYŁ / DODATKOWA ŚCIANKA',
    ean = null,
    frontContextNote = '',
    isSoftenerFromFront = false,
    frontCapVal = '',
    frontYieldVal = '',
    options = {},
    onLog = () => {}
} = {}) {
    const runSingleBufferPass = async (imgBuffer, mimeType, passSuffix = '') => {
        const prepared = await prepareBackLabelImageSet(imgBuffer, mimeType);
        const promptLabelNote = passSuffix ? ` (${sideTitle} — ${passSuffix})` : ` (${sideTitle})`;
        const backPromptText = `Przeanalizuj załączone zdjęcie${promptLabelNote} opakowania produktu (EAN: ${ean || 'N/A'}) zgodnie z instrukcjami systemowymi.${frontContextNote}`;
        const callPayload = {
            agentId: '0',
            systemInstruction: BACK_PACK_INCI_PROMPT,
            prompt: backPromptText,
            schema: backPackInciSchema,
            onLog
        };
        if (prepared.dosageZoomCrop) {
            callPayload.images = [prepared.fullImage, prepared.dosageZoomCrop];
        } else {
            callPayload.image = { mimeType, base64: imgBuffer.toString('base64') };
        }

        let result = null;
        let usage = null;
        let modelUsed = 'gemini-3.8-flash';
        let escalatedToPro = false;
        let usedStructuredRecovery = false;

        try {
            const callRes = await aiWrapper.callAgentWithTelemetry(callPayload);
            result = callRes?.result || null;
            usage = callRes?.usage || null;
        } catch (aiErr) {
            if (/RECITATION/i.test(String(aiErr?.message || ''))) {
                const rec = await extractBackPackStructuredRecovery({
                    images: callPayload.images || null,
                    image: callPayload.image || null,
                    ean,
                    sideContextLabel: `${sideTitle}${passSuffix ? ` ${passSuffix}` : ''}`,
                    frontContextNote,
                    onLog
                });
                result = rec.convertedResult;
                usage = sumTokenUsage(usage, rec.usage);
                usedStructuredRecovery = true;
            } else {
                throw aiErr;
            }
        }

        const escalationReasons = (!usedStructuredRecovery && result)
            ? evaluateBackPackEscalationReasons(result, {
                frontCapVal,
                frontYieldVal,
                isLowResolution: prepared.isLowResolution,
                width: prepared.width,
                height: prepared.height,
                productName: options?.productName || ''
            })
            : [];

        if (result && escalationReasons.length > 0 && options.disableProEscalation !== true) {
            onLog(`[VISION BACK-PACK OCR] Wykryto niejednoznaczny odczyt lub niską czytelność${label} (${escalationReasons.join('; ')}). Auto-eskalacja na gemini-3.1-pro-preview...`);
            try {
                const proImages = [prepared.fullImage, prepared.mainLabelCrop, prepared.dosageZoomCrop].filter(Boolean);
                const proPayload = {
                    agentId: '0_pro',
                    systemInstruction: BACK_PACK_INCI_PROMPT,
                    prompt: buildProEscalationPrompt(backPromptText, escalationReasons, false),
                    schema: backPackInciSchema,
                    onLog
                };
                if (proImages.length > 1) proPayload.images = proImages;
                else proPayload.image = { mimeType: prepared.fullImage.mimeType, base64: prepared.fullImage.base64 };

                const proRes = await aiWrapper.callAgentWithTelemetry(proPayload);
                if (proRes?.result) {
                    result = mergeProEscalationResult(result, proRes.result);
                    escalatedToPro = true;
                    modelUsed = 'gemini-3.1-pro-preview';
                    usage = sumTokenUsage(usage, proRes.usage);
                }
            } catch (proErr) {
                onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Auto-eskalacja na model Pro nie powiodła się (${proErr.message}). Używam odczytu modelu podstawowego.`);
            }
        }

        if (!result) {
            return { parsed: null, result: null, usage, prepared, hasAnyData: false };
        }

        const parsed = buildBackPackParsedOutput(result, {
            prepared: {
                width: prepared.width,
                height: prepared.height,
                isLowResolution: prepared.isLowResolution,
                imagesAnalyzedCount: 1
            },
            label: `${label}${passSuffix ? ` ${passSuffix}` : ''}`,
            isSoftenerFromFront,
            frontCapVal,
            frontYieldVal,
            modelUsed,
            escalatedToPro,
            escalationReasons,
            onLog
        });
        const hasAnyData = Boolean(
            parsed.validInci ||
            parsed.validWarnings ||
            parsed.validUsage ||
            parsed.validPictograms.length > 0 ||
            parsed.ocrDiagnostics.ocrQualityWarning ||
            Object.keys(parsed.pimFeatures).length > 0
        );
        return { parsed, result, usage, prepared, hasAnyData };
    };

    let passRes = await runSingleBufferPass(bufferRes.buffer, bufferRes.mimeType, '');
    if (!passRes.hasAnyData && passRes.prepared.width >= 200 && passRes.prepared.height >= 200 && options?.disableRotationRetry !== true) {
        try {
            onLog(`[VISION BACK-PACK OCR ROTATION] Ścianka${label} (${sideTitle}) zwróciła pusty odczyt — ponawiam automatycznie po obrocie o 180° (do góry nogami)...`);
            const rotatedBuf = await sharp(bufferRes.buffer).rotate(180).jpeg({ quality: 92 }).toBuffer();
            const rotPass = await runSingleBufferPass(rotatedBuf, 'image/jpeg', 'obrót 180°');
            rotPass.usage = sumTokenUsage(passRes.usage, rotPass.usage);
            if (rotPass.hasAnyData) {
                passRes = rotPass;
            } else {
                passRes.usage = rotPass.usage;
            }
        } catch (rotErr) {
            onLog(`[VISION BACK-PACK OCR ROTATION OSTRZEŻENIE] Nie udało się obrócić zdjęcia${label}: ${rotErr.message}`);
        }
    }

    return passRes;
}

/**
 * Skanuje zdjęcia produktu (tył oraz opcjonalnie boki opakowania) za pomocą Gemini 3.8 Flash Vision
 * w celu ekstrakcji: Składu/INCI, Ostrzeżeń bezpieczeństwa (CLP/GPSR/BHP) oraz Sposobu użycia.
 * W trybie `options.combineAllImages: true` analizuje do 5 dedykowanych zdjęć ścianek (Tył, Boki, Góra, Dół) łącznie w jednym wywołaniu.
 * @param {Array<string>|string} imageUrlOrCandidates - Zdjęcia produktu (tył / boki opakowania)
 * @param {string|null} ean - Kod EAN
 * @param {Function} onLog - Callback logowania
 * @param {string|null} skipFrontUrl - Opcjonalny URL zdjęcia frontowego do pominięcia
 * @returns {Promise<{ found: boolean, inci: string|null, warnings: string|null, usageInstructions: string|null, pimFeatures: Object, raw: string|null, imageUrl: string|null, usage: Object|null }>}
 */
async function extractInciFromBackPack(imageUrlOrCandidates, ean = null, onLog = () => {}, skipFrontUrl = null, options = {}) {
    const rawCandidateUrls = Array.isArray(imageUrlOrCandidates)
        ? imageUrlOrCandidates.filter(u => typeof u === 'string' && u.trim().length > 0)
        : (typeof imageUrlOrCandidates === 'string' && imageUrlOrCandidates.trim().length > 0 ? [imageUrlOrCandidates.trim()] : []);

    if (rawCandidateUrls.length === 0) {
        return { found: false, inci: null, warnings: null, usageInstructions: null, clpPictograms: [], pimFeatures: {}, raw: null, imageUrl: null, reason: 'Brak dostępnych zdjęć do analizy etykiety' };
    }

    // Jeśli posiadamy więcej niż 1 zdjęcie i znamy już URL zdjęcia frontowego (zbadanego w extractFrontPackFeatures),
    // pomijamy powtórne skanowanie frontu w poszukiwaniu tylnej etykiety INCI (oszczędność wywołania Vision API).
    const candidateUrls = (skipFrontUrl && rawCandidateUrls.length > 1)
        ? rawCandidateUrls.filter(u => u.trim() !== skipFrontUrl.trim())
        : rawCandidateUrls;

    const frontCtx = options?.frontContext && typeof options.frontContext === 'object' ? options.frontContext : null;

    let frontContextNote = '';
    const isSoftenerFromFront = isFabricSoftenerProduct({
        productName: frontCtx?.['Nazwa produktu (Etykieta Front)'] || options?.productName || '',
        line: frontCtx?.['Linia produktowa (Front)'] || '',
        visionFeatures: frontCtx || {}
    });
    const frontCapVal = frontCtx?.['Pojemność / Waga'] || frontCtx?.['Pojemność'] || '';
    const frontYieldVal = frontCtx?.['Wydajność'] || frontCtx?.['Liczba prań'] || '';
    if (frontCtx && Object.keys(frontCtx).length > 0) {
        const frontSummaryParts = [];
        if (frontCtx['Nazwa produktu (Etykieta Front)']) frontSummaryParts.push(`Nazwa frontowa: ${frontCtx['Nazwa produktu (Etykieta Front)']}`);
        const frontPostacVal = frontCtx['Postać (Etykieta)'] || frontCtx['Postać'] || '';
        if (frontCapVal) frontSummaryParts.push(`Pojemność z frontu: ${frontCapVal}`);
        if (frontYieldVal) frontSummaryParts.push(`Deklarowana wydajność z frontu: ${frontYieldVal}`);
        if (frontPostacVal) frontSummaryParts.push(`Postać fizyczna z etykiety: ${frontPostacVal}`);
        if (isSoftenerFromFront) {
            frontSummaryParts.push('KATEGORIA: PŁYN DO PŁUKANIA TKANIN (Ammorbidente) — używaj terminologii Płukanie w pralce / Płukanie ręczne (ZAKAZ "Pranie w pralce" / "prać w pralce")!');
        }
        if (frontCtx['Bez spłukiwania (Etykieta Front)'] === 'Tak' || /bez\s+spłukiwania/i.test(frontCtx['Wyróżniki (Etykieta Front)'] || '')) {
            frontSummaryParts.push('KRYTYCZNY FAKT Z FRONTU: Produkt ma formułę BEZ SPŁUKIWANIA (SENZA RISCIACQUO) — NIE WOLNO dopisywać etapu spłukiwania wodą, jeśli kafelki/tekst kontretykiety pokazują przetarcie bez spłukiwania!');
        }
        if (frontCtx['Wyróżniki (Etykieta Front)']) frontSummaryParts.push(`Wyróżniki frontowe: ${frontCtx['Wyróżniki (Etykieta Front)']}`);
        if (frontSummaryParts.length > 0) {
            frontContextNote = `\n\nKONTEKST Z FRONTU OPAKOWANIA (wyłącznie dla spójności ontologicznej — bez zgadywania liczb ze zdjęcia):\n- ${frontSummaryParts.join('\n- ')}`;
        }
    }

    const prefetchedSideBuffers = new Map();

    // Tryb holistyczny (1-5 pozostałych ścianek: tył, boki, góra, dół analizowane łącznie w jednym wywołaniu Vision)
    if (options?.combineAllImages === true && candidateUrls.length > 1) {
        const sideUrls = candidateUrls.slice(0, MAX_BACK_LABEL_SIDES);
        const fetchedSides = [];
        for (let i = 0; i < sideUrls.length; i++) {
            const sideUrl = sideUrls[i];
            const sideLabel = ` (${BACK_SIDE_SHORT_LABELS[i] || `Ścianka ${i + 1}`} ${i + 1}/${sideUrls.length})`;
            try {
                onLog(`[VISION BACK-PACK OCR] Pobieranie zdjęcia${sideLabel} dla EAN: ${ean || 'N/A'}...`);
                const bufRes = await fetchImageBuffer(sideUrl, 15000, onLog);
                fetchedSides.push({
                    url: sideUrl,
                    buffer: bufRes.buffer,
                    mimeType: bufRes.mimeType,
                    base64: bufRes.buffer.toString('base64')
                });
                prefetchedSideBuffers.set(sideUrl, bufRes);
            } catch (fetchErr) {
                onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Niepowodzenie pobierania zdjęcia${sideLabel}: ${fetchErr.message}`);
            }
        }

        if (fetchedSides.length === 0) {
            return { found: false, inci: null, warnings: null, usageInstructions: null, clpPictograms: [], pimFeatures: {}, ocrDiagnostics: null, raw: null, imageUrl: null };
        }

        if (fetchedSides.length > 1) {
            let sideResolutions = [];
            try {
                onLog(`[VISION BACK-PACK OCR] Analiza holistyczna Flash HIGH dla ${fetchedSides.length} ścianek opakowania (Tył, Boki, Góra, Dół)...`);
                const preparedSides = [];
                const fullImages = [];
                const dosageCrops = [];
                const mainCrops = [];

                for (let i = 0; i < fetchedSides.length; i++) {
                    const side = fetchedSides[i];
                    const prep = await prepareBackLabelImageSet(side.buffer, side.mimeType);
                    preparedSides.push(prep);
                    const sideTitle = BACK_SIDE_FULL_TITLES[i] || `ŚCIANKA ${i + 1} / DODATKOWA`;
                    fullImages.push({
                        ...prep.fullImage,
                        label: `ZDJĘCIE ${i + 1} (${sideTitle} — PEŁNY KADR):`
                    });
                    if (prep.dosageZoomCrop) {
                        dosageCrops.push({
                            ...prep.dosageZoomCrop,
                            label: `ZBLIŻENIE ${i + 1} (${sideTitle} — DOLNA STREFA / DOZOWANIE):`
                        });
                    }
                    if (prep.mainLabelCrop) {
                        mainCrops.push({
                            ...prep.mainLabelCrop,
                            label: `ZBLIŻENIE GŁÓWNE ${i + 1} (${sideTitle} — SKŁAD, OSTRZEŻENIA, TABELA):`
                        });
                    }
                }

                const validDims = preparedSides.filter(p => Number.isFinite(p.width) && Number.isFinite(p.height));
                const minResSide = validDims.length > 0
                    ? validDims.reduce((minP, cur) => ((cur.width * cur.height) < (minP.width * minP.height) ? cur : minP), validDims[0])
                    : null;
                const anyLowResolution = preparedSides.some(p => p.isLowResolution);
                sideResolutions = preparedSides.map(p => ({ width: p.width, height: p.height }));

                let stitchRes = null;
                let cylindricalStitchDiag = null;
                try {
                    stitchRes = await stitchCylindricalLabelImages(fetchedSides);
                    if (stitchRes?.stitched === true) {
                        cylindricalStitchDiag = {
                            detected: true,
                            imagesStitched: stitchRes.imagesStitched,
                            order: stitchRes.order,
                            confidence: stitchRes.confidence,
                            minLinkScore: stitchRes.minLinkScore,
                            panoramaWidth: stitchRes.panoramaWidth,
                            panoramaHeight: stitchRes.panoramaHeight,
                            durationMs: stitchRes.durationMs
                        };
                        onLog(`[VISION BACK-PACK OCR] Wykryto etykietę cylindryczną — złożono panoramę z ${stitchRes.imagesStitched} ujęć (kolejność: [${stitchRes.order.join('->')}], ZNCC: ${stitchRes.confidence}, ${stitchRes.panoramaWidth}x${stitchRes.panoramaHeight} px, ${stitchRes.durationMs} ms).`);
                    }
                } catch (stitchErr) {
                    onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Nie udało się złożyć panoramy cylindrycznej (${stitchErr.message}). Kontynuuję na oryginalnych kadrach.`);
                    stitchRes = null;
                    cylindricalStitchDiag = null;
                }

                const effectiveCrops = fetchedSides.length >= 4
                    ? dosageCrops.filter((_, idx) => (preparedSides[idx]?.width || 0) > 700 || (preparedSides[idx]?.height || 0) > 700)
                    : dosageCrops;
                const flashImages = stitchRes?.stitched
                    ? capMultimodalImagePayload([stitchRes.panoramaImage, stitchRes.panoramaLowerZoom, ...fullImages], [])
                    : capMultimodalImagePayload(fullImages, effectiveCrops);
                const cylinderPromptNote = stitchRes?.stitched
                    ? `\nUWAGA GEOMETRIA CYLINDRYCZNA: Pierwsze 2 obrazy to rozwinięta płaska panorama oraz powiększona strefa dolna złożone z ${stitchRes.imagesStitched} obróconych ujęć puszki/butelki (kolejność [${stitchRes.order.join('->')}]), a kolejne to oryginalne kadry do weryfikacji.`
                    : '';
                const backPromptText = `Przeanalizuj łącznie wszystkie ${fetchedSides.length} załączone ścianki opakowania (tył, boki, góra, dół — EAN: ${ean || 'N/A'}) i połącz odczytane dane w jeden spójny wynik JSON zgodnie z instrukcjami systemowymi.${cylinderPromptNote}${frontContextNote}`;

                let { result, usage } = await aiWrapper.callAgentWithTelemetry({
                    agentId: '0',
                    systemInstruction: BACK_PACK_INCI_PROMPT,
                    prompt: backPromptText,
                    schema: backPackInciSchema,
                    images: flashImages,
                    onLog
                });
                let modelUsed = 'gemini-3.8-flash';
                let escalatedToPro = false;
                const escalationReasons = evaluateBackPackEscalationReasons(result, {
                    frontCapVal,
                    frontYieldVal,
                    isLowResolution: anyLowResolution,
                    width: minResSide?.width ?? null,
                    height: minResSide?.height ?? null,
                    productName: options?.productName || frontCtx?.['Nazwa produktu (Etykieta Front)'] || ''
                });

                if (result && escalationReasons.length > 0 && options.disableProEscalation !== true) {
                    onLog(`[VISION BACK-PACK OCR] Wykryto niejednoznaczny odczyt na zestawie ${fetchedSides.length} ścianek (${escalationReasons.join('; ')}). Auto-eskalacja na gemini-3.1-pro-preview (MEDIA_RESOLUTION_HIGH)...`);
                    try {
                        const proImages = stitchRes?.stitched
                            ? capMultimodalImagePayload(
                                [
                                    stitchRes.panoramaImage,
                                    stitchRes.panoramaLowerZoom,
                                    ...(stitchRes.panoramaUpperZoom ? [stitchRes.panoramaUpperZoom] : []),
                                    ...fullImages
                                ],
                                dosageCrops
                            )
                            : capMultimodalImagePayload(fullImages, [...dosageCrops, ...mainCrops]);
                        const proRes = await aiWrapper.callAgentWithTelemetry({
                            agentId: '0_pro',
                            systemInstruction: BACK_PACK_INCI_PROMPT,
                            prompt: buildProEscalationPrompt(backPromptText, escalationReasons, true),
                            schema: backPackInciSchema,
                            images: proImages,
                            onLog
                        });
                        if (proRes?.result) {
                            result = mergeProEscalationResult(result, proRes.result);
                            escalatedToPro = true;
                            modelUsed = 'gemini-3.1-pro-preview';
                            usage = sumTokenUsage(usage, proRes.usage);
                        }
                    } catch (proErr) {
                        onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Auto-eskalacja na model Pro nie powiodła się (${proErr.message}). Używam odczytu modelu podstawowego.`);
                    }
                }

                if (result) {
                    const parsed = buildBackPackParsedOutput(result, {
                        prepared: {
                            width: minResSide?.width ?? null,
                            height: minResSide?.height ?? null,
                            isLowResolution: anyLowResolution,
                            imagesAnalyzedCount: fetchedSides.length,
                            sideResolutions,
                            cylindricalStitch: cylindricalStitchDiag
                        },
                        label: ` (${fetchedSides.length} ścianki)`,
                        isSoftenerFromFront,
                        frontCapVal,
                        frontYieldVal,
                        modelUsed,
                        escalatedToPro,
                        escalationReasons,
                        onLog
                    });

                    const capturedImages = fetchedSides.map((s, i) => ({
                        mimeType: s.mimeType,
                        base64: s.base64,
                        url: s.url,
                        label: BACK_SIDE_SHORT_LABELS[i] || `Ścianka ${i + 1}`
                    }));
                    const hasAnyData = Boolean(
                        parsed.validInci ||
                        parsed.validWarnings ||
                        parsed.validUsage ||
                        parsed.validPictograms.length > 0 ||
                        parsed.ocrDiagnostics.ocrQualityWarning ||
                        Object.keys(parsed.pimFeatures).length > 0
                    );
                    if (hasAnyData) {
                        let finalMerged = parsed;
                        let finalUsage = usage;
                        let finalRaw = result.raw_composition_text || null;

                        // Jeśli skanujemy karton 4-5 ściankowy (z Górą/Dołem), a skan holistyczny nie odczytał instrukcji (np. wieczko do góry nogami),
                        // doskanuj brakującą Górę z automatycznym obrotem 180° i scal wynik bez utraty danych.
                        if (!parsed.validUsage && fetchedSides.length >= 4 && !stitchRes?.stitched && options?.disableRotationRetry !== true) {
                            const topSide = fetchedSides[3];
                            if (topSide) {
                                try {
                                    const topRes = await scanSingleSideWithRecovery({
                                        bufferRes: { buffer: topSide.buffer, mimeType: topSide.mimeType },
                                        url: topSide.url,
                                        label: ` (${BACK_SIDE_SHORT_LABELS[3] || 'Góra'} 4/${fetchedSides.length})`,
                                        sideTitle: BACK_SIDE_FULL_TITLES[3] || 'GÓRA / WIECZKO OPAKOWANIA',
                                        ean,
                                        frontContextNote,
                                        isSoftenerFromFront,
                                        frontCapVal,
                                        frontYieldVal,
                                        options,
                                        onLog
                                    });
                                    if (topRes?.hasAnyData && topRes.parsed) {
                                        finalMerged = mergeMultiSideParsedResults([
                                            { parsed, usage },
                                            { parsed: topRes.parsed, usage: topRes.usage }
                                        ]);
                                        finalUsage = finalMerged.usage;
                                    }
                                } catch (topErr) {
                                    onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Doskanowanie Góry nie powiodło się: ${topErr.message}`);
                                }
                            }
                        }

                        onLog(`[VISION BACK-PACK OCR SUKCES] (${finalMerged.ocrDiagnostics?.modelUsed || modelUsed}) Odczytano łącznie ${fetchedSides.length} ścianki opakowania (Skład/INCI: ${finalMerged.validInci ? 'TAK' : 'NIE'}, Ostrzeżenia: ${finalMerged.validWarnings ? 'TAK' : 'NIE'}, Sposób użycia: ${finalMerged.validUsage ? 'TAK' : 'NIE'}, CLP: ${finalMerged.validPictograms.join(',') || 'brak'}, Czytelność tabeli: ${finalMerged.ocrDiagnostics.dosageTableLegibility || 'N/A'}).`);
                        return {
                            found: true,
                            inci: finalMerged.validInci,
                            warnings: finalMerged.validWarnings,
                            usageInstructions: finalMerged.validUsage,
                            clpPictograms: finalMerged.validPictograms,
                            pimFeatures: finalMerged.pimFeatures,
                            ocrDiagnostics: { ...finalMerged.ocrDiagnostics, perSideFallbackUsed: finalMerged !== parsed },
                            raw: finalRaw,
                            imageUrl: fetchedSides[0].url,
                            imageUrls: fetchedSides.map(s => s.url),
                            capturedImage: capturedImages[0],
                            capturedImages,
                            stitchedPanorama: stitchRes?.stitched ? stitchRes.panoramaImage : null,
                            usage: finalUsage
                        };
                    }
                }
            } catch (multiErr) {
                onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Błąd Vision AI dla zestawu ${fetchedSides.length} ścianek (${multiErr.message}). Uruchamiam odporny odczyt per-ścianka (anty-RECITATION + obrót 180°)...`);
            }

            // Odporny fallback per-ścianka: każda z 2–5 ścianek czytana niezależnie z obsługą RECITATION i auto-obrotu 180°
            const perSideSuccesses = [];
            for (let si = 0; si < fetchedSides.length; si++) {
                const sideObj = fetchedSides[si];
                const sShort = BACK_SIDE_SHORT_LABELS[si] || `Ścianka ${si + 1}`;
                const sFull = BACK_SIDE_FULL_TITLES[si] || `ŚCIANKA ${si + 1} / DODATKOWA`;
                try {
                    const sideOut = await scanSingleSideWithRecovery({
                        bufferRes: { buffer: sideObj.buffer, mimeType: sideObj.mimeType },
                        url: sideObj.url,
                        label: ` (${sShort} ${si + 1}/${fetchedSides.length})`,
                        sideTitle: sFull,
                        ean,
                        frontContextNote,
                        isSoftenerFromFront,
                        frontCapVal,
                        frontYieldVal,
                        options,
                        onLog
                    });
                    if (sideOut?.hasAnyData && sideOut.parsed) {
                        perSideSuccesses.push({
                            parsed: sideOut.parsed,
                            usage: sideOut.usage,
                            rawText: sideOut.result?.raw_composition_text || null
                        });
                    }
                } catch (sideErr) {
                    onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Błąd ścianki ${sShort} (${si + 1}/${fetchedSides.length}): ${sideErr.message}`);
                }
            }

            if (perSideSuccesses.length > 0) {
                const merged = mergeMultiSideParsedResults(perSideSuccesses);
                const capturedImages = fetchedSides.map((s, i) => ({
                    mimeType: s.mimeType,
                    base64: s.base64,
                    url: s.url,
                    label: BACK_SIDE_SHORT_LABELS[i] || `Ścianka ${i + 1}`
                }));
                onLog(`[VISION BACK-PACK OCR SUKCES] Scalono odczyty z ${perSideSuccesses.length}/${fetchedSides.length} ścianek (Skład/INCI: ${merged.validInci ? 'TAK' : 'NIE'}, Ostrzeżenia: ${merged.validWarnings ? 'TAK' : 'NIE'}, Sposób użycia: ${merged.validUsage ? 'TAK' : 'NIE'}, CLP: ${merged.validPictograms.join(',') || 'brak'}, Pola SSOT: ${Object.keys(merged.pimFeatures).length}).`);
                return {
                    found: true,
                    inci: merged.validInci,
                    warnings: merged.validWarnings,
                    usageInstructions: merged.validUsage,
                    clpPictograms: merged.validPictograms,
                    pimFeatures: merged.pimFeatures,
                    ocrDiagnostics: {
                        ...merged.ocrDiagnostics,
                        imagesAnalyzedCount: fetchedSides.length,
                        sideResolutions,
                        cylindricalStitch: null
                    },
                    raw: perSideSuccesses.map(x => x.rawText).filter(Boolean).join('\n') || null,
                    imageUrl: fetchedSides[0].url,
                    imageUrls: fetchedSides.map(s => s.url),
                    capturedImage: capturedImages[0],
                    capturedImages,
                    stitchedPanorama: null,
                    usage: merged.usage
                };
            }
            return { found: false, inci: null, warnings: null, usageInstructions: null, clpPictograms: [], pimFeatures: {}, ocrDiagnostics: null, raw: null, imageUrl: null };
        }
    }

    let bestPartialResult = null;
    const urlsToScan = prefetchedSideBuffers.size > 0
        ? Array.from(prefetchedSideBuffers.keys())
        : candidateUrls;

    for (let idx = 0; idx < urlsToScan.length; idx++) {
        const currentUrl = urlsToScan[idx];
        const label = urlsToScan.length > 1 ? ` (Zdjęcie ${idx + 1}/${urlsToScan.length})` : '';

        let bufferRes = prefetchedSideBuffers.get(currentUrl) || null;
        if (!bufferRes) {
            try {
                onLog(`[VISION BACK-PACK OCR] Pobieranie zdjęcia${label} dla EAN: ${ean || 'N/A'}...`);
                bufferRes = await fetchImageBuffer(currentUrl, 15000, onLog);
            } catch (fetchErr) {
                onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Niepowodzenie pobierania zdjęcia${label}: ${fetchErr.message}`);
                continue;
            }
        }

        try {
            onLog(`[VISION BACK-PACK OCR] Analiza multimodalna Flash HIGH (Skład / Ostrzeżenia / Sposób użycia) dla zdjęcia${label}...`);
            const base64Data = bufferRes.buffer.toString('base64');
            const singleOut = await scanSingleSideWithRecovery({
                bufferRes,
                url: currentUrl,
                label,
                sideTitle: BACK_SIDE_FULL_TITLES[idx] || 'TYŁ / DODATKOWA ŚCIANKA',
                ean,
                frontContextNote,
                isSoftenerFromFront,
                frontCapVal,
                frontYieldVal,
                options,
                onLog
            });
            const { parsed, result, usage } = singleOut;

            if (result && parsed) {
                const singleCaptured = {
                    mimeType: bufferRes.mimeType,
                    base64: base64Data,
                    url: currentUrl
                };

                if (parsed.validInci) {
                    onLog(`[VISION BACK-PACK OCR SUKCES] (${parsed.ocrDiagnostics?.modelUsed || 'gemini-3.8-flash'}) Odczytano dane z tylnej etykiety${label} (Skład/INCI: TAK, Ostrzeżenia: ${parsed.validWarnings ? 'TAK' : 'NIE'}, Sposób użycia: ${parsed.validUsage ? 'TAK' : 'NIE'}, CLP: ${parsed.validPictograms.join(',') || 'brak'}, Czytelność tabeli: ${parsed.ocrDiagnostics.dosageTableLegibility || 'N/A'}).`);
                    return {
                        found: true,
                        inci: parsed.validInci,
                        warnings: parsed.validWarnings,
                        usageInstructions: parsed.validUsage,
                        clpPictograms: parsed.validPictograms,
                        pimFeatures: parsed.pimFeatures,
                        ocrDiagnostics: parsed.ocrDiagnostics,
                        raw: result.raw_composition_text || null,
                        imageUrl: currentUrl,
                        imageUrls: [currentUrl],
                        capturedImage: singleCaptured,
                        capturedImages: [singleCaptured],
                        usage
                    };
                }

                if ((parsed.validWarnings || parsed.validUsage || parsed.validPictograms.length > 0 || parsed.ocrDiagnostics.ocrQualityWarning || Object.keys(parsed.pimFeatures).length > 0) && !bestPartialResult) {
                    onLog(`[VISION BACK-PACK OCR INFO] Odczytano częściowe dane z kontretykiety${label} (brak pełnego INCI na tym ujęciu).`);
                    bestPartialResult = {
                        found: true,
                        inci: null,
                        warnings: parsed.validWarnings,
                        usageInstructions: parsed.validUsage,
                        clpPictograms: parsed.validPictograms,
                        pimFeatures: parsed.pimFeatures,
                        ocrDiagnostics: parsed.ocrDiagnostics,
                        raw: result.raw_composition_text || null,
                        imageUrl: currentUrl,
                        imageUrls: [currentUrl],
                        capturedImage: singleCaptured,
                        capturedImages: [singleCaptured],
                        usage
                    };
                }
            }
        } catch (aiErr) {
            onLog(`[VISION BACK-PACK OCR OSTRZEŻENIE] Błąd Vision AI dla zdjęcia${label}: ${aiErr.message}`);
        }
    }

    if (bestPartialResult) {
        return bestPartialResult;
    }

    return { found: false, inci: null, warnings: null, usageInstructions: null, clpPictograms: [], pimFeatures: {}, ocrDiagnostics: null, raw: null, imageUrl: null };
}

module.exports = {
    MAX_BACK_LABEL_SIDES,
    extractFrontPackFeatures,
    extractInciFromBackPack,
    fetchImageBuffer,
    prepareFrontLabelImage,
    prepareBackLabelImageSet,
    capMultimodalImagePayload,
    resolveNormalizedBackPackInci,
    evaluateBackPackEscalationReasons,
    buildBackPackParsedOutput,
    mergeProEscalationResult,
    convertRecoveryResultToBackPackShape,
    mergeMultiSideParsedResults,
    sanitizeVisionFrontText,
    sanitizeVisionOfficialName,
    FRONT_VISION_PROMPT,
    frontVisionSchema,
    BACK_PACK_INCI_PROMPT,
    backPackInciSchema
};

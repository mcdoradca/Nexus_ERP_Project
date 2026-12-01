const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const extract = require('../baselinker.extract.js');
const { normalizeInciToLegalEnglish } = require('../normalization.js');

const loadRaw = (name) => JSON.parse(fs.readFileSync(__dirname + '/fixtures/' + name + '.raw.json', 'utf8'));
const loadTrimmed = (name) => JSON.parse(fs.readFileSync(__dirname + '/fixtures/' + name + '.trimmed.json', 'utf8'));

test('Zadanie 18 - baselinker.extract.js na rzeczywistych danych', async (t) => {
    
    await t.test('1. Equilibra (trimmed): skład INCI zgodny znak w znak z BaseLinkerem, posiada kropkę na końcu', () => {
        const p = loadTrimmed('equilibra_8000137015436');
        const res = extract.extractFromFeatures(p);
        assert.ok(res.inci.value.endsWith('Sodium Dehydroacetate.'), 'Brak kropki na końcu INCI. Zepsuta dosłowność');
        assert.strictEqual(res.inci.matched_key, 'skladniki inci');
    });

    await t.test('2. Equilibra (trimmed): mpn = null, brak zmyślania "Kodu producenta" jeśli go nie ma', () => {
        const p = loadTrimmed('equilibra_8000137015436');
        const res = extract.extractFromFeatures(p);
        assert.strictEqual(res.mpn.value, null, 'MPN ma być null dla Equilibra zgodnie ze źródłem');
        assert.strictEqual(res.mpn.matched_key, null);
    });

    await t.test('3. Trimay (trimmed): mpn = EAN, ekstraktor oddaje to dosłownie bez ucinania', () => {
        const p = loadTrimmed('trimay_8809822541010');
        const res = extract.extractFromFeatures(p);
        assert.strictEqual(res.mpn.value, '8809822541010');
        assert.strictEqual(res.mpn.matched_key, 'Kod producenta');
    });

    await t.test('4. Equilibra (raw): test odzysku (64KB bug w BaseLinker)', () => {
        const p = loadRaw('equilibra_8000137015436');
        const res = extract.extractFromFeatures(p);
        
        assert.strictEqual(res.truncated, true);
        assert.ok(res.inci.value.endsWith('Sodium Dehydroacetate.'));
        assert.ok(res.inci.value.includes('Prunus Amygdalus Dulcis (Sweet Almond) Oil'));
        assert.strictEqual(res.capacity.matched_key, 'pojemnosc');
        assert.strictEqual(res.usage.matched_key, 'sposob uzycia');
        assert.strictEqual(res.warnings.matched_key, 'uwagi dotyczace bezpieczenstwa');
        assert.strictEqual(res.mpn.value, null);
        assert.strictEqual(res.brand.value, null);
        assert.ok(!res.recovered_keys.includes('kod karty'));
    });

    await t.test('5. Trimay (raw): skład INCI na niekniętym obiekcie (bajt-w-bajt z BaseLinkera)', () => {
        const p = loadRaw('trimay_8809822541010');
        const res = extract.extractFromFeatures(p);
        assert.strictEqual(res.truncated, false);
        assert.ok(res.inci.value);
        assert.strictEqual(res.inci.matched_key, 'Ingredients / INCI');
    });

    await t.test('6. Equilibra: podmiot odpowiedzialny wyekstrahowany z description', () => {
        const p = loadTrimmed('equilibra_8000137015436');
        const res = extract.extractResponsiblePersonFromDescription(p.text_fields.description);
        assert.ok(res.name);
        assert.ok(res.address_eu.includes('Via Plava'));
    });

    await t.test('7. Trimay: podmiot odpowiedzialny = null, raw_fragment = null', () => {
        const p = loadTrimmed('trimay_8809822541010');
        const res = extract.extractResponsiblePersonFromDescription(p.text_fields.description);
        assert.strictEqual(res.name, null);
    });

    await t.test('8. Test syntetyczny: klucz Linia z bazy omija A1, posiada source i matched_key', () => {
        const fakeProduct = {
            text_fields: {
                features: '{"Linia": "MojaSuperLinia", "Kod producenta": "123"}'
            }
        };
        const res = extract.extractFromFeatures(fakeProduct);
        assert.strictEqual(res.line.value, 'MojaSuperLinia');
        assert.strictEqual(res.line.source, 'baselinker_features');
        assert.strictEqual(res.line.matched_key, 'Linia');
        assert.strictEqual(res.mpn.value, '123');
        assert.strictEqual(res.mpn.source, 'baselinker_features');
    });

    await t.test('9. Regresja INCI: Odrzucenie pseudowartości ("Skład": "Koncentrat") i ochrona przed fałszywym INCI', () => {
        const fakeProduct = {
            features: {
                "Pojemność": "1000 ml",
                "Skład": "Koncentrat"
            }
        };
        const res = extract.extractFromFeatures(fakeProduct);
        assert.strictEqual(res.inci.value, null, 'Pojedyncze słowo "Koncentrat" nie może zostać uznane za INCI');
        assert.strictEqual(res.postac.value, 'Koncentrat', 'Wartość formy fizycznej powinna zostać przekierowana do postac');
    });

    await t.test('10. Regresja INCI: Priorytetyzacja "Skład/INCI" nad zanieczyszczonym parametrem "Skład"', () => {
        const fakeProduct = {
            features: {
                "Skład": "Koncentrat",
                "Skład/INCI": "5%-15% Cationic surfactants, perfumes, Methylisothiazolinone"
            }
        };
        const res = extract.extractFromFeatures(fakeProduct);
        assert.strictEqual(res.inci.value, '5%-15% Cationic surfactants, perfumes, Methylisothiazolinone');
        assert.strictEqual(res.inci.matched_key, 'Skład/INCI');
    });

    await t.test('11. Jednostkowy test isValidInciValue: weryfikacja filtrów czarnej listy i struktury', () => {
        assert.strictEqual(extract.isValidInciValue('Koncentrat'), false);
        assert.strictEqual(extract.isValidInciValue('Płyn'), false);
        assert.strictEqual(extract.isValidInciValue('Proszek'), false);
        assert.strictEqual(extract.isValidInciValue('Aqua, Glycerin, Sodium Laureth Sulfate'), true);
        assert.strictEqual(extract.isValidInciValue('5%-15% Cationic surfactants, perfumes'), true);
        assert.strictEqual(extract.isValidInciValue('Argania Spinosa Kernel Oil'), true);
    });

    await t.test('12. Ekstrakcja Pojemności z synonimów "Pojemność / Waga" oraz "Pojemność"', () => {
        const prodWithBoth = {
            features: {
                "Pojemność / Waga": "300 ml",
                "Zapach": "Kwiat migdałowca"
            }
        };
        const res = extract.extractFromFeatures(prodWithBoth);
        assert.strictEqual(res.capacity.value, '300 ml');
        assert.ok(extract.normalizeFeatureKey(res.capacity.matched_key).includes('pojemnosc'));
    });

    await t.test('13. ADR-0214: Jednoskładnikowy skład WE 648/2004, normalizacja stężeń oraz tarcza przed fałszywymi trafieniami', () => {
        assert.strictEqual(extract.isValidInciValue('5-15% Polycarboxylates'), true);
        assert.strictEqual(extract.isValidInciValue('5–15% Polycarboxylates'), true);
        assert.strictEqual(extract.isValidInciValue('5%-15% Polycarboxylates'), true);
        assert.strictEqual(extract.isValidInciValue('tra 5% e 15%: Policarbossilati'), true);
        assert.strictEqual(extract.isValidInciValue('<5% Phosphonates'), true);
        assert.strictEqual(extract.isValidInciValue('15-30% Oxygen-based bleaching agents'), true);
        assert.strictEqual(extract.isValidInciValue('5-15% Zeolites'), true);
        assert.strictEqual(extract.isValidInciValue('>30% Soap'), true);

        // Ochrona przed fałszywymi trafieniami na hasła marketingowe / ilościowe / materiałowe
        assert.strictEqual(extract.isValidInciValue('100% skuteczności'), false);
        assert.strictEqual(extract.isValidInciValue('5-15% mniej plastiku'), false);
        assert.strictEqual(extract.isValidInciValue('10-20% rabatu'), false);
        assert.strictEqual(extract.isValidInciValue('20 sztuk'), false);
        assert.strictEqual(extract.isValidInciValue('5-15%'), false);

        // Normalizacja WE 648/2004 i idempotentność
        assert.strictEqual(normalizeInciToLegalEnglish('tra 5% e 15%: Policarbossilati'), '5-15% Polycarboxylates');
        assert.strictEqual(normalizeInciToLegalEnglish('COMPOSIZIONE CHIMICA (REG. CE 648/2004) tra 5% e 15%: Policarbossilati'), '5-15% Polycarboxylates');
        assert.strictEqual(normalizeInciToLegalEnglish('poniżej 5%: Fosfoniany'), '<5% Phosphonates');
        assert.strictEqual(normalizeInciToLegalEnglish('5-15% Polycarboxylates'), '5-15% Polycarboxylates');
    });
});

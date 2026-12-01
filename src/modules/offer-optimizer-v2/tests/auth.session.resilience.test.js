const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const jwt = require('jsonwebtoken');

const authService = require('../../auth/auth.service');
const authController = require('../../auth/auth.controller');
const { createAuthenticateToken, SLIDING_REFRESH_THRESHOLD_SEC } = require('../../../middlewares/auth.middleware');

const TEST_SECRET = 'nexus-unit-test-jwt-secret-key-32bytes';

function createMockRes() {
    const headers = {};
    const res = {
        statusCode: 200,
        body: null,
        headersSent: false,
        headers,
        setHeader(name, value) {
            headers[String(name).toLowerCase()] = value;
        },
        getHeader(name) {
            return headers[String(name).toLowerCase()];
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            this.headersSent = true;
            return this;
        },
        sendStatus(code) {
            this.statusCode = code;
            this.headersSent = true;
            return this;
        }
    };
    return res;
}

test('ADR-0207: auth.service + auth.controller — wystawianie i odświeżanie tokena sesji JWT', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_SECRET;
    try {
        const sampleUser = {
            id: 'user-1',
            name: 'Anna Tester',
            role: 'ADMIN',
            group: 'ZARZĄD',
            department: 'ECOMMERCE',
            color: 'bg-indigo-500'
        };

        const issued = authService.issueUserToken(sampleUser);
        const decoded = jwt.verify(issued, TEST_SECRET);
        assert.equal(decoded.id, 'user-1');
        assert.equal(decoded.role, 'ADMIN');
        assert.equal(decoded.department, 'ECOMMERCE');

        const refreshRes = createMockRes();
        await authController.refresh({ user: sampleUser }, refreshRes);
        assert.equal(refreshRes.statusCode, 200);
        assert.ok(typeof refreshRes.body?.token === 'string' && refreshRes.body.token.length > 20);
        assert.equal(refreshRes.body?.user?.id, 'user-1');
        assert.equal(jwt.verify(refreshRes.body.token, TEST_SECRET).id, 'user-1');

        const unauthRes = createMockRes();
        await authController.refresh({}, unauthRes);
        assert.equal(unauthRes.statusCode, 401);
        assert.equal(unauthRes.body?.authScope, 'NEXUS_SESSION');
        assert.equal(unauthRes.body?.code, 'AUTH_SESSION_REQUIRED');
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
    }
});

test('ADR-0207: auth.middleware — kody błędów NEXUS_SESSION i sliding refresh dla tokena < 12h', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_SECRET;
    try {
        const sampleUser = {
            id: 'user-1',
            name: 'Anna Tester',
            role: 'ADMIN',
            group: 'ZARZĄD',
            department: 'ECOMMERCE',
            color: 'bg-indigo-500'
        };
        const mockPrisma = {
            user: {
                findUnique: async ({ where }) => (where.id === 'user-1' ? sampleUser : null)
            }
        };
        const middleware = createAuthenticateToken({
            prismaClient: mockPrisma,
            getSecret: () => TEST_SECRET,
            issueToken: (user) => authService.issueUserToken(user, { secret: TEST_SECRET, expiresIn: '24h' }),
            slidingThresholdSec: 12 * 3600
        });

        // 1. Brak tokena
        const resMissing = createMockRes();
        let nextCalled = false;
        await middleware({ headers: {}, query: {} }, resMissing, () => { nextCalled = true; });
        assert.equal(nextCalled, false);
        assert.equal(resMissing.statusCode, 401);
        assert.equal(resMissing.body?.authScope, 'NEXUS_SESSION');
        assert.equal(resMissing.body?.code, 'AUTH_TOKEN_MISSING');
        assert.equal(resMissing.getHeader('x-nexus-auth-error'), 'AUTH_TOKEN_MISSING');

        // 2. Token wygasły
        const expiredToken = jwt.sign({ id: 'user-1' }, TEST_SECRET, { expiresIn: -10 });
        const resExpired = createMockRes();
        await middleware({ headers: { authorization: `Bearer ${expiredToken}` }, query: {} }, resExpired, () => { nextCalled = true; });
        assert.equal(resExpired.statusCode, 401);
        assert.equal(resExpired.body?.authScope, 'NEXUS_SESSION');
        assert.equal(resExpired.body?.code, 'AUTH_TOKEN_EXPIRED');
        assert.equal(resExpired.getHeader('x-nexus-auth-error'), 'AUTH_TOKEN_EXPIRED');

        // 3. Zły podpis JWT
        const badSigToken = jwt.sign({ id: 'user-1' }, 'wrong-secret', { expiresIn: '2h' });
        const resInvalid = createMockRes();
        await middleware({ headers: { authorization: `Bearer ${badSigToken}` }, query: {} }, resInvalid, () => { nextCalled = true; });
        assert.equal(resInvalid.statusCode, 401);
        assert.equal(resInvalid.body?.code, 'AUTH_TOKEN_INVALID');
        assert.equal(resInvalid.getHeader('x-nexus-auth-error'), 'AUTH_TOKEN_INVALID');

        // 4. Użytkownik nie istnieje w DB
        const ghostToken = jwt.sign({ id: 'deleted-user' }, TEST_SECRET, { expiresIn: '2h' });
        const resGhost = createMockRes();
        await middleware({ headers: { authorization: `Bearer ${ghostToken}` }, query: {} }, resGhost, () => { nextCalled = true; });
        assert.equal(resGhost.statusCode, 401);
        assert.equal(resGhost.body?.code, 'AUTH_USER_NOT_FOUND');

        // 5. Sliding refresh: zostało 2h (< 12h) -> przechodzi i dostaje nagłówek X-Nexus-Refreshed-Token
        const agingToken = jwt.sign({ id: 'user-1' }, TEST_SECRET, { expiresIn: '2h' });
        const agingDecoded = jwt.decode(agingToken);
        const reqAging = { headers: { authorization: `Bearer ${agingToken}` }, query: {} };
        const resAging = createMockRes();
        let agingNext = false;
        await middleware(reqAging, resAging, () => { agingNext = true; });
        assert.equal(agingNext, true);
        assert.equal(reqAging.user.id, 'user-1');
        const refreshedHdr = resAging.getHeader('x-nexus-refreshed-token');
        assert.ok(typeof refreshedHdr === 'string' && refreshedHdr.length > 20);
        const refreshedDecoded = jwt.verify(refreshedHdr, TEST_SECRET);
        assert.ok(refreshedDecoded.exp > agingDecoded.exp, 'Nowy token z sliding refresh ma późniejsze wygaśnięcie');

        // 6. Świeży token (24h > 12h) -> brak niepotrzebnej rotacji
        const freshToken = jwt.sign({ id: 'user-1' }, TEST_SECRET, { expiresIn: '24h' });
        const resFresh = createMockRes();
        let freshNext = false;
        await middleware({ headers: { authorization: `Bearer ${freshToken}` }, query: {} }, resFresh, () => { freshNext = true; });
        assert.equal(freshNext, true);
        assert.equal(resFresh.getHeader('x-nexus-refreshed-token'), undefined);
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
    }
});

test('ADR-0207: frontend authSession.js — izolacja zakresu 401 i proaktywne odświeżanie JWT', async () => {
    const moduleUrl = pathToFileURL(
        path.resolve(__dirname, '../../../../frontend/src/utils/authSession.js')
    ).href;
    const authSession = await import(moduleUrl);

    // 1. Prawdziwe 401 sesji ERP muszą wyzwolić wylogowanie
    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/products' },
        response: { status: 401, data: { authScope: 'NEXUS_SESSION', code: 'AUTH_TOKEN_EXPIRED', error: 'Sesja wygasła' }, headers: {} }
    }), true);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/chat/unread' },
        response: { status: 401, data: {}, headers: { 'x-nexus-auth-error': 'AUTH_TOKEN_INVALID' } }
    }), true);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/tasks' },
        response: { status: 401, data: { error: 'Nieprawidłowy token' }, headers: {} }
    }), true);

    // 2. Błędy 401 z zewnętrznych integracji (Allegro / Von Halsky) oraz login NIE wylogowują z ERP
    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/offer-optimizer/validate-allegro-params-export' },
        response: { status: 401, data: { authScope: 'EXTERNAL_INTEGRATION', code: 'ALLEGRO_USER_AUTH_REQUIRED', error: 'Brak autoryzacji konta Allegro' }, headers: {} }
    }), false);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/offer-optimizer/allegro-offers/search' },
        response: { status: 401, data: { error: 'Brak autoryzacji konta sprzedawcy Allegro' }, headers: {} }
    }), false);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/vonhalsky/offers/search' },
        response: { status: 401, data: { error: 'Token Von Halsky wygasł' }, headers: {} }
    }), false);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/auth/login' },
        response: { status: 401, data: { error: 'Nieprawidłowe dane logowania' }, headers: {} }
    }), false);

    assert.equal(authSession.isNexusSessionAuthError({
        config: { url: '/api/products' },
        response: { status: 500, data: { error: 'Server error' }, headers: {} }
    }), false);

    // 3. Sprawdzanie progu odświeżania JWT (< 24h)
    const nowSec = Math.floor(Date.now() / 1000);
    const tok2h = jwt.sign({ id: 'u1', exp: nowSec + (2 * 3600) }, TEST_SECRET);
    const tok10h = jwt.sign({ id: 'u1', exp: nowSec + (10 * 3600) }, TEST_SECRET);
    const tok36h = jwt.sign({ id: 'u1', exp: nowSec + (36 * 3600) }, TEST_SECRET);
    const tokExpired = jwt.sign({ id: 'u1', exp: nowSec - 30 }, TEST_SECRET);

    assert.equal(authSession.shouldProactivelyRefreshToken(tok2h, nowSec * 1000), true);
    assert.equal(authSession.shouldProactivelyRefreshToken(tok10h, nowSec * 1000), true);
    assert.equal(authSession.shouldProactivelyRefreshToken(tok36h, nowSec * 1000), false);
    assert.equal(authSession.shouldProactivelyRefreshToken(tokExpired, nowSec * 1000), false);
    assert.equal(authSession.isTokenAlreadyExpired(tokExpired, nowSec * 1000), true);
    assert.equal(authSession.isTokenAlreadyExpired(tok2h, nowSec * 1000), false);

    // 4. Priorytet aps_token nad legacy token
    const mockStorage = {
        getItem: (k) => (k === 'aps_token' ? 'active-aps-jwt' : (k === 'token' ? 'stale-legacy-jwt' : null))
    };
    assert.equal(authSession.getActiveAuthToken(mockStorage), 'active-aps-jwt');
});

test('ADR-0208: 7d TTL, 3d sliding refresh, startup expiry guard, czyszczenie legacy token i ochrona przed spóźnionym 401', async () => {
    const prevSecret = process.env.JWT_SECRET;
    const prevExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_SECRET;
    delete process.env.JWT_EXPIRES_IN;

    try {
        const sampleUser = {
            id: 'user-208',
            name: 'Jan Weekendowy',
            role: 'ADMIN',
            group: 'ZARZĄD',
            department: 'ECOMMERCE',
            color: 'bg-indigo-500'
        };

        // 1. Domyślny TTL 7d
        assert.equal(authService.DEFAULT_JWT_EXPIRES_IN, '7d');
        const issuedDefault = authService.issueUserToken(sampleUser);
        const decodedDefault = jwt.verify(issuedDefault, TEST_SECRET);
        assert.equal(decodedDefault.exp - decodedDefault.iat, 7 * 24 * 3600);

        // 2. Domyślny próg sliding refresh 3d w createAuthenticateToken
        if (!process.env.JWT_SLIDING_REFRESH_THRESHOLD_SEC) {
            assert.equal(SLIDING_REFRESH_THRESHOLD_SEC, 3 * 24 * 3600);
        }
        const mockPrisma = {
            user: {
                findUnique: async ({ where }) => (where.id === 'user-208' ? sampleUser : null)
            }
        };
        const defaultThresholdMiddleware = createAuthenticateToken({
            prismaClient: mockPrisma,
            getSecret: () => TEST_SECRET,
            issueToken: (user) => authService.issueUserToken(user, { secret: TEST_SECRET })
        });

        // 2d pozostałe (< 3d) -> rotuje token
        const tok2d = jwt.sign({ id: 'user-208' }, TEST_SECRET, { expiresIn: '2d' });
        const res2d = createMockRes();
        let next2d = false;
        await defaultThresholdMiddleware({ headers: { authorization: `Bearer ${tok2d}` }, query: {} }, res2d, () => { next2d = true; });
        assert.equal(next2d, true);
        const refreshed2d = res2d.getHeader('x-nexus-refreshed-token');
        assert.ok(typeof refreshed2d === 'string' && refreshed2d.length > 20);

        // 5d pozostałe (> 3d) -> brak rotacji
        const tok5d = jwt.sign({ id: 'user-208' }, TEST_SECRET, { expiresIn: '5d' });
        const res5d = createMockRes();
        let next5d = false;
        await defaultThresholdMiddleware({ headers: { authorization: `Bearer ${tok5d}` }, query: {} }, res5d, () => { next5d = true; });
        assert.equal(next5d, true);
        assert.equal(res5d.getHeader('x-nexus-refreshed-token'), undefined);

        // 3. Frontend authSession — okno 24h, startup expiry guard, czyszczenie legacy tokena i stale 401
        const moduleUrl = pathToFileURL(
            path.resolve(__dirname, '../../../../frontend/src/utils/authSession.js')
        ).href;
        const authSession = await import(moduleUrl);

        assert.equal(authSession.PROACTIVE_REFRESH_WINDOW_MS, 24 * 60 * 60 * 1000);
        const nowSec = Math.floor(Date.now() / 1000);
        const tok12h = jwt.sign({ id: 'u1', exp: nowSec + (12 * 3600) }, TEST_SECRET);
        const tok36h = jwt.sign({ id: 'u1', exp: nowSec + (36 * 3600) }, TEST_SECRET);
        const tokExpired = jwt.sign({ id: 'u1', exp: nowSec - 60 }, TEST_SECRET);
        assert.equal(authSession.shouldProactivelyRefreshToken(tok12h, nowSec * 1000), true);
        assert.equal(authSession.shouldProactivelyRefreshToken(tok36h, nowSec * 1000), false);

        const makeMemoryStorage = (initial = {}) => {
            const map = new Map(Object.entries(initial));
            return {
                getItem: (k) => (map.has(k) ? map.get(k) : null),
                setItem: (k, v) => map.set(k, String(v)),
                removeItem: (k) => map.delete(k),
                _map: map
            };
        };

        // 4a. Przeterminowany aps_token na starcie -> zwraca null, czyści aps_token/token/aps_user, ZACHOWUJE aps_editing_product
        const expiredStore = makeMemoryStorage({
            aps_token: tokExpired,
            token: 'legacy-token-to-purge',
            aps_user: JSON.stringify({ id: 'user-208' }),
            aps_editing_product: 'prod-123'
        });
        assert.equal(authSession.getValidStartupAuthToken(expiredStore, nowSec * 1000), null);
        assert.equal(expiredStore.getItem('aps_token'), null);
        assert.equal(expiredStore.getItem('token'), null);
        assert.equal(expiredStore.getItem('aps_user'), null);
        assert.equal(expiredStore.getItem('aps_editing_product'), 'prod-123');

        // 4b. Ważny aps_token + stary token -> zwraca aps_token i usuwa legacy token
        const validStoreWithLegacy = makeMemoryStorage({
            aps_token: tok36h,
            token: 'stale-legacy-token'
        });
        assert.equal(authSession.getValidStartupAuthToken(validStoreWithLegacy, nowSec * 1000), tok36h);
        assert.equal(validStoreWithLegacy.getItem('aps_token'), tok36h);
        assert.equal(validStoreWithLegacy.getItem('token'), null);

        // 4c. Ważny legacy token bez aps_token -> migruje do aps_token i usuwa token
        const legacyOnlyStore = makeMemoryStorage({
            token: tok36h
        });
        assert.equal(authSession.getValidStartupAuthToken(legacyOnlyStore, nowSec * 1000), tok36h);
        assert.equal(legacyOnlyStore.getItem('aps_token'), tok36h);
        assert.equal(legacyOnlyStore.getItem('token'), null);

        // 5. clearStoredAuthTokens czyści oba klucze
        const clearStore = makeMemoryStorage({
            aps_token: tok36h,
            token: 'legacy-tok'
        });
        authSession.clearStoredAuthTokens(clearStore);
        assert.equal(authSession.getActiveAuthToken(clearStore), null);
        assert.equal(clearStore.getItem('aps_token'), null);
        assert.equal(clearStore.getItem('token'), null);

        // 6. extractBearerTokenFromHeaders i isStaleTokenAuthError
        assert.equal(authSession.extractBearerTokenFromHeaders({ Authorization: 'Bearer old-tok' }), 'old-tok');
        assert.equal(authSession.extractBearerTokenFromHeaders({ authorization: 'Bearer old-tok' }), 'old-tok');
        assert.equal(authSession.extractBearerTokenFromHeaders({
            get: (key) => (key === 'Authorization' ? 'Bearer axios-hdr-tok' : null)
        }), 'axios-hdr-tok');
        assert.equal(authSession.extractBearerTokenFromHeaders({}), null);

        assert.equal(authSession.isStaleTokenAuthError({
            config: { headers: { Authorization: 'Bearer old-tok' } }
        }, 'new-tok'), true);
        assert.equal(authSession.isStaleTokenAuthError({
            config: { headers: { get: (k) => (k === 'Authorization' ? 'Bearer old-tok' : null) } }
        }, 'new-tok'), true);
        assert.equal(authSession.isStaleTokenAuthError({
            config: { headers: { Authorization: 'Bearer new-tok' } }
        }, 'new-tok'), false);
        assert.equal(authSession.isStaleTokenAuthError({
            config: { headers: {} }
        }, 'new-tok'), false);
        assert.equal(authSession.isStaleTokenAuthError({
            config: { headers: { Authorization: 'Bearer old-tok' } }
        }, null), false);
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
        if (prevExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
        else process.env.JWT_EXPIRES_IN = prevExpiresIn;
    }
});

test('ADR-0209: sanityzacja JWT_EXPIRES_IN (string numeryczny -> sekundy, podłoga 12h) i inspectJwtClaims', async () => {
    const prevSecret = process.env.JWT_SECRET;
    const prevExpiresIn = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = TEST_SECRET;

    try {
        // 1. parseJwtExpiresInToSeconds
        assert.equal(authService.parseJwtExpiresInToSeconds('86400'), 86400);
        assert.equal(authService.parseJwtExpiresInToSeconds('604800'), 604800);
        assert.equal(authService.parseJwtExpiresInToSeconds('24h'), 86400);
        assert.equal(authService.parseJwtExpiresInToSeconds('7d'), 604800);
        assert.equal(authService.parseJwtExpiresInToSeconds('3600'), 3600);
        assert.equal(authService.parseJwtExpiresInToSeconds('invalid'), null);
        assert.equal(authService.parseJwtExpiresInToSeconds('-5'), null);

        const sampleUser = {
            id: 'user-209',
            name: 'Piotr TTL',
            role: 'ADMIN',
            group: 'ZARZĄD',
            department: 'ECOMMERCE',
            color: 'bg-indigo-500'
        };

        // 2. resolveSafeJwtExpiresIn + issueUserToken z różnymi process.env.JWT_EXPIRES_IN
        process.env.JWT_EXPIRES_IN = '86400';
        const d86400 = jwt.verify(authService.issueUserToken(sampleUser), TEST_SECRET);
        assert.equal(d86400.exp - d86400.iat, 86400);

        process.env.JWT_EXPIRES_IN = '604800';
        const d604800 = jwt.verify(authService.issueUserToken(sampleUser), TEST_SECRET);
        assert.equal(d604800.exp - d604800.iat, 604800);

        for (const shortOrBad of ['3600', '24', '15m', 'garbage']) {
            process.env.JWT_EXPIRES_IN = shortOrBad;
            assert.equal(authService.resolveSafeJwtExpiresIn(shortOrBad), '7d');
            const dFallback = jwt.verify(authService.issueUserToken(sampleUser), TEST_SECRET);
            assert.equal(dFallback.exp - dFallback.iat, 604800, `Expected 7d fallback for JWT_EXPIRES_IN=${shortOrBad}`);
        }

        process.env.JWT_EXPIRES_IN = '24h';
        const d24h = jwt.verify(authService.issueUserToken(sampleUser), TEST_SECRET);
        assert.equal(d24h.exp - d24h.iat, 86400);

        // Jawne options.expiresIn nadal respektowane
        const dExplicit = jwt.verify(authService.issueUserToken(sampleUser, { secret: TEST_SECRET, expiresIn: '2h' }), TEST_SECRET);
        assert.equal(dExplicit.exp - dExplicit.iat, 7200);

        // 3. Frontend inspectJwtClaims
        const moduleUrl = pathToFileURL(
            path.resolve(__dirname, '../../../../frontend/src/utils/authSession.js')
        ).href;
        const authSession = await import(moduleUrl);

        const nowSec = Math.floor(Date.now() / 1000);
        const tok = jwt.sign({ id: 'u209', iat: nowSec - 100, exp: nowSec + 3500 }, TEST_SECRET);
        const claims = authSession.inspectJwtClaims(tok, nowSec * 1000);
        assert.deepEqual(claims, {
            iatSec: nowSec - 100,
            expSec: nowSec + 3500,
            ttlSec: 3600,
            remainingSec: 3500
        });
        assert.equal(authSession.inspectJwtClaims('not-a-jwt'), null);
        assert.equal(authSession.inspectJwtClaims(''), null);
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
        if (prevExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
        else process.env.JWT_EXPIRES_IN = prevExpiresIn;
    }
});

test('ADR-0210: monotoniczny strażnik shouldAcceptRefreshedToken oraz no-store/Vary dla API', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_SECRET;

    try {
        const moduleUrl = pathToFileURL(
            path.resolve(__dirname, '../../../../frontend/src/utils/authSession.js')
        ).href;
        const authSession = await import(moduleUrl);

        const nowSec = Math.floor(Date.now() / 1000);
        const nowMs = nowSec * 1000;
        const tok7d = jwt.sign({ id: 'u210', exp: nowSec + (7 * 24 * 3600) }, TEST_SECRET);
        const tok2d = jwt.sign({ id: 'u210', exp: nowSec + (2 * 24 * 3600) }, TEST_SECRET);
        const tok2h = jwt.sign({ id: 'u210', exp: nowSec + (2 * 3600) }, TEST_SECRET);
        const tokSameExpOtherSig = jwt.sign({ id: 'u210', nonce: 2, exp: nowSec + (7 * 24 * 3600) }, TEST_SECRET);
        const tokCachedExpired = jwt.sign({ id: 'u210', exp: nowSec - 71646 }, TEST_SECRET);

        // 1. Odrzucanie wygasłego/starszego/równego/niepoprawnego tokena oraz akceptacja nowszego
        assert.equal(authSession.shouldAcceptRefreshedToken(tokCachedExpired, tok7d, nowMs), false);
        assert.equal(authSession.shouldAcceptRefreshedToken(tok2h, tok7d, nowMs), false);
        assert.equal(authSession.shouldAcceptRefreshedToken(tokSameExpOtherSig, tok7d, nowMs), false);
        assert.equal(authSession.shouldAcceptRefreshedToken(tok7d, tok7d, nowMs), false);
        assert.equal(authSession.shouldAcceptRefreshedToken('invalid.jwt.payload', tok7d, nowMs), false);
        assert.equal(authSession.shouldAcceptRefreshedToken(tok7d, tok2d, nowMs), true);

        // 2. Nagłówki Cache-Control: no-store + Vary: Authorization w createAuthenticateToken
        const sampleUser = {
            id: 'user-210',
            name: 'Anna Cache',
            role: 'ADMIN',
            group: 'ZARZĄD',
            department: 'ECOMMERCE',
            color: 'bg-indigo-500'
        };
        const mockPrisma = {
            user: {
                findUnique: async ({ where }) => (where.id === 'user-210' ? sampleUser : null)
            }
        };
        const middleware = createAuthenticateToken({
            prismaClient: mockPrisma,
            getSecret: () => TEST_SECRET,
            issueToken: (user) => authService.issueUserToken(user, { secret: TEST_SECRET })
        });

        const validTok = jwt.sign({ id: 'user-210' }, TEST_SECRET, { expiresIn: '5d' });
        const resApi = createMockRes();
        resApi.setHeader('Vary', 'Origin');
        let nextApi = false;
        await middleware({ headers: { authorization: `Bearer ${validTok}` }, query: {} }, resApi, () => { nextApi = true; });
        assert.equal(nextApi, true);
        assert.ok(String(resApi.getHeader('cache-control') || '').includes('no-store'));
        assert.equal(resApi.getHeader('pragma'), 'no-cache');
        assert.equal(resApi.getHeader('expires'), '0');
        assert.equal(resApi.getHeader('vary'), 'Origin, Authorization');

        // Żądanie obrazkowe z query.token (bez Authorization) nie dostaje no-store
        const resImg = createMockRes();
        let nextImg = false;
        await middleware({ headers: {}, query: { token: validTok } }, resImg, () => { nextImg = true; });
        assert.equal(nextImg, true);
        assert.equal(resImg.getHeader('cache-control'), undefined);
    } finally {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
    }
});

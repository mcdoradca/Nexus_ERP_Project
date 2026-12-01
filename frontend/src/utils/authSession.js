export const PROACTIVE_REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export function clearStoredAuthTokens(storage = null) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store || typeof store.removeItem !== 'function') {
        return;
    }
    try {
        store.removeItem('aps_token');
        store.removeItem('token');
    } catch {
        // Ignore storage errors (e.g. restricted contexts)
    }
}

export function getActiveAuthToken(storage = null) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store || typeof store.getItem !== 'function') {
        return null;
    }
    const primary = store.getItem('aps_token');
    if (typeof primary === 'string' && primary.trim()) {
        return primary.trim();
    }
    const fallback = store.getItem('token');
    if (typeof fallback === 'string' && fallback.trim()) {
        return fallback.trim();
    }
    return null;
}

export function getValidStartupAuthToken(storage = null, nowMs = Date.now()) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const tok = getActiveAuthToken(store);
    if (!tok) {
        return null;
    }
    if (isTokenAlreadyExpired(tok, nowMs)) {
        clearStoredAuthTokens(store);
        if (store && typeof store.removeItem === 'function') {
            try {
                store.removeItem('aps_user');
            } catch {
                // Ignore storage errors
            }
        }
        return null;
    }
    try {
        if (store && typeof store.getItem === 'function') {
            const legacyToken = store.getItem('token');
            if (typeof legacyToken === 'string' && legacyToken.trim()) {
                const primaryToken = store.getItem('aps_token');
                if ((!primaryToken || !String(primaryToken).trim()) && typeof store.setItem === 'function') {
                    store.setItem('aps_token', tok);
                }
                if (typeof store.removeItem === 'function') {
                    store.removeItem('token');
                }
            }
        }
    } catch {
        // Ignore storage migration errors
    }
    return tok;
}

function decodeBase64UrlToUtf8(segment = '') {
    const padded = String(segment || '').replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const base64 = padded + '='.repeat(padLen);
    if (typeof globalThis.atob === 'function') {
        const bin = globalThis.atob(base64);
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        return new TextDecoder().decode(bytes);
    }
    if (typeof globalThis.Buffer === 'function') {
        return globalThis.Buffer.from(base64, 'base64').toString('utf8');
    }
    return '';
}

function parseJwtPayload(jwtToken = '') {
    if (typeof jwtToken !== 'string') return null;
    const parts = jwtToken.trim().split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
        const jsonStr = decodeBase64UrlToUtf8(parts[1]);
        if (!jsonStr) return null;
        const payload = JSON.parse(jsonStr);
        return (payload && typeof payload === 'object') ? payload : null;
    } catch {
        return null;
    }
}

export function inspectJwtClaims(jwtToken = '', nowMs = Date.now()) {
    const payload = parseJwtPayload(jwtToken);
    if (!payload) return null;
    const rawIat = Number(payload?.iat);
    const rawExp = Number(payload?.exp);
    const iatSec = Number.isFinite(rawIat) && rawIat > 0 ? rawIat : null;
    const expSec = Number.isFinite(rawExp) && rawExp > 0 ? rawExp : null;
    if (iatSec === null && expSec === null) return null;
    const ttlSec = (iatSec !== null && expSec !== null) ? Math.max(0, expSec - iatSec) : null;
    const remainingSec = expSec !== null ? Math.round(expSec - (nowMs / 1000)) : null;
    return { iatSec, expSec, ttlSec, remainingSec };
}

export function parseJwtExpiryMs(jwtToken = '') {
    const payload = parseJwtPayload(jwtToken);
    if (!payload) return null;
    const expSec = Number(payload?.exp);
    if (!Number.isFinite(expSec) || expSec <= 0) return null;
    return expSec * 1000;
}

export function isTokenAlreadyExpired(jwtToken = '', nowMs = Date.now()) {
    const expMs = parseJwtExpiryMs(jwtToken);
    if (expMs === null) return false;
    return expMs <= nowMs;
}

export function shouldProactivelyRefreshToken(
    jwtToken = '',
    nowMs = Date.now(),
    windowMs = PROACTIVE_REFRESH_WINDOW_MS
) {
    const expMs = parseJwtExpiryMs(jwtToken);
    if (expMs === null || expMs <= nowMs) return false;
    return (expMs - nowMs) <= windowMs;
}

export function shouldAcceptRefreshedToken(candidateToken = '', currentToken = '', nowMs = Date.now()) {
    if (typeof candidateToken !== 'string') return false;
    const cleanCandidate = candidateToken.trim();
    if (cleanCandidate.length <= 20) return false;
    const cleanCurrent = typeof currentToken === 'string' ? currentToken.trim() : '';
    if (cleanCurrent && cleanCandidate === cleanCurrent) return false;

    const candidateExpMs = parseJwtExpiryMs(cleanCandidate);
    if (candidateExpMs === null || candidateExpMs <= nowMs) {
        return false;
    }

    if (cleanCurrent) {
        const currentExpMs = parseJwtExpiryMs(cleanCurrent);
        if (currentExpMs !== null && candidateExpMs <= currentExpMs) {
            return false;
        }
    }
    return true;
}

export function isNexusSessionAuthError(error = null) {
    if (!error || error.response?.status !== 401) {
        return false;
    }
    const url = String(error.config?.url || '');
    if (url.includes('/api/auth/login')) {
        return false;
    }

    const data = error.response?.data;
    const headers = error.response?.headers || {};
    const authErrHeader = headers['x-nexus-auth-error']
        || headers['X-Nexus-Auth-Error']
        || (typeof headers.get === 'function' ? headers.get('x-nexus-auth-error') : null);

    if (data?.authScope === 'NEXUS_SESSION' || Boolean(authErrHeader)) {
        return true;
    }
    if (data?.authScope === 'EXTERNAL_INTEGRATION') {
        return false;
    }
    if (typeof data?.code === 'string' && /^(?:ALLEGRO_|BASELINKER_|VONHALSKY_)/i.test(data.code)) {
        return false;
    }
    if (/\/api\/(?:allegro\/auth|vonhalsky|offer-optimizer\/(?:allegro-offers|validate-allegro-|export-allegro-|vonhalsky|validate-vonhalsky-|export-vonhalsky))/i.test(url)) {
        return false;
    }

    if (typeof data?.code === 'string' && /^AUTH_/i.test(data.code)) {
        return true;
    }
    const errText = typeof data === 'string' ? data : String(data?.error || '');
    return /^(?:Nieprawidłowy token|Użytkownik nie znaleziony|Brak autoryzacji|Brak tokenu autoryzacji|Sesja wygasła|Unauthorized)/i.test(errText.trim());
}

export function extractBearerTokenFromHeaders(headers = null) {
    if (!headers || typeof headers !== 'object') {
        return null;
    }
    const rawAuth = typeof headers.get === 'function'
        ? (headers.get('Authorization') || headers.get('authorization'))
        : (headers.Authorization || headers.authorization);
    if (typeof rawAuth !== 'string') {
        return null;
    }
    const match = rawAuth.trim().match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
        return null;
    }
    const extracted = match[1].trim();
    return extracted || null;
}

export function isStaleTokenAuthError(error = null, currentActiveToken = null) {
    if (typeof currentActiveToken !== 'string' || !currentActiveToken.trim()) {
        return false;
    }
    const sentToken = extractBearerTokenFromHeaders(error?.config?.headers);
    return Boolean(sentToken && sentToken !== currentActiveToken.trim());
}

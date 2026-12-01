const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const prisma = require('../../core/prisma');
const EventBus = require('../../core/EventBus');

const DEFAULT_JWT_EXPIRES_IN = '7d';
const MIN_ENV_JWT_TTL_SEC = 12 * 3600;
const warnedInvalidEnvTtls = new Set();

function getJwtSecret() {
    return process.env.JWT_SECRET;
}

function parseJwtExpiresInToSeconds(rawValue) {
    if (typeof rawValue === 'number') {
        return Number.isFinite(rawValue) && rawValue > 0 ? Math.floor(rawValue) : null;
    }
    if (typeof rawValue !== 'string') {
        return null;
    }
    const clean = rawValue.trim();
    if (!clean) {
        return null;
    }
    if (/^\d+$/.test(clean)) {
        const sec = Number(clean);
        return Number.isFinite(sec) && sec > 0 ? sec : null;
    }
    const match = clean.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
    if (!match) {
        return null;
    }
    const num = Number(match[1]);
    const unit = match[2].toLowerCase();
    let mult = 1;
    if (unit.startsWith('w')) mult = 604800;
    else if (unit.startsWith('d')) mult = 86400;
    else if (unit.startsWith('h')) mult = 3600;
    else if (unit.startsWith('m')) mult = 60;
    const total = Math.floor(num * mult);
    return Number.isFinite(total) && total > 0 ? total : null;
}

function resolveSafeJwtExpiresIn(rawValue) {
    if (rawValue === undefined || rawValue === null || (typeof rawValue === 'string' && !rawValue.trim())) {
        return DEFAULT_JWT_EXPIRES_IN;
    }
    const sec = parseJwtExpiresInToSeconds(rawValue);
    if (!sec || sec < MIN_ENV_JWT_TTL_SEC) {
        const key = String(rawValue);
        if (!warnedInvalidEnvTtls.has(key)) {
            warnedInvalidEnvTtls.add(key);
            console.warn(`[Auth Service] Nieprawidłowe lub zbyt krótkie JWT_EXPIRES_IN="${key}" (obliczony TTL: ${sec ?? 'invalid'}s < ${MIN_ENV_JWT_TTL_SEC}s). Używam domyślnego ${DEFAULT_JWT_EXPIRES_IN}.`);
        }
        return DEFAULT_JWT_EXPIRES_IN;
    }
    if (typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())) {
        return sec;
    }
    return typeof rawValue === 'number' ? sec : rawValue.trim();
}

function getJwtExpiresIn() {
    return resolveSafeJwtExpiresIn(process.env.JWT_EXPIRES_IN);
}

function serializeAuthUser(user) {
    return {
        id: user.id,
        name: user.name,
        role: user.role,
        group: user.group,
        department: user.department,
        color: user.color
    };
}

function issueUserToken(user, options = {}) {
    const secret = options.secret || getJwtSecret();
    const expiresIn = options.expiresIn !== undefined ? options.expiresIn : getJwtExpiresIn();
    return jwt.sign(
        {
            id: user.id,
            role: user.role,
            name: user.name,
            department: user.department,
            group: user.group
        },
        secret,
        { expiresIn }
    );
}

function refreshUserSession(user, options = {}) {
    const expiresIn = options.expiresIn !== undefined ? options.expiresIn : getJwtExpiresIn();
    const token = issueUserToken(user, { ...options, expiresIn });
    return {
        token,
        user: serializeAuthUser(user),
        expiresIn
    };
}

async function loginUser(email, password) {
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
        throw new Error('Nieprawidłowe dane logowania');
    }

    // Dołączamy department i group, aby łatwo sterować uprawnieniami na frontendzie i w middleware
    const token = issueUserToken(user);

    // Rzucamy zdarzenie na szynę
    EventBus.publish('UserLoggedIn', { userId: user.id, email: user.email, timestamp: new Date() });

    return { token, user: serializeAuthUser(user) };
}

module.exports = {
    DEFAULT_JWT_EXPIRES_IN,
    MIN_ENV_JWT_TTL_SEC,
    parseJwtExpiresInToSeconds,
    resolveSafeJwtExpiresIn,
    loginUser,
    issueUserToken,
    refreshUserSession,
    serializeAuthUser,
    getJwtExpiresIn
};
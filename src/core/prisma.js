const { PrismaClient } = require('@prisma/client');

/**
 * Globalny singleton dla Prisma Client.
 * Zapobiega tworzeniu wielu niezależnych pul połączeń do PostgreSQL/Supabase.
 */
const prisma = globalThis.__nexusPrismaSingleton || new PrismaClient();
if (!globalThis.__nexusPrismaSingleton) {
    globalThis.__nexusPrismaSingleton = prisma;
}

module.exports = prisma;

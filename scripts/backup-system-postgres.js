/**
 * ADR-0218: Full PostgreSQL System Backup Script (via @prisma/client)
 *
 * Dumps all `public` schema base tables (including pgvector, enum, jsonb, ARRAY,
 * and TOAST-heavy tables) using safe batched keyset pagination, verifies exact
 * row counts against `COUNT(*)`, exports per-table NDJSON + SQL + schema metadata,
 * and records SHA-256 checksums in `manifest.json`.
 *
 * Usage:
 *   node scripts/backup-system-postgres.js [--out-dir backups/restore-point-20261203] [--root-copy]
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prisma = require('../src/core/prisma');

const TOAST_SMALL_BATCH_TABLES = new Set([
    'Product',
    'KnowledgeDocument',
    'CampaignAsset',
    'SmiPost',
    'AgentCache'
]);

const MEDIUM_BATCH_TABLES = new Set([
    'AnalyticsOrder',
    'AnalyticsImportBatch',
    'AgentQueue',
    'Notification'
]);

function quoteIdent(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}

function getLocalDateTag() {
    const now = new Date();
    const y = String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}${m}${d}`;
}

function parseCliArgs(argv) {
    let outDir = '';
    let rootCopy = false;
    const dateTag = getLocalDateTag();

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--out-dir' && argv[i + 1]) {
            outDir = argv[i + 1];
            i += 1;
        } else if (arg === '--root-copy') {
            rootCopy = true;
        }
    }

    if (!outDir) {
        outDir = path.join('backups', `restore-point-${dateTag}`);
    }

    return {
        outDir: path.resolve(process.cwd(), outDir),
        rootCopy,
        dateTag
    };
}

function buildSelectExpr(col) {
    const q = quoteIdent(col.column_name);
    if (col.udt_name === 'vector' || col.data_type === 'USER-DEFINED' || col.data_type === 'jsonb' || col.data_type === 'json' || String(col.data_type).startsWith('timestamp')) {
        return `${q}::text AS ${q}`;
    }
    if (col.data_type === 'ARRAY') {
        return `to_json(${q})::text AS ${q}`;
    }
    return q;
}

function escapePgExtendedString(str) {
    const s = String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "''")
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        .replace(/\0/g, '');
    return `E'${s}'`;
}

function toSqlLiteral(val, col) {
    if (val === null || val === undefined) {
        return 'NULL';
    }

    const dataType = String(col.data_type || '');
    const udtName = String(col.udt_name || '');

    if (udtName === 'vector') {
        return `${escapePgExtendedString(val)}::vector`;
    }
    if (dataType === 'USER-DEFINED') {
        return `${escapePgExtendedString(val)}::public.${quoteIdent(udtName)}`;
    }
    if (dataType === 'jsonb' || dataType === 'json') {
        return `${escapePgExtendedString(val)}::${dataType}`;
    }
    if (dataType === 'ARRAY') {
        const baseType = udtName.startsWith('_') ? udtName.slice(1) : 'text';
        let parsed = [];
        try {
            parsed = Array.isArray(val) ? val : JSON.parse(String(val));
        } catch (_err) {
            parsed = [];
        }
        if (!Array.isArray(parsed) || parsed.length === 0) {
            return `ARRAY[]::${baseType}[]`;
        }
        const items = parsed.map(item => (item === null || item === undefined ? 'NULL' : escapePgExtendedString(String(item))));
        return `ARRAY[${items.join(', ')}]::${baseType}[]`;
    }
    if (dataType.startsWith('timestamp')) {
        const castType = dataType === 'timestamp with time zone' ? 'timestamptz' : 'timestamp';
        return `${escapePgExtendedString(val)}::${castType}`;
    }
    if (dataType === 'boolean' || udtName === 'bool') {
        return val ? 'TRUE' : 'FALSE';
    }
    if (dataType === 'integer' || dataType === 'bigint' || dataType === 'smallint' || udtName === 'int4' || udtName === 'int8') {
        const n = Number(val);
        return Number.isFinite(n) ? String(Math.trunc(n)) : 'NULL';
    }
    if (dataType === 'double precision' || dataType === 'real' || dataType === 'numeric' || udtName === 'float8' || udtName === 'float4') {
        const s = String(val).trim();
        if (s === 'NaN' || s === 'Infinity' || s === '-Infinity') {
            return `'${s}'::double precision`;
        }
        const n = Number(val);
        return Number.isFinite(n) ? String(n) : 'NULL';
    }

    return escapePgExtendedString(String(val));
}

function writeChunkAsync(stream, chunk) {
    return new Promise((resolve, reject) => {
        const ok = stream.write(chunk, 'utf8', (err) => {
            if (err) reject(err);
        });
        if (ok) {
            resolve();
        } else {
            stream.once('drain', resolve);
        }
    });
}

function closeStreamAsync(stream) {
    return new Promise((resolve, reject) => {
        stream.once('error', reject);
        stream.end(() => resolve());
    });
}

function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const rs = fs.createReadStream(filePath);
        rs.on('error', reject);
        rs.on('data', chunk => hash.update(chunk));
        rs.on('end', () => resolve(hash.digest('hex')));
    });
}

function getBatchSize(tableName) {
    if (TOAST_SMALL_BATCH_TABLES.has(tableName)) return 20;
    if (MEDIUM_BATCH_TABLES.has(tableName)) return 100;
    return 500;
}

async function main() {
    const { outDir, rootCopy, dateTag } = parseCliArgs(process.argv.slice(2));
    const tablesDir = path.join(outDir, 'tables');
    fs.mkdirSync(tablesDir, { recursive: true });

    const sqlFileName = `db_backup_${dateTag}.sql`;
    const sqlPath = path.join(outDir, sqlFileName);
    const sqlStream = fs.createWriteStream(sqlPath, { encoding: 'utf8' });

    const startedAt = new Date().toISOString();
    let totalExpectedRows = 0;
    let totalDumpedRows = 0;
    const tableStats = [];

    try {
        const dbMetaRows = await prisma.$queryRawUnsafe(`
            SELECT current_database() AS db, version() AS version, current_schema() AS schema
        `);
        const dbMeta = dbMetaRows[0] || {};

        const tableRows = await prisma.$queryRawUnsafe(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
            ORDER BY table_name ASC
        `);

        const columnRows = await prisma.$queryRawUnsafe(`
            SELECT table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default
            FROM information_schema.columns
            WHERE table_schema = 'public'
            ORDER BY table_name ASC, ordinal_position ASC
        `);

        const pkRows = await prisma.$queryRawUnsafe(`
            SELECT tc.table_name, kcu.column_name, kcu.ordinal_position
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
              ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
            WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'
            ORDER BY tc.table_name ASC, kcu.ordinal_position ASC
        `);

        const enumRows = await prisma.$queryRawUnsafe(`
            SELECT t.typname AS enum_name, e.enumlabel AS enum_value, e.enumsortorder
            FROM pg_type t
            JOIN pg_enum e ON t.oid = e.enumtypid
            JOIN pg_namespace n ON t.typnamespace = n.oid
            WHERE n.nspname = 'public'
            ORDER BY t.typname ASC, e.enumsortorder ASC
        `);

        const indexRows = await prisma.$queryRawUnsafe(`
            SELECT tablename, indexname, indexdef
            FROM pg_indexes
            WHERE schemaname = 'public'
            ORDER BY tablename ASC, indexname ASC
        `);

        const sequenceRows = await prisma.$queryRawUnsafe(`
            SELECT schemaname, sequencename, last_value
            FROM pg_sequences
            WHERE schemaname = 'public'
            ORDER BY sequencename ASC
        `);

        const columnsByTable = new Map();
        for (const col of columnRows) {
            if (!columnsByTable.has(col.table_name)) columnsByTable.set(col.table_name, []);
            columnsByTable.get(col.table_name).push(col);
        }

        const pkByTable = new Map();
        for (const pk of pkRows) {
            if (!pkByTable.has(pk.table_name)) pkByTable.set(pk.table_name, []);
            pkByTable.get(pk.table_name).push(pk.column_name);
        }

        const schemaSnapshotPath = path.join(outDir, 'schema_snapshot.json');
        fs.writeFileSync(
            schemaSnapshotPath,
            JSON.stringify(
                {
                    capturedAt: startedAt,
                    database: dbMeta,
                    tables: tableRows.map(t => ({
                        tableName: t.table_name,
                        primaryKey: pkByTable.get(t.table_name) || [],
                        columns: columnsByTable.get(t.table_name) || []
                    })),
                    enums: enumRows,
                    indexes: indexRows,
                    sequences: sequenceRows
                },
                (_, v) => (typeof v === 'bigint' ? v.toString() : v),
                2
            ),
            'utf8'
        );

        await writeChunkAsync(sqlStream, [
            `-- ============================================================================`,
            `-- Nexus ERP Project - Full PostgreSQL Data Backup (ADR-0218)`,
            `-- Generated At: ${startedAt}`,
            `-- Database: ${dbMeta.db || 'unknown'} | Engine: ${dbMeta.version || 'PostgreSQL'}`,
            `-- Tables: ${tableRows.length}`,
            `-- Mode: Idempotent INSERT ... ON CONFLICT DO NOTHING with replica triggers`,
            `-- ============================================================================`,
            `BEGIN;`,
            `SET statement_timeout = 0;`,
            `SET client_encoding = 'UTF8';`,
            `SET standard_conforming_strings = on;`,
            `SET session_replication_role = 'replica';`,
            ''
        ].join('\n'));

        console.log(`[Backup] Rozpoczęto zrzut ${tableRows.length} tabel schematu public...`);

        for (const t of tableRows) {
            const tableName = t.table_name;
            const cols = columnsByTable.get(tableName) || [];
            const pkCols = pkByTable.get(tableName) || [];
            const qTable = `public.${quoteIdent(tableName)}`;
            const countRes = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS cnt FROM ${qTable}`);
            const expectedCount = Number(countRes?.[0]?.cnt || 0);
            totalExpectedRows += expectedCount;

            const ndjsonPath = path.join(tablesDir, `${tableName}.ndjson`);
            const ndjsonStream = fs.createWriteStream(ndjsonPath, { encoding: 'utf8' });

            await writeChunkAsync(sqlStream, `\n-- Table: ${tableName} (expected rows: ${expectedCount})\n`);

            let dumpedCount = 0;
            if (expectedCount > 0 && cols.length > 0) {
                const selectList = cols.map(buildSelectExpr).join(', ');
                const colNamesSql = cols.map(c => quoteIdent(c.column_name)).join(', ');
                const batchSize = getBatchSize(tableName);

                if (pkCols.length === 1) {
                    const pkName = pkCols[0];
                    const qPk = quoteIdent(pkName);
                    let lastPk = null;
                    while (true) {
                        const rows = lastPk === null
                            ? await prisma.$queryRawUnsafe(`SELECT ${selectList} FROM ${qTable} ORDER BY ${qPk} ASC LIMIT ${batchSize}`)
                            : await prisma.$queryRawUnsafe(`SELECT ${selectList} FROM ${qTable} WHERE ${qPk} > $1 ORDER BY ${qPk} ASC LIMIT ${batchSize}`, lastPk);
                        if (!Array.isArray(rows) || rows.length === 0) break;

                        let sqlChunk = '';
                        let ndjsonChunk = '';
                        for (const row of rows) {
                            const valuesSql = cols.map(c => toSqlLiteral(row[c.column_name], c)).join(', ');
                            sqlChunk += `INSERT INTO ${qTable} (${colNamesSql}) VALUES (${valuesSql}) ON CONFLICT DO NOTHING;\n`;
                            ndjsonChunk += `${JSON.stringify(row)}\n`;
                            dumpedCount += 1;
                            lastPk = row[pkName];
                        }
                        await writeChunkAsync(sqlStream, sqlChunk);
                        await writeChunkAsync(ndjsonStream, ndjsonChunk);
                        if (rows.length < batchSize) break;
                    }
                } else {
                    const orderSql = pkCols.length > 0
                        ? pkCols.map(k => `${quoteIdent(k)} ASC`).join(', ')
                        : `${quoteIdent(cols[0].column_name)} ASC`;
                    let offset = 0;
                    while (true) {
                        const rows = await prisma.$queryRawUnsafe(`SELECT ${selectList} FROM ${qTable} ORDER BY ${orderSql} LIMIT ${batchSize} OFFSET ${offset}`);
                        if (!Array.isArray(rows) || rows.length === 0) break;

                        let sqlChunk = '';
                        let ndjsonChunk = '';
                        for (const row of rows) {
                            const valuesSql = cols.map(c => toSqlLiteral(row[c.column_name], c)).join(', ');
                            sqlChunk += `INSERT INTO ${qTable} (${colNamesSql}) VALUES (${valuesSql}) ON CONFLICT DO NOTHING;\n`;
                            ndjsonChunk += `${JSON.stringify(row)}\n`;
                            dumpedCount += 1;
                        }
                        await writeChunkAsync(sqlStream, sqlChunk);
                        await writeChunkAsync(ndjsonStream, ndjsonChunk);
                        offset += rows.length;
                        if (rows.length < batchSize) break;
                    }
                }
            }

            await closeStreamAsync(ndjsonStream);
            const ndjsonSha256 = await computeFileSha256(ndjsonPath);

            if (dumpedCount !== expectedCount) {
                throw new Error(`Row count mismatch on table ${tableName}: expected ${expectedCount}, dumped ${dumpedCount}`);
            }

            totalDumpedRows += dumpedCount;
            tableStats.push({
                tableName,
                expectedCount,
                dumpedCount,
                ndjsonFile: path.relative(outDir, ndjsonPath).replace(/\\/g, '/'),
                ndjsonSha256
            });

            if (expectedCount > 0) {
                console.log(`[Backup]   ${tableName}: ${dumpedCount}/${expectedCount} OK`);
            }
        }

        if (Array.isArray(sequenceRows) && sequenceRows.length > 0) {
            await writeChunkAsync(sqlStream, '\n-- Sequences\n');
            for (const seq of sequenceRows) {
                if (seq.last_value !== null && seq.last_value !== undefined) {
                    const seqName = `${seq.schemaname}.${quoteIdent(seq.sequencename)}`;
                    await writeChunkAsync(sqlStream, `SELECT pg_catalog.setval(${escapePgExtendedString(seqName)}, ${Number(seq.last_value)}, true);\n`);
                }
            }
        }

        await writeChunkAsync(sqlStream, `\nSET session_replication_role = 'origin';\nCOMMIT;\n`);
        await closeStreamAsync(sqlStream);

        const sqlSha256 = await computeFileSha256(sqlPath);
        const sqlBytes = fs.statSync(sqlPath).size;

        let rootCopyPath = null;
        if (rootCopy) {
            rootCopyPath = path.resolve(process.cwd(), sqlFileName);
            fs.copyFileSync(sqlPath, rootCopyPath);
        }

        const finishedAt = new Date().toISOString();
        const manifest = {
            adr: 'ADR-0218',
            startedAt,
            finishedAt,
            database: dbMeta,
            tablesCount: tableRows.length,
            totalExpectedRows,
            totalDumpedRows,
            integrityVerified: totalExpectedRows === totalDumpedRows,
            sqlDump: {
                file: sqlFileName,
                bytes: sqlBytes,
                sha256: sqlSha256
            },
            tables: tableStats
        };

        const manifestPath = path.join(outDir, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

        console.log(`[Backup] ZAKOŃCZONO POMYŚLNIE: tabele=${tableRows.length}, wiersze=${totalDumpedRows}/${totalExpectedRows}, SQL=${sqlBytes} B, SHA256=${sqlSha256}`);
        if (rootCopyPath) {
            console.log(`[Backup] Zapisano kopię główną: ${rootCopyPath}`);
        }
    } finally {
        await prisma.$disconnect();
    }
}

main().catch((err) => {
    console.error('[Backup BŁĄD KRYTYCZNY]', err?.stack || err?.message || err);
    process.exit(1);
});

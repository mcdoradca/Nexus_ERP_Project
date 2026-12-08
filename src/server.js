require('dotenv').config();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { logger } = require('./utils/logger');
const { resolveBaseLinkerToken, encryptSecret, testBaseLinkerToken } = require('./utils/secretVault');
const { trimOrNull, parseLocaleFloat, parseLocaleInt, resolveProductByIdOrEan } = require('./utils/productLookup');
const { resolveWorkspaceContext } = require('./middlewares/workspace.middleware');
const workspaceService = require('./services/workspace.service');
const { normalizeNumericFeaturesForAllegroSchema } = require('./modules/offer-optimizer-v2/services/allegro-param-automapper.service');
const { mergeFeaturesWithLabelPrecedence } = require('./modules/offer-optimizer-v2/services/label-truth.helpers');
const {
    LIGHT_PRODUCT_MUTATION_SELECT,
    preserveExistingLabelImagesInFeatures,
    hydrateCatalogThumbnailsForProducts,
    invalidateCatalogThumbCache,
    cleanupProductPipelineArtifacts
} = require('./utils/productPayloadGuard');

async function normalizeFeaturesAgainstCategoryId(features, categoryId, productName = '') {
    if (!features || typeof features !== 'object' || Array.isArray(features) || !categoryId) {
        return features;
    }
    try {
        const category = await prisma.marketplaceCategory.findUnique({
            where: { id: String(categoryId).trim() },
            select: { parameters: true }
        });
        if (!category || !Array.isArray(category.parameters) || category.parameters.length === 0) {
            return features;
        }
        const normRes = normalizeNumericFeaturesForAllegroSchema(features, category.parameters, {
            productName,
            visionFeatures: features
        });
        return normRes.features;
    } catch (err) {
        console.warn(`[normalizeFeaturesAgainstCategoryId] Ostrzeżenie normalizacji dla kategorii ${categoryId}:`, err.message);
        return features;
    }
}

// Globalna Tarcza Ochronna Procesu Node.js (Zasada Nieśmiertelnego Serwera)
let _serverInstance = null;
process.on('uncaughtException', (err) => {
    logger.error('KRYTYCZNY BŁĄD PROCESU (Uncaught Exception):', err);
    if (err.code === 'EADDRINUSE') {
        console.error('[KRYTYCZNE] Port jest zablokowany (EADDRINUSE). Wymuszam twarde zamknięcie procesu, aby zapobiec powstawaniu zombie procesów w tle na Windowsie.');
        process.exit(1);
    } else {
        console.error('[KRYTYCZNE] Zamykanie serwera po błędzie krytycznym (Graceful Shutdown)...');
        if (_serverInstance) {
            _serverInstance.close(() => process.exit(1));
            setTimeout(() => process.exit(1), 3000); // Twarde wejście jeśli hang-up
        } else {
            setTimeout(() => process.exit(1), 500);
        }
    }
});
process.on('unhandledRejection', (reason, promise) => {
    logger.error('NIEWYŁAPANA OBIETNICA (Unhandled Rejection) at:', { promise, reason });
});
const express = require('express');
const http = require('http');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const prisma = require('./core/prisma');
const cron = require('node-cron');

const app = express();
app.set('etag', false);
const server = http.createServer(app);
_serverInstance = server;
const socketService = require('./core/socket');
const io = socketService.init(server);
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    console.error("FATAL ERROR: Zmienna JWT_SECRET nie została ustawiona w środowisku (.env). Uruchomienie zablokowane ze względów bezpieczeństwa.");
    process.exit(1);
}

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SECRET_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const path = require('path');

// Tarcza nagłówków HTTP (Helmet)
app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Pozwala na ładowanie obrazków z zewnętrznych API (Bria/Photoroom/AI)
    contentSecurityPolicy: {
        directives: {
        }
    }
}));

// KRYTYCZNY LOGGER DO DIAGNOSTYKI
// KRYTYCZNY LOGGER DO DIAGNOSTYKI (Asynchroniczny, zero memory-leak)
const fs = require('fs');
app.use((req, res, next) => {
    const start = Date.now();
    let errorResponseBody = null;
    const oldJson = res.json;
    res.json = function(body) {
        if (res.statusCode >= 400 && body) {
            // Przechwytujemy tylko małe payloady błędów do analizy awarii
            try {
                errorResponseBody = typeof body === 'object' ? JSON.stringify(body).substring(0, 1000) : String(body).substring(0, 1000);
            } catch (_) {}
        }
        return oldJson.apply(res, arguments);
    };
    res.on('finish', () => {
        const duration = Date.now() - start;
        const logLine = `[${new Date().toISOString()}] ${req.method} ${req.originalUrl} - ${res.statusCode} - ${duration}ms\n`;
        const finalEntry = (res.statusCode >= 400 && errorResponseBody)
            ? logLine + `  Response: ${errorResponseBody}\n`
            : logLine;
        fs.appendFile(path.join(__dirname, '../logs/debug-requests.log'), finalEntry, () => {});
    });
    next();
});

// Konfiguracja CORS (Zabezpieczenie przed nieautoryzowanym dostępem)
const allowedOrigins = process.env.CORS_ORIGINS 
    ? process.env.CORS_ORIGINS.split(',') 
    : ['http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173', 'https://n-e-s.it', 'http://n-e-s.it', 'https://www.n-e-s.it', 'https://staging.n-e-s.it'];

app.use(cors({
    origin: function (origin, callback) {
        // Zezwalaj na brak originu (np. zapytań serwer-serwer lub Nginx proxy bez nagłówka Origin)
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            console.warn(`[CORS] Odrzucono origin: ${origin}`);
            callback(new Error('Niedozwolone origin'));
        }
    },
    credentials: true,
    exposedHeaders: ['X-Nexus-Refreshed-Token', 'X-Nexus-Auth-Error']
}));

app.set('trust proxy', 1);

app.get('/api/system/logs', (req, res) => {
    const { exec } = require('child_process');
    const pm2App = process.env.PM2_APP_NAME || (process.env.NODE_ENV === 'staging' ? 'nexus-staging' : 'nexus');
    exec(`pm2 logs ${pm2App} --lines 300 --nostream`, (err, stdout, stderr) => {
        if (err) {
            exec('pm2 logs all --lines 300 --nostream', (err2, stdout2, stderr2) => {
                if (err2) return res.status(500).send(err2.message + '\n' + stderr2);
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.send(stdout2);
            });
            return;
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(stdout);
    });
});

app.get('/api/system/nodes-trace/:nodeId/:ean', (req, res) => {
    const fs = require('fs');
    const path = require('path');
    const { nodeId, ean } = req.params;
    const logPath = path.join(__dirname, 'modules', 'offer-optimizer-v2', 'logs', 'nodes_trace', `Node_${nodeId}_Execution_Trace_${ean}.log`);
    if (fs.existsSync(logPath)) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.sendFile(logPath);
    } else {
        res.status(404).send(`Log dla wezla Node_${nodeId} i EAN: ${ean} jeszcze nie istnieje w systemie plikow.`);
    }
});

// Ochrona przed atakami DDoS i Brute-Force (Rate Limiting)
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minut
    max: 5000, // Zwiększono limit do 5000 z uwagi na polling interfejsu (np. RMA sync co 3s)
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Przekroczono limit zapytan API. Sprobuj ponownie pozniej.' }
});

const aiLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minuta
    max: 30, // Limit 30 generacji AI z jednego IP na minute (ochrona portfela API)
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Zbyt duzo zadan do agentow AI. Zwolnij tempo.' }
});

app.use(express.json({ limit: '50mb', extended: true }));
app.use('/api/', apiLimiter); // Ochrona calego API
app.use('/api/ai/', aiLimiter); // Restrykcyjna ochrona dla generacji AI
app.use('/uploads', express.static(path.join(__dirname, '../frontend/public/uploads')));

// --- NOWA ARCHITEKTURA DOMENOWA (IMPORTY) ---
const { authenticateToken, requireSuperUser } = require('./middlewares/auth.middleware');
const authRoutes = require('./modules/auth/auth.routes');
const usersRoutes = require('./modules/users/users.routes');
const chatRoutes = require('./modules/communication/chat.routes');
const notificationsRoutes = require('./modules/communication/notifications.routes');
const campaignsRoutes = require('./modules/campaigns/campaigns.routes');
const projectsRoutes = require('./modules/projects/projects.routes');
const tasksRoutes = require('./modules/tasks/tasks.routes');
const announcementsRoutes = require('./modules/announcements/announcements.routes');
const crmRoutes = require('./modules/crm/crm.routes');
const influencersRoutes = require('./modules/influencers/influencers.routes');
const offerOptimizerRoutes = require('./modules/offer-optimizer/offer-optimizer.routes');
const resiRoutes = require('./modules/resi/resi.routes');
const aiTelemetryRoutes = require('./routes/ai-telemetry.routes');
const allegroAuthRoutes = require('./routes/allegro-auth.routes');
const vonHalskyRoutes = require('./routes/vonhalsky.routes');
const workspacesRoutes = require('./routes/workspaces.routes');
const sdsRoutes = require('./modules/sds/sds.routes');
const adIntelligenceRoutes = require('./modules/ad-intelligence/ad-intelligence.routes');

const pricingRoutes = require('./modules/pricing/pricing.routes');
const analyticsRoutes = require('./modules/analytics/analytics.routes');
const salesIntelligenceRoutes = require('./modules/sales-intelligence/sales-intelligence.routes');
const portfolioRoutes = require('./modules/portfolio-manager/portfolio.routes');
const rmaRoutes = require('./modules/rma/rma.routes');
const logisticsRoutes = require('./modules/logistics/logistics.routes');
const meetingsRoutes = require('./modules/meetings/meetings.routes');
const { registerCommunicationListeners } = require('./modules/communication/communication.listeners');
const { registerCampaignListeners } = require('./modules/campaigns/campaigns.listeners');
const { registerTasksListeners } = require('./modules/tasks/tasks.listeners');
const { registerMdmListeners } = require('./modules/mdm/mdm.listeners');
const { registerSocketHandlers } = require('./modules/communication/socket.handlers');
const notificationsService = require('./modules/communication/notifications.service');
const EventBus = require('./core/EventBus');
const BaseLinkerService = require('./modules/offer-optimizer/baselinker.service');
const { mdmDataBus } = require('./modules/mdm/mdm.service');
const allegroSentinelService = require('./modules/allegro-ads/allegro.sentinel.service');
const runSandboxE2ETest = require('./modules/allegro-ads/backtesting/backtest.runner');
const sentinelService = require('./modules/campaigns/sentinel.service');

io.on('connection', (socket) => {
    socketService.setOnlineUser(socket.id, socket.user.id);
    registerSocketHandlers(socket);

    socket.on('join_workspace', (workspaceId) => {
        if (workspaceId) {
            socketService.joinWorkspace(socket, String(workspaceId).trim());
        }
    });

    socket.on('disconnect', () => {
        socketService.removeOnlineUser(socket.id);
    });
});

registerCommunicationListeners();
registerCampaignListeners();
registerTasksListeners();
registerMdmListeners();

// Automatyzacje Cron
const { initCronJobs } = require('./core/cron');
initCronJobs();

cron.schedule('0 8 * * *', async () => {
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    const tasks = await prisma.task.findMany({ where: { status: { not: 'DONE' }, dueDate: { lte: tomorrow, not: null } }, include: { assignees: true } });
    for (let t of tasks) { for (let a of t.assignees) { await notificationsService.createAndSendNotification(a.id, 'Zbliżający się termin ⚠️', `Zadanie "${t.title}" ma termin ukonczenia wkrótce!`, 'deadline'); } }
});

// Zmieniono na raz dziennie rano (0 9 * * *), by zapobiec zalewaniu użytkowników powiadomieniami
cron.schedule('0 9 * * *', async () => {
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
    const idleTasks = await prisma.task.findMany({
        where: { status: { not: 'DONE' }, updatedAt: { lt: yesterday } },
        include: { assignees: true }
    });
    for (let t of idleTasks) {
        for (let a of t.assignees) {
            await notificationsService.createAndSendNotification(a.id, 'Zadanie zamrożone ❄️', `Zadanie "${t.title}" nie było edytowane od wczoraj.`, 'idle');
        }
    }
});

// --- REJESTRACJA ZMODULARYZOWANYCH ROUTÓW ---
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
// Alias utrzymujący stary interfejs dla tworzenia użytkowników z frontu na czas migracji
app.use('/api/admin/users', usersRoutes); 
app.use('/api/chat', chatRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/campaigns', campaignsRoutes);
app.use('/api/projects', projectsRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/announcements', announcementsRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/influencers', influencersRoutes);

app.use('/api/workspaces', authenticateToken, workspacesRoutes);

app.use('/api/pricing', pricingRoutes);
app.use('/api/analytics', authenticateToken, resolveWorkspaceContext, analyticsRoutes);
app.use('/api/sales-intelligence', authenticateToken, resolveWorkspaceContext, salesIntelligenceRoutes);
app.use('/api/portfolio', authenticateToken, portfolioRoutes);
app.use('/api/rma', authenticateToken, resolveWorkspaceContext, rmaRoutes);
app.use('/api/logistics', logisticsRoutes);
app.use('/api/meetings', meetingsRoutes); // Zawiera cześć chronioną i publiczną
// Faza 15: Integracja Optymalizatora Ofert
app.use('/api/offer-optimizer', authenticateToken, resolveWorkspaceContext, offerOptimizerRoutes);

// Resi Studio (Przetwarzanie obrazów AI)
app.use('/api/resi', authenticateToken, resiRoutes);

// Karta Charakterystyki (SDS) Generator
app.use('/api/sds', authenticateToken, sdsRoutes);

// Ad Intelligence & Creative Studio (Skaner reklam konkurencji & Generator Swarm)
app.use('/api/ad-intelligence', adIntelligenceRoutes);

// AI Telemetria i koszty tokenów
app.use('/api/system/ai-telemetry', authenticateToken, resolveWorkspaceContext, aiTelemetryRoutes);

// Autoryzacja Allegro Device Flow
app.use('/api/allegro/auth', authenticateToken, resolveWorkspaceContext, allegroAuthRoutes);

// Konfiguracja i weryfikacja InPost Von Halsky API
app.use('/api/vonhalsky', authenticateToken, resolveWorkspaceContext, vonHalskyRoutes);

// ENDPOINT DO TESTOWANIA SYSTEMU LOGOWANIA (FAZA 5)
app.get('/api/test-error', (req, res, next) => {
    logger.info('Użytkownik wywołał testowy błąd za pomocą /api/test-error');
    const error = new Error('TO JEST SYMULOWANY BŁĄD SYSTEMU MONITORINGU (WINSTON)');
    error.status = 500;
    next(error);
});

// ENDPOINT DIAGNOSTYCZNY BAZY DANYCH I ŚRODOWISKA
app.get('/api/health', async (req, res) => {
    try {
        const dbStatus = await prisma.$queryRaw`SELECT 1`;
        const hasDbUrl = !!process.env.DATABASE_URL;
        res.json({ 
            status: "ok", 
            dbConnected: true, 
            dbUrlPresent: hasDbUrl,
            dbUrlStart: hasDbUrl ? process.env.DATABASE_URL.substring(0, 15) : null
        });
    } catch (err) {
        res.status(500).json({ 
            status: "error", 
            message: err.message,
            dbUrlPresent: !!process.env.DATABASE_URL
        });
    }
});

// ENDPOINT DIAGNOSTYCZNY LOGÓW (DEBUGOWANIE)
app.get('/api/logs', authenticateToken, requireSuperUser, async (req, res) => {
    try {
        const path = require('path');
        const logDir = path.join(__dirname, '../logs');
        let content = "=== WINSTON ERROR LOG ===\n";
        
        if (fs.existsSync(logDir)) {
            const files = fs.readdirSync(logDir).filter(f => f.includes('error'));
            if (files.length > 0) {
                const latestFile = files.sort().reverse()[0];
                content += fs.readFileSync(path.join(logDir, latestFile), 'utf-8');
            } else {
                content += "Brak plikow error log.\n";
            }
        }
        
        content += "\n\n=== REQUEST LOG ===\n";
        const reqLogPath = path.join(__dirname, '../logs/debug-requests.log');
        if (fs.existsSync(reqLogPath)) {
            content += fs.readFileSync(reqLogPath, 'utf-8');
        } else {
            content += "Brak logow zadan.\n";
        }
        
        res.type('text/plain').send(content);
    } catch (err) {
        res.status(500).send("Błąd odczytu logów: " + err.message);
    }
});

// ENDPOINT DO BEZPOŚREDNIEGO ODCZYTU LOGÓW INCI Z PRZEGLĄDARKI
app.get('/api/logs/inci', async (req, res) => {
    try {
        const path = require('path');
        const fs = require('fs');
        const logDir = path.join(__dirname, 'modules/offer-optimizer-v2/logs');
        let content = "=== OSTATNI LOG INCI_TRACE ===\n\n";
        
        if (fs.existsSync(logDir)) {
            const files = fs.readdirSync(logDir).filter(f => f.startsWith('INCI_TRACE_'));
            if (files.length > 0) {
                const latestFile = files.map(f => ({ name: f, time: fs.statSync(path.join(logDir, f)).mtime.getTime() }))
                                        .sort((a, b) => b.time - a.time)[0].name;
                content += `Plik: ${latestFile}\n`;
                content += "------------------------------------------\n";
                content += fs.readFileSync(path.join(logDir, latestFile), 'utf-8');
            } else {
                content += "Brak wygenerowanych plikow INCI_TRACE.\n";
            }
        } else {
            content += "Katalog logow nie istnieje.\n";
        }
        
        res.type('text/plain; charset=utf-8').send(content);
    } catch (err) {
        res.status(500).send("Błąd odczytu logów INCI: " + err.message);
    }
});

// ENDPOINTY DLA PODGLĄDU ZDJĘĆ DEBUG PHOTOROOM (FAZA 17)
app.get('/api/photoroom/debug-images/raw/:filename', (req, res) => {
    const fs = require('fs');
    const path = require('path');
    const filename = req.params.filename;
    
    // Zabezpieczenie przed atakiem directory traversal
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
        return res.status(403).send('Forbidden directory traversal attempt.');
    }
    
    const target = path.join(__dirname, 'modules/offer-optimizer-v2/debug_images', filename);
    if (fs.existsSync(target)) {
        res.sendFile(target);
    } else {
        res.status(404).send('Nie odnaleziono podanego pliku na dysku serwera. Wygeneruj slot ponownie by zapisać RAW.');
    }
});
app.get('/api/photoroom/debug/list', authenticateToken, async (req, res) => {
    try {
        const fs = require('fs');
        const path = require('path');
        const debugDir = path.join(__dirname, 'modules/offer-optimizer-v2/debug_images');
        if (!fs.existsSync(debugDir)) {
            return res.json({ success: true, files: [] });
        }
        const files = fs.readdirSync(debugDir).filter(f => f.endsWith('.jpg')).map(f => {
            const stats = fs.statSync(path.join(debugDir, f));
            return { name: f, createdAt: stats.mtime };
        }).sort((a, b) => b.createdAt - a.createdAt);
        res.json({ success: true, files });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



// Endpoint do uruchamiania Sandbox E2E Tests (Allegro Ads Monitor)
app.get('/api/allegro-ads/backtest', authenticateToken, async (req, res) => {
    try {
        const ean = req.query.ean || null;
        const trace = await runSandboxE2ETest(ean);
        res.json({ success: true, trace });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/brands', authenticateToken, async (req, res) => {
    try {
        const brands = await prisma.brand.findMany({ orderBy: { name: 'asc' } });
        res.status(200).json(brands);
    } catch (error) { res.status(500).json({ error: 'Blad' }); }
});

app.post('/api/brands', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const { name } = req.body;
        const newBrand = await prisma.brand.create({ data: { name } });
        res.status(201).json(newBrand);
    } catch (error) { res.status(500).json({ error: 'Blad' }); }
});

app.get('/api/products', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const products = await prisma.product.findMany({ 
            where: { workspaceId: req.workspaceId },
            select: { 
               id: true, workspaceId: true, ean: true, sku: true, name: true, stock: true, 
               salePrice: true, status: true, isSynced: true, createdAt: true, updatedAt: true,
               riskScore: true, targetMargin: true,
               brand: true,
               allegroCategoryId: true,
               allegroCategory: {
                   select: { id: true, name: true }
               },
               bomElements: { include: { material: true } }
            }, 
            orderBy: { name: 'asc' } 
        });
        
        const productsWithThumbs = await hydrateCatalogThumbnailsForProducts(prisma, products);
        const mdmService = require('./modules/mdm/mdm.service');
        const enrichedProducts = await Promise.all(productsWithThumbs.map(async p => {
            const dqs = await mdmService.calculateProductDQS(p);
            return { ...p, dqs };
        }));

        res.status(200).json(enrichedProducts);
    } catch (error) { 
        res.status(500).json({ error: 'Blad serwera', details: error.message }); 
    }
});

app.get('/api/products/:id', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const product = await prisma.product.findFirst({
            where: { id: req.params.id, workspaceId: req.workspaceId },
            include: { 
               brand: true,
               bomElements: { include: { material: true } },
               allegroCategory: true
            }
        });
        
        if (!product) {
            return res.status(404).json({ error: 'Produkt nie znaleziony w wybranym kliencie' });
        }
        
        // Add DQS evaluation here too if it's expected
        const mdmService = require('./modules/mdm/mdm.service');
        const dqs = await mdmService.calculateProductDQS(product);
        
        res.status(200).json({ ...product, dqs });
    } catch (error) { 
        res.status(500).json({ error: 'Blad serwera', details: error.message }); 
    }
});
// --- System Settings API ---
const SECRET_SETTING_KEYS = new Set(['BASELINKER_TOKEN', 'ALLEGRO_ACCESS_TOKEN', 'ALLEGRO_REFRESH_TOKEN', 'ALLEGRO_ACCOUNTS_VAULT', 'VONHALSKY_CONFIG_VAULT', 'ELEVENLABS_API_KEY']);

app.get('/api/settings/:key', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const key = String(req.params.key || '').trim();
        const setting = await prisma.systemSetting.findUnique({ where: { key } });

        if (key === 'BASELINKER_TOKEN') {
            const wsId = req.workspaceId;
            const reqAccountId = trimOrNull(req.query?.accountId) || null;
            let resolved = { token: null, source: 'none', encrypted: false, updatedAt: null, accountId: null, accountLabel: null };
            let decryptError = null;
            try {
                resolved = await resolveBaseLinkerToken(prisma, { workspaceId: wsId, accountId: reqAccountId });
            } catch (vaultErr) {
                decryptError = vaultErr.message;
            }
            const accounts = wsId ? await workspaceService.listIntegrationAccounts(prisma, wsId, 'BASELINKER') : [];
            const lastAuditRow = wsId ? await prisma.securityAuditLog.findFirst({
                where: { workspaceId: wsId, provider: 'BASELINKER' },
                orderBy: { createdAt: 'desc' }
            }) : null;
            let audit = lastAuditRow ? {
                updatedAt: lastAuditRow.createdAt,
                updatedByUserId: lastAuditRow.userId,
                ...(lastAuditRow.details && typeof lastAuditRow.details === 'object' ? lastAuditRow.details : {})
            } : null;
            if (!audit && req.workspace?.isDefault) {
                const auditSetting = await prisma.systemSetting.findUnique({ where: { key: 'BASELINKER_TOKEN_AUDIT' } });
                if (auditSetting?.value) {
                    try { audit = JSON.parse(auditSetting.value); } catch (_) { audit = null; }
                }
            }
            return res.json({
                key: 'BASELINKER_TOKEN',
                workspaceId: wsId,
                accountId: resolved.accountId || null,
                accountLabel: resolved.accountLabel || null,
                accounts,
                value: '',
                configured: Boolean(resolved.token),
                encrypted: Boolean(resolved.encrypted),
                tokenSource: resolved.source,
                updatedAt: resolved.updatedAt || null,
                decryptError,
                audit
            });
        }

        if (SECRET_SETTING_KEYS.has(key)) {
            return res.json({
                key,
                value: '',
                configured: Boolean(setting?.value),
                updatedAt: setting?.updatedAt || null
            });
        }

        res.json(setting || { value: '' });
    } catch (error) { res.status(500).json({ error: 'Błąd serwera ustawień' }); }
});

app.post('/api/settings/BASELINKER_TOKEN/verify', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const wsId = req.workspaceId;
        const accountId = trimOrNull(req.body?.accountId || req.query?.accountId) || null;
        const resolved = await resolveBaseLinkerToken(prisma, { workspaceId: wsId, accountId });
        if (!resolved.token) {
            return res.status(200).json({
                ok: false,
                source: 'none',
                encrypted: false,
                workspaceId: wsId,
                errorCode: 'MISSING_TOKEN',
                errorMessage: 'Brak skonfigurowanego tokena BASELINKER_TOKEN dla wybranego klienta.'
            });
        }
        const check = await testBaseLinkerToken(resolved.token);
        if (check.ok && resolved.accountId) {
            await prisma.integrationAccount.update({
                where: { id: resolved.accountId },
                data: { lastVerifiedAt: new Date() }
            }).catch(() => {});
        }
        return res.json({
            ok: check.ok,
            workspaceId: wsId,
            accountId: resolved.accountId || null,
            source: resolved.source,
            encrypted: resolved.encrypted,
            updatedAt: resolved.updatedAt,
            inventories: check.inventories || [],
            errorCode: check.errorCode || null,
            errorMessage: check.errorMessage || null
        });
    } catch (error) {
        return res.status(500).json({ ok: false, errorCode: 'VAULT_ERROR', errorMessage: error.message });
    }
});

app.post('/api/settings', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const { key, value, confirmOverwrite, accountId = null, label = null } = req.body;
        if (!key || typeof key !== 'string') {
            return res.status(400).json({ error: 'Nieprawidłowy klucz ustawień.' });
        }

        if (key === 'BASELINKER_TOKEN') {
            const wsId = req.workspaceId;
            const candidate = typeof value === 'string' ? value.trim() : '';

            // 1. Pre-flight: weryfikacja nowego tokena w API Base.com ZANIM dotkniemy bazy danych
            const verification = await testBaseLinkerToken(candidate);
            if (!verification.ok) {
                return res.status(400).json({
                    error: verification.errorMessage,
                    errorCode: verification.errorCode
                });
            }

            // 2. Blokada przypadkowego nadpisania działającego tokena w bieżącym workspace (lub wskazanego konta)
            let existingRow = null;
            if (wsId) {
                existingRow = await prisma.integrationAccount.findFirst({
                    where: {
                        workspaceId: wsId,
                        provider: 'BASELINKER',
                        isActive: true,
                        ...(accountId ? { id: accountId } : {})
                    },
                    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }]
                });
            }

            let existingActive = false;
            try {
                const existing = await resolveBaseLinkerToken(prisma, {
                    workspaceId: wsId,
                    accountId: existingRow?.id || null
                });
                if (existing.source === 'db' && existing.token && existingRow) {
                    const existingCheck = await testBaseLinkerToken(existing.token);
                    existingActive = existingCheck.ok;
                }
            } catch (_) {
                existingActive = false;
            }
            if (existingActive && confirmOverwrite !== true) {
                return res.status(409).json({
                    error: 'U wybranego klienta istnieje już aktywny, działający token BaseLinkera. Zaznacz potwierdzenie nadpisania, aby go zastąpić.',
                    requiresOverwriteConfirm: true
                });
            }

            // 3. Zapis w skarbcu IntegrationAccount (AES-256-GCM + AAD per workspace)
            const savedAcc = await workspaceService.upsertIntegrationAccount(prisma, {
                workspaceId: wsId,
                accountId: existingRow?.id || null,
                provider: 'BASELINKER',
                label: (typeof label === 'string' && label.trim()) ? label.trim() : (existingRow?.label || 'Konto BaseLinker'),
                externalAccountId: verification.inventories?.[0]?.inventory_id ? String(verification.inventories[0].inventory_id) : null,
                environment: 'production',
                isDefault: existingRow ? existingRow.isDefault : true,
                credentialsObj: { token: candidate },
                metadata: { inventories: verification.inventories, inventoriesCount: verification.inventories.length },
                lastVerifiedAt: new Date(),
                userId: req.user.id
            });

            const baselinkerExportService = require('./modules/offer-optimizer-v2/baselinker.export.service');
            baselinkerExportService.clearInventoryParametersCache(wsId);

            const auditRecord = {
                updatedByUserId: req.user.id,
                updatedByEmail: req.user.email || null,
                updatedAt: new Date().toISOString(),
                inventoriesCount: verification.inventories.length,
                workspaceId: wsId
            };

            logger.info('[SECURITY AUDIT] Zaktualizowano i zaszyfrowano BASELINKER_TOKEN w IntegrationAccount', {
                userId: req.user.id,
                workspaceId: wsId,
                integrationAccountId: savedAcc.id,
                inventoriesCount: verification.inventories.length
            });

            return res.json({
                key: 'BASELINKER_TOKEN',
                workspaceId: wsId,
                account: savedAcc,
                configured: true,
                encrypted: true,
                tokenSource: 'db',
                updatedAt: savedAcc.updatedAt,
                inventories: verification.inventories,
                audit: auditRecord
            });
        }

        const setting = await prisma.systemSetting.upsert({
            where: { key },
            update: { value },
            create: { key, value }
        });
        if (SECRET_SETTING_KEYS.has(key)) {
            return res.json({ key: setting.key, configured: Boolean(setting.value), updatedAt: setting.updatedAt });
        }
        res.json(setting);
    } catch (error) { res.status(500).json({ error: 'Błąd serwera ustawień' }); }
});

// --- PIM API ---
const pimAiService = require('./modules/offer-optimizer/ai.service');

app.post('/api/products/:id/aeo', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const product = await prisma.product.findFirst({ where: { id: req.params.id, workspaceId: req.workspaceId }, include: { brand: true } });
        if (!product) return res.status(404).json({ error: 'Produkt nie istnieje' });
        
        const aeoContent = await pimAiService.generateAEOContent(
            product.name, 
            product.descriptionHtml, 
            typeof product.features === 'object' ? JSON.stringify(product.features) : (product.features || '')
        );
        
        const updated = await prisma.product.update({
            where: { id: product.id },
            data: { aeoContent }
        });
        
        EventBus.publish('PRODUCT_DATA_UPDATED', { product: updated, source: 'PIM_AI_AEO' });
        res.status(200).json(updated);
    } catch (error) {
        res.status(500).json({ error: 'Błąd generowania AEO', details: error.message });
    }
});

app.get('/api/products/:id/sync-category-bl', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const product = await prisma.product.findFirst({ where: { id: req.params.id, workspaceId: req.workspaceId } });
        if (!product || !product.ean) {
            return res.status(400).json({ error: 'Produkt nie posiada kodu EAN. Odnalezienie docelowej kategorii Allegro jest niemożliwe.' });
        }
        
        // Zamiast polegać na wewnętrznym ID magazynowym BaseLinkera, 
        // uderzamy do Globalnego Katalogu Allegro po precyzyjne przypisanie na bazie EAN.
        const allegroService = require('./modules/offer-optimizer/allegro.service');
        let allegroCatId = null;
        
        if (product.ean) {
             allegroCatId = await allegroService.findCategoryByEan(product.ean, { workspaceId: req.workspaceId });
        }
        
        // Plan B: Wyszukiwanie heurystyczne po nazwie produktu (AI Matching Allegro)
        if (!allegroCatId && product.name) {
             console.log(`[SyncCategory] EAN nie zadziałał, próba dopasowania po nazwie: ${product.name}`);
             allegroCatId = await allegroService.findMatchingCategoryByName(product.name, { workspaceId: req.workspaceId });
        }
        
        if (!allegroCatId) {
            return res.status(404).json({ error: `Silnik Allegro nie odnalazł kategorii ani po EAN, ani po nazwie produktu. Wpisz ID Kategorii ręcznie.` });
        }
        
        // Automatycznie zaciągamy słownik z Allegro (Filar 2)
        await allegroService.fetchCategoryParameters(allegroCatId, { workspaceId: req.workspaceId });
        
        // Aktualizujemy produkt w Nexusa
        const updated = await prisma.product.update({
            where: { id: product.id },
            data: { allegroCategoryId: allegroCatId }
        });
        
        res.status(200).json(updated);
    } catch (error) {
        res.status(500).json({ error: 'Błąd synchronizacji kategorii (API)', details: error.message });
    }
});

app.get('/api/categories/:id', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    const cleanId = String(req.params.id || '').trim();
    if (!/^\d+$/.test(cleanId)) {
        return res.status(400).json({ error: 'ID kategorii Allegro musi składać się wyłącznie z cyfr.' });
    }
    try {
        const forceRefresh = String(req.query?.refresh || '').toLowerCase() === 'true' || req.query?.refresh === '1';
        const accountId = req.query?.accountId ? String(req.query.accountId).trim() : null;
        const allegroService = require('./modules/offer-optimizer/allegro.service');
        const category = await allegroService.getCategoryParametersFull(cleanId, {
            forceRefresh,
            workspaceId: req.workspaceId,
            accountId
        });
        return res.status(200).json(category);
    } catch (error) {
        const upstreamStatus = error.statusCode || error.response?.status || null;
        if (upstreamStatus === 404) {
            return res.status(404).json({
                error: `Kategoria Allegro o ID ${cleanId} nie istnieje w API Allegro.`,
                details: error.message
            });
        }
        if (upstreamStatus === 401 || upstreamStatus === 403) {
            return res.status(502).json({
                error: 'Brak aktywnej autoryzacji Allegro dla pobrania schematu kategorii. Sprawdź połączenie OAuth2 w Panelu Admina.',
                details: error.message
            });
        }
        return res.status(502).json({
            error: `Nie udało się pobrać schematu kategorii ${cleanId} z Allegro API.`,
            details: error.message
        });
    }
});

// Endpoint: Hybrydowe uzupełnianie parametrów z BaseLinkera oraz przez Web Research Agenta (PXM Auto-Fill)
app.post('/api/products/:id/autofill-params', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const product = await prisma.product.findFirst({ where: { id: req.params.id, workspaceId: req.workspaceId } });
        if (!product || !product.ean || !product.baselinkerId) {
            return res.status(400).json({ error: 'Produkt musi posiadać zsynchronizowany BaseLinker ID oraz wpisany EAN do uruchomienia Agenta PXM.' });
        }
        
        let currentFeatures = product.features && typeof product.features === 'object' ? { ...product.features } : {};
        
        // 1. Zassanie dostępnych parametrów z BaseLinkera
        const BaseLinkerService = require('./modules/offer-optimizer/baselinker.service');
        const aiService = require('./modules/offer-optimizer/ai.service');
        const allegroService = require('./modules/offer-optimizer/allegro.service');
        const wsContext = { workspaceId: req.workspaceId };
        
        const blData = await BaseLinkerService.fetchDeepProductData(
            product.baselinkerInventoryId || await BaseLinkerService.getInventories(wsContext),
            product.baselinkerId,
            wsContext
        );
        if (blData.features && Object.keys(blData.features).length > 0) {
            currentFeatures = mergeFeaturesWithLabelPrecedence(currentFeatures, blData.features);
        }
        
        // 1.5 Pobranie twardych, słownikowych parametrów z Katalogu Allegro API
        const hardCatalogFeatures = await allegroService.getProductParametersByEan(product.ean, wsContext);
        if (hardCatalogFeatures && Object.keys(hardCatalogFeatures).length > 0) {
            currentFeatures = mergeFeaturesWithLabelPrecedence(currentFeatures, hardCatalogFeatures);
        }
        currentFeatures = mergeFeaturesWithLabelPrecedence(currentFeatures, {});
        
        // 2. Pobranie schematu wymogów Allegro (Lazy Fetch)
        let requiredSchema = [];
        let catId = product.allegroCategoryId;
        
        // Zabezpieczenie 1: Jeśli produkt nie miał w ogóle kategorii, znajdź ją w locie
        if (!catId) {
            catId = await allegroService.findCategoryByEan(product.ean, wsContext);
            if (!catId && product.name) catId = await allegroService.findMatchingCategoryByName(product.name, wsContext);
            if (catId) {
                await prisma.product.update({ where: { id: product.id }, data: { allegroCategoryId: catId } });
                product.allegroCategoryId = catId;
            }
        }
        
        // Zabezpieczenie 2: Pobierz schemat z DB lub z API, jeśli brakuje
        if (catId) {
            let category = await prisma.marketplaceCategory.findUnique({ where: { id: catId } });
            
            // Jeśli kategorii nie ma w DB lub ma pustą strukturę parametrów -> fetch z API Allegro
            if (!category || !category.parameters || (Array.isArray(category.parameters) && category.parameters.length === 0)) {
                console.log(`[PXM Auto-Fill] Brak parametrów dla kategorii ${catId}, doczytuję na żywo z Allegro API...`);
                await allegroService.fetchCategoryParameters(catId, wsContext);
                category = await prisma.marketplaceCategory.findUnique({ where: { id: catId } });
            }
            
            if (category && category.parameters) {
                requiredSchema = category.parameters;
            }
        }
        
        // 3. Odpalenie Auto-Fill (deterministyczne mapowanie z opakowania/PIM + lekki fallback Flash AI dla braków wymaganych)
        const updatedFeatures = await aiService.autofillMissingParameters(product.ean, product.name, currentFeatures, requiredSchema, { product, workspaceId: req.workspaceId });
        
        // Zapis w bazie
        const updatedProduct = await prisma.product.update({
            where: { id: product.id },
            data: { features: updatedFeatures }
        });
        
        res.status(200).json(updatedProduct);
    } catch (error) {
        res.status(500).json({ error: 'Błąd Auto-Fill', details: error.message });
    }
});

app.get('/api/products/baselinker-id', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const { ean, sku } = req.query;
        if (!ean || !sku) {
            return res.status(400).json({ error: 'EAN and SKU are required' });
        }
        
        const { productId } = await BaseLinkerService.fetchProductIdByEanAndSku(ean, sku, null, { workspaceId: req.workspaceId });
        res.json({ productId });
    } catch (error) {
        console.error('[API] /api/products/baselinker-id error:', error.message);
        res.status(404).json({ error: error.message });
    }
});

app.get('/api/products/autofill/:ean', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const ean = String(req.params.ean || '').trim();
        if (!ean) return res.status(400).json({ error: 'Wymagany kod EAN.' });
        const wsContext = { workspaceId: req.workspaceId };
        
        // Inteligentne ustalanie kategorii Allegro ZANIM uderzymy w cokolwiek (bo to filar)
        const AllegroService = require('./modules/offer-optimizer/allegro.service');
        let globalAllegroCatId = null;
        let isAllegroSynced = false;
        const ensureAllegroSynced = async () => {
            if (globalAllegroCatId && !isAllegroSynced) {
                try {
                    await AllegroService.fetchCategoryParameters(globalAllegroCatId, wsContext);
                    console.log(`[AutoFill] Zsynchronizowano kategorię Allegro: ${globalAllegroCatId}`);
                    isAllegroSynced = true;
                } catch (err) {
                    console.error(`[AutoFill] Błąd synchronizacji kategorii ${globalAllegroCatId}:`, err.message);
                }
            }
        };
        
        const existingProduct = await resolveProductByIdOrEan(prisma, { ean, workspaceId: req.workspaceId });
        if (existingProduct && existingProduct.allegroCategoryId) {
            globalAllegroCatId = existingProduct.allegroCategoryId;
        }
        if (!globalAllegroCatId) {
            globalAllegroCatId = await AllegroService.findCategoryByEan(ean, wsContext).catch(() => null) || null;
        }

        // --- POBRANIE TWARDYCH PARAMETRÓW Z ALLEGRO PRZED BASELINKEREM ---
        const existingFeatures = (existingProduct && typeof existingProduct.features === 'object') ? existingProduct.features : {};
        let globalMergedFeatures = { ...existingFeatures };
        let allegroBrand = '';
        
        try {
            const allegroFeatures = await AllegroService.getProductParametersByEan(ean, wsContext);
            if (allegroFeatures && Object.keys(allegroFeatures).length > 0) {
                globalMergedFeatures = mergeFeaturesWithLabelPrecedence(globalMergedFeatures, allegroFeatures);
                
                // Szukamy Marki w twardych parametrach Allegro
                const fKeys = Object.keys(allegroFeatures);
                const markaKey = fKeys.find(k => k.toLowerCase().includes('marka') || k.toLowerCase().includes('producent') || k.toLowerCase().includes('brand'));
                if (markaKey) {
                    allegroBrand = allegroFeatures[markaKey];
                }
            }
        } catch (err) {
            console.error('[AutoFill] Błąd pobierania parametrów z Allegro:', err.message);
        }

        let blFetchError = null;
        // 0. BaseLinker Integration (PRIORYTET dla brakujących danych — etykieta nadrzędna!)
        try {
            const { inventoryId, productId } = await BaseLinkerService.fetchProductIdByEan(ean, null, wsContext);
            const deepData = await BaseLinkerService.fetchDeepProductData(inventoryId, productId, wsContext);
            
            // --- EKSTRAKCJA LOKALNA (z BaseLinkera) ---
            const baselinkerExtract = require('./modules/offer-optimizer-v2/baselinker.extract.js');
            const fakeProduct = {
                text_fields: {
                    features: deepData.features,
                    description: deepData.descriptionHtml
                }
            };
            const extracted = baselinkerExtract.extractFromFeatures(fakeProduct);
            
            // Łączenie z poszanowaniem hierarchii prawdy (istniejące odczyty etykiety i PIM mają pierwszeństwo)
            let mergedFeatures = mergeFeaturesWithLabelPrecedence(globalMergedFeatures, deepData.features || {});
            
            // Uzupełnij wyłącznie brakujące parametry tymi wyciągniętymi bezpośrednio z HTML/struktury
            if (extracted.inci && extracted.inci.value && !mergedFeatures['Skład/INCI']) {
                mergedFeatures['Skład/INCI'] = extracted.inci.value;
                delete mergedFeatures['INCI'];
                delete mergedFeatures['Skład'];
            }
            if (extracted.postac && extracted.postac.value && !mergedFeatures['Postać']) {
                mergedFeatures['Postać'] = extracted.postac.value;
            }
            if (extracted.mpn && extracted.mpn.value && !mergedFeatures['MPN']) {
                mergedFeatures['MPN'] = extracted.mpn.value;
            }
            if (extracted.brand && extracted.brand.value && !deepData.manufacturer) {
                deepData.manufacturer = extracted.brand.value;
            }
            if (extracted.capacity && extracted.capacity.value && !mergedFeatures['Pojemność']) {
                mergedFeatures['Pojemność'] = extracted.capacity.value;
            }
            if (extracted.usage && extracted.usage.value && !mergedFeatures['Sposób użycia']) {
                mergedFeatures['Sposób użycia'] = extracted.usage.value;
            }
            if (extracted.warnings && extracted.warnings.value && !mergedFeatures['Ostrzeżenia']) {
                mergedFeatures['Ostrzeżenia'] = extracted.warnings.value;
            }
            if (extracted.line && extracted.line.value && !mergedFeatures['Linia']) {
                mergedFeatures['Linia'] = extracted.line.value;
            }
            
            // Zapisz połączone parametry z powrotem do deepData po walidacji SSOT
            deepData.features = mergeFeaturesWithLabelPrecedence(existingFeatures, mergedFeatures);
            // --- KONIEC EKSTRAKCJI ---

            // Jeśli po EAN nie ma w Allegro, próbujemy jeszcze po nazwie z BaseLinkera
            if (!globalAllegroCatId && deepData.name) {
                globalAllegroCatId = await AllegroService.findMatchingCategoryByName(deepData.name, wsContext).catch(() => null) || null;
            }
            
            // Spróbujmy wyciągnąć brand
            let brandName = deepData.manufacturer || '';
            if (!brandName && deepData.features) {
                const fKeys = Object.keys(deepData.features);
                const markaKey = fKeys.find(k => k.toLowerCase().includes('marka') || k.toLowerCase().includes('producent') || k.toLowerCase().includes('brand'));
                if (markaKey) {
                    brandName = deepData.features[markaKey];
                }
            }

            let existingProductIdToReturn = existingProduct ? existingProduct.id : null;
            if (!existingProductIdToReturn && deepData.baselinkerId) {
                const byBl = await prisma.product.findFirst({ where: { workspaceId: req.workspaceId, baselinkerId: String(deepData.baselinkerId) } });
                if (byBl) existingProductIdToReturn = byBl.id;
            }
            if (!existingProductIdToReturn && deepData.sku) {
                const bySku = await prisma.product.findFirst({ where: { workspaceId: req.workspaceId, sku: deepData.sku } });
                if (bySku) existingProductIdToReturn = bySku.id;
            }

            await ensureAllegroSynced();
            deepData.features = await normalizeFeaturesAgainstCategoryId(deepData.features, globalAllegroCatId, deepData.name || '');

            return res.status(200).json({ 
                name: deepData.name || '', 
                brand: brandName, 
                sku: deepData.sku || '',
                price: deepData.price || 0, 
                stock: deepData.stock || 0,
                baselinkerId: String(deepData.baselinkerId),
                imageUrl: deepData.images && deepData.images.length > 0 ? deepData.images[0] : null,
                images: deepData.images || [],
                weight: deepData.weight,
                length: deepData.length,
                width: deepData.width,
                height: deepData.height,
                taxRate: deepData.taxRate,
                descriptionHtml: deepData.descriptionHtml || deepData.description || '',
                features: deepData.features || {},
                videoUrl: deepData.videoUrl,
                stockErpUnits: deepData.stockErpUnits,
                stockWmsUnits: deepData.stockWmsUnits,
                allegroCategoryId: globalAllegroCatId,
                existingProductId: existingProductIdToReturn
            });
        } catch (blError) {
            blFetchError = blError.message || blError.toString();
            console.error('--- BASELINKER FETCH ERROR ---', blError);
        }

        // Helper dla darmowych baz uodporniający Nexusa na pady serwerów zewnętrznych.
        await ensureAllegroSynced();
        globalMergedFeatures = mergeFeaturesWithLabelPrecedence(existingFeatures, globalMergedFeatures);
        globalMergedFeatures = await normalizeFeaturesAgainstCategoryId(globalMergedFeatures, globalAllegroCatId, existingProduct?.name || '');

        const safeFetch = async (url) => {
            try {
                const r = await fetch(url, { timeout: 4000 });
                return r.ok ? await r.json() : null;
            } catch (e) {
                return null;
            }
        };

        // Ostrzeżenie dla UI: BaseLinker (źródło priorytetowe) zawiódł, a dane pochodzą ze źródeł zastępczych.
        // Bez tego pola awaria BL (np. zablokowane konto) była niewidoczna – formularz zostawał pusty bez komunikatu.
        const blWarning = blFetchError || null;

        // 1. Open Beauty Facts (Kosmetyki)
        let data = await safeFetch(`https://world.openbeautyfacts.org/api/v0/product/${ean}.json`);
        if (data && data.status === 1 && data.product) {
            return res.status(200).json({ name: data.product.product_name || data.product.product_name_pl || data.product.generic_name || '', brand: allegroBrand || data.product.brands || '', allegroCategoryId: globalAllegroCatId, existingProductId: existingProduct ? existingProduct.id : null, features: globalMergedFeatures, source: 'openbeautyfacts', blWarning });
        }

        // 2. Open Food Facts (FMCG)
        data = await safeFetch(`https://world.openfoodfacts.org/api/v0/product/${ean}.json`);
        if (data && data.status === 1 && data.product) {
            return res.status(200).json({ name: data.product.product_name || data.product.product_name_pl || data.product.generic_name || '', brand: allegroBrand || data.product.brands || '', allegroCategoryId: globalAllegroCatId, existingProductId: existingProduct ? existingProduct.id : null, features: globalMergedFeatures, source: 'openfoodfacts', blWarning });
        }
        
        // 3. Open Product Facts (Inne)
        data = await safeFetch(`https://world.openproductfacts.org/api/v0/product/${ean}.json`);
        if (data && data.status === 1 && data.product) {
            return res.status(200).json({ name: data.product.product_name || data.product.product_name_pl || data.product.generic_name || '', brand: allegroBrand || data.product.brands || '', allegroCategoryId: globalAllegroCatId, existingProductId: existingProduct ? existingProduct.id : null, features: globalMergedFeatures, source: 'openproductfacts', blWarning });
        }

        // 4. UPC Item DB (Globalny Mix)
        data = await safeFetch(`https://api.upcitemdb.com/prod/trial/lookup?upc=${ean}`);
        if (data && data.code === 'OK' && data.items && data.items.length > 0) {
            return res.status(200).json({ name: data.items[0].title || '', brand: allegroBrand || data.items[0].brand || '', allegroCategoryId: globalAllegroCatId, existingProductId: existingProduct ? existingProduct.id : null, features: globalMergedFeatures, source: 'upcitemdb', blWarning });
        }

        if (globalAllegroCatId) {
            return res.status(200).json({ name: '', brand: allegroBrand, allegroCategoryId: globalAllegroCatId, existingProductId: existingProduct ? existingProduct.id : null, features: globalMergedFeatures, source: 'allegro', blWarning });
        }

        res.status(404).json({ 
            error: 'Kod niezarejestrowany w żadnej 4 z darmowych baz OpenSource ani w asortymencie BaseLinkerze.',
            debug: blFetchError || 'Nieznany błąd podczas wczytywania (prawdopodobnie brak EAN lub timeout)' 
        });
    } catch (error) {
        const path = require('path');
        const fs = require('fs');
        const logPath = path.join(__dirname, '..', 'error_500.txt');
        try { fs.appendFileSync(logPath, error.stack + '\n'); } catch(e) {}
        res.status(500).json({ error: 'Błąd serwera agregatora EAN.', details: error.message });
    }
});

app.post('/api/products', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const { ean, sku, name, stock, salePrice, basePrice, inboundTransportCost, packagingCost, bdoEprCost, outboundTransportCost, brandId, status, subiektId, baselinkerId, imageUrl } = req.body;
        
        const cleanEan = trimOrNull(ean);
        const cleanSku = trimOrNull(sku);
        const cleanName = trimOrNull(name);
        if (!cleanEan || !cleanSku || !cleanName) {
            return res.status(400).json({ error: 'Wypełnij wymagane pola: EAN, SKU i Nazwa.' });
        }

        let safeBrandId = trimOrNull(brandId);
        let safeSubiektId = trimOrNull(subiektId);
        let safeBaselinkerId = trimOrNull(baselinkerId);
        let safeAllegroCatId = trimOrNull(req.body.allegroCategoryId);
        const normalizedFeaturesOnCreate = await normalizeFeaturesAgainstCategoryId(
            req.body.features || {},
            safeAllegroCatId,
            cleanName
        );

        const newProduct = await prisma.product.create({
            data: {
                workspaceId: req.workspaceId,
                ean: cleanEan, sku: cleanSku, name: cleanName, brandId: safeBrandId, status: status || 'Aktywny',
                stock: parseLocaleInt(stock, 0),
                salePrice: parseLocaleFloat(salePrice, 0.0),
                basePrice: parseLocaleFloat(basePrice, 0.0),
                inboundTransportCost: parseLocaleFloat(inboundTransportCost, 0.0),
                packagingCost: parseLocaleFloat(packagingCost, 0.0),
                bdoEprCost: parseLocaleFloat(bdoEprCost, 0.0),
                outboundTransportCost: parseLocaleFloat(outboundTransportCost, 0.0),
                subiektId: safeSubiektId, baselinkerId: safeBaselinkerId,
                imageUrl: imageUrl || null,
                weight: parseLocaleFloat(req.body.weight, 0.0),
                length: parseLocaleFloat(req.body.length, 0.0),
                width: parseLocaleFloat(req.body.width, 0.0),
                height: parseLocaleFloat(req.body.height, 0.0),
                taxRate: parseLocaleFloat(req.body.taxRate, 23.0),
                stockErpUnits: parseLocaleInt(req.body.stockErpUnits, 0),
                stockWmsUnits: parseLocaleInt(req.body.stockWmsUnits, 0),
                images: req.body.images || [],
                descriptionHtml: req.body.descriptionHtml || null,
                features: normalizedFeaturesOnCreate || {},
                videoUrl: trimOrNull(req.body.videoUrl),
                allegroCategoryId: safeAllegroCatId
            }
        });
        
        EventBus.publish('PRODUCT_DATA_UPDATED', { product: newProduct, source: 'PIM_UI_CREATE' });
        
        res.status(201).json(newProduct);
    } catch (error) { res.status(500).json({ error: 'Blad zapisu w bazie danych (Prisma): ' + error.message, details: error.message }); }
});

app.patch('/api/products/:id', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const ownedProduct = await prisma.product.findFirst({
            where: { id: req.params.id, workspaceId: req.workspaceId },
            select: { id: true, workspaceId: true, allegroCategoryId: true, name: true, features: true }
        });
        if (!ownedProduct) {
            return res.status(404).json({ error: 'Produkt nie znaleziony w wybranym kliencie.' });
        }

        const payload = { ...(req.body || {}) };
        const skipMediaFields = Boolean(payload._skipMediaFields);
        delete payload._skipMediaFields;
        
        // Nie aktualizujemy ID ani przynależności do klienta
        delete payload.id;
        delete payload.workspaceId;
        delete payload.createdAt;
        delete payload.updatedAt;
        delete payload.bomElements; // BOM jest zagnieżdżony, nie aktualizujemy go tutaj
        delete payload.brand;
        delete payload.campaignsAsMain;
        delete payload.campaignProducts;
        delete payload.dealsIRM;
        delete payload.dqs;
        delete payload.allegroCategory;
        delete payload._newFeatureKey;
        delete payload._newFeatureValue;
        
        // Zabezpieczenie przed "ślepym zapisem" formularza PIM - Agent ma pełną władzę nad szkicem
        delete payload.offerDraft; 
        delete payload.aeoContent;
        
        const dataToUpdate = { ...payload };
        if (payload.ean !== undefined) {
            const cleanEan = trimOrNull(payload.ean);
            if (cleanEan) {
                const collision = await prisma.product.findFirst({
                    where: { workspaceId: req.workspaceId, ean: cleanEan },
                    select: { id: true }
                });
                if (!collision || collision.id === req.params.id) {
                    dataToUpdate.ean = cleanEan;
                }
            }
        }
        if (payload.sku !== undefined) {
            const cleanSku = trimOrNull(payload.sku);
            if (cleanSku) dataToUpdate.sku = cleanSku;
        }
        if (payload.name !== undefined) {
            const cleanName = trimOrNull(payload.name);
            if (cleanName) dataToUpdate.name = cleanName;
        }
        if (payload.brandId !== undefined) dataToUpdate.brandId = trimOrNull(payload.brandId);
        if (payload.subiektId !== undefined) dataToUpdate.subiektId = trimOrNull(payload.subiektId);
        if (payload.baselinkerId !== undefined) dataToUpdate.baselinkerId = trimOrNull(payload.baselinkerId);
        if (payload.videoUrl !== undefined) dataToUpdate.videoUrl = trimOrNull(payload.videoUrl);

        if (payload.stock !== undefined) dataToUpdate.stock = parseLocaleInt(payload.stock, 0);
        if (payload.salePrice !== undefined) dataToUpdate.salePrice = parseLocaleFloat(payload.salePrice, 0.0);
        if (payload.basePrice !== undefined) dataToUpdate.basePrice = parseLocaleFloat(payload.basePrice, 0.0);
        if (payload.inboundTransportCost !== undefined) dataToUpdate.inboundTransportCost = parseLocaleFloat(payload.inboundTransportCost, 0.0);
        if (payload.packagingCost !== undefined) dataToUpdate.packagingCost = parseLocaleFloat(payload.packagingCost, 0.0);
        if (payload.bdoEprCost !== undefined) dataToUpdate.bdoEprCost = parseLocaleFloat(payload.bdoEprCost, 0.0);
        if (payload.outboundTransportCost !== undefined) dataToUpdate.outboundTransportCost = parseLocaleFloat(payload.outboundTransportCost, 0.0);
        if (payload.weight !== undefined) dataToUpdate.weight = parseLocaleFloat(payload.weight, 0.0);
        if (payload.length !== undefined) dataToUpdate.length = parseLocaleFloat(payload.length, 0.0);
        if (payload.width !== undefined) dataToUpdate.width = parseLocaleFloat(payload.width, 0.0);
        if (payload.height !== undefined) dataToUpdate.height = parseLocaleFloat(payload.height, 0.0);
        if (payload.taxRate !== undefined) dataToUpdate.taxRate = parseLocaleFloat(payload.taxRate, 23.0);
        if (payload.stockErpUnits !== undefined) dataToUpdate.stockErpUnits = parseLocaleInt(payload.stockErpUnits, 0);
        if (payload.stockWmsUnits !== undefined) dataToUpdate.stockWmsUnits = parseLocaleInt(payload.stockWmsUnits, 0);
        
        dataToUpdate.lastContentSource = 'PIM_UI_MANUAL';

        if (dataToUpdate.allegroCategoryId !== undefined) {
            const cleanCatId = trimOrNull(dataToUpdate.allegroCategoryId);
            dataToUpdate.allegroCategoryId = cleanCatId;
        }

        const effectiveCatIdForNorm = dataToUpdate.allegroCategoryId !== undefined
            ? dataToUpdate.allegroCategoryId
            : ownedProduct.allegroCategoryId;
        if (skipMediaFields) {
            delete dataToUpdate.images;
            delete dataToUpdate.imageUrl;
            delete dataToUpdate.descriptionHtml;
        } else {
            if (payload.imageUrl !== undefined) {
                dataToUpdate.imageUrl = trimOrNull(payload.imageUrl);
            }
            if (payload.descriptionHtml !== undefined && typeof payload.descriptionHtml === 'string' && payload.descriptionHtml.trim() === '') {
                dataToUpdate.descriptionHtml = null;
            }
        }
        if (dataToUpdate.features && typeof dataToUpdate.features === 'object' && !Array.isArray(dataToUpdate.features)) {
            if (effectiveCatIdForNorm) {
                dataToUpdate.features = await normalizeFeaturesAgainstCategoryId(
                    dataToUpdate.features,
                    effectiveCatIdForNorm,
                    dataToUpdate.name || ownedProduct.name || ''
                );
            }
            dataToUpdate.features = preserveExistingLabelImagesInFeatures(
                ownedProduct.features,
                dataToUpdate.features
            );
        }

        const updatedProduct = await prisma.product.update({
            where: { id: req.params.id },
            data: dataToUpdate,
            select: LIGHT_PRODUCT_MUTATION_SELECT
        });
        invalidateCatalogThumbCache(req.params.id);
        
        EventBus.publish('PRODUCT_DATA_UPDATED', { product: updatedProduct, source: 'PIM_UI_UPDATE' });
        
        res.status(200).json(updatedProduct);
    } catch (error) { 
        console.error("PATCH error:", error);
        res.status(500).json({ error: 'Blad edycji produktu: ' + error.message, details: error.message }); 
    }
});

app.delete('/api/products/:id', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    if (req.user.role !== 'ADMIN' && req.user.department !== 'PREZES') return res.status(403).json({ error: 'Brak uprawnień do usuwania produktów' });
    try {
        const ownedProduct = await prisma.product.findFirst({
            where: { id: req.params.id, workspaceId: req.workspaceId },
            select: { id: true, ean: true, workspaceId: true }
        });
        if (!ownedProduct) return res.status(404).json({ error: 'Produkt nie istnieje w wybranym kliencie.' });

        await prisma.campaign.updateMany({
            where: { productId: ownedProduct.id },
            data: { productId: null }
        }).catch(() => {});

        await prisma.product.delete({ where: { id: ownedProduct.id } });
        invalidateCatalogThumbCache(ownedProduct.id);

        if (ownedProduct.ean) {
            await prisma.agentQueue.deleteMany({
                where: ownedProduct.workspaceId
                    ? { workspaceId: ownedProduct.workspaceId, ean: ownedProduct.ean }
                    : { ean: ownedProduct.ean }
            }).catch(() => {});
            cleanupProductPipelineArtifacts({
                ean: ownedProduct.ean,
                workspaceId: ownedProduct.workspaceId,
                isDefaultWorkspace: Boolean(req.workspace?.isDefault)
            });
        }

        EventBus.publish('PRODUCT_DATA_UPDATED', { product: { id: ownedProduct.id, ean: ownedProduct.ean, deleted: true }, source: 'PIM_UI_DELETE' });
        res.status(200).json({ status: 'Deleted', id: ownedProduct.id, ean: ownedProduct.ean });
    } catch (error) {
        console.error("DELETE product error:", error);
        res.status(500).json({ error: 'Błąd usuwania produktu', details: error.message });
    }
});

// --- PIM AI SEARCH ---
app.post('/api/products/ai-search', authenticateToken, async (req, res) => {
    try {
        const { query, products } = req.body;
        if (!query) return res.status(400).json({ error: 'Brak zapytania AI' });
        if (!products || !Array.isArray(products)) return res.status(400).json({ error: 'Brak listy produktów z frontendu' });
        
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({ model: "gemini-3.1-pro-preview" }); 
        
        const prompt = `Jesteś asystentem w systemie ERP Nexus.
Otrzymujesz polecenie wyszukania/filtrowania produktów: "${query}"

Oto lista produktów w formacie JSON (pole dqsTotal oznacza Data Quality):
${JSON.stringify(products)}

Zwróć TYLKO I WYŁĄCZNIE tablicę ID produktów (jako poprawny JSON, np. ["id1", "id2"]), które pasują do zapytania. Nie dodawaj żadnego tekstu przed ani po tablicy, bez znaczników markdowna.`;

        const result = await model.generateContent(prompt);
        if (result.response && result.response.usageMetadata) {
            const AiMetricsService = require('./core/ai.metrics.service');
            await AiMetricsService.logUsage("Agent_AI_Search", "gemini-3.1-pro-preview", result.response.usageMetadata, true, 1);
        }
        let text = result.response.text();
        text = text.replace(/```json/g, '').replace(/```/g, '').trim();
        
        let ids = [];
        try {
            ids = JSON.parse(text);
        } catch (e) {
            console.error("Błąd parsowania AI:", text);
        }
        res.status(200).json({ ids });
    } catch (error) {
        console.error("AI Search Error:", error);
        res.status(500).json({ error: 'Błąd podczas wyszukiwania AI' });
    }
});

// --- PIM: GŁĘBOKA SYNCHRONIZACJA Z BASELINKER ---
app.post('/api/products/baselinker-sync/:ean', authenticateToken, resolveWorkspaceContext, async (req, res) => {
    try {
        const cleanEan = String(req.params.ean || '').trim();
        const wsContext = { workspaceId: req.workspaceId };
        
        const product = await resolveProductByIdOrEan(prisma, { ean: cleanEan, workspaceId: req.workspaceId });
        if (!product) {
            return res.status(404).json({ error: `Produkt z EAN ${cleanEan} nie istnieje w lokalnej bazie Nexusa dla wybranego klienta.` });
        }

        // KROK 1: Wydobycie cyfrowego klucza architektury systemu z PIM (Wymuszenie 2-step dance)
        const { inventoryId, productId } = await BaseLinkerService.fetchProductIdByEan(cleanEan, null, wsContext);

        // KROK 2: Dekompozycja potężnych danych
        const deepData = await BaseLinkerService.fetchDeepProductData(inventoryId, productId, wsContext);

        // KROK 3: Aktualizacja bazy Nexusa z zachowaniem pierwszeństwa danych z etykiety
        const existingFeatures = (product && typeof product.features === 'object') ? product.features : {};
        const mergedFeatures = mergeFeaturesWithLabelPrecedence(existingFeatures, deepData.features || {});
        
        const updated = await prisma.product.update({
            where: { id: product.id },
            data: {
                baselinkerInventoryId: deepData.baselinkerInventoryId,
                baselinkerId: deepData.baselinkerId,
                descriptionHtml: deepData.descriptionHtml,
                features: mergedFeatures,
                images: deepData.images,
                weight: deepData.weight,
                length: deepData.length,
                width: deepData.width,
                height: deepData.height,
                taxRate: deepData.taxRate,
                videoUrl: deepData.videoUrl,
                attachments: deepData.attachments,
                stockErpUnits: deepData.stockErpUnits,
                stockWmsUnits: deepData.stockWmsUnits,
                isSynced: true,
                stock: deepData.stock // Aktualizacja globalnego stocku w tle
            }
        });

        res.status(200).json(updated);
    } catch (error) {
        console.error("[PIM Sync] Error:", error.message);
        res.status(500).json({ error: error.message });
    }
});

// --- ECO BOM API ---
app.get('/api/eco/materials', authenticateToken, async (req, res) => {
    try {
        const materials = await prisma.ecoMaterial.findMany({ orderBy: { name: 'asc' } });
        res.status(200).json(materials);
    } catch (error) { res.status(500).json({ error: 'Blad pobierania stawek' }); }
});

app.post('/api/eco/materials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const { name, ratePerKg } = req.body;
        const newMat = await prisma.ecoMaterial.create({ data: { name, ratePerKg: parseFloat(ratePerKg) || 0.0 } });
        res.status(201).json(newMat);
    } catch (error) { res.status(500).json({ error: 'Blad zapisu stawki' }); }
});

app.patch('/api/eco/materials/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        const { ratePerKg, name } = req.body;
        const updated = await prisma.ecoMaterial.update({
            where: { id: req.params.id },
            data: { ratePerKg: parseFloat(ratePerKg), name }
        });
        res.status(200).json(updated);
    } catch (error) { res.status(500).json({ error: 'Blad edycji stawki' }); }
});

app.delete('/api/eco/materials/:id', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Brak uprawnien' });
    try {
        await prisma.ecoMaterial.delete({ where: { id: req.params.id } });
        res.status(200).json({ status: 'Deleted' });
    } catch (error) { res.status(500).json({ error: 'Blad usuwania stawki' }); }
});

app.get('/api/products/:productId/bom', authenticateToken, async (req, res) => {
    try {
        const boms = await prisma.productBom.findMany({
            where: { productId: req.params.productId },
            include: { material: true }
        });
        res.status(200).json(boms);
    } catch (error) { res.status(500).json({ error: 'Blad pobierania BOM' }); }
});

app.post('/api/products/:productId/bom', authenticateToken, async (req, res) => {
    try {
        const { materialId, weightGrams } = req.body;
        const newBom = await prisma.productBom.create({
            data: { productId: req.params.productId, materialId, weightGrams: parseFloat(weightGrams) || 0.0 },
            include: { material: true }
        });
        res.status(201).json(newBom);
    } catch (error) { res.status(500).json({ error: 'Blad zapisu elementu BOM' }); }
});

app.delete('/api/products/:productId/bom/:bomId', authenticateToken, async (req, res) => {
    try {
        await prisma.productBom.delete({ where: { id: req.params.bomId } });
        res.status(200).json({ status: 'Deleted' });
    } catch (error) { res.status(500).json({ error: 'Blad usuwania z BOM' }); }
});


// Globalny Łapacz Błędów (Tarcza Anty-Crashowa)
const errorHandler = require('./middleware/error.middleware');
const { startEmailListener } = require('./modules/email/imap.listener');
app.use(errorHandler);

// --- URUCHOMIENIE SERWERA ---
// Podmiana z app.listen na server.listen (obsługa WebSockets)
if (require.main === module) {
    server.listen(PORT, () => {
        console.log(`[🚀] NeS Backend & WebSocket (Socket.IO) operuje na porcie: ${PORT}`);
        
        // Inicjalizacja nasłuchu IMAP w tle dla skrzynek pracowniczych
        startEmailListener();
    });
    
    // Ochrona przed Gateway Timeout dla długich operacji Generatywnego AI (Photoroom, Lifestyle, EAN Pipeline)
    server.setTimeout(600000); // 10 minut
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
}
// --- RĘCZNY WYZWALACZ SENTINELA ---
app.post('/api/allegro-sentinel/trigger', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'ADMIN' && req.user.department !== 'PREZES') {
            return res.status(403).json({ error: 'Brak uprawnień do wyzwalania Sentinela.' });
        }
        // Uruchamiamy w tle, żeby nie blokować odpowiedzi
        console.log('[SENTINEL] Zablokowano ręczne wyzwolenie: Agent_Ads_Sentinel jest wyłączony.');
        return res.status(200).json({ message: 'Agent Allegro Sentinel (Deep Research) jest wyłączony.', disabled: true });
    } catch (err) {
        res.status(500).json({ error: 'Błąd wyzwalania Sentinela' });
    }
});

// --- TŁO: CRON JOB BASELINKER SYNC (FAZA 33 - Multi-Workspace, wyłącznie stany i ceny!) ---
cron.schedule('0 5 * * *', async () => {
    console.log('[CRON Worker] Uruchamiam cykliczną synchronizację stanów/cen z BaseLinkerem (05:00 AM)...');
    try {
        const activeWorkspaces = await prisma.workspace.findMany({ where: { isActive: true }, select: { id: true, name: true } });
        for (const ws of activeWorkspaces) {
            try {
                const resolvedBl = await resolveBaseLinkerToken(prisma, { workspaceId: ws.id });
                if (!resolvedBl.token || resolvedBl.token.length < 5) continue;
                const blCronToken = resolvedBl.token;

                // Namierz Default Inventory
                const invFormData = new URLSearchParams();
                invFormData.append('method', 'getInventories');
                invFormData.append('parameters', JSON.stringify({}));
                const invRes = await fetch('https://api.baselinker.com/connector.php', { method: 'POST', headers: { 'X-BLToken': blCronToken }, body: invFormData });
                const invData = await invRes.json();
                if (invData.status !== 'SUCCESS' || !invData.inventories || invData.inventories.length === 0) continue;
                const targetInventoryId = invData.inventories[0].inventory_id;

                // Baza PIM Nexusa - Znajdź połączone artykuły wybranego klienta
                const linkedProducts = await prisma.product.findMany({
                    where: { workspaceId: ws.id, baselinkerId: { not: null } }
                });
                if (linkedProducts.length === 0) continue;

                // Zabezpieczenie przed limitami poprzez paczkowanie zapytań (paginacja tablic w pamięci RAM)
                for (let i = 0; i < linkedProducts.length; i += 100) {
                    const chunk = linkedProducts.slice(i, i + 100);
                    const chunkIds = chunk.map(p => p.baselinkerId);

                    const reqFormData = new URLSearchParams();
                    reqFormData.append('method', 'getInventoryProductsData');
                    reqFormData.append('parameters', JSON.stringify({ "inventory_id": targetInventoryId, "products": chunkIds }));

                    const chunkRes = await fetch('https://api.baselinker.com/connector.php', { method: 'POST', headers: { 'X-BLToken': blCronToken }, body: reqFormData });
                    const chunkData = await chunkRes.json();

                    if (chunkData.status === 'SUCCESS' && chunkData.products) {
                        for (const p of chunk) {
                            const zew = chunkData.products[p.baselinkerId];
                            if (zew) {
                                let zewStock = p.stock;
                                if (zew.stock) zewStock = Object.values(zew.stock).reduce((a, b) => a + Number(b), 0);

                                let zewSalePrice = p.salePrice;
                                if (zew.prices && Object.keys(zew.prices).length > 0) zewSalePrice = parseFloat(zew.prices[Object.keys(zew.prices)[0]]);

                                await prisma.product.update({
                                    where: { id: p.id },
                                    data: { stock: zewStock, salePrice: zewSalePrice }
                                });
                            }
                        }
                    }

                    // Ochrona przed Rate Limitem (API limit = max 100 req / minute dla niektórych endpoints)
                    await new Promise(r => setTimeout(r, 1500));
                }
                console.log(`[CRON Worker] Synchronizacja BaseLinkera dla klienta "${ws.name}" (${ws.id}) zakończona sukcesem ✅`);
            } catch (wsErr) {
                console.error(`[CRON Worker] Błąd synchronizacji BaseLinker dla klienta "${ws.name}" (${ws.id}):`, wsErr.message);
            }
        }
    } catch (eee) {
        console.error('[CRON Worker] Zakończono nieznane zadanie lub wystąpił błąd synchronizacji BaseLinker:', eee.message);
    }
});

// --- TŁO: CRON JOB AI SENTINEL (WYDAWCA) ---
// Uruchamia się codziennie o 6:00 rano, by optymalizować nowo wrzucone posty SMI pod kalendarz i akcje promocyjne.
cron.schedule('0 6 * * *', async () => {
    try {
        await sentinelService.runSentinelOptimization();
    } catch (err) {
        console.error('[CRON] Błąd w module Campaign Sentinel:', err.message);
    }
});

// --- TŁO: CRON JOB ALLEGRO SENTINEL (DEEP RESEARCH) ---
if (allegroSentinelService.SENTINEL_ENABLED) allegroSentinelService.initSentinel();

// Nodemon Auto-Wakeup trigger
// Nodemon Auto-Wakeup trigger

// Graceful Shutdown - Naprawa zombiaków EADDRINUSE na Windowsie
const gracefulShutdown = async (signal) => {
    console.log(`[SHUTDOWN] Otrzymano sygnał ${signal}. Zatrzymywanie serwera...`);
    
    try {
        await prisma.$disconnect();
        console.log('[SHUTDOWN] Bezpiecznie rozłączono Prisma ORM.');
    } catch (e) {
        console.error('[SHUTDOWN] Błąd podczas odłączania Prisma:', e);
    }

    server.close(() => {
        console.log('[SHUTDOWN] Zamknięto aktywne połączenia HTTP.');
        process.exit(0);
    });

    // Zabezpieczenie przed wiszącymi połączeniami (Keep-Alive), które blokują server.close()
    setTimeout(() => {
        console.error('[SHUTDOWN] Wymuszanie zamknięcia procesu (timeout 3000ms z powodu wiszących połączeń).');
        process.exit(0);
    }, 3000);
};

process.once('SIGUSR2', () => gracefulShutdown('SIGUSR2'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = { app, server };

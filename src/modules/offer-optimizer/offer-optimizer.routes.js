const express = require('express');
const router = express.Router();
const controller = require('./offer-optimizer.controller');
const vonHalskyController = require('./vonhalsky.controller');
const multer = require('multer');

// Rezerwujemy szybki RAM buffor dla obrazu bez jego zapisu na dysk
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 } // Do 15 MB na "długie" zrzuty Allegro z rozszerzenia
});

// Zakładając, że na poziomie głównego `server.js` na te endpointy i tak jest nakładany middleware authMiddleware 
// który chroni całą apikację (tzw. authenticateToken).
// Zatem definiujemy tylko same ścieżki i podpinamy metody:

router.post('/start', controller.startOptimization);
router.post('/analyze-single', express.json({ limit: '50mb' }), controller.analyzeSingle);
router.get('/status/:jobId', controller.checkStatus);
router.post('/regenerate-title', express.json({ limit: '5mb' }), controller.regenerateTitle);
router.get('/proxy-image', controller.proxyImage);
router.post('/save-draft', express.json({ limit: '50mb' }), controller.saveDraft);
router.post('/validate-baselinker-export', express.json({ limit: '50mb' }), controller.validateBaselinkerExport);
router.post('/export-baselinker', express.json({ limit: '50mb' }), controller.exportToBaselinker);
router.get('/allegro-offers/search', controller.searchAllegroOffers);
router.post('/validate-allegro-params-export', express.json({ limit: '50mb' }), controller.validateAllegroParamsExport);
router.post('/export-allegro-params', express.json({ limit: '50mb' }), controller.exportAllegroParams);
router.post('/validate-allegro-content-export', express.json({ limit: '50mb' }), controller.validateAllegroContentExport);
router.post('/export-allegro-content', express.json({ limit: '50mb' }), controller.exportAllegroContent);
router.get('/vonhalsky/categories', vonHalskyController.listCategories);
router.get('/vonhalsky/categories/:categoryId/attributes', vonHalskyController.getCategoryAttributesEndpoint);
router.get('/vonhalsky/offers/search', vonHalskyController.searchOffersAndHints);
router.post('/validate-vonhalsky-export', express.json({ limit: '50mb' }), vonHalskyController.validateVonHalskyExport);
router.post('/export-vonhalsky', express.json({ limit: '50mb' }), vonHalskyController.exportToVonHalsky);
router.post('/generate-lifestyle', express.json({ limit: '50mb' }), controller.generateLifestyle);
router.get('/generate-lifestyle/status/:jobId', controller.checkLifestyleStatus);
router.post('/extract-labels', express.json({ limit: '50mb' }), controller.extractLabels);
router.post('/extract-back-label', express.json({ limit: '50mb' }), controller.extractBackLabel);
router.post('/pipeline/trigger', express.json({ limit: '50mb' }), controller.triggerUltimatePipeline);
router.get('/pipeline/status/:ean', controller.checkPipelineStatus);

// RAG / Supervisor Endpoints
router.post('/knowledge/ingest', express.json({ limit: '10mb' }), controller.ingestKnowledgeDocument);
router.get('/knowledge/list', controller.listKnowledgeDocuments);
router.delete('/knowledge/:title', controller.deleteKnowledgeDocument);

// Narzędzia
router.post('/italian-frame', upload.single('image'), controller.generateItalianFrame);

// Ślad dowodowy zmian na ofertach / produktach (BaseLinker API + Allegro REST API + Nexus Audit)
router.get('/evidence/meta', controller.getEvidenceMetadata);
router.post('/evidence/start', express.json({ limit: '2mb' }), controller.startOfferEvidence);
router.get('/evidence/status/:jobId', controller.getOfferEvidenceStatus);
router.post('/evidence/cancel/:jobId', controller.cancelOfferEvidence);

module.exports = router;

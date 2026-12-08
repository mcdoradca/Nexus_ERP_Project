import React, { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import { TitleValidator } from './components/HitlReviewer/TitleValidator';
import { StrictWysiwyg } from './components/HitlReviewer/StrictWysiwyg';
import { TileSimulator } from './components/HitlReviewer/TileSimulator';
import { ImageUploadBox } from './components/SingleAuctionFetcher/ImageUploadBox';
import { PhotographicAuditorCard } from './components/VisionFeedback/PhotographicAuditorCard';
import { VonHalskyExportModal } from './VonHalskyExportModal';
import { requestLifestyleGeneration } from './services/lifestyleImageService';
import { describeBaselinkerError, describeAutofillError } from '../../utils';
import {
  normalizeParamKeyToken,
  normalizeNumericValueForAllegroParam,
  normalizeFeaturesForAllegroSchema,
  validateNumericAllegroParamValue,
  getNumericPlaceholderForParam,
  sanitizeScentValueFrontend,
  detectLabelAllegroConflicts,
  syncFeaturesFromLabelTruth,
  syncLinkedFeatureOnEdit,
  stripHeavyImagesFromFeatures,
  mergeLabelExtractionResponseIntoFeatures,
  BACK_LABEL_SLOT_KEYS,
  BACK_LABEL_LEGACY_ALIAS_KEYS_FE,
  getBackLabelSlotsFromFeatures,
  clearProductLocalDrafts,
  shouldUseLocalDraftOverDb
} from './utils/allegroParamFormatter';
import { 
  Rocket, ShieldAlert, Cpu, Type, X, Download, RefreshCw, Save, Send, Database, Box, Tag, Layers, TrendingUp, Search,
  Hash, CloudLightning, Loader2, Package, Image, PlayCircle, FileText, CheckCircle2, Zap,
  Target, DollarSign, Plus, Trash2, Cloud, ChevronLeft, ChevronRight, AlertTriangle, Sparkles
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.PROD ? window.location.origin : 'http://localhost:3001');

const normalizeDictToken = (value) => String(value ?? '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

const splitAllegroMultiChoiceValue = (rawVal, dictionary = []) => {
    const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal).trim();
    if (!strVal) {
        return { validSelected: [], unknownTokens: [] };
    }
    const dictLookup = new Map();
    if (Array.isArray(dictionary)) {
        for (const item of dictionary) {
            const label = typeof item?.value === 'string' ? item.value : String(item?.value ?? '');
            const norm = normalizeDictToken(label);
            if (norm && !dictLookup.has(norm)) {
                dictLookup.set(norm, label);
            }
        }
    }
    const exactFull = dictLookup.get(normalizeDictToken(strVal));
    if (exactFull !== undefined) {
        return { validSelected: [exactFull], unknownTokens: [] };
    }
    const tokens = strVal.split(/[;,|]/).map(s => s.trim()).filter(Boolean);
    const validSelected = [];
    const unknownTokens = [];
    for (const tok of tokens) {
        const matched = dictLookup.get(normalizeDictToken(tok));
        if (matched !== undefined) {
            if (!validSelected.includes(matched)) validSelected.push(matched);
        } else {
            unknownTokens.push(tok);
        }
    }
    return { validSelected, unknownTokens };
};

// Wklejenie komponentu ImageModal (ze starego OfferOptimizerView)
const ImageModal = ({ url, onClose }) => {
    const [imgError, setImgError] = useState(false);
    const [useDirectUrl, setUseDirectUrl] = useState(false);
    
    useEffect(() => {
        setImgError(false);
        setUseDirectUrl(false);
    }, [url]);
    
    if (!url) return null;

    const token = localStorage.getItem('aps_token') || localStorage.getItem('token') || '';
    const proxyUrl = url.startsWith('http') ? `${import.meta.env.PROD ? '' : `http://${window.location.hostname}:3001`}/api/offer-optimizer/proxy-image?url=${encodeURIComponent(url)}&token=${token}` : url;

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/90 backdrop-blur-md p-4" onClick={onClose}>
            <div className="relative max-w-5xl w-full h-full flex flex-col items-center justify-center" onClick={e => e.stopPropagation()}>
                <button onClick={onClose} className="absolute top-4 right-4 bg-white/10 hover:bg-white/20 text-white rounded-xl p-2 transition-colors">
                    <X className="w-6 h-6" />
                </button>
                {!imgError ? (
                    <img 
                        src={proxyUrl} 
                        alt="Powiększenie" 
                        className="max-w-full max-h-[80vh] object-contain shadow-2xl rounded-xl" 
                        onError={() => setImgError(true)}
                    />
                ) : (
                    <div className="flex flex-col items-center text-center text-slate-400 p-8 border border-slate-700 rounded-xl bg-slate-900/50">
                        <ShieldAlert className="w-16 h-16 mb-4 text-rose-500/50" />
                        <span className="text-sm font-bold uppercase tracking-widest leading-relaxed">
                            Podgląd niedostępny<br/>(Link źródłowy wygasł lub został zablokowany przez serwer CORS)
                        </span>
                    </div>
                )}
                <div className="mt-8 flex space-x-4">
                    <button 
                        onClick={async () => {
                            try {
                                if (url.startsWith('data:image/')) {
                                    const a = document.createElement('a');
                                    a.href = url;
                                    a.download = 'nexus_lifestyle.jpg';
                                    document.body.appendChild(a);
                                    a.click();
                                    document.body.removeChild(a);
                                    return;
                                }

                                const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.PROD ? window.location.origin : 'http://localhost:3001');
                                const token = localStorage.getItem('aps_token') || localStorage.getItem('token') || '';
                                const res = await fetch(`${API_URL}/api/offer-optimizer/proxy-image?url=${encodeURIComponent(url)}`, {
                                    headers: { 'Authorization': `Bearer ${token}` }
                                });
                                
                                if (!res.ok) throw new Error("Proxy fetch failed");

                                const blob = await res.blob();
                                const blobUrl = window.URL.createObjectURL(blob);
                                const a = document.createElement('a');
                                a.href = blobUrl;
                                a.download = 'nexus_image.jpg';
                                document.body.appendChild(a);
                                a.click();
                                document.body.removeChild(a);
                                window.URL.revokeObjectURL(blobUrl);
                            } catch (e) {
                                alert("Błąd pobierania zdjęcia: " + e.message);
                            }
                        }}
                        className="flex items-center px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white font-black uppercase tracking-widest text-xs rounded-lg shadow-lg transition-colors"
                    >
                        <Download className="w-4 h-4 mr-2" /> Pobierz na dysk
                    </button>
                </div>
            </div>
        </div>
    );
};



const DEFAULT_SEKCJA_7 = '<p>Produkt pochodzi z włoskiej dystrybucji i jest dostarczany w fabrycznym, szczelnie zamkniętym opakowaniu producenta. Przed pierwszym użyciem zapoznaj się z etykietą oraz zaleceniami zamieszczonymi na opakowaniu.</p>';

export const UnifiedProductPipelineView = ({ 
  socket, 
  currentUser,
  token,
  editingProduct, 
  setEditingProduct,
  onClose,
  fetchAppGlobalData,
  activeWorkspace = null
}) => {
    // === STANY PIM ===
    const [newProductForm, setNewProductForm] = useState({
        ean: '', sku: '', name: '', brandId: '', stock: 0, salePrice: 0, basePrice: 0, 
        inboundTransportCost: 0, packagingCost: 0, bdoEprCost: 0, outboundTransportCost: 0, 
        status: 'Aktywny', subiektId: '', baselinkerId: '',
        weight: 0, length: 0, width: 0, height: 0, taxRate: 23,
        images: [], videoUrl: '', descriptionHtml: '', features: {}, 
        stockErpUnits: 0, stockWmsUnits: 0
    });
    const [autofillEanLoading, setAutofillEanLoading] = useState(false);
    const [skipBaselinkerMediaOnAutofill, setSkipBaselinkerMediaOnAutofill] = useState(false);
    const [fetchBaselinkerIdLoading, setFetchBaselinkerIdLoading] = useState(false);
    const [brandSearchTerm, setBrandSearchTerm] = useState('');
    const [isBrandDropdownOpen, setIsBrandDropdownOpen] = useState(false);
    const [categorySchema, setCategorySchema] = useState(null);
    const [isLoadingCategorySchema, setIsLoadingCategorySchema] = useState(false);
    const [categorySchemaError, setCategorySchemaError] = useState(null);
    const [categorySchemaRefreshRev, setCategorySchemaRefreshRev] = useState(0);
    const forceCategoryRefreshRef = useRef(false);
    const [featuresHydrationRev, setFeaturesHydrationRev] = useState(0);
    const categorySchemaRef = useRef(null);
    const [brands, setBrands] = useState([]);
    
    const wsContentProfile = activeWorkspace?.settings?.contentProfile || null;
    const workspaceDefaultSekcja7 = (wsContentProfile?.defaultSekcja7 && String(wsContentProfile.defaultSekcja7).trim())
        ? wsContentProfile.defaultSekcja7
        : DEFAULT_SEKCJA_7;

    // === STANY PIPELINE (OFFER OPTIMIZER) ===
    const [isDashboardActive, setIsDashboardActive] = useState(false);
    const [productData, setProductData] = useState(null); 

    const [liveTitle, setLiveTitle] = useState("");
    const [liveEan, setLiveEan] = useState("");
    const [editorHtml, setEditorHtml] = useState({ sekcja1: "", sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: workspaceDefaultSekcja7 });
    const [editorKey, setEditorKey] = useState(0);
    const [visionTickets, setVisionTickets] = useState(() => [
        { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null },
        { originalUrl: 'Wymagane nowe zdjęcie (nr 2)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
        { originalUrl: 'Wymagane nowe zdjęcie (nr 3)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
        { originalUrl: 'Wymagane nowe zdjęcie (nr 4)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
        { originalUrl: 'Wymagane nowe zdjęcie (nr 5)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
        { originalUrl: 'Wymagane nowe zdjęcie (nr 6)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null }
    ]);
    const [viewingImageUrl, setViewingImageUrl] = useState(null);
    const [generatingSlots, setGeneratingSlots] = useState({});
    const [slotTrendReports, setSlotTrendReports] = useState({});
    const [autoGenerateLifestyle, setAutoGenerateLifestyle] = useState(true);
    const [pipelineStatus, setPipelineStatus] = useState('IDLE');
    const [pipelineStep, setPipelineStep] = useState('');
    
    // NOWE STANY WIZUALIZACJI AGENTA
    const [pipelinePhase, setPipelinePhase] = useState('');
    const [activeNodes, setActiveNodes] = useState([]);

    // Watchdog ochrony przed zawieszeniem fazy inicjalizacji (brak zdarzeń WebSocket / restart PM2)
    useEffect(() => {
        let timer = null;
        if (pipelineStatus === 'THINKING' && (pipelinePhase === 'INICJALIZACJA SYSTEMU' || activeNodes.includes('INICJALIZACJA'))) {
            timer = setTimeout(() => {
                setPipelineStatus('ERROR');
                alert("Przekroczono czas oczekiwania na inicjalizację potoku (25s). Backend lub połączenie WebSocket nie odpowiedziały na czas. Spróbuj kliknąć 'Zapisz PIM i Uruchom Agenta' ponownie.");
            }, 25000);
        }
        return () => {
            if (timer) clearTimeout(timer);
        };
    }, [pipelineStatus, pipelinePhase, activeNodes]);
    const [nodeStatuses, setNodeStatuses] = useState({});
    const [pipelineLogs, setPipelineLogs] = useState([]);
    const [hitlAlert, setHitlAlert] = useState(null);
    const [accumulatedHitlOverrides, setAccumulatedHitlOverrides] = useState([]);
    
    const [isRegeneratingTitle, setIsRegeneratingTitle] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [isSavingDraft, setIsSavingDraft] = useState(false);
    const [showExportConfirm, setShowExportConfirm] = useState(false);
    const [isPimCollapsed, setIsPimCollapsed] = useState(false);
    
    // NOWE STANY EKSPORTU BASELINKER
    const [isValidatingExport, setIsValidatingExport] = useState(false);
    const [exportValidationResult, setExportValidationResult] = useState(null);
    const [baselinkerAccounts, setBaselinkerAccounts] = useState([]);
    const [baselinkerAccountId, setBaselinkerAccountId] = useState('');
    const [blConfirmStep, setBlConfirmStep] = useState(0);
    const [isExtractingFrontLabel, setIsExtractingFrontLabel] = useState(false);
    const [isExtractingBackLabel, setIsExtractingBackLabel] = useState(false);
    const [isExtractingBothLabels, setIsExtractingBothLabels] = useState(false);
    const [labelOcrDiagnostics, setLabelOcrDiagnostics] = useState(null);
    const [showLabelSsotDetails, setShowLabelSsotDetails] = useState(false);
    const frontImageFileInputRef = useRef(null);
    const backImageFileInputRefs = useRef(BACK_LABEL_SLOT_KEYS.map(() => null));

    // STANY EKSPORTU PARAMETRÓW ORAZ OPISU I ZDJĘĆ BEZPOŚREDNIO DO ALLEGRO REST API
    const [allegroAccounts, setAllegroAccounts] = useState([]);
    const [allegroAccountId, setAllegroAccountId] = useState('');
    const [allegroOfferId, setAllegroOfferId] = useState('');
    const [allegroOfferCandidates, setAllegroOfferCandidates] = useState([]);
    const [isSearchingAllegroOffer, setIsSearchingAllegroOffer] = useState(false);
    const [isValidatingAllegroParams, setIsValidatingAllegroParams] = useState(false);
    const [isExportingAllegroParams, setIsExportingAllegroParams] = useState(false);
    const [allegroParamsValidationResult, setAllegroParamsValidationResult] = useState(null);
    const [showAllegroParamsModal, setShowAllegroParamsModal] = useState(false);
    const [allegroParamsConfirmStep, setAllegroParamsConfirmStep] = useState(0);
    const [allegroParamsIncludeTitle, setAllegroParamsIncludeTitle] = useState(true);
    const [allegroIncludeSafety, setAllegroIncludeSafety] = useState(true);
    const [allegroCustomSafetyText, setAllegroCustomSafetyText] = useState('');
    const [allegroIncludeComposition, setAllegroIncludeComposition] = useState(true);
    const [allegroPreviewDirty, setAllegroPreviewDirty] = useState(false);

    // STANY EKSPORTU OPISU I ZDJĘĆ DO ALLEGRO REST API
    const [isValidatingAllegroContent, setIsValidatingAllegroContent] = useState(false);
    const [isExportingAllegroContent, setIsExportingAllegroContent] = useState(false);
    const [allegroContentValidationResult, setAllegroContentValidationResult] = useState(null);
    const [showAllegroContentModal, setShowAllegroContentModal] = useState(false);
    const [allegroContentConfirmStep, setAllegroContentConfirmStep] = useState(0);
    const [allegroExportIncludeImages, setAllegroExportIncludeImages] = useState(true);
    const [allegroExportIncludeDescription, setAllegroExportIncludeDescription] = useState(true);
    const [allegroContentIncludeTitle, setAllegroContentIncludeTitle] = useState(true);
    const [allegroAiFlagsOverride, setAllegroAiFlagsOverride] = useState({});
    const [allegroContentPreviewDirty, setAllegroContentPreviewDirty] = useState(false);

    // STANY EKSPORTU DO INPOST VON HALSKY API
    const [vonHalskyAccounts, setVonHalskyAccounts] = useState([]);
    const [vonHalskyAccountId, setVonHalskyAccountId] = useState('');
    const [isValidatingVonHalsky, setIsValidatingVonHalsky] = useState(false);
    const [isExportingVonHalsky, setIsExportingVonHalsky] = useState(false);
    const [vonHalskyValidationResult, setVonHalskyValidationResult] = useState(null);
    const [showVonHalskyModal, setShowVonHalskyModal] = useState(false);

    useEffect(() => {
        if (allegroPreviewDirty) setAllegroParamsConfirmStep(0);
    }, [allegroPreviewDirty]);

    useEffect(() => {
        if (allegroContentPreviewDirty) setAllegroContentConfirmStep(0);
    }, [allegroContentPreviewDirty]);

    const handleExtractLabels = async (mode = 'both', overrideFrontImg = null, overrideBackSlots = null) => {
        if (isExtractingFrontLabel || isExtractingBackLabel || isExtractingBothLabels) {
            alert('Trwa już odczyt etykiety — poczekaj chwilę na zakończenie bieżącego skanu.');
            return;
        }

        const frontImg = overrideFrontImg || newProductForm?.features?.['Zdjęcie frontu opakowania'] || newProductForm?.imageUrl || '';
        const currentBackSlots = getBackLabelSlotsFromFeatures(newProductForm?.features || {});
        let effectiveBackSlots = currentBackSlots;
        if (Array.isArray(overrideBackSlots)) {
            effectiveBackSlots = BACK_LABEL_SLOT_KEYS.map((_, idx) => {
                const val = overrideBackSlots[idx];
                return typeof val === 'string' && val.trim() ? val.trim() : '';
            });
        } else if (typeof overrideBackSlots === 'string' && overrideBackSlots.trim()) {
            effectiveBackSlots = [overrideBackSlots.trim(), ...currentBackSlots.slice(1)];
        }
        const activeBackImages = effectiveBackSlots.filter(Boolean);

        if (mode === 'front' && !frontImg) {
            alert('Najpierw wgraj zdjęcie frontu opakowania (lub główną miniaturę).');
            return;
        }
        if (mode === 'back' && activeBackImages.length === 0) {
            alert('Najpierw wgraj przynajmniej jedno zdjęcie tyłu lub boku opakowania.');
            return;
        }
        if (mode === 'both' && !frontImg && activeBackImages.length === 0) {
            alert('Wgraj przynajmniej jedno zdjęcie etykiety (front lub tył/boki opakowania).');
            return;
        }

        if (mode === 'front') setIsExtractingFrontLabel(true);
        else if (mode === 'back') setIsExtractingBackLabel(true);
        else setIsExtractingBothLabels(true);

        try {
            const res = await axios.post(`${API_URL}/api/offer-optimizer/extract-labels`, {
                ean: (newProductForm?.ean ? String(newProductForm.ean).trim() : '') || (liveEan ? String(liveEan).trim() : ''),
                productId: editingProduct || undefined,
                frontImageUrl: (mode !== 'back' && frontImg) ? frontImg : undefined,
                backImageSlots: (mode !== 'front') ? effectiveBackSlots.map(v => v || null) : undefined,
                mode,
                currentFeatures: stripHeavyImagesFromFeatures(newProductForm?.features || {}),
                allegroCategoryId: newProductForm?.allegroCategoryId || undefined,
                productName: newProductForm?.name || undefined
            }, { headers: { Authorization: `Bearer ${token}` } });

            const diag = res.data?.ocrDiagnostics || (
                res.data?.updatedFeatures?.['Ostrzeżenie OCR (Etykieta)']
                    ? { ocrQualityWarning: res.data.updatedFeatures['Ostrzeżenie OCR (Etykieta)'] }
                    : null
            );
            if (mode !== 'front') {
                setLabelOcrDiagnostics(diag);
            }

            if (res.data && (res.data.found || diag?.ocrQualityWarning)) {
                setNewProductForm(prev => ({
                    ...prev,
                    features: mergeLabelExtractionResponseIntoFeatures(prev.features || {}, res.data, {
                        mode,
                        overrideFrontImg,
                        overrideBackSlots: mode !== 'front' ? effectiveBackSlots : null,
                        allegroSchema: categorySchema?.parameters || [],
                        productName: prev.name
                    })
                }));
                setFeaturesHydrationRev(r => r + 1);
            } else {
                alert('Agent Vision nie wykrył czytelnych danych na przekazanych zdjęciach. Upewnij się, że zdjęcia etykiet są wyraźne, lub uzupełnij pola ręcznie.');
            }
        } catch (err) {
            console.error('[Label Vision OCR] Błąd odczytu etykiet:', err);
            alert('Błąd odczytu etykiet przez Vision AI: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsExtractingFrontLabel(false);
            setIsExtractingBackLabel(false);
            setIsExtractingBothLabels(false);
        }
    };

    const handleExtractBackLabel = (overrideImageUrl) => handleExtractLabels('back', null, overrideImageUrl);

    const compressLabelFileToDataUrl = (file, callback, onError = () => {}) => {
        const reader = new FileReader();
        reader.onerror = () => onError();
        reader.onloadend = () => {
            const img = new window.Image();
            img.onerror = () => onError();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                const MAX_DIM = 2400; // Maksymalna ostrość pod drobny druk tabel dozowania i INCI
                let width = img.width;
                let height = img.height;
                if (width > height) {
                    if (width > MAX_DIM) {
                        height = Math.round(height * (MAX_DIM / width));
                        width = MAX_DIM;
                    }
                } else {
                    if (height > MAX_DIM) {
                        width = Math.round(width * (MAX_DIM / height));
                        height = MAX_DIM;
                    }
                }
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);
                const compressedBase64 = canvas.toDataURL('image/jpeg', 0.94);
                callback(compressedBase64);
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    };

    const compressLabelFileToDataUrlAsync = (file) => new Promise((resolve) => {
        compressLabelFileToDataUrl(file, resolve, () => resolve(null));
    });

    const handleFrontImageFileChange = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        compressLabelFileToDataUrl(file, (compressedBase64) => {
            setNewProductForm(prev => ({
                ...prev,
                features: {
                    ...(prev.features || {}),
                    'Zdjęcie frontu opakowania': compressedBase64
                }
            }));
        });
        e.target.value = '';
    };

    const handleBackSlotFileChange = async (slotIndex, e) => {
        const files = Array.from(e.target.files || []).slice(0, BACK_LABEL_SLOT_KEYS.length);
        e.target.value = '';
        if (files.length === 0) return;

        const compressedList = (await Promise.all(files.map(f => compressLabelFileToDataUrlAsync(f)))).filter(Boolean);
        if (compressedList.length === 0) return;

        setNewProductForm(prev => {
            const nextFeatures = { ...(prev.features || {}) };
            const targetKey = BACK_LABEL_SLOT_KEYS[slotIndex];
            nextFeatures[targetKey] = compressedList[0];

            if (compressedList.length > 1) {
                let extraIdx = 1;
                const order = [
                    ...BACK_LABEL_SLOT_KEYS.map((_, i) => i).filter(i => i > slotIndex),
                    ...BACK_LABEL_SLOT_KEYS.map((_, i) => i).filter(i => i < slotIndex)
                ];
                for (const candidateIdx of order) {
                    if (extraIdx >= compressedList.length) break;
                    const candidateKey = BACK_LABEL_SLOT_KEYS[candidateIdx];
                    if (!nextFeatures[candidateKey]) {
                        nextFeatures[candidateKey] = compressedList[extraIdx++];
                    }
                }
                for (const candidateIdx of order) {
                    if (extraIdx >= compressedList.length) break;
                    nextFeatures[BACK_LABEL_SLOT_KEYS[candidateIdx]] = compressedList[extraIdx++];
                }
            }

            return { ...prev, features: nextFeatures };
        });
    };

    const brandDropdownRef = useRef(null);

    const handleCreateBrandInline = async (name) => {
        if(!name) return;
        try {
            const brandRes = await axios.post(`${API_URL}/api/brands`, { name: name.trim() }, { headers: { Authorization: `Bearer ${token}` } });
            setBrands(prev => [...prev, brandRes.data]); 
            setNewProductForm(prev => ({ ...prev, brandId: brandRes.data.id }));
            setBrandSearchTerm(brandRes.data.name);
            setIsBrandDropdownOpen(false);
        } catch(err) { alert('Błąd tworzenia marki'); }
    };
    // Ładowanie marek oraz podłączonych kont BaseLinker / Allegro / Von Halsky klienta
    useEffect(() => {
        if (!token) return;
        axios.get(`${API_URL}/api/brands`, { headers: { Authorization: `Bearer ${token}` } })
            .then(res => setBrands(res.data))
            .catch(err => console.error("Błąd ładowania marek", err));

        axios.get(`${API_URL}/api/allegro/auth/accounts`, { headers: { Authorization: `Bearer ${token}` } })
            .then(res => {
                const list = Array.isArray(res.data?.accounts) ? res.data.accounts : [];
                setAllegroAccounts(list);
                if (list.length > 0) {
                    const defAcc = list.find(a => a.isDefault) || list[0];
                    setAllegroAccountId(prev => prev || defAcc.accountId);
                }
            })
            .catch(err => console.error("Błąd ładowania kont Allegro", err));

        if (activeWorkspace?.id) {
            axios.get(`${API_URL}/api/workspaces/${encodeURIComponent(activeWorkspace.id)}/integrations?provider=BASELINKER`, {
                headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': activeWorkspace.id }
            })
                .then(res => {
                    const list = Array.isArray(res.data?.accounts) ? res.data.accounts : [];
                    setBaselinkerAccounts(list);
                    if (list.length > 0) {
                        const defBl = list.find(a => a.isDefault) || list[0];
                        setBaselinkerAccountId(prev => prev || defBl.id);
                    }
                })
                .catch(err => console.error("Błąd ładowania kont BaseLinker", err));
        }

        axios.get(`${API_URL}/api/vonhalsky/accounts`, { headers: { Authorization: `Bearer ${token}` } })
            .then(res => {
                const list = Array.isArray(res.data?.accounts) ? res.data.accounts : [];
                setVonHalskyAccounts(list);
                if (list.length > 0) {
                    const defVh = list.find(a => a.isDefault) || list[0];
                    setVonHalskyAccountId(prev => prev || defVh.id);
                }
            })
            .catch(err => console.error("Błąd ładowania kont Von Halsky", err));
    }, [token, activeWorkspace?.id]);

    // Inicjalizacja PIM (Edycja) oraz Odzyskiwanie Wersji Roboczej
    const DRAFT_KEY = `nexus_pipeline_draft_${editingProduct || 'new'}`;

    const isValidMediaUrl = (url) => {
        if (!url || typeof url !== 'string') return false;
        const trimmed = url.trim();
        if (!trimmed) return false;
        if (
            trimmed.includes('Wymagane nowe zdjęcie') ||
            trimmed.includes('Pusty slot') ||
            trimmed.includes('Slot #') ||
            trimmed.includes('Audyt') ||
            trimmed.includes('Analiza')
        ) {
            return false;
        }
        return trimmed.startsWith('http') || trimmed.startsWith('data:image') || trimmed.startsWith('blob:') || trimmed.startsWith('/api/');
    };

    const getSafeImageSrc = (url) => {
        if (!isValidMediaUrl(url)) return undefined;
        const trimmed = url.trim();
        if (trimmed.startsWith('data:image') || trimmed.startsWith('blob:') || trimmed.includes('/api/offer-optimizer/proxy-image')) {
            return trimmed;
        }
        if (trimmed.startsWith('http')) {
            return `${API_URL}/api/offer-optimizer/proxy-image?url=${encodeURIComponent(trimmed)}&token=${token}`;
        }
        return trimmed;
    };

    useEffect(() => {
        const extractHtmlSections = (rawHtmlContent) => {
            if (!rawHtmlContent) return null;
            if (typeof rawHtmlContent === 'string' && rawHtmlContent.replace(/<[^>]*>/g, '').trim() !== '') {
                return { sekcja1: rawHtmlContent, sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: workspaceDefaultSekcja7 };
            }
            if (typeof rawHtmlContent === 'object') {
                const hasAny = ['sekcja1', 'sekcja2', 'sekcja3', 'sekcja4', 'sekcja5', 'sekcja6', 'sekcjaTips'].some(
                    k => typeof rawHtmlContent[k] === 'string' && rawHtmlContent[k].replace(/<[^>]*>/g, '').trim() !== ''
                );
                if (hasAny) {
                    return {
                        sekcja1: rawHtmlContent.sekcja1 || "",
                        sekcja2: rawHtmlContent.sekcja2 || "",
                        sekcja3: rawHtmlContent.sekcja3 || "",
                        sekcja4: rawHtmlContent.sekcja4 || "",
                        sekcja5: rawHtmlContent.sekcja5 || "",
                        sekcja6: rawHtmlContent.sekcja6 || "",
                        sekcjaTips: rawHtmlContent.sekcjaTips || "",
                        sekcja7: rawHtmlContent.sekcja7 !== undefined ? rawHtmlContent.sekcja7 : workspaceDefaultSekcja7
                    };
                }
            }
            return null;
        };

        const normalizeTicket = (item, idx) => {
            if (!item) return null;
            if (typeof item === 'string') {
                if (!isValidMediaUrl(item)) return null;
                const trimmed = item.trim();
                return {
                    originalUrl: trimmed.startsWith('data:image') ? `Slot #${idx + 1}` : trimmed,
                    replacedUrl: trimmed.startsWith('data:image') ? trimmed : null,
                    isCompliant: true,
                    alerts: []
                };
            }
            if (typeof item === 'object') {
                const candidateReplaced = isValidMediaUrl(item.replacedUrl)
                    ? item.replacedUrl.trim()
                    : (isValidMediaUrl(item.url) && item.url.trim().startsWith('data:image') ? item.url.trim() : null);
                const candidateOriginal = isValidMediaUrl(item.originalUrl)
                    ? item.originalUrl.trim()
                    : (isValidMediaUrl(item.url) && !item.url.trim().startsWith('data:image') ? item.url.trim() : '');
                if (candidateReplaced || candidateOriginal) {
                    return {
                        ...item,
                        originalUrl: candidateOriginal || (candidateReplaced ? `Slot #${idx + 1}` : ''),
                        replacedUrl: candidateReplaced,
                        isCompliant: Boolean(candidateReplaced || item.isCompliant),
                        alerts: candidateReplaced ? [] : (Array.isArray(item.alerts) ? item.alerts : [])
                    };
                }
            }
            return null;
        };

        let localDraft = null;
        const draftStr = localStorage.getItem(DRAFT_KEY);
        if (draftStr) {
            try {
                localDraft = JSON.parse(draftStr);
            } catch (e) {
                console.error("Błąd odczytu draftu", e);
            }
        }

        if (!editingProduct) {
            if (localDraft && localDraft.newProductForm && (localDraft.newProductForm.name || localDraft.newProductForm.sku || localDraft.newProductForm.ean)) {
                setNewProductForm(localDraft.newProductForm);
                if (localDraft.editorHtml) {
                    setEditorHtml(localDraft.editorHtml);
                    setEditorKey(prev => prev + 1);
                }
                if (localDraft.liveTitle) setLiveTitle(localDraft.liveTitle);
                if (localDraft.visionTickets) setVisionTickets(localDraft.visionTickets);
                if (localDraft.brandSearchTerm) setBrandSearchTerm(localDraft.brandSearchTerm);
            }
            return;
        }

        if (!token) return;

        axios.get(`${API_URL}/api/products/${editingProduct}`, { headers: { Authorization: `Bearer ${token}` } })
            .then(res => {
                const p = res.data;
                let calcBdo = parseFloat(p.bdoEprCost) || 0;
                if (p.bomElements && p.bomElements.length > 0) {
                    calcBdo = 0;
                    p.bomElements.forEach(b => { calcBdo += (parseFloat(b.weightGrams) / 1000) * parseFloat(b.material.ratePerKg); });
                }

                // Odrzuć przestarzały lokalny szkic, jeśli baza ma nowszy lub równy timestamp updatedAt (lub szkic pochodzi sprzed ADR-0222 bez savedAt)
                const effectiveLocalDraft = shouldUseLocalDraftOverDb(localDraft, p.updatedAt) ? localDraft : null;
                if (localDraft && !effectiveLocalDraft) {
                    try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
                }

                // Oczyszczenie obrazów w rekordzie PIM z ewentualnych placeholderów tekstowych
                let fallbackImages = [];
                if (isValidMediaUrl(p.imageUrl)) {
                    fallbackImages.push(p.imageUrl.trim());
                }
                if (Array.isArray(p.images) && p.images.length > 0) {
                    p.images.forEach(img => {
                        if (isValidMediaUrl(img) && !fallbackImages.includes(img.trim())) {
                            fallbackImages.push(img.trim());
                        }
                    });
                }

                let dbDraft = null;
                if (p.offerDraft) {
                    try {
                        dbDraft = typeof p.offerDraft === 'string' ? JSON.parse(p.offerDraft) : p.offerDraft;
                    } catch (_) {
                        dbDraft = null;
                    }
                }

                const arePhotosExplicitlyCleared = Boolean(dbDraft?.photosCleared === true && !effectiveLocalDraft);
                const isHtmlExplicitlyCleared = Boolean(dbDraft?.htmlCleared === true && !effectiveLocalDraft);

                // Odbudowa slotów zdjęć z bazy (offerDraft) oraz ewentualnie świeższego draftu lokalnego
                const dbRawTickets = (Array.isArray(dbDraft?.visionTickets) && dbDraft.visionTickets.length > 0)
                    ? dbDraft.visionTickets
                    : (Array.isArray(dbDraft?.images) ? dbDraft.images : []);
                const localRawTickets = (!arePhotosExplicitlyCleared && Array.isArray(effectiveLocalDraft?.visionTickets))
                    ? effectiveLocalDraft.visionTickets
                    : [];

                const maxSlots = Math.max(dbRawTickets.length, localRawTickets.length, 6);
                const mergedTickets = [];
                let hasAnyDraftPhoto = false;

                if (!arePhotosExplicitlyCleared) {
                    for (let i = 0; i < maxSlots; i++) {
                        const fromDb = normalizeTicket(dbRawTickets[i], i);
                        const fromLocal = dbRawTickets.length > 0 && !effectiveLocalDraft ? null : normalizeTicket(localRawTickets[i], i);
                        const chosen = (fromDb && fromDb.replacedUrl)
                            ? fromDb
                            : (fromLocal && fromLocal.replacedUrl)
                                ? fromLocal
                                : (fromDb || fromLocal);
                        if (chosen) {
                            hasAnyDraftPhoto = true;
                            mergedTickets.push(chosen);
                        } else {
                            mergedTickets.push(null);
                        }
                    }
                }

                // Jeśli Slot 1 w szkicu był pusty, a w bazie PIM zapisano poprawny packshot (np. data:image lub po optymalizacji AI), przywracamy go do Slotu 1
                const hasCustomPrimaryInPim = !arePhotosExplicitlyCleared && isValidMediaUrl(p.imageUrl) && (
                    p.imageUrl.trim().startsWith('data:image') ||
                    p.lastContentSource === 'OFFER_OPTIMIZER_AI' ||
                    hasAnyDraftPhoto ||
                    fallbackImages.length > 5
                );
                if (!arePhotosExplicitlyCleared && !mergedTickets[0] && hasCustomPrimaryInPim) {
                    const primaryTrimmed = p.imageUrl.trim();
                    mergedTickets[0] = {
                        originalUrl: primaryTrimmed.startsWith('data:image') ? 'Slot #1' : primaryTrimmed,
                        replacedUrl: primaryTrimmed.startsWith('data:image') ? primaryTrimmed : null,
                        isCompliant: true,
                        alerts: []
                    };
                    hasAnyDraftPhoto = true;
                }

                // Fallback dla kart bez szkicu AI (pomijany, gdy zdjęcia zostały jawnie wyczyszczone)
                const isRawCard = !hasCustomPrimaryInPim && fallbackImages.length <= 5;
                const emptySlotPlaceholders = Array.from({ length: 6 }, (_, idx) => (
                    idx === 0
                        ? { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null }
                        : { originalUrl: `Wymagane nowe zdjęcie (nr ${idx + 1})`, alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null }
                ));
                const fallbackTickets = arePhotosExplicitlyCleared
                    ? emptySlotPlaceholders
                    : (isRawCard
                        ? [
                            { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null },
                            ...fallbackImages.slice(1).map(img => ({ originalUrl: img, isCompliant: true, alerts: [], replacedUrl: null }))
                          ]
                        : fallbackImages.map((img, idx) => ({
                            originalUrl: img.startsWith('data:image') ? `Slot #${idx + 1}` : img,
                            replacedUrl: img.startsWith('data:image') ? img : null,
                            isCompliant: true,
                            alerts: []
                          })));

                while (fallbackTickets.length < 6) {
                    fallbackTickets.push({
                        originalUrl: `Wymagane nowe zdjęcie (nr ${fallbackTickets.length + 1})`,
                        alerts: ["Pusty slot"],
                        isCompliant: false,
                        replacedUrl: null
                    });
                }

                const resolvedTickets = hasAnyDraftPhoto
                    ? mergedTickets.map((t, idx) => {
                        if (t) return t;
                        if (idx === 0) {
                            return { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null };
                        }
                        return {
                            originalUrl: `Wymagane nowe zdjęcie (nr ${idx + 1})`,
                            alerts: ["Pusty slot"],
                            isCompliant: false,
                            replacedUrl: null
                        };
                    })
                    : fallbackTickets;

                setVisionTickets(resolvedTickets);

                // Odbudowa sekcji opisu HTML (Priorytet: Jawne wyczyszczenie -> Baza offerDraft -> Świeższy LocalStorage -> Opis PIM descriptionHtml)
                const emptySections = {
                    sekcja1: "", sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: isHtmlExplicitlyCleared ? "" : workspaceDefaultSekcja7
                };
                const dbSections = isHtmlExplicitlyCleared ? null : extractHtmlSections(dbDraft?.htmlContent || dbDraft);
                const localSections = isHtmlExplicitlyCleared ? null : extractHtmlSections(effectiveLocalDraft?.editorHtml);
                const pimSections = isHtmlExplicitlyCleared ? null : extractHtmlSections(p.descriptionHtml);
                const resolvedHtml = dbSections || localSections || pimSections || emptySections;
                setEditorHtml(resolvedHtml);

                // Odbudowa tytułu
                const resolvedTitle = dbDraft?.title || effectiveLocalDraft?.liveTitle || p.name || "";
                setLiveTitle(resolvedTitle);

                // Oczyszczenie formularza PIM z ciężkiego obiektu offerDraft oraz uszkodzonych URL-i zdjęć
                const { offerDraft: _omitOfferDraft, ...cleanPimProduct } = p;
                const slot1Media = resolvedTickets[0] ? (resolvedTickets[0].replacedUrl || (isValidMediaUrl(resolvedTickets[0].originalUrl) ? resolvedTickets[0].originalUrl : '')) : '';
                const cleanPrimaryImageUrl = arePhotosExplicitlyCleared
                    ? ''
                    : (isValidMediaUrl(p.imageUrl) ? p.imageUrl.trim() : (isValidMediaUrl(slot1Media) ? slot1Media : ''));

                setNewProductForm({
                    ...cleanPimProduct,
                    imageUrl: cleanPrimaryImageUrl,
                    images: arePhotosExplicitlyCleared ? [] : fallbackImages,
                    bdoEprCost: parseFloat(calcBdo.toFixed(4))
                });
                const savedOcrWarn = p.features && typeof p.features === 'object' ? p.features['Ostrzeżenie OCR (Etykieta)'] : null;
                setLabelOcrDiagnostics(savedOcrWarn ? { ocrQualityWarning: savedOcrWarn } : null);
                setFeaturesHydrationRev(r => r + 1);
                setAllegroOfferId(dbDraft?.allegroOfferId ? String(dbDraft.allegroOfferId) : '');
                if (dbDraft?.allegroAccountId) {
                    setAllegroAccountId(String(dbDraft.allegroAccountId));
                }
                setAllegroOfferCandidates([]);
                setAllegroParamsIncludeTitle(true);
                setAllegroContentIncludeTitle(true);
                setBrandSearchTerm(p.brand ? p.brand.name : (effectiveLocalDraft?.brandSearchTerm || ''));
                setLiveEan(p.ean || "");
                setEditorKey(prev => prev + 1);
            })
            .catch(err => alert("Błąd wczytywania produktu z bazy"));
    }, [editingProduct, token, DRAFT_KEY, workspaceDefaultSekcja7]);

    const isQuotaExceededRef = useRef(false);
    const skipNextAutosaveRef = useRef(false);
    const isDeletingRef = useRef(false);

    // Autosave do LocalStorage (lekki szkic bez duplikowania megabajtów z bazy PIM)
    useEffect(() => {
        if (isDeletingRef.current) return;
        if (skipNextAutosaveRef.current) {
            skipNextAutosaveRef.current = false;
            return;
        }
        if (newProductForm.name || newProductForm.sku || newProductForm.ean) {
             const cleanupOldDrafts = () => {
                 try {
                     const keys = Object.keys(localStorage);
                     const draftKeys = keys.filter(k => k.startsWith('nexus_pipeline_draft_') && k !== DRAFT_KEY);
                     if (draftKeys.length > 1) {
                         localStorage.removeItem(draftKeys[0]);
                     }
                 } catch(e) {}
             };

             const { offerDraft: _omitDraft, images: _omitImages, imageUrl: rawImgUrl, ...lightweightForm } = newProductForm;
             const safeFeatures = { ...(lightweightForm.features || {}) };
             for (const bkKey of [...BACK_LABEL_SLOT_KEYS, ...BACK_LABEL_LEGACY_ALIAS_KEYS_FE, 'Zdjęcie frontu opakowania', '_frontImageUrl']) {
                 if (typeof safeFeatures[bkKey] === 'string' && safeFeatures[bkKey].startsWith('data:image')) {
                     delete safeFeatures[bkKey];
                 }
             }
             const safeForm = {
                 ...lightweightForm,
                 features: safeFeatures,
                 imageUrl: (typeof rawImgUrl === 'string' && !rawImgUrl.startsWith('data:image')) ? rawImgUrl : ''
             };

             const draft = { newProductForm: safeForm, editorHtml, liveTitle, visionTickets, brandSearchTerm, savedAt: Date.now() };
             try {
                 localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
                 isQuotaExceededRef.current = false;
             } catch (e) {
                 if (e.name === 'QuotaExceededError' || e.message.includes('quota') || e.message.includes('Quota')) {
                     cleanupOldDrafts();
                     const lightweightTickets = Array.isArray(visionTickets)
                         ? visionTickets.map(t => ({
                             ...t,
                             replacedUrl: (typeof t?.replacedUrl === 'string' && t.replacedUrl.startsWith('data:image')) ? null : (t?.replacedUrl || null)
                         }))
                         : [];
                     const fallbackDraft = { newProductForm: safeForm, editorHtml, liveTitle, visionTickets: lightweightTickets, brandSearchTerm, savedAt: Date.now() };
                     try {
                         localStorage.setItem(DRAFT_KEY, JSON.stringify(fallbackDraft));
                         isQuotaExceededRef.current = false;
                     } catch (err2) {
                         if (!isQuotaExceededRef.current) {
                             console.warn("Brak miejsca w przeglądarce na autosave. Wymagane ręczne wyczyszczenie pamięci.");
                             isQuotaExceededRef.current = true;
                         }
                     }
                 } else if (!isQuotaExceededRef.current) {
                     console.error("Autosave error:", e);
                 }
             }
        }
    }, [newProductForm, editorHtml, liveTitle, visionTickets, brandSearchTerm, DRAFT_KEY]);

    useEffect(() => {
        categorySchemaRef.current = categorySchema;
    }, [categorySchema]);

    useEffect(() => {
        const cleanCatId = String(newProductForm?.allegroCategoryId || '').trim();
        if (!cleanCatId || !token) {
            setCategorySchema(null);
            setCategorySchemaError(null);
            setIsLoadingCategorySchema(false);
            return;
        }
        if (!/^\d+$/.test(cleanCatId)) {
            setCategorySchema(null);
            setCategorySchemaError('ID kategorii Allegro musi składać się wyłącznie z cyfr.');
            setIsLoadingCategorySchema(false);
            return;
        }

        let cancelled = false;
        const shouldForceRefresh = forceCategoryRefreshRef.current;
        forceCategoryRefreshRef.current = false;
        const delayMs = shouldForceRefresh ? 0 : 350;

        const timer = setTimeout(async () => {
            if (cancelled) return;
            setIsLoadingCategorySchema(true);
            setCategorySchemaError(null);
            try {
                const refreshQuery = shouldForceRefresh ? '?refresh=true' : '';
                const res = await axios.get(`${API_URL}/api/categories/${encodeURIComponent(cleanCatId)}${refreshQuery}`, {
                    headers: { Authorization: `Bearer ${token}` }
                });
                if (!cancelled) {
                    setCategorySchema(res.data);
                    setCategorySchemaError(null);
                }
            } catch (err) {
                if (!cancelled) {
                    setCategorySchema(null);
                    setCategorySchemaError(err.response?.data?.error || err.message || 'Nie udało się pobrać schematu kategorii z Allegro.');
                }
            } finally {
                if (!cancelled) {
                    setIsLoadingCategorySchema(false);
                }
            }
        }, delayMs);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [newProductForm?.allegroCategoryId, token, categorySchemaRefreshRev]);

    // Automatyczne przeliczenie istniejących zabrudzonych parametrów liczbowych (np. "600 Ml" -> "0.6" dla L, "0,650 kg" -> "0.65" dla KG) po załadowaniu schematu lub danych produktu
    useEffect(() => {
        const schemaParams = categorySchema?.parameters;
        if (!Array.isArray(schemaParams) || schemaParams.length === 0) return;
        setNewProductForm(prev => {
            const normRes = normalizeFeaturesForAllegroSchema(prev.features, schemaParams, {
                productName: prev.name,
                visionFeatures: prev.features
            });
            return normRes.changed ? { ...prev, features: normRes.features } : prev;
        });
    }, [categorySchema, featuresHydrationRev]);

    // Jednolite źródło prawdy dla EAN produktu w całym widoku
    const effectiveEan = (newProductForm?.ean ? String(newProductForm.ean).trim() : '') || (liveEan ? String(liveEan).trim() : '');

    // WebSocket listener for EAN Pipeline progress
    useEffect(() => {
        if (!socket) return;
        const handler = (data) => {
            if (data.ean && effectiveEan && String(data.ean).trim() !== String(effectiveEan).trim()) return;

            if (data.type === 'PIPELINE_COMPLETE') {
                setPipelineStatus('SUCCESS');
                if (data.result) {
                    setEditorHtml(prev => ({
                        ...(data.result.editorHtml || {}),
                        sekcjaTips: data.result.editorHtml?.sekcjaTips || prev.sekcjaTips || "",
                        sekcja7: (data.result.editorHtml?.sekcja7 && String(data.result.editorHtml.sekcja7).trim()) ? data.result.editorHtml.sekcja7 : (prev.sekcja7 !== undefined ? prev.sekcja7 : workspaceDefaultSekcja7)
                    }));
                    setLiveTitle(data.result.title || "");
                    setEditorKey(prev => prev + 1);
                    if (data.result.visionTickets && data.result.visionTickets.length > 0) {
                        setVisionTickets(prev => {
                            const current = Array.isArray(prev) ? [...prev] : [];
                            const incoming = data.result.visionTickets;
                            const maxLen = Math.max(current.length, incoming.length, 6);
                            const merged = [];
                            for (let i = 0; i < maxLen; i++) {
                                const curr = current[i];
                                const inc = incoming[i];
                                // ZACHOWANIE 1: Jeśli slot posiada wygenerowane/zamienione zdjęcie (replacedUrl), nigdy go nie niszczymy
                                if (curr && curr.replacedUrl) {
                                    merged.push({
                                        ...(inc || {}),
                                        ...curr,
                                        replacedUrl: curr.replacedUrl,
                                        isCompliant: true,
                                        alerts: []
                                    });
                                } else if (curr && (generatingSlots[i] || curr.originalUrl?.includes('Sceneria AI') || curr.alerts?.some(a => a.includes('generowanie')))) {
                                    // ZACHOWANIE 2: Slot jest aktywnie generowany przez proces wieloslotowy AI w tle
                                    merged.push(curr);
                                } else if (inc) {
                                    // ZACHOWANIE 3: Dane przychodzące z potoku
                                    merged.push(inc);
                                } else if (curr) {
                                    merged.push(curr);
                                } else {
                                    merged.push({ originalUrl: `Slot #${i + 1}`, alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null });
                                }
                            }
                            return merged;
                        });
                    }
                    setNewProductForm(prev => {
                        const schemaParams = categorySchemaRef.current?.parameters;
                        const nextFeaturesRaw = { ...(prev.features || {}) };
                        const incomingFeatures = data.result.features && typeof data.result.features === 'object' ? data.result.features : {};
                        const canonicalOverwriteKeys = new Set(['Skład/INCI', 'Ostrzeżenia', 'Sposób użycia']);
                        for (const [fk, fv] of Object.entries(incomingFeatures)) {
                            if (fv === undefined || fv === null || String(fv).trim() === '') continue;
                            if (fk === 'INCI' || fk === 'Skład') continue;
                            if (canonicalOverwriteKeys.has(fk) || !nextFeaturesRaw[fk] || String(nextFeaturesRaw[fk]).trim() === '') {
                                nextFeaturesRaw[fk] = fv;
                            }
                        }
                        if (nextFeaturesRaw['Skład/INCI']) {
                            delete nextFeaturesRaw['INCI'];
                            delete nextFeaturesRaw['Skład'];
                        }
                        const nextFeatures = (Array.isArray(schemaParams) && schemaParams.length > 0)
                            ? normalizeFeaturesForAllegroSchema(nextFeaturesRaw, schemaParams, {
                                productName: prev.name,
                                visionFeatures: nextFeaturesRaw
                            }).features
                            : nextFeaturesRaw;
                        return {
                            ...prev,
                            features: nextFeatures,
                            aeoContent: data.result.aeoContent || prev.aeoContent || '',
                            offerDraft: {
                                title: data.result.title || "",
                                htmlContent: {
                                    ...(data.result.editorHtml || {}),
                                    sekcjaTips: data.result.editorHtml?.sekcjaTips || prev.offerDraft?.htmlContent?.sekcjaTips || "",
                                    sekcja7: (data.result.editorHtml?.sekcja7 && String(data.result.editorHtml.sekcja7).trim())
                                        ? data.result.editorHtml.sekcja7
                                        : ((prev.offerDraft && prev.offerDraft.htmlContent && prev.offerDraft.htmlContent.sekcja7 !== undefined) ? prev.offerDraft.htmlContent.sekcja7 : workspaceDefaultSekcja7)
                                },
                                images: (data.result.visionTickets && data.result.visionTickets.length > 0) ? data.result.visionTickets : (prev.offerDraft?.images || [])
                            }
                        };
                    });
                    setEditorKey(prev => prev + 1);
                }
            } else if (data.type === 'PIPELINE_ERROR') {
                setPipelineStatus('ERROR');
                alert('Błąd potoku EAN: ' + (data.error || 'Wystąpił nieoczekiwany błąd.'));
            } else if (data.type === 'PIPELINE_HITL_ALERT') {
                setPipelineStatus('HITL_PAUSED');
                setHitlAlert({ node: data.node, alert: data.alert, candidates: data.candidates });
            } else if (data.type === 'PIPELINE_STATUS') {
                if (data.payload) {
                    setPipelinePhase(data.payload.current_phase || '');
                    setActiveNodes(data.payload.active_nodes || []);
                    setNodeStatuses(data.payload.node_status || {});
                    
                    if (data.payload.extracted_data) {
                        setNewProductForm(prev => {
                            const updatedFeatures = { ...prev.features };
                            let hasChanges = false;
                            
                            if (data.payload.extracted_data.inci && data.payload.extracted_data.inci.value && updatedFeatures['Skład/INCI'] !== data.payload.extracted_data.inci.value) {
                                updatedFeatures['Skład/INCI'] = data.payload.extracted_data.inci.value;
                                delete updatedFeatures['INCI'];
                                delete updatedFeatures['Skład'];
                                hasChanges = true;
                            }
                            if (data.payload.extracted_data.warnings && data.payload.extracted_data.warnings.value && (!updatedFeatures['Ostrzeżenia'] || String(updatedFeatures['Ostrzeżenia']).trim() === '')) {
                                updatedFeatures['Ostrzeżenia'] = data.payload.extracted_data.warnings.value;
                                hasChanges = true;
                            }
                            if (data.payload.extracted_data.usage && data.payload.extracted_data.usage.value && (!updatedFeatures['Sposób użycia'] || String(updatedFeatures['Sposób użycia']).trim() === '')) {
                                updatedFeatures['Sposób użycia'] = data.payload.extracted_data.usage.value;
                                hasChanges = true;
                            }

                            // Dynamiczna synchronizacja cech Vision AI z przedniej etykiety do widoku PIM
                            const incomingFeatures = data.payload.extracted_data.features || data.payload.extracted_data.vision_features;
                            if (incomingFeatures && typeof incomingFeatures === 'object') {
                                for (const [k, v] of Object.entries(incomingFeatures)) {
                                    if (v && (!updatedFeatures[k] || String(updatedFeatures[k]).trim() === '')) {
                                        updatedFeatures[k] = v;
                                        hasChanges = true;
                                    }
                                }
                            }
                            
                            if (hasChanges) {
                                const schemaParams = categorySchemaRef.current?.parameters;
                                if (Array.isArray(schemaParams) && schemaParams.length > 0) {
                                    const normRes = normalizeFeaturesForAllegroSchema(updatedFeatures, schemaParams, {
                                        productName: prev.name,
                                        visionFeatures: updatedFeatures
                                    });
                                    return { ...prev, features: normRes.features };
                                }
                                return { ...prev, features: updatedFeatures };
                            }
                            return prev;
                        });
                    }
                }
            } else if (data.type === 'PIPELINE_LOG') {
                setPipelineLogs(prev => {
                    const newLogs = [...prev, { time: new Date().toLocaleTimeString(), agentId: data.agentId || 'System', msg: data.message }];
                    return newLogs.slice(-100);
                });
            }
        };
        socket.on('nexus-notification', handler);
        return () => socket.off('nexus-notification', handler);
    }, [socket, effectiveEan, generatingSlots, workspaceDefaultSekcja7]);

    // Handle Create Product
    const handleCreateProduct = async (e = null, options = {}) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        try {
            const cleanName = String(newProductForm.name || '').trim();
            const cleanSku = String(newProductForm.sku || '').trim();
            const cleanEan = String(newProductForm.ean || liveEan || '').trim();
            let resolvedBrandId = String(newProductForm.brandId || '').trim();

            if (!resolvedBrandId && brandSearchTerm && brandSearchTerm.trim()) {
                const cleanBrandName = brandSearchTerm.trim();
                const matchedBrand = brands.find(
                    b => String(b.name || '').toLowerCase().trim() === cleanBrandName.toLowerCase()
                );
                if (matchedBrand) {
                    resolvedBrandId = matchedBrand.id;
                    setNewProductForm(prev => ({ ...prev, brandId: matchedBrand.id }));
                } else {
                    const brandRes = await axios.post(
                        `${API_URL}/api/brands`,
                        { name: cleanBrandName },
                        { headers: { Authorization: `Bearer ${token}` } }
                    );
                    if (brandRes?.data?.id) {
                        resolvedBrandId = brandRes.data.id;
                        setBrands(prev => [...prev, brandRes.data]);
                        setNewProductForm(prev => ({ ...prev, brandId: brandRes.data.id }));
                    }
                }
            }

            const missingFields = [];
            if (!cleanName) missingFields.push('Nazwa');
            if (!cleanSku) missingFields.push('SKU');
            if (!resolvedBrandId) missingFields.push('Marka');
            if (!editingProduct && !cleanEan) missingFields.push('EAN');

            if (missingFields.length > 0) {
                throw new Error(`Wypełnij wymagane pola: ${missingFields.join(', ')} przed zapisaniem.`);
            }

            const normalizedFeaturesPayload = (Array.isArray(categorySchema?.parameters) && categorySchema.parameters.length > 0)
                ? normalizeFeaturesForAllegroSchema(newProductForm.features || {}, categorySchema.parameters, {
                    productName: cleanName,
                    visionFeatures: newProductForm.features || {}
                }).features
                : newProductForm.features;

            const isExistingProduct = Boolean(editingProduct);
            const featuresForPayload = isExistingProduct
                ? stripHeavyImagesFromFeatures(normalizedFeaturesPayload || {}, { preserveExplicitClear: true })
                : normalizedFeaturesPayload;

            const productPayload = {
                ...newProductForm,
                features: featuresForPayload,
                name: cleanName,
                sku: cleanSku,
                ean: cleanEan || newProductForm.ean,
                brandId: resolvedBrandId
            };
            if (isExistingProduct && options?.lightweightBeforePipeline === true) {
                productPayload._skipMediaFields = true;
                delete productPayload.images;
                delete productPayload.imageUrl;
                delete productPayload.descriptionHtml;
            }

            let savedProduct;
            if (editingProduct) {
                const res = await axios.patch(`${API_URL}/api/products/${editingProduct}`, productPayload, { headers: { Authorization: `Bearer ${token}` } });
                savedProduct = res.data;
                if (e) alert('Zaktualizowano kartotekę PIM.');
            } else {
                const res = await axios.post(`${API_URL}/api/products`, productPayload, { headers: { Authorization: `Bearer ${token}` } });
                savedProduct = res.data;
                setEditingProduct(savedProduct.id);
                if (e) alert('Utworzono nową kartotekę PIM.');
            }
            if (savedProduct) {
                setNewProductForm(prev => ({
                    ...prev,
                    id: savedProduct.id,
                    ean: savedProduct.ean || cleanEan,
                    sku: savedProduct.sku || cleanSku,
                    name: savedProduct.name || cleanName,
                    brandId: savedProduct.brandId || resolvedBrandId
                }));
            }
            if (fetchAppGlobalData && !options?.skipGlobalRefresh) fetchAppGlobalData();
            
            // Czyszczenie wersji roboczej po udanym zapisie
            localStorage.removeItem(`nexus_pipeline_draft_${editingProduct || 'new'}`);
            if (savedProduct && savedProduct.id) {
                localStorage.removeItem(`nexus_pipeline_draft_${savedProduct.id}`);
            }
            
            return savedProduct;
        } catch (error) {
            console.error("Błąd zapisu produktu", error);
            alert("Błąd zapisu produktu: " + (error.response?.data?.error || error.message));
            throw error;
        }
    };

    // Trigger Supervisor Pipeline
    const handleRegenerateTitle = async () => {
        const targetEan = effectiveEan;
        if (!targetEan || isRegeneratingTitle) return;
        setIsRegeneratingTitle(true);
        try {
            const res = await fetch(`${API_URL}/api/offer-optimizer/regenerate-title`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ ean: targetEan, currentTitle: liveTitle })
            });
            const data = await res.json();
            if (res.ok && data.title) {
                setLiveTitle(data.title);
            } else {
                alert("Błąd: " + (data.error || "Nie udało się odświeżyć tytułu."));
            }
        } catch {
            alert("Błąd komunikacji z serwerem regeneracji.");
        } finally {
            setIsRegeneratingTitle(false);
        }
    };

    const isSlotFilled = (ticket) => {
        if (!ticket) return false;
        if (ticket.replacedUrl && typeof ticket.replacedUrl === 'string' && ticket.replacedUrl.trim().length > 0) {
            return true;
        }
        if (ticket.originalUrl && typeof ticket.originalUrl === 'string' && ticket.originalUrl.trim().length > 0) {
            const u = ticket.originalUrl.trim();
            const isPlaceholder = u.includes('Wymagane nowe zdjęcie') ||
                                  u.includes('Pusty slot') ||
                                  u.includes('Audyt') ||
                                  u.includes('Analiza') ||
                                  u.includes('Slot #');
            if (!isPlaceholder && (u.startsWith('http') || u.startsWith('data:image'))) {
                return true;
            }
        }
        return false;
    };

    const triggerParallelSlotGenerations = async (targetSlotIndexes, targetEan, sourceImageObj, currentTickets = null, options = {}) => {
        if (!targetEan) return;
        const { forceRegenerate = false } = options;
        
        let normalizedSource = null;
        if (typeof sourceImageObj === 'string' && sourceImageObj.trim().length > 0 && !sourceImageObj.includes('Wymagane nowe zdjęcie')) {
            normalizedSource = { originalUrl: sourceImageObj.trim() };
        } else if (sourceImageObj && typeof sourceImageObj === 'object') {
            if (sourceImageObj.replacedUrl && typeof sourceImageObj.replacedUrl === 'string' && sourceImageObj.replacedUrl.trim().length > 0) {
                normalizedSource = { replacedUrl: sourceImageObj.replacedUrl.trim() };
            } else if (sourceImageObj.originalUrl && typeof sourceImageObj.originalUrl === 'string' && sourceImageObj.originalUrl.trim().length > 0 && !sourceImageObj.originalUrl.includes('Wymagane nowe zdjęcie')) {
                normalizedSource = { originalUrl: sourceImageObj.originalUrl.trim() };
            }
        }

        if (!normalizedSource) {
            console.warn(`[Visual AI Multi-Slot] Brak poprawnego packshotu w Slocie 1 dla EAN: ${targetEan}. Pomijanie automatycznego generowania scenerii.`);
            return;
        }

        const effectiveTickets = Array.isArray(currentTickets) ? currentTickets : (visionTickets || []);

        // Smart Idempotency: wykluczamy sloty, które już posiadają wygenerowane lub wgrane zdjęcia
        const slotsToProcess = targetSlotIndexes.filter(slotIndex => {
            if (generatingSlots[slotIndex]) return false; // Slot jest już w trakcie aktywnego generowania
            if (forceRegenerate) return true;
            const ticket = effectiveTickets[slotIndex];
            return !isSlotFilled(ticket);
        });

        if (slotsToProcess.length === 0) {
            console.log(`[Visual AI Multi-Slot] Wszystkie sloty (${targetSlotIndexes.map(i => i + 1).join(', ')}) posiadają już wygenerowane zdjęcia. Pomijanie zapytań do API Photoroom (ochrona tokenów).`);
            return;
        }

        console.log(`[Visual AI Multi-Slot] Uruchamianie generowania dla brakujących slotów: ${slotsToProcess.map(i => i + 1).join(', ')} (pominięto istniejące: ${targetSlotIndexes.filter(i => !slotsToProcess.includes(i)).map(i => i + 1).join(', ') || 'brak'})`);

        // Zapewnienie co najmniej wymaganej liczby slotów w visionTickets
        setVisionTickets(prev => {
            const next = Array.isArray(prev) ? [...prev] : [];
            const maxNeededIndex = Math.max(...slotsToProcess);
            while (next.length <= maxNeededIndex) {
                next.push({
                    originalUrl: `Wymagane nowe zdjęcie (nr ${next.length + 1})`,
                    alerts: ["Oczekiwanie na generowanie AI"],
                    isCompliant: false,
                    replacedUrl: null
                });
            }
            return next;
        });

        // Oznaczenie tylko faktycznie generowanych slotów jako aktywne
        setGeneratingSlots(prev => {
            const next = { ...prev };
            slotsToProcess.forEach(idx => { next[idx] = true; });
            return next;
        });

        console.log(`[Visual AI Multi-Slot] Rozpoczęto współbieżne generowanie dla slotów: ${slotsToProcess.map(i => i + 1).join(', ')} dla EAN: ${targetEan}`);

        const promises = slotsToProcess.map(async (slotIndex) => {
            try {
                const result = await requestLifestyleGeneration({
                    ean: targetEan,
                    imageIndex: slotIndex,
                    primaryImageObj: normalizedSource,
                    token
                });

                if (result && result.newImageBase64) {
                    setVisionTickets(prev => {
                        const next = [...prev];
                        if (!next[slotIndex]) {
                            next[slotIndex] = { originalUrl: `Slot #${slotIndex + 1}`, isCompliant: true };
                        }
                        next[slotIndex] = {
                            ...next[slotIndex],
                            replacedUrl: result.newImageBase64,
                            isCompliant: true,
                            alerts: []
                        };
                        return next;
                    });

                    if (result.visualTrendReport) {
                        setSlotTrendReports(prev => ({
                            ...prev,
                            [slotIndex]: result.visualTrendReport
                        }));
                    }
                    console.log(`[Visual AI Multi-Slot] Pomyślnie wygenerowano Slot ${slotIndex + 1} dla EAN: ${targetEan}`);
                }
            } catch (slotErr) {
                console.error(`[Visual AI Multi-Slot] Błąd generowania dla Slota ${slotIndex + 1}:`, slotErr.message);
            } finally {
                setGeneratingSlots(prev => ({
                    ...prev,
                    [slotIndex]: false
                }));
            }
        });

        await Promise.allSettled(promises);
        console.log(`[Visual AI Multi-Slot] Zakończono sesję generowania wieloslotowego dla EAN: ${targetEan}`);
    };

    const handleTriggerPipelineFromScratch = () => {
        setAccumulatedHitlOverrides([]);
        handleTriggerPipeline(null, true);
    };

    const handleTriggerPipeline = async (hitlOverrides = null, forceRestart = false, options = {}) => {
        const { skipImages = false, forceRegenerateImages = false } = options;
        try {
            // Weryfikacja obecności packshotu w Slocie 1 przed startem generowania i potoku
            const primaryImgCandidate = (visionTickets && visionTickets[0]) 
                ? (visionTickets[0].replacedUrl || visionTickets[0].originalUrl)
                : (newProductForm.imageUrl || (newProductForm.images && newProductForm.images[0]));
            
            const hasValidPrimaryImg = primaryImgCandidate && typeof primaryImgCandidate === 'string' && primaryImgCandidate.trim().length > 0 && !primaryImgCandidate.includes('Wymagane nowe zdjęcie');

            if (!hasValidPrimaryImg) {
                alert("Slot 1 (Packshot główny) jest pusty. Wgraj zdjęcie packshotu wysokiej jakości do Slotu 1 przed uruchomieniem Agenta.");
                return;
            }

            // Synchronizacja wgranego packshotu do formularza PIM przed trwałym zapisem
            if (primaryImgCandidate && newProductForm.imageUrl !== primaryImgCandidate) {
                newProductForm.imageUrl = primaryImgCandidate;
            }

            // Najpierw zapisujemy formularz PIM (lekko, bez przepisywania nietkniętych mediów ani równoległego odświeżania całej listy)
            const savedProd = await handleCreateProduct(null, {
                lightweightBeforePipeline: Boolean(editingProduct),
                skipGlobalRefresh: true
            });
            if (!savedProd || !savedProd.ean) {
                alert("Produkt musi posiadać kod EAN, aby uruchomić EAN Pipeline.");
                return;
            }
            
            // Przejście do widoku aktywnego pipeline I natychmiastowe ustawienie liveEan PRZED wysłaniem żądania
            setLiveEan(savedProd.ean);
            setIsDashboardActive(true);
            setPipelineStatus('THINKING');
            setPipelineLogs([{ time: new Date().toLocaleTimeString(), agentId: 'System', msg: `Uruchamianie potoku EAN dla ${savedProd.ean}...` }]);
            setPipelinePhase('INICJALIZACJA SYSTEMU');
            setActiveNodes(['INICJALIZACJA']);
            setNodeStatuses({ PRE: 'RUNNING' });
            setHitlAlert(null);

            // RÓWNOLEGŁE, WSPÓŁBIEŻNE WYWOŁANIE GENEROWANIA ZDJĘĆ DLA SLOTÓW 2, 3, 5, 6 (indeksy 1, 2, 4, 5)
            // Uruchamiane w tle wyłącznie gdy generowanie nie zostało zablokowane (wznowienie HITL lub tryb Tylko Opis)
            const isHitlResume = Array.isArray(hitlOverrides) && hitlOverrides.length > 0;
            const shouldDispatchImages = !skipImages && !isHitlResume && autoGenerateLifestyle;

            if (shouldDispatchImages) {
                try {
                    const primaryObj = (visionTickets && visionTickets[0] && (visionTickets[0].replacedUrl || visionTickets[0].originalUrl)) 
                        ? visionTickets[0] 
                        : { originalUrl: primaryImgCandidate };
                    
                    triggerParallelSlotGenerations([1, 2, 4, 5], savedProd.ean, primaryObj, visionTickets, { forceRegenerate: forceRegenerateImages }).catch(slotErr => {
                        console.error("[Visual AI] Niezłapany błąd w procesie generowania zdjęć:", slotErr);
                    });
                } catch (imgInitErr) {
                    console.error("[Visual AI] Błąd startu generowania zdjęć w tle:", imgInitErr);
                }
            } else {
                console.log(`[Visual AI Multi-Slot] Pomijanie dispatchu generowania zdjęć (skipImages: ${skipImages}, isHitlResume: ${isHitlResume}, autoGenerateLifestyle: ${autoGenerateLifestyle})`);
            }

            const payload = {
                ean: String(savedProd.ean || '').trim(),
                productId: savedProd.id
            };
            if (Array.isArray(hitlOverrides)) payload.hitlOverrides = hitlOverrides;
            if (forceRestart) payload.forceRestart = true;

            // Startujemy Pipeline
            const response = await fetch(`${API_URL}/api/offer-optimizer/pipeline/trigger`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(payload)
            });

            if (!response.ok) {
                const errData = await response.json();
                throw new Error(errData.error || "Nie udało się uruchomić AI Agenta");
            }
        } catch (error) {
            console.error(error);
            setPipelineStatus('ERROR');
            alert(error.message);
        }
    };

    const handleSaveDraft = async () => {
        const targetEan = (effectiveEan || liveEan || newProductForm.ean || '').trim();
        const targetProductId = editingProduct || newProductForm.id || null;
        if (!targetEan && !targetProductId) {
            alert('Uzupełnij kod EAN (lub zapisz najpierw kartotekę PIM) przed zapisaniem szkicu.');
            return;
        }
        setIsSavingDraft(true);
        try {
            const draftData = {
                id: targetProductId,
                title: liveTitle,
                htmlContent: editorHtml,
                visionTickets: visionTickets,
                sku: newProductForm.sku,
                brandId: newProductForm.brandId,
                subiektId: newProductForm.subiektId,
                baselinkerId: newProductForm.baselinkerId,
                status: newProductForm.status,
                videoUrl: newProductForm.videoUrl,
                weight: newProductForm.weight,
                length: newProductForm.length,
                width: newProductForm.width,
                height: newProductForm.height,
                taxRate: newProductForm.taxRate,
                stock: newProductForm.stock,
                stockErpUnits: newProductForm.stockErpUnits,
                stockWmsUnits: newProductForm.stockWmsUnits,
                allegroCategoryId: newProductForm.allegroCategoryId,
                features: stripHeavyImagesFromFeatures(newProductForm.features || {}, { preserveExplicitClear: true }),
                allowEmptyHtml: true,
                allowEmptyPhotos: true,
                basePrice: newProductForm.basePrice,
                salePrice: newProductForm.salePrice,
                inboundTransportCost: newProductForm.inboundTransportCost,
                packagingCost: newProductForm.packagingCost,
                bdoEprCost: newProductForm.bdoEprCost,
                outboundTransportCost: newProductForm.outboundTransportCost,
                ...(allegroOfferId ? { allegroOfferId: allegroOfferId.trim() } : {}),
                ...(allegroAccountId && allegroAccountId !== 'ALL' ? { allegroAccountId: allegroAccountId.trim() } : {})
            };
            
            await axios.post(`${API_URL}/api/offer-optimizer/save-draft`, {
                ean: targetEan,
                productId: targetProductId,
                allowEmptyHtml: true,
                allowEmptyPhotos: true,
                draftData
            }, { headers: { Authorization: `Bearer ${token}` } });
            
            skipNextAutosaveRef.current = true;
            localStorage.removeItem(DRAFT_KEY);
            alert('Sukces! Szkic i dane PIM zostały zapisane w systemie.');
            if (fetchAppGlobalData) fetchAppGlobalData();
        } catch (err) {
            console.error(err);
            alert('Błąd zapisu: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsSavingDraft(false);
        }
    };

    const handleClearContentAndPhotos = async () => {
        if (!window.confirm('Czy na pewno chcesz bezpowrotnie wyczyścić wszystkie opisy HTML, zdjęcia oferty i zdjęcia etykiet dla tego produktu (również w bazie)?')) {
            return;
        }
        const emptyHtml = {
            sekcja1: "", sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: ""
        };
        const emptyTickets = [
            { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null },
            { originalUrl: 'Wymagane nowe zdjęcie (nr 2)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
            { originalUrl: 'Wymagane nowe zdjęcie (nr 3)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
            { originalUrl: 'Wymagane nowe zdjęcie (nr 4)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
            { originalUrl: 'Wymagane nowe zdjęcie (nr 5)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null },
            { originalUrl: 'Wymagane nowe zdjęcie (nr 6)', alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null }
        ];
        const clearedFeaturesLocal = { ...(newProductForm.features || {}) };
        delete clearedFeaturesLocal['Zdjęcie frontu opakowania'];
        delete clearedFeaturesLocal['_frontImageUrl'];
        BACK_LABEL_SLOT_KEYS.forEach((k) => { delete clearedFeaturesLocal[k]; });
        BACK_LABEL_LEGACY_ALIAS_KEYS_FE.forEach((k) => { delete clearedFeaturesLocal[k]; });

        const clearedFeaturesForServer = { ...clearedFeaturesLocal, 'Zdjęcie frontu opakowania': '', '_frontImageUrl': '' };
        BACK_LABEL_SLOT_KEYS.forEach((k) => { clearedFeaturesForServer[k] = ''; });
        BACK_LABEL_LEGACY_ALIAS_KEYS_FE.forEach((k) => { clearedFeaturesForServer[k] = ''; });

        const targetEan = (effectiveEan || liveEan || newProductForm.ean || '').trim();
        const targetProductId = editingProduct || newProductForm.id || null;

        setIsSavingDraft(true);
        try {
            if (targetProductId || targetEan) {
                const draftData = {
                    id: targetProductId,
                    title: liveTitle,
                    htmlContent: emptyHtml,
                    visionTickets: emptyTickets,
                    allowEmptyHtml: true,
                    allowEmptyPhotos: true,
                    features: stripHeavyImagesFromFeatures(clearedFeaturesForServer, { preserveExplicitClear: true })
                };
                try {
                    await axios.post(`${API_URL}/api/offer-optimizer/save-draft`, {
                        ean: targetEan,
                        productId: targetProductId,
                        allowEmptyHtml: true,
                        allowEmptyPhotos: true,
                        draftData
                    }, { headers: { Authorization: `Bearer ${token}` } });
                } catch (saveErr) {
                    if (targetProductId || saveErr?.response?.status !== 404) {
                        throw saveErr;
                    }
                }
            }

            skipNextAutosaveRef.current = true;
            setEditorHtml(emptyHtml);
            setEditorKey(prev => prev + 1);
            setVisionTickets(emptyTickets);
            setLabelOcrDiagnostics(null);
            setNewProductForm(prev => ({
                ...prev,
                imageUrl: '',
                images: [],
                descriptionHtml: '',
                features: clearedFeaturesLocal
            }));
            localStorage.removeItem(DRAFT_KEY);
            if (fetchAppGlobalData) fetchAppGlobalData();
            alert('Wyczyszczono wszystkie opisy oraz zdjęcia w edytorze i w bazie.');
        } catch (err) {
            console.error(err);
            alert('Błąd czyszczenia treści i zdjęć: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsSavingDraft(false);
        }
    };

    const handleValidateExport = async (overrideOptions = {}) => {
        setIsValidatingExport(true);
        setBlConfirmStep(0);
        try {
            const effBlAccountId = overrideOptions.baselinkerAccountId !== undefined
                ? overrideOptions.baselinkerAccountId
                : baselinkerAccountId;
            const draftData = {
                title: liveTitle,
                htmlContent: editorHtml,
                images: visionTickets,
                features: newProductForm.features || {},
                featuresAuthoritative: true
            };
            const res = await axios.post(`${API_URL}/api/offer-optimizer/validate-baselinker-export`, {
                ean: effectiveEan || liveEan,
                productId: editingProduct || newProductForm.id || null,
                baselinkerAccountId: effBlAccountId || undefined,
                draftData
            }, { headers: { Authorization: `Bearer ${token}` } });
            
            setExportValidationResult(res.data);
            if (res.data?.account?.id) {
                setBaselinkerAccountId(String(res.data.account.id));
            }
            setShowExportConfirm(true);
        } catch (err) {
            console.error(err);
            alert('Błąd walidacji eksportu: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsValidatingExport(false);
        }
    };

    const handleConfirmExport = async () => {
        if (blConfirmStep !== 1) return;
        setIsExporting(true);
        try {
            const draftData = {
                title: exportValidationResult ? exportValidationResult.title : liveTitle,
                htmlContent: exportValidationResult ? exportValidationResult.sections : editorHtml,
                images: visionTickets,
                features: exportValidationResult ? exportValidationResult.parameters : (newProductForm.features || {}),
                featuresAuthoritative: true,
                visionTickets: visionTickets,
                agentPayload: exportValidationResult?.agentPayload ? { ...exportValidationResult.agentPayload, images: undefined } : null
            };
            const res = await axios.post(`${API_URL}/api/offer-optimizer/export-baselinker`, {
                ean: effectiveEan || liveEan,
                productId: editingProduct || newProductForm.id || null,
                baselinkerAccountId: exportValidationResult?.account?.id || baselinkerAccountId || undefined,
                draftData,
                exportToken: exportValidationResult ? exportValidationResult.exportToken : null,
                confirmedTwice: true
            }, { headers: { Authorization: `Bearer ${token}` } });
            
            skipNextAutosaveRef.current = true;
            localStorage.removeItem(DRAFT_KEY);
            const serverWarnings = Array.isArray(res.data?.warnings) && res.data.warnings.length > 0
                ? `\n\nUwagi z BaseLinkera:\n- ${res.data.warnings.join('\n- ')}`
                : '';
            const baseMsg = res.data?.message || 'Zlecono eksport i akceptację MDM! PIM -> BaseLinker.';
            const alertText = serverWarnings && !baseMsg.includes('Ostrzeżenia z API BaseLinkera')
                ? `${baseMsg}${serverWarnings}`
                : baseMsg;
            alert(alertText);
            setBlConfirmStep(0);
            setShowExportConfirm(false);
            if (fetchAppGlobalData) fetchAppGlobalData();
        } catch (err) {
            console.error(err);
            alert('Błąd eksportu: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsExporting(false);
        }
    };

    const handleSearchAllegroOffers = async () => {
        const targetEan = effectiveEan || liveEan || newProductForm.ean;
        if (!targetEan && !newProductForm.sku && !newProductForm.name) {
            alert('Uzupełnij EAN, SKU lub nazwę produktu przed wyszukaniem oferty na Allegro.');
            return;
        }
        setIsSearchingAllegroOffer(true);
        try {
            const params = new URLSearchParams({
                ean: targetEan || '',
                sku: newProductForm.sku || '',
                name: newProductForm.name || '',
                baselinkerId: newProductForm.baselinkerId || '',
                categoryId: newProductForm.allegroCategoryId || '',
                accountId: allegroAccountId || 'ALL'
            });
            const res = await axios.get(`${API_URL}/api/offer-optimizer/allegro-offers/search?${params.toString()}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const foundOffers = Array.isArray(res.data?.offers) ? res.data.offers : [];
            setAllegroOfferCandidates(foundOffers);
            const currentTypedOfferId = String(allegroOfferId || '').trim();
            if (foundOffers.length === 0) {
                alert('Nie znaleziono pasujących ofert na wybranych kontach Allegro dla tego SKU/EAN/nazwy. Jeśli wpisujesz numer oferty z innego konta (np. Prosto_z_Wloch), upewnij się, że konto jest autoryzowane w Panelu Admina.');
            } else if (currentTypedOfferId) {
                const exactTypedMatch = foundOffers.find(o => String(o.id) === currentTypedOfferId);
                if (exactTypedMatch?.accountId) {
                    setAllegroAccountId(String(exactTypedMatch.accountId));
                }
                if (exactTypedMatch?.categoryId) {
                    setNewProductForm(prev => (String(prev.allegroCategoryId || '').trim() ? prev : { ...prev, allegroCategoryId: String(exactTypedMatch.categoryId) }));
                }
            } else {
                const best = foundOffers.find(o => o.eanMatch) || foundOffers[0];
                if (best) {
                    setAllegroOfferId(best.id);
                    if (best.accountId) setAllegroAccountId(best.accountId);
                    if (best.categoryId) {
                        setNewProductForm(prev => (String(prev.allegroCategoryId || '').trim() ? prev : { ...prev, allegroCategoryId: String(best.categoryId) }));
                    }
                }
            }
        } catch (err) {
            console.error('[AllegroSearch] Błąd:', err);
            alert('Błąd wyszukiwania ofert Allegro: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsSearchingAllegroOffer(false);
        }
    };

    const handleValidateAllegroParamsExport = async (overrideOptions = {}) => {
        setIsValidatingAllegroParams(true);
        try {
            let targetProductId = editingProduct;
            let targetEan = effectiveEan || liveEan || newProductForm.ean;
            if (!targetProductId && !targetEan) {
                const saved = await handleCreateProduct();
                targetProductId = saved?.id;
                targetEan = saved?.ean;
            }
            if (!targetEan && !targetProductId) {
                alert('Zapisz najpierw kartotekę produktu z kodem EAN.');
                return;
            }

            const effIncludeTitle = overrideOptions.includeTitle !== undefined ? overrideOptions.includeTitle : allegroParamsIncludeTitle;
            const effTitle = overrideOptions.title !== undefined ? overrideOptions.title : liveTitle;
            const effIncludeSafety = overrideOptions.includeSafetyInfo !== undefined ? overrideOptions.includeSafetyInfo : allegroIncludeSafety;
            const effIncludeComp = overrideOptions.includeComposition !== undefined ? overrideOptions.includeComposition : allegroIncludeComposition;
            const effCustomSafety = overrideOptions.customSafetyText !== undefined ? overrideOptions.customSafetyText : null;
            const effOfferId = overrideOptions.offerId !== undefined ? overrideOptions.offerId : allegroOfferId;
            const rawAcc = overrideOptions.accountId !== undefined ? overrideOptions.accountId : allegroAccountId;
            const effAccountId = rawAcc && rawAcc !== 'ALL' ? String(rawAcc).trim() : undefined;

            const res = await axios.post(`${API_URL}/api/offer-optimizer/validate-allegro-params-export`, {
                ean: targetEan,
                productId: targetProductId,
                offerId: effOfferId ? String(effOfferId).trim() : undefined,
                accountId: effAccountId,
                categoryId: newProductForm.allegroCategoryId || undefined,
                features: newProductForm.features || {},
                htmlContent: editorHtml,
                title: effTitle,
                includeTitle: effIncludeTitle,
                includeSafetyInfo: effIncludeSafety,
                customSafetyText: effCustomSafety,
                includeComposition: effIncludeComp,
                forceCompositionRetry: Boolean(overrideOptions.forceCompositionRetry),
                forceRefreshCategory: Boolean(overrideOptions.forceRefreshCategory)
            }, { headers: { Authorization: `Bearer ${token}` } });

            setAllegroParamsValidationResult(res.data);
            if (overrideOptions.includeComposition === undefined) {
                setAllegroIncludeComposition(Boolean(res.data?.compositionDiagnostics?.supported));
            }
            if (overrideOptions.includeTitle === undefined && res.data?.titlePreview?.blockedByTrusted) {
                setAllegroParamsIncludeTitle(false);
            }
            if (res.data?.offer?.id) {
                setAllegroOfferId(String(res.data.offer.id));
            }
            if (res.data?.account?.id) {
                setAllegroAccountId(String(res.data.account.id));
            }
            if (Array.isArray(res.data?.matchedCandidates) && res.data.matchedCandidates.length > 0) {
                setAllegroOfferCandidates(res.data.matchedCandidates);
            }
            if (overrideOptions.customSafetyText === undefined) {
                setAllegroCustomSafetyText(res.data?.safetyExtract?.text || '');
            }
            setAllegroParamsConfirmStep(0);
            setAllegroPreviewDirty(false);
            setShowAllegroParamsModal(true);
        } catch (err) {
            console.error('[AllegroPreflight] Błąd:', err);
            alert('Błąd przygotowania eksportu do Allegro: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsValidatingAllegroParams(false);
        }
    };

    const handleConfirmAllegroParamsExport = async () => {
        if (!allegroParamsValidationResult?.offer?.id || !allegroParamsValidationResult?.exportToken) return;
        if (allegroParamsConfirmStep !== 1) return;
        setIsExportingAllegroParams(true);
        try {
            const targetEan = effectiveEan || liveEan || newProductForm.ean;
            const res = await axios.post(`${API_URL}/api/offer-optimizer/export-allegro-params`, {
                ean: targetEan,
                productId: editingProduct,
                offerId: allegroParamsValidationResult.offer.id,
                accountId: allegroParamsValidationResult.account?.id || (allegroAccountId !== 'ALL' ? allegroAccountId : ''),
                patchBody: allegroParamsValidationResult.patchBody,
                exportToken: allegroParamsValidationResult.exportToken,
                confirmedTwice: true,
                updatedFeatures: newProductForm.features || {},
                categoryId: allegroParamsValidationResult.offer.categoryId,
                title: liveTitle
            }, { headers: { Authorization: `Bearer ${token}` } });

            if (res.data?.compositionSkippedForCategory) {
                setAllegroIncludeComposition(false);
            }
            const serverWarnings = Array.isArray(res.data?.warnings) && res.data.warnings.length > 0
                ? res.data.warnings.filter(w => w && !String(res.data?.message || '').includes(w))
                : [];
            const warnSuffix = serverWarnings.length > 0 ? `\n\nUwagi:\n- ${serverWarnings.join('\n- ')}` : '';
            alert((res.data?.message || 'Parametry i dane zgodności zostały wysłane do oferty Allegro!') + warnSuffix);
            setAllegroParamsConfirmStep(0);
            setShowAllegroParamsModal(false);
            if (fetchAppGlobalData) fetchAppGlobalData();
        } catch (err) {
            console.error('[AllegroExport] Błąd:', err);
            alert('Błąd wysyłki do Allegro API: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsExportingAllegroParams(false);
        }
    };

    const handleValidateAllegroContentExport = async (overrideOptions = {}) => {
        setIsValidatingAllegroContent(true);
        try {
            let targetProductId = editingProduct;
            let targetEan = effectiveEan || liveEan || newProductForm.ean;
            if (!targetProductId && !targetEan) {
                const saved = await handleCreateProduct();
                targetProductId = saved?.id;
                targetEan = saved?.ean;
            }
            if (!targetEan && !targetProductId) {
                alert('Zapisz najpierw kartotekę produktu z kodem EAN.');
                return;
            }

            const effIncludeImages = overrideOptions.includeImages !== undefined ? overrideOptions.includeImages : allegroExportIncludeImages;
            const effIncludeDesc = overrideOptions.includeDescription !== undefined ? overrideOptions.includeDescription : allegroExportIncludeDescription;
            const effIncludeTitle = overrideOptions.includeTitle !== undefined ? overrideOptions.includeTitle : allegroContentIncludeTitle;
            const effTitle = overrideOptions.title !== undefined ? overrideOptions.title : liveTitle;
            const effAiFlags = overrideOptions.aiFlagsOverride !== undefined ? overrideOptions.aiFlagsOverride : allegroAiFlagsOverride;
            const effOfferId = overrideOptions.offerId !== undefined ? overrideOptions.offerId : allegroOfferId;
            const rawAcc = overrideOptions.accountId !== undefined ? overrideOptions.accountId : allegroAccountId;
            const effAccountId = rawAcc && rawAcc !== 'ALL' ? String(rawAcc).trim() : undefined;

            const res = await axios.post(`${API_URL}/api/offer-optimizer/validate-allegro-content-export`, {
                ean: targetEan,
                productId: targetProductId,
                offerId: effOfferId ? String(effOfferId).trim() : undefined,
                accountId: effAccountId,
                htmlContent: editorHtml,
                images: visionTickets,
                title: effTitle,
                includeImages: effIncludeImages,
                includeDescription: effIncludeDesc,
                includeTitle: effIncludeTitle,
                aiFlagsOverride: effAiFlags
            }, { headers: { Authorization: `Bearer ${token}` } });

            setAllegroContentValidationResult({
                ...res.data,
                _validatedTitle: effTitle,
                _validatedIncludeTitle: effIncludeTitle
            });
            if (overrideOptions.includeTitle === undefined && res.data?.titlePreview?.blockedByTrusted) {
                setAllegroContentIncludeTitle(false);
            }
            if (res.data?.offer?.id) {
                setAllegroOfferId(String(res.data.offer.id));
            }
            if (res.data?.account?.id) {
                setAllegroAccountId(String(res.data.account.id));
            }
            if (Array.isArray(res.data?.matchedCandidates) && res.data.matchedCandidates.length > 0) {
                setAllegroOfferCandidates(res.data.matchedCandidates);
            }
            if (overrideOptions.aiFlagsOverride === undefined && Array.isArray(res.data?.imagesPreview?.next)) {
                const initialAiMap = {};
                res.data.imagesPreview.next.forEach(img => {
                    initialAiMap[img.slotIndex] = Boolean(img.isAiCoCreated);
                });
                setAllegroAiFlagsOverride(initialAiMap);
            }
            setAllegroContentConfirmStep(0);
            setAllegroContentPreviewDirty(false);
            setShowAllegroContentModal(true);
        } catch (err) {
            console.error('[AllegroContentPreflight] Błąd:', err);
            alert('Błąd przygotowania eksportu opisu i zdjęć do Allegro: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsValidatingAllegroContent(false);
        }
    };

    const handleConfirmAllegroContentExport = async () => {
        if (!allegroContentValidationResult?.offer?.id || !allegroContentValidationResult?.exportToken) return;
        if (allegroContentConfirmStep !== 1) return;
        setIsExportingAllegroContent(true);
        try {
            const targetEan = effectiveEan || liveEan || newProductForm.ean;
            const res = await axios.post(`${API_URL}/api/offer-optimizer/export-allegro-content`, {
                ean: targetEan,
                productId: editingProduct,
                offerId: allegroContentValidationResult.offer.id,
                accountId: allegroContentValidationResult.account?.id || (allegroAccountId !== 'ALL' ? allegroAccountId : ''),
                htmlContent: editorHtml,
                images: visionTickets,
                title: allegroContentValidationResult._validatedTitle !== undefined ? allegroContentValidationResult._validatedTitle : liveTitle,
                includeImages: allegroExportIncludeImages,
                includeDescription: allegroExportIncludeDescription,
                includeTitle: allegroContentValidationResult._validatedIncludeTitle !== undefined ? allegroContentValidationResult._validatedIncludeTitle : allegroContentIncludeTitle,
                aiFlagsOverride: allegroAiFlagsOverride,
                exportToken: allegroContentValidationResult.exportToken,
                confirmedTwice: true
            }, { headers: { Authorization: `Bearer ${token}` } });

            const serverWarnings = Array.isArray(res.data?.warnings) && res.data.warnings.length > 0
                ? res.data.warnings.filter(w => w && !String(res.data?.message || '').includes(w))
                : [];
            const warnSuffix = serverWarnings.length > 0 ? `\n\nUwagi:\n- ${serverWarnings.join('\n- ')}` : '';
            alert((res.data?.message || 'Opis i zdjęcia zostały wysłane bezpośrednio do oferty Allegro!') + warnSuffix);
            setAllegroContentConfirmStep(0);
            setShowAllegroContentModal(false);
            if (fetchAppGlobalData) fetchAppGlobalData();
        } catch (err) {
            console.error('[AllegroContentExport] Błąd:', err);
            alert('Błąd wysyłki opisu i zdjęć do Allegro API: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsExportingAllegroContent(false);
        }
    };

    const handleValidateVonHalskyExport = async (overrideOptions = {}) => {
        const targetEan = String(effectiveEan || liveEan || newProductForm.ean || '').trim();
        const targetProductId = editingProduct || undefined;
        if (!targetEan && !targetProductId) {
            alert('Wybierz lub zapisz produkt (EAN / ID) przed uruchomieniem Pre-flight Von Halsky.');
            return;
        }
        setIsValidatingVonHalsky(true);
        try {
            const effAccountId = overrideOptions.accountId !== undefined
                ? overrideOptions.accountId
                : (vonHalskyAccountId || undefined);
            const initialOverrides = overrideOptions.overrides || {
                name: liveTitle || newProductForm.name || '',
                brand: brandSearchTerm || '',
                priceAmount: newProductForm.salePrice !== undefined && newProductForm.salePrice !== '' ? newProductForm.salePrice : undefined,
                taxRateInfo: newProductForm.taxRate !== undefined && newProductForm.taxRate !== '' ? `${newProductForm.taxRate}%` : undefined,
                stockQuantity: newProductForm.stock !== undefined && newProductForm.stock !== '' ? newProductForm.stock : undefined
            };
            const res = await axios.post(`${API_URL}/api/offer-optimizer/validate-vonhalsky-export`, {
                ean: targetEan,
                productId: targetProductId,
                accountId: effAccountId,
                mode: overrideOptions.mode || 'auto',
                offerId: overrideOptions.offerId || '',
                categoryId: overrideOptions.categoryId || initialOverrides.categoryId || '',
                htmlContent: editorHtml,
                images: visionTickets,
                features: newProductForm.features || {},
                overrides: initialOverrides
            }, { headers: { Authorization: `Bearer ${token}` } });

            setVonHalskyValidationResult(res.data);
            if (res.data?.account?.id) {
                setVonHalskyAccountId(String(res.data.account.id));
            }
            setShowVonHalskyModal(true);
        } catch (err) {
            console.error('[VonHalskyPreflight] Błąd:', err);
            alert('Błąd przygotowania Pre-flight InPost Von Halsky: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsValidatingVonHalsky(false);
        }
    };

    const handleConfirmVonHalskyExport = async ({ accountId, mode, offerId, categoryId, overrides, exportToken, confirmedTwice }) => {
        if (confirmedTwice !== true || !exportToken) return;
        setIsExportingVonHalsky(true);
        try {
            const targetEan = String(effectiveEan || liveEan || newProductForm.ean || '').trim();
            const res = await axios.post(`${API_URL}/api/offer-optimizer/export-vonhalsky`, {
                ean: targetEan,
                productId: editingProduct || undefined,
                accountId: accountId || vonHalskyValidationResult?.account?.id || vonHalskyAccountId || undefined,
                mode,
                offerId,
                categoryId,
                htmlContent: editorHtml,
                images: visionTickets,
                features: newProductForm.features || {},
                overrides,
                exportToken,
                confirmedTwice: true
            }, { headers: { Authorization: `Bearer ${token}` } });

            const apiWarnings = Array.isArray(res.data?.warnings) && res.data.warnings.length > 0
                ? `\n\nUwagi:\n- ${res.data.warnings.join('\n- ')}`
                : '';
            const valErrors = Array.isArray(res.data?.validationErrors) && res.data.validationErrors.length > 0
                ? `\n\nUwagi walidacji oferty InPost:\n- ${res.data.validationErrors.map(e => e.validationMessage || e.validationCode).join('\n- ')}`
                : '';
            alert((res.data?.message || 'Oferta została wysłana do InPost Von Halsky!') + valErrors + apiWarnings);
            setShowVonHalskyModal(false);
            if (fetchAppGlobalData) fetchAppGlobalData();
        } catch (err) {
            console.error('[VonHalskyExport] Błąd:', err);
            alert('Błąd wysyłki do InPost Von Halsky API: ' + (err.response?.data?.error || err.message));
        } finally {
            setIsExportingVonHalsky(false);
        }
    };

    // === TUTAJ PRZENIESIONO PRZYCISK GENERUJ AEO ===
    const handleGenerateAEO = async () => {
        if (!editingProduct) {
            alert("Zapisz najpierw produkt, aby wygenerować AEO.");
            return;
        }
        try {
            const btn = document.getElementById('btn_generate_aeo_hub');
            const prevHtml = btn.innerHTML;
            btn.innerHTML = '<span class="animate-spin mr-2">⏳</span> Generuję...';
            btn.disabled = true;
            
            await axios.post(`${API_URL}/api/products/${editingProduct}/aeo`, {}, { headers: { Authorization: `Bearer ${token}` }});
            if (fetchAppGlobalData) await fetchAppGlobalData();
            alert('Sukces! Treść AEO (pod wyszukiwarki AI) została wygenerowana.');
            
            // Odśwież widok
            const res = await axios.get(`${API_URL}/api/products/${editingProduct}`, { headers: { Authorization: `Bearer ${token}` } });
            setNewProductForm(prev => ({ ...prev, aeoContent: res.data.aeoContent }));
            
            btn.innerHTML = prevHtml;
            btn.disabled = false;
        } catch (err) {
            alert('Błąd generowania AEO: ' + err.message);
            const btn = document.getElementById('btn_generate_aeo_hub');
            if(btn) { btn.innerHTML = '<CloudLightning className="w-4 h-4 mr-2" /> Generuj AEO'; btn.disabled = false; }
        }
    };

    const handleAutofillEAN = async () => {
        if (!newProductForm.ean) return alert('Zeskanuj lub wpisz kod EAN do wyszukania.');
        setAutofillEanLoading(true);
        try {
            const res = await axios.get(`${API_URL}/api/products/autofill/${newProductForm.ean}`, { headers: { Authorization: `Bearer ${token}` } });
            const { name, brand, sku, price, stock, baselinkerId, imageUrl, weight, length, width, height, taxRate, images, descriptionHtml, features, videoUrl, stockErpUnits, stockWmsUnits, allegroCategoryId, existingProductId, blWarning, source } = res.data;
            
            if (existingProductId) {
                setEditingProduct(existingProductId);
            }
            
            let matchedBrandId = newProductForm.brandId;
            if (brand && typeof brand === 'string') {
                const cleanBrand = brand.toLowerCase().trim();
                const matchedBrand = brands.find(b => b.name.toLowerCase().trim() === cleanBrand);
                
                if (matchedBrand) {
                    matchedBrandId = matchedBrand.id;
                } else {
                    try {
                        const brandRes = await axios.post(`${API_URL}/api/brands`, { name: brand.trim() }, { headers: { Authorization: `Bearer ${token}` } });
                        matchedBrandId = brandRes.data.id;
                        setBrands(prev => [...prev, brandRes.data]); 
                        if (fetchAppGlobalData) fetchAppGlobalData(); 
                    } catch (be) { console.error('Błąd auto-tworzenia marki', be); }
                }
            }
            
            if(matchedBrandId) {
                const b = brands.find(x => x.id === matchedBrandId) || {name: brand};
                setBrandSearchTerm(b.name);
            } else {
                setBrandSearchTerm(brand || '');
            }
            
            const useBaselinkerMedia = !skipBaselinkerMediaOnAutofill;
            const blImages = useBaselinkerMedia && Array.isArray(images) ? images : [];
            const isModifiedCard = blImages.length > 5;

            setNewProductForm(prev => ({
                ...prev,
                name: name || prev.name,
                sku: sku || prev.sku,
                salePrice: price || prev.salePrice,
                stock: stock !== undefined ? stock : prev.stock,
                baselinkerId: baselinkerId || prev.baselinkerId,
                brandId: matchedBrandId || prev.brandId,
                imageUrl: useBaselinkerMedia && isModifiedCard ? (imageUrl || prev.imageUrl) : '',
                weight: weight !== undefined ? weight : prev.weight,
                length: length !== undefined ? length : prev.length,
                width: width !== undefined ? width : prev.width,
                height: height !== undefined ? height : prev.height,
                taxRate: taxRate !== undefined ? taxRate : prev.taxRate,
                images: useBaselinkerMedia ? (images || []) : [],
                descriptionHtml: useBaselinkerMedia ? (descriptionHtml || '') : '',
                features: useBaselinkerMedia
                    ? (features || prev.features)
                    : stripHeavyImagesFromFeatures(features || prev.features || {}, { preserveExplicitClear: false }),
                videoUrl: videoUrl || prev.videoUrl,
                stockErpUnits: stockErpUnits !== undefined ? stockErpUnits : prev.stockErpUnits,
                stockWmsUnits: stockWmsUnits !== undefined ? stockWmsUnits : prev.stockWmsUnits,
                allegroCategoryId: allegroCategoryId || prev.allegroCategoryId
            }));
            setFeaturesHydrationRev(r => r + 1);
            setLiveEan(newProductForm.ean);
            setLiveTitle(name || '');
            setEditorHtml(
                useBaselinkerMedia && descriptionHtml && String(descriptionHtml).replace(/<[^>]*>/g, '').trim() !== ''
                    ? { sekcja1: descriptionHtml, sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: workspaceDefaultSekcja7 }
                    : { sekcja1: "", sekcja2: "", sekcja3: "", sekcja4: "", sekcja5: "", sekcja6: "", sekcjaTips: "", sekcja7: workspaceDefaultSekcja7 }
            );
            setEditorKey(prev => prev + 1);

            // Logika biletów wizualnych dla Slotu 1:
            // Jeśli pobrano <= 5 zdjęć (lub operator wybrał start bez mediów z BaseLinkera): Slot 1 czeka na ręczny upload wysokiej jakości packshotu.
            // Jeśli pobrano > 5 zdjęć: Karta była już poprawiona w Nexusie, przekazujemy pierwsze zdjęcie do Slotu 1.
            let autofillTickets = [];
            if (isModifiedCard) {
                autofillTickets = blImages.map(img => ({ originalUrl: img }));
            } else {
                autofillTickets = [
                    { originalUrl: '', alerts: ["Wymagany nowy packshot wysokiej jakości"], isCompliant: false, replacedUrl: null },
                    ...blImages.slice(1).map(img => ({ originalUrl: img }))
                ];
            }
            while (autofillTickets.length < 6) {
                autofillTickets.push({
                    originalUrl: `Wymagane nowe zdjęcie (nr ${autofillTickets.length + 1})`,
                    alerts: ["Pusty slot"],
                    isCompliant: false,
                    replacedUrl: null
                });
            }
            setVisionTickets(autofillTickets);

            // BaseLinker zawiódł – dane (jeśli są) pochodzą ze źródła zastępczego. Informujemy operatora po wypełnieniu formularza.
            if (blWarning) {
                console.warn('--- BASELINKER WARNING (autofill fallback) ---', { blWarning, source });
                alert(`Dane NIE zostały pobrane z BaseLinkera${source ? ` (użyto źródła zastępczego: ${source})` : ''}.\n\n${describeBaselinkerError(blWarning)}`);
            }
        } catch (err) {
            const debugInfo = err.response?.data?.debug;
            console.log('--- BASELINKER DEBUG INFO ---', debugInfo);
            alert(describeAutofillError(err));
        } finally {
            setAutofillEanLoading(false);
        }
    };

    const handleFetchBaselinkerId = async () => {
        if (!newProductForm.ean || !newProductForm.sku) {
            return alert('Zarówno EAN, jak i SKU muszą być uzupełnione, aby pobrać BaseLinker ID.');
        }
        setFetchBaselinkerIdLoading(true);
        try {
            const res = await axios.get(`${API_URL}/api/products/baselinker-id?ean=${encodeURIComponent(newProductForm.ean)}&sku=${encodeURIComponent(newProductForm.sku)}`, { headers: { Authorization: `Bearer ${token}` } });
            if (res.data.productId) {
                setNewProductForm(prev => ({...prev, baselinkerId: res.data.productId.toString()}));
            }
        } catch (err) {
            console.error('Błąd pobierania BaseLinker ID:', err);
            alert('Błąd pobierania ID. ' + (err.response?.data?.error || err.message));
        } finally {
            setFetchBaselinkerIdLoading(false);
        }
    };

    const labelClass = "text-[10px] font-black text-slate-500 uppercase tracking-widest mb-1 block";
    const inputClass = "w-full bg-slate-50 border border-slate-300 text-slate-800 text-sm font-bold rounded-sm px-4 py-3 focus:outline-none focus:border-indigo-500 transition-colors shadow-inner";

    const filteredBrands = brands.filter(b => b.name && b.name.toLowerCase().includes((brandSearchTerm || '').toLowerCase()));

    const renderAllegroTitlePreviewCard = ({ titlePreview, includeChecked, onToggleInclude }) => {
        if (!titlePreview) return null;
        const currentLen = [...(titlePreview.current || '')].length;
        const nextLen = titlePreview.length ?? [...(titlePreview.next || '')].length;
        const isInvalid = Boolean(includeChecked && !titlePreview.blockedByTrusted && titlePreview.changed && titlePreview.validation && !titlePreview.validation.valid);
        let statusLabel = 'BEZ ZMIAN';
        let statusClass = 'bg-slate-100 text-slate-600';
        if (titlePreview.blockedByTrusted) {
            statusLabel = 'TRUSTED (BLOKADA)';
            statusClass = 'bg-amber-100 text-amber-800';
        } else if (isInvalid) {
            statusLabel = 'BŁĄD WALIDACJI';
            statusClass = 'bg-rose-100 text-rose-700';
        } else if (titlePreview.willUpdate) {
            statusLabel = 'AKTUALIZUJ';
            statusClass = 'bg-indigo-100 text-indigo-700';
        } else if (titlePreview.changed && !includeChecked) {
            statusLabel = 'POMINIĘTY';
            statusClass = 'bg-amber-100 text-amber-800';
        }
        return (
            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center space-x-2">
                        <h4 className="text-xs font-black text-slate-700 uppercase tracking-widest">
                            Tytuł oferty Allegro (name)
                        </h4>
                        <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase ${statusClass}`}>
                            {statusLabel}
                        </span>
                    </div>
                    <label className="flex items-center space-x-2 text-xs font-bold text-slate-700 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={Boolean(includeChecked)}
                            disabled={Boolean(titlePreview.blockedByTrusted)}
                            onChange={e => onToggleInclude(e.target.checked)}
                            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Wyślij tytuł oferty (name)</span>
                    </label>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-sm">
                        <div className="flex items-center justify-between text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">
                            <span>Obecnie na Allegro</span>
                            <span className="font-mono">{currentLen} / 75 zn.</span>
                        </div>
                        <div className="font-bold text-slate-700 break-words">{titlePreview.current || '—'}</div>
                    </div>
                    <div className={`p-3 border rounded-sm ${isInvalid ? 'bg-rose-50 border-rose-200' : (titlePreview.willUpdate ? 'bg-indigo-50/60 border-indigo-200' : 'bg-slate-50 border-slate-200')}`}>
                        <div className="flex items-center justify-between text-[10px] font-black text-slate-500 uppercase tracking-widest mb-1">
                            <span>Nowy tytuł z PIM</span>
                            <span className={`font-mono ${nextLen > 75 || nextLen < 12 ? 'text-rose-600 font-black' : 'text-slate-600'}`}>{nextLen} / 75 zn.</span>
                        </div>
                        <div className={`font-black break-words ${isInvalid ? 'text-rose-700' : (titlePreview.willUpdate ? 'text-indigo-800' : 'text-slate-700')}`}>
                            {titlePreview.next || '—'}
                        </div>
                    </div>
                </div>
                {titlePreview.validation?.errors?.length > 0 && includeChecked && titlePreview.changed && !titlePreview.blockedByTrusted && (
                    <div className="text-[11px] font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-sm p-2.5">
                        {titlePreview.validation.errors.join(' ')}
                    </div>
                )}
            </div>
        );
    };

    return (
        <div className="flex-1 flex flex-col p-4 bg-slate-900 h-full w-full relative min-h-0 overflow-hidden">
            <div className="bg-slate-800 rounded-lg shadow-xl mb-4 shrink-0 flex items-center justify-between p-4 border border-slate-700">
                <div className="flex items-center">
                    <div className="w-10 h-10 bg-indigo-500/20 rounded-lg flex items-center justify-center mr-4 border border-indigo-500/30">
                        <Rocket className="w-5 h-5 text-indigo-400" />
                    </div>
                    <div>
                        <h2 className="text-xl font-black text-white uppercase tracking-tighter">Unified Product Pipeline</h2>
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Karta PIM & Supervisor Agent Hub</p>
                    </div>
                </div>
                <div className="flex space-x-3">
                    <button onClick={onClose} className="px-4 py-2 bg-slate-700 hover:bg-slate-600 text-white rounded-md text-xs font-bold uppercase transition-colors">
                        Wróć do Katalogu
                    </button>
                    <button 
                        type="button"
                        onClick={() => {
                            if (!window.confirm("Czy na pewno chcesz usunąć lokalny szkic z przeglądarki i przeładować kartotekę z bazy?")) return;
                            localStorage.removeItem(DRAFT_KEY);
                            setPipelineStatus('IDLE');
                            setPipelinePhase('');
                            setActiveNodes([]);
                            setNodeStatuses({});
                            window.location.reload();
                        }}
                        className="px-4 py-2 bg-slate-800 hover:bg-rose-950/60 text-slate-300 hover:text-rose-300 border border-slate-600 hover:border-rose-500/50 rounded-md text-xs font-bold uppercase transition-all"
                        title="Usuwa zacięty szkic z LocalStorage przeglądarki"
                    >
                        Wyczyść Szkic
                    </button>
                    <label className="flex items-center text-[10px] font-bold text-slate-300 uppercase tracking-wider cursor-pointer bg-slate-800/80 px-3 py-2 rounded-md border border-slate-700 hover:border-slate-600 select-none transition-colors" title="Jeśli zaznaczone, agent wygeneruje scenerie AI wyłącznie dla pustych slotów 2, 3, 5, 6 (istniejące zdjęcia są chronione).">
                        <input 
                            type="checkbox" 
                            checked={autoGenerateLifestyle} 
                            onChange={(e) => setAutoGenerateLifestyle(e.target.checked)} 
                            className="mr-2 rounded accent-indigo-500 cursor-pointer w-3.5 h-3.5" 
                        />
                        <span>Auto-scenerie AI</span>
                    </label>
                    <button 
                        type="button"
                        onClick={() => handleTriggerPipeline(null, true, { skipImages: true })} 
                        className="px-4 py-2 bg-slate-800 hover:bg-indigo-950/60 text-slate-300 hover:text-indigo-300 border border-slate-600 hover:border-indigo-500/50 rounded-md text-xs font-bold uppercase transition-all flex items-center shadow-sm"
                        title="Uruchamia tylko potok generowania opisu i parametrów (0 zapytań do API Photoroom, 100% ochrona tokenów)"
                    >
                        <FileText className="w-4 h-4 mr-1.5 text-indigo-400" /> Tylko Opis
                    </button>
                    <button onClick={handleTriggerPipelineFromScratch} className="px-6 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md text-xs font-bold uppercase transition-colors flex items-center shadow-[0_0_15px_rgba(79,70,229,0.4)]">
                        <Cpu className="w-4 h-4 mr-2" /> Zapisz PIM i Uruchom Agenta
                    </button>
                </div>
            </div>

            {/* Baner równoległego generowania scenerii AI */}
            {Object.values(generatingSlots).filter(Boolean).length > 0 && (
                <div className="bg-indigo-950/90 border border-indigo-500/50 rounded-lg p-3 px-4 mb-4 flex items-center justify-between shrink-0 shadow-lg shadow-indigo-950/50">
                    <div className="flex items-center space-x-3">
                        <div className="w-8 h-8 rounded-full border-2 border-indigo-400 border-t-transparent animate-spin flex items-center justify-center">
                            <Sparkles className="w-4 h-4 text-indigo-400" />
                        </div>
                        <div>
                            <div className="text-xs font-black text-white uppercase tracking-wider flex items-center">
                                <span>Równoległe generowanie scenerii lifestyle AI</span>
                                <span className="ml-2 bg-indigo-500/30 text-indigo-300 text-[10px] px-2 py-0.5 rounded border border-indigo-400/30">
                                    Sloty: {Object.entries(generatingSlots).filter(([_, v]) => v).map(([k]) => `#${Number(k) + 1}`).join(', ')}
                                </span>
                            </div>
                            <div className="text-[10px] text-indigo-300">
                                Photoroom AI generuje fotorealistyczne otoczenie produktowe równolegle z potokiem EAN Pipeline.
                            </div>
                        </div>
                    </div>
                    <div className="text-[10px] font-mono font-bold text-indigo-300 bg-indigo-900/60 px-3 py-1 rounded border border-indigo-700/50 flex items-center">
                        <RefreshCw className="w-3.5 h-3.5 mr-1.5 animate-spin text-indigo-400" />
                        Przetwarzanie w toku ({Object.values(generatingSlots).filter(Boolean).length})
                    </div>
                </div>
            )}
            
            <div className="flex-1 overflow-y-auto custom-scrollbar p-6 space-y-10 pb-32">
                
                {/* === SUPERVISOR AGENT PIPELINE === */}
                {pipelineStatus === 'HITL_PAUSED' ? (
                    <div className="flex flex-col space-y-6">
                        <div className="bg-red-950/40 border border-red-700 rounded-lg p-6 flex flex-col items-center justify-center space-y-4 text-center">
                            <AlertTriangle className="w-12 h-12 text-red-500" />
                            <h3 className="text-xl font-bold text-red-400">Wymagana interwencja człowieka (HITL)</h3>
                            <p className="text-red-200">
                                Węzeł <strong>{hitlAlert?.node || 'UNKNOWN'}</strong> zgłosił brak krytycznych danych/błąd walidacji:
                            </p>
                            <div className="font-mono text-white bg-red-900/50 px-4 py-2 rounded max-w-2xl whitespace-pre-wrap break-words border border-red-800">
                                {hitlAlert?.alert || 'Brak dodatkowych informacji.'}
                            </div>
                            {hitlAlert?.alert?.includes('OSINT_CONFLICTING_INCI_MAX_RETRYS') && hitlAlert?.candidates && hitlAlert.candidates.length > 0 && (
                                <div className="mt-4 w-full max-w-2xl bg-slate-900 rounded p-4 border border-slate-700">
                                    <h4 className="text-white font-bold mb-2 text-left">Wybierz właściwy skład INCI (zostanie skopiowany do formularza PIM poniżej):</h4>
                                    <div className="flex flex-col space-y-3 text-left">
                                        {hitlAlert.candidates.map((cand, idx) => (
                                            <div key={idx} className="flex items-start p-3 border border-slate-600 rounded bg-slate-800">
                                                <input 
                                                    type="radio" 
                                                    id={`cand-${idx}`} 
                                                    name="inci-candidate" 
                                                    className="mt-1 mr-3"
                                                    onChange={() => {
                                                        setNewProductForm(prev => {
                                                            const updatedFeatures = { ...prev.features };
                                                            updatedFeatures['INCI'] = cand;
                                                            updatedFeatures['Skład'] = cand;
                                                            return { ...prev, features: updatedFeatures };
                                                        });
                                                    }}
                                                />
                                                <label htmlFor={`cand-${idx}`} className="text-slate-300 text-sm cursor-pointer whitespace-pre-wrap flex-1">
                                                    <span className="font-bold text-indigo-400">Wersja {idx + 1}:</span><br/>
                                                    {cand}
                                                </label>
                                            </div>
                                        ))}
                                    </div>
                                    <p className="text-xs text-slate-400 mt-3 text-left">Wybierz jeden z powyższych składów. Następnie kliknij "Zatwierdź brak i kontynuuj".</p>
                                </div>
                            )}
                            <p className="text-red-300 text-sm max-w-md pt-2">
                                Potok został wstrzymany zgodnie z polityką bezpieczeństwa. Możesz uzupełnić dane w systemie i spróbować ponownie, lub wymusić kontynuację pomimo braków.
                            </p>
                            <div className="flex space-x-4 pt-4">
                                <button onClick={() => { setPipelineStatus('IDLE'); setPipelinePhase(''); setActiveNodes([]); setNodeStatuses({}); }} className="px-4 py-2 bg-slate-800 text-slate-300 rounded hover:bg-slate-700 transition font-bold border border-slate-600">
                                    Przerwij
                                </button>
                                <button onClick={() => {
                                    const newOverrides = [...new Set([...accumulatedHitlOverrides, hitlAlert?.node])].filter(Boolean);
                                    setAccumulatedHitlOverrides(newOverrides);
                                    handleTriggerPipeline(newOverrides, false, { skipImages: true });
                                }} className="px-6 py-2 bg-red-600 text-white font-bold rounded hover:bg-red-500 shadow-lg shadow-red-900/50 transition">
                                    Zatwierdź brak i kontynuuj
                                </button>
                            </div>
                        </div>
                    </div>
                ) : pipelineStatus === 'THINKING' ? (
                    
                            <div className="flex flex-col h-full space-y-6">
                                <div className="bg-slate-900 border border-slate-700 rounded-lg p-6">
                                    <h4 className="text-sm font-bold text-indigo-400 mb-2 uppercase tracking-widest flex items-center">
                                        <Loader2 className="w-5 h-5 mr-3 animate-spin" /> {pipelinePhase || 'Inicjalizacja Systemu...'}
                                    </h4>
                                    <div className="flex flex-wrap gap-3 mt-4">
                                        {activeNodes.map(node => (
                                            <div key={node} className="px-3 py-1.5 bg-indigo-500/20 border border-indigo-500/50 text-indigo-300 text-xs font-bold rounded-md animate-pulse">
                                                {node.replace(/_/g, ' ')}
                                            </div>
                                        ))}
                                    </div>
                                    <div className="mt-4 text-xs text-slate-500 font-mono flex flex-wrap gap-4">
                                        {Object.entries(nodeStatuses).map(([node, status]) => {
                                            const isCompleted = status === 'COMPLETED' || status === 'OK' || status === 'SKIPPED' || status === 'ERROR_IGNORED';
                                            const isInProgress = status === 'IN_PROGRESS' || status === 'RUNNING' || status === 'RETRYING';
                                            const isError = status === 'ERROR' || status === 'HALTED_HITL_REQUIRED' || status === 'CRITICAL_INPUT_ERROR' || status === 'CRITICAL_MISSING_INCI';
                                            return (
                                                <div key={node} className={`flex items-center space-x-1 ${isCompleted ? 'text-emerald-400' : isInProgress ? 'text-indigo-400' : isError ? 'text-rose-400' : 'text-slate-500'}`}>
                                                    {isCompleted && <CheckCircle2 className="w-3 h-3" />}
                                                    {isInProgress && <Loader2 className="w-3 h-3 animate-spin" />}
                                                    {isError && <AlertTriangle className="w-3 h-3" />}
                                                    <span>{node.split('_').pop()}{status === 'RETRYING' ? ' (retry)' : ''}</span>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                                <div className="flex-1 bg-[#0a0a0a] rounded-lg border border-slate-700 p-4 font-mono text-[11px] overflow-y-auto flex flex-col custom-scrollbar shadow-inner">
                                    <div className="text-slate-500 mb-3 uppercase tracking-widest text-[9px] border-b border-slate-800 pb-2 flex justify-between">
                                        <span>Terminal Agenta (Live Logs)</span>
                                        <span>{pipelineLogs.length} Zdarzeń</span>
                                    </div>
                                    <div className="flex-1 overflow-y-auto flex flex-col space-y-1 pb-4">
                                        {pipelineLogs.map((log, i) => (
                                            <div key={i} className="flex space-x-3 hover:bg-slate-800/30 px-1 py-0.5 rounded transition-colors">
                                                <span className="text-slate-600 shrink-0">[{log.time}]</span>
                                                <span className="text-indigo-400 shrink-0 font-bold">[{log.agentId}]</span>
                                                <span className="text-emerald-400 break-words">
                                                    {typeof log.msg === 'object' ? JSON.stringify(log.msg) : log.msg}
                                                </span>
                                            </div>
                                        ))}
                                        {pipelineLogs.length === 0 && <div className="text-slate-600 italic mt-2">Oczekiwanie na strumień zdarzeń z węzłów Swarm...</div>}
                                    </div>
                                </div>
                            </div>
                        
                ) : (
                    <div className="space-y-8">
                        {/* 1. Tytuł */}
                        <div className="bg-slate-900 rounded-2xl p-6 border border-slate-800 shadow-xl">
                            <TitleValidator liveTitle={liveTitle} setLiveTitle={setLiveTitle} isRegeneratingTitle={isRegeneratingTitle} handleRegenerateTitle={handleRegenerateTitle} />
                        </div>

                        {/* 2. Vision AI i Symulator + Geo/AEO */}
                        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
                            {/* Lewa kolumna: Vision AI i Symulator */}
                            <div className="xl:col-span-5 flex flex-col space-y-6 h-full">
                                {/* Vision AI */}
                                <div className="bg-slate-900 rounded-2xl p-6 border border-slate-800 shadow-xl flex flex-col">
                                    <h2 className="text-xs font-black uppercase tracking-[0.2em] text-slate-500 mb-4 flex items-center justify-between">
                                        <span className="flex items-center"><Search className="w-4 h-4 mr-2 text-indigo-400" /> Audyt Multimodalny (Vision AI)</span>
                                        <span className="bg-indigo-500/10 text-indigo-400 px-2 py-1 rounded-md text-[10px]">
                                            {visionTickets && visionTickets.length > 0 ? `${visionTickets.filter(v => v.isCompliant || v.replacedUrl).length} / ${visionTickets.length} Poprawne` : '0 / 0'}
                                        </span>
                                    </h2>
                                    <div className="grid grid-cols-2 gap-2 mb-6">
                                        <button 
                                            type="button"
                                            onClick={() => {
                                                const primaryCandidate = (visionTickets && visionTickets[0]) ? (visionTickets[0].replacedUrl || visionTickets[0].originalUrl) : (newProductForm.imageUrl || (newProductForm.images && newProductForm.images[0]));
                                                if (!primaryCandidate || primaryCandidate.includes('Wymagane nowe zdjęcie')) {
                                                    alert("Wymagany packshot w Slocie 1 do wygenerowania scenerii.");
                                                    return;
                                                }
                                                triggerParallelSlotGenerations([1, 2, 4, 5], effectiveEan, visionTickets[0] || { originalUrl: primaryCandidate }, visionTickets, { forceRegenerate: false });
                                            }}
                                            className="py-2 px-2 bg-indigo-600/20 hover:bg-indigo-600/40 text-indigo-300 border border-indigo-500/30 rounded text-[10px] font-bold uppercase tracking-wider flex items-center justify-center transition-all"
                                            title="Generuje scenerie Photoroom AI wyłącznie dla slotów 2, 3, 5, 6, które nie mają jeszcze wygenerowanego zdjęcia"
                                        >
                                            <Sparkles className="w-3.5 h-3.5 mr-1 text-indigo-400" /> Generuj brakujące
                                        </button>
                                        <button 
                                            type="button"
                                            onClick={() => {
                                                const primaryCandidate = (visionTickets && visionTickets[0]) ? (visionTickets[0].replacedUrl || visionTickets[0].originalUrl) : (newProductForm.imageUrl || (newProductForm.images && newProductForm.images[0]));
                                                if (!primaryCandidate || primaryCandidate.includes('Wymagane nowe zdjęcie')) {
                                                    alert("Wymagany packshot w Slocie 1 do wygenerowania scenerii.");
                                                    return;
                                                }
                                                if (!window.confirm("Wymuszenie ponownej generacji zastąpi dotychczasowe zdjęcia w slotach 2, 3, 5, 6 i zużyje nowe tokeny API Photoroom. Czy na pewno chcesz kontynuować?")) return;
                                                triggerParallelSlotGenerations([1, 2, 4, 5], effectiveEan, visionTickets[0] || { originalUrl: primaryCandidate }, visionTickets, { forceRegenerate: true });
                                            }}
                                            className="py-2 px-2 bg-slate-800 hover:bg-amber-950/40 text-slate-400 hover:text-amber-300 border border-slate-700 hover:border-amber-500/40 rounded text-[10px] font-bold uppercase tracking-wider flex items-center justify-center transition-all"
                                            title="Wymusza ponowne wygenerowanie wszystkich 4 slotów lifestylowych z nadpisaniem"
                                        >
                                            <RefreshCw className="w-3.5 h-3.5 mr-1" /> Wymuś (4x)
                                        </button>
                                    </div>
                                    <div className="grid grid-cols-1 gap-6 flex-grow content-start">
                                        {visionTickets && visionTickets.length > 0 ? visionTickets.map((ticket, i) => (
                                            <PhotographicAuditorCard 
                                                key={i} index={i} ean={effectiveEan} imageObj={ticket} primaryImageObj={visionTickets[0]}
                                                socket={socket}
                                                isExternalGenerating={Boolean(generatingSlots[i])}
                                                externalTrendReport={slotTrendReports[i] || null}
                                                onImageReplace={(newUrl) => {
                                                    setVisionTickets(prev => {
                                                        const updated = [...prev];
                                                        if (!updated[i]) updated[i] = { originalUrl: `Slot #${i + 1}` };
                                                        updated[i] = { ...updated[i], replacedUrl: newUrl, isCompliant: true, alerts: [] };
                                                        return updated;
                                                    });
                                                    // Synchronizacja wgranego packshotu ze Slotu 1 do formularza PIM
                                                    if (i === 0 && newUrl) {
                                                        setNewProductForm(prev => ({
                                                            ...prev,
                                                            imageUrl: newUrl
                                                        }));
                                                    }
                                                }} 
                                                onImageDelete={() => {
                                                    setVisionTickets(prev => {
                                                        const updated = [...prev];
                                                        updated[i] = { originalUrl: `Wymagane nowe zdjęcie (nr ${i + 1})`, alerts: ["Pusty slot"], isCompliant: false, replacedUrl: null };
                                                        return updated;
                                                    });
                                                    // Wyczyszczenie miniatury PIM po usunięciu packshotu ze Slotu 1
                                                    if (i === 0) {
                                                        setNewProductForm(prev => ({
                                                            ...prev,
                                                            imageUrl: ''
                                                        }));
                                                    }
                                                }}
                                                onView={(url) => setViewingImageUrl(url)}
                                            />
                                        )) : (
                                            <div className="text-center text-slate-500 text-sm py-4">Brak zdjęć do audytu.</div>
                                        )}
                                    </div>
                                    <button 
                                        onClick={() => setVisionTickets([...(visionTickets || []), { originalUrl: '', isCompliant: false, alerts: ["Upuść zdjęcie"] }])}
                                        className="mt-6 w-full py-4 border border-dashed border-slate-700 rounded-xl flex items-center justify-center text-slate-500 font-bold hover:border-indigo-500 hover:text-indigo-400 transition-all text-xs uppercase tracking-widest flex-shrink-0"
                                    >
                                        + Dodaj Slot Zdjęcia
                                    </button>
                                </div>

                                {/* Symulator przeniesiony na lewo i powiększony */}
                                <div className="bg-slate-900 rounded-2xl p-6 border border-slate-800 shadow-xl overflow-hidden h-[600px] relative flex-shrink-0 flex flex-col">
                                    <div className="flex items-center justify-between mb-4 flex-shrink-0 gap-2">
                                        <h2 className="text-xs font-black uppercase tracking-[0.2em] text-slate-500 flex items-center">
                                            <Box className="w-4 h-4 mr-2 text-indigo-400" /> Symulator Układu Kafelków
                                        </h2>
                                        {wsContentProfile?.presetId && (
                                            <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-400/30">
                                                Układ: {wsContentProfile.imageTextLayout === 'TEXT_LEFT' ? 'Tekst ←' : wsContentProfile.imageTextLayout === 'ALTERNATING' ? 'Naprzemiennie' : 'Zdjęcie ←'}
                                            </span>
                                        )}
                                    </div>
                                    <div className="relative flex-grow w-full overflow-y-auto overflow-x-hidden custom-scrollbar bg-slate-50 rounded-lg border border-slate-700 p-2">
                                        <div className="origin-top-left scale-[1.05] w-[95%] mx-auto">
                                            <TileSimulator customSections={(() => {
                                                const defaultOrder = ['sekcja1', 'sekcja2', 'sekcja3', 'sekcja4', 'sekcja5', 'sekcja7'];
                                                const hiddenSet = new Set((wsContentProfile?.hiddenSections || []).filter(k => k !== 'sekcja1' && k !== 'sekcja6'));
                                                const order = Array.isArray(wsContentProfile?.sectionOrder) && wsContentProfile.sectionOrder.length > 0
                                                    ? wsContentProfile.sectionOrder.filter(k => k !== 'sekcja6')
                                                    : defaultOrder;
                                                const slotByKey = { sekcja1: 1, sekcja2: 2, sekcja3: 3, sekcja4: 4, sekcja5: 5, sekcja7: 0 };
                                                const getTicketImg = (idx) => (visionTickets && visionTickets[idx]) ? (visionTickets[idx].replacedUrl || visionTickets[idx].originalUrl) : '';
                                                const visibleKeys = order.filter(key => {
                                                    if (hiddenSet.has(key)) return false;
                                                    if (key === 'sekcjaTips') {
                                                        return Boolean(wsContentProfile?.includeTipsSection || (editorHtml.sekcjaTips && editorHtml.sekcjaTips.replace(/<[^>]*>/g, '').trim()));
                                                    }
                                                    return true;
                                                });
                                                const usedSlots = new Set(visibleKeys.map(k => slotByKey[k]).filter(s => s !== undefined));
                                                const freeSlotForTips = [2, 4, 3, 5, 1, 0].find(s => !usedSlots.has(s));
                                                const layout = wsContentProfile?.imageTextLayout || 'IMAGE_LEFT';
                                                return visibleKeys.map((key, idx) => {
                                                    const imgSlot = slotByKey[key] !== undefined ? slotByKey[key] : (freeSlotForTips ?? -1);
                                                    const imgContent = imgSlot >= 0 ? getTicketImg(imgSlot) : '';
                                                    const imgItem = { type: 'IMAGE', content: imgContent };
                                                    const textItem = { type: 'TEXT', content: editorHtml[key] || '' };
                                                    if (imgSlot < 0) return { items: [textItem] };
                                                    const imageFirst = layout === 'TEXT_LEFT' ? false : (layout === 'ALTERNATING' ? (idx % 2 === 0) : true);
                                                    return { items: imageFirst ? [imgItem, textItem] : [textItem, imgItem] };
                                                });
                                            })()} />
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {/* Prawa kolumna: GEO/AEO (StrictWysiwyg) */}
                            <div className="xl:col-span-7 flex flex-col h-full">
                                <div className="bg-slate-900 rounded-2xl p-6 border border-slate-800 shadow-xl flex flex-col flex-grow">
                                    <div className="flex items-center justify-between mb-6 flex-shrink-0">
                                        <h2 className="text-xs font-black uppercase tracking-[0.2em] text-slate-500 flex items-center">
                                            <Database className="w-4 h-4 mr-2 text-indigo-400" /> Moduły Sprzedażowe (GEO/AEO)
                                        </h2>
                                        <div className="flex items-center space-x-3">
                                            <button 
                                                type="button"
                                                onClick={handleClearContentAndPhotos}
                                                disabled={isSavingDraft}
                                                className="px-3 py-2 bg-slate-800 hover:bg-rose-950/70 text-rose-300 border border-rose-500/40 text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-sm flex items-center disabled:opacity-50"
                                                title="Usuwa na stałe wszystkie opisy HTML, zdjęcia oferty i zdjęcia etykiet (również z bazy)"
                                            >
                                                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                                                Wyczyść Opisy i Zdjęcia
                                            </button>
                                            <button 
                                                onClick={handleSaveDraft} 
                                                disabled={isSavingDraft} 
                                                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-md flex items-center disabled:opacity-50"
                                            >
                                                {isSavingDraft ? <RefreshCw className="w-4 h-4 mr-2 animate-spin" /> : <Save className="w-4 h-4 mr-2" />}
                                                Zapisz Szkic AI
                                            </button>
                                            <button 
                                                onClick={handleValidateExport}
                                                disabled={isValidatingExport}
                                                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-md flex items-center disabled:opacity-50"
                                            >
                                                {isValidatingExport ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
                                                Eksport Baselinker
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleValidateAllegroParamsExport()}
                                                disabled={isValidatingAllegroParams}
                                                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-md flex items-center disabled:opacity-50"
                                                title="Waliduje tytuł oferty (name), parametry kategorii, skład INCI oraz czyste ostrzeżenia bez emotikonów i wysyła je bezpośrednio do Allegro REST API"
                                            >
                                                {isValidatingAllegroParams ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Zap className="w-4 h-4 mr-2" />}
                                                Wyślij Parametry Allegro
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleValidateAllegroContentExport()}
                                                disabled={isValidatingAllegroContent}
                                                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-md flex items-center disabled:opacity-50"
                                                title="Otwiera Pre-flight weryfikacji i wysyła gotowy tytuł, opis oraz zdjęcia bezpośrednio na wybrane konto/ofertę Allegro"
                                            >
                                                {isValidatingAllegroContent ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Image className="w-4 h-4 mr-2" />}
                                                Wyślij Opis i Zdjęcia Allegro
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleValidateVonHalskyExport()}
                                                disabled={isValidatingVonHalsky}
                                                className="px-4 py-2 bg-yellow-400 hover:bg-yellow-300 text-slate-950 text-[10px] uppercase font-black tracking-widest rounded-md transition-all shadow-md flex items-center disabled:opacity-50"
                                                title="Otwiera Pre-flight weryfikacji i (po dwukrotnym potwierdzeniu) wysyła ofertę do InPost Von Halsky API"
                                            >
                                                {isValidatingVonHalsky ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Package className="w-4 h-4 mr-2" />}
                                                Wyślij do Von Halsky
                                            </button>
                                        </div>
                                    </div>
                                    <div className="space-y-6 overflow-y-auto pr-2 custom-scrollbar flex-grow" style={{ minHeight: '600px' }}>
                                        {(() => {
                                            const labelByKey = {
                                                sekcja1: 'Moduł 1: Mocne Strony (Zdjęcie 2)',
                                                sekcja2: 'Moduł 2: FAQ / Pytania (Zdjęcie 3)',
                                                sekcja3: 'Moduł 3: Detale i Skład INCI (Zdjęcie 4)',
                                                sekcja4: 'Moduł 4: Sposób użycia (Zdjęcie 5)',
                                                sekcja5: 'Moduł 5: Specyfikacja Techniczna (Zdjęcie 6)',
                                                sekcjaTips: 'Moduł dodatkowy: Porady i praktyczne tipy',
                                                sekcja7: 'Moduł 7: Reklama / Dystrybucja (Zdjęcie 1)'
                                            };
                                            const hiddenSet = new Set((wsContentProfile?.hiddenSections || []).filter(k => k !== 'sekcja1' && k !== 'sekcja6'));
                                            const baseOrder = Array.isArray(wsContentProfile?.sectionOrder) && wsContentProfile.sectionOrder.length > 0
                                                ? wsContentProfile.sectionOrder.filter(k => k !== 'sekcja6')
                                                : ['sekcja1', 'sekcja2', 'sekcja3', 'sekcja4', 'sekcja5', 'sekcja7'];
                                            const orderedKeys = [...baseOrder];
                                            if ((wsContentProfile?.includeTipsSection || (editorHtml.sekcjaTips && editorHtml.sekcjaTips.replace(/<[^>]*>/g, '').trim())) && !orderedKeys.includes('sekcjaTips')) {
                                                orderedKeys.splice(Math.max(orderedKeys.length - 1, 1), 0, 'sekcjaTips');
                                            }
                                            for (const stdKey of ['sekcja1', 'sekcja2', 'sekcja3', 'sekcja4', 'sekcja5', 'sekcja7']) {
                                                if (!orderedKeys.includes(stdKey)) orderedKeys.push(stdKey);
                                            }
                                            orderedKeys.push('sekcja6');
                                            return orderedKeys
                                                .filter(key => key !== 'sekcjaTips' || wsContentProfile?.includeTipsSection || (editorHtml.sekcjaTips && editorHtml.sekcjaTips.replace(/<[^>]*>/g, '').trim()))
                                                .map((key) => {
                                                    const isHidden = key !== 'sekcja6' && hiddenSet.has(key);
                                                    const label = key === 'sekcja6'
                                                        ? 'Moduł 6: Bezpieczeństwo / GPSR (tylko pole GPSR — nie idzie do opisu)'
                                                        : (labelByKey[key] || key);
                                                    return (
                                                        <div key={`${editorKey}-${key}`} className={isHidden ? 'opacity-65' : ''}>
                                                            <div className="flex items-center justify-between gap-2 mb-2">
                                                                <label className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block">{label}</label>
                                                                {isHidden && (
                                                                    <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/30">
                                                                        Ukryta w eksporcie tego klienta
                                                                    </span>
                                                                )}
                                                                {key === 'sekcja6' && (
                                                                    <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                                                                        Nienaruszalna sekcja prawna z etykiety
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="bg-slate-50 rounded-lg overflow-hidden border border-slate-700">
                                                                <StrictWysiwyg 
                                                                    initialContent={editorHtml[key] || ""} 
                                                                    onChange={html => setEditorHtml(prev => ({ ...prev, [key]: html }))} 
                                                                />
                                                            </div>
                                                        </div>
                                                    );
                                                });
                                        })()}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* === PIM DATA (ALL PREVIOUS LEFT-COLUMN SECTIONS) === */}
                <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 mt-12 overflow-hidden">
                    <div className="bg-slate-100 px-6 py-4 border-b border-slate-200">
                        <h3 className="text-lg font-black text-slate-800 uppercase tracking-widest flex items-center">
                            <Database className="w-5 h-5 mr-3 text-indigo-500" /> Dane Kartoteki PIM i Parametry
                        </h3>
                    </div>
                    <div className="p-8 space-y-12">
                        
                                        
                                        <div className="flex flex-col xl:flex-row gap-6 mb-6">
                                           {/* Panel Skanera Etykiet Przód (1) + Tył, Boki, Góra, Dół (5) (SSOT przed startem potoku) */}
                                           {(() => {
                                              const backSlots = getBackLabelSlotsFromFeatures(newProductForm?.features || {});
                                              const activeBackCount = backSlots.filter(Boolean).length;
                                              const backSlotConfigs = [
                                                 { idx: 0, key: BACK_LABEL_SLOT_KEYS[0], label: 'Tył', hint: 'Główny tył' },
                                                 { idx: 1, key: BACK_LABEL_SLOT_KEYS[1], label: 'Bok 1', hint: 'Lewy / bok' },
                                                 { idx: 2, key: BACK_LABEL_SLOT_KEYS[2], label: 'Bok 2', hint: 'Prawy / bok' },
                                                 { idx: 3, key: BACK_LABEL_SLOT_KEYS[3], label: 'Góra', hint: 'Wieczko / góra' },
                                                 { idx: 4, key: BACK_LABEL_SLOT_KEYS[4], label: 'Dół', hint: 'Spód / dół' }
                                              ];
                                              const backSidesCountLabel = activeBackCount === 1
                                                 ? '1 ściankę'
                                                 : (activeBackCount >= 2 && activeBackCount <= 4 ? `${activeBackCount} ścianki` : `${activeBackCount} ścianek`);
                                              return (
                                                 <div className="flex flex-col space-y-2 shrink-0">
                                                    <div className="flex flex-col sm:flex-row gap-3 items-stretch">
                                                       {/* Slot Front: Zdjęcie frontu etykiety */}
                                                       <div className="w-full sm:w-48 shrink-0 bg-indigo-50/60 border border-indigo-200 rounded-sm p-3 shadow-sm flex flex-col items-center justify-between">
                                                          <div className="w-full flex items-center justify-between border-b border-indigo-200 pb-2 mb-2">
                                                             <span className="text-[9px] font-black text-indigo-800 uppercase tracking-widest">Front etykiety</span>
                                                             {newProductForm.features?.['Zdjęcie frontu opakowania'] && (
                                                                <button
                                                                   type="button"
                                                                   onClick={() => {
                                                                      const updated = { ...(newProductForm.features || {}), 'Zdjęcie frontu opakowania': '', '_frontImageUrl': '' };
                                                                      setNewProductForm(prev => ({ ...prev, features: updated }));
                                                                   }}
                                                                   className="text-indigo-400 hover:text-rose-500 transition-colors"
                                                                   title="Usuń dedykowane zdjęcie frontu (wróci główna miniatura)"
                                                                >
                                                                   <X className="w-3.5 h-3.5" />
                                                                </button>
                                                             )}
                                                          </div>

                                                          <input
                                                             type="file"
                                                             accept="image/*"
                                                             ref={frontImageFileInputRef}
                                                             onChange={handleFrontImageFileChange}
                                                             className="hidden"
                                                          />

                                                          {getSafeImageSrc(newProductForm.features?.['Zdjęcie frontu opakowania'] || newProductForm.imageUrl) ? (
                                                             <div className="w-full flex flex-col items-center space-y-2">
                                                                <img
                                                                   src={getSafeImageSrc(newProductForm.features?.['Zdjęcie frontu opakowania'] || newProductForm.imageUrl)}
                                                                   alt="Zdjęcie frontu etykiety"
                                                                   onClick={() => setViewingImageUrl(newProductForm.features?.['Zdjęcie frontu opakowania'] || newProductForm.imageUrl)}
                                                                   className="w-full h-24 object-contain bg-white border border-indigo-200 rounded-sm cursor-pointer hover:opacity-90 transition-opacity"
                                                                   title="Kliknij, aby powiększyć przednią etykietę"
                                                                />
                                                                <div className="w-full flex space-x-1.5">
                                                                   <button
                                                                      type="button"
                                                                      onClick={() => frontImageFileInputRef.current?.click()}
                                                                      className="flex-1 py-1.5 px-2 bg-white hover:bg-indigo-100 text-indigo-800 border border-indigo-300 rounded-sm text-[9px] font-black uppercase tracking-wider transition-colors"
                                                                   >
                                                                      Zmień
                                                                   </button>
                                                                   <button
                                                                      type="button"
                                                                      disabled={isExtractingFrontLabel || isExtractingBackLabel || isExtractingBothLabels}
                                                                      onClick={() => handleExtractLabels('front')}
                                                                      className="flex-1 py-1.5 px-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-sm text-[9px] font-black uppercase tracking-wider transition-colors flex items-center justify-center"
                                                                      title="Odczytaj oficjalną nazwę, postać, pojemność i wydajność z frontu"
                                                                   >
                                                                      {isExtractingFrontLabel ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3 mr-1" />}
                                                                      {isExtractingFrontLabel ? 'Skan...' : 'Skanuj'}
                                                                   </button>
                                                                </div>
                                                             </div>
                                                          ) : (
                                                             <button
                                                                type="button"
                                                                onClick={() => frontImageFileInputRef.current?.click()}
                                                                className="w-full h-32 border-2 border-dashed border-indigo-300 hover:border-indigo-500 bg-white/80 hover:bg-indigo-50 rounded-sm flex flex-col items-center justify-center p-2.5 text-center transition-colors"
                                                             >
                                                                {isExtractingFrontLabel ? (
                                                                   <Loader2 className="w-6 h-6 text-indigo-600 animate-spin mb-1.5" />
                                                                ) : (
                                                                   <Image className="w-6 h-6 text-indigo-500 mb-1.5" />
                                                                )}
                                                                <span className="text-[9px] font-black text-indigo-800 uppercase tracking-wider leading-tight">
                                                                   Wgraj front etykiety
                                                                </span>
                                                                <span className="text-[8px] font-bold text-indigo-600 mt-1 leading-tight">
                                                                   Wgraj zdjęcie, a następnie kliknij Skanuj
                                                                </span>
                                                             </button>
                                                          )}
                                                       </div>

                                                       {/* Panel Tył + Boki + Góra + Dół (5 slotów dla kartonów i opakowań wielościennych łącznie z Frontem = 6 stron) */}
                                                       <div className="w-full sm:flex-1 sm:min-w-[30rem] bg-emerald-50/60 border border-emerald-200 rounded-sm p-3 shadow-sm flex flex-col justify-between space-y-2">
                                                          <div className="w-full flex items-center justify-between border-b border-emerald-200 pb-2">
                                                             <div className="flex items-center space-x-2">
                                                                <span className="text-[9px] font-black text-emerald-800 uppercase tracking-widest">Pozostałe strony (Tył, Boki, Góra, Dół)</span>
                                                                <span className="px-1.5 py-0.5 rounded-sm bg-emerald-100 border border-emerald-200 text-[8px] font-black text-emerald-800 tabular-nums">
                                                                   {activeBackCount}/5
                                                                </span>
                                                             </div>
                                                             {activeBackCount > 0 && (
                                                                <button
                                                                   type="button"
                                                                   onClick={() => {
                                                                      const updated = { ...(newProductForm.features || {}) };
                                                                      BACK_LABEL_SLOT_KEYS.forEach((k) => { updated[k] = ''; });
                                                                      BACK_LABEL_LEGACY_ALIAS_KEYS_FE.forEach((k) => { updated[k] = ''; });
                                                                      setNewProductForm(prev => ({ ...prev, features: updated }));
                                                                   }}
                                                                   className="text-emerald-500 hover:text-rose-500 transition-colors text-[8px] font-black uppercase tracking-wider flex items-center"
                                                                   title="Usuń wszystkie zdjęcia pozostałych stron (Tył, Boki, Góra, Dół)"
                                                                >
                                                                   <X className="w-3.5 h-3.5 mr-0.5" /> Wyczyść
                                                                </button>
                                                             )}
                                                          </div>

                                                          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 w-full">
                                                             {backSlotConfigs.map((slot) => {
                                                                const slotImg = backSlots[slot.idx];
                                                                const safeSlotSrc = getSafeImageSrc(slotImg);
                                                                return (
                                                                   <div key={slot.key} className="bg-white/90 border border-emerald-200 rounded-sm p-1.5 flex flex-col justify-between">
                                                                      <input
                                                                         type="file"
                                                                         accept="image/*"
                                                                         multiple
                                                                         ref={(el) => { backImageFileInputRefs.current[slot.idx] = el; }}
                                                                         onChange={(e) => handleBackSlotFileChange(slot.idx, e)}
                                                                         className="hidden"
                                                                      />
                                                                      <div className="flex items-center justify-between mb-1">
                                                                         <span className="text-[8px] font-black text-emerald-800 uppercase tracking-wider">{slot.label}</span>
                                                                         {slotImg && (
                                                                            <button
                                                                               type="button"
                                                                               onClick={() => {
                                                                                  const updated = { ...(newProductForm.features || {}), [slot.key]: '' };
                                                                                  const aliasKey = BACK_LABEL_LEGACY_ALIAS_KEYS_FE[slot.idx];
                                                                                  if (aliasKey) updated[aliasKey] = '';
                                                                                  setNewProductForm(prev => ({ ...prev, features: updated }));
                                                                               }}
                                                                               className="text-emerald-400 hover:text-rose-500 transition-colors"
                                                                               title={`Usuń zdjęcie (${slot.label})`}
                                                                            >
                                                                               <X className="w-3 h-3" />
                                                                            </button>
                                                                         )}
                                                                      </div>

                                                                      {safeSlotSrc ? (
                                                                         <div className="flex flex-col space-y-1">
                                                                            <img
                                                                               src={safeSlotSrc}
                                                                               alt={`Zdjęcie etykiety — ${slot.label}`}
                                                                               onClick={() => setViewingImageUrl(slotImg)}
                                                                               className="w-full h-20 object-contain bg-white border border-emerald-100 rounded-sm cursor-pointer hover:opacity-90 transition-opacity"
                                                                               title={`Kliknij, aby powiększyć (${slot.label})`}
                                                                            />
                                                                            <button
                                                                               type="button"
                                                                               onClick={() => backImageFileInputRefs.current[slot.idx]?.click()}
                                                                               className="w-full py-1 px-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-sm text-[8px] font-black uppercase tracking-wider transition-colors"
                                                                            >
                                                                               Zmień
                                                                            </button>
                                                                         </div>
                                                                      ) : (
                                                                         <button
                                                                            type="button"
                                                                            onClick={() => backImageFileInputRefs.current[slot.idx]?.click()}
                                                                            className="w-full h-24 border-2 border-dashed border-emerald-300 hover:border-emerald-500 bg-white hover:bg-emerald-50 rounded-sm flex flex-col items-center justify-center p-1 text-center transition-colors"
                                                                            title={`Wgraj zdjęcie: ${slot.label} (${slot.hint})`}
                                                                         >
                                                                            <Plus className="w-4 h-4 text-emerald-500 mb-1" />
                                                                            <span className="text-[8px] font-black text-emerald-800 uppercase tracking-wider leading-tight">
                                                                               {slot.label}
                                                                            </span>
                                                                            <span className="text-[7px] font-bold text-emerald-600 mt-0.5 leading-tight">
                                                                               {slot.hint}
                                                                            </span>
                                                                         </button>
                                                                      )}
                                                                   </div>
                                                                );
                                                             })}
                                                          </div>

                                                          <div className="space-y-1 pt-1">
                                                             <button
                                                                type="button"
                                                                disabled={activeBackCount === 0 || isExtractingBackLabel || isExtractingFrontLabel || isExtractingBothLabels}
                                                                onClick={() => handleExtractLabels('back')}
                                                                className="w-full py-1.5 px-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-sm text-[9px] font-black uppercase tracking-wider transition-colors flex items-center justify-center"
                                                                title="Odczytaj łącznie Skład/INCI, Ostrzeżenia CLP, Sposób użycia i parametry ze wszystkich wgranych zdjęć (Tył, Boki, Góra, Dół)"
                                                             >
                                                                {isExtractingBackLabel ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Sparkles className="w-3 h-3 mr-1" />}
                                                                {isExtractingBackLabel
                                                                   ? `Skanuję ${backSidesCountLabel}...`
                                                                   : (activeBackCount <= 1 ? `Skanuj Tył (${activeBackCount}/5)` : `Skanuj pozostałe strony (${activeBackCount}/5)`)}
                                                             </button>
                                                             <div className="text-[8px] font-semibold text-emerald-700 text-center leading-tight">
                                                                Wgraj 1–5 zdjęć (Tył, Boki, Góra, Dół — możesz zaznaczyć kilka plików naraz), a następnie kliknij Skanuj.
                                                             </div>
                                                          </div>
                                                       </div>
                                                    </div>

                                                    <button
                                                       type="button"
                                                       disabled={isExtractingBothLabels || isExtractingFrontLabel || isExtractingBackLabel}
                                                       onClick={() => handleExtractLabels('both')}
                                                       className="w-full py-2 px-3 bg-gradient-to-r from-indigo-600 to-emerald-600 hover:from-indigo-700 hover:to-emerald-700 disabled:opacity-50 text-white rounded-sm text-[10px] font-black uppercase tracking-widest shadow-sm transition-all flex items-center justify-center"
                                                       title="Uruchamia sekwencyjnie skan frontu (MEDIA_RESOLUTION_HIGH) i do 5 pozostałych ścianek opakowania (Tył, Boki, Góra, Dół)"
                                                    >
                                                       {isExtractingBothLabels ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 mr-1.5" />}
                                                       {isExtractingBothLabels ? 'Skanuję wszystkie 6 stron opakowania (OCR High-Res)...' : 'Skanuj wszystkie 6 stron (AI SSOT)'}
                                                    </button>

                                                    {labelOcrDiagnostics && (
                                                       <div className={`w-full rounded-sm p-2 border text-[10px] leading-snug ${labelOcrDiagnostics.ocrQualityWarning ? 'bg-amber-50 border-amber-300 text-amber-900' : 'bg-slate-50 border-slate-200 text-slate-600'}`}>
                                                          <div className="flex items-center justify-between font-bold">
                                                             <span className="flex items-center">
                                                                {labelOcrDiagnostics.ocrQualityWarning ? (
                                                                   <AlertTriangle className="w-3.5 h-3.5 mr-1 text-amber-600 shrink-0" />
                                                                ) : (
                                                                   <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-emerald-600 shrink-0" />
                                                                )}
                                                                {labelOcrDiagnostics.modelUsed ? `OCR: ${labelOcrDiagnostics.modelUsed}${labelOcrDiagnostics.escalatedToPro ? ' (Auto-eskalacja Pro)' : ''}` : 'Diagnostyka OCR'}
                                                                {labelOcrDiagnostics.imagesAnalyzedCount > 1 ? ` (${labelOcrDiagnostics.imagesAnalyzedCount} ścianki)` : ''}
                                                             </span>
                                                             {labelOcrDiagnostics.sourceWidth && labelOcrDiagnostics.sourceHeight && (
                                                                <span className="text-[9px] font-mono opacity-80">{labelOcrDiagnostics.sourceWidth}×{labelOcrDiagnostics.sourceHeight}px</span>
                                                             )}
                                                          </div>
                                                          {labelOcrDiagnostics.cylindricalStitch?.detected && (
                                                             <div className="mt-1 text-[9px] font-semibold text-indigo-700">
                                                                Panorama cylindryczna: złożono {labelOcrDiagnostics.cylindricalStitch.imagesStitched} ujęcia ({labelOcrDiagnostics.cylindricalStitch.panoramaWidth}×{labelOcrDiagnostics.cylindricalStitch.panoramaHeight}px, ZNCC {labelOcrDiagnostics.cylindricalStitch.confidence})
                                                             </div>
                                                          )}
                                                          {labelOcrDiagnostics.ocrQualityWarning && (
                                                             <div className="mt-1 font-medium text-amber-900">{labelOcrDiagnostics.ocrQualityWarning}</div>
                                                          )}
                                                       </div>
                                                    )}
                                                 </div>
                                              );
                                           })()}
                                           
                                           {/* Moduł API EAN */}
                                           <div className="flex-1 p-6 bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-100 rounded-sm flex flex-col justify-center">
                                              <label className="text-[10px] font-black text-indigo-800 uppercase tracking-widest mb-3 flex items-center"><CloudLightning className="w-4 h-4 mr-2"/> Automatyka Globalnej Sieci (EAN)</label>
                                              <div className="flex space-x-4 items-end">
                                                <input 
                                                  type="text" 
                                                  placeholder="Zeskanuj kod kreskowy tu..." 
                                                  className="flex-1 px-4 py-3 bg-white border border-blue-200 rounded-sm text-sm font-bold text-slate-800 focus:border-indigo-500 outline-none font-mono tracking-widest shadow-inner" 
                                                  value={newProductForm.ean} 
                                                  onChange={e => {
                                                    const val = e.target.value;
                                                    setNewProductForm(prev => ({ ...prev, ean: val }));
                                                    setLiveEan(val);
                                                  }} 
                                                />
                                                <button type="button" onClick={handleAutofillEAN} disabled={autofillEanLoading} className="px-6 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-[10px] font-black uppercase tracking-widest rounded-sm shadow-md transition-all flex items-center shrink-0">
                                                  {autofillEanLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin"/> : <Search className="w-4 h-4 mr-2"/> } {autofillEanLoading ? 'Szukam...' : 'Interpoluj EAN'}
                                                </button>
                                              </div>
                                              <label className="mt-2.5 flex items-center text-[10px] font-bold text-indigo-800 cursor-pointer select-none">
                                                <input
                                                  type="checkbox"
                                                  checked={skipBaselinkerMediaOnAutofill}
                                                  onChange={e => setSkipBaselinkerMediaOnAutofill(e.target.checked)}
                                                  className="mr-2 rounded accent-indigo-600 cursor-pointer w-3.5 h-3.5"
                                                />
                                                Bez starych zdjęć i opisu z BaseLinkera (pobierz tylko dane podstawowe)
                                              </label>
                                           </div>
                                        </div>
                        
                                        <div className="grid grid-cols-3 gap-5">
                                          <div className="col-span-3">
                                            <label className={labelClass}>Oficjalna Nazwa Handlowa *</label>
                                            <input required placeholder="Np. Nexus Core Ultra S1..." type="text" className={inputClass} value={newProductForm.name} onChange={e => setNewProductForm({...newProductForm, name: e.target.value})} />
                                          </div>
                                          <div>
                                            <label className={labelClass}>SKU (Identyfikator Wewnętrzny) *</label>
                                            <input required placeholder="NEX-XXX-001..." type="text" className={`${inputClass} font-mono`} value={newProductForm.sku} onChange={e => setNewProductForm({...newProductForm, sku: e.target.value})} />
                                          </div>
                                          <div>
                                            <label className={labelClass}>BaseLinker Product ID</label>
                                            <div className="flex space-x-2">
                                              <input placeholder="Puste = brak linku" type="text" className={`${inputClass} font-mono flex-1`} value={newProductForm.baselinkerId} onChange={e => setNewProductForm({...newProductForm, baselinkerId: e.target.value})} />
                                              <button type="button" onClick={handleFetchBaselinkerId} disabled={fetchBaselinkerIdLoading} className="px-4 py-3 bg-indigo-100 hover:bg-indigo-200 text-indigo-700 disabled:opacity-50 rounded-sm transition-colors flex items-center justify-center shrink-0 border border-indigo-200 shadow-inner" title="Pobierz ID na podstawie EAN i SKU">
                                                {fetchBaselinkerIdLoading ? <Loader2 className="w-4 h-4 animate-spin"/> : <Search className="w-4 h-4"/>}
                                              </button>
                                            </div>
                                          </div>
                                          <div ref={brandDropdownRef} className="relative z-30">
                                            <label className={labelClass}>Marka (Wybierz lub dodaj nową) *</label>
                                            <div className="relative">
                                               <input 
                                                 type="text" 
                                                 required
                                                 className={`${inputClass} pr-10`}
                                                 placeholder="Wpisz nazwę marki..."
                                                 value={brandSearchTerm}
                                                 onChange={(e) => {
                                                    const typedBrand = e.target.value;
                                                    setBrandSearchTerm(typedBrand);
                                                    const exactBrand = brands.find(
                                                        b => String(b.name || '').toLowerCase().trim() === typedBrand.toLowerCase().trim()
                                                    );
                                                    setNewProductForm(prev => ({ ...prev, brandId: exactBrand ? exactBrand.id : '' }));
                                                    setIsBrandDropdownOpen(true);
                                                 }}
                                                 onFocus={() => setIsBrandDropdownOpen(true)}
                                               />
                                               <Search className="absolute right-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                            </div>
                                            {isBrandDropdownOpen && (
                                               <div className="absolute z-50 w-full mt-1 bg-white border border-slate-300 rounded-sm shadow-[0_10px_40px_rgba(0,0,0,0.1)] max-h-48 overflow-y-auto custom-scrollbar">
                                                  {filteredBrands.length > 0 ? (
                                                     filteredBrands.map(b => (
                                                        <div 
                                                           key={b.id} 
                                                           className={`p-3 cursor-pointer hover:bg-indigo-50 transition-colors border-b border-slate-100 last:border-b-0 ${newProductForm.brandId === b.id ? 'bg-indigo-50' : ''}`}
                                                           onMouseDown={(e) => {
                                                              e.preventDefault(); 
                                                              setNewProductForm(prev => ({...prev, brandId: b.id}));
                                                              setBrandSearchTerm(b.name);
                                                              setIsBrandDropdownOpen(false);
                                                           }}
                                                        >
                                                           <div className="text-xs font-bold text-slate-800">{b.name}</div>
                                                        </div>
                                                     ))
                                                  ) : (
                                                     <div className="p-3 text-center">
                                                        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Brak marki w bazie</span>
                                                        <button type="button" onMouseDown={(e) => { e.preventDefault(); handleCreateBrandInline(brandSearchTerm); }} className="w-full py-2 bg-indigo-50 text-indigo-700 hover:bg-indigo-600 hover:text-white rounded-sm text-[10px] font-black uppercase tracking-widest transition-colors flex items-center justify-center">
                                                          <Plus className="w-3 h-3 mr-2" /> Dodaj: "{brandSearchTerm}"
                                                        </button>
                                                     </div>
                                                  )}
                                               </div>
                                            )}
                                          </div>
                                          
                                          <div className="col-span-2 mt-4 p-5 bg-indigo-50/50 border border-indigo-100 rounded-sm">
                                             <label className="text-[10px] font-black text-indigo-700 uppercase tracking-widest mb-3 flex items-center">
                                                <Target className="w-4 h-4 mr-2" /> ID Kategorii Allegro (Data Quality Score)
                                             </label>
                                             <div className="flex space-x-3">
                                                <input type="text" placeholder="Np. 257745" className={`${inputClass} flex-1`} value={newProductForm.allegroCategoryId || ''} onChange={e => setNewProductForm({...newProductForm, allegroCategoryId: e.target.value})} />
                                                {/^\d+$/.test(String(newProductForm.allegroCategoryId || '').trim()) && (
                                                    <button
                                                        type="button"
                                                        disabled={isLoadingCategorySchema}
                                                        onClick={() => {
                                                            forceCategoryRefreshRef.current = true;
                                                            setCategorySchemaRefreshRev(r => r + 1);
                                                        }}
                                                        className="px-4 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-black text-[10px] uppercase tracking-widest rounded-sm transition-all whitespace-nowrap shadow-sm flex items-center"
                                                        title="Pobierz lub odśwież schemat parametrów tej kategorii z Allegro API"
                                                    >
                                                        {isLoadingCategorySchema ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5 mr-1.5" />}
                                                        {categorySchema ? 'Odśwież schemat' : 'Pobierz schemat'}
                                                    </button>
                                                )}
                                                {editingProduct && (
                                                   <button type="button" onClick={async () => {
                                                      try {
                                                         const res = await axios.get(`${API_URL}/api/products/${editingProduct}/sync-category-bl`, { headers: { Authorization: `Bearer ${token}` } });
                                                         setNewProductForm(prev => ({...prev, allegroCategoryId: res.data.allegroCategoryId}));
                                                         alert("Pomyślnie dopasowano kategorię Allegro na podstawie kodu EAN oraz zsynchronizowano słownik.");
                                                      } catch (err) {
                                                         alert("Błąd: " + (err.response?.data?.error || err.message));
                                                      }
                                                   }} className="px-6 py-3 bg-white text-indigo-600 font-black text-[10px] uppercase tracking-widest rounded-sm border border-indigo-200 hover:bg-indigo-600 hover:text-white transition-all whitespace-nowrap shadow-sm">
                                                      Szukaj po EAN
                                                   </button>
                                                )}
                                             </div>
                                             {categorySchema?.name && (
                                                <p className="text-[10px] text-emerald-700 mt-2 font-bold flex items-center">
                                                   <CheckCircle2 className="w-3.5 h-3.5 mr-1.5 shrink-0" />
                                                   Załadowano schemat: {categorySchema.name} ({Array.isArray(categorySchema.parameters) ? categorySchema.parameters.length : 0} parametrów)
                                                </p>
                                             )}
                                             {categorySchemaError && (
                                                <p className="text-[10px] text-rose-700 mt-2 font-bold flex items-center">
                                                   <AlertTriangle className="w-3.5 h-3.5 mr-1.5 shrink-0" />
                                                   {categorySchemaError}
                                                </p>
                                             )}
                                             <p className="text-[9px] text-indigo-500 mt-2 font-bold uppercase tracking-widest">
                                                Przypisanie ID pozwoli na dynamiczną ewaluację brakujących parametrów wymaganych do skutecznej syndykacji na Marketplace Allegro.
                                             </p>
                                          </div>
                                        </div>
                        
                                        {/* Nowa Sekcja: Logistyka i Gabaryty */}
                                        <div className="pt-10 border-t border-slate-300">
                                           <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.3em] mb-8 flex items-center">
                                             <Package className="w-5 h-5 mr-3 text-indigo-500" /> Logistyka i Gabaryty (PIM)
                                           </h4>
                                           <div className="grid grid-cols-5 gap-6">
                                             <div><label className={labelClass}>Waga (kg)</label><input type="number" step="0.01" className={inputClass} value={newProductForm.weight || 0} onChange={e => setNewProductForm({...newProductForm, weight: e.target.value})} /></div>
                                             <div><label className={labelClass}>Długość (cm)</label><input type="number" step="0.1" className={inputClass} value={newProductForm.length || 0} onChange={e => setNewProductForm({...newProductForm, length: e.target.value})} /></div>
                                             <div><label className={labelClass}>Szerokość (cm)</label><input type="number" step="0.1" className={inputClass} value={newProductForm.width || 0} onChange={e => setNewProductForm({...newProductForm, width: e.target.value})} /></div>
                                             <div><label className={labelClass}>Wysokość (cm)</label><input type="number" step="0.1" className={inputClass} value={newProductForm.height || 0} onChange={e => setNewProductForm({...newProductForm, height: e.target.value})} /></div>
                                             <div><label className={labelClass}>Stawka VAT (%)</label><input type="number" className={inputClass} value={newProductForm.taxRate || 23} onChange={e => setNewProductForm({...newProductForm, taxRate: e.target.value})} /></div>
                                           </div>
                                        </div>
                        
                                        {/* Nowa Sekcja: Stany Magazynowe Rozszerzone */}
                                        <div className="pt-10 border-t border-slate-300">
                                           <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.3em] mb-8 flex items-center">
                                             <Database className="w-5 h-5 mr-3 text-indigo-500" /> Architektura Zapasów
                                           </h4>
                                           <div className="flex space-x-6">
                                             <div className="flex-1 bg-slate-50 p-6 rounded-sm border border-slate-300">
                                                <div className="text-[10px] font-black text-slate-600 uppercase tracking-widest mb-2">Zapas Zintegrowany (Suma)</div>
                                                <div className="flex items-center">
                                                   <input type="number" className="w-24 bg-white border border-slate-400 rounded-sm px-3 py-1 font-black text-xl mr-2 outline-none focus:border-indigo-500" value={newProductForm.stock || 0} onChange={e => setNewProductForm({...newProductForm, stock: e.target.value})} />
                                                   <span className="text-sm text-slate-600 font-bold">szt.</span>
                                                </div>
                                             </div>
                                             <div className="flex-1 bg-indigo-50 p-6 rounded-sm border border-indigo-100 opacity-80 cursor-not-allowed">
                                                <div className="text-[10px] font-black text-indigo-400 uppercase tracking-widest mb-2">Własny ERP (NeS)</div>
                                                <div className="text-2xl font-black text-indigo-900">{newProductForm.stockErpUnits || 0} <span className="text-sm text-indigo-400">szt.</span></div>
                                             </div>
                                             <div className="flex-1 bg-emerald-50 p-6 rounded-sm border border-emerald-100 opacity-80 cursor-not-allowed">
                                                <div className="text-[10px] font-black text-emerald-400 uppercase tracking-widest mb-2">Zewnętrzny WMS (Fulfillment)</div>
                                                <div className="text-2xl font-black text-emerald-900">{newProductForm.stockWmsUnits || 0} <span className="text-sm text-emerald-400">szt.</span></div>
                                             </div>
                                           </div>
                                        </div>
                        
                                        {/* Nowa Sekcja: Multimedia i Opis (Read Only) */}
                                        <div className="pt-10 border-t border-slate-300">
                                           <h4 className="text-sm font-black text-slate-800 uppercase tracking-[0.3em] mb-8 flex items-center">
                                             <Image className="w-5 h-5 mr-3 text-indigo-500" /> Multimedia i Dane Techniczne
                                           </h4>
                                           <div className="grid grid-cols-2 gap-5">
                                              <div>
                                                 <label className={labelClass}>Galeria BaseLinker ({newProductForm.images?.length || 0})</label>
                                                 {newProductForm.images && newProductForm.images.length > 0 ? (
                                                    <div className="grid grid-cols-4 gap-2 mt-4">
                                                       {(newProductForm.images || []).map((img, idx) => (
                                                           <div key={idx} className="aspect-square bg-white border border-slate-400 rounded-sm overflow-hidden shadow-sm">
                                                              <img src={getSafeImageSrc(img)} alt="PIM" className="w-full h-full object-cover" />
                                                           </div>
                                                       ))}
                                                    </div>
                                                 ) : (
                                                    <div className="p-6 bg-slate-50 border border-slate-300 rounded-sm text-center text-slate-600 text-xs font-bold mt-4">
                                                       Brak zsynchronizowanych multimediów.
                                                    </div>
                                                 )}
                                                 {newProductForm.videoUrl && (
                                                     <div className="mt-4 p-4 bg-blue-50 border border-blue-100 rounded-sm text-blue-600 text-[10px] font-black uppercase tracking-widest flex items-center">
                                                         <PlayCircle className="w-4 h-4 mr-2" /> Wideo produktowe dostępne
                                                     </div>
                                                 )}
                                              </div>
                                              <div>
                                                 <label className={labelClass}>Opis HTML i Parametry</label>
                                                 <div className="space-y-4 mt-4">
                                                    <div className={`p-4 rounded-sm border flex flex-col justify-between ${newProductForm.descriptionHtml ? 'bg-emerald-50 border-emerald-100 text-emerald-700' : 'bg-slate-50 border-slate-300 text-slate-600'}`}>
                                                       <div className="flex items-center text-xs font-black uppercase tracking-widest justify-between w-full">
                                                          <div className="flex items-center">
                                                             <FileText className="w-4 h-4 mr-2" />
                                                             {newProductForm.descriptionHtml ? 'Zapisano bogaty opis HTML' : 'Brak Opisu HTML'}
                                                          </div>
                                                          {newProductForm.descriptionHtml && <CheckCircle2 className="w-4 h-4 text-emerald-500" />}
                                                       </div>
                                                       {newProductForm.descriptionHtml && (
                                                           <div className="mt-3 max-h-32 overflow-y-auto custom-scrollbar p-2 bg-white rounded border border-emerald-100 text-[10px] text-slate-600 font-mono">
                                                               {newProductForm.descriptionHtml}
                                                           </div>
                                                       )}
                                                    </div>
                        
                                                    {newProductForm.aeoContent && (
                                                       <div className="p-4 rounded-sm border bg-amber-50 border-amber-200 text-amber-800">
                                                           <div className="flex items-center justify-between text-xs font-black uppercase tracking-widest mb-2">
                                                               <div className="flex items-center">
                                                                   <Zap className="w-4 h-4 mr-2 text-amber-500" />
                                                                   Treść AEO (Answer Engine Optimization)
                                                               </div>
                                                               <span className="bg-amber-200 text-amber-900 px-2 py-0.5 rounded text-[9px]">SGE / Perplexity Ready</span>
                                                           </div>
                                                           <div className="max-h-48 overflow-y-auto custom-scrollbar p-3 bg-white rounded border border-amber-200 text-[11px] text-slate-700 font-serif leading-relaxed">
                                                               <div dangerouslySetInnerHTML={{ __html: newProductForm.aeoContent }} />
                                                           </div>
                                                       </div>
                                                    )}
                                                    
                                                      <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-sm mb-4">
                                                         <div className="text-[10px] font-black text-emerald-800 uppercase tracking-widest mb-3 flex items-center justify-between">
                                                            <div className="flex items-center space-x-3">
                                                                <Database className="w-4 h-4 mr-1 text-emerald-600"/>
                                                                <span>Karta Techniczna i Skład (Parametry PIM)</span>
                                                            </div>
                                                            {getBackLabelSlotsFromFeatures(newProductForm.features || {}).some(Boolean) && (
                                                                <button
                                                                    type="button"
                                                                    disabled={isExtractingBackLabel || isExtractingFrontLabel || isExtractingBothLabels}
                                                                    onClick={() => handleExtractBackLabel()}
                                                                    className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-sm text-[9px] font-black uppercase tracking-wider transition-colors flex items-center shadow-sm"
                                                                >
                                                                    {isExtractingBackLabel ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <Sparkles className="w-3 h-3 mr-1" />}
                                                                    {isExtractingBackLabel ? 'Odczytuję etykietę...' : 'Odczytaj z tyłu / boków (AI)'}
                                                                </button>
                                                            )}
                                                         </div>
                                                         
                                                         <div className="flex flex-col space-y-2">
                                                            {(() => {
                                                                const basePimParams = ['Skład/INCI', 'Ostrzeżenia', 'Sposób użycia'];
                                                                const currentFeatures = newProductForm.features || {};
                                                                const displayFeatures = {};
                                                                
                                                                basePimParams.forEach(p => {
                                                                    displayFeatures[p] = currentFeatures[p] !== undefined ? currentFeatures[p] : '';
                                                                });
                                                                Object.entries(currentFeatures).forEach(([k, v]) => {
                                                                    if (!(k in displayFeatures)) {
                                                                        displayFeatures[k] = v;
                                                                    }
                                                                });

                                                                const allegroSchemaNormKeys = new Set(
                                                                    (categorySchema?.parameters || []).map(p => normalizeParamKeyToken(p.name))
                                                                );
                                                                const CORE_PIM_KEYS = new Set([
                                                                    'sklad inci', 'sklad', 'inci', 'ostrzezenia', 'sposob uzycia', 'informacje o bezpieczenstwie'
                                                                ]);
                                                                const HIDDEN_IMAGE_KEYS = new Set([
                                                                    'zdjecie tylu opakowania', 'zdjecie tylu opakowania 2', 'zdjecie tylu opakowania 3',
                                                                    'backimageurl', 'backimageurl2', 'backimageurl3',
                                                                    'zdjecie frontu opakowania', 'frontimageurl',
                                                                    'ostrzezenie ocr etykieta', 'labelsprescannedat'
                                                                ]);
                                                                const LABEL_SSOT_SHADOW_KEYS = new Set([
                                                                    'dozownik etykieta', 'sposob uzycia etykieta', 'ostrzezenia etykieta',
                                                                    'postac etykieta', 'kraj pochodzenia etykieta', 'kraj pochodzenia front',
                                                                    'kraj produkcji etykieta', 'opakowanie etykieta', 'opakowanie front',
                                                                    'liczba pran etykieta', 'liczba sztuk etykieta', 'liczba sztuk front',
                                                                    'nazwa produktu kontretykieta', 'nazwa produktu etykieta front',
                                                                    'linia produktowa front', 'wariant etykieta front'
                                                                ]);
                                                                const MULTILINE_PIM_KEYS = new Set([
                                                                    'sklad inci', 'sklad', 'inci', 'ostrzezenia', 'sposob uzycia',
                                                                    'informacje o bezpieczenstwie', 'przeznaczenie etykieta', 'wyrozniki certyfikaty etykieta'
                                                                ]);

                                                                const isShadowOrDuplicatedLinkedKey = (normTok) => {
                                                                    if (LABEL_SSOT_SHADOW_KEYS.has(normTok)) return true;
                                                                    if (normTok === 'wydajnosc' && (allegroSchemaNormKeys.has('liczba pran') || allegroSchemaNormKeys.has('liczba uzyc'))) return true;
                                                                    if (normTok === 'pojemnosc waga' && (allegroSchemaNormKeys.has('pojemnosc') || allegroSchemaNormKeys.has('pojemnosc opakowania') || allegroSchemaNormKeys.has('waga'))) return true;
                                                                    return false;
                                                                };

                                                                const allVisibleEntries = Object.entries(displayFeatures).filter(([k]) => {
                                                                    const normTok = normalizeParamKeyToken(k);
                                                                    if (HIDDEN_IMAGE_KEYS.has(normTok)) return false;
                                                                    if (CORE_PIM_KEYS.has(normTok)) return true;
                                                                    return !allegroSchemaNormKeys.has(normTok);
                                                                });

                                                                const primaryPimEntries = [];
                                                                const labelSsotEntries = [];
                                                                for (const entry of allVisibleEntries) {
                                                                    const normTok = normalizeParamKeyToken(entry[0]);
                                                                    if (isShadowOrDuplicatedLinkedKey(normTok)) {
                                                                        labelSsotEntries.push(entry);
                                                                    } else {
                                                                        primaryPimEntries.push(entry);
                                                                    }
                                                                }

                                                                return (
                                                                    <>
                                                                        {primaryPimEntries.map(([k, v]) => {
                                                                            const displayVal = typeof v === 'object' ? JSON.stringify(v) : (v ?? '');
                                                                            const normTok = normalizeParamKeyToken(k);
                                                                            const isMultiline = MULTILINE_PIM_KEYS.has(normTok);
                                                                            const placeholderMap = {
                                                                                'sklad inci': 'Skład INCI / skład detergentu (odczytywany ze zdjęcia tyłu lub wpisany ręcznie)...',
                                                                                'ostrzezenia': 'Ostrzeżenia CLP / BHP z tylnej etykiety (np. Chronić przed dziećmi. Stosować rękawice ochronne)...',
                                                                                'sposob uzycia': 'Instrukcja użycia i dozowania z tylnej etykiety...'
                                                                            };
                                                                            return (
                                                                                <div key={k} className="flex items-start space-x-2 group">
                                                                                    <input type="text" value={k} readOnly className="w-1/3 bg-white border border-emerald-200 rounded-sm px-3 py-2 text-[10px] font-bold text-emerald-700 uppercase tracking-widest shadow-sm" />
                                                                                    {isMultiline ? (
                                                                                        <textarea
                                                                                            rows={2}
                                                                                            value={displayVal}
                                                                                            placeholder={placeholderMap[normTok] || 'Wpisz wartość...'}
                                                                                            onChange={e => {
                                                                                                const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, k, e.target.value, categorySchema?.parameters || []);
                                                                                                setNewProductForm({ ...newProductForm, features: updated });
                                                                                            }}
                                                                                            className="flex-1 bg-white border border-emerald-200 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-emerald-500 shadow-sm resize-y"
                                                                                        />
                                                                                    ) : (
                                                                                        <input
                                                                                            type="text"
                                                                                            value={displayVal}
                                                                                            placeholder="Wpisz wartość..."
                                                                                            onChange={e => {
                                                                                                const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, k, e.target.value, categorySchema?.parameters || []);
                                                                                                setNewProductForm({ ...newProductForm, features: updated });
                                                                                            }}
                                                                                            className="flex-1 bg-white border border-emerald-200 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-emerald-500 shadow-sm"
                                                                                        />
                                                                                    )}
                                                                                    <button type="button" onClick={() => {
                                                                                        const updated = { ...newProductForm.features };
                                                                                        delete updated[k];
                                                                                        setNewProductForm({ ...newProductForm, features: updated });
                                                                                    }} className="p-2 text-emerald-300 hover:text-rose-500 transition-colors opacity-0 group-hover:opacity-100"><X className="w-4 h-4" /></button>
                                                                                </div>
                                                                            );
                                                                        })}

                                                                        {labelSsotEntries.length > 0 && (
                                                                            <div className="mt-2 pt-2 border-t border-emerald-200/80">
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => setShowLabelSsotDetails(s => !s)}
                                                                                    className="w-full flex items-center justify-between px-2.5 py-1.5 bg-emerald-100/70 hover:bg-emerald-100 border border-emerald-200 rounded-sm text-[9px] font-black text-emerald-800 uppercase tracking-widest transition-colors"
                                                                                >
                                                                                    <span className="flex items-center">
                                                                                        <ChevronRight className={`w-3.5 h-3.5 mr-1.5 transition-transform ${showLabelSsotDetails ? 'rotate-90' : ''}`} />
                                                                                        Odczyt z etykiety (SSOT) ({labelSsotEntries.length})
                                                                                    </span>
                                                                                    <span className="text-[8px] font-bold text-emerald-700 normal-case tracking-normal">
                                                                                        {showLabelSsotDetails ? 'Ukryj pola referencyjne' : 'Pokaż zmapowane pola etykiety'}
                                                                                    </span>
                                                                                </button>
                                                                                {showLabelSsotDetails && (
                                                                                    <div className="mt-2 flex flex-col space-y-1.5 pl-2 border-l-2 border-emerald-300">
                                                                                        {labelSsotEntries.map(([sk, sv]) => {
                                                                                            const sVal = typeof sv === 'object' ? JSON.stringify(sv) : (sv ?? '');
                                                                                            return (
                                                                                                <div key={sk} className="flex items-center space-x-2 group">
                                                                                                    <span className="w-1/3 bg-emerald-100/60 border border-emerald-200 rounded-sm px-2.5 py-1.5 text-[9px] font-bold text-emerald-800 uppercase tracking-wider truncate" title={sk}>{sk}</span>
                                                                                                    <input type="text" readOnly value={sVal} className="flex-1 bg-white/80 border border-emerald-200/80 rounded-sm px-2.5 py-1.5 text-[10px] font-semibold text-slate-700 outline-none" />
                                                                                                    <button type="button" onClick={() => {
                                                                                                        const updated = { ...newProductForm.features };
                                                                                                        delete updated[sk];
                                                                                                        setNewProductForm({ ...newProductForm, features: updated });
                                                                                                    }} className="p-1.5 text-emerald-300 hover:text-rose-500 transition-colors opacity-0 group-hover:opacity-100" title="Usuń wpis referencyjny"><X className="w-3.5 h-3.5" /></button>
                                                                                                </div>
                                                                                            );
                                                                                        })}
                                                                                    </div>
                                                                                )}
                                                                            </div>
                                                                        )}
                                                                    </>
                                                                );
                                                            })()}
                                                            
                                                            <div className="flex items-center space-x-2 mt-2 pt-3 border-t border-emerald-200">
                                                                <input type="text" id="new_pim_feat_key" placeholder="Nazwa (np. Kraj pochodzenia)" className="w-1/3 bg-white border border-emerald-200 rounded-sm px-3 py-2 text-[10px] font-bold uppercase tracking-widest outline-none focus:border-emerald-500 placeholder:normal-case placeholder:tracking-normal" />
                                                                <input type="text" id="new_pim_feat_val" placeholder="Wartość" className="flex-1 bg-white border border-emerald-200 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-emerald-500" onKeyDown={e => {
                                                                    if (e.key === 'Enter') {
                                                                        e.preventDefault();
                                                                        const keyInput = document.getElementById('new_pim_feat_key');
                                                                        const key = keyInput.value.trim();
                                                                        const val = e.target.value.trim();
                                                                        if (key && val) {
                                                                            setNewProductForm(prev => ({...prev, features: {...(prev.features || {}), [key]: val}}));
                                                                            keyInput.value = '';
                                                                            e.target.value = '';
                                                                            keyInput.focus();
                                                                        }
                                                                    }
                                                                }} />
                                                                <button type="button" onClick={() => {
                                                                    const keyInput = document.getElementById('new_pim_feat_key');
                                                                    const valInput = document.getElementById('new_pim_feat_val');
                                                                    const key = keyInput.value.trim();
                                                                    const val = valInput.value.trim();
                                                                    if (key && val) {
                                                                        setNewProductForm(prev => ({...prev, features: {...(prev.features || {}), [key]: val}}));
                                                                        keyInput.value = '';
                                                                        valInput.value = '';
                                                                        keyInput.focus();
                                                                    }
                                                                }} className="p-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-sm transition-colors shadow-md"><Plus className="w-4 h-4" /></button>
                                                            </div>
                                                         </div>
                                                      </div>

                                                      <div className="p-4 bg-slate-50 border border-slate-300 rounded-sm">
                                                         <div className="text-[10px] font-black text-slate-600 uppercase tracking-widest mb-3 flex flex-wrap items-center justify-between gap-2">
                                                            <div className="flex items-center space-x-3">
                                                                <span>Katalog Parametrów Allegro ({Object.keys(newProductForm.features || {}).filter(k => categorySchema?.parameters?.some(p => String(p.name).toLowerCase().trim() === String(k).toLowerCase().trim())).length})</span>
                                                                {isLoadingCategorySchema && (
                                                                    <span className="bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded text-[9px] flex items-center">
                                                                        <Loader2 className="w-3 h-3 mr-1 animate-spin" /> Pobieram schemat z Allegro...
                                                                    </span>
                                                                )}
                                                                {!isLoadingCategorySchema && categorySchema && (
                                                                    <span className="bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded text-[9px] flex items-center">
                                                                        <Zap className="w-3 h-3 mr-1"/> Schema: {categorySchema.name}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="flex items-center space-x-2">
                                                                <button type="button" onClick={async () => {
                                                                    if (!editingProduct) return;
                                                                    try {
                                                                        const btn = document.getElementById('btn_autofill_pxm');
                                                                        const prevText = btn.innerHTML;
                                                                        btn.innerHTML = 'Pobieram (BL + AI)...';
                                                                        btn.disabled = true;
                                                                        
                                                                        const res = await axios.post(`${API_URL}/api/products/${editingProduct}/autofill-params`, {}, { headers: { Authorization: `Bearer ${token}` } });
                                                                        setNewProductForm(prev => {
                                                                            const schemaParams = categorySchema?.parameters || [];
                                                                            let nextFeats = syncFeaturesFromLabelTruth(res.data.features || {}, schemaParams).features;
                                                                            if (schemaParams.length > 0) {
                                                                                nextFeats = normalizeFeaturesForAllegroSchema(nextFeats, schemaParams, {
                                                                                    productName: prev.name,
                                                                                    visionFeatures: nextFeats
                                                                                }).features;
                                                                            }
                                                                            return { ...prev, features: nextFeats };
                                                                        });
                                                                        setFeaturesHydrationRev(r => r + 1);
                                                                        
                                                                        btn.innerHTML = prevText;
                                                                        btn.disabled = false;
                                                                        alert("Zakończono PXM Auto-Fill. Zaimportowano dane z BaseLinkera, a luki uzupełnił Agent AI.");
                                                                    } catch (err) {
                                                                        alert("Błąd: " + (err.response?.data?.error || err.message));
                                                                        const btn = document.getElementById('btn_autofill_pxm');
                                                                        if (btn) { btn.innerHTML = 'Pobierz dane (Auto-Fill)'; btn.disabled = false; }
                                                                    }
                                                                }} id="btn_autofill_pxm" className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-sm text-[9px] font-bold uppercase transition-colors shadow-sm flex items-center">
                                                                    <Zap className="w-3 h-3 mr-1" /> Pobierz dane (Auto-Fill)
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleValidateAllegroParamsExport()}
                                                                    disabled={isValidatingAllegroParams}
                                                                    className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-sm text-[9px] font-bold uppercase transition-colors shadow-sm flex items-center disabled:opacity-50"
                                                                    title="Przygotowuje podgląd Pre-flight i wysyła tytuł oferty, parametry, skład INCI oraz czyste ostrzeżenia bezpośrednio do Allegro API"
                                                                >
                                                                    {isValidatingAllegroParams ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <Send className="w-3 h-3 mr-1" />}
                                                                    Wyślij Parametry
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleValidateAllegroContentExport()}
                                                                    disabled={isValidatingAllegroContent}
                                                                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-sm text-[9px] font-bold uppercase transition-colors shadow-sm flex items-center disabled:opacity-50"
                                                                    title="Przygotowuje podgląd Pre-flight i wysyła gotowy tytuł, opis oraz zdjęcia bezpośrednio do Allegro API"
                                                                >
                                                                    {isValidatingAllegroContent ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <Image className="w-3 h-3 mr-1" />}
                                                                    Wyślij Opis i Zdjęcia
                                                                </button>
                                                            </div>
                                                         </div>

                                                         {/* Pasek powiązania konta i oferty docelowej Allegro (Account + Offer ID) */}
                                                         <div className="mb-3 p-3 bg-white border border-amber-200 rounded-sm flex flex-col space-y-2">
                                                             <div className="flex flex-wrap items-center gap-2">
                                                                 <span className="w-1/3 min-w-[180px] text-[10px] font-black text-amber-800 uppercase tracking-widest">
                                                                     Konto &amp; Aukcja Allegro
                                                                 </span>
                                                                 <select
                                                                     value={allegroAccountId}
                                                                     onChange={e => setAllegroAccountId(e.target.value)}
                                                                     className="bg-slate-50 border border-slate-300 rounded-sm px-2.5 py-1.5 text-[11px] font-bold outline-none focus:border-amber-500 max-w-[220px]"
                                                                     title="Wybierz konto Allegro, na którym znajduje się aukcja"
                                                                 >
                                                                     <option value="ALL">Wszystkie konta (auto / szukaj)</option>
                                                                     {allegroAccounts.map(acc => (
                                                                         <option key={acc.accountId} value={acc.accountId}>
                                                                             {acc.label} (#{acc.accountId}){acc.isDefault ? ' [Dom.]' : ''}
                                                                         </option>
                                                                     ))}
                                                                 </select>
                                                                 <input
                                                                     type="text"
                                                                     value={allegroOfferId}
                                                                     onChange={e => setAllegroOfferId(e.target.value)}
                                                                     placeholder="Offer ID lub Znajdź..."
                                                                     className="flex-1 min-w-[140px] bg-slate-50 border border-slate-300 rounded-sm px-3 py-1.5 text-[11px] font-mono font-bold outline-none focus:border-amber-500"
                                                                 />
                                                                 <button
                                                                     type="button"
                                                                     onClick={handleSearchAllegroOffers}
                                                                     disabled={isSearchingAllegroOffer}
                                                                     className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 rounded-sm text-[10px] font-black uppercase tracking-wider flex items-center disabled:opacity-50 whitespace-nowrap"
                                                                 >
                                                                     {isSearchingAllegroOffer ? <Loader2 className="w-3 h-3 mr-1.5 animate-spin" /> : <Search className="w-3 h-3 mr-1.5" />}
                                                                     Znajdź aukcję na Allegro
                                                                 </button>
                                                             </div>
                                                             {allegroAccounts.length <= 1 && (
                                                                 <div className="text-[10px] text-amber-800/90 font-medium bg-amber-50/70 border border-amber-200/80 rounded-sm px-2.5 py-1.5">
                                                                     Autoryzowane konta Allegro w Vault: <strong>{allegroAccounts.length}</strong>. Aby aktualizować oferty z drugiego konta (np. <strong>Prosto_z_Wloch</strong>), podłącz je raz przez OAuth2 w <strong>Panelu Admina → Integracje API</strong>.
                                                                 </div>
                                                             )}
                                                             {allegroOfferCandidates.length > 0 && (
                                                                 <div className="flex items-center space-x-2 pt-1">
                                                                     <span className="w-1/3 text-[9px] font-bold text-slate-500 uppercase tracking-widest">
                                                                         Znalezione oferty ({allegroOfferCandidates.length}):
                                                                     </span>
                                                                     <select
                                                                         value={allegroOfferId}
                                                                         onChange={e => {
                                                                             const nextOfferId = e.target.value;
                                                                             setAllegroOfferId(nextOfferId);
                                                                             const matched = allegroOfferCandidates.find(c => String(c.id) === String(nextOfferId));
                                                                             if (matched?.accountId) setAllegroAccountId(String(matched.accountId));
                                                                             if (matched?.categoryId) {
                                                                                 setNewProductForm(prev => (String(prev.allegroCategoryId || '').trim() ? prev : { ...prev, allegroCategoryId: String(matched.categoryId) }));
                                                                             }
                                                                         }}
                                                                         className="flex-1 bg-amber-50/40 border border-amber-200 rounded-sm px-2.5 py-1.5 text-[11px] font-bold outline-none focus:border-amber-500"
                                                                     >
                                                                         <option value="">-- Wybierz aukcję z listy --</option>
                                                                         {allegroOfferCandidates.map(cand => (
                                                                             <option key={`${cand.accountId || 'def'}-${cand.id}`} value={cand.id}>
                                                                                 {cand.accountLabel ? `[${cand.accountLabel}] ` : ''}[{cand.status}]{cand.eanMatch ? ' [EAN OK]' : ''} {cand.id} — {cand.name}
                                                                             </option>
                                                                         ))}
                                                                     </select>
                                                                 </div>
                                                             )}
                                                         </div>
                                                         
                                                         {categorySchemaError && (
                                                             <div className="mb-3 p-3 bg-rose-50 border border-rose-300 rounded-sm flex items-center justify-between gap-2 text-[10px] text-rose-900">
                                                                 <div className="flex items-center space-x-2 min-w-0">
                                                                     <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                                                                     <span className="font-semibold">{categorySchemaError}</span>
                                                                 </div>
                                                                 {/^\d+$/.test(String(newProductForm?.allegroCategoryId || '').trim()) && (
                                                                     <button
                                                                         type="button"
                                                                         disabled={isLoadingCategorySchema}
                                                                         onClick={() => {
                                                                             forceCategoryRefreshRef.current = true;
                                                                             setCategorySchemaRefreshRev(r => r + 1);
                                                                         }}
                                                                         className="px-2.5 py-1 bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white rounded-sm text-[9px] font-black uppercase tracking-wider flex items-center shrink-0 shadow-sm"
                                                                     >
                                                                         <RefreshCw className="w-3 h-3 mr-1" /> Ponów pobranie
                                                                     </button>
                                                                 )}
                                                             </div>
                                                         )}

                                                         {(() => {
                                                            const labelAllegroConflicts = detectLabelAllegroConflicts(newProductForm.features || {}, categorySchema?.parameters || []);
                                                            const conflictByParamName = new Map(labelAllegroConflicts.map(c => [c.paramName, c]));
                                                            return (
                                                         <>
                                                         {labelAllegroConflicts.length > 0 && (
                                                             <div className="mb-3 p-3 bg-amber-50 border border-amber-300 rounded-sm flex flex-col space-y-2">
                                                                 <div className="flex items-center justify-between gap-2">
                                                                     <div className="flex items-center space-x-2 text-[10px] font-black text-amber-900 uppercase tracking-wider">
                                                                         <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                                                                         <span>Wykryto rozbieżności z etykietą / walidacją ({labelAllegroConflicts.length})</span>
                                                                     </div>
                                                                     <button
                                                                         type="button"
                                                                         onClick={() => {
                                                                             setNewProductForm(prev => {
                                                                                 const synced = syncFeaturesFromLabelTruth(prev.features || {}, categorySchema?.parameters || []);
                                                                                 return { ...prev, features: synced.features };
                                                                             });
                                                                             setFeaturesHydrationRev(r => r + 1);
                                                                         }}
                                                                         className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-sm text-[9px] font-black uppercase tracking-wider flex items-center shrink-0 shadow-sm"
                                                                     >
                                                                         <RefreshCw className="w-3 h-3 mr-1" /> Zsynchronizuj z etykietą
                                                                     </button>
                                                                 </div>
                                                                 <ul className="text-[10px] text-amber-900 space-y-0.5 pl-6 list-disc">
                                                                     {labelAllegroConflicts.slice(0, 5).map(c => (
                                                                         <li key={c.paramName}>{c.message}</li>
                                                                     ))}
                                                                 </ul>
                                                             </div>
                                                         )}
                                                         <div className="flex flex-col space-y-2">
                                                             {categorySchema?.parameters && categorySchema.parameters.map(param => {
                                                                const isRequired = param.required;
                                                                const isProductParam = Boolean(param.options?.describesProduct);
                                                                const isMultiChoice = Boolean(param.restrictions?.multipleChoices);
                                                                const hasAmbiguous = Boolean(param.options?.ambiguousValueId);
                                                                const featKeys = Object.keys(newProductForm.features || {});
                                                                const matchedKey = featKeys.find(k => normalizeDictToken(k) === normalizeDictToken(param.name));
                                                                let val = matchedKey ? (newProductForm.features || {})[matchedKey] : '';
                                                                const hasDict = Array.isArray(param.dictionary) && param.dictionary.length > 0;
                                                                const matchedSingleDict = (!isMultiChoice && hasDict && val)
                                                                    ? param.dictionary.find(d => normalizeDictToken(d.value) === normalizeDictToken(val))
                                                                    : null;
                                                                if (matchedSingleDict) {
                                                                    val = matchedSingleDict.value;
                                                                }
                                                                const hasVal = val !== '' && val !== null && val !== undefined;
                                                                const multiSplit = isMultiChoice && hasDict
                                                                    ? splitAllegroMultiChoiceValue(val, param.dictionary)
                                                                    : { validSelected: [], unknownTokens: [] };
                                                                const validSelectedMulti = multiSplit.validSelected;
                                                                const unknownMultiTokens = multiSplit.unknownTokens;
                                                                const isCustomAmbiguousVal = Boolean(hasAmbiguous && hasVal && hasDict && !isMultiChoice && !matchedSingleDict);
                                                                const hasUnknownSingleVal = Boolean(!isMultiChoice && hasVal && hasDict && !hasAmbiguous && !matchedSingleDict);
                                                                const isNumericParam = param.type === 'float' || param.type === 'integer';
                                                                const fallbackNumSources = [
                                                                    newProductForm.name,
                                                                    newProductForm.features?.['Pojemność / Waga'],
                                                                    newProductForm.features?.['Pojemność'],
                                                                    newProductForm.features?.['Waga']
                                                                ].filter(Boolean).join(' ');
                                                                const numericValidation = isNumericParam
                                                                    ? validateNumericAllegroParamValue(val, param, { fallbackSources: fallbackNumSources })
                                                                    : { valid: true, warning: null, canAutoConvert: false, suggestedValue: null };
                                                                const paramConflict = conflictByParamName.get(param.name) || null;
                                                                const normParamToken = normalizeParamKeyToken(param.name);
                                                                const isScentField = normParamToken === 'zapach' || normParamToken === 'nuta zapachowa';
                                                                const inlineScentCheck = (isScentField && hasVal && !hasDict)
                                                                    ? sanitizeScentValueFrontend(val)
                                                                    : { valid: true, value: val, translated: false };
                                                                const hasRowAlert = Boolean(unknownMultiTokens.length > 0 || hasUnknownSingleVal || !numericValidation.valid || paramConflict || !inlineScentCheck.valid || inlineScentCheck.translated);

                                                                return (
                                                                 <div key={param.id} className={`flex items-start space-x-2 p-2 rounded-sm border ${hasRowAlert ? 'bg-amber-50/60 border-amber-300' : (hasVal ? 'bg-indigo-50/30 border-indigo-100' : 'bg-white border-slate-200')}`}>
                                                                     <div className="w-1/3 text-[10px] font-bold text-slate-700 uppercase tracking-widest flex flex-col pt-1">
                                                                         <div className="flex items-center flex-wrap gap-1">
                                                                             <span>{param.name}{param.unit ? ` (${param.unit})` : ''}</span>
                                                                         </div>
                                                                         <div className="flex items-center space-x-1.5 mt-0.5">
                                                                             {isRequired && <span className="text-[8px] text-rose-500 uppercase">Wymagane</span>}
                                                                             <span className={`text-[8px] px-1 rounded ${isProductParam ? 'bg-slate-200 text-slate-600' : 'bg-amber-100 text-amber-700'}`}>
                                                                                 {isProductParam ? 'Produkt' : 'Oferta'}
                                                                             </span>
                                                                         </div>
                                                                     </div>
                                                                     {hasDict ? (
                                                                         isMultiChoice ? (
                                                                             <div className="flex-1 flex flex-col space-y-1.5">
                                                                                 <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto p-1.5 bg-white border border-slate-300 rounded-sm">
                                                                                     {param.dictionary.map(d => {
                                                                                         const checked = validSelectedMulti.some(s => normalizeDictToken(s) === normalizeDictToken(d.value));
                                                                                         return (
                                                                                             <label key={d.id} className={`cursor-pointer px-2 py-1 rounded text-[10px] font-bold border transition-colors ${checked ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-slate-50 text-slate-700 border-slate-200 hover:border-indigo-300'}`}>
                                                                                                 <input
                                                                                                     type="checkbox"
                                                                                                     className="hidden"
                                                                                                     checked={checked}
                                                                                                     onChange={() => {
                                                                                                         const normOption = normalizeDictToken(d.value);
                                                                                                         let nextList;
                                                                                                         if (checked) {
                                                                                                             nextList = validSelectedMulti.filter(s => normalizeDictToken(s) !== normOption);
                                                                                                         } else if (normOption === 'brak') {
                                                                                                             nextList = [d.value];
                                                                                                         } else {
                                                                                                             nextList = [
                                                                                                                 ...validSelectedMulti.filter(s => normalizeDictToken(s) !== 'brak'),
                                                                                                                 d.value
                                                                                                             ];
                                                                                                         }
                                                                                                         const updated = { ...(newProductForm.features || {}) };
                                                                                                         if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                                         if (nextList.length > 0) updated[param.name] = nextList.join(', ');
                                                                                                         else delete updated[param.name];
                                                                                                         setNewProductForm({ ...newProductForm, features: updated });
                                                                                                     }}
                                                                                                 />
                                                                                                 {d.value}
                                                                                             </label>
                                                                                         );
                                                                                     })}
                                                                                 </div>
                                                                                 {unknownMultiTokens.length > 0 && (
                                                                                     <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                         <div className="flex items-center space-x-1.5 min-w-0">
                                                                                             <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                                                                                             <span className="truncate font-semibold" title={unknownMultiTokens.join(', ')}>
                                                                                                 Wartość spoza słownika: „{unknownMultiTokens.join(', ')}”
                                                                                             </span>
                                                                                         </div>
                                                                                         <button
                                                                                             type="button"
                                                                                             onClick={() => {
                                                                                                 const updated = { ...(newProductForm.features || {}) };
                                                                                                 if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                                 if (validSelectedMulti.length > 0) updated[param.name] = validSelectedMulti.join(', ');
                                                                                                 else delete updated[param.name];
                                                                                                 setNewProductForm({ ...newProductForm, features: updated });
                                                                                             }}
                                                                                             className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                         >
                                                                                             Wyczyść spoza słownika
                                                                                         </button>
                                                                                     </div>
                                                                                 )}
                                                                             </div>
                                                                         ) : (
                                                                             <div className="flex-1 flex flex-col space-y-1.5">
                                                                                 <div className="flex space-x-2">
                                                                                     <select
                                                                                         className="flex-1 bg-white border border-slate-300 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-indigo-500"
                                                                                         value={isCustomAmbiguousVal ? '__CUSTOM__' : (matchedSingleDict ? matchedSingleDict.value : '')}
                                                                                         onChange={e => {
                                                                                             const nextVal = e.target.value;
                                                                                             const updated = { ...(newProductForm.features || {}) };
                                                                                             if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                             if (nextVal === '__CUSTOM__') {
                                                                                                 updated[param.name] = val || 'Inna';
                                                                                             } else if (!nextVal) {
                                                                                                 delete updated[param.name];
                                                                                             } else {
                                                                                                 updated[param.name] = nextVal;
                                                                                             }
                                                                                             setNewProductForm({ ...newProductForm, features: updated });
                                                                                         }}
                                                                                     >
                                                                                         <option value="">-- Wybierz ze słownika --</option>
                                                                                         {param.dictionary.map(d => <option key={d.id} value={d.value}>{d.value}</option>)}
                                                                                         {hasAmbiguous && <option value="__CUSTOM__">[Wpisz własną wartość (Inna)]</option>}
                                                                                     </select>
                                                                                     {(isCustomAmbiguousVal || val === 'Inna') && hasAmbiguous && (
                                                                                         <input
                                                                                             type="text"
                                                                                             className="w-1/2 bg-white border border-indigo-300 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-indigo-500"
                                                                                             placeholder="Wpisz własną wartość..."
                                                                                             value={val === 'Inna' ? '' : val}
                                                                                             onChange={e => {
                                                                                                 const updated = { ...(newProductForm.features || {}), [param.name]: e.target.value };
                                                                                                 if (!e.target.value) delete updated[param.name];
                                                                                                 setNewProductForm({ ...newProductForm, features: updated });
                                                                                             }}
                                                                                         />
                                                                                     )}
                                                                                 </div>
                                                                                 {hasUnknownSingleVal && (
                                                                                     <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                         <div className="flex items-center space-x-1.5 min-w-0">
                                                                                             <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                                                                                             <span className="truncate font-semibold" title={String(val)}>
                                                                                                 Zapisana wartość spoza słownika: „{String(val)}”
                                                                                             </span>
                                                                                         </div>
                                                                                         <button
                                                                                             type="button"
                                                                                             onClick={() => {
                                                                                                 const updated = { ...(newProductForm.features || {}) };
                                                                                                 if (matchedKey) delete updated[matchedKey];
                                                                                                 delete updated[param.name];
                                                                                                 setNewProductForm({ ...newProductForm, features: updated });
                                                                                             }}
                                                                                             className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                         >
                                                                                             Wyczyść
                                                                                         </button>
                                                                                     </div>
                                                                                 )}
                                                                             </div>
                                                                         )
                                                                     ) : isNumericParam ? (
                                                                         <div className="flex-1 flex flex-col space-y-1">
                                                                             <div className="flex items-stretch">
                                                                                 <input
                                                                                     type="text"
                                                                                     inputMode={param.type === 'integer' ? 'numeric' : 'decimal'}
                                                                                     className={`flex-1 bg-white border ${!numericValidation.valid ? 'border-amber-400 focus:border-amber-600' : 'border-slate-300 focus:border-indigo-500'} ${param.unit ? 'rounded-l-sm border-r-0' : 'rounded-sm'} px-3 py-2 text-[11px] font-bold outline-none`}
                                                                                     placeholder={getNumericPlaceholderForParam(param)}
                                                                                     value={val}
                                                                                     onChange={e => {
                                                                                         const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, e.target.value, categorySchema?.parameters || []);
                                                                                         if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                         setNewProductForm({ ...newProductForm, features: updated });
                                                                                     }}
                                                                                     onBlur={e => {
                                                                                         const rawInput = e.target.value;
                                                                                         if (!rawInput || !rawInput.trim()) return;
                                                                                         const normRes = normalizeNumericValueForAllegroParam(rawInput, param, {
                                                                                             fallbackSources: fallbackNumSources,
                                                                                             enforceBounds: true
                                                                                         });
                                                                                         if (normRes.ok && normRes.value !== null && (normRes.value !== String(rawInput).trim() || (matchedKey && matchedKey !== param.name))) {
                                                                                             const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, normRes.value, categorySchema?.parameters || []);
                                                                                             if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                             setNewProductForm({ ...newProductForm, features: updated });
                                                                                         }
                                                                                     }}
                                                                                 />
                                                                                 {param.unit && (
                                                                                     <span className="px-2.5 py-2 bg-slate-100 border border-slate-300 rounded-r-sm text-[10px] font-black text-slate-600 flex items-center select-none shrink-0">
                                                                                         {param.unit}
                                                                                     </span>
                                                                                 )}
                                                                             </div>
                                                                             {!numericValidation.valid && (
                                                                                 <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                     <div className="flex items-center space-x-1.5 min-w-0">
                                                                                         <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                                                                                         <span className="truncate font-semibold" title={numericValidation.warning}>
                                                                                             {numericValidation.warning}
                                                                                         </span>
                                                                                     </div>
                                                                                     {numericValidation.canAutoConvert && numericValidation.suggestedValue && (
                                                                                         <button
                                                                                             type="button"
                                                                                             onClick={() => {
                                                                                                 const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, numericValidation.suggestedValue, categorySchema?.parameters || []);
                                                                                                 if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                                 setNewProductForm({ ...newProductForm, features: updated });
                                                                                             }}
                                                                                             className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                         >
                                                                                             Przelicz na {numericValidation.suggestedValue}
                                                                                         </button>
                                                                                     )}
                                                                                 </div>
                                                                             )}
                                                                             {paramConflict && (
                                                                                 <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                     <div className="flex items-center space-x-1.5 min-w-0">
                                                                                         <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                                                                                         <span className="truncate font-semibold" title={paramConflict.message}>
                                                                                             Etykieta ({paramConflict.labelSource}): „{paramConflict.labelValue}”
                                                                                         </span>
                                                                                     </div>
                                                                                     <button
                                                                                         type="button"
                                                                                         onClick={() => {
                                                                                             const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, paramConflict.labelValue, categorySchema?.parameters || []);
                                                                                             if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                             setNewProductForm({ ...newProductForm, features: updated });
                                                                                         }}
                                                                                         className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                     >
                                                                                         Ustaw {paramConflict.labelValue}
                                                                                     </button>
                                                                                 </div>
                                                                             )}
                                                                         </div>
                                                                     ) : (
                                                                         <div className="flex-1 flex flex-col space-y-1">
                                                                             <input type="text" className={`w-full bg-white border ${(!inlineScentCheck.valid || inlineScentCheck.translated || paramConflict) ? 'border-amber-400 focus:border-amber-600' : 'border-slate-300 focus:border-indigo-500'} rounded-sm px-3 py-2 text-[11px] font-bold outline-none`} placeholder={`Wpisz wartość (${param.type}${param.unit ? ', ' + param.unit : ''}${param.type === 'range' ? ', format: od-do' : ''})`} value={val} onChange={e => {
                                                                                 const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, e.target.value, categorySchema?.parameters || []);
                                                                                 if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                 setNewProductForm({...newProductForm, features: updated});
                                                                             }} />
                                                                             {(!inlineScentCheck.valid || inlineScentCheck.translated) && (
                                                                                 <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                     <div className="flex items-center space-x-1.5 min-w-0">
                                                                                         <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                                                                                         <span className="truncate font-semibold">
                                                                                             {!inlineScentCheck.valid
                                                                                                 ? `„${val}” nie jest nutą zapachową (funkcja/wariant produktu)`
                                                                                                 : `Sugerowane tłumaczenie PL: „${inlineScentCheck.value}”`}
                                                                                         </span>
                                                                                     </div>
                                                                                     <button
                                                                                         type="button"
                                                                                         onClick={() => {
                                                                                             const nextScent = !inlineScentCheck.valid ? '' : inlineScentCheck.value;
                                                                                             const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, nextScent, categorySchema?.parameters || []);
                                                                                             if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                             setNewProductForm({ ...newProductForm, features: updated });
                                                                                         }}
                                                                                         className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                     >
                                                                                         {!inlineScentCheck.valid ? 'Wyczyść' : `Zmień na ${inlineScentCheck.value}`}
                                                                                     </button>
                                                                                 </div>
                                                                             )}
                                                                             {paramConflict && !isScentField && (
                                                                                 <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-amber-100/80 border border-amber-300 rounded-sm text-[10px] text-amber-900">
                                                                                     <span className="truncate font-semibold">{paramConflict.message}</span>
                                                                                     <button
                                                                                         type="button"
                                                                                         onClick={() => {
                                                                                             const updated = syncLinkedFeatureOnEdit(newProductForm.features || {}, param.name, paramConflict.labelValue, categorySchema?.parameters || []);
                                                                                             if (matchedKey && matchedKey !== param.name) delete updated[matchedKey];
                                                                                             setNewProductForm({ ...newProductForm, features: updated });
                                                                                         }}
                                                                                         className="px-2 py-0.5 bg-amber-700 hover:bg-amber-800 text-white rounded text-[9px] font-black uppercase tracking-wider shrink-0"
                                                                                     >
                                                                                         Ustaw z etykiety
                                                                                     </button>
                                                                                 </div>
                                                                             )}
                                                                         </div>
                                                                     )}
                                                                 </div>
                                                                );
                                                             })}
                                                             
                                                             <div className="flex items-center space-x-2 mt-2 pt-3 border-t border-slate-200">
                                                                 <input type="text" id="new_feat_key" placeholder="Nazwa (np. Stan, Rodzaj)" className="w-1/3 bg-white border border-indigo-200 rounded-sm px-3 py-2 text-[10px] font-bold uppercase tracking-widest outline-none focus:border-indigo-500 placeholder:normal-case placeholder:tracking-normal" />
                                                                 <input type="text" id="new_feat_val" placeholder="Wartość (np. Nowy)" className="flex-1 bg-white border border-indigo-200 rounded-sm px-3 py-2 text-[11px] font-bold outline-none focus:border-indigo-500" onKeyDown={e => {
                                                                     if (e.key === 'Enter') {
                                                                         e.preventDefault();
                                                                         const keyInput = document.getElementById('new_feat_key');
                                                                         const key = keyInput.value.trim();
                                                                         const val = e.target.value.trim();
                                                                         if (key && val) {
                                                                             setNewProductForm(prev => ({...prev, features: {...(prev.features || {}), [key]: val}}));
                                                                             keyInput.value = '';
                                                                             e.target.value = '';
                                                                             keyInput.focus();
                                                                         }
                                                                     }
                                                                 }} />
                                                                 <button type="button" onClick={() => {
                                                                     const keyInput = document.getElementById('new_feat_key');
                                                                     const valInput = document.getElementById('new_feat_val');
                                                                     const key = keyInput.value.trim();
                                                                     const val = valInput.value.trim();
                                                                     if (key && val) {
                                                                         setNewProductForm(prev => ({...prev, features: {...(prev.features || {}), [key]: val}}));
                                                                         keyInput.value = '';
                                                                         valInput.value = '';
                                                                         keyInput.focus();
                                                                     }
                                                                 }} className="p-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-sm transition-colors shadow-md"><Plus className="w-4 h-4" /></button>
                                                             </div>
                                                            <p className="text-[9px] font-bold text-indigo-500 uppercase tracking-widest mt-2 flex items-center">
                                                               <Zap className="w-3 h-3 mr-1" /> {categorySchema ? 'Wypełnij wymagane wartości z oficjalnego słownika Allegro.' : 'Pobierz kategorię Allegro, aby załadować interaktywny formularz parametrów.'}
                                                            </p>
                                                         </div>
                                                         </>
                                                           );
                                                        })()}
                                                      </div>
                                                 </div>
                                              </div>
                                           </div>
                                        </div>
                        
                                        <div className="pt-12 border-t border-slate-300">
                                          <h4 className="text-sm font-black text-indigo-600 uppercase tracking-[0.3em] mb-5 flex items-center">
                                            <DollarSign className="w-6 h-6 mr-4" /> Struktura Analityczna Unit Economics
                                          </h4>
                                          <div className="grid grid-cols-3 gap-4">
                                            <div><label className={labelClass}>Cena Zakupu netto</label><input type="number" step="0.01" className={inputClass} value={newProductForm.basePrice} onChange={e => setNewProductForm({...newProductForm, basePrice: e.target.value})} /></div>
                                            <div><label className={labelClass}>Transport In (cła)</label><input type="number" step="0.01" className={inputClass} value={newProductForm.inboundTransportCost} onChange={e => setNewProductForm({...newProductForm, inboundTransportCost: e.target.value})} /></div>
                                            <div><label className={labelClass}>Koszty pakowania</label><input type="number" step="0.01" className={inputClass} value={newProductForm.packagingCost} onChange={e => setNewProductForm({...newProductForm, packagingCost: e.target.value})} /></div>
                                            <div><label className={labelClass}>BDO / Śmieci</label><input type="number" step="0.01" className={inputClass} value={newProductForm.bdoEprCost} onChange={e => setNewProductForm({...newProductForm, bdoEprCost: e.target.value})} /></div>
                                            <div><label className={labelClass}>Logistyka Out</label><input type="number" step="0.01" className={inputClass} value={newProductForm.outboundTransportCost} onChange={e => setNewProductForm({...newProductForm, outboundTransportCost: e.target.value})} /></div>
                                            <div>
                                              <label className="text-[10px] font-black text-indigo-600 uppercase tracking-[0.3em] mb-3 block ml-2">Cena Sprzedaży Detalicznej *</label>
                                              <input required type="number" step="0.01" className="w-full px-6 py-4 bg-indigo-50 border-2 border-indigo-200 rounded-sm outline-none font-black text-indigo-700 text-lg shadow-inner focus:ring-8 focus:ring-indigo-600/5 transition-all" value={newProductForm.salePrice} onChange={e => setNewProductForm({...newProductForm, salePrice: e.target.value})} />
                                            </div>
                                          </div>
                                        </div>
                        
                                        <div className="flex space-x-4 mt-6 mb-5">
                                           {newProductForm.id && (
                                             <button type="button" onClick={async () => {
                                                 if(!window.confirm('Czy na pewno chcesz bezpowrotnie usunąć ten produkt z bazy PIM?')) return;
                                                 isDeletingRef.current = true;
                                                 skipNextAutosaveRef.current = true;
                                                 try {
                                                    const deletedId = newProductForm.id;
                                                    const deletedEan = newProductForm.ean || liveEan;
                                                    const res = await fetch(`${API_URL}/api/products/${deletedId}`, {
                                                       method: 'DELETE',
                                                       headers: { 'Authorization': `Bearer ${token}` }
                                                    });
                                                    if(!res.ok) throw new Error('Błąd usuwania API');
                                                    clearProductLocalDrafts(localStorage, { productId: deletedId, ean: deletedEan });
                                                    if (setEditingProduct) setEditingProduct(null);
                                                    if (onClose) onClose();
                                                    if (fetchAppGlobalData) fetchAppGlobalData();
                                                 } catch (err) {
                                                    isDeletingRef.current = false;
                                                    alert('Błąd podczas usuwania: ' + err.message);
                                                 }
                                             }} className="w-1/3 py-7 bg-rose-50 hover:bg-rose-600 text-rose-600 hover:text-white border border-rose-200 font-black rounded-sm shadow-sm transition-all uppercase tracking-widest text-[11px] group flex items-center justify-center">
                                                <Trash2 className="w-5 h-5 mr-3" /> Usuń
                                             </button>
                                           )}
                                           <button type="button" onClick={handleCreateProduct} className="flex-1 py-7 bg-slate-900 hover:bg-indigo-600 text-white font-black rounded-sm shadow-[0_25px_60px_rgba(0,0,0,0.2)] hover:shadow-indigo-600/30 transition-all uppercase tracking-[0.3em] text-sm group flex items-center justify-center">
                                              <Cloud className="w-6 h-6 mr-4 group-hover:animate-bounce" /> Zapisz Kartotekę PIM
                                           </button>
                                        </div>
                                      </div>
                    
                    </div>
                </div>
            {showExportConfirm && (() => {
                const wsColor = activeWorkspace?.badgeColor || exportValidationResult?.workspace?.badgeColor || '#4f46e5';
                const wsName = activeWorkspace?.name || exportValidationResult?.workspace?.name || 'Domyślny';
                const selectedBlAcc = baselinkerAccounts.find(a => a.id === baselinkerAccountId);
                const blAccLabel = exportValidationResult?.account?.label || selectedBlAcc?.label || 'Domyślne konto BaseLinker';
                return (
                <div className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden">
                        <div className="p-6 border-b border-slate-100 flex items-center justify-between bg-rose-50 text-rose-600 shrink-0">
                            <div className="flex items-center space-x-4">
                                <ShieldAlert className="w-8 h-8" />
                                <div>
                                    <h3 className="font-black text-lg uppercase tracking-tight">Weryfikacja przed Eksportem do BaseLinker</h3>
                                    <p className="text-xs font-bold opacity-80 uppercase tracking-widest">
                                        Agent Walidator zweryfikował dane • Klient: {wsName}
                                    </p>
                                </div>
                            </div>
                            <div className={`px-4 py-2 rounded-md font-bold text-xs uppercase tracking-widest ${exportValidationResult?.validation?.is_valid ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                                {exportValidationResult?.validation?.is_valid ? 'Zatwierdzony do Eksportu' : 'Wykryto Błędy'}
                            </div>
                        </div>

                        <div className="p-6 overflow-y-auto custom-scrollbar flex-1 bg-slate-50">
                            {/* Pasek klienta i konta docelowego BaseLinker */}
                            <div className="mb-4 p-3.5 bg-white rounded-md border-2 flex flex-wrap items-center justify-between gap-3" style={{ borderColor: wsColor }}>
                                <div className="flex items-center gap-2 text-xs font-black text-slate-900">
                                    <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: wsColor }} />
                                    <span>KLIENT: <span className="uppercase">{wsName}</span> → KONTO BASELINKER: <span className="uppercase text-rose-700">{blAccLabel}</span></span>
                                </div>
                                {baselinkerAccounts.length > 0 && (
                                    <div className="flex items-center gap-2">
                                        <select
                                            value={baselinkerAccountId || exportValidationResult?.account?.id || ''}
                                            onChange={e => {
                                                setBaselinkerAccountId(e.target.value);
                                                setBlConfirmStep(0);
                                            }}
                                            className="px-2.5 py-1.5 bg-slate-50 border border-slate-300 rounded text-xs font-bold outline-none focus:border-rose-500"
                                        >
                                            {baselinkerAccounts.map(acc => (
                                                <option key={acc.id} value={acc.id}>
                                                    {acc.label}{acc.isDefault ? ' [Dom.]' : ''}
                                                </option>
                                            ))}
                                        </select>
                                        <button
                                            type="button"
                                            onClick={() => handleValidateExport({ baselinkerAccountId })}
                                            disabled={isValidatingExport || isExporting}
                                            className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded text-[10px] font-black uppercase tracking-wider flex items-center"
                                        >
                                            {isValidatingExport ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <RefreshCw className="w-3 h-3 mr-1" />}
                                            Przelicz dla konta
                                        </button>
                                    </div>
                                )}
                            </div>
                            {exportValidationResult && (
                                <div className="space-y-6">
                                    {exportValidationResult.validation?.errors?.length > 0 && (
                                        <div className="p-4 bg-rose-100 border border-rose-200 rounded-md">
                                            <h4 className="text-xs font-bold text-rose-800 uppercase tracking-widest mb-2">Błędy Walidacji:</h4>
                                            <ul className="list-disc pl-5 text-sm text-rose-700">
                                                {exportValidationResult.validation.errors.map((err, i) => <li key={i}>{err}</li>)}
                                            </ul>
                                        </div>
                                    )}
                                    
                                    {exportValidationResult.validation?.warnings?.length > 0 && (
                                        <div className="p-4 bg-amber-50 border border-amber-200 rounded-md">
                                            <h4 className="text-xs font-bold text-amber-800 uppercase tracking-widest mb-2">Ostrzeżenia:</h4>
                                            <ul className="list-disc pl-5 text-sm text-amber-700">
                                                {exportValidationResult.validation.warnings.map((warn, i) => <li key={i}>{warn}</li>)}
                                            </ul>
                                        </div>
                                    )}
                                    
                                    <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm">
                                        <div className="flex justify-between items-center mb-2">
                                            <label className="text-xs font-bold text-slate-500 uppercase tracking-widest">Tytuł Ofertowy (Allegro)</label>
                                            <span className={`text-xs font-bold ${exportValidationResult.title?.length > 75 ? 'text-rose-500' : 'text-slate-400'}`}>
                                                {exportValidationResult.title?.length || 0} / 75 znaków
                                            </span>
                                        </div>
                                        <input 
                                            type="text" 
                                            value={exportValidationResult.title || ""}
                                            onChange={(e) => { setExportValidationResult(prev => ({ ...prev, title: e.target.value })); setBlConfirmStep(0); }}
                                            className={`w-full p-3 border rounded-sm font-bold outline-none ${exportValidationResult.title?.length > 75 ? 'border-rose-400 focus:border-rose-500 bg-rose-50' : 'border-slate-300 focus:border-indigo-500'}`}
                                        />
                                    </div>
                                    
                                    <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm">
                                        <h4 className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-4">Podgląd Sekcji (Moduły)</h4>
                                        <div className="grid grid-cols-2 gap-4">
                                            {Object.entries(exportValidationResult.sections || {}).map(([key, html]) => (
                                                <div key={key} className="border border-slate-100 p-3 rounded-sm bg-slate-50">
                                                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2 pb-1 border-b border-slate-200">{key}</div>
                                                    <div className="text-[11px] text-slate-700 max-h-32 overflow-y-auto custom-scrollbar" dangerouslySetInnerHTML={{ __html: html }} />
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                    
                                    <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm">
                                        <h4 className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-4">Parametry do wyeksportowania</h4>
                                        <div className="grid grid-cols-3 gap-3">
                                            {Object.entries(exportValidationResult.parameters || {}).map(([key, val]) => (
                                                <div key={key} className="flex justify-between items-center p-2 bg-slate-50 border border-slate-200 rounded-sm">
                                                    <span className="text-[10px] font-bold text-slate-600 truncate mr-2" title={key}>{key}</span>
                                                    <span className="text-[11px] font-black text-indigo-700 truncate" title={val}>{val}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                        
                        {blConfirmStep === 1 && exportValidationResult?.exportToken && !(exportValidationResult?.validation?.errors?.length > 0) && !(exportValidationResult?.title?.length > 75) && (
                            <div className="px-6 py-4 bg-amber-50 border-t-2 border-amber-400 flex flex-wrap items-center justify-between gap-4 shrink-0">
                                <div className="space-y-1 max-w-xl">
                                    <div
                                        className="inline-flex items-center gap-2 px-2.5 py-1 rounded text-[11px] font-black uppercase tracking-wider text-white shadow-sm"
                                        style={{ backgroundColor: wsColor }}
                                    >
                                        KLIENT: {wsName} → KONTO: {blAccLabel}
                                    </div>
                                    <div className="text-xs font-black text-amber-900 uppercase tracking-wider">
                                        Drugie potwierdzenie wysyłki do BaseLinker (Krok 2/2)
                                    </div>
                                </div>
                                <div className="flex items-center space-x-3">
                                    <button
                                        type="button"
                                        onClick={() => setBlConfirmStep(0)}
                                        disabled={isExporting}
                                        className="px-4 py-2 bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 rounded-md font-bold text-xs uppercase tracking-widest disabled:opacity-50"
                                    >
                                        Wróć
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleConfirmExport}
                                        disabled={isExporting}
                                        className="px-5 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-md font-black text-xs uppercase tracking-widest flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        {isExporting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
                                        Tak, potwierdzam po raz drugi — Wyślij do BaseLinker
                                    </button>
                                </div>
                            </div>
                        )}

                        <div className="p-4 bg-white border-t border-slate-200 flex justify-between items-center shrink-0">
                            <p className="text-xs text-slate-500 font-bold max-w-lg">
                                Potwierdzając eksport, zgadzasz się na permanentne <strong className="text-rose-600">nadpisanie twardych danych PIM</strong> oraz wysłanie danych do systemu BaseLinker ({wsName}).
                            </p>
                            <div className="flex space-x-3">
                                <button 
                                    type="button"
                                    onClick={() => { setBlConfirmStep(0); setShowExportConfirm(false); }}
                                    disabled={isExporting}
                                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-xs uppercase tracking-widest transition-colors disabled:opacity-50"
                                >
                                    Anuluj
                                </button>
                                {blConfirmStep === 0 && (
                                    <button 
                                        type="button"
                                        onClick={() => setBlConfirmStep(1)}
                                        disabled={isExporting || isValidatingExport || !exportValidationResult?.exportToken || (exportValidationResult?.validation?.errors?.length > 0) || (exportValidationResult && exportValidationResult.title?.length > 75)}
                                        className="px-6 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-md font-black text-xs uppercase tracking-widest transition-colors flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        <CheckCircle2 className="w-4 h-4 mr-2" />
                                        Potwierdź dane (Krok 1/2)
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
                );
            })()}
            {showAllegroParamsModal && allegroParamsValidationResult && (
                <div className="fixed inset-0 z-[210] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl max-w-5xl w-full max-h-[92vh] flex flex-col overflow-hidden">
                        <div className="p-6 border-b border-slate-200 flex items-center justify-between bg-amber-50 text-amber-900 shrink-0">
                            <div className="flex items-center space-x-4">
                                <Zap className="w-8 h-8 text-amber-600" />
                                <div>
                                    <h3 className="font-black text-lg uppercase tracking-tight">Pre-Flight Eksportu Parametrów Bezpośrednio do Allegro API</h3>
                                    <p className="text-xs font-bold text-amber-800/80">
                                        Oferta #{allegroParamsValidationResult.offer?.id} ({allegroParamsValidationResult.offer?.status}) • Kategoria: {allegroParamsValidationResult.category?.id} — {allegroParamsValidationResult.category?.name}
                                        {(allegroParamsValidationResult.account?.label || allegroParamsValidationResult.tokenClaims?.userName)
                                            ? ` • Konto: ${allegroParamsValidationResult.account?.label || ''} (#${allegroParamsValidationResult.account?.id || allegroParamsValidationResult.tokenClaims?.userName})`
                                            : ''}
                                    </p>
                                </div>
                            </div>
                            <div className={`px-4 py-2 rounded-md font-bold text-xs uppercase tracking-widest ${allegroParamsValidationResult.errors?.length === 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                                {allegroParamsValidationResult.errors?.length === 0 ? 'Gotowy do wysyłki' : 'Wykryto błędy'}
                            </div>
                        </div>

                        <div className="p-6 overflow-y-auto custom-scrollbar flex-1 bg-slate-50 space-y-5">
                            {/* Pasek klienta i konta docelowego Allegro */}
                            <div
                                className="p-3.5 bg-white rounded-md border-2 flex flex-wrap items-center justify-between gap-3"
                                style={{ borderColor: activeWorkspace?.badgeColor || allegroParamsValidationResult.workspace?.badgeColor || '#4f46e5' }}
                            >
                                <div className="flex items-center gap-2 text-xs font-black text-slate-900">
                                    <span
                                        className="w-3 h-3 rounded-full shrink-0"
                                        style={{ backgroundColor: activeWorkspace?.badgeColor || allegroParamsValidationResult.workspace?.badgeColor || '#4f46e5' }}
                                    />
                                    <span>
                                        KLIENT: <span className="uppercase">{activeWorkspace?.name || allegroParamsValidationResult.workspace?.name || 'Domyślny'}</span>
                                        {' → '}
                                        KONTO ALLEGRO: <span className="uppercase text-amber-700">{allegroParamsValidationResult.account?.label || 'Domyślne'} (#{allegroParamsValidationResult.account?.id || allegroParamsValidationResult.tokenClaims?.userName || '?'})</span>
                                    </span>
                                </div>
                                <span className="text-[11px] font-mono font-bold text-slate-600">
                                    Aukcja #{allegroParamsValidationResult.offer?.id}
                                </span>
                            </div>

                            {/* Wybór konta i innej aukcji docelowej z listy lub ręcznie */}
                            <div className="bg-white p-4 rounded-md border border-slate-200 flex flex-wrap items-center justify-between gap-3">
                                <div className="flex-1 min-w-[260px]">
                                    <div className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Aukcja Allegro</div>
                                    <div className="text-sm font-black text-slate-800">{allegroParamsValidationResult.offer?.name}</div>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    {allegroAccounts.length > 0 && (
                                        <select
                                            value={allegroAccountId === 'ALL' ? (allegroParamsValidationResult.account?.id || '') : allegroAccountId}
                                            onChange={e => { setAllegroAccountId(e.target.value); setAllegroPreviewDirty(true); }}
                                            className="px-2.5 py-1.5 bg-slate-50 border border-slate-300 rounded text-xs font-bold outline-none focus:border-amber-500"
                                        >
                                            {allegroAccounts.map(acc => (
                                                <option key={acc.accountId} value={acc.accountId}>
                                                    {acc.label} (#{acc.accountId})
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                    <input
                                        type="text"
                                        value={allegroOfferId}
                                        onChange={e => { setAllegroOfferId(e.target.value); setAllegroPreviewDirty(true); }}
                                        className="px-3 py-1.5 bg-slate-50 border border-slate-300 rounded text-xs font-mono font-bold w-36 outline-none focus:border-amber-500"
                                        placeholder="Offer ID"
                                    />
                                    <button
                                        type="button"
                                        onClick={() => handleValidateAllegroParamsExport({
                                            offerId: allegroOfferId,
                                            accountId: allegroAccountId === 'ALL' ? '' : allegroAccountId,
                                            includeTitle: allegroParamsIncludeTitle,
                                            title: liveTitle,
                                            includeSafetyInfo: allegroIncludeSafety,
                                            customSafetyText: allegroCustomSafetyText,
                                            includeComposition: allegroIncludeComposition,
                                            forceCompositionRetry: Boolean(allegroIncludeComposition && allegroParamsValidationResult.compositionDiagnostics?.categorySupported === false),
                                            forceRefreshCategory: true
                                        })}
                                        disabled={isValidatingAllegroParams}
                                        className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded text-[10px] font-black uppercase tracking-wider flex items-center"
                                    >
                                        {isValidatingAllegroParams ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <RefreshCw className="w-3 h-3 mr-1" />}
                                        Odśwież schemat i podgląd
                                    </button>
                                </div>
                            </div>

                            {allegroParamsValidationResult.errors?.length > 0 && (
                                <div className="p-4 bg-rose-100 border border-rose-200 rounded-md">
                                    <h4 className="text-xs font-black text-rose-800 uppercase tracking-widest mb-2">Błędy blokujące wysyłkę:</h4>
                                    <ul className="list-disc pl-5 text-xs font-bold text-rose-700 space-y-1">
                                        {allegroParamsValidationResult.errors.map((err, i) => <li key={i}>{err}</li>)}
                                    </ul>
                                </div>
                            )}

                            {allegroParamsValidationResult.warnings?.length > 0 && (
                                <div className="p-4 bg-amber-50 border border-amber-200 rounded-md">
                                    <h4 className="text-xs font-black text-amber-800 uppercase tracking-widest mb-2">Ostrzeżenia i ograniczenia (Trusted Content / Wymagane pola):</h4>
                                    <ul className="list-disc pl-5 text-xs font-medium text-amber-800 space-y-1">
                                        {allegroParamsValidationResult.warnings.map((w, i) => <li key={i}>{w}</li>)}
                                    </ul>
                                </div>
                            )}

                            {allegroParamsValidationResult.preservedOfferFields && (
                                <div className={`p-4 rounded-md border ${allegroParamsValidationResult.preservedOfferFields.active ? 'bg-emerald-50 border-emerald-200' : 'bg-slate-100 border-slate-200'}`}>
                                    <div className="flex items-center space-x-2 mb-1.5">
                                        <CheckCircle2 className={`w-4 h-4 ${allegroParamsValidationResult.preservedOfferFields.active ? 'text-emerald-600' : 'text-slate-500'}`} />
                                        <h4 className={`text-xs font-black uppercase tracking-widest ${allegroParamsValidationResult.preservedOfferFields.active ? 'text-emerald-800' : 'text-slate-700'}`}>
                                            Tarcza Ochrony Opisu i Zdjęć Aukcji (Allegro Catalog Guard)
                                        </h4>
                                    </div>
                                    {allegroParamsValidationResult.preservedOfferFields.active ? (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs font-medium text-emerald-900">
                                            <div>
                                                <strong>Opis oferty:</strong>{' '}
                                                {allegroParamsValidationResult.preservedOfferFields.descriptionTrustedLocked
                                                    ? 'chroniony przez Trusted Content Katalogu'
                                                    : allegroParamsValidationResult.preservedOfferFields.descriptionSectionsPreserved > 0
                                                        ? `zachowany obecny opis z aukcji (${allegroParamsValidationResult.preservedOfferFields.descriptionSectionsPreserved} sekcji)`
                                                        : 'brak własnego opisu w pobranej ofercie'}
                                            </div>
                                            <div>
                                                <strong>Galeria zdjęć:</strong>{' '}
                                                {allegroParamsValidationResult.preservedOfferFields.imagesTrustedLocked
                                                    ? 'chroniona przez Trusted Content Katalogu'
                                                    : allegroParamsValidationResult.preservedOfferFields.imagesPreservedCount > 0
                                                        ? `zachowane ${allegroParamsValidationResult.preservedOfferFields.imagesPreservedCount} zdjęć z aukcji (blokada zdjęć katalogu: product.images = [])`
                                                        : 'brak własnych zdjęć w pobranej ofercie'}
                                            </div>
                                        </div>
                                    ) : (
                                        <p className="text-xs text-slate-600 font-medium">
                                            Aktualizacja dotyczy wyłącznie pól ofertowych (bez sekcji <code className="font-mono">productSet</code>) — Katalog Produktów nie zmodyfikuje opisu ani zdjęć aukcji.
                                        </p>
                                    )}
                                </div>
                            )}

                            {renderAllegroTitlePreviewCard({
                                titlePreview: allegroParamsValidationResult.titlePreview,
                                includeChecked: allegroParamsIncludeTitle,
                                onToggleInclude: (checked) => {
                                    setAllegroParamsIncludeTitle(checked);
                                    setAllegroPreviewDirty(true);
                                }
                            })}

                            {/* Tabela zmian parametrów kategorii */}
                            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm">
                                <div className="flex items-center justify-between mb-3">
                                    <h4 className="text-xs font-black text-slate-600 uppercase tracking-widest">
                                        Zmapowane parametry kategorii ({allegroParamsValidationResult.diffRows?.length || 0})
                                    </h4>
                                    <div className="flex items-center space-x-2 text-[10px] font-black uppercase">
                                        <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">Nowe: {allegroParamsValidationResult.changesSummary?.toAddCount || 0}</span>
                                        <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-700">Zmiany: {allegroParamsValidationResult.changesSummary?.toUpdateCount || 0}</span>
                                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600">Zgodne: {allegroParamsValidationResult.changesSummary?.unchangedCount || 0}</span>
                                    </div>
                                </div>
                                {allegroParamsValidationResult.diffRows?.length > 0 ? (
                                    <div className="overflow-x-auto max-h-64 overflow-y-auto border border-slate-200 rounded-sm">
                                        <table className="w-full text-left border-collapse text-xs">
                                            <thead className="bg-slate-100 text-[10px] font-black text-slate-500 uppercase sticky top-0">
                                                <tr>
                                                    <th className="p-2 border-b border-slate-200">Parametr</th>
                                                    <th className="p-2 border-b border-slate-200">Sekcja</th>
                                                    <th className="p-2 border-b border-slate-200">Obecnie na Allegro</th>
                                                    <th className="p-2 border-b border-slate-200">Nowa wartość z PIM</th>
                                                    <th className="p-2 border-b border-slate-200">Status</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {allegroParamsValidationResult.diffRows.map(row => (
                                                    <tr key={row.id} className="border-b border-slate-100 last:border-b-0 hover:bg-slate-50">
                                                        <td className="p-2 font-bold text-slate-800">{row.name} <span className="text-[10px] text-slate-400 font-mono">#{row.id}</span></td>
                                                        <td className="p-2">
                                                            <span className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase ${row.section === 'PRODUCT' ? 'bg-slate-200 text-slate-700' : 'bg-amber-100 text-amber-800'}`}>
                                                                {row.section === 'PRODUCT' ? 'Produkt' : 'Oferta'}
                                                            </span>
                                                        </td>
                                                        <td className="p-2 text-slate-500 max-w-[200px] truncate" title={row.currentValue || '-'}>{row.currentValue || '—'}</td>
                                                        <td className="p-2 font-bold text-indigo-700 max-w-[220px] truncate" title={row.nextValue || '-'}>{row.nextValue || '—'}</td>
                                                        <td className="p-2">
                                                            <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase ${
                                                                row.status === 'ADD' ? 'bg-emerald-100 text-emerald-700' :
                                                                row.status === 'UPDATE' ? 'bg-indigo-100 text-indigo-700' :
                                                                row.status === 'BLOCKED_TRUSTED_CONTENT' ? 'bg-amber-100 text-amber-800' :
                                                                row.status === 'VALIDATION_ERROR' ? 'bg-rose-100 text-rose-700' :
                                                                'bg-slate-100 text-slate-500'
                                                            }`}>
                                                                {row.status === 'ADD' ? 'DODAJ' :
                                                                 row.status === 'UPDATE' ? 'AKTUALIZUJ' :
                                                                 row.status === 'BLOCKED_TRUSTED_CONTENT' ? 'TRUSTED (BLOKADA)' :
                                                                 row.status === 'VALIDATION_ERROR' ? 'BŁĄD' : 'BEZ ZMIAN'}
                                                            </span>
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                ) : (
                                    <p className="text-xs text-slate-500">Brak zmapowanych parametrów kategorii do aktualizacji.</p>
                                )}
                            </div>

                            {/* Karta Składu INCI (`composition`) */}
                            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm space-y-2">
                                <div className="flex items-center justify-between">
                                    <h4 className="text-xs font-black text-slate-700 uppercase tracking-widest flex items-center">
                                        Skład produktu / INCI (`productSet[0].composition`)
                                    </h4>
                                    <label className="flex items-center space-x-2 text-xs font-bold text-slate-700 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={allegroIncludeComposition}
                                            disabled={!(allegroParamsValidationResult.compositionDiagnostics?.parserValid ?? allegroParamsValidationResult.compositionDiagnostics?.supported) || isValidatingAllegroParams}
                                            onChange={e => {
                                                const checked = e.target.checked;
                                                const catUnsupported = allegroParamsValidationResult.compositionDiagnostics?.categorySupported === false;
                                                setAllegroIncludeComposition(checked);
                                                handleValidateAllegroParamsExport({
                                                    offerId: allegroOfferId,
                                                    accountId: allegroAccountId === 'ALL' ? '' : allegroAccountId,
                                                    includeTitle: allegroParamsIncludeTitle,
                                                    title: liveTitle,
                                                    includeSafetyInfo: allegroIncludeSafety,
                                                    customSafetyText: allegroCustomSafetyText,
                                                    includeComposition: checked,
                                                    forceCompositionRetry: Boolean(checked && catUnsupported)
                                                });
                                            }}
                                            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                        />
                                        <span>Dołącz skład INCI do PATCH</span>
                                    </label>
                                </div>
                                {allegroParamsValidationResult.compositionDiagnostics?.rawInci ? (
                                    <>
                                        <div className="text-[11px] font-mono bg-slate-50 p-2.5 rounded border border-slate-200 text-slate-700 max-h-24 overflow-y-auto">
                                            {allegroParamsValidationResult.compositionDiagnostics.rawInci}
                                        </div>
                                        {allegroParamsValidationResult.compositionDiagnostics.supported && allegroParamsValidationResult.compositionDiagnostics.categorySupported === false ? (
                                            <div className="text-[11px] font-bold text-amber-800 bg-amber-50 p-2.5 rounded border border-amber-200">
                                                Wymuszono ponowną próbę wysyłki składu INCI ({allegroParamsValidationResult.compositionDiagnostics.components?.[0]?.ingredients?.length || 0} składników) dla kategorii #{allegroParamsValidationResult.category?.id}. Jeśli Allegro nadal nie przyjmie składu w tej kategorii, system automatycznie pominie INCI i wyśle pozostałe parametry oraz GPSR.
                                            </div>
                                        ) : allegroParamsValidationResult.compositionDiagnostics.supported ? (
                                            <div className="text-[11px] font-bold text-emerald-700 flex items-center">
                                                <CheckCircle2 className="w-4 h-4 mr-1.5" />
                                                Zweryfikowano przez POST /ingredients/parse ({allegroParamsValidationResult.compositionDiagnostics.components?.[0]?.ingredients?.length || 0} składników INCI gotowych do wysyłki).
                                            </div>
                                        ) : allegroParamsValidationResult.compositionDiagnostics.parserValid && allegroParamsValidationResult.compositionDiagnostics.categorySupported === false ? (
                                            <div className="text-[11px] font-bold text-amber-800 bg-amber-50 p-2.5 rounded border border-amber-200">
                                                Kategoria Allegro #{allegroParamsValidationResult.category?.id} ({allegroParamsValidationResult.category?.name}) nie obsługuje jeszcze pola składu produktu (`productSet[0].composition`) w Allegro API — skład INCI ({allegroParamsValidationResult.compositionDiagnostics.components?.[0]?.ingredients?.length || 0} składników) został automatycznie pominięty, aby wysłać pozostałe parametry i GPSR. Możesz zaznaczyć „Dołącz skład INCI do PATCH” powyżej, aby wymusić test.
                                            </div>
                                        ) : (
                                            <div className="text-[11px] font-bold text-amber-700 bg-amber-50 p-2.5 rounded border border-amber-200">
                                                {allegroParamsValidationResult.compositionDiagnostics.unsupportedReason || 'Parser INCI Allegro (`/ingredients/parse`) nie rozpoznał tego formatu dla tej kategorii (np. chemia domowa WE 648/2004 zamiast kosmetycznego INCI) — pole `composition` zostało bezpiecznie pominięte, aby uniknąć błędu 422.'}
                                            </div>
                                        )}
                                    </>
                                ) : (
                                    <p className="text-xs text-slate-500">Brak poprawnego składu INCI w polach PIM produktu.</p>
                                )}
                            </div>

                            {/* Karta Ostrzeżeń GPSR (`safetyInformation`) */}
                            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm space-y-2">
                                <div className="flex items-center justify-between">
                                    <div>
                                        <h4 className="text-xs font-black text-slate-700 uppercase tracking-widest">
                                            Ostrzeżenia GPSR z opisu (`safetyInformation` — czysty tekst bez HTML i emotikonów)
                                        </h4>
                                        <p className="text-[10px] text-slate-500">
                                            Źródło: {allegroParamsValidationResult.safetyExtract?.source || 'brak'} • Obecnie na Allegro: {allegroParamsValidationResult.safetyPreview?.current ? `"${allegroParamsValidationResult.safetyPreview.current.slice(0, 80)}${allegroParamsValidationResult.safetyPreview.current.length > 80 ? '...' : ''}"` : 'brak'}
                                        </p>
                                    </div>
                                    <label className="flex items-center space-x-2 text-xs font-bold text-slate-700 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={allegroIncludeSafety}
                                            onChange={e => {
                                                setAllegroIncludeSafety(e.target.checked);
                                                setAllegroPreviewDirty(true);
                                            }}
                                            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                        />
                                        <span>Wyślij ostrzeżenia</span>
                                    </label>
                                </div>
                                <textarea
                                    rows={5}
                                    value={allegroCustomSafetyText}
                                    onChange={e => {
                                        setAllegroCustomSafetyText(e.target.value);
                                        setAllegroPreviewDirty(true);
                                    }}
                                    placeholder="Brak wyodrębnionych ostrzeżeń z opisu lub PIM..."
                                    className="w-full bg-slate-50 border border-slate-300 rounded-sm p-3 text-xs font-medium text-slate-800 outline-none focus:border-amber-500 resize-y"
                                />
                                <div className="flex justify-between text-[10px] text-slate-400 font-mono">
                                    <span>Automatycznie wyczyszczono HTML, emotikony i linki zewnętrzne.</span>
                                    <span>{allegroCustomSafetyText.length} / 5000 zn.</span>
                                </div>
                            </div>
                        </div>

                        {allegroParamsConfirmStep === 1 && !allegroPreviewDirty && allegroParamsValidationResult.hasChanges && (allegroParamsValidationResult.errors?.length || 0) === 0 && (
                            <div className="px-6 py-4 bg-amber-50 border-t-2 border-amber-400 flex flex-wrap items-center justify-between gap-4 shrink-0">
                                <div className="space-y-1 max-w-2xl">
                                    <div
                                        className="inline-flex items-center gap-2 px-2.5 py-1 rounded text-[11px] font-black uppercase tracking-wider text-white shadow-sm"
                                        style={{ backgroundColor: activeWorkspace?.badgeColor || allegroParamsValidationResult.workspace?.badgeColor || '#4f46e5' }}
                                    >
                                        KLIENT: {activeWorkspace?.name || allegroParamsValidationResult.workspace?.name || 'Domyślny'} → KONTO ALLEGRO: {allegroParamsValidationResult.account?.label || 'Domyślne'} (#{allegroParamsValidationResult.account?.id || '?'})
                                    </div>
                                    <div className="text-xs font-black text-amber-900 uppercase tracking-wider">
                                        Drugie potwierdzenie PATCH parametrów na aukcję #{allegroParamsValidationResult.offer?.id} (Krok 2/2)
                                    </div>
                                </div>
                                <div className="flex items-center space-x-3">
                                    <button
                                        type="button"
                                        onClick={() => setAllegroParamsConfirmStep(0)}
                                        disabled={isExportingAllegroParams}
                                        className="px-4 py-2 bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 rounded-md font-bold text-xs uppercase tracking-widest disabled:opacity-50"
                                    >
                                        Wróć
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleConfirmAllegroParamsExport}
                                        disabled={isExportingAllegroParams}
                                        className="px-5 py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-md font-black text-xs uppercase tracking-widest flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        {isExportingAllegroParams ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
                                        Tak, potwierdzam po raz drugi — Wyślij do Allegro
                                    </button>
                                </div>
                            </div>
                        )}

                        <div className="p-4 bg-white border-t border-slate-200 flex flex-wrap justify-between items-center gap-3 shrink-0">
                            <p className="text-xs text-slate-500 font-bold max-w-lg">
                                Eksport wykonuje bezpieczne <strong className="text-amber-700">PATCH /sale/product-offers/{allegroParamsValidationResult.offer?.id}</strong> ze scaleniem tytułu (`name`), parametrów i danych GPSR (RFC 7396) oraz jawną ochroną obecnego opisu i zdjęć aukcji.
                            </p>
                            <div className="flex items-center space-x-3">
                                <button
                                    type="button"
                                    onClick={() => { setAllegroParamsConfirmStep(0); setShowAllegroParamsModal(false); }}
                                    disabled={isExportingAllegroParams}
                                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-xs uppercase tracking-widest transition-colors disabled:opacity-50"
                                >
                                    Anuluj
                                </button>
                                {allegroPreviewDirty && (
                                    <button
                                        type="button"
                                        onClick={() => handleValidateAllegroParamsExport({
                                            offerId: allegroOfferId,
                                            includeTitle: allegroParamsIncludeTitle,
                                            title: liveTitle,
                                            includeSafetyInfo: allegroIncludeSafety,
                                            customSafetyText: allegroCustomSafetyText,
                                            includeComposition: allegroIncludeComposition,
                                            forceCompositionRetry: Boolean(allegroIncludeComposition && allegroParamsValidationResult.compositionDiagnostics?.categorySupported === false)
                                        })}
                                        disabled={isValidatingAllegroParams}
                                        className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md font-black text-xs uppercase tracking-widest flex items-center shadow-md disabled:opacity-50"
                                    >
                                        {isValidatingAllegroParams ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                                        Przelicz Pre-flight
                                    </button>
                                )}
                                {allegroParamsConfirmStep === 0 && (
                                    <button
                                        type="button"
                                        onClick={() => setAllegroParamsConfirmStep(1)}
                                        disabled={
                                            isExportingAllegroParams ||
                                            isValidatingAllegroParams ||
                                            allegroPreviewDirty ||
                                            !allegroParamsValidationResult.hasChanges ||
                                            (allegroParamsValidationResult.errors?.length || 0) > 0
                                        }
                                        className="px-6 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-md font-black text-xs uppercase tracking-widest transition-colors flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        <CheckCircle2 className="w-4 h-4 mr-2" />
                                        {allegroParamsValidationResult.hasChanges ? 'Potwierdź dane (Krok 1/2)' : 'Brak zmian do wysłania'}
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {showAllegroContentModal && allegroContentValidationResult && (
                <div className="fixed inset-0 z-[215] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
                    <div className="bg-white rounded-xl shadow-2xl max-w-5xl w-full max-h-[92vh] flex flex-col overflow-hidden">
                        <div className="p-6 border-b border-slate-200 flex items-center justify-between bg-emerald-50 text-emerald-950 shrink-0">
                            <div className="flex items-center space-x-4">
                                <Image className="w-8 h-8 text-emerald-600" />
                                <div>
                                    <h3 className="font-black text-lg uppercase tracking-tight">Pre-Flight Eksportu Opisu i Zdjęć Bezpośrednio do Allegro API</h3>
                                    <p className="text-xs font-bold text-emerald-800/80">
                                        Oferta #{allegroContentValidationResult.offer?.id} ({allegroContentValidationResult.offer?.status})
                                        {(allegroContentValidationResult.account?.label || allegroContentValidationResult.tokenClaims?.userName)
                                            ? ` • Konto: ${allegroContentValidationResult.account?.label || ''} (#${allegroContentValidationResult.account?.id || allegroContentValidationResult.tokenClaims?.userName})`
                                            : ''}
                                    </p>
                                </div>
                            </div>
                            <div className={`px-4 py-2 rounded-md font-bold text-xs uppercase tracking-widest ${(allegroContentValidationResult.errors?.length || 0) === 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                                {(allegroContentValidationResult.errors?.length || 0) === 0 ? 'Gotowy do wysyłki' : 'Wykryto błędy'}
                            </div>
                        </div>

                        <div className="p-6 overflow-y-auto custom-scrollbar flex-1 bg-slate-50 space-y-5">
                            {/* Pasek klienta i konta docelowego Allegro */}
                            <div
                                className="p-3.5 bg-white rounded-md border-2 flex flex-wrap items-center justify-between gap-3"
                                style={{ borderColor: activeWorkspace?.badgeColor || allegroContentValidationResult.workspace?.badgeColor || '#4f46e5' }}
                            >
                                <div className="flex items-center gap-2 text-xs font-black text-slate-900">
                                    <span
                                        className="w-3 h-3 rounded-full shrink-0"
                                        style={{ backgroundColor: activeWorkspace?.badgeColor || allegroContentValidationResult.workspace?.badgeColor || '#4f46e5' }}
                                    />
                                    <span>
                                        KLIENT: <span className="uppercase">{activeWorkspace?.name || allegroContentValidationResult.workspace?.name || 'Domyślny'}</span>
                                        {' → '}
                                        KONTO ALLEGRO: <span className="uppercase text-emerald-700">{allegroContentValidationResult.account?.label || 'Domyślne'} (#{allegroContentValidationResult.account?.id || allegroContentValidationResult.tokenClaims?.userName || '?'})</span>
                                    </span>
                                </div>
                                <span className="text-[11px] font-mono font-bold text-slate-600">
                                    Aukcja #{allegroContentValidationResult.offer?.id}
                                </span>
                            </div>

                            {/* Wybór konta i docelowej oferty Allegro */}
                            <div className="bg-white p-4 rounded-md border border-slate-200 flex flex-wrap items-center justify-between gap-3">
                                <div className="flex-1 min-w-[240px]">
                                    <div className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Aukcja Allegro</div>
                                    <div className="text-sm font-black text-slate-800">{allegroContentValidationResult.offer?.name}</div>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    {allegroAccounts.length > 0 && (
                                        <select
                                            value={allegroAccountId === 'ALL' ? (allegroContentValidationResult.account?.id || '') : allegroAccountId}
                                            onChange={e => { setAllegroAccountId(e.target.value); setAllegroContentPreviewDirty(true); }}
                                            className="px-2.5 py-1.5 bg-slate-50 border border-slate-300 rounded text-xs font-bold outline-none focus:border-emerald-500"
                                        >
                                            {allegroAccounts.map(acc => (
                                                <option key={acc.accountId} value={acc.accountId}>
                                                    {acc.label} (#{acc.accountId})
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                    <input
                                        type="text"
                                        value={allegroOfferId}
                                        onChange={e => { setAllegroOfferId(e.target.value); setAllegroContentPreviewDirty(true); }}
                                        className="px-3 py-1.5 bg-slate-50 border border-slate-300 rounded text-xs font-mono font-bold w-36 outline-none focus:border-emerald-500"
                                        placeholder="Offer ID"
                                    />
                                    {allegroOfferCandidates.length > 0 && (
                                        <select
                                            value={allegroOfferId}
                                            onChange={e => {
                                                const nextId = e.target.value;
                                                setAllegroOfferId(nextId);
                                                const matched = allegroOfferCandidates.find(c => String(c.id) === String(nextId));
                                                if (matched?.accountId) setAllegroAccountId(String(matched.accountId));
                                                setAllegroContentPreviewDirty(true);
                                            }}
                                            className="px-2.5 py-1.5 bg-amber-50/50 border border-amber-200 rounded text-xs font-bold max-w-[240px] outline-none"
                                        >
                                            {allegroOfferCandidates.map(cand => (
                                                <option key={`${cand.accountId || 'def'}-${cand.id}`} value={cand.id}>
                                                    {cand.accountLabel ? `[${cand.accountLabel}] ` : ''}{cand.id} — {cand.name}
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => handleValidateAllegroContentExport({
                                            offerId: allegroOfferId,
                                            accountId: allegroAccountId === 'ALL' ? '' : allegroAccountId,
                                            includeTitle: allegroContentIncludeTitle,
                                            title: liveTitle,
                                            includeImages: allegroExportIncludeImages,
                                            includeDescription: allegroExportIncludeDescription,
                                            aiFlagsOverride: allegroAiFlagsOverride
                                        })}
                                        disabled={isValidatingAllegroContent}
                                        className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded text-[10px] font-black uppercase tracking-wider flex items-center"
                                    >
                                        {isValidatingAllegroContent ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <RefreshCw className="w-3 h-3 mr-1" />}
                                        Odśwież podgląd
                                    </button>
                                </div>
                            </div>

                            {allegroContentValidationResult.errors?.length > 0 && (
                                <div className="p-4 bg-rose-100 border border-rose-200 rounded-md">
                                    <h4 className="text-xs font-black text-rose-800 uppercase tracking-widest mb-2">Błędy blokujące wysyłkę:</h4>
                                    <ul className="list-disc pl-5 text-xs font-bold text-rose-700 space-y-1">
                                        {allegroContentValidationResult.errors.map((err, i) => <li key={i}>{err}</li>)}
                                    </ul>
                                </div>
                            )}

                            {allegroContentValidationResult.warnings?.length > 0 && (
                                <div className="p-4 bg-amber-50 border border-amber-200 rounded-md">
                                    <h4 className="text-xs font-black text-amber-800 uppercase tracking-widest mb-2">Ostrzeżenia i ograniczenia (Trusted Content / Limity):</h4>
                                    <ul className="list-disc pl-5 text-xs font-medium text-amber-800 space-y-1">
                                        {allegroContentValidationResult.warnings.map((w, i) => <li key={i}>{w}</li>)}
                                    </ul>
                                </div>
                            )}

                            {renderAllegroTitlePreviewCard({
                                titlePreview: allegroContentValidationResult.titlePreview,
                                includeChecked: allegroContentIncludeTitle,
                                onToggleInclude: (checked) => {
                                    setAllegroContentIncludeTitle(checked);
                                    setAllegroContentPreviewDirty(true);
                                }
                            })}

                            {/* Zakres wysyłki i podgląd gotowych zdjęć */}
                            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm space-y-4">
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div>
                                        <h4 className="text-xs font-black text-slate-700 uppercase tracking-widest">
                                            Gotowe zdjęcia do wysłania ({allegroContentValidationResult.imagesPreview?.next?.length || 0} / 16)
                                        </h4>
                                        <p className="text-[10px] text-slate-500 mt-0.5">
                                            Obecnie na Allegro: {allegroContentValidationResult.imagesPreview?.current?.length || 0} zdjęć • Wymaga uploadu na CDN Allegro: {allegroContentValidationResult.imagesPreview?.needUploadCount || 0}
                                        </p>
                                    </div>
                                    <label className="flex items-center space-x-2 text-xs font-bold text-slate-700 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={allegroExportIncludeImages}
                                            disabled={Boolean(allegroContentValidationResult.trusted?.imagesBlocked)}
                                            onChange={e => {
                                                setAllegroExportIncludeImages(e.target.checked);
                                                setAllegroContentPreviewDirty(true);
                                            }}
                                            className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                                        />
                                        <span>Wyślij zdjęcia (`images`)</span>
                                    </label>
                                </div>

                                {allegroContentValidationResult.imagesPreview?.next?.length > 0 ? (
                                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3">
                                        {allegroContentValidationResult.imagesPreview.next.map((img, idx) => (
                                            <div key={`${img.slotIndex}-${idx}`} className="border border-slate-200 rounded-sm bg-slate-50 p-2 flex flex-col items-center">
                                                <div className="w-full aspect-square bg-white border border-slate-200 rounded-sm overflow-hidden flex items-center justify-center mb-2">
                                                    <img
                                                        src={getSafeImageSrc(img.source)}
                                                        alt={`Slot ${idx + 1}`}
                                                        className="w-full h-full object-contain"
                                                    />
                                                </div>
                                                <div className="w-full flex items-center justify-between text-[9px] font-bold text-slate-600">
                                                    <span>#{idx + 1} {idx === 0 ? '(Min.)' : ''}</span>
                                                    <span className={`px-1 rounded ${img.isAllegroHosted ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-700'}`}>
                                                        {img.isAllegroHosted ? 'CDN OK' : 'Upload'}
                                                    </span>
                                                </div>
                                                <label className="mt-1.5 w-full flex items-center justify-center gap-1 text-[9px] font-bold text-indigo-700 cursor-pointer">
                                                    <input
                                                        type="checkbox"
                                                        checked={allegroAiFlagsOverride[img.slotIndex] !== undefined ? Boolean(allegroAiFlagsOverride[img.slotIndex]) : Boolean(img.isAiCoCreated)}
                                                        onChange={e => {
                                                            setAllegroAiFlagsOverride(prev => ({ ...prev, [img.slotIndex]: e.target.checked }));
                                                            setAllegroContentPreviewDirty(true);
                                                        }}
                                                        className="rounded border-slate-300"
                                                    />
                                                    <span>Oznacz AI Act</span>
                                                </label>
                                            </div>
                                        ))}
                                    </div>
                                ) : (
                                    <p className="text-xs text-slate-500">Brak zdjęć do wysłania.</p>
                                )}
                            </div>

                            {/* Podgląd gotowego opisu Allegro (StandardizedDescription) */}
                            <div className="bg-white p-5 rounded-md border border-slate-200 shadow-sm space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div>
                                        <h4 className="text-xs font-black text-slate-700 uppercase tracking-widest">
                                            Gotowy opis strukturalny (`description.sections`: {allegroContentValidationResult.descriptionPreview?.sectionsCount || 0} sekcji)
                                        </h4>
                                        <p className="text-[10px] text-slate-500 mt-0.5">
                                            Rozmiar UTF-8: {allegroContentValidationResult.descriptionPreview?.totalBytes || 0} / {allegroContentValidationResult.descriptionPreview?.maxBytes || 40000} bajtów • Obecnie na Allegro: {allegroContentValidationResult.descriptionPreview?.currentSections?.length || 0} sekcji
                                        </p>
                                    </div>
                                    <label className="flex items-center space-x-2 text-xs font-bold text-slate-700 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={allegroExportIncludeDescription}
                                            disabled={Boolean(allegroContentValidationResult.trusted?.descriptionBlocked)}
                                            onChange={e => {
                                                setAllegroExportIncludeDescription(e.target.checked);
                                                setAllegroContentPreviewDirty(true);
                                            }}
                                            className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                                        />
                                        <span>Wyślij opis (`description`)</span>
                                    </label>
                                </div>

                                <div className="space-y-2 max-h-64 overflow-y-auto custom-scrollbar pr-1">
                                    {(allegroContentValidationResult.descriptionPreview?.nextSections || []).map((sec, sIdx) => (
                                        <div key={sIdx} className="p-3 bg-slate-50 border border-slate-200 rounded-sm">
                                            <div className="text-[9px] font-black text-slate-400 uppercase tracking-widest mb-1.5">
                                                Sekcja {sIdx + 1} ({(sec.items || []).map(it => it.type).join(' + ')})
                                            </div>
                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
                                                {(sec.items || []).map((it, iIdx) => (
                                                    it.type === 'IMAGE' ? (
                                                        <div key={iIdx} className="bg-white border border-slate-200 rounded p-1.5 flex items-center justify-center max-h-28 overflow-hidden">
                                                            <img src={getSafeImageSrc(it.url)} alt={`Sec ${sIdx + 1}`} className="max-h-24 object-contain" />
                                                        </div>
                                                    ) : (
                                                        <div key={iIdx} className="bg-white border border-slate-200 rounded p-2.5 text-[11px] text-slate-700 prose prose-sm max-w-none" dangerouslySetInnerHTML={{ __html: it.content }} />
                                                    )
                                                ))}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>

                        {allegroContentConfirmStep === 1 && !allegroContentPreviewDirty && allegroContentValidationResult.hasChanges && (allegroContentValidationResult.errors?.length || 0) === 0 && (
                            <div className="px-6 py-4 bg-amber-50 border-t-2 border-amber-400 flex flex-wrap items-center justify-between gap-4 shrink-0">
                                <div className="space-y-1 max-w-2xl">
                                    <div
                                        className="inline-flex items-center gap-2 px-2.5 py-1 rounded text-[11px] font-black uppercase tracking-wider text-white shadow-sm"
                                        style={{ backgroundColor: activeWorkspace?.badgeColor || allegroContentValidationResult.workspace?.badgeColor || '#4f46e5' }}
                                    >
                                        KLIENT: {activeWorkspace?.name || allegroContentValidationResult.workspace?.name || 'Domyślny'} → KONTO ALLEGRO: {allegroContentValidationResult.account?.label || 'Domyślne'} (#{allegroContentValidationResult.account?.id || '?'})
                                    </div>
                                    <div className="text-xs font-black text-amber-900 uppercase tracking-wider">
                                        Drugie potwierdzenie wysyłki opisu i zdjęć na aukcję #{allegroContentValidationResult.offer?.id} (Krok 2/2)
                                    </div>
                                </div>
                                <div className="flex items-center space-x-3">
                                    <button
                                        type="button"
                                        onClick={() => setAllegroContentConfirmStep(0)}
                                        disabled={isExportingAllegroContent}
                                        className="px-4 py-2 bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 rounded-md font-bold text-xs uppercase tracking-widest disabled:opacity-50"
                                    >
                                        Wróć
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleConfirmAllegroContentExport}
                                        disabled={isExportingAllegroContent}
                                        className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md font-black text-xs uppercase tracking-widest flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        {isExportingAllegroContent ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Send className="w-4 h-4 mr-2" />}
                                        Tak, potwierdzam po raz drugi — Wyślij do Allegro
                                    </button>
                                </div>
                            </div>
                        )}

                        <div className="p-4 bg-white border-t border-slate-200 flex flex-wrap justify-between items-center gap-3 shrink-0">
                            <p className="text-xs text-slate-500 font-bold max-w-lg">
                                Zatwierdzenie wysyła gotowe zdjęcia na <strong className="text-emerald-700">POST /sale/images</strong> i wykonuje <strong className="text-emerald-700">PATCH /sale/product-offers/{allegroContentValidationResult.offer?.id}</strong> (aktualizacja tytułu, opisu i zdjęć — bez ruszania `productSet` ani parametrów).
                            </p>
                            <div className="flex items-center space-x-3">
                                <button
                                    type="button"
                                    onClick={() => { setAllegroContentConfirmStep(0); setShowAllegroContentModal(false); }}
                                    disabled={isExportingAllegroContent}
                                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold text-xs uppercase tracking-widest transition-colors disabled:opacity-50"
                                >
                                    Anuluj
                                </button>
                                {allegroContentPreviewDirty && (
                                    <button
                                        type="button"
                                        onClick={() => handleValidateAllegroContentExport({
                                            offerId: allegroOfferId,
                                            accountId: allegroAccountId === 'ALL' ? '' : allegroAccountId,
                                            includeTitle: allegroContentIncludeTitle,
                                            title: liveTitle,
                                            includeImages: allegroExportIncludeImages,
                                            includeDescription: allegroExportIncludeDescription,
                                            aiFlagsOverride: allegroAiFlagsOverride
                                        })}
                                        disabled={isValidatingAllegroContent}
                                        className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-md font-black text-xs uppercase tracking-widest flex items-center shadow-md disabled:opacity-50"
                                    >
                                        {isValidatingAllegroContent ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                                        Przelicz Pre-flight
                                    </button>
                                )}
                                {allegroContentConfirmStep === 0 && (
                                    <button
                                        type="button"
                                        onClick={() => setAllegroContentConfirmStep(1)}
                                        disabled={
                                            isExportingAllegroContent ||
                                            isValidatingAllegroContent ||
                                            allegroContentPreviewDirty ||
                                            !allegroContentValidationResult.hasChanges ||
                                            (allegroContentValidationResult.errors?.length || 0) > 0
                                        }
                                        className="px-6 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-black text-xs uppercase tracking-widest transition-colors flex items-center shadow-lg disabled:opacity-50"
                                    >
                                        <CheckCircle2 className="w-4 h-4 mr-2" />
                                        {allegroContentValidationResult.hasChanges ? 'Potwierdź dane (Krok 1/2)' : 'Brak zmian do wysłania'}
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {showVonHalskyModal && vonHalskyValidationResult && (
                <VonHalskyExportModal
                    isOpen={showVonHalskyModal}
                    onClose={() => setShowVonHalskyModal(false)}
                    validationResult={vonHalskyValidationResult}
                    isValidating={isValidatingVonHalsky}
                    isExporting={isExportingVonHalsky}
                    onRevalidate={handleValidateVonHalskyExport}
                    onConfirmExport={handleConfirmVonHalskyExport}
                    token={token}
                    API_URL={API_URL}
                    getSafeImageSrc={getSafeImageSrc}
                    activeWorkspace={activeWorkspace}
                    accounts={vonHalskyAccounts}
                />
            )}
            {viewingImageUrl && (
                <ImageModal 
                    url={viewingImageUrl} 
                    onClose={() => setViewingImageUrl(null)} 
                />
            )}
        </div>
    );
}

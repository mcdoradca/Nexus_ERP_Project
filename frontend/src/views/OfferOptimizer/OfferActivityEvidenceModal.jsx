import React, { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import {
  X,
  FileText,
  Download,
  Printer,
  Play,
  Square,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Calendar,
  User,
  Filter
} from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.PROD ? window.location.origin : 'http://localhost:3001');

const DEFAULT_BL_TYPE_OPTIONS = [
  { id: 3, label: 'Utworzenie produktu (3)', defaultChecked: true },
  { id: 5, label: 'Opisy / parametry / pola tekstowe (5)', defaultChecked: true },
  { id: 8, label: 'Galeria zdjęć (8)', defaultChecked: true },
  { id: 7, label: 'Powiązania ofertowe (7)', defaultChecked: true },
  { id: 9, label: 'Warianty produktu (9)', defaultChecked: true },
  { id: 10, label: 'Zestawy / bundle (10)', defaultChecked: true },
  { id: 4, label: 'Usunięcie produktu (4)', defaultChecked: true },
  { id: 2, label: 'Zmiana ceny (2)', defaultChecked: false },
  { id: 1, label: 'Zmiana stanu magazynowego (1)', defaultChecked: false }
];

function formatDateInput(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeCsvCell(raw) {
  let str = raw === undefined || raw === null ? '' : String(raw);
  if (/^[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[;"\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function OfferActivityEvidenceModal({ isOpen, onClose, token, activeWorkspace }) {
  const today = new Date();
  const thirtyDaysAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [dateFrom, setDateFrom] = useState(() => formatDateInput(thirtyDaysAgo));
  const [dateTo, setDateTo] = useState(() => formatDateInput(today));
  const [profileFilter, setProfileFilter] = useState('Mariusz Ciechański, API');
  const [filterEanOrSku, setFilterEanOrSku] = useState('');
  const [includeBaselinker, setIncludeBaselinker] = useState(true);
  const [includeAllegro, setIncludeAllegro] = useState(true);
  const [includeNexusAudit, setIncludeNexusAudit] = useState(true);
  const [productScope, setProductScope] = useState('pim');
  const [maxProducts, setMaxProducts] = useState(300);
  const [baselinkerAccountId, setBaselinkerAccountId] = useState('');
  const [baselinkerInventoryId, setBaselinkerInventoryId] = useState('');
  const [allegroAccountId, setAllegroAccountId] = useState('ALL');
  const [selectedBlTypes, setSelectedBlTypes] = useState(() =>
    DEFAULT_BL_TYPE_OPTIONS.filter(o => o.defaultChecked).map(o => o.id)
  );

  const [meta, setMeta] = useState(null);
  const [metaError, setMetaError] = useState(null);
  const [isLoadingMeta, setIsLoadingMeta] = useState(false);

  const [jobState, setJobState] = useState(null);
  const [isRunning, setIsRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const pollTimerRef = useRef(null);

  const clearPollTimer = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!isOpen) {
      clearPollTimer();
      return;
    }
    const authToken = token || localStorage.getItem('aps_token') || '';
    if (!authToken) return;

    let cancelled = false;
    setIsLoadingMeta(true);
    setMetaError(null);
    axios
      .get(`${API_URL}/api/offer-optimizer/evidence/meta`, {
        headers: { Authorization: `Bearer ${authToken}` }
      })
      .then((res) => {
        if (cancelled) return;
        const data = res.data || {};
        setMeta(data);
        if (Array.isArray(data.baselinkerAccounts) && data.baselinkerAccounts.length > 0) {
          const defBl = data.baselinkerAccounts.find(a => a.isDefault) || data.baselinkerAccounts[0];
          setBaselinkerAccountId(prev => prev || defBl.id);
        }
        if (Array.isArray(data.baselinkerInventories) && data.baselinkerInventories.length > 0) {
          const defInv = data.baselinkerInventories.find(i => i.isDefault) || data.baselinkerInventories[0];
          setBaselinkerInventoryId(prev => prev || defInv.inventoryId);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMetaError(err.response?.data?.error || err.message || 'Nie udało się wczytać konfiguracji źródeł.');
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingMeta(false);
      });

    return () => {
      cancelled = true;
      clearPollTimer();
    };
  }, [isOpen, token, activeWorkspace?.id]);

  if (!isOpen) return null;

  const toggleBlType = (typeId) => {
    setSelectedBlTypes((prev) =>
      prev.includes(typeId) ? prev.filter(id => id !== typeId) : [...prev, typeId]
    );
  };

  const handleStartJob = async () => {
    const authToken = token || localStorage.getItem('aps_token') || '';
    if (!authToken) {
      setErrorMsg('Brak aktywnej sesji użytkownika.');
      return;
    }
    if (!includeBaselinker && !includeAllegro && !includeNexusAudit) {
      setErrorMsg('Zaznacz co najmniej jedno źródło danych.');
      return;
    }

    clearPollTimer();
    setErrorMsg(null);
    setIsRunning(true);
    setJobState(null);

    try {
      const startRes = await axios.post(
        `${API_URL}/api/offer-optimizer/evidence/start`,
        {
          dateFrom,
          dateTo,
          profileFilter,
          filterEanOrSku,
          includeBaselinker,
          includeAllegro,
          includeNexusAudit,
          productScope,
          maxProducts: Number(maxProducts) || 300,
          baselinkerAccountId: baselinkerAccountId || null,
          baselinkerInventoryId: baselinkerInventoryId || null,
          allegroAccountId: allegroAccountId || 'ALL',
          blLogTypes: selectedBlTypes
        },
        { headers: { Authorization: `Bearer ${authToken}` } }
      );

      const jobId = startRes.data?.jobId;
      if (!jobId) {
        throw new Error('Serwer nie zwrócił identyfikatora zadania.');
      }

      const pollOnce = async () => {
        try {
          const stRes = await axios.get(`${API_URL}/api/offer-optimizer/evidence/status/${encodeURIComponent(jobId)}`, {
            headers: { Authorization: `Bearer ${authToken}` }
          });
          const data = stRes.data;
          setJobState(data);
          if (data.status === 'COMPLETED' || data.status === 'CANCELLED' || data.status === 'ERROR') {
            clearPollTimer();
            setIsRunning(false);
            if (data.status === 'ERROR' && data.error) {
              setErrorMsg(data.error);
            }
          }
        } catch (pollErr) {
          clearPollTimer();
          setIsRunning(false);
          setErrorMsg(pollErr.response?.data?.error || pollErr.message || 'Błąd sprawdzania postępu.');
        }
      };

      await pollOnce();
      pollTimerRef.current = setInterval(pollOnce, 2000);
    } catch (err) {
      setIsRunning(false);
      setErrorMsg(err.response?.data?.error || err.message || 'Nie udało się uruchomić pobierania.');
    }
  };

  const handleCancelJob = async () => {
    if (!jobState?.jobId) return;
    const authToken = token || localStorage.getItem('aps_token') || '';
    try {
      await axios.post(
        `${API_URL}/api/offer-optimizer/evidence/cancel/${encodeURIComponent(jobState.jobId)}`,
        {},
        { headers: { Authorization: `Bearer ${authToken}` } }
      );
    } catch (err) {
      setErrorMsg(err.response?.data?.error || err.message || 'Nie udało się przerwać zlecenia.');
    }
  };

  const rows = Array.isArray(jobState?.rows) ? jobState.rows : [];
  const summary = jobState?.summary || null;
  const warnings = Array.isArray(jobState?.warnings) ? jobState.warnings : [];

  const handleDownloadCsv = () => {
    if (rows.length === 0) return;
    const header = [
      'Data i godzina (PL)',
      'Data ISO (UTC)',
      'Źródło',
      'Wykonawca / Profil',
      'Operacja',
      'EAN',
      'SKU',
      'BaseLinker ID',
      'Oferta Allegro ID',
      'Nazwa produktu',
      'Szczegóły'
    ];
    const lines = [header.map(escapeCsvCell).join(';')];
    for (const r of rows) {
      const localDate = r.occurredAtMs
        ? new Date(r.occurredAtMs).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' })
        : '';
      lines.push(
        [
          localDate,
          r.occurredAtIso || '',
          r.sourceLabel || r.source || '',
          r.actor || '',
          r.actionLabel || r.actionCode || '',
          r.ean || '',
          r.sku || '',
          r.productId || '',
          r.offerId || '',
          r.productName || '',
          r.details || ''
        ]
          .map(escapeCsvCell)
          .join(';')
      );
    }
    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `slad_dowodowy_${dateFrom}_${dateTo}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handlePrintReport = () => {
    if (rows.length === 0) return;
    const win = window.open('', '_blank', 'width=1200,height=850');
    if (!win) {
      alert('Przeglądarka zablokowała okno wydruku. Zezwól na wyskakujące okna dla tej strony.');
      return;
    }

    const dailySummaryRows = summary?.byDay
      ? Object.entries(summary.byDay)
          .sort((a, b) => b[0].localeCompare(a[0]))
          .map(([day, cnt]) => `<tr><td>${escapeHtml(day)}</td><td><strong>${escapeHtml(cnt)}</strong></td></tr>`)
          .join('')
      : '';

    const tableRowsHtml = rows
      .map((r) => {
        const localDate = r.occurredAtMs
          ? new Date(r.occurredAtMs).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' })
          : '';
        return `<tr>
          <td>${escapeHtml(localDate)}</td>
          <td>${escapeHtml(r.sourceLabel || r.source)}</td>
          <td>${escapeHtml(r.actor)}</td>
          <td>${escapeHtml(r.actionLabel || r.actionCode)}</td>
          <td>${escapeHtml(r.ean)}</td>
          <td>${escapeHtml(r.sku)}</td>
          <td>${escapeHtml(r.offerId || r.productId || '')}</td>
          <td>${escapeHtml(r.productName)}</td>
          <td>${escapeHtml(r.details)}</td>
        </tr>`;
      })
      .join('');

    win.document.write(`<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8" />
<title>Ślad Dowodowy Operacji na Ofertach (${escapeHtml(dateFrom)} - ${escapeHtml(dateTo)})</title>
<style>
  body { font-family: Arial, sans-serif; color: #0f172a; margin: 24px; font-size: 11px; }
  h1 { font-size: 18px; margin: 0 0 6px 0; }
  .meta { background: #f8fafc; border: 1px solid #cbd5e1; padding: 10px 14px; margin-bottom: 16px; border-radius: 4px; }
  .meta div { margin: 2px 0; }
  h2 { font-size: 13px; margin: 16px 0 6px 0; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border: 1px solid #cbd5e1; padding: 5px 7px; text-align: left; vertical-align: top; }
  th { background: #e2e8f0; font-weight: 700; }
  .day-table { width: auto; min-width: 260px; margin-bottom: 14px; }
  @media print { body { margin: 10mm; } }
</style>
</head>
<body>
  <h1>Raport Śladu Dowodowego — Operacje na Ofertach i Produktach</h1>
  <div class="meta">
    <div><strong>Obszar roboczy (klient):</strong> ${escapeHtml(activeWorkspace?.name || 'Domyślny')}</div>
    <div><strong>Zakres dat:</strong> ${escapeHtml(dateFrom)} – ${escapeHtml(dateTo)}</div>
    <div><strong>Filtr wykonawców / profili:</strong> ${escapeHtml(profileFilter || 'Wszyscy')}</div>
    <div><strong>Data wygenerowania dokumentu:</strong> ${escapeHtml(new Date().toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' }))}</div>
    <div><strong>Łącznie zdarzeń:</strong> ${escapeHtml(rows.length)} | <strong>Dni z aktywnością:</strong> ${escapeHtml(summary?.activeDaysCount || 0)} | <strong>Unikalne oferty/produkty:</strong> ${escapeHtml(summary?.uniqueItemsCount || 0)}</div>
  </div>
  ${dailySummaryRows ? `<h2>Zestawienie dzienne</h2><table class="day-table"><thead><tr><th>Data</th><th>Liczba operacji</th></tr></thead><tbody>${dailySummaryRows}</tbody></table>` : ''}
  <h2>Szczegółowy rejestr zdarzeń (BaseLinker API / Allegro REST API / Nexus ERP)</h2>
  <table>
    <thead>
      <tr>
        <th>Data i godzina (PL)</th>
        <th>Źródło</th>
        <th>Wykonawca / Profil</th>
        <th>Operacja</th>
        <th>EAN</th>
        <th>SKU</th>
        <th>ID oferty / BL</th>
        <th>Nazwa produktu</th>
        <th>Szczegóły</th>
      </tr>
    </thead>
    <tbody>${tableRowsHtml}</tbody>
  </table>
</body>
</html>`);
    win.document.close();
    win.focus();
    win.print();
  };

  const pct = jobState?.progress?.totalProducts > 0
    ? Math.min(100, Math.round((jobState.progress.processedProducts / jobState.progress.totalProducts) * 100))
    : 0;

  return (
    <div className="fixed inset-0 z-[150] flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-lg bg-indigo-600/30 border border-indigo-400/40 flex items-center justify-center">
              <FileText className="w-5 h-5 text-indigo-300" />
            </div>
            <div>
              <h3 className="text-sm font-black uppercase tracking-wider">Ślad Dowodowy Operacji na Ofertach i Produktach</h3>
              <p className="text-[11px] text-slate-400">
                BaseLinker API (<code className="text-indigo-300">getInventoryProductLogs</code>) + Allegro API (wystawienia/wznowienia + zdarzenia 24h) + Dziennik Nexusa
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              clearPollTimer();
              onClose();
            }}
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            title="Zamknij okno"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1 bg-slate-50">
          {metaError && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 flex items-center">
              <AlertTriangle className="w-4 h-4 mr-2 shrink-0 text-amber-600" />
              <span>Ostrzeżenie wczytywania konfiguracji integracji: {metaError}</span>
            </div>
          )}

          {/* Filtry */}
          <div className="bg-white p-4 rounded-lg border border-slate-200 shadow-sm space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center mb-1">
                  <Calendar className="w-3.5 h-3.5 mr-1 text-indigo-500" /> Data od
                </label>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={e => setDateFrom(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center mb-1">
                  <Calendar className="w-3.5 h-3.5 mr-1 text-indigo-500" /> Data do
                </label>
                <input
                  type="date"
                  value={dateTo}
                  onChange={e => setDateTo(e.target.value)}
                  className="w-full px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center mb-1">
                  <User className="w-3.5 h-3.5 mr-1 text-indigo-500" /> Wykonawca / Profil (po przecinku)
                </label>
                <div className="flex space-x-1.5">
                  <input
                    type="text"
                    value={profileFilter}
                    onChange={e => setProfileFilter(e.target.value)}
                    placeholder="np. Mariusz Ciechański, API"
                    className="flex-1 px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={() => setProfileFilter('')}
                    className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded text-[10px] font-bold"
                    title="Wyczyść filtr wykonawcy (pokaż wszystkich)"
                  >
                    Wszyscy
                  </button>
                </div>
              </div>
              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center mb-1">
                  <Filter className="w-3.5 h-3.5 mr-1 text-indigo-500" /> Filtr EAN / SKU / ID (opcjonalnie)
                </label>
                <input
                  type="text"
                  value={filterEanOrSku}
                  onChange={e => setFilterEanOrSku(e.target.value)}
                  placeholder="Cały zestaw lub wpisz konkretny EAN..."
                  className="w-full px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs font-medium text-slate-800 outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            {/* Źródła + BaseLinker zakres */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-100">
              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Źródła danych (bez zamówień)</div>
                <label className="flex items-center text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeBaselinker}
                    onChange={e => setIncludeBaselinker(e.target.checked)}
                    className="mr-2 accent-indigo-600"
                  />
                  BaseLinker API (`getInventoryProductLogs`)
                </label>
                <label className="flex items-center text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeAllegro}
                    onChange={e => setIncludeAllegro(e.target.checked)}
                    className="mr-2 accent-indigo-600"
                  />
                  Allegro API (daty publikacji + zdarzenia 24h)
                </label>
                <label className="flex items-center text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeNexusAudit}
                    onChange={e => setIncludeNexusAudit(e.target.checked)}
                    className="mr-2 accent-indigo-600"
                  />
                  Nexus ERP (historia wysyłek EAN Pipeline)
                </label>
              </div>

              <div className="space-y-2">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Zakres produktów BaseLinker</div>
                <select
                  value={productScope}
                  onChange={e => setProductScope(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-800"
                >
                  <option value="pim">
                    Produkty w Nexus PIM z BaseLinker ID ({meta?.pimProductsWithBaselinkerId ?? '...'} szt.)
                  </option>
                  <option value="inventory">Cały wybrany katalog BaseLinker</option>
                </select>
                <div className="grid grid-cols-2 gap-2">
                  {productScope === 'inventory' && (
                    <select
                      value={baselinkerInventoryId}
                      onChange={e => setBaselinkerInventoryId(e.target.value)}
                      className="px-2 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-800"
                    >
                      {(meta?.baselinkerInventories || []).map(inv => (
                        <option key={inv.inventoryId} value={inv.inventoryId}>
                          {inv.name} (#{inv.inventoryId})
                        </option>
                      ))}
                    </select>
                  )}
                  <div>
                    <input
                      type="number"
                      min="1"
                      max="2000"
                      value={maxProducts}
                      onChange={e => setMaxProducts(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-800"
                      title="Maksymalna liczba produktów do odpytania w BaseLinkerze (limit ~25 prod./min)"
                    />
                  </div>
                </div>
                {Array.isArray(meta?.baselinkerAccounts) && meta.baselinkerAccounts.length > 1 && (
                  <select
                    value={baselinkerAccountId}
                    onChange={e => setBaselinkerAccountId(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-800"
                  >
                    {meta.baselinkerAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>{acc.label}</option>
                    ))}
                  </select>
                )}
                {Array.isArray(meta?.allegroAccounts) && meta.allegroAccounts.length > 0 && (
                  <select
                    value={allegroAccountId}
                    onChange={e => setAllegroAccountId(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-800"
                  >
                    <option value="ALL">Wszystkie podłączone konta Allegro ({meta.allegroAccounts.length})</option>
                    {meta.allegroAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>{acc.label}</option>
                    ))}
                  </select>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Typy zmian w BaseLinker</div>
                <div className="grid grid-cols-1 gap-1 max-h-36 overflow-y-auto pr-1">
                  {DEFAULT_BL_TYPE_OPTIONS.map(opt => (
                    <label key={opt.id} className="flex items-center text-[11px] text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedBlTypes.includes(opt.id)}
                        onChange={() => toggleBlType(opt.id)}
                        className="mr-1.5 accent-indigo-600"
                      />
                      {opt.label}
                    </label>
                  ))}
                </div>
              </div>
            </div>

            {/* Action bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={handleStartJob}
                  disabled={isRunning || isLoadingMeta}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-md text-xs font-bold uppercase tracking-wider flex items-center shadow-sm transition-colors"
                >
                  {isRunning ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Play className="w-4 h-4 mr-2" />}
                  {isRunning ? 'Pobieranie...' : 'Pobierz Ślad Dowodowy'}
                </button>
                {isRunning && (
                  <button
                    type="button"
                    onClick={handleCancelJob}
                    className="px-3 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-md text-xs font-bold uppercase tracking-wider flex items-center shadow-sm transition-colors"
                  >
                    <Square className="w-3.5 h-3.5 mr-1.5" /> Przerwij
                  </button>
                )}
              </div>

              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={handleDownloadCsv}
                  disabled={rows.length === 0}
                  className="px-3 py-2 bg-white hover:bg-slate-100 disabled:opacity-40 text-slate-700 border border-slate-300 rounded-md text-xs font-bold flex items-center transition-colors"
                >
                  <Download className="w-4 h-4 mr-1.5 text-emerald-600" /> Eksportuj CSV (Excel)
                </button>
                <button
                  type="button"
                  onClick={handlePrintReport}
                  disabled={rows.length === 0}
                  className="px-3 py-2 bg-white hover:bg-slate-100 disabled:opacity-40 text-slate-700 border border-slate-300 rounded-md text-xs font-bold flex items-center transition-colors"
                >
                  <Printer className="w-4 h-4 mr-1.5 text-indigo-600" /> Drukuj / Zapisz PDF
                </button>
              </div>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700 flex items-center">
              <AlertTriangle className="w-4 h-4 mr-2 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Pasek postępu */}
          {jobState && (
            <div className="bg-white p-4 rounded-lg border border-slate-200 shadow-sm space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-700 flex items-center">
                  {jobState.status === 'COMPLETED' ? (
                    <CheckCircle2 className="w-4 h-4 mr-2 text-emerald-600" />
                  ) : (
                    <Loader2 className={`w-4 h-4 mr-2 ${isRunning ? 'animate-spin text-indigo-600' : 'text-slate-400'}`} />
                  )}
                  {jobState.progress?.phaseLabel || 'Przetwarzanie...'}
                </span>
                <span className="font-mono text-[11px] font-bold text-slate-500">
                  Zebrano wpisów: {jobState.progress?.eventsFound ?? rows.length}
                  {jobState.progress?.totalProducts > 0 && ` | Produkty BL: ${jobState.progress.processedProducts}/${jobState.progress.totalProducts} (${pct}%)`}
                </span>
              </div>
              {jobState.progress?.totalProducts > 0 && (
                <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div className="h-full bg-indigo-600 transition-all duration-300" style={{ width: `${pct}%` }} />
                </div>
              )}
              {warnings.length > 0 && (
                <div className="mt-2 p-2.5 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-800 space-y-1">
                  {warnings.map((w, idx) => (
                    <div key={`warn-${idx}`}>• {w}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Podsumowanie KPI */}
          {summary && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-white p-3 rounded-lg border border-slate-200 shadow-sm">
                <div className="text-[10px] font-bold uppercase text-slate-400">Łącznie śladów</div>
                <div className="text-xl font-black text-slate-900 tabular-nums">{summary.totalEvents}</div>
              </div>
              <div className="bg-white p-3 rounded-lg border border-slate-200 shadow-sm">
                <div className="text-[10px] font-bold uppercase text-slate-400">Dni z aktywnością</div>
                <div className="text-xl font-black text-indigo-600 tabular-nums">{summary.activeDaysCount}</div>
              </div>
              <div className="bg-white p-3 rounded-lg border border-slate-200 shadow-sm">
                <div className="text-[10px] font-bold uppercase text-slate-400">Ofert / Produktów</div>
                <div className="text-xl font-black text-emerald-600 tabular-nums">{summary.uniqueItemsCount}</div>
              </div>
              <div className="bg-white p-3 rounded-lg border border-slate-200 shadow-sm">
                <div className="text-[10px] font-bold uppercase text-slate-400">Rozbicie wg źródeł</div>
                <div className="text-[11px] text-slate-700 mt-1 space-y-0.5">
                  {Object.entries(summary.bySource || {}).map(([src, cnt]) => (
                    <div key={src} className="flex justify-between">
                      <span className="truncate mr-2">{src}</span>
                      <span className="font-bold tabular-nums">{cnt}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Tabela wyników */}
          {rows.length > 0 && (
            <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden">
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-100 sticky top-0 border-b border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5">Data i godzina (PL)</th>
                      <th className="px-3 py-2.5">Źródło</th>
                      <th className="px-3 py-2.5">Profil / Wykonawca</th>
                      <th className="px-3 py-2.5">Operacja</th>
                      <th className="px-3 py-2.5">EAN / SKU</th>
                      <th className="px-3 py-2.5">Produkt / Oferta</th>
                      <th className="px-3 py-2.5">Szczegóły</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono text-[11px] whitespace-nowrap text-slate-800">
                          {r.occurredAtMs ? new Date(r.occurredAtMs).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' }) : ''}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100 text-[10px] font-bold">
                            {r.sourceLabel || r.source}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-800 whitespace-nowrap">{r.actor}</td>
                        <td className="px-3 py-2 text-slate-800">{r.actionLabel || r.actionCode}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                          <div>{r.ean || '—'}</div>
                          {r.sku && <div className="text-[10px] text-slate-400">{r.sku}</div>}
                        </td>
                        <td className="px-3 py-2 text-slate-700 max-w-xs">
                          <div className="truncate font-medium" title={r.productName || ''}>{r.productName || '—'}</div>
                          <div className="text-[10px] font-mono text-slate-400">
                            {r.offerId ? `Allegro #${r.offerId}` : (r.productId ? `BL #${r.productId}` : '')}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-[11px] text-slate-500 max-w-xs truncate" title={r.details || ''}>
                          {r.details || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {jobState && jobState.status !== 'PROCESSING' && rows.length === 0 && (
            <div className="p-8 text-center bg-white rounded-lg border border-slate-200 text-xs text-slate-500">
              Brak wpisów pasujących do wybranych filtrów (zakres dat, profil wykonawcy, EAN/SKU lub typy zmian).
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
export default OfferActivityEvidenceModal;

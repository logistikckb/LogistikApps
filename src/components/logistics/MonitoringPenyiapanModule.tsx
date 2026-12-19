import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Activity,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Clock,
  Boxes,
  Search,
  AlertCircle,
  SlidersHorizontal,
  AlertTriangle
} from 'lucide-react';
import {
  supabase,
  isSupabaseConfigured,
  fetchAllRowsFromSupabase
} from '../../supabase';
import { useNotification } from '../../context/NotificationContext';
import { PenyiapanItem } from '../../types';

const MONITORING_SELECT_COLS =
  'id_penyiapan, tujuan, category, sloc, location, first_qty, last_qty, status, updated_at';

type StatusBucket = 'belum_ada' | 'ada' | 'tidak' | 'beda' | 'lainnya';
type GroupByMode = 'tujuan' | 'category' | 'sloc';
type ProgressBasis = 'last_qty' | 'rows';

interface MonitoringPenyiapanModuleProps {
  onNavigateToPenyiapan?: () => void;
}

function classifyStatus(status?: string | null): StatusBucket {
  if (!status) return 'belum_ada';
  const s = status.trim().toLowerCase();
  if (
    s === '' ||
    s === '-' ||
    s === 'belum ada status' ||
    s === 'belum dicek' ||
    s === 'kosong'
  ) {
    return 'belum_ada';
  }
  if (s === 'ada') return 'ada';
  if (s === 'tidak') return 'tidak';
  if (s === 'beda') return 'beda';
  return 'lainnya';
}

function normalizeGroupLabel(value?: string | null, fallback = 'Tanpa Keterangan'): string {
  const trimmed = (value || '').trim();
  if (!trimmed || trimmed === '-') return fallback;
  return trimmed;
}

function formatDateTimeId(isoString?: string | null): string {
  if (!isoString) return '-';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return value.toLocaleString('id-ID', { maximumFractionDigits: 2 });
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0.0%';
  if (value >= 100) return '100.0%';
  return `${value.toFixed(1)}%`;
}

export function MonitoringPenyiapanModule({
  onNavigateToPenyiapan
}: MonitoringPenyiapanModuleProps = {}) {
  const { showToast } = useNotification();

  const [penyiapanList, setPenyiapanList] = useState<PenyiapanItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [realtimeActive, setRealtimeActive] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [loadError, setLoadError] = useState<string | null>(null);

  // View Controls
  const [tujuanFilter, setTujuanFilter] = useState<string>('ALL');
  const [groupBy, setGroupBy] = useState<GroupByMode>('tujuan');
  const [progressBasis, setProgressBasis] = useState<ProgressBasis>('last_qty');
  const [groupSearch, setGroupSearch] = useState<string>('');

  const fetchMonitoringData = useCallback(async (silent = false) => {
    if (!silent) {
      setIsLoading((prev) => prev || penyiapanList.length === 0);
    }
    setLoadError(null);

    if (!isSupabaseConfigured) {
      setIsLoading(false);
      setIsRefreshing(false);
      setLoadError('Koneksi Supabase belum terkonfigurasi.');
      return;
    }

    try {
      const rows = await fetchAllRowsFromSupabase<PenyiapanItem>('data_penyiapan', {
        orderBy: 'created_at',
        ascending: true,
        selectCols: MONITORING_SELECT_COLS
      });

      const activeRows = Array.isArray(rows) ? rows : [];
      setPenyiapanList(activeRows);
      setLastSyncedAt(new Date().toISOString());
    } catch (err: any) {
      setLoadError(err?.message || 'Gagal memuat data aktif dari tabel Penyiapan.');
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [penyiapanList.length]);

  useEffect(() => {
    fetchMonitoringData(false);

    if (!isSupabaseConfigured) return;

    const channel = supabase
      .channel('monitoring_penyiapan_live_channel')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'data_penyiapan' },
        (payload: any) => {
          setLastSyncedAt(new Date().toISOString());

          if (payload.eventType === 'UPDATE' && payload.new?.id_penyiapan) {
            const updated = payload.new as PenyiapanItem;
            setPenyiapanList((prev) =>
              prev.map((row) =>
                row.id_penyiapan === updated.id_penyiapan ? { ...row, ...updated } : row
              )
            );
          } else if (payload.eventType === 'INSERT' && payload.new?.id_penyiapan) {
            const inserted = payload.new as PenyiapanItem;
            setPenyiapanList((prev) => {
              const exists = prev.some((r) => r.id_penyiapan === inserted.id_penyiapan);
              if (exists) {
                return prev.map((r) =>
                  r.id_penyiapan === inserted.id_penyiapan ? { ...r, ...inserted } : r
                );
              }
              return [...prev, inserted];
            });
          } else if (payload.eventType === 'DELETE') {
            const deletedId = payload.old?.id_penyiapan;
            if (deletedId) {
              setPenyiapanList((prev) => prev.filter((r) => r.id_penyiapan !== deletedId));
            } else {
              fetchMonitoringData(true);
            }
          } else {
            fetchMonitoringData(true);
          }
        }
      )
      .subscribe((status) => {
        setRealtimeActive(status === 'SUBSCRIBED');
      });

    // Background sync on tab visibility/focus + 20s safety poll so numbers always match Penyiapan 100%
    const handleFocusSync = () => {
      if (document.visibilityState === 'visible') {
        fetchMonitoringData(true);
      }
    };
    window.addEventListener('focus', handleFocusSync);
    document.addEventListener('visibilitychange', handleFocusSync);
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchMonitoringData(true);
      }
    }, 20000);

    return () => {
      supabase.removeChannel(channel);
      window.removeEventListener('focus', handleFocusSync);
      document.removeEventListener('visibilitychange', handleFocusSync);
      window.clearInterval(intervalId);
    };
  }, [fetchMonitoringData]);

  const handleManualRefresh = () => {
    setIsRefreshing(true);
    fetchMonitoringData(true);
    showToast('Sinkronisasi Data', 'Memperbarui data real-time dari tabel Penyiapan...', 'info');
  };

  // Distinct Tujuan options for filter
  const tujuanOptions = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < penyiapanList.length; i++) {
      const label = normalizeGroupLabel(penyiapanList[i].tujuan, '');
      if (label) set.add(label);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'id-ID'));
  }, [penyiapanList]);

  // Scoped active rows based on Tujuan filter
  const scopedRows = useMemo(() => {
    if (tujuanFilter === 'ALL') return penyiapanList;
    return penyiapanList.filter(
      (r) => normalizeGroupLabel(r.tujuan, '') === tujuanFilter
    );
  }, [penyiapanList, tujuanFilter]);

  // Live Real-time Metrics (Rows + Last Qty for Total, Belum Ada Status, Ada, Tidak, Beda, Lainnya)
  const metrics = useMemo(() => {
    const totalRows = scopedRows.length;
    let totalLastQty = 0;

    let belumAdaRows = 0;
    let belumAdaLastQty = 0;

    let adaRows = 0;
    let adaLastQty = 0;

    let tidakRows = 0;
    let tidakLastQty = 0;

    let bedaRows = 0;
    let bedaLastQty = 0;

    let lainnyaRows = 0;
    let lainnyaLastQty = 0;

    for (let i = 0; i < scopedRows.length; i++) {
      const row = scopedRows[i];
      const lQty = Number(row.last_qty) || 0;
      const bucket = classifyStatus(row.status);

      totalLastQty += lQty;

      if (bucket === 'belum_ada') {
        belumAdaRows++;
        belumAdaLastQty += lQty;
      } else if (bucket === 'ada') {
        adaRows++;
        adaLastQty += lQty;
      } else if (bucket === 'tidak') {
        tidakRows++;
        tidakLastQty += lQty;
      } else if (bucket === 'beda') {
        bedaRows++;
        bedaLastQty += lQty;
      } else {
        lainnyaRows++;
        lainnyaLastQty += lQty;
      }
    }

    const terprosesRows = adaRows + tidakRows + bedaRows + lainnyaRows;
    const terprosesLastQty = adaLastQty + tidakLastQty + bedaLastQty + lainnyaLastQty;

    const pctRowsBelumAda = totalRows > 0 ? (belumAdaRows / totalRows) * 100 : 0;
    const pctRowsAda = totalRows > 0 ? (adaRows / totalRows) * 100 : 0;
    const pctRowsTidak = totalRows > 0 ? (tidakRows / totalRows) * 100 : 0;
    const pctRowsBeda = totalRows > 0 ? (bedaRows / totalRows) * 100 : 0;
    const pctRowsLainnya = totalRows > 0 ? (lainnyaRows / totalRows) * 100 : 0;
    const pctRowsTerproses = totalRows > 0 ? (terprosesRows / totalRows) * 100 : 0;

    const pctQtyBelumAda = totalLastQty > 0 ? (belumAdaLastQty / totalLastQty) * 100 : 0;
    const pctQtyAda = totalLastQty > 0 ? (adaLastQty / totalLastQty) * 100 : 0;
    const pctQtyTidak = totalLastQty > 0 ? (tidakLastQty / totalLastQty) * 100 : 0;
    const pctQtyBeda = totalLastQty > 0 ? (bedaLastQty / totalLastQty) * 100 : 0;
    const pctQtyLainnya = totalLastQty > 0 ? (lainnyaLastQty / totalLastQty) * 100 : 0;
    const pctQtyTerproses = totalLastQty > 0 ? (terprosesLastQty / totalLastQty) * 100 : 0;

    return {
      totalRows,
      totalLastQty,
      belumAdaRows,
      belumAdaLastQty,
      adaRows,
      adaLastQty,
      tidakRows,
      tidakLastQty,
      bedaRows,
      bedaLastQty,
      lainnyaRows,
      lainnyaLastQty,
      terprosesRows,
      terprosesLastQty,
      pctRowsBelumAda,
      pctRowsAda,
      pctRowsTidak,
      pctRowsBeda,
      pctRowsLainnya,
      pctRowsTerproses,
      pctQtyBelumAda,
      pctQtyAda,
      pctQtyTidak,
      pctQtyBeda,
      pctQtyLainnya,
      pctQtyTerproses
    };
  }, [scopedRows]);

  // Aggregated Group Breakdown (Pure real-time aggregate summary — no history)
  const groupedBreakdown = useMemo(() => {
    const map = new Map<
      string,
      {
        label: string;
        totalRows: number;
        totalLastQty: number;
        belumAdaRows: number;
        belumAdaLastQty: number;
        adaRows: number;
        adaLastQty: number;
        tidakRows: number;
        tidakLastQty: number;
        bedaRows: number;
        bedaLastQty: number;
        lainnyaRows: number;
        lainnyaLastQty: number;
      }
    >();

    for (let i = 0; i < scopedRows.length; i++) {
      const row = scopedRows[i];
      const lQty = Number(row.last_qty) || 0;
      const rawKey =
        groupBy === 'tujuan'
          ? normalizeGroupLabel(row.tujuan, 'Tanpa Tujuan')
          : groupBy === 'category'
          ? normalizeGroupLabel(row.category, 'Tanpa Kategori')
          : normalizeGroupLabel(row.sloc, 'Tanpa SLoc');

      let entry = map.get(rawKey);
      if (!entry) {
        entry = {
          label: rawKey,
          totalRows: 0,
          totalLastQty: 0,
          belumAdaRows: 0,
          belumAdaLastQty: 0,
          adaRows: 0,
          adaLastQty: 0,
          tidakRows: 0,
          tidakLastQty: 0,
          bedaRows: 0,
          bedaLastQty: 0,
          lainnyaRows: 0,
          lainnyaLastQty: 0
        };
        map.set(rawKey, entry);
      }

      entry.totalRows++;
      entry.totalLastQty += lQty;

      const bucket = classifyStatus(row.status);
      if (bucket === 'belum_ada') {
        entry.belumAdaRows++;
        entry.belumAdaLastQty += lQty;
      } else if (bucket === 'ada') {
        entry.adaRows++;
        entry.adaLastQty += lQty;
      } else if (bucket === 'tidak') {
        entry.tidakRows++;
        entry.tidakLastQty += lQty;
      } else if (bucket === 'beda') {
        entry.bedaRows++;
        entry.bedaLastQty += lQty;
      } else {
        entry.lainnyaRows++;
        entry.lainnyaLastQty += lQty;
      }
    }

    const q = groupSearch.trim().toLowerCase();
    const list = Array.from(map.values()).filter((item) =>
      q ? item.label.toLowerCase().includes(q) : true
    );

    // Sort groups by highest remaining unassigned Last Qty / rows, then total Last Qty descending
    list.sort((a, b) => {
      if (b.belumAdaLastQty !== a.belumAdaLastQty) {
        return b.belumAdaLastQty - a.belumAdaLastQty;
      }
      if (b.belumAdaRows !== a.belumAdaRows) {
        return b.belumAdaRows - a.belumAdaRows;
      }
      return b.totalLastQty - a.totalLastQty;
    });

    return list;
  }, [scopedRows, groupBy, groupSearch]);

  const activePctAda = progressBasis === 'last_qty' ? metrics.pctQtyAda : metrics.pctRowsAda;
  const activePctBeda = progressBasis === 'last_qty' ? metrics.pctQtyBeda : metrics.pctRowsBeda;
  const activePctTidak = progressBasis === 'last_qty' ? metrics.pctQtyTidak : metrics.pctRowsTidak;
  const activePctLainnya =
    progressBasis === 'last_qty' ? metrics.pctQtyLainnya : metrics.pctRowsLainnya;
  const activePctTerproses =
    progressBasis === 'last_qty' ? metrics.pctQtyTerproses : metrics.pctRowsTerproses;

  return (
    <div className="space-y-4 text-slate-800">
      {/* Top Workspace Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div className="min-w-0">
          <h2 className="text-base sm:text-lg font-bold tracking-tight text-slate-900 m-0">
            Monitoring Penyiapan Real-Time
          </h2>
          <div className="mt-1 flex items-center flex-wrap gap-x-2 gap-y-1 text-xs text-slate-500">
            <span>Sesuai kondisi aktif menu Penyiapan</span>
            <span aria-hidden="true">·</span>
            <span>
              {realtimeActive ? 'Realtime cloud aktif' : 'Sinkronisasi berkala aktif'}
            </span>
            {lastSyncedAt && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  Sync {formatDateTimeId(lastSyncedAt)}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Single-line Control Actions */}
        <div className="flex items-center flex-wrap gap-2 shrink-0">
          <div className="relative flex items-center">
            <SlidersHorizontal
              size={14}
              className="absolute left-3 text-slate-400 pointer-events-none"
            />
            <select
              value={tujuanFilter}
              onChange={(e) => setTujuanFilter(e.target.value)}
              aria-label="Filter Tujuan Penyiapan"
              className="h-9 pl-8 pr-7 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:border-slate-300 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 cursor-pointer"
            >
              <option value="ALL">
                Semua Tujuan ({penyiapanList.length.toLocaleString('id-ID')} baris)
              </option>
              {tujuanOptions.map((tujuan) => (
                <option key={tujuan} value={tujuan}>
                  {tujuan}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={isRefreshing || isLoading}
            className="h-9 px-3.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw
              size={14}
              className={isRefreshing ? 'animate-spin text-blue-600' : 'text-slate-500'}
            />
            <span>Refresh Live</span>
          </button>

          {onNavigateToPenyiapan && (
            <button
              type="button"
              onClick={onNavigateToPenyiapan}
              className="h-9 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Boxes size={14} />
              <span>Buka Penyiapan</span>
            </button>
          )}
        </div>
      </div>

      {/* Error State */}
      {loadError && (
        <div className="p-3.5 rounded-xl border border-rose-200 bg-rose-50 text-rose-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs font-medium">
            <AlertCircle size={16} className="shrink-0 text-rose-600" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={handleManualRefresh}
            className="px-3 py-1.5 rounded-lg bg-white border border-rose-200 text-rose-700 text-xs font-semibold hover:bg-rose-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Coba Lagi
          </button>
        </div>
      )}

      {/* Loading Skeleton State */}
      {isLoading ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {[1, 2, 3, 4, 5].map((idx) => (
              <div
                key={idx}
                className="h-28 rounded-xl border border-slate-200 bg-slate-50/70 animate-pulse p-4"
              />
            ))}
          </div>
          <div className="h-44 rounded-xl border border-slate-200 bg-slate-50/70 animate-pulse" />
          <div className="h-64 rounded-xl border border-slate-200 bg-slate-50/70 animate-pulse" />
        </div>
      ) : penyiapanList.length === 0 ? (
        /* Empty State */
        <div className="py-12 px-6 text-center rounded-xl border border-slate-200 bg-slate-50/60">
          <Activity size={32} className="mx-auto text-slate-400 mb-3" />
          <h3 className="text-sm font-bold text-slate-800 m-0">
            Belum Ada Data Aktif di Tabel Penyiapan
          </h3>
          <p className="text-xs text-slate-500 mt-1.5 max-w-md mx-auto leading-relaxed">
            Saat data penyiapan ditambahkan pada menu Penyiapan, total Last Qty, jumlah baris belum ada status, Ada, Tidak, dan Beda akan langsung tampil secara real-time di sini.
          </p>
          {onNavigateToPenyiapan && (
            <button
              type="button"
              onClick={onNavigateToPenyiapan}
              className="mt-4 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Boxes size={14} />
              <span>Ke Menu Penyiapan</span>
            </button>
          )}
        </div>
      ) : (
        <>
          {/* 5-Column KPI Summary Strip: Total, Belum Ada Status, Ada, Tidak, Beda */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {/* 1. Total Last Qty & Total Baris Aktif */}
            <div className="p-4 rounded-xl border border-slate-200 bg-white flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                <span>Total Last Qty</span>
                <Boxes size={15} className="text-slate-400 shrink-0" />
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 font-mono tabular-nums">
                  {formatNumber(metrics.totalLastQty)}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5 font-mono tabular-nums">
                  Total baris aktif:{' '}
                  <strong className="text-slate-800">{formatNumber(metrics.totalRows)}</strong>
                </div>
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums pt-1 border-t border-slate-100">
                Terproses: {formatPercent(metrics.pctQtyTerproses)} qty
              </div>
            </div>

            {/* 2. Belum Ada Status */}
            <div className="p-4 rounded-xl border border-slate-300/90 bg-slate-50/60 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-700">
                <span>Belum Ada Status</span>
                <Clock size={15} className="text-slate-500 shrink-0" />
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 font-mono tabular-nums">
                  {formatNumber(metrics.belumAdaLastQty)}
                </div>
                <div className="text-[11px] text-slate-600 mt-0.5 font-mono tabular-nums">
                  Last Qty ·{' '}
                  <strong className="text-slate-900">{formatNumber(metrics.belumAdaRows)}</strong>{' '}
                  baris
                </div>
              </div>
              <div className="text-[11px] text-slate-600 font-mono tabular-nums pt-1 border-t border-slate-200/70">
                {formatPercent(metrics.pctQtyBelumAda)} qty · {formatPercent(metrics.pctRowsBelumAda)}{' '}
                baris
              </div>
            </div>

            {/* 3. Status Ada */}
            <div className="p-4 rounded-xl border border-emerald-200 bg-emerald-50/35 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-emerald-800">
                <span>Status Ada</span>
                <CheckCircle2 size={15} className="text-emerald-600 shrink-0" />
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-emerald-700 font-mono tabular-nums">
                  {formatNumber(metrics.adaLastQty)}
                </div>
                <div className="text-[11px] text-emerald-800/80 mt-0.5 font-mono tabular-nums">
                  Last Qty ·{' '}
                  <strong className="text-emerald-900">{formatNumber(metrics.adaRows)}</strong>{' '}
                  baris
                </div>
              </div>
              <div className="text-[11px] text-emerald-800/80 font-mono tabular-nums pt-1 border-t border-emerald-200/60">
                {formatPercent(metrics.pctQtyAda)} qty · {formatPercent(metrics.pctRowsAda)} baris
              </div>
            </div>

            {/* 4. Status Tidak */}
            <div className="p-4 rounded-xl border border-rose-200 bg-rose-50/35 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-rose-800">
                <span>Status Tidak</span>
                <XCircle size={15} className="text-rose-600 shrink-0" />
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-rose-700 font-mono tabular-nums">
                  {formatNumber(metrics.tidakLastQty)}
                </div>
                <div className="text-[11px] text-rose-800/80 mt-0.5 font-mono tabular-nums">
                  Last Qty ·{' '}
                  <strong className="text-rose-900">{formatNumber(metrics.tidakRows)}</strong>{' '}
                  baris
                </div>
              </div>
              <div className="text-[11px] text-rose-800/80 font-mono tabular-nums pt-1 border-t border-rose-200/60">
                {formatPercent(metrics.pctQtyTidak)} qty · {formatPercent(metrics.pctRowsTidak)} baris
              </div>
            </div>

            {/* 5. Status Beda */}
            <div className="p-4 rounded-xl border border-amber-200 bg-amber-50/40 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-amber-900">
                <span>Status Beda</span>
                <AlertTriangle size={15} className="text-amber-600 shrink-0" />
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-amber-700 font-mono tabular-nums">
                  {formatNumber(metrics.bedaLastQty)}
                </div>
                <div className="text-[11px] text-amber-900/80 mt-0.5 font-mono tabular-nums">
                  Last Qty ·{' '}
                  <strong className="text-amber-950">{formatNumber(metrics.bedaRows)}</strong>{' '}
                  baris
                </div>
              </div>
              <div className="text-[11px] text-amber-900/80 font-mono tabular-nums pt-1 border-t border-amber-200/60">
                {formatPercent(metrics.pctQtyBeda)} qty · {formatPercent(metrics.pctRowsBeda)} baris
              </div>
            </div>
          </div>

          {/* Focal Anchor: Real-time Progress Distribution */}
          <div className="p-4 sm:p-5 rounded-xl border border-slate-200 bg-white space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 m-0">
                  Proporsi Status Aktif Menu Penyiapan
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 m-0">
                  Perbandingan real-time dari total{' '}
                  <span className="font-mono tabular-nums font-semibold text-slate-700">
                    {formatNumber(metrics.totalLastQty)}
                  </span>{' '}
                  Last Qty ({formatNumber(metrics.totalRows)} baris aktif).
                </p>
              </div>

              <div className="flex items-center gap-3 self-start sm:self-auto">
                <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200/80">
                  <button
                    type="button"
                    onClick={() => setProgressBasis('last_qty')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      progressBasis === 'last_qty'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Berdasarkan Last Qty
                  </button>
                  <button
                    type="button"
                    onClick={() => setProgressBasis('rows')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      progressBasis === 'rows'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Berdasarkan Baris
                  </button>
                </div>

                <div className="text-right shrink-0">
                  <div className="text-lg font-extrabold text-slate-900 font-mono tabular-nums leading-tight">
                    {formatPercent(activePctTerproses)}
                  </div>
                  <div className="text-[11px] text-slate-500">Sudah berstatus</div>
                </div>
              </div>
            </div>

            {/* Stacked Horizontal Bar */}
            <div className="w-full h-5 rounded-lg bg-slate-100 border border-slate-200/80 overflow-hidden flex">
              {activePctAda > 0 && (
                <div
                  style={{ width: `${activePctAda}%` }}
                  className="h-full bg-emerald-600 transition-all duration-200"
                  title={`Ada: ${formatNumber(metrics.adaLastQty)} qty · ${formatNumber(metrics.adaRows)} baris`}
                />
              )}
              {activePctBeda > 0 && (
                <div
                  style={{ width: `${activePctBeda}%` }}
                  className="h-full bg-amber-500 transition-all duration-200"
                  title={`Beda: ${formatNumber(metrics.bedaLastQty)} qty · ${formatNumber(metrics.bedaRows)} baris`}
                />
              )}
              {activePctTidak > 0 && (
                <div
                  style={{ width: `${activePctTidak}%` }}
                  className="h-full bg-rose-600 transition-all duration-200"
                  title={`Tidak: ${formatNumber(metrics.tidakLastQty)} qty · ${formatNumber(metrics.tidakRows)} baris`}
                />
              )}
              {activePctLainnya > 0 && (
                <div
                  style={{ width: `${activePctLainnya}%` }}
                  className="h-full bg-indigo-500 transition-all duration-200"
                  title={`Status Lainnya: ${formatNumber(metrics.lainnyaLastQty)} qty · ${formatNumber(metrics.lainnyaRows)} baris`}
                />
              )}
            </div>

            {/* Breakdown Summary Row */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 pt-2 border-t border-slate-100 text-xs">
              <div>
                <div className="text-slate-500 font-medium">Ada</div>
                <div className="mt-0.5 font-bold text-emerald-700 font-mono tabular-nums">
                  {formatNumber(metrics.adaLastQty)} qty
                </div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {formatNumber(metrics.adaRows)} baris · {formatPercent(metrics.pctQtyAda)}
                </div>
              </div>

              <div>
                <div className="text-slate-500 font-medium">Tidak</div>
                <div className="mt-0.5 font-bold text-rose-700 font-mono tabular-nums">
                  {formatNumber(metrics.tidakLastQty)} qty
                </div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {formatNumber(metrics.tidakRows)} baris · {formatPercent(metrics.pctQtyTidak)}
                </div>
              </div>

              <div>
                <div className="text-slate-500 font-medium">Beda</div>
                <div className="mt-0.5 font-bold text-amber-700 font-mono tabular-nums">
                  {formatNumber(metrics.bedaLastQty)} qty
                </div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {formatNumber(metrics.bedaRows)} baris · {formatPercent(metrics.pctQtyBeda)}
                </div>
              </div>

              <div>
                <div className="text-slate-500 font-medium">Belum Ada Status</div>
                <div className="mt-0.5 font-bold text-slate-800 font-mono tabular-nums">
                  {formatNumber(metrics.belumAdaLastQty)} qty
                </div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {formatNumber(metrics.belumAdaRows)} baris · {formatPercent(metrics.pctQtyBelumAda)}
                </div>
              </div>

              <div>
                <div className="text-slate-500 font-medium">
                  {metrics.lainnyaRows > 0 ? 'Status Lainnya' : 'Total Aktif'}
                </div>
                <div className="mt-0.5 font-bold text-slate-900 font-mono tabular-nums">
                  {metrics.lainnyaRows > 0
                    ? `${formatNumber(metrics.lainnyaLastQty)} qty`
                    : `${formatNumber(metrics.totalLastQty)} qty`}
                </div>
                <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                  {metrics.lainnyaRows > 0
                    ? `${formatNumber(metrics.lainnyaRows)} baris · ${formatPercent(metrics.pctQtyLainnya)}`
                    : `${formatNumber(metrics.totalRows)} baris · 100.0%`}
                </div>
              </div>
            </div>
          </div>

          {/* Aggregated Summary Table by Group (Pure Live Aggregates — Zero Row History) */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 m-0">
                  Rekap Real-Time per Kelompok Penyiapan
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 m-0">
                  Total Last Qty dan jumlah baris per status pada setiap kelompok aktif.
                </p>
              </div>

              <div className="flex items-center flex-wrap gap-2">
                <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200/80">
                  <button
                    type="button"
                    onClick={() => setGroupBy('tujuan')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      groupBy === 'tujuan'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Per Tujuan
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupBy('category')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      groupBy === 'category'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Per Kategori
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupBy('sloc')}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      groupBy === 'sloc'
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Per SLoc
                  </button>
                </div>

                <div className="relative">
                  <Search
                    size={13}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                  />
                  <input
                    type="text"
                    value={groupSearch}
                    onChange={(e) => setGroupSearch(e.target.value)}
                    placeholder={`Cari ${groupBy === 'tujuan' ? 'tujuan' : groupBy === 'category' ? 'kategori' : 'SLoc'}...`}
                    className="h-8 pl-8 pr-3 rounded-lg border border-slate-200 bg-white text-xs text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 w-44 sm:w-52"
                  />
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600">
                    <th className="py-2.5 px-4 whitespace-nowrap">
                      {groupBy === 'tujuan'
                        ? 'Tujuan'
                        : groupBy === 'category'
                        ? 'Kategori'
                        : 'SLoc'}
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Total Last Qty</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Belum Ada Status</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-emerald-700">
                      Ada
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-rose-700">
                      Tidak
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-amber-700">
                      Beda
                    </th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Progres Qty</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {groupedBreakdown.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500">
                        Tidak ada kelompok data yang sesuai dengan pencarian "{groupSearch}".
                      </td>
                    </tr>
                  ) : (
                    groupedBreakdown.map((g) => {
                      const processedQty =
                        g.adaLastQty + g.tidakLastQty + g.bedaLastQty + g.lainnyaLastQty;
                      const pctProcessed =
                        g.totalLastQty > 0
                          ? (processedQty / g.totalLastQty) * 100
                          : g.totalRows > 0
                          ? ((g.adaRows + g.tidakRows + g.bedaRows + g.lainnyaRows) / g.totalRows) *
                            100
                          : 0;
                      const pctAda = g.totalLastQty > 0 ? (g.adaLastQty / g.totalLastQty) * 100 : 0;
                      const pctBeda =
                        g.totalLastQty > 0 ? (g.bedaLastQty / g.totalLastQty) * 100 : 0;
                      const pctTidak =
                        g.totalLastQty > 0 ? (g.tidakLastQty / g.totalLastQty) * 100 : 0;

                      return (
                        <tr key={g.label} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-2.5 px-4 font-semibold text-slate-800 whitespace-nowrap max-w-[240px] truncate">
                            {g.label}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div className="font-bold text-slate-900">
                              {formatNumber(g.totalLastQty)}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {formatNumber(g.totalRows)} baris
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div className="font-semibold text-slate-800">
                              {formatNumber(g.belumAdaLastQty)}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {formatNumber(g.belumAdaRows)} baris
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div className="font-semibold text-emerald-700">
                              {formatNumber(g.adaLastQty)}
                            </div>
                            <div className="text-[10px] text-emerald-700/80">
                              {formatNumber(g.adaRows)} baris
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div className="font-semibold text-rose-700">
                              {formatNumber(g.tidakLastQty)}
                            </div>
                            <div className="text-[10px] text-rose-700/80">
                              {formatNumber(g.tidakRows)} baris
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div className="font-semibold text-amber-700">
                              {formatNumber(g.bedaLastQty)}
                            </div>
                            <div className="text-[10px] text-amber-700/80">
                              {formatNumber(g.bedaRows)} baris
                            </div>
                          </td>
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-2.5 min-w-[136px]">
                              <div className="w-20 h-2 rounded-full bg-slate-100 overflow-hidden flex shrink-0">
                                {pctAda > 0 && (
                                  <div
                                    style={{ width: `${pctAda}%` }}
                                    className="h-full bg-emerald-600"
                                  />
                                )}
                                {pctBeda > 0 && (
                                  <div
                                    style={{ width: `${pctBeda}%` }}
                                    className="h-full bg-amber-500"
                                  />
                                )}
                                {pctTidak > 0 && (
                                  <div
                                    style={{ width: `${pctTidak}%` }}
                                    className="h-full bg-rose-600"
                                  />
                                )}
                              </div>
                              <span className="font-mono tabular-nums font-semibold text-slate-800 w-12 text-right">
                                {formatPercent(pctProcessed)}
                              </span>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

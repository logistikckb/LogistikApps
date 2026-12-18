import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Activity,
  RefreshCw,
  RotateCcw,
  CheckCircle2,
  XCircle,
  Clock,
  Boxes,
  ArrowRight,
  Search,
  AlertCircle,
  SlidersHorizontal
} from 'lucide-react';
import {
  supabase,
  isSupabaseConfigured,
  fetchAllRowsFromSupabase,
  getAppSettingFromSupabase,
  saveAppSettingToSupabase
} from '../../supabase';
import { useAuth } from '../../context/AuthContext';
import { useNotification } from '../../context/NotificationContext';
import { PenyiapanItem } from '../../types';

const BASELINE_SETTING_KEY = 'monitoring_penyiapan_baseline';
const MONITORING_SELECT_COLS =
  'id_penyiapan, tujuan, category, sloc, location, first_qty, last_qty, status, updated_at';

type StatusBucket = 'belum_ada' | 'ada' | 'tidak' | 'lainnya';
type GroupByMode = 'tujuan' | 'category' | 'sloc';

interface MonitoringBaseline {
  captured_at: string;
  captured_by: string;
  total_active_at_start: number;
  belum_ada_at_start: number;
  ada_at_start: number;
  tidak_at_start: number;
  lainnya_at_start: number;
  unassigned_ids: string[];
}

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
    minute: '2-digit'
  });
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0.0%';
  if (value >= 100) return '100.0%';
  return `${value.toFixed(1)}%`;
}

export function MonitoringPenyiapanModule({
  onNavigateToPenyiapan
}: MonitoringPenyiapanModuleProps = {}) {
  const { currentUser } = useAuth();
  const { showToast, showConfirm } = useNotification();

  const [penyiapanList, setPenyiapanList] = useState<PenyiapanItem[]>([]);
  const [baseline, setBaseline] = useState<MonitoringBaseline | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSavingBaseline, setIsSavingBaseline] = useState(false);
  const [realtimeActive, setRealtimeActive] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [loadError, setLoadError] = useState<string | null>(null);

  // View Controls
  const [tujuanFilter, setTujuanFilter] = useState<string>('ALL');
  const [groupBy, setGroupBy] = useState<GroupByMode>('tujuan');
  const [groupSearch, setGroupSearch] = useState<string>('');

  const baselineInitAttemptedRef = useRef(false);

  const buildBaselineFromRows = useCallback(
    (rows: PenyiapanItem[]): MonitoringBaseline => {
      const unassignedIds: string[] = [];
      let adaCount = 0;
      let tidakCount = 0;
      let lainnyaCount = 0;

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const bucket = classifyStatus(row.status);
        if (bucket === 'belum_ada') {
          if (row.id_penyiapan) unassignedIds.push(row.id_penyiapan);
        } else if (bucket === 'ada') {
          adaCount++;
        } else if (bucket === 'tidak') {
          tidakCount++;
        } else {
          lainnyaCount++;
        }
      }

      return {
        captured_at: new Date().toISOString(),
        captured_by: currentUser?.nama || currentUser?.username || 'Operator',
        total_active_at_start: rows.length,
        belum_ada_at_start: unassignedIds.length,
        ada_at_start: adaCount,
        tidak_at_start: tidakCount,
        lainnya_at_start: lainnyaCount,
        unassigned_ids: unassignedIds
      };
    },
    [currentUser]
  );

  const persistBaseline = useCallback(
    async (newBaseline: MonitoringBaseline, showFeedback = false) => {
      setIsSavingBaseline(true);
      setBaseline(newBaseline);
      try {
        const res = await saveAppSettingToSupabase<MonitoringBaseline>(
          BASELINE_SETTING_KEY,
          newBaseline,
          newBaseline.captured_by
        );
        if (showFeedback) {
          if (res.success) {
            showToast(
              'Acuan Awal Diperbarui',
              `${newBaseline.belum_ada_at_start.toLocaleString('id-ID')} baris belum berstatus dikunci sebagai target awal (0%).`,
              'success'
            );
          } else {
            showToast('Acuan Disimpan Lokal', res.message || 'Tersimpan pada perangkat ini.', 'warning');
          }
        }
      } catch (err: any) {
        if (showFeedback) {
          showToast('Gagal Menyimpan Acuan', err?.message || 'Terjadi kesalahan saat menyimpan acuan.', 'error');
        }
      } finally {
        setIsSavingBaseline(false);
      }
    },
    [showToast]
  );

  const fetchMonitoringData = useCallback(
    async (silent = false) => {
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
        const [rows, savedBaseline] = await Promise.all([
          fetchAllRowsFromSupabase<PenyiapanItem>('data_penyiapan', {
            orderBy: 'created_at',
            ascending: true,
            selectCols: MONITORING_SELECT_COLS
          }),
          getAppSettingFromSupabase<MonitoringBaseline | null>(BASELINE_SETTING_KEY, null)
        ]);

        const activeRows = Array.isArray(rows) ? rows : [];
        setPenyiapanList(activeRows);
        setLastSyncedAt(new Date().toISOString());

        if (savedBaseline && Array.isArray(savedBaseline.unassigned_ids)) {
          setBaseline(savedBaseline);
        } else if (!baselineInitAttemptedRef.current && activeRows.length > 0) {
          baselineInitAttemptedRef.current = true;
          const initialBaseline = buildBaselineFromRows(activeRows);
          await persistBaseline(initialBaseline, false);
        }
      } catch (err: any) {
        setLoadError(err?.message || 'Gagal memuat data aktif dari tabel Penyiapan.');
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    },
    [buildBaselineFromRows, penyiapanList.length, persistBaseline]
  );

  useEffect(() => {
    fetchMonitoringData(false);

    if (!isSupabaseConfigured) return;

    const channel = supabase
      .channel('monitoring_penyiapan_realtime')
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
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'app_settings' },
        (payload: any) => {
          if (payload.new?.key === BASELINE_SETTING_KEY && payload.new?.value) {
            const parsed =
              typeof payload.new.value === 'string'
                ? JSON.parse(payload.new.value)
                : payload.new.value;
            if (parsed && Array.isArray(parsed.unassigned_ids)) {
              setBaseline(parsed);
            }
          }
        }
      )
      .subscribe((status) => {
        setRealtimeActive(status === 'SUBSCRIBED');
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [fetchMonitoringData]);

  const handleManualRefresh = () => {
    setIsRefreshing(true);
    fetchMonitoringData(true);
    showToast('Sinkronisasi Data', 'Memperbarui data aktif tabel Penyiapan...', 'info');
  };

  const handleResetBaseline = async () => {
    const currentUnassignedCount = penyiapanList.filter(
      (r) => classifyStatus(r.status) === 'belum_ada'
    ).length;

    const confirmed = await showConfirm({
      title: 'Setel Ulang Acuan Awal',
      message: `Kunci kondisi saat ini sebagai titik awal (0%) pergerakan?\n\nTotal data aktif: ${penyiapanList.length.toLocaleString('id-ID')} baris\nBaris belum ada status: ${currentUnassignedCount.toLocaleString('id-ID')} baris\n\nAcuan baru ini akan berlaku di semua perangkat tim.`,
      confirmText: 'Kunci Acuan Baru',
      cancelText: 'Batal',
      type: 'warning'
    });

    if (!confirmed) return;

    const nextBaseline = buildBaselineFromRows(penyiapanList);
    await persistBaseline(nextBaseline, true);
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

  // Baseline ID lookup set
  const baselineUnassignedSet = useMemo(() => {
    return new Set<string>(baseline?.unassigned_ids || []);
  }, [baseline]);

  // Core KPI & Movement Calculations
  const metrics = useMemo(() => {
    const totalAktif = scopedRows.length;
    let liveBelumAda = 0;
    let liveAda = 0;
    let liveTidak = 0;
    let liveLainnya = 0;

    let trackedFromEmptyTotal = 0;
    let movedToAda = 0;
    let movedToTidak = 0;
    let movedToLainnya = 0;
    let stillBelumAdaFromBaseline = 0;

    for (let i = 0; i < scopedRows.length; i++) {
      const row = scopedRows[i];
      const bucket = classifyStatus(row.status);

      if (bucket === 'belum_ada') liveBelumAda++;
      else if (bucket === 'ada') liveAda++;
      else if (bucket === 'tidak') liveTidak++;
      else liveLainnya++;

      if (row.id_penyiapan && baselineUnassignedSet.has(row.id_penyiapan)) {
        trackedFromEmptyTotal++;
        if (bucket === 'ada') movedToAda++;
        else if (bucket === 'tidak') movedToTidak++;
        else if (bucket === 'lainnya') movedToLainnya++;
        else stillBelumAdaFromBaseline++;
      }
    }

    const totalMoved = movedToAda + movedToTidak + movedToLainnya;
    const untrackedEmptyCount = Math.max(0, liveBelumAda - stillBelumAdaFromBaseline);

    // Denominator: baseline unassigned rows in scope; if 0 (e.g. all newly added), fall back to liveBelumAda + totalMoved
    const denominator = trackedFromEmptyTotal > 0 ? trackedFromEmptyTotal : liveBelumAda;

    const pctMovedToAda = denominator > 0 ? (movedToAda / denominator) * 100 : 0;
    const pctMovedToTidak = denominator > 0 ? (movedToTidak / denominator) * 100 : 0;
    const pctMovedToLainnya = denominator > 0 ? (movedToLainnya / denominator) * 100 : 0;
    const pctTotalMoved = denominator > 0 ? (totalMoved / denominator) * 100 : 0;
    const pctStillEmpty = denominator > 0 ? (stillBelumAdaFromBaseline / denominator) * 100 : 0;

    const pctLiveAda = totalAktif > 0 ? (liveAda / totalAktif) * 100 : 0;
    const pctLiveTidak = totalAktif > 0 ? (liveTidak / totalAktif) * 100 : 0;
    const pctLiveBelumAda = totalAktif > 0 ? (liveBelumAda / totalAktif) * 100 : 0;
    const pctLiveLainnya = totalAktif > 0 ? (liveLainnya / totalAktif) * 100 : 0;

    return {
      totalAktif,
      liveBelumAda,
      liveAda,
      liveTidak,
      liveLainnya,
      trackedFromEmptyTotal,
      movedToAda,
      movedToTidak,
      movedToLainnya,
      stillBelumAdaFromBaseline,
      totalMoved,
      untrackedEmptyCount,
      pctMovedToAda,
      pctMovedToTidak,
      pctMovedToLainnya,
      pctTotalMoved,
      pctStillEmpty,
      pctLiveAda,
      pctLiveTidak,
      pctLiveBelumAda,
      pctLiveLainnya
    };
  }, [scopedRows, baselineUnassignedSet]);

  // Aggregated Group Breakdown (No row-level history, pure aggregated summary by group)
  const groupedBreakdown = useMemo(() => {
    const map = new Map<
      string,
      {
        label: string;
        totalAktif: number;
        liveBelumAda: number;
        liveAda: number;
        liveTidak: number;
        liveLainnya: number;
        baselineEmptyCount: number;
        movedToAda: number;
        movedToTidak: number;
        movedToLainnya: number;
      }
    >();

    for (let i = 0; i < scopedRows.length; i++) {
      const row = scopedRows[i];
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
          totalAktif: 0,
          liveBelumAda: 0,
          liveAda: 0,
          liveTidak: 0,
          liveLainnya: 0,
          baselineEmptyCount: 0,
          movedToAda: 0,
          movedToTidak: 0,
          movedToLainnya: 0
        };
        map.set(rawKey, entry);
      }

      entry.totalAktif++;
      const bucket = classifyStatus(row.status);
      if (bucket === 'belum_ada') entry.liveBelumAda++;
      else if (bucket === 'ada') entry.liveAda++;
      else if (bucket === 'tidak') entry.liveTidak++;
      else entry.liveLainnya++;

      if (row.id_penyiapan && baselineUnassignedSet.has(row.id_penyiapan)) {
        entry.baselineEmptyCount++;
        if (bucket === 'ada') entry.movedToAda++;
        else if (bucket === 'tidak') entry.movedToTidak++;
        else if (bucket === 'lainnya') entry.movedToLainnya++;
      }
    }

    const q = groupSearch.trim().toLowerCase();
    const list = Array.from(map.values()).filter((item) =>
      q ? item.label.toLowerCase().includes(q) : true
    );

    // Sort groups by remaining unassigned descending, then total active descending
    list.sort((a, b) => {
      if (b.liveBelumAda !== a.liveBelumAda) return b.liveBelumAda - a.liveBelumAda;
      return b.totalAktif - a.totalAktif;
    });

    return list;
  }, [scopedRows, groupBy, groupSearch, baselineUnassignedSet]);

  return (
    <div className="space-y-4 text-slate-800">
      {/* Top Workspace Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base sm:text-lg font-bold tracking-tight text-slate-900 m-0">
              Monitoring Pergerakan Status Penyiapan
            </h2>
          </div>
          <div className="mt-1 flex items-center flex-wrap gap-x-2 gap-y-1 text-xs text-slate-500">
            <span>Sumber: Tabel Aktif Penyiapan</span>
            <span aria-hidden="true">·</span>
            <span>
              {realtimeActive ? 'Sinkronisasi langsung aktif' : 'Mode sinkronisasi manual'}
            </span>
            {baseline?.captured_at && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Acuan dikunci {formatDateTimeId(baseline.captured_at)} oleh {baseline.captured_by}
                </span>
              </>
            )}
            {lastSyncedAt && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  Update {formatDateTimeId(lastSyncedAt)}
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
              <option value="ALL">Semua Tujuan ({penyiapanList.length.toLocaleString('id-ID')})</option>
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
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin text-blue-600' : 'text-slate-500'} />
            <span>Refresh Data</span>
          </button>

          <button
            type="button"
            onClick={handleResetBaseline}
            disabled={isSavingBaseline || isLoading || penyiapanList.length === 0}
            className="h-9 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            title="Kunci daftar baris yang saat ini belum berstatus sebagai acuan awal 0%"
          >
            <RotateCcw size={14} />
            <span>Setel Ulang Acuan</span>
          </button>

          {onNavigateToPenyiapan && (
            <button
              type="button"
              onClick={onNavigateToPenyiapan}
              className="h-9 px-3.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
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
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {[1, 2, 3, 4].map((idx) => (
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
            Saat data penyiapan ditambahkan atau diunggah pada menu Penyiapan, ringkasan total baris dan pergerakan perubahan status ke Ada dan Tidak akan langsung muncul di sini.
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
          {/* Notice if new unassigned rows arrived outside the locked baseline */}
          {metrics.untrackedEmptyCount > 0 && (
            <div className="px-3.5 py-2.5 rounded-xl border border-amber-200 bg-amber-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-900">
              <div className="flex items-center gap-2">
                <AlertCircle size={15} className="text-amber-600 shrink-0" />
                <span>
                  Terdeteksi{' '}
                  <strong className="font-mono tabular-nums">
                    {metrics.untrackedEmptyCount.toLocaleString('id-ID')}
                  </strong>{' '}
                  baris belum berstatus baru di luar acuan awal saat ini. Setel ulang acuan jika ingin memasukkan baris baru ke target konversi.
                </span>
              </div>
              <button
                type="button"
                onClick={handleResetBaseline}
                disabled={isSavingBaseline}
                className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 font-semibold text-xs transition-colors cursor-pointer whitespace-nowrap shrink-0 self-start sm:self-auto"
              >
                Perbarui Acuan
              </button>
            </div>
          )}

          {/* 4-Column KPI Summary Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {/* 1. Total Data Aktif Penyiapan */}
            <div className="p-4 rounded-xl border border-slate-200 bg-white flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500">
                <span>Total Data Aktif Penyiapan</span>
                <Boxes size={15} className="text-slate-400 shrink-0" />
              </div>
              <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 font-mono tabular-nums">
                {metrics.totalAktif.toLocaleString('id-ID')}
              </div>
              <div className="text-[11px] text-slate-500 flex items-center flex-wrap gap-x-1.5 font-mono tabular-nums">
                <span className="text-emerald-700 font-semibold">
                  Ada: {metrics.liveAda.toLocaleString('id-ID')}
                </span>
                <span aria-hidden="true">·</span>
                <span className="text-rose-700 font-semibold">
                  Tidak: {metrics.liveTidak.toLocaleString('id-ID')}
                </span>
                <span aria-hidden="true">·</span>
                <span>Kosong: {metrics.liveBelumAda.toLocaleString('id-ID')}</span>
              </div>
            </div>

            {/* 2. Total Baris Belum Ada Status (Acuan Target vs Sisa) */}
            <div className="p-4 rounded-xl border border-slate-200 bg-white flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500">
                <span>Target Belum Ada Status</span>
                <Clock size={15} className="text-slate-400 shrink-0" />
              </div>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 font-mono tabular-nums">
                  {metrics.trackedFromEmptyTotal.toLocaleString('id-ID')}
                </span>
                <span className="text-xs font-medium text-slate-500">baris acuan</span>
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                Sisa belum berstatus:{' '}
                <strong className="text-slate-800">
                  {metrics.liveBelumAda.toLocaleString('id-ID')}
                </strong>{' '}
                ({formatPercent(metrics.pctLiveBelumAda)} dari total aktif)
              </div>
            </div>

            {/* 3. Pergerakan: Belum Ada Status -> Ada */}
            <div className="p-4 rounded-xl border border-emerald-200/90 bg-emerald-50/30 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-emerald-800">
                <span className="inline-flex items-center gap-1">
                  <span>Belum Status</span>
                  <ArrowRight size={12} />
                  <span>Ada</span>
                </span>
                <CheckCircle2 size={15} className="text-emerald-600 shrink-0" />
              </div>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-extrabold tracking-tight text-emerald-700 font-mono tabular-nums">
                  +{metrics.movedToAda.toLocaleString('id-ID')}
                </span>
                <span className="text-sm font-bold text-emerald-700 font-mono tabular-nums">
                  ({formatPercent(metrics.pctMovedToAda)})
                </span>
              </div>
              <div className="text-[11px] text-emerald-800/80 font-mono tabular-nums">
                Total berstatus Ada saat ini: {metrics.liveAda.toLocaleString('id-ID')} baris
              </div>
            </div>

            {/* 4. Pergerakan: Belum Ada Status -> Tidak */}
            <div className="p-4 rounded-xl border border-rose-200/90 bg-rose-50/30 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-rose-800">
                <span className="inline-flex items-center gap-1">
                  <span>Belum Status</span>
                  <ArrowRight size={12} />
                  <span>Tidak</span>
                </span>
                <XCircle size={15} className="text-rose-600 shrink-0" />
              </div>
              <div className="flex items-baseline gap-2">
                <span className="text-2xl sm:text-3xl font-extrabold tracking-tight text-rose-700 font-mono tabular-nums">
                  +{metrics.movedToTidak.toLocaleString('id-ID')}
                </span>
                <span className="text-sm font-bold text-rose-700 font-mono tabular-nums">
                  ({formatPercent(metrics.pctMovedToTidak)})
                </span>
              </div>
              <div className="text-[11px] text-rose-800/80 font-mono tabular-nums">
                Total berstatus Tidak saat ini: {metrics.liveTidak.toLocaleString('id-ID')} baris
              </div>
            </div>
          </div>

          {/* Focal Anchor: Stacked Movement Conversion Visual + Live Table Composition */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
            {/* Left (7 cols): Pergerakan dari Total Baris Belum Ada Status */}
            <div className="lg:col-span-7 p-4 sm:p-5 rounded-xl border border-slate-200 bg-white flex flex-col justify-between gap-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 m-0">
                    Pergerakan Konversi dari Baris Belum Ada Status
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5 m-0">
                    Persentase perubahan dari total{' '}
                    <span className="font-mono tabular-nums font-semibold text-slate-700">
                      {metrics.trackedFromEmptyTotal.toLocaleString('id-ID')}
                    </span>{' '}
                    baris yang awalnya belum berstatus menuju status akhir.
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-xl font-extrabold text-slate-900 font-mono tabular-nums">
                    {formatPercent(metrics.pctTotalMoved)}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                    {metrics.totalMoved.toLocaleString('id-ID')} terproses
                  </div>
                </div>
              </div>

              {/* Stacked Horizontal Movement Bar */}
              <div className="space-y-2.5">
                <div className="w-full h-5 rounded-lg bg-slate-100 border border-slate-200/80 overflow-hidden flex">
                  {metrics.pctMovedToAda > 0 && (
                    <div
                      style={{ width: `${metrics.pctMovedToAda}%` }}
                      className="h-full bg-emerald-600 transition-all duration-200"
                      title={`Berubah ke Ada: ${metrics.movedToAda.toLocaleString('id-ID')} (${formatPercent(metrics.pctMovedToAda)})`}
                    />
                  )}
                  {metrics.pctMovedToTidak > 0 && (
                    <div
                      style={{ width: `${metrics.pctMovedToTidak}%` }}
                      className="h-full bg-rose-600 transition-all duration-200"
                      title={`Berubah ke Tidak: ${metrics.movedToTidak.toLocaleString('id-ID')} (${formatPercent(metrics.pctMovedToTidak)})`}
                    />
                  )}
                  {metrics.pctMovedToLainnya > 0 && (
                    <div
                      style={{ width: `${metrics.pctMovedToLainnya}%` }}
                      className="h-full bg-amber-500 transition-all duration-200"
                      title={`Berubah ke Status Lain: ${metrics.movedToLainnya.toLocaleString('id-ID')} (${formatPercent(metrics.pctMovedToLainnya)})`}
                    />
                  )}
                </div>

                {/* Clean 4-column breakdown below bar (flat hairline rows, no nested card clutter) */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-xs">
                  <div>
                    <div className="text-slate-500 font-medium">Jadi Ada</div>
                    <div className="mt-0.5 font-bold text-emerald-700 font-mono tabular-nums">
                      {metrics.movedToAda.toLocaleString('id-ID')}{' '}
                      <span className="text-[11px] font-normal text-slate-500">
                        ({formatPercent(metrics.pctMovedToAda)})
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 font-medium">Jadi Tidak</div>
                    <div className="mt-0.5 font-bold text-rose-700 font-mono tabular-nums">
                      {metrics.movedToTidak.toLocaleString('id-ID')}{' '}
                      <span className="text-[11px] font-normal text-slate-500">
                        ({formatPercent(metrics.pctMovedToTidak)})
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 font-medium">Status Lain</div>
                    <div className="mt-0.5 font-bold text-amber-700 font-mono tabular-nums">
                      {metrics.movedToLainnya.toLocaleString('id-ID')}{' '}
                      <span className="text-[11px] font-normal text-slate-500">
                        ({formatPercent(metrics.pctMovedToLainnya)})
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 font-medium">Masih Kosong</div>
                    <div className="mt-0.5 font-bold text-slate-800 font-mono tabular-nums">
                      {metrics.stillBelumAdaFromBaseline.toLocaleString('id-ID')}{' '}
                      <span className="text-[11px] font-normal text-slate-500">
                        ({formatPercent(metrics.pctStillEmpty)})
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Right (5 cols): Komposisi Keseluruhan Data Aktif Penyiapan */}
            <div className="lg:col-span-5 p-4 sm:p-5 rounded-xl border border-slate-200 bg-white flex flex-col justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 m-0">
                  Komposisi Data Aktif Saat Ini
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 m-0">
                  Distribusi status dari seluruh{' '}
                  <span className="font-mono tabular-nums font-semibold text-slate-700">
                    {metrics.totalAktif.toLocaleString('id-ID')}
                  </span>{' '}
                  baris aktif di tabel Penyiapan.
                </p>
              </div>

              <div className="space-y-2.5">
                {/* Baris Ada */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-emerald-800">Status Ada</span>
                    <span className="font-mono tabular-nums text-slate-700 font-semibold">
                      {metrics.liveAda.toLocaleString('id-ID')} · {formatPercent(metrics.pctLiveAda)}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      style={{ width: `${metrics.pctLiveAda}%` }}
                      className="h-full bg-emerald-600 transition-all duration-200"
                    />
                  </div>
                </div>

                {/* Baris Tidak */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-rose-800">Status Tidak</span>
                    <span className="font-mono tabular-nums text-slate-700 font-semibold">
                      {metrics.liveTidak.toLocaleString('id-ID')} · {formatPercent(metrics.pctLiveTidak)}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      style={{ width: `${metrics.pctLiveTidak}%` }}
                      className="h-full bg-rose-600 transition-all duration-200"
                    />
                  </div>
                </div>

                {/* Baris Belum Ada Status */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-700">Belum Ada Status</span>
                    <span className="font-mono tabular-nums text-slate-700 font-semibold">
                      {metrics.liveBelumAda.toLocaleString('id-ID')} ·{' '}
                      {formatPercent(metrics.pctLiveBelumAda)}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      style={{ width: `${metrics.pctLiveBelumAda}%` }}
                      className="h-full bg-slate-500 transition-all duration-200"
                    />
                  </div>
                </div>

                {/* Baris Status Lainnya (Beda / Terkirim, dll.) */}
                {metrics.liveLainnya > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-amber-800">Beda / Status Lainnya</span>
                      <span className="font-mono tabular-nums text-slate-700 font-semibold">
                        {metrics.liveLainnya.toLocaleString('id-ID')} ·{' '}
                        {formatPercent(metrics.pctLiveLainnya)}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                      <div
                        style={{ width: `${metrics.pctLiveLainnya}%` }}
                        className="h-full bg-amber-500 transition-all duration-200"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Aggregated Summary Table by Group (Pure Aggregates — Zero Row History) */}
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 m-0">
                  Ringkasan Pergerakan per Kelompok Data Aktif
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 m-0">
                  Rekapitulasi total baris aktif dan konversi status tanpa riwayat aktivitas.
                </p>
              </div>

              <div className="flex items-center flex-wrap gap-2">
                {/* Segmented Group Switcher */}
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

                {/* Search Group */}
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
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Total Aktif</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Sisa Kosong</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-emerald-700">
                      Status Ada
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-rose-700">
                      Status Tidak
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-emerald-700">
                      Pindah → Ada
                    </th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap text-rose-700">
                      Pindah → Tidak
                    </th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Progres Target</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {groupedBreakdown.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-500">
                        Tidak ada kelompok data yang sesuai dengan pencarian "{groupSearch}".
                      </td>
                    </tr>
                  ) : (
                    groupedBreakdown.map((g) => {
                      const movedGroup = g.movedToAda + g.movedToTidak + g.movedToLainnya;
                      const pctGroup =
                        g.baselineEmptyCount > 0 ? (movedGroup / g.baselineEmptyCount) * 100 : 0;
                      const pctAdaGroup =
                        g.baselineEmptyCount > 0
                          ? (g.movedToAda / g.baselineEmptyCount) * 100
                          : 0;
                      const pctTidakGroup =
                        g.baselineEmptyCount > 0
                          ? (g.movedToTidak / g.baselineEmptyCount) * 100
                          : 0;

                      return (
                        <tr key={g.label} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-2.5 px-4 font-semibold text-slate-800 whitespace-nowrap max-w-[240px] truncate">
                            {g.label}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {g.totalAktif.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600">
                            {g.liveBelumAda.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-emerald-700">
                            {g.liveAda.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-rose-700">
                            {g.liveTidak.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700">
                            +{g.movedToAda.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-rose-700">
                            +{g.movedToTidak.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-2.5 min-w-[140px]">
                              <div className="w-20 h-2 rounded-full bg-slate-100 overflow-hidden flex shrink-0">
                                {pctAdaGroup > 0 && (
                                  <div
                                    style={{ width: `${pctAdaGroup}%` }}
                                    className="h-full bg-emerald-600"
                                  />
                                )}
                                {pctTidakGroup > 0 && (
                                  <div
                                    style={{ width: `${pctTidakGroup}%` }}
                                    className="h-full bg-rose-600"
                                  />
                                )}
                              </div>
                              <span className="font-mono tabular-nums font-semibold text-slate-800 w-12 text-right">
                                {g.baselineEmptyCount > 0 ? formatPercent(pctGroup) : '—'}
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

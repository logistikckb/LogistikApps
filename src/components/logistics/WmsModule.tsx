import React, { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue, startTransition } from 'react';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';
import {
  Boxes,
  Plus,
  Search,
  RefreshCw,
  Download,
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  MapPin,
  ArrowUpDown,
  X,
  Check,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  Copy,
  QrCode,
  RotateCcw,
  ArrowRightLeft,
  CheckSquare,
  ArrowUp,
  ArrowDown,
  Eye,
  EyeOff,
  Edit2,
  Trash2,
  ClipboardPaste,
  Database,
  Code,
  ScanLine
} from 'lucide-react';
import QRCode from 'qrcode';
import {
  supabase,
  isSupabaseConfigured,
  getCachedMasterBarangSync,
  getSharedMasterBarang,
  SUPABASE_TABLE_COLUMNS
} from '../../supabase';
import { useAuth } from '../../context/AuthContext';
import { useNotification } from '../../context/NotificationContext';
import { WmsItem, DataBarang } from '../../types';
import { getEdIsoDateString, normalizeToIsoDate, matchesRakLocation, isRakSearchQuery } from '../../utils/logisticsCalculations';
import { WmsLpnScannerModal, WmsLpnScanOutcome } from './wms/WmsLpnScannerModal';

const WMS_SCHEMA_SQL = `-- ==============================================================================
-- LOGISTIK PORTAL - SKRIP SQL EDITOR KHUSUS TABEL DATABASE MENU WMS (public.data_wms)
-- Duplikat 100% dari struktur tabel public.data_cek_fisik_pemusnahan
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = TIMEZONE('utc'::text, NOW());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS public.data_wms (
    id_wms VARCHAR(100) PRIMARY KEY NOT NULL,
    tujuan VARCHAR(255) DEFAULT 'WMS',
    item_code VARCHAR(100) NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    category VARCHAR(100) DEFAULT 'Finished Good',
    location VARCHAR(100) DEFAULT 'WH-WMS-01',
    location_type VARCHAR(50) DEFAULT 'Rack',
    first_qty NUMERIC(12,2) DEFAULT 0,
    last_qty NUMERIC(12,2) DEFAULT 0,
    uom VARCHAR(50) DEFAULT 'CTN',
    qty_convert NUMERIC(12,2) DEFAULT 0,
    uom_convert VARCHAR(50) DEFAULT 'PCS',
    lpn_serial_number VARCHAR(100),
    batch VARCHAR(100),
    vendor_batch VARCHAR(100),
    sloc VARCHAR(50) DEFAULT 'SL01',
    expired_date DATE,
    destination_code VARCHAR(100) DEFAULT 'DST-WMS',
    qc_code VARCHAR(50) DEFAULT 'QC-PASS',
    user_tally VARCHAR(100) DEFAULT 'Tally WMS',
    shelf_life VARCHAR(50) DEFAULT '24 Bulan',
    source VARCHAR(100) DEFAULT 'WMS',
    user_input VARCHAR(100) DEFAULT 'Operator',
    tanggal_update TIMESTAMPTZ DEFAULT TIMEZONE('utc'::text, NOW()),
    status TEXT DEFAULT 'Cek',
    note TEXT,
    created_at TIMESTAMPTZ DEFAULT TIMEZONE('utc'::text, NOW()) NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT TIMEZONE('utc'::text, NOW()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_data_wms_item_code ON public.data_wms(item_code);
CREATE INDEX IF NOT EXISTS idx_data_wms_status ON public.data_wms(status);
CREATE INDEX IF NOT EXISTS idx_data_wms_batch ON public.data_wms(batch);
CREATE INDEX IF NOT EXISTS idx_data_wms_location ON public.data_wms(location);
CREATE INDEX IF NOT EXISTS idx_data_wms_created_at ON public.data_wms(created_at DESC);

DROP TRIGGER IF EXISTS set_data_wms_updated_at ON public.data_wms;
CREATE TRIGGER set_data_wms_updated_at
    BEFORE UPDATE ON public.data_wms
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.data_wms TO anon, authenticated, service_role;

ALTER TABLE public.data_wms ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE pol record;
BEGIN
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'data_wms'
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.data_wms;', pol.policyname);
    END LOOP;
END $$;

CREATE POLICY "Allow anon and authenticated full access" ON public.data_wms
    FOR ALL TO anon, authenticated
    USING (true)
    WITH CHECK (true);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'data_wms'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.data_wms;
    END IF;
    ALTER TABLE public.data_wms REPLICA IDENTITY FULL;
EXCEPTION
    WHEN OTHERS THEN
        NULL;
END $$;`;

// Pilihan Tujuan Transfer Database Massal dari WMS
export interface WmsBulkDestinationOption {
  id: string;
  name: string;
  tableName: string;
  idPrefix: string;
  idField: string;
  defaultStatus: string;
  defaultTujuan: string;
  sourceStatusDefault: string;
  includeTanggalUpdate: boolean;
  description: string;
}

export const BULK_DESTINATIONS_WMS: WmsBulkDestinationOption[] = [
  {
    id: 'inventory',
    name: 'Inventory Gudang',
    tableName: 'data_inventory',
    idPrefix: 'INV-',
    idField: 'id_inventory',
    defaultStatus: 'Active',
    defaultTujuan: 'Inventory Gudang',
    sourceStatusDefault: 'Terkirim ke Inventory',
    includeTanggalUpdate: false,
    description: 'Tabel: public.data_inventory - Data stok aktif gudang'
  },
  {
    id: 'penyiapan',
    name: 'Penyiapan Outbound',
    tableName: 'data_penyiapan',
    idPrefix: 'PEN-',
    idField: 'id_penyiapan',
    defaultStatus: 'Oke',
    defaultTujuan: 'Penyiapan Outbound',
    sourceStatusDefault: 'Terkirim ke Penyiapan',
    includeTanggalUpdate: true,
    description: 'Tabel: public.data_penyiapan - Staging penyiapan barang keluar'
  },
  {
    id: 'cek_fisik_pemusnahan',
    name: 'Cek Fisik Pemusnahan',
    tableName: 'data_cek_fisik_pemusnahan',
    idPrefix: 'CKF-',
    idField: 'id_cek_fisik',
    defaultStatus: 'Cek',
    defaultTujuan: 'Check Fisik Pemusnahan',
    sourceStatusDefault: 'Terkirim ke Cek Fisik',
    includeTanggalUpdate: true,
    description: 'Tabel: public.data_cek_fisik_pemusnahan - Staging check fisik pemusnahan'
  },
  {
    id: 'pemusnahan_final',
    name: 'Pemusnahan Final (Disposal)',
    tableName: 'data_pemusnahan',
    idPrefix: 'PMS-',
    idField: 'id_pemusnahan',
    defaultStatus: '',
    defaultTujuan: 'Pemusnahan Limbah Terkontrol',
    sourceStatusDefault: 'Terkirim ke Pemusnahan',
    includeTanggalUpdate: true,
    description: 'Tabel: public.data_pemusnahan - Karantina limbah / scrap / expired barang'
  }
];

const WMS_ROWS_PER_PAGE_KEY = 'wms_rows_per_page';
const WMS_FIRST_BATCH_SIZE = 250;
const WMS_BG_BATCH_SIZE = 1000;
const WMS_MEMORY_CACHE_TTL_MS = 2 * 60 * 1000;
const WMS_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

let memoryWmsCache: WmsItem[] | null = null;
let memoryWmsCacheTimestamp = 0;

interface WmsTableRowProps {
  item: WmsItem;
  isSelected: boolean;
  showLocationColumn: boolean;
  showLpnColumn: boolean;
  onToggleSelect: (id: string) => void;
  onUpdateStatus: (id: string, newStatus: string) => void;
  onLocationDoubleClick: (loc: string | undefined | null) => void;
  onOpenQrModal: (item: WmsItem) => void;
  onOpenDetail: (item: WmsItem) => void;
  onOpenEdit: (item: WmsItem) => void;
  onOpenDelete: (item: WmsItem) => void;
}

const WmsTableRow = React.memo(function WmsTableRow({
  item,
  isSelected,
  showLocationColumn,
  showLpnColumn,
  onToggleSelect,
  onUpdateStatus,
  onLocationDoubleClick,
  onOpenQrModal,
  onOpenDetail,
  onOpenEdit,
  onOpenDelete
}: WmsTableRowProps) {
  const isScanned = item.status === 'Ada';
  const normalizedStatus =
    item.status === 'Ada'
      ? 'Ada'
      : item.status === 'Beda'
      ? 'Beda'
      : item.status === 'Tidak'
      ? 'Tidak'
      : 'Cek';
  const lpnTrimmed = item.lpn_serial_number?.trim() || '';
  const hasLpn = Boolean(lpnTrimmed && lpnTrimmed !== '-');

  return (
    <tr
      className={`transition-colors ${
        isSelected
          ? 'bg-cyan-50/40 hover:bg-cyan-50/60'
          : isScanned
          ? 'bg-emerald-50/35 hover:bg-emerald-50/60'
          : 'hover:bg-slate-50/80'
      }`}
    >
      {/* Checkbox */}
      <td className="px-2 py-1 text-center">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onToggleSelect(item.id_wms)}
          className="rounded text-cyan-600 focus:ring-cyan-500 cursor-pointer"
        />
      </td>

      {/* 1. STATUS (Dropdown: Cek, Ada, Beda, Tidak) */}
      <td className="px-2.5 py-1 whitespace-nowrap">
        <select
          value={normalizedStatus}
          onChange={e => onUpdateStatus(item.id_wms, e.target.value)}
          className={`px-2 py-0.5 rounded text-xs font-bold border transition-colors cursor-pointer focus:outline-none focus:ring-1.5 focus:ring-cyan-500 shadow-2xs ${
            normalizedStatus === 'Ada'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100'
              : normalizedStatus === 'Beda'
              ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
              : normalizedStatus === 'Tidak'
              ? 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100'
              : 'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200'
          }`}
        >
          <option value="Cek">Cek</option>
          <option value="Ada">Ada</option>
          <option value="Beda">Beda</option>
          <option value="Tidak">Tidak</option>
        </select>
      </td>

      {/* 2. LOCATION (Double-click to filter) */}
      {showLocationColumn && (
        <td
          onDoubleClick={() => onLocationDoubleClick(item.location)}
          className="px-2.5 py-1 text-slate-700 whitespace-nowrap font-medium cursor-pointer hover:bg-cyan-50/80 hover:text-cyan-800 hover:font-bold transition-colors select-none group/loc"
          title="Double-klik untuk filter otomatis lokasi ini"
        >
          <div className="inline-flex items-center gap-1">
            <MapPin size={11} className="text-slate-400 group-hover/loc:text-cyan-600 transition-colors" />
            <span>{item.location || '-'}</span>
          </div>
        </td>
      )}

      {/* 3. ITEM NAME */}
      <td className="px-2.5 py-1 text-slate-900 font-semibold max-w-xs truncate" title={item.item_name}>
        {item.item_name}
      </td>

      {/* 4. LAST QTY */}
      <td className="px-2.5 py-1 text-right font-mono tabular-nums font-bold text-cyan-700 whitespace-nowrap">
        {item.last_qty ?? 0}
      </td>

      {/* 5. QTY CONVERT */}
      <td className="px-2.5 py-1 text-right font-mono tabular-nums font-bold text-slate-700 whitespace-nowrap">
        {item.qty_convert ?? 0}{' '}
        <span className="text-[10px] font-normal text-slate-500">{item.uom_convert || 'PCS'}</span>
      </td>

      {/* SN / LPN (Klik untuk tampilkan QR Code & tandai Sudah Scan -> Status Ada) */}
      {showLpnColumn && (
        <td className="px-2.5 py-1 font-mono text-slate-700 whitespace-nowrap">
          {hasLpn ? (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
                onOpenQrModal(item);
              }}
              title={
                isScanned
                  ? `Sudah discan (Status: Ada) — Klik untuk lihat ulang QR Code: ${lpnTrimmed}`
                  : `Belum discan — Klik untuk tampilkan QR Code & ubah status ke Ada: ${lpnTrimmed}`
              }
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded font-semibold border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 ${
                isScanned
                  ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-300 focus-visible:ring-emerald-500'
                  : 'bg-slate-100 hover:bg-cyan-50 text-slate-800 hover:text-cyan-800 border-slate-200 hover:border-cyan-300 focus-visible:ring-cyan-500'
              }`}
            >
              {isScanned ? (
                <CheckCircle2 size={12} className="text-emerald-600 shrink-0" />
              ) : (
                <QrCode size={12} className="text-slate-500 shrink-0" />
              )}
              <span>{lpnTrimmed}</span>
              {isScanned && (
                <span className="font-sans text-[10px] font-bold text-emerald-700 pl-1.5 ml-0.5 border-l border-emerald-300">
                  Sudah Scan
                </span>
              )}
            </button>
          ) : (
            <span className="text-slate-400">-</span>
          )}
        </td>
      )}

      {/* 6. BATCH */}
      <td className="px-2.5 py-1 font-mono tabular-nums text-slate-700 whitespace-nowrap">{item.batch || '-'}</td>

      {/* 7. EXPIRED DATE */}
      <td className="px-2.5 py-1 font-mono tabular-nums text-slate-600 whitespace-nowrap">{item.expired_date || '-'}</td>

      {/* 8. NOTE */}
      <td className="px-2.5 py-1 text-slate-600 max-w-xs truncate" title={item.note || '-'}>
        {item.note || '-'}
      </td>

      {/* 9. TUJUAN */}
      <td className="px-2.5 py-1 text-slate-600 whitespace-nowrap">{item.tujuan || 'WMS'}</td>

      {/* AKSI */}
      <td className="px-2 py-1 text-center whitespace-nowrap">
        <div className="flex items-center justify-center gap-1">
          <button
            type="button"
            onClick={() => onOpenDetail(item)}
            className="p-1 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded transition-colors cursor-pointer"
            title="Detail"
          >
            <Eye size={13} />
          </button>
          <button
            type="button"
            onClick={() => onOpenEdit(item)}
            className="p-1 text-blue-600 hover:text-blue-800 hover:bg-blue-50 rounded transition-colors cursor-pointer"
            title="Edit"
          >
            <Edit2 size={13} />
          </button>
          <button
            type="button"
            onClick={() => onOpenDelete(item)}
            className="p-1 text-red-600 hover:text-red-800 hover:bg-red-50 rounded transition-colors cursor-pointer"
            title="Hapus Data WMS"
          >
            <Trash2 size={13} />
          </button>
        </div>
      </td>
    </tr>
  );
});

interface WmsModuleProps {
  onDataTransferred?: () => void;
}

export function WmsModule({ onDataTransferred }: WmsModuleProps) {
  const { currentUser, isAdmin } = useAuth();
  const { showToast, showConfirm } = useNotification();
  const isSuperAdmin = isAdmin || currentUser?.role === 'Admin';

  // Primary Data State (Restore instant from in-memory session cache if available)
  const [wmsList, setWmsList] = useState<WmsItem[]>(() => memoryWmsCache ?? []);
  const [barangList, setBarangList] = useState<DataBarang[]>(() => getCachedMasterBarangSync<DataBarang>());
  const [isLoading, setIsLoading] = useState(() => !(memoryWmsCache && memoryWmsCache.length > 0));
  const [isBackgroundSyncing, setIsBackgroundSyncing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastSupabaseError, setLastSupabaseError] = useState<string | null>(null);
  const [showSqlModal, setShowSqlModal] = useState(false);
  const [sqlCopied, setSqlCopied] = useState(false);
  const fetchRunIdRef = useRef(0);
  const wmsListLengthRef = useRef(wmsList.length);
  wmsListLengthRef.current = wmsList.length;
  const lastSilentSyncAtRef = useRef(0);
  const recentlyDeletedAtRef = useRef<Map<string, number>>(new Map());

  // Search & Filter State
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [tujuanFilter, setTujuanFilter] = useState<string>('ALL');
  const [locationFilter, setLocationFilter] = useState<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const deferredLocationFilter = useDeferredValue(locationFilter);
  const [showLocationColumn, setShowLocationColumn] = useState<boolean>(true);
  const [showLpnColumn, setShowLpnColumn] = useState<boolean>(true);
  const locationInputRef = useRef<HTMLInputElement>(null);
  const [sortField, setSortField] = useState<keyof WmsItem>('location');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Multi-Selection State
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showBulkTransferModal, setShowBulkTransferModal] = useState(false);
  const [selectedDestination, setSelectedDestination] = useState<string>('inventory');
  const [bulkSourceAction, setBulkSourceAction] = useState<'update_status' | 'delete' | 'keep'>('update_status');
  const [bulkSourceStatus, setBulkSourceStatus] = useState<string>('Cek');
  const [bulkTransferNote, setBulkTransferNote] = useState<string>('');
  const [isBulkTransferring, setIsBulkTransferring] = useState(false);

  // Bulk Status Update Modal State
  const [showBulkStatusModal, setShowBulkStatusModal] = useState(false);
  const [bulkStatusInput, setBulkStatusInput] = useState<string>('Cek');
  const [isUpdatingBulkStatus, setIsUpdatingBulkStatus] = useState(false);

  // Pagination & Display (Default 50 rows for fast rendering on older devices, persisted per device)
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState<number | 'ALL'>(() => {
    try {
      const saved = localStorage.getItem(WMS_ROWS_PER_PAGE_KEY);
      if (saved === 'ALL') return 'ALL';
      if (saved && !isNaN(Number(saved)) && Number(saved) > 0) return Number(saved);
    } catch {}
    return 50;
  });

  // Modals
  const [showFormModal, setShowFormModal] = useState(false);
  const [showDetailModal, setShowDetailModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [isDeletingSingle, setIsDeletingSingle] = useState(false);
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState<{
    isDeleting: boolean;
    current: number;
    total: number;
    percentage: number;
  }>({ isDeleting: false, current: 0, total: 0, percentage: 0 });
  const [showExcelModal, setShowExcelModal] = useState(false);
  const [showLpnScannerModal, setShowLpnScannerModal] = useState(false);

  // Selected & Form Data
  const [selectedItem, setSelectedItem] = useState<WmsItem | null>(null);
  const [isEditMode, setIsEditMode] = useState(false);
  const [formData, setFormData] = useState<Partial<WmsItem>>({});

  // Quick QR Code Modal State (when clicking SN / LPN cell in table)
  const [qrModalItem, setQrModalItem] = useState<WmsItem | null>(null);
  const [qrModalDataUrl, setQrModalDataUrl] = useState<string>('');
  const [isGeneratingQr, setIsGeneratingQr] = useState<boolean>(false);
  const [qrModalError, setQrModalError] = useState<string | null>(null);
  const [qrCopied, setQrCopied] = useState<boolean>(false);
  const [qrModalWasAlreadyScanned, setQrModalWasAlreadyScanned] = useState<boolean>(false);
  const [qrModalPrevStatus, setQrModalPrevStatus] = useState<string>('Cek');
  const qrCopyTimeoutRef = useRef<number | null>(null);
  const realtimeChannelRef = useRef<any>(null);

  // Autocomplete Master Barang
  const [barangSearchText, setBarangSearchText] = useState('');
  const [isBarangDropdownOpen, setIsBarangDropdownOpen] = useState(false);
  const barangSearchContainerRef = useRef<HTMLDivElement>(null);

  // Excel Import States
  const [parsedExcelRows, setParsedExcelRows] = useState<WmsItem[]>([]);
  const [excelFileName, setExcelFileName] = useState('');
  const [excelUploadTujuan, setExcelUploadTujuan] = useState('');
  const [isProcessingExcel, setIsProcessingExcel] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    isUploading: boolean;
    current: number;
    total: number;
    percentage: number;
    statusText: string;
  }>({
    isUploading: false,
    current: 0,
    total: 0,
    percentage: 0,
    statusText: ''
  });
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Copy-Paste from Excel State
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pastedRawText, setPastedRawText] = useState('');
  const [pastedRows, setPastedRows] = useState<WmsItem[]>([]);
  const [previewColumnView, setPreviewColumnView] = useState<'all_db' | 'compact'>('all_db');
  const [pasteDefaultTujuan, setPasteDefaultTujuan] = useState<string>('');
  const [isSavingPastedRows, setIsSavingPastedRows] = useState(false);
  const [pasteSaveProgress, setPasteSaveProgress] = useState<{
    current: number;
    total: number;
    percentage: number;
    statusText: string;
  }>({
    current: 0,
    total: 0,
    percentage: 0,
    statusText: ''
  });

  // Close Master Barang autocomplete dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (barangSearchContainerRef.current && !barangSearchContainerRef.current.contains(e.target as Node)) {
        setIsBarangDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Generate high-contrast QR Code when user clicks SN / LPN cell in table
  useEffect(() => {
    const rawVal = qrModalItem?.lpn_serial_number?.trim();
    if (!qrModalItem || !rawVal || rawVal === '-') {
      setQrModalDataUrl('');
      setIsGeneratingQr(false);
      setQrModalError(null);
      return;
    }

    let isCancelled = false;
    setIsGeneratingQr(true);
    setQrModalError(null);

    QRCode.toDataURL(rawVal, {
      width: 512,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' }
    })
      .then((url: string) => {
        if (!isCancelled) {
          setQrModalDataUrl(url);
          setIsGeneratingQr(false);
        }
      })
      .catch((err: any) => {
        console.warn('Gagal membuat QR Code SN / LPN:', err);
        if (!isCancelled) {
          setQrModalDataUrl('');
          setQrModalError('Gagal menghasilkan gambar QR Code untuk kode ini.');
          setIsGeneratingQr(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [qrModalItem]);

  // Close QR modal on Escape key press & clean up copy timer
  useEffect(() => {
    if (!qrModalItem) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setQrModalItem(null);
        setQrCopied(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [qrModalItem]);

  useEffect(() => {
    return () => {
      if (qrCopyTimeoutRef.current !== null) {
        window.clearTimeout(qrCopyTimeoutRef.current);
      }
    };
  }, []);

  const handleCloseQrModal = useCallback(() => {
    setQrModalItem(null);
    setQrCopied(false);
    setQrModalWasAlreadyScanned(false);
  }, []);

  const handleCopyQrLpn = useCallback(async () => {
    const rawVal = qrModalItem?.lpn_serial_number?.trim();
    if (!rawVal) return;

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(rawVal);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = rawVal;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setQrCopied(true);
      if (qrCopyTimeoutRef.current !== null) {
        window.clearTimeout(qrCopyTimeoutRef.current);
      }
      qrCopyTimeoutRef.current = window.setTimeout(() => {
        setQrCopied(false);
      }, 2000);
      showToast('SN / LPN Disalin', `Kode "${rawVal}" berhasil disalin ke clipboard`, 'success');
    } catch {
      showToast('Gagal Menyalin', 'Browser tidak mengizinkan akses clipboard secara otomatis.', 'warning');
    }
  }, [qrModalItem, showToast]);

  const handleDownloadQrPng = useCallback(() => {
    const rawVal = qrModalItem?.lpn_serial_number?.trim();
    if (!rawVal || !qrModalDataUrl) return;

    const safeFileName = rawVal.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'SN_LPN';
    const link = document.createElement('a');
    link.href = qrModalDataUrl;
    link.download = `QR_${safeFileName}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('QR Code Diunduh', `File QR_${safeFileName}.png berhasil diunduh`, 'success');
  }, [qrModalItem, qrModalDataUrl, showToast]);

  const handleCopySqlSchema = async () => {
    try {
      await navigator.clipboard.writeText(WMS_SCHEMA_SQL);
      setSqlCopied(true);
      setTimeout(() => setSqlCopied(false), 2000);
      showToast('Skrip SQL Disalin', 'Silakan paste dan Run di SQL Editor Supabase', 'success');
    } catch {
      showToast('Gagal Menyalin', 'Silakan salin skrip SQL secara manual dari kotak teks', 'warning');
    }
  };

  // Load Master Barang Cache from shared RAM / localStorage
  const loadMasterBarangLocally = useCallback(() => {
    return getCachedMasterBarangSync<DataBarang>();
  }, []);

  // Sync in-memory session cache whenever wmsList changes (including when all rows are deleted)
  useEffect(() => {
    if (!isLoading && !isBackgroundSyncing) {
      memoryWmsCache = wmsList;
      memoryWmsCacheTimestamp = Date.now();
    }
  }, [wmsList, isLoading, isBackgroundSyncing]);

  // Persist rowsPerPage preference per device
  useEffect(() => {
    try {
      localStorage.setItem(WMS_ROWS_PER_PAGE_KEY, String(rowsPerPage));
    } catch {}
  }, [rowsPerPage]);

  // Fetch Master Data Barang (only when idle or when user opens form/import)
  const fetchMasterData = useCallback(async () => {
    const local = loadMasterBarangLocally();
    if (local.length > 0) setBarangList(local);
    if (!isSupabaseConfigured) return;
    try {
      const resBarangData = await getSharedMasterBarang<DataBarang>();
      if (resBarangData && resBarangData.length > 0) {
        setBarangList(resBarangData);
      }
    } catch (err) {
      console.warn('Error fetching master barang:', err);
    }
  }, [loadMasterBarangLocally]);

  // Progressive Two-Stage Fetch from Supabase data_wms:
  // Stage 1 loads initial batch quickly so table renders immediately on old devices;
  // Stage 2 streams remaining rows in background via startTransition.
  const fetchWmsData = useCallback(async (options?: { forceFresh?: boolean; silent?: boolean }) => {
    const runId = ++fetchRunIdRef.current;
    const fetchStartedAt = Date.now();
    const filterOutLocallyDeleted = (rows: WmsItem[]) => {
      const delMap = recentlyDeletedAtRef.current;
      if (delMap.size === 0) return rows;
      const now = Date.now();
      for (const [id, ts] of delMap.entries()) {
        if (now - ts > 60000) delMap.delete(id);
      }
      if (delMap.size === 0) return rows;
      return rows.filter(r => {
        const deletedTs = delMap.get(r.id_wms);
        return deletedTs === undefined || deletedTs < fetchStartedAt;
      });
    };

    const hasWarmCache = Boolean(memoryWmsCache && memoryWmsCache.length > 0);
    const hasRenderedData = wmsListLengthRef.current > 0 || hasWarmCache;
    const cacheIsFresh = hasWarmCache && Date.now() - memoryWmsCacheTimestamp < WMS_MEMORY_CACHE_TTL_MS;

    if (options?.silent && hasRenderedData) {
      setIsLoading(false);
    } else if (hasWarmCache && !options?.forceFresh) {
      setIsLoading(false);
      if (cacheIsFresh) {
        setIsBackgroundSyncing(true);
      }
    } else if (!hasWarmCache) {
      setIsLoading(true);
    }
    setLastSupabaseError(null);

    if (!isSupabaseConfigured) {
      setIsLoading(false);
      setIsRefreshing(false);
      setIsBackgroundSyncing(false);
      return;
    }

    try {
      // Stage 1: Fetch initial batch ordered by location asc so page 1 matches default view immediately
      const { data: firstBatch, error: firstErr } = await supabase
        .from('data_wms')
        .select(SUPABASE_TABLE_COLUMNS.data_wms)
        .order('location', { ascending: true })
        .order('id_wms', { ascending: true })
        .range(0, WMS_FIRST_BATCH_SIZE - 1);

      if (runId !== fetchRunIdRef.current) return;

      if (firstErr) {
        throw firstErr;
      }

      const initialRows = (firstBatch || []) as WmsItem[];
      if (initialRows.length < WMS_FIRST_BATCH_SIZE) {
        // Total data fits in a single fast batch
        const safeInitial = filterOutLocallyDeleted(initialRows);
        setWmsList(safeInitial);
        memoryWmsCache = safeInitial;
        memoryWmsCacheTimestamp = Date.now();
        lastSilentSyncAtRef.current = Date.now();
        setIsLoading(false);
        setIsRefreshing(false);
        setIsBackgroundSyncing(false);
        return;
      }

      // Show initial batch right away on cold open/manual force refresh; keep existing list during silent background sync
      if (!options?.silent && (!hasWarmCache || options?.forceFresh)) {
        setWmsList(filterOutLocallyDeleted(initialRows));
      }
      setIsLoading(false);
      setIsBackgroundSyncing(true);

      // Stage 2: Load remaining batches in background without blocking main thread
      const collectedMap = new Map<string, WmsItem>();
      for (let i = 0; i < initialRows.length; i++) {
        collectedMap.set(initialRows[i].id_wms, initialRows[i]);
      }

      let offset = WMS_FIRST_BATCH_SIZE;
      let hasMore = true;

      while (hasMore) {
        if (runId !== fetchRunIdRef.current) return;

        const { data: nextBatch, error: nextErr } = await supabase
          .from('data_wms')
          .select(SUPABASE_TABLE_COLUMNS.data_wms)
          .order('location', { ascending: true })
          .order('id_wms', { ascending: true })
          .range(offset, offset + WMS_BG_BATCH_SIZE - 1);

        if (runId !== fetchRunIdRef.current) return;

        if (nextErr) {
          console.warn(`[WMS Stage 2 Fetch] Error offset ${offset}:`, nextErr);
          break;
        }

        const rows = (nextBatch || []) as WmsItem[];
        if (rows.length === 0) {
          hasMore = false;
          break;
        }

        for (let i = 0; i < rows.length; i++) {
          collectedMap.set(rows[i].id_wms, rows[i]);
        }

        if (rows.length < WMS_BG_BATCH_SIZE) {
          hasMore = false;
        } else {
          offset += WMS_BG_BATCH_SIZE;
          // Incremental update during very large multi-thousand row loads
          const snapshot = filterOutLocallyDeleted(Array.from(collectedMap.values()));
          startTransition(() => {
            if (runId === fetchRunIdRef.current) {
              setWmsList(snapshot);
            }
          });
        }
      }

      if (runId !== fetchRunIdRef.current) return;
      const finalRows = filterOutLocallyDeleted(Array.from(collectedMap.values()));
      memoryWmsCache = finalRows;
      memoryWmsCacheTimestamp = Date.now();
      lastSilentSyncAtRef.current = Date.now();
      startTransition(() => {
        if (runId === fetchRunIdRef.current) {
          setWmsList(finalRows);
        }
      });
    } catch (err: any) {
      if (runId !== fetchRunIdRef.current) return;
      console.error('Error fetching data_wms:', err);
      if (err?.message?.includes('does not exist') || err?.code === '42P01') {
        setLastSupabaseError(
          'Tabel public.data_wms belum dibuat di database Supabase. Klik tombol "SQL Editor" untuk menyalin dan menjalankan skrip pembuatannya.'
        );
      } else {
        setLastSupabaseError(err?.message || 'Gagal terhubung ke tabel data_wms');
      }
    } finally {
      if (runId === fetchRunIdRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
        setIsBackgroundSyncing(false);
      }
    }
  }, []);

  // Initial Load, Realtime Sync (Postgres CDC + Broadcast) & Resume Sync on Tab/Device Wake
  useEffect(() => {
    try {
      localStorage.removeItem('wms_cache_v1');
    } catch {}
    fetchWmsData();

    // Defer master barang network sync so it doesn't compete with initial WMS table render
    const masterTimer = window.setTimeout(() => {
      fetchMasterData();
    }, 1200);

    const triggerSilentSyncIfStale = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastSilentSyncAtRef.current < 8000) return;
      lastSilentSyncAtRef.current = Date.now();
      fetchWmsData({ silent: true });
    };

    window.addEventListener('focus', triggerSilentSyncIfStale);
    window.addEventListener('online', triggerSilentSyncIfStale);
    document.addEventListener('visibilitychange', triggerSilentSyncIfStale);

    let channel: any = null;
    if (isSupabaseConfigured) {
      channel = supabase
        .channel('wms_realtime', {
          config: { broadcast: { self: false } }
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'data_wms' }, (payload) => {
          if (payload.eventType === 'INSERT') {
            const newItem = payload.new as WmsItem;
            if (newItem?.id_wms) {
              recentlyDeletedAtRef.current.delete(newItem.id_wms);
              setWmsList(prev => [newItem, ...prev.filter(i => i.id_wms !== newItem.id_wms)]);
            }
          } else if (payload.eventType === 'UPDATE') {
            const updatedItem = payload.new as WmsItem;
            if (updatedItem?.id_wms) {
              recentlyDeletedAtRef.current.delete(updatedItem.id_wms);
              setWmsList(prev => prev.map(i => (i.id_wms === updatedItem.id_wms ? updatedItem : i)));
            }
          } else if (payload.eventType === 'DELETE') {
            const deletedId = (payload.old as any)?.id_wms;
            if (deletedId) {
              recentlyDeletedAtRef.current.set(deletedId, Date.now());
              setWmsList(prev => prev.filter(i => i.id_wms !== deletedId));
              setSelectedIds(prev => prev.filter(id => id !== deletedId));
              if (memoryWmsCache) {
                memoryWmsCache = memoryWmsCache.filter(i => i.id_wms !== deletedId);
              }
            } else {
              // Fallback bila payload.old tidak menyertakan id_wms
              fetchWmsData({ silent: true });
            }
          }
        })
        .on('broadcast', { event: 'status_sync' }, ({ payload }) => {
          if (!payload || !Array.isArray(payload.ids) || !payload.status) return;
          const idSet = new Set<string>(payload.ids);
          const updatedAt = payload.updated_at || new Date().toISOString();
          setWmsList(prev =>
            prev.map(i =>
              idSet.has(i.id_wms)
                ? { ...i, status: payload.status, tanggal_update: updatedAt, updated_at: updatedAt }
                : i
            )
          );
        })
        .on('broadcast', { event: 'delete_sync' }, ({ payload }) => {
          if (!payload || !Array.isArray(payload.ids) || payload.ids.length === 0) return;
          const idSet = new Set<string>(payload.ids);
          const now = Date.now();
          payload.ids.forEach((id: string) => recentlyDeletedAtRef.current.set(id, now));
          setWmsList(prev => prev.filter(i => !idSet.has(i.id_wms)));
          setSelectedIds(prev => prev.filter(id => !idSet.has(id)));
          if (memoryWmsCache) {
            memoryWmsCache = memoryWmsCache.filter(i => !idSet.has(i.id_wms));
          }
        })
        .subscribe();

      realtimeChannelRef.current = channel;
    }

    return () => {
      fetchRunIdRef.current++;
      window.clearTimeout(masterTimer);
      window.removeEventListener('focus', triggerSilentSyncIfStale);
      window.removeEventListener('online', triggerSilentSyncIfStale);
      document.removeEventListener('visibilitychange', triggerSilentSyncIfStale);
      if (channel) {
        realtimeChannelRef.current = null;
        supabase.removeChannel(channel);
      }
    };
  }, [fetchMasterData, fetchWmsData]);

  // Unique Filter Options
  const uniqueStatuses = useMemo(() => {
    return ['Cek', 'Ada', 'Beda', 'Tidak'];
  }, []);

  const uniqueLocations = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < wmsList.length; i++) {
      const loc = wmsList[i].location;
      if (loc && loc.trim() !== '' && loc !== '-') {
        set.add(loc.trim());
      }
    }
    return Array.from(set).sort(WMS_COLLATOR.compare);
  }, [wmsList]);

  const locationSuggestions = useMemo(() => {
    const q = deferredLocationFilter.trim().toLowerCase();
    if (!q) return uniqueLocations.slice(0, 50);
    const matched: string[] = [];
    for (let i = 0; i < uniqueLocations.length && matched.length < 50; i++) {
      if (uniqueLocations[i].toLowerCase().includes(q)) {
        matched.push(uniqueLocations[i]);
      }
    }
    return matched;
  }, [uniqueLocations, deferredLocationFilter]);

  const isLocationFiltered = Boolean(deferredLocationFilter.trim() && deferredLocationFilter.trim().toUpperCase() !== 'ALL');

  const uniqueTujuanList = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < wmsList.length; i++) {
      const tj = wmsList[i].tujuan;
      if (tj && tj !== '-') set.add(tj.trim());
    }
    return Array.from(set).sort(WMS_COLLATOR.compare);
  }, [wmsList]);

  // Filtered list (separated from sort so sort changes don't re-run filters)
  const filteredOnlyWms = useMemo(() => {
    const hasSearch = Boolean(deferredSearchQuery.trim());
    const rawQ = deferredSearchQuery.trim();
    const q = rawQ.toLowerCase();
    const isRakQ = hasSearch ? isRakSearchQuery(rawQ) : false;
    const statusTarget = statusFilter.toLowerCase();
    const tujuanTarget = tujuanFilter.toLowerCase();

    return wmsList.filter(item => {
      if (statusFilter !== 'ALL') {
        const st = (item.status || '').trim();
        const normSt = st === 'Ada' ? 'Ada' : st === 'Beda' ? 'Beda' : st === 'Tidak' ? 'Tidak' : 'Cek';
        if (normSt.toLowerCase() !== statusTarget) return false;
      }
      if (tujuanFilter !== 'ALL' && (item.tujuan || '').toLowerCase() !== tujuanTarget) return false;
      if (isLocationFiltered) {
        if (!matchesRakLocation(item.location, deferredLocationFilter)) return false;
      }

      if (hasSearch) {
        const matchLoc = matchesRakLocation(item.location, rawQ);
        if (isRakQ) {
          const strOther = `${item.id_wms} ${item.item_code} ${item.batch} ${item.lpn_serial_number}`.toLowerCase();
          if (!matchLoc && !strOther.includes(q)) return false;
        } else {
          const str = `${item.id_wms} ${item.item_code} ${item.item_name} ${item.batch} ${item.lpn_serial_number} ${item.status} ${item.tujuan} ${item.note}`.toLowerCase();
          if (!str.includes(q) && !matchLoc) return false;
        }
      }
      return true;
    });
  }, [wmsList, statusFilter, tujuanFilter, deferredLocationFilter, deferredSearchQuery, isLocationFiltered]);

  // Sorted list using pre-built Intl.Collator (dramatically faster than inline localeCompare on old devices)
  const filteredWms = useMemo(() => {
    if (!sortField || sortField === 'status') return filteredOnlyWms;
    const copy = [...filteredOnlyWms];
    copy.sort((a, b) => {
      const valA = a[sortField] ?? '';
      const valB = b[sortField] ?? '';
      if (typeof valA === 'number' && typeof valB === 'number') {
        return sortOrder === 'asc' ? valA - valB : valB - valA;
      }
      const cmp = WMS_COLLATOR.compare(String(valA), String(valB));
      return sortOrder === 'asc' ? cmp : -cmp;
    });
    return copy;
  }, [filteredOnlyWms, sortField, sortOrder]);

  const handleSortColumn = useCallback((field: keyof WmsItem) => {
    if (field === 'status') return;
    setSortField(prevField => {
      if (prevField === field) {
        setSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
        return prevField;
      }
      setSortOrder('asc');
      return field;
    });
    setCurrentPage(1);
  }, []);

  // Double-click pada cell lokasi untuk otomatis memfilter lokasi
  const handleLocationDoubleClick = useCallback((loc: string | undefined | null) => {
    if (!loc || loc === '-' || !loc.trim()) return;
    const cleanLoc = loc.trim();
    setLocationFilter(cleanLoc);
    setCurrentPage(1);
    if (locationInputRef.current) {
      locationInputRef.current.focus();
      locationInputRef.current.select();
    }
    showToast('Filter Lokasi', `Lokasi difilter: "${cleanLoc}"`, 'info');
  }, [showToast]);

  // Pagination & Page Clamping
  const totalPages = rowsPerPage === 'ALL' ? 1 : Math.max(1, Math.ceil(filteredWms.length / (rowsPerPage as number)));
  const safeCurrentPage = Math.min(currentPage, totalPages);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const paginatedList = useMemo(() => {
    if (rowsPerPage === 'ALL') return filteredWms;
    const start = (safeCurrentPage - 1) * rowsPerPage;
    return filteredWms.slice(start, start + rowsPerPage);
  }, [filteredWms, safeCurrentPage, rowsPerPage]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const isAllCurrentPageSelected = useMemo(
    () => paginatedList.length > 0 && paginatedList.every(i => selectedIdSet.has(i.id_wms)),
    [paginatedList, selectedIdSet]
  );

  // Selection handlers
  const handleSelectAllCurrentPage = useCallback(() => {
    const pageIds = paginatedList.map(item => item.id_wms);
    if (isAllCurrentPageSelected) {
      const pageSet = new Set(pageIds);
      setSelectedIds(prev => prev.filter(id => !pageSet.has(id)));
    } else {
      setSelectedIds(prev => Array.from(new Set([...prev, ...pageIds])));
    }
  }, [paginatedList, isAllCurrentPageSelected]);

  const handleSelectAllFiltered = useCallback(() => {
    const allIds = filteredWms.map(item => item.id_wms);
    setSelectedIds(allIds);
    showToast('Semua Dipilih', `${allIds.length} item terpilih untuk operasi massal`, 'info');
  }, [filteredWms, showToast]);

  const handleToggleSelectRow = useCallback((id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }, []);

  // Open Form Modal
  const handleOpenAddModal = useCallback(() => {
    if (barangList.length === 0) fetchMasterData();
    const nowIso = new Date().toISOString();
    const newId = `WMS-${nowIso.slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
    setFormData({
      id_wms: newId,
      tujuan: 'WMS',
      item_code: '',
      item_name: '',
      category: '',
      location: '',
      location_type: '',
      first_qty: 0,
      last_qty: 0,
      uom: '',
      qty_convert: 0,
      uom_convert: '',
      lpn_serial_number: '',
      batch: '',
      vendor_batch: '',
      sloc: '',
      expired_date: '',
      destination_code: '',
      qc_code: '',
      user_tally: currentUser?.nama || '',
      shelf_life: '',
      source: '',
      user_input: currentUser?.nama || 'Operator',
      status: 'Cek',
      note: ''
    });
    setBarangSearchText('');
    setIsEditMode(false);
    setShowFormModal(true);
  }, [barangList.length, fetchMasterData, currentUser?.nama]);

  const handleOpenEditModal = useCallback((item: WmsItem) => {
    if (barangList.length === 0) fetchMasterData();
    setSelectedItem(item);
    setFormData({ ...item });
    setBarangSearchText(`${item.item_code} - ${item.item_name}`);
    setIsEditMode(true);
    setShowFormModal(true);
  }, [barangList.length, fetchMasterData]);

  const handleOpenDetailModal = useCallback((item: WmsItem) => {
    setSelectedItem(item);
    setShowDetailModal(true);
  }, []);

  const handleOpenDeleteModal = useCallback((item: WmsItem) => {
    setSelectedItem(item);
    setShowDeleteModal(true);
  }, []);

  const handleSelectMasterBarang = (barang: DataBarang) => {
    setFormData(prev => {
      const updated = {
        ...prev,
        item_code: barang.item_code,
        item_name: barang.item_name,
        category: barang.category || prev.category || '',
        uom: barang.uom || prev.uom || ''
      };
      if (prev.batch && prev.batch !== '-') {
        const autoCalc = getEdIsoDateString(barang.item_code, barang.item_name, prev.batch);
        if (autoCalc && autoCalc.isoDate) {
          updated.expired_date = autoCalc.isoDate;
          updated.shelf_life =
            autoCalc.result.sledEd?.getFullYear() === 9999 ? 'Non-Expired' : `${autoCalc.result.lamaEdTahun * 12} Bulan`;
        }
      }
      return updated;
    });
    setBarangSearchText(`${barang.item_code} - ${barang.item_name}`);
    setIsBarangDropdownOpen(false);
  };

  // Save Form Data
  const handleSaveFormData = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.item_code || !formData.item_name) {
      showToast('Data Tidak Lengkap', 'Item Code dan Item Name wajib diisi!', 'warning');
      return;
    }

    const nowIso = new Date().toISOString();
    const finalItem: WmsItem = {
      id_wms:
        formData.id_wms ||
        `WMS-${nowIso.slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`,
      tujuan: formData.tujuan || '',
      item_code: formData.item_code.trim(),
      item_name: formData.item_name.trim(),
      category: formData.category || '',
      location: formData.location || '',
      location_type: formData.location_type || '',
      first_qty: Number(formData.first_qty) || 0,
      last_qty: Number(formData.last_qty) || 0,
      uom: formData.uom || '',
      qty_convert: Number(formData.qty_convert) || 0,
      uom_convert: formData.uom_convert || '',
      lpn_serial_number: formData.lpn_serial_number || '',
      batch: formData.batch || '',
      vendor_batch: formData.vendor_batch || '',
      sloc: formData.sloc || '',
      expired_date:
        normalizeToIsoDate(formData.expired_date) ||
        (formData.expired_date && formData.expired_date !== '-' ? formData.expired_date : (null as any)),
      destination_code: formData.destination_code || '',
      qc_code: formData.qc_code || '',
      user_tally: formData.user_tally || '',
      shelf_life: formData.shelf_life || '',
      source: formData.source || '',
      user_input: currentUser?.nama || 'Operator',
      tanggal_update: nowIso,
      status:
        formData.status === 'Ada'
          ? 'Ada'
          : formData.status === 'Beda'
          ? 'Beda'
          : formData.status === 'Tidak'
          ? 'Tidak'
          : 'Cek',
      note: formData.note || '',
      created_at: isEditMode && selectedItem?.created_at ? selectedItem.created_at : nowIso,
      updated_at: nowIso
    };

    recentlyDeletedAtRef.current.delete(finalItem.id_wms);
    if (isEditMode) {
      setWmsList(prev => prev.map(item => (item.id_wms === finalItem.id_wms ? finalItem : item)));
      showToast('Data Diperbarui', `Data WMS ${finalItem.id_wms} berhasil diperbarui`, 'success');
    } else {
      setWmsList(prev => [finalItem, ...prev]);
      showToast('Data Ditambahkan', `Data WMS ${finalItem.id_wms} berhasil disimpan`, 'success');
    }

    setShowFormModal(false);

    if (isSupabaseConfigured) {
      try {
        const { error } = await supabase.from('data_wms').upsert(finalItem, { onConflict: 'id_wms' });
        if (error) {
          console.warn('Upsert fallback update:', error);
          const { error: updateErr } = await supabase.from('data_wms').update(finalItem).eq('id_wms', finalItem.id_wms);
          if (updateErr) {
            showToast('Gagal Sinkron Database', updateErr.message, 'warning');
          }
        }
      } catch (err: any) {
        console.error('Error saving to Supabase data_wms:', err);
        showToast('Error Database', err?.message || 'Gagal menyimpan ke tabel data_wms', 'danger');
      }
    }
  };

  // Direct Inline Status Update (Cek / Ada / Beda / Tidak) — synced to Supabase DB + Realtime Broadcast
  const handleUpdateStatusInline = useCallback(
    async (id: string, newStatus: string) => {
      const nowIso = new Date().toISOString();
      setWmsList(prev =>
        prev.map(item => (item.id_wms === id ? { ...item, status: newStatus, tanggal_update: nowIso, updated_at: nowIso } : item))
      );

      if (isSupabaseConfigured) {
        try {
          let { error } = await supabase
            .from('data_wms')
            .update({ status: newStatus, tanggal_update: nowIso, updated_at: nowIso })
            .eq('id_wms', id);

          if (error) {
            const retry = await supabase
              .from('data_wms')
              .update({ status: newStatus, updated_at: nowIso })
              .eq('id_wms', id);
            error = retry.error;
          }

          if (error) {
            console.error('Error updating status inline:', error);
            showToast('Gagal Sinkron Database', `Perubahan status belum tersimpan ke server: ${error.message}`, 'warning');
            return;
          }

          if (realtimeChannelRef.current) {
            realtimeChannelRef.current.send({
              type: 'broadcast',
              event: 'status_sync',
              payload: { ids: [id], status: newStatus, updated_at: nowIso }
            });
          }
        } catch (e: any) {
          console.error('Error updating status inline:', e);
          showToast('Gagal Sinkron Database', e?.message || 'Koneksi ke server bermasalah', 'warning');
        }
      }
    },
    [showToast]
  );

  // Open QR Modal from SN / LPN cell: mark as scanned & automatically set status to 'Ada'
  const handleOpenQrModal = useCallback(
    (item: WmsItem) => {
      const rawVal = item.lpn_serial_number?.trim();
      if (!rawVal || rawVal === '-') return;

      const alreadyScanned = item.status === 'Ada';
      const previousStatus = item.status === 'Beda' || item.status === 'Tidak' ? item.status : 'Cek';

      setQrCopied(false);
      setQrModalWasAlreadyScanned(alreadyScanned);
      setQrModalPrevStatus(previousStatus);

      const nowIso = new Date().toISOString();

      if (alreadyScanned) {
        setQrModalItem(item);
        showToast(
          'Sudah Pernah Discan',
          `SN / LPN "${rawVal}" sudah berstatus Ada sebelumnya (cegah double scan)`,
          'warning'
        );
        return;
      }

      setQrModalItem({ ...item, status: 'Ada', tanggal_update: nowIso, updated_at: nowIso });
      handleUpdateStatusInline(item.id_wms, 'Ada');
      showToast(
        'SN / LPN Ditandai Sudah Scan',
        `Status "${rawVal}" otomatis diperbarui menjadi Ada`,
        'success'
      );
    },
    [handleUpdateStatusInline, showToast]
  );

  // Revert / Cancel scan mark directly from QR modal
  const handleRevertQrScan = useCallback(() => {
    if (!qrModalItem) return;
    const targetId = qrModalItem.id_wms;
    const revertStatus = qrModalWasAlreadyScanned ? 'Cek' : qrModalPrevStatus;
    handleUpdateStatusInline(targetId, revertStatus);
    setQrModalItem(null);
    setQrCopied(false);
    setQrModalWasAlreadyScanned(false);
    showToast(
      'Tanda Scan Dibatalkan',
      `Status dikembalikan ke "${revertStatus}" dan tanda scan dihapus`,
      'info'
    );
  }, [qrModalItem, qrModalWasAlreadyScanned, qrModalPrevStatus, handleUpdateStatusInline, showToast]);

  // Scan LPN from Camera / Barcode Pistol / Image -> Find LPN items & automatically set status to 'Ada'
  const handleScanMatchedLpn = useCallback(
    async (rawText: string, matchedItems: WmsItem[]): Promise<WmsLpnScanOutcome> => {
      const displayQuery = matchedItems[0]?.lpn_serial_number?.trim() || rawText.trim();

      if (matchedItems.length === 0) {
        showToast('LPN Tidak Ditemukan', `SN / LPN "${rawText.trim()}" tidak ditemukan di daftar WMS.`, 'warning');
        return {
          updatedCount: 0,
          alreadyAdaCount: 0,
          updatedIds: [],
          matchedItems: [],
          query: rawText.trim()
        };
      }

      const itemsToUpdate = matchedItems.filter(item => item.status !== 'Ada');
      const alreadyAdaCount = matchedItems.length - itemsToUpdate.length;

      if (itemsToUpdate.length === 0) {
        showToast(
          'Sudah Pernah Discan',
          `SN / LPN "${displayQuery}" sudah berstatus Ada (${alreadyAdaCount} item).`,
          'warning'
        );
        return {
          updatedCount: 0,
          alreadyAdaCount,
          updatedIds: [],
          matchedItems,
          query: displayQuery
        };
      }

      const nowIso = new Date().toISOString();
      const operatorName = currentUser?.nama || 'Operator';
      const idsToUpdate = itemsToUpdate.map(item => item.id_wms);
      const idSet = new Set(idsToUpdate);

      setWmsList(prev =>
        prev.map(item =>
          idSet.has(item.id_wms)
            ? { ...item, status: 'Ada', tanggal_update: nowIso, updated_at: nowIso, user_input: operatorName }
            : item
        )
      );

      if (isSupabaseConfigured) {
        try {
          let { error } = await supabase
            .from('data_wms')
            .update({ status: 'Ada', tanggal_update: nowIso, updated_at: nowIso, user_input: operatorName })
            .in('id_wms', idsToUpdate);

          if (error) {
            const retry = await supabase
              .from('data_wms')
              .update({ status: 'Ada', updated_at: nowIso })
              .in('id_wms', idsToUpdate);
            error = retry.error;
          }

          if (error) {
            console.error('Error updating scanned LPN status:', error);
            showToast('Gagal Sinkron Database', `Status lokal diubah ke Ada, namun gagal simpan ke server: ${error.message}`, 'warning');
          } else if (realtimeChannelRef.current) {
            realtimeChannelRef.current.send({
              type: 'broadcast',
              event: 'status_sync',
              payload: { ids: idsToUpdate, status: 'Ada', updated_at: nowIso }
            });
          }
        } catch (err: any) {
          console.error('Error syncing scanned LPN:', err);
          showToast('Gagal Sinkron Database', err?.message || 'Koneksi ke server bermasalah', 'warning');
        }
      }

      const updatedMatchedItems = matchedItems.map(item =>
        idSet.has(item.id_wms)
          ? { ...item, status: 'Ada', tanggal_update: nowIso, updated_at: nowIso, user_input: operatorName }
          : item
      );

      showToast(
        'Scan LPN Berhasil',
        `${itemsToUpdate.length} item LPN "${displayQuery}" otomatis diubah ke status Ada`,
        'success'
      );

      return {
        updatedCount: itemsToUpdate.length,
        alreadyAdaCount,
        updatedIds: idsToUpdate,
        matchedItems: updatedMatchedItems,
        query: displayQuery
      };
    },
    [currentUser?.nama, showToast]
  );

  // Helper: Verified Chunked Delete ke Supabase (.select('id_wms') agar mendeteksi penolakan RLS / trigger diam-diam) + Broadcast delete_sync
  const deleteWmsRowsFromSupabase = useCallback(
    async (
      ids: string[],
      onProgress?: (processed: number, total: number, pct: number) => void
    ): Promise<{
      deletedIds: string[];
      blockedIds: string[];
      failedError: string | null;
      rlsBlocked: boolean;
    }> => {
      const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
      if (!isSupabaseConfigured || uniqueIds.length === 0) {
        const now = Date.now();
        uniqueIds.forEach(id => recentlyDeletedAtRef.current.set(id, now));
        return { deletedIds: uniqueIds, blockedIds: [], failedError: null, rlsBlocked: false };
      }

      const CHUNK_SIZE = 40;
      const CONCURRENCY = 4;
      const chunks: string[][] = [];
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        chunks.push(uniqueIds.slice(i, i + CHUNK_SIZE));
      }

      const confirmedDeletedSet = new Set<string>();
      const blockedSet = new Set<string>();
      let failedError: string | null = null;
      let rlsBlocked = false;
      let processedCount = 0;
      let shouldAbort = false;

      const processChunk = async (chunk: string[]) => {
        if (shouldAbort) return;
        try {
          const deleteQuery =
            chunk.length === 1
              ? supabase.from('data_wms').delete().eq('id_wms', chunk[0]).select('id_wms')
              : supabase.from('data_wms').delete().in('id_wms', chunk).select('id_wms');

          const { data, error } = await deleteQuery;

          if (error) {
            console.error('Error deleting chunk from data_wms:', error);
            failedError = error.message || 'Gagal menghapus data di server Supabase';
            if (error.code === '42501' || /row-level security|permission denied/i.test(error.message || '')) {
              rlsBlocked = true;
              shouldAbort = true;
            }
            chunk.forEach(id => blockedSet.add(id));
          } else {
            const returnedIds = new Set<string>(
              (Array.isArray(data) ? data : [])
                .map((row: any) => row?.id_wms)
                .filter(Boolean)
            );

            returnedIds.forEach(id => confirmedDeletedSet.add(id));

            const missingIds = chunk.filter(id => !returnedIds.has(id));
            if (missingIds.length > 0) {
              // Verifikasi apakah baris benar-benar sudah tidak ada di DB atau ditolak diam-diam oleh RLS DELETE
              const { data: stillExisting, error: verifyErr } = await supabase
                .from('data_wms')
                .select('id_wms')
                .in('id_wms', missingIds);

              if (verifyErr) {
                console.warn('Error verifying deleted rows in data_wms:', verifyErr);
                failedError = verifyErr.message || 'Gagal memverifikasi penghapusan di Supabase';
                missingIds.forEach(id => blockedSet.add(id));
              } else {
                const existingSet = new Set<string>(
                  (Array.isArray(stillExisting) ? stillExisting : [])
                    .map((row: any) => row?.id_wms)
                    .filter(Boolean)
                );

                for (const id of missingIds) {
                  if (existingSet.has(id)) {
                    blockedSet.add(id);
                  } else {
                    confirmedDeletedSet.add(id);
                  }
                }

                if (existingSet.size > 0) {
                  rlsBlocked = true;
                  failedError =
                    'Database Supabase menolak perintah DELETE pada tabel public.data_wms (kebijakan RLS DELETE / akses role anon belum diizinkan).';
                  shouldAbort = true;
                }
              }
            }
          }
        } catch (err: any) {
          console.error('Exception deleting chunk from data_wms:', err);
          failedError = err?.message || 'Koneksi ke server bermasalah saat menghapus data';
          chunk.forEach(id => blockedSet.add(id));
        } finally {
          processedCount += chunk.length;
          if (onProgress) {
            const pct = Math.min(100, Math.round((processedCount / uniqueIds.length) * 100));
            onProgress(Math.min(processedCount, uniqueIds.length), uniqueIds.length, pct);
          }
        }
      };

      let nextIndex = 0;
      const workerCount = Math.min(CONCURRENCY, chunks.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (!shouldAbort) {
          const idx = nextIndex++;
          if (idx >= chunks.length) break;
          await processChunk(chunks[idx]);
        }
      });

      await Promise.all(workers);

      const deletedIds = Array.from(confirmedDeletedSet);
      const blockedIds = Array.from(blockedSet);

      if (deletedIds.length > 0) {
        const deletedAt = Date.now();
        deletedIds.forEach(id => recentlyDeletedAtRef.current.set(id, deletedAt));
        const deletedSet = new Set(deletedIds);
        if (memoryWmsCache) {
          memoryWmsCache = memoryWmsCache.filter(item => !deletedSet.has(item.id_wms));
          memoryWmsCacheTimestamp = deletedAt;
        }
        if (realtimeChannelRef.current) {
          for (let i = 0; i < deletedIds.length; i += 500) {
            realtimeChannelRef.current.send({
              type: 'broadcast',
              event: 'delete_sync',
              payload: { ids: deletedIds.slice(i, i + 500) }
            });
          }
        }
      }

      return { deletedIds, blockedIds, failedError, rlsBlocked };
    },
    []
  );

  // Bulk Status Update
  const handleExecuteBulkStatusUpdate = async () => {
    if (selectedIds.length === 0) {
      showToast('Pilih Data', 'Pilih minimal satu baris data untuk mengubah status', 'warning');
      return;
    }

    setIsUpdatingBulkStatus(true);
    const nowIso = new Date().toISOString();
    const targetIds = [...selectedIds];
    const targetSet = new Set(targetIds);

    setWmsList(prev =>
      prev.map(item => {
        if (targetSet.has(item.id_wms)) {
          return { ...item, status: bulkStatusInput, tanggal_update: nowIso, updated_at: nowIso };
        }
        return item;
      })
    );

    if (isSupabaseConfigured) {
      let failedMsg: string | null = null;
      const updatedIds: string[] = [];
      for (let i = 0; i < targetIds.length; i += 50) {
        const chunk = targetIds.slice(i, i + 50);
        try {
          const { error } = await supabase
            .from('data_wms')
            .update({ status: bulkStatusInput, tanggal_update: nowIso, updated_at: nowIso })
            .in('id_wms', chunk);
          if (error) {
            console.error('Error updating bulk status in Supabase:', error);
            failedMsg = error.message;
          } else {
            updatedIds.push(...chunk);
          }
        } catch (e: any) {
          console.error('Supabase bulk status error:', e);
          failedMsg = e?.message || 'Koneksi bermasalah';
        }
      }

      if (updatedIds.length > 0 && realtimeChannelRef.current) {
        for (let i = 0; i < updatedIds.length; i += 500) {
          realtimeChannelRef.current.send({
            type: 'broadcast',
            event: 'status_sync',
            payload: { ids: updatedIds.slice(i, i + 500), status: bulkStatusInput, updated_at: nowIso }
          });
        }
      }

      if (failedMsg) {
        showToast('Gagal Sinkron Database', failedMsg, 'warning');
      }
    }

    setIsUpdatingBulkStatus(false);
    setShowBulkStatusModal(false);
    showToast('Status Diperbarui', `Status ${targetIds.length} item berhasil diubah menjadi "${bulkStatusInput}"`, 'success');
  };

  // =========================================================================
  // LOGIKA PINDAH MASSAL (BULK TRANSFER) KE MODUL LAIN
  // =========================================================================
  const handleExecuteBulkTransfer = async () => {
    if (selectedIds.length === 0) {
      showToast('Data Belum Dipilih', 'Pilih minimal satu data WMS untuk dipindahkan', 'warning');
      return;
    }

    const targetConfig = BULK_DESTINATIONS_WMS.find(d => d.id === selectedDestination);
    if (!targetConfig) {
      showToast('Tujuan Tidak Valid', 'Pilih tabel tujuan transfer yang valid', 'warning');
      return;
    }

    const selectedItems = wmsList.filter(item => selectedIds.includes(item.id_wms));
    if (selectedItems.length === 0) {
      showToast('Data Tidak Ditemukan', 'Item yang dipilih tidak ditemukan dalam daftar aktif', 'warning');
      return;
    }

    setIsBulkTransferring(true);
    const nowIso = new Date().toISOString();

    try {
      const targetPayloads = selectedItems.map((item, index) => {
        const targetId = `${targetConfig.idPrefix}${nowIso.slice(0, 10).replace(/-/g, '')}-${Math.floor(
          1000 + Math.random() * 9000
        )}-${String(index + 1).padStart(3, '0')}`;

        const cleanVal = (val?: string) => (val && val.trim() !== '' && val.trim() !== '-' ? val.trim() : '');

        const payload: Record<string, any> = {
          [targetConfig.idField]: targetId,
          tujuan: cleanVal(item.tujuan) || targetConfig.defaultTujuan || '',
          item_code: item.item_code,
          item_name: item.item_name,
          category: cleanVal(item.category),
          location: cleanVal(item.location),
          location_type: cleanVal(item.location_type),
          first_qty: Number(item.first_qty) || 0,
          last_qty: Number(item.last_qty) || 0,
          uom: cleanVal(item.uom),
          qty_convert: Number(item.qty_convert) || 0,
          uom_convert: cleanVal(item.uom_convert),
          lpn_serial_number: cleanVal(item.lpn_serial_number),
          batch: cleanVal(item.batch),
          vendor_batch: cleanVal(item.vendor_batch),
          sloc: cleanVal(item.sloc),
          expired_date:
            normalizeToIsoDate(item.expired_date) ||
            (item.expired_date && item.expired_date !== '-' ? item.expired_date : null),
          destination_code: cleanVal(item.destination_code),
          qc_code: cleanVal(item.qc_code),
          user_tally: cleanVal(item.user_tally),
          shelf_life: cleanVal(item.shelf_life),
          source: '',
          user_input: currentUser?.nama || 'Operator',
          status: cleanVal(item.status) || targetConfig.defaultStatus || '',
          note: bulkTransferNote.trim() ? bulkTransferNote.trim() : '',
          created_at: nowIso,
          updated_at: nowIso
        };

        if (targetConfig.includeTanggalUpdate) {
          payload.tanggal_update = nowIso;
        }

        return payload;
      });

      if (isSupabaseConfigured) {
        const batchSize = 50;
        for (let i = 0; i < targetPayloads.length; i += batchSize) {
          const chunk = targetPayloads.slice(i, i + batchSize);
          const { error } = await supabase.from(targetConfig.tableName).upsert(chunk as any, { onConflict: targetConfig.idField });
          if (error) {
            console.error(`Error batch transferring to ${targetConfig.tableName}:`, error);
            showToast('Gagal Transfer Sebagian', error.message, 'warning');
          }
        }
      }

      if (bulkSourceAction === 'update_status') {
        const newStatus = bulkSourceStatus || targetConfig.sourceStatusDefault;
        const targetSet = new Set(selectedIds);
        setWmsList(prev => prev.map(p => (targetSet.has(p.id_wms) ? { ...p, status: newStatus, updated_at: nowIso } : p)));
        if (isSupabaseConfigured) {
          const updatedIds: string[] = [];
          for (let i = 0; i < selectedIds.length; i += 50) {
            const chunk = selectedIds.slice(i, i + 50);
            const { error } = await supabase.from('data_wms').update({ status: newStatus, updated_at: nowIso }).in('id_wms', chunk);
            if (!error) updatedIds.push(...chunk);
          }
          if (updatedIds.length > 0 && realtimeChannelRef.current) {
            for (let i = 0; i < updatedIds.length; i += 500) {
              realtimeChannelRef.current.send({
                type: 'broadcast',
                event: 'status_sync',
                payload: { ids: updatedIds.slice(i, i + 500), status: newStatus, updated_at: nowIso }
              });
            }
          }
        }
      } else if (bulkSourceAction === 'delete') {
        const { deletedIds, failedError, rlsBlocked } = await deleteWmsRowsFromSupabase(selectedIds);
        if (deletedIds.length > 0) {
          const deletedSet = new Set(deletedIds);
          setWmsList(prev => prev.filter(p => !deletedSet.has(p.id_wms)));
        }
        if (failedError || rlsBlocked) {
          if (rlsBlocked) {
            setLastSupabaseError(
              'Penghapusan data di tabel public.data_wms ditolak oleh Supabase (RLS policy DELETE belum aktif untuk role anon). Klik "SQL Editor", salin skripnya, lalu Run di Supabase.'
            );
          }
          showToast(
            'Peringatan Hapus Sumber',
            `${deletedIds.length} dari ${selectedIds.length} data sumber terhapus di database. ${failedError || ''}`,
            'error'
          );
        }
      }

      showToast(
        'Pindah Data Massal Berhasil!',
        `${targetPayloads.length} item berhasil dipindahkan ke ${targetConfig.name}`,
        'success'
      );
      setSelectedIds([]);
      setBulkTransferNote('');
      setShowBulkTransferModal(false);

      if (onDataTransferred) onDataTransferred();
    } catch (err: any) {
      console.error('Bulk transfer failed:', err);
      showToast('Gagal Pindah Data', err?.message || 'Terjadi kesalahan saat memproses transfer massal', 'error');
    } finally {
      setIsBulkTransferring(false);
    }
  };

  // Single Delete Handler (Verifikasi DB terlebih dahulu agar state UI selalu sinkron dengan Supabase)
  const handleDeleteItem = async () => {
    if (!selectedItem || isDeletingSingle) return;
    const idToDelete = selectedItem.id_wms;
    const itemName = selectedItem.item_name || 'Item';

    setIsDeletingSingle(true);
    try {
      const { deletedIds, failedError, rlsBlocked } = await deleteWmsRowsFromSupabase([idToDelete]);
      if (deletedIds.includes(idToDelete)) {
        setWmsList(prev => prev.filter(item => item.id_wms !== idToDelete));
        setSelectedIds(prev => prev.filter(id => id !== idToDelete));
        setShowDeleteModal(false);
        setShowDetailModal(false);
        setShowFormModal(false);
        showToast('Terhapus', `Data WMS ${idToDelete} (${itemName}) berhasil dihapus di database & aplikasi`, 'info');
      } else {
        setShowDeleteModal(false);
        if (rlsBlocked) {
          setLastSupabaseError(
            'Penghapusan data di tabel public.data_wms ditolak oleh Supabase (RLS policy DELETE belum aktif untuk role anon). Klik tombol "SQL Editor", salin skripnya, lalu jalankan (Run) di SQL Editor Supabase.'
          );
        }
        showToast(
          'Gagal Hapus di Supabase',
          failedError || 'Data masih ada di database Supabase dan tidak terhapus.',
          'error'
        );
      }
    } finally {
      setIsDeletingSingle(false);
    }
  };

  // Bulk Delete (Khusus Role Admin — Verifikasi DB & Progress Bar agar tidak terputus sebelum selesai)
  const handleBulkDelete = async () => {
    if (!isSuperAdmin) {
      showToast('Akses Ditolak', 'Aksi hapus massal hanya dapat dilakukan oleh Admin!', 'error');
      return;
    }
    if (selectedIds.length === 0) {
      showToast('Pilih Data', 'Pilih minimal satu data untuk dihapus', 'warning');
      return;
    }

    const count = selectedIds.length;
    showConfirm({
      title: 'Hapus Massal Data WMS',
      message: `Apakah Anda yakin ingin menghapus ${count} data WMS terpilih secara permanen dari database Supabase?`,
      confirmText: `Ya, Hapus ${count} Data`,
      cancelText: 'Batal',
      type: 'danger',
      onConfirm: async () => {
        const idsToDelete = [...selectedIds];
        setBulkDeleteProgress({
          isDeleting: true,
          current: 0,
          total: idsToDelete.length,
          percentage: 0
        });

        try {
          const { deletedIds, failedError, rlsBlocked } = await deleteWmsRowsFromSupabase(
            idsToDelete,
            (current, total, percentage) => {
              setBulkDeleteProgress({
                isDeleting: true,
                current,
                total,
                percentage
              });
            }
          );

          if (deletedIds.length > 0) {
            const deletedSet = new Set(deletedIds);
            setWmsList(prev => prev.filter(item => !deletedSet.has(item.id_wms)));
            setSelectedIds(prev => prev.filter(id => !deletedSet.has(id)));
          }

          if (failedError || rlsBlocked || deletedIds.length < idsToDelete.length) {
            if (rlsBlocked) {
              setLastSupabaseError(
                'Penghapusan data di tabel public.data_wms ditolak oleh Supabase (RLS policy DELETE belum aktif untuk role anon). Klik tombol "SQL Editor", salin skripnya, lalu jalankan (Run) di SQL Editor Supabase.'
              );
            }
            showToast(
              deletedIds.length === 0 ? 'Gagal Hapus di Database' : 'Hapus Massal Sebagian Gagal',
              `${deletedIds.length} dari ${count} data terhapus di database. ${failedError || 'Sebagian data gagal dihapus.'}`,
              'error'
            );
          } else {
            showToast('Hapus Massal Sukses', `${deletedIds.length} data WMS berhasil dihapus di database Supabase & semua perangkat`, 'success');
          }
        } finally {
          setBulkDeleteProgress({ isDeleting: false, current: 0, total: 0, percentage: 0 });
        }
      }
    });
  };

  // Export to Excel
  const exportDataToExcel = () => {
    if (filteredWms.length === 0) {
      showToast('Data Kosong', 'Tidak ada data WMS yang memenuhi filter untuk diekspor', 'warning');
      return;
    }

    const exportRows = filteredWms.map((item, idx) => ({
      No: idx + 1,
      'ID WMS': item.id_wms || '',
      Status: item.status || '',
      'Item Code': item.item_code || '',
      'Item Name': item.item_name || '',
      Category: item.category || '',
      Location: item.location || '',
      'Location Type': item.location_type || '',
      'First Qty': item.first_qty ?? 0,
      'Last Qty': item.last_qty ?? 0,
      UOM: item.uom || '',
      'Qty Convert': item.qty_convert ?? 0,
      'UOM Convert': item.uom_convert || '',
      'LPN/Serial Number': item.lpn_serial_number || '',
      Batch: item.batch || '',
      'Vendor Batch': item.vendor_batch || '',
      SLOC: item.sloc || '',
      'Expired Date': item.expired_date || '',
      'Destination Code': item.destination_code || '',
      'QC Code': item.qc_code || '',
      'User Tally': item.user_tally || '',
      'Shelf Life': item.shelf_life || '',
      'Source / Asal': item.source || '',
      Tujuan: item.tujuan || '',
      'User Input': item.user_input || '',
      'Tanggal Update': item.tanggal_update ? new Date(item.tanggal_update).toLocaleString('id-ID') : '',
      Catatan: item.note || ''
    }));

    const ws = XLSX.utils.json_to_sheet(exportRows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Data_WMS');
    const timestamp = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `Laporan_WMS_${timestamp}.xlsx`);
    showToast('Ekspor Berhasil', `${exportRows.length} baris data berhasil diekspor ke Excel`, 'success');
  };

  // Download Excel Template
  const downloadExcelTemplate = () => {
    const templateData = [
      {
        'Item Code': '21104501',
        'Item Name': 'KINO SAMANTHA HAIR OIL 50ML',
        Category: 'Finished Good',
        Location: 'WH-WMS-01',
        'Location Type': 'Rack',
        'First Qty': 10,
        'Last Qty': 10,
        Uom: 'CTN',
        'Qty Convert': 120,
        'Uom Convert': 'PCS',
        'LPN/Serial Number': 'LPN-WMS-001',
        Batch: 'L911346N',
        'Vendor Batch': 'VB-911',
        SLOC: 'SL01',
        'Expired Date': '2027-11-20',
        'Destination Code': 'DST-WMS',
        'QC Code': 'QC-PASS',
        'User Tally': 'Tally WMS',
        'Shelf Life': '24 Bulan',
        Source: 'Gudang Utama',
        Tujuan: 'WMS',
        Status: 'Cek',
        Note: 'Hasil sortir data WMS'
      }
    ];

    const ws = XLSX.utils.json_to_sheet(templateData);
    ws['!cols'] = [
      { wch: 16 },
      { wch: 35 },
      { wch: 18 },
      { wch: 16 },
      { wch: 16 },
      { wch: 12 },
      { wch: 12 },
      { wch: 10 },
      { wch: 14 },
      { wch: 14 },
      { wch: 22 },
      { wch: 14 },
      { wch: 16 },
      { wch: 12 },
      { wch: 16 },
      { wch: 16 },
      { wch: 14 },
      { wch: 18 },
      { wch: 14 },
      { wch: 24 },
      { wch: 24 },
      { wch: 18 },
      { wch: 30 }
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Template_WMS');
    XLSX.writeFile(wb, 'Template_Upload_WMS.xlsx');
    showToast('Template Terunduh', 'Template Excel WMS siap digunakan', 'success');
  };

  // =========================================================================
  // LOGIKA TAMBAH WMS / PASTE DARI EXCEL
  // =========================================================================

  const handleOpenPasteModal = () => {
    if (barangList.length === 0) fetchMasterData();
    setPastedRawText('');
    setPastedRows([]);
    setPasteDefaultTujuan('');
    setPreviewColumnView('all_db');
    setShowPasteModal(true);
  };

  const normalizeKey = (key: string) => String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const fieldSynonyms: { [colKey in keyof WmsItem | 'no']?: string[] } = {
    id_wms: ['idwms', 'id_wms', 'kodewms', 'nowms', 'idcekfisik', 'id_cek_fisik', 'idtransaksi', 'id', 'idpenyiapan'],
    status: ['status', 'statuswms', 'status_wms', 'statuscekfisik', 'status_cekfisik', 'statusbarang', 'st', 'kondisibarang', 'kondisi', 'qcstatus', 'statusqc'],
    location: ['location', 'lokasi', 'rak', 'bin', 'loc', 'lokasirak', 'posisi', 'tempat', 'nomorrak', 'storageloc', 'storagelocation', 'storage_location'],
    location_type: ['locationtype', 'location_type', 'tipelokasi', 'tipe_lokasi', 'jenislokasi', 'loctype', 'tipe', 'type'],
    item_code: ['itemcode', 'item_code', 'kodesku', 'kodebarang', 'kode_barang', 'sku', 'kode', 'code', 'item', 'kodeitem', 'kode_item', 'material', 'kodeproduk', 'productcode', 'partnumber', 'materialnumber', 'material_number'],
    item_name: ['itemname', 'item_name', 'namabarang', 'nama_barang', 'namaproduk', 'deskripsibarang', 'namasku', 'deskripsi', 'nama', 'itemdesc', 'description', 'namaitem', 'productname', 'itemdescription', 'deskripsi_barang'],
    last_qty: ['lastqty', 'last_qty', 'qty', 'qtyakhir', 'qty_akhir', 'qtywms', 'qtycekfisik', 'jumlah', 'kuantitas', 'qtyctn', 'totalqty', 'qtyaktual', 'actualqty', 'qtyfisik', 'qtyreal', 'qty_fisik', 'qty_real', 'qty_aktual'],
    first_qty: ['firstqty', 'first_qty', 'qtyawal', 'qty_awal', 'poqty', 'qtysj', 'stokawal', 'qtyorder', 'qtyplan', 'jumlahawal', 'po_qty', 'qty_sj', 'stok_awal'],
    qty_convert: ['qtyconvert', 'qty_convert', 'qtykonversi', 'qty_konversi', 'qtypcs', 'pcs', 'konversi', 'qtyconv', 'totalpcs', 'jumlahpcs', 'total_pcs', 'jumlah_pcs'],
    uom: ['uom', 'satuan', 'unit', 'kemasan', 'satuanutama', 'uomutama', 'satuanqty', 'satuan_utama', 'uom_utama'],
    uom_convert: ['uomconvert', 'uom_convert', 'satuankonversi', 'satuan_konversi', 'uompcs', 'satuanpcs', 'satuanterkecil', 'uomconv', 'satuan_pcs', 'satuan_terkecil'],
    batch: ['batch', 'nobatch', 'no_batch', 'nomorbatch', 'batchno', 'batch_no', 'lot', 'lotno', 'lot_no', 'kodebatch', 'batchnumber', 'batch_number'],
    vendor_batch: ['vendorbatch', 'vendor_batch', 'batchvendor', 'batch_vendor', 'lotvendor', 'vendorlot', 'vendorbatchno', 'nobatchvendor', 'batch_vendor_no'],
    sloc: ['sloc', 'gudang', 'slocid', 'kodesloc', 'storage_loc', 'sloc_code'],
    expired_date: ['expireddate', 'expired_date', 'expdate', 'exp_date', 'expired', 'kadaluwarsa', 'ed', 'tanggalkadaluwarsa', 'tgled', 'tgl_ed', 'exp', 'expirydate', 'bbd', 'tglexpired', 'tanggaled', 'tanggal_ed', 'tanggal_kadaluwarsa', 'bestbefore', 'expiry_date'],
    destination_code: ['destinationcode', 'destination_code', 'destcode', 'dest_code', 'kodedestinasi', 'tujuancode', 'destination', 'destinasi', 'tujuan_code'],
    tujuan: ['tujuan', 'tujuanwms', 'tujuan_wms', 'tujuancekfisik', 'tujuan_cekfisik', 'alokasi', 'customer', 'deliveryto', 'lokasitujuan', 'kirimke', 'tujuandistribusi', 'outlet', 'depotujuan', 'tujuan_alokasi'],
    qc_code: ['qccode', 'qc_code', 'kondisiqc', 'qc', 'kodeqc', 'qcstatus', 'statusqc', 'hasilqc', 'kondisi_qc', 'kode_qc'],
    user_tally: ['usertally', 'user_tally', 'petugastally', 'tally', 'checker', 'userchecker', 'namatally', 'petugas', 'nama_tally'],
    shelf_life: ['shelflife', 'shelf_life', 'masasimpan', 'masa_simpan', 'shelflifebulan', 'sisa_hari', 'sisahari', 'shelf_life_days', 'days'],
    source: ['source', 'sumber', 'asal', 'sourcelocation', 'sumberbarang', 'asalbarang', 'source_asal', 'sumber_asal', 'asal_barang'],
    user_input: ['userinput', 'user_input', 'operator', 'pembuat', 'admin', 'user', 'inputby', 'dibuatoleh', 'created_by', 'input_by'],
    category: ['category', 'kategori', 'kelompok', 'group', 'jenis', 'kategoribarang', 'kategori_barang'],
    lpn_serial_number: [
      'snlpn',
      'lpnsn',
      'sn_lpn',
      'lpn_sn',
      'lpnserialnumber',
      'lpn_serial_number',
      'lpn',
      'serialnumber',
      'serial_number',
      'serial',
      'lpnserial',
      'sn',
      'snnumber',
      'noseri',
      'nosn',
      'nomorseri',
      'lpnserialno',
      'licenseplate',
      'pallet_id',
      'palletid',
      'pallet',
      'snserial',
      'snlpnserial',
      'lpnsnnumber'
    ],
    note: ['note', 'catatan', 'keterangan', 'remark', 'perbedaandata', 'ket', 'remarks', 'memo'],
    tanggal_update: ['tanggalupdate', 'tanggal_update', 'tglupdate', 'tgl_update', 'updateddate', 'updateat', 'lastupdate', 'updated_at'],
    created_at: ['createdat', 'created_at', 'tglbuat', 'tanggaldibuat', 'tanggal_buat'],
    no: ['no', 'nomor', 'number', 'num', 'nourut', 'no.', '#']
  };

  const resolveHeaderColumnMap = (headerCells: string[]): { [field: string]: number } => {
    const columnMap: { [key: string]: number } = {};
    const usedColIndices = new Set<number>();
    const usedFields = new Set<string>();

    const normalizedHeaders = headerCells.map(c => normalizeKey(c));

    const priorityFields: (keyof WmsItem)[] = [
      'id_wms',
      'lpn_serial_number',
      'item_code',
      'item_name',
      'category',
      'location_type',
      'location',
      'first_qty',
      'last_qty',
      'qty_convert',
      'uom_convert',
      'uom',
      'vendor_batch',
      'batch',
      'sloc',
      'expired_date',
      'destination_code',
      'tujuan',
      'qc_code',
      'user_tally',
      'shelf_life',
      'source',
      'user_input',
      'status',
      'note'
    ];

    for (const field of priorityFields) {
      const synonyms = fieldSynonyms[field] || [];
      for (let colIdx = 0; colIdx < normalizedHeaders.length; colIdx++) {
        if (usedColIndices.has(colIdx)) continue;
        const h = normalizedHeaders[colIdx];
        if (!h) continue;

        if (synonyms.some(s => s === h)) {
          columnMap[field] = colIdx;
          usedColIndices.add(colIdx);
          usedFields.add(field);
          break;
        }
      }
    }

    for (const field of priorityFields) {
      if (usedFields.has(field)) continue;
      const synonyms = fieldSynonyms[field] || [];

      for (let colIdx = 0; colIdx < normalizedHeaders.length; colIdx++) {
        if (usedColIndices.has(colIdx)) continue;
        const h = normalizedHeaders[colIdx];
        if (!h || h.length < 3) continue;

        const isMatch = synonyms.some(s => {
          if (s.length < 4) return false;
          if (field === 'location' && h.includes('type')) return false;
          if (field === 'uom' && (h.includes('convert') || h.includes('pcs') || h.includes('satuanpcs'))) return false;
          if (field === 'batch' && h.includes('vendor')) return false;
          if (field === 'last_qty' && (h.includes('first') || h.includes('awal') || h.includes('conv') || h.includes('pcs') || h.includes('konversi'))) return false;
          if (field === 'first_qty' && (h.includes('last') || h.includes('akhir') || h.includes('conv') || h.includes('pcs') || h.includes('konversi'))) return false;
          if (field === 'status' && (h.includes('qc') || h.includes('tally'))) return false;
          if (field === 'tujuan' && (h.includes('code') || h.includes('dest'))) return false;
          if (field === 'lpn_serial_number' && (h.includes('item') || h.includes('batch') || h.includes('location') || h.includes('dest') || h.includes('tujuan') || h.includes('sloc') || h.includes('date'))) return false;

          return h.startsWith(s) || h.includes(s);
        });

        if (isMatch) {
          columnMap[field] = colIdx;
          usedColIndices.add(colIdx);
          usedFields.add(field);
          break;
        }
      }
    }

    return columnMap;
  };

  const cleanNumber = (val: any): number => {
    if (val === undefined || val === null) return 0;
    const str = String(val).trim();
    if (!str || str === '-' || str === 'null') return 0;
    if (str.includes(',') && !str.includes('.')) {
      const cleaned = str.replace(/[^0-9,-]/g, '').replace(',', '.');
      return Number(cleaned) || 0;
    }
    const cleaned = str.replace(/,/g, '').replace(/[^0-9.-]/g, '');
    return Number(cleaned) || 0;
  };

  const normalizeStatus = (rawStatus: string): 'Cek' | 'Ada' | 'Beda' | 'Tidak' => {
    const s = String(rawStatus || '').trim().toLowerCase();
    if (!s || s === '-' || s === 'cek' || s === 'check') return 'Cek';
    if (s === 'ada' || s === 'good' || s === 'ok' || s === 'pass' || s === 'sesuai' || s === 'ready' || s === 'available') return 'Ada';
    if (s === 'beda' || s === 'selisih' || s === 'diff' || s === 'different' || s === 'kurang' || s === 'lebih') return 'Beda';
    if (s === 'tidak' || s === 'reject' || s === 'musnah' || s === 'rusak' || s === 'damaged' || s === 'damage' || s === 'expired' || s === 'bad' || s === 'no') return 'Tidak';
    return 'Cek';
  };

  const parseDateToIso = (rawDateStr: string): string => {
    if (!rawDateStr || rawDateStr.trim() === '' || rawDateStr.trim() === '-' || rawDateStr.trim() === 'null') {
      return '';
    }
    const val = rawDateStr.trim();
    if (/^\d{5}$/.test(val)) {
      const excelEpoch = new Date(1899, 11, 30);
      const dateObj = new Date(excelEpoch.getTime() + Number(val) * 86400000);
      if (!isNaN(dateObj.getTime())) {
        return dateObj.toISOString().slice(0, 10);
      }
    }
    if (/^\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{4}$/.test(val)) {
      const delimiter = val.includes('/') ? '/' : val.includes('-') ? '-' : '.';
      const parts = val.split(delimiter);
      const d = parts[0].padStart(2, '0');
      const m = parts[1].padStart(2, '0');
      const y = parts[2];
      return `${y}-${m}-${d}`;
    }
    if (/^\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2}$/.test(val)) {
      const delimiter = val.includes('/') ? '/' : val.includes('-') ? '-' : '.';
      const parts = val.split(delimiter);
      const y = parts[0];
      const m = parts[1].padStart(2, '0');
      const d = parts[2].padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return val;
  };

  const parsePastedText = (rawText: string, defaultTujuanOverride?: string) => {
    if (!rawText || !rawText.trim()) {
      setPastedRows([]);
      return;
    }

    const lines = rawText
      .split(/\r\n|\n|\r/)
      .map(l => l.trim())
      .filter(l => l.length > 0);

    if (lines.length === 0) {
      setPastedRows([]);
      return;
    }

    const firstLine = lines[0];
    let delimiter = '\t';
    if (firstLine.includes('\t')) {
      delimiter = '\t';
    } else if (firstLine.includes(';') && !firstLine.includes('\t')) {
      delimiter = ';';
    } else if (firstLine.includes(',') && !firstLine.includes('\t') && !firstLine.includes(';')) {
      delimiter = ',';
    }

    const splitRow = (rowStr: string): string[] => {
      if (delimiter === '\t' || delimiter === ';') {
        return rowStr.split(delimiter).map(c => c.trim().replace(/^["']|["']$/g, ''));
      }
      const result: string[] = [];
      let insideQuote = false;
      let currentCell = '';
      for (let i = 0; i < rowStr.length; i++) {
        const char = rowStr[i];
        if (char === '"' || char === "'") {
          insideQuote = !insideQuote;
        } else if (char === ',' && !insideQuote) {
          result.push(currentCell.trim().replace(/^["']|["']$/g, ''));
          currentCell = '';
        } else {
          currentCell += char;
        }
      }
      result.push(currentCell.trim().replace(/^["']|["']$/g, ''));
      return result;
    };

    const parsedMatrix = lines.map(l => splitRow(l));
    if (parsedMatrix.length === 0) return;

    const nowIso = new Date().toISOString();
    const datePrefix = nowIso.slice(0, 10).replace(/-/g, '');

    const barangMap = new Map<string, DataBarang>();
    barangList.forEach(b => {
      if (b.item_code) barangMap.set(b.item_code.trim().toLowerCase(), b);
    });

    const activeDefaultTujuan = defaultTujuanOverride !== undefined ? defaultTujuanOverride : pasteDefaultTujuan;

    const firstRowNormalized = parsedMatrix[0].map(c => normalizeKey(c));
    const isFirstRowHeader = firstRowNormalized.some(h =>
      [
        'itemcode',
        'sku',
        'kodebarang',
        'kode_barang',
        'itemname',
        'namabarang',
        'nama_barang',
        'lastqty',
        'qty',
        'status',
        'nobatch',
        'batch',
        'location',
        'lokasi',
        'uom',
        'satuan',
        'kategori',
        'category',
        'destinationcode',
        'kodedestinasi',
        'tujuan',
        'sloc',
        'qccode',
        'kodeqc',
        'lpn',
        'sn',
        'snlpn',
        'lpnsn',
        'serialnumber',
        'lpnserialnumber',
        'noseri'
      ].includes(h)
    );

    let dataRows: string[][];
    let headerMap: { [field: string]: number } | null = null;

    if (isFirstRowHeader) {
      headerMap = resolveHeaderColumnMap(parsedMatrix[0]);
      dataRows = parsedMatrix.slice(1).filter(row => row.some(c => c && c.trim().length > 0));
    } else {
      dataRows = parsedMatrix.filter(row => row.some(c => c && c.trim().length > 0));
    }

    const cleanCell = (val: any): string => {
      if (val === undefined || val === null) return '';
      const s = String(val).trim();
      return s === '-' || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined' ? '' : s;
    };

    const resultRows: WmsItem[] = dataRows.map((row, rowIdx) => {
      let id_wms = '';
      let tujuan = '';
      let item_code = '';
      let item_name = '';
      let category = '';
      let location = '';
      let location_type = '';
      let first_qty = 0;
      let last_qty = 0;
      let uom = '';
      let qty_convert = 0;
      let uom_convert = '';
      let lpn_serial_number = '';
      let batch = '';
      let vendor_batch = '';
      let sloc = '';
      let expired_date = '';
      let destination_code = '';
      let qc_code = '';
      let user_tally = '';
      let shelf_life = '';
      let source = '';
      let status: 'Cek' | 'Ada' | 'Beda' | 'Tidak' = 'Cek';
      let note = '';

      if (headerMap) {
        const getFromHeader = (field: keyof WmsItem): string => {
          const mappedIdx = headerMap![field];
          if (mappedIdx !== undefined && mappedIdx < row.length && row[mappedIdx] !== undefined) {
            return cleanCell(row[mappedIdx]);
          }
          return '';
        };

        id_wms = getFromHeader('id_wms');
        status = normalizeStatus(getFromHeader('status'));
        item_code = getFromHeader('item_code');
        item_name = getFromHeader('item_name');
        category = getFromHeader('category');
        location = getFromHeader('location');
        location_type = getFromHeader('location_type');
        last_qty = cleanNumber(getFromHeader('last_qty'));
        first_qty = cleanNumber(getFromHeader('first_qty')) || last_qty;
        uom = getFromHeader('uom');
        qty_convert = cleanNumber(getFromHeader('qty_convert'));
        uom_convert = getFromHeader('uom_convert');
        lpn_serial_number = getFromHeader('lpn_serial_number');
        batch = getFromHeader('batch');
        vendor_batch = getFromHeader('vendor_batch');
        sloc = getFromHeader('sloc');
        expired_date = parseDateToIso(getFromHeader('expired_date'));
        destination_code = getFromHeader('destination_code');
        qc_code = getFromHeader('qc_code');
        user_tally = getFromHeader('user_tally');
        shelf_life = getFromHeader('shelf_life');
        source = getFromHeader('source');
        note = getFromHeader('note');
        tujuan = getFromHeader('tujuan');
      } else {
        const rawCell0 = (row[0] || '').trim();
        const rawCell1 = (row[1] || '').trim();
        const isFirstColRowNumber =
          /^\d{1,4}$/.test(rawCell0) &&
          (/^[A-Za-z0-9._/-]{4,}$/.test(rawCell1) ||
            rawCell1.toUpperCase().startsWith('SKU') ||
            rawCell1.toUpperCase().startsWith('FG') ||
            rawCell1.toUpperCase().startsWith('WMS-') ||
            rawCell1.toUpperCase().startsWith('CKF-') ||
            rawCell1.toUpperCase().startsWith('PEN-') ||
            rawCell1.length >= 4 ||
            barangMap.has(rawCell1.toLowerCase()));

        const r = isFirstColRowNumber ? row.slice(1) : row;
        const colCount = r.length;
        const getCol = (idx: number) => (idx < r.length && r[idx] !== undefined ? cleanCell(r[idx]) : '');

        if (colCount >= 16) {
          const cell0 = getCol(0);
          const startsWithId =
            cell0.toUpperCase().startsWith('WMS-') ||
            cell0.toUpperCase().startsWith('CKF-') ||
            cell0.toUpperCase().startsWith('PEN-') ||
            cell0.toUpperCase().startsWith('PMS-');

          if (startsWithId) {
            id_wms = getCol(0);
            if (['ada', 'beda', 'tidak', 'cek', 'good', 'reject'].includes(getCol(1).toLowerCase())) {
              status = normalizeStatus(getCol(1));
              item_code = getCol(2);
              item_name = getCol(3);
              category = getCol(4);
              location = getCol(5);
              location_type = getCol(6);
              first_qty = cleanNumber(getCol(7));
              last_qty = cleanNumber(getCol(8)) || first_qty;
              uom = getCol(9);
              qty_convert = cleanNumber(getCol(10));
              uom_convert = getCol(11);
              lpn_serial_number = getCol(12);
              batch = getCol(13);
              vendor_batch = getCol(14);
              sloc = getCol(15);
              expired_date = parseDateToIso(getCol(16));
              destination_code = getCol(17);
              qc_code = getCol(18);
              user_tally = getCol(19);
              shelf_life = getCol(20);
              source = getCol(21);
              note = getCol(22);
              tujuan = getCol(23);
            } else {
              item_code = getCol(1);
              item_name = getCol(2);
              category = getCol(3);
              location = getCol(4);
              location_type = getCol(5);
              first_qty = cleanNumber(getCol(6));
              last_qty = cleanNumber(getCol(7)) || first_qty;
              uom = getCol(8);
              qty_convert = cleanNumber(getCol(9));
              uom_convert = getCol(10);
              lpn_serial_number = getCol(11);
              batch = getCol(12);
              vendor_batch = getCol(13);
              sloc = getCol(14);
              expired_date = parseDateToIso(getCol(15));
              destination_code = getCol(16);
              qc_code = getCol(17);
              user_tally = getCol(18);
              shelf_life = getCol(19);
              source = getCol(20);
              status = normalizeStatus(getCol(21));
              note = getCol(22);
              tujuan = getCol(23);
            }
          } else {
            item_code = getCol(0);
            item_name = getCol(1);
            category = getCol(2);
            location = getCol(3);

            const cell4IsNum = /^[0-9.,-]+$/.test(getCol(4)) && getCol(4).length > 0;

            if (cell4IsNum) {
              first_qty = cleanNumber(getCol(4));
              last_qty = cleanNumber(getCol(5)) || first_qty;
              uom = getCol(6);
              qty_convert = cleanNumber(getCol(7));
              uom_convert = getCol(8);
              lpn_serial_number = getCol(9);
              batch = getCol(10);
              vendor_batch = getCol(11);
              sloc = getCol(12);
              expired_date = parseDateToIso(getCol(13));
              destination_code = getCol(14);
              qc_code = getCol(15);
              source = getCol(16);
              status = normalizeStatus(getCol(17));
              user_tally = getCol(18);
              shelf_life = getCol(19);
              note = getCol(21) || getCol(20);
              tujuan = getCol(22);
            } else {
              location_type = getCol(4);
              first_qty = cleanNumber(getCol(5));
              last_qty = cleanNumber(getCol(6)) || first_qty;
              uom = getCol(7);
              qty_convert = cleanNumber(getCol(8));
              uom_convert = getCol(9);
              lpn_serial_number = getCol(10);
              batch = getCol(11);
              vendor_batch = getCol(12);
              sloc = getCol(13);
              expired_date = parseDateToIso(getCol(14));
              destination_code = getCol(15);
              qc_code = getCol(16);
              user_tally = getCol(17);
              shelf_life = getCol(18);
              source = getCol(19);
              status = normalizeStatus(getCol(20));
              note = getCol(21);
              tujuan = getCol(22);
            }
          }
        } else if (colCount >= 8 && colCount <= 15) {
          const c0 = getCol(0).toLowerCase();
          const c1 = getCol(1).toUpperCase();
          const isStatusFirst =
            ['ada', 'beda', 'tidak', 'cek', 'good', 'reject', 'ok', 'pass'].includes(c0) ||
            c1.includes('WH') ||
            c1.includes('RAK') ||
            c1.includes('BIN') ||
            c1.includes('CKB') ||
            c1.includes('SL');

          if (isStatusFirst) {
            status = normalizeStatus(getCol(0));
            location = getCol(1);
            item_code = getCol(2);
            item_name = getCol(3);
            last_qty = cleanNumber(getCol(4));
            first_qty = last_qty;
            uom = getCol(5);
            qty_convert = cleanNumber(getCol(6));
            batch = getCol(7);
            expired_date = parseDateToIso(getCol(8));
            note = getCol(9);
            tujuan = getCol(10);
          } else {
            item_code = getCol(0);
            item_name = getCol(1);
            location = getCol(2);
            last_qty = cleanNumber(getCol(3));
            first_qty = last_qty;
            uom = getCol(4);
            qty_convert = cleanNumber(getCol(5));
            batch = getCol(6);
            expired_date = parseDateToIso(getCol(7));
            status = normalizeStatus(getCol(8));
            note = getCol(9);
            tujuan = getCol(10);
          }
        } else {
          item_code = getCol(0);
          if (colCount >= 2) {
            if (/^[0-9.,-]+$/.test(getCol(1))) {
              last_qty = cleanNumber(getCol(1));
              first_qty = last_qty;
            } else {
              item_name = getCol(1);
            }
          }
          if (colCount >= 3) {
            if (/^[0-9.,-]+$/.test(getCol(2))) {
              last_qty = cleanNumber(getCol(2));
              first_qty = last_qty;
            } else {
              batch = getCol(2);
            }
          }
          if (colCount >= 4) {
            batch = getCol(3) || batch;
          }
          if (colCount >= 5) {
            expired_date = parseDateToIso(getCol(4));
          }
        }
      }

      const matchedMaster = item_code ? barangMap.get(item_code.toLowerCase()) : undefined;
      if (matchedMaster) {
        if (!item_name) item_name = matchedMaster.item_name;
        if (!category && matchedMaster.category) category = matchedMaster.category;
        if (!uom && matchedMaster.uom) uom = matchedMaster.uom;
      }

      const randomSuffix = Math.floor(1000 + Math.random() * 9000);
      const rowId = id_wms || `WMS-${datePrefix}-${randomSuffix}-${String(rowIdx + 1).padStart(3, '0')}`;

      return {
        id_wms: rowId,
        tujuan: tujuan || activeDefaultTujuan || '',
        item_code: item_code,
        item_name: item_name,
        category: category,
        location: location,
        location_type: location_type,
        first_qty: first_qty || last_qty || 0,
        last_qty: last_qty || 0,
        uom: uom,
        qty_convert: qty_convert || 0,
        uom_convert: uom_convert,
        lpn_serial_number: lpn_serial_number,
        batch: batch,
        vendor_batch: vendor_batch,
        sloc: sloc,
        expired_date: expired_date,
        destination_code: destination_code,
        qc_code: qc_code,
        user_tally: user_tally,
        shelf_life: shelf_life,
        source: source,
        user_input: currentUser?.nama || 'Operator',
        tanggal_update: nowIso,
        status: status || 'Cek',
        note: note,
        created_at: nowIso,
        updated_at: nowIso
      };
    });

    const validRows = resultRows.filter(r => r.item_code || r.item_name || r.location || r.batch || (r.last_qty || 0) > 0);
    setPastedRows(validRows);
  };

  const handleUpdatePastedRow = (index: number, field: keyof WmsItem, value: any) => {
    setPastedRows(prev => {
      const updated = [...prev];
      const row = { ...updated[index], [field]: value };

      if (field === 'item_code' && value) {
        const match = barangList.find(b => b.item_code.toLowerCase() === String(value).trim().toLowerCase());
        if (match) {
          row.item_name = match.item_name;
          if (match.category) row.category = match.category;
          if (match.uom) row.uom = match.uom;
        }
      }

      if ((field === 'batch' || field === 'item_code' || field === 'item_name') && row.batch && row.batch !== '-') {
        const calc = getEdIsoDateString(row.item_code, row.item_name, row.batch);
        if (calc && calc.isoDate) {
          row.expired_date = calc.isoDate;
        }
      }

      updated[index] = row;
      return updated;
    });
  };

  const handleDeletePastedRow = (index: number) => {
    setPastedRows(prev => prev.filter((_, i) => i !== index));
  };

  // Safe Batch Upsert Engine
  const safeBatchUpsertWms = async (
    rows: WmsItem[],
    chunkSize = 200,
    onProgress?: (processed: number, total: number, pct: number) => void
  ): Promise<{ successCount: number; error: string | null }> => {
    if (!isSupabaseConfigured || rows.length === 0) {
      return { successCount: rows.length, error: null };
    }

    let totalProcessed = 0;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize).map(r => ({
        ...r,
        expired_date:
          normalizeToIsoDate(r.expired_date) || (r.expired_date && r.expired_date !== '-' ? r.expired_date : null),
        created_at: r.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      }));

      try {
        const { error } = await supabase.from('data_wms').upsert(chunk as any, { onConflict: 'id_wms' });
        if (error) {
          console.warn('Chunk upsert warning, retrying individually:', error);
          for (const item of chunk) {
            try {
              await supabase.from('data_wms').upsert(item as any, { onConflict: 'id_wms' });
            } catch {}
          }
        }
      } catch (err: any) {
        console.error('Batch upsert error:', err);
      }
      totalProcessed += chunk.length;
      if (onProgress) {
        const pct = Math.min(100, Math.round((totalProcessed / rows.length) * 100));
        onProgress(totalProcessed, rows.length, pct);
      }
    }

    return { successCount: totalProcessed, error: null };
  };

  // Commit Pasted Rows to DB and State
  const handleCommitPastedRows = async () => {
    if (pastedRows.length === 0) {
      showToast('Data Kosong', 'Tidak ada data untuk disimpan', 'warning');
      return;
    }

    const rowsWithoutTujuan = pastedRows.filter(r => !r.tujuan || !r.tujuan.trim());
    if (rowsWithoutTujuan.length > 0) {
      showToast(
        'Tujuan Wajib Diisi!',
        `Terdapat ${rowsWithoutTujuan.length} baris yang belum memiliki Tujuan. Silakan lengkapi kolom Tujuan terlebih dahulu sebelum menyimpan.`,
        'danger'
      );
      return;
    }

    setIsSavingPastedRows(true);
    setPasteSaveProgress({
      current: 0,
      total: pastedRows.length,
      percentage: 0,
      statusText: 'Menyiapkan data WMS...'
    });

    const nowIso = new Date().toISOString();
    const datePrefix = nowIso.slice(0, 10).replace(/-/g, '');

    const finalRows: WmsItem[] = pastedRows.map((item, idx) => {
      const uniqueSuffix = Math.floor(10000 + Math.random() * 90000);
      const generatedId = `WMS-${datePrefix}-${uniqueSuffix}-${String(idx + 1).padStart(4, '0')}`;

      return {
        ...item,
        id_wms: item.id_wms && !item.id_wms.includes('WMS-') ? generatedId : item.id_wms || generatedId,
        category: item.category || '',
        first_qty: Number(item.first_qty) || Number(item.last_qty) || 0,
        vendor_batch: item.vendor_batch || '',
        destination_code: item.destination_code || '',
        qc_code: item.qc_code || '',
        user_tally: item.user_tally || '',
        source: item.source || '',
        last_qty: Number(item.last_qty) || 0,
        qty_convert: Number(item.qty_convert) || 0,
        user_input: currentUser?.nama || 'Operator',
        tanggal_update: nowIso,
        created_at: nowIso,
        updated_at: nowIso
      };
    });

    finalRows.forEach(item => recentlyDeletedAtRef.current.delete(item.id_wms));
    setWmsList(prev => {
      const existingMap = new Map(prev.map(p => [p.id_wms, p]));
      finalRows.forEach(item => existingMap.set(item.id_wms, item));
      return Array.from(existingMap.values());
    });

    if (isSupabaseConfigured) {
      setPasteSaveProgress({
        current: 0,
        total: finalRows.length,
        percentage: 0,
        statusText: 'Mengunggah ke database...'
      });

      await safeBatchUpsertWms(finalRows, 150, (proc, tot, pct) => {
        setPasteSaveProgress({
          current: proc,
          total: tot,
          percentage: pct,
          statusText: `Mengunggah ke database (${proc} / ${tot})...`
        });
      });
    }

    setIsSavingPastedRows(false);
    setShowPasteModal(false);
    setPastedRawText('');
    setPastedRows([]);
    showToast('Data WMS Berhasil Disimpan!', `${finalRows.length} baris data WMS siap diproses`, 'success');
  };

  // =========================================================================
  // LOGIKA UPLOAD EXCEL (FILE IMPORT)
  // =========================================================================

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setExcelFileName(file.name);
    setIsProcessingExcel(true);

    const reader = new FileReader();
    reader.onload = evt => {
      try {
        const bstr = evt.target?.result;
        const wb = XLSX.read(bstr, { type: 'binary', cellDates: true });
        const wsName = wb.SheetNames[0];
        const ws = wb.Sheets[wsName];

        const rawData: any[] = XLSX.utils.sheet_to_json(ws, { defval: '' });
        if (rawData.length === 0) {
          showToast('File Kosong', 'File Excel yang dipilih tidak memuat data baris', 'warning');
          setIsProcessingExcel(false);
          return;
        }

        const nowIso = new Date().toISOString();
        const datePrefix = nowIso.slice(0, 10).replace(/-/g, '');

        const barangMap = new Map<string, DataBarang>();
        barangList.forEach(b => {
          if (b.item_code) barangMap.set(b.item_code.trim().toLowerCase(), b);
        });

        const keys = rawData.length > 0 ? Object.keys(rawData[0]) : [];
        const fileColMap = resolveHeaderColumnMap(keys);

        const parsed: WmsItem[] = rawData
          .map((row, idx) => {
            const getVal = (field: keyof WmsItem): string => {
              const mappedIdx = fileColMap[field];
              if (mappedIdx !== undefined && keys[mappedIdx]) {
                const k = keys[mappedIdx];
                const v = String(row[k] || '').trim();
                return v === '-' || v.toLowerCase() === 'null' || v.toLowerCase() === 'undefined' ? '' : v;
              }
              return '';
            };

            const itemCode = getVal('item_code');
            let itemName = getVal('item_name');
            const matchedMaster = itemCode ? barangMap.get(itemCode.toLowerCase()) : undefined;
            if (matchedMaster && !itemName) {
              itemName = matchedMaster.item_name;
            }

            const batchVal = getVal('batch');
            const expDateVal = parseDateToIso(getVal('expired_date'));

            let lpnVal = getVal('lpn_serial_number');
            if (!lpnVal) {
              const lpnSynonymKeys = [
                'lpn_serial_number',
                'snlpn',
                'lpnsn',
                'lpn',
                'sn',
                'serialnumber',
                'serial_number',
                'serial',
                'noseri',
                'palletid',
                'pallet'
              ];
              for (const k of keys) {
                const normK = normalizeKey(k);
                if (lpnSynonymKeys.includes(normK)) {
                  const v = String(row[k] || '').trim();
                  if (v && v !== '-' && v.toLowerCase() !== 'null' && v.toLowerCase() !== 'undefined') {
                    lpnVal = v;
                    break;
                  }
                }
              }
            }

            const lastQtyNum = Number(getVal('last_qty').replace(/[^0-9.-]/g, '')) || 0;
            const firstQtyNum = Number(getVal('first_qty').replace(/[^0-9.-]/g, '')) || lastQtyNum;
            const qtyConvNum = Number(getVal('qty_convert').replace(/[^0-9.-]/g, '')) || 0;

            const randomSuffix = Math.floor(1000 + Math.random() * 9000);
            const rowId = `WMS-${datePrefix}-${randomSuffix}-${String(idx + 1).padStart(3, '0')}`;

            return {
              id_wms: getVal('id_wms') || rowId,
              tujuan: getVal('tujuan') || excelUploadTujuan || '',
              item_code: itemCode,
              item_name: itemName || matchedMaster?.item_name || '',
              category: getVal('category') || matchedMaster?.category || '',
              location: getVal('location') || '',
              location_type: getVal('location_type') || '',
              first_qty: firstQtyNum,
              last_qty: lastQtyNum,
              uom: getVal('uom') || matchedMaster?.uom || '',
              qty_convert: qtyConvNum,
              uom_convert: getVal('uom_convert') || '',
              lpn_serial_number: lpnVal || '',
              batch: batchVal,
              vendor_batch: getVal('vendor_batch') || '',
              sloc: getVal('sloc') || '',
              expired_date: expDateVal,
              destination_code: getVal('destination_code') || '',
              qc_code: getVal('qc_code') || '',
              user_tally: getVal('user_tally') || '',
              shelf_life: getVal('shelf_life') || '',
              source: getVal('source') || '',
              user_input: currentUser?.nama || 'Operator',
              tanggal_update: nowIso,
              status: (() => {
                const rawSt = (getVal('status') || '').trim();
                if (rawSt.toLowerCase() === 'ada') return 'Ada';
                if (rawSt.toLowerCase() === 'beda' || rawSt.toLowerCase() === 'selisih') return 'Beda';
                if (rawSt.toLowerCase() === 'tidak' || rawSt.toLowerCase() === 'reject' || rawSt.toLowerCase() === 'musnah')
                  return 'Tidak';
                return 'Cek';
              })(),
              note: getVal('note') || '',
              created_at: nowIso,
              updated_at: nowIso
            };
          })
          .filter(r => r.item_code || r.item_name || r.location || r.batch || (r.last_qty || 0) > 0);

        setParsedExcelRows(parsed);
        showToast('File Excel Terbaca', `${parsed.length} baris data berhasil dimuat`, 'info');
      } catch (err: any) {
        console.error('Error reading Excel file:', err);
        showToast('Gagal Membaca Excel', err?.message || 'Pastikan file Excel memiliki format yang valid', 'danger');
      } finally {
        setIsProcessingExcel(false);
      }
    };
    reader.readAsBinaryString(file);
  };

  const handleCommitExcelImport = async () => {
    if (parsedExcelRows.length === 0) {
      showToast('Data Kosong', 'Tidak ada data hasil upload yang siap disimpan', 'warning');
      return;
    }

    setUploadProgress({
      isUploading: true,
      current: 0,
      total: parsedExcelRows.length,
      percentage: 0,
      statusText: 'Menyimpan data ke database...'
    });

    const nowIso = new Date().toISOString();
    const datePrefix = nowIso.slice(0, 10).replace(/-/g, '');

    const finalRows: WmsItem[] = parsedExcelRows.map((item, idx) => {
      const uniqueSuffix = Math.floor(10000 + Math.random() * 90000);
      const generatedId = `WMS-${datePrefix}-${uniqueSuffix}-${String(idx + 1).padStart(4, '0')}`;

      return {
        ...item,
        id_wms: item.id_wms && !item.id_wms.includes('WMS-') ? generatedId : item.id_wms || generatedId,
        tujuan: excelUploadTujuan ? excelUploadTujuan : item.tujuan,
        user_input: currentUser?.nama || 'Operator',
        tanggal_update: nowIso,
        created_at: nowIso,
        updated_at: nowIso
      };
    });

    finalRows.forEach(item => recentlyDeletedAtRef.current.delete(item.id_wms));
    setWmsList(prev => {
      const existingMap = new Map(prev.map(p => [p.id_wms, p]));
      finalRows.forEach(item => existingMap.set(item.id_wms, item));
      return Array.from(existingMap.values());
    });

    if (isSupabaseConfigured) {
      await safeBatchUpsertWms(finalRows, 150, (proc, tot, pct) => {
        setUploadProgress({
          isUploading: true,
          current: proc,
          total: tot,
          percentage: pct,
          statusText: `Mengunggah ke database (${proc} / ${tot})...`
        });
      });
    }

    setUploadProgress({ isUploading: false, current: 0, total: 0, percentage: 0, statusText: '' });
    setShowExcelModal(false);
    setParsedExcelRows([]);
    setExcelFileName('');
    showToast('Upload Excel Berhasil!', `${finalRows.length} baris data WMS berhasil disimpan`, 'success');
  };

  return (
    <div className="space-y-3 text-slate-800">
      {/* SUPABASE ERROR / MISSING TABLE BANNER */}
      {lastSupabaseError && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <Database size={16} className="text-amber-600 shrink-0" />
            <span className="font-semibold">{lastSupabaseError}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowSqlModal(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs cursor-pointer transition-colors"
            >
              <Code size={13} />
              <span>SQL Editor</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsRefreshing(true);
                fetchWmsData();
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-300 text-amber-900 font-bold text-xs cursor-pointer transition-colors"
            >
              <RefreshCw size={12} className={isRefreshing ? 'animate-spin' : ''} />
              <span>Coba Lagi</span>
            </button>
          </div>
        </div>
      )}

      {/* ACTION TOOLBAR BUTTONS (Desktop Only) */}
      <div className="hidden lg:flex p-2.5 rounded-xl bg-white border border-slate-200 shadow-2xs flex-wrap items-center justify-between gap-2">
        {/* Left Side: CRUD & Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Tambah WMS (Paste dari Excel) */}
          <button
            onClick={handleOpenPasteModal}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-black shadow-2xs transition-all cursor-pointer"
            title="Tambah Data WMS (Paste Massal dari Excel)"
          >
            <ClipboardPaste size={14} />
            <span>Tambah WMS</span>
          </button>

          {/* Form Input Manual */}
          <button
            onClick={handleOpenAddModal}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-cyan-50 hover:bg-cyan-100 border border-cyan-200 text-cyan-800 text-xs font-bold transition-all cursor-pointer"
            title="Input Data WMS Satu per Satu (Form Manual)"
          >
            <Plus size={13} />
            <span>Manual Form</span>
          </button>

          {/* Scan LPN (Kamera / Barcode Pistol -> Otomatis Ubah Status ke Ada) */}
          <button
            type="button"
            onClick={() => setShowLpnScannerModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-black shadow-2xs transition-all cursor-pointer whitespace-nowrap shrink-0"
            title="Scan QR / Barcode SN/LPN untuk cari item dan otomatis ubah status ke Ada"
          >
            <ScanLine size={14} className="text-cyan-400" />
            <span>Scan LPN</span>
          </button>

          {/* Tombol Pindah Massal (Bulk Transfer) */}
          <button
            onClick={() => {
              if (selectedIds.length === 0) {
                showToast('Pilih Data', 'Centang minimal satu data WMS untuk dipindahkan massal', 'warning');
                return;
              }
              setShowBulkTransferModal(true);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-black shadow-2xs transition-all cursor-pointer ${
              selectedIds.length > 0
                ? 'bg-cyan-700 hover:bg-cyan-800 text-white animate-pulse'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200'
            }`}
            title="Pindahkan Data Terpilih ke Modul Lain"
          >
            <ArrowRightLeft size={13} />
            <span>Pindah Massal ({selectedIds.length})</span>
          </button>

          {/* Ubah Status Massal */}
          <button
            onClick={() => {
              if (selectedIds.length === 0) {
                showToast('Pilih Data', 'Centang data terlebih dahulu untuk ubah status massal', 'warning');
                return;
              }
              setShowBulkStatusModal(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-all cursor-pointer"
            title="Ubah Status Massal untuk Data Terpilih"
          >
            <CheckSquare size={13} className="text-emerald-600" />
            <span>Ubah Status ({selectedIds.length})</span>
          </button>

          {/* Upload Excel */}
          <button
            onClick={() => {
              if (barangList.length === 0) fetchMasterData();
              setShowExcelModal(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold transition-all cursor-pointer"
            title="Upload File Excel WMS"
          >
            <Upload size={13} />
            <span>Upload Excel</span>
          </button>

          {/* Download Template Excel */}
          <button
            onClick={downloadExcelTemplate}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 text-xs font-bold transition-all cursor-pointer"
            title="Download Template Format Excel Sesuai Kolom Database"
          >
            <FileSpreadsheet size={13} className="text-emerald-700" />
            <span>Template</span>
          </button>

          {/* Export Excel */}
          <button
            onClick={exportDataToExcel}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 text-xs font-bold transition-all cursor-pointer"
            title="Ekspor Data WMS ke File Excel"
          >
            <Download size={13} className="text-blue-700" />
            <span>Ekspor Excel</span>
          </button>
        </div>

        {/* Right Side: Bulk Delete (Admin), SQL Schema & Refresh */}
        <div className="flex items-center gap-1.5">
          {selectedIds.length > 0 && isSuperAdmin && (
            <button
              onClick={handleBulkDelete}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-bold transition-all cursor-pointer"
              title="Hapus Data Terpilih"
            >
              <Trash2 size={13} />
              <span>Hapus ({selectedIds.length})</span>
            </button>
          )}

          {isSuperAdmin && (
            <button
              type="button"
              onClick={() => setShowSqlModal(true)}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-600 text-xs font-bold transition-all cursor-pointer"
              title="Lihat Skrip SQL Editor Supabase (public.data_wms)"
            >
              <Code size={13} className="text-cyan-700" />
              <span>SQL</span>
            </button>
          )}

          <button
            onClick={() => {
              setIsRefreshing(true);
              fetchWmsData({ forceFresh: true });
            }}
            disabled={isLoading || isRefreshing}
            className="p-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 transition-colors cursor-pointer disabled:opacity-50"
            title="Muat Ulang Data"
          >
            <RefreshCw size={13} className={isLoading || isRefreshing ? 'animate-spin text-cyan-600' : ''} />
          </button>
        </div>
      </div>

      {/* FILTER & SEARCH BAR */}
      <div className="p-3 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-2.5">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          {/* Search Input */}
          <div className="relative flex-1">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
              placeholder="Cari SN/LPN, SKU, Nama Barang, Batch, Lokasi, Status, Note, Tujuan..."
              className="w-full pl-8 pr-10 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs focus:bg-white focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-medium"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Mobile / Quick Scan LPN Trigger */}
          <button
            type="button"
            onClick={() => setShowLpnScannerModal(true)}
            className="inline-flex lg:hidden items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-black shadow-2xs transition-colors cursor-pointer whitespace-nowrap shrink-0"
            title="Scan QR / Barcode SN/LPN otomatis set Ada"
          >
            <ScanLine size={14} className="text-cyan-400" />
            <span>Scan LPN</span>
          </button>

          {/* Searchable Location Filter */}
          <div className="relative min-w-[140px] sm:w-44">
            <MapPin
              size={13}
              className={`absolute left-2.5 top-1/2 -translate-y-1/2 transition-colors ${
                isLocationFiltered ? 'text-cyan-600' : 'text-slate-400'
              }`}
            />
            <input
              ref={locationInputRef}
              type="text"
              list="wms-location-suggestions"
              value={locationFilter}
              onChange={e => {
                setLocationFilter(e.target.value);
                setCurrentPage(1);
              }}
              placeholder="Cari Lokasi..."
              className={`w-full pl-7 pr-7 py-1.5 rounded-lg border text-xs font-bold transition-all focus:bg-white focus:outline-none focus:ring-1.5 focus:ring-cyan-500 ${
                isLocationFiltered
                  ? 'border-cyan-300 bg-cyan-50 text-cyan-900 placeholder:text-cyan-400'
                  : 'border-slate-200 bg-slate-50 text-slate-700 placeholder:text-slate-400'
              }`}
            />
            <datalist id="wms-location-suggestions">
              {locationSuggestions.map(loc => (
                <option key={loc} value={loc} />
              ))}
            </datalist>
            {locationFilter && (
              <button
                type="button"
                onClick={() => {
                  setLocationFilter('');
                  setCurrentPage(1);
                }}
                title="Reset filter lokasi"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-cyan-600 transition-colors p-0.5 rounded cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Button Hide / Unhide Kolom Lokasi */}
          <button
            type="button"
            onClick={() => setShowLocationColumn(prev => !prev)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-all cursor-pointer whitespace-nowrap shadow-2xs ${
              showLocationColumn
                ? 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                : 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-300 ring-1 ring-amber-400/50'
            }`}
            title={showLocationColumn ? 'Sembunyikan kolom Lokasi pada tabel' : 'Tampilkan kembali kolom Lokasi pada tabel'}
          >
            {showLocationColumn ? (
              <>
                <EyeOff size={13} className="text-slate-500" />
                <span>Hide Lokasi</span>
              </>
            ) : (
              <>
                <Eye size={13} className="text-amber-700" />
                <span>Unhide Lokasi</span>
              </>
            )}
          </button>

          {/* Button Hide / Unhide Kolom SN/LPN */}
          <button
            type="button"
            onClick={() => setShowLpnColumn(prev => !prev)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-all cursor-pointer whitespace-nowrap shadow-2xs ${
              showLpnColumn
                ? 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                : 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-300 ring-1 ring-amber-400/50'
            }`}
            title={showLpnColumn ? 'Sembunyikan kolom SN/LPN pada tabel' : 'Tampilkan kembali kolom SN/LPN pada tabel'}
          >
            {showLpnColumn ? (
              <>
                <EyeOff size={13} className="text-slate-500" />
                <span>Hide SN/LPN</span>
              </>
            ) : (
              <>
                <Eye size={13} className="text-amber-700" />
                <span>Unhide SN/LPN</span>
              </>
            )}
          </button>

          {/* Quick Filter: Status */}
          <select
            value={statusFilter}
            onChange={e => {
              setStatusFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
          >
            <option value="ALL">Semua Status ({uniqueStatuses.length})</option>
            {uniqueStatuses.map(st => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>

          {/* Quick Filter: Tujuan */}
          <select
            value={tujuanFilter}
            onChange={e => {
              setTujuanFilter(e.target.value);
              setCurrentPage(1);
            }}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
          >
            <option value="ALL">Semua Tujuan</option>
            {uniqueTujuanList.map(tj => (
              <option key={tj} value={tj}>
                {tj}
              </option>
            ))}
          </select>

          {/* Selection Actions & Mobile Controls */}
          <div className="flex items-center gap-1">
            <button
              onClick={handleSelectAllFiltered}
              className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-all cursor-pointer whitespace-nowrap"
            >
              Pilih Semua ({filteredWms.length})
            </button>
            {selectedIds.length > 0 && (
              <button
                onClick={() => setSelectedIds([])}
                className="px-2 py-1.5 rounded-lg text-cyan-700 hover:bg-cyan-50 text-xs font-bold transition-all cursor-pointer whitespace-nowrap"
              >
                Batal ({selectedIds.length})
              </button>
            )}
            {selectedIds.length > 0 && isSuperAdmin && (
              <button
                onClick={handleBulkDelete}
                className="inline-flex lg:hidden items-center gap-1 px-2 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-bold transition-all cursor-pointer"
                title="Hapus Data Terpilih"
              >
                <Trash2 size={13} />
                <span>Hapus ({selectedIds.length})</span>
              </button>
            )}
            <button
              onClick={() => {
                setIsRefreshing(true);
                fetchWmsData({ forceFresh: true });
              }}
              disabled={isLoading || isRefreshing}
              className="lg:hidden p-1.5 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 transition-colors cursor-pointer disabled:opacity-50"
              title="Muat Ulang Data"
            >
              <RefreshCw size={13} className={isLoading || isRefreshing ? 'animate-spin text-cyan-600' : ''} />
            </button>
          </div>
        </div>
      </div>

      {/* DATA TABLE */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-800 text-white font-bold border-b border-slate-700 select-none">
                <th className="px-2 py-1.5 w-10 text-center">
                  <input
                    type="checkbox"
                    checked={isAllCurrentPageSelected}
                    onChange={handleSelectAllCurrentPage}
                    className="rounded text-cyan-600 focus:ring-cyan-500 cursor-pointer"
                  />
                </th>
                <th
                  className="px-2.5 py-1.5 whitespace-nowrap text-center text-slate-300 font-bold"
                  title="Status WMS (tidak disortir otomatis)"
                >
                  <div className="flex items-center justify-center gap-1">
                    <span>STATUS</span>
                  </div>
                </th>
                {showLocationColumn && (
                  <th
                    onClick={() => handleSortColumn('location')}
                    className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                    title="Klik untuk sort Location"
                  >
                    <div className="flex items-center gap-1">
                      <span>LOCATION</span>
                      {sortField === 'location' ? (
                        sortOrder === 'asc' ? (
                          <ArrowUp size={12} className="text-cyan-400" />
                        ) : (
                          <ArrowDown size={12} className="text-cyan-400" />
                        )
                      ) : (
                        <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                      )}
                    </div>
                  </th>
                )}
                <th
                  onClick={() => handleSortColumn('item_name')}
                  className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Item Name"
                >
                  <div className="flex items-center gap-1">
                    <span>ITEM NAME</span>
                    {sortField === 'item_name' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                <th
                  onClick={() => handleSortColumn('last_qty')}
                  className="px-2.5 py-1.5 whitespace-nowrap text-right cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Last Qty"
                >
                  <div className="flex items-center justify-end gap-1">
                    <span>LAST QTY</span>
                    {sortField === 'last_qty' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                <th
                  onClick={() => handleSortColumn('qty_convert')}
                  className="px-2.5 py-1.5 whitespace-nowrap text-right cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Qty Convert"
                >
                  <div className="flex items-center justify-end gap-1">
                    <span>QTY CONVERT</span>
                    {sortField === 'qty_convert' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                {showLpnColumn && (
                  <th
                    onClick={() => handleSortColumn('lpn_serial_number')}
                    className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                    title="Klik untuk sort SN / LPN"
                  >
                    <div className="flex items-center gap-1">
                      <span>SN / LPN</span>
                      {sortField === 'lpn_serial_number' ? (
                        sortOrder === 'asc' ? (
                          <ArrowUp size={12} className="text-cyan-400" />
                        ) : (
                          <ArrowDown size={12} className="text-cyan-400" />
                        )
                      ) : (
                        <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                      )}
                    </div>
                  </th>
                )}
                <th
                  onClick={() => handleSortColumn('batch')}
                  className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Batch"
                >
                  <div className="flex items-center gap-1">
                    <span>BATCH</span>
                    {sortField === 'batch' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                <th
                  onClick={() => handleSortColumn('expired_date')}
                  className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Expired Date"
                >
                  <div className="flex items-center gap-1">
                    <span>EXPIRED DATE</span>
                    {sortField === 'expired_date' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                <th className="px-2.5 py-1.5 whitespace-nowrap">NOTE</th>
                <th
                  onClick={() => handleSortColumn('tujuan')}
                  className="px-2.5 py-1.5 whitespace-nowrap cursor-pointer hover:bg-slate-700 transition-colors"
                  title="Klik untuk sort Tujuan"
                >
                  <div className="flex items-center gap-1">
                    <span>TUJUAN</span>
                    {sortField === 'tujuan' ? (
                      sortOrder === 'asc' ? (
                        <ArrowUp size={12} className="text-cyan-400" />
                      ) : (
                        <ArrowDown size={12} className="text-cyan-400" />
                      )
                    ) : (
                      <ArrowUpDown size={11} className="text-slate-500 opacity-60" />
                    )}
                  </div>
                </th>
                <th className="px-2.5 py-1.5 whitespace-nowrap text-center">AKSI</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-medium">
              {isLoading ? (
                Array.from({ length: 8 }).map((_, idx) => (
                  <tr key={`wms-skeleton-${idx}`} className="animate-pulse">
                    <td className="px-2 py-2 text-center">
                      <div className="h-3.5 w-3.5 rounded bg-slate-200 mx-auto" />
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="h-5 w-14 rounded bg-slate-200" />
                    </td>
                    {showLocationColumn && (
                      <td className="px-2.5 py-2">
                        <div className="h-3.5 w-28 rounded bg-slate-200" />
                      </td>
                    )}
                    <td className="px-2.5 py-2">
                      <div className="h-3.5 w-48 rounded bg-slate-200" />
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="h-3.5 w-10 rounded bg-slate-200 ml-auto" />
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="h-3.5 w-14 rounded bg-slate-200 ml-auto" />
                    </td>
                    {showLpnColumn && (
                      <td className="px-2.5 py-2">
                        <div className="h-5 w-24 rounded bg-slate-200" />
                      </td>
                    )}
                    <td className="px-2.5 py-2">
                      <div className="h-3.5 w-20 rounded bg-slate-200" />
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="h-3.5 w-20 rounded bg-slate-200" />
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="h-3.5 w-24 rounded bg-slate-200" />
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="h-3.5 w-20 rounded bg-slate-200" />
                    </td>
                    <td className="px-2 py-2">
                      <div className="h-4 w-16 rounded bg-slate-200 mx-auto" />
                    </td>
                  </tr>
                ))
              ) : paginatedList.length === 0 ? (
                <tr>
                  <td colSpan={10 + (showLocationColumn ? 1 : 0) + (showLpnColumn ? 1 : 0)} className="p-8 text-center text-slate-400">
                    <Boxes size={32} className="mx-auto text-slate-300 mb-2" />
                    Belum ada data WMS.
                  </td>
                </tr>
              ) : (
                paginatedList.map(item => (
                  <WmsTableRow
                    key={item.id_wms}
                    item={item}
                    isSelected={selectedIdSet.has(item.id_wms)}
                    showLocationColumn={showLocationColumn}
                    showLpnColumn={showLpnColumn}
                    onToggleSelect={handleToggleSelectRow}
                    onUpdateStatus={handleUpdateStatusInline}
                    onLocationDoubleClick={handleLocationDoubleClick}
                    onOpenQrModal={handleOpenQrModal}
                    onOpenDetail={handleOpenDetailModal}
                    onOpenEdit={handleOpenEditModal}
                    onOpenDelete={handleOpenDeleteModal}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* PAGINATION */}
        <div className="p-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-600">
          <div className="flex flex-wrap items-center gap-2 tabular-nums">
            <span>
              Menampilkan{' '}
              <span className="font-bold text-slate-800">
                {filteredWms.length === 0
                  ? 0
                  : rowsPerPage === 'ALL'
                  ? `1–${filteredWms.length}`
                  : `${(safeCurrentPage - 1) * rowsPerPage + 1}–${Math.min(
                      safeCurrentPage * rowsPerPage,
                      filteredWms.length
                    )}`}
              </span>{' '}
              dari <span className="font-bold text-slate-800">{filteredWms.length.toLocaleString('id-ID')}</span> baris
            </span>
            {isBackgroundSyncing && (
              <span className="inline-flex items-center gap-1 text-[11px] text-cyan-700 font-medium">
                <RefreshCw size={11} className="animate-spin" />
                <span>Memuat sisa data...</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <select
              value={rowsPerPage}
              onChange={e => {
                setRowsPerPage(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value));
                setCurrentPage(1);
              }}
              aria-label="Jumlah baris per halaman"
              className="px-2 py-1 rounded border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              <option value="25">25 Baris</option>
              <option value="50">50 Baris (Standar)</option>
              <option value="100">100 Baris</option>
              <option value="200">200 Baris</option>
              <option value="ALL">Semua Data</option>
            </select>

            {rowsPerPage !== 'ALL' && totalPages > 1 && (
              <div className="flex items-center gap-1 tabular-nums">
                <button
                  type="button"
                  disabled={safeCurrentPage <= 1}
                  onClick={() => setCurrentPage(1)}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-100 font-semibold cursor-pointer disabled:cursor-default"
                  title="Halaman Pertama"
                >
                  1
                </button>
                <button
                  type="button"
                  disabled={safeCurrentPage <= 1}
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  aria-label="Halaman sebelumnya"
                  className="p-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-100 cursor-pointer disabled:cursor-default"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="px-2 font-bold text-slate-800 whitespace-nowrap">
                  {safeCurrentPage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safeCurrentPage >= totalPages}
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  aria-label="Halaman berikutnya"
                  className="p-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-100 cursor-pointer disabled:cursor-default"
                >
                  <ChevronRight size={14} />
                </button>
                <button
                  type="button"
                  disabled={safeCurrentPage >= totalPages}
                  onClick={() => setCurrentPage(totalPages)}
                  className="px-2 py-1 rounded border border-slate-200 disabled:opacity-40 hover:bg-slate-100 font-semibold cursor-pointer disabled:cursor-default"
                  title="Halaman Terakhir"
                >
                  {totalPages}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* MODAL: SQL EDITOR SUPABASE (public.data_wms) */}
      {/* ========================================================================= */}
      {showSqlModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4 z-[9999] animate-fade-in">
            <div className="bg-white rounded-2xl max-w-3xl w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
              <div className="p-4 bg-slate-800 text-white flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Database size={18} className="text-cyan-400" />
                  <h3 className="font-bold text-sm">SQL Editor Supabase — Tabel public.data_wms</h3>
                </div>
                <button onClick={() => setShowSqlModal(false)} className="text-slate-400 hover:text-white cursor-pointer">
                  <X size={16} />
                </button>
              </div>
              <div className="p-4 space-y-3 overflow-y-auto text-xs">
                <p className="text-slate-600 leading-relaxed m-0">
                  Salin skrip SQL di bawah ini, buka <strong>SQL Editor</strong> di dashboard Supabase Anda, lalu klik{' '}
                  <strong>Run</strong> untuk membuat tabel <code className="font-mono font-bold text-cyan-700">public.data_wms</code>{' '}
                  beserta index, trigger, RLS policy, dan sinkronisasi Realtime.
                </p>
                <pre className="p-3 bg-slate-900 text-slate-100 rounded-xl overflow-x-auto font-mono text-[11px] leading-relaxed max-h-96">
                  {WMS_SCHEMA_SQL}
                </pre>
              </div>
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleCopySqlSchema}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-bold cursor-pointer"
                >
                  {sqlCopied ? <Check size={14} /> : <Copy size={14} />}
                  <span>{sqlCopied ? 'SQL Tersalin!' : 'Salin Skrip SQL'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowSqlModal(false)}
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold cursor-pointer"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ========================================================================= */}
      {/* MODAL: PINDAH MASSAL (BULK TRANSFER) */}
      {/* ========================================================================= */}
      {showBulkTransferModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-4 bg-slate-800 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ArrowRightLeft size={18} className="text-cyan-400" />
                <h3 className="font-bold text-sm">Pindah Massal ke Modul Lain</h3>
              </div>
              <button onClick={() => setShowBulkTransferModal(false)} className="text-slate-400 hover:text-white">
                <X size={16} />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <div className="p-3 bg-cyan-50 border border-cyan-200 rounded-xl text-xs text-cyan-900">
                <p className="font-bold mb-1">Konfirmasi Transfer Data Massal</p>
                <p>
                  Sebanyak <span className="font-black text-cyan-700">{selectedIds.length} data</span> WMS akan dipindahkan ke
                  modul tujuan.
                </p>
              </div>

              {/* Target Destination Choice */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Pilih Tabel / Modul Tujuan:</label>
                <div className="space-y-2">
                  {BULK_DESTINATIONS_WMS.map(dest => (
                    <label
                      key={dest.id}
                      className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-all ${
                        selectedDestination === dest.id
                          ? 'border-cyan-500 bg-cyan-50/50 shadow-xs ring-1 ring-cyan-500'
                          : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="destinationChoice"
                        value={dest.id}
                        checked={selectedDestination === dest.id}
                        onChange={e => setSelectedDestination(e.target.value)}
                        className="mt-0.5 text-cyan-600 focus:ring-cyan-500"
                      />
                      <div className="text-xs">
                        <div className="font-bold text-slate-900">{dest.name}</div>
                        <div className="text-slate-500">{dest.description}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              {/* Action on Source Data */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Aksi pada Data WMS Sumber:</label>
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="radio"
                      name="sourceAction"
                      value="update_status"
                      checked={bulkSourceAction === 'update_status'}
                      onChange={() => setBulkSourceAction('update_status')}
                      className="text-cyan-600 focus:ring-cyan-500"
                    />
                    <span>Ubah status di WMS menjadi:</span>
                    <input
                      type="text"
                      value={bulkSourceStatus}
                      onChange={e => setBulkSourceStatus(e.target.value)}
                      disabled={bulkSourceAction !== 'update_status'}
                      className="ml-1 px-2 py-0.5 text-xs rounded border border-slate-200 bg-slate-50 font-bold text-cyan-700"
                    />
                  </label>

                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="radio"
                      name="sourceAction"
                      value="delete"
                      checked={bulkSourceAction === 'delete'}
                      onChange={() => setBulkSourceAction('delete')}
                      className="text-cyan-600 focus:ring-cyan-500"
                    />
                    <span>Hapus data dari WMS setelah berhasil ditransfer</span>
                  </label>

                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="radio"
                      name="sourceAction"
                      value="keep"
                      checked={bulkSourceAction === 'keep'}
                      onChange={() => setBulkSourceAction('keep')}
                      className="text-cyan-600 focus:ring-cyan-500"
                    />
                    <span>Biarkan data sumber apa adanya (Duplikat)</span>
                  </label>
                </div>
              </div>

              {/* Input Catatan / Note Manual */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Catatan / Note (Manual):</label>
                <input
                  type="text"
                  value={bulkTransferNote}
                  onChange={e => setBulkTransferNote(e.target.value)}
                  placeholder="Ketik catatan transfer manual (opsional, jika tidak diisi akan dikosongkan)..."
                  className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white text-slate-800 placeholder-slate-400 focus:outline-hidden focus:ring-2 focus:ring-cyan-500/20 focus:border-cyan-500 transition-all"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Catatan ini akan tersimpan pada kolom Catatan / Note di modul tujuan. Kosongkan jika tidak diperlukan.
                </p>
              </div>
            </div>

            <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowBulkTransferModal(false)}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200 rounded-lg transition-all"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleExecuteBulkTransfer}
                disabled={isBulkTransferring}
                className="px-4 py-2 text-xs font-bold bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <ArrowRightLeft size={14} className={isBulkTransferring ? 'animate-spin' : ''} />
                <span>{isBulkTransferring ? 'Memproses Transfer...' : `Pindahkan ${selectedIds.length} Item`}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: UBAH STATUS MASSAL */}
      {/* ========================================================================= */}
      {showBulkStatusModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden">
            <div className="p-4 bg-slate-800 text-white flex items-center justify-between">
              <h3 className="font-bold text-sm">Ubah Status ({selectedIds.length} Data)</h3>
              <button onClick={() => setShowBulkStatusModal(false)} className="text-slate-400 hover:text-white">
                <X size={16} />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <label className="block text-xs font-bold text-slate-700">Pilih Status Baru:</label>
              <div className="grid grid-cols-4 gap-2 mb-2">
                {[
                  { value: 'Cek', bg: 'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200' },
                  { value: 'Ada', bg: 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100' },
                  { value: 'Beda', bg: 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100' },
                  { value: 'Tidak', bg: 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100' }
                ].map(st => (
                  <button
                    key={st.value}
                    type="button"
                    onClick={() => setBulkStatusInput(st.value)}
                    className={`py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      bulkStatusInput === st.value
                        ? `${st.bg} ring-2 ring-cyan-500 shadow-xs font-black`
                        : `${st.bg} opacity-80 hover:opacity-100`
                    }`}
                  >
                    {st.value}
                  </button>
                ))}
              </div>
              <select
                value={bulkStatusInput}
                onChange={e => setBulkStatusInput(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-cyan-500 font-bold bg-white cursor-pointer"
              >
                <option value="Cek">Cek</option>
                <option value="Ada">Ada</option>
                <option value="Beda">Beda</option>
                <option value="Tidak">Tidak</option>
              </select>
            </div>
            <div className="p-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                onClick={() => setShowBulkStatusModal(false)}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200 rounded-lg"
              >
                Batal
              </button>
              <button
                onClick={handleExecuteBulkStatusUpdate}
                disabled={isUpdatingBulkStatus}
                className="px-4 py-2 text-xs font-bold bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg cursor-pointer"
              >
                {isUpdatingBulkStatus ? 'Menyimpan...' : 'Terapkan Status'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: FORM TAMBAH / EDIT WMS */}
      {/* ========================================================================= */}
      {showFormModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-2xl max-w-2xl w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-4 bg-slate-800 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Boxes size={18} className="text-cyan-400" />
                <h3 className="font-bold text-sm">{isEditMode ? 'Edit Data WMS' : 'Tambah Data WMS Baru'}</h3>
              </div>
              <button onClick={() => setShowFormModal(false)} className="text-slate-400 hover:text-white">
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveFormData} className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* ID WMS */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">ID WMS:</label>
                  <input
                    type="text"
                    value={formData.id_wms || ''}
                    disabled
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 bg-slate-100 font-mono text-slate-600"
                  />
                </div>

                {/* Tujuan */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Tujuan / Staging:</label>
                  <input
                    type="text"
                    value={formData.tujuan || ''}
                    onChange={e => setFormData(prev => ({ ...prev, tujuan: e.target.value }))}
                    placeholder="WMS..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
                  />
                </div>

                {/* SKU / Item Code Autocomplete */}
                <div className="sm:col-span-2 relative" ref={barangSearchContainerRef}>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Item Code / Nama Barang:</label>
                  <input
                    type="text"
                    value={barangSearchText}
                    onChange={e => {
                      const val = e.target.value;
                      setBarangSearchText(val);
                      setIsBarangDropdownOpen(true);
                      if (!isEditMode && !val.includes(' - ')) {
                        setFormData(prev => ({ ...prev, item_code: val.trim(), item_name: prev.item_name || val.trim() }));
                      }
                    }}
                    onFocus={() => setIsBarangDropdownOpen(true)}
                    placeholder="Ketik SKU atau Nama Barang..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-medium"
                  />
                  {isBarangDropdownOpen && barangSearchText && (
                    <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-xl z-20 max-h-48 overflow-y-auto divide-y divide-slate-100">
                      {barangList
                        .filter(b => `${b.item_code} ${b.item_name}`.toLowerCase().includes(barangSearchText.toLowerCase()))
                        .slice(0, 10)
                        .map(b => (
                          <div
                            key={b.item_code}
                            onClick={() => handleSelectMasterBarang(b)}
                            className="p-2.5 hover:bg-cyan-50 cursor-pointer text-xs flex justify-between items-center"
                          >
                            <div>
                              <span className="font-bold font-mono text-slate-900">{b.item_code}</span>
                              <p className="text-slate-600">{b.item_name}</p>
                            </div>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-bold">
                              {b.uom || 'CTN'}
                            </span>
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                {/* Location & Location Type */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Location (Lokasi / Rak):</label>
                  <input
                    type="text"
                    value={formData.location || ''}
                    onChange={e => setFormData(prev => ({ ...prev, location: e.target.value }))}
                    placeholder="Contoh: WH-WMS-01"
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-medium"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">UOM & Qty Convert:</label>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={formData.uom || ''}
                      onChange={e => setFormData(prev => ({ ...prev, uom: e.target.value }))}
                      placeholder="UOM (CTN)"
                      className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
                    />
                    <input
                      type="number"
                      value={formData.qty_convert ?? ''}
                      onChange={e => setFormData(prev => ({ ...prev, qty_convert: Number(e.target.value) || 0 }))}
                      placeholder="Qty Konv"
                      className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                    />
                  </div>
                </div>

                {/* First Qty & Last Qty */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">First Qty:</label>
                  <input
                    type="number"
                    value={formData.first_qty ?? ''}
                    onChange={e => setFormData(prev => ({ ...prev, first_qty: Number(e.target.value) || 0 }))}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Last Qty (Hasil Check):</label>
                  <input
                    type="number"
                    value={formData.last_qty ?? ''}
                    onChange={e => setFormData(prev => ({ ...prev, last_qty: Number(e.target.value) || 0 }))}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono text-cyan-700 font-bold"
                  />
                </div>

                {/* Batch & SN/LPN */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Batch:</label>
                  <input
                    type="text"
                    value={formData.batch || ''}
                    onChange={e => {
                      const val = e.target.value;
                      setFormData(prev => {
                        const updated = { ...prev, batch: val };
                        if (val && updated.item_code && updated.item_name) {
                          const autoCalc = getEdIsoDateString(updated.item_code, updated.item_name, val);
                          if (autoCalc && autoCalc.isoDate) {
                            updated.expired_date = autoCalc.isoDate;
                          }
                        }
                        return updated;
                      });
                    }}
                    placeholder="Kode Batch..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">SN / LPN (Serial Number):</label>
                  <input
                    type="text"
                    value={formData.lpn_serial_number || ''}
                    onChange={e => setFormData(prev => ({ ...prev, lpn_serial_number: e.target.value }))}
                    placeholder="Contoh: LPN-001 / SN-12345..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">SLOC:</label>
                  <input
                    type="text"
                    value={formData.sloc || ''}
                    onChange={e => setFormData(prev => ({ ...prev, sloc: e.target.value }))}
                    placeholder="SL01..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                  />
                </div>

                {/* Expired Date & Status */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Expired Date:</label>
                  <input
                    type="date"
                    value={formData.expired_date || ''}
                    onChange={e => setFormData(prev => ({ ...prev, expired_date: e.target.value }))}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Status:</label>
                  <select
                    value={
                      formData.status === 'Ada'
                        ? 'Ada'
                        : formData.status === 'Beda'
                        ? 'Beda'
                        : formData.status === 'Tidak'
                        ? 'Tidak'
                        : 'Cek'
                    }
                    onChange={e => setFormData(prev => ({ ...prev, status: e.target.value }))}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-bold bg-white cursor-pointer"
                  >
                    <option value="Cek">Cek</option>
                    <option value="Ada">Ada</option>
                    <option value="Beda">Beda</option>
                    <option value="Tidak">Tidak</option>
                  </select>
                </div>

                {/* Note */}
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 mb-1">Catatan / Note:</label>
                  <textarea
                    value={formData.note || ''}
                    onChange={e => setFormData(prev => ({ ...prev, note: e.target.value }))}
                    rows={2}
                    placeholder="Keterangan data WMS..."
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
                  />
                </div>
              </div>

              <div className="p-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 -mx-5 -mb-5">
                <div>
                  {isEditMode && selectedItem && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowFormModal(false);
                        setShowDeleteModal(true);
                      }}
                      className="px-3 py-2 text-xs font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg flex items-center gap-1.5 cursor-pointer transition-colors"
                      title="Hapus data WMS ini"
                    >
                      <Trash2 size={13} />
                      <span>Hapus Data</span>
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowFormModal(false)}
                    className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200 rounded-lg cursor-pointer"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-bold bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg cursor-pointer"
                  >
                    {isEditMode ? 'Simpan Perubahan' : 'Simpan WMS'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: DETAIL WMS */}
      {/* ========================================================================= */}
      {showDetailModal && selectedItem && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 overflow-hidden">
            <div className="p-4 bg-slate-800 text-white flex items-center justify-between">
              <h3 className="font-bold text-sm">Detail WMS: {selectedItem.id_wms}</h3>
              <button onClick={() => setShowDetailModal(false)} className="text-slate-400 hover:text-white">
                <X size={16} />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200">
                <div>
                  <span className="text-slate-500">Status:</span>{' '}
                  <span
                    className={`font-bold px-2 py-0.5 rounded text-[11px] ${
                      selectedItem.status === 'Ada'
                        ? 'bg-emerald-100 text-emerald-800'
                        : selectedItem.status === 'Beda'
                        ? 'bg-amber-100 text-amber-800'
                        : selectedItem.status === 'Tidak'
                        ? 'bg-rose-100 text-rose-800'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {selectedItem.status === 'Ada'
                      ? 'Ada'
                      : selectedItem.status === 'Beda'
                      ? 'Beda'
                      : selectedItem.status === 'Tidak'
                      ? 'Tidak'
                      : 'Cek'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500">Tujuan:</span> <span className="font-bold">{selectedItem.tujuan}</span>
                </div>
                <div>
                  <span className="text-slate-500">SKU:</span>{' '}
                  <span className="font-mono font-bold">{selectedItem.item_code}</span>
                </div>
                <div>
                  <span className="text-slate-500">Nama:</span> <span className="font-bold">{selectedItem.item_name}</span>
                </div>
                <div>
                  <span className="text-slate-500">SN / LPN:</span>{' '}
                  <span className="font-mono font-bold text-slate-800">{selectedItem.lpn_serial_number || '-'}</span>
                </div>
                <div>
                  <span className="text-slate-500">Batch:</span> <span className="font-mono">{selectedItem.batch}</span>
                </div>
                <div>
                  <span className="text-slate-500">Expired:</span>{' '}
                  <span className="font-mono">{selectedItem.expired_date}</span>
                </div>
                <div>
                  <span className="text-slate-500">Qty Awal:</span>{' '}
                  <span className="font-mono">
                    {selectedItem.first_qty} {selectedItem.uom}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500">Qty Akhir:</span>{' '}
                  <span className="font-mono font-bold text-cyan-700">
                    {selectedItem.last_qty} {selectedItem.uom}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500">Lokasi:</span>{' '}
                  <span>
                    {selectedItem.location} ({selectedItem.location_type})
                  </span>
                </div>
                <div>
                  <span className="text-slate-500">SLOC:</span> <span>{selectedItem.sloc}</span>
                </div>
              </div>
              {selectedItem.note && (
                <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900">
                  <span className="font-bold">Catatan:</span> {selectedItem.note}
                </div>
              )}
            </div>
            <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  setShowDetailModal(false);
                  setShowDeleteModal(true);
                }}
                className="px-3 py-2 text-xs font-bold bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200 rounded-lg flex items-center gap-1.5 cursor-pointer transition-colors"
                title="Hapus data WMS ini"
              >
                <Trash2 size={13} />
                <span>Hapus Data</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowDetailModal(false);
                    handleOpenEditModal(selectedItem);
                  }}
                  className="px-3 py-2 text-xs font-bold bg-amber-500 hover:bg-amber-600 text-white rounded-lg flex items-center gap-1.5 cursor-pointer shadow-xs"
                >
                  <Edit2 size={13} />
                  <span>Edit Data</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowDetailModal(false)}
                  className="px-4 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-900 text-white rounded-lg cursor-pointer"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: DELETE CONFIRMATION MODAL (SINGLE ITEM) */}
      {/* ========================================================================= */}
      {showDeleteModal &&
        selectedItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[9999] flex items-center justify-center p-3 bg-slate-900/60 backdrop-blur-xs animate-fade-in">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-5 text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 mx-auto flex items-center justify-center">
                <AlertTriangle size={24} />
              </div>

              <div>
                <h3 className="text-base font-black text-slate-800 m-0">Hapus Data WMS?</h3>
                <p className="text-xs text-slate-500 mt-2 leading-relaxed">
                  Apakah Anda yakin ingin menghapus data WMS{' '}
                  <span className="font-mono font-bold text-rose-600">{selectedItem.id_wms}</span> ({selectedItem.item_name})?
                  Data akan dihapus secara permanen dari database.
                </p>
              </div>

              <div className="flex items-center justify-center gap-2 pt-2">
                <button
                  type="button"
                  disabled={isDeletingSingle}
                  onClick={() => setShowDeleteModal(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 text-slate-700 font-bold hover:bg-slate-100 cursor-pointer text-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={isDeletingSingle}
                  onClick={handleDeleteItem}
                  className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 active:bg-rose-800 text-white font-black shadow-md cursor-pointer text-xs flex items-center gap-1.5 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isDeletingSingle ? <RefreshCw size={13} className="animate-spin" /> : <Trash2 size={13} />}
                  <span>{isDeletingSingle ? 'Menghapus...' : 'Ya, Hapus Data'}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ========================================================================= */}
      {/* MODAL: PROGRESS HAPUS MASSAL DATABASE SUPABASE */}
      {/* ========================================================================= */}
      {bulkDeleteProgress.isDeleting &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-xs">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                  <RefreshCw size={20} className="animate-spin" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-black text-slate-800 m-0">Menghapus Data di Database...</h3>
                  <p className="text-xs text-slate-500 m-0 mt-0.5">
                    Jangan tutup atau refresh halaman sampai proses selesai.
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs font-bold text-slate-700 tabular-nums">
                  <span>
                    {bulkDeleteProgress.current.toLocaleString('id-ID')} /{' '}
                    {bulkDeleteProgress.total.toLocaleString('id-ID')} baris
                  </span>
                  <span className="text-rose-600">{bulkDeleteProgress.percentage}%</span>
                </div>
                <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
                  <div
                    className="h-full bg-rose-600 transition-all duration-200"
                    style={{ width: `${bulkDeleteProgress.percentage}%` }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ========================================================================= */}
      {/* MODAL: TAMBAH DATA WMS (PASTE DARI EXCEL) */}
      {/* ========================================================================= */}
      {showPasteModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 z-[9999] animate-fade-in">
            <div className="bg-white rounded-2xl max-w-6xl w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[95vh]">
              {/* Modal Header */}
              <div className="p-4 bg-gradient-to-r from-cyan-700 via-cyan-800 to-slate-900 text-white flex items-center justify-between shadow-md">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-white/10 rounded-xl backdrop-blur-xs">
                    <ClipboardPaste size={20} className="text-cyan-200" />
                  </div>
                  <div>
                    <h3 className="font-black text-sm tracking-wide">Tambah Data WMS (Paste dari Excel)</h3>
                    <p className="text-[11px] text-cyan-200">Copy baris data dari Excel lalu paste langsung di area teks di bawah</p>
                  </div>
                </div>
                <button
                  onClick={() => setShowPasteModal(false)}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-all cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>

              {/* Modal Content */}
              <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs">
                {/* Action Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-cyan-50/70 border border-cyan-200 rounded-xl">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-100/80 text-cyan-800 font-bold text-xs">
                      <ClipboardPaste size={14} />
                      <span>Paste dari Excel</span>
                    </span>
                    <span className="text-[11px] text-slate-500 hidden sm:inline">
                      Semua baris yang di-paste langsung masuk ke tabel mulai dari baris pertama.
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {pastedRawText && (
                      <button
                        type="button"
                        onClick={() => {
                          setPastedRawText('');
                          setPastedRows([]);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-[11px] transition-all cursor-pointer"
                      >
                        <RotateCcw size={12} />
                        <span>Bersihkan</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setShowPasteModal(false);
                        handleOpenAddModal();
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-bold text-[11px] transition-all cursor-pointer"
                    >
                      <Edit2 size={12} />
                      <span>Input Manual Form</span>
                    </button>
                  </div>
                </div>

                {/* Paste Textarea */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="font-bold text-slate-800 flex items-center gap-1.5 text-xs">
                      <span>Paste Data Excel di Kotak Ini:</span>
                      <span className="text-[11px] font-normal text-slate-500">(Tekan Ctrl+V / Cmd+V)</span>
                    </label>
                    <span className="text-[11px] text-slate-500 font-medium">
                      {pastedRows.length > 0 ? `${pastedRows.length} baris terdeteksi` : 'Data akan langsung terbaca otomatis'}
                    </span>
                  </div>

                  <textarea
                    value={pastedRawText}
                    onChange={e => {
                      setPastedRawText(e.target.value);
                      parsePastedText(e.target.value);
                    }}
                    rows={5}
                    placeholder={`Contoh Paste (Copy dari Excel):\nAda\tWH-WMS-01\t21104501\tKINO SAMANTHA 50ML\t10\tCTN\t120\tL911346N\t2027-11-20\tStok fisik rack A\tWMS`}
                    className="w-full p-3 font-mono text-xs rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 bg-slate-50/50"
                  />
                </div>

                {/* Batch Settings Bar - Hanya Tujuan (Wajib Isi) */}
                <div className="p-3 bg-slate-100/80 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-bold text-slate-700 text-xs">Set Massal Untuk Semua Baris:</span>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-slate-700 font-bold flex items-center gap-1">
                        <span>Tujuan:</span>
                        <span className="text-cyan-600 font-black text-xs">*</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-100 text-cyan-800 font-bold">Wajib Diisi</span>
                      </span>
                      <input
                        type="text"
                        list="paste-wms-tujuan-list"
                        value={pasteDefaultTujuan}
                        onChange={e => {
                          const val = e.target.value;
                          setPasteDefaultTujuan(val);
                          if (pastedRows.length > 0) {
                            setPastedRows(prev =>
                              prev.map(r => ({
                                ...r,
                                tujuan: val
                              }))
                            );
                          }
                        }}
                        placeholder="Pilih / ketik Tujuan (Wajib Diisi)..."
                        className="px-2.5 py-1 text-xs rounded-lg border border-cyan-300 focus:border-cyan-500 bg-white focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-semibold w-52 sm:w-64"
                        required
                      />
                      <datalist id="paste-wms-tujuan-list">
                        <option value="WMS" />
                        <option value="Cek Fisik WMS" />
                        <option value="Stock Opname WMS" />
                        <option value="Putaway / Relokasi" />
                        <option value="Outbound Staging" />
                        {uniqueTujuanList.map(tj => (
                          <option key={tj} value={tj} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  <span className="text-[11px] text-slate-500 italic">
                    *Tujuan otomatis diterapkan ke seluruh baris data di bawah.
                  </span>
                </div>

                {/* Preview Table */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-800 text-xs">
                        Preview Data Terbaca ({pastedRows.length} Baris):
                      </span>
                      {pastedRows.length > 0 && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold text-[10px]">
                          Siap Disimpan
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex items-center bg-slate-200 p-0.5 rounded-lg text-[11px] font-bold">
                        <button
                          type="button"
                          onClick={() => setPreviewColumnView('all_db')}
                          className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${
                            previewColumnView === 'all_db' ? 'bg-white shadow-2xs text-cyan-800' : 'text-slate-600'
                          }`}
                        >
                          Semua Kolom DB
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreviewColumnView('compact')}
                          className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${
                            previewColumnView === 'compact' ? 'bg-white shadow-2xs text-cyan-800' : 'text-slate-600'
                          }`}
                        >
                          Kolom Ringkas
                        </button>
                      </div>

                      {pastedRows.length > 0 && (
                        <div className="flex items-center gap-2 text-[11px] font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-lg border border-slate-200">
                          <span>Total Qty Akhir: {pastedRows.reduce((a, b) => a + (Number(b.last_qty) || 0), 0)}</span>
                          <span>•</span>
                          <span>Total Qty Konv: {pastedRows.reduce((a, b) => a + (Number(b.qty_convert) || 0), 0)}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {pastedRows.length === 0 ? (
                    <div className="p-8 text-center bg-slate-50 border-2 border-dashed border-slate-200 rounded-xl text-slate-500">
                      <ClipboardPaste size={32} className="mx-auto text-slate-300 mb-2" />
                      <p className="font-bold text-xs">Belum ada baris data yang terbaca</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Copy data dari Excel lalu paste pada area teks di atas. Header otomatis terdeteksi.
                      </p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-72 overflow-y-auto">
                      <table className="w-full text-[11px] text-left border-collapse">
                        <thead className="bg-slate-800 text-white font-bold sticky top-0 z-10">
                          <tr>
                            <th className="p-2 text-center w-10">No</th>
                            <th className="p-2 min-w-[130px]">STATUS</th>
                            <th className="p-2 min-w-[110px]">LOCATION</th>
                            <th className="p-2 min-w-[110px]">ITEM CODE</th>
                            <th className="p-2 min-w-[200px]">ITEM NAME</th>
                            <th className="p-2 text-right min-w-[80px]">LAST QTY</th>
                            <th className="p-2 text-center min-w-[60px]">UOM</th>
                            <th className="p-2 text-right min-w-[90px]">QTY CONVERT</th>
                            <th className="p-2 min-w-[120px]">SN / LPN</th>
                            <th className="p-2 min-w-[110px]">BATCH</th>
                            <th className="p-2 min-w-[120px]">EXPIRED DATE</th>
                            <th className="p-2 min-w-[150px]">NOTE</th>
                            <th className="p-2 min-w-[140px]">TUJUAN</th>
                            {previewColumnView === 'all_db' && (
                              <>
                                <th className="p-2 min-w-[110px]">CATEGORY</th>
                                <th className="p-2 min-w-[110px]">LOC TYPE</th>
                                <th className="p-2 min-w-[80px]">SLOC</th>
                                <th className="p-2 min-w-[100px]">QC CODE</th>
                                <th className="p-2 min-w-[110px]">USER TALLY</th>
                              </>
                            )}
                            <th className="p-2 text-center w-10">Aksi</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white">
                          {pastedRows.map((row, idx) => (
                            <tr key={idx} className="hover:bg-cyan-50/40 transition-colors">
                              <td className="px-2 py-1 text-center font-bold text-slate-500">{idx + 1}</td>

                              {/* Status */}
                              <td className="p-1">
                                <select
                                  value={
                                    row.status === 'Ada'
                                      ? 'Ada'
                                      : row.status === 'Beda'
                                      ? 'Beda'
                                      : row.status === 'Tidak'
                                      ? 'Tidak'
                                      : 'Cek'
                                  }
                                  onChange={e => handleUpdatePastedRow(idx, 'status', e.target.value)}
                                  className={`w-full px-2 py-0.5 rounded border text-xs font-bold transition-all cursor-pointer ${
                                    row.status === 'Ada'
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                      : row.status === 'Beda'
                                      ? 'bg-amber-50 text-amber-800 border-amber-300'
                                      : row.status === 'Tidak'
                                      ? 'bg-rose-50 text-rose-800 border-rose-300'
                                      : 'bg-slate-100 text-slate-700 border-slate-300'
                                  }`}
                                >
                                  <option value="Cek">Cek</option>
                                  <option value="Ada">Ada</option>
                                  <option value="Beda">Beda</option>
                                  <option value="Tidak">Tidak</option>
                                </select>
                              </td>

                              {/* Location */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.location || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'location', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-semibold"
                                />
                              </td>

                              {/* Item Code */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.item_code || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'item_code', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-mono font-bold text-slate-900"
                                />
                              </td>

                              {/* Item Name */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.item_name || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'item_name', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-medium"
                                />
                              </td>

                              {/* Last Qty */}
                              <td className="p-1.5">
                                <input
                                  type="number"
                                  value={row.last_qty}
                                  onChange={e => handleUpdatePastedRow(idx, 'last_qty', Number(e.target.value))}
                                  className="w-full px-2 py-1 rounded border border-slate-200 text-right font-mono font-bold text-cyan-700"
                                />
                              </td>

                              {/* Uom */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.uom || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'uom', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 text-center font-semibold"
                                />
                              </td>

                              {/* Qty Convert */}
                              <td className="p-1.5">
                                <input
                                  type="number"
                                  value={row.qty_convert}
                                  onChange={e => handleUpdatePastedRow(idx, 'qty_convert', Number(e.target.value))}
                                  className="w-full px-2 py-1 rounded border border-slate-200 text-right font-mono font-semibold"
                                />
                              </td>

                              {/* SN / LPN */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.lpn_serial_number || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'lpn_serial_number', e.target.value)}
                                  placeholder="SN/LPN..."
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-mono text-slate-800 focus:ring-1 focus:ring-cyan-500 focus:outline-none"
                                />
                              </td>

                              {/* Batch */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.batch || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'batch', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-mono"
                                />
                              </td>

                              {/* Expired Date */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.expired_date || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'expired_date', e.target.value)}
                                  placeholder="YYYY-MM-DD"
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-mono text-slate-800"
                                />
                              </td>

                              {/* Note */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.note || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'note', e.target.value)}
                                  placeholder="Catatan..."
                                  className="w-full px-2 py-1 rounded border border-slate-200"
                                />
                              </td>

                              {/* Tujuan */}
                              <td className="p-1.5">
                                <input
                                  type="text"
                                  value={row.tujuan || ''}
                                  onChange={e => handleUpdatePastedRow(idx, 'tujuan', e.target.value)}
                                  className="w-full px-2 py-1 rounded border border-slate-200 font-semibold"
                                />
                              </td>

                              {/* Extra DB Columns */}
                              {previewColumnView === 'all_db' && (
                                <>
                                  <td className="p-1.5">
                                    <input
                                      type="text"
                                      value={row.category || ''}
                                      onChange={e => handleUpdatePastedRow(idx, 'category', e.target.value)}
                                      className="w-full px-2 py-1 rounded border border-slate-200"
                                    />
                                  </td>
                                  <td className="p-1.5">
                                    <input
                                      type="text"
                                      value={row.location_type || ''}
                                      onChange={e => handleUpdatePastedRow(idx, 'location_type', e.target.value)}
                                      className="w-full px-2 py-1 rounded border border-slate-200"
                                    />
                                  </td>
                                  <td className="p-1.5">
                                    <input
                                      type="text"
                                      value={row.sloc || ''}
                                      onChange={e => handleUpdatePastedRow(idx, 'sloc', e.target.value)}
                                      className="w-full px-2 py-1 rounded border border-slate-200 font-mono"
                                    />
                                  </td>
                                  <td className="p-1.5">
                                    <input
                                      type="text"
                                      value={row.qc_code || ''}
                                      onChange={e => handleUpdatePastedRow(idx, 'qc_code', e.target.value)}
                                      className="w-full px-2 py-1 rounded border border-slate-200 font-mono"
                                    />
                                  </td>
                                  <td className="p-1.5">
                                    <input
                                      type="text"
                                      value={row.user_tally || ''}
                                      onChange={e => handleUpdatePastedRow(idx, 'user_tally', e.target.value)}
                                      className="w-full px-2 py-1 rounded border border-slate-200"
                                    />
                                  </td>
                                </>
                              )}

                              {/* Action: Delete Row */}
                              <td className="p-1.5 text-center">
                                <button
                                  type="button"
                                  onClick={() => handleDeletePastedRow(idx)}
                                  className="p-1 rounded text-rose-500 hover:text-rose-700 hover:bg-rose-100 transition-colors cursor-pointer"
                                  title="Hapus baris ini"
                                >
                                  <Trash2 size={13} />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Progress Bar when Saving */}
                {isSavingPastedRows && (
                  <div className="p-3 bg-cyan-50 border border-cyan-200 rounded-xl space-y-2 animate-pulse">
                    <div className="flex items-center justify-between text-xs font-bold text-cyan-900">
                      <span className="flex items-center gap-1.5">
                        <RefreshCw size={13} className="animate-spin text-cyan-600" />
                        <span>{pasteSaveProgress.statusText}</span>
                      </span>
                      <span>{pasteSaveProgress.percentage}%</span>
                    </div>
                    <div className="w-full h-2 bg-cyan-200 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-cyan-600 transition-all duration-300"
                        style={{ width: `${pasteSaveProgress.percentage}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-500 font-medium">
                  {pastedRows.length > 0
                    ? `Siap menyimpan ${pastedRows.length} data WMS ke tabel sistem.`
                    : 'Silakan paste data Excel di kotak di atas.'}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowPasteModal(false)}
                    disabled={isSavingPastedRows}
                    className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                  >
                    Batal
                  </button>
                  <button
                    type="button"
                    onClick={handleCommitPastedRows}
                    disabled={pastedRows.length === 0 || isSavingPastedRows}
                    className="px-5 py-2 text-xs font-black bg-cyan-600 hover:bg-cyan-700 text-white rounded-xl shadow-md transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {isSavingPastedRows ? (
                      <>
                        <RefreshCw size={14} className="animate-spin" />
                        <span>Menyimpan...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 size={14} />
                        <span>Simpan {pastedRows.length} Data WMS</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ========================================================================= */}
      {/* MODAL: UPLOAD FILE EXCEL WMS */}
      {/* ========================================================================= */}
      {showExcelModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 z-[9999] animate-fade-in">
            <div className="bg-white rounded-2xl max-w-4xl w-full shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[95vh]">
              {/* Modal Header */}
              <div className="p-4 bg-gradient-to-r from-slate-900 via-slate-800 to-cyan-900 text-white flex items-center justify-between shadow-md">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-white/10 rounded-xl backdrop-blur-xs">
                    <Upload size={20} className="text-cyan-300" />
                  </div>
                  <div>
                    <h3 className="font-black text-sm tracking-wide">Upload File Excel WMS</h3>
                    <p className="text-[11px] text-slate-300">
                      Import data WMS dari file Excel (.xlsx, .xls, .csv) langsung ke database
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => {
                    setShowExcelModal(false);
                    setParsedExcelRows([]);
                    setExcelFileName('');
                  }}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-all cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>

              {/* Modal Content */}
              <div className="p-5 space-y-4 overflow-y-auto text-xs">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileUpload}
                  accept=".xlsx, .xls, .csv"
                  className="hidden"
                />

                {/* Step 1: Default Tujuan */}
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <label className="font-bold text-slate-700 text-xs">Default Tujuan / Staging:</label>
                    <p className="text-[11px] text-slate-500">
                      Jika kolom &apos;Tujuan&apos; di file Excel kosong, nilai ini yang akan digunakan.
                    </p>
                  </div>
                  <input
                    type="text"
                    value={excelUploadTujuan}
                    onChange={e => setExcelUploadTujuan(e.target.value)}
                    placeholder="WMS..."
                    className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-1.5 focus:ring-cyan-500 font-bold min-w-[220px]"
                  />
                </div>

                {/* Step 2: Upload Dropzone */}
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className={`p-6 border-2 border-dashed rounded-2xl text-center cursor-pointer transition-all ${
                    excelFileName
                      ? 'border-cyan-400 bg-cyan-50/40'
                      : 'border-slate-300 hover:border-cyan-500 bg-slate-50 hover:bg-cyan-50/20'
                  }`}
                >
                  {isProcessingExcel ? (
                    <div className="space-y-2 py-4">
                      <RefreshCw size={32} className="mx-auto text-cyan-600 animate-spin" />
                      <p className="font-bold text-xs text-slate-700">Membaca dan memproses file Excel...</p>
                    </div>
                  ) : excelFileName ? (
                    <div className="space-y-2">
                      <FileSpreadsheet size={36} className="mx-auto text-emerald-600" />
                      <div>
                        <p className="font-bold text-sm text-slate-900">{excelFileName}</p>
                        <p className="text-[11px] text-emerald-700 font-bold mt-0.5">
                          {parsedExcelRows.length} baris data berhasil terbaca
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={e => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        className="px-3 py-1 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg text-xs font-bold text-slate-700 shadow-2xs cursor-pointer inline-flex items-center gap-1 mt-1"
                      >
                        <RotateCcw size={12} />
                        <span>Ganti File Excel</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <Upload size={36} className="mx-auto text-slate-400" />
                      <div>
                        <p className="font-bold text-xs text-slate-800">Klik di sini untuk memilih file Excel</p>
                        <p className="text-[11px] text-slate-500 mt-0.5">Mendukung format .xlsx, .xls, dan .csv</p>
                      </div>
                      <div className="pt-2">
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            downloadExcelTemplate();
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg text-xs font-bold text-slate-700 shadow-2xs cursor-pointer"
                        >
                          <FileSpreadsheet size={13} className="text-emerald-700" />
                          <span>Download Template Excel WMS</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Step 3: Parsed Data Preview */}
                {parsedExcelRows.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-800 text-xs">
                        Preview Data Hasil Upload ({parsedExcelRows.length} Baris):
                      </span>
                      <div className="flex items-center gap-2 text-[11px] font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-lg border border-slate-200">
                        <span>Total Qty: {parsedExcelRows.reduce((a, b) => a + (Number(b.last_qty) || 0), 0)}</span>
                      </div>
                    </div>

                    <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-56 overflow-y-auto">
                      <table className="w-full text-[11px] text-left border-collapse">
                        <thead className="bg-slate-800 text-white font-bold sticky top-0 z-10">
                          <tr>
                            <th className="p-2 text-center w-10">No</th>
                            <th className="p-2">STATUS</th>
                            <th className="p-2">LOCATION</th>
                            <th className="p-2">ITEM CODE</th>
                            <th className="p-2">ITEM NAME</th>
                            <th className="p-2 text-right">LAST QTY</th>
                            <th className="p-2 text-center">UOM</th>
                            <th className="p-2 text-right">QTY CONVERT</th>
                            <th className="p-2">SN / LPN</th>
                            <th className="p-2">BATCH</th>
                            <th className="p-2">EXPIRED DATE</th>
                            <th className="p-2">NOTE</th>
                            <th className="p-2">TUJUAN</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white">
                          {parsedExcelRows.slice(0, 15).map((row, idx) => (
                            <tr key={idx} className="hover:bg-slate-50">
                              <td className="px-2 py-1 text-center text-slate-400 font-bold">{idx + 1}</td>
                              <td className="px-2 py-1">
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                    row.status === 'Ada'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : row.status === 'Beda'
                                      ? 'bg-amber-100 text-amber-800'
                                      : row.status === 'Tidak'
                                      ? 'bg-rose-100 text-rose-800'
                                      : 'bg-slate-100 text-slate-700'
                                  }`}
                                >
                                  {row.status === 'Ada'
                                    ? 'Ada'
                                    : row.status === 'Beda'
                                    ? 'Beda'
                                    : row.status === 'Tidak'
                                    ? 'Tidak'
                                    : 'Cek'}
                                </span>
                              </td>
                              <td className="px-2 py-1">{row.location}</td>
                              <td className="px-2 py-1 font-mono font-bold">{row.item_code}</td>
                              <td className="px-2 py-1 font-medium">{row.item_name}</td>
                              <td className="px-2 py-1 text-right font-mono font-bold text-cyan-700">{row.last_qty}</td>
                              <td className="px-2 py-1 text-center">{row.uom}</td>
                              <td className="px-2 py-1 text-right font-mono">{row.qty_convert}</td>
                              <td className="px-2 py-1 font-mono text-slate-700 font-semibold">{row.lpn_serial_number || '-'}</td>
                              <td className="px-2 py-1 font-mono">{row.batch}</td>
                              <td className="px-2 py-1 font-mono">{row.expired_date}</td>
                              <td className="px-2 py-1 text-slate-500">{row.note || '-'}</td>
                              <td className="px-2 py-1 font-semibold">{row.tujuan}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {parsedExcelRows.length > 15 && (
                      <p className="text-[11px] text-slate-500 text-center font-medium">
                        Menampilkan 15 dari total {parsedExcelRows.length} baris data yang akan disimpan.
                      </p>
                    )}
                  </div>
                )}

                {/* Upload Progress Bar */}
                {uploadProgress.isUploading && (
                  <div className="p-3 bg-cyan-50 border border-cyan-200 rounded-xl space-y-2 animate-pulse">
                    <div className="flex items-center justify-between text-xs font-bold text-cyan-900">
                      <span className="flex items-center gap-1.5">
                        <RefreshCw size={13} className="animate-spin text-cyan-600" />
                        <span>{uploadProgress.statusText}</span>
                      </span>
                      <span>{uploadProgress.percentage}%</span>
                    </div>
                    <div className="w-full h-2 bg-cyan-200 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-cyan-600 transition-all duration-300"
                        style={{ width: `${uploadProgress.percentage}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => {
                    setShowExcelModal(false);
                    setParsedExcelRows([]);
                    setExcelFileName('');
                  }}
                  disabled={uploadProgress.isUploading}
                  className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                >
                  Batal
                </button>

                <button
                  type="button"
                  onClick={handleCommitExcelImport}
                  disabled={parsedExcelRows.length === 0 || uploadProgress.isUploading}
                  className="px-5 py-2 text-xs font-black bg-cyan-600 hover:bg-cyan-700 text-white rounded-xl shadow-md transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  {uploadProgress.isUploading ? (
                    <>
                      <RefreshCw size={14} className="animate-spin" />
                      <span>Menyimpan ke Database...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 size={14} />
                      <span>Simpan {parsedExcelRows.length} Data WMS</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ========================================================================= */}
      {/* MODAL: QR CODE SN / LPN (DARI KLIK CELL TABEL WMS) */}
      {/* ========================================================================= */}
      {qrModalItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in"
            onClick={handleCloseQrModal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="qr-wms-sn-lpn-modal-title"
          >
            <div
              className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="px-5 py-3.5 bg-slate-800 text-white flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <QrCode size={18} className="text-cyan-400 shrink-0" />
                  <h3 id="qr-wms-sn-lpn-modal-title" className="text-sm font-bold tracking-tight truncate m-0">
                    QR Code SN / LPN
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={handleCloseQrModal}
                  aria-label="Tutup modal QR Code"
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Body */}
              <div className="p-5 space-y-4">
                {/* Scan Status Indicator / Anti Double-Scan Banner */}
                {qrModalWasAlreadyScanned ? (
                  <div className="px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 flex items-start justify-between gap-3 text-xs">
                    <div className="flex items-start gap-2 min-w-0">
                      <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <div className="font-bold">Sudah Pernah Discan</div>
                        <p className="text-[11px] text-amber-800 m-0 mt-0.5 leading-snug">
                          Status item ini sudah <span className="font-bold">Ada</span>. Pastikan tidak terjadi double scan.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleRevertQrScan}
                      className="text-[11px] font-semibold text-amber-800 hover:text-amber-950 underline whitespace-nowrap shrink-0 cursor-pointer"
                      title="Hapus tanda scan dan kembalikan status ke Cek"
                    >
                      Reset ke Cek
                    </button>
                  </div>
                ) : (
                  <div className="px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 flex items-start justify-between gap-3 text-xs">
                    <div className="flex items-start gap-2 min-w-0">
                      <CheckCircle2 size={15} className="text-emerald-600 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <div className="font-bold">Sudah Discan · Status: Ada</div>
                        <p className="text-[11px] text-emerald-800 m-0 mt-0.5 leading-snug">
                          Kolom status otomatis diperbarui menjadi <span className="font-bold">Ada</span>.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleRevertQrScan}
                      className="text-[11px] font-semibold text-emerald-800 hover:text-emerald-950 underline whitespace-nowrap shrink-0 cursor-pointer"
                      title="Batalkan tanda scan jika tidak sengaja diklik"
                    >
                      Batalkan
                    </button>
                  </div>
                )}

                {/* Focal Anchor: High-contrast QR Code */}
                <div className="flex flex-col items-center text-center">
                  <div className="w-60 h-60 rounded-xl bg-white border border-slate-200 flex items-center justify-center p-3 shadow-2xs">
                    {isGeneratingQr ? (
                      <div className="flex flex-col items-center gap-2 text-slate-400 text-xs">
                        <RefreshCw size={22} className="animate-spin text-cyan-600" />
                        <span>Membuat QR Code...</span>
                      </div>
                    ) : qrModalError ? (
                      <div className="flex flex-col items-center gap-2 text-rose-600 text-xs px-4">
                        <AlertCircle size={22} />
                        <span>{qrModalError}</span>
                      </div>
                    ) : qrModalDataUrl ? (
                      <img
                        src={qrModalDataUrl}
                        alt={`QR Code untuk ${qrModalItem.lpn_serial_number}`}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-contain select-none"
                      />
                    ) : null}
                  </div>

                  <div className="mt-3 w-full">
                    <div className="text-[11px] font-medium text-slate-500">SN / LPN</div>
                    <div className="mt-0.5 font-mono text-base font-bold text-slate-900 tracking-wide break-all select-all">
                      {qrModalItem.lpn_serial_number?.trim()}
                    </div>
                  </div>
                </div>

                {/* Clean Item Metadata Summary */}
                <div className="pt-4 border-t border-slate-200 space-y-2.5 text-xs">
                  <div>
                    <div className="text-[11px] text-slate-500">Nama Barang</div>
                    <div className="font-semibold text-slate-900 leading-snug mt-0.5">{qrModalItem.item_name || '-'}</div>
                  </div>

                  <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-1">
                    <div>
                      <span className="text-slate-500">Kode SKU</span>
                      <div className="font-mono tabular-nums font-semibold text-slate-800 mt-0.5">
                        {qrModalItem.item_code || '-'}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">Lokasi</span>
                      <div className="font-semibold text-slate-800 mt-0.5">{qrModalItem.location || '-'}</div>
                    </div>
                    <div>
                      <span className="text-slate-500">Batch</span>
                      <div className="font-mono tabular-nums font-semibold text-slate-800 mt-0.5">
                        {qrModalItem.batch || '-'}
                      </div>
                    </div>
                    <div>
                      <span className="text-slate-500">Last Qty</span>
                      <div className="font-mono tabular-nums font-semibold text-cyan-700 mt-0.5">
                        {(qrModalItem.last_qty ?? 0).toLocaleString('id-ID')} {qrModalItem.uom || ''}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Footer Actions */}
              <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyQrLpn}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 ${
                      qrCopied
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                        : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                    }`}
                  >
                    {qrCopied ? <Check size={14} /> : <Copy size={14} />}
                    <span>{qrCopied ? 'Tersalin' : 'Salin SN / LPN'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadQrPng}
                    disabled={!qrModalDataUrl || isGeneratingQr}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-cyan-600 hover:bg-cyan-700 text-white transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
                  >
                    <Download size={14} />
                    <span>Unduh PNG</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleCloseQrModal}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-900 text-white transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL PEMINDAI LPN WMS (Kamera, Gambar & Barcode Pistol -> Otomatis Set Status Ada) */}
      <WmsLpnScannerModal
        isOpen={showLpnScannerModal}
        onClose={() => setShowLpnScannerModal(false)}
        wmsList={wmsList}
        onScanMatchedLpn={handleScanMatchedLpn}
        onApplySearchFilter={q => {
          setSearchQuery(q);
          setCurrentPage(1);
        }}
        onOpenDetail={handleOpenDetailModal}
      />
    </div>
  );
}

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Camera,
  Upload,
  Keyboard,
  Zap,
  ZapOff,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  QrCode,
  ScanLine,
  Search,
  History,
  MapPin,
  Package,
  RefreshCw,
  ArrowRight
} from 'lucide-react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { WmsItem } from '../../../types';

export interface LpnScannableItem {
  id_wms?: string;
  id_penyiapan?: string;
  id_cek_fisik?: string;
  item_code: string;
  item_name: string;
  location?: string;
  last_qty?: number;
  uom?: string;
  batch?: string;
  lpn_serial_number?: string;
  status?: string;
}

export interface WmsLpnScanOutcome<T extends LpnScannableItem = WmsItem> {
  updatedCount: number;
  alreadyAdaCount: number;
  updatedIds: string[];
  matchedItems: T[];
  query: string;
}

interface WmsLpnScannerModalProps<T extends LpnScannableItem = WmsItem> {
  isOpen: boolean;
  onClose: () => void;
  wmsList: T[];
  onScanMatchedLpn: (rawText: string, matchedItems: T[]) => Promise<WmsLpnScanOutcome<T>>;
  onApplySearchFilter?: (query: string) => void;
  onOpenDetail?: (item: T) => void;
  moduleLabel?: string;
}

interface RecentLpnScanEntry {
  text: string;
  query: string;
  matchedCount: number;
  updatedCount: number;
  alreadyAdaCount: number;
  primaryLocation?: string;
  primaryItemName?: string;
  timestamp: Date;
}

const SUPPORTED_LPN_FORMATS = [
  Html5QrcodeSupportedFormats.QR_CODE,
  Html5QrcodeSupportedFormats.CODE_128,
  Html5QrcodeSupportedFormats.CODE_39,
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
  Html5QrcodeSupportedFormats.DATA_MATRIX,
  Html5QrcodeSupportedFormats.ITF,
  Html5QrcodeSupportedFormats.CODABAR
];

export function WmsLpnScannerModal<T extends LpnScannableItem = WmsItem>({
  isOpen,
  onClose,
  wmsList,
  onScanMatchedLpn,
  onApplySearchFilter,
  onOpenDetail,
  moduleLabel = 'WMS'
}: WmsLpnScannerModalProps<T>) {
  const [activeTab, setActiveTab] = useState<'camera' | 'upload' | 'manual'>('camera');
  const [cameras, setCameras] = useState<Array<{ id: string; label: string }>>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [isScanning, setIsScanning] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [continuousMode, setContinuousMode] = useState(false);
  const [manualInput, setManualInput] = useState('');
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);

  const [scanOutcome, setScanOutcome] = useState<WmsLpnScanOutcome<T> | null>(null);
  const [hasScanned, setHasScanned] = useState(false);
  const [recentScans, setRecentScans] = useState<RecentLpnScanEntry[]>([]);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const scannerContainerId = 'wms-lpn-html5-qrcode-reader';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const manualInputRef = useRef<HTMLInputElement>(null);
  const lastDecodedCooldownRef = useRef<{ text: string; time: number }>({ text: '', time: 0 });
  const isHandlingDecodeRef = useRef(false);

  // Keep latest list & callback in refs so active Html5Qrcode camera stream always reads fresh state
  const wmsListRef = useRef<T[]>(wmsList);
  wmsListRef.current = wmsList;

  const onScanMatchedLpnRef = useRef(onScanMatchedLpn);
  onScanMatchedLpnRef.current = onScanMatchedLpn;

  const playBeep = (isSuccess: boolean) => {
    try {
      const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) return;
      const ctx = new AudioContextClass();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(isSuccess ? 1480 : 520, ctx.currentTime);
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + (isSuccess ? 0.12 : 0.2));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + (isSuccess ? 0.12 : 0.2));
    } catch {
      // ignore audio context errors
    }
  };

  const triggerHaptic = () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate(80);
      }
    } catch {
      // ignore
    }
  };

  const parseLpnBarcode = (rawText: string) => {
    const text = rawText.trim();
    let lpn: string | undefined;
    let sku: string | undefined;
    let batch: string | undefined;

    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        const obj = JSON.parse(text);
        lpn = obj.lpn || obj.serial || obj.lpn_serial_number || obj.sn;
        sku = obj.item_code || obj.itemCode || obj.sku || obj.code;
        batch = obj.batch || obj.lot;
      } catch {
        // fallback to plain string
      }
    }

    if (!lpn) {
      const delimiter = text.includes('\t') ? '\t' : text.includes('|') ? '|' : text.includes('\n') ? '\n' : null;
      if (delimiter) {
        const parts = text.split(delimiter).map(p => p.trim()).filter(Boolean);
        for (const part of parts) {
          const lower = part.toLowerCase();
          if (lower.startsWith('lpn:') || lower.startsWith('sn:') || lower.startsWith('serial:')) {
            lpn = part.split(':').slice(1).join(':').trim();
          } else if (lower.startsWith('sku:') || lower.startsWith('item:') || lower.startsWith('kode:')) {
            sku = part.split(':').slice(1).join(':').trim();
          } else if (lower.startsWith('batch:') || lower.startsWith('lot:')) {
            batch = part.split(':').slice(1).join(':').trim();
          }
        }
      }
    }

    if (!lpn) {
      const lpnMatch = text.match(/(?:lpn|sn|serial)\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
      if (lpnMatch) lpn = lpnMatch[1];
      if (!sku) {
        const skuMatch = text.match(/(?:sku|item|material|kode)\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
        if (skuMatch) sku = skuMatch[1];
      }
      if (!batch) {
        const batchMatch = text.match(/(?:batch|lot|charg)\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
        if (batchMatch) batch = batchMatch[1];
      }
    }

    const query = (lpn || text).trim();
    return { rawText: text, query, lpn, sku, batch };
  };

  const findWmsMatchesByLpn = (rawText: string, parsed: { query: string; lpn?: string; sku?: string; batch?: string }) => {
    const list = wmsListRef.current;
    const rawLower = rawText.trim().toLowerCase();
    const lpnQueryLower = (parsed.lpn || parsed.query).trim().toLowerCase();

    if (!rawLower && !lpnQueryLower) return [];

    // 1. Exact SN / LPN match (highest priority)
    const exactLpnMatches = list.filter(item => {
      const itemLpn = (item.lpn_serial_number || '').trim().toLowerCase();
      if (!itemLpn || itemLpn === '-') return false;
      return itemLpn === lpnQueryLower || itemLpn === rawLower;
    });
    if (exactLpnMatches.length > 0) return exactLpnMatches;

    // 2. Partial SN / LPN match if scanned code is at least 4 chars
    if (lpnQueryLower.length >= 4) {
      const partialLpnMatches = list.filter(item => {
        const itemLpn = (item.lpn_serial_number || '').trim().toLowerCase();
        if (!itemLpn || itemLpn === '-' || itemLpn.length < 4) return false;
        return itemLpn.includes(lpnQueryLower) || lpnQueryLower.includes(itemLpn);
      });
      if (partialLpnMatches.length > 0) return partialLpnMatches;
    }

    // 3. Exact Primary ID match
    const idMatches = list.filter(item => {
      const itemId = (item.id_wms || item.id_penyiapan || item.id_cek_fisik || '').trim().toLowerCase();
      return Boolean(itemId) && itemId === rawLower;
    });
    if (idMatches.length > 0) return idMatches;

    // 4. Structured SKU + Batch fallback (only when explicitly structured in QR)
    if (parsed.sku) {
      const skuLower = parsed.sku.trim().toLowerCase();
      const batchLower = (parsed.batch || '').trim().toLowerCase();
      const skuMatches = list.filter(item => {
        const itemSku = (item.item_code || '').trim().toLowerCase();
        if (itemSku !== skuLower) return false;
        if (batchLower) {
          return (item.batch || '').trim().toLowerCase() === batchLower;
        }
        return true;
      });
      if (skuMatches.length > 0) return skuMatches;
    }

    return [];
  };

  const stopScanner = useCallback(async () => {
    if (scannerRef.current) {
      const active = scannerRef.current;
      scannerRef.current = null;
      try {
        if (active.isScanning) {
          await active.stop();
        }
        active.clear();
      } catch {
        // ignore stop/clear race conditions
      }
    }
    setIsScanning(false);
    setTorchOn(false);
  }, []);

  const handleDecodedText = useCallback(
    async (decodedText: string) => {
      const trimmed = decodedText?.trim();
      if (!trimmed || isHandlingDecodeRef.current) return;

      const now = Date.now();
      if (
        lastDecodedCooldownRef.current.text === trimmed &&
        now - lastDecodedCooldownRef.current.time < 1800
      ) {
        return;
      }
      lastDecodedCooldownRef.current = { text: trimmed, time: now };
      isHandlingDecodeRef.current = true;
      setErrorMessage(null);

      try {
        const parsed = parseLpnBarcode(trimmed);
        const matches = findWmsMatchesByLpn(trimmed, parsed);

        playBeep(matches.length > 0);
        triggerHaptic();

        setIsUpdatingStatus(true);
        const outcome = await onScanMatchedLpnRef.current(trimmed, matches);
        setScanOutcome(outcome);
        setHasScanned(true);

        setRecentScans(prev => [
          {
            text: trimmed,
            query: outcome.query || parsed.query,
            matchedCount: outcome.matchedItems.length,
            updatedCount: outcome.updatedCount,
            alreadyAdaCount: outcome.alreadyAdaCount,
            primaryLocation: outcome.matchedItems[0]?.location,
            primaryItemName: outcome.matchedItems[0]?.item_name || outcome.matchedItems[0]?.item_code,
            timestamp: new Date()
          },
          ...prev.filter(entry => entry.text !== trimmed).slice(0, 9)
        ]);

        if (!continuousMode) {
          await stopScanner();
        }
      } finally {
        setIsUpdatingStatus(false);
        isHandlingDecodeRef.current = false;
      }
    },
    [continuousMode, stopScanner]
  );

  const startScanner = useCallback(
    async (cameraId: string) => {
      setErrorMessage(null);
      try {
        await stopScanner();

        const container = document.getElementById(scannerContainerId);
        if (!container) return;

        const html5QrCode = new Html5Qrcode(scannerContainerId, {
          formatsToSupport: SUPPORTED_LPN_FORMATS,
          verbose: false
        });
        scannerRef.current = html5QrCode;

        const qrboxFunction = (viewfinderWidth: number, viewfinderHeight: number) => {
          const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
          const qrboxWidth = Math.floor(minEdge * 0.85);
          const qrboxHeight = Math.floor(minEdge * 0.58);
          return { width: Math.max(210, qrboxWidth), height: Math.max(130, qrboxHeight) };
        };

        await html5QrCode.start(
          cameraId,
          {
            fps: 18,
            qrbox: qrboxFunction,
            aspectRatio: 1.3333
          },
          decodedText => {
            handleDecodedText(decodedText);
          },
          () => {
            // ignore frame read misses
          }
        );

        setIsScanning(true);

        try {
          const capabilities = html5QrCode.getRunningTrackCameraCapabilities();
          const torchFeat = (capabilities as unknown as { torchFeature?: () => { isSupported?: () => boolean } })?.torchFeature?.();
          setTorchSupported(Boolean(torchFeat?.isSupported?.()));
        } catch {
          setTorchSupported(false);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        setIsScanning(false);
        setErrorMessage(
          msg || 'Tidak dapat mengaktifkan kamera. Periksa izin kamera atau gunakan tab Manual / Upload Gambar.'
        );
      }
    },
    [handleDecodedText, stopScanner]
  );

  // Enumerate cameras when modal opens
  useEffect(() => {
    if (!isOpen) {
      stopScanner();
      setScanOutcome(null);
      setHasScanned(false);
      setErrorMessage(null);
      setManualInput('');
      return;
    }

    let isMounted = true;

    Html5Qrcode.getCameras()
      .then(devices => {
        if (!isMounted) return;
        if (devices && devices.length > 0) {
          setCameras(devices);
          const backCam = devices.find(d => {
            const lbl = d.label.toLowerCase();
            return (
              lbl.includes('back') ||
              lbl.includes('rear') ||
              lbl.includes('belakang') ||
              lbl.includes('environment')
            );
          });
          setSelectedCameraId(backCam ? backCam.id : devices[0].id);
        } else {
          setErrorMessage('Kamera tidak terdeteksi. Gunakan Upload Gambar atau Manual / Pistol Scanner.');
        }
      })
      .catch(() => {
        if (!isMounted) return;
        setErrorMessage('Izin kamera belum aktif. Anda tetap dapat memindai via Upload Gambar atau Input Manual.');
      });

    return () => {
      isMounted = false;
      stopScanner();
    };
  }, [isOpen, stopScanner]);

  // Manage camera lifecycle per active tab & scan pause state
  useEffect(() => {
    if (!isOpen) return;

    if (activeTab === 'camera' && selectedCameraId && (!hasScanned || continuousMode)) {
      startScanner(selectedCameraId);
    } else {
      stopScanner();
    }
  }, [isOpen, activeTab, selectedCameraId, hasScanned, continuousMode, startScanner, stopScanner]);

  // Auto-focus manual/pistol scanner input when tab switches to 'manual'
  useEffect(() => {
    if (isOpen && activeTab === 'manual') {
      const timer = window.setTimeout(() => {
        manualInputRef.current?.focus();
      }, 80);
      return () => window.clearTimeout(timer);
    }
  }, [isOpen, activeTab]);

  // Escape key closes modal safely
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopScanner().then(onClose);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, stopScanner]);

  const toggleTorch = async () => {
    if (!scannerRef.current || !isScanning) return;
    try {
      const nextState = !torchOn;
      await (scannerRef.current as unknown as { applyVideoConstraints: (c: unknown) => Promise<void> }).applyVideoConstraints({
        advanced: [{ torch: nextState }]
      });
      setTorchOn(nextState);
    } catch {
      // ignore if unsupported
    }
  };

  const handleFileUploadScan = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);

    try {
      const fileReaderQr = new Html5Qrcode('wms-lpn-upload-temp-reader', {
        formatsToSupport: SUPPORTED_LPN_FORMATS,
        verbose: false
      });
      const decoded = await fileReaderQr.scanFile(file, true);
      fileReaderQr.clear();
      await handleDecodedText(decoded);
    } catch {
      setErrorMessage('QR Code / Barcode LPN tidak terbaca pada gambar. Pastikan fokus jelas dan tidak terpotong.');
    } finally {
      e.target.value = '';
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = manualInput.trim();
    if (!val) return;
    await handleDecodedText(val);
    setManualInput('');
    manualInputRef.current?.focus();
  };

  const handleScanNext = () => {
    setScanOutcome(null);
    setHasScanned(false);
    setErrorMessage(null);
    lastDecodedCooldownRef.current = { text: '', time: 0 };
    if (activeTab === 'manual') {
      manualInputRef.current?.focus();
    }
  };

  const handleApplyToTableAndClose = (query: string) => {
    stopScanner().then(() => {
      if (onApplySearchFilter) {
        onApplySearchFilter(query);
      }
      onClose();
    });
  };

  const handleCloseSafely = () => {
    stopScanner().then(onClose);
  };

  if (!isOpen || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-4 bg-slate-900/75 backdrop-blur-xs animate-fade-in"
      onClick={handleCloseSafely}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl overflow-hidden flex flex-col max-h-[92vh]"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-cyan-500/20 border border-cyan-400/40 text-cyan-300 flex items-center justify-center shrink-0">
              <ScanLine size={17} />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-black tracking-tight truncate m-0">
                Scan LPN {moduleLabel} — Otomatis Status Ada
              </h3>
              <p className="text-[11px] text-slate-300 truncate m-0">
                Pindai QR / Barcode SN/LPN untuk mencari item dan mengubah status ke Ada
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCloseSafely}
            aria-label="Tutup pemindai LPN"
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        {/* Mode Tabs & Continuous Switch */}
        <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
            <button
              type="button"
              onClick={() => setActiveTab('camera')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'camera'
                  ? 'bg-white text-cyan-800 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Camera size={13} />
              <span>Kamera</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('manual')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'manual'
                  ? 'bg-white text-cyan-800 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Keyboard size={13} />
              <span>Scanner / Manual</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('upload')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'upload'
                  ? 'bg-white text-cyan-800 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Upload size={13} />
              <span>Gambar</span>
            </button>
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 cursor-pointer select-none whitespace-nowrap shrink-0">
            <input
              type="checkbox"
              checked={continuousMode}
              onChange={e => setContinuousMode(e.target.checked)}
              className="rounded text-cyan-600 focus:ring-cyan-500 cursor-pointer"
            />
            <span>Scan Beruntun</span>
          </label>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto flex-1 space-y-3 text-xs">
          {/* Camera Controls */}
          {activeTab === 'camera' && (
            <div className="space-y-2.5">
              {cameras.length > 0 && (
                <div className="flex items-center gap-2">
                  <select
                    value={selectedCameraId}
                    onChange={e => setSelectedCameraId(e.target.value)}
                    className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700 focus:outline-none focus:ring-1.5 focus:ring-cyan-500"
                    aria-label="Pilih Kamera"
                  >
                    {cameras.map((cam, idx) => (
                      <option key={cam.id} value={cam.id}>
                        {cam.label || `Kamera ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                  {torchSupported && (
                    <button
                      type="button"
                      onClick={toggleTorch}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        torchOn
                          ? 'bg-amber-500 text-white border-amber-600'
                          : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200'
                      }`}
                    >
                      {torchOn ? <Zap size={13} /> : <ZapOff size={13} />}
                      <span>Lampu</span>
                    </button>
                  )}
                </div>
              )}

              {/* Camera Viewport */}
              {(!hasScanned || continuousMode) && (
                <div className="relative rounded-xl overflow-hidden border border-slate-300 bg-slate-950 min-h-[240px] flex items-center justify-center">
                  <div id={scannerContainerId} className="w-full" />
                  {!isScanning && !errorMessage && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-300 pointer-events-none">
                      <RefreshCw size={22} className="animate-spin text-cyan-400" />
                      <span className="text-xs font-semibold">Menyiapkan kamera pemindai LPN...</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Manual / Barcode Pistol Input */}
          {activeTab === 'manual' && (
            <form onSubmit={handleManualSubmit} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
              <label className="block text-xs font-bold text-slate-800">
                Scan dengan Pistol Barcode atau Ketik SN / LPN
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <QrCode size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-cyan-700" />
                  <input
                    ref={manualInputRef}
                    type="text"
                    value={manualInput}
                    onChange={e => setManualInput(e.target.value)}
                    placeholder="Arahkan scanner ke sini atau ketik SN / LPN lalu Enter..."
                    className="w-full pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white font-mono text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-cyan-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!manualInput.trim() || isUpdatingStatus}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-700 disabled:opacity-50 text-white text-xs font-black transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Search size={14} />
                  <span>Cari & Set Ada</span>
                </button>
              </div>
              <p className="text-[11px] text-slate-500 m-0">
                Pemindai barcode USB/Bluetooth yang mengirim tombol Enter otomatis akan langsung mencocokkan LPN dan mengubah status ke <strong>Ada</strong>.
              </p>
            </form>
          )}

          {/* Image Upload Scan */}
          {activeTab === 'upload' && (
            <div className="p-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-center space-y-2.5">
              <div id="wms-lpn-upload-temp-reader" className="hidden" />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleFileUploadScan}
                className="hidden"
              />
              <QrCode size={28} className="mx-auto text-cyan-600" />
              <div>
                <p className="font-bold text-slate-800 m-0">Pilih Foto Label QR / Barcode LPN</p>
                <p className="text-[11px] text-slate-500 mt-0.5 m-0">
                  Mendukung QR Code, Code 128, Code 39, DataMatrix, dan EAN
                </p>
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                <Upload size={13} />
                <span>Pilih Gambar Barcode</span>
              </button>
            </div>
          )}

          {/* Camera / Scan Error */}
          {errorMessage && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
              <AlertCircle size={15} className="shrink-0 mt-0.5 text-rose-600" />
              <div className="flex-1 text-xs font-semibold leading-relaxed">{errorMessage}</div>
            </div>
          )}

          {/* Scan Result Panel */}
          {hasScanned && scanOutcome && (
            <div
              className={`p-3.5 rounded-xl border space-y-2.5 ${
                scanOutcome.matchedItems.length === 0
                  ? 'bg-rose-50 border-rose-200'
                  : scanOutcome.updatedCount > 0
                  ? 'bg-emerald-50 border-emerald-200'
                  : 'bg-amber-50 border-amber-200'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  {scanOutcome.matchedItems.length === 0 ? (
                    <AlertCircle size={17} className="text-rose-600 shrink-0 mt-0.5" />
                  ) : scanOutcome.updatedCount > 0 ? (
                    <CheckCircle2 size={17} className="text-emerald-600 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle size={17} className="text-amber-600 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-black text-slate-900 text-xs">
                      {scanOutcome.matchedItems.length === 0
                        ? `LPN "${scanOutcome.query}" Tidak Ditemukan`
                        : scanOutcome.updatedCount > 0
                        ? `${scanOutcome.updatedCount} Item Otomatis Diubah ke Status "Ada"`
                        : `Sudah Pernah Discan — ${scanOutcome.alreadyAdaCount} Item Sudah Berstatus "Ada"`}
                    </div>
                    <div className="text-[11px] text-slate-600 font-mono truncate mt-0.5">
                      LPN: <span className="font-bold text-slate-900">{scanOutcome.query}</span>
                    </div>
                  </div>
                </div>

                {!continuousMode && activeTab === 'camera' && (
                  <button
                    type="button"
                    onClick={handleScanNext}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <RefreshCw size={11} />
                    <span>Scan Lagi</span>
                  </button>
                )}
              </div>

              {/* Matched Rows List */}
              {scanOutcome.matchedItems.length > 0 && (
                <div className="space-y-1.5 max-h-44 overflow-y-auto pr-0.5">
                  {scanOutcome.matchedItems.map((item, idx) => (
                    <div
                      key={item.id_wms || item.id_penyiapan || item.id_cek_fisik || `${item.item_code}-${idx}`}
                      className="p-2.5 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-bold text-slate-900 text-xs truncate flex items-center gap-1.5">
                          <Package size={12} className="text-cyan-700 shrink-0" />
                          <span className="truncate">{item.item_name || item.item_code}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 font-mono tabular-nums">
                          <span className="inline-flex items-center gap-1">
                            <MapPin size={10} className="text-slate-400" />
                            <span>{item.location || '-'}</span>
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>LPN: {item.lpn_serial_number || '-'}</span>
                          <span aria-hidden="true">·</span>
                          <span>Qty: {item.last_qty ?? 0}</span>
                          {item.batch && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Batch: {item.batch}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="px-2 py-0.5 rounded bg-emerald-50 border border-emerald-300 text-emerald-800 text-[11px] font-bold">
                          Ada
                        </span>
                        {onOpenDetail && (
                          <button
                            type="button"
                            onClick={() => {
                              stopScanner().then(() => {
                                onOpenDetail(item);
                                onClose();
                              });
                            }}
                            className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-700 cursor-pointer"
                            title="Lihat Detail Item"
                          >
                            <ArrowRight size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                {onApplySearchFilter && (
                  <button
                    type="button"
                    onClick={() => handleApplyToTableAndClose(scanOutcome.query)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    <Search size={12} />
                    <span>Tampilkan di Tabel {moduleLabel}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Recent Scans History */}
          {recentScans.length > 0 && (
            <div className="pt-1 border-t border-slate-200 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-500">
                <History size={12} />
                <span>Riwayat Scan Sesi Ini ({recentScans.length})</span>
              </div>
              <div className="space-y-1 max-h-28 overflow-y-auto">
                {recentScans.map((entry, idx) => (
                  <div
                    key={`${entry.text}-${idx}`}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200/80 flex items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="font-mono font-bold text-slate-800 truncate">{entry.query}</span>
                      {entry.primaryItemName && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span className="text-slate-600 truncate">{entry.primaryItemName}</span>
                        </>
                      )}
                      {entry.primaryLocation && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span className="font-mono text-slate-500 shrink-0">{entry.primaryLocation}</span>
                        </>
                      )}
                    </div>
                    <span
                      className={`font-bold shrink-0 ${
                        entry.matchedCount === 0
                          ? 'text-rose-600'
                          : entry.updatedCount > 0
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {entry.matchedCount === 0
                        ? 'Tidak ditemukan'
                        : entry.updatedCount > 0
                        ? `Ada (${entry.updatedCount})`
                        : 'Sudah Ada'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 text-[11px] text-slate-500">
          <span className="tabular-nums">Total data siap pindai: {wmsList.length.toLocaleString('id-ID')} baris</span>
          <button
            type="button"
            onClick={handleCloseSafely}
            className="px-3 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-bold transition-colors cursor-pointer"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

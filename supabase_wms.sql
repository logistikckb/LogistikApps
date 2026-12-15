-- ==============================================================================
-- LOGISTIK PORTAL - SKRIP SQL EDITOR KHUSUS TABEL DATABASE MENU WMS (public.data_wms)
-- Duplikat 100% dari struktur tabel public.data_cek_fisik_pemusnahan (Cek Fisik Pemusnahan)
-- Salin dan jalankan skrip ini di SQL Editor Supabase (New query -> Paste -> Run)
-- ==============================================================================

-- 1. Pastikan fungsi trigger auto-update updated_at tersedia
CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = TIMEZONE('utc'::text, NOW());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 2. Buat Tabel public.data_wms (Struktur Kolom 100% Identik dengan public.data_cek_fisik_pemusnahan)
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

-- 3. Indexing untuk Performa Pencarian, Sortir Lokasi & Filter Cepat
CREATE INDEX IF NOT EXISTS idx_data_wms_item_code ON public.data_wms(item_code);
CREATE INDEX IF NOT EXISTS idx_data_wms_status ON public.data_wms(status);
CREATE INDEX IF NOT EXISTS idx_data_wms_batch ON public.data_wms(batch);
CREATE INDEX IF NOT EXISTS idx_data_wms_location ON public.data_wms(location);
CREATE INDEX IF NOT EXISTS idx_data_wms_created_at ON public.data_wms(created_at DESC);

-- 4. Trigger Otomatis untuk Kolom updated_at
DROP TRIGGER IF EXISTS set_data_wms_updated_at ON public.data_wms;
CREATE TRIGGER set_data_wms_updated_at
    BEFORE UPDATE ON public.data_wms
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

-- 5. Hak Akses (Grant) & Kebijakan Row-Level Security (RLS)
-- Mengizinkan role anon & authenticated (Admin & Pelaksana) melakukan operasi sesuai aplikasi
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

-- 6. Aktifkan Supabase Realtime pada Tabel public.data_wms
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
END $$;

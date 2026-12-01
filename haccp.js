// ============================================================================
// HACCP (BGN / SPPG & Codex Alimentarius) + Google Gemini AI Module
// File: haccp.js
// Terintegrasi dengan Dashboard Ahli Gizi (#nutritionistLayout) & Supabase
// ============================================================================

const HACCP_LOCAL_STORE_KEY = 'mbg_haccp_store_v1';
const HACCP_LOCAL_GEMINI_KEY = 'mbg_haccp_gemini_v1';
const HACCP_CLOUD_CONFIG_KEY = 'haccp_store_v1';
const HACCP_CLOUD_GEMINI_KEY = 'haccp_gemini_config';

let haccpInitialized = false;
let haccpActiveSection = 'team';
let haccpActiveStudyId = null;
let haccpChatHistory = [];
let haccpLastExplainContext = '';
let haccpSelectedRawCategory = 'ALL';
let haccpShowRiskReference = false;

// --- RISK MATRIX & SCORING RULES (Sesuai Laporan HACCP BGN) ---
// Probability (Peluang): R (Rendah/Low), S (Sedang/Medium), T (Tinggi/High)
// Severity (Keparahan): R (Rendah/Low), S (Sedang/Medium), T (Tinggi/High)
// Matriks: Low x Low = L; Low x Med = M; Med x Med = M; High on either axis (except Low+High in some variants) -> per Table 69:
// Probability \ Severity | Low | Medium | High
// High                   | H   | H      | H
// Medium                 | M   | M      | H
// Low                    | L   | M      | H
function haccpCalcMatrixLevel(prob, sev) {
    const p = String(prob || 'R').toUpperCase();
    const s = String(sev || 'R').toUpperCase();
    if (s === 'T' || p === 'T') return 'H';
    if (p === 'S' || s === 'S') return 'M';
    return 'L';
}

function haccpIsSignificant(prob, sev) {
    const lvl = haccpCalcMatrixLevel(prob, sev);
    return lvl === 'H' || lvl === 'M';
}

// Codex Decision Tree (Q1 - Q4 / P1 - P4)
// Q1: Apakah ada tindakan pengendalian terhadap bahaya ini? (Ya/Tidak) -> Jika Tidak & butuh keamanan -> modifikasi proses.
// Q2: Apakah tahap ini dirancang khusus untuk menghilangkan/mengurangi bahaya ke tingkat aman? (Ya -> CCP)
// Q3: Dapatkah kontaminasi meningkat melebihi batas aman? (Ya -> lanjut Q4, Tidak -> Bukan CCP)
// Q4: Apakah tahap berikutnya dapat menghilangkan/mengurangi bahaya ke tingkat aman? (Ya -> Bukan CCP, Tidak -> CCP)
function haccpEvaluateDecisionTree(q1, q2, q3, q4) {
    const norm = v => {
        const s = String(v || '-').trim().toUpperCase();
        if (s === 'Y' || s === 'YA' || s === 'YES') return 'Y';
        if (s === 'N' || s === 'T' || s === 'TIDAK' || s === 'NO') return 'N';
        return '-';
    };
    const a1 = norm(q1), a2 = norm(q2), a3 = norm(q3), a4 = norm(q4);
    if (a1 === '-') return 'Bukan CCP';
    if (a1 === 'N') return 'Bukan CCP'; // Perlu modifikasi tahap/PRP jika perlu untuk keamanan
    if (a2 === 'Y') return 'CCP';
    if (a3 === 'N') return 'Bukan CCP';
    if (a3 === 'Y' && a4 === 'N') return 'CCP';
    if (a3 === 'Y' && a4 === 'Y') return 'Bukan CCP';
    return 'Bukan CCP';
}

// --- REFERENCE DATA: BGN RISK CATEGORIES & PATHOGENS (Dari Laporan HACCP 160+ Hal) ---
const HACCP_RISK_CATEGORIES = [
    {
        level: 'Kategori I (Risiko Tinggi · Nilai = 3)',
        likelihood: 'Sering terjadi',
        badge: 'bg-red-50 text-red-700 border-red-200',
        items: [
            'Produk yang mengandung ikan, telur, sayur, serealia dan/atau susu yang perlu direfrigerasi.',
            'Daging segar, daging unggas, ikan mentah, dan produk olahan susu.',
            'Produk dengan nilai pH >= 4,6 yang disterilisasi dalam wadah tertutup hermetis.'
        ]
    },
    {
        level: 'Kategori II (Risiko Sedang · Nilai = 2)',
        likelihood: 'Jarang terjadi',
        badge: 'bg-amber-50 text-amber-700 border-amber-200',
        items: [
            'Produk kering atau beku mengandung ikan, daging, telur, sayuran, atau serealia (termasuk tepung/bumbu).',
            'Sandwich dan kue pai daging untuk konsumsi segar.',
            'Produk berbasis lemak (coklat, margarin, spreads, mayones, dressing).'
        ]
    },
    {
        level: 'Kategori III (Risiko Rendah · Nilai = 1)',
        likelihood: 'Sangat jarang terjadi',
        badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        items: [
            'Produk kering kadar air rendah (beras kering, gula pasir, garam, bumbu kering terkemas rapat).',
            'Buah utuh berkulit tebal yang dicuci dan dikupas sebelum dikonsumsi.',
            'Minuman kemasan UHT/steril komersial yang masih tersegel utuh dan belum kadaluarsa.'
        ]
    }
];

const HACCP_PATHOGEN_SEVERITY = {
    high: ['Salmonella enteritidis', 'Escherichia coli (STEC/patogen)', 'Salmonella typhi / paratyphi', 'Vibrio cholerae', 'Clostridium botulinum', 'Listeria monocytogenes (pada kelompok rentan)'],
    medium: ['Salmonella spp.', 'Shigella spp.', 'Campylobacter jejuni', 'Staphylococcus aureus (enterotoksin)', 'Enterobacteriaceae'],
    low: ['Bacillus cereus', 'Clostridium perfringens', 'Taenia saginata', 'Kapang / Khamir pembusuk']
};

// --- PRE-SEEDED RAW MATERIALS (Dari Laporan HACCP SPPG BGN) ---
const HACCP_SEED_RAW_MATERIALS = [
    {
        id: 'raw_beras',
        category: 'Bahan Pokok',
        name: 'Beras',
        unit: 'Kg (25 kg/karung)',
        brand: 'Lokal / Medium-Premium',
        generalDesc: 'Produk berupa makanan pokok sumber karbohidrat utama menu MBG.',
        composition: 'Beras 100%',
        characteristics: 'Fisik: Butir utuh putih bersih, kering, aroma khas beras normal, bebas kutu/kerikil/logam. Kimia: Bebas residu pestisida melebihi BMR. Biologi: Bebas pertumbuhan jamur, ALT <= 10^5 koloni/g, Bacillus cereus <= 10^4 koloni/g.',
        packaging: 'Karung plastik food grade tertutup rapat.',
        labeling: 'Nama produk, berat bersih 25 kg, tanggal kemas/giling.',
        shelfLife: '6–12 bulan setelah tanggal produksi.',
        storage: 'Gudang kering (suhu ruang, RH < 70%), di atas palet minimal 15 cm dari lantai & dinding, bebas hama & bahan kimia.',
        targetConsumer: 'Penerima manfaat MBG (PAUD, TK, SD, SMP, SMA, Bumil/Busui).',
        usage: 'Dicuci bersih dengan air mengalir lalu ditanak dengan steamer hingga suhu akhir >= 100°C.'
    },
    {
        id: 'raw_minyak',
        category: 'Bahan Pokok',
        name: 'Minyak Goreng Kelapa Sawit',
        unit: 'Liter / Pouch (2 L / 18 L)',
        brand: 'Kemasan Standar BPOM / SNI',
        generalDesc: 'Minyak nabati rafinasi untuk menggoreng dan menumis lauk serta bumbu.',
        composition: 'Minyak kelapa sawit (olein), Vitamin A.',
        characteristics: 'Fisik: Jernih kekuningan, tidak tengik, bebas kotoran. Kimia: Bilangan peroksida < 10 mek O2/kg, asam lemak bebas <= 0,3%. Biologi: Bebas Salmonella, E. coli <= 3 APM/g.',
        packaging: 'Pouch / jerigen plastik food grade tersegel rapat.',
        labeling: 'BPOM RI MD, Halal, komposisi, tanggal kadaluarsa.',
        shelfLife: '12 bulan sebelum kemasan dibuka.',
        storage: 'Gudang kering sejuk, terhindar sinar matahari langsung.',
        targetConsumer: 'Umum / Bahan pengolahan dapur SPPG.',
        usage: 'Digunakan untuk menggoreng/menumis pada suhu kerja terkontrol dan tidak dipakai berulang hingga menghitam/berbusa.'
    },
    {
        id: 'raw_ayam_fillet',
        category: 'Lauk Hewani',
        name: 'Daging Ayam Fillet Dada',
        unit: 'Kg',
        brand: 'RPH Bersertifikat Halal & NKV',
        generalDesc: 'Bahan baku protein hewani utama untuk olahan ayam katsu, ayam goreng, atau tumisan.',
        composition: '100% daging ayam bagian dada tanpa tulang & kulit.',
        characteristics: 'Fisik: Warna putih kemerahan segar, kenyal, tidak berlendir, aroma segar khas daging ayam, bebas tulang/bulu/pecahan darah. Kimia: Bebas formalin/boraks/residu antibiotik. Biologi: Salmonella negatif/25g, E. coli & Campylobacter terkendali.',
        packaging: 'Plastik vakum / food grade tertutup rapat dalam box berpendingin.',
        labeling: 'Nama produk, tanggal potong/beku, sertifikat NKV/Halal.',
        shelfLife: 'Chiller (0–4°C) maks. 2 hari; Freezer (-18°C) maks. 3 bulan.',
        storage: 'Disimpan di freezer (-18°C s/d -20°C) atau chiller (0–4°C), terpisah dari sayuran & makanan matang.',
        targetConsumer: 'Anak sekolah PAUD–SMA melalui proses pemasakan sempurna.',
        usage: 'Thawing di chiller atau air bersih mengalir, dimarinasi dan dimasak hingga suhu internal >= 90°C (atau inti minimal 74°C–100°C).'
    },
    {
        id: 'raw_telur',
        category: 'Lauk Hewani',
        name: 'Telur Ayam Ras',
        unit: 'Kg / Rak',
        brand: 'Supplier Lokal Terverifikasi',
        generalDesc: 'Sumber protein hewani serbaguna untuk lauk telur rebus, dadar, balado, atau campuran adonan.',
        composition: 'Telur ayam utuh 100%.',
        characteristics: 'Fisik: Cangkang utuh tidak retak, bersih dari kotoran/feses, tidak berbau busuk. Biologi: Risiko Salmonella enteritidis pada cangkang/isi.',
        packaging: 'Egg tray bersih (plastik food grade / karton baru).',
        labeling: 'Tanggal panen/pengiriman & asal peternakan.',
        shelfLife: '14 hari di suhu sejuk/chiller.',
        storage: 'Disimpan di ruang sejuk kering atau chiller (4–10°C), dicuci sesaat sebelum dipecah/dimasak (bukan sebelum disimpan).',
        targetConsumer: 'Penerima manfaat MBG setelah pemasakan matang sempurna.',
        usage: 'Cuci bersih sebelum diolah, masak hingga putih dan kuning telur matang sempurna (>= 75°C).'
    },
    {
        id: 'raw_tempe',
        category: 'Lauk Nabati',
        name: 'Tempe Kedelai',
        unit: 'Papan / Kg',
        brand: 'Pengrajin Tempe Higenis',
        generalDesc: 'Produk fermentasi kedelai sumber protein nabati menu harian.',
        composition: 'Kedelai, ragi tempe (Rhizopus sp.).',
        characteristics: 'Fisik: Padat kompak dengan miselium putih merata, tidak berlendir, tidak berbau amoniak/busuk. Biologi: Bebas kapang kontaminan hitam/kuning & Bacillus cereus tinggi.',
        packaging: 'Plastik food grade berlubang halus atau daun pisang bersih.',
        labeling: 'Tanggal produksi harian.',
        shelfLife: '1–2 hari di suhu ruang; 3–4 hari di chiller.',
        storage: 'Chiller suhu 4°C atau langsung diolah di hari penerimaan.',
        targetConsumer: 'Penerima manfaat MBG.',
        usage: 'Dipotong, dibumbui, lalu digoreng/dibacem/ditumis hingga matang sempurna.'
    },
    {
        id: 'raw_wortel',
        category: 'Sayur',
        name: 'Wortel Segar',
        unit: 'Kg',
        brand: 'Pasar Induk / Mitra Tani',
        generalDesc: 'Sayuran sumber vitamin A (beta karoten) untuk sayur sop, capcay, dan tumisan.',
        composition: 'Wortel segar 100%.',
        characteristics: 'Fisik: Warna oranye cerah, keras/renyah, tidak busuk/berlubang, bebas tanah menempel. Kimia: Bebas residu pestisida berlebih. Biologi: Bebas E. coli dan telur cacing setelah pencucian.',
        packaging: 'Keranjang plastik berventilasi / karung jaring bersih.',
        labeling: 'Tag tanggal penerimaan.',
        shelfLife: '5–7 hari di chiller (4–8°C).',
        storage: 'Chiller sayuran suhu 4–8°C terpisah dari daging mentah.',
        targetConsumer: 'Penerima manfaat MBG.',
        usage: 'Dikupas, dicuci dengan air bersih mengalir & food-grade vegetable wash, dipotong, dan dimasak.'
    },
    {
        id: 'raw_jeruk',
        category: 'Buah',
        name: 'Buah Segar (Jeruk / Pir / Anggur)',
        unit: 'Kg',
        brand: 'Mitra Buah Segar',
        generalDesc: 'Buah segar pencuci mulut sumber vitamin C & serat siap santap.',
        composition: 'Buah segar utuh 100%.',
        characteristics: 'Fisik: Kulit mulus, tidak memar/busuk/berjamur, ukuran seragam, matang optimal. Kimia: Bebas residu pestisida & lilin non-food grade. Biologi: Bebas STEC, Salmonella, Listeria.',
        packaging: 'Keranjang plastik food grade / dus berventilasi.',
        labeling: 'Jenis buah & tanggal datang.',
        shelfLife: '3–7 hari di chiller (4–8°C).',
        storage: 'Chiller buah suhu 4–8°C.',
        targetConsumer: 'Penerima manfaat MBG (dimakan langsung tanpa pemanasan).',
        usage: 'Dicuci menggunakan larutan sanitizer food-grade (klorin/peroksida sesuai takaran aman) lalu dibilas air minum/air bersih berkualitas sebelum diporsikan ke ompreng.'
    },
    {
        id: 'raw_susu_uht',
        category: 'Minuman Kemasan',
        name: 'Susu UHT Kemasan',
        unit: 'Kotak (115 ml – 125 ml)',
        brand: 'Pabrikan Terdaftar BPOM & Halal',
        generalDesc: 'Minuman susu steril komersial siap minum pendamping paket MBG.',
        composition: 'Susu sapi segar, padatan susu, vitamin & mineral.',
        characteristics: 'Fisik: Kemasan tetrapak utuh, tidak penyok/kembung/bocor, warna putih susu normal, tidak menggumpal. Kimia: Pb < 0,02 mg/kg, Cd < 0,05 mg/kg. Biologi: Steril komersial (ALT < 10^4 koloni/ml, bebas Enterobacteriaceae).',
        packaging: 'Kemasan aseptik multilayer tersegel + karton induk.',
        labeling: 'BPOM RI MD, Halal MUI, kode produksi, tanggal kadaluarsa jelas.',
        shelfLife: '6–12 bulan suhu ruang sebelum dibuka.',
        storage: 'Gudang kering sejuk (< 28°C), di atas palet, terapkan FEFO (First Expired First Out).',
        targetConsumer: 'Anak sekolah PAUD–SMA.',
        usage: 'Periksa keutuhan kemasan & expired date saat distribusi; langsung diminum menggunakan sedotan steril.'
    }
];

// --- PRE-SEEDED PROCESS FLOW TEMPLATES (Dari Bab Diagram Alir .docx) ---
const HACCP_FLOW_TEMPLATES = {
    lauk_hewani: [
        { step: '1. Penerimaan Bahan Baku', desc: 'Cek spesifikasi, suhu dingin/beku, sertifikat Halal/NKV, bebas bau & tulang asing.', isCcp: false },
        { step: '2. Penyimpanan Dingin/Beku', desc: 'Simpan daging di freezer (-18°C) atau chiller (0–4°C), pisahkan dari bahan siap makan.', isCcp: false },
        { step: '3. Thawing (Pencairan)', desc: 'Pindahkan daging beku ke chiller (0–5°C) atau rendam dalam kemasan tertutup dengan air bersih mengalir.', isCcp: true },
        { step: '4. Persiapan & Pencampuran/Marinasi', desc: 'Pemotongan, pencucian, pelapisan/marinasi menggunakan alat terpisah & APD lengkap penjamah.', isCcp: true },
        { step: '5. Pemasakan / Penggorengan / Perebusan', desc: 'Masak hingga matang merata dengan suhu inti >= 90°C (atau >100°C deep frying 6–8 menit), tidak pakai minyak jelantah.', isCcp: true },
        { step: '6. Pendinginan Terkontrol & Pemorsian Ompreng', desc: 'Tiriskan pada wadah bersih tertutup, porsikan ke ompreng stainless steel food grade dengan penjepit & APD lengkap.', isCcp: true },
        { step: '7. Penyimpanan Sementara & Distribusi (Mobil Box)', desc: 'Antar dengan mobil box tertutup ke sekolah penerima. Batas konsumsi maks. 4 jam setelah selesai dimasak.', isCcp: true }
    ],
    nasi: [
        { step: '1. Penerimaan Beras', desc: 'Cek karung utuh, bebas kutu, jamur, kerikil, dan kelembapan normal.', isCcp: false },
        { step: '2. Penyimpanan Gudang Kering', desc: 'Simpan di atas palet minimal 15 cm dari lantai/dinding, sistem FIFO.', isCcp: false },
        { step: '3. Pencucian Beras', desc: 'Cuci beras dengan air bersih standar air minum hingga kotoran terangkat.', isCcp: false },
        { step: '4. Penanakan dengan Mesin Steamer', desc: 'Kukus/tanak menggunakan steamer dengan suhu akhir 100°C selama waktu standar hingga tanak.', isCcp: true },
        { step: '5. Pemorsian ke Ompreng', desc: 'Porsikan menggunakan centong bersih & sarung tangan food grade setelah uap berlebih turun.', isCcp: false },
        { step: '6. Distribusi ke Penerima Manfaat', desc: 'Kirim dalam ompreng tertutup rapat maksimal 4 jam sebelum dikonsumsi.', isCcp: true }
    ],
    buah: [
        { step: '1. Penerimaan Buah Segar', desc: 'Sortir kesegaran, kulit tidak busuk/memar, bebas serangga.', isCcp: false },
        { step: '2. Penyimpanan Chiller Buah', desc: 'Simpan suhu 4–8°C dalam keranjang bersih berventilasi.', isCcp: false },
        { step: '3. Pencucian Sanitizer Food-Grade', desc: 'Cuci buah menggunakan chemical food-grade penghilang pestisida/mikroba sesuai dosis, lalu bilas air berkualitas.', isCcp: true },
        { step: '4. Penirisan & Pengemasan Ompreng', desc: 'Tiriskan hingga kering di rak bersih, letakkan di sekat ompreng menggunakan sarung tangan.', isCcp: false },
        { step: '5. Distribusi', desc: 'Kirim dalam mobil box tertutup menuju sekolah penerima.', isCcp: false }
    ],
    susu: [
        { step: '1. Penerimaan Susu UHT', desc: 'Cek CoA, BPOM, expired date, serta kondisi dus tidak penyok/bocor/kembung.', isCcp: false },
        { step: '2. Penyimpanan Gudang Kering (FEFO)', desc: 'Susun rapi di rak/palet suhu sejuk kering, dahulukan kadaluarsa terdekat.', isCcp: false },
        { step: '3. Sortir Ulang Sebelum Distribusi', desc: 'Pisahkan kemasan rusak/kembung sebelum dimasukkan ke keranjang distribusi.', isCcp: false },
        { step: '4. Distribusi ke Sekolah', desc: 'Kirim bersama paket ompreng menggunakan mobil box tertutup.', isCcp: false }
    ]
};

// --- DEFAULT SAMPLE STUDY (AYAM KATSU - DARI LAPORAN HACCP 160+ HALAMAN) ---
function haccpCreateDefaultAyamKatsuStudy() {
    return {
        id: 'study_ayam_katsu_bgn',
        menuName: 'Ayam Katsu',
        targetGroup: 'Anak Sekolah (PAUD, TK, SD, SMP, SMA)',
        portions: 250,
        revision: 'Rev. 01',
        createdAt: '2026-12-01',
        updatedAt: new Date().toISOString(),
        cookedDesc: {
            namaProduk: 'Ayam Katsu',
            brand: '-',
            deskripsiUmum: 'Produk berupa masakan daging ayam fillet dada tanpa tulang yang dilapisi tepung panir dan disajikan dengan saus tomat/asam manis terpisah.',
            komposisi: 'Daging ayam fillet dada, garam, lada bubuk, kaldu bubuk, minyak goreng, tepung terigu, tepung maizena, air, tepung panir.',
            karakteristik: 'Fisik (Organoleptik): Warna kuning keemasan, tekstur lembut/juicy di dalam dan renyah di luar, rasa gurih, aroma khas daging ayam matang. Bebas benda asing & mikroba patogen.',
            pengemasan: 'Wadah makanan (ompreng/lunch box) berbahan stainless steel food grade dengan penutup rapat.',
            prosesPengolahan: 'Potong ayam fillet 50g/bagian -> Marinasi 10 menit (garam, lada, kaldu) -> Celup adonan basah (terigu, maizena, bumbu, air) -> Baluri tepung panir rata -> Goreng deep frying api sedang 6-8 menit hingga kuning keemasan (suhu >100°C) -> Tiriskan.',
            umurSimpan: 'Batas konsumsi maksimal 4 jam setelah lauk dikemas pada suhu ruang.',
            kondisiPenyimpanan: 'Disimpan sementara dalam wadah tertutup rapat suhu ruang bersih dan harus segera didistribusikan/dikonsumsi.',
            distribusi: 'Menggunakan kendaraan tertutup (mobil box) langsung diantar ke sekolah penerima manfaat Program Makan Bergizi Gratis (MBG).',
            penjualan: 'Tidak diperjualbelikan (Program Sosial BGN).',
            targetKonsumen: 'Penerima manfaat anak sekolah PAUD, TK, SD, SMP, SMA.',
            caraPenggunaan: 'Makanan langsung siap dikonsumsi setelah tutup ompreng dibuka. Konsumsi maksimal 4 jam setelah pengemasan.'
        },
        flowSteps: JSON.parse(JSON.stringify(HACCP_FLOW_TEMPLATES.lauk_hewani)),
        flowVerified: {
            verified: true,
            verifierName: 'Ahli Gizi & Kepala Produksi SPPG',
            verifiedDate: '2026-12-01',
            notes: 'Diagram alir telah diverifikasi langsung di dapur produksi SPPG sesuai urutan penerimaan hingga distribusi ompreng.'
        },
        hazards: [
            {
                id: 'hz_1',
                stepOrMaterial: 'Penerimaan: Daging Ayam Fillet',
                category: 'Fisik',
                hazard: 'Tulang, bulu ayam, sisa darah',
                cause: 'Proses pemotongan di RPH kurang menerapkan higiene sanitasi & sortir.',
                prob: 'R',
                sev: 'R',
                q1: 'Y', q2: 'N', q3: 'N', q4: '-',
                control: 'Pemeriksaan spesifikasi penerimaan bahan dari supplier bersertifikat NKV/Halal & sortir visual.'
            },
            {
                id: 'hz_2',
                stepOrMaterial: 'Penerimaan: Daging Ayam Fillet',
                category: 'Biologi',
                hazard: 'Salmonella sp., Campylobacter sp., E. coli',
                cause: 'Kontaminasi silang saat penyembelihan/transportasi rantai dingin terputus.',
                prob: 'T',
                sev: 'S',
                q1: 'Y', q2: 'N', q3: 'Y', q4: 'Y',
                control: 'Cek suhu datang (<= 4°C atau beku <= -12°C), CoA/NKV supplier, dilanjutkan tahap pemasakan suhu tinggi.'
            },
            {
                id: 'hz_3',
                stepOrMaterial: 'Penerimaan: Tepung Terigu, Maizena & Panir',
                category: 'Biologi',
                hazard: 'Kapang / Aflatoksin & kutu tepung',
                cause: 'Kemasan terbuka/rusak, gudang penyimpanan lembab, kadaluarsa.',
                prob: 'R',
                sev: 'R',
                q1: 'Y', q2: 'N', q3: 'N', q4: '-',
                control: 'Cek keutuhan kemasan & tanggal expired saat datang, simpan di gudang kering palet terangkat.'
            },
            {
                id: 'hz_4',
                stepOrMaterial: 'Proses Thawing Daging Ayam',
                category: 'Biologi',
                hazard: 'Pertumbuhan E. coli, Salmonella sp., Clostridium perfringens',
                cause: 'Pencairan terlalu lama di suhu ruang zona bahaya (5°C–60°C) atau air tergenang kotor.',
                prob: 'T',
                sev: 'T',
                q1: 'Y', q2: 'Y', q3: '-', q4: '-',
                control: 'Thawing wajib di dalam chiller (0–5°C) atau direndam tertutup dengan air bersih mengalir.'
            },
            {
                id: 'hz_5',
                stepOrMaterial: 'Proses Pencampuran Bahan / Marinasi',
                category: 'Biologi',
                hazard: 'E. coli, Salmonella sp., Staphylococcus aureus, rambut/debu',
                cause: 'Kebersihan alat/meja persiapan kurang baik & penjamah tidak memakai APD lengkap.',
                prob: 'S',
                sev: 'T',
                q1: 'Y', q2: 'Y', q3: '-', q4: '-',
                control: 'Sanitasi alat sebelum digunakan dan kewajiban APD lengkap (celemek, sarung tangan, haircap, masker).'
            },
            {
                id: 'hz_6',
                stepOrMaterial: 'Proses Penggorengan (Pemasakan)',
                category: 'Biologi',
                hazard: 'Patogen bertahan hidup (Salmonella sp., Campylobacter)',
                cause: 'Suhu penggorengan kurang panas atau waktu goreng terlalu singkat sehingga inti daging belum matang.',
                prob: 'T',
                sev: 'T',
                q1: 'Y', q2: 'Y', q3: '-', q4: '-',
                control: 'Deep frying suhu minyak/masakan > 100°C selama 6–8 menit (total batch 20–30 menit) hingga inti daging matang sempurna (>= 90°C).'
            },
            {
                id: 'hz_7',
                stepOrMaterial: 'Proses Penggorengan (Pemasakan)',
                category: 'Kimia',
                hazard: 'Gosong (akrilamida) & bilangan peroksida tinggi',
                cause: 'Penggunaan minyak goreng berulang kali (> 3x pakai) atau api terlalu besar.',
                prob: 'S',
                sev: 'S',
                q1: 'Y', q2: 'Y', q3: '-', q4: '-',
                control: 'Gunakan minyak goreng baru/terkontrol maksimal 2–3 kali penggorengan dan jaga suhu stabil.'
            },
            {
                id: 'hz_8',
                stepOrMaterial: 'Proses Pemorsian ke Ompreng',
                category: 'Fisik',
                hazard: 'Rambut, kotoran, serpihan benda asing & rekontaminasi E. coli',
                cause: 'Penjamah tidak memakai masker/haircap/sarung tangan, berbicara saat pemorsian, ompreng kurang bersih.',
                prob: 'S',
                sev: 'T',
                q1: 'Y', q2: 'N', q3: 'Y', q4: 'N',
                control: 'Wajib cuci tangan, APD lengkap, ompreng dicuci sanitasi & dikeringkan, tutup rapat setelah suhu aman.'
            },
            {
                id: 'hz_9',
                stepOrMaterial: 'Proses Distribusi ke Sekolah',
                category: 'Biologi',
                hazard: 'Perkembangbiakan bakteri patogen (Salmonella, Bacillus cereus)',
                cause: 'Waktu tunggu/distribusi melebihi 4 jam di suhu ruang atau kendaraan terbuka.',
                prob: 'T',
                sev: 'T',
                q1: 'Y', q2: 'N', q3: 'Y', q4: 'N',
                control: 'Pengiriman mobil box tertutup, pencatatan jam selesai masak & jam tiba, konsumsi maks. 4 jam pasca kemas.'
            }
        ],
        ccpPlans: [
            {
                id: 'ccp_1',
                ccpName: 'Proses Thawing',
                hazard: 'E. coli, Salmonella sp., Clostridium perfringens',
                controlMeasure: 'Pemindahan daging dari freezer ke chiller atau perendaman tertutup dengan air bersih mengalir.',
                criticalLimit: 'Suhu ruang thawing chiller <= 5°C (atau air bersih mengalir maks. 2 jam), daging mencair sempurna tanpa bau busuk.',
                monWhat: 'Suhu air/chiller & teknik thawing daging ayam fillet',
                monWhere: 'Ruang persiapan bahan basah / Chiller',
                monWhen: 'Setiap kali melakukan thawing sebelum marinasi',
                monWho: 'Tim Persiapan / Helper Cook',
                monHow: 'Cek termometer chiller & amati kondisi fisik/waktu pencairan daging',
                correctiveAction: 'Perbaiki teknik/suhu thawing; bila daging terlanjur berada di suhu > 15°C lebih dari 2 jam atau berbau, pisahkan dan tolak (reject).',
                verification: 'Pengecekan log thawing harian oleh Kepala Produksi & Ahli Gizi.',
                validation: 'Kalibrasi termometer & uji swab mikrobiologi berkala.',
                records: 'Form Pemantauan Thawing Bahan Baku'
            },
            {
                id: 'ccp_2',
                ccpName: 'Proses Penggorengan (Pemasakan)',
                hazard: 'Patogen bertahan hidup (Salmonella, Campylobacter) & bilangan peroksida minyak',
                controlMeasure: 'Penggorengan metode deep frying suhu terkontrol serta penggantian minyak goreng berkala.',
                criticalLimit: 'Suhu masakan/minyak > 100°C, suhu inti daging matang >= 90°C, waktu 6–8 menit/angkat (20–30 menit/batch), minyak jernih tidak berulang.',
                monWhat: 'Suhu inti daging, kematangan warna kuning keemasan, dan kondisi minyak',
                monWhere: 'Area Produksi / Wajan Deep Frying',
                monWhen: 'Setiap batch penggorengan',
                monWho: 'Tim Pengolahan / Cook',
                monHow: 'Mengukur suhu dengan termometer tusuk makanan terkalibrasi & cek warna minyak',
                correctiveAction: 'Jika suhu inti < 90°C, lanjutkan pemasakan (rework) hingga matang sempurna; jika minyak menghitam/berbusa, ganti minyak baru segera.',
                verification: 'Review Form Masak harian oleh Kepala Divisi Pengolahan & kalibrasi termometer.',
                validation: 'Pengujian mikrobiologi produk matang ke lab eksternal per tahun.',
                records: 'Form Pengawasan Suhu Pemasakan & Penggantian Minyak'
            },
            {
                id: 'ccp_3',
                ccpName: 'Proses Pemorsian & Distribusi Ompreng',
                hazard: 'Rekontaminasi E. coli / Salmonella, rambut/kotoran, pertumbuhan bakteri > 4 jam',
                controlMeasure: 'Penerapan higiene sanitasi ompreng, APD lengkap, mobil box tertutup, dan kontrol waktu holding.',
                criticalLimit: '0 cemaran fisik (rambut/kotoran), APD 100% dipakai, ompreng tertutup rapat, waktu dari matang hingga dikonsumsi <= 4 jam.',
                monWhat: 'Kebersihan ompreng, kepatuhan APD, jam selesai masak & jam distribusi',
                monWhere: 'Ruang Pemorsian & Mobil Box Distribusi',
                monWhen: 'Setiap sesi pemorsian dan keberangkatan distribusi',
                monWho: 'Tim Pemorsian (Packing) & Tim Distribusi/Driver',
                monHow: 'Checklist visual APD & ompreng, catat jam matang dan jam serah terima sekolah',
                correctiveAction: 'Ganti ompreng jika tercemar, hentikan penjamah tanpa APD, tarik batch jika waktu tunggu melebihi batas 4 jam.',
                verification: 'Inspeksi harian Quality Control / Ahli Gizi & bukti serah terima sekolah.',
                validation: 'Audit sanitasi dapur & sampel makanan arsip (food bank/bank sampel 2x24 jam di chiller).',
                records: 'Form Checklist Pemorsian, Bank Sampel & Surat Jalan Distribusi'
            }
        ]
    };
}

// --- DEFAULT GLOBAL STORE ---
let haccpStore = {
    sppgProfile: {
        sppgName: 'SPPG Rawa Bunga 1 Jatinegara',
        yayasan: 'Yayasan Karya Rasa Nusantara',
        kabupaten: 'Jakarta Timur, DKI Jakarta',
        alamat: 'Jl. Masjid Jatinegara No. 25, RT.10/RW.7, Rawa Bunga, Jatinegara',
        docCode: 'HACCP-SPPG-RB1/2026',
        team: [
            { role: 'Ketua HACCP', name: '', division: 'Ka SPPG / Koordinator', responsibility: 'Mengkoordinasikan penyusunan, implementasi, dan verifikasi sistem HACCP SPPG.' },
            { role: 'Ahli Gizi (Sekretaris)', name: '', division: 'Ahli Gizi', responsibility: 'Menyusun deskripsi menu, analisis bahaya gizi/mikroba, validasi standar BGN & bank sampel.' },
            { role: 'Produksi', name: '', division: 'Head Chef / Cook', responsibility: 'Mengawasi penerimaan, thawing, suhu pemasakan, dan tindakan koreksi di dapur.' },
            { role: 'Quality Control', name: '', division: 'Leader Packing / QC', responsibility: 'Memantau higiene sanitasi alat, APD penjamah, dan kebersihan ompreng.' },
            { role: 'Logistik', name: '', division: 'Admin Gudang / Gudang', responsibility: 'Mengontrol penerimaan CoA/NKV supplier, FIFO/FEFO, suhu chiller/freezer & gudang kering.' },
            { role: 'Distribusi', name: '', division: 'Distribusi', responsibility: 'Menjamin kebersihan mobil box tertutup dan ketepatan waktu distribusi <= 4 jam.' },
            { role: 'K3 & Sanitasi', name: '', division: 'Kebersihan / Keamanan', responsibility: 'Menjaga sanitasi lingkungan dapur, pengendalian hama, dan kualitas air bersih.' }
        ]
    },
    rawMaterials: JSON.parse(JSON.stringify(HACCP_SEED_RAW_MATERIALS)),
    studies: [haccpCreateDefaultAyamKatsuStudy()],
    monitoringLogs: []
};

const HACCP_DEFAULT_GEMINI_MODEL = 'gemini-3-flash-preview';
const HACCP_FALLBACK_GEMINI_MODELS = [
    'gemini-3-flash-preview',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemma-3-27b-it',
    'gemma-3-12b-it'
];
let haccpDiscoveredModels = [];

function haccpNormalizeModelId(m) {
    const raw = String(m || '').replace(/^models\//, '').trim();
    if (!raw || raw === 'gemini-2.0-flash' || raw === 'gemini-2.0-flash-exp') return 'gemini-3-flash-preview';
    if (raw === 'gemini-2.5-pro' || raw === 'gemini-2.5-pro-preview' || raw === 'gemini-1.5-pro') return 'gemini-3.1-pro-preview';
    return raw;
}

let haccpGeminiConfig = {
    apiKey: '',
    model: HACCP_DEFAULT_GEMINI_MODEL,
    syncCloud: false
};

// --- INITIALIZATION & STORAGE ---
async function haccpInit() {
    if (!haccpInitialized) {
        haccpLoadLocal();
        haccpInitialized = true;
        // Pre-fill Nutritionist name if team Ahli Gizi name is empty
        const giziMember = haccpStore.sppgProfile?.team?.find(t => t.role.includes('Ahli Gizi'));
        if (giziMember && !giziMember.name && typeof currentUser !== 'undefined' && currentUser?.name) {
            giziMember.name = currentUser.name;
        }
        // Render instantly from local, then sync silently from Supabase
        haccpRenderAll();
        await haccpLoadFromCloud();
    } else {
        haccpRenderAll();
    }
}

function haccpLoadLocal() {
    try {
        const raw = localStorage.getItem(HACCP_LOCAL_STORE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.studies) && parsed.studies.length > 0) {
                haccpStore = {
                    sppgProfile: parsed.sppgProfile || haccpStore.sppgProfile,
                    rawMaterials: (parsed.rawMaterials && parsed.rawMaterials.length) ? parsed.rawMaterials : haccpStore.rawMaterials,
                    studies: parsed.studies,
                    monitoringLogs: Array.isArray(parsed.monitoringLogs) ? parsed.monitoringLogs : []
                };
            }
        }
    } catch (e) { console.warn('haccpLoadLocal error:', e); }

    try {
        const gRaw = localStorage.getItem(HACCP_LOCAL_GEMINI_KEY);
        if (gRaw) {
            const gParsed = JSON.parse(gRaw);
            haccpGeminiConfig = { ...haccpGeminiConfig, ...gParsed };
            haccpGeminiConfig.model = haccpNormalizeModelId(haccpGeminiConfig.model);
        }
    } catch (e) {}

    if (!haccpActiveStudyId || !haccpStore.studies.find(s => s.id === haccpActiveStudyId)) {
        haccpActiveStudyId = haccpStore.studies[0]?.id || null;
    }
}

function haccpSaveLocal() {
    try {
        localStorage.setItem(HACCP_LOCAL_STORE_KEY, JSON.stringify(haccpStore));
    } catch (e) { console.warn('haccpSaveLocal quota/error:', e); }
}

async function haccpLoadFromCloud() {
    if (typeof sbClient === 'undefined' || !sbClient) return;
    try {
        const { data, error } = await sbClient
            .from('app_config')
            .select('key, value')
            .in('key', [HACCP_CLOUD_CONFIG_KEY, HACCP_CLOUD_GEMINI_KEY]);

        if (error) throw error;
        let updated = false;
        (data || []).forEach(row => {
            if (row.key === HACCP_CLOUD_CONFIG_KEY && row.value) {
                try {
                    const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
                    if (parsed && Array.isArray(parsed.studies) && parsed.studies.length > 0) {
                        haccpStore = parsed;
                        haccpSaveLocal();
                        updated = true;
                    }
                } catch (e) {}
            }
            if (row.key === HACCP_CLOUD_GEMINI_KEY && row.value) {
                try {
                    const gParsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
                    if (gParsed && gParsed.apiKey && !haccpGeminiConfig.apiKey) {
                        haccpGeminiConfig = { ...haccpGeminiConfig, ...gParsed, syncCloud: true };
                        haccpGeminiConfig.model = haccpNormalizeModelId(haccpGeminiConfig.model);
                        localStorage.setItem(HACCP_LOCAL_GEMINI_KEY, JSON.stringify(haccpGeminiConfig));
                        updated = true;
                    }
                } catch (e) {}
            }
        });
        if (updated) {
            if (!haccpStore.studies.find(s => s.id === haccpActiveStudyId)) {
                haccpActiveStudyId = haccpStore.studies[0]?.id || null;
            }
            haccpSyncIndicators();
            if (haccpInitialized) haccpRenderAll();
            const setTab = document.getElementById('nTab-settings');
            if (setTab && !setTab.classList.contains('hidden')) haccpRenderSettingsTab();
        }
    } catch (e) {
        console.warn('haccpLoadFromCloud warning:', e);
    }
}

async function haccpSaveAllToCloud(showNotify = false) {
    haccpSaveLocal();
    if (typeof sbClient === 'undefined' || !sbClient) {
        if (showNotify && typeof showToast === 'function') showToast('Tersimpan di browser (offline mode).', 'info');
        return;
    }
    try {
        const { error } = await sbClient.from('app_config').upsert([{
            key: HACCP_CLOUD_CONFIG_KEY,
            value: JSON.stringify(haccpStore)
        }], { onConflict: 'key' });
        if (error) throw error;
        if (showNotify && typeof showToast === 'function') {
            showToast('Seluruh dokumen & log HACCP tersimpan ke Supabase!', 'success');
        }
    } catch (e) {
        console.error('haccpSaveAllToCloud error:', e);
        if (showNotify && typeof showToast === 'function') {
            showToast('Gagal simpan ke Supabase: ' + e.message, 'error');
        }
    }
}

function haccpGetActiveStudy() {
    let st = haccpStore.studies.find(s => s.id === haccpActiveStudyId);
    if (!st && haccpStore.studies.length > 0) {
        st = haccpStore.studies[0];
        haccpActiveStudyId = st.id;
    }
    return st;
}

function haccpEscape(str) {
    return String(str === undefined || str === null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function haccpSwitchStudy(studyId) {
    haccpActiveStudyId = studyId;
    haccpRenderAll();
}

function haccpSwitchSection(sectionKey) {
    haccpActiveSection = sectionKey;
    haccpRenderAll();
}

function haccpSyncIndicators() {
    const hasKey = Boolean(haccpGeminiConfig.apiKey);
    const dot = document.getElementById('nSettingsAiDot');
    if (dot) {
        dot.className = hasKey ? 'w-2 h-2 rounded-full bg-emerald-500' : 'w-2 h-2 rounded-full bg-amber-400';
        dot.title = hasKey ? `Gemini AI Aktif (${haccpGeminiConfig.model})` : 'API Key Gemini belum diatur';
    }
    const aiPill = document.getElementById('haccpAiStatusPill');
    if (aiPill) {
        if (hasKey) {
            aiPill.className = 'px-2.5 py-0.5 rounded-full bg-violet-50 text-violet-700 border border-violet-200 text-[10px] font-bold';
            aiPill.innerHTML = `<i class="fas fa-check-circle mr-1 text-emerald-500"></i> Gemini AI Aktif (${haccpEscape(haccpGeminiConfig.model)})`;
        } else {
            aiPill.className = 'px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200/70 text-[10px] font-bold';
            aiPill.innerHTML = `<i class="fas fa-key mr-1"></i> API Key Gemini Belum Diatur`;
        }
    }
    const badge = document.getElementById('nSetGeminiBadge');
    if (badge) {
        if (hasKey) {
            badge.className = 'px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-extrabold';
            badge.innerHTML = `<i class="fas fa-check-circle mr-1"></i> Aktif (${haccpEscape(haccpGeminiConfig.model)})`;
        } else {
            badge.className = 'px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-bold';
            badge.textContent = 'Belum Diatur';
        }
    }
}

function haccpRenderAll() {
    // 1. Update AI Status indicators
    haccpSyncIndicators();

    // 2. Update Study Selector
    const sel = document.getElementById('haccpStudySelector');
    if (sel) {
        sel.innerHTML = haccpStore.studies.map(s =>
            `<option value="${haccpEscape(s.id)}" ${s.id === haccpActiveStudyId ? 'selected' : ''}>${haccpEscape(s.menuName)} (${s.ccpPlans?.length || 0} CCP)</option>`
        ).join('');
    }

    // 3. Highlight active sub-nav pill
    document.querySelectorAll('#haccpSubNav .h-subnav-btn').forEach(btn => {
        if (btn.getAttribute('data-hsec') === haccpActiveSection) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    // 4. Render workspace content
    const container = document.getElementById('haccpWorkspaceContainer');
    if (!container) return;

    const study = haccpGetActiveStudy();
    if (!study) {
        container.innerHTML = `<div class="bg-white rounded-2xl border border-slate-100 p-8 text-center text-slate-500 text-xs">Belum ada dokumen menu HACCP. Klik <strong>Dokumen Baru</strong> atau <strong>Tarik dari Meal Planner</strong>.</div>`;
        return;
    }

    if (haccpActiveSection === 'team') container.innerHTML = haccpRenderTeamSection(study);
    else if (haccpActiveSection === 'products') container.innerHTML = haccpRenderProductsSection(study);
    else if (haccpActiveSection === 'flow') container.innerHTML = haccpRenderFlowSection(study);
    else if (haccpActiveSection === 'hazard') container.innerHTML = haccpRenderHazardSection(study);
    else if (haccpActiveSection === 'ccp_tree') container.innerHTML = haccpRenderDecisionTreeSection(study);
    else if (haccpActiveSection === 'ccp_plan') container.innerHTML = haccpRenderCcpPlanSection(study);
    else if (haccpActiveSection === 'monitoring') container.innerHTML = haccpRenderMonitoringSection(study);
}

// Helper: Contextual AI Explain Button
function haccpAiBtn(topicKey, contextId, label = 'Jelaskan AI') {
    return `<button type="button" onclick="haccpExplainItem('${haccpEscape(topicKey)}', '${haccpEscape(contextId)}')" class="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200/70 text-[10px] font-bold transition active:scale-95 shrink-0" title="Minta penjelasan ahli Gemini AI tentang item ini">
        <i class="fas fa-sparkles text-[9px]"></i> ${label}
    </button>`;
}

// ============================================================================
// SECTION 1: IDENTITAS SPPG & STRUKTUR TIM HACCP (STEP 1)
// ============================================================================
function haccpRenderTeamSection(study) {
    const p = haccpStore.sppgProfile;
    const empOptions = (typeof employees !== 'undefined' && Array.isArray(employees))
        ? employees.map(e => `<option value="${haccpEscape(e.name)}">${haccpEscape(e.name)} (${haccpEscape(e.division)})</option>`).join('')
        : '';

    const teamRows = (p.team || []).map((m, idx) => `
        <tr class="hover:bg-slate-50/70 transition">
            <td class="p-3 font-extrabold text-slate-700">${haccpEscape(m.role)}</td>
            <td class="p-3">
                <input type="text" value="${haccpEscape(m.name)}" list="haccpEmpList" onchange="haccpUpdateTeam(${idx}, 'name', this.value)" class="input-field !py-1.5 text-xs font-semibold" placeholder="Pilih / ketik nama petugas...">
            </td>
            <td class="p-3">
                <input type="text" value="${haccpEscape(m.division)}" onchange="haccpUpdateTeam(${idx}, 'division', this.value)" class="input-field !py-1.5 text-xs" placeholder="Divisi / Jabatan">
            </td>
            <td class="p-3">
                <input type="text" value="${haccpEscape(m.responsibility)}" onchange="haccpUpdateTeam(${idx}, 'responsibility', this.value)" class="input-field !py-1.5 text-xs">
            </td>
            <td class="p-3 text-center">
                ${haccpAiBtn('team_role', String(idx), 'Tugas AI')}
            </td>
        </tr>
    `).join('');

    return `
        <datalist id="haccpEmpList">${empOptions}</datalist>
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-2 border-b border-slate-100 pb-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-building text-emerald-500"></i> Identitas SPPG & Informasi Dokumen Menu
                    </h4>
                    <p class="text-[11px] text-slate-400">Sesuai Halaman Judul Laporan HACCP BGN / SPPG.</p>
                </div>
                ${haccpAiBtn('section_intro', 'team', 'Panduan Langkah 1')}
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Nama SPPG</label>
                    <input type="text" value="${haccpEscape(p.sppgName)}" onchange="haccpUpdateProfile('sppgName', this.value)" class="input-field font-bold">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Yayasan Penyelenggara</label>
                    <input type="text" value="${haccpEscape(p.yayasan)}" onchange="haccpUpdateProfile('yayasan', this.value)" class="input-field font-semibold">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Kabupaten / Kota</label>
                    <input type="text" value="${haccpEscape(p.kabupaten)}" onchange="haccpUpdateProfile('kabupaten', this.value)" class="input-field">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Kode Dokumen HACCP</label>
                    <input type="text" value="${haccpEscape(p.docCode)}" onchange="haccpUpdateProfile('docCode', this.value)" class="input-field font-mono">
                </div>
                <div class="space-y-1 md:col-span-2">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Alamat Lengkap SPPG</label>
                    <input type="text" value="${haccpEscape(p.alamat)}" onchange="haccpUpdateProfile('alamat', this.value)" class="input-field">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Nama Menu Studi Aktif</label>
                    <input type="text" value="${haccpEscape(study.menuName)}" onchange="haccpUpdateStudyMeta('menuName', this.value)" class="input-field font-bold text-emerald-700">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Porsi Produksi Harian</label>
                    <input type="number" min="1" value="${parseInt(study.portions) || 250}" onchange="haccpUpdateStudyMeta('portions', this.value)" class="input-field font-bold">
                </div>
            </div>
        </div>

        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-2">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-users-cog text-teal-600"></i> Struktur Tim HACCP (Langkah 1 Codex / BGN)
                    </h4>
                    <p class="text-[11px] text-slate-400">Ketua HACCP, Produksi, Quality, Ahli Gizi, Logistik, Distribusi, dan K3 terhubung dengan daftar karyawan SPPG.</p>
                </div>
                <button onclick="haccpAddTeamMember()" class="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-xs font-bold border border-emerald-200 transition">
                    <i class="fas fa-plus mr-1"></i> Tambah Anggota
                </button>
            </div>
            <div class="overflow-x-auto border border-slate-100 rounded-xl">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-50 text-[10px] font-extrabold text-slate-500 uppercase border-b border-slate-100">
                        <tr>
                            <th class="p-3 w-44">Peran Tim HACCP</th>
                            <th class="p-3 w-52">Nama Petugas (Relawan/Staf)</th>
                            <th class="p-3 w-44">Divisi</th>
                            <th class="p-3">Tanggung Jawab & Wewenang</th>
                            <th class="p-3 w-28 text-center">Bantuan AI</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">${teamRows}</tbody>
                </table>
            </div>
        </div>
    `;
}

function haccpUpdateProfile(field, value) {
    haccpStore.sppgProfile[field] = value;
    haccpSaveLocal();
}

function haccpUpdateStudyMeta(field, value) {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study[field] = field === 'portions' ? (parseInt(value) || 1) : value;
    study.updatedAt = new Date().toISOString();
    haccpSaveLocal();
    if (field === 'menuName') haccpRenderAll();
}

function haccpUpdateTeam(idx, field, value) {
    if (!haccpStore.sppgProfile.team[idx]) return;
    haccpStore.sppgProfile.team[idx][field] = value;
    haccpSaveLocal();
}

function haccpAddTeamMember() {
    haccpStore.sppgProfile.team.push({
        role: 'Anggota HACCP',
        name: '',
        division: '',
        responsibility: 'Mendukung penerapan SOP keamanan pangan & sanitasi harian.'
    });
    haccpSaveLocal();
    haccpRenderAll();
}

// ============================================================================
// SECTION 2: DESKRIPSI PRODUK 13 PARAMETER (BAHAN BAKU & MAKANAN MATANG)
// ============================================================================
function haccpRenderProductsSection(study) {
    const cd = study.cookedDesc || {};
    const cookedParams = [
        ['1. Nama Produk', 'namaProduk', 'text'],
        ['2. Brand / Label', 'brand', 'text'],
        ['3. Deskripsi Umum', 'deskripsiUmum', 'textarea'],
        ['4. Komposisi Bahan Baku & Tambahan', 'komposisi', 'textarea'],
        ['5. Karakteristik Produk (Fisik/Organoleptik)', 'karakteristik', 'textarea'],
        ['6. Metode Pengemasan (Ompreng Stainless)', 'pengemasan', 'textarea'],
        ['7. Proses Pengolahan Lengkap', 'prosesPengolahan', 'textarea'],
        ['8. Umur Simpan (Batas Konsumsi BGN 4 Jam)', 'umurSimpan', 'text'],
        ['9. Kondisi Penyimpanan', 'kondisiPenyimpanan', 'text'],
        ['10. Metode Distribusi (Mobil Box Tertutup)', 'distribusi', 'textarea'],
        ['11. Penjualan / Sifat Layanan MBG', 'penjualan', 'text'],
        ['12. Target Konsumen Sasaran', 'targetKonsumen', 'text'],
        ['13. Cara Penggunaan / Konsumsi', 'caraPenggunaan', 'textarea']
    ];

    const cookedRows = cookedParams.map(([label, key, type]) => `
        <tr class="hover:bg-slate-50/60">
            <td class="p-3 font-bold text-slate-700 align-top w-64">
                <div>${label}</div>
                <div class="mt-1.5">${haccpAiBtn('cooked_param', key, 'Jelaskan AI')}</div>
            </td>
            <td class="p-3">
                ${type === 'textarea'
                    ? `<textarea rows="2" onchange="haccpUpdateCookedDesc('${key}', this.value)" class="input-field text-xs leading-relaxed">${haccpEscape(cd[key] || '')}</textarea>`
                    : `<input type="text" value="${haccpEscape(cd[key] || '')}" onchange="haccpUpdateCookedDesc('${key}', this.value)" class="input-field text-xs">`
                }
            </td>
        </tr>
    `).join('');

    const cats = ['ALL', 'Bahan Pokok', 'Bumbu Kemasan', 'Minuman Kemasan', 'Lauk Hewani', 'Lauk Nabati', 'Sayur', 'Buah'];
    const filteredRaw = haccpStore.rawMaterials.filter(r => haccpSelectedRawCategory === 'ALL' || r.category === haccpSelectedRawCategory);

    const rawCards = filteredRaw.map(r => `
        <div class="border border-slate-200/80 rounded-xl p-4 bg-slate-50/40 space-y-2.5 hover:border-emerald-300 transition">
            <div class="flex items-start justify-between gap-2">
                <div>
                    <span class="px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[10px] font-black uppercase">${haccpEscape(r.category)}</span>
                    <h5 class="font-extrabold text-sm text-slate-800 mt-1">${haccpEscape(r.name)}</h5>
                    <p class="text-[11px] text-slate-500">Satuan: ${haccpEscape(r.unit)} · Brand: ${haccpEscape(r.brand)}</p>
                </div>
                <div class="flex items-center gap-1.5">
                    ${haccpAiBtn('raw_material', r.id, 'AI Detail')}
                    <button onclick="haccpDeleteRawMaterial('${haccpEscape(r.id)}')" class="w-7 h-7 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center text-xs" title="Hapus Bahan"><i class="fas fa-trash"></i></button>
                </div>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] text-slate-600 bg-white p-3 rounded-lg border border-slate-100">
                <div><strong class="text-slate-700">Komposisi:</strong> ${haccpEscape(r.composition)}</div>
                <div><strong class="text-slate-700">Kemasan & Label:</strong> ${haccpEscape(r.packaging)} (${haccpEscape(r.labeling)})</div>
                <div class="md:col-span-2"><strong class="text-slate-700">Karakteristik Fisik/Kimia/Biologi:</strong> ${haccpEscape(r.characteristics)}</div>
                <div><strong class="text-slate-700">Umur Simpan & Penyimpanan:</strong> ${haccpEscape(r.shelfLife)} — ${haccpEscape(r.storage)}</div>
                <div><strong class="text-slate-700">Cara Penggunaan:</strong> ${haccpEscape(r.usage)}</div>
            </div>
        </div>
    `).join('');

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-2 border-b border-slate-100 pb-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-utensils text-emerald-600"></i> Deskripsi Produk Makanan Matang — ${haccpEscape(study.menuName)} (13 Parameter BGN)
                    </h4>
                    <p class="text-[11px] text-slate-400">Standar BGN mencantumkan detail ompreng stainless steel food grade, batas konsumsi 4 jam, & mobil box tertutup.</p>
                </div>
                ${haccpAiBtn('cooked_all', study.id, 'Review AI Menu Ini')}
            </div>
            <div class="overflow-x-auto border border-slate-100 rounded-xl">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-50 text-[10px] font-extrabold text-slate-500 uppercase border-b border-slate-100">
                        <tr>
                            <th class="p-3">Parameter Deskripsi (BGN)</th>
                            <th class="p-3">Isi Deskripsi Produk</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">${cookedRows}</tbody>
                </table>
            </div>
        </div>

        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-2">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-boxes text-teal-600"></i> Pustaka Deskripsi Bahan Baku & Kemasan (Template BGN)
                    </h4>
                    <p class="text-[11px] text-slate-400">Referensi karakteristik fisik, kimia, & biologi SNI/BPOM untuk bahan pokok, bumbu, lauk, sayur, buah, dan susu.</p>
                </div>
                <button onclick="haccpAddRawMaterialPrompt()" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition">
                    <i class="fas fa-plus mr-1"></i> Tambah Bahan Baku HACCP
                </button>
            </div>
            <div class="flex gap-1.5 flex-wrap">
                ${cats.map(c => `<button onclick="haccpSelectedRawCategory='${c}'; haccpRenderAll();" class="px-3 py-1 rounded-full text-[11px] font-bold border transition ${haccpSelectedRawCategory === c ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}">${c === 'ALL' ? 'Semua Kategori' : c}</button>`).join('')}
            </div>
            <div class="grid grid-cols-1 gap-3">${rawCards || '<p class="text-xs text-slate-400 text-center py-6">Tidak ada bahan pada kategori ini.</p>'}</div>
        </div>
    `;
}

function haccpUpdateCookedDesc(key, val) {
    const study = haccpGetActiveStudy();
    if (!study) return;
    if (!study.cookedDesc) study.cookedDesc = {};
    study.cookedDesc[key] = val;
    if (key === 'namaProduk' && val.trim()) study.menuName = val.trim();
    study.updatedAt = new Date().toISOString();
    haccpSaveLocal();
}

async function haccpAddRawMaterialPrompt() {
    const name = prompt('Nama Bahan Baku (contoh: Ikan Dori Fillet / Bawang Merah / Tempe):');
    if (!name || !name.trim()) return;
    const category = prompt('Kategori (Bahan Pokok / Bumbu Kemasan / Minuman Kemasan / Lauk Hewani / Lauk Nabati / Sayur / Buah):', 'Lauk Hewani') || 'Bahan Pokok';
    const newItem = {
        id: 'raw_' + Date.now(),
        category: category.trim(),
        name: name.trim(),
        unit: 'Kg',
        brand: 'Supplier Terverifikasi',
        generalDesc: `Bahan baku ${name.trim()} untuk produksi menu SPPG.`,
        composition: `${name.trim()} 100%`,
        characteristics: 'Fisik: Segar, bersih, tidak berbau busuk. Kimia: Bebas residu berbahaya/formalin. Biologi: Bebas patogen & kapang.',
        packaging: 'Kemasan plastik food grade tertutup rapat.',
        labeling: 'Nama bahan, tanggal terima / expired.',
        shelfLife: 'Sesuai jenis bahan (FIFO/FEFO).',
        storage: 'Chiller/Freezer atau Gudang Kering sesuai spesifikasi bahan.',
        targetConsumer: 'Penerima manfaat MBG setelah pengolahan.',
        usage: 'Dicuci bersih / disiapkan dan dimasak sesuai SOP dapur.'
    };
    haccpStore.rawMaterials.unshift(newItem);
    haccpSaveLocal();
    haccpRenderAll();
    if (haccpGeminiConfig.apiKey && confirm('API Key Gemini aktif! Ingin AI melengkapi 13 parameter karakteristik & batas SNI/BPOM bahan ini otomatis?')) {
        await haccpAutoFillRawMaterialWithAi(newItem.id);
    }
}

function haccpDeleteRawMaterial(id) {
    if (!confirm('Hapus deskripsi bahan baku ini?')) return;
    haccpStore.rawMaterials = haccpStore.rawMaterials.filter(r => r.id !== id);
    haccpSaveLocal();
    haccpRenderAll();
}

// ============================================================================
// SECTION 3: DIAGRAM ALIR PROSES & VERIFIKASI LAPANGAN (STEPS 4–5)
// ============================================================================
function haccpRenderFlowSection(study) {
    const steps = study.flowSteps || [];
    const fv = study.flowVerified || {};

    const stepCards = steps.map((st, idx) => `
        <div class="relative flex items-start gap-3">
            <div class="flex flex-col items-center">
                <div class="w-8 h-8 rounded-full flex items-center justify-center text-xs font-black shrink-0 ${st.isCcp ? 'bg-rose-600 text-white shadow-md shadow-rose-500/20' : 'bg-emerald-100 text-emerald-800'}">
                    ${idx + 1}
                </div>
                ${idx < steps.length - 1 ? '<div class="w-0.5 h-8 bg-slate-200 my-1"></div>' : ''}
            </div>
            <div class="flex-1 bg-slate-50/70 border ${st.isCcp ? 'border-rose-200 bg-rose-50/30' : 'border-slate-200/70'} rounded-xl p-3.5 space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2 flex-1 min-w-[200px]">
                        <input type="text" value="${haccpEscape(st.step)}" onchange="haccpUpdateFlowStep(${idx}, 'step', this.value)" class="input-field !py-1 text-xs font-extrabold text-slate-800">
                    </div>
                    <div class="flex items-center gap-2">
                        <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-black cursor-pointer border ${st.isCcp ? 'bg-rose-600 text-white border-rose-600' : 'bg-white text-slate-500 border-slate-200'}">
                            <input type="checkbox" ${st.isCcp ? 'checked' : ''} onchange="haccpUpdateFlowStep(${idx}, 'isCcp', this.checked)" class="hidden">
                            <i class="fas fa-exclamation-triangle"></i> ${st.isCcp ? 'Tandai CCP' : 'Non-CCP'}
                        </label>
                        ${haccpAiBtn('flow_step', String(idx), 'Cek AI')}
                        <button onclick="haccpDeleteFlowStep(${idx})" class="w-7 h-7 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center text-xs"><i class="fas fa-trash"></i></button>
                    </div>
                </div>
                <textarea rows="2" onchange="haccpUpdateFlowStep(${idx}, 'desc', this.value)" class="input-field !py-1.5 text-[11px] text-slate-600">${haccpEscape(st.desc)}</textarea>
            </div>
        </div>
    `).join('');

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-3 border-b border-slate-100 pb-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-project-diagram text-emerald-600"></i> Diagram Alir Proses Produksi (Langkah 4)
                    </h4>
                    <p class="text-[11px] text-slate-400">Pilih template standar BGN atau susun tahapan proses produksi dari penerimaan hingga distribusi.</p>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="text-[10px] font-bold text-slate-400 uppercase mr-1">Template BGN:</span>
                    <button onclick="haccpApplyFlowTemplate('lauk_hewani')" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 text-[11px] font-bold">Lauk/Sayur</button>
                    <button onclick="haccpApplyFlowTemplate('nasi')" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 text-[11px] font-bold">Nasi Steamer</button>
                    <button onclick="haccpApplyFlowTemplate('buah')" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 text-[11px] font-bold">Pencucian Buah</button>
                    <button onclick="haccpApplyFlowTemplate('susu')" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 text-[11px] font-bold">Susu UHT</button>
                    <button onclick="haccpAddFlowStep()" class="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold ml-1"><i class="fas fa-plus mr-1"></i> Tambah Tahap</button>
                </div>
            </div>

            <div class="space-y-1">${stepCards || '<p class="text-xs text-slate-400 text-center py-6">Belum ada tahapan proses.</p>'}</div>
        </div>

        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-3 shadow-2xs">
            <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                <i class="fas fa-check-double text-teal-600"></i> Verifikasi Diagram Alir di Lapangan (Langkah 5)
            </h4>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <label class="flex items-center gap-2.5 p-3 rounded-xl bg-emerald-50/60 border border-emerald-200/70 cursor-pointer font-bold text-emerald-900">
                    <input type="checkbox" ${fv.verified ? 'checked' : ''} onchange="haccpUpdateFlowVerify('verified', this.checked)" class="rounded text-emerald-600">
                    Diagram Alir Sudah Diverifikasi Langsung di Dapur SPPG
                </label>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Diverifikasi Oleh</label>
                    <input type="text" value="${haccpEscape(fv.verifierName || '')}" onchange="haccpUpdateFlowVerify('verifierName', this.value)" class="input-field font-semibold">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Tanggal Verifikasi</label>
                    <input type="date" value="${haccpEscape(fv.verifiedDate || '')}" onchange="haccpUpdateFlowVerify('verifiedDate', this.value)" class="input-field">
                </div>
                <div class="space-y-1 md:col-span-3">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Catatan Hasil Verifikasi Lapangan</label>
                    <input type="text" value="${haccpEscape(fv.notes || '')}" onchange="haccpUpdateFlowVerify('notes', this.value)" class="input-field">
                </div>
            </div>
        </div>
    `;
}

function haccpApplyFlowTemplate(key) {
    const study = haccpGetActiveStudy();
    if (!study || !HACCP_FLOW_TEMPLATES[key]) return;
    if (!confirm('Terapkan template diagram alir ini ke dokumen aktif?')) return;
    study.flowSteps = JSON.parse(JSON.stringify(HACCP_FLOW_TEMPLATES[key]));
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpAddFlowStep() {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study.flowSteps.push({ step: `${study.flowSteps.length + 1}. Tahap Baru`, desc: 'Jelaskan proses yang dilakukan pada tahap ini...', isCcp: false });
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpUpdateFlowStep(idx, field, val) {
    const study = haccpGetActiveStudy();
    if (!study || !study.flowSteps[idx]) return;
    study.flowSteps[idx][field] = val;
    haccpSaveLocal();
    if (field === 'isCcp') haccpRenderAll();
}

function haccpDeleteFlowStep(idx) {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study.flowSteps.splice(idx, 1);
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpUpdateFlowVerify(field, val) {
    const study = haccpGetActiveStudy();
    if (!study) return;
    if (!study.flowVerified) study.flowVerified = {};
    study.flowVerified[field] = val;
    haccpSaveLocal();
}

// ============================================================================
// SECTION 4: ANALISIS BAHAYA, KATEGORI RISIKO & MATRIKS — PRINSIP 1 (STEP 6)
// ============================================================================
function haccpRenderHazardSection(study) {
    const hazards = study.hazards || [];

    const rows = hazards.map((h, idx) => {
        const sig = haccpIsSignificant(h.prob, h.sev);
        const lvl = haccpCalcMatrixLevel(h.prob, h.sev);
        const ccpStatus = sig ? haccpEvaluateDecisionTree(h.q1, h.q2, h.q3, h.q4) : '-';
        return `
        <tr class="hover:bg-slate-50/70 align-top">
            <td class="p-2.5 text-center font-mono text-slate-400 font-bold">${idx + 1}</td>
            <td class="p-2.5 min-w-[160px]">
                <input type="text" value="${haccpEscape(h.stepOrMaterial)}" onchange="haccpUpdateHazard(${idx}, 'stepOrMaterial', this.value)" class="input-field !py-1 text-[11px] font-bold text-slate-800">
            </td>
            <td class="p-2.5 w-28">
                <select onchange="haccpUpdateHazard(${idx}, 'category', this.value)" class="input-field !py-1 text-[11px] font-bold">
                    <option value="Biologi" ${h.category === 'Biologi' ? 'selected' : ''}>Biologi (B)</option>
                    <option value="Kimia" ${h.category === 'Kimia' ? 'selected' : ''}>Kimia (K)</option>
                    <option value="Fisik" ${h.category === 'Fisik' ? 'selected' : ''}>Fisik (F)</option>
                    <option value="Alergen" ${h.category === 'Alergen' ? 'selected' : ''}>Alergen</option>
                </select>
            </td>
            <td class="p-2.5 min-w-[180px]">
                <textarea rows="2" onchange="haccpUpdateHazard(${idx}, 'hazard', this.value)" class="input-field !py-1 text-[11px]">${haccpEscape(h.hazard)}</textarea>
            </td>
            <td class="p-2.5 min-w-[170px]">
                <textarea rows="2" onchange="haccpUpdateHazard(${idx}, 'cause', this.value)" class="input-field !py-1 text-[11px]">${haccpEscape(h.cause)}</textarea>
            </td>
            <td class="p-2.5 text-center">
                <select onchange="haccpUpdateHazard(${idx}, 'prob', this.value)" class="input-field !py-1 !px-1.5 text-[11px] font-bold text-center">
                    <option value="R" ${h.prob === 'R' ? 'selected' : ''}>R (Low)</option>
                    <option value="S" ${h.prob === 'S' ? 'selected' : ''}>S (Med)</option>
                    <option value="T" ${h.prob === 'T' ? 'selected' : ''}>T (High)</option>
                </select>
            </td>
            <td class="p-2.5 text-center">
                <select onchange="haccpUpdateHazard(${idx}, 'sev', this.value)" class="input-field !py-1 !px-1.5 text-[11px] font-bold text-center">
                    <option value="R" ${h.sev === 'R' ? 'selected' : ''}>R (Low)</option>
                    <option value="S" ${h.sev === 'S' ? 'selected' : ''}>S (Med)</option>
                    <option value="T" ${h.sev === 'T' ? 'selected' : ''}>T (High)</option>
                </select>
            </td>
            <td class="p-2.5 text-center">
                <span class="inline-block px-2 py-1 rounded-lg text-[10px] font-black border ${sig ? 'bg-red-50 text-red-700 border-red-200' : 'bg-slate-100 text-slate-600 border-slate-200'}">
                    ${lvl} · ${sig ? 'Signifikan' : 'Tidak'}
                </span>
                ${ccpStatus === 'CCP' ? '<div class="mt-1 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[9px] font-black">CCP</div>' : ''}
            </td>
            <td class="p-2.5 min-w-[190px]">
                <textarea rows="2" onchange="haccpUpdateHazard(${idx}, 'control', this.value)" class="input-field !py-1 text-[11px]">${haccpEscape(h.control)}</textarea>
            </td>
            <td class="p-2.5 text-center space-y-1">
                ${haccpAiBtn('hazard_row', String(idx), 'Jelaskan')}
                <button onclick="haccpDeleteHazard(${idx})" class="block mx-auto text-slate-400 hover:text-red-600 text-xs pt-1" title="Hapus Baris"><i class="fas fa-trash"></i></button>
            </td>
        </tr>`;
    }).join('');

    const refPanel = haccpShowRiskReference ? `
        <div class="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-4">
            <div class="grid grid-cols-1 lg:grid-cols-3 gap-3">
                ${HACCP_RISK_CATEGORIES.map(c => `
                    <div class="bg-white p-3.5 rounded-xl border border-slate-100 space-y-2">
                        <span class="inline-block px-2 py-0.5 rounded-md border text-[10px] font-black ${c.badge}">${c.level}</span>
                        <div class="text-[10px] text-slate-400 font-bold">Peluang: ${c.likelihood}</div>
                        <ul class="text-[11px] text-slate-600 list-disc pl-4 space-y-1">${c.items.map(i => `<li>${i}</li>`).join('')}</ul>
                    </div>
                `).join('')}
            </div>
            <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div class="bg-white p-3.5 rounded-xl border border-slate-100">
                    <h5 class="text-xs font-extrabold text-slate-700 mb-2">Matriks Analisis Bahaya (Peluang × Keparahan)</h5>
                    <table class="w-full text-[11px] text-center border border-slate-200">
                        <thead class="bg-slate-100 font-extrabold">
                            <tr><th class="p-1.5 border">Peluang \\ Keparahan</th><th class="p-1.5 border">Low (R)</th><th class="p-1.5 border">Medium (S)</th><th class="p-1.5 border">High (T)</th></tr>
                        </thead>
                        <tbody>
                            <tr><td class="p-1.5 border font-bold bg-slate-50">High (T)</td><td class="p-1.5 border bg-red-100 text-red-800 font-bold">H (Signifikan)</td><td class="p-1.5 border bg-red-100 text-red-800 font-bold">H (Signifikan)</td><td class="p-1.5 border bg-red-100 text-red-800 font-bold">H (Signifikan)</td></tr>
                            <tr><td class="p-1.5 border font-bold bg-slate-50">Medium (S)</td><td class="p-1.5 border bg-amber-100 text-amber-800 font-bold">M (Signifikan)</td><td class="p-1.5 border bg-amber-100 text-amber-800 font-bold">M (Signifikan)</td><td class="p-1.5 border bg-red-100 text-red-800 font-bold">H (Signifikan)</td></tr>
                            <tr><td class="p-1.5 border font-bold bg-slate-50">Low (R)</td><td class="p-1.5 border bg-emerald-100 text-emerald-800 font-bold">L (Tidak Signifikan)</td><td class="p-1.5 border bg-amber-100 text-amber-800 font-bold">M (Signifikan)</td><td class="p-1.5 border bg-red-100 text-red-800 font-bold">H (Signifikan)</td></tr>
                        </tbody>
                    </table>
                </div>
                <div class="bg-white p-3.5 rounded-xl border border-slate-100 text-[11px] space-y-2">
                    <h5 class="text-xs font-extrabold text-slate-700">Klasifikasi Bakteri Patogen (Keparahan / Severity)</h5>
                    <div><span class="px-1.5 py-0.5 rounded bg-red-100 text-red-800 font-black text-[10px]">HIGH SEVERITY (3):</span> ${HACCP_PATHOGEN_SEVERITY.high.join(', ')}</div>
                    <div><span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-black text-[10px]">MEDIUM SEVERITY (2):</span> ${HACCP_PATHOGEN_SEVERITY.medium.join(', ')}</div>
                    <div><span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-black text-[10px]">LOW SEVERITY (1):</span> ${HACCP_PATHOGEN_SEVERITY.low.join(', ')}</div>
                </div>
            </div>
        </div>
    ` : '';

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-biohazard text-amber-600"></i> Identifikasi & Analisis Bahaya — Prinsip 1 (P1)
                    </h4>
                    <p class="text-[11px] text-slate-400">Penilaian Peluang (R/S/T) dan Keparahan (R/S/T) otomatis menghitung Signifikansi sesuai Matriks Risiko BGN.</p>
                </div>
                <div class="flex items-center gap-2 flex-wrap">
                    <button onclick="haccpShowRiskReference = !haccpShowRiskReference; haccpRenderAll();" class="px-3 py-1.5 rounded-xl text-xs font-bold bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 transition">
                        <i class="fas fa-book-medical mr-1"></i> ${haccpShowRiskReference ? 'Tutup' : 'Lihat'} Matriks & Referensi Patogen
                    </button>
                    <button onclick="haccpAddHazardRow()" class="px-3.5 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm transition">
                        <i class="fas fa-plus mr-1"></i> Tambah Bahaya
                    </button>
                </div>
            </div>

            ${refPanel}

            <div class="overflow-x-auto border border-slate-100 rounded-xl">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-50 text-[10px] font-extrabold text-slate-500 uppercase border-b border-slate-100">
                        <tr>
                            <th class="p-2.5 text-center w-10">No</th>
                            <th class="p-2.5">Tahap Proses / Bahan</th>
                            <th class="p-2.5">Kategori</th>
                            <th class="p-2.5">Identifikasi Bahaya</th>
                            <th class="p-2.5">Penyebab / Sumber</th>
                            <th class="p-2.5 text-center w-24">Peluang</th>
                            <th class="p-2.5 text-center w-24">Keparahan</th>
                            <th class="p-2.5 text-center w-28">Signifikansi</th>
                            <th class="p-2.5">Tindakan Pengendalian</th>
                            <th class="p-2.5 text-center w-24">Aksi / AI</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">${rows || '<tr><td colspan="10" class="p-6 text-center text-slate-400">Belum ada analisis bahaya.</td></tr>'}</tbody>
                </table>
            </div>
        </div>
    `;
}

function haccpUpdateHazard(idx, field, val) {
    const study = haccpGetActiveStudy();
    if (!study || !study.hazards[idx]) return;
    study.hazards[idx][field] = val;
    study.updatedAt = new Date().toISOString();
    haccpSaveLocal();
    if (field === 'prob' || field === 'sev') haccpRenderAll();
}

function haccpAddHazardRow() {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study.hazards.push({
        id: 'hz_' + Date.now(),
        stepOrMaterial: 'Tahap / Bahan Baru',
        category: 'Biologi',
        hazard: '',
        cause: '',
        prob: 'S',
        sev: 'S',
        q1: 'Y', q2: 'N', q3: 'Y', q4: 'Y',
        control: ''
    });
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpDeleteHazard(idx) {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study.hazards.splice(idx, 1);
    haccpSaveLocal();
    haccpRenderAll();
}

// ============================================================================
// SECTION 5: PENETAPAN CCP VIA DECISION TREE Q1–Q4 — PRINSIP 2 (STEP 7)
// ============================================================================
function haccpRenderDecisionTreeSection(study) {
    const hazards = study.hazards || [];
    const sigHazards = hazards.map((h, i) => ({ h, idx: i })).filter(({ h }) => haccpIsSignificant(h.prob, h.sev));

    const selectCell = (idx, qKey, val) => `
        <select onchange="haccpUpdateHazardTree(${idx}, '${qKey}', this.value)" class="input-field !py-1 !px-1.5 text-[11px] font-bold text-center">
            <option value="Y" ${val === 'Y' ? 'selected' : ''}>Ya</option>
            <option value="N" ${val === 'N' ? 'selected' : ''}>Tidak</option>
            <option value="-" ${val === '-' || !val ? 'selected' : ''}>-</option>
        </select>`;

    const rows = sigHazards.map(({ h, idx }) => {
        const res = haccpEvaluateDecisionTree(h.q1, h.q2, h.q3, h.q4);
        const isCcp = res === 'CCP';
        return `
        <tr class="hover:bg-slate-50/70">
            <td class="p-3 font-bold text-slate-800">${haccpEscape(h.stepOrMaterial)}</td>
            <td class="p-3 text-xs">
                <span class="px-1.5 py-0.5 rounded bg-slate-100 font-bold text-[10px]">${haccpEscape(h.category)}</span>
                <div class="mt-1 text-slate-600">${haccpEscape(h.hazard)}</div>
            </td>
            <td class="p-2.5 w-24">${selectCell(idx, 'q1', h.q1)}</td>
            <td class="p-2.5 w-24">${selectCell(idx, 'q2', h.q2)}</td>
            <td class="p-2.5 w-24">${selectCell(idx, 'q3', h.q3)}</td>
            <td class="p-2.5 w-24">${selectCell(idx, 'q4', h.q4)}</td>
            <td class="p-3 text-center">
                <span class="inline-block px-3 py-1 rounded-full text-[11px] font-black ${isCcp ? 'bg-rose-600 text-white shadow-sm' : 'bg-slate-100 text-slate-600'}">
                    ${res}
                </span>
            </td>
            <td class="p-3 text-center">
                ${haccpAiBtn('decision_tree', String(idx), 'Jelaskan Q1-Q4')}
            </td>
        </tr>`;
    }).join('');

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-sitemap text-rose-600"></i> Penetapan CCP dengan Pohon Keputusan Codex (Prinsip 2 / P2)
                    </h4>
                    <p class="text-[11px] text-slate-400">Menampilkan bahaya berstatus <strong>Signifikan (M/H)</strong> untuk evaluasi Q1–Q4. Status CCP dihitung otomatis.</p>
                </div>
                <button onclick="haccpSyncCcpToPlans()" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-sm transition">
                    <i class="fas fa-sync-alt mr-1"></i> Sinkronkan CCP ke Lembar Plan
                </button>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-[11px] bg-slate-50 p-3.5 rounded-xl border border-slate-100">
                <div><strong class="text-emerald-700">Q1 / P1:</strong> Apakah terdapat tindakan pengendalian pencegahan pada tahap ini?</div>
                <div><strong class="text-emerald-700">Q2 / P2:</strong> Apakah tahap ini dirancang khusus menghilangkan/mengurangi bahaya ke tingkat aman? (Ya = CCP)</div>
                <div><strong class="text-emerald-700">Q3 / P3:</strong> Dapatkah kontaminasi terjadi/meningkat melebihi batas yang dapat diterima?</div>
                <div><strong class="text-emerald-700">Q4 / P4:</strong> Apakah tahap selanjutnya dapat menghilangkan/mengurangi bahaya ke tingkat aman? (Tidak = CCP)</div>
            </div>

            <div class="overflow-x-auto border border-slate-100 rounded-xl">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-50 text-[10px] font-extrabold text-slate-500 uppercase border-b border-slate-100">
                        <tr>
                            <th class="p-3">Bahan / Tahap Proses</th>
                            <th class="p-3">Potensi Bahaya Signifikan</th>
                            <th class="p-3 text-center">Q1 (P1)</th>
                            <th class="p-3 text-center">Q2 (P2)</th>
                            <th class="p-3 text-center">Q3 (P3)</th>
                            <th class="p-3 text-center">Q4 (P4)</th>
                            <th class="p-3 text-center">Hasil</th>
                            <th class="p-3 text-center">Bantuan AI</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">${rows || '<tr><td colspan="8" class="p-6 text-center text-slate-400">Tidak ada bahaya signifikan yang perlu dievaluasi.</td></tr>'}</tbody>
                </table>
            </div>
        </div>
    `;
}

function haccpUpdateHazardTree(idx, qKey, val) {
    const study = haccpGetActiveStudy();
    if (!study || !study.hazards[idx]) return;
    study.hazards[idx][qKey] = val;
    study.updatedAt = new Date().toISOString();
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpSyncCcpToPlans() {
    const study = haccpGetActiveStudy();
    if (!study) return;
    const ccpHazards = (study.hazards || []).filter(h =>
        haccpIsSignificant(h.prob, h.sev) && haccpEvaluateDecisionTree(h.q1, h.q2, h.q3, h.q4) === 'CCP'
    );
    let added = 0;
    ccpHazards.forEach(h => {
        const exists = (study.ccpPlans || []).some(p =>
            p.ccpName.toLowerCase().includes(h.stepOrMaterial.toLowerCase()) ||
            h.stepOrMaterial.toLowerCase().includes(p.ccpName.toLowerCase())
        );
        if (!exists) {
            study.ccpPlans.push({
                id: 'ccp_' + Date.now() + '_' + added,
                ccpName: h.stepOrMaterial,
                hazard: `${h.category}: ${h.hazard}`,
                controlMeasure: h.control || 'Lakukan pengendalian sesuai SOP BGN.',
                criticalLimit: 'Tetapkan batas kritis terukur (suhu / waktu / ppm / 0 cemaran).',
                monWhat: 'Parameter batas kritis tahap ini',
                monWhere: 'Area produksi SPPG',
                monWhen: 'Setiap batch produksi',
                monWho: 'Petugas Produksi / QC',
                monHow: 'Pengukuran dengan alat terkalibrasi / observasi visual checklist',
                correctiveAction: 'Isolasi produk, lakukan rework atau tolak bila tidak memenuhi batas kritis.',
                verification: 'Pemeriksaan harian oleh Ahli Gizi / Kepala Produksi.',
                validation: 'Uji lab eksternal / kalibrasi alat berkala.',
                records: 'Form Pemantauan CCP Harian'
            });
            added++;
        }
    });
    haccpSaveLocal();
    if (typeof showToast === 'function') {
        showToast(added > 0 ? `${added} CCP baru disinkronkan ke Lembar CCP Plan!` : 'Semua CCP sudah ada di Lembar CCP Plan.', 'success');
    }
    haccpSwitchSection('ccp_plan');
}

// ============================================================================
// SECTION 6: LEMBAR CCP PLAN & WORKSHEET (PRINSIP 3–7 / STEPS 8–12)
// ============================================================================
function haccpRenderCcpPlanSection(study) {
    const plans = study.ccpPlans || [];
    const cards = plans.map((cp, idx) => `
        <div class="border border-slate-200/80 rounded-2xl overflow-hidden bg-white shadow-2xs">
            <div class="px-5 py-3.5 bg-gradient-to-r from-rose-50 via-amber-50/40 to-white border-b border-slate-100 flex items-center justify-between flex-wrap gap-2">
                <div class="flex items-center gap-2.5 flex-1 min-w-[220px]">
                    <span class="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[10px] font-black uppercase">CCP #${idx + 1}</span>
                    <input type="text" value="${haccpEscape(cp.ccpName)}" onchange="haccpUpdateCcpPlan(${idx}, 'ccpName', this.value)" class="input-field !py-1 text-sm font-extrabold text-slate-800 max-w-md">
                </div>
                <div class="flex items-center gap-2">
                    ${haccpAiBtn('ccp_plan', String(idx), 'Review CCP dengan AI')}
                    <button onclick="haccpDeleteCcpPlan(${idx})" class="w-8 h-8 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center text-xs"><i class="fas fa-trash"></i></button>
                </div>
            </div>
            <div class="p-5 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Bahaya yang Dikendalikan</label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'hazard', this.value)" class="input-field text-[11px]">${haccpEscape(cp.hazard)}</textarea>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Tindakan Pengendalian</label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'controlMeasure', this.value)" class="input-field text-[11px]">${haccpEscape(cp.controlMeasure)}</textarea>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-rose-600 uppercase flex items-center justify-between">
                        <span>Batas Kritis (Critical Limit - P3)</span>
                    </label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'criticalLimit', this.value)" class="input-field text-[11px] font-bold border-rose-200 bg-rose-50/20">${haccpEscape(cp.criticalLimit)}</textarea>
                </div>

                <!-- 4W + 1H Monitoring Block (P4) -->
                <div class="md:col-span-2 lg:col-span-3 bg-sky-50/50 border border-sky-100 rounded-xl p-3.5 space-y-2.5">
                    <div class="text-[10px] font-black text-sky-800 uppercase tracking-wider">Prosedur Pemantauan 4W + 1H (Prinsip 4)</div>
                    <div class="grid grid-cols-1 md:grid-cols-5 gap-2.5">
                        <div><label class="text-[9px] font-bold text-slate-500 uppercase">Apa (What)</label><input type="text" value="${haccpEscape(cp.monWhat)}" onchange="haccpUpdateCcpPlan(${idx}, 'monWhat', this.value)" class="input-field !py-1 text-[11px] bg-white"></div>
                        <div><label class="text-[9px] font-bold text-slate-500 uppercase">Di Mana (Where)</label><input type="text" value="${haccpEscape(cp.monWhere)}" onchange="haccpUpdateCcpPlan(${idx}, 'monWhere', this.value)" class="input-field !py-1 text-[11px] bg-white"></div>
                        <div><label class="text-[9px] font-bold text-slate-500 uppercase">Kapan (When)</label><input type="text" value="${haccpEscape(cp.monWhen)}" onchange="haccpUpdateCcpPlan(${idx}, 'monWhen', this.value)" class="input-field !py-1 text-[11px] bg-white"></div>
                        <div><label class="text-[9px] font-bold text-slate-500 uppercase">Siapa (Who)</label><input type="text" value="${haccpEscape(cp.monWho)}" onchange="haccpUpdateCcpPlan(${idx}, 'monWho', this.value)" class="input-field !py-1 text-[11px] bg-white"></div>
                        <div><label class="text-[9px] font-bold text-slate-500 uppercase">Bagaimana (How)</label><input type="text" value="${haccpEscape(cp.monHow)}" onchange="haccpUpdateCcpPlan(${idx}, 'monHow', this.value)" class="input-field !py-1 text-[11px] bg-white"></div>
                    </div>
                </div>

                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-amber-700 uppercase">Tindakan Koreksi Langsung (P5)</label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'correctiveAction', this.value)" class="input-field text-[11px]">${haccpEscape(cp.correctiveAction)}</textarea>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-emerald-700 uppercase">Verifikasi & Validasi (P6)</label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'verification', this.value)" class="input-field text-[11px]">${haccpEscape(cp.verification)}${cp.validation ? ' | Validasi: ' + haccpEscape(cp.validation) : ''}</textarea>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-500 uppercase">Dokumen & Rekaman (P7)</label>
                    <textarea rows="2" onchange="haccpUpdateCcpPlan(${idx}, 'records', this.value)" class="input-field text-[11px]">${haccpEscape(cp.records)}</textarea>
                </div>
            </div>
        </div>
    `).join('');

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 flex items-center justify-between flex-wrap gap-3 shadow-2xs">
            <div>
                <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                    <i class="fas fa-clipboard-check text-emerald-600"></i> Lembar CCP Plan & HACCP Worksheet (Prinsip 3–7)
                </h4>
                <p class="text-[11px] text-slate-400">Batas Kritis, Pemantauan 4W+1H, Tindakan Koreksi, Verifikasi, Validasi, dan Catatan Rekaman per CCP.</p>
            </div>
            <button onclick="haccpAddCcpPlan()" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-sm transition">
                <i class="fas fa-plus mr-1"></i> Tambah Baris CCP Plan
            </button>
        </div>
        <div class="space-y-4">${cards || '<div class="bg-white rounded-2xl p-8 text-center text-xs text-slate-400">Belum ada CCP Plan. Sinkronkan dari tab Decision Tree atau tambah manual.</div>'}</div>
    `;
}

function haccpUpdateCcpPlan(idx, field, val) {
    const study = haccpGetActiveStudy();
    if (!study || !study.ccpPlans[idx]) return;
    study.ccpPlans[idx][field] = val;
    study.updatedAt = new Date().toISOString();
    haccpSaveLocal();
}

function haccpAddCcpPlan() {
    const study = haccpGetActiveStudy();
    if (!study) return;
    study.ccpPlans.push({
        id: 'ccp_' + Date.now(),
        ccpName: 'Tahap CCP Baru',
        hazard: '',
        controlMeasure: '',
        criticalLimit: '',
        monWhat: '', monWhere: '', monWhen: '', monWho: '', monHow: '',
        correctiveAction: '',
        verification: '',
        validation: '',
        records: 'Form Pemantauan Harian SPPG'
    });
    haccpSaveLocal();
    haccpRenderAll();
}

function haccpDeleteCcpPlan(idx) {
    const study = haccpGetActiveStudy();
    if (!study || !confirm('Hapus CCP Plan ini?')) return;
    study.ccpPlans.splice(idx, 1);
    haccpSaveLocal();
    haccpRenderAll();
}

// ============================================================================
// SECTION 7: PEMANTAUAN HARIAN CCP & LOG KEAMANAN PANGAN OPERASIONAL
// ============================================================================
function haccpRenderMonitoringSection(study) {
    const today = typeof getLocalDateStr === 'function' ? getLocalDateStr(new Date()) : new Date().toISOString().slice(0, 10);
    const logs = (haccpStore.monitoringLogs || []).slice().reverse();

    const logRows = logs.map(l => {
        const isPass = l.status === 'AMAN';
        return `
        <tr class="hover:bg-slate-50/70">
            <td class="p-3 font-mono text-[11px] text-slate-600">${haccpEscape(l.date)}<br><span class="text-slate-400">${haccpEscape(l.time || '-')}</span></td>
            <td class="p-3 font-bold text-slate-800">${haccpEscape(l.menuName)}<div class="text-[10px] text-slate-400 font-normal">${haccpEscape(l.stage)}</div></td>
            <td class="p-3 font-mono font-bold text-slate-700">${haccpEscape(l.measuredValue)}</td>
            <td class="p-3 text-center">
                <span class="px-2 py-0.5 rounded-full text-[10px] font-black ${isPass ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">${haccpEscape(l.status)}</span>
            </td>
            <td class="p-3 text-[11px] text-slate-600">${haccpEscape(l.corrective || '-')}</td>
            <td class="p-3 text-[11px] font-semibold text-slate-700">${haccpEscape(l.inspector || '-')}</td>
            <td class="p-3 text-center">
                <div class="flex items-center justify-center gap-1.5">
                    ${haccpAiBtn('monitoring_log', l.id, 'Evaluasi AI')}
                    <button onclick="haccpDeleteMonitorLog('${haccpEscape(l.id)}')" class="text-slate-400 hover:text-red-600 text-xs p-1"><i class="fas fa-trash"></i></button>
                </div>
            </td>
        </tr>`;
    }).join('');

    return `
        <div class="bg-white rounded-2xl border border-slate-100 p-5 space-y-4 shadow-2xs">
            <div class="flex items-center justify-between flex-wrap gap-2 border-b border-slate-100 pb-3">
                <div>
                    <h4 class="text-sm font-black text-slate-800 flex items-center gap-2">
                        <i class="fas fa-thermometer-half text-emerald-600"></i> Form Pencatatan Pemantauan Harian CCP Dapur SPPG
                    </h4>
                    <p class="text-[11px] text-slate-400">Catat suhu penerimaan, thawing, pencucian buah/sayur, suhu inti pemasakan (>= 90°C), dan waktu distribusi (maks. 4 jam).</p>
                </div>
                ${haccpAiBtn('section_intro', 'monitoring', 'SOP Pemantauan AI')}
            </div>

            <form onsubmit="event.preventDefault(); haccpAddMonitorLog();" class="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-3 text-xs bg-slate-50/70 p-4 rounded-xl border border-slate-100">
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Tanggal</label>
                    <input id="hMonDate" type="date" value="${today}" class="input-field !py-1.5 bg-white">
                </div>
                <div class="space-y-1 lg:col-span-2">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Tahap CCP / Titik Kontrol</label>
                    <select id="hMonStage" class="input-field !py-1.5 bg-white font-bold">
                        <option value="Penerimaan Bahan Baku (Suhu & CoA)">1. Penerimaan Bahan Baku (Suhu <= 4°C / Beku <= -12°C)</option>
                        <option value="Thawing Daging/Ikan (Chiller/Air Mengalir)">2. Thawing Chiller / Air Mengalir (<= 5°C)</option>
                        <option value="Pencucian Buah/Sayur (Food Grade Sanitizer)">3. Pencucian Buah/Sayur (Sanitizer Food Grade)</option>
                        <option value="Pemasakan / Steamer Nasi (Suhu Inti >= 90-100°C)">4. Pemasakan / Steamer (Suhu Inti >= 90°C–100°C)</option>
                        <option value="Pemorsian Ompreng & APD Penjamah">5. Pemorsian Ompreng (APD Lengkap, 0 Cemaran)</option>
                        <option value="Distribusi Mobil Box (Holding <= 4 Jam)">6. Distribusi Mobil Box (Total Waktu <= 4 Jam)</option>
                    </select>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Nilai Terukur (Suhu/Jam/PPM)</label>
                    <input id="hMonValue" type="text" placeholder="cth: 94°C / 20 mnt" required class="input-field !py-1.5 bg-white font-mono font-bold">
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Status Batas Kritis</label>
                    <select id="hMonStatus" class="input-field !py-1.5 bg-white font-bold">
                        <option value="AMAN">AMAN (Sesuai Batas Kritis)</option>
                        <option value="PENYIMPANGAN">PENYIMPANGAN (Butuh Koreksi)</option>
                    </select>
                </div>
                <div class="space-y-1">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Petugas Pemantau</label>
                    <input id="hMonInspector" type="text" value="${haccpEscape((typeof currentUser !== 'undefined' && currentUser?.name) ? currentUser.name : 'Ahli Gizi')}" class="input-field !py-1.5 bg-white">
                </div>
                <div class="space-y-1 md:col-span-2 lg:col-span-4">
                    <label class="text-[10px] font-extrabold text-slate-400 uppercase">Tindakan Koreksi / Catatan Lapangan (Wajib jika ada penyimpangan)</label>
                    <input id="hMonCorrective" type="text" placeholder="Contoh: Rework masak ulang 5 menit hingga suhu inti >= 92°C, ompreng bersih, APD lengkap..." class="input-field !py-1.5 bg-white">
                </div>
                <div class="flex items-end lg:col-span-2">
                    <button type="submit" class="w-full py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs shadow-sm transition active:scale-95">
                        <i class="fas fa-plus-circle mr-1"></i> Catat Log Pemantauan
                    </button>
                </div>
            </form>

            <div class="overflow-x-auto border border-slate-100 rounded-xl">
                <table class="w-full text-xs text-left">
                    <thead class="bg-slate-50 text-[10px] font-extrabold text-slate-500 uppercase border-b border-slate-100">
                        <tr>
                            <th class="p-3">Tanggal & Jam</th>
                            <th class="p-3">Menu & Tahap CCP</th>
                            <th class="p-3">Hasil Ukur</th>
                            <th class="p-3 text-center">Status</th>
                            <th class="p-3">Tindakan Koreksi / Catatan</th>
                            <th class="p-3">Petugas</th>
                            <th class="p-3 text-center">Aksi / AI</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">${logRows || '<tr><td colspan="7" class="p-6 text-center text-slate-400">Belum ada log pemantauan harian dicatat.</td></tr>'}</tbody>
                </table>
            </div>
        </div>
    `;
}

function haccpAddMonitorLog() {
    const study = haccpGetActiveStudy();
    const date = document.getElementById('hMonDate')?.value || new Date().toISOString().slice(0, 10);
    const stage = document.getElementById('hMonStage')?.value || '';
    const measuredValue = (document.getElementById('hMonValue')?.value || '').trim();
    const status = document.getElementById('hMonStatus')?.value || 'AMAN';
    const inspector = (document.getElementById('hMonInspector')?.value || '').trim();
    const corrective = (document.getElementById('hMonCorrective')?.value || '').trim();

    if (!measuredValue) return;
    if (status === 'PENYIMPANGAN' && !corrective) {
        if (typeof showToast === 'function') showToast('Wajib isi tindakan koreksi jika terjadi penyimpangan!', 'error');
        return;
    }

    const nowTime = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    haccpStore.monitoringLogs.push({
        id: 'mon_' + Date.now(),
        studyId: study?.id || '',
        menuName: study?.menuName || 'Menu SPPG',
        date,
        time: nowTime,
        stage,
        measuredValue,
        status,
        inspector,
        corrective
    });
    haccpSaveAllToCloud(false);
    haccpRenderAll();
    if (typeof showToast === 'function') showToast('Log pemantauan CCP berhasil dicatat!', 'success');
}

function haccpDeleteMonitorLog(id) {
    if (!confirm('Hapus log pemantauan ini?')) return;
    haccpStore.monitoringLogs = haccpStore.monitoringLogs.filter(l => l.id !== id);
    haccpSaveLocal();
    haccpRenderAll();
}

// ============================================================================
// INTEGRATION WITH MEAL PLANNER & NEW STUDY CREATION
// ============================================================================
function haccpCreateNewStudyPrompt() {
    const menuName = prompt('Masukkan Nama Menu Makanan Baru (contoh: Dori Saus Asam Manis / Rendang Daging / Capcay):');
    if (!menuName || !menuName.trim()) return;
    const cleanName = menuName.trim();
    const id = 'study_' + Date.now();
    const newStudy = {
        id,
        menuName: cleanName,
        targetGroup: 'Anak Sekolah (PAUD, TK, SD, SMP, SMA)',
        portions: 250,
        revision: 'Rev. 01',
        createdAt: new Date().toISOString().slice(0, 10),
        updatedAt: new Date().toISOString(),
        cookedDesc: {
            namaProduk: cleanName,
            brand: '-',
            deskripsiUmum: `Masakan ${cleanName} yang diproduksi oleh dapur SPPG untuk Program Makan Bergizi Gratis (MBG).`,
            komposisi: 'Sesuai resep standar & daftar bahan baku terverifikasi.',
            karakteristik: 'Fisik/Organoleptik: Matang merata, aroma normal khas masakan segar, bebas benda asing, bebas patogen.',
            pengemasan: 'Wadah ompreng stainless steel food grade tertutup rapat.',
            prosesPengolahan: 'Penerimaan -> Persiapan -> Pencucian/Thawing -> Pemasakan suhu aman -> Pemorsian -> Distribusi.',
            umurSimpan: 'Maksimal 4 jam setelah pengemasan pada suhu ruang.',
            kondisiPenyimpanan: 'Suhu ruang bersih tertutup rapat sebelum distribusi.',
            distribusi: 'Mobil box tertutup menuju sekolah penerima manfaat MBG.',
            penjualan: 'Tidak diperjualbelikan.',
            targetKonsumen: 'PAUD, TK, SD, SMP, SMA.',
            caraPenggunaan: 'Siap santap langsung setelah ompreng dibuka (maks. 4 jam).'
        },
        flowSteps: JSON.parse(JSON.stringify(HACCP_FLOW_TEMPLATES.lauk_hewani)),
        flowVerified: { verified: false, verifierName: '', verifiedDate: '', notes: '' },
        hazards: [],
        ccpPlans: []
    };
    haccpStore.studies.unshift(newStudy);
    haccpActiveStudyId = id;
    haccpSaveLocal();
    if (typeof nSwitchTab === 'function') nSwitchTab('haccp');
    haccpRenderAll();
    if (haccpGeminiConfig.apiKey && confirm(`Dokumen "${cleanName}" berhasil dibuat! Ingin Gemini AI langsung menyusun draf HACCP (Deskripsi 13 Param, Bahaya, Decision Tree & CCP Plan) sekarang?`)) {
        haccpRunAiAutoDraft();
    }
}

function haccpImportFromMealPlanner() {
    const menuName = (document.getElementById('nMenuName')?.value || '').trim() || 'Menu Meal Planner';
    const portions = parseInt(document.getElementById('nPortions')?.value) || 250;
    const sasaranEl = document.getElementById('nTargetGroup');
    const targetText = sasaranEl ? sasaranEl.options[sasaranEl.selectedIndex]?.text : 'PAUD–SMA';
    const ings = (typeof nMenuIngredients !== 'undefined' && Array.isArray(nMenuIngredients)) ? nMenuIngredients : [];
    const ingNames = ings.map(i => `${i.name} (${i.grams}g/porsi)`).join(', ');

    let study = haccpStore.studies.find(s => s.menuName.toLowerCase() === menuName.toLowerCase());
    if (!study) {
        const id = 'study_' + Date.now();
        study = {
            id,
            menuName,
            targetGroup: targetText,
            portions,
            revision: 'Rev. 01',
            createdAt: new Date().toISOString().slice(0, 10),
            updatedAt: new Date().toISOString(),
            cookedDesc: {
                namaProduk: menuName,
                brand: '-',
                deskripsiUmum: `Menu MBG "${menuName}" hasil perencanaan Ahli Gizi SPPG.`,
                komposisi: ingNames || 'Belum ada bahan di Meal Planner',
                karakteristik: 'Organoleptik segar, matang merata, bebas benda asing dan cemaran mikroba.',
                pengemasan: 'Ompreng stainless steel food grade tertutup rapat.',
                prosesPengolahan: 'Persiapan bahan -> Pencucian/Thawing -> Pemasakan suhu inti >= 90°C -> Pemorsian -> Distribusi.',
                umurSimpan: 'Maksimal 4 jam pasca kemas pada suhu ruang.',
                kondisiPenyimpanan: 'Wadah tertutup suhu ruang sebelum pengiriman.',
                distribusi: 'Mobil box tertutup ke sekolah penerima MBG.',
                penjualan: 'Tidak diperjualbelikan.',
                targetKonsumen: targetText,
                caraPenggunaan: 'Langsung dikonsumsi maksimal 4 jam setelah selesai dikemas.'
            },
            flowSteps: JSON.parse(JSON.stringify(HACCP_FLOW_TEMPLATES.lauk_hewani)),
            flowVerified: { verified: false, verifierName: '', verifiedDate: '', notes: '' },
            hazards: [],
            ccpPlans: []
        };
        haccpStore.studies.unshift(study);
    } else {
        study.portions = portions;
        study.targetGroup = targetText;
        if (ingNames) study.cookedDesc.komposisi = ingNames;
        study.updatedAt = new Date().toISOString();
    }

    haccpActiveStudyId = study.id;
    haccpSaveLocal();
    if (typeof nSwitchTab === 'function') nSwitchTab('haccp');
    haccpRenderAll();
    if (typeof showToast === 'function') {
        showToast(`Menu "${menuName}" (${ings.length} bahan) berhasil ditarik ke HACCP!`, 'success');
    }
}

// ============================================================================
// GOOGLE GEMINI AI INTEGRATION (Settings, Contextual Explain, Chat, Auto-Draft)
// ============================================================================
function haccpPopulateModelSelects(selectedModel) {
    const target = haccpNormalizeModelId(selectedModel || haccpGeminiConfig.model || HACCP_DEFAULT_GEMINI_MODEL);
    const baseOpts = [
        { id: 'gemini-3-flash-preview', label: 'gemini-3-flash-preview (Cepat & Terbaru — Disarankan)' },
        { id: 'gemini-3.1-pro-preview', label: 'gemini-3.1-pro-preview (Analisis Mendalam & Detail)' },
        { id: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite (Ringan & Hemat Kuota)' },
        { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Legacy Auto-Route)' }
    ];
    const combined = [];
    const seen = new Set();
    const list = haccpDiscoveredModels.length > 0 ? haccpDiscoveredModels : baseOpts;
    list.forEach(item => {
        if (!seen.has(item.id)) {
            seen.add(item.id);
            combined.push(item);
        }
    });
    if (target && !seen.has(target)) {
        combined.unshift({ id: target, label: target });
    }
    ['haccpGeminiModelSelect', 'nSetGeminiModelSelect'].forEach(selId => {
        const sel = document.getElementById(selId);
        if (!sel) return;
        sel.innerHTML = combined.map(o =>
            `<option value="${haccpEscape(o.id)}" ${o.id === target ? 'selected' : ''}>${haccpEscape(o.label)}</option>`
        ).join('');
        sel.value = target;
    });
}

async function haccpFetchAvailableModels(apiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
        throw new Error(data?.error?.message || `HTTP ${resp.status}`);
    }
    const models = (data.models || [])
        .filter(m =>
            Array.isArray(m.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes('generateContent') &&
            m.name &&
            /(gemini|gemma)/i.test(m.name) &&
            !/(embedding|imagen|veo|tts|audio|robotics|computer-use|aqa)/i.test(m.name)
        )
        .map(m => {
            const id = String(m.name).replace(/^models\//, '');
            const isPro = /pro/i.test(id) && !/flash/i.test(id);
            const tag = isPro ? ' [Perlu Billing jika Free Tier limit: 0]' : ' [Support Free Tier]';
            const disp = (m.displayName ? `${id} — ${m.displayName}` : id) + tag;
            return { id, label: disp, isPro };
        });

    // Prioritize Free-Tier friendly Flash / Flash-Lite models FIRST above Pro models
    models.sort((a, b) => {
        const score = item => {
            const id = item.id;
            if (id === 'gemini-3-flash-preview') return 0;
            if (id === 'gemini-2.5-flash') return 1;
            if (id === 'gemini-2.5-flash-lite') return 2;
            if (id === 'gemini-3.5-flash-lite') return 3;
            if (/flash/i.test(id) && !item.isPro) return 4;
            if (/gemma-3-27b/i.test(id)) return 5;
            if (/gemma/i.test(id)) return 6;
            if (id === 'gemini-3.1-pro-preview') return 8;
            return 9;
        };
        return score(a) - score(b) || a.id.localeCompare(b.id);
    });
    if (models.length > 0) {
        haccpDiscoveredModels = models;
    }
    return models;
}

async function haccpRefreshAvailableModels(keyInputId, selectId, statusId) {
    const key = (document.getElementById(keyInputId)?.value || '').trim() || haccpGeminiConfig.apiKey;
    const statusEl = document.getElementById(statusId);
    if (!key) {
        if (typeof showToast === 'function') showToast('Masukkan API Key Gemini dulu untuk memuat daftar model.', 'error');
        return;
    }
    try {
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-sky-50 text-sky-800 border border-sky-200';
            statusEl.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i> Mengambil daftar model aktif dari Google AI Studio...';
            statusEl.classList.remove('hidden');
        }
        const models = await haccpFetchAvailableModels(key);
        const curVal = document.getElementById(selectId)?.value;
        const bestId = models.some(m => m.id === curVal) ? curVal : (models[0]?.id || HACCP_DEFAULT_GEMINI_MODEL);
        haccpPopulateModelSelects(bestId);
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200';
            statusEl.innerHTML = `<strong><i class="fas fa-check-circle mr-1"></i> Ditemukan ${models.length} model aktif!</strong> Model terpilih: <code>${haccpEscape(bestId)}</code>.`;
        }
    } catch (e) {
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-red-50 text-red-700 border border-red-200';
            statusEl.innerHTML = `<strong><i class="fas fa-exclamation-triangle mr-1"></i> Gagal memuat model:</strong> ${haccpEscape(e.message)}`;
        }
    }
}

function haccpOpenGeminiModal() {
    const modal = document.getElementById('haccpGeminiModal');
    if (!modal) return;
    haccpGeminiConfig.model = haccpNormalizeModelId(haccpGeminiConfig.model);
    document.getElementById('haccpGeminiKeyInput').value = haccpGeminiConfig.apiKey || '';
    haccpPopulateModelSelects(haccpGeminiConfig.model);
    document.getElementById('haccpGeminiSyncCloud').checked = Boolean(haccpGeminiConfig.syncCloud);
    document.getElementById('haccpGeminiTestStatus').classList.add('hidden');
    modal.classList.remove('hidden');
}

function haccpCloseGeminiModal() {
    document.getElementById('haccpGeminiModal')?.classList.add('hidden');
}

function haccpToggleKeyInput(inputId, iconId) {
    const inp = document.getElementById(inputId);
    const icon = document.getElementById(iconId);
    if (!inp) return;
    if (inp.type === 'password') {
        inp.type = 'text';
        if (icon) icon.className = 'fas fa-eye-slash';
    } else {
        inp.type = 'password';
        if (icon) icon.className = 'fas fa-eye';
    }
}

function haccpToggleKeyVisibility() {
    haccpToggleKeyInput('haccpGeminiKeyInput', 'haccpGeminiEyeIcon');
}

function haccpToggleSettingsKeyVisibility() {
    haccpToggleKeyInput('nSetGeminiKeyInput', 'nSetGeminiEyeIcon');
}

async function haccpPasteGeminiKey() {
    try {
        const text = (await navigator.clipboard.readText() || '').trim();
        const inp = document.getElementById('nSetGeminiKeyInput');
        if (inp && text) {
            inp.value = text;
            if (typeof showToast === 'function') showToast('API Key ditempel dari clipboard!', 'info');
        } else if (typeof showToast === 'function') {
            showToast('Clipboard kosong, silakan paste manual (Ctrl+V).', 'info');
        }
    } catch (e) {
        if (typeof showToast === 'function') showToast('Izin clipboard ditolak browser, silakan tekan Ctrl+V di kolom API Key.', 'info');
    }
}

async function haccpPersistGeminiSettings(apiKey, model, syncCloud) {
    haccpGeminiConfig = { apiKey, model, syncCloud };
    localStorage.setItem(HACCP_LOCAL_GEMINI_KEY, JSON.stringify(haccpGeminiConfig));

    if (syncCloud && typeof sbClient !== 'undefined' && sbClient) {
        try {
            await sbClient.from('app_config').upsert([{
                key: HACCP_CLOUD_GEMINI_KEY,
                value: JSON.stringify({ apiKey, model })
            }], { onConflict: 'key' });
        } catch (e) {
            console.warn('Gagal sync Gemini config ke Supabase:', e);
        }
    }

    haccpSyncIndicators();
    if (haccpInitialized) haccpRenderAll();
}

async function haccpSaveGeminiConfig() {
    const apiKey = (document.getElementById('haccpGeminiKeyInput')?.value || '').trim();
    const model = haccpNormalizeModelId(document.getElementById('haccpGeminiModelSelect')?.value || HACCP_DEFAULT_GEMINI_MODEL);
    const syncCloud = Boolean(document.getElementById('haccpGeminiSyncCloud')?.checked);

    await haccpPersistGeminiSettings(apiKey, model, syncCloud);
    haccpCloseGeminiModal();
    haccpRenderSettingsTab();
    if (typeof showToast === 'function') {
        showToast(apiKey ? 'API Key Gemini tersimpan & siap digunakan!' : 'API Key Gemini dikosongkan.', 'success');
    }
}

function haccpRenderSettingsTab() {
    haccpLoadLocal();
    haccpGeminiConfig.model = haccpNormalizeModelId(haccpGeminiConfig.model);
    const keyInp = document.getElementById('nSetGeminiKeyInput');
    const syncChk = document.getElementById('nSetGeminiSyncCloud');
    if (keyInp) keyInp.value = haccpGeminiConfig.apiKey || '';
    haccpPopulateModelSelects(haccpGeminiConfig.model);
    if (syncChk) syncChk.checked = Boolean(haccpGeminiConfig.syncCloud);
    document.getElementById('nSetGeminiTestStatus')?.classList.add('hidden');

    const p = haccpStore.sppgProfile || {};
    const sppgName = document.getElementById('nSetSppgName');
    const yayasan = document.getElementById('nSetYayasan');
    const kab = document.getElementById('nSetKabupaten');
    const docCode = document.getElementById('nSetDocCode');
    const alamat = document.getElementById('nSetAlamat');
    if (sppgName) sppgName.value = p.sppgName || '';
    if (yayasan) yayasan.value = p.yayasan || '';
    if (kab) kab.value = p.kabupaten || '';
    if (docCode) docCode.value = p.docCode || '';
    if (alamat) alamat.value = p.alamat || '';

    haccpSyncIndicators();
}

async function haccpSaveSettingsPageConfig() {
    const apiKey = (document.getElementById('nSetGeminiKeyInput')?.value || '').trim();
    const model = haccpNormalizeModelId(document.getElementById('nSetGeminiModelSelect')?.value || HACCP_DEFAULT_GEMINI_MODEL);
    const syncCloud = Boolean(document.getElementById('nSetGeminiSyncCloud')?.checked);

    await haccpPersistGeminiSettings(apiKey, model, syncCloud);
    if (typeof showToast === 'function') {
        showToast(apiKey ? 'API Key Gemini disimpan! Fitur AI HACCP siap dipakai.' : 'API Key Gemini dikosongkan.', 'success');
    }
}

async function haccpClearGeminiKey() {
    if (!confirm('Hapus API Key Gemini dari perangkat ini' + (haccpGeminiConfig.syncCloud ? ' dan Cloud Supabase?' : '?'))) return;
    await haccpPersistGeminiSettings('', HACCP_DEFAULT_GEMINI_MODEL, false);
    if (typeof sbClient !== 'undefined' && sbClient) {
        try { await sbClient.from('app_config').delete().eq('key', HACCP_CLOUD_GEMINI_KEY); } catch (e) {}
    }
    haccpRenderSettingsTab();
    if (typeof showToast === 'function') showToast('API Key Gemini telah dihapus.', 'info');
}

function haccpIsModelUnavailableError(msg) {
    const m = String(msg || '').toLowerCase();
    return m.includes('no longer available') ||
        m.includes('not found') ||
        m.includes('is not supported') ||
        m.includes('deprecated') ||
        m.includes('limit: 0') ||
        (m.includes('free_tier') && m.includes('quota'));
}

async function haccpCallWithAutoFallback(apiKey, preferredModel, promptText, systemText, jsonMode = false) {
    const startModel = haccpNormalizeModelId(preferredModel || HACCP_DEFAULT_GEMINI_MODEL);
    try {
        const text = await haccpCallGeminiRaw(apiKey, startModel, promptText, systemText, jsonMode);
        return { text, usedModel: startModel };
    } catch (firstErr) {
        if (!haccpIsModelUnavailableError(firstErr.message)) {
            throw firstErr;
        }
        // Discover live models for this key and prioritize Free-Tier Flash/Gemma models first
        let candidates = [...HACCP_FALLBACK_GEMINI_MODELS];
        try {
            const live = await haccpFetchAvailableModels(apiKey);
            if (live.length > 0) {
                const freeFirst = live.filter(m => !m.isPro).map(m => m.id);
                candidates = [...new Set([...HACCP_FALLBACK_GEMINI_MODELS, ...freeFirst])];
            }
        } catch (listErr) {}

        let lastErr = firstErr;
        for (const cand of candidates) {
            if (cand === startModel) continue;
            try {
                const text = await haccpCallGeminiRaw(apiKey, cand, promptText, systemText, jsonMode);
                return { text, usedModel: cand, switchedFrom: startModel };
            } catch (retryErr) {
                lastErr = retryErr;
                if (!haccpIsModelUnavailableError(retryErr.message)) {
                    throw retryErr;
                }
            }
        }
        if (String(lastErr.message || firstErr.message).includes('limit: 0')) {
            throw new Error(`Model (${startModel}) memiliki kuota Free Tier = 0 (khusus akun berbayar/billing), dan model Flash Free Tier di project API Key ini juga belum memiliki kuota aktif. Aktifkan Billing di Google AI Studio atau buat API Key di Project Google AI Studio baru (mode Free Tier Flash). Detail: ${firstErr.message}`);
        }
        throw firstErr;
    }
}

async function haccpRunKeyTest(keyInputId, modelSelectId, statusBoxId, btnId) {
    const key = (document.getElementById(keyInputId)?.value || '').trim();
    const model = haccpNormalizeModelId(document.getElementById(modelSelectId)?.value || HACCP_DEFAULT_GEMINI_MODEL);
    const statusEl = document.getElementById(statusBoxId);
    const btn = document.getElementById(btnId);
    if (!key) {
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-red-50 text-red-700 border border-red-200';
            statusEl.textContent = 'Masukkan API Key Google Gemini terlebih dahulu.';
            statusEl.classList.remove('hidden');
        }
        return;
    }

    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Menguji...'; }
    try {
        try { await haccpFetchAvailableModels(key); } catch (e) {}
        const result = await haccpCallWithAutoFallback(key, model, 'Jawab singkat dalam 1 kalimat Bahasa Indonesia: Halo, saya siap membantu audit HACCP BGN.', 'Kamu adalah asisten keamanan pangan BGN.');
        haccpPopulateModelSelects(result.usedModel);
        if (result.switchedFrom && key === haccpGeminiConfig.apiKey) {
            await haccpPersistGeminiSettings(key, result.usedModel, Boolean(haccpGeminiConfig.syncCloud));
        }
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200';
            const switchNote = result.switchedFrom ? `<div class="text-[11px] text-amber-800 mt-1 bg-amber-50 p-2 rounded-lg border border-amber-200">Info: Model <strong>${haccpEscape(result.switchedFrom)}</strong> berkuota Free Tier = 0 (khusus akun berbayar), sehingga otomatis dialihkan ke <strong>${haccpEscape(result.usedModel)}</strong>. Jangan lupa klik <strong>Simpan Pengaturan AI</strong>!</div>` : '';
            statusEl.innerHTML = `<strong><i class="fas fa-check-circle mr-1"></i> Koneksi Berhasil! (${haccpEscape(result.usedModel)})</strong>${switchNote}<div class="mt-1 font-normal">${haccpEscape(result.text)}</div>`;
            statusEl.classList.remove('hidden');
        }
    } catch (e) {
        if (statusEl) {
            statusEl.className = 'p-3 rounded-xl text-xs font-semibold bg-red-50 text-red-700 border border-red-200';
            statusEl.innerHTML = `<strong><i class="fas fa-exclamation-triangle mr-1"></i> Koneksi Gagal:</strong> ${haccpEscape(e.message)}`;
            statusEl.classList.remove('hidden');
        }
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-plug"></i> Tes Koneksi'; }
    }
}

async function haccpTestGeminiConnection() {
    await haccpRunKeyTest('haccpGeminiKeyInput', 'haccpGeminiModelSelect', 'haccpGeminiTestStatus', 'haccpTestKeyBtn');
}

async function haccpTestSettingsGemini() {
    await haccpRunKeyTest('nSetGeminiKeyInput', 'nSetGeminiModelSelect', 'nSetGeminiTestStatus', 'nSetTestKeyBtn');
}

async function haccpSaveSppgFromSettings() {
    haccpStore.sppgProfile.sppgName = document.getElementById('nSetSppgName')?.value || '';
    haccpStore.sppgProfile.yayasan = document.getElementById('nSetYayasan')?.value || '';
    haccpStore.sppgProfile.kabupaten = document.getElementById('nSetKabupaten')?.value || '';
    haccpStore.sppgProfile.docCode = document.getElementById('nSetDocCode')?.value || '';
    haccpStore.sppgProfile.alamat = document.getElementById('nSetAlamat')?.value || '';
    await haccpSaveAllToCloud(true);
    if (haccpInitialized) haccpRenderAll();
}

async function haccpCallGeminiRaw(apiKey, model, promptText, systemText, jsonMode = false) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const isGemma = /^gemma/i.test(model);
    const finalPrompt = (isGemma && systemText)
        ? `${systemText}\n\n${promptText}${jsonMode ? '\n\nKembalikan HANYA JSON object valid tanpa markdown fence.' : ''}`
        : promptText;

    const body = {
        contents: [{ role: 'user', parts: [{ text: finalPrompt }] }]
    };
    if (systemText && !isGemma) {
        body.systemInstruction = { parts: [{ text: systemText }] };
    }
    if (jsonMode && !isGemma) {
        body.generationConfig = { responseMimeType: 'application/json' };
    }

    const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
        const errMsg = data?.error?.message || `HTTP ${resp.status}`;
        throw new Error(errMsg);
    }

    let text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    if (!text) throw new Error('Gemini tidak mengembalikan respons teks.');
    if (isGemma && jsonMode) {
        const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenceMatch) text = fenceMatch[1].trim();
    }
    return text;
}

async function haccpCallGemini(promptText, systemText = '', jsonMode = false) {
    if (!haccpGeminiConfig.apiKey) {
        haccpOpenGeminiModal();
        throw new Error('Silakan masukkan API Key Google Gemini terlebih dahulu.');
    }
    const result = await haccpCallWithAutoFallback(
        haccpGeminiConfig.apiKey,
        haccpGeminiConfig.model || HACCP_DEFAULT_GEMINI_MODEL,
        promptText,
        systemText,
        jsonMode
    );
    if (result.switchedFrom && result.usedModel !== haccpGeminiConfig.model) {
        await haccpPersistGeminiSettings(haccpGeminiConfig.apiKey, result.usedModel, Boolean(haccpGeminiConfig.syncCloud));
        haccpPopulateModelSelects(result.usedModel);
    }
    return result.text;
}

const HACCP_SYSTEM_PROMPT = `Anda adalah Ahli Keamanan Pangan & Auditor HACCP bersertifikat untuk Satuan Pelayanan Pemenuhan Gizi (SPPG) Program Makan Bergizi Gratis (MBG) Badan Gizi Nasional (BGN) Indonesia.
Standar acuan Anda adalah Pedoman Keamanan Pangan BGN (termasuk ompreng stainless steel food grade, batas konsumsi maks 4 jam suhu ruang, mobil box tertutup, bank sampel, pemasakan suhu inti >= 90-100°C, thawing chiller/air mengalir, pencucian buah dengan sanitizer food-grade), SNI CAC/RCP 1:2011 (12 Langkah & 7 Prinsip HACCP), serta batas cemaran SNI/BPOM.
Jawablah selalu dalam Bahasa Indonesia yang jelas, terstruktur, praktis untuk dapur SPPG, dan akurat secara ilmiah.`;

function haccpFormatMarkdownToHtml(md) {
    const escaped = haccpEscape(md);
    return escaped
        .replace(/^### (.*)$/gm, '<h5 class="font-extrabold text-slate-800 text-sm mt-3 mb-1">$1</h5>')
        .replace(/^## (.*)$/gm, '<h4 class="font-black text-emerald-800 text-sm mt-3 mb-1">$1</h4>')
        .replace(/\*\*(.*?)\*\*/g, '<strong class="text-slate-900">$1</strong>')
        .replace(/^\* (.*)$/gm, '<li class="ml-4 list-disc">$1</li>')
        .replace(/^- (.*)$/gm, '<li class="ml-4 list-disc">$1</li>')
        .replace(/\n\n/g, '</p><p class="mt-2">')
        .replace(/\n/g, '<br>');
}

// --- CONTEXTUAL "JELASKAN AI" PER ITEM ---
async function haccpExplainItem(topicKey, contextId) {
    const study = haccpGetActiveStudy();
    let title = 'Penjelasan Item HACCP';
    let prompt = '';

    if (topicKey === 'team_role') {
        const m = haccpStore.sppgProfile.team[parseInt(contextId)];
        title = `Peran Tim HACCP: ${m?.role || ''}`;
        prompt = `Jelaskan secara rinci tugas, tanggung jawab harian, dan peran audit dari posisi "${m?.role}" (${m?.division}) dalam Tim HACCP SPPG MBG BGN. Berikan contoh dokumen/catatan yang wajib diperiksa oleh posisi ini.`;
    } else if (topicKey === 'section_intro') {
        title = `Panduan Standar BGN: ${contextId.toUpperCase()}`;
        prompt = contextId === 'monitoring'
            ? `Jelaskan SOP lengkap Pemantauan Harian CCP di dapur SPPG BGN (Penerimaan bahan, Thawing, Pencucian sanitizer buah/sayur, Suhu inti masak, Pemorsian ompreng, Distribusi maks 4 jam) beserta tips jika terjadi penyimpangan.`
            : `Jelaskan langkah penyusunan Identitas SPPG & Struktur Tim HACCP sesuai Langkah 1 Codex Alimentarius & standar laporan BGN.`;
    } else if (topicKey === 'cooked_param') {
        const val = study?.cookedDesc?.[contextId] || '(belum diisi)';
        title = `Parameter Deskripsi Produk: ${contextId}`;
        prompt = `Pada menu "${study?.menuName}", jelaskan maksud dan standar pengisian parameter "${contextId}" (nilai saat ini: "${val}") menurut standar laporan HACCP BGN & Codex. Berikan contoh redaksi yang tepat bila masih perlu diperbaiki.`;
    } else if (topicKey === 'cooked_all') {
        title = `Review Deskripsi Produk: ${study?.menuName}`;
        prompt = `Evaluasi deskripsi produk menu "${study?.menuName}" berikut menurut standar HACCP BGN:\n${JSON.stringify(study?.cookedDesc, null, 2)}\nSebutkan apakah ada potensi risiko keamanan pangan yang terlewat (suhu, alergen, umur simpan 4 jam, pengemasan ompreng).`;
    } else if (topicKey === 'raw_material') {
        const rm = haccpStore.rawMaterials.find(r => r.id === contextId);
        title = `Standar Bahan Baku: ${rm?.name || ''}`;
        prompt = `Jelaskan standar penerimaan, karakteristik bahaya Biologi/Kimia/Fisik (beserta angka batas SNI/BPOM bila relevan), serta cara penyimpanan yang benar untuk bahan baku "${rm?.name}" (${rm?.category}) di dapur SPPG MBG:\n${JSON.stringify(rm, null, 2)}`;
    } else if (topicKey === 'flow_step') {
        const st = study?.flowSteps?.[parseInt(contextId)];
        title = `Tahap Proses: ${st?.step || ''}`;
        prompt = `Untuk menu "${study?.menuName}", jelaskan secara praktis tahapan proses "${st?.step}" (${st?.desc}). Mengapa tahap ini berstatus ${st?.isCcp ? 'CCP' : 'Non-CCP'}? Apa hal kritis yang harus dijaga juru masak/petugas?`;
    } else if (topicKey === 'hazard_row') {
        const h = study?.hazards?.[parseInt(contextId)];
        const sig = haccpIsSignificant(h?.prob, h?.sev);
        title = `Analisis Bahaya: ${h?.stepOrMaterial}`;
        prompt = `Jelaskan secara detail bahaya "${h?.hazard}" (Kategori: ${h?.category}) pada "${h?.stepOrMaterial}" untuk menu "${study?.menuName}".
Penyebab: ${h?.cause}. Penilaian saat ini: Peluang=${h?.prob}, Keparahan=${h?.sev} (Signifikansi: ${sig ? 'Signifikan' : 'Tidak Signifikan'}).
Jelaskan bahaya bakteri/kimia/fisiknya bagi anak sekolah, mengapa peluang/keparahannya dinilai demikian, dan apakah tindakan pengendaliannya ("${h?.control}") sudah memenuhi standar BGN.`;
    } else if (topicKey === 'decision_tree') {
        const h = study?.hazards?.[parseInt(contextId)];
        const res = haccpEvaluateDecisionTree(h?.q1, h?.q2, h?.q3, h?.q4);
        title = `Decision Tree Q1–Q4: ${h?.stepOrMaterial}`;
        prompt = `Jelaskan logika Pohon Keputusan Codex (Q1, Q2, Q3, Q4) untuk bahaya "${h?.hazard}" pada tahap "${h?.stepOrMaterial}" (Menu: ${study?.menuName}).
Jawaban saat ini: Q1=${h?.q1}, Q2=${h?.q2}, Q3=${h?.q3}, Q4=${h?.q4} -> Hasil: ${res}.
Jelaskan masing-masing jawaban Q1–Q4 secara sederhana agar mudah dipahami saat audit BGN.`;
    } else if (topicKey === 'ccp_plan') {
        const cp = study?.ccpPlans?.[parseInt(contextId)];
        title = `Bedah CCP Plan: ${cp?.ccpName}`;
        prompt = `Jelaskan dan evaluasi CCP Plan berikut untuk menu "${study?.menuName}":
${JSON.stringify(cp, null, 2)}
Jelaskan alasan ilmiah Batas Kritisnya, cara kerja Pemantauan 4W+1H di dapur SPPG, serta langkah darurat Tindakan Koreksi jika batas kritis terlampaui.`;
    } else if (topicKey === 'monitoring_log') {
        const l = haccpStore.monitoringLogs.find(x => x.id === contextId);
        title = `Evaluasi Log Pemantauan: ${l?.stage}`;
        prompt = `Evaluasi catatan pemantauan dapur berikut:\nTanggal: ${l?.date} ${l?.time}\nMenu: ${l?.menuName}\nTahap: ${l?.stage}\nNilai Terukur: ${l?.measuredValue}\nStatus: ${l?.status}\nTindakan Koreksi: ${l?.corrective}\nBerikan penilaian apakah angka tersebut aman menurut standar BGN/HACCP dan saran tindak lanjut bila perlu.`;
    }

    if (!haccpGeminiConfig.apiKey) {
        haccpOpenGeminiModal();
        return;
    }

    const modal = document.getElementById('haccpExplainModal');
    const titleEl = document.getElementById('haccpExplainTitle');
    const bodyEl = document.getElementById('haccpExplainBody');
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.innerHTML = `<div class="flex items-center gap-3 py-8 justify-center text-violet-600 font-bold"><i class="fas fa-spinner fa-spin text-lg"></i> Gemini AI sedang menganalisis standar BGN & HACCP...</div>`;
    if (modal) modal.classList.remove('hidden');

    haccpLastExplainContext = `${title}\n${prompt}`;

    try {
        const answer = await haccpCallGemini(prompt, HACCP_SYSTEM_PROMPT, false);
        if (bodyEl) bodyEl.innerHTML = `<div class="prose prose-sm max-w-none">${haccpFormatMarkdownToHtml(answer)}</div>`;
        haccpLastExplainContext = `Topik: ${title}\nPenjelasan AI:\n${answer}`;
    } catch (e) {
        if (bodyEl) bodyEl.innerHTML = `<div class="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 font-semibold">Gagal memanggil Gemini AI: ${haccpEscape(e.message)}</div>`;
    }
}

function haccpCloseExplainModal() {
    document.getElementById('haccpExplainModal')?.classList.add('hidden');
}

function haccpContinueInChat() {
    haccpCloseExplainModal();
    haccpToggleAiDrawer(true);
    if (haccpLastExplainContext) {
        haccpChatHistory.push({ role: 'assistant', text: haccpLastExplainContext });
        haccpRenderChatMessages();
    }
}

async function haccpAutoFillRawMaterialWithAi(rawId) {
    const rm = haccpStore.rawMaterials.find(r => r.id === rawId);
    if (!rm) return;
    try {
        if (typeof showToast === 'function') showToast(`Gemini AI sedang melengkapi spesifikasi ${rm.name}...`, 'info');
        const prompt = `Lengkapi data deskripsi bahan baku SPPG BGN untuk "${rm.name}" (Kategori: ${rm.category}) dalam format JSON object murni dengan key persis:
{"unit": "...", "brand": "...", "generalDesc": "...", "composition": "...", "characteristics": "Fisik: ... Kimia: ... Biologi: ...", "packaging": "...", "labeling": "...", "shelfLife": "...", "storage": "...", "targetConsumer": "...", "usage": "..."}`;
        const jsonStr = await haccpCallGemini(prompt, HACCP_SYSTEM_PROMPT, true);
        const parsed = JSON.parse(jsonStr);
        Object.assign(rm, parsed);
        haccpSaveLocal();
        haccpRenderAll();
        if (typeof showToast === 'function') showToast(`Spesifikasi "${rm.name}" dilengkapi oleh Gemini AI!`, 'success');
    } catch (e) {
        if (typeof showToast === 'function') showToast('Gagal auto-fill AI: ' + e.message, 'error');
    }
}

// --- AI ASSISTANT CHAT DRAWER ---
function haccpToggleAiDrawer(open) {
    const drawer = document.getElementById('haccpAiDrawer');
    const backdrop = document.getElementById('haccpAiDrawerBackdrop');
    if (!drawer || !backdrop) return;
    if (open) {
        if (haccpChatHistory.length === 0) {
            const study = haccpGetActiveStudy();
            haccpChatHistory.push({
                role: 'assistant',
                text: `Halo! Saya **Asisten AI HACCP BGN**. Saya sudah membaca dokumen aktif Anda (**${study?.menuName || 'SPPG'}** — ${study?.ccpPlans?.length || 0} CCP).\n\nSilakan tanyakan apa saja mengenai bahaya pangan, batas suhu/waktu 4 jam, Decision Tree Q1–Q4, atau minta saya mengevaluasi draf HACCP Anda.`
            });
        }
        haccpRenderChatMessages();
        backdrop.classList.remove('hidden');
        drawer.classList.remove('translate-x-full');
    } else {
        backdrop.classList.add('hidden');
        drawer.classList.add('translate-x-full');
    }
}

function haccpClearChat() {
    haccpChatHistory = [];
    haccpRenderChatMessages();
}

function haccpRenderChatMessages() {
    const el = document.getElementById('haccpChatMessages');
    if (!el) return;
    el.innerHTML = haccpChatHistory.map(m => {
        if (m.role === 'user') {
            return `<div class="flex justify-end"><div class="max-w-[85%] bg-indigo-600 text-white rounded-2xl rounded-tr-sm px-3.5 py-2.5 shadow-sm leading-relaxed">${haccpEscape(m.text)}</div></div>`;
        }
        return `<div class="flex justify-start"><div class="max-w-[92%] bg-white border border-slate-200/80 text-slate-700 rounded-2xl rounded-tl-sm px-3.5 py-2.5 shadow-2xs leading-relaxed">${haccpFormatMarkdownToHtml(m.text)}</div></div>`;
    }).join('');
    el.scrollTop = el.scrollHeight;
}

function haccpSendQuickQuestion(q) {
    const inp = document.getElementById('haccpChatInput');
    if (inp) inp.value = q;
    haccpSendChatMessage();
}

async function haccpSendChatMessage() {
    const inp = document.getElementById('haccpChatInput');
    const btn = document.getElementById('haccpChatSendBtn');
    const q = (inp?.value || '').trim();
    if (!q) return;

    if (!haccpGeminiConfig.apiKey) {
        haccpOpenGeminiModal();
        return;
    }

    inp.value = '';
    haccpChatHistory.push({ role: 'user', text: q });
    haccpChatHistory.push({ role: 'assistant', text: 'Sedang menganalisis...' });
    haccpRenderChatMessages();
    if (btn) btn.disabled = true;

    try {
        const study = haccpGetActiveStudy();
        const contextSummary = study ? `Konteks Dokumen HACCP Aktif:
Menu: ${study.menuName} (${study.portions} porsi, Sasaran: ${study.targetGroup})
Komposisi: ${study.cookedDesc?.komposisi || '-'}
Tahap Alir: ${(study.flowSteps || []).map(f => f.step + (f.isCcp ? ' [CCP]' : '')).join(' -> ')}
Daftar Bahaya (${study.hazards?.length || 0} item): ${(study.hazards || []).map(h => `${h.stepOrMaterial}: ${h.hazard} (${h.category}, P:${h.prob}/S:${h.sev})`).join('; ')}
Daftar CCP Plan (${study.ccpPlans?.length || 0} item): ${(study.ccpPlans || []).map(c => `${c.ccpName}: Limit=${c.criticalLimit}`).join('; ')}` : '';

        const recentHistory = haccpChatHistory.slice(-6, -1).map(m => `${m.role === 'user' ? 'Ahli Gizi' : 'AI'}: ${m.text}`).join('\n');
        const fullPrompt = `${contextSummary}\n\nRiwayat Percakapan:\n${recentHistory}\n\nPertanyaan Ahli Gizi: ${q}`;

        const reply = await haccpCallGemini(fullPrompt, HACCP_SYSTEM_PROMPT, false);
        haccpChatHistory[haccpChatHistory.length - 1] = { role: 'assistant', text: reply };
    } catch (e) {
        haccpChatHistory[haccpChatHistory.length - 1] = { role: 'assistant', text: `**Error Gemini API:** ${e.message}` };
    } finally {
        if (btn) btn.disabled = false;
        haccpRenderChatMessages();
    }
}

// --- AI AUTO-DRAFT FULL HACCP STUDY ---
async function haccpRunAiAutoDraft() {
    const study = haccpGetActiveStudy();
    if (!study) return;
    if (!haccpGeminiConfig.apiKey) {
        haccpOpenGeminiModal();
        return;
    }
    if (!confirm(`Gemini AI akan menyusun ulang / melengkapi draf lengkap HACCP BGN (Deskripsi Produk 13 Parameter, Diagram Alir, Analisis Bahaya & Decision Tree, serta Lembar CCP Plan P3-P7) untuk menu "${study.menuName}". Lanjutkan?`)) {
        return;
    }

    const btn = document.getElementById('haccpAutoDraftBtn');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Menyusun Draf HACCP...'; }

    try {
        const prompt = `Buatkan dokumen studi HACCP lengkap berstandar BGN SPPG MBG & Codex Alimentarius dalam format JSON murni untuk menu:
Nama Menu: ${study.menuName}
Target Konsumen: ${study.targetGroup}
Porsi: ${study.portions}
Komposisi diketahui: ${study.cookedDesc?.komposisi || '-'}

Format JSON WAJIB persis seperti struktur berikut:
{
  "cookedDesc": {
    "namaProduk": "${study.menuName}",
    "brand": "-",
    "deskripsiUmum": "...",
    "komposisi": "...",
    "karakteristik": "Fisik (Organoleptik): ... Kimia/Biologi: ...",
    "pengemasan": "Wadah makanan (ompreng/lunch box) stainless steel food grade dengan penutup rapat",
    "prosesPengolahan": "...",
    "umurSimpan": "Maksimal 4 jam setelah dikemas pada suhu ruang",
    "kondisiPenyimpanan": "...",
    "distribusi": "Mobil box tertutup menuju sekolah penerima manfaat MBG",
    "penjualan": "Tidak diperjualbelikan",
    "targetKonsumen": "${study.targetGroup}",
    "caraPenggunaan": "Langsung dikonsumsi setelah tutup ompreng dibuka, maksimal 4 jam"
  },
  "flowSteps": [
    {"step": "1. Penerimaan Bahan Baku", "desc": "...", "isCcp": false}
  ],
  "hazards": [
    {
      "stepOrMaterial": "Penerimaan / Tahap ...",
      "category": "Biologi",
      "hazard": "...",
      "cause": "...",
      "prob": "R|S|T",
      "sev": "R|S|T",
      "q1": "Y|N",
      "q2": "Y|N",
      "q3": "Y|N|-",
      "q4": "Y|N|-",
      "control": "..."
    }
  ],
  "ccpPlans": [
    {
      "ccpName": "...",
      "hazard": "...",
      "controlMeasure": "...",
      "criticalLimit": "...",
      "monWhat": "...",
      "monWhere": "...",
      "monWhen": "...",
      "monWho": "...",
      "monHow": "...",
      "correctiveAction": "...",
      "verification": "...",
      "validation": "...",
      "records": "..."
    }
  ]
}
Berikan minimal 6 tahap diagram alir, 7 baris analisis bahaya (Biologi, Kimia, Fisik mencakup penerimaan, persiapan/thawing/cuci, pemasakan suhu >= 90C, pemorsian ompreng, dan distribusi <= 4 jam), serta semua titik CCP di ccpPlans.`;

        const jsonStr = await haccpCallGemini(prompt, HACCP_SYSTEM_PROMPT, true);
        const parsed = JSON.parse(jsonStr);

        if (parsed.cookedDesc) study.cookedDesc = { ...study.cookedDesc, ...parsed.cookedDesc };
        if (Array.isArray(parsed.flowSteps) && parsed.flowSteps.length > 0) study.flowSteps = parsed.flowSteps;
        if (Array.isArray(parsed.hazards) && parsed.hazards.length > 0) {
            study.hazards = parsed.hazards.map((h, i) => ({ id: `hz_ai_${Date.now()}_${i}`, ...h }));
        }
        if (Array.isArray(parsed.ccpPlans) && parsed.ccpPlans.length > 0) {
            study.ccpPlans = parsed.ccpPlans.map((c, i) => ({ id: `ccp_ai_${Date.now()}_${i}`, ...c }));
        }
        study.updatedAt = new Date().toISOString();
        haccpSaveLocal();
        haccpRenderAll();
        if (typeof showToast === 'function') showToast(`Draf HACCP lengkap untuk "${study.menuName}" berhasil dibuat oleh AI!`, 'success');
    } catch (e) {
        console.error('haccpRunAiAutoDraft error:', e);
        if (typeof showToast === 'function') showToast('Gagal Auto-Draft AI: ' + e.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-magic"></i> Auto-Draft HACCP Menu dengan AI'; }
    }
}

// ============================================================================
// PRINT / EXPORT FORMAL BGN HACCP REPORT (#haccpPrintArea)
// ============================================================================
function haccpPrintReport() {
    const study = haccpGetActiveStudy();
    const area = document.getElementById('haccpPrintArea');
    if (!study || !area) return;

    const p = haccpStore.sppgProfile;
    const cd = study.cookedDesc || {};
    const teamHtml = (p.team || []).map((t, i) => `
        <tr>
            <td style="padding:4px; text-align:center;">${i + 1}</td>
            <td style="padding:4px; font-weight:bold;">${haccpEscape(t.role)}</td>
            <td style="padding:4px;">${haccpEscape(t.name || '-')}</td>
            <td style="padding:4px;">${haccpEscape(t.division || '-')}</td>
            <td style="padding:4px;">${haccpEscape(t.responsibility || '-')}</td>
        </tr>`).join('');

    const descHtml = [
        ['1. Nama Produk', cd.namaProduk],
        ['2. Brand', cd.brand],
        ['3. Deskripsi Umum', cd.deskripsiUmum],
        ['4. Komposisi Bahan Baku & Tambahan', cd.komposisi],
        ['5. Karakteristik Produk (Fisik/Kimia/Biologi)', cd.karakteristik],
        ['6. Metode Pengemasan', cd.pengemasan],
        ['7. Proses Pengolahan', cd.prosesPengolahan],
        ['8. Umur Simpan', cd.umurSimpan],
        ['9. Kondisi Penyimpanan', cd.kondisiPenyimpanan],
        ['10. Distribusi', cd.distribusi],
        ['11. Penjualan', cd.penjualan],
        ['12. Target Konsumen', cd.targetKonsumen],
        ['13. Cara Penggunaan', cd.caraPenggunaan]
    ].map(([k, v]) => `<tr><td style="padding:4px; font-weight:bold; width:30%;">${k}</td><td style="padding:4px;">${haccpEscape(v || '-')}</td></tr>`).join('');

    const flowHtml = (study.flowSteps || []).map((f, i) =>
        `<div style="margin-bottom:4px; font-size:10.5px;"><strong>${haccpEscape(f.step)}</strong> ${f.isCcp ? '<span style="border:1px solid #000; padding:0 4px; font-size:9px; font-weight:bold;">CCP</span>' : ''}<br><span style="color:#333;">${haccpEscape(f.desc)}</span></div>`
    ).join('');

    const hazHtml = (study.hazards || []).map((h, i) => {
        const sig = haccpIsSignificant(h.prob, h.sev);
        const ccpRes = sig ? haccpEvaluateDecisionTree(h.q1, h.q2, h.q3, h.q4) : '-';
        return `<tr>
            <td style="padding:4px; text-align:center;">${i + 1}</td>
            <td style="padding:4px; font-weight:bold;">${haccpEscape(h.stepOrMaterial)}</td>
            <td style="padding:4px; text-align:center;">${haccpEscape(h.category)}</td>
            <td style="padding:4px;">${haccpEscape(h.hazard)}</td>
            <td style="padding:4px;">${haccpEscape(h.cause)}</td>
            <td style="padding:4px; text-align:center;">${haccpEscape(h.prob)}</td>
            <td style="padding:4px; text-align:center;">${haccpEscape(h.sev)}</td>
            <td style="padding:4px; text-align:center; font-weight:bold;">${sig ? 'Signifikan' : 'Tidak'}</td>
            <td style="padding:4px; text-align:center;">${haccpEscape(h.q1)}/${haccpEscape(h.q2)}/${haccpEscape(h.q3)}/${haccpEscape(h.q4)}</td>
            <td style="padding:4px; text-align:center; font-weight:bold;">${ccpRes}</td>
            <td style="padding:4px;">${haccpEscape(h.control)}</td>
        </tr>`;
    }).join('');

    const ccpHtml = (study.ccpPlans || []).map((c, i) => `<tr>
        <td style="padding:4px; font-weight:bold;">${i + 1}. ${haccpEscape(c.ccpName)}</td>
        <td style="padding:4px;">${haccpEscape(c.hazard)}</td>
        <td style="padding:4px;">${haccpEscape(c.controlMeasure)}</td>
        <td style="padding:4px; font-weight:bold;">${haccpEscape(c.criticalLimit)}</td>
        <td style="padding:4px;"><strong>Apa:</strong> ${haccpEscape(c.monWhat)}<br><strong>Di mana:</strong> ${haccpEscape(c.monWhere)}<br><strong>Kapan:</strong> ${haccpEscape(c.monWhen)}<br><strong>Siapa:</strong> ${haccpEscape(c.monWho)}<br><strong>Bagaimana:</strong> ${haccpEscape(c.monHow)}</td>
        <td style="padding:4px;">${haccpEscape(c.correctiveAction)}</td>
        <td style="padding:4px;">${haccpEscape(c.verification)}</td>
        <td style="padding:4px;">${haccpEscape(c.records)}</td>
    </tr>`).join('');

    const giziMember = p.team?.find(t => t.role.includes('Ahli Gizi'))?.name || 'Ahli Gizi SPPG';
    const ketuaMember = p.team?.find(t => t.role.includes('Ketua'))?.name || 'Kepala SPPG';

    area.innerHTML = `
        <div style="font-family: 'Times New Roman', serif; color:#000; font-size:11px; line-height:1.35;">
            <div style="text-align:center; border-bottom:3px double #000; padding-bottom:10px; margin-bottom:14px;">
                <h2 style="margin:0; font-size:15px; text-transform:uppercase;">LAPORAN HACCP (HAZARD ANALYSIS CRITICAL CONTROL POINT)</h2>
                <h3 style="margin:3px 0; font-size:14px; text-transform:uppercase;">${haccpEscape(p.sppgName)} · ${haccpEscape(p.yayasan)}</h3>
                <p style="margin:0; font-size:10px;">${haccpEscape(p.kabupaten)} · ${haccpEscape(p.alamat)} · Kode Dok: ${haccpEscape(p.docCode)}</p>
            </div>

            <div style="margin-bottom:12px; font-size:11px;">
                <strong>Menu Makanan:</strong> ${haccpEscape(study.menuName)} &nbsp;|&nbsp;
                <strong>Target Sasaran:</strong> ${haccpEscape(study.targetGroup)} &nbsp;|&nbsp;
                <strong>Porsi:</strong> ${study.portions} porsi &nbsp;|&nbsp;
                <strong>Revisi:</strong> ${haccpEscape(study.revision || 'Rev. 01')}
            </div>

            <h4 style="margin:12px 0 6px 0; font-size:12px; text-transform:uppercase;">1. Struktur Tim HACCP</h4>
            <table style="width:100%; border-collapse:collapse; font-size:10px; margin-bottom:14px;">
                <thead><tr><th>No</th><th>Peran</th><th>Nama</th><th>Divisi</th><th>Tanggung Jawab</th></tr></thead>
                <tbody>${teamHtml}</tbody>
            </table>

            <h4 style="margin:12px 0 6px 0; font-size:12px; text-transform:uppercase;">2. Deskripsi Produk Makanan Matang (13 Parameter BGN)</h4>
            <table style="width:100%; border-collapse:collapse; font-size:10px; margin-bottom:14px;">
                <tbody>${descHtml}</tbody>
            </table>

            <h4 style="margin:12px 0 6px 0; font-size:12px; text-transform:uppercase;">3. Diagram Alir Proses Produksi & Verifikasi</h4>
            <div style="border:1px solid #000; padding:8px; margin-bottom:14px;">
                ${flowHtml}
                <div style="margin-top:6px; padding-top:6px; border-top:1px dashed #666; font-size:10px;">
                    <strong>Status Verifikasi Lapangan:</strong> ${study.flowVerified?.verified ? 'TERVERIFIKASI' : 'Belum Diverifikasi'} ·
                    Oleh: ${haccpEscape(study.flowVerified?.verifierName || '-')} (${haccpEscape(study.flowVerified?.verifiedDate || '-')})
                </div>
            </div>

            <h4 style="margin:12px 0 6px 0; font-size:12px; text-transform:uppercase;">4. Identifikasi Bahaya & Penetapan CCP (Prinsip 1 & 2)</h4>
            <table style="width:100%; border-collapse:collapse; font-size:9.5px; margin-bottom:14px;">
                <thead><tr><th>No</th><th>Tahap/Bahan</th><th>Kat</th><th>Bahaya</th><th>Sumber</th><th>P</th><th>K</th><th>Signifikansi</th><th>Q1-Q4</th><th>CCP/Non</th><th>Pengendalian</th></tr></thead>
                <tbody>${hazHtml}</tbody>
            </table>

            <h4 style="margin:12px 0 6px 0; font-size:12px; text-transform:uppercase;">5. Lembar HACCP Plan Worksheet (Prinsip 3 – 7)</h4>
            <table style="width:100%; border-collapse:collapse; font-size:9.5px; margin-bottom:24px;">
                <thead><tr><th>CCP</th><th>Bahaya</th><th>Pengendalian</th><th>Batas Kritis</th><th>Pemantauan (4W+1H)</th><th>Tindakan Koreksi</th><th>Verifikasi</th><th>Catatan</th></tr></thead>
                <tbody>${ccpHtml}</tbody>
            </table>

            <div style="display:flex; justify-content:space-between; margin-top:24px; padding:0 20px; font-size:11px; page-break-inside:avoid;">
                <div style="text-align:center; width:210px;">
                    <p style="margin:0 0 50px 0;">Disusun Oleh,<br><strong>Ahli Gizi / Tim HACCP SPPG</strong></p>
                    <div style="border-bottom:1px solid #000; width:170px; margin:0 auto 4px auto;"></div>
                    <strong>${haccpEscape(giziMember)}</strong>
                </div>
                <div style="text-align:center; width:210px;">
                    <p style="margin:0 0 50px 0;">Mengetahui & Menyetujui,<br><strong>Kepala SPPG / Ketua HACCP</strong></p>
                    <div style="border-bottom:1px solid #000; width:170px; margin:0 auto 4px auto;"></div>
                    <strong>${haccpEscape(ketuaMember)}</strong>
                </div>
            </div>
        </div>
    `;

    document.body.classList.add('printing-haccp');
    setTimeout(() => {
        window.print();
        setTimeout(() => {
            document.body.classList.remove('printing-haccp');
        }, 400);
    }, 150);
}

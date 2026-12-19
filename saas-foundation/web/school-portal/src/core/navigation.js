export function isMobileEnvironment({
  nativePlatform = false,
  platform = '',
  userAgent = '',
  maxTouchPoints = 0,
  coarsePointer = false,
  viewportWidth = 0,
  search = '',
  hash = '',
} = {}) {
  const parameters = new URLSearchParams(search);
  const environmentFlag = `${parameters.get('app') || ''} ${parameters.get('mode') || ''} ${hash}`.toLowerCase();

  if (nativePlatform || /android|apk|webview/i.test(userAgent) || /\b(apk|mobile|android)\b/i.test(environmentFlag)) {
    return true;
  }

  const mobileUserAgent = /iphone|ipad|ipod|mobile/i.test(userAgent);
  const touchMobile = (maxTouchPoints > 0 || coarsePointer) && viewportWidth <= 768;
  return mobileUserAgent || touchMobile;
}

const slugRoutes = {
  '/beranda': 'dashboard',
  '/absensi-kehadiran': 'scanner',
  '/monitoring-kehadiran': 'reports',
  '/master-data/identitas-sekolah': 'settings-identity',
  '/master-data/data-pegawai': 'roles',
  '/master-data/data-siswa': 'participants',
  '/master-data/data-kelas': 'classrooms',
  '/master-data/ekstrakurikuler': 'extracurriculars',
  '/master-data/data-ekstrakurikuler': 'extracurriculars',
  '/master-data/tahun-pelajaran': 'academic-years',
  '/pengaturan/scanner': 'settings-scanner',
  '/pengaturan/absensi': 'settings-attendance',
  '/pengaturan/desain-kartu': 'settings-card-design',
  '/pengaturan/desain-kartu-pegawai': 'settings-employee-card-design',
  '/pengaturan/desain-kop': 'settings-card-header',
  '/pengaturan/jadwal': 'settings-schedule',
  '/pengaturan/custom-jadwal': 'settings-custom-schedule',
  '/pengaturan/manajemen-pengguna': 'accounts',
  '/pengaturan/manajemen-akun': 'accounts',
  '/pengaturan/wa-gateway': 'settings-gateway',
  '/pengaturan/backup-restore': 'settings-backup',
  '/pengaturan/kotak-sampah': 'settings-trash',
  '/pengaturan/log-aktivitas': 'settings-activity-log',
  '/layanan-aplikasi': 'downloads',
  '/langganan': 'billing',
};

const legacyRoutes = {
  dashboard: 'dashboard',
  beranda: 'dashboard',
  home: 'dashboard',
  scanner: 'scanner',
  absensi: 'scanner',
  attendance: 'scanner',
  reports: 'reports',
  monitoring: 'reports',
  participants: 'participants',
  classrooms: 'classrooms',
  extracurriculars: 'extracurriculars',
  'academic-years': 'academic-years',
  settings: 'settings-scanner',
  'settings-identity': 'settings-identity',
  'settings-scanner': 'settings-scanner',
  'settings-attendance': 'settings-attendance',
  'settings-card-design': 'settings-card-design',
  'settings-employee-card-design': 'settings-employee-card-design',
  'settings-card-header': 'settings-card-header',
  'settings-schedule': 'settings-schedule',
  'settings-custom-schedule': 'settings-custom-schedule',
  'settings-gateway': 'settings-gateway',
  'settings-backup': 'settings-backup',
  'settings-trash': 'settings-trash',
  'settings-activity-log': 'settings-activity-log',
  roles: 'roles',
  accounts: 'accounts',
  downloads: 'downloads',
  billing: 'billing',
};

const pageSlugs = {
  dashboard: '/beranda',
  scanner: '/absensi-kehadiran',
  reports: '/monitoring-kehadiran',
  'settings-identity': '/master-data/identitas-sekolah',
  roles: '/master-data/data-pegawai',
  participants: '/master-data/data-siswa',
  classrooms: '/master-data/data-kelas',
  extracurriculars: '/master-data/data-ekstrakurikuler',
  'academic-years': '/master-data/tahun-pelajaran',
  'settings-scanner': '/pengaturan/scanner',
  'settings-attendance': '/pengaturan/absensi',
  'settings-card-design': '/pengaturan/desain-kartu',
  'settings-employee-card-design': '/pengaturan/desain-kartu-pegawai',
  'settings-card-header': '/pengaturan/desain-kop',
  'settings-schedule': '/pengaturan/jadwal',
  'settings-custom-schedule': '/pengaturan/custom-jadwal',
  accounts: '/pengaturan/manajemen-pengguna',
  'settings-gateway': '/pengaturan/wa-gateway',
  'settings-backup': '/pengaturan/backup-restore',
  'settings-trash': '/pengaturan/kotak-sampah',
  'settings-activity-log': '/pengaturan/log-aktivitas',
  downloads: '/layanan-aplikasi',
  billing: '/langganan',
};

export function getPageFromLocation(search = '', hash = '', pathname = '') {
  const normalizedPath = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  if (normalizedPath !== '/' && normalizedPath !== '/login') {
    return slugRoutes[normalizedPath] || null;
  }

  const parameters = new URLSearchParams(search);
  if (parameters.get('billing') === 'return') return 'billing';
  const value = (parameters.get('page') || hash.replace(/^#/, '')).toLowerCase().trim();
  return legacyRoutes[value] || null;
}

export function getPathForPage(page) {
  return pageSlugs[page] || null;
}

export function getDefaultPage({ subscriptionExpired, billingReturn, canScan, isMobile = false }) {
  if (subscriptionExpired || billingReturn) return 'billing';
  return isMobile && canScan ? 'scanner' : 'dashboard';
}

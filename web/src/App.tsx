import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import AppMenu from './components/AppMenu';
import AdminToolsPanel from './components/AdminToolsPanel';
import Dashboard from './components/Dashboard';
import LoginView from './components/LoginView';
import ParticipantsPanel from './components/ParticipantsPanel';
import SettingsPanel from './components/SettingsPanel';
import HomeDashboard from './components/HomeDashboard';
import { api, ApiError, getToken, saveToken } from './lib/api';
import {
  getParticipants,
  getMasterSyncCursor,
  getPendingScans,
  getSettings,
  markScansSynced,
  mergeParticipantDelta,
  pendingCount,
  replaceParticipants,
  saveMasterSyncCursor,
  saveSettings,
  clearMasterSyncCursors,
} from './lib/offline';
import type { Participant, QueuedScan, Settings, User } from './types';

const ScannerPanel = lazy(() => import('./components/ScannerPanel'));

type Page =
  | 'beranda'
  | 'absensi'
  | 'monitoring'
  | 'master-sekolah'
  | 'master-pegawai'
  | 'master-siswa'
  | 'master-kelas'
  | 'pengaturan'
  | 'audit-backup';
type ThemeMode = 'green' | 'orange' | 'white';

const THEME_STORAGE_KEY = 'ruang_hadir_theme';

function masterDataFailureMessage(error: unknown): string {
  if (error instanceof ApiError && error.status > 0) {
    return `Server merespons HTTP ${error.status}; memakai cache lokal. ${error.message}`;
  }
  if (error instanceof Error) {
    return `Server tidak dapat dijangkau; memakai cache lokal. ${error.message}`;
  }
  return 'Server tidak dapat dijangkau; memakai cache lokal.';
}

function savedTheme(): ThemeMode {
  const value = localStorage.getItem(THEME_STORAGE_KEY);
  return value === 'orange' || value === 'white' ? value : 'green';
}

function defaultPage(): Page {
  return 'beranda';
}

function cachedUser(): User | null {
  const raw = localStorage.getItem('ruang_hadir_user');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as User;
  } catch (error) {
    console.error('Cache akun lokal tidak dapat dibaca', error);
    localStorage.removeItem('ruang_hadir_user');
    return null;
  }
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [page, setPage] = useState<Page>('beranda');
  const [theme, setTheme] = useState<ThemeMode>(savedTheme);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [manualAttendanceRequested, setManualAttendanceRequested] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(navigator.onLine);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const syncLock = useRef(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    window.setTimeout(() => setToast(null), 4200);
  }, []);

  const refreshQueue = useCallback(async () => {
    setPending(await pendingCount());
  }, []);

  const refreshMasterData = useCallback(async () => {
    if (!getToken()) return;
    const localParticipants = await getParticipants();
    const localSettings = getSettings();
    const participantCursor = localParticipants.length
      ? getMasterSyncCursor('participants')
      : null;
    const settingsCursor = localSettings
      ? getMasterSyncCursor('settings')
      : null;
    const participantPath = participantCursor
      ? `/peserta?updated_since=${encodeURIComponent(participantCursor)}`
      : '/peserta';
    const settingsPath = settingsCursor
      ? `/pengaturan?updated_since=${encodeURIComponent(settingsCursor)}`
      : '/pengaturan';
    const [participantResult, settingResult] = await Promise.all([
      api<{
        participants: Participant[];
        removed_ids?: string[];
        sync_cursor: string;
      }>(participantPath),
      api<{
        settings: Settings | null;
        unchanged?: boolean;
        sync_cursor: string;
      }>(settingsPath),
    ]);
    const normalizedParticipants = participantResult.participants.map((participant) => ({
      ...participant,
      id: String(participant.id),
      classroom_id: String(participant.classroom_id),
      unit_id: String(participant.unit_id),
    }));
    if (participantCursor) {
      await mergeParticipantDelta(
        normalizedParticipants,
        participantResult.removed_ids ?? [],
      );
      setParticipants((current) => {
        const merged = new Map(current.map((participant) => [participant.id, participant]));
        for (const participant of normalizedParticipants) {
          if (participant.is_active === true || participant.is_active === 1) {
            merged.set(participant.id, participant);
          } else {
            merged.delete(participant.id);
          }
        }
        for (const id of participantResult.removed_ids ?? []) merged.delete(id);
        return [...merged.values()];
      });
    } else {
      await replaceParticipants(normalizedParticipants);
      setParticipants(normalizedParticipants.filter((participant) =>
        participant.is_active === true || participant.is_active === 1,
      ));
    }
    if (settingResult.settings) {
      await saveSettings(settingResult.settings);
      setSettings(settingResult.settings);
    }
    saveMasterSyncCursor('participants', participantResult.sync_cursor);
    saveMasterSyncCursor('settings', settingResult.sync_cursor);
  }, []);

  const syncNow = useCallback(async () => {
    if (syncLock.current || !getToken()) return;
    if (!navigator.onLine) {
      showToast('Tidak ada koneksi. Catatan tetap tersimpan lokal.', 'error');
      return;
    }
    syncLock.current = true;
    setSyncBusy(true);
    try {
      const records = (await getPendingScans()).sort((left, right) =>
        left.client_timestamp.localeCompare(right.client_timestamp),
      );
      let acceptedCount = 0;
      const rejected: Array<{ id_unik: string; reason: string }> = [];
      for (let offset = 0; offset < records.length; offset += 100) {
        const batch = records.slice(offset, offset + 100);
        const payload = batch.map((scan: QueuedScan) => ({
          id_unik: scan.id_unik,
          id_peserta: scan.id_peserta,
          jenis_absen: scan.jenis_absen,
          client_timestamp: scan.client_timestamp,
          status_kehadiran: scan.status_kehadiran,
          menit_terlambat: scan.menit_terlambat,
          scan_method: scan.scan_method ?? 'SCAN_QR',
        }));
        const result = await api<{
          accepted_ids: string[];
          rejected: Array<{ id_unik: string; reason: string }>;
        }>('/absensi/sync-batch', {
          method: 'POST',
          body: JSON.stringify({ records: payload }),
        });
        await markScansSynced(result.accepted_ids);
        acceptedCount += result.accepted_ids.length;
        rejected.push(...result.rejected);
      }

      await refreshQueue();
      if (rejected.length) {
        const firstReason = rejected[0].reason === 'non_working_day'
          ? 'Hari tersebut ditetapkan sebagai hari libur.'
          : rejected[0].reason;
        showToast(
          `${acceptedCount} catatan tersinkron; ${rejected.length} ditolak dan tetap pending. ${firstReason}`,
          'error',
        );
      } else if (acceptedCount) {
        showToast(`${acceptedCount} catatan berhasil disinkronkan.`);
      }
    } catch (error) {
      await refreshQueue();
      showToast(
        error instanceof ApiError && error.status === 401
          ? 'Sesi berakhir. Login kembali saat koneksi tersedia.'
          : error instanceof Error
            ? `Sinkronisasi gagal: ${error.message}`
            : 'Sinkronisasi gagal. Catatan tetap pending.',
        'error',
      );
    } finally {
      syncLock.current = false;
      setSyncBusy(false);
    }
  }, [refreshQueue, showToast]);

  useEffect(() => {
    let active = true;
    async function restore() {
      const token = getToken();
      const userCache = cachedUser();
      try {
        const [localParticipants, localSettings] = await Promise.all([
          getParticipants(),
          Promise.resolve(getSettings()),
        ]);
        if (active) {
          setParticipants(localParticipants);
          setSettings(localSettings);
          await refreshQueue();
        }
      } catch (error) {
        console.error('Tidak dapat membaca cache scanner', error);
      }

      if (!token || !userCache) {
        if (active) setRestoring(false);
        return;
      }
      if (active) {
        setUser(userCache);
        setPage(defaultPage());
        setRestoring(false);
      }
      try {
        const result = await api<{ user: {
          id: string;
          username: string;
          displayName?: string;
          display_name?: string;
          role: User['role'];
          classroomId?: string | null;
          classroom_id?: string | null;
        } }>('/auth/me');
        const authenticatedUser: User = {
          id: result.user.id,
          username: result.user.username,
          displayName: result.user.displayName ?? result.user.display_name ?? result.user.username,
          role: result.user.role,
          classroomId: result.user.classroomId ?? result.user.classroom_id ?? null,
        };
        if (active) {
          setUser(authenticatedUser);
          setPage(defaultPage());
          localStorage.setItem('ruang_hadir_user', JSON.stringify(authenticatedUser));
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          saveToken(null);
          clearMasterSyncCursors();
          localStorage.removeItem('ruang_hadir_user');
          if (active) setUser(null);
        }
      }
    }
    void restore();
    return () => { active = false; };
  }, [refreshQueue]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    const handleOnline = () => {
      setOnline(true);
      void refreshMasterData().catch((error: unknown) => {
        if (active) showToast(masterDataFailureMessage(error), 'error');
      });
      void syncNow();
    };
    const handleOffline = () => setOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (navigator.onLine) {
      void refreshMasterData().catch((error: unknown) => {
        if (active) showToast(masterDataFailureMessage(error), 'error');
      });
      void syncNow();
    }
    return () => {
      active = false;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [refreshMasterData, showToast, syncNow, user]);

  function logout() {
    setMenuOpen(false);
    saveToken(null);
    clearMasterSyncCursors();
    localStorage.removeItem('ruang_hadir_user');
    setUser(null);
    setPage('beranda');
  }

  const openMenu = useCallback(() => setMenuOpen(true), []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const selectMenuPage = useCallback((selectedPage: string) => {
    if (selectedPage === 'manual') {
      setPage('absensi');
      setManualAttendanceRequested(true);
    } else if (
      selectedPage === 'beranda' ||
      selectedPage === 'absensi' ||
      (user?.role === 'admin' &&
        (
          selectedPage === 'monitoring' ||
          selectedPage === 'master-sekolah' ||
          selectedPage === 'master-pegawai' ||
          selectedPage === 'master-siswa' ||
          selectedPage === 'master-kelas' ||
          selectedPage === 'pengaturan' ||
          selectedPage === 'audit-backup'
        ))
    ) {
      setPage(selectedPage as Page);
    }
    setMenuOpen(false);
  }, [user]);

  if (restoring) {
    return <main className="restore-screen"><div className="brand-mark">RH</div><span>Memulihkan data perangkat…</span></main>;
  }
  if (!user || !getToken()) return <LoginView />;

  const navItems: Array<{ id: string; label: string; adminOnly?: boolean }> = [
    { id: 'beranda', label: 'Beranda' },
    { id: 'absensi', label: 'Absensi Kehadiran' },
    { id: 'monitoring', label: 'Monitoring Kehadiran', adminOnly: true },
    { id: 'master-sekolah', label: 'Master Data · Identitas Sekolah', adminOnly: true },
    { id: 'master-pegawai', label: 'Master Data · Data Pegawai', adminOnly: true },
    { id: 'master-siswa', label: 'Master Data · Data Siswa', adminOnly: true },
    { id: 'master-kelas', label: 'Master Data · Data Kelas', adminOnly: true },
    { id: 'pengaturan', label: 'Pengaturan', adminOnly: true },
    { id: 'audit-backup', label: 'Audit & Backup', adminOnly: true },
  ];

  const pageLabels: Record<Page, string> = {
    beranda: 'Beranda',
    absensi: 'Absensi Kehadiran',
    monitoring: 'Monitoring Kehadiran',
    'master-sekolah': 'Identitas Sekolah',
    'master-pegawai': 'Data Pegawai',
    'master-siswa': 'Data Siswa',
    'master-kelas': 'Data Kelas',
    pengaturan: 'Pengaturan',
    'audit-backup': 'Backup dan Layanan',
  };

  return (
    <div className={`app-root ${user.role === 'operator' ? 'operator-app' : ''} ${page === 'absensi' ? 'scan-mode-app' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {user.role === 'admin' && page !== 'absensi' && (
        <aside className="modern-sidebar">
          <div className="modern-brand"><span className="brand-mark">RH</span><strong>Ruang Hadir</strong></div>
          <nav aria-label="Navigasi utama">
            <button className={page === 'beranda' ? 'active' : ''} onClick={() => selectMenuPage('beranda')}><span>⌂</span>Beranda</button>
            <button onClick={() => selectMenuPage('absensi')}><span>▣</span>Absensi Kehadiran</button>
            <button className={page === 'monitoring' ? 'active' : ''} onClick={() => selectMenuPage('monitoring')}><span>◫</span>Monitoring Kehadiran</button>
            <div className="nav-group">
              <span>Master Data</span>
              <button className={page === 'master-sekolah' ? 'active' : ''} onClick={() => selectMenuPage('master-sekolah')}><span>◇</span>Identitas Sekolah</button>
              <button className={page === 'master-pegawai' ? 'active' : ''} onClick={() => selectMenuPage('master-pegawai')}><span>♙</span>Data Pegawai</button>
              <button className={page === 'master-siswa' ? 'active' : ''} onClick={() => selectMenuPage('master-siswa')}><span>♧</span>Data Siswa</button>
              <button className={page === 'master-kelas' ? 'active' : ''} onClick={() => selectMenuPage('master-kelas')}><span>▦</span>Data Kelas</button>
            </div>
            <button className={page === 'pengaturan' ? 'active' : ''} onClick={() => selectMenuPage('pengaturan')}><span>⚙</span>Pengaturan</button>
          </nav>
          <button className="sidebar-profile" type="button" onClick={openMenu}>
            <span className="profile-avatar">{user.displayName.slice(0, 2).toUpperCase()}</span>
            <span><strong>{user.displayName}</strong><small>Administrator</small></span>
          </button>
        </aside>
      )}
      <main className="main-area">
        {page !== 'absensi' && (
          <header className="modern-topbar">
            <button className="sidebar-toggle" type="button" aria-label={sidebarCollapsed ? 'Tampilkan menu' : 'Sembunyikan menu'} onClick={() => setSidebarCollapsed((value) => !value)}>≡</button>
            <strong>{pageLabels[page]}</strong>
            <div className="topbar-actions">
              <span className={`connection-chip ${online ? 'is-online' : 'is-offline'}`}><span aria-hidden="true" />{online ? 'Online' : 'Offline'}</span>
              {pending > 0 && <span className="pending-chip">{pending} pending</span>}
              <button className="icon-button topbar-icon" type="button" aria-label="Notifikasi">●</button>
              <button className="profile-avatar" type="button" aria-label="Menu akun" onClick={openMenu}>{user.displayName.slice(0, 2).toUpperCase()}</button>
            </div>
          </header>
        )}
        {page === 'beranda' && (
          <HomeDashboard participants={participants} settings={settings} pending={pending} online={online} onNavigate={selectMenuPage} />
        )}
        {page === 'monitoring' && user.role === 'admin' && (
          <Dashboard participants={participants} timeZone={settings?.timezone ?? 'Asia/Jakarta'} />
        )}
        {page === 'absensi' && (
          <Suspense fallback={<div className="page-content muted">Memuat scanner…</div>}>
            <ScannerPanel
              participants={participants}
              settings={settings}
              online={online}
              pending={pending}
              onSync={syncNow}
              onQueueChanged={refreshQueue}
              onMenu={openMenu}
              manualRequested={manualAttendanceRequested}
              onManualRequestHandled={() => setManualAttendanceRequested(false)}
            />
          </Suspense>
        )}
        {(page === 'master-siswa' || page === 'master-kelas') && user.role === 'admin' && (
          <ParticipantsPanel
            participants={participants}
            onRefresh={refreshMasterData}
            showToast={showToast}
          />
        )}
        {page === 'master-sekolah' && user.role === 'admin' && (
          <section className="page-content"><div className="placeholder-panel"><p className="eyebrow">MASTER DATA</p><h1>Identitas Sekolah</h1><p className="muted">Pengelolaan identitas sekolah akan memakai profil dan branding yang sudah terdaftar pada layanan sekolah.</p></div></section>
        )}
        {page === 'master-pegawai' && user.role === 'admin' && (
          <section className="page-content"><div className="placeholder-panel"><p className="eyebrow">MASTER DATA</p><h1>Data Pegawai</h1><p className="muted">Modul pegawai belum memiliki kontrak data aktif pada aplikasi ini. Modul dipertahankan terpisah agar tidak mengubah penyimpanan atau API saat ini.</p></div></section>
        )}
        {page === 'pengaturan' && user.role === 'admin' && (
          <SettingsPanel
            participants={participants}
            settings={settings}
            onSave={(value) => {
              setSettings(value);
              void saveSettings(value);
            }}
            showToast={showToast}
          />
        )}
        {page === 'audit-backup' && user.role === 'admin' && (
          <AdminToolsPanel
            timeZone={settings?.timezone ?? 'Asia/Jakarta'}
            showToast={showToast}
            onRestored={() => {
              window.setTimeout(() => window.location.reload(), 1500);
            }}
          />
        )}
      </main>
      <AppMenu
        open={menuOpen}
        role={user.role}
        theme={theme}
        pages={navItems.filter((item) => !item.adminOnly || user.role === 'admin')}
        onThemeChange={setTheme}
        onSelect={selectMenuPage}
        onLogout={logout}
        onClose={closeMenu}
      />
      {toast && <div className={`toast ${toast.type}`} role="status">{toast.message}</div>}
      {syncBusy && <div className="sync-indicator">Menyinkronkan antrean…</div>}
    </div>
  );
}

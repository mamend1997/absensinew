import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import type { Participant, ReportResponse, Settings } from '../types';

interface HomeDashboardProps {
  participants: Participant[];
  settings: Settings | null;
  pending: number;
  online: boolean;
  onNavigate: (page: string) => void;
}

function todayInTimeZone(timeZone: string, date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${value.year}-${value.month}-${value.day}`;
}

export default function HomeDashboard({
  participants,
  settings,
  pending,
  online,
  onNavigate,
}: HomeDashboardProps) {
  const [report, setReport] = useState<ReportResponse | null>(null);
  const timeZone = settings?.timezone ?? 'Asia/Jakarta';
  const [today, setToday] = useState(() => todayInTimeZone('Asia/Jakarta'));

  useEffect(() => {
    const updateToday = () => setToday(todayInTimeZone(timeZone));
    updateToday();
    const timer = window.setInterval(updateToday, 60_000);
    return () => window.clearInterval(timer);
  }, [timeZone]);

  useEffect(() => {
    let active = true;
    const loadToday = () => {
      void api<ReportResponse>(`/absensi/rekap?start_date=${today}&end_date=${today}`)
        .then((result) => { if (active) setReport(result); })
        .catch((reason: unknown) => {
          if (!active) return;
          console.error('Ringkasan absensi hari ini gagal dimuat.', reason);
          setReport(null);
        });
    };
    loadToday();
    const timer = window.setInterval(loadToday, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [today]);

  const studentCount = useMemo(() =>
    participants.filter((participant) => participant.is_active === true || participant.is_active === 1).length,
  [participants]);
  const classroomCount = useMemo(() =>
    new Set(participants.map((participant) => participant.classroom_id)).size,
  [participants]);
  const attendanceRows = report?.rows ?? [];
  const checkedIn = attendanceRows.filter((row) => row.masuk_at).length;
  const attendanceRate = studentCount ? Math.round((checkedIn / studentCount) * 100) : 0;
  const averagePerClass = classroomCount ? Number((studentCount / classroomCount).toFixed(1)) : 0;

  const cards = [
    { label: 'Kehadiran Pegawai', value: '—', detail: 'Data pegawai aktif', tone: 'blue', progress: 0 },
    { label: 'Kehadiran Peserta Didik', value: String(checkedIn), detail: `${studentCount} peserta aktif`, tone: 'green', progress: attendanceRate },
    { label: 'Persentase Kehadiran', value: `${attendanceRate}%`, detail: 'Hari ini', tone: 'violet', progress: attendanceRate },
    { label: 'Rata-Rata Siswa per Kelas', value: String(averagePerClass), detail: `${classroomCount} kelas aktif`, tone: 'amber', progress: classroomCount ? 72 : 0 },
  ];

  return (
    <section className="page-content dashboard-home">
      <header className="home-topbar">
        <button className="sidebar-toggle" type="button" aria-label="Sembunyikan menu">≡</button>
        <div>
          <p className="eyebrow">BERANDA</p>
          <h1>Ringkasan Operasional</h1>
        </div>
        <div className="topbar-actions">
          <span className={`connection-chip ${online ? 'is-online' : 'is-offline'}`}>
            <span aria-hidden="true" />{online ? 'Online' : 'Offline'}
          </span>
          {pending > 0 && <span className="pending-chip">{pending} antrean</span>}
          <button className="icon-button topbar-icon" type="button" aria-label="Notifikasi">●</button>
          <button className="profile-avatar" type="button" aria-label="Profil pengguna">CA</button>
        </div>
      </header>

      <article className="home-banner">
        <div>
          <span className="banner-label">STATUS SISTEM</span>
          <h2>{online ? 'Operasional dan siap memindai' : 'Bekerja dalam mode semi-offline'}</h2>
          <p>{pending ? `${pending} catatan menunggu sinkronisasi ke server.` : 'Antrean lokal kosong dan sinkronisasi aman.'}</p>
        </div>
        <button type="button" className="banner-action" onClick={() => onNavigate('absensi')}>
          Mulai Absensi
        </button>
      </article>

      <div className="kpi-grid">
        {cards.map((card) => (
          <article className="kpi-card" key={card.label}>
            <div className="kpi-card-head">
              <span className={`kpi-icon ${card.tone}`} aria-hidden="true" />
              <button type="button" onClick={() => onNavigate(card.label.includes('Peserta') || card.label.includes('Persentase') ? 'monitoring' : 'master-siswa')}>
                Lihat Semua
              </button>
            </div>
            <p>{card.label}</p>
            <strong>{card.value}</strong>
            <small>{card.detail}</small>
            <div className="kpi-progress"><span style={{ width: `${card.progress}%` }} /></div>
          </article>
        ))}
      </div>

      <div className="home-panels">
        <article className="activity-card">
          <div className="panel-heading">
            <div><p className="eyebrow">AKTIVITAS</p><h2>Ringkasan Hari Ini</h2></div>
            <button className="text-button" type="button" onClick={() => onNavigate('monitoring')}>Buka Monitoring</button>
          </div>
          <div className="activity-rows">
            <div><span className="activity-dot green" /><p><strong>{checkedIn}</strong> peserta sudah clock-in</p></div>
            <div><span className="activity-dot amber" /><p><strong>{report?.summary.terlambat ?? 0}</strong> catatan terlambat</p></div>
            <div><span className="activity-dot red" /><p><strong>{pending}</strong> antrean lokal menunggu</p></div>
          </div>
        </article>
        <article className="quick-card">
          <p className="eyebrow">TINDAKAN CEPAT</p>
          <h2>Kelola Operasional</h2>
          <button type="button" onClick={() => onNavigate('absensi')}>Buka Absensi Kehadiran</button>
          <button type="button" onClick={() => onNavigate('master-siswa')}>Kelola Data Siswa</button>
        </article>
      </div>
    </section>
  );
}

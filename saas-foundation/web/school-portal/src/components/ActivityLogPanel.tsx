import { useState } from 'react';
import { clearActivityLogs, deleteActivityLog, readActivityLogs } from '../activityLog';
import type { ActivityLogEntry } from '../activityLog';
import './ActivityLogPanel.css';

interface ActivityLogPanelProps {
  schoolId: string;
  timeZone: string;
  onNotice: (message: string) => void;
  requestConfirmation: (dialog: {
    title: string;
    message: string;
    confirmLabel: string;
  }) => Promise<boolean>;
}

function activityTime(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? timestamp
    : new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
}

export default function ActivityLogPanel({ schoolId, timeZone, onNotice, requestConfirmation }: ActivityLogPanelProps) {
  const [entries, setEntries] = useState<ActivityLogEntry[]>(() => readActivityLogs(schoolId));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function removeEntry(entry: ActivityLogEntry) {
    if (busy || !await requestConfirmation({
      title: 'Hapus log aktivitas permanen?',
      message: `Log “${entry.action}” akan dihapus dari penyimpanan lokal perangkat ini. Tindakan ini tidak dapat dibatalkan.`,
      confirmLabel: 'Hapus permanen',
    })) return;
    setBusy(true);
    setError('');
    try {
      setEntries(deleteActivityLog(schoolId, entry.id));
      onNotice('Log aktivitas berhasil dihapus permanen dari perangkat ini.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Log aktivitas gagal dihapus.');
    } finally {
      setBusy(false);
    }
  }

  async function removeAllEntries() {
    if (busy || !entries.length || !await requestConfirmation({
      title: 'Hapus semua log aktivitas?',
      message: `Hapus permanen ${entries.length} log aktivitas dari penyimpanan lokal perangkat ini? Tindakan ini tidak dapat dibatalkan.`,
      confirmLabel: 'Hapus semua',
    })) return;
    setBusy(true);
    setError('');
    try {
      setEntries(clearActivityLogs(schoolId));
      onNotice('Semua riwayat log aktivitas berhasil dihapus dari perangkat ini.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Riwayat log aktivitas gagal dihapus.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="activity-log-panel">
      <div className="activity-log-toolbar">
        <span>{entries.length} catatan tersimpan di perangkat sekolah</span>
        <button type="button" className="button danger" disabled={busy || !entries.length} onClick={() => void removeAllEntries()}>
          Hapus riwayat semuanya
        </button>
      </div>
      {error && <p className="activity-log-error" role="alert">{error}</p>}
      <div className="activity-log-list">
        {entries.map((entry) => (
          <article className="activity-log-card" key={entry.id}>
            <div className="activity-log-card-content">
              <div className="activity-log-card-heading">
                <strong>{entry.action}</strong>
                <time dateTime={entry.timestamp}>{activityTime(entry.timestamp, timeZone)}</time>
              </div>
              <p>{entry.target}</p>
              {entry.note && <small>{entry.note}</small>}
              <span className="activity-log-actor">{entry.actor}</span>
            </div>
            <button
              type="button"
              className="activity-log-delete"
              aria-label={`Hapus log aktivitas ${entry.action}`}
              data-tooltip="Hapus log permanen"
              disabled={busy}
              onClick={() => void removeEntry(entry)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m3 4v5m6-5v5" /></svg>
            </button>
          </article>
        ))}
        {!entries.length && <p className="activity-log-empty">Belum ada aktivitas tercatat.</p>}
      </div>
    </section>
  );
}

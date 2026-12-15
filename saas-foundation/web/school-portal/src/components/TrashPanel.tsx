import { useEffect, useState } from 'react';
import './TrashPanel.css';

interface TrashItem {
  id: string;
  item_type: string;
  summary: string;
  actor_name: string;
  deleted_at: string;
  expires_at: string;
  remaining_days: number;
}

export interface LocalTrashItem {
  id: string;
  item_type: 'local_employee';
  summary: string;
  actor_name: string;
  deleted_at: string;
  expires_at: string;
  remaining_days: number;
}

type DisplayTrashItem = TrashItem | (LocalTrashItem & { isLocal: true });

interface RequestOptions {
  method?: string;
  body?: unknown;
}

type ApiRequest = <T>(path: string, token: string, options?: RequestOptions) => Promise<T>;

interface TrashPanelProps {
  token: string;
  timeZone: string;
  request: ApiRequest;
  requestConfirmation: (dialog: {
    title: string;
    message: string;
    confirmLabel: string;
  }) => Promise<boolean>;
  onNotice: (message: string) => void;
  localItems: LocalTrashItem[];
  onRestoreLocal: (id: string) => Promise<void>;
  onDeleteLocal: (id: string) => Promise<void>;
  onRestored?: (itemType: string) => Promise<void>;
}

const typeLabels: Record<string, string> = {
  role: 'Role',
  classroom: 'Kelas',
  participant: 'Peserta didik',
  employee: 'Pegawai',
  employee_master: 'Pegawai',
  user: 'Pengguna',
  local_employee: 'Pegawai lokal',
  attendance_log: 'Riwayat absensi peserta didik',
  employee_attendance_log: 'Riwayat absensi pegawai',
  employee_attendance_record: 'Riwayat absensi pegawai',
  attendance_exception: 'Status kehadiran',
};

function parseTimestamp(value: string) {
  return new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
}

function displayDate(value: string, timeZone: string) {
  const date = parseTimestamp(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
}

function trashItemKey(item: DisplayTrashItem) {
  return `${'isLocal' in item ? 'local' : 'server'}:${item.id}`;
}

export default function TrashPanel({
  token,
  timeZone,
  request,
  requestConfirmation,
  onNotice,
  localItems,
  onRestoreLocal,
  onDeleteLocal,
  onRestored,
}: TrashPanelProps) {
  const [items, setItems] = useState<TrashItem[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());

  async function loadItems() {
    const result = await request<{ items: TrashItem[] }>('/school/trash', token);
    setItems(result.items);
  }

  useEffect(() => {
    let active = true;
    request<{ items: TrashItem[] }>('/school/trash', token)
      .then((result) => {
        if (active) setItems(result.items);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Kotak sampah gagal dimuat.');
      });
    return () => {
      active = false;
    };
  }, [request, token]);

  const displayItems: DisplayTrashItem[] = [
    ...items,
    ...localItems.map((item) => ({ ...item, isLocal: true as const })),
  ].sort((a, b) => parseTimestamp(b.deleted_at).getTime() - parseTimestamp(a.deleted_at).getTime());
  const selectedItems = displayItems.filter((item) => selectedKeys.has(trashItemKey(item)));
  const allItemsSelected = displayItems.length > 0 && selectedItems.length === displayItems.length;

  async function restoreItem(item: DisplayTrashItem) {
    if (busy || !await requestConfirmation({
      title: 'Pulihkan data?',
      message: `Pulihkan “${item.summary}” ke data sekolah?`,
      confirmLabel: 'Pulihkan',
    })) return;
    setBusy(true);
    setError('');
    try {
      if ('isLocal' in item) {
        await onRestoreLocal(item.id);
      } else {
        await request('/school/trash/' + encodeURIComponent(item.id) + '/restore', token, { method: 'POST' });
        await onRestored?.(item.item_type);
      }
      setSelectedKeys((current) => {
        const next = new Set(current);
        next.delete(trashItemKey(item));
        return next;
      });
      await loadItems();
      onNotice('Data berhasil dipulihkan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Data gagal dipulihkan.');
    } finally {
      setBusy(false);
    }
  }

  async function permanentlyDelete(item: DisplayTrashItem) {
    if (busy || !await requestConfirmation({
      title: 'Hapus permanen?',
      message: `“${item.summary}” akan dihapus permanen dan tidak dapat dipulihkan.`,
      confirmLabel: 'Hapus permanen',
    })) return;
    setBusy(true);
    setError('');
    try {
      if ('isLocal' in item) {
        await onDeleteLocal(item.id);
      } else {
        await request('/school/trash/' + encodeURIComponent(item.id), token, { method: 'DELETE' });
      }
      setSelectedKeys((current) => {
        const next = new Set(current);
        next.delete(trashItemKey(item));
        return next;
      });
      await loadItems();
      onNotice('Data berhasil dihapus permanen.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Data gagal dihapus permanen.');
    } finally {
      setBusy(false);
    }
  }

  async function permanentlyDeleteSelected() {
    if (busy || !selectedItems.length || !await requestConfirmation({
      title: 'Hapus permanen terpilih?',
      message: `Hapus permanen ${selectedItems.length} item terpilih? Data tidak dapat dipulihkan.`,
      confirmLabel: 'Hapus permanen',
    })) return;

    setBusy(true);
    setError('');
    const failedItems: Array<{ item: DisplayTrashItem; message: string }> = [];
    let deletedCount = 0;
    try {
      for (const item of selectedItems) {
        try {
          if ('isLocal' in item) {
            await onDeleteLocal(item.id);
          } else {
            await request('/school/trash/' + encodeURIComponent(item.id), token, { method: 'DELETE' });
          }
          deletedCount += 1;
        } catch (reason) {
          failedItems.push({
            item,
            message: reason instanceof Error ? reason.message : 'Gagal dihapus.',
          });
        }
      }

      setSelectedKeys(new Set(failedItems.map(({ item }) => trashItemKey(item))));
      await loadItems();
      if (failedItems.length) {
        setError(`${deletedCount} item berhasil dihapus; ${failedItems.length} gagal: ${failedItems.map(({ item, message }) => `${item.summary} (${message})`).join('; ')}`);
      } else {
        onNotice(`${deletedCount} item berhasil dihapus permanen.`);
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Kotak sampah gagal diperbarui.';
      setError(deletedCount
        ? `${deletedCount} item berhasil dihapus, tetapi kotak sampah gagal diperbarui: ${message}`
        : message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel settings-trash-panel">
      {error && <p className="trash-error" role="alert">{error}</p>}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Pilih semua item sampah"
                  checked={allItemsSelected}
                  disabled={busy || !displayItems.length}
                  onChange={(event) => setSelectedKeys(
                    event.target.checked
                      ? new Set(displayItems.map(trashItemKey))
                      : new Set(),
                  )}
                />
              </th>
              <th>No</th>
              <th>Jenis data</th>
              <th>Ringkasan</th>
              <th>Dihapus</th>
              <th>Oleh</th>
              <th data-tooltip="Item dihapus permanen setelah 30 hari">Sisa hari</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody>
            {displayItems.map((item, index) => (
              <tr key={trashItemKey(item)}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Pilih ${item.summary}`}
                    checked={selectedKeys.has(trashItemKey(item))}
                    disabled={busy}
                    onChange={(event) => setSelectedKeys((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(trashItemKey(item));
                      else next.delete(trashItemKey(item));
                      return next;
                    })}
                  />
                </td>
                <td>{index + 1}</td>
                <td>{typeLabels[item.item_type] ?? item.item_type}</td>
                <td>{item.summary}</td>
                <td>{displayDate(item.deleted_at, timeZone)}</td>
                <td>{item.actor_name}</td>
                <td>{item.remaining_days}</td>
                <td className="trash-actions">
                  <button type="button" className="trash-icon-action restore" disabled={busy} aria-label={`Pulihkan ${item.summary}`} data-tooltip="Pulihkan" onClick={() => void restoreItem(item)}>
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11a9 9 0 1 1 2.64 6.36"/><path d="M3 4v7h7"/></svg>
                  </button>
                  <button type="button" className="trash-icon-action permanent-delete" disabled={busy} aria-label={`Hapus permanen ${item.summary}`} data-tooltip="Hapus permanen" onClick={() => void permanentlyDelete(item)}>
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="m5 7 1 13h12l1-13M9 7V4h6v3"/></svg>
                  </button>
                </td>
              </tr>
            ))}
            {!displayItems.length && <tr><td colSpan={8} className="empty">Kotak sampah kosong.</td></tr>}
          </tbody>
        </table>
      </div>
      {selectedItems.length > 0 && <div className="trash-selection-bar" role="toolbar" aria-label="Aksi item sampah terpilih">
        <span>{selectedItems.length} item dipilih</span>
        <button type="button" className="trash-selection-clear" disabled={busy} onClick={() => setSelectedKeys(new Set())}>
          Batal
        </button>
        <button type="button" className="trash-selection-delete" disabled={busy} onClick={() => void permanentlyDeleteSelected()}>
          Hapus terpilih
        </button>
      </div>}
    </section>
  );
}

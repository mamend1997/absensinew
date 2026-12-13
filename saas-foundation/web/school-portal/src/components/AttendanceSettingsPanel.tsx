import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ClockTimePicker from './ClockTimePicker';
import DatePicker from './DatePicker';
import SearchableDropdown from './SearchableDropdown';
import './AttendanceSettingsPanel.css';

export interface AttendanceMasterOption {
  id: string;
  name: string;
  detail?: string;
}

interface AttendanceTargetSnapshot extends AttendanceMasterOption {}

type StudentTarget = 'all' | 'classes' | 'students';
type TeacherTarget = 'all' | 'selected';
type TargetFilter = 'all' | 'students-all' | 'teachers-all' | 'classes' | 'students' | 'teachers';
type ScheduleStatusFilter = 'all' | 'active' | 'inactive';
type ModalMode = 'create' | 'edit' | 'view';

interface AttendanceSchedule {
  id: string;
  name: string;
  description: string;
  active: boolean;
  validDate: string;
  weekdays: number[];
  studentTargetEnabled: boolean;
  studentTarget: StudentTarget;
  classTargets: AttendanceTargetSnapshot[];
  studentTargets: AttendanceTargetSnapshot[];
  teacherTargetEnabled: boolean;
  teacherTarget: TeacherTarget;
  teacherTargets: AttendanceTargetSnapshot[];
  checkInTime: string;
  checkInTolerance: number;
  checkOutTime: string;
  checkOutTolerance: number;
}

interface ScheduleDraft {
  name: string;
  description: string;
  validDate: string;
  weekdays: number[];
  studentTargetEnabled: boolean;
  studentTarget: StudentTarget;
  classIds: string[];
  studentIds: string[];
  teacherTargetEnabled: boolean;
  teacherTarget: TeacherTarget;
  teacherIds: string[];
  checkInTime: string;
  checkInTolerance: number;
  checkOutTime: string;
  checkOutTolerance: number;
}

interface AttendanceSettingsPanelProps {
  schoolId: string;
  classes: AttendanceMasterOption[];
  students: AttendanceMasterOption[];
  teachers: AttendanceMasterOption[];
  onOpenDefaultSchedule: () => void;
  onOpenCustomSchedule: () => void;
  requestConfirmation: (dialog: { title: string; message: string; confirmLabel: string }) => Promise<boolean>;
}

const STORAGE_KEY_PREFIX = 'ruang_hadir_attendance_schedules';
const WEEKDAYS = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];

function emptyDraft(): ScheduleDraft {
  return {
    name: '',
    description: '',
    validDate: '',
    weekdays: [],
    studentTargetEnabled: true,
    studentTarget: 'all',
    classIds: [],
    studentIds: [],
    teacherTargetEnabled: true,
    teacherTarget: 'all',
    teacherIds: [],
    checkInTime: '',
    checkInTolerance: 0,
    checkOutTime: '',
    checkOutTolerance: 0,
  };
}

function readSchedules(storageKey: string): AttendanceSchedule[] {
  try {
    const stored = localStorage.getItem(storageKey);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.map((item) => ({
      ...item,
      studentTargetEnabled: item.studentTargetEnabled !== false,
      teacherTargetEnabled: item.teacherTargetEnabled !== false,
    })) as AttendanceSchedule[] : [];
  } catch {
    return [];
  }
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `attendance-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function mergeOptions(primary: AttendanceMasterOption[], fallback: AttendanceMasterOption[] = []) {
  const options = new Map<string, AttendanceMasterOption>();
  [...primary, ...fallback].forEach((option) => {
    if (option.id) options.set(option.id, option);
  });
  return [...options.values()].sort((left, right) => left.name.localeCompare(right.name, 'id'));
}

function formatDate(value: string): string {
  if (!value) return 'Belum ditentukan';
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('id-ID', { dateStyle: 'medium' });
}

function targetLabels(schedule: AttendanceSchedule): string[] {
  const studentLabel = schedule.studentTargetEnabled === false
    ? 'Peserta Didik: Nonaktif'
    : schedule.studentTarget === 'all'
    ? 'Seluruh Peserta Didik'
    : schedule.studentTarget === 'classes'
      ? `${schedule.classTargets.length} Kelas`
      : `${schedule.studentTargets.length} Peserta Didik`;
  const teacherLabel = schedule.teacherTargetEnabled === false
    ? 'Pegawai: Nonaktif'
    : schedule.teacherTarget === 'all'
    ? 'Seluruh Pegawai'
    : `${schedule.teacherTargets.length} Pegawai`;
  return [studentLabel, teacherLabel];
}

function targetMatches(schedule: AttendanceSchedule, filter: TargetFilter): boolean {
  switch (filter) {
    case 'students-all': return schedule.studentTargetEnabled !== false && schedule.studentTarget === 'all';
    case 'teachers-all': return schedule.teacherTargetEnabled !== false && schedule.teacherTarget === 'all';
    case 'classes': return schedule.studentTargetEnabled !== false && schedule.studentTarget === 'classes';
    case 'students': return schedule.studentTargetEnabled !== false && schedule.studentTarget === 'students';
    case 'teachers': return schedule.teacherTargetEnabled !== false && schedule.teacherTarget === 'selected';
    default: return true;
  }
}

function snapshotSelection(ids: string[], options: AttendanceMasterOption[], fallback: AttendanceTargetSnapshot[]) {
  const available = mergeOptions(options, fallback);
  return ids.flatMap((id) => {
    const option = available.find((item) => item.id === id);
    return option ? [{ id: option.id, name: option.name, detail: option.detail ?? '' }] : [];
  });
}

function draftFromSchedule(schedule: AttendanceSchedule): ScheduleDraft {
  return {
    name: schedule.name,
    description: schedule.description,
    validDate: schedule.validDate,
    weekdays: schedule.weekdays,
    studentTargetEnabled: schedule.studentTargetEnabled ?? true,
    studentTarget: schedule.studentTarget,
    classIds: schedule.classTargets.map((item) => item.id),
    studentIds: schedule.studentTargets.map((item) => item.id),
    teacherTargetEnabled: schedule.teacherTargetEnabled ?? true,
    teacherTarget: schedule.teacherTarget,
    teacherIds: schedule.teacherTargets.map((item) => item.id),
    checkInTime: schedule.checkInTime,
    checkInTolerance: schedule.checkInTolerance,
    checkOutTime: schedule.checkOutTime,
    checkOutTolerance: schedule.checkOutTolerance,
  };
}

function Icon({ kind }: { kind: 'search' | 'filter' | 'add' | 'view' | 'edit' | 'delete' | 'close' }) {
  const paths: Record<typeof kind, string> = {
    search: 'm20 20-4.4-4.4M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
    filter: 'M4 7h9m4 0h3M4 17h3m4 0h9M13 4v6M7 14v6',
    add: 'M12 5v14M5 12h14',
    view: 'M2.5 12s3.2-6 9.5-6 9.5 6 9.5 6-3.2 6-9.5 6-9.5-6-9.5-6Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    edit: 'm14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z',
    delete: 'M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3',
    close: 'M6 6l12 12M18 6 6 18',
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={paths[kind]} /></svg>;
}

function OptionPicker({
  title,
  searchLabel,
  emptyMessage,
  options,
  selectedIds,
  disabled,
  onApply,
  countUnit,
}: {
  title: string;
  searchLabel: string;
  emptyMessage: string;
  options: AttendanceMasterOption[];
  selectedIds: string[];
  disabled: boolean;
  onApply: (ids: string[]) => void;
  countUnit: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [pendingIds, setPendingIds] = useState<string[]>(selectedIds);
  const [position, setPosition] = useState({ left: 12, top: 12, width: 420, maxHeight: 420 });
  const filteredOptions = options.filter((option) =>
    `${option.name} ${option.detail ?? ''}`.toLocaleLowerCase('id').includes(query.toLocaleLowerCase('id')),
  );
  const allSelected = options.length > 0 && options.every((option) => pendingIds.includes(option.id));

  useLayoutEffect(() => {
    if (!open) return;
    function updatePosition() {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(440, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const placeBelow = spaceBelow >= 360 || spaceBelow >= spaceAbove;
      const maxHeight = Math.max(240, Math.min(440, placeBelow ? spaceBelow : spaceAbove));
      const top = placeBelow
        ? Math.min(rect.bottom + 8, window.innerHeight - maxHeight - 12)
        : Math.max(12, rect.top - maxHeight - 8);
      setPosition({ left, top, width, maxHeight });
    }
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    function closeEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeEscape);
    };
  }, [open]);

  function openPicker() {
    setPendingIds(selectedIds);
    setQuery('');
    setOpen(true);
  }

  function togglePending(id: string) {
    setPendingIds((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id]);
  }

  return (
    <div className="attendance-option-picker">
      <div className="attendance-option-picker-summary">
        <span>{selectedIds.length ? `${selectedIds.length} ${countUnit} dipilih` : `Belum memilih ${countUnit}`}</span>
        <button ref={triggerRef} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} onClick={() => { if (open) setOpen(false); else openPicker(); }}>
          {selectedIds.length ? 'Ubah pilihan' : `Pilih ${countUnit}`}
        </button>
      </div>
      {open && createPortal(
        <div
          ref={popoverRef}
          className="attendance-option-popover"
          role="dialog"
          aria-label={title}
          style={{
            left: position.left,
            top: position.top,
            width: position.width,
            maxHeight: position.maxHeight,
          }}
        >
          <header><strong>{title}</strong><span>{pendingIds.length} dipilih</span></header>
          <label className="attendance-option-search">
            <span className="sr-only">{searchLabel}</span>
            <input type="search" autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder={searchLabel} />
          </label>
          <label className="attendance-option-select-all">
            <input type="checkbox" checked={allSelected} onChange={(event) => setPendingIds(event.target.checked ? options.map((option) => option.id) : [])} />
            <span>Pilih semua</span><small>{options.length} total</small>
          </label>
          <div className="attendance-option-list">
            {!options.length && <p className="muted attendance-option-empty">{emptyMessage}</p>}
            {!!options.length && !filteredOptions.length && <p className="muted attendance-option-empty">Tidak ada data yang cocok.</p>}
            {filteredOptions.map((option) => (
              <label className="attendance-option" key={option.id}>
                <input type="checkbox" checked={pendingIds.includes(option.id)} onChange={() => togglePending(option.id)} />
                <span><strong>{option.name}</strong>{option.detail && <small>{option.detail}</small>}</span>
              </label>
            ))}
          </div>
          <footer className="attendance-option-actions">
            <button type="button" className="button secondary small" onClick={() => setOpen(false)}>Batal</button>
            <button type="button" className="button primary small" onClick={() => { onApply(pendingIds); setOpen(false); }}>Terapkan</button>
          </footer>
        </div>,
        document.body,
      )}
    </div>
  );
}

export default function AttendanceSettingsPanel({ schoolId, classes, students, teachers, onOpenDefaultSchedule, onOpenCustomSchedule, requestConfirmation }: AttendanceSettingsPanelProps) {
  const storageKey = `${STORAGE_KEY_PREFIX}:${schoolId}`;
  const [schedules, setSchedules] = useState<AttendanceSchedule[]>(() => readSchedules(storageKey));
  const [search, setSearch] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>('all');
  const [targetFilter, setTargetFilter] = useState<TargetFilter>('all');
  const [modalMode, setModalMode] = useState<ModalMode | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ScheduleDraft>(emptyDraft);
  const [modalError, setModalError] = useState('');
  const [storageError, setStorageError] = useState('');

  const editingSchedule = schedules.find((schedule) => schedule.id === editingId);
  const classOptions = mergeOptions(classes, editingSchedule?.classTargets);
  const studentOptions = mergeOptions(students, editingSchedule?.studentTargets);
  const teacherOptions = mergeOptions(teachers, editingSchedule?.teacherTargets);
  const statistics = useMemo(() => ({
    total: schedules.length,
    active: schedules.filter((schedule) => schedule.active).length,
    inactive: schedules.filter((schedule) => !schedule.active).length,
  }), [schedules]);
  const visibleSchedules = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('id');
    return schedules.filter((schedule) => {
      const matchesSearch = !query || schedule.name.toLocaleLowerCase('id').includes(query);
      const matchesStatus = statusFilter === 'all' || (statusFilter === 'active' ? schedule.active : !schedule.active);
      return matchesSearch && matchesStatus && targetMatches(schedule, targetFilter);
    });
  }, [schedules, search, statusFilter, targetFilter]);

  function openCreate() {
    setEditingId(null);
    setDraft(emptyDraft());
    setModalError('');
    setModalMode('create');
  }

  function openExisting(schedule: AttendanceSchedule, mode: ModalMode) {
    setEditingId(schedule.id);
    setDraft(draftFromSchedule(schedule));
    setModalError('');
    setModalMode(mode);
  }

  function updateDraft<Key extends keyof ScheduleDraft>(key: Key, value: ScheduleDraft[Key]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function toggleWeekday(day: number) {
    setDraft((current) => ({
      ...current,
      weekdays: current.weekdays.includes(day)
        ? current.weekdays.filter((value) => value !== day)
        : [...current.weekdays, day].sort((left, right) => left - right),
    }));
  }

  function setTargetEnabled(target: 'students' | 'teachers', enabled: boolean) {
    setModalError('');
    setDraft((current) => target === 'students'
      ? {
        ...current,
        studentTargetEnabled: enabled,
        studentTarget: enabled ? current.studentTarget : 'all',
        classIds: enabled ? current.classIds : [],
        studentIds: enabled ? current.studentIds : [],
      }
      : {
        ...current,
        teacherTargetEnabled: enabled,
        teacherTarget: enabled ? current.teacherTarget : 'all',
        teacherIds: enabled ? current.teacherIds : [],
      });
  }

  function persistSchedule(active: boolean) {
    const name = draft.name.trim();
    if (!name) return setModalError('Nama Absensi wajib diisi.');
    if (!draft.validDate) return setModalError('Tanggal berlaku wajib dipilih.');
    if (!draft.weekdays.length) return setModalError('Pilih minimal satu hari pelaksanaan.');
    if (!draft.studentTargetEnabled && !draft.teacherTargetEnabled) return setModalError('Aktifkan minimal satu target.');
    if (draft.studentTargetEnabled && draft.studentTarget === 'classes' && !draft.classIds.length) return setModalError('Pilih minimal satu kelas.');
    if (draft.studentTargetEnabled && draft.studentTarget === 'students' && !draft.studentIds.length) return setModalError('Pilih minimal satu peserta didik.');
    if (draft.teacherTargetEnabled && draft.teacherTarget === 'selected' && !draft.teacherIds.length) return setModalError('Pilih minimal satu pegawai.');
    if (!draft.checkInTime || !draft.checkOutTime) return setModalError('Jam clock-in dan clock-out wajib diisi.');

    const schedule: AttendanceSchedule = {
      id: editingId ?? newId(),
      name,
      description: draft.description.trim(),
      active,
      validDate: draft.validDate,
      weekdays: [...draft.weekdays],
      studentTargetEnabled: draft.studentTargetEnabled,
      studentTarget: draft.studentTargetEnabled ? draft.studentTarget : 'all',
      classTargets: draft.studentTargetEnabled && draft.studentTarget === 'classes' ? snapshotSelection(draft.classIds, classes, editingSchedule?.classTargets ?? []) : [],
      studentTargets: draft.studentTargetEnabled && draft.studentTarget === 'students' ? snapshotSelection(draft.studentIds, students, editingSchedule?.studentTargets ?? []) : [],
      teacherTargetEnabled: draft.teacherTargetEnabled,
      teacherTarget: draft.teacherTargetEnabled ? draft.teacherTarget : 'all',
      teacherTargets: draft.teacherTargetEnabled && draft.teacherTarget === 'selected' ? snapshotSelection(draft.teacherIds, teachers, editingSchedule?.teacherTargets ?? []) : [],
      checkInTime: draft.checkInTime,
      checkInTolerance: Number(draft.checkInTolerance) || 0,
      checkOutTime: draft.checkOutTime,
      checkOutTolerance: Number(draft.checkOutTolerance) || 0,
    };
    const nextSchedules = editingId
      ? schedules.map((item) => item.id === editingId ? schedule : item)
      : [schedule, ...schedules];
    try {
      localStorage.setItem(storageKey, JSON.stringify(nextSchedules));
      setSchedules(nextSchedules);
      setStorageError('');
      setModalError('');
      setModalMode(null);
      setEditingId(null);
    } catch {
      setModalError('Jadwal tidak dapat disimpan di penyimpanan lokal perangkat ini.');
    }
  }

  async function deleteSchedule(schedule: AttendanceSchedule) {
    if (!await requestConfirmation({
      title: 'Hapus pengaturan absensi?',
      message: `Pengaturan "${schedule.name}" akan dihapus.`,
      confirmLabel: 'Hapus',
    })) return;
    const nextSchedules = schedules.filter((item) => item.id !== schedule.id);
    try {
      localStorage.setItem(storageKey, JSON.stringify(nextSchedules));
      setSchedules(nextSchedules);
      setStorageError('');
    } catch {
      setStorageError('Pengaturan absensi gagal dihapus dari penyimpanan lokal.');
    }
  }

  const canEdit = modalMode !== null && modalMode !== 'view';
  const summaryStudentTargets = !draft.studentTargetEnabled
    ? 'OFF · Nonaktif'
    : draft.studentTarget === 'all'
      ? 'ON · Seluruh Peserta Didik'
      : draft.studentTarget === 'classes'
        ? `ON · ${draft.classIds.length} kelas dipilih`
        : `ON · ${draft.studentIds.length} peserta didik dipilih`;
  const summaryTeacherTargets = !draft.teacherTargetEnabled
    ? 'OFF · Nonaktif'
    : draft.teacherTarget === 'all'
      ? 'ON · Seluruh Pegawai'
      : `ON · ${draft.teacherIds.length} pegawai dipilih`;
  return (
    <section className="attendance-schedule-page">
      <div className="attendance-stats-grid">
        <article className="attendance-stat-card total"><span className="attendance-stat-icon" aria-hidden="true">⚙</span><div><span>Total Pengaturan</span><strong>{statistics.total}</strong><small>Pengaturan absensi dibuat</small></div></article>
        <article className="attendance-stat-card active"><span className="attendance-stat-icon" aria-hidden="true">✓</span><div><span>Pengaturan Aktif</span><strong>{statistics.active}</strong><small>Sedang menerima absensi</small></div></article>
        <article className="attendance-stat-card inactive"><span className="attendance-stat-icon" aria-hidden="true">×</span><div><span>Tidak Aktif</span><strong>{statistics.inactive}</strong><small>Tidak menerima absensi</small></div></article>
      </div>

      <section className="panel attendance-list-panel">
        <div className="attendance-toolbar">
          <div className="attendance-toolbar-controls">
            <label className="attendance-search"><Icon kind="search" /><span className="sr-only">Cari nama pengaturan absensi</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Cari nama absensi" /></label>
            <button type="button" className={`button secondary attendance-filter-button${filterOpen ? ' is-active' : ''}`} aria-expanded={filterOpen} onClick={() => setFilterOpen((open) => !open)}><Icon kind="filter" />Filter</button>
          </div>
          <div className="attendance-toolbar-actions">
            <button type="button" className="button secondary attendance-operational-button" onClick={onOpenDefaultSchedule}>Jadwal default</button>
            <button type="button" className="button secondary attendance-operational-button" onClick={onOpenCustomSchedule}>Custom Jadwal</button>
            <button type="button" className="button primary attendance-add-button" onClick={openCreate}><Icon kind="add" />Tambah Jadwal</button>
          </div>
        </div>

        {filterOpen && <div className="attendance-filter-panel">
          <label>Status<SearchableDropdown value={statusFilter} options={[{value:'all',label:'Semua'}, {value:'active',label:'Aktif'}, {value:'inactive',label:'Nonaktif'}]} placeholder="Pilih status" searchPlaceholder="Cari status" ariaLabel="Pilih status" onChange={(value) => setStatusFilter(value as ScheduleStatusFilter)} /></label>
          <label>Target<SearchableDropdown value={targetFilter} options={[{value:'all',label:'Semua'}, {value:'students-all',label:'Seluruh Peserta Didik'}, {value:'teachers-all',label:'Seluruh Pegawai'}, {value:'classes',label:'Beberapa Kelas'}, {value:'students',label:'Peserta Didik Tertentu'}, {value:'teachers',label:'Pegawai Tertentu'}]} placeholder="Pilih target" searchPlaceholder="Cari target" ariaLabel="Pilih target" onChange={(value) => setTargetFilter(value as TargetFilter)} /></label>
        </div>}
        {storageError && <p className="alert error" role="alert">{storageError}</p>}

        <div className="table-scroll attendance-table-scroll"><table className="attendance-schedule-table"><thead><tr><th>No</th><th>Nama Absensi</th><th>Hari</th><th>Waktu Absen</th><th>Target</th><th>Status</th><th>Aksi</th></tr></thead><tbody>
          {visibleSchedules.map((schedule, index) => <tr key={schedule.id}>
            <td>{index + 1}</td>
            <td><strong>{schedule.name}</strong>{schedule.description && <small>{schedule.description}</small>}</td>
            <td>{schedule.weekdays.map((day) => WEEKDAYS[day]).filter(Boolean).join(', ')}</td>
            <td>{schedule.checkInTime} – {schedule.checkOutTime}</td>
            <td><div className="attendance-target-labels">{targetLabels(schedule).map((label) => <span key={label}>{label}</span>)}</div></td>
            <td><span className={`attendance-status ${schedule.active ? 'is-active' : 'is-inactive'}`}>{schedule.active ? 'Aktif' : 'Nonaktif'}</span></td>
            <td><div className="attendance-row-actions">
              <button type="button" className="button secondary small" aria-label={`Lihat ${schedule.name}`} data-tooltip="Lihat" onClick={() => openExisting(schedule, 'view')}><Icon kind="view" /></button>
              <button type="button" className="button secondary small" aria-label={`Edit ${schedule.name}`} data-tooltip="Edit" onClick={() => openExisting(schedule, 'edit')}><Icon kind="edit" /></button>
              <button type="button" className="button danger small" aria-label={`Hapus ${schedule.name}`} data-tooltip="Hapus" onClick={() => void deleteSchedule(schedule)}><Icon kind="delete" /></button>
            </div></td>
          </tr>)}
          {!visibleSchedules.length && <tr><td className="empty" colSpan={7}>{schedules.length ? 'Tidak ada pengaturan yang cocok dengan pencarian atau filter.' : 'Belum ada pengaturan absensi. Tambahkan jadwal pertama.'}</td></tr>}
        </tbody></table></div>
      </section>

      {modalMode && createPortal(<div className="attendance-modal-backdrop" role="presentation">
        <section className="attendance-modal" role="dialog" aria-modal="true" aria-labelledby="attendance-modal-title">
          <header className="attendance-modal-header"><div><h2 id="attendance-modal-title">{modalMode === 'create' ? 'Tambah Jadwal' : modalMode === 'edit' ? 'Edit Jadwal' : 'Detail Jadwal'}</h2><p className="muted">Atur jadwal pelaksanaan absensi dan targetnya.</p></div><button type="button" className="button secondary small" aria-label="Tutup" onClick={() => setModalMode(null)}><Icon kind="close" /></button></header>
          <div className="attendance-modal-layout">
            <div className="attendance-modal-sections">
              <section className="attendance-modal-section"><h3>Informasi</h3><div className="attendance-form-grid"><label>Nama Absensi<input autoFocus required disabled={!canEdit} value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} maxLength={120} placeholder="Contoh: Absensi Pagi" /></label><label>Deskripsi<textarea disabled={!canEdit} rows={2} maxLength={500} value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} placeholder="Keterangan tambahan (opsional)" /></label></div></section>
              <section className="attendance-modal-section"><h3>Tanggal &amp; Hari Pelaksanaan</h3><label>Tanggal Berlaku Absensi<DatePicker required disabled={!canEdit} ariaLabel="Tanggal berlaku absensi" value={draft.validDate} onChange={(value) => updateDraft('validDate', value)} /></label><div className="attendance-weekday-list" role="group" aria-label="Hari pelaksanaan">{WEEKDAYS.map((day, index) => <label className={`attendance-weekday${draft.weekdays.includes(index) ? ' is-selected' : ''}`} key={day}><input type="checkbox" disabled={!canEdit} checked={draft.weekdays.includes(index)} onChange={() => toggleWeekday(index)} />{day}</label>)}</div></section>
              <section className="attendance-modal-section"><h3>Target</h3>
                <div className={`attendance-target-block${draft.studentTargetEnabled ? '' : ' is-disabled'}`}>
                  <div className="attendance-target-block-header"><h4>Target Peserta Didik</h4><label className="attendance-target-toggle"><span>{draft.studentTargetEnabled ? 'ON' : 'OFF'}</span><input type="checkbox" role="switch" aria-label="Aktifkan target peserta didik" checked={draft.studentTargetEnabled} disabled={!canEdit} onChange={(event) => setTargetEnabled('students', event.target.checked)} /><span className="attendance-switch-track" aria-hidden="true" /></label></div>
                  <fieldset disabled={!canEdit || !draft.studentTargetEnabled} className="attendance-target-fieldset"><legend>Jenis target</legend><div className="attendance-target-choice-grid">{([['all', 'Seluruh Peserta Didik'], ['classes', 'Beberapa Kelas'], ['students', 'Peserta Didik Tertentu']] as const).map(([value, label]) => <label className={`attendance-target-choice${draft.studentTarget === value ? ' is-selected' : ''}`} key={value}><input type="radio" name="attendance-student-target" value={value} checked={draft.studentTarget === value} onChange={() => updateDraft('studentTarget', value)} /><span>{label}</span></label>)}</div></fieldset>
                  {draft.studentTargetEnabled && draft.studentTarget === 'classes' && <OptionPicker title="Pilih kelas" searchLabel="Cari kelas" emptyMessage="Data kelas belum tersedia. Periksa Master Data Kelas atau koneksi." options={classOptions} selectedIds={draft.classIds} disabled={!canEdit} countUnit="kelas" onApply={(ids) => updateDraft('classIds', ids)} />}
                  {draft.studentTargetEnabled && draft.studentTarget === 'students' && <OptionPicker title="Pilih peserta didik" searchLabel="Cari nama atau kelas" emptyMessage="Data peserta didik belum tersedia. Periksa Data Siswa atau koneksi." options={studentOptions} selectedIds={draft.studentIds} disabled={!canEdit} countUnit="peserta didik" onApply={(ids) => updateDraft('studentIds', ids)} />}
                </div>
                <div className={`attendance-target-block${draft.teacherTargetEnabled ? '' : ' is-disabled'}`}>
                  <div className="attendance-target-block-header"><h4>Target Pegawai</h4><label className="attendance-target-toggle"><span>{draft.teacherTargetEnabled ? 'ON' : 'OFF'}</span><input type="checkbox" role="switch" aria-label="Aktifkan target pegawai" checked={draft.teacherTargetEnabled} disabled={!canEdit} onChange={(event) => setTargetEnabled('teachers', event.target.checked)} /><span className="attendance-switch-track" aria-hidden="true" /></label></div>
                  <fieldset disabled={!canEdit || !draft.teacherTargetEnabled} className="attendance-target-fieldset"><legend>Jenis target</legend><div className="attendance-target-choice-grid two">{([['all', 'Seluruh Pegawai'], ['selected', 'Pegawai Tertentu']] as const).map(([value, label]) => <label className={`attendance-target-choice${draft.teacherTarget === value ? ' is-selected' : ''}`} key={value}><input type="radio" name="attendance-teacher-target" value={value} checked={draft.teacherTarget === value} onChange={() => updateDraft('teacherTarget', value)} /><span>{label}</span></label>)}</div></fieldset>
                  {draft.teacherTargetEnabled && draft.teacherTarget === 'selected' && <OptionPicker title="Pilih pegawai" searchLabel="Cari nama, jabatan, atau no WA" emptyMessage="Data pegawai belum tersedia atau akun ini tidak memiliki izin melihat Data Pegawai." options={teacherOptions} selectedIds={draft.teacherIds} disabled={!canEdit} countUnit="pegawai" onApply={(ids) => updateDraft('teacherIds', ids)} />}
                </div>
              </section>
              <section className="attendance-modal-section"><h3>Waktu &amp; Kehadiran</h3><div className="attendance-time-grid"><fieldset disabled={!canEdit}><legend>Absen Masuk</legend><label>Jam Clock-in<ClockTimePicker required ariaLabel="Jam Clock-in" value={draft.checkInTime} onChange={(value) => updateDraft('checkInTime', value)} /></label><label>Toleransi Clock-in (menit)<input type="number" min={0} max={180} value={draft.checkInTolerance} onChange={(event) => updateDraft('checkInTolerance', Number(event.target.value))} /></label></fieldset><fieldset disabled={!canEdit}><legend>Absen Pulang</legend><label>Jam Clock-out<ClockTimePicker required ariaLabel="Jam Clock-out" value={draft.checkOutTime} onChange={(value) => updateDraft('checkOutTime', value)} /></label><label>Toleransi Clock-out (menit)<input type="number" min={0} max={180} value={draft.checkOutTolerance} onChange={(event) => updateDraft('checkOutTolerance', Number(event.target.value))} /></label></fieldset></div></section>
            </div>
            <aside className="attendance-config-summary"><h3>Ringkasan Konfigurasi</h3><dl><div><dt>Nama</dt><dd>{draft.name.trim() || '—'}</dd></div><div><dt>Hari</dt><dd>{draft.weekdays.map((day) => WEEKDAYS[day]).join(', ') || '—'}</dd></div><div><dt>Tanggal Berlaku</dt><dd>{formatDate(draft.validDate)}</dd></div><div><dt>Peserta Didik</dt><dd>{summaryStudentTargets}</dd></div><div><dt>Pegawai</dt><dd>{summaryTeacherTargets}</dd></div><div><dt>Absen Masuk</dt><dd>{draft.checkInTime || '—'} · Toleransi {draft.checkInTolerance} menit</dd></div><div><dt>Absen Pulang</dt><dd>{draft.checkOutTime || '—'} · Toleransi {draft.checkOutTolerance} menit</dd></div></dl></aside>
          </div>
          {modalError && <p className="alert error attendance-modal-error" role="alert">{modalError}</p>}
          <footer className="attendance-modal-footer"><span className={`attendance-status ${editingSchedule?.active ? 'is-active' : 'is-inactive'}`}>{editingSchedule ? (editingSchedule.active ? 'Status: Aktif' : 'Status: Nonaktif') : 'Jadwal baru belum disimpan'}</span><div>{modalMode === 'view' ? <button type="button" className="button secondary" onClick={() => setModalMode(null)}>Tutup</button> : <><button type="button" className="button secondary" onClick={() => setModalMode(null)}>Batal</button><button type="button" className="button secondary" onClick={() => persistSchedule(false)}>Simpan sebagai Nonaktif</button><button type="button" className="button primary" onClick={() => persistSchedule(true)}>Simpan &amp; Aktifkan</button></>}</div></footer>
        </section>
      </div>, document.body)}
    </section>
  );
}

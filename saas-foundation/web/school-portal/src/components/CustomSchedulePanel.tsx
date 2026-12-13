import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import ClockTimePicker from './ClockTimePicker';
import DateRangePicker from './DateRangePicker';
import SearchableDropdown from './SearchableDropdown';
import TablePagination, { TABLE_PAGE_SIZE } from './TablePagination';
import './AttendanceSettingsPanel.css';

export interface CustomScheduleMasterOption {
  id: string;
  name: string;
  detail?: string;
  member_ids?: string[];
}

export interface CustomScheduleParticipant {
  id: string;
  full_name: string;
  participant_code?: string;
  classroom_id: string;
  classroom_name?: string;
  is_active?: boolean | number | string;
}

export interface CustomEventAttendanceRow {
  participant_id: string;
  participant_code: string;
  participant_name: string;
  classroom_name: string;
  attendance_date: string;
  client_timestamp_utc: string;
  scan_method: 'SCAN_QR' | 'MANUAL_INPUT';
}

type CustomTarget = 'school' | 'classes' | 'extracurricular';
type ModalMode = 'create' | 'edit' | 'view';

interface CustomEvent {
  id: string;
  name: string;
  description: string;
  active: boolean;
  startDate: string;
  endDate: string;
  weekdays: number[];
  target: CustomTarget;
  classTargets: CustomScheduleMasterOption[];
  extracurricularTargets: CustomScheduleMasterOption[];
  requiredCheckOut: boolean;
  checkInTime: string;
  checkInTolerance: number;
  checkOutTime: string;
  checkOutTolerance: number;
}

interface CustomEventDraft {
  name: string;
  description: string;
  startDate: string;
  endDate: string;
  weekdays: number[];
  target: CustomTarget;
  classIds: string[];
  extracurricularIds: string[];
  requiredCheckOut: boolean;
  checkInTime: string;
  checkInTolerance: number;
  checkOutTime: string;
  checkOutTolerance: number;
}

interface CustomSchedulePanelProps {
  schoolId: string;
  classes: CustomScheduleMasterOption[];
  extracurriculars: CustomScheduleMasterOption[];
  participants: CustomScheduleParticipant[];
  timeZone: string;
  loadEventAttendance: (eventId: string, from: string, to: string) => Promise<CustomEventAttendanceRow[]>;
  onBack: () => void;
  requestConfirmation: (dialog: { title: string; message: string; confirmLabel: string }) => Promise<boolean>;
}

const WEEKDAYS = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
const STORAGE_KEY_PREFIX = 'ruang_hadir_custom_events';

function emptyDraft(): CustomEventDraft {
  return {
    name: '',
    description: '',
    startDate: '',
    endDate: '',
    weekdays: [],
    target: 'school',
    classIds: [],
    extracurricularIds: [],
    requiredCheckOut: true,
    checkInTime: '',
    checkInTolerance: 0,
    checkOutTime: '',
    checkOutTolerance: 0,
  };
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `custom-event-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function readEvents(storageKey: string): CustomEvent[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(parsed) ? parsed as CustomEvent[] : [];
  } catch {
    return [];
  }
}

function formatDate(value: string): string {
  if (!value) return 'Belum ditentukan';
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('id-ID', { dateStyle: 'medium' });
}

function dateInTimeZone(timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function scheduledDates(event: CustomEvent, from: string, to: string, today: string) {
  if (!event.startDate || !event.endDate || !event.weekdays.length) return [];
  const start = from > event.startDate ? from : event.startDate;
  let end = to < event.endDate ? to : event.endDate;
  if (end > today) end = today;
  if (start > end) return [];

  const current = new Date(`${start}T00:00:00Z`);
  const endTime = Date.parse(`${end}T00:00:00Z`);
  const dates: string[] = [];
  while (current.getTime() <= endTime) {
    const date = current.toISOString().slice(0, 10);
    if (event.weekdays.includes((current.getUTCDay() + 6) % 7)) dates.push(date);
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

function formatMatrixDate(value: string) {
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${value}T12:00:00Z`));
}

function formatClock(value: string, timeZone: string) {
  const normalized = value.trim().replace(' ', 'T');
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit', timeZone }).format(date);
}

function formatRange(startDate: string, endDate: string): string {
  return `${formatDate(startDate)} – ${formatDate(endDate)}`;
}

function targetLabel(event: CustomEvent): string {
  if (event.target === 'classes') return `${event.classTargets.length} kelas`;
  if (event.target === 'extracurricular') return `${event.extracurricularTargets.length} ekstrakurikuler`;
  return 'Seluruh Sekolah';
}

function nextSchedule(event: CustomEvent): string {
  if (!event.startDate || !event.endDate || !event.weekdays.length) return 'Belum ada jadwal hari ini';
  const today = new Date();
  const todayIndex = (today.getDay() + 6) % 7;
  const start = new Date(`${event.startDate}T12:00:00`);
  const end = new Date(`${event.endDate}T12:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || today < start || today > end) {
    return 'Di luar periode jadwal';
  }
  if (event.weekdays.includes(todayIndex)) return 'Hari ini';
  const nextIndex = [...event.weekdays].sort((left, right) => left - right)
    .find((day) => day > todayIndex) ?? event.weekdays[0];
  return `Berikutnya: ${WEEKDAYS[nextIndex]}`;
}

function snapshotSelection(ids: string[], options: CustomScheduleMasterOption[]): CustomScheduleMasterOption[] {
  const available = new Map(options.map((option) => [option.id, option]));
  return ids.flatMap((id) => {
    const option = available.get(id);
    return option ? [{ id: option.id, name: option.name, detail: option.detail ?? '' }] : [];
  });
}

function draftFromEvent(event: CustomEvent): CustomEventDraft {
  return {
    name: event.name,
    description: event.description,
    startDate: event.startDate,
    endDate: event.endDate,
    weekdays: event.weekdays,
    target: event.target,
    classIds: event.classTargets.map((item) => item.id),
    extracurricularIds: event.extracurricularTargets.map((item) => item.id),
    requiredCheckOut: event.requiredCheckOut,
    checkInTime: event.checkInTime,
    checkInTolerance: event.checkInTolerance,
    checkOutTime: event.checkOutTime,
    checkOutTolerance: event.checkOutTolerance,
  };
}

function Icon({ kind }: { kind: 'search' | 'filter' | 'add' | 'view' | 'edit' | 'delete' | 'close' | 'chart' }) {
  const paths: Record<typeof kind, string> = {
    search: 'm20 20-4.4-4.4M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
    filter: 'M4 7h9m4 0h3M4 17h3m4 0h9M13 4v6M7 14v6',
    add: 'M12 5v14M5 12h14',
    view: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6ZM12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z',
    edit: 'M14 5l5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z',
    delete: 'M5 7h14M9 7V4h6v3m-8 0 1 13h8l1-13',
    close: 'M6 6l12 12M18 6 6 18',
    chart: 'M5 20V10m7 10V4m7 16v-7',
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={paths[kind]} /></svg>;
}

interface SelectionPickerProps {
  title: string;
  triggerLabel: string;
  options: CustomScheduleMasterOption[];
  selectedIds: string[];
  disabled?: boolean;
  onApply: (ids: string[]) => void;
  onRemove?: (id: string) => void;
  showChips?: boolean;
  countUnit?: string;
}

function SelectionPicker({ title, triggerLabel, options, selectedIds, disabled, onApply, onRemove, showChips, countUnit = 'kelas' }: SelectionPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pendingIds, setPendingIds] = useState<string[]>(selectedIds);
  const selectedOptions = options.filter((option) => selectedIds.includes(option.id));
  const filteredOptions = options.filter((option) => `${option.name} ${option.detail ?? ''}`.toLocaleLowerCase('id').includes(query.trim().toLocaleLowerCase('id')));

  function openPicker() {
    setPendingIds(selectedIds);
    setQuery('');
    setOpen(true);
  }

  function togglePending(id: string) {
    setPendingIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }

  return <div className="custom-event-selection">
    <div className="custom-event-selection-heading"><div><strong>{title}</strong><span className="custom-event-count-badge">{selectedIds.length} {countUnit}</span></div><button type="button" className="button secondary small" disabled={disabled} onClick={openPicker}>+ {triggerLabel}</button></div>
    {showChips && selectedOptions.length > 0 && <div className="custom-event-chips">{selectedOptions.map((option) => <span key={option.id}>{option.name}<button type="button" aria-label={`Hapus ${option.name}`} disabled={disabled} onClick={() => onRemove?.(option.id)}>×</button></span>)}</div>}
    {open && <div className="custom-event-picker" role="dialog" aria-label={title}>
      <label className="custom-event-picker-search"><span className="sr-only">Cari kelas...</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Cari kelas..." /></label>
      <label className="custom-event-picker-select-all"><input type="checkbox" checked={options.length > 0 && pendingIds.length === options.length} onChange={(event) => setPendingIds(event.target.checked ? options.map((option) => option.id) : [])} /><span>Pilih semua</span><small>{options.length} total</small></label>
      <div className="custom-event-picker-list">{filteredOptions.map((option) => <label key={option.id}><input type="checkbox" checked={pendingIds.includes(option.id)} onChange={() => togglePending(option.id)} /><span>{option.name}</span>{option.detail && <small>{option.detail}</small>}</label>)}</div>
      {!filteredOptions.length && <p className="muted">Tidak ada data yang cocok.</p>}
      <div className="custom-event-picker-actions"><button type="button" className="button secondary" onClick={() => setOpen(false)}>Batal</button><button type="button" className="button primary" onClick={() => { onApply(pendingIds); setOpen(false); }}>Terapkan</button></div>
    </div>}
  </div>;
}

export default function CustomSchedulePanel({
  schoolId,
  classes,
  extracurriculars,
  participants,
  timeZone,
  loadEventAttendance,
  onBack,
  requestConfirmation,
}: CustomSchedulePanelProps) {
  const storageKey = `${STORAGE_KEY_PREFIX}_${schoolId}`;
  const [events, setEvents] = useState<CustomEvent[]>(() => readEvents(storageKey));
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [filterOpen, setFilterOpen] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CustomEventDraft>(emptyDraft);
  const [modalError, setModalError] = useState('');
  const [statisticsEvent, setStatisticsEvent] = useState<CustomEvent | null>(null);
  const [statisticsRange, setStatisticsRange] = useState({ from: '', to: '' });
  const [statisticsAttendance, setStatisticsAttendance] = useState<CustomEventAttendanceRow[]>([]);
  const [statisticsLoading, setStatisticsLoading] = useState(false);
  const [statisticsError, setStatisticsError] = useState('');
  const [statisticsSearch, setStatisticsSearch] = useState('');
  const [statisticsPage, setStatisticsPage] = useState(1);

  useEffect(() => {
    if (!statisticsEvent) return;
    const { from, to } = statisticsRange;
    if (!from || !to) {
      setStatisticsLoading(false);
      return;
    }
    const rangeDays = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
    if (from > to || rangeDays > 366) {
      setStatisticsAttendance([]);
      setStatisticsLoading(false);
      setStatisticsError(from > to
        ? 'Tanggal awal tidak boleh melewati tanggal akhir.'
        : 'Rentang statistik maksimal 367 hari. Pilih rentang tanggal yang lebih pendek.');
      return;
    }
    let active = true;
    setStatisticsLoading(true);
    setStatisticsError('');
    loadEventAttendance(statisticsEvent.id, from, to)
      .then((rows) => {
        if (active) setStatisticsAttendance(rows);
      })
      .catch((reason: unknown) => {
        if (active) {
          setStatisticsAttendance([]);
          setStatisticsError(reason instanceof Error
            ? reason.message
            : 'Statistik event tidak dapat dimuat.');
        }
      })
      .finally(() => {
        if (active) setStatisticsLoading(false);
      });
    return () => { active = false; };
  }, [loadEventAttendance, statisticsEvent, statisticsRange]);

  const visibleEvents = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('id');
    return events.filter((event) => {
      const matchesSearch = !query || event.name.toLocaleLowerCase('id').includes(query);
      const matchesStatus = statusFilter === 'all' || (statusFilter === 'active' ? event.active : !event.active);
      return matchesSearch && matchesStatus;
    });
  }, [events, search, statusFilter]);

  const statistics = useMemo(() => ({
    total: events.length,
    active: events.filter((event) => event.active).length,
    inactive: events.filter((event) => !event.active).length,
  }), [events]);
  const today = dateInTimeZone(timeZone);
  const eventTargetParticipants = useMemo(() => {
    if (!statisticsEvent) return [];
    const activeParticipants = participants.filter((participant) =>
      participant.is_active !== false &&
      participant.is_active !== 0 &&
      participant.is_active !== '0');
    if (statisticsEvent.target === 'classes') {
      const classIds = new Set(statisticsEvent.classTargets.map((item) => String(item.id)));
      return activeParticipants.filter((participant) => classIds.has(String(participant.classroom_id)));
    }
    if (statisticsEvent.target === 'extracurricular') {
      const extracurricularIds = new Set(statisticsEvent.extracurricularTargets.map((item) => String(item.id)));
      const memberIds = new Set(extracurriculars
        .filter((item) => extracurricularIds.has(String(item.id)))
        .flatMap((item) => item.member_ids ?? [])
        .map(String));
      return activeParticipants.filter((participant) => memberIds.has(String(participant.id)));
    }
    return activeParticipants;
  }, [extracurriculars, participants, statisticsEvent]);
  const statisticsDates = useMemo(() => statisticsEvent && statisticsRange.from && statisticsRange.to
    ? scheduledDates(statisticsEvent, statisticsRange.from, statisticsRange.to, today).reverse()
    : [], [statisticsEvent, statisticsRange, today]);
  const attendanceDateSet = useMemo(() => new Set(statisticsDates), [statisticsDates]);
  const eventAttendanceRows = useMemo(() => statisticsAttendance.filter((row) =>
    attendanceDateSet.has(String(row.attendance_date).slice(0, 10))), [attendanceDateSet, statisticsAttendance]);
  const eventTargetIds = useMemo(() => new Set(eventTargetParticipants.map((participant) => String(participant.id))),
    [eventTargetParticipants]);
  const countedAttendanceRows = eventAttendanceRows.filter((row) =>
    eventTargetIds.has(String(row.participant_id)));
  const expectedAttendanceCount = eventTargetIds.size * statisticsDates.length;
  const attendanceRate = expectedAttendanceCount
    ? Math.min(100, Math.round(countedAttendanceRows.length / expectedAttendanceCount * 100))
    : 0;
  const statisticsParticipants = useMemo(() => {
    const rows = new Map(eventTargetParticipants.map((participant) => [String(participant.id), participant]));
    for (const attendance of eventAttendanceRows) {
      const id = String(attendance.participant_id);
      if (!rows.has(id)) {
        rows.set(id, {
          id,
          full_name: attendance.participant_name,
          participant_code: attendance.participant_code,
          classroom_id: '',
          classroom_name: attendance.classroom_name,
        });
      }
    }
    const query = statisticsSearch.trim().toLocaleLowerCase('id');
    return [...rows.values()]
      .filter((participant) => !query || [
        participant.full_name,
        participant.participant_code,
        participant.classroom_name,
      ].some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query)))
      .sort((left, right) => left.full_name.localeCompare(right.full_name, 'id'));
  }, [eventAttendanceRows, eventTargetParticipants, statisticsSearch]);
  const statisticsPageCount = Math.max(1, Math.ceil(statisticsParticipants.length / TABLE_PAGE_SIZE));
  const visibleStatisticsParticipants = statisticsParticipants.slice(
    (Math.min(statisticsPage, statisticsPageCount) - 1) * TABLE_PAGE_SIZE,
    Math.min(statisticsPage, statisticsPageCount) * TABLE_PAGE_SIZE,
  );
  const attendanceByParticipantDate = useMemo(() => new Map(
    eventAttendanceRows.map((row) => [`${row.participant_id}:${String(row.attendance_date).slice(0, 10)}`, row]),
  ), [eventAttendanceRows]);

  function openStatistics(event: CustomEvent) {
    setStatisticsEvent(event);
    setStatisticsRange({
      from: event.startDate || today,
      to: event.endDate || today,
    });
    setStatisticsAttendance([]);
    setStatisticsError('');
    setStatisticsSearch('');
    setStatisticsPage(1);
  }

  function closeStatistics() {
    setStatisticsEvent(null);
    setStatisticsAttendance([]);
    setStatisticsError('');
  }

  function openCreate() {
    setEditingId(null);
    setDraft(emptyDraft());
    setModalError('');
    setModalMode('create');
  }

  function openExisting(event: CustomEvent, mode: ModalMode) {
    setEditingId(event.id);
    setDraft(draftFromEvent(event));
    setModalError('');
    setModalMode(mode);
  }

  function updateDraft<Key extends keyof CustomEventDraft>(key: Key, value: CustomEventDraft[Key]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function toggleWeekday(day: number) {
    setDraft((current) => ({
      ...current,
      weekdays: current.weekdays.includes(day)
        ? current.weekdays.filter((item) => item !== day)
        : [...current.weekdays, day].sort((left, right) => left - right),
    }));
  }

  function persistEvent(active: boolean) {
    if (!draft.name.trim()) {
      setModalError('Nama event wajib diisi.');
      return;
    }
    if (!draft.startDate || !draft.endDate || draft.endDate < draft.startDate) {
      setModalError('Periode tanggal wajib valid.');
      return;
    }
    if (!draft.weekdays.length) {
      setModalError('Pilih minimal satu hari pelaksanaan.');
      return;
    }
    if (!draft.checkInTime || (draft.requiredCheckOut && !draft.checkOutTime)) {
      setModalError('Waktu absensi wajib dilengkapi.');
      return;
    }
    const nextEvent: CustomEvent = {
      id: editingId ?? newId(),
      name: draft.name.trim(),
      description: draft.description.trim(),
      active,
      startDate: draft.startDate,
      endDate: draft.endDate,
      weekdays: draft.weekdays,
      target: draft.target,
      classTargets: snapshotSelection(draft.classIds, classes),
      extracurricularTargets: snapshotSelection(draft.extracurricularIds, extracurriculars),
      requiredCheckOut: draft.requiredCheckOut,
      checkInTime: draft.checkInTime,
      checkInTolerance: draft.checkInTolerance,
      checkOutTime: draft.requiredCheckOut ? draft.checkOutTime : '',
      checkOutTolerance: draft.requiredCheckOut ? draft.checkOutTolerance : 0,
    };
    const nextEvents = editingId
      ? events.map((event) => event.id === editingId ? nextEvent : event)
      : [...events, nextEvent];
    localStorage.setItem(storageKey, JSON.stringify(nextEvents));
    setEvents(nextEvents);
    setModalMode(null);
  }

  async function deleteEvent(event: CustomEvent) {
    if (!await requestConfirmation({
      title: 'Hapus event absensi?',
      message: `Event "${event.name}" akan dihapus.`,
      confirmLabel: 'Hapus',
    })) return;
    const nextEvents = events.filter((item) => item.id !== event.id);
    localStorage.setItem(storageKey, JSON.stringify(nextEvents));
    setEvents(nextEvents);
  }

  const canEdit = modalMode !== 'view';
  const selectedClasses = snapshotSelection(draft.classIds, classes);
  const selectedExtracurriculars = snapshotSelection(draft.extracurricularIds, extracurriculars);

  return (
    <div className="attendance-schedule-page custom-event-page">
      <div className="heading-actions custom-event-back-actions"><button type="button" className="button secondary" onClick={onBack}>Kembali ke Pengaturan Absensi</button></div>
      <div className="attendance-stats-grid">
        <article className="attendance-stat-card total"><span className="attendance-stat-icon">⚙</span><div><span>Total Event</span><strong>{statistics.total}</strong><small>Event absensi dibuat</small></div></article>
        <article className="attendance-stat-card active"><span className="attendance-stat-icon">✓</span><div><span>Event Aktif</span><strong>{statistics.active}</strong><small>Event sedang menerima absensi</small></div></article>
        <article className="attendance-stat-card inactive"><span className="attendance-stat-icon">×</span><div><span>Tidak Aktif</span><strong>{statistics.inactive}</strong><small>Event belum menerima absensi</small></div></article>
      </div>

      <section className="panel attendance-list-panel custom-event-list-panel">
        <div className="attendance-toolbar">
          <div className="attendance-toolbar-controls">
            <label className="attendance-search"><Icon kind="search" /><span className="sr-only">Cari nama event</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Cari nama event" /></label>
            <button type="button" className={`button secondary attendance-filter-button${filterOpen ? ' is-active' : ''}`} aria-expanded={filterOpen} onClick={() => setFilterOpen((open) => !open)}><Icon kind="filter" />Filter</button>
          </div>
          <button type="button" className="button primary attendance-add-button" onClick={openCreate}><Icon kind="add" />Tambah Event</button>
        </div>
        {filterOpen && <div className="attendance-filter-panel"><label>Status<SearchableDropdown value={statusFilter} options={[{value:'all',label:'Semua'}, {value:'active',label:'Aktif'}, {value:'inactive',label:'Tidak Aktif'}]} placeholder="Pilih status" searchPlaceholder="Cari status" ariaLabel="Pilih status" onChange={(value) => setStatusFilter(value as 'all' | 'active' | 'inactive')} /></label></div>}

        <div className="custom-event-cards">
          {visibleEvents.map((event) => <article className="custom-event-card" key={event.id}>
            <div className="custom-event-main"><div className="custom-event-title"><span className="custom-event-icon">⚙</span><div><h2>{event.name}</h2><span className={`attendance-status ${event.active ? 'is-active' : 'is-inactive'}`}>{event.active ? 'Aktif' : 'Tidak Aktif'}</span></div></div><p>{formatRange(event.startDate, event.endDate)}</p><p>{event.weekdays.map((day) => WEEKDAYS[day]).join(', ')}</p><p>Target: {targetLabel(event)}</p></div>
            <div className="custom-event-schedule"><span>Jadwal hari ini / berikutnya</span><strong>{nextSchedule(event)}</strong><small>Clock-in {event.checkInTime || '—'} · Toleransi {event.checkInTolerance} menit</small><small>{event.requiredCheckOut ? `Clock-out ${event.checkOutTime || '—'} · Toleransi ${event.checkOutTolerance} menit` : 'Clock-out tidak wajib'}</small></div>
            <div className="custom-event-rate"><span>Persentase rata-rata hadir</span><strong>0%</strong><small>Belum ada data kehadiran</small><div className="custom-event-actions"><button type="button" className="button secondary small" aria-label={`Lihat ${event.name}`} onClick={() => openExisting(event, 'view')}><Icon kind="view" /></button><button type="button" className="button secondary small" aria-label={`Edit ${event.name}`} onClick={() => openExisting(event, 'edit')}><Icon kind="edit" /></button><button type="button" className="button secondary small" aria-label={`Statistik ${event.name}`} onClick={() => openStatistics(event)}><Icon kind="chart" /></button><button type="button" className="button danger small" aria-label={`Hapus ${event.name}`} onClick={() => void deleteEvent(event)}><Icon kind="delete" /></button></div></div>
          </article>)}
          {!visibleEvents.length && <div className="custom-event-empty">Belum ada event. Tambahkan event pertama.</div>}
        </div>
      </section>

      {statisticsEvent && createPortal(<div className="attendance-modal-backdrop custom-event-statistics-backdrop" role="presentation">
        <section className="attendance-modal custom-event-statistics-modal" role="dialog" aria-modal="true" aria-labelledby="custom-event-statistics-title">
          <header className="attendance-modal-header">
            <div>
              <h2 id="custom-event-statistics-title">Statistik Kehadiran Event</h2>
              <p className="muted">{statisticsEvent.name}</p>
            </div>
            <button type="button" className="button secondary small" aria-label="Tutup statistik" onClick={closeStatistics}><Icon kind="close" /></button>
          </header>
          <div className="custom-event-statistics-content">
            <div className="custom-event-statistics-filters">
              <label>Rentang tanggal
                <DateRangePicker
                  ariaLabel="Rentang tanggal statistik event"
                  startDate={statisticsRange.from}
                  endDate={statisticsRange.to}
                  onChange={(from, to) => {
                    setStatisticsRange({ from, to });
                    setStatisticsPage(1);
                  }}
                />
              </label>
              <label className="attendance-search"><Icon kind="search" /><span className="sr-only">Cari peserta</span><input type="search" value={statisticsSearch} onChange={(event) => { setStatisticsSearch(event.target.value); setStatisticsPage(1); }} placeholder="Cari nama, kode, atau kelas" /></label>
            </div>
            {statisticsLoading ? <div className="custom-event-statistics-message" role="status">Memuat statistik event...</div>
              : statisticsError ? <div className="alert error custom-event-statistics-error" role="alert">{statisticsError}</div>
                : <>
                  <div className="custom-event-statistics-summary">
                    <article><span>Peserta sasaran</span><strong>{eventTargetParticipants.length}</strong></article>
                    <article><span>Hari terlaksana</span><strong>{statisticsDates.length}</strong></article>
                    <article><span>Total hadir</span><strong>{eventAttendanceRows.length}</strong></article>
                    <article><span>Persentase kehadiran</span><strong>{attendanceRate}%</strong></article>
                  </div>
                  <div className="custom-event-statistics-table-wrap">
                    <table className="custom-event-statistics-table">
                      <thead><tr><th>Nama Peserta</th><th>Kelas</th>{statisticsDates.map((date) => <th key={date}>{formatMatrixDate(date)}</th>)}<th>Kehadiran</th></tr></thead>
                      <tbody>
                        {visibleStatisticsParticipants.map((participant) => {
                          const presentCount = statisticsDates.reduce((count, date) =>
                            count + (attendanceByParticipantDate.has(`${participant.id}:${date}`) ? 1 : 0), 0);
                          return <tr key={participant.id}>
                            <th scope="row"><span>{participant.full_name}</span><small>{participant.participant_code || '—'}</small></th>
                            <td>{participant.classroom_name || '—'}</td>
                            {statisticsDates.map((date) => {
                              const attendance = attendanceByParticipantDate.get(`${participant.id}:${date}`);
                              const statusText = attendance
                                ? `Hadir pukul ${formatClock(attendance.client_timestamp_utc, timeZone)} · ${attendance.scan_method === 'MANUAL_INPUT' ? 'Input manual' : 'Scan'}`
                                : 'Belum hadir';
                              return <td className="custom-event-statistics-status-cell" key={date}>
                                <span className={`event-matrix-status${attendance ? ' is-present' : ' is-absent'}`} data-tooltip={`${participant.full_name} · ${formatDate(date)} · ${statusText}`} tabIndex={0} role="img" aria-label={`${participant.full_name}, ${formatDate(date)}, ${statusText}`}>{attendance ? 'H' : '–'}</span>
                              </td>;
                            })}
                            <td><span className="custom-event-attendance-total">{presentCount}/{statisticsDates.length || 0}</span></td>
                          </tr>;
                        })}
                        {!visibleStatisticsParticipants.length && <tr><td className="custom-event-statistics-empty" colSpan={statisticsDates.length + 3}>Tidak ada data peserta pada rentang tanggal ini.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                  <TablePagination
                    page={Math.min(statisticsPage, statisticsPageCount)}
                    pageSize={TABLE_PAGE_SIZE}
                    total={statisticsParticipants.length}
                    itemLabel="peserta"
                    onPageChange={setStatisticsPage}
                  />
                </>}
          </div>
          <footer className="attendance-modal-footer"><span>Data khusus event ini · Tanggal terbaru ditampilkan lebih dahulu.</span><button type="button" className="button secondary" onClick={closeStatistics}>Tutup</button></footer>
        </section>
      </div>, document.body)}

      {modalMode && createPortal(<div className="attendance-modal-backdrop" role="presentation">
        <section className="attendance-modal custom-event-modal" role="dialog" aria-modal="true" aria-labelledby="custom-event-modal-title">
          <header className="attendance-modal-header"><div><h2 id="custom-event-modal-title">{modalMode === 'create' ? 'Tambah Event' : modalMode === 'edit' ? 'Edit Event' : 'Detail Event'}</h2><p className="muted">Atur periode, target, dan waktu pelaksanaan event.</p></div><button type="button" className="button secondary small" aria-label="Tutup" onClick={() => setModalMode(null)}><Icon kind="close" /></button></header>
          <div className="attendance-modal-layout custom-event-modal-layout">
            <div className="attendance-modal-sections">
              <section className="attendance-modal-section"><h3>Informasi Event</h3><div className="attendance-form-grid"><label>Nama Event<input autoFocus required disabled={!canEdit} value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} maxLength={120} placeholder="Contoh: Latihan Baris-Berbaris" /></label><label>Deskripsi<textarea disabled={!canEdit} rows={2} maxLength={500} value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} placeholder="Keterangan tambahan (opsional)" /></label></div></section>
              <section className="attendance-modal-section"><h3>Periode &amp; Jadwal</h3><div className="custom-event-date-grid"><label className="custom-event-date-range-field">Rentang Tanggal<DateRangePicker ariaLabel="Rentang tanggal event" startDate={draft.startDate} endDate={draft.endDate} disabled={!canEdit} onChange={(startDate, endDate) => { updateDraft('startDate', startDate); updateDraft('endDate', endDate); }} /></label></div><div className="attendance-weekday-list" role="group" aria-label="Hari pelaksanaan">{WEEKDAYS.map((day, index) => <label className={`attendance-weekday${draft.weekdays.includes(index) ? ' is-selected' : ''}`} key={day}><input type="checkbox" disabled={!canEdit} checked={draft.weekdays.includes(index)} onChange={() => toggleWeekday(index)} />{day}</label>)}</div></section>
              <section className="attendance-modal-section"><h3>Target Peserta</h3><div className="custom-event-target-grid"><label><input type="radio" name="custom-event-target" checked={draft.target === 'school'} disabled={!canEdit} onChange={() => updateDraft('target', 'school')} /><span>Seluruh Sekolah</span></label><label><input type="radio" name="custom-event-target" checked={draft.target === 'classes'} disabled={!canEdit} onChange={() => updateDraft('target', 'classes')} /><span>Beberapa Kelas</span></label><label><input type="radio" name="custom-event-target" checked={draft.target === 'extracurricular'} disabled={!canEdit} onChange={() => updateDraft('target', 'extracurricular')} /><span>Ekstrakurikuler</span></label></div>{draft.target === 'classes' && <SelectionPicker title="Kelas dipilih" triggerLabel="Tambah Kelas" options={classes} selectedIds={draft.classIds} disabled={!canEdit} showChips onApply={(ids) => updateDraft('classIds', ids)} onRemove={(id) => updateDraft('classIds', draft.classIds.filter((item) => item !== id))} />}{draft.target === 'extracurricular' && <SelectionPicker title="Ekstrakurikuler dipilih" triggerLabel="Tambah Ekstrakurikuler" options={extracurriculars} selectedIds={draft.extracurricularIds} disabled={!canEdit} showChips countUnit="ekskul" onApply={(ids) => updateDraft('extracurricularIds', ids)} onRemove={(id) => updateDraft('extracurricularIds', draft.extracurricularIds.filter((item) => item !== id))} />}</section>
              <section className="attendance-modal-section"><h3>Waktu &amp; Kehadiran</h3><button type="button" role="switch" aria-checked={draft.requiredCheckOut} disabled={!canEdit} className={`custom-event-checkout-toggle${draft.requiredCheckOut ? ' is-on' : ''}`} onClick={() => updateDraft('requiredCheckOut', !draft.requiredCheckOut)}><span className="custom-event-checkout-label">Wajib Clock-out</span><span className="custom-event-checkout-state">{draft.requiredCheckOut ? 'ON' : 'OFF'}</span><span className="custom-event-switch-track" aria-hidden="true"><span /></span></button><div className="attendance-time-grid"><fieldset disabled={!canEdit}><legend>Absen Masuk</legend><label>Waktu Mulai Absensi<ClockTimePicker required ariaLabel="Waktu Mulai Absensi" value={draft.checkInTime} onChange={(value) => updateDraft('checkInTime', value)} /></label><label>Toleransi Clock-in (menit)<input type="number" min={0} max={180} value={draft.checkInTolerance} onChange={(event) => updateDraft('checkInTolerance', Number(event.target.value))} /></label></fieldset><fieldset disabled={!canEdit || !draft.requiredCheckOut}><legend>Absen Pulang</legend><label>Jam Selesai Absensi<ClockTimePicker required={draft.requiredCheckOut} ariaLabel="Jam Selesai Absensi" value={draft.checkOutTime} onChange={(value) => updateDraft('checkOutTime', value)} /></label><label>Toleransi Absen Pulang (menit)<input type="number" min={0} max={180} value={draft.checkOutTolerance} onChange={(event) => updateDraft('checkOutTolerance', Number(event.target.value))} /></label></fieldset></div></section>
            </div>
            <aside className="attendance-config-summary"><h3>Ringkasan Konfigurasi</h3><dl><div><dt>Nama</dt><dd>{draft.name.trim() || '—'}</dd></div><div><dt>Periode</dt><dd>{formatRange(draft.startDate, draft.endDate)}</dd></div><div><dt>Hari</dt><dd>{draft.weekdays.map((day) => WEEKDAYS[day]).join(', ') || '—'}</dd></div><div><dt>Target</dt><dd>{draft.target === 'school' ? 'Seluruh Sekolah' : draft.target === 'classes' ? `${selectedClasses.length} kelas` : `${selectedExtracurriculars.length} ekstrakurikuler`}</dd></div><div><dt>Jam Mulai Absensi</dt><dd>{draft.checkInTime || '—'}</dd></div><div><dt>Batas Tepat Waktu</dt><dd>{draft.checkInTolerance} menit</dd></div><div><dt>Wajib Absen Pulang</dt><dd>{draft.requiredCheckOut ? 'Ya' : 'Tidak'}</dd></div><div><dt>Jam Selesai Absensi</dt><dd>{draft.requiredCheckOut ? draft.checkOutTime || '—' : 'Tidak wajib'}</dd></div><div><dt>Toleransi Absen Pulang</dt><dd>{draft.requiredCheckOut ? `${draft.checkOutTolerance} menit` : 'Tidak berlaku'}</dd></div><div><dt>Metode Absensi</dt><dd>Scan QR / barcode sesuai perangkat</dd></div></dl></aside>
          </div>
          {modalError && <p className="alert error attendance-modal-error" role="alert">{modalError}</p>}
          <footer className="attendance-modal-footer"><span>Isi Nama Event, periode, hari, dan waktu wajib sebelum menyimpan.</span><div>{modalMode === 'view' ? <button type="button" className="button secondary" onClick={() => setModalMode(null)}>Tutup</button> : <><button type="button" className="button secondary" onClick={() => setModalMode(null)}>Batal</button><button type="button" className="button secondary" onClick={() => persistEvent(false)}>Simpan sebagai Nonaktif</button><button type="button" className="button primary" onClick={() => persistEvent(true)}>Simpan &amp; Aktifkan</button></>}</div></footer>
        </section>
      </div>, document.body)}
    </div>
  );
}

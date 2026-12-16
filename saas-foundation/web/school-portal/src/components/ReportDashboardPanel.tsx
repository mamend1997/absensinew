import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import ClockTimePicker from './ClockTimePicker';
import DatePicker from './DatePicker';
import TablePagination, { TABLE_PAGE_SIZE } from './TablePagination';
import { isEarlyCheckout } from '../core/attendance.js';
import { formatDisplayName } from '../core/presentation';
import SearchableDropdown from './SearchableDropdown';
import './ReportDashboardPanel.css';

interface ReportRow {
  attendance_date: string;
  participant_id: string;
  participant_name: string;
  participant_code: string;
  classroom_name: string;
  check_in_at?: string | null;
  check_out_at?: string | null;
  checkout_diff_minutes?: number | null;
  check_out_event_type?: string | null;
  attendance_status?: string;
  late_minutes?: number;
  menit_terlambat?: number;
  note?: string | null;
}

interface PermissionReportRow {
  id: string;
  attendance_date: string;
  participant_id: string;
  permission_out_at: string;
  permission_in_at: string | null;
  duration_minutes?: number | null;
}

interface IndividualMonthData {
  attendance: ReportRow[];
  permissions: PermissionReportRow[];
}

interface EventDashboardContext {
  name: string;
  dates: string[];
  completedDates: string[];
  onExport: () => void;
}

interface ParticipantTarget {
  id: string;
  full_name: string;
  classroom_id: string;
  classroom_name?: string;
  participant_code?: string;
  is_active?: boolean | number | string;
}

interface ClassroomTarget {
  id: string;
  name: string;
}

export interface EmployeeTarget {
  id: string;
  display_name: string;
  position?: string;
  is_active?: boolean | number | string;
}

interface WeeklyScheduleTarget {
  weekday: number;
  is_working_day: boolean | number;
}

interface HolidayTarget {
  date: string;
  name: string;
}

interface ReportDashboardPanelProps {
  reportRows: ReportRow[];
  employeeReportRows: ReportRow[];
  permissionRows: PermissionReportRow[];
  participants: ParticipantTarget[];
  classrooms: ClassroomTarget[];
  employees: EmployeeTarget[];
  reportRangeFrom: string;
  reportRangeTo: string;
  today: string;
  timeZone: string;
  weeklySchedules: WeeklyScheduleTarget[];
  holidays: HolidayTarget[];
  canExport: boolean;
  canEdit: boolean;
  onRangeChange: (from: string, to: string) => void;
  onDownload: (options: AttendanceExportOptions) => void;
  onAddAttendance: (target?: 'participant' | 'employee') => void;
  onClearTargets: (targetIds: string[], personType: 'participant' | 'employee') => Promise<boolean>;
  onClearAttendanceEntries: (
    entries: Array<Pick<ReportRow, 'participant_id' | 'attendance_date'> & { person_type?: 'participant' | 'employee' }>,
    note?: string,
  ) => Promise<boolean>;
  onUpdateAttendance: (payload: AttendanceUpdatePayload) => Promise<void>;
  onApplyBulkAttendance: (payloads: AttendanceUpdatePayload[], undo?: boolean) => Promise<BulkAttendanceUpdateResult>;
  onLoadIndividualMonth: (
    from: string,
    to: string,
    personType: 'participant' | 'employee',
    personId: string,
  ) => Promise<IndividualMonthData>;
  eventMode?: EventDashboardContext;
}

export interface AttendanceUpdatePayload {
  participantId: string;
  attendanceDate: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  attendanceStatus?: 'default' | 'sakit' | 'izin';
  personType?: 'participant' | 'employee';
  note?: string;
  skipIfExists?: boolean;
}

export interface BulkAttendanceUpdateResult {
  succeeded: AttendanceUpdatePayload[];
  skipped: AttendanceUpdatePayload[];
  failures: string[];
}

export interface AttendanceExportOptions {
  tab: AnalysisTab;
  search: string;
  classroomIds: string[];
  from: string;
  to: string;
  employees?: EmployeeTarget[];
  employeeRows?: ReportRow[];
}

type AnalysisTab = 'participants' | 'teachers';
type StatusKey = 'hadir' | 'berlangsung' | 'tidak_sesuai' | 'terlambat' | 'pulang_cepat' | 'izin' | 'sakit' | 'alfa';

const STATUS_META: Record<StatusKey, { label: string; code: string; color: string }> = {
  hadir: { label: 'Hadir', code: 'H', color: '#315cf4' },
  berlangsung: { label: 'Berlangsung', code: 'H', color: '#8ec5ff' },
  tidak_sesuai: { label: 'Hadir tidak sesuai jadwal', code: 'HS', color: '#3b82f6' },
  terlambat: { label: 'Terlambat', code: 'H', color: '#f4c542' },
  pulang_cepat: { label: 'Pulang Cepat', code: 'H', color: '#ef4444' },
  izin: { label: 'Izin', code: 'I', color: '#06b6d4' },
  sakit: { label: 'Sakit', code: 'S', color: '#92400e' },
  alfa: { label: 'Alfa', code: 'A', color: '#df5a67' },
};

function isActive(value: boolean | number | string | undefined): boolean {
  return value !== false && value !== 0 && value !== '0';
}

function dateList(from: string, to: string): string[] {
  const start = new Date(`${from}T12:00:00`);
  const end = new Date(`${to}T12:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return [];
  const dates: string[] = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function monthLabel(value: string): string {
  const date = new Date(`${value}-01T12:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
}

function fullDateLabel(value: string): string {
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
}

function detailDateLabel(value: string): string {
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('id-ID', {
      weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
    });
}

function timeForInput(value: string | null | undefined, timeZone: string): string {
  if (!value) return '';
  const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

function timeLabel(value: string | null | undefined, timeZone: string): string {
  return timeForInput(value, timeZone) || '—';
}

function zonedDateTimeToIso(date: string, time: string, timeZone: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess))
      .map(({ type, value }) => [type, value]),
  );
  const localAsUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute),
  );
  return new Date(guess - (localAsUtc - guess)).toISOString();
}

function rangeLabel(from: string, to: string): string {
  return `${fullDateLabel(from)} - ${fullDateLabel(to)}`;
}

function monthTitle(value: string): string {
  const date = new Date(`${value}-01T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
}

function monthRange(value: string): [string, string] | null {
  if (!/^\d{4}-\d{2}$/.test(value)) return null;
  const [year, month] = value.split('-').map(Number);
  if (!year || month < 1 || month > 12) return null;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return [`${value}-01`, `${value}-${String(lastDay).padStart(2, '0')}`];
}

function minuteLabel(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const formatted = value.toLocaleString('id-ID', { maximumFractionDigits: 1 });
  return `${value > 0 ? '+' : ''}${formatted} menit`;
}

function shiftMonth(value: string, amount: number): string {
  const [year, month] = value.split('-').map(Number);
  if (!year || !month) return value;
  const next = new Date(Date.UTC(year, month - 1 + amount, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
}

function calendarDates(month: string): string[] {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return [];
  const first = new Date(Date.UTC(year, monthNumber - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(year, monthNumber - 1, 1 - offset));
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + index);
    return date.toISOString().slice(0, 10);
  });
}

interface CustomDateRangePickerProps {
  from: string;
  to: string;
  min: string;
  max: string;
  disabled?: boolean;
  onChange: (from: string, to: string) => void;
}

function CustomDateRangePicker({ from, to, min, max, disabled, onChange }: CustomDateRangePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draftStart, setDraftStart] = useState(from);
  const [draftEnd, setDraftEnd] = useState(to);
  const [firstMonth, setFirstMonth] = useState(from.slice(0, 7));
  const [position, setPosition] = useState({ left: 0, top: 0, width: 720 });
  const secondMonth = shiftMonth(firstMonth, 1);
  const previousMonth = shiftMonth(firstMonth, -1);
  const nextMonth = shiftMonth(firstMonth, 1);

  useLayoutEffect(() => {
    if (!open) return;
    const positionPopover = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!trigger || !popover) return;
      const width = Math.min(720, window.innerWidth - 32);
      const height = popover.offsetHeight;
      const left = Math.max(16, Math.min(trigger.left, window.innerWidth - width - 16));
      const below = trigger.bottom + 8;
      const top = below + height <= window.innerHeight - 10 || trigger.top < height + 18
        ? Math.min(below, window.innerHeight - height - 10)
        : trigger.top - height - 8;
      setPosition((current) => current.left === left && current.top === top && current.width === width
        ? current
        : { left, top, width });
    };
    positionPopover();
    window.addEventListener('resize', positionPopover);
    window.addEventListener('scroll', positionPopover, true);
    return () => {
      window.removeEventListener('resize', positionPopover);
      window.removeEventListener('scroll', positionPopover, true);
    };
  }, [firstMonth, open]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const closeEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', closeEscape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', closeEscape);
    };
  }, [open]);

  function selectDate(date: string) {
    if (draftStart !== draftEnd || date < draftStart) {
      setDraftStart(date);
      setDraftEnd(date);
      return;
    }
    setDraftEnd(date);
  }

  function renderMonthDays(month: string) {
    return calendarDates(month).map((date) => {
      const isOutsideMonth = date.slice(0, 7) !== month;
      const isInRange = date >= draftStart && date <= draftEnd;
      const isTooFar = draftStart === draftEnd && date > draftStart &&
        dateList(draftStart, date).length > 31;
      const isDisabled = date < min || date > max || isTooFar;
      return <button
        type="button"
        key={date}
        className={`${isOutsideMonth ? 'outside' : ''}${isInRange ? ' in-range' : ''}${date === draftStart ? ' range-start' : ''}${date === draftEnd ? ' range-end' : ''}`}
        disabled={isDisabled}
        aria-label={detailDateLabel(date)}
        aria-pressed={date === draftStart || date === draftEnd}
        onClick={() => selectDate(date)}
      >{Number(date.slice(-2))}</button>;
    });
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="report-bulk-date-trigger report-bulk-range-trigger"
        disabled={disabled}
        aria-label="Pilih rentang tanggal"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setDraftStart(from);
          setDraftEnd(to);
          setFirstMonth(from.slice(0, 7));
          setOpen((current) => !current);
        }}
      >
        <span>{rangeLabel(from, to)}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="16" rx="2"/><path d="M7.5 3v4M16.5 3v4M3.5 10h17"/></svg>
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          className="report-range-popover report-bulk-range-popover"
          role="dialog"
          aria-label="Pilih rentang tanggal"
          style={{ left: position.left, top: position.top, width: position.width }}
        >
          <div className="report-bulk-range-heading">
            <button type="button" aria-label="Bulan sebelumnya" disabled={previousMonth < min.slice(0, 7)} onClick={() => setFirstMonth(previousMonth)}>‹</button>
            <div><strong>{monthTitle(firstMonth)}</strong><strong>{monthTitle(secondMonth)}</strong></div>
            <button type="button" aria-label="Bulan berikutnya" disabled={nextMonth > max.slice(0, 7)} onClick={() => setFirstMonth(nextMonth)}>›</button>
          </div>
          <div className="report-range-calendars">
            {[firstMonth, secondMonth].map((month) => <div className="report-range-calendar" key={month}>
              <div className="report-range-weekdays">{['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((day) => <span className={day === 'Min' ? 'sunday' : ''} key={day}>{day}</span>)}</div>
              <div className="report-range-days">{renderMonthDays(month)}</div>
            </div>)}
          </div>
          <div className="report-range-footer">
            <strong>{rangeLabel(draftStart, draftEnd)}</strong>
            <div>
              <button type="button" className="button secondary" onClick={() => setOpen(false)}>Batal</button>
              <button type="button" className="button primary" disabled={!draftStart || !draftEnd} onClick={() => {
                onChange(draftStart, draftEnd);
                setOpen(false);
              }}>Pilih</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

function statusFromRow(row: ReportRow | undefined): StatusKey {
  if (!row) return 'alfa';
  const raw = String(row.attendance_status ?? '').toLocaleLowerCase('id');
  if (raw === 'izin' || raw === 'izin_keluar' || raw === 'izin_masuk') return 'izin';
  if (raw === 'sakit') return 'sakit';
  if (raw.includes('sakit')) return 'sakit';
  if (raw.includes('izin')) return 'izin';
  if (raw.includes('tidak_sesuai') || raw.includes('tidak sesuai')) return 'tidak_sesuai';
  if (isEarlyCheckout(row)) return 'pulang_cepat';
  if ((row.late_minutes ?? row.menit_terlambat ?? 0) > 0) return 'terlambat';
  if (row.check_in_at && !row.check_out_at) return 'berlangsung';
  if (row.check_in_at) return 'hadir';
  return 'alfa';
}

function matrixStatusFromRow(row: ReportRow | undefined): StatusKey {
  const status = statusFromRow(row);
  return status === 'pulang_cepat' &&
    (row?.late_minutes ?? row?.menit_terlambat ?? 0) > 0
    ? 'terlambat'
    : status;
}

function statusCode(row: ReportRow | undefined): string {
  if (!row) return '-';
  const status = matrixStatusFromRow(row);
  return status === 'terlambat' || status === 'pulang_cepat'
    ? 'H'
    : STATUS_META[status].code;
}

function statusLabel(row: ReportRow | undefined): string {
  if (!row) return '—';
  const status = matrixStatusFromRow(row);
  return status === 'berlangsung'
    ? 'Berlangsung'
    : status === 'terlambat'
    ? 'Terlambat'
    : status === 'pulang_cepat'
      ? 'Pulang Cepat'
      : status === 'tidak_sesuai'
        ? 'Hadir tidak sesuai jadwal'
        : STATUS_META[status].label;
}

function statusTooltip(row: ReportRow | undefined, timeZone: string): string {
  if (!row) return 'Belum ada absensi';
  const details = [
    timeLabel(row.check_in_at, timeZone) !== '—'
      ? `Clock-in ${timeLabel(row.check_in_at, timeZone)}`
      : '',
    timeLabel(row.check_out_at, timeZone) !== '—'
      ? `Clock-out ${timeLabel(row.check_out_at, timeZone)}`
      : '',
  ].filter(Boolean);
  return details.length ? `${statusLabel(row)} · ${details.join(' · ')}` : statusLabel(row);
}

function statusClass(row: ReportRow | undefined): string {
  return row ? `report-status-${matrixStatusFromRow(row)}` : 'report-status-empty';
}

function clockInDetailLabel(row: ReportRow | undefined): string {
  if (!row?.check_in_at) return '—';
  return (row.late_minutes ?? row.menit_terlambat ?? 0) > 0 ? 'Terlambat' : 'Tercatat';
}

function clockOutDetailLabel(row: ReportRow | undefined): string {
  if (!row?.check_out_at) return '—';
  return isEarlyCheckout(row) ? 'Pulang Cepat' : 'Tercatat';
}

function isPresentStatus(row: ReportRow | undefined): boolean {
  const status = statusFromRow(row);
  return status === 'hadir' || status === 'berlangsung' ||
    status === 'tidak_sesuai' || status === 'terlambat' ||
    status === 'pulang_cepat';
}

function dayHeader(value: string): string {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  const weekday = date.toLocaleDateString('id-ID', { weekday: 'short' });
  return `${weekday} ${Number(value.slice(-2))}`;
}

function targetActive(value: boolean | number | string | undefined): boolean {
  return isActive(value);
}

export default function ReportDashboardPanel({
  reportRows,
  employeeReportRows,
  permissionRows,
  participants,
  classrooms,
  employees,
  reportRangeFrom,
  reportRangeTo,
  today,
  timeZone,
  weeklySchedules,
  holidays,
  canExport,
  canEdit,
  onRangeChange,
  onDownload,
  onAddAttendance,
  onClearTargets,
  onClearAttendanceEntries,
  onUpdateAttendance,
  onApplyBulkAttendance,
  onLoadIndividualMonth,
  eventMode,
}: ReportDashboardPanelProps) {
  const isEventMode = Boolean(eventMode);
  const [tab, setTab] = useState<AnalysisTab>('participants');
  const [displayMode, setDisplayMode] = useState<'compact' | 'detail'>('compact');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [recapPage, setRecapPage] = useState(1);
  const [recapDateSort, setRecapDateSort] = useState<'desc' | 'asc'>('desc');
  const pageSize = TABLE_PAGE_SIZE;
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  const [selectedAttendanceRows, setSelectedAttendanceRows] = useState<Set<string>>(new Set());
  const [attendanceRowToDelete, setAttendanceRowToDelete] = useState<ReportRow | null>(null);
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false);
  const [recapPeriod, setRecapPeriod] = useState<'monthly' | 'daily' | 'range'>('monthly');
  const [recapMonth, setRecapMonth] = useState(reportRangeFrom.slice(0, 7));
  const [recapDate, setRecapDate] = useState(reportRangeFrom);
  const [monthPopoverOpen, setMonthPopoverOpen] = useState(false);
  const [monthDraftYear, setMonthDraftYear] = useState(Number(reportRangeFrom.slice(0, 4)));
  const [attendanceStatusFilter, setAttendanceStatusFilter] = useState<'all' | StatusKey>('all');
  const [collapsedRecapGroups, setCollapsedRecapGroups] = useState<Set<string>>(new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [collapsingGroups, setCollapsingGroups] = useState<Set<string>>(new Set());
  const [detailTarget, setDetailTarget] = useState<{
    id: string;
    name: string;
    group: string;
    code?: string;
    date: string;
  } | null>(null);
  const [detailEditMode, setDetailEditMode] = useState(false);
  const [detailCheckIn, setDetailCheckIn] = useState('');
  const [detailCheckOut, setDetailCheckOut] = useState('');
  const [detailNote, setDetailNote] = useState('');
  const [detailStatus, setDetailStatus] = useState<'default' | 'sakit' | 'izin'>('default');
  const [detailBusy, setDetailBusy] = useState(false);
  const [bulkClearBusy, setBulkClearBusy] = useState(false);
  const [bulkClearAttendanceBusy, setBulkClearAttendanceBusy] = useState(false);
  const [bulkStatusModalOpen, setBulkStatusModalOpen] = useState(false);
  const [bulkStatusTargetIds, setBulkStatusTargetIds] = useState<string[]>([]);
  const [bulkSelectMissingMode, setBulkSelectMissingMode] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<'sakit' | 'izin'>('sakit');
  const [bulkStatusDate, setBulkStatusDate] = useState(reportRangeFrom);
  const [bulkStatusDateTo, setBulkStatusDateTo] = useState(reportRangeFrom);
  const [bulkStatusOverwrite, setBulkStatusOverwrite] = useState(false);
  const [bulkStatusOverwriteConfirmed, setBulkStatusOverwriteConfirmed] = useState(false);
  const [bulkStatusNote, setBulkStatusNote] = useState('');
  const [bulkStatusError, setBulkStatusError] = useState('');
  const [bulkStatusBusy, setBulkStatusBusy] = useState(false);
  const [bulkUndoPayloads, setBulkUndoPayloads] = useState<AttendanceUpdatePayload[]>([]);
  const [bulkUndoBusy, setBulkUndoBusy] = useState(false);
  const [bulkUndoError, setBulkUndoError] = useState('');
  const [individualMonth, setIndividualMonth] = useState(today.slice(0, 7));
  const [individualPersonId, setIndividualPersonId] = useState('');
  const [individualMonthPopoverOpen, setIndividualMonthPopoverOpen] = useState(false);
  const [individualMonthDraftYear, setIndividualMonthDraftYear] = useState(Number(today.slice(0, 4)));
  const [individualMonthData, setIndividualMonthData] = useState<IndividualMonthData | null>(null);
  const [individualMonthBusy, setIndividualMonthBusy] = useState(false);
  const [individualMonthError, setIndividualMonthError] = useState('');
  const [classPopoverOpen, setClassPopoverOpen] = useState(false);
  const [classSearch, setClassSearch] = useState('');
  const [selectedClassroomIds, setSelectedClassroomIds] = useState<Set<string>>(new Set());
  const [allClassroomsSelected, setAllClassroomsSelected] = useState(true);
  const [rangePopoverOpen, setRangePopoverOpen] = useState(false);
  const [draftRangeStart, setDraftRangeStart] = useState(reportRangeFrom);
  const [draftRangeEnd, setDraftRangeEnd] = useState(reportRangeTo);
  const [rangeFirstMonth, setRangeFirstMonth] = useState(reportRangeFrom.slice(0, 7));
  const [barTooltip, setBarTooltip] = useState<{
    date: string;
    counts: Record<StatusKey, number>;
    total: number;
    x: number;
    y: number;
  } | null>(null);
  const [donutHover, setDonutHover] = useState<StatusKey | null>(null);
  const [donutTooltipPosition, setDonutTooltipPosition] = useState<{ x: number; y: number } | null>(null);
  const [matrixScrollableWidth, setMatrixScrollableWidth] = useState(0);
  const matrixScrollRef = useRef<HTMLDivElement>(null);
  const matrixScrollbarRef = useRef<HTMLDivElement>(null);
  const matrixPointerStartRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    scrollLeft: number;
  } | null>(null);
  const matrixWasDraggedRef = useRef(false);

  const dates = useMemo(() => eventMode?.dates ?? dateList(reportRangeFrom, reportRangeTo),
    [eventMode?.dates, reportRangeFrom, reportRangeTo]);
  const completedEventDateSet = useMemo(() => new Set(eventMode?.completedDates ?? []),
    [eventMode?.completedDates]);
  useEffect(() => {
    if (isEventMode) {
      setIndividualMonthData(null);
      setIndividualMonthError('');
      return;
    }
    if (!individualPersonId || !/^\d{4}-\d{2}$/.test(individualMonth)) {
      setIndividualMonthData(null);
      setIndividualMonthError('');
      return;
    }
    const [year, month] = individualMonth.split('-').map(Number);
    const from = `${individualMonth}-01`;
    const to = `${year}-${String(month).padStart(2, '0')}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;
    let active = true;
    setIndividualMonthBusy(true);
    setIndividualMonthError('');
    void onLoadIndividualMonth(from, to, tab === 'teachers' ? 'employee' : 'participant', individualPersonId)
      .then((result) => {
        if (active) setIndividualMonthData(result);
      })
      .catch((reason: unknown) => {
        if (active) {
          setIndividualMonthData(null);
          setIndividualMonthError(reason instanceof Error ? reason.message : 'Rekap individu gagal dimuat.');
        }
      })
      .finally(() => {
        if (active) setIndividualMonthBusy(false);
      });
    return () => { active = false; };
  }, [individualMonth, individualPersonId, isEventMode, onLoadIndividualMonth, tab]);
  useEffect(() => {
    const matrix = matrixScrollRef.current;
    const table = matrix?.querySelector('table');
    const scrollbar = matrixScrollbarRef.current;
    if (!matrix || !table || !scrollbar) return;

    const updateWidth = () => {
      setMatrixScrollableWidth(table.scrollWidth);
      scrollbar.scrollLeft = matrix.scrollLeft;
    };
    updateWidth();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateWidth);
    observer?.observe(matrix);
    observer?.observe(table);
    window.addEventListener('resize', updateWidth);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateWidth);
    };
  }, [dates.length, displayMode, reportRangeFrom, reportRangeTo, tab]);

  function dateIsHoliday(date: string): boolean {
    if (holidays.some((holiday) => holiday.date === date)) return true;
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const schedule = weeklySchedules.find((item) => Number(item.weekday) === weekday);
    if (schedule) return !Boolean(Number(schedule.is_working_day));
    return weekday === 0 || weekday === 6;
  }
  function reportDateIsHoliday(date: string): boolean {
    return !isEventMode && dateIsHoliday(date);
  }
  function dateDisabled(date: string): boolean {
    return date > today || dateIsHoliday(date);
  }
  const activeParticipants = useMemo(() => participants.filter((item) => targetActive(item.is_active)), [participants]);
  const activeEmployees = useMemo(() => employees.filter((item) => targetActive(item.is_active)), [employees]);
  const activeParticipantIds = useMemo(
    () => new Set(activeParticipants.map((item) => String(item.id))),
    [activeParticipants],
  );
  const activeEmployeeIds = useMemo(
    () => new Set(activeEmployees.map((item) => String(item.id))),
    [activeEmployees],
  );
  const selectedClassroomNames = useMemo(() => !allClassroomsSelected && selectedClassroomIds.size
    ? new Set(classrooms.filter((item) => selectedClassroomIds.has(item.id)).map((item) => item.name))
    : null, [classrooms, selectedClassroomIds]);
  const analysisParticipants = useMemo(() => activeParticipants.filter((item) =>
    allClassroomsSelected || selectedClassroomIds.has(item.classroom_id)),
  [activeParticipants, selectedClassroomIds, allClassroomsSelected]);
  const sourceEmployeeRows = employeeReportRows;
  const sourceRows = tab === 'participants' ? reportRows : sourceEmployeeRows;
  const periodRows = useMemo(() => sourceRows.filter((row) =>
    dates.includes(row.attendance_date) &&
    (tab === 'teachers' || allClassroomsSelected || selectedClassroomNames?.has(row.classroom_name))),
  [sourceRows, dates, selectedClassroomNames, allClassroomsSelected, tab]);
  const recapRows = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('id');
    const monthlyTotals = new Map<string, {
      attendanceCount: number;
      lateMinutes: number;
      checkoutDiffMinutes: number;
    }>();
    periodRows.forEach((row) => {
      const key = `${row.attendance_date.slice(0, 7)}:${row.participant_id}`;
      const totals = monthlyTotals.get(key) ?? {
        attendanceCount: 0,
        lateMinutes: 0,
        checkoutDiffMinutes: 0,
      };
      if (row.check_in_at) totals.attendanceCount += 1;
      totals.lateMinutes += Number(row.late_minutes ?? row.menit_terlambat) || 0;
      totals.checkoutDiffMinutes += Number(row.checkout_diff_minutes) || 0;
      monthlyTotals.set(key, totals);
    });
    return periodRows
      .filter((row) => !query || [row.participant_name, row.participant_code]
        .some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query)))
      .filter((row) => attendanceStatusFilter === 'all' ||
        statusFromRow(row) === attendanceStatusFilter)
      .sort((left, right) => {
        const dateOrder = left.attendance_date.localeCompare(right.attendance_date);
        if (dateOrder) return recapDateSort === 'desc' ? -dateOrder : dateOrder;
        return (tab === 'participants' ? left.classroom_name.localeCompare(right.classroom_name, 'id') : 0) ||
          left.participant_name.localeCompare(right.participant_name, 'id');
      })
      .map((row) => ({
        ...row,
        monthlyTotals: monthlyTotals.get(`${row.attendance_date.slice(0, 7)}:${row.participant_id}`) ?? {
          attendanceCount: 0,
          lateMinutes: 0,
          checkoutDiffMinutes: 0,
        },
      }));
  }, [periodRows, search, tab, attendanceStatusFilter, recapDateSort]);
  const recapPageCount = Math.max(1, Math.ceil(recapRows.length / pageSize));
  const currentRecapPage = Math.min(recapPage, recapPageCount);
  const visibleRecapRows = recapRows.slice(
    (currentRecapPage - 1) * pageSize,
    currentRecapPage * pageSize,
  );
  const recapGroupNumbers = new Map<string, number>();
  const visibleRecapRowNumbers = visibleRecapRows.map((row, index) => {
    if (tab !== 'participants') return (currentRecapPage - 1) * pageSize + index + 1;
    const groupKey = `${row.attendance_date}:${row.classroom_name || 'Tanpa kelas'}`;
    const number = (recapGroupNumbers.get(groupKey) ?? 0) + 1;
    recapGroupNumbers.set(groupKey, number);
    return number;
  });
  const todayParticipantRows = useMemo(() => reportRows.filter((row) => row.attendance_date === today), [reportRows, today]);
  const todayEmployeeRows = useMemo(() => employeeReportRows.filter((row) => row.attendance_date === today), [employeeReportRows, today]);
  const todayParticipantCheckInIds = useMemo(() => new Set(todayParticipantRows
    .filter((row) => row.check_in_at && activeParticipantIds.has(String(row.participant_id)))
    .map((row) => String(row.participant_id))), [todayParticipantRows, activeParticipantIds]);
  const todayParticipantCheckOutIds = useMemo(() => new Set(todayParticipantRows
    .filter((row) => row.check_out_at && activeParticipantIds.has(String(row.participant_id)))
    .map((row) => String(row.participant_id))), [todayParticipantRows, activeParticipantIds]);
  const todayEmployeeCheckInIds = useMemo(() => new Set(todayEmployeeRows
    .filter((row) => row.check_in_at && activeEmployeeIds.has(String(row.participant_id)))
    .map((row) => String(row.participant_id))), [todayEmployeeRows, activeEmployeeIds]);
  const todayEmployeeCheckOutIds = useMemo(() => new Set(todayEmployeeRows
    .filter((row) => row.check_out_at && activeEmployeeIds.has(String(row.participant_id)))
    .map((row) => String(row.participant_id))), [todayEmployeeRows, activeEmployeeIds]);
  const targetRows = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('id');
    if (tab === 'participants') {
      return analysisParticipants
        .filter((item) => !query || item.full_name.toLocaleLowerCase('id').includes(query))
        .map((item) => ({
          id: String(item.id),
          name: formatDisplayName(item.full_name),
          group: item.classroom_name || 'Tanpa kelas',
          code: item.participant_code,
        }));
    }
    return activeEmployees
      .filter((item) => !query || item.display_name.toLocaleLowerCase('id').includes(query))
      .map((item) => ({ id: String(item.id), name: formatDisplayName(item.display_name), group: item.position || 'Pegawai' }))
      .sort((left, right) => left.name.localeCompare(right.name, 'id'));
  }, [analysisParticipants, activeEmployees, search, tab]);

  const individualOptions = useMemo(() => tab === 'participants'
    ? participants.map((item) => ({
      value: String(item.id),
      label: `${formatDisplayName(item.full_name)}${item.classroom_name ? ` · ${item.classroom_name}` : ''}`,
    })).sort((left, right) => left.label.localeCompare(right.label, 'id'))
    : employees.filter((item) => /^(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(String(item.id)))
      .map((item) => ({
      value: String(item.id),
      label: `${formatDisplayName(item.display_name)}${item.position ? ` · ${item.position}` : ''}`,
    })).sort((left, right) => left.label.localeCompare(right.label, 'id')),
  [participants, employees, tab]);
  const individualDays = useMemo(() => {
    if (!individualMonthData || !/^\d{4}-\d{2}$/.test(individualMonth)) return [];
    const [year, month] = individualMonth.split('-').map(Number);
    const from = `${individualMonth}-01`;
    const to = `${year}-${String(month).padStart(2, '0')}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`;
    const rowsByDate = new Map(individualMonthData.attendance.map((row) => [row.attendance_date, row]));
    const permissionsByDate = new Map<string, PermissionReportRow[]>();
    individualMonthData.permissions.forEach((row) => {
      const current = permissionsByDate.get(row.attendance_date) ?? [];
      current.push(row);
      permissionsByDate.set(row.attendance_date, current);
    });
    return dateList(from, to).map((date) => {
      const row = rowsByDate.get(date);
      const permissions = permissionsByDate.get(date) ?? [];
      const status: StatusKey | 'izin_keluar' | 'libur' | 'belum_berjalan' = row
        ? statusFromRow(row)
        : permissions.length
          ? 'izin_keluar'
          : dateIsHoliday(date)
            ? 'libur'
            : date > today
              ? 'belum_berjalan'
              : 'alfa';
      return { date, row, permissions, status };
    });
  }, [individualMonth, individualMonthData, today, weeklySchedules, holidays]);
  const individualSummary = useMemo(() => {
    const attendanceRows = individualMonthData?.attendance ?? [];
    const permissionRowsForMonth = individualMonthData?.permissions ?? [];
    const presentRows = attendanceRows.filter((row) => Boolean(row.check_in_at));
    const lateRows = presentRows.filter((row) => Number(row.late_minutes ?? row.menit_terlambat) > 0);
    const earlyRows = presentRows.filter((row) => isEarlyCheckout(row));
    return {
      present: presentRows.length,
      onTime: presentRows.filter((row) => Number(row.late_minutes ?? row.menit_terlambat) <= 0).length,
      inProgress: presentRows.filter((row) =>
        !row.check_out_at && row.check_out_event_type !== 'permission_check_out').length,
      late: lateRows.length,
      lateMinutes: lateRows.reduce((total, row) => total + (Number(row.late_minutes ?? row.menit_terlambat) || 0), 0),
      early: earlyRows.length,
      earlyMinutes: earlyRows.reduce((total, row) => total + Math.abs(Number(row.checkout_diff_minutes) || 0), 0),
      permissionOut: permissionRowsForMonth.length,
      permissionIn: permissionRowsForMonth.filter((row) => Boolean(row.permission_in_at)).length,
      permissionCheckout: attendanceRows.filter((row) => row.check_out_event_type === 'permission_check_out').length,
      sick: attendanceRows.filter((row) => statusFromRow(row) === 'sakit').length,
      leave: attendanceRows.filter((row) => statusFromRow(row) === 'izin').length,
      absent: individualDays.filter((day) => day.status === 'alfa').length,
    };
  }, [individualDays, individualMonthData]);
  const eventIndividualRows = useMemo(() => dates.slice().reverse().map((date) => ({
    date,
    row: sourceRows.find((item) =>
      item.participant_id === individualPersonId && item.attendance_date === date),
  })), [dates, individualPersonId, sourceRows]);

  const bulkDates = useMemo(
    () => dateList(bulkStatusDate, bulkStatusDateTo),
    [bulkStatusDate, bulkStatusDateTo],
  );
  const effectiveBulkTargetIds = useMemo(() => {
    if (!bulkSelectMissingMode) return bulkStatusTargetIds;
    return targetRows.filter((target) => {
      const row = sourceRows.find((item) =>
        String(item.participant_id) === target.id &&
        item.attendance_date === bulkStatusDate);
      const hasPermission = permissionRows.some((item) =>
        String(item.participant_id) === target.id &&
        item.attendance_date === bulkStatusDate);
      return (!row || statusFromRow(row) === 'alfa') && !hasPermission;
    }).slice(0, 500).map((target) => target.id);
  }, [bulkSelectMissingMode, bulkStatusTargetIds, targetRows, sourceRows, bulkStatusDate, permissionRows]);
  const bulkStatusEntries = useMemo(() => effectiveBulkTargetIds.flatMap((targetId) =>
    bulkDates.map((date) => {
      const previousRow = sourceRows.find((row) =>
        String(row.participant_id) === targetId && row.attendance_date === date);
      const hasPermission = permissionRows.some((row) =>
        String(row.participant_id) === targetId && row.attendance_date === date);
      return {
        targetId,
        date,
        previousRow,
        exists: Boolean(previousRow) || hasPermission,
      };
    })),
  [effectiveBulkTargetIds, bulkDates, sourceRows, permissionRows]);
  const bulkConflictCount = bulkStatusEntries.filter((entry) => entry.exists).length;
  const bulkApplyEntries = bulkStatusEntries.filter((entry) => bulkStatusOverwrite || !entry.exists);

  const pageCount = Math.max(1, Math.ceil(targetRows.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const visibleTargets = targetRows.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const visibleGroups = useMemo(() => {
    if (tab === 'teachers') return [['Pegawai', visibleTargets]] as [string, typeof visibleTargets][];
    const groups = new Map<string, typeof visibleTargets>();
    visibleTargets.forEach((target) => {
      const existing = groups.get(target.group) ?? [];
      existing.push(target);
      groups.set(target.group, existing);
    });
    return [...groups.entries()];
  }, [tab, visibleTargets]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusKey, number> = {
      hadir: 0, berlangsung: 0, tidak_sesuai: 0, terlambat: 0,
      pulang_cepat: 0, izin: 0, sakit: 0, alfa: 0,
    };
    periodRows.forEach((row) => {
      const status = statusFromRow(row);
      if (status !== 'tidak_sesuai') counts[status] += 1;
    });
    return counts;
  }, [periodRows, tab]);

  const attendanceAverage = useMemo(() => {
    const targetCount = tab === 'participants' ? analysisParticipants.length : activeEmployees.length;
    const dateCount = eventMode ? eventMode.completedDates.length : dates.length;
    if (!targetCount || !dateCount) return 0;
    const presentIds = new Set(periodRows.filter((row) => row.check_in_at).map((row) => `${row.attendance_date}:${row.participant_id}`));
    return Math.round((presentIds.size / (targetCount * dateCount)) * 100);
  }, [analysisParticipants.length, activeEmployees.length, dates.length, eventMode, periodRows, tab]);

  const studentCheckInPercent = activeParticipants.length
    ? Math.round((todayParticipantCheckInIds.size / activeParticipants.length) * 100)
    : 0;
  const studentCheckOutPercent = activeParticipants.length
    ? Math.round((todayParticipantCheckOutIds.size / activeParticipants.length) * 100)
    : 0;
  const employeeCheckInPercent = activeEmployees.length
    ? Math.round((todayEmployeeCheckInIds.size / activeEmployees.length) * 100)
    : 0;
  const employeeCheckOutPercent = activeEmployees.length
    ? Math.round((todayEmployeeCheckOutIds.size / activeEmployees.length) * 100)
    : 0;

  const chartData = useMemo(() => dates.map((date) => {
    const rows = periodRows.filter((row) => row.attendance_date === date);
    const counts: Record<StatusKey, number> = {
      hadir: 0, berlangsung: 0, tidak_sesuai: 0, terlambat: 0,
      pulang_cepat: 0, izin: 0, sakit: 0, alfa: 0,
    };
    rows.forEach((row) => {
      const status = statusFromRow(row);
      if (status !== 'tidak_sesuai') counts[status] += 1;
    });
    const total = (['hadir', 'berlangsung', 'terlambat', 'pulang_cepat', 'izin', 'sakit', 'alfa'] as StatusKey[])
      .reduce((sum, key) => sum + counts[key], 0);
    return { date, counts, total };
  }), [dates, periodRows]);
  const activeChartKeys = ['hadir', 'berlangsung', 'terlambat', 'pulang_cepat', 'izin', 'sakit', 'alfa'] as StatusKey[];
  const totalStatusCount = activeChartKeys.reduce((sum, key) => sum + statusCounts[key], 0);
  const donutSegments = useMemo(() => {
    let offset = 0;
    return activeChartKeys.flatMap((key) => {
      const value = statusCounts[key];
      if (!value || !totalStatusCount) return [];
      const percent = (value / totalStatusCount) * 100;
      const segment = { key, value, percent, offset };
      offset += percent;
      return [segment];
    });
  }, [statusCounts, totalStatusCount]);
  const monthGroups = useMemo(() => {
    const groups = new Map<string, string[]>();
    dates.forEach((date) => {
      const month = date.slice(0, 7);
      const existing = groups.get(month) ?? [];
      existing.push(date);
      groups.set(month, existing);
    });
    return [...groups.entries()];
  }, [dates]);

  function changeTab(nextTab: AnalysisTab) {
    setTab(nextTab);
    setPage(1);
    setSelectedTargets(new Set());
    setSelectedAttendanceRows(new Set());
    setIndividualPersonId('');
    setIndividualMonthData(null);
  }

  function changeDisplayMode(value: string) {
    if (value !== 'compact' && value !== 'detail') return;
    setDisplayMode(value);
    setSelectedTargets(new Set());
    setSelectedAttendanceRows(new Set());
  }

  function toggleAllClassrooms() {
    setAllClassroomsSelected((current) => {
      if (current) {
        setSelectedClassroomIds(new Set());
        return false;
      }
      setSelectedClassroomIds(new Set());
      return true;
    });
  }

  function toggleClassroom(classroomId: string) {
    setAllClassroomsSelected((allCurrent) => {
      const current = allCurrent
        ? new Set(classrooms.map((item) => item.id))
        : selectedClassroomIds;
      const next = new Set(current);
      if (next.has(classroomId)) next.delete(classroomId);
      else next.add(classroomId);
      if (next.size === classrooms.length) {
        setSelectedClassroomIds(new Set());
        return true;
      }
      setSelectedClassroomIds(next);
      return false;
    });
  }

  function openRangePopover() {
    setDraftRangeStart(reportRangeFrom);
    setDraftRangeEnd(reportRangeTo);
    setRangeFirstMonth(reportRangeFrom.slice(0, 7));
    setRangePopoverOpen(true);
  }

  function selectRangeDate(date: string) {
    if (!draftRangeStart || draftRangeEnd !== draftRangeStart || date < draftRangeStart) {
      setDraftRangeStart(date);
      setDraftRangeEnd(date);
      return;
    }
    setDraftRangeEnd(date);
  }

  function applyRange() {
    if (!draftRangeStart || !draftRangeEnd) return;
    const from = draftRangeStart <= draftRangeEnd ? draftRangeStart : draftRangeEnd;
    const to = draftRangeStart <= draftRangeEnd ? draftRangeEnd : draftRangeStart;
    setRecapPeriod('range');
    setRecapDate(from);
    setRecapMonth(from.slice(0, 7));
    onRangeChange(from, to);
    setRangePopoverOpen(false);
  }

  function changeRecapPeriod(value: string) {
    if (value === 'monthly') {
      const month = recapMonth || reportRangeFrom.slice(0, 7);
      const range = monthRange(month);
      if (!range) return;
      setRecapPeriod('monthly');
      setRecapMonth(month);
      onRangeChange(range[0], range[1]);
      return;
    }
    if (value === 'daily') {
      const date = recapDate || reportRangeFrom;
      setRecapPeriod('daily');
      setRecapDate(date);
      onRangeChange(date, date);
      return;
    }
    setRecapPeriod('range');
  }

  function changeRecapMonth(value: string) {
    const range = monthRange(value);
    if (!range) return;
    setRecapMonth(value);
    setRecapPeriod('monthly');
    setMonthPopoverOpen(false);
    onRangeChange(range[0], range[1]);
  }

  function changeRecapDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
    setRecapDate(value);
    setRecapPeriod('daily');
    onRangeChange(value, value);
  }

  function cancelRange() {
    setDraftRangeStart(reportRangeFrom);
    setDraftRangeEnd(reportRangeTo);
    setRangePopoverOpen(false);
  }

  const selectedClassroomLabel = allClassroomsSelected
    ? 'Semua Kelas'
    : selectedClassroomIds.size === 1
      ? classrooms.find((item) => selectedClassroomIds.has(item.id))?.name ?? '1 Kelas'
      : `${selectedClassroomIds.size} Kelas`;
  const filteredClassrooms = classrooms.filter((item) =>
    item.name.toLocaleLowerCase('id').includes(classSearch.trim().toLocaleLowerCase('id')));
  const rangeSecondMonth = shiftMonth(rangeFirstMonth, 1);
  const rangeFirstDates = calendarDates(rangeFirstMonth);
  const rangeSecondDates = calendarDates(rangeSecondMonth);
  const rangeFrom = draftRangeStart <= draftRangeEnd ? draftRangeStart : draftRangeEnd;
  const rangeTo = draftRangeStart <= draftRangeEnd ? draftRangeEnd : draftRangeStart;
  const detailPermissionRows = useMemo(() => detailTarget
    ? permissionRows
      .filter((row) =>
        String(row.participant_id) === detailTarget.id &&
        row.attendance_date === detailTarget.date)
      .sort((left, right) => left.permission_out_at.localeCompare(right.permission_out_at))
    : [], [detailTarget, permissionRows]);
  const detailAttendanceRow = detailTarget
    ? rowFor(detailTarget.id, detailTarget.date)
    : undefined;

  useEffect(() => {
    setSelectedTargets(new Set());
  }, [reportRangeFrom, reportRangeTo, tab, search, page, selectedClassroomIds]);

  useEffect(() => {
    setRecapPage(1);
    setSelectedAttendanceRows(new Set());
    setRecapMonth(reportRangeFrom.slice(0, 7));
    setRecapDate(reportRangeFrom);
  }, [reportRangeFrom, reportRangeTo, selectedClassroomIds, search, tab]);

  useEffect(() => {
    if (!detailTarget && !attendanceRowToDelete) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    const shell = document.querySelector<HTMLElement>('.portal-shell');
    const content = document.querySelector<HTMLElement>('main.content');
    const shellOverflow = shell?.style.overflow;
    const contentOverflow = content?.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    if (shell) shell.style.overflow = 'hidden';
    if (content) content.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
      if (shell) shell.style.overflow = shellOverflow ?? '';
      if (content) content.style.overflow = contentOverflow ?? '';
    };
  }, [detailTarget, attendanceRowToDelete]);

  function rowFor(targetId: string, date: string): ReportRow | undefined {
    return periodRows.find((row) => String(row.participant_id) === targetId && row.attendance_date === date);
  }

  async function confirmAttendanceDelete() {
    if (!attendanceRowToDelete || deleteConfirmBusy) return;
    setDeleteConfirmBusy(true);
    try {
      const deleted = await onClearAttendanceEntries([{
        participant_id: String(attendanceRowToDelete.participant_id),
        attendance_date: attendanceRowToDelete.attendance_date,
        person_type: tab === 'teachers' ? 'employee' : 'participant',
      }]);
      if (!deleted) return;
      setAttendanceRowToDelete(null);
    } finally {
      setDeleteConfirmBusy(false);
    }
  }

  function toggleTarget(targetId: string) {
    setSelectedAttendanceRows(new Set());
    setSelectedTargets((current) => {
      const next = new Set(current);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      return next;
    });
  }

  function toggleGroup(groupTargets: typeof visibleTargets) {
    setSelectedAttendanceRows(new Set());
    setSelectedTargets((current) => {
      const next = new Set(current);
      const allSelected = groupTargets.every((item) => next.has(item.id));
      groupTargets.forEach((item) => {
        if (allSelected) next.delete(item.id);
        else next.add(item.id);
      });
      return next;
    });
  }

  function toggleRecapGroup(groupKey: string) {
    setCollapsedRecapGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  async function clearSelectedTargets() {
    if (!selectedTargets.size || bulkClearBusy) return;
    setBulkClearBusy(true);
    try {
      const cleared = await onClearTargets([...selectedTargets], tab === 'teachers' ? 'employee' : 'participant');
      if (cleared) setSelectedTargets(new Set());
    } finally {
      setBulkClearBusy(false);
    }
  }

  async function clearSelectedAttendanceRows() {
    if (!selectedAttendanceRows.size || bulkClearAttendanceBusy) return;
    const entries = recapRows
      .filter((row) => selectedAttendanceRows.has(`${row.attendance_date}:${row.participant_id}`))
      .map(({ participant_id, attendance_date }) => ({
        participant_id,
        attendance_date,
        person_type: tab === 'teachers' ? 'employee' as const : 'participant' as const,
      }));
    if (!entries.length) return;
    setBulkClearAttendanceBusy(true);
    try {
      const cleared = await onClearAttendanceEntries(entries);
      if (cleared) setSelectedAttendanceRows(new Set());
    } finally {
      setBulkClearAttendanceBusy(false);
    }
  }

  function openBulkStatus() {
    const targetIds = selectedTargets.size
      ? [...selectedTargets]
      : [...new Set([...selectedAttendanceRows].map((key) => key.slice(key.indexOf(':') + 1)))];
    if (!targetIds.length) return;
    const selectedDate = selectedTargets.size
      ? reportRangeFrom
      : [...selectedAttendanceRows][0]?.slice(0, 10) ?? reportRangeFrom;
    setBulkStatusTargetIds(targetIds);
    setBulkSelectMissingMode(false);
    setBulkStatusDate(selectedDate);
    setBulkStatusDateTo(selectedDate);
    setBulkStatus('sakit');
    setBulkStatusOverwrite(false);
    setBulkStatusOverwriteConfirmed(false);
    setBulkStatusNote('');
    setBulkStatusError('');
    setBulkStatusModalOpen(true);
  }

  function openMissingBulkStatus() {
    const selectedDate = today >= reportRangeFrom && today <= reportRangeTo
      ? today
      : reportRangeFrom;
    setBulkStatusTargetIds([]);
    setBulkSelectMissingMode(true);
    setBulkStatusDate(selectedDate);
    setBulkStatusDateTo(selectedDate);
    setBulkStatus('sakit');
    setBulkStatusOverwrite(false);
    setBulkStatusOverwriteConfirmed(false);
    setBulkStatusNote('');
    setBulkStatusError('');
    setBulkStatusModalOpen(true);
  }

  async function applyBulkStatus() {
    if (!effectiveBulkTargetIds.length || bulkStatusBusy) {
      setBulkStatusError('Tidak ada orang yang memenuhi pilihan untuk tanggal tersebut.');
      return;
    }
    if (bulkStatusDate > bulkStatusDateTo || !bulkDates.length || bulkDates.length > 31) {
      setBulkStatusError('Pilih tanggal selesai yang sama atau setelah tanggal mulai. Rentang dibatasi maksimal 31 hari.');
      return;
    }
    if (bulkStatusEntries.length > 500) {
      setBulkStatusError('Perubahan dibatasi maksimal 500 catatan sekaligus. Kurangi jumlah orang atau rentang tanggal.');
      return;
    }
    if (!bulkApplyEntries.length) {
      setBulkStatusError('Semua catatan pada pilihan ini sudah memiliki absensi. Aktifkan opsi ganti status jika memang ingin menimpanya.');
      return;
    }
    if (bulkStatusOverwrite && bulkConflictCount > 0 && !bulkStatusOverwriteConfirmed) {
      setBulkStatusError('Konfirmasi dulu bahwa catatan absensi yang sudah ada akan diganti.');
      return;
    }
    setBulkStatusBusy(true);
    setBulkStatusError('');
    setBulkUndoPayloads([]);
    try {
      const updates = bulkApplyEntries.map(({ targetId, date }) => ({
        participantId: targetId,
        attendanceDate: date,
        checkInAt: null,
        checkOutAt: null,
        attendanceStatus: bulkStatus,
        personType: tab === 'teachers' ? 'employee' as const : 'participant' as const,
        note: bulkStatusNote.trim() || undefined,
        skipIfExists: !bulkStatusOverwrite,
      }));
      const result = await onApplyBulkAttendance(updates);
      const succeededKeys = new Set(result.succeeded.map((item) =>
        `${item.attendanceDate}:${item.participantId}`));
      const undoPayloads: AttendanceUpdatePayload[] = bulkApplyEntries
        .filter((entry) => succeededKeys.has(`${entry.date}:${entry.targetId}`))
        .map(({ targetId, date, previousRow }) => ({
          participantId: targetId,
          attendanceDate: date,
          checkInAt: previousRow?.check_in_at
            ? zonedDateTimeToIso(date, timeForInput(previousRow.check_in_at, timeZone), timeZone)
            : null,
          checkOutAt: previousRow?.check_out_at
            ? zonedDateTimeToIso(date, timeForInput(previousRow.check_out_at, timeZone), timeZone)
            : null,
          attendanceStatus: previousRow?.attendance_status === 'sakit'
            ? 'sakit'
            : previousRow?.attendance_status === 'izin'
              ? 'izin'
              : 'default',
          personType: tab === 'teachers' ? 'employee' as const : 'participant' as const,
          note: previousRow?.note ?? undefined,
        }));
      if (undoPayloads.length) setBulkUndoPayloads(undoPayloads);
      if (result.failures.length) {
        setBulkStatusError(`${result.succeeded.length} berhasil, ${result.skipped.length} dilewati karena data berubah, ${result.failures.length} gagal. ${result.failures.slice(0, 2).join(' · ')}`);
      } else if (result.skipped.length) {
        setBulkStatusError(`${result.succeeded.length} berhasil, ${result.skipped.length} catatan dilewati karena absensi baru tercatat.`);
        setBulkStatusModalOpen(false);
        setBulkStatusTargetIds([]);
        setBulkSelectMissingMode(false);
        setSelectedTargets(new Set());
        setSelectedAttendanceRows(new Set());
      } else {
        setBulkStatusModalOpen(false);
        setBulkStatusTargetIds([]);
        setBulkSelectMissingMode(false);
        setSelectedTargets(new Set());
        setSelectedAttendanceRows(new Set());
        setBulkStatusNote('');
      }
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : 'Status gagal diperbarui.';
      setBulkStatusError(error);
    } finally {
      setBulkStatusBusy(false);
    }
  }

  async function undoBulkStatus() {
    if (!bulkUndoPayloads.length || bulkUndoBusy) return;
    setBulkUndoBusy(true);
    setBulkUndoError('');
    try {
      const result = await onApplyBulkAttendance(bulkUndoPayloads, true);
      if (result.failures.length) {
        setBulkUndoError(`${result.succeeded.length} dipulihkan; ${result.failures.length} gagal dipulihkan.`);
        setBulkUndoPayloads(result.succeeded.length
          ? bulkUndoPayloads.filter((item) => !result.succeeded.some((done) =>
            done.participantId === item.participantId && done.attendanceDate === item.attendanceDate))
          : bulkUndoPayloads);
      } else {
        setBulkUndoPayloads([]);
        setBulkUndoError('');
      }
    } catch (reason) {
      setBulkUndoError(reason instanceof Error ? reason.message : 'Perubahan tidak dapat dibatalkan.');
    } finally {
      setBulkUndoBusy(false);
    }
  }

  function toggleCollapsedGroup(group: string) {
    if (collapsingGroups.has(group)) return;
    if (!collapsedGroups.has(group)) {
      setCollapsingGroups((current) => {
        const next = new Set(current);
        next.add(group);
        return next;
      });
      window.setTimeout(() => {
        setCollapsedGroups((current) => {
          const next = new Set(current);
          next.add(group);
          return next;
        });
        setCollapsingGroups((current) => {
          const next = new Set(current);
          next.delete(group);
          return next;
        });
      }, 260);
      return;
    }
    setCollapsedGroups((current) => {
      const next = new Set(current);
      next.delete(group);
      return next;
    });
  }

  function openDetail(target: typeof targetRows[number], date: string) {
    const row = rowFor(target.id, date);
    if (dateDisabled(date) && !row) return;
    setDetailTarget({ ...target, date });
    setDetailCheckIn(timeForInput(row?.check_in_at, timeZone));
    setDetailCheckOut(timeForInput(row?.check_out_at, timeZone));
    setDetailNote('');
    setDetailStatus(statusFromRow(row) === 'sakit'
      ? 'sakit'
      : statusFromRow(row) === 'izin'
        ? 'izin'
        : 'default');
    setDetailEditMode(false);
  }

  function closeDetail() {
    setDetailTarget(null);
    setDetailEditMode(false);
    setDetailNote('');
    setDetailStatus('default');
  }

  async function clearDetail() {
    if (!detailTarget) return;
    setDetailBusy(true);
    try {
      const cleared = await onClearAttendanceEntries([{
        participant_id: detailTarget.id,
        attendance_date: detailTarget.date,
        person_type: tab === 'teachers' ? 'employee' : 'participant',
      }], detailNote.trim() || undefined);
      if (cleared) closeDetail();
    } finally {
      setDetailBusy(false);
    }
  }

  async function updateDetail() {
    if (!detailTarget) return;
    setDetailBusy(true);
    try {
      if (tab === 'teachers') {
        await onUpdateAttendance({
          participantId: detailTarget.id,
          attendanceDate: detailTarget.date,
          checkInAt: detailCheckIn
            ? zonedDateTimeToIso(detailTarget.date, detailCheckIn, timeZone)
            : null,
          checkOutAt: detailCheckOut
            ? zonedDateTimeToIso(detailTarget.date, detailCheckOut, timeZone)
            : null,
          attendanceStatus: detailStatus,
          personType: 'employee',
        });
        closeDetail();
        return;
      }
      await onUpdateAttendance({
        participantId: detailTarget.id,
        attendanceDate: detailTarget.date,
        checkInAt: detailCheckIn
          ? zonedDateTimeToIso(detailTarget.date, detailCheckIn, timeZone)
          : null,
        checkOutAt: detailCheckOut
          ? zonedDateTimeToIso(detailTarget.date, detailCheckOut, timeZone)
          : null,
        attendanceStatus: detailStatus,
        personType: 'participant',
        note: detailNote.trim() || undefined,
      });
      closeDetail();
    } finally {
      setDetailBusy(false);
    }
  }

  const eventPresentCount = periodRows.filter((row) =>
    Boolean(row.check_in_at) && completedEventDateSet.has(row.attendance_date)).length;
  const eventCompletedDateCount = eventMode?.completedDates.length ?? 0;
  const eventExpectedCount = analysisParticipants.length * eventCompletedDateCount;
  const eventMissingCount = Math.max(0, eventExpectedCount - eventPresentCount);

  return <section className={`report-dashboard-page${isEventMode ? ' is-event-dashboard' : ''}`}>
    <div className="report-metric-grid">
      {eventMode ? <>
        <article className="report-metric-card">
          <span className="report-metric-icon students" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M16 21v-1.7a3.3 3.3 0 0 0-3.3-3.3H6.3A3.3 3.3 0 0 0 3 19.3V21M9.5 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM17 11.5a3.5 3.5 0 0 0 0-7M17.5 14.5a3.5 3.5 0 0 1 3.5 3.5v1.5"/></svg></span>
          <div><span>Peserta Sasaran</span><strong>{analysisParticipants.length}</strong><small>{eventMode.name}</small></div>
        </article>
        <article className="report-metric-card">
          <span className="report-metric-icon teachers" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 9h18"/></svg></span>
          <div><span>Hari Event Terlaksana</span><strong>{eventCompletedDateCount}</strong><small>{rangeLabel(reportRangeFrom, reportRangeTo)}</small></div>
        </article>
        <article className="report-metric-card">
          <span className="report-metric-icon classes" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg></span>
          <div><span>Total Hadir</span><strong>{eventPresentCount}</strong><small>Catatan kehadiran event</small></div>
        </article>
      </> : <>
        <article className="report-metric-card">
          <span className="report-metric-icon students" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M16 21v-1.7a3.3 3.3 0 0 0-3.3-3.3H6.3A3.3 3.3 0 0 0 3 19.3V21M9.5 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM17 11.5a3.5 3.5 0 0 0 0-7M17.5 14.5a3.5 3.5 0 0 1 3.5 3.5v1.5"/></svg></span>
          <div><span>Jumlah Peserta Didik</span><strong>{activeParticipants.length}</strong><small>Peserta didik aktif</small></div>
        </article>
        <article className="report-metric-card">
          <span className="report-metric-icon teachers" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m3 9 9-5 9 5-9 5-9-5ZM7 11.5v4.5c3 2 7 2 10 0v-4.5M21 9v6"/></svg></span>
          <div><span>Jumlah Pegawai</span><strong>{activeEmployees.length}</strong><small>Pegawai aktif</small></div>
        </article>
        <article className="report-metric-card">
          <span className="report-metric-icon classes" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 21h18M5 21V8l7-4 7 4v13M9 21v-6h6v6M8 11h1M12 11h1M16 11h1M8 14h1M16 14h1"/></svg></span>
          <div><span>Jumlah Kelas</span><strong>{classrooms.length}</strong><small>Kelas aktif</small></div>
        </article>
      </>}
      <article className="report-metric-card">
        <span className="report-metric-icon average" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg></span>
        <div><span>{eventMode ? 'Persentase Kehadiran' : 'Rata-rata Kehadiran'}</span><strong>{attendanceAverage}%</strong><small>{rangeLabel(reportRangeFrom, reportRangeTo)}</small></div>
      </article>
    </div>

    {eventMode ? <div className="report-daily-grid">
      <article className="report-daily-card">
        <div className="report-daily-header">
          <span className="report-daily-icon students" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M16 21v-1.7a3.3 3.3 0 0 0-3.3-3.3H6.3A3.3 3.3 0 0 0 3 19.3V21M9.5 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM17 11.5a3.5 3.5 0 0 0 0-7M17.5 14.5a3.5 3.5 0 0 1 3.5 3.5v1.5"/></svg></span>
          <div className="report-daily-heading"><strong>Presensi Event</strong><span>{eventMode.name}</span></div>
        </div>
        <div className="report-daily-stats">
          <article className="report-daily-stat clock-in">
            <div className="report-daily-stat-heading"><span>Hadir</span><strong>{eventExpectedCount ? Math.round((eventPresentCount / eventExpectedCount) * 100) : 0}%</strong></div>
            <strong className="report-daily-total">{eventPresentCount}<span>/{eventExpectedCount}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Persentase kehadiran event" aria-valuenow={eventExpectedCount ? Math.round((eventPresentCount / eventExpectedCount) * 100) : 0} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${eventExpectedCount ? Math.min(100, (eventPresentCount / eventExpectedCount) * 100) : 0}%` }} /></div>
            <p>Catatan hadir pada hari event</p>
          </article>
          <article className="report-daily-stat clock-out">
            <div className="report-daily-stat-heading"><span>Belum hadir</span><strong>{eventExpectedCount ? Math.round((eventMissingCount / eventExpectedCount) * 100) : 0}%</strong></div>
            <strong className="report-daily-total">{eventMissingCount}<span>/{eventExpectedCount}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Peserta yang belum hadir pada event" aria-valuenow={eventExpectedCount ? Math.round((eventMissingCount / eventExpectedCount) * 100) : 0} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${eventExpectedCount ? Math.min(100, (eventMissingCount / eventExpectedCount) * 100) : 0}%` }} /></div>
            <p>Target kehadiran belum tercatat</p>
          </article>
        </div>
      </article>
      <article className="report-daily-card">
        <div className="report-daily-header">
          <span className="report-daily-icon teachers" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 9h18"/></svg></span>
          <div className="report-daily-heading"><strong>Rangkuman Event</strong><span>Data terjadwal pada event ini saja</span></div>
        </div>
        <div className="report-daily-stats">
          <article className="report-daily-stat clock-in"><div className="report-daily-stat-heading"><span>Peserta sasaran</span><strong>{analysisParticipants.length}</strong></div><strong className="report-daily-total">{analysisParticipants.length}<span> peserta</span></strong><p>Peserta yang termasuk target event</p></article>
          <article className="report-daily-stat clock-out"><div className="report-daily-stat-heading"><span>Hari terlaksana</span><strong>{eventCompletedDateCount}</strong></div><strong className="report-daily-total">{eventCompletedDateCount}<span> hari</span></strong><p>Hari event dalam rentang yang dipilih</p></article>
        </div>
      </article>
    </div> : <div className="report-daily-grid">
      <article className="report-daily-card">
        <div className="report-daily-header">
          <span className="report-daily-icon students" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M16 21v-1.7a3.3 3.3 0 0 0-3.3-3.3H6.3A3.3 3.3 0 0 0 3 19.3V21M9.5 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM17 11.5a3.5 3.5 0 0 0 0-7M17.5 14.5a3.5 3.5 0 0 1 3.5 3.5v1.5"/></svg></span>
          <div className="report-daily-heading"><strong>Presensi Peserta Didik</strong><span>Seluruh peserta didik di sekolah</span></div>
        </div>
        <div className="report-daily-stats">
          <article className="report-daily-stat clock-in">
            <div className="report-daily-stat-heading"><span>Clock-in</span><strong>{studentCheckInPercent}%</strong></div>
            <strong className="report-daily-total">{todayParticipantCheckInIds.size}<span>/{activeParticipants.length}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Persentase clock-in peserta didik" aria-valuenow={studentCheckInPercent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${studentCheckInPercent}%` }} /></div>
            <p>{Math.max(0, activeParticipants.length - todayParticipantCheckInIds.size)} belum clock-in</p>
          </article>
          <article className="report-daily-stat clock-out">
            <div className="report-daily-stat-heading"><span>Clock-out</span><strong>{studentCheckOutPercent}%</strong></div>
            <strong className="report-daily-total">{todayParticipantCheckOutIds.size}<span>/{activeParticipants.length}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Persentase clock-out peserta didik" aria-valuenow={studentCheckOutPercent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${studentCheckOutPercent}%` }} /></div>
            <p>{Math.max(0, activeParticipants.length - todayParticipantCheckOutIds.size)} belum clock-out</p>
          </article>
        </div>
      </article>
      <article className="report-daily-card">
        <div className="report-daily-header">
          <span className="report-daily-icon teachers" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m3 9 9-5 9 5-9 5-9-5ZM7 11.5v4.5c3 2 7 2 10 0v-4.5M21 9v6"/></svg></span>
          <div className="report-daily-heading"><strong>Presensi Pegawai</strong><span>Data dari Data Pegawai</span></div>
        </div>
        <div className="report-daily-stats">
          <article className="report-daily-stat clock-in">
            <div className="report-daily-stat-heading"><span>Clock-in</span><strong>{employeeCheckInPercent}%</strong></div>
            <strong className="report-daily-total">{todayEmployeeCheckInIds.size}<span>/{activeEmployees.length}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Persentase clock-in pegawai" aria-valuenow={employeeCheckInPercent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${employeeCheckInPercent}%` }} /></div>
            <p>{Math.max(0, activeEmployees.length - todayEmployeeCheckInIds.size)} belum clock-in</p>
          </article>
          <article className="report-daily-stat clock-out">
            <div className="report-daily-stat-heading"><span>Clock-out</span><strong>{employeeCheckOutPercent}%</strong></div>
            <strong className="report-daily-total">{todayEmployeeCheckOutIds.size}<span>/{activeEmployees.length}</span></strong>
            <div className="report-progress" role="progressbar" aria-label="Persentase clock-out pegawai" aria-valuenow={employeeCheckOutPercent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${employeeCheckOutPercent}%` }} /></div>
            <p>{Math.max(0, activeEmployees.length - todayEmployeeCheckOutIds.size)} belum clock-out</p>
          </article>
        </div>
      </article>
    </div>}

    <section className="report-analysis-section">
      <div className="report-analysis-heading">
        <div><h2>Analisis Kehadiran</h2></div>
        <div className="report-analysis-controls no-print">
          <div className="report-class-control">
            <button type="button" className="report-filter-trigger" aria-expanded={classPopoverOpen} onClick={() => setClassPopoverOpen((open) => !open)}>
              <span className="report-class-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M3 21h18M5 21V8l7-4 7 4v13M9 21v-6h6v6M8 10h1M12 10h1M16 10h1M8 13h1M16 13h1"/></svg>
              </span><strong>{selectedClassroomLabel}</strong><i className={classPopoverOpen ? 'is-open' : ''} aria-hidden="true" />
            </button>
            {classPopoverOpen && <div className="report-class-popover">
              <label className="report-class-search"><span aria-hidden="true">⌕</span><input type="search" value={classSearch} onChange={(event) => setClassSearch(event.target.value)} placeholder="Cari kelas" /></label>
              <div className="report-class-options">
                <label className="report-class-option all"><input type="checkbox" checked={allClassroomsSelected} onChange={toggleAllClassrooms} /><span>Semua Kelas</span></label>
                {filteredClassrooms.map((classroom) => <label className="report-class-option" key={classroom.id}>
                  <input type="checkbox" checked={allClassroomsSelected || selectedClassroomIds.has(classroom.id)} onChange={() => toggleClassroom(classroom.id)} /><span>{classroom.name}</span>
                </label>)}
                {!filteredClassrooms.length && <p>Tidak ada kelas yang cocok.</p>}
              </div>
            </div>}
          </div>
          <div className="report-period-control">
            <SearchableDropdown
              value={recapPeriod}
              options={[
                { value: 'monthly', label: 'Bulanan' },
                { value: 'daily', label: 'Harian' },
              ]}
              placeholder="Pilih periode"
              searchPlaceholder="Cari periode"
              ariaLabel="Pilih periode rekap"
              onChange={changeRecapPeriod}
            />
          </div>
          {recapPeriod === 'monthly' && <label className="report-recap-date-control">
            <button type="button" className="report-month-trigger" aria-haspopup="dialog" aria-expanded={monthPopoverOpen} onClick={() => {
              setMonthDraftYear(Number(recapMonth.slice(0, 4)) || new Date().getFullYear());
              setMonthPopoverOpen((open) => !open);
            }}>
              <span>{monthLabel(recapMonth)}</span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/></svg>
            </button>
            {monthPopoverOpen && <div className="report-month-popover" role="dialog" aria-label="Pilih bulan rekap">
              <div className="report-month-year">
                <button type="button" aria-label="Tahun sebelumnya" onClick={() => setMonthDraftYear((year) => year - 1)}>‹</button>
                <strong>{monthDraftYear}</strong>
                <button type="button" aria-label="Tahun berikutnya" onClick={() => setMonthDraftYear((year) => year + 1)}>›</button>
              </div>
              <div className="report-month-grid">
                {['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Ags','Sep','Okt','Nov','Des'].map((name, index) => {
                  const value = `${monthDraftYear}-${String(index + 1).padStart(2, '0')}`;
                  return <button type="button" key={value} className={value === recapMonth ? 'is-selected' : ''} onClick={() => changeRecapMonth(value)}>{name}</button>;
                })}
              </div>
              <div className="report-month-actions">
                <button type="button" onClick={() => setMonthPopoverOpen(false)}>Batal</button>
                <button type="button" onClick={() => changeRecapMonth(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`)}>Bulan ini</button>
              </div>
            </div>}
          </label>}
          {recapPeriod === 'daily' && <label className="report-recap-date-control">
            <DatePicker ariaLabel="tanggal rekap" value={recapDate} onChange={changeRecapDate} />
          </label>}
          <div className="report-range-control">
            <button type="button" className="report-filter-trigger" aria-expanded={rangePopoverOpen} onClick={() => rangePopoverOpen ? setRangePopoverOpen(false) : openRangePopover()}>
              <span className="report-calendar-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M7 2v3M17 2v3M3.5 9h17M5.5 4h13A2.5 2.5 0 0 1 21 6.5v12a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5v-12A2.5 2.5 0 0 1 5.5 4Z"/><path d="M7 12h2M11 12h2M15 12h2M7 16h2M11 16h2M15 16h2"/></svg>
              </span><strong>{rangeLabel(reportRangeFrom, reportRangeTo)}</strong><i className={rangePopoverOpen ? 'is-open' : ''} aria-hidden="true" />
            </button>
            {rangePopoverOpen && <div className="report-range-popover">
              <div className="report-range-calendars">
                <div className="report-range-calendar">
                  <div className="report-range-calendar-head">
                    <button type="button" aria-label="Bulan sebelumnya" onClick={() => setRangeFirstMonth((month) => shiftMonth(month, -1))}>‹</button>
                    <strong>{monthTitle(rangeFirstMonth)}</strong><span />
                  </div>
                  <div className="report-range-weekdays">{['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((day) => <span className={day === 'Min' ? 'sunday' : ''} key={day}>{day}</span>)}</div>
                  <div className="report-range-days">{rangeFirstDates.map((date) => {
                    const currentMonth = date.slice(0, 7) === rangeFirstMonth;
                    const inRange = date >= rangeFrom && date <= rangeTo;
                    const isStart = date === rangeFrom;
                    const isEnd = date === rangeTo;
                    return <button type="button" key={date} className={`${currentMonth ? '' : 'outside'}${inRange ? ' in-range' : ''}${isStart ? ' range-start' : ''}${isEnd ? ' range-end' : ''}`} onClick={() => selectRangeDate(date)}>{Number(date.slice(-2))}</button>;
                  })}</div>
                </div>
                <div className="report-range-calendar">
                  <div className="report-range-calendar-head">
                    <span /><strong>{monthTitle(rangeSecondMonth)}</strong>
                    <button type="button" aria-label="Bulan berikutnya" onClick={() => setRangeFirstMonth((month) => shiftMonth(month, 1))}>›</button>
                  </div>
                  <div className="report-range-weekdays">{['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((day) => <span className={day === 'Min' ? 'sunday' : ''} key={day}>{day}</span>)}</div>
                  <div className="report-range-days">{rangeSecondDates.map((date) => {
                    const currentMonth = date.slice(0, 7) === rangeSecondMonth;
                    const inRange = date >= rangeFrom && date <= rangeTo;
                    const isStart = date === rangeFrom;
                    const isEnd = date === rangeTo;
                    return <button type="button" key={date} className={`${currentMonth ? '' : 'outside'}${inRange ? ' in-range' : ''}${isStart ? ' range-start' : ''}${isEnd ? ' range-end' : ''}`} onClick={() => selectRangeDate(date)}>{Number(date.slice(-2))}</button>;
                  })}</div>
                </div>
              </div>
              <div className="report-range-footer"><strong>{rangeLabel(rangeFrom, rangeTo)}</strong><div><button type="button" className="button secondary" onClick={cancelRange}>Batal</button><button type="button" className="button primary" onClick={applyRange}>Pilih</button></div></div>
            </div>}
          </div>
        </div>
      </div>
      {!eventMode && <div className="report-analysis-tabs" role="tablist"><button type="button" role="tab" aria-selected={tab === 'participants'} className={tab === 'participants' ? 'is-active' : ''} onClick={() => changeTab('participants')}>Peserta Didik</button><button type="button" role="tab" aria-selected={tab === 'teachers'} className={tab === 'teachers' ? 'is-active' : ''} onClick={() => changeTab('teachers')}>Pegawai</button></div>}

      {eventMode ? <section className="report-individual-recap" aria-labelledby="report-event-individual-title">
        <div className="report-individual-recap-heading">
          <div><h3 id="report-event-individual-title">Rekap Peserta Event</h3></div>
          <span>{eventMode.name}</span>
        </div>
        <div className="report-individual-recap-filters">
          <label><span className="sr-only">Peserta event</span>
            <SearchableDropdown
              value={individualPersonId}
              options={individualOptions}
              placeholder="Cari nama peserta event"
              searchPlaceholder="Ketik nama untuk mencari"
              ariaLabel="Pilih peserta untuk rekap event"
              onChange={setIndividualPersonId}
            />
          </label>
        </div>
        {individualPersonId ? <div className="report-individual-recap-body">
          <div className="report-individual-recap-metrics">
            <article><span>Hadir</span><strong>{eventIndividualRows.filter(({ row }) => Boolean(row?.check_in_at)).length}</strong><small>dari {eventIndividualRows.length} hari event</small></article>
            <article><span>Alfa</span><strong>{eventIndividualRows.filter(({ date, row }) => completedEventDateSet.has(date) && !row?.check_in_at).length}</strong><small>event sudah dilaksanakan</small></article>
          </div>
          <div className="report-individual-recap-history">
            <h4>Riwayat harian</h4>
            <div className="report-individual-recap-history-scroll">
              {eventIndividualRows.map(({ date, row }) => {
                const pending = !row && !completedEventDateSet.has(date);
                const status = pending ? 'belum_berjalan' : row ? statusFromRow(row) : 'alfa';
                return <article key={date}>
                  <time dateTime={date}>{fullDateLabel(date)}</time>
                  <span className={`report-individual-day-status status-${status}`}>{pending ? '-' : row?.check_in_at ? 'Hadir' : 'Alfa'}</span>
                  <small>{pending ? 'Event belum dilaksanakan.' : row?.check_in_at ? `Masuk ${timeLabel(row.check_in_at, timeZone)}${row.note ? ` · ${row.note}` : ''}` : 'Tidak ada catatan kehadiran.'}</small>
                </article>;
              })}
            </div>
          </div>
        </div> : null}
      </section> : <section className="report-individual-recap" aria-labelledby="report-individual-recap-title">
        <div className="report-individual-recap-heading">
          <div><h3 id="report-individual-recap-title">Rekap per Individu</h3></div>
          <span>{monthLabel(individualMonth)}</span>
        </div>
        <div className="report-individual-recap-filters">
          <label><span className="sr-only">{tab === 'teachers' ? 'Pegawai' : 'Peserta didik'}</span>
            <SearchableDropdown
              value={individualPersonId}
              options={individualOptions}
              placeholder={`Pilih ${tab === 'teachers' ? 'pegawai' : 'peserta didik'}`}
              searchPlaceholder="Ketik nama untuk mencari"
              ariaLabel={`Pilih ${tab === 'teachers' ? 'pegawai' : 'peserta didik'} untuk rekap`}
              onChange={setIndividualPersonId}
            />
          </label>
          <label className="report-recap-date-control">Bulan rekap
            <button type="button" className="report-month-trigger" aria-haspopup="dialog" aria-expanded={individualMonthPopoverOpen} onClick={() => {
              setIndividualMonthDraftYear(Number(individualMonth.slice(0, 4)) || new Date().getFullYear());
              setIndividualMonthPopoverOpen((open) => !open);
            }}>
              <span>{monthLabel(individualMonth)}</span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/></svg>
            </button>
            {individualMonthPopoverOpen && <div className="report-month-popover" role="dialog" aria-label="Pilih bulan rekap individu">
              <div className="report-month-year">
                <button type="button" aria-label="Tahun sebelumnya" onClick={() => setIndividualMonthDraftYear((year) => year - 1)}>‹</button>
                <strong>{individualMonthDraftYear}</strong>
                <button type="button" aria-label="Tahun berikutnya" onClick={() => setIndividualMonthDraftYear((year) => year + 1)}>›</button>
              </div>
              <div className="report-month-grid">
                {['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Ags','Sep','Okt','Nov','Des'].map((name, index) => {
                  const value = `${individualMonthDraftYear}-${String(index + 1).padStart(2, '0')}`;
                  return <button type="button" key={value} className={value === individualMonth ? 'is-selected' : ''} onClick={() => {
                    setIndividualMonth(value);
                    setIndividualMonthPopoverOpen(false);
                  }}>{name}</button>;
                })}
              </div>
              <div className="report-month-actions">
                <button type="button" onClick={() => setIndividualMonthPopoverOpen(false)}>Batal</button>
                <button type="button" onClick={() => {
                  setIndividualMonth(`${today.slice(0, 4)}-${today.slice(5, 7)}`);
                  setIndividualMonthPopoverOpen(false);
                }}>Bulan ini</button>
              </div>
            </div>}
          </label>
        </div>
        {individualMonthError && <p className="report-individual-recap-error" role="alert">{individualMonthError}</p>}
        {individualPersonId && <>
          {individualMonthBusy && <p className="report-individual-recap-empty">Memuat rekap bulanan…</p>}
          {!individualMonthBusy && individualMonthData && <div className="report-individual-recap-body">
            <div className="report-individual-recap-metrics">
              <article><span>Hadir</span><strong>{individualSummary.present}</strong><small>{individualSummary.onTime} tepat waktu · {individualSummary.inProgress} berlangsung</small></article>
              <article><span>Terlambat</span><strong>{individualSummary.late}</strong><small>Total {individualSummary.lateMinutes} menit</small></article>
              <article><span>Pulang cepat</span><strong>{individualSummary.early}</strong><small>Selisih {individualSummary.earlyMinutes} menit</small></article>
              <article><span>Izin keluar</span><strong>{individualSummary.permissionOut}</strong><small>{individualSummary.permissionIn} masuk kembali</small></article>
              <article><span>Izin pulang</span><strong>{individualSummary.permissionCheckout}</strong><small>Keluar dengan izin</small></article>
              <article><span>Sakit</span><strong>{individualSummary.sick}</strong><small>Hari tercatat</small></article>
              <article><span>Izin</span><strong>{individualSummary.leave}</strong><small>Hari tercatat</small></article>
              <article><span>Alfa</span><strong>{individualSummary.absent}</strong><small>Hari kerja tanpa catatan</small></article>
            </div>
            <div className="report-individual-recap-history">
              <h4>Riwayat harian · {monthLabel(individualMonth)}</h4>
              <div className="report-individual-recap-history-scroll">
                {individualDays.map(({ date, row, permissions, status }) => <article key={date}>
                  <time dateTime={date}>{fullDateLabel(date)}</time>
                  <span className={`report-individual-day-status status-${status}`}>{status === 'libur' ? 'Libur' : status === 'belum_berjalan' ? 'Belum berjalan' : status === 'izin_keluar' ? 'Izin keluar' : STATUS_META[status].label}</span>
                  <small>{row?.check_in_at ? `Masuk ${timeLabel(row.check_in_at, timeZone)}` : ''}{row?.check_out_at ? ` · Keluar ${timeLabel(row.check_out_at, timeZone)}` : ''}{permissions.length ? ` · ${permissions.filter((item) => item.permission_in_at).length}/${permissions.length} masuk kembali` : ''}{row?.note ? ` · ${row.note}` : ''}</small>
                </article>)}
                {!individualDays.length && <p>Tidak ada riwayat pada bulan ini.</p>}
              </div>
            </div>
          </div>}
        </>}
      </section>}

      <div className="report-chart-grid" key={tab}>
        <article className="report-chart-card">
          <div className="report-chart-title"><span className="report-chart-icon bar">▥</span><div><h3>Tren Kehadiran Harian</h3><p>{tab === 'participants' ? 'Jumlah peserta didik per status' : 'Jumlah pegawai per status'} · {rangeLabel(reportRangeFrom, reportRangeTo)}</p></div></div>
          <div className="report-chart-legend">{activeChartKeys.map((key) => <span key={key}><i style={{ background: STATUS_META[key].color }} />{STATUS_META[key].label}</span>)}</div>
          <div className="report-bar-chart" aria-label="Grafik tren kehadiran harian" onMouseLeave={() => setBarTooltip(null)}>
            {chartData.map((item) => {
              const holiday = reportDateIsHoliday(item.date);
              return <div
                className={`report-bar-column${holiday ? ' is-holiday' : ''}`}
                key={item.date}
                onMouseEnter={holiday ? undefined : (event) => {
                  const barRect = event.currentTarget.getBoundingClientRect();
                  setBarTooltip({
                    date: item.date,
                    counts: item.counts,
                    total: item.total,
                    x: barRect.left + (barRect.width / 2),
                    y: barRect.top,
                  });
                }}
              >
                {!holiday && <div className="report-bar-stack">{activeChartKeys.map((key) => <span key={key} className={`bar-${key}`} style={{ height: `${item.total ? (item.counts[key] / item.total) * 100 : 0}%`, background: STATUS_META[key].color }} />)}</div>}
                <small>{Number(item.date.slice(-2))}</small>
              </div>;
            })}
          </div>
          {barTooltip && createPortal(
            <div
              className="report-chart-tooltip"
              role="tooltip"
              style={(() => {
                const width = 230;
                const height = 286;
                const rightFits = barTooltip.x + 14 + width <= window.innerWidth - 10;
                const left = rightFits ? barTooltip.x + 14 : barTooltip.x - width - 14;
                const top = Math.max(10, Math.min(barTooltip.y - 118, window.innerHeight - height - 10));
                return {
                  left: `${Math.max(10, Math.min(left, window.innerWidth - width - 10))}px`,
                  top: `${top}px`,
                };
              })()}
            >
              <strong>{detailDateLabel(barTooltip.date)}</strong>
              {activeChartKeys.map((key) => <span key={key}><i style={{ background: STATUS_META[key].color }} /><b>{STATUS_META[key].label}</b><small>{barTooltip.counts[key]}</small></span>)}
              <div><b>Total</b><small>{barTooltip.total}</small></div>
            </div>,
            document.body,
          )}
        </article>
        <article className="report-chart-card">
          <div className="report-chart-title"><span className="report-chart-icon donut">◔</span><div><h3>Distribusi Status Kehadiran</h3><p>Total kehadiran · {rangeLabel(reportRangeFrom, reportRangeTo)}</p></div></div>
          <div className="report-donut-layout">
            <div className={`report-donut ${!totalStatusCount ? 'is-empty' : ''}`}>
              <svg viewBox="0 0 160 160" role="img" aria-label="Diagram distribusi status kehadiran">
                <circle cx="80" cy="80" r="70" fill="none" stroke="#e6ebf5" strokeWidth="22" />
                {donutSegments.map((segment) => <circle
                  key={segment.key}
                  cx="80"
                  cy="80"
                  r="70"
                  fill="none"
                  pathLength="100"
                  stroke={STATUS_META[segment.key].color}
                  strokeWidth={donutHover === segment.key ? 28 : 22}
                  strokeDasharray={`${segment.percent} ${100 - segment.percent}`}
                  strokeDashoffset={-segment.offset}
                  style={{
                    '--report-donut-dasharray': `${segment.percent} ${100 - segment.percent}`,
                  } as CSSProperties}
                  transform="rotate(-90 80 80)"
                  onMouseEnter={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setDonutHover(segment.key);
                    setDonutTooltipPosition({ x: rect.left + (rect.width / 2), y: rect.top + (rect.height / 2) });
                  }}
                  onMouseLeave={() => {
                    setDonutHover(null);
                    setDonutTooltipPosition(null);
                  }}
                  className={donutHover === segment.key ? 'is-active' : ''}
                />)}
              </svg>
              <div><strong>{totalStatusCount}</strong><span>Total catatan</span></div>
            </div>
            <div className="report-donut-legend">{activeChartKeys.map((key) => <span key={key} className={donutHover === key ? 'is-active' : ''} onMouseEnter={() => setDonutHover(key)} onMouseLeave={() => setDonutHover(null)}><i style={{ background: STATUS_META[key].color }} /><b>{STATUS_META[key].label}</b><small>{statusCounts[key]}</small></span>)}</div>
          </div>
          {donutHover && donutTooltipPosition && totalStatusCount > 0 && createPortal(
            <div
              className="report-donut-tooltip"
              role="tooltip"
              style={(() => {
                const width = 210;
                const left = donutTooltipPosition.x + 14 + width <= window.innerWidth - 10
                  ? donutTooltipPosition.x + 14
                  : donutTooltipPosition.x - width - 14;
                const top = Math.max(10, Math.min(donutTooltipPosition.y - 28, window.innerHeight - 74));
                return { left: `${Math.max(10, Math.min(left, window.innerWidth - width - 10))}px`, top: `${top}px` };
              })()}
            >
              <strong>{STATUS_META[donutHover].label}</strong>
              <span>{statusCounts[donutHover]} catatan · {Math.round((statusCounts[donutHover] / totalStatusCount) * 100)}%</span>
            </div>,
            document.body,
          )}
        </article>
      </div>
    </section>

    <div className="report-matrix-toolbar report-recap-toolbar no-print">
      <label className="report-matrix-search">
        <span className="report-matrix-search-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
        </span>
        <input type="search" value={search} onChange={(event) => {
          setSearch(event.target.value);
          setPage(1);
          setRecapPage(1);
        }} placeholder={tab === 'teachers' ? 'Cari nama pegawai' : 'Cari nama peserta didik'} />
      </label>
      <div>
        <div className="report-status-filter-control">
          <SearchableDropdown
            value={attendanceStatusFilter}
            options={[
              { value: 'all', label: 'Semua status' },
              { value: 'hadir', label: 'Hadir' },
              { value: 'berlangsung', label: 'Berlangsung-belum pulang' },
              { value: 'terlambat', label: 'Terlambat' },
              { value: 'pulang_cepat', label: 'Pulang Cepat' },
              { value: 'izin', label: 'Izin' },
              { value: 'sakit', label: 'Sakit' },
              { value: 'alfa', label: 'Alfa' },
            ]}
            placeholder="Semua status"
            searchPlaceholder="Cari status"
            ariaLabel="Filter status kehadiran"
            onChange={(value) => {
              setAttendanceStatusFilter(value as 'all' | StatusKey);
              setRecapPage(1);
            }}
          />
        </div>
        <div className="report-view-mode-control">
          <SearchableDropdown
            value={displayMode}
            options={[
              { value: 'compact', label: 'Tampilan ringkas' },
              { value: 'detail', label: 'Tampilan detail' },
            ]}
            placeholder="Pilih tampilan"
            searchPlaceholder="Cari mode tampilan"
            ariaLabel="Mode tampilan rekap"
            className="report-view-mode-dropdown"
            onChange={changeDisplayMode}
          />
        </div>
        {!eventMode && canEdit && <button type="button" className="button secondary report-select-missing" onClick={openMissingBulkStatus}>Pilih belum hadir</button>}
        {eventMode
          ? <button type="button" className="button secondary" disabled={!canExport} onClick={eventMode.onExport}>Ekspor Excel Event</button>
          : <button type="button" className="button secondary" disabled={!canExport} onClick={() => onDownload({
            tab,
            search,
            classroomIds: allClassroomsSelected ? [] : [...selectedClassroomIds],
            from: reportRangeFrom,
            to: reportRangeTo,
            employees: activeEmployees,
            employeeRows: sourceEmployeeRows,
          })}>Unduh Kehadiran</button>}
        {!eventMode && <button type="button" className="button primary" onClick={() => onAddAttendance(tab === 'teachers' ? 'employee' : 'participant')}>+ Tambah Kehadiran</button>}
      </div>
    </div>

    {displayMode === 'detail' && <section className="report-recap-table-section">
      <div className="report-recap-table-scroll">
        <table className={`report-recap-table${tab === 'teachers' ? ' is-employees' : ''} has-sticky-identifiers${!canEdit ? ' without-checkbox' : ''}`}>
          <thead><tr>
            {canEdit && <th><input
              type="checkbox"
              aria-label="Pilih semua catatan absensi di halaman ini"
              disabled={!visibleRecapRows.length}
              checked={visibleRecapRows.length > 0 && visibleRecapRows.every((row) =>
                selectedAttendanceRows.has(`${row.attendance_date}:${row.participant_id}`))}
              onChange={(event) => {
                setSelectedTargets(new Set());
                setSelectedAttendanceRows((current) => {
                  const next = new Set(current);
                  visibleRecapRows.forEach((row) => {
                    const key = `${row.attendance_date}:${row.participant_id}`;
                    if (event.target.checked) next.add(key);
                    else next.delete(key);
                  });
                  return next;
                });
              }}
            /></th>}
            <th>No</th><th className="report-recap-name">Nama</th><th className={tab === 'teachers' ? 'report-recap-position-left' : ''}>{tab === 'teachers' ? 'Jabatan' : 'Kelas'}</th>
            <th aria-sort={recapDateSort === 'desc' ? 'descending' : 'ascending'}>
              <button
                type="button"
                className="report-recap-date-sort"
                aria-label={`Urutan tanggal ${recapDateSort === 'desc' ? 'terbaru ke terlama' : 'terlama ke terbaru'}. Klik untuk mengubah.`}
                data-tooltip={`Urutan ${recapDateSort === 'desc' ? 'terbaru ke terlama' : 'terlama ke terbaru'}`}
                onClick={() => {
                  setRecapDateSort((current) => current === 'desc' ? 'asc' : 'desc');
                  setRecapPage(1);
                }}
              >
                <span>Tanggal</span>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 6h7M4 11h5M4 16h3M17 3v18m0-18-3 3m3-3 3 3m-3 15-3-3m3 3 3-3" />
                </svg>
              </button>
            </th>
            <th>Masuk</th>
            <th>Menit Telat</th><th>Keluar</th><th>Selisih Menit Keluar</th>
            <th>Total Kehadiran Bulanan</th><th>Total Menit Telat Bulanan</th>
            <th>Total Selisih Menit Keluar Bulanan</th><th>Aksi</th>
          </tr></thead>
          <tbody>
            {visibleRecapRows.map((row, index) => {
              const key = `${row.attendance_date}:${row.participant_id}`;
              const classroom = row.classroom_name || 'Tanpa kelas';
              const groupKey = `${row.attendance_date}:${classroom}`;
              const previousRow = visibleRecapRows[index - 1];
              const isGroupStart = tab === 'participants' &&
                (!previousRow || previousRow.attendance_date !== row.attendance_date ||
                  (previousRow.classroom_name || 'Tanpa kelas') !== classroom);
              const groupRows = isGroupStart
                ? visibleRecapRows.filter((item) => item.attendance_date === row.attendance_date &&
                  (item.classroom_name || 'Tanpa kelas') === classroom)
                : [];
              const groupParticipantCount = new Set(groupRows.map((item) => String(item.participant_id))).size;
              const groupCollapsed = tab === 'participants' && collapsedRecapGroups.has(groupKey);
              const target = {
                id: String(row.participant_id),
                name: row.participant_name,
                group: classroom,
                code: row.participant_code,
              };
              return <Fragment key={key}>
                {isGroupStart && <tr
                  className="report-matrix-group report-recap-group"
                  role="button"
                  tabIndex={0}
                  aria-expanded={!groupCollapsed}
                  aria-label={`${groupCollapsed ? 'Buka' : 'Tutup'} kelas ${classroom}, ${detailDateLabel(row.attendance_date)}`}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest('input, button')) return;
                    toggleRecapGroup(groupKey);
                  }}
                  onKeyDown={(event) => {
                    if ((event.target as HTMLElement).closest('input, button')) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      toggleRecapGroup(groupKey);
                    }
                  }}
                >
                  {canEdit && <td onClick={(event) => event.stopPropagation()}><input
                    type="checkbox"
                    aria-label={`Pilih semua absensi kelas ${classroom} tanggal ${row.attendance_date}`}
                    checked={groupRows.length > 0 && groupRows.every((item) =>
                      selectedAttendanceRows.has(`${item.attendance_date}:${item.participant_id}`))}
                    onChange={(event) => {
                      setSelectedTargets(new Set());
                      setSelectedAttendanceRows((current) => {
                        const next = new Set(current);
                        groupRows.forEach((item) => {
                          const itemKey = `${item.attendance_date}:${item.participant_id}`;
                          if (event.target.checked) next.add(itemKey);
                          else next.delete(itemKey);
                        });
                        return next;
                      });
                    }}
                  /></td>}
                  <td />
                  <td><div className="report-group-info"><div><strong>{classroom}</strong><span>{groupParticipantCount} peserta didik</span></div><button type="button" className={`report-group-toggle${groupCollapsed ? ' is-collapsed' : ''}`} aria-label={`${groupCollapsed ? 'Buka' : 'Tutup'} ${classroom}`} onClick={(event) => { event.stopPropagation(); toggleRecapGroup(groupKey); }}><i aria-hidden="true" /></button></div></td>
                  <td colSpan={10} className="report-recap-group-tail" />
                </tr>}
                {!groupCollapsed && <tr className="report-recap-row-enter" style={{ animationDelay: `${Math.min(index * 8, 600)}ms` }}>
                {canEdit && <td><input
                  type="checkbox"
                  aria-label={`Pilih absensi ${tab === 'teachers' ? 'pegawai' : ''} ${formatDisplayName(row.participant_name)} tanggal ${row.attendance_date}`}
                  checked={selectedAttendanceRows.has(key)}
                  onChange={(event) => {
                    setSelectedTargets(new Set());
                    setSelectedAttendanceRows((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  }}
                /></td>}
                <td>{visibleRecapRowNumbers[index]}</td>
                <td className="report-recap-name">{formatDisplayName(row.participant_name)}</td>
                <td className={tab === 'teachers' ? 'report-recap-position-left' : ''}>{row.classroom_name || '—'}</td>
                <td>{row.attendance_date || '—'}</td>
                <td>{timeLabel(row.check_in_at, timeZone)}</td>
                <td>{Number(row.late_minutes ?? row.menit_terlambat) || 0}</td>
                <td>{timeLabel(row.check_out_at, timeZone)}</td>
                <td>{minuteLabel(row.checkout_diff_minutes)}</td>
                <td>{recapPeriod === 'monthly' ? row.monthlyTotals.attendanceCount : '—'}</td>
                <td>{recapPeriod === 'monthly'
                  ? row.monthlyTotals.lateMinutes.toLocaleString('id-ID', { maximumFractionDigits: 1 })
                  : '—'}</td>
                <td>{recapPeriod === 'monthly' ? minuteLabel(row.monthlyTotals.checkoutDiffMinutes) : '—'}</td>
                <td className="report-recap-actions">
                  {tab === 'teachers' ? <>
                    <button type="button" className="button secondary small report-recap-icon-button" aria-label={`Lihat absensi ${formatDisplayName(row.participant_name)}`} data-tooltip="Lihat detail" onClick={() => openDetail(target, row.attendance_date)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></svg>
                    </button>
                    {canEdit && <button type="button" className="button danger small report-recap-icon-button" aria-label={`Hapus absensi ${formatDisplayName(row.participant_name)}`} data-tooltip="Hapus absensi" onClick={() => setAttendanceRowToDelete(row)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m3 4v5m6-5v5" /></svg>
                    </button>}
                  </> : <>
                    <button type="button" className="button secondary small report-recap-icon-button" aria-label={`Lihat absensi ${formatDisplayName(row.participant_name)}`} data-tooltip="Lihat detail" onClick={() => openDetail(target, row.attendance_date)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></svg>
                    </button>
                    {canEdit && <button type="button" className="button danger small report-recap-icon-button" aria-label={`Hapus absensi ${formatDisplayName(row.participant_name)}`} data-tooltip="Hapus absensi" onClick={() => setAttendanceRowToDelete(row)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m3 4v5m6-5v5" /></svg>
                    </button>}
                  </>}
                </td>
                </tr>}
              </Fragment>;
            })}
            {!visibleRecapRows.length && <tr><td colSpan={canEdit ? 13 : 12} className="empty">Belum ada data untuk filter ini.</td></tr>}
          </tbody>
        </table>
      </div>
      <TablePagination
        page={currentRecapPage}
        pageSize={pageSize}
        total={recapRows.length}
        itemLabel="catatan"
        onPageChange={setRecapPage}
      />
      {canEdit && selectedAttendanceRows.size > 0 && createPortal(<div className="report-selection-float no-print" role="region" aria-label="Aksi absensi terpilih">
        <div className="report-selection-count"><span>{selectedAttendanceRows.size}</span><strong>absensi terpilih</strong></div>
        <button type="button" className="report-selection-status" disabled={bulkStatusBusy || bulkClearAttendanceBusy} onClick={openBulkStatus}>Ubah status</button>
        <button type="button" className="report-selection-clear" disabled={bulkClearAttendanceBusy} onClick={() => void clearSelectedAttendanceRows()}>
          {bulkClearAttendanceBusy ? 'Memproses…' : 'Kosongkan terpilih'}
        </button>
        <button type="button" className="report-selection-cancel" aria-label="Batalkan pilihan absensi" disabled={bulkClearAttendanceBusy} onClick={() => setSelectedAttendanceRows(new Set())}>×</button>
      </div>, document.body)}
    </section>}

    {displayMode === 'compact' && <section className="report-matrix-section" key={tab}>
      <div
        className="report-matrix-scroll"
        ref={matrixScrollRef}
        onPointerDown={(event) => {
          if (event.pointerType !== 'touch') return;
          matrixWasDraggedRef.current = false;
          matrixPointerStartRef.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            scrollLeft: event.currentTarget.scrollLeft,
          };
        }}
        onPointerMove={(event) => {
          const start = matrixPointerStartRef.current;
          if (!start || start.pointerId !== event.pointerId) return;
          const deltaX = event.clientX - start.x;
          const deltaY = event.clientY - start.y;
          if (Math.abs(deltaY) > Math.abs(deltaX) && Math.abs(deltaY) > 8) {
            matrixPointerStartRef.current = null;
            return;
          }
          if (Math.abs(deltaX) > 8) {
            matrixWasDraggedRef.current = true;
            event.currentTarget.scrollLeft = start.scrollLeft - deltaX;
          }
        }}
        onPointerUp={() => { matrixPointerStartRef.current = null; }}
        onPointerCancel={() => { matrixPointerStartRef.current = null; }}
        onClickCapture={(event) => {
          if (!matrixWasDraggedRef.current) return;
          matrixWasDraggedRef.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onScroll={(event) => {
          const scrollbar = matrixScrollbarRef.current;
          if (scrollbar && scrollbar.scrollLeft !== event.currentTarget.scrollLeft) {
            scrollbar.scrollLeft = event.currentTarget.scrollLeft;
          }
        }}
      >
        {dates.length > 1 && <div className="report-matrix-month-sticky" aria-hidden="true">{monthGroups.map(([month]) => monthLabel(month)).join(' · ')}</div>}
        <table className="report-matrix-table"><thead>
        <tr><th rowSpan={2}><input type="checkbox" aria-label="Pilih semua target" checked={visibleTargets.length > 0 && visibleTargets.every((item) => selectedTargets.has(item.id))} onChange={(event) => setSelectedTargets(event.target.checked ? new Set(visibleTargets.map((item) => item.id)) : new Set())} /></th><th rowSpan={2}>No</th><th rowSpan={2}>{tab === 'teachers' ? 'Nama Pegawai' : 'Nama Peserta Didik'}</th>{dates.length > 1 && monthGroups.map(([month, monthDates]) => <th className="report-matrix-month-title" key={month} colSpan={monthDates.length}>{monthLabel(month)}</th>)}<th rowSpan={2}>Total Hadir</th></tr>
        <tr>{dates.map((date) => <th className={reportDateIsHoliday(date) ? 'report-date-disabled' : ''} key={date}>{dayHeader(date)}</th>)}</tr>
      </thead>
        {visibleGroups.map(([group, targets]) => {
          const employeeList = tab === 'teachers';
          const collapsed = !employeeList && collapsedGroups.has(group);
          return <tbody key={employeeList ? 'employees' : group}>
          {!employeeList && <tr
            className="report-matrix-group"
            role="button"
            tabIndex={0}
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? 'Buka' : 'Tutup'} kelompok ${group}`}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('input, button')) return;
              toggleCollapsedGroup(group);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggleCollapsedGroup(group);
              }
            }}
          >
            <td onClick={(event) => event.stopPropagation()}><input type="checkbox" aria-label={`Pilih ${group}`} checked={targets.every((item) => selectedTargets.has(item.id))} onChange={() => toggleGroup(targets)} /></td>
            <td />
            <td><div className="report-group-info"><div><strong>{group}</strong><span>{targets.length} peserta didik</span></div><button type="button" className={`report-group-toggle${collapsed ? ' is-collapsed' : ''}`} aria-label={`${collapsed ? 'Buka' : 'Tutup'} ${group}`} onClick={(event) => { event.stopPropagation(); toggleCollapsedGroup(group); }}><i aria-hidden="true" /></button></div></td>
            <td colSpan={dates.length} />
            <td />
          </tr>}
          {(employeeList || !collapsed || collapsingGroups.has(group)) && targets.map((target, targetIndex) => {
            const presentCount = dates.filter((date) => isPresentStatus(rowFor(target.id, date))).length;
            const attendanceDateCount = eventMode ? eventCompletedDateCount : dates.length;
            const percentage = attendanceDateCount ? Math.round((presentCount / attendanceDateCount) * 100) : 0;
            const closing = collapsingGroups.has(group);
            return (
              <tr
                className={`report-matrix-target-row${closing ? ' is-closing' : ''}`}
                style={closing ? undefined : { animationDelay: `${Math.min(targetIndex * 8, 600)}ms` }}
                key={target.id}
              >
                <td><input type="checkbox" aria-label={`Pilih ${tab === 'teachers' ? 'pegawai' : ''} ${target.name}`} checked={selectedTargets.has(target.id)} onChange={() => toggleTarget(target.id)} /></td>
                <td>{targetIndex + 1}</td>
                <td><strong>{target.name}</strong>{!employeeList && <small>{target.group}</small>}</td>
                {dates.map((date) => {
                  const row = rowFor(target.id, date);
                  const holiday = reportDateIsHoliday(date);
                  const eventPending = Boolean(eventMode && !completedEventDateSet.has(date) && !row?.check_in_at);
                  const future = eventMode ? eventPending : date > today;
                  const disabled = holiday || future;
                  const tooltip = holiday
                    ? 'Tanggal libur atau bukan hari kerja'
                    : eventPending
                      ? 'Event belum dilaksanakan'
                      : future
                        ? 'Tanggal belum terlewati'
                      : statusTooltip(row, timeZone);
                  return (
                    <td className={holiday ? 'report-date-holiday' : ''} key={date}>
                      <button
                        type="button"
                        className="report-status-button"
                        disabled={disabled}
                        data-tooltip={tooltip}
                        aria-label={`${target.name}, ${detailDateLabel(date)}, ${eventPending ? 'Event belum dilaksanakan' : disabled ? 'Tidak dapat diubah' : statusLabel(row)}`}
                        onClick={() => openDetail(target, date)}
                      >
                        <span className={`report-status-code ${holiday ? 'is-holiday' : future ? 'is-future' : statusClass(row)}`}>{holiday || eventPending ? '-' : statusCode(row)}</span>
                      </button>
                    </td>
                  );
                })}
                <td>{presentCount}/{attendanceDateCount} ({percentage}%)</td>
              </tr>
            );
          })}
        </tbody>;
        })}
        {!visibleTargets.length && <tbody><tr><td colSpan={dates.length + 4} className="empty">Belum ada data untuk filter ini.</td></tr></tbody>}
        {visibleTargets.length > 0 && <tbody><tr className="report-matrix-total"><td /><td /><td><strong>Total hadir per tanggal</strong></td>{dates.map((date) => {
          const count = visibleTargets.filter((target) => isPresentStatus(rowFor(target.id, date))).length;
          return <td className={reportDateIsHoliday(date) ? 'report-date-holiday' : ''} key={date}>{reportDateIsHoliday(date) ? '-' : count}</td>;
        })}<td>{visibleTargets.reduce((sum, target) =>
          sum + dates.filter((date) => isPresentStatus(rowFor(target.id, date))).length, 0)}/{visibleTargets.length * (eventMode ? eventCompletedDateCount : dates.length)}</td></tr></tbody>}
      </table></div>
      <div className="report-matrix-horizontal-scrollbar-track">
        <div
          className="report-matrix-horizontal-scrollbar"
          ref={matrixScrollbarRef}
          role="region"
          aria-label="Gulir tabel ke samping"
          tabIndex={0}
          onScroll={(event) => {
            const matrix = matrixScrollRef.current;
            if (matrix && matrix.scrollLeft !== event.currentTarget.scrollLeft) {
              matrix.scrollLeft = event.currentTarget.scrollLeft;
            }
          }}
        >
          <div aria-hidden="true" style={{ width: `${matrixScrollableWidth}px` }} />
        </div>
      </div>
      <TablePagination
        page={currentPage}
        pageSize={pageSize}
        total={targetRows.length}
        itemLabel={tab === 'teachers' ? 'pegawai' : 'peserta didik'}
        onPageChange={setPage}
      />
      <div className="report-status-legend"><span>Keterangan status:</span>{(['hadir', 'alfa', 'sakit', 'izin', 'terlambat', 'pulang_cepat', 'berlangsung'] as StatusKey[]).map((key) => <span key={key}><b className={`report-status-${key}`}>{STATUS_META[key].code}</b>{STATUS_META[key].label}</span>)}</div>
    </section>}
    {canEdit && selectedTargets.size > 0 && createPortal(<div className="report-selection-float no-print" role="region" aria-label="Aksi item terpilih">
      <div className="report-selection-count"><span>{selectedTargets.size}</span><strong>{tab === 'teachers' ? 'pegawai' : 'peserta'} terpilih</strong></div>
      <button type="button" className="report-selection-status" disabled={bulkStatusBusy || bulkClearBusy} onClick={openBulkStatus}>Ubah status</button>
      <button type="button" className="report-selection-clear" disabled={bulkClearBusy} onClick={() => void clearSelectedTargets()}>{bulkClearBusy ? 'Memproses…' : 'Kosongkan terpilih'}</button>
      <button type="button" className="report-selection-cancel" aria-label="Batalkan pilihan" disabled={bulkClearBusy} onClick={() => setSelectedTargets(new Set())}>×</button>
    </div>, document.body)}
    {bulkUndoPayloads.length > 0 && createPortal(<div className="report-undo-float no-print" role="status">
      <span>{bulkUndoError || `${bulkUndoPayloads.length} perubahan status terakhir dapat dibatalkan selama halaman ini terbuka`}</span>
      <button type="button" disabled={bulkUndoBusy || bulkStatusBusy} onClick={() => void undoBulkStatus()}>{bulkUndoBusy ? 'Memulihkan…' : 'Batalkan'}</button>
      <button type="button" aria-label="Tutup pemberitahuan pembatalan" disabled={bulkUndoBusy} onClick={() => setBulkUndoPayloads([])}>×</button>
    </div>, document.body)}
    {detailTarget && createPortal(<div className="report-detail-backdrop" role="presentation">
      <section className="report-detail-modal" role="dialog" aria-modal="true" aria-labelledby="report-detail-title">
        <div className="report-detail-heading">
          <div><h2 id="report-detail-title">Detail Absensi</h2><p>{detailDateLabel(detailTarget.date)}</p></div>
          <button type="button" aria-label="Tutup Detail Absensi" onClick={closeDetail}>×</button>
        </div>
        <div className="report-detail-person">
          <span>{formatDisplayName(detailTarget.name).split(/\s+/).map((word) => word[0]).join('').slice(0, 2).toLocaleUpperCase()}</span>
          <div><strong>{formatDisplayName(detailTarget.name)}</strong><small>{detailTarget.code ? `${tab === 'teachers' ? 'ID Pegawai' : 'NIS / ID'} ${detailTarget.code}` : detailTarget.group}</small></div>
        </div>
        {detailEditMode && <div className="report-detail-edit">
          <label>Jam Clock-in<ClockTimePicker ariaLabel="Jam Clock-in" value={detailCheckIn} onChange={setDetailCheckIn} /></label>
          <label>Jam Clock-out<ClockTimePicker ariaLabel="Jam Clock-out" value={detailCheckOut} onChange={setDetailCheckOut} /></label>
        </div>}
        {<div className="report-detail-status-edit">
          <label>Status kehadiran
            <SearchableDropdown
              value={detailStatus}
              disabled={!detailEditMode}
              showSearch={false}
              ariaLabel="Status kehadiran"
              placeholder="Pilih status"
              searchPlaceholder="Cari status"
              options={[
                { value: 'default', label: 'Default / sesuai waktu' },
                { value: 'sakit', label: 'Sakit' },
                { value: 'izin', label: 'Izin' },
              ]}
              onChange={(value) => {
                const status = value as 'default' | 'sakit' | 'izin';
                setDetailStatus(status);
                if (status === 'sakit' || status === 'izin') {
                  setDetailCheckIn('');
                  setDetailCheckOut('');
                }
              }}
            />
          </label>
        </div>}
        {tab === 'participants' && <label className="report-detail-note">Catatan / alasan perubahan (opsional)
          <textarea value={detailNote} maxLength={300} onChange={(event) => setDetailNote(event.target.value)} placeholder="Contoh: Koreksi lupa absen, izin keluar/pulang, atau dispensasi" />
        </label>}
        <div className="report-detail-times">
          <article><span>Clock-in</span><strong>{timeLabel(detailAttendanceRow?.check_in_at, timeZone)}</strong><small>{clockInDetailLabel(detailAttendanceRow)}</small></article>
          <article><span>Clock-out</span><strong>{timeLabel(detailAttendanceRow?.check_out_at, timeZone)}</strong><small>{clockOutDetailLabel(detailAttendanceRow)}</small></article>
          <article><span>Izin keluar</span><strong>{detailPermissionRows.length
            ? detailPermissionRows.map((row) => timeLabel(row.permission_out_at, timeZone)).join(', ')
            : '—'}</strong><small>{detailPermissionRows.length ? 'Tercatat' : 'Tidak ada catatan izin'}</small></article>
          <article><span>Masuk kembali</span><strong>{detailPermissionRows
            .filter((row) => row.permission_in_at)
            .map((row) => timeLabel(row.permission_in_at, timeZone))
            .join(', ') || '—'}</strong><small>{detailPermissionRows.some((row) => row.permission_in_at)
              ? 'Tercatat'
              : detailPermissionRows.length ? 'Belum kembali' : 'Tidak ada catatan izin'}</small></article>
          <article><span>Izin pulang</span><strong>{detailAttendanceRow?.check_out_event_type === 'permission_check_out'
            ? timeLabel(detailAttendanceRow.check_out_at, timeZone)
            : '—'}</strong><small>{detailAttendanceRow?.check_out_event_type === 'permission_check_out'
              ? 'Tercatat'
              : 'Tidak ada catatan izin pulang'}</small></article>
        </div>
        <div className="report-detail-actions">
          {tab === 'participants' && <button type="button" className="button danger" disabled={detailBusy} onClick={() => void clearDetail()}>{detailBusy ? 'Memproses…' : 'Kosongkan'}</button>}
          {detailEditMode
            ? <><button type="button" className="button secondary" disabled={detailBusy} onClick={() => setDetailEditMode(false)}>Batal edit</button><button type="button" className="button primary" disabled={detailBusy} onClick={() => void updateDetail()}>{detailBusy ? 'Menyimpan…' : 'Simpan perubahan'}</button></>
            : <button type="button" className="button primary" disabled={detailBusy} onClick={() => setDetailEditMode(true)}>Ubah Absensi</button>}
        </div>
      </section>
    </div>, document.body)}
    {bulkStatusModalOpen && createPortal(<div className="report-bulk-status-backdrop" role="presentation">
      <section className="report-bulk-status-modal" role="dialog" aria-modal="true" aria-labelledby="report-bulk-status-title">
        <div className="report-detail-heading">
          <div><h2 id="report-bulk-status-title">{bulkSelectMissingMode ? 'Pilih yang Belum Hadir' : 'Ubah Status Kehadiran'}</h2><p>{effectiveBulkTargetIds.length} {tab === 'teachers' ? 'pegawai' : 'peserta didik'} · {bulkStatusEntries.length} catatan</p></div>
          <button type="button" aria-label="Tutup ubah status" disabled={bulkStatusBusy} onClick={() => setBulkStatusModalOpen(false)}>×</button>
        </div>
        {bulkSelectMissingMode && <p className="report-bulk-status-help">Orang yang belum hadir pada tanggal mulai akan dipilih dari hasil pencarian dan filter kelas saat ini.</p>}
        <div className="report-bulk-status-dates">
          <label>Rentang tanggal<CustomDateRangePicker
            from={bulkStatusDate}
            to={bulkStatusDateTo}
            min="1900-01-01"
            max="2100-12-31"
            disabled={bulkStatusBusy}
            onChange={(from, to) => {
            setBulkStatusDate(from);
            setBulkStatusDateTo(to);
            setBulkStatusOverwriteConfirmed(false);
          }} /></label>
        </div>
        <p className="report-bulk-status-help">Tanggal dapat mencakup hari ke depan. Rentang maksimal 31 hari dan 500 catatan per proses; data yang sudah ada hanya diganti jika opsi penimpaan diaktifkan.</p>
        <label>Status baru<SearchableDropdown
          value={bulkStatus}
          options={[
            { value: 'sakit', label: 'Sakit' },
            { value: 'izin', label: 'Izin' },
          ]}
          placeholder="Pilih status"
          searchPlaceholder="Cari status"
          ariaLabel="Pilih status kehadiran baru"
          disabled={bulkStatusBusy}
          showSearch={false}
          className="report-bulk-status-dropdown"
          onChange={(value) => setBulkStatus(value as 'sakit' | 'izin')}
        /></label>
        <label>Catatan / alasan (opsional)<textarea value={bulkStatusNote} maxLength={300} disabled={bulkStatusBusy} onChange={(event) => setBulkStatusNote(event.target.value)} placeholder="Contoh: Surat izin / keterangan sakit" /></label>
        <div className="report-bulk-status-preview">
          <strong>Pratinjau perubahan</strong>
          <span>{bulkApplyEntries.length} catatan akan diubah · {bulkConflictCount} sudah memiliki absensi</span>
          {!bulkApplyEntries.length && <small>Semua catatan pada pilihan ini sudah tercatat. Pilih opsi ganti status jika ingin melanjutkan.</small>}
          {!!effectiveBulkTargetIds.length && <small>{effectiveBulkTargetIds.slice(0, 4).map((id) => targetRows.find((target) => target.id === id)?.name ?? id).join(', ')}{effectiveBulkTargetIds.length > 4 ? `, dan ${effectiveBulkTargetIds.length - 4} lainnya` : ''}</small>}
        </div>
        <label className="report-bulk-status-policy"><input type="radio" name="bulk-status-policy" checked={!bulkStatusOverwrite} disabled={bulkStatusBusy} onChange={() => { setBulkStatusOverwrite(false); setBulkStatusOverwriteConfirmed(false); }} /><span>Lewati tanggal yang sudah memiliki catatan</span></label>
        <label className="report-bulk-status-policy"><input type="radio" name="bulk-status-policy" checked={bulkStatusOverwrite} disabled={bulkStatusBusy} onChange={() => { setBulkStatusOverwrite(true); setBulkStatusOverwriteConfirmed(false); }} /><span>Ganti status pada tanggal yang sudah memiliki catatan</span></label>
        {bulkStatusOverwrite && bulkConflictCount > 0 && <label className="report-bulk-status-confirm"><input type="checkbox" checked={bulkStatusOverwriteConfirmed} disabled={bulkStatusBusy} onChange={(event) => setBulkStatusOverwriteConfirmed(event.target.checked)} /><span>Saya paham {bulkConflictCount} catatan absensi akan diganti.</span></label>}
        {bulkStatusError && <p className="report-bulk-status-error" role="alert">{bulkStatusError}</p>}
        <div className="report-detail-actions">
          <button type="button" className="button secondary" disabled={bulkStatusBusy} onClick={() => setBulkStatusModalOpen(false)}>Batal</button>
          <button type="button" className="button primary" disabled={bulkStatusBusy || !effectiveBulkTargetIds.length || !bulkApplyEntries.length} onClick={() => void applyBulkStatus()}>{bulkStatusBusy ? 'Memproses…' : `Terapkan ${bulkApplyEntries.length} catatan`}</button>
        </div>
      </section>
    </div>, document.body)}
    {attendanceRowToDelete && createPortal(<div className="report-delete-confirm-backdrop" role="presentation">
      <section className="report-delete-confirm" role="alertdialog" aria-modal="true" aria-labelledby="report-delete-confirm-title">
        <h2 id="report-delete-confirm-title">Hapus absensi?</h2>
        <p>Hapus catatan absensi {formatDisplayName(attendanceRowToDelete.participant_name)} pada {detailDateLabel(attendanceRowToDelete.attendance_date)}? Tindakan ini tidak dapat dibatalkan.</p>
        <div className="report-delete-confirm-actions">
          <button type="button" className="button secondary" disabled={deleteConfirmBusy} onClick={() => setAttendanceRowToDelete(null)}>Batal</button>
          <button type="button" className="button danger" disabled={deleteConfirmBusy} onClick={() => void confirmAttendanceDelete()}>{deleteConfirmBusy ? 'Menghapus…' : 'Hapus'}</button>
        </div>
      </section>
    </div>, document.body)}
  </section>;
}

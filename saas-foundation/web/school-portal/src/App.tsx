import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { BrowserMultiFormatReader } from '@zxing/browser';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Network } from '@capacitor/network';
import { Share } from '@capacitor/share';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { createPortal } from 'react-dom';
import type { Worksheet } from 'exceljs';
import QRCode from 'qrcode';
import { appendActivityLog, readActivityLogs, type ActivityLogEntry } from './activityLog';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  attendanceEventTypeForMode,
  calculateAttendance,
  createQueuedScan,
  hasPermissionOutBeforeReturn,
  isEarlyCheckout,
  mergeDailyAttendanceState,
  remainingScanCooldownMs,
  shouldApplyAttendanceCooldown,
} from './core/attendance.js';
import { renderStudentCards, type PrintableStudentCard } from './core/student-cards.js';
import { renderEmployeeCards, type PrintableEmployeeCard } from './core/employee-cards.js';
import {
  createDefaultStudentCardHeader,
  DEFAULT_STUDENT_CARD_DESIGN,
  normalizeStudentCardDesign,
  type StudentCardHeaderDesign,
  type StudentCardDesign,
} from './core/student-card-design.js';
import { extractSchoolAccessToken } from './core/auth-session.js';
import {
  cameraRotationForScreen,
  normalizeCameraRotation,
  rotateCameraByQuarterTurn,
} from './core/camera-orientation.js';
import { getDefaultPage, getPageFromLocation, getPathForPage, isMobileEnvironment } from './core/navigation.js';
import ActivityLogPanel from './components/ActivityLogPanel';
import AcademicYearManager, { type AcademicYearCopyOptions } from './components/AcademicYearManager';
import AttendanceSettingsPanel from './components/AttendanceSettingsPanel';
import BulkStudentTransitionModal from './components/BulkStudentTransitionModal';
import ClockTimePicker from './components/ClockTimePicker';
import CustomSchedulePanel, {
  type CustomEventAttendanceExport,
  type CustomEventAttendanceRow,
  type CustomScheduleParticipant,
} from './components/CustomSchedulePanel';
import DatePicker from './components/DatePicker';
import PhoneDisplay from './components/PhoneDisplay';
import ParticipantPhotoInput from './components/ParticipantPhotoInput';
import ProfilePhotoInput from './components/ProfilePhotoInput';
import StudentCardDesigner from './components/StudentCardDesigner';
import EmployeeCardDesigner from './components/EmployeeCardDesigner';
import StudentCardHeaderEditor from './components/StudentCardHeaderEditor';
import SearchableDropdown from './components/SearchableDropdown';
import TablePagination, { TABLE_PAGE_SIZE } from './components/TablePagination';
import TrashPanel, { type LocalTrashItem } from './components/TrashPanel';
import ReportDashboardPanel, {
  type AttendanceExportOptions,
  type AttendanceUpdatePayload,
  type BulkAttendanceUpdateResult,
} from './components/ReportDashboardPanel';
import {
  createOfflineSyncManager,
  isNetworkUnavailableError,
  NetworkUnavailableError,
} from './core/offline-sync.js';
import { formatDisplayName } from './core/presentation';

const DEFAULT_API_BASE = 'https://saas-backend-production-82a0b10c.up.railway.app/api';
const DocumentSaver = registerPlugin<{
  saveFile(options: {
    filename: string;
    mimeType: string;
    data: string;
  }): Promise<{ canceled: boolean; uri?: string }>;
}>('DocumentSaver');
const API_BASE = (
  import.meta.env.VITE_API_BASE_URL ||
  (Capacitor.isNativePlatform() || import.meta.env.PROD ? DEFAULT_API_BASE : '/api')
).replace(/\/$/, '');
const DEFAULT_WHATSAPP_GATEWAY_URL = 'https://gateway-production-a1168195.up.railway.app/api/send-message';
const SESSION_KEY = 'saas_school_session';
const PLATFORM_APPLICATION_NAME_KEY = 'saas_platform_application_name';
const PLATFORM_LOGO_KEY = 'saas_platform_logo';
const EXCELJS_CHUNK_RELOAD_KEY = 'saas_school_exceljs_chunk_reloaded';
const SCHOOL_IDENTITY_EXTRA_KEY_PREFIX = 'saas_school_identity_extra';
const NOTIFICATION_READ_KEY_PREFIX = 'ruang_hadir_notification_read';
const NOTIFICATION_DISMISSED_KEY_PREFIX = 'ruang_hadir_notification_dismissed';
let attendanceSpeechGeneration = 0;

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  if (sessionStorage.getItem(EXCELJS_CHUNK_RELOAD_KEY)) {
    sessionStorage.removeItem(EXCELJS_CHUNK_RELOAD_KEY);
    return;
  }
  sessionStorage.setItem(EXCELJS_CHUNK_RELOAD_KEY, '1');
  window.location.reload();
});

async function loadExcelJS() {
  const { default: ExcelJS } = await import('exceljs');
  sessionStorage.removeItem(EXCELJS_CHUNK_RELOAD_KEY);
  return ExcelJS;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Logo platform gagal dikonversi.'));
    reader.readAsDataURL(blob);
  });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const dataUrl = await blobToDataUrl(blob);
  const separatorIndex = dataUrl.indexOf(',');
  if (separatorIndex < 0) throw new Error('File Excel gagal dikonversi.');
  return dataUrl.slice(separatorIndex + 1);
}

type SettingsModule = 'identity' | 'scanner' | 'attendance' | 'schedule' | 'custom-schedule' | 'card-design' | 'employee-card-design' | 'card-header' | 'gateway' | 'backup' | 'trash' | 'activity-log';
type Page = 'dashboard' | 'scanner' | 'reports' | 'participants' | 'classrooms' | 'extracurriculars' | 'academic-years' | `settings-${SettingsModule}` | 'roles' | 'accounts' | 'downloads' | 'billing';
type ScannerMenuTarget = Page | 'manual-attendance' | 'reset-history' | 'attendance-mode';
type ScannerAttendanceMode = 'regular' | 'event';
interface CustomAttendanceEvent {
  id: string;
  name: string;
  active: boolean;
  startDate: string;
  endDate: string;
  weekdays: number[];
  target: 'school' | 'classes' | 'extracurricular';
  classTargets: Array<{ id: string }>;
  extracurricularTargets: Array<{ id: string }>;
}
type Permission =
  | 'dashboard.read'
  | 'dashboard.view'
  | 'attendance.read'
  | 'attendance.view'
  | 'attendance.export'
  | 'attendance.edit'
  | 'participants.read'
  | 'participants.view'
  | 'participants.manage'
  | 'participants.edit'
  | 'participants.delete'
  | 'participants.qr.print'
  | 'settings.operational.manage'
  | 'settings.operational.view'
  | 'settings.operational.edit'
  | 'attendance.excuse.manage'
  | 'scanner.use'
  | 'school.users.manage'
  | 'school.users.view'
  | 'school.users.edit'
  | 'school.users.delete'
  | 'school.roles.manage'
  | 'school.roles.view'
  | 'school.roles.edit'
  | 'school.roles.delete';
type RoleAction = 'view' | 'edit' | 'delete';
interface RolePermissionGroup {
  key: string;
  label: string;
  view: Permission;
  edit?: Permission;
  delete?: Permission;
}
interface GoogleSheetsSettings {
  web_app_url: string;
  is_enabled: boolean;
  is_configured: boolean;
  secret_hint: string;
  last_sync_at: string | null;
  sync_error: string | null;
  permission_record_count?: number;
}
type SchoolTheme = 'current' | 'orange' | 'white' | 'white_blue' | 'white_orange';
interface SchoolBranding {
  application_name: string;
  logo_data_url: string | null;
  theme: SchoolTheme;
  card_back_text: string;
  card_design: StudentCardDesign;
}

const DEFAULT_CARD_BACK_TEXT = [
  'Kartu tanda pelajar ini wajib dibawa setiap hari ke sekolah.',
  'Kartu tanda pelajar ini tidak dapat dipindahtangankan.',
  'Apabila menemukan kartu ini, harap dikembalikan ke alamat sekolah.',
  'Kartu tanda pelajar ini berlaku selama menjadi peserta didik.',
].join('\n');
function schoolThemeFromValue(value: string): SchoolTheme | null {
  switch (value) {
    case 'current':
    case 'orange':
    case 'white':
    case 'white_blue':
    case 'white_orange':
      return value;
    default:
      return null;
  }
}
const ROLE_PERMISSION_GROUPS: RolePermissionGroup[] = [
  { key: 'dashboard', label: 'Ringkasan', view: 'dashboard.view' },
  { key: 'attendance', label: 'Rekap absensi', view: 'attendance.view', edit: 'attendance.edit' },
  { key: 'participants', label: 'Peserta & kelas', view: 'participants.view', edit: 'participants.edit', delete: 'participants.delete' },
  { key: 'settings', label: 'Pengaturan', view: 'settings.operational.view', edit: 'settings.operational.edit' },
  { key: 'users', label: 'Akun sekolah', view: 'school.users.view', edit: 'school.users.edit', delete: 'school.users.delete' },
  { key: 'roles', label: 'Role & izin', view: 'school.roles.view', edit: 'school.roles.edit', delete: 'school.roles.delete' },
  { key: 'scanner', label: 'Scanner', view: 'scanner.use' },
];
const LEGACY_PERMISSION_EXPANSIONS: Partial<Record<Permission, Permission[]>> = {
  'dashboard.read': ['dashboard.view'],
  'attendance.read': ['attendance.view'],
  'attendance.excuse.manage': ['attendance.edit'],
  'participants.read': ['participants.view'],
  'participants.manage': ['participants.view', 'participants.edit', 'participants.delete'],
  'settings.operational.manage': ['settings.operational.view', 'settings.operational.edit'],
  'school.users.manage': ['school.users.view', 'school.users.edit', 'school.users.delete'],
  'school.roles.manage': ['school.roles.view', 'school.roles.edit', 'school.roles.delete'],
};
const LEGACY_PERMISSION_KEYS = new Set(Object.keys(LEGACY_PERMISSION_EXPANSIONS));
const VIEW_PERMISSION_DEPENDENCIES: Partial<Record<Permission, Permission[]>> = {
  'attendance.export': ['attendance.view'],
  'attendance.edit': ['attendance.view'],
  'participants.edit': ['participants.view'],
  'participants.delete': ['participants.view'],
  'settings.operational.edit': ['settings.operational.view'],
  'school.users.edit': ['school.users.view', 'school.roles.view'],
  'school.users.delete': ['school.users.view'],
  'school.roles.edit': ['school.roles.view'],
  'school.roles.delete': ['school.roles.view'],
};

function normalizeRolePermissions(value: unknown): Permission[] {
  const permissions = new Set(Array.isArray(value)
    ? value.filter((permission): permission is Permission => typeof permission === 'string')
    : []);
  for (const [legacy, expanded] of Object.entries(LEGACY_PERMISSION_EXPANSIONS)) {
    if (permissions.has(legacy as Permission)) {
      for (const permission of expanded ?? []) permissions.add(permission);
    }
    for (const [permission, dependencies] of Object.entries(VIEW_PERMISSION_DEPENDENCIES)) {
      if (permissions.has(permission as Permission)) {
        for (const dependency of dependencies ?? []) permissions.add(dependency);
      }
    }
  }
  return [...permissions];
}

function hasPermission(permissions: Permission[], permission: Permission): boolean {
  return normalizeRolePermissions(permissions).includes(permission);
}

function currentRolePermissions(permissions: Permission[]): Permission[] {
  return permissions.filter((permission) => !LEGACY_PERMISSION_KEYS.has(permission));
}

function updateRolePermission(
  permissions: Permission[],
  group: RolePermissionGroup,
  action: RoleAction,
  enabled: boolean,
): Permission[] {
  const next = new Set(currentRolePermissions(normalizeRolePermissions(permissions)));
  const permission = group[action];
  if (!permission) return [...next];
  if (enabled) {
    next.add(permission);
    if (action !== 'view') next.add(group.view);
    if (group.key === 'attendance' && action === 'edit') next.add('attendance.export');
  } else {
    next.delete(permission);
    if (group.key === 'attendance' && action === 'edit') next.delete('attendance.export');
    if (action === 'view') {
      if (group.edit) next.delete(group.edit);
      if (group.delete) next.delete(group.delete);
      if (group.key === 'attendance') next.delete('attendance.export');
    }
  }
  return [...next];
}

interface SchoolInfo {
  id: string | number;
  name: string;
  school_code: string;
  subscription_status?: string;
  subscription_expired?: boolean;
  timezone?: string;
}
interface UserInfo {
  id: string | number;
  username?: string;
  display_name: string;
  role_name: string;
  role_key?: string;
  classroom_id?: string | null;
  whatsapp_phone?: string | null;
  profile_photo_data?: string | null;
  permissions: Permission[];
}
interface StaffExtra {
  name: string;
  position: string;
  phone: string;
  nip: string;
  qr_code?: string;
  gender?: string;
  photo_data?: string | null;
  is_local?: boolean;
  id?: string;
}
interface EmployeeRecord {
  id: string;
  name: string;
  position: string;
  phone: string | null;
  employee_code: string | null;
  qr_code: string;
  gender: 'Laki-laki' | 'Perempuan' | null;
  photo_data?: string | null;
  is_active: boolean | number;
}
interface EmployeePositionRecord {
  id: string;
  name: string;
}
interface LocalEmployeeTrashRecord {
  id: string;
  staff: StaffExtra;
  deletedAt: string;
  actorName: string;
}
interface SchoolSession { token: string; school: SchoolInfo; user: UserInfo }
interface BillingData {
  billing_email: string | null;
  subscription: { status: string; trial_ends_at: string | null; expires_at: string | null; expired: boolean };
  prices: { monthly: number; lifetime: number };
  providers: { xendit: boolean; duitku: boolean; kasera: boolean; qris: boolean };
  qris_image_data_url: string;
  orders: Array<{
    order_id: string;
    provider: 'xendit' | 'duitku' | 'kasera' | 'qris';
    plan: 'monthly' | 'lifetime';
    amount: number;
    payment_method: string | null;
    status: 'pending' | 'paid' | 'expired' | 'failed';
    checkout_url: string | null;
    created_at: string;
    proof_status: 'pending' | 'approved' | 'rejected' | null;
    review_note: string | null;
  }>;
}
interface PaymentMethod { code: string; name: string; fee: number }
interface Participant {
  id: string;
  participant_code: string;
  full_name: string;
  classroom_id: string;
  classroom_name: string;
  qr_code: string;
  participant_phone?: string | null;
  is_active?: boolean | number | string;
  nisn?: string;
  birth_place?: string | null;
  birth_date?: string | null;
  gender?: 'Laki-laki' | 'Perempuan' | '';
  address?: string | null;
  photo_data?: string | null;
}
interface ScannableEmployee {
  id: string;
  full_name: string;
  qr_code: string;
  classroom_id?: string | null;
  is_active?: boolean | number | string;
}
interface Classroom {
  id: string;
  name: string;
  unit_id: string;
  unit_name?: string;
  grade_level?: string;
  type?: string;
  teacher_name?: string;
  is_active?: boolean | number | string;
}
interface Extracurricular {
  id: string;
  name: string;
  description: string;
  category?: string;
  day?: string;
  start_time?: string;
  end_time?: string;
  quota?: number;
  instructor_type?: 'internal' | 'external';
  instructor_name?: string;
  member_ids?: string[];
}
interface WeeklySchedule {
  weekday: number;
  is_working_day: boolean | number;
  check_in_deadline: string;
  lateness_tolerance_minutes: number;
  check_out_start: string;
}
interface Holiday { date: string; name: string }
interface OperationalSettings {
  timezone: string;
  check_in_deadline: string;
  lateness_tolerance_minutes: number;
  check_out_start: string;
  enforce_check_out_start: boolean;
  scan_cooldown_minutes: number;
  scan_welcome_message: string;
  scan_success_message: string;
  scan_failure_message: string;
  weekly_schedules: WeeklySchedule[];
  holidays: Holiday[];
  participant_overrides: ParticipantSchedule[];
  staff_overrides: StaffSchedule[];
  scanner_pin_configured?: boolean;
}
interface ParticipantSchedule {
  participant_id: string | number;
  weekday: number;
  check_in_deadline?: string | null;
  check_out_start?: string | null;
}
interface StaffSchedule {
  user_id: string | number;
  weekday: number;
  check_in_deadline?: string | null;
  check_out_start?: string | null;
}
type ScheduleOverride = Pick<ParticipantSchedule, 'weekday'> &
  Partial<Pick<ParticipantSchedule, 'check_in_deadline' | 'check_out_start'>>;
type PendingSettingsOperation =
  | {
    id: 'operational';
    revision: string;
    kind: 'operational';
    academic_year_label?: string;
    payload: OperationalSettings;
  }
  | {
    id: string;
    revision: string;
    kind: 'participant-schedule';
    academic_year_label?: string;
    participant_id: string;
    overrides: ScheduleOverride[];
  }
  | {
    id: string;
    revision: string;
    kind: 'staff-schedule';
    academic_year_label?: string;
    user_id: string;
    overrides: ScheduleOverride[];
  };
interface ParticipantImportResult {
  imported: number;
  skipped: number;
  results: Array<{
    row: number;
    participant_code?: string;
    status: 'imported' | 'skipped';
    reason?: string;
  }>;
}
interface ParticipantImportDraft {
  source_row: string;
  participant_code: string;
  full_name: string;
  birth_place: string;
  birth_date: string;
  gender: string;
  address: string;
  classroom_id: string;
  qr_code: string;
  participant_phone: string;
}
interface ReportRow {
  attendance_date: string;
  participant_id: string;
  participant_name: string;
  participant_code: string;
  classroom_name: string;
  check_in_at?: string | null;
  check_out_at?: string | null;
  check_out_event_type?: string | null;
  checkout_diff_minutes?: number | null;
  attendance_status?: string;
  late_minutes?: number;
  menit_terlambat?: number;
  note?: string | null;
}
interface MonthlyReportRow extends ReportRow {
  monthly_attendance_count: number;
  monthly_late_minutes: number;
  monthly_checkout_diff_minutes: number;
}
interface PermissionReportRow {
  id: string;
  return_id: string | null;
  attendance_date: string;
  participant_id: string;
  participant_name: string;
  participant_code: string;
  classroom_name: string;
  permission_out_at: string;
  permission_in_at: string | null;
  duration_minutes: number | null;
  duration_ms: number | null;
}
interface MonthlyPermissionReportRow extends PermissionReportRow {
  monthly_duration_minutes: number;
  monthly_permission_count: number;
}
interface SchoolWhatsappGatewaySettings {
  endpoint_url: string;
  is_enabled: boolean;
  is_configured: boolean;
  token_hint: string;
  last_test_at: string | null;
  last_test_status: 'success' | 'failed' | 'accepted' | null;
  last_test_message: string | null;
  late_notifications?: {
    pending: number;
    sending: number;
    failed: number;
    participants_without_phone: number;
    latest_error: string | null;
  };
}
interface QueuedScan {
  id_unik: string;
  sekolah_id: string;
  id_peserta: string;
  person_type?: 'employee';
  participant_name?: string;
  id_perangkat: string | null;
  jenis_absen: 'check_in' | 'check_out' | 'permission_check_out' | 'permission_out' | 'permission_in' | 'custom_event';
  custom_event_id?: string;
  custom_event_name?: string;
  scan_method?: 'SCAN_QR' | 'MANUAL_INPUT';
  attendance_date: string;
  client_timestamp: string;
  scheduled_check_out?: string | null;
  status_kehadiran: string;
  menit_terlambat: number;
  status_sync: 'pending' | 'synced';
  local_previous_state?: DailyAttendanceState | null;
}
interface DailyAttendanceState {
  key: string;
  participant_id: string;
  attendance_date: string;
  check_in: boolean;
  check_out: boolean;
  last_scan_at?: string;
  last_scan_type?: QueuedScan['jenis_absen'];
}
interface AccountUserUpdate {
  display_name: string;
  username: string;
  whatsapp_phone: string;
  role_id: string;
  is_active: boolean;
  profile_photo_data?: string | null;
}
interface PendingAccountChange {
  id: string;
  school_id: string;
  user_id: string;
  created_at: string;
  kind: 'update' | 'deactivate';
  payload?: AccountUserUpdate;
}
interface AcademicYearRecord {
  id: string;
  year_label: string;
  is_active: boolean | number;
  start_date?: string | null;
  end_date?: string | null;
  created_at?: string;
}
interface PendingAcademicYearOperation {
  id: string;
  kind: 'create' | 'activate';
  year_label: string;
  start_date?: string;
  end_date?: string;
  copy_options?: AcademicYearCopyOptions;
  settings_snapshot?: OperationalSettings;
  created_at: string;
}
interface PendingParticipantChange {
  id: string;
  school_id: string;
  participant_id: string;
  changes: Partial<Pick<Participant, 'classroom_id' | 'is_active'>>;
  created_at: string;
}
interface PendingAttendanceUpdate {
  id: string;
  school_id: string;
  payload: AttendanceUpdatePayload;
  created_at: string;
}
interface ScannerPreferences {
  cameraFacing: 'user' | 'environment';
  cameraRotationMode: 'auto' | 'manual';
  cameraManualRotation: number;
  cameraMirror: boolean;
  cameraOrientationPresetVersion: number;
  scanSpeed: 'fast' | 'balanced';
  usbScannerEnabled: boolean;
  screenSleepMinutes: number;
}
interface ScannerCache extends DBSchema {
  participants: { key: string; value: Participant };
  employees: { key: string; value: ScannableEmployee };
  staffRoster: { key: string; value: EmployeeRecord };
  settings: { key: string; value: OperationalSettings };
  branding: { key: string; value: SchoolBranding };
  pendingSettings: { key: string; value: PendingSettingsOperation };
  scannerPreferences: { key: string; value: ScannerPreferences };
  queue: {
    key: string;
    value: QueuedScan;
    indexes: {
      'by-status': QueuedScan['status_sync'];
      'by-client-timestamp': QueuedScan['client_timestamp'];
    };
  };
  attendanceState: { key: string; value: DailyAttendanceState };
  accountUsers: { key: string; value: Record<string, unknown>[] };
  pendingAccountChanges: { key: string; value: PendingAccountChange };
  pendingParticipantChanges: { key: string; value: PendingParticipantChange };
  pendingAttendanceUpdates: { key: string; value: PendingAttendanceUpdate };
}
interface ScanResult {
  date: string;
  status: string | null;
  lateMinutes: number;
  reason?: string;
  scheduledCheckOut?: string;
}
type LoginView = 'login' | 'register' | 'verify' | 'forgot-password' | 'reset-password';
interface ConfirmationDialog {
  title: string;
  message: string;
  confirmLabel: string;
}

const initialRegistrationForm = {
  school_name: '',
  username: '',
  whatsapp_phone: '',
  password: '',
};

const initialPasswordResetForm = {
  school_code: '',
  whatsapp_phone: '',
  otp: '',
  password: '',
};

const initialSettings: OperationalSettings = {
  timezone: 'Asia/Jakarta',
  check_in_deadline: '08:00:00',
  lateness_tolerance_minutes: 0,
  check_out_start: '15:00:00',
  enforce_check_out_start: true,
  scan_cooldown_minutes: 5,
  scan_welcome_message: 'Pindai kartu atau barcode peserta saat melaksanakan absensi',
  scan_success_message: 'Terima kasih, {name}. Absensi {status} sudah dicatat.',
  scan_failure_message: 'Maaf, absensi {name} gagal. {reason}.',
  weekly_schedules: [],
  holidays: [],
  participant_overrides: [],
  staff_overrides: [],
};

const intlWithTimeZoneList = Intl as typeof Intl & {
  supportedValuesOf?: (key: 'timeZone') => string[];
};
const FALLBACK_TIME_ZONES = [
  'Africa/Cairo', 'Africa/Johannesburg', 'America/Anchorage', 'America/Chicago',
  'America/Denver', 'America/Los_Angeles', 'America/Mexico_City', 'America/New_York',
  'America/Phoenix', 'America/Sao_Paulo', 'Asia/Bangkok', 'Asia/Dubai',
  'Asia/Hong_Kong', 'Asia/Jakarta', 'Asia/Jayapura', 'Asia/Kolkata',
  'Asia/Kuala_Lumpur', 'Asia/Makassar', 'Asia/Manila', 'Asia/Seoul',
  'Asia/Shanghai', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Adelaide',
  'Australia/Brisbane', 'Australia/Sydney', 'Europe/Amsterdam', 'Europe/Berlin',
  'Europe/Istanbul', 'Europe/London', 'Europe/Paris', 'Pacific/Auckland', 'UTC',
];
const TIME_ZONE_OPTIONS = Array.from(new Set([
  'UTC',
  ...(intlWithTimeZoneList.supportedValuesOf?.('timeZone') ?? FALLBACK_TIME_ZONES),
])).sort().map((timeZone) => ({ value: timeZone, label: timeZone }));
const initialScannerPreferences: ScannerPreferences = {
  cameraFacing: 'environment',
  cameraRotationMode: 'manual',
  cameraManualRotation: 90,
  cameraMirror: true,
  cameraOrientationPresetVersion: 2,
  scanSpeed: 'fast',
  usbScannerEnabled: false,
  screenSleepMinutes: 1,
};
const weekDays = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const extracurricularCategories = [
  'Akademik dan Sains',
  'Jurnalistik dan Media',
  'Keagamaan',
  'Kepemimpinan dan Organisasi',
  'Kepramukaan',
  'Kewirausahaan',
  'Lingkungan dan Sosial',
  'Olahraga',
  'Seni dan Budaya',
];
const initialDate = dateInTimeZone(new Date(), initialSettings.timezone || 'Asia/Jakarta');
function dateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}
const customEventsStorageKey = (schoolId: string | number) =>
  `ruang_hadir_custom_events_${schoolId}`;
const academicYearsStorageKey = (schoolId: string) => `ruang_hadir_academic_years_${schoolId}`;
const pendingAcademicYearsStorageKey = (schoolId: string) => `ruang_hadir_academic_years_pending_${schoolId}`;
const academicYearDataStorageKey = (schoolId: string, yearLabel: string, category: string) =>
  `ruang_hadir_year_data_${schoolId}_${yearLabel}_${category}`;
const legacyAcademicYearMigrationKey = (schoolId: string) =>
  `ruang_hadir_academic_year_migrated_${schoolId}`;
const legacyClassroomMetadataMigrationKey = (schoolId: string) =>
  `ruang_hadir_classroom_metadata_migrated_${schoolId}`;

function isAcademicYearLabel(value: string): boolean {
  const match = /^(\d{4})\/(\d{4})$/.exec(value);
  return Boolean(match && Number(match[2]) === Number(match[1]) + 1);
}

function academicYearLabelForDate(date: Date, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const startYear = Number(parts.month) >= 7 ? year : year - 1;
  return `${startYear}/${startYear + 1}`;
}

function readAcademicYearCache(schoolId: string): AcademicYearRecord[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(academicYearsStorageKey(schoolId)) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((item): item is AcademicYearRecord =>
        Boolean(item && typeof item === 'object' &&
          typeof item.year_label === 'string' &&
          isAcademicYearLabel(item.year_label) &&
          typeof item.id === 'string' &&
          (typeof item.is_active === 'boolean' || typeof item.is_active === 'number')))
      : [];
  } catch {
    return [];
  }
}

function readPendingAcademicYearOperations(schoolId: string): PendingAcademicYearOperation[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(pendingAcademicYearsStorageKey(schoolId)) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((item): item is PendingAcademicYearOperation =>
        Boolean(item && typeof item === 'object' &&
          typeof item.id === 'string' &&
          (item.kind === 'create' || item.kind === 'activate') &&
          typeof item.year_label === 'string' &&
          isAcademicYearLabel(item.year_label) &&
          typeof item.created_at === 'string'))
      : [];
  } catch {
    return [];
  }
}

function writeAcademicYearCache(schoolId: string, years: AcademicYearRecord[]) {
  localStorage.setItem(academicYearsStorageKey(schoolId), JSON.stringify(years));
}

function readAcademicYearDataCache<T>(schoolId: string, yearLabel: string, category: string): T | null {
  try {
    const raw = localStorage.getItem(academicYearDataStorageKey(schoolId, yearLabel, category));
    return raw === null ? null : JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeAcademicYearDataCache(schoolId: string, yearLabel: string, category: string, value: unknown) {
  localStorage.setItem(academicYearDataStorageKey(schoolId, yearLabel, category), JSON.stringify(value));
}

function writePendingAcademicYearOperations(schoolId: string, operations: PendingAcademicYearOperation[]) {
  localStorage.setItem(pendingAcademicYearsStorageKey(schoolId), JSON.stringify(operations));
}

function schoolDateAt(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function readCustomAttendanceEvents(schoolId: string | number): CustomAttendanceEvent[] {
  const raw = localStorage.getItem(customEventsStorageKey(schoolId));
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new TypeError('Daftar event sekolah tidak valid.');
  return parsed.filter((item): item is CustomAttendanceEvent =>
    Boolean(item && typeof item === 'object' &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.active === 'boolean' &&
      typeof item.startDate === 'string' &&
      typeof item.endDate === 'string' &&
      Array.isArray(item.weekdays) &&
      (item.target === 'school' || item.target === 'classes' || item.target === 'extracurricular') &&
      Array.isArray(item.classTargets) &&
      Array.isArray(item.extracurricularTargets)),
  );
}

function extracurricularStorageKey(schoolId: string, yearLabel?: string): string {
  return `ruang_hadir_extracurriculars_${schoolId}${yearLabel ? `_${yearLabel}` : ''}`;
}

function classroomMetadataStorageKey(schoolId: string, yearLabel?: string): string {
  return `ruang_hadir_classroom_metadata_${schoolId}${yearLabel ? `_${yearLabel}` : ''}`;
}

function staffMetadataStorageKey(schoolId: string): string {
  return `ruang_hadir_staff_metadata_${schoolId}`;
}

function localEmployeeTrashStorageKey(schoolId: string): string {
  return `${staffMetadataStorageKey(schoolId)}_trash`;
}

function readLocalEmployeeTrash(schoolId: string): LocalEmployeeTrashRecord[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(localEmployeeTrashStorageKey(schoolId)) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return parsed.filter((item): item is LocalEmployeeTrashRecord =>
      Boolean(item && typeof item === 'object' &&
        typeof item.id === 'string' &&
        item.staff && typeof item.staff === 'object' &&
        typeof item.staff.name === 'string' &&
        typeof item.deletedAt === 'string' &&
        Date.parse(item.deletedAt) > cutoff &&
        typeof item.actorName === 'string'));
  } catch {
    return [];
  }
}

function readStaffMetadata(schoolId: string): Record<string, StaffExtra> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(staffMetadataStorageKey(schoolId)) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed as Record<string, StaffExtra> : {};
  } catch {
    return {};
  }
}

function readLocalStaff(schoolId: string): StaffExtra[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(`${staffMetadataStorageKey(schoolId)}_list`) ?? '[]');
    return Array.isArray(parsed) ? parsed as StaffExtra[] : [];
  } catch {
    return [];
  }
}

function readClassroomMetadata(
  schoolId: string,
  yearLabel?: string,
): Record<string, Partial<Pick<Classroom, 'grade_level' | 'type' | 'teacher_name' | 'is_active'>>> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(classroomMetadataStorageKey(schoolId, yearLabel)) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed as Record<string, Partial<Pick<Classroom, 'grade_level' | 'type' | 'teacher_name' | 'is_active'>>> : {};
  } catch {
    return {};
  }
}

function readExtracurriculars(schoolId: string, yearLabel?: string): Extracurricular[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(extracurricularStorageKey(schoolId, yearLabel)) ?? '[]');
    return Array.isArray(parsed) ? parsed as Extracurricular[] : [];
  } catch {
    return [];
  }
}

function readSession(): SchoolSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(SESSION_KEY);
    if (raw) localStorage.setItem(SESSION_KEY, raw);
    sessionStorage.removeItem(SESSION_KEY);
    return raw ? JSON.parse(raw) as SchoolSession : null;
  } catch (error) {
    console.error('Sesi sekolah lokal tidak dapat dibaca.', error);
    localStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(SESSION_KEY);
    return null;
  }
}

function loadNotificationIds(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string').slice(0, 200)
      : [];
  } catch {
    return [];
  }
}

function notificationRelativeTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const units: Array<[number, Intl.RelativeTimeFormatUnit]> = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.35, 'week'],
    [12, 'month'],
    [Number.POSITIVE_INFINITY, 'year'],
  ];
  let value = seconds;
  for (const [limit, unit] of units) {
    if (Math.abs(value) < limit) {
      return new Intl.RelativeTimeFormat('id', { numeric: 'auto' }).format(Math.round(value), unit);
    }
    value /= limit;
  }
  return new Intl.RelativeTimeFormat('id', { numeric: 'auto' }).format(Math.round(value), 'year');
}

function detectMobileEnvironment(): boolean {
  return isMobileEnvironment({
    nativePlatform: Capacitor.isNativePlatform(),
    platform: Capacitor.getPlatform(),
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    coarsePointer: window.matchMedia('(pointer: coarse)').matches,
    viewportWidth: window.innerWidth,
    search: window.location.search,
    hash: window.location.hash,
  });
}

function initialPage(currentSession: SchoolSession): Page {
  if (currentSession.school.subscription_expired) return 'billing';

  const billingReturn = new URLSearchParams(window.location.search).get('billing') === 'return';
  if (billingReturn) return 'billing';

  const specifiedPage = getPageFromLocation(window.location.search, window.location.hash, window.location.pathname);
  if (specifiedPage) return specifiedPage;

  return getDefaultPage({
    subscriptionExpired: false,
    billingReturn: false,
    canScan: hasPermission(currentSession.user.permissions, 'scanner.use'),
    isMobile: detectMobileEnvironment(),
  });
}

function playAttendanceTone(success: boolean) {
  const fileName = success ? 'berhasil.wav' : 'gagal.wav';
  const audio = new Audio(`/audio/${fileName}`);
  audio.volume = 1;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timeout = 0;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      audio.removeEventListener('ended', finish);
      audio.removeEventListener('error', onError);
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      audio.removeEventListener('ended', finish);
      audio.removeEventListener('error', onError);
      audio.pause();
      reject(new Error(`File suara ${fileName} gagal diputar.`));
    };

    audio.addEventListener('ended', finish, { once: true });
    audio.addEventListener('error', onError, { once: true });
    timeout = window.setTimeout(() => {
      audio.pause();
      finish();
    }, 5000);
    void audio.play().catch(onError);
  });
}

function attendanceMessage(
  template: string,
  values: { name: string; status: string; reason: string },
) {
  return template.replace(/\{(name|status|reason)\}/gi, (_match, key: string) =>
    values[key.toLowerCase() as keyof typeof values] ?? '',
  );
}

function normalizeScanCode(value: unknown) {
  return String(value ?? '').normalize('NFKC').trim();
}

function sameScanCode(left: unknown, right: unknown) {
  return normalizeScanCode(left).toLocaleUpperCase('id-ID') ===
    normalizeScanCode(right).toLocaleUpperCase('id-ID');
}

function isActiveParticipant(participant: { is_active?: boolean | number | string }) {
  const active = participant.is_active;
  return active == null || active === true || active === 1 ||
    (typeof active === 'string' && ['1', 'true'].includes(active.toLowerCase()));
}

function findParticipantByScanCode(participants: Participant[], rawCode: string) {
  const code = normalizeScanCode(rawCode).toLocaleUpperCase('id-ID');
  const activeParticipants = participants.filter(isActiveParticipant);
  const matches = activeParticipants.filter((participant) =>
    [participant.qr_code, participant.participant_code]
      .some((candidate) =>
        normalizeScanCode(candidate).toLocaleUpperCase('id-ID') === code));
  if (matches.length > 1) {
    throw new Error('QR/barcode cocok dengan lebih dari satu peserta.');
  }
  return matches[0];
}

function findEmployeeByScanCode(employees: ScannableEmployee[], rawCode: string) {
  const code = normalizeScanCode(rawCode).toLocaleUpperCase('id-ID');
  const matches = employees.filter((employee) =>
    isActiveParticipant(employee) &&
    normalizeScanCode(employee.qr_code).toLocaleUpperCase('id-ID') === code,
  );
  if (matches.length > 1) throw new Error('QR/barcode ini terdaftar pada lebih dari satu pegawai.');
  return matches[0];
}

function interruptAttendanceSpeech() {
  attendanceSpeechGeneration += 1;
  if (Capacitor.isNativePlatform()) {
    void TextToSpeech.stop().catch((error: unknown) => {
      console.warn('Ucapan absensi sebelumnya tidak dapat dihentikan.', error);
    });
  } else if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
  return attendanceSpeechGeneration;
}

async function speakAttendanceMessage(text: string, generation = attendanceSpeechGeneration) {
  if (generation !== attendanceSpeechGeneration) return;

  if (Capacitor.isNativePlatform()) {
    await TextToSpeech.speak({
      text,
      lang: 'id-ID',
      rate: 0.92,
      pitch: 1.05,
      volume: 1,
      queueStrategy: 0,
    });
    return;
  }

  if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
    throw new Error('TTS tidak tersedia pada perangkat ini.');
  }

  const synthesis = window.speechSynthesis;
  synthesis.cancel();
  if (generation !== attendanceSpeechGeneration) return;
  const voices = synthesis.getVoices();

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'id-ID';
  utterance.rate = 0.92;
  utterance.pitch = 1.05;
  utterance.volume = 1;
  utterance.voice = voices.find((voice) => voice.lang.toLowerCase().startsWith('id')) ?? null;

  await new Promise<void>((resolve, reject) => {
    utterance.onend = () => resolve();
    utterance.onerror = (event) => reject(new Error(`TTS gagal diputar: ${event.error}.`));
    synthesis.speak(utterance);
  });
}

function announceAttendance(message: string, success: boolean, generation: number, playTone = true) {
  if (generation !== attendanceSpeechGeneration) return;
  void speakAttendanceMessage(message, generation).catch((error: unknown) => {
    if (generation !== attendanceSpeechGeneration) return;
    console.warn('Ucapan absensi tidak dapat diputar.', error);
  });
  if (playTone) {
    void playAttendanceTone(success).catch((error: unknown) => {
      console.warn('Suara notifikasi absensi tidak dapat diputar.', error);
    });
  }
}

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function fetchApi(url: string, options?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, options);
  } catch (reason) {
    if (reason instanceof NetworkUnavailableError) throw reason;
    if (isNetworkUnavailableError(reason)) throw new NetworkUnavailableError();
    throw reason;
  }
}

async function request<T>(
  path: string,
  token?: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const response = await fetchApi(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    signal: options.signal,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const apiError = payload.error;
    const errorDetails = apiError && typeof apiError === 'object'
      ? apiError as Record<string, unknown>
      : null;
    const message = typeof apiError === 'string'
      ? apiError
      : typeof errorDetails?.message === 'string'
        ? errorDetails.message
        : `Permintaan gagal (${response.status}).`;
    const code = typeof errorDetails?.code === 'string' ? errorDetails.code : 'REQUEST_ERROR';
    throw new ApiError(message, response.status, code);
  }
  return payload as T;
}

function unwrapArray<T>(payload: unknown, key: string): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const value = (payload as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

function operationalSettingsFromResponse(result: unknown): OperationalSettings {
  const payload = result && typeof result === 'object'
    ? (result as Record<string, unknown>).settings ?? result
    : {};
  const parsed = {
    ...initialSettings,
    ...(payload as Partial<OperationalSettings>),
    participant_overrides: unwrapArray<ParticipantSchedule>(payload, 'participant_overrides')
      .map((item) => ({ ...item, participant_id: String(item.participant_id) })),
    staff_overrides: unwrapArray<StaffSchedule>(payload, 'staff_overrides')
      .map((item) => ({ ...item, user_id: String(item.user_id) })),
  };
  const cooldownMinutes = Number(parsed.scan_cooldown_minutes);
  const enforceCheckOutStart = (payload as Record<string, unknown>).enforce_check_out_start;
  return {
    ...parsed,
    enforce_check_out_start: enforceCheckOutStart !== false &&
      enforceCheckOutStart !== 0 && enforceCheckOutStart !== '0',
    scan_cooldown_minutes: Number.isInteger(cooldownMinutes) && cooldownMinutes >= 1 && cooldownMinutes <= 60
      ? cooldownMinutes
      : initialSettings.scan_cooldown_minutes,
  };
}

function SidebarIcon({ kind }: { kind: 'home' | 'scanner' | 'monitor' | 'master' | 'identity' | 'staff' | 'students' | 'classroom' | 'settings' | 'schedule' | 'accounts' | 'gateway' | 'backup' | 'trash' | 'activity' | 'app' | 'billing' }) {
  const icons = {
    home: <><path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v10h13V10M9.5 20v-6h5v6"/></>,
    scanner: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10M7 15h6"/></>,
    monitor: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 16l3-4 3 2 4-5"/></>,
    master: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16M8 9h13M8 15h13"/></>,
    identity: <><circle cx="12" cy="8" r="3"/><path d="M5 20v-2a7 7 0 0 1 14 0v2"/></>,
    staff: <><circle cx="8" cy="8" r="3"/><circle cx="17" cy="9" r="2"/><path d="M2.5 20a5.5 5.5 0 0 1 11 0M14 20a4.5 4.5 0 0 1 7.5-3.3"/></>,
    students: <><path d="m3 9 9-5 9 5-9 5-9-5Z"/><path d="M7 12v5c3 2 7 2 10 0v-5"/></>,
    classroom: <><path d="M3 21V6l9-3 9 3v15"/><path d="M7 9h2M12 9h2M17 9h2M7 13h2M12 13h2M17 13h2M7 17h2M12 17h2M17 17h2"/></>,
    settings: <><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2M12 19.2v2M21.2 12h-2M4.8 12h-2M18.5 5.5l-1.4 1.4M6.9 17.1l-1.4 1.4M18.5 18.5l-1.4-1.4M6.9 6.9 5.5 5.5"/><circle cx="12" cy="12" r="7"/></>,
    schedule: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18M8 14h3M8 18h6"/></>,
    accounts: <><circle cx="12" cy="8" r="3"/><circle cx="5" cy="10" r="2"/><circle cx="19" cy="10" r="2"/><path d="M5 20v-2a7 7 0 0 1 14 0v2M2 20v-1a4 4 0 0 1 6-3.5M22 20v-1a4 4 0 0 0-6-3.5"/></>,
    gateway: <><path d="M5 4h14v16H5zM8 8h8M8 12h5M8 16h3"/><path d="M3 8h2M3 12h2M19 8h2M19 12h2"/></>,
    backup: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 9h8M8 13h5M16 15v3M13 16l3 3 3-3"/></>,
    trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6"/></>,
    activity: <><path d="M3 12a9 9 0 1 0 2.64-6.36"/><path d="M3 4v4h4M12 7v5l3 2"/></>,
    app: <><rect x="5" y="2" width="14" height="20" rx="3"/><path d="M9 18h6M12 6v6M9 9l3-3 3 3"/></>,
    billing: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10M7 15h5M16 13v4"/></>,
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{icons[kind]}</svg>;
}

function TableActionIcon({ kind }: { kind: 'view' | 'edit' | 'delete' }) {
  return <svg className="table-action-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'view'
      ? <><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></>
      : kind === 'edit'
        ? <path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" />
        : <path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6" />}
  </svg>;
}

function KpiIcon({ kind }: { kind: 'teacher' | 'student' | 'attendance' | 'classroom' }) {
  if (kind === 'teacher') {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="9" cy="7" r="3"/><path d="M3.5 20v-2.2A5.8 5.8 0 0 1 9.3 12h.4a5.8 5.8 0 0 1 5.8 5.8V20"/><path d="M16 5.5h5M18.5 3v5"/></svg>;
  }
  if (kind === 'student') {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="8" r="3"/><path d="M5.5 20v-1.5A6.5 6.5 0 0 1 12 12a6.5 6.5 0 0 1 6.5 6.5V20"/><path d="m5 8 7-4 7 4-7 4-7-4Z"/></svg>;
  }
  if (kind === 'attendance') {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/><path d="m4 7 5-4 7 5 5-5"/></svg>;
  }
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 21V6l9-3 9 3v15"/><path d="M7 9h2M12 9h2M17 9h2M7 13h2M12 13h2M17 13h2M7 17h2M12 17h2M17 17h2"/></svg>;
}

function PasswordEye({ visible }: { visible: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M2.5 12s3.2-6 9.5-6 9.5 6 9.5 6-3.2 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.7" />
      {!visible && <path d="m4 4 16 16" />}
    </svg>
  );
}

function database(schoolId: string | number): Promise<IDBPDatabase<ScannerCache>> {
  if (!('indexedDB' in window)) throw new Error('Penyimpanan lokal tidak tersedia pada browser ini.');
  return openDB<ScannerCache>(`saas-school-${schoolId}`, 11, {
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        db.createObjectStore('participants', { keyPath: 'id' });
        const queue = db.createObjectStore('queue', { keyPath: 'id_unik' });
        queue.createIndex('by-status', 'status_sync');
      }
      if (oldVersion < 2) db.createObjectStore('settings');
      if (oldVersion < 3) db.createObjectStore('scannerPreferences');
      if (oldVersion < 4) db.createObjectStore('attendanceState', { keyPath: 'key' });
      if (oldVersion < 5) db.createObjectStore('pendingSettings');
      if (oldVersion < 6) db.createObjectStore('branding');
      if (oldVersion < 7) {
        db.createObjectStore('accountUsers');
        db.createObjectStore('pendingAccountChanges', { keyPath: 'id' });
      }
      if (oldVersion < 8) db.createObjectStore('employees', { keyPath: 'id' });
      if (oldVersion < 9) {
        db.deleteObjectStore('employees');
        db.createObjectStore('employees', { keyPath: 'id' });
        db.createObjectStore('staffRoster', { keyPath: 'id' });
      }
      if (oldVersion < 10) {
        db.createObjectStore('pendingParticipantChanges', { keyPath: 'id' });
        db.createObjectStore('pendingAttendanceUpdates', { keyPath: 'id' });
      }
      if (oldVersion < 11) {
        transaction.objectStore('queue').createIndex('by-client-timestamp', 'client_timestamp');
      }
    },
  }).then((db) => {
    db.addEventListener('versionchange', () => db.close(), { once: true });
    return db;
  });
}

function createSettingsRevision() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function dailyAttendanceKey(participantId: string, attendanceDate: string, personType?: 'employee') {
  return `${personType === 'employee' ? 'employee:' : ''}${participantId}:${attendanceDate}`;
}

function toLocalTime(value: string | null | undefined, timeZone = 'Asia/Jakarta') {
  if (!value) return '—';
  const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone });
}

function formatSyncDateTime(value: string, timeZone: string) {
  const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).format(date);
}

function formatSchoolDate(value: string, timeZone: string) {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const timestamp = dateOnly
    ? `${value}T00:00:00Z`
    : /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
      ? value
      : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'medium',
    timeZone: dateOnly ? 'UTC' : timeZone,
  }).format(date);
}

function reportLateMinutes(row: ReportRow) {
  if (row.attendance_status && row.attendance_status !== 'terlambat') return 0;
  const value = Number(row.late_minutes ?? row.menit_terlambat ?? 0);
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function csvCell(value: unknown) {
  const text = String(value ?? '');
  return `"${text.replace(/"/g, '""')}"`;
}

function phoneNationalDigits(value: string) {
  const digits = value.replace(/\D/g, '');
  const national = digits.startsWith('62') ? digits.slice(2) : digits.replace(/^0+/, '');
  return national.slice(0, 13);
}

function numericDigits(value: string) {
  return value.replace(/\D/g, '');
}

function rupiah(value: number) {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(value);
}

function aggregateMonthlyReport(rows: ReportRow[]): MonthlyReportRow[] {
  const totals = new Map<string, {
    attendanceCount: number;
    lateMinutes: number;
    checkoutDiffMinutes: number;
  }>();
  for (const row of rows) {
    const total = totals.get(row.participant_id) ?? {
      attendanceCount: 0,
      lateMinutes: 0,
      checkoutDiffMinutes: 0,
    };
    if (row.check_in_at) total.attendanceCount += 1;
    total.lateMinutes += reportLateMinutes(row);
    total.lateMinutes = Math.round(total.lateMinutes * 10) / 10;
    total.checkoutDiffMinutes = Math.round(
      (total.checkoutDiffMinutes + Number(row.checkout_diff_minutes ?? 0)) * 10,
    ) / 10;
    totals.set(row.participant_id, total);
  }
  return rows.map((row) => {
    const total = totals.get(row.participant_id) ?? {
      attendanceCount: 0,
      lateMinutes: 0,
      checkoutDiffMinutes: 0,
    };
    return {
      ...row,
      monthly_attendance_count: total.attendanceCount,
      monthly_late_minutes: total.lateMinutes,
      monthly_checkout_diff_minutes: total.checkoutDiffMinutes,
    };
  });
}

function aggregateMonthlyPermissionReport(
  rows: PermissionReportRow[],
): MonthlyPermissionReportRow[] {
  const totals = new Map<string, { durationMs: number; count: number }>();
  for (const row of rows) {
    const total = totals.get(row.participant_id) ?? { durationMs: 0, count: 0 };
    total.durationMs += Number(row.duration_ms ?? 0);
    total.count += 1;
    totals.set(row.participant_id, total);
  }
  return rows.map((row) => {
    const total = totals.get(row.participant_id) ?? { durationMs: 0, count: 0 };
    return {
      ...row,
      monthly_duration_minutes: Math.round(total.durationMs / 6000) / 10,
      monthly_permission_count: total.count,
    };
  });
}

function formatDurationMinutes(value?: number | null) {
  if (value == null) return '—';
  return `${new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(value)} menit`;
}

function formatMinutesTotal(value?: number | null) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(Number(value));
}

function formatCheckoutDifference(value?: number | null) {
  if (value == null) return '—';
  const formatted = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(Math.abs(value));
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${formatted} menit`;
}

function downloadReport(
  rows: MonthlyReportRow[],
  period: 'daily' | 'monthly',
  periodValue: string,
  timeZone: string,
) {
  const headers = period === 'daily'
    ? ['No', 'Nama', 'Kelas', 'Tanggal', 'Masuk', 'Menit telat', 'Keluar', 'Selisih menit keluar']
    : ['No', 'Nama', 'Kelas', 'Tanggal', 'Masuk', 'Menit telat', 'Keluar', 'Selisih menit keluar', 'Total kehadiran bulanan', 'Total menit telat bulanan', 'Total selisih menit keluar bulanan'];
  const table = [
    headers,
    ...rows.map((row, index) => {
      const dailyColumns = [
        index + 1,
        row.participant_name,
        row.classroom_name,
        row.attendance_date,
        row.check_in_at ? toLocalTime(row.check_in_at, timeZone) : '',
        reportLateMinutes(row),
        row.check_out_at ? toLocalTime(row.check_out_at, timeZone) : '',
        formatCheckoutDifference(row.checkout_diff_minutes),
      ];
      return period === 'daily'
        ? dailyColumns
        : [
          ...dailyColumns,
          row.monthly_attendance_count,
          row.monthly_late_minutes,
          formatCheckoutDifference(row.monthly_checkout_diff_minutes),
        ];
    }),
  ];
  const blob = new Blob(
    [`\uFEFF${table.map((row) => row.map(csvCell).join(';')).join('\r\n')}`],
    { type: 'text/csv;charset=utf-8' },
  );
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `rekap-absensi-${period}-${periodValue}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function exportDateList(from: string, to: string): string[] {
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

function exportColumnName(columnNumber: number): string {
  let value = columnNumber;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function exportStatusCode(row?: ReportRow): string {
  if (!row) return '-';
  const raw = String(row.attendance_status ?? '').toLocaleLowerCase('id');
  if (raw.includes('sakit')) return 'S';
  if (raw.includes('izin')) return 'I';
  if (raw.includes('tidak_sesuai') || raw.includes('tidak sesuai')) return 'HS';
  if (isEarlyCheckout(row)) return 'PC';
  if ((row.late_minutes ?? row.menit_terlambat ?? 0) > 0) return 'TL';
  if (row.check_in_at && !row.check_out_at) return 'B';
  if (row.check_in_at) return 'H';
  return 'A';
}

function exportStatusPresent(code: string): boolean {
  return ['H', 'B', 'HS', 'TL', 'PC'].includes(code);
}

function formatExportDate(value: string): string {
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatExportMonth(value: string): string {
  const date = new Date(`${value}-01T12:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
}

interface ScanHistoryToolbarProps {
  placement: 'camera' | 'history';
  pendingCount: number;
  eventMode: boolean;
  exportBusy: boolean;
  onAttendanceModeChange: () => void;
  onExport: () => void;
  onShare: () => void;
  onReset: () => void;
}

function ScanHistoryToolbar({
  placement,
  pendingCount,
  eventMode,
  exportBusy,
  onAttendanceModeChange,
  onExport,
  onShare,
  onReset,
}: ScanHistoryToolbarProps) {
  return (
    <div className={`scan-history-actions scan-history-toolbar scan-history-toolbar-${placement}`} aria-label="Aksi riwayat absensi">
      {pendingCount > 0 && <span className="history-pending">{pendingCount} pending</span>}
      <button
        type="button"
        className={`button small attendance-mode-button ${eventMode ? 'event-mode' : 'regular-mode'}`}
        onClick={onAttendanceModeChange}
      >{eventMode ? 'Absensi Reguler' : 'Absensi Event'}</button>
      <button
        type="button"
        className="button secondary small history-export-button"
        disabled={exportBusy}
        onClick={onExport}
      >{exportBusy ? 'Menyiapkan…' : 'Simpan Excel'}</button>
      <button
        type="button"
        className="button secondary small history-share-button"
        disabled={exportBusy}
        onClick={onShare}
      >Bagikan</button>
      <button type="button" className="button danger small history-reset-button" onClick={onReset}>Reset riwayat</button>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState<SchoolSession | null>(readSession);
  const initialEntrancePending = useRef(true);
  const pendingMutationSyncRef = useRef(false);
  const hasSession = session !== null;
  useEffect(() => {
    if (!hasSession) {
      initialEntrancePending.current = true;
      return;
    }
    const timerId = window.setTimeout(() => {
      initialEntrancePending.current = false;
    }, 900);
    return () => window.clearTimeout(timerId);
  }, [hasSession]);
  const [applicationName, setApplicationName] = useState(() => {
    try {
      return localStorage.getItem(PLATFORM_APPLICATION_NAME_KEY)?.trim() || 'Ruang Hadir';
    } catch {
      return 'Ruang Hadir';
    }
  });
  const [platformLogoUrl, setPlatformLogoUrl] = useState(() => {
    try {
      return localStorage.getItem(PLATFORM_LOGO_KEY) || '';
    } catch {
      return '';
    }
  });
  const [schoolBranding, setSchoolBranding] = useState<SchoolBranding | null>(null);
  const [schoolBrandingName, setSchoolBrandingName] = useState('');
  const [cardBackText, setCardBackText] = useState(DEFAULT_CARD_BACK_TEXT);
  const [cardDesign, setCardDesign] = useState(DEFAULT_STUDENT_CARD_DESIGN);
  const [schoolLogoUpload, setSchoolLogoUpload] = useState('');
  const [schoolBrandingBusy, setSchoolBrandingBusy] = useState(false);
  const [schoolIdentityExtra, setSchoolIdentityExtra] = useState({
    npsn: '',
    contact: '',
    email: '',
    address: '',
  });
  const cardDesignWithHeader = useMemo(() => ({
    ...cardDesign,
    header: cardDesign.header ?? createDefaultStudentCardHeader(
      schoolBranding?.application_name || session?.school.name || 'Nama Sekolah',
      schoolIdentityExtra.npsn,
      schoolIdentityExtra.address,
      schoolBranding?.logo_data_url ?? null,
    ),
  }), [
    cardDesign,
    schoolBranding?.application_name,
    schoolBranding?.logo_data_url,
    schoolIdentityExtra.address,
    schoolIdentityExtra.npsn,
    session?.school.name,
  ]);
  const [schoolBackupBusy, setSchoolBackupBusy] = useState(false);
  const [schoolRestoreFile, setSchoolRestoreFile] = useState<File | null>(null);
  const [schoolRestoreConfirmation, setSchoolRestoreConfirmation] = useState('');
  const [page, setPage] = useState<Page>(() => {
    if (session) return initialPage(session);

    const specifiedPage = getPageFromLocation(window.location.search, window.location.hash, window.location.pathname);
    if (specifiedPage) return specifiedPage;

    return new URLSearchParams(window.location.search).get('billing') === 'return'
      ? 'billing'
      : 'dashboard';
  });
  const lastRouteRef = useRef({ page, authenticated: Boolean(session) });
  const [loginView, setLoginView] = useState<LoginView>('login');
  const [loginForm, setLoginForm] = useState({ school_code: '', username: '', password: '' });
  const [registrationForm, setRegistrationForm] = useState(initialRegistrationForm);
  const [registrationChallengeId, setRegistrationChallengeId] = useState('');
  const [registrationOtp, setRegistrationOtp] = useState('');
  const [passwordResetForm, setPasswordResetForm] = useState(initialPasswordResetForm);
  const [passwordResetChallengeId, setPasswordResetChallengeId] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [showRegistrationPassword, setShowRegistrationPassword] = useState(false);
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [academicYears, setAcademicYears] = useState<AcademicYearRecord[]>(() =>
    session ? readAcademicYearCache(String(session.school.id)) : []);
  const [academicYearError, setAcademicYearError] = useState('');
  const [academicYearBusy, setAcademicYearBusy] = useState(false);
  const [settings, setSettings] = useState<OperationalSettings>(initialSettings);
  const activeAcademicYear = useMemo(() =>
    academicYears.find((item) => Boolean(Number(item.is_active)))?.year_label ||
      academicYearLabelForDate(new Date(), settings.timezone || 'Asia/Jakarta'),
  [academicYears, settings.timezone]);
  const sortedAcademicYears = useMemo(
    () => [...academicYears].sort((left, right) => right.year_label.localeCompare(left.year_label)),
    [academicYears],
  );
  useEffect(() => {
    setAcademicYears(session?.school.id ? readAcademicYearCache(String(session.school.id)) : []);
    setAcademicYearError('');
  }, [session?.school.id]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [participantPhotoPreviews, setParticipantPhotoPreviews] = useState<Record<string, string | null>>({});
  const [scannableEmployees, setScannableEmployees] = useState<ScannableEmployee[]>([]);
  const [staffRecords, setStaffRecords] = useState<EmployeeRecord[]>([]);
  const [staffPhotoPreviews, setStaffPhotoPreviews] = useState<Record<string, string | null>>({});
  const [classrooms, setClassrooms] = useState<Classroom[]>([]);
  const [extracurriculars, setExtracurriculars] = useState<Extracurricular[]>(() => readExtracurriculars(session?.school.id ? String(session.school.id) : ''));
  useEffect(() => {
    if (!session?.school.id) {
      setExtracurriculars([]);
      return;
    }
    const schoolId = String(session.school.id);
    const yearlyKey = extracurricularStorageKey(schoolId, activeAcademicYear);
    const migrationKey = legacyAcademicYearMigrationKey(schoolId);
    const yearlyClassroomKey = classroomMetadataStorageKey(schoolId, activeAcademicYear);
    const classroomMigrationKey = legacyClassroomMetadataMigrationKey(schoolId);
    try {
      if (!localStorage.getItem(yearlyKey) && !localStorage.getItem(migrationKey)) {
        const legacyData = localStorage.getItem(extracurricularStorageKey(schoolId));
        if (legacyData) localStorage.setItem(yearlyKey, legacyData);
        localStorage.setItem(migrationKey, activeAcademicYear);
      }
      if (!localStorage.getItem(yearlyClassroomKey) && !localStorage.getItem(classroomMigrationKey)) {
        const legacyData = localStorage.getItem(classroomMetadataStorageKey(schoolId));
        if (legacyData) localStorage.setItem(yearlyClassroomKey, legacyData);
        localStorage.setItem(classroomMigrationKey, activeAcademicYear);
      }
      setExtracurriculars(readExtracurriculars(schoolId, activeAcademicYear));
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Data ekstrakurikuler tahun ajaran tidak dapat dibaca.');
    }
  }, [session?.school.id, activeAcademicYear]);
  useEffect(() => {
    if (!session?.school.id) {
      setCustomAttendanceEvents([]);
      setAttendanceEventId('');
      return;
    }
    try {
      const events = readCustomAttendanceEvents(session.school.id);
      setCustomAttendanceEvents(events);
      setAttendanceEventId((current) =>
        events.some((item) => item.id === current && item.active) ? current : '');
    } catch (reason) {
      setCustomAttendanceEvents([]);
      setAttendanceEventId('');
      setMessage(reason instanceof Error ? reason.message : 'Daftar event sekolah tidak dapat dibaca.', true);
    }
  }, [session?.school.id, page]);
  const [scheduleParticipantId, setScheduleParticipantId] = useState('');
  const [scheduleEmployeeId, setScheduleEmployeeId] = useState('');
  const [scheduleOverrides, setScheduleOverrides] = useState<Record<number, string>>({});
  const [scheduleCheckOutOverrides, setScheduleCheckOutOverrides] = useState<Record<number, string>>({});
  const [participantImportResult, setParticipantImportResult] = useState<ParticipantImportResult | null>(null);
  const [participantImportPreview, setParticipantImportPreview] = useState<ParticipantImportDraft[]>([]);
  const [roles, setRoles] = useState<Record<string, unknown>[]>([]);
  const [users, setUsers] = useState<Record<string, unknown>[]>([]);
  const [accountSearch, setAccountSearch] = useState('');
  const [accountTablePage, setAccountTablePage] = useState(1);
  const [selectedAccountUserIds, setSelectedAccountUserIds] = useState<Set<string>>(new Set());
  const [pendingAccountUserIds, setPendingAccountUserIds] = useState<Set<string>>(new Set());
  const [accountUserModalOpen, setAccountUserModalOpen] = useState(false);
  const [roleManagementModalOpen, setRoleManagementModalOpen] = useState(false);
  const [showAccountPassword, setShowAccountPassword] = useState(false);
  const [generatedResetPassword, setGeneratedResetPassword] = useState('');
  const [accountPhotoLoading, setAccountPhotoLoading] = useState(false);
  const [accountUserForm, setAccountUserForm] = useState({
    id: '',
    display_name: '',
    username: '',
    whatsapp_phone: '',
    role_id: '',
    is_active: true,
    password: '',
    profile_photo_data: null as string | null,
    profile_photo_changed: false,
  });
  const [staffSearch, setStaffSearch] = useState('');
  const [staffPositionFilter, setStaffPositionFilter] = useState('');
  const [staffFilterOpen, setStaffFilterOpen] = useState(false);
  const [staffTablePage, setStaffTablePage] = useState(1);
  const [selectedStaffIds, setSelectedStaffIds] = useState<Set<string>>(new Set());
  const [localEmployeeTrash, setLocalEmployeeTrash] = useState<LocalEmployeeTrashRecord[]>(() =>
    session ? readLocalEmployeeTrash(String(session.school.id)) : []);
  const [staffModalOpen, setStaffModalOpen] = useState(false);
  const [staffPositionManagerOpen, setStaffPositionManagerOpen] = useState(false);
  const [staffPositions, setStaffPositions] = useState<EmployeePositionRecord[]>([]);
  const [staffPositionForm, setStaffPositionForm] = useState({ id: '', name: '' });
  const [staffDetail, setStaffDetail] = useState<Record<string, unknown> | StaffExtra | null>(null);
  const [staffImportModalOpen, setStaffImportModalOpen] = useState(false);
  const [staffImportRows, setStaffImportRows] = useState<StaffExtra[]>([]);
  const [staffForm, setStaffForm] = useState({
    id: '', name: '', position: '', phone: '', qr_code: '', gender: '' as '' | 'Laki-laki' | 'Perempuan',
    photo_data: null as string | null, is_local: false,
  });
  const [staffQrWasEdited, setStaffQrWasEdited] = useState(false);
  useEffect(() => {
    if (!staffModalOpen && !staffPositionManagerOpen && !staffDetail && !staffImportModalOpen) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [staffModalOpen, staffPositionManagerOpen, staffDetail, staffImportModalOpen]);
  useEffect(() => {
    if (!scheduleEmployeeId) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [scheduleEmployeeId]);
  useEffect(() => {
    if (!accountUserModalOpen && !roleManagementModalOpen) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [accountUserModalOpen, roleManagementModalOpen]);
  const [roleSavingId, setRoleSavingId] = useState('');
  const [apkDriveUrl, setApkDriveUrl] = useState('');
  const [billingData, setBillingData] = useState<BillingData | null>(null);
  const [billingProvider, setBillingProvider] = useState<'xendit' | 'duitku' | 'kasera' | 'qris'>('xendit');
  const [billingPlan, setBillingPlan] = useState<'monthly' | 'lifetime'>('monthly');
  const [billingEmail, setBillingEmail] = useState('');
  const [billingEmailBusy, setBillingEmailBusy] = useState(false);
  const [billingOrderDeleteBusy, setBillingOrderDeleteBusy] = useState('');
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>([]);
  const [paymentMethod, setPaymentMethod] = useState('');
  const [billingBusy, setBillingBusy] = useState(false);
  const [qrisPayment, setQrisPayment] = useState<{ order_id: string; image_data_url: string } | null>(null);
  const [qrisProofDataUrl, setQrisProofDataUrl] = useState('');
  const [qrisProofBusy, setQrisProofBusy] = useState(false);
  const [whatsappSettings, setWhatsappSettings] = useState<SchoolWhatsappGatewaySettings>({
    endpoint_url: DEFAULT_WHATSAPP_GATEWAY_URL,
    is_enabled: false,
    is_configured: false,
    token_hint: '',
    last_test_at: null,
    last_test_status: null,
    last_test_message: null,
    late_notifications: {
      pending: 0,
      sending: 0,
      failed: 0,
      participants_without_phone: 0,
      latest_error: null,
    },
  });
  const [whatsappToken, setWhatsappToken] = useState('');
  const [whatsappBusy, setWhatsappBusy] = useState(false);
  const [whatsappTestPhone, setWhatsappTestPhone] = useState('');
  const [whatsappTestBusy, setWhatsappTestBusy] = useState(false);
  const [googleSheetsSettings, setGoogleSheetsSettings] = useState<GoogleSheetsSettings>({
    web_app_url: '',
    is_enabled: false,
    is_configured: false,
    secret_hint: '',
    last_sync_at: null,
    sync_error: null,
  });
  const [googleSheetsSecret, setGoogleSheetsSecret] = useState('');
  const [googleSheetsBusy, setGoogleSheetsBusy] = useState(false);
  const [reportRows, setReportRows] = useState<ReportRow[]>([]);
  const [employeeReportRows, setEmployeeReportRows] = useState<ReportRow[]>([]);
  const [permissionReportRows, setPermissionReportRows] = useState<PermissionReportRow[]>([]);
  const [dashboardReportRows, setDashboardReportRows] = useState<ReportRow[]>([]);
  const [dashboardPermissionReportRows, setDashboardPermissionReportRows] = useState<PermissionReportRow[]>([]);
  const [reportView, setReportView] = useState<'attendance' | 'permissions'>('attendance');
  const [reportPeriod, setReportPeriod] = useState<'daily' | 'monthly'>('monthly');
  const [reportDate, setReportDate] = useState(initialDate);
  const [reportMonth, setReportMonth] = useState(initialDate.slice(0, 7));
  const [reportRangeFrom, setReportRangeFrom] = useState(`${initialDate.slice(0, 7)}-01`);
  const [reportRangeTo, setReportRangeTo] = useState(() => {
    const [year, month] = initialDate.slice(0, 7).split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${initialDate.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
  });
  const [reportClassroom, setReportClassroom] = useState('');
  const [selectedReportEntries, setSelectedReportEntries] = useState<Set<string>>(new Set());
  const [selectedPermissionEntries, setSelectedPermissionEntries] = useState<Set<string>>(new Set());
  const [pendingCount, setPendingCount] = useState(0);
  const [online, setOnline] = useState(Capacitor.isNativePlatform() ? true : navigator.onLine);
  const [connectivityVersion, setConnectivityVersion] = useState(0);
  const [lastScan, setLastScan] = useState('');
  const [scanPopup, setScanPopup] = useState<{ message: string; success: boolean; id: number } | null>(null);
  const [historyResetVersion, setHistoryResetVersion] = useState(0);
  const [queueRefreshVersion, setQueueRefreshVersion] = useState(0);
  const [manualCode, setManualCode] = useState('');
  const scannerWedgeInputRef = useRef<HTMLInputElement>(null);
  const [manualAttendanceOpen, setManualAttendanceOpen] = useState(false);
  const [manualAttendanceTarget, setManualAttendanceTarget] = useState<'participant' | 'employee'>('participant');
  const [manualClassroomId, setManualClassroomId] = useState('');
  const [manualParticipantId, setManualParticipantId] = useState('');
  const [manualAttendanceBusy, setManualAttendanceBusy] = useState(false);
  const [selectedParticipantIds, setSelectedParticipantIds] = useState<Set<string>>(new Set());
  const [bulkStudentTransitionOpen, setBulkStudentTransitionOpen] = useState(false);
  const [bulkStudentTransitionBusy, setBulkStudentTransitionBusy] = useState(false);
  const [bulkStudentTransitionError, setBulkStudentTransitionError] = useState('');
  const [scanClock, setScanClock] = useState(() => new Date());
  const [participantForm, setParticipantForm] = useState({
    full_name: '', nisn: '', gender: '' as '' | 'Laki-laki' | 'Perempuan',
    birth_place: '', birth_date: '', address: '',
    classroom_id: '', qr_code: '', participant_phone: '', photo_data: null as string | null,
  });
  const [qrWasEdited, setQrWasEdited] = useState(false);
  const [participantImportModalOpen, setParticipantImportModalOpen] = useState(false);
  const [participantSearch, setParticipantSearch] = useState('');
  const [participantClassFilter, setParticipantClassFilter] = useState('');
  const [participantGenderFilter, setParticipantGenderFilter] = useState('');
  const [participantTablePage, setParticipantTablePage] = useState(1);
  const [participantFilterOpen, setParticipantFilterOpen] = useState(false);
  const [editingParticipantId, setEditingParticipantId] = useState('');
  const [participantModalOpen, setParticipantModalOpen] = useState(false);
  const [participantDetail, setParticipantDetail] = useState<Participant | null>(null);
  useEffect(() => {
    if (!participantModalOpen && !participantDetail && !participantImportModalOpen) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [participantModalOpen, participantDetail, participantImportModalOpen]);
  const [classroomForm, setClassroomForm] = useState({
    id: '', name: '', grade_level: '', type: '',
    teacher_name: '', is_active: true,
  });
  const [classroomModalOpen, setClassroomModalOpen] = useState(false);
  const [classroomSearch, setClassroomSearch] = useState('');
  const [classroomStatusFilter, setClassroomStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [classroomFilterOpen, setClassroomFilterOpen] = useState(false);
  const [extracurricularForm, setExtracurricularForm] = useState({
    id: '', category: '', name: '', description: '',
    day: '', start_time: '', end_time: '', quota: '',
    instructor_type: 'internal' as 'internal' | 'external',
    instructor_name: '', member_ids: [] as string[],
  });
  const [extracurricularModalOpen, setExtracurricularModalOpen] = useState(false);
  const [extracurricularDetail, setExtracurricularDetail] = useState<Extracurricular | null>(null);
  const [extracurricularSearch, setExtracurricularSearch] = useState('');
  const [extracurricularMemberSearch, setExtracurricularMemberSearch] = useState('');
  const [extracurricularFilterCategory, setExtracurricularFilterCategory] = useState<string[]>([]);
  const [extracurricularFilterOpen, setExtracurricularFilterOpen] = useState(false);
  const [extracurricularFilterSearch, setExtracurricularFilterSearch] = useState('');
  useEffect(() => {
    if (!extracurricularModalOpen && !extracurricularDetail && !classroomModalOpen) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [extracurricularModalOpen, extracurricularDetail, classroomModalOpen]);
  const [roleForm, setRoleForm] = useState<{ role_key: string; role_name: string; permissions: Permission[] }>({
    role_key: '', role_name: '', permissions: [],
  });
  const [operationalForm, setOperationalForm] = useState(initialSettings);
  const [scannerPreferences, setScannerPreferences] = useState(initialScannerPreferences);
  const [scannerPreferencesReady, setScannerPreferencesReady] = useState(false);
  const scannerPreferencesRef = useRef(scannerPreferences);
  const [scannerPinForm, setScannerPinForm] = useState('');
  const [scannerMenuOpen, setScannerMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [academicYearSwitcherOpen, setAcademicYearSwitcherOpen] = useState(false);
  const [notificationEntries, setNotificationEntries] = useState<ActivityLogEntry[]>([]);
  const [readNotificationIds, setReadNotificationIds] = useState<string[]>([]);
  const [dismissedNotificationIds, setDismissedNotificationIds] = useState<string[]>([]);
  const notificationWrapRef = useRef<HTMLDivElement>(null);
  const academicYearSwitcherRef = useRef<HTMLDivElement>(null);
  const profileWrapRef = useRef<HTMLDivElement>(null);
  const [profileDialog, setProfileDialog] = useState<'profile' | 'password' | null>(null);
  const [logoutConfirmationOpen, setLogoutConfirmationOpen] = useState(false);
  const [profileForm, setProfileForm] = useState({
    display_name: '',
    username: '',
    whatsapp_phone: '',
    profile_photo_data: null as string | null,
    profile_photo_changed: false,
  });
  const [profilePasswordForm, setProfilePasswordForm] = useState({
    current_password: '', new_password: '', confirm_password: '',
  });
  const [showProfilePasswords, setShowProfilePasswords] = useState({
    current: false, next: false, confirm: false,
  });
  const [profileBusy, setProfileBusy] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('ruang_hadir_sidebar_collapsed') === 'true'; }
    catch { return false; }
  });
  const [masterMenuOpen, setMasterMenuOpen] = useState(true);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [scannerMenuPin, setScannerMenuPin] = useState('');
  const [scannerMenuTarget, setScannerMenuTarget] = useState<ScannerMenuTarget | null>(null);
  const [scannerUnlockBusy, setScannerUnlockBusy] = useState(false);
  const [scannerAttendanceMode, setScannerAttendanceMode] = useState<ScannerAttendanceMode>('regular');
  const [attendanceModeTarget, setAttendanceModeTarget] = useState<ScannerAttendanceMode>('regular');
  const [customAttendanceEvents, setCustomAttendanceEvents] = useState<CustomAttendanceEvent[]>([]);
  const [attendanceEventId, setAttendanceEventId] = useState('');
  const [attendanceEventSelection, setAttendanceEventSelection] = useState('');
  const [holidayForm, setHolidayForm] = useState({ date: '', name: '' });
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraRotation, setCameraRotation] = useState(initialScannerPreferences.cameraManualRotation);
  const [cameraControlsExpanded, setCameraControlsExpanded] = useState(false);
  const [cameraControlsActivity, setCameraControlsActivity] = useState(0);
  const [attendanceSessionMode, setAttendanceSessionMode] = useState<
    'auto' | 'check_in' | 'check_out' | 'permission_check_out' | 'permission_out' | 'permission_in'
  >('auto');
  const [offlineExportBusy, setOfflineExportBusy] = useState(false);
  const [cameraFrameSize, setCameraFrameSize] = useState({ width: 0, height: 0 });
  const [scannerIdle, setScannerIdle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const exchangeCode = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('impersonate');
    if (!exchangeCode) return;
    let cancelled = false;
    setBusy(true);
    setError('');
    setNotice('Memproses login tenant dari Super Admin…');

    void (async () => {
      try {
        const result = await request<{ access_token: string }>(
          '/school/auth/impersonate/redeem',
          undefined,
          { method: 'POST', body: { exchange_code: exchangeCode } },
        );
        const accessToken = extractSchoolAccessToken(result);
        if (!accessToken) throw new Error('Kode login tenant tidak menghasilkan sesi valid.');
        const current = await request<{ user?: UserInfo; school?: SchoolInfo }>(
          '/school/auth/me',
          accessToken,
        );
        if (!current.user || !current.school || !Array.isArray(current.user.permissions)) {
          throw new Error('Profil sesi tenant tidak lengkap.');
        }
        if (cancelled) return;
        const nextSession: SchoolSession = {
          token: accessToken,
          school: current.school,
          user: current.user,
        };
        setSession(nextSession);
        localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
        setNotice('Login tenant Super Admin berhasil.');
        setPage(initialPage(nextSession));
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : 'Login tenant gagal.');
          setNotice('');
        }
      } finally {
        if (!cancelled) setBusy(false);
        const url = new URL(window.location.href);
        url.searchParams.delete('impersonate');
        url.hash = '';
        window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);
  const [confirmationDialog, setConfirmationDialog] = useState<ConfirmationDialog | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  useEffect(() => {
    if (!session || page !== 'roles' ||
        !hasPermission(session.user.permissions, 'school.users.view') ||
        !online || offlineMode) return;
    let active = true;
    void request<unknown>('/school/employees/positions', session.token)
      .then((result) => {
        if (active) setStaffPositions(unwrapArray<EmployeePositionRecord>(result, 'positions'));
      })
      .catch((reason: unknown) => {
        if (active) setMessage(reason instanceof Error ? reason.message : 'Daftar jabatan gagal dimuat.', true);
      });
    return () => { active = false; };
  }, [page, session?.school.id, session?.token, session?.user.permissions, online, offlineMode]);
  const videoRef = useRef<HTMLVideoElement>(null);
  const cameraFrameRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<{ stop: () => void } | null>(null);
  const cameraStartGenerationRef = useRef(0);
  const cameraStartingRef = useRef(false);
  const cameraRotationRef = useRef(initialScannerPreferences.cameraManualRotation);
  const autoCameraRotationRef = useRef(0);
  const cameraScreenAngleRef = useRef(0);
  const deviceOrientationRef = useRef<{ beta: number | null; gamma: number | null }>({
    beta: null,
    gamma: null,
  });
  const settingsSyncPromiseRef = useRef<Promise<void> | null>(null);
  const accountChangesSyncPromiseRef = useRef<Promise<void> | null>(null);
  const scannerIdleRef = useRef(false);
  const resetScannerIdleTimerRef = useRef<() => void>(() => {});
  const handleScanRef = useRef<
    (rawValue: string, scanMethod?: 'SCAN_QR' | 'MANUAL_INPUT') => Promise<boolean>
  >(async () => false);
  const wedgeTimerRef = useRef<number | undefined>(undefined);
  const scanFeedbackTimerRef = useRef<number | undefined>(undefined);
  const scanPopupTimerRef = useRef<number | undefined>(undefined);
  const scanInFlightParticipantRef = useRef(new Set<string>());
  const confirmationResolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const reportAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!cameraControlsExpanded) return;
    const timeout = window.setTimeout(() => setCameraControlsExpanded(false), 10_000);
    return () => window.clearTimeout(timeout);
  }, [cameraControlsExpanded, cameraControlsActivity]);
  useEffect(() => {
    setLocalEmployeeTrash(session ? readLocalEmployeeTrash(String(session.school.id)) : []);
  }, [session?.school.id]);
  useEffect(() => {
    if (!session) {
      setNotificationEntries([]);
      setReadNotificationIds([]);
      setDismissedNotificationIds([]);
      return;
    }
    const schoolId = String(session.school.id);
    setNotificationEntries(readActivityLogs(schoolId).sort((a, b) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()));
    setReadNotificationIds(loadNotificationIds(
      `${NOTIFICATION_READ_KEY_PREFIX}:${schoolId}`,
    ));
    setDismissedNotificationIds(loadNotificationIds(
      `${NOTIFICATION_DISMISSED_KEY_PREFIX}:${schoolId}`,
    ));
  }, [session?.school.id]);
  useEffect(() => {
    if (!session) return;
    const schoolId = String(session.school.id);
    const refreshNotificationEntries = (event: Event) => {
      const detail = (event as CustomEvent<{ schoolId?: string }>).detail;
      if (detail?.schoolId !== schoolId) return;
      setNotificationEntries(readActivityLogs(schoolId).sort((a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()));
    };
    window.addEventListener('ruang-hadir:activity-log-updated', refreshNotificationEntries);
    return () => window.removeEventListener('ruang-hadir:activity-log-updated', refreshNotificationEntries);
  }, [session?.school.id]);
  useEffect(() => {
    if (!notificationOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.target instanceof Node && !notificationWrapRef.current?.contains(event.target)) {
        setNotificationOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [notificationOpen]);
  useEffect(() => {
    if (!academicYearSwitcherOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.target instanceof Node && !academicYearSwitcherRef.current?.contains(event.target)) {
        setAcademicYearSwitcherOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [academicYearSwitcherOpen]);
  useEffect(() => {
    if (!profileMenuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.target instanceof Node && !profileWrapRef.current?.contains(event.target)) {
        setProfileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [profileMenuOpen]);
  useEffect(() => {
    if (profileDialog === null && !logoutConfirmationOpen && !confirmationDialog) return;
    const bodyOverflow = document.body.style.overflow;
    const htmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.documentElement.style.overflow = htmlOverflow;
    };
  }, [confirmationDialog, logoutConfirmationOpen, profileDialog]);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let active = true;
    let listener: { remove: () => Promise<void> } | undefined;
    void CapacitorApp.addListener('backButton', () => {
      if (confirmationResolverRef.current) return;
      void requestConfirmation({
        title: 'Keluar dari aplikasi?',
        message: 'Apakah Anda yakin ingin menutup aplikasi?',
        confirmLabel: 'Keluar',
      }).then((accepted) => {
        if (accepted) void CapacitorApp.exitApp();
      });
    })
      .then((handle) => {
        if (active) listener = handle;
        else void handle.remove();
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Tombol kembali gagal diaktifkan.');
      });
    return () => {
      active = false;
      void listener?.remove();
    };
  }, []);
  useEffect(() => () => {
    if (scanFeedbackTimerRef.current !== undefined) {
      window.clearTimeout(scanFeedbackTimerRef.current);
    }
    if (scanPopupTimerRef.current !== undefined) {
      window.clearTimeout(scanPopupTimerRef.current);
    }
  }, []);

  const passwordChecks = {
    length: registrationForm.password.length >= 8,
    uppercase: /[A-Z]/.test(registrationForm.password),
    number: /\d/.test(registrationForm.password),
    symbol: /[^A-Za-z0-9\s]/.test(registrationForm.password),
    maxBytes: new TextEncoder().encode(registrationForm.password).length <= 72,
  };
  const validRegistrationPassword = Object.values(passwordChecks).every(Boolean);
  const resetPasswordChecks = {
    length: passwordResetForm.password.length >= 8,
    uppercase: /[A-Z]/.test(passwordResetForm.password),
    number: /\d/.test(passwordResetForm.password),
    symbol: /[^A-Za-z0-9\s]/.test(passwordResetForm.password),
    maxBytes: new TextEncoder().encode(passwordResetForm.password).length <= 72,
  };
  const validResetPassword = Object.values(resetPasswordChecks).every(Boolean);

  useEffect(() => {
    if (!error && !notice) return;
    const timer = window.setTimeout(() => {
      setError('');
      setNotice('');
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [session, error, notice]);

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ??
      document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon' }));
    if (schoolBranding?.logo_data_url) {
      link.href = schoolBranding.logo_data_url;
      return () => {
        active = false;
        link.href = '/favicon.svg';
      };
    }
    fetchApi(`${API_BASE}/branding/logo`, { cache: 'no-store' })
      .then(async (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Logo platform gagal dimuat (${response.status}).`);
        return response.blob();
      })
      .then(async (blob) => {
        if (!active) return;
        if (!blob) {
          setPlatformLogoUrl('');
          try {
            localStorage.removeItem(PLATFORM_LOGO_KEY);
          } catch {
            // Local cache may be unavailable in private browsing.
          }
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        const dataUrl = await blobToDataUrl(blob);
        link.href = objectUrl;
        if (active && dataUrl) {
          setPlatformLogoUrl(dataUrl);
          try {
            localStorage.setItem(PLATFORM_LOGO_KEY, dataUrl);
          } catch (reason) {
            console.warn('Logo platform tidak dapat disimpan secara lokal.', reason);
          }
        }
      })
      .catch((reason: unknown) => console.error('Favicon platform gagal dimuat.', reason));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (link) link.href = '/favicon.svg';
    };
  }, [schoolBranding?.logo_data_url]);

  useEffect(() => {
    let active = true;
    fetchApi(`${API_BASE}/branding`, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Nama aplikasi gagal dimuat (${response.status}).`);
        return response.json() as Promise<{ application_name?: string }>;
      })
      .then((result) => {
        if (active && result.application_name) {
          setApplicationName(result.application_name);
          try {
            localStorage.setItem(PLATFORM_APPLICATION_NAME_KEY, result.application_name);
          } catch {
            // Local cache may be unavailable in private browsing.
          }
        }
      })
      .catch((reason: unknown) => console.error('Nama aplikasi gagal dimuat.', reason));
    return () => { active = false; };
  }, []);

  useEffect(() => {
    document.title = `${session ? schoolBranding?.application_name || session.school.name : applicationName} · Portal Sekolah`;
  }, [applicationName, schoolBranding?.application_name, session?.school.name]);

  const permissions = session?.user.permissions ?? [];
  const can = (permission: Permission) => hasPermission(permissions, permission);
  const displayApplicationName = session
    ? schoolBranding?.application_name || session.school.name
    : applicationName;
  const dashboardTodayDate = dateInTimeZone(scanClock, settings.timezone);
  const monthlyReportRows = useMemo(() => aggregateMonthlyReport(reportRows), [reportRows]);
  const monthlyPermissionReportRows = useMemo(
    () => aggregateMonthlyPermissionReport(permissionReportRows),
    [permissionReportRows],
  );
  const activeParticipants = useMemo(
    () => participants.filter(isActiveParticipant),
    [participants],
  );
  const todayReportRows = useMemo(
    () => dashboardReportRows.filter((row) => row.attendance_date === dashboardTodayDate),
    [dashboardReportRows, dashboardTodayDate],
  );
  const todayPermissionReportRows = useMemo(
    () => dashboardPermissionReportRows.filter((row) => row.attendance_date === dashboardTodayDate),
    [dashboardPermissionReportRows, dashboardTodayDate],
  );
  const todayPresentParticipantIds = useMemo(
    () => new Set(todayReportRows.filter((row) => row.check_in_at).map((row) => String(row.participant_id))),
    [todayReportRows],
  );
  const activeStudentCount = activeParticipants.length;
  const presentStudentCount = todayPresentParticipantIds.size;
  const attendancePercentage = activeStudentCount > 0
    ? Math.round((presentStudentCount / activeStudentCount) * 100)
    : 0;
  const activeClassroomCount = classrooms.length;
  const averageStudentsPerClass = activeClassroomCount > 0
    ? activeStudentCount / activeClassroomCount
    : 0;
  const averageStudentsLabel = averageStudentsPerClass.toLocaleString('id-ID', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const invalidImportRowCount = participantImportPreview.filter((row) => {
    const nisn = numericDigits(row.participant_code);
    const qrCode = row.qr_code.trim();
    const duplicateNisn = participantImportPreview.some((other) =>
      other.source_row !== row.source_row &&
      numericDigits(other.participant_code) === nisn &&
      Boolean(nisn));
    const existingNisn = participants.some((participant) => numericDigits(participant.nisn ?? '') === nisn && Boolean(nisn));
    const duplicateQr = participantImportPreview.some((other) =>
      other.source_row !== row.source_row &&
      other.qr_code.trim() === qrCode &&
      Boolean(qrCode));
    const existingQr = participants.some((participant) => participant.qr_code.trim() === qrCode && Boolean(qrCode));
    return !row.full_name.trim() ||
      !classrooms.some((classroom) => classroom.id === row.classroom_id) ||
      nisn.length > 10 || numericDigits(row.participant_phone).length > 13 ||
      duplicateNisn || existingNisn || duplicateQr || existingQr;
  }).length;
  const connected = online && !offlineMode;
  const markOfflineIfNeeded = (reason: unknown) => {
    if (!isNetworkUnavailableError(reason)) return false;
    setOfflineMode(true);
    return true;
  };

  useEffect(() => {
    if (!session) return;
    let active = true;
    let firstCheck = true;
    let offlineBootstrapDone = false;
    const refreshSchoolSession = async () => {
      try {
        const result = await request<{ session?: SchoolSession; school?: SchoolInfo; user?: UserInfo }>(
          '/school/auth/me',
          session.token,
        );
        if (!active) return;
        const refreshed = result.session ?? (result.school && result.user
          ? {
            ...session,
            school: { ...session.school, ...result.school },
            user: { ...session.user, ...result.user },
          }
          : session);
        setSession(refreshed);
        localStorage.setItem(SESSION_KEY, JSON.stringify(refreshed));
        setOfflineMode(false);
        if (firstCheck) {
          setPage(initialPage(refreshed));
          if (!refreshed.school.subscription_expired) void loadSchoolData(refreshed);
        } else if (refreshed.school.subscription_expired) {
          setPage('billing');
        }
        firstCheck = false;
      } catch (reason) {
        if (!active) return;
        setOfflineMode(true);
        if (isNetworkUnavailableError(reason)) {
          if (firstCheck && !offlineBootstrapDone) {
            offlineBootstrapDone = true;
            setPage(initialPage(session));
            if (!session.school.subscription_expired) void loadSchoolData(session);
          }
          return;
        }
        setError(reason instanceof Error ? reason.message : 'Sesi sekolah gagal diperbarui.');
      }
    };
    void refreshSchoolSession();
    const timer = window.setInterval(() => void refreshSchoolSession(), 30000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [session?.token]);

  useEffect(() => {
    if (!session || (page !== 'billing' && page !== 'downloads') || session.user.role_key !== 'admin-sekolah') return;
    void loadBillingData();
  }, [page, session?.token]);

  useEffect(() => {
    if (!session || session.user.role_key !== 'admin-sekolah' || (page !== 'billing' && page !== 'downloads') || billingProvider !== 'duitku') {
      setPaymentMethods([]);
      setPaymentMethod('');
      return;
    }
    let active = true;
    request<{ payment_methods: PaymentMethod[] }>(
      `/school/billing/payment-methods?provider=duitku&plan=${billingPlan}`,
      session.token,
    )
      .then((result) => {
        if (!active) return;
        setPaymentMethods(result.payment_methods);
        setPaymentMethod(result.payment_methods[0]?.code ?? '');
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Metode pembayaran Duitku gagal dimuat.');
      });
    return () => { active = false; };
  }, [billingPlan, billingProvider, page, session?.token]);

  useEffect(() => {
    if (!session || !hasPermission(session.user.permissions, 'settings.operational.view')) return;
    request<{ settings: SchoolWhatsappGatewaySettings }>(
      '/school/settings/whatsapp-gateway',
      session.token,
    )
      .then((result) => setWhatsappSettings({
        ...result.settings,
        endpoint_url: result.settings.endpoint_url || DEFAULT_WHATSAPP_GATEWAY_URL,
      }))
      .catch((reason: unknown) => {
        if (!markOfflineIfNeeded(reason)) {
          setError(reason instanceof Error ? reason.message : 'Pengaturan WhatsApp sekolah gagal dimuat.');
        }
      });
  }, [session?.token]);

  useEffect(() => {
    if (!session) {
      setSchoolBranding(null);
      setSchoolBrandingName('');
      setSchoolLogoUpload('');
      setCardBackText(DEFAULT_CARD_BACK_TEXT);
      setCardDesign(DEFAULT_STUDENT_CARD_DESIGN);
      return;
    }
    let active = true;
    setSchoolBranding(null);
    setSchoolBrandingName(session.school.name);
    setSchoolLogoUpload('');
    setCardBackText(DEFAULT_CARD_BACK_TEXT);
    setCardDesign(DEFAULT_STUDENT_CARD_DESIGN);
    try {
      const cachedIdentity = localStorage.getItem(`${SCHOOL_IDENTITY_EXTRA_KEY_PREFIX}:${session.school.id}`);
      if (cachedIdentity) {
        const parsed = JSON.parse(cachedIdentity) as Partial<typeof schoolIdentityExtra>;
        setSchoolIdentityExtra({
          npsn: typeof parsed.npsn === 'string' ? numericDigits(parsed.npsn) : '',
          contact: typeof parsed.contact === 'string' ? numericDigits(parsed.contact) : '',
          email: typeof parsed.email === 'string' ? parsed.email : '',
          address: typeof parsed.address === 'string' ? parsed.address : '',
        });
      } else {
        setSchoolIdentityExtra({ npsn: '', contact: '', email: '', address: '' });
      }
    } catch {
      setSchoolIdentityExtra({ npsn: '', contact: '', email: '', address: '' });
    }
    void (async () => {
      let db: IDBPDatabase<ScannerCache> | null = null;
      try {
        db = await database(session.school.id);
        const cachedBranding = await db.get('branding', 'school');
        if (!active) return;
        if (cachedBranding) {
          setSchoolBranding(cachedBranding);
          setSchoolBrandingName(cachedBranding.application_name);
          setCardBackText(cachedBranding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
          setCardDesign(normalizeStudentCardDesign(cachedBranding.card_design));
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Identitas sekolah lokal gagal dimuat.');
      }
      if (!active) return;
      let fetchedBranding: SchoolBranding;
      try {
        const { branding } = await request<{ branding: SchoolBranding }>('/school/branding', session.token);
        if (!active) return;
        fetchedBranding = branding;
        setSchoolBranding(branding);
        setSchoolBrandingName(branding.application_name);
        setCardBackText(branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
        setCardDesign(normalizeStudentCardDesign(branding.card_design));
      } catch (reason) {
        if (active && !markOfflineIfNeeded(reason)) {
          setError(reason instanceof Error ? reason.message : 'Identitas sekolah gagal dimuat.');
        }
        return;
      }
      if (db) {
        try {
          await db.put('branding', fetchedBranding, 'school');
        } catch (reason) {
          if (active) setError(reason instanceof Error ? reason.message : 'Identitas sekolah gagal disimpan secara lokal.');
        }
      }
    })();
    return () => { active = false; };
  }, [session?.token, session?.school.id]);

  useEffect(() => {
    if (!session || !hasPermission(session.user.permissions, 'settings.operational.view')) return;
    request<{ settings: GoogleSheetsSettings }>(
      '/school/settings/google-sheets',
      session.token,
    )
      .then((result) => setGoogleSheetsSettings(result.settings))
      .catch((reason: unknown) => {
        if (!markOfflineIfNeeded(reason)) {
          setError(reason instanceof Error ? reason.message : 'Pengaturan Google Sheets gagal dimuat.');
        }
      });
  }, [session?.token]);

  useEffect(() => {
    if (!session || !googleSheetsSettings.is_enabled) return;
    let active = true;
    const timer = window.setInterval(() => {
      request<{ settings: GoogleSheetsSettings }>('/school/settings/google-sheets', session.token)
        .then(({ settings: latest }) => {
          if (!active) return;
          setGoogleSheetsSettings((current) => ({
            ...current,
            last_sync_at: latest.last_sync_at,
            sync_error: latest.sync_error,
          }));
        })
        .catch((reason: unknown) => {
          if (active && !markOfflineIfNeeded(reason)) {
            setError(reason instanceof Error ? reason.message : 'Status sinkronisasi Google Sheets gagal dimuat.');
          }
        });
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [session?.token, googleSheetsSettings.is_enabled]);

  useEffect(() => {
    let active = true;
    let checking = false;
    let lastReachability: boolean | null = null;
    let networkListener: { remove: () => Promise<void> } | undefined;
    const updateReachability = (reachable: boolean) => {
      if (!active) return;
      if (reachable && lastReachability !== true) {
        setConnectivityVersion((current) => current + 1);
      }
      lastReachability = reachable;
      setOnline(reachable);
      setOfflineMode(!reachable);
    };
    const checkReachability = async () => {
      if (checking) return;
      checking = true;
      try {
        if (Capacitor.isNativePlatform()) {
          const status = await Network.getStatus();
          updateReachability(status.connected);
        } else {
          updateReachability(navigator.onLine);
        }
      } finally {
        checking = false;
      }
    };
    const onOnline = () => {
      void checkReachability();
    };
    const onOffline = () => {
      updateReachability(false);
    };
    void Network.getStatus().then((status) => {
      if (!active) return;
      if (status.connected) void checkReachability();
      else updateReachability(false);
    }).catch(() => void checkReachability());
    void Network.addListener('networkStatusChange', (status) => {
      if (status.connected) void checkReachability();
      else updateReachability(false);
    }).then((listener) => {
      if (active) networkListener = listener;
      else void listener.remove();
    });
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const timer = window.setInterval(() => void checkReachability(), 2000);
    void checkReachability();
    return () => {
      active = false;
      window.clearInterval(timer);
      void networkListener?.remove();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!session || page !== 'scanner' || !scannerPreferencesReady || scannerIdle) return;
    const screenOrientation = window.screen.orientation;
    const stopCamera = () => {
      cameraStartGenerationRef.current += 1;
      cameraStartingRef.current = false;
      controlsRef.current?.stop();
      controlsRef.current = null;
      const video = videoRef.current;
      if (video?.srcObject instanceof MediaStream) {
        video.srcObject.getTracks().forEach((track) => track.stop());
        video.srcObject = null;
      }
      setCameraActive(false);
      setCameraStarting(false);
    };
    const resumeCamera = () => {
      if (document.hidden) return;
      void startCamera(scannerPreferencesRef.current);
    };
    const updateCameraRotation = () => {
      const screenAngle = screenOrientation?.angle ?? cameraScreenAngleRef.current;
      const nextRotation = cameraRotationForScreen(
        deviceOrientationRef.current.beta,
        deviceOrientationRef.current.gamma,
        screenAngle,
        autoCameraRotationRef.current,
        cameraScreenAngleRef.current,
      );
      cameraScreenAngleRef.current = screenAngle;
      autoCameraRotationRef.current = nextRotation;
      if (scannerPreferencesRef.current.cameraRotationMode !== 'auto') return;
      if (nextRotation !== cameraRotationRef.current) {
        cameraRotationRef.current = nextRotation;
        setCameraRotation(nextRotation);
      }
    };
    const handleDeviceOrientation = (event: DeviceOrientationEvent) => {
      deviceOrientationRef.current = { beta: event.beta, gamma: event.gamma };
      updateCameraRotation();
    };
    const handleScreenOrientationChange = () => updateCameraRotation();
    const handleVisibilityChange = () => {
      if (document.hidden) stopCamera();
      else resumeCamera();
    };
    updateCameraRotation();
    window.addEventListener('deviceorientation', handleDeviceOrientation);
    window.addEventListener('orientationchange', handleScreenOrientationChange);
    screenOrientation?.addEventListener('change', handleScreenOrientationChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    resumeCamera();
    return () => {
      window.removeEventListener('deviceorientation', handleDeviceOrientation);
      window.removeEventListener('orientationchange', handleScreenOrientationChange);
      screenOrientation?.removeEventListener('change', handleScreenOrientationChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopCamera();
    };
  }, [page, session?.school.id, scannerIdle, scannerPreferencesReady]);

  useEffect(() => {
    const frame = cameraFrameRef.current;
    if (!frame || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      setCameraFrameSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [page, session?.school.id]);

  useEffect(() => {
    scannerPreferencesRef.current = scannerPreferences;
  }, [scannerPreferences]);

  useEffect(() => {
    if (!session) {
      setScannerPreferencesReady(false);
      return;
    }
    let active = true;
    setScannerPreferencesReady(false);
    setScannerPreferences(initialScannerPreferences);
    scannerPreferencesRef.current = initialScannerPreferences;
    cameraRotationRef.current = initialScannerPreferences.cameraManualRotation;
    autoCameraRotationRef.current = 0;
    cameraScreenAngleRef.current = window.screen.orientation?.angle ?? 0;
    deviceOrientationRef.current = { beta: null, gamma: null };
    setCameraRotation(initialScannerPreferences.cameraManualRotation);
    void database(session.school.id)
      .then(async (db) => {
        const preferences = await db.get('scannerPreferences', 'default');
        if (!active || !preferences) return;
        const restored = { ...initialScannerPreferences, ...preferences };
        const migrateCameraPreset =
          Number(preferences.cameraOrientationPresetVersion ?? 0) <
          initialScannerPreferences.cameraOrientationPresetVersion;
        restored.cameraOrientationPresetVersion = initialScannerPreferences.cameraOrientationPresetVersion;
        restored.cameraRotationMode = migrateCameraPreset
          ? initialScannerPreferences.cameraRotationMode
          : preferences.cameraRotationMode === 'manual' ? 'manual' : 'auto';
        restored.cameraManualRotation = migrateCameraPreset
          ? initialScannerPreferences.cameraManualRotation
          : normalizeCameraRotation(Number(preferences.cameraManualRotation));
        restored.cameraMirror = migrateCameraPreset
          ? initialScannerPreferences.cameraMirror
          : typeof preferences.cameraMirror === 'boolean'
          ? preferences.cameraMirror
          : initialScannerPreferences.cameraMirror;
        restored.screenSleepMinutes = Number.isFinite(Number(restored.screenSleepMinutes))
          ? Math.min(60, Math.max(1, Math.round(Number(restored.screenSleepMinutes))))
          : initialScannerPreferences.screenSleepMinutes;
        const restoredRotation = restored.cameraRotationMode === 'manual'
          ? restored.cameraManualRotation
          : 0;
        scannerPreferencesRef.current = restored;
        cameraRotationRef.current = restoredRotation;
        setCameraRotation(restoredRotation);
        setScannerPreferences(restored);
        await db.put('scannerPreferences', restored, 'default');
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Pengaturan scanner lokal gagal dimuat.');
      })
      .finally(() => {
        if (active) setScannerPreferencesReady(true);
      });
    return () => { active = false; };
  }, [session?.school.id]);

  useEffect(() => {
    if (!session || page !== 'scanner' || !scannerPreferencesReady) {
      resetScannerIdleTimerRef.current = () => {};
      scannerIdleRef.current = false;
      setScannerIdle(false);
      return;
    }

    let timer: number | undefined;
    let wakeLock: WakeLockSentinel | null = null;
    let wakeLockRequestInFlight = false;
    let disposed = false;
    const releaseWakeLock = () => {
      const current = wakeLock;
      wakeLock = null;
      if (current) {
        void current.release().catch((reason: unknown) =>
          console.warn('Screen wake lock gagal dilepas:', reason));
      }
    };
    const acquireWakeLock = async () => {
      if (!('wakeLock' in navigator) || document.hidden || wakeLock || wakeLockRequestInFlight) return;
      wakeLockRequestInFlight = true;
      try {
        const acquired = await navigator.wakeLock.request('screen');
        if (disposed || document.hidden || scannerIdleRef.current) {
          await acquired.release();
          return;
        }
        wakeLock = acquired;
        acquired.addEventListener('release', () => {
          if (wakeLock === acquired) wakeLock = null;
        }, { once: true });
      } catch (reason) {
        console.warn('Screen wake lock tidak tersedia:', reason);
      } finally {
        wakeLockRequestInFlight = false;
      }
    };
    const resetIdleTimer = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      scannerIdleRef.current = false;
      setScannerIdle(false);
      void acquireWakeLock();
      timer = window.setTimeout(() => {
        timer = undefined;
        scannerIdleRef.current = true;
        setScannerIdle(true);
        releaseWakeLock();
      }, scannerPreferences.screenSleepMinutes * 60 * 1000);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) releaseWakeLock();
      else resetIdleTimer();
    };
    resetScannerIdleTimerRef.current = resetIdleTimer;
    window.addEventListener('pointerdown', resetIdleTimer);
    window.addEventListener('keydown', resetIdleTimer);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    resetIdleTimer();
    return () => {
      disposed = true;
      resetScannerIdleTimerRef.current = () => {};
      window.removeEventListener('pointerdown', resetIdleTimer);
      window.removeEventListener('keydown', resetIdleTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (timer !== undefined) window.clearTimeout(timer);
      releaseWakeLock();
    };
  }, [page, scannerPreferences.screenSleepMinutes, scannerPreferencesReady, session?.school.id]);

  useEffect(() => () => {
    if (wedgeTimerRef.current) window.clearTimeout(wedgeTimerRef.current);
  }, [page]);

  useEffect(() => {
    if (page !== 'downloads') return;
    void request<{ apk_drive_url: string | null }>('/platform/downloads')
      .then((result) => setApkDriveUrl(result.apk_drive_url ?? ''))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Link APK gagal dimuat.'));
  }, [page]);

  useEffect(() => {
    if (!session || page !== 'scanner' || !online) return;
    void syncPending().catch((reason: unknown) => {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        return;
      }
      setError(reason instanceof Error ? reason.message : 'Sinkronisasi otomatis gagal.');
    });
  }, [connectivityVersion, online, page, session?.school.id]);

  useEffect(() => {
    const timer = window.setInterval(() => setScanClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!session || page !== 'scanner' || !online) return;
    const timer = window.setInterval(() => {
      void syncPending().catch((reason: unknown) => {
        if (isNetworkUnavailableError(reason)) {
          setOfflineMode(true);
          return;
        }
        setError(reason instanceof Error ? reason.message : 'Sinkronisasi otomatis gagal.');
      });
    }, 10000);
    return () => window.clearInterval(timer);
  }, [online, page, session?.school.id]);

  useEffect(() => {
    if (!session || !online) return;
    void syncPendingSettings().catch((reason: unknown) => {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        return;
      }
      setError(reason instanceof Error ? reason.message : 'Pengaturan lokal gagal disinkronkan.');
    });
  }, [connectivityVersion, online, session?.school.id, session?.token]);

  useEffect(() => {
    if (!session || !connected) return;
    void syncPendingAccountChanges().catch((reason: unknown) => {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        return;
      }
      setMessage(reason instanceof Error ? reason.message : 'Perubahan pengguna gagal disinkronkan.', true);
    });
  }, [connectivityVersion, connected, session?.school.id, session?.token]);

  useEffect(() => {
    if (!session || !online || offlineMode) return;
    void syncPendingMutations();
  }, [connectivityVersion, online, offlineMode, session?.school.id, session?.token]);

  async function loadSchoolData(
    currentSession: SchoolSession,
    skipCachedMasters = false,
    yearLabel = activeAcademicYear,
  ) {
    if (currentSession.school.subscription_expired) return;
    const db = await database(currentSession.school.id);
    const schoolId = String(currentSession.school.id);
    const cached = readAcademicYearDataCache<Participant[]>(schoolId, yearLabel, 'participants')
      ?? await db.getAll('participants');
    const cachedEmployees = readAcademicYearDataCache<ScannableEmployee[]>(schoolId, yearLabel, 'scanner-employees')
      ?? await db.getAll('employees');
    const cachedStaffRoster = readAcademicYearDataCache<EmployeeRecord[]>(schoolId, yearLabel, 'employees')
      ?? await db.getAll('staffRoster');
    const canReadMaster = hasPermission(currentSession.user.permissions, 'participants.view') ||
      hasPermission(currentSession.user.permissions, 'scanner.use');
    const canReadEmployees = hasPermission(currentSession.user.permissions, 'scanner.use') ||
      hasPermission(currentSession.user.permissions, 'school.users.view');
    const canReadStaffRoster = hasPermission(currentSession.user.permissions, 'school.users.view') ||
      hasPermission(currentSession.user.permissions, 'school.users.edit');
    const canReadSettings = hasPermission(currentSession.user.permissions, 'settings.operational.view') ||
      canReadMaster;
    setParticipants(canReadMaster && !skipCachedMasters ? cached : []);
    setScannableEmployees(canReadEmployees && !skipCachedMasters ? cachedEmployees : []);
    setStaffRecords(canReadStaffRoster && !skipCachedMasters ? cachedStaffRoster : []);
    setClassrooms([]);
    const cachedSettings = canReadSettings
      ? readAcademicYearDataCache<OperationalSettings>(schoolId, yearLabel, 'settings')
        ?? await db.get('settings', 'operational')
      : undefined;
    if (cachedSettings && canReadSettings && !skipCachedMasters) {
      const normalizedCachedSettings = operationalSettingsFromResponse(cachedSettings);
      setSettings(normalizedCachedSettings);
      setOperationalForm(normalizedCachedSettings);
    }
    if (!online) {
      setOfflineMode(true);
      if (canReadMaster && !cached.length) {
        setError('Master peserta lokal belum tersedia. Hubungkan internet untuk menyinkronkannya sebelum scan.');
      }
      await refreshPendingCount(currentSession.school.id);
      return;
    }
    try {
      const [
        participantResponse,
        classroomResponse,
        settingResponse,
        employeeResponse,
        staffResponse,
        academicYearsResponse,
      ] = await Promise.allSettled([
        canReadMaster ? request<unknown>('/school/participants', currentSession.token) : Promise.resolve(null),
        canReadMaster ? request<unknown>('/school/classrooms', currentSession.token) : Promise.resolve(null),
        canReadSettings ? request<unknown>('/school/settings', currentSession.token) : Promise.resolve(null),
        canReadEmployees ? request<unknown>('/school/scanner-employees', currentSession.token) : Promise.resolve(null),
        canReadStaffRoster ? request<unknown>('/school/employees', currentSession.token) : Promise.resolve(null),
        canReadMaster ? request<unknown>('/school/academic-years', currentSession.token) : Promise.resolve(null),
      ]);
      const participantResult = participantResponse.status === 'fulfilled' ? participantResponse.value : null;
      const classroomResult = classroomResponse.status === 'fulfilled' ? classroomResponse.value : null;
      const settingResult = settingResponse.status === 'fulfilled' ? settingResponse.value : null;
      const employeeResult = employeeResponse.status === 'fulfilled' ? employeeResponse.value : null;
      const staffResult = staffResponse.status === 'fulfilled' ? staffResponse.value : null;
      const academicYearsResult = academicYearsResponse.status === 'fulfilled' ? academicYearsResponse.value : null;
      const failedResponse = [participantResponse, classroomResponse, settingResponse, employeeResponse, staffResponse]
        .find((response) => response.status === 'rejected');
      if (participantResult) {
        const freshParticipants = unwrapArray<Participant>(participantResult, 'participants')
          .map((item) => ({
            ...item,
            id: String(item.id),
            nisn: /^\d+$/.test(String(item.nisn ?? '').trim())
              ? String(item.nisn).trim()
              : /^\d+$/.test(String(item.participant_code ?? '').trim())
                ? String(item.participant_code).trim()
                : '',
          }));
        setParticipants(freshParticipants);
        writeAcademicYearDataCache(schoolId, yearLabel, 'participants', freshParticipants);
        const write = db.transaction('participants', 'readwrite');
        await write.store.clear();
        for (const participant of freshParticipants) await write.store.put(participant);
        await write.done;
      }
      if (classroomResult && typeof classroomResult === 'object') {
        setClassrooms(unwrapArray<Classroom>(classroomResult, 'classrooms'));
      }
      if (employeeResult) {
        const freshEmployees = unwrapArray<ScannableEmployee>(employeeResult, 'employees')
          .map((item) => ({ ...item, id: String(item.id) }));
        setScannableEmployees(freshEmployees);
        writeAcademicYearDataCache(schoolId, yearLabel, 'scanner-employees', freshEmployees);
        const write = db.transaction('employees', 'readwrite');
        await write.store.clear();
        for (const employee of freshEmployees) await write.store.put(employee);
        await write.done;
      }
      if (staffResult) {
        const freshStaff = unwrapArray<EmployeeRecord>(staffResult, 'employees')
          .map((item) => ({ ...item, id: String(item.id) }));
        setStaffRecords(freshStaff);
        writeAcademicYearDataCache(schoolId, yearLabel, 'employees', freshStaff);
        const write = db.transaction('staffRoster', 'readwrite');
        await write.store.clear();
        for (const employee of freshStaff) await write.store.put(employee);
        await write.done;
      }
      if (settingResult) {
        const nextSettings = operationalSettingsFromResponse(settingResult);
        setSettings(nextSettings);
        setOperationalForm(nextSettings);
        writeAcademicYearDataCache(schoolId, yearLabel, 'settings', nextSettings);
        await db.put('settings', nextSettings, 'operational');
      }
      if (academicYearsResult) {
        const freshYears = unwrapArray<AcademicYearRecord>(academicYearsResult, 'academic_years')
          .map((item) => ({
            ...item,
            id: String(item.id),
            is_active: Boolean(Number(item.is_active)),
          }));
        setAcademicYears(freshYears);
        try {
          writeAcademicYearCache(String(currentSession.school.id), freshYears);
          setAcademicYearError('');
        } catch (reason) {
          setAcademicYearError(reason instanceof Error
            ? `Tahun ajaran tersinkron, tetapi cache perangkat gagal disimpan: ${reason.message}`
            : 'Tahun ajaran tersinkron, tetapi cache perangkat gagal disimpan.');
        }
      } else if (academicYearsResponse.status === 'rejected' && !isNetworkUnavailableError(academicYearsResponse.reason)) {
        setAcademicYearError(academicYearsResponse.reason instanceof Error
          ? academicYearsResponse.reason.message
          : 'Tahun ajaran gagal disinkronkan.');
      }
      if (failedResponse) {
        setOfflineMode(true);
        setError(failedResponse.reason instanceof Error
          ? failedResponse.reason.message
          : 'Sebagian data master gagal dimuat.');
      } else {
        setOfflineMode(false);
        setError('');
      }
    } catch (reason) {
      setOfflineMode(true);
      if (canReadMaster && !cached.length) {
        setError(isNetworkUnavailableError(reason)
          ? 'Master peserta lokal belum tersedia. Hubungkan internet untuk menyinkronkannya sebelum scan.'
          : reason instanceof Error
            ? `${reason.message} Master peserta lokal belum tersedia.`
            : 'Tidak dapat memuat master peserta lokal.');
      }
    }
    await refreshPendingCount(currentSession.school.id);
  }

  function cacheQueuedAcademicYearOperation(
    kind: PendingAcademicYearOperation['kind'],
    yearLabel: string,
    startDate?: string,
    endDate?: string,
    copyOptions?: AcademicYearCopyOptions,
    settingsSnapshot?: OperationalSettings,
  ) {
    if (!session) return;
    const schoolId = String(session.school.id);
    const current = readPendingAcademicYearOperations(schoolId);
    if (current.some((item) => item.kind === kind && item.year_label === yearLabel)) return;
    const operation: PendingAcademicYearOperation = {
      id: globalThis.crypto?.randomUUID?.() ?? `year-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind,
      year_label: yearLabel,
      ...(startDate && endDate ? { start_date: startDate, end_date: endDate } : {}),
      ...(copyOptions ? { copy_options: copyOptions } : {}),
      ...(settingsSnapshot ? { settings_snapshot: settingsSnapshot } : {}),
      created_at: new Date().toISOString(),
    };
    const nextOperations = [...current, operation];
    writePendingAcademicYearOperations(schoolId, nextOperations);
    const existing = academicYears.find((item) => item.year_label === yearLabel);
    const next = existing
      ? academicYears.map((item) => ({
        ...item,
        is_active: kind === 'activate' ? item.year_label === yearLabel : item.is_active,
      }))
      : [...academicYears, {
        id: `pending:${operation.id}`,
        year_label: yearLabel,
        is_active: kind === 'activate',
        ...(startDate && endDate ? { start_date: startDate, end_date: endDate } : {}),
      }];
    if (kind === 'activate') {
      next.forEach((item) => { item.is_active = item.year_label === yearLabel; });
    }
    try {
      writeAcademicYearCache(schoolId, next);
    } catch (reason) {
      setAcademicYearError(reason instanceof Error
        ? `Perubahan menunggu sinkronisasi, tetapi cache gagal diperbarui: ${reason.message}`
        : 'Perubahan menunggu sinkronisasi, tetapi cache gagal diperbarui.');
    }
    setAcademicYears(next);
  }

  async function refreshAcademicYears() {
    if (!session) return;
    const result = await request<unknown>('/school/academic-years', session.token);
    const years = unwrapArray<AcademicYearRecord>(result, 'academic_years')
      .map((item) => ({
        ...item,
        id: String(item.id),
        is_active: Boolean(Number(item.is_active)),
      }));
    setAcademicYears(years);
    writeAcademicYearCache(String(session.school.id), years);
    setAcademicYearError('');
  }

  async function createAcademicYear(
    yearLabel: string,
    startDate: string,
    endDate: string,
    copyOptions: AcademicYearCopyOptions,
  ): Promise<boolean> {
    if (!session || !can('participants.edit')) return false;
    const settingsSnapshot = copyOptions.attendanceSettings ? settings : initialSettings;
    const createBody = {
      year_label: yearLabel,
      start_date: startDate,
      end_date: endDate,
      copy_options: copyOptions,
      settings_snapshot: settingsSnapshot,
    };
    const copyLocalYearData = () => {
      const schoolId = String(session.school.id);
      try {
        localStorage.setItem(
          extracurricularStorageKey(schoolId, yearLabel),
          JSON.stringify(copyOptions.extracurriculars ? extracurriculars : []),
        );
        localStorage.setItem(
          classroomMetadataStorageKey(schoolId, yearLabel),
          JSON.stringify(copyOptions.participants
            ? readClassroomMetadata(schoolId, activeAcademicYear)
            : {}),
        );
        writeAcademicYearDataCache(
          schoolId,
          yearLabel,
          'participants',
          copyOptions.participants ? participants : [],
        );
        writeAcademicYearDataCache(
          schoolId,
          yearLabel,
          'employees',
          copyOptions.employees ? staffRecords : [],
        );
        writeAcademicYearDataCache(
          schoolId,
          yearLabel,
          'scanner-employees',
          copyOptions.employees ? scannableEmployees : [],
        );
        writeAcademicYearDataCache(schoolId, yearLabel, 'settings', settingsSnapshot);
      } catch (reason) {
        setAcademicYearError(reason instanceof Error
          ? `Tahun ajaran tersimpan, tetapi cache salinan di perangkat gagal: ${reason.message}`
          : 'Tahun ajaran tersimpan, tetapi cache salinan di perangkat gagal.');
      }
    };
    setAcademicYearBusy(true);
    setAcademicYearError('');
    try {
      if (!online || offlineMode) {
        cacheQueuedAcademicYearOperation('create', yearLabel, startDate, endDate, copyOptions, settingsSnapshot);
        copyLocalYearData();
        setMessage(`Tahun ajaran ${yearLabel} disimpan di perangkat dan menunggu sinkronisasi.`);
        return true;
      }
      await request('/school/academic-years', session.token, {
        method: 'POST',
        body: createBody,
      });
      copyLocalYearData();
      await refreshAcademicYears();
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Tambah tahun ajaran',
        target: yearLabel,
      });
      setMessage(`Tahun ajaran ${yearLabel} berhasil ditambahkan.`);
      return true;
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        cacheQueuedAcademicYearOperation('create', yearLabel, startDate, endDate, copyOptions, settingsSnapshot);
        copyLocalYearData();
        setMessage(`Koneksi terputus. Tahun ajaran ${yearLabel} disimpan lokal dan menunggu sinkronisasi.`);
        return true;
      } else {
        setAcademicYearError(reason instanceof Error ? reason.message : 'Tahun ajaran gagal ditambahkan.');
        return false;
      }
    } finally {
      setAcademicYearBusy(false);
    }
  }

  async function activateAcademicYear(yearLabel: string) {
    if (!session || !can('participants.edit') || yearLabel === activeAcademicYear) return;
    if (!await requestConfirmation({
      title: 'Ganti tahun ajaran aktif?',
      message: `Tahun ajaran aktif akan berubah menjadi ${yearLabel}. Riwayat absensi tidak diubah; pindah kelas siswa dilakukan terpisah.`,
      confirmLabel: 'Ganti tahun ajaran',
    })) return;
    setAcademicYearBusy(true);
    setAcademicYearError('');
    try {
      if (!online || offlineMode) {
        cacheQueuedAcademicYearOperation('activate', yearLabel);
        const db = await database(session.school.id);
        const schoolId = String(session.school.id);
        setParticipants(
          readAcademicYearDataCache<Participant[]>(schoolId, yearLabel, 'participants')
            ?? await db.getAll('participants'),
        );
        setStaffRecords(
          readAcademicYearDataCache<EmployeeRecord[]>(schoolId, yearLabel, 'employees')
            ?? await db.getAll('staffRoster'),
        );
        setScannableEmployees(
          readAcademicYearDataCache<ScannableEmployee[]>(schoolId, yearLabel, 'scanner-employees')
            ?? await db.getAll('employees'),
        );
        const cachedYearSettings = readAcademicYearDataCache<OperationalSettings>(schoolId, yearLabel, 'settings');
        if (cachedYearSettings) {
          setSettings(cachedYearSettings);
          setOperationalForm(cachedYearSettings);
        }
        setMessage(`Tahun ajaran ${yearLabel} disimpan lokal dan menunggu sinkronisasi.`);
      } else {
        await request('/school/academic-years/active', session.token, {
          method: 'PUT',
          body: { year_label: yearLabel },
        });
        await refreshAcademicYears();
        await loadSchoolData(session, true, yearLabel);
        setMessage(`Tahun ajaran aktif berubah ke ${yearLabel}.`);
      }
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Ganti tahun ajaran aktif',
        target: yearLabel,
      });
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        cacheQueuedAcademicYearOperation('activate', yearLabel);
        setMessage(`Koneksi terputus. Tahun ajaran ${yearLabel} disimpan lokal dan menunggu sinkronisasi.`);
      } else {
        setAcademicYearError(reason instanceof Error ? reason.message : 'Tahun ajaran aktif gagal diubah.');
      }
    } finally {
      setAcademicYearBusy(false);
    }
  }

  async function updateAcademicYearDates(id: string, startDate: string, endDate: string): Promise<boolean> {
    if (!session || !can('participants.edit')) return false;
    if (!online || offlineMode) {
      setAcademicYearError('Edit rentang tanggal memerlukan koneksi internet. Tidak ada perubahan yang disimpan.');
      return false;
    }
    setAcademicYearBusy(true);
    setAcademicYearError('');
    try {
      const year = academicYears.find((item) => item.id === id);
      if (!year) throw new Error('Tahun pelajaran tidak ditemukan di perangkat.');
      await request(`/school/academic-years/${encodeURIComponent(id)}`, session.token, {
        method: 'PUT',
        body: { start_date: startDate, end_date: endDate },
      });
      await refreshAcademicYears();
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Ubah rentang tahun pelajaran',
        target: year.year_label,
        note: `${startDate} – ${endDate}`,
      });
      setMessage(`Rentang tanggal ${year.year_label} berhasil diperbarui.`);
      return true;
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) setOfflineMode(true);
      setAcademicYearError(reason instanceof Error ? reason.message : 'Rentang tanggal tahun pelajaran gagal diperbarui.');
      return false;
    } finally {
      setAcademicYearBusy(false);
    }
  }

  async function deleteAcademicYear(year: AcademicYearRecord) {
    if (!session || !can('participants.edit') || Boolean(Number(year.is_active))) return;
    if (!await requestConfirmation({
      title: 'Hapus tahun pelajaran?',
      message: `Tahun pelajaran ${year.year_label} akan dihapus dari daftar. Cache historis kelas dan ekstrakurikuler di perangkat tidak ikut dihapus.`,
      confirmLabel: 'Hapus tahun pelajaran',
    })) return;
    if (!online || offlineMode) {
      setAcademicYearError('Menghapus tahun pelajaran memerlukan koneksi internet. Tidak ada perubahan yang disimpan.');
      return;
    }
    setAcademicYearBusy(true);
    setAcademicYearError('');
    try {
      await request(`/school/academic-years/${encodeURIComponent(year.id)}`, session.token, {
        method: 'DELETE',
      });
      await refreshAcademicYears();
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Hapus tahun pelajaran',
        target: year.year_label,
      });
      setMessage(`Tahun pelajaran ${year.year_label} berhasil dihapus.`);
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) setOfflineMode(true);
      setAcademicYearError(reason instanceof Error ? reason.message : 'Tahun pelajaran gagal dihapus.');
    } finally {
      setAcademicYearBusy(false);
    }
  }

  async function syncPendingMutations() {
    if (!session || !online || offlineMode || pendingMutationSyncRef.current) return;
    pendingMutationSyncRef.current = true;
    const schoolId = String(session.school.id);
    try {
      let yearOperations = readPendingAcademicYearOperations(schoolId);
      const hadYearOperations = yearOperations.length > 0;
      while (yearOperations.length) {
        const operation = yearOperations[0];
        try {
          if (operation.kind === 'create') {
            await request('/school/academic-years', session.token, {
              method: 'POST',
              body: {
                year_label: operation.year_label,
                ...(operation.start_date && operation.end_date
                  ? { start_date: operation.start_date, end_date: operation.end_date }
                  : {}),
                ...(operation.copy_options ? { copy_options: operation.copy_options } : {}),
                ...(operation.settings_snapshot ? { settings_snapshot: operation.settings_snapshot } : {}),
              },
            });
          } else {
            await request('/school/academic-years/active', session.token, {
              method: 'PUT',
              body: { year_label: operation.year_label },
            });
          }
          yearOperations = yearOperations.filter((item) => item.id !== operation.id);
          writePendingAcademicYearOperations(schoolId, yearOperations);
        } catch (reason) {
          if (isNetworkUnavailableError(reason)) {
            setOfflineMode(true);
          } else {
            setAcademicYearError(reason instanceof Error
              ? `Sinkronisasi ${operation.year_label} gagal: ${reason.message}`
              : `Sinkronisasi ${operation.year_label} gagal.`);
          }
          return;
        }
      }
      if (hadYearOperations && readPendingAcademicYearOperations(schoolId).length === 0) {
        try {
          await refreshAcademicYears();
        } catch (reason) {
          if (isNetworkUnavailableError(reason)) setOfflineMode(true);
          else setAcademicYearError(reason instanceof Error ? reason.message : 'Daftar tahun ajaran gagal diperbarui.');
        }
      }
      const db = await database(session.school.id);
      const participantChanges = (await db.getAll('pendingParticipantChanges'))
        .filter((change) => change.school_id === schoolId)
        .sort((left, right) => left.created_at.localeCompare(right.created_at));
      for (const change of participantChanges) {
        try {
          await request(`/school/participants/${change.participant_id}`, session.token, {
            method: 'PUT',
            body: change.changes,
          });
          await db.delete('pendingParticipantChanges', change.id);
        } catch (reason) {
          if (isNetworkUnavailableError(reason)) setOfflineMode(true);
          else setMessage(reason instanceof Error
            ? `Perubahan peserta ${change.participant_id} belum tersinkron: ${reason.message}`
            : `Perubahan peserta ${change.participant_id} belum tersinkron.`, true);
          return;
        }
      }
      const attendanceUpdates = (await db.getAll('pendingAttendanceUpdates'))
        .filter((update) => update.school_id === schoolId)
        .sort((left, right) => left.created_at.localeCompare(right.created_at));
      for (const update of attendanceUpdates) {
        const payload = update.payload;
        try {
          await request('/school/attendance/report', session.token, {
            method: 'PUT',
            body: {
              participant_id: payload.participantId,
              attendance_date: payload.attendanceDate,
              check_in_at: payload.checkInAt,
              check_out_at: payload.checkOutAt,
              attendance_status: payload.attendanceStatus ?? 'default',
              person_type: payload.personType ?? 'participant',
              note: payload.note,
              skip_if_exists: payload.skipIfExists === true,
            },
          });
          await db.delete('pendingAttendanceUpdates', update.id);
        } catch (reason) {
          if (isNetworkUnavailableError(reason)) setOfflineMode(true);
          else setMessage(reason instanceof Error
            ? `Status kehadiran ${payload.participantId} tanggal ${payload.attendanceDate} belum tersinkron: ${reason.message}`
            : `Status kehadiran ${payload.participantId} tanggal ${payload.attendanceDate} belum tersinkron.`, true);
          return;
        }
      }
    } finally {
      pendingMutationSyncRef.current = false;
    }
  }

  async function loadBillingData() {
    if (!session) return;
    try {
      const result = await request<BillingData>('/school/billing', session.token);
      setBillingData(result);
      setBillingEmail(result.billing_email ?? '');
      if (!result.providers[billingProvider]) {
        const nextProvider = (['xendit', 'kasera', 'duitku', 'qris'] as const)
          .find((provider) => result.providers[provider]);
        if (nextProvider) setBillingProvider(nextProvider);
      }
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Informasi tagihan gagal dimuat.');
    }
  }

  async function refreshPendingCount(schoolId = session?.school.id) {
    if (schoolId == null) return;
    const db = await database(schoolId);
    setPendingCount(await db.countFromIndex('queue', 'by-status', 'pending'));
  }

  function scanBelongsToCurrentAttendanceMode(scan: QueuedScan): boolean {
    return scannerAttendanceMode === 'event'
      ? scan.jenis_absen === 'custom_event' && scan.custom_event_id === attendanceEventId
      : scan.jenis_absen !== 'custom_event';
  }

  async function resetLocalHistory() {
    if (!session || !await requestConfirmation({
      title: 'Reset riwayat scanner',
      message: `Hapus riwayat ${scannerAttendanceMode === 'event' ? 'event' : 'absensi reguler'} yang sudah tersinkron dari perangkat ini? Scan yang belum tersinkron akan tetap disimpan dan dicoba ulang.`,
      confirmLabel: 'Hapus riwayat tersinkron',
    })) return;
    try {
      const db = await database(session.school.id);
      const transaction = db.transaction(['queue', 'attendanceState'], 'readwrite');
      const queue = transaction.objectStore('queue');
      const attendanceState = transaction.objectStore('attendanceState');
      const scans = await queue.getAll();
      for (const scan of scans) {
        if (scan.status_sync !== 'synced' || !scanBelongsToCurrentAttendanceMode(scan)) continue;
        if (scan.jenis_absen !== 'custom_event') {
          const key = dailyAttendanceKey(scan.id_peserta, scan.attendance_date, scan.person_type);
          const previous = await attendanceState.get(key);
          await attendanceState.put(mergeDailyAttendanceState(previous, scan));
        }
        await queue.delete(scan.id_unik);
      }
      await transaction.done;
      setPendingCount(await db.countFromIndex('queue', 'by-status', 'pending'));
      setHistoryResetVersion((current) => current + 1);
      setMessage(`Riwayat ${scannerAttendanceMode === 'event' ? 'event' : 'absensi reguler'} yang sudah tersinkron berhasil dihapus. Scan pending tetap tersimpan.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Riwayat scanner gagal dihapus.', true);
    }
  }

  async function createOfflineHistoryWorkbook(): Promise<{ blob: Blob; filename: string; rowCount: number }> {
    if (!session) throw new Error('Sesi sekolah tidak tersedia.');
    const db = await database(session.school.id);
    const [scans, participants] = await Promise.all([
      db.getAll('queue'),
      db.getAll('participants'),
    ]);
    const filteredScans = scans.filter(scanBelongsToCurrentAttendanceMode);
    if (!filteredScans.length) throw new Error('Belum ada data riwayat pada mode absensi ini untuk diekspor.');

    const participantNames = new Map(participants.map((participant) => [
      String(participant.id),
      participant.full_name,
    ]));
    const sortedScans = [...filteredScans].sort((left, right) =>
      right.client_timestamp.localeCompare(left.client_timestamp),
    );
    const ExcelJS = await loadExcelJS();
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Ruang Hadir';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Riwayat Scan');
    sheet.columns = [
      { header: 'Nama Peserta', key: 'participant_name', width: 32 },
      { header: 'ID Peserta', key: 'participant_id', width: 14 },
      { header: 'Tanggal', key: 'attendance_date', width: 14 },
      { header: 'Waktu', key: 'client_timestamp', width: 24 },
      { header: 'Jenis Absensi', key: 'event_type', width: 16 },
      { header: 'Status Kehadiran', key: 'attendance_status', width: 18 },
      { header: 'Menit Terlambat', key: 'late_minutes', width: 16 },
      { header: 'Metode Scan', key: 'scan_method', width: 16 },
      { header: 'Status Sinkronisasi', key: 'sync_status', width: 20 },
      { header: 'ID Unik', key: 'id_unik', width: 38 },
    ];
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF176F4C' },
    };
    sortedScans.forEach((scan) => {
      sheet.addRow({
        participant_name: scan.participant_name ??
          participantNames.get(scan.id_peserta) ??
          'Nama tidak tersedia',
        participant_id: scan.id_peserta,
        attendance_date: formatAttendanceDate(scan.attendance_date),
        client_timestamp: toLocalTime(scan.client_timestamp, settings.timezone),
        event_type: scan.jenis_absen === 'custom_event'
          ? `Event · ${scan.custom_event_name ?? scan.custom_event_id ?? 'Event'}`
          : scan.jenis_absen === 'check_in'
          ? 'Masuk'
          : scan.jenis_absen === 'check_out'
            ? 'Pulang'
            : scan.jenis_absen === 'permission_check_out'
              ? 'Izin Pulang'
            : scan.jenis_absen === 'permission_out'
              ? 'Izin Keluar'
              : 'Masuk Kembali',
        attendance_status: scan.status_kehadiran || '',
        late_minutes: Number(scan.menit_terlambat ?? 0),
        scan_method: scan.scan_method === 'MANUAL_INPUT' ? 'Input Manual' : 'QR/Barcode',
        sync_status: scan.status_sync === 'synced' ? 'Tersimpan di server' : 'Belum ke server',
        id_unik: scan.id_unik,
      });
    });
    sheet.autoFilter = {
      from: 'A1',
      to: `J${sortedScans.length + 1}`,
    };
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
    const filename = `riwayat-scan-${dateInTimeZone(new Date(), settings.timezone)}.xlsx`;
    return {
      blob: new Blob([bytes.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      filename,
      rowCount: sortedScans.length,
    };
  }

  async function saveOfflineHistoryExcel() {
    if (!session) return;
    setOfflineExportBusy(true);
    setError('');
    setNotice('');
    try {
      const exported = await createOfflineHistoryWorkbook();
      if (Capacitor.getPlatform() === 'android') {
        const result = await DocumentSaver.saveFile({
          filename: exported.filename,
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          data: await blobToBase64(exported.blob),
        });
        if (!result.canceled) {
          setNotice(`${exported.rowCount} data riwayat scan berhasil disimpan ke Excel.`);
        }
        return;
      }
      if (Capacitor.isNativePlatform()) {
        const result = await Filesystem.writeFile({
          path: `Download/${exported.filename}`,
          data: await blobToBase64(exported.blob),
          directory: Directory.Documents,
          recursive: true,
        });
        setNotice(`${exported.rowCount} data riwayat scan berhasil disimpan: ${result.uri}`);
        return;
      }
      const savePicker = (window as Window & {
        showSaveFilePicker?: (options: {
          suggestedName: string;
          types: Array<{ description: string; accept: Record<string, string[]> }>;
        }) => Promise<{ createWritable: () => Promise<{ write: (value: Blob) => Promise<void>; close: () => Promise<void> }> }>;
      }).showSaveFilePicker;
      if (typeof savePicker === 'function') {
        const handle = await savePicker.call(window, {
          suggestedName: exported.filename,
          types: [{
            description: 'Excel Workbook',
            accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] },
          }],
        });
        const writable = await handle.createWritable();
        await writable.write(exported.blob);
        await writable.close();
        setNotice(`${exported.rowCount} data riwayat scan berhasil disimpan ke Excel.`);
      } else {
        const url = URL.createObjectURL(exported.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = exported.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice(`${exported.rowCount} data riwayat scan berhasil diekspor ke Excel.`);
      }
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      setMessage(reason instanceof Error ? reason.message : 'Riwayat offline gagal diekspor.', true);
    } finally {
      setOfflineExportBusy(false);
    }
  }

  async function shareOfflineHistoryExcel() {
    if (!session) return;
    setOfflineExportBusy(true);
    setError('');
    setNotice('');
    try {
      const exported = await createOfflineHistoryWorkbook();
      if (Capacitor.isNativePlatform()) {
        const saved = await Filesystem.writeFile({
          path: exported.filename,
          data: await blobToBase64(exported.blob),
          directory: Directory.Cache,
        });
        await Share.share({
          title: 'Riwayat scan absensi',
          text: `${exported.rowCount} data riwayat scan`,
          files: [saved.uri],
          dialogTitle: 'Bagikan riwayat scan',
        });
        setNotice(`${exported.rowCount} data riwayat scan siap dibagikan.`);
        return;
      }
      if (!navigator.share) {
        await saveOfflineHistoryExcel();
        return;
      }
      const file = new File([exported.blob], exported.filename, {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      if (navigator.canShare && !navigator.canShare({ files: [file] })) {
        await saveOfflineHistoryExcel();
        return;
      }
      await navigator.share({
        title: 'Riwayat scan absensi',
        text: `${exported.rowCount} data riwayat scan`,
        files: [file],
      });
      setNotice(`${exported.rowCount} data riwayat scan siap dibagikan.`);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      setMessage(reason instanceof Error ? reason.message : 'Riwayat offline gagal dibagikan.', true);
    } finally {
      setOfflineExportBusy(false);
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request<unknown>('/school/auth/login', undefined, {
        method: 'POST',
        body: loginForm,
      });
      const accessToken = extractSchoolAccessToken(result);
      if (!accessToken) {
        throw new Error('API sekolah tidak mengembalikan token sesi. Periksa URL backend dan versi API sekolah.');
      }
      const current = await request<{ user?: UserInfo; school?: SchoolInfo }>(
        '/school/auth/me',
        accessToken,
      );
      if (!current.user || !current.school || !Array.isArray(current.user.permissions)) {
        throw new Error('Backend tidak mengembalikan profil sesi sekolah yang valid.');
      }
      const nextSession: SchoolSession = {
        token: accessToken,
        school: current.school,
        user: current.user,
      };
      setSession(nextSession);
      localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
      setLoginForm((current) => ({ ...current, password: '' }));
      setPage(initialPage(nextSession));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Login sekolah gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function startRegistration(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ challenge_id: string; message: string }>(
        '/school/auth/register/start',
        undefined,
        { method: 'POST', body: registrationForm },
      );
      setRegistrationChallengeId(result.challenge_id);
      setRegistrationOtp('');
      setLoginView('verify');
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Permintaan OTP gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function verifyRegistration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request<{
        school: SchoolInfo;
        admin_username: string;
        message: string;
      }>('/school/auth/register/verify', undefined, {
        method: 'POST',
        body: { challenge_id: registrationChallengeId, otp: registrationOtp },
      });
      setLoginForm({
        school_code: result.school.school_code,
        username: result.admin_username,
        password: '',
      });
      setRegistrationForm(initialRegistrationForm);
      setRegistrationChallengeId('');
      setRegistrationOtp('');
      setLoginView('login');
      setNotice(`${result.message} Kode sekolah Anda: ${result.school.school_code}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Verifikasi OTP gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function startPasswordReset(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ challenge_id: string; message: string }>(
        '/school/auth/password-reset/start',
        undefined,
        {
          method: 'POST',
          body: {
            school_code: passwordResetForm.school_code,
            whatsapp_phone: passwordResetForm.whatsapp_phone,
          },
        },
      );
      setPasswordResetChallengeId(result.challenge_id);
      setPasswordResetForm((current) => ({ ...current, otp: '' }));
      setLoginView('reset-password');
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Permintaan reset kata sandi gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function verifyPasswordReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!validResetPassword) {
      setError('Kata sandi harus minimal 8 karakter dan memiliki huruf besar, angka, serta simbol.');
      return;
    }
    setBusy(true);
    try {
      const result = await request<{ message: string }>(
        '/school/auth/password-reset/verify',
        undefined,
        {
          method: 'POST',
          body: {
            challenge_id: passwordResetChallengeId,
            otp: passwordResetForm.otp,
            password: passwordResetForm.password,
          },
        },
      );
      setLoginForm({
        school_code: passwordResetForm.school_code,
        username: passwordResetForm.whatsapp_phone,
        password: '',
      });
      setPasswordResetForm(initialPasswordResetForm);
      setPasswordResetChallengeId('');
      setShowResetPassword(false);
      setLoginView('login');
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Kode verifikasi atau reset kata sandi tidak valid.');
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    try {
      localStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(SESSION_KEY);
    } catch (reason) {
      setMessage(reason instanceof Error
        ? `Sesi lokal gagal dihapus: ${reason.message}`
        : 'Sesi lokal gagal dihapus.', true);
      return;
    }
    controlsRef.current?.stop();
    controlsRef.current = null;
    setSession(null);
    setParticipants([]);
    setStaffRecords([]);
    setScannableEmployees([]);
    setUsers([]);
    setPage('dashboard');
    setError('');
    setNotice('');
  }

  function openProfileDialog() {
    if (!session) return;
    setProfileForm({
      display_name: session.user.display_name,
      username: session.user.username ?? '',
      whatsapp_phone: session.user.whatsapp_phone ?? '',
      profile_photo_data: session.user.profile_photo_data ?? null,
      profile_photo_changed: false,
    });
    setProfileMenuOpen(false);
    setNotificationOpen(false);
    setError('');
    setNotice('');
    setProfileDialog('profile');
  }

  function closeProfileDialog() {
    setProfileDialog(null);
    setProfilePasswordForm({ current_password: '', new_password: '', confirm_password: '' });
    setShowProfilePasswords({ current: false, next: false, confirm: false });
    setError('');
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || profileBusy) return;
    if (!connected) {
      setMessage('Mengubah profil memerlukan koneksi internet.', true);
      return;
    }
    setProfileBusy(true);
    setError('');
    try {
      const result = await request<{ user: Pick<UserInfo, 'id' | 'display_name' | 'username' | 'whatsapp_phone' | 'profile_photo_data'> }>(
        '/school/profile',
        session.token,
        {
          method: 'PATCH',
          body: {
            display_name: profileForm.display_name,
            username: profileForm.username,
            whatsapp_phone: profileForm.whatsapp_phone,
            ...(profileForm.profile_photo_changed
              ? { profile_photo_data: profileForm.profile_photo_data }
              : {}),
          },
        },
      );
      const nextSession = {
        ...session,
        user: { ...session.user, ...result.user },
      };
      setSession(nextSession);
      setProfileDialog(null);
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
        setNotice('Profil berhasil diperbarui.');
      } catch (reason) {
        setError(reason instanceof Error
          ? `Profil sudah diperbarui, tetapi sesi lokal tidak dapat disimpan: ${reason.message}`
          : 'Profil sudah diperbarui, tetapi sesi lokal tidak dapat disimpan.');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Profil gagal diperbarui.');
    } finally {
      setProfileBusy(false);
    }
  }

  async function changeProfilePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || profileBusy) return;
    if (!connected) {
      setMessage('Mengganti password memerlukan koneksi internet.', true);
      return;
    }
    if (profilePasswordForm.new_password !== profilePasswordForm.confirm_password) {
      setMessage('Konfirmasi password baru tidak sama.', true);
      return;
    }
    const newPasswordValid = profilePasswordForm.new_password.length >= 8 &&
      /[A-Z]/.test(profilePasswordForm.new_password) &&
      /\d/.test(profilePasswordForm.new_password) &&
      /[^A-Za-z0-9\s]/.test(profilePasswordForm.new_password) &&
      new TextEncoder().encode(profilePasswordForm.new_password).length <= 72;
    if (!newPasswordValid) {
      setMessage('Password baru minimal 8 karakter serta harus memiliki huruf besar, angka, dan simbol (maksimal 72 byte).', true);
      return;
    }
    setProfileBusy(true);
    setError('');
    try {
      const result = await request<{ access_token: string; message: string }>(
        '/school/profile/password',
        session.token,
        {
          method: 'POST',
          body: {
            current_password: profilePasswordForm.current_password,
            new_password: profilePasswordForm.new_password,
          },
        },
      );
      const nextSession = { ...session, token: result.access_token };
      setSession(nextSession);
      setProfilePasswordForm({ current_password: '', new_password: '', confirm_password: '' });
      setShowProfilePasswords({ current: false, next: false, confirm: false });
      setProfileDialog(null);
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
        setNotice(result.message);
      } catch (reason) {
        setError(reason instanceof Error
          ? `Password sudah diperbarui, tetapi sesi lokal tidak dapat disimpan: ${reason.message}`
          : 'Password sudah diperbarui, tetapi sesi lokal tidak dapat disimpan.');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Password gagal diperbarui.');
    } finally {
      setProfileBusy(false);
    }
  }

  function persistNotificationIds(prefix: string, ids: string[]) {
    if (!session) return false;
    try {
      localStorage.setItem(
        `${prefix}:${session.school.id}`,
        JSON.stringify([...new Set(ids)].slice(-200)),
      );
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Preferensi notifikasi tidak dapat disimpan.');
      return false;
    }
  }

  function markAllNotificationsRead() {
    const next = notificationEntries.map((entry) => entry.id);
    if (persistNotificationIds(NOTIFICATION_READ_KEY_PREFIX, [...readNotificationIds, ...next])) {
      setReadNotificationIds((current) => [...new Set([...current, ...next])].slice(-200));
    }
  }

  function markNotificationRead(entryId: string) {
    if (readNotificationIds.includes(entryId)) return;
    const next = [...readNotificationIds, entryId].slice(-200);
    if (persistNotificationIds(NOTIFICATION_READ_KEY_PREFIX, next)) setReadNotificationIds(next);
  }

  function dismissNotification(entryId: string) {
    const next = [...dismissedNotificationIds, entryId].slice(-200);
    if (persistNotificationIds(NOTIFICATION_DISMISSED_KEY_PREFIX, next)) {
      setDismissedNotificationIds((current) => [...new Set([...current, entryId])].slice(-200));
    }
  }

  function clearNotifications() {
    const next = notificationEntries.map((entry) => entry.id);
    if (persistNotificationIds(NOTIFICATION_DISMISSED_KEY_PREFIX, [...dismissedNotificationIds, ...next])) {
      setDismissedNotificationIds((current) =>
        [...new Set([...current, ...next])].slice(-200));
    }
  }

  function setMessage(message: string, isError = false) {
    if (isError) {
      setError(message);
      setNotice('');
    } else {
      setNotice(message);
      setError('');
    }
  }

  function syncManager() {
    if (!session) throw new Error('Sesi sekolah tidak tersedia untuk sinkronisasi.');
    return createOfflineSyncManager({
      schoolId: String(session.school.id),
      storage: {
        async putPendingIfAbsent({ scan }: { scan: QueuedScan }) {
          const db = await database(session.school.id);
          const tx = db.transaction('queue', 'readwrite');
          const existing = await tx.store.get(scan.id_unik);
          if (existing) {
            await tx.done;
            return false;
          }
          await tx.store.add(scan);
          await tx.done;
          return true;
        },
        async listPending({ limit }: { sekolah_id: string; limit: number }) {
          const db = await database(session.school.id);
          return (await db.getAllFromIndex('queue', 'by-status', 'pending'))
            .sort((left, right) => left.client_timestamp.localeCompare(right.client_timestamp))
            .slice(0, limit);
        },
        async markSynced({ ids }: { sekolah_id: string; ids: string[] }) {
          const db = await database(session.school.id);
          const tx = db.transaction(['queue', 'attendanceState'], 'readwrite');
          const queue = tx.objectStore('queue');
          const attendanceState = tx.objectStore('attendanceState');
          for (const id of ids) {
            const record = await queue.get(id);
            if (!record) continue;
            await queue.put({ ...record, status_sync: 'synced' });
            if (record.jenis_absen === 'custom_event') continue;
            const key = dailyAttendanceKey(record.id_peserta, record.attendance_date, record.person_type);
            const previous = await attendanceState.get(key);
            await attendanceState.put(mergeDailyAttendanceState(previous, record));
          }
          await tx.done;
        },
        async markIgnored({ ids }: { sekolah_id: string; ids: string[] }) {
          const db = await database(session.school.id);
          const tx = db.transaction(['queue', 'attendanceState'], 'readwrite');
          const queue = tx.objectStore('queue');
          const attendanceState = tx.objectStore('attendanceState');
          const ignoredRecords: QueuedScan[] = [];
          for (const id of ids) {
            const record = await queue.get(id);
            if (record) ignoredRecords.push(record);
          }
          ignoredRecords.sort((left, right) =>
            right.client_timestamp.localeCompare(left.client_timestamp),
          );
          for (const record of ignoredRecords) {
            await queue.delete(record.id_unik);
            if (record.jenis_absen === 'custom_event') continue;
            const key = dailyAttendanceKey(record.id_peserta, record.attendance_date, record.person_type);
            const current = await attendanceState.get(key);
            if (current?.last_scan_at !== record.client_timestamp) continue;
            if (record.local_previous_state) {
              await attendanceState.put(record.local_previous_state);
            }
          }
          await tx.done;
        },
        async markRejected({ ids }: { sekolah_id: string; ids: string[] }) {
          const db = await database(session.school.id);
          const tx = db.transaction(['queue', 'attendanceState'], 'readwrite');
          const queue = tx.objectStore('queue');
          const attendanceState = tx.objectStore('attendanceState');
          for (const id of ids) {
            const record = await queue.get(id);
            if (!record) continue;
            await queue.delete(id);
            if (record.jenis_absen === 'custom_event') continue;
            const key = dailyAttendanceKey(record.id_peserta, record.attendance_date, record.person_type);
            const current = await attendanceState.get(key);
            if (current?.last_scan_at !== record.client_timestamp) continue;
            if (record.local_previous_state) {
              await attendanceState.put(record.local_previous_state);
            } else {
              await attendanceState.delete(key);
            }
          }
          await tx.done;
        },
      },
      async sendBatch({ records }: { sekolah_id: string; records: QueuedScan[] }) {
        const serverRecords = records.map(({ local_previous_state: _localState, ...record }) => record);
        const permissions = serverRecords.filter((record) =>
          record.jenis_absen === 'permission_out' || record.jenis_absen === 'permission_in',
        );
        const eventAttendance = serverRecords.filter((record) =>
          record.jenis_absen === 'custom_event',
        );
        const normal = serverRecords.filter((record) =>
          record.jenis_absen !== 'permission_out' &&
          record.jenis_absen !== 'permission_in' &&
          record.jenis_absen !== 'custom_event',
        );
        const permissionResult = permissions.length
          ? await request<{
            accepted_ids: string[];
            ignored_ids?: string[];
            ignored?: Array<{ id_unik: string; reason: string }>;
            rejected_ids?: string[];
            rejected?: Array<{ id_unik: string; reason: string }>;
          }>('/school/attendance/permissions/sync-batch/session', session.token, {
            method: 'POST',
            body: { records: permissions },
          })
          : { accepted_ids: [], ignored_ids: [], ignored: [], rejected_ids: [], rejected: [] };
        const normalResult = normal.length
          ? await request<{
            accepted_ids: string[];
            ignored_ids?: string[];
            ignored?: Array<{ id_unik: string; reason: string }>;
            rejected_ids?: string[];
            rejected?: Array<{ id_unik: string; reason: string }>;
          }>('/school/attendance/sync-batch/session', session.token, {
            method: 'POST',
            body: { records: normal },
          })
          : { accepted_ids: [], ignored_ids: [], ignored: [], rejected_ids: [], rejected: [] };
        const eventResult = eventAttendance.length
          ? await request<{
            accepted_ids: string[];
            ignored_ids?: string[];
            ignored?: Array<{ id_unik: string; reason: string }>;
            rejected_ids?: string[];
            rejected?: Array<{ id_unik: string; reason: string }>;
          }>('/school/attendance/custom-events/sync-batch/session', session.token, {
            method: 'POST',
            body: { records: eventAttendance },
          })
          : { accepted_ids: [], ignored_ids: [], ignored: [], rejected_ids: [], rejected: [] };
        return {
          accepted_ids: [...permissionResult.accepted_ids, ...normalResult.accepted_ids, ...eventResult.accepted_ids],
          ignored_ids: [...(permissionResult.ignored_ids ?? []), ...(normalResult.ignored_ids ?? []), ...(eventResult.ignored_ids ?? [])],
          ignored: [...(permissionResult.ignored ?? []), ...(normalResult.ignored ?? []), ...(eventResult.ignored ?? [])],
          rejected_ids: [...(permissionResult.rejected_ids ?? []), ...(normalResult.rejected_ids ?? []), ...(eventResult.rejected_ids ?? [])],
          rejected: [...(permissionResult.rejected ?? []), ...(normalResult.rejected ?? []), ...(eventResult.rejected ?? [])],
        };
      },
    });
  }

  async function syncPending() {
    const result = await syncManager().syncPending();
    await refreshPendingCount();
    if (result.accepted_ids.length || result.ignored_ids.length || result.rejected_ids.length) {
      setQueueRefreshVersion((current) => current + 1);
    }
    if (result.ignored_ids.length) {
      setMessage('Sebagian scan tidak dicatat karena status absensi di server berbeda atau jeda scan masih berlaku.');
    }
    if (result.batches > 0) setOfflineMode(false);
    return result;
  }

  async function persistPendingSettings(
    operation: PendingSettingsOperation,
    nextSettings: OperationalSettings,
  ) {
    if (!session) throw new Error('Sesi sekolah tidak tersedia.');
    const db = await database(session.school.id);
    const transaction = db.transaction(['settings', 'pendingSettings'], 'readwrite');
    await Promise.all([
      transaction.objectStore('settings').put(nextSettings, 'operational'),
      transaction.objectStore('pendingSettings').put(operation, operation.id),
    ]);
    await transaction.done;
    writeAcademicYearDataCache(
      String(session.school.id),
      operation.academic_year_label ?? activeAcademicYear,
      'settings',
      nextSettings,
    );
    setSettings(nextSettings);
    setOperationalForm(nextSettings);
  }

  async function syncPendingSettings() {
    if (!session || !online) return;
    if (settingsSyncPromiseRef.current) return settingsSyncPromiseRef.current;
    const currentSession = session;
    const syncTask = (async () => {
      const db = await database(currentSession.school.id);
      let synced = 0;
      while (online) {
        const operation = (await db.getAll('pendingSettings'))[0];
        if (!operation) break;
        if (operation.kind === 'operational') {
          await request('/school/settings', currentSession.token, {
            method: 'PUT',
            body: {
              ...operation.payload,
              ...(operation.academic_year_label
                ? { academic_year_label: operation.academic_year_label }
                : {}),
            },
          });
        } else if (operation.kind === 'participant-schedule') {
          await request(
            `/school/participants/${encodeURIComponent(operation.participant_id)}/schedule`,
            currentSession.token,
            { method: 'PUT', body: { overrides: operation.overrides } },
          );
        } else {
          const schedulePath = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operation.user_id)
            ? `/school/employees/${encodeURIComponent(operation.user_id)}/schedule`
            : `/school/users/${encodeURIComponent(operation.user_id)}/schedule`;
          await request(
            schedulePath,
            currentSession.token,
            { method: 'PUT', body: { overrides: operation.overrides } },
          );
        }

        const latestOperation = await db.get('pendingSettings', operation.id);
        if (latestOperation?.revision !== operation.revision) continue;

        if (operation.kind === 'operational') {
          const transaction = db.transaction(['settings', 'pendingSettings'], 'readwrite');
          await Promise.all([
            transaction.objectStore('settings').put(operation.payload, 'operational'),
            transaction.objectStore('pendingSettings').delete(operation.id),
          ]);
          await transaction.done;
          setSettings(operation.payload);
          setOperationalForm(operation.payload);
          if (operation.academic_year_label) {
            writeAcademicYearDataCache(
              String(currentSession.school.id),
              operation.academic_year_label,
              'settings',
              operation.payload,
            );
          }
        } else if (operation.kind === 'participant-schedule') {
          const cachedSettings = await db.get('settings', 'operational') ?? settings;
          const nextSettings = {
            ...cachedSettings,
            participant_overrides: [
              ...cachedSettings.participant_overrides.filter(
                (item) => String(item.participant_id) !== operation.participant_id,
              ),
              ...operation.overrides.map((item) => ({
                ...item,
                participant_id: operation.participant_id,
              })),
            ],
          };
          const transaction = db.transaction(['settings', 'pendingSettings'], 'readwrite');
          await Promise.all([
            transaction.objectStore('settings').put(nextSettings, 'operational'),
            transaction.objectStore('pendingSettings').delete(operation.id),
          ]);
          await transaction.done;
          setSettings(nextSettings);
          setOperationalForm(nextSettings);
        } else {
          const cachedSettings = await db.get('settings', 'operational') ?? settings;
          const nextSettings = {
            ...cachedSettings,
            staff_overrides: [
              ...cachedSettings.staff_overrides.filter(
                (item) => String(item.user_id) !== operation.user_id,
              ),
              ...operation.overrides.map((item) => ({
                ...item,
                user_id: operation.user_id,
              })),
            ],
          };
          const transaction = db.transaction(['settings', 'pendingSettings'], 'readwrite');
          await Promise.all([
            transaction.objectStore('settings').put(nextSettings, 'operational'),
            transaction.objectStore('pendingSettings').delete(operation.id),
          ]);
          await transaction.done;
          setSettings(nextSettings);
          setOperationalForm(nextSettings);
        }
        synced += 1;
      }
      if (synced) {
        appendActivityLog(String(currentSession.school.id), {
          actor: String(currentSession.user.display_name ?? currentSession.user.username ?? 'Pengguna'),
          action: 'Sinkronisasi antrean pending',
          target: `${synced} pengaturan`,
        });
        setOfflineMode(false);
        setMessage('Pengaturan lokal berhasil disinkronkan ke server.');
      }
    })();
    settingsSyncPromiseRef.current = syncTask;
    try {
      await syncTask;
    } finally {
      if (settingsSyncPromiseRef.current === syncTask) settingsSyncPromiseRef.current = null;
    }
  }

  async function syncPendingAccountChanges() {
    if (!session || !connected) return;
    if (accountChangesSyncPromiseRef.current) return accountChangesSyncPromiseRef.current;
    const currentSession = session;
    const syncTask = (async () => {
      const db = await database(currentSession.school.id);
      const queuedChanges = (await db.getAll('pendingAccountChanges'))
        .filter((change) => change.school_id === String(currentSession.school.id))
        .sort((left, right) => left.created_at.localeCompare(right.created_at));
      let synced = 0;
      for (const change of queuedChanges) {
        if (!connected) break;
        const cachedUsers = await db.get('accountUsers', 'users') ?? [];
        const cachedUser = cachedUsers.find((user) => String(user.id) === change.user_id);
        if (!cachedUser) throw new Error(`Pengguna ${change.user_id} tidak tersedia di cache untuk sinkronisasi.`);
        let updatedUser: Record<string, unknown>;
        if (change.kind === 'update') {
          if (!change.payload) throw new Error(`Perubahan pengguna ${change.user_id} tidak memiliki data.`);
          const result = await request<{ user?: Record<string, unknown> }>(
            `/school/users/${encodeURIComponent(change.user_id)}`,
            currentSession.token,
            { method: 'PATCH', body: change.payload },
          );
          if (!result.user) throw new Error('Backend tidak mengembalikan data pengguna hasil sinkronisasi.');
          updatedUser = result.user;
        } else {
          await request(
            `/school/users/${encodeURIComponent(change.user_id)}`,
            currentSession.token,
            { method: 'DELETE' },
          );
          updatedUser = { ...cachedUser, is_active: 0 };
        }
        const nextCachedUsers = cachedUsers.map((user) =>
          String(user.id) === change.user_id ? updatedUser : user);
        const transaction = db.transaction(['accountUsers', 'pendingAccountChanges'], 'readwrite');
        await Promise.all([
          transaction.objectStore('accountUsers').put(nextCachedUsers, 'users'),
          transaction.objectStore('pendingAccountChanges').delete(change.id),
        ]);
        await transaction.done;
        setUsers((current) => current.map((user) =>
          String(user.id) === change.user_id ? updatedUser : user));
        if (change.kind === 'update' && change.payload) {
          updateCachedCurrentUser(change.user_id, change.payload);
        }
        synced += 1;
      }
      if (synced) {
        const remainingChanges = (await db.getAll('pendingAccountChanges'))
          .filter((change) => change.school_id === String(currentSession.school.id));
        setPendingAccountUserIds(new Set(remainingChanges.map((change) => change.user_id)));
        setMessage(`${synced} perubahan pengguna berhasil disinkronkan.`);
      }
    })();
    accountChangesSyncPromiseRef.current = syncTask;
    try {
      await syncTask;
    } finally {
      if (accountChangesSyncPromiseRef.current === syncTask) accountChangesSyncPromiseRef.current = null;
    }
  }

  function markSubscriptionExpired() {
    if (session) {
      const refreshed = {
        ...session,
        school: { ...session.school, subscription_expired: true },
      };
      setSession(refreshed);
      localStorage.setItem(SESSION_KEY, JSON.stringify(refreshed));
    }
    setPage('billing');
  }

  async function removeQueuedScan(id: string) {
    if (!session) return;
    const db = await database(session.school.id);
    await db.delete('queue', id);
    await refreshPendingCount(session.school.id);
  }

  async function handleScan(rawValue: string, scanMethod: 'SCAN_QR' | 'MANUAL_INPUT' = 'SCAN_QR'): Promise<boolean> {
    if (!session) return false;
    let scanSettings = settings;
    if (session.school.subscription_expired) {
      setPage('billing');
      return false;
    }
    const value = normalizeScanCode(rawValue);
    if (!value) return false;
    const now = Date.now();
    const speechGeneration = interruptAttendanceSpeech();
    const scanTimestamp = new Date(now).toISOString();
    const announceAlreadySaved = (name: string, waitSeconds = 0) => {
      const message =
        `${name} sudah berhasil tercatat, tunggu ${waitSeconds} detik untuk scan kembali.`;
      showScanFeedback(message, true, false);
      announceAttendance(message, true, speechGeneration);
    };
    let participant: Participant | undefined;
    let employee: ScannableEmployee | undefined;
    let lockedParticipantId: string | null = null;
    try {
      const db = await database(session.school.id);
      participant = findParticipantByScanCode(participants, value);
      if (!participant) {
        const cachedParticipants = await db.getAll('participants');
        participant = findParticipantByScanCode(cachedParticipants, value);
        if (cachedParticipants.length) setParticipants(cachedParticipants);
      }
      if (!participant && online && !offlineMode) {
        try {
          const result = await request<unknown>('/school/participants', session.token);
          const refreshedParticipants = unwrapArray<Participant>(result, 'participants')
            .map((item) => ({ ...item, id: String(item.id) }));
          setParticipants(refreshedParticipants);
          const transaction = db.transaction('participants', 'readwrite');
          await transaction.store.clear();
          for (const item of refreshedParticipants) await transaction.store.put(item);
          await transaction.done;
          participant = findParticipantByScanCode(refreshedParticipants, value);
        } catch (reason) {
          if (!isNetworkUnavailableError(reason)) throw reason;
          setOfflineMode(true);
        }
      }
      employee = findEmployeeByScanCode(scannableEmployees, value);
      if (!employee) {
        const cachedEmployees = await db.getAll('employees');
        employee = findEmployeeByScanCode(cachedEmployees, value);
        if (cachedEmployees.length) setScannableEmployees(cachedEmployees);
      }
      if (!employee && online && !offlineMode &&
          (can('scanner.use') || can('school.users.view'))) {
        try {
          const result = await request<unknown>('/school/scanner-employees', session.token);
          const refreshedEmployees = unwrapArray<ScannableEmployee>(result, 'employees')
            .map((item) => ({ ...item, id: String(item.id) }));
          setScannableEmployees(refreshedEmployees);
          const transaction = db.transaction('employees', 'readwrite');
          await transaction.store.clear();
          for (const item of refreshedEmployees) await transaction.store.put(item);
          await transaction.done;
          employee = findEmployeeByScanCode(refreshedEmployees, value);
        } catch (reason) {
          if (!isNetworkUnavailableError(reason)) throw reason;
          setOfflineMode(true);
        }
      }
      if (participant && employee) {
        throw new Error(
          `QR/barcode ini terdaftar untuk siswa ${participant.full_name} dan pegawai ${employee.full_name}. Perbaiki data sebelum melakukan scan.`,
        );
      }
      if (!participant && !employee) {
        throw new Error('QR/barcode tidak ditemukan di master peserta lokal. Hubungkan internet dan sinkronkan master peserta terlebih dahulu.');
      }
      const matchedParticipant: Participant = participant ?? {
        id: String(employee?.id),
        participant_code: employee?.qr_code ?? '',
        full_name: employee?.full_name ?? '',
        classroom_id: String(employee?.classroom_id ?? ''),
        classroom_name: '',
        qr_code: employee?.qr_code ?? '',
        is_active: employee?.is_active,
      };
      const personType = employee ? 'employee' : undefined;
      const participantKey = String(matchedParticipant.id);
      const allScans = await db.getAll('queue');
      const attendanceIdentityKey = `${personType ?? 'participant'}:${participantKey}`;
      if (scanInFlightParticipantRef.current.has(attendanceIdentityKey)) {
        throw new Error(`Scan ${employee ? 'pegawai' : 'peserta'} ini sedang diproses.`);
      }
      scanInFlightParticipantRef.current.add(attendanceIdentityKey);
      lockedParticipantId = attendanceIdentityKey;
      if (scannerAttendanceMode === 'event') {
        if (employee) throw new Error('Absensi event khusus saat ini hanya tersedia untuk siswa.');
        const eventDate = schoolDateAt(new Date(scanTimestamp), scanSettings.timezone || 'Asia/Jakarta');
        const event = customAttendanceEvents.find((item) => item.id === attendanceEventId);
        const weekday = (new Date(`${eventDate}T00:00:00Z`).getUTCDay() + 6) % 7;
        if (!event || !event.active ||
            event.startDate > eventDate ||
            event.endDate < eventDate ||
            !event.weekdays.includes(weekday)) {
          throw new Error('Event yang dipilih tidak aktif pada jadwal hari ini. Pilih event lain atau periksa Custom Jadwal.');
        }
        if (event.target === 'classes' &&
            !event.classTargets.some((target) => String(target.id) === String(matchedParticipant.classroom_id))) {
          throw new Error(`Peserta tidak termasuk kelas sasaran event ${event.name}.`);
        }
        if (event.target === 'extracurricular') {
          const eligibleExtracurricular = extracurriculars.some((item) =>
            event.extracurricularTargets.some((target) => String(target.id) === String(item.id)) &&
            item.member_ids?.some((id) => String(id) === participantKey),
          );
          if (!eligibleExtracurricular) {
            throw new Error(`Peserta tidak terdaftar pada ekstrakurikuler sasaran event ${event.name}.`);
          }
        }
        if (allScans.some((record) =>
          record.jenis_absen === 'custom_event' &&
          record.custom_event_id === event.id &&
          String(record.id_peserta) === participantKey &&
          record.attendance_date === eventDate)) {
          announceAlreadySaved(matchedParticipant.full_name);
          return true;
        }
        const scan: QueuedScan = {
          id_unik: crypto.randomUUID(),
          sekolah_id: String(session.school.id),
          id_peserta: participantKey,
          id_perangkat: null,
          jenis_absen: 'custom_event',
          custom_event_id: event.id,
          custom_event_name: event.name,
          scan_method: scanMethod,
          attendance_date: eventDate,
          client_timestamp: scanTimestamp,
          status_kehadiran: 'hadir',
          menit_terlambat: 0,
          status_sync: 'pending',
        };
        await syncManager().enqueue(scan);
        setQueueRefreshVersion((current) => current + 1);
        await refreshPendingCount();
        const successMessage = `${matchedParticipant.full_name} hadir di event ${event.name}.`;
        showScanFeedback(successMessage, true);
        announceAttendance(successMessage, true, speechGeneration);
        if (online) {
          try {
            const syncResult = await syncPending();
            if (syncResult.ignored_ids.includes(scan.id_unik)) {
              announceAlreadySaved(matchedParticipant.full_name);
              return true;
            }
            if (syncResult.rejected_ids.includes(scan.id_unik)) {
              const reason = syncResult.rejected_details.find(
                (item: { id_unik: string; reason: string }) => item.id_unik === scan.id_unik,
              )?.reason;
              if (reason === 'event_already_recorded') {
                announceAlreadySaved(matchedParticipant.full_name);
                return true;
              }
              showScanFeedback(
                'Server menolak absensi event. Coba sinkronkan kembali setelah memeriksa koneksi.',
                false,
              );
              return false;
            }
          } catch (reason) {
            if (isNetworkUnavailableError(reason)) setOfflineMode(true);
            else throw reason;
          }
        }
        return true;
      }
      let initialCalculation = calculateAttendance({
        eventType: 'check_in',
        clientTimestamp: scanTimestamp,
        ...(employee ? { employeeId: employee.id } : { participantId: matchedParticipant.id }),
        settings: scanSettings,
      }) as ScanResult;
      if (initialCalculation.reason === 'non_working_day' && online && !offlineMode) {
        try {
          scanSettings = operationalSettingsFromResponse(
            await request<unknown>('/school/settings', session.token),
          );
          setSettings(scanSettings);
          await db.put('settings', scanSettings, 'operational');
          initialCalculation = calculateAttendance({
            eventType: 'check_in',
            clientTimestamp: scanTimestamp,
            ...(employee ? { employeeId: employee.id } : { participantId: matchedParticipant.id }),
            settings: scanSettings,
          }) as ScanResult;
        } catch (reason) {
          if (!isNetworkUnavailableError(reason)) throw reason;
          setOfflineMode(true);
        }
      }
      const dailyState = await db.get(
        'attendanceState',
        dailyAttendanceKey(matchedParticipant.id, initialCalculation.date, personType),
      );
      const participantScans = allScans.filter((record) =>
        record.jenis_absen !== 'custom_event' &&
        (record.person_type ?? 'participant') === (personType ?? 'participant') &&
        String(record.id_peserta) === participantKey &&
        record.attendance_date === initialCalculation.date,
      );
      const stateBeforeScan = participantScans.reduce(
        (current, record) => mergeDailyAttendanceState(current, record),
        dailyState ?? null,
      );
      let lastScanAt = dailyState?.last_scan_at ?? '';
      for (const record of participantScans) {
        if (record.client_timestamp > lastScanAt) lastScanAt = record.client_timestamp;
      }
      const cooldownMinutes = Number(scanSettings.scan_cooldown_minutes ?? 5);
      const hasCheckIn = participantScans.some((record) =>
        record.jenis_absen === 'check_in',
      ) || Boolean(dailyState?.check_in);
      const eventType = attendanceEventTypeForMode(attendanceSessionMode, hasCheckIn);
      if (['check_out', 'permission_check_out'].includes(eventType) && !hasCheckIn) {
        throw new Error('Absen pulang belum bisa dicatat karena absen masuk belum tersedia.');
      }
      if (eventType === 'permission_in') {
        const hasOpenPermissionOut = hasPermissionOutBeforeReturn(
          participantScans,
          matchedParticipant.id,
          initialCalculation.date,
          personType ?? 'participant',
        );
        if (!hasOpenPermissionOut) {
          throw new Error('Masuk Kembali ditolak. Pindai Izin Keluar terlebih dahulu.');
        }
      }
      const remainingCooldown = shouldApplyAttendanceCooldown(eventType)
        ? remainingScanCooldownMs(lastScanAt || null, now, cooldownMinutes)
        : 0;
      if (remainingCooldown > 0) {
        if (lastScanAt) {
          announceAlreadySaved(matchedParticipant.full_name, Math.ceil(remainingCooldown / 1000));
          return true;
        }
        const totalSeconds = Math.ceil(remainingCooldown / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        const wait = [
          ...(minutes ? [`${minutes} menit`] : []),
          ...(seconds ? [`${seconds} detik`] : []),
        ].join(' ');
        throw new Error(`Tunggu ${wait} sebelum scan peserta ini kembali.`);
      }

      const calculation = eventType === 'check_in'
        ? initialCalculation
        : calculateAttendance({
          eventType,
          clientTimestamp: scanTimestamp,
          ...(employee ? { employeeId: employee.id } : { participantId: matchedParticipant.id }),
          settings: scanSettings,
        }) as ScanResult;
      if (calculation.reason) {
          if (calculation.reason === 'before_check_out_start') {
            throw new Error(
              `Belum waktunya pulang. Jadwal pulang peserta pukul ${calculation.scheduledCheckOut?.slice(0, 5) ?? 'sesuai jadwal'}.`,
            );
          }
        throw new Error('Hari ini bukan hari operasional sekolah.');
      }
      const scan = createQueuedScan({
        sekolah_id: String(session.school.id),
        id_peserta: matchedParticipant.id,
        id_perangkat: null,
        jenis_absen: eventType,
        scan_method: scanMethod,
        client_timestamp: scanTimestamp,
        calculation,
      }) as QueuedScan;
      if (employee) scan.person_type = 'employee';
      scan.participant_name = matchedParticipant.full_name;
      scan.local_previous_state = stateBeforeScan;
      await syncManager().enqueue(scan);
      const stateTransaction = db.transaction('attendanceState', 'readwrite');
      const attendanceStateStore = stateTransaction.objectStore('attendanceState');
      const latestState = await attendanceStateStore.get(
        dailyAttendanceKey(matchedParticipant.id, scan.attendance_date, scan.person_type),
      );
      await attendanceStateStore.put(mergeDailyAttendanceState(latestState, scan));
      await stateTransaction.done;
      setQueueRefreshVersion((current) => current + 1);
      const attendanceStatus = calculation.status === 'check_out' || calculation.status === 'pulang'
        ? 'pulang'
        : calculation.status === 'izin_keluar'
          ? 'izin keluar'
          : calculation.status === 'izin_masuk'
            ? 'masuk kembali'
        : calculation.status === 'terlambat'
          ? `terlambat${calculation.lateMinutes ? ` ${calculation.lateMinutes} menit` : ''}`
          : 'hadir tepat waktu';
      const successMessage = attendanceMessage(scanSettings.scan_success_message, {
        name: matchedParticipant.full_name,
        status: attendanceStatus,
        reason: '',
      });
      showScanFeedback(successMessage, true);
      announceAttendance(successMessage, true, speechGeneration);
      await refreshPendingCount();
      if (online) {
        try {
          const syncResult = await syncPending();
          if (syncResult.rejected_ids.includes(scan.id_unik)) {
            const rejectedDetail = syncResult.rejected_details.find(
              (item: { id_unik: string; reason: string }) => item.id_unik === scan.id_unik,
            );
            const reason = rejectedDetail?.reason === 'before_check_out_start'
              ? `Belum waktunya pulang. Jadwal pulang peserta pukul ${scan.scheduled_check_out?.slice(0, 5) ?? 'sesuai jadwal'}.`
              : rejectedDetail?.reason === 'non_working_day'
                ? 'Hari ini bukan hari operasional sekolah.'
                : 'Server menolak scan absensi. Periksa kembali status dan jadwal peserta.';
            const failureMessage = attendanceMessage(scanSettings.scan_failure_message, {
              name: matchedParticipant.full_name,
              status: '',
              reason,
            });
            showScanFeedback(failureMessage, false);
            announceAttendance(failureMessage, false, speechGeneration);
            return false;
          }
          if (syncResult.ignored_ids.includes(scan.id_unik)) {
            const ignoredDetail = syncResult.ignored_details.find(
              (item: { id_unik: string; reason: string }) => item.id_unik === scan.id_unik,
            );
            if (attendanceSessionMode === 'auto' &&
                eventType === 'check_out' &&
                ignoredDetail?.reason === 'missing_check_in') {
              const key = dailyAttendanceKey(matchedParticipant.id, initialCalculation.date, personType);
              const resetTransaction = db.transaction(['queue', 'attendanceState'], 'readwrite');
              const queueStore = resetTransaction.objectStore('queue');
              const localScans = await queueStore.getAll();
              for (const localScan of localScans) {
                if (localScan.status_sync === 'synced' &&
                    localScan.jenis_absen !== 'custom_event' &&
                    (localScan.person_type ?? 'participant') === (personType ?? 'participant') &&
                    String(localScan.id_peserta) === participantKey &&
                    localScan.attendance_date === initialCalculation.date) {
                  await queueStore.delete(localScan.id_unik);
                }
              }
              await resetTransaction.objectStore('attendanceState').delete(key);
              await resetTransaction.done;
              const correctedScan = createQueuedScan({
                sekolah_id: String(session.school.id),
                id_peserta: matchedParticipant.id,
                id_perangkat: null,
                jenis_absen: 'check_in',
                scan_method: scanMethod,
                client_timestamp: scanTimestamp,
                calculation: initialCalculation,
              }) as QueuedScan;
              correctedScan.participant_name = matchedParticipant.full_name;
              correctedScan.local_previous_state = null;
              await syncManager().enqueue(correctedScan);
              const correctedState = db.transaction('attendanceState', 'readwrite');
              await correctedState.objectStore('attendanceState').put(
                mergeDailyAttendanceState(null, correctedScan),
              );
              await correctedState.done;
              setQueueRefreshVersion((current) => current + 1);
              try {
                await syncPending();
              } catch (reason) {
                if (!isNetworkUnavailableError(reason)) throw reason;
                setOfflineMode(true);
                setOnline(false);
              }
              const correctedStatus = initialCalculation.status === 'terlambat'
                ? `terlambat${initialCalculation.lateMinutes ? ` ${initialCalculation.lateMinutes} menit` : ''}`
                : 'hadir tepat waktu';
              const correctedMessage = attendanceMessage(scanSettings.scan_success_message, {
                name: matchedParticipant.full_name,
                status: correctedStatus,
                reason: '',
              });
              showScanFeedback(correctedMessage, true);
              announceAttendance(correctedMessage, true, speechGeneration, false);
              return true;
            }
            const reason = ignoredDetail?.reason === 'cooldown'
              ? 'Jeda scan peserta masih berlaku.'
              : attendanceSessionMode === 'check_out' &&
                  ignoredDetail?.reason === 'missing_check_in'
                ? 'Absen pulang belum bisa dicatat karena absen masuk belum tersedia.'
              : 'Status absensi peserta di server perlu disinkronkan sebelum scan dicatat.';
            const failureMessage = attendanceMessage(scanSettings.scan_failure_message, {
              name: matchedParticipant.full_name,
              status: '',
              reason,
            });
            showScanFeedback(failureMessage, false);
            announceAttendance(failureMessage, false, speechGeneration);
            return false;
          }
        } catch (reason) {
          if (reason instanceof ApiError && reason.code === 'SUBSCRIPTION_EXPIRED') {
            markSubscriptionExpired();
            const failureMessage = attendanceMessage(scanSettings.scan_failure_message, {
              name: matchedParticipant.full_name,
              status: '',
              reason: 'Masa aktif sekolah telah berakhir.',
            });
            showScanFeedback(failureMessage, false);
            announceAttendance(failureMessage, false, speechGeneration);
            try {
              await removeQueuedScan(scan.id_unik);
            } catch (cleanupError) {
              console.error('Scan yang ditolak tidak dapat dihapus dari antrean perangkat.', cleanupError);
            }
            return false;
          }
          if (isNetworkUnavailableError(reason)) setOfflineMode(true);
          console.warn('Scan tetap tersimpan lokal; sinkronisasi akan dicoba ulang.', reason);
        }
      }
      setAttendanceSessionMode('auto');
      return true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Scan gagal diproses.';
      const failureMessage = attendanceMessage(scanSettings.scan_failure_message, {
        name: participant?.full_name ?? 'Peserta tidak dikenal',
        status: '',
        reason: message,
      });
      showScanFeedback(failureMessage, false);
      announceAttendance(failureMessage, false, speechGeneration);
      return false;
    } finally {
      if (lockedParticipantId) scanInFlightParticipantRef.current.delete(lockedParticipantId);
    }
  }

  handleScanRef.current = handleScan;

  function showScanFeedback(message: string, success: boolean, showBanner = true) {
    resetScannerIdleTimerRef.current();
    setError('');
    setNotice('');
    if (showBanner) {
      setLastScan(message);
      if (scanFeedbackTimerRef.current !== undefined) {
        window.clearTimeout(scanFeedbackTimerRef.current);
      }
      scanFeedbackTimerRef.current = window.setTimeout(() => {
        setLastScan('');
        scanFeedbackTimerRef.current = undefined;
      }, 5000);
    } else {
      setLastScan('');
      if (scanFeedbackTimerRef.current !== undefined) {
        window.clearTimeout(scanFeedbackTimerRef.current);
        scanFeedbackTimerRef.current = undefined;
      }
    }
    setScanPopup((current) => ({ message, success, id: (current?.id ?? 0) + 1 }));
    if (scanPopupTimerRef.current !== undefined) {
      window.clearTimeout(scanPopupTimerRef.current);
    }
    scanPopupTimerRef.current = window.setTimeout(() => {
      setScanPopup(null);
      scanPopupTimerRef.current = undefined;
    }, 3000);
  }

  function handleWedgeChange(value: string) {
    setManualCode(value);
    if (wedgeTimerRef.current) window.clearTimeout(wedgeTimerRef.current);
    if (!value.trim()) return;
    wedgeTimerRef.current = window.setTimeout(() => {
      wedgeTimerRef.current = undefined;
      processWedgeCode(value);
    }, 250);
  }

  function focusScannerWedgeInput() {
    window.requestAnimationFrame(() => {
      scannerWedgeInputRef.current?.focus({ preventScroll: true });
    });
  }

  function processWedgeCode(value: string) {
    setManualCode('');
    if (value.trim()) void handleScan(value);
    focusScannerWedgeInput();
  }

  function submitWedge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (wedgeTimerRef.current) {
      window.clearTimeout(wedgeTimerRef.current);
      wedgeTimerRef.current = undefined;
    }
    processWedgeCode(manualCode);
  }

  async function startCamera(preferences = scannerPreferences) {
    const video = videoRef.current;
    if (!video || cameraStartingRef.current) return;
    cameraStartingRef.current = true;
    const generation = ++cameraStartGenerationRef.current;
    setCameraStarting(true);
    let controls: { stop: () => void } | null = null;
    try {
      const fastScan = preferences.scanSpeed === 'fast';
      const isLandscape = window.matchMedia('(orientation: landscape)').matches ||
        Math.abs(cameraRotationRef.current) === 90;
      const reader = new BrowserMultiFormatReader(undefined, {
        delayBetweenScanAttempts: fastScan ? 100 : 350,
        delayBetweenScanSuccess: fastScan ? 250 : 500,
      });
      controls = await reader.decodeFromConstraints(
        {
          audio: false,
          video: {
            facingMode: { ideal: preferences.cameraFacing },
            width: { ideal: isLandscape ? 640 : 480, max: isLandscape ? 800 : 640 },
            height: { ideal: isLandscape ? 480 : 640, max: isLandscape ? 640 : 800 },
            frameRate: { ideal: 15, max: 20 },
          },
        },
        video,
        (result) => {
          if (
            result &&
            !document.hidden &&
            cameraStartGenerationRef.current === generation
          ) {
            void handleScanRef.current(result.getText());
          }
        },
      );
      if (cameraStartGenerationRef.current !== generation || document.hidden) {
        controls.stop();
        return;
      }
      controlsRef.current = controls;
      setCameraActive(true);
      setError('');
      await video.play();
      if (cameraStartGenerationRef.current !== generation || document.hidden) {
        controls.stop();
        if (controlsRef.current === controls) controlsRef.current = null;
        return;
      }
    } catch (reason) {
      controls?.stop();
      if (controlsRef.current === controls) controlsRef.current = null;
      if (cameraStartGenerationRef.current !== generation) return;
      if (video.srcObject instanceof MediaStream) {
        video.srcObject.getTracks().forEach((track) => track.stop());
        video.srcObject = null;
      }
      setCameraActive(false);
      setMessage(reason instanceof Error ? reason.message : 'Kamera tidak dapat dibuka. Periksa izin kamera.', true);
    } finally {
      if (cameraStartGenerationRef.current === generation) {
        cameraStartingRef.current = false;
        setCameraStarting(false);
      }
    }
  }

  async function updateScannerPreferences(next: ScannerPreferences) {
    if (!session) return;
    const previousPreferences = scannerPreferencesRef.current;
    const previousRotation = cameraRotationRef.current;
    let updated = {
      ...next,
      cameraRotationMode: next.cameraRotationMode === 'manual' ? 'manual' as const : 'auto' as const,
      cameraManualRotation: normalizeCameraRotation(Number(next.cameraManualRotation)),
      cameraMirror: Boolean(next.cameraMirror),
    };
    const modeChanged = updated.cameraRotationMode !== previousPreferences.cameraRotationMode;
    let nextRotation = cameraRotationRef.current;
    if (modeChanged && updated.cameraRotationMode === 'manual') {
      nextRotation = normalizeCameraRotation(cameraRotationRef.current);
      updated = { ...updated, cameraManualRotation: nextRotation };
    } else if (updated.cameraRotationMode === 'manual') {
      nextRotation = updated.cameraManualRotation;
    } else if (modeChanged) {
      nextRotation = autoCameraRotationRef.current;
    }
    const applyRotation = modeChanged ||
      (updated.cameraRotationMode === 'manual' && nextRotation !== cameraRotationRef.current);
    scannerPreferencesRef.current = updated;
    setScannerPreferences(updated);
    if (applyRotation) {
      cameraRotationRef.current = nextRotation;
      setCameraRotation(nextRotation);
    }
    try {
      const db = await database(session.school.id);
      await db.put('scannerPreferences', updated, 'default');
      setMessage('Pengaturan scanner disimpan pada perangkat ini.');
      if (!updated.usbScannerEnabled) {
        if (wedgeTimerRef.current) window.clearTimeout(wedgeTimerRef.current);
        wedgeTimerRef.current = undefined;
        setManualCode('');
      }
      const cameraSettingsChanged =
        updated.cameraFacing !== previousPreferences.cameraFacing ||
        updated.scanSpeed !== previousPreferences.scanSpeed;
      if (cameraActive && cameraSettingsChanged) {
        controlsRef.current?.stop();
        controlsRef.current = null;
        setCameraActive(false);
        await startCamera(updated);
      }
    } catch (reason) {
      if (scannerPreferencesRef.current === updated) {
        scannerPreferencesRef.current = previousPreferences;
        setScannerPreferences(previousPreferences);
        if (applyRotation) {
          cameraRotationRef.current = previousRotation;
          setCameraRotation(previousRotation);
        }
      }
      setMessage(reason instanceof Error ? reason.message : 'Pengaturan scanner gagal disimpan.', true);
    }
  }

  const loadReport = useCallback(async (
    event?: FormEvent<HTMLFormElement>,
    showLoading = true,
  ) => {
    event?.preventDefault();
    if (!session?.token) return;
    reportAbortRef.current?.abort();
    const controller = new AbortController();
    reportAbortRef.current = controller;
    const from = reportRangeFrom;
    const to = reportRangeTo;
    const query = new URLSearchParams({ from, to });
    if (reportClassroom) query.set('classroom_id', reportClassroom);
    setBusy(showLoading);
    try {
      const reportEndpoint = reportView === 'permissions'
        ? '/school/attendance/permissions/report'
        : '/school/attendance/report';
      const result = await request<unknown>(`${reportEndpoint}?${query}`, session.token, {
        signal: controller.signal,
      });
      if (reportAbortRef.current === controller) {
        if (reportView === 'permissions') {
          const rows = unwrapArray<PermissionReportRow>(result, 'permissions');
          const rowKeys = new Set(rows.map((row) => row.id));
          setPermissionReportRows(rows);
          setSelectedPermissionEntries((current) =>
            new Set([...current].filter((key) => rowKeys.has(key))),
          );
        } else {
          const rows = unwrapArray<ReportRow>(result, 'attendance');
          const rowKeys = new Set(rows.map((row) => `${row.attendance_date}:${row.participant_id}`));
          setReportRows(rows);
          setSelectedReportEntries((current) =>
            new Set([...current].filter((key) => rowKeys.has(key))),
          );
        }
        setError('');
      }
      if (reportView !== 'permissions' && reportAbortRef.current === controller) {
        const employeeQuery = new URLSearchParams({ from, to, person_type: 'employee' });
        const employeeResult = await request<unknown>(
          `/school/attendance/report?${employeeQuery}`,
          session.token,
          { signal: controller.signal },
        );
        if (reportAbortRef.current === controller) {
          setEmployeeReportRows(unwrapArray<ReportRow>(employeeResult, 'attendance'));
        }
        const permissionResult = await request<unknown>(
          `/school/attendance/permissions/report?${query}`,
          session.token,
          { signal: controller.signal },
        );
        if (reportAbortRef.current === controller) {
          setPermissionReportRows(unwrapArray<PermissionReportRow>(permissionResult, 'permissions'));
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted && reportAbortRef.current === controller) {
        setMessage(reason instanceof Error ? reason.message : 'Rekap tidak dapat dimuat.', true);
      }
    } finally {
      if (reportAbortRef.current === controller) {
        reportAbortRef.current = null;
        setBusy(false);
      }
    }
  }, [reportClassroom, reportRangeFrom, reportRangeTo, reportView, session?.token]);

  const loadCustomEventAttendance = useCallback(async (
    eventId: string,
    from: string,
    to: string,
  ): Promise<CustomEventAttendanceRow[]> => {
    if (!session?.token) throw new Error('Sesi sekolah tidak tersedia untuk memuat statistik event.');
    const query = new URLSearchParams({ event_id: eventId, from, to });
    const result = await request<unknown>(
      `/school/attendance/custom-events/report?${query}`,
      session.token,
    );
    return unwrapArray<CustomEventAttendanceRow>(result, 'attendance').map((row) => ({
      ...row,
      participant_id: String(row.participant_id),
      attendance_date: String(row.attendance_date).slice(0, 10),
    }));
  }, [session?.token]);

  const loadIndividualMonthReport = useCallback(async (
    from: string,
    to: string,
    personType: 'participant' | 'employee',
    personId: string,
  ) => {
    if (!session?.token) throw new Error('Sesi sekolah tidak tersedia untuk memuat rekap individu.');
    const attendanceQuery = new URLSearchParams({
      from,
      to,
      participant_id: personId,
    });
    const permissionQuery = new URLSearchParams({
      from,
      to,
      participant_id: personId,
      person_type: personType,
    });
    if (personType === 'employee') attendanceQuery.set('person_type', 'employee');
    const [attendanceResult, permissionResult] = await Promise.all([
      request<unknown>(`/school/attendance/report?${attendanceQuery}`, session.token),
      request<unknown>(`/school/attendance/permissions/report?${permissionQuery}`, session.token),
    ]);
    return {
      attendance: unwrapArray<ReportRow>(attendanceResult, 'attendance').map((row) => ({
        ...row,
        attendance_date: String(row.attendance_date).slice(0, 10),
        participant_id: String(row.participant_id),
      })),
      permissions: unwrapArray<PermissionReportRow>(permissionResult, 'permissions').map((row) => ({
        ...row,
        attendance_date: String(row.attendance_date).slice(0, 10),
        participant_id: String(row.participant_id),
      })),
    };
  }, [session?.token]);

  useEffect(() => {
    if (!session || page !== 'dashboard' ||
        !hasPermission(session.user.permissions, 'attendance.view')) return;
    let active = true;
    const query = new URLSearchParams({ from: dashboardTodayDate, to: dashboardTodayDate });
    const loadDashboardReport = () => {
      void Promise.all([
        request<unknown>(`/school/attendance/report?${query}`, session.token),
        request<unknown>(`/school/attendance/permissions/report?${query}`, session.token),
      ]).then(([attendanceResult, permissionResult]) => {
        if (!active) return;
        setDashboardReportRows(unwrapArray<ReportRow>(attendanceResult, 'attendance'));
        setDashboardPermissionReportRows(unwrapArray<PermissionReportRow>(permissionResult, 'permissions'));
      }).catch((reason: unknown) => {
        if (!active) return;
        console.error('Ringkasan kehadiran hari ini gagal dimuat.', reason);
      });
    };
    loadDashboardReport();
    const timer = window.setInterval(loadDashboardReport, 30000);
    return () => { active = false; window.clearInterval(timer); };
  }, [dashboardTodayDate, page, session?.token, session?.user.permissions]);

  useEffect(() => {
    setSelectedReportEntries(new Set());
    setSelectedPermissionEntries(new Set());
  }, [reportClassroom, reportDate, reportMonth, reportPeriod, reportRangeFrom, reportRangeTo, reportView]);

  useEffect(() => {
    if (!session || page !== 'reports' ||
        !hasPermission(session.user.permissions, 'attendance.view')) return;
    void loadReport();
    const timer = window.setInterval(() => void loadReport(undefined, false), 30000);
    return () => {
      window.clearInterval(timer);
      reportAbortRef.current?.abort();
      reportAbortRef.current = null;
      setBusy(false);
    };
  }, [loadReport, page, session?.user.permissions]);

  async function deleteReportEntries(
    entries: Array<Pick<ReportRow, 'participant_id' | 'attendance_date'> & { person_type?: 'participant' | 'employee' }>,
    note?: string,
  ): Promise<boolean> {
    if (!session || !entries.length) return false;
    const targetType = entries.some((entry) => entry.person_type === 'employee') ? 'pegawai' : 'peserta didik';
    const action = entries.length === 1 ? 'Hapus absensi' : 'Kosongkan absensi';
    if (!await requestConfirmation({
      title: action,
      message: `${action} ${entries.length} catatan absensi ${targetType} pada periode aktif? Tindakan ini tidak dapat dibatalkan.`,
      confirmLabel: entries.length === 1 ? 'Hapus' : 'Kosongkan',
    })) return false;
    setBusy(true);
    try {
      const result = await request<{ deleted_count: number }>('/school/attendance/report', session.token, {
        method: 'DELETE',
        body: { entries },
      });
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Kosongkan absensi',
        target: `${result.deleted_count} catatan absensi`,
        note: note || 'Kosongkan massal/satuan absensi',
      });
      setSelectedReportEntries(new Set());
      setMessage(`${result.deleted_count} catatan absensi berhasil dihapus dari rekap.`);
      await loadReport(undefined, false);
      return true;
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Riwayat rekap gagal dihapus.', true);
      return false;
    } finally {
      setBusy(false);
    }

  }

  async function queueAttendanceUpdate(payload: AttendanceUpdatePayload) {
    if (!session) throw new Error('Sesi sekolah tidak tersedia untuk menyimpan perubahan absensi.');
    const db = await database(session.school.id);
    await db.put('pendingAttendanceUpdates', {
      id: `${session.school.id}:${payload.personType ?? 'participant'}:${payload.participantId}:${payload.attendanceDate}:${createSettingsRevision()}`,
      school_id: String(session.school.id),
      payload,
      created_at: new Date().toISOString(),
    });
    const isEmployee = payload.personType === 'employee';
    const sourceRows = isEmployee ? employeeReportRows : reportRows;
    const existing = sourceRows.find((row) =>
      String(row.participant_id) === payload.participantId &&
      row.attendance_date === payload.attendanceDate);
    const participant = isEmployee
      ? allStaffRows.find((row) => String(row.id) === payload.participantId)
      : participants.find((row) => String(row.id) === payload.participantId);
    const updatedRow: ReportRow = {
      ...existing,
      attendance_date: payload.attendanceDate,
      participant_id: payload.participantId,
      participant_name: existing?.participant_name ?? (participant && 'full_name' in participant
        ? participant.full_name : participant?.name) ?? payload.participantId,
      participant_code: existing?.participant_code ?? (participant && 'participant_code' in participant
        ? participant.participant_code : ''),
      classroom_name: existing?.classroom_name ?? (participant && 'classroom_name' in participant
        ? participant.classroom_name : participant?.position) ?? '',
      check_in_at: payload.attendanceStatus === 'sakit' || payload.attendanceStatus === 'izin'
        ? null : payload.checkInAt,
      check_out_at: payload.attendanceStatus === 'sakit' || payload.attendanceStatus === 'izin'
        ? null : payload.checkOutAt,
      attendance_status: payload.attendanceStatus === 'default' ? 'hadir' : payload.attendanceStatus,
      late_minutes: 0,
      checkout_diff_minutes: null,
      note: payload.note ?? null,
    };
    const replaceRow = (rows: ReportRow[]) => {
      const exists = rows.some((row) => row.participant_id === updatedRow.participant_id &&
        row.attendance_date === updatedRow.attendance_date);
      return exists
        ? rows.map((row) => row.participant_id === updatedRow.participant_id &&
          row.attendance_date === updatedRow.attendance_date ? updatedRow : row)
        : [...rows, updatedRow];
    };
    if (isEmployee) setEmployeeReportRows(replaceRow(employeeReportRows));
    else setReportRows(replaceRow(reportRows));
  }

  async function updateReportAttendance(payload: AttendanceUpdatePayload) {
    if (!session) return;
    setBusy(true);
    try {
      if (!online || offlineMode) {
        await queueAttendanceUpdate(payload);
        appendActivityLog(String(session.school.id), {
          actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
          action: 'Ubah absensi menunggu sinkronisasi',
          target: `${payload.personType === 'employee' ? 'Pegawai' : 'Peserta'} ${payload.participantId} · ${payload.attendanceDate}`,
          note: payload.note ?? payload.attendanceStatus,
        });
        setMessage('Perubahan absensi tersimpan di perangkat dan menunggu sinkronisasi.');
        return;
      }
      await request('/school/attendance/report', session.token, {
        method: 'PUT',
        body: {
          participant_id: payload.participantId,
          attendance_date: payload.attendanceDate,
          check_in_at: payload.checkInAt,
          check_out_at: payload.checkOutAt,
          attendance_status: payload.attendanceStatus ?? 'default',
          person_type: payload.personType ?? 'participant',
          note: payload.note,
        },
      });
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Ubah absensi',
        target: `${payload.personType === 'employee' ? 'Pegawai' : 'Peserta'} ${payload.participantId} · ${payload.attendanceDate}`,
        note: [payload.attendanceStatus && payload.attendanceStatus !== 'default'
          ? `Status: ${payload.attendanceStatus === 'sakit' ? 'Sakit' : 'Izin'}`
          : 'Status: Default',
          payload.note,
        ].filter(Boolean).join(' · '),
      });
      await loadReport(undefined, false);
      setMessage('Jam absensi berhasil diperbarui.');
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) {
        try {
          await queueAttendanceUpdate(payload);
          setOfflineMode(true);
          setMessage('Koneksi terputus. Perubahan absensi disimpan di perangkat dan menunggu sinkronisasi.');
          return;
        } catch (queueError) {
          setMessage(queueError instanceof Error
            ? `Koneksi terputus dan perubahan absensi gagal disimpan lokal: ${queueError.message}`
            : 'Koneksi terputus dan perubahan absensi gagal disimpan lokal.', true);
          throw queueError;
        }
      }
      setMessage(reason instanceof Error ? reason.message : 'Jam absensi gagal diperbarui.', true);
      throw reason;
    } finally {
      setBusy(false);
    }
  }

  async function updateReportAttendanceBulk(
    payloads: AttendanceUpdatePayload[],
    undo = false,
  ): Promise<BulkAttendanceUpdateResult> {
    if (!session || !payloads.length) return { succeeded: [], skipped: [], failures: [] };
    setBusy(true);
    const succeeded: AttendanceUpdatePayload[] = [];
    const skipped: AttendanceUpdatePayload[] = [];
    const failures: string[] = [];
    let queuedCount = 0;
    try {
      for (let offset = 0; offset < payloads.length; offset += 5) {
        const batch = payloads.slice(offset, offset + 5);
        if (!online || offlineMode || queuedCount > 0) {
          for (const payload of batch) {
            try {
              await queueAttendanceUpdate(payload);
              succeeded.push(payload);
              queuedCount += 1;
            } catch (reason) {
              failures.push(reason instanceof Error
                ? `${payload.participantId} (${payload.attendanceDate}): ${reason.message}`
                : `${payload.participantId} (${payload.attendanceDate}): gagal disimpan lokal`);
            }
          }
          continue;
        }
        const results = await Promise.allSettled(batch.map((payload) =>
          request<{ skipped?: boolean }>('/school/attendance/report', session.token, {
            method: 'PUT',
            body: {
              participant_id: payload.participantId,
              attendance_date: payload.attendanceDate,
              check_in_at: payload.checkInAt,
              check_out_at: payload.checkOutAt,
              attendance_status: payload.attendanceStatus ?? 'default',
              person_type: payload.personType ?? 'participant',
              note: payload.note,
              skip_if_exists: !undo && payload.skipIfExists === true,
            },
          })));
        for (const [index, result] of results.entries()) {
          if (result.status === 'fulfilled') {
            if (result.value?.skipped) skipped.push(batch[index]);
            else succeeded.push(batch[index]);
          } else if (isNetworkUnavailableError(result.reason)) {
            try {
              await queueAttendanceUpdate(batch[index]);
              succeeded.push(batch[index]);
              queuedCount += 1;
              setOfflineMode(true);
            } catch (reason) {
              failures.push(reason instanceof Error
                ? `${batch[index].participantId} (${batch[index].attendanceDate}): ${reason.message}`
                : `${batch[index].participantId} (${batch[index].attendanceDate}): gagal disimpan lokal`);
            }
          } else failures.push(result.reason instanceof Error
            ? `${batch[index].participantId} (${batch[index].attendanceDate}): ${result.reason.message}`
            : `${batch[index].participantId} (${batch[index].attendanceDate}): gagal disimpan`);
        }
      }
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: undo ? 'Batalkan ubah status massal' : 'Ubah status massal',
        target: `${succeeded.length} tersimpan${queuedCount ? `, ${queuedCount} menunggu sinkronisasi` : ''}, ${skipped.length} dilewati, ${failures.length} gagal`,
        note: `${payloads[0].personType === 'employee' ? 'Pegawai' : 'Peserta didik'} · ${undo ? 'Pulihkan status sebelumnya' : payloads[0].attendanceStatus === 'sakit' ? 'Sakit' : 'Izin'} · ${payloads[0].attendanceDate}${payloads.length > 1 ? ` hingga ${payloads[payloads.length - 1].attendanceDate}` : ''}`,
      });
      if (!queuedCount && online && !offlineMode) await loadReport(undefined, false);
      setMessage(queuedCount
        ? `${succeeded.length} perubahan tersimpan lokal dan menunggu sinkronisasi; ${skipped.length} dilewati; ${failures.length} gagal.`
        : failures.length
        ? `${succeeded.length} perubahan ${undo ? 'dipulihkan' : 'tersimpan'}; ${skipped.length} dilewati; ${failures.length} gagal. Periksa rincian pada dialog.`
        : skipped.length
          ? `${succeeded.length} status berhasil diperbarui; ${skipped.length} catatan yang baru terisi dilewati.`
        : undo
          ? `${succeeded.length} perubahan status berhasil dibatalkan.`
          : `${succeeded.length} status berhasil diperbarui.`);
      return { succeeded, skipped, failures };
    } finally {
      setBusy(false);
    }
  }

  async function deletePermissionReportEntries(outIds: string[]) {
    if (!session || !outIds.length) return;
    if (!await requestConfirmation({
      title: 'Hapus riwayat izin keluar',
      message: `Hapus ${outIds.length} riwayat izin keluar terpilih? Jika ada catatan masuk kembali, catatan pasangannya juga akan dihapus. Salinan Google Sheets tidak ikut dihapus. Penghapusan ini tidak dapat dibatalkan.`,
      confirmLabel: 'Hapus riwayat',
    })) return;
    setBusy(true);
    try {
      const result = await request<{ deleted_count: number }>(
        '/school/attendance/permissions/report',
        session.token,
        { method: 'DELETE', body: { out_ids: outIds } },
      );
      setSelectedPermissionEntries(new Set());
      setMessage(`${result.deleted_count} riwayat izin keluar berhasil dihapus.`);
      await loadReport(undefined, false);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Riwayat izin keluar gagal dihapus.', true);
    } finally {
      setBusy(false);
    }
  }

  async function removeSelectedParticipants() {
    if (!session) return;
    const selected = participants.filter((participant) => selectedParticipantIds.has(participant.id));
    if (!selected.length || !await requestConfirmation({
      title: 'Hapus peserta terpilih',
      message: `Hapus ${selected.length} peserta terpilih? Peserta yang masih memiliki riwayat absensi tidak dapat dihapus.`,
      confirmLabel: 'Hapus peserta',
    })) return;
    setBusy(true);
    let deletedCount = 0;
    const failedIds = new Set<string>();
    let firstError = '';
    try {
      for (const participant of selected) {
        try {
          await request(`/school/participants/${participant.id}`, session.token, { method: 'DELETE' });
          deletedCount += 1;
        } catch (reason) {
          failedIds.add(participant.id);
          if (!firstError) firstError = reason instanceof Error ? reason.message : 'Sebagian peserta gagal dihapus.';
        }
      }
      await loadSchoolData(session);
      setSelectedParticipantIds(failedIds);
      setMessage(failedIds.size
        ? `${deletedCount} peserta dihapus; ${failedIds.size} gagal dihapus. ${firstError}`
        : `${deletedCount} peserta berhasil dihapus.`);
    } catch (reason) {
      setSelectedParticipantIds(failedIds);
      setMessage(reason instanceof Error
        ? `Penghapusan peserta selesai sebagian, tetapi daftar peserta gagal diperbarui: ${reason.message}`
        : 'Penghapusan peserta selesai sebagian, tetapi daftar peserta gagal diperbarui.', true);
    } finally {
      setBusy(false);
    }
  }

  async function applyBulkStudentTransition(selection: {
    studentIds: string[];
    sourceClassroomId: string;
    targetClassroomId: string;
    action: 'move' | 'graduate';
    note: string;
  }) {
    if (!session || !can('participants.edit') || bulkStudentTransitionBusy) return;
    const selected = participants.filter((participant) =>
      selection.studentIds.includes(String(participant.id)) &&
      participant.classroom_id === selection.sourceClassroomId);
    if (!selected.length) {
      setBulkStudentTransitionError('Daftar siswa berubah. Pilih ulang siswa yang akan diproses.');
      return;
    }
    const targetClassroom = classrooms.find((item) => item.id === selection.targetClassroomId);
    const actionLabel = selection.action === 'graduate' ? 'ditandai lulus/nonaktif' : `dipindahkan ke ${targetClassroom?.name ?? 'kelas tujuan'}`;
    if (selection.action === 'move' && !targetClassroom) {
      setBulkStudentTransitionError('Kelas tujuan tidak ditemukan.');
      return;
    }
    if (!await requestConfirmation({
      title: 'Konfirmasi perubahan siswa',
      message: `${selected.length} siswa dari ${classrooms.find((item) => item.id === selection.sourceClassroomId)?.name ?? 'kelas asal'} akan ${actionLabel}. Perubahan ini dicatat pada tahun ajaran ${activeAcademicYear}.`,
      confirmLabel: 'Terapkan perubahan',
    })) return;

    setBulkStudentTransitionBusy(true);
    setBulkStudentTransitionError('');
    const changedIds = new Set<string>();
    let queuedCount = 0;
    const failures: string[] = [];
    try {
      const db = await database(session.school.id);
      for (const [index, participant] of selected.entries()) {
        const changes: PendingParticipantChange['changes'] = selection.action === 'graduate'
          ? { is_active: false }
          : { classroom_id: selection.targetClassroomId };
        const pending: PendingParticipantChange = {
          id: `${session.school.id}:${participant.id}:${createSettingsRevision()}`,
          school_id: String(session.school.id),
          participant_id: String(participant.id),
          changes,
          created_at: new Date().toISOString(),
        };
        if (!online || offlineMode) {
          await db.put('pendingParticipantChanges', pending);
          changedIds.add(String(participant.id));
          queuedCount += 1;
          continue;
        }
        try {
          await request(`/school/participants/${participant.id}`, session.token, {
            method: 'PUT',
            body: changes,
          });
          changedIds.add(String(participant.id));
        } catch (reason) {
          if (!isNetworkUnavailableError(reason)) {
            failures.push(`${participant.full_name}: ${reason instanceof Error ? reason.message : 'gagal diperbarui'}`);
            continue;
          }
          setOfflineMode(true);
          for (const remaining of selected.slice(index)) {
            const remainingChanges: PendingParticipantChange['changes'] = selection.action === 'graduate'
              ? { is_active: false }
              : { classroom_id: selection.targetClassroomId };
            await db.put('pendingParticipantChanges', {
              id: `${session.school.id}:${remaining.id}:${createSettingsRevision()}`,
              school_id: String(session.school.id),
              participant_id: String(remaining.id),
              changes: remainingChanges,
              created_at: new Date().toISOString(),
            });
            changedIds.add(String(remaining.id));
            queuedCount += 1;
          }
          break;
        }
      }

      if (changedIds.size) {
        const updatedParticipants = participants.map((participant) => {
          if (!changedIds.has(String(participant.id))) return participant;
          return selection.action === 'graduate'
            ? { ...participant, is_active: false }
            : {
              ...participant,
              classroom_id: selection.targetClassroomId,
              classroom_name: targetClassroom?.name ?? participant.classroom_name,
            };
        });
        setParticipants(updatedParticipants);
        for (const participant of updatedParticipants) {
          if (changedIds.has(String(participant.id))) await db.put('participants', participant);
        }
        appendActivityLog(String(session.school.id), {
          actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
          action: selection.action === 'graduate' ? 'Kelulusan siswa massal' : 'Pindah kelas siswa massal',
          target: `${changedIds.size} siswa · ${selection.action === 'graduate' ? 'Lulus / Nonaktif' : targetClassroom?.name ?? ''}`,
          note: selection.note || `Tahun ajaran ${activeAcademicYear}`,
        });
        setSelectedParticipantIds((current) =>
          new Set([...current].filter((id) => !changedIds.has(id))));
      }
      if (queuedCount) {
        setMessage(`${changedIds.size} siswa diperbarui di perangkat; ${queuedCount} perubahan menunggu sinkronisasi.`);
        if (!failures.length) setBulkStudentTransitionOpen(false);
      }
      else if (!failures.length) {
        setMessage(`${changedIds.size} siswa berhasil ${selection.action === 'graduate' ? 'ditandai lulus/nonaktif' : `dipindahkan ke ${targetClassroom?.name}`}.`);
        setBulkStudentTransitionOpen(false);
      }
      if (failures.length) {
        setBulkStudentTransitionError(`${changedIds.size} berhasil/menunggu sinkronisasi; ${failures.length} gagal. ${failures.slice(0, 2).join(' · ')}`);
      }
    } catch (reason) {
      setBulkStudentTransitionError(reason instanceof Error
        ? `Perubahan sebagian tersimpan, tetapi pembaruan cache gagal: ${reason.message}`
        : 'Perubahan sebagian tersimpan, tetapi cache gagal diperbarui.');
    } finally {
      setBulkStudentTransitionBusy(false);
    }
  }

  function requestConfirmation(dialog: ConfirmationDialog) {
    return new Promise<boolean>((resolve) => {
      confirmationResolverRef.current = resolve;
      setConfirmationDialog(dialog);
    });
  }

  function resolveConfirmation(accepted: boolean) {
    const resolve = confirmationResolverRef.current;
    confirmationResolverRef.current = null;
    setConfirmationDialog(null);
    resolve?.(accepted);
  }

  async function saveParticipant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    const nisn = numericDigits(participantForm.nisn);
    const qrCode = participantForm.qr_code.trim();
    const duplicateNisn = participants.find((participant) =>
      String(participant.id) !== editingParticipantId &&
      numericDigits(participant.nisn ?? '') === nisn &&
      Boolean(nisn));
    if (duplicateNisn) {
      setMessage(`NISN ${nisn} sudah digunakan oleh ${duplicateNisn.full_name}.`, true);
      return;
    }
    const duplicateQr = participants.find((participant) =>
      String(participant.id) !== editingParticipantId &&
      [participant.qr_code, participant.participant_code].some((code) => sameScanCode(code, qrCode)) &&
      Boolean(qrCode));
    if (duplicateQr) {
      setMessage(`QR/Barcode ${qrCode} sudah digunakan oleh ${duplicateQr.full_name}.`, true);
      return;
    }
    const duplicateStaffQr = allStaffRows.find((staff) => sameScanCode(staff.qr_code, qrCode) && Boolean(qrCode));
    if (duplicateStaffQr) {
      setMessage(`QR/Barcode ${qrCode} sudah digunakan oleh pegawai ${duplicateStaffQr.name}.`, true);
      return;
    }
    const duplicateStaffCode = allStaffRows.find((staff) =>
      sameScanCode(staff.qr_code, nisn) && Boolean(nisn));
    if (duplicateStaffCode) {
      setMessage(`NISN ${nisn} sudah digunakan sebagai QR/Barcode pegawai ${duplicateStaffCode.name}.`, true);
      return;
    }
    setBusy(true);
    try {
      const isEditing = Boolean(editingParticipantId);
      await request(
        isEditing ? `/school/participants/${editingParticipantId}` : '/school/participants',
        session.token,
        {
          method: isEditing ? 'PUT' : 'POST',
          body: {
            full_name: participantForm.full_name.trim(),
            birth_place: participantForm.birth_place.trim(),
            birth_date: participantForm.birth_date,
            gender: participantForm.gender,
            address: participantForm.address.trim(),
            classroom_id: participantForm.classroom_id,
            qr_code: participantForm.qr_code,
            participant_code: numericDigits(participantForm.nisn).slice(0, 10),
            participant_phone: numericDigits(participantForm.participant_phone).slice(0, 13),
            photo_data: participantForm.photo_data,
          },
        },
      );
      setParticipantForm({
        full_name: '', nisn: '', birth_place: '', birth_date: '', gender: '', address: '',
        classroom_id: '', qr_code: '', participant_phone: '', photo_data: null,
      });
      setQrWasEdited(false);
      setEditingParticipantId('');
      setParticipantModalOpen(false);
      await loadSchoolData(session);
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: isEditing ? 'Edit siswa' : 'Tambah siswa',
        target: participantForm.full_name.trim(),
      });
      setMessage(isEditing ? 'Data peserta berhasil diperbarui.' : 'Peserta berhasil ditambahkan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Data peserta gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  async function editParticipant(participant: Participant) {
    if (!session) return;
    let photoData: string | null;
    try {
      const { photos } = await request<{ photos: Array<{ id: string; photo_data: string | null }> }>(
        '/school/participants/photos',
        session.token,
        { method: 'POST', body: { ids: [participant.id] } },
      );
      photoData = photos.find((photo) => photo.id === participant.id)?.photo_data ?? null;
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Foto siswa gagal dimuat.', true);
      return;
    }
    setEditingParticipantId(participant.id);
    setParticipantForm({
      full_name: participant.full_name,
      nisn: numericDigits(participant.nisn ?? '').slice(0, 10),
      birth_place: participant.birth_place ?? '',
      birth_date: participant.birth_date?.slice(0, 10) ?? '',
      gender: participant.gender ?? '',
      address: participant.address ?? '',
      classroom_id: participant.classroom_id,
      qr_code: participant.qr_code,
      participant_phone: numericDigits(participant.participant_phone ?? '').slice(0, 13),
      photo_data: photoData,
    });
    setQrWasEdited(true);
    setParticipantModalOpen(true);
  }

  function openParticipantModal() {
    setEditingParticipantId('');
    setParticipantForm({
      full_name: '', nisn: '', birth_place: '', birth_date: '', gender: '', address: '',
      classroom_id: '', qr_code: '', participant_phone: '', photo_data: null,
    });
    setQrWasEdited(false);
    setParticipantModalOpen(true);
  }

  function closeParticipantModal() {
    setParticipantModalOpen(false);
    setEditingParticipantId('');
    setParticipantForm({
      full_name: '', nisn: '', birth_place: '', birth_date: '', gender: '', address: '',
      classroom_id: '', qr_code: '', participant_phone: '', photo_data: null,
    });
    setQrWasEdited(false);
  }

  async function saveClassroom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !classroomForm.name.trim()) return;
    setBusy(true);
    try {
      const isEdit = Boolean(classroomForm.id);
      let savedId = classroomForm.id;
      if (classroomForm.id) {
        await request(`/school/classrooms/${classroomForm.id}`, session.token, {
          method: 'PUT',
          body: { name: classroomForm.name.trim() },
        });
      } else {
        const result = await request<{ classroom?: Classroom } | Classroom>('/school/classrooms', session.token, {
          method: 'POST',
          body: { name: classroomForm.name.trim() },
        });
        const resultRecord = result as { classroom?: Classroom };
        savedId = String(resultRecord.classroom?.id ?? (result as Classroom).id ?? globalThis.crypto?.randomUUID?.() ?? `classroom-${Date.now()}`);
      }
      const metadata = readClassroomMetadata(String(session.school.id), activeAcademicYear);
      metadata[savedId] = {
        grade_level: classroomForm.grade_level,
        type: classroomForm.type,
        teacher_name: classroomForm.teacher_name,
        is_active: classroomForm.is_active,
      };
      localStorage.setItem(classroomMetadataStorageKey(String(session.school.id), activeAcademicYear), JSON.stringify(metadata));
      setClassroomForm({ id: '', name: '', grade_level: '', type: '', teacher_name: '', is_active: true });
      setClassroomModalOpen(false);
      await loadSchoolData(session);
      setMessage(isEdit ? 'Nama kelas diperbarui.' : 'Kelas berhasil ditambahkan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Kelas gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  function openNewClassroom() {
    setClassroomForm({ id: '', name: '', grade_level: '', type: '', teacher_name: '', is_active: true });
    setClassroomModalOpen(true);
  }

  function openEditClassroom(classroom: Classroom) {
    const metadata = readClassroomMetadata(session ? String(session.school.id) : '', activeAcademicYear);
    const extra = metadata[String(classroom.id)];
    setClassroomForm({
      id: classroom.id,
      name: classroom.name,
      grade_level: extra?.grade_level ?? classroom.grade_level ?? '',
      type: extra?.type ?? classroom.type ?? '',
      teacher_name: extra?.teacher_name ?? classroom.teacher_name ?? '',
      is_active: extra?.is_active !== undefined ? Boolean(Number(extra.is_active)) : classroom.is_active !== false,
    });
    setClassroomModalOpen(true);
  }

  function closeClassroomModal() {
    setClassroomModalOpen(false);
    setClassroomForm({ id: '', name: '', grade_level: '', type: '', teacher_name: '', is_active: true });
  }

  async function deleteClassroom(classroom: Classroom) {
    const linkedStudents = participants.filter((participant) => participant.classroom_id === classroom.id);
    if (linkedStudents.length) {
      setMessage(`Kelas ${classroom.name} masih dipakai oleh ${linkedStudents.length} siswa. Pindahkan siswa sebelum menghapus.`, true);
      return;
    }
    if (!session || !await requestConfirmation({
      title: 'Hapus kelas',
      message: `Hapus kelas ${classroom.name}?`,
      confirmLabel: 'Hapus kelas',
    })) return;
    setBusy(true);
    try {
      await request(`/school/classrooms/${classroom.id}`, session.token, { method: 'DELETE' });
      const metadata = readClassroomMetadata(String(session.school.id), activeAcademicYear);
      delete metadata[String(classroom.id)];
      localStorage.setItem(classroomMetadataStorageKey(String(session.school.id), activeAcademicYear), JSON.stringify(metadata));
      await loadSchoolData(session);
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Hapus data master',
        target: `Kelas · ${classroom.name}`,
      });
      setMessage('Kelas berhasil dihapus.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Kelas gagal dihapus.', true);
    } finally {
      setBusy(false);
    }
  }

  function saveExtracurricular(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !extracurricularForm.category || !extracurricularForm.name.trim() ||
      !extracurricularForm.description.trim() || !extracurricularForm.day ||
      !extracurricularForm.start_time || !extracurricularForm.end_time ||
      !extracurricularForm.quota || !extracurricularForm.instructor_name.trim()) {
      setMessage('Lengkapi seluruh kolom bertanda wajib.', true);
      return;
    }
    const quota = Number(extracurricularForm.quota);
    if (!Number.isInteger(quota) || quota < 1) {
      setMessage('Kuota ekstrakurikuler harus berupa angka minimal 1.', true);
      return;
    }
    if (extracurricularForm.member_ids.length > quota) {
      setMessage(`Jumlah anggota (${extracurricularForm.member_ids.length}) melebihi kuota ${quota}.`, true);
      return;
    }
    const conflicts = extracurriculars
      .filter((item) => item.id !== extracurricularForm.id)
      .filter((item) => item.day === extracurricularForm.day)
      .filter((item) => extracurricularForm.member_ids.some((id) => item.member_ids?.includes(id)))
      .filter((item) => Boolean(item.start_time && item.end_time) &&
        extracurricularForm.start_time < (item.end_time ?? '') &&
        extracurricularForm.end_time > (item.start_time ?? ''));
    if (conflicts.length) {
      const conflictNames = [...new Set(conflicts.flatMap((item) =>
        extracurricularForm.member_ids
          .filter((id) => item.member_ids?.includes(id))
          .map((id) => participants.find((participant) => String(participant.id) === id)?.full_name)
          .filter((name): name is string => Boolean(name)),
      ))];
      setMessage(`Jadwal bentrok dengan ${conflicts.map((item) => item.name).join(', ')} pada siswa: ${conflictNames.join(', ') || 'peserta terpilih'}.`, true);
      return;
    }
    const nextItem: Extracurricular = {
      id: extracurricularForm.id || globalThis.crypto?.randomUUID?.() || `extracurricular-${Date.now()}`,
      category: extracurricularForm.category,
      name: extracurricularForm.name.trim(),
      description: extracurricularForm.description.trim(),
      day: extracurricularForm.day,
      start_time: extracurricularForm.start_time,
      end_time: extracurricularForm.end_time,
      quota: Number(extracurricularForm.quota),
      instructor_type: extracurricularForm.instructor_type,
      instructor_name: extracurricularForm.instructor_name.trim(),
      member_ids: extracurricularForm.member_ids,
    };
    const nextItems = extracurricularForm.id
      ? extracurriculars.map((item) => item.id === extracurricularForm.id ? nextItem : item)
      : [...extracurriculars, nextItem];
    localStorage.setItem(extracurricularStorageKey(String(session.school.id), activeAcademicYear), JSON.stringify(nextItems));
    setExtracurriculars(nextItems);
    setExtracurricularForm({
      id: '', category: '', name: '', description: '',
      day: '', start_time: '', end_time: '', quota: '',
      instructor_type: 'internal', instructor_name: '', member_ids: [],
    });
    setExtracurricularMemberSearch('');
    setExtracurricularModalOpen(false);
    appendActivityLog(String(session.school.id), {
      actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
      action: extracurricularForm.id ? 'Edit ekstrakurikuler' : 'Tambah ekstrakurikuler',
      target: nextItem.name,
      note: `${nextItem.member_ids?.length ?? 0}/${nextItem.quota} anggota · ${nextItem.day} ${nextItem.start_time}-${nextItem.end_time}`,
    });
    setMessage(extracurricularForm.id ? 'Ekstrakurikuler diperbarui.' : 'Ekstrakurikuler berhasil ditambahkan.');
  }

  function openNewExtracurricular() {
    setExtracurricularForm({
      id: '', category: '', name: '', description: '',
      day: '', start_time: '', end_time: '', quota: '',
      instructor_type: 'internal', instructor_name: '', member_ids: [],
    });
    setExtracurricularMemberSearch('');
    setExtracurricularModalOpen(true);
  }

  function openEditExtracurricular(item: Extracurricular) {
    setExtracurricularForm({
      id: item.id,
      category: item.category ?? '',
      name: item.name,
      description: item.description,
      day: item.day ?? '',
      start_time: item.start_time ?? '',
      end_time: item.end_time ?? '',
      quota: item.quota ? String(item.quota) : '',
      instructor_type: item.instructor_type ?? 'internal',
      instructor_name: item.instructor_name ?? '',
      member_ids: item.member_ids ?? [],
    });
    setExtracurricularMemberSearch('');
    setExtracurricularModalOpen(true);
  }

  function closeExtracurricularModals() {
    setExtracurricularModalOpen(false);
    setExtracurricularDetail(null);
  }

  async function deleteExtracurricular(item: Extracurricular) {
    if (!session || !await requestConfirmation({
      title: 'Hapus ekstrakurikuler',
      message: `Hapus ekstrakurikuler ${item.name}? Saat ini terdaftar ${(item.member_ids ?? []).length} peserta didik.`,
      confirmLabel: 'Hapus ekstrakurikuler',
    })) return;
    const nextItems = extracurriculars.filter((current) => current.id !== item.id);
    localStorage.setItem(extracurricularStorageKey(String(session.school.id), activeAcademicYear), JSON.stringify(nextItems));
    setExtracurriculars(nextItems);
    appendActivityLog(String(session.school.id), {
      actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
      action: 'Hapus ekstrakurikuler',
      target: item.name,
      note: `${(item.member_ids ?? []).length} anggota terdampak`,
    });
    setMessage('Ekstrakurikuler berhasil dihapus.');
  }

  async function downloadParticipantTemplate() {
    try {
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      const participantSheet = workbook.addWorksheet('Siswa');
      participantSheet.columns = [
        { header: 'Nama Lengkap', key: 'full_name', width: 32 },
        { header: 'NISN', key: 'nisn', width: 20, style: { numFmt: '@' } },
        { header: 'Tempat Lahir', key: 'birth_place', width: 24 },
        { header: 'Tanggal Lahir', key: 'birth_date', width: 18, style: { numFmt: 'yyyy-mm-dd' } },
        { header: 'Jenis Kelamin', key: 'gender', width: 18 },
        { header: 'Alamat', key: 'address', width: 36 },
        { header: 'Kelas', key: 'classroom_id', width: 24 },
        { header: 'QR / Barcode', key: 'qr_code', width: 28 },
        { header: 'No HP', key: 'participant_phone', width: 20 },
      ];
      participantSheet.views = [{ state: 'frozen', ySplit: 1 }];
      participantSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      participantSheet.getRow(1).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF176F4C' },
      };
      participantSheet.addRow({
        full_name: 'Contoh Nama Siswa',
        nisn: '0012345678',
        birth_place: 'Bandung',
        birth_date: new Date('2012-04-15T00:00:00.000Z'),
        gender: 'Laki-laki',
        address: 'Jl. Contoh No. 1',
        classroom_id: classrooms[0]?.name ?? 'Kelas 7A',
        qr_code: 'CONTOH-NAMA-SISWA',
        participant_phone: '081234567890',
      });

      const classroomSheet = workbook.addWorksheet('Referensi Kelas');
      classroomSheet.columns = [
        { header: 'ID Kelas', key: 'id', width: 16 },
        { header: 'Nama Kelas', key: 'name', width: 28 },
        { header: 'Unit', key: 'unit', width: 28 },
      ];
      classroomSheet.getRow(1).font = { bold: true };
      classrooms.forEach((classroom) => classroomSheet.addRow({
        id: classroom.id,
        name: classroom.name,
        unit: classroom.unit_name ?? '',
      }));
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const url = URL.createObjectURL(new Blob([bytes.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'template-impor-peserta.xlsx';
      link.click();
      URL.revokeObjectURL(url);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Template Excel gagal dibuat.', true);
    }
  }

  async function downloadParticipantsExcel() {
    try {
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Data Siswa');
      sheet.columns = [
        { header: 'Nama', key: 'name', width: 32 },
        { header: 'NISN', key: 'nisn', width: 20, style: { numFmt: '@' } },
        { header: 'Tempat Lahir', key: 'birth_place', width: 24 },
        { header: 'Tanggal Lahir', key: 'birth_date', width: 18, style: { numFmt: 'yyyy-mm-dd' } },
        { header: 'Jenis Kelamin', key: 'gender', width: 18 },
        { header: 'Alamat', key: 'address', width: 36 },
        { header: 'Kelas', key: 'classroom', width: 24 },
        { header: 'QR / Barcode', key: 'qr_code', width: 28 },
        { header: 'No HP', key: 'phone', width: 20 },
        { header: 'Status', key: 'status', width: 14 },
      ];
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF315CF4' } };
      participants.forEach((participant) => sheet.addRow({
        name: participant.full_name,
        nisn: numericDigits(participant.nisn ?? ''),
        birth_place: participant.birth_place ?? '',
        birth_date: participant.birth_date ? new Date(`${participant.birth_date.slice(0, 10)}T00:00:00.000Z`) : '',
        gender: participant.gender ?? '',
        address: participant.address ?? '',
        classroom: participant.classroom_name ?? classrooms.find((item) => item.id === participant.classroom_id)?.name ?? '',
        qr_code: participant.qr_code,
        phone: participant.participant_phone ?? '',
        status: Number(participant.is_active ?? 1) === 0 ? 'Nonaktif' : 'Aktif',
      }));
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const url = URL.createObjectURL(new Blob([bytes.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'data-siswa.xlsx';
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`${participants.length} data siswa berhasil diekspor.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Data siswa gagal diekspor.', true);
    }
  }

  async function downloadAttendanceExcel(options: AttendanceExportOptions) {
      if (!session) return;
      setBusy(true);
      try {
        const dates = exportDateList(options.from, options.to);
        const selectedClassroomNames = options.classroomIds.length
          ? new Set(classrooms
            .filter((classroom) => options.classroomIds.includes(classroom.id))
            .map((classroom) => classroom.name))
          : null;
        const query = options.search.trim().toLocaleLowerCase('id');
        const targetRows = options.tab === 'participants'
          ? participants
            .filter(isActiveParticipant)
            .filter((participant) =>
              !selectedClassroomNames || selectedClassroomNames.has(participant.classroom_name ?? ''))
            .filter((participant) => !query || participant.full_name.toLocaleLowerCase('id').includes(query))
            .map((participant) => ({
              id: String(participant.id),
              name: formatDisplayName(participant.full_name),
              group: participant.classroom_name ?? 'Tanpa kelas',
            }))
            .sort((left, right) =>
              left.group.localeCompare(right.group, 'id') ||
              left.name.localeCompare(right.name, 'id'))
          : (options.employees ?? [])
            .filter((employee) => employee.is_active !== false && employee.is_active !== 0 && employee.is_active !== '0')
            .filter((employee) => !query || employee.display_name.toLocaleLowerCase('id').includes(query))
            .map((employee) => ({
              id: String(employee.id),
              name: employee.display_name,
              group: employee.position || 'Pegawai',
            }))
            .sort((left, right) => left.name.localeCompare(right.name, 'id'));
        const selectedTargetIds = new Set(targetRows.map((target) => target.id));
        const filteredRows = (options.tab === 'participants' ? reportRows : options.employeeRows ?? []).filter((row) =>
          row.attendance_date >= options.from &&
          row.attendance_date <= options.to &&
          (options.tab === 'teachers' || !selectedClassroomNames || selectedClassroomNames.has(row.classroom_name)) &&
          (options.tab === 'participants' || selectedTargetIds.has(String(row.participant_id))));
        const rowFor = (targetId: string, date: string) =>
          filteredRows.find((row) => String(row.participant_id) === targetId &&
            row.attendance_date === date);
        const permissionRows = await request<unknown>(
            `/school/attendance/permissions/report?${new URLSearchParams({
              from: options.from,
              to: options.to,
              ...(options.tab === 'teachers' ? { person_type: 'employee' } : { person_type: 'participant' }),
            })}`,
            session.token,
          ).then((result) => unwrapArray<PermissionReportRow>(result, 'permissions')
            .filter((row) => (options.tab === 'teachers'
              ? !query || row.participant_name.toLocaleLowerCase('id').includes(query)
              : (!selectedClassroomNames || selectedClassroomNames.has(row.classroom_name)) &&
                (!query || [row.participant_name, row.participant_code]
                  .some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query)))))
            .sort((left, right) =>
              left.attendance_date.localeCompare(right.attendance_date) ||
              (options.tab === 'participants'
                ? left.classroom_name.localeCompare(right.classroom_name, 'id')
                : 0) ||
              left.participant_name.localeCompare(right.participant_name, 'id')));

        const ExcelJS = await loadExcelJS();
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Ruang Hadir';
        workbook.created = new Date();
        const softBlue = 'FFE8EFFF';
        const blue = 'FF315CF4';
        const border = 'FFDCE3EF';
        const titleFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: blue } };
        const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: softBlue } };
        const styleHeader = (sheet: Worksheet, rowNumber: number) => {
          const row = sheet.getRow(rowNumber);
          row.font = { bold: true, color: { argb: 'FF203052' } };
          row.fill = headerFill;
          row.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
          row.border = {
            top: { style: 'thin', color: { argb: border } },
            bottom: { style: 'thin', color: { argb: border } },
            left: { style: 'thin', color: { argb: border } },
            right: { style: 'thin', color: { argb: border } },
          };
        };
        const styleTitle = (sheet: Worksheet, rowNumber: number) => {
          const row = sheet.getRow(rowNumber);
          row.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 14 };
          row.fill = titleFill;
          row.alignment = { vertical: 'middle', horizontal: 'center' };
        };

        const dashboard = workbook.addWorksheet('Dashboard & Rekap');
        dashboard.views = [{ state: 'frozen', ySplit: 5 }];
        dashboard.mergeCells('A1:H1');
        dashboard.getCell('A1').value = 'DASHBOARD & REKAP KEHADIRAN';
        styleTitle(dashboard, 1);
        dashboard.mergeCells('A2:H2');
        dashboard.getCell('A2').value = `${session.school.name} · ${options.tab === 'participants' ? 'Peserta Didik' : 'Pegawai'}`;
        dashboard.getRow(2).alignment = { horizontal: 'center' };
        dashboard.addRow(['PARAMETER FILTER EXPORT APLIKASI']);
        dashboard.mergeCells('A3:H3');
        styleHeader(dashboard, 3);
        dashboard.addRows([
          ['Rentang Tanggal Awal', options.from, 'Rentang Tanggal Akhir', options.to, 'Filter Kelas', options.classroomIds.length ? options.classroomIds.map((id) => classrooms.find((item) => item.id === id)?.name).filter(Boolean).join(', ') : 'Semua Kelas', 'Filter Bulan / Tahun', formatExportMonth(options.from.slice(0, 7))],
          ['Tahun Ajaran', '2026 / 2027', 'Pencarian', options.search || '-', 'Jenis Data', options.tab === 'participants' ? 'Peserta Didik' : 'Pegawai'],
        ]);
        dashboard.addRow(['RINGKASAN AKUMULASI PRESENSI & IZIN']);
        dashboard.mergeCells(`A${dashboard.rowCount}:H${dashboard.rowCount}`);
        styleHeader(dashboard, dashboard.rowCount);
        dashboard.addRow(['Indikator Presensi', 'Frekuensi / Total', '% Persentase', 'Total Durasi Keterlambatan (Menit)']);
        styleHeader(dashboard, dashboard.rowCount);
        const presentRows = filteredRows.filter((row) => exportStatusPresent(exportStatusCode(row)));
        const lateRows = filteredRows.filter((row) => exportStatusCode(row) === 'TL');
        const summaryRows = [
          ['Hadir', presentRows.length, targetRows.length * dates.length ? presentRows.length / (targetRows.length * dates.length) : 0, lateRows.reduce((sum, row) => sum + (row.late_minutes ?? row.menit_terlambat ?? 0), 0)],
          ['Terlambat', lateRows.length, targetRows.length * dates.length ? lateRows.length / (targetRows.length * dates.length) : 0, lateRows.reduce((sum, row) => sum + (row.late_minutes ?? row.menit_terlambat ?? 0), 0)],
          ['Izin', permissionRows.length, targetRows.length * dates.length ? permissionRows.length / (targetRows.length * dates.length) : 0, 0],
          ['Alfa', Math.max(0, targetRows.length * dates.length - presentRows.length - permissionRows.length), targetRows.length * dates.length ? Math.max(0, targetRows.length * dates.length - presentRows.length - permissionRows.length) / (targetRows.length * dates.length) : 0, 0],
        ];
        summaryRows.forEach((row) => dashboard.addRow(row));
        for (let row = dashboard.rowCount - summaryRows.length + 1; row <= dashboard.rowCount; row += 1) {
          dashboard.getCell(`C${row}`).numFmt = '0.0%';
        }
        dashboard.addRow(['REKAPITULASI TREN HARIAN']);
        dashboard.mergeCells(`A${dashboard.rowCount}:H${dashboard.rowCount}`);
        styleHeader(dashboard, dashboard.rowCount);
        dashboard.addRow(['Tanggal', 'Hadir', 'Terlambat', 'Pulang Cepat', 'Sakit', 'Izin', 'Alfa', 'Total']);
        styleHeader(dashboard, dashboard.rowCount);
        dates.forEach((date) => {
          const rows = filteredRows.filter((row) => row.attendance_date === date);
          dashboard.addRow([
            date,
            rows.filter((row) => exportStatusCode(row) === 'H').length,
            rows.filter((row) => exportStatusCode(row) === 'TL').length,
            rows.filter((row) => exportStatusCode(row) === 'PC').length,
            rows.filter((row) => exportStatusCode(row) === 'S').length,
            rows.filter((row) => exportStatusCode(row) === 'I').length,
            rows.filter((row) => exportStatusCode(row) === 'A').length,
            rows.length,
          ]);
        });
        dashboard.columns.forEach((column) => { column.width = 22; });

        const matrix = workbook.addWorksheet(`Matriks ${formatExportMonth(options.from.slice(0, 7)).replace(' ', ' ')}`.slice(0, 31));
        matrix.views = [{ state: 'frozen', xSplit: 3, ySplit: 8 }];
        const matrixLastColumn = exportColumnName(3 + dates.length + 9);
        matrix.mergeCells(`A1:${matrixLastColumn}1`);
        matrix.getCell('A1').value = `MATRIKS ${options.tab === 'participants' ? 'PESERTA DIDIK' : 'PENGAJAR'}`;
        styleTitle(matrix, 1);
        matrix.mergeCells(`A2:${matrixLastColumn}2`);
        matrix.getCell('A2').value = `${session.school.name} · ${formatExportDate(options.from)} - ${formatExportDate(options.to)}`;
        matrix.getRow(2).alignment = { horizontal: 'center' };
        matrix.addRow(['KETERANGAN SIMBOL / LEGEND']);
        matrix.mergeCells(`A4:${matrixLastColumn}4`);
        styleHeader(matrix, 4);
        matrix.addRow(['H', 'Hadir', 'TL', 'Terlambat', 'PC', 'Pulang Cepat', 'S', 'Sakit', 'I', 'Izin', 'A', 'Alfa', '-']);
        matrix.addRow(['No', options.tab === 'participants' ? 'Nama Peserta Didik' : 'Nama Pegawai', options.tab === 'participants' ? 'Kelas' : 'Jabatan', ...dates.map((date) => Number(date.slice(-2))),
          'Hadir', 'Terlambat', 'Pulang Cepat', 'Sakit', 'Izin', 'Izin Terlambat', 'Izin Pulang Cepat', 'Alfa', '% Kehadiran']);
        styleHeader(matrix, matrix.rowCount);
        const dateStartColumn = 4;
        const dateEndColumn = 3 + dates.length;
        targetRows.forEach((target, index) => {
          const row = matrix.addRow([
            index + 1,
            target.name,
            target.group,
            ...dates.map((date) => exportStatusCode(rowFor(target.id, date))),
          ]);
          const rowNumber = row.number;
          const statusRange = `${exportColumnName(dateStartColumn)}${rowNumber}:${exportColumnName(dateEndColumn)}${rowNumber}`;
          row.getCell(dateEndColumn + 1).value = { formula: `COUNTIF(${statusRange},"H")` };
          row.getCell(dateEndColumn + 2).value = { formula: `COUNTIF(${statusRange},"TL")` };
          row.getCell(dateEndColumn + 3).value = { formula: `COUNTIF(${statusRange},"PC")` };
          row.getCell(dateEndColumn + 4).value = { formula: `COUNTIF(${statusRange},"S")` };
          row.getCell(dateEndColumn + 5).value = { formula: `COUNTIF(${statusRange},"I")` };
          row.getCell(dateEndColumn + 6).value = { formula: `COUNTIF(${statusRange},"IT")` };
          row.getCell(dateEndColumn + 7).value = { formula: `COUNTIF(${statusRange},"IPC")` };
          row.getCell(dateEndColumn + 8).value = { formula: `COUNTIF(${statusRange},"A")` };
          row.getCell(dateEndColumn + 9).value = {
            formula: `IFERROR(COUNTIF(${statusRange},"H")/COUNTA(${statusRange}),0)`,
          };
          row.getCell(dateEndColumn + 9).numFmt = '0.0%';
        });
        matrix.getRow(1).height = 28;
        matrix.columns.forEach((column) => { column.width = 12; });
        matrix.getColumn(2).width = 28;
        matrix.getColumn(3).width = 18;

        const permissionSheet = workbook.addWorksheet('Log Pengajuan Izin');
        permissionSheet.mergeCells('A1:J1');
        permissionSheet.getCell('A1').value = 'LOG PENGAJUAN IZIN';
        styleTitle(permissionSheet, 1);
        permissionSheet.addRow(options.tab === 'participants'
          ? ['No', 'Nama Peserta Didik', 'Kelas', 'Tanggal', 'Jenis Pengajuan Izin', 'Jam Mulai', 'Jam Akhir', 'Durasi (Menit)', 'Catatan / Alasan', 'Status']
          : ['No', 'Nama Pegawai', 'Jabatan', 'Tanggal', 'Jenis Pengajuan Izin', 'Jam Mulai', 'Jam Akhir', 'Durasi (Menit)', 'Catatan / Alasan', 'Status']);
        styleHeader(permissionSheet, 2);
        permissionRows.forEach((row, index) => {
          permissionSheet.addRow([
            index + 1,
            row.participant_name,
            row.classroom_name,
            row.attendance_date,
            'Izin Keluar',
            row.permission_out_at ? toLocalTime(row.permission_out_at, settings.timezone) : '',
            row.permission_in_at ? toLocalTime(row.permission_in_at, settings.timezone) : '',
            row.duration_minutes ?? '',
            '',
            row.permission_in_at ? 'Kembali' : 'Berjalan',
          ]);
        });
        permissionSheet.columns.forEach((column) => { column.width = 18; });
        permissionSheet.getColumn(2).width = 28;
        permissionSheet.getColumn(9).width = 32;

        const attendanceSheet = workbook.addWorksheet('Log Kehadiran');
        attendanceSheet.mergeCells('A1:N1');
        attendanceSheet.getCell('A1').value = 'MASTER LOG PRESENSI HARIAN';
        styleTitle(attendanceSheet, 1);
        attendanceSheet.addRow(options.tab === 'participants'
          ? ['No', 'Nama Peserta Didik', 'Kelas', 'Tanggal', 'Jam Clock-in', 'Jam Clock-out', 'Terlambat (Menit)', 'Hadir', 'Terlambat', 'Sakit', 'Izin', 'Alfa', 'Status Final', 'Jenis Data']
          : ['No', 'Nama Pegawai', 'Jabatan', 'Tanggal', 'Jam Clock-in', 'Jam Clock-out', 'Terlambat (Menit)', 'Hadir', 'Terlambat', 'Sakit', 'Izin', 'Alfa', 'Status Final', 'Jenis Data']);
        styleHeader(attendanceSheet, 2);
        let attendanceNumber = 1;
        dates.forEach((date) => {
          targetRows.forEach((target) => {
            const row = rowFor(target.id, date);
            const code = exportStatusCode(row);
            attendanceSheet.addRow(options.tab === 'participants'
              ? [
                attendanceNumber++, target.name, target.group, date,
                row?.check_in_at ? toLocalTime(row.check_in_at, settings.timezone) : '',
                row?.check_out_at ? toLocalTime(row.check_out_at, settings.timezone) : '',
                row?.late_minutes ?? row?.menit_terlambat ?? 0,
                exportStatusPresent(code) ? 1 : 0,
                code === 'TL' ? 1 : 0,
                code === 'S' ? 1 : 0,
                code === 'I' ? 1 : 0,
                code === 'A' ? 1 : 0,
                code,
                'Peserta Didik',
              ]
              : [
                attendanceNumber++, target.name, target.group, date,
                row?.check_in_at ? toLocalTime(row.check_in_at, settings.timezone) : '',
                row?.check_out_at ? toLocalTime(row.check_out_at, settings.timezone) : '',
                row?.late_minutes ?? row?.menit_terlambat ?? 0,
                exportStatusPresent(code) ? 1 : 0,
                code === 'TL' ? 1 : 0,
                code === 'S' ? 1 : 0,
                code === 'I' ? 1 : 0,
                code === 'A' ? 1 : 0,
                code,
                'Pegawai',
              ]);
          });
        });
        attendanceSheet.columns.forEach((column) => { column.width = 16; });
        attendanceSheet.getColumn(2).width = 28;
        attendanceSheet.getColumn(3).width = 18;

        const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
        const url = URL.createObjectURL(new Blob([bytes.buffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `riwayat-kehadiran-${options.tab === 'participants' ? 'peserta-didik' : 'pegawai'}-${options.from}_${options.to}.xlsx`;
        link.click();
        URL.revokeObjectURL(url);
        setMessage('File Excel kehadiran berhasil diunduh.');
      } catch (reason) {
        setMessage(reason instanceof Error ? reason.message : 'Unduhan Excel kehadiran gagal dibuat.', true);
      } finally {
        setBusy(false);
      }
    }

  async function exportCustomEventAttendance(options: CustomEventAttendanceExport) {
    if (!session) return;
    setBusy(true);
    try {
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Ruang Hadir';
      workbook.created = new Date();
      const eventSlug = options.eventName
        .toLocaleLowerCase('id')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'event';
      const attendanceByDate = new Map(options.attendanceRows.map((row) => [
        `${row.participant_id}:${row.attendance_date}`,
        row,
      ]));
      const completedDates = new Set(options.completedDates);
      const matrix = workbook.addWorksheet('Matriks Event');
      matrix.mergeCells('A1', exportColumnName(options.dates.length + 4) + '1');
      matrix.getCell('A1').value = `STATISTIK KEHADIRAN EVENT · ${options.eventName}`;
      matrix.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 14 };
      matrix.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF315CF4' } };
      matrix.getRow(1).alignment = { horizontal: 'center', vertical: 'middle' };
      matrix.addRow(['Rentang tanggal', options.from, options.to]);
      matrix.addRow(['No', 'Nama Peserta', 'Kelas', ...options.dates, 'Total Hadir']);
      const header = matrix.getRow(3);
      header.font = { bold: true, color: { argb: 'FF203052' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EFFF' } };
      header.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      options.participants.forEach((participant, index) => {
        const statuses = options.dates.map((date) =>
          attendanceByDate.has(`${participant.id}:${date}`)
            ? 'Hadir'
            : completedDates.has(date) ? 'Alfa' : '-');
        matrix.addRow([
          index + 1,
          formatDisplayName(participant.full_name),
          participant.classroom_name || 'Tanpa kelas',
          ...statuses,
          statuses.filter((status) => status === 'Hadir').length,
        ]);
      });
      matrix.columns.forEach((column, index) => { column.width = index === 1 ? 28 : index === 2 ? 18 : 16; });
      matrix.views = [{ state: 'frozen', xSplit: 3, ySplit: 3 }];

      const log = workbook.addWorksheet('Log Kehadiran');
      log.addRow(['No', 'Nama Peserta', 'Kode Peserta', 'Kelas', 'Tanggal', 'Status', 'Waktu Hadir', 'Metode']);
      const logHeader = log.getRow(1);
      logHeader.font = { bold: true, color: { argb: 'FF203052' } };
      logHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EFFF' } };
      logHeader.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      let rowNumber = 1;
      options.dates.forEach((date) => options.participants.forEach((participant) => {
        const attendance = attendanceByDate.get(`${participant.id}:${date}`);
        log.addRow([
          rowNumber++,
          formatDisplayName(participant.full_name),
          participant.participant_code || '',
          participant.classroom_name || 'Tanpa kelas',
          date,
          attendance ? 'Hadir' : completedDates.has(date) ? 'Alfa' : '-',
          attendance ? toLocalTime(attendance.client_timestamp_utc, settings.timezone) : '',
          attendance ? attendance.scan_method === 'MANUAL_INPUT' ? 'Input manual' : 'Scan' : '',
        ]);
      }));
      log.columns.forEach((column, index) => { column.width = [8, 28, 20, 18, 14, 16, 14, 18][index] ?? 16; });
      log.views = [{ state: 'frozen', ySplit: 1 }];

      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const url = URL.createObjectURL(new Blob([bytes.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `statistik-event-${eventSlug}-${options.from}_${options.to}.xlsx`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage('File Excel statistik event berhasil diunduh.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Unduhan Excel statistik event gagal dibuat.', true);
    } finally {
      setBusy(false);
    }
  }

  async function importParticipants(file: File) {
    setBusy(true);
    setParticipantImportResult(null);
    setParticipantImportPreview([]);
    try {
      if (!file.name.toLowerCase().endsWith('.xlsx') || file.size > 5 * 1024 * 1024) {
        throw new Error('Pilih file .xlsx dengan ukuran maksimal 5 MB.');
      }
      if (!classrooms.length) {
        throw new Error('Daftar kelas belum tersedia. Sinkronkan master peserta lalu coba lagi.');
      }
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await file.arrayBuffer());
      const sheet = workbook.getWorksheet('Peserta') ?? workbook.worksheets[0];
      if (!sheet) throw new Error('Sheet peserta tidak ditemukan.');
      if (sheet.rowCount > 501) throw new Error('Sheet peserta dibatasi maksimal 500 baris data.');
      const headerColumns = new Map<string, number>();
      sheet.getRow(1).eachCell((cell, column) => {
        headerColumns.set(cell.text.trim().toLowerCase(), column);
      });
      const findColumn = (...names: string[]) =>
        names.map((name) => headerColumns.get(name)).find((column) => column !== undefined);
      const codeColumn = findColumn('nisn', 'n i s n', 'kode peserta', 'participant_code');
      const nameColumn = findColumn('nama lengkap', 'nama', 'nama siswa', 'nama peserta', 'full_name');
      const birthPlaceColumn = findColumn('tempat lahir', 'birth_place');
      const birthDateColumn = findColumn('tanggal lahir', 'birth_date');
      const genderColumn = findColumn('jenis kelamin', 'gender');
      const addressColumn = findColumn('alamat', 'address');
      const classroomColumn = findColumn('id kelas', 'classroom_id', 'kelas', 'nama kelas');
      const qrColumn = findColumn('qr / barcode', 'qr_code');
      const participantPhoneColumn = findColumn('no wa peserta', 'participant_phone');
      if (!nameColumn || !classroomColumn) {
        throw new Error('Kolom wajib: Nama Lengkap dan ID Kelas atau Nama Kelas.');
      }
      const rows: ParticipantImportDraft[] = [];
      const resolveClassroomId = (reference: string) => {
        const normalizedReference = reference.trim();
        const exactMatch = classrooms.find((classroom) => classroom.id === normalizedReference);
        if (exactMatch) return exactMatch.id;
        const numericReference = normalizedReference
          .replace(/\.0+$/, '')
          .replace(/^0+(?=\d)/, '');
        const numericMatch = classrooms.find((classroom) => classroom.id === numericReference);
        if (numericMatch) return numericMatch.id;
        const nameMatches = classrooms.filter((classroom) =>
          classroom.name.trim().toLocaleLowerCase() === normalizedReference.toLocaleLowerCase());
        return nameMatches.length === 1 ? nameMatches[0].id : '';
      };
      for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
        const row = sheet.getRow(rowNumber);
        const value = (column?: number) => {
          if (!column) return '';
          const cell = row.getCell(column);
          if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
            return String(cell.value);
          }
          if (typeof cell.value === 'string') return cell.value.trim();
          return cell.text.trim();
        };
        const dateValue = (column?: number) => {
          if (!column) return '';
          const cell = row.getCell(column);
          if (cell.value instanceof Date && !Number.isNaN(cell.value.valueOf())) {
            const year = cell.value.getFullYear();
            const month = String(cell.value.getMonth() + 1).padStart(2, '0');
            const day = String(cell.value.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
          }
          return value(column);
        };
        const classroomReference = value(classroomColumn);
        const participant = {
          source_row: String(rowNumber),
          participant_code: numericDigits(value(codeColumn)),
          full_name: value(nameColumn),
          birth_place: value(birthPlaceColumn),
          birth_date: dateValue(birthDateColumn),
          gender: value(genderColumn),
          address: value(addressColumn),
          classroom_id: resolveClassroomId(classroomReference),
          qr_code: value(qrColumn),
          participant_phone: numericDigits(value(participantPhoneColumn)),
        };
        if (![participant.full_name, participant.classroom_id, participant.qr_code,
          participant.birth_place, participant.birth_date, participant.gender, participant.address,
          participant.participant_phone, participant.participant_code, classroomReference].some(Boolean)) continue;
        rows.push(participant);
        if (rows.length > 500) throw new Error('Impor dibatasi maksimal 500 peserta per file.');
      }
      if (!rows.length) throw new Error('File tidak berisi baris peserta.');

      setParticipantImportPreview(rows);
      setMessage(`${rows.length} baris siap diperiksa. Pastikan nama dan kelas sudah benar sebelum menyimpan.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Pratinjau impor gagal dibuat.', true);
    } finally {
      setBusy(false);
    }
  }

  async function submitParticipantImport() {
    if (!session || !participantImportPreview.length) return;
    const invalidRows = participantImportPreview.filter((row) =>
      !row.full_name.trim() || !classrooms.some((classroom) => classroom.id === row.classroom_id));
    if (invalidRows.length) {
      setMessage('Lengkapi nama peserta dan pilih kelas yang tersedia pada setiap baris.', true);
      return;
    }
    setBusy(true);
    try {
      const result = await request<ParticipantImportResult>('/school/participants/import', session.token, {
        method: 'POST',
        body: {
          participants: participantImportPreview.map((row) => ({
            ...row,
            participant_code: numericDigits(row.participant_code),
            birth_place: row.birth_place,
            birth_date: row.birth_date,
            gender: row.gender,
            address: row.address,
          })),
        },
      });
      setParticipantImportResult(result);
      const importedRows = new Set(
        result.results.filter((item) => item.status === 'imported').map((item) => String(item.row)),
      );
      setParticipantImportPreview((current) =>
        current.filter((row) => !importedRows.has(row.source_row)));
      await loadSchoolData(session);
      setMessage(`Impor selesai: ${result.imported} berhasil, ${result.skipped} dilewati.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Impor peserta gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  function openParticipantSchedule(participantId: string) {
    const nextCheckIn: Record<number, string> = {};
    const nextCheckOut: Record<number, string> = {};
    for (const override of settings.participant_overrides) {
      if (String(override.participant_id) === participantId) {
        const weekday = Number(override.weekday);
        if (override.check_in_deadline) {
          nextCheckIn[weekday] = override.check_in_deadline.slice(0, 5);
        }
        if (override.check_out_start) {
          nextCheckOut[weekday] = override.check_out_start.slice(0, 5);
        }
      }
    }
    setScheduleParticipantId(participantId);
    setScheduleOverrides(nextCheckIn);
    setScheduleCheckOutOverrides(nextCheckOut);
  }

  async function saveParticipantSchedule() {
    if (!session || !scheduleParticipantId) return;
    setBusy(true);
    let savedLocally = false;
    const participantId = scheduleParticipantId;
    try {
      const overrides = weekDays.map((_name, weekday): ScheduleOverride | null => {
        const checkIn = scheduleOverrides[weekday];
        const checkOut = scheduleCheckOutOverrides[weekday];
        if (!checkIn && !checkOut) return null;
        return {
          weekday,
          ...(checkIn ? { check_in_deadline: `${checkIn}:00` } : {}),
          ...(checkOut ? { check_out_start: `${checkOut}:00` } : {}),
        };
      }).filter((item): item is ScheduleOverride => item !== null);
      const nextSettings = {
        ...settings,
        participant_overrides: [
          ...settings.participant_overrides.filter(
            (item) => String(item.participant_id) !== participantId,
          ),
          ...overrides.map((item) => ({
            ...item,
            participant_id: participantId,
          })),
        ],
      };
      const operation: PendingSettingsOperation = {
        id: `participant-schedule:${participantId}`,
        revision: createSettingsRevision(),
        kind: 'participant-schedule',
        academic_year_label: activeAcademicYear,
        participant_id: participantId,
        overrides,
      };
      await persistPendingSettings(operation, nextSettings);
      savedLocally = true;
      if (!online || offlineMode) {
        setOfflineMode(true);
        setScheduleParticipantId('');
        setMessage('Jadwal khusus peserta tersimpan di perangkat dan akan disinkronkan saat online.');
        return;
      }

      await syncPendingSettings();
      const db = await database(session.school.id);
      let pending = await db.get('pendingSettings', operation.id);
      if (pending?.revision === operation.revision && online && !offlineMode) {
        await syncPendingSettings();
        pending = await db.get('pendingSettings', operation.id);
      }
      if (pending?.revision === operation.revision) {
        setScheduleParticipantId('');
        setMessage('Jadwal khusus peserta tersimpan di perangkat dan akan disinkronkan saat online.');
        return;
      }
      setScheduleParticipantId('');
      setMessage('Jadwal khusus peserta berhasil disimpan dan tersedia untuk scanner offline.');
    } catch (reason) {
      if (isNetworkUnavailableError(reason) && savedLocally) {
        setOfflineMode(true);
        setScheduleParticipantId('');
        setMessage('Jadwal khusus peserta tersimpan di perangkat dan akan disinkronkan saat online.');
      } else {
        setMessage(
          savedLocally && reason instanceof Error
            ? `Jadwal tersimpan di perangkat, tetapi belum tersinkron: ${reason.message}`
            : reason instanceof Error
              ? reason.message
              : 'Jadwal khusus peserta gagal disimpan.',
          true,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function closeEmployeeSchedule() {
    setScheduleEmployeeId('');
  }

  function openEmployeeSchedule(employeeId: string) {
    if (!employeeId) return;
    const existing = new Map(settings.staff_overrides
      .filter((item) => String(item.user_id) === employeeId)
      .map((item) => [Number(item.weekday), item]));
    setScheduleOverrides(Object.fromEntries([...existing.entries()]
      .map(([weekday, override]) => [weekday, override.check_in_deadline?.slice(0, 5) ?? ''])));
    setScheduleCheckOutOverrides(Object.fromEntries([...existing.entries()]
      .map(([weekday, override]) => [weekday, override.check_out_start?.slice(0, 5) ?? ''])));
    setScheduleEmployeeId(employeeId);
  }

  async function saveEmployeeSchedule(employeeIdArg?: string, overridesArg?: ScheduleOverride[]) {
    const employeeId = employeeIdArg ?? scheduleEmployeeId;
    if (!session || !employeeId) return;
    setBusy(true);
    let savedLocally = false;
    try {
      const overrides = overridesArg ?? weekDays.map((_name, weekday): ScheduleOverride | null => {
        const checkIn = scheduleOverrides[weekday];
        const checkOut = scheduleCheckOutOverrides[weekday];
        if (!checkIn && !checkOut) return null;
        return {
          weekday,
          ...(checkIn ? { check_in_deadline: `${checkIn}:00` } : {}),
          ...(checkOut ? { check_out_start: `${checkOut}:00` } : {}),
        };
      }).filter((item): item is ScheduleOverride => item !== null);
      const nextSettings = {
        ...settings,
        staff_overrides: [
          ...settings.staff_overrides.filter((item) => String(item.user_id) !== employeeId),
          ...overrides.map((item) => ({ ...item, user_id: employeeId })),
        ],
      };
      const operation: PendingSettingsOperation = {
        id: `staff-schedule:${employeeId}`,
        revision: createSettingsRevision(),
        kind: 'staff-schedule',
        academic_year_label: activeAcademicYear,
        user_id: employeeId,
        overrides,
      };
      await persistPendingSettings(operation, nextSettings);
      savedLocally = true;
      if (!online || offlineMode) {
        setOfflineMode(true);
        closeEmployeeSchedule();
        setMessage('Jadwal khusus pegawai tersimpan di perangkat dan akan disinkronkan saat online.');
        return;
      }
      await syncPendingSettings();
      const db = await database(session.school.id);
      let pending = await db.get('pendingSettings', operation.id);
      if (pending?.revision === operation.revision && online && !offlineMode) {
        await syncPendingSettings();
        pending = await db.get('pendingSettings', operation.id);
      }
      if (pending?.revision === operation.revision) {
        closeEmployeeSchedule();
        setMessage('Jadwal khusus pegawai tersimpan di perangkat dan akan disinkronkan saat online.');
        return;
      }
      closeEmployeeSchedule();
      setMessage('Jadwal khusus pegawai berhasil disimpan dan tersedia untuk scanner offline.');
    } catch (reason) {
      if (isNetworkUnavailableError(reason) && savedLocally) {
        setOfflineMode(true);
        closeEmployeeSchedule();
        setMessage('Jadwal khusus pegawai tersimpan di perangkat dan akan disinkronkan saat online.');
      } else {
        setMessage(
          savedLocally && reason instanceof Error
            ? `Jadwal tersimpan di perangkat, tetapi belum tersinkron: ${reason.message}`
            : reason instanceof Error
              ? reason.message
              : 'Jadwal khusus pegawai gagal disimpan.',
          true,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function removeParticipant(participant: Participant) {
    if (!session || !await requestConfirmation({
      title: 'Hapus peserta',
      message: `Hapus peserta ${formatDisplayName(participant.full_name)}? Jika sudah memiliki riwayat absensi, sistem dapat menolak penghapusan.`,
      confirmLabel: 'Hapus peserta',
    })) return;
    try {
      await request(`/school/participants/${participant.id}`, session.token, { method: 'DELETE' });
      await loadSchoolData(session);
      setSelectedParticipantIds((current) => {
        const next = new Set(current);
        next.delete(participant.id);
        return next;
      });
      setMessage('Peserta berhasil dihapus.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Peserta gagal dinonaktifkan.', true);
    }
  }

  async function printQrCards(cards: Array<{ name: string; qr_code: string; detail?: string }>) {
    if (!cards.length) return;
    let printWindow: Window | null = null;
    try {
      printWindow = window.open('', '_blank');
      if (!printWindow) throw new Error('Browser memblokir jendela cetak. Izinkan pop-up untuk portal ini lalu coba lagi.');
      printWindow.opener = null;
      printWindow.document.write('<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Menyiapkan kartu QR</title></head><body>Menyiapkan kartu QR…</body></html>');
      printWindow.document.close();
      const images = await Promise.all(cards.map(async (card) => ({
        ...card,
        image: await QRCode.toDataURL(card.qr_code, { width: 280, margin: 2 }),
      })));
      printWindow.document.open();
      printWindow.document.write(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Kartu QR Sekolah</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&amp;display=swap" rel="stylesheet"><style>
        @page{size:A4 portrait;margin:8mm}*{box-sizing:border-box}body{font-family:"Inter",system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0;color:#111}
        main{display:grid;grid-template-columns:repeat(4,1fr);gap:5mm}.item{display:grid;justify-items:center;gap:2mm;text-align:center;break-inside:avoid;padding:1mm}
        img{width:32mm;height:32mm}.name{font-size:9pt;font-weight:600;overflow-wrap:anywhere}.detail{font-size:7.5pt;color:#44546a;overflow-wrap:anywhere}
      </style></head><body><main>${images.map((item) => {
        const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
        return `<article class="item"><img src="${item.image}" alt=""><div class="name">${escapeHtml(item.name)}</div>${item.detail ? `<div class="detail">${escapeHtml(item.detail)}</div>` : ''}</article>`;
      }).join('')}</main></body></html>`);
      printWindow.document.close();
      await Promise.all(Array.from(printWindow.document.images, (image) => image.decode()));
      await printWindow.document.fonts.ready;
      printWindow.focus();
      printWindow.print();
    } catch (reason) {
      printWindow?.close();
      setMessage(reason instanceof Error ? reason.message : 'QR gagal disiapkan untuk cetak.', true);
    }
  }

  async function printSelectedQrs() {
    const source = selectedParticipantIds.size
      ? participants.filter((participant) => selectedParticipantIds.has(participant.id))
      : participants;
    const missingQrCodes = source.filter((participant) => !String(participant.qr_code ?? '').trim());
    if (selectedParticipantIds.size && missingQrCodes.length) {
      setMessage(`QR/barcode belum diisi untuk: ${missingQrCodes.map((participant) => formatDisplayName(participant.full_name)).join(', ')}.`, true);
      return;
    }
    const printable = source.filter((participant) => String(participant.qr_code ?? '').trim());
    if (!printable.length) {
      setMessage('Tidak ada QR/barcode siswa yang dapat dicetak.', true);
      return;
    }
    await printQrCards(printable.map((participant) => ({
      name: participant.full_name,
      qr_code: participant.qr_code,
      detail: `${participant.nisn || '—'} - ${participant.classroom_name ?? classrooms.find((item) => item.id === participant.classroom_id)?.name ?? '—'}`,
    })));
  }

  async function printParticipantCards() {
    if (!session) return;
    const source = selectedParticipantIds.size
      ? participants.filter((participant) => selectedParticipantIds.has(participant.id))
      : filteredParticipants;
    if (!source.length) {
      setMessage('Tidak ada siswa yang dapat dicetak sebagai kartu.', true);
      return;
    }

    let printWindow: Window | null = null;
    try {
      printWindow = window.open('', '_blank');
      if (!printWindow) throw new Error('Browser memblokir jendela cetak. Izinkan pop-up untuk portal ini lalu coba lagi.');
      printWindow.opener = null;
      printWindow.document.write('<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Menyiapkan kartu siswa</title></head><body>Menyiapkan kartu siswa…</body></html>');
      printWindow.document.close();
      setBusy(true);

      const photoById = new Map<string, string | null>();
      for (let offset = 0; offset < source.length; offset += 25) {
        const ids = source.slice(offset, offset + 25).map((participant) => participant.id);
        const photos = unwrapArray<{ id: string; photo_data: string | null }>(await request<unknown>(
          '/school/participants/photos',
          session.token,
          { method: 'POST', body: { ids } },
        ), 'photos');
        photos.forEach((photo) => photoById.set(photo.id, photo.photo_data));
      }

      const printable: PrintableStudentCard[] = source.map((participant) => ({
        id: participant.id,
        name: formatDisplayName(participant.full_name),
        nisn: participant.nisn || numericDigits(participant.participant_code),
        birth_place: participant.birth_place ?? '',
        birth_date: participant.birth_date ?? '',
        gender: participant.gender ?? '',
        address: participant.address ?? '',
        code: participant.qr_code || participant.participant_code || participant.id,
        photo_data: photoById.get(participant.id) ?? null,
      }));
      await renderStudentCards(
        printWindow,
        printable,
        {
          application_name: schoolBranding?.application_name || session.school.name,
          logo_data_url: schoolBranding?.logo_data_url ?? null,
          card_back_text: schoolBranding?.card_back_text ?? cardBackText,
          card_design: cardDesignWithHeader,
        },
        { npsn: schoolIdentityExtra.npsn, address: schoolIdentityExtra.address },
      );
    } catch (reason) {
      printWindow?.close();
      setMessage(reason instanceof Error ? reason.message : 'Kartu siswa gagal disiapkan untuk dicetak.', true);
    } finally {
      setBusy(false);
    }
  }

  async function saveRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    try {
      const result = await request<unknown>('/school/roles', session.token, {
        method: 'POST',
        body: {
          role_key: roleForm.role_key,
          role_name: roleForm.role_name,
          permissions: currentRolePermissions(roleForm.permissions),
        },
      });
      setRoles((current) => [...current, ((result as { role?: Record<string, unknown> }).role ?? result) as Record<string, unknown>]);
      setRoleForm({ role_key: '', role_name: '', permissions: [] });
      setMessage('Role baru berhasil dibuat.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Role gagal dibuat.', true);
    }
  }

  async function saveExistingRole(role: Record<string, unknown>) {
    if (!session || role.id == null) return;
    const roleId = String(role.id);
    setRoleSavingId(roleId);
    try {
      const permissions = currentRolePermissions(normalizeRolePermissions(role.permissions));
      const result = await request<{ role?: Record<string, unknown> }>(
        `/school/roles/${roleId}`,
        session.token,
        { method: 'PATCH', body: { permissions } },
      );
      const savedRole = result.role ?? { ...role, permissions };
      setRoles((current) => current.map((item) => String(item.id) === roleId ? savedRole : item));
      setMessage(`Izin role ${String(role.role_name ?? '')} diperbarui.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Izin role gagal disimpan.', true);
    } finally {
      setRoleSavingId('');
    }
  }

  async function deleteRole(role: Record<string, unknown>) {
    const linkedUsers = users.filter((user) => String(user.role_id) === String(role.id));
    if (linkedUsers.length) {
      setMessage(`Role ${String(role.role_name ?? '')} masih dipakai oleh ${linkedUsers.length} akun aktif. Pindahkan akun atau nonaktifkan role terlebih dahulu.`, true);
      return;
    }
    if (!session || role.id == null || !await requestConfirmation({
      title: 'Hapus role',
      message: `Hapus role ${String(role.role_name ?? '')}?`,
      confirmLabel: 'Hapus role',
    })) return;
    try {
      await request(`/school/roles/${String(role.id)}`, session.token, { method: 'DELETE' });
      setRoles((current) => current.filter((item) => String(item.id) !== String(role.id)));
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Hapus role',
        target: String(role.role_name ?? role.role_key ?? 'Role'),
      });
      setMessage('Role berhasil dihapus.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Role gagal dihapus.', true);
    }
  }

  function openNewStaff() {
    setStaffForm({ id: '', name: '', position: '', phone: '', qr_code: '', gender: '', photo_data: null, is_local: false });
    setStaffQrWasEdited(false);
    setStaffModalOpen(true);
  }

  function openStaffPositionManager() {
    setStaffPositionForm({ id: '', name: '' });
    setStaffPositionManagerOpen(true);
  }

  async function saveStaffPosition(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !staffPositionForm.name.trim()) return;
    if (!online || offlineMode) {
      setMessage('Mengelola daftar jabatan memerlukan koneksi internet.', true);
      return;
    }
    const name = staffPositionForm.name.trim();
    const previous = staffPositions.find((position) => position.id === staffPositionForm.id);
    setBusy(true);
    try {
      const result = staffPositionForm.id
        ? await request<{ position: EmployeePositionRecord }>(
          `/school/employees/positions/${encodeURIComponent(staffPositionForm.id)}`,
          session.token,
          { method: 'PATCH', body: { name } },
        )
        : await request<{ position: EmployeePositionRecord }>(
          '/school/employees/positions',
          session.token,
          { method: 'POST', body: { name } },
        );
      setStaffPositions((current) => staffPositionForm.id
        ? current.map((position) => position.id === staffPositionForm.id ? result.position : position)
        : [...current, result.position]);
      if (previous && previous.name !== result.position.name) {
        setStaffRecords((current) => current.map((staff) =>
          staff.position === previous.name ? { ...staff, position: result.position.name } : staff));
        setStaffPositionFilter((current) => current === previous.name ? result.position.name : current);
      }
      setStaffPositionForm({ id: '', name: '' });
      setMessage(previous ? 'Jabatan berhasil diperbarui.' : 'Jabatan berhasil ditambahkan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Jabatan gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteStaffPosition(position: EmployeePositionRecord) {
    if (!session || !online || offlineMode) {
      setMessage('Mengelola daftar jabatan memerlukan koneksi internet.', true);
      return;
    }
    if (!await requestConfirmation({
      title: 'Hapus jenis jabatan',
      message: `Hapus jabatan "${position.name}" dari daftar?`,
      confirmLabel: 'Hapus jabatan',
    })) return;
    setBusy(true);
    try {
      await request(`/school/employees/positions/${encodeURIComponent(position.id)}`, session.token, {
        method: 'DELETE',
      });
      setStaffPositions((current) => current.filter((item) => item.id !== position.id));
      setStaffPositionFilter((current) => current === position.name ? '' : current);
      setStaffPositionForm((current) => current.id === position.id ? { id: '', name: '' } : current);
      setMessage('Jabatan berhasil dihapus.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Jabatan gagal dihapus.', true);
    } finally {
      setBusy(false);
    }
  }

  async function openEditStaff(user: {
    id: string;
    name: string;
    position: string;
    phone: string;
    qr_code: string;
    gender: string;
    photo_data?: string | null;
  }) {
    setStaffForm({
      id: user.id,
      name: user.name,
      position: user.position,
      phone: numericDigits(user.phone),
      qr_code: user.qr_code,
      gender: user.gender === 'Perempuan' ? 'Perempuan' : user.gender === 'Laki-laki' ? 'Laki-laki' : '',
      photo_data: user.photo_data ?? null, is_local: false,
    });
    setStaffQrWasEdited(Boolean(user.qr_code.trim()));
    setStaffModalOpen(true);
    if (session && !user.photo_data) {
      try {
        const photos = unwrapArray<{ id: string; photo_data: string | null }>(await request<unknown>(
          '/school/employees/photos',
          session.token,
          { method: 'POST', body: { ids: [user.id] } },
        ), 'photos');
        const photo = photos.find((item) => item.id === user.id)?.photo_data ?? null;
        setStaffForm((current) => current.id === user.id ? { ...current, photo_data: photo } : current);
      } catch (reason) {
        setMessage(reason instanceof Error ? reason.message : 'Foto pegawai gagal dimuat.', true);
      }
    }
  }

  function closeStaffModal() {
    setStaffModalOpen(false);
    setStaffDetail(null);
    setStaffForm({ id: '', name: '', position: '', phone: '', qr_code: '', gender: '', photo_data: null, is_local: false });
    setStaffQrWasEdited(false);
  }

  function deleteLocalStaff(id: string) {
    if (!session) return;
    const schoolId = String(session.school.id);
    const listKey = `${staffMetadataStorageKey(schoolId)}_list`;
    const trashKey = localEmployeeTrashStorageKey(schoolId);
    const current = readLocalStaff(schoolId);
    const staff = current.find((item) => String(item.id ?? '') === id);
    if (!staff) throw new Error('Data pegawai lokal tidak ditemukan.');
    const previousTrash = readLocalEmployeeTrash(schoolId);
    const nextTrash = [{
      id,
      staff,
      deletedAt: new Date().toISOString(),
      actorName: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
    }, ...previousTrash];
    localStorage.setItem(trashKey, JSON.stringify(nextTrash));
    try {
      localStorage.setItem(listKey, JSON.stringify(current.filter((item) => String(item.id ?? '') !== id)));
    } catch (reason) {
      localStorage.setItem(trashKey, JSON.stringify(previousTrash));
      throw reason;
    }
    setLocalEmployeeTrash(nextTrash);
  }

  function restoreLocalEmployee(id: string) {
    if (!session) throw new Error('Sesi pengguna tidak tersedia.');
    const schoolId = String(session.school.id);
    const listKey = `${staffMetadataStorageKey(schoolId)}_list`;
    const trashKey = localEmployeeTrashStorageKey(schoolId);
    const currentTrash = readLocalEmployeeTrash(schoolId);
    const record = currentTrash.find((item) => item.id === id);
    if (!record) throw new Error('Data pegawai lokal tidak ditemukan di Kotak Sampah.');
    const current = readLocalStaff(schoolId);
    if (current.some((item) => String(item.id ?? '') === id)) {
      throw new Error('Pegawai dengan ID yang sama sudah ada di daftar.');
    }
    const nextTrash = currentTrash.filter((item) => item.id !== id);
    localStorage.setItem(listKey, JSON.stringify([...current, record.staff]));
    try {
      localStorage.setItem(trashKey, JSON.stringify(nextTrash));
    } catch (reason) {
      localStorage.setItem(listKey, JSON.stringify(current));
      throw reason;
    }
    setLocalEmployeeTrash(nextTrash);
  }

  function permanentlyDeleteLocalEmployee(id: string) {
    if (!session) throw new Error('Sesi pengguna tidak tersedia.');
    const schoolId = String(session.school.id);
    const nextTrash = readLocalEmployeeTrash(schoolId).filter((item) => item.id !== id);
    localStorage.setItem(localEmployeeTrashStorageKey(schoolId), JSON.stringify(nextTrash));
    setLocalEmployeeTrash(nextTrash);
  }

  async function saveStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !staffForm.name.trim() || !staffForm.position.trim()) {
      setMessage('Lengkapi nama dan jabatan pegawai.', true);
      return;
    }
    const qrCode = staffForm.qr_code.trim();
    const duplicateQr = allStaffRows.find((staff) =>
      String(staff.id) !== staffForm.id &&
      sameScanCode(staff.qr_code, qrCode) &&
      Boolean(qrCode));
    if (duplicateQr) {
      setMessage(`QR/Barcode ${qrCode} sudah digunakan oleh ${duplicateQr.name}.`, true);
      return;
    }
    const duplicateParticipantQr = participants.find((participant) =>
      [participant.qr_code, participant.participant_code].some((code) => sameScanCode(code, qrCode)) &&
      Boolean(qrCode));
    if (duplicateParticipantQr) {
      setMessage(`QR/Barcode ${qrCode} sudah digunakan oleh siswa ${duplicateParticipantQr.full_name}.`, true);
      return;
    }
    setBusy(true);
    try {
      const localStaff = readLocalStaff(String(session.school.id));
      const localStaffIndex = localStaff.findIndex((staff) => String(staff.id ?? '') === staffForm.id);
      if (staffForm.is_local && localStaffIndex >= 0) {
        localStaff[localStaffIndex] = {
          ...localStaff[localStaffIndex],
          name: staffForm.name.trim(),
          position: staffForm.position.trim(),
          phone: numericDigits(staffForm.phone),
          qr_code: staffForm.qr_code.trim(),
          gender: staffForm.gender,
          photo_data: staffForm.photo_data,
        };
        localStorage.setItem(`${staffMetadataStorageKey(String(session.school.id))}_list`, JSON.stringify(localStaff));
        setMessage('Data pegawai lokal berhasil diperbarui.');
      } else {
        if (!connected) throw new Error('Data pegawai baru memerlukan koneksi internet. Data belum diubah.');
        const body = {
          name: staffForm.name.trim(),
          position: staffForm.position.trim(),
          phone: numericDigits(staffForm.phone) || null,
          qr_code: staffForm.qr_code.trim() || undefined,
          gender: staffForm.gender || null,
          photo_data: staffForm.photo_data,
        };
        const result = staffForm.id
          ? await request<{ employee: EmployeeRecord }>(
            `/school/employees/${encodeURIComponent(staffForm.id)}`,
            session.token,
            { method: 'PATCH', body },
          )
          : await request<{ employee: EmployeeRecord }>(
            '/school/employees',
            session.token,
            { method: 'POST', body },
          );
        const savedEmployee = { ...result.employee, id: String(result.employee.id) };
        setStaffRecords((current) => staffForm.id
          ? current.map((employee) => employee.id === staffForm.id ? savedEmployee : employee)
          : [...current, savedEmployee]);
        appendActivityLog(String(session.school.id), {
          actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
          action: staffForm.id ? 'Edit pegawai' : 'Tambah pegawai',
          target: staffForm.name.trim(),
        });
        setMessage(staffForm.id ? 'Data pegawai berhasil diperbarui.' : 'Pegawai berhasil ditambahkan.');
      }
      setStaffModalOpen(false);
      setStaffForm({ id: '', name: '', position: '', phone: '', qr_code: '', gender: '', photo_data: null, is_local: false });
      setStaffQrWasEdited(false);
      await loadSchoolData(session);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Pegawai gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  async function downloadStaffTemplate() {
    try {
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Pegawai');
      sheet.columns = [
        { header: 'Nama', key: 'name', width: 28 },
        { header: 'Jabatan', key: 'position', width: 24 },
        { header: 'Jenis Kelamin', key: 'gender', width: 18 },
        { header: 'Nomor HP', key: 'phone', width: 20 },
        { header: 'QR / Barcode', key: 'qr_code', width: 28 },
      ];
      sheet.addRow({
        name: 'Contoh Nama Pegawai',
        position: 'Guru',
        gender: 'Laki-laki',
        phone: '081234567890',
        qr_code: 'KODE-QR-PEGAWAI',
      });
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF315CF4' } };
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const url = URL.createObjectURL(new Blob([bytes.buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'template-impor-pegawai.xlsx';
      link.click();
      URL.revokeObjectURL(url);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Template pegawai gagal dibuat.', true);
    }
  }

  async function downloadStaffExcel() {
    try {
      const ExcelJS = await loadExcelJS();
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Data Pegawai');
      sheet.columns = [
        { header: 'Nama', key: 'name', width: 32 },
        { header: 'Jabatan', key: 'position', width: 24 },
        { header: 'Nomor HP', key: 'phone', width: 20 },
        { header: 'NIP / ID', key: 'employee_code', width: 22 },
        { header: 'Jenis Kelamin', key: 'gender', width: 18 },
        { header: 'QR / Barcode', key: 'qr_code', width: 28 },
        { header: 'Status', key: 'status', width: 14 },
      ];
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF315CF4' } };
      allStaffRows.forEach((staff) => sheet.addRow({
        name: staff.name,
        position: staff.position,
        phone: staff.phone,
        employee_code: staff.employee_code,
        gender: staff.gender,
        qr_code: staff.qr_code,
        status: staff.active ? 'Aktif' : 'Nonaktif',
      }));
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
      const url = URL.createObjectURL(new Blob([bytes.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'data-pegawai.xlsx';
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`${allStaffRows.length} data pegawai berhasil diekspor.`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Data pegawai gagal diekspor.', true);
    }
  }

  async function importStaffFile(file: File) {
    if (!session) return;
    setBusy(true);
    try {
      const rows: StaffExtra[] = [];
      if (/\.csv$/i.test(file.name) || file.type.includes('csv')) {
        const text = await file.text();
        text.split(/\r?\n/).slice(1).forEach((line) => {
          const columns = line.split(',').map((value) => value.trim().replace(/^"|"$/g, ''));
          if (columns.some(Boolean)) rows.push({
            id: `staff-local-${Date.now()}-${rows.length}`,
            name: columns[0] ?? '',
            position: columns[1] ?? '',
            gender: columns[2] ?? '',
            phone: numericDigits(columns[3] ?? ''),
            qr_code: columns[4] ?? '',
            nip: '',
            is_local: true,
          });
        });
      } else {
        const ExcelJS = await loadExcelJS();
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(await file.arrayBuffer());
        const sheet = workbook.worksheets[0];
        sheet.eachRow((row, rowNumber) => {
          if (rowNumber === 1) return;
          rows.push({
            id: `staff-local-${Date.now()}-${rows.length}`,
            name: String(row.getCell(1).text ?? '').trim(),
            position: String(row.getCell(2).text ?? '').trim(),
            gender: String(row.getCell(3).text ?? '').trim(),
            phone: numericDigits(String(row.getCell(4).text ?? '').trim()),
            qr_code: String(row.getCell(5).text ?? '').trim(),
            nip: '',
            is_local: true,
          });
        });
      }
      const valid = rows.filter((row) => row.name.trim());
      if (!valid.length) throw new Error('File tidak berisi data pegawai.');
      if (!connected) throw new Error('Import pegawai memerlukan koneksi internet. File belum disimpan.');
      const imported: StaffExtra[] = [];
      const failures: string[] = [];
      for (const row of valid) {
        try {
          const result = await request<{ employee: EmployeeRecord }>('/school/employees', session.token, {
            method: 'POST',
            body: {
              name: row.name.trim(),
              position: row.position.trim() || 'Pegawai',
              phone: numericDigits(row.phone) || null,
              employee_code: row.nip.trim() || null,
              qr_code: row.qr_code?.trim() || undefined,
              gender: row.gender || null,
            },
          });
          imported.push({
            id: String(result.employee.id),
            name: result.employee.name,
            position: result.employee.position,
            phone: result.employee.phone ?? '',
            nip: result.employee.employee_code ?? '',
            qr_code: result.employee.qr_code,
          });
        } catch (reason) {
          failures.push(`${row.name}: ${reason instanceof Error ? reason.message : 'gagal disimpan'}`);
        }
      }
      setStaffImportRows(imported);
      if (imported.length) await loadSchoolData(session);
      setMessage(failures.length
        ? `${imported.length} pegawai diimpor; ${failures.length} gagal. ${failures.join(' ')}`
        : `${imported.length} pegawai berhasil diimpor.`, failures.length > 0);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Import pegawai gagal dibaca.', true);
    } finally {
      setBusy(false);
    }
  }

  async function persistAccountUsersCache(schoolId: string | number, nextUsers: Record<string, unknown>[]) {
    const db = await database(schoolId);
    await db.put('accountUsers', nextUsers, 'users');
  }

  async function queueAccountChange(change: PendingAccountChange, nextUsers: Record<string, unknown>[]) {
    const db = await database(change.school_id);
    const transaction = db.transaction(['accountUsers', 'pendingAccountChanges'], 'readwrite');
    await Promise.all([
      transaction.objectStore('accountUsers').put(nextUsers, 'users'),
      transaction.objectStore('pendingAccountChanges').add(change),
    ]);
    await transaction.done;
  }

  function updateCachedCurrentUser(
    userId: string,
    changes: Partial<Pick<AccountUserUpdate, 'display_name' | 'username' | 'whatsapp_phone' | 'profile_photo_data'>>,
  ) {
    if (!session || String(session.user.id) !== userId) return true;
    const nextSession: SchoolSession = {
      ...session,
      user: {
        ...session.user,
        ...(changes.username === undefined ? {} : { username: changes.username }),
        ...(changes.display_name === undefined ? {} : { display_name: changes.display_name }),
        ...(changes.whatsapp_phone === undefined ? {} : { whatsapp_phone: changes.whatsapp_phone }),
        ...(!Object.hasOwn(changes, 'profile_photo_data')
          ? {}
          : { profile_photo_data: changes.profile_photo_data ?? null }),
      },
    };
    setSession(nextSession);
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(nextSession));
      return true;
    } catch (reason) {
      console.error('Profil sesi pengguna diperbarui tetapi tidak dapat disimpan di perangkat.', reason);
      setMessage('Data pengguna tersimpan, tetapi profil sesi tidak dapat disimpan di perangkat. Periksa penyimpanan perangkat.', true);
      return false;
    }
  }

  async function moveEmployeeToTrash(user: Record<string, unknown>, confirmed = false): Promise<string | null> {
    if (!session || user.id == null) return 'Sesi pengguna tidak tersedia.';
    if (!confirmed && !await requestConfirmation({
      title: 'Hapus pengguna',
      message: `Data ${String(user.display_name ?? user.username ?? 'pengguna')} akan dipindahkan ke Kotak Sampah dan dapat dipulihkan selama 30 hari.`,
      confirmLabel: 'Pindahkan ke Kotak Sampah',
    })) return null;
    try {
      if (!connected) throw new Error('Penghapusan pengguna memerlukan koneksi internet. Data belum diubah.');
      const userId = String(user.id);
      const schoolId = String(session.school.id);
      const db = await database(session.school.id);
      let currentUsers = await db.get('accountUsers', 'users') ?? users;
      const [pendingSettings, queuedScans] = await Promise.all([
        db.getAll('pendingSettings'),
        db.getAll('queue'),
      ]);
      if (pendingSettings.some((operation) =>
        operation.kind === 'staff-schedule' && operation.user_id === userId)) {
        await syncPendingSettings();
        const remainingSettings = await db.getAll('pendingSettings');
        if (remainingSettings.some((operation) =>
          operation.kind === 'staff-schedule' && operation.user_id === userId)) {
          throw new Error('Jadwal pegawai masih menunggu sinkronisasi. Coba lagi setelah sinkron.');
        }
      }
      if (queuedScans.some((scan) =>
        scan.person_type === 'employee' && String(scan.id_peserta) === userId && scan.status_sync === 'pending')) {
        throw new Error('Absensi pegawai masih menunggu sinkronisasi. Sinkronkan antrean sebelum menghapus pegawai.');
      }
      const queuedChanges = await db.getAll('pendingAccountChanges');
      if (queuedChanges.some((change) => change.user_id === userId && change.school_id === schoolId)) {
        await syncPendingAccountChanges();
        const remainingChanges = await db.getAll('pendingAccountChanges');
        if (remainingChanges.some((change) => change.user_id === userId && change.school_id === schoolId)) {
          throw new Error('Perubahan sebelumnya masih menunggu sinkronisasi. Coba lagi setelah koneksi stabil.');
        }
        currentUsers = await db.get('accountUsers', 'users') ?? currentUsers;
      }
      await request(`/school/users/${encodeURIComponent(userId)}`, session.token, { method: 'DELETE' });
      const nextUsers = currentUsers.filter((item) => String(item.id) !== userId);
      setUsers(nextUsers);
      setScannableEmployees((current) => current.filter((employee) => String(employee.id) !== userId));
      setPendingAccountUserIds((current) => {
        const next = new Set(current);
        next.delete(userId);
        return next;
      });
      setSelectedAccountUserIds((current) => {
        const next = new Set(current);
        next.delete(userId);
        return next;
      });
      let cacheWarning = '';
      try {
        const transaction = db.transaction(['accountUsers', 'employees'], 'readwrite');
        await Promise.all([
          transaction.objectStore('accountUsers').put(nextUsers, 'users'),
          transaction.objectStore('employees').delete(userId),
        ]);
        await transaction.done;
      } catch (reason) {
        console.error('Pengguna masuk Kotak Sampah, tetapi cache perangkat gagal diperbarui.', reason);
        cacheWarning = ' Cache perangkat belum diperbarui.';
      }
      try {
        appendActivityLog(schoolId, {
          actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
          action: 'Hapus pengguna ke Kotak Sampah',
          target: String(user.display_name ?? user.username ?? userId),
        });
      } catch (reason) {
        console.error('Pengguna masuk Kotak Sampah, tetapi log aktivitas lokal gagal disimpan.', reason);
        cacheWarning += ' Log aktivitas lokal gagal disimpan.';
      }
      setMessage(`Pengguna berhasil dipindahkan ke Kotak Sampah.${cacheWarning}`, Boolean(cacheWarning));
      return null;
    } catch (reason) {
      const errorMessage = reason instanceof Error ? reason.message : 'Pengguna gagal dipindahkan ke Kotak Sampah.';
      setMessage(errorMessage, true);
      return errorMessage;
    }
  }

  async function moveStaffToTrash(staff: { id: string; name: string }, confirmed = false): Promise<string | null> {
    if (!session) return 'Sesi pengguna tidak tersedia.';
    if (!confirmed && !await requestConfirmation({
      title: 'Hapus pegawai',
      message: `Data ${formatDisplayName(staff.name)} akan dipindahkan ke Kotak Sampah dan dapat dipulihkan selama 30 hari.`,
      confirmLabel: 'Pindahkan ke Kotak Sampah',
    })) return null;
    try {
      if (!connected) throw new Error('Penghapusan pegawai memerlukan koneksi internet. Data belum diubah.');
      const employeeId = String(staff.id);
      const db = await database(session.school.id);
      const [pendingSettings, queuedScans] = await Promise.all([
        db.getAll('pendingSettings'),
        db.getAll('queue'),
      ]);
      if (pendingSettings.some((operation) =>
        operation.kind === 'staff-schedule' && operation.user_id === employeeId)) {
        await syncPendingSettings();
        const remainingSettings = await db.getAll('pendingSettings');
        if (remainingSettings.some((operation) =>
          operation.kind === 'staff-schedule' && operation.user_id === employeeId)) {
          throw new Error('Jadwal pegawai masih menunggu sinkronisasi. Coba lagi setelah sinkron.');
        }
      }
      if (queuedScans.some((scan) =>
        scan.person_type === 'employee' && String(scan.id_peserta) === employeeId && scan.status_sync === 'pending')) {
        throw new Error('Absensi pegawai masih menunggu sinkronisasi. Sinkronkan antrean sebelum menghapus pegawai.');
      }
      await request(`/school/employees/${encodeURIComponent(employeeId)}`, session.token, { method: 'DELETE' });
      setStaffRecords((current) => current.filter((employee) => employee.id !== employeeId));
      setScannableEmployees((current) => current.filter((employee) => employee.id !== employeeId));
      const transaction = db.transaction(['employees', 'staffRoster'], 'readwrite');
      await Promise.all([
        transaction.objectStore('employees').delete(employeeId),
        transaction.objectStore('staffRoster').delete(employeeId),
      ]);
      await transaction.done;
      appendActivityLog(String(session.school.id), {
        actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
        action: 'Hapus pegawai ke Kotak Sampah',
        target: formatDisplayName(staff.name),
      });
      setMessage('Pegawai berhasil dipindahkan ke Kotak Sampah.');
      return null;
    } catch (reason) {
      const errorMessage = reason instanceof Error ? reason.message : 'Pegawai gagal dipindahkan ke Kotak Sampah.';
      setMessage(errorMessage, true);
      return errorMessage;
    }
  }

  function openNewAccountUser() {
    setGeneratedResetPassword('');
    setShowAccountPassword(false);
    setAccountPhotoLoading(false);
    setAccountUserForm({
      id: '',
      display_name: '',
      username: '',
      whatsapp_phone: '',
      role_id: '',
      is_active: true,
      password: '',
      profile_photo_data: null,
      profile_photo_changed: false,
    });
    setAccountUserModalOpen(true);
  }

  async function openEditAccountUser(user: Record<string, unknown>) {
    const userId = String(user.id ?? '');
    setGeneratedResetPassword('');
    setShowAccountPassword(false);
    setAccountUserForm({
      id: userId,
      display_name: String(user.display_name ?? ''),
      username: String(user.username ?? ''),
      whatsapp_phone: String(user.whatsapp_phone ?? ''),
      role_id: String(user.role_id ?? ''),
      is_active: Number(user.is_active) === 1,
      password: '',
      profile_photo_data: null,
      profile_photo_changed: false,
    });
    setAccountUserModalOpen(true);
    setAccountPhotoLoading(connected);
    if (!connected || !session) return;
    try {
      const photo = await request<{ profile_photo_data?: string | null }>(
        `/school/users/${encodeURIComponent(userId)}/profile-photo`,
        session.token,
      );
      setAccountUserForm((current) => current.id === userId && !current.profile_photo_changed
        ? { ...current, profile_photo_data: photo.profile_photo_data ?? null }
        : current);
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
      } else {
        setMessage(reason instanceof Error ? reason.message : 'Foto profil pengguna gagal dimuat.', true);
      }
    } finally {
      setAccountPhotoLoading(false);
    }
  }

  function closeAccountUserModal() {
    setAccountUserModalOpen(false);
    setGeneratedResetPassword('');
    setShowAccountPassword(false);
    setAccountPhotoLoading(false);
    setAccountUserForm({
      id: '',
      display_name: '',
      username: '',
      whatsapp_phone: '',
      role_id: '',
      is_active: true,
      password: '',
      profile_photo_data: null,
      profile_photo_changed: false,
    });
  }

  async function queueAccountUserUpdate(
    accountUserId: string,
    payload: AccountUserUpdate,
    role: Record<string, unknown>,
  ) {
    if (!session) throw new Error('Sesi sekolah tidak tersedia.');
    const currentUser = users.find((item) => String(item.id) === accountUserId);
    if (!currentUser) throw new Error('Pengguna tidak tersedia di daftar lokal. Muat ulang data sebelum mengedit.');
    const localUser = {
      ...currentUser,
      ...payload,
      role_name: String(role.role_name ?? role.name ?? ''),
    };
    const nextUsers = users.map((item) =>
      String(item.id) === accountUserId ? localUser : item);
    await queueAccountChange({
      id: createSettingsRevision(),
      school_id: String(session.school.id),
      user_id: accountUserId,
      created_at: new Date().toISOString(),
      kind: 'update',
      payload,
    }, nextUsers);
    setUsers(nextUsers);
    setPendingAccountUserIds((current) => new Set(current).add(accountUserId));
    if (updateCachedCurrentUser(accountUserId, payload)) {
      setMessage('Perubahan pengguna disimpan di perangkat dan menunggu sinkronisasi.');
    }
  }

  async function saveAccountUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    if (!accountUserForm.id && !connected) {
      setMessage('Tambah pengguna memerlukan koneksi internet agar password tidak disimpan sebagai operasi pending.', true);
      return;
    }
    const role = roles.find((item) => String(item.id) === accountUserForm.role_id);
    if (!role) {
      setMessage('Pilih role pengguna yang valid.', true);
      return;
    }
    const normalizedUsername = accountUserForm.username.trim().toLocaleLowerCase('id');
    const duplicateUsername = users.find((user) =>
      String(user.id) !== accountUserForm.id &&
      String(user.username ?? '').trim().toLocaleLowerCase('id') === normalizedUsername);
    if (duplicateUsername) {
      setMessage(`Username ${accountUserForm.username.trim()} sudah digunakan oleh pengguna lain.`, true);
      return;
    }
    const payload: AccountUserUpdate = {
      display_name: accountUserForm.display_name.trim(),
      username: accountUserForm.username.trim(),
      whatsapp_phone: accountUserForm.whatsapp_phone.trim(),
      role_id: accountUserForm.role_id,
      is_active: accountUserForm.is_active,
      ...(accountUserForm.profile_photo_changed
        ? { profile_photo_data: accountUserForm.profile_photo_data }
        : {}),
    };
    setBusy(true);
    try {
      if (accountUserForm.id) {
        const accountUserId = accountUserForm.id;
        if (!connected) {
          await queueAccountUserUpdate(accountUserId, payload, role);
        } else {
          const db = await database(session.school.id);
          let currentUsers = await db.get('accountUsers', 'users') ?? users;
          const queuedChanges = await db.getAll('pendingAccountChanges');
          if (queuedChanges.some((change) => change.user_id === accountUserId && change.school_id === String(session.school.id))) {
            await syncPendingAccountChanges();
            const remainingChanges = await db.getAll('pendingAccountChanges');
            if (remainingChanges.some((change) => change.user_id === accountUserId && change.school_id === String(session.school.id))) {
              throw new Error('Perubahan sebelumnya masih menunggu sinkronisasi. Coba lagi setelah koneksi stabil.');
            }
            currentUsers = await db.get('accountUsers', 'users') ?? currentUsers;
          }
          const result = await request<{ user?: Record<string, unknown> }>(
            `/school/users/${accountUserId}`,
            session.token,
            { method: 'PATCH', body: payload },
          ).catch(async (reason: unknown) => {
            if (!isNetworkUnavailableError(reason)) throw reason;
            setOfflineMode(true);
            await queueAccountUserUpdate(accountUserId, payload, role);
            return null;
          });
          if (result) {
            const savedUser = result.user;
            if (!savedUser) throw new Error('Backend tidak mengembalikan data pengguna yang berhasil diperbarui.');
            const updatedUsers = currentUsers.map((item) =>
              String(item.id) === accountUserId ? savedUser : item);
            setUsers(updatedUsers);
            let cacheFailed = false;
            try {
              await persistAccountUsersCache(session.school.id, updatedUsers);
            } catch (reason) {
              console.error('Pengguna diperbarui di server tetapi cache perangkat gagal diperbarui.', reason);
              cacheFailed = true;
            }
            const sessionCached = updateCachedCurrentUser(accountUserId, payload);
            if (cacheFailed) {
              setMessage('Data pengguna tersimpan di server, tetapi cache perangkat gagal diperbarui.', true);
            } else if (sessionCached) {
              setMessage('Data pengguna berhasil diperbarui.');
            }
          }
        }
      } else {
        const result = await request<{ user?: Record<string, unknown> }>('/school/users', session.token, {
          method: 'POST',
          body: {
            ...payload,
            classroom_id: session.user.classroom_id ?? null,
            password: accountUserForm.password,
            profile_photo_data: accountUserForm.profile_photo_data,
          },
        });
        const createdUser = result.user;
        if (!createdUser) throw new Error('Backend tidak mengembalikan data pengguna yang berhasil dibuat.');
        const nextUsers = [...users, createdUser];
        setUsers(nextUsers);
        setAccountTablePage(Math.max(1, Math.ceil((users.length + 1) / TABLE_PAGE_SIZE)));
        try {
          await persistAccountUsersCache(session.school.id, nextUsers);
          setMessage('Pengguna berhasil ditambahkan.');
        } catch (reason) {
          console.error('Pengguna dibuat di server tetapi cache perangkat gagal diperbarui.', reason);
          setMessage('Pengguna berhasil dibuat di server, tetapi cache perangkat gagal diperbarui.', true);
        }

      }
      closeAccountUserModal();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Data pengguna gagal disimpan.', true);
    } finally {
      setBusy(false);
    }
  }

  async function resetAccountUserPassword() {
    if (!session || !accountUserForm.id || !connected) return;
    if (!await requestConfirmation({
      title: 'Reset password pengguna',
      message: `Buat password acak baru untuk ${accountUserForm.username}? Password lama akan langsung tidak berlaku dan password baru hanya ditampilkan sekali.`,
      confirmLabel: 'Reset password',
    })) return;
    setBusy(true);
    setGeneratedResetPassword('');
    try {
      const result = await request<{ temporary_password?: string; message?: string }>(
        `/school/users/${encodeURIComponent(accountUserForm.id)}/reset-password`,
        session.token,
        { method: 'POST' },
      );
      if (!result.temporary_password) {
        throw new Error('Backend tidak mengembalikan password sementara.');
      }
      setGeneratedResetPassword(result.temporary_password);
      try {
        appendActivityLog(String(session.school.id), {
          actor: String(session.user.display_name ?? session.user.username ?? 'Pengguna'),
          action: 'Reset password pengguna',
          target: accountUserForm.username,
        });
      } catch (reason) {
        console.error('Password pengguna direset, tetapi log aktivitas lokal gagal disimpan.', reason);
        setMessage('Password berhasil direset dan ditampilkan sekali, tetapi log aktivitas lokal gagal disimpan.', true);
        return;
      }
      setMessage(result.message ?? 'Password berhasil direset. Salin password dan sampaikan dengan aman.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Password pengguna gagal direset.', true);
    } finally {
      setBusy(false);
    }
  }

  function updateWeeklySchedule(weekday: number, updates: Partial<WeeklySchedule>) {
    setOperationalForm((current) => {
      const schedules = weekDays.map((_name, day) => {
        const existing = current.weekly_schedules.find((item) => Number(item.weekday) === day);
        return existing ? {
          ...existing,
          weekday: day,
          is_working_day: Boolean(Number(existing.is_working_day)),
        } : {
          weekday: day,
          is_working_day: day >= 1 && day <= 5,
          check_in_deadline: current.check_in_deadline,
          lateness_tolerance_minutes: current.lateness_tolerance_minutes,
          check_out_start: current.check_out_start,
        };
      });
      return {
        ...current,
        weekly_schedules: schedules.map((schedule) => schedule.weekday === weekday
          ? { ...schedule, ...updates }
          : schedule),
      };
    });
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    try {
      const weeklySchedules = weekDays.map((_name, weekday) => {
        const schedule = operationalForm.weekly_schedules.find(
          (item) => Number(item.weekday) === weekday,
        );
        return {
          weekday,
          is_working_day: schedule
            ? Boolean(Number(schedule.is_working_day))
            : weekday >= 1 && weekday <= 5,
          check_in_deadline: schedule?.check_in_deadline ?? operationalForm.check_in_deadline,
          lateness_tolerance_minutes: Number(schedule?.lateness_tolerance_minutes ??
            operationalForm.lateness_tolerance_minutes),
          check_out_start: schedule?.check_out_start ?? operationalForm.check_out_start,
        };
      });
      const nextSettings: OperationalSettings = {
        ...operationalForm,
        weekly_schedules: weeklySchedules,
        participant_overrides: settings.participant_overrides,
      };
      const operation: PendingSettingsOperation = {
        id: 'operational',
        revision: createSettingsRevision(),
        kind: 'operational',
        academic_year_label: activeAcademicYear,
        payload: nextSettings,
      };
      await persistPendingSettings(operation, nextSettings);
      const offlineMessage = scannerPinForm
        ? 'Pengaturan operasional tersimpan di perangkat dan akan disinkronkan saat online. PIN scanner tidak disimpan offline; simpan kembali saat online.'
        : 'Pengaturan tersimpan di perangkat dan akan disinkronkan saat online.';
      if (!online || offlineMode) {
        setOfflineMode(true);
        setMessage(offlineMessage);
        return;
      }

      try {
        await syncPendingSettings();
      } catch (reason) {
        if (!isNetworkUnavailableError(reason)) {
          setMessage(
            `Pengaturan tersimpan di perangkat, tetapi belum tersinkron: ${reason instanceof Error ? reason.message : 'server menolak perubahan.'}`,
            true,
          );
          return;
        }
        setOfflineMode(true);
        setMessage(offlineMessage);
        return;
      }

      const db = await database(session.school.id);
      let pending = await db.get('pendingSettings', operation.id);
      if (pending?.revision === operation.revision && online && !offlineMode) {
        await syncPendingSettings();
        pending = await db.get('pendingSettings', operation.id);
      }
      if (pending?.revision === operation.revision) {
        setMessage(offlineMessage);
        return;
      }
      if (!scannerPinForm) {
        setMessage('Pengaturan operasional berhasil disimpan dan disinkronkan.');
        return;
      }

      const result = await request<unknown>('/school/settings', session.token, {
        method: 'PUT',
        body: { ...nextSettings, scanner_pin: scannerPinForm },
      });
      const finalSettings: OperationalSettings = {
        ...nextSettings,
        ...((result as { settings?: Partial<OperationalSettings> }).settings ?? {}),
        participant_overrides: nextSettings.participant_overrides,
        scanner_pin_configured: true,
      };
      await db.put('settings', finalSettings, 'operational');
      setSettings(finalSettings);
      setOperationalForm(finalSettings);
      setScannerPinForm('');
      setMessage('Pengaturan operasional dan PIN scanner berhasil disimpan.');
    } catch (reason) {
      if (isNetworkUnavailableError(reason)) {
        setOfflineMode(true);
        setMessage('Pengaturan operasional tersimpan. Perubahan PIN scanner belum berhasil disimpan dan harus dicoba saat online.');
        return;
      }
      setMessage(reason instanceof Error ? reason.message : 'Pengaturan gagal disimpan.', true);
    }
  }

  function requestScannerMenu(target: ScannerMenuTarget = 'dashboard') {
    setScannerMenuTarget(target);
    setScannerMenuPin('');
    setScannerMenuOpen(true);
  }

  function availableCustomAttendanceEvents(): CustomAttendanceEvent[] {
    const today = schoolDateAt(new Date(), settings.timezone || 'Asia/Jakarta');
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
    return customAttendanceEvents.filter((item) =>
      item.active &&
      item.startDate <= today &&
      item.endDate >= today &&
      item.weekdays.includes(weekday),
    );
  }

  function requestAttendanceModeChange() {
    const target = scannerAttendanceMode === 'regular' ? 'event' : 'regular';
    const eventOptions = availableCustomAttendanceEvents();
    setAttendanceModeTarget(target);
    setAttendanceEventSelection(
      eventOptions.some((item) => item.id === attendanceEventId)
        ? attendanceEventId
        : eventOptions[0]?.id ?? '',
    );
    setScannerMenuTarget('attendance-mode');
    setScannerMenuPin('');
    setError('');
    setScannerMenuOpen(true);
  }

  function continueToScannerMenuTarget(target: ScannerMenuTarget) {
    setScannerMenuOpen(false);
    setScannerMenuPin('');
    if (target === 'manual-attendance') {
      if (scannerAttendanceMode === 'event') setManualAttendanceTarget('participant');
      setManualClassroomId('');
      setManualParticipantId('');
      setManualAttendanceOpen(true);
    } else if (target === 'reset-history') {
      setError('');
      setNotice('');
      void resetLocalHistory();
    } else if (target === 'attendance-mode') {
      setScannerAttendanceMode(attendanceModeTarget);
      if (attendanceModeTarget === 'event') setAttendanceEventId(attendanceEventSelection);
      setError('');
      setNotice('');
    } else {
      setPage(target);
    }
    setError('');
    setNotice('');
  }

  async function unlockScannerMenu(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !scannerMenuTarget) return;
    const target = scannerMenuTarget;
    if (!connected) {
      if (target === 'attendance-mode') {
        setError('Koneksi internet diperlukan untuk memverifikasi PIN dan mengganti mode absensi.');
        return;
      }
      setOfflineMode(true);
      continueToScannerMenuTarget(target);
      return;
    }
    if (target === 'attendance-mode' &&
        attendanceModeTarget === 'event' &&
        !availableCustomAttendanceEvents().some((item) => item.id === attendanceEventSelection)) {
      setError('Tidak ada event aktif pada jadwal hari ini. Atur event terlebih dahulu di Pengaturan > Custom Jadwal.');
      return;
    }
    setScannerUnlockBusy(true);
    try {
      await request('/school/settings/scanner-pin/verify', session.token, {
        method: 'POST',
        body: { pin: scannerMenuPin },
      });
      continueToScannerMenuTarget(target);
    } catch (reason) {
      if (target === 'attendance-mode' && isNetworkUnavailableError(reason)) {
        setError('PIN tidak dapat diverifikasi tanpa koneksi internet. Mode absensi tidak berubah.');
      } else if (markOfflineIfNeeded(reason)) {
        continueToScannerMenuTarget(target);
      } else {
        setError(reason instanceof Error ? reason.message : 'PIN scanner tidak benar.');
      }
    } finally {
      setScannerUnlockBusy(false);
    }
  }

  async function submitManualAttendance() {
    if (manualAttendanceBusy) return;
    if (manualAttendanceTarget === 'employee') {
      const employee = staffRecords.find((staff) => staff.id === manualParticipantId);
      if (!employee?.qr_code.trim()) {
        setError(employee ? 'QR/Barcode pegawai belum diisi.' : 'Pilih pegawai terlebih dahulu.');
        return;
      }
      setManualAttendanceBusy(true);
      try {
        const saved = await handleScan(employee.qr_code, 'MANUAL_INPUT');
        if (saved) {
          setManualAttendanceOpen(false);
          setManualClassroomId('');
          setManualParticipantId('');
          setManualAttendanceTarget('participant');
          setPage('scanner');
        }
      } finally {
        setManualAttendanceBusy(false);
      }
      return;
    }
    const participant = participants.find((item) =>
      String(item.id) === manualParticipantId && item.classroom_id === manualClassroomId,
    );
    if (!participant) {
      setError('Pilih kelas dan nama peserta terlebih dahulu.');
      return;
    }
    setManualAttendanceBusy(true);
    try {
      const saved = await handleScan(participant.qr_code || participant.participant_code, 'MANUAL_INPUT');
      if (saved) {
        setAttendanceSessionMode('auto');
        setManualAttendanceOpen(false);
        setManualClassroomId('');
        setManualParticipantId('');
        setManualAttendanceTarget('participant');
        setPage('scanner');
      }
    } finally {
      setManualAttendanceBusy(false);
    }
  }

  async function selectSchoolLogo(file: File) {
    if (file.size > 1024 * 1024) {
      setMessage('Ukuran logo maksimal 1 MB.', true);
      return;
    }
    const extension = file.name.split('.').pop()?.toLowerCase();
    const mimeType = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
      ? file.type
      : extension === 'png'
        ? 'image/png'
        : extension === 'jpg' || extension === 'jpeg'
          ? 'image/jpeg'
          : extension === 'webp'
            ? 'image/webp'
            : '';
    if (!mimeType) {
      setMessage('Pilih logo PNG, JPG, atau WebP.', true);
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string'
          ? resolve(reader.result)
          : reject(new Error('File logo tidak dapat dibaca.'));
        reader.onerror = () => reject(reader.error ?? new Error('File logo tidak dapat dibaca.'));
        reader.readAsDataURL(file);
      });
      const separator = dataUrl.indexOf(',');
      if (separator < 0) throw new Error('Format file logo tidak valid.');
      setSchoolLogoUpload(`data:${mimeType};base64,${dataUrl.slice(separator + 1)}`);
      setMessage('Pratinjau logo siap. Simpan identitas sekolah untuk menerapkan perubahan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'File logo gagal dibaca.', true);
    }
  }

  async function saveSchoolBranding(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setSchoolBrandingBusy(true);
    try {
      const result = await request<{ branding: SchoolBranding }>('/school/branding', session.token, {
        method: 'PUT',
        body: {
          application_name: schoolBrandingName.trim(),
          theme: schoolBranding?.theme ?? 'current',
          ...(schoolLogoUpload ? { logo_data_url: schoolLogoUpload } : {}),
        },
      });
      const db = await database(session.school.id);
      await db.put('branding', result.branding, 'school');
      setSchoolBranding(result.branding);
      setSchoolBrandingName(result.branding.application_name);
      setCardBackText(result.branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
      setCardDesign(normalizeStudentCardDesign(result.branding.card_design));
      setSchoolLogoUpload('');
      const identityExtra = {
        ...schoolIdentityExtra,
        npsn: numericDigits(schoolIdentityExtra.npsn),
        contact: numericDigits(schoolIdentityExtra.contact),
      };
      setSchoolIdentityExtra(identityExtra);
      localStorage.setItem(`${SCHOOL_IDENTITY_EXTRA_KEY_PREFIX}:${session.school.id}`, JSON.stringify(identityExtra));
      setMessage('Nama aplikasi dan logo sekolah berhasil disimpan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Identitas sekolah gagal disimpan.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function saveCardDesign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setSchoolBrandingBusy(true);
    try {
      const result = await request<{ branding: SchoolBranding }>('/school/branding', session.token, {
        method: 'PUT',
        body: {
          application_name: schoolBrandingName.trim() || session.school.name,
          theme: schoolBranding?.theme ?? 'current',
          card_back_text: cardBackText,
          card_design: cardDesignWithHeader,
        },
      });
      const db = await database(session.school.id);
      await db.put('branding', result.branding, 'school');
      setSchoolBranding(result.branding);
      setCardBackText(result.branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
      setCardDesign(normalizeStudentCardDesign(result.branding.card_design));
      setMessage('Desain kartu siswa berhasil disimpan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Desain kartu siswa gagal disimpan.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function saveEmployeeCardDesign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setSchoolBrandingBusy(true);
    try {
      const result = await request<{ branding: SchoolBranding }>('/school/branding', session.token, {
        method: 'PUT',
        body: {
          application_name: schoolBrandingName.trim() || session.school.name,
          theme: schoolBranding?.theme ?? 'current',
          card_back_text: cardBackText,
          card_design: cardDesignWithHeader,
        },
      });
      const db = await database(session.school.id);
      await db.put('branding', result.branding, 'school');
      setSchoolBranding(result.branding);
      setCardDesign(normalizeStudentCardDesign(result.branding.card_design));
      setMessage('Desain kartu pegawai berhasil disimpan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Desain kartu pegawai gagal disimpan.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function saveCardHeader(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setSchoolBrandingBusy(true);
    try {
      const result = await request<{ branding: SchoolBranding }>('/school/branding', session.token, {
        method: 'PUT',
        body: {
          application_name: schoolBrandingName.trim() || session.school.name,
          theme: schoolBranding?.theme ?? 'current',
          card_back_text: cardBackText,
          card_design: cardDesignWithHeader,
        },
      });
      const db = await database(session.school.id);
      await db.put('branding', result.branding, 'school');
      setSchoolBranding(result.branding);
      setCardDesign(normalizeStudentCardDesign(result.branding.card_design));
      setMessage('Desain kop kartu berhasil disimpan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Desain kop kartu gagal disimpan.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function updateSchoolTheme(theme: SchoolTheme) {
    if (!session) return;
    setSchoolBrandingBusy(true);
    try {
      const result = await request<{ branding: SchoolBranding }>('/school/branding', session.token, {
        method: 'PUT',
        body: {
          application_name: schoolBrandingName.trim() || session.school.name,
          theme,
          ...(schoolLogoUpload ? { logo_data_url: schoolLogoUpload } : {}),
        },
      });
      const db = await database(session.school.id);
      await db.put('branding', result.branding, 'school');
      setSchoolBranding(result.branding);
      setCardBackText(result.branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
      setCardDesign(normalizeStudentCardDesign(result.branding.card_design));
      setSchoolLogoUpload('');
      setMessage('Tema warna scanner berhasil disimpan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Tema warna scanner gagal disimpan.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function downloadSchoolBackup() {
    if (!session) return;
    setSchoolBackupBusy(true);
    try {
      const response = await fetchApi(`${API_BASE}/school/backup/export`, {
        headers: { authorization: `Bearer ${session.token}` },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: string | { message?: string } };
        const message = typeof payload.error === 'string' ? payload.error : payload.error?.message;
        throw new Error(message || `Unduhan gagal (${response.status}).`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `ruang-hadir-school-${session.school.school_code}-backup-${dateInTimeZone(new Date(), settings.timezone)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage('Backup sekolah berhasil diunduh. Simpan file dengan aman; akun dan langganan tidak disertakan.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Backup sekolah gagal diunduh.', true);
    } finally {
      setSchoolBackupBusy(false);
    }
  }

  async function restoreSchoolBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || !schoolRestoreFile || schoolRestoreConfirmation !== 'PULIHKAN') {
      setMessage('Pilih file JSON dan ketik PULIHKAN untuk mengonfirmasi.', true);
      return;
    }
    setSchoolBackupBusy(true);
    try {
      const response = await fetchApi(`${API_BASE}/school/backup/restore`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
        },
        body: await schoolRestoreFile.text(),
      });
      const payload = await response.json().catch(() => ({})) as {
        message?: string;
        error?: string | { message?: string };
      };
      if (!response.ok) {
        const message = typeof payload.error === 'string' ? payload.error : payload.error?.message;
        throw new Error(message || `Restore gagal (${response.status}).`);
      }
      setSchoolRestoreFile(null);
      setSchoolRestoreConfirmation('');
      setMessage(payload.message ?? 'Data sekolah berhasil dipulihkan.');
      try {
        await Promise.all([
          loadSchoolData(session),
          request<{ branding: SchoolBranding }>('/school/branding', session.token)
            .then(async ({ branding }) => {
              const db = await database(session.school.id);
              await db.put('branding', branding, 'school');
              setSchoolBranding(branding);
              setSchoolBrandingName(branding.application_name);
              setCardBackText(branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT);
              setCardDesign(normalizeStudentCardDesign(branding.card_design));
            }),
          request<{ settings: SchoolWhatsappGatewaySettings }>('/school/settings/whatsapp-gateway', session.token)
            .then(({ settings }) => setWhatsappSettings(settings)),
          request<{ settings: GoogleSheetsSettings }>('/school/settings/google-sheets', session.token)
            .then(({ settings }) => setGoogleSheetsSettings(settings)),
        ]);
      } catch (reason) {
        setMessage(
          `Restore berhasil, tetapi sebagian tampilan belum diperbarui: ${reason instanceof Error ? reason.message : 'muat ulang halaman.'}`,
          true,
        );
      }
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Restore sekolah gagal.', true);
    } finally {
      setSchoolBackupBusy(false);
    }
  }

  async function deleteSchoolLogo() {
    if (!session || !await requestConfirmation({
      title: 'Hapus logo sekolah',
      message: 'Hapus logo sekolah dan kembali ke logo bawaan aplikasi?',
      confirmLabel: 'Hapus logo',
    })) return;
    setSchoolBrandingBusy(true);
    try {
      await request('/school/branding/logo', session.token, { method: 'DELETE' });
      if (schoolBranding) {
        const nextBranding = { ...schoolBranding, logo_data_url: null };
        const db = await database(session.school.id);
        await db.put('branding', nextBranding, 'school');
        setSchoolBranding(nextBranding);
      }
      setSchoolLogoUpload('');
      setMessage('Logo sekolah berhasil dihapus.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Logo sekolah gagal dihapus.', true);
    } finally {
      setSchoolBrandingBusy(false);
    }
  }

  async function saveSchoolWhatsappSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setWhatsappBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/school/settings/whatsapp-gateway', session.token, {
        method: 'PUT',
        body: {
          endpoint_url: whatsappSettings.endpoint_url,
          is_enabled: whatsappSettings.is_enabled,
          ...(whatsappToken ? { token: whatsappToken } : {}),
        },
      });
      setWhatsappToken('');
      const current = await request<{ settings: SchoolWhatsappGatewaySettings }>(
        '/school/settings/whatsapp-gateway',
        session.token,
      );
      setWhatsappSettings(current.settings);
      setNotice('Pengaturan WhatsApp gateway sekolah berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Pengaturan WhatsApp sekolah gagal disimpan.');
    } finally {
      setWhatsappBusy(false);
    }
  }

  async function saveGoogleSheetsSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setGoogleSheetsBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ settings: GoogleSheetsSettings }>(
        '/school/settings/google-sheets',
        session.token,
        {
          method: 'PUT',
          body: {
            web_app_url: googleSheetsSettings.web_app_url,
            is_enabled: googleSheetsSettings.is_enabled,
            ...(googleSheetsSecret ? { shared_secret: googleSheetsSecret } : {}),
          },
        },
      );
      setGoogleSheetsSettings(result.settings);
      setGoogleSheetsSecret('');
      setNotice('Sinkronisasi Google Sheets berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Pengaturan Google Sheets gagal disimpan.');
    } finally {
      setGoogleSheetsBusy(false);
    }
  }

  async function resyncGoogleSheetsHistory() {
    if (!session || !await requestConfirmation({
      title: 'Kirim ulang riwayat ke Google Sheets',
      message: 'Backend akan mengirim ulang seluruh riwayat absensi ke Apps Script. Baris dengan ID unik yang sama tidak akan digandakan.',
      confirmLabel: 'Kirim ulang riwayat',
    })) return;
    setGoogleSheetsBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ settings: GoogleSheetsSettings }>(
        '/school/settings/google-sheets/resync',
        session.token,
        { method: 'POST' },
      );
      setGoogleSheetsSettings(result.settings);
      setNotice('Kirim ulang riwayat dijadwalkan. Pantau status sinkronisasi di sini.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Riwayat gagal dijadwalkan untuk dikirim ulang.');
    } finally {
      setGoogleSheetsBusy(false);
    }
  }

  async function resyncGoogleSheetsPermissions() {
    if (!session) return;
    setGoogleSheetsBusy(true);
    setError('');
    setNotice('');
    try {
      const db = await database(session.school.id);
      const pendingPermissions = (await db.getAllFromIndex('queue', 'by-status', 'pending'))
        .filter((record) =>
          record.jenis_absen === 'permission_out' ||
          record.jenis_absen === 'permission_in',
        );
      if (!pendingPermissions.length) {
        setNotice('Tidak ada record izin lokal yang menunggu sinkronisasi.');
        return;
      }
      const syncResult = await syncManager().syncPending();
      if (syncResult.rejected_ids.length) {
        const reasons = syncResult.rejected_details
          ?.map((detail: { id_unik: string; reason: string }) => detail.reason)
          .filter((reason: string, index: number, values: string[]) =>
            values.indexOf(reason) === index);
        const reasonLabels: Record<string, string> = {
          participant_not_found: 'peserta tidak ditemukan',
          invalid_record: 'format record izin tidak valid',
          invalid_id: 'ID izin tidak valid',
          invalid_name: 'nama peserta tidak cocok',
          database_status_constraint: 'status izin ditolak constraint database',
          non_working_day: 'hari ini ditolak sebagai hari non-operasional',
          ER_CHECK_CONSTRAINT_VIOLATED: 'constraint database belum mendukung status izin',
          permission_in_without_permission_out: 'masuk kembali ditolak karena belum ada izin keluar',
          permission_already_returned: 'masuk kembali sudah tercatat untuk izin keluar ini',
        };
        throw new Error(
          `Sebanyak ${syncResult.rejected_ids.length} record izin ditolak server.${
            reasons?.length
              ? ` Alasan: ${reasons.map((reason: string) => reasonLabels[reason] ?? reason).join(', ')}`
              : ''
          } Periksa record peserta dan URL Google Sheets.`,
        );
      }
      const sentCount = pendingPermissions.filter((record) =>
        syncResult.accepted_ids.includes(record.id_unik),
      ).length;
      if (!sentCount) {
        throw new Error('Record izin lokal belum diterima server. Coba sinkronkan kembali saat koneksi stabil.');
      }
      const result = await request<{ sent_count: number; message: string }>(
        '/school/settings/google-sheets/resync-permissions',
        session.token,
        { method: 'POST' },
      );
      setNotice(`${sentCount} record izin dikirim ke server. ${result.message}`);
      setGoogleSheetsSettings((current) => ({
        ...current,
        permission_record_count: result.sent_count,
        sync_error: null,
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Record izin gagal dikirim ke Google Sheets.');
    } finally {
      setGoogleSheetsBusy(false);
    }
  }

  async function testSchoolWhatsappGateway() {
    if (!session) return;
    setWhatsappTestBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ log: Pick<SchoolWhatsappGatewaySettings, 'last_test_at' | 'last_test_status' | 'last_test_message'> }>(
        '/school/settings/whatsapp-gateway/test',
        session.token,
        { method: 'POST', body: { phone: `+62${whatsappTestPhone}` } },
      );
      setWhatsappSettings((current) => ({ ...current, ...result.log }));
      if (result.log.last_test_status === 'success') setNotice('Gateway mengonfirmasi pesan tes terkirim.');
      else if (result.log.last_test_status === 'accepted') setNotice(result.log.last_test_message ?? 'Gateway menerima permintaan, tetapi pengiriman belum terkonfirmasi.');
      else setError(result.log.last_test_message ?? 'Tes WA gateway sekolah gagal.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Tes WA gateway sekolah gagal.');
    } finally {
      setWhatsappTestBusy(false);
    }
  }

  async function retryFailedLateAttendanceNotifications() {
    if (!session) return;
    setWhatsappTestBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ requeued: number; message: string }>(
        '/school/settings/whatsapp-gateway/retry-failed',
        session.token,
        { method: 'POST' },
      );
      const latest = await request<{ settings: SchoolWhatsappGatewaySettings }>(
        '/school/settings/whatsapp-gateway',
        session.token,
      );
      setWhatsappSettings((current) => ({
        ...latest.settings,
        endpoint_url: latest.settings.endpoint_url || DEFAULT_WHATSAPP_GATEWAY_URL,
        late_notifications: latest.settings.late_notifications ?? current.late_notifications,
      }));
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Notifikasi gagal tidak dapat dijadwalkan ulang.');
    } finally {
      setWhatsappTestBusy(false);
    }
  }

  async function startBillingPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setBillingBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{
        order_id: string;
        checkout_url: string | null;
        qris_image_data_url?: string;
      }>('/school/billing/orders', session.token, {
        method: 'POST',
        body: {
          provider: billingProvider,
          plan: billingPlan,
          email: billingEmail.trim(),
          ...(billingProvider === 'duitku' ? { payment_method: paymentMethod } : {}),
        },
      });
      if (billingProvider === 'qris') {
        if (!result.qris_image_data_url) throw new Error('QRIS pembayaran tidak tersedia.');
        setQrisPayment({ order_id: result.order_id, image_data_url: result.qris_image_data_url });
        setQrisProofDataUrl('');
        setNotice('Tagihan QRIS dibuat. Scan QRIS dan unggah bukti transfer setelah pembayaran.');
        void loadBillingData();
      } else if (result.checkout_url) {
        window.location.assign(result.checkout_url);
      } else {
        throw new Error('Link pembayaran tidak tersedia.');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Tagihan pembayaran gagal dibuat.');
      setBillingBusy(false);
      return;
    }
    setBillingBusy(false);
  }

  async function submitQrisProof() {
    if (!session || !qrisPayment || !qrisProofDataUrl) return;
    setQrisProofBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ message: string }>(
        `/school/billing/orders/${encodeURIComponent(qrisPayment.order_id)}/qris-proof`,
        session.token,
        { method: 'POST', body: { image_data_url: qrisProofDataUrl } },
      );
      setNotice(result.message);
      setQrisPayment(null);
      setQrisProofDataUrl('');
      await loadBillingData();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Bukti transfer QRIS gagal dikirim.');
    } finally {
      setQrisProofBusy(false);
    }
  }

  async function hideBillingOrder(orderId: string) {
    if (!session || !await requestConfirmation({
      title: 'Hapus tagihan dari riwayat?',
      message: `Tagihan ${orderId} akan dihapus dari daftar riwayat. Catatan transaksi tetap disimpan dan pembayaran yang masih berlangsung tetap dapat diproses.`,
      confirmLabel: 'Hapus dari riwayat',
    })) return;
    setBillingOrderDeleteBusy(orderId);
    setError('');
    setNotice('');
    try {
      await request(`/school/billing/orders/${encodeURIComponent(orderId)}`, session.token, {
        method: 'DELETE',
      });
      setBillingData((current) => current
        ? { ...current, orders: current.orders.filter((order) => order.order_id !== orderId) }
        : current);
      setNotice('Tagihan dihapus dari daftar riwayat.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Tagihan gagal dihapus dari riwayat.');
    } finally {
      setBillingOrderDeleteBusy('');
    }
  }

  async function saveBillingEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session) return;
    setBillingEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ billing_email: string | null; message: string }>(
        '/school/billing/email',
        session.token,
        { method: 'PUT', body: { billing_email: billingEmail.trim() } },
      );
      setBillingEmail(result.billing_email ?? '');
      setBillingData((current) => current
        ? { ...current, billing_email: result.billing_email }
        : current);
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Email tagihan gagal disimpan.');
    } finally {
      setBillingEmailBusy(false);
    }
  }

  async function clearSchoolWhatsappSettings() {
    if (!session || !await requestConfirmation({
      title: 'Hapus konfigurasi gateway',
      message: 'Hapus konfigurasi WhatsApp gateway sekolah ini?',
      confirmLabel: 'Hapus konfigurasi',
    })) return;
    setWhatsappBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/school/settings/whatsapp-gateway', session.token, { method: 'DELETE' });
      setWhatsappSettings({
        endpoint_url: DEFAULT_WHATSAPP_GATEWAY_URL, is_enabled: false, is_configured: false, token_hint: '',
        last_test_at: null, last_test_status: null, last_test_message: null,
      });
      setWhatsappToken('');
      setNotice('Konfigurasi WhatsApp gateway sekolah dihapus.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Konfigurasi WhatsApp sekolah gagal dihapus.');
    } finally {
      setWhatsappBusy(false);
    }
  }

  async function addHoliday(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = [...operationalForm.holidays, holidayForm];
    setOperationalForm((current) => ({ ...current, holidays: next }));
    setHolidayForm({ date: '', name: '' });
  }

  useEffect(() => {
    try { localStorage.setItem('ruang_hadir_sidebar_collapsed', String(sidebarCollapsed)); }
    catch { /* Penyimpanan sidebar bersifat opsional. */ }
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (page === 'settings-identity' || page === 'participants' || page === 'classrooms' || page === 'extracurriculars' || page === 'roles') {
      setMasterMenuOpen(true);
      setSettingsMenuOpen(false);
    } else if (page.startsWith('settings-') || page === 'accounts') {
      setSettingsMenuOpen(true);
      setMasterMenuOpen(false);
    } else {
      setMasterMenuOpen(false);
      setSettingsMenuOpen(false);
    }
  }, [page]);

  useEffect(() => {
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (!session) {
      if (currentUrl !== '/login') window.history.replaceState({ page: 'login' }, '', '/login');
      lastRouteRef.current = { page, authenticated: false };
      return;
    }

    const targetPath = getPathForPage(page) ?? '/beranda';
    const parameters = new URLSearchParams(window.location.search);
    const targetUrl = `${targetPath}${page === 'billing' && parameters.get('billing') === 'return' ? '?billing=return' : ''}`;
    if (currentUrl !== targetUrl) {
      const currentPage = getPageFromLocation(window.location.search, window.location.hash, window.location.pathname);
      const isInAppNavigation = lastRouteRef.current.authenticated
        && page !== lastRouteRef.current.page
        && currentPage === lastRouteRef.current.page;
      window.history[isInAppNavigation ? 'pushState' : 'replaceState']({ page }, '', targetUrl);
    }
    lastRouteRef.current = { page, authenticated: true };
  }, [page, session]);

  useEffect(() => {
    function handlePopState() {
      if (!session) {
        window.history.replaceState({ page: 'login' }, '', '/login');
        return;
      }
      const nextPage = getPageFromLocation(window.location.search, window.location.hash, window.location.pathname);
      if (nextPage) {
        setPage(nextPage);
        return;
      }
      window.history.replaceState({ page: 'dashboard' }, '', '/beranda');
      setPage('dashboard');
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    if ((page === 'accounts' || page === 'roles') && hasPermission(session.user.permissions, 'school.roles.view')) {
      void request<unknown>('/school/roles', session.token)
        .then((result) => {
          if (active) setRoles(unwrapArray(result, 'roles'));
        })
        .catch((reason: unknown) => {
          if (active) setMessage(reason instanceof Error ? reason.message : 'Role gagal dimuat.', true);
        });
    }
    if ((page === 'accounts' || page === 'roles' || page === 'settings-attendance' || page === 'reports' || page === 'extracurriculars') && hasPermission(session.user.permissions, 'school.users.view')) {
      if (page === 'accounts' || page === 'roles') {
        void (async () => {
          const db = await database(session.school.id);
          const [cachedUsers, pendingChanges] = await Promise.all([
            db.get('accountUsers', 'users'),
            db.getAll('pendingAccountChanges'),
          ]);
          const schoolPendingChanges = pendingChanges
            .filter((change) => change.school_id === String(session.school.id))
            .sort((left, right) => left.created_at.localeCompare(right.created_at));
          const applyPendingChanges = (records: Record<string, unknown>[]) => {
            const byId = new Map(records.map((user) => [String(user.id), user]));
            for (const change of schoolPendingChanges) {
              const existing = byId.get(change.user_id);
              if (!existing) continue;
              if (change.kind === 'deactivate') {
                byId.set(change.user_id, { ...existing, is_active: 0 });
              } else if (change.payload) {
                const role = roles.find((item) => String(item.id) === change.payload?.role_id);
                byId.set(change.user_id, {
                  ...existing,
                  ...change.payload,
                  role_name: String(role?.role_name ?? existing.role_name ?? ''),
                });
              }
            }
            return [...byId.values()];
          };
          if (!active) return;
          setUsers(applyPendingChanges(cachedUsers ?? []));
          setPendingAccountUserIds(new Set(schoolPendingChanges.map((change) => change.user_id)));
          if (!online || offlineMode) return;
          try {
            const result = await request<unknown>('/school/users', session.token);
            const serverUsers = unwrapArray<Record<string, unknown>>(result, 'users');
            const visibleUsers = applyPendingChanges(serverUsers);
            await db.put('accountUsers', visibleUsers, 'users');
            if (active) {
              setUsers(visibleUsers);
              setPendingAccountUserIds(new Set(schoolPendingChanges.map((change) => change.user_id)));
            }
          } catch (reason) {
            if (!active) return;
            if (isNetworkUnavailableError(reason)) {
              setOfflineMode(true);
              setMessage('Daftar pengguna dimuat dari cache perangkat. Perubahan akun akan disinkronkan saat koneksi pulih.');
            } else {
              setMessage(reason instanceof Error ? reason.message : 'Daftar pengguna gagal dimuat.', true);
            }
          }
        })().catch((reason: unknown) => {
          if (active) setMessage(reason instanceof Error ? reason.message : 'Cache pengguna gagal dimuat.', true);
        });
      } else {
        void request<unknown>('/school/users', session.token)
          .then((result) => {
            if (active) setUsers(unwrapArray(result, 'users'));
          })
          .catch((reason: unknown) => {
            if (active) setMessage(reason instanceof Error ? reason.message : 'Daftar pengguna gagal dimuat.', true);
          });
      }
    }
    return () => { active = false; };
  }, [page, session?.token, connectivityVersion, online, offlineMode]);

  useEffect(() => {
    if (!session || page !== 'participants') return;
    const query = participantSearch.trim().toLocaleLowerCase('id');
    const classNameById = new Map(classrooms.map((classroom) => [String(classroom.id), classroom.name]));
    const collator = new Intl.Collator('id', { numeric: true, sensitivity: 'base' });
    const filteredRows = participants
      .filter((participant) => !query || [participant.full_name, participant.nisn]
        .some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query)))
      .filter((participant) => !participantClassFilter || participant.classroom_id === participantClassFilter)
      .filter((participant) => !participantGenderFilter || participant.gender === participantGenderFilter)
      .sort((left, right) => {
        const classOrder = collator.compare(
          left.classroom_name ?? classNameById.get(String(left.classroom_id)) ?? '\uffff',
          right.classroom_name ?? classNameById.get(String(right.classroom_id)) ?? '\uffff',
        );
        return classOrder || collator.compare(left.full_name, right.full_name);
      });
    const pageCount = Math.max(1, Math.ceil(filteredRows.length / TABLE_PAGE_SIZE));
    const currentPage = Math.min(participantTablePage, pageCount);
    const visibleRows = filteredRows.slice(
      (currentPage - 1) * TABLE_PAGE_SIZE,
      currentPage * TABLE_PAGE_SIZE,
    );
    const photosById: Record<string, string | null> = {};
    visibleRows.forEach((participant) => {
      photosById[participant.id] = participant.photo_data ?? null;
    });
    const ids = visibleRows
      .filter((participant) => !participant.photo_data && /^[1-9]\d*$/.test(participant.id))
      .map((participant) => participant.id);
    setParticipantPhotoPreviews(photosById);
    if (!online || offlineMode || !ids.length) {
      return;
    }

    let active = true;
    void (async () => {
      const batches = [];
      for (let offset = 0; offset < ids.length; offset += 25) {
        batches.push(ids.slice(offset, offset + 25));
      }
      await Promise.all(batches.map(async (batch) => {
        const photos = unwrapArray<{ id: string; photo_data: string | null }>(await request<unknown>(
          '/school/participants/photos',
          session.token,
          { method: 'POST', body: { ids: batch } },
        ), 'photos');
        if (active) {
          setParticipantPhotoPreviews((current) => {
            const next = { ...current };
            photos.forEach((photo) => { next[photo.id] = photo.photo_data; });
            return next;
          });
        }
      }));
    })().catch((reason: unknown) => {
      if (active) setMessage(reason instanceof Error ? reason.message : 'Foto siswa gagal dimuat.', true);
    });
    return () => { active = false; };
  }, [
    page, session?.token, online, offlineMode, participants, classrooms,
    participantSearch, participantClassFilter, participantGenderFilter, participantTablePage,
  ]);

  useEffect(() => {
    if (!session || page !== 'roles' || !hasPermission(session.user.permissions, 'school.users.view')) return;
    const localRows = readLocalStaff(String(session.school.id)).map((staff) => ({
      id: String(staff.id ?? (staff.nip || staff.name)),
      name: staff.name,
      position: staff.position,
      phone: staff.phone,
      photo_data: staff.photo_data ?? null,
      is_local: true,
    }));
    const filteredRows = [
      ...staffRecords.map((staff) => ({
        id: String(staff.id),
        name: staff.name,
        position: staff.position,
        phone: staff.phone ?? '',
        photo_data: staff.photo_data ?? null,
        is_local: false,
      })),
      ...localRows,
    ]
      .filter((staff) => !staffPositionFilter || staff.position === staffPositionFilter)
      .filter((staff) => {
        const query = staffSearch.trim().toLocaleLowerCase('id');
        return !query || [staff.name, staff.position, staff.phone]
          .some((value) => value.toLocaleLowerCase('id').includes(query));
      });
    const pageCount = Math.max(1, Math.ceil(filteredRows.length / TABLE_PAGE_SIZE));
    const currentPage = Math.min(staffTablePage, pageCount);
    const visibleRows = filteredRows.slice(
      (currentPage - 1) * TABLE_PAGE_SIZE,
      currentPage * TABLE_PAGE_SIZE,
    );
    const photosById: Record<string, string | null> = {};
    visibleRows.forEach((staff) => {
      photosById[staff.id] = staff.photo_data;
    });
    const ids = visibleRows
      .filter((staff) => !staff.is_local && !staff.photo_data &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(staff.id))
      .map((staff) => staff.id);
    setStaffPhotoPreviews(photosById);
    if (!online || offlineMode || !ids.length) {
      return;
    }

    let active = true;
    void (async () => {
      const batches = [];
      for (let offset = 0; offset < ids.length; offset += 25) {
        batches.push(ids.slice(offset, offset + 25));
      }
      await Promise.all(batches.map(async (batch) => {
        const photos = unwrapArray<{ id: string; photo_data: string | null }>(await request<unknown>(
          '/school/employees/photos',
          session.token,
          { method: 'POST', body: { ids: batch } },
        ), 'photos');
        if (active) {
          setStaffPhotoPreviews((current) => {
            const next = { ...current };
            photos.forEach((photo) => { next[photo.id] = photo.photo_data; });
            return next;
          });
        }
      }));
    })().catch((reason: unknown) => {
      if (active) setMessage(reason instanceof Error ? reason.message : 'Foto pegawai gagal dimuat.', true);
    });
    return () => { active = false; };
  }, [
    page, session?.school.id, session?.token, session?.user.permissions,
    online, offlineMode, staffRecords, staffSearch, staffPositionFilter, staffTablePage,
  ]);

  function openSettingsSection(section: SettingsModule) {
    setMobileNavOpen(false);
    setSettingsMenuOpen(section !== 'identity');
    setMasterMenuOpen(section === 'identity');
    setPage(`settings-${section}`);
  }

  const navItems = useMemo(() => {
    const items: { id: Page; label: string; group?: 'master' | 'settings'; permission?: Permission | Permission[] }[] = [
      { id: 'dashboard', label: 'Beranda', permission: ['dashboard.view', 'attendance.view'] },
      { id: 'scanner', label: 'Absensi Kehadiran', permission: 'scanner.use' },
      { id: 'reports', label: 'Monitoring Kehadiran', permission: 'attendance.view' },
      { id: 'settings-identity', label: 'Identitas Sekolah', group: 'master', permission: 'settings.operational.view' },
      { id: 'roles', label: 'Data Pegawai', group: 'master', permission: ['school.users.view', 'school.users.edit'] },
      { id: 'participants', label: 'Data Siswa', group: 'master', permission: 'participants.view' },
      { id: 'classrooms', label: 'Data Kelas', group: 'master', permission: 'participants.view' },
      { id: 'extracurriculars', label: 'Data Ekstrakurikuler', group: 'master', permission: 'participants.view' },
      { id: 'academic-years', label: 'Tahun Pelajaran', group: 'master', permission: 'participants.view' },
      { id: 'settings-scanner', label: 'Pengaturan Scanner', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-attendance', label: 'Pengaturan Absensi', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-card-design', label: 'Desain Kartu Pelajar', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-employee-card-design', label: 'Desain Kartu Pegawai', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-card-header', label: 'Desain Kop', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-schedule', label: 'Jadwal default', permission: 'settings.operational.view' },
      { id: 'settings-custom-schedule', label: 'Custom Jadwal', permission: 'settings.operational.view' },
      { id: 'accounts', label: 'Manajemen Pengguna', group: 'settings', permission: ['school.users.view', 'school.users.edit', 'school.roles.view', 'school.roles.edit'] },
      { id: 'settings-gateway', label: 'WA Gateway', group: 'settings', permission: 'settings.operational.view' },
      ...(session?.user.role_key === 'admin-sekolah' ? [{ id: 'settings-backup' as const, label: 'Backup dan Restore', group: 'settings' as const }] : []),
      { id: 'settings-trash', label: 'Kotak Sampah', group: 'settings', permission: 'settings.operational.view' },
      { id: 'settings-activity-log', label: 'Log aktivitas', group: 'settings', permission: 'settings.operational.view' },
      { id: 'downloads', label: 'Layanan Aplikasi' },
    ];
    return items.filter((item) => !item.permission || (Array.isArray(item.permission)
      ? item.permission.some((permission) => can(permission))
      : can(item.permission)));
  }, [session?.user.permissions, session?.user.role_key]);
  const confirmationPrompt = confirmationDialog ? createPortal(<div
    className="pin-modal-backdrop"
    role="presentation"
  >
    <section className="pin-modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-message">
      <div className="pin-modal-icon" aria-hidden="true">!</div>
      <h2 id="confirm-dialog-title">{confirmationDialog.title}</h2>
      <p id="confirm-dialog-message">{confirmationDialog.message}</p>
      <div className="pin-modal-actions">
        <button type="button" className="button secondary" onClick={() => resolveConfirmation(false)}>Batal</button>
        <button type="button" className="button danger" onClick={() => resolveConfirmation(true)}>{confirmationDialog.confirmLabel}</button>
      </div>
    </section>
  </div>, document.body) : null;

  if (!session) {
    return (
      <main className="login-shell">
        {loginView === 'login' && <form className="login-card" onSubmit={(event) => void login(event)}>
          <div className={`brand-mark${platformLogoUrl ? ' has-logo' : ''}`}>{platformLogoUrl ? <img src={platformLogoUrl} alt={applicationName} /> : 'RH'}</div>
          <p className="eyebrow">PORTAL SEKOLAH</p>
          <h1>Masuk ke {applicationName}</h1>
          <label>Kode sekolah
            <input inputMode="numeric" autoComplete="organization" maxLength={4} pattern="\d{4}" required value={loginForm.school_code} onChange={(event) => setLoginForm((current) => ({ ...current, school_code: event.target.value.replace(/\D/g, '').slice(0, 4) }))} placeholder="Contoh: 4829" />
          </label>
          <label>Username / nomor WhatsApp<input autoComplete="username" required value={loginForm.username} onChange={(event) => setLoginForm((current) => ({ ...current, username: event.target.value }))} /></label>
          <label>Password
            <span className="password-input-wrap">
              <input type={showLoginPassword ? 'text' : 'password'} autoComplete="current-password" required value={loginForm.password} onChange={(event) => setLoginForm((current) => ({ ...current, password: event.target.value }))} />
              <button className="password-eye" type="button" onClick={() => setShowLoginPassword((visible) => !visible)} aria-label={showLoginPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showLoginPassword} /></button>
            </span>
          </label>
          <button
            className="text-button forgot-password-button"
            type="button"
            onClick={() => {
              setPasswordResetForm({
                ...initialPasswordResetForm,
                school_code: loginForm.school_code,
                whatsapp_phone: '',
              });
              setError('');
              setNotice('');
              setLoginView('forgot-password');
            }}
          >
            Lupa password
          </button>
          <button className="button primary" disabled={busy}>{busy ? 'Memeriksa…' : 'Masuk ke sekolah'}</button>
          <button className="button secondary register-school-button" type="button" onClick={() => { setLoginView('register'); setError(''); setNotice(''); }}>Daftarkan sekolah Anda</button>
        </form>}
        {loginView === 'register' && <form className="login-card registration-card" onSubmit={(event) => void startRegistration(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('login'); setError(''); setNotice(''); }}>← Kembali ke login</button>
          <div className={`brand-mark${platformLogoUrl ? ' has-logo' : ''}`}>{platformLogoUrl ? <img src={platformLogoUrl} alt={applicationName} /> : 'RH'}</div>
          <h1>Daftarkan sekolah</h1>
          <label>Nama sekolah<input autoComplete="organization" maxLength={180} required value={registrationForm.school_name} onChange={(event) => setRegistrationForm((current) => ({ ...current, school_name: event.target.value }))} /></label>
          <label>Username<input autoComplete="username" maxLength={80} pattern="[A-Za-z0-9._-]{3,80}" required value={registrationForm.username} onChange={(event) => setRegistrationForm((current) => ({ ...current, username: event.target.value }))} /></label>
          <label>Nomor WhatsApp admin
            <span className="phone-input-wrap">
              <span className="phone-prefix">+62</span>
              <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" required value={registrationForm.whatsapp_phone} onChange={(event) => setRegistrationForm((current) => ({ ...current, whatsapp_phone: phoneNationalDigits(event.target.value) }))} />
            </span>
          </label>
          <label>Kata sandi admin
            <span className="password-input-wrap">
              <input type={showRegistrationPassword ? 'text' : 'password'} autoComplete="new-password" required value={registrationForm.password} onChange={(event) => setRegistrationForm((current) => ({ ...current, password: event.target.value }))} />
              <button className="password-eye" type="button" onClick={() => setShowRegistrationPassword((visible) => !visible)} aria-label={showRegistrationPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showRegistrationPassword} /></button>
            </span>
          </label>
          <ul className="password-checklist" aria-label="Persyaratan kata sandi">
            <li className={passwordChecks.length ? 'valid' : ''}><span>{passwordChecks.length ? '✓' : '○'}</span> Minimal 8 karakter</li>
            <li className={passwordChecks.uppercase ? 'valid' : ''}><span>{passwordChecks.uppercase ? '✓' : '○'}</span> Memiliki huruf besar</li>
            <li className={passwordChecks.number ? 'valid' : ''}><span>{passwordChecks.number ? '✓' : '○'}</span> Memiliki angka</li>
            <li className={passwordChecks.symbol ? 'valid' : ''}><span>{passwordChecks.symbol ? '✓' : '○'}</span> Memiliki simbol</li>
          </ul>
          {!passwordChecks.maxBytes && registrationForm.password && <p className="muted password-length-error">Kata sandi terlalu panjang.</p>}
          <button className="button primary" disabled={busy || !validRegistrationPassword}>{busy ? 'Mengirim OTP…' : 'Kirim kode verifikasi WhatsApp'}</button>
        </form>}
        {loginView === 'verify' && <form className="login-card registration-card" onSubmit={(event) => void verifyRegistration(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('register'); setError(''); setNotice(''); }}>← Kembali</button>
          <div className={`brand-mark${platformLogoUrl ? ' has-logo' : ''}`}>{platformLogoUrl ? <img src={platformLogoUrl} alt={applicationName} /> : 'RH'}</div>
          <p className="eyebrow">VERIFIKASI WHATSAPP</p>
          <h1>Masukkan kode OTP</h1>
          <p className="muted">Kode dikirim ke +62 {registrationForm.whatsapp_phone} dan berlaku selama 5 menit.</p>
          <label>Kode OTP<input autoComplete="one-time-code" inputMode="numeric" pattern="\d{6}" maxLength={6} required value={registrationOtp} onChange={(event) => setRegistrationOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6 digit" /></label>
          <button className="button primary" disabled={busy || registrationOtp.length !== 6}>{busy ? 'Memverifikasi…' : 'Verifikasi dan buat akun'}</button>
          <button className="text-button register-link" type="button" disabled={busy} onClick={() => void startRegistration()}>{busy ? 'Mengirim…' : 'Kirim ulang OTP'}</button>
        </form>}
        {loginView === 'forgot-password' && <form className="login-card registration-card" onSubmit={(event) => void startPasswordReset(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('login'); setError(''); setNotice(''); }}>← Kembali ke login</button>
          <div className={`brand-mark${platformLogoUrl ? ' has-logo' : ''}`}>{platformLogoUrl ? <img src={platformLogoUrl} alt={applicationName} /> : 'RH'}</div>
          <p className="eyebrow">PEMULIHAN AKUN</p>
          <h1>Lupa kata sandi?</h1>
          <p className="muted">Masukkan kode sekolah dan nomor WhatsApp yang terdaftar. Jika cocok dengan akun aktif, kode verifikasi akan dikirim ke nomor tersebut.</p>
          <label>Kode sekolah
            <input inputMode="numeric" autoComplete="organization" maxLength={4} pattern="\d{4}" required value={passwordResetForm.school_code} onChange={(event) => setPasswordResetForm((current) => ({ ...current, school_code: event.target.value.replace(/\D/g, '').slice(0, 4) }))} placeholder="Contoh: 4829" />
          </label>
          <label>Nomor WhatsApp terdaftar
            <span className="phone-input-wrap">
              <span className="phone-prefix">+62</span>
              <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" required value={passwordResetForm.whatsapp_phone} onChange={(event) => setPasswordResetForm((current) => ({ ...current, whatsapp_phone: phoneNationalDigits(event.target.value) }))} />
            </span>
          </label>
          <button className="button primary" disabled={busy}>{busy ? 'Mengirim kode…' : 'Kirim kode reset'}</button>
        </form>}
        {loginView === 'reset-password' && <form className="login-card registration-card" onSubmit={(event) => void verifyPasswordReset(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('forgot-password'); setError(''); setNotice(''); }}>← Kembali</button>
          <div className={`brand-mark${platformLogoUrl ? ' has-logo' : ''}`}>{platformLogoUrl ? <img src={platformLogoUrl} alt={applicationName} /> : 'RH'}</div>
          <p className="eyebrow">PEMULIHAN AKUN</p>
          <h1>Buat kata sandi baru</h1>
          <label>Kode OTP WhatsApp
            <input autoComplete="one-time-code" inputMode="numeric" pattern="\d{6}" maxLength={6} required value={passwordResetForm.otp} onChange={(event) => setPasswordResetForm((current) => ({ ...current, otp: event.target.value.replace(/\D/g, '').slice(0, 6) }))} placeholder="6 digit" />
          </label>
          <label>Kata sandi baru
            <span className="password-input-wrap">
              <input type={showResetPassword ? 'text' : 'password'} autoComplete="new-password" required value={passwordResetForm.password} onChange={(event) => setPasswordResetForm((current) => ({ ...current, password: event.target.value }))} />
              <button className="password-eye" type="button" onClick={() => setShowResetPassword((visible) => !visible)} aria-label={showResetPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showResetPassword} /></button>
            </span>
          </label>
          <ul className="password-checklist" aria-label="Persyaratan kata sandi">
            <li className={resetPasswordChecks.length ? 'valid' : ''}><span>{resetPasswordChecks.length ? '✓' : '○'}</span> Minimal 8 karakter</li>
            <li className={resetPasswordChecks.uppercase ? 'valid' : ''}><span>{resetPasswordChecks.uppercase ? '✓' : '○'}</span> Memiliki huruf besar</li>
            <li className={resetPasswordChecks.number ? 'valid' : ''}><span>{resetPasswordChecks.number ? '✓' : '○'}</span> Memiliki angka</li>
            <li className={resetPasswordChecks.symbol ? 'valid' : ''}><span>{resetPasswordChecks.symbol ? '✓' : '○'}</span> Memiliki simbol</li>
          </ul>
          {!resetPasswordChecks.maxBytes && passwordResetForm.password && <p className="muted password-length-error">Kata sandi terlalu panjang.</p>}
          <button className="button primary" disabled={busy || passwordResetForm.otp.length !== 6 || !validResetPassword}>
            {busy ? 'Mengatur ulang…' : 'Atur ulang kata sandi'}
          </button>
          <button className="text-button register-link" type="button" disabled={busy} onClick={() => void startPasswordReset()}>{busy ? 'Mengirim…' : 'Kirim ulang kode OTP'}</button>
        </form>}
        {(error || notice) && <div className="toast-layer" aria-live={error ? 'assertive' : 'polite'}>
          <div className={`toast-popup ${error ? 'error' : 'success'}`} role={error ? 'alert' : 'status'}>
            <span>{error || notice}</span>
          </div>
        </div>}
        {confirmationPrompt}
      </main>
    );
  }

  const visibleNotifications = notificationEntries
    .filter((entry) => !dismissedNotificationIds.includes(entry.id))
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const unreadNotificationCount = visibleNotifications.filter((entry) =>
    !readNotificationIds.includes(entry.id)).length;
  const participantSortCollator = new Intl.Collator('id', { numeric: true, sensitivity: 'base' });
  const classroomNameById = new Map(classrooms.map((classroom) => [String(classroom.id), classroom.name]));
  const participantClassName = (participant: Participant) =>
    participant.classroom_name ?? classroomNameById.get(String(participant.classroom_id)) ?? '';
  const filteredParticipants = participants
    .filter((participant) => {
      const query = participantSearch.trim().toLocaleLowerCase('id');
      return !query || [participant.full_name, participant.nisn]
        .some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query));
    })
    .filter((participant) => !participantClassFilter || participant.classroom_id === participantClassFilter)
    .filter((participant) => !participantGenderFilter || participant.gender === participantGenderFilter)
    .sort((left, right) => {
      const classOrder = participantSortCollator.compare(
        participantClassName(left) || '\uffff',
        participantClassName(right) || '\uffff',
      );
      return classOrder || participantSortCollator.compare(left.full_name, right.full_name);
    });
  const participantPageCount = Math.max(1, Math.ceil(filteredParticipants.length / TABLE_PAGE_SIZE));
  const currentParticipantPage = Math.min(participantTablePage, participantPageCount);
  const visibleParticipants = filteredParticipants.slice(
    (currentParticipantPage - 1) * TABLE_PAGE_SIZE,
    currentParticipantPage * TABLE_PAGE_SIZE,
  );
  const filteredAccountUsers = users.filter((user) => {
    const query = accountSearch.trim().toLocaleLowerCase('id');
    return !query || [user.display_name, user.username, user.whatsapp_phone]
      .some((value) => String(value ?? '').toLocaleLowerCase('id').includes(query));
  });
  const accountPageCount = Math.max(1, Math.ceil(filteredAccountUsers.length / TABLE_PAGE_SIZE));
  const currentAccountPage = Math.min(accountTablePage, accountPageCount);
  const visibleAccountUsers = filteredAccountUsers.slice(
    (currentAccountPage - 1) * TABLE_PAGE_SIZE,
    currentAccountPage * TABLE_PAGE_SIZE,
  );
  const schoolId = String(session.school.id);
  const localStaffRows = readLocalStaff(schoolId);
  const localTrashItems: LocalTrashItem[] = localEmployeeTrash.map((item) => {
    const expiresAt = new Date(Date.parse(item.deletedAt) + 30 * 24 * 60 * 60 * 1000);
    return {
      id: item.id,
      item_type: 'local_employee',
      summary: item.staff.name,
      actor_name: item.actorName,
      deleted_at: item.deletedAt,
      expires_at: expiresAt.toISOString(),
      remaining_days: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000))),
    };
  });
  const allStaffRows = [
    ...staffRecords.map((staff) => ({
      id: staff.id,
      name: staff.name,
      position: staff.position,
      phone: staff.phone ?? '',
      employee_code: staff.employee_code ?? '',
      qr_code: staff.qr_code,
      gender: staff.gender ?? '',
      photo_data: staff.photo_data ?? null,
      active: Number(staff.is_active) !== 0,
      user: null,
      is_local: false,
    })),
    ...localStaffRows.map((staff) => ({
      id: staff.id ?? (staff.nip || staff.name),
      name: staff.name,
      position: staff.position,
      phone: staff.phone,
      employee_code: staff.nip,
      qr_code: staff.qr_code ?? '',
      gender: staff.gender ?? '',
      photo_data: staff.photo_data ?? null,
      active: true,
      user: null,
      is_local: true,
    })),
  ];
  const activeEmployeeOptions = allStaffRows
    .filter((staff) => staff.active)
    .map((staff) => ({
      value: staff.name,
      label: formatDisplayName(staff.name),
      detail: staff.position || 'Pegawai',
    }));
  function employeeOptionsWithCurrentSelection(selectedName: string) {
    if (!selectedName || activeEmployeeOptions.some((option) => option.value === selectedName)) {
      return activeEmployeeOptions;
    }
    return [
      ...activeEmployeeOptions,
      {
        value: selectedName,
        label: formatDisplayName(selectedName),
        detail: 'Pilihan tersimpan sebelumnya',
      },
    ];
  }
  const employeeRows = allStaffRows;
  const staffPositionNames = [...new Set([
    ...staffPositions.map((position) => position.name),
    ...allStaffRows.map((staff) => staff.position),
  ].map((name) => name.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, 'id'));
  const staffPositionOptions = staffPositionNames.map((name) => ({ value: name, label: name }));
  const filteredStaffRows = employeeRows
    .filter((staff) => !staffPositionFilter || staff.position === staffPositionFilter)
    .filter((staff) => {
      const query = staffSearch.trim().toLocaleLowerCase('id');
      return !query || [staff.name, staff.position, staff.phone].some((value) => value.toLocaleLowerCase('id').includes(query));
    });
  const selectableStaffRows = filteredStaffRows;
  const staffPageCount = Math.max(1, Math.ceil(filteredStaffRows.length / TABLE_PAGE_SIZE));
  const currentStaffPage = Math.min(staffTablePage, staffPageCount);
  const visibleStaffRows = filteredStaffRows.slice(
    (currentStaffPage - 1) * TABLE_PAGE_SIZE,
    currentStaffPage * TABLE_PAGE_SIZE,
  );

  async function removeSelectedStaff() {
    if (!session) return;
    const selected = employeeRows.filter((staff) =>
      selectedStaffIds.has(String(staff.id)),
    );
    if (!selected.length || !await requestConfirmation({
      title: 'Hapus pegawai terpilih',
      message: `${selected.length} pegawai akan dipindahkan ke Kotak Sampah. Data dapat dipulihkan selama 30 hari.`,
      confirmLabel: 'Pindahkan ke Kotak Sampah',
    })) return;

    setBusy(true);
    let processedCount = 0;
    const failedIds = new Set<string>();
    const failures: string[] = [];
    try {
      for (const staff of selected) {
        const id = String(staff.id);
        if (!staff.is_local) {
          const error = await moveStaffToTrash(staff, true);
          if (error) {
            failedIds.add(id);
            failures.push(`${staff.name}: ${error}`);
          } else {
            processedCount += 1;
          }
        } else {
          try {
            deleteLocalStaff(id);
            processedCount += 1;
          } catch (reason) {
            failedIds.add(id);
            failures.push(`${staff.name}: ${reason instanceof Error ? reason.message : 'Gagal menghapus data lokal.'}`);
          }
        }
      }
      setSelectedStaffIds(failedIds);
      setMessage(failures.length
        ? `${processedCount} pegawai dipindahkan; ${failures.length} gagal. ${failures.join(' ')}`
        : `${processedCount} pegawai berhasil dipindahkan ke Kotak Sampah.`, failures.length > 0);
    } finally {
      setBusy(false);
    }
  }

  async function printSelectedStaffQrs() {
    const selected = selectedStaffIds.size
      ? employeeRows.filter((staff) => selectedStaffIds.has(String(staff.id)))
      : employeeRows;
    if (!selected.length) {
      setMessage('Tidak ada data pegawai yang dapat dicetak.', true);
      return;
    }
    const printable = selected.filter((staff) => staff.qr_code.trim());
    const missingQrCodes = selected.filter((staff) => !staff.qr_code.trim());
    if (selectedStaffIds.size && missingQrCodes.length) {
      setMessage(`QR/barcode belum diisi untuk: ${missingQrCodes.map((staff) => staff.name).join(', ')}.`, true);
      return;
    }
    if (!printable.length) {
      setMessage('Tidak ada QR/barcode pegawai yang dapat dicetak.', true);
      return;
    }
    await printQrCards(printable.map((staff) => ({ name: staff.name, qr_code: staff.qr_code })));
  }

  async function printSelectedStaffCards() {
    if (!session) return;
    const selected = selectedStaffIds.size
      ? employeeRows.filter((staff) => selectedStaffIds.has(String(staff.id)))
      : employeeRows;
    if (!selected.length) {
      setMessage('Tidak ada data pegawai yang dapat dicetak sebagai kartu.', true);
      return;
    }

    let printWindow: Window | null = null;
    try {
      printWindow = window.open('', '_blank');
      if (!printWindow) throw new Error('Browser memblokir jendela cetak. Izinkan pop-up untuk portal ini lalu coba lagi.');
      printWindow.opener = null;
      printWindow.document.write('<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Menyiapkan kartu pegawai</title></head><body>Menyiapkan kartu pegawai…</body></html>');
      printWindow.document.close();
      setBusy(true);

      const photoById = new Map<string, string | null>();
      selected.filter((staff) => staff.is_local).forEach((staff) => {
        photoById.set(String(staff.id), staff.photo_data ?? null);
      });
      const remoteStaff = selected.filter((staff) => !staff.is_local);
      for (let offset = 0; offset < remoteStaff.length; offset += 25) {
        const ids = remoteStaff.slice(offset, offset + 25).map((staff) => String(staff.id));
        const photos = unwrapArray<{ id: string; photo_data: string | null }>(await request<unknown>(
          '/school/employees/photos',
          session.token,
          { method: 'POST', body: { ids } },
        ), 'photos');
        photos.forEach((photo) => photoById.set(photo.id, photo.photo_data));
      }

      const printable: PrintableEmployeeCard[] = selected.map((staff) => ({
        id: String(staff.id),
        name: formatDisplayName(staff.name),
        position: staff.position,
        code: staff.qr_code || staff.employee_code || String(staff.id),
        photo_data: photoById.get(String(staff.id)) ?? null,
      }));
      await renderEmployeeCards(printWindow, printable, {
        header: cardDesignWithHeader.header,
        employee_design: cardDesignWithHeader.employee,
        employee_width_cm: cardDesignWithHeader.employee_width_cm,
        employee_height_cm: cardDesignWithHeader.employee_height_cm,
      });
    } catch (reason) {
      printWindow?.close();
      setMessage(reason instanceof Error ? reason.message : 'Kartu pegawai gagal disiapkan untuk dicetak.', true);
    } finally {
      setBusy(false);
    }
  }

  const billingContent = (
    <>
      {session.school.subscription_expired && <div className="alert warning"><strong>Masa aktif sekolah telah berakhir.</strong> Scan dan fitur operasional dihentikan sampai langganan diperpanjang. Silakan lanjutkan pembayaran di bawah ini.</div>}
      {session.school.subscription_expired && session.user.role_key !== 'admin-sekolah' && <div className="panel"><p className="muted">Hubungi Admin Sekolah untuk melakukan pembayaran perpanjangan langganan.</p></div>}
      {billingData && (
        <>
          <div className="panel billing-status-panel">
            <div><small>Status langganan</small><strong>{billingData.subscription.status === 'lifetime' ? 'Lifetime' : billingData.subscription.expired ? 'Kedaluwarsa' : billingData.subscription.status === 'trial' ? 'Uji coba' : 'Aktif'}</strong></div>
            <div><small>Masa berlaku</small><strong>{billingData.subscription.status === 'lifetime' ? 'Selamanya' : billingData.subscription.expires_at ? formatSchoolDate(billingData.subscription.expires_at, settings.timezone) : billingData.subscription.trial_ends_at ? formatSchoolDate(billingData.subscription.trial_ends_at, settings.timezone) : 'Belum ditentukan'}</strong></div>
          </div>
          {billingData.subscription.status !== 'lifetime' && (
            <form className="panel billing-form" onSubmit={(event) => void saveBillingEmail(event)}>
              <h2>Profil tagihan Kasera</h2>
              <div className="form-grid">
                <label>Email tagihan
                  <input type="email" autoComplete="email" maxLength={254} required value={billingEmail} onChange={(event) => setBillingEmail(event.target.value)} />
                </label>
                <button className="button primary" disabled={billingEmailBusy}>{billingEmailBusy ? 'Menyimpan…' : 'Simpan email tagihan'}</button>
              </div>
            </form>
          )}
          {billingData.subscription.status !== 'lifetime' && (
            <form className="panel billing-form" onSubmit={(event) => void startBillingPayment(event)}>
              <h2>Pilih paket</h2>
              <div className="form-grid">
                <label>Paket
                  <SearchableDropdown value={billingPlan} options={[
                    { value: 'monthly', label: `Bulanan · ${rupiah(billingData.prices.monthly)}` },
                    { value: 'lifetime', label: `Lifetime · ${rupiah(billingData.prices.lifetime)}` },
                  ]} placeholder="Pilih paket" searchPlaceholder="Cari paket" showSearch={false} ariaLabel="Pilih paket" onChange={(value) => setBillingPlan(value as 'monthly' | 'lifetime')} />
                </label>
                <label>Metode pembayaran
                  <SearchableDropdown value={billingProvider} options={[
                    ...(billingData.providers.xendit ? [{ value: 'xendit', label: 'Xendit' }] : []),
                    ...(billingData.providers.duitku ? [{ value: 'duitku', label: 'Duitku' }] : []),
                    ...(billingData.providers.kasera ? [{ value: 'kasera', label: 'Kasera' }] : []),
                    ...(billingData.providers.qris ? [{ value: 'qris', label: 'QRIS · Transfer manual' }] : []),
                  ]} placeholder="Pilih metode pembayaran" searchPlaceholder="Cari metode pembayaran" showSearch={false} ariaLabel="Pilih metode pembayaran" onChange={(value) => setBillingProvider(value as 'xendit' | 'duitku' | 'kasera' | 'qris')} />
                </label>
                <label>Email bukti pembayaran<input type="email" autoComplete="email" required maxLength={255} value={billingEmail} onChange={(event) => setBillingEmail(event.target.value)} /></label>
                {billingProvider === 'duitku' && <label>Metode pembayaran
                  <SearchableDropdown required value={paymentMethod} options={paymentMethods.map((method) => ({
                    value: method.code,
                    label: `${method.name}${method.fee ? ` · biaya ${rupiah(method.fee)}` : ''}`,
                  }))} placeholder="Pilih metode pembayaran" searchPlaceholder="Cari metode pembayaran" ariaLabel="Pilih metode pembayaran" onChange={setPaymentMethod} />
                </label>}
                <div className="billing-total"><span>Total</span><strong>{rupiah(billingPlan === 'lifetime' ? billingData.prices.lifetime : billingData.prices.monthly)}</strong></div>
                <button className="button primary" disabled={billingBusy || (!billingData.providers.xendit && !billingData.providers.duitku && !billingData.providers.kasera && !billingData.providers.qris) || (billingProvider === 'duitku' && !paymentMethod)}>
                  {billingBusy ? 'Membuat tagihan…' : 'Lanjutkan pembayaran'}
                </button>
              </div>
            </form>
          )}
          {qrisPayment && (
            <section className="panel qris-school-payment">
              <h2>Pembayaran QRIS</h2>
              <p>Order <code>{qrisPayment.order_id}</code> · Scan QRIS berikut, selesaikan transfer sesuai nominal, lalu unggah bukti pembayaran.</p>
              <img src={qrisPayment.image_data_url} alt="QRIS pembayaran sekolah" />
              <label>Bukti transfer (PNG, JPEG, WebP; maksimal 1 MB)
                <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) void blobToDataUrl(file).then(setQrisProofDataUrl).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Bukti transfer gagal dibaca.'));
                  event.currentTarget.value = '';
                }} />
              </label>
              {qrisProofDataUrl && <img className="qris-proof-preview" src={qrisProofDataUrl} alt="Pratinjau bukti transfer" />}
              <div className="gateway-actions">
                <button className="button primary" type="button" disabled={qrisProofBusy || !qrisProofDataUrl} onClick={() => void submitQrisProof()}>{qrisProofBusy ? 'Mengirim bukti…' : 'Kirim bukti transfer'}</button>
                <button className="button secondary" type="button" disabled={qrisProofBusy} onClick={() => setQrisPayment(null)}>Tutup</button>
              </div>
            </section>
          )}
          <div className="panel">
            <div className="section-title"><div><h2>Riwayat tagihan</h2></div><button className="button secondary" onClick={() => void loadBillingData()}>Muat ulang</button></div>
            <div className="table-scroll"><table><thead><tr><th>Order</th><th>Paket</th><th>Provider</th><th>Jumlah</th><th>Status</th><th>Tanggal</th><th>Link</th><th>Aksi</th></tr></thead><tbody>
              {billingData.orders.map((order) => <tr key={order.order_id}><td><code>{order.order_id}</code></td><td>{order.plan === 'lifetime' ? 'Lifetime' : 'Bulanan'}</td><td>{order.provider === 'qris' ? 'QRIS' : order.provider}</td><td>{rupiah(order.amount)}</td><td>{order.status}{order.proof_status === 'pending' ? ' · menunggu verifikasi' : order.proof_status === 'rejected' ? ' · bukti ditolak' : order.proof_status === 'approved' ? ' · terverifikasi' : ''}{order.review_note ? ` · ${order.review_note}` : ''}</td><td>{formatSyncDateTime(order.created_at, settings.timezone)}</td><td>{order.status === 'pending' && order.checkout_url ? <a href={order.checkout_url} target="_blank" rel="noopener noreferrer">Bayar</a> : '—'}</td><td><button type="button" className="button danger small" aria-label={`Hapus tagihan ${order.order_id} dari riwayat`} data-tooltip="Hapus dari riwayat" disabled={billingOrderDeleteBusy !== ''} onClick={() => void hideBillingOrder(order.order_id)}><TableActionIcon kind="delete" /></button></td></tr>)}
              {!billingData.orders.length && <tr><td colSpan={8} className="empty">Belum ada tagihan.</td></tr>}
            </tbody></table></div>
          </div>
        </>
      )}
    </>
  );

  return (
    <div className={`${page === 'scanner' ? 'portal-shell scanner-active' : 'portal-shell'}${sidebarCollapsed && page !== 'scanner' ? ' sidebar-collapsed' : ''}${initialEntrancePending.current ? ' initial-entry' : ''}`} data-school-theme={schoolBranding?.theme ?? 'current'}>
      <header className="topbar">
        <div className="topbar-page">
          {page !== 'scanner' && <button className="topbar-menu-toggle" type="button" aria-label="Buka atau tutup menu" aria-expanded={mobileNavOpen} onClick={() => setMobileNavOpen((open) => !open)}>
            <span aria-hidden="true"><i /><i /><i /></span>
          </button>}
          {page === 'scanner' && <button className="topbar-menu-toggle" type="button" aria-label="Menu" onClick={() => requestScannerMenu('dashboard')}>
            <span aria-hidden="true"><i /><i /><i /></span>
          </button>}
          <div className="topbar-page-copy">
            <strong>{page === 'billing' ? 'Layanan Aplikasi' : navItems.find((item) => item.id === page)?.label ?? 'Beranda'}</strong>
          </div>
        </div>
        <div className="top-actions">
          {page !== 'scanner' && <div className="topbar-notifications-wrap" ref={notificationWrapRef}>
            <button
              className="topbar-notification"
              type="button"
              aria-label="Buka notifikasi"
              aria-expanded={notificationOpen}
              aria-controls="header-notifications"
              onClick={() => {
                const nextOpen = !notificationOpen;
                if (nextOpen && session) {
                  setNotificationEntries(readActivityLogs(String(session.school.id)).sort((a, b) =>
                    new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()));
                }
                setNotificationOpen(nextOpen);
                setProfileMenuOpen(false);
                setAcademicYearSwitcherOpen(false);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 16v-5a6 6 0 0 0-12 0v5l-2 2h16l-2-2Z"/><path d="M10 21h4"/></svg>
              {unreadNotificationCount > 0 && <span className="notification-badge">{unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}</span>}
            </button>
            {notificationOpen && <section className="header-notification-panel" id="header-notifications" aria-label="Notifikasi terbaru">
              <header className="header-notification-heading">
                <h2>Notifikasi</h2>
                <div>
                  <button type="button" disabled={!unreadNotificationCount} onClick={markAllNotificationsRead}>Tandai dibaca</button>
                  <button type="button" disabled={!visibleNotifications.length} onClick={clearNotifications}>Bersihkan</button>
                </div>
              </header>
              <div className="header-notification-list">
                {!visibleNotifications.length && <p className="header-notification-empty">Belum ada notifikasi</p>}
                {visibleNotifications.map((entry) => (
                  <article className={`header-notification-item${readNotificationIds.includes(entry.id) ? '' : ' is-unread'}`} key={entry.id}>
                    <button className="header-notification-content" type="button" onClick={() => markNotificationRead(entry.id)}>
                      <span className="header-notification-dot" aria-hidden="true" />
                      <span className="header-notification-copy">
                        <strong>{entry.action}</strong>
                        <span>{entry.target}</span>
                        {entry.note && <small>{entry.note}</small>}
                        <time dateTime={entry.timestamp} data-tooltip={new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: settings.timezone }).format(new Date(entry.timestamp))}>
                          {notificationRelativeTime(entry.timestamp)}
                        </time>
                      </span>
                    </button>
                    <button
                      className="header-notification-dismiss"
                      type="button"
                      aria-label={`Bersihkan notifikasi ${entry.action}`}
                      onClick={() => dismissNotification(entry.id)}
                    >×</button>
                  </article>
                ))}
              </div>
              <p className="header-notification-note">Membersihkan daftar tidak menghapus log aktivitas.</p>
            </section>}
          </div>}
          {can('participants.view') && <div className="topbar-year-wrap" ref={academicYearSwitcherRef}>
            <button
              type="button"
              className="topbar-year-button"
              aria-label={`Tahun pelajaran aktif ${activeAcademicYear}. Klik untuk memilih tahun pelajaran`}
              aria-expanded={academicYearSwitcherOpen}
              aria-controls="header-academic-years"
              onClick={() => {
                setAcademicYearSwitcherOpen((open) => !open);
                setNotificationOpen(false);
                setProfileMenuOpen(false);
              }}
            >
              <span><small>Tahun Pelajaran</small><strong>{activeAcademicYear}</strong></span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>
            </button>
            {academicYearSwitcherOpen && <div className="topbar-year-menu" id="header-academic-years" role="menu" aria-label="Pilih tahun pelajaran">
              {sortedAcademicYears.map((year) => {
                const isActive = year.year_label === activeAcademicYear;
                return <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  aria-current={isActive ? 'true' : undefined}
                  key={year.id}
                  disabled={academicYearBusy || isActive || !can('participants.edit')}
                  onClick={() => {
                    setAcademicYearSwitcherOpen(false);
                    void activateAcademicYear(year.year_label);
                  }}
                >
                  <span>{year.year_label}</span>
                  <small>{isActive ? 'Aktif' : 'Pilih'}</small>
                </button>;
              })}
              {!sortedAcademicYears.length && <p className="header-notification-empty">Belum ada tahun pelajaran tersinkron.</p>}
            </div>}
          </div>}
          <span className="topbar-divider" aria-hidden="true" />
          <div className="topbar-profile-wrap" ref={profileWrapRef}>
            <button className="topbar-profile" type="button" onClick={() => {
              setProfileMenuOpen((open) => !open);
              setAcademicYearSwitcherOpen(false);
            }} aria-expanded={profileMenuOpen} aria-label="Buka menu akun pengguna">
              <span className="topbar-avatar">
                {session.user.profile_photo_data
                  ? <img src={session.user.profile_photo_data} alt="" />
                  : formatDisplayName(session.user.display_name).split(/\s+/).map((part) => part[0] ?? '').join('').slice(0, 2).toUpperCase()}
              </span>
            </button>
            {profileMenuOpen && <div className="topbar-profile-menu" role="menu">
              <button type="button" role="menuitem" onClick={openProfileDialog}>Edit profil</button>
              <button className="profile-menu-signout" type="button" role="menuitem" onClick={() => {
                setProfileMenuOpen(false);
                setLogoutConfirmationOpen(true);
              }}>Keluar</button>
            </div>}
          </div>
        </div>
      </header>
      <div className={page === 'scanner' ? 'portal-layout kiosk-layout' : 'portal-layout'}>
        {page !== 'scanner' && <nav className={`side-nav${mobileNavOpen ? ' is-mobile-open' : ''}${sidebarCollapsed ? ' is-collapsed' : ''}`} aria-label="Menu sekolah">
          <div className="school-nav-brand">
            <div className={`brand-mark${schoolBranding?.logo_data_url ? ' has-logo' : ''}`}>{schoolBranding?.logo_data_url ? <img src={schoolBranding.logo_data_url} alt="" /> : 'RH'}</div>
            <strong>{schoolBranding?.application_name || session.school.name}</strong>
            <button className="sidebar-minimize" type="button" aria-label={sidebarCollapsed ? 'Perluas sidebar' : 'Minimize sidebar'} onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d={sidebarCollapsed ? 'm9 5 7 7-7 7' : 'm15 5-7 7 7 7'} /></svg>
            </button>
          </div>

          {can('dashboard.view') && <button data-page="dashboard" aria-current={page === 'dashboard' ? 'page' : undefined} className={page === 'dashboard' ? 'nav-item active' : 'nav-item'} onClick={() => { setMobileNavOpen(false); setPage('dashboard'); }} data-tooltip="Beranda"><span className="nav-icon"><SidebarIcon kind="home" /></span><span className="nav-label">Beranda</span></button>}
          {can('scanner.use') && <button data-page="scanner" className="nav-item" onClick={() => { setMobileNavOpen(false); setPage('scanner'); }} data-tooltip="Absensi Kehadiran"><span className="nav-icon"><SidebarIcon kind="scanner" /></span><span className="nav-label">Absensi Kehadiran</span>{pendingCount > 0 && <span className="nav-badge">{pendingCount}</span>}</button>}
          {can('attendance.view') && <button data-page="reports" aria-current={page === 'reports' ? 'page' : undefined} className={page === 'reports' ? 'nav-item active' : 'nav-item'} onClick={() => { setMobileNavOpen(false); setPage('reports'); }} data-tooltip="Monitoring Kehadiran"><span className="nav-icon"><SidebarIcon kind="monitor" /></span><span className="nav-label">Monitoring Kehadiran</span></button>}

          {(can('settings.operational.view') || can('participants.view') || can('school.users.view') || can('school.roles.view')) && <div className="nav-master-group">
            <button className="nav-group-toggle" type="button" aria-expanded={masterMenuOpen} onClick={() => {
              if (sidebarCollapsed) setSidebarCollapsed(false);
              setMasterMenuOpen((open) => {
                if (!open) setSettingsMenuOpen(false);
                return !open;
              });
            }} data-tooltip="Master Data">
              <span className="nav-icon"><SidebarIcon kind="master" /></span>
              <span className="nav-label">Master Data</span>
              <svg className={masterMenuOpen ? 'chevron is-open' : 'chevron'} viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>
            </button>
            <div className={masterMenuOpen ? 'nav-submenu is-open' : 'nav-submenu'}>
              {can('settings.operational.view') && <button className={page === 'settings-identity' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('identity')} data-tooltip="Identitas Sekolah"><span className="nav-icon"><SidebarIcon kind="identity" /></span><span className="nav-label">Identitas Sekolah</span></button>}
              {can('school.users.view') || can('school.users.edit') ? <button className={page === 'roles' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setPage('roles'); }} data-tooltip="Data Pegawai"><span className="nav-icon"><SidebarIcon kind="staff" /></span><span className="nav-label">Data Pegawai</span></button> : null}
              {can('participants.view') && <button className={page === 'participants' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setPage('participants'); }} data-tooltip="Data Siswa"><span className="nav-icon"><SidebarIcon kind="students" /></span><span className="nav-label">Data Siswa</span></button>}
              {can('participants.view') && <button className={page === 'classrooms' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setPage('classrooms'); }} data-tooltip="Data Kelas"><span className="nav-icon"><SidebarIcon kind="classroom" /></span><span className="nav-label">Data Kelas</span></button>}
              {can('participants.view') && <button className={page === 'extracurriculars' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setPage('extracurriculars'); }} data-tooltip="Data Ekstrakurikuler"><span className="nav-icon"><SidebarIcon kind="schedule" /></span><span className="nav-label">Data Ekstrakurikuler</span></button>}
              {can('participants.view') && <button className={page === 'academic-years' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setPage('academic-years'); }} data-tooltip="Tahun Pelajaran"><span className="nav-icon"><SidebarIcon kind="schedule" /></span><span className="nav-label">Tahun Pelajaran</span></button>}
            </div>
          </div>}

          {can('settings.operational.view') && <div className="nav-settings-group">
            <button className="nav-item nav-group-toggle settings-parent" type="button" aria-expanded={settingsMenuOpen} onClick={() => {
              if (sidebarCollapsed) setSidebarCollapsed(false);
              setSettingsMenuOpen((open) => {
                if (!open) setMasterMenuOpen(false);
                return !open;
              });
            }} data-tooltip="Pengaturan">
              <span className="nav-icon"><SidebarIcon kind="settings" /></span><span className="nav-label">Pengaturan</span>
              <svg className={settingsMenuOpen ? 'chevron is-open' : 'chevron'} viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>
            </button>
            <div className={settingsMenuOpen ? 'nav-submenu is-open' : 'nav-submenu'}>
              <button className={page === 'settings-scanner' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('scanner')} data-tooltip="Pengaturan Scanner"><span className="nav-icon"><SidebarIcon kind="scanner" /></span><span className="nav-label">Pengaturan Scanner</span></button>
              <button className={page === 'settings-attendance' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('attendance')} data-tooltip="Pengaturan Absensi"><span className="nav-icon"><SidebarIcon kind="schedule" /></span><span className="nav-label">Pengaturan Absensi</span></button>
              <button className={page === 'settings-card-design' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('card-design')} data-tooltip="Desain Kartu Pelajar"><span className="nav-icon"><SidebarIcon kind="identity" /></span><span className="nav-label">Desain Kartu Pelajar</span></button>
              <button className={page === 'settings-employee-card-design' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('employee-card-design')} data-tooltip="Desain Kartu Pegawai"><span className="nav-icon"><SidebarIcon kind="identity" /></span><span className="nav-label">Desain Kartu Pegawai</span></button>
              <button className={page === 'settings-card-header' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('card-header')} data-tooltip="Desain Kop"><span className="nav-icon"><SidebarIcon kind="identity" /></span><span className="nav-label">Desain Kop</span></button>
              {(can('school.users.view') || can('school.users.edit') || can('school.roles.view') || can('school.roles.edit')) && <button className={page === 'accounts' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => { setMobileNavOpen(false); setSettingsMenuOpen(true); setMasterMenuOpen(false); setPage('accounts'); }} data-tooltip="Manajemen Pengguna"><span className="nav-icon"><SidebarIcon kind="accounts" /></span><span className="nav-label">Manajemen Pengguna</span></button>}
              <button className={page === 'settings-gateway' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('gateway')} data-tooltip="WA Gateway"><span className="nav-icon"><SidebarIcon kind="gateway" /></span><span className="nav-label">WA Gateway</span></button>
              {session.user.role_key === 'admin-sekolah' && <button className={page === 'settings-backup' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('backup')} data-tooltip="Backup dan Restore"><span className="nav-icon"><SidebarIcon kind="backup" /></span><span className="nav-label">Backup dan Restore</span></button>}
              <button className={page === 'settings-trash' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('trash')} data-tooltip="Kotak Sampah"><span className="nav-icon"><SidebarIcon kind="trash" /></span><span className="nav-label">Kotak Sampah</span></button>
              <button className={page === 'settings-activity-log' ? 'nav-item subnav-item active' : 'nav-item subnav-item'} onClick={() => openSettingsSection('activity-log')} data-tooltip="Log aktivitas"><span className="nav-icon"><SidebarIcon kind="activity" /></span><span className="nav-label">Log aktivitas</span></button>
            </div>
          </div>}

          <button className={page === 'downloads' || page === 'billing' ? 'nav-item active' : 'nav-item'} type="button" onClick={() => { setMobileNavOpen(false); setPage('downloads'); }} data-tooltip="Layanan Aplikasi"><span className="nav-icon"><SidebarIcon kind="app" /></span><span className="nav-label">Layanan Aplikasi</span></button>
        </nav>}
        <main key={page} className={`${page === 'scanner' ? 'content scanner-kiosk page-transition' : 'content page-transition'}${page === 'settings-schedule' ? ' default-schedule-page' : ''}`}>
          {page === 'dashboard' && can('dashboard.view') && (
            <section className="home-dashboard">
              <article className="home-hero-banner">
                <div>
                  <h2>Selamat datang, {formatDisplayName(session.user.display_name)}</h2>
                </div>
                <button type="button" className="button banner-button" onClick={() => setPage('scanner')}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
                    <path d="M7 9h10v6H7zM9 12h.01M12 12h.01M15 12h.01" />
                  </svg>
                  <span>Mulai Absensi</span>
                </button>
              </article>
              <div className="modern-kpi-grid">
                <article className="modern-kpi-card"><div className="kpi-head"><span className="kpi-icon blue"><KpiIcon kind="teacher" /></span><button type="button" onClick={() => setPage('reports')}>Lihat Semua</button></div><p>Kehadiran Pegawai</p><strong>0 / 0</strong><small>Belum ada data pegawai aktif atau kehadiran hari ini</small><div className="kpi-progress"><span style={{ width: '0%' }} /></div></article>
                <article className="modern-kpi-card"><div className="kpi-head"><span className="kpi-icon green"><KpiIcon kind="student" /></span><button type="button" onClick={() => setPage('reports')}>Lihat Semua</button></div><p>Kehadiran Peserta Didik</p><strong>{presentStudentCount} / {activeStudentCount}</strong><small>Hadir hari ini dari total {activeStudentCount} peserta aktif lokal</small><div className="kpi-progress"><span style={{ width: `${attendancePercentage}%` }} /></div></article>
                <article className="modern-kpi-card"><div className="kpi-head"><span className="kpi-icon violet"><KpiIcon kind="attendance" /></span><button type="button" onClick={() => setPage('reports')}>Lihat Semua</button></div><p>Persentase Kehadiran Hari Ini</p><strong>{attendancePercentage}%</strong><small>{presentStudentCount} hadir dari {activeStudentCount} peserta aktif</small><div className="kpi-progress"><span style={{ width: `${attendancePercentage}%` }} /></div></article>
                <article className="modern-kpi-card"><div className="kpi-head"><span className="kpi-icon amber"><KpiIcon kind="classroom" /></span><button type="button" onClick={() => setPage('participants')}>Lihat Semua</button></div><p>Rata-Rata Siswa per Kelas</p><strong>{averageStudentsLabel}</strong><small>Dari {activeStudentCount} siswa di {activeClassroomCount} kelas aktif</small><div className="kpi-progress"><span style={{ width: activeClassroomCount > 0 ? '72%' : '0%' }} /></div></article>
              </div>

              <div className="dashboard-summary-grid">
                <article className="panel dashboard-status-card">
                  <div className="section-title"><div><h2>Sinkronisasi operasional</h2></div></div>
                  <div className="dashboard-status-list">
                    <div><span>Status koneksi</span><strong className={connected ? 'text-green' : 'text-red'}>{connected ? 'Online' : 'Offline'}</strong></div>
                    <div><span>Antrean belum terkirim</span><strong>{pendingCount} pending</strong></div>
                    <div><span>Sinkronisasi terakhir</span><strong>{googleSheetsSettings.last_sync_at ? `Berhasil ${formatSyncDateTime(googleSheetsSettings.last_sync_at, settings.timezone)}` : 'Belum ada sinkronisasi tercatat'}</strong></div>
                  </div>
                </article>

                <article className="panel dashboard-attendance-card">
                  <div className="section-title"><div><h2>Kehadiran Hari Ini</h2></div></div>
                  <div className="dashboard-attendance-grid">
                    <div><span>Clock-in</span><strong>{todayReportRows.filter((row) => row.check_in_at).length}</strong><small>{todayReportRows.filter((row) => row.check_out_at).length} sudah clock-out</small></div>
                    <div><span>Terlambat</span><strong>{todayReportRows.filter((row) => (row.late_minutes ?? row.menit_terlambat ?? 0) > 0).length}</strong><small>Peserta terlambat hari ini</small></div>
                    <div><span>Izin / Sakit</span><strong>{todayPermissionReportRows.length}</strong><small>{todayPermissionReportRows.filter((row) => row.permission_in_at).length} sudah kembali</small></div>
                  </div>
                  <div className="dashboard-actions">
                    <button type="button" className="button primary" onClick={() => setPage('scanner')}>Buka Absensi</button>
                    <button type="button" className="button secondary" onClick={() => setPage('reports')}>Buka Monitoring</button>
                  </div>
                </article>
              </div>

              <article className="panel dashboard-recent-card">
                <div className="section-title"><div><h2>Scan Terbaru Hari Ini</h2></div></div>
                {can('attendance.view')
                  ? <RecentServerScanList
                    token={session.token}
                    schoolId={session.school.id}
                    timeZone={settings.timezone}
                    refreshKey={`${lastScan}:${historyResetVersion}:${queueRefreshVersion}`}
                  />
                  : <LocalQueueList
                    schoolId={session.school.id}
                    refreshKey={`${lastScan}:${historyResetVersion}:${queueRefreshVersion}`}
                    timeZone={settings.timezone}
                    todayDate={dashboardTodayDate}
                    todayOnly
                    compact
                  />}
              </article>
            </section>
          )}
          {extracurricularModalOpen && createPortal(
            <div className="extracurricular-modal-backdrop" role="presentation">
              <form className="extracurricular-form-modal" onSubmit={(event) => saveExtracurricular(event)} role="dialog" aria-modal="true" aria-labelledby="extracurricular-form-title">
                <div className="extracurricular-form-heading">
                  <div><span>‹</span><h2 id="extracurricular-form-title">{extracurricularForm.id ? 'Edit Ekstrakurikuler' : 'Tambah Ekstrakurikuler'}</h2></div>
                  <button type="button" aria-label="Tutup form ekstrakurikuler" onClick={closeExtracurricularModals}>×</button>
                </div>
                <div className="extracurricular-form-content">
                  <div className="extracurricular-form-left">
                    <section className="extracurricular-form-card">
                      <div className="extracurricular-form-card-title"><span>▣</span><div><h3>Informasi Ekstrakurikuler</h3><p>Nama, kategori, dan deskripsi kegiatan</p></div></div>
                      <div className="extracurricular-form-fields">
                        <label>Kategori*<SearchableDropdown required value={extracurricularForm.category} options={extracurricularCategories.map((category) => ({ value: category, label: category }))} placeholder="Pilih kategori" searchPlaceholder="Cari kategori" ariaLabel="Pilih kategori" onChange={(category) => setExtracurricularForm((current) => ({ ...current, category }))} /></label>
                        <label>Nama Ekstrakurikuler*<input required maxLength={120} value={extracurricularForm.name} onChange={(event) => setExtracurricularForm((current) => ({ ...current, name: event.target.value }))} placeholder="Masukkan nama ekstrakurikuler" /></label>
                        <label className="full">Deskripsi*<textarea required maxLength={300} value={extracurricularForm.description} onChange={(event) => setExtracurricularForm((current) => ({ ...current, description: event.target.value }))} placeholder="Cth: Latihan rutin dan persiapan lomba" /></label>
                      </div>
                    </section>
                    <section className="extracurricular-form-card">
                      <div className="extracurricular-form-card-title"><span>▣</span><div><h3>Jadwal & Kuota</h3><p>Hari, jam latihan, dan jumlah anggota</p></div></div>
                      <div className="extracurricular-form-fields schedule">
                        <label>Hari*<SearchableDropdown required value={extracurricularForm.day} options={weekDays.slice(1).concat(weekDays[0]).map((day) => ({ value: day, label: day }))} placeholder="Pilih hari" searchPlaceholder="Cari hari" ariaLabel="Pilih hari" onChange={(day) => setExtracurricularForm((current) => ({ ...current, day }))} /></label>
                        <label>Jam Mulai*<ClockTimePicker required ariaLabel="Jam Mulai" value={extracurricularForm.start_time} onChange={(start_time) => setExtracurricularForm((current) => ({ ...current, start_time }))} /></label>
                        <label>Jam Selesai*<ClockTimePicker required ariaLabel="Jam Selesai" value={extracurricularForm.end_time} onChange={(end_time) => setExtracurricularForm((current) => ({ ...current, end_time }))} /></label>
                        <label>Kuota*<input required type="number" min={1} value={extracurricularForm.quota} onChange={(event) => setExtracurricularForm((current) => ({ ...current, quota: event.target.value }))} placeholder="Cth: 30 orang" /></label>
                      </div>
                    </section>
                    <section className="extracurricular-form-card">
                      <div className="extracurricular-form-card-title"><span>♟</span><div><h3>Pembina</h3><p>Pilih pembina internal atau eksternal</p></div></div>
                      <div className="extracurricular-instructor-type">
                        <label className={extracurricularForm.instructor_type === 'internal' ? 'is-active' : ''}><input type="radio" checked={extracurricularForm.instructor_type === 'internal'} onChange={() => setExtracurricularForm((current) => ({ ...current, instructor_type: 'internal', instructor_name: '' }))} /><span>Pembina Internal</span></label>
                        <label className={extracurricularForm.instructor_type === 'external' ? 'is-active' : ''}><input type="radio" checked={extracurricularForm.instructor_type === 'external'} onChange={() => setExtracurricularForm((current) => ({ ...current, instructor_type: 'external', instructor_name: '' }))} /><span>Pembina Eksternal</span></label>
                      </div>
                      <label className="extracurricular-instructor-select">{extracurricularForm.instructor_type === 'internal' ? 'Pilih Pembina*' : 'Nama Pembina Eksternal*'}
                        {extracurricularForm.instructor_type === 'internal'
                          ? <SearchableDropdown required value={extracurricularForm.instructor_name} options={employeeOptionsWithCurrentSelection(extracurricularForm.instructor_name)} placeholder="Pilih pembina dari Data Pegawai" searchPlaceholder="Cari nama pegawai" ariaLabel="Pilih pembina dari Data Pegawai" onChange={(instructorName) => setExtracurricularForm((current) => ({ ...current, instructor_name: instructorName }))} />
                          : <input required value={extracurricularForm.instructor_name} onChange={(event) => setExtracurricularForm((current) => ({ ...current, instructor_name: event.target.value }))} placeholder="Masukkan nama pembina eksternal" />}
                      </label>
                    </section>
                  </div>
                  <section className="extracurricular-form-members">
                    <div className="extracurricular-member-summary"><span>♙</span><div><h3>Anggota Ekstrakurikuler</h3><p>{extracurricularForm.member_ids.length ? `${extracurricularForm.member_ids.length} anggota dipilih` : 'Belum ada anggota dipilih'}{Number(extracurricularForm.quota) > 0 ? ` · Sisa kuota ${Math.max(0, Number(extracurricularForm.quota) - extracurricularForm.member_ids.length)}` : ''}</p></div></div>
                    <label className="extracurricular-member-search"><span>⌕</span><input type="search" value={extracurricularMemberSearch} onChange={(event) => setExtracurricularMemberSearch(event.target.value)} placeholder="Cari nama atau NIS" /></label>
                    <label className="extracurricular-select-all"><input type="checkbox" checked={participants.length > 0 && extracurricularForm.member_ids.length === participants.length} onChange={(event) => setExtracurricularForm((current) => ({ ...current, member_ids: event.target.checked ? participants.map((participant) => String(participant.id)) : [] }))} /><span>Pilih semua</span><small>{participants.length} peserta didik</small></label>
                    <div className="extracurricular-member-options">
                      {participants
                        .filter((participant) => {
                          const query = extracurricularMemberSearch.trim().toLocaleLowerCase('id');
                          return !query || participant.full_name.toLocaleLowerCase('id').includes(query) || participant.participant_code.toLocaleLowerCase('id').includes(query);
                        })
                        .map((participant) => {
                          const selected = extracurricularForm.member_ids.includes(String(participant.id));
                          return <label className={`extracurricular-member-option${selected ? ' is-selected' : ''}`} key={participant.id}><input type="checkbox" checked={selected} onChange={(event) => setExtracurricularForm((current) => ({ ...current, member_ids: event.target.checked ? [...current.member_ids, String(participant.id)] : current.member_ids.filter((id) => id !== String(participant.id)) }))} /><span className="extracurricular-member-copy"><strong>{formatDisplayName(participant.full_name)}</strong><small>NIS/NISN {participant.participant_code || '-'}</small></span></label>;
                        })}
                    </div>
                  </section>
                </div>
                <div className="extracurricular-form-footer"><p><i>*</i> Kolom bertanda * wajib diisi</p><div><button type="button" className="button secondary" onClick={() => setExtracurricularModalOpen(false)}>Batal</button><button type="submit" className="button primary">{extracurricularForm.id ? 'Simpan Perubahan' : 'Simpan Ekstrakurikuler'}</button></div></div>
              </form>
            </div>,
            document.body,
          )}

          {page === 'scanner' && (
            <section className="scanner-page" data-school-theme={schoolBranding?.theme ?? 'current'} data-attendance-mode={scannerAttendanceMode}>
              <header className="scan-screen-header">
                <div className="scan-header-top">
                  <div className="scan-brand">
                    <div className={`brand-mark${schoolBranding?.logo_data_url ? ' has-logo' : ''}`}>{schoolBranding?.logo_data_url ? <img src={schoolBranding.logo_data_url} alt="" /> : 'RH'}</div>
                    <div className="scan-brand-copy">
                      <strong>{displayApplicationName}</strong>
                      <div className="scan-date-time">
                        <span className="scan-date">{scanClock.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: settings.timezone })}</span>
                        <span className="scan-clock">{scanClock.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: settings.timezone })}</span>
                      </div>
                    </div>
                  </div>
                  <div className="scan-header-actions">
                    <div className={`connection-chip ${connected ? 'is-online' : 'is-offline'}`}><span />{connected ? 'Online' : 'Offline'}</div>
                    <button className="button scan-manual-button" type="button" onClick={() => requestScannerMenu('manual-attendance')}>Absensi Manual</button>
                    <button className="scan-menu-trigger" type="button" aria-label="Buka menu dengan PIN" onClick={() => requestScannerMenu('dashboard')}><span className="hamburger-icon" aria-hidden="true"><i /><i /><i /></span></button>
                  </div>
                </div>
                <div className={`scan-welcome${lastScan ? ' scan-welcome-feedback' : ''}`} aria-live="polite"><span className="scan-welcome-track">{lastScan || settings.scan_welcome_message}</span></div>
              </header>

              <div className="scan-camera-shell">
                <div ref={cameraFrameRef} className={`scan-camera-frame ${cameraActive ? 'camera-live' : ''}`}>
                  <video
                    ref={videoRef}
                    className="camera-video"
                    autoPlay
                    muted
                    playsInline
                    style={{
                      width: Math.abs(cameraRotation) === 90 && cameraFrameSize.height
                        ? `${cameraFrameSize.height}px`
                        : undefined,
                      height: Math.abs(cameraRotation) === 90 && cameraFrameSize.width
                        ? `${cameraFrameSize.width}px`
                        : undefined,
                      transform: `translate(-50%, -50%) scaleX(${scannerPreferences.cameraFacing === 'user' && scannerPreferences.cameraMirror ? -1 : 1}) rotate(${cameraRotation}deg)`,
                    }}
                  />
                  <div
                    className={`camera-control-panel${cameraControlsExpanded ? ' is-expanded' : ''}`}
                    aria-label="Kontrol kamera"
                    onPointerDownCapture={() => setCameraControlsActivity((activity) => activity + 1)}
                    onKeyDownCapture={() => setCameraControlsActivity((activity) => activity + 1)}
                  >
                    <button
                      type="button"
                      className="camera-controls-toggle"
                      aria-expanded={cameraControlsExpanded}
                      aria-label={cameraControlsExpanded ? 'Tutup kontrol kamera' : 'Buka kontrol kamera'}
                      onClick={() => setCameraControlsExpanded((expanded) => !expanded)}
                    >Kamera</button>
                    {scannerAttendanceMode === 'regular' && <SearchableDropdown
                      className="camera-session-dropdown"
                      ariaLabel="Sesi absensi"
                      value={attendanceSessionMode}
                      options={[
                        { value: 'auto', label: 'Otomatis' },
                        { value: 'check_in', label: 'Masuk' },
                        { value: 'check_out', label: 'Pulang' },
                        { value: 'permission_check_out', label: 'Izin Pulang' },
                        { value: 'permission_out', label: 'Izin Keluar' },
                        { value: 'permission_in', label: 'Masuk Kembali' },
                      ]}
                      placeholder="Pilih sesi"
                      searchPlaceholder="Cari sesi absensi"
                      showSearch={false}
                      onChange={(value) => {
                        setCameraControlsActivity((activity) => activity + 1);
                        setAttendanceSessionMode(
                          value === 'check_in' ||
                          value === 'check_out' ||
                          value === 'permission_check_out' ||
                          value === 'permission_out' ||
                          value === 'permission_in'
                            ? value
                            : 'auto',
                        );
                      }}
                    />}
                    {cameraControlsExpanded && <>
                      <SearchableDropdown
                        className="camera-session-dropdown camera-facing-dropdown"
                        ariaLabel="Pilih kamera depan atau belakang"
                        value={scannerPreferences.cameraFacing}
                        options={[
                          { value: 'environment', label: 'Kamera Belakang' },
                          { value: 'user', label: 'Kamera Depan' },
                        ]}
                        placeholder="Pilih kamera"
                        searchPlaceholder="Cari kamera"
                        showSearch={false}
                        onChange={(value) => {
                          setCameraControlsActivity((activity) => activity + 1);
                          void updateScannerPreferences({
                            ...scannerPreferencesRef.current,
                            cameraFacing: value === 'user' ? 'user' : 'environment',
                          });
                        }}
                      />
                      <div className="camera-rotation-mode" role="group" aria-label="Mode rotasi kamera">
                        <button
                          type="button"
                          className={scannerPreferences.cameraRotationMode === 'auto' ? 'is-selected' : ''}
                          aria-pressed={scannerPreferences.cameraRotationMode === 'auto'}
                          onClick={() => void updateScannerPreferences({
                            ...scannerPreferencesRef.current,
                            cameraRotationMode: 'auto',
                          })}
                        >Auto</button>
                        <button
                          type="button"
                          className={scannerPreferences.cameraRotationMode === 'manual' ? 'is-selected' : ''}
                          aria-pressed={scannerPreferences.cameraRotationMode === 'manual'}
                          onClick={() => void updateScannerPreferences({
                            ...scannerPreferencesRef.current,
                            cameraRotationMode: 'manual',
                          })}
                        >Manual</button>
                      </div>
                      {scannerPreferences.cameraRotationMode === 'manual' && (
                        <button
                          type="button"
                          aria-label="Putar kamera 90 derajat searah jarum jam"
                          onClick={() => void updateScannerPreferences({
                            ...scannerPreferencesRef.current,
                            cameraManualRotation: rotateCameraByQuarterTurn(cameraRotationRef.current),
                          })}
                        >Putar 90° · {cameraRotation}°</button>
                      )}
                      {scannerPreferences.cameraFacing === 'user' && (
                        <button
                          type="button"
                          aria-label="Mirror kamera depan"
                          aria-pressed={scannerPreferences.cameraMirror}
                          className={scannerPreferences.cameraMirror ? 'is-selected' : ''}
                          onClick={() => void updateScannerPreferences({
                            ...scannerPreferencesRef.current,
                            cameraMirror: !scannerPreferencesRef.current.cameraMirror,
                          })}
                        >Mirror {scannerPreferences.cameraMirror ? 'ON' : 'OFF'}</button>
                      )}
                    </>}
                  </div>
                  {cameraActive && <div className="scan-target"><span className="scan-target-line" /></div>}
                  {!cameraActive && (
                    <div className="scan-camera-paused">
                      <span aria-live="polite">{cameraStarting ? 'Membuka kamera…' : 'Kamera dijeda'}</span>
                      <button
                        type="button"
                        className="scan-camera-reopen"
                        disabled={cameraStarting}
                        onClick={() => void startCamera(scannerPreferencesRef.current)}
                      >{cameraStarting ? 'Menyiapkan kamera…' : 'Buka kamera'}</button>
                    </div>
                  )}
                  <ScanHistoryToolbar
                    placement="camera"
                    pendingCount={pendingCount}
                    eventMode={scannerAttendanceMode === 'event'}
                    exportBusy={offlineExportBusy}
                    onAttendanceModeChange={requestAttendanceModeChange}
                    onExport={() => void saveOfflineHistoryExcel()}
                    onShare={() => void shareOfflineHistoryExcel()}
                    onReset={() => requestScannerMenu('reset-history')}
                  />
                </div>
              </div>

              {scannerPreferences.usbScannerEnabled && <form className="scanner-wedge-form" onSubmit={submitWedge}>
                <label htmlFor="scanner-wedge-code">Scanner barcode USB / Bluetooth</label>
                <div className="scanner-wedge-controls">
                  <input
                    ref={scannerWedgeInputRef}
                    id="scanner-wedge-code"
                    value={manualCode}
                    onChange={(event) => handleWedgeChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') return;
                      event.preventDefault();
                      if (wedgeTimerRef.current) window.clearTimeout(wedgeTimerRef.current);
                      wedgeTimerRef.current = undefined;
                      processWedgeCode(event.currentTarget.value);
                    }}
                    placeholder="Fokuskan bidang ini, lalu scan kartu"
                    autoComplete="off"
                    autoFocus
                  />
                </div>
              </form>}

              <section className="scan-history-card">
                <ScanHistoryToolbar
                  placement="history"
                  pendingCount={pendingCount}
                  eventMode={scannerAttendanceMode === 'event'}
                  exportBusy={offlineExportBusy}
                  onAttendanceModeChange={requestAttendanceModeChange}
                  onExport={() => void saveOfflineHistoryExcel()}
                  onShare={() => void shareOfflineHistoryExcel()}
                  onReset={() => requestScannerMenu('reset-history')}
                />
                <LocalQueueList
                  schoolId={session.school.id}
                  refreshKey={`${lastScan}:${historyResetVersion}:${queueRefreshVersion}`}
                  timeZone={settings.timezone}
                  eventOnly={scannerAttendanceMode === 'event'}
                  eventId={attendanceEventId}
                  headerless
                />
              </section>
              {scanPopup && <div className="scan-feedback-layer" aria-live={scanPopup.success ? 'polite' : 'assertive'}>
                <div key={scanPopup.id} className={`scan-feedback-popup ${scanPopup.success ? 'success' : 'error'}`} role={scanPopup.success ? 'status' : 'alert'}>{scanPopup.message}</div>
              </div>}

            </section>
          )}

          {page === 'reports' && can('attendance.view') && <ReportDashboardPanel
            reportRows={reportRows}
            employeeReportRows={employeeReportRows}
            permissionRows={permissionReportRows}
            participants={participants}
            classrooms={classrooms}
            employees={allStaffRows.map((staff) => ({
              id: String(staff.id),
              display_name: staff.name,
              position: staff.position,
              is_active: staff.active,
            }))}
            reportRangeFrom={reportRangeFrom}
            reportRangeTo={reportRangeTo}
            today={dashboardTodayDate}
            timeZone={session?.school.timezone ?? 'Asia/Jakarta'}
            weeklySchedules={settings.weekly_schedules}
            holidays={settings.holidays}
            canExport={can('attendance.export')}
            canEdit={can('attendance.edit')}
            onRangeChange={(from, to) => {
              setReportRangeFrom(from);
              setReportRangeTo(to);
              setReportMonth(from.slice(0, 7));
            }}
            onDownload={(options) => void downloadAttendanceExcel(options)}
            onAddAttendance={(target = 'participant') => {
              setManualAttendanceTarget(scannerAttendanceMode === 'event' ? 'participant' : target);
              setManualClassroomId('');
              setManualParticipantId('');
              setManualAttendanceOpen(true);
            }}
            onClearTargets={(targetIds, personType) => deleteReportEntries(
              (personType === 'employee' ? employeeReportRows : reportRows)
                .filter((row) => targetIds.includes(String(row.participant_id)) &&
                  row.attendance_date >= reportRangeFrom &&
                  row.attendance_date <= reportRangeTo)
                .map(({ participant_id, attendance_date }) => ({
                  participant_id,
                  attendance_date,
                  person_type: personType,
                })),
            )}
            onClearAttendanceEntries={(entries, note) => deleteReportEntries(entries, note)}
            onUpdateAttendance={(payload) => updateReportAttendance(payload)}
            onApplyBulkAttendance={updateReportAttendanceBulk}
            onLoadIndividualMonth={loadIndividualMonthReport}
          />}
          {page === 'reports' && can('attendance.view') && false && (
            <section className="report-page">
              <div className="heading-actions no-print" role="tablist" aria-label="Jenis rekap">
                <button
                  type="button"
                  role="tab"
                  aria-selected={reportView === 'attendance'}
                  className={`button ${reportView === 'attendance' ? 'primary' : 'secondary'}`}
                  onClick={() => setReportView('attendance')}
                >Rekap absensi</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={reportView === 'permissions'}
                  className={`button ${reportView === 'permissions' ? 'primary' : 'secondary'}`}
                  onClick={() => setReportView('permissions')}
                >Rekap izin keluar</button>
              </div>
              <form className="filter-form panel no-print" onSubmit={(event) => void loadReport(event)}>
                <label>Periode rekap<SearchableDropdown value={reportPeriod} options={[{value:'monthly',label:'Bulanan'}, {value:'daily',label:'Harian'}]} placeholder="Pilih periode" searchPlaceholder="Cari periode" ariaLabel="Pilih periode rekap" onChange={(value) => setReportPeriod(value as 'daily' | 'monthly')} /></label>
                <label>{reportPeriod === 'daily' ? 'Tanggal' : 'Bulan'}<input type={reportPeriod === 'daily' ? 'date' : 'month'} required value={reportPeriod === 'daily' ? reportDate : reportMonth} onChange={(event) => reportPeriod === 'daily' ? setReportDate(event.target.value) : setReportMonth(event.target.value)} /></label>
                <label>Kelas<SearchableDropdown value={reportClassroom} options={[{value:'',label:'Semua kelas'}, ...classrooms.map((item) => ({value:item.id,label:item.name}))]} placeholder="Pilih kelas" searchPlaceholder="Cari kelas" ariaLabel="Pilih kelas" onChange={setReportClassroom} /></label>
                <div className="heading-actions">
                  <button className="button primary" disabled={busy}>{busy ? 'Memuat…' : 'Tampilkan'}</button>
                  {reportView === 'attendance' && can('attendance.export') && <button type="button" className="button secondary" onClick={() => downloadReport(monthlyReportRows, reportPeriod, reportPeriod === 'daily' ? reportDate : reportMonth, settings.timezone)}>Ekspor CSV {reportPeriod === 'daily' ? 'harian' : 'bulanan'}</button>}
                  {can('attendance.export') && <button type="button" className="button secondary" onClick={() => window.print()}>Cetak / PDF</button>}
                  {can('attendance.edit') && reportView === 'attendance' && selectedReportEntries.size > 0 && <button type="button" className="button danger" disabled={busy} onClick={() => void deleteReportEntries(reportRows.filter((row) => selectedReportEntries.has(`${row.attendance_date}:${row.participant_id}`)).map(({ participant_id, attendance_date }) => ({ participant_id, attendance_date })))}>Hapus terpilih ({selectedReportEntries.size})</button>}
                  {can('attendance.edit') && reportView === 'permissions' && selectedPermissionEntries.size > 0 && <button type="button" className="button danger" disabled={busy} onClick={() => void deletePermissionReportEntries([...selectedPermissionEntries])}>Hapus terpilih ({selectedPermissionEntries.size})</button>}
                </div>
              </form>
              <div className="panel report-print-area">
                <div className="print-heading"><h2>{session?.school.name ?? ''} · {reportView === 'permissions' ? 'Rekap Izin Keluar' : 'Rekap Absensi'}</h2><p>{reportPeriod === 'daily' ? reportDate : reportMonth}</p></div>
                {reportView === 'attendance' ? (
                  <div className="table-scroll"><table className="report-table"><thead><tr>{can('attendance.edit') && <th className="no-print"><input type="checkbox" aria-label="Pilih semua riwayat rekap" checked={reportRows.length > 0 && reportRows.every((row) => selectedReportEntries.has(`${row.attendance_date}:${row.participant_id}`))} onChange={(event) => setSelectedReportEntries(event.target.checked ? new Set(reportRows.map((row) => `${row.attendance_date}:${row.participant_id}`)) : new Set())} /></th>}<th>No</th><th>Nama</th><th>Kelas</th><th>Tanggal</th><th>Masuk</th><th>Menit telat</th><th>Keluar</th><th>Selisih menit keluar</th>{reportPeriod === 'monthly' && <><th>Total kehadiran bulanan</th><th>Total menit telat bulanan</th><th>Total selisih menit keluar bulanan</th></>}{can('attendance.edit') && <th className="no-print">Aksi</th>}</tr></thead><tbody>
                    {monthlyReportRows.map((row, index) => <tr key={`${row.attendance_date}-${row.participant_id}-${index}`}>{can('attendance.edit') && <td className="no-print"><input type="checkbox" aria-label={`Pilih rekap ${formatDisplayName(row.participant_name)} tanggal ${row.attendance_date}`} checked={selectedReportEntries.has(`${row.attendance_date}:${row.participant_id}`)} onChange={(event) => setSelectedReportEntries((current) => { const next = new Set(current); const key = `${row.attendance_date}:${row.participant_id}`; if (event.target.checked) next.add(key); else next.delete(key); return next; })} /></td>}<td>{index + 1}</td><td>{formatDisplayName(row.participant_name)}</td><td>{row.classroom_name}</td><td>{row.attendance_date}</td><td>{toLocalTime(row.check_in_at, settings.timezone)}</td><td>{row.late_minutes ?? row.menit_terlambat ?? 0}</td><td>{toLocalTime(row.check_out_at, settings.timezone)}</td><td>{formatCheckoutDifference(row.checkout_diff_minutes)}</td>{reportPeriod === 'monthly' && <><td>{row.monthly_attendance_count}</td><td>{formatMinutesTotal(row.monthly_late_minutes)}</td><td>{formatCheckoutDifference(row.monthly_checkout_diff_minutes)}</td></>}{can('attendance.edit') && <td className="no-print"><button type="button" className="button danger small" disabled={busy} onClick={() => void deleteReportEntries([{ participant_id: row.participant_id, attendance_date: row.attendance_date }])}>Hapus</button></td>}</tr>)}
                    {!monthlyReportRows.length && <tr><td colSpan={(reportPeriod === 'daily' ? 8 : 11) + (can('attendance.edit') ? 2 : 0)} className="empty">Belum ada data untuk {reportPeriod === 'daily' ? 'tanggal' : 'bulan'} dan filter ini.</td></tr>}
                  </tbody></table></div>
                ) : (
                  <div className="table-scroll"><table className="report-table"><thead><tr>{can('attendance.edit') && <th className="no-print"><input type="checkbox" aria-label="Pilih semua riwayat izin keluar" checked={permissionReportRows.length > 0 && permissionReportRows.every((row) => selectedPermissionEntries.has(row.id))} onChange={(event) => setSelectedPermissionEntries(event.target.checked ? new Set(permissionReportRows.map((row) => row.id)) : new Set())} /></th>}<th>No</th><th>Nama</th><th>Kelas</th><th>Tanggal</th><th>Izin keluar</th><th>Masuk kembali</th><th>Durasi keluar</th>{reportPeriod === 'monthly' && <><th>Total durasi keluar bulanan</th><th>Total keluar bulanan</th></>}{can('attendance.edit') && <th className="no-print">Aksi</th>}</tr></thead><tbody>
                    {monthlyPermissionReportRows.map((row, index) => <tr key={row.id}>{can('attendance.edit') && <td className="no-print"><input type="checkbox" aria-label={`Pilih izin keluar ${formatDisplayName(row.participant_name)} tanggal ${row.attendance_date}`} checked={selectedPermissionEntries.has(row.id)} onChange={(event) => setSelectedPermissionEntries((current) => { const next = new Set(current); if (event.target.checked) next.add(row.id); else next.delete(row.id); return next; })} /></td>}<td>{index + 1}</td><td>{formatDisplayName(row.participant_name)}</td><td>{row.classroom_name}</td><td>{row.attendance_date}</td><td>{toLocalTime(row.permission_out_at, settings.timezone)}</td><td>{toLocalTime(row.permission_in_at, settings.timezone)}</td><td>{formatDurationMinutes(row.duration_minutes)}</td>{reportPeriod === 'monthly' && <><td>{formatDurationMinutes(row.monthly_duration_minutes)}</td><td>{row.monthly_permission_count}</td></>}{can('attendance.edit') && <td className="no-print"><button type="button" className="button danger small" disabled={busy} onClick={() => void deletePermissionReportEntries([row.id])}>Hapus</button></td>}</tr>)}
                    {!monthlyPermissionReportRows.length && <tr><td colSpan={(reportPeriod === 'daily' ? 7 : 9) + (can('attendance.edit') ? 2 : 0)} className="empty">Belum ada data izin keluar untuk {reportPeriod === 'daily' ? 'tanggal' : 'bulan'} dan filter ini.</td></tr>}
                  </tbody></table></div>
                )}
              </div>
            </section>
          )}

          {page === 'academic-years' && can('participants.view') && <section>
            <AcademicYearManager
              years={academicYears}
              activeYear={activeAcademicYear}
              canEdit={can('participants.edit')}
              busy={academicYearBusy}
              error={academicYearError}
              onCreate={createAcademicYear}
              onEdit={updateAcademicYearDates}
              onDelete={deleteAcademicYear}
            />
          </section>}

          {(page === 'participants' || page === 'classrooms' || page === 'extracurriculars' || page === 'roles') && (
            <section>
              {page === 'classrooms' && can('participants.view') && <div className="classroom-page">
                <div className="classroom-toolbar">
                  <label className="classroom-search">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
                    <input type="search" value={classroomSearch} onChange={(event) => setClassroomSearch(event.target.value)} placeholder="Cari nama kelas atau wali kelas" />
                  </label>
                  <div className="participant-filter-wrap">
                    <button type="button" className="participant-filter-button" aria-expanded={classroomFilterOpen} onClick={() => setClassroomFilterOpen((open) => !open)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9m4 0h3M4 17h3m4 0h9M13 4v6M7 14v6"/></svg>
                      <span>Filter</span>
                    </button>
                    {classroomFilterOpen && <div className="participant-filter-popover">
                      <div className="participant-filter-head"><strong>Filter</strong><button type="button" onClick={() => setClassroomStatusFilter('all')}>Reset</button></div>
                      <label>Status<SearchableDropdown value={classroomStatusFilter} options={[{value:'all',label:'Semua status'}, {value:'active',label:'Aktif'}, {value:'inactive',label:'Nonaktif'}]} placeholder="Semua status" searchPlaceholder="Cari status" ariaLabel="Filter status kelas" onChange={(value) => setClassroomStatusFilter(value as 'all' | 'active' | 'inactive')} /></label>
                      <div className="participant-filter-footer"><button type="button" className="button secondary" onClick={() => setClassroomStatusFilter('all')}>Bersihkan</button><button type="button" className="button primary" onClick={() => setClassroomFilterOpen(false)}>Selesai</button></div>
                    </div>}
                  </div>
                  {can('participants.edit') && <button type="button" className="button primary classroom-add" onClick={openNewClassroom}>+ Tambah Kelas</button>}
                </div>
                <div className="classroom-table-wrap">
                  <table className="classroom-data-table">
                    <thead><tr><th>No</th><th>Nama Kelas</th><th>Tingkat Kelas</th><th>Jurusan / Jenis Kelas</th><th>Wali Kelas</th><th>Status</th>{can('participants.edit') && <th>Aksi</th>}</tr></thead>
                    <tbody>
                      {classrooms
                        .filter((classroom) => {
                          const metadata = readClassroomMetadata(session ? String(session.school.id) : '', activeAcademicYear);
                          const extra = metadata[String(classroom.id)];
                          const teacherName = extra?.teacher_name ?? classroom.teacher_name ?? '';
                          const query = classroomSearch.trim().toLocaleLowerCase('id');
                          return !query || classroom.name.toLocaleLowerCase('id').includes(query) || teacherName.toLocaleLowerCase('id').includes(query);
                        })
                        .filter((classroom) => {
                          if (classroomStatusFilter === 'all') return true;
                          const metadata = readClassroomMetadata(session ? String(session.school.id) : '', activeAcademicYear);
                          const extra = metadata[String(classroom.id)];
                          const active = extra?.is_active !== undefined ? Boolean(Number(extra.is_active)) : classroom.is_active !== false;
                          return classroomStatusFilter === 'active' ? active : !active;
                        })
                        .map((classroom, index) => {
                          const metadata = readClassroomMetadata(session ? String(session.school.id) : '', activeAcademicYear);
                          const extra = metadata[String(classroom.id)];
                          const grade = extra?.grade_level ?? classroom.grade_level ?? '-';
                          const type = extra?.type ?? classroom.type ?? classroom.unit_name ?? '-';
                          const teacher = extra?.teacher_name ?? classroom.teacher_name ?? '-';
                          const active = extra?.is_active !== undefined ? Boolean(Number(extra.is_active)) : classroom.is_active !== false;
                          return <tr key={classroom.id}>
                            <td>{index + 1}</td>
                            <td><strong>{classroom.name}</strong></td>
                            <td>{grade}</td>
                            <td>{type}</td>
                            <td>{teacher}</td>
                            <td><span className={`classroom-status ${active ? 'active' : 'inactive'}`}>{active ? 'Aktif' : 'Nonaktif'}</span></td>
                            {can('participants.edit') && <td><div className="classroom-actions"><button type="button" className="extracurricular-action edit" aria-label={`Edit ${classroom.name}`} onClick={() => openEditClassroom(classroom)}><TableActionIcon kind="edit" /></button>{can('participants.delete') && <button type="button" className="extracurricular-action delete" aria-label={`Hapus ${classroom.name}`} onClick={() => void deleteClassroom(classroom)}><TableActionIcon kind="delete" /></button>}</div></td>}
                          </tr>;
                        })}
                      {!classrooms.length && <tr><td colSpan={can('participants.edit') ? 7 : 6} className="empty">Belum ada data kelas.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>}
              {page === 'extracurriculars' && can('participants.view') && <div className="extracurricular-page">
                <div className="extracurricular-toolbar">
                  <label className="extracurricular-search">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
                    <input type="search" value={extracurricularSearch} onChange={(event) => setExtracurricularSearch(event.target.value)} placeholder="Cari nama ekskul atau pembina" />
                  </label>
                  <div className="extracurricular-filter-wrap">
                    <button type="button" className="extracurricular-filter" aria-expanded={extracurricularFilterOpen} onClick={() => setExtracurricularFilterOpen((open) => !open)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M8 14v6"/></svg>
                      <span>Filter</span>
                    </button>
                    {extracurricularFilterOpen && <div className="extracurricular-filter-popover">
                      <div className="extracurricular-filter-head"><strong>Filter</strong><button type="button" onClick={() => setExtracurricularFilterCategory([])}>Reset</button></div>
                      <label>Kategori
                        <div className="extracurricular-filter-selected">
                          {extracurricularFilterCategory.length
                            ? extracurricularFilterCategory.map((category) => <button type="button" key={category} onClick={() => setExtracurricularFilterCategory((current) => current.filter((item) => item !== category))}>{category} ×</button>)
                            : <span>Semua</span>}
                        </div>
                      </label>
                      <label className="extracurricular-filter-search"><span>⌕</span><input type="search" value={extracurricularFilterSearch} onChange={(event) => setExtracurricularFilterSearch(event.target.value)} placeholder="Cari kategori" /></label>
                      <label className="extracurricular-filter-all"><input type="checkbox" checked={extracurricularFilterCategory.length === extracurricularCategories.length} onChange={(event) => setExtracurricularFilterCategory(event.target.checked ? [...extracurricularCategories] : [])} /><span>Pilih Semua</span><small>{extracurricularFilterCategory.length} dari {extracurricularCategories.length} dipilih</small></label>
                      <div className="extracurricular-filter-options">
                        {extracurricularCategories.filter((category) => category.toLocaleLowerCase('id').includes(extracurricularFilterSearch.trim().toLocaleLowerCase('id'))).map((category) => <label key={category} className={extracurricularFilterCategory.includes(category) ? 'is-selected' : ''}><input type="checkbox" checked={extracurricularFilterCategory.includes(category)} onChange={(event) => setExtracurricularFilterCategory((current) => event.target.checked ? [...current, category] : current.filter((item) => item !== category))} /><span>{category}</span></label>)}
                      </div>
                      <div className="extracurricular-filter-footer"><span>{extracurricularFilterCategory.length} dari {extracurricularCategories.length} dipilih</span><div><button type="button" className="button secondary" onClick={() => setExtracurricularFilterCategory([])}>Bersihkan</button><button type="button" className="button primary" onClick={() => setExtracurricularFilterOpen(false)}>Selesai</button></div></div>
                    </div>}
                  </div>
                  {can('participants.edit') && <button type="button" className="button primary extracurricular-add" onClick={openNewExtracurricular}>+ Tambah Ekstrakurikuler</button>}
                </div>
                <div className="extracurricular-table-wrap">
                  <table className="extracurricular-table">
                    <thead><tr><th>No</th><th>Ekstrakurikuler</th><th>Pembina</th><th>Jadwal</th><th>Kuota</th><th>Deskripsi</th><th>Aksi</th></tr></thead>
                    <tbody>
                      {extracurriculars
                        .filter((item) => (!extracurricularFilterCategory.length || extracurricularFilterCategory.includes(item.category ?? '')))
                        .filter((item) => {
                          const query = extracurricularSearch.trim().toLocaleLowerCase('id');
                          return !query || item.name.toLocaleLowerCase('id').includes(query) || (item.instructor_name ?? '').toLocaleLowerCase('id').includes(query);
                        })
                        .map((item, index) => <tr key={item.id}>
                          <td>{index + 1}</td>
                          <td><strong>{item.name}</strong><small className="extracurricular-category">{item.category || 'Ekstrakurikuler'}</small></td>
                          <td><strong>{item.instructor_name || '-'}</strong><small>{item.instructor_type === 'external' ? 'Pembina Eksternal' : 'Pembina Internal'}</small></td>
                          <td><strong>{item.day || '-'}</strong><small>{item.start_time && item.end_time ? `${item.start_time}–${item.end_time} WIB` : '-'}</small></td>
                          <td>{item.quota ? `${item.quota} orang` : '-'}</td>
                          <td><span data-tooltip={item.description || '-'}>{item.description ? (item.description.length > 24 ? `${item.description.slice(0, 24)}…` : item.description) : '-'}</span></td>
                          <td><div className="extracurricular-actions"><button type="button" className="extracurricular-action view" aria-label={`Detail ${item.name}`} onClick={() => setExtracurricularDetail(item)}><TableActionIcon kind="view" /></button>{can('participants.edit') && <button type="button" className="extracurricular-action edit" aria-label={`Edit ${item.name}`} onClick={() => openEditExtracurricular(item)}><TableActionIcon kind="edit" /></button>}{can('participants.delete') && <button type="button" className="extracurricular-action delete" aria-label={`Hapus ${item.name}`} onClick={() => void deleteExtracurricular(item)}><TableActionIcon kind="delete" /></button>}</div></td>
                        </tr>)}
                      {!extracurriculars.length && <tr><td colSpan={7} className="empty">Belum ada data ekstrakurikuler.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>}
              {classroomModalOpen && createPortal(
                <div className="extracurricular-modal-backdrop" role="presentation">
                  <form className="classroom-modal" onSubmit={(event) => void saveClassroom(event)} role="dialog" aria-modal="true" aria-labelledby="classroom-modal-title">
                    <div className="extracurricular-form-heading">
                      <div><span>‹</span><h2 id="classroom-modal-title">{classroomForm.id ? 'Edit Kelas' : 'Tambah Kelas'}</h2></div>
                      <button type="button" aria-label="Tutup form kelas" onClick={closeClassroomModal}>×</button>
                    </div>
                    <div className="classroom-modal-grid">
                      <label>Nama Kelas*<input required maxLength={100} value={classroomForm.name} onChange={(event) => setClassroomForm((current) => ({ ...current, name: event.target.value }))} placeholder="Contoh: Kelas 7A" /></label>
                      <label>Tingkatan Kelas*<SearchableDropdown required value={classroomForm.grade_level} options={['7', '8', '9', '10', '11', '12'].map((grade) => ({ value: grade, label: `Kelas ${grade}` }))} placeholder="Pilih tingkatan" searchPlaceholder="Cari tingkatan" ariaLabel="Pilih tingkatan kelas" onChange={(grade) => setClassroomForm((current) => ({ ...current, grade_level: grade }))} /></label>
                      <label>Jurusan / Jenis Kelas*<input required maxLength={100} value={classroomForm.type} onChange={(event) => setClassroomForm((current) => ({ ...current, type: event.target.value }))} placeholder="Ketik jurusan atau jenis kelas" /></label>
                      <label>Wali Kelas<SearchableDropdown value={classroomForm.teacher_name} options={employeeOptionsWithCurrentSelection(classroomForm.teacher_name)} placeholder="Pilih wali kelas (opsional)" searchPlaceholder="Cari nama pegawai" ariaLabel="Pilih wali kelas dari Data Pegawai" onChange={(teacherName) => setClassroomForm((current) => ({ ...current, teacher_name: teacherName }))} /></label>
                      <label className="classroom-active-toggle"><input type="checkbox" checked={classroomForm.is_active} onChange={(event) => setClassroomForm((current) => ({ ...current, is_active: event.target.checked }))} /><span>Status kelas aktif</span></label>
                    </div>
                    <div className="extracurricular-form-footer"><p><i>*</i> Kolom bertanda * wajib diisi</p><div><button type="button" className="button secondary" onClick={closeClassroomModal}>Batal</button><button className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : classroomForm.id ? 'Simpan Perubahan' : 'Simpan Kelas'}</button></div></div>
                  </form>
                </div>,
                document.body,
              )}
              {extracurricularDetail && createPortal(
                <div className="extracurricular-modal-backdrop" role="presentation">
                  <section className="extracurricular-detail-modal" role="dialog" aria-modal="true" aria-labelledby="extracurricular-detail-title">
                    <div className="extracurricular-detail-heading">
                      <span className="extracurricular-detail-icon" aria-hidden="true">♜</span>
                      <div><h2 id="extracurricular-detail-title">Detail Ekstrakurikuler</h2><p>{schoolBranding?.application_name || session.school.name}</p></div>
                      <button type="button" aria-label="Tutup detail ekstrakurikuler" onClick={closeExtracurricularModals}>×</button>
                    </div>
                    <h3 className="extracurricular-detail-name">{extracurricularDetail.name}</h3>
                    <span className="extracurricular-detail-category">{extracurricularDetail.category || 'Ekstrakurikuler'}</span>
                    <div className="extracurricular-detail-grid">
                      <article><span className="extracurricular-info-icon">▣</span><div><small>Jadwal</small><strong>{extracurricularDetail.day || '-'}{extracurricularDetail.start_time && extracurricularDetail.end_time ? `, ${extracurricularDetail.start_time}–${extracurricularDetail.end_time} WIB` : ''}</strong></div></article>
                      <article><span className="extracurricular-info-icon">♙</span><div><small>Kuota</small><strong>{extracurricularDetail.quota ? `${extracurricularDetail.quota} orang (${(extracurricularDetail.member_ids ?? []).length} terisi)` : '-'}</strong></div></article>
                      <article><span className="extracurricular-info-icon">♟</span><div><small>Pembina</small><strong>{extracurricularDetail.instructor_name || '-'}</strong></div></article>
                      <article><span className="extracurricular-info-icon">▤</span><div><small>Jenis Pembina</small><strong>{extracurricularDetail.instructor_type === 'external' ? 'Pembina Eksternal' : 'Pembina Internal'}</strong></div></article>
                    </div>
                    <div className="extracurricular-description"><span>▣</span><div><small>Deskripsi</small><p>{extracurricularDetail.description || '-'}</p></div></div>
                    <div className="extracurricular-members-heading"><h3>Anggota Ekstrakurikuler</h3><span>{(extracurricularDetail.member_ids ?? []).length} peserta aktif</span></div>
                    <div className="extracurricular-member-list">
                      {(extracurricularDetail.member_ids ?? []).map((memberId) => {
                        const member = participants.find((participant) => String(participant.id) === memberId);
                        if (!member) return null;
                        const initials = member.full_name.split(/\s+/).map((word) => word[0]).join('').slice(0, 2).toUpperCase();
                        return <article key={member.id}><span className="extracurricular-avatar">{initials}</span><strong>{formatDisplayName(member.full_name)}</strong><small>{member.classroom_name || 'Tanpa kelas'}</small></article>;
                      })}
                      {!(extracurricularDetail.member_ids ?? []).length && <p className="extracurricular-empty-members">Belum ada anggota dipilih.</p>}
                    </div>
                  </section>
                </div>,
                document.body,
              )}
              {page === 'participants' && can('participants.edit') && (participantImportPreview.length > 0 || participantImportResult) && <div className="panel participant-import">
                {participantImportPreview.length > 0 && <div className="import-preview">
                  <div className="section-title">
                    <div><h3>Pratinjau {participantImportPreview.length} baris</h3><p className="muted">Kelas yang dipilih akan memakai ID kelas sekolah yang valid. Baris yang tidak ingin diimpor dapat dihapus dari pratinjau.</p></div>
                    <div className="heading-actions">
                      <button type="button" className="button primary" disabled={busy || invalidImportRowCount > 0} onClick={() => void submitParticipantImport()}>
                        {busy ? 'Menyimpan…' : `Simpan ${participantImportPreview.length} peserta`}
                      </button>
                      <button type="button" className="button secondary" disabled={busy} onClick={() => { setParticipantImportPreview([]); setParticipantImportResult(null); }}>Batal</button>
                    </div>
                  </div>
                  {invalidImportRowCount > 0 && <p className="import-preview-warning">Perbaiki {invalidImportRowCount} baris: lengkapi nama/kelas, batasi NISN maksimal 10 digit dan No. HP 13 digit, atau hapus NISN/QR/Barcode yang bentrok.</p>}
                  <div className="table-scroll"><table className="import-preview-table"><thead><tr><th>Baris</th><th>Nama</th><th>NISN</th><th>Tempat Lahir</th><th>Tanggal Lahir</th><th>Jenis Kelamin</th><th>Alamat</th><th>Kelas</th><th>QR / Barcode</th><th>No. HP</th><th>Aksi</th></tr></thead><tbody>
                    {participantImportPreview.map((row) => <tr key={row.source_row}>
                      <td>{row.source_row}</td>
                      <td><input aria-label={`Nama peserta baris ${row.source_row}`} maxLength={150} value={row.full_name} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, full_name: event.target.value } : item));
                      }} /></td>
                      <td><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`NISN baris ${row.source_row}`} maxLength={10} value={row.participant_code} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, participant_code: numericDigits(event.target.value).slice(0, 10) } : item));
                      }} /></td>
                      <td><input aria-label={`Tempat lahir baris ${row.source_row}`} maxLength={100} value={row.birth_place} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, birth_place: event.target.value } : item));
                      }} /></td>
                      <td><input type="date" aria-label={`Tanggal lahir baris ${row.source_row}`} value={row.birth_date} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, birth_date: event.target.value } : item));
                      }} /></td>
                      <td><select aria-label={`Jenis kelamin baris ${row.source_row}`} value={row.gender} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, gender: event.target.value } : item));
                      }}>
                        <option value="">Pilih</option><option value="Laki-laki">Laki-laki</option><option value="Perempuan">Perempuan</option>
                      </select></td>
                      <td><input aria-label={`Alamat baris ${row.source_row}`} maxLength={500} value={row.address} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, address: event.target.value } : item));
                      }} /></td>
                      <td><SearchableDropdown ariaLabel={`Kelas baris ${row.source_row}`} required value={row.classroom_id} options={classrooms.map((classroom) => ({
                        value: classroom.id,
                        label: classroom.name,
                        detail: `${classroom.unit_name ? `${classroom.unit_name} · ` : ''}ID ${classroom.id}`,
                      }))} placeholder="Pilih kelas" searchPlaceholder="Cari kelas" onChange={(value) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, classroom_id: value } : item));
                      }} /></td>
                      <td><input aria-label={`QR atau barcode baris ${row.source_row}`} maxLength={160} value={row.qr_code} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, qr_code: event.target.value } : item));
                      }} /></td>
                      <td><input aria-label={`Nomor WA peserta baris ${row.source_row}`} type="text" inputMode="numeric" pattern="[0-9]*" maxLength={13} value={row.participant_phone} onChange={(event) => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.map((item) => item.source_row === row.source_row ? { ...item, participant_phone: numericDigits(event.target.value).slice(0, 13) } : item));
                      }} /></td>
                      <td><button type="button" className="button danger small" disabled={busy} onClick={() => {
                        setParticipantImportResult(null);
                        setParticipantImportPreview((current) => current.filter((item) => item.source_row !== row.source_row));
                      }}>Hapus baris</button></td>
                    </tr>)}
                  </tbody></table></div>
                </div>}
                {participantImportResult && <div className="import-result" role="status">
                  <strong>{participantImportResult.imported} peserta berhasil ditambahkan; {participantImportResult.skipped} baris dilewati.</strong>
                  {participantImportResult.results.some((item) => item.status === 'skipped') && <ul>
                    {participantImportResult.results.filter((item) => item.status === 'skipped').slice(0, 20).map((item) => (
                      <li key={`${item.row}-${item.participant_code ?? 'baris'}`}>Baris {item.row}{item.participant_code ? ` (${item.participant_code})` : ''}: {item.reason}</li>
                    ))}
                    {participantImportResult.skipped > 20 && <li>Dan {participantImportResult.skipped - 20} baris lainnya.</li>}
                  </ul>}
                </div>}
              </div>}
              {page === 'participants' && scheduleParticipantId && createPortal(
                <div className="participant-modal-backdrop" role="presentation" onMouseDown={(event) => {
                  if (event.target === event.currentTarget) setScheduleParticipantId('');
                }}>
                  <section className="participant-modal participant-schedule-modal" role="dialog" aria-modal="true" aria-labelledby="participant-schedule-modal-title">
                    <div className="participant-modal-heading">
                      <div>
                        <h2 id="participant-schedule-modal-title">Jadwal khusus: {formatDisplayName(participants.find((item) => item.id === scheduleParticipantId)?.full_name)}</h2>
                      </div>
                      <button type="button" className="participant-modal-close" aria-label="Tutup jadwal khusus" onClick={() => setScheduleParticipantId('')}>×</button>
                    </div>
                    <div className="participant-schedule-grid">{weekDays.flatMap((name, weekday) => {
                      const schedule = settings.weekly_schedules.find((item) => Number(item.weekday) === weekday);
                      const workingDay = schedule
                        ? Boolean(Number(schedule.is_working_day))
                        : weekday >= 1 && weekday <= 5;
                      if (!workingDay) return [];
                      return [
                        <label key={`${weekday}-check-in`}>{name} · Masuk
                          <ClockTimePicker ariaLabel={`${name} masuk`} value={scheduleOverrides[weekday] ?? ''} onChange={(value) => setScheduleOverrides((current) => ({ ...current, [weekday]: value }))} />
                        </label>,
                        <label key={`${weekday}-check-out`}>{name} · Pulang
                          <ClockTimePicker ariaLabel={`${name} pulang`} value={scheduleCheckOutOverrides[weekday] ?? ''} onChange={(value) => setScheduleCheckOutOverrides((current) => ({ ...current, [weekday]: value }))} />
                        </label>,
                      ];
                    })}</div>
                    <div className="participant-modal-actions">
                      <button type="button" className="button secondary" onClick={() => setScheduleParticipantId('')}>Batal</button>
                      <button type="button" className="button primary" disabled={busy} onClick={() => void saveParticipantSchedule()}>{busy ? 'Menyimpan…' : 'Simpan jadwal khusus'}</button>
                    </div>
                  </section>
                </div>,
                document.body,
              )}
              {page === 'roles' && scheduleEmployeeId && createPortal(
                <div className="participant-modal-backdrop" role="presentation">
                  <section className="participant-modal participant-schedule-modal" role="dialog" aria-modal="true" aria-labelledby="employee-schedule-modal-title">
                    <div className="participant-modal-heading">
                      <div>
                        <h2 id="employee-schedule-modal-title">Jadwal khusus: {formatDisplayName(employeeRows.find((item) => String(item.id) === scheduleEmployeeId)?.name)}</h2>
                      </div>
                      <button type="button" className="participant-modal-close" aria-label="Tutup jadwal khusus pegawai" onClick={closeEmployeeSchedule}>×</button>
                    </div>
                    <div className="participant-schedule-grid">{weekDays.flatMap((name, weekday) => {
                      const schedule = settings.weekly_schedules.find((item) => Number(item.weekday) === weekday);
                      const workingDay = schedule
                        ? Boolean(Number(schedule.is_working_day))
                        : weekday >= 1 && weekday <= 5;
                      if (!workingDay) return [];
                      return [
                        <label key={`${weekday}-employee-check-in`}>{name} · Masuk
                          <ClockTimePicker ariaLabel={`${name} masuk`} value={scheduleOverrides[weekday] ?? ''} onChange={(value) => setScheduleOverrides((current) => ({ ...current, [weekday]: value }))} />
                        </label>,
                        <label key={`${weekday}-employee-check-out`}>{name} · Pulang
                          <ClockTimePicker ariaLabel={`${name} pulang`} value={scheduleCheckOutOverrides[weekday] ?? ''} onChange={(value) => setScheduleCheckOutOverrides((current) => ({ ...current, [weekday]: value }))} />
                        </label>,
                      ];
                    })}</div>
                    <div className="participant-modal-actions">
                      <button type="button" className="button secondary" onClick={closeEmployeeSchedule}>Batal</button>
                      <button type="button" className="button primary" disabled={busy} onClick={() => void saveEmployeeSchedule()}>{busy ? 'Menyimpan…' : 'Simpan jadwal khusus'}</button>
                    </div>
                  </section>
                </div>,
                document.body,
              )}
              {page === 'participants' && <div className="panel">
                <div className="participant-toolbar">
                  <label className="participant-search">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
                    <input type="search" value={participantSearch} onChange={(event) => { setParticipantSearch(event.target.value); setParticipantTablePage(1); }} placeholder="Cari nama atau NISN" />
                  </label>
                  <div className="participant-filter-wrap">
                    <button type="button" className="participant-filter-button" aria-expanded={participantFilterOpen} onClick={() => setParticipantFilterOpen((open) => !open)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9m4 0h3M4 17h3m4 0h9M13 4v6M7 14v6"/></svg>
                      <span>Filter</span>
                    </button>
                    {participantFilterOpen && <div className="participant-filter-popover">
                      <div className="participant-filter-head"><strong>Filter</strong><button type="button" onClick={() => { setParticipantClassFilter(''); setParticipantGenderFilter(''); setParticipantTablePage(1); }}>Reset</button></div>
                      <label>Kelas<SearchableDropdown value={participantClassFilter} options={[{value:'',label:'Semua kelas'}, ...classrooms.map((item) => ({value:item.id,label:item.name}))]} placeholder="Semua kelas" searchPlaceholder="Cari kelas" ariaLabel="Filter kelas siswa" onChange={(value) => { setParticipantClassFilter(value); setParticipantTablePage(1); }} /></label>
                      <label>Jenis Kelamin<SearchableDropdown value={participantGenderFilter} options={[{value:'',label:'Semua'}, {value:'Laki-laki',label:'Laki-laki'}, {value:'Perempuan',label:'Perempuan'}]} placeholder="Semua" searchPlaceholder="Cari jenis kelamin" ariaLabel="Filter jenis kelamin" onChange={(value) => { setParticipantGenderFilter(value); setParticipantTablePage(1); }} /></label>
                      <div className="participant-filter-footer"><button type="button" className="button secondary" onClick={() => { setParticipantClassFilter(''); setParticipantGenderFilter(''); setParticipantTablePage(1); }}>Bersihkan</button><button type="button" className="button primary" onClick={() => setParticipantFilterOpen(false)}>Selesai</button></div>
                    </div>}
                  </div>
                  <div className="heading-actions participant-header-actions">
                  {can('participants.qr.print') && <>
                    <button className="button secondary" onClick={() => void printSelectedQrs()}>Cetak QR</button>
                    <button className="button secondary" disabled={busy} onClick={() => void printParticipantCards()}>Cetak Kartu</button>
                  </>}
                  {can('participants.edit') && <button type="button" className="button secondary" onClick={() => setParticipantImportModalOpen(true)}>Import</button>}
                  {can('participants.view') && <button type="button" className="button secondary" onClick={() => void downloadParticipantsExcel()}>Export Excel</button>}
                  {can('participants.edit') && <button type="button" className="button secondary" onClick={() => {
                    setBulkStudentTransitionError('');
                    setBulkStudentTransitionOpen(true);
                  }}>Kenaikan / Kelulusan</button>}
                  {can('participants.edit') && <button type="button" className="button primary" onClick={openParticipantModal}>+ Tambah Siswa</button>}
                  </div>
                </div>
                <div className="table-scroll participant-table-scroll"><table className="participant-table"><thead><tr><th><input type="checkbox" aria-label="Pilih semua peserta" checked={filteredParticipants.length > 0 && filteredParticipants.every((item) => selectedParticipantIds.has(item.id))} onChange={(event) => setSelectedParticipantIds((current) => { const next = new Set(current); filteredParticipants.forEach((item) => { if (event.target.checked) next.add(item.id); else next.delete(item.id); }); return next; })} /></th><th>No</th><th>Foto</th><th>Nama Siswa</th><th>Kelas</th><th>Jenis Kelamin</th><th>NISN</th><th>No HP</th><th className="no-print">Aksi</th></tr></thead><tbody>
                  {visibleParticipants.map((participant, index) => {
                    const photoData = participantPhotoPreviews[participant.id] ?? participant.photo_data;
                    return <tr key={participant.id}><td><input type="checkbox" aria-label={`Pilih ${formatDisplayName(participant.full_name)}`} checked={selectedParticipantIds.has(participant.id)} onChange={(event) => setSelectedParticipantIds((current) => { const next = new Set(current); if (event.target.checked) next.add(participant.id); else next.delete(participant.id); return next; })} /></td><td>{(currentParticipantPage - 1) * TABLE_PAGE_SIZE + index + 1}</td><td className="table-photo-cell">{photoData ? <img className="table-photo-preview" src={photoData} alt={`Foto ${formatDisplayName(participant.full_name)}`} loading={index < 10 ? 'eager' : 'lazy'} decoding="async" /> : <span className="table-photo-placeholder" role="img" aria-label={`Foto ${formatDisplayName(participant.full_name)} belum tersedia`}>—</span>}</td><td><div className="participant-name-cell"><strong>{formatDisplayName(participant.full_name)}</strong></div></td><td><span className="participant-class-badge">{participant.classroom_name ?? classrooms.find((item) => item.id === participant.classroom_id)?.name ?? '—'}</span></td><td>{participant.gender || '—'}</td><td>{numericDigits(participant.nisn ?? '') || '—'}</td><td><PhoneDisplay value={participant.participant_phone} /></td><td className="no-print"><div className="participant-actions"><button type="button" className="button secondary small" aria-label={`Detail ${formatDisplayName(participant.full_name)}`} onClick={() => setParticipantDetail(participant)}><TableActionIcon kind="view" /></button>{can('participants.edit') && <><button className="button secondary small" aria-label={`Edit ${formatDisplayName(participant.full_name)}`} onClick={() => void editParticipant(participant)}><TableActionIcon kind="edit" /></button><button type="button" className="participant-time-action" aria-label={`Atur jadwal ${formatDisplayName(participant.full_name)}`} onClick={() => openParticipantSchedule(participant.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 8v5l3 2"/></svg></button></>}{can('participants.delete') && <button className="button danger small" aria-label={`Hapus ${formatDisplayName(participant.full_name)}`} onClick={() => void removeParticipant(participant)}><TableActionIcon kind="delete" /></button>}</div></td></tr>;
                  })}
                  {!filteredParticipants.length && <tr><td colSpan={9} className="empty">{participants.length ? 'Tidak ada siswa yang cocok dengan filter.' : 'Master peserta belum tersedia. Hubungkan jaringan untuk mengambil data sekolah.'}</td></tr>}
                </tbody></table></div>
                {filteredParticipants.length > TABLE_PAGE_SIZE && <TablePagination page={currentParticipantPage} pageSize={TABLE_PAGE_SIZE} total={filteredParticipants.length} itemLabel="siswa" onPageChange={setParticipantTablePage} />}
              </div>}
              <BulkStudentTransitionModal
                open={page === 'participants' && bulkStudentTransitionOpen}
                students={participants}
                classrooms={classrooms.map((item) => ({ id: item.id, name: item.name }))}
                activeAcademicYear={activeAcademicYear}
                busy={bulkStudentTransitionBusy}
                error={bulkStudentTransitionError}
                onClose={() => {
                  if (bulkStudentTransitionBusy) return;
                  setBulkStudentTransitionOpen(false);
                  setBulkStudentTransitionError('');
                }}
                onApply={applyBulkStudentTransition}
              />
            </section>
          )}

          {page.startsWith('settings-') && (
            <section>
              {page === 'settings-attendance' && <AttendanceSettingsPanel
                schoolId={String(session.school.id)}
                classes={classrooms.map((item) => ({ id: item.id, name: item.name, detail: item.unit_name || '' }))}
                students={participants.map((item) => ({ id: item.id, name: formatDisplayName(item.full_name), detail: [item.classroom_name, item.participant_code].filter(Boolean).join(' · ') }))}
                teachers={allStaffRows
                  .filter((staff) => staff.active)
                  .map((staff) => ({
                    id: String(staff.id),
                    name: formatDisplayName(staff.name),
                    detail: [staff.position, staff.phone].filter(Boolean).join(' · '),
                  }))}
                onOpenDefaultSchedule={() => setPage('settings-schedule')}
                onOpenCustomSchedule={() => setPage('settings-custom-schedule')}
                requestConfirmation={requestConfirmation}
              />}
              {page === 'settings-activity-log' && can('settings.operational.view') && <ActivityLogPanel
                schoolId={String(session.school.id)}
                timeZone={settings.timezone}
                onNotice={setNotice}
                requestConfirmation={requestConfirmation}
              />}
              {page === 'settings-custom-schedule' && <CustomSchedulePanel
                schoolId={String(session.school.id)}
                classes={classrooms.map((item) => ({ id: item.id, name: item.name, detail: item.unit_name || '' }))}
                extracurriculars={extracurriculars.map((item) => ({
                  id: item.id,
                  name: item.name,
                  detail: item.description,
                  member_ids: item.member_ids ?? [],
                }))}
                participants={participants.map((participant): CustomScheduleParticipant => ({
                  id: participant.id,
                  full_name: participant.full_name,
                  participant_code: participant.participant_code,
                  classroom_id: participant.classroom_id,
                  classroom_name: participant.classroom_name,
                  is_active: participant.is_active,
                }))}
                timeZone={settings.timezone || session.school.timezone || 'Asia/Jakarta'}
                canExport={can('attendance.export')}
                loadEventAttendance={loadCustomEventAttendance}
                onExportAttendance={exportCustomEventAttendance}
                onBack={() => setPage('settings-attendance')}
                requestConfirmation={requestConfirmation}
              />}
              {page === 'settings-schedule' && <div className="heading-actions"><button type="button" className="button secondary" onClick={() => setPage('settings-attendance')}>Kembali ke Pengaturan Absensi</button></div>}
              {page === 'settings-scanner' && can('settings.operational.edit') && <section className="panel scanner-preference-panel">
                <div className="form-grid">
                  <label>Kamera default
                    <SearchableDropdown value={scannerPreferences.cameraFacing} options={[{value:'user',label:'Kamera depan'}, {value:'environment',label:'Kamera belakang'}]} placeholder="Pilih kamera" searchPlaceholder="Cari kamera" ariaLabel="Pilih kamera default" onChange={(value) => void updateScannerPreferences({ ...scannerPreferences, cameraFacing: value === 'environment' ? 'environment' : 'user' })} />
                  </label>
                  <label>Kecepatan pemindaian
                    <SearchableDropdown value={scannerPreferences.scanSpeed} options={[{value:'fast',label:'Cepat — lebih responsif'}, {value:'balanced',label:'Seimbang — lebih hemat baterai'}]} placeholder="Pilih kecepatan" searchPlaceholder="Cari kecepatan" ariaLabel="Pilih kecepatan pemindaian" onChange={(value) => void updateScannerPreferences({ ...scannerPreferences, scanSpeed: value === 'balanced' ? 'balanced' : 'fast' })} />
                  </label>
                  <label>Waktu layar aktif saat tidak digunakan
                    <SearchableDropdown value={String(scannerPreferences.screenSleepMinutes)} options={Array.from({ length: 60 }, (_value, index) => index + 1).map((minutes) => ({value:String(minutes),label:minutes === 60 ? '1 jam' : `${minutes} menit`}))} placeholder="Pilih waktu" searchPlaceholder="Cari waktu" ariaLabel="Pilih waktu layar aktif" onChange={(value) => void updateScannerPreferences({ ...scannerPreferences, screenSleepMinutes: Number(value) })} />
                  </label>
                  <label>Tema warna scanner
                    <SearchableDropdown value={schoolBranding?.theme ?? 'current'} disabled={schoolBrandingBusy} options={[{value:'current',label:'Hijau dasar'}, {value:'orange',label:'Warna dasar oranye'}, {value:'white',label:'Warna dasar putih'}, {value:'white_blue',label:'Putih dan biru gradasi'}, {value:'white_orange',label:'Putih dan oranye'}]} placeholder="Pilih tema" searchPlaceholder="Cari tema" ariaLabel="Pilih tema warna scanner" onChange={(value) => { const theme = schoolThemeFromValue(value); if (theme) void updateSchoolTheme(theme); }} />
                  </label>
                </div>
                <label className="scanner-usb-toggle">
                  <input type="checkbox" checked={scannerPreferences.usbScannerEnabled} onChange={(event) => void updateScannerPreferences({ ...scannerPreferences, usbScannerEnabled: event.target.checked })} />
                  <span>Aktifkan field scanner barcode USB / Bluetooth</span>
                </label>
              </section>}
              {page === 'settings-identity' && can('settings.operational.view') && <section className="panel school-branding-panel">
                {can('settings.operational.edit') ? <form className="school-branding-form" onSubmit={(event) => void saveSchoolBranding(event)}>
                  <label>Nama Sekolah
                    <input required maxLength={120} value={schoolBrandingName} onChange={(event) => setSchoolBrandingName(event.target.value)} />
                  </label>
                  <div className="form-grid">
                    <label>NPSN
                      <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={20} value={schoolIdentityExtra.npsn} onChange={(event) => setSchoolIdentityExtra((current) => ({ ...current, npsn: numericDigits(event.target.value) }))} placeholder="Nomor Pokok Sekolah Nasional" />
                    </label>
                    <label>Kontak
                      <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={30} value={schoolIdentityExtra.contact} onChange={(event) => setSchoolIdentityExtra((current) => ({ ...current, contact: numericDigits(event.target.value) }))} placeholder="Nomor kontak sekolah" />
                    </label>
                    <label>Email
                      <input type="email" inputMode="email" autoComplete="email" pattern="[^ @]+@[^ @]+[.][^ @]+" data-tooltip="Masukkan email dengan format nama@domain.tld" data-validation-message="Masukkan email dengan format nama@domain.tld." maxLength={254} value={schoolIdentityExtra.email} onChange={(event) => setSchoolIdentityExtra((current) => ({ ...current, email: event.target.value }))} placeholder="Email sekolah" />
                    </label>
                    <label>Alamat
                      <input maxLength={255} value={schoolIdentityExtra.address} onChange={(event) => setSchoolIdentityExtra((current) => ({ ...current, address: event.target.value }))} placeholder="Alamat sekolah" />
                    </label>
                  </div>
                  <div className="school-branding-logo-row">
                    <div className="school-branding-preview">
                      {(schoolLogoUpload || schoolBranding?.logo_data_url)
                        ? <img src={schoolLogoUpload || schoolBranding?.logo_data_url || ''} alt="Pratinjau logo sekolah" />
                        : <span>RH</span>}
                    </div>
                    <div className="school-branding-logo-controls">
                      <label>Logo sekolah (PNG, JPG, WebP; maks. 1 MB)
                        <input type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" disabled={schoolBrandingBusy} onChange={(event) => {
                          const file = event.currentTarget.files?.[0];
                          event.currentTarget.value = '';
                          if (file) void selectSchoolLogo(file);
                        }} />
                      </label>
                      {schoolLogoUpload && <button type="button" className="button secondary small" disabled={schoolBrandingBusy} onClick={() => setSchoolLogoUpload('')}>Batalkan logo baru</button>}
                      {!schoolLogoUpload && schoolBranding?.logo_data_url && <button type="button" className="button danger small" disabled={schoolBrandingBusy} onClick={() => void deleteSchoolLogo()}>Hapus logo</button>}
                    </div>
                  </div>
                  <div className="heading-actions">
                    <button className="button primary" disabled={schoolBrandingBusy}>{schoolBrandingBusy ? 'Menyimpan…' : 'Simpan identitas'}</button>
                  </div>
                </form> : <div className="school-branding-readonly">
                  <strong>{schoolBranding?.application_name || session.school.name}</strong>
                  {schoolBranding?.logo_data_url && <img src={schoolBranding.logo_data_url} alt="Logo sekolah" />}
                </div>}
              </section>}
              {page === 'settings-card-design' && can('settings.operational.view') && <section className="panel">
              <div className="section-title"><div><h2>Desain Kartu Pelajar</h2><p>Ukuran cetak setiap sisi 8,6 × 5,4 cm.</p></div></div>
              <form className="card-design-form" onSubmit={(event) => void saveCardDesign(event)}>
                <StudentCardDesigner
                  design={cardDesignWithHeader}
                  cardBackText={cardBackText}
                  disabled={!can('settings.operational.edit') || schoolBrandingBusy}
                  onChange={setCardDesign}
                  onCardBackTextChange={setCardBackText}
                />
                {can('settings.operational.edit') && <div className="heading-actions">
                  <button className="button primary" disabled={schoolBrandingBusy}>{schoolBrandingBusy ? 'Menyimpan…' : 'Simpan Desain Kartu Pelajar'}</button>
                </div>}
              </form>
              </section>}
              {page === 'settings-employee-card-design' && can('settings.operational.view') && <section className="panel">
                <div className="section-title"><div><h2>Desain Kartu Pegawai</h2><p>Satu sisi · ukuran 5,4 × 8,6 cm · 10 kartu per halaman A4 landscape.</p></div></div>
                <form className="card-design-form" onSubmit={(event) => void saveEmployeeCardDesign(event)}>
                  <EmployeeCardDesigner
                    design={cardDesignWithHeader}
                    header={cardDesignWithHeader.header}
                    disabled={!can('settings.operational.edit') || schoolBrandingBusy}
                    onChange={setCardDesign}
                  />
                  {can('settings.operational.edit') && <div className="heading-actions">
                    <button className="button primary" disabled={schoolBrandingBusy}>{schoolBrandingBusy ? 'Menyimpan…' : 'Simpan Desain Kartu Pegawai'}</button>
                  </div>}
                </form>
              </section>}
              {page === 'settings-card-header' && can('settings.operational.view') && <section className="panel">
                <div className="section-title"><div><h2>Desain Kop Kartu</h2><p>Atur logo dan maksimal lima baris teks kop. Visibilitas kop di tiap sisi diatur pada menu Desain Kartu Pelajar.</p></div></div>
                <form className="card-design-form" onSubmit={(event) => void saveCardHeader(event)}>
                  <StudentCardHeaderEditor
                    header={cardDesignWithHeader.header}
                    disabled={!can('settings.operational.edit') || schoolBrandingBusy}
                    onChange={(header: StudentCardHeaderDesign) => setCardDesign((current) => ({ ...current, header }))}
                  />
                  {can('settings.operational.edit') && <div className="heading-actions">
                    <button className="button primary" disabled={schoolBrandingBusy}>{schoolBrandingBusy ? 'Menyimpan…' : 'Simpan Desain Kop'}</button>
                  </div>}
                </form>
              </section>}
              {(page === 'settings-scanner' || page === 'settings-schedule') && can('settings.operational.edit') && <form className="panel settings-form" onSubmit={(event) => void saveSettings(event)}>
                <div className="form-grid">
                  {page === 'settings-schedule' && <>
                    <label>Zona waktu<SearchableDropdown value={operationalForm.timezone} options={TIME_ZONE_OPTIONS.some((option) => option.value === operationalForm.timezone) ? TIME_ZONE_OPTIONS : [...TIME_ZONE_OPTIONS, { value: operationalForm.timezone, label: operationalForm.timezone }]} placeholder="Pilih zona waktu" searchPlaceholder="Cari zona waktu IANA" ariaLabel="Pilih zona waktu" onChange={(timezone) => setOperationalForm((current) => ({ ...current, timezone }))} /></label>
                    <label>Batas masuk default<ClockTimePicker required ariaLabel="Batas masuk default" value={operationalForm.check_in_deadline.slice(0, 5)} onChange={(value) => setOperationalForm((current) => ({ ...current, check_in_deadline: `${value}:00` }))} /></label>
                    <label>Toleransi telat default (menit)<input type="number" min={0} max={180} value={operationalForm.lateness_tolerance_minutes} onChange={(event) => setOperationalForm((current) => ({ ...current, lateness_tolerance_minutes: Number(event.target.value) }))} /></label>
                    <label>Mulai pulang default<ClockTimePicker required ariaLabel="Mulai pulang default" value={operationalForm.check_out_start.slice(0, 5)} onChange={(value) => setOperationalForm((current) => ({ ...current, check_out_start: `${value}:00` }))} /></label>
                  </>}
                  {page === 'settings-scanner' && <>
                    <label>Jeda scan per peserta (menit)<input type="number" min={1} max={60} required value={operationalForm.scan_cooldown_minutes} onChange={(event) => setOperationalForm((current) => ({ ...current, scan_cooldown_minutes: Number(event.target.value) }))} /></label>
                    <label>PIN scanner (4–6 angka)
                      <input type="password" inputMode="numeric" pattern="\d{4,6}" minLength={4} maxLength={6} value={scannerPinForm} onChange={(event) => setScannerPinForm(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder={operationalForm.scanner_pin_configured ? 'PIN tersimpan — kosongkan untuk tidak mengubah' : 'Belum ada PIN khusus; awal 1234'} />
                    </label>
                  </>}
                </div>
                {page === 'settings-schedule' && <>
                <div className="checkout-time-policy">
                  <div>
                    <strong>Batasi scan pulang sesuai jam</strong>
                    <p>{operationalForm.enforce_check_out_start
                      ? 'ON: scan pulang sebelum jadwal ditolak.'
                      : 'OFF: scan pulang tidak dibatasi jadwal; jam tetap menjadi acuan rekap.'}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={operationalForm.enforce_check_out_start}
                    className={`checkout-time-toggle${operationalForm.enforce_check_out_start ? ' is-on' : ''}`}
                    onClick={() => setOperationalForm((current) => ({
                      ...current,
                      enforce_check_out_start: !current.enforce_check_out_start,
                    }))}
                  >
                    <span>{operationalForm.enforce_check_out_start ? 'ON' : 'OFF'}</span>
                    <span className="checkout-time-toggle-track" aria-hidden="true"><span /></span>
                  </button>
                </div>
                <div>
                  <h2>Jadwal mingguan</h2>
                  <p className="muted">Scan pertama dicatat masuk; scan berikutnya setelah jeda dicatat pulang dan memperbarui jam pulang sebelumnya. Jeda berlaku per peserta pada hari yang sama dan dapat diatur 1–60 menit. {operationalForm.enforce_check_out_start ? 'Scan pulang mengikuti batas jam yang ditetapkan.' : 'Scan pulang dapat dilakukan sebelum jam yang ditetapkan.'}</p>
                </div>
                <div className="schedule-list">{weekDays.map((name, weekday) => {
                  const schedule = operationalForm.weekly_schedules.find(
                    (item) => Number(item.weekday) === weekday,
                  ) ?? {
                    weekday,
                    is_working_day: weekday >= 1 && weekday <= 5,
                    check_in_deadline: operationalForm.check_in_deadline,
                    lateness_tolerance_minutes: operationalForm.lateness_tolerance_minutes,
                    check_out_start: operationalForm.check_out_start,
                  };
                  const workingDay = Boolean(Number(schedule.is_working_day));
                  return <div className={`schedule-row${workingDay ? '' : ' is-non-working-day'}`} key={weekday}>
                    <strong>{name}</strong>
                    <label className="schedule-working-toggle">
                      <input
                        type="checkbox"
                        checked={workingDay}
                        onChange={(event) => updateWeeklySchedule(weekday, {
                          is_working_day: event.target.checked,
                        })}
                      />
                      Hari kerja
                    </label>
                    <label>Batas masuk
                      <ClockTimePicker
                        required={workingDay}
                        disabled={!workingDay}
                        ariaLabel={`${name} batas masuk`}
                        value={schedule.check_in_deadline.slice(0, 5)}
                        onChange={(value) => updateWeeklySchedule(weekday, {
                          check_in_deadline: `${value}:00`,
                        })}
                      />
                    </label>
                    <label>Toleransi (menit)
                      <input
                        type="number"
                        min={0}
                        max={180}
                        required={workingDay}
                        disabled={!workingDay}
                        value={schedule.lateness_tolerance_minutes}
                        onChange={(event) => updateWeeklySchedule(weekday, {
                          lateness_tolerance_minutes: Number(event.target.value),
                        })}
                      />
                    </label>
                    <label>Mulai pulang
                      <ClockTimePicker
                        required={workingDay}
                        disabled={!workingDay}
                        ariaLabel={`${name} mulai pulang`}
                        value={schedule.check_out_start.slice(0, 5)}
                        onChange={(value) => updateWeeklySchedule(weekday, {
                          check_out_start: `${value}:00`,
                        })}
                      />
                    </label>
                  </div>;
                })}</div>
                </>}
                {page === 'settings-scanner' && <section className="attendance-speech-settings">
                  <h2>Pesan scanner & suara absensi</h2>
                  <div className="attendance-speech-tests">
                    <button className="button secondary small" type="button" onClick={() => void playAttendanceTone(true).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Suara berhasil gagal diputar.'))}>Tes berhasil.wav</button>
                    <button className="button secondary small" type="button" onClick={() => void playAttendanceTone(false).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Suara gagal.wav gagal diputar.'))}>Tes gagal.wav</button>
                    <button className="button secondary small" type="button" onClick={() => void speakAttendanceMessage(attendanceMessage(operationalForm.scan_success_message, { name: 'Contoh peserta', status: 'hadir tepat waktu', reason: '' })).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'TTS gagal diputar.'))}>Tes TTS</button>
                  </div>
                  <label>Teks sambutan scanner
                    <textarea maxLength={255} required rows={2} value={operationalForm.scan_welcome_message} onChange={(event) => setOperationalForm((current) => ({ ...current, scan_welcome_message: event.target.value }))} />
                  </label>
                  <label>Ucapan setelah absensi berhasil
                    <textarea maxLength={255} required rows={2} value={operationalForm.scan_success_message} onChange={(event) => setOperationalForm((current) => ({ ...current, scan_success_message: event.target.value }))} />
                  </label>
                  <label>Ucapan saat absensi gagal
                    <textarea maxLength={255} required rows={2} value={operationalForm.scan_failure_message} onChange={(event) => setOperationalForm((current) => ({ ...current, scan_failure_message: event.target.value }))} />
                  </label>
                </section>}
                <div className="heading-actions"><button className="button primary">Simpan pengaturan</button></div>
              </form>}
              {page === 'settings-schedule' && can('settings.operational.edit') && <form className="panel holiday-form" onSubmit={(event) => void addHoliday(event)}>
                <div><h2>Hari libur khusus</h2><p className="muted">Tanggal libur sekolah di luar jadwal mingguan.</p></div>
                <div className="form-grid"><label>Tanggal<DatePicker ariaLabel="tanggal libur" required value={holidayForm.date} onChange={(date) => setHolidayForm((current) => ({ ...current, date }))} /></label><label>Nama libur<input required value={holidayForm.name} onChange={(event) => setHolidayForm((current) => ({ ...current, name: event.target.value }))} /></label><button className="button secondary">Tambah libur</button></div>
                <ul className="holiday-list">{operationalForm.holidays.map((holiday) => <li key={`${holiday.date}-${holiday.name}`}><span>{holiday.date} · {holiday.name}</span><button type="button" className="text-button" onClick={() => setOperationalForm((current) => ({ ...current, holidays: current.holidays.filter((item) => item !== holiday) }))}>Hapus</button></li>)}</ul>
              </form>}
              {page === 'settings-schedule' && can('participants.edit') && <section className="panel participant-schedule-settings">
                <div><h2>Jadwal khusus peserta</h2><p className="muted">Pilih peserta untuk mengatur jam masuk dan pulang per hari. Jam kosong memakai jadwal sekolah.</p></div>
                <label>Pilih peserta
                  <SearchableDropdown value={scheduleParticipantId} options={participants.map((participant) => ({
                    value: participant.id,
                    label: formatDisplayName(participant.full_name),
                  }))} placeholder="Pilih peserta" searchPlaceholder="Cari nama peserta" ariaLabel="Pilih peserta" onChange={openParticipantSchedule} />
                </label>
                {scheduleParticipantId && <>
                  <div className="participant-schedule-grid">{weekDays.flatMap((name, weekday) => [
                    <label key={`${weekday}-check-in`}>{name} · Masuk
                      <ClockTimePicker ariaLabel={`${name} masuk`} value={scheduleOverrides[weekday] ?? ''} onChange={(value) => setScheduleOverrides((current) => ({ ...current, [weekday]: value }))} />
                    </label>,
                    <label key={`${weekday}-check-out`}>{name} · Pulang
                      <ClockTimePicker ariaLabel={`${name} pulang`} value={scheduleCheckOutOverrides[weekday] ?? ''} onChange={(value) => setScheduleCheckOutOverrides((current) => ({ ...current, [weekday]: value }))} />
                    </label>,
                  ])}</div>
                  <div className="heading-actions"><button type="button" className="button primary" disabled={busy} onClick={() => void saveParticipantSchedule()}>{busy ? 'Menyimpan…' : 'Simpan jadwal peserta'}</button><button type="button" className="button secondary" onClick={() => { setScheduleParticipantId(''); setScheduleOverrides({}); setScheduleCheckOutOverrides({}); }}>Batal</button></div>
                </>}
              </section>}
              {page === 'settings-gateway' && can('settings.operational.view') && <section className="panel school-whatsapp-panel">
                {can('settings.operational.edit') ? <form className="school-whatsapp-form" onSubmit={(event) => void saveSchoolWhatsappSettings(event)}>
                  <label>URL HTTPS gateway<input type="url" required placeholder="https://gateway-production-a1168195.up.railway.app/api/send-message" value={whatsappSettings.endpoint_url} onChange={(event) => setWhatsappSettings((current) => ({ ...current, endpoint_url: event.target.value }))} /></label>
                  <label>Bearer token
                    <input type="password" autoComplete="new-password" placeholder={whatsappSettings.is_configured ? 'Tersimpan — kosongkan untuk mempertahankan' : 'Masukkan token gateway'} value={whatsappToken} onChange={(event) => setWhatsappToken(event.target.value)} />
                  </label>
                  {whatsappSettings.is_configured && <small className="gateway-hint">{whatsappSettings.token_hint}</small>}
                  <label>Nomor WhatsApp untuk tes
                    <span className="phone-input-wrap">
                      <span className="phone-prefix">+62</span>
                      <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" value={whatsappTestPhone} onChange={(event) => setWhatsappTestPhone(phoneNationalDigits(event.target.value))} />
                    </span>
                  </label>
                  <label className="school-whatsapp-toggle"><input type="checkbox" checked={whatsappSettings.is_enabled} onChange={(event) => setWhatsappSettings((current) => ({ ...current, is_enabled: event.target.checked }))} /> Aktifkan konfigurasi gateway</label>
                  <div className="heading-actions">
                    <button className="button primary" disabled={whatsappBusy}>{whatsappBusy ? 'Menyimpan…' : 'Simpan pengaturan'}</button>
                    <button className="button secondary" type="button" data-tooltip={!whatsappSettings.is_configured ? 'Simpan konfigurasi gateway terlebih dahulu.' : !/^8[0-9]{6,12}$/.test(whatsappTestPhone) ? 'Masukkan nomor WhatsApp tes yang valid.' : undefined} disabled={whatsappBusy || whatsappTestBusy || !whatsappSettings.is_configured || !/^8[0-9]{6,12}$/.test(whatsappTestPhone)} onClick={() => void testSchoolWhatsappGateway()}>{whatsappTestBusy ? 'Mengirim tes…' : 'Tes WA gateway'}</button>
                    <button className="button secondary" type="button" data-tooltip={!whatsappSettings.is_configured ? 'Belum ada konfigurasi gateway untuk dihapus.' : undefined} disabled={whatsappBusy || whatsappTestBusy || !whatsappSettings.is_configured} onClick={() => void clearSchoolWhatsappSettings()}>Hapus konfigurasi</button>
                  </div>
                  <span className={`gateway-status ${whatsappSettings.is_enabled && whatsappSettings.is_configured ? 'ready' : ''}`}>
                    {whatsappSettings.is_enabled && whatsappSettings.is_configured ? '● Aktif' : '○ Belum aktif'}
                  </span>
                  {whatsappSettings.last_test_status && <div className={`gateway-test-log ${whatsappSettings.last_test_status}`}>
                    <strong>Log tes terakhir · {whatsappSettings.last_test_status === 'success' ? 'Terkirim' : whatsappSettings.last_test_status === 'accepted' ? 'Masuk antrean gateway' : 'Gagal'}</strong>
                    {whatsappSettings.last_test_at && <time>{whatsappSettings.last_test_at} UTC</time>}
                    <p>{whatsappSettings.last_test_message}</p>
                    {whatsappSettings.last_test_status === 'accepted' && <p className="muted">HTTP 202 berarti gateway menerima pesan untuk diproses. Status ini bukan gagal, tetapi gateway belum memberikan konfirmasi bahwa pesan telah delivered.</p>}
                  </div>}
                  {whatsappSettings.late_notifications && <div className="gateway-test-log">
                    <strong>Status notifikasi absensi telat</strong>
                    <p>
                      {whatsappSettings.late_notifications.pending} menunggu · {whatsappSettings.late_notifications.sending} sedang dikirim · {whatsappSettings.late_notifications.failed} gagal.
                      {' '}{whatsappSettings.late_notifications.participants_without_phone} peserta aktif belum memiliki nomor WA.
                    </p>
                    {whatsappSettings.late_notifications.latest_error && <p>{whatsappSettings.late_notifications.latest_error}</p>}
                    {whatsappSettings.late_notifications.failed > 0 && <button
                      type="button"
                      className="button secondary small"
                      disabled={whatsappBusy || whatsappTestBusy || !whatsappSettings.is_enabled}
                      onClick={() => void retryFailedLateAttendanceNotifications()}
                    >Coba ulang notifikasi gagal</button>}
                  </div>}
                </form> : <div>
                  <span className={`gateway-status ${whatsappSettings.is_enabled && whatsappSettings.is_configured ? 'ready' : ''}`}>
                    {whatsappSettings.is_enabled && whatsappSettings.is_configured ? '● Aktif' : '○ Belum aktif'}
                  </span>
                  <p className="muted">Konfigurasi tersedia untuk dilihat oleh akun ini.</p>
                </div>}
              </section>}
              {page === 'settings-backup' && can('settings.operational.view') && <section className="panel google-sheets-panel">
                  <h2>Sinkronisasi Google Sheets</h2>
                {can('settings.operational.edit') ? <form className="school-whatsapp-form" onSubmit={(event) => void saveGoogleSheetsSettings(event)}>
                  <label>URL Web App Apps Script<input type="url" required placeholder="https://script.google.com/macros/s/.../exec" value={googleSheetsSettings.web_app_url} onChange={(event) => setGoogleSheetsSettings((current) => ({ ...current, web_app_url: event.target.value }))} /></label>
                    <label>Secret sinkronisasi<input type="password" autoComplete="new-password" placeholder={googleSheetsSettings.is_configured ? 'Tersimpan — kosongkan untuk mempertahankan' : 'Masukkan secret yang sama dengan Script Properties'} value={googleSheetsSecret} onChange={(event) => setGoogleSheetsSecret(event.target.value)} />{googleSheetsSettings.secret_hint && <small className="gateway-hint">Secret: {googleSheetsSettings.secret_hint}</small>}</label>
                  <label className="school-whatsapp-toggle"><input type="checkbox" checked={googleSheetsSettings.is_enabled} onChange={(event) => setGoogleSheetsSettings((current) => ({ ...current, is_enabled: event.target.checked }))} /> Aktifkan sinkronisasi</label>
                  <button className="button primary" disabled={googleSheetsBusy}>{googleSheetsBusy ? 'Menyimpan…' : 'Simpan pengaturan'}</button>
                  <span className={`gateway-status ${googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured ? 'ready' : ''}`}>
                    {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured ? '● Aktif' : '○ Belum aktif'}
                  </span>
                  {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured &&
                    <button className="button" type="button" disabled={googleSheetsBusy} onClick={() => void resyncGoogleSheetsHistory()}>
                      {googleSheetsBusy ? 'Memproses…' : 'Kirim ulang riwayat'}
                    </button>}
                  {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured &&
                    <button className="button secondary" type="button" disabled={googleSheetsBusy} onClick={() => void resyncGoogleSheetsPermissions()}>
                      {googleSheetsBusy ? 'Memproses…' : 'Kirim ulang izin keluar'}
                    </button>}
                  {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured && googleSheetsSettings.sync_error &&
                    <div className="gateway-test-log failed">
                      <strong>Sinkronisasi gagal; akan dicoba ulang otomatis</strong>
                      <p>{googleSheetsSettings.sync_error}</p>
                    </div>}
                  {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured && !googleSheetsSettings.sync_error &&
                    <small className="gateway-hint">
                      {googleSheetsSettings.last_sync_at
                        ? `Sinkronisasi terakhir berhasil: ${formatSyncDateTime(googleSheetsSettings.last_sync_at, settings.timezone)}`
                        : 'Riwayat absensi sedang menunggu sinkronisasi otomatis.'}
                    </small>}
                </form> : <div>
                  <p className="muted">URL: {googleSheetsSettings.web_app_url || 'Belum dikonfigurasi'}</p>
                  <span className={`gateway-status ${googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured ? 'ready' : ''}`}>
                    {googleSheetsSettings.is_enabled && googleSheetsSettings.is_configured ? '● Aktif' : '○ Belum aktif'}
                  </span>
                </div>}
              </section>}
              {page === 'settings-backup' && session.user.role_key === 'admin-sekolah' && <section className="panel school-backup-panel">
                <div>
                  <h2>Backup &amp; restore sekolah</h2>
                  <button type="button" className="button secondary" disabled={schoolBackupBusy} onClick={() => void downloadSchoolBackup()}>
                    {schoolBackupBusy ? 'Memproses…' : 'Unduh backup JSON'}
                  </button>
                </div>
                <form className="school-backup-form" onSubmit={(event) => void restoreSchoolBackup(event)}>
                  <h3>Pulihkan backup sekolah</h3>
                  <label>File backup JSON
                    <input type="file" accept=".json,application/json" required disabled={schoolBackupBusy} onChange={(event) => {
                      setSchoolRestoreFile(event.currentTarget.files?.[0] ?? null);
                      event.currentTarget.value = '';
                    }} />
                  </label>
                  <label>Ketik PULIHKAN untuk mengonfirmasi
                    <input value={schoolRestoreConfirmation} onChange={(event) => setSchoolRestoreConfirmation(event.target.value)} autoComplete="off" disabled={schoolBackupBusy} />
                  </label>
                  <button className="button danger" disabled={schoolBackupBusy || !schoolRestoreFile || schoolRestoreConfirmation !== 'PULIHKAN'}>
                    {schoolBackupBusy ? 'Memulihkan…' : 'Pulihkan data sekolah'}
                  </button>
                </form>
              </section>}
              {page === 'settings-trash' && can('settings.operational.view') && session && <TrashPanel
                token={session.token}
                timeZone={settings.timezone}
                request={request}
                requestConfirmation={requestConfirmation}
                onNotice={setNotice}
                localItems={localTrashItems}
                onRestoreLocal={async (id) => restoreLocalEmployee(id)}
                onDeleteLocal={async (id) => permanentlyDeleteLocalEmployee(id)}
                onRestored={async (itemType) => {
                  if (['employee', 'employee_master'].includes(itemType) && session) await loadSchoolData(session);
                }}
              />}
            </section>
          )}

          {(page === 'roles' || page === 'accounts') && (
            <section>
              {page === 'accounts' && <div className="account-users-page">
                <div className="account-users-toolbar">
                  <label className="account-users-search">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg>
                    <input type="search" value={accountSearch} onChange={(event) => { setAccountSearch(event.target.value); setAccountTablePage(1); }} placeholder="Cari nama, username, atau no WA" />
                  </label>
                  <div className="account-users-actions">
                    {can('school.roles.view') && <button type="button" className="button secondary" onClick={() => setRoleManagementModalOpen(true)}>Pengaturan role</button>}
                    {can('school.users.edit') && <button type="button" className="button primary" disabled={!connected} data-tooltip={!connected ? 'Tambah pengguna memerlukan koneksi internet' : undefined} onClick={openNewAccountUser}>Tambah pengguna</button>}
                  </div>
                </div>
                <div className="account-users-table-wrap">
                  <table className="account-users-table">
                    <thead><tr>
                      <th><input
                        type="checkbox"
                        aria-label="Pilih semua pengguna"
                        checked={filteredAccountUsers.length > 0 && filteredAccountUsers.every((user) => selectedAccountUserIds.has(String(user.id)))}
                        onChange={(event) => setSelectedAccountUserIds((current) => {
                          const next = new Set(current);
                          filteredAccountUsers.forEach((user) => {
                            const id = String(user.id);
                            if (event.target.checked) next.add(id);
                            else next.delete(id);
                          });
                          return next;
                        })}
                      /></th>
                      <th>No</th><th>Nama</th><th>Username</th><th>No WA</th><th>Status</th><th>Aksi</th>
                    </tr></thead>
                    <tbody>
                      {visibleAccountUsers.map((user, index) => {
                        const id = String(user.id ?? '');
                        const isCurrentUser = id === String(session.user.id);
                        const isActive = Number(user.is_active) === 1;
                        return <tr key={id}>
                          <td><input
                            type="checkbox"
                            aria-label={`Pilih ${String(user.display_name ?? user.username ?? 'pengguna')}`}
                            checked={selectedAccountUserIds.has(id)}
                            onChange={(event) => setSelectedAccountUserIds((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(id);
                              else next.delete(id);
                              return next;
                            })}
                          /></td>
                          <td>{(currentAccountPage - 1) * TABLE_PAGE_SIZE + index + 1}</td>
                          <td className="account-user-name-cell">{formatDisplayName(user.display_name)}</td>
                          <td>{String(user.username ?? '—')}</td>
                          <td><PhoneDisplay value={user.whatsapp_phone} /></td>
                          <td><div className="account-user-status-cell"><span className={`account-user-status ${isActive ? 'is-active' : 'is-inactive'}`}>{isActive ? 'Aktif' : 'Nonaktif'}</span>{pendingAccountUserIds.has(id) && <small>Menunggu sinkronisasi</small>}</div></td>
                          <td><div className="account-user-row-actions">
                            {can('school.users.edit') && <button type="button" className="account-user-action edit" aria-label={`Edit ${formatDisplayName(user.display_name)}`} data-tooltip="Edit pengguna" onClick={() => void openEditAccountUser(user)}><TableActionIcon kind="edit" /></button>}
                            {can('school.users.delete') && <button type="button" className="account-user-action delete" disabled={isCurrentUser} aria-label={`Pindahkan ${formatDisplayName(user.display_name)} ke Kotak Sampah`} data-tooltip={isCurrentUser ? 'Akun yang sedang digunakan tidak dapat dihapus' : 'Pindahkan ke Kotak Sampah'} onClick={() => void moveEmployeeToTrash(user)}><TableActionIcon kind="delete" /></button>}
                          </div></td>
                        </tr>;
                      })}
                      {!filteredAccountUsers.length && <tr><td colSpan={7} className="empty">{users.length ? 'Tidak ada pengguna yang cocok dengan pencarian.' : 'Belum ada data pengguna.'}</td></tr>}
                    </tbody>
                  </table>
                </div>
                {selectedAccountUserIds.size > 0 && <div className="account-selection-bar" role="status">
                  <span>{selectedAccountUserIds.size} pengguna terpilih</span>
                  <button type="button" onClick={() => setSelectedAccountUserIds(new Set())}>Kosongkan terpilih</button>
                </div>}
                {filteredAccountUsers.length > TABLE_PAGE_SIZE && <TablePagination page={currentAccountPage} pageSize={TABLE_PAGE_SIZE} total={filteredAccountUsers.length} itemLabel="pengguna" onPageChange={setAccountTablePage} />}
              </div>}
              {page === 'roles' && can('school.users.view') && <div className="staff-page">
                <div className="staff-toolbar">
                  <label className="staff-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/></svg><input type="search" value={staffSearch} onChange={(event) => { setStaffSearch(event.target.value); setStaffTablePage(1); }} placeholder="Cari nama, jabatan, atau nomor HP" /></label>
                  <div className="participant-filter-wrap">
                    <button type="button" className="participant-filter-button" aria-expanded={staffFilterOpen} onClick={() => setStaffFilterOpen((open) => !open)}>
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9m4 0h3M4 17h3m4 0h9M13 4v6M7 14v6"/></svg>
                      <span>Filter</span>
                    </button>
                    {staffFilterOpen && <div className="participant-filter-popover">
                      <div className="participant-filter-head"><strong>Filter</strong><button type="button" onClick={() => { setStaffPositionFilter(''); setStaffTablePage(1); }}>Reset</button></div>
                      <label>Jabatan<SearchableDropdown value={staffPositionFilter} options={[{ value: '', label: 'Semua jabatan' }, ...staffPositionOptions]} placeholder="Semua jabatan" searchPlaceholder="Cari jabatan" ariaLabel="Filter jabatan pegawai" onChange={(value) => { setStaffPositionFilter(value); setStaffTablePage(1); }} /></label>
                      <div className="participant-filter-footer"><button type="button" className="button secondary" onClick={() => { setStaffPositionFilter(''); setStaffTablePage(1); }}>Bersihkan</button><button type="button" className="button primary" onClick={() => setStaffFilterOpen(false)}>Selesai</button></div>
                    </div>}
                  </div>
                  <div className="staff-toolbar-actions">
                    {can('school.users.view') && <button type="button" className="button secondary" onClick={() => void printSelectedStaffQrs()}>Cetak QR</button>}
                    {can('school.users.edit') && <button type="button" className="button secondary" onClick={openStaffPositionManager}>Jenis Jabatan</button>}
                    {can('school.users.view') && <button type="button" className="button secondary" onClick={() => void printSelectedStaffCards()}>Cetak Kartu</button>}
                    {can('school.users.edit') && <button type="button" className="button secondary" onClick={() => setStaffImportModalOpen(true)}>Import</button>}
                    {can('school.users.view') && <button type="button" className="button secondary" onClick={() => void downloadStaffExcel()}>Export Excel</button>}
                    {can('school.users.edit') && <button type="button" className="button primary" onClick={openNewStaff}>+ Tambah Pegawai</button>}
                  </div>
                </div>
                <div className="staff-table-wrap">
                  <table className="staff-table">
                    <thead><tr><th><input
                      type="checkbox"
                      aria-label="Pilih semua pegawai"
                      disabled={!selectableStaffRows.length}
                      checked={selectableStaffRows.length > 0 && selectableStaffRows.every((staff) => selectedStaffIds.has(String(staff.id)))}
                      onChange={(event) => setSelectedStaffIds((current) => {
                        const next = new Set(current);
                        selectableStaffRows.forEach((staff) => {
                          const id = String(staff.id);
                          if (event.target.checked) next.add(id);
                          else next.delete(id);
                        });
                        return next;
                      })}
                    /></th><th>No</th><th>Foto</th><th>Nama</th><th>Jabatan</th><th>Nomor HP</th><th>Aksi</th></tr></thead>
                    <tbody>
                      {visibleStaffRows.map((staff, index) => {
                          const photoData = staffPhotoPreviews[String(staff.id)] ?? staff.photo_data;
                          return <tr key={staff.id}>
                            <td><input
                              type="checkbox"
                              aria-label={`Pilih ${formatDisplayName(staff.name)}`}
                              checked={selectedStaffIds.has(String(staff.id))}
                              onChange={(event) => setSelectedStaffIds((current) => {
                                const next = new Set(current);
                                const id = String(staff.id);
                                if (event.target.checked) next.add(id);
                                else next.delete(id);
                                return next;
                              })}
                            /></td>
                            <td>{(currentStaffPage - 1) * TABLE_PAGE_SIZE + index + 1}</td>
                            <td className="table-photo-cell">{photoData ? <img className="table-photo-preview" src={photoData} alt={`Foto ${formatDisplayName(staff.name)}`} loading={index < 10 ? 'eager' : 'lazy'} decoding="async" /> : <span className="table-photo-placeholder" role="img" aria-label={`Foto ${formatDisplayName(staff.name)} belum tersedia`}>—</span>}</td>
                            <td><div className="staff-name-cell"><strong>{formatDisplayName(staff.name)}</strong></div></td>
                            <td>{staff.position || '—'}</td>
                            <td><PhoneDisplay value={staff.phone} showWarning={false} /></td>
                            <td><div className="staff-actions">
                              <button type="button" className="staff-action view" aria-label={`Detail ${formatDisplayName(staff.name)}`} onClick={() => setStaffDetail(staff)}><TableActionIcon kind="view" /></button>
                              {can('school.users.edit') && <button type="button" className="staff-action edit" aria-label={`Edit ${formatDisplayName(staff.name)}`} onClick={() => {
                                if (staff.is_local) {
                                  setStaffForm({
                                    id: staff.id,
                                    name: staff.name,
                                    position: staff.position,
                                    phone: staff.phone,
                                    qr_code: staff.qr_code,
                                    gender: staff.gender === 'Perempuan' ? 'Perempuan' : staff.gender === 'Laki-laki' ? 'Laki-laki' : '',
                                    photo_data: staff.photo_data ?? null,
                                    is_local: true,
                                  });
                                  setStaffQrWasEdited(true);
                                  setStaffModalOpen(true);
                                } else {
                                  openEditStaff(staff);
                                }
                              }}><TableActionIcon kind="edit" /></button>}
                              {can('school.users.edit') && !staff.is_local && <button type="button" className="participant-time-action" data-schedule-action="employee" aria-label={`Atur jadwal ${formatDisplayName(staff.name)}`} onPointerDown={(event) => {
                                event.stopPropagation();
                                openEmployeeSchedule(staff.id);
                              }}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 8v5l3 2"/></svg></button>}
                              {can('school.users.delete') && <button type="button" className="staff-action delete" aria-label={`Hapus ${staff.name}`} disabled={busy} onClick={() => {
                                if (!staff.is_local) {
                                  void moveStaffToTrash(staff);
                                  return;
                                }
                                void (async () => {
                                  if (!await requestConfirmation({
                                    title: 'Hapus pegawai',
                                    message: `Data ${formatDisplayName(staff.name)} akan dipindahkan ke Kotak Sampah dan dapat dipulihkan selama 30 hari.`,
                                    confirmLabel: 'Pindahkan ke Kotak Sampah',
                                  })) return;
                                  try {
                                    deleteLocalStaff(staff.id);
                                    setMessage('Pegawai berhasil dipindahkan ke Kotak Sampah.');
                                  } catch (reason) {
                                    setMessage(reason instanceof Error ? reason.message : 'Pegawai gagal dipindahkan ke Kotak Sampah.', true);
                                  }
                                })();
                              }}><TableActionIcon kind="delete" /></button>}
                            </div></td>
                          </tr>;
                        })}
                      {!filteredStaffRows.length && <tr><td colSpan={7} className="empty">{allStaffRows.length ? 'Tidak ada pegawai yang cocok dengan filter.' : 'Belum ada data pegawai.'}</td></tr>}
                    </tbody>
                  </table>
                </div>
                {filteredStaffRows.length > TABLE_PAGE_SIZE && <TablePagination page={currentStaffPage} pageSize={TABLE_PAGE_SIZE} total={filteredStaffRows.length} itemLabel="pegawai" onPageChange={setStaffTablePage} />}
              </div>}
            </section>
          )}

          {page === 'downloads' && (
            <section>
              <div className="panel apk-download-panel">
                {apkDriveUrl
                  ? <><div className="apk-download-icon" aria-hidden="true">↓</div><h2>Versi Android tersedia</h2><p className="muted">Pastikan nama dan versi file sesuai instruksi Admin sekolah sebelum memasang.</p><a className="button primary" href={apkDriveUrl} target="_blank" rel="noopener noreferrer">Buka link download Google Drive</a></>
                  : <h2>APK belum tersedia</h2>}
              </div>
              {session.user.role_key === 'admin-sekolah' && billingContent}
            </section>
          )}

          {page === 'billing' && (
            <section>
              {billingContent}
            </section>
          )}
        </main>
      </div>
      {(error || notice) && <div className="toast-layer" aria-live={error ? 'assertive' : 'polite'}>
        <div className={`toast-popup ${error ? 'error' : 'success'}`} role={error ? 'alert' : 'status'}>
          <span>{error || notice}</span>
        </div>
      </div>}
      {profileDialog && createPortal(
        <div className="profile-modal-backdrop" role="presentation">
          {profileDialog === 'profile' ? (
            <form className="profile-modal-card" onSubmit={(event) => void saveProfile(event)} role="dialog" aria-modal="true" aria-labelledby="profile-modal-title">
              <div className="profile-modal-heading">
                <h2 id="profile-modal-title">Edit profil</h2>
                <button type="button" aria-label="Tutup edit profil" onClick={closeProfileDialog}>×</button>
              </div>
              <div className="profile-modal-body">
                {error && <p className="profile-modal-error" role="alert">{error}</p>}
                <div className="profile-modal-fields">
                  <label>Nama
                    <input autoFocus required maxLength={150} value={profileForm.display_name} onChange={(event) => setProfileForm((current) => ({ ...current, display_name: event.target.value }))} />
                  </label>
                  <label>Username
                    <input autoComplete="username" required maxLength={80} pattern="[A-Za-z0-9._\\-]+" value={profileForm.username} onChange={(event) => setProfileForm((current) => ({ ...current, username: event.target.value }))} />
                  </label>
                  <label>No WA
                    <input type="tel" autoComplete="tel" maxLength={32} value={profileForm.whatsapp_phone} onChange={(event) => setProfileForm((current) => ({ ...current, whatsapp_phone: event.target.value }))} placeholder="+628xxxxxxxxxx" />
                  </label>
                  <label>Role
                    <SearchableDropdown
                      disabled
                      value={session.user.role_name}
                      options={[{ value: session.user.role_name, label: session.user.role_name }]}
                      placeholder="Role saat ini"
                      searchPlaceholder="Cari role"
                      ariaLabel="Role akun saat ini"
                      onChange={() => {}}
                    />
                  </label>
                  <label>Status
                    <SearchableDropdown
                      disabled
                      value="active"
                      options={[{ value: 'active', label: 'Aktif' }, { value: 'inactive', label: 'Nonaktif' }]}
                      placeholder="Pilih status"
                      searchPlaceholder="Cari status"
                      ariaLabel="Status akun saat ini"
                      onChange={() => {}}
                    />
                  </label>
                  <ProfilePhotoInput
                    value={profileForm.profile_photo_data}
                    disabled={profileBusy || !connected}
                    onChange={(profile_photo_data) => setProfileForm((current) => ({
                      ...current,
                      profile_photo_data,
                      profile_photo_changed: true,
                    }))}
                  />
                </div>
                <p className="profile-modal-hint">Role dan status akun yang sedang digunakan tidak dapat diubah dari sesi ini.</p>
              </div>
              <footer className="profile-modal-footer">
                <button type="button" className="profile-change-password" disabled={profileBusy} onClick={() => {
                  setProfilePasswordForm({ current_password: '', new_password: '', confirm_password: '' });
                  setShowProfilePasswords({ current: false, next: false, confirm: false });
                  setError('');
                  setProfileDialog('password');
                }}>Ganti password</button>
                <span />
                <button type="button" className="button secondary" disabled={profileBusy} onClick={closeProfileDialog}>Batal</button>
                <button type="submit" className="button primary" disabled={profileBusy || !connected}>
                  {profileBusy ? 'Menyimpan…' : 'Simpan'}
                </button>
              </footer>
            </form>
          ) : (
            <form className="profile-modal-card" onSubmit={(event) => void changeProfilePassword(event)} role="dialog" aria-modal="true" aria-labelledby="profile-password-title">
              <div className="profile-modal-heading">
                <h2 id="profile-password-title">Ganti password</h2>
                <button type="button" aria-label="Tutup ganti password" onClick={closeProfileDialog}>×</button>
              </div>
              <div className="profile-modal-body">
                {error && <p className="profile-modal-error" role="alert">{error}</p>}
                <div className="profile-modal-fields">
                  <label>Password lama
                    <span className="password-input-wrap">
                      <input type={showProfilePasswords.current ? 'text' : 'password'} autoComplete="current-password" required value={profilePasswordForm.current_password} onChange={(event) => setProfilePasswordForm((current) => ({ ...current, current_password: event.target.value }))} />
                      <button className="password-eye" type="button" onClick={() => setShowProfilePasswords((current) => ({ ...current, current: !current.current }))} aria-label={showProfilePasswords.current ? 'Sembunyikan password lama' : 'Tampilkan password lama'}><PasswordEye visible={showProfilePasswords.current} /></button>
                    </span>
                  </label>
                  <label>Password baru
                    <span className="password-input-wrap">
                      <input type={showProfilePasswords.next ? 'text' : 'password'} autoComplete="new-password" required maxLength={72} value={profilePasswordForm.new_password} onChange={(event) => setProfilePasswordForm((current) => ({ ...current, new_password: event.target.value }))} />
                      <button className="password-eye" type="button" onClick={() => setShowProfilePasswords((current) => ({ ...current, next: !current.next }))} aria-label={showProfilePasswords.next ? 'Sembunyikan password baru' : 'Tampilkan password baru'}><PasswordEye visible={showProfilePasswords.next} /></button>
                    </span>
                  </label>
                  <label>Konfirmasi password baru
                    <span className="password-input-wrap">
                      <input type={showProfilePasswords.confirm ? 'text' : 'password'} autoComplete="new-password" required maxLength={72} value={profilePasswordForm.confirm_password} onChange={(event) => setProfilePasswordForm((current) => ({ ...current, confirm_password: event.target.value }))} />
                      <button className="password-eye" type="button" onClick={() => setShowProfilePasswords((current) => ({ ...current, confirm: !current.confirm }))} aria-label={showProfilePasswords.confirm ? 'Sembunyikan konfirmasi password' : 'Tampilkan konfirmasi password'}><PasswordEye visible={showProfilePasswords.confirm} /></button>
                    </span>
                  </label>
                </div>
                <p className="profile-modal-hint">Gunakan minimal 8 karakter dengan huruf besar, angka, dan simbol.</p>
              </div>
              <footer className="profile-modal-footer">
                <button type="button" className="button secondary" disabled={profileBusy} onClick={() => {
                  setError('');
                  setProfilePasswordForm({ current_password: '', new_password: '', confirm_password: '' });
                  setShowProfilePasswords({ current: false, next: false, confirm: false });
                  setProfileDialog('profile');
                }}>Batal</button>
                <button type="submit" className="button primary" disabled={profileBusy || !connected}>
                  {profileBusy ? 'Menyimpan…' : 'Simpan password'}
                </button>
              </footer>
            </form>
          )}
        </div>,
        document.body,
      )}
      {logoutConfirmationOpen && createPortal(
        <div className="profile-modal-backdrop" role="presentation">
          <section className="profile-modal-card logout-confirmation-card" role="dialog" aria-modal="true" aria-labelledby="logout-confirmation-title">
            <div className="profile-modal-heading">
              <h2 id="logout-confirmation-title">Keluar dari akun?</h2>
              <button type="button" aria-label="Tutup konfirmasi keluar" onClick={() => setLogoutConfirmationOpen(false)}>×</button>
            </div>
            <div className="profile-modal-body">
              <p>Anda yakin ingin keluar dari akun sekolah ini?</p>
            </div>
            <footer className="profile-modal-footer">
              <span />
              <button type="button" className="button secondary" onClick={() => setLogoutConfirmationOpen(false)}>Batal</button>
              <button type="button" className="button danger" onClick={() => {
                setLogoutConfirmationOpen(false);
                void signOut();
              }}>Keluar</button>
            </footer>
          </section>
        </div>,
        document.body,
      )}
      {accountUserModalOpen && createPortal(
        <div className="account-modal-backdrop" role="presentation">
          <form className="account-modal-card account-user-modal" onSubmit={(event) => void saveAccountUser(event)} role="dialog" aria-modal="true" aria-labelledby="account-user-modal-title">
            <div className="account-modal-heading">
              <h2 id="account-user-modal-title">{accountUserForm.id ? 'Edit pengguna' : 'Tambah pengguna'}</h2>
              <button type="button" aria-label="Tutup form pengguna" onClick={closeAccountUserModal}>×</button>
            </div>
            <div className="account-modal-body">
              <div className="account-user-form-grid">
                <label>Nama<input required autoFocus maxLength={150} value={accountUserForm.display_name} onChange={(event) => setAccountUserForm((current) => ({ ...current, display_name: event.target.value }))} placeholder="Nama lengkap" /></label>
                <label>Username<input required maxLength={80} pattern="[A-Za-z0-9._\\-]+" value={accountUserForm.username} onChange={(event) => setAccountUserForm((current) => ({ ...current, username: event.target.value }))} placeholder="nama.pengguna" /></label>
                <label>No WA<input type="tel" maxLength={32} value={accountUserForm.whatsapp_phone} onChange={(event) => setAccountUserForm((current) => ({ ...current, whatsapp_phone: event.target.value }))} placeholder="+628xxxxxxxxxx" /></label>
                <label>Role<SearchableDropdown
                  required
                  disabled={Boolean(accountUserForm.id && accountUserForm.id === String(session.user.id))}
                  value={accountUserForm.role_id}
                  options={roles.map((role) => ({ value: String(role.id), label: String(role.role_name ?? role.name ?? role.role_key ?? 'Role') }))}
                  placeholder="Pilih role"
                  searchPlaceholder="Cari role"
                  ariaLabel="Pilih role pengguna"
                  onChange={(role_id) => setAccountUserForm((current) => ({ ...current, role_id }))}
                /></label>
                <label>Status<SearchableDropdown
                  disabled={Boolean(accountUserForm.id && accountUserForm.id === String(session.user.id))}
                  value={accountUserForm.is_active ? 'active' : 'inactive'}
                  options={[{ value: 'active', label: 'Aktif' }, { value: 'inactive', label: 'Nonaktif' }]}
                  placeholder="Pilih status"
                  searchPlaceholder="Cari status"
                  ariaLabel="Pilih status pengguna"
                  onChange={(value) => setAccountUserForm((current) => ({ ...current, is_active: value === 'active' }))}
                /></label>
                {!accountUserForm.id && <label className="account-user-form-wide">Password
                  <span className="password-input-wrap">
                    <input required type={showAccountPassword ? 'text' : 'password'} minLength={12} maxLength={1024} autoComplete="new-password" value={accountUserForm.password} onChange={(event) => setAccountUserForm((current) => ({ ...current, password: event.target.value }))} placeholder="Minimal 12 karakter" />
                    <button className="password-eye" type="button" onClick={() => setShowAccountPassword((visible) => !visible)} aria-label={showAccountPassword ? 'Sembunyikan password' : 'Tampilkan password'}><PasswordEye visible={showAccountPassword} /></button>
                  </span>
                </label>}
                <ProfilePhotoInput
                  value={accountUserForm.profile_photo_data}
                  disabled={busy || accountPhotoLoading}
                  onChange={(profile_photo_data) => setAccountUserForm((current) => ({
                    ...current,
                    profile_photo_data,
                    profile_photo_changed: true,
                  }))}
                />
                {accountUserForm.id && accountUserForm.id !== String(session.user.id) && can('school.users.edit') && <div className="account-user-form-wide account-reset-password">
                  <button type="button" className="button secondary" disabled={busy || !connected} onClick={() => void resetAccountUserPassword()}>Reset password acak</button>
                  {!connected && <small>Reset password memerlukan koneksi internet.</small>}
                  {generatedResetPassword && <div className="account-generated-password" role="status">
                    <span>Password baru (salin sekarang)</span>
                    <code>{generatedResetPassword}</code>
                    <small>Password ini hanya ditampilkan sekali. Sampaikan melalui saluran yang aman.</small>
                  </div>}
                </div>}
              </div>
              {accountUserForm.id && accountUserForm.id === String(session.user.id) && <p className="account-user-form-note">Role dan status akun yang sedang digunakan tidak dapat diubah dari sesi ini.</p>}
              {!accountUserForm.id && session.user.classroom_id && <p className="account-user-form-note">Pengguna baru akan dibatasi pada kelas yang sama dengan akun Anda.</p>}
              {!connected && !accountUserForm.id && <p className="account-user-form-note">Tambah pengguna hanya tersedia saat online agar password tidak disimpan lokal.</p>}
            </div>
            <div className="account-modal-footer">
              <button type="button" className="button secondary" onClick={closeAccountUserModal}>Batal</button>
              <button type="submit" className="button primary" disabled={busy || (!accountUserForm.id && (!roles.length || !connected))}>{busy ? 'Menyimpan…' : accountUserForm.id ? 'Simpan perubahan' : 'Tambah pengguna'}</button>
            </div>
          </form>
        </div>,
        document.body,
      )}
      {roleManagementModalOpen && createPortal(
        <div className="account-modal-backdrop" role="presentation">
          <section className="account-modal-card account-role-dialog" role="dialog" aria-modal="true" aria-labelledby="role-management-title">
            <div className="account-modal-heading">
              <h2 id="role-management-title">Pengaturan role</h2>
              <button type="button" aria-label="Tutup pengaturan role" onClick={() => setRoleManagementModalOpen(false)}>×</button>
            </div>
            <div className="account-modal-body account-role-dialog-body">
              {can('school.roles.edit') && <form className="account-role-create" onSubmit={(event) => void saveRole(event)}>
                <h3>Buat role</h3>
                <div className="account-user-form-grid">
                  <label>Kunci role<input required pattern="[a-z0-9\\-]+" maxLength={80} value={roleForm.role_key} onChange={(event) => setRoleForm((current) => ({ ...current, role_key: event.target.value.toLowerCase() }))} placeholder="wakasek-kurikulum" /></label>
                  <label>Nama role<input required maxLength={100} value={roleForm.role_name} onChange={(event) => setRoleForm((current) => ({ ...current, role_name: event.target.value }))} placeholder="Wakasek Kurikulum" /></label>
                </div>
                <div className="role-permission-matrix">
                  {ROLE_PERMISSION_GROUPS.map((group) => <div className="role-permission-row" key={group.key}>
                    <strong>{group.label}</strong>
                    {(['view', 'edit', 'delete'] as const).map((action) => {
                      const permission = group[action];
                      if (!permission) return null;
                      return <label key={action}><input type="checkbox" checked={roleForm.permissions.includes(permission)} onChange={(event) => setRoleForm((current) => ({ ...current, permissions: updateRolePermission(current.permissions, group, action, event.target.checked) }))} />{action === 'view' ? 'Lihat' : action === 'edit' ? 'Edit' : 'Hapus'}</label>;
                    })}
                  </div>)}
                </div>
                <button className="button primary" disabled={!roleForm.permissions.length}>Tambah role</button>
              </form>}
              {can('school.roles.view') && <div className="role-list-panel">
                <h3>Daftar role</h3>
                {roles.map((role, index) => {
                  const roleId = String(role.id ?? index);
                  const rolePermissions = normalizeRolePermissions(role.permissions);
                  return <article className="role-card" key={roleId}>
                    <div className="role-card-heading"><div><strong>{String(role.role_name ?? role.name ?? '—')}</strong><code>{String(role.role_key ?? '')}</code></div>
                      {can('school.roles.edit') && <button type="button" className="button primary small" disabled={roleSavingId === roleId} onClick={() => void saveExistingRole(role)}>{roleSavingId === roleId ? 'Menyimpan…' : 'Simpan izin'}</button>}
                      {can('school.roles.delete') && String(role.role_key) !== 'admin-sekolah' && <button type="button" className="button danger small" onClick={() => void deleteRole(role)}>Hapus role</button>}
                    </div>
                    <div className="role-permission-matrix">{ROLE_PERMISSION_GROUPS.map((group) => <div className="role-permission-row" key={group.key}>
                      <strong>{group.label}</strong>
                      {(['view', 'edit', 'delete'] as const).map((action) => {
                        const permission = group[action];
                        if (!permission) return null;
                        return <label key={action}><input type="checkbox" disabled={!can('school.roles.edit')} checked={rolePermissions.includes(permission)} onChange={(event) => setRoles((current) => current.map((item) => String(item.id) === roleId ? { ...item, permissions: updateRolePermission(normalizeRolePermissions(item.permissions), group, action, event.target.checked) } : item))} />{action === 'view' ? 'Lihat' : action === 'edit' ? 'Edit' : 'Hapus'}</label>;
                      })}
                    </div>)}</div>
                  </article>;
                })}
                {!roles.length && <p className="empty">Belum ada role yang dimuat.</p>}
              </div>}
            </div>
          </section>
        </div>,
        document.body,
      )}
      {participantImportModalOpen && createPortal(
        <div className="participant-modal-backdrop" role="presentation">
          <section className="participant-import-modal" role="dialog" aria-modal="true" aria-labelledby="participant-import-title">
            <div className="participant-modal-heading">
              <h2 id="participant-import-title">Import Siswa</h2>
              <button type="button" className="participant-modal-close" aria-label="Tutup Import Siswa" onClick={() => setParticipantImportModalOpen(false)}>×</button>
            </div>
            <div className="participant-import-actions">
              <button type="button" className="button secondary" onClick={() => void downloadParticipantTemplate()}>Unduh Template Excel</button>
              <label className="participant-import-upload">
                <input type="file" accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" disabled={busy} onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) void importParticipants(file);
                }} />
                <span>Upload file Excel atau CSV</span>
                <small>.xlsx, .xls, atau .csv</small>
              </label>
            </div>
            {participantImportPreview.length > 0 && <div className="participant-import-modal-preview"><strong>{participantImportPreview.length} baris siap divalidasi</strong><button type="button" className="button primary" disabled={busy || invalidImportRowCount > 0} onClick={() => void submitParticipantImport()}>Simpan siswa</button></div>}
            {participantImportResult && <p className="participant-import-modal-result">{participantImportResult.imported} siswa berhasil ditambahkan; {participantImportResult.skipped} baris dilewati.</p>}
          </section>
        </div>,
        document.body,
      )}
      {page === 'participants' && selectedParticipantIds.size > 0 && (can('participants.qr.print') || can('participants.delete')) && createPortal(
        <div className="selection-float no-print" role="region" aria-label="Peserta didik terpilih">
          <div className="selection-float-count"><span>{selectedParticipantIds.size}</span><strong>peserta didik terpilih</strong></div>
          {can('participants.qr.print') && <button type="button" className="selection-float-print" disabled={busy} onClick={() => void printSelectedQrs()}>Cetak QR terpilih</button>}
          {can('participants.qr.print') && <button type="button" className="selection-float-print" disabled={busy} onClick={() => void printParticipantCards()}>Cetak kartu terpilih</button>}
          {can('participants.delete') && <button type="button" className="selection-float-delete" disabled={busy} onClick={() => void removeSelectedParticipants()}>
            <TableActionIcon kind="delete" />{busy ? 'Menghapus…' : 'Hapus terpilih'}
          </button>}
          <button type="button" className="selection-float-cancel" aria-label="Batalkan pilihan peserta didik" disabled={busy} onClick={() => setSelectedParticipantIds(new Set())}>×</button>
        </div>,
        document.body,
      )}
      {page === 'roles' && selectedStaffIds.size > 0 && (can('school.users.view') || can('school.users.delete')) && createPortal(
        <div className="selection-float no-print" role="region" aria-label="Pegawai terpilih">
          <div className="selection-float-count"><span>{selectedStaffIds.size}</span><strong>pegawai terpilih</strong></div>
          {can('school.users.view') && <button type="button" className="selection-float-print" disabled={busy} onClick={() => void printSelectedStaffQrs()}>Cetak QR terpilih</button>}
          {can('school.users.view') && <button type="button" className="selection-float-print" disabled={busy} onClick={() => void printSelectedStaffCards()}>Cetak kartu terpilih</button>}
          {can('school.users.delete') && <button type="button" className="selection-float-delete" disabled={busy} onClick={() => void removeSelectedStaff()}>
            <TableActionIcon kind="delete" />{busy ? 'Menghapus…' : 'Hapus terpilih'}
          </button>}
          <button type="button" className="selection-float-cancel" aria-label="Batalkan pilihan pegawai" disabled={busy} onClick={() => setSelectedStaffIds(new Set())}>×</button>
        </div>,
        document.body,
      )}
      {staffImportModalOpen && createPortal(
        <div className="staff-modal-backdrop" role="presentation">
          <section className="staff-modal" role="dialog" aria-modal="true" aria-labelledby="staff-import-title">
            <div className="staff-modal-heading"><h2 id="staff-import-title">Import Pegawai</h2><button type="button" aria-label="Tutup Import Pegawai" onClick={() => setStaffImportModalOpen(false)}>×</button></div>
            <div className="staff-import-actions">
              <button type="button" className="button secondary" onClick={() => void downloadStaffTemplate()}>Unduh Template Excel</button>
              <label className="staff-import-upload"><input type="file" accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv" disabled={busy} onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void importStaffFile(file); }} /><span>Upload file Excel atau CSV</span><small>.xlsx, .xls, atau .csv</small></label>
            </div>
            {staffImportRows.length > 0 && <p className="staff-import-result">{staffImportRows.length} pegawai siap ditampilkan.</p>}
          </section>
        </div>,
        document.body,
      )}
      {staffPositionManagerOpen && createPortal(
        <div className="staff-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !busy) setStaffPositionManagerOpen(false);
        }}>
          <section className="staff-modal staff-position-modal" role="dialog" aria-modal="true" aria-labelledby="staff-position-title">
            <div className="staff-modal-heading">
              <h2 id="staff-position-title">Jenis Jabatan</h2>
              <button type="button" aria-label="Tutup daftar jabatan" disabled={busy} onClick={() => setStaffPositionManagerOpen(false)}>×</button>
            </div>
            <div className="staff-position-list">
              {staffPositions.map((position) => (
                <div className="staff-position-row" key={position.id}>
                  <span>{position.name}</span>
                  <div>
                    <button type="button" className="button secondary small" disabled={busy} onClick={() => setStaffPositionForm(position)}>Edit</button>
                    <button type="button" className="button danger small" disabled={busy} onClick={() => void deleteStaffPosition(position)}>Hapus</button>
                  </div>
                </div>
              ))}
              {!staffPositions.length && <p className="staff-position-empty">Belum ada jenis jabatan.</p>}
            </div>
            <form className="staff-position-form" onSubmit={(event) => void saveStaffPosition(event)}>
              <label>Nama jabatan
                <input required maxLength={100} value={staffPositionForm.name} onChange={(event) =>
                  setStaffPositionForm((current) => ({ ...current, name: event.target.value }))} placeholder="Contoh: Wakil Kepala Sekolah" />
              </label>
              <div className="staff-position-form-actions">
                {staffPositionForm.id && <button type="button" className="button secondary" disabled={busy} onClick={() => setStaffPositionForm({ id: '', name: '' })}>Batal edit</button>}
                <button type="submit" className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : staffPositionForm.id ? 'Simpan Perubahan' : 'Tambah Jabatan'}</button>
              </div>
            </form>
          </section>
        </div>,
        document.body,
      )}
      {staffModalOpen && createPortal(
        <div className="staff-modal-backdrop" role="presentation">
          <form className="staff-modal" onSubmit={(event) => void saveStaff(event)} role="dialog" aria-modal="true" aria-labelledby="staff-modal-title">
            <div className="staff-modal-heading"><h2 id="staff-modal-title">{staffForm.id ? 'Edit Pegawai' : 'Tambah Pegawai'}</h2><button type="button" aria-label="Tutup form pegawai" onClick={closeStaffModal}>×</button></div>
            <div className="staff-modal-grid">
              <label>Nama*<input required autoFocus value={staffForm.name} onChange={(event) => {
                const name = event.target.value;
                setStaffForm((current) => ({
                  ...current,
                  name,
                  qr_code: staffQrWasEdited ? current.qr_code : name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toUpperCase(),
                }));
              }} placeholder="Nama lengkap pegawai" /></label>
              <label>Jabatan*<SearchableDropdown required value={staffForm.position} options={staffPositionOptions.some((option) => option.value === staffForm.position) || !staffForm.position
                ? staffPositionOptions
                : [...staffPositionOptions, { value: staffForm.position, label: staffForm.position }]} placeholder="Pilih jabatan" searchPlaceholder="Cari jabatan" ariaLabel="Pilih jabatan pegawai" onChange={(position) => setStaffForm((current) => ({ ...current, position }))} /></label>
              <label>Nomor HP<input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={32} value={staffForm.phone} onChange={(event) => setStaffForm((current) => ({ ...current, phone: numericDigits(event.target.value) }))} placeholder="08xxxxxxxxxxx" /></label>
              <label>Jenis Kelamin<SearchableDropdown required value={staffForm.gender} options={[{value:'Laki-laki',label:'Laki-laki'}, {value:'Perempuan',label:'Perempuan'}]} placeholder="Pilih jenis kelamin" searchPlaceholder="Cari jenis kelamin" ariaLabel="Pilih jenis kelamin pegawai" onChange={(gender) => setStaffForm((current) => ({ ...current, gender: gender as '' | 'Laki-laki' | 'Perempuan' }))} /></label>
              <label className="staff-modal-wide">QR / Barcode<input value={staffForm.qr_code} onChange={(event) => {
                setStaffQrWasEdited(true);
                setStaffForm((current) => ({ ...current, qr_code: event.target.value }));
              }} placeholder="Kode QR atau barcode pegawai" /></label>
              <div className="staff-modal-wide">
                <ParticipantPhotoInput
                  label="Foto Pegawai"
                  value={staffForm.photo_data}
                  onChange={(photo_data) => setStaffForm((current) => ({ ...current, photo_data }))}
                  disabled={busy}
                />
              </div>
            </div>
            <div className="staff-modal-footer"><p><i>*</i> Kolom bertanda * wajib diisi</p><div><button type="button" className="button secondary" onClick={closeStaffModal}>Batal</button><button className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : staffForm.id ? 'Simpan Perubahan' : 'Tambah Pegawai'}</button></div></div>
          </form>
        </div>,
        document.body,
      )}
      {staffDetail && createPortal(
        <div className="staff-modal-backdrop" role="presentation">
          <section className="staff-modal staff-detail-modal" role="dialog" aria-modal="true" aria-labelledby="staff-detail-title">
            <div className="staff-modal-heading"><h2 id="staff-detail-title">Detail Pegawai</h2><button type="button" aria-label="Tutup detail pegawai" onClick={() => setStaffDetail(null)}>×</button></div>
            {(() => {
              const record = staffDetail as Record<string, unknown>;
              const id = String(record.id ?? '');
              const metadata = readStaffMetadata(session ? String(session.school.id) : '')[id];
              const name = formatDisplayName(record.name ?? record.display_name);
              const position = String(record.position ?? metadata?.position ?? record.role_name ?? '');
              const phone = String(record.phone ?? metadata?.phone ?? '');
              const qrCode = String(record.qr_code ?? metadata?.qr_code ?? '');
              const gender = String(record.gender ?? metadata?.gender ?? '');
              const initials = name.split(/\s+/).map((word) => word[0]).join('').slice(0, 2).toUpperCase();
              return <><div className="staff-detail-person"><span>{initials}</span><div><strong>{name}</strong><small>{position || 'Pegawai'}</small></div></div><div className="staff-detail-grid"><article><small>Jabatan</small><strong>{position || '-'}</strong></article><article><small>Nomor HP</small><strong><PhoneDisplay value={phone} /></strong></article><article><small>Jenis Kelamin</small><strong>{gender || '-'}</strong></article><article><small>QR / Barcode</small><strong>{qrCode || '-'}</strong></article><article><small>Status</small><strong>{Number(record.is_active) === 0 ? 'Nonaktif' : 'Aktif'}</strong></article></div></>;
            })()}
          </section>
        </div>,
        document.body,
      )}
      {participantDetail && createPortal(
        <div className="participant-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setParticipantDetail(null);
        }}>
          <section className="participant-modal participant-detail-modal" role="dialog" aria-modal="true" aria-labelledby="participant-detail-title">
            <div className="participant-modal-heading">
              <h2 id="participant-detail-title">Detail Siswa</h2>
              <button type="button" className="participant-modal-close" aria-label="Tutup detail siswa" onClick={() => setParticipantDetail(null)}>×</button>
            </div>
            <div className="participant-detail-grid">
              <div className="participant-detail-item"><span>Nama</span><strong>{formatDisplayName(participantDetail.full_name)}</strong></div>
              <div className="participant-detail-item"><span>NISN</span><strong>{numericDigits(participantDetail.nisn ?? '') || '—'}</strong></div>
              <div className="participant-detail-item"><span>Tempat Lahir</span><strong>{participantDetail.birth_place || '—'}</strong></div>
              <div className="participant-detail-item"><span>Tanggal Lahir</span><strong>{participantDetail.birth_date?.slice(0, 10) || '—'}</strong></div>
              <div className="participant-detail-item"><span>Jenis Kelamin</span><strong>{participantDetail.gender || '—'}</strong></div>
              <div className="participant-detail-item"><span>Alamat</span><strong>{participantDetail.address || '—'}</strong></div>
              <div className="participant-detail-item"><span>Kelas</span><strong>{participantDetail.classroom_name ?? classrooms.find((item) => item.id === participantDetail.classroom_id)?.name ?? '—'}</strong></div>
              <div className="participant-detail-item"><span>QR / Barcode</span><strong>{participantDetail.qr_code || '—'}</strong></div>
              <div className="participant-detail-item"><span>No HP</span><strong><PhoneDisplay value={participantDetail.participant_phone} /></strong></div>
            </div>
          </section>
        </div>,
        document.body,
      )}
      {participantModalOpen && can('participants.edit') && <div className="participant-modal-backdrop" role="presentation">
        <form className="participant-modal" onSubmit={(event) => void saveParticipant(event)} role="dialog" aria-modal="true" aria-labelledby="participant-modal-title">
          <div className="participant-modal-heading">
            <h2 id="participant-modal-title">{editingParticipantId ? 'Edit Siswa' : 'Tambah Siswa'}</h2>
            <button type="button" className="participant-modal-close" aria-label="Tutup pop-up tambah siswa" onClick={closeParticipantModal}>×</button>
          </div>
          <div className="participant-modal-grid">
            <label>Nama<input required autoFocus value={participantForm.full_name} onChange={(event) => {
              const name = event.target.value;
              setParticipantForm((current) => ({
                ...current,
                full_name: name,
                qr_code: qrWasEdited ? current.qr_code : name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toUpperCase(),
              }));
            }} /></label>
            <label>NISN<input type="text" maxLength={10} inputMode="numeric" pattern="[0-9]*" value={participantForm.nisn} onChange={(event) => setParticipantForm((current) => ({ ...current, nisn: numericDigits(event.target.value).slice(0, 10) }))} placeholder="Nomor Induk Siswa Nasional" /></label>
            <label>Tempat Lahir<input maxLength={100} value={participantForm.birth_place} onChange={(event) => setParticipantForm((current) => ({ ...current, birth_place: event.target.value }))} placeholder="Kota tempat lahir" /></label>
            <label>Tanggal Lahir<DatePicker value={participantForm.birth_date} onChange={(birth_date) => setParticipantForm((current) => ({ ...current, birth_date }))} ariaLabel="tanggal lahir" placeholder="Pilih tanggal lahir" variant="birth-date" /></label>
            <label>Jenis Kelamin<SearchableDropdown required value={participantForm.gender} options={[{value:'Laki-laki',label:'Laki-laki'}, {value:'Perempuan',label:'Perempuan'}]} placeholder="Pilih jenis kelamin" searchPlaceholder="Cari jenis kelamin" ariaLabel="Pilih jenis kelamin" onChange={(gender) => setParticipantForm((current) => ({ ...current, gender: gender as '' | 'Laki-laki' | 'Perempuan' }))} /></label>
            <label>Alamat<textarea maxLength={500} rows={3} value={participantForm.address} onChange={(event) => setParticipantForm((current) => ({ ...current, address: event.target.value }))} placeholder="Alamat lengkap siswa" /></label>
            <label>Kelas<SearchableDropdown required value={participantForm.classroom_id} options={classrooms.map((item) => ({ value: item.id, label: item.name }))} placeholder="Pilih kelas" searchPlaceholder="Cari kelas" ariaLabel="Pilih kelas" onChange={(classroomId) => setParticipantForm((current) => ({ ...current, classroom_id: classroomId }))} /></label>
            <label>QR / Barcode<input required value={participantForm.qr_code} onChange={(event) => {
              setQrWasEdited(true);
              setParticipantForm((current) => ({ ...current, qr_code: event.target.value }));
            }} /></label>
            <label>No HP<input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={13} placeholder="08xxxxxxxxxxx" value={participantForm.participant_phone} onChange={(event) => setParticipantForm((current) => ({ ...current, participant_phone: numericDigits(event.target.value).slice(0, 13) }))} /></label>
            <ParticipantPhotoInput
              value={participantForm.photo_data}
              disabled={busy}
              onChange={(photo_data) => setParticipantForm((current) => ({ ...current, photo_data }))}
            />
          </div>
          <div className="participant-modal-actions">
            <button type="button" className="button secondary" onClick={closeParticipantModal}>Batal</button>
            <button className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : editingParticipantId ? 'Simpan Perubahan' : 'Tambah Siswa'}</button>
          </div>
        </form>
      </div>}
      {confirmationPrompt}
      {scannerMenuOpen && <div className="pin-modal-backdrop" role="presentation">
        <form className="pin-modal" onSubmit={(event) => void unlockScannerMenu(event)} role="dialog" aria-modal="true" aria-labelledby="scanner-pin-title">
          <div className="pin-modal-icon" aria-hidden="true">PIN</div>
          <h2 id="scanner-pin-title">{scannerMenuTarget === 'manual-attendance'
            ? 'Konfirmasi absensi manual'
            : scannerMenuTarget === 'reset-history'
              ? 'Konfirmasi reset riwayat'
               : scannerMenuTarget === 'attendance-mode'
                 ? `Konfirmasi ${attendanceModeTarget === 'event' ? 'Absensi Event' : 'Absensi Reguler'}`
              : 'Masuk ke menu sekolah'}</h2>
          <p>{scannerMenuTarget === 'attendance-mode'
             ? 'Masukkan PIN scanner untuk mengganti mode absensi.'
             : 'Masukkan PIN scanner untuk melanjutkan.'}</p>
          {scannerMenuTarget === 'attendance-mode' && attendanceModeTarget === 'event' && (
             <label className="pin-modal-event-select">Event hari ini
               <SearchableDropdown
                 value={attendanceEventSelection}
                 options={availableCustomAttendanceEvents().map((item) => ({
                   value: item.id,
                   label: item.name,
                 }))}
                 placeholder="Pilih event hari ini"
                 searchPlaceholder="Cari event"
                 disabled={!availableCustomAttendanceEvents().length}
                 ariaLabel="Pilih event hari ini"
                 onChange={setAttendanceEventSelection}
               />
               {!availableCustomAttendanceEvents().length && (
                 <small>Tidak ada event aktif pada jadwal hari ini.</small>
               )}
             </label>
          )}
          <input className="pin-modal-input" type="password" inputMode="numeric" pattern="\d{4,6}" minLength={4} maxLength={6} autoComplete="off" required autoFocus value={scannerMenuPin} onChange={(event) => setScannerMenuPin(event.target.value.replace(/\D/g, '').slice(0, 6))} />
          {error && <div className="pin-modal-error">{error}</div>}
          <div className="pin-modal-actions">
            <button type="button" className="button secondary" onClick={() => { setScannerMenuOpen(false); setScannerMenuPin(''); setError(''); }}>Batal</button>
             <button
               className="button primary"
               disabled={scannerUnlockBusy || (
                 scannerMenuTarget === 'attendance-mode' &&
                 attendanceModeTarget === 'event' &&
                 (!attendanceEventSelection || !availableCustomAttendanceEvents().length)
               )}
             >{scannerUnlockBusy
               ? 'Memeriksa…'
               : scannerMenuTarget === 'attendance-mode'
                 ? attendanceModeTarget === 'event' ? 'Buka Absensi Event' : 'Buka Absensi Reguler'
                 : scannerMenuTarget === 'reset-history' ? 'Lanjutkan' : 'Buka menu'}</button>
          </div>
        </form>
      </div>}
      {manualAttendanceOpen && <div className="pin-modal-backdrop" role="presentation">
        <section className="pin-modal manual-attendance-modal" role="dialog" aria-modal="true" aria-label="Absensi manual">
          <label>Pilih kategori
            <SearchableDropdown
              value={manualAttendanceTarget}
              options={[
                { value: 'participant', label: 'Peserta Didik' },
                { value: 'employee', label: 'Pegawai' },
              ]}
              placeholder="Pilih kategori"
              searchPlaceholder="Pilih kategori"
              showSearch={false}
              disabled={scannerAttendanceMode === 'event'}
              ariaLabel="Pilih kategori absensi"
              onChange={(value) => {
                setManualAttendanceTarget(value === 'employee' ? 'employee' : 'participant');
                setManualClassroomId('');
                setManualParticipantId('');
              }}
            />
          </label>
          {manualAttendanceTarget === 'participant' && <label>Pilih kelas
            <SearchableDropdown
              value={manualClassroomId}
              options={classrooms.map((classroom) => ({ value: classroom.id, label: classroom.name }))}
              placeholder="Pilih kelas"
              searchPlaceholder="Ketik nama kelas untuk mencari"
              ariaLabel="Pilih kelas peserta didik"
              onChange={(value) => {
                setManualClassroomId(value);
                setManualParticipantId('');
              }}
            />
          </label>}
          <label>Pilih nama
            <SearchableDropdown
              value={manualParticipantId}
              options={manualAttendanceTarget === 'employee'
                ? staffRecords
                  .map((staff) => ({ value: String(staff.id), label: formatDisplayName(staff.name) }))
                : participants
                  .filter((participant) => participant.classroom_id === manualClassroomId)
                  .map((participant) => ({ value: String(participant.id), label: formatDisplayName(participant.full_name) }))}
              placeholder={manualAttendanceTarget === 'employee' ? 'Pilih pegawai' : 'Pilih peserta didik'}
              searchPlaceholder="Ketik nama untuk mencari"
              disabled={manualAttendanceTarget === 'participant' && !manualClassroomId}
              showSearch
              ariaLabel={manualAttendanceTarget === 'employee' ? 'Pilih pegawai' : 'Pilih peserta didik'}
              onChange={setManualParticipantId}
            />
          </label>
          <div className="pin-modal-actions">
            <button type="button" className="button secondary" disabled={manualAttendanceBusy} onClick={() => {
              setManualAttendanceOpen(false);
              setManualClassroomId('');
              setManualParticipantId('');
              setManualAttendanceTarget('participant');
            }}>Batal</button>
            <button type="button" className="button primary" disabled={!manualParticipantId || manualAttendanceBusy} onClick={() => void submitManualAttendance()}>{manualAttendanceBusy ? 'Mencatat…' : 'Catat absensi'}</button>
          </div>
        </section>
      </div>}
    </div>
  );
}

function formatAttendanceDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '—';
}

interface RecentAttendanceScan {
  id_unik: string;
  participant_id: string;
  participant_name: string;
  attendance_date: string;
  event_type: string;
  client_timestamp: string;
  person_type: 'participant' | 'employee';
  status_sync: 'pending' | 'synced';
}

interface ServerRecentAttendanceScan extends Omit<RecentAttendanceScan, 'client_timestamp' | 'status_sync'> {
  client_timestamp_utc: string;
}

function RecentServerScanList({ token, schoolId, timeZone, refreshKey }: { token: string; schoolId: string | number; timeZone: string; refreshKey: string }) {
  const [items, setItems] = useState<RecentAttendanceScan[]>([]);
  const [error, setError] = useState('');
  const [localError, setLocalError] = useState('');
  const [pendingScans, setPendingScans] = useState<RecentAttendanceScan[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const attendanceDate = schoolDateAt(new Date(), timeZone || 'Asia/Jakarta');
    void database(schoolId).then((db) => db.getAll('queue')).then((scans) => {
      if (!active) return;
      setPendingScans(scans
        .filter((scan) => scan.status_sync === 'pending' &&
          scan.jenis_absen !== 'custom_event' &&
          scan.attendance_date === attendanceDate)
        .map((scan) => ({
          id_unik: scan.id_unik,
          participant_id: String(scan.id_peserta),
          participant_name: scan.participant_name ?? 'Nama tidak tersedia',
          attendance_date: scan.attendance_date,
          event_type: scan.jenis_absen,
          client_timestamp: scan.client_timestamp,
          person_type: scan.person_type ?? 'participant',
          status_sync: 'pending',
        })));
      setLocalError('');
    }).catch((reason: unknown) => {
      if (active) setLocalError(reason instanceof Error ? reason.message : 'Antrean lokal gagal dimuat.');
    });
    const load = () => {
      void request<{ attendance: ServerRecentAttendanceScan[] }>('/school/attendance/recent', token, {
        signal: controller.signal,
      }).then((result) => {
        if (!active) return;
        setItems(result.attendance.map((scan) => ({
          ...scan,
          client_timestamp: scan.client_timestamp_utc,
          status_sync: 'synced',
        })));
        setError('');
        setLoading(false);
      }).catch((reason: unknown) => {
        if (!active || controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : 'Scan terbaru gagal dimuat.');
        setLoading(false);
      });
    };
    load();
    const timer = window.setInterval(load, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      controller.abort();
    };
  }, [token, schoolId, timeZone, refreshKey]);

  const eventLabel = (eventType: string) => {
    if (eventType === 'check_in') return 'Masuk';
    if (eventType === 'check_out') return 'Pulang';
    if (eventType === 'permission_check_out') return 'Izin Pulang';
    if (eventType === 'permission_out') return 'Izin Keluar';
    return 'Masuk Kembali';
  };
  const visibleItems = Array.from(new Map(
    [...pendingScans, ...items]
      .map((item) => [item.id_unik, item] as const),
  ).values())
    .sort((left, right) => new Date(right.client_timestamp).getTime() - new Date(left.client_timestamp).getTime())
    .slice(0, 20);
  const warning = [error, localError].filter(Boolean).join(' · ');

  return <div className="table-scroll">
    {warning && visibleItems.length > 0 && <p role="alert">{warning}</p>}
    <table><thead><tr><th>Nama</th><th>Waktu</th><th>Status</th><th>Status server</th></tr></thead><tbody>
      {visibleItems.map((item) => <tr key={`${item.person_type}-${item.id_unik}`}>
        <td>{formatDisplayName(item.participant_name)}</td>
        <td>{toLocalTime(item.client_timestamp, timeZone)}</td>
        <td>{eventLabel(item.event_type)}</td>
        <td><span className={`tag ${item.status_sync}`}>{item.status_sync === 'synced' ? 'Tersimpan di server' : 'Belum ke server'}</span></td>
      </tr>)}
      {!visibleItems.length && <tr><td colSpan={4} className="empty">
        {warning || (loading ? 'Memuat scan terbaru…' : 'Belum ada scan hari ini.')}
      </td></tr>}
    </tbody></table>
  </div>;
}

function LocalQueueList({ schoolId, refreshKey, timeZone = 'Asia/Jakarta', todayDate, todayOnly = false, compact = false, eventOnly = false, eventId = '', headerless = false }: { schoolId: string | number; refreshKey: string; timeZone?: string; todayDate?: string; todayOnly?: boolean; compact?: boolean; eventOnly?: boolean; eventId?: string; headerless?: boolean }) {
  const [items, setItems] = useState<QueuedScan[]>([]);
  const [participantNames, setParticipantNames] = useState<Map<string, string>>(new Map());
  const currentSchoolDate = todayDate ?? dateInTimeZone(new Date(), timeZone);
  useEffect(() => {
    let active = true;
    void database(schoolId).then(async (db) => {
      const queue = db.transaction('queue').store.index('by-client-timestamp');
      const recentScans: QueuedScan[] = [];
      let cursor = await queue.openCursor(null, 'prev');
      while (cursor && recentScans.length < 20) {
        const scan = cursor.value;
        const matchesMode = eventOnly
          ? scan.jenis_absen === 'custom_event' && scan.custom_event_id === eventId
          : scan.jenis_absen !== 'custom_event';
        if (matchesMode && (!todayOnly || scan.attendance_date === currentSchoolDate)) {
          recentScans.push(scan);
        }
        cursor = await cursor.continue();
      }
      const missingParticipantIds = [...new Set(
        recentScans
          .filter((scan) => !scan.participant_name)
          .map((scan) => scan.id_peserta),
      )];
      const cachedParticipants = await Promise.all(
        missingParticipantIds.map((id) => db.get('participants', id)),
      );
      const names = new Map<string, string>();
      cachedParticipants.forEach((participant, index) => {
        if (participant) names.set(missingParticipantIds[index], participant.full_name);
      });
      if (active) {
        setItems(recentScans);
        setParticipantNames(names);
      }
    }).catch((error: unknown) => console.error('Riwayat lokal gagal dimuat.', error));
    return () => { active = false; };
  }, [schoolId, refreshKey, currentSchoolDate, todayOnly, eventOnly, eventId]);
  return <div className={`table-scroll${headerless ? ' is-headerless' : ''}`}><table aria-label={headerless ? 'Riwayat scan absensi' : undefined}>
    {!headerless && <thead><tr><th>Nama</th>{!compact && <th>Tanggal</th>}<th>Waktu</th><th>Status</th><th>Status server</th></tr></thead>}
    <tbody>
    {items.map((item) => <tr key={item.id_unik}>
      <td>{formatDisplayName(item.participant_name ?? participantNames.get(item.id_peserta) ?? 'Nama tidak tersedia')}</td>
      {!compact && <td>{formatAttendanceDate(item.attendance_date)}</td>}
      <td>{toLocalTime(item.client_timestamp, timeZone)}</td>
      <td>{item.jenis_absen === 'custom_event'
        ? `Event · ${item.custom_event_name ?? 'Absensi Event'}`
        : item.jenis_absen === 'check_in'
        ? 'Masuk'
        : item.jenis_absen === 'check_out'
          ? 'Pulang'
          : item.jenis_absen === 'permission_check_out'
            ? 'Izin Pulang'
          : item.jenis_absen === 'permission_out'
            ? 'Izin Keluar'
            : 'Masuk Kembali'}</td>
      <td><span className={`tag ${item.status_sync}`}>{item.status_sync === 'synced' ? 'Tersimpan di server' : 'Belum ke server'}</span></td>
    </tr>)}
    {!items.length && <tr><td colSpan={compact ? 4 : 5} className="empty">{eventOnly ? 'Belum ada absensi event tersimpan di perangkat ini.' : headerless ? 'Belum ada riwayat scan.' : 'Belum ada scan hari ini.'}</td></tr>}
  </tbody></table></div>;
}

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import ClockTimePicker from '../../school-portal/src/components/ClockTimePicker';
import DatePicker from '../../school-portal/src/components/DatePicker';
import SearchableDropdown from '../../school-portal/src/components/SearchableDropdown';

const TOKEN_KEY = 'saas_super_admin_token';
const SESSION_EXPIRED_EVENT = 'super-admin-session-expired';
const DEFAULT_API_BASE = 'https://saas-backend-production-82a0b10c.up.railway.app/api';
const API_BASE = (
  import.meta.env.VITE_API_BASE_URL ||
  (import.meta.env.PROD ? DEFAULT_API_BASE : '/api')
).replace(/\/$/, '');
type SubscriptionStatus = 'trial' | 'aktif' | 'suspend' | 'lifetime';

interface School {
  id: number;
  name: string;
  slug: string;
  school_code: string;
  timezone: string;
  subscription_status: SubscriptionStatus;
  trial_ends_at: string | null;
  subscription_expires_at: string | null;
  participant_quota: number;
  is_active: boolean | number;
  admin_username: string | null;
  admin_whatsapp_phone: string | null;
}

interface SubscriptionPayment {
  order_id: string;
  school_id: string;
  school_name: string;
  school_timezone: string | null;
  provider: 'xendit' | 'duitku' | 'kasera' | 'qris';
  plan: 'monthly' | 'lifetime';
  amount: number;
  status: 'pending' | 'paid' | 'expired' | 'failed';
  provider_reference: string | null;
  paid_at: string | null;
  created_at: string;
  proof_status: 'pending' | 'approved' | 'rejected' | null;
  review_note: string | null;
}

interface PageResult {
  page: number;
  page_size: number;
  total: number;
}

interface PlatformDashboard {
  metrics: {
    schools_total: number;
    schools_active: number;
    schools_trial: number;
    schools_suspended: number;
    schools_expiring_soon: number;
    payments_this_month: number;
    revenue_this_month: number;
    qris_pending_review: number;
  };
  integrations: {
    whatsapp: {
      configured: boolean;
      enabled: boolean;
      last_test_at: string | null;
      last_test_status: string | null;
      last_test_message: string | null;
    };
    payments: {
      provider: string;
      configured: boolean;
      enabled: boolean;
      last_webhook_at: string | null;
      last_webhook_status: number | null;
    }[];
    qris: { enabled: boolean };
    backup: {
      enabled: boolean;
      last_status: string;
      last_run_at: string | null;
      last_error: string | null;
    };
  };
  webhooks: {
    provider: string;
    route: string;
    status_code: number;
    created_at: string;
  }[];
}

interface WhatsappGatewaySettings {
  endpoint_url: string;
  is_enabled: boolean;
  is_configured: boolean;
  token_hint: string;
  last_test_at: string | null;
  last_test_status: 'success' | 'failed' | 'accepted' | null;
  last_test_message: string | null;
}

interface SchoolForm {
  name: string;
  slug: string;
  subscription_status: SubscriptionStatus;
  participant_quota: number;
  initial_admin: {
    username: string;
    display_name: string;
    password: string;
  };
}

interface SchoolEditForm {
  name: string;
  subscription_status: SubscriptionStatus;
  subscription_expires_at: string;
  participant_quota: number;
  admin_username: string;
  admin_whatsapp_phone: string;
}

interface ResetCredentials {
  schoolName: string;
  username: string;
  temporaryPassword: string;
}

type PasswordResetMode = 'generate' | 'custom';

interface ConfirmationDialog {
  title: string;
  message: string;
  confirmLabel: string;
}

interface BillingPrices {
  monthly_price: number;
  lifetime_price: number;
  providers?: { xendit: boolean; duitku: boolean; kasera: boolean };
}

interface PaymentGatewaySettings {
  credential_source: 'database' | 'environment';
  callback_urls: { xendit: string; duitku: string; kasera: string };
  xendit: {
    configured: boolean;
    enabled: boolean;
    secret_key_hint: string;
    callback_token_hint: string;
  };
  duitku: {
    configured: boolean;
    enabled: boolean;
    environment: 'production' | 'sandbox';
    merchant_code_hint: string;
    api_key_hint: string;
  };
  kasera: {
    configured: boolean;
    enabled: boolean;
    api_key_hint: string;
    webhook_secret_hint: string;
  };
}

interface PaymentGatewayForm {
  xendit_enabled: boolean;
  xendit_secret_key: string;
  xendit_callback_token: string;
  duitku_enabled: boolean;
  duitku_environment: 'production' | 'sandbox';
  duitku_merchant_code: string;
  duitku_api_key: string;
  kasera_enabled: boolean;
  kasera_api_key: string;
  kasera_webhook_secret: string;
}

interface PlatformBackupSettings {
  backup_timezone: string;
  enabled: boolean;
  backup_time: string;
  bot_configured: boolean;
  chat_id_hint: string;
  last_status: 'never' | 'running' | 'success' | 'failed' | 'notification_failed';
  last_run_at: string | null;
  last_error: string | null;
}

interface OtpRateLimitSettings {
  max_requests_per_phone: number;
  window_minutes: number;
}

interface PlatformAuditLog {
  id: string;
  username: string;
  method: string;
  route: string;
  status_code: number;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
}

function formatPlatformTimestamp(value: string, timeZone: string): string {
  const timestamp = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(date);
}

function dateInTimeZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function formatSchoolDate(value: string, timeZone: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const timestamp = dateOnly
    ? `${value}T00:00:00Z`
    : /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
      ? value
      : `${value.replace(' ', 'T')}Z`;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeZone: dateOnly ? 'UTC' : timeZone,
    }).format(date);
}

type LoginView = 'login' | 'forgot-password' | 'reset-password';

type AdminModule =
  | 'dashboard'
  | 'school-list'
  | 'subscription-payments'
  | 'billing-prices'
  | 'payment-gateways'
  | 'branding'
  | 'whatsapp-gateway'
  | 'otp-limit'
  | 'apk-download'
  | 'profile-security'
  | 'audit-logs'
  | 'backup-schedule'
  | 'backup-restore';

const adminNavGroups: { label: string; items: { id: AdminModule; label: string }[] }[] = [
  {
    label: 'Ringkasan',
    items: [{ id: 'dashboard', label: 'Dashboard' }],
  },
  {
    label: 'Sekolah',
    items: [{ id: 'school-list', label: 'Daftar sekolah' }],
  },
  {
    label: 'Langganan',
    items: [
      { id: 'subscription-payments', label: 'Pembayaran' },
      { id: 'billing-prices', label: 'Harga langganan' },
      { id: 'payment-gateways', label: 'Metode pembayaran' },
    ],
  },
  {
    label: 'Pengaturan platform',
    items: [
      { id: 'branding', label: 'Branding aplikasi' },
      { id: 'whatsapp-gateway', label: 'WA Gateway' },
      { id: 'otp-limit', label: 'Batas permintaan OTP' },
      { id: 'apk-download', label: 'Distribusi APK' },
    ],
  },
  {
    label: 'Keamanan',
    items: [
      { id: 'profile-security', label: 'Profil dan keamanan' },
      { id: 'audit-logs', label: 'Audit log' },
    ],
  },
  {
    label: 'Backup platform',
    items: [
      { id: 'backup-schedule', label: 'Backup otomatis' },
      { id: 'backup-restore', label: 'Unduh dan restore' },
    ],
  },
];

const emptyForm: SchoolForm = {
  name: '',
  slug: '',
  subscription_status: 'trial',
  participant_quota: 500,
  initial_admin: { username: '', display_name: '', password: '' },
};

function PasswordEye({ visible }: { visible: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M2.5 12s3.2-6 9.5-6 9.5 6 9.5 6-3.2 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.7" />
      {!visible && <path d="m4 4 16 16" />}
    </svg>
  );
}

function AdminNavIcon({ module }: { module: AdminModule }) {
  let glyph: ReactNode;
  switch (module) {
    case 'dashboard':
      glyph = <><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="5" rx="1.5" /><rect x="13" y="10" width="8" height="11" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /></>;
      break;
    case 'school-list':
      glyph = <path d="M3 21h18M5 21V7l7-4 7 4v14M9 10h1m4 0h1m-6 4h1m4 0h1m-5 7v-4h2v4" />;
      break;
    case 'subscription-payments':
      glyph = <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></>;
      break;
    case 'billing-prices':
      glyph = <><path d="m20 13-7 7-10-10V3h7l10 10Z" /><circle cx="7.5" cy="7.5" r="1" /></>;
      break;
    case 'payment-gateways':
      glyph = <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 10h10m-7 4h7M5 5l3 3m11 11-3-3" /></>;
      break;
    case 'branding':
      glyph = <><path d="M12 3a9 9 0 1 0 0 18h1.2a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3c0-5-4-9-9-9Z" /><circle cx="7.5" cy="11" r=".8" /><circle cx="10" cy="7.5" r=".8" /><circle cx="15" cy="8" r=".8" /></>;
      break;
    case 'whatsapp-gateway':
      glyph = <><path d="M20 11.5a7.5 7.5 0 0 1-11 6.7L4 20l1.8-4.5A7.5 7.5 0 1 1 20 11.5Z" /><path d="M9 9c.4 2.2 1.8 3.6 4 4l1-1 2 1c-.4 1.5-1.4 2-2.5 1.8-3-.6-5.7-3.2-6.2-6.2C7 7.5 7.5 6.5 9 6l1 2-1 1Z" /></>;
      break;
    case 'otp-limit':
      glyph = <><circle cx="12" cy="13" r="8" /><path d="M12 9v4l3 2M9 2h6m-3 0v3" /></>;
      break;
    case 'apk-download':
      glyph = <><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M12 7v8m-3-3 3 3 3-3m-5 6h4" /></>;
      break;
    case 'profile-security':
      glyph = <><circle cx="10" cy="8" r="4" /><path d="M3 20c0-4 3-6 7-6m7-1 4 2v3c0 2-2 3.5-4 4-2-.5-4-2-4-4v-3l4-2Z" /></>;
      break;
    case 'audit-logs':
      glyph = <><path d="M4 5h12M4 10h9M4 15h7M4 20h7" /><circle cx="17" cy="16" r="3" /><path d="m19.2 18.2 2 2" /></>;
      break;
    case 'backup-schedule':
      glyph = <><ellipse cx="11" cy="5" rx="7" ry="3" /><path d="M4 5v10c0 1.7 3.1 3 7 3m7-13v5M4 10c0 1.7 3.1 3 7 3" /><circle cx="17" cy="17" r="4" /><path d="M17 15v2l1.5 1" /></>;
      break;
    case 'backup-restore':
      glyph = <><ellipse cx="12" cy="5" rx="7" ry="3" /><path d="M5 5v5c0 1.7 3.1 3 7 3m7-8v5M5 10v5c0 1.7 3.1 3 7 3" /><path d="M14 18h6m-3-3 3 3-3 3" /></>;
      break;
  }
  return <svg viewBox="0 0 24 24">{glyph}</svg>;
}

function SchoolActionIcon({ kind }: { kind: 'edit' | 'reset' | 'delete' }) {
  const glyph = kind === 'edit'
    ? <><path d="m14 5 5 5M4 20l4-.8L19 8a2.1 2.1 0 0 0-3-3L5 16l-1 4Z" /><path d="M12 20h8" /></>
    : kind === 'reset'
      ? <><circle cx="8" cy="15" r="4" /><path d="m11 12 8-8 2 2-2 2 2 2-3 3-2-2-2 2" /></>
      : <><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" /></>;
  return <svg viewBox="0 0 24 24" aria-hidden="true">{glyph}</svg>;
}

function phoneNationalDigits(value: string) {
  const digits = value.replace(/\D/g, '');
  const national = digits.startsWith('62') ? digits.slice(2) : digits.replace(/^0+/, '');
  return national.slice(0, 13);
}

async function request<T>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  notifyExpiredSuperAdminSession(response, token, payload);
  if (!response.ok) {
    const apiError = payload.error;
    const message = typeof apiError === 'string'
      ? apiError
      : apiError && typeof apiError === 'object' &&
        typeof (apiError as Record<string, unknown>).message === 'string'
        ? (apiError as Record<string, unknown>).message as string
        : `Permintaan gagal (${response.status}).`;
    throw new Error(message);
  }
  return payload as T;
}

function notifyExpiredSuperAdminSession(response: Response, token: string, payload: unknown) {
  if (!token || response.status !== 401 || !payload || typeof payload !== 'object') return;
  const apiError = (payload as { error?: unknown }).error;
  if (apiError && typeof apiError === 'object' && 'code' in apiError &&
      apiError.code === 'UNAUTHENTICATED') {
    window.dispatchEvent(new CustomEvent<string>(SESSION_EXPIRED_EVENT, { detail: token }));
  }
}

function slugify(value: string) {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '');
}

function readLogoFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string'
      ? resolve(reader.result)
      : reject(new Error('File logo tidak dapat dibaca.'));
    reader.onerror = () => reject(new Error('File logo tidak dapat dibaca.'));
    reader.readAsDataURL(file);
  });
}

function validAdminPassword(value: string) {
  return value.length >= 8 && new TextEncoder().encode(value).length <= 72 &&
    /[A-Z]/.test(value) && /\d/.test(value) && /[^A-Za-z0-9\s]/.test(value);
}

function utcDateTimeInput(value: string | null) {
  if (!value) return '';
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 16);
}

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) ?? '');
  const [activeModule, setActiveModule] = useState<AdminModule>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [schools, setSchools] = useState<School[]>([]);
  const [createSchoolOpen, setCreateSchoolOpen] = useState(false);
  const [showInitialAdminPassword, setShowInitialAdminPassword] = useState(false);
  const [subscriptionPayments, setSubscriptionPayments] = useState<SubscriptionPayment[]>([]);
  const [dashboard, setDashboard] = useState<PlatformDashboard | null>(null);
  const [schoolSearchInput, setSchoolSearchInput] = useState('');
  const [schoolSearch, setSchoolSearch] = useState('');
  const [schoolPage, setSchoolPage] = useState(1);
  const [schoolPagination, setSchoolPagination] = useState<PageResult>({ page: 1, page_size: 25, total: 0 });
  const [paymentSearchInput, setPaymentSearchInput] = useState('');
  const [paymentSearch, setPaymentSearch] = useState('');
  const [paymentStatus, setPaymentStatus] = useState('all');
  const [paymentPage, setPaymentPage] = useState(1);
  const [paymentPagination, setPaymentPagination] = useState<PageResult>({ page: 1, page_size: 25, total: 0 });
  const [qrisImageDataUrl, setQrisImageDataUrl] = useState('');
  const [qrisBusy, setQrisBusy] = useState(false);
  const [qrisProofs, setQrisProofs] = useState<Record<string, string>>({});
  const [qrisReviewNotes, setQrisReviewNotes] = useState<Record<string, string>>({});
  const [backupHistory, setBackupHistory] = useState<{ filename: string; size: number; last_modified: string }[]>([]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loginView, setLoginView] = useState<LoginView>('login');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [forgotPhone, setForgotPhone] = useState('');
  const [resetChallengeId, setResetChallengeId] = useState('');
  const [resetOtp, setResetOtp] = useState('');
  const [resetPassword, setResetPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [recoveryPhone, setRecoveryPhone] = useState('');
  const [recoveryPhoneInput, setRecoveryPhoneInput] = useState('');
  const [recoveryCurrentPassword, setRecoveryCurrentPassword] = useState('');
  const [recoveryPhoneBusy, setRecoveryPhoneBusy] = useState(false);
  const [changePasswordForm, setChangePasswordForm] = useState({
    current_password: '',
    new_password: '',
    confirm_password: '',
  });
  const [changePasswordBusy, setChangePasswordBusy] = useState(false);
  const [auditLogs, setAuditLogs] = useState<PlatformAuditLog[]>([]);
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [auditDeleteBusy, setAuditDeleteBusy] = useState(false);
  const [form, setForm] = useState<SchoolForm>(emptyForm);
  const [manualCodes, setManualCodes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [logoDataUrl, setLogoDataUrl] = useState('');
  const [logoAvailable, setLogoAvailable] = useState(false);
  const [logoVersion, setLogoVersion] = useState(0);
  const [gatewaySettings, setGatewaySettings] = useState<WhatsappGatewaySettings>({
    endpoint_url: '',
    is_enabled: false,
    is_configured: false,
    token_hint: '',
    last_test_at: null,
    last_test_status: null,
    last_test_message: null,
  });
  const [gatewayToken, setGatewayToken] = useState('');
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayTestPhone, setGatewayTestPhone] = useState('');
  const [gatewayTestBusy, setGatewayTestBusy] = useState(false);
  const gatewayUsesFonnte = (() => {
    try {
      return new URL(gatewaySettings.endpoint_url).hostname.toLowerCase() === 'api.fonnte.com';
    } catch {
      return false;
    }
  })();
  const [apkDriveUrl, setApkDriveUrl] = useState('');
  const [apkBusy, setApkBusy] = useState(false);
  const [billingPrices, setBillingPrices] = useState<BillingPrices>({
    monthly_price: 50000,
    lifetime_price: 1000000,
    providers: { xendit: false, duitku: false, kasera: false },
  });
  const [billingBusy, setBillingBusy] = useState(false);
  const [paymentGatewaySettings, setPaymentGatewaySettings] = useState<PaymentGatewaySettings | null>(null);
  const [paymentGatewayForm, setPaymentGatewayForm] = useState<PaymentGatewayForm>({
    xendit_enabled: false,
    xendit_secret_key: '',
    xendit_callback_token: '',
    duitku_enabled: false,
    duitku_environment: 'production',
    duitku_merchant_code: '',
    duitku_api_key: '',
    kasera_enabled: false,
    kasera_api_key: '',
    kasera_webhook_secret: '',
  });
  const [paymentGatewayBusy, setPaymentGatewayBusy] = useState(false);
  const [backupSettings, setBackupSettings] = useState<PlatformBackupSettings>({
    backup_timezone: 'Asia/Jakarta',
    enabled: false,
    backup_time: '02:00',
    bot_configured: false,
    chat_id_hint: '',
    last_status: 'never',
    last_run_at: null,
    last_error: null,
  });
  const [backupBotToken, setBackupBotToken] = useState('');
  const [backupChatId, setBackupChatId] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupAction, setBackupAction] = useState<'save' | 'run' | 'download' | 'restore' | null>(null);
  const [platformRestoreFile, setPlatformRestoreFile] = useState<File | null>(null);
  const [platformRestoreConfirmation, setPlatformRestoreConfirmation] = useState('');
  const [otpRateLimit, setOtpRateLimit] = useState<OtpRateLimitSettings>({
    max_requests_per_phone: 10,
    window_minutes: 30,
  });
  const [otpRateLimitLoaded, setOtpRateLimitLoaded] = useState(false);
  const [otpRateLimitBusy, setOtpRateLimitBusy] = useState(false);
  const [applicationName, setApplicationName] = useState('Ruang Hadir');
  const [applicationNameBusy, setApplicationNameBusy] = useState(false);
  const [editingSchool, setEditingSchool] = useState<School | null>(null);
  const [schoolEditForm, setSchoolEditForm] = useState<SchoolEditForm>({
    name: '',
    subscription_status: 'trial',
    subscription_expires_at: '',
    participant_quota: 500,
    admin_username: '',
    admin_whatsapp_phone: '',
  });
  const [deleteTarget, setDeleteTarget] = useState<School | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [resetCredentials, setResetCredentials] = useState<ResetCredentials | null>(null);
  const [passwordResetTarget, setPasswordResetTarget] = useState<School | null>(null);
  const [passwordResetMode, setPasswordResetMode] = useState<PasswordResetMode>('generate');
  const [customAdminPassword, setCustomAdminPassword] = useState('');
  const [showCustomAdminPassword, setShowCustomAdminPassword] = useState(false);
  const [confirmationDialog, setConfirmationDialog] = useState<ConfirmationDialog | null>(null);
  const confirmationResolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const toastMessage = error || auditError || notice;

  useEffect(() => {
    if (!error && !notice && !auditError) return;
    const timeout = window.setTimeout(() => {
      setError('');
      setNotice('');
      setAuditError('');
    }, 2000);
    return () => window.clearTimeout(timeout);
  }, [error, notice, auditError]);

  useEffect(() => {
    const handleExpiredSession = (event: Event) => {
      const expiredToken = (event as CustomEvent<string>).detail;
      if (!expiredToken || sessionStorage.getItem(TOKEN_KEY) !== expiredToken) return;
      sessionStorage.removeItem(TOKEN_KEY);
      setToken('');
      setSchools([]);
      setError('Sesi Super Admin telah berakhir. Silakan masuk kembali.');
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handleExpiredSession);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handleExpiredSession);
  }, []);

  useEffect(() => {
    if (!confirmationDialog) return;
    const bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') resolveConfirmation(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = bodyOverflow;
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [confirmationDialog]);

  useEffect(() => {
    let active = true;
    fetch(`${API_BASE}/branding`, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Nama aplikasi gagal dimuat (${response.status}).`);
        return response.json() as Promise<{ application_name?: string }>;
      })
      .then((result) => {
        if (active && result.application_name) setApplicationName(result.application_name);
      })
      .catch((reason: unknown) => console.error('Nama aplikasi gagal dimuat.', reason));
    return () => { active = false; };
  }, []);

  useEffect(() => {
    document.title = `Super Admin · ${applicationName}`;
  }, [applicationName]);

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    fetch(`${API_BASE}/branding/logo?v=${logoVersion}`, { cache: 'no-store' })
      .then(async (response) => {
        if (response.status === 404) {
          if (active) setLogoAvailable(false);
          return null;
        }
        if (!response.ok) throw new Error(`Logo platform gagal dimuat (${response.status}).`);
        return response.blob();
      })
      .then((blob) => {
        if (!active || !blob) return;
        setLogoAvailable(true);
        objectUrl = URL.createObjectURL(blob);
        const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ??
          document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'icon' }));
        link.href = objectUrl;
      })
      .catch((reason: unknown) => console.error('Favicon platform gagal dimuat.', reason));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (link) link.href = '/favicon.svg';
    };
  }, [logoVersion]);

  const loadSchools = useCallback(async () => {
    if (!token) return;
    try {
      const query = new URLSearchParams({ page: String(schoolPage), q: schoolSearch });
      const result = await request<{ schools: School[]; pagination: PageResult }>(
        `/super-admin/schools?${query.toString()}`,
        token,
      );
      setSchools(result.schools);
      setSchoolPagination(result.pagination);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Daftar sekolah gagal dimuat.');
    }
  }, [schoolPage, schoolSearch, token]);

  const loadSubscriptionPayments = useCallback(async () => {
    if (!token) return;
    try {
      const query = new URLSearchParams({
        page: String(paymentPage),
        q: paymentSearch,
        status: paymentStatus,
      });
      const result = await request<{ payments: SubscriptionPayment[]; pagination: PageResult }>(
        `/super-admin/subscription-payments?${query.toString()}`,
        token,
      );
      setSubscriptionPayments(result.payments);
      setPaymentPagination(result.pagination);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Daftar pembayaran langganan gagal dimuat.');
    }
  }, [paymentPage, paymentSearch, paymentStatus, token]);

  const loadDashboard = useCallback(async () => {
    if (!token) return;
    try {
      setDashboard(await request<PlatformDashboard>('/super-admin/dashboard', token));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Ringkasan Super Admin gagal dimuat.');
    }
  }, [token]);

  const loadBackupHistory = useCallback(async () => {
    if (!token) return;
    try {
      const result = await request<{
        files: { filename: string; size: number; last_modified: string }[];
      }>('/super-admin/settings/backup/history', token);
      setBackupHistory(result.files);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Riwayat backup gagal dimuat.');
    }
  }, [token]);

  const loadAuditLogs = useCallback(async (beforeId?: string, append = false) => {
    if (!token) return;
    setAuditBusy(true);
    setAuditError('');
    try {
      const query = new URLSearchParams({ limit: '50' });
      if (beforeId) query.set('before_id', beforeId);
      const result = await request<{ logs: PlatformAuditLog[]; next_before_id: string | null }>(
        `/super-admin/audit-logs?${query.toString()}`,
        token,
      );
      setAuditLogs((current) => append ? [...current, ...result.logs] : result.logs);
      setAuditCursor(result.next_before_id);
    } catch (reason) {
      setAuditError(reason instanceof Error ? reason.message : 'Audit log gagal dimuat.');
    } finally {
      setAuditBusy(false);
    }
  }, [token]);

  async function deleteAuditHistory() {
    if (!await requestConfirmation({
      title: 'Hapus riwayat audit?',
      message: 'Riwayat audit lama akan dihapus permanen. Aksi penghapusan ini tetap dicatat sebagai entri audit baru.',
      confirmLabel: 'Hapus riwayat',
    })) return;
    setAuditDeleteBusy(true);
    setAuditError('');
    setError('');
    setNotice('');
    try {
      const result = await request<{ message: string }>('/super-admin/audit-logs', token, {
        method: 'DELETE',
      });
      setAuditLogs([]);
      setAuditCursor(null);
      setNotice(result.message);
      await loadAuditLogs();
    } catch (reason) {
      setAuditError(reason instanceof Error ? reason.message : 'Riwayat audit gagal dihapus.');
    } finally {
      setAuditDeleteBusy(false);
    }
  }

  useEffect(() => {
    void loadSchools();
  }, [loadSchools]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    if (!token) {
      setAuditLogs([]);
      setAuditCursor(null);
      setAuditError('');
      return;
    }
    void loadAuditLogs();
  }, [token, loadAuditLogs]);

  useEffect(() => {
    void loadSubscriptionPayments();
  }, [loadSubscriptionPayments]);

  useEffect(() => {
    void loadBackupHistory();
  }, [loadBackupHistory]);

  useEffect(() => {
    if (!token) return;
    request<{ settings: WhatsappGatewaySettings }>('/super-admin/settings/whatsapp-gateway', token)
      .then((result) => setGatewaySettings(result.settings))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Pengaturan WhatsApp gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) {
      setQrisImageDataUrl('');
      return;
    }
    request<{ image_data_url: string }>('/super-admin/settings/qris', token)
      .then(({ image_data_url }) => setQrisImageDataUrl(image_data_url))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'QRIS gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    request<{ apk_drive_url: string }>('/super-admin/settings/apk-download', token)
      .then((result) => setApkDriveUrl(result.apk_drive_url))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Link APK gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    request<{ application_name: string }>('/super-admin/settings/application-name', token)
      .then((result) => setApplicationName(result.application_name))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Nama aplikasi gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    request<BillingPrices>('/super-admin/settings/billing-prices', token)
      .then(setBillingPrices)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Harga langganan gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) {
      setPaymentGatewaySettings(null);
      return;
    }
    request<{ settings: PaymentGatewaySettings }>('/super-admin/settings/payment-gateways', token)
      .then(({ settings }) => {
        setPaymentGatewaySettings(settings);
        setPaymentGatewayForm({
          xendit_enabled: settings.xendit.enabled,
          xendit_secret_key: '',
          xendit_callback_token: '',
          duitku_enabled: settings.duitku.enabled,
          duitku_environment: settings.duitku.environment,
          duitku_merchant_code: '',
          duitku_api_key: '',
          kasera_enabled: settings.kasera.enabled,
          kasera_api_key: '',
          kasera_webhook_secret: '',
        });
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Metode pembayaran gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    request<PlatformBackupSettings>('/super-admin/settings/backup', token)
      .then(setBackupSettings)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Pengaturan backup platform gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) {
      setOtpRateLimitLoaded(false);
      return;
    }
    setOtpRateLimitLoaded(false);
    request<{ settings: OtpRateLimitSettings }>('/super-admin/settings/otp-rate-limit', token)
      .then((result) => {
        setOtpRateLimit(result.settings);
        setOtpRateLimitLoaded(true);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Batas OTP gagal dimuat.'));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    request<{ whatsapp_phone: string }>('/super-admin/settings/recovery-phone', token)
      .then((result) => {
        setRecoveryPhone(result.whatsapp_phone);
        setRecoveryPhoneInput(phoneNationalDigits(result.whatsapp_phone));
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Nomor WhatsApp pemulihan gagal dimuat.'));
  }, [token]);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request<{ access_token: string }>('/super-admin/auth/login', '', {
        method: 'POST',
        body: { username, password },
      });
      sessionStorage.setItem(TOKEN_KEY, result.access_token);
      setToken(result.access_token);
      setPassword('');
      setLoginView('login');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Login Super Admin gagal.');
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
        '/super-admin/auth/password-reset/start',
        '',
        { method: 'POST', body: { username, whatsapp_phone: forgotPhone } },
      );
      setResetChallengeId(result.challenge_id);
      setResetOtp('');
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
    if (resetPassword.length < 8 || new TextEncoder().encode(resetPassword).length > 72 ||
        !/[A-Z]/.test(resetPassword) || !/\d/.test(resetPassword) ||
        !/[^A-Za-z0-9\s]/.test(resetPassword)) {
      setError('Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.');
      return;
    }
    setBusy(true);
    try {
      const result = await request<{ message: string }>(
        '/super-admin/auth/password-reset/verify',
        '',
        {
          method: 'POST',
          body: { challenge_id: resetChallengeId, otp: resetOtp, password: resetPassword },
        },
      );
      setPassword('');
      setResetPassword('');
      setResetChallengeId('');
      setShowResetPassword(false);
      setLoginView('login');
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Kode verifikasi atau reset kata sandi tidak valid.');
    } finally {
      setBusy(false);
    }
  }

  async function saveRecoveryPhone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRecoveryPhoneBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ whatsapp_phone: string; message: string }>(
        '/super-admin/settings/recovery-phone',
        token,
        {
          method: 'PUT',
          body: {
            whatsapp_phone: recoveryPhoneInput,
            current_password: recoveryCurrentPassword,
          },
        },
      );
      setRecoveryPhone(result.whatsapp_phone);
      setRecoveryPhoneInput(phoneNationalDigits(result.whatsapp_phone));
      setRecoveryCurrentPassword('');
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Nomor WhatsApp pemulihan gagal disimpan.');
    } finally {
      setRecoveryPhoneBusy(false);
    }
  }

  async function changeSuperAdminPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validAdminPassword(changePasswordForm.new_password)) {
      setError('Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.');
      return;
    }
    if (changePasswordForm.new_password !== changePasswordForm.confirm_password) {
      setError('Konfirmasi kata sandi baru tidak sama.');
      return;
    }
    setChangePasswordBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ message: string }>(
        '/super-admin/auth/change-password',
        token,
        {
          method: 'POST',
          body: {
            current_password: changePasswordForm.current_password,
            new_password: changePasswordForm.new_password,
          },
        },
      );
      setChangePasswordForm({ current_password: '', new_password: '', confirm_password: '' });
      signOut();
      setNotice(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Kata sandi gagal diubah.');
    } finally {
      setChangePasswordBusy(false);
    }
  }

  async function createSchool(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const generatedSlug = slugify(form.name);
    if (!generatedSlug) {
      setError('Nama sekolah harus berisi huruf atau angka agar slug dapat dibuat otomatis.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ school?: School; school_code?: string }>(
        '/super-admin/schools',
        token,
        { method: 'POST', body: { ...form, slug: generatedSlug } },
      );
      const school = result.school;
      setNotice(`Sekolah dibuat. Kode sekolah: ${school?.school_code ?? result.school_code ?? 'tersedia di tabel sekolah'}. Akun Admin awal: ${form.initial_admin.username}`);
      setForm(emptyForm);
      setCreateSchoolOpen(false);
      setShowInitialAdminPassword(false);
      setSchoolSearchInput('');
      setSchoolSearch('');
      setSchoolPage(1);
      try {
        const refreshedSchools = await request<{ schools: School[]; pagination: PageResult }>(
          '/super-admin/schools?page=1&page_size=25',
          token,
        );
        setSchools(refreshedSchools.schools);
        setSchoolPagination(refreshedSchools.pagination);
      } catch (reason) {
        setError(reason instanceof Error ? `Sekolah dibuat, tetapi daftar gagal dimuat: ${reason.message}` : 'Sekolah dibuat, tetapi daftar gagal dimuat.');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sekolah gagal dibuat.');
    } finally {
      setBusy(false);
    }
  }

  async function updateSchool(school: School) {
    if (school.subscription_status === 'aktif' && !school.subscription_expires_at) {
      setError(`Atur tanggal akhir masa aktif ${school.name} melalui Edit sekolah.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await request(`/super-admin/schools/${school.id}`, token, {
        method: 'PATCH',
        body: {
          subscription_status: school.subscription_status,
          participant_quota: Number(school.participant_quota),
        },
      });
      setNotice(`Perubahan ${school.name} disimpan.`);
      await loadSchools();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Perubahan sekolah gagal disimpan.');
    } finally {
      setBusy(false);
    }
  }

  function openSchoolEditor(school: School) {
    setEditingSchool(school);
    setSchoolEditForm({
      name: school.name,
      subscription_status: school.subscription_status,
      subscription_expires_at: utcDateTimeInput(school.subscription_expires_at),
      participant_quota: Number(school.participant_quota),
      admin_username: school.admin_username ?? '',
      admin_whatsapp_phone: phoneNationalDigits(school.admin_whatsapp_phone ?? ''),
    });
  }

  async function saveSchoolEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingSchool) return;
    if (schoolEditForm.subscription_status === 'aktif' && !schoolEditForm.subscription_expires_at) {
      setError('Tanggal akhir masa aktif wajib diisi untuk langganan aktif.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body: Record<string, unknown> = {
        name: schoolEditForm.name,
        subscription_status: schoolEditForm.subscription_status,
        participant_quota: Number(schoolEditForm.participant_quota),
      };
      if (schoolEditForm.subscription_status === 'aktif') {
        body.subscription_expires_at = `${schoolEditForm.subscription_expires_at.replace('T', ' ')}:00`;
      }
      const adminUsername = schoolEditForm.admin_username.trim();
      if (adminUsername !== (editingSchool.admin_username ?? '')) {
        body.admin_username = adminUsername;
      }
      const adminPhone = schoolEditForm.admin_whatsapp_phone;
      if (adminPhone && adminPhone !== phoneNationalDigits(editingSchool.admin_whatsapp_phone ?? '')) {
        body.admin_whatsapp_phone = `+62${adminPhone}`;
      }
      await request(`/super-admin/schools/${editingSchool.id}`, token, {
        method: 'PATCH',
        body,
      });
      setNotice(`Perubahan ${schoolEditForm.name} disimpan.`);
      setEditingSchool(null);
      await loadSchools();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Data sekolah gagal diperbarui.');
    } finally {
      setBusy(false);
    }
  }

  function openSchoolPasswordReset(school: School) {
    setPasswordResetTarget(school);
    setPasswordResetMode('generate');
    setCustomAdminPassword('');
    setShowCustomAdminPassword(false);
    setError('');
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

  async function resetSchoolPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!passwordResetTarget) return;
    if (passwordResetMode === 'custom' && !validAdminPassword(customAdminPassword)) {
      setError('Kata sandi harus minimal 8 karakter, maksimal 72 byte, dan memiliki huruf besar, angka, serta simbol.');
      return;
    }
    const school = passwordResetTarget;
    if (!await requestConfirmation({
      title: 'Ganti kata sandi admin?',
      message: `Kata sandi akun Admin ${school.name}${school.admin_username ? ` (${school.admin_username})` : ''} akan langsung diganti.`,
      confirmLabel: 'Ganti kata sandi',
    })) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ username: string; temporary_password: string }>(
        `/super-admin/schools/${school.id}/admin-password/reset`,
        token,
        {
          method: 'POST',
          body: passwordResetMode === 'custom' ? { password: customAdminPassword } : {},
        },
      );
      setResetCredentials({
        schoolName: school.name,
        username: result.username,
        temporaryPassword: result.temporary_password,
      });
      setPasswordResetTarget(null);
      setCustomAdminPassword('');
      setNotice('Kata sandi Admin berhasil diatur ulang. Salin dan sampaikan dengan aman.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Kata sandi Admin gagal diatur ulang.');
    } finally {
      setBusy(false);
    }
  }

  async function deleteSchool() {
    if (!deleteTarget) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request(`/super-admin/schools/${deleteTarget.id}`, token, {
        method: 'DELETE',
        body: { confirm_school_name: deleteConfirmation },
      });
      setNotice(`Data sekolah ${deleteTarget.name} dan data terkait telah dihapus permanen.`);
      setDeleteTarget(null);
      setDeleteConfirmation('');
      await loadSchools();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sekolah gagal dihapus.');
    } finally {
      setBusy(false);
    }
  }

  async function saveApplicationName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApplicationNameBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ application_name: string }>('/super-admin/settings/application-name', token, {
        method: 'PUT',
        body: { application_name: applicationName.trim() },
      });
      setApplicationName(result.application_name);
      setNotice('Nama aplikasi diperbarui di portal Super Admin dan portal sekolah.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Nama aplikasi gagal disimpan.');
    } finally {
      setApplicationNameBusy(false);
    }
  }

  async function saveBillingPrices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBillingBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<Pick<BillingPrices, 'monthly_price' | 'lifetime_price'>>(
        '/super-admin/settings/billing-prices',
        token,
        {
          method: 'PUT',
          body: {
            monthly_price: Number(billingPrices.monthly_price),
            lifetime_price: Number(billingPrices.lifetime_price),
          },
        },
      );
      setBillingPrices((current) => ({ ...current, ...result }));
      setNotice('Harga paket langganan diperbarui.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Harga paket gagal disimpan.');
    } finally {
      setBillingBusy(false);
    }
  }

  async function savePaymentGateways(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPaymentGatewayBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ settings: PaymentGatewaySettings }>(
        '/super-admin/settings/payment-gateways',
        token,
        {
          method: 'PUT',
          body: {
            public_web_url: window.location.protocol === 'https:' ? window.location.origin : '',
            public_api_url: (() => {
              const apiUrl = new URL(API_BASE, window.location.origin);
              return apiUrl.protocol === 'https:' ? apiUrl.origin : '';
            })(),
            xendit: {
              enabled: paymentGatewayForm.xendit_enabled,
              secret_key: paymentGatewayForm.xendit_secret_key,
              callback_token: paymentGatewayForm.xendit_callback_token,
            },
            duitku: {
              enabled: paymentGatewayForm.duitku_enabled,
              environment: paymentGatewayForm.duitku_environment,
              merchant_code: paymentGatewayForm.duitku_merchant_code,
              api_key: paymentGatewayForm.duitku_api_key,
            },
            kasera: {
              enabled: paymentGatewayForm.kasera_enabled,
              api_key: paymentGatewayForm.kasera_api_key,
              webhook_secret: paymentGatewayForm.kasera_webhook_secret,
            },
          },
        },
      );
      setPaymentGatewaySettings(result.settings);
      setPaymentGatewayForm((current) => ({
        ...current,
        xendit_secret_key: '',
        xendit_callback_token: '',
        duitku_merchant_code: '',
        duitku_api_key: '',
        kasera_api_key: '',
        kasera_webhook_secret: '',
      }));
      setBillingPrices((current) => ({
        ...current,
        providers: {
          xendit: result.settings.xendit.enabled && result.settings.xendit.configured,
          duitku: result.settings.duitku.enabled && result.settings.duitku.configured,
          kasera: result.settings.kasera.enabled && result.settings.kasera.configured,
        },
      }));
      setNotice('Metode pembayaran berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Metode pembayaran gagal disimpan.');
    } finally {
      setPaymentGatewayBusy(false);
    }
  }

  async function saveQrisImage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!qrisImageDataUrl) {
      setError('Pilih gambar QRIS terlebih dahulu.');
      return;
    }
    setQrisBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/settings/qris', token, {
        method: 'PUT',
        body: { image_data_url: qrisImageDataUrl },
      });
      setNotice('QRIS pembayaran berhasil disimpan.');
      void loadDashboard();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'QRIS gagal disimpan.');
    } finally {
      setQrisBusy(false);
    }
  }

  async function removeQrisImage() {
    setQrisBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/settings/qris', token, { method: 'DELETE' });
      setQrisImageDataUrl('');
      setNotice('QRIS pembayaran dinonaktifkan.');
      void loadDashboard();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'QRIS gagal dihapus.');
    } finally {
      setQrisBusy(false);
    }
  }

  async function loadQrisProof(orderId: string) {
    try {
      const result = await request<{ image_data_url: string }>(
        `/super-admin/subscription-payments/${encodeURIComponent(orderId)}/qris-proof`,
        token,
      );
      setQrisProofs((current) => ({ ...current, [orderId]: result.image_data_url }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Bukti pembayaran gagal dimuat.');
    }
  }

  async function reviewQrisProof(orderId: string, decision: 'approved' | 'rejected') {
    const note = qrisReviewNotes[orderId]?.trim() ?? '';
    if (decision === 'rejected' && note.length < 3) {
      setError('Isi catatan minimal 3 karakter sebelum menolak bukti pembayaran.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ message: string }>(
        `/super-admin/subscription-payments/${encodeURIComponent(orderId)}/qris-review`,
        token,
        { method: 'POST', body: { decision, note } },
      );
      setNotice(result.message);
      await Promise.all([loadSubscriptionPayments(), loadDashboard()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Verifikasi pembayaran QRIS gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function downloadBackupHistoryFile(filename: string) {
    setBackupBusy(true);
    setError('');
    try {
      const response = await fetch(
        `${API_BASE}/super-admin/settings/backup/history/${encodeURIComponent(filename)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as {
          error?: string | { message?: string };
        };
        notifyExpiredSuperAdminSession(response, token, payload);
        throw new Error(typeof payload.error === 'string' ? payload.error : payload.error?.message || `Unduhan gagal (${response.status}).`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'File backup gagal diunduh.');
    } finally {
      setBackupBusy(false);
    }
  }

  async function savePlatformBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBackupBusy(true);
    setBackupAction('save');
    setError('');
    setNotice('');
    try {
      const result = await request<PlatformBackupSettings>('/super-admin/settings/backup', token, {
        method: 'PUT',
        body: {
          enabled: backupSettings.enabled,
          backup_time: backupSettings.backup_time,
          bot_token: backupBotToken,
          chat_id: backupChatId,
        },
      });
      setBackupSettings(result);
      setBackupBotToken('');
      setBackupChatId('');
      setNotice('Jadwal backup platform berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Pengaturan backup platform gagal disimpan.');
    } finally {
      setBackupBusy(false);
      setBackupAction(null);
    }
  }

  async function runBackupNow() {
    setBackupBusy(true);
    setBackupAction('run');
    setError('');
    setNotice('');
    try {
      const result = await request<Pick<PlatformBackupSettings, 'last_status' | 'last_run_at' | 'last_error'>>(
        '/super-admin/settings/backup/run',
        token,
        { method: 'POST' },
      );
      setBackupSettings((current) => ({ ...current, ...result }));
      if (result.last_status === 'success') {
        setNotice('Backup sekarang berhasil dibuat. File terenkripsi tersedia untuk diunduh.');
      } else if (result.last_status === 'notification_failed') {
        setError(`Backup berhasil disimpan, tetapi notifikasi Telegram gagal: ${result.last_error ?? 'Periksa konfigurasi Telegram.'}`);
      } else {
        setError(`Backup gagal: ${result.last_error ?? 'Status backup tidak tersedia.'}`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Backup platform gagal dijalankan.');
    } finally {
      setBackupBusy(false);
      setBackupAction(null);
    }
  }

  async function saveOtpRateLimit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOtpRateLimitBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ settings: OtpRateLimitSettings }>('/super-admin/settings/otp-rate-limit', token, {
        method: 'PUT',
        body: {
          max_requests_per_phone: Number(otpRateLimit.max_requests_per_phone),
          window_minutes: Number(otpRateLimit.window_minutes),
        },
      });
      setOtpRateLimit(result.settings);
      setNotice('Batas permintaan OTP berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Batas OTP gagal disimpan.');
    } finally {
      setOtpRateLimitBusy(false);
    }
  }

  async function downloadPlatformBackup() {
    setBackupBusy(true);
    setBackupAction('download');
    setError('');
    try {
      const response = await fetch(`${API_BASE}/super-admin/settings/backup/latest`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as {
          error?: string | { code?: string; message?: string };
        };
        notifyExpiredSuperAdminSession(response, token, payload);
        const message = typeof payload.error === 'string'
          ? payload.error
          : payload.error?.message;
        throw new Error(message || `Unduhan gagal (${response.status}).`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'ruang-hadir-saas-backup-encrypted.json.enc';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice('Backup platform terenkripsi berhasil diunduh.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Backup platform gagal diunduh.');
    } finally {
      setBackupBusy(false);
      setBackupAction(null);
    }
  }

  async function downloadPlatformJsonBackup() {
    setBackupBusy(true);
    setBackupAction('download');
    setError('');
    try {
      const response = await fetch(`${API_BASE}/super-admin/settings/backup/export`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as {
          error?: string | { code?: string; message?: string };
        };
        notifyExpiredSuperAdminSession(response, token, payload);
        const message = typeof payload.error === 'string' ? payload.error : payload.error?.message;
        throw new Error(message || `Unduhan gagal (${response.status}).`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `ruang-hadir-platform-backup-${dateInTimeZone(backupSettings.backup_timezone)}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice('File backup JSON berhasil diunduh. Simpan di tempat yang aman.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Backup JSON gagal diunduh.');
    } finally {
      setBackupBusy(false);
      setBackupAction(null);
    }
  }

  async function restorePlatformBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!platformRestoreFile || platformRestoreConfirmation !== 'PULIHKAN') {
      setError('Pilih file JSON dan ketik PULIHKAN untuk mengonfirmasi.');
      return;
    }
    setBackupBusy(true);
    setBackupAction('restore');
    setError('');
    setNotice('');
    try {
      const response = await fetch(`${API_BASE}/super-admin/settings/backup/restore`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: await platformRestoreFile.text(),
      });
      const payload = await response.json().catch(() => ({})) as {
        message?: string;
        error?: string | { code?: string; message?: string };
      };
      notifyExpiredSuperAdminSession(response, token, payload);
      if (!response.ok) {
        const message = typeof payload.error === 'string' ? payload.error : payload.error?.message;
        throw new Error(message || `Restore gagal (${response.status}).`);
      }
      setNotice(payload.message ?? 'Backup platform berhasil dipulihkan.');
      window.setTimeout(() => window.location.reload(), 1200);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Restore backup platform gagal.');
    } finally {
      setBackupBusy(false);
      setBackupAction(null);
    }
  }

  async function loginAsTenant(school: School) {
    if (!await requestConfirmation({
      title: `Masuk sebagai ${school.name}?`,
      message: `Portal sekolah akan dibuka sebagai akun Admin ${school.name}. Tindakan ini dicatat dalam audit Super Admin.`,
      confirmLabel: 'Masuk sebagai tenant',
    })) {
      return;
    }

    const popup = window.open('about:blank', '_blank');
    if (!popup) {
      setError('Browser memblokir tab baru. Izinkan popup untuk portal sekolah lalu coba lagi.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ portal_url: string; expires_in: string }>(
        `/super-admin/schools/${school.id}/login-as`,
        token,
        { method: 'POST' },
      );
      popup.location.replace(result.portal_url);
      setNotice(`Portal ${school.name} dibuka sebagai tenant. Kode akses berlaku ${result.expires_in}.`);
    } catch (reason) {
      popup.close();
      setError(reason instanceof Error ? reason.message : 'Login sebagai tenant gagal.');
    } finally {
      setBusy(false);
    }
  }

  async function resetCode(school: School) {
    const entered = (manualCodes[school.id] ?? '').trim();
    const manualCode = entered || undefined;
    if (manualCode && !/^\d{4}$/.test(manualCode)) {
      setError('Kode manual harus tepat 4 digit.');
      return;
    }
    if (!await requestConfirmation({
      title: 'Buat kode sekolah baru?',
      message: `Kode baru untuk ${school.name} akan menggantikan kode lama. Kode lama tidak dapat digunakan untuk login.`,
      confirmLabel: 'Buat kode baru',
    })) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ school_code?: string; school?: School }>(
        `/super-admin/schools/${school.id}/code/reset`,
        token,
        { method: 'POST', body: manualCode ? { school_code: manualCode } : {} },
      );
      setNotice(`Kode terbaru untuk ${school.name}: ${result.school?.school_code ?? result.school_code ?? 'lihat tabel sekolah'}`);
      setManualCodes((current) => ({ ...current, [school.id]: '' }));
      await loadSchools();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Kode sekolah gagal diubah.');
    } finally {
      setBusy(false);
    }
  }

  async function uploadLogo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!logoDataUrl) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/branding/logo', token, {
        method: 'PUT',
        body: { logo_data_url: logoDataUrl },
      });
      setLogoDataUrl('');
      setLogoAvailable(false);
      setLogoVersion((version) => version + 1);
      setNotice('Logo platform tersimpan dan favicon portal akan diperbarui.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Logo gagal disimpan.');
    } finally {
      setBusy(false);
    }
  }

  async function removeLogo() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/branding/logo', token, { method: 'DELETE' });
      setLogoDataUrl('');
      setLogoAvailable(false);
      setLogoVersion((version) => version + 1);
      setNotice('Logo platform dihapus; favicon kembali ke logo bawaan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Logo gagal dihapus.');
    } finally {
      setBusy(false);
    }
  }

  async function selectLogo(file?: File) {
    setLogoDataUrl('');
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
      setError('Pilih gambar PNG, JPEG, atau WebP dengan ukuran maksimal 1 MB.');
      return;
    }
    try {
      setLogoDataUrl(await readLogoFile(file));
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'File logo gagal dibaca.');
    }
  }

  async function saveWhatsappGateway(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setGatewayBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/settings/whatsapp-gateway', token, {
        method: 'PUT',
        body: {
          endpoint_url: gatewaySettings.endpoint_url,
          is_enabled: gatewaySettings.is_enabled,
          ...(gatewayToken ? { token: gatewayToken } : {}),
        },
      });
      setGatewayToken('');
      const current = await request<{ settings: WhatsappGatewaySettings }>(
        '/super-admin/settings/whatsapp-gateway',
        token,
      );
      setGatewaySettings(current.settings);
      setNotice('Pengaturan WhatsApp gateway berhasil disimpan.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Pengaturan WhatsApp gagal disimpan.');
    } finally {
      setGatewayBusy(false);
    }
  }

  async function testWhatsappGateway() {
    setGatewayTestBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ log: Pick<WhatsappGatewaySettings, 'last_test_at' | 'last_test_status' | 'last_test_message'> }>(
        '/super-admin/settings/whatsapp-gateway/test',
        token,
        { method: 'POST', body: { phone: `+62${gatewayTestPhone}` } },
      );
      setGatewaySettings((current) => ({ ...current, ...result.log }));
      if (result.log.last_test_status === 'success') setNotice('Gateway mengonfirmasi pesan tes terkirim.');
      else if (result.log.last_test_status === 'accepted') setNotice(result.log.last_test_message ?? 'Gateway menerima permintaan, tetapi pengiriman belum terkonfirmasi.');
      else setError(result.log.last_test_message ?? 'Tes WA gateway gagal.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Tes WA gateway gagal.');
    } finally {
      setGatewayTestBusy(false);
    }
  }

  async function clearWhatsappGateway() {
    if (!await requestConfirmation({
      title: 'Hapus konfigurasi gateway?',
      message: 'URL dan token gateway WhatsApp akan dihapus. Pendaftaran OTP berhenti sampai gateway diatur kembali.',
      confirmLabel: 'Hapus konfigurasi',
    })) return;
    setGatewayBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/super-admin/settings/whatsapp-gateway', token, { method: 'DELETE' });
      setGatewaySettings({
        endpoint_url: '', is_enabled: false, is_configured: false, token_hint: '',
        last_test_at: null, last_test_status: null, last_test_message: null,
      });
      setGatewayToken('');
      setNotice('Konfigurasi WhatsApp gateway telah dihapus.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Konfigurasi WhatsApp gagal dihapus.');
    } finally {
      setGatewayBusy(false);
    }
  }

  async function saveApkDownload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApkBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ apk_drive_url: string }>(
        '/super-admin/settings/apk-download',
        token,
        { method: 'PUT', body: { apk_drive_url: apkDriveUrl.trim() } },
      );
      setApkDriveUrl(result.apk_drive_url);
      setNotice(result.apk_drive_url
        ? 'Link Google Drive APK tersedia di menu akun sekolah.'
        : 'Link download APK dihapus dari menu akun sekolah.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Link APK gagal disimpan.');
    } finally {
      setApkBusy(false);
    }
  }

  function signOut() {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken('');
    setSchools([]);
  }

  if (!token) {
    return (
      <main className="login-shell">
        {toastMessage && <div className={`floating-notification${error || auditError ? ' error' : ' success'}`} role={error || auditError ? 'alert' : 'status'} aria-live={error || auditError ? 'assertive' : 'polite'}>{toastMessage}</div>}
        {loginView === 'login' && <form className="login-card" onSubmit={(event) => void login(event)}>
          <div className="brand-mark">RH</div>
          <h1>Super Admin SaaS</h1>
          <label>Username<input autoComplete="username" required value={username} onChange={(event) => setUsername(event.target.value)} /></label>
          <label>Password
            <span className="password-input-wrap">
              <input type={showLoginPassword ? 'text' : 'password'} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
              <button className="password-eye" type="button" onClick={() => setShowLoginPassword((visible) => !visible)} aria-label={showLoginPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showLoginPassword} /></button>
            </span>
          </label>
          <button className="button primary" disabled={busy}>{busy ? 'Memeriksa…' : 'Masuk sebagai Super Admin'}</button>
          <button className="text-button forgot-password-button" type="button" onClick={() => { setForgotPhone(''); setError(''); setNotice(''); setLoginView('forgot-password'); }}>Lupa kata sandi?</button>
        </form>}
        {loginView === 'forgot-password' && <form className="login-card" onSubmit={(event) => void startPasswordReset(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('login'); setError(''); setNotice(''); }}>← Kembali ke login</button>
          <div className="brand-mark">RH</div>
          <h1>Lupa kata sandi?</h1>
          <label>Username<input autoComplete="username" required value={username} onChange={(event) => setUsername(event.target.value)} /></label>
          <label>Nomor WhatsApp pemulihan
            <span className="phone-input-wrap">
              <span className="phone-prefix">+62</span>
              <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" required value={forgotPhone} onChange={(event) => setForgotPhone(phoneNationalDigits(event.target.value))} />
            </span>
          </label>
          <button className="button primary" disabled={busy}>{busy ? 'Mengirim OTP…' : 'Kirim kode OTP'}</button>
        </form>}
        {loginView === 'reset-password' && <form className="login-card" onSubmit={(event) => void verifyPasswordReset(event)}>
          <button className="text-button back-link" type="button" onClick={() => { setLoginView('forgot-password'); setError(''); setNotice(''); }}>← Kembali</button>
          <div className="brand-mark">RH</div>
          <h1>Buat kata sandi baru</h1>
          <label>Kode OTP<input autoComplete="one-time-code" inputMode="numeric" pattern="\d{6}" maxLength={6} required value={resetOtp} onChange={(event) => setResetOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} /></label>
          <label>Kata sandi baru
            <span className="password-input-wrap">
              <input type={showResetPassword ? 'text' : 'password'} autoComplete="new-password" required value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} />
              <button className="password-eye" type="button" onClick={() => setShowResetPassword((visible) => !visible)} aria-label={showResetPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showResetPassword} /></button>
            </span>
          </label>
          <button className="button primary" disabled={busy || resetOtp.length !== 6}>{busy ? 'Mengatur ulang…' : 'Atur ulang kata sandi'}</button>
          <button className="text-button register-link" type="button" disabled={busy} onClick={() => void startPasswordReset()}>{busy ? 'Mengirim…' : 'Kirim ulang OTP'}</button>
        </form>}
      </main>
    );
  }

  return (
    <main className="app-shell super-admin-shell">
      <header className="topbar">
        <div className="admin-topbar-brand">
          <button className="admin-menu-toggle" type="button" aria-label="Buka atau tutup menu" aria-expanded={mobileNavOpen} onClick={() => setMobileNavOpen((open) => !open)}>
            <span aria-hidden="true"><i /><i /><i /></span>
          </button>
          <div className="brand"><div className="brand-mark">RH</div><div><strong>{applicationName}</strong><small>Platform SaaS</small></div></div>
        </div>
        <div className="top-actions"><span className="role-pill">Super Admin</span><button className="button secondary" onClick={signOut}>Keluar</button></div>
      </header>
      {toastMessage && <div className={`floating-notification${error || auditError ? ' error' : ' success'}`} role={error || auditError ? 'alert' : 'status'} aria-live={error || auditError ? 'assertive' : 'polite'}>{toastMessage}</div>}
      <div className="admin-layout">
        <nav className={`admin-sidebar${mobileNavOpen ? ' is-mobile-open' : ''}`} aria-label="Menu Super Admin">
          {adminNavGroups.map((group) => (
            <div className="admin-nav-group" key={group.label}>
              <span className="admin-nav-group-label">{group.label}</span>
              {group.items.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`admin-nav-item${activeModule === item.id ? ' active' : ''}`}
                  aria-current={activeModule === item.id ? 'page' : undefined}
                  onClick={() => {
                    setActiveModule(item.id);
                    setMobileNavOpen(false);
                  }}
                >
                  <span className="admin-nav-icon" aria-hidden="true"><AdminNavIcon module={item.id} /></span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="content admin-content">
        <section className="page-heading" key={activeModule}>
          <div>
            <h1>{adminNavGroups.flatMap((group) => group.items).find((item) => item.id === activeModule)?.label}</h1>
          </div>
          {activeModule === 'school-list' && <div className="metric"><strong>{schoolPagination.total}</strong><span>Tenant terdaftar</span></div>}
        </section>
        <section className="panel platform-dashboard" hidden={activeModule !== 'dashboard'}>
          <div className="section-title">
            <div><h2>Ringkasan platform</h2><p className="muted">Status sekolah, pembayaran, dan integrasi</p></div>
            <button className="button secondary" onClick={() => void loadDashboard()}>Muat ulang</button>
          </div>
          <div className="dashboard-metrics">
            {[
              ['Total sekolah', dashboard?.metrics.schools_total ?? 0],
              ['Sekolah aktif', dashboard?.metrics.schools_active ?? 0],
              ['Masa uji coba', dashboard?.metrics.schools_trial ?? 0],
              ['Ditangguhkan', dashboard?.metrics.schools_suspended ?? 0],
              ['Akan berakhir ≤ 7 hari', dashboard?.metrics.schools_expiring_soon ?? 0],
              ['Pembayaran bulan ini', dashboard?.metrics.payments_this_month ?? 0],
              ['Pendapatan bulan ini', `Rp${(dashboard?.metrics.revenue_this_month ?? 0).toLocaleString('id-ID')}`],
              ['QRIS menunggu tinjauan', dashboard?.metrics.qris_pending_review ?? 0],
            ].map(([label, value]) => <div className="metric" key={label}><strong>{value}</strong><span>{label}</span></div>)}
          </div>
          <div className="dashboard-integrations">
            <section>
              <h3>Status integrasi</h3>
              <ul>
                <li>WhatsApp OTP: {dashboard?.integrations.whatsapp.enabled && dashboard.integrations.whatsapp.configured ? 'Aktif' : 'Belum siap'}</li>
                {dashboard?.integrations.payments.map((provider) => (
                  <li key={provider.provider}>
                    {provider.provider}: {provider.enabled && provider.configured ? 'Aktif' : 'Belum siap'}
                    {provider.last_webhook_at ? ` · webhook HTTP ${provider.last_webhook_status ?? '—'} · ${formatPlatformTimestamp(provider.last_webhook_at, 'Asia/Jakarta')}` : ' · belum ada webhook'}
                  </li>
                ))}
                <li>QRIS: {dashboard?.integrations.qris.enabled ? 'Aktif' : 'Belum diunggah'}</li>
                <li>Backup otomatis: {dashboard?.integrations.backup.enabled ? dashboard.integrations.backup.last_status : 'Nonaktif'}</li>
              </ul>
            </section>
            <section>
              <h3>Webhook terbaru</h3>
              <div className="table-scroll">
                <table className="tenant-table">
                  <thead><tr><th>Provider</th><th>Status HTTP</th><th>Waktu</th></tr></thead>
                  <tbody>
                    {dashboard?.webhooks.map((event, index) => (
                      <tr key={`${event.provider}-${event.created_at}-${index}`}>
                        <td>{event.provider}</td><td>{event.status_code}</td>
                        <td>{formatPlatformTimestamp(event.created_at, 'Asia/Jakarta')}</td>
                      </tr>
                    ))}
                    {!dashboard?.webhooks.length && <tr><td colSpan={3} className="empty">Belum ada callback tercatat.</td></tr>}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </section>
        <section id="security-profile" className="panel" hidden={activeModule !== 'profile-security'}>
          <div>
            <h2>Profil dan keamanan akun</h2>
          </div>
          <form className="recovery-phone-form" onSubmit={(event) => void changeSuperAdminPassword(event)}>
            <label>Kata sandi saat ini
              <input type="password" autoComplete="current-password" required value={changePasswordForm.current_password} onChange={(event) => setChangePasswordForm((current) => ({ ...current, current_password: event.target.value }))} />
            </label>
            <label>Kata sandi baru
              <input type="password" autoComplete="new-password" minLength={8} required value={changePasswordForm.new_password} onChange={(event) => setChangePasswordForm((current) => ({ ...current, new_password: event.target.value }))} />
            </label>
            <label>Konfirmasi kata sandi baru
              <input type="password" autoComplete="new-password" minLength={8} required value={changePasswordForm.confirm_password} onChange={(event) => setChangePasswordForm((current) => ({ ...current, confirm_password: event.target.value }))} />
            </label>
            <button className="button primary" disabled={changePasswordBusy}>{changePasswordBusy ? 'Mengubah…' : 'Ubah kata sandi'}</button>
          </form>
          <div className="profile-recovery-section">
            <h3>Nomor WhatsApp pemulihan</h3>
            <p className="muted">{recoveryPhone ? `Nomor terdaftar: ${recoveryPhone}` : 'Nomor pemulihan belum didaftarkan.'}</p>
            <form className="recovery-phone-form" onSubmit={(event) => void saveRecoveryPhone(event)}>
              <label>Nomor WhatsApp
                <span className="phone-input-wrap">
                  <span className="phone-prefix">+62</span>
                  <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" required value={recoveryPhoneInput} onChange={(event) => setRecoveryPhoneInput(phoneNationalDigits(event.target.value))} />
                </span>
              </label>
              <label>Password saat ini<input type="password" autoComplete="current-password" required value={recoveryCurrentPassword} onChange={(event) => setRecoveryCurrentPassword(event.target.value)} /></label>
              <button className="button primary" disabled={recoveryPhoneBusy}>{recoveryPhoneBusy ? 'Menyimpan…' : 'Simpan nomor pemulihan'}</button>
            </form>
          </div>
        </section>
        <section className="panel branding-panel" hidden={activeModule !== 'branding'}>
          <div>
            <h2>Branding aplikasi</h2>
            <p className="muted">Atur identitas visual dan nama platform.</p>
          </div>
          <form className="branding-form" onSubmit={(event) => void uploadLogo(event)}>
            <div className="branding-preview">
              {logoDataUrl
                ? <img src={logoDataUrl} alt="Pratinjau logo baru" />
                : logoAvailable
                  ? <img src={`${API_BASE}/branding/logo?v=${logoVersion}`} alt="Logo platform saat ini" onError={() => setLogoAvailable(false)} />
                  : <span>RH</span>}
            </div>
            <label>Pilih logo<input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void selectLogo(event.target.files?.[0])} /></label>
            <button className="button primary" disabled={busy || !logoDataUrl}>{busy ? 'Menyimpan…' : 'Simpan logo'}</button>
            <button className="button secondary" type="button" disabled={busy} onClick={() => void removeLogo()}>Hapus logo</button>
          </form>
          <form className="name-form branding-name-form" onSubmit={(event) => void saveApplicationName(event)}>
            <label>Nama aplikasi
              <input required maxLength={120} value={applicationName} onChange={(event) => setApplicationName(event.target.value)} />
            </label>
            <button className="button primary" disabled={applicationNameBusy}>{applicationNameBusy ? 'Menyimpan…' : 'Simpan nama'}</button>
          </form>
        </section>
        <section className="panel billing-prices-panel" hidden={activeModule !== 'billing-prices'}>
          <div>
            <h2>Harga perpanjangan</h2>
            <span className={`gateway-status ${billingPrices.providers?.xendit || billingPrices.providers?.duitku || billingPrices.providers?.kasera ? 'ready' : ''}`}>
              Provider tersedia: {[
                billingPrices.providers?.xendit && 'Xendit',
                billingPrices.providers?.duitku && 'Duitku',
                billingPrices.providers?.kasera && 'Kasera',
              ].filter(Boolean).join(', ') || 'belum dikonfigurasi'}
            </span>
          </div>
          <form className="billing-prices-form" onSubmit={(event) => void saveBillingPrices(event)}>
            <label>Langganan bulanan (Rp)<input type="number" min={1000} max={1000000000} step={1000} required value={billingPrices.monthly_price} onChange={(event) => setBillingPrices((current) => ({ ...current, monthly_price: Number(event.target.value) }))} /></label>
            <label>Sekali bayar Lifetime (Rp)<input type="number" min={1000} max={1000000000} step={1000} required value={billingPrices.lifetime_price} onChange={(event) => setBillingPrices((current) => ({ ...current, lifetime_price: Number(event.target.value) }))} /></label>
            <button className="button primary" disabled={billingBusy}>{billingBusy ? 'Menyimpan…' : 'Simpan harga'}</button>
          </form>
        </section>
        <section id="payment-gateways" className="panel payment-gateways-panel" hidden={activeModule !== 'payment-gateways'}>
          <form className="payment-gateways-form" onSubmit={(event) => void savePaymentGateways(event)}>
            <fieldset>
              <legend>Xendit</legend>
              {paymentGatewaySettings?.callback_urls.xendit && <small className="payment-callback-url">Callback URL: {paymentGatewaySettings.callback_urls.xendit}</small>}
              <label className="gateway-toggle">
                <input type="checkbox" checked={paymentGatewayForm.xendit_enabled} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, xendit_enabled: event.target.checked }))} />
                Aktifkan Xendit
              </label>
              <label>Secret API key
                <input type="password" autoComplete="new-password" value={paymentGatewayForm.xendit_secret_key} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, xendit_secret_key: event.target.value }))} />
              </label>
              <label>Callback verification token
                <input type="password" autoComplete="new-password" value={paymentGatewayForm.xendit_callback_token} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, xendit_callback_token: event.target.value }))} />
              </label>
              <span className={`gateway-status ${paymentGatewaySettings?.xendit.configured && paymentGatewaySettings.xendit.enabled ? 'ready' : ''}`}>
                {paymentGatewaySettings?.xendit.configured && paymentGatewaySettings.xendit.enabled ? '● Aktif dan siap' : '○ Belum aktif/terkonfigurasi'}
              </span>
            </fieldset>
            <fieldset>
              <legend>Duitku</legend>
              {paymentGatewaySettings?.callback_urls.duitku && <small className="payment-callback-url">Callback URL: {paymentGatewaySettings.callback_urls.duitku}</small>}
              <label className="gateway-toggle">
                <input type="checkbox" checked={paymentGatewayForm.duitku_enabled} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, duitku_enabled: event.target.checked }))} />
                Aktifkan Duitku
              </label>
              <label>Environment
                <SearchableDropdown
                  value={paymentGatewayForm.duitku_environment}
                  options={[{ value: 'production', label: 'Production' }, { value: 'sandbox', label: 'Sandbox' }]}
                  placeholder="Pilih environment"
                  searchPlaceholder="Cari environment"
                  showSearch={false}
                  ariaLabel="Pilih environment Duitku"
                  onChange={(value) => setPaymentGatewayForm((current) => ({ ...current, duitku_environment: value as PaymentGatewayForm['duitku_environment'] }))}
                />
              </label>
              <label>Merchant code
                <input autoComplete="off" value={paymentGatewayForm.duitku_merchant_code} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, duitku_merchant_code: event.target.value }))} />
              </label>
              <label>API key
                <input type="password" autoComplete="new-password" value={paymentGatewayForm.duitku_api_key} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, duitku_api_key: event.target.value }))} />
              </label>
              <span className={`gateway-status ${paymentGatewaySettings?.duitku.configured && paymentGatewaySettings.duitku.enabled ? 'ready' : ''}`}>
                {paymentGatewaySettings?.duitku.configured && paymentGatewaySettings.duitku.enabled ? '● Aktif dan siap' : '○ Belum aktif/terkonfigurasi'}
              </span>
            </fieldset>
            <fieldset>
              <legend>Kasera</legend>
              {paymentGatewaySettings?.callback_urls.kasera && <small className="payment-callback-url">Webhook URL: {paymentGatewaySettings.callback_urls.kasera}</small>}
              <label className="gateway-toggle">
                <input type="checkbox" checked={paymentGatewayForm.kasera_enabled} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, kasera_enabled: event.target.checked }))} />
                Aktifkan Kasera
              </label>
              <label>API key Kasera
                <input type="password" autoComplete="new-password" value={paymentGatewayForm.kasera_api_key} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, kasera_api_key: event.target.value }))} />
              </label>
              <label>Webhook signing secret
                <input type="password" autoComplete="new-password" value={paymentGatewayForm.kasera_webhook_secret} onChange={(event) => setPaymentGatewayForm((current) => ({ ...current, kasera_webhook_secret: event.target.value }))} />
              </label>
              <span className={`gateway-status ${paymentGatewaySettings?.kasera.configured && paymentGatewaySettings.kasera.enabled ? 'ready' : ''}`}>
                {paymentGatewaySettings?.kasera.configured && paymentGatewaySettings.kasera.enabled ? '● Aktif dan siap' : '○ Belum aktif/terkonfigurasi'}
              </span>
            </fieldset>
            <button className="button primary" disabled={paymentGatewayBusy || !paymentGatewaySettings}>
              {paymentGatewayBusy ? 'Menyimpan…' : 'Simpan pengaturan gateway'}
            </button>
          </form>
          <form className="qris-settings-form" onSubmit={(event) => void saveQrisImage(event)}>
            <div>
              <h3>QRIS transfer manual</h3>
              <p className="muted">Berlaku untuk paket Bulanan dan Lifetime. Bukti transfer akan ditinjau Super Admin.</p>
            </div>
            {qrisImageDataUrl && <img className="qris-preview" src={qrisImageDataUrl} alt="QRIS pembayaran saat ini" />}
            <label>Unggah gambar QRIS (PNG, JPEG, WebP, maksimal 1 MB)
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) void readLogoFile(file).then(setQrisImageDataUrl).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'File QRIS gagal dibaca.'));
                  event.currentTarget.value = '';
                }}
              />
            </label>
            <div className="gateway-actions">
              <button className="button primary" disabled={qrisBusy || !qrisImageDataUrl}>{qrisBusy ? 'Menyimpan…' : 'Simpan QRIS'}</button>
              <button className="button danger" type="button" disabled={qrisBusy || !qrisImageDataUrl} onClick={() => void removeQrisImage()}>Hapus QRIS</button>
            </div>
          </form>
        </section>
        <section id="platform-audit-logs" className="panel" hidden={activeModule !== 'audit-logs'}>
          <div className="section-title">
            <div><h2>Audit log Super Admin</h2></div>
            <button className="button danger" disabled={auditBusy || auditDeleteBusy} onClick={() => void deleteAuditHistory()}>{auditDeleteBusy ? 'Menghapus…' : 'Hapus riwayat'}</button>
          </div>
          <div className="table-scroll">
            <table className="tenant-table">
              <thead><tr><th>Waktu</th><th>Akun</th><th>Aksi</th><th>Hasil</th><th>Alamat IP</th><th>User agent</th></tr></thead>
              <tbody>
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td>{new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(log.created_at) ? log.created_at : `${log.created_at.replace(' ', 'T')}Z`).toLocaleString('id-ID')}</td>
                    <td>{log.username}</td>
                    <td><code>{log.method} {log.route}</code></td>
                    <td>{log.status_code}</td>
                    <td>{log.ip_address ?? '—'}</td>
                    <td>{log.user_agent ?? '—'}</td>
                  </tr>
                ))}
                {!auditLogs.length && !auditBusy && <tr><td colSpan={6}>Belum ada aksi perubahan tercatat.</td></tr>}
              </tbody>
            </table>
          </div>
          {auditCursor && <button className="button secondary" disabled={auditBusy} onClick={() => void loadAuditLogs(auditCursor, true)}>{auditBusy ? 'Memuat…' : 'Muat lebih banyak'}</button>}
        </section>
        <section id="automatic-backup" className="panel platform-backup-panel" hidden={activeModule !== 'backup-schedule'}>
          <div>
            <h2>Backup otomatis platform</h2>
            <span className={`gateway-status ${backupSettings.enabled && backupSettings.bot_configured ? 'ready' : ''}`}>
              {backupSettings.enabled && backupSettings.bot_configured ? '● Backup aktif' : '○ Backup belum aktif'}
            </span>
            <p className="muted backup-run-status">
              Status terakhir: <strong>{backupSettings.last_status}</strong>
              {backupSettings.last_run_at ? ` · ${formatPlatformTimestamp(backupSettings.last_run_at, backupSettings.backup_timezone)}` : ''}
              {backupSettings.last_error ? ` · ${backupSettings.last_error}` : ''}
            </p>
          </div>
          <form className="platform-backup-form" onSubmit={(event) => void savePlatformBackup(event)}>
            <label className="backup-toggle">
              <input type="checkbox" checked={backupSettings.enabled} onChange={(event) => setBackupSettings((current) => ({ ...current, enabled: event.target.checked }))} />
              Aktifkan backup harian
            </label>
            <label>Waktu backup<ClockTimePicker ariaLabel="Waktu backup platform" required value={backupSettings.backup_time} onChange={(backup_time) => setBackupSettings((current) => ({ ...current, backup_time }))} /></label>
            <label>Token Telegram Bot<input type="password" autoComplete="new-password" value={backupBotToken} onChange={(event) => setBackupBotToken(event.target.value)} /></label>
            <label>Chat ID / channel<input value={backupChatId} onChange={(event) => setBackupChatId(event.target.value)} /></label>
            <div className="backup-actions">
              <button className="button primary" disabled={backupBusy}>{backupAction === 'save' ? 'Menyimpan…' : 'Simpan jadwal backup'}</button>
              <button className="button secondary" type="button" disabled={backupBusy || !backupSettings.bot_configured} onClick={() => void runBackupNow()}>{backupAction === 'run' ? 'Membuat backup…' : 'Backup sekarang'}</button>
              {['success', 'notification_failed'].includes(backupSettings.last_status) && <button className="button secondary" type="button" disabled={backupBusy} onClick={() => void downloadPlatformBackup()}>{backupAction === 'download' ? 'Mengunduh…' : 'Unduh backup terenkripsi'}</button>}
            </div>
          </form>
        </section>
        <section id="backup-restore" className="panel backup-restore-panel" hidden={activeModule !== 'backup-restore'}>
          <div>
            <h2>Backup manual platform</h2>
            <button className="button secondary" type="button" disabled={backupBusy} onClick={() => void downloadPlatformJsonBackup()}>
              {backupBusy && backupAction === 'download' ? 'Membuat JSON…' : 'Unduh backup JSON'}
            </button>
          </div>
          <form className="platform-backup-form" onSubmit={(event) => void restorePlatformBackup(event)}>
            <h3>Pulihkan backup platform</h3>
            <p className="alert warning">Restore akan mengganti data platform dan seluruh sekolah dengan isi file. Pengaturan backup otomatis dipertahankan. Pastikan Anda memiliki backup terkini.</p>
            <label>File backup JSON
              <input type="file" accept=".json,application/json" required disabled={backupBusy} onChange={(event) => {
                setPlatformRestoreFile(event.currentTarget.files?.[0] ?? null);
                event.currentTarget.value = '';
              }} />
            </label>
            <label>Ketik PULIHKAN untuk mengonfirmasi
              <input value={platformRestoreConfirmation} onChange={(event) => setPlatformRestoreConfirmation(event.target.value)} autoComplete="off" disabled={backupBusy} />
            </label>
            <button className="button danger" disabled={backupBusy || !platformRestoreFile || platformRestoreConfirmation !== 'PULIHKAN'}>
              {backupBusy && backupAction === 'restore' ? 'Memulihkan…' : 'Pulihkan seluruh platform'}
            </button>
          </form>
          <section className="backup-history">
            <div className="section-title">
              <div><h3>Riwayat backup terenkripsi</h3><p className="muted">{backupHistory.length} file tersedia</p></div>
              <button className="button secondary" type="button" disabled={backupBusy} onClick={() => void loadBackupHistory()}>Muat ulang</button>
            </div>
            <div className="table-scroll">
              <table className="tenant-table">
                <thead><tr><th>File</th><th>Ukuran</th><th>Terakhir diubah</th><th>Aksi</th></tr></thead>
                <tbody>
                  {backupHistory.map((file) => (
                    <tr key={file.filename}>
                      <td><code>{file.filename}</code></td>
                      <td>{(file.size / 1024).toLocaleString('id-ID', { maximumFractionDigits: 1 })} KB</td>
                      <td>{formatPlatformTimestamp(file.last_modified, 'Asia/Jakarta')}</td>
                      <td><button className="button secondary small" disabled={backupBusy} onClick={() => void downloadBackupHistoryFile(file.filename)}>Unduh</button></td>
                    </tr>
                  ))}
                  {!backupHistory.length && <tr><td colSpan={4} className="empty">Belum ada file backup otomatis.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        </section>
        <section className="panel gateway-panel" hidden={activeModule !== 'whatsapp-gateway'}>
          <form className="gateway-form" onSubmit={(event) => void saveWhatsappGateway(event)}>
            <label>URL HTTPS gateway<input type="url" required value={gatewaySettings.endpoint_url} onChange={(event) => setGatewaySettings((current) => ({ ...current, endpoint_url: event.target.value }))} /></label>
            <label>{gatewayUsesFonnte ? 'Token API Fonnte' : 'Bearer token'}
              <input type="password" autoComplete="new-password" value={gatewayToken} onChange={(event) => setGatewayToken(event.target.value)} />
            </label>
            <label>Nomor WhatsApp untuk tes
              <span className="phone-input-wrap">
                <span className="phone-prefix">+62</span>
                <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" value={gatewayTestPhone} onChange={(event) => setGatewayTestPhone(phoneNationalDigits(event.target.value))} />
              </span>
            </label>
            <label className="gateway-toggle"><input type="checkbox" checked={gatewaySettings.is_enabled} onChange={(event) => setGatewaySettings((current) => ({ ...current, is_enabled: event.target.checked }))} /> Aktifkan OTP WhatsApp untuk pendaftaran</label>
            <div className="gateway-actions">
              <button className="button primary" disabled={gatewayBusy}>{gatewayBusy ? 'Menyimpan…' : 'Simpan pengaturan'}</button>
              <button className="button secondary" type="button" disabled={gatewayBusy || gatewayTestBusy || !gatewaySettings.is_configured || !/^8[0-9]{6,12}$/.test(gatewayTestPhone)} onClick={() => void testWhatsappGateway()}>{gatewayTestBusy ? 'Mengirim tes…' : 'Tes WA gateway'}</button>
              <button className="button secondary" type="button" disabled={gatewayBusy || gatewayTestBusy || !gatewaySettings.is_configured} onClick={() => void clearWhatsappGateway()}>Hapus konfigurasi</button>
            </div>
            {gatewaySettings.last_test_status && <div className={`gateway-test-log ${gatewaySettings.last_test_status}`}>
              <strong>Log tes terakhir · {gatewaySettings.last_test_status === 'success' ? 'Terkirim' : gatewaySettings.last_test_status === 'accepted' ? 'Diterima, belum terkonfirmasi' : 'Gagal'}</strong>
              {gatewaySettings.last_test_at && <time>{gatewaySettings.last_test_at} UTC</time>}
              <p>{gatewaySettings.last_test_message}</p>
            </div>}
          </form>
        </section>
        <section id="otp-rate-limit" className="panel otp-rate-limit-panel" hidden={activeModule !== 'otp-limit'}>
          <div>
            <h2>Batas permintaan OTP</h2>
          </div>
          <form className="otp-rate-limit-form" onSubmit={(event) => void saveOtpRateLimit(event)}>
            <label>Maksimal permintaan per nomor telepon
              <input type="number" min={1} max={50} required value={otpRateLimit.max_requests_per_phone} onChange={(event) => setOtpRateLimit((current) => ({ ...current, max_requests_per_phone: Number(event.target.value) }))} />
            </label>
            <label>Dalam jangka waktu (menit)
              <input type="number" min={1} max={1440} required value={otpRateLimit.window_minutes} onChange={(event) => setOtpRateLimit((current) => ({ ...current, window_minutes: Number(event.target.value) }))} />
            </label>
            <button className="button primary" disabled={otpRateLimitBusy || !otpRateLimitLoaded}>{otpRateLimitBusy ? 'Menyimpan…' : 'Simpan batas OTP'}</button>
          </form>
        </section>
        <section className="panel apk-panel" hidden={activeModule !== 'apk-download'}>
          <div>
            <h2>Distribusi aplikasi Android</h2>
            <span className={`gateway-status ${apkDriveUrl ? 'ready' : ''}`}>
              {apkDriveUrl ? '● Link APK tersedia' : '○ Belum ada link APK'}
            </span>
          </div>
          <form className="apk-form" onSubmit={(event) => void saveApkDownload(event)}>
            <label>Link file APK di Google Drive
              <input type="url" value={apkDriveUrl} onChange={(event) => setApkDriveUrl(event.target.value)} />
            </label>
            <div className="gateway-actions">
              <button className="button primary" disabled={apkBusy}>{apkBusy ? 'Menyimpan…' : 'Simpan link'}</button>
            </div>
          </form>
        </section>
        <section id="school-tenants" className="panel" hidden={activeModule !== 'school-list'}>
          <div className="section-title"><div><h2>Daftar tenant</h2></div><button className="button primary" onClick={() => {
            setForm(emptyForm);
            setShowInitialAdminPassword(false);
            setCreateSchoolOpen(true);
          }}>Tambah sekolah</button></div>
          <form className="list-filter" onSubmit={(event) => {
            event.preventDefault();
            setSchoolPage(1);
            setSchoolSearch(schoolSearchInput.trim());
          }}>
            <input aria-label="Cari sekolah" placeholder="Cari nama, slug, kode, admin, atau WhatsApp" value={schoolSearchInput} onChange={(event) => setSchoolSearchInput(event.target.value)} />
            <button className="button secondary">Cari</button>
          </form>
          <div className="table-scroll">
            <table className="tenant-table">
              <thead><tr><th>Sekolah</th><th>Kode 4 digit</th><th>Status langganan</th><th>Kuota</th><th>Masa berlaku</th><th>Aksi kode</th><th>Aksi sekolah</th></tr></thead>
              <tbody>
                {schools.map((school) => (
                  <tr key={school.id}>
                    <td><strong>{school.name}</strong><small>{school.slug}</small></td>
                    <td><code className="school-code">{school.school_code}</code></td>
                    <td>
                      <div className="status-control">
                        <span className={`status-dot ${school.subscription_status}`} />
                        <SearchableDropdown
                          className="super-status-dropdown"
                          aria-label={`Status ${school.name}`}
                          value={school.subscription_status}
                          options={[
                            { value: 'trial', label: 'Uji coba' },
                            { value: 'aktif', label: 'Aktif' },
                            { value: 'lifetime', label: 'Lifetime' },
                            { value: 'suspend', label: 'Ditangguhkan' },
                          ]}
                          placeholder="Pilih status"
                          searchPlaceholder="Cari status"
                          showSearch={false}
                          onChange={(value) => setSchools((current) => current.map((item) => item.id === school.id ? { ...item, subscription_status: value as SubscriptionStatus } : item))}
                        />
                      </div>
                    </td>
                    <td><input className="quota-input" type="number" min={1} value={school.participant_quota} onChange={(event) => setSchools((current) => current.map((item) => item.id === school.id ? { ...item, participant_quota: Number(event.target.value) } : item))} /></td>
                    <td>{school.subscription_status === 'lifetime' ? 'Selamanya' : school.subscription_expires_at ? formatSchoolDate(school.subscription_expires_at, school.timezone) : school.trial_ends_at ? `Trial s/d ${formatSchoolDate(school.trial_ends_at, school.timezone)}` : '—'}</td>
                    <td>
                      <div className="code-actions">
                        <input
                          inputMode="numeric"
                          maxLength={4}
                          aria-label={`Kode manual baru ${school.name}`}
                          value={manualCodes[school.id] ?? ''}
                          onChange={(event) => setManualCodes((current) => ({ ...current, [school.id]: event.target.value.replace(/\D/g, '').slice(0, 4) }))}
                        />
                        <button className="button secondary small" disabled={busy} onClick={() => void resetCode(school)}>Atur ulang</button>
                        <button className="button secondary small" disabled={busy} onClick={() => void updateSchool(school)}>Simpan</button>
                      </div>
                    </td>
                    <td>
                      <div className="school-actions">
                        <button className="button primary small" type="button" disabled={busy} onClick={() => void loginAsTenant(school)}>Masuk tenant</button>
                        <button className="button secondary small icon-action" type="button" aria-label={`Edit ${school.name}`} title="Edit sekolah" disabled={busy} onClick={() => openSchoolEditor(school)}><SchoolActionIcon kind="edit" /></button>
                        <button className="button secondary small icon-action" type="button" aria-label={`Reset login ${school.name}`} title="Reset login" disabled={busy} onClick={() => openSchoolPasswordReset(school)}><SchoolActionIcon kind="reset" /></button>
                        <button className="button danger small icon-action" type="button" aria-label={`Hapus ${school.name}`} title="Hapus sekolah" disabled={busy} onClick={() => { setDeleteTarget(school); setDeleteConfirmation(''); }}><SchoolActionIcon kind="delete" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
                {!schools.length && <tr><td colSpan={7} className="empty">Belum ada sekolah.</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="table-pagination">
            <span>Halaman {schoolPage} dari {Math.max(1, Math.ceil(schoolPagination.total / schoolPagination.page_size))}</span>
            <button className="button secondary small" disabled={schoolPage <= 1} onClick={() => setSchoolPage((page) => page - 1)}>Sebelumnya</button>
            <button className="button secondary small" disabled={schoolPage >= Math.ceil(schoolPagination.total / schoolPagination.page_size)} onClick={() => setSchoolPage((page) => page + 1)}>Berikutnya</button>
          </div>
        </section>
        <section id="subscription-payments" className="panel" hidden={activeModule !== 'subscription-payments'}>
          <div className="section-title">
            <div><h2>Pembayaran dan perpanjangan</h2><p className="muted">{paymentPagination.total} transaksi</p></div>
            <button className="button secondary" onClick={() => void loadSubscriptionPayments()}>Muat ulang</button>
          </div>
          <form className="list-filter" onSubmit={(event) => {
            event.preventDefault();
            setPaymentPage(1);
            setPaymentSearch(paymentSearchInput.trim());
          }}>
            <input aria-label="Cari pembayaran" placeholder="Cari sekolah, order, atau referensi" value={paymentSearchInput} onChange={(event) => setPaymentSearchInput(event.target.value)} />
            <select aria-label="Filter status pembayaran" value={paymentStatus} onChange={(event) => { setPaymentPage(1); setPaymentStatus(event.target.value); }}>
              <option value="all">Semua status</option>
              <option value="pending">Menunggu</option>
              <option value="paid">Berhasil</option>
              <option value="expired">Kedaluwarsa</option>
              <option value="failed">Gagal / ditolak</option>
            </select>
            <button className="button secondary">Cari</button>
          </form>
          <div className="table-scroll">
            <table className="tenant-table">
              <thead><tr><th>Sekolah</th><th>Paket</th><th>Provider</th><th>Nominal</th><th>Status</th><th>Bukti QRIS / review</th><th>Dibayar</th></tr></thead>
              <tbody>
                {subscriptionPayments.map((payment) => (
                  <tr key={payment.order_id}>
                    <td><strong>{payment.school_name}</strong><small>{payment.order_id}</small></td>
                    <td>{payment.plan === 'lifetime' ? 'Lifetime' : 'Bulanan'}</td>
                    <td>{payment.provider}</td>
                    <td>Rp{payment.amount.toLocaleString('id-ID')}</td>
                    <td>{payment.status === 'paid' ? 'Berhasil' : payment.status === 'pending' ? 'Menunggu' : payment.status === 'expired' ? 'Kedaluwarsa' : 'Gagal'}</td>
                    <td>
                      {payment.provider === 'qris' && payment.proof_status === 'pending' ? (
                        <div className="qris-review">
                          {qrisProofs[payment.order_id]
                            ? <img src={qrisProofs[payment.order_id]} alt={`Bukti transfer ${payment.school_name}`} />
                            : <button className="button secondary small" onClick={() => void loadQrisProof(payment.order_id)}>Lihat bukti</button>}
                          <textarea aria-label={`Catatan penolakan ${payment.school_name}`} placeholder="Catatan jika ditolak" value={qrisReviewNotes[payment.order_id] ?? ''} onChange={(event) => setQrisReviewNotes((current) => ({ ...current, [payment.order_id]: event.target.value }))} />
                          <div>
                            <button className="button primary small" disabled={busy} onClick={() => void reviewQrisProof(payment.order_id, 'approved')}>Setujui</button>
                            <button className="button danger small" disabled={busy} onClick={() => void reviewQrisProof(payment.order_id, 'rejected')}>Tolak</button>
                          </div>
                        </div>
                      ) : payment.provider === 'qris'
                        ? payment.review_note ?? payment.proof_status ?? 'Belum ada bukti'
                        : payment.provider_reference ?? '—'}
                    </td>
                    <td>{payment.paid_at ? formatPlatformTimestamp(payment.paid_at, payment.school_timezone || 'Asia/Jakarta') : '—'}</td>
                  </tr>
                ))}
                {!subscriptionPayments.length && <tr><td colSpan={7} className="empty">Belum ada transaksi pembayaran.</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="table-pagination">
            <span>Halaman {paymentPage} dari {Math.max(1, Math.ceil(paymentPagination.total / paymentPagination.page_size))}</span>
            <button className="button secondary small" disabled={paymentPage <= 1} onClick={() => setPaymentPage((page) => page - 1)}>Sebelumnya</button>
            <button className="button secondary small" disabled={paymentPage >= Math.ceil(paymentPagination.total / paymentPagination.page_size)} onClick={() => setPaymentPage((page) => page + 1)}>Berikutnya</button>
          </div>
        </section>
      </div>
      </div>
      {createSchoolOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !busy) setCreateSchoolOpen(false);
        }}>
          <form className="modal-card school-create-modal" onSubmit={(event) => void createSchool(event)} role="dialog" aria-modal="true" aria-labelledby="create-school-title">
            <div className="modal-heading">
              <h2 id="create-school-title">Tambah sekolah</h2>
              <button className="modal-close" type="button" aria-label="Tutup" disabled={busy} onClick={() => setCreateSchoolOpen(false)}>×</button>
            </div>
            <label>Nama sekolah
              <input required maxLength={180} value={form.name} onChange={(event) => setForm((current) => ({
                ...current,
                name: event.target.value,
                slug: slugify(event.target.value),
              }))} />
            </label>
            <label>Status
              <SearchableDropdown
                value={form.subscription_status}
                options={[
                  { value: 'trial', label: 'Uji coba' },
                  { value: 'aktif', label: 'Aktif' },
                  { value: 'lifetime', label: 'Lifetime' },
                  { value: 'suspend', label: 'Ditangguhkan' },
                ]}
                placeholder="Pilih status"
                searchPlaceholder="Cari status"
                showSearch={false}
                ariaLabel="Pilih status langganan"
                onChange={(value) => setForm((current) => ({ ...current, subscription_status: value as SubscriptionStatus }))}
              />
            </label>
            <label>Kuota peserta
              <input type="number" min={1} max={1000000} required value={form.participant_quota} onChange={(event) => setForm((current) => ({ ...current, participant_quota: Number(event.target.value) }))} />
            </label>
            <label>Username Admin awal
              <input required maxLength={80} value={form.initial_admin.username} onChange={(event) => setForm((current) => ({ ...current, initial_admin: { ...current.initial_admin, username: event.target.value } }))} />
            </label>
            <label>Nama Admin awal
              <input required maxLength={150} value={form.initial_admin.display_name} onChange={(event) => setForm((current) => ({ ...current, initial_admin: { ...current.initial_admin, display_name: event.target.value } }))} />
            </label>
            <label>Password Admin awal
              <span className="password-input-wrap">
                <input type={showInitialAdminPassword ? 'text' : 'password'} autoComplete="new-password" minLength={12} required value={form.initial_admin.password} onChange={(event) => setForm((current) => ({ ...current, initial_admin: { ...current.initial_admin, password: event.target.value } }))} />
                <button className="password-eye" type="button" onClick={() => setShowInitialAdminPassword((visible) => !visible)} aria-label={showInitialAdminPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showInitialAdminPassword} /></button>
              </span>
            </label>
            <div className="modal-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={() => setCreateSchoolOpen(false)}>Batal</button>
              <button className="button primary" disabled={busy}>{busy ? 'Membuat…' : 'Buat sekolah'}</button>
            </div>
          </form>
        </div>
      )}
      {editingSchool && (
        <div className="modal-backdrop" role="presentation">
          <form className="modal-card" onSubmit={(event) => void saveSchoolEdit(event)}>
            <h2>Edit sekolah</h2>
            <p className="muted">Perubahan akun akan mengeluarkan sesi login yang aktif.</p>
            <label>Nama sekolah<input required maxLength={180} value={schoolEditForm.name} onChange={(event) => setSchoolEditForm((current) => ({ ...current, name: event.target.value }))} /></label>
            <label>Username Admin<input required={Boolean(editingSchool.admin_username)} maxLength={80} pattern="[A-Za-z0-9._-]{3,80}" value={schoolEditForm.admin_username} onChange={(event) => setSchoolEditForm((current) => ({ ...current, admin_username: event.target.value }))} /></label>
            <label>Nomor WhatsApp Admin
              <span className="phone-input-wrap">
                <span className="phone-prefix">+62</span>
                <input type="text" inputMode="numeric" autoComplete="off" maxLength={13} pattern="8[0-9]{6,12}" required={Boolean(editingSchool.admin_whatsapp_phone)} value={schoolEditForm.admin_whatsapp_phone} onChange={(event) => setSchoolEditForm((current) => ({ ...current, admin_whatsapp_phone: phoneNationalDigits(event.target.value) }))} />
              </span>
            </label>
            <label>Status langganan
              <SearchableDropdown
                value={schoolEditForm.subscription_status}
                options={[
                  { value: 'trial', label: 'Uji coba' },
                  { value: 'aktif', label: 'Aktif' },
                  { value: 'lifetime', label: 'Lifetime' },
                  { value: 'suspend', label: 'Ditangguhkan' },
                ]}
                placeholder="Pilih status"
                searchPlaceholder="Cari status"
                showSearch={false}
                ariaLabel="Pilih status langganan"
                onChange={(value) => setSchoolEditForm((current) => ({ ...current, subscription_status: value as SubscriptionStatus }))}
              />
            </label>
            <label>Masa aktif hingga (UTC)
              <div className="super-datetime-control">
                <DatePicker
                  ariaLabel="tanggal masa aktif"
                  required={schoolEditForm.subscription_status === 'aktif'}
                  value={schoolEditForm.subscription_expires_at.slice(0, 10)}
                  onChange={(date) => setSchoolEditForm((current) => {
                    const time = current.subscription_expires_at.slice(11, 16) || '00:00';
                    return { ...current, subscription_expires_at: date ? `${date}T${time}` : '' };
                  })}
                />
                <ClockTimePicker
                  ariaLabel="jam masa aktif"
                  required={schoolEditForm.subscription_status === 'aktif'}
                  disabled={!schoolEditForm.subscription_expires_at.slice(0, 10)}
                  value={schoolEditForm.subscription_expires_at.slice(11, 16)}
                  onChange={(time) => setSchoolEditForm((current) => ({
                    ...current,
                    subscription_expires_at: `${current.subscription_expires_at.slice(0, 10)}T${time}`,
                  }))}
                />
              </div>
            </label>
            <label>Kuota peserta<input type="number" min={1} max={1000000} required value={schoolEditForm.participant_quota} onChange={(event) => setSchoolEditForm((current) => ({ ...current, participant_quota: Number(event.target.value) }))} /></label>
            <div className="edit-school-password">
              <strong>Akun Admin sekolah</strong>
              <button className="button secondary" type="button" disabled={busy} onClick={() => openSchoolPasswordReset(editingSchool)}>
                Reset kata sandi login Admin
              </button>
            </div>
            <div className="modal-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={() => setEditingSchool(null)}>Batal</button>
              <button className="button primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Simpan perubahan'}</button>
            </div>
          </form>
        </div>
      )}
      {deleteTarget && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal-card">
            <h2>Hapus sekolah permanen</h2>
            <p className="danger-copy">Tindakan ini menghapus sekolah, peserta, absensi, akun pengguna, serta data operasional dan tidak dapat dibatalkan.</p>
            <label>Ketik nama sekolah <strong>{deleteTarget.name}</strong> untuk mengonfirmasi
              <input autoComplete="off" value={deleteConfirmation} onChange={(event) => setDeleteConfirmation(event.target.value)} />
            </label>
            <div className="modal-actions">
              <button className="button secondary" disabled={busy} onClick={() => { setDeleteTarget(null); setDeleteConfirmation(''); }}>Batal</button>
              <button className="button danger" disabled={busy || deleteConfirmation !== deleteTarget.name} onClick={() => void deleteSchool()}>{busy ? 'Menghapus…' : 'Hapus permanen'}</button>
            </div>
          </div>
        </div>
      )}
      {passwordResetTarget && (
        <div className="modal-backdrop" role="presentation">
          <form className="modal-card" onSubmit={(event) => void resetSchoolPassword(event)}>
            <h2>Reset kata sandi Admin</h2>
            <p className="muted">{passwordResetTarget.name}{passwordResetTarget.admin_username ? ` · ${passwordResetTarget.admin_username}` : ''}. Kata sandi lama langsung dinonaktifkan.</p>
            <label>Metode pembuatan kata sandi
              <SearchableDropdown
                value={passwordResetMode}
                options={[
                  { value: 'generate', label: 'Generate acak dengan simbol' },
                  { value: 'custom', label: 'Tentukan sendiri' },
                ]}
                placeholder="Pilih metode"
                searchPlaceholder="Cari metode"
                showSearch={false}
                ariaLabel="Pilih metode pembuatan kata sandi"
                onChange={(value) => { setPasswordResetMode(value as PasswordResetMode); setError(''); }}
              />
            </label>
            {passwordResetMode === 'generate'
              ? null
              : <>
                <label>Kata sandi baru
                  <span className="password-input-wrap">
                    <input type={showCustomAdminPassword ? 'text' : 'password'} autoComplete="new-password" required value={customAdminPassword} onChange={(event) => setCustomAdminPassword(event.target.value)} />
                    <button className="password-eye" type="button" onClick={() => setShowCustomAdminPassword((visible) => !visible)} aria-label={showCustomAdminPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'}><PasswordEye visible={showCustomAdminPassword} /></button>
                  </span>
                </label>
                <small className="password-requirements">Minimal 8 karakter, maksimal 72 byte, dengan huruf besar, angka, dan simbol.</small>
              </>}
            <div className="modal-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={() => setPasswordResetTarget(null)}>Batal</button>
              <button className="button primary" disabled={busy || (passwordResetMode === 'custom' && !validAdminPassword(customAdminPassword))}>{busy ? 'Mengatur ulang…' : 'Reset kata sandi'}</button>
            </div>
          </form>
        </div>
      )}
      {resetCredentials && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal-card">
            <h2>Kata sandi berhasil diatur ulang</h2>
            <p className="muted">Akun Admin {resetCredentials.schoolName}: <strong>{resetCredentials.username}</strong></p>
            <label>Kata sandi baru
              <input readOnly value={resetCredentials.temporaryPassword} onFocus={(event) => event.currentTarget.select()} />
            </label>
            <p className="danger-copy">Kata sandi lama sudah tidak berlaku. Salin dan sampaikan kata sandi ini secara aman; nilainya tidak akan ditampilkan lagi setelah ditutup.</p>
            <div className="modal-actions">
              <button className="button secondary" onClick={() => void navigator.clipboard.writeText(resetCredentials.temporaryPassword).then(() => setNotice('Kata sandi disalin ke clipboard.')).catch(() => setError('Clipboard tidak dapat diakses; pilih dan salin kata sandi secara manual.'))}>Salin kata sandi</button>
              <button className="button primary" onClick={() => setResetCredentials(null)}>Selesai</button>
            </div>
          </div>
        </div>
      )}
      {confirmationDialog && (
        <div className="super-confirm-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) resolveConfirmation(false);
        }}>
          <section className="super-confirm-card" role="dialog" aria-modal="true" aria-labelledby="super-confirm-title" aria-describedby="super-confirm-message">
            <span className="super-confirm-icon" aria-hidden="true">?</span>
            <h2 id="super-confirm-title">{confirmationDialog.title}</h2>
            <p id="super-confirm-message">{confirmationDialog.message}</p>
            <div className="super-confirm-actions">
              <button type="button" className="button secondary" autoFocus onClick={() => resolveConfirmation(false)}>Batal</button>
              <button type="button" className="button primary" onClick={() => resolveConfirmation(true)}>{confirmationDialog.confirmLabel}</button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

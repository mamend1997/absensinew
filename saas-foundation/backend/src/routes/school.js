import { randomInt, randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import {
  createSchoolDatabaseBackup,
  restoreDatabaseBackup,
} from '../core/database-backup.js';
import {
  createProviderPayment, getDuitkuPaymentMethods,
} from '../core/billing.js';
import { calculateAttendance, schoolDateAt } from '../core/attendance.js';
import { inTransaction, pool } from '../db.js';
import {
  asyncRoute, fail, parseJson, requireFields,
} from '../http.js';
import {
  classroomScope, requireAnyPermission, requireDevice, requirePermission, requireSchoolUser,
} from '../middleware/auth.js';
import {
  ALLOWED_PERMISSIONS, hasSchoolPermission, normalizeSchoolPermissions,
} from '../core/school-permissions.js';
import {
  createRegistrationOtp,
  equalOtpHash,
  hashRegistrationIp,
  hashRegistrationOtp,
  normalizeWhatsappPhone,
  registrationSlug,
  validateRegistrationPassword,
  validateRegistrationUsername,
} from '../core/school-registration.js';
import { generateUniqueSchoolCode } from '../core/school-code.js';
import { parseImageDataUrl, parseLogoDataUrl } from '../core/branding.js';
import { provisionSchool } from '../core/school-provision.js';
import { enforceOtpRequestLimit } from '../core/otp-rate-limit.js';
import {
  decryptGatewayToken, encryptGatewayToken, sendWhatsappMessage, validateGatewayUrl,
} from '../core/whatsapp-gateway.js';
import {
  sendAttendanceToGoogleSheets,
  validateAppsScriptWebAppUrl,
} from '../core/google-sheets-sync.js';
import {
  aggregateAttendanceReport,
  aggregatePermissionAttendanceReport,
} from '../core/attendance-report.js';
import { config } from '../config.js';
import { createDeviceApiKey, hashPassword, signToken, verifyPassword, verifyToken } from '../security.js';
import { getPlatformPaymentSettings } from '../core/platform-payment-settings.js';
import {
  createLateAttendanceMessage,
  enqueueLateAttendanceNotification,
  normalizeLateAttendanceRecipientPhone,
  shouldQueueLateAttendanceNotification,
} from '../core/late-attendance-notifications.js';
import { canDeleteSchoolRole } from '../core/school-roles.js';
import { parseProfilePhoto } from '../core/profile-photo.js';

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_ROLES = ['admin-sekolah', 'operator-scanner'];

function string(value, field, max = 150) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw fail(400, `${field} tidak valid.`, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function optionalString(value, field, max = 150) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || value.length > max) {
    throw fail(400, `${field} tidak valid.`, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function optionalDate(value) {
  const date = optionalString(value, 'Tanggal lahir', 10);
  if (date === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '1000-01-01') {
    throw fail(400, 'Tanggal lahir tidak valid.', 'VALIDATION_ERROR');
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw fail(400, 'Tanggal lahir tidak valid.', 'VALIDATION_ERROR');
  }
  return date;
}

function optionalParticipantGender(value) {
  const gender = optionalString(value, 'Jenis kelamin', 20);
  if (gender !== null && !['Laki-laki', 'Perempuan'].includes(gender)) {
    throw fail(400, 'Jenis kelamin tidak valid.', 'VALIDATION_ERROR');
  }
  return gender;
}

function canonicalScanCode(value) {
  return String(value ?? '').normalize('NFKC').trim().toLocaleUpperCase('id-ID');
}

function scanCodeString(value, field = 'QR/Barcode') {
  const code = string(value, field, 160).normalize('NFKC').trim();
  if (code.length > 160) throw fail(400, `${field} tidak valid.`, 'VALIDATION_ERROR');
  return code;
}

async function lockSchoolScanCodes(connection, schoolId) {
  await connection.execute('SELECT id FROM schools WHERE id = ? FOR UPDATE', [schoolId]);
}

async function assertScanCodesAvailable(db, schoolId, scanCodes, excluded = {}) {
  const candidates = new Set(scanCodes.map(canonicalScanCode).filter(Boolean));
  if (!candidates.size) return;

  const [participants] = await db.execute(
    'SELECT id, qr_code, participant_code FROM participants WHERE sekolah_id = ?',
    [schoolId],
  );
  const [employees] = await db.execute(
    'SELECT id, qr_code FROM employees WHERE sekolah_id = ?',
    [schoolId],
  );
  const [users] = await db.execute(
    'SELECT id, qr_code FROM users WHERE sekolah_id = ?',
    [schoolId],
  );
  const records = [
    ...participants.map((record) => ({ ...record, person_type: 'siswa', owner_type: 'participant' })),
    ...employees.map((record) => ({ ...record, person_type: 'pegawai', owner_type: 'employee' })),
    ...users.map((record) => ({ ...record, person_type: 'pegawai', owner_type: 'user' })),
  ];
  for (const record of records) {
    const excludedId = record.owner_type === 'participant' ? excluded.participantId
      : record.owner_type === 'employee' ? excluded.employeeId : excluded.userId;
    if (excludedId != null && String(record.id) === String(excludedId)) continue;
    const codes = record.person_type === 'siswa'
      ? [record.qr_code, record.participant_code]
      : [record.qr_code];
    if (codes.some((code) => candidates.has(canonicalScanCode(code)))) {
      throw fail(409, `QR/Barcode sudah digunakan oleh ${record.person_type} lain.`, 'CONFLICT');
    }
  }
}

function optionalWhatsappPhone(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || value.length > 32) {
    throw fail(400, 'No WA peserta tidak valid. Gunakan format nomor WhatsApp yang benar.', 'VALIDATION_ERROR');
  }
  const phone = normalizeWhatsappPhone(value);
  if (!phone) throw fail(400, 'No WA peserta tidak valid. Gunakan format nomor WhatsApp yang benar.', 'VALIDATION_ERROR');
  return phone;
}

function participantNisn(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length > 10) {
    throw fail(400, 'NISN maksimal 10 digit.', 'VALIDATION_ERROR');
  }
  return digits;
}

function optionalParticipantPhone(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || value.replace(/\D/g, '').length > 13) {
    throw fail(400, 'Nomor HP siswa maksimal 13 digit.', 'VALIDATION_ERROR');
  }
  return optionalWhatsappPhone(value);
}

function optionalParticipantPhoto(value) {
  if (value == null || value === '') return null;
  const { mimeType, data } = parseImageDataUrl(value, 'Foto siswa');
  if (data.length > 250 * 1024) {
    throw fail(400, 'Ukuran foto siswa maksimal 250 KB.', 'VALIDATION_ERROR');
  }
  return `data:${mimeType};base64,${data.toString('base64')}`;
}

function optionalEmployeePhoto(value) {
  if (value == null || value === '') return null;
  const { mimeType, data } = parseImageDataUrl(value, 'Foto pegawai');
  if (data.length > 250 * 1024) {
    throw fail(400, 'Ukuran foto pegawai maksimal 250 KB.', 'VALIDATION_ERROR');
  }
  return `data:${mimeType};base64,${data.toString('base64')}`;
}

const DEFAULT_CARD_BACK_TEXT = [
  'Kartu tanda pelajar ini wajib dibawa setiap hari ke sekolah.',
  'Kartu tanda pelajar ini tidak dapat dipindahtangankan.',
  'Apabila menemukan kartu ini, harap dikembalikan ke alamat sekolah.',
  'Kartu tanda pelajar ini berlaku selama menjadi peserta didik.',
].join('\n');

const DEFAULT_CARD_DESIGN = {
  width_cm: 8.6,
  height_cm: 5.4,
  employee_width_cm: 5.4,
  employee_height_cm: 8.6,
  header: null,
  front: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 29 },
      photo: { x: 16, y: 62 },
      name: { x: 60, y: 42 },
      nisn: { x: 60, y: 53 },
      birth: { x: 60, y: 63 },
      gender: { x: 60, y: 73 },
      address: { x: 60, y: 84 },
    },
    text_styles: {
      title: { font_size_pt: 9, bold: true, italic: false },
      name: { font_size_pt: 6, bold: false, italic: false },
      nisn: { font_size_pt: 6, bold: false, italic: false },
      birth: { font_size_pt: 6, bold: false, italic: false },
      gender: { font_size_pt: 6, bold: false, italic: false },
      address: { font_size_pt: 6, bold: false, italic: false },
    },
    qr_size_mm: 21,
  },
  back: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 13 },
      title: { x: 50, y: 34 },
      guidance: { x: 34, y: 64 },
      qr: { x: 83, y: 64 },
    },
    text_styles: {
      title: { font_size_pt: 9, bold: true, italic: false },
      guidance: { font_size_pt: 6, bold: false, italic: false },
    },
    qr_size_mm: 21,
  },
  employee: {
    background_color: '#ffffff',
    background_image_data_url: null,
    footer_start_color: '#ff9d12',
    footer_end_color: '#f26e0d',
    show_header: true,
    positions: {
      school_header: { x: 50, y: 11 },
      photo: { x: 50, y: 40 },
      name: { x: 50, y: 60 },
      position: { x: 50, y: 64 },
      qr: { x: 50, y: 80 },
    },
    text_styles: {
      name: { font_size_pt: 7, bold: true, italic: false },
      position: { font_size_pt: 6, bold: false, italic: false },
    },
    qr_size_mm: 20,
  },
};

const LEGACY_DEFAULT_CARD_TEXT_STYLES = {
  title: [
    { font_size_pt: 6.2, bold: true, italic: false },
    { font_size_pt: 12, bold: true, italic: false },
  ],
  name: [{ font_size_pt: 6, bold: true, italic: false }],
  nisn: [{ font_size_pt: 4.5, bold: false, italic: false }],
  birth: [{ font_size_pt: 4.5, bold: false, italic: false }],
  gender: [{ font_size_pt: 4.5, bold: false, italic: false }],
  address: [{ font_size_pt: 4.5, bold: false, italic: false }],
  guidance: [{ font_size_pt: 4.7, bold: false, italic: false }],
};

function cardBackText(value) {
  if (typeof value !== 'string' || value.length > 1200) {
    throw fail(400, 'Keterangan desain kartu maksimal 1.200 karakter.', 'VALIDATION_ERROR');
  }
  return value.trim();
}

function cardHeader(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw fail(400, 'Desain kop kartu tidak valid.', 'VALIDATION_ERROR');
  }
  let logoDataUrl = null;
  if (value.logo_data_url != null && value.logo_data_url !== '') {
    const { mimeType, data } = parseImageDataUrl(value.logo_data_url, 'Logo kop kartu');
    if (data.length > 1024 * 1024) {
      throw fail(400, 'Ukuran logo kop kartu maksimal 1 MB.', 'VALIDATION_ERROR');
    }
    logoDataUrl = `data:${mimeType};base64,${data.toString('base64')}`;
  }
  if (!Array.isArray(value.lines) || value.lines.length !== 5) {
    throw fail(400, 'Desain kop kartu harus berisi tepat lima baris.', 'VALIDATION_ERROR');
  }
  const lines = value.lines.map((line, index) => {
    if (typeof line !== 'object' || line === null || Array.isArray(line) ||
        typeof line.text !== 'string' || line.text.length > 120 ||
        !Number.isFinite(line.font_size_pt) || line.font_size_pt < 3 || line.font_size_pt > 24 ||
        typeof line.bold !== 'boolean' || typeof line.italic !== 'boolean') {
      throw fail(400, `Baris ${index + 1} desain kop tidak valid.`, 'VALIDATION_ERROR');
    }
    return {
      text: line.text.trim(),
      font_size_pt: line.font_size_pt,
      bold: line.bold,
      italic: line.italic,
    };
  });
  return { logo_data_url: logoDataUrl, lines };
}

function cardDesign(value) {
  if (value == null) return DEFAULT_CARD_DESIGN;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw fail(400, 'Desain kartu tidak valid.', 'VALIDATION_ERROR');
  }
  const normalizeSide = (side, fallback, allowedPositions, allowedTextStyles, migrateLegacyDefaults = true) => {
    if (side == null) return fallback;
    if (typeof side !== 'object' || Array.isArray(side)) {
      throw fail(400, 'Sisi desain kartu tidak valid.', 'VALIDATION_ERROR');
    }
    const backgroundColor = side.background_color ?? fallback.background_color;
    if (typeof backgroundColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(backgroundColor)) {
      throw fail(400, 'Warna latar desain kartu tidak valid.', 'VALIDATION_ERROR');
    }
    const footerStartColor = side.footer_start_color ?? fallback.footer_start_color;
    const footerEndColor = side.footer_end_color ?? fallback.footer_end_color;
    if (typeof footerStartColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(footerStartColor) ||
        typeof footerEndColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(footerEndColor)) {
      throw fail(400, 'Warna garis bawah kartu tidak valid.', 'VALIDATION_ERROR');
    }
    const showHeader = side.show_header ?? fallback.show_header;
    if (typeof showHeader !== 'boolean') {
      throw fail(400, 'Pengaturan kop kartu tidak valid.', 'VALIDATION_ERROR');
    }
    let backgroundImage = null;
    if (side.background_image_data_url != null && side.background_image_data_url !== '') {
      const { mimeType, data } = parseImageDataUrl(side.background_image_data_url, 'Gambar latar kartu');
      if (data.length > 400 * 1024) {
        throw fail(400, 'Ukuran gambar latar kartu maksimal 400 KB.', 'VALIDATION_ERROR');
      }
      backgroundImage = `data:${mimeType};base64,${data.toString('base64')}`;
    }
    const suppliedPositions = side.positions ?? {};
    if (typeof suppliedPositions !== 'object' || Array.isArray(suppliedPositions)) {
      throw fail(400, 'Posisi elemen kartu tidak valid.', 'VALIDATION_ERROR');
    }
    const positions = { ...fallback.positions };
    for (const key of allowedPositions) {
      if (suppliedPositions[key] === undefined) continue;
      const position = suppliedPositions[key];
      if (typeof position !== 'object' || position === null || Array.isArray(position) ||
          !Number.isFinite(position.x) || !Number.isFinite(position.y) ||
          position.x < 0 || position.x > 100 || position.y < 0 || position.y > 100) {
        throw fail(400, `Posisi elemen kartu ${key} tidak valid.`, 'VALIDATION_ERROR');
      }
      if (migrateLegacyDefaults && key === 'photo' && position.x === 13 && position.y === 66) continue;
      positions[key] = { x: position.x, y: position.y };
    }
    const suppliedTextStyles = side.text_styles ?? {};
    if (typeof suppliedTextStyles !== 'object' || Array.isArray(suppliedTextStyles)) {
      throw fail(400, 'Format teks kartu tidak valid.', 'VALIDATION_ERROR');
    }
    const textStyles = { ...fallback.text_styles };
    for (const key of allowedTextStyles) {
      if (suppliedTextStyles[key] === undefined) continue;
      const style = suppliedTextStyles[key];
      if (typeof style !== 'object' || style === null || Array.isArray(style) ||
          !Number.isFinite(style.font_size_pt) || style.font_size_pt < 3 || style.font_size_pt > 24 ||
          typeof style.bold !== 'boolean' || typeof style.italic !== 'boolean') {
        throw fail(400, `Format teks ${key} tidak valid.`, 'VALIDATION_ERROR');
      }
      const legacyDefaults = LEGACY_DEFAULT_CARD_TEXT_STYLES[key] ?? [];
      const usesLegacyDefault = migrateLegacyDefaults && legacyDefaults.some((legacyDefault) =>
        style.font_size_pt === legacyDefault.font_size_pt &&
        style.bold === legacyDefault.bold &&
        style.italic === legacyDefault.italic);
      textStyles[key] = usesLegacyDefault
        ? fallback.text_styles[key]
        : {
        font_size_pt: style.font_size_pt,
        bold: style.bold,
        italic: style.italic,
        };
    }
    const qrSize = migrateLegacyDefaults && side.qr_size_mm === 17
      ? fallback.qr_size_mm
      : side.qr_size_mm ?? fallback.qr_size_mm;
    if (!Number.isFinite(qrSize) || qrSize < 10 || qrSize > 35) {
      throw fail(400, 'Ukuran QR kartu harus antara 10 sampai 35 mm.', 'VALIDATION_ERROR');
    }
    return {
      background_color: backgroundColor,
      background_image_data_url: backgroundImage,
      footer_start_color: footerStartColor,
      footer_end_color: footerEndColor,
      show_header: showHeader,
      positions,
      text_styles: textStyles,
      qr_size_mm: qrSize,
    };
  };
  const normalizeEmployeeSide = (side) => {
    if (side == null || typeof side !== 'object' || Array.isArray(side)) {
      return normalizeSide(side, DEFAULT_CARD_DESIGN.employee,
        ['school_header', 'photo', 'name', 'position', 'qr'], ['name', 'position'], false);
    }
    const oldDefaultPositions = {
      school_header: { x: 50, y: 12 },
      photo: { x: 50, y: 36 },
      name: { x: 50, y: 60 },
      position: { x: 50, y: 70 },
      qr: { x: 50, y: 85 },
    };
    const migratedSide = { ...side };
    if (side.positions && typeof side.positions === 'object' && !Array.isArray(side.positions)) {
      migratedSide.positions = { ...side.positions };
      for (const [key, oldDefault] of Object.entries(oldDefaultPositions)) {
        const position = side.positions[key];
        if (position && typeof position === 'object' &&
            position.x === oldDefault.x && position.y === oldDefault.y) {
          migratedSide.positions[key] = DEFAULT_CARD_DESIGN.employee.positions[key];
        }
      }
    }
    if (side.qr_size_mm === 13) migratedSide.qr_size_mm = DEFAULT_CARD_DESIGN.employee.qr_size_mm;
    return normalizeSide(migratedSide, DEFAULT_CARD_DESIGN.employee,
      ['school_header', 'photo', 'name', 'position', 'qr'], ['name', 'position'], false);
  };
  return {
    width_cm: 8.6,
    height_cm: 5.4,
    employee_width_cm: 5.4,
    employee_height_cm: 8.6,
    header: cardHeader(value.header),
    front: normalizeSide(value.front, DEFAULT_CARD_DESIGN.front,
      ['school_header', 'title', 'photo', 'name', 'nisn', 'birth', 'gender', 'address'],
      ['title', 'name', 'nisn', 'birth', 'gender', 'address']),
    back: normalizeSide(value.back, DEFAULT_CARD_DESIGN.back,
      ['school_header', 'title', 'guidance', 'qr'], ['title', 'guidance']),
    employee: normalizeEmployeeSide(value.employee),
  };
}

function storedCardDesign(value) {
  if (value == null || value === '') return DEFAULT_CARD_DESIGN;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Desain kartu yang tersimpan tidak dapat dibaca.');
  }
  return cardDesign(parsed);
}

function scopedClassroom(user, classroomId) {
  if (user.classroom_id !== null && String(classroomId) !== user.classroom_id) {
    throw fail(403, 'Akses kelas di luar cakupan akun ditolak.', 'FORBIDDEN');
  }
}

function validatePermissions(permissions, ownedPermissions) {
  if (!Array.isArray(permissions) || permissions.some((permission) =>
    typeof permission !== 'string' || !ALLOWED_PERMISSIONS.has(permission))) {
    throw fail(400, 'Daftar permission tidak valid.', 'VALIDATION_ERROR');
  }
  const normalizedPermissions = normalizeSchoolPermissions(permissions);
  if (new Set(permissions).size !== permissions.length ||
      normalizedPermissions.some((permission) => !hasSchoolPermission(ownedPermissions, permission))) {
    throw fail(403, 'Role tidak dapat memberi permission yang tidak dimiliki pengelola.', 'FORBIDDEN');
  }
  return normalizedPermissions;
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function validAcademicYearLabel(value) {
  if (typeof value !== 'string' || !/^(\d{4})\/(\d{4})$/.test(value)) return false;
  const [, startYear, endYear] = value.match(/^(\d{4})\/(\d{4})$/);
  return Number(endYear) === Number(startYear) + 1;
}

function academicYearDefaultRange(yearLabel) {
  const [startYear, endYear] = yearLabel.split('/');
  return { startDate: `${startYear}-07-01`, endDate: `${endYear}-06-30` };
}

function academicYearDateRange(startDate, endDate, yearLabel) {
  if (startDate == null && endDate == null) return academicYearDefaultRange(yearLabel);
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
    throw fail(400, 'Rentang tanggal tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  return { startDate, endDate };
}

function currentAcademicYearLabel(timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const startYear = Number(parts.month) >= 7 ? year : year - 1;
  return `${startYear}/${startYear + 1}`;
}

const trashRestoreTables = {
  role: ['roles', ['id', 'sekolah_id', 'role_key', 'role_name', 'permissions', 'is_system', 'created_at', 'updated_at']],
  classroom: ['classrooms', ['id', 'sekolah_id', 'unit_id', 'name', 'created_at']],
  participant: ['participants', ['id', 'sekolah_id', 'classroom_id', 'participant_code', 'full_name', 'qr_code', 'participant_phone', 'photo_data', 'guardian_phone', 'birth_place', 'birth_date', 'gender', 'address', 'is_active', 'created_at', 'updated_at']],
  employee_master: ['employees', ['id', 'sekolah_id', 'name', 'position', 'phone', 'employee_code', 'qr_code', 'gender', 'photo_data', 'is_active', 'created_at', 'updated_at']],
  user: ['users', ['id', 'sekolah_id', 'role_id', 'classroom_id', 'username', 'display_name', 'whatsapp_phone', 'profile_photo_data', 'qr_code', 'password_hash', 'auth_version', 'is_active', 'created_at', 'updated_at']],
  employee: ['users', ['id', 'sekolah_id', 'role_id', 'classroom_id', 'username', 'display_name', 'whatsapp_phone', 'profile_photo_data', 'qr_code', 'password_hash', 'auth_version', 'is_active', 'created_at', 'updated_at']],
  attendance_log: ['attendance_logs', ['id', 'sekolah_id', 'id_unik', 'participant_id', 'device_id', 'recorded_by', 'participant_code_snapshot', 'participant_name_snapshot', 'classroom_name_snapshot', 'attendance_date', 'event_type', 'client_timestamp_utc', 'scheduled_check_out', 'server_received_at', 'attendance_status', 'late_minutes', 'scan_method']],
  employee_attendance_log: ['employee_attendance_logs', ['id', 'sekolah_id', 'id_unik', 'user_id', 'employee_code_snapshot', 'employee_name_snapshot', 'attendance_date', 'event_type', 'client_timestamp_utc', 'scheduled_check_out', 'attendance_status', 'late_minutes', 'scan_method', 'server_received_at']],
  employee_attendance_record: ['employee_attendance_records', ['id', 'sekolah_id', 'id_unik', 'employee_id', 'employee_code_snapshot', 'employee_name_snapshot', 'attendance_date', 'event_type', 'client_timestamp_utc', 'scheduled_check_out', 'attendance_status', 'late_minutes', 'scan_method', 'server_received_at']],
  attendance_exception: ['attendance_exceptions', ['id', 'sekolah_id', 'participant_id', 'recorded_by', 'attendance_date', 'reason', 'note', 'created_at']],
};

async function archiveTrash(connection, req, itemType, summary, snapshot) {
  const deletedAt = new Date();
  const expiresAt = new Date(deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
  const toSqlDateTime = (date) => date.toISOString().replace('T', ' ').replace('Z', '');
  await connection.execute(
    `INSERT INTO school_trash
      (id, sekolah_id, item_type, summary, snapshot_json, actor_name, deleted_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      req.schoolUser.sekolah_id,
      itemType,
      String(summary).slice(0, 255),
      JSON.stringify(snapshot),
      req.schoolUser.display_name ?? req.schoolUser.username ?? 'Pengguna sekolah',
      toSqlDateTime(deletedAt),
      toSqlDateTime(expiresAt),
    ],
  );
}

function parseTrashSnapshot(value) {
  if (typeof value === 'string') return JSON.parse(value);
  if (value && typeof value === 'object') return value;
  throw fail(500, 'Data pemulihan kotak sampah tidak valid.', 'INVALID_TRASH_SNAPSHOT');
}

function trashDate(value) {
  if (value instanceof Date) return value;
  const text = String(value ?? '');
  const normalized = /(?:Z|[+-]\d{2}:\d{2})$/i.test(text)
    ? text : `${text.replace(' ', 'T')}Z`;
  return new Date(normalized);
}

async function restoreTrashEntry(connection, schoolId, entry) {
  const descriptor = trashRestoreTables[entry.item_type];
  if (!descriptor) throw fail(409, 'Jenis item ini tidak dapat dipulihkan.', 'UNSUPPORTED_TRASH_ITEM');
  const snapshot = parseTrashSnapshot(entry.snapshot_json);
  const row = snapshot?.row;
  const [table, columns] = descriptor;
  if (entry.item_type === 'participant' && row && typeof row === 'object' && !Array.isArray(row)) {
    for (const column of ['photo_data', 'birth_place', 'birth_date', 'gender', 'address']) {
      if (!Object.hasOwn(row, column)) row[column] = null;
    }
  }
  if (!row || String(row.sekolah_id) !== String(schoolId) ||
      columns.some((column) => row[column] === undefined)) {
    throw fail(500, 'Snapshot kotak sampah tidak lengkap atau tidak valid.', 'INVALID_TRASH_SNAPSHOT');
  }
  const values = columns.map((column) =>
    column === 'permissions' && Array.isArray(row[column]) ? JSON.stringify(row[column]) : row[column]);
  await connection.execute(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    values,
  );
  if (entry.item_type === 'participant') {
    const overrides = Array.isArray(snapshot.participant_operational_overrides)
      ? snapshot.participant_operational_overrides : [];
    for (const override of overrides) {
      await connection.execute(
        `INSERT INTO participant_operational_overrides
          (sekolah_id, participant_id, weekday, check_in_deadline, check_out_start)
         VALUES (?, ?, ?, ?, ?)`,
        [schoolId, row.id, override.weekday, override.check_in_deadline, override.check_out_start],
      );
    }
  }
  if (entry.item_type === 'employee' || entry.item_type === 'user') {
    const insertRelatedRows = async (tableName, columns, rows) => {
      for (const relatedRow of rows) {
        await connection.execute(
          `INSERT INTO ${tableName} (${columns.join(', ')})
           VALUES (${columns.map(() => '?').join(', ')})`,
          columns.map((column) => relatedRow[column]),
        );
      }
    };
    await insertRelatedRows('staff_operational_overrides',
      ['sekolah_id', 'user_id', 'weekday', 'check_in_deadline', 'check_out_start'],
      Array.isArray(snapshot.staff_operational_overrides) ? snapshot.staff_operational_overrides : []);
    await insertRelatedRows('employee_attendance_logs',
      ['id', 'sekolah_id', 'id_unik', 'user_id', 'employee_code_snapshot', 'employee_name_snapshot', 'attendance_date', 'event_type', 'client_timestamp_utc', 'scheduled_check_out', 'attendance_status', 'late_minutes', 'scan_method', 'server_received_at'],
      Array.isArray(snapshot.employee_attendance_logs) ? snapshot.employee_attendance_logs : []);
    for (const exception of Array.isArray(snapshot.attendance_exceptions) ? snapshot.attendance_exceptions : []) {
      await connection.execute(
        'UPDATE attendance_exceptions SET recorded_by = ? WHERE sekolah_id = ? AND id = ?',
        [row.id, schoolId, exception.id],
      );
    }
    for (const [tableName, keyColumn, ids] of [
      ['attendance_logs', 'id', snapshot.attendance_log_ids],
      ['activity_logs', 'id', snapshot.activity_log_ids],
      ['school_holidays', 'holiday_date', snapshot.school_holiday_dates],
    ]) {
      if (!Array.isArray(ids) || !ids.length) continue;
      const placeholders = ids.map(() => '?').join(', ');
      await connection.execute(
        `UPDATE ${tableName} SET ${tableName === 'attendance_logs' ? 'recorded_by' : tableName === 'activity_logs' ? 'actor_user_id' : 'created_by'} = ?
          WHERE sekolah_id = ? AND ${keyColumn} IN (${placeholders})`,
        [row.id, schoolId, ...ids],
      );
    }
    if (snapshot.operational_settings_updated_by) {
      await connection.execute(
        'UPDATE operational_settings SET updated_by = ? WHERE sekolah_id = ?',
        [row.id, schoolId],
      );
    }
  }
  if (entry.item_type === 'employee_master') {
    const insertRelatedRows = async (tableName, columns, rows) => {
      for (const relatedRow of rows) {
        await connection.execute(
          `INSERT INTO ${tableName} (${columns.join(', ')})
           VALUES (${columns.map(() => '?').join(', ')})`,
          columns.map((column) => relatedRow[column]),
        );
      }
    };
    await insertRelatedRows('employee_operational_overrides',
      ['sekolah_id', 'employee_id', 'weekday', 'check_in_deadline', 'check_out_start'],
      Array.isArray(snapshot.employee_operational_overrides) ? snapshot.employee_operational_overrides : []);
    await insertRelatedRows('employee_attendance_records',
      ['id', 'sekolah_id', 'id_unik', 'employee_id', 'employee_code_snapshot', 'employee_name_snapshot',
        'attendance_date', 'event_type', 'client_timestamp_utc', 'scheduled_check_out',
        'attendance_status', 'late_minutes', 'scan_method', 'server_received_at'],
      Array.isArray(snapshot.employee_attendance_records) ? snapshot.employee_attendance_records : []);
  }
  if (entry.item_type === 'attendance_log' && Array.isArray(snapshot.late_notifications)) {
    for (const notification of snapshot.late_notifications) {
      const notificationColumns = [
        'id', 'sekolah_id', 'attendance_log_id', 'recipient_phone', 'message', 'status',
        'attempts', 'next_attempt_at', 'last_error', 'sent_at', 'created_at', 'updated_at',
      ];
      await connection.execute(
        `INSERT INTO participant_late_notifications (${notificationColumns.join(', ')})
         VALUES (${notificationColumns.map(() => '?').join(', ')})`,
        notificationColumns.map((column) =>
          column === 'attendance_log_id' ? row.id : notification[column]),
      );
    }
  }
}

function settingsErrorDetails(error) {
  const details = error && typeof error === 'object' ? error : { message: String(error) };
  return {
    name: details.name,
    code: details.code,
    errno: details.errno,
    sqlState: details.sqlState,
    message: String(details.sqlMessage ?? details.message ?? error).slice(0, 1000),
  };
}

function validateSchoolGatewaySettings(body) {
  const endpointUrl = validateGatewayUrl(body.endpoint_url).toString();
  if (typeof body.is_enabled !== 'boolean') {
    throw fail(400, 'is_enabled harus berupa boolean.', 'VALIDATION_ERROR');
  }
  if (body.token !== undefined &&
      (typeof body.token !== 'string' || body.token.length > 1024)) {
    throw fail(400, 'Token gateway tidak valid.', 'VALIDATION_ERROR');
  }
  return { endpointUrl, isEnabled: body.is_enabled, token: body.token?.trim() ?? '' };
}

function requireBillingAdmin(req) {
  if (req.schoolUser.role_key !== 'admin-sekolah') {
    throw fail(403, 'Hanya Admin Sekolah yang dapat mengelola langganan.', 'FORBIDDEN');
  }
}

function requireSchoolAdmin(req) {
  if (req.schoolUser.role_key !== 'admin-sekolah') {
    throw fail(403, 'Hanya Admin Sekolah yang dapat mengelola backup.', 'FORBIDDEN');
  }
}

async function loadAttendanceSettings(schoolId) {
  const [[yearSettings]] = await pool.execute(
    `SELECT ys.settings_json
       FROM school_academic_year_settings ys
       JOIN school_academic_years ay
         ON ay.id = ys.academic_year_id AND ay.sekolah_id = ys.sekolah_id
      WHERE ys.sekolah_id = ? AND ay.is_active = 1
      LIMIT 1`,
    [schoolId],
  );
  if (yearSettings?.settings_json) {
    const savedSettings = typeof yearSettings.settings_json === 'string'
      ? JSON.parse(yearSettings.settings_json)
      : yearSettings.settings_json;
    if (savedSettings.enforce_check_out_start !== undefined) return savedSettings;
    const [[base]] = await pool.execute(
      'SELECT enforce_check_out_start FROM operational_settings WHERE sekolah_id = ?',
      [schoolId],
    );
    return {
      ...savedSettings,
      enforce_check_out_start: base?.enforce_check_out_start ?? true,
    };
  }
  const [[base]] = await pool.execute(
    `SELECT timezone, check_in_deadline, lateness_tolerance_minutes, check_out_start,
            enforce_check_out_start, scan_cooldown_minutes, scan_welcome_message,
            scan_success_message, scan_failure_message
       FROM operational_settings WHERE sekolah_id = ?`,
    [schoolId],
  );
  if (!base) throw fail(500, 'Pengaturan operasional sekolah belum tersedia.', 'CONFIGURATION_ERROR');
  const [weekly] = await pool.execute(
    `SELECT weekday, is_working_day, check_in_deadline,
            lateness_tolerance_minutes, check_out_start
       FROM weekly_operational_schedules WHERE sekolah_id = ?`,
    [schoolId],
  );
  const [holidays] = await pool.execute(
    'SELECT holiday_date AS date, name FROM school_holidays WHERE sekolah_id = ?',
    [schoolId],
  );
  const [participantOverrides] = await pool.execute(
    `SELECT participant_id, weekday, check_in_deadline, check_out_start
       FROM participant_operational_overrides WHERE sekolah_id = ?`,
    [schoolId],
  );
  const [staffOverrides] = await pool.execute(
    `SELECT user_id, weekday, check_in_deadline, check_out_start
       FROM staff_operational_overrides WHERE sekolah_id = ?`,
    [schoolId],
  );
  const [employeeOverrides] = await pool.execute(
    `SELECT employee_id AS user_id, weekday, check_in_deadline, check_out_start
       FROM employee_operational_overrides WHERE sekolah_id = ?`,
    [schoolId],
  );
  return {
    ...base,
    scan_welcome_message: base.scan_welcome_message ||
      'Pindai kartu atau barcode peserta saat melaksanakan absensi',
    scan_success_message: base.scan_success_message ||
      'Terima kasih, {name}. Absensi {status} sudah dicatat.',
    scan_failure_message: base.scan_failure_message ||
      'Maaf, absensi {name} gagal. {reason}.',
    weekly_schedules: weekly,
    holidays,
    participant_overrides: participantOverrides,
    staff_overrides: [...staffOverrides, ...employeeOverrides],
  };
}

function validateAcademicYearSettingsSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail(400, 'Pengaturan awal tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  const timezone = value.timezone;
  const enforceCheckOutStart = value.enforce_check_out_start ?? true;
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch {
    throw fail(400, 'Timezone pengaturan awal tidak valid.', 'VALIDATION_ERROR');
  }
  if (!timePattern.test(value.check_in_deadline) || !timePattern.test(value.check_out_start) ||
      ![true, false, 0, 1].includes(enforceCheckOutStart) ||
      !Number.isInteger(value.lateness_tolerance_minutes) ||
      value.lateness_tolerance_minutes < 0 || value.lateness_tolerance_minutes > 180 ||
      !Number.isInteger(value.scan_cooldown_minutes) ||
      value.scan_cooldown_minutes < 1 || value.scan_cooldown_minutes > 60) {
    throw fail(400, 'Jadwal pengaturan awal tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  for (const field of ['weekly_schedules', 'holidays', 'participant_overrides', 'staff_overrides']) {
    if (!Array.isArray(value[field])) {
      throw fail(400, `Data ${field} pada pengaturan awal tidak valid.`, 'VALIDATION_ERROR');
    }
  }
  const schedules = value.weekly_schedules;
  if (schedules.some((item) =>
    !item || typeof item !== 'object' || Array.isArray(item) ||
    !Number.isInteger(item.weekday) || item.weekday < 0 || item.weekday > 6 ||
    ![true, false, 0, 1].includes(item.is_working_day) ||
    (item.lateness_tolerance_minutes !== undefined &&
      (!Number.isInteger(item.lateness_tolerance_minutes) ||
       item.lateness_tolerance_minutes < 0 || item.lateness_tolerance_minutes > 180)) ||
    (item.check_in_deadline !== undefined && !timePattern.test(item.check_in_deadline)) ||
    (item.check_out_start !== undefined && !timePattern.test(item.check_out_start))) ||
    new Set(schedules.map((item) => item.weekday)).size !== schedules.length) {
    throw fail(400, 'Jadwal mingguan pengaturan awal tidak valid.', 'VALIDATION_ERROR');
  }
  const holidays = value.holidays;
  if (holidays.some((item) =>
    !item || typeof item !== 'object' || Array.isArray(item) ||
    !validDate(item.date) || typeof item.name !== 'string' ||
    !item.name.trim() || item.name.length > 150) ||
    new Set(holidays.map((item) => item.date)).size !== holidays.length) {
    throw fail(400, 'Hari libur pengaturan awal tidak valid.', 'VALIDATION_ERROR');
  }
  for (const [field, idField] of [
    ['participant_overrides', 'participant_id'],
    ['staff_overrides', 'user_id'],
  ]) {
    if (value[field].some((item) =>
      !item || typeof item !== 'object' || Array.isArray(item) ||
      (typeof item[idField] !== 'string' && typeof item[idField] !== 'number') ||
      !Number.isInteger(item.weekday) || item.weekday < 0 || item.weekday > 6 ||
      (item.check_in_deadline != null && !timePattern.test(item.check_in_deadline)) ||
      (item.check_out_start != null && !timePattern.test(item.check_out_start)) ||
      (item.check_in_deadline == null && item.check_out_start == null))) {
      throw fail(400, `Jadwal khusus ${field} pengaturan awal tidak valid.`, 'VALIDATION_ERROR');
    }
  }
  const messages = ['scan_welcome_message', 'scan_success_message', 'scan_failure_message'];
  if (messages.some((field) => typeof value[field] !== 'string' || !value[field].trim() ||
      value[field].length > 255)) {
    throw fail(400, 'Pesan scanner pengaturan awal tidak valid.', 'VALIDATION_ERROR');
  }
  return {
    timezone,
    check_in_deadline: value.check_in_deadline,
    lateness_tolerance_minutes: value.lateness_tolerance_minutes,
    check_out_start: value.check_out_start,
    enforce_check_out_start: Boolean(Number(enforceCheckOutStart)),
    scan_cooldown_minutes: value.scan_cooldown_minutes,
    scan_welcome_message: value.scan_welcome_message.trim(),
    scan_success_message: value.scan_success_message.trim(),
    scan_failure_message: value.scan_failure_message.trim(),
    weekly_schedules: value.weekly_schedules,
    holidays: value.holidays,
    participant_overrides: value.participant_overrides,
    staff_overrides: value.staff_overrides,
  };
}

async function activeAcademicYearRosterState(schoolId, category) {
  const [[state]] = await pool.execute(
    `SELECT ay.id AS academic_year_id, ds.is_initialized
       FROM school_academic_years ay
       LEFT JOIN school_academic_year_data_state ds
         ON ds.academic_year_id = ay.id AND ds.sekolah_id = ay.sekolah_id
        AND ds.category = ?
      WHERE ay.sekolah_id = ? AND ay.is_active = 1
      LIMIT 1`,
    [category, schoolId],
  );
  return state
    ? { academicYearId: state.academic_year_id, initialized: Boolean(Number(state.is_initialized)) }
    : null;
}

async function activeAcademicYearRange(schoolId) {
  const [[year]] = await pool.execute(
    `SELECT year_label, start_date, end_date
       FROM school_academic_years
      WHERE sekolah_id = ? AND is_active = 1
      LIMIT 1`,
    [schoolId],
  );
  if (!year) return null;
  const fallback = academicYearDefaultRange(year.year_label);
  return {
    start: String(year.start_date ?? fallback.startDate).slice(0, 10),
    end: String(year.end_date ?? fallback.endDate).slice(0, 10),
  };
}

async function addActiveYearRosterMember(connection, schoolId, personType, personId, classroomId, isActive = true) {
  const category = personType === 'participant' ? 'participants' : 'employees';
  const state = await activeAcademicYearRosterState(schoolId, category);
  if (!state?.initialized) return;
  await connection.execute(
    `INSERT INTO school_academic_year_roster
      (sekolah_id, academic_year_id, person_type, person_id, classroom_id, is_active)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE classroom_id = VALUES(classroom_id), is_active = VALUES(is_active)`,
    [schoolId, state.academicYearId, personType, String(personId), classroomId ?? null, Number(Boolean(isActive))],
  );
}

router.post('/auth/register/start', asyncRoute(async (req, res) => {
  requireFields(req.body, ['school_name', 'username', 'whatsapp_phone', 'password']);
  const schoolName = string(req.body.school_name, 'Nama sekolah', 180);
  const username = string(req.body.username, 'Username', 80);
  if (!validateRegistrationUsername(username)) {
    throw fail(400, 'Username harus terdiri dari 3-80 huruf, angka, titik, garis bawah, atau tanda hubung.', 'VALIDATION_ERROR');
  }
  const phone = normalizeWhatsappPhone(req.body.whatsapp_phone);
  if (!phone) throw fail(400, 'Nomor WhatsApp tidak valid.', 'VALIDATION_ERROR');
  if (!validateRegistrationPassword(req.body.password)) {
    throw fail(400, 'Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.', 'VALIDATION_ERROR');
  }

  const [registeredUsers] = await pool.execute(
    `SELECT u.id
       FROM users u
       JOIN schools s ON s.id = u.sekolah_id
      WHERE u.whatsapp_phone = ?
      LIMIT 1`,
    [phone],
  );
  const [[superAdmin]] = await pool.execute(
    `SELECT id FROM super_admins
      WHERE whatsapp_phone = ? AND is_active = TRUE
      LIMIT 1`,
    [phone],
  );
  if (registeredUsers.length || superAdmin) {
    throw fail(
      409,
      'Nomor WhatsApp sudah terdaftar pada akun sekolah lain. Gunakan nomor WhatsApp yang belum digunakan.',
      'PHONE_ALREADY_REGISTERED',
    );
  }

  const [[gateway]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, token_iv, token_auth_tag, is_enabled
       FROM whatsapp_gateway_config WHERE id = 1`,
  );
  if (!gateway?.is_enabled || !gateway.endpoint_url || !gateway.token_ciphertext) {
    throw fail(503, 'Pendaftaran sekolah belum tersedia karena gateway WhatsApp belum diaktifkan.', 'REGISTRATION_UNAVAILABLE');
  }

  const ipHash = hashRegistrationIp(req.ip ?? req.socket.remoteAddress ?? 'unknown', config.jwtSecret);
  await pool.execute(
    'DELETE FROM school_registration_challenges WHERE created_at < UTC_TIMESTAMP() - INTERVAL 1 DAY',
  );
  await enforceOtpRequestLimit({
    challengeTable: 'school_registration_challenges',
    phone,
    ipHash,
    message: 'Batas permintaan OTP tercapai.',
    errorCode: 'OTP_RATE_LIMITED',
  });

  const challengeId = randomUUID();
  const otp = createRegistrationOtp();
  const passwordHash = await hashPassword(req.body.password);
  await pool.execute(
    `INSERT INTO school_registration_challenges
      (id, school_name, admin_name, admin_username, whatsapp_phone, password_hash,
       otp_hash, expires_at, request_ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() + INTERVAL 5 MINUTE, ?)`,
    [challengeId, schoolName, username, username, phone, passwordHash,
      hashRegistrationOtp(challengeId, otp, config.jwtSecret), ipHash],
  );

  let delivery;
  try {
    delivery = await sendWhatsappMessage(
      gateway.endpoint_url,
      decryptGatewayToken(gateway),
      phone,
      `Kode verifikasi Ruang Hadir: ${otp}. Berlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
    );
  } catch (error) {
    await pool.execute(
      'UPDATE school_registration_challenges SET attempt_count = 5 WHERE id = ?',
      [challengeId],
    );
    throw error;
  }
  res.status(202).json({
    challenge_id: challengeId,
    expires_in_seconds: 300,
    delivery_status: delivery.deliveryConfirmed ? 'delivered' : 'accepted',
    message: `OTP berhasil dikirim ke WhatsApp nomor ${phone}. Periksa pesan masuk di WhatsApp.`,
  });
}));

router.put('/employees/:id/schedule', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  const employeeId = req.params.id;
  if (!UUID.test(employeeId)) throw fail(400, 'ID pegawai tidak valid.', 'VALIDATION_ERROR');
  const overrides = req.body?.overrides;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  if (!Array.isArray(overrides) || overrides.length > 7 ||
      overrides.some((item) => !item || typeof item !== 'object' ||
        !Number.isInteger(item.weekday) || item.weekday < 0 || item.weekday > 6 ||
        (item.check_in_deadline != null &&
          (typeof item.check_in_deadline !== 'string' || !timePattern.test(item.check_in_deadline))) ||
        (item.check_out_start != null &&
          (typeof item.check_out_start !== 'string' || !timePattern.test(item.check_out_start))) ||
        (item.check_in_deadline == null && item.check_out_start == null)) ||
      new Set(overrides.map((item) => item.weekday)).size !== overrides.length) {
    throw fail(400, 'Jadwal khusus pegawai tidak valid.', 'VALIDATION_ERROR');
  }
  const [[employee]] = await pool.execute(
    'SELECT id FROM employees WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, employeeId],
  );
  if (!employee) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
  await inTransaction(async (connection) => {
    await connection.execute(
      'DELETE FROM employee_operational_overrides WHERE sekolah_id = ? AND employee_id = ?',
      [req.schoolUser.sekolah_id, employeeId],
    );
    for (const item of overrides) {
      await connection.execute(
        `INSERT INTO employee_operational_overrides
          (sekolah_id, employee_id, weekday, check_in_deadline, check_out_start)
         VALUES (?, ?, ?, ?, ?)`,
        [req.schoolUser.sekolah_id, employeeId, item.weekday,
          item.check_in_deadline ?? null, item.check_out_start ?? null],
      );
    }
  });
  res.json({ employee_id: employeeId, overrides });
}));

router.put('/users/:id/schedule', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  const userId = req.params.id;
  if (!/^[1-9]\d*$/.test(userId)) {
    throw fail(400, 'ID pegawai tidak valid.', 'VALIDATION_ERROR');
  }
  const overrides = req.body?.overrides;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  if (!Array.isArray(overrides) || overrides.length > 7 ||
      overrides.some((item) => !item || typeof item !== 'object' ||
        !Number.isInteger(item.weekday) ||
        item.weekday < 0 || item.weekday > 6 ||
        (item.check_in_deadline != null &&
          (typeof item.check_in_deadline !== 'string' || !timePattern.test(item.check_in_deadline))) ||
        (item.check_out_start != null &&
          (typeof item.check_out_start !== 'string' || !timePattern.test(item.check_out_start))) ||
        (item.check_in_deadline == null && item.check_out_start == null)) ||
      new Set(overrides.map((item) => item.weekday)).size !== overrides.length) {
    throw fail(400, 'Jadwal khusus pegawai tidak valid.', 'VALIDATION_ERROR');
  }
  const classScope = req.schoolUser.classroom_id === null ? '' : ' AND u.classroom_id = ?';
  const [[employee]] = await pool.execute(
    `SELECT u.id, r.role_key FROM users u
       JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE u.sekolah_id = ? AND u.id = ?${classScope}`,
    [req.schoolUser.sekolah_id, userId,
      ...(req.schoolUser.classroom_id === null ? [] : [req.schoolUser.classroom_id])],
  );
  if (!employee || employee.role_key === 'admin-sekolah') {
    throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
  }
  await inTransaction(async (connection) => {
    await connection.execute(
      'DELETE FROM staff_operational_overrides WHERE sekolah_id = ? AND user_id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    for (const item of overrides) {
      await connection.execute(
        `INSERT INTO staff_operational_overrides
          (sekolah_id, user_id, weekday, check_in_deadline, check_out_start)
         VALUES (?, ?, ?, ?, ?)`,
        [req.schoolUser.sekolah_id, userId, item.weekday,
          item.check_in_deadline ?? null, item.check_out_start ?? null],
      );
    }
  });
  res.json({ user_id: userId, overrides });
}));

router.post('/auth/register/verify', asyncRoute(async (req, res) => {
  requireFields(req.body, ['challenge_id', 'otp']);
  if (typeof req.body.challenge_id !== 'string' || !UUID.test(req.body.challenge_id) ||
      typeof req.body.otp !== 'string' || !/^\d{6}$/.test(req.body.otp)) {
    throw fail(400, 'ID pendaftaran atau OTP tidak valid.', 'VALIDATION_ERROR');
  }
  const result = await inTransaction(async (connection) => {
    const [[challenge]] = await connection.execute(
      `SELECT id, school_name, admin_name, admin_username, whatsapp_phone, password_hash,
              otp_hash, expires_at > UTC_TIMESTAMP() AS otp_is_valid,
              attempt_count, verified_at
         FROM school_registration_challenges WHERE id = ? FOR UPDATE`,
      [req.body.challenge_id],
    );
    if (!challenge || challenge.verified_at ||
        !challenge.otp_is_valid ||
        Number(challenge.attempt_count) >= 5) {
      return { error: 'OTP tidak valid atau sudah kedaluwarsa.' };
    }
    if (!equalOtpHash(
      hashRegistrationOtp(challenge.id, req.body.otp, config.jwtSecret),
      challenge.otp_hash,
    )) {
      await connection.execute(
        'UPDATE school_registration_challenges SET attempt_count = attempt_count + 1 WHERE id = ?',
        [challenge.id],
      );
      return { error: 'OTP tidak valid atau sudah kedaluwarsa.' };
    }

    const [registeredUsers] = await connection.execute(
      'SELECT id FROM users WHERE whatsapp_phone = ? LIMIT 1',
      [challenge.whatsapp_phone],
    );
    const [[superAdmin]] = await connection.execute(
      'SELECT id FROM super_admins WHERE whatsapp_phone = ? AND is_active = TRUE LIMIT 1',
      [challenge.whatsapp_phone],
    );
    if (registeredUsers.length || superAdmin) {
      return {
        conflict: 'Nomor WhatsApp sudah terdaftar pada akun sekolah lain. Gunakan nomor WhatsApp yang belum digunakan.',
      };
    }

    const schoolCode = await generateUniqueSchoolCode({
      isTaken: async (code) => {
        const [rows] = await connection.execute(
          'SELECT 1 FROM schools WHERE school_code = ? LIMIT 1',
          [code],
        );
        return rows.length > 0;
      },
    });
    const schoolId = await provisionSchool(connection, {
      slug: registrationSlug(challenge.school_name, schoolCode),
      schoolCode,
      name: challenge.school_name,
      adminUsername: challenge.admin_username ?? challenge.whatsapp_phone,
      adminName: challenge.admin_name,
      adminPhone: challenge.whatsapp_phone,
      passwordHash: challenge.password_hash,
    });
    await connection.execute(
      'UPDATE school_registration_challenges SET verified_at = UTC_TIMESTAMP() WHERE id = ?',
      [challenge.id],
    );
    return {
      school: { id: schoolId, name: challenge.school_name, school_code: schoolCode },
      admin_username: challenge.admin_username ?? challenge.whatsapp_phone,
    };
  });
  if (result.conflict) {
    throw fail(409, result.conflict, 'PHONE_ALREADY_REGISTERED');
  }
  if (result.error) throw fail(400, result.error, 'INVALID_OTP');
  res.status(201).json({
    ...result,
    message: 'Pendaftaran berhasil. Simpan kode sekolah dan gunakan username yang Anda daftarkan.',
  });
}));

router.post('/auth/password-reset/start', asyncRoute(async (req, res) => {
  requireFields(req.body, ['school_code', 'whatsapp_phone']);
  if (typeof req.body.school_code !== 'string' || !/^\d{4}$/.test(req.body.school_code)) {
    throw fail(400, 'Kode sekolah tidak valid.', 'VALIDATION_ERROR');
  }
  const phone = normalizeWhatsappPhone(req.body.whatsapp_phone);
  if (!phone) throw fail(400, 'Nomor WhatsApp tidak valid.', 'VALIDATION_ERROR');

  const [[gateway]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, token_iv, token_auth_tag, is_enabled
       FROM whatsapp_gateway_config WHERE id = 1`,
  );
  if (!gateway?.is_enabled || !gateway.endpoint_url || !gateway.token_ciphertext) {
    throw fail(503, 'Reset kata sandi belum tersedia karena gateway WhatsApp belum diaktifkan.', 'RESET_UNAVAILABLE');
  }

  const ipHash = hashRegistrationIp(req.ip ?? req.socket.remoteAddress ?? 'unknown', config.jwtSecret);
  await pool.execute(
    'DELETE FROM school_password_reset_challenges WHERE created_at < UTC_TIMESTAMP() - INTERVAL 1 DAY',
  );
  await enforceOtpRequestLimit({
    challengeTable: 'school_password_reset_challenges',
    phone,
    ipHash,
    message: 'Batas permintaan reset tercapai.',
    errorCode: 'RESET_RATE_LIMITED',
  });

  const [[school]] = await pool.execute(
    `SELECT id FROM schools
      WHERE school_code = ? AND is_active = TRUE AND subscription_status <> 'suspend'
      LIMIT 1`,
    [req.body.school_code],
  );
  if (!school) {
    throw fail(404, 'Kode sekolah tidak valid atau sekolah tidak aktif.', 'SCHOOL_NOT_FOUND');
  }
  const [accounts] = await pool.execute(
    `SELECT id, sekolah_id FROM users
      WHERE sekolah_id = ? AND whatsapp_phone = ? AND is_active = TRUE
      LIMIT 1`,
    [school.id, phone],
  );
  const account = accounts[0];
  if (!account) {
    throw fail(404, 'Nomor WhatsApp tidak terdaftar pada sekolah aktif.', 'ACCOUNT_PHONE_NOT_FOUND');
  }
  const challengeId = randomUUID();
  const otp = createRegistrationOtp();
  await pool.execute(
    `INSERT INTO school_password_reset_challenges
      (id, school_code, sekolah_id, user_id, whatsapp_phone, otp_hash, expires_at, request_ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() + INTERVAL 5 MINUTE, ?)`,
    [challengeId, req.body.school_code, account.sekolah_id, account.id,
      phone, hashRegistrationOtp(challengeId, otp, config.jwtSecret), ipHash],
  );

  try {
    await sendWhatsappMessage(
      gateway.endpoint_url,
      decryptGatewayToken(gateway),
      phone,
      `Kode reset kata sandi Ruang Hadir: ${otp}. Berlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
    );
  } catch (error) {
    await pool.execute(
      'UPDATE school_password_reset_challenges SET attempt_count = 5 WHERE id = ?',
      [challengeId],
    );
    throw error;
  }

  res.status(202).json({
    challenge_id: challengeId,
    expires_in_seconds: 300,
    message: `Kode OTP sudah dikirim ke WhatsApp nomor ${phone}.`,
  });
}));

router.post('/auth/password-reset/verify', asyncRoute(async (req, res) => {
  requireFields(req.body, ['challenge_id', 'otp', 'password']);
  if (typeof req.body.challenge_id !== 'string' || !UUID.test(req.body.challenge_id) ||
      typeof req.body.otp !== 'string' || !/^\d{6}$/.test(req.body.otp)) {
    throw fail(400, 'ID permintaan atau OTP tidak valid.', 'VALIDATION_ERROR');
  }
  if (!validateRegistrationPassword(req.body.password)) {
    throw fail(400, 'Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.', 'VALIDATION_ERROR');
  }

  const result = await inTransaction(async (connection) => {
    const [[challenge]] = await connection.execute(
      `SELECT id, sekolah_id, user_id, otp_hash,
              expires_at > UTC_TIMESTAMP() AS otp_is_valid,
              attempt_count, completed_at
         FROM school_password_reset_challenges WHERE id = ? FOR UPDATE`,
      [req.body.challenge_id],
    );
    if (!challenge || challenge.completed_at ||
        !challenge.otp_is_valid ||
        Number(challenge.attempt_count) >= 5) {
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }
    if (!equalOtpHash(
      hashRegistrationOtp(challenge.id, req.body.otp, config.jwtSecret),
      challenge.otp_hash,
    )) {
      await connection.execute(
        'UPDATE school_password_reset_challenges SET attempt_count = attempt_count + 1 WHERE id = ?',
        [challenge.id],
      );
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }
    if (!challenge.user_id || !challenge.sekolah_id) {
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }

    const passwordHash = await hashPassword(req.body.password);
    const [update] = await connection.execute(
      `UPDATE users SET password_hash = ?, auth_version = auth_version + 1
        WHERE id = ? AND sekolah_id = ? AND is_active = TRUE`,
      [passwordHash, challenge.user_id, challenge.sekolah_id],
    );
    if (update.affectedRows !== 1) {
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }
    await connection.execute(
      `UPDATE school_password_reset_challenges
          SET completed_at = UTC_TIMESTAMP()
        WHERE user_id = ? AND completed_at IS NULL`,
      [challenge.user_id],
    );
    return { success: true };
  });
  if (result.error) throw fail(400, result.error, 'INVALID_OTP');
  res.json({ message: 'Kata sandi berhasil direset. Silakan masuk dengan kata sandi baru.' });
}));

router.post('/auth/impersonate/redeem', asyncRoute(async (req, res) => {
  requireFields(req.body, ['exchange_code']);
  if (typeof req.body.exchange_code !== 'string') {
    throw fail(400, 'Kode login tenant tidak valid.', 'INVALID_IMPERSONATION_CODE');
  }

  let claims;
  try {
    claims = verifyToken(req.body.exchange_code);
  } catch {
    throw fail(401, 'Kode login tenant tidak valid atau sudah kedaluwarsa.', 'INVALID_IMPERSONATION_CODE');
  }
  if (claims.kind !== 'tenant_impersonation' ||
      !/^[1-9]\d*$/.test(String(claims.sub)) ||
      !/^[1-9]\d*$/.test(String(claims.schoolId)) ||
      !/^[1-9]\d*$/.test(String(claims.superAdminId))) {
    throw fail(401, 'Kode login tenant tidak valid.', 'INVALID_IMPERSONATION_CODE');
  }

  const [[superAdmin]] = await pool.execute(
    'SELECT id FROM super_admins WHERE id = ? AND is_active = TRUE',
    [claims.superAdminId],
  );
  if (!superAdmin) {
    throw fail(401, 'Sesi Super Admin tidak lagi aktif.', 'UNAUTHENTICATED');
  }

  const [rows] = await pool.execute(
    `SELECT u.id, u.sekolah_id, u.username, u.display_name, u.whatsapp_phone,
            u.profile_photo_data, u.auth_version, u.is_active,
            s.school_code, s.name AS school_name, s.timezone,
            s.subscription_status, s.subscription_expires_at,
            r.role_name, r.role_key, r.permissions
       FROM schools s JOIN users u ON u.sekolah_id = s.id
       JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE s.id = ? AND s.school_code = ? AND s.is_active = TRUE
        AND u.id = ? AND u.is_active = TRUE
        AND r.role_key = 'admin-sekolah'
      LIMIT 1`,
    [claims.schoolId, claims.schoolCode, claims.sub],
  );
  const user = rows[0];
  if (!user || Number(user.auth_version ?? 0) !== Number(claims.adminAuthVersion ?? -1)) {
    throw fail(401, 'Akun tenant tidak lagi aktif atau sesi tidak valid.', 'UNAUTHENTICATED');
  }

  res.json({
    access_token: signToken({
      kind: 'school_user',
      sub: String(user.id),
      schoolId: String(user.sekolah_id),
      schoolCode: user.school_code,
      authVersion: Number(user.auth_version ?? 0),
      impersonatedBySuperAdminId: claims.superAdminId,
    }, config.schoolJwtTtl),
    token_type: 'Bearer',
    expires_in: config.schoolJwtTtl,
  });
}));

router.post('/auth/login', asyncRoute(async (req, res) => {
  requireFields(req.body, ['school_code', 'username', 'password']);
  if (typeof req.body.school_code !== 'string' || !/^\d{4}$/.test(req.body.school_code)) {
    throw fail(401, 'Kode sekolah, username, atau password tidak benar.', 'INVALID_CREDENTIALS');
  }
  const [rows] = await pool.execute(
    `SELECT u.id, u.sekolah_id, u.username, u.display_name, u.whatsapp_phone, u.profile_photo_data,
            u.password_hash, u.auth_version,
            u.is_active, s.school_code, s.name AS school_name, s.timezone,
            s.subscription_status, s.subscription_expires_at, r.role_name, r.role_key
       FROM schools s JOIN users u ON u.sekolah_id = s.id
       JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE s.school_code = ? AND u.username = ? AND s.is_active = TRUE
        AND s.subscription_status <> 'suspend'`,
    [req.body.school_code, req.body.username],
  );
  const user = rows[0];
  const valid = await verifyPassword(req.body.password, user?.password_hash);
  if (!user || !user.is_active || !valid) {
    throw fail(401, 'Kode sekolah, username, atau password tidak benar.', 'INVALID_CREDENTIALS');
  }
  res.json({
    access_token: signToken({
      kind: 'school_user',
      sub: String(user.id),
      schoolId: String(user.sekolah_id),
      schoolCode: user.school_code,
      authVersion: Number(user.auth_version ?? 0),
    }, config.schoolJwtTtl),
    token_type: 'Bearer',
    expires_in: config.schoolJwtTtl,
    user: {
      id: String(user.id), username: user.username, display_name: user.display_name,
      role_name: user.role_name, profile_photo_data: user.profile_photo_data ?? null,
    },
    school: {
      id: String(user.sekolah_id), school_code: user.school_code,
      name: user.school_name, timezone: user.timezone,
      subscription_status: user.subscription_status,
    },
  });
}));

router.get('/auth/me', requireSchoolUser, asyncRoute(async (req, res) => {
  const user = req.schoolUser;
  const [[profile]] = await pool.execute(
    'SELECT profile_photo_data FROM users WHERE sekolah_id = ? AND id = ?',
    [user.sekolah_id, user.id],
  );
  res.json({
    user: {
      id: String(user.id), username: user.username, display_name: user.display_name,
      role_id: String(user.role_id), role_name: user.role_name,
      classroom_id: user.classroom_id, whatsapp_phone: user.whatsapp_phone ?? null,
      profile_photo_data: profile?.profile_photo_data ?? null,
      permissions: user.permissions,
      role_key: user.role_key,
      subscription_expired: user.subscription_expired,
    },
    school: {
      id: user.sekolah_id, school_code: user.school_code,
      name: user.school_name, timezone: user.timezone,
      subscription_status: user.subscription_status,
      subscription_expired: user.subscription_expired,
    },
  });
}));

router.patch('/profile', requireSchoolUser, asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body : {};
  const allowedFields = new Set(['display_name', 'username', 'whatsapp_phone', 'profile_photo_data']);
  if (!['display_name', 'username', 'whatsapp_phone'].every((field) => Object.hasOwn(body, field)) ||
      Object.keys(body).some((field) => !allowedFields.has(field))) {
    throw fail(400, 'Lengkapi nama, username, dan nomor WA profil.', 'VALIDATION_ERROR');
  }
  const displayName = string(body.display_name, 'Nama', 150);
  const username = string(body.username, 'Username', 80);
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    throw fail(400, 'Username hanya boleh berisi huruf, angka, titik, garis bawah, dan tanda hubung.', 'VALIDATION_ERROR');
  }
  const whatsappPhone = optionalWhatsappPhone(body.whatsapp_phone);
  const profilePhotoData = Object.hasOwn(body, 'profile_photo_data')
    ? parseProfilePhoto(body.profile_photo_data)
    : undefined;
  const [usernameMatches] = await pool.execute(
    'SELECT id FROM users WHERE sekolah_id = ? AND LOWER(username) = LOWER(?) AND id <> ? LIMIT 1',
    [req.schoolUser.sekolah_id, username, req.schoolUser.id],
  );
  if (usernameMatches.length) throw fail(409, 'Username sudah digunakan oleh pengguna lain.', 'CONFLICT');
  if (whatsappPhone) {
    const [phoneMatches] = await pool.execute(
      'SELECT id FROM users WHERE sekolah_id = ? AND whatsapp_phone = ? AND id <> ? LIMIT 1',
      [req.schoolUser.sekolah_id, whatsappPhone, req.schoolUser.id],
    );
    if (phoneMatches.length) throw fail(409, 'Nomor WA sudah digunakan oleh pengguna lain.', 'CONFLICT');
  }
  const updates = ['display_name = ?', 'username = ?', 'whatsapp_phone = ?'];
  const values = [displayName, username, whatsappPhone];
  if (profilePhotoData !== undefined) {
    updates.push('profile_photo_data = ?');
    values.push(profilePhotoData);
  }
  await pool.execute(
    `UPDATE users SET ${updates.join(', ')} WHERE sekolah_id = ? AND id = ?`,
    [...values, req.schoolUser.sekolah_id, req.schoolUser.id],
  );
  res.json({
    user: {
      id: String(req.schoolUser.id),
      display_name: displayName,
      username,
      whatsapp_phone: whatsappPhone,
      ...(profilePhotoData === undefined ? {} : { profile_photo_data: profilePhotoData }),
    },
  });
}));

router.post('/profile/password', requireSchoolUser, asyncRoute(async (req, res) => {
  requireFields(req.body, ['current_password', 'new_password']);
  if (typeof req.body.current_password !== 'string' || req.body.current_password.length > 1024) {
    throw fail(400, 'Password lama tidak valid.', 'VALIDATION_ERROR');
  }
  if (!validateRegistrationPassword(req.body.new_password)) {
    throw fail(400, 'Password baru minimal 8 karakter serta harus memiliki huruf besar, angka, dan simbol.', 'VALIDATION_ERROR');
  }
  const [[user]] = await pool.execute(
    'SELECT password_hash, auth_version FROM users WHERE sekolah_id = ? AND id = ? AND is_active = TRUE',
    [req.schoolUser.sekolah_id, req.schoolUser.id],
  );
  if (!user || !await verifyPassword(req.body.current_password, user.password_hash)) {
    throw fail(400, 'Password lama tidak sesuai.', 'INVALID_CURRENT_PASSWORD');
  }
  if (await verifyPassword(req.body.new_password, user.password_hash)) {
    throw fail(400, 'Password baru harus berbeda dari password lama.', 'PASSWORD_UNCHANGED');
  }
  const passwordHash = await hashPassword(req.body.new_password);
  await pool.execute(
    `UPDATE users SET password_hash = ?, auth_version = auth_version + 1
      WHERE sekolah_id = ? AND id = ?`,
    [passwordHash, req.schoolUser.sekolah_id, req.schoolUser.id],
  );
  const [[updated]] = await pool.execute(
    'SELECT auth_version FROM users WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, req.schoolUser.id],
  );
  const authVersion = Number(updated.auth_version);
  res.json({
    access_token: signToken({
      kind: 'school_user',
      sub: String(req.schoolUser.id),
      schoolId: String(req.schoolUser.sekolah_id),
      schoolCode: req.schoolUser.school_code,
      authVersion,
    }, config.schoolJwtTtl),
    message: 'Password berhasil diperbarui.',
  });
}));

router.get('/roles', requireSchoolUser, requirePermission('school.roles.view'), asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT id, role_key, role_name, permissions, is_system
       FROM roles WHERE sekolah_id = ? ORDER BY id`,
    [req.schoolUser.sekolah_id],
  );
  res.json({ roles: rows.map((row) => ({ ...row, permissions: parseJson(row.permissions) })) });
}));

router.post('/roles', requireSchoolUser, requirePermission('school.roles.edit'), asyncRoute(async (req, res) => {
  requireFields(req.body, ['role_key', 'role_name', 'permissions']);
  const roleKey = string(req.body.role_key, 'role_key', 80).toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(roleKey) || DEFAULT_ROLES.includes(roleKey)) {
    throw fail(400, 'role_key tidak valid atau telah dicadangkan.', 'VALIDATION_ERROR');
  }
  const permissions = validatePermissions(req.body.permissions, req.schoolUser.permissions);
  const [result] = await pool.execute(
    `INSERT INTO roles (sekolah_id, role_key, role_name, permissions, is_system)
     VALUES (?, ?, ?, ?, FALSE)`,
    [req.schoolUser.sekolah_id, roleKey, string(req.body.role_name, 'role_name', 100),
      JSON.stringify(permissions)],
  );
  res.status(201).json({
    role: { id: String(result.insertId), role_key: roleKey, role_name: req.body.role_name.trim(), permissions },
  });
}));

const updateRole = asyncRoute(async (req, res) => {
  const roleId = req.params.id ?? req.body?.role_id;
  if (!/^[1-9]\d*$/.test(String(roleId ?? ''))) throw fail(400, 'role_id wajib diisi.', 'VALIDATION_ERROR');
  const fields = Object.keys(req.body ?? {});
  if (!fields.length || fields.some((key) => !['role_id', 'role_name', 'permissions'].includes(key)) ||
      fields.every((key) => key === 'role_id')) {
    throw fail(400, 'Field perubahan role tidak valid.', 'VALIDATION_ERROR');
  }
  const [found] = await pool.execute(
    'SELECT id, role_key, is_system FROM roles WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, roleId],
  );
  if (!found.length) throw fail(404, 'Role tidak ditemukan.', 'NOT_FOUND');
  if (found[0].is_system && req.body.role_name !== undefined) {
    throw fail(403, 'Nama role sistem tidak dapat diubah.', 'FORBIDDEN');
  }
  const updates = [];
  const values = [];
  if (req.body.role_name !== undefined) {
    updates.push('role_name = ?');
    values.push(string(req.body.role_name, 'role_name', 100));
  }
  if (req.body.permissions !== undefined) {
    updates.push('permissions = ?');
    values.push(JSON.stringify(validatePermissions(req.body.permissions, req.schoolUser.permissions)));
  }
  await pool.execute(
    `UPDATE roles SET ${updates.join(', ')} WHERE sekolah_id = ? AND id = ?`,
    [...values, req.schoolUser.sekolah_id, roleId],
  );
  const [[role]] = await pool.execute(
    'SELECT id, role_key, role_name, permissions, is_system FROM roles WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, roleId],
  );
  role.permissions = parseJson(role.permissions);
  res.json({ role });
});
router.patch('/roles/:id', requireSchoolUser, requirePermission('school.roles.edit'), updateRole);
router.patch('/roles', requireSchoolUser, requirePermission('school.roles.edit'), updateRole);

router.get('/trash', requireSchoolUser, requirePermission('settings.operational.view'), asyncRoute(async (req, res) => {
  const now = new Date().toISOString().replace('T', ' ').replace('Z', '');
  await pool.execute(
    'DELETE FROM school_trash WHERE sekolah_id = ? AND expires_at <= ?',
    [req.schoolUser.sekolah_id, now],
  );
  const [rows] = await pool.execute(
    `SELECT id, item_type, summary, actor_name, deleted_at, expires_at
       FROM school_trash WHERE sekolah_id = ? ORDER BY deleted_at DESC, id DESC`,
    [req.schoolUser.sekolah_id],
  );
  res.json({
    items: rows.map((row) => ({
      ...row,
      remaining_days: Math.max(0, Math.ceil(
        (trashDate(row.expires_at).getTime() - Date.now()) /
        (24 * 60 * 60 * 1000),
      )),
    })),
  });
}));

router.post('/trash/:id/restore', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const trashId = req.params.id;
    if (!UUID.test(trashId)) throw fail(400, 'ID kotak sampah tidak valid.', 'VALIDATION_ERROR');
    await inTransaction(async (connection) => {
      const [[entry]] = await connection.execute(
        'SELECT * FROM school_trash WHERE sekolah_id = ? AND id = ?',
        [req.schoolUser.sekolah_id, trashId],
      );
      if (!entry) throw fail(404, 'Item kotak sampah tidak ditemukan atau sudah kedaluwarsa.', 'NOT_FOUND');
      const expiresAt = trashDate(entry.expires_at);
      if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
        throw fail(410, 'Masa pemulihan item ini telah berakhir.', 'TRASH_ITEM_EXPIRED');
      }
      await restoreTrashEntry(connection, req.schoolUser.sekolah_id, entry);
      await connection.execute('DELETE FROM school_trash WHERE sekolah_id = ? AND id = ?', [
        req.schoolUser.sekolah_id, trashId,
      ]);
    });
    res.json({ message: 'Data berhasil dipulihkan.' });
  }));

router.delete('/trash/:id', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const trashId = req.params.id;
    if (!UUID.test(trashId)) throw fail(400, 'ID kotak sampah tidak valid.', 'VALIDATION_ERROR');
    const [result] = await pool.execute(
      'DELETE FROM school_trash WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, trashId],
    );
    if (!result.affectedRows) throw fail(404, 'Item kotak sampah tidak ditemukan.', 'NOT_FOUND');
    res.status(204).end();
  }));

router.delete('/users/:id', requireSchoolUser, requirePermission('school.users.delete'), asyncRoute(async (req, res) => {
  const userId = req.params.id;
  if (!/^[1-9]\d*$/.test(userId)) throw fail(400, 'user_id tidak valid.', 'VALIDATION_ERROR');
  if (String(req.schoolUser.id) === userId) {
    throw fail(409, 'Akun yang sedang digunakan tidak dapat dihapus.', 'CONFLICT');
  }
  const classScope = req.schoolUser.classroom_id === null ? '' : ' AND classroom_id = ?';
  const values = [req.schoolUser.sekolah_id, userId];
  if (req.schoolUser.classroom_id !== null) values.push(req.schoolUser.classroom_id);
  const [[target]] = await pool.execute(
    `SELECT * FROM users WHERE sekolah_id = ? AND id = ?${classScope}`,
    values,
  );
  if (!target) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
  const [[role]] = await pool.execute(
    'SELECT role_key FROM roles WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, target.role_id],
  );
  if (Number(target.is_active) && role?.role_key === 'admin-sekolah') {
    const [[remaining]] = await pool.execute(
      `SELECT COUNT(*) AS count
         FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
        WHERE u.sekolah_id = ? AND u.is_active = TRUE AND u.id <> ? AND r.role_key = 'admin-sekolah'`,
      [req.schoolUser.sekolah_id, userId],
    );
    if (Number(remaining.count) === 0) {
      throw fail(409, 'Sekolah harus memiliki minimal satu Admin Sekolah aktif.', 'CONFLICT');
    }
  }

  await inTransaction(async (connection) => {
    const [[employee]] = await connection.execute(
      'SELECT * FROM users WHERE sekolah_id = ? AND id = ? FOR UPDATE',
      [req.schoolUser.sekolah_id, userId],
    );
    if (!employee) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
    const [overrides] = await connection.execute(
      'SELECT sekolah_id, user_id, weekday, check_in_deadline, check_out_start FROM staff_operational_overrides WHERE sekolah_id = ? AND user_id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [employeeAttendance] = await connection.execute(
      'SELECT * FROM employee_attendance_logs WHERE sekolah_id = ? AND user_id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [attendanceExceptions] = await connection.execute(
      'SELECT id FROM attendance_exceptions WHERE sekolah_id = ? AND recorded_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [attendanceLogs] = await connection.execute(
      'SELECT id FROM attendance_logs WHERE sekolah_id = ? AND recorded_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [activityLogs] = await connection.execute(
      'SELECT id FROM activity_logs WHERE sekolah_id = ? AND actor_user_id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [schoolHolidays] = await connection.execute(
      'SELECT holiday_date FROM school_holidays WHERE sekolah_id = ? AND created_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    const [[operationalSettings]] = await connection.execute(
      'SELECT updated_by FROM operational_settings WHERE sekolah_id = ? AND updated_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );

    await archiveTrash(connection, req, 'user', employee.display_name || employee.username, {
      row: employee,
      staff_operational_overrides: overrides,
      employee_attendance_logs: employeeAttendance,
      attendance_exceptions: attendanceExceptions,
      attendance_log_ids: attendanceLogs.map((item) => item.id),
      activity_log_ids: activityLogs.map((item) => item.id),
      school_holiday_dates: schoolHolidays.map((item) =>
        item.holiday_date instanceof Date ? item.holiday_date.toISOString().slice(0, 10) : String(item.holiday_date).slice(0, 10)),
      operational_settings_updated_by: Boolean(operationalSettings),
    });

    await connection.execute(
      'UPDATE attendance_logs SET recorded_by = NULL WHERE sekolah_id = ? AND recorded_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    await connection.execute(
      'UPDATE activity_logs SET actor_user_id = NULL WHERE sekolah_id = ? AND actor_user_id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    await connection.execute(
      'UPDATE school_holidays SET created_by = NULL WHERE sekolah_id = ? AND created_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    await connection.execute(
      'UPDATE operational_settings SET updated_by = NULL WHERE sekolah_id = ? AND updated_by = ?',
      [req.schoolUser.sekolah_id, userId],
    );
    await connection.execute(
      'UPDATE attendance_exceptions SET recorded_by = ? WHERE sekolah_id = ? AND recorded_by = ?',
      [req.schoolUser.id, req.schoolUser.sekolah_id, userId],
    );
    await connection.execute(
      'DELETE FROM users WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, userId],
    );
  });
  res.status(204).end();
}));

router.delete('/roles/:id', requireSchoolUser, requirePermission('school.roles.delete'), asyncRoute(async (req, res) => {
  const roleId = req.params.id;
  if (!/^[1-9]\d*$/.test(roleId)) throw fail(400, 'role_id tidak valid.', 'VALIDATION_ERROR');
  const [[role]] = await pool.execute(
    'SELECT id, role_key FROM roles WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, roleId],
  );
  if (!role) throw fail(404, 'Role tidak ditemukan.', 'NOT_FOUND');
  if (!canDeleteSchoolRole(role.role_key)) {
    throw fail(403, 'Role Admin Sekolah tidak dapat dihapus.', 'FORBIDDEN');
  }
  const [users] = await pool.execute(
    'SELECT id FROM users WHERE sekolah_id = ? AND role_id = ? LIMIT 1',
    [req.schoolUser.sekolah_id, roleId],
  );
  if (users.length) throw fail(409, 'Pindahkan akun dari role ini sebelum menghapusnya.', 'CONFLICT');
  const [trashedEmployees] = await pool.execute(
    `SELECT id FROM school_trash
      WHERE sekolah_id = ? AND item_type IN ('employee', 'user')
        AND REPLACE(CAST(JSON_EXTRACT(snapshot_json, '$.row.role_id') AS CHAR), '\"', '') = ? LIMIT 1`,
    [req.schoolUser.sekolah_id, roleId],
  );
  if (trashedEmployees.length) {
    throw fail(409, 'Role masih diperlukan untuk memulihkan pegawai dari Kotak Sampah.', 'CONFLICT');
  }
  await inTransaction(async (connection) => {
    const [[snapshot]] = await connection.execute(
      'SELECT * FROM roles WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, roleId],
    );
    if (!snapshot) throw fail(404, 'Role tidak ditemukan.', 'NOT_FOUND');
    await archiveTrash(connection, req, 'role', snapshot.role_name, { row: snapshot });
    await connection.execute('DELETE FROM roles WHERE sekolah_id = ? AND id = ?', [
      req.schoolUser.sekolah_id, roleId,
    ]);
  });
  res.status(204).end();
}));

router.get('/users', requireSchoolUser, requirePermission('school.users.view'), asyncRoute(async (req, res) => {
  const scope = req.schoolUser.classroom_id === null ? { sql: '', params: [] }
    : { sql: ' AND u.classroom_id = ?', params: [req.schoolUser.classroom_id] };
  const [rows] = await pool.execute(
    `SELECT u.id, u.username, u.display_name, u.whatsapp_phone, u.qr_code, u.role_id, r.role_name, r.role_key,
            u.classroom_id, u.is_active, u.created_at
       FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE u.sekolah_id = ?${scope.sql} ORDER BY u.id`,
    [req.schoolUser.sekolah_id, ...scope.params],
  );
  res.json({ users: rows });
}));

router.get('/users/:id/profile-photo', requireSchoolUser,
  requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
    const userId = req.params.id;
    if (!/^[1-9]\d*$/.test(userId)) throw fail(400, 'user_id tidak valid.', 'VALIDATION_ERROR');
    const scope = req.schoolUser.classroom_id === null ? '' : ' AND classroom_id = ?';
    const values = [req.schoolUser.sekolah_id, userId];
    if (req.schoolUser.classroom_id !== null) values.push(req.schoolUser.classroom_id);
    const [[user]] = await pool.execute(
      `SELECT profile_photo_data FROM users
        WHERE sekolah_id = ? AND id = ?${scope}`,
      values,
    );
    if (!user) throw fail(404, 'Akun tidak ditemukan.', 'NOT_FOUND');
    res.json({ profile_photo_data: user.profile_photo_data ?? null });
  }));

router.get('/employees', requireSchoolUser,
  requireAnyPermission('school.users.view', 'school.users.edit'), asyncRoute(async (req, res) => {
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
  if (rosterState?.initialized) {
    const [employees] = await pool.execute(
      `SELECT e.id, e.name, e.position, e.phone, e.employee_code, e.qr_code, e.gender,
              r.is_active, e.created_at, e.updated_at
         FROM school_academic_year_roster r
         JOIN employees e ON e.id = r.person_id AND e.sekolah_id = r.sekolah_id
        WHERE r.sekolah_id = ? AND r.academic_year_id = ?
          AND r.person_type = 'employee'
        ORDER BY e.name, e.id`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId],
    );
    res.json({ employees });
    return;
  }
    const [employees] = await pool.execute(
      `SELECT id, name, position, phone, employee_code, qr_code, gender, is_active, created_at, updated_at
         FROM employees WHERE sekolah_id = ? ORDER BY name, id`,
      [req.schoolUser.sekolah_id],
    );
    res.json({ employees });
  }));

router.get('/employees/positions', requireSchoolUser,
  requireAnyPermission('school.users.view', 'school.users.edit'), asyncRoute(async (req, res) => {
    const [[catalogState]] = await pool.execute(
      'SELECT sekolah_id FROM employee_position_catalog_state WHERE sekolah_id = ?',
      [req.schoolUser.sekolah_id],
    );
    const [employees] = await pool.execute(
      'SELECT DISTINCT position FROM employees WHERE sekolah_id = ? ORDER BY position',
      [req.schoolUser.sekolah_id],
    );
    const names = new Set([
      ...(!catalogState ? ['Kepala Sekolah', 'Guru', 'TU'] : []),
      ...employees.map((employee) => String(employee.position ?? '').trim()).filter(Boolean),
    ]);
    for (const name of names) {
      await pool.execute(
        `INSERT INTO employee_positions (id, sekolah_id, name)
         SELECT ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM employee_positions
             WHERE sekolah_id = ? AND LOWER(name) = LOWER(?)
          )`,
        [randomUUID(), req.schoolUser.sekolah_id, name, req.schoolUser.sekolah_id, name],
      );
    }
    if (!catalogState) {
      await pool.execute(
        'INSERT INTO employee_position_catalog_state (sekolah_id) VALUES (?)',
        [req.schoolUser.sekolah_id],
      );
    }
    const [positions] = await pool.execute(
      'SELECT id, name FROM employee_positions WHERE sekolah_id = ? ORDER BY name, id',
      [req.schoolUser.sekolah_id],
    );
    res.json({ positions });
  }));

router.post('/employees/positions', requireSchoolUser,
  requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
    requireFields(req.body, ['name']);
    const name = string(req.body.name, 'Jabatan', 100);
    const [existing] = await pool.execute(
      'SELECT id FROM employee_positions WHERE sekolah_id = ? AND LOWER(name) = LOWER(?)',
      [req.schoolUser.sekolah_id, name],
    );
    if (existing.length) throw fail(409, 'Jabatan tersebut sudah terdaftar.', 'DUPLICATE_EMPLOYEE_POSITION');
    const id = randomUUID();
    await pool.execute(
      'INSERT INTO employee_positions (id, sekolah_id, name) VALUES (?, ?, ?)',
      [id, req.schoolUser.sekolah_id, name],
    );
    res.status(201).json({ position: { id, name } });
  }));

router.patch('/employees/positions/:id', requireSchoolUser,
  requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
    const { id } = req.params;
    if (!UUID.test(id)) throw fail(400, 'ID jabatan tidak valid.', 'VALIDATION_ERROR');
    requireFields(req.body, ['name']);
    const name = string(req.body.name, 'Jabatan', 100);
    const [[current]] = await pool.execute(
      'SELECT id, name FROM employee_positions WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, id],
    );
    if (!current) throw fail(404, 'Jabatan tidak ditemukan.', 'NOT_FOUND');
    const [duplicates] = await pool.execute(
      'SELECT id FROM employee_positions WHERE sekolah_id = ? AND id <> ? AND LOWER(name) = LOWER(?)',
      [req.schoolUser.sekolah_id, id, name],
    );
    if (duplicates.length) throw fail(409, 'Jabatan tersebut sudah terdaftar.', 'DUPLICATE_EMPLOYEE_POSITION');
    await inTransaction(async (connection) => {
      await connection.execute(
        'UPDATE employees SET position = ?, updated_at = CURRENT_TIMESTAMP WHERE sekolah_id = ? AND LOWER(position) = LOWER(?)',
        [name, req.schoolUser.sekolah_id, current.name],
      );
      await connection.execute(
        'UPDATE employee_positions SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE sekolah_id = ? AND id = ?',
        [name, req.schoolUser.sekolah_id, id],
      );
    });
    res.json({ position: { id, name } });
  }));

router.delete('/employees/positions/:id', requireSchoolUser,
  requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
    const { id } = req.params;
    if (!UUID.test(id)) throw fail(400, 'ID jabatan tidak valid.', 'VALIDATION_ERROR');
    const [[position]] = await pool.execute(
      'SELECT id, name FROM employee_positions WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, id],
    );
    if (!position) throw fail(404, 'Jabatan tidak ditemukan.', 'NOT_FOUND');
    const [employees] = await pool.execute(
      'SELECT COUNT(*) AS count FROM employees WHERE sekolah_id = ? AND LOWER(position) = LOWER(?)',
      [req.schoolUser.sekolah_id, position.name],
    );
    if (Number(employees[0]?.count) > 0) {
      throw fail(409, 'Jabatan masih digunakan pegawai. Ubah jabatan pegawai terlebih dahulu.', 'EMPLOYEE_POSITION_IN_USE');
    }
    await pool.execute(
      'DELETE FROM employee_positions WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, id],
    );
    res.json({ message: 'Jabatan berhasil dihapus.' });
  }));

router.post('/employees/photos', requireSchoolUser,
  requireAnyPermission('school.users.view', 'school.users.edit'), asyncRoute(async (req, res) => {
    const requestedIds = req.body?.ids;
    if (!Array.isArray(requestedIds) || requestedIds.length < 1 || requestedIds.length > 25 ||
        requestedIds.some((id) => !UUID.test(String(id)))) {
      throw fail(400, 'IDs foto harus berisi 1–25 pegawai yang valid.', 'VALIDATION_ERROR');
    }
    const ids = [...new Set(requestedIds.map(String))];
    const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
    const rosterJoin = rosterState?.initialized
      ? `JOIN school_academic_year_roster r
           ON r.sekolah_id = e.sekolah_id
          AND r.person_type = 'employee'
          AND r.person_id = e.id
          AND r.academic_year_id = ?`
      : '';
    const rosterParams = rosterState?.initialized ? [rosterState.academicYearId] : [];
    const [rows] = await pool.execute(
      `SELECT e.id, e.photo_data
         FROM employees e ${rosterJoin}
        WHERE e.sekolah_id = ? AND e.id IN (${ids.map(() => '?').join(', ')})`,
      [...rosterParams, req.schoolUser.sekolah_id, ...ids],
    );
    res.json({
      photos: rows.map((row) => ({ id: String(row.id), photo_data: row.photo_data ?? null })),
    });
  }));

router.post('/employees', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  requireFields(req.body, ['name', 'position']);
  const name = string(req.body.name, 'Nama pegawai', 150);
  const position = string(req.body.position, 'Jabatan', 100);
  const phone = req.body.phone == null || req.body.phone === '' ? null : string(req.body.phone, 'Nomor HP', 32);
  const employeeCode = req.body.employee_code == null || req.body.employee_code === ''
    ? null : string(req.body.employee_code, 'NIP/ID', 80);
  const qrCode = req.body.qr_code == null || req.body.qr_code === ''
    ? `EMP-${randomUUID().replace(/-/g, '')}` : scanCodeString(req.body.qr_code);
  const gender = req.body.gender == null || req.body.gender === '' ? null : req.body.gender;
  const photoData = optionalEmployeePhoto(req.body.photo_data);
  if (gender !== null && !['Laki-laki', 'Perempuan'].includes(gender)) {
    throw fail(400, 'Jenis kelamin tidak valid.', 'VALIDATION_ERROR');
  }
  const id = randomUUID();
  const employee = await inTransaction(async (connection) => {
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    await assertScanCodesAvailable(connection, req.schoolUser.sekolah_id, [qrCode]);
    await connection.execute(
      `INSERT INTO employees
        (id, sekolah_id, name, position, phone, employee_code, qr_code, gender, photo_data, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)`,
      [id, req.schoolUser.sekolah_id, name, position, phone, employeeCode, qrCode, gender, photoData],
    );
    await addActiveYearRosterMember(connection, req.schoolUser.sekolah_id, 'employee', id, null, true);
    const [[savedEmployee]] = await connection.execute(
      `SELECT id, name, position, phone, employee_code, qr_code, gender, photo_data, is_active, created_at, updated_at
         FROM employees WHERE sekolah_id = ? AND id = ?`,
      [req.schoolUser.sekolah_id, id],
    );
    return savedEmployee;
  });
  res.status(201).json({ employee });
}));

router.patch('/employees/:id', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  const employeeId = req.params.id;
  if (!UUID.test(employeeId)) throw fail(400, 'ID pegawai tidak valid.', 'VALIDATION_ERROR');
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
  const body = req.body ?? {};
  const employee = await inTransaction(async (connection) => {
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    const [[current]] = await connection.execute(
      'SELECT * FROM employees WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, employeeId],
    );
    if (!current) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
    let yearMember = null;
    if (rosterState?.initialized) {
      const [[member]] = await connection.execute(
        `SELECT is_active FROM school_academic_year_roster
          WHERE sekolah_id = ? AND academic_year_id = ?
            AND person_type = 'employee' AND person_id = ?`,
        [req.schoolUser.sekolah_id, rosterState.academicYearId, employeeId],
      );
      if (!member) throw fail(404, 'Pegawai tidak terdaftar pada tahun pelajaran aktif.', 'NOT_FOUND');
      yearMember = member;
    }
    const name = body.name === undefined ? current.name : string(body.name, 'Nama pegawai', 150);
    const position = body.position === undefined ? current.position : string(body.position, 'Jabatan', 100);
    const phone = body.phone === undefined ? current.phone
      : body.phone == null || body.phone === '' ? null : string(body.phone, 'Nomor HP', 32);
    const employeeCode = body.employee_code === undefined ? current.employee_code
      : body.employee_code == null || body.employee_code === '' ? null : string(body.employee_code, 'NIP/ID', 80);
    const qrCode = body.qr_code === undefined || body.qr_code == null || body.qr_code === ''
      ? String(current.qr_code).normalize('NFKC').trim() : scanCodeString(body.qr_code);
    await assertScanCodesAvailable(connection, req.schoolUser.sekolah_id, [qrCode], { employeeId });
    const gender = body.gender === undefined ? current.gender
      : body.gender == null || body.gender === '' ? null : body.gender;
    const photoData = body.photo_data === undefined
      ? current.photo_data ?? null
      : optionalEmployeePhoto(body.photo_data);
    const isActive = body.is_active === undefined
      ? (yearMember?.is_active ?? current.is_active)
      : body.is_active;
    if ((gender !== null && !['Laki-laki', 'Perempuan'].includes(gender)) ||
        ![true, false, 0, 1].includes(isActive)) {
      throw fail(400, 'Data pegawai tidak valid.', 'VALIDATION_ERROR');
    }
    await connection.execute(
      `UPDATE employees
          SET name = ?, position = ?, phone = ?, employee_code = ?, qr_code = ?, gender = ?, photo_data = ?,
              ${rosterState?.initialized ? '' : 'is_active = ?, '}updated_at = CURRENT_TIMESTAMP
        WHERE sekolah_id = ? AND id = ?`,
      [
        name, position, phone, employeeCode, qrCode, gender, photoData,
        ...(rosterState?.initialized ? [] : [Number(Boolean(isActive))]),
        req.schoolUser.sekolah_id, employeeId,
      ],
    );
    if (rosterState?.initialized) {
      await connection.execute(
        `UPDATE school_academic_year_roster SET is_active = ?
          WHERE sekolah_id = ? AND academic_year_id = ?
            AND person_type = 'employee' AND person_id = ?`,
        [Number(Boolean(isActive)), req.schoolUser.sekolah_id, rosterState.academicYearId, employeeId],
      );
      if (Boolean(isActive)) {
        await connection.execute(
          'UPDATE employees SET is_active = TRUE WHERE sekolah_id = ? AND id = ?',
          [req.schoolUser.sekolah_id, employeeId],
        );
      }
    }
    const [[savedEmployee]] = await connection.execute(
      `SELECT id, name, position, phone, employee_code, qr_code, gender, photo_data, is_active, created_at, updated_at
         FROM employees WHERE sekolah_id = ? AND id = ?`,
      [req.schoolUser.sekolah_id, employeeId],
    );
    if (rosterState?.initialized) savedEmployee.is_active = Number(Boolean(isActive));
    return savedEmployee;
  });
  res.json({ employee });
}));

router.delete('/employees/:id', requireSchoolUser, requirePermission('school.users.delete'), asyncRoute(async (req, res) => {
  const employeeId = req.params.id;
  if (!UUID.test(employeeId)) throw fail(400, 'ID pegawai tidak valid.', 'VALIDATION_ERROR');
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
  if (rosterState?.initialized) {
    const [result] = await pool.execute(
      `DELETE FROM school_academic_year_roster
        WHERE sekolah_id = ? AND academic_year_id = ?
          AND person_type = 'employee' AND person_id = ?`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId, employeeId],
    );
    if (!result.affectedRows) throw fail(404, 'Pegawai tidak terdaftar pada tahun pelajaran aktif.', 'NOT_FOUND');
    res.status(204).end();
    return;
  }
  await inTransaction(async (connection) => {
    const [[employee]] = await connection.execute(
      'SELECT * FROM employees WHERE sekolah_id = ? AND id = ? FOR UPDATE',
      [req.schoolUser.sekolah_id, employeeId],
    );
    if (!employee) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
    const [overrides] = await connection.execute(
      `SELECT sekolah_id, employee_id, weekday, check_in_deadline, check_out_start
         FROM employee_operational_overrides WHERE sekolah_id = ? AND employee_id = ?`,
      [req.schoolUser.sekolah_id, employeeId],
    );
    const [attendanceRecords] = await connection.execute(
      'SELECT * FROM employee_attendance_records WHERE sekolah_id = ? AND employee_id = ?',
      [req.schoolUser.sekolah_id, employeeId],
    );
    await archiveTrash(connection, req, 'employee_master', employee.name, {
      row: employee,
      employee_operational_overrides: overrides,
      employee_attendance_records: attendanceRecords,
    });
    await connection.execute(
      'DELETE FROM employees WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, employeeId],
    );
  });
  res.status(204).end();
}));

router.get('/scanner-employees', requireSchoolUser,
  requireAnyPermission('scanner.use', 'school.users.view'), asyncRoute(async (req, res) => {
    const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
    if (rosterState?.initialized) {
      const [rows] = await pool.execute(
        `SELECT e.id, e.name AS full_name, e.qr_code, r.is_active, e.position
           FROM school_academic_year_roster r
           JOIN employees e ON e.id = r.person_id AND e.sekolah_id = r.sekolah_id
          WHERE r.sekolah_id = ? AND r.academic_year_id = ?
             AND r.person_type = 'employee' AND r.is_active = TRUE
          ORDER BY e.name`,
        [req.schoolUser.sekolah_id, rosterState.academicYearId],
      );
      res.json({ employees: rows });
      return;
    }
    const [rows] = await pool.execute(
      `SELECT id, name AS full_name, qr_code, is_active, position
         FROM employees
        WHERE sekolah_id = ? AND is_active = TRUE
        ORDER BY name`,
      [req.schoolUser.sekolah_id],
    );
    res.json({ employees: rows });
  }));

router.post('/users', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  requireFields(req.body, ['role_id', 'username', 'display_name', 'password']);
  if (typeof req.body.password !== 'string' || req.body.password.length < 12 ||
      req.body.password.length > 1024) throw fail(400, 'Password wajib 12–1024 karakter.', 'VALIDATION_ERROR');
  const username = string(req.body.username, 'username', 80);
  if (!/^[A-Za-z0-9._-]+$/.test(username)) throw fail(400, 'username tidak valid.', 'VALIDATION_ERROR');
  const [usernameMatches] = await pool.execute(
    'SELECT id FROM users WHERE sekolah_id = ? AND LOWER(username) = LOWER(?) LIMIT 1',
    [req.schoolUser.sekolah_id, username],
  );
  if (usernameMatches.length) throw fail(409, 'Username sudah digunakan oleh pengguna lain.', 'CONFLICT');
  const [roles] = await pool.execute(
    'SELECT id, role_name, permissions FROM roles WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, req.body.role_id],
  );
  if (!roles.length) throw fail(400, 'Role tidak ditemukan.', 'VALIDATION_ERROR');
  const rolePermissions = normalizeSchoolPermissions(parseJson(roles[0].permissions));
  if (rolePermissions.some((permission) => !hasSchoolPermission(req.schoolUser.permissions, permission))) {
    throw fail(403, 'Tidak dapat menetapkan role dengan izin lebih tinggi.', 'FORBIDDEN');
  }
  const classroomId = req.body.classroom_id ?? null;
  if (req.schoolUser.classroom_id !== null) {
    if (classroomId === null) throw fail(403, 'Akun terbatas kelas wajib menetapkan kelasnya.', 'FORBIDDEN');
    scopedClassroom(req.schoolUser, classroomId);
  }
  if (classroomId !== null) {
    const [classes] = await pool.execute(
      'SELECT id FROM classrooms WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, classroomId],
    );
    if (!classes.length) throw fail(400, 'Kelas tidak ditemukan di sekolah ini.', 'VALIDATION_ERROR');
  }
  const displayName = string(req.body.display_name, 'display_name', 150);
  const profilePhotoData = parseProfilePhoto(req.body.profile_photo_data ?? null);
  const qrCode = req.body.qr_code == null || req.body.qr_code === ''
    ? `EMP-${randomUUID()}`
    : scanCodeString(req.body.qr_code, 'qr_code');
  const whatsappPhone = optionalWhatsappPhone(req.body.whatsapp_phone);
  const isActive = req.body.is_active === undefined ? true : req.body.is_active;
  if (typeof isActive !== 'boolean') throw fail(400, 'is_active harus boolean.', 'VALIDATION_ERROR');
  const hash = await hashPassword(req.body.password);
  const [result] = await inTransaction(async (connection) => {
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    await assertScanCodesAvailable(connection, req.schoolUser.sekolah_id, [qrCode]);
    return connection.execute(
      `INSERT INTO users
         (sekolah_id, role_id, classroom_id, username, display_name, whatsapp_phone, profile_photo_data,
          qr_code, password_hash, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.schoolUser.sekolah_id, req.body.role_id, classroomId, username,
        displayName, whatsappPhone, profilePhotoData, qrCode, hash, isActive],
    );
  });
  res.status(201).json({
    user: { id: String(result.insertId), username, display_name: displayName,
      whatsapp_phone: whatsappPhone, qr_code: qrCode, role_id: String(req.body.role_id),
      profile_photo_data: profilePhotoData,
      role_name: roles[0].role_name, classroom_id: classroomId == null ? null : String(classroomId),
      is_active: Number(isActive) },
  });
}));

router.patch('/users/:id', requireSchoolUser, requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
  const userId = req.params.id;
  if (!/^[1-9]\d*$/.test(userId)) throw fail(400, 'user_id tidak valid.', 'VALIDATION_ERROR');
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const entries = Object.entries(body);
  const allowedFields = new Set([
    'username', 'display_name', 'whatsapp_phone', 'profile_photo_data',
    'qr_code', 'role_id', 'is_active',
  ]);
  if (!entries.length || entries.some(([key]) => !allowedFields.has(key))) {
    throw fail(400, 'Data pengguna tidak valid.', 'VALIDATION_ERROR');
  }

  const classScope = req.schoolUser.classroom_id === null ? '' : ' AND u.classroom_id = ?';
  const values = [req.schoolUser.sekolah_id, userId];
  if (req.schoolUser.classroom_id !== null) values.push(req.schoolUser.classroom_id);
  const [[target]] = await pool.execute(
    `SELECT u.id, u.role_id, u.is_active, r.role_key
       FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE u.sekolah_id = ? AND u.id = ?${classScope}`,
    values,
  );
  if (!target) throw fail(404, 'Akun tidak ditemukan.', 'NOT_FOUND');

  const updates = [];
  const updateValues = [];
  let nextRoleKey = target.role_key;
  let roleChanged = false;
  let statusChanged = false;
  if (Object.hasOwn(body, 'username')) {
    const username = string(body.username, 'username', 80);
    if (!/^[A-Za-z0-9._-]+$/.test(username)) throw fail(400, 'username tidak valid.', 'VALIDATION_ERROR');
    const [usernameMatches] = await pool.execute(
      'SELECT id FROM users WHERE sekolah_id = ? AND LOWER(username) = LOWER(?) AND id <> ? LIMIT 1',
      [req.schoolUser.sekolah_id, username, userId],
    );
    if (usernameMatches.length) throw fail(409, 'Username sudah digunakan oleh pengguna lain.', 'CONFLICT');
    updates.push('username = ?');
    updateValues.push(username);
  }
  if (Object.hasOwn(body, 'display_name')) {
    updates.push('display_name = ?');
    updateValues.push(string(body.display_name, 'display_name', 150));
  }
  if (Object.hasOwn(body, 'whatsapp_phone')) {
    updates.push('whatsapp_phone = ?');
    updateValues.push(optionalWhatsappPhone(body.whatsapp_phone));
  }
  if (Object.hasOwn(body, 'profile_photo_data')) {
    updates.push('profile_photo_data = ?');
    updateValues.push(parseProfilePhoto(body.profile_photo_data));
  }
  let scanCodeToCheck = null;
  if (Object.hasOwn(body, 'qr_code')) {
    const qrCode = body.qr_code == null || body.qr_code === ''
      ? null
      : scanCodeString(body.qr_code, 'qr_code');
    scanCodeToCheck = qrCode;
    updates.push('qr_code = ?');
    updateValues.push(qrCode);
  }
  if (Object.hasOwn(body, 'role_id')) {
    const roleId = String(body.role_id);
    if (!/^[1-9]\d*$/.test(roleId)) throw fail(400, 'role_id tidak valid.', 'VALIDATION_ERROR');
    const [[role]] = await pool.execute(
      'SELECT id, role_key, permissions FROM roles WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, roleId],
    );
    if (!role) throw fail(400, 'Role tidak ditemukan.', 'VALIDATION_ERROR');
    const rolePermissions = normalizeSchoolPermissions(parseJson(role.permissions));
    if (rolePermissions.some((permission) => !hasSchoolPermission(req.schoolUser.permissions, permission))) {
      throw fail(403, 'Tidak dapat menetapkan role dengan izin lebih tinggi.', 'FORBIDDEN');
    }
    roleChanged = String(target.role_id) !== roleId;
    nextRoleKey = role.role_key;
    updates.push('role_id = ?');
    updateValues.push(roleId);
  }
  if (Object.hasOwn(body, 'is_active')) {
    if (typeof body.is_active !== 'boolean') throw fail(400, 'is_active harus boolean.', 'VALIDATION_ERROR');
    statusChanged = Boolean(Number(target.is_active)) !== body.is_active;
    updates.push('is_active = ?');
    updateValues.push(body.is_active);
  }
  if (String(req.schoolUser.id) === userId &&
      ((Object.hasOwn(body, 'is_active') && body.is_active === false) || roleChanged)) {
    throw fail(409, 'Akun yang sedang digunakan tidak dapat dinonaktifkan atau mengganti role.', 'CONFLICT');
  }
  if (Boolean(Number(target.is_active)) && target.role_key === 'admin-sekolah' &&
      (nextRoleKey !== 'admin-sekolah' ||
       (Object.hasOwn(body, 'is_active') && body.is_active === false))) {
    const [[remaining]] = await pool.execute(
      `SELECT COUNT(*) AS count
         FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
        WHERE u.sekolah_id = ? AND u.is_active = TRUE AND u.id <> ? AND r.role_key = 'admin-sekolah'`,
      [req.schoolUser.sekolah_id, userId],
    );
    if (Number(remaining.count) === 0) {
      throw fail(409, 'Sekolah harus memiliki minimal satu Admin Sekolah aktif.', 'CONFLICT');
    }
  }
  if (!updates.length) throw fail(400, 'Tidak ada perubahan pengguna.', 'VALIDATION_ERROR');
  if (roleChanged || statusChanged) updates.push('auth_version = auth_version + 1');
  updateValues.push(req.schoolUser.sekolah_id, userId);
  const saveUserChanges = async (connection) => {
    await connection.execute(
      `UPDATE users SET ${updates.join(', ')} WHERE sekolah_id = ? AND id = ?`,
      updateValues,
    );
    const [[savedUser]] = await connection.execute(
      `SELECT u.id, u.username, u.display_name, u.whatsapp_phone, u.profile_photo_data,
              u.qr_code, u.role_id,
              r.role_name, u.classroom_id, u.is_active, u.created_at
         FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
        WHERE u.sekolah_id = ? AND u.id = ?`,
      [req.schoolUser.sekolah_id, userId],
    );
    return savedUser;
  };
  const user = Object.hasOwn(body, 'qr_code')
    ? await inTransaction(async (connection) => {
      await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
      if (scanCodeToCheck) {
        await assertScanCodesAvailable(connection, req.schoolUser.sekolah_id, [scanCodeToCheck], { userId });
      }
      return saveUserChanges(connection);
    })
    : await saveUserChanges(pool);
  res.json({ user });
}));

router.post('/users/:id/reset-password', requireSchoolUser,
  requirePermission('school.users.edit'), asyncRoute(async (req, res) => {
    const userId = req.params.id;
    if (!/^[1-9]\d*$/.test(userId)) throw fail(400, 'user_id tidak valid.', 'VALIDATION_ERROR');
    if (String(req.schoolUser.id) === userId) {
      throw fail(409, 'Gunakan menu Ganti password untuk akun yang sedang digunakan.', 'CONFLICT');
    }
    const scope = req.schoolUser.classroom_id === null ? '' : ' AND classroom_id = ?';
    const values = [req.schoolUser.sekolah_id, userId];
    if (req.schoolUser.classroom_id !== null) values.push(req.schoolUser.classroom_id);
    const [[target]] = await pool.execute(
      `SELECT id FROM users WHERE sekolah_id = ? AND id = ?${scope}`,
      values,
    );
    if (!target) throw fail(404, 'Akun tidak ditemukan.', 'NOT_FOUND');

    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const digits = '23456789';
    const symbols = '!@#$%&*+-_=';
    const allCharacters = `${lower}${upper}${digits}${symbols}`;
    const characters = [
      lower[randomInt(lower.length)],
      upper[randomInt(upper.length)],
      digits[randomInt(digits.length)],
      symbols[randomInt(symbols.length)],
    ];
    while (characters.length < 16) characters.push(allCharacters[randomInt(allCharacters.length)]);
    for (let index = characters.length - 1; index > 0; index -= 1) {
      const swapIndex = randomInt(index + 1);
      [characters[index], characters[swapIndex]] = [characters[swapIndex], characters[index]];
    }
    const temporaryPassword = characters.join('');
    const passwordHash = await hashPassword(temporaryPassword);
    await pool.execute(
      `UPDATE users SET password_hash = ?, auth_version = auth_version + 1
        WHERE sekolah_id = ? AND id = ?`,
      [passwordHash, req.schoolUser.sekolah_id, userId],
    );
    res.json({
      temporary_password: temporaryPassword,
      message: 'Password baru hanya ditampilkan sekali. Salin dan sampaikan dengan aman.',
    });
  }));

router.get('/academic-years', requireSchoolUser,
  requireAnyPermission('participants.view', 'participants.read', 'participants.edit'), asyncRoute(async (req, res) => {
    const timeZone = req.schoolUser.timezone || 'Asia/Jakarta';
    const defaultLabel = currentAcademicYearLabel(timeZone);
    const defaultRange = academicYearDefaultRange(defaultLabel);
    const years = await inTransaction(async (connection) => {
      await connection.execute('SELECT id FROM schools WHERE id = ? FOR UPDATE', [req.schoolUser.sekolah_id]);
      let [rows] = await connection.execute(
        `SELECT id, year_label, is_active, created_at, start_date, end_date
           FROM school_academic_years
          WHERE sekolah_id = ? ORDER BY year_label DESC`,
        [req.schoolUser.sekolah_id],
      );
      if (!rows.length) {
        await connection.execute(
          `INSERT INTO school_academic_years
             (sekolah_id, year_label, is_active, start_date, end_date)
           VALUES (?, ?, 1, ?, ?)`,
          [req.schoolUser.sekolah_id, defaultLabel, defaultRange.startDate, defaultRange.endDate],
        );
        [rows] = await connection.execute(
          `SELECT id, year_label, is_active, created_at, start_date, end_date
             FROM school_academic_years
            WHERE sekolah_id = ? ORDER BY year_label DESC`,
          [req.schoolUser.sekolah_id],
        );
      }
      const activeRows = rows.filter((row) => Boolean(Number(row.is_active)));
      if (activeRows.length !== 1) {
        const selected = activeRows[0] ?? rows[0];
        await connection.execute(
          'UPDATE school_academic_years SET is_active = 0 WHERE sekolah_id = ?',
          [req.schoolUser.sekolah_id],
        );
        await connection.execute(
          'UPDATE school_academic_years SET is_active = 1 WHERE sekolah_id = ? AND id = ?',
          [req.schoolUser.sekolah_id, selected.id],
        );
        [rows] = await connection.execute(
          `SELECT id, year_label, is_active, created_at, start_date, end_date
             FROM school_academic_years
            WHERE sekolah_id = ? ORDER BY year_label DESC`,
          [req.schoolUser.sekolah_id],
        );
      }
      return rows;
    });
    res.json({ academic_years: years });
  }));

router.post('/academic-years', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const yearLabel = req.body?.year_label;
  if (!validAcademicYearLabel(yearLabel)) {
    throw fail(400, 'Tahun ajaran harus berformat berurutan YYYY/YYYY, tanpa semester.', 'VALIDATION_ERROR');
  }
  const { startDate, endDate } = academicYearDateRange(
    req.body?.start_date,
    req.body?.end_date,
    yearLabel,
  );
  const copyOptions = req.body?.copy_options;
  if (copyOptions !== undefined &&
      (!copyOptions || typeof copyOptions !== 'object' ||
       ['participants', 'employees', 'extracurriculars', 'attendanceSettings']
         .some((key) => typeof copyOptions[key] !== 'boolean'))) {
    throw fail(400, 'Pilihan salin data tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  const settingsSnapshot = req.body?.settings_snapshot === undefined
    ? null
    : validateAcademicYearSettingsSnapshot(req.body.settings_snapshot);
  if (copyOptions && !settingsSnapshot) {
    throw fail(400, 'Pengaturan awal tahun pelajaran wajib dikirim.', 'VALIDATION_ERROR');
  }
  const activeSettingsSnapshot = copyOptions
    ? validateAcademicYearSettingsSnapshot(await loadAttendanceSettings(req.schoolUser.sekolah_id))
    : null;
  const result = await inTransaction(async (connection) => {
    await connection.execute('SELECT id FROM schools WHERE id = ? FOR UPDATE', [req.schoolUser.sekolah_id]);
    const [existing] = await connection.execute(
      'SELECT id, is_active FROM school_academic_years WHERE sekolah_id = ? AND year_label = ?',
      [req.schoolUser.sekolah_id, yearLabel],
    );
    if (existing.length) {
      return {
        id: String(existing[0].id),
        year_label: yearLabel,
        is_active: Boolean(Number(existing[0].is_active)),
        start_date: existing[0].start_date ?? startDate,
        end_date: existing[0].end_date ?? endDate,
      };
    }
    const [active] = await connection.execute(
      'SELECT id FROM school_academic_years WHERE sekolah_id = ? AND is_active = 1 LIMIT 1',
      [req.schoolUser.sekolah_id],
    );
    const sourceYearId = active[0]?.id ?? null;
    if (sourceYearId && activeSettingsSnapshot) {
      const [[sourceSettings]] = await connection.execute(
        `SELECT academic_year_id FROM school_academic_year_settings
          WHERE sekolah_id = ? AND academic_year_id = ?`,
        [req.schoolUser.sekolah_id, sourceYearId],
      );
      if (!sourceSettings) {
        await connection.execute(
          `INSERT INTO school_academic_year_settings
            (sekolah_id, academic_year_id, settings_json)
           VALUES (?, ?, ?)`,
          [req.schoolUser.sekolah_id, sourceYearId, JSON.stringify(activeSettingsSnapshot)],
        );
      }
    }
    const activate = req.body?.activate === true || !active.length;
    const [inserted] = await connection.execute(
      `INSERT INTO school_academic_years
         (sekolah_id, year_label, start_date, end_date, is_active)
       VALUES (?, ?, ?, ?, 0)`,
      [req.schoolUser.sekolah_id, yearLabel, startDate, endDate],
    );
    if (activate) {
      await connection.execute(
        'UPDATE school_academic_years SET is_active = 0 WHERE sekolah_id = ?',
        [req.schoolUser.sekolah_id],
      );
      await connection.execute(
        'UPDATE school_academic_years SET is_active = 1 WHERE sekolah_id = ? AND id = ?',
        [req.schoolUser.sekolah_id, inserted.insertId],
      );
    }
    if (copyOptions) {
      for (const [personType, category, shouldCopy] of [
        ['participant', 'participants', copyOptions.participants],
        ['employee', 'employees', copyOptions.employees],
      ]) {
        await connection.execute(
          `INSERT INTO school_academic_year_data_state
            (sekolah_id, academic_year_id, category, is_initialized)
           VALUES (?, ?, ?, 1)`,
          [req.schoolUser.sekolah_id, inserted.insertId, category],
        );
        if (!shouldCopy || !sourceYearId) continue;
        const [[sourceState]] = await connection.execute(
          `SELECT is_initialized FROM school_academic_year_data_state
            WHERE sekolah_id = ? AND academic_year_id = ? AND category = ?`,
          [req.schoolUser.sekolah_id, sourceYearId, category],
        );
        if (sourceState?.is_initialized) {
          await connection.execute(
            `INSERT INTO school_academic_year_roster
              (sekolah_id, academic_year_id, person_type, person_id, classroom_id, is_active)
             SELECT sekolah_id, ?, person_type, person_id, classroom_id, is_active
               FROM school_academic_year_roster
              WHERE sekolah_id = ? AND academic_year_id = ? AND person_type = ?`,
            [inserted.insertId, req.schoolUser.sekolah_id, sourceYearId, personType],
          );
        } else if (personType === 'participant') {
          await connection.execute(
            `INSERT INTO school_academic_year_roster
              (sekolah_id, academic_year_id, person_type, person_id, classroom_id, is_active)
             SELECT sekolah_id, ?, 'participant', CAST(id AS CHAR), classroom_id, is_active
               FROM participants WHERE sekolah_id = ?`,
            [inserted.insertId, req.schoolUser.sekolah_id],
          );
        } else {
          await connection.execute(
            `INSERT INTO school_academic_year_roster
              (sekolah_id, academic_year_id, person_type, person_id, classroom_id, is_active)
             SELECT sekolah_id, ?, 'employee', CAST(id AS CHAR), NULL, is_active
               FROM employees WHERE sekolah_id = ?`,
            [inserted.insertId, req.schoolUser.sekolah_id],
          );
        }
      }
      if (settingsSnapshot) {
        const snapshotToStore = copyOptions.attendanceSettings
          ? activeSettingsSnapshot ?? settingsSnapshot
          : {
            ...settingsSnapshot,
            weekly_schedules: [],
            holidays: [],
            participant_overrides: [],
            staff_overrides: [],
          };
        await connection.execute(
          `INSERT INTO school_academic_year_settings
            (sekolah_id, academic_year_id, settings_json)
           VALUES (?, ?, ?)`,
          [req.schoolUser.sekolah_id, inserted.insertId, JSON.stringify(snapshotToStore)],
        );
      }
    }
    return {
      id: String(inserted.insertId),
      year_label: yearLabel,
      is_active: activate,
      start_date: startDate,
      end_date: endDate,
    };
  });
  res.status(201).json({ academic_year: result });
}));

router.put('/academic-years/active', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const yearLabel = req.body?.year_label;
  if (!validAcademicYearLabel(yearLabel)) {
    throw fail(400, 'Tahun ajaran harus berformat berurutan YYYY/YYYY, tanpa semester.', 'VALIDATION_ERROR');
  }
  const active = await inTransaction(async (connection) => {
    await connection.execute('SELECT id FROM schools WHERE id = ? FOR UPDATE', [req.schoolUser.sekolah_id]);
    const [rows] = await connection.execute(
      'SELECT id FROM school_academic_years WHERE sekolah_id = ? AND year_label = ?',
      [req.schoolUser.sekolah_id, yearLabel],
    );
    if (!rows.length) throw fail(404, 'Tahun ajaran tidak ditemukan.', 'NOT_FOUND');
    await connection.execute(
      'UPDATE school_academic_years SET is_active = 0 WHERE sekolah_id = ?',
      [req.schoolUser.sekolah_id],
    );
    await connection.execute(
      'UPDATE school_academic_years SET is_active = 1 WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, rows[0].id],
    );
    return { id: String(rows[0].id), year_label: yearLabel, is_active: true };
  });
  res.json({ academic_year: active });
}));

router.put('/academic-years/:id', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw fail(400, 'ID tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  const [startDate, endDate] = [req.body?.start_date, req.body?.end_date];
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
    throw fail(400, 'Rentang tanggal tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  const updated = await inTransaction(async (connection) => {
    const [rows] = await connection.execute(
      `SELECT id, year_label, is_active
         FROM school_academic_years
        WHERE sekolah_id = ? AND id = ?`,
      [req.schoolUser.sekolah_id, id],
    );
    if (!rows.length) throw fail(404, 'Tahun pelajaran tidak ditemukan.', 'NOT_FOUND');
    await connection.execute(
      `UPDATE school_academic_years
          SET start_date = ?, end_date = ?
        WHERE sekolah_id = ? AND id = ?`,
      [startDate, endDate, req.schoolUser.sekolah_id, id],
    );
    return {
      id: String(rows[0].id),
      year_label: rows[0].year_label,
      is_active: Boolean(Number(rows[0].is_active)),
      start_date: startDate,
      end_date: endDate,
    };
  });
  res.json({ academic_year: updated });
}));

router.delete('/academic-years/:id', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw fail(400, 'ID tahun pelajaran tidak valid.', 'VALIDATION_ERROR');
  }
  const deleted = await inTransaction(async (connection) => {
    await connection.execute('SELECT id FROM schools WHERE id = ? FOR UPDATE', [req.schoolUser.sekolah_id]);
    const [rows] = await connection.execute(
      `SELECT id, year_label, is_active
         FROM school_academic_years
        WHERE sekolah_id = ? AND id = ?`,
      [req.schoolUser.sekolah_id, id],
    );
    if (!rows.length) throw fail(404, 'Tahun pelajaran tidak ditemukan.', 'NOT_FOUND');
    if (Boolean(Number(rows[0].is_active))) {
      throw fail(409, 'Tahun pelajaran aktif tidak dapat dihapus.', 'ACTIVE_ACADEMIC_YEAR');
    }
    await connection.execute(
      'DELETE FROM school_academic_years WHERE sekolah_id = ? AND id = ? AND is_active = 0',
      [req.schoolUser.sekolah_id, id],
    );
    return { id: String(rows[0].id), year_label: rows[0].year_label };
  });
  res.json({ academic_year: deleted });
}));

router.get('/classrooms', requireSchoolUser,
  requireAnyPermission('participants.view', 'participants.read', 'scanner.use'), asyncRoute(async (req, res) => {
  const scope = classroomScope(req.schoolUser, 'c');
  const [rows] = await pool.execute(
    `SELECT c.id, c.unit_id, c.name, u.name AS unit_name
       FROM classrooms c JOIN units u ON u.id = c.unit_id AND u.sekolah_id = c.sekolah_id
      WHERE c.sekolah_id = ?${scope.sql} ORDER BY u.name, c.name`,
    [req.schoolUser.sekolah_id, ...scope.params],
  );
  res.json({ classrooms: rows });
}));

router.post('/classrooms', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const name = string(req.body?.name, 'Nama kelas', 100);
  let unitId;
  if (req.body?.unit_id != null) {
    if (!/^[1-9]\d*$/.test(String(req.body.unit_id))) {
      throw fail(400, 'Unit kelas tidak valid.', 'VALIDATION_ERROR');
    }
    const [units] = await pool.execute(
      'SELECT id FROM units WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, req.body.unit_id],
    );
    if (!units.length) throw fail(400, 'Unit kelas tidak ditemukan.', 'VALIDATION_ERROR');
    unitId = String(units[0].id);
  } else {
    const [units] = await pool.execute(
      'SELECT id FROM units WHERE sekolah_id = ? ORDER BY id LIMIT 1',
      [req.schoolUser.sekolah_id],
    );
    if (units.length) unitId = String(units[0].id);
    else {
      const [created] = await pool.execute(
        'INSERT INTO units (sekolah_id, name) VALUES (?, ?)',
        [req.schoolUser.sekolah_id, 'Umum'],
      );
      unitId = String(created.insertId);
    }
  }
  const [existing] = await pool.execute(
    'SELECT id FROM classrooms WHERE sekolah_id = ? AND unit_id = ? AND name = ?',
    [req.schoolUser.sekolah_id, unitId, name],
  );
  if (existing.length) throw fail(409, 'Nama kelas sudah ada.', 'CONFLICT');
  const [result] = await pool.execute(
    'INSERT INTO classrooms (sekolah_id, unit_id, name) VALUES (?, ?, ?)',
    [req.schoolUser.sekolah_id, unitId, name],
  );
  res.status(201).json({ classroom: { id: String(result.insertId), unit_id: unitId, name } });
}));

router.put('/classrooms/:id', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const classroomId = req.params.id;
  if (!/^[1-9]\d*$/.test(classroomId)) throw fail(400, 'ID kelas tidak valid.', 'VALIDATION_ERROR');
  const name = string(req.body?.name, 'Nama kelas', 100);
  const [found] = await pool.execute(
    'SELECT id, unit_id FROM classrooms WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, classroomId],
  );
  if (!found.length) throw fail(404, 'Kelas tidak ditemukan.', 'NOT_FOUND');
  await pool.execute(
    'UPDATE classrooms SET name = ? WHERE sekolah_id = ? AND id = ?',
    [name, req.schoolUser.sekolah_id, classroomId],
  );
  res.json({ classroom: { id: classroomId, unit_id: String(found[0].unit_id), name } });
}));

router.delete('/classrooms/:id', requireSchoolUser, requirePermission('participants.delete'), asyncRoute(async (req, res) => {
  const classroomId = req.params.id;
  if (!/^[1-9]\d*$/.test(classroomId)) throw fail(400, 'ID kelas tidak valid.', 'VALIDATION_ERROR');
  const [participants] = await pool.execute(
    'SELECT id FROM participants WHERE sekolah_id = ? AND classroom_id = ? LIMIT 1',
    [req.schoolUser.sekolah_id, classroomId],
  );
  if (participants.length) throw fail(409, 'Kelas masih digunakan oleh peserta dan tidak dapat dihapus.', 'CONFLICT');
  const [users] = await pool.execute(
    'SELECT id FROM users WHERE sekolah_id = ? AND classroom_id = ? LIMIT 1',
    [req.schoolUser.sekolah_id, classroomId],
  );
  if (users.length) throw fail(409, 'Kelas masih digunakan oleh akun operator dan tidak dapat dihapus.', 'CONFLICT');
  const [trashedEmployees] = await pool.execute(
    `SELECT id FROM school_trash
      WHERE sekolah_id = ? AND item_type = 'employee'
        AND REPLACE(CAST(JSON_EXTRACT(snapshot_json, '$.row.classroom_id') AS CHAR), '\"', '') = ? LIMIT 1`,
    [req.schoolUser.sekolah_id, classroomId],
  );
  if (trashedEmployees.length) {
    throw fail(409, 'Kelas masih diperlukan untuk memulihkan pegawai dari Kotak Sampah.', 'CONFLICT');
  }
  await inTransaction(async (connection) => {
    const [[snapshot]] = await connection.execute(
      'SELECT * FROM classrooms WHERE sekolah_id = ? AND id = ?',
      [req.schoolUser.sekolah_id, classroomId],
    );
    if (!snapshot) throw fail(404, 'Kelas tidak ditemukan.', 'NOT_FOUND');
    await archiveTrash(connection, req, 'classroom', snapshot.name, { row: snapshot });
    const [result] = await connection.execute('DELETE FROM classrooms WHERE sekolah_id = ? AND id = ?', [
      req.schoolUser.sekolah_id, classroomId,
    ]);
    if (!result.affectedRows) throw fail(404, 'Kelas tidak ditemukan.', 'NOT_FOUND');
  });
  res.status(204).end();
}));

router.get('/participants', requireSchoolUser,
  requireAnyPermission('participants.view', 'participants.read', 'scanner.use'), asyncRoute(async (req, res) => {
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  if (rosterState?.initialized) {
    const classScope = req.schoolUser.classroom_id === null ? '' : ' AND r.classroom_id = ?';
    const [rows] = await pool.execute(
      `SELECT p.id, r.classroom_id, p.participant_code, p.full_name, p.qr_code,
              p.participant_phone, p.birth_place, p.birth_date, p.gender, p.address,
              r.is_active, c.name AS classroom_name
         FROM school_academic_year_roster r
         JOIN participants p
           ON CAST(p.id AS CHAR) = r.person_id AND p.sekolah_id = r.sekolah_id
         JOIN classrooms c ON c.id = r.classroom_id AND c.sekolah_id = r.sekolah_id
        WHERE r.sekolah_id = ? AND r.academic_year_id = ?
          AND r.person_type = 'participant'${classScope}
        ORDER BY p.full_name`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId,
        ...(req.schoolUser.classroom_id === null ? [] : [req.schoolUser.classroom_id])],
    );
    res.json({
      participants: rows.map((row) => {
        const participantCode = String(row.participant_code ?? '').trim();
        return { ...row, nisn: /^\d+$/.test(participantCode) ? participantCode : '' };
      }),
    });
    return;
  }
  const scope = classroomScope(req.schoolUser);
  const [rows] = await pool.execute(
    `SELECT p.id, p.classroom_id, p.participant_code, p.full_name, p.qr_code,
            p.participant_phone, p.birth_place, p.birth_date, p.gender, p.address,
            p.is_active, c.name AS classroom_name
       FROM participants p JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
      WHERE p.sekolah_id = ?${scope.sql} ORDER BY p.full_name`,
    [req.schoolUser.sekolah_id, ...scope.params],
  );
  res.json({
    participants: rows.map((row) => {
      const participantCode = String(row.participant_code ?? '').trim();
      return {
        ...row,
        nisn: /^\d+$/.test(participantCode) ? participantCode : '',
      };
    }),
  });
}));

router.post('/participants/photos', requireSchoolUser,
  requireAnyPermission('participants.qr.print', 'participants.view', 'participants.read', 'participants.edit'),
  asyncRoute(async (req, res) => {
    const requestedIds = req.body?.ids;
    if (!Array.isArray(requestedIds) || requestedIds.length < 1 || requestedIds.length > 25 ||
        requestedIds.some((id) => !/^[1-9]\d*$/.test(String(id)))) {
      throw fail(400, 'IDs foto harus berisi 1–25 siswa yang valid.', 'VALIDATION_ERROR');
    }
    const ids = [...new Set(requestedIds.map(String))];
    const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
    const rosterJoin = rosterState?.initialized
      ? `JOIN school_academic_year_roster r
           ON r.sekolah_id = p.sekolah_id
          AND r.person_type = 'participant'
          AND r.person_id = CAST(p.id AS CHAR)
          AND r.academic_year_id = ?`
      : '';
    const scope = classroomScope(req.schoolUser, rosterState?.initialized ? 'r' : 'p');
    const rosterParams = rosterState?.initialized ? [rosterState.academicYearId] : [];
    const [rows] = await pool.execute(
      `SELECT p.id, p.photo_data
         FROM participants p ${rosterJoin}
        WHERE p.sekolah_id = ? AND p.id IN (${ids.map(() => '?').join(', ')})${scope.sql}`,
      [...rosterParams, req.schoolUser.sekolah_id, ...ids, ...scope.params],
    );
    res.json({
      photos: rows.map((row) => ({ id: String(row.id), photo_data: row.photo_data ?? null })),
    });
  }));

router.post('/participants/import', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const records = req.body?.participants;
  if (!Array.isArray(records) || records.length < 1 || records.length > 500) {
    throw fail(400, 'participants harus berisi 1–500 baris.', 'VALIDATION_ERROR');
  }

  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  const connection = await pool.getConnection();
  const results = [];
  const seenCodes = new Set();
  const seenQrCodes = new Set();
  try {
    await connection.beginTransaction();
    const classroomVisibility = classroomScope(req.schoolUser, 'c');
    const [availableClassrooms] = await connection.execute(
      `SELECT c.id FROM classrooms c
        WHERE c.sekolah_id = ?${classroomVisibility.sql}`,
      [req.schoolUser.sekolah_id, ...classroomVisibility.params],
    );
    const availableClassroomIds = new Set(availableClassrooms.map((item) => String(item.id)));
    for (const [index, record] of records.entries()) {
      const sourceRow = Number(record?.source_row);
      const row = Number.isInteger(sourceRow) && sourceRow >= 2 && sourceRow <= 501
        ? sourceRow
        : index + 2;
      try {
        requireFields(record, ['classroom_id', 'full_name']);
        const classroomId = String(record.classroom_id);
        if (!/^[1-9]\d*$/.test(classroomId)) {
          throw fail(400, 'ID kelas tidak valid.', 'VALIDATION_ERROR');
        }
        if (!availableClassroomIds.has(classroomId)) {
          throw fail(400, 'Kelas tidak tersedia untuk akun ini.', 'VALIDATION_ERROR');
        }

        const submittedNisn = participantNisn(record.nisn ?? record.participant_code);
        const participantCode = submittedNisn
          ? submittedNisn
          : `AUTO-${randomUUID()}`;
        const fullName = string(record.full_name, 'Nama lengkap', 150);
        const qrCode = record.qr_code == null || record.qr_code === ''
          ? `SAAS-${randomUUID()}`
          : scanCodeString(record.qr_code, 'QR / Barcode');
        const participantPhone = optionalParticipantPhone(record.participant_phone);
        const birthPlace = optionalString(record.birth_place, 'Tempat lahir', 100);
        const birthDate = optionalDate(record.birth_date);
        const gender = optionalParticipantGender(record.gender);
        const address = optionalString(record.address, 'Alamat', 500);
        if (seenCodes.has(participantCode) || seenQrCodes.has(qrCode)) {
          results.push({ row, participant_code: participantCode, status: 'skipped', reason: 'Duplikat di file impor.' });
          continue;
        }
        await assertScanCodesAvailable(
          connection, req.schoolUser.sekolah_id, [participantCode, qrCode],
        );
        const [existing] = await connection.execute(
          `SELECT participant_code, qr_code FROM participants
            WHERE sekolah_id = ? AND (participant_code = ? OR qr_code = ?) LIMIT 1`,
          [req.schoolUser.sekolah_id, participantCode, qrCode],
        );
        if (existing.length) {
          results.push({ row, participant_code: participantCode, status: 'skipped', reason: 'Kode peserta atau QR sudah digunakan.' });
          continue;
        }
        const [insertedParticipant] = await connection.execute(
          `INSERT INTO participants
            (sekolah_id, classroom_id, participant_code, full_name, qr_code,
             participant_phone, birth_place, birth_date, gender, address)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [req.schoolUser.sekolah_id, classroomId, participantCode, fullName, qrCode,
            participantPhone, birthPlace, birthDate, gender, address],
        );
        if (rosterState?.initialized) {
          await connection.execute(
            `INSERT INTO school_academic_year_roster
              (sekolah_id, academic_year_id, person_type, person_id, classroom_id, is_active)
             VALUES (?, ?, 'participant', ?, ?, 1)`,
            [req.schoolUser.sekolah_id, rosterState.academicYearId,
              String(insertedParticipant.insertId), classroomId],
          );
        }
        seenCodes.add(participantCode);
        seenQrCodes.add(qrCode);
        results.push({ row, participant_code: participantCode, status: 'imported' });
      } catch (error) {
        if (error?.code === 'ER_DUP_ENTRY') {
          results.push({ row, status: 'skipped', reason: 'Kode peserta atau QR sudah digunakan.' });
          continue;
        }
        if (error?.statusCode === 400 || error?.statusCode === 403 || error?.statusCode === 409) {
          results.push({ row, status: 'skipped', reason: error.message });
          continue;
        }
        throw error;
      }
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  res.status(200).json({
    imported: results.filter((item) => item.status === 'imported').length,
    skipped: results.filter((item) => item.status === 'skipped').length,
    results,
  });
}));

router.post('/participants', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  requireFields(req.body, ['classroom_id', 'full_name']);
  scopedClassroom(req.schoolUser, req.body.classroom_id);
  const [classrooms] = await pool.execute(
    'SELECT id FROM classrooms WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, req.body.classroom_id],
  );
  if (!classrooms.length) throw fail(400, 'Kelas tidak ditemukan di sekolah ini.', 'VALIDATION_ERROR');
  const submittedNisn = participantNisn(req.body.nisn ?? req.body.participant_code);
  const participantCode = submittedNisn
    ? submittedNisn
    : `AUTO-${randomUUID()}`;
  const fullName = string(req.body.full_name, 'full_name', 150);
  const qrCode = req.body.qr_code === undefined ? `SAAS-${randomUUID()}` : scanCodeString(req.body.qr_code, 'qr_code');
  const participantPhone = optionalParticipantPhone(req.body.participant_phone);
  const photoData = optionalParticipantPhoto(req.body.photo_data);
  const birthPlace = optionalString(req.body.birth_place, 'Tempat lahir', 100);
  const birthDate = optionalDate(req.body.birth_date);
  const gender = optionalParticipantGender(req.body.gender);
  const address = optionalString(req.body.address, 'Alamat', 500);
  const savedParticipant = await inTransaction(async (connection) => {
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    await assertScanCodesAvailable(
      connection, req.schoolUser.sekolah_id, [participantCode, qrCode],
    );
    const [result] = await connection.execute(
      `INSERT INTO participants
        (sekolah_id, classroom_id, participant_code, full_name, qr_code,
         participant_phone, photo_data, birth_place, birth_date, gender, address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.schoolUser.sekolah_id, req.body.classroom_id, participantCode, fullName, qrCode,
        participantPhone, photoData, birthPlace, birthDate, gender, address],
    );
    await addActiveYearRosterMember(
      connection, req.schoolUser.sekolah_id, 'participant', result.insertId, req.body.classroom_id, true,
    );
    return {
      id: String(result.insertId), classroom_id: String(req.body.classroom_id),
      participant_code: participantCode,
      nisn: /^\d+$/.test(participantCode) ? participantCode : '',
      full_name: fullName, qr_code: qrCode,
      participant_phone: participantPhone,
      birth_place: birthPlace, birth_date: birthDate, gender, address,
    };
  });
  res.status(201).json({ participant: {
    ...savedParticipant,
  } });
}));

router.put('/participants/:id/schedule', requireSchoolUser, requirePermission('participants.edit'), asyncRoute(async (req, res) => {
  const participantId = req.params.id;
  if (!/^[1-9]\d*$/.test(participantId)) {
    throw fail(400, 'ID peserta tidak valid.', 'VALIDATION_ERROR');
  }
  const overrides = req.body?.overrides;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  if (!Array.isArray(overrides) || overrides.length > 7 ||
      overrides.some((item) => !Number.isInteger(item.weekday) ||
        item.weekday < 0 || item.weekday > 6 ||
        (item.check_in_deadline != null &&
          (typeof item.check_in_deadline !== 'string' || !timePattern.test(item.check_in_deadline))) ||
        (item.check_out_start != null &&
          (typeof item.check_out_start !== 'string' || !timePattern.test(item.check_out_start))) ||
        (item.check_in_deadline == null && item.check_out_start == null)) ||
      new Set(overrides.map((item) => item.weekday)).size !== overrides.length) {
    throw fail(400, 'Jadwal khusus peserta tidak valid.', 'VALIDATION_ERROR');
  }
  const [[participant]] = await pool.execute(
    'SELECT classroom_id FROM participants WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, participantId],
  );
  if (!participant) throw fail(404, 'Peserta tidak ditemukan.', 'NOT_FOUND');
  scopedClassroom(req.schoolUser, String(participant.classroom_id));

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    await connection.execute(
      'DELETE FROM participant_operational_overrides WHERE sekolah_id = ? AND participant_id = ?',
      [req.schoolUser.sekolah_id, participantId],
    );
    for (const item of overrides) {
      await connection.execute(
        `INSERT INTO participant_operational_overrides
          (sekolah_id, participant_id, weekday, check_in_deadline, check_out_start)
         VALUES (?, ?, ?, ?, ?)`,
        [
          req.schoolUser.sekolah_id,
          participantId,
          item.weekday,
          item.check_in_deadline ?? null,
          item.check_out_start ?? null,
        ],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  res.json({ message: 'Jadwal khusus peserta diperbarui.', overrides });
}));

const updateParticipant = asyncRoute(async (req, res) => {
  const participantId = req.params.id ?? req.body?.id;
  if (!/^[1-9]\d*$/.test(String(participantId ?? ''))) {
    throw fail(400, 'id peserta wajib diisi.', 'VALIDATION_ERROR');
  }
  const allowed = new Set([
    'classroom_id', 'participant_code', 'nisn', 'full_name', 'qr_code',
    'participant_phone', 'photo_data', 'birth_place', 'birth_date', 'gender', 'address', 'is_active',
  ]);
  const entries = Object.entries(req.body ?? {}).filter(([key]) => key !== 'id');
  if (!entries.length || entries.some(([key]) => !allowed.has(key))) {
    throw fail(400, 'Field perubahan peserta tidak valid.', 'VALIDATION_ERROR');
  }
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  const incomingParticipantCode = req.body.participant_code ?? req.body.nisn;
  const participant = await inTransaction(async (connection) => {
    await lockSchoolScanCodes(connection, req.schoolUser.sekolah_id);
    const [[current]] = await connection.execute(
      'SELECT id, classroom_id, participant_code, is_active FROM participants WHERE sekolah_id = ? AND id = ? FOR UPDATE',
      [req.schoolUser.sekolah_id, participantId],
    );
    if (!current) throw fail(404, 'Peserta tidak ditemukan.', 'NOT_FOUND');
    let yearMember = null;
    if (rosterState?.initialized) {
      const [[member]] = await connection.execute(
        `SELECT classroom_id, is_active FROM school_academic_year_roster
          WHERE sekolah_id = ? AND academic_year_id = ?
            AND person_type = 'participant' AND person_id = ?`,
        [req.schoolUser.sekolah_id, rosterState.academicYearId, String(participantId)],
      );
      if (!member) throw fail(404, 'Siswa tidak terdaftar pada tahun pelajaran aktif.', 'NOT_FOUND');
      yearMember = member;
    }
    scopedClassroom(req.schoolUser, yearMember?.classroom_id ?? current.classroom_id);

    const scanCodes = [];
    if (incomingParticipantCode !== undefined) {
      const normalizedCode = participantNisn(incomingParticipantCode);
      if (normalizedCode) scanCodes.push(normalizedCode);
    }
    if (req.body.qr_code !== undefined) {
      scanCodes.push(scanCodeString(req.body.qr_code, 'qr_code'));
    }
    await assertScanCodesAvailable(
      connection, req.schoolUser.sekolah_id, scanCodes, { participantId },
    );

    const updates = [];
    const values = [];
    let yearClassroomId = yearMember?.classroom_id ?? current.classroom_id;
    let yearIsActive = Boolean(Number(yearMember?.is_active ?? current.is_active));
    for (const [key, value] of entries) {
      if (key === 'classroom_id') {
        scopedClassroom(req.schoolUser, value);
        const [classes] = await connection.execute(
          'SELECT id FROM classrooms WHERE sekolah_id = ? AND id = ?',
          [req.schoolUser.sekolah_id, value],
        );
        if (!classes.length) throw fail(400, 'Kelas tidak ditemukan di sekolah ini.', 'VALIDATION_ERROR');
        yearClassroomId = value;
        if (!rosterState?.initialized) {
          values.push(value);
          updates.push('`classroom_id` = ?');
        }
      } else if (key === 'is_active') {
        if (typeof value !== 'boolean') throw fail(400, 'is_active harus boolean.', 'VALIDATION_ERROR');
        yearIsActive = value;
        if (!rosterState?.initialized) {
          values.push(value);
          updates.push('`is_active` = ?');
        }
      } else if (key === 'participant_phone') {
        values.push(optionalParticipantPhone(value));
        updates.push('`participant_phone` = ?');
      } else if (key === 'photo_data') {
        values.push(optionalParticipantPhoto(value));
        updates.push('`photo_data` = ?');
      } else if (key === 'birth_place') {
        values.push(optionalString(value, 'Tempat lahir', 100));
        updates.push('`birth_place` = ?');
      } else if (key === 'birth_date') {
        values.push(optionalDate(value));
        updates.push('`birth_date` = ?');
      } else if (key === 'gender') {
        values.push(optionalParticipantGender(value));
        updates.push('`gender` = ?');
      } else if (key === 'address') {
        values.push(optionalString(value, 'Alamat', 500));
        updates.push('`address` = ?');
      } else if (key === 'nisn') {
        const nisn = participantNisn(value);
        values.push(nisn || current.participant_code);
        updates.push('`participant_code` = ?');
      } else {
        values.push(key === 'participant_code'
          ? (participantNisn(value) || current.participant_code)
          : key === 'qr_code'
            ? scanCodeString(value, key)
            : string(value, key, 150));
        updates.push(`\`${key}\` = ?`);
      }
    }
    if (updates.length) {
      await connection.execute(
        `UPDATE participants SET ${updates.join(', ')} WHERE sekolah_id = ? AND id = ?`,
        [...values, req.schoolUser.sekolah_id, participantId],
      );
    }
    if (rosterState?.initialized) {
      await connection.execute(
        `UPDATE school_academic_year_roster
            SET classroom_id = ?, is_active = ?
          WHERE sekolah_id = ? AND academic_year_id = ?
            AND person_type = 'participant' AND person_id = ?`,
        [yearClassroomId, Number(yearIsActive), req.schoolUser.sekolah_id,
          rosterState.academicYearId, String(participantId)],
      );
      if (yearIsActive) {
        await connection.execute(
          'UPDATE participants SET is_active = TRUE WHERE sekolah_id = ? AND id = ?',
          [req.schoolUser.sekolah_id, participantId],
        );
      }
    }
    const [[savedParticipant]] = await connection.execute(
      `SELECT id, classroom_id, participant_code, full_name, qr_code,
              participant_phone, birth_place, birth_date, gender, address, is_active
         FROM participants WHERE sekolah_id = ? AND id = ?`,
      [req.schoolUser.sekolah_id, participantId],
    );
    if (rosterState?.initialized) {
      savedParticipant.classroom_id = yearClassroomId;
      savedParticipant.is_active = yearIsActive;
    }
    return savedParticipant;
  });
  const participantCode = String(participant.participant_code ?? '').trim();
  res.json({
    participant: {
      ...participant,
      nisn: /^\d+$/.test(participantCode) ? participantCode : '',
    },
  });
});
router.put('/participants/:id', requireSchoolUser, requirePermission('participants.edit'), updateParticipant);
router.put('/participants', requireSchoolUser, requirePermission('participants.edit'), updateParticipant);

const deleteParticipant = asyncRoute(async (req, res) => {
  const participantId = req.params.id ?? req.body?.id ?? req.query.id;
  if (!/^[1-9]\d*$/.test(String(participantId ?? ''))) {
    throw fail(400, 'id peserta wajib diisi.', 'VALIDATION_ERROR');
  }
  const [found] = await pool.execute(
    'SELECT * FROM participants WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, participantId],
  );
  if (!found.length) throw fail(404, 'Peserta tidak ditemukan.', 'NOT_FOUND');
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  if (rosterState?.initialized) {
    const [[member]] = await pool.execute(
      `SELECT classroom_id FROM school_academic_year_roster
        WHERE sekolah_id = ? AND academic_year_id = ?
          AND person_type = 'participant' AND person_id = ?`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId, String(participantId)],
    );
    if (!member) throw fail(404, 'Siswa tidak terdaftar pada tahun pelajaran aktif.', 'NOT_FOUND');
    scopedClassroom(req.schoolUser, member.classroom_id);
    await pool.execute(
      `DELETE FROM school_academic_year_roster
        WHERE sekolah_id = ? AND academic_year_id = ?
          AND person_type = 'participant' AND person_id = ?`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId, String(participantId)],
    );
    res.status(204).end();
    return;
  }
  scopedClassroom(req.schoolUser, found[0].classroom_id);
  try {
    await inTransaction(async (connection) => {
      const [[snapshot]] = await connection.execute(
        'SELECT * FROM participants WHERE sekolah_id = ? AND id = ?',
        [req.schoolUser.sekolah_id, participantId],
      );
      if (!snapshot) throw fail(404, 'Peserta tidak ditemukan.', 'NOT_FOUND');
      const [overrides] = await connection.execute(
        `SELECT weekday, check_in_deadline, check_out_start
           FROM participant_operational_overrides
          WHERE sekolah_id = ? AND participant_id = ?`,
        [req.schoolUser.sekolah_id, participantId],
      );
      await archiveTrash(connection, req, 'participant', snapshot.full_name, {
        row: snapshot,
        participant_operational_overrides: overrides,
      });
      await connection.execute('DELETE FROM participants WHERE sekolah_id = ? AND id = ?', [
        req.schoolUser.sekolah_id, participantId,
      ]);
    });
  } catch (error) {
    if (error?.code === 'ER_ROW_IS_REFERENCED_2' || error?.code === 'ER_ROW_IS_REFERENCED') {
      throw fail(409, 'Peserta memiliki riwayat atau data terkait sehingga tidak dapat dihapus.', 'CONFLICT');
    }
    throw error;
  }
  res.status(204).end();
});
router.delete('/participants/:id', requireSchoolUser, requirePermission('participants.delete'), deleteParticipant);
router.delete('/participants', requireSchoolUser, requirePermission('participants.delete'), deleteParticipant);

router.get('/branding', requireSchoolUser, asyncRoute(async (req, res) => {
  const [[branding]] = await pool.execute(
    `SELECT application_name, logo_mime_type, logo_data, theme, card_back_text, card_design
       FROM school_branding_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  res.json({
    branding: {
      application_name: branding?.application_name ?? req.schoolUser.school_name,
      logo_data_url: branding?.logo_data && branding.logo_mime_type
        ? `data:${branding.logo_mime_type};base64,${Buffer.from(branding.logo_data).toString('base64')}`
        : null,
      theme: branding?.theme ?? 'current',
      card_back_text: branding?.card_back_text ?? DEFAULT_CARD_BACK_TEXT,
      card_design: storedCardDesign(branding?.card_design),
    },
  });
}));

router.put('/branding', requireSchoolUser, requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
  const applicationName = string(req.body?.application_name, 'Nama aplikasi', 120);
  const [[existingBranding]] = await pool.execute(
    'SELECT theme, card_back_text, card_design FROM school_branding_config WHERE sekolah_id = ?',
    [req.schoolUser.sekolah_id],
  );
  const theme = req.body?.theme ?? existingBranding?.theme ?? 'current';
  if (!['current', 'orange', 'white', 'white_blue', 'white_orange'].includes(theme)) {
    throw fail(400, 'Tema aplikasi tidak valid.', 'VALIDATION_ERROR');
  }
  const savedCardBackText = req.body?.card_back_text === undefined
    ? existingBranding?.card_back_text ?? DEFAULT_CARD_BACK_TEXT
    : cardBackText(req.body.card_back_text);
  const savedCardDesign = req.body?.card_design === undefined
    ? storedCardDesign(existingBranding?.card_design)
    : cardDesign(req.body.card_design);
  const serializedCardDesign = JSON.stringify(savedCardDesign);
  const logoDataUrl = req.body?.logo_data_url;
  if (logoDataUrl !== undefined && logoDataUrl !== null && logoDataUrl !== '') {
    const { mimeType, data } = parseLogoDataUrl(logoDataUrl);
    await pool.execute(
      `INSERT INTO school_branding_config
         (sekolah_id, application_name, logo_mime_type, logo_data, theme, card_back_text, card_design)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE application_name = VALUES(application_name),
                               logo_mime_type = VALUES(logo_mime_type),
                               logo_data = VALUES(logo_data), theme = VALUES(theme),
                               card_back_text = VALUES(card_back_text),
                               card_design = VALUES(card_design)`,
      [req.schoolUser.sekolah_id, applicationName, mimeType, data, theme, savedCardBackText, serializedCardDesign],
    );
  } else {
    await pool.execute(
      `INSERT INTO school_branding_config
         (sekolah_id, application_name, theme, card_back_text, card_design)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE application_name = VALUES(application_name), theme = VALUES(theme),
                               card_back_text = VALUES(card_back_text),
                               card_design = VALUES(card_design)`,
      [req.schoolUser.sekolah_id, applicationName, theme, savedCardBackText, serializedCardDesign],
    );
  }
  const [[branding]] = await pool.execute(
    `SELECT application_name, logo_mime_type, logo_data, theme, card_back_text, card_design
       FROM school_branding_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  res.json({
    branding: {
      application_name: branding.application_name,
      logo_data_url: branding.logo_data && branding.logo_mime_type
        ? `data:${branding.logo_mime_type};base64,${Buffer.from(branding.logo_data).toString('base64')}`
        : null,
      theme: branding.theme,
      card_back_text: branding.card_back_text ?? DEFAULT_CARD_BACK_TEXT,
      card_design: storedCardDesign(branding.card_design),
    },
    message: 'Identitas aplikasi sekolah berhasil disimpan.',
  });
}));

router.delete('/branding/logo', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    await pool.execute(
      `UPDATE school_branding_config
          SET logo_mime_type = NULL, logo_data = NULL
        WHERE sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    res.json({ message: 'Logo sekolah dihapus.' });
  }));

router.get('/settings', requireSchoolUser,
  requireAnyPermission('settings.operational.view', 'participants.view', 'participants.read', 'participants.manage', 'scanner.use'), asyncRoute(async (req, res) => {
  const [[yearSettings]] = await pool.execute(
    `SELECT ys.settings_json
       FROM school_academic_year_settings ys
       JOIN school_academic_years ay
         ON ay.id = ys.academic_year_id AND ay.sekolah_id = ys.sekolah_id
      WHERE ys.sekolah_id = ? AND ay.is_active = 1
      LIMIT 1`,
    [req.schoolUser.sekolah_id],
  );
  if (yearSettings?.settings_json) {
    const savedSettings = typeof yearSettings.settings_json === 'string'
      ? JSON.parse(yearSettings.settings_json)
      : yearSettings.settings_json;
    const [[pinState]] = await pool.execute(
      `SELECT scanner_pin_hash IS NOT NULL AS scanner_pin_configured,
              enforce_check_out_start
         FROM operational_settings WHERE sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    res.json({
      settings: {
        ...savedSettings,
        enforce_check_out_start: savedSettings.enforce_check_out_start ??
          Boolean(Number(pinState?.enforce_check_out_start ?? 1)),
        scanner_pin_configured: Boolean(Number(pinState?.scanner_pin_configured)),
      },
    });
    return;
  }
  const [[settings]] = await pool.execute(
    `SELECT timezone, check_in_deadline, lateness_tolerance_minutes, check_out_start,
            enforce_check_out_start, scan_cooldown_minutes, scan_welcome_message,
            scan_success_message, scan_failure_message,
            scanner_pin_hash IS NOT NULL AS scanner_pin_configured
       FROM operational_settings WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  if (!settings) throw fail(500, 'Pengaturan operasional belum tersedia.', 'CONFIGURATION_ERROR');
  const [schedules] = await pool.execute(
    `SELECT weekday, is_working_day, check_in_deadline, lateness_tolerance_minutes, check_out_start
       FROM weekly_operational_schedules WHERE sekolah_id = ? ORDER BY weekday`,
    [req.schoolUser.sekolah_id],
  );
  const [holidays] = await pool.execute(
    `SELECT holiday_date AS date, name FROM school_holidays
      WHERE sekolah_id = ? ORDER BY holiday_date`,
    [req.schoolUser.sekolah_id],
  );
  const overrideScope = classroomScope(req.schoolUser, 'p');
  const [participantOverrides] = await pool.execute(
    `SELECT o.participant_id, o.weekday, o.check_in_deadline, o.check_out_start
       FROM participant_operational_overrides o
       JOIN participants p
         ON p.id = o.participant_id AND p.sekolah_id = o.sekolah_id
      WHERE o.sekolah_id = ?${overrideScope.sql}
      ORDER BY o.participant_id, o.weekday`,
    [req.schoolUser.sekolah_id, ...overrideScope.params],
  );
  const [staffOverrides] = await pool.execute(
    `SELECT o.user_id, o.weekday, o.check_in_deadline, o.check_out_start
       FROM staff_operational_overrides o
       JOIN users u ON u.id = o.user_id AND u.sekolah_id = o.sekolah_id
      WHERE o.sekolah_id = ?${req.schoolUser.classroom_id === null ? '' : ' AND u.classroom_id = ?'}
      ORDER BY o.user_id, o.weekday`,
    [req.schoolUser.sekolah_id,
      ...(req.schoolUser.classroom_id === null ? [] : [req.schoolUser.classroom_id])],
  );
  const [employeeOverrides] = await pool.execute(
    `SELECT employee_id AS user_id, weekday, check_in_deadline, check_out_start
       FROM employee_operational_overrides
      WHERE sekolah_id = ? ORDER BY employee_id, weekday`,
    [req.schoolUser.sekolah_id],
  );
  res.json({
    settings: {
      ...settings,
      weekly_schedules: schedules,
      holidays,
      participant_overrides: participantOverrides,
      staff_overrides: [...staffOverrides, ...employeeOverrides],
    },
  });
}));

router.put('/settings', requireSchoolUser, requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const requestedYearLabel = body.academic_year_label;
  if (requestedYearLabel !== undefined && !validAcademicYearLabel(requestedYearLabel)) {
    throw fail(400, 'Tahun pelajaran pengaturan tidak valid.', 'VALIDATION_ERROR');
  }
  const timezone = body.timezone ?? req.schoolUser.timezone;
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw fail(400, 'Timezone tidak valid.'); }
  const tolerance = body.lateness_tolerance_minutes ?? 0;
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 180) throw fail(400, 'Toleransi harus 0–180 menit.');
  const scanCooldownMinutes = body.scan_cooldown_minutes;
  if (scanCooldownMinutes !== undefined &&
      (!Number.isInteger(scanCooldownMinutes) || scanCooldownMinutes < 1 || scanCooldownMinutes > 60)) {
    throw fail(400, 'Jeda scan harus antara 1 dan 60 menit.', 'VALIDATION_ERROR');
  }
  const checkIn = body.check_in_deadline ?? '08:00:00';
  const checkOut = body.check_out_start ?? '15:00:00';
  if (body.enforce_check_out_start !== undefined &&
      ![true, false, 0, 1].includes(body.enforce_check_out_start)) {
    throw fail(400, 'Pengaturan batas jam pulang tidak valid.', 'VALIDATION_ERROR');
  }
  const enforceCheckOutStart = body.enforce_check_out_start === undefined
    ? null
    : Number(Boolean(body.enforce_check_out_start));
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  if (!timePattern.test(checkIn) || !timePattern.test(checkOut)) throw fail(400, 'Format jam harus HH:mm[:ss].');
  const scanMessages = ['scan_welcome_message', 'scan_success_message', 'scan_failure_message'].map((field) => {
    const value = body[field];
    if (value === undefined) return null;
    if (typeof value !== 'string' || !value.trim() || value.length > 255) {
      throw fail(400, `Teks ${field} harus diisi dan maksimal 255 karakter.`, 'VALIDATION_ERROR');
    }
    return value.trim();
  });
  if (body.scanner_pin !== undefined && body.scanner_pin !== null && body.scanner_pin !== '' &&
      (typeof body.scanner_pin !== 'string' || !/^\d{4,6}$/.test(body.scanner_pin))) {
    throw fail(400, 'PIN scanner harus terdiri dari 4–6 angka.', 'VALIDATION_ERROR');
  }
  const schedules = body.weekly_schedules ?? [];
  const holidays = body.holidays ?? [];
  if (!Array.isArray(schedules) || schedules.some((item) =>
    !Number.isInteger(item.weekday) || item.weekday < 0 || item.weekday > 6 ||
    ![true, false, 0, 1].includes(item.is_working_day) ||
    (item.lateness_tolerance_minutes !== undefined &&
      (!Number.isInteger(item.lateness_tolerance_minutes) || item.lateness_tolerance_minutes < 0 || item.lateness_tolerance_minutes > 180)) ||
    (item.check_in_deadline !== undefined && !timePattern.test(item.check_in_deadline)) ||
    (item.check_out_start !== undefined && !timePattern.test(item.check_out_start))) ||
    new Set(schedules.map((item) => item.weekday)).size !== schedules.length) {
    throw fail(400, 'Jadwal mingguan tidak valid.', 'VALIDATION_ERROR');
  }
  if (!Array.isArray(holidays) || holidays.some((item) =>
    !validDate(item.date) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 150) ||
    new Set(holidays.map((item) => item.date)).size !== holidays.length) {
    throw fail(400, 'Daftar hari libur tidak valid.', 'VALIDATION_ERROR');
  }
  let connection;
  let stage = 'acquire database connection';
  try {
    connection = await pool.getConnection();
    stage = 'begin transaction';
    await connection.beginTransaction();
    stage = 'update operational settings';
    await connection.execute(
      `UPDATE operational_settings SET timezone = ?, check_in_deadline = ?,
        lateness_tolerance_minutes = ?, check_out_start = ?,
        enforce_check_out_start = COALESCE(?, enforce_check_out_start),
        scan_cooldown_minutes = COALESCE(?, scan_cooldown_minutes),
        scan_welcome_message = COALESCE(?, scan_welcome_message),
        scan_success_message = COALESCE(?, scan_success_message),
        scan_failure_message = COALESCE(?, scan_failure_message),
        updated_by = ?
       WHERE sekolah_id = ?`,
      [
        timezone,
        checkIn,
        tolerance,
        checkOut,
        enforceCheckOutStart,
        scanCooldownMinutes ?? null,
        ...scanMessages,
        req.schoolUser.id,
        req.schoolUser.sekolah_id,
      ],
    );
    if (typeof body.scanner_pin === 'string' && /^\d{4,6}$/.test(body.scanner_pin)) {
      stage = 'update scanner PIN';
      await connection.execute(
        'UPDATE operational_settings SET scanner_pin_hash = ? WHERE sekolah_id = ?',
        [await hashPassword(body.scanner_pin), req.schoolUser.sekolah_id],
      );
    }
    for (const item of schedules) {
      stage = `upsert weekly schedule weekday ${item.weekday}`;
      await connection.execute(
        `INSERT INTO weekly_operational_schedules
          (sekolah_id, weekday, is_working_day, check_in_deadline,
           lateness_tolerance_minutes, check_out_start)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE is_working_day = VALUES(is_working_day),
           check_in_deadline = VALUES(check_in_deadline),
           lateness_tolerance_minutes = VALUES(lateness_tolerance_minutes),
           check_out_start = VALUES(check_out_start)`,
        [req.schoolUser.sekolah_id, item.weekday, Number(item.is_working_day),
          item.check_in_deadline ?? checkIn, item.lateness_tolerance_minutes ?? tolerance,
          item.check_out_start ?? checkOut],
      );
    }
    if (Array.isArray(body.holidays)) {
      stage = 'delete existing school holidays';
      await connection.execute('DELETE FROM school_holidays WHERE sekolah_id = ?', [req.schoolUser.sekolah_id]);
      for (const holiday of holidays) {
        stage = 'insert school holiday';
        await connection.execute(
          `INSERT INTO school_holidays (sekolah_id, holiday_date, name, created_by)
           VALUES (?, ?, ?, ?)`,
          [req.schoolUser.sekolah_id, holiday.date, holiday.name.trim(), req.schoolUser.id],
        );
      }
    }
    const [[activeYear]] = requestedYearLabel
      ? await connection.execute(
        'SELECT id FROM school_academic_years WHERE sekolah_id = ? AND year_label = ? LIMIT 1',
        [req.schoolUser.sekolah_id, requestedYearLabel],
      )
      : await connection.execute(
        'SELECT id FROM school_academic_years WHERE sekolah_id = ? AND is_active = 1 LIMIT 1',
        [req.schoolUser.sekolah_id],
      );
    if (activeYear) {
      const [[savedOperationalSettings]] = await connection.execute(
        'SELECT enforce_check_out_start FROM operational_settings WHERE sekolah_id = ?',
        [req.schoolUser.sekolah_id],
      );
      const settingsSnapshot = validateAcademicYearSettingsSnapshot({
        timezone,
        check_in_deadline: checkIn,
        lateness_tolerance_minutes: tolerance,
        check_out_start: checkOut,
        enforce_check_out_start: enforceCheckOutStart === null
          ? Number(savedOperationalSettings?.enforce_check_out_start ?? 1) !== 0
          : Boolean(enforceCheckOutStart),
        scan_cooldown_minutes: scanCooldownMinutes ?? 5,
        scan_welcome_message: body.scan_welcome_message ?? '',
        scan_success_message: body.scan_success_message ?? '',
        scan_failure_message: body.scan_failure_message ?? '',
        weekly_schedules: schedules,
        holidays,
        participant_overrides: body.participant_overrides ?? [],
        staff_overrides: body.staff_overrides ?? [],
      });
      await connection.execute(
        `INSERT INTO school_academic_year_settings
          (sekolah_id, academic_year_id, settings_json)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE settings_json = VALUES(settings_json)`,
        [req.schoolUser.sekolah_id, activeYear.id, JSON.stringify(settingsSnapshot)],
      );
    }
    stage = 'commit settings transaction';
    await connection.commit();
  } catch (error) {
    let rollbackError;
    if (connection) {
      try {
        await connection.rollback();
      } catch (reason) {
        rollbackError = reason;
      }
    }
    console.error('[school-settings] save failed', {
      stage,
      schoolId: req.schoolUser.sekolah_id,
      userId: req.schoolUser.id,
      error: settingsErrorDetails(error),
      ...(rollbackError ? { rollbackError: settingsErrorDetails(rollbackError) } : {}),
    });
    throw error;
  } finally {
    connection?.release();
  }
  res.json({ message: 'Pengaturan diperbarui.' });
}));

router.post('/settings/scanner-pin/verify', requireSchoolUser,
  requireAnyPermission('scanner.use', 'dashboard.view'), asyncRoute(async (req, res) => {
    const pin = req.body?.pin;
    if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
      throw fail(400, 'PIN harus terdiri dari 4–6 angka.', 'VALIDATION_ERROR');
    }
    const [[settings]] = await pool.execute(
      'SELECT scanner_pin_hash FROM operational_settings WHERE sekolah_id = ?',
      [req.schoolUser.sekolah_id],
    );
    const configuredHash = settings?.scanner_pin_hash;
    const valid = configuredHash
      ? await verifyPassword(pin, configuredHash)
      : pin === '1234';
    if (!valid) throw fail(403, 'PIN scanner tidak benar.', 'INVALID_SCANNER_PIN');
    res.json({ valid: true });
  }));

router.get('/settings/whatsapp-gateway', requireSchoolUser, requirePermission('settings.operational.view'), asyncRoute(async (req, res) => {
  const schoolId = req.schoolUser.sekolah_id;
  const [[settings]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, is_enabled,
            last_test_at, last_test_status, last_test_message
       FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
    [schoolId],
  );
  const [[notificationCounts]] = await pool.execute(
    `SELECT SUM(status = 'pending') AS pending,
            SUM(status = 'sending') AS sending,
            SUM(status = 'failed') AS failed
       FROM participant_late_notifications
      WHERE sekolah_id = ?`,
    [schoolId],
  );
  const [[latestNotificationError]] = await pool.execute(
    `SELECT last_error FROM participant_late_notifications
      WHERE sekolah_id = ? AND status = 'failed' AND last_error IS NOT NULL
      ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [schoolId],
  );
  const participantScope = classroomScope(req.schoolUser, 'p');
  const [[participantsWithoutPhone]] = await pool.execute(
    `SELECT COUNT(*) AS total FROM participants p
      WHERE p.sekolah_id = ? AND p.is_active = TRUE
        ${participantScope.sql}
        AND (p.participant_phone IS NULL OR p.participant_phone = '')`,
    [schoolId, ...participantScope.params],
  );
  res.json({
    settings: {
      endpoint_url: settings?.endpoint_url ?? '',
      is_enabled: Boolean(settings?.is_enabled),
      is_configured: Boolean(settings?.endpoint_url && settings?.token_ciphertext),
      token_hint: settings?.token_ciphertext ? 'Token tersimpan aman' : '',
      last_test_at: settings?.last_test_at ?? null,
      last_test_status: settings?.last_test_status ?? null,
      last_test_message: settings?.last_test_message ?? null,
      late_notifications: {
        pending: Number(notificationCounts?.pending ?? 0),
        sending: Number(notificationCounts?.sending ?? 0),
        failed: Number(notificationCounts?.failed ?? 0),
        participants_without_phone: Number(participantsWithoutPhone?.total ?? 0),
        latest_error: latestNotificationError?.last_error ?? null,
      },
    },
  });
}));

router.put('/settings/whatsapp-gateway', requireSchoolUser, requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
  const settings = validateSchoolGatewaySettings(req.body ?? {});
  const [[existing]] = await pool.execute(
    `SELECT token_ciphertext, token_iv, token_auth_tag
       FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  const encrypted = settings.token
    ? encryptGatewayToken(settings.token)
    : existing?.token_ciphertext
      ? {
        ciphertext: existing.token_ciphertext,
        iv: existing.token_iv,
        authTag: existing.token_auth_tag,
      }
      : null;
  if (settings.isEnabled && !encrypted) {
    throw fail(400, 'Masukkan token gateway sebelum mengaktifkannya.', 'VALIDATION_ERROR');
  }
  await pool.execute(
    `INSERT INTO school_whatsapp_gateway_config
      (sekolah_id, endpoint_url, token_ciphertext, token_iv, token_auth_tag, is_enabled,
       last_test_at, last_test_status, last_test_message)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
     ON DUPLICATE KEY UPDATE endpoint_url = VALUES(endpoint_url),
       token_ciphertext = VALUES(token_ciphertext), token_iv = VALUES(token_iv),
       token_auth_tag = VALUES(token_auth_tag), is_enabled = VALUES(is_enabled),
       last_test_at = NULL, last_test_status = NULL, last_test_message = NULL`,
    [req.schoolUser.sekolah_id, settings.endpointUrl, encrypted?.ciphertext ?? null,
      encrypted?.iv ?? null, encrypted?.authTag ?? null, Number(settings.isEnabled)],
  );
  res.json({ message: 'Pengaturan WhatsApp sekolah disimpan.' });
}));

router.post('/settings/whatsapp-gateway/test', requireSchoolUser, requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
  const phone = normalizeWhatsappPhone(req.body?.phone);
  if (!phone) throw fail(400, 'Nomor WhatsApp uji coba tidak valid.', 'VALIDATION_ERROR');
  const [[gateway]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, token_iv, token_auth_tag
       FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  let status = 'failed';
  let message = 'Gateway WhatsApp sekolah belum dikonfigurasi.';
  if (gateway?.endpoint_url && gateway.token_ciphertext) {
    try {
      const delivery = await sendWhatsappMessage(
        gateway.endpoint_url,
        decryptGatewayToken(gateway),
        phone,
        'Uji koneksi gateway WhatsApp sekolah. Jika pesan ini diterima, gateway siap digunakan.',
      );
      status = delivery.deliveryConfirmed ? 'success' : 'accepted';
      message = delivery.deliveryConfirmed
        ? `Gateway mengonfirmasi pesan delivered (HTTP ${delivery.statusCode}).`
        : `Gateway menerima permintaan (HTTP ${delivery.statusCode}), tetapi belum mengonfirmasi pesan delivered.${delivery.detail ? ` Respons: ${delivery.detail}` : ''}`;
    } catch (error) {
      message = error instanceof Error ? error.message.slice(0, 500) : 'Pengiriman pesan uji gagal.';
    }
  }
  await pool.execute(
    `INSERT INTO school_whatsapp_gateway_config
      (sekolah_id, last_test_at, last_test_status, last_test_message)
     VALUES (?, UTC_TIMESTAMP(), ?, ?)
     ON DUPLICATE KEY UPDATE last_test_at = VALUES(last_test_at),
       last_test_status = VALUES(last_test_status), last_test_message = VALUES(last_test_message)`,
    [req.schoolUser.sekolah_id, status, message],
  );
  const [[log]] = await pool.execute(
    `SELECT last_test_at, last_test_status, last_test_message
       FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  res.json({ log });
}));

router.post('/settings/whatsapp-gateway/retry-failed', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const [[gateway]] = await pool.execute(
      `SELECT is_enabled, endpoint_url, token_ciphertext
         FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    if (!gateway?.is_enabled || !gateway.endpoint_url || !gateway.token_ciphertext) {
      throw fail(409, 'Aktifkan dan simpan gateway WhatsApp sebelum mencoba ulang notifikasi.', 'CONFIGURATION_ERROR');
    }
    const [result] = await pool.execute(
      `UPDATE participant_late_notifications
          SET status = 'pending', attempts = 0, next_attempt_at = UTC_TIMESTAMP(),
              last_error = NULL, sent_at = NULL
        WHERE sekolah_id = ? AND status = 'failed'`,
      [req.schoolUser.sekolah_id],
    );
    res.json({
      requeued: result.affectedRows,
      message: result.affectedRows
        ? `${result.affectedRows} notifikasi dijadwalkan untuk dicoba ulang.`
        : 'Tidak ada notifikasi gagal yang perlu dicoba ulang.',
    });
  }));

router.delete('/settings/whatsapp-gateway', requireSchoolUser, requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
  await pool.execute(
    `DELETE FROM school_whatsapp_gateway_config WHERE sekolah_id = ?`,
    [req.schoolUser.sekolah_id],
  );
  res.json({ message: 'Konfigurasi WhatsApp sekolah dihapus.' });
}));

router.get('/settings/google-sheets', requireSchoolUser,
  requirePermission('settings.operational.view'), asyncRoute(async (req, res) => {
    const [[settings]] = await pool.execute(
      `SELECT c.web_app_url, c.token_ciphertext, c.is_enabled,
              s.last_success_at, s.last_error
         FROM school_google_sheets_config c
         LEFT JOIN school_google_sheets_sync_state s ON s.sekolah_id = c.sekolah_id
        WHERE c.sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    const [[permissionCount]] = await pool.execute(
      `SELECT COUNT(*) AS jumlah
         FROM attendance_logs
        WHERE sekolah_id = ?
          AND event_type IN ('permission_out', 'permission_in')`,
      [req.schoolUser.sekolah_id],
    );
    res.json({
      settings: {
        web_app_url: settings?.web_app_url ?? '',
        is_enabled: Boolean(settings?.is_enabled),
        is_configured: Boolean(settings?.web_app_url && settings?.token_ciphertext),
        secret_hint: settings?.token_ciphertext ? 'Secret tersimpan terenkripsi' : '',
        last_sync_at: settings?.last_success_at ?? null,
        sync_error: settings?.last_error ?? null,
        permission_record_count: Number(permissionCount?.jumlah ?? 0),
      },
    });
  }));

router.put('/settings/google-sheets', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    if (typeof body.is_enabled !== 'boolean') {
      throw fail(400, 'Status aktif Google Sheets tidak valid.', 'VALIDATION_ERROR');
    }
    const [[existing]] = await pool.execute(
      `SELECT web_app_url, token_ciphertext, token_iv, token_auth_tag, is_enabled
         FROM school_google_sheets_config WHERE sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    const rawUrl = typeof body.web_app_url === 'string' ? body.web_app_url.trim() : '';
    const webAppUrl = rawUrl
      ? validateAppsScriptWebAppUrl(rawUrl)
      : existing?.web_app_url ?? '';
    const sharedSecret = typeof body.shared_secret === 'string' ? body.shared_secret : '';
    if (sharedSecret && (sharedSecret.length < 24 || sharedSecret.length > 500)) {
      throw fail(400, 'Secret Google Sheets harus berisi 24–500 karakter.', 'VALIDATION_ERROR');
    }
    const encrypted = sharedSecret
      ? encryptGatewayToken(sharedSecret)
      : existing?.token_ciphertext
        ? {
          ciphertext: existing.token_ciphertext,
          iv: existing.token_iv,
          authTag: existing.token_auth_tag,
        }
        : null;
    if (body.is_enabled && (!webAppUrl || !encrypted)) {
      throw fail(400, 'Masukkan URL Apps Script dan secret sebelum mengaktifkan sinkronisasi.', 'VALIDATION_ERROR');
    }
    if (!webAppUrl || !encrypted) {
      await pool.execute('DELETE FROM school_google_sheets_config WHERE sekolah_id = ?', [
        req.schoolUser.sekolah_id,
      ]);
      return res.json({
        settings: {
          web_app_url: '', is_enabled: false, is_configured: false, secret_hint: '',
          last_sync_at: null, sync_error: null,
        },
      });
    }
    await pool.execute(
      `INSERT INTO school_google_sheets_config
        (sekolah_id, web_app_url, token_ciphertext, token_iv, token_auth_tag, is_enabled)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE web_app_url = VALUES(web_app_url),
         token_ciphertext = VALUES(token_ciphertext), token_iv = VALUES(token_iv),
         token_auth_tag = VALUES(token_auth_tag), is_enabled = VALUES(is_enabled)`,
      [req.schoolUser.sekolah_id, webAppUrl, encrypted.ciphertext,
        encrypted.iv, encrypted.authTag, Number(body.is_enabled)],
    );
    const resetSyncCursor = !existing
      || webAppUrl !== existing.web_app_url
      || Boolean(sharedSecret)
      || (body.is_enabled && !Boolean(Number(existing.is_enabled)));
    await pool.execute(
      `INSERT INTO school_google_sheets_sync_state (sekolah_id)
       VALUES (?)
       ON DUPLICATE KEY UPDATE
         last_synced_id = IF(?, 0, last_synced_id),
         last_attempt_at = IF(?, NULL, last_attempt_at),
         last_success_at = IF(?, NULL, last_success_at),
         last_error = IF(?, NULL, last_error)`,
      [req.schoolUser.sekolah_id, Number(resetSyncCursor), Number(resetSyncCursor),
        Number(resetSyncCursor), Number(resetSyncCursor)],
    );
    const [[syncState]] = await pool.execute(
      `SELECT last_success_at, last_error
         FROM school_google_sheets_sync_state WHERE sekolah_id = ?`,
      [req.schoolUser.sekolah_id],
    );
    res.json({
      settings: {
        web_app_url: webAppUrl,
        is_enabled: body.is_enabled,
        is_configured: true,
        secret_hint: 'Secret tersimpan terenkripsi',
        last_sync_at: syncState?.last_success_at ?? null,
        sync_error: syncState?.last_error ?? null,
      },
    });
  }));

router.post('/settings/google-sheets/resync', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const [[settings]] = await pool.execute(
      `SELECT web_app_url, token_ciphertext
         FROM school_google_sheets_config
        WHERE sekolah_id = ? AND is_enabled = TRUE`,
      [req.schoolUser.sekolah_id],
    );
    if (!settings?.web_app_url || !settings?.token_ciphertext) {
      throw fail(409, 'Aktifkan Google Sheets sebelum mengirim ulang riwayat.', 'SYNC_NOT_CONFIGURED');
    }
    const connection = await pool.getConnection();
    const lockName = `google-sheets-${req.schoolUser.sekolah_id}`;
    let locked = false;
    try {
      const [[lock]] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
      locked = Number(lock?.acquired) === 1;
      if (!locked) {
        throw fail(409, 'Sinkronisasi sedang berjalan. Coba kirim ulang riwayat kembali sebentar lagi.', 'SYNC_IN_PROGRESS');
      }
      await connection.execute(
        `INSERT INTO school_google_sheets_sync_state (sekolah_id)
         VALUES (?)
         ON DUPLICATE KEY UPDATE last_synced_id = 0, last_attempt_at = NULL,
           last_success_at = NULL, last_error = NULL`,
        [req.schoolUser.sekolah_id],
      );
    } finally {
      try {
        if (locked) await connection.execute('SELECT RELEASE_LOCK(?)', [lockName]);
      } finally {
        connection.release();
      }
    }
    res.json({
      settings: {
        web_app_url: settings.web_app_url,
        is_enabled: true,
        is_configured: true,
        secret_hint: 'Secret tersimpan terenkripsi',
        last_sync_at: null,
        sync_error: null,
      },
    });
  }));

router.post('/settings/google-sheets/resync-permissions', requireSchoolUser,
  requirePermission('settings.operational.edit'), asyncRoute(async (req, res) => {
    const [[settings]] = await pool.execute(
      `SELECT web_app_url, token_ciphertext
         FROM school_google_sheets_config
        WHERE sekolah_id = ? AND is_enabled = TRUE`,
      [req.schoolUser.sekolah_id],
    );
    if (!settings?.web_app_url || !settings?.token_ciphertext) {
      throw fail(409, 'Aktifkan Google Sheets sebelum mengirim ulang izin.', 'SYNC_NOT_CONFIGURED');
    }
    const [rows] = await pool.execute(
      `SELECT id_unik FROM attendance_logs
        WHERE sekolah_id = ?
          AND event_type IN ('permission_out', 'permission_in')
        ORDER BY id ASC`,
      [req.schoolUser.sekolah_id],
    );
    if (!rows.length) {
      throw fail(404, 'Belum ada record Izin Keluar atau Masuk Kembali untuk dikirim.', 'NO_PERMISSION_RECORDS');
    }
    for (let index = 0; index < rows.length; index += 100) {
      await sendAttendanceToGoogleSheets({
        schoolId: req.schoolUser.sekolah_id,
        ids: rows.slice(index, index + 100).map((row) => row.id_unik),
      });
    }
    await pool.execute(
      `INSERT INTO school_google_sheets_sync_state (sekolah_id)
       VALUES (?) ON DUPLICATE KEY UPDATE
         last_attempt_at = UTC_TIMESTAMP(),
         last_success_at = UTC_TIMESTAMP(),
         last_error = NULL`,
      [req.schoolUser.sekolah_id],
    );
    res.json({
      sent_count: rows.length,
      message: `${rows.length} record izin berhasil dikirim ke Google Sheets.`,
    });
  }));

router.get('/backup/export', requireSchoolUser, asyncRoute(async (req, res) => {
  requireSchoolAdmin(req);
  const backup = await createSchoolDatabaseBackup(req.schoolUser.sekolah_id);
  res.set('Cache-Control', 'no-store');
  res.attachment(`ruang-hadir-school-${req.schoolUser.school_code}-backup-${new Date().toISOString().slice(0, 10)}.json`);
  res.type('application/json').send(JSON.stringify(backup));
}));

router.post(
  '/backup/restore',
  requireSchoolUser,
  (req, res, next) => { try { requireSchoolAdmin(req); next(); } catch (error) { next(error); } },
  express.raw({ type: 'application/json', limit: '100mb' }),
  asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      throw fail(400, 'Pilih file backup JSON yang valid.', 'INVALID_BACKUP');
    }
    const connection = await pool.getConnection();
    try {
      const result = await restoreDatabaseBackup(
        connection,
        req.body,
        'school',
        req.schoolUser.sekolah_id,
      );
      res.json({
        ...result,
        message: 'Data operasional sekolah berhasil dipulihkan. Akun dan langganan tidak diubah.',
      });
    } finally {
      connection.release();
    }
  }),
);

router.get('/billing', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  const [[school]] = await pool.execute(
    `SELECT subscription_status, trial_ends_at, subscription_expires_at, billing_email
       FROM schools WHERE id = ?`,
    [req.schoolUser.sekolah_id],
  );
  const [[prices]] = await pool.execute(
    'SELECT monthly_price, lifetime_price FROM platform_billing_settings WHERE id = 1',
  );
  const [orders] = await pool.execute(
    `SELECT o.order_id, o.provider, o.plan, o.amount, o.payment_method, o.status,
            o.checkout_url, o.expires_at, o.paid_at, o.created_at,
            p.status AS proof_status, p.review_note
       FROM subscription_payment_orders o
       LEFT JOIN qris_payment_proofs p ON p.order_id = o.order_id
      WHERE o.sekolah_id = ? AND o.hidden_at IS NULL
      ORDER BY o.created_at DESC LIMIT 10`,
    [req.schoolUser.sekolah_id],
  );
  const paymentSettings = await getPlatformPaymentSettings();
  const [[qrisSettings]] = await pool.execute(
    'SELECT image_mime_type, image_data FROM platform_qris_settings WHERE id = 1',
  );
  const qrisImage = qrisSettings?.image_data ? Buffer.from(qrisSettings.image_data) : null;
  res.json({
    billing_email: school.billing_email,
    subscription: {
      status: school.subscription_status,
      trial_ends_at: school.trial_ends_at,
      expires_at: school.subscription_expires_at,
      expired: req.schoolUser.subscription_expired,
    },
    prices: {
      monthly: Number(prices?.monthly_price ?? 50000),
      lifetime: Number(prices?.lifetime_price ?? 1000000),
    },
    providers: {
      xendit: paymentSettings.xendit.active,
      duitku: paymentSettings.duitku.active,
      kasera: paymentSettings.kasera.active,
      qris: Boolean(qrisImage?.length),
    },
    qris_image_data_url: qrisImage?.length
      ? `data:${qrisSettings.image_mime_type};base64,${qrisImage.toString('base64')}`
      : '',
    orders: orders.map((order) => ({ ...order, amount: Number(order.amount) })),
  });
}));

router.delete('/billing/orders/:orderId', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  const orderId = string(req.params.orderId, 'order_id', 50);
  const [result] = await pool.execute(
    `UPDATE subscription_payment_orders
        SET hidden_at = CURRENT_TIMESTAMP
      WHERE sekolah_id = ? AND order_id = ? AND hidden_at IS NULL`,
    [req.schoolUser.sekolah_id, orderId],
  );
  if (!result.affectedRows) throw fail(404, 'Tagihan tidak ditemukan.', 'NOT_FOUND');
  res.status(204).end();
}));

router.put('/billing/email', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  const value = req.body?.billing_email;
  if (typeof value !== 'string' || value.length > 254) {
    throw fail(400, 'Email tagihan tidak valid.', 'VALIDATION_ERROR');
  }
  const billingEmail = value.trim();
  if (billingEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingEmail)) {
    throw fail(400, 'Email tagihan harus berupa alamat email yang valid.', 'VALIDATION_ERROR');
  }
  await pool.execute(
    'UPDATE schools SET billing_email = ? WHERE id = ?',
    [billingEmail || null, req.schoolUser.sekolah_id],
  );
  res.json({
    billing_email: billingEmail,
    message: billingEmail
      ? 'Email tagihan Kasera berhasil disimpan. Notifikasi tagihan tetap dikirim melalui WhatsApp.'
      : 'Email tagihan Kasera dihapus.',
  });
}));

router.get('/billing/payment-methods', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  if (req.query.provider !== 'duitku' ||
      !['monthly', 'lifetime'].includes(String(req.query.plan))) {
    throw fail(400, 'Provider atau paket pembayaran tidak valid.', 'VALIDATION_ERROR');
  }
  const [[prices]] = await pool.execute(
    'SELECT monthly_price, lifetime_price FROM platform_billing_settings WHERE id = 1',
  );
  const amount = Number(req.query.plan === 'lifetime'
    ? prices?.lifetime_price ?? 1000000
    : prices?.monthly_price ?? 50000);
  res.json({ payment_methods: await getDuitkuPaymentMethods(amount) });
}));

router.post('/billing/orders', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  const { provider, plan, payment_method: paymentMethod, email } = req.body ?? {};
  if (!['xendit', 'duitku', 'kasera', 'qris'].includes(provider) ||
      !['monthly', 'lifetime'].includes(plan) ||
      typeof email !== 'string' || email.length > 255 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw fail(400, 'Provider, paket, dan email pembayaran harus valid.', 'VALIDATION_ERROR');
  }
  if (provider === 'kasera' && email.trim().length > 254) {
    throw fail(400, 'Email pembayaran Kasera maksimal 254 karakter.', 'VALIDATION_ERROR');
  }
  if (req.schoolUser.subscription_status === 'lifetime') {
    throw fail(409, 'Sekolah sudah memiliki langganan Lifetime.', 'ALREADY_LIFETIME');
  }
  if (provider === 'duitku' &&
      (typeof paymentMethod !== 'string' || !/^[A-Za-z0-9]{1,20}$/.test(paymentMethod))) {
    throw fail(400, 'Pilih metode pembayaran Duitku.', 'VALIDATION_ERROR');
  }
  if (provider !== 'duitku' && paymentMethod !== undefined) {
    throw fail(400, 'Metode pembayaran hanya berlaku untuk Duitku.', 'VALIDATION_ERROR');
  }
  let qrisImage = null;
  let qrisMimeType = null;
  if (provider === 'qris') {
    const [[qrisSettings]] = await pool.execute(
      'SELECT image_mime_type, image_data FROM platform_qris_settings WHERE id = 1',
    );
    qrisImage = qrisSettings?.image_data ? Buffer.from(qrisSettings.image_data) : null;
    qrisMimeType = qrisSettings?.image_mime_type ?? null;
    if (!qrisImage?.length) {
      throw fail(409, 'Pembayaran QRIS belum tersedia.', 'PAYMENT_METHOD_UNAVAILABLE');
    }
  }
  const [[prices]] = await pool.execute(
    'SELECT monthly_price, lifetime_price FROM platform_billing_settings WHERE id = 1',
  );
  const amount = Number(plan === 'lifetime'
    ? prices?.lifetime_price ?? 1000000
    : prices?.monthly_price ?? 50000);
  if (provider === 'kasera' && amount > 1000000) {
    throw fail(400, 'Kasera mensyaratkan informasi pengiriman untuk nominal di atas Rp1.000.000; gunakan provider lain untuk tagihan ini.', 'PAYMENT_AMOUNT_UNSUPPORTED');
  }
  if (provider === 'duitku') {
    const methods = await getDuitkuPaymentMethods(amount);
    if (!methods.some((method) => method.code === paymentMethod)) {
      throw fail(400, 'Metode pembayaran Duitku tidak tersedia untuk paket ini.', 'PAYMENT_METHOD_UNAVAILABLE');
    }
  }

  const id = randomUUID();
  const orderId = `RH-${randomUUID()}`;
  const order = {
    id,
    order_id: orderId,
    provider,
    plan,
    amount,
    payment_method: provider === 'duitku' ? paymentMethod : null,
  };
  await pool.execute(
    `INSERT INTO subscription_payment_orders
      (id, sekolah_id, order_id, provider, plan, amount, payment_method, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [id, req.schoolUser.sekolah_id, orderId, provider, plan, amount, order.payment_method],
  );
  if (provider === 'qris') {
    res.status(201).json({
      order_id: orderId,
      provider,
      plan,
      amount,
      checkout_url: null,
      expires_at: null,
      qris_image_data_url: `data:${qrisMimeType};base64,${qrisImage.toString('base64')}`,
    });
    return;
  }
  try {
    const payment = await createProviderPayment({
      order,
      school: { id: req.schoolUser.sekolah_id, name: req.schoolUser.school_name },
      payerName: req.schoolUser.display_name,
      email: email.trim(),
      phone: req.schoolUser.whatsapp_phone,
    });
    await pool.execute(
      `UPDATE subscription_payment_orders
          SET checkout_url = ?, provider_reference = ?, expires_at = ?
        WHERE id = ? AND sekolah_id = ? AND status = 'pending'`,
      [payment.checkoutUrl, payment.reference, payment.expiresAt,
        id, req.schoolUser.sekolah_id],
    );
    res.status(201).json({
      order_id: orderId,
      provider,
      plan,
      amount,
      checkout_url: payment.checkoutUrl,
      expires_at: payment.expiresAt,
    });
  } catch (error) {
    await pool.execute(
      `UPDATE subscription_payment_orders SET status = 'failed'
        WHERE id = ? AND sekolah_id = ? AND status = 'pending'`,
      [id, req.schoolUser.sekolah_id],
    );
    throw error;
  }
}));

router.post('/billing/orders/:orderId/qris-proof', requireSchoolUser, asyncRoute(async (req, res) => {
  requireBillingAdmin(req);
  const orderId = string(req.params.orderId, 'order_id', 50);
  const { mimeType, data } = parseImageDataUrl(req.body?.image_data_url, 'Bukti pembayaran');
  await inTransaction(async (connection) => {
    const [[order]] = await connection.execute(
      `SELECT provider, status FROM subscription_payment_orders
        WHERE order_id = ? AND sekolah_id = ? FOR UPDATE`,
      [orderId, req.schoolUser.sekolah_id],
    );
    if (!order) throw fail(404, 'Tagihan tidak ditemukan.', 'NOT_FOUND');
    if (order.provider !== 'qris') {
      throw fail(400, 'Tagihan ini bukan pembayaran QRIS.', 'VALIDATION_ERROR');
    }
    if (order.status !== 'pending') {
      throw fail(409, 'Tagihan ini sudah tidak dapat menerima bukti pembayaran.', 'PAYMENT_ORDER_CONFLICT');
    }
    const [[existingProof]] = await connection.execute(
      'SELECT status FROM qris_payment_proofs WHERE order_id = ? FOR UPDATE',
      [orderId],
    );
    if (existingProof) {
      throw fail(409, 'Bukti pembayaran sudah dikirim untuk tagihan ini.', 'QRIS_PROOF_CONFLICT');
    }
    await connection.execute(
      `INSERT INTO qris_payment_proofs
        (order_id, sekolah_id, proof_mime_type, proof_data, status)
       VALUES (?, ?, ?, ?, 'pending')`,
      [orderId, req.schoolUser.sekolah_id, mimeType, data],
    );
  });
  res.status(201).json({ status: 'pending', message: 'Bukti pembayaran berhasil dikirim untuk ditinjau.' });
}));

router.get('/devices', requireSchoolUser, requirePermission('scanner.use'), asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT id, device_name, is_active, last_synced_at, created_at
       FROM scanner_devices WHERE sekolah_id = ? ORDER BY id`,
    [req.schoolUser.sekolah_id],
  );
  res.json({ devices: rows });
}));

router.post('/devices', requireSchoolUser, requirePermission('scanner.use'), asyncRoute(async (req, res) => {
  requireFields(req.body, ['device_name']);
  const name = string(req.body.device_name, 'device_name', 120);
  const { apiKey, hash } = createDeviceApiKey();
  const [result] = await pool.execute(
    `INSERT INTO scanner_devices (sekolah_id, device_name, api_key_hash)
     VALUES (?, ?, ?)`,
    [req.schoolUser.sekolah_id, name, hash],
  );
  res.status(201).json({
    device: { id: String(result.insertId), device_name: name, is_active: true },
    api_key: apiKey,
    warning: 'Simpan API key sekarang; nilainya tidak ditampilkan lagi.',
  });
}));

router.post('/devices/:id/revoke', requireSchoolUser, requirePermission('scanner.use'), asyncRoute(async (req, res) => {
  const [result] = await pool.execute(
    'UPDATE scanner_devices SET is_active = FALSE WHERE sekolah_id = ? AND id = ?',
    [req.schoolUser.sekolah_id, req.params.id],
  );
  if (!result.affectedRows) throw fail(404, 'Perangkat tidak ditemukan.', 'NOT_FOUND');
  res.json({ message: 'Kunci perangkat telah dicabut.' });
}));

const syncPermissionBatch = asyncRoute(async (req, res) => {
  const schoolId = req.schoolUser?.sekolah_id ?? req.device?.sekolah_id;
  const deviceId = req.device?.id ?? null;
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
    throw fail(400, 'records harus berisi 1–100 izin.', 'VALIDATION_ERROR');
  }
  const acceptedIds = [];
  const rejectedIds = [];
  const rejected = [];
  const seen = new Set();
  const settings = await loadAttendanceSettings(schoolId);
  for (const record of records) {
    const id = record?.id_unik;
    const eventType = record?.event_type ?? record?.jenis_absen;
    const participantId = record?.participant_id ?? record?.id_peserta;
    const scanMethod = record?.scan_method ?? 'SCAN_QR';
    if (typeof id !== 'string' || !UUID.test(id)) {
      if (id) rejectedIds.push(id);
      rejected.push({ id_unik: id ?? null, reason: 'invalid_id' });
      continue;
    }
    if (seen.has(id)) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'duplicate_in_batch' });
      continue;
    }
    seen.add(id);
    if (!['permission_out', 'permission_in'].includes(eventType) ||
        !['SCAN_QR', 'MANUAL_INPUT'].includes(scanMethod) ||
        typeof record.client_timestamp !== 'string' ||
        !/(?:Z|[+-]\d{2}:\d{2})$/i.test(record.client_timestamp) ||
        !Number.isFinite(Date.parse(record.client_timestamp))) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'invalid_record' });
      continue;
    }
    try {
      let participantRows = [];
      if (/^[1-9]\d*$/.test(String(participantId ?? ''))) {
        [participantRows] = await pool.execute(
        `SELECT p.id, p.participant_code, p.full_name, c.name AS classroom_name
           FROM participants p
           JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
          WHERE p.sekolah_id = ? AND p.id = ? AND p.is_active = TRUE`,
        [schoolId, participantId],
        );
      }
      if (!participantRows.length) {
        const participantCode = String(record.participant_code ?? record.qr_code ?? '').trim();
        if (participantCode) {
          [participantRows] = await pool.execute(
            `SELECT p.id, p.participant_code, p.full_name, c.name AS classroom_name
               FROM participants p
               JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
              WHERE p.sekolah_id = ? AND p.is_active = TRUE
                AND (p.participant_code = ? OR p.qr_code = ?)
              LIMIT 1`,
            [schoolId, participantCode, participantCode],
          );
        }
      }
      if (!participantRows.length) {
        const participantName = String(record.participant_name ?? '').trim();
        if (participantName) {
          [participantRows] = await pool.execute(
            `SELECT p.id, p.participant_code, p.full_name, c.name AS classroom_name
               FROM participants p
               JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
              WHERE p.sekolah_id = ? AND p.is_active = TRUE
                AND UPPER(TRIM(p.full_name)) = UPPER(TRIM(?))
              LIMIT 2`,
            [schoolId, participantName],
          );
          if (participantRows.length > 1) participantRows = [];
        }
      }
      if (!participantRows.length) throw new Error('participant_not_found');
      const participant = participantRows[0];
      const calculation = calculateAttendance({
        eventType,
        clientTimestamp: record.client_timestamp,
        participantId: participant.id,
        settings,
      });
      if (calculation.date !== record.attendance_date) {
        throw fail(400, 'Jam absensi harus berada pada tanggal yang dipilih.', 'VALIDATION_ERROR');
      }
      if (!calculation.status) throw new Error(calculation.reason);
      const timestamp = new Date(record.client_timestamp).toISOString()
        .slice(0, 23).replace('T', ' ');
      await inTransaction(async (connection) => {
        const [existing] = await connection.execute(
          `SELECT id FROM attendance_logs
            WHERE sekolah_id = ? AND id_unik = ? FOR UPDATE`,
          [schoolId, id],
        );
        if (eventType === 'permission_in') {
          const [[openPermissionOut]] = await connection.execute(
            `SELECT id, client_timestamp_utc
               FROM attendance_logs
              WHERE sekolah_id = ? AND participant_id = ?
                AND attendance_date = ? AND event_type = 'permission_out'
              ORDER BY client_timestamp_utc DESC, id DESC
              LIMIT 1 FOR UPDATE`,
            [schoolId, participant.id, calculation.date],
          );
          if (!openPermissionOut) {
            throw new Error('permission_in_without_permission_out');
          }
          const [[laterPermissionIn]] = await connection.execute(
            `SELECT id
               FROM attendance_logs
              WHERE sekolah_id = ? AND participant_id = ?
                AND attendance_date = ? AND event_type = 'permission_in'
                AND client_timestamp_utc > ?
              ORDER BY client_timestamp_utc ASC, id ASC
              LIMIT 1 FOR UPDATE`,
            [schoolId, participant.id, calculation.date,
              openPermissionOut.client_timestamp_utc],
          );
          if (laterPermissionIn) {
            throw new Error('permission_already_returned');
          }
        }
        if (existing.length) return;
        await connection.execute(
          `INSERT INTO attendance_logs
            (sekolah_id, id_unik, participant_id, device_id, recorded_by,
             participant_code_snapshot, participant_name_snapshot, classroom_name_snapshot,
             attendance_date, event_type, client_timestamp_utc, attendance_status,
             late_minutes, scan_method)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [schoolId, id, participant.id, deviceId, req.schoolUser?.id ?? null,
            participant.participant_code, participant.full_name, participant.classroom_name,
            calculation.date, eventType, timestamp, calculation.status, 0, scanMethod],
        );
      });
      acceptedIds.push(id);
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY') {
        const [existing] = await pool.execute(
          `SELECT id FROM attendance_logs
            WHERE sekolah_id = ? AND id_unik = ?`,
          [schoolId, id],
        );
        if (existing.length) {
          acceptedIds.push(id);
          continue;
        }
      }
      if (error?.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
        rejectedIds.push(id);
        rejected.push({
          id_unik: id,
          reason: 'database_status_constraint',
        });
        continue;
      }
      console.warn('Permission attendance rejected', {
        schoolId,
        id,
        eventType,
        participantId,
        reason: error?.code ?? error?.message ?? 'invalid_record',
      });
      rejectedIds.push(id);
      const knownReasons = [
        'participant_not_found',
        'non_working_day',
        'daily_duplicate',
        'permission_in_without_permission_out',
        'permission_already_returned',
      ];
      rejected.push({
        id_unik: id,
        reason: knownReasons.includes(error.message) ? error.message : 'invalid_record',
      });
    }
  }
  res.json({ accepted_ids: acceptedIds, ignored_ids: [], rejected_ids: rejectedIds, rejected });
});

const syncAttendanceBatch = asyncRoute(async (req, res) => {
  const schoolId = req.schoolUser?.sekolah_id ?? req.device.sekolah_id;
  const deviceId = req.device?.id ?? null;
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
    throw fail(400, 'records harus berisi 1–100 scan.', 'VALIDATION_ERROR');
  }
  const acceptedIds = [];
  const rejectedIds = [];
  const ignoredIds = [];
  const ignored = [];
  const rejected = [];
  const settings = await loadAttendanceSettings(schoolId);
  const cooldownMinutes = Number(settings.scan_cooldown_minutes ?? 5);
  if (!Number.isInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 60) {
    throw fail(500, 'Jeda scan pada pengaturan sekolah tidak valid.', 'CONFIGURATION_ERROR');
  }
  const seen = new Set();
  for (const record of records) {
    const id = record?.id_unik;
    if (typeof id !== 'string' || !UUID.test(id)) {
      if (id) rejectedIds.push(id);
      rejected.push({ id_unik: id ?? null, reason: 'invalid_id' });
      continue;
    }
    if (seen.has(id)) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'duplicate_in_batch' });
      continue;
    }
    seen.add(id);
    const eventType = record.event_type ?? record.jenis_absen;
    const participantId = record.participant_id ?? record.id_peserta;
    const personType = record.person_type ?? 'participant';
    const scanMethod = record.scan_method ?? 'SCAN_QR';
    if (!['check_in', 'check_out', 'permission_check_out', 'permission_out', 'permission_in'].includes(eventType) ||
        !['participant', 'employee'].includes(personType) ||
        (personType === 'employee'
          ? !UUID.test(String(participantId ?? '')) && !/^[1-9]\d*$/.test(String(participantId ?? ''))
          : !/^[1-9]\d*$/.test(String(participantId ?? ''))) ||
        !['SCAN_QR', 'MANUAL_INPUT'].includes(scanMethod) ||
        typeof record.client_timestamp !== 'string' ||
        !/(?:Z|[+-]\d{2}:\d{2})$/i.test(record.client_timestamp) ||
        !Number.isFinite(Date.parse(record.client_timestamp))) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'invalid_record' });
      continue;
    }
    try {
      if (personType === 'employee') {
        const isLegacyEmployee = !UUID.test(String(participantId));
        const [employeeRows] = isLegacyEmployee
          ? await pool.execute(
            `SELECT u.id, u.display_name AS name, u.qr_code, u.classroom_id
               FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
              WHERE u.sekolah_id = ? AND u.id = ? AND u.is_active = TRUE
                AND r.role_key <> 'admin-sekolah'`,
            [schoolId, participantId],
          )
          : await pool.execute(
            `SELECT id, name, qr_code, is_active
               FROM employees
              WHERE sekolah_id = ? AND id = ?`,
            [schoolId, participantId],
          );
        if (!employeeRows.length) throw new Error('employee_not_found');
        const employee = employeeRows[0];
        if (!isLegacyEmployee && !Boolean(Number(employee.is_active))) {
          const rosterState = await activeAcademicYearRosterState(schoolId, 'employees');
          const [[yearMember]] = rosterState?.initialized
            ? await pool.execute(
              `SELECT is_active FROM school_academic_year_roster
                WHERE sekolah_id = ? AND academic_year_id = ?
                  AND person_type = 'employee' AND person_id = ?`,
              [schoolId, rosterState.academicYearId, String(employee.id)],
            )
            : [[]];
          if (!Boolean(Number(yearMember?.is_active))) throw new Error('employee_not_found');
        }
        if (isLegacyEmployee && req.schoolUser?.classroom_id != null &&
            String(employee.classroom_id) !== String(req.schoolUser.classroom_id)) {
          throw new Error('employee_not_found');
        }
        const attendanceTable = isLegacyEmployee
          ? 'employee_attendance_logs' : 'employee_attendance_records';
        const attendanceEmployeeId = isLegacyEmployee ? 'user_id' : 'employee_id';
        const calculation = calculateAttendance({
          eventType,
          clientTimestamp: record.client_timestamp,
          employeeId: employee.id,
          settings,
        });
        if (!calculation.status) throw new Error(calculation.reason);
        const timestamp = new Date(record.client_timestamp).toISOString()
          .slice(0, 23).replace('T', ' ');
        const cooldownThreshold = new Date(
          Date.parse(record.client_timestamp) - cooldownMinutes * 60_000,
        ).toISOString().slice(0, 23).replace('T', ' ');
        const syncResult = await inTransaction(async (connection) => {
          const [existing] = await connection.execute(
            `SELECT ${attendanceEmployeeId}, event_type, attendance_date
               FROM ${attendanceTable}
              WHERE sekolah_id = ? AND id_unik = ? FOR UPDATE`,
            [schoolId, id],
          );
          if (existing.length) {
            if (String(existing[0][attendanceEmployeeId]) === String(employee.id) &&
                existing[0].event_type === eventType &&
                String(existing[0].attendance_date).slice(0, 10) === calculation.date) {
              return 'already-saved';
            }
            throw new Error('daily_duplicate');
          }
          if (eventType === 'check_out' || eventType === 'permission_check_out') {
            const [checkIns] = await connection.execute(
              `SELECT id FROM ${attendanceTable}
                WHERE sekolah_id = ? AND ${attendanceEmployeeId} = ? AND attendance_date = ?
                  AND event_type = 'check_in' LIMIT 1 FOR UPDATE`,
              [schoolId, employee.id, calculation.date],
            );
            if (!checkIns.length) return 'ignored_missing_check_in';
          }
          if (eventType === 'permission_in') {
            const [permissionOuts] = await connection.execute(
              `SELECT id FROM ${attendanceTable}
                WHERE sekolah_id = ? AND ${attendanceEmployeeId} = ? AND attendance_date = ?
                  AND event_type = 'permission_out' LIMIT 1 FOR UPDATE`,
              [schoolId, employee.id, calculation.date],
            );
            if (!permissionOuts.length) return 'ignored_missing_permission_out';
          }
          if (['check_in', 'check_out', 'permission_check_out'].includes(eventType)) {
            const [recentScans] = await connection.execute(
              `SELECT id FROM ${attendanceTable}
                WHERE sekolah_id = ? AND ${attendanceEmployeeId} = ? AND attendance_date = ?
                  AND event_type IN ('check_in', 'check_out', 'permission_check_out')
                  AND client_timestamp_utc > ?
                ORDER BY client_timestamp_utc DESC, id DESC
                LIMIT 1 FOR UPDATE`,
              [schoolId, employee.id, calculation.date, cooldownThreshold],
            );
            if (recentScans.length) return 'ignored_cooldown';
          }
          try {
            await connection.execute(
              `INSERT INTO ${attendanceTable}
                (sekolah_id, id_unik, ${attendanceEmployeeId}, employee_code_snapshot,
                 employee_name_snapshot, attendance_date, event_type,
                 client_timestamp_utc, scheduled_check_out, attendance_status,
                 late_minutes, scan_method)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [schoolId, id, employee.id, employee.qr_code ?? '', employee.name,
                calculation.date, eventType, timestamp, calculation.scheduledCheckOut ?? null,
                calculation.status, calculation.lateMinutes, scanMethod],
            );
          } catch (error) {
            if (error.code !== 'ER_DUP_ENTRY') throw error;
            return 'ignored_daily_duplicate';
          }
          return 'saved';
        });
        if (syncResult.startsWith('ignored_')) {
          const reasonByResult = {
            ignored_missing_check_in: 'missing_check_in',
            ignored_missing_permission_out: 'missing_permission_out',
            ignored_cooldown: 'cooldown',
            ignored_daily_duplicate: 'daily_duplicate',
          };
          ignoredIds.push(id);
          ignored.push({ id_unik: id, reason: reasonByResult[syncResult] });
          continue;
        }
        acceptedIds.push(id);
        continue;
      }
      const [participants] = await pool.execute(
        `SELECT p.id, p.participant_code, p.full_name, p.classroom_id,
                p.participant_phone, c.name AS classroom_name
           FROM participants p JOIN classrooms c
             ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
          WHERE p.sekolah_id = ? AND p.id = ? AND p.is_active = TRUE`,
        [schoolId, participantId],
      );
      if (!participants.length) throw new Error('participant_not_found');
      const participant = participants[0];
      const calculation = calculateAttendance({
        eventType,
        clientTimestamp: record.client_timestamp,
        participantId: participant.id,
        settings,
      });
      if (!calculation.status) throw new Error(calculation.reason);
      const recipientPhone = normalizeLateAttendanceRecipientPhone(participant.participant_phone);
      const timestamp = new Date(record.client_timestamp).toISOString()
        .slice(0, 23).replace('T', ' ');
      const cooldownThreshold = new Date(
        Date.parse(record.client_timestamp) - cooldownMinutes * 60_000,
      ).toISOString().slice(0, 23).replace('T', ' ');
      try {
        const syncResult = await inTransaction(async (connection) => {
          const [existingId] = await connection.execute(
            `SELECT participant_id, event_type, attendance_date
               FROM attendance_logs
              WHERE sekolah_id = ? AND id_unik = ?
              FOR UPDATE`,
            [schoolId, id],
          );
          if (existingId.length) {
            if (String(existingId[0].participant_id) === String(participant.id) &&
                existingId[0].event_type === eventType &&
                existingId[0].attendance_date === calculation.date) {
              return 'already-saved';
            }
            throw new Error('daily_duplicate');
          }
          if (eventType === 'check_out' || eventType === 'permission_check_out') {
            const [checkInRows] = await connection.execute(
              `SELECT id FROM attendance_logs
                WHERE sekolah_id = ? AND participant_id = ?
                  AND attendance_date = ? AND event_type = 'check_in'
                LIMIT 1 FOR UPDATE`,
              [schoolId, participant.id, calculation.date],
            );
            if (!checkInRows.length) return 'ignored_missing_check_in';
          }
          if (['check_in', 'check_out', 'permission_check_out'].includes(eventType)) {
            const [recentScans] = await connection.execute(
              `SELECT id FROM attendance_logs
                WHERE sekolah_id = ? AND participant_id = ? AND attendance_date = ?
                  AND event_type IN ('check_in', 'check_out', 'permission_check_out')
                  AND client_timestamp_utc > ?
                ORDER BY client_timestamp_utc DESC, id DESC
                FOR UPDATE`,
              [schoolId, participant.id, calculation.date, cooldownThreshold],
            );
            if (recentScans.length) {
              return 'ignored_cooldown';
            }
          }
          const [result] = await connection.execute(
            `INSERT INTO attendance_logs
              (sekolah_id, id_unik, participant_id, device_id, recorded_by, participant_code_snapshot,
               participant_name_snapshot, classroom_name_snapshot, attendance_date,
               event_type, client_timestamp_utc, scheduled_check_out, attendance_status, late_minutes, scan_method)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [schoolId, id, participant.id, deviceId, req.schoolUser?.id ?? null,
              participant.participant_code, participant.full_name, participant.classroom_name,
              calculation.date, eventType, timestamp, calculation.scheduledCheckOut ?? null,
              calculation.status, calculation.lateMinutes, scanMethod],
          );
          if (shouldQueueLateAttendanceNotification({
            eventType,
            status: calculation.status,
            participantPhone: recipientPhone,
          })) {
            const message = createLateAttendanceMessage({
              participantName: participant.full_name,
              attendanceDate: calculation.date,
              clientTimestamp: record.client_timestamp,
              timeZone: settings.timezone,
              lateMinutes: calculation.lateMinutes,
            });
            await enqueueLateAttendanceNotification(connection, {
              schoolId,
              attendanceLogId: result.insertId,
              recipientPhone,
              message,
            });
          }
          return 'saved';
        });
        if (syncResult === 'ignored_missing_check_in' || syncResult === 'ignored_cooldown') {
          ignoredIds.push(id);
          ignored.push({
            id_unik: id,
            reason: syncResult === 'ignored_missing_check_in' ? 'missing_check_in' : 'cooldown',
          });
          continue;
        }
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        const [existing] = await pool.execute(
          `SELECT participant_id, event_type, attendance_date
             FROM attendance_logs WHERE sekolah_id = ? AND id_unik = ?`,
          [schoolId, id],
        );
        if (existing.length && String(existing[0].participant_id) === String(participant.id) &&
            existing[0].event_type === eventType && existing[0].attendance_date === calculation.date) {
          acceptedIds.push(id);
          continue;
        }
        if (!String(error.message || '').includes('uq_attendance_daily_event')) {
          throw new Error('daily_duplicate');
        }
        const [sameDayEvent] = await pool.execute(
          `SELECT id_unik FROM attendance_logs
            WHERE sekolah_id = ? AND participant_id = ?
              AND attendance_date = ? AND event_type = ?
            LIMIT 1`,
          [schoolId, participant.id, calculation.date, eventType],
        );
        if (sameDayEvent.length) {
          if (eventType === 'check_out' || eventType === 'permission_check_out') {
            await inTransaction(async (connection) => {
              const [existingCheckout] = await connection.execute(
                `SELECT id FROM attendance_logs
                  WHERE sekolah_id = ? AND participant_id = ?
                    AND attendance_date = ? AND event_type = ?
                  LIMIT 1 FOR UPDATE`,
                [schoolId, participant.id, calculation.date, eventType],
              );
              if (!existingCheckout.length) return;
              const [deleted] = await connection.execute(
                `DELETE FROM attendance_logs
                  WHERE id = ? AND client_timestamp_utc < ?`,
                [existingCheckout[0].id, timestamp],
              );
              if (!deleted.affectedRows) return;
              await connection.execute(
                `INSERT INTO attendance_logs
                  (sekolah_id, id_unik, participant_id, device_id, recorded_by,
                   participant_code_snapshot, participant_name_snapshot,
                   classroom_name_snapshot, attendance_date, event_type, client_timestamp_utc,
                   scheduled_check_out, attendance_status, late_minutes, scan_method)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [schoolId, id, participant.id, deviceId, req.schoolUser?.id ?? null,
                  participant.participant_code, participant.full_name, participant.classroom_name,
                  calculation.date, eventType, timestamp, calculation.scheduledCheckOut ?? null,
                  calculation.status, calculation.lateMinutes, scanMethod],
              );
            });
          }
          acceptedIds.push(id);
          continue;
        }
        throw new Error('daily_duplicate');
      }
      acceptedIds.push(id);
    } catch (error) {
      rejectedIds.push(id);
      rejected.push({
        id_unik: id,
        reason: ['participant_not_found', 'employee_not_found', 'non_working_day', 'before_check_out_start', 'daily_duplicate']
          .includes(error.message) ? error.message : 'invalid_record',
      });
    }
  }
  if (deviceId) {
    await pool.execute('UPDATE scanner_devices SET last_synced_at = CURRENT_TIMESTAMP WHERE id = ?', [deviceId]);
  }
  res.json({ accepted_ids: acceptedIds, ignored_ids: ignoredIds, ignored, rejected_ids: rejectedIds, rejected });
});

const syncCustomEventAttendanceBatch = asyncRoute(async (req, res) => {
  const schoolId = req.schoolUser.sekolah_id;
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
    throw fail(400, 'records harus berisi 1–100 absensi event.', 'VALIDATION_ERROR');
  }
  const acceptedIds = [];
  const ignoredIds = [];
  const ignored = [];
  const rejectedIds = [];
  const rejected = [];
  const settings = await loadAttendanceSettings(schoolId);
  const seen = new Set();
  for (const record of records) {
    const id = record?.id_unik;
    const participantId = record?.id_peserta ?? record?.participant_id;
    const eventId = record?.custom_event_id ?? record?.event_id;
    const eventName = String(record?.custom_event_name ?? record?.event_name ?? '').trim();
    const scanMethod = record?.scan_method ?? 'SCAN_QR';
    if (typeof id !== 'string' || !UUID.test(id)) {
      if (id) rejectedIds.push(id);
      rejected.push({ id_unik: id ?? null, reason: 'invalid_id' });
      continue;
    }
    if (seen.has(id)) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'duplicate_in_batch' });
      continue;
    }
    seen.add(id);
    if (!/^[1-9]\d*$/.test(String(participantId ?? '')) ||
        typeof eventId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(eventId) ||
        !eventName || eventName.length > 180 ||
        !['SCAN_QR', 'MANUAL_INPUT'].includes(scanMethod) ||
        typeof record?.client_timestamp !== 'string' ||
        !/(?:Z|[+-]\d{2}:\d{2})$/i.test(record.client_timestamp) ||
        !Number.isFinite(Date.parse(record.client_timestamp))) {
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason: 'invalid_record' });
      continue;
    }
    try {
      const [participants] = await pool.execute(
        `SELECT p.id, p.participant_code, p.full_name, c.name AS classroom_name
           FROM participants p
           JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
          WHERE p.sekolah_id = ? AND p.id = ? AND p.is_active = TRUE`,
        [schoolId, participantId],
      );
      if (!participants.length) throw new Error('participant_not_found');
      const participant = participants[0];
      const calculation = calculateAttendance({
        eventType: 'check_in',
        clientTimestamp: record.client_timestamp,
        participantId: participant.id,
        settings,
      });
      const timestamp = new Date(record.client_timestamp).toISOString()
        .slice(0, 23).replace('T', ' ');
      const result = await inTransaction(async (connection) => {
        const [existing] = await connection.execute(
          `SELECT participant_id, event_id, attendance_date
             FROM custom_event_attendance
            WHERE sekolah_id = ? AND id_unik = ? FOR UPDATE`,
          [schoolId, id],
        );
        if (existing.length) {
          if (String(existing[0].participant_id) === String(participant.id) &&
              existing[0].event_id === eventId &&
              String(existing[0].attendance_date).slice(0, 10) === calculation.date) {
            return 'already-saved';
          }
          throw new Error('duplicate_scan_id');
        }
        const [sameEvent] = await connection.execute(
          `SELECT id FROM custom_event_attendance
            WHERE sekolah_id = ? AND participant_id = ? AND event_id = ?
              AND attendance_date = ? LIMIT 1 FOR UPDATE`,
          [schoolId, participant.id, eventId, calculation.date],
        );
        if (sameEvent.length) return 'event_already_recorded';
        await connection.execute(
          `INSERT INTO custom_event_attendance
            (sekolah_id, id_unik, participant_id, device_id, recorded_by,
             participant_code_snapshot, participant_name_snapshot, classroom_name_snapshot,
             event_id, event_name, attendance_date, client_timestamp_utc, scan_method)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [schoolId, id, participant.id, req.schoolUser.id,
            participant.participant_code, participant.full_name, participant.classroom_name,
            eventId, eventName, calculation.date, timestamp, scanMethod],
        );
        return 'saved';
      });
      if (result === 'event_already_recorded') {
        ignoredIds.push(id);
        ignored.push({ id_unik: id, reason: 'event_already_recorded' });
      } else {
        acceptedIds.push(id);
      }
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY' ||
          String(error?.message ?? '').includes('UNIQUE constraint failed')) {
        const [existing] = await pool.execute(
          `SELECT participant_id, event_id, attendance_date
             FROM custom_event_attendance
            WHERE sekolah_id = ? AND id_unik = ?`,
          [schoolId, id],
        );
        if (existing.length) {
          if (String(existing[0].participant_id) === String(participantId) &&
              existing[0].event_id === eventId) {
            acceptedIds.push(id);
          } else {
            rejectedIds.push(id);
            rejected.push({ id_unik: id, reason: 'duplicate_scan_id' });
          }
          continue;
        }
        ignoredIds.push(id);
        ignored.push({ id_unik: id, reason: 'event_already_recorded' });
        continue;
      }
      const reason = error?.message === 'participant_not_found'
        ? 'participant_not_found'
        : error?.message === 'duplicate_scan_id' ? 'duplicate_scan_id' : 'invalid_record';
      rejectedIds.push(id);
      rejected.push({ id_unik: id, reason });
    }
  }
  res.json({ accepted_ids: acceptedIds, ignored_ids: ignoredIds, ignored, rejected_ids: rejectedIds, rejected });
});

router.post('/attendance/sync-batch', requireDevice, syncAttendanceBatch);
router.post('/attendance/sync-batch/session', requireSchoolUser,
  requirePermission('scanner.use'), syncAttendanceBatch);
router.post('/attendance/custom-events/sync-batch/session', requireSchoolUser,
  requirePermission('scanner.use'), syncCustomEventAttendanceBatch);
router.post('/attendance/permissions/sync-batch/session', requireSchoolUser,
  requirePermission('scanner.use'), syncPermissionBatch);

router.get('/attendance/recent', requireSchoolUser, requirePermission('attendance.view'), asyncRoute(async (req, res) => {
  const schoolId = req.schoolUser.sekolah_id;
  const [[settings]] = await pool.execute(
    'SELECT timezone FROM operational_settings WHERE sekolah_id = ?',
    [schoolId],
  );
  const attendanceDate = schoolDateAt(new Date(), settings?.timezone ?? 'Asia/Jakarta');
  const scope = classroomScope(req.schoolUser, 'p');
  const [rows] = await pool.execute(
    `SELECT id_unik, participant_id, participant_name, attendance_date,
            event_type, client_timestamp_utc, person_type
       FROM (
         SELECT a.id_unik, CAST(a.participant_id AS CHAR) AS participant_id,
                a.participant_name_snapshot AS participant_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc, 'participant' AS person_type
           FROM attendance_logs a JOIN participants p
             ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND a.attendance_date = ?
            AND a.event_type IN ('check_in', 'check_out', 'permission_check_out',
              'permission_out', 'permission_in')${scope.sql}
         UNION ALL
         SELECT a.id_unik, CAST(a.employee_id AS CHAR) AS participant_id,
                a.employee_name_snapshot AS participant_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc, 'employee' AS person_type
           FROM employee_attendance_records a
          WHERE a.sekolah_id = ? AND a.attendance_date = ?
            AND a.event_type IN ('check_in', 'check_out', 'permission_check_out',
              'permission_out', 'permission_in')
         UNION ALL
         SELECT a.id_unik, CAST(a.user_id AS CHAR) AS participant_id,
                a.employee_name_snapshot AS participant_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc, 'employee' AS person_type
           FROM employee_attendance_logs a
           JOIN users u ON u.id = a.user_id AND u.sekolah_id = a.sekolah_id
           JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
          WHERE a.sekolah_id = ? AND a.attendance_date = ?
            AND r.role_key <> 'admin-sekolah'
            AND a.event_type IN ('check_in', 'check_out', 'permission_check_out',
              'permission_out', 'permission_in')
       ) recent_scans
      ORDER BY client_timestamp_utc DESC, id_unik DESC
      LIMIT 20`,
    [
      schoolId, attendanceDate, ...scope.params,
      schoolId, attendanceDate,
      schoolId, attendanceDate,
    ],
  );
  res.json({ attendance: rows });
}));

router.get('/attendance/custom-events/report', requireSchoolUser,
  requirePermission('attendance.view'), asyncRoute(async (req, res) => {
    const eventId = String(req.query.event_id ?? '');
    const from = req.query.from;
    const to = req.query.to;
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(eventId)) {
      throw fail(400, 'ID event tidak valid.', 'VALIDATION_ERROR');
    }
    if (!validDate(from) || !validDate(to) || from > to ||
        (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 366) {
      throw fail(400, 'Gunakan from/to YYYY-MM-DD dengan rentang maksimal 367 hari.', 'VALIDATION_ERROR');
    }
    const scope = classroomScope(req.schoolUser, 'p');
    const [rows] = await pool.execute(
      `SELECT CAST(a.participant_id AS CHAR) AS participant_id,
              a.participant_code_snapshot AS participant_code,
              a.participant_name_snapshot AS participant_name,
              a.classroom_name_snapshot AS classroom_name,
              a.attendance_date, a.client_timestamp_utc, a.scan_method
         FROM custom_event_attendance a
         JOIN participants p
           ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
        WHERE a.sekolah_id = ? AND a.event_id = ?
          AND a.attendance_date BETWEEN ? AND ?${scope.sql}
        ORDER BY a.attendance_date DESC, a.client_timestamp_utc DESC, a.id DESC`,
      [req.schoolUser.sekolah_id, eventId, from, to, ...scope.params],
    );
    res.json({ event_id: eventId, from, to, attendance: rows });
  }));

router.get('/attendance/report', requireSchoolUser, requirePermission('attendance.view'), asyncRoute(async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if (!validDate(from) || !validDate(to) || from > to ||
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 366) {
    throw fail(400, 'Gunakan from/to YYYY-MM-DD dengan rentang maksimal 367 hari.', 'VALIDATION_ERROR');
  }
  const academicRange = await activeAcademicYearRange(req.schoolUser.sekolah_id);
  const reportFrom = academicRange ? (from < academicRange.start ? academicRange.start : from) : from;
  const reportTo = academicRange ? (to > academicRange.end ? academicRange.end : to) : to;
  if (reportFrom > reportTo) {
    res.json({ from, to, attendance: [] });
    return;
  }
  const personType = req.query.person_type === 'employee' ? 'employee' : 'participant';
  const personId = req.query.participant_id == null ? null : String(req.query.participant_id);
  if (personId && (personType === 'employee'
    ? !UUID.test(personId) && !/^[1-9]\d*$/.test(personId)
    : !/^[1-9]\d*$/.test(personId))) {
    throw fail(400, 'ID individu tidak valid.', 'VALIDATION_ERROR');
  }
  if (personType === 'employee') {
    const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
    const employeeIdFilter = personId ? ' AND a.employee_id = ?' : '';
    const userIdFilter = personId ? ' AND a.user_id = ?' : '';
    const employeeRosterFilter = rosterState?.initialized
      ? ` AND EXISTS (SELECT 1 FROM school_academic_year_roster yr
          WHERE yr.sekolah_id = a.sekolah_id AND yr.academic_year_id = ?
            AND yr.person_type = 'employee' AND yr.person_id = a.employee_id)`
      : '';
    const [employeeRows] = await pool.execute(
      `SELECT CAST(a.employee_id AS CHAR) AS participant_id,
              a.employee_code_snapshot AS participant_code,
              a.employee_name_snapshot AS participant_name,
              COALESCE(e.position, 'Pegawai') AS classroom_name,
              a.attendance_date, a.event_type, a.client_timestamp_utc, a.note,
              a.attendance_status, a.late_minutes, a.scheduled_check_out, s.timezone
         FROM employee_attendance_records a
         LEFT JOIN employees e ON e.id = a.employee_id AND e.sekolah_id = a.sekolah_id
         JOIN operational_settings s ON s.sekolah_id = a.sekolah_id
        WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?${employeeRosterFilter}${employeeIdFilter}
        UNION ALL
       SELECT CAST(a.user_id AS CHAR) AS participant_id,
              a.employee_code_snapshot AS participant_code,
              a.employee_name_snapshot AS participant_name,
              r.role_name AS classroom_name, a.attendance_date, a.event_type,
              a.client_timestamp_utc, a.note, a.attendance_status, a.late_minutes,
              a.scheduled_check_out, s.timezone
         FROM employee_attendance_logs a
         JOIN users u ON u.id = a.user_id AND u.sekolah_id = a.sekolah_id
         JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
         JOIN operational_settings s ON s.sekolah_id = a.sekolah_id
        WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?${userIdFilter}
          AND r.role_key <> 'admin-sekolah'
        ORDER BY attendance_date, participant_id, client_timestamp_utc`,
      [
        req.schoolUser.sekolah_id, reportFrom, reportTo,
        ...(rosterState?.initialized ? [rosterState.academicYearId] : []),
        ...(personId ? [personId] : []),
        req.schoolUser.sekolah_id, reportFrom, reportTo, ...(personId ? [personId] : []),
      ],
    );
    res.json({ from, to, attendance: aggregateAttendanceReport(employeeRows) });
    return;
  }
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  const scope = classroomScope(req.schoolUser, 'p');
  const participantFilter = personId ? ' AND a.participant_id = ?' : '';
  const participantRosterFilter = rosterState?.initialized
    ? ` AND EXISTS (SELECT 1 FROM school_academic_year_roster yr
        WHERE yr.sekolah_id = a.sekolah_id AND yr.academic_year_id = ?
          AND yr.person_type = 'participant' AND yr.person_id = CAST(a.participant_id AS CHAR))`
    : '';
  const [rows] = await pool.execute(
    `SELECT a.id, a.id_unik, a.participant_id, a.participant_code_snapshot AS participant_code,
            a.participant_name_snapshot AS participant_name,
            a.classroom_name_snapshot AS classroom_name, a.attendance_date, a.event_type,
            a.client_timestamp_utc, a.attendance_status, a.late_minutes, a.scan_method,
            COALESCE(o.check_out_start, w.check_out_start,
              s.check_out_start, a.scheduled_check_out) AS scheduled_check_out,
            s.timezone
       FROM attendance_logs a JOIN participants p
         ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
       JOIN operational_settings s ON s.sekolah_id = a.sekolah_id
       LEFT JOIN weekly_operational_schedules w
         ON w.sekolah_id = a.sekolah_id
        AND w.weekday = DAYOFWEEK(a.attendance_date) - 1
       LEFT JOIN participant_operational_overrides o
         ON o.sekolah_id = a.sekolah_id AND o.participant_id = a.participant_id
        AND o.weekday = DAYOFWEEK(a.attendance_date) - 1
      WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?${scope.sql}${participantRosterFilter}${participantFilter}
      ORDER BY a.attendance_date, a.server_received_at, a.id`,
    [req.schoolUser.sekolah_id, reportFrom, reportTo, ...scope.params,
      ...(rosterState?.initialized ? [rosterState.academicYearId] : []),
      ...(personId ? [personId] : [])],
  );
  const attendance = aggregateAttendanceReport(rows);
  const exceptionParticipantFilter = personId ? ' AND e.participant_id = ?' : '';
  const [exceptions] = await pool.execute(
    `SELECT e.participant_id, e.attendance_date, e.reason, e.note,
            p.full_name AS participant_name, p.participant_code,
            c.name AS classroom_name
       FROM attendance_exceptions e JOIN participants p
         ON p.id = e.participant_id AND p.sekolah_id = e.sekolah_id
       JOIN classrooms c ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
      WHERE e.sekolah_id = ? AND e.attendance_date BETWEEN ? AND ?${scope.sql}
        ${rosterState?.initialized ? `AND EXISTS (SELECT 1 FROM school_academic_year_roster yr
          WHERE yr.sekolah_id = e.sekolah_id AND yr.academic_year_id = ?
            AND yr.person_type = 'participant' AND yr.person_id = CAST(e.participant_id AS CHAR))` : ''}
        ${exceptionParticipantFilter}`,
    [req.schoolUser.sekolah_id, reportFrom, reportTo, ...scope.params,
      ...(rosterState?.initialized ? [rosterState.academicYearId] : []),
      ...(personId ? [personId] : [])],
  );
  for (const exception of exceptions) {
    const participantId = String(exception.participant_id);
    const attendanceDate = String(exception.attendance_date).slice(0, 10);
    let row = attendance.find((item) =>
      String(item.participant_id) === participantId &&
      item.attendance_date === attendanceDate);
    if (!row) {
      row = {
        attendance_date: attendanceDate,
        participant_id: participantId,
        participant_name: exception.participant_name,
        participant_code: exception.participant_code,
        classroom_name: exception.classroom_name,
        check_in_at: null,
        check_out_at: null,
        check_out_event_type: null,
        attendance_status: null,
        late_minutes: 0,
        scheduled_check_out: null,
        checkout_diff_minutes: null,
      };
      attendance.push(row);
    }
    row.attendance_status = String(exception.reason);
    row.note = exception.note ?? null;
    row.check_in_at = null;
    row.check_out_at = null;
    row.late_minutes = 0;
    row.checkout_diff_minutes = null;
  }
  res.json({ from, to, attendance });
}));

router.get('/attendance/permissions/report', requireSchoolUser,
  requirePermission('attendance.view'), asyncRoute(async (req, res) => {
    const from = req.query.from;
    const to = req.query.to;
    if (!validDate(from) || !validDate(to) || from > to ||
        (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 366) {
      throw fail(400, 'Gunakan from/to YYYY-MM-DD dengan rentang maksimal 367 hari.', 'VALIDATION_ERROR');
    }
    const classroomId = req.query.classroom_id == null || req.query.classroom_id === ''
      ? null
      : String(req.query.classroom_id);
    if (classroomId && !/^[1-9]\d*$/.test(classroomId)) {
      throw fail(400, 'Filter kelas tidak valid.', 'VALIDATION_ERROR');
    }
    const scope = classroomScope(req.schoolUser, 'p');
    const classroomFilter = classroomId ? ' AND p.classroom_id = ?' : '';
    const personType = req.query.person_type === 'employee' ? 'employee' : 'participant';
    const personId = req.query.participant_id == null ? null : String(req.query.participant_id);
    if (personId && (personType === 'employee'
      ? !UUID.test(personId) && !/^[1-9]\d*$/.test(personId)
      : !/^[1-9]\d*$/.test(personId))) {
      throw fail(400, 'ID individu tidak valid.', 'VALIDATION_ERROR');
    }
    let rows;
    if (personType === 'employee') {
      const employeeIdFilter = personId ? ' AND a.employee_id = ?' : '';
      const userIdFilter = personId ? ' AND a.user_id = ?' : '';
      const [employeeRows] = await pool.execute(
        `SELECT a.id_unik, CAST(a.employee_id AS CHAR) AS participant_id,
                a.employee_name_snapshot AS participant_name,
                a.employee_code_snapshot AS participant_code,
                COALESCE(e.position, 'Pegawai') AS classroom_name,
                a.attendance_date, a.event_type, a.client_timestamp_utc
           FROM employee_attendance_records a
           LEFT JOIN employees e ON e.id = a.employee_id AND e.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?${employeeIdFilter}
            AND a.event_type IN ('permission_out', 'permission_in')
         UNION ALL
         SELECT a.id_unik, CAST(a.user_id AS CHAR) AS participant_id,
                a.employee_name_snapshot AS participant_name,
                a.employee_code_snapshot AS participant_code,
                r.role_name AS classroom_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc
           FROM employee_attendance_logs a
           JOIN users u ON u.id = a.user_id AND u.sekolah_id = a.sekolah_id
           JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
          WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?${userIdFilter}
            AND a.event_type IN ('permission_out', 'permission_in')
          ORDER BY attendance_date, participant_name, client_timestamp_utc`,
        [
          req.schoolUser.sekolah_id, from, to, ...(personId ? [personId] : []),
          req.schoolUser.sekolah_id, from, to, ...(personId ? [personId] : []),
        ],
      );
      rows = employeeRows;
    } else {
      const participantIdFilter = personId ? ' AND a.participant_id = ?' : '';
      const [participantRows] = await pool.execute(
        `SELECT a.id_unik, a.participant_id,
                a.participant_code_snapshot AS participant_code,
                a.participant_name_snapshot AS participant_name,
                a.classroom_name_snapshot AS classroom_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc
           FROM attendance_logs a JOIN participants p
             ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND a.attendance_date BETWEEN ? AND ?
            AND a.event_type IN ('permission_out', 'permission_in')${scope.sql}${classroomFilter}${participantIdFilter}
          ORDER BY a.attendance_date, a.participant_id, a.client_timestamp_utc, a.id`,
        [
          req.schoolUser.sekolah_id,
          from,
          to,
          ...scope.params,
          ...(classroomId ? [classroomId] : []),
          ...(personId ? [personId] : []),
        ],
      );
      rows = participantRows;
    }
    res.json({
      from,
      to,
      permissions: aggregatePermissionAttendanceReport(rows),
    });
  }));

router.put('/attendance/report', requireSchoolUser, requirePermission('attendance.edit'), asyncRoute(async (req, res) => {
  const participantId = String(req.body?.participant_id ?? '');
  const attendanceDate = req.body?.attendance_date;
  const checkInAt = req.body?.check_in_at ?? null;
  const checkOutAt = req.body?.check_out_at ?? null;
  const attendanceStatus = ['default', 'sakit', 'izin'].includes(String(req.body?.attendance_status))
    ? String(req.body.attendance_status)
    : 'default';
  const attendanceNote = typeof req.body?.note === 'string'
    ? req.body.note.trim().slice(0, 1000) || null
    : null;
  const personType = req.body?.person_type === 'employee' ? 'employee' : 'participant';
  const skipIfExists = req.body?.skip_if_exists === true;
  if ((personType === 'employee' ? !UUID.test(participantId) && !/^[1-9]\d*$/.test(participantId)
    : !/^[1-9]\d*$/.test(participantId)) || !validDate(attendanceDate)) {
    throw fail(400, 'Peserta dan tanggal absensi tidak valid.', 'VALIDATION_ERROR');
  }
  const validTimestamp = (value) =>
    value == null || (typeof value === 'string' &&
      /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
      Number.isFinite(Date.parse(value)));
  if (!validTimestamp(checkInAt) || !validTimestamp(checkOutAt)) {
    throw fail(400, 'Jam Clock-in atau Clock-out tidak valid.', 'VALIDATION_ERROR');
  }
  if (checkInAt && checkOutAt && Date.parse(checkOutAt) < Date.parse(checkInAt)) {
    throw fail(400, 'Jam Clock-out tidak boleh lebih awal dari Clock-in.', 'VALIDATION_ERROR');
  }
  if (personType === 'employee' && UUID.test(participantId)) {
    const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'employees');
    const [[employee]] = rosterState?.initialized
      ? await pool.execute(
        `SELECT e.id, e.name, e.qr_code
           FROM school_academic_year_roster r
           JOIN employees e ON e.id = r.person_id AND e.sekolah_id = r.sekolah_id
          WHERE r.sekolah_id = ? AND r.academic_year_id = ?
            AND r.person_type = 'employee' AND r.person_id = ? AND r.is_active = TRUE`,
        [req.schoolUser.sekolah_id, rosterState.academicYearId, participantId],
      )
      : await pool.execute(
        `SELECT id, name, qr_code FROM employees
          WHERE sekolah_id = ? AND id = ? AND is_active = TRUE`,
        [req.schoolUser.sekolah_id, participantId],
      );
    if (!employee) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
    const skipped = await inTransaction(async (connection) => {
      if (skipIfExists) {
        const [existing] = await connection.execute(
          `SELECT id FROM employee_attendance_records
            WHERE sekolah_id = ? AND employee_id = ? AND attendance_date = ? LIMIT 1`,
          [req.schoolUser.sekolah_id, participantId, attendanceDate],
        );
        if (existing.length) return true;
      }
      await connection.execute(
        `DELETE FROM employee_attendance_records
          WHERE sekolah_id = ? AND employee_id = ? AND attendance_date = ?
            AND event_type IN ('check_in','check_out','permission_check_out','sakit','izin')`,
        [req.schoolUser.sekolah_id, participantId, attendanceDate],
      );
      if (attendanceStatus === 'sakit' || attendanceStatus === 'izin') {
        await connection.execute(
          `INSERT INTO employee_attendance_records
            (sekolah_id, id_unik, employee_id, employee_code_snapshot,
             employee_name_snapshot, attendance_date, event_type,
             client_timestamp_utc, scheduled_check_out, note, attendance_status,
             late_minutes, scan_method)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 'MANUAL_INPUT')`,
          [
            req.schoolUser.sekolah_id, randomUUID(), participantId,
            employee.qr_code ?? '', employee.name, attendanceDate, attendanceStatus,
            new Date(`${attendanceDate}T07:30:00Z`).toISOString().slice(0, 23).replace('T', ' '),
            attendanceNote,
            attendanceStatus,
          ],
        );
      } else {
        if (checkInAt) {
          await connection.execute(
            `INSERT INTO employee_attendance_records
              (sekolah_id, id_unik, employee_id, employee_code_snapshot,
               employee_name_snapshot, attendance_date, event_type,
               client_timestamp_utc, scheduled_check_out, attendance_status,
               late_minutes, scan_method)
             VALUES (?, ?, ?, ?, ?, ?, 'check_in', ?, NULL, 'hadir', 0, 'MANUAL_INPUT')`,
            [
              req.schoolUser.sekolah_id, randomUUID(), participantId,
              employee.qr_code ?? '', employee.name, attendanceDate,
              new Date(checkInAt).toISOString().slice(0, 23).replace('T', ' '),
            ],
          );
        }
        if (checkOutAt) {
          await connection.execute(
            `INSERT INTO employee_attendance_records
              (sekolah_id, id_unik, employee_id, employee_code_snapshot,
               employee_name_snapshot, attendance_date, event_type,
               client_timestamp_utc, scheduled_check_out, attendance_status,
               late_minutes, scan_method)
             VALUES (?, ?, ?, ?, ?, ?, 'check_out', ?, NULL, 'pulang', 0, 'MANUAL_INPUT')`,
            [
              req.schoolUser.sekolah_id, randomUUID(), participantId,
              employee.qr_code ?? '', employee.name, attendanceDate,
              new Date(checkOutAt).toISOString().slice(0, 23).replace('T', ' '),
            ],
          );
        }
      }
      return false;
    });
    res.json({ skipped, message: skipped
      ? 'Perubahan dilewati karena absensi pegawai sudah tercatat.'
      : 'Status kehadiran pegawai berhasil diperbarui.' });
    return;
  }
  if (personType === 'employee') {
    const [employees] = await pool.execute(
      `SELECT u.id, u.display_name, u.qr_code
         FROM users u JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
        WHERE u.sekolah_id = ? AND u.id = ? AND u.is_active = TRUE
          AND r.role_key <> 'admin-sekolah'`,
      [req.schoolUser.sekolah_id, participantId],
    );
    if (!employees.length) throw fail(404, 'Pegawai tidak ditemukan.', 'NOT_FOUND');
    const employee = employees[0];
    const skipped = await inTransaction(async (connection) => {
      if (skipIfExists) {
        const [existing] = await connection.execute(
          `SELECT id FROM employee_attendance_logs
            WHERE sekolah_id = ? AND user_id = ? AND attendance_date = ? LIMIT 1`,
          [req.schoolUser.sekolah_id, participantId, attendanceDate],
        );
        if (existing.length) return true;
      }
      await connection.execute(
        `DELETE FROM employee_attendance_logs
          WHERE sekolah_id = ? AND user_id = ? AND attendance_date = ?
            AND event_type IN ('check_in','check_out','permission_check_out','sakit','izin')`,
        [req.schoolUser.sekolah_id, participantId, attendanceDate],
      );
      if (attendanceStatus === 'sakit' || attendanceStatus === 'izin') {
        await connection.execute(
          `INSERT INTO employee_attendance_logs
            (sekolah_id, id_unik, user_id, employee_code_snapshot,
             employee_name_snapshot, attendance_date, event_type,
             client_timestamp_utc, scheduled_check_out, note, attendance_status,
             late_minutes, scan_method)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 'MANUAL_INPUT')`,
          [
            req.schoolUser.sekolah_id,
            randomUUID(),
            participantId,
            employee.qr_code ?? '',
            employee.display_name,
            attendanceDate,
            attendanceStatus,
            new Date(`${attendanceDate}T07:30:00Z`).toISOString().slice(0, 23).replace('T', ' '),
            attendanceNote,
            attendanceStatus,
          ],
        );
      } else {
        if (checkInAt) {
          await connection.execute(
            `INSERT INTO employee_attendance_logs
              (sekolah_id, id_unik, user_id, employee_code_snapshot,
               employee_name_snapshot, attendance_date, event_type,
               client_timestamp_utc, scheduled_check_out, attendance_status,
               late_minutes, scan_method)
             VALUES (?, ?, ?, ?, ?, ?, 'check_in', ?, NULL, 'hadir', 0, 'MANUAL_INPUT')`,
            [
              req.schoolUser.sekolah_id, randomUUID(), participantId,
              employee.qr_code ?? '', employee.display_name, attendanceDate,
              new Date(checkInAt).toISOString().slice(0, 23).replace('T', ' '),
            ],
          );
        }
        if (checkOutAt) {
          await connection.execute(
            `INSERT INTO employee_attendance_logs
              (sekolah_id, id_unik, user_id, employee_code_snapshot,
               employee_name_snapshot, attendance_date, event_type,
               client_timestamp_utc, scheduled_check_out, attendance_status,
               late_minutes, scan_method)
             VALUES (?, ?, ?, ?, ?, ?, 'check_out', ?, NULL, 'pulang', 0, 'MANUAL_INPUT')`,
            [
              req.schoolUser.sekolah_id, randomUUID(), participantId,
              employee.qr_code ?? '', employee.display_name, attendanceDate,
              new Date(checkOutAt).toISOString().slice(0, 23).replace('T', ' '),
            ],
          );
        }
      }
      return false;
    });
    res.json({ skipped, message: skipped
      ? 'Perubahan dilewati karena absensi pegawai sudah tercatat.'
      : 'Status kehadiran pegawai berhasil diperbarui.' });
    return;
  }
  const rosterState = await activeAcademicYearRosterState(req.schoolUser.sekolah_id, 'participants');
  const [participants] = rosterState?.initialized
    ? await pool.execute(
      `SELECT p.id, p.participant_code, p.full_name, p.participant_phone,
              c.name AS classroom_name
         FROM school_academic_year_roster r
         JOIN participants p
           ON CAST(p.id AS CHAR) = r.person_id AND p.sekolah_id = r.sekolah_id
         JOIN classrooms c ON c.id = r.classroom_id AND c.sekolah_id = r.sekolah_id
        WHERE r.sekolah_id = ? AND r.academic_year_id = ?
          AND r.person_type = 'participant' AND r.person_id = ?
          AND r.is_active = TRUE
          ${req.schoolUser.classroom_id === null ? '' : 'AND r.classroom_id = ?'}`,
      [req.schoolUser.sekolah_id, rosterState.academicYearId, String(participantId),
        ...(req.schoolUser.classroom_id === null ? [] : [req.schoolUser.classroom_id])],
    )
    : await pool.execute(
      `SELECT p.id, p.participant_code, p.full_name, p.participant_phone,
              c.name AS classroom_name
         FROM participants p JOIN classrooms c
           ON c.id = p.classroom_id AND c.sekolah_id = p.sekolah_id
        WHERE p.sekolah_id = ? AND p.id = ? AND p.is_active = TRUE${classroomScope(req.schoolUser, 'p').sql}`,
      [req.schoolUser.sekolah_id, participantId,
        ...classroomScope(req.schoolUser, 'p').params],
    );
  if (!participants.length) {
    throw fail(404, 'Peserta tidak ditemukan.', 'NOT_FOUND');
  }
  const participant = participants[0];
  const settings = await loadAttendanceSettings(req.schoolUser.sekolah_id);
  const insertLog = async (connection, eventType, timestamp) => {
    const calculation = calculateAttendance({
      eventType,
      clientTimestamp: timestamp,
      participantId,
      settings,
    });
    if (!calculation.status) {
      throw fail(400, 'Jam absensi tidak berada pada jadwal aktif sekolah.', 'VALIDATION_ERROR');
    }
    const [result] = await connection.execute(
      `INSERT INTO attendance_logs
        (sekolah_id, id_unik, participant_id, device_id, recorded_by,
         participant_code_snapshot, participant_name_snapshot,
         classroom_name_snapshot, attendance_date, event_type,
         client_timestamp_utc, scheduled_check_out, attendance_status,
         late_minutes, scan_method)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL_INPUT')`,
      [
        req.schoolUser.sekolah_id,
        randomUUID(),
        participantId,
        req.schoolUser.id,
        participant.participant_code,
        participant.full_name,
        participant.classroom_name,
        attendanceDate,
        eventType,
        new Date(timestamp).toISOString().slice(0, 23).replace('T', ' '),
        calculation.scheduledCheckOut ?? null,
        calculation.status,
        calculation.lateMinutes,
      ],
    );
    if (eventType === 'check_in' &&
        shouldQueueLateAttendanceNotification({
          eventType,
          status: calculation.status,
          participantPhone: normalizeLateAttendanceRecipientPhone(participant.participant_phone),
        })) {
      const message = createLateAttendanceMessage({
        participantName: participant.full_name,
        attendanceDate,
        clientTimestamp: timestamp,
        timeZone: settings.timezone,
        lateMinutes: calculation.lateMinutes,
      });
      await enqueueLateAttendanceNotification(connection, {
        schoolId: req.schoolUser.sekolah_id,
        attendanceLogId: result.insertId,
        recipientPhone: normalizeLateAttendanceRecipientPhone(participant.participant_phone),
        message,
      });
    }
  };
  const skipped = await inTransaction(async (connection) => {
    if (skipIfExists) {
      const [existingLogs] = await connection.execute(
        `SELECT id FROM attendance_logs
          WHERE sekolah_id = ? AND participant_id = ? AND attendance_date = ?
          LIMIT 1`,
        [req.schoolUser.sekolah_id, participantId, attendanceDate],
      );
      const [existingExceptions] = await connection.execute(
        `SELECT id FROM attendance_exceptions
          WHERE sekolah_id = ? AND participant_id = ? AND attendance_date = ?
          LIMIT 1`,
        [req.schoolUser.sekolah_id, participantId, attendanceDate],
      );
      if (existingLogs.length || existingExceptions.length) return true;
    }
    await connection.execute(
      `DELETE FROM attendance_logs
        WHERE sekolah_id = ? AND participant_id = ? AND attendance_date = ?
          AND event_type IN ('check_in', 'check_out', 'permission_check_out')`,
      [req.schoolUser.sekolah_id, participantId, attendanceDate],
    );
    await connection.execute(
      `DELETE FROM attendance_exceptions
        WHERE sekolah_id = ? AND participant_id = ? AND attendance_date = ?`,
      [req.schoolUser.sekolah_id, participantId, attendanceDate],
    );
    if (attendanceStatus === 'sakit' || attendanceStatus === 'izin') {
      await connection.execute(
        `INSERT INTO attendance_exceptions
          (sekolah_id, participant_id, recorded_by, attendance_date, reason, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          req.schoolUser.sekolah_id,
          participantId,
          req.schoolUser.id,
          attendanceDate,
          attendanceStatus,
          req.body?.note ? String(req.body.note).trim().slice(0, 300) : null,
        ],
      );
    } else {
      if (checkInAt) await insertLog(connection, 'check_in', checkInAt);
      if (checkOutAt) await insertLog(connection, 'permission_check_out', checkOutAt);
    }
    return false;
  });
  res.json({ skipped, message: skipped
    ? 'Perubahan dilewati karena absensi peserta sudah tercatat.'
    : 'Jam absensi berhasil diperbarui.' });
}));

router.delete('/attendance/report', requireSchoolUser, requirePermission('attendance.edit'), asyncRoute(async (req, res) => {
  const rawEntries = req.body?.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > 500) {
    throw fail(400, 'Pilih 1 sampai 500 riwayat absensi untuk dihapus.', 'VALIDATION_ERROR');
  }
  const entries = [];
  const seen = new Set();
  for (const entry of rawEntries) {
    const participantId = String(entry?.participant_id ?? '');
    const attendanceDate = entry?.attendance_date;
    const personType = entry?.person_type === undefined ? 'participant' : entry.person_type;
    if ((personType === 'employee'
      ? !UUID.test(participantId) && !/^[1-9]\d*$/.test(participantId)
      : personType !== 'participant' || !/^[1-9]\d*$/.test(participantId)) ||
        !validDate(attendanceDate)) {
      throw fail(400, 'Target dan tanggal riwayat absensi tidak valid.', 'VALIDATION_ERROR');
    }
    const key = `${personType}:${attendanceDate}:${participantId}`;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ participantId, attendanceDate, personType });
    }
  }
  let deletedCount = 0;
  const participantEntries = entries.filter((entry) => entry.personType === 'participant');
  if (participantEntries.length) {
    const scope = classroomScope(req.schoolUser, 'p');
    const selected = [];
    for (let offset = 0; offset < participantEntries.length; offset += 200) {
      const batch = participantEntries.slice(offset, offset + 200);
      const selectedRows = batch
        .map(() => '(a.participant_id = ? AND a.attendance_date = ?)')
        .join(' OR ');
      const [rows] = await pool.execute(
        `SELECT a.*
           FROM attendance_logs a
           JOIN participants p
             ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND (${selectedRows})${scope.sql}`,
        [
          req.schoolUser.sekolah_id,
          ...batch.flatMap(({ participantId, attendanceDate }) => [participantId, attendanceDate]),
          ...scope.params,
        ],
      );
      selected.push(...rows);
    }
    for (let offset = 0; offset < selected.length; offset += 500) {
      const batch = selected.slice(offset, offset + 500);
      const placeholders = batch.map(() => '?').join(', ');
      deletedCount += await inTransaction(async (connection) => {
        const [notifications] = await connection.execute(
          `SELECT * FROM participant_late_notifications
            WHERE sekolah_id = ? AND attendance_log_id IN (${placeholders})`,
          [req.schoolUser.sekolah_id, ...batch.map((row) => row.id)],
        );
        for (const row of batch) {
          await archiveTrash(connection, req, 'attendance_log',
            `${row.participant_name_snapshot} · ${row.attendance_date}`,
            {
              row,
              late_notifications: notifications.filter((item) =>
                String(item.attendance_log_id) === String(row.id)),
            });
        }
        const [result] = await connection.execute(
          `DELETE FROM attendance_logs
            WHERE sekolah_id = ? AND id IN (${placeholders})`,
          [req.schoolUser.sekolah_id, ...batch.map((row) => row.id)],
        );
        return result.affectedRows;
      });
    }
  }

  const employeeEntries = entries.filter((entry) => entry.personType === 'employee');
  for (const entry of employeeEntries) {
    const isNewEmployee = UUID.test(entry.participantId);
    const table = isNewEmployee ? 'employee_attendance_records' : 'employee_attendance_logs';
    const idColumn = isNewEmployee ? 'employee_id' : 'user_id';
    const [selected] = await pool.execute(
      `SELECT * FROM ${table}
        WHERE sekolah_id = ? AND ${idColumn} = ? AND attendance_date = ?
          AND event_type IN ('check_in', 'check_out', 'permission_check_out', 'sakit', 'izin')`,
      [req.schoolUser.sekolah_id, entry.participantId, entry.attendanceDate],
    );
    if (!selected.length) continue;
    deletedCount += await inTransaction(async (connection) => {
      for (const row of selected) {
        await archiveTrash(connection, req,
          isNewEmployee ? 'employee_attendance_record' : 'employee_attendance_log',
          `${row.employee_name_snapshot} · ${row.attendance_date}`, { row });
      }
      const placeholders = selected.map(() => '?').join(', ');
      const [result] = await connection.execute(
        `DELETE FROM ${table} WHERE sekolah_id = ? AND id IN (${placeholders})`,
        [req.schoolUser.sekolah_id, ...selected.map((row) => row.id)],
      );
      return result.affectedRows;
    });
  }
  res.json({ deleted_count: deletedCount });
}));

router.delete('/attendance/permissions/report', requireSchoolUser,
  requirePermission('attendance.edit'), asyncRoute(async (req, res) => {
    const rawIds = req.body?.out_ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500 ||
        rawIds.some((id) => typeof id !== 'string' || !UUID.test(id))) {
      throw fail(400, 'Pilih 1 sampai 500 riwayat izin keluar yang valid.', 'VALIDATION_ERROR');
    }
    const outIds = [...new Set(rawIds)];
    const employeePlaceholders = outIds.map(() => '?').join(', ');
    const [newEmployeeOuts] = await pool.execute(
      `SELECT * FROM employee_attendance_records
        WHERE sekolah_id = ? AND event_type = 'permission_out'
          AND id_unik IN (${employeePlaceholders})`,
      [req.schoolUser.sekolah_id, ...outIds],
    );
    const [legacyEmployeeOuts] = await pool.execute(
      `SELECT * FROM employee_attendance_logs
        WHERE sekolah_id = ? AND event_type = 'permission_out'
          AND id_unik IN (${employeePlaceholders})`,
      [req.schoolUser.sekolah_id, ...outIds],
    );
    if (newEmployeeOuts.length || legacyEmployeeOuts.length) {
      const deletedCount = await inTransaction(async (connection) => {
        let count = 0;
        for (const [table, idColumn, outRows, itemType] of [
          ['employee_attendance_records', 'employee_id', newEmployeeOuts, 'employee_attendance_record'],
          ['employee_attendance_logs', 'user_id', legacyEmployeeOuts, 'employee_attendance_log'],
        ]) {
          for (const outRow of outRows) {
            const [relatedRows] = await connection.execute(
              `SELECT * FROM ${table}
                WHERE sekolah_id = ? AND ${idColumn} = ? AND attendance_date = ?
                  AND event_type IN ('permission_out', 'permission_in') FOR UPDATE`,
              [req.schoolUser.sekolah_id, outRow[idColumn], outRow.attendance_date],
            );
            for (const row of relatedRows) {
              await archiveTrash(connection, req, itemType,
                `${row.employee_name_snapshot} · ${row.attendance_date}`, { row });
            }
            if (relatedRows.length) {
              const ids = relatedRows.map((row) => row.id);
              await connection.execute(
                `DELETE FROM ${table} WHERE sekolah_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
                [req.schoolUser.sekolah_id, ...ids],
              );
            }
            count += 1;
          }
        }
        return count;
      });
      res.json({ deleted_count: deletedCount });
      return;
    }
    const scope = classroomScope(req.schoolUser, 'p');
    const deletedCount = await inTransaction(async (connection) => {
      const placeholders = outIds.map(() => '?').join(', ');
      const [selectedOuts] = await connection.execute(
        `SELECT a.id_unik, a.participant_id, a.attendance_date
           FROM attendance_logs a JOIN participants p
             ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND a.event_type = 'permission_out'
            AND a.id_unik IN (${placeholders})${scope.sql}
          FOR UPDATE`,
        [req.schoolUser.sekolah_id, ...outIds, ...scope.params],
      );
      if (!selectedOuts.length) return 0;

      const participantDays = new Map();
      for (const row of selectedOuts) {
        participantDays.set(`${row.participant_id}:${row.attendance_date}`, {
          participant_id: row.participant_id,
          attendance_date: row.attendance_date,
        });
      }
      const pairs = [...participantDays.values()];
      const dayClauses = pairs
        .map(() => '(a.participant_id = ? AND a.attendance_date = ?)')
        .join(' OR ');
      const [records] = await connection.execute(
        `SELECT a.id_unik, a.participant_id,
                a.participant_code_snapshot AS participant_code,
                a.participant_name_snapshot AS participant_name,
                a.classroom_name_snapshot AS classroom_name, a.attendance_date,
                a.event_type, a.client_timestamp_utc
           FROM attendance_logs a JOIN participants p
             ON p.id = a.participant_id AND p.sekolah_id = a.sekolah_id
          WHERE a.sekolah_id = ? AND a.event_type IN ('permission_out', 'permission_in')
            AND (${dayClauses})${scope.sql}
          ORDER BY a.attendance_date, a.participant_id, a.client_timestamp_utc, a.id
          FOR UPDATE`,
        [
          req.schoolUser.sekolah_id,
          ...pairs.flatMap(({ participant_id, attendance_date }) => [participant_id, attendance_date]),
          ...scope.params,
        ],
      );
      const selectedIds = new Set(outIds);
      const idsToDelete = new Set();
      for (const row of aggregatePermissionAttendanceReport(records)) {
        if (!selectedIds.has(row.id)) continue;
        idsToDelete.add(row.id);
        if (row.return_id) idsToDelete.add(row.return_id);
      }
      if (!idsToDelete.size) return 0;

      const ids = [...idsToDelete];
      const placeholdersToDelete = ids.map(() => '?').join(', ');
      const [rowsToDelete] = await connection.execute(
        `SELECT * FROM attendance_logs
          WHERE sekolah_id = ? AND event_type IN ('permission_out', 'permission_in')
            AND id_unik IN (${placeholdersToDelete}) FOR UPDATE`,
        [req.schoolUser.sekolah_id, ...ids],
      );
      const [notifications] = rowsToDelete.length ? await connection.execute(
        `SELECT * FROM participant_late_notifications
          WHERE sekolah_id = ? AND attendance_log_id IN (${rowsToDelete.map(() => '?').join(', ')})`,
        [req.schoolUser.sekolah_id, ...rowsToDelete.map((row) => row.id)],
      ) : [ [] ];
      for (const row of rowsToDelete) {
        await archiveTrash(connection, req, 'attendance_log',
          `${row.participant_name_snapshot} · ${row.attendance_date}`,
          {
            row,
            late_notifications: notifications.filter((item) =>
              String(item.attendance_log_id) === String(row.id)),
          });
      }
      await connection.execute(
        `DELETE FROM attendance_logs
          WHERE sekolah_id = ? AND event_type IN ('permission_out', 'permission_in')
            AND id_unik IN (${placeholdersToDelete})`,
        [req.schoolUser.sekolah_id, ...ids],
      );
      return selectedOuts.length;
    });
    res.json({ deleted_count: deletedCount });
  }));

export default router;

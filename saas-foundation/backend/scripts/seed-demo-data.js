import 'dotenv/config';
import { pool } from '../src/db.js';
import {
  hashDeviceApiKey,
  hashPassword,
} from '../src/security.js';

const SCHOOL_CODE = '4829';
const SCHOOL_SLUG = 'sekolah-demo';
const SCHOOL_NAME = 'Sekolah Demo';
const SCHOOL_ADMIN_PASSWORD = process.env.DEMO_SCHOOL_ADMIN_PASSWORD;
const SUPER_ADMIN_PASSWORD = process.env.DEMO_SUPER_ADMIN_PASSWORD;

const participants = [
  ['PS001', 'Alya Putri', 'QR-PS001', '081234560001'],
  ['PS002', 'Bima Saputra', 'QR-PS002', '081234560002'],
  ['PS003', 'Citra Lestari', 'QR-PS003', '081234560003'],
  ['PS004', 'Daffa Ramadhan', 'QR-PS004', '081234560004'],
  ['PS005', 'Eka Wulandari', 'QR-PS005', '081234560005'],
  ['PS006', 'Farel Nugroho', 'QR-PS006', '081234560006'],
  ['PS007', 'Gita Maharani', 'QR-PS007', '081234560007'],
  ['PS008', 'Hadi Pratama', 'QR-PS008', '081234560008'],
  ['PS009', 'Indah Sari', 'QR-PS009', '081234560009'],
  ['PS010', 'Johan Wijaya', 'QR-PS010', '081234560010'],
  ['PS011', 'Kania Dewi', 'QR-PS011', '081234560011'],
  ['PS012', 'Lukman Hakim', 'QR-PS012', '081234560012'],
  ['PS013', 'Maya Oktavia', 'QR-PS013', '081234560013'],
  ['PS014', 'Naufal Akbar', 'QR-PS014', '081234560014'],
  ['PS015', 'Olivia Rahma', 'QR-PS015', '081234560015'],
  ['PS016', 'Putra Darma', 'QR-PS016', '081234560016'],
  ['PS017', 'Qori Anisa', 'QR-PS017', '081234560017'],
  ['PS018', 'Rizky Maulana', 'QR-PS018', '081234560018'],
];

const classNames = ['Kelas 7A', 'Kelas 7B', 'Kelas 8A', 'Kelas 8B', 'Kelas 9A', 'Kelas 9B'];

async function insertOrIgnore(sql, params = []) {
  await pool.execute(sql, params);
}

async function getOne(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows[0];
}

async function ensureSchool() {
  const schoolByCode = await getOne(
    'SELECT id, slug, name FROM schools WHERE school_code = ?',
    [SCHOOL_CODE],
  );
  if (schoolByCode && (schoolByCode.slug !== SCHOOL_SLUG || schoolByCode.name !== SCHOOL_NAME)) {
    throw new Error(`Kode sekolah demo ${SCHOOL_CODE} sudah digunakan sekolah operasional; seed demo dibatalkan.`);
  }
  const schoolBySlug = await getOne(
    'SELECT id, school_code, name FROM schools WHERE slug = ?',
    [SCHOOL_SLUG],
  );
  if (schoolBySlug && (schoolBySlug.school_code !== SCHOOL_CODE || schoolBySlug.name !== SCHOOL_NAME)) {
    throw new Error('Slug sekolah demo sudah digunakan data sekolah lain; seed demo dibatalkan.');
  }
  await insertOrIgnore(
    `INSERT OR IGNORE INTO schools
      (slug, school_code, name, billing_email, subscription_status,
       trial_ends_at, participant_quota, timezone, is_active)
     VALUES (?, ?, ?, ?, 'trial', '2027-12-31 23:59:59', 500, 'Asia/Jakarta', TRUE)`,
    [SCHOOL_SLUG, SCHOOL_CODE, SCHOOL_NAME, 'demo@sekolah.test'],
  );
  return getOne(
    'SELECT id FROM schools WHERE slug = ? AND school_code = ? AND name = ?',
    [SCHOOL_SLUG, SCHOOL_CODE, SCHOOL_NAME],
  );
}

async function ensureRoles(schoolId) {
  const roleDefinitions = [
    ['admin-sekolah', 'Admin Sekolah', [
      'dashboard.read', 'attendance.read', 'attendance.view', 'attendance.edit',
      'attendance.export', 'participants.read', 'participants.view',
      'participants.manage', 'participants.edit', 'participants.delete',
      'participants.qr.print', 'settings.operational.view',
      'settings.operational.edit', 'settings.operational.manage',
      'attendance.excuse.manage', 'scanner.use', 'school.users.manage',
      'school.roles.manage',
    ], 1],
    ['operator-scanner', 'Operator Scanner', ['scanner.use', 'attendance.read'], 1],
    ['kepala-sekolah', 'Kepala Sekolah', ['dashboard.read', 'attendance.read', 'attendance.view', 'attendance.export'], 0],
    ['wakasek-kesiswaan', 'Wakasek Kesiswaan', [
      'dashboard.read', 'attendance.read', 'attendance.view', 'attendance.export',
      'participants.read', 'participants.view', 'attendance.excuse.manage',
    ], 0],
  ];
  for (const [roleKey, roleName, permissions, isSystem] of roleDefinitions) {
    await insertOrIgnore(
      `INSERT OR IGNORE INTO roles
        (sekolah_id, role_key, role_name, permissions, is_system)
       VALUES (?, ?, ?, ?, ?)`,
      [schoolId, roleKey, roleName, JSON.stringify(permissions), isSystem],
    );
  }
  const roles = {};
  for (const [roleKey] of roleDefinitions) {
    roles[roleKey] = await getOne(
      'SELECT id FROM roles WHERE sekolah_id = ? AND role_key = ?',
      [schoolId, roleKey],
    );
  }
  return roles;
}

async function ensureUsers(schoolId, roles, adminHash) {
  const users = [
    ['admin', 'Administrator Sekolah', '081200000001', roles['admin-sekolah'].id, null],
    ['operator', 'Operator Scanner', '081200000002', roles['operator-scanner'].id, null],
    ['kepala', 'Kepala Sekolah', '081200000003', roles['kepala-sekolah'].id, null],
    ['wakasek', 'Wakasek Kesiswaan', '081200000004', roles['wakasek-kesiswaan'].id, null],
  ];
  for (const [username, displayName, phone, roleId, classroomId] of users) {
    await insertOrIgnore(
      `INSERT OR IGNORE INTO users
        (sekolah_id, role_id, classroom_id, username, display_name,
         whatsapp_phone, password_hash, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)`,
      [schoolId, roleId, classroomId, username, displayName, phone, adminHash],
    );
    await pool.execute(
      `UPDATE users SET role_id = ?, display_name = ?, whatsapp_phone = ?,
        password_hash = ?, is_active = TRUE
       WHERE sekolah_id = ? AND username = ?`,
      [roleId, displayName, phone, adminHash, schoolId, username],
    );
  }
  return getOne(
    'SELECT id FROM users WHERE sekolah_id = ? AND username = ?',
    [schoolId, 'admin'],
  );
}

async function ensureClasses(schoolId) {
  await insertOrIgnore(
    'INSERT OR IGNORE INTO units (sekolah_id, name) VALUES (?, ?)',
    [schoolId, 'Umum'],
  );
  const unit = await getOne(
    'SELECT id FROM units WHERE sekolah_id = ? AND name = ?',
    [schoolId, 'Umum'],
  );
  for (const name of classNames) {
    await insertOrIgnore(
      'INSERT OR IGNORE INTO classrooms (sekolah_id, unit_id, name) VALUES (?, ?, ?)',
      [schoolId, unit.id, name],
    );
  }
  const classrooms = {};
  for (const name of classNames) {
    classrooms[name] = await getOne(
      'SELECT id FROM classrooms WHERE sekolah_id = ? AND name = ?',
      [schoolId, name],
    );
  }
  return classrooms;
}

async function ensureParticipants(schoolId, classrooms) {
  const participantIds = [];
  for (let index = 0; index < participants.length; index += 1) {
    const [code, name, qrCode, phone] = participants[index];
    const classroomName = classNames[index % classNames.length];
    await insertOrIgnore(
      `INSERT OR IGNORE INTO participants
        (sekolah_id, classroom_id, participant_code, full_name, qr_code,
         participant_phone, is_active)
       VALUES (?, ?, ?, ?, ?, ?, TRUE)`,
      [schoolId, classrooms[classroomName].id, code, name, qrCode, phone],
    );
    const participant = await getOne(
      'SELECT id FROM participants WHERE sekolah_id = ? AND participant_code = ?',
      [schoolId, code],
    );
    participantIds.push(participant.id);
  }
  return participantIds;
}

async function ensureOperationalData(schoolId, adminId, participantIds, classrooms) {
  await insertOrIgnore(
    `INSERT OR IGNORE INTO operational_settings
      (sekolah_id, timezone, check_in_deadline, lateness_tolerance_minutes,
       check_out_start, scanner_pin_hash, updated_by, scan_cooldown_minutes)
     VALUES (?, 'Asia/Jakarta', '07:30:00', 10, '15:00:00', ?, ?, 5)`,
    [schoolId, await hashPassword('123456'), adminId],
  );
  await pool.execute(
    `UPDATE operational_settings SET timezone = 'Asia/Jakarta',
      check_in_deadline = '07:30:00', lateness_tolerance_minutes = 10,
      check_out_start = '15:00:00', updated_by = ?, scan_cooldown_minutes = 5
     WHERE sekolah_id = ?`,
    [adminId, schoolId],
  );
  for (let weekday = 0; weekday <= 6; weekday += 1) {
    await insertOrIgnore(
      `INSERT OR IGNORE INTO weekly_operational_schedules
        (sekolah_id, weekday, is_working_day, check_in_deadline,
         lateness_tolerance_minutes, check_out_start)
       VALUES (?, ?, ?, '07:30:00', 10, '15:00:00')`,
      [schoolId, weekday, weekday >= 1 && weekday <= 5 ? 1 : 0],
    );
  }
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_holidays
      (sekolah_id, holiday_date, name, created_by)
     VALUES (?, '2026-12-25', 'Hari Libur Demo', ?)`,
    [schoolId, adminId],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO participant_operational_overrides
      (sekolah_id, participant_id, weekday, check_in_deadline, check_out_start)
     VALUES (?, ?, 1, '08:00:00', '14:30:00')`,
    [schoolId, participantIds[0]],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_branding_config
      (sekolah_id, application_name, theme)
     VALUES (?, 'Sekolah Demo', 'current')`,
    [schoolId],
  );
  await pool.execute(
    `UPDATE school_branding_config SET application_name = 'Sekolah Demo',
      theme = 'current' WHERE sekolah_id = ?`,
    [schoolId],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_whatsapp_gateway_config
      (sekolah_id, is_enabled, last_test_status, last_test_message)
     VALUES (?, FALSE, 'demo', 'Konfigurasi demo belum terhubung')`,
    [schoolId],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_google_sheets_config
      (sekolah_id, web_app_url, token_ciphertext, token_iv, token_auth_tag, is_enabled)
     VALUES (?, 'https://example.test/demo', ?, ?, ?, FALSE)`,
    [schoolId, Buffer.from('demo-token'), Buffer.from('demo-iv'), Buffer.from('demo-tag')],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_google_sheets_sync_state
      (sekolah_id, last_synced_id, attendance_payload_version)
     VALUES (?, 0, 0)`,
    [schoolId],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO scanner_devices
      (sekolah_id, device_name, api_key_hash, is_active, last_synced_at)
     VALUES (?, 'Scanner Demo Utama', ?, TRUE, CURRENT_TIMESTAMP)`,
    [schoolId, hashDeviceApiKey('saas_demo_device_key')],
  );
  void classrooms;
}

async function ensureAttendance(schoolId, adminId, participantIds) {
  const classroomRows = await pool.execute(
    `SELECT id, name FROM classrooms WHERE sekolah_id = ?`,
    [schoolId],
  );
  const classroomNames = new Map(classroomRows[0].map((row) => [row.id, row.name]));
  const participantRows = await pool.execute(
    `SELECT id, participant_code, full_name, classroom_id
       FROM participants WHERE sekolah_id = ? ORDER BY id`,
    [schoolId],
  );
  const participantsById = new Map(participantRows[0].map((row) => [row.id, row]));

  for (let day = 1; day <= 12; day += 1) {
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    for (let index = 0; index < participantIds.length; index += 1) {
      const participantId = participantIds[index];
      const participant = participantsById.get(participantId);
      if (!participant) continue;
      const isLate = day % 5 === 0 && index % 3 === 0;
      const checkInHour = isLate ? '08:05:00' : '07:20:00';
      const checkInStatus = isLate ? 'terlambat' : 'hadir';
      const checkInLateMinutes = isLate ? 35 : 0;
      const idUnik = `demo-check-in-${date}-${participantId}`;
      await insertOrIgnore(
        `INSERT OR IGNORE INTO attendance_logs
          (sekolah_id, id_unik, participant_id, recorded_by,
           participant_code_snapshot, participant_name_snapshot,
           classroom_name_snapshot, attendance_date, event_type,
           client_timestamp_utc, scheduled_check_out, attendance_status,
           late_minutes, scan_method)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'check_in', ?, NULL, ?, ?, 'SCAN_QR')`,
        [
          schoolId, idUnik, participantId, adminId, participant.participant_code,
          participant.full_name, classroomNames.get(participant.classroom_id) ?? 'Umum',
          date, `${date}T${checkInHour}Z`, checkInStatus, checkInLateMinutes,
        ],
      );
      const checkOutHour = index % 4 === 0 ? '14:45:00' : '15:10:00';
      await insertOrIgnore(
        `INSERT OR IGNORE INTO attendance_logs
          (sekolah_id, id_unik, participant_id, recorded_by,
           participant_code_snapshot, participant_name_snapshot,
           classroom_name_snapshot, attendance_date, event_type,
           client_timestamp_utc, scheduled_check_out, attendance_status,
           late_minutes, scan_method)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'check_out', ?, '15:00:00', 'pulang', 0, 'SCAN_QR')`,
        [
          schoolId, `demo-check-out-${date}-${participantId}`, participantId, adminId,
          participant.participant_code, participant.full_name,
          classroomNames.get(participant.classroom_id) ?? 'Umum',
          date, `${date}T${checkOutHour}Z`,
        ],
      );
    }
  }

  const lateLog = await getOne(
    `SELECT id FROM attendance_logs
       WHERE sekolah_id = ? AND attendance_status = 'terlambat'
       ORDER BY id LIMIT 1`,
    [schoolId],
  );
  if (lateLog) {
    await insertOrIgnore(
      `INSERT OR IGNORE INTO participant_late_notifications
        (sekolah_id, attendance_log_id, recipient_phone, message, status, attempts)
       VALUES (?, ?, '081234560001', 'Peserta tercatat terlambat.', 'pending', 0)`,
      [schoolId, lateLog.id],
    );
  }

  await insertOrIgnore(
    `INSERT OR IGNORE INTO attendance_exceptions
      (sekolah_id, participant_id, recorded_by, attendance_date, reason, note)
     VALUES (?, ?, ?, '2026-12-10', 'izin', 'Izin demo untuk pengujian modul')`,
    [schoolId, participantIds[0], adminId],
  );

  for (const participantId of participantIds.slice(0, 2)) {
    const participant = participantsById.get(participantId);
    if (!participant) continue;
    const date = '2026-12-11';
    await insertOrIgnore(
      `INSERT OR IGNORE INTO attendance_logs
        (sekolah_id, id_unik, participant_id, recorded_by,
         participant_code_snapshot, participant_name_snapshot,
         classroom_name_snapshot, attendance_date, event_type,
         client_timestamp_utc, attendance_status, late_minutes, scan_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'permission_out', ?, 'izin_keluar', 0, 'MANUAL')`,
      [
        schoolId, `demo-permission-out-${participantId}`, participantId, adminId,
        participant.participant_code, participant.full_name,
        classroomNames.get(participant.classroom_id) ?? 'Umum',
        date, `${date}T10:00:00Z`,
      ],
    );
    await insertOrIgnore(
      `INSERT OR IGNORE INTO attendance_logs
        (sekolah_id, id_unik, participant_id, recorded_by,
         participant_code_snapshot, participant_name_snapshot,
         classroom_name_snapshot, attendance_date, event_type,
         client_timestamp_utc, attendance_status, late_minutes, scan_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'permission_in', ?, 'izin_masuk', 0, 'MANUAL')`,
      [
        schoolId, `demo-permission-in-${participantId}`, participantId, adminId,
        participant.participant_code, participant.full_name,
        classroomNames.get(participant.classroom_id) ?? 'Umum',
        date, `${date}T11:30:00Z`,
      ],
    );
  }
}

async function ensureBillingAndPlatform(schoolId) {
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_billing_settings
      (id, monthly_price, lifetime_price) VALUES (1, 50000, 1000000)`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_payment_gateway_settings
      (id, xendit_enabled, duitku_enabled, kasera_enabled,
       public_web_url, public_api_url)
     VALUES (1, FALSE, FALSE, FALSE,
       'http://127.0.0.1:5173', 'http://127.0.0.1:4100')`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_download_settings
      (id, apk_drive_url) VALUES (1, 'https://example.test/demo-apk')`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_otp_rate_limit_settings
      (id, max_requests_per_phone, window_minutes)
     VALUES (1, 10, 30)`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_branding
      (id, application_name) VALUES (1, 'Ruang Hadir')`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO whatsapp_gateway_config
      (id, is_enabled, last_test_status, last_test_message)
     VALUES (1, FALSE, 'demo', 'Gateway demo belum terhubung')`,
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO subscription_payment_orders
      (id, sekolah_id, order_id, provider, plan, amount, status,
       provider_reference, checkout_url, expires_at)
     VALUES ('demo-order-1', ?, 'DEMO-ORDER-001', 'kasera',
       'monthly', 50000, 'pending', 'DEMO-REF-001',
       'http://127.0.0.1:5173/billing', '2027-12-31 23:59:59')`,
    [schoolId],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO school_subscription_expiry_reminders
      (sekolah_id, expires_at, recipient_phone, status, attempts)
     VALUES (?, '2027-12-31 23:59:59', '081200000001', 'pending', 0)`,
    [schoolId],
  );
}

async function ensureSuperAdmin(superHash) {
  await insertOrIgnore(
    `INSERT OR IGNORE INTO super_admins
      (username, display_name, password_hash, whatsapp_phone, is_active)
     VALUES ('demo-superadmin', 'Super Admin Demo', ?, '081300000001', TRUE)`,
    [superHash],
  );
  await pool.execute(
    `UPDATE super_admins SET display_name = 'Super Admin Demo',
    password_hash = ?, whatsapp_phone = '081300000001',
    is_active = TRUE
     WHERE username = 'demo-superadmin'`,
    [superHash],
  );
}

async function ensureActivity(schoolId, adminId) {
  await insertOrIgnore(
    `INSERT OR IGNORE INTO activity_logs
      (sekolah_id, actor_user_id, actor_name_snapshot, action,
       entity_type, entity_id, after_data)
     VALUES (?, ?, 'Administrator Sekolah', 'demo_seed',
       'school', ?, '{"source":"demo-data"}')`,
    [schoolId, adminId, String(schoolId)],
  );
  await insertOrIgnore(
    `INSERT OR IGNORE INTO platform_audit_logs
      (super_admin_id, username, method, route, status_code)
     VALUES (NULL, 'demo-superadmin', 'GET', '/api/demo', 200)`,
  );
}

async function main() {
  if (!SCHOOL_ADMIN_PASSWORD || SCHOOL_ADMIN_PASSWORD.length < 12 ||
      !SUPER_ADMIN_PASSWORD || SUPER_ADMIN_PASSWORD.length < 12) {
    throw new Error(
      'Set DEMO_SCHOOL_ADMIN_PASSWORD dan DEMO_SUPER_ADMIN_PASSWORD (minimal 12 karakter).',
    );
  }
  const adminHash = await hashPassword(SCHOOL_ADMIN_PASSWORD);
  const superHash = await hashPassword(SUPER_ADMIN_PASSWORD);
  const school = await ensureSchool();
  if (!school) throw new Error('Sekolah demo gagal dibuat.');
  const schoolId = school.id;
  const roles = await ensureRoles(schoolId);
  const admin = await ensureUsers(schoolId, roles, adminHash);
  const classrooms = await ensureClasses(schoolId);
  const participantIds = await ensureParticipants(schoolId, classrooms);
  await ensureOperationalData(schoolId, admin.id, participantIds, classrooms);
  await ensureAttendance(schoolId, admin.id, participantIds);
  await ensureBillingAndPlatform(schoolId);
  await ensureSuperAdmin(superHash);
  await ensureActivity(schoolId, admin.id);
  console.log('Data dummy demo berhasil ditambahkan.');
  console.log(`Sekolah: ${SCHOOL_CODE} / admin`);
  console.log('Super Admin: demo-superadmin');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

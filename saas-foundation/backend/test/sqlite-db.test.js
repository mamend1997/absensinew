import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSqlitePool, translateMysqlSql } from '../src/sqlite-db.js';
import { ensureRuntimeMigrations } from '../src/config/runtime-migrations.js';
import { provisionSchool } from '../src/core/school-provision.js';

process.env.JWT_SECRET ??= randomBytes(48).toString('base64url');
const { createPlatformDatabaseBackup, restoreDatabaseBackup } =
  await import('../src/core/database-backup.js');

function createTestPool(t) {
  const directory = mkdtempSync(join(tmpdir(), 'absensi-saas-sqlite-'));
  const pool = createSqlitePool(join(directory, 'test.sqlite'));
  t.after(async () => {
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
  });
  return pool;
}

test('SQLite adapter initializes the SaaS schema without overwriting existing rows', async (t) => {
  const pool = createTestPool(t);
  await ensureRuntimeMigrations(pool);
  await pool.execute(
    `UPDATE platform_branding SET application_name = 'Preserved name' WHERE id = 1`,
  );
  await pool.initializeSchema();

  const tables = await pool.listTables();
  const [branding] = await pool.execute(
    'SELECT application_name FROM platform_branding WHERE id = 1',
  );
  const [backupSettings] = await pool.execute(
    'SELECT id FROM platform_backup_settings WHERE id = 1',
  );
  const participantColumns = await pool.getTableColumns('participants');
  const schoolBrandingColumns = await pool.getTableColumns('school_branding_config');
  assert.ok(tables.some(({ table_name: name }) => name === 'schools'));
  assert.ok(tables.some(({ table_name: name }) => name === 'attendance_logs'));
  assert.ok(tables.some(({ table_name: name }) => name === 'school_trash'));
  assert.ok(tables.some(({ table_name: name }) => name === 'employee_positions'));
  assert.ok(tables.some(({ table_name: name }) => name === 'employee_position_catalog_state'));
  assert.ok(tables.some(({ table_name: name }) => name === 'custom_event_attendance'));
  assert.equal(branding[0].application_name, 'Preserved name');
  assert.equal(backupSettings.length, 1);
  assert.ok(participantColumns.some(({ column_name: name }) => name === 'photo_data'));
  assert.ok(schoolBrandingColumns.some(({ column_name: name }) => name === 'card_back_text'));
  assert.ok(schoolBrandingColumns.some(({ column_name: name }) => name === 'card_design'));
});

test('SQLite binds booleans as integers and provisions the initial roles and schedules', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();

  const [values] = await pool.execute('SELECT ? AS enabled, ? AS disabled', [true, false]);
  assert.equal(values[0].enabled, 1);
  assert.equal(values[0].disabled, 0);

  const schoolId = await pool.transaction((connection) => provisionSchool(connection, {
    slug: 'cibaduyu',
    schoolCode: '4321',
    name: 'SMKN 2 Cibaduyut',
    adminUsername: 'admin',
    adminName: 'Admin Sekolah',
    passwordHash: 'test-hash',
    status: 'lifetime',
    quota: 500,
    timezone: 'Asia/Jakarta',
  }));
  const [roles] = await pool.execute(
    'SELECT role_key, is_system FROM roles WHERE sekolah_id = ? ORDER BY role_key',
    [schoolId],
  );
  const [schedules] = await pool.execute(
    'SELECT weekday, is_working_day FROM weekly_operational_schedules WHERE sekolah_id = ? ORDER BY weekday',
    [schoolId],
  );

  assert.equal(roles.length, 4);
  assert.ok(roles.some((role) => role.role_key === 'admin-sekolah' && role.is_system === 1));
  assert.equal(schedules.length, 7);
  assert.deepEqual(schedules.map((schedule) => schedule.is_working_day), [0, 1, 1, 1, 1, 1, 0]);
});

test('SQLite adapter adds the profile photo column to existing users tables', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  await pool.execute('ALTER TABLE users DROP COLUMN profile_photo_data');

  await pool.initializeSchema();

  const columns = await pool.getTableColumns('users');
  assert.ok(columns.some((column) => column.column_name === 'profile_photo_data'));
});

test('SQLite adapter adds the photo column to existing employee tables', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  await pool.execute('ALTER TABLE employees DROP COLUMN photo_data');

  await pool.initializeSchema();

  const columns = await pool.getTableColumns('employees');
  assert.ok(columns.some((column) => column.column_name === 'photo_data'));
});

test('SQLite adapter adds checkout enforcement to existing operational settings', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  await pool.execute('ALTER TABLE operational_settings DROP COLUMN enforce_check_out_start');

  await pool.initializeSchema();

  const columns = await pool.getTableColumns('operational_settings');
  assert.ok(columns.some((column) => column.column_name === 'enforce_check_out_start'));
});

test('SQLite adapter adds missing employee sync cursors to existing databases', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  await pool.execute(
    'ALTER TABLE school_google_sheets_sync_state DROP COLUMN last_synced_employee_record_id',
  );
  await pool.execute(
    'ALTER TABLE school_google_sheets_sync_state DROP COLUMN last_synced_employee_log_id',
  );

  await pool.initializeSchema();

  const columns = await pool.getTableColumns('school_google_sheets_sync_state');
  assert.ok(columns.some((column) =>
    column.column_name === 'last_synced_employee_record_id',
  ));
  assert.ok(columns.some((column) =>
    column.column_name === 'last_synced_employee_log_id',
  ));
});

test('SQLite adapter upgrades existing platform WhatsApp and payment gateway settings', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  await pool.execute('ALTER TABLE whatsapp_gateway_config DROP COLUMN last_test_message');
  await pool.execute('ALTER TABLE whatsapp_gateway_config DROP COLUMN last_test_status');
  await pool.execute('ALTER TABLE whatsapp_gateway_config DROP COLUMN last_test_at');
  await pool.execute('ALTER TABLE platform_payment_gateway_settings DROP COLUMN public_api_url');
  await pool.execute('ALTER TABLE platform_payment_gateway_settings DROP COLUMN public_web_url');
  await pool.execute('ALTER TABLE platform_payment_gateway_settings DROP COLUMN kasera_enabled');

  await pool.initializeSchema();

  await pool.execute(
    `UPDATE whatsapp_gateway_config
        SET last_test_at = ?, last_test_status = ?, last_test_message = ?
      WHERE id = 1`,
    ['2026-12-18 00:00:00', 'success', 'Gateway siap'],
  );
  await pool.execute(
    `UPDATE platform_payment_gateway_settings
        SET kasera_enabled = ?, public_web_url = ?, public_api_url = ?
      WHERE id = 1`,
    [0, 'https://web.example', 'https://api.example'],
  );

  const [whatsapp] = await pool.execute(
    'SELECT last_test_at, last_test_status, last_test_message FROM whatsapp_gateway_config WHERE id = 1',
  );
  const [payment] = await pool.execute(
    'SELECT kasera_enabled, public_web_url, public_api_url FROM platform_payment_gateway_settings WHERE id = 1',
  );
  assert.equal(whatsapp[0].last_test_status, 'success');
  assert.equal(whatsapp[0].last_test_message, 'Gateway siap');
  assert.equal(payment[0].public_web_url, 'https://web.example');
  assert.equal(payment[0].public_api_url, 'https://api.example');
});

test('MySQL runtime migrations upgrade operational settings for online saves', async () => {
  const statements = [];
  const pool = {
    dialect: 'mysql',
    async execute(sql) {
      statements.push(sql);
      if (sql.includes("TABLE_NAME = 'operational_settings'")) {
        return [[
          { COLUMN_NAME: 'sekolah_id' },
          { COLUMN_NAME: 'scanner_pin_hash' },
          { COLUMN_NAME: 'scan_cooldown_minutes' },
          { COLUMN_NAME: 'scan_welcome_message' },
          { COLUMN_NAME: 'scan_success_message' },
          { COLUMN_NAME: 'scan_failure_message' },
        ]];
      }
      return [[]];
    },
  };

  await ensureRuntimeMigrations(pool);

  const trashMigration = statements.find((sql) =>
    /CREATE TABLE IF NOT EXISTS school_trash/i.test(sql),
  );
  assert.ok(trashMigration);
  assert.match(trashMigration, /expires_at DATETIME\(3\) NOT NULL/);

  const updatedByMigration = statements.find((sql) =>
    /ADD COLUMN updated_by BIGINT UNSIGNED/i.test(sql),
  );
  assert.ok(updatedByMigration);
  assert.match(updatedByMigration, /FOREIGN KEY \(sekolah_id, updated_by\)/);

  const holidayMigration = statements.find((sql) =>
    /CREATE TABLE IF NOT EXISTS school_holidays/i.test(sql),
  );
  assert.ok(holidayMigration);
  assert.match(holidayMigration, /PRIMARY KEY \(sekolah_id, holiday_date\)/);
  assert.match(holidayMigration, /REFERENCES users \(sekolah_id, id\)/);
  const employeeMigration = statements.find((sql) =>
    /CREATE TABLE IF NOT EXISTS employees/i.test(sql),
  );
  assert.match(employeeMigration, /photo_data MEDIUMTEXT NULL/);
  assert.ok(statements.includes('ALTER TABLE employees ADD COLUMN photo_data MEDIUMTEXT NULL AFTER gender'));
  assert.ok(statements.some((sql) =>
    /CREATE TABLE IF NOT EXISTS custom_event_attendance/i.test(sql),
  ));
  assert.ok(statements.some((sql) =>
    /ADD COLUMN enforce_check_out_start BOOLEAN NOT NULL DEFAULT TRUE/i.test(sql),
  ));
});

test('SQLite schema validation rejects an existing table with missing columns', async (t) => {
  const pool = createTestPool(t);
  await pool.execute('CREATE TABLE platform_branding (id INTEGER PRIMARY KEY)');
  await assert.rejects(
    pool.initializeSchema(),
    /platform_branding kehilangan kolom wajib/,
  );
});

test('SQLite adapter supports nested transactions, rollback, and MySQL upserts', async (t) => {
  const pool = createTestPool(t);
  await pool.execute('CREATE TABLE sample (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');

  await assert.rejects(pool.transaction(async (connection) => {
    await connection.execute('INSERT INTO sample (id, name) VALUES (?, ?)', [1, 'rolled back']);
    await pool.transaction(async (nested) => {
      await nested.execute('INSERT INTO sample (id, name) VALUES (?, ?)', [2, 'nested']);
    });
    throw new Error('force rollback');
  }), /force rollback/);

  await pool.execute('INSERT INTO sample (id, name) VALUES (?, ?)', [1, 'initial']);
  await pool.execute('INSERT IGNORE INTO sample (id, name) VALUES (?, ?)', [1, 'ignored']);
  await pool.execute(
    `INSERT INTO sample (id, name) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE name = VALUES(name)`,
    [1, 'updated'],
  );
  const [rows] = await pool.execute('SELECT id, name FROM sample ORDER BY id');
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ id: 1, name: 'updated' }]);
  assert.match(
    translateMysqlSql('SELECT * FROM sample FOR UPDATE'),
    /SELECT \* FROM sample\s*$/i,
  );
});

test('SQLite adapter treats MySQL advisory locks as parameterless no-ops', async (t) => {
  const pool = createTestPool(t);
  const [acquired] = await pool.execute(
    'SELECT GET_LOCK(?, 0) AS acquired',
    ['google-sheets-4'],
  );
  const [released] = await pool.execute(
    'SELECT RELEASE_LOCK(?)',
    ['google-sheets-4'],
  );

  assert.equal(acquired[0].acquired, 1);
  assert.equal(released.length, 1);
});

test('SQLite adapter reports MySQL-compatible check and delete constraint errors', async (t) => {
  const pool = createTestPool(t);
  await pool.execute('CREATE TABLE parents (id INTEGER PRIMARY KEY)');
  await pool.execute(
    'CREATE TABLE children (id INTEGER PRIMARY KEY CHECK (id > 0), parent_id INTEGER REFERENCES parents(id))',
  );
  await assert.rejects(
    pool.execute('INSERT INTO children (id) VALUES (?)', [-1]),
    { code: 'ER_CHECK_CONSTRAINT_VIOLATED' },
  );
  await pool.execute('INSERT INTO parents (id) VALUES (?)', [1]);
  await pool.execute('INSERT INTO children (id, parent_id) VALUES (?, ?)', [1, 1]);
  await assert.rejects(
    pool.execute('DELETE FROM parents WHERE id = ?', [1]),
    { code: 'ER_ROW_IS_REFERENCED_2' },
  );
});

test('SQLite platform backup restores rows and binary values', async (t) => {
  const pool = createTestPool(t);
  await pool.initializeSchema();
  const originalLogo = Buffer.from([0, 1, 2, 255]);
  await pool.execute(
    'UPDATE platform_branding SET logo_mime_type = ?, logo_data = ? WHERE id = 1',
    ['image/png', originalLogo],
  );
  const backup = await createPlatformDatabaseBackup(pool);

  const connection = await pool.getConnection();
  try {
    await connection.execute(
      'UPDATE platform_branding SET logo_mime_type = ?, logo_data = ? WHERE id = 1',
      ['image/jpeg', Buffer.from([9])],
    );
    const restored = await restoreDatabaseBackup(
      connection,
      JSON.stringify(backup),
      'platform',
    );
    assert.ok(restored.restored_tables > 0);
  } finally {
    connection.release();
  }

  const [branding] = await pool.execute(
    'SELECT logo_mime_type, logo_data FROM platform_branding WHERE id = 1',
  );
  assert.equal(branding[0].logo_mime_type, 'image/png');
  assert.deepEqual(Buffer.from(branding[0].logo_data), originalLogo);
});

test('SQLite adapter translates MySQL date functions and serializes connections', async (t) => {
  const pool = createTestPool(t);
  const [rows] = await pool.execute(
    `SELECT DATE_ADD(?, INTERVAL 1 MONTH) AS added,
            DAYOFWEEK(?) AS weekday,
            TIME_FORMAT(?, '%H:%i:%s') AS formatted,
            UNIX_TIMESTAMP(?) AS epoch`,
    [
      '2024-01-31 10:00:00',
      '2024-11-24',
      '9:05:07',
      '2024-11-24 00:00:00',
    ],
  );
  assert.equal(rows[0].added, '2024-02-29 10:00:00');
  assert.equal(rows[0].weekday, 1);
  assert.equal(rows[0].formatted, '09:05:07');
  assert.equal(rows[0].epoch, 1732406400);

  const connection = await pool.getConnection();
  let queryCompleted = false;
  const pendingQuery = pool.execute('SELECT 1').then(() => { queryCompleted = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(queryCompleted, false);
  connection.release();
  await pendingQuery;
  assert.equal(queryCompleted, true);
});

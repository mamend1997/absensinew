import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

process.env.JWT_SECRET ??= randomBytes(48).toString('base64url');
const { app } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { signToken } = await import('../src/security.js');

async function startServer() {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
}

async function closeServer(server) {
  server.closeAllConnections();
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test('academic years create idempotently and allow switching one active year', async (t) => {
  await pool.initializeSchema();
  const schoolUser = {
    id: 1,
    sekolah_id: 1,
    role_id: 1,
    classroom_id: null,
    username: 'admin',
    whatsapp_phone: null,
    auth_version: 0,
    display_name: 'Admin',
    role_key: 'admin-sekolah',
    role_name: 'Admin Sekolah',
    permissions: JSON.stringify(['participants.view', 'participants.edit', 'attendance.view']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'SMK PGRI Cikoneng',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    trial_ends_at: null,
    subscription_expires_at: null,
    subscription_expired: 0,
  };
  const years = [];
  const reportQueries = [];
  const yearDataWrites = [];
  const recentRows = Array.from({ length: 20 }, (_item, index) => ({
    id_unik: `scan-${index}`,
    participant_id: String(index + 1),
    participant_name: `Peserta ${index + 1}`,
    attendance_date: '2026-01-01',
    event_type: 'check_in',
    client_timestamp_utc: `2026-01-01T00:${String(index).padStart(2, '0')}:00.000Z`,
    person_type: 'participant',
  }));
  let nextId = 1;
  const connection = {
    async beginTransaction() {},
    async execute(sql, parameters = []) {
      if (sql.includes('INSERT INTO school_academic_year_data_state') ||
          sql.includes('INSERT INTO school_academic_year_roster') ||
          sql.includes('INSERT INTO school_academic_year_settings')) {
        yearDataWrites.push({ sql, parameters });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT is_initialized FROM school_academic_year_data_state')) return [[]];
      if (sql.includes('SELECT academic_year_id FROM school_academic_year_settings')) return [[]];
      if (sql.includes('SELECT id FROM schools')) return [[{ id: 1 }]];
      if (sql.includes('SELECT id, year_label, is_active, created_at')) {
        return [years.filter((year) => year.sekolah_id === parameters[0])
          .sort((left, right) => right.year_label.localeCompare(left.year_label))];
      }
      if (sql.includes('SELECT id, is_active FROM school_academic_years')) {
        return [years.filter((year) => year.sekolah_id === parameters[0] && year.year_label === parameters[1])];
      }
      if (/SELECT id,\s*year_label,\s*is_active\s+FROM school_academic_years/i.test(sql)) {
        return [years.filter((year) => year.sekolah_id === parameters[0] && year.id === parameters[1])];
      }
      if (sql.includes('SELECT id FROM school_academic_years') && sql.includes('is_active = 1')) {
        return [years.filter((year) => year.sekolah_id === parameters[0] && year.is_active)];
      }
      if (sql.includes('SELECT id FROM school_academic_years')) {
        return [years.filter((year) => year.sekolah_id === parameters[0] && year.year_label === parameters[1])];
      }
      if (sql.includes('INSERT INTO school_academic_years')) {
        const row = {
          id: nextId++,
          sekolah_id: parameters[0],
          year_label: parameters[1],
          is_active: /VALUES\s*\(\?,\s*\?,\s*1/i.test(sql),
          start_date: parameters.length > 2 ? parameters[2] : null,
          end_date: parameters.length > 3 ? parameters[3] : null,
          created_at: new Date().toISOString(),
        };
        if (sql.includes('VALUES (?, ?, ?, ?, 0)')) {
          row.start_date = parameters[2];
          row.end_date = parameters[3];
          row.is_active = false;
        }
        years.push(row);
        return [{ insertId: row.id, affectedRows: 1 }];
      }
      if (sql.includes('UPDATE school_academic_years') && sql.includes('SET start_date =')) {
        const year = years.find((item) => item.sekolah_id === parameters[2] && item.id === parameters[3]);
        if (year) {
          year.start_date = parameters[0];
          year.end_date = parameters[1];
        }
        return [{ affectedRows: year ? 1 : 0 }];
      }
      if (sql.includes('DELETE FROM school_academic_years')) {
        const index = years.findIndex((year) =>
          year.sekolah_id === parameters[0] && year.id === parameters[1] && !year.is_active);
        if (index >= 0) years.splice(index, 1);
        return [{ affectedRows: index >= 0 ? 1 : 0 }];
      }
      if (sql.includes('UPDATE school_academic_years SET is_active = 0')) {
        years.filter((year) => year.sekolah_id === parameters[0]).forEach((year) => { year.is_active = false; });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE school_academic_years SET is_active = 1')) {
        const year = years.find((item) => item.sekolah_id === parameters[0] && item.id === parameters[1]);
        if (year) year.is_active = true;
        return [{ affectedRows: year ? 1 : 0 }];
      }
      throw new Error(`Unexpected transaction query: ${sql}`);
    },
    async commit() {},
    async rollback() {},
    release() {},
  };

  t.mock.method(pool, 'execute', async (sql) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('SELECT timezone FROM operational_settings')) return [[{ timezone: 'Asia/Jakarta' }]];
    if (sql.includes('SELECT year_label, start_date, end_date') && sql.includes('FROM school_academic_years')) {
      return [years.filter((year) => year.sekolah_id === 1 && year.is_active)];
    }
    if (sql.includes('FROM school_academic_year_data_state')) return [[]];
    if (sql.includes('FROM school_academic_years ay') && sql.includes('school_academic_year_data_state')) {
      const activeYear = years.find((year) => year.sekolah_id === 1 && year.is_active);
      return [activeYear ? [{ academic_year_id: activeYear.id, is_initialized: null }] : []];
    }
    if (sql.includes('FROM school_academic_year_settings')) return [[]];
    if (sql.includes('FROM operational_settings WHERE sekolah_id')) {
      return [[{
        timezone: 'Asia/Jakarta',
        check_in_deadline: '08:00:00',
        lateness_tolerance_minutes: 0,
        check_out_start: '15:00:00',
        scan_cooldown_minutes: 5,
        scan_welcome_message: 'Welcome',
        scan_success_message: 'Success',
        scan_failure_message: 'Failed',
      }]];
    }
    if (sql.includes('FROM weekly_operational_schedules') ||
        sql.includes('FROM school_holidays') ||
        sql.includes('FROM participant_operational_overrides') ||
        sql.includes('FROM staff_operational_overrides') ||
        sql.includes('FROM employee_operational_overrides')) return [[]];
    if (sql.includes('recent_scans')) {
      assert.match(sql, /LIMIT 20/i);
      return [recentRows];
    }
    if (sql.includes('FROM school_whatsapp_gateway_config') ||
        sql.includes('FROM school_google_sheets_config') ||
        sql.includes('FROM school_google_sheets_sync_state')) return [[]];
    if (sql.includes('FROM attendance_logs') || sql.includes('FROM attendance_exceptions') ||
        sql.includes('FROM employee_attendance_records')) {
      reportQueries.push(sql);
      return [[]];
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  });
  t.mock.method(pool, 'transaction', async (work) => work(connection));

  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  const request = (path, options = {}) => fetch(
    `http://127.0.0.1:${server.address().port}/api/school${path}`,
    {
      ...options,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
    },
  );
  try {
    const listResponse = await request('/academic-years');
    assert.equal(listResponse.status, 200);
    const initialYears = (await listResponse.json()).academic_years;
    assert.equal(initialYears.length, 1);
    assert.match(initialYears[0].year_label, /^\d{4}\/\d{4}$/);
    assert.equal(Boolean(initialYears[0].is_active), true);

    const invalidResponse = await request('/academic-years', {
      method: 'POST',
      body: JSON.stringify({ year_label: '2027/2029' }),
    });
    assert.equal(invalidResponse.status, 400);

    const createOptions = {
      method: 'POST',
      body: JSON.stringify({
        year_label: '2027/2028',
        start_date: '2027-08-01',
        end_date: '2028-07-31',
        copy_options: {
          participants: true,
          employees: false,
          extracurriculars: true,
          attendanceSettings: true,
        },
        settings_snapshot: {
          timezone: 'Asia/Jakarta',
          check_in_deadline: '08:00:00',
          lateness_tolerance_minutes: 0,
          check_out_start: '15:00:00',
          scan_cooldown_minutes: 5,
          scan_welcome_message: 'Welcome',
          scan_success_message: 'Success',
          scan_failure_message: 'Failed',
          weekly_schedules: [],
          holidays: [],
          participant_overrides: [],
          staff_overrides: [],
        },
      }),
    };
    const createResponse = await request('/academic-years', createOptions);
    assert.equal(createResponse.status, 201);
    assert.ok(yearDataWrites.some(({ sql }) => sql.includes('INSERT INTO school_academic_year_data_state')));
    assert.ok(yearDataWrites.some(({ sql }) => sql.includes('FROM participants')));
    assert.ok(!yearDataWrites.some(({ sql }) => sql.includes("SELECT sekolah_id, ?, 'employee'")));
    assert.ok(yearDataWrites.some(({ sql }) => sql.includes('INSERT INTO school_academic_year_settings')));
    const duplicateResponse = await request('/academic-years', createOptions);
    assert.equal(duplicateResponse.status, 201);
    assert.equal(years.filter((year) => year.year_label === '2027/2028').length, 1);
    const invalidRangeResponse = await request('/academic-years', {
      method: 'POST',
      body: JSON.stringify({
        year_label: '2028/2029',
        start_date: '2029-01-01',
        end_date: '2028-12-31',
      }),
    });
    assert.equal(invalidRangeResponse.status, 400);

    const createdYear = years.find((year) => year.year_label === '2027/2028');
    const updateResponse = await request(`/academic-years/${createdYear.id}`, {
      method: 'PUT',
      body: JSON.stringify({ start_date: '2027-07-15', end_date: '2028-06-30' }),
    });
    assert.equal(updateResponse.status, 200);
    assert.equal(createdYear.start_date, '2027-07-15');
    assert.equal(createdYear.end_date, '2028-06-30');

    const activateResponse = await request('/academic-years/active', {
      method: 'PUT',
      body: JSON.stringify({ year_label: '2027/2028' }),
    });
    assert.equal(activateResponse.status, 200);
    assert.equal(years.filter((year) => year.is_active).length, 1);
    assert.equal(years.find((year) => year.year_label === '2027/2028').is_active, true);
    const activeDeleteResponse = await request(`/academic-years/${createdYear.id}`, { method: 'DELETE' });
    assert.equal(activeDeleteResponse.status, 409);

    await request('/academic-years/active', {
      method: 'PUT',
      body: JSON.stringify({ year_label: initialYears[0].year_label }),
    });
    const deleteResponse = await request(`/academic-years/${createdYear.id}`, { method: 'DELETE' });
    assert.equal(deleteResponse.status, 200);
    assert.equal(years.some((year) => year.id === createdYear.id), false);

    const recentResponse = await request('/attendance/recent');
    assert.equal(recentResponse.status, 200);
    assert.equal((await recentResponse.json()).attendance.length, 20);

    const reportResponse = await request('/attendance/report?from=2026-01-01&to=2026-01-31&participant_id=1');
    assert.equal(reportResponse.status, 200);
    const participantQueries = reportQueries.filter((sql) =>
      sql.includes('FROM attendance_logs') || sql.includes('FROM attendance_exceptions'));
    assert.equal(participantQueries.length, 2);
    assert.ok(participantQueries.every((sql) => sql.includes('AND a.participant_id = ?') ||
      sql.includes('AND e.participant_id = ?')));
    const employeeResponse = await request('/attendance/report?from=2026-01-01&to=2026-01-31&person_type=employee&participant_id=550e8400-e29b-41d4-a716-446655440000');
    assert.equal(employeeResponse.status, 200);
    const employeeQueries = reportQueries.filter((sql) =>
      sql.includes('FROM employee_attendance_records'));
    assert.equal(employeeQueries.length, 1);
    assert.ok(employeeQueries[0].includes('AND a.employee_id = ?'));
  } finally {
    await closeServer(server);
  }
});

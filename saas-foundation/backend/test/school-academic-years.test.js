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
  let nextId = 1;
  const connection = {
    async beginTransaction() {},
    async execute(sql, parameters = []) {
      if (sql.includes('SELECT id FROM schools')) return [[{ id: 1 }]];
      if (sql.includes('SELECT id, year_label, is_active, created_at')) {
        return [years.filter((year) => year.sekolah_id === parameters[0])
          .sort((left, right) => right.year_label.localeCompare(left.year_label))];
      }
      if (sql.includes('SELECT id, is_active FROM school_academic_years')) {
        return [years.filter((year) => year.sekolah_id === parameters[0] && year.year_label === parameters[1])];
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
          is_active: parameters[2] === 1,
          created_at: new Date().toISOString(),
        };
        years.push(row);
        return [{ insertId: row.id, affectedRows: 1 }];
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
      body: JSON.stringify({ year_label: '2027/2028' }),
    };
    const createResponse = await request('/academic-years', createOptions);
    assert.equal(createResponse.status, 201);
    const duplicateResponse = await request('/academic-years', createOptions);
    assert.equal(duplicateResponse.status, 201);
    assert.equal(years.filter((year) => year.year_label === '2027/2028').length, 1);

    const activateResponse = await request('/academic-years/active', {
      method: 'PUT',
      body: JSON.stringify({ year_label: '2027/2028' }),
    });
    assert.equal(activateResponse.status, 200);
    assert.equal(years.filter((year) => year.is_active).length, 1);
    assert.equal(years.find((year) => year.year_label === '2027/2028').is_active, true);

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

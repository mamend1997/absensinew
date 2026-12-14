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

test('recent attendance returns tenant scans and requires attendance-view permission', async (t) => {
  let permissions = ['attendance.view'];
  const statements = [];
  const schoolUser = {
    id: 1,
    sekolah_id: 1,
    role_id: 1,
    classroom_id: null,
    username: 'admin',
    auth_version: 0,
    display_name: 'Admin',
    role_key: 'admin-sekolah',
    role_name: 'Admin Sekolah',
    permissions: JSON.stringify(permissions),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  t.mock.method(pool, 'execute', async (sql, parameters = []) => {
    statements.push({ sql, parameters });
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) {
      return [[{ ...schoolUser, permissions: JSON.stringify(permissions) }]];
    }
    if (sql.includes('SELECT timezone FROM operational_settings')) {
      return [[{ timezone: 'Asia/Jakarta' }]];
    }
    if (sql.includes('FROM (') && sql.includes('attendance_logs a')) {
      return [[{
        id_unik: 'scan-1',
        participant_id: 'participant-1',
        participant_name: 'Peserta Uji',
        attendance_date: '2025-01-02',
        event_type: 'check_in',
        client_timestamp_utc: '2025-01-01T18:00:00.000Z',
        person_type: 'participant',
      }]];
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  });

  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  const url = `http://127.0.0.1:${server.address().port}/api/school/attendance/recent`;
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).attendance.map(({ id_unik }) => id_unik), ['scan-1']);

    const query = statements.find(({ sql }) => sql.includes('FROM (') && sql.includes('attendance_logs a'));
    assert.ok(query);
    assert.match(query.sql, /employee_attendance_records/);
    assert.match(query.sql, /employee_attendance_logs/);
    assert.match(query.sql, /LIMIT 20/);
    assert.equal(String(query.parameters[0]), '1');
    assert.match(query.parameters[1], /^\d{4}-\d{2}-\d{2}$/);

    permissions = [];
    const denied = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(denied.status, 403);
  } finally {
    await closeServer(server);
  }
});

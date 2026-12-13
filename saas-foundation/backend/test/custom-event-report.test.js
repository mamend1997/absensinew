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

test('custom event report returns event-specific attendance and requires attendance-view permission', async (t) => {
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
    if (sql.includes('FROM custom_event_attendance a')) {
      return [[{
        participant_id: '17',
        participant_code: 'S-17',
        participant_name: 'Peserta Uji',
        classroom_name: 'Kelas 7A',
        attendance_date: '2026-12-14',
        client_timestamp_utc: '2026-12-14 00:30:00.000',
        scan_method: 'SCAN_QR',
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
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/school/attendance/custom-events/report`;
  try {
    const response = await fetch(
      `${baseUrl}?event_id=event_1&from=2026-12-01&to=2026-12-31`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.event_id, 'event_1');
    assert.deepEqual(result.attendance.map(({ participant_id }) => participant_id), ['17']);

    const reportQuery = statements.find(({ sql }) => sql.includes('FROM custom_event_attendance a'));
    assert.ok(reportQuery);
    assert.match(reportQuery.sql, /a\.event_id = \?/);
    assert.match(reportQuery.sql, /a\.attendance_date BETWEEN \? AND \?/);
    assert.deepEqual(reportQuery.parameters, ['1', 'event_1', '2026-12-01', '2026-12-31']);

    const invalidEventId = await fetch(
      `${baseUrl}?event_id=invalid%2Fid&from=2026-12-01&to=2026-12-31`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(invalidEventId.status, 400);

    permissions = [];
    const denied = await fetch(
      `${baseUrl}?event_id=event_1&from=2026-12-01&to=2026-12-31`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(denied.status, 403);
  } finally {
    await closeServer(server);
  }
});

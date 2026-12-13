import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

process.env.JWT_SECRET ??= randomBytes(48).toString('base64url');
const { app } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { hashPassword, signToken, verifyToken } = await import('../src/security.js');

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

test('school profile updates identity and rotates the current token after password change', async (t) => {
  const oldPassword = 'CurrentPass1!';
  const passwordHash = await hashPassword(oldPassword);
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
    permissions: JSON.stringify([]),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    trial_ends_at: null,
    subscription_expires_at: null,
    subscription_expired: 0,
  };
  const writes = [];
  t.mock.method(pool, 'execute', async (sql, parameters = []) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('LOWER(username) = LOWER(?)')) return [[]];
    if (sql.includes('whatsapp_phone = ? AND id <> ?')) return [[]];
    if (sql.includes('SELECT password_hash, auth_version FROM users')) {
      return [[{ password_hash: passwordHash, auth_version: 0 }]];
    }
    if (sql.includes('SELECT auth_version FROM users')) return [[{ auth_version: 1 }]];
    if (sql.startsWith('UPDATE users SET')) {
      writes.push({ sql, parameters });
      return [{ affectedRows: 1 }];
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
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  try {
    const profileResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/profile`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          display_name: 'Nama Baru',
          username: 'admin.baru',
          whatsapp_phone: '+628123456789',
        }),
      },
    );
    assert.equal(profileResponse.status, 200);
    const profile = await profileResponse.json();
    assert.equal(profile.user.display_name, 'Nama Baru');
    assert.equal(profile.user.username, 'admin.baru');
    assert.equal(profile.user.whatsapp_phone, '+628123456789');

    const invalidPasswordResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/profile/password`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          current_password: 'WrongPass1!',
          new_password: 'UpdatedPass2!',
        }),
      },
    );
    assert.equal(invalidPasswordResponse.status, 400);
    assert.equal(writes.length, 1);

    const passwordResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/profile/password`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          current_password: oldPassword,
          new_password: 'UpdatedPass2!',
        }),
      },
    );
    assert.equal(passwordResponse.status, 200);
    const passwordResult = await passwordResponse.json();
    assert.equal(verifyToken(passwordResult.access_token).authVersion, 1);
    assert.equal(writes.length, 2);
    assert.match(writes[1].sql, /auth_version = auth_version \+ 1/);
  } finally {
    await closeServer(server);
  }
});

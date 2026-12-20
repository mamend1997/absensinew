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

test('deleting a login account archives it and preserves linked history for recovery', async (t) => {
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
    permissions: JSON.stringify(['school.users.delete']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  const employee = {
    id: 2,
    sekolah_id: 1,
    role_id: 2,
    classroom_id: null,
    username: 'pegawai',
    display_name: 'Pegawai Uji',
    whatsapp_phone: null,
    qr_code: 'EMP-2',
    password_hash: 'stored-hash',
    auth_version: 0,
    is_active: 1,
    created_at: '2025-01-01 00:00:00',
    updated_at: '2025-01-01 00:00:00',
  };
  const statements = [];
  let archivedSnapshot;
  const connection = {
    async execute(sql, parameters = []) {
      statements.push({ sql, parameters });
      if (sql.includes('FROM users WHERE sekolah_id = ? AND id = ?')) return [[employee]];
      if (sql.includes('FROM staff_operational_overrides')) {
        return [[{ sekolah_id: 1, user_id: 2, weekday: 1, check_in_deadline: '08:00:00', check_out_start: null }]];
      }
      if (sql.includes('FROM employee_attendance_logs')) {
        return [[{ id: 40, sekolah_id: 1, id_unik: 'scan-id', user_id: 2 }]];
      }
      if (sql.includes('FROM attendance_exceptions')) return [[{ id: 50 }]];
      if (sql.includes('FROM attendance_logs')) return [[{ id: 60 }]];
      if (sql.includes('FROM activity_logs')) return [[{ id: 70 }]];
      if (sql.includes('FROM school_holidays')) return [[{ holiday_date: '2025-01-02' }]];
      if (sql.includes('FROM operational_settings')) return [[{ updated_by: 2 }]];
      if (sql.includes('INSERT INTO school_trash')) {
        archivedSnapshot = JSON.parse(parameters[4]);
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };

  t.mock.method(pool, 'execute', async (sql) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('SELECT * FROM users WHERE sekolah_id = ? AND id = ?')) return [[employee]];
    if (sql.includes('SELECT role_key FROM roles')) return [[{ role_key: 'operator-scanner' }]];
    throw new Error(`Unexpected pool query: ${sql}`);
  });
  if (pool.dialect === 'sqlite') {
    t.mock.method(pool, 'transaction', async (work) => work(connection));
  } else {
    t.mock.method(pool, 'getConnection', async () => connection);
  }

  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/users/2`,
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(response.status, 204);
    assert.equal(archivedSnapshot.row.id, 2);
    assert.equal(archivedSnapshot.staff_operational_overrides.length, 1);
    assert.equal(archivedSnapshot.employee_attendance_logs[0].id, 40);
    assert.deepEqual(archivedSnapshot.attendance_exceptions, [{ id: 50 }]);
    assert.deepEqual(archivedSnapshot.attendance_log_ids, [60]);
    assert.deepEqual(archivedSnapshot.activity_log_ids, [70]);
    assert.deepEqual(archivedSnapshot.school_holiday_dates, ['2025-01-02']);
    assert.equal(archivedSnapshot.operational_settings_updated_by, true);
    assert.ok(statements.some(({ sql }) => sql.startsWith('DELETE FROM users')));
    assert.ok(!statements.some(({ sql }) => /UPDATE users SET is_active = FALSE/.test(sql)));
  } finally {
    await closeServer(server);
  }
});

test('creating a staff record does not create a login account', async (t) => {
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
    permissions: JSON.stringify(['school.users.edit']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  const statements = [];
  let savedEmployeePhoto = null;
  let savedEmployeeQr = null;
  const execute = async (sql, parameters = []) => {
    statements.push({ sql, parameters });
    if (sql.includes('SELECT id FROM schools WHERE id = ?')) return [[]];
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('SELECT id, qr_code, participant_code FROM participants')) {
      return [[{ id: 12, qr_code: 'DUPLICATE', participant_code: 'STU-12' }]];
    }
    if (sql.includes('SELECT id, qr_code FROM employees') ||
        sql.includes('SELECT id, qr_code FROM users')) return [[]];
    if (sql.includes('FROM school_academic_years ay') && sql.includes('school_academic_year_data_state')) return [[]];
    if (sql.startsWith('INSERT INTO employees')) {
      savedEmployeeQr = parameters[6];
      savedEmployeePhoto = parameters[8];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE employees')) {
      savedEmployeePhoto = parameters[6];
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('FROM employees e') && sql.includes('e.photo_data')) {
      return [[{ id: parameters[1], photo_data: savedEmployeePhoto }]];
    }
    if (sql.includes('FROM employees WHERE sekolah_id = ? AND id = ?')) {
      return [[{
        id: parameters[1],
        name: 'Pegawai Uji',
        position: 'Guru Senior',
        phone: null,
        employee_code: null,
        qr_code: savedEmployeeQr,
        gender: null,
        photo_data: savedEmployeePhoto,
        is_active: 1,
      }]];
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  };
  t.mock.method(pool, 'execute', execute);
  if (pool.dialect === 'sqlite') {
    t.mock.method(pool, 'transaction', async (work) => work({ dialect: 'sqlite', execute }));
  } else {
    t.mock.method(pool, 'getConnection', async () => ({
      execute,
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    }));
  }
  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/employees`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Pegawai Uji',
          position: 'Guru',
          photo_data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AAAAAElFTkSuQmCC',
        }),
      },
    );
    assert.equal(response.status, 201);
    const payload = await response.json();
    assert.match(payload.employee.id, /^[0-9a-f-]{36}$/i);
    assert.equal(payload.employee.name, 'Pegawai Uji');
    assert.ok(statements.some(({ sql }) => sql.startsWith('INSERT INTO employees')));
    assert.ok(statements.find(({ sql }) => sql.startsWith('INSERT INTO employees'))
      .parameters.includes('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AAAAAElFTkSuQmCC'));
    assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO users')));
    const employeeId = payload.employee.id;
    const photoResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/employees/photos`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ids: [employeeId] }),
      },
    );
    assert.equal(photoResponse.status, 200);
    assert.equal((await photoResponse.json()).photos[0].photo_data,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AAAAAElFTkSuQmCC');
    const editResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/employees/${employeeId}`,
      {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ position: 'Guru Senior' }),
      },
    );
    assert.equal(editResponse.status, 200);
    assert.equal((await editResponse.json()).employee.photo_data,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AAAAAElFTkSuQmCC');
    const schoolLockIndex = statements.findIndex(({ sql }) =>
      sql.includes('SELECT id FROM schools WHERE id = ?'));
    const scanCodeLookupIndex = statements.findIndex(({ sql }) =>
      sql.includes('SELECT id, qr_code, participant_code FROM participants'));
    const employeeInsertIndex = statements.findIndex(({ sql }) => sql.startsWith('INSERT INTO employees'));
    assert.ok(schoolLockIndex >= 0 && schoolLockIndex < scanCodeLookupIndex);
    assert.ok(scanCodeLookupIndex < employeeInsertIndex);

    const duplicateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/employees`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Pegawai Duplikat',
          position: 'Guru',
          qr_code: 'ＤＵＰＬＩＣＡＴＥ',
        }),
      },
    );
    assert.equal(duplicateResponse.status, 409);
    assert.match((await duplicateResponse.json()).error.message, /QR\/Barcode sudah digunakan oleh siswa/);
    assert.equal(statements.filter(({ sql }) => sql.startsWith('INSERT INTO employees')).length, 1);

    const oversizedEmployeePhotoData = Buffer.alloc(250 * 1024 + 1);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversizedEmployeePhotoData);
    const oversizedPhotoResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/employees`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Foto Terlalu Besar',
          position: 'Guru',
          photo_data: `data:image/png;base64,${oversizedEmployeePhotoData.toString('base64')}`,
        }),
      },
    );
    assert.equal(oversizedPhotoResponse.status, 400);
    assert.match((await oversizedPhotoResponse.json()).error.message, /maksimal 250 KB/);
  } finally {
    await closeServer(server);
  }
});

test('employee position catalog supports create, rename, and safe deletion', async (t) => {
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
    permissions: JSON.stringify(['school.users.view', 'school.users.edit']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  const positions = [];
  const employees = ['Guru Senior'];
  let catalogInitialized = false;
  const execute = async (sql, parameters = []) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('SELECT role_key FROM roles')) return [[{ role_key: 'admin-sekolah' }]];
    if (sql.includes('FROM employee_position_catalog_state')) {
      return [catalogInitialized ? [{ sekolah_id: 1 }] : []];
    }
    if (sql.includes('SELECT DISTINCT position FROM employees')) {
      return [[...new Set(employees)].map((position) => ({ position }))];
    }
    if (sql.startsWith('INSERT INTO employee_positions') && sql.includes('SELECT')) {
      const [, schoolId, name] = parameters;
      if (!positions.some((position) => position.sekolah_id === schoolId &&
          position.name.toLowerCase() === name.toLowerCase())) {
        positions.push({ id: parameters[0], sekolah_id: schoolId, name });
      }
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO employee_position_catalog_state')) {
      catalogInitialized = true;
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('SELECT id, name FROM employee_positions') && sql.includes(' AND id = ?')) {
      return [positions.filter((position) => position.sekolah_id === parameters[0] &&
        position.id === parameters[1])];
    }
    if (sql.includes('SELECT id FROM employee_positions') && sql.includes('id <> ?')) {
      return [positions.filter((position) => position.sekolah_id === parameters[0] &&
        position.id !== parameters[1] && position.name.toLowerCase() === parameters[2].toLowerCase())];
    }
    if (sql.includes('SELECT id FROM employee_positions') && sql.includes('LOWER(name) = LOWER(?)')) {
      return [positions.filter((position) => position.sekolah_id === parameters[0] &&
        position.name.toLowerCase() === parameters[1].toLowerCase())];
    }
    if (sql.startsWith('INSERT INTO employee_positions')) {
      positions.push({ id: parameters[0], sekolah_id: parameters[1], name: parameters[2] });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, name FROM employee_positions')) {
      return [positions.filter((position) => position.sekolah_id === parameters[0])];
    }
    if (sql.startsWith('UPDATE employees SET position')) {
      const [name, , previousName] = parameters;
      for (let index = 0; index < employees.length; index += 1) {
        if (employees[index].toLowerCase() === previousName.toLowerCase()) employees[index] = name;
      }
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE employee_positions SET name')) {
      const [name, schoolId, id] = parameters;
      const position = positions.find((item) => item.sekolah_id === schoolId && item.id === id);
      if (position) position.name = name;
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('SELECT COUNT(*) AS count FROM employees')) {
      return [[{ count: employees.filter((name) => name.toLowerCase() === parameters[1].toLowerCase()).length }]];
    }
    if (sql.startsWith('DELETE FROM employee_positions')) {
      const [schoolId, id] = parameters;
      const index = positions.findIndex((position) => position.sekolah_id === schoolId && position.id === id);
      if (index >= 0) positions.splice(index, 1);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  };
  t.mock.method(pool, 'execute', execute);
  const connection = { execute };
  if (pool.dialect === 'sqlite') {
    t.mock.method(pool, 'transaction', async (work) => work(connection));
  } else {
    t.mock.method(pool, 'getConnection', async () => ({
      ...connection,
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    }));
  }
  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  const call = (path, method, body) => fetch(
    `http://127.0.0.1:${server.address().port}/api/school${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  try {
    const listResponse = await call('/employees/positions', 'GET');
    assert.equal(listResponse.status, 200);
    const initialNames = (await listResponse.json()).positions.map((position) => position.name);
    assert.ok(initialNames.includes('Guru Senior'));
    assert.ok(initialNames.includes('Guru'));

    const createResponse = await call('/employees/positions', 'POST', { name: 'Wakil Kepala Sekolah' });
    assert.equal(createResponse.status, 201);
    const { position } = await createResponse.json();
    employees.push('Wakil Kepala Sekolah');

    const renameResponse = await call(`/employees/positions/${position.id}`, 'PATCH', { name: 'Wakil Kepala' });
    assert.equal(renameResponse.status, 200);
    assert.ok(employees.includes('Wakil Kepala'));

    const inUseResponse = await call(`/employees/positions/${position.id}`, 'DELETE');
    assert.equal(inUseResponse.status, 409);

    employees.splice(employees.indexOf('Wakil Kepala'), 1);
    const deleteResponse = await call(`/employees/positions/${position.id}`, 'DELETE');
    assert.equal(deleteResponse.status, 200);
    assert.ok(!positions.some((item) => item.id === position.id));
  } finally {
    await closeServer(server);
  }
});

test('student birth details and gender persist when creating, editing, and importing students', async (t) => {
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
    permissions: JSON.stringify(['participants.edit', 'participants.qr.print', 'settings.operational.edit']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  const statements = [];
  const participantPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/AAAAAElFTkSuQmCC';
  const largeHeaderLogoData = Buffer.alloc(500 * 1024);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(largeHeaderLogoData);
  const largeHeaderLogo = `data:image/png;base64,${largeHeaderLogoData.toString('base64')}`;
  const oversizedPhotoData = Buffer.alloc(250 * 1024 + 1);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversizedPhotoData);
  const oversizedPhoto = `data:image/png;base64,${oversizedPhotoData.toString('base64')}`;
  let brandingRow = null;
  const connection = {
    async execute(sql, parameters = []) {
      statements.push({ sql, parameters });
      if (sql.includes('SELECT c.id FROM classrooms c')) return [[{ id: 3 }]];
      if (sql.includes('SELECT id, qr_code, participant_code FROM participants')) return [[]];
      if (sql.includes('SELECT id, qr_code FROM employees') ||
          sql.includes('SELECT id, qr_code FROM users')) return [[]];
      if (sql.includes('SELECT id, classroom_id, participant_code, is_active FROM participants')) {
        return [[{ id: 42, classroom_id: 3, participant_code: '0012345678', is_active: 1 }]];
      }
      if (sql.includes('SELECT id, classroom_id, participant_code, full_name, qr_code')) {
        return [[{
          id: 42, classroom_id: 3, participant_code: '0012345678',
          full_name: 'Siswa Uji', qr_code: 'SISWA-UJI', participant_phone: '08123456789',
          birth_place: 'Bandung', birth_date: '2012-04-15',
          gender: 'Laki-laki', address: 'Jl. Contoh No. 1', is_active: 1,
        }]];
      }
      if (sql.startsWith('INSERT INTO participants')) return [{ insertId: 42 }];
      return [[]];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };
  t.mock.method(pool, 'execute', async (sql, parameters = []) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('FROM classrooms WHERE sekolah_id = ? AND id = ?')) return [[{ id: 3 }]];
    if (sql.includes('FROM classrooms c') && sql.includes('WHERE c.sekolah_id = ?')) return [[{ id: 3 }]];
    if (sql.includes('FROM participants p') && sql.includes('p.photo_data')) {
      return [[{ id: 42, photo_data: participantPhoto }]];
    }
    if (sql.includes('INSERT INTO school_branding_config')) {
      brandingRow = {
        application_name: parameters[1],
        logo_mime_type: null,
        logo_data: null,
        theme: parameters[2],
        card_back_text: parameters[3],
        card_design: parameters[4],
      };
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('FROM school_branding_config')) {
      return [brandingRow ? [brandingRow] : []];
    }
    if (sql.includes('FROM school_academic_years ay') && sql.includes('school_academic_year_data_state')) return [[]];
    throw new Error(`Unexpected pool query: ${sql}`);
  });
  if (pool.dialect === 'sqlite') {
    t.mock.method(pool, 'transaction', async (work) => work(connection));
    t.mock.method(pool, 'getConnection', async () => connection);
  } else {
    t.mock.method(pool, 'getConnection', async () => connection);
  }

  const server = await startServer();
  const token = signToken({
    kind: 'school_user', sub: '1', schoolId: '1', schoolCode: '1525', authVersion: 0,
  });
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  try {
    const createResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          classroom_id: '3',
          full_name: 'Siswa Uji',
          nisn: '0012345678',
          qr_code: 'SISWA-UJI',
          participant_phone: '0812345678901',
          photo_data: participantPhoto,
          birth_place: 'Bandung',
          birth_date: '2012-04-15',
          gender: 'Laki-laki',
          address: 'Jl. Contoh No. 1',
        }),
      },
    );
    assert.equal(createResponse.status, 201);
    const created = await createResponse.json();
    assert.equal(created.participant.birth_place, 'Bandung');
    assert.equal(created.participant.birth_date, '2012-04-15');
    assert.equal(created.participant.gender, 'Laki-laki');
    assert.equal(created.participant.address, 'Jl. Contoh No. 1');
    assert.equal(created.participant.participant_phone, '+62812345678901');
    const insert = statements.find(({ sql }) => sql.startsWith('INSERT INTO participants'));
    assert.match(insert.sql, /birth_place, birth_date, gender, address/);
    assert.match(insert.sql, /participant_phone, photo_data, birth_place/);
    assert.equal(insert.parameters[6], participantPhoto);
    assert.deepEqual(insert.parameters.slice(-4), [
      'Bandung', '2012-04-15', 'Laki-laki', 'Jl. Contoh No. 1',
    ]);

    const photoResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/photos`,
      { method: 'POST', headers, body: JSON.stringify({ ids: ['42'] }) },
    );
    assert.equal(photoResponse.status, 200);
    assert.deepEqual((await photoResponse.json()).photos, [{ id: '42', photo_data: participantPhoto }]);

    for (const invalidStudent of [
      { nisn: '12345678901' },
      { participant_phone: '08123456789012' },
      { photo_data: oversizedPhoto },
    ]) {
      const invalidResponse = await fetch(
        `http://127.0.0.1:${server.address().port}/api/school/participants`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            classroom_id: '3',
            full_name: 'Data Tidak Valid',
            qr_code: 'SISWA-TIDAK-VALID',
            ...invalidStudent,
          }),
        },
      );
      assert.equal(invalidResponse.status, 400);
    }

    const updateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/42`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          birth_place: 'Jakarta',
          birth_date: '2012-05-16',
          gender: 'Perempuan',
          address: 'Jl. Baru No. 2',
          photo_data: participantPhoto,
        }),
      },
    );
    assert.equal(updateResponse.status, 200);
    const update = statements.find(({ sql }) => sql.startsWith('UPDATE participants SET'));
    assert.match(update.sql, /`birth_place` = \?, `birth_date` = \?, `gender` = \?, `address` = \?/);
    assert.ok(update.parameters.includes('Jakarta'));
    assert.ok(update.parameters.includes('2012-05-16'));
    assert.ok(update.parameters.includes('Perempuan'));
    assert.ok(update.parameters.includes('Jl. Baru No. 2'));
    assert.ok(update.parameters.includes(participantPhoto));

    const invalidNisnUpdateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/42`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ nisn: '12345678901' }),
      },
    );
    assert.equal(invalidNisnUpdateResponse.status, 400);
    const invalidPhoneUpdateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/42`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ participant_phone: '08123456789012' }),
      },
    );
    assert.equal(invalidPhoneUpdateResponse.status, 400);

    const invalidDateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          classroom_id: '3',
          full_name: 'Tanggal Salah',
          birth_date: '2012-02-31',
        }),
      },
    );
    assert.equal(invalidDateResponse.status, 400);

    const importResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/import`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          participants: [{
            classroom_id: '3',
            full_name: 'Siswa Impor',
            nisn: '0098765432',
            qr_code: 'SISWA-IMPOR',
            birth_place: 'Jakarta',
            birth_date: '2013-09-10',
            gender: 'Perempuan',
            address: 'Jl. Impor No. 3',
          }],
        }),
      },
    );
    assert.equal(importResponse.status, 200);
    const importResult = await importResponse.json();
    assert.equal(importResult.imported, 1, JSON.stringify(importResult));
    const importInsert = statements.filter(({ sql }) => sql.startsWith('INSERT INTO participants'))[1];
    assert.deepEqual(importInsert.parameters.slice(-4), [
      'Jakarta', '2013-09-10', 'Perempuan', 'Jl. Impor No. 3',
    ]);

    const invalidImportResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/participants/import`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          participants: [
            { classroom_id: '3', full_name: 'NISN Terlalu Panjang', nisn: '12345678901', qr_code: 'SISWA-NISN-PANJANG' },
            { classroom_id: '3', full_name: 'Nomor Terlalu Panjang', nisn: '1234567890', qr_code: 'SISWA-NOMOR-PANJANG', participant_phone: '08123456789012' },
          ],
        }),
      },
    );
    assert.equal(invalidImportResponse.status, 200);
    const invalidImportResult = await invalidImportResponse.json();
    assert.equal(invalidImportResult.imported, 0);
    assert.equal(invalidImportResult.skipped, 2);

    const brandingGetResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/branding`,
      { headers },
    );
    assert.equal(brandingGetResponse.status, 200);
    const brandingGetResult = await brandingGetResponse.json();
    assert.match(brandingGetResult.branding.card_back_text, /wajib dibawa/);
    assert.equal(brandingGetResult.branding.card_design.width_cm, 8.6);
    assert.equal(brandingGetResult.branding.card_design.height_cm, 5.4);
    assert.equal(brandingGetResult.branding.card_design.employee_width_cm, 5.4);
    assert.equal(brandingGetResult.branding.card_design.employee_height_cm, 8.6);
    assert.deepEqual(brandingGetResult.branding.card_design.employee.positions.photo, { x: 50, y: 40 });
    assert.deepEqual(brandingGetResult.branding.card_design.employee.positions.name, { x: 50, y: 60 });
    assert.deepEqual(brandingGetResult.branding.card_design.employee.positions.position, { x: 50, y: 64 });
    assert.deepEqual(brandingGetResult.branding.card_design.employee.positions.qr, { x: 50, y: 80 });
    assert.equal(brandingGetResult.branding.card_design.employee.qr_size_mm, 20);
    assert.equal(brandingGetResult.branding.card_design.front.show_header, true);
    assert.equal(brandingGetResult.branding.card_design.front.text_styles.title.font_size_pt, 9);
    assert.deepEqual(brandingGetResult.branding.card_design.front.positions.photo, { x: 16, y: 62 });
    assert.equal(brandingGetResult.branding.card_design.front.qr_size_mm, 21);
    assert.equal(brandingGetResult.branding.card_design.back.text_styles.guidance.font_size_pt, 6);
    assert.equal(brandingGetResult.branding.card_design.back.qr_size_mm, 21);
    assert.deepEqual(brandingGetResult.branding.card_design.front.text_styles.name, {
      font_size_pt: 6, bold: false, italic: false,
    });
    assert.equal(brandingGetResult.branding.card_design.front.text_styles.nisn.font_size_pt, 6);
    assert.equal(brandingGetResult.branding.card_design.front.text_styles.birth.font_size_pt, 6);
    assert.deepEqual(brandingGetResult.branding.card_design.front.text_styles.gender, {
      font_size_pt: 6, bold: false, italic: false,
    });
    assert.deepEqual(brandingGetResult.branding.card_design.front.text_styles.address, {
      font_size_pt: 6, bold: false, italic: false,
    });
    assert.equal(brandingGetResult.branding.card_design.back.text_styles.title.font_size_pt, 9);
    const updatedCardDesign = {
      header: {
        logo_data_url: largeHeaderLogo,
        lines: [
          { text: 'Sekolah Uji', font_size_pt: 12, bold: true, italic: false },
          { text: 'NPSN 12345678', font_size_pt: 7, bold: false, italic: true },
          { text: 'Jalan Uji', font_size_pt: 6, bold: false, italic: false },
          { text: 'Baris empat', font_size_pt: 5, bold: true, italic: false },
          { text: 'Baris lima', font_size_pt: 5, bold: false, italic: true },
        ],
      },
      front: {
        background_color: '#dbeafe',
        background_image_data_url: participantPhoto,
        footer_start_color: '#123456',
        footer_end_color: '#654321',
        show_header: false,
        positions: { photo: { x: 13, y: 66 } },
        qr_size_mm: 17,
        text_styles: {
          title: { font_size_pt: 12, bold: true, italic: false },
          name: { font_size_pt: 6, bold: true, italic: false },
          nisn: { font_size_pt: 4.5, bold: false, italic: false },
          birth: { font_size_pt: 4.5, bold: false, italic: false },
          gender: { font_size_pt: 8, bold: true, italic: true },
          address: { font_size_pt: 4.5, bold: false, italic: false },
        },
      },
      back: {
        background_color: '#fff7ed',
        show_header: false,
        positions: { qr: { x: 82, y: 65 } },
        text_styles: {
          title: { font_size_pt: 6.2, bold: true, italic: false },
          guidance: { font_size_pt: 4.7, bold: false, italic: false },
        },
        qr_size_mm: 25,
      },
      employee: {
        background_color: '#fef3c7',
        positions: { photo: { x: 50, y: 38 } },
        text_styles: { name: { font_size_pt: 9, bold: true, italic: false } },
        qr_size_mm: 16,
      },
    };
    const brandingPutResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/branding`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          application_name: 'Sekolah Uji',
          card_back_text: 'Dibawa setiap hari.\nDikembalikan jika ditemukan.',
          card_design: updatedCardDesign,
        }),
      },
    );
    assert.equal(brandingPutResponse.status, 200, await brandingPutResponse.clone().text());
    const brandingPutResult = await brandingPutResponse.json();
    assert.equal(brandingPutResult.branding.card_back_text, 'Dibawa setiap hari.\nDikembalikan jika ditemukan.');
    assert.equal(brandingPutResult.branding.card_design.header.lines.length, 5);
    assert.equal(brandingPutResult.branding.card_design.header.logo_data_url, largeHeaderLogo);
    assert.equal(brandingPutResult.branding.card_design.header.lines[1].italic, true);
    assert.equal(brandingPutResult.branding.card_design.front.text_styles.title.font_size_pt, 9);
    assert.deepEqual(brandingPutResult.branding.card_design.front.positions.photo, { x: 16, y: 62 });
    assert.equal(brandingPutResult.branding.card_design.front.qr_size_mm, 21);
    assert.equal(brandingPutResult.branding.card_design.back.text_styles.guidance.font_size_pt, 6);
    assert.deepEqual(brandingPutResult.branding.card_design.front.text_styles.name, {
      font_size_pt: 6, bold: false, italic: false,
    });
    assert.equal(brandingPutResult.branding.card_design.front.text_styles.nisn.font_size_pt, 6);
    assert.equal(brandingPutResult.branding.card_design.front.text_styles.birth.font_size_pt, 6);
    assert.deepEqual(brandingPutResult.branding.card_design.front.text_styles.gender, {
      font_size_pt: 8, bold: true, italic: true,
    });
    assert.deepEqual(brandingPutResult.branding.card_design.back.text_styles.title, {
      font_size_pt: 9, bold: true, italic: false,
    });
    assert.equal(brandingPutResult.branding.card_design.employee.background_color, '#fef3c7');
    assert.deepEqual(brandingPutResult.branding.card_design.employee.positions.photo, { x: 50, y: 38 });
    assert.equal(brandingPutResult.branding.card_design.employee.text_styles.name.font_size_pt, 9);
    assert.equal(brandingPutResult.branding.card_design.employee.qr_size_mm, 16);
    const invalidCardDesignResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/branding`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          application_name: 'Sekolah Uji',
          card_design: {
            ...updatedCardDesign,
            front: {
              ...updatedCardDesign.front,
              positions: { photo: { x: 101, y: 62 } },
            },
          },
        }),
      },
    );
    assert.equal(invalidCardDesignResponse.status, 400);
    const savedBranding = await (await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/branding`,
      { headers },
    )).json();
    assert.equal(savedBranding.branding.card_design.front.background_color, '#dbeafe');
    assert.equal(savedBranding.branding.card_design.front.background_image_data_url, participantPhoto);
    assert.equal(savedBranding.branding.card_design.front.footer_start_color, '#123456');
    assert.equal(savedBranding.branding.card_design.front.footer_end_color, '#654321');
    assert.deepEqual(savedBranding.branding.card_design.front.positions.photo, { x: 16, y: 62 });
    assert.equal(savedBranding.branding.card_design.front.qr_size_mm, 21);
    assert.equal(savedBranding.branding.card_design.front.show_header, false);
    assert.deepEqual(savedBranding.branding.card_design.front.text_styles.name, {
      font_size_pt: 6, bold: false, italic: false,
    });
    assert.deepEqual(savedBranding.branding.card_design.front.text_styles.gender, {
      font_size_pt: 8, bold: true, italic: true,
    });
    assert.equal(savedBranding.branding.card_design.front.text_styles.nisn.font_size_pt, 6);
    assert.equal(savedBranding.branding.card_design.front.text_styles.birth.font_size_pt, 6);
    assert.equal(savedBranding.branding.card_design.front.text_styles.address.font_size_pt, 6);
    assert.deepEqual(savedBranding.branding.card_design.back.positions.qr, { x: 82, y: 65 });
    assert.equal(savedBranding.branding.card_design.back.qr_size_mm, 25);
  } finally {
    await closeServer(server);
  }
});

test('employee scans use the independent employee attendance table', async (t) => {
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
    permissions: JSON.stringify(['scanner.use']),
    role_sekolah_id: 1,
    school_code: '1525',
    school_name: 'Sekolah Uji',
    timezone: 'Asia/Jakarta',
    subscription_status: 'aktif',
    subscription_expired: 0,
  };
  const employeeId = 'c41e8b3c-f3d9-4fa8-9fa4-67f3a0cdb854';
  const statements = [];
  const connection = {
    async execute(sql, parameters = []) {
      statements.push({ sql, parameters });
      if (sql.includes('FROM employee_attendance_records') && sql.includes('id_unik')) return [[]];
      return [{ affectedRows: 1 }];
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
  };
  t.mock.method(pool, 'execute', async (sql, parameters = []) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN schools s')) return [[schoolUser]];
    if (sql.includes('FROM school_academic_year_settings')) return [[]];
    if (sql.includes('FROM school_academic_years ay') && sql.includes('school_academic_year_data_state')) return [[]];
    if (sql.includes('FROM operational_settings WHERE')) {
      return [[{
        timezone: 'Asia/Jakarta',
        check_in_deadline: '08:00:00',
        lateness_tolerance_minutes: 0,
        check_out_start: '15:00:00',
        scan_cooldown_minutes: 5,
      }]];
    }
    if (sql.includes('FROM weekly_operational_schedules')) {
      return [[{ weekday: 4, is_working_day: 1, check_in_deadline: '08:00:00',
        lateness_tolerance_minutes: 0, check_out_start: '15:00:00' }]];
    }
    if (sql.includes('FROM school_holidays') ||
        sql.includes('FROM participant_operational_overrides') ||
        sql.includes('FROM staff_operational_overrides') ||
        sql.includes('FROM employee_operational_overrides')) return [[]];
    if (sql.includes('FROM employees') && sql.includes('AND id = ?')) {
      return [[{ id: employeeId, name: 'Pegawai Uji', qr_code: 'EMP-TEST', is_active: 1 }]];
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  });
  if (pool.dialect === 'sqlite') {
    t.mock.method(pool, 'transaction', async (work) => work(connection));
  } else {
    t.mock.method(pool, 'getConnection', async () => connection);
  }
  const server = await startServer();
  const token = signToken({
    kind: 'school_user',
    sub: '1',
    schoolId: '1',
    schoolCode: '1525',
    authVersion: 0,
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/school/attendance/sync-batch/session`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          records: [{
            id_unik: '49af4eea-638a-4a14-8b5a-a9639ffb537e',
            participant_id: employeeId,
            person_type: 'employee',
            event_type: 'check_in',
            client_timestamp: '2025-01-02T01:00:00.000Z',
            scan_method: 'SCAN_QR',
          }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.accepted_ids, ['49af4eea-638a-4a14-8b5a-a9639ffb537e']);
    const insert = statements.find(({ sql }) => sql.startsWith('INSERT INTO employee_attendance_records'));
    assert.ok(insert);
    assert.equal(insert.parameters[2], employeeId);
    assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO employee_attendance_logs')));
  } finally {
    await closeServer(server);
  }
});

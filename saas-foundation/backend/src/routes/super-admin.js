import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import express from 'express';
import { config } from '../config.js';
import {
  createPlatformDatabaseBackup,
  restoreDatabaseBackup,
} from '../core/database-backup.js';
import {
  decryptPlatformBackupCredentials,
  encryptPlatformBackupCredentials,
  listPlatformBackupFiles,
  latestPlatformBackupPath,
  platformBackupFilePath,
  runPlatformBackupNow,
} from '../core/platform-backup.js';
import { Router } from 'express';
import { generateUniqueSchoolCode, isValidSchoolCode } from '../core/school-code.js';
import { parseImageDataUrl, parseLogoDataUrl } from '../core/branding.js';
import { provisionSchool } from '../core/school-provision.js';
import {
  enforceOtpRequestLimit,
  getOtpRateLimitSettings,
  validateOtpRateLimitSettings,
} from '../core/otp-rate-limit.js';
import {
  getAdminPaymentGatewaySettings,
  getPlatformPaymentSettings,
  savePaymentGatewaySettings,
} from '../core/platform-payment-settings.js';
import { reviewQrisPayment } from '../core/qris-payment.js';
import {
  decryptGatewayToken, encryptGatewayToken, sendWhatsappMessage, validateGatewayUrl,
} from '../core/whatsapp-gateway.js';
import { inTransaction, pool } from '../db.js';
import { asyncRoute, fail, requireFields } from '../http.js';
import { requireSuperAdmin } from '../middleware/auth.js';
import { hashPassword, signToken, verifyPassword } from '../security.js';
import {
  createRegistrationOtp,
  equalOtpHash,
  generateRegistrationPassword,
  hashRegistrationIp,
  hashRegistrationOtp,
  normalizeWhatsappPhone,
  validateRegistrationPassword,
  validateRegistrationUsername,
} from '../core/school-registration.js';

const router = Router();
function validateString(value, name, maxLength) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw fail(400, `${name} tidak valid.`, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function parsePageQuery(query) {
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.page_size === undefined ? 25 : Number(query.page_size);
  const search = query.q === undefined ? '' : query.q;
  if (!Number.isInteger(page) || page < 1 ||
      !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
      typeof search !== 'string' || search.length > 120) {
    throw fail(400, 'Pencarian atau halaman tidak valid.', 'VALIDATION_ERROR');
  }
  return { page, pageSize, search: search.trim() };
}

function sqlDateTime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function validateSchoolCode(value) {
  if (!isValidSchoolCode(value)) {
    throw fail(400, 'Kode sekolah harus tepat 4 digit angka.', 'VALIDATION_ERROR');
  }
  return value;
}

function validateGatewaySettings(body) {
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

function validateDriveFileUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) {
    throw fail(400, 'Link download APK tidak valid.', 'VALIDATION_ERROR');
  }
  let url;
  try { url = new URL(value); } catch { throw fail(400, 'Link download APK tidak valid.', 'VALIDATION_ERROR'); }
  const isDriveFile = url.hostname === 'drive.google.com' &&
    (/^\/file\/d\/[A-Za-z0-9_-]+(?:\/|$)/.test(url.pathname) ||
      ['/open', '/uc'].includes(url.pathname) && Boolean(url.searchParams.get('id')));
  if (url.protocol !== 'https:' || !isDriveFile || url.username || url.password) {
    throw fail(400, 'Gunakan link file Google Drive yang dapat dibuka dan diunduh.', 'VALIDATION_ERROR');
  }
  return url.toString();
}

router.post('/auth/login', asyncRoute(async (req, res) => {
  requireFields(req.body, ['username', 'password']);
  const username = validateString(req.body.username, 'username', 80);
  const [rows] = await pool.execute(
    'SELECT id, username, display_name, password_hash, auth_version, is_active FROM super_admins WHERE username = ?',
    [username],
  );
  const admin = rows[0];
  const valid = await verifyPassword(req.body.password, admin?.password_hash);
  if (!admin || !admin.is_active || !valid) {
    throw fail(401, 'Username atau password tidak benar.', 'INVALID_CREDENTIALS');
  }
  res.json({
    access_token: signToken({
      kind: 'super_admin',
      sub: String(admin.id),
      authVersion: Number(admin.auth_version ?? 0),
    }),
    token_type: 'Bearer',
    expires_in: process.env.JWT_TTL ?? '8h',
    admin: { id: String(admin.id), username: admin.username, display_name: admin.display_name },
  });
}));

router.post('/auth/password-reset/start', asyncRoute(async (req, res) => {
  requireFields(req.body, ['username', 'whatsapp_phone']);
  const username = validateString(req.body.username, 'username', 80);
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
    'DELETE FROM super_admin_password_reset_challenges WHERE created_at < UTC_TIMESTAMP() - INTERVAL 1 DAY',
  );
  await enforceOtpRequestLimit({
    challengeTable: 'super_admin_password_reset_challenges',
    phone,
    ipHash,
    message: 'Batas permintaan reset tercapai.',
    errorCode: 'RESET_RATE_LIMITED',
  });

  const [admins] = await pool.execute(
    `SELECT id FROM super_admins
      WHERE username = ? AND whatsapp_phone = ? AND is_active = TRUE
      LIMIT 1`,
    [username, phone],
  );
  const admin = admins[0];
  const challengeId = randomUUID();
  const otp = createRegistrationOtp();
  await pool.execute(
    `INSERT INTO super_admin_password_reset_challenges
      (id, super_admin_id, username, whatsapp_phone, otp_hash, expires_at, request_ip_hash)
     VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP() + INTERVAL 5 MINUTE, ?)`,
    [challengeId, admin?.id ?? null, username, phone,
      hashRegistrationOtp(challengeId, otp, config.jwtSecret), ipHash],
  );

  if (admin) {
    try {
      await sendWhatsappMessage(
        gateway.endpoint_url,
        decryptGatewayToken(gateway),
        phone,
        `Kode reset Super Admin Ruang Hadir: ${otp}. Berlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
      );
    } catch (error) {
      await pool.execute(
        'UPDATE super_admin_password_reset_challenges SET attempt_count = 5 WHERE id = ?',
        [challengeId],
      );
      throw error;
    }
  }

  res.status(202).json({
    challenge_id: challengeId,
    expires_in_seconds: 300,
    message: 'Jika username dan nomor WhatsApp cocok dengan akun aktif, kode verifikasi akan dikirim.',
  });
}));

router.post('/auth/password-reset/verify', asyncRoute(async (req, res) => {
  requireFields(req.body, ['challenge_id', 'otp', 'password']);
  if (typeof req.body.challenge_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.body.challenge_id) ||
      typeof req.body.otp !== 'string' || !/^\d{6}$/.test(req.body.otp)) {
    throw fail(400, 'ID permintaan atau OTP tidak valid.', 'VALIDATION_ERROR');
  }
  if (!validateRegistrationPassword(req.body.password)) {
    throw fail(400, 'Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.', 'VALIDATION_ERROR');
  }

  const result = await inTransaction(async (connection) => {
    const [[challenge]] = await connection.execute(
      `SELECT id, super_admin_id, otp_hash,
              expires_at > UTC_TIMESTAMP() AS otp_is_valid,
              attempt_count, completed_at
         FROM super_admin_password_reset_challenges WHERE id = ? FOR UPDATE`,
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
        'UPDATE super_admin_password_reset_challenges SET attempt_count = attempt_count + 1 WHERE id = ?',
        [challenge.id],
      );
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }
    if (!challenge.super_admin_id) {
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }

    const passwordHash = await hashPassword(req.body.password);
    const [update] = await connection.execute(
      `UPDATE super_admins SET password_hash = ?, auth_version = auth_version + 1
        WHERE id = ? AND is_active = TRUE`,
      [passwordHash, challenge.super_admin_id],
    );
    if (update.affectedRows !== 1) {
      return { error: 'Kode verifikasi tidak valid atau sudah kedaluwarsa.' };
    }
    await connection.execute(
      `UPDATE super_admin_password_reset_challenges
          SET completed_at = UTC_TIMESTAMP()
        WHERE super_admin_id = ? AND completed_at IS NULL`,
      [challenge.super_admin_id],
    );
    return { success: true };
  });
  if (result.error) throw fail(400, result.error, 'INVALID_OTP');
  res.json({ message: 'Kata sandi Super Admin berhasil direset. Silakan masuk kembali.' });
}));

router.put('/branding/logo', requireSuperAdmin, asyncRoute(async (req, res) => {
  const { mimeType, data } = parseLogoDataUrl(req.body?.logo_data_url);
  await pool.execute(
    `INSERT INTO platform_branding (id, logo_mime_type, logo_data) VALUES (1, ?, ?)
     ON DUPLICATE KEY UPDATE logo_mime_type = VALUES(logo_mime_type), logo_data = VALUES(logo_data)`,
    [mimeType, data],
  );
  res.json({ message: 'Logo platform diperbarui.' });
}));

router.get('/settings/application-name', requireSuperAdmin, asyncRoute(async (req, res) => {
  const [[branding]] = await pool.execute(
    'SELECT application_name FROM platform_branding WHERE id = 1',
  );
  res.json({ application_name: branding?.application_name ?? 'Ruang Hadir' });
}));

router.put('/settings/application-name', requireSuperAdmin, asyncRoute(async (req, res) => {
  const applicationName = validateString(req.body?.application_name, 'Nama aplikasi', 120);
  await pool.execute(
    'UPDATE platform_branding SET application_name = ? WHERE id = 1',
    [applicationName],
  );
  res.json({ application_name: applicationName, message: 'Nama aplikasi diperbarui.' });
}));

router.delete('/branding/logo', requireSuperAdmin, asyncRoute(async (req, res) => {
  await pool.execute(
    'UPDATE platform_branding SET logo_mime_type = NULL, logo_data = NULL WHERE id = 1',
  );
  res.json({ message: 'Logo platform dihapus.' });
}));

router.get('/settings/whatsapp-gateway', requireSuperAdmin, asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, is_enabled,
            last_test_at, last_test_status, last_test_message
       FROM whatsapp_gateway_config WHERE id = 1`,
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
    },
  });
}));

router.put('/settings/whatsapp-gateway', requireSuperAdmin, asyncRoute(async (req, res) => {
  const settings = validateGatewaySettings(req.body ?? {});
  const [[existing]] = await pool.execute(
    'SELECT token_ciphertext, token_iv, token_auth_tag FROM whatsapp_gateway_config WHERE id = 1',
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
    `INSERT INTO whatsapp_gateway_config
      (id, endpoint_url, token_ciphertext, token_iv, token_auth_tag, is_enabled,
       last_test_at, last_test_status, last_test_message)
     VALUES (1, ?, ?, ?, ?, ?, NULL, NULL, NULL)
     ON DUPLICATE KEY UPDATE endpoint_url = VALUES(endpoint_url),
       token_ciphertext = VALUES(token_ciphertext), token_iv = VALUES(token_iv),
       token_auth_tag = VALUES(token_auth_tag), is_enabled = VALUES(is_enabled),
       last_test_at = NULL, last_test_status = NULL, last_test_message = NULL`,
    [settings.endpointUrl, encrypted?.ciphertext ?? null, encrypted?.iv ?? null,
      encrypted?.authTag ?? null, settings.isEnabled],
  );
  res.json({ message: 'Pengaturan WhatsApp gateway disimpan.' });
}));

router.post('/settings/whatsapp-gateway/test', requireSuperAdmin, asyncRoute(async (req, res) => {
  const phone = normalizeWhatsappPhone(req.body?.phone);
  if (!phone) throw fail(400, 'Nomor WhatsApp uji coba tidak valid.', 'VALIDATION_ERROR');
  const [[gateway]] = await pool.execute(
    `SELECT endpoint_url, token_ciphertext, token_iv, token_auth_tag
       FROM whatsapp_gateway_config WHERE id = 1`,
  );
  let status = 'failed';
  let message = 'Gateway WhatsApp belum dikonfigurasi.';
  if (gateway?.endpoint_url && gateway.token_ciphertext) {
    try {
      const delivery = await sendWhatsappMessage(
        gateway.endpoint_url,
        decryptGatewayToken(gateway),
        phone,
        'Uji koneksi gateway WhatsApp Ruang Hadir. Jika pesan ini diterima, gateway siap digunakan.',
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
    `UPDATE whatsapp_gateway_config
        SET last_test_at = UTC_TIMESTAMP(), last_test_status = ?, last_test_message = ?
      WHERE id = 1`,
    [status, message],
  );
  const [[log]] = await pool.execute(
    'SELECT last_test_at, last_test_status, last_test_message FROM whatsapp_gateway_config WHERE id = 1',
  );
  res.json({ log });
}));

router.delete('/settings/whatsapp-gateway', requireSuperAdmin, asyncRoute(async (req, res) => {
  await pool.execute(
    `UPDATE whatsapp_gateway_config
        SET endpoint_url = NULL, token_ciphertext = NULL, token_iv = NULL,
            token_auth_tag = NULL, is_enabled = FALSE,
            last_test_at = NULL, last_test_status = NULL, last_test_message = NULL
      WHERE id = 1`,
  );
  res.json({ message: 'Konfigurasi WhatsApp gateway dihapus.' });
}));

router.get('/settings/apk-download', requireSuperAdmin, asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    'SELECT apk_drive_url FROM platform_download_settings WHERE id = 1',
  );
  res.json({ apk_drive_url: settings?.apk_drive_url ?? '' });
}));

router.put('/settings/apk-download', requireSuperAdmin, asyncRoute(async (req, res) => {
  const apkDriveUrl = req.body?.apk_drive_url === ''
    ? null
    : validateDriveFileUrl(req.body?.apk_drive_url);
  await pool.execute(
    `INSERT INTO platform_download_settings (id, apk_drive_url) VALUES (1, ?)
     ON DUPLICATE KEY UPDATE apk_drive_url = VALUES(apk_drive_url)`,
    [apkDriveUrl],
  );
  res.json({ message: 'Link download APK diperbarui.', apk_drive_url: apkDriveUrl ?? '' });
}));

router.use(requireSuperAdmin);

router.get('/dashboard', asyncRoute(async (req, res) => {
  const now = new Date();
  const monthStartDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const nowSql = sqlDateTime(now);
  const expiringCutoff = sqlDateTime(new Date(now.getTime() + 7 * 86400000));
  const monthStart = sqlDateTime(monthStartDate);
  const monthEnd = sqlDateTime(nextMonthStart);
  const [
    [[schoolMetrics]],
    [[paymentMetrics]],
    [[qrisMetrics]],
    [[whatsapp]],
    [[backup]],
    [[qris]],
    [webhookEvents],
    paymentSettings,
  ] = await Promise.all([
    pool.execute(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN is_active = TRUE AND subscription_status IN ('aktif', 'lifetime') THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN is_active = TRUE AND subscription_status = 'trial' THEN 1 ELSE 0 END) AS trial,
              SUM(CASE WHEN is_active = FALSE OR subscription_status = 'suspend' THEN 1 ELSE 0 END) AS suspended,
              SUM(CASE WHEN is_active = TRUE AND (
                (subscription_status = 'aktif' AND subscription_expires_at >= ? AND subscription_expires_at < ?) OR
                (subscription_status = 'trial' AND trial_ends_at >= ? AND trial_ends_at < ?)
              ) THEN 1 ELSE 0 END) AS expiring_soon
         FROM schools`,
      [nowSql, expiringCutoff, nowSql, expiringCutoff],
    ),
    pool.execute(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS revenue
         FROM subscription_payment_orders
        WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?`,
      [monthStart, monthEnd],
    ),
    pool.execute("SELECT COUNT(*) AS count FROM qris_payment_proofs WHERE status = 'pending'"),
    pool.execute(
      `SELECT endpoint_url, token_ciphertext, is_enabled, last_test_at,
              last_test_status, last_test_message
         FROM whatsapp_gateway_config WHERE id = 1`,
    ),
    pool.execute(
      'SELECT enabled, last_status, last_run_at, last_error FROM platform_backup_settings WHERE id = 1',
    ),
    pool.execute('SELECT image_data FROM platform_qris_settings WHERE id = 1'),
    pool.execute(
      `SELECT provider, route, status_code, created_at
         FROM platform_payment_webhook_events
        ORDER BY id DESC LIMIT 10`,
    ),
    getAdminPaymentGatewaySettings(),
  ]);
  const lastWebhookByProvider = new Map();
  for (const event of webhookEvents) {
    if (!lastWebhookByProvider.has(event.provider)) lastWebhookByProvider.set(event.provider, event);
  }
  const qrisImage = qris?.image_data ? Buffer.from(qris.image_data) : null;
  const integrationHealth = {
    whatsapp: {
      configured: Boolean(whatsapp?.endpoint_url && whatsapp?.token_ciphertext),
      enabled: Boolean(Number(whatsapp?.is_enabled)),
      last_test_at: whatsapp?.last_test_at ?? null,
      last_test_status: whatsapp?.last_test_status ?? null,
      last_test_message: whatsapp?.last_test_message ?? null,
    },
    payments: ['xendit', 'duitku', 'kasera'].map((provider) => {
      const settings = paymentSettings[provider];
      const webhook = lastWebhookByProvider.get(provider);
      return {
        provider,
        configured: settings.configured,
        enabled: settings.enabled,
        last_webhook_at: webhook?.created_at ?? null,
        last_webhook_status: webhook?.status_code ?? null,
      };
    }),
    qris: { enabled: Boolean(qrisImage?.length) },
    backup: {
      enabled: Boolean(Number(backup?.enabled)),
      last_status: backup?.last_status ?? 'never',
      last_run_at: backup?.last_run_at ?? null,
      last_error: backup?.last_error ?? null,
    },
  };
  res.json({
    metrics: {
      schools_total: Number(schoolMetrics?.total ?? 0),
      schools_active: Number(schoolMetrics?.active ?? 0),
      schools_trial: Number(schoolMetrics?.trial ?? 0),
      schools_suspended: Number(schoolMetrics?.suspended ?? 0),
      schools_expiring_soon: Number(schoolMetrics?.expiring_soon ?? 0),
      payments_this_month: Number(paymentMetrics?.count ?? 0),
      revenue_this_month: Number(paymentMetrics?.revenue ?? 0),
      qris_pending_review: Number(qrisMetrics?.count ?? 0),
    },
    integrations: integrationHealth,
    webhooks: webhookEvents,
  });
}));

router.post('/auth/change-password', asyncRoute(async (req, res) => {
  requireFields(req.body, ['current_password', 'new_password']);
  if (!validateRegistrationPassword(req.body.new_password)) {
    throw fail(400, 'Kata sandi minimal 8 karakter dan wajib memiliki huruf besar, angka, serta simbol.', 'VALIDATION_ERROR');
  }
  const [[admin]] = await pool.execute(
    'SELECT password_hash FROM super_admins WHERE id = ? AND is_active = TRUE',
    [req.superAdmin.id],
  );
  if (!await verifyPassword(req.body.current_password, admin?.password_hash)) {
    throw fail(401, 'Kata sandi saat ini tidak benar.', 'INVALID_CREDENTIALS');
  }
  const passwordHash = await hashPassword(req.body.new_password);
  const [update] = await pool.execute(
    `UPDATE super_admins
        SET password_hash = ?, auth_version = auth_version + 1
      WHERE id = ? AND is_active = TRUE`,
    [passwordHash, req.superAdmin.id],
  );
  if (update.affectedRows !== 1) {
    throw fail(401, 'Sesi Super Admin tidak lagi aktif.', 'UNAUTHENTICATED');
  }
  res.json({ message: 'Kata sandi berhasil diubah. Silakan masuk kembali.' });
}));

router.get('/audit-logs', asyncRoute(async (req, res) => {
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw fail(400, 'Jumlah audit log harus antara 1 dan 100.', 'VALIDATION_ERROR');
  }
  const beforeId = req.query.before_id;
  if (beforeId !== undefined &&
      (typeof beforeId !== 'string' || !/^[1-9]\d{0,19}$/.test(beforeId))) {
    throw fail(400, 'Cursor audit log tidak valid.', 'VALIDATION_ERROR');
  }
  const [rows] = await pool.execute(
    `SELECT id, username, method, route, status_code, ip_address, user_agent, created_at
       FROM platform_audit_logs
      ${beforeId ? 'WHERE id < ?' : ''}
      ORDER BY id DESC LIMIT ?`,
    beforeId ? [beforeId, limit] : [limit],
  );
  const logs = rows.map((row) => ({ ...row, id: String(row.id) }));
  res.json({
    logs,
    next_before_id: logs.length === limit ? logs[logs.length - 1].id : null,
  });
}));

router.delete('/audit-logs', asyncRoute(async (req, res) => {
  const ipAddress = typeof req.ip === 'string' ? req.ip.slice(0, 64) : null;
  const userAgent = req.get('user-agent')?.slice(0, 512) ?? null;
  let deleted = 0;
  await inTransaction(async (connection) => {
    const [result] = await connection.execute('DELETE FROM platform_audit_logs');
    deleted = Number(result.affectedRows ?? result.changes ?? 0);
    await connection.execute(
      `INSERT INTO platform_audit_logs
        (super_admin_id, username, method, route, status_code, ip_address, user_agent)
       VALUES (?, ?, 'DELETE', '/api/super-admin/audit-logs', 200, ?, ?)`,
      [req.superAdmin.id, req.superAdmin.username, ipAddress, userAgent],
    );
  });
  res.json({
    deleted,
    message: `${deleted} riwayat audit dihapus. Aksi penghapusan ini tetap tercatat.`,
  });
}));

router.get('/settings/payment-gateways', asyncRoute(async (req, res) => {
  res.json({ settings: await getAdminPaymentGatewaySettings() });
}));

router.put('/settings/payment-gateways', asyncRoute(async (req, res) => {
  const settings = await savePaymentGatewaySettings(req.body ?? {});
  res.json({ settings, message: 'Pengaturan payment gateway berhasil disimpan.' });
}));

router.get('/settings/qris', asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    'SELECT image_mime_type, image_data FROM platform_qris_settings WHERE id = 1',
  );
  const imageData = settings?.image_data ? Buffer.from(settings.image_data) : null;
  res.json({
    enabled: Boolean(imageData?.length),
    image_data_url: imageData?.length
      ? `data:${settings.image_mime_type};base64,${imageData.toString('base64')}`
      : '',
  });
}));

router.put('/settings/qris', asyncRoute(async (req, res) => {
  const { mimeType, data } = parseImageDataUrl(req.body?.image_data_url, 'QRIS');
  await pool.execute(
    `INSERT INTO platform_qris_settings (id, image_mime_type, image_data)
     VALUES (1, ?, ?)
     ON DUPLICATE KEY UPDATE image_mime_type = VALUES(image_mime_type),
       image_data = VALUES(image_data)`,
    [mimeType, data],
  );
  res.json({ enabled: true, message: 'QRIS pembayaran berhasil diperbarui.' });
}));

router.delete('/settings/qris', asyncRoute(async (req, res) => {
  await pool.execute(
    'UPDATE platform_qris_settings SET image_mime_type = NULL, image_data = NULL WHERE id = 1',
  );
  res.json({ enabled: false, message: 'QRIS pembayaran dinonaktifkan.' });
}));

router.get('/settings/otp-rate-limit', asyncRoute(async (req, res) => {
  res.json({ settings: await getOtpRateLimitSettings() });
}));

router.put('/settings/otp-rate-limit', asyncRoute(async (req, res) => {
  const settings = validateOtpRateLimitSettings(req.body ?? {});
  await pool.execute(
    `UPDATE platform_otp_rate_limit_settings
        SET max_requests_per_phone = ?, window_minutes = ?
      WHERE id = 1`,
    [settings.max_requests_per_phone, settings.window_minutes],
  );
  res.json({ settings, message: 'Batas permintaan OTP diperbarui.' });
}));

router.get('/settings/recovery-phone', asyncRoute(async (req, res) => {
  const [[admin]] = await pool.execute(
    'SELECT whatsapp_phone FROM super_admins WHERE id = ?',
    [req.superAdmin.id],
  );
  res.json({ whatsapp_phone: admin?.whatsapp_phone ?? '' });
}));

router.put('/settings/recovery-phone', asyncRoute(async (req, res) => {
  requireFields(req.body, ['whatsapp_phone', 'current_password']);
  const phone = normalizeWhatsappPhone(req.body.whatsapp_phone);
  if (!phone) throw fail(400, 'Nomor WhatsApp tidak valid.', 'VALIDATION_ERROR');
  const [[admin]] = await pool.execute(
    'SELECT password_hash FROM super_admins WHERE id = ? AND is_active = TRUE',
    [req.superAdmin.id],
  );
  if (!await verifyPassword(req.body.current_password, admin?.password_hash)) {
    throw fail(401, 'Kata sandi saat ini tidak benar.', 'INVALID_CREDENTIALS');
  }
  await pool.execute(
    'UPDATE super_admins SET whatsapp_phone = ? WHERE id = ? AND is_active = TRUE',
    [phone, req.superAdmin.id],
  );
  res.json({ whatsapp_phone: phone, message: 'Nomor WhatsApp pemulihan berhasil disimpan.' });
}));

router.get('/settings/billing-prices', asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    'SELECT monthly_price, lifetime_price FROM platform_billing_settings WHERE id = 1',
  );
  const paymentSettings = await getPlatformPaymentSettings();
  res.json({
    monthly_price: Number(settings?.monthly_price ?? 50000),
    lifetime_price: Number(settings?.lifetime_price ?? 1000000),
    providers: {
      xendit: paymentSettings.xendit.active,
      duitku: paymentSettings.duitku.active,
      kasera: paymentSettings.kasera.active,
    },
  });
}));

router.put('/settings/billing-prices', asyncRoute(async (req, res) => {
  const { monthly_price: monthlyPrice, lifetime_price: lifetimePrice } = req.body ?? {};
  for (const [name, value] of [['monthly_price', monthlyPrice], ['lifetime_price', lifetimePrice]]) {
    if (!Number.isSafeInteger(value) || value < 1000 || value > 1000000000) {
      throw fail(400, `${name} harus berupa bilangan rupiah antara 1.000 dan 1.000.000.000.`, 'VALIDATION_ERROR');
    }
  }
  await pool.execute(
    `UPDATE platform_billing_settings SET monthly_price = ?, lifetime_price = ? WHERE id = 1`,
    [monthlyPrice, lifetimePrice],
  );
  res.json({ monthly_price: monthlyPrice, lifetime_price: lifetimePrice });
}));

router.get('/settings/backup', asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    `SELECT enabled, backup_time, encrypted_credentials, last_status,
            last_run_at, last_error
       FROM platform_backup_settings WHERE id = 1`,
  );
  const credentials = settings?.encrypted_credentials
    ? decryptPlatformBackupCredentials(settings.encrypted_credentials)
    : null;
  const chatId = credentials?.chat_id ?? '';
  res.json({
    backup_timezone: config.backupTimezone,
    enabled: Boolean(Number(settings?.enabled)),
    backup_time: settings?.backup_time ?? '02:00',
    bot_configured: Boolean(credentials?.bot_token && chatId),
    chat_id_hint: chatId.length > 4 ? `***${chatId.slice(-4)}` : chatId,
    last_status: settings?.last_status ?? 'never',
    last_run_at: settings?.last_run_at ?? null,
    last_error: settings?.last_error ?? null,
  });
}));

router.put('/settings/backup', asyncRoute(async (req, res) => {
  const { enabled, backup_time: backupTime, bot_token: botTokenValue, chat_id: chatIdValue } = req.body ?? {};
  if (typeof enabled !== 'boolean' || typeof backupTime !== 'string' ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(backupTime) ||
      botTokenValue !== undefined && (typeof botTokenValue !== 'string' || botTokenValue.length > 512) ||
      chatIdValue !== undefined && (typeof chatIdValue !== 'string' || chatIdValue.length > 100)) {
    throw fail(400, 'Pengaturan backup tidak valid.', 'VALIDATION_ERROR');
  }
  const [[current]] = await pool.execute(
    'SELECT encrypted_credentials FROM platform_backup_settings WHERE id = 1',
  );
  let encryptedCredentials = current?.encrypted_credentials ?? null;
  const botToken = botTokenValue?.trim() ?? '';
  const chatId = chatIdValue?.trim() ?? '';
  if (botToken || chatId) {
    if (!botToken || !chatId) {
      throw fail(400, 'Token Bot dan Chat ID harus diisi bersama.', 'VALIDATION_ERROR');
    }
    encryptedCredentials = encryptPlatformBackupCredentials({
      bot_token: botToken,
      chat_id: chatId,
    });
  }
  if (enabled && (!encryptedCredentials || !config.backupDirectory)) {
    throw fail(
      400,
      !encryptedCredentials
        ? 'Isi kredensial Telegram terlebih dahulu.'
        : 'BACKUP_DIRECTORY harus diarahkan ke volume privat yang persisten.',
      'BACKUP_CONFIGURATION_REQUIRED',
    );
  }
  await pool.execute(
    `UPDATE platform_backup_settings
        SET enabled = ?, backup_time = ?, encrypted_credentials = ?
      WHERE id = 1`,
    [enabled, backupTime, encryptedCredentials],
  );
  const [[updated]] = await pool.execute(
    `SELECT enabled, backup_time, encrypted_credentials, last_status,
            last_run_at, last_error
       FROM platform_backup_settings WHERE id = 1`,
  );
  const credentials = updated.encrypted_credentials
    ? decryptPlatformBackupCredentials(updated.encrypted_credentials)
    : null;
  const chatIdHint = credentials?.chat_id ?? '';
  res.json({
    backup_timezone: config.backupTimezone,
    enabled: Boolean(Number(updated.enabled)),
    backup_time: updated.backup_time,
    bot_configured: Boolean(credentials?.bot_token && chatIdHint),
    chat_id_hint: chatIdHint.length > 4 ? `***${chatIdHint.slice(-4)}` : chatIdHint,
    last_status: updated.last_status,
    last_run_at: updated.last_run_at,
    last_error: updated.last_error,
  });
}));

router.post('/settings/backup/run', asyncRoute(async (req, res) => {
  if (!config.backupDirectory) {
    throw fail(400, 'BACKUP_DIRECTORY harus diarahkan ke volume privat yang persisten.', 'BACKUP_CONFIGURATION_REQUIRED');
  }
  const [[settings]] = await pool.execute(
    'SELECT encrypted_credentials FROM platform_backup_settings WHERE id = 1',
  );
  if (!settings?.encrypted_credentials) {
    throw fail(400, 'Isi kredensial Telegram terlebih dahulu.', 'BACKUP_CONFIGURATION_REQUIRED');
  }
  const started = await runPlatformBackupNow();
  if (!started) {
    throw fail(409, 'Backup sedang berjalan. Coba lagi setelah proses selesai.', 'BACKUP_IN_PROGRESS');
  }
  const [[result]] = await pool.execute(
    'SELECT last_status, last_run_at, last_error FROM platform_backup_settings WHERE id = 1',
  );
  res.json({
    last_status: result?.last_status ?? 'failed',
    last_run_at: result?.last_run_at ?? null,
    last_error: result?.last_error ?? 'Status backup tidak tersedia.',
  });
}));

router.get('/settings/backup/latest', asyncRoute(async (req, res, next) => {
  const path = await latestPlatformBackupPath();
  if (!path) throw fail(404, 'Backup otomatis belum tersedia.', 'NOT_FOUND');
  try {
    const file = await stat(path);
    if (!file.isFile()) throw fail(404, 'File backup tidak ditemukan.', 'NOT_FOUND');
  } catch (error) {
    if (error.code === 'ENOENT') throw fail(404, 'File backup tidak ditemukan.', 'NOT_FOUND');
    throw error;
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="ruang-hadir-saas-backup.json.enc"');
  const stream = createReadStream(path);
  stream.on('error', (error) => {
    if (res.headersSent) res.destroy(error);
    else next(error);
  });
  stream.pipe(res);
}));

router.get('/settings/backup/history', asyncRoute(async (req, res) => {
  res.json({ files: await listPlatformBackupFiles() });
}));

router.get('/settings/backup/history/:filename', asyncRoute(async (req, res, next) => {
  const path = platformBackupFilePath(req.params.filename);
  if (!path) throw fail(404, 'File backup tidak ditemukan.', 'NOT_FOUND');
  try {
    const file = await stat(path);
    if (!file.isFile()) throw fail(404, 'File backup tidak ditemukan.', 'NOT_FOUND');
  } catch (error) {
    if (error.code === 'ENOENT') throw fail(404, 'File backup tidak ditemukan.', 'NOT_FOUND');
    throw error;
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename}"`);
  const stream = createReadStream(path);
  stream.on('error', (error) => {
    if (res.headersSent) res.destroy(error);
    else next(error);
  });
  stream.pipe(res);
}));

router.get('/settings/backup/export', asyncRoute(async (req, res) => {
  const backup = await createPlatformDatabaseBackup();
  res.set('Cache-Control', 'no-store');
  res.attachment(`ruang-hadir-platform-backup-${new Date().toISOString().slice(0, 10)}.json`);
  res.type('application/json').send(JSON.stringify(backup));
}));

router.post(
  '/settings/backup/restore',
  express.raw({ type: 'application/json', limit: '100mb' }),
  asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      throw fail(400, 'Pilih file backup JSON yang valid.', 'INVALID_BACKUP');
    }
    const connection = await pool.getConnection();
    try {
      const result = await restoreDatabaseBackup(connection, req.body, 'platform');
      res.json({ ...result, message: 'Backup platform berhasil dipulihkan.' });
    } finally {
      connection.release();
    }
  }),
);

router.get('/schools', asyncRoute(async (req, res) => {
  const { page, pageSize, search } = parsePageQuery(req.query);
  const where = search
    ? `WHERE (s.slug LIKE ? OR s.school_code LIKE ? OR s.name LIKE ? OR
        EXISTS (SELECT 1 FROM users su
                 JOIN roles sr ON sr.sekolah_id = su.sekolah_id AND sr.id = su.role_id
                WHERE su.sekolah_id = s.id AND sr.role_key = 'admin-sekolah'
                  AND (su.username LIKE ? OR su.whatsapp_phone LIKE ?)))`
    : '';
  const searchValues = search ? Array(5).fill(`%${search}%`) : [];
  const [[countRow]] = await pool.execute(
    `SELECT COUNT(*) AS total FROM schools s ${where}`,
    searchValues,
  );
  const [rows] = await pool.execute(
    `SELECT s.id, s.slug, s.school_code, s.name, s.subscription_status, s.trial_ends_at,
            s.subscription_expires_at, s.participant_quota, s.timezone, s.is_active, s.created_at, s.updated_at,
            (SELECT u.username
               FROM users u JOIN roles r ON r.sekolah_id = u.sekolah_id AND r.id = u.role_id
              WHERE u.sekolah_id = s.id AND r.role_key = 'admin-sekolah' AND u.is_active = TRUE
              ORDER BY u.id LIMIT 1) AS admin_username,
            (SELECT u.whatsapp_phone
                FROM users u JOIN roles r ON r.sekolah_id = u.sekolah_id AND r.id = u.role_id
               WHERE u.sekolah_id = s.id AND r.role_key = 'admin-sekolah' AND u.is_active = TRUE
               ORDER BY u.id LIMIT 1) AS admin_whatsapp_phone
       FROM schools s ${where} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
    [...searchValues, pageSize, (page - 1) * pageSize],
  );
  res.json({
    schools: rows,
    pagination: { page, page_size: pageSize, total: Number(countRow?.total ?? 0) },
  });
}));

router.post('/schools/:id/login-as', asyncRoute(async (req, res) => {
  const schoolId = req.params.id;
  if (!/^[1-9]\d*$/.test(schoolId)) {
    throw fail(400, 'ID sekolah tidak valid.', 'VALIDATION_ERROR');
  }

  const [[school]] = await pool.execute(
    `SELECT s.id, s.name, s.school_code, s.slug, s.is_active,
            u.id AS admin_id, u.username, u.auth_version
       FROM schools s
       JOIN users u ON u.sekolah_id = s.id
       JOIN roles r ON r.id = u.role_id AND r.sekolah_id = u.sekolah_id
      WHERE s.id = ? AND r.role_key = 'admin-sekolah'
        AND u.is_active = TRUE
      ORDER BY u.id LIMIT 1`,
    [schoolId],
  );
  if (!school || !school.is_active) {
    throw fail(404, 'Sekolah atau akun Admin sekolah aktif tidak ditemukan.', 'NOT_FOUND');
  }

  const exchangeCode = signToken({
    kind: 'tenant_impersonation',
    sub: String(school.admin_id),
    schoolId: String(school.id),
    schoolCode: school.school_code,
    adminAuthVersion: Number(school.auth_version ?? 0),
    superAdminId: String(req.superAdmin.id),
  }, '5m');
  const portalBase = config.publicWebUrl.trim().replace(/\/+$/, '');
  if (!portalBase) {
    throw fail(500, 'PUBLIC_WEB_URL belum dikonfigurasi untuk membuka portal sekolah.', 'PORTAL_URL_NOT_CONFIGURED');
  }

  res.json({
    exchange_code: exchangeCode,
    portal_url: `${portalBase}/#impersonate=${encodeURIComponent(exchangeCode)}`,
    school: { id: String(school.id), name: school.name, school_code: school.school_code },
    expires_in: '5m',
  });
}));

router.get('/subscription-payments', asyncRoute(async (req, res) => {
  const { page, pageSize, search } = parsePageQuery(req.query);
  const status = req.query.status === undefined ? 'all' : req.query.status;
  if (!['all', 'pending', 'paid', 'expired', 'failed'].includes(status)) {
    throw fail(400, 'Filter status pembayaran tidak valid.', 'VALIDATION_ERROR');
  }
  const conditions = [];
  const values = [];
  if (status !== 'all') {
    conditions.push('o.status = ?');
    values.push(status);
  }
  if (search) {
    conditions.push(`(o.order_id LIKE ? OR o.provider_reference LIKE ? OR s.name LIKE ? OR
      s.slug LIKE ? OR CAST(o.sekolah_id AS CHAR) LIKE ?)`);
    values.push(...Array(5).fill(`%${search}%`));
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [[countRow]] = await pool.execute(
    `SELECT COUNT(*) AS total
       FROM subscription_payment_orders o JOIN schools s ON s.id = o.sekolah_id
       ${where}`,
    values,
  );
  const [rows] = await pool.execute(
    `SELECT o.order_id, o.sekolah_id AS school_id, s.name AS school_name,
            s.timezone AS school_timezone,
            o.provider, o.plan, o.amount, o.status, o.provider_reference,
            o.paid_at, o.created_at, p.status AS proof_status, p.review_note
       FROM subscription_payment_orders o
       JOIN schools s ON s.id = o.sekolah_id
        LEFT JOIN qris_payment_proofs p ON p.order_id = o.order_id
      ${where}
      ORDER BY o.created_at DESC, o.paid_at DESC
      LIMIT ? OFFSET ?`,
    [...values, pageSize, (page - 1) * pageSize],
  );
  res.json({
    payments: rows.map((row) => ({ ...row, amount: Number(row.amount) })),
    pagination: { page, page_size: pageSize, total: Number(countRow?.total ?? 0) },
  });
}));

router.get('/subscription-payments/:orderId/qris-proof', asyncRoute(async (req, res) => {
  const orderId = validateString(req.params.orderId, 'orderId', 80);
  const [[proof]] = await pool.execute(
    `SELECT p.proof_mime_type, p.proof_data, p.status, p.review_note
       FROM qris_payment_proofs p
       JOIN subscription_payment_orders o ON o.order_id = p.order_id
      WHERE p.order_id = ? AND o.provider = 'qris'`,
    [orderId],
  );
  if (!proof) throw fail(404, 'Bukti pembayaran QRIS tidak ditemukan.', 'NOT_FOUND');
  const image = Buffer.from(proof.proof_data);
  res.json({
    image_data_url: `data:${proof.proof_mime_type};base64,${image.toString('base64')}`,
    status: proof.status,
    review_note: proof.review_note,
  });
}));

router.post('/subscription-payments/:orderId/qris-review', asyncRoute(async (req, res) => {
  const orderId = validateString(req.params.orderId, 'orderId', 80);
  const { decision, note } = req.body ?? {};
  if (!['approved', 'rejected'].includes(decision)) {
    throw fail(400, 'Keputusan verifikasi QRIS tidak valid.', 'VALIDATION_ERROR');
  }
  if (decision === 'rejected' &&
      (typeof note !== 'string' || note.trim().length < 3 || note.trim().length > 500)) {
    throw fail(400, 'Catatan penolakan harus terdiri dari 3-500 karakter.', 'VALIDATION_ERROR');
  }
  const result = await inTransaction((connection) => reviewQrisPayment(connection, {
    orderId,
    reviewerId: req.superAdmin.id,
    decision,
    note: typeof note === 'string' ? note.trim() : null,
  }));
  res.json({
    status: result,
    message: result === 'approved'
      ? 'Pembayaran disetujui dan langganan sekolah diperbarui.'
      : 'Bukti pembayaran ditolak.',
  });
}));

router.post('/schools', asyncRoute(async (req, res) => {
  requireFields(req.body, ['slug', 'name', 'initial_admin']);
  const slug = validateString(req.body.slug, 'slug', 100).toLowerCase();
  const name = validateString(req.body.name, 'name', 180);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw fail(400, 'slug hanya boleh huruf kecil, angka, dan tanda hubung.', 'VALIDATION_ERROR');
  }
  const initialAdmin = req.body.initial_admin;
  requireFields(initialAdmin, ['username', 'display_name', 'password']);
  const adminUsername = validateString(initialAdmin.username, 'initial_admin.username', 80);
  const adminName = validateString(initialAdmin.display_name, 'initial_admin.display_name', 150);
  if (typeof initialAdmin.password !== 'string' || initialAdmin.password.length < 12 ||
      initialAdmin.password.length > 1024) {
    throw fail(400, 'Password admin awal wajib 12–1024 karakter.', 'VALIDATION_ERROR');
  }
  const quota = req.body.participant_quota ?? 500;
  if (!Number.isInteger(quota) || quota < 1 || quota > 1000000) {
    throw fail(400, 'participant_quota tidak valid.', 'VALIDATION_ERROR');
  }
  const status = req.body.subscription_status ?? 'trial';
  if (!['trial', 'aktif', 'lifetime'].includes(status)) {
    throw fail(400, 'subscription_status harus trial, aktif, atau lifetime.', 'VALIDATION_ERROR');
  }
  const timezone = req.body.timezone ?? 'Asia/Jakarta';
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw fail(400, 'Timezone tidak valid.', 'VALIDATION_ERROR');
  }
  const schoolCode = req.body.school_code === undefined
    ? await generateUniqueSchoolCode({
      isTaken: async (code) => {
        const [rows] = await pool.execute('SELECT 1 FROM schools WHERE school_code = ? LIMIT 1', [code]);
        return rows.length > 0;
      },
    })
    : validateSchoolCode(req.body.school_code);
  const passwordHash = await hashPassword(initialAdmin.password);
  const id = await inTransaction((connection) => provisionSchool(connection, {
    slug,
    schoolCode,
    name,
    adminUsername,
    adminName,
    passwordHash,
    status,
    quota,
    timezone,
  }));
  res.status(201).json({
    school: { id, slug, school_code: schoolCode, name, subscription_status: status },
    initial_admin: { username: adminUsername, display_name: adminName },
  });
}));

router.patch('/schools/:id', asyncRoute(async (req, res) => {
  const allowed = ['name', 'subscription_status', 'trial_ends_at',
    'subscription_expires_at', 'participant_quota', 'timezone', 'is_active'];
  const changes = { ...(req.body ?? {}) };
  const hasAdminUsername = Object.hasOwn(changes, 'admin_username');
  const hasAdminPhone = Object.hasOwn(changes, 'admin_whatsapp_phone');
  const adminUsername = hasAdminUsername ? changes.admin_username : null;
  const adminPhone = hasAdminPhone ? normalizeWhatsappPhone(changes.admin_whatsapp_phone) : null;
  delete changes.admin_username;
  delete changes.admin_whatsapp_phone;
  if (changes.subscription_status === 'trial') {
    changes.subscription_expires_at = null;
  }
  if (changes.subscription_expires_at !== undefined &&
      changes.subscription_expires_at !== null) {
    changes.subscription_status = 'aktif';
    changes.trial_ends_at = null;
  }
  if (hasAdminUsername && !validateRegistrationUsername(adminUsername)) {
    throw fail(400, 'Username Admin harus terdiri dari 3-80 huruf, angka, titik, garis bawah, atau tanda hubung.', 'VALIDATION_ERROR');
  }
  if (hasAdminPhone && !adminPhone) {
    throw fail(400, 'Nomor WhatsApp Admin tidak valid.', 'VALIDATION_ERROR');
  }
  if (changes.subscription_status === 'lifetime') {
    changes.trial_ends_at = null;
    changes.subscription_expires_at = null;
  }
  const entries = Object.entries(changes).filter(([key]) => allowed.includes(key));
  if ((!entries.length && !hasAdminUsername && !hasAdminPhone) ||
      entries.length !== Object.keys(changes).length) {
    throw fail(400, 'Field perubahan tidak valid atau kosong.', 'VALIDATION_ERROR');
  }
  const values = [];
  for (const [key, value] of entries) {
    if (key === 'name') values.push(validateString(value, key, 180));
    else if (key === 'subscription_status') {
      if (!['trial', 'aktif', 'suspend', 'lifetime'].includes(value)) throw fail(400, 'Status langganan tidak valid.');
      values.push(value);
    } else if (key === 'participant_quota') {
      if (!Number.isInteger(value) || value < 1 || value > 1000000) throw fail(400, 'Kuota tidak valid.');
      values.push(value);
    } else if (key === 'timezone') {
      try { new Intl.DateTimeFormat('en', { timeZone: value }); } catch { throw fail(400, 'Timezone tidak valid.'); }
      values.push(value);
    } else if (key === 'is_active') {
      if (typeof value !== 'boolean') throw fail(400, 'is_active harus boolean.');
      values.push(value);
    } else {
      if (value !== null && (typeof value !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/.test(value))) {
        throw fail(400, `${key} tidak valid.`);
      }
      if (key === 'subscription_expires_at' && value !== null) {
        const parsed = new Date(`${value.replace(' ', 'T')}Z`);
        const normalized = Number.isNaN(parsed.getTime())
          ? ''
          : parsed.toISOString().slice(0, 19).replace('T', ' ');
        if (normalized !== (value.length === 10 ? `${value} 00:00:00` : value)) {
          throw fail(400, `${key} tidak valid.`, 'VALIDATION_ERROR');
        }
      }
      values.push(value);
    }
  }
  const assignments = entries.map(([key]) => `\`${key}\` = ?`).join(', ');
  try {
    await inTransaction(async (connection) => {
      const [existing] = await connection.execute(
        'SELECT id FROM schools WHERE id = ? FOR UPDATE',
        [req.params.id],
      );
      if (!existing.length) throw fail(404, 'Sekolah tidak ditemukan.', 'NOT_FOUND');
      if (entries.length) {
        await connection.execute(
          `UPDATE schools SET ${assignments} WHERE id = ?`,
          [...values, req.params.id],
        );
      }
      if (hasAdminUsername || hasAdminPhone) {
        const [[admin]] = await connection.execute(
          `SELECT u.id
             FROM users u JOIN roles r ON r.sekolah_id = u.sekolah_id AND r.id = u.role_id
            WHERE u.sekolah_id = ? AND r.role_key = 'admin-sekolah' AND u.is_active = TRUE
            ORDER BY u.id LIMIT 1 FOR UPDATE`,
          [req.params.id],
        );
        if (!admin) throw fail(404, 'Akun Admin sekolah aktif tidak ditemukan.', 'NOT_FOUND');
        const adminAssignments = [];
        const adminValues = [];
        if (hasAdminUsername) {
          adminAssignments.push('username = ?');
          adminValues.push(adminUsername.trim());
        }
        if (hasAdminPhone) {
          adminAssignments.push('whatsapp_phone = ?');
          adminValues.push(adminPhone);
        }
        adminAssignments.push('auth_version = auth_version + 1');
        await connection.execute(
          `UPDATE users SET ${adminAssignments.join(', ')} WHERE id = ?`,
          [...adminValues, admin.id],
        );
      }
    });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      throw fail(409, 'Username atau nomor WhatsApp sudah digunakan akun lain di sekolah ini.', 'DUPLICATE_ADMIN_LOGIN');
    }
    throw error;
  }
  const [[school]] = await pool.execute(
    `SELECT id, slug, school_code, name, subscription_status, trial_ends_at,
            subscription_expires_at, participant_quota, timezone, is_active
       FROM schools WHERE id = ?`,
    [req.params.id],
  );
  res.json({ school });
}));

router.post('/schools/:id/admin-password/reset', asyncRoute(async (req, res) => {
  const schoolId = req.params.id;
  if (!/^[1-9]\d*$/.test(schoolId)) throw fail(400, 'ID sekolah tidak valid.', 'VALIDATION_ERROR');
  const [[admin]] = await pool.execute(
    `SELECT u.id, u.username
       FROM users u JOIN roles r ON r.sekolah_id = u.sekolah_id AND r.id = u.role_id
      WHERE u.sekolah_id = ? AND r.role_key = 'admin-sekolah' AND u.is_active = TRUE
      ORDER BY u.id LIMIT 1`,
    [schoolId],
  );
  if (!admin) throw fail(404, 'Akun Admin sekolah aktif tidak ditemukan.', 'NOT_FOUND');
  if (req.body?.password !== undefined && !validateRegistrationPassword(req.body.password)) {
    throw fail(400, 'Kata sandi harus minimal 8 karakter, maksimal 72 byte, dan memiliki huruf besar, angka, serta simbol.', 'VALIDATION_ERROR');
  }
  const temporaryPassword = req.body?.password ?? generateRegistrationPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  await pool.execute(
    'UPDATE users SET password_hash = ?, auth_version = auth_version + 1 WHERE id = ? AND sekolah_id = ?',
    [passwordHash, admin.id, schoolId],
  );
  res.json({
    username: admin.username,
    temporary_password: temporaryPassword,
    message: 'Kata sandi baru dibuat. Simpan dan sampaikan dengan aman.',
  });
}));

router.delete('/schools/:id', asyncRoute(async (req, res) => {
  const schoolId = req.params.id;
  if (!/^[1-9]\d*$/.test(schoolId)) throw fail(400, 'ID sekolah tidak valid.', 'VALIDATION_ERROR');
  const confirmation = req.body?.confirm_school_name;
  if (typeof confirmation !== 'string' || confirmation.length > 180) {
    throw fail(400, 'Ketik nama sekolah sebagai konfirmasi.', 'VALIDATION_ERROR');
  }
  const name = await inTransaction(async (connection) => {
    const [[school]] = await connection.execute(
      'SELECT name FROM schools WHERE id = ? FOR UPDATE',
      [schoolId],
    );
    if (!school) throw fail(404, 'Sekolah tidak ditemukan.', 'NOT_FOUND');
    if (confirmation !== school.name) {
      throw fail(400, 'Nama konfirmasi tidak cocok. Tidak ada data yang dihapus.', 'VALIDATION_ERROR');
    }
    const tenantTables = [
      'custom_event_attendance',
      'attendance_logs',
      'attendance_exceptions',
      'activity_logs',
      'operational_settings',
      'school_holidays',
      'weekly_operational_schedules',
      'scanner_devices',
      'participants',
      'users',
      'classrooms',
      'units',
      'roles',
    ];
    for (const table of tenantTables) {
      await connection.execute(`DELETE FROM \`${table}\` WHERE sekolah_id = ?`, [schoolId]);
    }
    await connection.execute('DELETE FROM schools WHERE id = ?', [schoolId]);
    return school.name;
  });
  res.json({ message: `Data sekolah ${name} dan seluruh data terkait telah dihapus permanen.` });
}));

router.post('/schools/:id/code/reset', asyncRoute(async (req, res) => {
  const [schools] = await pool.execute(
    'SELECT id, school_code FROM schools WHERE id = ?',
    [req.params.id],
  );
  if (!schools.length) throw fail(404, 'Sekolah tidak ditemukan.', 'NOT_FOUND');
  let code;
  if (req.body?.school_code !== undefined) {
    code = validateSchoolCode(req.body.school_code);
    if (code === schools[0].school_code) {
      throw fail(400, 'Kode baru harus berbeda dari kode saat ini.', 'VALIDATION_ERROR');
    }
    const [taken] = await pool.execute(
      'SELECT id FROM schools WHERE school_code = ? LIMIT 1',
      [code],
    );
    if (taken.length) throw fail(409, 'Kode sekolah sudah digunakan.', 'CODE_CONFLICT');
  } else {
    code = await generateUniqueSchoolCode({
      isTaken: async (candidate) => {
        const [rows] = await pool.execute(
          'SELECT 1 FROM schools WHERE school_code = ? LIMIT 1',
          [candidate],
        );
        return rows.length > 0;
      },
    });
  }
  const [result] = await pool.execute(
    'UPDATE schools SET school_code = ? WHERE id = ? AND school_code = ?',
    [code, req.params.id, schools[0].school_code],
  );
  if (!result.affectedRows) throw fail(409, 'Kode sekolah berubah bersamaan; ulangi permintaan.', 'CODE_CONFLICT');
  res.json({ school_code: code, message: 'Kode sekolah diperbarui; sesi sekolah dengan kode lama tidak berlaku.' });
}));

export default router;

import express from 'express';
import helmet from 'helmet';
import paymentRoutes from './routes/payments.js';
import superAdminRoutes from './routes/super-admin.js';
import schoolRoutes from './routes/school.js';
import { pool } from './db.js';
import { asyncRoute } from './http.js';

export const app = express();
app.disable('x-powered-by');
const trustProxy = process.env.TRUST_PROXY?.trim();
if (trustProxy === 'loopback') {
  app.set('trust proxy', 'loopback');
} else if (/^[1-9]\d*$/.test(trustProxy ?? '')) {
  app.set('trust proxy', Number(trustProxy));
} else if (trustProxy) {
  throw new Error('TRUST_PROXY harus bernilai "loopback" atau jumlah hop positif.');
} else {
  app.set('trust proxy', 'loopback');
}
app.use(helmet());
const allowedOrigins = new Set(
  [
    ...(process.env.CORS_ORIGINS ?? 'http://localhost:5174,http://localhost:5173,http://127.0.0.1:5173,http://localhost:5175').split(','),
    'https://localhost',
  ]
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (!origin) return next();
  const allowWildcard = allowedOrigins.has('*');
  if (!allowWildcard && !allowedOrigins.has(origin)) {
    return res.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Origin tidak diizinkan.' } });
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Device-Key');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use(express.json({
  limit: '2mb',
  strict: true,
  type: (req) => !(
    req.method === 'POST' &&
    ['/api/super-admin/settings/backup/restore', '/api/school/backup/restore'].includes(req.path)
  ),
  verify(req, res, buffer) {
    if (req.originalUrl.startsWith('/api/payments/kasera/webhook')) {
      req.rawBody = Buffer.from(buffer);
    }
  },
}));

app.get('/api/health', asyncRoute(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', database: 'ok' });
}));
app.get('/api/branding/logo', asyncRoute(async (req, res) => {
  const [[branding]] = await pool.execute(
    'SELECT logo_mime_type, logo_data FROM platform_branding WHERE id = 1',
  );
  if (!branding?.logo_data || !branding.logo_mime_type) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Logo platform belum diunggah.' } });
  }
  res.set('Cache-Control', 'public, max-age=300');
  res.type(branding.logo_mime_type).send(branding.logo_data);
}));
app.get('/api/branding', asyncRoute(async (req, res) => {
  const [[branding]] = await pool.execute(
    'SELECT application_name FROM platform_branding WHERE id = 1',
  );
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ application_name: branding?.application_name ?? 'Ruang Hadir' });
}));
app.get('/api/platform/downloads', asyncRoute(async (req, res) => {
  const [[settings]] = await pool.execute(
    'SELECT apk_drive_url FROM platform_download_settings WHERE id = 1',
  );
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ apk_drive_url: settings?.apk_drive_url ?? null });
}));
app.use('/api/super-admin', (req, res, next) => {
  res.once('finish', () => {
    if (!req.superAdmin || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    const route = (req.originalUrl ?? req.url).split('?')[0].slice(0, 255);
    if (req.method === 'DELETE' && route === '/api/super-admin/audit-logs' && res.statusCode < 400) return;
    const ipAddress = typeof req.ip === 'string' ? req.ip.slice(0, 64) : null;
    const userAgent = req.get('user-agent')?.slice(0, 512) ?? null;
    void pool.execute(
      `INSERT INTO platform_audit_logs
        (super_admin_id, username, method, route, status_code, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.superAdmin.id, req.superAdmin.username, req.method, route,
        res.statusCode, ipAddress, userAgent],
    ).catch((error) => console.error('Gagal menyimpan audit log Super Admin:', error));
  });
  next();
});
app.use('/api/payments', (req, res, next) => {
  const route = (req.originalUrl ?? req.url).split('?')[0];
  const providers = {
    '/api/payments/xendit/callback': 'xendit',
    '/api/payments/duitku/callback': 'duitku',
    '/api/payments/kasera/webhook': 'kasera',
  };
  const provider = providers[route];
  if (provider) {
    res.once('finish', () => {
      void pool.execute(
        `INSERT INTO platform_payment_webhook_events (provider, route, status_code)
         VALUES (?, ?, ?)`,
        [provider, route, res.statusCode],
      ).catch((error) => console.error('Gagal menyimpan status payment webhook:', error));
    });
  }
  next();
});
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/school', schoolRoutes);
app.use('/api/payments', paymentRoutes);

app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint tidak ditemukan.' } });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number.isInteger(error.statusCode) ? error.statusCode
    : error.type === 'entity.parse.failed' ? 400
      : error.code === 'ER_DUP_ENTRY' ? 409 : 500;
  const code = error.code === 'ER_DUP_ENTRY' ? 'CONFLICT'
    : status === 500 ? 'INTERNAL_ERROR' : error.code ?? 'REQUEST_ERROR';
  const message = status === 500
    ? 'Terjadi kesalahan internal.'
    : error.type === 'entity.parse.failed' ? 'JSON request tidak valid.' : error.message;
  if (status === 500) console.error(error);
  res.status(status).json({ error: { code, message } });
});

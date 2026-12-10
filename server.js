import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createDatabase } from './lib/db.js';
import { createStore } from './lib/store.js';
import { csvDocument, HttpError, memberCheckInPayload, normalizeMemberNumber, safeEqual, sanitizeError } from './lib/utils.js';
import { applePassTypeIdentifier, renderApplePass, verifyApplePassAuthorization } from './lib/wallet-apple.js';
import { renderGoogleAddToWallet } from './lib/wallet-google.js';
import { processOutbox, startWalletWorker, syncAllWallets, syncAttendee, triggerWalletSync, walletStatus } from './lib/wallet-sync.js';
import { verifyWalletShareToken, walletShareUrl } from './lib/wallet-share.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pkpass': 'application/vnd.apple.pkpass',
  '.csv': 'text/csv; charset=utf-8',
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

function text(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  res.end(body);
}

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), payment=(), usb=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '));
}

async function readJson(req, limit = 1_000_000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new HttpError(413, 'Request body too large', 'BODY_TOO_LARGE');
  }
  if (!raw.trim()) return {};
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'Request body must be valid JSON', 'INVALID_JSON'); }
  if (body == null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be a JSON object', 'INVALID_JSON');
  return body;
}

function safePublicOrigin(value) {
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch { return ''; }
}

function pathPart(value) {
  try { return decodeURIComponent(value); } catch { throw new HttpError(400, 'Malformed URL path', 'BAD_PATH'); }
}

function isLocalRequest(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === 'localhost';
}

function requireAdmin(req, res) {
  const token = process.env.ADMIN_TOKEN?.trim() || '';
  if (!token) {
    if (isLocalRequest(req)) return true;
    json(res, 401, { error: 'Admin authentication is required', code: 'AUTH_REQUIRED' });
    return false;
  }
  const authorization = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const supplied = match?.[1] || req.headers['x-admin-token'] || '';
  if (!supplied || !safeEqual(supplied, token)) {
    json(res, 401, { error: 'Invalid or missing admin token', code: 'AUTH_REQUIRED' });
    return false;
  }
  return true;
}

function actor(req) {
  return req.headers['x-actor']?.toString().slice(0, 120) || 'admin';
}

function requireId(value, name) {
  const result = String(value || '').trim();
  if (!result || result.length > 120) throw new HttpError(400, `${name} is required`, 'VALIDATION');
  return result;
}

function sendCsv(res, filename, document) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end(`\uFEFF${document}`);
}

function sendError(res, error) {
  if (res.headersSent) { res.end(); return; }
  const status = Number(error?.status || error?.statusCode || 500);
  const safeStatus = status >= 400 && status < 600 ? status : 500;
  const message = safeStatus === 500 ? `Internal server error: ${sanitizeError(error, 300)}` : sanitizeError(error?.message || error, 500);
  json(res, safeStatus, {
    error: message,
    code: error?.code || (safeStatus === 404 ? 'NOT_FOUND' : 'ERROR'),
    missing: error?.missing || error?.details?.missing || undefined,
    details: error?.details && safeStatus < 500 ? error.details : undefined,
  });
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, requested);
  const relative = path.relative(PUBLIC_DIR, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) { json(res, 404, { error: 'Not found' }); return; }
  let stat;
  try { stat = fs.statSync(filePath); } catch { json(res, 404, { error: 'Not found' }); return; }
  if (!stat.isFile()) { json(res, 404, { error: 'Not found' }); return; }
  const type = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(filePath).pipe(res);
}

function requireSharedWalletAttendee(store, attendeeId, token) {
  if (!store.getAttendee(attendeeId)) throw new HttpError(404, 'Attendee not found', 'NOT_FOUND');
  if (!verifyWalletShareToken(attendeeId, token)) throw new HttpError(401, 'Invalid or missing wallet sharing token', 'UNAUTHORIZED');
}

function appleRegistrationAuthorized(store, req, serialNumber, passTypeIdentifier) {
  return verifyApplePassAuthorization(store, req, serialNumber, passTypeIdentifier);
}

function appleDeviceAuthorized(req, store, deviceLibraryIdentifier, passTypeIdentifier) {
  if (passTypeIdentifier !== applePassTypeIdentifier()) return false;
  const registrations = store.db.prepare(`
    SELECT * FROM apple_device_registrations WHERE device_library_identifier=? AND pass_type_identifier=?
  `).all(deviceLibraryIdentifier, passTypeIdentifier);
  return registrations.some((registration) => verifyApplePassAuthorization(store, req, registration.serial_number, passTypeIdentifier));
}

function appleUpdatedSerials(store, deviceLibraryIdentifier, passTypeIdentifier, passesUpdatedSince) {
  const registrations = store.db.prepare(`
    SELECT * FROM apple_device_registrations WHERE device_library_identifier=? AND pass_type_identifier=?
  `).all(deviceLibraryIdentifier, passTypeIdentifier);
  const serialNumbers = [];
  for (const registration of registrations) {
    const walletPass = store.applePassForSerial(registration.serial_number);
    const updatedAt = walletPass?.pass_updated_at || walletPass?.created_at;
    if (updatedAt && (!passesUpdatedSince || updatedAt > passesUpdatedSince)) serialNumbers.push(registration.serial_number);
  }
  return { serialNumbers, lastUpdated: new Date().toISOString() };
}

function attendeeCsvRows(store) {
  return store.listAttendees('').map((attendee) => ({
    id: attendee.id,
    name: attendee.name,
    email: attendee.email || '',
    member_number: attendee.member_number,
    points_balance: attendee.points_balance,
    attendance_count: attendee.attendance_count,
    last_check_in: attendee.last_check_in || '',
    created_at: attendee.created_at,
  }));
}

function pointCsvRows(store) {
  return store.listPoints('').map((point) => ({
    id: point.id,
    created_at: point.created_at,
    attendee_name: point.attendee_name,
    member_number: point.member_number,
    event_title: point.event_title || '',
    delta: point.delta,
    type: point.type,
    reason: point.reason,
    created_by: point.created_by || '',
    event_id: point.event_id || '',
    reversal_of: point.reversal_of || '',
  }));
}

function attendanceCsvRows(store) {
  const rows = store.db.prepare(`
    SELECT a.id, a.checked_in_at, a.status, a.source, at.name AS attendee_name, at.member_number,
      e.id AS event_id, e.title AS event_title, e.points_value
    FROM attendance a JOIN attendees at ON at.id=a.attendee_id JOIN events e ON e.id=a.event_id
    ORDER BY a.checked_in_at DESC LIMIT 1000
  `).all();
  return rows;
}

export function createAppServer(store) {
  return http.createServer(async (req, res) => {
    securityHeaders(res);
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/api/health') { json(res, 200, { ok: true, timestamp: new Date().toISOString() }); return; }

      // Apple Wallet web-service callbacks use per-pass ApplePass tokens, not admin authentication.
      if (pathname.startsWith('/api/wallet/apple/v1/')) {
        await handleAppleWallet(req, res, store, method, pathname, url);
        return;
      }

      // Tokenized personal "Add to Wallet" links do not require an admin session.
      if (method === 'GET') {
        let publicMatch = /^\/wallet\/([^/]+)\/apple$/.exec(pathname);
        if (publicMatch) {
          const attendeeId = pathPart(publicMatch[1]);
          requireSharedWalletAttendee(store, attendeeId, url.searchParams.get('token') || '');
          const pkpass = await renderApplePass(store, attendeeId);
          const safeName = String(attendeeId).replace(/[^A-Za-z0-9._-]/g, '_');
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.pkpass', 'Content-Disposition': `attachment; filename="OG-Points-${safeName}.pkpass"`, 'Cache-Control': 'no-store', 'Content-Length': pkpass.length });
          res.end(pkpass); return;
        }
        publicMatch = /^\/wallet\/([^/]+)\/google$/.exec(pathname);
        if (publicMatch) {
          const attendeeId = pathPart(publicMatch[1]);
          requireSharedWalletAttendee(store, attendeeId, url.searchParams.get('token') || '');
          const result = await renderGoogleAddToWallet(store, attendeeId);
          res.writeHead(303, { Location: result.url, 'Cache-Control': 'no-store' }); res.end(); return;
        }
        publicMatch = /^\/wallet\/([^/]+)$/.exec(pathname);
        if (publicMatch) {
          const attendeeId = publicMatch[1];
          if (path.extname(attendeeId)) { serveStatic(req, res, pathname); return; }
          serveStatic(req, res, 'add-wallet.html'); return;
        }
      }

      if (pathname.startsWith('/api/')) {
        const publicApi = pathname === '/api/auth/status';
        if (!publicApi && !requireAdmin(req, res)) return;
        await handleApi(req, res, store, method, pathname, url);
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') { json(res, 405, { error: 'Method not allowed' }); return; }
      serveStatic(req, res, pathname);
    } catch (error) {
      sendError(res, error);
    }
  });
}

async function handleApi(req, res, store, method, pathname, url) {
  const body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) ? await readJson(req) : {};
  let match;

  if (method === 'GET' && pathname === '/api/auth/status') {
    json(res, 200, { auth_required: Boolean(process.env.ADMIN_TOKEN?.trim()), local_only_without_token: !process.env.ADMIN_TOKEN?.trim() }); return;
  }
  if (method === 'GET' && pathname === '/api/summary') { json(res, 200, store.summary()); return; }
  if (method === 'GET' && pathname === '/api/wallet/status') { json(res, 200, walletStatus()); return; }
  if (method === 'GET' && pathname === '/api/wallet/outbox') { json(res, 200, { outbox: store.listOutbox() }); return; }
  if (method === 'POST' && pathname === '/api/wallet/sync') { json(res, 200, await syncAllWallets(store)); return; }

  // Attendees
  if (method === 'GET' && pathname === '/api/attendees') { json(res, 200, { attendees: store.listAttendees(url.searchParams.get('q') || '') }); return; }
  if (method === 'POST' && pathname === '/api/attendees') {
    const attendee = store.createAttendee(body, actor(req));
    triggerWalletSync(store);
    json(res, 201, { attendee }); return;
  }
  if (method === 'GET' && pathname === '/api/export/attendees') {
    sendCsv(res, 'attendees.csv', csvDocument(['id', 'name', 'email', 'member_number', 'points_balance', 'attendance_count', 'last_check_in', 'created_at'], attendeeCsvRows(store))); return;
  }
  if (method === 'GET' && pathname === '/api/export/points') {
    sendCsv(res, 'point-history.csv', csvDocument(['id', 'created_at', 'attendee_name', 'member_number', 'event_title', 'delta', 'type', 'reason', 'created_by', 'event_id', 'reversal_of'], pointCsvRows(store))); return;
  }
  if (method === 'GET' && pathname === '/api/export/attendance') {
    sendCsv(res, 'attendance.csv', csvDocument(['id', 'checked_in_at', 'status', 'source', 'attendee_name', 'member_number', 'event_id', 'event_title', 'points_value'], attendanceCsvRows(store))); return;
  }

  match = /^\/api\/attendees\/([^/]+)$/.exec(pathname);
  if (match) {
    const attendeeId = pathPart(match[1]);
    if (method === 'GET') { const attendee = store.getAttendeeDetail(attendeeId); if (!attendee) throw new HttpError(404, 'Attendee not found', 'NOT_FOUND'); json(res, 200, { attendee }); return; }
    if (method === 'PATCH') { const attendee = store.updateAttendee(attendeeId, body, actor(req)); triggerWalletSync(store); json(res, 200, { attendee }); return; }
  }

  match = /^\/api\/attendees\/([^/]+)\/qr$/.exec(pathname);
  if (match && method === 'GET') {
    const attendee = store.getAttendee(pathPart(match[1]));
    if (!attendee) throw new HttpError(404, 'Attendee not found', 'NOT_FOUND');
    const payload = memberCheckInPayload(attendee.member_number);
    const requestedOrigin = safePublicOrigin(url.searchParams.get('origin'));
    const walletUrl = walletShareUrl(attendee.id, requestedOrigin || undefined);
    const qrOptions = { errorCorrectionLevel: 'M', margin: 1, width: 240, color: { dark: '#14251F', light: '#F4EFE2' } };
    const [dataUrl, walletQr] = await Promise.all([QRCode.toDataURL(payload, qrOptions), QRCode.toDataURL(walletUrl, qrOptions)]);
    json(res, 200, { payload, data_url: dataUrl, dataUrl, checkInPayload: payload, checkInQr: dataUrl, walletUrl, wallet_url: walletUrl, walletQr, wallet_qr: walletQr }); return;
  }

  match = /^\/api\/attendees\/([^/]+)\/points$/.exec(pathname);
  if (match && method === 'POST') {
    const attendeeId = pathPart(match[1]);
    const result = store.addPoints(attendeeId, body, actor(req));
    triggerWalletSync(store);
    json(res, 201, result); return;
  }

  match = /^\/api\/attendees\/([^/]+)\/wallet\/apple$/.exec(pathname);
  if (match && method === 'GET') {
    const attendeeId = pathPart(match[1]);
    const pkpass = await renderApplePass(store, attendeeId);
    const attendee = store.getAttendee(attendeeId);
    const safeName = String(attendee?.member_number || 'member').replace(/[^A-Za-z0-9._-]/g, '_');
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Content-Disposition': `attachment; filename="OG-Points-${safeName}.pkpass"`,
      'Cache-Control': 'no-store',
      'Content-Length': pkpass.length,
    });
    res.end(pkpass); return;
  }

  match = /^\/api\/attendees\/([^/]+)\/wallet\/google$/.exec(pathname);
  if (match && method === 'POST') { json(res, 200, await renderGoogleAddToWallet(store, pathPart(match[1]))); return; }

  match = /^\/api\/attendees\/([^/]+)\/wallet\/sync$/.exec(pathname);
  if (match && method === 'POST') { json(res, 200, await syncAttendee(store, pathPart(match[1]))); return; }

  // Events
  if (method === 'GET' && pathname === '/api/events') { json(res, 200, { events: store.listEvents() }); return; }
  if (method === 'POST' && pathname === '/api/events') { json(res, 201, { event: store.createEvent(body, actor(req)) }); return; }

  match = /^\/api\/events\/([^/]+)$/.exec(pathname);
  if (match) {
    const eventId = pathPart(match[1]);
    if (method === 'GET') { const event = store.getEvent(eventId); if (!event) throw new HttpError(404, 'Event not found', 'NOT_FOUND'); json(res, 200, { event }); return; }
    if (method === 'PATCH') { json(res, 200, { event: store.updateEvent(eventId, body, actor(req)) }); return; }
  }

  match = /^\/api\/events\/([^/]+)\/attendance$/.exec(pathname);
  if (match && method === 'GET') { json(res, 200, { attendance: store.listEventAttendance(pathPart(match[1])) }); return; }

  // Check-ins
  if (method === 'POST' && pathname === '/api/check-in') {
    const result = store.checkIn({ ...body, actor: actor(req) });
    triggerWalletSync(store);
    json(res, result.status === 'already_checked_in' ? 200 : 201, result); return;
  }
  if (method === 'POST' && pathname === '/api/check-in/by-member') {
    const result = store.checkInByMember({ ...body, actor: actor(req) });
    triggerWalletSync(store);
    json(res, result.status === 'already_checked_in' ? 200 : 201, result); return;
  }
  match = /^\/api\/check-ins\/([^/]+)\/cancel$/.exec(pathname);
  if (match && method === 'POST') { const result = store.cancelCheckIn(pathPart(match[1]), actor(req)); triggerWalletSync(store); json(res, 200, result); return; }

  // Point history
  if (method === 'GET' && pathname === '/api/points') { json(res, 200, { point_entries: store.listPoints(url.searchParams.get('q') || '') }); return; }

  throw new HttpError(404, 'API route not found', 'NOT_FOUND');
}

async function handleAppleWallet(req, res, store, method, pathname, url) {
  const body = method === 'POST' ? await readJson(req, 100_000) : {};
  let match;

  match = /^\/api\/wallet\/apple\/v1\/devices\/([^/]+)\/registrations\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (match) {
    const deviceLibraryIdentifier = pathPart(match[1]);
    const passTypeIdentifier = pathPart(match[2]);
    const serialNumber = pathPart(match[3]);
    if (passTypeIdentifier !== applePassTypeIdentifier()) { json(res, 404, { error: 'Unknown pass type identifier' }); return; }
    const walletPass = store.applePassForSerial(serialNumber);
    if (!walletPass) { json(res, 404, { error: 'Unknown pass serial number' }); return; }
    if (!appleRegistrationAuthorized(store, req, serialNumber, passTypeIdentifier)) { json(res, 401, { error: 'Invalid ApplePass authentication' }); return; }

    if (method === 'POST') {
      const pushToken = typeof body.pushToken === 'string' ? body.pushToken.trim() : '';
      if (!pushToken || pushToken.length > 500) { json(res, 400, { error: 'pushToken is required' }); return; }
      const timestamp = new Date().toISOString();
      const existing = store.db.prepare(`
        SELECT * FROM apple_device_registrations
        WHERE device_library_identifier=? AND pass_type_identifier=? AND serial_number=?
      `).get(deviceLibraryIdentifier, passTypeIdentifier, serialNumber);
      if (existing) {
        store.db.prepare('UPDATE apple_device_registrations SET push_token=?, updated_at=? WHERE id=?').run(pushToken, timestamp, existing.id);
        json(res, 200, {}); return;
      }
      store.db.prepare(`
        INSERT INTO apple_device_registrations
          (id, device_library_identifier, push_token, pass_type_identifier, serial_number, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(cryptoRandomId(), deviceLibraryIdentifier, pushToken, passTypeIdentifier, serialNumber, timestamp, timestamp);
      json(res, 201, {}); return;
    }
    if (method === 'DELETE') {
      store.db.prepare(`
        DELETE FROM apple_device_registrations
        WHERE device_library_identifier=? AND pass_type_identifier=? AND serial_number=?
      `).run(deviceLibraryIdentifier, passTypeIdentifier, serialNumber);
      json(res, 200, {}); return;
    }
    json(res, 405, { error: 'Method not allowed' }); return;
  }

  match = /^\/api\/wallet\/apple\/v1\/devices\/([^/]+)\/registrations\/([^/]+)$/.exec(pathname);
  if (match && method === 'GET') {
    const deviceLibraryIdentifier = pathPart(match[1]);
    const passTypeIdentifier = pathPart(match[2]);
    if (passTypeIdentifier !== applePassTypeIdentifier()) { json(res, 404, { error: 'Unknown pass type identifier' }); return; }
    if (!appleDeviceAuthorized(req, store, deviceLibraryIdentifier, passTypeIdentifier)) { json(res, 401, { error: 'Invalid ApplePass authentication' }); return; }
    const passesUpdatedSince = url.searchParams.get('passesUpdatedSince') || '';
    if (passesUpdatedSince && Number.isNaN(Date.parse(passesUpdatedSince))) { json(res, 400, { error: 'passesUpdatedSince must be a timestamp' }); return; }
    json(res, 200, appleUpdatedSerials(store, deviceLibraryIdentifier, passTypeIdentifier, passesUpdatedSince)); return;
  }

  match = /^\/api\/wallet\/apple\/v1\/passes\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (match && method === 'GET') {
    const passTypeIdentifier = pathPart(match[1]);
    const serialNumber = pathPart(match[2]);
    if (passTypeIdentifier !== applePassTypeIdentifier()) { json(res, 404, { error: 'Unknown pass type identifier' }); return; }
    const walletPass = store.applePassForSerial(serialNumber);
    if (!walletPass) { json(res, 404, { error: 'Unknown pass serial number' }); return; }
    if (!appleRegistrationAuthorized(store, req, serialNumber, passTypeIdentifier)) { json(res, 401, { error: 'Invalid ApplePass authentication' }); return; }
    const attendee = store.getAttendee(walletPass.attendee_id);
    const lastModified = walletPass.pass_updated_at || walletPass.created_at || new Date().toISOString();
    const ifModifiedSince = req.headers['if-modified-since'];
    if (ifModifiedSince && Date.parse(ifModifiedSince) >= Date.parse(lastModified)) { res.writeHead(304); res.end(); return; }
    const renderedAttendeeId = attendee?.id || walletPass.attendee_id;
    const pkpass = await renderApplePass(store, renderedAttendeeId);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.pkpass',
      'Content-Disposition': `attachment; filename="${serialNumber}.pkpass"`,
      'Last-Modified': new Date(lastModified).toUTCString(),
      'Cache-Control': 'no-store',
      'Content-Length': pkpass.length,
    });
    res.end(pkpass); return;
  }

  if (method === 'POST' && pathname === '/api/wallet/apple/v1/log') {
    // Intentionally do not print pass contents, member data, tokens, or provider payloads.
    store.db.prepare(`
      INSERT INTO audit_log (id, actor, action, target_type, target_id, before_json, after_json, created_at)
      VALUES (?, 'Apple Wallet', 'apple_wallet.log', 'wallet', NULL, NULL, ?, ?)
    `).run(cryptoRandomId(), JSON.stringify({ received: true }), new Date().toISOString());
    json(res, 200, {}); return;
  }

  json(res, 404, { error: 'Apple Wallet route not found' });
}

function cryptoRandomId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
}

export function createDefaultStore() {
  const dataDir = process.env.DATA_DIR || 'data';
  const dbPath = process.env.DB_PATH || path.join(dataDir, 'attendance.db');
  return createStore(createDatabase(dbPath));
}

export function startServer(store = createDefaultStore()) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 4173);
  const server = createAppServer(store);
  startWalletWorker(store);
  server.listen(port, host, () => {
    console.log(`OG Points listening on http://${host}:${port}`);
    if (!process.env.ADMIN_TOKEN) console.log('No ADMIN_TOKEN set; only local requests are accepted.');
    if (!process.env.PUBLIC_BASE_URL?.startsWith('https://')) console.log('PUBLIC_BASE_URL is not HTTPS; Apple Wallet update callbacks will not be included.');
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = startServer();
  const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 5000).unref(); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

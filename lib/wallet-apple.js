import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PKPass } from 'passkit-generator';
import { decryptSecret, encryptSecret } from './secrets.js';
import { appBaseUrl, memberCheckInPayload, organizationName, sanitizeError } from './utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const APPLE_WALLET_SETTINGS = [
  'APPLE_TEAM_ID',
  'APPLE_PASS_TYPE_IDENTIFIER',
  'APPLE_PASS_SIGNING_CERT',
  'APPLE_PASS_SIGNING_KEY',
  'APPLE_WWDR_CERT',
];

function hasSecret(name) {
  return Boolean(process.env[name]?.trim() || process.env[`${name}_BASE64`]?.trim());
}

function readSecret(name) {
  const base64 = process.env[`${name}_BASE64`]?.trim();
  if (base64) return Buffer.from(base64, 'base64');
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (value.includes('BEGIN')) return value.replace(/\\n/g, '\n');
  try {
    if (fs.existsSync(value)) return fs.readFileSync(value);
  } catch {
    // Treat an unreadable value as secret contents; PassKit will report certificate errors.
  }
  return value;
}

export function applePassTypeIdentifier() {
  return process.env.APPLE_PASS_TYPE_IDENTIFIER?.trim() || 'pass.com.og-points.attendance';
}

export function appleTeamId() {
  return process.env.APPLE_TEAM_ID?.trim() || '';
}

export function appleSerialNumber(attendeeId) {
  return `OGPOINTS-${String(attendeeId).replace(/[^A-Za-z0-9-]/g, '_')}`;
}

export function appleWalletConfigured() {
  return appleWalletMissing().length === 0;
}

export function appleWalletMissing() {
  return APPLE_WALLET_SETTINGS.filter((name) => !hasSecret(name));
}

export function appleWalletStatus() {
  const baseUrl = appBaseUrl();
  return {
    configured: appleWalletConfigured(),
    missing: appleWalletMissing(),
    pass_type_identifier: applePassTypeIdentifier(),
    organization_name: organizationName(),
    web_service_url: baseUrl.startsWith('https://') ? `${baseUrl}/api/wallet/apple` : null,
    https_web_service_url: baseUrl.startsWith('https://'),
    apns_configured: applePushConfigured(),
    distribution_url_ready: appleWalletConfigured(),
  };
}

export function memberQrMessage(memberNumber) {
  return memberCheckInPayload(memberNumber);
}

export function buildApplePassJson(attendee, { serialNumber, authenticationToken } = {}) {
  const memberNumber = attendee.member_number || attendee.memberNumber || attendee.id;
  const name = attendee.name || 'Attendee';
  const points = Number(attendee.points_balance ?? attendee.pointsBalance ?? 0);
  const attendanceCount = Number(attendee.attendance_count ?? attendee.attendanceCount ?? 0);
  const lastCheckIn = attendee.last_check_in || attendee.lastCheckIn;
  const baseUrl = appBaseUrl();
  const includeWebService = baseUrl.startsWith('https://');
  const programName = organizationName();
  const pointLabel = process.env.WALLET_POINTS_LABEL || 'Points';
  const support = process.env.WALLET_SUPPORT_URL || baseUrl;
  const privacy = process.env.WALLET_PRIVACY_URL || `${baseUrl}/#privacy`;
  const checkInPayload = memberQrMessage(memberNumber);

  const pass = {
    formatVersion: 1,
    passTypeIdentifier: applePassTypeIdentifier(),
    teamIdentifier: appleTeamId(),
    organizationName: programName,
    description: `${programName} attendance and points member card`,
    serialNumber: serialNumber || appleSerialNumber(attendee.id || memberNumber),
    logoText: programName,
    backgroundColor: process.env.APPLE_PASS_BACKGROUND_COLOR || 'rgb(20, 37, 31)',
    foregroundColor: process.env.APPLE_PASS_FOREGROUND_COLOR || 'rgb(244, 239, 226)',
    labelColor: process.env.APPLE_PASS_LABEL_COLOR || 'rgb(215, 181, 109)',
    sharingProhibited: process.env.APPLE_PASS_SHARING_PROHIBITED !== '0',
    barcodes: [
      {
        format: 'PKBarcodeFormatQR',
        message: checkInPayload,
        messageEncoding: 'iso-8859-1',
        altText: String(memberNumber),
      },
    ],
    storeCard: {
      headerFields: [{ key: 'name', label: 'Member', value: name }],
      primaryFields: [],
      secondaryFields: [
        { key: 'points', label: pointLabel, value: String(points), changeMessage: `Your ${pointLabel.toLowerCase()} changed to %@` },
      ],
      auxiliaryFields: [
        { key: 'member', label: 'Member', value: String(memberNumber) },
        { key: 'checkins', label: 'Check-ins', value: String(attendanceCount) },
      ],
      backFields: [
        { key: 'points_rules', label: 'Points', value: process.env.WALLET_POINTS_RULES || 'Points are added for attendance. Scan your member QR at check-in.' },
        { key: 'member_name', label: 'Name', value: name },
        { key: 'member_number', label: 'Member number', value: String(memberNumber) },
        { key: 'last_check_in', label: 'Last check-in', value: lastCheckIn ? new Date(lastCheckIn).toLocaleString('en-US') : 'No check-ins yet' },
        { key: 'support', label: 'Support', value: support },
        { key: 'privacy', label: 'Privacy', value: privacy },
        { key: 'terms', label: 'Terms', value: process.env.WALLET_TERMS || 'Points are subject to the organization’s attendance rules.' },
      ],
    },
  };

  if (includeWebService && authenticationToken) {
    pass.webServiceURL = `${baseUrl}/api/wallet/apple`;
    pass.authenticationToken = authenticationToken;
  }
  return pass;
}

async function readAsset(name) {
  return fs.promises.readFile(path.join(PUBLIC_DIR, 'wallet', name));
}

function appleCertificates() {
  return {
    wwdr: readSecret('APPLE_WWDR_CERT'),
    signerCert: readSecret('APPLE_PASS_SIGNING_CERT'),
    signerKey: readSecret('APPLE_PASS_SIGNING_KEY'),
    signerKeyPassphrase: process.env.APPLE_PASS_SIGNING_KEY_PASSWORD?.trim() || undefined,
  };
}

export async function ensureApplePassRecord(store, attendee) {
  const serialNumber = appleSerialNumber(attendee.id);
  let walletPass = store.ensureWalletPass('apple', attendee.id, serialNumber, serialNumber);
  if (!walletPass.authentication_token_encrypted) {
    const token = crypto.randomBytes(32).toString('hex');
    walletPass = store.updateWalletPass('apple', attendee.id, { authentication_token_encrypted: encryptSecret(token) });
  }
  return { walletPass, serialNumber };
}

export async function renderApplePass(store, attendeeId) {
  if (!appleWalletConfigured()) {
    throw Object.assign(new Error('Apple Wallet is not configured'), { status: 503, code: 'WALLET_NOT_CONFIGURED', missing: appleWalletMissing() });
  }
  const attendee = store.getAttendee(attendeeId);
  if (!attendee) throw Object.assign(new Error('Attendee not found'), { status: 404, code: 'NOT_FOUND' });
  const { walletPass, serialNumber } = await ensureApplePassRecord(store, attendee);
  let authenticationToken;
  try {
    authenticationToken = decryptSecret(walletPass.authentication_token_encrypted);
  } catch (error) {
    throw Object.assign(new Error(`Unable to decrypt per-pass token: ${sanitizeError(error)}`), { status: 500, code: 'TOKEN_DECRYPTION_FAILED' });
  }

  const passJson = buildApplePassJson(attendee, { serialNumber, authenticationToken });
  const icon = await readAsset('icon.png');
  const logo = await readAsset('logo.png').catch(() => icon);
  const pass = new PKPass(
    {
      'pass.json': Buffer.from(JSON.stringify(passJson), 'utf8'),
      'icon.png': icon,
      'icon@2x.png': icon,
      'logo.png': logo,
      'logo@2x.png': logo,
    },
    appleCertificates(),
    { serialNumber },
  );
  return pass.getAsBuffer();
}

export async function syncAttendeeApple(store, attendeeId) {
  if (!appleWalletConfigured()) return { provider: 'apple', skipped: true, reason: 'not_configured', missing: appleWalletMissing() };
  const attendee = store.getAttendee(attendeeId);
  if (!attendee) throw new Error('Attendee not found');
  const { serialNumber } = await ensureApplePassRecord(store, attendee);
  const passTypeIdentifier = applePassTypeIdentifier();
  const timestamp = new Date().toISOString();
  try {
    // Building the real signed pass verifies certificates, assets, and all required fields before reporting synced.
    await renderApplePass(store, attendeeId);
    store.touchApplePass(serialNumber);
    const registrations = store.db.prepare(`
      SELECT * FROM apple_device_registrations WHERE pass_type_identifier=? AND serial_number=?
    `).all(passTypeIdentifier, serialNumber);
    const push = await sendApplePushes(store, registrations, serialNumber, passTypeIdentifier);
    if (push.errors?.length) throw new Error(`APNs delivery failed for ${push.errors.length} device(s)`);
    const current = store.getWalletPass('apple', attendeeId);
    store.markWalletSynced('apple', attendeeId, {
      pass_updated_at: current?.pass_updated_at || timestamp,
      last_synced_version: current?.sync_version || current?.last_synced_version || 0,
      provider_object_id: serialNumber,
      serial_number: serialNumber,
    });
    return { provider: 'apple', synced: true, serial_number: serialNumber, pushed: push.sent, push };
  } catch (error) {
    store.markWalletFailed('apple', attendeeId, error);
    throw error;
  }
}

export function applePushConfigured() {
  const cert = process.env.APPLE_PUSH_CERT || process.env.APPLE_PASS_SIGNING_CERT;
  const key = process.env.APPLE_PUSH_KEY || process.env.APPLE_PASS_SIGNING_KEY;
  const certBase64 = process.env.APPLE_PUSH_CERT_BASE64 || process.env.APPLE_PASS_SIGNING_CERT_BASE64;
  const keyBase64 = process.env.APPLE_PUSH_KEY_BASE64 || process.env.APPLE_PASS_SIGNING_KEY_BASE64;
  return Boolean((cert || certBase64) && (key || keyBase64));
}

async function sendApplePushes(store, registrations, serialNumber, passTypeIdentifier) {
  if (registrations.length === 0) return { sent: 0, skipped: 'no_registered_devices' };
  if (!applePushConfigured()) return { sent: 0, skipped: 'apns_not_configured' };

  const certificateName = (process.env.APPLE_PUSH_CERT || process.env.APPLE_PUSH_CERT_BASE64) ? 'APPLE_PUSH_CERT' : 'APPLE_PASS_SIGNING_CERT';
  const keyName = (process.env.APPLE_PUSH_KEY || process.env.APPLE_PUSH_KEY_BASE64) ? 'APPLE_PUSH_KEY' : 'APPLE_PASS_SIGNING_KEY';
  const cert = readSecret(certificateName);
  const key = readSecret(keyName);
  const session = http2.connect(process.env.APPLE_PUSH_SANDBOX === '1' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com', {
    cert,
    key,
    passphrase: process.env.APPLE_PUSH_KEY_PASSWORD || process.env.APPLE_PASS_SIGNING_KEY_PASSWORD || undefined,
  });
  let sent = 0;
  const errors = [];
  try {
    for (const registration of registrations) {
      const result = await new Promise((resolve) => {
        const request = session.request({
          ':method': 'POST',
          ':path': `/3/device/${registration.push_token}`,
          'apns-topic': passTypeIdentifier,
          'apns-push-type': 'background',
          'apns-priority': '5',
        });
        let responseStatus = 0;
        let responseBody = '';
        request.on('response', (headers) => { responseStatus = Number(headers[':status'] || 0); });
        request.on('data', (chunk) => { responseBody += chunk.toString(); });
        request.on('end', () => resolve({ status: responseStatus, body: responseBody }));
        request.on('error', (error) => resolve({ status: 0, body: sanitizeError(error) }));
        request.end('{}');
      });
      if (result.status >= 200 && result.status < 300) sent += 1;
      else errors.push({ serialNumber, status: result.status, error: sanitizeError(result.body, 200) });
      if (result.status === 410) {
        store.db.prepare('DELETE FROM apple_device_registrations WHERE id=?').run(registration.id);
      }
    }
  } finally {
    session.close();
  }
  return { sent, errors };
}

export function verifyApplePassAuthorization(store, req, serialNumber, passTypeIdentifier) {
  const match = /^ApplePass\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match?.[1] || !passTypeIdentifier || passTypeIdentifier !== applePassTypeIdentifier()) return false;
  const walletPass = store.applePassForSerial(serialNumber);
  if (!walletPass?.authentication_token_encrypted) return false;
  let expected;
  try { expected = decryptSecret(walletPass.authentication_token_encrypted); } catch { return false; }
  const actualBuffer = Buffer.from(match[1]);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

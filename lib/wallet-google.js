import crypto from 'node:crypto';
import fs from 'node:fs';
import { appBaseUrl, memberCheckInPayload, organizationName, sanitizeError } from './utils.js';

const GOOGLE_WALLET_API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_WALLET_SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const SAVE_URL_PREFIX = 'https://pay.google.com/gp/v/save/';

let tokenCache = null;

export class GoogleWalletError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'GoogleWalletError';
    this.status = status;
    this.details = details;
  }
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

export function signJwtRS256(claims, privateKey, header = {}) {
  const encodedHeader = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...header }));
  const encodedPayload = base64url(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

function serviceAccountSource() {
  if (process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON?.trim()) return 'json';
  if (process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_BASE64?.trim()) return 'base64';
  if (process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_PATH?.trim()) return 'path';
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) return 'path';
  return null;
}

export function readGoogleServiceAccount() {
  try {
    const rawBase64 = process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_BASE64?.trim();
    let rawJson = process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON?.trim();
    const jsonPath = process.env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON_PATH?.trim() || process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    if (!rawJson && rawBase64) rawJson = Buffer.from(rawBase64, 'base64').toString('utf8');
    if (!rawJson && jsonPath) rawJson = fs.readFileSync(jsonPath, 'utf8');
    if (!rawJson) return null;
    const account = JSON.parse(rawJson);
    if (account.private_key) account.private_key = account.private_key.replace(/\\n/g, '\n');
    return account;
  } catch {
    return null;
  }
}

export function googleWalletIssuerId() {
  return process.env.GOOGLE_WALLET_ISSUER_ID?.trim() || '';
}

export function googleWalletClassId() {
  const issuerId = googleWalletIssuerId();
  const supplied = process.env.GOOGLE_WALLET_CLASS_ID?.trim();
  if (supplied) return supplied;
  return issuerId ? `${issuerId}.og_points_attendance` : '';
}

export function googleObjectId(attendeeId) {
  const issuerId = googleWalletIssuerId();
  const safeAttendeeId = String(attendeeId).replace(/[^A-Za-z0-9_.-]/g, '_');
  return `${issuerId}.attendee_${safeAttendeeId}`;
}

export function googleWalletMissing() {
  const missing = [];
  if (!googleWalletIssuerId()) missing.push('GOOGLE_WALLET_ISSUER_ID');
  if (!serviceAccountSource()) missing.push('GOOGLE_WALLET_SERVICE_ACCOUNT_JSON');
  else {
    const account = readGoogleServiceAccount();
    if (!account?.client_email) missing.push('GOOGLE_WALLET_SERVICE_ACCOUNT_JSON.client_email');
    if (!account?.private_key) missing.push('GOOGLE_WALLET_SERVICE_ACCOUNT_JSON.private_key');
  }
  return [...new Set(missing)];
}

export function googleWalletConfigured() {
  return googleWalletMissing().length === 0;
}

export function googleWalletStatus() {
  return {
    configured: googleWalletConfigured(),
    missing: googleWalletMissing(),
    issuer_id: googleWalletIssuerId() || null,
    class_id: googleWalletClassId() || null,
    service_account_configured: Boolean(serviceAccountSource()),
    https_public_base_url: appBaseUrl().startsWith('https://'),
    program_logo_url: googleProgramLogoUrl(),
  };
}

function googleProgramLogoUrl() {
  return process.env.GOOGLE_WALLET_PROGRAM_LOGO_URL?.trim() || `${appBaseUrl()}/wallet/logo.png`;
}

function localized(value) {
  return { defaultValue: { language: 'en', value } };
}

export function buildGoogleLoyaltyClass() {
  const programName = organizationName();
  return {
    id: googleWalletClassId(),
    issuerName: programName,
    programName,
    programLogo: { sourceUri: { uri: googleProgramLogoUrl() }, contentDescription: localized(`${programName} logo`) },
    hexBackgroundColor: process.env.GOOGLE_WALLET_BACKGROUND_COLOR || '#14251F',
    reviewStatus: 'underReview',
    linksModuleData: { uris: [{ uri: appBaseUrl(), description: 'Attendance dashboard' }] },
  };
}

export function buildGoogleLoyaltyObject(attendee) {
  const memberNumber = String(attendee.member_number || attendee.memberNumber || attendee.id);
  const memberName = String(attendee.name || 'Attendee');
  const points = Number(attendee.points_balance ?? attendee.pointsBalance ?? 0);
  const attendanceCount = Number(attendee.attendance_count ?? attendee.attendanceCount ?? 0);
  const checkInPayload = memberCheckInPayload(memberNumber);
  return {
    id: googleObjectId(attendee.id || memberNumber),
    classId: googleWalletClassId(),
    state: 'ACTIVE',
    accountName: memberName,
    accountId: memberNumber,
    loyaltyPoints: { label: process.env.WALLET_POINTS_LABEL || 'Points', balance: { int: points } },
    barcode: { type: 'QR_CODE', value: checkInPayload, alternateText: memberNumber },
    textModulesData: [
      { id: 'attendance', header: 'Check-ins', body: String(attendanceCount) },
      { id: 'member_number', header: 'Member number', body: memberNumber },
      { id: 'point_rules', header: 'Points', body: process.env.WALLET_POINTS_RULES || 'Points are added for attendance. Scan your member QR at check-in.' },
    ],
    linksModuleData: { uris: [{ uri: `${appBaseUrl()}/#attendee/${attendee.id || ''}`, description: 'View attendance' }] },
  };
}

async function getGoogleAccessToken() {
  const account = readGoogleServiceAccount();
  if (!account?.client_email || !account?.private_key) throw new GoogleWalletError(503, 'Google Wallet service account is not configured');
  if (tokenCache && tokenCache.clientEmail === account.client_email && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.token;

  const issuedAt = Math.floor(Date.now() / 1000);
  const assertion = signJwtRS256({
    iss: account.client_email,
    scope: GOOGLE_WALLET_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  }, account.private_key);
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const responseBody = await response.json().catch(() => ({}));
  if (!response.ok || !responseBody.access_token) {
    throw new GoogleWalletError(response.status || 502, `Google OAuth failed: ${sanitizeError(responseBody.error_description || responseBody.error || response.statusText)}`);
  }
  tokenCache = {
    clientEmail: account.client_email,
    token: responseBody.access_token,
    expiresAt: Date.now() + Number(responseBody.expires_in || 3600) * 1000,
  };
  return tokenCache.token;
}

async function googleApi(method, apiPath, body = undefined) {
  const token = await getGoogleAccessToken();
  const response = await fetch(`${GOOGLE_WALLET_API}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let responseBody = null;
  try { responseBody = text ? JSON.parse(text) : null; } catch { responseBody = text.slice(0, 1000); }
  if (!response.ok) {
    const message = responseBody?.error?.message || responseBody?.error || responseBody || response.statusText || 'Google Wallet API error';
    throw new GoogleWalletError(response.status, sanitizeError(message, 500), responseBody);
  }
  return responseBody;
}

async function ensureGoogleLoyaltyClass() {
  const classId = googleWalletClassId();
  const encodedId = encodeURIComponent(classId);
  try {
    await googleApi('GET', `/loyaltyClass/${encodedId}`);
    return;
  } catch (error) {
    if (!(error instanceof GoogleWalletError) || error.status !== 404) throw error;
  }
  try {
    await googleApi('POST', '/loyaltyClass', buildGoogleLoyaltyClass());
  } catch (error) {
    if (error?.status === 409) return;
    throw error;
  }
}

function objectPatch(object) {
  return {
    accountName: object.accountName,
    accountId: object.accountId,
    loyaltyPoints: object.loyaltyPoints,
    barcode: object.barcode,
    textModulesData: object.textModulesData,
    linksModuleData: object.linksModuleData,
    state: object.state,
  };
}

async function upsertGoogleLoyaltyObject(attendee) {
  const object = buildGoogleLoyaltyObject(attendee);
  const encodedId = encodeURIComponent(object.id);
  try {
    await googleApi('GET', `/loyaltyObject/${encodedId}`);
    await googleApi('PATCH', `/loyaltyObject/${encodedId}`, objectPatch(object));
  } catch (error) {
    if (error instanceof GoogleWalletError && error.status === 404) {
      await googleApi('POST', '/loyaltyObject', object);
    } else {
      throw error;
    }
  }
  return object;
}

export function buildGoogleSaveJwt(attendeeOrObjectId) {
  const account = readGoogleServiceAccount();
  if (!account?.client_email || !account?.private_key) throw new GoogleWalletError(503, 'Google Wallet service account is not configured');
  const objectId = typeof attendeeOrObjectId === 'string' ? attendeeOrObjectId : googleObjectId(attendeeOrObjectId.id || attendeeOrObjectId.member_number);
  const origins = (process.env.GOOGLE_WALLET_ORIGINS || appBaseUrl())
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return signJwtRS256({
    aud: 'google',
    iss: account.client_email,
    iat: Math.floor(Date.now() / 1000),
    typ: 'savetowallet',
    origins,
    payload: { loyaltyObjects: [{ id: objectId }] },
  }, account.private_key);
}

export async function syncAttendeeGoogle(store, attendeeId) {
  if (!googleWalletConfigured()) return { provider: 'google', skipped: true, reason: 'not_configured', missing: googleWalletMissing() };
  const attendee = store.getAttendee(attendeeId);
  if (!attendee) throw new Error('Attendee not found');
  const objectId = googleObjectId(attendeeId);
  store.ensureWalletPass('google', attendeeId, objectId, attendee.member_number || attendeeId);
  try {
    await ensureGoogleLoyaltyClass();
    const object = await upsertGoogleLoyaltyObject(attendee);
    store.markWalletSynced('google', attendeeId, { provider_object_id: object.id, serial_number: attendee.member_number || attendeeId });
    return { provider: 'google', synced: true, object_id: object.id, class_id: object.classId };
  } catch (error) {
    store.markWalletFailed('google', attendeeId, error);
    throw error;
  }
}

export async function renderGoogleAddToWallet(store, attendeeId) {
  if (!googleWalletConfigured()) {
    throw Object.assign(new Error('Google Wallet is not configured'), { status: 503, code: 'WALLET_NOT_CONFIGURED', missing: googleWalletMissing() });
  }
  await syncAttendeeGoogle(store, attendeeId);
  const objectId = googleObjectId(attendeeId);
  return { url: `${SAVE_URL_PREFIX}${buildGoogleSaveJwt(objectId)}`, objectId, object_id: objectId, classId: googleWalletClassId(), class_id: googleWalletClassId() };
}

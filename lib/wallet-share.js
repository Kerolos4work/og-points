import crypto from 'node:crypto';
import { appBaseUrl, safeEqual } from './utils.js';
import { secretKey } from './secrets.js';

export function walletShareToken(attendeeId) {
  return crypto.createHmac('sha256', secretKey()).update(`wallet-share:${attendeeId}`).digest('base64url');
}

export function verifyWalletShareToken(attendeeId, token) {
  if (!token || typeof token !== 'string') return false;
  return safeEqual(token, walletShareToken(attendeeId));
}

export function walletShareUrl(attendeeId, origin = appBaseUrl()) {
  const base = String(origin || appBaseUrl()).replace(/\/+$/, '');
  return `${base}/wallet/${encodeURIComponent(attendeeId)}?token=${encodeURIComponent(walletShareToken(attendeeId))}`;
}

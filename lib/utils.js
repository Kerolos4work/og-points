import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, code = 'ERROR', details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function id() {
  return crypto.randomUUID();
}

export function trimString(value, name, { required = false, max = 500 } = {}) {
  if (value == null) {
    if (required) throw new HttpError(400, `${name} is required`, 'VALIDATION');
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `${name} must be a string`, 'VALIDATION');
  const result = value.trim();
  if (required && !result) throw new HttpError(400, `${name} is required`, 'VALIDATION');
  if (result.length > max) throw new HttpError(400, `${name} must be ${max} characters or fewer`, 'VALIDATION');
  return result;
}

export function optionalString(value, name, max = 500) {
  const result = trimString(value, name, { max });
  return result || null;
}

export function parseInteger(value, name, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, defaultValue } = {}) {
  if (value == null || value === '') {
    if (defaultValue !== undefined) return defaultValue;
    throw new HttpError(400, `${name} is required`, 'VALIDATION');
  }
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${name} must be an integer between ${min} and ${max}`, 'VALIDATION');
  }
  return number;
}

export function isValidEmail(value) {
  return !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function normalizeMemberNumber(value) {
  return String(value || '').trim().replace(/^OGPOINTS:MEMBER:/i, '').trim();
}

export function memberCheckInPayload(memberNumber) {
  return `OGPOINTS:MEMBER:${memberNumber}`;
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function csvEscape(value) {
  if (value == null) return '';
  let text = String(value);
  // Prevent spreadsheet formula execution when exported CSV is opened in Excel/LibreOffice.
  const formulaLeading = /^[=+\-@\t\r]/.test(text);
  const plainNegativeNumber = /^-\d+(\.\d+)?$/.test(text);
  if (formulaLeading && !plainNegativeNumber) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function csvDocument(headers, rows) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) lines.push(headers.map((header) => csvEscape(row[header])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function sanitizeError(error, max = 500) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(private_key|authenticationToken|authentication_token|token|password|secret)["'\s:=]+[^\s,"'}]+/gi, '$1=[redacted]')
    .slice(0, max);
}

export function appBaseUrl() {
  const fallback = `http://localhost:${process.env.PORT || 4173}`;
  return (process.env.PUBLIC_BASE_URL || fallback).replace(/\/+$/, '');
}

export function organizationName() {
  return (process.env.ORGANIZATION_NAME || 'OG Points').trim().slice(0, 120) || 'OG Points';
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function dataDir() {
  return process.env.DATA_DIR || 'data';
}

export function secretKey() {
  const supplied = process.env.WALLET_TOKEN_SECRET?.trim();
  if (supplied) return crypto.createHash('sha256').update(supplied).digest();

  const directory = path.resolve(dataDir());
  const keyPath = path.join(directory, '.wallet-secret.key');
  fs.mkdirSync(directory, { recursive: true });
  try {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    if (existing) return Buffer.from(existing, 'hex');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const generated = crypto.randomBytes(32);
  // Open a newly created secret exclusively; never overwrite another process's key.
  try {
    fs.writeFileSync(keyPath, generated.toString('hex'), { mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(keyPath, 0o600); } catch { /* Windows permissions differ. */ }
  } catch (error) {
    if (error?.code === 'EEXIST') return secretKey();
    throw error;
  }
  return generated;
}

export function encryptSecret(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecret(value) {
  const [version, iv64, tag64, encrypted64] = String(value || '').split('.');
  if (version !== 'v1' || !iv64 || !tag64 || encrypted64 == null) throw new Error('Invalid encrypted secret');
  const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv64, 'base64'));
  decipher.setAuthTag(Buffer.from(tag64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted64, 'base64')), decipher.final()]).toString('utf8');
}

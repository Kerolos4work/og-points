import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyWalletShareToken, walletShareToken, walletShareUrl } from '../lib/wallet-share.js';

test('personal add-to-wallet QR links are tokenized, stable, tamper-proof, and shareable', () => {
  const attendeeId='attendee-123'; const token=walletShareToken(attendeeId); assert.ok(token.length >= 32); assert.equal(token,walletShareToken(attendeeId)); assert.ok(verifyWalletShareToken(attendeeId,token)); assert.equal(verifyWalletShareToken(attendeeId,`${token}x`),false); assert.equal(verifyWalletShareToken(attendeeId,''),false); assert.equal(verifyWalletShareToken('attendee-124',token),false); assert.equal(token.includes('admin'),false);
  const url=walletShareUrl(attendeeId,'http://127.0.0.1:4173/'); const parsed=new URL(url); assert.equal(parsed.origin,'http://127.0.0.1:4173'); assert.equal(parsed.pathname,'/wallet/attendee-123'); assert.equal(parsed.searchParams.get('token'),token); assert.notEqual(url,walletShareUrl('attendee-124','http://127.0.0.1:4173')); assert.ok(url.length < 1800);
});

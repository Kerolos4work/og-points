import test from 'node:test';
import assert from 'node:assert/strict';
import forge from 'node-forge';
import { createDatabase } from '../lib/db.js';
import { createStore } from '../lib/store.js';
import { renderApplePass } from '../lib/wallet-apple.js';

function selfSignedCertificate() {
  const keys=forge.pki.rsa.generateKeyPair(2048); const cert=forge.pki.createCertificate(); cert.publicKey=keys.publicKey; cert.serialNumber='01'; cert.validity.notBefore=new Date(Date.now()-60_000); cert.validity.notAfter=new Date(Date.now()+86_400_000); const attributes=[{name:'commonName',value:'OG Points Test'}]; cert.setSubject(attributes); cert.setIssuer(attributes); cert.sign(keys.privateKey); return {certificate:forge.pki.certificateToPem(cert),privateKey:forge.pki.privateKeyToPem(keys.privateKey)}; }

test('renderApplePass creates a signed non-empty .pkpass bundle when test certificates are supplied', async () => {
  const previous={APPLE_TEAM_ID:process.env.APPLE_TEAM_ID,APPLE_PASS_TYPE_IDENTIFIER:process.env.APPLE_PASS_TYPE_IDENTIFIER,APPLE_PASS_SIGNING_CERT:process.env.APPLE_PASS_SIGNING_CERT,APPLE_PASS_SIGNING_KEY:process.env.APPLE_PASS_SIGNING_KEY,APPLE_WWDR_CERT:process.env.APPLE_WWDR_CERT,APPLE_PASS_SIGNING_KEY_PASSWORD:process.env.APPLE_PASS_SIGNING_KEY_PASSWORD,PUBLIC_BASE_URL:process.env.PUBLIC_BASE_URL}; const {certificate,privateKey}=selfSignedCertificate(); process.env.APPLE_TEAM_ID='TEAM123456'; process.env.APPLE_PASS_TYPE_IDENTIFIER='pass.com.example.og-points'; process.env.APPLE_PASS_SIGNING_CERT=certificate; process.env.APPLE_PASS_SIGNING_KEY=privateKey; process.env.APPLE_WWDR_CERT=certificate; delete process.env.APPLE_PASS_SIGNING_KEY_PASSWORD; process.env.PUBLIC_BASE_URL='http://localhost:4173';
  try { const store=createStore(createDatabase(':memory:')); const attendee=store.createAttendee({name:'Ada Lovelace',memberNumber:'M-0001'}); const output=await renderApplePass(store,attendee.id); assert.ok(Buffer.isBuffer(output)); assert.ok(output.length>1000); assert.equal(output.subarray(0,2).toString('ascii'),'PK'); assert.equal(store.getWalletPass('apple',attendee.id).serial_number,`OGPOINTS-${attendee.id}`); } finally { for (const [key,value] of Object.entries(previous)) { if (value===undefined) delete process.env[key]; else process.env[key]=value; } }
});

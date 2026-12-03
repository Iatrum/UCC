import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

// Run with node --no-experimental-require-module to match Vercel.
assert.equal(process.features.require_module, false);
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from(JSON.stringify({
  project_id: 'demo-ucc-task1108',
  client_email: 'fake@demo-ucc-task1108.iam.gserviceaccount.com',
  private_key: privateKey.replace(/\n/g, '\\n'),
})).toString('base64');
process.env.FIREBASE_STORAGE_BUCKET = 'demo-ucc-task1108.appspot.com';

const { getAdminStorageBucket } = await import('../../lib/firebase-admin.ts');
assert.equal(getAdminStorageBucket().name, 'demo-ucc-task1108.appspot.com');
console.log('Firebase Storage initializes with synchronous require(ESM) disabled.');

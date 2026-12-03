import { getApps, initializeApp, cert, type App, type ServiceAccount } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';

function buildCredential() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    try {
      const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
      const account: ServiceAccount & { private_key?: string } = JSON.parse(json);
      if (typeof account.private_key === 'string') {
        account.private_key = account.private_key.replace(/\\n/g, '\n');
      }
      if (typeof account.privateKey === 'string') {
        account.privateKey = account.privateKey.replace(/\\n/g, '\n');
      }
      return cert(account);
    } catch (error) {
      if (!projectId || !clientEmail || !privateKey) throw error;
      // A complete split credential is the existing fallback for combined JSON.
    }
  }

  if (projectId || clientEmail || privateKey) {
    return cert({ projectId, clientEmail, privateKey });
  }

  return undefined;
}

function getAdminApp(): App {
  return getApps()[0] ?? initializeAdminApp();
}

function initializeAdminApp(): App {
  let credential;
  try {
    credential = buildCredential();
  } catch {
    // Parser errors and SDK credential errors can include parts of the input.
    throw Object.assign(new Error('Firebase service account is invalid.'), { code: 'app/invalid-credential' });
  }
  return credential ? initializeApp({ credential }) : initializeApp();
}

export async function getAdminFirestore() {
  const { getFirestore } = await import('firebase-admin/firestore');
  return getFirestore(getAdminApp());
}

export function getAdminStorageBucket() {
  const bucketName = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  if (!bucketName) {
    throw new Error('Firebase storage bucket is not configured');
  }
  // Keep this path on the App and Storage entry points. Auth eagerly loads jwks-rsa.
  return getStorage(getAdminApp()).bucket(bucketName);
}

import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';

mock.module('@/lib/env', () => ({
  env: {
    MEDPLUM_BASE_URL: 'http://127.0.0.1:8113',
    NEXT_PUBLIC_MEDPLUM_BASE_URL: 'http://127.0.0.1:8113',
    NEXT_PUBLIC_BASE_DOMAIN: 'ucc.invalid',
  },
}));
const { GET } = await import('../../app/api/health/deep/route');

const keys = ['FIREBASE_STORAGE_BUCKET', 'NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET', 'FIREBASE_SERVICE_ACCOUNT'] as const;
const previous = keys.map((key) => process.env[key]);

beforeEach(() => {
  for (const key of keys) delete process.env[key];
  spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
});

afterEach(() => {
  for (const [index, key] of keys.entries()) {
    const value = previous[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mock.restore();
});

test('deep health stays healthy when Firebase Storage is unconfigured', async () => {
  // An unused Firebase credential must not initialize the SDK.
  process.env.FIREBASE_SERVICE_ACCOUNT = '{ invalid fake credential';
  const response = await GET();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    status: 'ok', checks: { firebase_storage: 'unconfigured', medplum_connectivity: 'ok' },
  });
});

test('deep health reports configured Storage init failure without exposing credentials', async () => {
  process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = 'demo-ucc-task1108.appspot.com';
  const fakeSecret = '{ invalid fake credential';
  process.env.FIREBASE_SERVICE_ACCOUNT = fakeSecret;
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const response = await GET();
  expect(response.status).toBe(503);
  const body = await response.json();
  expect(body).toMatchObject({
    status: 'degraded', checks: { firebase_storage: 'failed', medplum_connectivity: 'ok' },
  });
  expect(JSON.stringify(body)).not.toContain(fakeSecret);
  expect(warn).toHaveBeenCalledWith('[GET /api/health/deep] Firebase Storage initialization failed', {
    name: 'Error', code: 'app/invalid-credential', message: 'Firebase service account is invalid.',
  });
});

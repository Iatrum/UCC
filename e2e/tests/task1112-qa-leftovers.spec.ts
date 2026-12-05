import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { MEDPLUM } from '../lib/env';

test.use({ trace: 'off' });
test.beforeEach(({ baseURL }) => {
  expect(baseURL).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
  expect(new URL(MEDPLUM).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):8113$/);
});

async function createFakePatient(request: APIRequestContext) {
  const suffix = randomUUID().slice(0, 8);
  const fullName = `Task 1112 Fake ${suffix}`;
  const nric = `FAKE-1112-${suffix}`;
  const response = await request.post('/api/patients', {
    data: { fullName, nric, dateOfBirth: '1990-01-01', gender: 'female', phone: '0100000000' },
  });
  expect(response.status()).toBe(200);
  const { patientId } = await response.json() as { patientId: string };
  return { patientId, fullName, nric };
}

async function signFakeConsultation(request: APIRequestContext, patientId: string) {
  const response = await request.post('/api/consultations', {
    data: { patientId, chiefComplaint: 'Fake QA visit', diagnosis: 'Fake QA diagnosis' },
  });
  expect(response.status()).toBe(200);
  return (await response.json() as { consultationId: string }).consultationId;
}

async function goToBillingTab(page: Page) {
  const billable = page.waitForResponse(response => new URL(response.url()).pathname === '/api/orders/billable', { timeout: 120_000 });
  await page.goto('/dashboard');
  await page.getByRole('tab', { name: 'Billing', exact: true }).click();
  expect((await billable).status()).toBe(200);
}

test('archived unbilled visit disappears from dashboard billing and Orders after reload', async ({ page, request }) => {
  const { patientId, fullName } = await createFakePatient(request);
  const archiveUrl = `/api/patients?patientId=${patientId}`;
  let archived = false;
  try {
    expect((await request.post('/api/queue', { data: { patientId } })).status()).toBe(200);
    await signFakeConsultation(request, patientId);
    expect((await request.patch('/api/queue', { data: { patientId, status: 'meds_and_bills' } })).status()).toBe(200);

    const row = page.getByRole('row').filter({ hasText: fullName });
    await goToBillingTab(page);
    await expect(row.getByText('Ready to bill').filter({ visible: true })).toBeVisible();
    await page.goto('/orders');
    await expect(row.getByText('Ready to bill').filter({ visible: true })).toBeVisible();

    expect((await request.delete(archiveUrl)).status()).toBe(200);
    archived = true;
    // Fail the client refresh to exercise /orders' server-rendered fallback on its own.
    const refresh = '**/api/orders/billable';
    const failRefresh = (route: import('@playwright/test').Route) => route.fulfill({ status: 503 });
    await page.route(refresh, failRefresh);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Billing & Documents' })).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.unroute(refresh, failRefresh);

    await goToBillingTab(page);
    await expect(row).toHaveCount(0);
    const reloaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/orders/billable', { timeout: 120_000 });
    await page.goto('/orders');
    expect((await reloaded).status()).toBe(200);
    await expect(row).toHaveCount(0);
  } finally {
    if (!archived) expect((await request.delete(archiveUrl)).status()).toBe(200);
  }
});

test('signed MC viewer fills patient identity and Treatment presents the signed-document conflict', async ({ page, request }) => {
  const { patientId, fullName, nric } = await createFakePatient(request);
  try {
    const consultationId = await signFakeConsultation(request, patientId);
    const template = await request.get('/api/document-templates?type=mc');
    expect(template.status()).toBe(200);
    expect((await template.json()).html).toContain('{{patientName}}');

    // Use the composer's current-screen draft mode so this test needs no Firebase credentials.
    await page.route('**/api/consultations/plan**', route => route.fulfill({
      json: { success: true, persistenceAvailable: false, plan: { entries: [], summary: {} } },
    }));
    await page.goto(`/patients/${patientId}`);
    const treatmentTab = page.getByRole('tab', { name: 'Treatment', exact: true });
    const search = page.getByRole('textbox', { name: 'Search treatment catalog' });
    const sign = page.getByRole('button', { name: 'Sign', exact: true });
    await treatmentTab.click();
    await search.fill('medical certificate');
    await page.getByRole('button', { name: /MEDICAL CERTIFICATE.*RM/i }).first().click();
    await page.getByRole('button', { name: /^Document MEDICAL CERTIFICATE/i }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByPlaceholder('Dr. ...').fill('Dr Fake QA');
    await dialog.getByRole('button', { name: 'Complete document' }).click();

    const signed = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/orders' && response.request().method() === 'POST');
    await sign.click();
    expect((await signed).status()).toBe(200);
    await expect(page.getByText('Treatment Signed', { exact: true })).toBeVisible();

    await page.getByRole('tab', { name: 'Documents', exact: true }).click();
    await page.getByRole('button', { name: /^Medical Certificate \(MC\)/ }).click();
    const preview = page.frameLocator('iframe[title="Document preview"]');
    await expect(preview.getByText(fullName, { exact: true })).toBeVisible();
    await expect(preview.getByText(nric, { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    // Exercise the real guard with a replacement attempt. Replay its HTTP response for the
    // Treatment POST since the normal append path preserves the signed MC it has just read.
    const conflict = await request.patch('/api/orders', { data: { consultationId, procedures: [] } });
    expect(conflict.status()).toBe(409);
    await page.route('**/api/orders', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({ response: conflict });
    });
    await page.getByRole('tab', { name: 'Consultation History', exact: true }).click();
    await treatmentTab.click();
    await search.fill('wound dressing');
    await page.getByRole('button', { name: /WOUND DRESSING.*RM/i }).first().click();
    await sign.click();

    await expect(page.getByText('Signed documents are locked', { exact: true })).toBeVisible();
    await expect(page.getByText('Signed documents cannot be edited or deleted. Void the document and issue a new one.', { exact: true })).toBeVisible();
    await expect(sign).toBeEnabled();
  } finally {
    expect((await request.delete(`/api/patients?patientId=${patientId}`)).status()).toBe(200);
  }
});

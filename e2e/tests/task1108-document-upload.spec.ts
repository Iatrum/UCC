import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { loginClinicContext } from '../lib/clinic-login';

function tinyPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 4\n0000000000 65535 f \n' + offsets.join('');
  pdf += 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf, 'ascii');
}

test('fake patient PDF upload appears in the documents list', async ({ request, baseURL }) => {
  const target = new URL(baseURL ?? '');
  expect(target.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(target.hostname),
    'This upload test requires a loopback dev app using local dev Medplum').toBe(true);

  const readiness = await request.get('/api/health/deep');
  const { checks } = await readiness.json();
  test.skip(checks?.firebase_storage === 'unconfigured', 'Firebase Storage is unconfigured in the local dev app');
  expect(checks?.firebase_storage, 'Configured Firebase Storage must initialize').toBe('ok');

  let password = process.env.UCC_PASSWORD;
  if (!password) {
    try {
      password = readFileSync(new URL('../.secrets/pw', import.meta.url), 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  expect(Boolean(password), 'Local clinic test password required').toBe(true);
  const login = await loginClinicContext(request, { email: process.env.UCC_USER || 'doctor@ucc.local', password: password! });
  expect(login.status(), 'Clinic login').toBe(200);

  const suffix = randomUUID();
  const registration = await request.post('/api/patients', {
    data: { fullName: 'E2E Fake 1108 ' + suffix, nric: 'FAKE-1108-' + suffix, dateOfBirth: '1990-01-01', gender: 'female' },
  });
  expect(registration.status(), 'Register fake patient').toBe(200);
  const { patientId } = await registration.json();
  expect(Boolean(patientId), 'Registration returned a patient ID').toBe(true);

  const title = 'fake-1108.pdf';
  let documentId: string | undefined;
  try {
    const upload = await request.post('/api/documents', {
      headers: { origin: target.origin },
      multipart: { patientId, files: { name: title, mimeType: 'application/pdf', buffer: tinyPdf() } },
    });
    expect(upload.status(), 'Upload fake PDF').toBe(200);
    const uploaded = await upload.json();
    documentId = uploaded.documents?.[0]?.id;
    expect(Boolean(documentId), 'Upload returned a document ID').toBe(true);

    const list = await request.get('/api/documents', { params: { patientId } });
    expect(list.status(), 'List patient documents').toBe(200);
    const { documents } = await list.json();
    expect(documents.some((doc: { id: string; title: string; contentType: string }) =>
      doc.id === documentId && doc.title === title && doc.contentType === 'application/pdf'),
    'The list includes the uploaded PDF').toBe(true);
  } finally {
    try {
      if (documentId) {
        const deleted = await request.delete('/api/documents', { data: { id: documentId } });
        expect.soft(deleted.status(), 'Delete fake document').toBe(200);
      }
    } finally {
      const archived = await request.delete('/api/patients', { params: { patientId } });
      expect.soft(archived.status(), 'Archive fake patient').toBe(200);
    }
  }
});

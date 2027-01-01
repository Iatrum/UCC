import { withRegistrationTag } from './patient-registration';
import { assertPatientInClinic, assertEncounterInClinic, makeClinicStamper } from './write-containment';
import { ForbiddenError } from '@/lib/server/route-helpers';
import { assertTimeChitMutationAllowed } from './time-chit-guard';
import { isTimeChitProcedure } from '@/lib/time-chit';
import { orderProcedureStatus } from '@/lib/fhir/order-procedure-status';
import { isSignedDocumentNote, signedDocumentMutationError, SIGNED_DOCUMENT_LOCKED } from '@/lib/clinical-documents';
import { auditSignedDocument } from './signed-document-audit';
import { ConflictError, NotFoundError } from '@/lib/server/route-helpers';
import { getActiveTriageEncounter, updateQueueStatusForPatient } from './triage-service';
import { investigationBillItems } from './investigation-billing';
/**
 * Consultation Service - Medplum as Source of Truth
 * 
 * This service treats Medplum FHIR server as the primary database.
 * All consultations are saved to and retrieved from Medplum.
 */

import { MedplumClient } from '@medplum/core';
import { getAdminMedplum } from '@/lib/server/medplum-admin';
import type { 
  Patient as FHIRPatient,
  Encounter,
  Condition,
  Observation,
  Procedure,
  MedicationRequest,
} from '@medplum/fhirtypes';
import { getClinicalCatalogItems, type ClinicalCatalogItem } from './catalog-service';
import { findMedicationByName } from './terminologies/medications';
import { validateFhirResource, logValidation } from './validation';
import { createProvenanceForResource } from './provenance-service';
import { formatMedicationNameWithStrength } from '@/lib/prescriptions';
import {
  CLINIC_IDENTIFIER_SYSTEM,
  assignPatientToClinicTenant,
  getClinicIdentifierValue,
  resolveClinicTenant,
  resourceMatchesClinicTenant,
  withClinicIdentifier,
} from './clinic-tenancy';

// Local types that match your app's interface
type OrderCategory = 'items' | 'services' | 'packages' | 'documents';

export interface ConsultationData {
  patientId: string;
  chiefComplaint: string;
  diagnosis: string;
  billingItems?: import("@/lib/models").ProcedureRecord[];
  procedures?: Array<{ name: string; price?: number; quantity?: number; orderIndex?: number; category?: OrderCategory; notes?: string; procedureId?: string; signEntryId?: string; codingSystem?: string; codingCode?: string; codingDisplay?: string }>;
  notes?: string;
  progressNote?: string;
  prescriptions?: Array<{
    medication: { id: string; name: string };
    frequency: string;
    duration: string;
    quantity?: number;
    orderIndex?: number;
    category?: OrderCategory;
    price?: number;
    strength?: string;
  }>;
  date?: Date;
  practitionerId?: string; // FHIR Practitioner ID
  organizationId?: string; // FHIR Organization ID
  /** Task 712: client-generated key for one Sign attempt; a retry/double submit with the same key reuses the Encounter. */
  idempotencyKey?: string;
}

/** Task 712: Encounter identifier system holding `<clinicId>:<idempotencyKey>` (no `|`: it is the FHIR token separator). */
export const SIGN_KEY_SYSTEM = 'https://ucc.emr/consultation-sign-key';
export const SIGN_KEY_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

// Serialises same-key saves inside this server process so a double click cannot interleave child creation.
const signLocks = new Map<string, Promise<unknown>>();
export async function withSignLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = signLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  signLocks.set(key, tail);
  try { return await run; } finally { if (signLocks.get(key) === tail) signLocks.delete(key); }
}

export interface SavedConsultation extends ConsultationData {
  id: string; // Encounter ID
  patientName?: string;
  createdAt: Date;
  checkInComplaint?: string;
}

const SIGN_ENTRY_IDENTIFIER_SYSTEM = 'https://ucc.emr/order/sign-entry';
const ORDER_PRICE_EXTENSION_URL = 'https://ucc.emr/order/unit-price';
const ORDER_QUANTITY_EXTENSION_URL = 'https://ucc.emr/order/quantity';
const ORDER_CATEGORY_EXTENSION_URL = 'https://ucc.emr/order/category';
const ORDER_INDEX_EXTENSION_URL = 'https://ucc.emr/order/index';

function conditionCategory() {
  return [
    {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/condition-category',
          code: 'encounter-diagnosis',
          display: 'Encounter Diagnosis',
        },
      ],
    },
  ];
}

async function findDiagnosisCatalogItem(
  medplum: MedplumClient,
  clinicId: string | undefined,
  diagnosis: string
): Promise<ClinicalCatalogItem | null> {
  if (!clinicId) return null;
  const searchText = diagnosis.trim().toLowerCase();
  if (!searchText) return null;

  const items = await getClinicalCatalogItems(medplum, clinicId, 'diagnosis');
  return (
    items.find((item) => item.active && item.name.toLowerCase() === searchText) ||
    items.find((item) => item.active && (item.display || '').toLowerCase() === searchText) ||
    items.find((item) => item.active && item.code?.toLowerCase() === searchText) ||
    null
  );
}

function diagnosisCodeableConcept(diagnosis: string, catalogItem: ClinicalCatalogItem | null) {
  const code: any = { text: diagnosis };
  if (catalogItem?.code) {
    code.coding = [
      {
        system: catalogItem.system || 'http://hl7.org/fhir/sid/icd-10',
        code: catalogItem.code,
        display: catalogItem.display || catalogItem.name,
      },
    ];
  }
  return code;
}

function matchesClinic(
  resource: {
    identifier?: { system?: string; value?: string }[];
    serviceProvider?: { reference?: string };
    managingOrganization?: { reference?: string };
  },
  clinicId?: string | null
): boolean {
  return resourceMatchesClinicTenant(resource, clinicId);
}

/**
 * Like matchesClinic, but throws on mismatch.
 * Use on write paths where a mismatch is a security violation.
 */
function assertMatchesClinic(
  resource: Parameters<typeof matchesClinic>[0],
  clinicId: string,
  resourceLabel = 'resource'
): void {
  if (!matchesClinic(resource, clinicId)) {
    throw new NotFoundError(`${resourceLabel} not found.`);
  }
}

function withClinicIdentifiers<T extends { [key: string]: any }>(resource: T, clinicId?: string): T {
  return withClinicIdentifier(resource, clinicId);
}

function withServiceProvider<T extends { [key: string]: any }>(
  resource: T,
  organizationReference?: string
): T {
  if (!organizationReference) return resource;
  return {
    ...resource,
    serviceProvider: { reference: organizationReference },
  };
}

function orderExtensions(item: { price?: number; quantity?: number; orderIndex?: number; category?: OrderCategory }) {
  const extensions = [];
  if (Number.isFinite(item.price)) {
    extensions.push({ url: ORDER_PRICE_EXTENSION_URL, valueDecimal: Number(item.price) });
  }
  if (Number.isFinite(item.quantity)) {
    extensions.push({ url: ORDER_QUANTITY_EXTENSION_URL, valueDecimal: Number(item.quantity) });
  }
  if (Number.isInteger(item.orderIndex) && Number(item.orderIndex) >= 0) {
    extensions.push({ url: ORDER_INDEX_EXTENSION_URL, valueInteger: Number(item.orderIndex) });
  }
  if (item.category) {
    extensions.push({ url: ORDER_CATEGORY_EXTENSION_URL, valueString: item.category });
  }
  return extensions.length > 0 ? extensions : undefined;
}

function decimalExtensionValue(resource: { extension?: { url?: string; valueDecimal?: number }[] }, url: string): number | undefined {
  const value = resource.extension?.find((extension) => extension.url === url)?.valueDecimal;
  return Number.isFinite(value) ? Number(value) : undefined;
}

function integerExtensionValue(resource: { extension?: { url?: string; valueInteger?: number }[] }, url: string): number | undefined {
  const value = resource.extension?.find((extension) => extension.url === url)?.valueInteger;
  return Number.isInteger(value) ? Number(value) : undefined;
}

function orderCategoryExtensionValue(resource: { extension?: { url?: string; valueString?: string }[] }): OrderCategory | undefined {
  const value = resource.extension?.find((extension) => extension.url === ORDER_CATEGORY_EXTENSION_URL)?.valueString;
  return value === 'items' || value === 'services' || value === 'packages' || value === 'documents'
    ? value
    : undefined;
}

async function validateAndCreate(medplum: MedplumClient, resource: any) {
  const validation = validateFhirResource(resource);
  logValidation(resource.resourceType, validation);
  if (!validation.valid) {
    throw new Error(`Invalid ${resource.resourceType}: ${validation.errors.join(', ')}`);
  }
  return medplum.createResource(resource);
}

/**
 * Swap a visit's recorded orders for new ones without ever leaving the visit with neither.
 * If any create fails, the ones already created are removed and the old orders stay untouched.
 * If deleting an old order fails, the error surfaces and the next save clears the leftovers.
 */
async function replaceResources(
  medplum: MedplumClient,
  previous: { resourceType: string; id?: string }[],
  replacements: any[]
): Promise<any[]> {
  const created: any[] = [];
  try {
    for (const resource of replacements) created.push(await validateAndCreate(medplum, resource));
  } catch (error) {
    const undone = await Promise.allSettled(
      created.map((resource) => medplum.deleteResource(resource.resourceType, resource.id))
    );
    if (undone.some((result) => result.status === 'rejected')) {
      console.error('[consultations] Could not undo every new order after a failed update');
    }
    throw error;
  }
  await Promise.all(previous.map((resource) => medplum.deleteResource(resource.resourceType as any, resource.id!)));
  return created;
}

/**
 * Find or create a FHIR Patient by Firebase patient ID
 */
async function getOrCreatePatient(
  medplum: MedplumClient,
  patientData: {
    id: string; // Firebase patient ID
    name: string;
    ic?: string;
    dob?: Date;
    gender?: string;
    phone?: string;
    address?: string;
  },
  clinicId?: string
): Promise<FHIRPatient> {
  let patient: FHIRPatient | undefined;
  const clinicTenant = await resolveClinicTenant(medplum, clinicId);

  // The app now passes the real FHIR Patient id in most clinical flows.
  // Prefer that exact resource before falling back to legacy identifier lookups.
  try {
    patient = await medplum.readResource('Patient', patientData.id);
  } catch {
    patient = undefined;
  }

  // Try to find existing patient by legacy Firebase ID
  if (!patient) {
    patient = await medplum.searchOne('Patient', {
      identifier: `firebase|${patientData.id}`,
    });
  }

  // If not found and we have IC, try searching by IC
  if (!patient && patientData.ic) {
    patient =
      (await medplum.searchOne('Patient', {
        identifier: `nric|${patientData.ic}`,
      })) ||
      (await medplum.searchOne('Patient', {
        identifier: `ic|${patientData.ic}`,
      })) ||
      undefined;
  }

  // Create new patient if not found
  if (!patient) {
    const patientResource: FHIRPatient = withRegistrationTag(withClinicIdentifier({
      resourceType: 'Patient',
      identifier: [
        { system: 'firebase', value: patientData.id },
        ...(patientData.ic ? [{ system: 'ic', value: patientData.ic }] : []),
      ],
      name: [
        {
          text: (patientData as any).name || (patientData as any).fullName,
          family: ((patientData as any).name || (patientData as any).fullName)?.split(' ').pop(),
          given: ((patientData as any).name || (patientData as any).fullName)?.split(' ').slice(0, -1),
        },
      ],
      birthDate: (patientData as any).dob?.toISOString?.().split('T')[0] || (patientData as any).dateOfBirth,
      gender: (patientData.gender?.toLowerCase() as 'male' | 'female' | 'other') || 'unknown',
      telecom: patientData.phone ? [{ system: 'phone', value: patientData.phone }] : undefined,
      address: patientData.address ? [{ text: patientData.address }] : undefined,
      managingOrganization: clinicTenant ? { reference: clinicTenant.organizationReference } : undefined,
    }, clinicId));
    patient = await medplum.createResource(patientResource);
    await assignPatientToClinicTenant(medplum, patient as FHIRPatient, clinicTenant);
    console.log(`✅ Created FHIR Patient: ${patient.id}`);
  } else if (clinicTenant && !matchesClinic(patient as any, clinicId)) {
    // Patient exists but not linked to this clinic -> deny
    throw new ForbiddenError('Patient unavailable in current clinic');
  } else if (clinicTenant) {
    await assertPatientInClinic(medplum, clinicId, patient.id);
    // Ensure existing patient carries the clinic identifier and Organization tenant,
    // even if it previously matched only via a legacy managingOrganization/account reference.
    const needsTenant = getClinicIdentifierValue(patient as any) !== clinicId;
    if (needsTenant) {
      patient = await medplum.updateResource({
        ...withClinicIdentifier(patient as FHIRPatient, clinicId),
        managingOrganization: clinicTenant ? { reference: clinicTenant.organizationReference } : undefined,
      } as any);
      await assignPatientToClinicTenant(medplum, patient as FHIRPatient, clinicTenant);
    }
  }

  return patient!;
}

/**
 * Save a consultation directly to Medplum (source of truth)
 * Returns the Encounter ID which acts as the consultation ID
 */
type SavePatientData = {
  id: string;
  name: string;
  ic?: string;
  dob?: Date;
  gender?: string;
  phone?: string;
  address?: string;
};

export async function saveConsultationToMedplum(
  consultation: ConsultationData,
  patientData: SavePatientData,
  clinicId: string | undefined,
  medplum: MedplumClient
): Promise<string> {
  const key = consultation.idempotencyKey;
  if (!key) return saveConsultationOnce(consultation, patientData, clinicId, medplum);
  if (!SIGN_KEY_PATTERN.test(key)) throw new Error('Invalid idempotencyKey');
  return withSignLock(`${clinicId}|${key}`, () => saveConsultationOnce(consultation, patientData, clinicId, medplum));
}

async function saveConsultationOnce(
  consultation: ConsultationData,
  patientData: SavePatientData,
  clinicId: string | undefined,
  medplum: MedplumClient
): Promise<string> {
  const client = medplum;
  // Require clinic context before the legacy find-or-create patient flow.
  await makeClinicStamper(client, clinicId);

  console.log(`💾 Saving consultation to Medplum (source of truth)...`);

  await assertTimeChitMutationAllowed(consultation.procedures || [], [], clinicId);

  // 1. Verify patient exists in Medplum
  const clinicTenant = await resolveClinicTenant(client, clinicId);
  if ((consultation.procedures || []).some(isTimeChitProcedure) && !clinicTenant) throw new Error("Clinic tenancy unavailable for Time Chit.");
  const patient = await getOrCreatePatient(client, patientData, clinicId);
  const patientReference = `Patient/${patient.id}`;

  // 2. Create Encounter (this is the consultation)
  const encounterDate = consultation.date?.toISOString() || new Date().toISOString();
  // Task 712: with an idempotency key, a retry/double submit finds the Encounter the first attempt created
  // (conditional create makes that atomic) and only fills in children that are still missing.
  const signKey = consultation.idempotencyKey ? `${clinicId}:${consultation.idempotencyKey}` : undefined;
  const signKeyQuery = signKey ? `identifier=${SIGN_KEY_SYSTEM}|${signKey}` : undefined;
  const prior = signKey
    ? await client.searchOne('Encounter', { identifier: `${SIGN_KEY_SYSTEM}|${signKey}` }, { cache: 'no-cache' })
    : undefined;
  if (prior && prior.subject?.reference !== patientReference) {
    throw new ConflictError('This sign request key was already used for a different patient.');
  }
  const triage = prior ? null : await getActiveTriageEncounter(patient.id!, client, clinicId);
  const visit = triage?.queueStatus && triage.queueStatus !== 'completed' ? triage : null;
  const encounterResource = withServiceProvider(withClinicIdentifiers({
      resourceType: 'Encounter',
      status: 'finished',
      partOf: visit ? { reference: `Encounter/${visit.id}` } : undefined,
      reasonCode: visit?.checkInComplaint ? [{ text: visit.checkInComplaint }] : undefined,
      class: {
        system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
        code: 'AMB',
        display: 'ambulatory',
      },
      subject: {
        reference: patientReference,
        display: patientData.name,
      },
      period: {
        start: encounterDate,
        end: encounterDate,
      },
      identifier: [
        {
          system: 'firebase-patient',
          value: consultation.patientId,
        },
        ...(signKey ? [{ system: SIGN_KEY_SYSTEM, value: signKey }] : []),
      ],
    }, clinicId), clinicTenant?.organizationReference);
  let encounter: Encounter;
  if (prior) {
    encounter = prior;
  } else if (signKeyQuery) {
    const validation = validateFhirResource(encounterResource);
    logValidation('Encounter', validation);
    if (!validation.valid) throw new Error(`Invalid Encounter: ${validation.errors.join(', ')}`);
    encounter = await client.createResourceIfNoneExist(encounterResource as Encounter, signKeyQuery);
  } else {
    encounter = await validateAndCreate(client, encounterResource);
  }
  console.log(`✅ ${prior ? 'Reusing' : 'Created'} Encounter (Consultation): ${encounter.id}`);

  // Children already written by an earlier attempt (resume only): skip them, create the rest.
  const encounterRef = `Encounter/${encounter.id}`;
  const resumeKnown = Boolean(prior);
  const [priorObs, priorConditions, priorProcedures, priorRx] = resumeKnown
    ? await Promise.all([
        client.searchResources('Observation', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
        client.searchResources('Condition', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
        client.searchResources('Procedure', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
        client.searchResources('MedicationRequest', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
      ])
    : [[], [], [], []];
  const hasObs = (text: string) => priorObs.some((o) => (o as any).code?.text === text);

  // 3. Create Chief Complaint (Observation)
  if (consultation.chiefComplaint && !hasObs('Chief Complaint')) {
    await validateAndCreate(client, withClinicIdentifiers({
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: patientReference },
      encounter: { reference: `Encounter/${encounter.id}` },
      code: {
        coding: [{ system: 'http://loinc.org', code: '8661-1', display: 'Chief Complaint' }],
        text: 'Chief Complaint',
      },
      valueString: consultation.chiefComplaint,
      effectiveDateTime: encounterDate,
    }, clinicId));
  }

  // 4. Create Diagnosis (Condition) with ICD-10/SNOMED if available
  if (consultation.diagnosis && priorConditions.length === 0) {
    const diagnosisCatalogItem = await findDiagnosisCatalogItem(client, clinicId, consultation.diagnosis);
    const code = diagnosisCodeableConcept(consultation.diagnosis, diagnosisCatalogItem);

    await validateAndCreate(client, withClinicIdentifiers({
      resourceType: 'Condition',
      subject: { reference: patientReference },
      encounter: { reference: `Encounter/${encounter.id}` },
      category: conditionCategory(),
      code,
      recordedDate: encounterDate,
      clinicalStatus: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
            code: 'active',
            display: 'Active',
          },
        ],
      },
      verificationStatus: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'confirmed',
            display: 'Confirmed',
          },
        ],
      },
    }, clinicId));
  }

  // 5. Create Clinical Notes (Observation)
  if (consultation.notes && !hasObs('Clinical Notes')) {
    await validateAndCreate(client, withClinicIdentifiers({
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: patientReference },
      encounter: { reference: `Encounter/${encounter.id}` },
      code: { text: 'Clinical Notes' },
      valueString: consultation.notes,
      effectiveDateTime: encounterDate,
    }, clinicId));
  }

  // 5b. Progress Note
  if (consultation.progressNote && !hasObs('Progress Note')) {
    await validateAndCreate(client, withClinicIdentifiers({
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: patientReference },
      encounter: { reference: `Encounter/${encounter.id}` },
      code: { text: 'Progress Note' },
      valueString: consultation.progressNote,
      effectiveDateTime: encounterDate,
    }, clinicId));
  }

  // 6. Create Procedures
  if (consultation.procedures) {
    // Created in order, so an earlier attempt that wrote N of them leaves exactly the first N.
    for (const proc of (consultation.procedures as any[]).slice(priorProcedures.length)) {
      const codeable = proc.codingCode || proc.codingDisplay || proc.codingSystem
        ? {
            coding: proc.codingCode
              ? [
                  {
                    system: proc.codingSystem || 'http://snomed.info/sct',
                    code: proc.codingCode,
                    display: proc.codingDisplay || proc.name,
                  },
                ]
              : undefined,
            text: proc.codingDisplay || proc.name,
          }
        : { text: proc.name };

      const createdProc = await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'Procedure',
        meta: (isTimeChitProcedure(proc) || isSignedDocumentNote(proc.notes)) && clinicTenant ? { accounts: [{ reference: clinicTenant.accountReference }] } : undefined,
        status: orderProcedureStatus(proc),
        identifier: proc.signEntryId ? [{ system: SIGN_ENTRY_IDENTIFIER_SYSTEM, value: proc.signEntryId }] : undefined,
        subject: { reference: patientReference },
        encounter: { reference: `Encounter/${encounter.id}` },
        code: codeable,
        note: proc.notes ? [{ text: proc.notes }] : undefined,
        extension: orderExtensions(proc),
        performedDateTime: encounterDate,
      }, clinicId));
      await auditSignedDocument(client, createdProc, proc, consultation.practitionerId, consultation.organizationId || clinicId, 'CREATE', clinicTenant);
    }
  }

  // 7. Create Prescriptions (MedicationRequests)
  if (consultation.prescriptions) {
    for (const rx of (consultation.prescriptions as any[]).slice(priorRx.length)) {
      const medicationCode = findMedicationByName(rx.medication.name);
      const medicationCodeableConcept: any = {
        text: formatMedicationNameWithStrength(rx.medication.name, rx.medication.strength),
      };
      if (medicationCode?.rxnorm) {
        medicationCodeableConcept.coding = [
          {
            system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
            code: medicationCode.rxnorm.code,
            display: medicationCode.rxnorm.display,
          },
        ];
      }

      await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: patientReference },
        encounter: { reference: `Encounter/${encounter.id}` },
        medicationCodeableConcept,
        requester: consultation.practitionerId
          ? { reference: `Practitioner/${consultation.practitionerId}` }
          : undefined,
        dosageInstruction: [
          {
            text: `${(rx as any).dosage || ''} ${rx.frequency || ''} for ${rx.duration || ''}`.trim(),
          },
        ],
        extension: orderExtensions(rx),
        authoredOn: encounterDate,
      }, clinicId));
    }
  }

  // Create Provenance for audit trail (skipped when an earlier attempt already wrote it)
  try {
    const hasProvenance = resumeKnown &&
      (await client.searchResources('Provenance', { target: encounterRef, _count: '1' }, { cache: 'no-cache' })).length > 0;
    if (!hasProvenance) await createProvenanceForResource(
      client,
      'Encounter',
      encounter.id!,
      consultation.practitionerId,
      consultation.organizationId || clinicId,
      'CREATE',
      clinicTenant ? [{ reference: clinicTenant.accountReference }] : undefined
    );
    console.log(`✅ Created Provenance for consultation audit trail`);
  } catch (error) {
    console.warn(`⚠️  Failed to create Provenance (non-blocking):`, error);
  }

  const visitId = encounter.partOf?.reference?.match(/^Encounter\/([A-Za-z0-9.-]+)$/)?.[1];
  if (visitId) {
    try {
      await updateQueueStatusForPatient(patient.id!, 'meds_and_bills', client, clinicId, visitId);
    } catch {
      console.error('[consultations] Consultation saved but queue status update failed');
    }
  }

  console.log(`✅ Consultation saved to Medplum: ${encounter.id}`);
  return encounter.id!;
}

/**
 * Get a consultation from Medplum by Encounter ID
 */
export async function getConsultationFromMedplum(
  encounterId: string,
  clinicId?: string | null,
  medplum?: MedplumClient
): Promise<SavedConsultation | null> {
  try {
    const client = medplum ?? (await getAdminMedplum());
    
    // Get the encounter
    const encounter = await client.readResource('Encounter', encounterId);
    if (!matchesClinic(encounter as any, clinicId)) {
      return null;
    }
    
    // Get related resources
    const [conditions, observations, procedures, medications] = await Promise.all([
      client.searchResources('Condition', { encounter: `Encounter/${encounterId}` }),
      client.searchResources('Observation', { encounter: `Encounter/${encounterId}` }),
      client.searchResources('Procedure', { encounter: `Encounter/${encounterId}` }),
      client.searchResources('MedicationRequest', { encounter: `Encounter/${encounterId}` }),
    ]);

    // Extract Firebase patient ID from encounter identifier
    const firebasePatientId = encounter.identifier?.find(
      (id: { system?: string; value?: string }) => id.system === 'firebase-patient'
    )?.value || '';

    // Extract data
    const chiefComplaint = observations.find(
      (obs: Observation) => (obs as any).code?.text === 'Chief Complaint'
    );
    const clinicalNotes = observations.find(
      (obs: Observation) => (obs as any).code?.text === 'Clinical Notes'
    );

    const progressNote = observations.find(
      (obs: Observation) => (obs as any).code?.text === 'Progress Note'
    );

    return {
      id: encounter.id!,
      patientId: firebasePatientId,
      patientName: encounter.subject?.display,
      chiefComplaint: chiefComplaint?.valueString || '',
      checkInComplaint: encounter.partOf ? encounter.reasonCode?.[0]?.text : undefined,
      diagnosis: conditions[0] ? ((conditions[0] as any).code?.text || '') : '',
      notes: (clinicalNotes as any)?.valueString,
      progressNote: (progressNote as any)?.valueString,
      billingItems: investigationBillItems(encounter),
      procedures: procedures.map((proc: Procedure) => ({
        name: proc.code?.text || 'Procedure',
        signEntryId: proc.identifier?.find((id) => id.system === SIGN_ENTRY_IDENTIFIER_SYSTEM)?.value,
        notes: proc.note?.[0]?.text,
        quantity: decimalExtensionValue(proc, ORDER_QUANTITY_EXTENSION_URL) ?? 1,
        orderIndex: integerExtensionValue(proc, ORDER_INDEX_EXTENSION_URL),
        category: orderCategoryExtensionValue(proc),
        price: decimalExtensionValue(proc, ORDER_PRICE_EXTENSION_URL) ?? 0,
      })),
      prescriptions: medications.map((med: MedicationRequest) => ({
        medication: {
          id: med.id || '',
          name: (med as any).medicationCodeableConcept?.text || 'Medication',
        },
        frequency: (med as any).dosageInstruction?.[0]?.text || '',
        duration: '',
        quantity: decimalExtensionValue(med, ORDER_QUANTITY_EXTENSION_URL) ?? 1,
        orderIndex: integerExtensionValue(med, ORDER_INDEX_EXTENSION_URL),
        category: orderCategoryExtensionValue(med),
        price: decimalExtensionValue(med, ORDER_PRICE_EXTENSION_URL) ?? 0,
      })),
      date: encounter.period?.start ? new Date(encounter.period.start) : new Date(),
      createdAt: encounter.meta?.lastUpdated ? new Date(encounter.meta.lastUpdated) : new Date(),
    };
  } catch (error) {
    console.error('Failed to get consultation from Medplum:', error);
    return null;
  }
}

/** Medplum pages at 20 by default; child lookups for several encounters at once must not truncate. */
const BULK_CHILD_COUNT = '1000';

function groupByEncounter<T extends { encounter?: { reference?: string } }>(items: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const encId = item.encounter?.reference?.split('/')[1];
    if (encId) {
      if (!map.has(encId)) map.set(encId, []);
      map.get(encId)!.push(item);
    }
  }
  return map;
}

export function buildSavedConsultation(
  encounter: Encounter,
  conditions: Condition[],
  observations: Observation[],
  procedures: Procedure[],
  medications: MedicationRequest[],
): SavedConsultation {
  // Encounters not created by saveConsultationToMedplum (e.g. check-in) have no
  // 'firebase-patient' identifier; fall back to the Patient the encounter points at.
  const subjectPatientId = encounter.subject?.reference?.match(/^Patient\/([^/]+)$/)?.[1];
  const firebasePatientId = encounter.identifier?.find(
    (id) => id.system === 'firebase-patient'
  )?.value || subjectPatientId || '';

  const chiefComplaint = observations.find((obs) => (obs as any).code?.text === 'Chief Complaint');
  const clinicalNotes = observations.find((obs) => (obs as any).code?.text === 'Clinical Notes');
  const progressNote = observations.find((obs) => (obs as any).code?.text === 'Progress Note');

  return {
    id: encounter.id!,
    patientId: firebasePatientId,
    patientName: encounter.subject?.display,
    chiefComplaint: chiefComplaint?.valueString || '',
    checkInComplaint: encounter.partOf ? encounter.reasonCode?.[0]?.text : undefined,
    diagnosis: conditions[0] ? ((conditions[0] as any).code?.text || '') : '',
    notes: (clinicalNotes as any)?.valueString,
    progressNote: (progressNote as any)?.valueString,
    billingItems: investigationBillItems(encounter),
    procedures: procedures.map((proc: Procedure) => ({
      name: proc.code?.text || 'Procedure',
      signEntryId: proc.identifier?.find((id) => id.system === SIGN_ENTRY_IDENTIFIER_SYSTEM)?.value,
      notes: proc.note?.[0]?.text,
      quantity: decimalExtensionValue(proc, ORDER_QUANTITY_EXTENSION_URL) ?? 1,
      orderIndex: integerExtensionValue(proc, ORDER_INDEX_EXTENSION_URL),
      category: orderCategoryExtensionValue(proc),
      price: decimalExtensionValue(proc, ORDER_PRICE_EXTENSION_URL) ?? 0,
    })),
    prescriptions: medications.map((med: MedicationRequest) => ({
      medication: {
        id: med.id || '',
        name: (med as any).medicationCodeableConcept?.text || 'Medication',
      },
      frequency: (med as any).dosageInstruction?.[0]?.text || '',
      duration: '',
      quantity: decimalExtensionValue(med, ORDER_QUANTITY_EXTENSION_URL) ?? 1,
      orderIndex: integerExtensionValue(med, ORDER_INDEX_EXTENSION_URL),
      category: orderCategoryExtensionValue(med),
      price: decimalExtensionValue(med, ORDER_PRICE_EXTENSION_URL) ?? 0,
    })),
    date: encounter.period?.start ? new Date(encounter.period.start) : new Date(),
    createdAt: encounter.meta?.lastUpdated ? new Date(encounter.meta.lastUpdated) : new Date(),
  };
}

const PATIENT_ENCOUNTER_PAGE = 1000;
const PATIENT_ENCOUNTER_MAX_PAGES = 10;

/** Search params for one patient's consultations; see getPatientConsultationsFromMedplum. */
export function patientEncounterSearchParams(
  firebasePatientId: string,
  clinicId?: string | null,
  offset = 0
): Array<[string, string]> {
  const params: Array<[string, string]> = [];
  if (clinicId) params.push(['identifier', `${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}`]);
  params.push(['identifier', `firebase-patient|${firebasePatientId}`], ['_sort', '-date'], ['_count', '1000']);
  if (offset > 0) params.push(['_offset', String(offset)]);
  return params;
}

/**
 * Get all consultations for a patient (by Firebase patient ID)
 */
export async function getPatientConsultationsFromMedplum(
  firebasePatientId: string,
  clinicId?: string | null,
  medplum?: MedplumClient
): Promise<SavedConsultation[]> {
  try {
    const client = medplum ?? (await getAdminMedplum());

    // Server-side filter on BOTH identifiers (repeated `identifier` params are ANDed): the clinic and the
    // patient. Previously only the clinic identifier was sent and the patient was filtered afterwards, which
    // read clinic-wide Encounters (default page of 20) on every profile load and silently dropped a patient's
    // consultations once newer clinic encounters pushed them off that page (Task 591).
    // Paged (1000 per page, bounded) so a patient with a very long history is never silently truncated.
    const encounters: Encounter[] = [];
    for (let page = 0; page < PATIENT_ENCOUNTER_MAX_PAGES; page++) {
      const batch = await client.searchResources(
        'Encounter',
        patientEncounterSearchParams(firebasePatientId, clinicId, page * PATIENT_ENCOUNTER_PAGE)
      );
      encounters.push(...batch);
      if (batch.length < PATIENT_ENCOUNTER_PAGE) break;
    }

    const filtered = encounters.filter(
      (enc) =>
        matchesClinic(enc as any, clinicId) &&
        (enc as any).identifier?.some((id: any) => id.system === 'firebase-patient' && id.value === firebasePatientId)
    );

    if (filtered.length === 0) return [];

    // Children in batches of CHILD_BATCH encounters: one URL with up to 1000 refs would exceed header limits.
    const conditions: Condition[] = [];
    const observations: Observation[] = [];
    const procedures: Procedure[] = [];
    const medications: MedicationRequest[] = [];
    for (let i = 0; i < filtered.length; i += CHILD_BATCH) {
      const encounterRefs = filtered.slice(i, i + CHILD_BATCH).map((e) => `Encounter/${e.id}`).join(',');
      const [c, o, p, m] = await Promise.all([
        client.searchResources('Condition', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
        client.searchResources('Observation', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
        client.searchResources('Procedure', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
        client.searchResources('MedicationRequest', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
      ]);
      conditions.push(...c); observations.push(...o); procedures.push(...p); medications.push(...m);
    }

    const conditionsByEncounter = groupByEncounter(conditions);
    const observationsByEncounter = groupByEncounter(observations);
    const proceduresByEncounter = groupByEncounter(procedures);
    const medicationsByEncounter = groupByEncounter(medications);

    return filtered.map((encounter) => {
      const encId = encounter.id!;
      return buildSavedConsultation(
        encounter,
        conditionsByEncounter.get(encId) ?? [],
        observationsByEncounter.get(encId) ?? [],
        proceduresByEncounter.get(encId) ?? [],
        medicationsByEncounter.get(encId) ?? [],
      );
    });
  } catch (error) {
    console.error('Failed to get patient consultations from Medplum:', error);
    return [];
  }
}

const PATIENT_ENCOUNTER_CHUNK = 25;

/**
 * Consultations for MANY patients in a fixed number of round trips (Task 547). Replaces calling
 * getPatientConsultationsFromMedplum once per patient, which ran a clinic-wide Encounter search
 * (no subject filter) for every patient. Here Encounters are searched with
 * `subject=Patient/a,Patient/b,...` (plus the clinic identifier), and Condition/Observation/
 * Procedure/MedicationRequest children are loaded in batches of 100 encounters.
 *
 * `extraEncounters` (already clinic-checked by the caller) are merged in so a caller that already
 * holds some encounters does not read them again. Returns consultations keyed by encounter id and
 * the per-patient list (newest first), using the same patient matching as the per-patient reader
 * (firebase-patient identifier).
 */
export async function getConsultationsForPatientsBatch(
  patientIds: string[],
  clinicId: string | null | undefined,
  medplum: MedplumClient,
  extraEncounters: Encounter[] = []
): Promise<{ byEncounter: Map<string, SavedConsultation>; byPatient: Map<string, SavedConsultation[]> }> {
  const uniquePatientIds = Array.from(new Set(patientIds.filter(Boolean)));
  const patientIdSet = new Set(uniquePatientIds);

  const chunks: string[][] = [];
  for (let i = 0; i < uniquePatientIds.length; i += PATIENT_ENCOUNTER_CHUNK) {
    chunks.push(uniquePatientIds.slice(i, i + PATIENT_ENCOUNTER_CHUNK));
  }
  const pages = await Promise.all(
    chunks.map((chunk) =>
      medplum.searchResources('Encounter', {
        subject: chunk.map((id) => `Patient/${id}`).join(','),
        ...(clinicId ? { identifier: `${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}` } : {}),
        _sort: '-date',
        _count: '1000',
      })
    )
  );

  const encounterById = new Map<string, Encounter>();
  for (const enc of [...extraEncounters, ...pages.flat()]) {
    if (!enc.id || encounterById.has(enc.id)) continue;
    if (!matchesClinic(enc as any, clinicId)) continue;
    encounterById.set(enc.id, enc);
  }
  const encounters = Array.from(encounterById.values());

  const batches: Encounter[][] = [];
  for (let i = 0; i < encounters.length; i += CHILD_BATCH) batches.push(encounters.slice(i, i + CHILD_BATCH));
  const children = await Promise.all(
    batches.map(async (batch) => {
      const refs = batch.map((e) => `Encounter/${e.id}`).join(',');
      const [conditions, observations, procedures, medications] = await Promise.all([
        medplum.searchResources('Condition', { encounter: refs, _count: BULK_CHILD_COUNT }),
        medplum.searchResources('Observation', { encounter: refs, _count: BULK_CHILD_COUNT }),
        medplum.searchResources('Procedure', { encounter: refs, _count: BULK_CHILD_COUNT }),
        medplum.searchResources('MedicationRequest', { encounter: refs, _count: BULK_CHILD_COUNT }),
      ]);
      return { conditions, observations, procedures, medications };
    })
  );
  const conditionsBy = groupByEncounter(children.flatMap((c) => c.conditions));
  const observationsBy = groupByEncounter(children.flatMap((c) => c.observations));
  const proceduresBy = groupByEncounter(children.flatMap((c) => c.procedures));
  const medicationsBy = groupByEncounter(children.flatMap((c) => c.medications));

  const byEncounter = new Map<string, SavedConsultation>();
  const byPatient = new Map<string, SavedConsultation[]>();
  for (const enc of encounters) {
    const consultation = buildSavedConsultation(
      enc,
      conditionsBy.get(enc.id!) ?? [],
      observationsBy.get(enc.id!) ?? [],
      proceduresBy.get(enc.id!) ?? [],
      medicationsBy.get(enc.id!) ?? []
    );
    byEncounter.set(enc.id!, consultation);
    const firebaseId = enc.identifier?.find((id) => id.system === 'firebase-patient')?.value;
    if (firebaseId && patientIdSet.has(firebaseId)) {
      if (!byPatient.has(firebaseId)) byPatient.set(firebaseId, []);
      byPatient.get(firebaseId)!.push(consultation);
    }
  }
  return { byEncounter, byPatient };
}

const CLINIC_CONSULTATIONS_PAGE = 1000;
const CLINIC_CONSULTATIONS_MAX = 10000;
const CHILD_BATCH = 100;

/**
 * All consultations of one clinic in a fixed number of round trips (Task 502):
 * paged clinic-scoped Encounter search + one batched Condition/Procedure/MedicationRequest
 * search per 100 encounters (run in parallel). Replaces the per-patient N+1 for analytics.
 * Observations are skipped: analytics never reads them. Newest first, like the per-patient reader.
 */
export async function getClinicConsultationsFromMedplum(
  clinicId: string,
  medplum: MedplumClient
): Promise<SavedConsultation[]> {
  const encounters: Encounter[] = [];
  for (let offset = 0; offset < CLINIC_CONSULTATIONS_MAX; offset += CLINIC_CONSULTATIONS_PAGE) {
    const page = await medplum.searchResources('Encounter', {
      identifier: `${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}`,
      _sort: '-date',
      _count: String(CLINIC_CONSULTATIONS_PAGE),
      _offset: String(offset),
    });
    encounters.push(...page.filter((enc) => matchesClinic(enc as any, clinicId)));
    if (page.length < CLINIC_CONSULTATIONS_PAGE) break;
  }
  if (encounters.length === 0) return [];

  const batches: Encounter[][] = [];
  for (let i = 0; i < encounters.length; i += CHILD_BATCH) batches.push(encounters.slice(i, i + CHILD_BATCH));
  const children = await Promise.all(
    batches.map(async (batch) => {
      const refs = batch.map((e) => `Encounter/${e.id}`).join(',');
      const [conditions, procedures, medications] = await Promise.all([
        medplum.searchResources('Condition', { encounter: refs, _count: '1000' }),
        medplum.searchResources('Procedure', { encounter: refs, _count: '1000' }),
        medplum.searchResources('MedicationRequest', { encounter: refs, _count: '1000' }),
      ]);
      return { conditions, procedures, medications };
    })
  );
  const conditionsBy = groupByEncounter(children.flatMap((c) => c.conditions));
  const proceduresBy = groupByEncounter(children.flatMap((c) => c.procedures));
  const medicationsBy = groupByEncounter(children.flatMap((c) => c.medications));

  return encounters.map((enc) =>
    buildSavedConsultation(
      enc,
      conditionsBy.get(enc.id!) ?? [],
      [],
      proceduresBy.get(enc.id!) ?? [],
      medicationsBy.get(enc.id!) ?? []
    )
  );
}

/**
 * Update an existing consultation in Medplum (FHIR).
 *
 * Strategy:
 *  - Encounter itself is left in place (audit trail preserved).
 *  - Chief Complaint / Clinical Notes / Progress Note Observations are found
 *    and updated in-place via updateResource.
 *  - Diagnosis Condition: existing one updated in-place.
 *  - Procedures / MedicationRequests: new ones created first, then the old ones
 *    deleted, so a failure part-way never loses the recorded orders.
 */
export async function updateConsultationInMedplum(
  encounterId: string,
  updates: Partial<ConsultationData>,
  clinicId: string | undefined,
  medplum: MedplumClient
): Promise<void> {
  const client = medplum;

  await assertEncounterInClinic(client, clinicId, encounterId);

  // 1. Verify encounter exists and belongs to this clinic
  let encounter: Encounter;
  try {
    encounter = await client.readResource('Encounter', encounterId);
  } catch {
    throw new NotFoundError('Consultation not found');
  }
  if (clinicId) {
    assertMatchesClinic(encounter as any, clinicId, `Encounter/${encounterId}`);
  }

  const patientReference = encounter.subject?.reference;
  const encounterRef = `Encounter/${encounterId}`;
  const now = new Date().toISOString();

  // Fetch all linked resources once
  const [conditions, observations, procedures, medications] = await Promise.all([
    client.searchResources('Condition', { encounter: encounterRef }),
    client.searchResources('Observation', { encounter: encounterRef }),
    client.searchResources('Procedure', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
    client.searchResources('MedicationRequest', { encounter: encounterRef, _count: '1000' }, { cache: 'no-cache' }),
  ]);

  let clinicTenant: Awaited<ReturnType<typeof resolveClinicTenant>> = null;
  if (updates.procedures !== undefined) {
    await assertTimeChitMutationAllowed(updates.procedures, procedures.map(p => ({ notes: p.note?.[0]?.text })), clinicId);
    // Signed MC / Time Chit / referral are legal records: only void (record kept) or reissue, never edit/delete.
    const signedError = signedDocumentMutationError(procedures.map(p => ({ notes: p.note?.[0]?.text })), updates.procedures as any[]);
    if (signedError) throw new ConflictError(signedError, { code: SIGNED_DOCUMENT_LOCKED });
    const hasTimeChit = (updates.procedures as any[]).some(isTimeChitProcedure);
    if (hasTimeChit || (updates.procedures as any[]).some(p => isSignedDocumentNote(p.notes))) {
      clinicTenant = await resolveClinicTenant(client, clinicId ?? undefined);
      if (hasTimeChit && !clinicTenant) throw new Error("Clinic tenancy unavailable for Time Chit.");
    }
  }

  // 2. Update Chief Complaint Observation
  if (updates.chiefComplaint !== undefined) {
    const existing = observations.find((o) => (o as any).code?.text === 'Chief Complaint');
    if (existing) {
      await client.updateResource(withClinicIdentifiers({
        ...(existing as any),
        valueString: updates.chiefComplaint,
        effectiveDateTime: now,
      }, clinicId));
    } else {
      await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        code: {
          coding: [{ system: 'http://loinc.org', code: '8661-1', display: 'Chief Complaint' }],
          text: 'Chief Complaint',
        },
        valueString: updates.chiefComplaint,
        effectiveDateTime: now,
      }, clinicId));
    }
  }

  // 3. Update Clinical Notes Observation
  if (updates.notes !== undefined) {
    const existing = observations.find((o) => (o as any).code?.text === 'Clinical Notes');
    if (existing) {
      await client.updateResource(withClinicIdentifiers({
        ...(existing as any),
        valueString: updates.notes,
        effectiveDateTime: now,
      }, clinicId));
    } else if (updates.notes) {
      await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        code: { text: 'Clinical Notes' },
        valueString: updates.notes,
        effectiveDateTime: now,
      }, clinicId));
    }
  }

  // 4. Update Progress Note Observation
  if (updates.progressNote !== undefined) {
    const existing = observations.find((o) => (o as any).code?.text === 'Progress Note');
    if (existing) {
      await client.updateResource(withClinicIdentifiers({
        ...(existing as any),
        valueString: updates.progressNote,
        effectiveDateTime: now,
      }, clinicId));
    } else if (updates.progressNote) {
      await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        code: { text: 'Progress Note' },
        valueString: updates.progressNote,
        effectiveDateTime: now,
      }, clinicId));
    }
  }

  // 5. Update Diagnosis Condition
  if (updates.diagnosis !== undefined) {
    const diagnosisCatalogItem = await findDiagnosisCatalogItem(client, clinicId, updates.diagnosis);
    const code = diagnosisCodeableConcept(updates.diagnosis, diagnosisCatalogItem);

    const existingCondition = conditions[0];
    if (existingCondition) {
      await client.updateResource(withClinicIdentifiers({ ...(existingCondition as any), category: conditionCategory(), code, recordedDate: now }, clinicId));
    } else {
      await validateAndCreate(client, withClinicIdentifiers({
        resourceType: 'Condition',
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        category: conditionCategory(),
        code,
        recordedDate: now,
        clinicalStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
            code: 'active',
            display: 'Active',
          }],
        },
        verificationStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'confirmed',
            display: 'Confirmed',
          }],
        },
      }, clinicId));
    }
  }

  // 6. Replace Procedures (create new, then delete old)
  if (updates.procedures !== undefined) {
    const replacements: any[] = [];
    for (const proc of updates.procedures as any[]) {
      const codeable = proc.codingCode || proc.codingDisplay || proc.codingSystem
        ? {
            coding: proc.codingCode
              ? [
                  {
                    system: proc.codingSystem || 'http://snomed.info/sct',
                    code: proc.codingCode,
                    display: proc.codingDisplay || proc.name,
                  },
                ]
              : undefined,
            text: proc.codingDisplay || proc.name,
          }
        : { text: proc.name };

      replacements.push(withClinicIdentifiers({
        resourceType: 'Procedure',
        meta: (isTimeChitProcedure(proc) || isSignedDocumentNote(proc.notes)) && clinicTenant ? { accounts: [{ reference: clinicTenant.accountReference }] } : undefined,
        status: orderProcedureStatus(proc),
        identifier: proc.signEntryId ? [{ system: SIGN_ENTRY_IDENTIFIER_SYSTEM, value: proc.signEntryId }] : undefined,
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        code: codeable,
        note: proc.notes ? [{ text: proc.notes }] : undefined,
        extension: orderExtensions(proc),
        performedDateTime: now,
      }, clinicId));
    }
    const created = await replaceResources(client, procedures, replacements);
    for (const [index, proc] of (updates.procedures as any[]).entries()) {
      await auditSignedDocument(client, created[index], proc, updates.practitionerId, updates.organizationId || clinicId, 'UPDATE', clinicTenant);
    }
  }

  // 7. Replace MedicationRequests (create new, then delete old)
  if (updates.prescriptions !== undefined) {
    const replacements: any[] = [];
    for (const rx of updates.prescriptions as any[]) {
      const medicationCode = findMedicationByName(rx.medication.name);
      const medicationCodeableConcept: any = {
        text: formatMedicationNameWithStrength(rx.medication.name, rx.medication.strength),
      };
      if (medicationCode?.rxnorm) {
        medicationCodeableConcept.coding = [{
          system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
          code: medicationCode.rxnorm.code,
          display: medicationCode.rxnorm.display,
        }];
      }
      replacements.push(withClinicIdentifiers({
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: patientReference },
        encounter: { reference: encounterRef },
        medicationCodeableConcept,
        dosageInstruction: [{
          text: `${rx.dosage || ''} ${rx.frequency || ''} for ${rx.duration || ''}`.trim(),
        }],
        extension: orderExtensions(rx),
        authoredOn: now,
      }, clinicId));
    }
    await replaceResources(client, medications, replacements);
  }
}

/**
 * Get all recent consultations (for dashboard, etc.)
 */
export async function getRecentConsultationsFromMedplum(
  limit = 10,
  clinicId: string | null | undefined,
  medplum: MedplumClient
): Promise<SavedConsultation[]> {
  try {
    const client = medplum;
    
    const encounters = await client.searchResources('Encounter', {
      _count: String(limit),
      _sort: '-date',
      ...(clinicId ? { identifier: `${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}` } : {}),
    });

    const filtered = encounters.filter((enc) => matchesClinic(enc as any, clinicId));

    if (filtered.length === 0) return [];

    const encounterRefs = filtered.map((e) => `Encounter/${e.id}`).join(',');

    const [conditions, observations, procedures, medications] = await Promise.all([
      client.searchResources('Condition', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
      client.searchResources('Observation', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
      client.searchResources('Procedure', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
      client.searchResources('MedicationRequest', { encounter: encounterRefs, _count: BULK_CHILD_COUNT }),
    ]);

    const conditionsByEncounter = groupByEncounter(conditions);
    const observationsByEncounter = groupByEncounter(observations);
    const proceduresByEncounter = groupByEncounter(procedures);
    const medicationsByEncounter = groupByEncounter(medications);

    return filtered.map((encounter) => {
      const encId = encounter.id!;
      return buildSavedConsultation(
        encounter,
        conditionsByEncounter.get(encId) ?? [],
        observationsByEncounter.get(encId) ?? [],
        proceduresByEncounter.get(encId) ?? [],
        medicationsByEncounter.get(encId) ?? [],
      );
    });
  } catch (error) {
    console.error('Failed to get recent consultations from Medplum:', error);
    return [];
  }
}

export async function deleteConsultationFromMedplum(
  encounterId: string,
  clinicId: string | null | undefined,
  medplum: MedplumClient
): Promise<void> {
  const client = medplum;
  const encounterRef = `Encounter/${encounterId}`;
  const encounter = await client.readResource('Encounter', encounterId);
  if (clinicId) assertMatchesClinic(encounter as any, clinicId, encounterRef);

  const [conditions, observations, procedures, medications] = await Promise.all([
    client.searchResources('Condition', { encounter: encounterRef }),
    client.searchResources('Observation', { encounter: encounterRef }),
    client.searchResources('Procedure', { encounter: encounterRef }),
    client.searchResources('MedicationRequest', { encounter: encounterRef }),
  ]);

  await assertTimeChitMutationAllowed([], procedures.map(p => ({ notes: p.note?.[0]?.text })), clinicId);
  await Promise.all([
    ...conditions.map((r) => client.deleteResource('Condition', r.id!)),
    ...observations.map((r) => client.deleteResource('Observation', r.id!)),
    ...procedures.map((r) => client.deleteResource('Procedure', r.id!)),
    ...medications.map((r) => client.deleteResource('MedicationRequest', r.id!)),
  ]);

  await client.deleteResource('Encounter', encounterId);
}

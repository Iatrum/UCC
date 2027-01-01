import { addDays, mytDayStart } from '@/lib/analytics/range';
import { TriageData, VitalSigns, QueueStatus } from '../types';
import { assertPatientInClinic, hasOnlyClinicIdentifiers } from './write-containment';
import { MedplumClient } from '@medplum/core';
import type { Encounter, Observation } from '@medplum/fhirtypes';
import { getAdminMedplum } from '@/lib/server/medplum-admin';
import { fhirPatientToPatientData, getPatientFromMedplum, SavedPatient } from './patient-service';
import { validateFhirResource, logValidation } from './validation';
import { ConflictError, NotFoundError } from '@/lib/server/route-helpers';
import {
  CLINIC_IDENTIFIER_SYSTEM,
  assignResourceToClinicTenant,
  resolveClinicTenant,
  resolveClinicTenantMemo,
  resourceMatchesClinicTenant,
  type ClinicTenant,
  withClinicIdentifier,
} from './clinic-tenancy';

/** Build the serviceProvider field that ties a triage Encounter to a branch Organization. */
function clinicEncounterScope(tenant: ClinicTenant | null): Record<string, any> {
  if (!tenant) return {};
  return {
    identifier: [{ system: 'clinic', value: tenant.clinicId }],
    serviceProvider: { reference: tenant.organizationReference },
  };
}

/** Verify an Encounter belongs to the given clinic. Throws if it does not. */
function assertEncounterBelongsToClinic(encounter: any, tenant: ClinicTenant | null): void {
  if (!tenant) return; // no scope -> no assertion (admin callers only)
  if (!resourceMatchesClinicTenant(encounter, tenant.clinicId)) {
    throw new NotFoundError('Encounter not found.');
  }
}

function patientBelongsToClinic(patient: any, tenant: ClinicTenant | null): boolean {
  if (!tenant) return true;
  return resourceMatchesClinicTenant(patient, tenant.clinicId);
}

const TRIAGE_ENCOUNTER_EXTENSION_URL = 'https://ucc.emr/triage-encounter';

type Extension = { url: string; [key: string]: any };

interface TriageSummary {
  triage?: TriageData;
  queueStatus?: QueueStatus | null;
  queueAddedAt?: string | null;
  visitIntent?: string;
  payerType?: string;
  paymentMethod?: string;
  billingPerson?: string;
  dependentName?: string;
  dependentRelationship?: string;
  dependentPhone?: string;
  assignedClinician?: string;
  registrationSource?: string;
  registrationAt?: string;
  performedBy?: string;
  encounterId?: string;
  checkInComplaint?: string;
}

const VITAL_CODES: Record<
  keyof VitalSigns,
  { code: string; system: string; display: string; unit?: string; quantityCode?: string }
> = {
  bloodPressureSystolic: {
    code: '8480-6',
    system: 'http://loinc.org',
    display: 'Systolic blood pressure',
    unit: 'mmHg',
    quantityCode: 'mm[Hg]',
  },
  bloodPressureDiastolic: {
    code: '8462-4',
    system: 'http://loinc.org',
    display: 'Diastolic blood pressure',
    unit: 'mmHg',
    quantityCode: 'mm[Hg]',
  },
  heartRate: {
    code: '8867-4',
    system: 'http://loinc.org',
    display: 'Heart rate',
    unit: 'beats/minute',
    quantityCode: '/min',
  },
  respiratoryRate: {
    code: '9279-1',
    system: 'http://loinc.org',
    display: 'Respiratory rate',
    unit: 'breaths/minute',
    quantityCode: '/min',
  },
  temperature: {
    code: '8310-5',
    system: 'http://loinc.org',
    display: 'Body temperature',
    unit: 'C',
    quantityCode: 'Cel',
  },
  oxygenSaturation: {
    code: '59408-5',
    system: 'http://loinc.org',
    display: 'Oxygen saturation',
    unit: '%',
    quantityCode: '%',
  },
  painScore: { code: '72514-3', system: 'http://loinc.org', display: 'Pain severity - 0-10 verbal numeric rating' },
  weight: {
    code: '29463-7',
    system: 'http://loinc.org',
    display: 'Body weight',
    unit: 'kg',
    quantityCode: 'kg',
  },
  height: {
    code: '8302-2',
    system: 'http://loinc.org',
    display: 'Body height',
    unit: 'cm',
    quantityCode: 'cm',
  },
};

function queueStatusFromEncounter(encounterStatus?: string): QueueStatus {
  switch (encounterStatus) {
    case 'arrived':
      return 'arrived';
    case 'triaged':
      return 'waiting';
    case 'in-progress':
      return 'in_consultation';
    case 'finished':
      return 'completed';
    default:
      return null;
  }
}

function encounterStatusFromQueue(status: QueueStatus | null): Encounter['status'] | undefined {
  switch (status) {
    case 'arrived':
      return 'arrived';
    case 'waiting':
      return 'triaged';
    case 'in_consultation':
      return 'in-progress';
    case 'completed':
    case 'meds_and_bills':
      return 'finished';
    default:
      return undefined;
  }
}

function buildTriageExtension(triageData: Omit<TriageData, 'triageAt' | 'isTriaged'>, triageAtIso: string, queueStatus: QueueStatus) {
  const redFlagExtensions =
    triageData.redFlags?.map((flag) => ({
      url: 'flag',
      valueString: flag,
    })) ?? [];

  const vitalExtensions: Extension[] = [];
  const pushVital = (url: string, value: number | undefined, key: 'valueInteger' | 'valueDecimal' = 'valueInteger') => {
    if (typeof value === 'number') {
      vitalExtensions.push({ url, [key]: value });
    }
  };

  pushVital('bloodPressureSystolic', triageData.vitalSigns?.bloodPressureSystolic);
  pushVital('bloodPressureDiastolic', triageData.vitalSigns?.bloodPressureDiastolic);
  pushVital('heartRate', triageData.vitalSigns?.heartRate);
  pushVital('respiratoryRate', triageData.vitalSigns?.respiratoryRate);
  pushVital('temperature', triageData.vitalSigns?.temperature, 'valueDecimal');
  pushVital('oxygenSaturation', triageData.vitalSigns?.oxygenSaturation);
  pushVital('painScore', triageData.vitalSigns?.painScore);
  pushVital('weight', triageData.vitalSigns?.weight, 'valueDecimal');
  pushVital('height', triageData.vitalSigns?.height, 'valueDecimal');

  return {
    url: TRIAGE_ENCOUNTER_EXTENSION_URL,
    extension: [
      { url: 'triageLevel', valueInteger: triageData.triageLevel },
      { url: 'chiefComplaint', valueString: triageData.chiefComplaint },
      ...(triageData.triageNotes ? [{ url: 'triageNotes', valueString: triageData.triageNotes }] : []),
      ...(triageData.triageBy ? [{ url: 'triageBy', valueString: triageData.triageBy }] : []),
      { url: 'triageAt', valueDateTime: triageAtIso },
      { url: 'isTriaged', valueBoolean: true },
      { url: 'queueStatus', valueString: queueStatus },
      { url: 'queueAddedAt', valueDateTime: triageAtIso },
      ...buildCheckInMetadataExtension(
        triageData.visitIntent,
        triageData.payerType,
        triageData.paymentMethod,
        triageData.assignedClinician,
        triageData.billingPerson,
        triageData.dependentName,
        triageData.dependentRelationship,
        triageData.dependentPhone,
        triageData.registrationSource,
        triageData.registrationAt,
        triageData.performedBy
      ),
      ...(vitalExtensions.length
        ? [{ url: 'vitalSigns', extension: vitalExtensions }]
        : []),
      ...(redFlagExtensions.length
        ? [
            {
              url: 'redFlags',
              extension: redFlagExtensions,
            },
          ]
        : []),
    ],
  };
}

function buildQueueOnlyExtension(queueStatus: QueueStatus, queueAddedAtIso: string) {
  return {
    url: TRIAGE_ENCOUNTER_EXTENSION_URL,
    extension: [
      { url: 'queueStatus', valueString: queueStatus },
      { url: 'queueAddedAt', valueDateTime: queueAddedAtIso },
      { url: 'isTriaged', valueBoolean: false },
    ],
  };
}

function buildCheckInMetadataExtension(
  visitIntent?: string,
  payerType?: string,
  paymentMethod?: string,
  assignedClinician?: string,
  billingPerson?: string,
  dependentName?: string,
  dependentRelationship?: string,
  dependentPhone?: string,
  registrationSource?: string,
  registrationAt?: string,
  performedBy?: string
): Extension[] {
  const entries: Extension[] = [];
  if (visitIntent) entries.push({ url: 'visitIntent', valueString: visitIntent });
  if (payerType) entries.push({ url: 'payerType', valueString: payerType });
  if (paymentMethod) entries.push({ url: 'paymentMethod', valueString: paymentMethod });
  if (assignedClinician) entries.push({ url: 'assignedClinician', valueString: assignedClinician });
  if (billingPerson) entries.push({ url: 'billingPerson', valueString: billingPerson });
  if (dependentName) entries.push({ url: 'dependentName', valueString: dependentName });
  if (dependentRelationship) entries.push({ url: 'dependentRelationship', valueString: dependentRelationship });
  if (dependentPhone) entries.push({ url: 'dependentPhone', valueString: dependentPhone });
  if (registrationSource) entries.push({ url: 'registrationSource', valueString: registrationSource });
  if (registrationAt) entries.push({ url: 'registrationAt', valueDateTime: registrationAt });
  if (performedBy) entries.push({ url: 'performedBy', valueString: performedBy });
  return entries;
}

function validateAndCreate<T extends { resourceType: string }>(medplum: any, resource: T) {
  const validation = validateFhirResource(resource);
  logValidation(resource.resourceType, validation);
  if (!validation.valid) {
    throw new Error(`Invalid ${resource.resourceType}: ${validation.errors.join(', ')}`);
  }
  return medplum.createResource(resource);
}

function parseTriageExtension(extensions?: Extension[]): TriageSummary {
  if (!extensions?.length) return {};
  const triageExt = extensions.find((ext) => ext.url === TRIAGE_ENCOUNTER_EXTENSION_URL);
  if (!triageExt?.extension) return {};

  const getSub = (key: string) => triageExt.extension?.find((e: any) => e.url === key);
  const vitalExt = getSub('vitalSigns');
  const vitals: VitalSigns = {
    bloodPressureSystolic: vitalExt?.extension?.find((e: any) => e.url === 'bloodPressureSystolic')?.valueInteger,
    bloodPressureDiastolic: vitalExt?.extension?.find((e: any) => e.url === 'bloodPressureDiastolic')?.valueInteger,
    heartRate: vitalExt?.extension?.find((e: any) => e.url === 'heartRate')?.valueInteger,
    respiratoryRate: vitalExt?.extension?.find((e: any) => e.url === 'respiratoryRate')?.valueInteger,
    temperature: vitalExt?.extension?.find((e: any) => e.url === 'temperature')?.valueDecimal,
    oxygenSaturation: vitalExt?.extension?.find((e: any) => e.url === 'oxygenSaturation')?.valueInteger,
    painScore: vitalExt?.extension?.find((e: any) => e.url === 'painScore')?.valueInteger,
    weight: vitalExt?.extension?.find((e: any) => e.url === 'weight')?.valueDecimal,
    height: vitalExt?.extension?.find((e: any) => e.url === 'height')?.valueDecimal,
  };

  const redFlagsExt = getSub('redFlags');
  const redFlags =
    redFlagsExt?.extension
      ?.map((e: any) => e.valueString)
      ?.filter((val: string | undefined): val is string => Boolean(val)) ?? [];

  const triageLevel = getSub('triageLevel')?.valueInteger;
  const chiefComplaint = getSub('chiefComplaint')?.valueString;
  const queueStatus = (getSub('queueStatus')?.valueString as QueueStatus) ?? null;
  const queueAddedAt = getSub('queueAddedAt')?.valueDateTime ?? null;

  const triage =
    typeof triageLevel === 'number' && chiefComplaint
      ? ({
          triageLevel,
          chiefComplaint,
          triageNotes: getSub('triageNotes')?.valueString,
          triageBy: getSub('triageBy')?.valueString,
          triageAt: getSub('triageAt')?.valueDateTime,
          isTriaged: Boolean(getSub('isTriaged')?.valueBoolean),
          vitalSigns: vitals,
          redFlags,
        } as TriageData)
      : undefined;

  return {
    triage,
    queueStatus,
    queueAddedAt,
    visitIntent: getSub('visitIntent')?.valueString,
    payerType: getSub('payerType')?.valueString,
    paymentMethod: getSub('paymentMethod')?.valueString,
    billingPerson: getSub('billingPerson')?.valueString,
    dependentName: getSub('dependentName')?.valueString,
    dependentRelationship: getSub('dependentRelationship')?.valueString,
    dependentPhone: getSub('dependentPhone')?.valueString,
    assignedClinician: getSub('assignedClinician')?.valueString,
    registrationSource: getSub('registrationSource')?.valueString,
    registrationAt: getSub('registrationAt')?.valueDateTime,
    performedBy: getSub('performedBy')?.valueString,
  };
}

async function createChiefComplaintObservation(
  medplum: MedplumClient,
  encounterId: string,
  patientRef: string,
  chiefComplaint: string,
  clinicId?: string
) {
  await validateAndCreate(medplum, withClinicIdentifier<Observation>({
    resourceType: 'Observation',
    status: 'final',
    subject: { reference: patientRef },
    encounter: { reference: `Encounter/${encounterId}` },
    code: {
      coding: [{ system: 'http://loinc.org', code: '8661-1', display: 'Chief complaint Narrative' }],
      text: 'Chief Complaint',
    },
    valueString: chiefComplaint,
  }, clinicId));
}

async function createVitalsObservations(
  medplum: MedplumClient,
  encounterId: string,
  patientRef: string,
  vitals: VitalSigns,
  clinicId?: string
) {
  const promises: Promise<any>[] = [];

  (Object.keys(vitals) as (keyof VitalSigns)[]).forEach((key) => {
    const value = vitals[key];
    if (typeof value !== 'number') return;
    const codeInfo = VITAL_CODES[key];
    const valueQuantity = codeInfo.quantityCode
      ? {
          value,
          unit: codeInfo.unit,
          system: 'http://unitsofmeasure.org',
          code: codeInfo.quantityCode,
        }
      : { value };

    promises.push(
      validateAndCreate(medplum, withClinicIdentifier<Observation>({
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: patientRef },
        encounter: { reference: `Encounter/${encounterId}` },
        code: {
          coding: [{ system: codeInfo.system, code: codeInfo.code, display: codeInfo.display }],
          text: codeInfo.display,
        },
        ...(key === 'painScore'
          ? { valueInteger: value }
          : { valueQuantity }),
      }, clinicId))
    );
  });

  await Promise.all(promises);
}

export async function saveTriageEncounter(
  patientId: string,
  triageData: Omit<TriageData, 'triageAt' | 'isTriaged'>,
  medplum: MedplumClient,
  clinicId?: string
): Promise<string> {
  const client = medplum;
  await assertPatientInClinic(client, clinicId, patientId);
  const clinicTenant = await resolveClinicTenant(client, clinicId);
  const existing = await getActiveTriageEncounter(patientId, client, clinicId);

  // Only reuse an encounter that belongs to today's visit. Historical encounters
  // (from previous days) must not be reused — their period.start falls outside
  // getTriageQueueForToday's date filter and the patient would never appear in queue.
  const todayMidnight = mytDayStart(new Date());
  const existingStartedToday = existing?.queueAddedAt
    ? new Date(existing.queueAddedAt) >= todayMidnight
    : false;
  const reusableEncounter = existingStartedToday && existing?.queueStatus !== 'completed' ? existing : null;

  const queueStatus: QueueStatus = triageData.visitIntent === 'otc' ? 'meds_and_bills' : 'waiting';
  const triageAtIso =
    reusableEncounter?.triage?.triageAt?.toString() ||
    reusableEncounter?.queueAddedAt?.toString() ||
    new Date().toISOString();

  const triagePayload = {
    ...triageData,
    visitIntent: triageData.visitIntent ?? reusableEncounter?.visitIntent,
    payerType: triageData.payerType ?? reusableEncounter?.payerType,
    paymentMethod: triageData.paymentMethod ?? reusableEncounter?.paymentMethod,
    billingPerson: triageData.billingPerson ?? reusableEncounter?.billingPerson,
    dependentName: triageData.dependentName ?? reusableEncounter?.dependentName,
    dependentRelationship: triageData.dependentRelationship ?? reusableEncounter?.dependentRelationship,
    dependentPhone: triageData.dependentPhone ?? reusableEncounter?.dependentPhone,
    assignedClinician: triageData.assignedClinician ?? reusableEncounter?.assignedClinician,
    registrationSource: triageData.registrationSource ?? reusableEncounter?.registrationSource,
    registrationAt: triageData.registrationAt ?? reusableEncounter?.registrationAt,
    performedBy: triageData.performedBy ?? reusableEncounter?.performedBy,
  };

  let encounterId: string;

  if (reusableEncounter?.id) {
    const encounter = await client.readResource('Encounter', reusableEncounter.id, { cache: 'no-cache' });
    assertEncounterBelongsToClinic(encounter, clinicTenant);
    if (toTriageSummary(encounter).queueStatus === 'completed') throw new ConflictError('This visit just completed. Submit again to start a new visit.');
    const otherExtensions =
      (encounter.extension || []).filter((ext: any) => ext.url !== TRIAGE_ENCOUNTER_EXTENSION_URL);

    const updatedEncounter = await client.updateResource(withClinicIdentifier(
      {
        ...encounter,
        status: 'triaged' as const,
        reasonCode: [{ text: triagePayload.chiefComplaint }],
        period: {
          ...(encounter.period || {}),
          start: encounter.period?.start || triageAtIso,
        },
        priority: {
          coding: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/v3-ActPriority',
              code: String(triagePayload.triageLevel),
              display: `Triage Level ${triagePayload.triageLevel}`,
            },
          ],
        },
        extension: [...otherExtensions, buildTriageExtension(triagePayload, triageAtIso, queueStatus)],
      },
      clinicId
    ), encounterUpdateOptions(encounter));
    await assignResourceToClinicTenant(client, 'Encounter', updatedEncounter, clinicTenant);
    encounterId = updatedEncounter.id!;
  } else {
    const encounter = await validateAndCreate(client, {
      resourceType: 'Encounter',
      status: 'triaged' as const,
      reasonCode: [{ text: triagePayload.chiefComplaint }],
      class: {
        system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
        code: 'AMB',
        display: 'ambulatory',
      },
      subject: { reference: `Patient/${patientId}` },
      period: { start: triageAtIso },
      priority: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/v3-ActPriority',
            code: String(triagePayload.triageLevel),
            display: `Triage Level ${triagePayload.triageLevel}`,
          },
        ],
      },
      extension: [buildTriageExtension(triagePayload, triageAtIso, queueStatus)],
      ...clinicEncounterScope(clinicTenant),
    });
    await assignResourceToClinicTenant(client, 'Encounter', encounter, clinicTenant);
    encounterId = encounter.id!;
  }

  await createChiefComplaintObservation(client, encounterId, `Patient/${patientId}`, triagePayload.chiefComplaint, clinicId);
  await createVitalsObservations(client, encounterId, `Patient/${patientId}`, triagePayload.vitalSigns || {}, clinicId);
  return encounterId;
}

export async function checkInPatientInTriage(
  patientId: string,
  chiefComplaint?: string,
  metadata?: {
    visitIntent?: string;
    payerType?: string;
    paymentMethod?: string;
    assignedClinician?: string;
    billingPerson?: string;
    dependentName?: string;
    dependentRelationship?: string;
    dependentPhone?: string;
    registrationSource?: string;
    registrationAt?: string;
    performedBy?: string;
  },
  medplum?: MedplumClient,
  clinicId?: string
): Promise<string> {
  const client = medplum ?? (await getAdminMedplum());
  await assertPatientInClinic(client, clinicId, patientId);
  const clinicTenant = await resolveClinicTenant(client, clinicId);
  const existing = await getActiveTriageEncounter(patientId, client, clinicId);

  // Reuse only genuinely active visits. Historical finished encounters should not
  // be resurrected for a new walk-in, otherwise the patient never appears in
  // today's queue because the old encounter keeps its historical timestamps.
  if (
    existing &&
    existing.queueStatus &&
    existing.queueStatus !== 'completed'
  ) {
    if (existing.queueStatus === 'meds_and_bills') {
      return existing.id;
    }
    await updateQueueStatusForPatient(patientId, 'arrived', client, clinicId);
    return existing.id;
  }

  const queueAddedAtIso = new Date().toISOString();
  const checkInMetadataExt = buildCheckInMetadataExtension(
    metadata?.visitIntent,
    metadata?.payerType,
    metadata?.paymentMethod,
    metadata?.assignedClinician,
    metadata?.billingPerson,
    metadata?.dependentName,
    metadata?.dependentRelationship,
    metadata?.dependentPhone,
    metadata?.registrationSource,
    metadata?.registrationAt,
    metadata?.performedBy
  );
  const encounter = await validateAndCreate(client, {
    resourceType: 'Encounter',
    status: 'arrived',
    reasonCode: chiefComplaint ? [{ text: chiefComplaint }] : undefined,
    class: {
      system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
      code: 'AMB',
      display: 'ambulatory',
    },
    subject: { reference: `Patient/${patientId}` },
    period: { start: queueAddedAtIso },
    extension: [buildQueueOnlyExtension('arrived', queueAddedAtIso), ...checkInMetadataExt],
    ...clinicEncounterScope(clinicTenant),
  });
  await assignResourceToClinicTenant(client, 'Encounter', encounter, clinicTenant);

  if (chiefComplaint) {
    await createChiefComplaintObservation(client, encounter.id!, `Patient/${patientId}`, chiefComplaint, clinicId);
  }

  return encounter.id!;
}

export async function updateTriageEncounter(
  patientId: string,
  triageData: Partial<TriageData>,
  medplum: MedplumClient,
  clinicId?: string
): Promise<void> {
  const client = medplum;
  const clinicTenant = await resolveClinicTenant(client, clinicId);
  const existing = await getActiveTriageEncounter(patientId, client, clinicId);

  if (!existing) {
    throw new Error('No active triage encounter found to update');
  }

  const encounter = await client.readResource('Encounter', existing.id);
  assertEncounterBelongsToClinic(encounter, clinicTenant);
  const triageExt = buildTriageExtension(
    {
      triageLevel: triageData.triageLevel ?? existing.triage?.triageLevel ?? 3,
      chiefComplaint: triageData.chiefComplaint ?? existing.triage?.chiefComplaint ?? '',
      vitalSigns: triageData.vitalSigns ?? existing.triage?.vitalSigns ?? {},
      visitIntent: triageData.visitIntent ?? existing.visitIntent,
      payerType: triageData.payerType ?? existing.payerType,
      paymentMethod: triageData.paymentMethod ?? existing.paymentMethod,
      billingPerson: triageData.billingPerson ?? existing.billingPerson,
      dependentName: triageData.dependentName ?? existing.dependentName,
      dependentRelationship: triageData.dependentRelationship ?? existing.dependentRelationship,
      dependentPhone: triageData.dependentPhone ?? existing.dependentPhone,
      assignedClinician: triageData.assignedClinician ?? existing.assignedClinician,
      registrationSource: triageData.registrationSource ?? existing.registrationSource,
      registrationAt: triageData.registrationAt ?? existing.registrationAt,
      performedBy: triageData.performedBy ?? existing.performedBy,
      triageNotes: triageData.triageNotes ?? existing.triage?.triageNotes,
      redFlags: triageData.redFlags ?? existing.triage?.redFlags,
      triageBy: triageData.triageBy ?? existing.triage?.triageBy,
    },
    existing.triage?.triageAt?.toString() || new Date().toISOString(),
    existing.queueStatus ?? 'waiting'
  );

  const otherExtensions = (encounter as any).extension?.filter((ext: any) => ext.url !== TRIAGE_ENCOUNTER_EXTENSION_URL) || [];

  const updatedEncounter = await client.updateResource(withClinicIdentifier(
    {
      ...(encounter as any),
      extension: [...otherExtensions, triageExt],
    },
    clinicId
  ));
  await assignResourceToClinicTenant(client, 'Encounter', updatedEncounter, clinicTenant);
}

export async function updateQueueStatusForPatient(
  patientId: string,
  status: QueueStatus | null,
  medplum?: MedplumClient,
  clinicId?: string,
  visitId?: string,
): Promise<void> {
  const client = medplum ?? (await getAdminMedplum());
  const clinicTenant = await resolveClinicTenant(client, clinicId);
  const visit = visitId && clinicId
    ? await client.searchOne('Encounter', {
        _id: visitId, subject: `Patient/${patientId}`, identifier: `clinic|${clinicId}`,
      }, { cache: 'no-cache' })
    : undefined;
  if (visitId && (!visit || !clinicId || !hasOnlyClinicIdentifiers(visit, clinicId) ||
    !isTriageEncounter(visit) || visit.subject?.reference !== `Patient/${patientId}`)) {
    throw new NotFoundError('Visit not found.');
  }
  const existing = visit ? toTriageSummary(visit) : await getActiveTriageEncounter(patientId, client, clinicId);

  if (!existing) {
    if (status === 'arrived') {
      await checkInPatientInTriage(patientId, undefined, undefined, client, clinicId);
      return;
    }
    throw new Error('No active triage encounter found');
  }

  const encounter = visit ?? await client.readResource('Encounter', existing.id, { cache: 'no-cache' });
  assertEncounterBelongsToClinic(encounter, clinicTenant);
  if ((visitId || status === 'completed') && toTriageSummary(encounter).queueStatus === 'completed') return;
  const newStatus = encounterStatusFromQueue(status);
  if (!newStatus) {
    // If clearing status, mark encounter finished and drop queue extension fields
    encounter.status = 'finished';
  } else {
    encounter.status = newStatus;
    if (newStatus === 'finished') {
      encounter.period = encounter.period || {};
      encounter.period.end = new Date().toISOString();
    }
  }

  const extensions = encounter.extension || [];
  const triageExtIndex = extensions.findIndex((ext: any) => ext.url === TRIAGE_ENCOUNTER_EXTENSION_URL);
  const triageExt: any =
    triageExtIndex >= 0
      ? { ...extensions[triageExtIndex], extension: [...(extensions[triageExtIndex].extension || [])] }
      : { url: TRIAGE_ENCOUNTER_EXTENSION_URL, extension: [] };

  const setSub = (url: string, entry: any | null) => {
    const idx = triageExt.extension.findIndex((e: any) => e.url === url);
    if (entry === null) {
      if (idx >= 0) triageExt.extension.splice(idx, 1);
      return;
    }
    if (idx >= 0) {
      triageExt.extension[idx] = entry;
    } else {
      triageExt.extension.push(entry);
    }
  };

  const nowIso = new Date().toISOString();

  if (status) {
    setSub('queueStatus', { url: 'queueStatus', valueString: status });
    setSub('queueAddedAt', { url: 'queueAddedAt', valueDateTime: existing.queueAddedAt || nowIso });
    if (status === 'arrived') {
      setSub('isTriaged', { url: 'isTriaged', valueBoolean: false });
    }
  } else {
    setSub('queueStatus', null);
    setSub('queueAddedAt', null);
  }

  const newExtensions = [...extensions];
  if (triageExtIndex >= 0) {
    newExtensions[triageExtIndex] = triageExt;
  } else {
    newExtensions.push(triageExt);
  }

  const updatedEncounter = await client.updateResource(withClinicIdentifier(
    {
      ...encounter,
      extension: newExtensions,
    },
    clinicId
  ), encounterUpdateOptions(encounter));
  await assignResourceToClinicTenant(client, 'Encounter', updatedEncounter, clinicTenant);
}

function encounterUpdateOptions(encounter: Encounter) {
  const version = encounter.meta?.versionId;
  return version ? { headers: { 'If-Match': `W/"${version}"` } } : undefined;
}

export async function completeQueueVisit(
  client: MedplumClient, clinicId: string, patientId: string, consultationId: string,
): Promise<void> {
  const consultation = await client.readResource('Encounter', consultationId, { cache: 'no-cache' });
  if (!hasOnlyClinicIdentifiers(consultation, clinicId) || consultation.subject?.reference !== `Patient/${patientId}`) {
    throw new NotFoundError('Consultation not found.');
  }
  let visitId = consultation.partOf?.reference?.match(/^Encounter\/([A-Za-z0-9.-]+)$/)?.[1];
  if (isTriageEncounter(consultation)) visitId = consultationId; // OTC checkout
  if (!visitId && consultation.period?.start) {
    // Legacy consultations have no parent. Never close a visit that began after they were signed.
    const signedAt = Date.parse(consultation.period.start);
    const dayStart = mytDayStart(new Date(signedAt)).getTime();
    const visits = await client.searchResources('Encounter', {
      subject: `Patient/${patientId}`,
      identifier: `clinic|${clinicId}`,
      status: 'arrived,triaged,in-progress,finished',
      date: `le${consultation.period.start}`,
      _sort: '-date',
      _count: '20',
    }, { cache: 'no-cache' });
    visitId = visits.find((visit) => {
      const startedAt = Date.parse(visit.period?.start ?? '');
      return isTriageEncounter(visit) && visit.subject?.reference === `Patient/${patientId}` &&
        hasOnlyClinicIdentifiers(visit, clinicId) && startedAt >= dayStart && startedAt <= signedAt;
    })?.id;
  }
  if (visitId) await updateQueueStatusForPatient(patientId, 'completed', client, clinicId, visitId);
}

export async function getActiveTriageEncounter(
  patientId: string,
  medplum: MedplumClient,
  clinicId?: string | null
): Promise<TriageSummary & { id: string } | null> {
  const client = medplum;
  // Fetch a small batch so we can skip consultation Encounters (status=finished,
  // no triage extension) that sort ahead of the real triage Encounter after a
  // consultation is saved. Tenant lookup runs concurrently with the search (Task 537).
  const [clinicTenant, encounters] = await Promise.all([
    resolveClinicTenantMemo(client, clinicId),
    client.searchResources('Encounter', {
      subject: `Patient/${patientId}`,
      status: 'arrived,triaged,in-progress,finished',
      _count: '10',
      _sort: '-date',
      ...(clinicId ? { identifier: `${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}` } : {}),
    }, { cache: 'no-cache' }),
  ]);

  if (!encounters?.length) return null;
  const encounter = encounters.find((enc) => isTriageEncounter(enc) &&
    resourceMatchesClinicTenant(enc, clinicTenant?.clinicId));
  return encounter ? toTriageSummary(encounter) : null;
}

function isTriageEncounter(encounter: Encounter): boolean {
  return Boolean(encounter.extension?.some((ext) => ext.url === TRIAGE_ENCOUNTER_EXTENSION_URL));
}

function toTriageSummary(encounter: Encounter): TriageSummary & { id: string } {
  const parsed = parseTriageExtension(encounter.extension);

  return {
    ...parsed,
    encounterId: encounter.id,
    id: encounter.id!,
    checkInComplaint: encounter.reasonCode?.[0]?.text ?? parsed.triage?.chiefComplaint,
    queueStatus: parsed.queueStatus ?? queueStatusFromEncounter(encounter.status),
    queueAddedAt: parsed.queueAddedAt
      ? new Date(parsed.queueAddedAt).toISOString()
      : encounter.period?.start
      ? new Date(encounter.period.start).toISOString()
      : null,
  };
}

export async function getTriageForPatient(
  patientId: string,
  medplum?: MedplumClient,
  clinicId?: string | null
): Promise<TriageSummary> {
  const client = medplum ?? (await getAdminMedplum());
  const existing = await getActiveTriageEncounter(patientId, client, clinicId);
  if (!existing) return {};
  return existing;
}

const TRIAGE_QUEUE_MAX_PAGES = 50;

export async function getTriageQueueForToday(
  limit = 200,
  medplum: MedplumClient,
  clinicId?: string
): Promise<SavedPatient[]> {
  const client = medplum;
  // Clinic calendar day (MYT): the server runs in UTC, where "today" starts at 08:00 MYT.
  const start = mytDayStart(new Date());
  const end = addDays(start, 1);

  const startIso = start.toISOString();
  const endIso = end.toISOString();

  // Always scope by clinic. If clinicId is absent, return empty rather than
  // leaking all clinics' data — callers must supply a clinic scope.
  if (!clinicId) {
    console.warn('[getTriageQueueForToday] called without clinicId — returning empty to prevent cross-clinic leak');
    return [];
  }
  // Page through ALL of today's clinic encounters (not just the first page). Finished
  // encounters must stay in the query because "meds_and_bills" visits are stored as
  // status=finished but still belong in the queue; completed ones are dropped below.
  // `limit` is the page size; the safety cap bounds total pages and logs if hit.
  const pageSize = Math.max(1, Math.min(limit, 200));
  const query =
    `status=arrived,triaged,in-progress,finished` +
    `&date=ge${startIso}&date=lt${endIso}` +
    `&_count=${pageSize}&_sort=date` +
    `&identifier=${encodeURIComponent(`${CLINIC_IDENTIFIER_SYSTEM}|${clinicId}`)}` +
    `&_include=Encounter:subject`;

  // The first search already carries the clinic identifier. Resolve account ownership alongside it
  // and enforce it before walking the result or reading any referenced patients.
  const [clinicTenant, firstBundle] = await Promise.all([
    resolveClinicTenant(client, clinicId),
    client.search('Encounter', query),
  ]);
  if (!clinicTenant) return [];

  const bundleResources: any[] = [];
  let bundle = firstBundle as any;
  let pages = 1;
  for (;;) {
    for (const entry of bundle.entry ?? []) if (entry.resource) bundleResources.push(entry.resource);
    const nextUrl = bundle.link?.find((l: any) => l.relation === 'next')?.url as string | undefined;
    if (!nextUrl) break;
    if (pages >= TRIAGE_QUEUE_MAX_PAGES) {
      console.error(
        `[getTriageQueueForToday] safety cap hit (${TRIAGE_QUEUE_MAX_PAGES} pages x ${pageSize}) for clinic '${clinicId}' — queue may be incomplete`
      );
      break;
    }
    bundle = (await client.get(nextUrl)) as any;
    pages += 1;
  }
  const encounters = bundleResources.filter((resource: any) => resource.resourceType === 'Encounter') as any[];
  const includedPatients = new Map(
    bundleResources
      .filter((resource: any) => resource.resourceType === 'Patient' && resource.id && patientBelongsToClinic(resource, clinicTenant))
      .map((patient: any) => [patient.id, fhirPatientToPatientData(patient)])
  );

  const validEncounters = encounters.filter((encounter) => {
    try {
      assertEncounterBelongsToClinic(encounter, clinicTenant);
      return true;
    } catch {
      return false;
    }
  });

  // Allocate positions in check-in order, including completed visits. Sorting the active
  // rows by urgency or removing a completed row must not recycle its number.
  const visits = validEncounters
    .filter((encounter) => isTriageEncounter(encounter) || encounter.status !== 'finished' && !encounter.partOf)
    .sort((a, b) => String(a.period?.start ?? '').localeCompare(String(b.period?.start ?? '')) ||
      String(a.id).localeCompare(String(b.id)));
  const results = await Promise.allSettled(
    visits.map(async (encounter, index) => {
      const parsed = parseTriageExtension(encounter.extension);
      const queueStatus = parsed.queueStatus ?? queueStatusFromEncounter(encounter.status);
      if (!queueStatus || queueStatus === 'completed') return null;
      const subjectRef: string = encounter.subject?.reference || '';
      const patientId = subjectRef.replace('Patient/', '');
      if (!patientId) return null;

      const patient =
        includedPatients.get(patientId) ??
        (await getPatientFromMedplum(patientId, clinicId, client, { includeMedicalHistory: false }));
      if (!patient) return null;

      const queueAddedAtIso = (parsed.queueAddedAt ?? encounter.period?.start ?? null)
        ? new Date(parsed.queueAddedAt ?? encounter.period?.start).toISOString()
        : null;
      return {
        ...patient,
        triage: parsed.triage,
        queueStatus,
        queueAddedAt: queueAddedAtIso,
        queueNumber: index + 1,
        visitIntent: parsed.visitIntent,
        payerType: parsed.payerType,
        paymentMethod: parsed.paymentMethod,
        billingPerson: parsed.billingPerson,
        dependentName: parsed.dependentName,
        dependentRelationship: parsed.dependentRelationship,
        dependentPhone: parsed.dependentPhone,
        assignedClinician: parsed.assignedClinician,
        registrationSource: parsed.registrationSource,
        registrationAt: parsed.registrationAt,
        performedBy: parsed.performedBy,
      } as SavedPatient;
    })
  );

  const patients: SavedPatient[] = results
    .filter((r): r is PromiseFulfilledResult<SavedPatient> => r.status === 'fulfilled' && r.value !== null)
    .map((r) => r.value);

  const uniquePatients = Array.from(
    patients.reduce((byPatientId, patient) => {
      const existing = byPatientId.get(patient.id);
      if (!existing) {
        byPatientId.set(patient.id, patient);
        return byPatientId;
      }

      const existingTime = existing.queueAddedAt ? new Date(existing.queueAddedAt).getTime() : 0;
      const patientTime = patient.queueAddedAt ? new Date(patient.queueAddedAt).getTime() : 0;
      byPatientId.set(patient.id, patientTime >= existingTime ? patient : existing);
      return byPatientId;
    }, new Map<string, SavedPatient>()).values()
  );

  return uniquePatients
    .sort((a, b) => {
      const aTriaged = Boolean((a as any).triage?.isTriaged);
      const bTriaged = Boolean((b as any).triage?.isTriaged);

      // triaged patients first, arrivals next
      if (aTriaged !== bTriaged) {
        return aTriaged ? -1 : 1;
      }

      const aLevel = (a as any).triage?.triageLevel ?? 6; // arrivals without triage sink below triaged
      const bLevel = (b as any).triage?.triageLevel ?? 6;
      if (aLevel !== bLevel) return aLevel - bLevel;

      const aTime = (a as any).queueAddedAt ? new Date((a as any).queueAddedAt).getTime() : 0;
      const bTime = (b as any).queueAddedAt ? new Date((b as any).queueAddedAt).getTime() : 0;
      return aTime - bTime;
    });
}

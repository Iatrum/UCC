import { afterAll, afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import type { MedplumClient } from "@medplum/core";
import { NextRequest } from "next/server";
import { ForbiddenError } from "@/lib/server/route-helpers";

// Fake data only. Production runs in UTC; the clinic day is MYT.
process.env.TZ = "UTC";

const clinicTag = [{ system: "clinic", value: "clinic-a" }];
const clone = <T>(value: T): T => structuredClone(value);

function makeFake(seed: any[] = []) {
  const db = new Map<string, any>(seed.map((r) => [`${r.resourceType}/${r.id}`, clone(r)]));
  const searches: { type: string; query: any }[] = [];
  let next = 0;
  const fake: any = {
    db, searches, failCreate: (_r: any) => false,
    list: (type: string) => [...db.values()].filter((r) => r.resourceType === type),
    async readResource(type: string, id: string) {
      if (type === "Organization") return { resourceType: type, id };
      const found = db.get(`${type}/${id}`);
      if (!found) throw new Error(`missing ${type}/${id}`);
      return clone(found);
    },
    async searchOne(type: string) { return type === "HealthcareService" ? { resourceType: type, id: "hs-a" } : undefined; },
    async searchResources(type: string, query: any) {
      searches.push({ type, query });
      return fake.list(type).filter((r: any) => (!query?.patient || r.patient?.reference === query.patient)
        && (!query?.encounter || r.encounter?.reference === query.encounter)).map(clone);
    },
    async search(type: string, query: string) { searches.push({ type, query }); return { resourceType: "Bundle", entry: [] }; },
    async createResource(r: any) {
      if (fake.failCreate(r)) throw new Error("network lost");
      const saved = { ...clone(r), id: `new-${++next}` };
      db.set(`${r.resourceType}/${saved.id}`, saved);
      return clone(saved);
    },
    async updateResource(r: any) { db.set(`${r.resourceType}/${r.id}`, clone(r)); return clone(r); },
    async deleteResource(type: string, id: string) { db.delete(`${type}/${id}`); },
    async post() { return {}; },
  };
  return fake;
}

let admin = false;
const saved: any[] = [];
const realAuth = { ...(await import("@/lib/server/medplum-auth")) };
const realAdmin = { ...(await import("@/lib/server/medplum-admin")) };
const orgFake: any = makeFake();
const realAdminService = { ...(await import("@/lib/fhir/admin-service")) };
mock.module("@/lib/server/medplum-admin", () => ({ ...realAdmin, getAdminMedplum: async () => orgFake }));
mock.module("@/lib/fhir/admin-service", () => ({
  ...realAdminService,
  getParentOrganizationFromMedplum: async () => ({ id: "parent", name: "Fake Group" }),
  updateParentOrganizationInMedplum: async (id: string, input: any) => { saved.push(input); return { id, ...input }; },
}));
mock.module("@/lib/server/medplum-auth", () => ({
  ...realAuth,
  requireClinicAuth: async () => ({ medplum: orgFake, clinicId: "clinic-a" }),
  isPlatformAdmin: async () => admin,
  requirePlatformAdmin: async () => {
    if (!admin) throw new ForbiddenError("Platform admin access required.");
    return orgFake;
  },
}));

const { getPatientFromMedplum, updatePatientInMedplum } = await import("../../lib/fhir/patient-service");
const { updateConsultationInMedplum } = await import("../../lib/fhir/consultation-service");
const { buildAppointmentReminderMessage } = await import("../../lib/fhir/communication-service");
const { getTriageQueueForToday } = await import("../../lib/fhir/triage-service");
const { getUpcomingAppointmentsForClinic } = await import("../../lib/fhir/appointment-service");
const { diffAllergies } = await import("../../lib/patients/allergy-edit");
const organization = await import("../../app/api/organization/route");

afterEach(() => { setSystemTime(); admin = false; saved.length = 0; });
afterAll(() => {
  mock.module("@/lib/server/medplum-auth", () => realAuth);
  mock.module("@/lib/server/medplum-admin", () => realAdmin);
  mock.module("@/lib/fhir/admin-service", () => realAdminService);
});

const patient = {
  resourceType: "Patient", id: "p-a", identifier: clinicTag, name: [{ text: "Fake Patient" }], gender: "female",
  contact: [{ name: { text: "Old Contact" }, telecom: [{ system: "phone", value: "0110000000" }] }],
};
const allergy = (id: string, text: string, status = "active") => ({
  resourceType: "AllergyIntolerance", id, identifier: clinicTag, patient: { reference: "Patient/p-a" },
  code: { text }, clinicalStatus: { coding: [{ code: status }] },
});
const names = async (fake: any) =>
  (await getPatientFromMedplum("p-a", "clinic-a", fake as MedplumClient))!.medicalHistory!.allergies.sort();

describe("editing a patient saves allergies and the emergency contact", () => {
  test("a new allergy is stored for the clinic and shown again", async () => {
    const fake = makeFake([patient, allergy("a1", "Latex")]);
    await updatePatientInMedplum("p-a", { medicalHistory: { allergies: ["Penicillin", "latex"] } } as any, "clinic-a", fake);
    expect(await names(fake)).toEqual(["Latex", "Penicillin"]);
    expect(fake.list("AllergyIntolerance").find((a: any) => a.code.text === "Penicillin").identifier).toContainEqual(clinicTag[0]);
  });

  test("only a removed allergy is retired, and its record is kept", async () => {
    const fake = makeFake([patient, allergy("a1", "Latex"), allergy("a2", "Added by a colleague")]);
    await updatePatientInMedplum("p-a", { medicalHistory: { allergies: [] }, removedAllergies: ["Latex"] } as any, "clinic-a", fake);
    expect(await names(fake)).toEqual(["Added by a colleague"]);
    expect(fake.db.get("AllergyIntolerance/a1").clinicalStatus.coding[0].code).toBe("inactive");
  });

  test("a failed allergy save is reported, not swallowed", async () => {
    const fake = makeFake([patient]);
    fake.failCreate = (r: any) => r.resourceType === "AllergyIntolerance";
    await expect(updatePatientInMedplum("p-a", { medicalHistory: { allergies: ["Penicillin"] } } as any, "clinic-a", fake)).rejects.toThrow("network lost");
  });

  test("emergency contact is replaced, cleared with null, and untouched when absent", async () => {
    const fake = makeFake([patient]);
    const contact = () => fake.db.get("Patient/p-a").contact;
    await updatePatientInMedplum("p-a", { phone: "0123456789" }, "clinic-a", fake);
    expect(contact()[0].name.text).toBe("Old Contact");
    await updatePatientInMedplum("p-a", { emergencyContact: { name: "New Contact", relationship: "Sister", phone: "0129999999" } }, "clinic-a", fake);
    expect(contact()).toEqual([{ name: { text: "New Contact" }, relationship: [{ text: "Sister" }], telecom: [{ system: "phone", value: "0129999999" }] }]);
    await updatePatientInMedplum("p-a", { emergencyContact: null } as any, "clinic-a", fake);
    expect(contact()).toBeUndefined();
  });

  test("form diff: unchanged text changes nothing, commas in a stored name are safe", () => {
    expect(diffAllergies(["Penicillin, severe", "Latex"], "Penicillin, severe, Latex")).toEqual({ added: [], removed: [] });
    expect(diffAllergies(["Latex"], "latex, Aspirin, aspirin")).toEqual({ added: ["Aspirin"], removed: [] });
    expect(diffAllergies(["Latex", "Aspirin"], "Aspirin")).toEqual({ added: [], removed: ["Latex"] });
  });
});

describe("clinic time is MYT on a UTC server", () => {
  test("appointment reminder shows the clinic time", () => {
    const text = buildAppointmentReminderMessage({ patientName: "Fake", appointmentDate: "2027-01-05T02:00:00Z" });
    expect(text).toMatch(/10:00\s?am/i);
  });

  test("a 07:30 MYT check-in is still in the queue at 08:30 MYT, and yesterday is not", async () => {
    setSystemTime(new Date("2027-01-05T00:30:00Z"));
    const fake = makeFake();
    await getTriageQueueForToday(200, fake, "clinic-a");
    const query = fake.searches.find((s: any) => s.type === "Encounter").query;
    expect(query).toContain("date=ge2027-01-04T16:00:00.000Z");
    expect(query).toContain("date=lt2027-01-05T16:00:00.000Z");
  });

  test("upcoming appointments start at clinic midnight", async () => {
    setSystemTime(new Date("2027-01-04T20:00:00Z")); // 04:00 MYT on 5 Jan
    const fake = makeFake();
    await getUpcomingAppointmentsForClinic(fake, "clinic-a");
    expect(fake.searches.find((s: any) => s.type === "Appointment").query.date).toBe("ge2027-01-04T16:00:00.000Z");
  });
});

describe("editing orders never loses the recorded ones", () => {
  const encounter = { resourceType: "Encounter", id: "enc-a", subject: { reference: "Patient/p-a" }, identifier: clinicTag };
  const old = (type: string, id: string) => ({ resourceType: type, id, encounter: { reference: "Encounter/enc-a" }, identifier: clinicTag });
  const rx = (name: string) => ({ medication: { name }, dosage: "1 tab", frequency: "OD", duration: "3 days" });

  for (const [type, updates] of [
    ["MedicationRequest", { prescriptions: [rx("Fake One"), rx("Fake Two")] }],
    ["Procedure", { procedures: [{ name: "Fake One" }, { name: "Fake Two" }] }],
  ] as const) {
    test(`${type}: a failure on the second item keeps the old list exactly`, async () => {
      const fake = makeFake([patient, encounter, old(type, "old-1"), old(type, "old-2")]);
      let count = 0;
      fake.failCreate = (r: any) => r.resourceType === type && ++count === 2;
      await expect(updateConsultationInMedplum("enc-a", updates as any, "clinic-a", fake)).rejects.toThrow("network lost");
      expect(fake.list(type).map((r: any) => r.id).sort()).toEqual(["old-1", "old-2"]);
    });

    test(`${type}: a successful edit replaces the old list`, async () => {
      const fake = makeFake([patient, encounter, old(type, "old-1")]);
      await updateConsultationInMedplum("enc-a", updates as any, "clinic-a", fake);
      expect(fake.list(type)).toHaveLength(2);
      expect(fake.db.has(`${type}/old-1`)).toBe(false);
    });
  }
});

describe("shared organisation details", () => {
  const put = () => organization.PUT(new NextRequest("http://fake/api/organization", { method: "PUT", body: JSON.stringify({ name: "Changed" }) }));

  test("clinic staff cannot change them", async () => {
    expect((await put()).status).toBe(403);
    expect(saved).toHaveLength(0);
    expect((await (await organization.GET(new NextRequest("http://fake/api/organization"))).json()).organization.canEdit).toBe(false);
  });

  test("a platform admin can", async () => {
    admin = true;
    expect((await put()).status).toBe(200);
    expect(saved[0].name).toBe("Changed");
  });
});

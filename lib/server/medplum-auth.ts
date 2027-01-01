/**
 * Server-side Medplum authentication helpers
 * For use in API routes, Server Components, and Server Actions
 */

import { MedplumClient, type ProfileResource } from '@medplum/core';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextRequest } from 'next/server';
import { REFRESH_COOKIE, SESSION_COOKIE } from '@/lib/server/cookie-constants';
import { AuthError, ClinicContextError, ForbiddenError } from '@/lib/server/route-helpers';
import { env } from '@/lib/env';
import { authMemo } from '@/lib/server/auth-memo';
import { isValidClinicId } from '@/lib/server/clinic-id';
// Re-export so callers can import getAdminMedplum from either file.
export { getAdminMedplum } from './medplum-admin';

const MAX_AGE_SECONDS = Number(process.env.AUTH_SESSION_MAX_AGE_SECONDS || 60 * 60 * 24 * 30);
const isProd = process.env.NODE_ENV === 'production';
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || undefined;
const MEDPLUM_BASE_URL = env.MEDPLUM_BASE_URL.replace(/\/$/, '');
const MEDPLUM_CLIENT_ID = env.MEDPLUM_CLIENT_ID || process.env.NEXT_PUBLIC_MEDPLUM_CLIENT_ID || '';

export function isLocalAuthDisabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_DISABLE_AUTH === 'true';
}

/**
 * Decode a JWT payload without verifying the signature — only used to read
 * the `exp` claim locally so we can reject obviously expired tokens before
 * touching the network.
 */
function getJwtExpiry(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8')
    );
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

type RefreshResult = {
  accessToken: string;
  refreshToken?: string;
};

function setSessionCookie(
  cookieStore: Awaited<ReturnType<typeof cookies>>,
  name: string,
  value: string,
  domain: string | undefined
): void {
  try {
    cookieStore.set(name, value, {
      httpOnly: true,
      secure: isProd,
      sameSite: 'lax',
      path: '/',
      maxAge: MAX_AGE_SECONDS,
      domain,
    });
  } catch {
    // Read-only cookie store contexts cannot persist rotations.
  }
}

function cookieDomainForRequest(req?: NextRequest): string | undefined {
  if (!COOKIE_DOMAIN || !req) {
    return COOKIE_DOMAIN;
  }

  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  const hostname = host?.split(':')[0] ?? '';
  if (hostname === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return undefined;
  }

  return COOKIE_DOMAIN;
}

async function refreshAccessToken(refreshToken: string): Promise<RefreshResult | null> {
  if (!MEDPLUM_CLIENT_ID) {
    return null;
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: MEDPLUM_CLIENT_ID,
  });

  const response = await fetch(`${MEDPLUM_BASE_URL}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    return null;
  }

  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload.access_token !== 'string') {
    return null;
  }

  return {
    accessToken: payload.access_token,
    refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : undefined,
  };
}

/**
 * Get authenticated Medplum client for the current user.
 *
 * Reads the access token from the Authorization header or the session cookie.
 * Does NOT make a Medplum API call — validation is lazy (the first FHIR
 * operation will fail with a clear error if the token is invalid).
 * Expired tokens are rejected immediately via local JWT decode.
 */
export async function getMedplumForRequest(req?: NextRequest): Promise<MedplumClient> {
  const medplum = new MedplumClient({ baseUrl: env.MEDPLUM_BASE_URL });
  const cookieStore = await cookies();

  let accessToken: string | null = null;
  let fromAuthHeader = false;

  if (req) {
    const authHeader = req.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      accessToken = authHeader.substring(7);
      fromAuthHeader = true;
    }

    if (!accessToken) {
      accessToken = req.cookies.get(SESSION_COOKIE)?.value || null;
    }
  }

  if (!accessToken) {
    accessToken = cookieStore.get(SESSION_COOKIE)?.value || null;
  }

  if (!accessToken) {
    throw new AuthError('No access token found. User not authenticated.');
  }

  // Reject expired tokens locally — no network round-trip required.
  const exp = getJwtExpiry(accessToken);
  if (exp !== null && exp < Math.floor(Date.now() / 1000)) {
    if (fromAuthHeader) {
      throw new AuthError('Session expired. Please sign in again.');
    }

    const refreshToken =
      req?.cookies.get(REFRESH_COOKIE)?.value || cookieStore.get(REFRESH_COOKIE)?.value || null;
    if (!refreshToken) {
      throw new AuthError('Session expired. Please sign in again.');
    }

    const refreshed = await refreshAccessToken(refreshToken);
    if (!refreshed) {
      throw new AuthError('Session expired. Please sign in again.');
    }

    accessToken = refreshed.accessToken;
    const cookieDomain = cookieDomainForRequest(req);
    setSessionCookie(cookieStore, SESSION_COOKIE, refreshed.accessToken, cookieDomain);
    if (refreshed.refreshToken) {
      setSessionCookie(cookieStore, REFRESH_COOKIE, refreshed.refreshToken, cookieDomain);
    }
  }

  medplum.setAccessToken(accessToken);
  return medplum;
}

type MeDetails = { profile: ProfileResource | undefined; admin: boolean };

/**
 * One GET /auth/me per access token (shared via authMemo, failures not cached). It carries both
 * the profile and the platform-admin flag, which used to cost two separate round trips.
 */
export function loadMe(medplum: MedplumClient): Promise<MeDetails> {
  const token = medplum.getAccessToken();
  const load = async (): Promise<MeDetails> => {
    const me = await medplum.get('auth/me');
    return {
      profile: (me?.profile as ProfileResource | undefined) ?? undefined,
      admin: me?.membership?.admin === true,
    };
  };
  return token ? authMemo.get(token, 'me', load) : load();
}

async function profileFor(medplum: MedplumClient): Promise<ProfileResource> {
  const { profile } = await loadMe(medplum);
  if (!profile) {
    throw new Error('No Medplum profile available');
  }
  return profile;
}

/**
 * Get the current user's Medplum profile.
 * Shares the single (memoised) GET /auth/me with the platform-admin check.
 */
export async function getCurrentProfile(req?: NextRequest): Promise<ProfileResource> {
  const medplum = await getMedplumForRequest(req);
  return profileFor(medplum);
}

export async function isPlatformAdmin(medplum: MedplumClient): Promise<boolean> {
  try {
    return (await loadMe(medplum)).admin;
  } catch {
    return false;
  }
}

async function resolveClinicOrganizationIds(
  medplum: MedplumClient,
  clinicId: string
): Promise<Set<string>> {
  const ids = new Set<string>();

  const organizations = await medplum.searchResources('Organization', {
    identifier: `clinic|${clinicId}`,
    _count: '10',
  });

  for (const org of organizations ?? []) {
    if (org.id) {
      ids.add(org.id);
    }
  }

  // If clinicId is already an Organization ID, allow direct matching as well.
  ids.add(clinicId);
  return ids;
}

async function checkClinicAssignment(
  medplum: MedplumClient,
  profile: ProfileResource,
  clinicId: string
): Promise<void> {
  if (await isPlatformAdmin(medplum)) {
    return;
  }

  if (profile.resourceType !== 'Practitioner' || !profile.id) {
    throw new AuthError('Clinic access is only available to assigned staff users.');
  }

  // Independent lookups: run them together instead of one after the other.
  const [allowedOrganizationIds, roles] = await Promise.all([
    resolveClinicOrganizationIds(medplum, clinicId),
    medplum.searchResources('PractitionerRole', {
      practitioner: `Practitioner/${profile.id}`,
      _count: '100',
    }),
  ]);

  const hasMatchingRole = (roles ?? []).some((role) => {
    const orgRef = role.organization?.reference;
    if (!orgRef?.startsWith('Organization/')) {
      return false;
    }
    const organizationId = orgRef.replace('Organization/', '');
    return allowedOrganizationIds.has(organizationId);
  });

  if (!hasMatchingRole) {
    throw new ForbiddenError(`You are not assigned to clinic '${clinicId}'.`);
  }
}

/**
 * Throws unless the caller may use `clinicId`. A successful check is shared for a few seconds per
 * (access token, clinic); denials and errors are never cached, so a newly granted role works at
 * once and a clinic can never be reached with another clinic's cached approval.
 */
export async function assertClinicAssignment(
  medplum: MedplumClient,
  profile: ProfileResource,
  clinicId: string
): Promise<void> {
  const token = medplum.getAccessToken();
  const run = () => checkClinicAssignment(medplum, profile, clinicId);
  if (!token) return run();
  await authMemo.get(token, `assign|${clinicId}`, async () => {
    await run();
    return true;
  });
}

/**
 * Check if user has a specific role.
 */
export async function hasRole(req: NextRequest, allowedRoles: string[]): Promise<boolean> {
  try {
    const profile = await getCurrentProfile(req);
    if (profile.resourceType === 'Practitioner') return true;
    if (profile.resourceType === 'Patient') return allowedRoles.includes('patient');
    return false;
  } catch {
    return false;
  }
}

/**
 * Get user's role string from a Medplum profile resource.
 */
export function getProfileRole(profile: ProfileResource): string {
  if (profile.resourceType === 'Practitioner') return 'practitioner';
  if (profile.resourceType === 'Patient') return 'patient';
  return 'user';
}

/** Require authentication — throws AuthError if not authenticated. */
export async function requireAuth(req?: NextRequest): Promise<MedplumClient> {
  return getMedplumForRequest(req);
}

/**
 * Require platform admin — throws AuthError if not authenticated,
 * ForbiddenError if authenticated but not a platform admin.
 */
export async function requirePlatformAdmin(req: NextRequest): Promise<MedplumClient> {
  const medplum = await getMedplumForRequest(req);
  if (!(await isPlatformAdmin(medplum))) {
    throw new ForbiddenError('Platform admin access required.');
  }
  return medplum;
}

/**
 * Page/layout variant of `requirePlatformAdmin` that uses `redirect()` so
 * visitors land on `/login` instead of an error boundary.
 *
 * - Not signed in -> `/login?next=<nextPath>`
 * - Signed in but not a platform admin -> `/login?error=admin_required&next=<nextPath>`
 */
export async function requirePlatformAdminPage(
  nextPath: string = '/admin'
): Promise<MedplumClient> {
  let medplum: MedplumClient;
  try {
    medplum = await getMedplumForRequest();
  } catch {
    redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  }
  if (!(await isPlatformAdmin(medplum))) {
    redirect(`/login?error=admin_required&next=${encodeURIComponent(nextPath)}`);
  }
  return medplum;
}

/**
 * Page/layout variant of `requireClinicAuth`.
 *
 * This prevents a domain-wide signed-in session from rendering the wrong
 * clinic shell before API routes get a chance to enforce clinic tenancy.
 */
export async function requireClinicPageAuth(
  nextPath: string = '/dashboard'
): Promise<{ medplum: MedplumClient; clinicId: string; profile: ProfileResource }> {
  let medplum: MedplumClient;
  let profile: ProfileResource;
  try {
    medplum = await getMedplumForRequest();
    profile = await profileFor(medplum);
  } catch {
    redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  }

  const { resolveClinicIdFromServerScope } = await import('@/lib/server/clinic');
  const clinicId = await resolveClinicIdFromServerScope();
  if (!clinicId) {
    redirect(`/login?error=clinic_required&next=${encodeURIComponent(nextPath)}`);
  }
  if (!isValidClinicId(clinicId)) {
    redirect(`/login?error=clinic_forbidden&next=${encodeURIComponent(nextPath)}`);
  }

  try {
    await assertClinicAssignment(medplum, profile, clinicId);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      redirect(`/login?error=clinic_forbidden&next=${encodeURIComponent(nextPath)}`);
    }
    if (error instanceof AuthError) {
      redirect(`/login?next=${encodeURIComponent(nextPath)}`);
    }
    throw error;
  }

  return { medplum, clinicId, profile };
}

/**
 * Convenience helper used by clinical routes: authenticates the request AND
 * resolves the clinic ID from header/cookie in a single call.
 */
export async function requireClinicAuth(
  req: NextRequest
): Promise<{ medplum: MedplumClient; clinicId: string }> {
  const { getClinicIdFromRequest } = await import('@/lib/server/clinic');

  if (isLocalAuthDisabled()) {
    const { getAdminMedplum } = await import('@/lib/server/medplum-admin');
    const clinicId =
      (await getClinicIdFromRequest(req)) ||
      process.env.LOCAL_AUTH_CLINIC_ID ||
      process.env.NEXT_PUBLIC_LOCAL_AUTH_CLINIC_ID;

    if (!clinicId) {
      throw new ClinicContextError(
        'Local auth is disabled, but no clinic context is configured. Set LOCAL_AUTH_CLINIC_ID in .env.local.'
      );
    }

    if (!isValidClinicId(clinicId)) {
      throw new ForbiddenError('Invalid clinic context.');
    }

    return {
      medplum: await getAdminMedplum(),
      clinicId,
    };
  }

  const [medplum, clinicId] = await Promise.all([
    getMedplumForRequest(req),
    getClinicIdFromRequest(req),
  ]);

  if (!clinicId) {
    throw new ClinicContextError(
      'No clinic context. Open the app from your clinic subdomain (for example clinic.example.com), or sign in again from localhost so a clinic can be selected.'
    );
  }

  // Fail closed (403) before the id reaches any search string: the clinic cookie is client-writable.
  if (!isValidClinicId(clinicId)) {
    throw new ForbiddenError('Invalid clinic context.');
  }

  const profile = await profileFor(medplum);
  await assertClinicAssignment(medplum, profile, clinicId);
  return { medplum, clinicId };
}

/** Optional authentication — returns null if not authenticated. */
export async function optionalAuth(req?: NextRequest): Promise<MedplumClient | null> {
  try {
    return await getMedplumForRequest(req);
  } catch {
    return null;
  }
}

// Never log raw SDK messages. They can contain credentials and object URLs.
const messages: ReadonlyMap<unknown, string> = new Map<unknown, string>([
  ['ERR_REQUIRE_ESM', 'CommonJS could not load an ES module.'],
  ['ERR_MODULE_NOT_FOUND', 'A Firebase dependency could not be resolved.'],
  ['MODULE_NOT_FOUND', 'A Firebase dependency could not be resolved.'],
  ['app/invalid-credential', 'Firebase service account is invalid.'],
  ['storage/invalid-emulator-host', 'Firebase Storage emulator host is invalid.'],
  ['storage/missing-dependencies', 'The Cloud Storage client could not be loaded.'],
  ['storage/invalid-argument', 'Firebase Storage configuration or request is invalid.'],
  [401, 'Firebase rejected the credentials.'],
  [403, 'Firebase denied access.'],
  [404, 'The Firebase resource was not found.'],
]);

export function logFirebaseError(context: string, error: unknown) {
  const details = error instanceof Error ? error as Error & { code?: unknown } : undefined;
  const code = details?.code;
  const message = messages.get(code);
  const knownName = details?.name === 'FirebaseError' || details?.name === 'TypeError' ||
    details?.name === 'SyntaxError' || details?.name === 'ApiError';
  console.warn(context, {
    name: knownName ? details.name : 'Error',
    code: message ? code : undefined,
    message: message ?? (details?.message === 'Firebase storage bucket is not configured'
      ? 'Firebase storage bucket is not configured'
      : 'Firebase operation failed.'),
  });
}

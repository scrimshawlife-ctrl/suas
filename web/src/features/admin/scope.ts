/**
 * The sidebar scope line for the environment class build info reports. STAGING is early
 * access with real users (R21.1, SUAS-specs 0.14.0); any other value shows no line.
 */
export function adminScopeLine(environment: unknown): string | undefined {
  if (environment === 'STAGING') return 'Scope: Early access.';
  if (environment === 'LOCAL') return 'Scope: Local development.';
  return undefined;
}

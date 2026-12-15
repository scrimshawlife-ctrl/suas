/** Only `enabled` marks a public demo build (R16). Framework-free, so vite.config.ts uses it too. */
export function isPublicDemoBuild(flag: string | undefined): boolean {
  return flag === 'enabled';
}

/**
 * This build's public demo flag. It gates the R16.3 sign-in acknowledgement; the demo build
 * shows no banner (R20.1, D-074, released in SUAS-specs 0.13.0).
 */
export function isPublicDemo(): boolean {
  return isPublicDemoBuild(import.meta.env.VITE_SUAS_PUBLIC_DEMO);
}

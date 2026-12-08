import { isPublicDemoBuild } from '../seo/demo-noindex';

/**
 * The public demo build flag. It gates the R16.3 sign-in acknowledgement (released in SUAS-specs
 * 0.11.0); the R16.4 banner is retired by R20.1 (D-074, proposed in SUAS-specs, not released).
 */
export function isPublicDemo(): boolean {
  return isPublicDemoBuild(import.meta.env.VITE_SUAS_PUBLIC_DEMO);
}

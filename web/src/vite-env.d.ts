/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** API origin when the SPA and API are on different origins. Unset means same origin. */
  readonly VITE_SUAS_API_BASE_URL?: string;
  /** "enabled" makes the build noindex with a disallow-all robots.txt (R21.2, SUAS-specs 0.14.0). */
  readonly VITE_SUAS_EARLY_ACCESS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

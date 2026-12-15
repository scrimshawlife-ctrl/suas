/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Shown in the EnvChip (for example "Synthetic demo data"). Unset means no chip. */
  readonly VITE_SUAS_ENV_LABEL?: string;
  /** API origin when the SPA and API are on different origins. Unset means same origin. */
  readonly VITE_SUAS_API_BASE_URL?: string;
  /**
   * "enabled" shows the sign-in acknowledgement (R16.3, released in SUAS-specs 0.11.0) and makes
   * the build noindex. The R16.4 banner is retired by R20.1 (D-074, released in SUAS-specs 0.13.0).
   */
  readonly VITE_SUAS_PUBLIC_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

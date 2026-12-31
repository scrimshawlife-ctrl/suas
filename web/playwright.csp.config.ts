import { defineConfig } from '@playwright/test';
import { API_PORT, WEB_PORT, WEB_URL, WS_PORT } from './e2e/config';
import base from './playwright.e2e.config';

/**
 * R23.8 gate for `webCspEnforce=true`: the e2e suite against the BUILT app, served by
 * `vite preview` with the deployed CSP enforced (vite.config.ts) and connect-src swapped for the
 * local API (same origin, /api proxy) and chat WebSocket. Any CSP console error fails the test.
 */
const OUT_DIR = 'e2e-results/csp-dist';
const [apiServer] = Array.isArray(base.webServer) ? base.webServer : [];
if (apiServer === undefined) throw new Error('playwright.e2e.config.ts must start the API first.');

export default defineConfig({
  ...base,
  webServer: [
    apiServer,
    {
      // A development-mode build (no HMR, no inline code) keeps the DEV-only admin MFA hint
      // the admin specs need. Its own outDir leaves web/dist, which infra deploys, alone.
      command:
        `npx vite build --mode development --outDir ${OUT_DIR} --emptyOutDir && ` +
        `npx vite preview --outDir ${OUT_DIR} --port ${String(WEB_PORT)}`,
      url: WEB_URL,
      timeout: 180_000,
      reuseExistingServer: false,
      env: {
        NODE_ENV: 'development',
        SUAS_API_PORT: String(API_PORT),
        SUAS_WEB_CSP_CONNECT_SRC: `'self' ws://127.0.0.1:${String(WS_PORT)}`,
      },
    },
  ],
});

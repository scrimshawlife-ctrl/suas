import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { WEB_PERMISSIONS_POLICY, webContentSecurityPolicy } from '../infra/lib/web-csp';
import { buildEnv, isEarlyAccessBuild, noindex } from './src/seo/early-access-noindex';

// The API's default SUAS_HTTP_PORT (.env.example); the e2e stack passes its own port.
const apiPort = process.env['SUAS_API_PORT'] ?? '3000';
// R23.8 gate (playwright.csp.config.ts): preview sends the deployed CSP, enforced, with this connect-src.
const cspConnectSrc = process.env['SUAS_WEB_CSP_CONNECT_SRC'];
const cspHeaders =
  cspConnectSrc === undefined
    ? undefined
    : {
        'Content-Security-Policy': webContentSecurityPolicy(cspConnectSrc),
        'Permissions-Policy': WEB_PERMISSIONS_POLICY,
      };

export default defineConfig(({ mode }) => ({
  // An early-access build (R21.2) stays out of search engines: noindex meta and robots.txt.
  plugins: [react(), tailwindcss(), noindex(isEarlyAccessBuild(buildEnv(mode, process.cwd())))],
  server: {
    host: '127.0.0.1',
    port: 5123,
    strictPort: true,
    // The Fastify server sends `script-src 'none'`, so the SPA is never served from it.
    proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } },
  },
  preview: { host: '127.0.0.1', port: 5123, strictPort: true, headers: cspHeaders },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
  },
}));

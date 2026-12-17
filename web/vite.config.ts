import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { buildEnv, isEarlyAccessBuild, noindex } from './src/seo/early-access-noindex';

// The API's default SUAS_HTTP_PORT (.env.example); the e2e stack passes its own port.
const apiPort = process.env['SUAS_API_PORT'] ?? '3000';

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
  preview: { host: '127.0.0.1', port: 5123, strictPort: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
  },
}));

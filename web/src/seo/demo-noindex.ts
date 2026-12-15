/**
 * Build-time only (vite.config.ts): an early-access build (`VITE_SUAS_EARLY_ACCESS=enabled`,
 * R21.2) must stay out of search engines. It gets a robots noindex
 * meta in index.html and a robots.txt that disallows every crawler. Any other build is
 * left unchanged, so a production build stays indexable.
 */

import { loadEnv, type Plugin } from 'vite';

export const ROBOTS_TXT = 'User-agent: *\nDisallow: /\n';

const NOINDEX_META = '<meta name="robots" content="noindex, nofollow" />';

/** index.html with one robots noindex meta just before `</head>`; throws if there is none. */
export function withNoindexMeta(html: string): string {
  if (html.includes(NOINDEX_META)) return html;
  if (!html.includes('</head>')) {
    throw new Error('noindex: index.html has no </head>, so the noindex meta cannot be added.');
  }
  return html.replace('</head>', `  ${NOINDEX_META}\n  </head>`);
}

export function noindex(enabled: boolean): Plugin {
  return {
    name: 'suas-noindex',
    transformIndexHtml(html: string) {
      return enabled ? withNoindexMeta(html) : html;
    },
    generateBundle() {
      if (enabled) {
        this.emitFile({ type: 'asset', fileName: 'robots.txt', source: ROBOTS_TXT });
      }
    },
  };
}

/** Only `enabled` marks an early-access build; the retired flag fails the build (R21.2). */
export function isEarlyAccessBuild(env: Record<string, string | undefined>): boolean {
  if (env['VITE_SUAS_PUBLIC_DEMO'] !== undefined) {
    throw new Error('VITE_SUAS_PUBLIC_DEMO is retired. Set VITE_SUAS_EARLY_ACCESS=enabled.');
  }
  return env['VITE_SUAS_EARLY_ACCESS'] === 'enabled';
}

/** The shell's variables with the `VITE_` values from the `.env*` files in `root` over them. */
export function buildEnv(
  mode: string,
  root: string,
  shell: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return { ...shell, ...loadEnv(mode, root, 'VITE_') };
}

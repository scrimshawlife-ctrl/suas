/**
 * Build-time only (vite.config.ts): a public demo build (`VITE_SUAS_PUBLIC_DEMO=enabled`,
 * R16) is synthetic STAGING and must stay out of search engines. It gets a robots noindex
 * meta in index.html and a robots.txt that disallows every crawler. Any other build is
 * left unchanged, so a production build stays indexable.
 */

import type { Plugin } from 'vite';

export const DEMO_ROBOTS_TXT = 'User-agent: *\nDisallow: /\n';

const NOINDEX_META = '<meta name="robots" content="noindex, nofollow" />';

/** index.html with one robots noindex meta just before `</head>`. */
export function withNoindexMeta(html: string): string {
  if (html.includes(NOINDEX_META)) return html;
  return html.replace('</head>', `  ${NOINDEX_META}\n  </head>`);
}

export function demoNoindex(enabled: boolean): Plugin {
  return {
    name: 'suas-demo-noindex',
    transformIndexHtml(html: string) {
      return enabled ? withNoindexMeta(html) : html;
    },
    generateBundle() {
      if (enabled) {
        this.emitFile({ type: 'asset', fileName: 'robots.txt', source: DEMO_ROBOTS_TXT });
      }
    },
  };
}

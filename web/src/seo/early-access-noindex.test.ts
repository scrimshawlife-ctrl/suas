import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ROBOTS_TXT,
  buildEnv,
  isEarlyAccessBuild,
  noindex,
  withNoindexMeta,
} from './early-access-noindex';

const HTML =
  '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <title>SUAS</title>\n  </head>\n  <body></body>\n</html>\n';
const META = '<meta name="robots" content="noindex, nofollow" />';

type Emit = (file: { type: string; fileName: string; source: string }) => void;
const transform = (plugin: ReturnType<typeof noindex>, html: string): string =>
  (plugin.transformIndexHtml as unknown as (html: string) => string)(html);
const bundle = (plugin: ReturnType<typeof noindex>, emitFile: Emit): void =>
  (plugin.generateBundle as unknown as (this: { emitFile: Emit }) => void).call({ emitFile });

describe('early-access builds are kept out of search engines', () => {
  it('adds one robots noindex meta inside <head>', () => {
    const html = withNoindexMeta(HTML);
    expect(html.split(META)).toHaveLength(2);
    expect(html.indexOf(META)).toBeLessThan(html.indexOf('</head>'));
    expect(withNoindexMeta(html)).toBe(html);
  });

  it('fails the build rather than ship a page without the meta when there is no </head>', () => {
    expect(() => withNoindexMeta('<html><body></body></html>')).toThrow(/<\/head>/);
  });

  it('disallows every crawler in robots.txt', () => {
    expect(ROBOTS_TXT).toBe('User-agent: *\nDisallow: /\n');
  });

  it('changes an early-access build only: noindex meta and robots.txt', () => {
    const emitFile = vi.fn();
    const on = noindex(true);
    expect(transform(on, HTML)).toContain(META);
    bundle(on, emitFile);
    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'robots.txt',
      source: ROBOTS_TXT,
    });

    const off = noindex(false);
    expect(transform(off, HTML)).toBe(HTML);
    const offEmit = vi.fn();
    bundle(off, offEmit);
    expect(offEmit).not.toHaveBeenCalled();
  });
});

describe('early-access build flag', () => {
  it('treats only VITE_SUAS_EARLY_ACCESS=enabled as an early-access build', () => {
    expect(isEarlyAccessBuild({ VITE_SUAS_EARLY_ACCESS: 'enabled' })).toBe(true);
    for (const value of ['true', '1', '', 'ENABLED', 'disabled', undefined]) {
      expect(isEarlyAccessBuild({ VITE_SUAS_EARLY_ACCESS: value })).toBe(false);
    }
  });

  it('fails on the retired VITE_SUAS_PUBLIC_DEMO, naming the new flag', () => {
    for (const value of ['enabled', 'disabled', '']) {
      expect(() =>
        isEarlyAccessBuild({ VITE_SUAS_PUBLIC_DEMO: value, VITE_SUAS_EARLY_ACCESS: 'enabled' }),
      ).toThrow(/VITE_SUAS_EARLY_ACCESS/);
    }
  });

  // A flag set only in web/.env* must count too, both to turn noindex on and to fail the build.
  it('reads the flags from .env files merged over the shell', () => {
    const root = mkdtempSync(join(tmpdir(), 'suas-web-env-'));
    try {
      writeFileSync(join(root, '.env'), 'VITE_SUAS_EARLY_ACCESS=enabled\n');
      expect(isEarlyAccessBuild(buildEnv('production', root, {}))).toBe(true);
      writeFileSync(join(root, '.env.production'), 'VITE_SUAS_PUBLIC_DEMO=enabled\n');
      expect(() => isEarlyAccessBuild(buildEnv('production', root, {}))).toThrow(
        /VITE_SUAS_EARLY_ACCESS/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { DEMO_ROBOTS_TXT, demoNoindex, isPublicDemoBuild, withNoindexMeta } from './demo-noindex';

const HTML =
  '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <title>SUAS</title>\n  </head>\n  <body></body>\n</html>\n';
const META = '<meta name="robots" content="noindex, nofollow" />';

type Emit = (file: { type: string; fileName: string; source: string }) => void;
const transform = (plugin: ReturnType<typeof demoNoindex>, html: string): string =>
  (plugin.transformIndexHtml as unknown as (html: string) => string)(html);
const bundle = (plugin: ReturnType<typeof demoNoindex>, emitFile: Emit): void =>
  (plugin.generateBundle as unknown as (this: { emitFile: Emit }) => void).call({ emitFile });

describe('public demo builds are kept out of search engines', () => {
  it('adds one robots noindex meta inside <head>', () => {
    const html = withNoindexMeta(HTML);
    expect(html.split(META)).toHaveLength(2);
    expect(html.indexOf(META)).toBeLessThan(html.indexOf('</head>'));
    expect(withNoindexMeta(html)).toBe(html);
  });

  it('fails the build rather than ship a page without the meta when there is no </head>', () => {
    expect(() => withNoindexMeta('<html><body></body></html>')).toThrow(/<\/head>/);
  });

  it('treats only VITE_SUAS_PUBLIC_DEMO=enabled as a demo build', () => {
    expect(isPublicDemoBuild('enabled')).toBe(true);
    for (const value of ['true', '1', '', 'ENABLED', 'disabled', undefined]) {
      expect(isPublicDemoBuild(value)).toBe(false);
    }
  });

  it('disallows every crawler in robots.txt', () => {
    expect(DEMO_ROBOTS_TXT).toBe('User-agent: *\nDisallow: /\n');
  });

  it('changes a demo build only: noindex meta and robots.txt', () => {
    const emitFile = vi.fn();
    const on = demoNoindex(true);
    expect(transform(on, HTML)).toContain(META);
    bundle(on, emitFile);
    expect(emitFile).toHaveBeenCalledWith({
      type: 'asset',
      fileName: 'robots.txt',
      source: DEMO_ROBOTS_TXT,
    });

    const off = demoNoindex(false);
    expect(transform(off, HTML)).toBe(HTML);
    const offEmit = vi.fn();
    bundle(off, offEmit);
    expect(offEmit).not.toHaveBeenCalled();
  });
});

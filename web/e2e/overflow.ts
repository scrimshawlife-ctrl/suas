/**
 * Element-level overflow check (cross/viewport-sweep): names what a page-level scrollWidth check
 * misses, such as text spilling past its card, a clipped field or a heading word split in two.
 */

import { expect, test, type Page } from '@playwright/test';

export type OverflowOptions = {
  /** Checks only this element's subtree (for example a dialog); the whole page by default. */
  root?: string;
};

/** Runs in the page: returns one line per problem. Self-contained, as page.evaluate needs. */
function findOverflow({ rootSelector, width }: { rootSelector: string; width: number }): string[] {
  const root = document.querySelector(rootSelector);
  if (root === null) return [`nothing matches ${rootSelector}`];
  const TOLERANCE = 1;
  const problems: string[] = [];
  const shown = new Set<Element>();
  const px = (n: number) => `${String(Math.round(n))} px`;
  const name = (el: Element): string => {
    const text = (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ');
    return `<${el.tagName.toLowerCase()}> "${text.trim().slice(0, 50)}"`;
  };
  // Visually hidden (sr-only and alike): a clipped box of at most 1×1 px.
  const visuallyHidden = (style: CSSStyleDeclaration, rect: DOMRect): boolean =>
    (style.position === 'absolute' && rect.width <= 1 && rect.height <= 1) ||
    style.clip === 'rect(0px, 0px, 0px, 0px)' ||
    style.clipPath === 'inset(50%)';
  const isScroller = (value: string) => value === 'auto' || value === 'scroll';
  const isFormControl = (el: Element) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);

  type Edge = { right: number; label: string };
  // The project's width, not clientWidth, which mobile WebKit grows to fit wide content.
  const viewport: Edge = { right: width, label: 'the viewport' };

  /** `bound`: the nearest clipping box or the viewport. `box`: the nearest block that shows overflow. */
  const walk = (el: Element, bound: Edge, box: Edge | undefined): void => {
    const style = getComputedStyle(el);
    if (style.display === 'none') return;
    const rect = el.getBoundingClientRect();
    if (visuallyHidden(style, rect)) return;
    // Out-of-flow boxes (badges, popovers) are placed on purpose; fixed ones answer to the viewport.
    const inFlow = style.position !== 'absolute' && style.position !== 'fixed';
    const own = style.position === 'fixed' ? viewport : bound;
    if (style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0) {
      shown.add(el);
      if (rect.right > own.right + TOLERANCE) {
        problems.push(
          `${name(el)} ends at ${px(rect.right)}, past ${own.label} at ${px(own.right)}`,
        );
      } else if (inFlow && box !== undefined && rect.right > box.right + TOLERANCE) {
        problems.push(
          `${name(el)} ends at ${px(rect.right)}, past ${box.label} at ${px(box.right)}`,
        );
      }
    }
    const block = !['inline', 'contents'].includes(style.display) && rect.width > 0;
    const shows = style.overflowX === 'visible';
    let inner = own;
    if (!shows) {
      // overflow-x: auto also computes overflow-y to auto, so a sideways scroller on purpose is
      // one that does not scroll vertically; a vertical list that scrolls sideways is a defect.
      const sideways = isScroller(style.overflowX) && el.scrollHeight <= el.clientHeight + 1;
      inner = sideways
        ? { right: Infinity, label: name(el) }
        : { right: rect.left + el.clientLeft + el.clientWidth, label: name(el) };
    }
    let innerBox = inFlow ? box : undefined;
    if (block) innerBox = shows ? { right: rect.right, label: name(el) } : undefined;
    // Text that runs past its own block (an unbroken word or URL).
    if (block && shows && !isFormControl(el) && shown.has(el)) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '').trim() === '') continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const right = range.getBoundingClientRect().right;
        if (right > rect.right + TOLERANCE) {
          problems.push(
            `text in ${name(el)} runs to ${px(right)}, past its box at ${px(rect.right)}`,
          );
        }
      }
    }
    if (isFormControl(el)) return;
    for (const child of el.children) walk(child, inner, innerBox);
  };
  walk(root, viewport, undefined);

  const sideways = document.documentElement.scrollWidth - width;
  if (sideways > 0) problems.push(`the page scrolls sideways by ${px(sideways)}`);

  // A word's Range gives one client rect per line box it sits on, so a word whose rects start
  // on two different lines was split mid-word (hyphens, overflow-wrap or break-all).
  for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (!shown.has(heading)) continue;
    const texts = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      // Plain words only: a URL or code token may wrap anywhere, and a hyphen is a fair break.
      for (const word of (node.textContent ?? '').matchAll(
        /(?<!\S)\p{L}{2,30}(?=[.,;:!?]?(?!\S))/gu,
      )) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const tops = [...range.getClientRects()].filter((r) => r.width > 0).map((r) => r.top);
        if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 2) {
          problems.push(`${name(heading)} breaks the word "${word[0]}" across lines`);
        }
      }
    }
  }
  return problems;
}

/**
 * Every overflow problem on the page (or under `root`): elements past their clipping box, the
 * viewport or their block, text past its block, sideways scroll, split heading words. When any
 * is found, a full-page screenshot is attached to the test.
 */
export async function findElementOverflow(
  page: Page,
  options: OverflowOptions = {},
): Promise<string[]> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const width = page.viewportSize()?.width ?? (await page.evaluate(() => window.innerWidth));
  const problems = await page.evaluate(findOverflow, {
    rootSelector: options.root ?? 'body',
    width,
  });
  if (problems.length > 0) {
    const where = new URL(page.url()).pathname;
    const path = test.info().outputPath(`overflow${where.replace(/\W+/g, '-')}.png`);
    await page.screenshot({ path, fullPage: true });
    await test.info().attach(`overflow ${where}`, { path, contentType: 'image/png' });
  }
  return problems;
}

/** Fails on any problem findElementOverflow reports. */
export async function expectNoElementOverflow(
  page: Page,
  options: OverflowOptions = {},
): Promise<void> {
  const problems = await findElementOverflow(page, options);
  expect(problems, `element overflow on ${new URL(page.url()).pathname}`).toEqual([]);
}

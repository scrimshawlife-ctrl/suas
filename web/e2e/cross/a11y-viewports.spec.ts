import AxeBuilder from '@axe-core/playwright';
import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import {
  newPerson,
  passIdCheck,
  readSignInCode,
  requestHelp,
  scriptModel,
  uniqueEmail,
  uniqueText,
} from '../helpers';
import { closePeople } from '../support/support';
import { elevatedAdmin } from '../admin/admin';
import { newHelper, newVeteran } from '../people';
import { take } from '../serve/serve';
import { pair } from '../chat/chat';

test.afterEach(closePeople);

/** WCAG 2.0, 2.1 and 2.2 at levels A and AA, as in cross/a11y-main-screens. */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
/** Phone (WCAG 1.4.10 reflow), common phone, desktop. */
const WIDTHS = [320, 390, 1280] as const;

/**
 * Every route in web/src/app/router.tsx except /dev/components, opened by the person who can
 * see it. Each is checked at every width: serious and critical axe findings, and sideways scroll.
 */
test('every routed page: no serious or critical axe violation and no sideways scroll at 320, 390 and 1280 px', async ({
  browser,
  request,
}) => {
  test.setTimeout(420_000);
  const found: Record<string, string[]> = {};
  const checked: string[] = [];

  async function check(page: Page, route: string, ready?: Locator): Promise<void> {
    await expect(ready ?? page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 760 });
      await page.evaluate(() => document.fonts.ready);
      const problems: string[] = [];
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      if (scrollWidth > width) problems.push(`scrolls sideways: ${String(scrollWidth)} px`);
      const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
      for (const v of results.violations) {
        if (v.impact === 'serious' || v.impact === 'critical') {
          problems.push(
            `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
          );
        }
      }
      found[`${route} @${String(width)}`] = problems;
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    checked.push(route);
  }

  // Signed out.
  const vet = await newPerson(browser);
  for (const path of ['/', '/crisis', '/no-such-page', '/sign-in']) {
    await vet.goto(path);
    await check(vet, path);
  }

  // One Veteran through onboarding, then every support and request screen.
  const email = uniqueEmail('a11y');
  await vet.getByRole('radio', { name: /I need support/ }).check();
  await vet.getByLabel('Email address').fill(email);
  await vet.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(vet).toHaveURL(/\/sign-in\/code$/);
  await check(vet, '/sign-in/code');
  await vet.getByLabel('6-digit code').fill(await readSignInCode(request, email));
  await vet.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(vet).toHaveURL(/\/welcome$/);
  await check(vet, '/welcome');
  await vet.getByLabel('Name other veterans will see').fill('Marcus T.');
  await vet.getByLabel('County').selectOption({ label: 'Santa Clara' });
  await vet.getByRole('button', { name: 'Save and continue' }).click();
  await expect(vet).toHaveURL(/\/home$/);
  await vet.goto('/verify');
  await check(vet, '/verify');
  await passIdCheck(vet);
  for (const path of [
    '/home',
    '/request',
    '/resources/food',
    '/check-in',
    '/consents',
    '/trusted-contacts',
    '/notifications',
    '/invitations',
    '/settings',
    '/chat',
  ]) {
    await vet.goto(path);
    await check(vet, path, path === '/chat' ? vet.getByRole('main') : undefined);
  }
  const summary = uniqueText('Ride to the clinic');
  const requestId = await requestHelp(
    vet,
    request,
    { category: 'TRANSPORTATION', summary, timing: 'Tomorrow at 9 am' },
    'Front entrance of the library',
  );
  await check(vet, '/requests/:id');
  await vet.goto('/requests');
  await check(vet, '/requests');

  // A helper: the board, the case, and the chat on both sides.
  const { page: serve } = await newHelper(browser, request, {
    name: 'Dee R.',
    county: 'Santa Clara',
  });
  await check(serve, '/serve');
  // take() also has the Veteran approve the helper (R19.3), which the chat below waits for.
  await take(serve, summary, requestId);
  await check(serve, '/serve/requests/:id', serve.getByRole('region', { name: "What's needed" }));
  await vet.goto(`/chat/${requestId}`);
  await check(vet, '/chat/:serviceRequestId', vet.getByRole('heading', { name: 'Dee R.' }));

  // The admin: step-up, overview, drafts, one draft, consent templates.
  const admin = await elevatedAdmin(browser, request);
  await check(admin, '/admin');
  await admin.goto('/admin/consent-templates');
  await check(admin, '/admin/consent-templates');
  await admin.goto('/admin/drafts');
  await check(admin, '/admin/drafts');
  const name = `A11y Pantry ${randomUUID().slice(0, 6)}`;
  await scriptModel(request, [
    {
      ok: true,
      text: '',
      toolCalls: [
        {
          id: `r-${randomUUID().slice(0, 6)}`,
          name: 'record_resources',
          input: { resources: [{ service_name: name, category: 'FOOD', counties: [] }] },
        },
      ],
    },
  ]);
  await admin.getByLabel('Source text').fill(`${name}. Weekdays.`);
  await admin.getByLabel('Source link').fill('https://source.example.invalid/listing');
  await admin.getByRole('button', { name: 'Create drafts' }).click();
  await admin.getByRole('status').getByRole('link', { name }).click();
  await expect(admin).toHaveURL(/\/admin\/drafts\/[0-9a-f-]{36}$/);
  await check(admin, '/admin/drafts/:id');
  // A fresh tab has no MFA flag, so the step-up screen shows.
  const stepUp = await admin.context().newPage();
  await stepUp.goto('/');
  await stepUp.evaluate(
    ([token]) => sessionStorage.setItem('suas.session', token ?? ''),
    [await admin.evaluate(() => sessionStorage.getItem('suas.session'))],
  );
  await stepUp.goto('/admin/mfa');
  await check(stepUp, '/admin/mfa');

  expect(checked).toHaveLength(27);
  for (const [where, problems] of Object.entries(found)) {
    expect.soft(problems, where).toEqual([]);
  }
});

/**
 * Element-level layout faults the page-level scroll check misses: a box wider than its parent, a
 * form control whose value is cut off, or a word broken across lines (Round 23 U7, U8 and polish).
 */
async function layoutFaults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const faults: string[] = [];
    const name = (el: Element) =>
      `<${el.tagName.toLowerCase()}> "${(el.textContent ?? '').trim().slice(0, 40)}"`;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      if (style.position === 'absolute' || style.position === 'fixed' || box.width === 0) continue;
      const parent = el.parentElement?.getBoundingClientRect();
      if (parent && (box.right > parent.right + 1 || box.left < parent.left - 1)) {
        faults.push(`${name(el)} is wider than its parent`);
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
        const text =
          el instanceof HTMLSelectElement ? (el.selectedOptions[0]?.text ?? '') : el.value;
        const context = document.createElement('canvas').getContext('2d');
        if (context === null) continue;
        context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const room =
          el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        if (context.measureText(text).width > room + 0.5)
          faults.push(`#${el.id} cuts off "${text}"`);
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const word of (node.textContent ?? '').matchAll(/[^\s\u2010-\u2014-]+/g)) {
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const lines = new Set(
          Array.from(range.getClientRects())
            .filter((rect) => rect.width > 0)
            .map((rect) => Math.round(rect.top)),
        );
        if (lines.size > 1) faults.push(`"${word[0]}" breaks across lines`);
      }
    }
    return faults;
  });
}

test('from 390 to 1280 px, Landing, Home, Verify, a resource page, Admin and the report dialog keep every element inside its card', async ({
  browser,
  request,
}) => {
  test.setTimeout(300_000);
  async function check(
    page: Page,
    route: string,
    widths: readonly number[] = [390, 768, 900, 1024],
  ): Promise<void> {
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => document.fonts.ready);
      expect.soft(await layoutFaults(page), `${route} @${String(width)}`).toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // Landing titles at the widths the audit named; the cards switch to two columns at 641 px.
  const visitor = await newPerson(browser);
  await visitor.goto('/');
  await check(visitor, '/', [641, 680, 700]);

  // Verify with a realistic ZIP and the second-longest state name, which narrow columns cut off (U8).
  const { page: unverified } = await newVeteran(browser, request, {
    name: 'Ana P.',
    verified: false,
  });
  await unverified.goto('/verify');
  await unverified.getByLabel('City').fill('Santa Clara');
  await unverified.getByLabel('State').selectOption('DC');
  await unverified.getByLabel('ZIP code').fill('95050');
  await check(unverified, '/verify', [390, 768, 900, 1024, 1100, 1280]);

  // Home in both Find help layouts: the full grid, then the compact row under a request (U7).
  const { page: vet } = await newVeteran(browser, request, { name: 'Bo Q.' });
  await check(vet, '/home');
  await vet.goto('/resources/transportation');
  await check(vet, '/resources/transportation');
  await requestHelp(
    vet,
    request,
    { category: 'FOOD', summary: uniqueText('Groceries'), timing: 'Tomorrow' },
    'Front entrance of the library',
  );
  await vet.goto('/home');
  await check(vet, '/home with a request');

  // Admin: up to 819 px the sidebar spans the page and its sections fold into a menu (U9).
  const admin = await elevatedAdmin(browser, request);
  await check(admin, '/admin');
  const menu = admin.locator('summary', { hasText: 'Sections' });
  await admin.setViewportSize({ width: 819, height: 900 });
  expect(
    await admin
      .locator('aside')
      .evaluate((aside) => aside.clientWidth === document.documentElement.clientWidth),
  ).toBe(true);
  await expect(menu).toContainText('Overview');
  await expect(admin.getByRole('link', { name: 'Resource drafts' })).toBeHidden();
  await menu.click();
  const sections = admin.getByRole('navigation', { name: 'SUAS Admin sections' });
  await expect(sections.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await sections.getByRole('link', { name: 'Resource drafts' }).click();
  await expect(admin).toHaveURL(/\/admin\/drafts$/);
  await expect(menu).toContainText('Resource drafts');
  await expect(sections).toBeHidden();
  await admin.setViewportSize({ width: 820, height: 900 });
  await expect(menu).toBeHidden();
  await expect(sections.getByRole('link', { name: 'Overview' })).toBeVisible();

  // The report dialog fills a 320 x 640 phone: it stays inside the screen, the form scrolls
  // inside it, and Send report stays reachable (plan polish; the crisis strip is unchanged).
  const { requester, id } = await pair(browser, request);
  await requester.setViewportSize({ width: 320, height: 640 });
  await requester.goto(`/requests/${id}`);
  await requester.getByRole('button', { name: 'Report or block' }).click();
  await requester.getByRole('button', { name: 'Report', exact: true }).click();
  const dialog = requester.getByRole('dialog', { name: 'Report this person' });
  await expect(dialog.getByRole('complementary', { name: 'Crisis support' })).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.x ?? -1) >= 0 && (box?.y ?? -1) >= 0).toBe(true);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(640);
  await expect(dialog.getByRole('button', { name: 'Send report' })).toBeInViewport();
  // Scrolled into view inside the dialog, the Reason field is not under the sticky actions.
  const reason = dialog.getByLabel('Reason');
  await reason.evaluate((field) => field.scrollIntoView({ block: 'center' }));
  await expect(reason).toBeInViewport();
  expect(
    await reason.evaluate((field) => {
      const r = field.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === field;
    }),
  ).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Send report' })).toBeInViewport();
  expect.soft(await layoutFaults(requester), 'report dialog @320').toEqual([]);
});

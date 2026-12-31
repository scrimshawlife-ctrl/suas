import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { ADMIN_EMAIL, openNewDraft, passMfa } from '../admin/admin';
import { resetSignInLimits } from '../auth/auth';
import { say } from '../chat/chat';
import { API_URL, WEB_URL } from '../config';
import { expect, test as base } from '../fixtures';
import {
  draftTurns,
  passIdCheck,
  requestHelp,
  scriptModel,
  signInWithCode,
  signUp,
  tag,
  uniqueEmail,
  uniqueText,
} from '../helpers';
import { findElementOverflow } from '../overflow';
import { take } from '../serve/serve';
import { notConfirmedByVa } from '../verify/verify';

/**
 * Round 23 sweep: every route a seeded person can reach at the project's width, with long URLs
 * in the request, chat and report note; @zoom (1280 at 200%) and @landscape run in one project.
 */

/** An unbroken synthetic URL of exactly `length` characters (no hyphen, so no break point). */
function longUrl(length: number): string {
  const head = `https://example.invalid/${tag()}`;
  return head + 'x'.repeat(length - head.length);
}

/** A known finding: its id and the reported lines it causes; any other line still fails. */
type Known = { finding: string; offender: RegExp };

const H1: Known = {
  // Conversation.tsx renders the request title link without wrapping (Scope D fixes it).
  finding: 'H1: chat header request link does not wrap',
  offender: /^<a> "https:\/\/example\.invalid\//,
};

/**
 * Cases that fail on main 4c0f3c50, keyed "<project> <route>" ("*" for every width project).
 * Their known lines run as test.fail(), so the case fails once the fix lands and the entry goes.
 */
const KNOWN: Record<string, Known> = {
  'laptop-1024 /home': {
    // U7 (Scope E): the Transportation tile runs past its grid cell at 961-1240 px.
    finding: 'U7: FindHelp need tile overflows its cell',
    offender: /^<a> "Transportation" ends at/,
  },
  '* /chat/:id (Veteran)': H1,
  '* /chat/:id (helper)': H1,
  'zoom-640 /chat/:id': H1,
  'landscape-844 /chat/:id': H1,
  'webkit-390 /serve/requests/:id': {
    // H2 (Scope F): WebKit lays the case page out at the long summary's width, so every card
    // on it runs past the viewport, though CasePage.tsx sets overflow-wrap: anywhere.
    finding: 'H2: WebKit case page widens to the long summary',
    offender: /past the viewport at|the page scrolls sideways/,
  },
};

/** A signed-in tab's sessionStorage, replayed into each test's own watched context. */
type Session = { session: string; mfa: string | null };

type Cast = {
  api: APIRequestContext;
  /** Verified Veteran Marcus T., whose request Dee R. holds; their chat has a long URL. */
  vet: Session;
  helper: Session;
  requestId: string;
  /** Signed up, never tried the ID check. */
  unverified: Session;
  /** VA could not confirm them, so the licence path is offered. */
  licensee: Session;
  /** The seeded admin, stepped up. */
  admin: Session;
  /** Made on first use by the one route that needs each. */
  draftId?: string;
  licenceReviewId?: string;
};

/**
 * The people, built once per worker through the UI. Only their sessions are kept: each test
 * opens its own context from them, so the suite's guard watches every page the sweep checks.
 */
const test = base.extend<object, { cast: Cast }>({
  cast: [
    async ({ browser, playwright }, provide) => {
      const api = await playwright.request.newContext();
      const contexts: BrowserContext[] = [];
      const open = async () => {
        const context = await browser.newContext({ baseURL: WEB_URL });
        contexts.push(context);
        return context.newPage();
      };
      const sessionOf = (page: Page): Promise<Session> =>
        page.evaluate(() => ({
          session: sessionStorage.getItem('suas.session') ?? '',
          mfa: sessionStorage.getItem('suas.mfa'),
        }));

      const vet = await open();
      await signUp(vet, api, {
        email: uniqueEmail('sweep'),
        name: 'Marcus T.',
        county: 'Santa Clara',
      });
      await passIdCheck(vet);
      // The summary and meeting place are at their caps (280 and 200 characters).
      const summary = longUrl(280);
      const requestId = await requestHelp(
        vet,
        api,
        { category: 'TRANSPORTATION', summary, timing: 'Tomorrow at 9 am' },
        longUrl(200),
      );
      const helper = await open();
      await signUp(helper, api, {
        email: uniqueEmail('sweep'),
        name: 'Dee R.',
        county: 'Santa Clara',
        role: 'serve',
      });
      await take(helper, summary, requestId);
      await helper.goto(`/chat/${requestId}`);
      await say(helper, 'Marcus T.', longUrl(300));

      const unverified = await open();
      await signUp(unverified, api, {
        email: uniqueEmail('sweep'),
        name: 'Ana P.',
        county: 'Santa Clara',
      });
      const licensee = await open();
      await notConfirmedByVa(licensee, api, 'sweep');

      const admin = await open();
      await resetSignInLimits();
      await signInWithCode(admin, api, ADMIN_EMAIL);
      await expect(admin).toHaveURL(/\/home$/);
      await admin.goto('/admin');
      await passMfa(admin);

      const cast: Cast = {
        api,
        vet: await sessionOf(vet),
        helper: await sessionOf(helper),
        requestId,
        unverified: await sessionOf(unverified),
        licensee: await sessionOf(licensee),
        admin: await sessionOf(admin),
      };
      await Promise.all(contexts.map((context) => context.close()));
      await provide(cast);
      await api.dispose();
    },
    { scope: 'worker', auto: true, timeout: 300_000 },
  ],
});

type Size = { width: number; height: number };

/** A page in a new context of this test (so the guard watches it), signed in as `who`. */
async function tab(browser: Browser, who?: Session, viewport?: Size): Promise<Page> {
  const use = test.info().project.use;
  const context = await browser.newContext({
    baseURL: WEB_URL,
    viewport: viewport ?? use.viewport,
    isMobile: use.isMobile,
    hasTouch: use.hasTouch,
    deviceScaleFactor: use.deviceScaleFactor,
    userAgent: use.userAgent,
  });
  if (who !== undefined) {
    await context.addInitScript(({ session, mfa }) => {
      if (location.protocol === 'about:' || sessionStorage.getItem('suas.session') !== null) return;
      sessionStorage.setItem('suas.session', session);
      if (mfa !== null) sessionStorage.setItem('suas.mfa', mfa);
    }, who);
  }
  return context.newPage();
}

/** Opens `path` on `page` and waits for `ready` (the h1 by default) and the reads behind it. */
async function visit(page: Page, path: string, ready?: Locator): Promise<Page> {
  await page.goto(path);
  await expect(ready ?? page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  return page;
}

type Opened = { browser: Browser; cast: Cast; viewport?: Size };
/** `root` limits the check to one element, so a dialog's result does not wait on its page. */
type Screen = { route: string; open: (on: Opened) => Promise<Page>; root?: string };

const signedOut = (route: string): Screen => ({
  route,
  open: async ({ browser }) => visit(await tab(browser), route),
});

const signedIn = (who: 'vet' | 'helper' | 'admin', route: string): Screen => ({
  route,
  open: async ({ browser, cast, viewport }) =>
    visit(await tab(browser, cast[who], viewport), route),
});

const chatWith = (who: 'vet' | 'helper', route: string): Screen => ({
  route,
  open: async ({ browser, cast, viewport }) => {
    const page = await tab(browser, cast[who], viewport);
    const name = who === 'vet' ? 'Dee R.' : 'Marcus T.';
    return visit(page, `/chat/${cast.requestId}`, page.getByRole('heading', { name }));
  },
});

const casePage: Screen = {
  route: '/serve/requests/:id',
  open: async ({ browser, cast, viewport }) => {
    const page = await tab(browser, cast.helper, viewport);
    const ready = page.getByRole('region', { name: "What's needed" });
    return visit(page, `/serve/requests/${cast.requestId}`, ready);
  },
};

/**
 * The licensee's photos, sent through the API: the selfie is camera only and WebKit has no
 * fake camera. JPEG screenshots read as a licence (any width but 601-607). Returns the review id.
 */
async function sendLicence(browser: Browser, cast: Cast): Promise<string> {
  const page = await tab(browser, cast.licensee);
  await page.goto('/verify/licence');
  const clip = { x: 0, y: 0, width: 360, height: 240 };
  const jpeg = async () => {
    const shot = await page.screenshot({ type: 'jpeg', quality: 60, scale: 'css', clip });
    return { content_type: 'image/jpeg', data_base64: shot.toString('base64') };
  };
  const sent = await cast.api.post(`${API_URL}/api/v0/veterans/me/verification/licence`, {
    headers: { Authorization: `Bearer ${cast.licensee.session}`, 'Idempotency-Key': randomUUID() },
    data: {
      notice_version: 'licence-notice-v1',
      front: await jpeg(),
      back: await jpeg(),
      selfie: await jpeg(),
    },
  });
  expect(sent.status(), await sent.text()).toBe(202);
  return ((await sent.json()) as { review_id: string }).review_id;
}

const SCREENS: Screen[] = [
  ...['/', '/sign-in', '/crisis', '/privacy', '/terms', '/no-such-page'].map(signedOut),
  {
    route: '/sign-in/code',
    open: async ({ browser }) => {
      const page = await tab(browser);
      await page.goto('/sign-in');
      await page.getByRole('radio', { name: /I need support/ }).check();
      await page.getByLabel('Email address').fill(uniqueEmail('sweep'));
      await page.getByRole('button', { name: 'Send sign-in code' }).click();
      await expect(page.getByLabel('6-digit code')).toBeVisible();
      return page;
    },
  },
  {
    route: '/welcome',
    open: async ({ browser, cast }) => {
      const page = await tab(browser);
      await signInWithCode(page, cast.api, uniqueEmail('sweep'));
      await expect(page.getByLabel('Name other veterans will see')).toBeVisible();
      return page;
    },
  },
  {
    route: '/verify',
    open: async ({ browser, cast }) => {
      const page = await tab(browser, cast.unverified);
      return visit(page, '/verify', page.getByLabel('ZIP code'));
    },
  },
  {
    route: '/verify/licence',
    open: async ({ browser, cast }) => {
      const page = await tab(browser, cast.licensee);
      const ready = page.getByRole('heading', { name: 'Before you send photos of your licence' });
      return visit(page, '/verify/licence', ready);
    },
  },
  ...[
    '/home',
    '/request',
    '/requests',
    '/resources/food',
    '/check-in',
    '/consents',
    '/trusted-contacts',
    '/notifications',
    '/invitations',
    '/settings',
    '/settings/delete-account',
  ].map((route) => signedIn('vet', route)),
  {
    route: '/requests/:id',
    open: async ({ browser, cast }) =>
      visit(await tab(browser, cast.vet), `/requests/${cast.requestId}`),
  },
  {
    route: '/chat',
    open: async ({ browser, cast }) => {
      const page = await tab(browser, cast.vet);
      return visit(page, '/chat', page.getByRole('main'));
    },
  },
  chatWith('vet', '/chat/:id (Veteran)'),
  {
    route: '/chat/:id report dialog',
    root: '[role="dialog"]',
    open: async (on) => {
      const page = await chatWith('vet', '/chat/:id').open(on);
      await page.getByRole('button', { name: 'Report this message' }).last().click();
      // Checks the dialog's layout around a long note; no screen shows a saved note this round.
      const dialog = page.getByRole('dialog', { name: 'Report this message' });
      await dialog.getByLabel('What happened?').fill(longUrl(300));
      return page;
    },
  },
  {
    route: '/request assistant draft',
    open: async ({ browser, cast }) => {
      // Left as a draft, not sent: the 300-character URL shows in the transcript and the card.
      const page = await tab(browser, cast.vet);
      await scriptModel(cast.api, draftTurns({ category: 'FOOD', summary: longUrl(280) }));
      await visit(page, '/request');
      await page.getByLabel('Tell us what you need').fill(`I need food. ${longUrl(300)}`);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Check your request' })).toBeVisible();
      return page;
    },
  },
  signedIn('helper', '/serve'),
  casePage,
  chatWith('helper', '/chat/:id (helper)'),
  ...['/admin', '/admin/drafts', '/admin/consent-templates', '/admin/licence-reviews'].map(
    (route) => signedIn('admin', route),
  ),
  {
    route: '/admin/drafts/:id',
    open: async ({ browser, cast }) => {
      const page = await tab(browser, cast.admin);
      cast.draftId ??= await openNewDraft(page, cast.api, {
        service_name: uniqueText('Sweep Pantry'),
        category: 'FOOD',
        hours: 'Weekdays',
      });
      return visit(page, `/admin/drafts/${cast.draftId}`);
    },
  },
  {
    route: '/admin/licence-reviews/:id',
    open: async ({ browser, cast }) => {
      cast.licenceReviewId ??= await sendLicence(browser, cast);
      const page = await tab(browser, cast.admin);
      return visit(page, `/admin/licence-reviews/${cast.licenceReviewId}`);
    },
  },
  {
    route: '/admin/mfa',
    // The session without the MFA flag, as a fresh tab has it, so the step-up screen shows.
    open: async ({ browser, cast }) =>
      visit(await tab(browser, { session: cast.admin.session, mfa: null }), '/admin/mfa'),
  },
];

/**
 * Asserts no overflow besides the case's known finding, then marks the case test.fail() and
 * asserts the known lines are gone, so only the known finding is an expected failure.
 */
async function check(page: Page, key: string, root?: string): Promise<void> {
  const problems = await findElementOverflow(page, root === undefined ? {} : { root });
  const known = KNOWN[key] ?? KNOWN[key.replace(/^\S+/, '*')];
  const expected = known === undefined ? [] : problems.filter((line) => known.offender.test(line));
  const where = new URL(page.url()).pathname;
  const others = problems.filter((line) => !expected.includes(line));
  expect(others, `element overflow on ${where}`).toEqual([]);
  if (known === undefined) return;
  test.fail(true, known.finding);
  expect(expected, known.finding).toEqual([]);
}

for (const screen of SCREENS) {
  test(screen.route, async ({ browser, cast }, testInfo) => {
    const page = await screen.open({ browser, cast });
    await check(page, `${testInfo.project.name} ${screen.route}`, screen.root);
  });
}

/** A 1280×900 window at 200% browser zoom is a 640×450 CSS viewport (WCAG 1.4.4, 1.4.10). */
test.describe('@zoom 1280×900 at 200%', () => {
  const zoomed = [
    signedIn('vet', '/home'),
    signedIn('helper', '/serve'),
    signedIn('vet', '/chat'),
    chatWith('vet', '/chat/:id'),
  ];
  for (const screen of zoomed) {
    test(screen.route, async ({ browser, cast }) => {
      const page = await screen.open({ browser, cast, viewport: { width: 640, height: 450 } });
      await check(page, `zoom-640 ${screen.route}`);
    });
  }
});

/** A phone turned sideways (844×390); phone-390 runs it, so the context is mobile. */
test.describe('@landscape phone 844×390', () => {
  const sideways = [
    signedIn('vet', '/home'),
    signedIn('vet', '/request'),
    chatWith('vet', '/chat/:id'),
    casePage,
  ];
  for (const screen of sideways) {
    test(screen.route, async ({ browser, cast }) => {
      const page = await screen.open({ browser, cast, viewport: { width: 844, height: 390 } });
      await check(page, `landscape-844 ${screen.route}`);
    });
  }
});

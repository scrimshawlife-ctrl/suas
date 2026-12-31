import { randomUUID } from 'node:crypto';
import type { APIRequestContext, BrowserContext, Locator, Page } from '@playwright/test';
import { ADMIN_EMAIL, openNewDraft, passMfa } from '../admin/admin';
import { resetSignInLimits } from '../auth/auth';
import { say } from '../chat/chat';
import { API_URL, WEB_URL } from '../config';
import { expect, test as base } from '../fixtures';
import {
  bearer,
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
import { take } from '../serve/serve';
import { expectNoElementOverflow } from '../support/overflow';

/**
 * Round 23 viewport sweep: every route a seeded person can reach, at the width of the project
 * that runs it (phone-390, tablet-768, laptop-1024, webkit-390 in playwright.e2e.config.ts),
 * checked element by element with expectNoElementOverflow. Long unbroken URLs sit in the
 * request, the chat and the report note. laptop-1024 also runs the 200% zoom cases (@zoom).
 */

/** An unbroken synthetic URL of exactly `length` characters (no hyphen, so no break point). */
function longUrl(length: number): string {
  const head = `https://example.invalid/${tag()}`;
  return head + 'x'.repeat(length - head.length);
}

/**
 * Cases that fail on main 4c0f3c50 for a known finding, keyed "<project> <route>" ("*" for
 * every project, "zoom-640" for the @zoom cases). Each runs as test.fail(), so the suite stays
 * green now and fails once the fix lands, asking for its entry to be removed.
 */
const KNOWN: Record<string, string> = {
  // U7 (Scope E): the Transportation tile runs past its grid cell at 961-1240 px.
  'laptop-1024 /home': 'U7: FindHelp need tile overflows its cell',
  // H1 (new in Scope H): Conversation.tsx renders the request title link without wrapping, so
  // a long unbroken summary runs past the chat pane and is clipped.
  '* /chat/:id (Veteran)': 'H1: chat header request link does not wrap',
  '* /chat/:id (helper)': 'H1: chat header request link does not wrap',
  'zoom-640 /chat/:id': 'H1: chat header request link does not wrap',
  // H2 (new in Scope H): in WebKit the case page grows to the long summary's width (2655 px at
  // 390), though CasePage.tsx sets overflow-wrap: anywhere; Chromium wraps it.
  'webkit-390 /serve/requests/:id': 'H2: WebKit case page widens to the long summary',
};

/** The known finding for this case, if any. */
function knownFinding(project: string, route: string): string | undefined {
  return KNOWN[`${project} ${route}`] ?? KNOWN[`* ${route}`];
}

type Cast = {
  api: APIRequestContext;
  /** Signed out. */
  out: Page;
  /** Verified Veteran Marcus T., whose request Dee R. holds; their chat has a long URL. */
  vet: Page;
  helper: Page;
  requestId: string;
  /** Signed up, never tried the ID check. */
  unverified: Page;
  /** VA could not confirm them, so the licence path is offered. */
  licensee: Page;
  /** The seeded admin, stepped up. */
  admin: Page;
  welcome: () => Promise<Page>;
  draftId: () => Promise<string>;
  licenceReviewPath: () => Promise<string>;
  mfaTab: () => Promise<Page>;
};

/** Makes `make` run once, on first use, so a fixture only one route needs costs nothing else. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= make());
}

/** ZIP 00002 is the VA fixture's PERSON_NOT_FOUND vector, which offers the licence path. */
async function vaCannotConfirm(page: Page): Promise<void> {
  await page.goto('/verify');
  await page.getByLabel('First name').fill('Synthetic');
  await page.getByLabel('Last name').fill('Veteran');
  await page.getByLabel('Month').fill('1');
  await page.getByLabel('Day').fill('2');
  await page.getByLabel('Year').fill('1970');
  await page.getByLabel('Street address').fill('1 Example Way');
  await page.getByLabel('City').fill('Exampleton');
  await page.getByLabel('State').selectOption('CA');
  await page.getByLabel('ZIP code').fill('00002');
  await page.getByRole('button', { name: 'Send to VA' }).click();
  await expect(page.getByRole('heading', { name: "VA couldn't match your details" })).toBeVisible();
}

/**
 * One set of people per worker, built through the UI at the project's viewport. Worker scoped
 * and auto, so it is made before each test's guard starts and the guard never closes it; a test
 * that fails unexpectedly restarts the worker, which builds a fresh set.
 */
const test = base.extend<object, { cast: Cast }>({
  cast: [
    async ({ browser, playwright }, provide, workerInfo) => {
      const { viewport, isMobile, hasTouch, deviceScaleFactor, userAgent } = workerInfo.project.use;
      const options = {
        baseURL: WEB_URL,
        viewport,
        isMobile,
        hasTouch,
        deviceScaleFactor,
        userAgent,
      };
      const api = await playwright.request.newContext();
      const contexts: BrowserContext[] = [];
      const open = async () => {
        const context = await browser.newContext(options);
        contexts.push(context);
        return context.newPage();
      };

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
      await signUp(licensee, api, {
        email: uniqueEmail('sweep'),
        name: 'Synthetic Veteran',
        county: 'Santa Clara',
      });
      await vaCannotConfirm(licensee);

      const admin = await open();
      await resetSignInLimits();
      await signInWithCode(admin, api, ADMIN_EMAIL);
      await expect(admin).toHaveURL(/\/home$/);
      await admin.goto('/admin');
      await passMfa(admin);

      await provide({
        api,
        out: await open(),
        vet,
        helper,
        requestId,
        unverified,
        licensee,
        admin,
        welcome: once(async () => {
          const page = await open();
          await signInWithCode(page, api, uniqueEmail('sweep'));
          await expect(page).toHaveURL(/\/welcome$/);
          return page;
        }),
        draftId: once(() =>
          openNewDraft(admin, api, {
            service_name: uniqueText('Sweep Pantry'),
            category: 'FOOD',
            hours: 'Weekdays',
          }),
        ),
        licenceReviewPath: once(async () => {
          // The camera selfie is a person's step; WebKit has no fake camera, so the photos are
          // sent through the API, as JPEG screenshots (any width but 601-607 reads as a licence).
          const shot = async () =>
            (
              await licensee.screenshot({
                type: 'jpeg',
                quality: 60,
                scale: 'css',
                clip: { x: 0, y: 0, width: 360, height: 240 },
              })
            ).toString('base64');
          const image = async () => ({ content_type: 'image/jpeg', data_base64: await shot() });
          const sent = await api.post(`${API_URL}/api/v0/veterans/me/verification/licence`, {
            headers: { ...(await bearer(licensee)), 'Idempotency-Key': randomUUID() },
            data: {
              notice_version: 'licence-notice-v1',
              front: await image(),
              back: await image(),
              selfie: await image(),
            },
          });
          expect(sent.status(), await sent.text()).toBe(202);
          await admin.goto('/admin/licence-reviews');
          await admin
            .getByRole('link', { name: /^Licence review, sent / })
            .last()
            .click();
          await expect(admin).toHaveURL(/\/admin\/licence-reviews\/[0-9a-f-]{36}$/);
          return new URL(admin.url()).pathname;
        }),
        mfaTab: once(async () => {
          // A fresh tab has the session but no MFA flag, so the step-up screen shows.
          const tab = await admin.context().newPage();
          await tab.goto('/');
          const token = await admin.evaluate(() => sessionStorage.getItem('suas.session') ?? '');
          await tab.evaluate((value) => sessionStorage.setItem('suas.session', value), token);
          return tab;
        }),
      });
      await Promise.all(contexts.map((context) => context.close()));
      await api.dispose();
    },
    { scope: 'worker', auto: true, timeout: 300_000 },
  ],
});

/** Opens `path` on `page` and waits for `ready` (the h1 by default) and the reads behind it. */
async function visit(page: Page, path: string, ready?: Locator): Promise<Page> {
  await page.goto(path);
  await expect(ready ?? page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  return page;
}

/** `root` limits the check to one element, so a dialog's result does not wait on its page. */
type Screen = { route: string; open: (cast: Cast) => Promise<Page>; root?: string };

const SCREENS: Screen[] = [
  // Signed out.
  ...['/', '/sign-in', '/crisis', '/privacy', '/terms', '/no-such-page'].map((route) => ({
    route,
    open: (cast: Cast) => visit(cast.out, route),
  })),
  {
    route: '/sign-in/code',
    open: async ({ out }) => {
      await out.goto('/sign-in');
      await out.getByRole('radio', { name: /I need support/ }).check();
      await out.getByLabel('Email address').fill(uniqueEmail('sweep'));
      await out.getByRole('button', { name: 'Send sign-in code' }).click();
      await expect(out).toHaveURL(/\/sign-in\/code$/);
      return visit(out, '/sign-in/code', out.getByLabel('6-digit code'));
    },
  },
  // Onboarding.
  {
    route: '/welcome',
    open: async ({ welcome }) => {
      const page = await welcome();
      await expect(page.getByLabel('Name other veterans will see')).toBeVisible();
      return page;
    },
  },
  {
    route: '/verify',
    open: ({ unverified }) => visit(unverified, '/verify', unverified.getByLabel('ZIP code')),
  },
  {
    route: '/verify/licence',
    open: ({ licensee }) =>
      visit(
        licensee,
        '/verify/licence',
        licensee.getByRole('heading', { name: 'Before you send photos of your licence' }),
      ),
  },
  // The Veteran.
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
  ].map((route) => ({ route, open: (cast: Cast) => visit(cast.vet, route) })),
  {
    route: '/requests/:id',
    open: ({ vet, requestId }) => visit(vet, `/requests/${requestId}`),
  },
  { route: '/chat', open: ({ vet }) => visit(vet, '/chat', vet.getByRole('main')) },
  {
    route: '/chat/:id (Veteran)',
    open: ({ vet, requestId }) =>
      visit(vet, `/chat/${requestId}`, vet.getByRole('heading', { name: 'Dee R.' })),
  },
  {
    route: '/chat/:id report dialog',
    root: '[role="dialog"]',
    open: async ({ vet, requestId }) => {
      await visit(vet, `/chat/${requestId}`, vet.getByRole('heading', { name: 'Dee R.' }));
      await vet.getByRole('button', { name: 'Report this message' }).last().click();
      const dialog = vet.getByRole('dialog', { name: 'Report this message' });
      await dialog.getByLabel('What happened?').fill(longUrl(300));
      return vet;
    },
  },
  {
    route: '/request assistant draft',
    open: async ({ vet, api }) => {
      // Left as a draft, not sent: the 300-character URL shows in the transcript and the card.
      await scriptModel(api, draftTurns({ category: 'FOOD', summary: longUrl(280) }));
      await visit(vet, '/request');
      await vet.getByLabel('Tell us what you need').fill(`I need food. ${longUrl(300)}`);
      await vet.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(vet.getByRole('region', { name: 'Check your request' })).toBeVisible();
      return vet;
    },
  },
  // The helper.
  { route: '/serve', open: ({ helper }) => visit(helper, '/serve') },
  {
    route: '/serve/requests/:id',
    open: ({ helper, requestId }) =>
      visit(
        helper,
        `/serve/requests/${requestId}`,
        helper.getByRole('region', { name: "What's needed" }),
      ),
  },
  {
    route: '/chat/:id (helper)',
    open: ({ helper, requestId }) =>
      visit(helper, `/chat/${requestId}`, helper.getByRole('heading', { name: 'Marcus T.' })),
  },
  // The admin.
  ...['/admin', '/admin/drafts', '/admin/consent-templates', '/admin/licence-reviews'].map(
    (route) => ({ route, open: (cast: Cast) => visit(cast.admin, route) }),
  ),
  {
    route: '/admin/drafts/:id',
    open: async ({ admin, draftId }) => visit(admin, `/admin/drafts/${await draftId()}`),
  },
  {
    route: '/admin/licence-reviews/:id',
    open: async ({ admin, licenceReviewPath }) => visit(admin, await licenceReviewPath()),
  },
  {
    route: '/admin/mfa',
    open: async ({ mfaTab }) => visit(await mfaTab(), '/admin/mfa'),
  },
];

for (const screen of SCREENS) {
  test(screen.route, async ({ cast }, testInfo) => {
    const known = knownFinding(testInfo.project.name, screen.route);
    test.fail(known !== undefined, known);
    await expectNoElementOverflow(await screen.open(cast), { root: screen.root });
  });
}

/** 1280 px at 200% browser zoom is a 640 px wide CSS viewport (WCAG 1.4.4, 1.4.10). */
test.describe('@zoom 1280 px at 200%', () => {
  const ZOOMED = { width: 640, height: 800 };
  const zoomed: Screen[] = [
    { route: '/home', open: ({ vet }) => visit(vet, '/home') },
    { route: '/serve', open: ({ helper }) => visit(helper, '/serve') },
    { route: '/chat', open: ({ vet }) => visit(vet, '/chat', vet.getByRole('main')) },
    {
      route: '/chat/:id',
      open: ({ vet, requestId }) =>
        visit(vet, `/chat/${requestId}`, vet.getByRole('heading', { name: 'Dee R.' })),
    },
  ];
  for (const screen of zoomed) {
    test(screen.route, async ({ cast }, testInfo) => {
      const known = knownFinding('zoom-640', screen.route);
      test.fail(known !== undefined, known);
      const pages = [cast.vet, cast.helper];
      const restore = testInfo.project.use.viewport ?? { width: 1024, height: 768 };
      for (const page of pages) await page.setViewportSize(ZOOMED);
      try {
        await expectNoElementOverflow(await screen.open(cast));
      } finally {
        for (const page of pages) await page.setViewportSize(restore);
      }
    });
  }
});

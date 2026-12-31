import {
  CHALLENGE_ISSUE_WINDOW_SECONDS,
  CHALLENGE_TTL_SECONDS,
  CHALLENGE_VERIFY_WINDOW_SECONDS,
} from '../../../src/auth/constants';
import { expect, test } from '../fixtures';
import type { Page, Response } from '@playwright/test';
import {
  newPerson,
  readSignInChallenge,
  readSignInCode,
  shoot,
  startInOneWindow,
  uniqueEmail,
  withDb,
} from '../helpers';
import {
  askForCode,
  countRequests,
  enterCode,
  errorCode,
  expectNoDeadControls,
  nextResponse,
  resetSignInLimits,
  saveProfile,
  signOutFromAvatar,
} from './auth';
import { newHelper, newVeteran } from '../people';

const CHALLENGES = /\/api\/v0\/auth\/challenges$/;
const VERIFY = /\/api\/v0\/auth\/challenges\/commands\/verify$/;
const WRONG_CODE = 'The sign-in code is invalid or has expired.';
const TOO_MANY = /^Too many tries\. Try again in \d+ (minutes?|seconds?)\.$/;

/** The code lifetime, read from the server constant so the two cannot drift. */
const CODE_TTL_MS = CHALLENGE_TTL_SECONDS.value * 1000;

/**
 * Runs `ask`, which sends one code request, and returns the window its expiry must fall in:
 * the TTL after the moment before the request, plus ε, the measured time until its answer.
 * The API and this test read the same machine clock, so no skew is added.
 */
async function expiryWindow(
  page: Page,
  ask: () => Promise<void>,
): Promise<{ from: number; to: number }> {
  const issued = nextResponse(page, 'POST', CHALLENGES);
  const before = Date.now();
  await ask();
  expect((await issued).status()).toBe(202);
  return { from: before + CODE_TTL_MS, to: Date.now() + CODE_TTL_MS };
}

/** The delivered code's expiry lies in `expiry`: this request's code, not an older one. */
function expectExpiryIn(expiresAt: number, expiry: { from: number; to: number }): void {
  expect(expiresAt).toBeGreaterThanOrEqual(expiry.from);
  expect(expiresAt).toBeLessThanOrEqual(expiry.to);
}

/** A real 429 from the sign-in budget: RATE_LIMITED with a positive Retry-After. */
async function expectRateLimited(response: Response): Promise<void> {
  expect(response.status()).toBe(429);
  expect(await errorCode(response)).toBe('RATE_LIMITED');
  expect(Number(response.headers()['retry-after'])).toBeGreaterThan(0);
}

test('the sign-in screen checks the email before asking for a code', async ({ browser }) => {
  const page = await newPerson(browser);
  const sent = countRequests(page, 'POST', CHALLENGES);
  await page.goto('/sign-in');
  await expect(page).toHaveTitle('Sign in · SUAS');
  await expect(page.getByRole('heading', { level: 1, name: 'Join the mission' })).toBeVisible();
  // With no role in the address, "I need support" is chosen.
  await expect(page.getByRole('radio', { name: /I need support/ })).toBeChecked();
  await expectNoDeadControls(page);

  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(page.getByText('Enter your email address.')).toBeVisible();
  await expect(page.getByLabel('Email address')).toBeFocused();
  for (const bad of ['veteran', 'veteran@', 'veteran@example', 'a b@example.invalid']) {
    await page.getByLabel('Email address').fill(bad);
    await page.getByRole('button', { name: 'Send sign-in code' }).click();
    await expect(page.getByText('Enter a valid email address.')).toBeVisible();
    await expect(page.getByLabel('Email address')).toBeFocused();
  }
  // Typing clears the message.
  await page.getByLabel('Email address').fill('veteran@example.invalid');
  await expect(page.getByText('Enter a valid email address.')).toHaveCount(0);
  expect(sent(), 'no code is asked for while the email is invalid').toBe(0);
});

test('a returning person signs in as a helper and lands on Serve', async ({ browser, request }) => {
  const first = await newVeteran(browser, request, {
    label: 'returning',
    name: 'Ira S.',
    county: 'Alameda',
    verified: false,
  });

  const page = await newPerson(browser);
  await askForCode(page, first.email, 'serve');
  await expect(page).toHaveTitle('Enter the code · SUAS');
  await expect(page.getByText(first.email)).toBeVisible();
  await expectNoDeadControls(page);
  await enterCode(page, await readSignInCode(request, first.email));
  await expect(page).toHaveURL(/\/serve$/);
  // Back goes past the used code page: sign-in redirects a signed-in person home.
  await page.goBack();
  await expect(page).not.toHaveURL(/\/sign-in/);
});

test('a wrong code is a real 401 CHALLENGE_INVALID in plain words; a short code sends nothing', async ({
  browser,
  request,
  allow,
}) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/status of 401/);
  const page = await newPerson(browser);
  const email = uniqueEmail('wrong-code');
  await askForCode(page, email);

  // Short code: checked in the page, nothing sent.
  const verifies = countRequests(page, 'POST', VERIFY);
  await enterCode(page, '12');
  await expect(page.getByText('Enter all 6 digits.')).toBeVisible();
  await expect(page.getByLabel('6-digit code')).toBeFocused();
  expect(verifies()).toBe(0);

  // Letters and spaces are dropped as you type, and a pasted "123 456" keeps its six digits.
  await page.getByLabel('6-digit code').fill('');
  await page.getByLabel('6-digit code').pressSequentially('12 ab-34');
  await expect(page.getByLabel('6-digit code')).toHaveValue('1234');
  await page.getByLabel('6-digit code').evaluate((input) => {
    const data = new DataTransfer();
    data.setData('text/plain', '123 456');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  });
  await expect(page.getByLabel('6-digit code')).toHaveValue('123456');

  const code = await readSignInCode(request, email);
  const refused = nextResponse(page, 'POST', VERIFY);
  await enterCode(page, code === '000000' ? '111111' : '000000');
  const response = await refused;
  expect(response.status()).toBe(401);
  expect(await errorCode(response)).toBe('CHALLENGE_INVALID');
  await expect(page.getByText(WRONG_CODE)).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await shoot(page, 'auth-code-wrong');

  await enterCode(page, code);
  await expect(page).toHaveURL(/\/welcome$/);
});

test('an expired code is refused', async ({ browser, request, allow }) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/status of 401/);
  const page = await newPerson(browser);
  const email = uniqueEmail('expired');
  await askForCode(page, email);
  const code = await readSignInCode(request, email);
  // Moves time: the code was issued more than 15 minutes ago.
  await withDb((db) =>
    db.query(
      `UPDATE auth_challenges SET expires_at = now() - interval '1 minute' WHERE destination = $1`,
      [email],
    ),
  );
  await enterCode(page, code);
  await expect(page.getByText(WRONG_CODE)).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
});

test('asking again for a code keeps the earlier code working', async ({ browser, request }) => {
  const page = await newPerson(browser);
  const email = uniqueEmail('resend');
  await askForCode(page, email);
  const firstCode = await readSignInCode(request, email);

  // "Send a new code" waits 30 seconds after a send (U4, Round 23; its own test is below), so
  // this test asks again the other way: "Use a different email" and the same address.
  await expect(page.getByRole('button', { name: 'Send a new code' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.getByRole('link', { name: 'Use a different email' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByLabel('Email address')).toHaveValue('');
  await page.getByLabel('Email address').fill(email);
  const expiry = await expiryWindow(page, () =>
    page.getByRole('button', { name: 'Send sign-in code' }).click(),
  );
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  let second = await readSignInChallenge(request, email);
  // A new delivery, not the first code read twice: a stale read must fail, not skip.
  expectExpiryIn(second.expiresAt, expiry);
  // Two random six-digit codes can match (one in a million); then ask once more (the third of
  // three codes allowed in 15 minutes) instead of skipping the check.
  if (second.code === firstCode) {
    await askForCode(page, email);
    second = await readSignInChallenge(request, email);
  }
  const secondCode = second.code;
  expect(secondCode).not.toBe(firstCode);

  // R19.6 (released in SUAS-specs 0.12.0): any live code verifies, so the earlier code
  // still signs in.
  await enterCode(page, firstCode);
  await expect(page).toHaveURL(/\/welcome$/);
});

test('Send a new code delivers a new code once 30 seconds have passed', async ({
  browser,
  request,
}) => {
  const page = await newPerson(browser);
  await page.clock.install();
  const email = uniqueEmail('resend-button');
  await askForCode(page, email);
  const first = await readSignInChallenge(request, email);
  const resend = page.getByRole('button', { name: 'Send a new code' });
  await expect(resend).toHaveAttribute('aria-disabled', 'true');

  await page.clock.fastForward(30_000);
  await expect(resend).not.toHaveAttribute('aria-disabled');
  await resend.click();
  await expect(page.getByText('If this email is enrolled, a new code was sent.')).toBeVisible();
  await expect(resend).toHaveAttribute('aria-disabled', 'true');
  // A new delivery: each new challenge expires later than the one before.
  const second = await readSignInChallenge(request, email);
  expect(second.expiresAt).toBeGreaterThan(first.expiresAt);

  await enterCode(page, second.code);
  await expect(page).toHaveURL(/\/welcome$/);
});

test('a code that was already used does not sign in again', async ({ browser, request, allow }) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/status of 401/);
  const { page, email } = await newVeteran(browser, request, {
    label: 'used-code',
    name: 'Uma V.',
    county: 'Alameda',
    verified: false,
  });
  const usedCode = await readSignInCode(request, email);
  await signOutFromAvatar(page, 'Uma');
  await expect(page).toHaveURL(/:\d+\/$/);

  const expiry = await expiryWindow(page, () => askForCode(page, email));
  let fresh = await readSignInChallenge(request, email);
  // A new delivery, not the used code read again: a stale read must fail, not skip.
  expectExpiryIn(fresh.expiresAt, expiry);
  // A one-in-a-million match: ask once more (the third code in 15 minutes) instead of skipping.
  if (fresh.code === usedCode) {
    await askForCode(page, email);
    fresh = await readSignInChallenge(request, email);
  }
  expect(fresh.code).not.toBe(usedCode);
  await enterCode(page, usedCode);
  await expect(page.getByText(WRONG_CODE)).toBeVisible();
});

test('the fourth code request in 15 minutes is a real 429 with a wait time', async ({
  browser,
  allow,
}) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/status of 429/);
  const page = await newPerson(browser);
  const email = uniqueEmail('issue-limit');
  // All four requests in one fixed window: across a boundary the fourth is rightly allowed.
  await startInOneWindow(CHALLENGE_ISSUE_WINDOW_SECONDS.value);
  for (let i = 0; i < 3; i += 1) await askForCode(page, email);
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  const limited = nextResponse(page, 'POST', CHALLENGES);
  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expectRateLimited(await limited);
  await expect(page.getByText(TOO_MANY)).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in$/);
});

test('after the verify budget the right code is refused 429; once the window passes, sign-in works', async ({
  browser,
  request,
  allow,
}) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/status of 401/, /status of 429/);
  const page = await newPerson(browser);
  const email = uniqueEmail('verify-limit');
  // All six verifies in one fixed window: across a boundary the sixth is rightly allowed.
  await startInOneWindow(CHALLENGE_VERIFY_WINDOW_SECONDS.value);
  await askForCode(page, email);
  const code = await readSignInCode(request, email);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await enterCode(page, wrong);
    await expect(page.getByText(WRONG_CODE)).toBeVisible();
  }
  // Even the right code is refused now, with a wait time instead of a raw error.
  const limited = nextResponse(page, 'POST', VERIFY);
  await enterCode(page, code);
  await expectRateLimited(await limited);
  await expect(page.getByText(TOO_MANY)).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in\/code$/);

  // Fifteen minutes pass (the window is reset in the database). Five wrong tries also spent
  // that code's attempts, so the person asks for a new one, and it signs them in.
  await resetSignInLimits();
  await page.getByRole('link', { name: 'Use a different email' }).click();
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await enterCode(page, await readSignInCode(request, email));
  await expect(page).toHaveURL(/\/welcome$/);
});

test('Back, Forward and refresh on the code page keep the sign-in going', async ({
  browser,
  request,
}) => {
  const page = await newPerson(browser);
  const email = uniqueEmail('code-nav');
  await askForCode(page, email);
  await page.goBack();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goForward();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await expect(page.getByText(email)).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await expect(page.getByText(email)).toBeVisible();
  await enterCode(page, await readSignInCode(request, email));
  await expect(page).toHaveURL(/\/welcome$/);
});

test('opening the code page with no sign-in started goes to sign in', async ({ browser }) => {
  const page = await newPerson(browser);
  await page.goto('/sign-in/code');
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Join the mission' })).toBeVisible();
});

test('double-clicking Send and Verify asks once and signs in once', async ({
  browser,
  request,
}) => {
  const page = await newPerson(browser);
  const email = uniqueEmail('double');
  const sent = countRequests(page, 'POST', CHALLENGES);
  const verified = countRequests(page, 'POST', VERIFY);
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Send sign-in code' }).dblclick();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await page.getByLabel('6-digit code').fill(await readSignInCode(request, email));
  await page.getByRole('button', { name: 'Verify and continue' }).dblclick();
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(page.getByText(WRONG_CODE)).toHaveCount(0);
  expect(sent(), 'one code request').toBe(1);
  expect(verified(), 'one verify request').toBe(1);
});

test('a signed-in person who opens sign-in again goes to their home', async ({
  browser,
  request,
}) => {
  const { page } = await newHelper(browser, request, {
    label: 'again',
    name: 'Bo K.',
    county: 'Alameda',
  });
  for (const path of ['/sign-in', '/sign-in?role=need', '/sign-in/code']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/serve$/);
  }
});

test('when SUAS cannot be reached or fails, sign-in says so and works on the next try', async ({
  browser,
  request,
  allow,
}) => {
  // Provoked on purpose: the browser logs each refused load.
  allow.push(/ERR_INTERNET_DISCONNECTED/, /auth\/challenges :: 500$/, /status of 500/);
  const page = await newPerson(browser);
  const email = uniqueEmail('offline');
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);

  // Offline and 5xx cannot be reached on the real stack, so these two are routed.
  await page.route(CHALLENGES, (route) => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(
    page.getByText('We could not reach SUAS. Check your connection and try again.'),
  ).toBeVisible();
  await page.unroute(CHALLENGES);

  await page.route(CHALLENGES, (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'boom' } }),
    }),
  );
  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(
    page.getByText('Sign-in is not available right now. Try again in a few minutes.'),
  ).toBeVisible();
  await page.unroute(CHALLENGES);

  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await enterCode(page, await readSignInCode(request, email));
  await expect(page).toHaveURL(/\/welcome$/);
  await saveProfile(page, 'Oz N.', 'Merced');
  await expect(page).toHaveURL(/\/home$/);
});

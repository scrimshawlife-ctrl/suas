/**
 * Helpers for the requester flows (`web/e2e/request`), ported from the QA sweep. People come
 * from `e2e/people.ts`.
 */

import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { API_URL } from '../config';

/** The id at the end of a /requests/:id address. */
export function idFromUrl(page: Page): string {
  return page.url().split('/').pop()?.split('?')[0] ?? '';
}

/** Sends a peer-support request through the plain form and returns its id. */
export async function sendPeerRequest(page: Page, summary: string): Promise<string> {
  await page.goto('/request?category=PEER_SUPPORT');
  const form = page.getByRole('form', { name: 'Request form' });
  await form.getByLabel('Short summary').fill(summary);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(page).toHaveURL(/\/requests\/[0-9a-f-]{36}$/);
  return idFromUrl(page);
}

/** Rows in the full /requests list, read like a person would: one link per request. */
export async function requestRows(page: Page): Promise<Locator> {
  await page.goto('/requests');
  await expect(page.getByRole('heading', { level: 1, name: 'Your requests' })).toBeVisible();
  return page.getByRole('main').getByRole('listitem').getByRole('link');
}

/**
 * Creates peer-support requests through the API with the page's own session, oldest first.
 * Only for volume (list paging); every flow under test still goes through the page.
 */
export async function seedRequests(
  page: Page,
  request: APIRequestContext,
  summaries: string[],
): Promise<void> {
  const token = await page.evaluate(() => sessionStorage.getItem('suas.session'));
  expect(token, 'the page holds a session').not.toBeNull();
  for (const summary of summaries) {
    const response = await request.post(`${API_URL}/api/v0/service-requests`, {
      headers: { Authorization: `Bearer ${token ?? ''}`, 'Idempotency-Key': randomUUID() },
      data: { category: 'PEER_SUPPORT', summary },
    });
    expect(response.status(), await response.text()).toBe(201);
  }
}

/** Records every POST the page sends whose URL matches, with its body and response status. */
export function recordPosts(
  page: Page,
  pattern: RegExp,
): { status: number; url: string; body: unknown }[] {
  const seen: { status: number; url: string; body: unknown }[] = [];
  page.on('response', (response) => {
    const sent = response.request();
    if (sent.method() === 'POST' && pattern.test(sent.url())) {
      seen.push({ status: response.status(), url: sent.url(), body: sent.postDataJSON() });
    }
  });
  return seen;
}

/** Starts recording the text of every role=alert that appears, even for a moment. */
export async function recordAlerts(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __alerts: string[] }).__alerts = seen;
    const note = (node: Node) => {
      if (node instanceof HTMLElement) {
        node.querySelectorAll('[role="alert"]').forEach((el) => seen.push(el.textContent ?? ''));
        if (node.getAttribute('role') === 'alert') seen.push(node.textContent ?? '');
      }
    };
    new MutationObserver((records) => {
      records.forEach((record) => record.addedNodes.forEach(note));
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { __alerts: string[] }).__alerts);
}

/**
 * Two clicks in one browser task, with nothing competing for the CPU between them.
 * Playwright's dblclick spaces the clicks out, which can hide a missing double-submit guard.
 */
export async function fastDoubleClick(button: Locator): Promise<void> {
  await button.evaluate((el: HTMLElement) => {
    el.click();
    el.click();
  });
}

const pacificDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * `YYYY-MM-DD` in Pacific time at `at`: the day the needed-by range starts from (R22.2). Worked
 * out here on its own rather than imported from the app, so the specs check the app's dates.
 */
export function pacificToday(at: Date = new Date()): string {
  return pacificDay.format(at);
}

/** `date` plus `days`, on calendar days. */
export function addDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

const dayParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

/** How the request page and the board write a needed-by day: "Thu 24 Dec". */
export function neededByDay(date: string): string {
  const parts = Object.fromEntries(
    dayParts.formatToParts(new Date(`${date}T00:00:00Z`)).map((part) => [part.type, part.value]),
  );
  return `${String(parts.weekday)} ${String(parts.day)} ${String(parts.month)}`;
}

/** The value under one label in the requester's "What you sent" list. */
export function sentFact(page: Page, label: string): Locator {
  return page
    .getByRole('region', { name: 'What you sent' })
    .locator('dl > div')
    .filter({ has: page.locator('dt').getByText(label, { exact: true }) })
    .locator('dd');
}

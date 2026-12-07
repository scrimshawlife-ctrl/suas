/**
 * Steps for the helper-side flows (serve, chat, multi-user), ported from the QA sweep. People
 * come from `e2e/people.ts`; seeding through the API is limited to volume a person could not
 * type (paging fixtures).
 */

import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { API_URL } from '../config';
import { bearer, requestHelp, requesterOf, tag } from '../helpers';

export const PHONE = { width: 390, height: 844 };

/** The Veteran sends a transportation request through the assistant; returns its id and summary. */
export async function sendRequest(
  requester: Page,
  request: APIRequestContext,
  summary = `Ride to the clinic ${tag()}`,
): Promise<{ id: string; summary: string }> {
  const id = await requestHelp(
    requester,
    request,
    { category: 'TRANSPORTATION', summary, timing: 'Tomorrow at 9 am' },
    'Front entrance of the library',
  );
  return { id, summary };
}

export function openList(page: Page): Locator {
  return page.getByRole('region', { name: 'Open requests' });
}

export function takeButton(page: Page, summary: string): Locator {
  return page.getByRole('button', { name: new RegExp(`Take this request: .*${summary}`) });
}

/**
 * The helper takes the request from the open list and lands on its case page. Unless `approve`
 * is false, the requester then approves them through the API (R19.3), as the next step of the
 * peer flow, and the case page re-reads so the helper can start.
 */
export async function take(
  helper: Page,
  summary: string,
  requestId: string,
  options: { approve?: boolean } = {},
): Promise<void> {
  await helper.goto('/serve');
  await takeButton(helper, summary).click();
  await expect(helper).toHaveURL(new RegExp(`/serve/requests/${requestId}$`));
  const requester = requesterOf(requestId);
  if (options.approve === false || requester === undefined) return;
  await approveHelper(helper.request, requester, requestId);
  await helper.reload();
}

export function progress(page: Page): Locator {
  return page.getByRole('region', { name: 'Progress' });
}

/** The value under one "Your summary" label on /serve. */
export function summaryValue(page: Page, label: string): Locator {
  return page
    .getByRole('region', { name: 'Your summary' })
    .locator('div', { has: page.getByText(label, { exact: true }) })
    .locator('dd');
}

/** Releases the open case page's request with a reason; ends on /serve. */
export async function release(page: Page, reason = 'My car broke down.'): Promise<void> {
  await page.getByRole('button', { name: 'Release this request' }).click();
  const dialog = page.getByRole('dialog', { name: 'Release this request?' });
  await dialog.getByLabel(/Why are you releasing it/).fill(reason);
  await dialog.getByRole('button', { name: 'Confirm release' }).click();
  await expect(page).toHaveURL(/\/serve$/);
}

/** The requester cancels from their open request page. */
export async function cancelOwnRequest(requester: Page, requestId: string): Promise<void> {
  await requester.goto(`/requests/${requestId}`);
  await requester.getByRole('button', { name: 'Cancel request' }).click();
  await requester
    .getByRole('dialog', { name: 'Cancel this request?' })
    .getByRole('button', { name: 'Cancel request' })
    .click();
  await expect(requester.getByText('Request cancelled.')).toBeVisible();
}

/**
 * The requester approves the helper who took `id` (R19.3), through the API, so the helper sees
 * where to meet and may start. The approve card itself is exercised in its own specs.
 */
export async function approveHelper(
  request: APIRequestContext,
  requester: Page | Record<string, string>,
  id: string,
): Promise<void> {
  const auth = 'goto' in requester ? await bearer(requester as Page) : requester;
  const approved = await request.post(`${API_URL}/api/v0/service-requests/${id}/helper-approval`, {
    headers: { ...auth, 'Idempotency-Key': randomUUID() },
    data: { decision: 'APPROVE' },
  });
  expect(approved.ok(), await approved.text()).toBe(true);
}

/** One holder command through the API, for seeding. */
export async function finishStep(
  request: APIRequestContext,
  asHelper: Record<string, string>,
  id: string,
  command: 'start' | 'fulfill',
): Promise<void> {
  const response = await request.post(
    `${API_URL}/api/v0/service-requests/${id}/commands/${command}`,
    { headers: { ...asHelper, 'Idempotency-Key': randomUUID() }, data: {} },
  );
  expect(response.ok(), await response.text()).toBe(true);
}

/**
 * Seeds `count` peer-support requests from `requester` and has `helper` accept each, through
 * the API (POST /service-requests, POST /service-requests/{id}/accept). Returns the summaries,
 * oldest first. Each is started and marked done at once: a helper may hold only 3 requests they
 * can still move (R19.2), and FULFILLED ones stay on their lists without using a place.
 */
export async function seedAcceptedRequests(
  request: APIRequestContext,
  requester: Page,
  helper: Page,
  count: number,
): Promise<string[]> {
  const asRequester = await bearer(requester);
  const asHelper = await bearer(helper);
  const run = tag();
  const summaries: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    const summary = `Seeded ${String(n)} of ${run}`;
    const created = await request.post(`${API_URL}/api/v0/service-requests`, {
      headers: { ...asRequester, 'Idempotency-Key': randomUUID() },
      data: { category: 'PEER_SUPPORT', summary },
    });
    expect(created.status(), await created.text()).toBe(201);
    const { service_request_id: id } = (await created.json()) as { service_request_id: string };
    const accepted = await request.post(`${API_URL}/api/v0/service-requests/${id}/accept`, {
      headers: { ...asHelper, 'Idempotency-Key': randomUUID() },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    await approveHelper(request, asRequester, id);
    await finishStep(request, asHelper, id, 'start');
    await finishStep(request, asHelper, id, 'fulfill');
    summaries.push(summary);
  }
  return summaries;
}

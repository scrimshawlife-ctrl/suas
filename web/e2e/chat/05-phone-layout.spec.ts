/**
 * Chat on a phone (Round 23 U1, U2): the message list keeps real room, Send stays in view and
 * clear of the fixed tab bar with the composer focused, and a crisis panel replaces the list.
 */

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { tag } from '../helpers';
import { newHelper, newVeteran } from '../people';
import { sendRequest, take } from '../serve/serve';
import { history, pair, say } from './chat';

test.describe.configure({ timeout: 180_000 });

const PHONES = [
  { width: 390, height: 844 },
  { width: 360, height: 640 },
] as const;

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found).not.toBeNull();
  return found as NonNullable<typeof found>;
}

/** Send sits wholly inside the viewport, above the tab bar, and is the element hit at its centre. */
async function expectSendClear(page: Page, viewportHeight: number): Promise<void> {
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const sendBox = await box(send);
  const tabs = await box(page.getByRole('navigation', { name: 'Primary' }));
  expect(sendBox.y).toBeGreaterThanOrEqual(0);
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(viewportHeight);
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(tabs.y);
  const hit = await send.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  expect(hit).toBe(true);
}

test('on phones the message list is at least 240 px tall and Send stays clear of the tab bar', async ({
  browser,
  request,
}) => {
  const { requester: page, helper, id } = await pair(browser, request);
  await helper.goto(`/chat/${id}`);
  await say(helper, 'Marcus T.', `On my way ${tag()}`);

  for (const phone of PHONES) {
    await page.setViewportSize(phone);
    await page.goto(`/chat/${id}`);
    await expect(page.getByRole('heading', { name: 'Dee R.' })).toBeVisible();
    await page.getByLabel('Message Dee R.').focus();
    expect((await box(history(page))).height).toBeGreaterThanOrEqual(240);
    await expectSendClear(page, phone.height);

    // A long draft grows the box up to its cap; Send stays reachable.
    await page.getByLabel('Message Dee R.').fill('A longer note\n'.repeat(12));
    const grown = await box(page.getByLabel('Message Dee R.'));
    expect(grown.height).toBeGreaterThan(60);
    expect(grown.height).toBeLessThanOrEqual(160);
    await page.getByLabel('Message Dee R.').focus();
    await expectSendClear(page, phone.height);
    await page.getByLabel('Message Dee R.').fill('');
  }

  // The helper's side. Assistance is off in the e2e stack, so no "Suggest a reply" row here.
  await helper.setViewportSize(PHONES[0]);
  await helper.goto(`/chat/${id}`);
  await expect(helper.getByRole('heading', { name: 'Marcus T.' })).toBeVisible();
  await helper.getByLabel('Message Marcus T.').focus();
  expect((await box(history(helper))).height).toBeGreaterThanOrEqual(240);
  await expectSendClear(helper, PHONES[0].height);
});

test('on a phone a crisis panel replaces the message list in full until Back to messages', async ({
  browser,
  request,
}) => {
  const { requester: page, id } = await pair(browser, request);
  await page.setViewportSize(PHONES[1]);
  await page.goto(`/chat/${id}`);
  const panel = page.getByRole('region', { name: 'Need help right now?' });

  // R19.7: every matching send brings the panel back, also after Back to messages.
  for (const text of [`I can't go on ${tag()}`, `I want to die ${tag()}`]) {
    // The panel replaces the list, so this send is checked by the panel, not by say().
    await page.getByLabel('Message Dee R.').fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();

    await expect(panel).toHaveCount(1);
    await expect(panel).toBeVisible();
    await expect(history(page)).toBeHidden();
    // Nothing in the panel is cut off: it is shown at its full height, not in a capped box.
    for (const name of ['Call 911', 'Call or text 988', 'Veterans Crisis Line: Text 838255']) {
      await panel.getByRole('link', { name }).scrollIntoViewIfNeeded();
      await expect(panel.getByRole('link', { name })).toBeInViewport({ ratio: 1 });
    }
    const clipped = await panel.evaluate((el) => {
      for (let node = el.parentElement; node !== null; node = node.parentElement) {
        if (
          node.scrollHeight > node.clientHeight + 1 &&
          getComputedStyle(node).overflowY !== 'visible'
        )
          return node !== document.documentElement && node !== document.body;
      }
      return false;
    });
    expect(clipped).toBe(false);

    await page.getByRole('button', { name: 'Back to messages' }).click();
    await expect(history(page)).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Dee R.' })).toBeFocused();
  }
});

test('a 280-character unbroken request title wraps inside the conversation header', async ({
  browser,
  request,
}) => {
  const { page } = await newVeteran(browser, request, { name: 'Marcus T.' });
  const run = tag();
  const sent = await sendRequest(page, request, `${run}${'A'.repeat(280 - run.length)}`);
  const { page: helper } = await newHelper(browser, request, { name: 'Dee R.' });
  await take(helper, sent.summary, sent.id);

  await page.goto(`/chat/${sent.id}`);
  const title = page.getByRole('link', { name: sent.summary, exact: true });
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(title).toBeVisible();
    const pane = await box(page.getByRole('region', { name: 'Dee R.' }));
    const link = await box(title);
    expect(link.x + link.width).toBeLessThanOrEqual(pane.x + pane.width);
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

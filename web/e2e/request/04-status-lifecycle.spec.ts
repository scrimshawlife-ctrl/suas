import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { requestHelp, tag } from '../helpers';
import { fastDoubleClick, recordAlerts, recordPosts } from './request';
import { newHelper, newVeteran } from '../people';
import { take } from '../serve/serve';

/** The chip the request carries on /requests and in Home's "Your requests". */
async function expectListChip(page: Page, summary: string, chip: string): Promise<void> {
  await page.goto('/requests');
  await expect(
    page.getByRole('main').getByRole('link', { name: new RegExp(summary) }),
  ).toContainText(chip);
  await page.goto('/home');
  await expect(
    page
      .getByRole('region', { name: 'Your requests' })
      .getByRole('link', { name: new RegExp(summary) }),
  ).toContainText(chip);
}

test('the requester follows a request from open to accepted, in progress, done, confirmed and closed', async ({
  browser,
  request,
}) => {
  // Two people walk the whole lifecycle: more steps than the default timeout allows for.
  test.slow();
  const { page } = await newVeteran(browser, request, { name: 'Marcus T.' });
  const summary = `Ride to the clinic ${tag()}`;
  const id = await requestHelp(
    page,
    request,
    { category: 'TRANSPORTATION', summary, timing: 'Tomorrow at 9 am' },
    'Front entrance of the library',
  );
  const detail = `/requests/${id}`;

  // Open: received, editable, cancellable, no Message yet.
  await expect(page).toHaveTitle('Your request · SUAS');
  await expect(page.getByRole('status').filter({ hasText: 'Request received' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit request' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel request' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Message' })).toHaveCount(0);
  await expectListChip(page, summary, 'Received');

  // Accepted by a second person, through Serve.
  const { page: helperPage } = await newHelper(browser, request, { name: 'Dee R.' });
  await take(helperPage, summary, id, { approve: false });
  // R19.3: the helper waits for approval and does not see where to meet yet.
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText(
    'Waiting for the Veteran to approve you.',
  );
  await expect(helperPage.getByRole('button', { name: "I've started helping" })).toHaveCount(0);
  await expect(helperPage.getByText('Front entrance of the library')).toHaveCount(0);
  // No chat until approval (R19.3, answer 3b): neither side gets a chat link.
  await expect(helperPage.getByRole('link', { name: /Open chat/ })).toHaveCount(0);
  await page.goto(detail);
  await expect(page.getByRole('heading', { name: 'Dee R. accepted your request.' })).toBeVisible();
  await expect(page.getByText('Dee R. offered to help. Do you want them to?')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Message' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await helperPage.reload();
  await expect(helperPage.getByRole('link', { name: /Open chat/ })).toBeVisible();
  await expect(helperPage.getByRole('region', { name: "What's needed" })).toContainText(
    'Front entrance of the library',
  );
  await expect(page.getByRole('status').filter({ hasText: 'A veteran accepted' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit request' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Message' })).toHaveAttribute('href', `/chat/${id}`);
  await expectListChip(page, summary, 'Accepted');

  // The Message link opens the chat with the helper.
  await page.goto(detail);
  await page.getByRole('link', { name: 'Message' }).click();
  await expect(page).toHaveURL(new RegExp(`/chat/${id}$`));
  await expect(page.getByRole('heading', { name: 'Dee R.' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${detail}$`));

  // In progress: still the accepted card for the requester.
  await helperPage.getByRole('button', { name: "I've started helping" }).click();
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText('In progress');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Dee R. accepted your request.' })).toBeVisible();
  await expect(page.getByText('Did you get the help?')).toHaveCount(0);
  await expectListChip(page, summary, 'Accepted');

  // Done: the requester is asked whether they got the help (R22.10); Cancel is no longer offered.
  await helperPage.getByRole('button', { name: 'Mark as done' }).click();
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText(
    'Marked as done',
  );
  await page.goto(detail);
  await expect(page.getByText('Dee R. marked this request as done.')).toBeVisible();
  // T36: the chip follows the status once the helper marks it done.
  await expect(page.getByRole('status').filter({ hasText: 'Marked done' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'A veteran accepted' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel request' })).toHaveCount(0);
  await expectListChip(page, summary, 'Marked done');

  await page.goto(detail);
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('You said you got the help.')).toBeVisible();
  await expect(page.getByText('Did you get the help?')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectListChip(page, summary, 'Done');

  // Back to the request after answering: still confirmed, nothing to press again.
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${detail}$`));
  await expect(page.getByText('You said you got the help.')).toBeVisible();
  await expect(page.getByText('Did you get the help?')).toHaveCount(0);

  // Closed by the helper: the requester's list says Done and shows the closing date.
  await helperPage.goto(`/serve/requests/${id}`);
  await helperPage.getByRole('button', { name: 'Close this request' }).click();
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText('Closed');
  await page.goto('/requests');
  const row = page.getByRole('main').getByRole('link', { name: new RegExp(summary) });
  await expect(row).toContainText('Done');
  await expect(row).toContainText(/Closed \w+ \d+/);
  await row.click();
  await expect(page).toHaveURL(new RegExp(`${detail}$`));
  await expect(
    page.getByRole('button', { name: /Cancel request|Edit request|Confirm|^Yes$|^Partly$|^No$/ }),
  ).toHaveCount(0);
});

test('the requester can cancel after a helper accepted, and the helper sees it cancelled', async ({
  browser,
  request,
  allow,
}) => {
  const { page } = await newVeteran(browser, request, { name: 'Marcus T.' });
  const summary = `Someone to talk to ${tag()}`;
  const id = await requestHelp(page, request, { category: 'PEER_SUPPORT', summary }, 'Park bench');
  const { page: helperPage } = await newHelper(browser, request, { name: 'Dee R.' });
  await take(helperPage, summary, id);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Dee R. accepted your request.' })).toBeVisible();
  // Cancel is offered after accept (ACCEPTED has a CANCEL edge, DISPATCH.md §4).
  await page.getByRole('button', { name: 'Cancel request' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancel this request?' });
  await dialog.getByRole('button', { name: 'Cancel request' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Request cancelled.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Message' })).toHaveCount(0);

  // The helper's case page shows it ended, with nothing left to do. R19.1 (released in SUAS-specs
  // 0.12.0): the cancel ends the helper's request read, so its 404 on this page is expected.
  allow.push(new RegExp(`/serve/requests/${id} :: Failed to load resource: .*status of 404`));
  await helperPage.goto(`/serve/requests/${id}`);
  await expect(helperPage.getByText(/[Cc]ancelled/).first()).toBeVisible();
  await expect(helperPage.getByRole('button', { name: "I've started helping" })).toHaveCount(0);
});

test('double-clicking Send on a Yes sends one answer and shows no error', async ({
  browser,
  request,
}) => {
  const { page } = await newVeteran(browser, request, { name: 'Marcus T.' });
  const summary = `Someone to talk to ${tag()}`;
  const id = await requestHelp(page, request, { category: 'PEER_SUPPORT', summary }, 'Park bench');
  const { page: helperPage } = await newHelper(browser, request, { name: 'Dee R.' });
  await take(helperPage, summary, id);
  await helperPage.getByRole('button', { name: "I've started helping" }).click();
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText('In progress');
  await helperPage.getByRole('button', { name: 'Mark as done' }).click();
  await expect(helperPage.getByRole('region', { name: 'Progress' })).toContainText(
    'Marked as done',
  );

  await page.reload();
  const posts = recordPosts(page, /\/commands\/answer-outcome$/);
  const alerts = await recordAlerts(page);
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await fastDoubleClick(page.getByRole('button', { name: 'Send' }));
  await expect(page.getByText('You said you got the help.')).toBeVisible();
  expect(await alerts(), 'no error flashes up').toEqual([]);
  expect(posts.map((p) => p.status)).toEqual([200]);
});

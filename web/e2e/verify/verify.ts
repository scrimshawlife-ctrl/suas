/**
 * Steps shared by the verify scenarios and the viewport sweep: a person VA cannot confirm, for
 * whom the licence path is offered.
 */

import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { signUp, uniqueEmail } from '../helpers';

/** Signs up as the synthetic person; ZIP 00002 is the VA fixture's PERSON_NOT_FOUND vector. */
export async function notConfirmedByVa(
  page: Page,
  request: APIRequestContext,
  label: string,
): Promise<void> {
  await signUp(page, request, {
    email: uniqueEmail(label),
    name: 'Synthetic Veteran',
    county: 'Alameda',
  });
  await page.goto('/request');
  await expect(page).toHaveURL(/\/verify$/);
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
  await expect(page.getByRole('heading', { name: "VA couldn't match your details" })).toBeFocused();
}

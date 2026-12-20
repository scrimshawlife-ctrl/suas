/**
 * Helper preferences (Round 22 F2, proposed for SUAS-specs 0.16.0): the kinds of help a person
 * gives and the times they usually can. They only sort and mark that person's open list; they
 * never hide a request, gate an accept, reach another person, an event or a log, or act as consent.
 */

import { z } from 'zod';
import type { Queryable } from '../db/transaction.js';
import { SERVICE_CATEGORIES, type ServiceCategory } from './request-transitions.js';

/** A day type and a part of the day; Saturday and Sunday of the Pacific date are the weekend. */
export const HELPER_SLOTS = [
  'WEEKDAY_MORNING',
  'WEEKDAY_AFTERNOON',
  'WEEKDAY_EVENING',
  'WEEKEND_MORNING',
  'WEEKEND_AFTERNOON',
  'WEEKEND_EVENING',
] as const;
export type HelperSlot = (typeof HELPER_SLOTS)[number];

export interface HelperPreferences {
  /** In `SERVICE_CATEGORIES` order, without duplicates. */
  readonly categories: readonly ServiceCategory[];
  /** In `HELPER_SLOTS` order, without duplicates. */
  readonly slots: readonly HelperSlot[];
  /** Null when nothing is saved. */
  readonly updatedAt: Date | null;
}

const distinct = (values: readonly string[]) => new Set(values).size === values.length;

/** The whole set a person saves; a duplicate or an unknown key is refused, not cleaned up. */
export const helperPreferencesInput = z
  .object({
    categories: z
      .array(z.enum(SERVICE_CATEGORIES))
      .refine(distinct, { message: 'List each category once.' }),
    slots: z.array(z.enum(HELPER_SLOTS)).refine(distinct, { message: 'List each time once.' }),
  })
  .strict();
export type HelperPreferencesInput = z.infer<typeof helperPreferencesInput>;

const EMPTY: HelperPreferences = { categories: [], slots: [], updatedAt: null };

function inOrder<T extends string>(order: readonly T[], values: readonly string[]): T[] {
  return order.filter((value) => values.includes(value));
}

interface PreferenceRow {
  categories: string[];
  slots: string[];
  updated_at: Date;
}

function fromRow(row: PreferenceRow | undefined): HelperPreferences {
  if (row === undefined) return EMPTY;
  return {
    categories: inOrder(SERVICE_CATEGORIES, row.categories),
    slots: inOrder(HELPER_SLOTS, row.slots),
    updatedAt: row.updated_at,
  };
}

// The enum array is read as text[] so the driver returns a JavaScript array.
const COLUMNS = 'categories::text[] AS categories, slots, updated_at';

export async function readHelperPreferences(
  db: Queryable,
  tenantId: string,
  userId: string,
): Promise<HelperPreferences> {
  const result = await db.query<PreferenceRow>(
    `SELECT ${COLUMNS} FROM helper_preferences WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, userId],
  );
  return fromRow(result.rows[0]);
}

/** Saves the whole set; two empty lists delete the row, since no row means the same thing. */
export async function replaceHelperPreferences(
  db: Queryable,
  tenantId: string,
  userId: string,
  input: HelperPreferencesInput,
): Promise<HelperPreferences> {
  const categories = inOrder(SERVICE_CATEGORIES, input.categories);
  const slots = inOrder(HELPER_SLOTS, input.slots);
  if (categories.length === 0 && slots.length === 0) {
    await db.query(`DELETE FROM helper_preferences WHERE tenant_id = $1 AND user_id = $2`, [
      tenantId,
      userId,
    ]);
    return EMPTY;
  }
  const result = await db.query<PreferenceRow>(
    `INSERT INTO helper_preferences (tenant_id, user_id, categories, slots)
     VALUES ($1, $2, $3::suas_service_category[], $4::text[])
     ON CONFLICT (tenant_id, user_id)
       DO UPDATE SET categories = EXCLUDED.categories, slots = EXCLUDED.slots, updated_at = now()
     RETURNING ${COLUMNS}`,
    [tenantId, userId, categories, slots],
  );
  return fromRow(result.rows[0]);
}

/**
 * The open list's order and mark (requires PostgreSQL), Round 22 F2 plan Task 2: requests that
 * fit the viewer's helper preferences first, then the soonest needed-by, undated last, then
 * newest. Preferences never hide a request, and `mine` and `requested` keep newest first.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { pacificDate } from '../../src/coordination/index.js';
import { encodeTimeIdCursor } from '../../src/db/cursor.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

let app: StartedApp;

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
});

afterAll(async () => {
  await app.close();
});

interface OpenItem {
  readonly service_request_id: string;
  readonly fits_preferences?: boolean;
  readonly needed_by_date: string | null;
}

/** The next Pacific date, from today, whose UTC weekday is `day` (0 Sunday .. 6 Saturday). */
function next(day: number): string {
  const date = new Date(`${pacificDate(new Date())}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + ((day - date.getUTCDay() + 7) % 7));
  return date.toISOString().slice(0, 10);
}
const MONDAY = 1;
const SATURDAY = 6;
const SUNDAY = 0;

type Category = 'FOOD' | 'TRANSPORTATION' | 'SHELTER' | 'PEER_SUPPORT';

/** A submitted request from a new verified Veteran in the viewer's county; returns its id. */
async function request(
  tenantId: string,
  category: Category,
  neededBy?: { readonly date: string; readonly part: string },
): Promise<string> {
  const vet = await createPerson(app, {
    tenantId,
    label: 'vet',
    county: 'SANTA_CLARA',
    verified: true,
  });
  const created = await app.server.inject({
    method: 'POST',
    url: '/api/v0/service-requests',
    headers: keyed(vet),
    payload: {
      category,
      summary: `${category} help`,
      meeting_place: 'Main Street library',
      ...(category === 'TRANSPORTATION' ? { destination: 'Palo Alto clinic' } : {}),
      ...(neededBy !== undefined
        ? { needed_by_date: neededBy.date, needed_by_part: neededBy.part }
        : {}),
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  return created.json().service_request_id as string;
}

async function helper(tenantId: string, preferences?: object): Promise<Actor> {
  const who = await createPerson(app, { tenantId, label: 'helper', county: 'SANTA_CLARA' });
  if (preferences !== undefined) {
    const saved = await app.server.inject({
      method: 'PUT',
      url: '/api/v0/me/helper-preferences',
      headers: who.headers,
      payload: preferences,
    });
    expect(saved.statusCode, saved.body).toBe(200);
  }
  return who;
}

async function list(who: Actor, query: string) {
  return app.server.inject({
    method: 'GET',
    url: `/api/v0/service-requests?${query}`,
    headers: who.headers,
  });
}

async function openItems(who: Actor): Promise<OpenItem[]> {
  const response = await list(who, 'ownership=open');
  expect(response.statusCode).toBe(200);
  return response.json().service_requests as OpenItem[];
}

/** Every page of the open list at `limit=1`, following next_cursor to the end. */
async function pagedIds(who: Actor): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const query: string =
      'ownership=open&limit=1' + (cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`);
    const response = await list(who, query);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    ids.push(...(body.service_requests as OpenItem[]).map((item) => item.service_request_id));
    cursor = body.next_cursor as string | null;
    if (ids.length > 20) throw new Error('the cursor did not terminate');
  } while (cursor !== null);
  return ids;
}

/** The plan's five requests plus an older undated one, oldest first. */
async function board(tenantId: string) {
  const monday = next(MONDAY);
  const saturday = next(SATURDAY);
  const shelterUndated = await request(tenantId, 'SHELTER');
  const foodUndated = await request(tenantId, 'FOOD');
  const foodMondayEvening = await request(tenantId, 'FOOD', { date: monday, part: 'EVENING' });
  const foodSaturdayMorning = await request(tenantId, 'FOOD', { date: saturday, part: 'MORNING' });
  const rideMondayEvening = await request(tenantId, 'TRANSPORTATION', {
    date: monday,
    part: 'EVENING',
  });
  const peerUnreadable = await request(tenantId, 'PEER_SUPPORT');
  // A stored pair that is not a real day (F1 Review Focus 1) must sort as undated.
  await appPool(app).query(
    `UPDATE service_requests
        SET details = details || '{"needed_by_date":"2026-02-30","needed_by_part":"EVENING"}'
      WHERE service_request_id = $1`,
    [peerUnreadable],
  );
  const mondayFirst = monday < saturday;
  return {
    foodUndated,
    foodMondayEvening,
    peerUnreadable,
    shelterUndated,
    // The two dated requests that do not fit, soonest first.
    datedRest: mondayFirst
      ? [rideMondayEvening, foodSaturdayMorning]
      : [foodSaturdayMorning, rideMondayEvening],
    // All three dated requests by needed-by alone: Monday's two share a day, so newest first.
    dated: mondayFirst
      ? [rideMondayEvening, foodMondayEvening, foodSaturdayMorning]
      : [foodSaturdayMorning, rideMondayEvening, foodMondayEvening],
  };
}

describe('the open list ordered by helper preferences', () => {
  it('lists fitting requests first and marks only them, then by needed-by, undated last', async () => {
    const viewerSeed = await createPerson(app, { label: 'seed', county: 'SANTA_CLARA' });
    const tenantId = viewerSeed.tenantId;
    const requests = await board(tenantId);
    const viewer = await helper(tenantId, {
      categories: ['FOOD'],
      slots: ['WEEKDAY_EVENING'],
    });
    const expected = [
      requests.foodMondayEvening,
      requests.foodUndated,
      ...requests.datedRest,
      requests.peerUnreadable,
      requests.shelterUndated,
    ];

    const items = await openItems(viewer);
    expect(items.map((item) => item.service_request_id)).toEqual(expected);
    const marked = items.filter((item) => item.fits_preferences === true);
    expect(marked.map((item) => item.service_request_id)).toEqual([
      requests.foodMondayEvening,
      requests.foodUndated,
    ]);
    expect(items.every((item) => typeof item.fits_preferences === 'boolean')).toBe(true);
    // The unreadable pair is listed as null, as F1 lists it.
    const unreadable = items.find((item) => item.service_request_id === requests.peerUnreadable);
    expect(unreadable?.needed_by_date).toBeNull();

    // Page size 1 crosses the fit boundary, the dated-to-undated step and the undated tie.
    expect(await pagedIds(viewer)).toEqual(expected);
  });

  it('marks nothing and orders by needed-by for a viewer with no or empty preferences', async () => {
    const seed = await createPerson(app, { label: 'seed', county: 'SANTA_CLARA' });
    const requests = await board(seed.tenantId);
    for (const viewer of [
      await helper(seed.tenantId),
      // Times alone fit nothing: no categories means nothing fits.
      await helper(seed.tenantId, { categories: [], slots: ['WEEKDAY_EVENING'] }),
    ]) {
      const items = await openItems(viewer);
      expect(items.some((item) => item.fits_preferences !== false)).toBe(false);
      const ids = items.map((item) => item.service_request_id);
      expect(ids).toEqual([
        ...requests.dated,
        requests.peerUnreadable,
        requests.foodUndated,
        requests.shelterUndated,
      ]);
      expect(await pagedIds(viewer)).toEqual(ids);
    }
  });

  it('fits ANY_TIME to any of the viewer’s times on that day type', async () => {
    const seed = await createPerson(app, { label: 'seed', county: 'SANTA_CLARA' });
    const tenantId = seed.tenantId;
    const saturdayAnyTime = await request(tenantId, 'FOOD', {
      date: next(SATURDAY),
      part: 'ANY_TIME',
    });
    const sundayAfternoon = await request(tenantId, 'FOOD', {
      date: next(SUNDAY),
      part: 'AFTERNOON',
    });
    const saturdayMorning = await request(tenantId, 'FOOD', {
      date: next(SATURDAY),
      part: 'MORNING',
    });
    const mondayAnyTime = await request(tenantId, 'FOOD', {
      date: next(MONDAY),
      part: 'ANY_TIME',
    });
    const viewer = await helper(tenantId, { categories: ['FOOD'], slots: ['WEEKEND_AFTERNOON'] });
    const fits = Object.fromEntries(
      (await openItems(viewer)).map((item) => [item.service_request_id, item.fits_preferences]),
    );
    expect(fits).toEqual({
      [saturdayAnyTime]: true,
      [sundayAfternoon]: true,
      [saturdayMorning]: false,
      [mondayAnyTime]: false,
    });
  });

  it('refuses an open-list cursor in the old (time, id) format, or one that does not decode', async () => {
    const seed = await createPerson(app, { label: 'seed', county: 'SANTA_CLARA' });
    const id = await request(seed.tenantId, 'FOOD');
    const viewer = await helper(seed.tenantId);
    const old = encodeTimeIdCursor({ at: '2026-12-19T10:00:00.123456Z', id });
    for (const cursor of [old, 'nope', encodeTimeIdCursor({ at: 'x', id: 'y' })]) {
      const response = await list(viewer, `ownership=open&cursor=${encodeURIComponent(cursor)}`);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('the other lists', () => {
  it('keep newest first and carry no fits_preferences', async () => {
    const seed = await createPerson(app, { label: 'seed', county: 'SANTA_CLARA' });
    const vet = await createPerson(app, {
      tenantId: seed.tenantId,
      label: 'vet',
      county: 'SANTA_CLARA',
      verified: true,
    });
    const viewer = await helper(seed.tenantId, { categories: ['FOOD'], slots: [] });
    const create = async (payload: object) => {
      const created = await app.server.inject({
        method: 'POST',
        url: '/api/v0/service-requests',
        headers: keyed(vet),
        payload: { category: 'FOOD', summary: 'Groceries', meeting_place: 'Library', ...payload },
      });
      expect(created.statusCode, created.body).toBe(201);
      return created.json().service_request_id as string;
    };
    // The older request is dated and the newer one undated, so needed-by order would swap them.
    const older = await create({ needed_by_date: next(MONDAY), needed_by_part: 'MORNING' });
    const newer = await create({});
    for (const id of [older, newer]) {
      const accepted = await app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/accept`,
        headers: viewer.headers,
      });
      expect(accepted.statusCode).toBe(200);
    }
    for (const [who, ownership] of [
      [viewer, 'mine'],
      [vet, 'requested'],
    ] as const) {
      const response = await list(who, `ownership=${ownership}`);
      const items = response.json().service_requests as OpenItem[];
      expect(items.map((item) => item.service_request_id)).toEqual([newer, older]);
      expect(items.every((item) => !('fits_preferences' in item))).toBe(true);
    }
  });
});

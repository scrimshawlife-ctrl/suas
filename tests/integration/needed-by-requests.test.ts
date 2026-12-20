/**
 * Needed-by on requests and drafts (requires PostgreSQL). R22.2 / D-091 (SUAS-specs 0.15.0):
 * both-or-neither everywhere, and the Pacific today..today + 14 range at create, submit and edit,
 * while a draft PATCH checks only the pair so a draft whose date has passed can be corrected.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import {
  createServiceRequest,
  NeededByOutOfRangeError,
  openCase,
  pacificDate,
} from '../../src/coordination/index.js';
import { withTransaction } from '../../src/db/index.js';
import type { ScriptedModelInference } from '../../src/inference/index.js';
import { EMPTY_DRAFT_FIELDS } from '../../src/intake/assistant.js';
import { createDraft } from '../../src/intake/drafts.js';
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

/** A verified Veteran in Santa Clara, alone in a fresh tenant. */
const veteran = () => createPerson(app, { label: 'vet', county: 'SANTA_CLARA', verified: true });

/** Calendar arithmetic on `YYYY-MM-DD`, at UTC midnight so DST never shifts the day. */
function shiftDate(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

const today = () => pacificDate(new Date());
const FOOD = { category: 'FOOD', summary: 'Groceries', meeting_place: 'Main Street library' };

function plainForm(who: Actor, payload: Record<string, unknown>) {
  return app.server.inject({
    method: 'POST',
    url: '/api/v0/service-requests',
    headers: keyed(who),
    payload,
  });
}

function detail(who: Actor, id: string) {
  return app.server.inject({
    method: 'GET',
    url: `/api/v0/service-requests/${id}`,
    headers: who.headers,
  });
}

async function requestCount(tenantId: string): Promise<number> {
  const result = await appPool(app).query<{ n: string }>(
    `SELECT count(*) AS n FROM service_requests WHERE tenant_id = $1`,
    [tenantId],
  );
  return Number(result.rows[0]?.n);
}

describe('needed-by on the plain form', () => {
  it('stores the pair and returns it on the detail', async () => {
    const vet = await veteran();
    const date = shiftDate(today(), 2);
    const created = await plainForm(vet, {
      ...FOOD,
      needed_by_date: date,
      needed_by_part: 'MORNING',
    });
    expect(created.statusCode).toBe(201);
    const read = await detail(vet, created.json().service_request_id as string);
    expect(read.json()).toMatchObject({ needed_by_date: date, needed_by_part: 'MORNING' });
  });

  it('refuses a date past 14 days or before today, and creates nothing', async () => {
    const vet = await veteran();
    for (const date of [shiftDate(today(), 15), shiftDate(today(), -1)]) {
      const refused = await plainForm(vet, {
        ...FOOD,
        needed_by_date: date,
        needed_by_part: 'EVENING',
      });
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.code).toBe('NEEDED_BY_OUT_OF_RANGE');
    }
    expect(await requestCount(vet.tenantId)).toBe(0);
  });
});

describe('a draft whose needed-by day has passed', () => {
  it('can be corrected by PATCH but is refused at submit and stays a draft', async () => {
    const vet = await veteran();
    const draft = await createDraft(appPool(app), {
      draftId: randomUUID(),
      tenantId: vet.tenantId,
      userId: vet.userId,
      intakeText: 'groceries',
      fields: {
        ...EMPTY_DRAFT_FIELDS,
        category: 'FOOD',
        summary: 'Groceries',
        meetingPlace: 'Main Street library',
      },
    });
    const url = `/api/v0/intake/drafts/${draft.draftId}`;
    const yesterday = shiftDate(today(), -1);

    // The draft PATCH checks the pair only, so a past date is saved like any correction.
    const stale = await app.server.inject({
      method: 'PATCH',
      url,
      headers: vet.headers,
      payload: { needed_by_date: yesterday, needed_by_part: 'ANY_TIME' },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({ needed_by_date: yesterday, needed_by_part: 'ANY_TIME' });
    const half = await app.server.inject({
      method: 'PATCH',
      url,
      headers: vet.headers,
      payload: { needed_by_part: null },
    });
    expect(half.statusCode).toBe(422);
    expect(half.json().error.code).toBe('NEEDED_BY_INCOMPLETE');

    const submitted = await app.server.inject({
      method: 'POST',
      url: `${url}/submit`,
      headers: keyed(vet),
    });
    expect(submitted.statusCode).toBe(422);
    expect(submitted.json().error.code).toBe('NEEDED_BY_OUT_OF_RANGE');
    const after = await app.server.inject({ method: 'GET', url, headers: vet.headers });
    expect(after.json()).toMatchObject({ status: 'DRAFT', needed_by_date: yesterday });
    expect(await requestCount(vet.tenantId)).toBe(0);
  });

  it('is refused once Pacific midnight passes, not UTC midnight', async () => {
    const vet = await veteran();
    // 2026-12-20 is the draft's day: 23:30 PST that night is still in range, 00:30 is not.
    const details = {
      summary: 'Groceries',
      meeting_place: 'Main Street library',
      needed_by_date: '2026-12-20',
      needed_by_part: 'EVENING',
    };
    const create = (now: Date) =>
      withTransaction(appPool(app), async (tx) => {
        const opened = await openCase(tx, {
          tenantId: vet.tenantId,
          veteranUserId: vet.userId,
          actorType: 'VETERAN',
          actorId: vet.userId,
        });
        return createServiceRequest(tx, {
          tenantId: vet.tenantId,
          caseId: opened.supportCase.caseId,
          category: 'FOOD',
          createdBy: vet.userId,
          actorType: 'VETERAN',
          details,
          now,
        });
      });
    await expect(create(new Date('2026-12-21T07:30:00Z'))).resolves.toMatchObject({
      details: { needed_by_date: '2026-12-20' },
    });
    await expect(create(new Date('2026-12-21T08:30:00Z'))).rejects.toThrow(NeededByOutOfRangeError);
  });
});

describe('needed-by on the requester edit', () => {
  it('refuses clearing only the date, and clears both with two nulls', async () => {
    const vet = await veteran();
    const created = await plainForm(vet, {
      ...FOOD,
      needed_by_date: shiftDate(today(), 3),
      needed_by_part: 'AFTERNOON',
    });
    const id = created.json().service_request_id as string;
    const edit = (payload: Record<string, unknown>) =>
      app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/commands/edit`,
        headers: keyed(vet),
        payload,
      });

    const half = await edit({ needed_by_date: null });
    expect(half.statusCode).toBe(422);
    expect(half.json().error.code).toBe('NEEDED_BY_INCOMPLETE');

    const cleared = await edit({ needed_by_date: null, needed_by_part: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ needed_by_date: null, needed_by_part: null });
    expect((await detail(vet, id)).json()).toMatchObject({
      needed_by_date: null,
      needed_by_part: null,
    });
  });

  it('changes only the summary even when the stored needed-by day has passed', async () => {
    const vet = await veteran();
    const created = await plainForm(vet, {
      ...FOOD,
      needed_by_date: today(),
      needed_by_part: 'MORNING',
    });
    const id = created.json().service_request_id as string;
    // The day passes while the request is still open: store yesterday directly.
    const yesterday = shiftDate(today(), -1);
    await appPool(app).query(
      `UPDATE service_requests SET details = details || jsonb_build_object('needed_by_date', $3::text)
        WHERE tenant_id = $1 AND service_request_id = $2`,
      [vet.tenantId, id, yesterday],
    );

    const edited = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${id}/commands/edit`,
      headers: keyed(vet),
      payload: { summary: 'Groceries for two' },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      summary: 'Groceries for two',
      needed_by_date: yesterday,
      needed_by_part: 'MORNING',
    });
  });
});

// R22.3 (D-092): with the setting on, the route offers the model needed-by and tells it the
// Pacific date, and the proposal comes back on the draft for the Veteran to confirm.
describe('needed-by on the request lists (R22.5)', () => {
  interface ListItem {
    readonly service_request_id: string;
    readonly needed_by_date: string | null;
    readonly needed_by_part: string | null;
  }

  async function list(who: Actor, ownership: 'open' | 'mine' | 'requested') {
    const response = await app.server.inject({
      method: 'GET',
      url: `/api/v0/service-requests?ownership=${ownership}`,
      headers: who.headers,
    });
    expect(response.statusCode).toBe(200);
    return { body: response.body, items: response.json().service_requests as ListItem[] };
  }

  const neededBy = (items: readonly ListItem[]) =>
    items.map((item) => [item.service_request_id, item.needed_by_date, item.needed_by_part]);

  it('returns the pair on all three lists, null when absent', async () => {
    const vet = await createPerson(app, {
      label: 'vet',
      county: 'SANTA_CLARA',
      verified: true,
      displayName: 'Dee R.',
    });
    const helper = await createPerson(app, {
      tenantId: vet.tenantId,
      label: 'helper',
      county: 'SANTA_CLARA',
    });
    const date = shiftDate(today(), 3);
    // The older request has needed-by and the newer one has none: the open list puts the dated
    // one first (Round 22 F2), while mine and requested stay newest first.
    const dated = await plainForm(vet, {
      category: 'TRANSPORTATION',
      summary: 'A ride to the clinic',
      timing: 'after the morning shift',
      meeting_place: 'Main Street library',
      destination: 'Palo Alto clinic',
      needed_by_date: date,
      needed_by_part: 'AFTERNOON',
    });
    const datedId = dated.json().service_request_id as string;
    const plain = await plainForm(vet, FOOD);
    const plainId = plain.json().service_request_id as string;
    const expected = [
      [plainId, null, null],
      [datedId, date, 'AFTERNOON'],
    ];

    const open = await list(helper, 'open');
    expect(neededBy(open.items)).toEqual([...expected].reverse());
    // Minimum necessary: no timing, place, destination or name on the open list.
    for (const item of open.items) {
      expect(Object.keys(item).sort()).toEqual([
        'category',
        'county',
        'created_at',
        'fits_preferences',
        'needed_by_date',
        'needed_by_part',
        'service_request_id',
        'status',
        'summary',
        'widened',
      ]);
    }
    for (const text of ['after the morning shift', 'Main Street', 'Palo Alto', 'Dee R.']) {
      expect(open.body).not.toContain(text);
    }
    expect(neededBy((await list(vet, 'requested')).items)).toEqual(expected);

    for (const id of [datedId, plainId]) {
      const accepted = await app.server.inject({
        method: 'POST',
        url: `/api/v0/service-requests/${id}/accept`,
        headers: helper.headers,
      });
      expect(accepted.statusCode).toBe(200);
    }
    expect(neededBy((await list(helper, 'mine')).items)).toEqual(expected);

    // A holder keeps only ids and status of a cancelled request (R19.1), so no needed-by.
    const cancelled = await app.server.inject({
      method: 'POST',
      url: `/api/v0/service-requests/${datedId}/commands/cancel`,
      headers: keyed(vet),
      payload: { reason: 'no longer needed' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(neededBy((await list(helper, 'mine')).items)).toEqual([
      [plainId, null, null],
      [datedId, null, null],
    ]);
  });

  it('lists null for a stored pair that is not readable', async () => {
    const vet = await veteran();
    const created = await plainForm(vet, FOOD);
    const id = created.json().service_request_id as string;
    for (const keys of [
      { needed_by_date: '2026-02-30', needed_by_part: 'MORNING' },
      { needed_by_date: shiftDate(today(), 2), needed_by_part: 'NOON' },
    ]) {
      await appPool(app).query(
        `UPDATE service_requests SET details = details || $2::jsonb WHERE service_request_id = $1`,
        [id, JSON.stringify(keys)],
      );
      expect(neededBy((await list(vet, 'requested')).items)).toEqual([[id, null, null]]);
    }
  });
});

describe('the Intake Assistant with needed-by extraction enabled', () => {
  let assisted: StartedApp;

  beforeAll(async () => {
    assisted = await startApp({
      env: validEnv({
        SUAS_MIGRATIONS_MODE: 'apply',
        DATABASE_URL: testDatabaseUrl(),
        SUAS_MODEL_INFERENCE_MODE: 'fake',
        SUAS_INTAKE_NEEDED_BY_EXTRACTION: 'enabled',
      }),
      listen: false,
    });
  });

  afterAll(async () => {
    await assisted.close();
  });

  it('proposes needed-by on the draft and sends the model the Pacific date', async () => {
    const vet = await createPerson(assisted, { label: 'vet', verified: true });
    const model = assisted.modelInference as ScriptedModelInference;
    const date = shiftDate(today(), 2);
    model.enqueue(
      {
        ok: true,
        text: '',
        toolCalls: [
          {
            id: 'd1',
            name: 'draft_service_request',
            input: { ...FOOD, needed_by_date: date, needed_by_part: 'MORNING' },
          },
        ],
      },
      { ok: true, text: 'I drafted it. Check it before you submit.', toolCalls: [] },
    );

    const created = await assisted.server.inject({
      method: 'POST',
      url: '/api/v0/intake/drafts',
      headers: vet.headers,
      payload: { text: 'I need groceries the day after tomorrow, in the morning.' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().draft).toMatchObject({ needed_by_date: date, needed_by_part: 'MORNING' });

    const sent = model.requests().at(-2);
    const part = sent?.messages[0]?.parts[0];
    expect(part?.type === 'text' ? part.text : '').toMatch(
      /^Today is \w+day \d{4}-\d{2}-\d{2} \(Pacific time\)\./,
    );
    const draftTool = sent?.tools.find((tool) => tool.name === 'draft_service_request');
    expect(draftTool?.inputSchema.properties).toHaveProperty('needed_by_date');
  });
});

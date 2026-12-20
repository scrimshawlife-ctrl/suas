/**
 * Helper preferences (requires PostgreSQL), Round 22 F2 plan Task 1: one row per person, read and
 * replaced only by that person, sorted, deleted with the account and included in the D-007 export.
 */

import { createDecipheriv, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { buildPilotExport } from '../../src/privacy/index.js';
import { appPool, createPerson, keyed, type Actor } from '../helpers/actors.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

const URL = '/api/v0/me/helper-preferences';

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

const person = (label = 'helper') => createPerson(app, { label, county: 'SANTA_CLARA' });

const read = (who: Actor) => app.server.inject({ method: 'GET', url: URL, headers: who.headers });

const save = (who: Actor, payload: unknown) =>
  app.server.inject({ method: 'PUT', url: URL, headers: who.headers, payload: payload as object });

async function rowCount(who: Actor): Promise<number> {
  const result = await appPool(app).query(
    `SELECT 1 FROM helper_preferences WHERE tenant_id = $1 AND user_id = $2`,
    [who.tenantId, who.userId],
  );
  return result.rowCount ?? 0;
}

describe('GET and PUT /api/v0/me/helper-preferences', () => {
  it('answers empty lists and a null updated_at when nothing is saved', async () => {
    const helper = await person();
    const response = await read(helper);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ categories: [], slots: [], updated_at: null });
  });

  it('needs a signed-in person', async () => {
    expect((await app.server.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
    const put = await app.server.inject({
      method: 'PUT',
      url: URL,
      payload: { categories: [], slots: [] },
    });
    expect(put.statusCode).toBe(401);
  });

  it('saves and reads back both lists in their fixed order', async () => {
    const helper = await person();
    const saved = await save(helper, {
      categories: ['PEER_SUPPORT', 'FOOD'],
      slots: ['WEEKEND_MORNING', 'WEEKDAY_EVENING', 'WEEKDAY_MORNING'],
    });
    expect(saved.statusCode).toBe(200);
    const expected = {
      categories: ['FOOD', 'PEER_SUPPORT'],
      slots: ['WEEKDAY_MORNING', 'WEEKDAY_EVENING', 'WEEKEND_MORNING'],
      updated_at: expect.any(String),
    };
    expect(saved.json()).toEqual(expected);
    expect((await read(helper)).json()).toEqual({
      ...expected,
      updated_at: saved.json().updated_at,
    });
  });

  it('removes the row when both lists are empty', async () => {
    const helper = await person();
    await save(helper, { categories: ['SHELTER'], slots: [] });
    expect(await rowCount(helper)).toBe(1);
    const cleared = await save(helper, { categories: [], slots: [] });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ categories: [], slots: [], updated_at: null });
    expect(await rowCount(helper)).toBe(0);
  });

  it('refuses an unknown or reserved category, an unknown slot or a duplicate, saving nothing', async () => {
    const helper = await person();
    const kept = { categories: ['FOOD'], slots: ['WEEKDAY_EVENING'] };
    await save(helper, kept);
    for (const body of [
      { categories: ['BENEFITS'], slots: [] },
      { categories: ['FOOD'], slots: ['WEEKDAY_NIGHT'] },
      { categories: ['FOOD', 'FOOD'], slots: [] },
      { categories: ['FOOD'], slots: ['WEEKEND_EVENING', 'WEEKEND_EVENING'] },
      { categories: ['FOOD'] },
      { categories: ['FOOD'], slots: [], user_id: helper.userId },
    ]) {
      const refused = await save(helper, body);
      expect(refused.statusCode, JSON.stringify(body)).toBe(400);
      expect(refused.json().error.code).toBe('VALIDATION_FAILED');
    }
    expect((await read(helper)).json()).toMatchObject(kept);
  });

  it('shows each person only their own preferences', async () => {
    const one = await person('one');
    const other = await person('other');
    await save(one, { categories: ['TRANSPORTATION'], slots: ['WEEKEND_AFTERNOON'] });
    expect((await read(other)).json()).toEqual({ categories: [], slots: [], updated_at: null });
  });
});

describe('helper preferences and the account', () => {
  it('are deleted with the account', async () => {
    const helper = await person();
    await save(helper, { categories: ['FOOD'], slots: ['WEEKDAY_MORNING'] });
    const deleted = await app.server.inject({
      method: 'POST',
      url: '/api/v0/me/commands/delete-account',
      headers: keyed(helper),
      payload: {},
    });
    expect(deleted.statusCode).toBe(204);
    expect(await rowCount(helper)).toBe(0);
  });

  it('are in the D-007 export, and another person’s are not', async () => {
    const helper = await person();
    const other = await createPerson(app, { tenantId: helper.tenantId, label: 'other' });
    await save(helper, { categories: ['SHELTER'], slots: ['WEEKEND_EVENING'] });
    await save(other, { categories: ['PEER_SUPPORT'], slots: [] });
    const key = randomBytes(32);
    const result = await buildPilotExport(appPool(app), {
      tenantId: helper.tenantId,
      subjectUserId: helper.userId,
      kind: 'EXPORT',
      requestId: `prefs-export-${helper.userId}`,
      verifier: 'verified-account-channel',
      authorizer: 'privacy-lead',
      affectedSystems: ['system_of_record'],
      actorId: 'privacy-operations',
      encryptionKey: key,
    });
    const decipher = createDecipheriv('aes-256-gcm', key, result.iv);
    decipher.setAuthTag(result.authTag);
    const plaintext = Buffer.concat([decipher.update(result.ciphertext), decipher.final()]);
    const { files } = JSON.parse(plaintext.toString()) as { files: Record<string, string> };
    expect(JSON.parse(files['helper_preferences.json'] ?? '[]')).toEqual([
      expect.objectContaining({
        user_id: helper.userId,
        categories: ['SHELTER'],
        slots: ['WEEKEND_EVENING'],
      }),
    ]);
  });
});

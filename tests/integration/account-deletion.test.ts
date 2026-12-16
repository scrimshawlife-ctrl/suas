/**
 * R21.4 (SUAS-specs 0.14.0): `POST /api/v0/me/commands/delete-account` deletes the signed-in
 * user's own account with the scrub steps of PRIVACY.md §10, ends every session and keeps events.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApp, type StartedApp } from '../../src/app.js';
import { createUser } from '../../src/identity/users.js';
import {
  AccountDeletionBlockedError,
  assertRecentSignInForDeletion,
  ReauthenticationRequiredError,
} from '../../src/privacy/index.js';
import { syntheticEmail } from '../../src/testing/fixture-boundary.js';
import { appPool, bearer, createPerson, keyed } from '../helpers/actors.js';
import { resetKernelTables } from '../helpers/db.js';
import { testDatabaseUrl, validEnv } from '../helpers/env.js';

const URL = '/api/v0/me/commands/delete-account';
const ADDRESS_TABLES = ['users', 'auth_challenges', 'notifications', 'trusted_contacts'];

let app: StartedApp;
const pool = () => appPool(app);

beforeAll(async () => {
  app = await startApp({
    env: validEnv({ SUAS_MIGRATIONS_MODE: 'apply', DATABASE_URL: testDatabaseUrl() }),
    listen: false,
  });
});
beforeEach(() => resetKernelTables(pool()));
afterAll(async () => {
  await resetKernelTables(pool());
  await app.close();
});

/** The 403 content docs/openapi/v0.json gives clients; its example must match the live body. */
const documented403Example = (): unknown =>
  (
    JSON.parse(
      readFileSync(new globalThis.URL('../../docs/openapi/v0.json', import.meta.url), 'utf8'),
    ) as {
      paths: Record<string, { post: { responses: Record<string, Record<string, unknown>> } }>;
    }
  ).paths[URL]?.post.responses['403']?.['content'];

const deleteAccount = (headers: Record<string, string>) =>
  app.server.inject({ method: 'POST', url: URL, headers, payload: {} });

const deletionAudits = async (userId: string) =>
  (
    await pool().query<{ actor_type: string; actor_id: string; payload: unknown }>(
      `SELECT actor_type, actor_id, payload FROM audit_events
        WHERE event_type = 'DELETION_REQUEST' AND target_id = $1`,
      [userId],
    )
  ).rows;

const countFor = async (table: string, tenantId: string) =>
  Number(
    (
      await pool().query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [
        tenantId,
      ])
    ).rows[0]?.n,
  );

interface Owner {
  readonly tenantId: string;
  readonly userId: string;
  readonly email: string;
}

/**
 * The owner's own rows (challenges, a send, an invitation it sent) plus an invitation that
 * `inviterId` sent to the owner's address, which belongs to the inviter. Returns that row's id.
 */
async function leaveTrail(owner: Owner, inviterId: string): Promise<string> {
  await pool().query(
    `INSERT INTO auth_challenges (auth_challenge_id, tenant_id, user_id, method,
        destination, secret_hash, max_attempts, issued_at, expires_at)
      VALUES ($1, $2, $3, 'EMAIL_OTP', $4, 'hash', 5, now(), now() + interval '1 hour'),
             ($5, $2, NULL, 'EMAIL_OTP', $4, 'hash', 5, now(), now() + interval '1 hour')`,
    [randomUUID(), owner.tenantId, owner.userId, owner.email, randomUUID()],
  );
  await pool().query(
    `INSERT INTO notifications (notification_id, tenant_id, recipient_user_id, destination,
       reason, channel, consent_basis, template_version)
     VALUES ($1, $2, $3, $4, 'TEST', 'EMAIL', 'TEST', 'v1')`,
    [randomUUID(), owner.tenantId, owner.userId, owner.email],
  );
  const inviterRow = randomUUID();
  await pool().query(
    `INSERT INTO trusted_contacts (trusted_contact_id, tenant_id, veteran_user_id,
       relationship_label, invite_email)
     VALUES ($1, $2, $3, 'friend', $4), ($5, $2, $6, 'friend', $7)`,
    [
      inviterRow,
      owner.tenantId,
      inviterId,
      owner.email,
      randomUUID(),
      owner.userId,
      syntheticEmail(`own-invite-${owner.userId.slice(0, 8)}`),
    ],
  );
  return inviterRow;
}

const trustedContactRow = async (id: string) =>
  (await pool().query('SELECT * FROM trusted_contacts WHERE trusted_contact_id = $1', [id]))
    .rows[0] as unknown;

/** "table.column" for every text column of ADDRESS_TABLES that contains `email`. */
async function columnsHolding(email: string): Promise<string[]> {
  const columns = await pool().query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1)
        AND data_type IN ('text', 'character varying')`,
    [ADDRESS_TABLES],
  );
  const hits: string[] = [];
  for (const { table_name: table, column_name: column } of columns.rows) {
    const found = await pool().query(
      `SELECT 1 FROM "${table}" WHERE position(lower($1) IN lower("${column}")) > 0 LIMIT 1`,
      [email],
    );
    if ((found.rowCount ?? 0) > 0) hits.push(`${table}.${column}`);
  }
  return hits.sort();
}

/**
 * Review of #404: the scrub names its columns, so every column of a table it keeps rows of must be
 * listed here as scrubbed or as kept on purpose. A new column fails the test until it is sorted.
 * auth_challenges is absent: the scrub deletes its rows whole.
 */
const SCRUBBED_COLUMNS = [
  'users.email',
  'users.phone',
  'users.display_name',
  'notifications.destination',
  'trusted_contacts.invite_email',
  'trusted_contacts.invite_phone',
  'trusted_contacts.relationship_label',
];
const KEPT_COLUMNS: Record<string, string> = {
  'users.user_id': 'ID',
  'users.tenant_id': 'ID',
  'users.status': 'REVOKED marks the deletion',
  'users.county': 'service county enum, not in the R21.4 scrub list',
  'users.created_at': 'time',
  'users.updated_at': 'time',
  'users.deleted_at': 'time of the deletion',
  'notifications.notification_id': 'ID',
  'notifications.tenant_id': 'ID',
  'notifications.recipient_user_id': 'ID',
  'notifications.reason': 'code',
  'notifications.channel': 'enum',
  'notifications.consent_basis': 'code',
  'notifications.template_version': 'code',
  'notifications.dedupe_key': 'built from IDs',
  'notifications.delivery_status': 'enum',
  'notifications.attempt_count': 'count',
  'notifications.max_attempts': 'count',
  'notifications.last_attempt_at': 'time',
  'notifications.sent_at': 'time',
  'notifications.cancelled_at': 'time',
  'notifications.cancel_reason': 'code',
  'notifications.subject_type': 'code',
  'notifications.subject_id': 'ID',
  'notifications.created_at': 'time',
  'notifications.updated_at': 'time',
  'notifications.send_claim_token': 'ID',
  'notifications.send_claimed_at': 'time',
  'trusted_contacts.trusted_contact_id': 'ID',
  'trusted_contacts.tenant_id': 'ID',
  'trusted_contacts.veteran_user_id': 'ID',
  'trusted_contacts.contact_user_id': 'ID',
  'trusted_contacts.status': 'REMOVED marks the deletion',
  'trusted_contacts.invite_template_version': 'code',
  'trusted_contacts.invited_at': 'time',
  'trusted_contacts.accepted_at': 'time',
  'trusted_contacts.ended_at': 'time',
  'trusted_contacts.updated_at': 'time',
};

describe('POST /api/v0/me/commands/delete-account', () => {
  it('answers 204, ends every session, blanks the account and keeps earlier events', async () => {
    const person = await createPerson(app, {
      label: 'delete-me',
      verified: true,
      displayName: 'Delete M.',
    });
    const other = await bearer(app, person.tenantId, person.userId);
    expect(
      (await app.server.inject({ method: 'POST', url: '/api/v0/cases', headers: keyed(person) }))
        .statusCode,
    ).toBeLessThan(300);
    const auditsBefore = await countFor('audit_events', person.tenantId);
    const domainBefore = await countFor('domain_events', person.tenantId);
    expect(domainBefore).toBeGreaterThan(0);

    const reply = await deleteAccount(keyed(person));
    expect(reply.statusCode).toBe(204);
    expect(reply.body).toBe('');

    for (const headers of [person.headers, other]) {
      const me = await app.server.inject({ method: 'GET', url: '/api/v0/veterans/me', headers });
      expect(me.statusCode).toBe(401);
    }
    const row = await pool().query(
      `SELECT status, deleted_at IS NOT NULL AS deleted, email, phone, display_name
         FROM users WHERE user_id = $1`,
      [person.userId],
    );
    expect(row.rows[0]).toEqual({
      status: 'REVOKED',
      deleted: true,
      email: null,
      phone: null,
      display_name: null,
    });
    expect(await deletionAudits(person.userId)).toEqual([
      {
        actor_type: 'USER',
        actor_id: person.userId,
        payload: { fulfillment: 'USER_DELETE_ACCOUNT', automatic_event_purge: false },
      },
    ]);
    expect(await countFor('audit_events', person.tenantId)).toBe(auditsBefore + 1);
    expect(await countFor('domain_events', person.tenantId)).toBe(domainBefore);
  });

  it('has every column of the tables it scrubs listed as scrubbed or kept on purpose', async () => {
    const columns = await pool().query<{ name: string }>(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ANY($1)`,
      [['users', 'notifications', 'trusted_contacts']],
    );
    expect(columns.rows.map((row) => row.name).sort()).toEqual(
      [...SCRUBBED_COLUMNS, ...Object.keys(KEPT_COLUMNS)].sort(),
    );
  });

  it('scrubs only rows linked to the account and ends its own invitations', async () => {
    const tenantId = randomUUID();
    const person = await createPerson(app, { tenantId, label: 'trail' });
    const inviter = await createPerson(app, { tenantId, label: 'inviter' });
    const email = person.user.email ?? '';
    const inviterRow = await leaveTrail({ tenantId, userId: person.userId, email }, inviter.userId);
    const inviterRowBefore = await trustedContactRow(inviterRow);
    // R21.15 (g): an accepted link another Veteran made with this person as the contact.
    const acceptedRow = randomUUID();
    await pool().query(
      `INSERT INTO trusted_contacts (trusted_contact_id, tenant_id, veteran_user_id,
         contact_user_id, relationship_label, invite_email, status, accepted_at)
       VALUES ($1, $2, $3, $4, 'my brother Sam', $5, 'ACCEPTED', now())`,
      [
        acceptedRow,
        tenantId,
        inviter.userId,
        person.userId,
        syntheticEmail(`accepted-${person.userId.slice(0, 8)}`),
      ],
    );
    const unowned = randomUUID();
    const othersNotice = randomUUID();
    await pool().query(
      `INSERT INTO notifications (notification_id, tenant_id, recipient_user_id, destination,
         reason, channel, consent_basis, template_version)
       VALUES ($1, $3, NULL, upper($5), 'TEST', 'EMAIL', 'TEST', 'v1'),
              ($2, $3, $4, $5, 'TEST', 'EMAIL', 'TEST', 'v1')`,
      [unowned, othersNotice, tenantId, inviter.userId, email],
    );
    const destination = async (id: string) =>
      (
        await pool().query<{ destination: string | null }>(
          'SELECT destination FROM notifications WHERE notification_id = $1',
          [id],
        )
      ).rows[0]?.destination;
    expect(await columnsHolding(email)).toEqual([
      'auth_challenges.destination',
      'notifications.destination',
      'trusted_contacts.invite_email',
      'users.email',
    ]);

    expect((await deleteAccount(keyed(person))).statusCode).toBe(204);

    // Security review (R21.4 build): an invitation another Veteran sent to this address is that
    // Veteran's row, so deleting this account leaves it exactly as it was.
    expect(await columnsHolding(email)).toEqual([
      'notifications.destination',
      'trusted_contacts.invite_email',
    ]);
    expect(await trustedContactRow(inviterRow)).toEqual(inviterRowBefore);
    // An unowned send to the address has no other owner, so it loses the address; one linked
    // to another person stays theirs.
    expect(await destination(unowned)).toBeNull();
    expect(await destination(othersNotice)).toBe(email);
    const own = await pool().query<{ status: string; invite_email: string }>(
      'SELECT status, invite_email FROM trusted_contacts WHERE veteran_user_id = $1',
      [person.userId],
    );
    expect(own.rows[0]?.status).toBe('REMOVED');
    expect(own.rows[0]?.invite_email).toMatch(/^removed-[0-9a-f-]{36}@scrubbed\.invalid$/);
    // R21.15 (g): every row the deletion ended loses its free-text label, on both sides.
    const ended = await pool().query<{ status: string; relationship_label: string }>(
      `SELECT status, relationship_label FROM trusted_contacts
        WHERE veteran_user_id = $1 OR trusted_contact_id = $2`,
      [person.userId, acceptedRow],
    );
    expect(ended.rows).toEqual([
      { status: 'REMOVED', relationship_label: 'removed' },
      { status: 'REMOVED', relationship_label: 'removed' },
    ]);
    const audit = JSON.stringify(await deletionAudits(person.userId));
    expect(audit.toLowerCase()).not.toContain(email.toLowerCase());
  });

  // Review 2026-11-24 (#369): an address is unique per tenant only, so the scrub must not reach
  // another tenant's challenges, notifications or invites for the same address.
  it("leaves another tenant's rows for the same address untouched", async () => {
    const person = await createPerson(app, { label: 'tenant-a' });
    const email = person.user.email ?? '';
    const otherTenant = randomUUID();
    const otherUser = randomUUID();
    await createUser(pool(), { userId: otherUser, tenantId: otherTenant, email, status: 'ACTIVE' });
    await leaveTrail({ tenantId: otherTenant, userId: otherUser, email }, otherUser);

    expect((await deleteAccount(keyed(person))).statusCode).toBe(204);

    for (const [table, column] of [
      ['auth_challenges', 'destination'],
      ['notifications', 'destination'],
      ['trusted_contacts', 'invite_email'],
      ['users', 'email'],
    ] as const) {
      const kept = await pool().query(
        `SELECT 1 FROM ${table} WHERE tenant_id = $1 AND lower(${column}) = lower($2)`,
        [otherTenant, email],
      );
      expect(kept.rowCount, table).toBeGreaterThan(0);
    }
  });

  it('is safe to replay and to send twice at once: one deletion, one audit', async () => {
    const person = await createPerson(app, { label: 'replay' });
    const key = randomUUID();
    const second = await bearer(app, person.tenantId, person.userId);
    const [a, b] = await Promise.all([
      deleteAccount(keyed(person, key)),
      deleteAccount(keyed({ headers: second })),
    ]);
    expect([a.statusCode, b.statusCode]).toContain(204);
    for (const reply of [a, b]) expect([204, 401, 409]).toContain(reply.statusCode);

    const replay = await deleteAccount(keyed(person, key));
    expect(replay.statusCode).toBe(401);
    expect(await deletionAudits(person.userId)).toHaveLength(1);
  });

  // Security review (R21.4 build): VA tries are counted per user id, so deleting and signing up
  // again must not reset them. Deletion waits until the last try leaves the 24-hour window.
  it('refuses with 409 ACCOUNT_DELETION_BLOCKED while a VA try is in its window', async () => {
    const person = await createPerson(app, { label: 'va-try' });
    const attempt = randomUUID();
    await pool().query(
      `INSERT INTO veteran_verifications (verification_id, tenant_id, user_id, method, status,
         source, source_contract_version, not_confirmed_reason, provider_environment,
         idempotency_key, created_at)
       VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'NOT_CONFIRMED', 'VA', 'test',
               'PERSON_NOT_FOUND', 'SANDBOX', $4, now() - interval '23 hours')`,
      [attempt, person.tenantId, person.userId, randomUUID()],
    );

    const blocked = await deleteAccount(keyed(person));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('ACCOUNT_DELETION_BLOCKED');
    expect(blocked.json().error.message).toBe(new AccountDeletionBlockedError(3600).message);
    const wait = Number(blocked.headers['retry-after']);
    expect(wait).toBeGreaterThan(3000);
    expect(wait).toBeLessThanOrEqual(3600);
    expect(await deletionAudits(person.userId)).toEqual([]);

    await pool().query(
      `UPDATE veteran_verifications SET created_at = now() - interval '25 hours'
        WHERE verification_id = $1`,
      [attempt],
    );
    expect((await deleteAccount(keyed(person))).statusCode).toBe(204);
  });

  // Licence submissions are limited per user id too (L8.3), so they block deletion the same way.
  it('refuses with 409 while a licence submission is in its window', async () => {
    const person = await createPerson(app, { label: 'licence-try' });
    const attempt = randomUUID();
    const review = randomUUID();
    // The VA answer the review binds to is older than the window, so only the review counts.
    await pool().query(
      `INSERT INTO veteran_verifications (verification_id, tenant_id, user_id, method, status,
         source, source_contract_version, not_confirmed_reason, provider_environment,
         idempotency_key, created_at)
       VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'NOT_CONFIRMED', 'VA', 'test',
               'PERSON_NOT_FOUND', 'SANDBOX', $4, now() - interval '30 hours')`,
      [attempt, person.tenantId, person.userId, randomUUID()],
    );
    await pool().query(
      `INSERT INTO veteran_licence_reviews (review_id, tenant_id, user_id, status, va_attempt_id,
         notice_version, created_at)
       VALUES ($1, $2, $3, 'AWAITING_REVIEW', $4, 'licence-notice-v1', now() - interval '23 hours')`,
      [review, person.tenantId, person.userId, attempt],
    );

    const blocked = await deleteAccount(keyed(person));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('ACCOUNT_DELETION_BLOCKED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    await pool().query(
      `UPDATE veteran_licence_reviews SET created_at = now() - interval '25 hours'
        WHERE review_id = $1`,
      [review],
    );
    expect((await deleteAccount(keyed(person))).statusCode).toBe(204);
  });

  // Security review (R21.4 build): the window check runs after the user row is locked, so a VA
  // try still being written when deletion starts is seen once it commits.
  it('refuses when a VA try commits while the deletion waits on the user row', async () => {
    const person = await createPerson(app, { label: 'va-race' });
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      // The foreign key check share-locks the user row until this commits.
      await client.query(
        `INSERT INTO veteran_verifications (verification_id, tenant_id, user_id, method, status,
           source, source_contract_version, provider_environment, idempotency_key)
         VALUES ($1, $2, $3, 'VA_VETERAN_STATUS', 'PENDING', 'VA', 'test', 'SANDBOX', $4)`,
        [randomUUID(), person.tenantId, person.userId, randomUUID()],
      );
      const pending = deleteAccount(keyed(person));
      await new Promise((resolve) => setTimeout(resolve, 500));
      await client.query('COMMIT');
      const reply = await pending;
      expect(reply.statusCode).toBe(409);
      expect(reply.json().error.code).toBe('ACCOUNT_DELETION_BLOCKED');
    } finally {
      client.release();
    }
    expect(await deletionAudits(person.userId)).toEqual([]);
    const live = await pool().query(
      'SELECT 1 FROM users WHERE user_id = $1 AND deleted_at IS NULL',
      [person.userId],
    );
    expect(live.rowCount).toBe(1);
  });

  // R21.10 (SUAS-specs 0.14.0), review of #404: a stolen long-lived session must not be enough
  // to delete the account, so the session has to come from a sign-in in the last 10 minutes.
  describe('recent sign-in', () => {
    const ageSession = (userId: string, minutes: number) =>
      pool().query(
        `UPDATE sessions SET issued_at = now() - make_interval(mins => $2) WHERE user_id = $1`,
        [userId, minutes],
      );
    const liveAccount = async (userId: string) =>
      (
        await pool().query(
          `SELECT status, deleted_at, email IS NOT NULL AS has_email FROM users WHERE user_id = $1`,
          [userId],
        )
      ).rows[0] as unknown;

    it('refuses a session signed in 11 minutes ago with 403 REAUTHENTICATION_REQUIRED', async () => {
      const person = await createPerson(app, { label: 'stale-session' });
      await ageSession(person.userId, 11);

      const refused = await deleteAccount(keyed(person));
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('REAUTHENTICATION_REQUIRED');
      // The message must not reveal the window, so a stolen session's age cannot be probed.
      expect(refused.json().error.message).toBe('Sign in again to delete this account.');
      expect(documented403Example()).toMatchObject({
        'application/json': { example: refused.json() },
      });
      expect(await deletionAudits(person.userId)).toEqual([]);
      expect(await liveAccount(person.userId)).toEqual({
        status: 'ACTIVE',
        deleted_at: null,
        has_email: true,
      });
      const me = await app.server.inject({
        method: 'GET',
        url: '/api/v0/veterans/me',
        headers: person.headers,
      });
      expect(me.statusCode).not.toBe(401);
    });

    // now() is fixed inside a transaction, so the boundary is exact on the database clock.
    it('allows a sign-in exactly 600 s old and refuses one 601 s old', async () => {
      const client = await pool().connect();
      try {
        await client.query('BEGIN');
        const now = (await client.query<{ now: Date }>('SELECT now() AS now')).rows[0]?.now;
        if (now === undefined) throw new Error('no database time');
        const signedInSecondsAgo = (seconds: number) => ({
          issuedAt: new Date(now.getTime() - seconds * 1000),
        });
        await expect(
          assertRecentSignInForDeletion(client, signedInSecondsAgo(600)),
        ).resolves.toBeUndefined();
        await expect(
          assertRecentSignInForDeletion(client, signedInSecondsAgo(601)),
        ).rejects.toThrow(ReauthenticationRequiredError);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    // Review of #412: instances may disagree on the time, so the age is read from the database
    // clock that wrote issued_at, never from the server's own clock.
    it('judges the sign-in age by the database clock, not the server clock', async () => {
      const fresh = await createPerson(app, { label: 'skew-fast' });
      const stale = await createPerson(app, { label: 'skew-slow' });
      await ageSession(stale.userId, 11);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 15 * 60 * 1000);
        expect((await deleteAccount(keyed(fresh))).statusCode).toBe(204);
        vi.setSystemTime(Date.now() - 30 * 60 * 1000);
        const refused = await deleteAccount(keyed(stale));
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.code).toBe('REAUTHENTICATION_REQUIRED');
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses a sign-in time in the future or missing', async () => {
      const person = await createPerson(app, { label: 'future-sign-in' });
      await pool().query(
        `UPDATE sessions SET issued_at = now() + interval '5 minutes' WHERE user_id = $1`,
        [person.userId],
      );
      const refused = await deleteAccount(keyed(person));
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('REAUTHENTICATION_REQUIRED');
      expect(await deletionAudits(person.userId)).toEqual([]);
      // The column is NOT NULL; the guard still refuses a session built without one.
      await expect(assertRecentSignInForDeletion(pool(), { issuedAt: null })).rejects.toThrow(
        ReauthenticationRequiredError,
      );
    });

    it('deletes with a session signed in within the last 10 minutes', async () => {
      const person = await createPerson(app, { label: 'fresh-session' });
      await ageSession(person.userId, 9);
      expect((await deleteAccount(keyed(person))).statusCode).toBe(204);
    });

    it('still refuses an old session that replays the same Idempotency-Key', async () => {
      const person = await createPerson(app, { label: 'stale-replay' });
      await ageSession(person.userId, 11);
      const key = randomUUID();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await deleteAccount(keyed(person, key));
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.code).toBe('REAUTHENTICATION_REQUIRED');
      }
      // Refused before the idempotency layer, so no stored outcome exists to replay.
      const records = await pool().query(
        'SELECT 1 FROM command_idempotency_records WHERE idempotency_key = $1',
        [key],
      );
      expect(records.rowCount).toBe(0);
      expect(await deletionAudits(person.userId)).toEqual([]);
    });
  });

  it('refuses without a session, without an Idempotency-Key, and with a body field', async () => {
    expect((await deleteAccount({ 'idempotency-key': randomUUID() })).statusCode).toBe(401);
    const person = await createPerson(app, { label: 'refused' });
    expect((await deleteAccount(person.headers)).statusCode).toBe(400);
    const withField = await app.server.inject({
      method: 'POST',
      url: URL,
      headers: keyed(person),
      payload: { confirm: true },
    });
    expect(withField.statusCode).toBe(400);
    expect(await deletionAudits(person.userId)).toEqual([]);
  });
});

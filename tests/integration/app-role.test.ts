/**
 * R21.9(b) (SUAS-specs 0.14.0): the least-privilege app role against the TEST database. A unique
 * role name keeps runs apart (roles are cluster-wide); it is dropped afterwards.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureAppRole, scramSha256Verifier } from '../../src/db/app-role.js';
import { loadMigrationFiles, MIGRATIONS_TABLE } from '../../src/db/index.js';
import { SCHEMA_METADATA_TABLE } from '../../src/db/schema-version.js';
import { testDatabaseUrl } from '../helpers/env.js';

const role = `suas_app_t${randomBytes(4).toString('hex')}`;
const probe = `app_role_probe_${randomBytes(4).toString('hex')}`;
const admin = new Pool({ connectionString: testDatabaseUrl(), max: 2 });

async function asRole<T>(password: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(testDatabaseUrl());
  url.username = role;
  url.password = encodeURIComponent(password);
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** The SQLSTATE a statement run as the role fails with, or undefined when it succeeds. */
async function failureCode(client: Client, sql: string): Promise<string | undefined> {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

afterAll(async () => {
  await admin.query(`DROP TABLE IF EXISTS ${probe}`);
  const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (exists.rowCount === 1) {
    await admin.query(`DROP OWNED BY ${role}`);
    await admin.query(`DROP ROLE ${role}`);
  }
  await admin.end();
});

describe('ensureAppRole', () => {
  it('is idempotent and takes the latest password', async () => {
    await ensureAppRole(admin, { username: role, password: "first'pass" });
    await ensureAppRole(admin, { username: role, password: 'second:p@ss' });
    await expect(asRole('second:p@ss', (c) => c.query('SELECT 1'))).resolves.toBeDefined();
    await expect(asRole("first'pass", (c) => c.query('SELECT 1'))).rejects.toThrow(
      /password authentication failed/,
    );
    const attributes = await admin.query(
      'SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin FROM pg_roles WHERE rolname = $1',
      [role],
    );
    expect(attributes.rows).toEqual([
      { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true },
    ]);
  });

  it('lets the role read and write rows, including tables added later, but run no DDL', async () => {
    // A table created after the role is covered by the default privileges, sequence included.
    await admin.query(`CREATE TABLE ${probe} (id bigserial PRIMARY KEY, note text)`);
    await asRole('second:p@ss', async (client) => {
      await client.query(`INSERT INTO ${probe} (note) VALUES ('a')`);
      await client.query(`UPDATE ${probe} SET note = 'b'`);
      expect((await client.query(`SELECT note FROM ${probe}`)).rows).toEqual([{ note: 'b' }]);
      await client.query(`DELETE FROM ${probe}`);
      // A migrated table: privileges are checked even when no row matches.
      await client.query(`SELECT count(*) FROM ${MIGRATIONS_TABLE}`);
      await client.query('UPDATE users SET updated_at = updated_at WHERE false');
      await client.query('DELETE FROM users WHERE false');
      // The bookkeeping tables are read-only to the role: startup reads them, only migrate writes.
      await client.query('SELECT spec_version FROM suas_schema_metadata');
      for (const [table, column] of [
        [MIGRATIONS_TABLE, 'name'],
        ['suas_schema_metadata', 'spec_version'],
      ] as const) {
        expect(await failureCode(client, `DELETE FROM ${table} WHERE false`), table).toBe('42501');
        expect(
          await failureCode(client, `UPDATE ${table} SET ${column} = ${column} WHERE false`),
          table,
        ).toBe('42501');
        expect(await failureCode(client, `TRUNCATE ${table}`), table).toBe('42501');
      }
      expect(
        await failureCode(
          client,
          `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES (-1, 'x', 'x')`,
        ),
      ).toBe('42501');
      // 42501 insufficient_privilege; DROP of a table it does not own is the same code.
      expect(await failureCode(client, 'CREATE TABLE app_role_forbidden (id int)')).toBe('42501');
      expect(await failureCode(client, `DROP TABLE ${probe}`)).toBe('42501');
      expect(await failureCode(client, `TRUNCATE ${probe}`)).toBe('42501');
      expect(await failureCode(client, `ALTER TABLE ${probe} ADD COLUMN x int`)).toBe('42501');
    });
  });

  it('grants no TRUNCATE, REFERENCES or TRIGGER on any table, and no CREATE in public', async () => {
    const extra = await admin.query(
      `SELECT c.relname, p.privilege FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
         CROSS JOIN unnest(ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
        WHERE c.relkind IN ('r', 'p', 'v') AND has_table_privilege($1, c.oid, p.privilege)`,
      [role],
    );
    expect(extra.rows).toEqual([]);
    const create = await admin.query("SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok", [
      role,
    ]);
    expect(create.rows).toEqual([{ ok: false }]);
  });

  // R21.12 (d) privilege drift: the role's effective privileges (its own grants, PUBLIC's and any
  // membership) after migrating equal this set, so a migration that widens them fails here.
  it('holds exactly the R21.12 (d) privileges on the migrated schema', async () => {
    const effective = async (sql: string): Promise<Record<string, string[]>> =>
      Object.fromEntries(
        (await admin.query<{ name: string; privileges: string[] }>(sql, [role])).rows.map((r) => [
          r.name,
          r.privileges,
        ]),
      );
    const granted = await effective(
      `SELECT c.relname AS name,
              coalesce(array_agg(p ORDER BY p) FILTER (WHERE has_table_privilege($1, c.oid, p)),
                       '{}') AS privileges
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                                'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS p
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') GROUP BY c.relname`,
    );
    expect(Object.keys(granted).length).toBeGreaterThan(20);
    const bookkeeping = [MIGRATIONS_TABLE, SCHEMA_METADATA_TABLE];
    for (const [table, privileges] of Object.entries(granted)) {
      expect(privileges, table).toEqual(
        bookkeeping.includes(table) ? ['SELECT'] : ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
      );
    }
    const sequences = await effective(
      `SELECT c.relname AS name,
              coalesce(array_agg(p ORDER BY p) FILTER (WHERE has_sequence_privilege($1, c.oid, p)),
                       '{}') AS privileges
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        CROSS JOIN unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p
        WHERE c.relkind = 'S' GROUP BY c.relname`,
    );
    for (const [sequence, privileges] of Object.entries(sequences)) {
      expect(privileges, sequence).toEqual(['SELECT', 'USAGE']);
    }
    const schemas = await effective(
      `SELECT nspname AS name,
              coalesce(array_agg(p ORDER BY p) FILTER (WHERE has_schema_privilege($1, oid, p)),
                       '{}') AS privileges
         FROM pg_namespace CROSS JOIN unnest(ARRAY['USAGE', 'CREATE']) AS p
        WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' GROUP BY nspname`,
    );
    expect(schemas).toEqual({ public: ['USAGE'] });
    // TEMPORARY is PUBLIC's default on every database, not a grant ensureAppRole makes.
    const database = await effective(
      `SELECT current_database() AS name,
              coalesce(array_agg(p ORDER BY p)
                         FILTER (WHERE has_database_privilege($1, current_database(), p)),
                       '{}') AS privileges
         FROM unnest(ARRAY['CONNECT', 'CREATE', 'TEMPORARY']) AS p`,
    );
    expect(Object.values(database)).toEqual([['CONNECT', 'TEMPORARY']]);
    // No membership, no owned relation, no column grant and no SECURITY DEFINER function it may call.
    const none = await admin.query<{ kind: string; name: string }>(
      `SELECT 'member of' AS kind, roleid::regrole::text AS name FROM pg_auth_members
        WHERE member = $1::regrole
       UNION ALL SELECT 'owns', relname FROM pg_class WHERE relowner = $1::regrole
       UNION ALL SELECT 'column grant', attrelid::regclass || '.' || attname FROM pg_attribute
        WHERE attacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(attacl) a
                                              WHERE a.grantee = $1::regrole)
       UNION ALL SELECT 'definer function', p.oid::regprocedure::text FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
        WHERE p.prosecdef AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [role],
    );
    expect(none.rows).toEqual([]);
  });

  // The check above runs as a per-run role, so it cannot see a grant naming suas_app itself.
  // ensureAppRole is the only place privileges are set: no migration grants, owns or escalates.
  it('leaves privileges out of every migration', async () => {
    const privilegeStatement =
      /\b(GRANT|REVOKE)\s|DEFAULT\s+PRIVILEGES|SECURITY\s+DEFINER|OWNER\s+TO|(CREATE|ALTER|SET)\s+ROLE/i;
    const files = await loadMigrationFiles();
    expect(files.length).toBeGreaterThan(20);
    const offenders = files
      .filter((file) => privilegeStatement.test(file.sql.replace(/--.*$/gm, '')))
      .map((file) => file.fileName);
    expect(offenders).toEqual([]);
  });

  it('fails with only the SQLSTATE, never the password or its verifier', async () => {
    // Names starting pg_ are reserved, so CREATE ROLE fails inside the DO block.
    const error = await ensureAppRole(admin, { username: 'pg_suas_reserved', password: 'leak-me' })
      .then(() => undefined)
      .catch((e: unknown) => e as Error & Record<string, unknown>);
    expect(error?.message).toMatch(/SQLSTATE 42939/);
    const everything = JSON.stringify({ ...error, message: error?.message, stack: error?.stack });
    expect(everything).not.toContain('leak-me');
    expect(everything).not.toContain('SCRAM-SHA-256');
  });
});

describe('scramSha256Verifier', () => {
  // RFC 7677 §3: user "user", password "pencil", salt W22ZaJ0SNY7soEsUEjb6gQ==, 4096 iterations.
  it('matches the RFC 7677 exchange', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    const verifier = scramSha256Verifier('pencil', salt);
    const match = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(verifier);
    expect(match?.[1]).toBe('W22ZaJ0SNY7soEsUEjb6gQ==');
    const storedKey = Buffer.from(match?.[2] ?? '', 'base64');
    const serverKey = Buffer.from(match?.[3] ?? '', 'base64');
    const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    const authMessage =
      `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,` +
      `c=biws,r=${nonce}`;
    const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest();
    expect(hmac(serverKey, authMessage).toString('base64')).toBe(
      '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=',
    );
    // ClientKey = ClientProof XOR ClientSignature, and StoredKey = H(ClientKey).
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
    const signature = hmac(storedKey, authMessage);
    const clientKey = Buffer.from(proof.map((byte, i) => byte ^ (signature[i] ?? 0)));
    expect(createHash('sha256').update(clientKey).digest().equals(storedKey)).toBe(true);
  });
});

/**
 * R21.9(b) (SUAS-specs 0.14.0): `suas_app`, the API and job worker's login: row access and
 * sequences only, read-only bookkeeping. Ensured by migrate in code, not a numbered migration,
 * because its password comes from a secret at run time.
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { MIGRATIONS_TABLE, SCHEMA_METADATA_TABLE } from './schema-version.js';
import { withTransaction } from './transaction.js';

/** The role name the deployed app secret must carry. */
export const APP_DATABASE_ROLE = 'suas_app';

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
/** Printable ASCII, which SASLprep leaves unchanged, so the verifier matches the server's. */
const PASSWORD = /^[\x20-\x7e]+$/;
const SCRAM_ITERATIONS = 4096;

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores (RFC 5802, RFC 7677). PostgreSQL accepts it in
 * place of the password, so the cleartext never reaches the server.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, 'sha256');
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest();
  const serverKey = hmac('Server Key');
  return `SCRAM-SHA-256$${String(SCRAM_ITERATIONS)}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * One DO block, so the statements are built and run server-side: the role name and verifier
 * arrive as transaction-local settings bound as parameters, and `format('%I', '%L')` quotes them.
 * A failure setting the login re-raises with its SQLSTATE only, so no error quotes the statement.
 */
const ENSURE_APP_ROLE_SQL = `
DO $$
DECLARE
  app_role text := current_setting('suas.app_role');
  app_verifier text := current_setting('suas.app_role_verifier');
  bookkeeping text;
BEGIN
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
      EXECUTE format('ALTER ROLE %I WITH LOGIN NOCREATEDB NOCREATEROLE PASSWORD %L', app_role, app_verifier);
    ELSE
      EXECUTE format('CREATE ROLE %I WITH LOGIN NOCREATEDB NOCREATEROLE PASSWORD %L', app_role, app_verifier);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'could not set app role login (%)', SQLSTATE USING ERRCODE = SQLSTATE;
  END;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', app_role);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', app_role);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', app_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', app_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', app_role);
  FOREACH bookkeeping IN ARRAY ARRAY['${MIGRATIONS_TABLE}', '${SCHEMA_METADATA_TABLE}'] LOOP
    IF to_regclass(bookkeeping) IS NOT NULL THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %I FROM %I', bookkeeping, app_role);
    END IF;
  END LOOP;
END
$$`;

/**
 * Create the role or reset its password and attributes, then set its grants. Idempotent; run as
 * the user that owns the schema and applies migrations, so default privileges follow its tables.
 */
export async function ensureAppRole(
  pool: Pool,
  login: { readonly username: string; readonly password: string },
): Promise<void> {
  if (!ROLE_NAME.test(login.username))
    throw new Error('The app role name is not a plain identifier.');
  if (!PASSWORD.test(login.password))
    throw new Error('The app role password is not printable ASCII.');
  const verifier = scramSha256Verifier(login.password);
  try {
    await withTransaction(pool, async (tx) => {
      // Serializes concurrent runs, so two never race to create the role.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['suas-app-role']);
      await tx.query(
        "SELECT set_config('suas.app_role', $1, true), set_config('suas.app_role_verifier', $2, true)",
        [login.username, verifier],
      );
      await tx.query(ENSURE_APP_ROLE_SQL);
    });
  } catch (error) {
    // A pg error can carry the statement (internalQuery, where, detail); keep only its SQLSTATE.
    const code = (error as { code?: unknown }).code;
    throw new Error(
      `Could not ensure the app role (SQLSTATE ${typeof code === 'string' ? code : 'unknown'}).`,
    );
  }
}

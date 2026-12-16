/**
 * R21.9(a) (SUAS-specs 0.14.0): the in-VPC Lambdas read their secrets from Secrets Manager before
 * `loadConfig`, each named by a `*_SECRET_ID`; with none set (LOCAL, TEST) nothing is read.
 * Fails closed: an unreadable, empty or malformed secret stops startup, naming the id, never the value.
 */

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ConfigurationError, type ConfigSource } from '../config/index.js';

/** Returns the SecretString of one secret. Test seam for the Secrets Manager client. */
export type SecretReader = (secretId: string) => Promise<string | undefined>;

/** Plain secrets: the id variable, and the configuration variable its value fills. */
const PLAIN_SECRETS = [
  ['SUAS_SESSION_SECRET_ID', 'SUAS_SESSION_SECRET'],
  ['SUAS_FINGERPRINT_KEY_SECRET_ID', 'SUAS_FINGERPRINT_KEY'],
  ['SUAS_SCRY_API_TOKEN_SECRET_ID', 'SUAS_SCRY_API_TOKEN'],
] as const;

/** An RDS-style JSON secret whose username and password are set on DATABASE_URL. */
const DATABASE_SECRET_ID = 'SUAS_DATABASE_SECRET_ID';

export interface DatabaseCredentials {
  readonly username: string;
  readonly password: string;
}

/** Every id variable the loader reads; the cache below is keyed by their values. */
const SECRET_ID_VARIABLES = [...PLAIN_SECRETS.map(([idVar]) => idVar), DATABASE_SECRET_ID];

let client: SecretsManagerClient | undefined;

/** One client per container. Short timeouts and one retry, so a down endpoint fails startup fast. */
const sharedReader: SecretReader = async (secretId) => {
  client ??= new SecretsManagerClient({
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 3000, requestTimeout: 5000 },
  });
  const output = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  return output.SecretString;
};

function refuse(issue: string): ConfigurationError {
  return new ConfigurationError([issue]);
}

async function readSecret(read: SecretReader, idVar: string, secretId: string): Promise<string> {
  let value: string | undefined;
  try {
    value = await read(secretId);
  } catch (error) {
    // Only the error's name: an SDK message can quote request details.
    const name = error instanceof Error ? error.name : 'unknown error';
    throw refuse(`${idVar}: the secret could not be read (${name}).`);
  }
  if (value === undefined || value === '') throw refuse(`${idVar}: the secret is empty.`);
  return value;
}

/** The username and password of a JSON database secret (the RDS-generated shape). */
export async function readDatabaseCredentials(
  idVar: string,
  secretId: string,
  read: SecretReader = sharedReader,
): Promise<DatabaseCredentials> {
  const text = await readSecret(read, idVar, secretId);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const { username, password } = (
    typeof parsed === 'object' && parsed !== null ? parsed : {}
  ) as Record<string, unknown>;
  if (
    typeof username !== 'string' ||
    username === '' ||
    typeof password !== 'string' ||
    password === ''
  ) {
    throw refuse(`${idVar}: the secret must be JSON with a non-empty username and password.`);
  }
  return { username, password };
}

/** DATABASE_URL names the host and database only; the secret supplies the login. */
function withCredentials(url: string | undefined, credentials: DatabaseCredentials): string {
  let parsed: URL | undefined;
  try {
    parsed = url === undefined ? undefined : new URL(url);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    throw refuse(
      `${DATABASE_SECRET_ID} needs a parseable DATABASE_URL naming the host and database.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw refuse(`DATABASE_URL must carry no credentials when ${DATABASE_SECRET_ID} is set.`);
  }
  parsed.username = encodeURIComponent(credentials.username);
  parsed.password = encodeURIComponent(credentials.password);
  return parsed.toString();
}

const present = (value: string | undefined): value is string => value !== undefined && value !== '';

/**
 * The configuration inputs the `*_SECRET_ID` variables in `env` point at, read through `read`.
 * Empty when none is set. A secret id beside the plain variable it fills is refused as ambiguous.
 */
export async function readRuntimeSecrets(
  env: ConfigSource,
  read: SecretReader = sharedReader,
): Promise<Record<string, string>> {
  const reads: Array<Promise<readonly [string, string]>> = [];
  for (const [idVar, target] of PLAIN_SECRETS) {
    const secretId = env[idVar];
    if (!present(secretId)) continue;
    if (env[target] !== undefined) throw refuse(`Set ${idVar} or ${target}, not both.`);
    reads.push(readSecret(read, idVar, secretId).then((value) => [target, value] as const));
  }
  const databaseSecretId = env[DATABASE_SECRET_ID];
  if (present(databaseSecretId)) {
    reads.push(
      readDatabaseCredentials(DATABASE_SECRET_ID, databaseSecretId, read).then(
        (credentials) => ['DATABASE_URL', withCredentials(env.DATABASE_URL, credentials)] as const,
      ),
    );
  }
  return Object.fromEntries(await Promise.all(reads));
}

let cached: { readonly key: string; readonly values: Promise<Record<string, string>> } | undefined;

/**
 * `env` with its runtime secrets, read once per container for the same secret ids; other ids are
 * read afresh. A failed read is not cached, so the next call tries again.
 */
export async function runtimeConfigSource(env: ConfigSource): Promise<ConfigSource> {
  const key = JSON.stringify(SECRET_ID_VARIABLES.map((name) => env[name] ?? ''));
  if (cached?.key !== key) {
    const values = readRuntimeSecrets(env).catch((error: unknown) => {
      if (cached?.values === values) cached = undefined;
      throw error;
    });
    cached = { key, values };
  }
  return { ...env, ...(await cached.values) };
}

import { readFile } from 'node:fs/promises';
import pg from 'pg';

/** Isolate query, upload and maintenance connections; bound each checkout and SQL statement. */
export function createPool(connectionString, max, name) {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    query_timeout: 6500,
    keepAlive: true,
    idle_in_transaction_session_timeout: 10000,
    application_name: `logline-${name}`,
  });
  // A primary restart can disconnect a checked-out client between statements. Its next query will reject;
  // the error event must not terminate this process. pg.Pool separately discards failed idle clients.
  pool.on('connect', (client) => client.on('error', () => {}));
  // Never log connection strings or query values.
  pool.on('error', () => process.stderr.write(`logline: idle ${name} database connection lost\n`));
  return pool;
}

/** Roll back on any error, including quota refusal, before returning the connection to its pool. */
export async function transaction(db, run) {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN; SET LOCAL synchronous_commit = on');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/** Serialize concurrent first startup on the primary. DDL and all schema changes commit together. */
export async function migrate(db) {
  const migrations = await Promise.all(
    ['admin.sql', 'schema.sql', 'explorer.sql'].map((name) => readFile(new URL(name, import.meta.url), 'utf8')),
  );
  await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1819240293, 1)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS logline_schema_versions (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query('SELECT version FROM logline_schema_versions ORDER BY version DESC LIMIT 1');
    const version = rows[0]?.version ?? 0;
    const backfillBuckets = () =>
      client.query(
        `INSERT INTO project_level_buckets (project_id, bucket_ms, level, slot, event_count)
         SELECT project_id, timestamp_ms - (timestamp_ms % 60000), level, 0, count(*)
         FROM log_events
         GROUP BY project_id, 2, level
         ON CONFLICT (project_id, bucket_ms, level, slot) DO UPDATE SET event_count = excluded.event_count`,
      );
    if (version === 3) {
      const {
        rows: [{ ready }],
      } = await client.query("SELECT to_regclass('project_level_buckets') IS NOT NULL AS ready");
      if (ready) return;
      await client.query(migrations[1]);
      await backfillBuckets();
      return;
    }
    if (![0, 1, 2].includes(version)) throw Error('Unsupported database schema version');
    if (version === 1) {
      // Keep events, original payloads and identities; the old envelope's service label is retired.
      await client.query('ALTER TABLE log_events DROP COLUMN service');
      // Keep the PAT catalog (including write-only token metadata), but never upgrade write to read.
      for (const [table, column] of [
        ['user_tokens', 'scopes'],
        ['direct_grants', 'permissions'],
        ['team_grants', 'permissions'],
      ]) {
        await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_${column}_check`);
        if (table === 'user_tokens') {
          await client.query(
            `UPDATE user_tokens SET scopes='{}', revoked_at=coalesce(revoked_at,now()) WHERE NOT ('logs:read'=ANY(scopes))`,
          );
        } else await client.query(`DELETE FROM ${table} WHERE NOT ('logs:read'=ANY(${column}))`);
        await client.query(
          `UPDATE ${table} SET ${column}=ARRAY['logs:read'] WHERE 'logs:read'=ANY(${column}) AND ${column}<>ARRAY['logs:read']`,
        );
        const check =
          table === 'user_tokens'
            ? "scopes=ARRAY['logs:read'] OR (scopes='{}' AND revoked_at IS NOT NULL)"
            : "permissions=ARRAY['logs:read']";
        await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_${column}_check CHECK (${check})`);
      }
    }
    // Existing installations gain the tag column before the scripts create its GIN index.
    if (version >= 1)
      await client.query(`ALTER TABLE log_events ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '{}'::jsonb`);
    for (const sql of migrations) await client.query(sql);
    // Historical records predate key attribution. Do not infer or backfill an identity.
    if (version === 1)
      await client.query('ALTER TABLE log_events ADD COLUMN ingest_key_id uuid REFERENCES project_keys(key_id)');
    if (version >= 1) await backfillBuckets();
    await client.query('INSERT INTO logline_schema_versions (version) VALUES (3)');
  });
}

/** Delete a bounded slice by receipt time; SKIP LOCKED permits cleanup across replicas without blocking. */
export async function prune(db, days) {
  const result = await db.query(
    `DELETE FROM log_events WHERE ctid IN (
    SELECT ctid FROM log_events WHERE received_at < now() - ($1::int * interval '1 day')
    ORDER BY received_at LIMIT 5000 FOR UPDATE SKIP LOCKED)`,
    [days],
  );
  // Tag keys expire with the events that carried them; dictionary rows are tiny and cheap to sweep.
  await db.query(`DELETE FROM project_tag_keys WHERE last_seen < now() - ($1::int * interval '1 day')`, [days]);
  return result.rowCount;
}

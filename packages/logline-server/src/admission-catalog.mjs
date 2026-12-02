import pg from 'pg';
import { digest } from './auth.mjs';
import { migrate, transaction } from './db.mjs';

/** Mirror only key digests. A late grant or retried bootstrap can never reactivate a tombstone. */
export async function publishKey(intake, projectId, keyId, secretDigest, revoked = false) {
  await transaction(intake, (client) =>
    client.query(
      `INSERT INTO log_intake_keys(project_id,key_id,secret_digest,revoked_at)
     VALUES ($1,$2,$3,CASE WHEN $4 THEN clock_timestamp() END)
     ON CONFLICT(key_id) DO UPDATE SET revoked_at=coalesce(log_intake_keys.revoked_at,excluded.revoked_at)`,
      [projectId, keyId, secretDigest, revoked],
    ),
  );
}

// Stream the old catalog in one snapshot without loading an installation's retained IDs into memory.
async function copyRows(source, destination, select, insert) {
  await source.query(`DECLARE bootstrap_rows NO SCROLL CURSOR FOR ${select}`);
  for (;;) {
    const { rows } = await source.query('FETCH FORWARD 2000 FROM bootstrap_rows');
    if (rows.length) await destination.query(insert, [JSON.stringify(rows)]);
    if (rows.length < 2000) break;
  }
  await source.query('CLOSE bootstrap_rows');
}

export async function initializeAdmission(intake, final, finalUrl) {
  // Use the same parsed destination as the driver, including query-string overrides and Unix sockets.
  // With PostgreSQL's default search_path the login role can select a different schema.
  const { host, port, database, user, options } = new pg.Client({ connectionString: finalUrl }).connectionParameters;
  const binding = digest(JSON.stringify([host, port, database, user, options])).toString('hex');
  await transaction(intake, async (dest) => {
    await dest.query('SELECT pg_advisory_xact_lock(1819240293, 6)');
    await dest.query(
      'CREATE TABLE IF NOT EXISTS log_intake_binding (singleton boolean PRIMARY KEY CHECK(singleton), target text NOT NULL)',
    );
    const { rows } = await dest.query('SELECT target FROM log_intake_binding');
    if (rows.length) {
      if (rows[0].target !== binding) throw Error('Intake bound to a different query database');
      return;
    }
    await migrate(final);
    await transaction(final, async (src) => {
      await src.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      await copyRows(
        src,
        dest,
        "SELECT key_id,project_id,encode(secret_digest,'hex') AS hash,revoked_at FROM project_keys",
        `INSERT INTO log_intake_keys(key_id,project_id,secret_digest,revoked_at)
         SELECT key_id,project_id,decode(hash,'hex'),revoked_at FROM jsonb_to_recordset($1) AS x(key_id uuid,project_id uuid,hash text,revoked_at timestamptz)`,
      );
      await copyRows(
        src,
        dest,
        'SELECT project_id,event_id,ingest_key_id,received_at FROM log_events',
        `INSERT INTO log_intake_events(project_id,event_id,key_id,received_at,state,stored_at)
         SELECT project_id,event_id,ingest_key_id,received_at,'stored',received_at FROM jsonb_to_recordset($1) AS x(project_id uuid,event_id text,ingest_key_id uuid,received_at timestamptz)`,
      );
      await copyRows(
        src,
        dest,
        "SELECT project_id,window_start,events,bytes FROM log_ingest_quota WHERE window_start >= date_trunc('minute',clock_timestamp())",
        `INSERT INTO log_intake_quota(project_id,window_start,events,bytes)
         SELECT * FROM jsonb_to_recordset($1) AS x(project_id uuid,window_start timestamptz,events bigint,bytes bigint)`,
      );
    });
    await dest.query('INSERT INTO log_intake_binding VALUES (true,$1)', [binding]);
  });
}

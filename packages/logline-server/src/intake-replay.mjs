import { pathToFileURL } from 'node:url';
import { validId } from './auth.mjs';
import { createPool } from './db.mjs';
import { replayIntake } from './intake.mjs';

/** Requeue one retained failed receipt after an operator has repaired the cause of failure. */
export async function replayCommand([projectId, eventId, ...rest], env) {
  if (!validId(projectId) || !eventId?.trim() || Buffer.byteLength(eventId) > 128 || rest.length)
    throw new Error('Usage: node packages/logline-server/src/intake-replay.mjs <project-id> <event-id>');
  const url = env.INTAKE_DATABASE_URL ?? env.DATABASE_URL;
  if (!url) throw new Error('INTAKE_DATABASE_URL or DATABASE_URL is required.');
  const pool = createPool(url, 1, 'intake-replay');
  try {
    if (!(await replayIntake(pool, projectId, eventId))) throw new Error('No quarantined receipt matched.');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  replayCommand(process.argv.slice(2), process.env).then(
    () => process.stdout.write('Receipt queued for replay.\n'),
    (error) => {
      process.stderr.write((error.code ? 'Unable to replay the receipt.' : error.message) + '\n');
      process.exitCode = 1;
    },
  );
}

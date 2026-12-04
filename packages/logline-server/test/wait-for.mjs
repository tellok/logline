import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

/** Poll a read until the asynchronous worker's committed result is visible. Query failures propagate immediately. */
export async function waitFor(read, ready, description) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await read();
    if (ready(result)) return result;
    assert.ok(Date.now() < deadline, description);
    await delay(25);
  }
}

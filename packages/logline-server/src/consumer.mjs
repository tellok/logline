import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createPool } from './db.mjs';
import { startIntakeWorker } from './intake-worker.mjs';

// Normalization, JSON serialization and pg result decoding run outside the HTTP event loop.
if (!isMainThread && workerData?.loglineConsumer) {
  const { intakeUrl, url, limits } = workerData;
  const queue = createPool(intakeUrl, limits.workerConcurrency, 'consumer');
  const store = createPool(url, limits.workerConcurrency, 'store');
  let pendingEvents = 0;
  let pendingBytes = 0;
  let next = 0;

  function wakeIdle(immediate = false) {
    for (let k = 0; k < consumers.length; k++) {
      const idx = (next + k) % consumers.length;
      if (!consumers[idx].busy) {
        next = (idx + 1) % consumers.length;
        consumers[idx].wake(0, 0, immediate);
        return true;
      }
    }
    return false;
  }

  const consumers = Array.from({ length: limits.workerConcurrency }, (_, i) =>
    startIntakeWorker(queue, store, limits, {
      slot: i,
      onBacklog() {
        wakeIdle(true);
      },
      onClaim(extraEvents, extraBytes) {
        pendingEvents = Math.max(0, pendingEvents - extraEvents);
        pendingBytes = Math.max(0, pendingBytes - extraBytes);
      },
    }),
  );

  parentPort.on('message', async (message) => {
    if (message === 'close') {
      await Promise.all(consumers.map((consumer) => consumer.close()));
      await Promise.all([queue.end(), store.end()]);
      parentPort.close();
      return;
    }
    pendingEvents += message.events;
    pendingBytes += message.bytes;
    while (pendingEvents >= limits.workerBatchEvents || pendingBytes >= limits.workerBatchBytes) {
      const dispatchedEvents = Math.min(pendingEvents, limits.workerBatchEvents);
      const dispatchedBytes = Math.min(pendingBytes, limits.workerBatchBytes);
      let dispatched = false;
      for (let k = 0; k < consumers.length; k++) {
        const idx = (next + k) % consumers.length;
        if (!consumers[idx].busy) {
          next = (idx + 1) % consumers.length;
          pendingEvents = Math.max(0, pendingEvents - dispatchedEvents);
          pendingBytes = Math.max(0, pendingBytes - dispatchedBytes);
          consumers[idx].wake(dispatchedEvents, dispatchedBytes, true);
          dispatched = true;
          break;
        }
      }
      if (!dispatched) {
        const idx = next;
        next = (next + 1) % consumers.length;
        pendingEvents = Math.max(0, pendingEvents - dispatchedEvents);
        pendingBytes = Math.max(0, pendingBytes - dispatchedBytes);
        consumers[idx].wake(dispatchedEvents, dispatchedBytes, true);
        break;
      }
    }
    if (pendingEvents > 0 || pendingBytes > 0) {
      // Keep sub-batch arrivals accumulating in one shared counter until a full batch forms,
      // while arming a single worker's flush timer so quiet tails still drain promptly.
      wakeIdle(false);
    }
  });
  parentPort.postMessage('ready');
}

export function startConsumer({
  intakeUrl,
  url,
  workerConcurrency,
  workerBatchEvents,
  workerBatchBytes,
  workerFlushMs,
  workerRetryMs,
  workerRetryMaxMs,
}) {
  const limits = {
    workerConcurrency,
    workerBatchEvents,
    workerBatchBytes,
    workerFlushMs,
    workerRetryMs,
    workerRetryMaxMs,
  };
  const startup = Promise.withResolvers();
  let thread,
    exit,
    restarting,
    stopping = false,
    ready = false,
    events = 0,
    bytes = 0,
    flushQueued = false;

  function flushSignals() {
    flushQueued = false;
    if (!thread || (!events && !bytes)) return;
    thread.postMessage({ events, bytes });
    events = 0;
    bytes = 0;
  }

  function launch() {
    thread = new Worker(new URL(import.meta.url), {
      // This worker has a file entry point and needs none of the parent CLI/test runner flags.
      execArgv: [],
      workerData: { loglineConsumer: true, intakeUrl, url, limits },
    });
    exit = new Promise((resolve) => thread.once('exit', resolve));
    thread.once('message', () => {
      ready = true;
      startup.resolve();
      if (events || bytes) flushSignals();
    });
    thread.on('error', () => process.stderr.write('logline: intake consumer thread failed\n'));
    thread.once('exit', () => {
      thread = undefined;
      if (!ready) startup.reject(Error('Unable to start intake consumer'));
      else if (!stopping) restarting = setTimeout(launch, workerRetryMs).unref();
    });
  }
  launch();
  return {
    ready: startup.promise,
    wake(count, size) {
      events += count;
      bytes += size;
      if (thread && !flushQueued) {
        flushQueued = true;
        queueMicrotask(flushSignals);
      }
    },
    async close() {
      stopping = true;
      clearTimeout(restarting);
      if (!thread) return;
      const current = thread;
      // An interrupted final commit is safe to replay. Bound shutdown even for large poison batches.
      const deadline = setTimeout(() => void current.terminate(), 8000).unref();
      try {
        current.postMessage('close');
        await exit;
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

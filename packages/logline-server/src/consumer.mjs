import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createPool } from './db.mjs';
import { startIntakeWorker } from './intake-worker.mjs';

// Normalization, JSON serialization and pg result decoding run outside the HTTP event loop.
if (!isMainThread && workerData?.loglineConsumer) {
  const { intakeUrl, url, limits } = workerData;
  const queue = createPool(intakeUrl, limits.workerConcurrency, 'consumer');
  const store = createPool(url, limits.workerConcurrency, 'store');
  const consumers = Array.from({ length: limits.workerConcurrency }, () => startIntakeWorker(queue, store, limits));
  let next = 0;
  parentPort.on('message', async (message) => {
    if (message === 'close') {
      await Promise.all(consumers.map((consumer) => consumer.close()));
      await Promise.all([queue.end(), store.end()]);
      parentPort.close();
    } else {
      consumers[next].wake(message.events, message.bytes);
      next = (next + 1) % consumers.length;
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
    bytes = 0;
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
      if (thread && (events >= workerBatchEvents || bytes >= workerBatchBytes)) {
        thread.postMessage({ events, bytes });
        events = 0;
        bytes = 0;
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

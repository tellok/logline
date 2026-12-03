// Optional Linux cgroup v2 counters include every process in the named PostgreSQL containers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const rounded = (n) => Number(n.toFixed(2));
const containerIds = (process.env.BENCH_PG_CONTAINERS ?? '').split(',').filter(Boolean);
for (const name of containerIds) assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
let linuxTicksPerSecond;

async function containerStats(id) {
  const { stdout } = await exec('docker', ['exec', id, 'cat', '/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/io.stat']);
  const cpu = Number(stdout.match(/^usage_usec (\d+)$/m)?.[1]);
  assert.ok(Number.isFinite(cpu), 'BENCH_PG_CONTAINERS requires Linux cgroup v2');
  const bytes = (counter) =>
    [...stdout.matchAll(new RegExp('\\b' + counter + '=(\\d+)', 'g'))].reduce((n, m) => n + Number(m[1]), 0);
  return { cpuMs: cpu / 1000, readBytes: bytes('rbytes'), writtenBytes: bytes('wbytes') };
}
async function serverCpu(pid) {
  if (process.platform === 'linux') {
    linuxTicksPerSecond ??= Number((await exec('getconf', ['CLK_TCK'])).stdout.trim()) || 100;
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    const tail = raw
      .slice(raw.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    return (1000 * (Number(tail[11]) + Number(tail[12]))) / linuxTicksPerSecond;
  }
  const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'time=']);
  const [day, clock] = stdout.trim().includes('-') ? stdout.trim().split('-') : ['0', stdout.trim()];
  return 1000 * (Number(day) * 86400 + clock.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0));
}
function hostCpu() {
  const state = { idle: 0, all: 0 };
  for (const { times } of cpus()) {
    state.idle += times.idle;
    state.all += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return state;
}

/** Sample the server's process CPU, host utilization, optional PG container counters and active PostgreSQL waits.
 * Each wait sample is a count of active logline-* sessions, omitting the observer and idle connections.
 */
export async function observePressure(pid, databases) {
  async function snapshot() {
    const [processMs, ...containers] = await Promise.all([serverCpu(pid), ...containerIds.map(containerStats)]);
    return { at: performance.now(), host: hostCpu(), load: loadavg()[0], processMs, containers };
  }
  const start = await snapshot(),
    waits = {};
  let samples = 0,
    busy = false,
    active;
  const sample = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const [role, db] of Object.entries(databases)) {
        const { rows } =
          await db.query(`SELECT coalesce(wait_event_type||'/'||wait_event,'running') AS state,count(*)::int AS n
          FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND application_name LIKE 'logline-%' GROUP BY 1`);
        const group = (waits[role] ??= {});
        for (const { state, n } of rows) group[state] = (group[state] ?? 0) + n;
      }
      samples++;
    } finally {
      busy = false;
    }
  };
  let failed;
  const timer = setInterval(() => {
    if (!busy)
      active = sample().catch((e) => {
        failed = e;
      });
  }, 1000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await active;
    if (failed) throw failed;
    const end = await snapshot(),
      wall = end.at - start.at;
    return {
      wallSeconds: rounded(wall / 1000),
      serverCpuCores: rounded((end.processMs - start.processMs) / wall),
      hostBusyPercent: rounded(100 * (1 - (end.host.idle - start.host.idle) / (end.host.all - start.host.all))),
      hostLoad1mStart: rounded(start.load),
      hostLoad1mEnd: rounded(end.load),
      waitSamples: samples,
      activeSessionSamples: waits,
      pgContainers: end.containers.map((c, i) => ({
        cpuCores: rounded((c.cpuMs - start.containers[i].cpuMs) / wall),
        readBytes: c.readBytes - start.containers[i].readBytes,
        writtenBytes: c.writtenBytes - start.containers[i].writtenBytes,
      })),
    };
  };
}

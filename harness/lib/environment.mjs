/**
 * The engine's memory and the machine a benchmark runs on.
 *
 * - The engine's heap (Node's --max-old-space-size) is 11 GB by default, so that Comunica can hold large
 *   intermediate joins. It can be set per preset (maxMemoryMb), per machine (VORD_BENCH_HEAP_MB) or per
 *   campaign (--heap), in increasing order of precedence. Values are MB, or GB with a "g" suffix ("11g").
 * - Before a campaign, the harness checks that the machine has that much memory available, plus headroom for
 *   the proxy, the harness and Node's off-heap memory. Without swap, a heap that does not fit makes the kernel
 *   kill a process instead of the engine stopping with a clean out-of-memory error.
 * - collectEnvironment() records the hardware and software of the machine, which the harness writes to
 *   environment.jsonl in the results directory when a campaign starts, resumes, stops or ends.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import os from 'node:os';
import v8 from 'node:v8';

/** The default heap of an engine run, in MB: 11 GB. */
export const DEFAULT_HEAP_MB = 11_264;
/** Memory that must stay available next to the engine's heap, in MB. */
export const HEAP_HEADROOM_MB = 2_048;
/** The environment variable that sets the heap for every campaign on a machine. */
export const HEAP_ENV = 'VORD_BENCH_HEAP_MB';

const mb = bytes => Math.round(bytes / 1_048_576);

/**
 * Parse a heap size: MB as a number ("11264"), or GB with a "g" suffix ("11g", "7.5G").
 * @param {string | number} value
 * @returns {number} MB
 */
export function parseHeapMb(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([gGmM]?)[bB]?\s*$/u.exec(String(value));
  if (!match) {
    throw new Error(`Invalid heap size ${value}: use MB ("11264") or GB ("11g")`);
  }
  const amount = Number(match[1]) * (match[2].toLowerCase() === 'g' ? 1_024 : 1);
  const heapMb = Math.round(amount);
  if (heapMb < 256) {
    throw new Error(`Heap size ${value} is too small; use at least 256 MB`);
  }
  return heapMb;
}

/**
 * The heap of a campaign: the command line, else the environment, else the preset, else the default.
 * @param {{ cli?: string, env?: string, preset?: number }} sources
 */
export function resolveHeapMb({ cli, env, preset } = {}) {
  if (cli !== undefined && cli !== '') {
    return parseHeapMb(cli);
  }
  if (env !== undefined && env !== '') {
    return parseHeapMb(env);
  }
  return preset === undefined ? DEFAULT_HEAP_MB : parseHeapMb(preset);
}

/**
 * Parse /proc/meminfo into MB per field.
 * @param {string} text
 */
export function parseMeminfo(text) {
  const fields = {};
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB/u.exec(line);
    if (match) {
      fields[match[1]] = Math.round(Number(match[2]) / 1_024);
    }
  }
  return fields;
}

function meminfo() {
  try {
    return parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The memory available for new processes, in MB: MemAvailable on Linux, free memory elsewhere.
 */
export function availableMemoryMb() {
  return meminfo()?.MemAvailable ?? mb(os.freemem());
}

/**
 * Whether a heap fits in the available memory, with headroom.
 * @param {number} heapMb
 * @param {number} availableMb
 * @param {number} [headroomMb]
 * @returns {{ ok: boolean, message: string }}
 */
export function checkMemory(heapMb, availableMb, headroomMb = HEAP_HEADROOM_MB) {
  const needed = heapMb + headroomMb;
  if (availableMb >= needed) {
    return { ok: true, message: `engine heap ${heapMb} MB fits: ${availableMb} MB available (${headroomMb} MB headroom)` };
  }
  const fits = Math.max(256, Math.floor((availableMb - headroomMb) / 256) * 256);
  return {
    ok: false,
    message: `engine heap ${heapMb} MB does not fit: ${availableMb} MB available, ${needed} MB needed with headroom. ` +
      `Stop services that are not needed (docker ps; for example docker stop fedshop-virtuoso), or run with --heap ${fits}`,
  };
}

/**
 * The heap limit that Node actually applies with a given --max-old-space-size, in MB.
 * @param {number} heapMb
 */
export function heapLimitWith(heapMb) {
  const result = spawnSync(process.execPath, [
    `--max-old-space-size=${heapMb}`,
    '-e',
    'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))',
  ], { encoding: 'utf8', timeout: 10_000 });
  return result.status === 0 ? mb(Number(result.stdout)) : undefined;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 15_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * The commit, branch and uncommitted changes of a git checkout.
 * @param {string} dir
 */
export function gitState(dir) {
  if (!dir || !existsSync(dir)) {
    return undefined;
  }
  const commit = run('git', [ 'rev-parse', 'HEAD' ], dir);
  if (!commit) {
    return undefined;
  }
  const status = run('git', [ 'status', '--porcelain', '--untracked-files=no' ], dir) ?? '';
  return {
    commit,
    branch: run('git', [ 'rev-parse', '--abbrev-ref', 'HEAD' ], dir),
    changedFiles: status ? status.split('\n').length : 0,
  };
}

function osName() {
  try {
    return /^PRETTY_NAME="?([^"\n]*)"?/mu.exec(readFileSync('/etc/os-release', 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

function cgroupMemoryLimitMb() {
  for (const path of [ '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes' ]) {
    try {
      const value = readFileSync(path, 'utf8').trim();
      // cgroup v1 reports "no limit" as a huge number.
      return value === 'max' || Number(value) > 2 ** 60 ? null : mb(Number(value));
    } catch {
      // Not on this system.
    }
  }
  return undefined;
}

function dockerContainers() {
  const out = run('docker', [ 'stats', '--no-stream', '--format', '{{json .}}' ]);
  if (out === undefined) {
    return undefined;
  }
  return out.split('\n').filter(Boolean).map(line => {
    const entry = JSON.parse(line);
    return { name: entry.Name, memory: entry.MemUsage, cpu: entry.CPUPerc };
  });
}

/**
 * A snapshot of the machine and the software that a campaign runs with.
 * @param {object} options
 * @param {string} options.event start, resume, stop or end.
 * @param {number} [options.heapMb] The engine's --max-old-space-size.
 * @param {Record<string, string>} [options.checkouts] Git checkouts to record, by name.
 * @param {string} [options.dir] The directory whose file system is recorded (the results directory).
 * @param {boolean} [options.docker] Whether to record the running Docker containers (default true).
 */
export function collectEnvironment({ event, heapMb, checkouts = {}, dir, docker = true }) {
  const memory = meminfo();
  const cpus = os.cpus();
  let disk;
  if (dir) {
    try {
      const stats = statfsSync(dir);
      // GiB, as df -h reports them.
      const gib = blocks => Math.round(blocks * stats.bsize / 2 ** 30 * 10) / 10;
      disk = { path: dir, totalGb: gib(stats.blocks), freeGb: gib(stats.bavail) };
    } catch {
      disk = undefined;
    }
  }
  let overcommit;
  try {
    overcommit = Number(readFileSync('/proc/sys/vm/overcommit_memory', 'utf8'));
  } catch {
    overcommit = undefined;
  }
  return {
    event,
    at: new Date().toISOString(),
    host: { hostname: os.hostname(), os: osName(), platform: os.platform(), kernel: os.release(), arch: os.arch(), uptimeH: Math.round(os.uptime() / 360) / 10 },
    cpu: { model: cpus[0]?.model, cores: cpus.length, speedMHz: cpus[0]?.speed, loadAverage: os.loadavg().map(load => Math.round(load * 100) / 100) },
    memory: {
      totalMb: memory?.MemTotal ?? mb(os.totalmem()),
      availableMb: memory?.MemAvailable ?? mb(os.freemem()),
      swapTotalMb: memory?.SwapTotal,
      swapFreeMb: memory?.SwapFree,
      overcommit,
      cgroupLimitMb: cgroupMemoryLimitMb(),
    },
    disk,
    node: { version: process.version, v8: process.versions.v8, defaultHeapLimitMb: mb(v8.getHeapStatistics().heap_size_limit) },
    engineHeap: heapMb === undefined ? undefined : { maxOldSpaceSizeMb: heapMb, heapLimitMb: heapLimitWith(heapMb) },
    docker: docker ? dockerContainers() : undefined,
    git: Object.fromEntries(Object.entries(checkouts).map(([ name, path ]) => [ name, gitState(path) ])),
  };
}

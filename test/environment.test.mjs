import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_HEAP_MB,
  HEAP_ENV,
  checkMemory,
  collectEnvironment,
  gitState,
  heapLimitWith,
  parseHeapMb,
  parseMeminfo,
  resolveHeapMb,
} from '../harness/lib/environment.mjs';
import { loadSuite } from '../harness/lib/suites.mjs';
import { describeEnvironment, recordEnvironment } from '../harness/run.mjs';

describe('engine heap', () => {
  it('is 11 GB by default', () => {
    assert.equal(DEFAULT_HEAP_MB, 11_264);
    assert.equal(resolveHeapMb(), 11_264);
  });

  it('parses MB and GB', () => {
    assert.equal(parseHeapMb('11264'), 11_264);
    assert.equal(parseHeapMb(8192), 8192);
    assert.equal(parseHeapMb('11g'), 11_264);
    assert.equal(parseHeapMb('11GB'), 11_264);
    assert.equal(parseHeapMb('7.5G'), 7680);
    assert.equal(parseHeapMb('4096m'), 4096);
    assert.throws(() => parseHeapMb('lots'), /Invalid heap size/u);
    assert.throws(() => parseHeapMb('100'), /too small/u);
  });

  it('takes the command line over the environment over the preset', () => {
    assert.equal(resolveHeapMb({ cli: '8g', env: '6g', preset: 4096 }), 8192);
    assert.equal(resolveHeapMb({ cli: '', env: '6g', preset: 4096 }), 6144);
    assert.equal(resolveHeapMb({ env: '', preset: 4096 }), 4096);
    assert.equal(resolveHeapMb({ preset: '5g' }), 5120);
  });

  it('lets the environment variable set the heap of every preset', () => {
    const before = process.env[HEAP_ENV];
    try {
      delete process.env[HEAP_ENV];
      assert.equal(loadSuite('watdiv', 'smoke').maxMemoryMb, 11_264);
      assert.equal(loadSuite('watdiv', 'regression').maxMemoryMb, 4096);
      process.env[HEAP_ENV] = '6g';
      assert.equal(loadSuite('watdiv', 'smoke').maxMemoryMb, 6144);
      assert.equal(loadSuite('watdiv', 'regression').maxMemoryMb, 6144);
    } finally {
      if (before === undefined) {
        delete process.env[HEAP_ENV];
      } else {
        process.env[HEAP_ENV] = before;
      }
    }
  });

  it('is applied by Node', () => {
    // V8 adds its young generation to the old space that --max-old-space-size sets.
    const limit = heapLimitWith(512);
    assert.ok(limit >= 512 && limit < 1024, `heap limit ${limit} MB`);
  });
});

describe('memory check', () => {
  it('passes when the heap and the headroom fit', () => {
    const check = checkMemory(11_264, 14_000);
    assert.equal(check.ok, true);
    assert.match(check.message, /fits/u);
  });

  it('fails with a heap that would fit, rounded down to 256 MB', () => {
    const check = checkMemory(11_264, 10_200);
    assert.equal(check.ok, false);
    assert.match(check.message, /--heap 7936\b/u);
    assert.match(check.message, /docker stop/u);
  });

  it('reads /proc/meminfo', () => {
    const fields = parseMeminfo('MemTotal:       16384000 kB\nMemAvailable:   10485760 kB\nSwapTotal:             0 kB\nHugePages_Total:       0\n');
    assert.deepEqual(fields, { MemTotal: 16_000, MemAvailable: 10_240, SwapTotal: 0 });
  });
});

describe('environment', () => {
  it('records the hardware, Node and the engine heap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vord-env-'));
    const snapshot = collectEnvironment({ event: 'start', heapMb: 512, dir, docker: false });
    assert.equal(snapshot.event, 'start');
    assert.ok(snapshot.cpu.cores > 0);
    assert.ok(snapshot.memory.totalMb > 0);
    assert.ok(snapshot.memory.availableMb > 0);
    assert.ok(snapshot.disk.totalGb > 0);
    assert.equal(snapshot.node.version, process.version);
    assert.equal(snapshot.engineHeap.maxOldSpaceSizeMb, 512);
    assert.ok(snapshot.engineHeap.heapLimitMb >= 512);
    assert.equal(snapshot.docker, undefined);
    assert.match(describeEnvironment(snapshot), /\d+ cores .* GB RAM .* engine heap 512 MB/u);
  });

  it('records the state of git checkouts', () => {
    const repo = mkdtempSync(join(tmpdir(), 'vord-git-'));
    const git = (...args) => spawnSync('git', [ '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args ], { cwd: repo });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const state = gitState(repo);
    assert.match(state.commit, /^[\da-f]{40}$/u);
    assert.equal(state.changedFiles, 0);
    assert.equal(gitState(join(repo, 'missing')), undefined);
    assert.equal(gitState(tmpdir()), undefined);
  });

  it('appends snapshots to environment.jsonl', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vord-env-'));
    const config = { maxMemoryMb: 512, comunicaDir: join(dir, 'missing') };
    recordEnvironment(dir, 'start', config);
    recordEnvironment(dir, 'end', config);
    const lines = readFileSync(join(dir, 'environment.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => line.event), [ 'start', 'end' ]);
    assert.equal(lines[0].git.comunica, undefined);
  });
});

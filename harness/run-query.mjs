#!/usr/bin/env node
/**
 * Run a single query with a single engine, in its own process.
 * Usage: NODE_PATH=<comunica>/node_modules node harness/run-query.mjs <job.json>
 * (NODE_PATH lets the compiled engine modules in engines/generated resolve Comunica's packages.)
 *
 * The job describes the engine (compiled module or config), the sources, the query, the expected results
 * and the limits of the run. The run's measurements are written to job.outPath as JSON.
 * Every HTTP request is counted through a wrapped fetch function, including retries.
 *
 * Optional parts of a job (used by the campaigns of the realworld suite):
 * - groundTruth may be absent (no reference), or gzipped (.gz);
 * - timeoutMs may be null: no time limit;
 * - maxRequests: the run ends as "capped" before it sends more requests than this;
 * - stallMs: the run ends as "stalled" when, for this long, it has sent no request, received no response, and
 *   produced no result (the stall guard; a slow run that keeps making progress is never ended);
 * - userAgent: the User-Agent of every request, unless the engine identifies itself already (contactMarkers);
 * - answersPath: the run's answers, as gzipped canonical keys (one per line), with their multiset hash in the result;
 * - tracePath ending in .gz: the request trace, gzipped.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ResultMatcher, bindingsKey } from './lib/canonical.mjs';

const require = createRequire(import.meta.url);

/**
 * Instantiate a Comunica engine from the fork.
 * @param {{ comunicaDir: string, compiled?: string, config: string }} job
 */
export async function createEngine(job) {
  const comunicaRequire = createRequire(join(job.comunicaDir, 'engines/query-sparql/package.json'));
  if (job.compiled) {
    const { QueryEngineBase } = comunicaRequire('@comunica/actor-init-query');
    return new QueryEngineBase(require(job.compiled)());
  }
  const { QueryEngineFactory } = comunicaRequire('./lib/QueryEngineFactory.js');
  return new QueryEngineFactory().create({ configPath: job.config });
}

/**
 * Read a JSON file, gzipped if its name ends in .gz.
 * @param {string} path
 */
export function readJsonFile(path) {
  const raw = readFileSync(path);
  return JSON.parse((path.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
}

/**
 * The SHA-256 of a multiset of result keys, independent of their order.
 * @param {string[]} keys
 */
export function multisetHash(keys) {
  return createHash('sha256').update([ ...keys ].sort().join('\n')).digest('hex');
}

/**
 * Create a fetch function that records every request.
 * @param {() => number} elapsed
 * @param {object} [options]
 * @param {string} [options.header] A request header that tags every request with the run,
 *   so that the proxy attributes requests to runs without relying on its global state.
 * @param {string} [options.runId]
 * @param {string} [options.userAgent] The User-Agent to send, unless the engine's own contains a contact marker.
 * @param {string[]} [options.contactMarkers] Parts of a User-Agent that show the engine identifies itself already.
 * @param {number} [options.maxRequests] Requests beyond this many are not sent; onCap is called instead.
 * @param {() => void} [options.onCap]
 * @param {() => void} [options.onProgress] Called when a request is sent, answered or fails.
 */
export function createRecordingFetch(elapsed, { header, runId, userAgent, contactMarkers = [], maxRequests, onCap, onProgress } = {}) {
  const requests = [];
  const recordingFetch = async(input, init) => {
    if (maxRequests !== undefined && requests.length >= maxRequests) {
      onCap?.();
      throw new Error(`The run reached its cap of ${maxRequests} requests`);
    }
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const isQuery = url.searchParams.has('query') || Boolean(init?.body);
    const entry = { host: url.host, kind: isQuery ? 'query' : 'sd', method: init?.method ?? 'GET', start: elapsed() };
    requests.push(entry);
    onProgress?.();
    if ((header && runId) || userAgent) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (header && runId) {
        headers.set(header, runId);
      }
      const own = headers.get('user-agent') ?? '';
      if (userAgent && !contactMarkers.some(marker => marker && own.includes(marker))) {
        headers.set('user-agent', userAgent);
      }
      init = { ...init, headers };
    }
    try {
      const response = await fetch(input, init);
      entry.status = response.status;
      entry.ms = elapsed() - entry.start;
      onProgress?.();
      return response;
    } catch (error) {
      // Comunica aborts requests it no longer needs, such as COUNT queries after countTimeout.
      entry.status = error.name === 'AbortError' ? 'aborted' : 'failed';
      entry.error = error.name;
      entry.ms = elapsed() - entry.start;
      onProgress?.();
      throw error;
    }
  };
  return { recordingFetch, requests };
}

/**
 * Summarize recorded requests.
 * @param {object[]} requests
 */
export function summarizeRequests(requests) {
  const summary = { total: requests.length, queries: 0, serviceDescriptions: 0, byStatus: {}, byHost: {}, byHostStatus: {}};
  for (const request of requests) {
    if (request.kind === 'sd') {
      summary.serviceDescriptions++;
    } else {
      summary.queries++;
    }
    const status = request.status ?? 'pending';
    summary.byStatus[status] = (summary.byStatus[status] ?? 0) + 1;
    summary.byHost[request.host] = (summary.byHost[request.host] ?? 0) + 1;
    summary.byHostStatus[request.host] ??= {};
    summary.byHostStatus[request.host][status] = (summary.byHostStatus[request.host][status] ?? 0) + 1;
  }
  return summary;
}

async function main() {
  const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  // The heap's peak, sampled four times a second: how close the run came to the heap limit.
  let peakHeap = 0;
  const sampleHeap = () => {
    peakHeap = Math.max(peakHeap, v8.getHeapStatistics().used_heap_size);
  };
  setInterval(sampleHeap, 250).unref();
  const expected = job.groundTruth ? readJsonFile(job.groundTruth).keys : undefined;
  const matcher = new ResultMatcher(expected ?? []);
  const answers = job.answersPath ? [] : undefined;

  const engineStart = performance.now();
  const engine = await createEngine(job);
  const engineMs = performance.now() - engineStart;

  let queryStart;
  const elapsed = () => performance.now() - queryStart;
  let lastProgress = performance.now();
  const progress = () => {
    lastProgress = performance.now();
  };
  let ttfrMs;
  let finished = false;

  const finish = (status, error) => {
    if (finished) {
      return;
    }
    finished = true;
    sampleHeap();
    const summary = matcher.summary();
    const result = {
      status,
      error: error ? String(error.message ?? error).slice(0, 2_000) : undefined,
      engineMs: Math.round(engineMs),
      timeMs: Math.round(elapsed()),
      ttfrMs: ttfrMs === undefined ? undefined : Math.round(ttfrMs),
      ...expected === undefined ? { results: summary.results, reference: false } : summary,
      requests: summarizeRequests(requests),
      peakRssMb: Math.round(process.resourceUsage().maxRSS / 1_024),
      peakHeapMb: Math.round(peakHeap / 1_048_576),
      heapLimitMb: Math.round(v8.getHeapStatistics().heap_size_limit / 1_048_576),
    };
    if (answers) {
      result.answersHash = multisetHash(answers);
      writeFileSync(job.answersPath, gzipSync(answers.join('\n')));
    }
    if (job.tracePath) {
      const trace = requests.map(request => JSON.stringify(request)).join('\n');
      writeFileSync(job.tracePath, job.tracePath.endsWith('.gz') ? gzipSync(trace) : trace);
    }
    writeFileSync(job.outPath, JSON.stringify(result));
    // Pending requests and timers of the engine would keep the process alive.
    process.exit(0);
  };

  const { recordingFetch, requests } = createRecordingFetch(elapsed, {
    header: job.runHeader,
    runId: job.runId,
    userAgent: job.userAgent,
    contactMarkers: job.contactMarkers,
    maxRequests: job.maxRequests ?? undefined,
    onCap: () => setImmediate(() => finish('capped')),
    onProgress: progress,
  });

  if (job.timeoutMs !== null && job.timeoutMs !== undefined) {
    setTimeout(() => finish('timeout'), job.timeoutMs);
  }
  if (job.stallMs) {
    // The stall guard: checked every few seconds, so that it ends a stuck run shortly after stallMs.
    setInterval(() => {
      if (performance.now() - lastProgress > job.stallMs) {
        finish('stalled');
      }
    }, Math.min(10_000, Math.max(50, job.stallMs / 10)));
  }
  queryStart = performance.now();
  try {
    const bindingsStream = await engine.queryBindings(job.query, {
      ...job.context,
      sources: job.sources,
      fetch: recordingFetch,
    });
    bindingsStream.on('data', bindings => {
      ttfrMs ??= elapsed();
      progress();
      const key = bindingsKey(bindings);
      matcher.add(key);
      answers?.push(key);
    });
    bindingsStream.on('error', error => finish(error?.message?.includes('reached its cap') ? 'capped' : 'error', error));
    bindingsStream.on('end', () => finish('ok'));
  } catch (error) {
    finish('error', error);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
}

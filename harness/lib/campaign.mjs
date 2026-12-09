/**
 * Campaigns of a catalogue suite: the realworld suite (PLAN-REALWORLD.md), on live endpoints.
 *
 * A campaign runs one block per query, in a seeded random order:
 * 1. the reference: the answer of the endpoint-side run with baseline Comunica if that run is selected, otherwise one
 *    direct endpoint-side request by the harness;
 * 2. the other selected runs (set-up x engine), in a seeded random order, each in its own process;
 * 3. a second reference request, only if a run disagrees with the first reference: if the new answer matches that run,
 *    the data changed during the block (drift), and the run counts as complete.
 * Between runs, every endpoint host gets a cool-down. Runs whose hosts have an open breaker or a spent budget in the
 * proxy's safety layer are skipped (and can be resumed later); the kill switch stops the campaign.
 * The harness starts its own proxy (on 127.0.0.1) for the campaign, and stops it at the end.
 *
 * Everything about a campaign is in its directory, results/<name>/ (see CAMPAIGN_README below).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { seededRandom, shuffle } from '../../proxy/lib/archetypes.mjs';
import { DEFAULT_RUN_HEADER, memberPath } from '../../proxy/lib/config.mjs';
import { describedRestrictions, loadProfiles } from '../../proxy/lib/profiles.mjs';
import { multisetHash, readJsonFile } from '../run-query.mjs';
import { jsonRowKey } from './canonical.mjs';
import { MEMBER_IRI_PREFIX, SETUPS } from './catalogue.mjs';
import { ROOT, fromRoot, loadEngineManifest, parseList, readJson } from './config.mjs';
import { analyzeCampaign } from './campaign-analysis.mjs';
import { availableMemoryMb, checkMemory, collectEnvironment, gitState } from './environment.mjs';
import { groundTruthPath, readQueries } from './suites.mjs';

const VERSION = readJson('package.json').version;
const OUT_OF_MEMORY = /heap out of memory|Reached heap limit/u;
/** Statuses with which endpoints refuse or fail requests. */
export const REFUSALS = new Set([ 400, 403, 429, 500, 502, 503, 504, 524 ]);

export const CAMPAIGN_README = `# Campaign directory

Everything about this campaign of the realworld suite of vord-bench (PLAN-REALWORLD.md):

| Path | Contents |
|---|---|
| \`campaign.json\` | The suite, preset and selection (set-ups, engines, queries), the settings (timeouts, request caps, stall guard, cool-downs, heap), the identification sent to the endpoints, the versions of vord-bench, the Comunica fork and the catalogue, and every start and resume |
| \`environment.jsonl\` | The machine (CPU, memory, swap, disk, OS, Node, engine heap, Docker containers, git state) when the campaign starts, resumes, stops and ends |
| \`inputs/\` | The inputs as used: the catalogue lock (every query in every set-up), the suite and endpoints files, the endpoints' policies, the VoRD files that the VoRD-aware engine got, and the engine definitions and manifest |
| \`references/<query>.json.gz\` | The reference answer of a query (its canonical result keys), and \`<query>.second.json.gz\` if a second reference was needed |
| \`runs/<query>/<set-up>__<engine>/\` | One run: \`job.json\` (exactly what was run: query text, sources, context, limits), \`result.json\` (its measurements and outcome), \`answers.jsonl.gz\` (its answers), \`requests.jsonl.gz\` (its requests as the engine sent them) and \`stderr.log\` |
| \`runs.jsonl\` | One line per run: its measurements, the proxy's statistics of the run, and its outcome |
| \`blocks.jsonl\` | One line per query: its reference, the check against the catalogue's expected count, a second reference and drift |
| \`proxy/requests.jsonl\` | Every request through the proxy, with its run, the endpoint's status and timing; \`proxy/proxy.log\` is the proxy's output |
| \`analysis/\` | The summary of the campaign (\`node harness/analyze.mjs <this directory>\`) |
`;

const ensureDir = path => mkdirSync(path, { recursive: true });
const readJsonl = path => existsSync(path) ?
  readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) :
  [];

/**
 * The contact with which the benchmark identifies itself (decision 3), from the suite's contact file.
 * @param {object} config A loaded suite.
 * @returns {{ url: string, email: string } | undefined}
 */
export function loadContact(config) {
  const path = config.contact?.file ? fromRoot(config.contact.file) : undefined;
  if (!path || !existsSync(path)) {
    return undefined;
  }
  const contact = JSON.parse(readFileSync(path, 'utf8'));
  return contact.url && contact.email ? { url: contact.url, email: contact.email } : undefined;
}

/**
 * The User-Agent of every engine: the benchmark, with contact information.
 * @param {{ url: string, email: string }} contact
 */
export function userAgentFor(contact) {
  return `vord-bench/${VERSION} (+${contact.url}; ${contact.email})`;
}

/**
 * The proxy URL of a member under a profile and description mode.
 */
export function memberUrl(config, member, profileId, description = 'advertised') {
  const definition = config.proxyConfig.members[member];
  if (definition === undefined) {
    throw new Error(`Unknown member ${member}`);
  }
  return `${config.proxy.baseUrl}:${definition.port}${memberPath(definition, profileId, description)}`;
}

/**
 * Choose what a campaign runs, from the command line and the preset.
 * @param {Record<string, string | boolean | undefined>} values Command-line options.
 * @param {object} config A loaded suite.
 */
export function selectCampaign(values, config) {
  const setups = parseList(values.setups ?? values.scenarios) ?? config.setups;
  for (const setup of setups) {
    if (!SETUPS.includes(setup)) {
      throw new Error(`Unknown set-up ${setup}; available: ${SETUPS.join(', ')}`);
    }
  }
  const definitions = readJson('engines/engines.json').engines;
  const engines = parseList(values.engines) ?? config.engines;
  for (const engine of engines) {
    if (!definitions[engine]) {
      throw new Error(`Unknown engine ${engine}; available: ${Object.keys(definitions).join(', ')}`);
    }
  }
  const profiles = parseList(values.profiles) ?? config.profiles;
  if (profiles.length !== 1 || !config.suiteProfiles.includes(profiles[0])) {
    throw new Error(`A campaign runs under one profile of the suite: ${config.suiteProfiles.join(', ')}`);
  }
  const queries = readQueries(config, {
    sets: parseList(values.sets) ?? config.sets,
    queries: parseList(values.queries) ?? config.queryIds,
  });
  const profile = loadProfiles(fromRoot('profiles')).get(profiles[0]);
  if (!profile || profile.mix) {
    throw new Error(`Profile ${profiles[0]} is not a profile that a campaign can run under`);
  }
  return {
    setups,
    engines,
    vordEngines: new Set(engines.filter(engine => definitions[engine].providedRestrictions)),
    queries,
    profile,
    profileId: profiles[0],
    seed: values.seed ? Number(values.seed) : config.seed,
    referencesOnly: config.referencesOnly,
  };
}

/**
 * The time limit of a run: per set-up (null is no time limit), longer for queries that are slow endpoint-side.
 */
export function timeoutFor(config, query, setup) {
  const configured = Object.hasOwn(config.timeouts, setup) ? config.timeouts[setup] : config.timeoutMs;
  if (configured === null || configured === undefined) {
    return null;
  }
  const slow = config.slowQuery && (query.expected?.durationSeconds ?? 0) > config.slowQuery.endpointSideSeconds;
  return slow ? Math.max(configured, config.slowQuery.timeoutMs) : configured;
}

/**
 * Describe one run: what the engine gets, and which endpoints it uses.
 * @param {object} config A loaded suite.
 * @param {object} selection From selectCampaign.
 * @param {object} query A query of the catalogue lock.
 * @param {string} setup
 * @param {string} engine
 */
export function runSpec(config, selection, query, setup, engine) {
  const description = selection.vordEngines.has(engine) ? 'provided' : 'advertised';
  const urlFor = member => memberUrl(config, member, selection.profileId, description);
  const form = query.setups[setup];
  let text = form.query;
  let sources;
  let members;
  if (setup === 'endpoint-side') {
    sources = [ urlFor(query.target) ];
    members = [ query.target ];
  } else if (setup === 'client-service') {
    // The SERVICE clauses name members; Comunica gets no default sources.
    text = text.replaceAll(new RegExp(`<${MEMBER_IRI_PREFIX}([\\w-]+)>`, 'gu'), (_, member) => `<${urlFor(member)}>`);
    sources = [];
    members = query.members;
  } else {
    sources = form.sources.map(urlFor);
    members = query.members;
  }
  const endpointRestrictions = description === 'provided' ?
    Object.fromEntries(members.map(member => [
      urlFor(member),
      describedRestrictions(selection.profile, member, config.proxyConfig.members[member]).length > 0 ?
        `${config.proxy.adminUrl}/vord/${selection.profileId}/${member}.ttl` :
        [],
    ])) :
    undefined;
  return {
    runId: `${query.slug}__${setup}__${engine}`,
    slug: query.slug,
    queryId: query.id,
    set: query.set,
    setup,
    engine,
    description,
    query: text,
    sources,
    members,
    hosts: [ ...new Set(members.map(member => config.proxyConfig.members[member].upstream.host)) ],
    endpointRestrictions,
    timeoutMs: timeoutFor(config, query, setup),
    maxRequests: config.maxRequests[setup] ?? null,
  };
}

/**
 * The blocks of a campaign, in a seeded random order: per query, the run that gives the reference (if selected)
 * and the other runs, in a seeded random order.
 * @param {object} config A loaded suite.
 * @param {object} selection From selectCampaign.
 */
export function buildBlocks(config, selection) {
  const queries = shuffle(selection.queries, seededRandom(selection.seed, 'queries'));
  return queries.map(query => {
    const specs = selection.referencesOnly ?
      [] :
      selection.setups.flatMap(setup => selection.engines.map(engine => runSpec(config, selection, query, setup, engine)));
    const referenceRun = specs.find(spec => spec.setup === 'endpoint-side' && spec.engine === config.baselineEngine);
    const others = shuffle(specs.filter(spec => spec !== referenceRun), seededRandom(selection.seed, 'runs', query.slug));
    return { query, referenceRun, runs: others };
  });
}

/**
 * Per-host cool-downs between runs, so that one run's traffic does not affect the next run's outcome.
 */
export class Cooldowns {
  /**
   * @param {{ defaultMs?: number, hosts?: Record<string, number> }} settings
   * @param {() => number} [clock]
   */
  constructor({ defaultMs = 0, hosts = {}} = {}, clock = Date.now) {
    this.defaultMs = defaultMs;
    this.hosts = hosts;
    this.clock = clock;
    this.lastUsed = new Map();
  }

  /**
   * How long to wait before using these hosts.
   * @param {string[]} hosts
   */
  delayFor(hosts) {
    const now = this.clock();
    return Math.max(0, ...hosts.map(host => this.lastUsed.has(host) ?
      this.lastUsed.get(host) + (this.hosts[host] ?? this.defaultMs) - now :
      0));
  }

  async waitFor(hosts) {
    const delay = this.delayFor(hosts);
    if (delay > 0) {
      await sleep(delay);
    }
    return delay;
  }

  /**
   * @param {string[]} hosts
   */
  used(hosts) {
    const now = this.clock();
    for (const host of hosts) {
      this.lastUsed.set(host, now);
    }
  }
}

/**
 * The refusals of a run per member: statuses with which endpoints refused or failed its requests.
 * @param {object} result The run's measurements.
 * @param {object} config A loaded suite.
 */
export function refusalsByMember(result, config) {
  const byPort = new Map(Object.values(config.proxyConfig.members).map(member => [ String(member.port), member.name ]));
  const refusals = {};
  for (const [ host, statuses ] of Object.entries(result.requests?.byHostStatus ?? {})) {
    const member = byPort.get(host.split(':')[1]) ?? host;
    for (const [ status, count ] of Object.entries(statuses)) {
      if (REFUSALS.has(Number(status))) {
        refusals[member] ??= {};
        refusals[member][status] = (refusals[member][status] ?? 0) + count;
      }
    }
  }
  return refusals;
}

/**
 * The outcome of a run (PLAN-REALWORLD.md, section 6).
 * @param {object} result The run's measurements, with the proxy's statistics (server) and refusals.
 * @param {{ reference?: { rows: number, hash: string }, query: object, setup: string, isReference?: boolean }} context
 */
export function judgeRun(result, { reference, query, setup, isReference = false }) {
  if (result.status === 'skipped') {
    return 'skipped';
  }
  if (result.outOfMemory) {
    return 'out-of-memory';
  }
  if (result.status !== 'ok' && result.server?.safety > 0) {
    return 'safety';
  }
  switch (result.status) {
    case 'ok':
      break;
    case 'timeout':
    case 'stalled':
    case 'capped':
      return result.status;
    case 'error':
      return Object.keys(result.refusals ?? {}).length > 0 ? 'upstream' : 'error';
    default:
      return 'error';
  }
  if (isReference) {
    return 'complete';
  }
  if (!reference) {
    return 'answered';
  }
  const rows = result.results ?? 0;
  if (rows === reference.rows && result.answersHash === reference.hash) {
    return 'complete';
  }
  if (query.limit?.nondeterministic && rows === reference.rows) {
    return 'complete-by-count';
  }
  if (rows > (result.matched ?? 0)) {
    return setup === 'client-no-service' ? 'differs' : 'wrong';
  }
  return 'partial';
}

/**
 * The check of a reference against the catalogue's expected result.
 * @param {object} query
 * @param {object | undefined} reference
 */
export function catalogueCheck(query, reference) {
  const expected = query.expected;
  if (!reference) {
    return expected?.outcome === 'fails' ? 'still fails' : 'failure';
  }
  if (typeof expected?.resultCount !== 'number') {
    return expected?.outcome === 'fails' ? 'answered now' : 'no expected count';
  }
  return expected.resultCount === reference.rows ? 'same count' : 'different count';
}

/**
 * The paths of a run in the campaign directory.
 * @param {string} outDir
 * @param {{ slug: string, setup: string, engine: string }} spec
 */
export function runPaths(outDir, spec) {
  const dir = join(outDir, 'runs', spec.slug, `${spec.setup}__${spec.engine}`);
  return {
    dir,
    job: join(dir, 'job.json'),
    result: join(dir, 'result.json'),
    answers: join(dir, 'answers.jsonl.gz'),
    trace: join(dir, 'requests.jsonl.gz'),
    stderr: join(dir, 'stderr.log'),
  };
}

function writeReference(path, reference) {
  ensureDir(dirname(path));
  writeFileSync(path, gzipSync(JSON.stringify(reference)));
}

function readReference(path) {
  return existsSync(path) ? readJsonFile(path) : undefined;
}

/**
 * Send a query's endpoint-side text to its target through the proxy, as a reference.
 * @returns {Promise<{ status: 'ok', rows: number, keys: string[], hash: string, ms: number } |
 *   { status: 'error', httpStatus?: number, error: string, ms: number }>}
 */
export async function requestReference(config, selection, query, { userAgent, runId, timeoutMs }) {
  const url = memberUrl(config, query.target, selection.profileId);
  const start = Date.now();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/sparql-results+json',
        'user-agent': userAgent,
        [DEFAULT_RUN_HEADER]: runId,
      },
      body: new URLSearchParams({ query: query.setups['endpoint-side'].query }),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!response.ok) {
      return { status: 'error', httpStatus: response.status, error: (await response.text()).slice(0, 500), ms: Date.now() - start };
    }
    const answer = await response.json();
    const keys = answer.boolean === undefined ? answer.results.bindings.map(jsonRowKey) : [ `ask=${answer.boolean}` ];
    return { status: 'ok', rows: keys.length, keys, hash: multisetHash(keys), ms: Date.now() - start };
  } catch (error) {
    return { status: 'error', error: error.message, ms: Date.now() - start };
  }
}

/**
 * Execute one run in its own process, keeping its job, measurements, answers, requests and stderr in its directory.
 */
async function executeRun(config, manifest, spec, { paths, groundTruth, userAgent, contact, trace }) {
  const engine = manifest.engines[spec.engine];
  const context = { ...engine.context, ...config.engineContext };
  if (spec.endpointRestrictions) {
    if (!engine.providedRestrictions) {
      throw new Error(`Engine ${spec.engine} does not read provided restrictions`);
    }
    Object.assign(context, {
      endpointRestrictions: spec.endpointRestrictions,
      endpointRestrictionsMode: 'replace',
      '@comunica/bus-http:client-contact': contact,
    });
  }
  ensureDir(paths.dir);
  const job = {
    runId: spec.runId,
    runHeader: DEFAULT_RUN_HEADER,
    comunicaDir: config.comunicaDir,
    compiled: engine.compiled,
    config: engine.config,
    context,
    sources: spec.sources,
    query: spec.query,
    groundTruth,
    timeoutMs: spec.timeoutMs,
    maxRequests: spec.maxRequests,
    stallMs: config.stallMs,
    userAgent,
    contactMarkers: [ contact.email, contact.url ],
    outPath: paths.result,
    answersPath: config.saveAnswers ? paths.answers : undefined,
    tracePath: trace ? paths.trace : undefined,
    heapMb: config.maxMemoryMb,
  };
  writeFileSync(paths.job, `${JSON.stringify(job, null, 2)}\n`);
  const child = spawn(process.execPath, [
    `--max-old-space-size=${config.maxMemoryMb}`,
    join(ROOT, 'harness/run-query.mjs'),
    paths.job,
  ], {
    cwd: ROOT,
    env: { ...process.env, NODE_PATH: join(config.comunicaDir, 'node_modules') },
    stdio: [ 'ignore', 'ignore', 'pipe' ],
  });
  const stderrLog = createWriteStream(paths.stderr);
  let tail = '';
  let outOfMemory = false;
  child.stderr.on('data', chunk => {
    stderrLog.write(chunk);
    tail = (tail + chunk).slice(-4_000);
    outOfMemory ||= OUT_OF_MEMORY.test(tail);
  });
  // The child enforces its time limit and stall guard itself; this only catches hanging processes.
  const killTimer = spec.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), spec.timeoutMs + 120_000) : undefined;
  const [ exitCode ] = await once(child, 'close');
  clearTimeout(killTimer);
  stderrLog.end();
  if (existsSync(paths.result)) {
    return JSON.parse(readFileSync(paths.result, 'utf8'));
  }
  return {
    status: exitCode === null ? 'killed' : 'crashed',
    error: tail.trim() || `exit code ${exitCode}`,
    ...outOfMemory ? { outOfMemory: true, heapMb: config.maxMemoryMb } : {},
  };
}

async function admin(config, method, path) {
  const response = await fetch(`${config.proxy.adminUrl}${path}`, { method, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`Proxy admin request ${path} failed: ${response.status}`);
  }
  return response.json();
}

async function proxyHealth(config) {
  try {
    return await admin(config, 'GET', '/health');
  } catch {
    return undefined;
  }
}

/**
 * Start the proxy of a campaign, which logs into the campaign directory and listens on 127.0.0.1 only.
 */
export async function startManagedProxy(config, outDir) {
  if (await proxyHealth(config)) {
    throw new Error(`A proxy is already running at ${config.proxy.adminUrl}; stop it first: the campaign starts its own proxy`);
  }
  ensureDir(join(outDir, 'proxy'));
  const output = createWriteStream(join(outDir, 'proxy', 'proxy.log'), { flags: 'a' });
  const child = spawn(process.execPath, [
    join(ROOT, 'proxy/vord-proxy.mjs'),
    '--config', fromRoot(config.proxy.endpointsFile),
    '--profiles', fromRoot('profiles'),
    '--log', join(outDir, 'proxy', 'requests.jsonl'),
    '--host', '127.0.0.1',
  ], { cwd: ROOT, stdio: [ 'ignore', 'pipe', 'pipe' ] });
  child.stdout.pipe(output);
  child.stderr.pipe(output);
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`The proxy stopped at once; see ${relative(ROOT, join(outDir, 'proxy', 'proxy.log'))}`);
    }
    if (await proxyHealth(config)) {
      return {
        stop: async() => {
          if (child.exitCode === null) {
            child.kill('SIGTERM');
            await once(child, 'close');
          }
        },
      };
    }
    await sleep(500);
  }
  child.kill('SIGTERM');
  throw new Error('The proxy did not start within 30 s');
}

/**
 * Keep the inputs of a campaign in its directory, as they are used.
 */
async function recordInputs(config, selection, outDir) {
  const inputs = join(outDir, 'inputs');
  ensureDir(inputs);
  cpSync(fromRoot(config.queries.lockFile), join(inputs, 'catalogue.lock.json'));
  cpSync(fromRoot(`suites/${config.suite}/suite.json`), join(inputs, 'suite.json'));
  cpSync(fromRoot(config.proxy.endpointsFile), join(inputs, 'endpoints.json'));
  const policies = join(dirname(fromRoot(config.proxy.endpointsFile)), 'policies');
  if (existsSync(policies)) {
    cpSync(policies, join(inputs, 'policies'), { recursive: true });
  }
  cpSync(fromRoot('engines/engines.json'), join(inputs, 'engines.json'));
  cpSync(fromRoot('engines/generated/manifest.json'), join(inputs, 'engines-manifest.json'));
  // The VoRD files that the VoRD-aware engine gets, as the proxy serves them.
  ensureDir(join(inputs, 'vord'));
  for (const member of Object.keys(config.proxyConfig.members)) {
    const response = await fetch(`${config.proxy.adminUrl}/vord/${selection.profileId}/${member}.ttl`);
    if (response.ok) {
      writeFileSync(join(inputs, 'vord', `${member}.ttl`), await response.text());
    }
  }
}

function recordEnvironment(outDir, event, config) {
  const snapshot = collectEnvironment({
    event,
    heapMb: config.maxMemoryMb,
    checkouts: { 'vord-bench': ROOT, comunica: config.comunicaDir },
    dir: outDir,
  });
  appendFileSync(join(outDir, 'environment.jsonl'), `${JSON.stringify(snapshot)}\n`);
  return snapshot;
}

/**
 * Print what a campaign would run, and check that everything is in place, without sending any query.
 * @returns {Promise<boolean>} Whether every check passed.
 */
export async function campaignDryRun(values, config) {
  const selection = selectCampaign(values, config);
  const blocks = buildBlocks(config, selection);
  const runs = blocks.flatMap(block => [ ...block.referenceRun ? [ block.referenceRun ] : [], ...block.runs ]);
  const direct = blocks.filter(block => !block.referenceRun).length;
  const bySet = set => selection.queries.filter(query => query.set === set).length;
  const lines = [
    `Suite: ${config.suite}, preset ${config.preset}${config.description ? ` (${config.description})` : ''}`,
    `Queries: ${selection.queries.length} (${bySet('core')} core, ${bySet('empty')} empty, ${bySet('rescue')} rescue)`,
    `Set-ups: ${selection.setups.join(', ')}; engines: ${selection.engines.join(', ')}; profile ${selection.profileId}; seed ${selection.seed}`,
    `Runs: ${runs.length}, in ${blocks.length} blocks; direct reference requests: ${direct}`,
    'Runs per set-up and engine:',
    ...selection.setups.flatMap(setup => selection.engines.map(engine =>
      `  ${setup} / ${engine}: ${runs.filter(run => run.setup === setup && run.engine === engine).length}`)),
    'Limits per set-up (time limit, request cap):',
    ...selection.setups.map(setup => `  ${setup}: ${config.timeouts[setup] === null ? 'no time limit' : `${config.timeouts[setup] / 1_000} s` +
      `${config.slowQuery ? ` (${config.slowQuery.timeoutMs / 1_000} s for queries slower than ${config.slowQuery.endpointSideSeconds} s endpoint-side)` : ''}`}, ` +
      `${config.maxRequests[setup] ? `${config.maxRequests[setup]} requests` : 'no request cap'}; stall guard ${config.stallMs / 60_000} min`),
    `Engine heap: ${config.maxMemoryMb} MB`,
    `First block: ${blocks[0]?.query.id ?? '-'}: ${blocks[0] ? [ blocks[0].referenceRun, ...blocks[0].runs ].filter(Boolean).map(run => `${run.setup}/${run.engine}`).join(', ') || 'reference only' : ''}`,
    '',
    'Checks:',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  const checks = [];
  const lock = JSON.parse(readFileSync(fromRoot(config.queries.lockFile), 'utf8'));
  checks.push([ lock.errors.length === 0 && lock.failedChecks.length === 0,
    `catalogue lock: ${lock.counts.queries} queries from ${lock.source.ref ?? lock.source.files.catalogue.path}` +
    `${lock.source.commit ? ` (${lock.source.commit.slice(0, 9)})` : ''}; ${lock.errors.length} not imported, ${lock.failedChecks.length} failed checks` ]);
  try {
    const manifest = loadEngineManifest();
    const missing = selection.engines.filter(engine => !manifest.engines[engine]);
    checks.push([ missing.length === 0, `engines generated from ${manifest.comunicaBranch}@${manifest.comunicaCommit.slice(0, 9)}` +
      `${missing.length > 0 ? `; missing ${missing.join(', ')}` : ''}` ]);
    if (config.comunicaCommit) {
      checks.push([ manifest.comunicaCommit === config.comunicaCommit,
        `the engines are from the fork commit the suite expects (${config.comunicaCommit.slice(0, 9)})` ]);
    }
    const leaking = selection.engines.filter(engine => manifest.engines[engine] &&
      Boolean(manifest.engines[engine].providedRestrictions) !== selection.vordEngines.has(engine));
    checks.push([ leaking.length === 0, 'only the VoRD-aware engine reads provided restrictions' ]);
  } catch (error) {
    checks.push([ false, error.message ]);
  }
  const contact = loadContact(config);
  checks.push([ Boolean(contact), contact ?
    `identification: ${userAgentFor(contact)}` :
    `no contact: copy ${config.contact?.example} to ${config.contact?.file} and fill it in` ]);
  const memory = checkMemory(config.maxMemoryMb, availableMemoryMb());
  checks.push([ memory.ok, memory.message ]);
  checks.push([ existsSync(join(config.comunicaDir, 'node_modules')), `Comunica fork at ${config.comunicaDir}` ]);
  // Every member is a SPARQL endpoint: Comunica recognises one without a usable description by a URL ending in /sparql.
  const unrecognised = Object.keys(config.proxyConfig.members)
    .filter(member => !/\/sparql\/?$/u.test(memberUrl(config, member, selection.profileId)));
  checks.push([ unrecognised.length === 0, unrecognised.length === 0 ?
    'every member\'s URL ends in /sparql, so Comunica treats every member as a SPARQL endpoint' :
    `members whose URLs do not end in /sparql (Comunica may not treat them as SPARQL endpoints): ${unrecognised.join(', ')}` ]);
  const running = await proxyHealth(config);
  checks.push([ !running, running ?
    `a proxy is already running at ${config.proxy.adminUrl}; the campaign starts its own, so stop that one` :
    `the campaign starts its own proxy (on 127.0.0.1), with the admin port ${config.proxy.adminUrl}` ]);
  process.stdout.write(`${checks.map(([ ok, message ]) => `  ${ok ? 'ok  ' : 'FAIL'} ${message}`).join('\n')}\n`);
  return checks.every(([ ok ]) => ok);
}

/**
 * Run a campaign (or resume it).
 * @param {Record<string, string | boolean | undefined>} values Command-line options.
 * @param {object} config A loaded suite.
 * @returns {Promise<number>} The exit code: 0, or 2 if the kill switch stopped the campaign.
 */
export async function runCampaign(values, config) {
  const selection = selectCampaign(values, config);
  const contact = loadContact(config);
  if (!contact) {
    throw new Error(`The benchmark needs contact information to identify itself: copy ${config.contact?.example} to ${config.contact?.file} and fill it in`);
  }
  const userAgent = userAgentFor(contact);
  const manifest = loadEngineManifest();
  const memory = checkMemory(config.maxMemoryMb, availableMemoryMb());
  if (!memory.ok && !values['skip-memory-check']) {
    throw new Error(`The ${memory.message}. Pass --skip-memory-check to run anyway.`);
  }
  const name = values.name ?? `${config.suite}-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}`;
  const outDir = fromRoot(join('results', name));
  config.campaignDir = outDir;
  const runsPath = join(outDir, 'runs.jsonl');
  const blocksPath = join(outDir, 'blocks.jsonl');
  const previous = readJsonl(runsPath);
  if (previous.length > 0 && !values.resume) {
    throw new Error(`${relative(ROOT, runsPath)} exists; pass --resume to continue the campaign, or choose another --name`);
  }
  // Skipped runs (stopped hosts) are tried again when the campaign resumes.
  const done = new Set(previous.filter(run => run.status !== 'skipped').map(run => run.runId));
  ensureDir(outDir);
  writeFileSync(join(outDir, 'README.md'), CAMPAIGN_README);

  const proxy = await startManagedProxy(config, outDir);
  let exitCode = 0;
  try {
    await recordInputs(config, selection, outDir);
    const campaignPath = join(outDir, 'campaign.json');
    const campaign = existsSync(campaignPath) ? JSON.parse(readFileSync(campaignPath, 'utf8')) : {
      suite: config.suite,
      name,
      createdAt: new Date().toISOString(),
      versions: {
        vordBench: gitState(ROOT),
        comunica: { dir: config.comunicaDir, engines: { branch: manifest.comunicaBranch, commit: manifest.comunicaCommit }, expectedCommit: config.comunicaCommit },
        catalogue: JSON.parse(readFileSync(fromRoot(config.queries.lockFile), 'utf8')).source,
      },
      starts: [],
    };
    campaign.starts.push({
      at: new Date().toISOString(),
      argv: process.argv.slice(2),
      preset: config.preset,
      selection: { ...selection, vordEngines: [ ...selection.vordEngines ], queries: selection.queries.map(query => query.id) },
      settings: {
        timeouts: config.timeouts,
        slowQuery: config.slowQuery,
        maxRequests: config.maxRequests,
        stallMs: config.stallMs,
        cooldowns: config.cooldowns,
        referenceTimeoutMs: config.referenceTimeoutMs,
        maxMemoryMb: config.maxMemoryMb,
        engineContext: config.engineContext,
        saveAnswers: config.saveAnswers,
      },
      identification: { userAgent, clientContact: contact },
    });
    writeFileSync(campaignPath, `${JSON.stringify(campaign, null, 2)}\n`);
    const machine = recordEnvironment(outDir, previous.length > 0 ? 'resume' : 'start', config);
    process.stdout.write(`Campaign ${relative(ROOT, outDir)}; machine ${machine.host.hostname}, engine heap ${config.maxMemoryMb} MB\n`);

    const blocks = buildBlocks(config, selection);
    const total = blocks.reduce((sum, block) => sum + block.runs.length + (block.referenceRun ? 1 : 0), 0);
    const cooldowns = new Cooldowns(config.cooldowns);
    let index = 0;

    for (const block of blocks) {
      const { query } = block;
      const referencePath = groundTruthPath(config, query);
      const blockRecord = { slug: query.slug, id: query.id, set: query.set, at: new Date().toISOString(), adjustments: {} };
      const results = [];
      // Stops the campaign (kill switch), or skips a run whose hosts are stopped for now (breaker, spent budget).
      const blockedHosts = async hosts => {
        const safety = await admin(config, 'GET', '/safety');
        if (safety.killed) {
          return 'killed';
        }
        const stopped = hosts.filter(host => safety.hosts[host]?.open || safety.hosts[host]?.budgetExhausted);
        return stopped.length > 0 ? `safety stopped ${stopped.join(', ')}` : undefined;
      };

      const runOne = async(spec, isReference, reference) => {
        index++;
        if (done.has(spec.runId)) {
          return previous.findLast(run => run.runId === spec.runId);
        }
        const paths = runPaths(outDir, spec);
        const blocked = await blockedHosts(spec.hosts);
        if (blocked === 'killed') {
          return 'killed';
        }
        let result;
        const startedAt = new Date().toISOString();
        let cooldownMs = 0;
        if (blocked) {
          result = { status: 'skipped', reason: blocked };
        } else {
          cooldownMs = await cooldowns.waitFor(spec.hosts);
          await admin(config, 'POST', `/reset?run=${encodeURIComponent(spec.runId)}`);
          result = await executeRun(config, manifest, spec, {
            paths,
            groundTruth: reference?.status === 'ok' ? referencePath : undefined,
            userAgent,
            contact,
            trace: config.trace,
          });
          cooldowns.used(spec.hosts);
          result.server = await admin(config, 'GET', `/stats?run=${encodeURIComponent(spec.runId)}`);
        }
        result.refusals = refusalsByMember(result, config);
        const record = {
          runId: spec.runId,
          query: spec.queryId,
          slug: spec.slug,
          set: spec.set,
          setup: spec.setup,
          engine: spec.engine,
          description: spec.description,
          startedAt,
          cooldownMs,
          timeoutMs: spec.timeoutMs,
          maxRequests: spec.maxRequests,
          isReference,
          ...result,
          outcome: judgeRun(result, { reference: reference?.status === 'ok' ? reference : undefined, query, setup: spec.setup, isReference }),
        };
        ensureDir(paths.dir);
        writeFileSync(paths.result, `${JSON.stringify(record, null, 2)}\n`);
        appendFileSync(runsPath, `${JSON.stringify(record)}\n`);
        if (record.status !== 'skipped') {
          done.add(spec.runId);
        }
        const refused = Object.entries(record.refusals).map(([ member, statuses ]) =>
          `${member} ${Object.entries(statuses).map(([ status, count ]) => `${count}x${status}`).join(' ')}`).join(', ');
        process.stdout.write(`[${index}/${total}] ${spec.queryId} ${spec.setup} ${spec.engine}: ${record.outcome}` +
          `${record.status === 'skipped' ? ` (${record.reason})` : `, ${record.results ?? '?'} rows, ${((record.timeMs ?? 0) / 1_000).toFixed(1)} s, ` +
          `${record.requests?.total ?? '?'} requests${refused ? `, refused by ${refused}` : ''}, heap ${record.peakHeapMb ?? '?'} MB`}\n`);
        return record;
      };

      // 1. The reference.
      let reference = readReference(referencePath);
      if (!reference) {
        if (block.referenceRun) {
          const record = await runOne(block.referenceRun, true, undefined);
          if (record === 'killed') {
            exitCode = 2;
            break;
          }
          results.push(record);
          const answersPath = runPaths(outDir, block.referenceRun).answers;
          if (record.status === 'skipped') {
            // Not written, so that resuming the campaign tries again.
            reference = { status: 'skipped', source: 'run', runId: record.runId, error: record.reason };
          } else if (record.status === 'ok' && existsSync(answersPath)) {
            const keys = gunzipSync(readFileSync(answersPath)).toString('utf8').split('\n').filter(Boolean);
            reference = { status: 'ok', source: 'run', runId: record.runId, rows: keys.length, hash: multisetHash(keys), keys, at: record.startedAt };
          } else {
            reference = { status: 'error', source: 'run', runId: record.runId, error: record.error ?? record.status, at: record.startedAt };
          }
        } else {
          const hosts = [ config.proxyConfig.members[query.target].upstream.host ];
          const blocked = await blockedHosts(hosts);
          if (blocked === 'killed') {
            exitCode = 2;
            break;
          }
          if (blocked) {
            reference = { status: 'skipped', source: 'request', error: blocked };
          } else {
            await cooldowns.waitFor(hosts);
            const answer = await requestReference(config, selection, query, {
              userAgent, runId: `reference__${query.slug}`, timeoutMs: config.referenceTimeoutMs,
            });
            cooldowns.used(hosts);
            reference = { ...answer, source: 'request', at: new Date().toISOString() };
          }
        }
        if (reference.status !== 'skipped') {
          writeReference(referencePath, reference);
        }
        process.stdout.write(`  reference ${query.id} (${reference.source}): ${reference.status === 'ok' ? `${reference.rows} rows` : reference.error ?? reference.status}\n`);
      } else if (block.referenceRun) {
        // The reference exists already (an earlier part of the campaign): the run is judged against it.
        const record = await runOne(block.referenceRun, done.has(block.referenceRun.runId) && reference.runId === block.referenceRun.runId, reference);
        if (record === 'killed') {
          exitCode = 2;
          break;
        }
        results.push(record);
      }
      Object.assign(blockRecord, {
        reference: reference ? { source: reference.source, runId: reference.runId, status: reference.status, rows: reference.rows, hash: reference.hash, error: reference.error } : undefined,
        catalogueCheck: catalogueCheck(query, reference?.status === 'ok' ? reference : undefined),
        expectedCount: query.expected?.resultCount ?? null,
      });

      // 2. The other runs.
      let killed = false;
      for (const spec of block.runs) {
        const record = await runOne(spec, false, reference);
        if (record === 'killed') {
          killed = true;
          break;
        }
        results.push(record);
        if (config.pauseMs) {
          await sleep(config.pauseMs);
        }
      }
      if (killed) {
        exitCode = 2;
        appendFileSync(blocksPath, `${JSON.stringify({ ...blockRecord, incomplete: true })}\n`);
        break;
      }

      // 3. A second reference, if a run disagrees with the first one.
      const disagreeing = results.filter(run => run && [ 'partial', 'wrong', 'differs' ].includes(run.outcome));
      if (reference?.status === 'ok' && disagreeing.length > 0) {
        const hosts = [ config.proxyConfig.members[query.target].upstream.host ];
        if (!await blockedHosts(hosts)) {
          await cooldowns.waitFor(hosts);
          const second = await requestReference(config, selection, query, {
            userAgent, runId: `reference2__${query.slug}`, timeoutMs: config.referenceTimeoutMs,
          });
          cooldowns.used(hosts);
          writeReference(referencePath.replace(/\.json\.gz$/u, '.second.json.gz'), { ...second, source: 'request', at: new Date().toISOString() });
          blockRecord.secondReference = { status: second.status, rows: second.rows, hash: second.hash, error: second.error };
          if (second.status === 'ok' && second.hash !== reference.hash) {
            blockRecord.drifted = true;
            for (const run of disagreeing.filter(candidate => candidate.answersHash === second.hash)) {
              blockRecord.adjustments[run.runId] = 'complete';
            }
          }
        }
      }
      appendFileSync(blocksPath, `${JSON.stringify(blockRecord)}\n`);
    }
    recordEnvironment(outDir, exitCode === 2 ? 'stop' : 'end', config);
  } finally {
    await proxy.stop();
  }
  const summary = analyzeCampaign(outDir);
  process.stdout.write(`${summary}\nCampaign directory: ${relative(ROOT, outDir)}\n`);
  if (exitCode === 2) {
    process.stderr.write('The kill switch of the proxy stopped the campaign; continue it with --resume.\n');
  }
  return exitCode;
}

#!/usr/bin/env node
/**
 * The offline check of the realworld suite: run its campaign machinery on the fixture catalogue over local stores,
 * and check the campaign directories and the outcomes. Nothing is sent to a public endpoint: the check refuses to run
 * if the endpoints file names anything other than 127.0.0.1.
 *
 * Usage (after suites/realworld-offline/setup.sh, with the engines generated):
 *   node suites/realworld-offline/check.mjs
 * It runs three campaigns:
 *   1. everything (3 set-ups x 2 engines x 5 queries), whose reference comes from the endpoint-side baseline runs;
 *   2. only without SERVICE, with VoRD-aware Comunica alone, whose references are direct requests;
 *   3. a campaign in two parts (endpoint-side, then with SERVICE after --resume).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ROOT, fromRoot } from '../../harness/lib/config.mjs';

const SUITE = 'realworld-offline';
const endpoints = JSON.parse(readFileSync(fromRoot(`suites/${SUITE}/endpoints.json`), 'utf8'));
const results = [];
const check = (ok, message) => {
  results.push({ ok: Boolean(ok), message });
  process.stdout.write(`  ${ok ? 'ok  ' : 'FAIL'} ${message}\n`);
};
const readJsonl = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const readGz = path => JSON.parse(gunzipSync(readFileSync(path)).toString('utf8'));
const latest = runs => [ ...new Map(runs.map(run => [ run.runId, run ])).values() ];

// Only local upstreams.
const hosts = Object.values(endpoints.upstreams).map(upstream => new URL(upstream.url).hostname);
if (hosts.some(host => host !== '127.0.0.1')) {
  process.stderr.write(`The offline check only runs against 127.0.0.1, not ${hosts.join(', ')}\n`);
  process.exit(1);
}
for (const port of [ 7911, 7912, 7913 ]) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/query?query=ASK%7B%7D`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      throw new Error(`status ${response.status}`);
    }
  } catch (error) {
    process.stderr.write(`The local store on port ${port} does not answer (${error.message}); run suites/${SUITE}/setup.sh first\n`);
    process.exit(1);
  }
}
if (!existsSync(fromRoot(`suites/${SUITE}/catalogue.lock.json`))) {
  process.stderr.write(`suites/${SUITE}/catalogue.lock.json is missing; run suites/${SUITE}/setup.sh first\n`);
  process.exit(1);
}

const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19);
const campaign = (name, ...args) => {
  process.stdout.write(`\n$ node harness/run.mjs --suite ${SUITE} --name ${name} ${args.join(' ')}\n`);
  const run = spawnSync(process.execPath, [ 'harness/run.mjs', '--suite', SUITE, '--name', name, ...args ], { cwd: ROOT, stdio: 'inherit' });
  return run.status;
};

// 1. Everything.
const full = `offline-check-${stamp}`;
const fullDir = join(ROOT, 'results', full);
check(campaign(full) === 0, 'campaign 1 (everything) finished');
process.stdout.write(`\nChecks of ${fullDir}:\n`);
for (const path of [ 'README.md', 'campaign.json', 'environment.jsonl', 'runs.jsonl', 'blocks.jsonl', 'proxy/requests.jsonl',
  'proxy/proxy.log', 'inputs/catalogue.lock.json', 'inputs/suite.json', 'inputs/endpoints.json', 'inputs/policies/proteins.json',
  'inputs/engines.json', 'inputs/engines-manifest.json', 'inputs/vord/proteins.ttl', 'inputs/vord/names.ttl',
  'analysis/summary.md', 'analysis/runs.csv', 'analysis/control.md', 'analysis/references.md', 'analysis/rescue.md' ]) {
  check(existsSync(join(fullDir, path)), `has ${path}`);
}
check(!existsSync(join(fullDir, 'inputs/vord/reactions.ttl')), 'no VoRD file for an endpoint without a known policy');
check(readFileSync(join(fullDir, 'inputs/vord/proteins.ttl'), 'utf8').includes('vord:RateRestriction'), 'the VoRD file of proteins describes its rate limit');
const runs = latest(readJsonl(join(fullDir, 'runs.jsonl')));
check(runs.length === 30, `30 runs (5 queries x 3 set-ups x 2 engines): ${runs.length}`);
const outcome = (query, setup, engine) => runs.find(run => run.query === query && run.setup === setup && run.engine === engine)?.outcome;
const all = (query, allowed) => runs.filter(run => run.query === query).every(run => allowed.includes(run.outcome));
check(all('core-join', [ 'complete' ]), `core-join is complete in every set-up and engine: ${runs.filter(run => run.query === 'core-join').map(run => run.outcome).join(', ')}`);
for (const setup of [ 'endpoint-side', 'client-service' ]) {
  for (const engine of [ 'B-backoff', 'D-vord-full' ]) {
    check(outcome('core-optional', setup, engine) === 'complete', `core-optional ${setup} ${engine}: complete (${outcome('core-optional', setup, engine)})`);
  }
}
for (const engine of [ 'B-backoff', 'D-vord-full' ]) {
  check(outcome('core-optional', 'client-no-service', engine) === 'differs',
    `core-optional without SERVICE ${engine}: differs, as the names store adds a row (${outcome('core-optional', 'client-no-service', engine)})`);
}
check(all('core-limit', [ 'complete', 'complete-by-count' ]), `core-limit (LIMIT without ORDER BY) is complete or complete by count: ${runs.filter(run => run.query === 'core-limit').map(run => run.outcome).join(', ')}`);
check(all('empty', [ 'complete' ]), 'empty is complete (0 rows) everywhere');
check(runs.filter(run => run.query === 'rescue-dead').every(run => ![ 'complete', 'answered' ].includes(run.outcome)),
  `rescue-dead answers nowhere: ${runs.filter(run => run.query === 'rescue-dead').map(run => run.outcome).join(', ')}`);
check(runs.filter(run => run.query === 'rescue-dead' && run.setup !== 'endpoint-side').every(run => run.refusals?.dead),
  'the refusals of rescue-dead are attributed to the member dead');
const blocks = new Map(readJsonl(join(fullDir, 'blocks.jsonl')).map(block => [ block.id, block ]));
for (const [ id, rows ] of [ [ 'core-join', 3 ], [ 'core-optional', 3 ], [ 'core-limit', 2 ], [ 'empty', 0 ] ]) {
  const block = blocks.get(id);
  check(block?.reference?.source === 'run' && block.reference.rows === rows && block.catalogueCheck === 'same count',
    `the reference of ${id} comes from the endpoint-side baseline run, with ${rows} rows as the catalogue expects (${block?.reference?.rows}, ${block?.catalogueCheck})`);
  check(existsSync(join(fullDir, 'references', `${id}.json.gz`)) && readGz(join(fullDir, 'references', `${id}.json.gz`)).keys.length === rows,
    `references/${id}.json.gz holds ${rows} answers`);
}
check(blocks.get('rescue-dead')?.reference?.status === 'error', 'rescue-dead has no reference (its endpoint-side run fails)');
for (const run of runs) {
  const dir = join(fullDir, 'runs', run.slug, `${run.setup}__${run.engine}`);
  const files = [ 'job.json', 'result.json', 'stderr.log', ...run.status === 'ok' ? [ 'answers.jsonl.gz', 'requests.jsonl.gz' ] : [] ];
  const missing = files.filter(file => !existsSync(join(dir, file)));
  if (missing.length > 0) {
    check(false, `runs/${run.slug}/${run.setup}__${run.engine} misses ${missing.join(', ')}`);
  }
}
check(true, `every run directory has its job, result and stderr, and every finished run its answers and requests (${runs.length} runs)`);
const job = (query, setup, engine) => JSON.parse(readFileSync(join(fullDir, 'runs', query, `${setup}__${engine}`, 'job.json'), 'utf8'));
const vordJob = job('core-optional', 'client-service', 'D-vord-full');
const baselineJob = job('core-optional', 'client-service', 'B-backoff');
const restrictions = vordJob.context.endpointRestrictions ?? {};
check(Object.entries(restrictions).some(([ url, file ]) => url.includes(':3280/') && String(file).endsWith('/vord/real/proteins.ttl')) &&
  Object.entries(restrictions).some(([ url, file ]) => url.includes(':3281/') && Array.isArray(file) && file.length === 0),
'VoRD-aware Comunica gets the policies of proteins and names, and none for reactions');
check(!baselineJob.context.endpointRestrictions, 'baseline Comunica gets no restrictions');
check(vordJob.sources.length === 0 && vordJob.query.includes('<http://localhost:3280/real/provided/sparql>'),
  'with SERVICE, Comunica gets no default sources, and every part names its member');
check(job('core-optional', 'client-no-service', 'B-backoff').sources.length === 3, 'without SERVICE, Comunica gets the three members as sources');
check(vordJob.context['@comunica/bus-http:http-retry-count'] === 5 && baselineJob.context['@comunica/bus-http:http-retry-count'] === 5,
  'both engines retry at most 5 times');
check(vordJob.userAgent.startsWith('vord-bench/') && vordJob.userAgent === baselineJob.userAgent, `both engines identify as ${vordJob.userAgent}`);
check(vordJob.timeoutMs === 60_000 && job('core-join', 'client-no-service', 'D-vord-full').timeoutMs === null &&
  job('core-join', 'client-no-service', 'D-vord-full').maxRequests === 5_000 && vordJob.stallMs === 60_000,
'time limits, request caps and the stall guard per set-up');
const proxyLog = readJsonl(join(fullDir, 'proxy', 'requests.jsonl'));
check(proxyLog.length > 0 && proxyLog.every(entry => Object.keys(endpoints.endpoints).includes(entry.endpoint)),
  `the proxy logged ${proxyLog.length} requests, all to members of the offline suite`);
check(runs.filter(run => run.status !== 'skipped').every(run => proxyLog.some(entry => entry.run === run.runId)),
  'every run is attributed in the proxy log');
const environment = readJsonl(join(fullDir, 'environment.jsonl'));
check(environment[0]?.event === 'start' && environment.at(-1)?.event === 'end' && environment[0].engineHeap?.heapLimitMb > 0,
  'the machine is recorded at the start and the end');
const control = readFileSync(join(fullDir, 'analysis', 'control.md'), 'utf8');
check(/Same answer and the same number of queries for \d+ of 5 queries/u.test(control), `the control table compares the engines' endpoint-side runs: ${control.split('\n')[2]}`);

// 2. Only without SERVICE, with VoRD-aware Comunica alone.
const part = `offline-check-${stamp}-no-service-vord`;
check(campaign(part, '--setups', 'client-no-service', '--engines', 'D-vord-full') === 0, 'campaign 2 (without SERVICE, VoRD-aware only) finished');
const partDir = join(ROOT, 'results', part);
const partRuns = latest(readJsonl(join(partDir, 'runs.jsonl')));
const partBlocks = readJsonl(join(partDir, 'blocks.jsonl'));
check(partRuns.length === 5 && partRuns.every(run => run.setup === 'client-no-service' && run.engine === 'D-vord-full'), `5 runs, all without SERVICE with VoRD-aware Comunica: ${partRuns.length}`);
check(partBlocks.length === 5 && partBlocks.every(block => block.reference?.source === 'request'), 'every reference is a direct request, as the baseline endpoint-side run is not selected');
check(partRuns.find(run => run.query === 'core-join')?.outcome === 'complete', 'core-join is judged against the direct reference: complete');

// 3. A campaign in two parts.
const parts = `offline-check-${stamp}-parts`;
check(campaign(parts, '--setups', 'endpoint-side') === 0, 'campaign 3, part 1 (endpoint-side) finished');
check(campaign(parts, '--setups', 'client-service', '--resume') === 0, 'campaign 3, part 2 (with SERVICE, --resume) finished');
const partsDir = join(ROOT, 'results', parts);
const partsRuns = latest(readJsonl(join(partsDir, 'runs.jsonl')));
const partsCampaign = JSON.parse(readFileSync(join(partsDir, 'campaign.json'), 'utf8'));
check(partsRuns.length === 20, `the two parts add up to 20 runs: ${partsRuns.length}`);
check(partsCampaign.starts.length === 2, 'campaign.json records both starts');
check(readJsonl(join(partsDir, 'environment.jsonl')).some(snapshot => snapshot.event === 'resume'), 'the resume is recorded in environment.jsonl');
check(partsRuns.find(run => run.query === 'core-join' && run.setup === 'client-service' && run.engine === 'B-backoff')?.outcome === 'complete',
  'part 2 is judged against the references of part 1');
check(readdirSync(join(partsDir, 'runs')).length === 5, 'one directory per query');

const failed = results.filter(result => !result.ok);
process.stdout.write(`\n${results.length - failed.length} of ${results.length} checks passed.\n`);
process.exit(failed.length === 0 ? 0 : 1);

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { groundTruthGraphs } from '../harness/ground-truth.mjs';
import { countCsvRows, csvRows, parseWorkload, referenceCount, referencePath, selectWorkload } from '../harness/lib/fedshop.mjs';
import { loadSuite, membersOf, readQueries } from '../harness/lib/suites.mjs';
import { buildPlan } from '../harness/run.mjs';
import { endpointList, resolveProfiles } from '../proxy/lib/archetypes.mjs';
import { normalizeConfig } from '../proxy/lib/config.mjs';
import { loadProfiles } from '../proxy/lib/profiles.mjs';
import { ADMIN_PORT, fedshopEndpoints, fedshopMembers } from '../suites/fedshop/generate-endpoints.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const header = (template, instance) =>
  `==> /GDD/RSFB/experiments/bsbm/benchmark/generation/${template}/instance_${instance}/injected.sparql <==`;

// FedShop's workload file as published: a byte-order mark, CRLF line ends, and the output of tail over the queries.
const WORKLOAD = `\uFEFF${[
  [ 'q01', 0, 'SELECT ?a WHERE {\r\n  ?a ?b ?c .\r\n}' ],
  [ 'q01', 1, 'SELECT ?a WHERE { ?a ?b 1 }' ],
  [ 'q05', 0, 'SELECT ?x WHERE { ?x ?y ?z }' ],
  [ 'q10', 1, 'SELECT ?v WHERE { ?v ?w 2 }' ],
  [ 'q10', 0, 'SELECT ?v WHERE { ?v ?w 1 }' ],
].map(([ template, instance, query ]) => `${header(template, instance)}\r\n${query}\r\n`).join('\r\n')}`;

describe('FedShop workload', () => {
  it('reads the queries of the workload file', () => {
    const queries = parseWorkload(WORKLOAD);
    assert.deepEqual(queries.map(query => query.id), [ 'q01-0', 'q01-1', 'q05-0', 'q10-1', 'q10-0' ]);
    assert.equal(queries[0].query, 'SELECT ?a WHERE {\n  ?a ?b ?c .\n}');
    assert.deepEqual({ ...queries[3], query: undefined, source: undefined }, { id: 'q10-1', template: 'q10', instance: 1, query: undefined, source: undefined });
    assert.throws(() => parseWorkload('nothing here'), /no queries/u);
    assert.throws(() => parseWorkload('==> /somewhere/else.sparql <==\nSELECT * {}'), /template and instance/u);
  });

  it('selects the first instances of every template, without the excluded ones', () => {
    const queries = parseWorkload(WORKLOAD);
    const ids = selection => selectWorkload(queries, selection).map(query => query.id);
    assert.deepEqual(ids({ exclude: [ 'q05' ]}), [ 'q01-0', 'q10-0' ]);
    assert.deepEqual(ids({ instances: 2, exclude: [ 'q05' ]}), [ 'q01-0', 'q01-1', 'q10-0', 'q10-1' ]);
    assert.deepEqual(ids({ instances: Number.POSITIVE_INFINITY }), [ 'q01-0', 'q01-1', 'q05-0', 'q10-0', 'q10-1' ]);
    // A template selected by name is run even if it is excluded.
    assert.deepEqual(ids({ templates: [ 'q05' ], exclude: [ 'q05' ]}), [ 'q05-0' ]);
    assert.throws(() => ids({ templates: [ 'q13' ]}), /Unknown FedShop template q13; available: q01, q05, q10/u);
  });

  it('counts the rows of reference answers', () => {
    assert.equal(countCsvRows('a,b\r\n1,2\r\n3,4\r\n'), 2);
    assert.equal(countCsvRows('a,b\n1,2\n3,4'), 2);
    assert.equal(countCsvRows('a\n"x, ""y""\nand z"\n2\n'), 2);
    assert.equal(countCsvRows('\uFEFFa,b\n'), 0);
    assert.equal(countCsvRows(''), 0);
    assert.equal(countCsvRows('a\n\n1\n\n'), 1);
    assert.deepEqual(csvRows('a,b\r\n1,"x\r\ny"\r\n'), [ '1,"x\r\ny"' ]);
  });

  it('finds the reference answers of a batch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fedshop-reference-'));
    const query = { template: 'q01', instance: 0 };
    assert.equal(referencePath(dir, query, 0), join(dir, 'q01', 'instance_0', 'batch_0', 'results.csv'));
    assert.equal(referenceCount(dir, query, 0), undefined);
    mkdirSync(join(dir, 'q01', 'instance_0', 'batch_0'), { recursive: true });
    // FedShop's files can repeat rows, although every template is SELECT DISTINCT.
    writeFileSync(referencePath(dir, query, 0), 'a\n1\n2\n3\n2\n');
    assert.deepEqual(referenceCount(dir, query, 0), { rows: 4, distinct: 3 });
  });
});

describe('FedShop members', () => {
  it('lists the members of a batch in blocks of 10 vendors and 10 rating sites', () => {
    const batch0 = fedshopMembers(0);
    assert.equal(batch0.length, 20);
    assert.deepEqual(batch0[0], { name: 'vendor0', group: 'vendor', port: 4100, defaultGraph: 'http://www.vendor0.fr/' });
    assert.deepEqual(batch0[19], { name: 'ratingsite9', group: 'ratingsite', port: 4309, defaultGraph: 'http://www.ratingsite9.fr/' });
    const batch1 = fedshopMembers(1);
    assert.deepEqual(batch1.slice(0, 20), batch0, 'a member keeps its place as the federation grows');
    assert.deepEqual(batch1.slice(20, 22).map(member => member.name), [ 'vendor10', 'vendor11' ]);
    assert.equal(fedshopMembers(9).length, 200);
    assert.equal(new Set(fedshopMembers(9).map(member => member.port)).size, 200);
    assert.throws(() => fedshopMembers(10), /batches 0 to 9/u);
  });

  it('keeps the endpoints file in step with its generator', () => {
    const file = JSON.parse(readFileSync(join(ROOT, 'suites/fedshop/endpoints.json'), 'utf8'));
    assert.deepEqual(file, fedshopEndpoints(0));
    const config = normalizeConfig(file);
    assert.equal(config.adminPort, ADMIN_PORT);
    const store = config.members.vendor0.upstream;
    assert.equal(store.url, 'http://virtuoso:8890/sparql');
    assert.equal(store.socketRetry, true);
    assert.equal(store.rewriteEmptyValues, true);
    assert.equal(store.safety.concurrency, 16);
    assert.equal(config.members.ratingsite3.defaultGraph, 'http://www.ratingsite3.fr/');
  });

  it('publishes every port of the batch, on 127.0.0.1 only', () => {
    const compose = readFileSync(join(ROOT, 'suites/fedshop/docker-compose.yml'), 'utf8');
    const published = new Set();
    for (const [ , from, to ] of compose.matchAll(/"127\.0\.0\.1:(\d+)(?:-(\d+))?:\d+(?:-\d+)?"/gu)) {
      for (let port = Number(from); port <= Number(to ?? from); port++) {
        published.add(port);
      }
    }
    for (const port of [ ADMIN_PORT, 8890, ...fedshopMembers(0).map(member => member.port) ]) {
      assert.ok(published.has(port), `port ${port}`);
    }
    assert.doesNotMatch(compose, /^\s*- "?\d+:\d+/mu, 'no port is published on every interface');
    assert.doesNotMatch(compose, /network_mode: host/u);
  });
});

describe('fedshop suite', () => {
  const ids = count => Array.from({ length: count }, (_, i) => ({ id: `q${i}` }));
  const planOf = (config, queries) => buildPlan({
    profiles: config.profiles.map(id => ({ id })),
    scenarios: Object.keys(config.sources.scenarios),
    engines: config.engines,
    queries,
    replications: config.replications,
    descriptions: config.descriptions,
    vordEngines: new Set([ 'C-vord-http', 'D-vord-full' ]),
  });

  it('loads the minimal check by default: 44 runs', () => {
    const config = loadSuite('fedshop');
    assert.equal(config.preset, 'minimal');
    assert.deepEqual(config.profiles, [ 'P0-none', 'restrictive' ]);
    assert.deepEqual(config.engines, [ 'B-backoff', 'D-vord-full' ]);
    assert.deepEqual({ replications: config.replications, instances: config.queries.instances, timeoutMs: config.timeoutMs, maxMemoryMb: config.maxMemoryMb },
      { replications: 1, instances: 1, timeoutMs: 300_000, maxMemoryMb: 4096 });
    assert.deepEqual(config.queries.exclude, [ 'q05' ]);
    // Every query is warmed up once per engine: the store's first evaluation of a query is slow (PLAN-FEDSHOP.md §11).
    assert.equal(config.warmup, 'queries');
    assert.equal(config.groundTruth.warmStore, true);
    assert.equal(planOf(config, ids(11)).length, 44);
    assert.equal(membersOf(config, 'batch0').length, 20);
  });

  it('checks plan stability with q02, q06 and q08 twice: 12 runs', () => {
    const config = loadSuite('fedshop', 'stability');
    assert.deepEqual(config.queries.templates, [ 'q02', 'q06', 'q08' ]);
    assert.equal(planOf(config, ids(3)).length, 12);
  });

  it('plans the campaign of PLAN-FEDSHOP.md §7 for batch 0', () => {
    const runs = preset => planOf(loadSuite('fedshop', preset), ids(11)).length;
    assert.deepEqual([ 'baseline', 'archetypes', 'mixes', 'partial' ].map(runs), [ 495, 231, 165, 77 ]);
  });

  it('uses profiles that exist, and the restrictive mix holds every archetype at batch 0', () => {
    const config = loadSuite('fedshop');
    const profiles = resolveProfiles(loadProfiles(join(ROOT, 'profiles')), endpointList(config.endpoints));
    for (const id of config.suiteProfiles) {
      assert.ok(profiles.has(id), id);
    }
    assert.equal(new Set(Object.values(profiles.get('restrictive').assignment)).size, 14);
    assert.equal(profiles.get('restrictive-partial').advertisedEndpoints.length, 10);
  });

  it('reads the workload and computes the ground truth over the members\' graphs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fedshop-workload-'));
    writeFileSync(join(dir, 'workload.txt'), WORKLOAD);
    const config = loadSuite('fedshop');
    config.queries = { ...config.queries, workload: join(dir, 'workload.txt') };
    assert.deepEqual(readQueries(config, { templates: [], instances: 1 }).map(query => query.id), [ 'q01-0', 'q10-0' ]);
    assert.deepEqual(readQueries(config, { templates: [ 'q05' ], instances: 1 }).map(query => query.id), [ 'q05-0' ]);
    assert.throws(() => readQueries(config, { templates: [], instances: 1, sets: [ 'x' ]}), /--templates/u);
    config.queries.workload = join(dir, 'missing.txt');
    assert.throws(() => readQueries(config, { templates: [], instances: 1 }), /setup\.sh/u);
    const graphs = groundTruthGraphs(config);
    assert.equal(graphs.length, 20);
    assert.equal(graphs[0], 'http://www.vendor0.fr/');
    assert.deepEqual(groundTruthGraphs({ groundTruth: {}}), []);
  });
});

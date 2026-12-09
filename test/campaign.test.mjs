import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProfiles } from '../proxy/lib/profiles.mjs';
import {
  Cooldowns,
  buildBlocks,
  catalogueCheck,
  judgeRun,
  loadContact,
  memberUrl,
  refusalsByMember,
  runSpec,
  selectCampaign,
  timeoutFor,
  userAgentFor,
} from '../harness/lib/campaign.mjs';
import { SETUPS } from '../harness/lib/catalogue.mjs';
import { ROOT } from '../harness/lib/config.mjs';
import { loadSuite, selectCatalogueQueries } from '../harness/lib/suites.mjs';

const offline = loadSuite('realworld-offline');
const real = loadProfiles(join(ROOT, 'profiles')).get('real');
const query = (id, extra = {}) => ({
  id,
  slug: id,
  key: `http://example.org/fixture/${id}`,
  set: 'core',
  target: 'proteins',
  members: [ 'proteins', 'reactions', 'names' ],
  expected: { outcome: 'ok', resultCount: 3, durationSeconds: 0.1 },
  limit: { top: null, nondeterministic: false },
  setups: {
    'endpoint-side': { query: 'SELECT * WHERE { ?s ?p ?o SERVICE <http://127.0.0.1:7912/query> { ?o ?q ?r } }' },
    'client-service': { query: 'SELECT * WHERE { SERVICE <urn:vord-bench:member:proteins> { ?s ?p ?o } SERVICE <urn:vord-bench:member:reactions> { ?o ?q ?r } SERVICE <urn:vord-bench:member:names> { ?r ?x ?y } }' },
    'client-no-service': { query: 'SELECT * WHERE { ?s ?p ?o { ?o ?q ?r } { ?r ?x ?y } }', sources: [ 'proteins', 'reactions', 'names' ]},
  },
  ...extra,
});
const selection = (extra = {}) => ({
  setups: SETUPS,
  engines: [ 'B-backoff', 'D-vord-full' ],
  vordEngines: new Set([ 'D-vord-full' ]),
  queries: [ query('q1'), query('q2'), query('q3') ],
  profile: real,
  profileId: 'real',
  seed: 1,
  referencesOnly: false,
  ...extra,
});

describe('realworld suite configuration', () => {
  it('loads the realworld suite: in the wild, two engines, three set-ups, one pass', () => {
    const config = loadSuite('realworld');
    assert.equal(config.campaign, true);
    assert.deepEqual(config.engines, [ 'B-backoff', 'D-vord-full' ]);
    assert.deepEqual(config.setups, SETUPS);
    assert.deepEqual(config.profiles, [ 'real' ]);
    assert.equal(config.replications, 1);
    assert.deepEqual(config.timeouts, { 'endpoint-side': 600_000, 'client-service': 600_000, 'client-no-service': null });
    assert.deepEqual(config.maxRequests, { 'client-service': 20_000, 'client-no-service': 250_000 });
    assert.equal(config.stallMs, 1_800_000);
    assert.equal(config.engineContext['@comunica/bus-http:http-retry-count'], 5);
    assert.equal(config.baselineEngine, 'B-backoff');
    assert.equal(config.comunicaCommit, 'ed710f35f160ff94935cefd05e8c772820d2d469');
    assert.equal(Object.keys(config.proxyConfig.members).length, 19);
    assert.ok(Object.values(config.proxyConfig.members).every(member => member.upstream.passThrough && member.upstream.safety));
    assert.equal(config.proxyConfig.members.uniprot.upstream.policy.restrictions[0].type, 'RateRestriction');
    assert.equal(config.proxyConfig.members.wikidata.upstream.policy.restrictions[0].type, 'IdentificationRestriction');
    assert.deepEqual(config.proxyConfig.members.bgee.upstream.methodFallback, { status: 403, from: 'POST', to: 'GET' });
    // Bgee accepts queries with GET only (observed in phase 0), which VoRD-aware Comunica is told.
    assert.deepEqual(config.proxyConfig.members.bgee.upstream.policy.restrictions
      .filter(restriction => restriction.type === 'RequestMethodRestriction').map(restriction => restriction.allowedRequestMethods),
    [[ 'QueryViaGet' ]]);
    // Endpoints without a published policy describe nothing (decision 5); EPO documents a timeout of about a minute.
    assert.deepEqual(config.proxyConfig.members.allie.upstream.policy.restrictions, []);
    assert.deepEqual(config.proxyConfig.members.epo.upstream.policy.restrictions.map(restriction => [ restriction.type, restriction.maxValue ]),
      [[ 'ResponseTimeRestriction', 60 ]]);
    // Every member is a SPARQL endpoint: its URL ends in /sparql, whatever its endpoint's path.
    assert.equal(memberUrl(config, 'emi', 'real'), 'http://localhost:3202/real/sparql');
    assert.equal(memberUrl(config, 'uniprot', 'real', 'provided'), 'http://localhost:3200/real/provided/sparql');
    assert.ok(Object.keys(config.proxyConfig.members).every(member => memberUrl(config, member, 'real').endsWith('/real/sparql')));
    // The Wikidata Query Service's Blazegraph path maps to its member.
    assert.deepEqual(config.proxyConfig.members.wikidata.upstream.endpointAliases, [ 'https://query.wikidata.org/bigdata/namespace/wdq/sparql' ]);
  });

  it('has presets for every part of the suite', () => {
    assert.deepEqual(loadSuite('realworld', 'no-service').setups, [ 'client-no-service' ]);
    assert.deepEqual(loadSuite('realworld', 'service').setups, [ 'client-service' ]);
    const control = loadSuite('realworld', 'control');
    assert.deepEqual([ control.setups, control.engines ], [[ 'endpoint-side' ], [ 'D-vord-full' ]]);
    assert.equal(loadSuite('realworld', 'references').referencesOnly, true);
    assert.equal(loadSuite('realworld', 'pilot').queryIds.length, 6);
  });

  it('identifies the benchmark with the contact of the suite', () => {
    const contact = loadContact(offline);
    assert.deepEqual(contact, { url: 'https://github.com/ecrum19/vord-bench', email: 'vord-bench@example.org' });
    assert.match(userAgentFor(contact), /^vord-bench\/\S+ \(\+https:\/\/github\.com\/ecrum19\/vord-bench; vord-bench@example\.org\)$/u);
    assert.equal(loadContact({ contact: { file: 'suites/realworld/no-such-contact.json' }}), undefined);
  });

  it('selects catalogue queries by set and by id, slug or key', () => {
    const queries = [ query('a'), { ...query('b'), set: 'rescue' }, { ...query('emi#x'), slug: 'emi-x' } ];
    assert.deepEqual(selectCatalogueQueries(queries, { sets: [ 'rescue' ]}).map(found => found.id), [ 'b' ]);
    assert.deepEqual(selectCatalogueQueries(queries, { queries: [ 'emi-x', 'a' ]}).map(found => found.id), [ 'emi#x', 'a' ]);
    assert.deepEqual(selectCatalogueQueries(queries, { queries: [ 'http://example.org/fixture/b' ]}).map(found => found.id), [ 'b' ]);
    assert.throws(() => selectCatalogueQueries(queries, { queries: [ 'zzz' ]}), /Unknown query/u);
    assert.throws(() => selectCatalogueQueries(queries, { sets: [ 'zzz' ]}), /Unknown query set/u);
  });
});

describe('runs of a campaign', () => {
  it('sends the original query endpoint-side, to the target only', () => {
    const spec = runSpec(offline, selection(), query('q1'), 'endpoint-side', 'B-backoff');
    assert.equal(spec.runId, 'q1__endpoint-side__B-backoff');
    assert.deepEqual(spec.sources, [ 'http://localhost:3280/real/sparql' ]);
    assert.ok(spec.query.includes('<http://127.0.0.1:7912/query>'));
    assert.equal(spec.endpointRestrictions, undefined);
    assert.deepEqual(spec.hosts, [ '127.0.0.1:7911' ]);
    assert.deepEqual([ spec.timeoutMs, spec.maxRequests ], [ 60_000, null ]);
  });

  it('names the members in the SERVICE clauses with SERVICE, without default sources, and gives the VoRD-aware engine the policies', () => {
    const spec = runSpec(offline, selection(), query('q1'), 'client-service', 'D-vord-full');
    assert.deepEqual(spec.sources, []);
    assert.ok(spec.query.includes('<http://localhost:3280/real/provided/sparql>'));
    assert.ok(spec.query.includes('<http://localhost:3281/real/provided/sparql>'));
    assert.doesNotMatch(spec.query, /urn:vord-bench/u);
    assert.deepEqual(spec.endpointRestrictions, {
      'http://localhost:3280/real/provided/sparql': 'http://localhost:3289/vord/real/proteins.ttl',
      'http://localhost:3281/real/provided/sparql': [],
      'http://localhost:3282/real/provided/sparql': 'http://localhost:3289/vord/real/names.ttl',
    });
    assert.equal(spec.hosts.length, 3);
    assert.equal(spec.maxRequests, 2_000);
  });

  it('gives every member as a source without SERVICE, with no time limit', () => {
    const spec = runSpec(offline, selection(), query('q1'), 'client-no-service', 'B-backoff');
    assert.deepEqual(spec.sources, [ 3280, 3281, 3282 ].map(port => `http://localhost:${port}/real/sparql`));
    assert.deepEqual([ spec.timeoutMs, spec.maxRequests ], [ null, 5_000 ]);
  });

  it('gives queries that are slow endpoint-side a longer time limit', () => {
    const slow = query('slow', { expected: { outcome: 'ok', resultCount: 1, durationSeconds: 100 }});
    assert.equal(timeoutFor(offline, slow, 'endpoint-side'), 120_000);
    assert.equal(timeoutFor(offline, query('fast'), 'endpoint-side'), 60_000);
    assert.equal(timeoutFor(offline, slow, 'client-no-service'), null);
  });

  it('builds the URL of a member', () => {
    assert.equal(memberUrl(offline, 'names', 'real', 'provided'), 'http://localhost:3282/real/provided/sparql');
    assert.throws(() => memberUrl(offline, 'nobody', 'real'), /Unknown member/u);
  });

  it('starts every block with the endpoint-side baseline run, which gives the reference', () => {
    const blocks = buildBlocks(offline, selection());
    assert.equal(blocks.length, 3);
    for (const block of blocks) {
      assert.equal(block.referenceRun.runId, `${block.query.slug}__endpoint-side__B-backoff`);
      assert.equal(block.runs.length, 5);
    }
    // The order is seeded.
    assert.deepEqual(buildBlocks(offline, selection()).map(block => block.runs.map(run => run.runId)),
      blocks.map(block => block.runs.map(run => run.runId)));
  });

  it('needs a direct reference when the endpoint-side baseline run is not selected', () => {
    const blocks = buildBlocks(offline, selection({ setups: [ 'client-no-service' ], engines: [ 'D-vord-full' ]}));
    assert.ok(blocks.every(block => block.referenceRun === undefined && block.runs.length === 1));
    assert.ok(buildBlocks(offline, selection({ referencesOnly: true })).every(block => !block.referenceRun && block.runs.length === 0));
  });

  it('keeps per-host cool-downs between runs', () => {
    let now = 0;
    const cooldowns = new Cooldowns({ defaultMs: 100, hosts: { slow: 1_000 }}, () => now);
    assert.equal(cooldowns.delayFor([ 'slow', 'fast' ]), 0);
    cooldowns.used([ 'slow', 'fast' ]);
    now = 50;
    assert.equal(cooldowns.delayFor([ 'fast' ]), 50);
    assert.equal(cooldowns.delayFor([ 'slow', 'fast' ]), 950);
    now = 2_000;
    assert.equal(cooldowns.delayFor([ 'slow' ]), 0);
  });
});

describe('judging runs', () => {
  const reference = { rows: 3, hash: 'h' };
  const judge = (result, options = {}) => judgeRun(result, { reference, query: query('q'), setup: 'client-service', ...options });
  it('compares a finished run with the reference', () => {
    assert.equal(judge({ status: 'ok', results: 3, matched: 3, answersHash: 'h' }), 'complete');
    assert.equal(judge({ status: 'ok', results: 2, matched: 2, answersHash: 'x' }), 'partial');
    assert.equal(judge({ status: 'ok', results: 4, matched: 3, answersHash: 'x' }), 'wrong');
    assert.equal(judge({ status: 'ok', results: 4, matched: 3, answersHash: 'x' }, { setup: 'client-no-service' }), 'differs');
    assert.equal(judge({ status: 'ok', results: 3, matched: 1, answersHash: 'x' },
      { query: query('q', { limit: { top: null, nondeterministic: true }}) }), 'complete-by-count');
    assert.equal(judge({ status: 'ok', results: 7 }, { reference: undefined }), 'answered');
    assert.equal(judge({ status: 'ok', results: 3 }, { reference: undefined, isReference: true }), 'complete');
  });

  it('classifies runs that did not finish', () => {
    assert.equal(judge({ status: 'error', refusals: { uniprot: { 429: 6 }}}), 'upstream');
    assert.equal(judge({ status: 'error', refusals: {}}), 'error');
    assert.equal(judge({ status: 'crashed' }), 'error');
    for (const status of [ 'timeout', 'stalled', 'capped', 'skipped' ]) {
      assert.equal(judge({ status }), status);
    }
    assert.equal(judge({ status: 'crashed', outOfMemory: true }), 'out-of-memory');
    assert.equal(judge({ status: 'error', server: { safety: 2 }}), 'safety');
  });

  it('checks references against the catalogue', () => {
    const expectation = expected => query('q', { expected });
    assert.equal(catalogueCheck(expectation({ outcome: 'ok', resultCount: 3 }), { rows: 3 }), 'same count');
    assert.equal(catalogueCheck(expectation({ outcome: 'ok', resultCount: 3 }), { rows: 4 }), 'different count');
    assert.equal(catalogueCheck(expectation({ outcome: 'fails', resultCount: null }), undefined), 'still fails');
    assert.equal(catalogueCheck(expectation({ outcome: 'fails', resultCount: null }), { rows: 2 }), 'answered now');
    assert.equal(catalogueCheck(expectation({ outcome: 'ok', resultCount: 3 }), undefined), 'failure');
  });

  it('attributes refusals to members', () => {
    const result = { requests: { byHostStatus: { 'localhost:3280': { 200: 4, 429: 2 }, 'localhost:3283': { 502: 1 }}}};
    assert.deepEqual(refusalsByMember(result, offline), { proteins: { 429: 2 }, dead: { 502: 1 }});
  });
});

describe('selecting a campaign', { skip: existsSync(join(ROOT, 'suites/realworld-offline/catalogue.lock.json')) ? false : 'the offline catalogue is not imported' }, () => {
  it('selects set-ups, engines and queries', () => {
    const all = selectCampaign({}, offline);
    assert.equal(all.queries.length, 5);
    assert.deepEqual(all.setups, SETUPS);
    assert.deepEqual([ ...all.vordEngines ], [ 'D-vord-full' ]);
    assert.equal(all.profile.id, 'real');
    const part = selectCampaign({ setups: 'client-no-service', engines: 'D-vord-full', sets: 'core' }, offline);
    assert.deepEqual([ part.setups, part.engines, part.queries.length ], [[ 'client-no-service' ], [ 'D-vord-full' ], 3 ]);
    assert.deepEqual(selectCampaign({ queries: 'core-join,empty' }, offline).queries.map(found => found.id), [ 'core-join', 'empty' ]);
    assert.throws(() => selectCampaign({ setups: 'nowhere' }, offline), /Unknown set-up/u);
    assert.throws(() => selectCampaign({ engines: 'Z-engine' }, offline), /Unknown engine/u);
  });
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadProxyConfig, memberPath, normalizeConfig } from '../proxy/lib/config.mjs';
import { describedRestrictions, loadProfiles, restrictionsFor } from '../proxy/lib/profiles.mjs';
import { SafetyLayer } from '../proxy/lib/safety.mjs';
import {
  decodableAcceptEncoding, forwardedRequestHeaders, forwardedResponseHeaders, passThroughRequest, rewriteEndpointIris, startProxy,
} from '../proxy/vord-proxy.mjs';

const RESULTS = JSON.stringify({ head: { vars: [ 'o' ]}, results: { bindings: [ 1, 2, 3 ].map(i => ({ o: { type: 'literal', value: String(i) }})) }});

/**
 * A fake live endpoint that records every request as it arrives.
 * - /query: a service description without a query; results with extra headers; "STATUS429" gets 429 with Retry-After.
 * - /refuse-post: refuses POST with 403, as Bgee does; answers GET.
 */
function createLiveUpstream() {
  const received = [];
  const server = createServer(async(req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const url = new URL(req.url, 'http://upstream');
    received.push({ method: req.method, path: url.pathname, params: Object.fromEntries(url.searchParams), headers: req.headers, body });
    if (url.pathname === '/refuse-post' && req.method === 'POST') {
      res.writeHead(403, { 'content-type': 'text/html' });
      return res.end('<html>Forbidden</html>');
    }
    const query = url.searchParams.get('query') ?? new URLSearchParams(body).get('query') ??
      (req.headers['content-type']?.includes('application/sparql-query') ? body : undefined);
    if (!query) {
      // Like most live endpoints, the description names the endpoint's own URL.
      res.writeHead(200, { 'content-type': 'text/turtle', 'x-upstream': 'sd' });
      return res.end(`<urn:live> a <http://www.w3.org/ns/sparql-service-description#Service> ;\n  <http://www.w3.org/ns/sparql-service-description#endpoint> <http://${req.headers.host}${url.pathname}> .\n`);
    }
    if (query.includes('STATUS429')) {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '7' });
      return res.end('slow down');
    }
    res.writeHead(200, { 'content-type': 'application/sparql-results+json', 'x-sparql-maxrows': '1000', 'x-custom': 'yes' });
    res.end(RESULTS);
  });
  return { server, received };
}

const PROFILES = new Map([
  [ 'real', { id: 'real', describeUpstreamPolicy: true, restrictions: []}],
]);
const RATE_POLICY = {
  source: 'test',
  restrictions: [{
    id: 'rate', type: 'RateRestriction', metric: 'requestsPerWindow', maxValue: 1, windowDuration: 'PT10S',
    enforcement: 'RejectRequest', hardRestriction: true, returnsStatusCode: 429,
  }],
};

describe('pass-through upstreams (live endpoints)', () => {
  let upstream;
  let upstreamBase;
  // A second endpoint on its own host, so that its safety limits are its own.
  let guarded;
  let guardedBase;
  let proxy;
  let entries;
  // Pass-through members keep their endpoint's path.
  const url = (member, mode = '') => `http://127.0.0.1:${proxy.ports[member]}/real/${mode}${member === 'live' ? 'query' : 'refuse-post'}`;
  const admin = path => `http://127.0.0.1:${proxy.ports.admin}${path}`;

  before(async() => {
    upstream = createLiveUpstream();
    upstream.server.listen(0, '127.0.0.1');
    await once(upstream.server, 'listening');
    upstreamBase = `http://127.0.0.1:${upstream.server.address().port}`;
    guarded = createLiveUpstream();
    guarded.server.listen(0, '127.0.0.1');
    await once(guarded.server, 'listening');
    guardedBase = `http://127.0.0.1:${guarded.server.address().port}`;
    entries = [];
    proxy = await startProxy({
      config: {
        adminPort: 0,
        requireSafety: true,
        upstreams: {
          live: { url: `${upstreamBase}/query`, passThrough: true, policy: RATE_POLICY, safety: { concurrency: 8 }},
          strict: { url: `${upstreamBase}/refuse-post`, passThrough: true, methodFallback: { status: 403 }, safety: { concurrency: 8 }},
          guarded: {
            url: `${guardedBase}/refuse-post`, passThrough: true, methodFallback: { status: 403 },
            safety: { concurrency: 8, budget: 7, breaker: { statuses: [ 403 ], threshold: 2, windowDuration: 'PT1M' }},
          },
        },
        endpoints: { live: { port: 0, upstream: 'live' }, strict: { port: 0, upstream: 'strict' }, guarded: { port: 0, upstream: 'guarded' }},
      },
      profiles: PROFILES,
      host: '127.0.0.1',
      log: entry => entries.push(entry),
    });
  });

  after(async() => {
    await proxy.close();
    for (const server of [ upstream.server, guarded.server ]) {
      server.closeAllConnections();
      server.close();
    }
  });

  const last = () => upstream.received.at(-1);

  it('forwards a GET unchanged, without the run header, and passes the response back unchanged', async() => {
    const response = await fetch(`${url('live')}?query=${encodeURIComponent('SELECT * WHERE { ?s ?p ?o }')}`, {
      headers: { 'user-agent': 'test-engine/1.0 (+https://example.org)', accept: 'application/sparql-results+json', 'x-client': '1', 'x-vord-bench-run': 'run-1' },
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), RESULTS);
    assert.equal(response.headers.get('x-sparql-maxrows'), '1000');
    assert.equal(response.headers.get('x-custom'), 'yes');
    const request = last();
    assert.equal(request.method, 'GET');
    assert.equal(request.params.query, 'SELECT * WHERE { ?s ?p ?o }');
    assert.equal(request.headers['user-agent'], 'test-engine/1.0 (+https://example.org)');
    assert.equal(request.headers['x-client'], '1');
    assert.equal(request.headers['x-vord-bench-run'], undefined);
    const entry = entries.at(-1);
    assert.equal(entry.run, 'run-1');
    assert.equal(entry.rows, 3);
    assert.equal(entry.upstream.maxRows, '1000');
  });

  it('forwards POST bodies unchanged', async() => {
    await fetch(url('live'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'query=ASK%7B%7D&default-graph-uri=urn%3Ag' });
    assert.deepEqual({ method: last().method, body: last().body }, { method: 'POST', body: 'query=ASK%7B%7D&default-graph-uri=urn%3Ag' });
    await fetch(url('live'), { method: 'POST', headers: { 'content-type': 'application/sparql-query' }, body: 'ASK {}' });
    assert.deepEqual({ type: last().headers['content-type'], body: last().body }, { type: 'application/sparql-query', body: 'ASK {}' });
  });

  it('passes refusals back with their Retry-After', async() => {
    const response = await fetch(`${url('live')}?query=STATUS429`);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '7');
    assert.equal(await response.text(), 'slow down');
    assert.equal(entries.at(-1).reason, 'upstream');
  });

  it('passes the service description of the endpoint through, with the client\'s headers, and maps its URL to the member\'s', async() => {
    const response = await fetch(url('live', 'provided/'), { headers: { 'user-agent': 'test-engine/1.0', accept: 'text/turtle' }});
    assert.equal(response.headers.get('x-upstream'), 'sd');
    const text = await response.text();
    assert.match(text, /urn:live/u);
    // A client that follows sd:endpoint keeps querying through the proxy.
    assert.ok(text.includes(`#endpoint> <${url('live', 'provided/')}> .`), text);
    assert.ok(!text.includes(upstreamBase));
    assert.equal(last().headers['user-agent'], 'test-engine/1.0');
    assert.equal(entries.at(-1).sdRewritten, 1);
    assert.equal(entries.at(-1).bytesOut, Buffer.byteLength(text));
  });

  it('forwards a client\'s Accept-Encoding that fetch decodes, and passes the body back decoded', async() => {
    const response = await fetch(`${url('live')}?query=${encodeURIComponent('ASK {}')}`, { headers: { 'accept-encoding': 'br,gzip,deflate' }});
    assert.equal(last().headers['accept-encoding'], 'br,gzip,deflate');
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(await response.text(), RESULTS);
  });

  it('sends a POST that the endpoint refuses with 403 once more as a GET', async() => {
    const before = upstream.received.length;
    await fetch(`${admin('/reset?run=fallback')}`, { method: 'POST' });
    const response = await fetch(url('strict'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-vord-bench-run': 'fallback' },
      body: new URLSearchParams({ query: 'SELECT * WHERE { ?s ?p ?o }' }),
    });
    assert.equal(response.status, 200);
    const [ refused, retried ] = upstream.received.slice(before);
    assert.equal(refused.method, 'POST');
    assert.equal(retried.method, 'GET');
    assert.equal(retried.params.query, 'SELECT * WHERE { ?s ?p ?o }');
    assert.equal(retried.headers['content-type'], undefined);
    assert.deepEqual(entries.at(-1).upstream.methodFallback, { refused: 403, retriedAs: 'GET' });
    assert.equal((await (await fetch(admin('/stats?run=fallback'))).json()).methodFallbacks, 1);
  });

  it('counts the GET of a method fallback against the budget, and keeps the expected refusals from the breaker', async() => {
    const post = () => fetch(url('guarded'), {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ query: 'ASK {}' }),
    });
    const state = async() => (await (await fetch(admin('/safety'))).json()).hosts[new URL(guardedBase).host];
    // Three refused POSTs, beyond the breaker's threshold of 2: each is answered by its GET, and the breaker stays closed.
    for (let i = 0; i < 3; i++) {
      const response = await post();
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    assert.equal((await state()).used, 6);
    assert.equal((await state()).open, undefined);
    // The seventh request (a POST) is within the budget of 7, but its GET is not: refused, and never sent.
    const before = guarded.received.length;
    const refused = await post();
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('x-vord-proxy-safety'), 'budget');
    await refused.arrayBuffer();
    assert.deepEqual(guarded.received.slice(before).map(entry => entry.method), [ 'POST' ]);
    assert.equal(entries.at(-1).reason, 'safety-budget');
    assert.deepEqual(entries.at(-1).upstream.methodFallback, { refused: 403, retriedAs: 'GET' });
    assert.deepEqual((await state()).refused, { budget: 1 });
  });

  it('turns a SPARQL query body into a query parameter for the GET', () => {
    const request = passThroughRequest({ url: 'http://e.org/sparql' }, {
      method: 'POST', url: new URL('http://p/real/sparql?default-graph-uri=urn%3Ag'), headers: { 'content-type': 'application/sparql-query', host: 'p' }, body: Buffer.from('ASK {}'),
    }, 'x-run', 'GET');
    assert.equal(request.url, 'http://e.org/sparql?default-graph-uri=urn%3Ag&query=ASK%20%7B%7D');
    assert.equal(request.init.method, 'GET');
    assert.deepEqual(request.init.headers, {});
  });

  it('serves a pass-through member at its endpoint\'s path, or at its memberPath', async() => {
    assert.equal((await fetch(`http://127.0.0.1:${proxy.ports.live}/real/sparql`)).status, 404);
    assert.equal((await fetch(url('live'))).status, 200);
    const config = normalizeConfig({ adminPort: 1, upstreams: {
      a: { url: 'https://e.org/api/kg', passThrough: true },
      b: { url: 'https://e.org/query', passThrough: true, memberPath: '/sparql' },
      c: { url: 'https://e.org/x' },
    }, endpoints: { a: { port: 2, upstream: 'a' }, b: { port: 3, upstream: 'b' }, c: { port: 4, upstream: 'c' }}});
    assert.deepEqual([ 'a', 'b', 'c' ].map(name => config.members[name].upstream.memberPath), [ '/api/kg', '/sparql', '/sparql' ]);
    assert.equal(memberPath(config.members.a, 'real', 'provided'), '/real/provided/api/kg');
  });

  it('appends the client\'s query string as it was encoded', () => {
    const incoming = { method: 'GET', url: new URL('http://p/real/sparql?query=SELECT%20*%20WHERE%20%7B%20?s%20?p%20(1)%20%7D&x=a+b'), headers: {}};
    assert.equal(passThroughRequest({ url: 'https://e.org/sparql/' }, incoming, 'x-run').url,
      'https://e.org/sparql/?query=SELECT%20*%20WHERE%20%7B%20?s%20?p%20(1)%20%7D&x=a+b');
    assert.equal(passThroughRequest({ url: 'https://e.org/sparql?key=1' }, incoming, 'x-run').url,
      'https://e.org/sparql?key=1&query=SELECT%20*%20WHERE%20%7B%20?s%20?p%20(1)%20%7D&x=a+b');
    assert.equal(passThroughRequest({ url: 'https://e.org/sparql' }, { ...incoming, url: new URL('http://p/real/sparql') }, 'x-run').url, 'https://e.org/sparql');
    const form = { method: 'POST', url: new URL('http://p/real/sparql'), headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from('query=ASK+%7B%7D') };
    assert.equal(passThroughRequest({ url: 'https://e.org/sparql' }, form, 'x-run', 'GET').url, 'https://e.org/sparql?query=ASK+%7B%7D');
  });

  it('drops hop-by-hop headers and the run header', () => {
    assert.deepEqual(forwardedRequestHeaders({ host: 'h', connection: 'keep-alive', 'content-length': '3', 'accept-encoding': 'gzip', 'x-run': 'r', 'user-agent': 'u', from: 'a@b.org' }, 'x-run'),
      { 'accept-encoding': 'gzip', 'user-agent': 'u', from: 'a@b.org' });
  });

  it('forwards Accept-Encoding only if fetch decodes every coding it lists', () => {
    for (const value of [ 'gzip', 'br,gzip,deflate', 'gzip, deflate, br', 'gzip;q=1.0, identity;q=0.5', 'x-gzip' ]) {
      assert.equal(decodableAcceptEncoding(value), true, value);
    }
    for (const value of [ '*', 'zstd', 'gzip, zstd', 'compress', '' ]) {
      assert.equal(decodableAcceptEncoding(value), false, value);
    }
    assert.deepEqual(forwardedRequestHeaders({ 'accept-encoding': 'gzip, zstd', accept: 'x' }, 'x-run'), { accept: 'x' });
  });

  it('passes every Set-Cookie header back', () => {
    const headers = new Headers([[ 'set-cookie', 'a=1' ], [ 'set-cookie', 'b=2' ], [ 'link', '<a>' ], [ 'link', '<b>' ], [ 'content-encoding', 'gzip' ]]);
    assert.deepEqual(forwardedResponseHeaders(headers), { 'set-cookie': [ 'a=1', 'b=2' ], link: '<a>, <b>' });
  });

  it('describes the endpoint\'s policy as a VoRD file, but does not enforce it', async() => {
    const vord = await (await fetch(admin('/vord/real/live.ttl'))).text();
    assert.match(vord, /vord:RateRestriction/u);
    // The member's URL in the provided mode, which keeps the endpoint's path.
    assert.match(vord, /sd:endpoint <http:\/\/localhost:\d+\/real\/provided\/query>/u);
    assert.equal((await fetch(admin('/vord/real/strict.ttl'))).status, 404);
    await fetch(`${admin('/reset?run=policy')}`, { method: 'POST' });
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await fetch(`${url('live')}?query=${encodeURIComponent('ASK {}')}`, { headers: { 'x-vord-bench-run': 'policy' }})).status);
    }
    assert.deepEqual(statuses, [ 200, 200, 200 ]);
    // The requests over the policy's rate count as violations of the documented policy.
    assert.equal((await (await fetch(admin('/stats?run=policy'))).json()).policyViolations, 2);
  });
});

describe('policies and profiles of live endpoints', () => {
  it('reads policy files next to the configuration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vord-policy-'));
    mkdirSync(join(dir, 'policies'));
    writeFileSync(join(dir, 'policies', 'a.json'), JSON.stringify({ ...RATE_POLICY, observations: [ 'seen once' ]}));
    writeFileSync(join(dir, 'endpoints.json'), JSON.stringify({
      adminPort: 1,
      upstreams: { a: { url: 'http://e.org/sparql', passThrough: true, policyFile: 'policies/a.json' }},
      endpoints: { a: { port: 2, upstream: 'a' }},
    }));
    const config = normalizeConfig(loadProxyConfig(join(dir, 'endpoints.json')));
    assert.equal(config.members.a.upstream.policy.restrictions[0].id, 'rate');
    assert.deepEqual(config.members.a.upstream.policy.observations, [ 'seen once' ]);
    assert.equal(config.members.a.upstream.serviceDescription, 'passthrough');
  });

  it('needs no configured User-Agent for pass-through upstreams, and rejects what they cannot do', () => {
    const base = upstream => ({ adminPort: 1, requireSafety: true, upstreams: { a: upstream }, endpoints: { a: { port: 2, upstream: 'a' }}});
    assert.doesNotThrow(() => normalizeConfig(base({ url: 'http://e.org/sparql', passThrough: true, safety: { concurrency: 2 }})));
    assert.throws(() => normalizeConfig(base({ url: 'http://e.org/sparql', safety: { concurrency: 2 }})), /user-agent/u);
    assert.throws(() => normalizeConfig(base({ url: 'http://e.org/sparql', methodFallback: { status: 403 }})), /methodFallback/u);
    assert.throws(() => normalizeConfig({ ...base({ url: 'http://e.org/sparql', passThrough: true }), endpoints: { a: { port: 2, upstream: 'a', defaultGraph: 'urn:g' }}}), /default graph/u);
  });

  it('has the real profile, which emulates nothing and describes the upstream policies', () => {
    const real = loadProfiles(join(import.meta.dirname, '..', 'profiles')).get('real');
    assert.equal(real.describeUpstreamPolicy, true);
    assert.deepEqual(restrictionsFor(real, 'a'), []);
    const member = { upstream: { policy: RATE_POLICY }};
    assert.equal(describedRestrictions(real, 'a', member).length, 1);
    assert.deepEqual(describedRestrictions(real, 'a', { upstream: {}}), []);
  });

  it('renews a safety budget per window', async() => {
    let now = 0;
    const upstream = { host: 'e.org', safety: { budget: 2, budgetWindowMs: 1_000 }};
    const safety = new SafetyLayer([ upstream ], { clock: () => now });
    assert.equal((await safety.admit(upstream)).ok, true);
    assert.equal((await safety.admit(upstream)).ok, true);
    const refused = await safety.admit(upstream);
    assert.deepEqual([ refused.ok, refused.reason ], [ false, 'budget' ]);
    assert.equal(safety.status().hosts['e.org'].budgetExhausted, true);
    now = 1_000;
    assert.equal((await safety.admit(upstream)).ok, true);
    await sleep(0);
  });
});

describe('the endpoint IRIs of a service description, through the proxy', () => {
  const upstream = 'https://sparql.example.org/sparql/';
  const member = 'http://localhost:3200/real/sparql';
  const rewrite = text => rewriteEndpointIris(Buffer.from(text), upstream, member);

  it('maps the upstream\'s URL, its spellings, and its queries and fragments, to the member\'s URL', () => {
    const { body, rewritten } = rewrite([
      '<https://sparql.example.org/sparql/#service> a sd:Service ;',
      '  sd:endpoint <https://sparql.example.org/sparql/> , <https://sparql.example.org/sparql> , <http://sparql.example.org/sparql/> ;',
      '  sd:defaultDataset <https://sparql.example.org/sparql/?default-graph-uri=urn%3Ag> .',
    ].join('\n'));
    assert.equal(rewritten, 5);
    assert.equal(body.toString(), [
      `<${member}#service> a sd:Service ;`,
      `  sd:endpoint <${member}> , <${member}> , <${member}> ;`,
      `  sd:defaultDataset <${member}?default-graph-uri=urn%3Ag> .`,
    ].join('\n'));
  });

  it('keeps other IRIs, and prefix, base and namespace declarations', () => {
    for (const text of [
      '@prefix ep: <https://sparql.example.org/sparql/> .\nep:x a ep:Service .',
      'PREFIX ep: <https://sparql.example.org/sparql/>\nBASE <https://sparql.example.org/sparql/>',
      '@base <https://sparql.example.org/sparql/> .',
      '<rdf:RDF xmlns:ep="https://sparql.example.org/sparql/" xml:base="https://sparql.example.org/sparql/">',
      '{ "@context": { "@vocab": "https://sparql.example.org/sparql/" } }',
      '<https://sparql.example.org/sparql/data> <https://sparql.example.org/sparqlx> <https://other.org/sparql/> .',
      'see https://sparql.example.org/sparql/.',
    ]) {
      assert.deepEqual(rewrite(text), { body: Buffer.from(text), rewritten: 0 }, text);
    }
  });

  it('maps the URL in RDF/XML, JSON-LD and literals, and not after words that end in "base"', () => {
    assert.equal(rewrite('<sd:endpoint rdf:resource="https://sparql.example.org/sparql/"/>').body.toString(), `<sd:endpoint rdf:resource="${member}"/>`);
    assert.equal(rewrite('{ "sd:endpoint": { "@id": "https://sparql.example.org/sparql" } }').body.toString(), `{ "sd:endpoint": { "@id": "${member}" } }`);
    assert.equal(rewrite('[] sd:endpoint "https://sparql.example.org/sparql/" .').body.toString(), `[] sd:endpoint "${member}" .`);
    assert.equal(rewrite('ex:database <https://sparql.example.org/sparql/> .').rewritten, 1);
  });

  it('maps the aliases of an endpoint too', () => {
    const { body, rewritten } = rewriteEndpointIris(
      Buffer.from('_:s <http://www.w3.org/ns/sparql-service-description#endpoint> <http://query.example.org/bigdata/namespace/wdq/sparql> .'),
      [ 'https://query.example.org/sparql', 'https://query.example.org/bigdata/namespace/wdq/sparql' ], member,
    );
    assert.equal(rewritten, 1);
    assert.equal(body.toString(), `_:s <http://www.w3.org/ns/sparql-service-description#endpoint> <${member}> .`);
    assert.throws(() => normalizeConfig({ adminPort: 1, upstreams: { a: { url: 'http://e.org/sparql', endpointAliases: [ 'http://e.org/x' ]}},
      endpoints: { a: { port: 2, upstream: 'a' }}}), /endpointAliases/u);
    assert.deepEqual(normalizeConfig({ adminPort: 1, upstreams: { a: { url: 'http://e.org/sparql', passThrough: true, endpointAliases: [ 'http://e.org/x' ]}},
      endpoints: { a: { port: 2, upstream: 'a' }}}).members.a.upstream.endpointAliases, [ 'http://e.org/x' ]);
  });

  it('leaves binary bodies alone', () => {
    const body = Buffer.from('https://sparql.example.org/sparql/');
    assert.equal(rewriteEndpointIris(body, upstream, member, 'application/octet-stream').rewritten, 0);
  });
});

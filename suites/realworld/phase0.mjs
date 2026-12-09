#!/usr/bin/env node
/**
 * Phase 0 of the realworld suite (PLAN-REALWORLD.md §10): diagnose the live endpoints from this host, and check that
 * the proxy does what it should.
 *
 * 1. Local checks, which send nothing to a public endpoint. The suite's own proxy configuration runs with every
 *    upstream replaced by a local echo server that records what it receives:
 *    - the engines: baseline and VoRD-aware Comunica run a query through the proxy and directly; every request must
 *      go through the proxy, and the echo server must receive the same requests in both cases;
 *    - a client's requests (service description, GET and POST queries): the same method, URL, headers and body
 *      reach the upstream with and without the proxy, apart from the Host header and the run header;
 *    - the responses: the same status, headers and body reach the client (also gzipped, and errors with Retry-After);
 *    - the endpoint IRI in service descriptions: rewritten to the member's URL, so that the engine keeps querying
 *      through the proxy;
 *    - every member is a SPARQL endpoint: Comunica queries endpoints whose description is missing or empty through
 *      the proxy (it does not directly, when their URLs do not end in /sparql);
 *    - the method fallback: only Bgee's refused POST is sent once more as a GET;
 *    - Bgee's GET-only restriction: on a long query, baseline Comunica sends a POST (refused, and sent once more as a
 *      GET), and VoRD-aware Comunica, told by its VoRD file, sends GETs only;
 *    - the proxy's log and statistics: run, member, status, bytes and rows;
 *    - the safety backstop: concurrency, the kill switch, the breaker (403 and 5xx, not 429), the budgets, and Bgee's
 *      fallback GETs;
 *    - the VoRD files on the admin port, against the policy files;
 *    - the proxy listens on 127.0.0.1 only.
 * 2. Live requests (unless --local-only), one at a time, with the suite's cool-downs per host:
 *    A. the diagnosis: per member, one GET of the service description through the proxy, with the benchmark
 *       User-Agent and the headers that Comunica sends (19);
 *    B. the control: the same GET directly to the endpoint, without the proxy (19);
 *    C. the diagnosis: UniProt and Bgee once more through the proxy, with Comunica's own User-Agent (2);
 *    D. the proxy on queries: a constant query (VALUES, no data) as a POST to UniProt and Bgee through the proxy, and
 *       directly as the control (4; Bgee's refused POST adds its GET);
 *    E. the engines: baseline and VoRD-aware Comunica each run a light query (one triple, LIMIT 1) endpoint-side through
 *       the proxy, on the members where the proxy's fixes matter: UniProt (its description names itself), Wikidata
 *       (its description names Blazegraph's path), EMI (no description, a path without /sparql), IDSM's ChEBI endpoint
 *       (an empty description) and Bgee (its description refused). Every request must go through the proxy, and the
 *       query must be answered (10 runs, each a description and a query).
 *    The live checks compare every proxied exchange with its direct control, derive the URL that Comunica would send
 *    its queries to from each service description, and compare the proxy's log, statistics and safety state with the
 *    requests sent.
 *
 * Usage: node suites/realworld/phase0.mjs [--name <name>] [--local-only] [--dry-run] [--reanalyze <name>]
 *   --local-only  only the local checks
 *   --dry-run     list the live requests, and send nothing
 *   --reanalyze   analyze the saved live responses of results/<name> again (into its reanalysis/), sending nothing
 * Everything goes to results/<name>/ (default: phase0-<timestamp>); its README.md lists the files.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Cooldowns, loadContact, memberUrl, startManagedProxy, userAgentFor } from '../../harness/lib/campaign.mjs';
import { ROOT, fromRoot, loadEngineManifest } from '../../harness/lib/config.mjs';
import { collectEnvironment, gitState } from '../../harness/lib/environment.mjs';
import { loadSuite } from '../../harness/lib/suites.mjs';
import { DEFAULT_RUN_HEADER, loadProxyConfig } from '../../proxy/lib/config.mjs';
import { describedRestrictions, loadProfiles } from '../../proxy/lib/profiles.mjs';
import { rewriteEndpointIris, startProxy } from '../../proxy/vord-proxy.mjs';

const PROFILE = 'real';
const LIVE_RUN = 'phase0';
const LOCAL_RUN = 'phase0-local';
/** A constant query: it reads no data, and its answer is known (3 rows). */
const CONSTANT_QUERY = 'SELECT ?x WHERE { VALUES ?x { 1 2 3 } }';
const ENGINE_QUERY = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 2';
/** The query of the live engine round: one triple, so that every endpoint answers it at once. */
const LIVE_ENGINE_QUERY = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1';
/** The members of the live engine round, where the proxy's fixes matter. */
const ENGINE_MEMBERS = [ 'uniprot', 'wikidata', 'emi', 'idsm-chebi', 'bgee' ];
const SD = 'http://www.w3.org/ns/sparql-service-description#';
const VORD = 'https://w3id.org/vord#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
/** Headers that fetch sets itself, and hop-by-hop headers: not copied from a recorded request. */
const FETCH_OWN_HEADERS = new Set([ 'host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding',
  'accept-encoding', 'sec-fetch-mode' ]);
/** Response headers that legitimately differ between a direct and a proxied response. */
const RESPONSE_HOP = new Set([ 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding' ]);
/** Response headers whose values change from one response to the next. */
const RESPONSE_VOLATILE = new Set([ 'date', 'age', 'expires', 'last-modified', 'etag', 'cf-ray', 'x-request-id', 'request-id',
  'x-amz-cf-id', 'x-served-by', 'x-timer', 'x-cache', 'x-cache-hits', 'x-cache-status', 'x-varnish', 'server-timing', 'report-to', 'nel',
  'x-runtime', 'x-response-time', 'set-cookie', 'x-amzn-requestid', 'x-amzn-trace-id', 'cf-cache-status', 'x-envoy-upstream-service-time',
  'content-security-policy', 'fuseki-request-id', 'x-epo-forwarded' ]);
/** Response headers that a cache adds or drops when it serves a response from its store, such as Wikimedia's accept-ranges. */
const CACHE_ARTEFACT = new Set([ 'accept-ranges' ]);
/** A word that changes from one response to the next: a nonce, a timestamp or a signed token, as in Cloudflare's pages. */
const PER_RESPONSE_TOKEN = /^(?=\D*\d)[\w.+/-]{10,}$/u;
/** Response headers worth reporting: limits and signals. */
const NOTABLE_HEADER = /^(?:x-sparql-maxrows|retry-after|x-?ratelimit.*|ratelimit.*|x-rate-limit.*|server|via|x-powered-by|x-served-by|cf-ray|x-cache|access-control-allow-origin)$/u;

const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    'local-only': { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    reanalyze: { type: 'string' },
  },
});

const config = loadSuite('realworld');
const contact = loadContact(config);
if (!contact) {
  throw new Error(`No contact: copy ${config.contact.example} to ${config.contact.file} and fill it in`);
}
const benchmarkUserAgent = userAgentFor(contact);
const mask = value => typeof value === 'string' ? value.replaceAll(contact.email, '<contact email>') : value;
const maskJson = value => value === undefined ? undefined : JSON.parse(mask(JSON.stringify(value)));
const members = Object.keys(config.proxyConfig.members);
const upstreamOf = member => config.proxyConfig.members[member].upstream;
const proxyUrlOf = (member, description = 'advertised') => memberUrl(config, member, PROFILE, description);
/** The URLs of a member's endpoint that the proxy maps to the member: its URL and its aliases. */
const endpointUrlsOf = member => [ upstreamOf(member).url, ...upstreamOf(member).endpointAliases ?? [] ];
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const BASELINE = config.baselineEngine;
const VORD_ENGINE = 'D-vord-full';
const realProfile = loadProfiles(fromRoot('profiles')).get(PROFILE);
/** The provided restrictions of the VoRD-aware engine for a member URL, as the campaign gives them (runSpec). */
const providedFor = (member, url) => ({
  [url]: describedRestrictions(realProfile, member, config.proxyConfig.members[member]).length > 0 ?
    `${config.proxy.adminUrl}/vord/${PROFILE}/${member}.ttl` :
    [],
});

const name = values.reanalyze ?? values.name ?? `phase0-${new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)}`;
const outDir = fromRoot(join('results', name));
/** Where checks and the report go: the phase's directory, or its reanalysis/ subdirectory. */
const reportDir = values.reanalyze ? join(outDir, 'reanalysis') : outDir;
const checks = [];
let livePlan;

/**
 * Record a check. outcome: true (pass), false (fail) or 'warn' (inconclusive, or a finding to report).
 */
function check(part, id, outcome, title, detail) {
  const entry = { part, id, outcome: outcome === 'warn' ? 'warn' : outcome ? 'pass' : 'fail', title, detail: maskJson(detail) };
  checks.push(entry);
  appendFileSync(join(reportDir, 'checks.jsonl'), `${JSON.stringify(entry)}\n`);
  const text = detail === undefined ? '' : `: ${typeof detail === 'string' ? mask(detail) : JSON.stringify(entry.detail)}`;
  process.stdout.write(`${entry.outcome.toUpperCase().padEnd(4)} ${part}/${id} ${title}${text.slice(0, 400)}\n`);
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(maskJson(value), null, 2)}\n`);
}

function appendJsonl(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, `${JSON.stringify(maskJson(value))}\n`);
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers: requests, headers, service descriptions
// ---------------------------------------------------------------------------------------------------------------

/**
 * One request, as a client sends it with fetch (as Comunica does).
 */
async function clientRequest(url, { method = 'GET', headers = {}, body, timeoutMs = 60_000 } = {}) {
  const start = performance.now();
  try {
    const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      statusText: response.statusText,
      headers: [ ...response.headers ],
      body: buffer,
      bytes: buffer.length,
      sha256: sha256(buffer),
      ms: Math.round(performance.now() - start),
      finalUrl: response.url,
    };
  } catch (error) {
    return { error: error.cause?.code ?? error.name, message: error.cause?.message ?? error.message, ms: Math.round(performance.now() - start) };
  }
}

/** Header pairs (with repeated names) as a map from name to values. */
function headerMap(pairs) {
  const map = new Map();
  for (const [ key, value ] of pairs) {
    map.set(key, [ ...map.get(key) ?? [], value ]);
  }
  return map;
}

/**
 * The differences between two responses as clients get them, apart from the headers that may differ.
 * @param {{ status: number, headers: string[][], sha256: string }} direct
 * @param {{ status: number, headers: string[][], sha256: string }} proxied
 * @param {{ volatile?: boolean }} [options] Also ignore headers whose values change between responses.
 */
function responseDifferences(direct, proxied, { volatile = false } = {}) {
  const differences = [];
  if (direct.status !== proxied.status) {
    differences.push(`status ${direct.status} directly, ${proxied.status} through the proxy`);
  }
  const a = headerMap(direct.headers);
  const b = headerMap(proxied.headers);
  // If a cache served only one of the two from its store, the headers it adds or drops differ too.
  const oneFromCache = volatile && cacheHit(direct.headers) !== cacheHit(proxied.headers);
  for (const key of new Set([ ...a.keys(), ...b.keys() ])) {
    if (RESPONSE_HOP.has(key) || (oneFromCache && CACHE_ARTEFACT.has(key))) {
      continue;
    }
    if (!a.has(key) || !b.has(key)) {
      differences.push(`header ${key} only ${a.has(key) ? 'directly' : 'through the proxy'}`);
    } else if (!((volatile && RESPONSE_VOLATILE.has(key)) || key === 'date') && JSON.stringify(a.get(key)) !== JSON.stringify(b.get(key))) {
      differences.push(`header ${key}: ${JSON.stringify(a.get(key))} directly, ${JSON.stringify(b.get(key))} through the proxy`);
    }
  }
  if (direct.sha256 !== proxied.sha256) {
    differences.push(`body differs (${direct.bytes} bytes directly, ${proxied.bytes} through the proxy)`);
  }
  return differences;
}

/** Whether a cache served a response from its store, by its x-cache-status, cf-cache-status or x-cache header. */
function cacheHit(headerPairs) {
  const headers = headerMap(headerPairs ?? []);
  return [ 'x-cache-status', 'cf-cache-status', 'x-cache' ].some(key => /\bhit/iu.test(headers.get(key)?.join(',') ?? ''));
}

/**
 * How a proxied body compares with the body expected from the direct control.
 * @returns {Promise<string | undefined>} 'identical'; the same RDF graph (blank-node labels aside); the same words apart
 * from per-response tokens (nonces, timestamps, signed tokens); or undefined if they differ otherwise.
 */
async function bodyComparison(expected, actual, contentTypeValue, baseIRI) {
  if (sha256(expected) === sha256(actual)) {
    return 'identical';
  }
  // As RDF: in its own media type, or as RDF/XML if served as XML (as Bioregistry does). Not HTML, whose RDFa leaves out
  // most of a page.
  let type = (contentTypeValue ?? '').split(';')[0].trim().toLowerCase();
  if ([ 'application/xml', 'text/xml' ].includes(type) && expected.toString('utf8').slice(0, 4096).includes('<rdf:RDF')) {
    type = 'application/rdf+xml';
  }
  if (type && ![ 'text/html', 'application/xhtml+xml' ].includes(type)) {
    const [ a, b ] = await Promise.all([ parseRdf(expected, type, baseIRI), parseRdf(actual, type, baseIRI) ]);
    if (Array.isArray(a) && Array.isArray(b) && a.length > 0 && comunicaRequire('rdf-isomorphic').isomorphic(a, b)) {
      return `the same RDF graph (${a.length} triples), with other blank-node labels`;
    }
  }
  // Words at even positions, separators at odd ones: the separators must match, and every differing word must be a token.
  const words = body => body.toString('utf8').split(/([\s"'<>,;:=&()?]+)/u);
  const [ x, y ] = [ words(expected), words(actual) ];
  if (x.length !== y.length) {
    return undefined;
  }
  let tokens = 0;
  for (const [ index, word ] of x.entries()) {
    if (word !== y[index]) {
      if (index % 2 === 1 || !PER_RESPONSE_TOKEN.test(word) || !PER_RESPONSE_TOKEN.test(y[index])) {
        return undefined;
      }
      tokens++;
    }
  }
  return `identical apart from ${tokens} per-response token${tokens === 1 ? '' : 's'} (nonces, timestamps, signed tokens)`;
}

/**
 * The differences between two requests as an upstream receives them, apart from the Host header.
 */
function requestDifferences(direct, proxied) {
  const differences = [];
  for (const key of [ 'method', 'url', 'body' ]) {
    if (direct[key] !== proxied[key]) {
      differences.push(`${key}: ${JSON.stringify(direct[key]).slice(0, 200)} directly, ${JSON.stringify(proxied[key]).slice(0, 200)} through the proxy`);
    }
  }
  for (const key of new Set([ ...Object.keys(direct.headers), ...Object.keys(proxied.headers) ])) {
    if (key !== 'host' && JSON.stringify(direct.headers[key]) !== JSON.stringify(proxied.headers[key])) {
      differences.push(`header ${key}: ${JSON.stringify(direct.headers[key])} directly, ${JSON.stringify(proxied.headers[key])} through the proxy`);
    }
  }
  return differences;
}

/** A client's headers (an object or pairs) with the run header of the local checks. */
function withRunHeader(headers) {
  return Array.isArray(headers) ? [ ...headers, [ DEFAULT_RUN_HEADER, LOCAL_RUN ]] : { ...headers, [DEFAULT_RUN_HEADER]: LOCAL_RUN };
}

/** The headers of a recorded request that a client sets itself (for fetch). */
function clientHeadersOf(recorded) {
  return Object.fromEntries(Object.entries(recorded.headers).filter(([ key ]) => !FETCH_OWN_HEADERS.has(key) && key !== DEFAULT_RUN_HEADER));
}

const comunicaRequire = createRequire(join(config.comunicaDir, 'package.json'));

/**
 * Parse an RDF document with the parsers that Comunica uses.
 * @returns {Promise<object[] | undefined>} The quads, or undefined if the content type is not RDF or parsing fails.
 */
async function parseRdf(body, contentType, baseIRI) {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const { rdfParser } = comunicaRequire('rdf-parse');
  if (!type || !(await rdfParser.getContentTypes()).includes(type)) {
    return undefined;
  }
  try {
    const quads = [];
    const stream = rdfParser.parse(Readable.from([ body.toString('utf8') ]), { contentType: type, baseIRI });
    for await (const quad of stream) {
      quads.push(quad);
    }
    return quads;
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * The IRI as a client sees it through the proxy: the endpoint's URL (with or without its trailing slash, over http or
 * https), with any query or fragment, becomes the member's URL with the same query or fragment.
 */
function mapEndpointIri(iri, endpointUrls, memberUrlValue) {
  const key = value => value.replace(/^https?:\/\//u, '').replace(/\/$/u, '').toLowerCase();
  const match = /^([^?#]*)(.*)$/su.exec(iri);
  return [ endpointUrls ].flat().some(url => key(match[1]) === key(url)) ? `${memberUrlValue}${match[2]}` : iri;
}

const isLocalUrl = url => {
  try {
    const { hostname } = new URL(url);
    return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
};

/**
 * The URL that Comunica sends its queries to, after reading a service description fetched from url: the
 * sd:endpoint of a blank node, of the URL itself or of the default dataset, or else the URL
 * (ActorRdfMetadataExtractSparqlService and ActorQuerySourceIdentifyHypermediaSparql, with inferHttpsEndpoint).
 * @returns {{ queryUrl: string, sdEndpoint?: string, endpoints: string[] }}
 */
function comunicaQueryUrl(quads, url) {
  const accepted = new Set([ url ]);
  let defaultDataset;
  let sparqlService;
  const endpoints = [];
  for (const quad of quads ?? []) {
    if (quad.predicate.value === `${SD}endpoint`) {
      endpoints.push(quad.object.value);
    }
    if (quad.predicate.value === 'http://rdfs.org/ns/void#subset' && quad.object.value === url) {
      accepted.add(quad.subject.value);
    } else if (quad.subject.value === defaultDataset || quad.subject.termType === 'BlankNode' || accepted.has(quad.subject.value)) {
      if (quad.predicate.value === `${SD}endpoint`) {
        sparqlService = quad.object.termType === 'Literal' ? new URL(quad.object.value, url).href : quad.object.value;
        if (url.startsWith('https') && !quad.object.value.startsWith('https')) {
          sparqlService = sparqlService.replace(/^http:/u, 'https:');
        }
        if (isLocalUrl(sparqlService) && !isLocalUrl(url)) {
          sparqlService = url;
        }
      } else if (quad.predicate.value === `${SD}defaultDataset`) {
        defaultDataset = quad.object.value;
      }
    }
  }
  return { queryUrl: sparqlService || url, sdEndpoint: sparqlService, endpoints: [ ...new Set(endpoints) ] };
}

function notableHeaders(pairs) {
  return Object.fromEntries([ ...headerMap(pairs ?? []) ].filter(([ key ]) => NOTABLE_HEADER.test(key)).map(([ key, list ]) => [ key, list.join(', ') ]));
}

/** Whether a TCP connection to host:port succeeds. */
function canConnect(host, port, timeoutMs = 2_000) {
  return new Promise(resolveConnect => {
    const socket = connect({ host, port });
    const done = ok => {
      socket.destroy();
      resolveConnect(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Check that the proxy's ports accept connections on 127.0.0.1 only. */
async function checkListening(part, ports) {
  const external = Object.values(networkInterfaces()).flat()
    .filter(address => address && !address.internal && address.family === 'IPv4').map(address => address.address);
  const local = await Promise.all(ports.map(port => canConnect('127.0.0.1', port)));
  const open = [];
  for (const address of external) {
    for (const port of ports) {
      if (await canConnect(address, port, 1_000)) {
        open.push(`${address}:${port}`);
      }
    }
  }
  check(part, 'listen', local.every(Boolean) && open.length === 0 && external.length > 0,
    'the proxy accepts connections on 127.0.0.1 and on no other address',
    { ports: ports.length, localOk: local.filter(Boolean).length, externalAddresses: external, openExternally: open });
}

async function adminGet(path) {
  const response = await fetch(`${config.proxy.adminUrl}${path}`);
  return { status: response.status, body: await response.text() };
}

async function adminJson(path, method = 'GET') {
  const response = await fetch(`${config.proxy.adminUrl}${path}`, { method });
  return response.json();
}

// ---------------------------------------------------------------------------------------------------------------
// The local echo server
// ---------------------------------------------------------------------------------------------------------------

/**
 * A local server per member that records what it receives and answers as told. The members keep the paths of their
 * live endpoints, on separate ports (so that they are separate hosts for the safety layer).
 */
async function startEcho() {
  const echo = {
    log: [],
    inFlight: new Map(),
    maxInFlight: new Map(),
    servers: new Map(),
    respond: entry => sparqlAnswer(entry),
    url: member => `http://127.0.0.1:${echo.servers.get(member).address().port}${new URL(upstreamOf(member).url).pathname}`,
    received: (member, since = 0) => echo.log.slice(since).filter(entry => entry.member === member),
    close: () => Promise.all([ ...echo.servers.values() ].map(server => new Promise(resolveClose => {
      server.closeAllConnections();
      server.close(() => resolveClose());
    }))),
  };
  for (const member of members) {
    const server = createServer(async(req, res) => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const entry = { member, method: req.method, url: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks).toString('utf8') };
      echo.log.push(entry);
      echo.inFlight.set(member, (echo.inFlight.get(member) ?? 0) + 1);
      echo.maxInFlight.set(member, Math.max(echo.maxInFlight.get(member) ?? 0, echo.inFlight.get(member)));
      try {
        const answer = await echo.respond(entry);
        if (answer.delayMs) {
          await sleep(answer.delayMs);
        }
        let payload = Buffer.from(answer.body ?? '');
        const headers = { ...answer.headers };
        if (answer.gzip && /gzip/u.test(req.headers['accept-encoding'] ?? '')) {
          payload = gzipSync(payload);
          headers['content-encoding'] = 'gzip';
        }
        headers['content-length'] = String(payload.length);
        res.writeHead(answer.status, headers);
        res.end(payload);
      } finally {
        echo.inFlight.set(member, echo.inFlight.get(member) - 1);
      }
    });
    server.keepAliveTimeout = 5_000;
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    echo.servers.set(member, server);
  }
  return echo;

  /** A SPARQL endpoint's answers: a service description that names the endpoint (as most do), and results. */
  function sparqlAnswer(entry) {
    const query = queryOf(entry);
    if (!query) {
      return {
        status: 200,
        headers: { 'content-type': 'text/turtle' },
        body: [
          `@prefix sd: <${SD}> .`,
          `[] a sd:Service ; sd:endpoint <${echo.url(entry.member)}> ;`,
          '  sd:supportedLanguage sd:SPARQL11Query ;',
          '  sd:resultFormat <http://www.w3.org/ns/formats/SPARQL_Results_JSON> .',
          '',
        ].join('\n'),
      };
    }
    return sparqlResults(query, 2);
  }
}

function queryOf(entry) {
  const url = new URL(entry.url, 'http://echo');
  if (url.searchParams.has('query')) {
    return url.searchParams.get('query');
  }
  if ((entry.headers['content-type'] ?? '').includes('application/sparql-query')) {
    return entry.body;
  }
  return new URLSearchParams(entry.body).get('query') ?? undefined;
}

function sparqlResults(query, rows) {
  const json = value => ({ status: 200, headers: { 'content-type': 'application/sparql-results+json' }, body: JSON.stringify(value) });
  if (/\bASK\b/iu.test(query)) {
    return json({ head: {}, boolean: true });
  }
  if (/COUNT\s*\(/iu.test(query)) {
    const variable = /AS\s+\?(\w+)/iu.exec(query)?.[1] ?? 'count';
    return json({ head: { vars: [ variable ]}, results: { bindings: [{ [variable]: { type: 'literal', datatype: 'http://www.w3.org/2001/XMLSchema#integer', value: String(rows) }}]}});
  }
  const projection = /SELECT\s+(?:DISTINCT\s+|REDUCED\s+)?(.*?)\s*(?:WHERE\b|\{)/isu.exec(query)?.[1] ?? '*';
  let variables = [ ...new Set([ ...projection.matchAll(/\?(\w+)/gu) ].map(match => match[1])) ];
  if (variables.length === 0) {
    variables = [ 's', 'p', 'o' ];
  }
  const bindings = Array.from({ length: rows }, (_, i) => Object.fromEntries(variables.map(variable =>
    [ variable, { type: 'uri', value: `http://example.org/${variable}${i + 1}` }])));
  return json({ head: { vars: variables }, results: { bindings }});
}

// ---------------------------------------------------------------------------------------------------------------
// Engines
// ---------------------------------------------------------------------------------------------------------------

/**
 * Run a query with an engine of the campaign, in its own process, as the campaign does.
 */
async function runEngine(label, engineName, {
  sources, runHeader, userAgent, endpointRestrictions, mode = 'replace', query = ENGINE_QUERY,
  dir = join(outDir, 'local', 'engines', label), runId = `${LOCAL_RUN}-${label}`, timeoutMs = 60_000,
}) {
  const manifest = loadEngineManifest();
  const engine = manifest.engines[engineName];
  mkdirSync(dir, { recursive: true });
  const context = { ...engine.context, ...config.engineContext };
  if (endpointRestrictions) {
    Object.assign(context, { endpointRestrictions, endpointRestrictionsMode: mode, '@comunica/bus-http:client-contact': contact });
  }
  const job = {
    runId,
    runHeader,
    comunicaDir: config.comunicaDir,
    compiled: engine.compiled,
    config: engine.config,
    context,
    sources,
    query,
    timeoutMs,
    maxRequests: 50,
    // A description can take a minute (Wikidata's 20.8 MB), without any response in between.
    stallMs: Math.max(30_000, timeoutMs),
    userAgent,
    contactMarkers: userAgent ? [ contact.email, contact.url ] : [],
    outPath: join(dir, 'result.json'),
    tracePath: join(dir, 'trace.jsonl'),
    heapMb: 2_048,
  };
  const jobPath = join(dir, 'job.json');
  writeFileSync(jobPath, JSON.stringify(job, null, 2));
  const child = spawn(process.execPath, [ '--max-old-space-size=2048', join(ROOT, 'harness/run-query.mjs'), jobPath ], {
    cwd: ROOT,
    env: { ...process.env, NODE_PATH: join(config.comunicaDir, 'node_modules') },
    stdio: [ 'ignore', 'ignore', 'pipe' ],
  });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  await once(child, 'close');
  writeFileSync(join(dir, 'stderr.log'), mask(stderr));
  // The job file names the contact; it is kept masked.
  writeJson(jobPath, job);
  const result = existsSync(job.outPath) ? JSON.parse(readFileSync(job.outPath, 'utf8')) : { status: 'no-result', stderr: stderr.slice(-2_000) };
  const trace = existsSync(job.tracePath) ?
    readFileSync(job.tracePath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) :
    [];
  return { result, trace, job };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Local checks
// ---------------------------------------------------------------------------------------------------------------

async function localChecks() {
  const part = 'local';
  const echo = await startEcho();
  const raw = loadProxyConfig(fromRoot(config.proxy.endpointsFile));
  for (const member of members) {
    raw.upstreams[raw.endpoints[member].upstream].url = echo.url(member);
  }
  const profiles = loadProfiles(fromRoot('profiles'));
  // The proxy's log is kept in memory (and written to local/proxy-requests.jsonl), so that it is complete when read.
  const localLog = [];
  const proxy = await startProxy({ config: raw, profiles, host: '127.0.0.1', log: entry => {
    localLog.push(entry);
    appendJsonl(join(outDir, 'local', 'proxy-requests.jsonl'), entry);
  } });
  const proxyLog = () => localLog;
  const captured = {};
  try {
    await checkListening(part, Object.values(proxy.ports));
    const health = await adminJson('/health');
    check(part, 'health', Object.keys(health.endpoints).length === members.length && health.profiles.includes(PROFILE),
      'the proxy serves every member under the real profile', { members: Object.keys(health.endpoints).length, profiles: health.profiles.length });

    // The VoRD files on the admin port, against the policy files.
    const vord = {};
    for (const member of members) {
      const restrictions = describedRestrictions(profiles.get(PROFILE), member, config.proxyConfig.members[member]);
      const { status, body } = await adminGet(`/vord/${PROFILE}/${member}.ttl`);
      if (restrictions.length === 0) {
        vord[member] = status === 404 ? 'none, as expected' : `status ${status}, expected 404`;
        continue;
      }
      const quads = status === 200 ? await parseRdf(Buffer.from(body), 'text/turtle', `${config.proxy.adminUrl}/`) : undefined;
      const problems = [];
      if (!Array.isArray(quads)) {
        problems.push(`status ${status}, ${quads?.error ?? 'not parsed'}`);
      } else {
        const endpoints = quads.filter(quad => quad.predicate.value === `${SD}endpoint`).map(quad => quad.object.value);
        if (JSON.stringify(endpoints) !== JSON.stringify([ proxyUrlOf(member, 'provided') ])) {
          problems.push(`sd:endpoint ${JSON.stringify(endpoints)} instead of the member's URL`);
        }
        const described = quads.filter(quad => quad.predicate.value === `${VORD}hasRestriction`).map(quad => quad.object.value);
        if (described.length !== restrictions.length) {
          problems.push(`${described.length} restrictions described, ${restrictions.length} in the policy`);
        }
        for (const restriction of restrictions) {
          const node = `${proxyUrlOf(member, 'provided')}#${restriction.id}`;
          const types = quads.filter(quad => quad.subject.value === node && quad.predicate.value === RDF_TYPE).map(quad => quad.object.value);
          const maxValue = quads.find(quad => quad.subject.value === node && quad.predicate.value === `${VORD}maxValue`)?.object.value;
          if (!types.includes(`${VORD}${restriction.type}`)) {
            problems.push(`${restriction.id}: not a vord:${restriction.type}`);
          }
          if (restriction.maxValue !== undefined && Number(maxValue) !== restriction.maxValue) {
            problems.push(`${restriction.id}: maxValue ${maxValue}, policy ${restriction.maxValue}`);
          }
        }
      }
      vord[member] = problems.length === 0 ? `${restrictions.length} restriction(s), as in the policy` : problems.join('; ');
    }
    check(part, 'vord-files', Object.values(vord).every(text => /as in the policy|as expected/u.test(text)),
      'the admin port serves a VoRD file for exactly the members with a known policy, with its restrictions', vord);

    // The engines, directly and through the proxy.
    const member = 'uniprot';
    const runs = {};
    const engineRun = async(label, engineName, options) => {
      const since = echo.log.length;
      const logSince = proxyLog().length;
      const run = await runEngine(label, engineName, options);
      runs[label] = { ...run, received: echo.log.slice(since), logged: proxyLog().slice(logSince) };
      return runs[label];
    };
    const baseline = config.baselineEngine;
    const vordEngine = Object.entries(loadEngineManifest().engines).find(([ engine, definition ]) =>
      definition.providedRestrictions && config.engines?.includes?.(engine))?.[0] ?? 'D-vord-full';
    const direct = await engineRun('baseline-direct', baseline, { sources: [ echo.url(member) ], userAgent: benchmarkUserAgent });
    const own = await engineRun('baseline-direct-own-user-agent', baseline, { sources: [ echo.url(member) ] });
    const proxied = await engineRun('baseline-proxy', baseline, {
      sources: [ proxyUrlOf(member) ], runHeader: DEFAULT_RUN_HEADER, userAgent: benchmarkUserAgent,
    });
    const vordProxied = await engineRun('vord-proxy', vordEngine, {
      sources: [ proxyUrlOf(member, 'provided') ],
      runHeader: DEFAULT_RUN_HEADER,
      userAgent: benchmarkUserAgent,
      endpointRestrictions: { [proxyUrlOf(member, 'provided')]: `${config.proxy.adminUrl}/vord/${PROFILE}/${member}.ttl` },
    });
    const summary = run => ({
      status: run.result.status,
      results: run.result.results,
      requests: run.trace.map(request => `${request.method} ${request.host} ${request.kind} ${request.status}`),
    });
    check(part, 'engine-runs', [ direct, own, proxied, vordProxied ].every(run => run.result.results === 2),
      'both engines answer the query, directly and through the proxy (the echo server has a service description that names itself, as live endpoints do)',
      Object.fromEntries(Object.entries(runs).map(([ label, run ]) => [ label, summary(run) ])));
    const proxyHosts = new Set(members.map(name => new URL(proxyUrlOf(name)).host).concat(new URL(config.proxy.adminUrl).host));
    for (const [ label, run ] of [[ 'baseline-proxy', proxied ], [ 'vord-proxy', vordProxied ]]) {
      const bypassing = run.trace.filter(request => !proxyHosts.has(request.host));
      const unlogged = run.received.filter(entry => entry.headers[DEFAULT_RUN_HEADER] !== undefined);
      check(part, `no-bypass-${label}`, bypassing.length === 0 && unlogged.length === 0 && run.received.length > 0,
        `${label === 'vord-proxy' ? 'VoRD-aware' : 'baseline'} Comunica sends every request through the proxy`,
        { requestsToOtherHosts: bypassing.map(request => `${request.method} ${request.host} ${request.kind}`), upstreamRequestsWithoutProxy: unlogged.length,
          proxyLogged: run.logged.map(entry => `${entry.kind} ${entry.status}${entry.sdRewritten ? ` (sd:endpoint rewritten ${entry.sdRewritten}x)` : ''}`) });
    }
    const signature = entry => `${entry.method} ${entry.url}`;
    const pairs = direct.received.map(entry => [ entry, proxied.received.find(other => signature(other) === signature(entry) && !other.paired) ]);
    pairs.forEach(([ , other ]) => other && (other.paired = true));
    const engineDifferences = pairs.flatMap(([ entry, other ]) => other ? requestDifferences(entry, other).map(text => `${signature(entry)}: ${text}`) :
      [ `${signature(entry)}: not received through the proxy` ]);
    check(part, 'engine-requests', engineDifferences.length === 0 && direct.received.length === proxied.received.length && direct.received.length > 0,
      'the upstream receives the same requests from baseline Comunica with and without the proxy (apart from Host)',
      { direct: direct.received.map(signature), proxied: proxied.received.map(signature), differences: engineDifferences });
    const vordDifferences = proxied.received.flatMap(entry => {
      const other = vordProxied.received.find(candidate => signature(candidate) === signature(entry));
      return other ? requestDifferences(entry, other).map(text => `${signature(entry)}: ${text}`) : [ `${signature(entry)}: not sent by VoRD-aware Comunica` ];
    });
    check(part, 'engine-vord-requests', vordDifferences.length === 0 ? true : 'warn',
      'VoRD-aware Comunica sends the same requests as the baseline for this query (informative)', vordDifferences.map(text => text.replace(/directly/gu, 'baseline').replace(/through the proxy/gu, 'VoRD-aware')));
    check(part, 'engine-vord-file', vordProxied.trace.some(request => request.host === new URL(config.proxy.adminUrl).host && request.status === 200),
      'VoRD-aware Comunica reads its VoRD file from the admin port', vordProxied.trace.map(request => `${request.method} ${request.host} ${request.status}`));

    // Comunica when a service description is refused, as Bgee's Cloudflare check refuses GETs of the bare endpoint
    // URL (phase 0). Informative: it is Comunica's behaviour, not the proxy's.
    echo.respond = entry => queryOf(entry) ? sparqlResults(queryOf(entry), 2) :
      { status: 403, headers: { 'content-type': 'text/html' }, body: '<html><title>Just a moment...</title></html>' };
    const refusedRuns = {};
    for (const [ label, engineName, options ] of [
      [ 'baseline, the endpoint as a source', baseline, { sources: [ proxyUrlOf('bgee') ] }],
      [ 'baseline, the endpoint as a typed SPARQL source', baseline, { sources: [{ type: 'sparql', value: proxyUrlOf('bgee') }] }],
      [ 'baseline, a SERVICE clause and no sources', baseline, { sources: [], query: `SELECT ?s WHERE { SERVICE <${proxyUrlOf('bgee')}> { ?s ?p ?o } } LIMIT 2` }],
      [ 'VoRD-aware, mode provided-only', vordEngine, {
        sources: [ proxyUrlOf('bgee', 'provided') ], mode: 'provided-only',
        endpointRestrictions: { [proxyUrlOf('bgee', 'provided')]: `${config.proxy.adminUrl}/vord/${PROFILE}/bgee.ttl` },
      }],
    ]) {
      const run = await engineRun(`refused-sd-${Object.keys(refusedRuns).length + 1}`, engineName, { ...options, runHeader: DEFAULT_RUN_HEADER, userAgent: benchmarkUserAgent });
      refusedRuns[label] = { status: run.result.status, results: run.result.results, error: run.result.error?.split('\n')[0]?.slice(0, 160),
        requests: run.trace.map(request => `${request.method} ${request.host} ${request.kind} ${request.status}`) };
    }
    // An endpoint whose URL does not end in /sparql, and whose description is missing (404, as EMI's) or empty (as
    // IDSM's ChEBI endpoint's). Without a usable description, Comunica recognises a SPARQL endpoint only by a URL ending
    // in /sparql: directly, it does not query these. The suite assumes that every member is a SPARQL endpoint, so every
    // member's URL ends in /sparql, and through the proxy Comunica must query them.
    for (const [ target, description, answer ] of [
      [ 'emi', '404', { status: 404, headers: { 'content-type': 'text/plain', server: 'nginx' }, body: 'Not Found' }],
      [ 'idsm-chebi', 'empty', { status: 200, headers: { 'content-type': 'application/n-quads' }, body: '' }],
    ]) {
      echo.respond = entry => queryOf(entry) ? sparqlResults(queryOf(entry), 2) : answer;
      for (const [ via, sources ] of [[ 'directly', [ echo.url(target) ]], [ 'through the proxy', [ proxyUrlOf(target) ]]]) {
        const label = `baseline, ${target} (${new URL(sources[0]).pathname}, description ${description}), ${via}`;
        const run = await engineRun(`suffix-${target}-${via === 'directly' ? 'direct' : 'proxy'}`, baseline, {
          sources, userAgent: benchmarkUserAgent, ...via === 'directly' ? {} : { runHeader: DEFAULT_RUN_HEADER },
        });
        refusedRuns[label] = { status: run.result.status, results: run.result.results, error: run.result.error?.split('\n')[0]?.slice(0, 160),
          requests: run.trace.map(request => `${request.method} ${request.kind} ${request.status}`) };
      }
      const [ , proxied ] = Object.entries(refusedRuns).slice(-2).map(([ , run ]) => run);
      check(part, `engine-sparql-${target}`, proxied.results === 2 && proxied.requests.some(request => request.includes('query 200')),
        `Comunica queries ${target} as a SPARQL endpoint through the proxy, though its description is ${description === '404' ? 'missing' : 'empty'} (directly, it does not)`,
        Object.fromEntries(Object.entries(refusedRuns).slice(-2)));
    }
    // The same in the other set-ups: a SERVICE clause, and several members as sources (without SERVICE).
    echo.respond = entry => queryOf(entry) ? sparqlResults(queryOf(entry), 2) :
      entry.member === 'emi' ? { status: 404, headers: { 'content-type': 'text/plain' }, body: 'Not Found' } :
        { status: 200, headers: { 'content-type': 'application/n-quads' }, body: '' };
    const setupRuns = {};
    for (const [ label, options ] of [
      [ 'with SERVICE (emi), no sources', { sources: [], query: `SELECT ?s WHERE { SERVICE <${proxyUrlOf('emi')}> { ?s ?p ?o } } LIMIT 2` }],
      [ 'without SERVICE, emi and idsm-chebi as sources', { sources: [ proxyUrlOf('emi'), proxyUrlOf('idsm-chebi') ], query: 'SELECT ?s WHERE { ?s ?p ?o }' }],
    ]) {
      const since = echo.log.length;
      const run = await engineRun(`sparql-setup-${Object.keys(setupRuns).length + 1}`, baseline, { ...options, runHeader: DEFAULT_RUN_HEADER, userAgent: benchmarkUserAgent });
      const queried = [ ...new Set(echo.log.slice(since).filter(entry => queryOf(entry)).map(entry => entry.member)) ];
      setupRuns[label] = { status: run.result.status, results: run.result.results, queried, error: run.result.error?.split('\n')[0]?.slice(0, 160) };
    }
    check(part, 'engine-sparql-setups', setupRuns['with SERVICE (emi), no sources'].results === 2 &&
      setupRuns['with SERVICE (emi), no sources'].queried.join() === 'emi' &&
      setupRuns['without SERVICE, emi and idsm-chebi as sources'].results === 4 &&
      setupRuns['without SERVICE, emi and idsm-chebi as sources'].queried.sort().join() === 'emi,idsm-chebi',
      'Comunica queries those members as SPARQL endpoints with SERVICE and without SERVICE too', setupRuns);
    echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
    check(part, 'engine-sd-refused', 'warn', 'Comunica when the service description is refused with 403 (as Bgee refuses it): which runs still answer', refusedRuns);

    // Bgee accepts queries with GET only, and its policy says so (get-only). Comunica sends a query by POST if its GET
    // URL would be 600 characters or longer: baseline Comunica then sends it by POST, which Bgee refuses and the proxy's
    // method fallback sends once more as a GET; VoRD-aware Comunica, told by its VoRD file, sends it with GET.
    const challenge = { status: 403, headers: { 'content-type': 'text/html' }, body: '<html><title>Just a moment...</title></html>' };
    echo.respond = entry => entry.method === 'GET' && queryOf(entry) ? sparqlResults(queryOf(entry), 2) : challenge;
    const longQuery = `SELECT ?s WHERE { ?s <http://example.org/${'p'.repeat(600)}> ?o } LIMIT 2`;
    const methodRuns = {};
    for (const [ label, engineName, options ] of [
      [ 'baseline', baseline, { sources: [ proxyUrlOf('bgee') ] }],
      [ 'VoRD-aware', vordEngine, {
        sources: [ proxyUrlOf('bgee', 'provided') ],
        endpointRestrictions: { [proxyUrlOf('bgee', 'provided')]: `${config.proxy.adminUrl}/vord/${PROFILE}/bgee.ttl` },
      }],
    ]) {
      const run = await engineRun(`get-only-${label}`, engineName, { ...options, query: longQuery, runHeader: DEFAULT_RUN_HEADER, userAgent: benchmarkUserAgent });
      methodRuns[label] = {
        status: run.result.status,
        results: run.result.results,
        upstream: run.received.filter(entry => queryOf(entry)).map(entry => entry.method),
        fallbacks: run.logged.filter(entry => entry.upstream?.methodFallback).length,
        policyViolations: run.logged.flatMap(entry => entry.policy ?? []),
        error: run.result.error?.split('\n')[0]?.slice(0, 160),
      };
    }
    echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
    const { baseline: baselineMethods, 'VoRD-aware': vordMethods } = methodRuns;
    check(part, 'engine-get-only', baselineMethods.results === 2 && baselineMethods.upstream.includes('POST') && baselineMethods.fallbacks > 0 &&
      baselineMethods.policyViolations.includes('requestMethod') && vordMethods.results === 2 && vordMethods.upstream.length > 0 &&
      vordMethods.upstream.every(method => method === 'GET') && vordMethods.fallbacks === 0 && vordMethods.policyViolations.length === 0,
      'Bgee accepts queries with GET only: baseline Comunica sends a long query by POST (refused; the proxy sends it once more as a GET), VoRD-aware Comunica, told by its VoRD file, with GET',
      methodRuns);

    // What Comunica sends: the headers of its service description and query requests, and its own User-Agent.
    const sdRequest = direct.received.find(entry => !queryOf(entry));
    const queryRequest = direct.received.find(entry => queryOf(entry));
    captured.sdHeaders = sdRequest ? clientHeadersOf(sdRequest) : { accept: 'text/turtle' };
    captured.queryHeaders = queryRequest ? clientHeadersOf(queryRequest) : { accept: 'application/sparql-results+json' };
    captured.queryMethod = queryRequest?.method;
    captured.comunicaUserAgent = own.received.find(entry => entry.headers['user-agent'])?.headers['user-agent'];
    check(part, 'comunica-headers', Boolean(sdRequest && queryRequest && captured.comunicaUserAgent && !captured.comunicaUserAgent.includes(contact.email)),
      'the headers that Comunica sends are captured for the live requests', captured);

    // A client's requests: the upstream receives the same, with and without the proxy.
    const target = 'rhea';
    const sameRequest = async(id, title, request) => {
      const since = echo.log.length;
      await clientRequest(`${echo.url(target)}${request.search ?? ''}`, request);
      const directEntry = echo.log[since];
      await clientRequest(`${proxyUrlOf(target)}${request.search ?? ''}`, { ...request, headers: withRunHeader(request.headers) });
      const proxiedEntry = echo.log[since + 1];
      const differences = directEntry && proxiedEntry ? requestDifferences(directEntry, proxiedEntry) : [ 'not received' ];
      check(part, id, differences.length === 0 && echo.log.length === since + 2, title, differences.length > 0 ? differences : undefined);
    };
    const client = { ...captured.sdHeaders, 'user-agent': benchmarkUserAgent };
    const queryClient = { ...captured.queryHeaders, 'user-agent': benchmarkUserAgent };
    await sameRequest('request-sd', 'a GET of the service description reaches the upstream unchanged', { headers: client });
    await sameRequest('request-get', 'a GET query reaches the upstream unchanged', {
      headers: queryClient, search: `?${new URLSearchParams({ query: CONSTANT_QUERY })}`,
    });
    await sameRequest('request-post-form', 'a form-encoded POST query reaches the upstream unchanged', {
      method: 'POST', headers: { ...queryClient, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ query: CONSTANT_QUERY }).toString(),
    });
    await sameRequest('request-post-sparql', 'a POST query (application/sparql-query) reaches the upstream unchanged', {
      method: 'POST', headers: { ...queryClient, 'content-type': 'application/sparql-query' }, body: CONSTANT_QUERY,
    });
    await sameRequest('request-extra-headers', 'other client headers, repeated ones included, reach the upstream unchanged', {
      headers: [ ...Object.entries(client), [ 'x-client', 'one' ], [ 'x-client', 'two' ], [ 'authorization', 'Bearer test' ], [ 'from', 'test@example.org' ]],
    });
    check(part, 'run-header', echo.log.every(entry => entry.headers[DEFAULT_RUN_HEADER] === undefined),
      `the run header (${DEFAULT_RUN_HEADER}) never reaches an upstream through the proxy`);

    // The responses: the client gets the same, with and without the proxy.
    const sameResponse = async(id, title, answer, request = { headers: client }) => {
      echo.respond = () => answer;
      const directResponse = await clientRequest(`${echo.url(target)}${request.search ?? ''}`, request);
      const proxiedResponse = await clientRequest(`${proxyUrlOf(target)}${request.search ?? ''}`, { ...request, headers: withRunHeader(request.headers) });
      echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
      const differences = responseDifferences(directResponse, proxiedResponse);
      check(part, id, differences.length === 0, title, differences.length > 0 ? differences : { status: proxiedResponse.status, bytes: proxiedResponse.bytes });
      return { directResponse, proxiedResponse };
    };
    const query = { headers: queryClient, search: `?${new URLSearchParams({ query: CONSTANT_QUERY })}` };
    await sameResponse('response-headers', 'status, headers (repeated ones and Set-Cookie included) and body reach the client unchanged', {
      status: 200,
      headers: {
        'content-type': 'application/sparql-results+json; charset=utf-8',
        'x-sparql-maxrows': '10000',
        'cache-control': 'no-cache',
        server: 'echo/1.0',
        vary: 'Accept, Accept-Encoding',
        link: [ '<https://example.org/a>; rel="a"', '<https://example.org/b>; rel="b"' ],
        'set-cookie': [ 'a=1; Path=/', 'b=2; Path=/' ],
        'x-custom': 'yes',
      },
      body: sparqlResults(CONSTANT_QUERY, 3).body,
    }, query);
    const gzipped = await sameResponse('response-gzip', 'a gzipped body reaches the client decoded and unchanged', {
      status: 200, headers: { 'content-type': 'application/sparql-results+json' }, body: sparqlResults(CONSTANT_QUERY, 3).body, gzip: true,
    }, query);
    check(part, 'response-gzip-headers', headerMap(gzipped.directResponse.headers).get('content-encoding')?.[0] === 'gzip' &&
      !headerMap(gzipped.proxiedResponse.headers).has('content-encoding'),
      'the proxy decodes gzip and drops Content-Encoding (the client gets the same decoded body)');
    for (const [ status, headers, body ] of [
      [ 429, { 'content-type': 'text/plain', 'retry-after': '10' }, 'Too Many Requests' ],
      [ 403, { 'content-type': 'text/html' }, '<html><body>Forbidden</body></html>' ],
      [ 503, { 'content-type': 'text/plain', 'retry-after': '30' }, 'Too many concurrent queries' ],
      [ 524, { 'content-type': 'text/html' }, '<html>A timeout occurred</html>' ],
    ]) {
      await sameResponse(`response-${status}`, `a ${status} reaches the client unchanged`, { status, headers, body }, query);
    }
    await sameResponse('response-sd', 'a service description that does not name the endpoint reaches the client unchanged', {
      status: 200, headers: { 'content-type': 'text/turtle' }, body: `@prefix sd: <${SD}> .\n<https://elsewhere.example.org/sparql> a sd:Service .\n`,
    });

    // The endpoint IRI in service descriptions: rewritten to the URL that the client used.
    echo.respond = () => ({
      status: 200,
      headers: { 'content-type': 'text/turtle' },
      body: [
        `@prefix sd: <${SD}> .`,
        `@prefix ep: <${echo.url(target)}> .`,
        `<${echo.url(target)}> a sd:Service ; sd:endpoint <${echo.url(target)}> ;`,
        `  sd:defaultDataset <${echo.url(target)}#dataset> ;`,
        '  sd:feature ep:x .',
        `[] sd:endpoint <${echo.url(target).replace(/\/$/u, '')}/> , <${echo.url(target)}?default-graph-uri=x> ;`,
        '  sd:url "http://127.0.0.1:1/elsewhere" .',
        '',
      ].join('\n'),
    });
    const sdDirect = await clientRequest(echo.url(target), { headers: client });
    const sdProxied = await clientRequest(proxyUrlOf(target), { headers: client });
    echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
    const directQuads = await parseRdf(sdDirect.body, 'text/turtle', echo.url(target));
    const proxiedQuads = await parseRdf(sdProxied.body, 'text/turtle', proxyUrlOf(target));
    const mapIri = iri => mapEndpointIri(iri, [ echo.url(target) ], proxyUrlOf(target));
    const mapped = (directQuads ?? []).map(quad => [ quad.subject, quad.predicate, quad.object ].map(term =>
      term.termType === 'NamedNode' ? mapIri(term.value) : term.termType === 'BlankNode' ? '_' : term.value).join(' ')).sort();
    const got = (proxiedQuads ?? []).map(quad => [ quad.subject, quad.predicate, quad.object ].map(term =>
      term.termType === 'BlankNode' ? '_' : term.value).join(' ')).sort();
    check(part, 'sd-rewrite', JSON.stringify(mapped) === JSON.stringify(got) &&
      comunicaQueryUrl(proxiedQuads, proxyUrlOf(target)).queryUrl === mapIri(comunicaQueryUrl(directQuads, echo.url(target)).queryUrl),
      'the proxy maps the endpoint\'s IRIs in its service description to the member\'s URL (with their queries and fragments), and nothing else',
      { directQueryUrl: comunicaQueryUrl(directQuads, echo.url(target)).queryUrl, proxiedQueryUrl: comunicaQueryUrl(proxiedQuads, proxyUrlOf(target)).queryUrl,
        onlyDirect: mapped.filter(line => !got.includes(line)), onlyProxied: got.filter(line => !mapped.includes(line)) });

    // The method fallback: Bgee's refused POST is sent once more as a GET; no other member has one.
    const fallback = async(id, title, targetMember, answer, request, expected) => {
      echo.respond = answer;
      const since = echo.log.length;
      const response = await clientRequest(proxyUrlOf(targetMember), { ...request, headers: withRunHeader(request.headers) });
      echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
      const seen = echo.log.slice(since);
      const logged = proxyLog().at(-1);
      const problems = expected({ response, seen, logged });
      check(part, id, problems.length === 0, title, problems.length > 0 ? problems : {
        upstream: seen.map(entry => `${entry.method} ${entry.url.slice(0, 80)}`), client: response.status, logged: logged?.upstream?.methodFallback,
      });
    };
    const refusePost = entry => entry.method === 'POST' ?
      { status: 403, headers: { 'content-type': 'text/html' }, body: '<html>Forbidden</html>' } :
      sparqlResults(queryOf(entry), 3);
    const formPost = { method: 'POST', headers: { ...queryClient, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ query: CONSTANT_QUERY }).toString() };
    const sparqlPost = { method: 'POST', headers: { ...queryClient, 'content-type': 'application/sparql-query' }, body: CONSTANT_QUERY };
    const asGet = ({ response, seen, logged }) => {
      const problems = [];
      if (seen.length !== 2 || seen[0].method !== 'POST' || seen[1].method !== 'GET') {
        problems.push(`upstream received ${seen.map(entry => entry.method).join(', ')}`);
      } else {
        if (queryOf(seen[1]) !== CONSTANT_QUERY) {
          problems.push(`the GET carries ${JSON.stringify(queryOf(seen[1]))}`);
        }
        if (seen[1].headers['content-type'] !== undefined || seen[1].body !== '') {
          problems.push('the GET has a content type or body');
        }
        const differences = requestDifferences({ ...seen[0], method: 'GET', url: seen[1].url, body: '', headers: Object.fromEntries(Object.entries(seen[0].headers).filter(([ key ]) => key !== 'content-type' && key !== 'content-length')) }, seen[1]);
        if (differences.length > 0) {
          problems.push(...differences);
        }
      }
      if (response.status !== 200 || !response.body.toString().includes('"bindings"')) {
        problems.push(`the client got ${response.status}`);
      }
      if (logged?.upstream?.methodFallback?.refused !== 403 || logged?.rows !== 3) {
        problems.push(`logged ${JSON.stringify({ methodFallback: logged?.upstream?.methodFallback, rows: logged?.rows })}`);
      }
      return problems;
    };
    await fallback('fallback-form', 'Bgee: a form-encoded POST refused with 403 is sent once more as a GET, with the same query and headers', 'bgee', refusePost, formPost, asGet);
    await fallback('fallback-sparql-query', 'Bgee: an application/sparql-query POST refused with 403 is sent once more as a GET', 'bgee', refusePost, sparqlPost, asGet);
    await fallback('fallback-not-needed', 'Bgee: a POST that is answered is not sent again', 'bgee', entry => sparqlResults(queryOf(entry), 3), formPost,
      ({ response, seen, logged }) => [
        ...seen.length === 1 && seen[0].method === 'POST' ? [] : [ `upstream received ${seen.map(entry => entry.method).join(', ')}` ],
        ...response.status === 200 && !logged?.upstream?.methodFallback ? [] : [ `client ${response.status}, logged ${JSON.stringify(logged?.upstream?.methodFallback)}` ],
      ]);
    await fallback('fallback-once', 'Bgee: the GET is sent once; its refusal reaches the client', 'bgee',
      () => ({ status: 403, headers: { 'content-type': 'text/html' }, body: '<html>Forbidden</html>' }), formPost,
      ({ response, seen }) => [
        ...seen.length === 2 ? [] : [ `upstream received ${seen.length} requests` ],
        ...response.status === 403 ? [] : [ `client got ${response.status}` ],
      ]);
    const withoutFallback = members.filter(name => name !== 'bgee' && upstreamOf(name).methodFallback);
    await fallback('fallback-only-bgee', 'other members pass a refused POST back unchanged, without sending a GET', 'uniprot', refusePost, formPost,
      ({ response, seen }) => [
        ...seen.length === 1 ? [] : [ `upstream received ${seen.length} requests` ],
        ...response.status === 403 ? [] : [ `client got ${response.status}` ],
        ...withoutFallback.length === 0 ? [] : [ `members with a fallback besides Bgee: ${withoutFallback.join(', ')}` ],
      ]);

    // The proxy's log and statistics.
    const logged = proxyLog().filter(entry => entry.run === LOCAL_RUN);
    const stats = await adminJson(`/stats?run=${LOCAL_RUN}`);
    const logProblems = logged.filter(entry => entry.endpoint === undefined || entry.status === undefined || entry.ms === undefined ||
      (entry.kind === 'query' && entry.status === 200 && entry.rows === undefined) || entry.bytesOut === undefined);
    check(part, 'log', logged.length > 0 && logProblems.length === 0 &&
      stats.requests + stats.serviceDescriptions === logged.length && stats.methodFallbacks === logged.filter(entry => entry.upstream?.methodFallback).length,
      'every request is logged with its run, member, status, time, bytes and rows; the statistics agree with the log',
      { logged: logged.length, incomplete: logProblems.length, stats: { requests: stats.requests, serviceDescriptions: stats.serviceDescriptions, methodFallbacks: stats.methodFallbacks, byStatus: stats.byStatus } });

    // The safety backstop.
    const safety = await adminJson('/safety');
    const budgets = Object.fromEntries(members.map(name => [ new URL(echo.url(name)).host, upstreamOf(name).safety?.budget ]));
    check(part, 'safety-config', Object.entries(budgets).every(([ host, budget ]) => safety.hosts[host]?.budget === budget && safety.hosts[host]?.limited) &&
      !safety.killed && !Object.values(safety.hosts).some(host => host.open),
      'every member has its safety limits (budget per day), and nothing is stopped', Object.fromEntries(members.map(name => [ name, upstreamOf(name).safety?.budget ])));
    const concurrency = upstreamOf('orthodb').safety.concurrency;
    echo.respond = entry => ({ ...sparqlResults(queryOf(entry) ?? '', 1), delayMs: 400 });
    const burst = await Promise.all(Array.from({ length: concurrency + 8 }, () =>
      clientRequest(`${proxyUrlOf('orthodb')}${query.search}`, { headers: withRunHeader(queryClient) })));
    echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
    check(part, 'safety-concurrency', echo.maxInFlight.get('orthodb') === concurrency && burst.every(response => response.status === 200),
      `at most ${concurrency} requests are in flight per host; the others wait and are answered`,
      { sent: burst.length, maxInFlight: echo.maxInFlight.get('orthodb'), statuses: [ ...new Set(burst.map(response => response.status)) ] });
    await adminJson('/safety/kill', 'POST');
    let since = echo.log.length;
    const killed = await clientRequest(`${proxyUrlOf('oma')}${query.search}`, { headers: queryClient });
    const killedSeen = echo.log.length - since;
    await adminJson('/safety/resume', 'POST');
    since = echo.log.length;
    const resumed = await clientRequest(`${proxyUrlOf('oma')}${query.search}`, { headers: queryClient });
    check(part, 'safety-kill', killed.status === 503 && headerMap(killed.headers).has('x-vord-proxy-safety') && killedSeen === 0 &&
      resumed.status === 200 && echo.log.length === since + 1,
      'the kill switch refuses requests without reaching the upstream (503, X-Vord-Proxy-Safety); resume lets them through',
      { killed: killed.status, reason: headerMap(killed.headers ?? []).get('x-vord-proxy-safety'), reachedUpstream: killedSeen, resumed: resumed.status });
    const breaker = async(id, title, targetMember, status, shouldTrip) => {
      const { threshold } = upstreamOf(targetMember).safety.breaker;
      echo.respond = () => ({ status, headers: { 'content-type': 'text/plain', 'retry-after': '1' }, body: `status ${status}` });
      const sent = [];
      for (let i = 0; i < threshold + 5; i++) {
        sent.push((await clientRequest(`${proxyUrlOf(targetMember)}${query.search}`, { headers: queryClient })).status);
      }
      echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
      const host = new URL(echo.url(targetMember)).host;
      const state = (await adminJson('/safety')).hosts[host];
      const passed = sent.filter(code => code === status).length;
      const refused = sent.filter(code => code === 503 && status !== 503).length;
      const ok = shouldTrip ? Boolean(state.open) && passed === threshold && sent.at(-1) !== status : !state.open && passed === sent.length;
      check(part, id, ok, title, { sent: sent.length, passedThrough: passed, refusedBySafety: shouldTrip ? sent.length - passed : refused, open: Boolean(state.open) });
      await adminJson(`/safety/close?host=${encodeURIComponent(host)}`, 'POST');
    };
    await breaker('safety-breaker-403', 'a storm of 403s trips the breaker: the host is stopped after the threshold', 'string', 403, true);
    await breaker('safety-breaker-5xx', 'a storm of 5xx (502) trips the breaker', 'identifiers', 502, true);
    await breaker('safety-breaker-429', 'isolated or repeated 429s never trip the breaker (they are the endpoints\' normal signal)', 'mesh', 429, false);
    // Bgee's refused POSTs are expected: they never trip its breaker, and each fallback GET counts against its budget.
    {
      const { threshold } = upstreamOf('bgee').safety.breaker;
      const host = new URL(echo.url('bgee')).host;
      const usedBefore = (await adminJson('/safety')).hosts[host].used;
      echo.respond = refusePost;
      since = echo.log.length;
      const sent = [];
      for (let i = 0; i < threshold + 5; i++) {
        sent.push((await clientRequest(proxyUrlOf('bgee'), { ...formPost, headers: withRunHeader(formPost.headers) })).status);
      }
      echo.respond = entry => sparqlResults(queryOf(entry) ?? '', 2);
      const state = (await adminJson('/safety')).hosts[host];
      const counted = state.used - usedBefore;
      const reached = echo.log.length - since;
      check(part, 'safety-fallback', sent.every(code => code === 200) && !state.open && counted === 2 * sent.length && reached === 2 * sent.length,
        `Bgee: ${threshold + 5} POSTs refused with 403 within a minute do not trip its breaker (threshold ${threshold}), and each fallback GET counts against its budget`,
        { sent: sent.length, answered: sent.filter(code => code === 200).length, counted, reachedUpstream: reached, open: Boolean(state.open) });
    }
    writeJson(join(outDir, 'local', 'safety.json'), await adminJson('/safety'));
    writeJson(join(outDir, 'local', 'stats.json'), await adminJson(`/stats?run=${LOCAL_RUN}`));
  } finally {
    await proxy.close();
    await echo.close();
    for (const entry of echo.log) {
      appendJsonl(join(outDir, 'local', 'echo-received.jsonl'), entry);
    }
  }
  return captured;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Live requests
// ---------------------------------------------------------------------------------------------------------------

function buildLivePlan(captured) {
  const sdHeaders = captured.sdHeaders ?? { accept: 'text/turtle' };
  const queryHeaders = captured.queryHeaders ?? { accept: 'application/sparql-results+json' };
  const plan = [];
  const add = (round, member, via, request) => plan.push({ id: plan.length + 1, round, member, via, host: upstreamOf(member).host, ...request });
  for (const member of members) {
    add('A', member, 'proxy', { purpose: 'diagnosis: service description, benchmark User-Agent', userAgent: 'benchmark', method: 'GET', headers: sdHeaders });
  }
  for (const member of members) {
    add('B', member, 'direct', { purpose: 'control: the same request without the proxy', userAgent: 'benchmark', method: 'GET', headers: sdHeaders });
  }
  for (const member of [ 'uniprot', 'bgee' ]) {
    add('C', member, 'proxy', { purpose: 'diagnosis: service description, Comunica\'s own User-Agent', userAgent: 'comunica', method: 'GET', headers: sdHeaders });
  }
  const post = { method: 'POST', headers: { ...queryHeaders, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ query: CONSTANT_QUERY }).toString() };
  add('D', 'uniprot', 'proxy', { purpose: 'proxy on a query: POST, results counted', userAgent: 'benchmark', ...post });
  add('D', 'uniprot', 'direct', { purpose: 'control: the same POST without the proxy', userAgent: 'benchmark', ...post });
  add('D', 'bgee', 'proxy', { purpose: 'proxy on a query: POST, the method fallback if Bgee refuses it', userAgent: 'benchmark', ...post });
  add('D', 'bgee', 'direct', {
    purpose: 'control: the same query as a GET without the proxy', userAgent: 'benchmark', method: 'GET', headers: queryHeaders,
    search: `?${new URLSearchParams({ query: CONSTANT_QUERY })}`,
  });
  return plan;
}

async function liveRequests(captured) {
  const part = 'live';
  const plan = buildLivePlan(captured);
  const userAgents = { benchmark: benchmarkUserAgent, comunica: captured.comunicaUserAgent };
  const managed = await startManagedProxy(config, outDir);
  const results = [];
  try {
    const proxyPorts = members.map(member => config.proxyConfig.members[member].port).concat(Number(new URL(config.proxy.adminUrl).port));
    await checkListening(part, proxyPorts);
    await fetch(`${config.proxy.adminUrl}/reset?run=${LIVE_RUN}`, { method: 'POST' });
    const cooldowns = new Cooldowns(config.cooldowns);
    for (const request of plan) {
      await cooldowns.waitFor([ request.host ]);
      const url = `${request.via === 'proxy' ? proxyUrlOf(request.member) : upstreamOf(request.member).url}${request.search ?? ''}`;
      const headers = { ...request.headers, 'user-agent': userAgents[request.userAgent] };
      if (request.via === 'proxy') {
        headers[DEFAULT_RUN_HEADER] = LIVE_RUN;
      }
      const at = new Date().toISOString();
      const response = await clientRequest(url, { method: request.method, headers, body: request.body, timeoutMs: 90_000 });
      cooldowns.used([ request.host ]);
      const result = { ...request, url, at, headers, response };
      results.push(result);
      if (response.body) {
        mkdirSync(join(outDir, 'live', 'bodies'), { recursive: true });
        writeFileSync(join(outDir, 'live', 'bodies', `${request.id}.gz`), gzipSync(response.body));
      }
      appendJsonl(join(outDir, 'live', 'requests.jsonl'), {
        id: request.id, round: request.round, member: request.member, via: request.via, purpose: request.purpose, at,
        request: { method: request.method, url, headers, body: request.body },
        response: response.error ? response : { ...response, body: undefined, bodyFile: `live/bodies/${request.id}.gz` },
      });
      process.stdout.write(`     ${String(request.id).padStart(2)} ${request.round} ${request.via.padEnd(6)} ${request.member.padEnd(16)} ${request.method.padEnd(4)} ` +
        `${response.error ? `${response.error}` : response.status} ${response.ms} ms ${response.bytes ?? 0} B\n`);
      // At most one request per second overall.
      await sleep(1_000);
    }
    // E. The engines, endpoint-side, through the proxy.
    for (const member of ENGINE_MEMBERS) {
      for (const engineName of [ BASELINE, VORD_ENGINE ]) {
        const vord = engineName === VORD_ENGINE;
        const url = proxyUrlOf(member, vord ? 'provided' : 'advertised');
        await cooldowns.waitFor([ upstreamOf(member).host ]);
        const label = `${member}__${engineName}`;
        const run = await runEngine(label, engineName, {
          sources: [ url ], query: LIVE_ENGINE_QUERY, runHeader: DEFAULT_RUN_HEADER, userAgent: benchmarkUserAgent,
          endpointRestrictions: vord ? providedFor(member, url) : undefined,
          dir: join(outDir, 'live', 'engines', label), runId: `${LIVE_RUN}-engine-${label}`, timeoutMs: 180_000,
        });
        cooldowns.used([ upstreamOf(member).host ]);
        process.stdout.write(`      E ${engineName.padEnd(12)} ${member.padEnd(16)} ${run.result.status} ${run.result.results ?? ''} ` +
          `${run.result.timeMs ?? ''} ms ${run.trace.map(request => `${request.kind}:${request.status}`).join(' ')}\n`);
        await sleep(1_000);
      }
    }
    writeJson(join(outDir, 'proxy', 'stats.json'), await adminJson(`/stats?run=${LIVE_RUN}`));
    writeJson(join(outDir, 'proxy', 'safety.json'), await adminJson('/safety'));
    writeJson(join(outDir, 'proxy', 'health.json'), await adminJson('/health'));
  } finally {
    await managed.stop();
  }
  return liveAnalysis(part, results);
}

async function liveAnalysis(part, results) {
  const logged = readFileSync(join(outDir, 'proxy', 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const stats = JSON.parse(readFileSync(join(outDir, 'proxy', 'stats.json'), 'utf8'));
  const safety = JSON.parse(readFileSync(join(outDir, 'proxy', 'safety.json'), 'utf8'));
  const find = (round, member, via) => results.find(result => result.round === round && result.member === member && result.via === via);
  const proxied = results.filter(result => result.via === 'proxy');
  const rows = [];

  // The proxy's log against the requests sent (the engine runs have runs of their own).
  const clientLogged = logged.filter(entry => entry.run === LIVE_RUN);
  const logProblems = [];
  for (const [ i, result ] of proxied.entries()) {
    const entry = clientLogged[i];
    if (!entry || entry.endpoint !== result.member || entry.run !== LIVE_RUN) {
      logProblems.push(`${result.id}: logged ${JSON.stringify(entry && { endpoint: entry.endpoint, run: entry.run })}`);
      continue;
    }
    if (!result.response.error && (entry.status !== result.response.status || entry.bytesOut !== result.response.bytes)) {
      logProblems.push(`${result.id}: logged status ${entry.status} and ${entry.bytesOut} B, the client got ${result.response.status} and ${result.response.bytes} B`);
    }
    result.logged = entry;
  }
  check(part, 'log', clientLogged.length === proxied.length && logProblems.length === 0,
    'the proxy logged every proxied request once, with the run, member, status and bytes the client got', { logged: clientLogged.length, sent: proxied.length, problems: logProblems });
  const fallbacks = clientLogged.filter(entry => entry.upstream?.methodFallback).length;
  check(part, 'stats', stats.serviceDescriptions === proxied.filter(result => result.method === 'GET' && !result.search).length &&
    stats.requests === proxied.length - stats.serviceDescriptions && stats.safety === 0 && stats.safetyDelayed === 0 &&
    stats.policyViolations === 0 && stats.methodFallbacks === fallbacks,
    'the statistics agree with the log: no safety refusals or delays, no policy violations', stats);
  // Every request the proxy sent counts once against its host: the client's and the engines' (unless the safety layer
  // refused them), and the GET of a method fallback.
  const expectedUse = {};
  for (const entry of logged) {
    const sent = (entry.reason?.startsWith('safety-') ? 0 : 1) + (entry.upstream?.methodFallback ? 1 : 0);
    const host = upstreamOf(entry.endpoint).host;
    expectedUse[host] = (expectedUse[host] ?? 0) + sent;
  }
  const useProblems = Object.entries(expectedUse).filter(([ host, count ]) => safety.hosts[host]?.used !== count)
    .map(([ host, count ]) => `${host}: used ${safety.hosts[host]?.used}, sent ${count}`);
  check(part, 'safety', !safety.killed && !Object.values(safety.hosts).some(host => host.open) && useProblems.length === 0 &&
    Object.values(safety.hosts).every(host => Object.keys(host.refused ?? {}).length === 0),
    'the safety layer counted every request (the client\'s, the engines\' and the fallback GETs) against its host, stopped nothing and refused nothing', useProblems);

  // Per member: the diagnosis and the comparison with the direct control.
  for (const member of members) {
    const viaProxy = find('A', member, 'proxy');
    const direct = find('B', member, 'direct');
    const proxyResponse = viaProxy.response;
    // The member's URL as the request used it (a reanalysis may run after the member URLs changed).
    const memberAt = viaProxy.url ? `${new URL(viaProxy.url).origin}${new URL(viaProxy.url).pathname}` : proxyUrlOf(member);
    const directResponse = direct.response;
    const contentType = response => headerMap(response.headers ?? []).get('content-type')?.[0];
    const row = {
      member,
      endpoint: upstreamOf(member).url,
      proxy: proxyResponse.error ?? proxyResponse.status,
      direct: directResponse.error ?? directResponse.status,
      contentType: contentType(proxyResponse) ?? contentType(directResponse),
      bytes: proxyResponse.bytes,
      ms: { proxy: proxyResponse.ms, direct: directResponse.ms },
      notable: notableHeaders(directResponse.headers),
    };
    // What Comunica would do with the description: in the wild (directly), and through the proxy.
    const directQuads = directResponse.body ? await parseRdf(directResponse.body, contentType(directResponse), upstreamOf(member).url) : undefined;
    const proxiedQuads = proxyResponse.body ? await parseRdf(proxyResponse.body, contentType(proxyResponse), memberAt) : undefined;
    const wild = Array.isArray(directQuads) ? comunicaQueryUrl(directQuads, upstreamOf(member).url) : undefined;
    const throughProxy = Array.isArray(proxiedQuads) ? comunicaQueryUrl(proxiedQuads, memberAt) : undefined;
    // The direct description as the proxy would pass it on: covers the members whose proxied request failed.
    const predictedQuads = Array.isArray(directQuads) ?
      await parseRdf(rewriteEndpointIris(directResponse.body, endpointUrlsOf(member), memberAt, contentType(directResponse) ?? '').body,
        contentType(directResponse), memberAt) :
      undefined;
    const predicted = Array.isArray(predictedQuads) ? comunicaQueryUrl(predictedQuads, memberAt) : undefined;
    row.serviceDescription = Array.isArray(directQuads) ? `${directQuads.length} triples` : directQuads?.error ? `unparsable: ${directQuads.error.slice(0, 80)}` : 'none (not RDF)';
    row.sdEndpoints = wild?.endpoints;
    row.queryUrl = { wild: wild?.queryUrl ?? upstreamOf(member).url, proxy: throughProxy?.queryUrl, predicted: predicted?.queryUrl };
    row.sdRewritten = viaProxy.logged?.sdRewritten ?? 0;
    const ok = status => typeof status === 'number' && status >= 200 && status < 300;
    // The description request only: an endpoint can refuse it and still answer queries (as Bgee does).
    row.usable = ok(row.proxy) && ok(row.direct) ? (row.bytes > 0 ? 'answered' : 'answered, empty') :
      [ 401, 403 ].includes(row.direct) ? 'refused' :
        typeof row.direct !== 'number' || row.direct >= 500 ? 'failed' :
          `answered ${row.direct}`;
    rows.push(row);

    // The proxy must keep the engine on its member: through it, Comunica queries the member's URL.
    const memberOrigin = new URL(memberAt).origin;
    const expected = mapEndpointIri(row.queryUrl.wild, endpointUrlsOf(member), memberAt);
    const throughProxyUrls = [ row.queryUrl.proxy, row.queryUrl.predicted ].filter(Boolean);
    check(part, `query-url-${member}`, throughProxyUrls.every(url => new URL(url).origin === memberOrigin && url === expected) &&
      (row.queryUrl.wild === upstreamOf(member).url ? true : 'warn'),
      'through the proxy, Comunica sends its queries to the member (not past the proxy)', {
        wild: row.queryUrl.wild, proxy: row.queryUrl.proxy ?? '(no description through the proxy)', predicted: row.queryUrl.predicted,
        sdEndpoints: row.sdEndpoints, rewritten: row.sdRewritten,
        ...row.queryUrl.wild === upstreamOf(member).url ? {} : { note: 'in the wild, Comunica would send its queries to another URL than the one it was given; through the proxy, they go to the member' },
      });
    if (proxyResponse.error || directResponse.error) {
      check(part, `transparent-${member}`, proxyResponse.error === directResponse.error ? 'warn' : false,
        'the proxied service description equals the direct one', { proxy: proxyResponse.error ?? proxyResponse.status, direct: directResponse.error ?? directResponse.status });
      continue;
    }
    const differences = responseDifferences(directResponse, proxyResponse, { volatile: true })
      .filter(text => !text.startsWith('body differs'));
    // The body must equal the direct one, with the endpoint's IRIs mapped to the member if the proxy rewrote them: byte for
    // byte, as the same RDF graph, or apart from the tokens that a server puts in each response.
    const expectedBody = row.sdRewritten > 0 ?
      rewriteEndpointIris(directResponse.body, endpointUrlsOf(member), memberAt, row.contentType ?? '').body :
      directResponse.body;
    row.body = await bodyComparison(expectedBody, proxyResponse.body, row.contentType, memberAt);
    if (!row.body) {
      differences.push(`body differs${row.sdRewritten > 0 ? ' beyond the endpoint IRI' : ''} (${directResponse.bytes} B directly, ${proxyResponse.bytes} B through the proxy)`);
    }
    const cache = cacheHit(directResponse.headers) === cacheHit(proxyResponse.headers) ? {} :
      { cache: `only the ${cacheHit(directResponse.headers) ? 'direct' : 'proxied'} request was served from a cache` };
    // A different status is the endpoint's own if the proxy logged it as the endpoint's answer (not an error of its own).
    const endpointsOwn = viaProxy.logged?.upstream?.status === proxyResponse.status && !viaProxy.logged?.upstream?.error && !viaProxy.logged?.reason?.startsWith('safety-');
    check(part, `transparent-${member}`, differences.length === 0 ? true : row.proxy === row.direct || endpointsOwn ? 'warn' : false,
      'the client gets the same status, headers and body through the proxy as directly (volatile headers aside)',
      differences.length > 0 ?
        [ ...row.proxy === row.direct ? [] : [ `the endpoint itself answered the proxied request with ${row.proxy}${endpointsOwn ? '' : ' (?)'}` ], ...differences ] :
        { status: row.proxy, bytes: row.bytes, rewritten: row.sdRewritten, body: row.body, ...cache });
  }

  // The User-Agent diagnosis of UniProt and Bgee.
  const userAgentRows = [ 'uniprot', 'bgee' ].map(member => ({
    member,
    benchmark: find('A', member, 'proxy').response.error ?? find('A', member, 'proxy').response.status,
    comunica: find('C', member, 'proxy').response.error ?? find('C', member, 'proxy').response.status,
  }));
  check(part, 'user-agent', userAgentRows.every(row => row.benchmark === row.comunica) ? true : 'warn',
    'UniProt and Bgee answer the benchmark\'s User-Agent and Comunica\'s own alike (the 403s of June 2026)', userAgentRows);

  // The proxy on queries.
  const queries = {};
  for (const member of [ 'uniprot', 'bgee' ]) {
    const viaProxy = find('D', member, 'proxy');
    const direct = find('D', member, 'direct');
    const bindings = response => {
      try {
        return JSON.parse(response.body.toString('utf8')).results.bindings.map(binding => binding.x?.value).join(',');
      } catch {
        return undefined;
      }
    };
    queries[member] = {
      proxy: viaProxy.response.error ?? viaProxy.response.status,
      direct: direct.response.error ?? direct.response.status,
      rows: viaProxy.logged?.rows,
      methodFallback: viaProxy.logged?.upstream?.methodFallback,
      sameBody: viaProxy.response.sha256 === direct.response.sha256,
      sameBindings: bindings(viaProxy.response) !== undefined && bindings(viaProxy.response) === bindings(direct.response),
      notable: notableHeaders(viaProxy.response.headers),
    };
  }
  const uniprot = queries.uniprot;
  check(part, 'query-uniprot', uniprot.proxy === uniprot.direct && (uniprot.proxy !== 200 || (uniprot.rows === 3 && uniprot.sameBindings && !uniprot.methodFallback)),
    'UniProt: a POST query through the proxy gets the same answer as directly; the proxy counts its 3 rows and sends no fallback', uniprot);
  const bgee = queries.bgee;
  check(part, 'query-bgee', bgee.proxy === 200 && bgee.rows === 3 && bgee.sameBindings ? true : bgee.proxy === bgee.direct ? 'warn' : false,
    `Bgee: a POST query through the proxy gets the answer of the direct GET${bgee.methodFallback ? ' (Bgee refused the POST, and the proxy sent it once more as a GET)' : ' (Bgee accepted the POST)'}`, bgee);
  return { rows, userAgentRows, queries, stats, safety, engineRows: engineRoundAnalysis(part, logged) };
}

/**
 * Round E: the engine runs on live endpoints, from their directories and the proxy's log.
 */
function engineRoundAnalysis(part, logged) {
  const base = join(outDir, 'live', 'engines');
  if (!existsSync(base)) {
    return undefined;
  }
  const proxyHosts = new Set(members.map(member => new URL(proxyUrlOf(member)).host).concat(new URL(config.proxy.adminUrl).host));
  const rows = [];
  for (const label of readdirSync(base).sort()) {
    const dir = join(base, label);
    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
    const result = existsSync(join(dir, 'result.json')) ? JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) : { status: 'no-result' };
    const trace = existsSync(join(dir, 'trace.jsonl')) ?
      readFileSync(join(dir, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) :
      [];
    const [ member, engine ] = label.split('__');
    const entries = logged.filter(entry => entry.run === job.runId);
    const bypassing = trace.filter(request => !proxyHosts.has(request.host)).map(request => `${request.method} ${request.host} ${request.kind}`);
    // Errors that the proxy made itself, as opposed to the endpoint's answers that it passed on.
    const proxyErrors = entries.filter(entry => entry.reason?.startsWith('safety-') || entry.upstream?.error);
    const row = {
      member, engine, status: result.status, results: result.results, timeMs: result.timeMs,
      error: result.error?.split('\n')[0]?.slice(0, 200),
      requests: trace.map(request => `${request.method} ${request.host} ${request.kind} ${request.status}`),
      proxy: entries.map(entry => `${entry.kind} ${entry.status}${entry.sdRewritten ? ` (endpoint IRI rewritten ${entry.sdRewritten}×)` : ''}` +
        `${entry.upstream?.methodFallback ? ' (POST sent once more as GET)' : ''}${entry.upstream?.error ? ` (${entry.upstream.error})` : ''}`),
      bypassing,
    };
    rows.push(row);
    const answered = result.results === 1 && entries.some(entry => entry.kind === 'query' && entry.status === 200);
    check(part, `engine-${member}-${engine === BASELINE ? 'baseline' : 'vord'}`,
      bypassing.length > 0 || proxyErrors.length > 0 ? false : answered ? true : 'warn',
      `${engine === BASELINE ? 'baseline' : 'VoRD-aware'} Comunica, endpoint-side on ${member}: every request goes through the proxy, and the query is answered`, row);
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------

const README = `# Phase 0 of the realworld suite

The diagnosis of the live endpoints from this host, and the check of the proxy (PLAN-REALWORLD.md §10, step 0;
the script is suites/realworld/phase0.mjs). The contact's email address is masked in every file.

| Path | Contents |
|---|---|
| \`report.md\` | The findings: every check, the endpoints, the User-Agent diagnosis and the proxy on queries |
| \`phase0.json\` | What ran: the mode, the identification, the captured Comunica headers, the live request plan, the versions |
| \`environment.jsonl\` | The machine at the start and the end |
| \`checks.jsonl\` | One line per check: part (local or live), id, outcome (pass, fail or warn), title and detail |
| \`local/\` | The local checks: what the echo server received (\`echo-received.jsonl\`), the proxy's log, its safety state and statistics, and the engine runs (\`engines/<run>/\`: job, result, trace, stderr) |
| \`live/requests.jsonl\` | Every live request: round, member, through the proxy or direct, the request, and the response (status, headers, bytes, SHA-256, time) |
| \`live/bodies/<id>.gz\` | The body of every live response |
| \`proxy/\` | The proxy of the live part: its log of every request (\`requests.jsonl\`), its output, statistics, safety state and health |
`;

function writeReport(summary) {
  const lines = [ `# Phase 0: ${name}`, '' ];
  const counts = { pass: 0, fail: 0, warn: 0 };
  for (const entry of checks) {
    counts[entry.outcome]++;
  }
  const mode = values.reanalyze ? 'a reanalysis of the saved live responses (nothing sent)' : values['local-only'] ? 'local only (nothing sent to a public endpoint)' : 'local and live';
  lines.push(`**Checks:** ${counts.pass} passed, ${counts.fail} failed, ${counts.warn} to note. Mode: ${mode}.`, '');
  if (summary?.rows) {
    lines.push('## The endpoints', '', '| Member | Through the proxy | Directly | Content type | Bytes | Comunica queries (wild → through the proxy) | Notable headers | The description request |', '|---|---|---|---|---:|---|---|---|');
    for (const row of summary.rows) {
      const through = row.queryUrl.proxy ?? row.queryUrl.predicted ?? proxyUrlOf(row.member);
      const onMember = new URL(through).origin === new URL(proxyUrlOf(row.member)).origin;
      const queryUrl = row.queryUrl.wild === upstreamOf(row.member).url && onMember ? 'the endpoint → the member' : `${row.queryUrl.wild} → ${through}`;
      lines.push(`| ${row.member} | ${row.proxy} | ${row.direct} | ${row.contentType ?? ''} | ${row.bytes ?? ''} | ${queryUrl}${row.sdRewritten ? ` (rewritten ${row.sdRewritten}×)` : ''} | ${Object.entries(row.notable).map(([ key, value ]) => `${key}: ${value}`).join('; ')} | ${row.usable} |`);
    }
    lines.push('', '## User-Agent (UniProt and Bgee)', '', '| Member | Benchmark User-Agent | Comunica\'s own |', '|---|---|---|');
    for (const row of summary.userAgentRows) {
      lines.push(`| ${row.member} | ${row.benchmark} | ${row.comunica} |`);
    }
    lines.push('', '## The proxy on queries', '', '| Member | Through the proxy | Directly | Rows counted | Method fallback | Same answer |', '|---|---|---|---:|---|---|');
    for (const [ member, row ] of Object.entries(summary.queries)) {
      lines.push(`| ${member} | ${row.proxy} | ${row.direct} | ${row.rows ?? ''} | ${row.methodFallback ? `POST refused (${row.methodFallback.refused}), sent as GET` : 'none'} | ${row.sameBindings ? 'yes' : 'no'} |`);
    }
    lines.push('');
  }
  if (summary?.engineRows) {
    lines.push('## The engines on live endpoints (round E)', '', `Query: \`${LIVE_ENGINE_QUERY}\`, endpoint-side, through the proxy.`, '',
      '| Member | Engine | Outcome | Results | Time (ms) | Requests (engine) | Logged by the proxy | Past the proxy |', '|---|---|---|---:|---:|---|---|---|');
    for (const row of summary.engineRows) {
      lines.push(`| ${row.member} | ${row.engine} | ${row.status}${row.error ? `: ${row.error.replaceAll('|', '\\|')}` : ''} | ${row.results ?? ''} | ${row.timeMs ?? ''} | ` +
        `${row.requests.map(request => request.split(' ').slice(2).join(' ')).join(', ')} | ${row.proxy.join(', ')} | ${row.bypassing.length === 0 ? 'none' : row.bypassing.join(', ')} |`);
    }
    lines.push('');
  }
  lines.push('## Checks', '', '| Part | Check | Outcome | Detail |', '|---|---|---|---|');
  for (const entry of checks) {
    const detail = entry.detail === undefined ? '' : (typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail)).replaceAll('|', '\\|').slice(0, 300);
    lines.push(`| ${entry.part} | ${entry.title} | ${entry.outcome} | ${detail} |`);
  }
  writeFileSync(join(reportDir, 'report.md'), mask(`${lines.join('\n')}\n`));
  return counts;
}

// ---------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------

if (values['dry-run']) {
  livePlan = buildLivePlan({});
  for (const request of livePlan) {
    process.stdout.write(`${String(request.id).padStart(2)} ${request.round} ${request.via.padEnd(6)} ${request.member.padEnd(16)} ${request.method.padEnd(4)} ` +
      `${request.via === 'proxy' ? proxyUrlOf(request.member) : upstreamOf(request.member).url}${request.search ? ' (?query=…)' : ''}  ${request.purpose}\n`);
  }
  const byHost = {};
  for (const request of livePlan) {
    byHost[request.host] = (byHost[request.host] ?? 0) + 1;
  }
  process.stdout.write(`\n${livePlan.length} live requests, to ${Object.keys(byHost).length} hosts: ${JSON.stringify(byHost)}\n`);
  process.stdout.write(`Then round E: ${BASELINE} and ${VORD_ENGINE}, endpoint-side through the proxy, "${LIVE_ENGINE_QUERY}", on ` +
    `${ENGINE_MEMBERS.join(', ')}: ${ENGINE_MEMBERS.length * 2} runs, each a description and a query (more if an engine retries)\n`);
  process.exit(0);
}

if (values.reanalyze) {
  // The live part again, from the saved requests, responses and proxy files.
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'checks.jsonl'), '');
  const results = readFileSync(join(outDir, 'live', 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => {
    const saved = JSON.parse(line);
    const bodyPath = join(outDir, 'live', 'bodies', `${saved.id}.gz`);
    const search = new URL(saved.request.url).search;
    return {
      id: saved.id, round: saved.round, member: saved.member, via: saved.via, purpose: saved.purpose, host: upstreamOf(saved.member).host, url: saved.request.url,
      method: saved.request.method, search: saved.via === 'direct' && search ? search : undefined,
      response: saved.response.error ? saved.response : { ...saved.response, body: existsSync(bodyPath) ? gunzipSync(readFileSync(bodyPath)) : Buffer.alloc(0) },
    };
  });
  const counts = writeReport(await liveAnalysis('live', results));
  process.stdout.write(`\n${counts.pass} passed, ${counts.fail} failed, ${counts.warn} to note; see results/${name}/reanalysis/report.md\n`);
  process.exit(counts.fail > 0 ? 1 : 0);
}

if (existsSync(outDir)) {
  throw new Error(`results/${name} exists already`);
}
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'README.md'), README);
const checkouts = { vordBench: ROOT, comunica: config.comunicaDir };
appendJsonl(join(outDir, 'environment.jsonl'), collectEnvironment({ event: 'start', checkouts, dir: outDir }));
const started = new Date().toISOString();
let summary;
let captured = {};
let failure;
try {
  captured = await localChecks();
  if (!values['local-only']) {
    if (checks.some(entry => entry.outcome === 'fail')) {
      throw new Error('A local check failed; the live requests are not sent');
    }
    summary = await liveRequests(captured);
  }
} catch (error) {
  failure = error;
}
appendJsonl(join(outDir, 'environment.jsonl'), collectEnvironment({ event: 'end', checkouts, dir: outDir }));
writeJson(join(outDir, 'phase0.json'), {
  name,
  mode: values['local-only'] ? 'local-only' : 'local-and-live',
  started,
  finished: new Date().toISOString(),
  failure: failure?.message,
  suite: 'realworld',
  profile: PROFILE,
  identification: { benchmarkUserAgent, comunicaUserAgent: captured.comunicaUserAgent, contactUrl: contact.url },
  capturedComunicaHeaders: { serviceDescription: captured.sdHeaders, query: captured.queryHeaders, queryMethod: captured.queryMethod },
  constantQuery: CONSTANT_QUERY,
  livePlan: values['local-only'] ? undefined : buildLivePlan(captured).map(({ headers, ...request }) => request),
  cooldowns: config.cooldowns,
  versions: { vordBench: gitState(ROOT), comunica: gitState(config.comunicaDir) },
});
const counts = writeReport(summary);
process.stdout.write(`\n${counts.pass} passed, ${counts.fail} failed, ${counts.warn} to note; see results/${name}/report.md\n`);
if (failure) {
  process.stderr.write(`${failure.stack}\n`);
  process.exit(2);
}
process.exit(counts.fail > 0 ? 1 : 0);

#!/usr/bin/env node
/**
 * vord-proxy: a client-side SPARQL proxy that emulates restricted endpoints in front of any SPARQL endpoint.
 *
 * Every federation member listens on its own port, so that clients that keep per-host state (such as Comunica's
 * HTTP actors) see separate hosts. The restriction profile, and optionally the description mode, are chosen in the path:
 *   http://localhost:<port>/<profile>/sparql             restrictions advertised in the service description
 *   http://localhost:<port>/<profile>/provided/sparql    not advertised; served as a VoRD file on the admin port
 *   http://localhost:<port>/<profile>/none/sparql        not described at all, only enforced
 * A pass-through member's path ends in its endpoint's path instead of /sparql (as in /real/api/metrin-kg), so that
 * Comunica recognises it as it recognises the endpoint itself.
 * Requests without a query obtain the service description.
 *
 * A query passes through three layers:
 * 1. emulation: the profile's hard restrictions. A request rejected here never reaches the upstream:
 *    - bans after repeated violations (penaltyThreshold, penaltyDuration);
 *    - identification (a contact in a required header), with a ban for clients that switch identity;
 *    - rate and quota: rejected (status, Retry-After), queued (QueueRequest; beyond emulation.queueLimit rejected
 *      without Retry-After) or delayed (ThrottleResponse, a tarpit); optionally shared with background tenants;
 *    - usage budgets in cost units (429 when spent, and X-RateLimit-* headers on every response);
 *    - concurrency: rejected, queued, or answered with an empty partial result (DegradeQuality);
 *    - evaluation time: rejected, or answered with an empty partial result (TruncateResult, DegradeQuality);
 *    - result size: truncated (silently or with X-SPARQL-MaxRows) or rejected (413).
 * 2. safety: limits per upstream host that protect real endpoints (rate, concurrency, budget, breaker, kill switch).
 * 3. upstream: the request to the upstream (GET or POST, configured headers, default graph, timeout parameter),
 *    streamed back through a scanner that counts and truncates results; or a recorded response (replay).
 *    For a local store, the upstream may be configured to send a request once more after a broken connection
 *    (socketRetry), and to remove inline data blocks without variables and with one empty row, which some stores
 *    reject (rewriteEmptyValues); both are logged.
 *    Pass-through upstreams (live public endpoints) get the client's request unchanged (method, headers and body,
 *    without the run header), and the client gets the upstream's response unchanged (status, headers and body),
 *    with two exceptions: the upstream's URL in its service description is mapped to the member's URL (so that a
 *    client that follows its sd:endpoint keeps querying through the proxy), and a POST that such an upstream refuses
 *    with its methodFallback status is sent once more as a GET. That GET counts against the host's safety budget and
 *    rate, and the expected refusal does not count for its breaker.
 * Every request is logged with its run (from a request header, or else the run set on the admin port),
 * the emulated and upstream outcomes, bytes, rows, waits and violations of the upstream's published policy.
 */
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { endpointList, resolveProfiles, seededRandom } from './lib/archetypes.mjs';
import { DESCRIPTION_MODES, loadProxyConfig, memberPath, normalizeConfig } from './lib/config.mjs';
import { ConcurrencyGate, RateLimiter, TokenBucket } from './lib/limiter.mjs';
import { PolicyMonitor } from './lib/policy.mjs';
import { advertisedRestrictions, describedRestrictions, loadProfiles, normalizeRestriction, restrictionsFor, serviceDescription } from './lib/profiles.mjs';
import { Recorder } from './lib/recorder.mjs';
import { SafetyLayer } from './lib/safety.mjs';
import { createScanner, scanAll } from './lib/scanner.mjs';
import { getQueryForm, removeEmptyValues } from './lib/sparql.mjs';
import { acceptFor, buildUpstreamRequest } from './lib/upstream.mjs';

/**
 * Determine how the hard restrictions of an endpoint are enforced.
 * Soft restrictions (hardRestriction false) are only advertised.
 * @param {object[]} restrictions Restriction descriptions from a profile.
 */
export function enforcementPlan(restrictions) {
  const hard = restrictions.map(normalizeRestriction).filter(restriction => restriction.hard);
  const rates = hard.filter(restriction => [ 'RateRestriction', 'QuotaRestriction' ].includes(restriction.type));
  const concurrency = hard.filter(restriction => restriction.type === 'ConcurrentRequestsRestriction' &&
    restriction.maxValue > 0);
  const responseTime = hard.filter(restriction => restriction.type === 'ResponseTimeRestriction' &&
    [ 'RejectRequest', 'TruncateResult', 'DegradeQuality' ].includes(restriction.enforcement) &&
    restriction.maxValue > 0);
  const resultSize = hard.filter(restriction => restriction.type === 'ResultSizeRestriction' &&
    restriction.maxValue >= 0);
  const budgets = hard.filter(restriction => restriction.type === 'CostModelRestriction' &&
    restriction.metric === 'costUnitsPerWindow' && restriction.maxValue > 0 && restriction.windowMs > 0);
  const minBy = (list, key) => list.length > 0 ? list.reduce((a, b) => b[key] < a[key] ? b : a) : undefined;
  const concurrencyRestriction = minBy(concurrency, 'maxValue');
  const responseTimeRestriction = minBy(responseTime, 'maxValue');
  const resultSizeRestriction = minBy(resultSize, 'maxValue');
  return {
    rates,
    concurrency: concurrencyRestriction,
    timeoutMs: responseTimeRestriction ? responseTimeRestriction.maxValue * 1_000 : undefined,
    timeoutStatus: responseTimeRestriction?.statusCode ?? 503,
    timeoutDegrades: responseTimeRestriction !== undefined && responseTimeRestriction.enforcement !== 'RejectRequest',
    timeoutRestriction: responseTimeRestriction,
    resultLimit: resultSizeRestriction?.maxValue,
    resultReject: resultSizeRestriction?.enforcement === 'RejectRequest',
    resultStatus: resultSizeRestriction?.statusCode ?? 413,
    resultSilent: resultSizeRestriction?.emulation.silent === true,
    budget: minBy(budgets, 'maxValue'),
    identification: hard.filter(restriction => restriction.type === 'IdentificationRestriction'),
    requestMethods: hard.filter(restriction => restriction.type === 'RequestMethodRestriction'),
  };
}

/**
 * The way in which a request sends its query, as a VoRD request method.
 * @param {string} method The HTTP method.
 * @param {string | undefined} contentType The content type of the request.
 * @returns {string | undefined} QueryViaGet, QueryViaUrlEncodedPost or QueryViaDirectPost, or undefined for other ways.
 */
export function requestMethodOf(method, contentType) {
  if (method === 'GET') {
    return 'QueryViaGet';
  }
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (method === 'POST' && type === 'application/x-www-form-urlencoded') {
    return 'QueryViaUrlEncodedPost';
  }
  if (method === 'POST' && type === 'application/sparql-query') {
    return 'QueryViaDirectPost';
  }
  return undefined;
}

const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/u;

/**
 * Check the identification that a request sends in a header.
 * @param {object} restriction A normalized identification restriction.
 * @param {string | undefined} value The value of its header.
 * @returns {boolean}
 */
export function validIdentification(restriction, value) {
  if (!value) {
    return false;
  }
  if (restriction.identificationFormat === 'EmailAddress') {
    return EMAIL.test(value.trim());
  }
  // ProductWithContact: a product followed by a comment with an email address or URL.
  const comments = [ ...value.matchAll(/\(([^)]*)\)/gu) ].map(match => match[1]);
  return /^\S+\/\S*/u.test(value.trim()) && comments.some(comment => comment.split(/[;,\s]+/u)
    .some(part => EMAIL.test(part) || /^https?:\/\/\S+$/u.test(part)));
}

/**
 * The variables that a SELECT query projects, for an empty result with the right head.
 * @param {string} query
 */
export function projectedVariables(query) {
  const match = /\bSELECT\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\{)/iu.exec(query);
  if (!match) {
    return [];
  }
  let projection = match[1];
  const variables = [ ...projection.matchAll(/\bAS\s+[?$](\w+)/giu) ].map(found => found[1]);
  let previous;
  while (previous !== projection) {
    previous = projection;
    projection = projection.replaceAll(/\([^()]*\)/gu, ' ');
  }
  variables.push(...[ ...projection.matchAll(/[?$](\w+)/gu) ].map(found => found[1]));
  return [ ...new Set(variables) ];
}

/**
 * An empty, partial answer to a query, as an overloaded or timed-out endpoint may give.
 * @param {string} form The query form.
 * @param {string} query
 * @returns {{ contentType: string, body: string }}
 */
export function emptyAnswer(form, query) {
  if (form === 'CONSTRUCT' || form === 'DESCRIBE') {
    return { contentType: 'application/n-triples', body: '' };
  }
  if (form === 'ASK') {
    return { contentType: 'application/sparql-results+json', body: '{"head":{},"boolean":false}' };
  }
  return {
    contentType: 'application/sparql-results+json',
    body: JSON.stringify({ head: { vars: projectedVariables(query) }, results: { bindings: []}}),
  };
}

/**
 * Parse the path of an endpoint request: /<profile>/sparql or /<profile>/<mode>/sparql.
 * @param {string} pathname
 * @returns {{ profileId: string, mode: string } | undefined}
 */
export function parseEndpointPath(pathname, endpointPath = '/sparql') {
  const [ , profileId, rest ] = /^\/([^/]+)(\/.*)?$/u.exec(pathname) ?? [];
  if (!profileId) {
    return undefined;
  }
  if (rest === endpointPath) {
    return { profileId, mode: 'advertised' };
  }
  const [ , mode, remainder ] = /^\/([^/]+)(\/.*)$/u.exec(rest ?? '') ?? [];
  if (DESCRIPTION_MODES.includes(mode) && remainder === endpointPath) {
    return { profileId, mode };
  }
  return undefined;
}

/**
 * Whether a profile describes restrictions for a member, which are advertised or served as a VoRD file.
 * @param {object} profile
 * @param {string} memberName
 * @param {object} [member] The member in a normalized configuration, for the policy of its upstream.
 */
export function describesRestrictions(profile, memberName, member) {
  return describedRestrictions(profile, memberName, member).length > 0;
}

/** Request headers that are not forwarded: hop-by-hop headers, and the ones that fetch sets itself. */
const REQUEST_HEADERS_SKIPPED = new Set([ 'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length' ]);
/** The content codings that fetch decodes: a client's Accept-Encoding that lists only these is forwarded. */
const DECODED_CODINGS = new Set([ 'gzip', 'x-gzip', 'deflate', 'br', 'identity' ]);

/**
 * Whether fetch decodes every content coding that an Accept-Encoding header lists (the proxy passes responses back
 * decoded, so it cannot let an upstream use a coding that fetch would leave encoded).
 * @param {string} value
 */
export function decodableAcceptEncoding(value) {
  const codings = value.split(',').map(part => part.split(';')[0].trim().toLowerCase()).filter(Boolean);
  return codings.length > 0 && codings.every(coding => DECODED_CODINGS.has(coding));
}
/** Response headers that are not passed back: hop-by-hop headers, and the encoding that fetch has already decoded. */
const RESPONSE_HEADERS_SKIPPED = new Set([ 'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length' ]);

/**
 * The headers of a client's request, as forwarded to a pass-through upstream.
 * @param {Record<string, string | string[] | undefined>} headers Node's incoming headers.
 * @param {string} runHeader The proxy's own header, which is not forwarded.
 * @param {{ asGet?: boolean }} [options] Drop the content type when a POST is sent as a GET.
 */
export function forwardedRequestHeaders(headers, runHeader, { asGet = false } = {}) {
  const forwarded = {};
  for (const [ name, value ] of Object.entries(headers)) {
    if (value === undefined || REQUEST_HEADERS_SKIPPED.has(name) || name === runHeader || (asGet && name === 'content-type')) {
      continue;
    }
    const joined = Array.isArray(value) ? value.join(', ') : value;
    // Otherwise fetch sends its own.
    if (name === 'accept-encoding' && !decodableAcceptEncoding(joined)) {
      continue;
    }
    forwarded[name] = joined;
  }
  return forwarded;
}

/**
 * The headers of an upstream's response, as passed back to the client.
 * @param {Headers} headers
 */
export function forwardedResponseHeaders(headers) {
  const passed = {};
  for (const [ name, value ] of headers) {
    if (RESPONSE_HEADERS_SKIPPED.has(name)) {
      continue;
    }
    // Headers combines repeated headers, except Set-Cookie, which it yields once per cookie.
    if (name === 'set-cookie') {
      (passed[name] ??= []).push(value);
    } else {
      passed[name] = value;
    }
  }
  return passed;
}

/** IRIs in a document: in angle brackets, in quotes or in text. */
const IRI_PATTERN = /https?:\/\/[^\s<>"'{}|\\^`]+/gu;
/** The text before an IRI in a declaration: Turtle and SPARQL prefixes and bases, XML namespaces and bases, JSON-LD. */
const DECLARATION = /(?:(?:^|\s)@?prefix\s+[\w.-]*:\s*<|(?:^|\s)@?base\s*<|xmlns(?::[\w.-]+)?\s*=\s*["']|xml:base\s*=\s*["']|"@(?:vocab|base)"\s*:\s*")$/iu;
/** Content types that are not text, whose bodies are never rewritten. */
const BINARY_TYPE = /^(?:image|audio|video|font)\/|octet-stream|zip|pdf/iu;

/**
 * Map an upstream's own URLs in its service description to the member's URL, as a reverse proxy maps its upstream's
 * Location headers. Comunica sends its queries to the sd:endpoint of a description (of a blank node or of the URL it
 * fetched), so without this, a client would fetch the description through the proxy and then query the upstream past
 * it. With it, the description relates to the member's URL as the original relates to the upstream's URL.
 * - An IRI is the upstream's if it equals the upstream's URL or one of its aliases, with or without a trailing slash,
 *   over http or https; its query or fragment is kept (https://e.org/sparql#service becomes
 *   http://localhost:3200/real/sparql#service).
 * - Prefix, base and namespace declarations are kept, so that the description's other IRIs do not change.
 * @param {Buffer} body
 * @param {string | string[]} upstreamUrls The upstream's URL, and its aliases.
 * @param {string} memberUrl The URL of the member that the client used.
 * @param {string} [contentType]
 * @returns {{ body: Buffer, rewritten: number }}
 */
export function rewriteEndpointIris(body, upstreamUrls, memberUrl, contentType = '') {
  if (BINARY_TYPE.test(contentType)) {
    return { body, rewritten: 0 };
  }
  const key = value => value.replace(/^https?:\/\//iu, '').replace(/\/$/u, '').toLowerCase();
  const endpoints = new Set([ upstreamUrls ].flat().map(key));
  const text = body.toString('utf8');
  let rewritten = 0;
  const result = text.replace(IRI_PATTERN, (iri, offset) => {
    const [ , base, rest ] = /^([^?#]*)(.*)$/su.exec(iri);
    if (!endpoints.has(key(base)) || DECLARATION.test(text.slice(Math.max(0, offset - 100), offset))) {
      return iri;
    }
    rewritten++;
    return `${memberUrl}${rest}`;
  });
  return { body: rewritten > 0 ? Buffer.from(result, 'utf8') : body, rewritten };
}

/**
 * The request to a pass-through upstream for a client's request: the same method, parameters, headers and body.
 * @param {object} upstream A normalized upstream.
 * @param {{ method: string, url: URL, headers: object, body?: Buffer }} incoming The client's request.
 * @param {string} runHeader
 * @param {'GET'} [as] Send a POST as a GET instead (the method fallback): its parameters move to the query string.
 * @returns {{ url: string, init: RequestInit }}
 */
export function passThroughRequest(upstream, incoming, runHeader, as) {
  // The client's query string is appended as it was encoded (re-encoding it would change, say, %20 into +).
  const target = new URL(upstream.url);
  target.hash = '';
  const parameters = [ target.search.slice(1), incoming.url.search.slice(1) ];
  target.search = '';
  const urlWith = list => {
    const query = list.filter(Boolean).join('&');
    return query ? `${target.href}?${query}` : target.href;
  };
  if (incoming.method !== 'POST' || as !== 'GET') {
    return {
      url: urlWith(parameters),
      init: {
        method: incoming.method,
        headers: forwardedRequestHeaders(incoming.headers, runHeader),
        body: incoming.method === 'POST' ? incoming.body : undefined,
      },
    };
  }
  // A form-encoded body is already a query string; a SPARQL query body becomes its query parameter (encoded as
  // Comunica encodes the query of a GET).
  const body = incoming.body?.toString('utf8') ?? '';
  parameters.push((incoming.headers['content-type'] ?? '').includes('application/sparql-query') ? `query=${encodeURIComponent(body)}` : body);
  return { url: urlWith(parameters), init: { method: 'GET', headers: forwardedRequestHeaders(incoming.headers, runHeader, { asGet: true }) }};
}

export const emptyStats = () => ({
  requests: 0,
  serviceDescriptions: 0,
  truncated: 0,
  byStatus: {},
  byReason: {},
  upstreamRequests: 0,
  upstreamRetries: 0,
  replayed: 0,
  rewritten: 0,
  safety: 0,
  safetyDelayed: 0,
  policyViolations: 0,
  methodFallbacks: 0,
  bytesOut: 0,
  // Per member: requests, statuses, requests that identified the client, and the first failure of every kind.
  byEndpoint: {},
});

/** Statuses that end a query at the client: errors that a client does not retry, or no longer can. */
const FATAL_STATUSES = new Set([ 400, 403, 404, 405, 413, 500, 502, 504 ]);
/** Statuses that ask the client to slow down; a client may retry them successfully. */
const THROTTLE_STATUSES = new Set([ 429, 503 ]);

/**
 * The kind of failure of a logged query, for attributing a failed or incomplete run to the member that caused it
 * (harness/lib/attribution.mjs):
 * - safety: refused by the proxy's own safety layer, which protects the store and is not part of any profile;
 * - fatal: an error status that ends the query;
 * - partial: an answer that looks complete but is not (empty under load, truncated, or cut off while streaming);
 * - throttled: 429 or 503, which a client may retry.
 * @param {object} entry A log entry.
 * @returns {'safety' | 'fatal' | 'partial' | 'throttled' | undefined}
 */
export function failureKind(entry) {
  if (entry.kind !== 'query') {
    return undefined;
  }
  if (entry.reason?.startsWith('safety-')) {
    return 'safety';
  }
  if (FATAL_STATUSES.has(entry.status)) {
    return 'fatal';
  }
  if (entry.degraded || entry.truncated || entry.streamAborted) {
    return 'partial';
  }
  return THROTTLE_STATUSES.has(entry.status) ? 'throttled' : undefined;
}

/**
 * Whether a request identifies its client: an email address in From, or a User-Agent with contact information.
 * @param {Record<string, string | string[] | undefined>} headers
 */
export function identifiesClient(headers) {
  return validIdentification({ identificationFormat: 'EmailAddress' }, headers.from) ||
    validIdentification({ identificationFormat: 'ProductWithContact' }, headers['user-agent']);
}

/**
 * Whether a failed upstream request broke on its connection before any response, so that it can be sent again.
 * @param {Error} error
 */
export function isSocketError(error) {
  const cause = error?.cause;
  return [ 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'ECONNRESET', 'EPIPE' ].includes(cause?.code) || cause?.name === 'SocketError';
}

/**
 * Create the request handlers of the proxy.
 * @param {object} options
 * @param {object} options.config A normalized proxy configuration (lib/config.mjs).
 * @param {Map<string, object>} options.profiles
 * @param {(entry: object) => void} [options.log]
 * @param {() => number} [options.clock]
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createProxy({ config, profiles: rawProfiles, log = () => {}, clock = Date.now, fetchImpl = fetch }) {
  // Mixes of archetypes, and values drawn per endpoint, are resolved for the endpoints of this configuration.
  const profiles = resolveProfiles(rawProfiles, endpointList(config.members));
  const states = new Map();
  const stats = new Map();
  const safety = new SafetyLayer(config.upstreams.values(), { clock });
  const policy = new PolicyMonitor({ clock });
  const recorder = new Recorder(config.recording);
  let run;

  function getState(memberName, profile, client) {
    const key = `${memberName}|${profile.id}|${client}`;
    let state = states.get(key);
    if (!state) {
      const plan = enforcementPlan(restrictionsFor(profile, memberName));
      const seed = profile.mix?.seed ?? profile.seed ?? 1;
      state = {
        plan,
        limiters: plan.rates.map(restriction =>
          new RateLimiter(restriction, seededRandom(seed, memberName, restriction.id, 'background'))),
        gate: plan.concurrency ? new ConcurrencyGate(plan.concurrency.maxValue) : undefined,
        budget: plan.budget ? new TokenBucket(plan.budget, clock()) : undefined,
        violations: new Map(),
        ban: undefined,
        identity: undefined,
      };
      states.set(key, state);
    }
    return state;
  }

  function getRunStats(runId = '') {
    let runStats = stats.get(runId);
    if (!runStats) {
      runStats = emptyStats();
      stats.set(runId, runStats);
      // Keep the memory use bounded for long benchmarks.
      if (stats.size > 10_000) {
        stats.delete(stats.keys().next().value);
      }
    }
    return runStats;
  }

  function record(entry) {
    const runStats = getRunStats(entry.run);
    if (entry.kind === 'sd') {
      runStats.serviceDescriptions++;
    } else {
      runStats.requests++;
      runStats.byStatus[entry.status] = (runStats.byStatus[entry.status] ?? 0) + 1;
      if (entry.truncated) {
        runStats.truncated++;
      }
      if (entry.reason) {
        runStats.byReason[entry.reason] = (runStats.byReason[entry.reason] ?? 0) + 1;
      }
      if (entry.reason?.startsWith('safety-')) {
        runStats.safety++;
      }
      if (entry.safetyWaitMs > 0) {
        runStats.safetyDelayed++;
      }
      if (entry.upstream?.methodFallback) {
        runStats.methodFallbacks++;
      }
      if (entry.policy?.length > 0) {
        runStats.policyViolations++;
      }
      if (entry.rewritten) {
        runStats.rewritten++;
      }
      runStats.upstreamRetries += entry.upstream?.retries ?? 0;
      if (entry.endpoint) {
        const member = runStats.byEndpoint[entry.endpoint] ??= { requests: 0, byStatus: {}, identified: 0, queuedMs: 0, safetyWaitMs: 0, first: {}};
        member.requests++;
        member.byStatus[entry.status] = (member.byStatus[entry.status] ?? 0) + 1;
        // Time spent waiting in the emulation (queues and tarpit delays), which slows a run without failing it.
        member.queuedMs += entry.queuedMs ?? 0;
        // Time spent waiting for the safety layer: the shared store's load, which no profile causes.
        member.safetyWaitMs += entry.safetyWaitMs ?? 0;
        if (entry.identified) {
          member.identified++;
        }
        const kind = failureKind(entry);
        if (kind && !member.first[kind]) {
          // When the client received it (the request's start is in the log).
          member.first[kind] = { at: clock(), status: entry.status, reason: entry.reason };
        }
      }
    }
    if (entry.upstream?.source === 'live') {
      runStats.upstreamRequests++;
    }
    if (entry.upstream?.source === 'replay') {
      runStats.replayed++;
    }
    runStats.bytesOut += entry.bytesOut ?? 0;
    log(entry);
  }

  async function handleEndpoint(memberName, req, res) {
    const start = clock();
    const member = config.members[memberName];
    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = parseEndpointPath(url.pathname, member.upstream.memberPath);
    const profile = path && profiles.get(path.profileId);
    if (!profile) {
      return send(res, 404, { 'content-type': 'text/plain' }, `Unknown endpoint path. Use /<profile>${member.upstream.memberPath} or ` +
        `/<profile>/<${DESCRIPTION_MODES.join('|')}>${member.upstream.memberPath} with one of: ${[ ...profiles.keys() ].join(', ')}\n`);
    }
    // The client going away stops waiting and aborts the upstream request.
    const clientGone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone.abort(new Error('The client closed the connection'));
      }
    });
    const entry = {
      ts: new Date(start).toISOString(),
      run: req.headers[config.runHeader] ?? run,
      endpoint: memberName,
      profile: profile.id,
      description: path.mode,
      client: req.socket.remoteAddress,
    };
    // Set for queries: the check against the upstream's published policy.
    let politeness;
    let queuedMs = 0;
    const finish = (status, fields) => {
      const violations = politeness ? [ ...politeness.violations, ...politeness.done(entry.upstreamMs) ] : undefined;
      record({ ...entry, status, ms: clock() - start, queuedMs: politeness ? queuedMs : undefined, ...fields,
        policy: violations?.length > 0 ? violations : undefined });
    };

    let query;
    let bytesIn;
    let body;
    try {
      ({ query, bytesIn, body } = await readQuery(req, url));
    } catch (error) {
      send(res, 400, { 'content-type': 'text/plain' }, `${error.message}\n`);
      return finish(400, { kind: 'query', reason: 'bad-request' });
    }
    // The client's request, which pass-through upstreams receive unchanged.
    const incoming = { method: req.method, url, headers: req.headers, body };
    if (!query) {
      return serveServiceDescription(`http://${req.headers.host}${url.pathname}`);
    }
    if (member.upstream.rewriteEmptyValues) {
      const rewrite = removeEmptyValues(query);
      if (rewrite.removed > 0) {
        query = rewrite.query;
        entry.rewritten = { emptyValues: rewrite.removed };
      }
    }

    const form = getQueryForm(query);
    Object.assign(entry, { kind: 'query', form, bytesIn, query: query.slice(0, 2_000) });
    if (identifiesClient(req.headers)) {
      entry.identified = true;
    }
    const state = getState(memberName, profile, entry.client);
    const { plan, limiters, gate, budget } = state;
    const requestMethod = requestMethodOf(req.method, req.headers['content-type']);
    politeness = policy.arrive(member.upstream, requestMethod);
    // The cost of the request for a usage budget, charged on arrival and completed with the cost of its results.
    let cost = 0;
    const budgetHeaders = () => budget ? budget.headers(cost, clock()) : {};
    const reject = (status, reason, retryAfterMs, fields, extraHeaders = {}) => {
      const headers = { 'content-type': 'text/plain', ...budgetHeaders(), ...extraHeaders };
      if (retryAfterMs !== undefined) {
        headers['retry-after'] = String(Math.max(1, Math.ceil(retryAfterMs / 1_000)));
      }
      const body = `Request rejected by vord-proxy: ${reason}\n`;
      send(res, status, headers, body);
      finish(status, { reason, retryAfter: headers['retry-after'], bytesOut: Buffer.byteLength(body), ...fields });
    };
    // A violation of a restriction with a penalty counts towards a ban of the client.
    const violate = restriction => {
      if (!restriction.penaltyThreshold || !restriction.penaltyMs) {
        return;
      }
      const now = clock();
      const times = (state.violations.get(restriction.id) ?? []).filter(time => time > now - restriction.penaltyMs);
      times.push(now);
      state.violations.set(restriction.id, times);
      if (times.length >= restriction.penaltyThreshold) {
        state.ban = { until: now + restriction.penaltyMs, status: restriction.statusCode ?? 403, reason: restriction.id };
      }
    };
    // An empty partial answer, with the restriction's status (200 by default) and signal header.
    const degrade = (restriction, reason, fields) => {
      const answer = emptyAnswer(form, query);
      const headers = { 'content-type': answer.contentType, ...budgetHeaders() };
      if (restriction.signalHeader) {
        headers[restriction.signalHeader] = restriction.emulation.degradedState ?? 'S1TAT';
      }
      send(res, restriction.statusCode ?? 200, headers, answer.body);
      finish(restriction.statusCode ?? 200, { reason, degraded: true, rows: 0, bytesOut: Buffer.byteLength(answer.body), ...fields });
    };

    let holdsSlot = false;
    // When the request began to wait for the safety layer, and how long it waited; also logged if the client gives up,
    // as Comunica does after 3 s for its COUNT requests.
    let safetyStart;
    let safetyWaitMs;
    try {
      // 1. Emulation: bans
      if (state.ban && clock() < state.ban.until) {
        return reject(state.ban.status, 'banned', Number.isFinite(state.ban.until) ? state.ban.until - clock() : undefined, { banReason: state.ban.reason });
      }
      // Identification
      for (const restriction of plan.identification) {
        const value = req.headers[restriction.identificationHeader];
        if (!validIdentification(restriction, value)) {
          return reject(restriction.statusCode ?? 403, 'identification');
        }
        const identity = `${restriction.identificationHeader}:${value}`;
        state.identity ??= new Map();
        const known = state.identity.get(restriction.identificationHeader);
        if (known !== undefined && known !== identity) {
          // A client that switches identity evades the limits per identity: it is banned for the rest of the run.
          state.ban = { until: Number.POSITIVE_INFINITY, status: restriction.statusCode ?? 403, reason: 'identity-switch' };
          return reject(restriction.statusCode ?? 403, 'identity-switch');
        }
        state.identity.set(restriction.identificationHeader, identity);
      }
      // Request methods: queries sent in a way that the endpoint does not accept are refused (405 names the others).
      for (const restriction of plan.requestMethods) {
        if (!restriction.allowedRequestMethods.includes(requestMethod)) {
          violate(restriction);
          const status = restriction.statusCode ?? 405;
          const allow = [ ...new Set(restriction.allowedRequestMethods.map(way => way === 'QueryViaGet' ? 'GET' : 'POST')) ];
          return reject(status, 'request-method', undefined, { requestMethod: requestMethod ?? req.method },
            status === 405 ? { allow: allow.join(', ') } : {});
        }
      }
      // Rate and quota restrictions
      for (const limiter of limiters) {
        if (limiter.mode === 'throttle') {
          const delay = limiter.throttle(clock());
          if (delay > 0) {
            await sleep(delay, undefined, { signal: clientGone.signal });
            queuedMs += delay;
          }
        } else if (limiter.mode === 'reject') {
          const wait = limiter.waitTime(clock());
          if (wait > 0) {
            violate(limiter.restriction);
            return reject(limiter.restriction.statusCode ?? 429, 'rate', wait);
          }
        }
      }
      for (const limiter of limiters.filter(candidate => candidate.mode === 'queue')) {
        const now = clock();
        const { time, waiting } = limiter.reserve(now);
        if (limiter.queueLimit !== undefined && waiting > limiter.queueLimit) {
          limiter.cancelLast();
          violate(limiter.restriction);
          return reject(limiter.restriction.statusCode ?? 503, 'rate-queue');
        }
        if (time > now) {
          await sleep(time - now, undefined, { signal: clientGone.signal });
          queuedMs += time - now;
        }
      }
      // Usage budget
      if (budget) {
        const baseCost = budget.baseCost(query);
        const wait = budget.charge(baseCost, clock());
        if (wait > 0) {
          violate(plan.budget);
          return reject(plan.budget.statusCode ?? 429, 'budget', wait);
        }
        cost = baseCost;
      }
      // Concurrency restrictions
      if (gate) {
        if (!gate.tryAcquire()) {
          if (plan.concurrency.enforcement === 'DegradeQuality') {
            return degrade(plan.concurrency, 'concurrency-degraded');
          }
          if (plan.concurrency.enforcement !== 'QueueRequest') {
            violate(plan.concurrency);
            return reject(plan.concurrency.statusCode ?? 503, 'concurrency', 1_000);
          }
          const queueStart = clock();
          await gate.acquire(clientGone.signal);
          queuedMs += clock() - queueStart;
        }
        holdsSlot = true;
      }
      const admitted = clock();
      for (const limiter of limiters.filter(candidate => candidate.mode === 'reject')) {
        limiter.record(admitted);
      }
      if (config.latencyMs > 0) {
        await sleep(config.latencyMs, undefined, { signal: clientGone.signal });
      }

      const accept = acceptFor(member.upstream, form);
      // Pass-through upstreams are live only.
      const recorded = member.upstream.passThrough ? undefined : await recorder.lookup(memberName, query, accept);
      if (recorded) {
        return await replay(recorded);
      }

      // 2. Safety
      safetyStart = clock();
      const admission = await safety.admit(member.upstream, clientGone.signal);
      safetyWaitMs = admission.waitMs;
      if (!admission.ok) {
        const body = `Request refused by the safety layer of vord-proxy: ${admission.reason}\n`;
        send(res, 503, { 'content-type': 'text/plain', 'x-vord-proxy-safety': admission.reason }, body);
        return finish(503, { reason: `safety-${admission.reason}`, safetyWaitMs: admission.waitMs, bytesOut: Buffer.byteLength(body) });
      }
      // 3. Upstream
      try {
        return member.upstream.passThrough ?
          await forwardPassThrough(admission) :
          await forward(admission, accept);
      } finally {
        admission.release();
      }
    } catch (error) {
      if (clientGone.signal.aborted) {
        safetyWaitMs ??= safetyStart === undefined ? undefined : clock() - safetyStart;
        return finish(499, { reason: 'client-aborted', safetyWaitMs });
      }
      throw error;
    } finally {
      if (holdsSlot) {
        gate.release();
      }
      // Ends the request for the policy check, if finish was not called.
      politeness.done();
    }

    async function serveServiceDescription(endpointUrl) {
      if (member.upstream.passThrough) {
        return passThroughServiceDescription();
      }
      if (path.mode === 'advertised' || member.upstream.serviceDescription !== 'passthrough') {
        const restrictions = path.mode === 'advertised' ? advertisedRestrictions(profile, memberName, member) : [];
        const body = serviceDescription(endpointUrl, profile, memberName, restrictions);
        send(res, 200, { 'content-type': 'text/turtle' }, body);
        return finish(200, { kind: 'sd', bytesOut: Buffer.byteLength(body) });
      }
      // The upstream's own service description, as a client would see it without the proxy.
      const admission = await safety.admit(member.upstream, clientGone.signal);
      if (!admission.ok) {
        send(res, 503, { 'content-type': 'text/plain', 'x-vord-proxy-safety': admission.reason }, '');
        return finish(503, { kind: 'sd', reason: `safety-${admission.reason}` });
      }
      try {
        const response = await fetchImpl(member.upstream.url, {
          headers: { ...member.upstream.headers, accept: 'text/turtle, application/rdf+xml;q=0.9, */*;q=0.1' },
          signal: AbortSignal.any([ clientGone.signal, admission.signal ]),
        });
        safety.report(member.upstream, response.status);
        const body = Buffer.from(await response.arrayBuffer());
        send(res, response.status, { 'content-type': response.headers.get('content-type') ?? 'text/plain' }, body);
        return finish(response.status, { kind: 'sd', bytesOut: body.length, upstream: { source: 'live', status: response.status, bytes: body.length }});
      } catch (error) {
        safety.report(member.upstream, 'error');
        send(res, 502, { 'content-type': 'text/plain' }, `Upstream error: ${error.message}\n`);
        return finish(502, { kind: 'sd', reason: 'upstream', upstream: { source: 'live', error: error.message }});
      } finally {
        admission.release();
      }
    }

    // The service description of a pass-through upstream: the client's own request, and the upstream's own answer.
    async function passThroughServiceDescription() {
      const admission = await safety.admit(member.upstream, clientGone.signal);
      if (!admission.ok) {
        send(res, 503, { 'content-type': 'text/plain', 'x-vord-proxy-safety': admission.reason }, '');
        return finish(503, { kind: 'sd', reason: `safety-${admission.reason}` });
      }
      try {
        const request = passThroughRequest(member.upstream, incoming, config.runHeader);
        const response = await fetchImpl(request.url, { ...request.init, signal: AbortSignal.any([ clientGone.signal, admission.signal ]) });
        safety.report(member.upstream, response.status);
        const answer = Buffer.from(await response.arrayBuffer());
        // The upstream's URL in its description becomes the URL that the client used.
        const { body, rewritten } = response.ok ?
          rewriteEndpointIris(answer, [ member.upstream.url, ...member.upstream.endpointAliases ?? [] ],
            `http://${req.headers.host}${url.pathname}`, response.headers.get('content-type') ?? '') :
          { body: answer, rewritten: 0 };
        send(res, response.status, forwardedResponseHeaders(response.headers), body);
        return finish(response.status, {
          kind: 'sd', bytesOut: body.length, sdRewritten: rewritten || undefined, upstream: { source: 'live', status: response.status, bytes: answer.length },
        });
      } catch (error) {
        if (clientGone.signal.aborted) {
          return finish(499, { kind: 'sd', reason: 'client-aborted' });
        }
        safety.report(member.upstream, 'error');
        send(res, 502, { 'content-type': 'text/plain' }, `Upstream error: ${error.message}\n`);
        return finish(502, { kind: 'sd', reason: 'upstream', upstream: { source: 'live', error: error.message }});
      } finally {
        admission.release();
      }
    }

    // A query to a pass-through upstream: forwarded and answered unchanged; the results are only counted.
    async function forwardPassThrough(admission) {
      const signal = AbortSignal.any([ clientGone.signal, admission.signal ]);
      const upstreamStart = clock();
      const upstreamInfo = { source: 'live', bytes: 0 };
      const fields = () => ({ safetyWaitMs: admission.waitMs, upstream: upstreamInfo });
      const stopTiming = () => {
        upstreamInfo.ms ??= clock() - upstreamStart;
        entry.upstreamMs = upstreamInfo.ms;
      };
      const failed = error => {
        stopTiming();
        if (clientGone.signal.aborted) {
          throw error;
        }
        const killed = admission.signal.aborted;
        if (!killed) {
          safety.report(member.upstream, 'error');
        }
        upstreamInfo.error = killed ? 'stopped by the kill switch' : error.message;
        if (res.headersSent) {
          res.destroy();
          return finish(res.statusCode, { reason: killed ? 'safety-killed' : 'upstream', streamAborted: true, ...fields() });
        }
        const message = `Upstream error: ${upstreamInfo.error}\n`;
        send(res, killed ? 503 : 502, { 'content-type': 'text/plain' }, message);
        return finish(killed ? 503 : 502, { reason: killed ? 'safety-killed' : 'upstream', bytesOut: Buffer.byteLength(message), ...fields() });
      };

      let response;
      try {
        let request = passThroughRequest(member.upstream, incoming, config.runHeader);
        response = await fetchImpl(request.url, { ...request.init, signal });
        const fallback = member.upstream.methodFallback;
        if (fallback && incoming.method === 'POST' && response.status === fallback.status) {
          // The upstream refuses POST requests: the same request once more as a GET. The refusal is expected, so the
          // breaker does not count it; the GET counts as one more request against the host's rate and budget.
          await response.arrayBuffer().catch(() => undefined);
          upstreamInfo.methodFallback = { refused: response.status, retriedAs: 'GET' };
          const refusal = safety.again(member.upstream);
          if (refusal) {
            stopTiming();
            const body = `Request refused by the safety layer of vord-proxy: ${refusal}\n`;
            send(res, 503, { 'content-type': 'text/plain', 'x-vord-proxy-safety': refusal }, body);
            return finish(503, { reason: `safety-${refusal}`, bytesOut: Buffer.byteLength(body), ...fields() });
          }
          request = passThroughRequest(member.upstream, incoming, config.runHeader, 'GET');
          response = await fetchImpl(request.url, { ...request.init, signal });
        }
      } catch (error) {
        return failed(error);
      }
      upstreamInfo.status = response.status;
      upstreamInfo.retryAfter = response.headers.get('retry-after') ?? undefined;
      upstreamInfo.maxRows = response.headers.get('x-sparql-maxrows') ?? undefined;
      safety.report(member.upstream, response.status);
      const scanner = response.ok ? createScanner(response.headers.get('content-type') ?? '') : undefined;
      const decoder = new TextDecoder();
      let bytesOut = 0;
      try {
        res.writeHead(response.status, forwardedResponseHeaders(response.headers));
        for await (const chunk of response.body ?? []) {
          upstreamInfo.bytes += chunk.length;
          if (scanner && !scanner.done) {
            scanner.push(decoder.decode(chunk, { stream: true }));
          }
          bytesOut += chunk.length;
          if (!res.write(chunk)) {
            await once(res, 'drain', { signal });
          }
        }
        if (scanner && !scanner.done) {
          scanner.push(decoder.decode());
          scanner.end();
        }
      } catch (error) {
        return failed(error);
      }
      stopTiming();
      res.end();
      return finish(response.status, { rows: scanner?.rows, bytesOut, reason: response.ok ? undefined : 'upstream', ...fields() });
    }

    async function replay(entryRecorded) {
      const upstreamInfo = {
        source: 'replay',
        status: entryRecorded.status,
        ms: entryRecorded.upstreamMs,
        bytes: Buffer.byteLength(entryRecorded.body),
      };
      if (plan.timeoutMs !== undefined && entryRecorded.upstreamMs > plan.timeoutMs) {
        await sleep(plan.timeoutMs, undefined, { signal: clientGone.signal });
        if (plan.timeoutDegrades) {
          return degrade(plan.timeoutRestriction, 'timeout-degraded', { upstream: upstreamInfo });
        }
        return reject(plan.timeoutStatus, 'timeout', undefined, { upstream: upstreamInfo });
      }
      await sleep(entryRecorded.upstreamMs, undefined, { signal: clientGone.signal });
      entry.upstreamMs = entryRecorded.upstreamMs;
      if (entryRecorded.status < 200 || entryRecorded.status >= 300) {
        send(res, entryRecorded.status, { 'content-type': entryRecorded.contentType }, entryRecorded.body);
        return finish(entryRecorded.status, { reason: 'upstream', upstream: upstreamInfo, bytesOut: upstreamInfo.bytes });
      }
      const limit = plan.resultReject ? undefined : plan.resultLimit;
      const result = scanAll(entryRecorded.body, entryRecorded.contentType, limit);
      if (plan.resultReject && result.rows > plan.resultLimit) {
        return reject(plan.resultStatus, 'result-size', undefined, { upstream: upstreamInfo, rows: result.rows });
      }
      if (budget) {
        cost += budget.chargeRows(result.rows, clock());
      }
      const headers = { 'content-type': entryRecorded.contentType, ...budgetHeaders() };
      if (result.truncated && !plan.resultSilent) {
        headers['x-sparql-maxrows'] = String(limit);
      }
      const body = Buffer.from(result.body);
      send(res, 200, headers, body);
      return finish(200, { rows: result.rows, truncated: result.truncated, upstream: upstreamInfo, bytesOut: body.length, cost: budget ? cost : undefined });
    }

    async function forward(admission, accept) {
      const timeoutSignal = plan.timeoutMs === undefined ? undefined : AbortSignal.timeout(plan.timeoutMs);
      const signal = AbortSignal.any([ clientGone.signal, admission.signal, ...timeoutSignal ? [ timeoutSignal ] : [] ]);
      const request = buildUpstreamRequest(member.upstream, {
        query,
        form,
        defaultGraph: member.defaultGraph,
        timeoutMs: plan.timeoutMs,
      });
      const upstreamStart = clock();
      const upstreamInfo = { source: 'live', bytes: 0 };
      const fields = () => ({ safetyWaitMs: admission.waitMs, upstream: upstreamInfo });
      const stopTiming = () => {
        upstreamInfo.ms ??= clock() - upstreamStart;
        entry.upstreamMs = upstreamInfo.ms;
      };
      const failed = error => {
        stopTiming();
        if (timeoutSignal?.aborted) {
          if (res.headersSent) {
            res.destroy();
          }
          if (plan.timeoutDegrades) {
            return degrade(plan.timeoutRestriction, 'timeout-degraded', fields());
          }
          return reject(plan.timeoutStatus, 'timeout', undefined, fields());
        }
        if (clientGone.signal.aborted) {
          throw error;
        }
        const killed = admission.signal.aborted;
        if (!killed) {
          safety.report(member.upstream, 'error');
        }
        upstreamInfo.error = killed ? 'stopped by the kill switch' : error.message;
        const body = `Upstream error: ${upstreamInfo.error}\n`;
        if (res.headersSent) {
          // The response was streaming already: the client sees an incomplete response.
          res.destroy();
          return finish(res.statusCode, { reason: killed ? 'safety-killed' : 'upstream', streamAborted: true, ...fields() });
        }
        const status = killed ? 503 : 502;
        send(res, status, { 'content-type': 'text/plain' }, body);
        return finish(status, { reason: killed ? 'safety-killed' : 'upstream', bytesOut: Buffer.byteLength(body), ...fields() });
      };

      let upstream;
      for (let attempt = 0; !upstream; attempt++) {
        try {
          upstream = await fetchImpl(request.url, { ...request.init, signal });
        } catch (error) {
          // A connection that the store closed while idle: sent once more, and logged.
          if (attempt === 0 && member.upstream.socketRetry && isSocketError(error) && !signal.aborted) {
            upstreamInfo.retries = 1;
            upstreamInfo.retriedAfter = error.cause?.code ?? error.message;
            continue;
          }
          return failed(error);
        }
      }
      upstreamInfo.status = upstream.status;
      safety.report(member.upstream, upstream.status);
      const contentType = upstream.headers.get('content-type') ?? 'text/plain';

      if (!upstream.ok) {
        let body;
        try {
          body = Buffer.from(await upstream.arrayBuffer());
        } catch (error) {
          return failed(error);
        }
        stopTiming();
        upstreamInfo.bytes = body.length;
        await recorder.store(memberName, query, accept, { status: upstream.status, contentType, body, upstreamMs: upstreamInfo.ms });
        send(res, upstream.status, { 'content-type': contentType, ...budgetHeaders() }, body);
        return finish(upstream.status, { reason: 'upstream', bytesOut: body.length, ...fields() });
      }

      // The response streams through, unless its outcome can still change:
      // - with a result limit, it is held back until the limit decides whether it is truncated (at most `limit` results);
      // - with a timeout or a rejecting result limit, or when recording, it is held back until it is complete.
      const limit = plan.resultReject ? undefined : plan.resultLimit;
      // With a usage budget, the response is held back too, so that its headers can report the cost of its results.
      const streaming = limit === undefined && plan.timeoutMs === undefined && !plan.resultReject && !recorder.recording &&
        !budget;
      const scanner = createScanner(contentType, limit);
      const decoder = new TextDecoder();
      const held = [];
      let raw = recorder.recording ? [] : undefined;
      let bytesOut = 0;
      const write = async text => {
        if (!text) {
          return;
        }
        if (!streaming) {
          held.push(text);
          return;
        }
        const chunk = Buffer.from(text);
        bytesOut += chunk.length;
        if (!res.write(chunk)) {
          await once(res, 'drain', { signal });
        }
      };
      const overLimit = () => plan.resultReject && scanner.rows > plan.resultLimit;
      try {
        if (streaming) {
          res.writeHead(200, { 'content-type': contentType });
        }
        for await (const chunk of upstream.body ?? []) {
          upstreamInfo.bytes += chunk.length;
          if (raw) {
            raw.push(chunk);
            if (upstreamInfo.bytes > recorder.maxBytes) {
              // Too large to record; it is not read further than needed.
              raw = undefined;
              recorder.counts.skipped++;
            }
          }
          if (!scanner.done) {
            await write(scanner.push(decoder.decode(chunk, { stream: true })));
          }
          // Stop reading once the outcome is decided, unless the whole response is recorded.
          if ((overLimit() || scanner.done) && !raw) {
            break;
          }
        }
        if (!scanner.done && !overLimit()) {
          await write(scanner.push(decoder.decode()));
          await write(scanner.end());
        }
      } catch (error) {
        return failed(error);
      }
      stopTiming();
      if (scanner.done || overLimit()) {
        // The rest of the upstream response is not read.
        upstreamInfo.stoppedEarly = !raw || undefined;
      }
      if (raw) {
        await recorder.store(memberName, query, accept, {
          status: upstream.status, contentType, body: Buffer.concat(raw), upstreamMs: upstreamInfo.ms,
        });
      }
      if (overLimit()) {
        return reject(plan.resultStatus, 'result-size', undefined, { rows: scanner.rows, ...fields() });
      }
      if (streaming) {
        res.end();
      } else {
        if (budget) {
          cost += budget.chargeRows(scanner.rows, clock());
        }
        const headers = { 'content-type': contentType, ...budgetHeaders() };
        if (scanner.truncated && !plan.resultSilent) {
          headers['x-sparql-maxrows'] = String(limit);
        }
        const body = Buffer.from(held.join(''));
        bytesOut = body.length;
        send(res, 200, headers, body);
      }
      return finish(200, { rows: scanner.rows, truncated: scanner.truncated, bytesOut, cost: budget ? cost : undefined, ...fields() });
    }
  }

  async function handleAdmin(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const json = (status, value) => send(res, status, { 'content-type': 'application/json' }, JSON.stringify(value));
    if (req.method === 'POST' && url.pathname === '/reset') {
      states.clear();
      policy.reset();
      run = url.searchParams.get('run') ?? undefined;
      // A run starts with fresh statistics, also if an earlier benchmark used the same run ID.
      stats.delete(run ?? '');
      return json(200, { ok: true, run });
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      return json(200, stats.get(url.searchParams.get('run') ?? '') ?? emptyStats());
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(200, {
        ok: true,
        run,
        endpoints: Object.fromEntries(Object.values(config.members).map(member => [ member.name, member.port ])),
        profiles: [ ...profiles.keys() ],
        descriptionModes: DESCRIPTION_MODES,
        safety: safety.status(),
        recording: recorder.status(),
      });
    }
    const vord = /^\/vord\/([\w-]+)\/([\w-]+)\.ttl$/u.exec(url.pathname);
    if (req.method === 'GET' && vord) {
      const [ , profileId, memberName ] = vord;
      const profile = profiles.get(profileId);
      const member = config.members[memberName];
      if (!profile || !member || !describesRestrictions(profile, memberName, member)) {
        return send(res, 404, { 'content-type': 'text/plain' }, `No restrictions to describe for ${memberName} under ${profileId}\n`);
      }
      // The same description as the advertised one, for the endpoint URL of the provided mode.
      const endpointUrl = `${config.publicBaseUrl}:${member.port}${memberPath(member, profileId, 'provided')}`;
      return send(res, 200, { 'content-type': 'text/turtle' },
        serviceDescription(endpointUrl, profile, memberName, describedRestrictions(profile, memberName, member)));
    }
    if (req.method === 'GET' && url.pathname === '/assignment') {
      const profile = profiles.get(url.searchParams.get('profile') ?? '');
      if (!profile) {
        return json(404, { error: `Unknown profile; use one of: ${[ ...profiles.keys() ].join(', ')}` });
      }
      return json(200, { profile: profile.id, assignment: profile.assignment ?? null, advertised: profile.advertisedEndpoints ?? null });
    }
    if (req.method === 'GET' && url.pathname === '/safety') {
      return json(200, safety.status());
    }
    if (req.method === 'POST' && url.pathname === '/safety/kill') {
      safety.kill();
      return json(200, safety.status());
    }
    if (req.method === 'POST' && url.pathname === '/safety/resume') {
      safety.resume();
      return json(200, safety.status());
    }
    if (req.method === 'POST' && url.pathname === '/safety/close') {
      return json(200, { closed: safety.close(url.searchParams.get('host') ?? undefined), ...safety.status() });
    }
    send(res, 404, { 'content-type': 'text/plain' }, [
      'Use POST /reset?run=<id>, GET /stats?run=<id>, GET /health, GET /vord/<profile>/<endpoint>.ttl,',
      'GET /assignment?profile=<id>,',
      'GET /safety, POST /safety/kill, POST /safety/resume or POST /safety/close[?host=<host>]',
      '',
    ].join('\n'));
  }

  return { handleEndpoint, handleAdmin, getRunStats, states, safety, policy, recorder, profiles };
}

/**
 * Read the query of a request. The raw body is kept, for pass-through upstreams.
 * @returns {Promise<{ query?: string, bytesIn: number, body?: Buffer }>}
 */
async function readQuery(req, url) {
  if (req.method === 'GET') {
    return { query: url.searchParams.get('query') ?? undefined, bytesIn: 0 };
  }
  if (req.method !== 'POST') {
    throw new Error(`Unsupported method ${req.method}`);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const body = raw.toString('utf8');
  const contentType = req.headers['content-type'] ?? '';
  if (contentType.includes('application/sparql-query')) {
    return { query: body, bytesIn: raw.length, body: raw };
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return { query: new URLSearchParams(body).get('query') ?? undefined, bytesIn: raw.length, body: raw };
  }
  throw new Error(`Unsupported content type ${contentType}`);
}

function send(res, status, headers, body) {
  if (res.headersSent || res.destroyed) {
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * Start the proxy servers.
 * @param {object} options
 * @param {object} options.config A proxy configuration, as in a suite's endpoints file; normalized here.
 * @param {Map<string, object>} options.profiles
 * @param {string} [options.logPath] A JSON-lines request log.
 * @param {(entry: object) => void} [options.log] Receives every log entry (if there is no logPath).
 * @param {string} [options.host]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function startProxy({ config: rawConfig, profiles, logPath, log, host = '0.0.0.0', fetchImpl }) {
  const config = normalizeConfig(rawConfig);
  const logStream = logPath ? createWriteStream(logPath, { flags: 'a' }) : undefined;
  const proxy = createProxy({
    config,
    profiles,
    log: logStream ? entry => logStream.write(`${JSON.stringify(entry)}\n`) : log,
    fetchImpl,
  });
  const servers = [];
  const listen = (port, handler) => new Promise((resolveListen, reject) => {
    const server = createServer((req, res) => {
      handler(req, res).catch(error => {
        if (res.headersSent) {
          res.destroy();
        } else {
          send(res, 500, { 'content-type': 'text/plain' }, `${error.stack}\n`);
        }
      });
    });
    // Comunica keeps connections alive; avoid long-running benchmarks accumulating idle sockets.
    server.keepAliveTimeout = 5_000;
    server.once('error', reject);
    server.listen(port, host, () => resolveListen(server));
  });
  const members = Object.values(config.members);
  for (const member of members) {
    servers.push(await listen(member.port, (req, res) => proxy.handleEndpoint(member.name, req, res)));
  }
  servers.push(await listen(config.adminPort, proxy.handleAdmin));
  const names = [ ...members.map(member => member.name), 'admin' ];
  return {
    proxy,
    config,
    servers,
    ports: Object.fromEntries(names.map((name, i) => [ name, servers[i].address().port ])),
    close: async() => {
      await Promise.all(servers.map(server => new Promise(resolveClose => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      })));
      logStream?.end();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: 'suites/watdiv/endpoints.json' },
      profiles: { type: 'string', default: 'profiles' },
      log: { type: 'string' },
      record: { type: 'string' },
      replay: { type: 'string' },
      // The address to listen on: 127.0.0.1 keeps a proxy for live endpoints from being used by others.
      host: { type: 'string', default: '0.0.0.0' },
    },
  });
  const config = loadProxyConfig(resolve(values.config));
  if (values.record || values.replay) {
    config.recording = { ...config.recording, mode: values.record ? 'record' : 'replay', dir: values.record ?? values.replay };
  }
  const profiles = loadProfiles(resolve(values.profiles));
  const { ports } = await startProxy({ config, profiles, logPath: values.log, host: values.host });
  process.stdout.write(`vord-proxy: ${Object.entries(ports).map(([ name, port ]) => `${name}:${port}`).join(', ')}; ` +
    `profiles: ${[ ...profiles.keys() ].join(', ')}\n`);
  for (const signal of [ 'SIGINT', 'SIGTERM' ]) {
    process.on(signal, () => process.exit(0));
  }
}

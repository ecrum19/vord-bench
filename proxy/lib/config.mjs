import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { durationToMs } from './duration.mjs';
import { validateRestriction } from './profiles.mjs';

/**
 * Read a proxy configuration file. An upstream may give its published policy in a separate file (policyFile,
 * relative to the configuration file), which is read here. Such a file holds the policy's restrictions, with their
 * evidence, and notes that are not restrictions (observations).
 * @param {string} path
 * @returns {object} The raw configuration, with policy files inlined.
 */
export function loadProxyConfig(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  for (const [ name, upstream ] of Object.entries(raw.upstreams ?? {})) {
    if (upstream.policyFile) {
      const file = resolve(dirname(path), upstream.policyFile);
      const policy = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(policy.restrictions)) {
        throw new Error(`Proxy configuration: the policy file of upstream ${name} (${file}) needs a list of restrictions`);
      }
      raw.upstreams[name] = { ...upstream, policy: { ...policy, file: upstream.policyFile }};
    }
  }
  return raw;
}

export const DESCRIPTION_MODES = [ 'advertised', 'provided', 'none' ];

/**
 * The path of a member's URL under a profile and description mode, such as /real/sparql, /real/provided/sparql or,
 * for a pass-through member, /real/api/metrin-kg (its endpoint's path).
 * @param {{ upstream: { memberPath?: string } }} member A member of a normalized configuration.
 * @param {string} profileId
 * @param {string} [mode]
 */
export function memberPath(member, profileId, mode = 'advertised') {
  return `/${profileId}${mode === 'advertised' ? '' : `/${mode}`}${member.upstream.memberPath ?? '/sparql'}`;
}
export const DEFAULT_RUN_HEADER = 'x-vord-bench-run';
const BREAKER_STATUSES = [ 403, 429, '5xx' ];

/**
 * Read and check a proxy configuration (the endpoints file of a suite).
 *
 * Every federation member ("endpoint") listens on its own port and forwards to an upstream.
 * An upstream is either given as a URL, or as the name of an entry of `upstreams`, which configures how it is queried,
 * its safety limits and its published policy. Members that share an upstream share its safety limits.
 *
 * @param {object} raw The parsed JSON configuration.
 * @returns {object} The normalized configuration.
 */
export function normalizeConfig(raw) {
  const fail = message => {
    throw new Error(`Proxy configuration: ${message}`);
  };
  if (!raw.endpoints || Object.keys(raw.endpoints).length === 0) {
    fail('no endpoints');
  }
  const upstreams = new Map();
  for (const [ name, entry ] of Object.entries(raw.upstreams ?? {})) {
    upstreams.set(name, normalizeUpstream(name, entry, fail));
  }
  const members = {};
  const ports = new Map([[ raw.adminPort, 'admin' ]]);
  for (const [ name, entry ] of Object.entries(raw.endpoints)) {
    if (!/^[\w-]+$/u.test(name)) {
      fail(`endpoint name ${name} must be URL-safe`);
    }
    if (!Number.isInteger(entry.port) || entry.port < 0) {
      fail(`endpoint ${name} needs a port`);
    }
    if (entry.port !== 0 && ports.has(entry.port)) {
      fail(`endpoints ${ports.get(entry.port)} and ${name} share port ${entry.port}`);
    }
    ports.set(entry.port, name);
    let upstream;
    if (typeof entry.upstream === 'string' && entry.upstream.includes('://')) {
      // An upstream given by URL; members with the same URL share it.
      upstream = upstreams.get(entry.upstream) ?? normalizeUpstream(entry.upstream, { url: entry.upstream }, fail);
      upstreams.set(entry.upstream, upstream);
    } else {
      upstream = upstreams.get(entry.upstream);
      if (!upstream) {
        fail(`endpoint ${name} refers to an unknown upstream ${entry.upstream}`);
      }
    }
    if (upstream.passThrough && entry.defaultGraph) {
      fail(`endpoint ${name}: a pass-through upstream cannot add a default graph`);
    }
    members[name] = {
      name,
      port: entry.port,
      upstream,
      defaultGraph: entry.defaultGraph,
      aliases: entry.aliases ?? [],
      group: entry.group,
    };
  }
  if (raw.recording?.mode && raw.recording.mode !== 'off' && [ ...upstreams.values() ].some(upstream => upstream.passThrough)) {
    fail('pass-through upstreams are live only: they cannot be recorded or replayed');
  }
  // Safety limits are kept per host: upstreams on the same host must agree on them.
  const safetyByHost = new Map();
  for (const upstream of upstreams.values()) {
    if (raw.requireSafety && !upstream.safety) {
      fail(`upstream ${upstream.name} has no safety limits, which requireSafety demands`);
    }
    const key = upstream.host;
    const safety = JSON.stringify(upstream.safety ?? null);
    if (safetyByHost.has(key) && safetyByHost.get(key) !== safety) {
      fail(`upstreams on host ${key} have different safety limits`);
    }
    safetyByHost.set(key, safety);
  }
  return {
    adminPort: raw.adminPort,
    latencyMs: raw.latencyMs ?? 0,
    publicBaseUrl: raw.publicBaseUrl ?? 'http://localhost',
    runHeader: (raw.runHeader ?? DEFAULT_RUN_HEADER).toLowerCase(),
    requireSafety: Boolean(raw.requireSafety),
    recording: normalizeRecording(raw.recording, fail),
    upstreams,
    members,
  };
}

function normalizeUpstream(name, entry, fail) {
  let url;
  try {
    url = new URL(entry.url);
  } catch {
    fail(`upstream ${name} needs a valid url`);
  }
  const method = (entry.method ?? 'POST').toUpperCase();
  if (![ 'GET', 'POST' ].includes(method)) {
    fail(`upstream ${name}: method must be GET or POST`);
  }
  const headers = Object.fromEntries(Object.entries(entry.headers ?? {})
    .map(([ header, value ]) => [ header.toLowerCase(), String(value) ]));
  if (entry.timeoutParameter && (typeof entry.timeoutParameter.name !== 'string' ||
    !/\{m?s\}/u.test(entry.timeoutParameter.value ?? ''))) {
    fail(`upstream ${name}: timeoutParameter needs a name and a value with {ms} or {s}`);
  }
  // Pass-through upstreams forward the client's requests and the upstream's responses unchanged (method, headers,
  // body), as a client would send and see them without the proxy; their service description is the upstream's own.
  const passThrough = Boolean(entry.passThrough);
  const serviceDescription = entry.serviceDescription ?? (passThrough ? 'passthrough' : 'generated');
  if (![ 'generated', 'passthrough' ].includes(serviceDescription)) {
    fail(`upstream ${name}: serviceDescription must be generated or passthrough`);
  }
  if (passThrough && serviceDescription !== 'passthrough') {
    fail(`upstream ${name}: a pass-through upstream passes its service description through`);
  }
  let methodFallback;
  if (entry.methodFallback) {
    // An upstream that refuses POST requests: a POST refused with this status is sent again once as a GET.
    methodFallback = { status: entry.methodFallback.status ?? 403, from: 'POST', to: 'GET' };
    if (!passThrough || !Number.isInteger(methodFallback.status)) {
      fail(`upstream ${name}: methodFallback needs a pass-through upstream and a status code`);
    }
  }
  // Other URLs that the upstream's service description gives for the endpoint (such as the Wikidata Query Service's
  // Blazegraph path): mapped to the member's URL as the upstream's own URL is.
  const endpointAliases = entry.endpointAliases ?? [];
  if (!Array.isArray(endpointAliases) || endpointAliases.some(alias => !URL.canParse(alias)) || (endpointAliases.length > 0 && !passThrough)) {
    fail(`upstream ${name}: endpointAliases needs a pass-through upstream and a list of URLs`);
  }
  // The path of the member's URL after its profile (and mode). A pass-through member keeps its endpoint's path: Comunica
  // recognises a SPARQL endpoint without a usable service description only by a path that ends in /sparql, so a
  // member's URL must end as its endpoint's does for Comunica to behave as it does in the wild.
  const memberPath = entry.memberPath ?? (passThrough ? url.pathname : '/sparql');
  if (typeof memberPath !== 'string' || !memberPath.startsWith('/')) {
    fail(`upstream ${name}: memberPath must start with /`);
  }
  // A local store behind the proxy: a request that fails on a broken connection, before any response, is sent once
  // more (stores such as Virtuoso close idle keep-alive connections). Never for live endpoints, which must see every
  // request exactly as the client sent it.
  const socketRetry = Boolean(entry.socketRetry);
  // Remove inline data blocks without variables and with one empty row, which some stores reject (sparql.mjs).
  const rewriteEmptyValues = Boolean(entry.rewriteEmptyValues);
  if (passThrough && (socketRetry || rewriteEmptyValues)) {
    fail(`upstream ${name}: a pass-through upstream gets the client's requests unchanged (no socketRetry or rewriteEmptyValues)`);
  }
  const policy = entry.policy ? normalizePolicy(name, entry.policy, fail) : undefined;
  const safety = entry.safety ? normalizeSafety(name, entry.safety, headers, fail, passThrough) : undefined;
  return {
    name,
    url: url.href,
    host: url.host,
    method,
    headers,
    accept: entry.accept ?? {},
    timeoutParameter: entry.timeoutParameter,
    serviceDescription,
    passThrough,
    methodFallback,
    endpointAliases,
    memberPath,
    socketRetry,
    rewriteEmptyValues,
    policy,
    safety,
  };
}

function normalizePolicy(name, policy, fail) {
  if (!Array.isArray(policy.restrictions)) {
    fail(`upstream ${name}: policy needs a list of restrictions`);
  }
  for (const restriction of policy.restrictions) {
    validateRestriction(restriction, `upstream ${name} policy`);
  }
  return {
    source: policy.source,
    retrieved: policy.retrieved,
    file: policy.file,
    status: policy.status,
    restrictions: policy.restrictions,
    observations: policy.observations ?? [],
  };
}

function normalizeSafety(name, safety, headers, fail, passThrough = false) {
  const positive = (value, field) => {
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      fail(`upstream ${name}: safety.${field} must be a positive number`);
    }
    return value;
  };
  let rate;
  if (safety.rate) {
    rate = {
      maxValue: positive(safety.rate.maxValue, 'rate.maxValue'),
      windowMs: durationToMs(safety.rate.windowDuration),
    };
    if (rate.maxValue === undefined || rate.windowMs === undefined) {
      fail(`upstream ${name}: safety.rate needs a maxValue and a windowDuration`);
    }
  }
  let breaker;
  if (safety.breaker) {
    breaker = {
      statuses: safety.breaker.statuses ?? BREAKER_STATUSES,
      threshold: positive(safety.breaker.threshold ?? 5, 'breaker.threshold'),
      windowMs: durationToMs(safety.breaker.windowDuration ?? 'PT1M'),
    };
    if (breaker.windowMs === undefined) {
      fail(`upstream ${name}: invalid safety.breaker.windowDuration`);
    }
  }
  // A pass-through upstream forwards the client's own User-Agent, which the harness sets for every engine.
  const requireUserAgent = safety.requireUserAgent ?? !passThrough;
  if (requireUserAgent && !headers['user-agent']) {
    fail(`upstream ${name}: safety limits require a user-agent header that identifies the benchmark`);
  }
  const budgetWindowMs = durationToMs(safety.budgetWindowDuration);
  if (safety.budgetWindowDuration !== undefined && budgetWindowMs === undefined) {
    fail(`upstream ${name}: invalid safety.budgetWindowDuration`);
  }
  return {
    rate,
    concurrency: positive(safety.concurrency, 'concurrency'),
    budget: positive(safety.budget, 'budget'),
    budgetWindowMs,
    maxWaitMs: positive(safety.maxWaitMs ?? 60_000, 'maxWaitMs'),
    breaker,
    requireUserAgent,
  };
}

function normalizeRecording(recording, fail) {
  const mode = recording?.mode ?? 'off';
  if (![ 'off', 'record', 'replay' ].includes(mode)) {
    fail('recording.mode must be off, record or replay');
  }
  if (mode !== 'off' && !recording.dir) {
    fail('recording needs a dir');
  }
  return { mode, dir: recording?.dir, maxBytes: recording?.maxBytes ?? 64 * 1024 * 1024 };
}

/**
 * Normalize a URL for comparison: lowercase scheme and host, default ports dropped.
 * Paths are kept as they are, but a trailing slash is ignored, as endpoints are commonly referred to both ways.
 * @param {string} url
 */
export function normalizeEndpointUrl(url) {
  const parsed = new URL(url);
  parsed.hash = '';
  const href = parsed.href;
  return href.endsWith('/') && parsed.pathname !== '/' ? href.slice(0, -1) : href;
}

/**
 * Find the member that stands for an endpoint URL: its upstream URL or one of its aliases.
 * @param {object} config A normalized configuration.
 * @param {string} url
 * @returns {object | undefined} The member.
 */
export function memberForUrl(config, url) {
  const target = normalizeEndpointUrl(url);
  const matches = Object.values(config.members).filter(member =>
    [ member.upstream.url, ...member.aliases ].some(candidate => normalizeEndpointUrl(candidate) === target));
  if (matches.length > 1) {
    throw new Error(`${url} matches several endpoints: ${matches.map(member => member.name).join(', ')}`);
  }
  return matches[0];
}

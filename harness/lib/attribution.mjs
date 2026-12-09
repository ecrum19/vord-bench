/**
 * Failure attribution (PLAN-FEDSHOP.md §5.9): for a failed or incomplete run, the member, and its archetype, that
 * made it fail; and, for identified access, which members received the client's contact.
 * Both are derived from the proxy's statistics of the run (GET /stats?run=<id>), whose byEndpoint field holds, per
 * member, its requests, the requests that identified the client, the time spent waiting in the emulation and for
 * the safety layer (the shared store's load, not a restriction), and the first failure of every kind (vord-proxy.mjs,
 * failureKind).
 */
import { restrictionsFor } from '../../proxy/lib/profiles.mjs';

/**
 * The archetype of a member under a profile: its archetype in a mix, the archetype of an archetype-<id> profile,
 * or undefined (other profiles).
 * @param {object} profile A resolved profile (lib/archetypes.mjs, resolveProfiles).
 * @param {string} member
 */
export function archetypeOf(profile, member) {
  return profile?.assignment?.[member] ?? profile?.archetype;
}

/**
 * Whether a run failed or is incomplete: it did not end normally, or it misses expected results or has extra ones.
 * @param {object} result A run's result (run-query.mjs).
 */
export function isIncomplete(result) {
  return result.status !== 'ok' ||
    (result.expected !== undefined && result.matched < result.expected) ||
    result.extra > 0;
}

/**
 * Attribute a failed or incomplete run to the first member that ended a query or answered it partly: the earliest
 * fatal status (such as 403, 413, 500 or 504) or partial answer (empty under load, truncated, cut off). Without
 * one, the earliest 429 or 503 (which the engine may have retried in vain); then the earliest refusal of the proxy's
 * safety layer; and for a run that timed out without any of these, the member where its requests waited longest
 * (queues and tarpit delays).
 * @param {object} result A run's result.
 * @param {object} server The proxy's statistics of the run.
 * @param {object} profile The resolved profile of the run.
 * @returns {object | undefined} Undefined for a complete run; { member: null } if no member stands out.
 */
export function attributeFailure(result, server, profile) {
  if (!isIncomplete(result)) {
    return undefined;
  }
  const endpoints = Object.entries(server?.byEndpoint ?? {});
  const candidates = endpoints.flatMap(([ member, stats ]) =>
    Object.entries(stats.first ?? {}).map(([ kind, first ]) => ({ member, kind, ...first })));
  const earliest = kinds => candidates.filter(candidate => kinds.includes(candidate.kind))
    .sort((a, b) => a.at - b.at || a.member.localeCompare(b.member))[0];
  const first = earliest([ 'fatal', 'partial' ]) ?? earliest([ 'throttled' ]) ?? earliest([ 'safety' ]);
  if (first) {
    return {
      member: first.member,
      archetype: archetypeOf(profile, first.member),
      kind: first.kind,
      status: first.status,
      reason: first.reason,
    };
  }
  const delayed = endpoints.filter(([ , stats ]) => stats.queuedMs > 0)
    .sort(([ a, statsA ], [ b, statsB ]) => statsB.queuedMs - statsA.queuedMs || a.localeCompare(b))[0];
  if (result.status === 'timeout' && delayed) {
    return { member: delayed[0], archetype: archetypeOf(profile, delayed[0]), kind: 'delayed', queuedMs: delayed[1].queuedMs };
  }
  return { member: null };
}

/**
 * Which members received the client's contact, and which required it (an IdentificationRestriction).
 * @param {object} server The proxy's statistics of the run.
 * @param {object} profile The resolved profile of the run.
 * @param {string[]} members The members that the run queried.
 */
export function contactDisclosure(server, profile, members) {
  const required = members.filter(member => restrictionsFor(profile, member)
    .some(restriction => restriction.type === 'IdentificationRestriction'));
  const received = Object.entries(server?.byEndpoint ?? {})
    .filter(([ member, stats ]) => members.includes(member) && stats.identified > 0)
    .map(([ member ]) => member);
  return {
    received: received.length,
    required: required.length,
    receivedNotRequired: received.filter(member => !required.includes(member)).length,
    requiredNotReceived: required.filter(member => !received.includes(member)).length,
  };
}

/**
 * A short description of an attribution, for the harness's progress lines.
 * @param {object | undefined} attribution
 */
export function describeAttribution(attribution) {
  if (!attribution) {
    return '';
  }
  if (!attribution.member) {
    return ' [no member stands out]';
  }
  const what = attribution.kind === 'delayed' ?
    `waited ${(attribution.queuedMs / 1_000).toFixed(1)} s` :
    `${attribution.kind} ${attribution.status}${attribution.reason ? ` ${attribution.reason}` : ''}`;
  return ` [first: ${attribution.member}${attribution.archetype ? ` (${attribution.archetype})` : ''}, ${what}]`;
}

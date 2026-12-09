import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { archetypeOf, attributeFailure, contactDisclosure, describeAttribution, isIncomplete } from '../harness/lib/attribution.mjs';

const identified = { id: 'id', type: 'IdentificationRestriction', identificationHeader: 'From', identificationFormat: 'EmailAddress', hardRestriction: true };
const rate = { id: 'rate', type: 'RateRestriction', metric: 'requestsPerWindow', maxValue: 5, windowDuration: 'PT1S', hardRestriction: true };

// A resolved mix: vendor0 requires identification, vendor1 is rate limited, ratingsite0 is open.
const PROFILE = {
  id: 'mix',
  assignment: { vendor0: 'identified-email', vendor1: 'wikidata', ratingsite0: 'open' },
  endpoints: { vendor0: [ identified ], vendor1: [ rate ], ratingsite0: []},
};

const member = (first = {}, fields = {}) => ({ requests: 3, byStatus: {}, identified: 0, queuedMs: 0, first, ...fields });

describe('failure attribution', () => {
  const failed = { status: 'error' };

  it('leaves complete runs alone', () => {
    assert.equal(isIncomplete({ status: 'ok', expected: 3, matched: 3, extra: 0 }), false);
    assert.equal(isIncomplete({ status: 'ok', expected: 3, matched: 2, extra: 0 }), true);
    assert.equal(isIncomplete({ status: 'ok', expected: 3, matched: 3, extra: 1 }), true);
    assert.equal(isIncomplete({ status: 'timeout' }), true);
    assert.equal(attributeFailure({ status: 'ok', expected: 1, matched: 1, extra: 0 }, { byEndpoint: { vendor0: member({ fatal: { at: 1, status: 403 }}) }}, PROFILE), undefined);
  });

  it('blames the earliest fatal status or partial answer', () => {
    const server = { byEndpoint: {
      vendor0: member({ fatal: { at: 30, status: 403, reason: 'identification' }, throttled: { at: 5, status: 429 }}),
      vendor1: member({ partial: { at: 20, status: 200, reason: 'result-size' }}),
      ratingsite0: member({ safety: { at: 1, status: 503, reason: 'safety-concurrency' }}),
    }};
    assert.deepEqual(attributeFailure(failed, server, PROFILE),
      { member: 'vendor1', archetype: 'wikidata', kind: 'partial', status: 200, reason: 'result-size' });
  });

  it('falls back to the earliest throttled request, then to the safety layer', () => {
    const throttled = { byEndpoint: {
      vendor1: member({ throttled: { at: 9, status: 429, reason: 'rate' }}),
      vendor0: member({ throttled: { at: 4, status: 503 }}),
      ratingsite0: member({ safety: { at: 1, status: 503, reason: 'safety-concurrency' }}),
    }};
    assert.equal(attributeFailure(failed, throttled, PROFILE).member, 'vendor0');
    const safety = { byEndpoint: { ratingsite0: member({ safety: { at: 1, status: 503, reason: 'safety-concurrency' }}) }};
    assert.deepEqual(attributeFailure(failed, safety, PROFILE),
      { member: 'ratingsite0', archetype: 'open', kind: 'safety', status: 503, reason: 'safety-concurrency' });
  });

  it('blames the member where a run that timed out waited longest', () => {
    const server = { byEndpoint: { vendor0: member({}, { queuedMs: 4_000 }), vendor1: member({}, { queuedMs: 90_000 }) }};
    const attribution = attributeFailure({ status: 'timeout' }, server, PROFILE);
    assert.deepEqual(attribution, { member: 'vendor1', archetype: 'wikidata', kind: 'delayed', queuedMs: 90_000 });
    assert.equal(describeAttribution(attribution), ' [first: vendor1 (wikidata), waited 90.0 s]');
    // Only for timeouts; and with nothing to blame, no member.
    assert.deepEqual(attributeFailure(failed, server, PROFILE), { member: null });
    assert.deepEqual(attributeFailure(failed, undefined, PROFILE), { member: null });
    assert.equal(describeAttribution({ member: null }), ' [no member stands out]');
    assert.equal(describeAttribution(undefined), '');
  });

  it('describes attributions and the archetypes of single-archetype profiles', () => {
    assert.equal(archetypeOf({ id: 'archetype-tarpit', archetype: 'tarpit' }, 'vendor3'), 'tarpit');
    assert.equal(archetypeOf({ id: 'P0-none' }, 'vendor3'), undefined);
    assert.equal(describeAttribution({ member: 'vendor0', archetype: 'identified-email', kind: 'fatal', status: 403, reason: 'identification' }),
      ' [first: vendor0 (identified-email), fatal 403 identification]');
  });
});

describe('contact disclosure', () => {
  it('compares the members that received the contact with those that required it', () => {
    const server = { byEndpoint: {
      vendor0: member({}, { identified: 2 }),
      ratingsite0: member({}, { identified: 1 }),
      vendor1: member(),
      // Not queried by the run.
      vendor9: member({}, { identified: 1 }),
    }};
    assert.deepEqual(contactDisclosure(server, PROFILE, [ 'vendor0', 'vendor1', 'ratingsite0' ]),
      { received: 2, required: 1, receivedNotRequired: 1, requiredNotReceived: 0 });
    assert.deepEqual(contactDisclosure({ byEndpoint: {}}, PROFILE, [ 'vendor0', 'vendor1' ]),
      { received: 0, required: 1, receivedNotRequired: 0, requiredNotReceived: 1 });
  });
});

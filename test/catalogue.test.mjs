import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { MEMBER_IRI_PREFIX, buildSetups, limitInfo, triplePatterns, wrapTargetParts } from '../harness/lib/catalogue.mjs';
import { ROOT } from '../harness/lib/config.mjs';
import { querySet, querySlug } from '../suites/realworld/import-catalogue.mjs';

/**
 * sparqljs, from the Comunica checkout (COMUNICA_DIR, or the realworld suite's), or undefined if it is not there.
 */
function findSparqljs() {
  for (const dir of [ process.env.COMUNICA_DIR, '../comunica-vord-ed710f35f1', '../comunica-vord-dev', '../comunica-vord' ]) {
    if (dir && existsSync(join(resolve(ROOT, dir), 'node_modules', 'sparqljs'))) {
      return createRequire(join(resolve(ROOT, dir), 'package.json'))('sparqljs');
    }
  }
  return undefined;
}
const sparqljs = findSparqljs();
const skip = sparqljs ? false : 'sparqljs is not available (build the Comunica fork)';

const A = 'http://a.example/sparql';
const B = 'http://b.example/sparql';
const MEMBERS = { [A]: 'a', [B]: 'b', 'http://t.example/sparql': 't' };
const memberOf = url => MEMBERS[url];
const build = query => buildSetups({ query, target: 't', memberOf, sparqljs });
const parse = text => new sparqljs.Parser().parse(text);

describe('query set-ups of the catalogue', { skip }, () => {
  it('wraps the target\'s part in a SERVICE clause and names every SERVICE after its member', () => {
    const built = build(`SELECT * WHERE { ?s <urn:p> ?o . SERVICE <${A}> { ?o <urn:q> ?x } }`);
    assert.deepEqual(built.members, [ 't', 'a' ]);
    const text = built.setups['client-service'].query;
    assert.match(text, new RegExp(`SERVICE <${MEMBER_IRI_PREFIX}t>`, 'u'));
    assert.match(text, new RegExp(`SERVICE <${MEMBER_IRI_PREFIX}a>`, 'u'));
    assert.doesNotMatch(text, /a\.example/u);
    assert.equal(built.setups['endpoint-side'].query.includes(A), true);
    assert.deepEqual(built.checks['client-service'], { triplePatterns: 2, preserved: true, allServicesAreMembers: true });
  });

  it('removes the SERVICE clauses without SERVICE, and lists every member as a source', () => {
    const built = build(`SELECT * WHERE { ?s <urn:p> ?o . SERVICE <${A}> { ?o <urn:q> ?x } SERVICE <${B}> { ?x <urn:r> ?y } }`);
    const text = built.setups['client-no-service'].query;
    assert.doesNotMatch(text, /SERVICE/u);
    assert.deepEqual(built.setups['client-no-service'].sources, [ 't', 'a', 'b' ]);
    assert.equal(built.checks['client-no-service'].preserved, true);
  });

  it('keeps FILTERs and BINDs client-side, and VALUES with the target\'s triple patterns', () => {
    const ast = parse(`SELECT * WHERE { VALUES ?s { <urn:s> } ?s <urn:p> ?o . BIND(1 AS ?one) SERVICE <${A}> { ?o <urn:q> ?x } FILTER(?x > 1) }`);
    const wrapped = wrapTargetParts(ast.where, { termType: 'NamedNode', value: 'urn:t' });
    assert.deepEqual(wrapped.map(pattern => pattern.type), [ 'service', 'bind', 'service', 'filter' ]);
    assert.deepEqual(wrapped[0].patterns.map(pattern => pattern.type), [ 'values', 'bgp' ]);
  });

  it('wraps only the body of an OPTIONAL whose left side includes a SERVICE clause, keeping its FILTER outside', () => {
    const ast = parse(`SELECT * WHERE { SERVICE <${A}> { ?s <urn:q> ?x } OPTIONAL { ?s <urn:p> ?o FILTER(?x = ?o) } }`);
    const wrapped = wrapTargetParts(ast.where, { termType: 'NamedNode', value: 'urn:t' });
    assert.deepEqual(wrapped.map(pattern => pattern.type), [ 'service', 'optional' ]);
    // The FILTER stays in the OPTIONAL, outside the SERVICE clause, where it can see ?x of the left side.
    assert.deepEqual(wrapped[1].patterns.map(pattern => pattern.type), [ 'filter', 'service' ]);
    assert.equal(wrapped[1].patterns[1].name.value, 'urn:t');
  });

  it('keeps an OPTIONAL with its left side when both belong to the target', () => {
    const ast = parse(`SELECT * WHERE { ?s <urn:p> ?o OPTIONAL { ?s <urn:r> ?z } SERVICE <${A}> { ?o <urn:q> ?x } }`);
    const wrapped = wrapTargetParts(ast.where, { termType: 'NamedNode', value: 'urn:t' });
    assert.deepEqual(wrapped.map(pattern => pattern.type), [ 'service', 'service' ]);
    assert.deepEqual(wrapped[0].patterns.map(pattern => pattern.type), [ 'bgp', 'optional' ]);
  });

  it('recurses into subqueries and SERVICE clauses inside OPTIONAL', () => {
    const built = build(`SELECT * WHERE { { SELECT ?s WHERE { ?s <urn:p> ?o } LIMIT 5 } OPTIONAL { ?s <urn:r> ?z SERVICE <${A}> { ?z <urn:q> ?x } } }`);
    assert.equal(built.checks['client-service'].preserved, true);
    assert.deepEqual(built.limit, { top: null, nondeterministic: true });
  });

  it('knows how LIMIT affects the answers', () => {
    assert.deepEqual(limitInfo(parse('SELECT * WHERE { ?s ?p ?o } ORDER BY ?s LIMIT 3')), { top: 3, nondeterministic: false });
    assert.deepEqual(limitInfo(parse('SELECT * WHERE { ?s ?p ?o } LIMIT 3')), { top: 3, nondeterministic: true });
    assert.deepEqual(limitInfo(parse('SELECT * WHERE { ?s ?p ?o }')), { top: null, nondeterministic: false });
  });

  it('accepts SERVICE without a space, and refuses unknown endpoints', () => {
    assert.deepEqual(build(`SELECT * WHERE { ?s <urn:p> ?o SERVICE<${A}> { ?o <urn:q> ?x } }`).members, [ 't', 'a' ]);
    assert.throws(() => build('SELECT * WHERE { ?s <urn:p> ?o SERVICE <http://unknown.example/sparql> { ?o <urn:q> ?x } }'), /not a member/u);
  });

  it('collects triple patterns, including property paths', () => {
    assert.equal(triplePatterns(parse('SELECT * WHERE { ?s <urn:p>/<urn:q>* ?o . ?o a <urn:C> }')).length, 2);
  });
});

describe('catalogue import', () => {
  it('sorts queries into sets', () => {
    assert.equal(querySet({ status: 'working' }, { outcome: 'ok', resultCount: 3 }), 'core');
    assert.equal(querySet({ status: 'needs-manual-fix' }, { outcome: 'ok', resultCount: 136_755 }), 'rescue');
    assert.equal(querySet({ status: 'needs-manual-fix' }, { outcome: 'empty', resultCount: 0 }), 'empty');
    assert.equal(querySet({ status: 'needs-manual-fix' }, { outcome: 'fails' }), 'rescue');
    assert.equal(querySlug('emi#examples013'), 'emi-examples013');
  });

  const lockPath = join(ROOT, 'suites/realworld/catalogue.lock.json');
  it('has imported the whole catalogue of the realworld suite', { skip: existsSync(lockPath) ? false : 'not imported yet' }, () => {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.deepEqual(lock.counts, { queries: 63, core: 46, empty: 2, rescue: 15 });
    assert.deepEqual(lock.errors, []);
    assert.deepEqual(lock.failedChecks, []);
    assert.match(lock.source.commit, /^[\da-f]{40}$/u);
    assert.equal(new Set(lock.queries.map(query => query.slug)).size, 63);
    const notContacted = [];
    for (const query of lock.queries) {
      const named = [ ...query.setups['client-service'].query.matchAll(new RegExp(`<${MEMBER_IRI_PREFIX}([\\w-]+)>`, 'gu')) ]
        .map(match => match[1]);
      assert.ok(named.length > 0 && named.every(member => query.members.includes(member)), query.id);
      if (!named.includes(query.target)) {
        notContacted.push(query.id);
      }
      assert.doesNotMatch(query.setups['client-no-service'].query, /SERVICE/iu, query.id);
    }
    // Query 38's target part is only BINDs, without triple patterns: with SERVICE, Comunica computes them itself.
    assert.deepEqual(notContacted, [ '38' ]);
  });
});

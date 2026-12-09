#!/usr/bin/env node
/**
 * Compute the expected results of every benchmark query directly on the unrestricted store of the full dataset.
 * Usage: node harness/ground-truth.mjs [--suite watdiv] [--force]
 * For suites whose ground truth strategy is "compute".
 *
 * Options of a suite's groundTruth:
 * - defaultGraphs "members": the store holds every member as a named graph, and a query is evaluated over the union
 *   of the graphs of the members of `scenario` (as default-graph-uri parameters, an RDF merge);
 * - warmStore: before a campaign, run.mjs evaluates every selected query once on the endpoint, to warm the store;
 * - reference { dir, batch }: FedShop's reference answers (lib/fedshop.mjs); the computed counts are checked against
 *   their distinct rows (FedShop's files repeat some rows), in reference-check.json, and the command fails if one
 *   differs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { jsonRowKey } from './lib/canonical.mjs';
import { fromRoot } from './lib/config.mjs';
import { referenceCount } from './lib/fedshop.mjs';
import { groundTruthPath, loadSuite, membersOf, readQueries } from './lib/suites.mjs';

/**
 * Evaluate a SELECT query on a SPARQL endpoint.
 * @param {string} endpoint
 * @param {string} query
 * @param {{ defaultGraphs?: string[] }} [options] The graphs whose merge is the default graph.
 * @returns {Promise<{ variables: string[], keys: string[] }>}
 */
export async function evaluate(endpoint, query, { defaultGraphs = [] } = {}) {
  const parameters = new URLSearchParams({ query });
  for (const graph of defaultGraphs) {
    parameters.append('default-graph-uri', graph);
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/sparql-results+json' },
    body: parameters.toString(),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`);
  }
  if (response.headers.get('x-sql-state')) {
    // Virtuoso's anytime queries: a partial answer, which must never become the ground truth.
    throw new Error(`partial answer (X-SQL-State ${response.headers.get('x-sql-state')})`);
  }
  const results = await response.json();
  return { variables: results.head.vars, keys: results.results.bindings.map(jsonRowKey).sort() };
}

/**
 * The default graphs of a suite's ground truth: the graphs of the members of its scenario, or none.
 * @param {object} config A loaded suite.
 */
export function groundTruthGraphs(config) {
  if (config.groundTruth.defaultGraphs !== 'members') {
    return [];
  }
  return membersOf(config, config.groundTruth.scenario).map(member => {
    const graph = config.endpoints[member].defaultGraph;
    if (!graph) {
      throw new Error(`Member ${member} has no defaultGraph for the ground truth`);
    }
    return graph;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      suite: { type: 'string', default: 'watdiv' },
      force: { type: 'boolean', default: false },
    },
  });
  const config = loadSuite(values.suite);
  if (config.groundTruth.strategy !== 'compute') {
    throw new Error(`The ground truth of suite ${config.suite} is not computed (strategy ${config.groundTruth.strategy})`);
  }
  const defaultGraphs = groundTruthGraphs(config);
  const reference = config.groundTruth.reference;
  // Ground truth is computed for all instances that any preset may select.
  const queries = readQueries(config, { templates: [], instances: Number.POSITIVE_INFINITY });
  const outDir = fromRoot(config.groundTruth.dir);
  mkdirSync(outDir, { recursive: true });
  const summary = {};
  const checks = [];
  for (const query of queries) {
    const { id } = query;
    const path = groundTruthPath(config, { id });
    const existing = existsSync(path) && !values.force ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
    // Regenerated queries keep their ID, so the ground truth is only reused for the same query and graphs.
    if (existing?.query === query.query && JSON.stringify(existing.defaultGraphs ?? []) === JSON.stringify(defaultGraphs)) {
      summary[id] = existing.count;
    } else {
      const start = performance.now();
      const { variables, keys } = await evaluate(config.groundTruth.endpoint, query.query, { defaultGraphs });
      writeFileSync(path, JSON.stringify({
        id,
        query: query.query,
        ...defaultGraphs.length > 0 ? { defaultGraphs } : {},
        variables,
        count: keys.length,
        keys,
      }));
      summary[id] = keys.length;
      process.stdout.write(`${id}: ${keys.length} results (${Math.round(performance.now() - start)} ms)\n`);
    }
    if (reference) {
      const expected = referenceCount(fromRoot(reference.dir), query, reference.batch);
      checks.push({
        id,
        count: summary[id],
        reference: expected?.distinct ?? null,
        referenceRows: expected?.rows ?? null,
        ok: expected?.distinct === summary[id],
      });
    }
  }
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  if (reference) {
    writeFileSync(join(outDir, 'reference-check.json'), `${JSON.stringify(checks, null, 2)}\n`);
    const failed = checks.filter(check => !check.ok);
    const repeated = checks.filter(check => check.referenceRows > check.reference).map(check => check.id);
    process.stdout.write(`Reference check: ${checks.length - failed.length} of ${checks.length} counts agree with the distinct rows of ${reference.dir} (batch ${reference.batch})` +
      `${repeated.length > 0 ? `; the reference repeats rows in ${repeated.join(', ')}` : ''}\n`);
    for (const check of failed) {
      process.stdout.write(`  ${check.id}: ${check.count} results, reference ${check.reference ?? 'missing'}\n`);
    }
    if (failed.length > 0) {
      process.exitCode = 1;
    }
  }
}

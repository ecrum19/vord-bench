/**
 * The analysis of a campaign of the realworld suite (PLAN-REALWORLD.md, section 6), written to <campaign>/analysis/:
 * - summary.md: outcomes, time, requests, refusals, policy violations and peak heap per set-up and engine;
 * - control.md: the control of decision 6, the endpoint-side runs of both engines side by side;
 * - references.md: the reference of every query, checked against the catalogue's expected count;
 * - rescue.md: what each set-up and engine answered for the rescue queries;
 * - runs.csv: one line per run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OUTCOMES = [ 'complete', 'complete-by-count', 'answered', 'partial', 'differs', 'wrong', 'upstream', 'error',
  'timeout', 'stalled', 'capped', 'safety', 'out-of-memory', 'skipped' ];

const readJsonl = path => existsSync(path) ?
  readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) :
  [];
const median = values => {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [ ...values ].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const sum = values => values.reduce((total, value) => total + (value ?? 0), 0);
const format = value => value === undefined ? '' : typeof value === 'number' && !Number.isInteger(value) ? value.toFixed(1) : String(value);
const table = (header, rows) => [
  `| ${header.join(' | ')} |`,
  `|${header.map(() => '---').join('|')}|`,
  ...rows.map(row => `| ${row.map(format).join(' | ')} |`),
].join('\n');
const refusedCount = run => sum(Object.values(run.refusals ?? {}).flatMap(statuses => Object.values(statuses)));

/**
 * The runs of a campaign: the last record of every run, with the outcomes that drift corrected.
 * @param {string} dir
 */
export function campaignRuns(dir) {
  const latest = new Map();
  for (const run of readJsonl(join(dir, 'runs.jsonl'))) {
    latest.set(run.runId, run);
  }
  const blocks = new Map(readJsonl(join(dir, 'blocks.jsonl')).map(block => [ block.slug, block ]));
  for (const block of blocks.values()) {
    for (const [ runId, outcome ] of Object.entries(block.adjustments ?? {})) {
      if (latest.has(runId)) {
        latest.set(runId, { ...latest.get(runId), outcome, drifted: true });
      }
    }
  }
  return { runs: [ ...latest.values() ], blocks: [ ...blocks.values() ] };
}

/**
 * Write the analysis of a campaign, and return its summary as Markdown.
 * @param {string} dir The campaign directory.
 */
export function analyzeCampaign(dir) {
  const { runs, blocks } = campaignRuns(dir);
  const out = join(dir, 'analysis');
  mkdirSync(out, { recursive: true });
  const groups = new Map();
  for (const run of runs) {
    const key = `${run.setup}\u0000${run.engine}`;
    groups.set(key, [ ...groups.get(key) ?? [], run ]);
  }
  const present = OUTCOMES.filter(outcome => runs.some(run => run.outcome === outcome));
  const summaryRows = [ ...groups.values() ].map(group => [
    group[0].setup,
    group[0].engine,
    group.length,
    ...present.map(outcome => group.filter(run => run.outcome === outcome).length),
    median(group.filter(run => run.status === 'ok').map(run => run.timeMs / 1_000)),
    median(group.map(run => run.requests?.total ?? 0)),
    sum(group.map(refusedCount)),
    sum(group.map(run => run.server?.policyViolations)),
    sum(group.map(run => run.server?.methodFallbacks)),
    sum(group.map(run => run.server?.safety)) + sum(group.map(run => run.server?.safetyDelayed)),
    Math.max(0, ...group.map(run => run.peakHeapMb ?? 0)),
  ]);
  const summary = [
    `# Campaign summary: ${runs.length} runs, ${blocks.length} queries`,
    '',
    table([ 'set-up', 'engine', 'runs', ...present, 'median time (s)', 'median requests', 'refused by endpoints',
      'broke a documented policy', 'POST retried as GET', 'safety acted', 'peak heap (MB)' ], summaryRows),
    '',
    'Outcomes: complete (the reference\'s answer), complete-by-count (LIMIT without ORDER BY), answered (no reference),',
    'partial, differs (extra rows without SERVICE), wrong, upstream (an endpoint refused or failed), error, timeout,',
    'stalled (the stall guard), capped (the request cap), safety (the backstop acted), out-of-memory, skipped.',
    `Drift: ${blocks.filter(block => block.drifted).length} queries changed during their block.`,
  ].join('\n');
  writeFileSync(join(out, 'summary.md'), `${summary}\n`);

  // The control of decision 6: endpoint-side runs of both engines.
  const endpointSide = runs.filter(run => run.setup === 'endpoint-side');
  const engines = [ ...new Set(endpointSide.map(run => run.engine)) ];
  if (engines.length === 2) {
    const [ first, second ] = engines;
    const rows = [];
    let same = 0;
    for (const slug of [ ...new Set(endpointSide.map(run => run.slug)) ]) {
      const a = endpointSide.find(run => run.slug === slug && run.engine === first);
      const b = endpointSide.find(run => run.slug === slug && run.engine === second);
      if (!a || !b) {
        continue;
      }
      const sameAnswer = a.answersHash !== undefined && a.answersHash === b.answersHash;
      same += sameAnswer && a.requests?.queries === b.requests?.queries ? 1 : 0;
      rows.push([ a.query, a.outcome, b.outcome, a.results, b.results, sameAnswer ? 'yes' : 'no',
        a.requests?.queries, b.requests?.queries, (a.timeMs ?? 0) / 1_000, (b.timeMs ?? 0) / 1_000 ]);
    }
    writeFileSync(join(out, 'control.md'), [
      `# Control: endpoint-side federation with ${first} and ${second}`,
      '',
      `Same answer and the same number of queries for ${same} of ${rows.length} queries.`,
      '',
      table([ 'query', `${first} outcome`, `${second} outcome`, `${first} rows`, `${second} rows`, 'same answer',
        `${first} queries`, `${second} queries`, `${first} time (s)`, `${second} time (s)` ], rows),
      '',
    ].join('\n'));
  }

  writeFileSync(join(out, 'references.md'), [
    '# References',
    '',
    table([ 'query', 'set', 'source', 'status', 'rows', 'expected (catalogue)', 'check', 'second reference', 'drifted' ],
      blocks.map(block => [ block.id, block.set, block.reference?.source, block.reference?.status, block.reference?.rows,
        block.expectedCount ?? '', block.catalogueCheck, block.secondReference?.rows ?? '', block.drifted ? 'yes' : '' ])),
    '',
  ].join('\n'));

  const rescue = runs.filter(run => run.set === 'rescue');
  if (rescue.length > 0) {
    writeFileSync(join(out, 'rescue.md'), [
      '# Rescue queries',
      '',
      table([ 'query', 'set-up', 'engine', 'outcome', 'rows', 'answer hash' ],
        rescue.map(run => [ run.query, run.setup, run.engine, run.outcome, run.results, run.answersHash?.slice(0, 12) ])),
      '',
    ].join('\n'));
  }

  const columns = [ 'runId', 'query', 'set', 'setup', 'engine', 'outcome', 'status', 'results', 'matched', 'expected',
    'timeMs', 'ttfrMs', 'requests', 'refused', 'policyViolations', 'methodFallbacks', 'peakHeapMb', 'peakRssMb', 'drifted' ];
  const csv = [
    columns.join(','),
    ...runs.map(run => [ run.runId, run.query, run.set, run.setup, run.engine, run.outcome, run.status, run.results,
      run.matched, run.expected, run.timeMs, run.ttfrMs, run.requests?.total, refusedCount(run), run.server?.policyViolations,
      run.server?.methodFallbacks, run.peakHeapMb, run.peakRssMb, run.drifted ? 1 : 0 ]
      .map(value => value === undefined ? '' : JSON.stringify(value)).join(',')),
  ].join('\n');
  writeFileSync(join(out, 'runs.csv'), `${csv}\n`);
  return summary;
}

/**
 * FedShop's workload and reference answers (the fedshop suite; PLAN-FEDSHOP.md).
 *
 * fedshop-workload.txt holds FedShop's 120 instantiated queries, 12 templates (q01–q12) of 10 instances each, as the
 * output of `tail` over their files: every query follows a header line such as
 *   ==> /GDD/RSFB/experiments/bsbm/benchmark/generation/q01/instance_0/injected.sparql <==
 * The file starts with a byte-order mark and has CRLF line ends.
 * gen-model.zip holds FedShop's answer to every instance per batch, as CSV without term types:
 *   benchmark/generation/<template>/instance_<i>/batch_<b>/results.csv
 * These files can repeat a row, although every template is SELECT DISTINCT (at batch 0, 8 of the 110 kept instances
 * do, none of them an instance 0): they seem to hold one row per assignment of sources, with the sources left out.
 * So answers are compared with the distinct rows.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HEADER = /^==> (.*?) <==$/mu;

/**
 * Parse FedShop's workload file.
 * @param {string} text
 * @returns {{ id: string, template: string, instance: number, query: string, source: string }[]}
 *   In the order of the file; the id is `<template>-<instance>`, as for WatDiv.
 */
export function parseWorkload(text) {
  const parts = text.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n').split(new RegExp(HEADER.source, 'gmu'));
  const queries = [];
  // split() with a capturing group alternates: text before the first header, then header path and query text.
  for (let i = 1; i < parts.length; i += 2) {
    const match = /\/(q\d+)\/instance_(\d+)\//u.exec(parts[i]);
    if (!match) {
      throw new Error(`FedShop workload: cannot read the template and instance of ${parts[i]}`);
    }
    queries.push({
      id: `${match[1]}-${Number(match[2])}`,
      template: match[1],
      instance: Number(match[2]),
      query: parts[i + 1].trim(),
      source: parts[i],
    });
  }
  if (queries.length === 0) {
    throw new Error('FedShop workload: no queries found');
  }
  return queries;
}

/**
 * Select queries of the workload: the first `instances` instances (by instance number) of every selected template.
 * Templates in `exclude` are left out unless they are selected by name.
 * @param {ReturnType<typeof parseWorkload>} queries
 * @param {{ templates?: string[], instances?: number, exclude?: string[] }} selection
 */
export function selectWorkload(queries, { templates = [], instances = 1, exclude = [] } = {}) {
  const available = [ ...new Set(queries.map(query => query.template)) ].sort();
  for (const template of templates) {
    if (!available.includes(template)) {
      throw new Error(`Unknown FedShop template ${template}; available: ${available.join(', ')}`);
    }
  }
  const chosen = templates.length > 0 ? templates : available.filter(template => !exclude.includes(template));
  return chosen.flatMap(template => queries
    .filter(query => query.template === template)
    .sort((a, b) => a.instance - b.instance)
    .slice(0, instances));
}

/**
 * The rows of a CSV text, without its header and empty lines, each as its raw text. Quoted fields may contain
 * commas, quotes and line breaks.
 * @param {string} text
 * @returns {string[]}
 */
export function csvRows(text) {
  const rows = [];
  let row = '';
  let quoted = false;
  for (const char of text.replace(/^\uFEFF/u, '')) {
    if (char === '"') {
      quoted = !quoted;
    }
    if (char === '\n' && !quoted) {
      rows.push(row);
      row = '';
    } else if (char !== '\r' || quoted) {
      row += char;
    }
  }
  rows.push(row);
  return rows.filter(line => line !== '').slice(1);
}

/**
 * The number of rows in a CSV text, without its header.
 * @param {string} text
 */
export function countCsvRows(text) {
  return csvRows(text).length;
}

/**
 * The path of FedShop's reference answer to a query instance at a batch.
 * @param {string} dir The generation directory (benchmark/generation of gen-model.zip).
 * @param {{ template: string, instance: number }} query
 * @param {number} batch
 */
export function referencePath(dir, { template, instance }, batch) {
  return join(dir, template, `instance_${instance}`, `batch_${batch}`, 'results.csv');
}

/**
 * The number of rows and of distinct rows in FedShop's reference answer, or undefined if it is missing.
 * @param {string} dir
 * @param {{ template: string, instance: number }} query
 * @param {number} batch
 * @returns {{ rows: number, distinct: number } | undefined}
 */
export function referenceCount(dir, query, batch) {
  const path = referencePath(dir, query, batch);
  if (!existsSync(path)) {
    return undefined;
  }
  const rows = csvRows(readFileSync(path, 'utf8'));
  return { rows: rows.length, distinct: new Set(rows).size };
}

import { scanAll } from './scanner.mjs';

const PROLOGUE = /^(?:\s+|#[^\n]*\n|PREFIX\s+[\w.-]*:\s*<[^>]*>|BASE\s*<[^>]*>)*/iu;

/**
 * Determine the form of a SPARQL query.
 * @param {string} query
 * @returns {'SELECT' | 'ASK' | 'CONSTRUCT' | 'DESCRIBE' | undefined}
 */
export function getQueryForm(query) {
  const rest = query.replace(PROLOGUE, '');
  const match = /^(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/iu.exec(rest);
  return match ? match[1].toUpperCase() : undefined;
}

/**
 * An inline data block without variables and with exactly one (empty) row, such as Comunica's `VALUES( ){ ( ) }`.
 * It joins with every solution and changes none, so removing it leaves the query's answers unchanged.
 * Blocks without rows (`VALUES () {}`, which match nothing) and blocks with several empty rows (which multiply
 * solutions) are not matched.
 */
const EMPTY_VALUES = /\bVALUES\s*\(\s*\)\s*\{\s*\(\s*\)\s*\}/giu;

/**
 * Remove the inline data blocks without variables and with one empty row (EMPTY_VALUES), which some stores reject
 * (Virtuoso 7.2.13 answers them with a 500: "SQ200: No table DB.DBA.SPARQL_BINDINGS_VIEW_C_0").
 * @param {string} query
 * @returns {{ query: string, removed: number }}
 */
export function removeEmptyValues(query) {
  let removed = 0;
  const rewritten = query.replaceAll(EMPTY_VALUES, () => {
    removed++;
    return ' ';
  });
  return { query: removed > 0 ? rewritten : query, removed };
}

/**
 * The media type the proxy requests from the upstream store for a query form.
 * @param {string | undefined} form
 */
export function upstreamAccept(form) {
  return form === 'CONSTRUCT' || form === 'DESCRIBE' ? 'application/n-triples' : 'application/sparql-results+json';
}

/**
 * Count the results of a complete response body, and truncate them to a limit.
 * Supports the formats of the streaming scanners (scanner.mjs): SPARQL JSON, XML, TSV and CSV, N-Triples and N-Quads.
 * @param {string} body
 * @param {string} contentType
 * @param {number | undefined} limit
 * @returns {{ body: string, rows: number | undefined, truncated: boolean }}
 */
export function truncateResults(body, contentType, limit) {
  return scanAll(body, contentType, limit);
}

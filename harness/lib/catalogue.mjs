/**
 * The query set-ups of the realworld suite, built from the federated queries of the SIB catalogue
 * (PLAN-REALWORLD.md, section 3). Every query of the catalogue has a target endpoint and SERVICE clauses:
 *
 * - endpoint-side: the original query, sent whole to the target endpoint, which runs the SERVICE clauses itself;
 * - client-service: Comunica federates. Every part of the query outside SERVICE is wrapped in a SERVICE clause for
 *   the target, and every SERVICE IRI names a federation member (urn:vord-bench:member:<name>), which the harness
 *   replaces with the member's proxy URL. Comunica gets no default sources, so that it evaluates the SERVICE clauses
 *   itself instead of passing the whole query to a single source.
 * - client-no-service: Comunica federates and selects sources itself. Every SERVICE clause is replaced by its body,
 *   and the sources are the target and every SERVICE endpoint of the query.
 *
 * The transformations work on the sparqljs syntax tree, which the caller parses and generates (sparqljs is taken
 * from the Comunica checkout, so that vord-bench needs no dependencies of its own).
 */

export const SETUPS = [ 'endpoint-side', 'client-service', 'client-no-service' ];
export const MEMBER_IRI_PREFIX = 'urn:vord-bench:member:';
/** The version of the transformations; part of the catalogue lock, so that changes are visible. */
export const TRANSFORM_VERSION = 1;

/**
 * The placeholder IRI of a federation member in the client-service set-up.
 * @param {string} name
 */
export function memberIri(name) {
  return `${MEMBER_IRI_PREFIX}${name}`;
}

const isObject = value => value !== null && typeof value === 'object';

/**
 * Whether a part of a syntax tree contains a node of a type, at any depth.
 * @param {unknown} node
 * @param {(node: object) => boolean} test
 */
function containsNode(node, test) {
  if (Array.isArray(node)) {
    return node.some(child => containsNode(child, test));
  }
  if (!isObject(node)) {
    return false;
  }
  if (test(node)) {
    return true;
  }
  return Object.values(node).some(child => isObject(child) && containsNode(child, test));
}

export const containsService = node => containsNode(node, child => child.type === 'service');
const containsTriples = node => containsNode(node, child => child.type === 'bgp' && child.triples.length > 0);

/**
 * The IRIs of all SERVICE clauses, in order of appearance (with duplicates removed).
 * @param {object} ast
 */
export function serviceIris(ast) {
  const iris = [];
  const visit = node => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isObject(node)) {
      return;
    }
    if (node.type === 'service') {
      if (node.name.termType !== 'NamedNode') {
        throw new Error('SERVICE with a variable is not supported');
      }
      iris.push(node.name.value);
    }
    Object.values(node).forEach(child => isObject(child) && visit(child));
  };
  visit(ast.where);
  return [ ...new Set(iris) ];
}

/**
 * Copy a syntax tree, replacing every node that `replace` returns a value for.
 * @param {unknown} node
 * @param {(node: object) => object | undefined} replace
 */
function mapTree(node, replace) {
  if (Array.isArray(node)) {
    return node.map(child => mapTree(child, replace));
  }
  if (!isObject(node) || node.termType) {
    // Terms are kept as they are.
    return node;
  }
  const replaced = replace(node);
  if (replaced !== undefined) {
    return replaced;
  }
  return Object.fromEntries(Object.entries(node).map(([ key, value ]) => [ key, mapTree(value, replace) ]));
}

const namedNode = value => ({ termType: 'NamedNode', value });
const hasClientSidePart = patterns => patterns.some(pattern => pattern.type !== 'filter');

/**
 * Wrap the parts of a group that the target evaluates (the maximal parts without SERVICE that contain triple
 * patterns) in a SERVICE clause for the target. FILTERs (which apply to the whole group), BINDs (which close the part
 * before them) and the patterns that contain SERVICE clauses stay outside, so the query keeps its semantics.
 * @param {object[]} patterns The patterns of a group.
 * @param {object} target The IRI of the target.
 */
export function wrapTargetParts(patterns, target) {
  const result = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length === 0) {
      return;
    }
    if (containsTriples(buffer)) {
      result.push({ type: 'service', name: target, silent: false, patterns: buffer });
    } else {
      // VALUES or nested groups without triple patterns stay client-side.
      result.push(...buffer);
    }
    buffer = [];
  };
  for (const pattern of patterns) {
    if (pattern.type === 'filter') {
      result.push(pattern);
    } else if (pattern.type === 'bind') {
      flush();
      result.push(pattern);
    } else if (containsService(pattern)) {
      flush();
      result.push(wrapServiceContaining(pattern, target));
    } else if ((pattern.type === 'optional' || pattern.type === 'minus') && hasClientSidePart(result)) {
      // Its left side includes parts outside the buffer: it cannot join the buffer, so only its body is wrapped,
      // and its FILTERs stay outside the SERVICE clause, where they can see the left side.
      flush();
      result.push({ ...pattern, patterns: wrapTargetParts(pattern.patterns, target) });
    } else {
      buffer.push(pattern);
    }
  }
  flush();
  return result;
}

function wrapServiceContaining(pattern, target) {
  switch (pattern.type) {
    case 'service':
      return pattern;
    case 'group':
    case 'optional':
    case 'minus':
      return { ...pattern, patterns: wrapTargetParts(pattern.patterns, target) };
    case 'union':
      return {
        ...pattern,
        patterns: pattern.patterns.map(branch => branch.type === 'group' ?
          { ...branch, patterns: wrapTargetParts(branch.patterns, target) } :
          { type: 'group', patterns: wrapTargetParts([ branch ], target) }),
      };
    case 'query':
      return { ...pattern, where: wrapTargetParts(pattern.where, target) };
    default:
      throw new Error(`A ${pattern.type} pattern that contains SERVICE is not supported`);
  }
}

/**
 * Replace every SERVICE clause by a group with its body.
 * @param {object} ast
 */
export function removeServices(ast) {
  const replace = node => node.type === 'service' ?
    { type: 'group', patterns: mapTree(node.patterns, replace) } :
    undefined;
  return { ...ast, where: mapTree(ast.where, replace) };
}

/**
 * Rename the IRIs of SERVICE clauses.
 * @param {object} ast
 * @param {(iri: string) => string} rename
 */
export function renameServices(ast, rename) {
  const replace = node => node.type === 'service' ?
    { ...node, name: namedNode(rename(node.name.value)), patterns: mapTree(node.patterns, replace) } :
    undefined;
  return { ...ast, where: mapTree(ast.where, replace) };
}

function termString(term) {
  if (term.termType === 'BlankNode') {
    // sparqljs relabels blank nodes ([ ... ]) when it generates a query again; their labels carry no meaning.
    return 'BlankNode';
  }
  if (term.termType) {
    return `${term.termType}:${term.value}${term.language ? `@${term.language}` : ''}` +
      `${term.datatype && term.termType === 'Literal' ? `^^${term.datatype.value}` : ''}`;
  }
  if (term.type === 'path') {
    return `path(${term.pathType}:${term.items.map(termString).join(',')})`;
  }
  return JSON.stringify(term);
}

/**
 * The triple patterns of a query, as sorted strings, to check that a transformation keeps all of them.
 * @param {object} ast
 */
export function triplePatterns(ast) {
  const triples = [];
  const visit = node => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isObject(node) || node.termType) {
      return;
    }
    if (node.type === 'bgp') {
      triples.push(...node.triples.map(triple =>
        `${termString(triple.subject)} ${termString(triple.predicate)} ${termString(triple.object)}`));
    }
    Object.values(node).forEach(child => isObject(child) && visit(child));
  };
  visit(ast.where);
  return triples.sort();
}

/**
 * How LIMIT affects which answers are correct.
 * - top: the LIMIT of the query itself, if any;
 * - nondeterministic: some (sub)query has a LIMIT without ORDER BY, so several answers can be correct.
 * @param {object} ast
 */
export function limitInfo(ast) {
  let nondeterministic = false;
  const visit = node => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isObject(node) || node.termType) {
      return;
    }
    if (node.type === 'query' && node.limit !== undefined && !(node.order?.length > 0)) {
      nondeterministic = true;
    }
    Object.values(node).forEach(child => isObject(child) && visit(child));
  };
  visit(ast);
  return { top: ast.limit ?? null, nondeterministic };
}

/**
 * Build the three set-ups of a catalogue query.
 * @param {object} options
 * @param {string} options.query The query text of the catalogue.
 * @param {string} options.target The member that is the query's target.
 * @param {(url: string) => string | undefined} options.memberOf The member of an endpoint URL.
 * @param {{ Parser: Function, Generator: Function }} options.sparqljs
 * @returns {object} The set-ups, the members and the checks.
 */
export function buildSetups({ query, target, memberOf, sparqljs }) {
  const parse = text => new sparqljs.Parser({ skipValidation: true }).parse(text);
  const generate = ast => new sparqljs.Generator().stringify(ast);
  const ast = parse(query);
  const iris = serviceIris(ast);
  const serviceMembers = iris.map(iri => {
    const member = memberOf(iri);
    if (!member) {
      throw new Error(`SERVICE ${iri} is not a member of the endpoints file`);
    }
    return member;
  });
  const members = [ ...new Set([ target, ...serviceMembers ]) ];
  // The SERVICE clauses name members; then the target's parts are wrapped in a SERVICE clause for the target.
  const renamed = renameServices(ast, iri => memberIri(memberOf(iri)));
  const clientService = { ...renamed, where: wrapTargetParts(renamed.where, namedNode(memberIri(target))) };
  const clientNoService = removeServices(ast);
  const texts = {
    'client-service': generate(clientService),
    'client-no-service': generate(clientNoService),
  };
  // Check: both generated queries parse, and keep exactly the triple patterns of the original.
  const original = triplePatterns(ast);
  const checks = {};
  for (const [ setup, text ] of Object.entries(texts)) {
    const reparsed = parse(text);
    const kept = triplePatterns(reparsed);
    checks[setup] = { triplePatterns: kept.length, preserved: JSON.stringify(kept) === JSON.stringify(original) };
    if (setup === 'client-service' && containsService(reparsed)) {
      const named = serviceIris(reparsed);
      checks[setup].allServicesAreMembers = named.every(iri => iri.startsWith(MEMBER_IRI_PREFIX));
    }
  }
  return {
    members,
    serviceUrls: iris,
    limit: limitInfo(ast),
    setups: {
      'endpoint-side': { query },
      'client-service': { query: texts['client-service'] },
      'client-no-service': { query: texts['client-no-service'], sources: members },
    },
    checks: { originalTriplePatterns: original.length, ...checks },
  };
}

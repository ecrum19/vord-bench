# Draft: bug report for OpenLink Virtuoso

To file at https://github.com/openlink/virtuoso-opensource/issues. Drafted on 9 December 2026; not filed yet.
It explains why the fedshop suite's proxy removes empty `VALUES () { () }` blocks (`rewriteEmptyValues`, PLAN-FEDSHOP.md decision 4).

---

**Title:** SPARQL: `VALUES () { () }` fails with "SQ200: No table DB.DBA.SPARQL_BINDINGS_VIEW_C_0"

**Version:** Virtuoso Open Source 7.2.13 (`Version 7.2.13.3240-pthreads as of Jun 10 2024 (a1fd8195bf)`), Docker image `openlink/virtuoso-opensource-7:7.2.13-alpine` (`sha256:2c7453b3e401bca274f46972117a18cf1965c6b30afb9b8c86cb4340c0c9ba70`).

**What happens.** An inline data block with no variables and one empty row is rejected with HTTP 500:

```
$ curl --data-urlencode 'query=SELECT * WHERE { VALUES () { () } ?s ?p ?o } LIMIT 1' http://localhost:8890/sparql
Virtuoso S0002 Error SQ200: No table DB.DBA.SPARQL_BINDINGS_VIEW_C_0

SPARQL query:
SELECT * WHERE { VALUES () { () } ?s ?p ?o } LIMIT 1
```

The same happens for `SELECT * WHERE { VALUES () { () } }`. Blocks without rows are accepted: `VALUES () { }` and `VALUES ?x { }` both return an empty result with HTTP 200.

**What is expected.** The query is valid SPARQL 1.1. In the grammar, `InlineDataFull ::= ( NIL | '(' Var* ')' ) '{' ( '(' DataBlockValue* ')' | NIL )* '}'` allows `()` as both the variable list and a row. The block is a multiset with one empty solution mapping, the identity of the join (SPARQL 1.1 §18.2.4.1 and §18.5). So `{ VALUES () { () } ?s ?p ?o }` has the same answer as `{ ?s ?p ?o }`, and `SELECT * WHERE { VALUES () { () } }` has one empty solution.

**Why it matters.** Federated query engines send such blocks. Comunica (v4, `@comunica/actor-rdf-join-inner-multi-bind`, bound joins over SPARQL endpoints) sends `VALUES () { () }` when it binds an operand on a solution with no variables in common. Against Virtuoso, the whole federated query then fails. We met it with query q10 of the FedShop benchmark (Zenodo record 12204740), whose endpoints are named graphs of one Virtuoso 7.2.13.

**Workaround.** Remove the block before sending the query (for example in a proxy), which does not change the answer.

---

Notes for filing (not part of the report):
- The Comunica actor named above is our reading of where the block comes from. Before filing, confirm it in the proxy's log of a q10 run (`results/proxy-fedshop/requests.jsonl`, entries with `rewritten`), or leave the actor out and say only that Comunica sends it.
- Comunica's behaviour is correct SPARQL, so no Comunica bug report is needed. Comunica could still skip the block, which is a no-op, as an optimisation.

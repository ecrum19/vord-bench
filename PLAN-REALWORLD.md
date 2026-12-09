# Design: the `realworld` suite on the SIB federated query catalogue

**Status:** design, 20 November 2026; revised 23, 26 and 27 November 2026.
- **Runs in the wild:** live endpoints with their own policies, and no cache or replay.
- **One condition, two engines and three query set-ups.**
- **One pass:** every run happens once, with no replications. Any part of the suite can run on its own (§5.1).
- **The VM's memory and disk are measured.** The harness now gives the engine an 11 GB heap by default and records the machine of every campaign (§9).
- **Your decisions of 26 November are in §11,** and the plan follows them.
- **Steps 1–5 are implemented and tested on the VM (§12),** and merged into `main` (vord-bench [#3](https://github.com/ecrum19/vord-bench/pull/3), 9 December 2026).
- **Phase 0 ran on 27 November 2026 (§13).** It found ways in which the proxy changed Comunica's behaviour, and they are fixed: Comunica queried past the proxy, and query strings and `Accept-Encoding` were not passed on as sent. Every member is classified, and the policies are complete.
- **A live rerun confirmed the fixes (§13.5).** Both engines answered through the proxy on five live endpoints, with no request past it. The rerun also found a gap in the safety backstop: Bgee's refused POSTs could open its breaker. That is fixed too.
- **Bgee accepts queries with GET only (§13.6).**
  - **Where it is described:** in VoRD 0.4 (ecrum19/vord#5) and in Bgee's policy.
  - **What VoRD-aware Comunica does:** it sends Bgee's queries with GET.
  - **Done on 9 December 2026:** the fork's change is pushed as `ed710f35f1`, the suite pins it, and the engines were generated from it again on the VM.
- **Every member is a SPARQL endpoint (decision 8, 27 November 2026):** every member's URL ends in `/sparql`, so Comunica treats all 19 as SPARQL endpoints in every set-up (§13.4).
- **Next:** the pilot, the campaign and the report.

It is based on:
- the updated query catalogue of the survey repository, `FederatedSparqlSurveyExperiments` at commit `b6a402b` (20 November 2026): `sib-swiss-federated-queries.updated-2026-11.{json,md,expected-results.json}`;
- the request counts and logs of the earlier survey runs (`fed-survey-results/experiments`, September 2025 to June 2026);
- a reading of the fork's source-assignment code (`feature/vord-restrictions`);
- measurements on the SLICES VM on 26 November 2026.

It refines and replaces §3.4 of [PLAN-SUITES.md](PLAN-SUITES.md), whose figures came from the original catalogue (67 queries, 27 endpoint URLs, EMI on the deprecated BioSODA proxy).

## Terms

| Term | Meaning | In the harness |
|---|---|---|
| **Baseline Comunica** ("baseline") | Comunica as it is today: it limits its request rate and retries after refusals (at most 5 times), but knows nothing of VoRD | engine `B-backoff` |
| **VoRD-aware Comunica** ("VoRD-aware") | The same engine plus VoRD. It is given the endpoints' known policies, and follows them by pacing, paging, limiting its parallel requests and identifying itself. | engine `D-vord-full` |
| **Endpoint-side federation** | The original query is sent whole to its *target* endpoint, which runs the SERVICE clauses itself. Comunica only forwards the query and receives the answer. | set-up `endpoint-side` |
| **Client-side federation with SERVICE** ("with SERVICE") | Comunica federates. Every part of the query sits in a SERVICE clause that names its endpoint; Comunica sends each part there and joins the results itself. | set-up `client-service` |
| **Client-side federation without SERVICE** ("without SERVICE") | Comunica federates. The SERVICE clauses are removed, so Comunica must find out itself which endpoints can answer each part (*source selection*). | set-up `client-no-service` |
| **Target** | The endpoint the catalogue sends a query to; it evaluates everything outside the SERVICE clauses | |
| **Reference** | The answer that a block's runs are judged against: the endpoint-side answer, received through baseline Comunica | |
| **Block** | One query: its reference, then all its selected runs | |

The survey repository uses "service" and "no-service" for its query files.
- Its "no-service" files correspond to **without SERVICE**.
- Its "service" runs turned out to be **endpoint-side** (§2.3), not client-side with SERVICE.

## 1. In brief

- **Purpose.** Federated querying over these public endpoints happens in the wild, so this suite tests it there:
  - the live SIB endpoints and their neighbours;
  - the endpoints' own policies, enforced by the endpoints themselves;
  - today's data and today's load.

  The other suites (WatDiv, FedShop) cover the controlled questions: emulated profiles, description modes, and the full set of engines.
- **Queries.** All 63 queries of the updated catalogue, in three sets (§2.1):
  - **core:** 46 queries that give results when their target evaluates them;
  - **empty:** 2 queries that give 0 rows, kept as controls for false results;
  - **rescue:** 15 queries that fail today under endpoint-side federation.
- **Members.** 19 endpoints on 17 hosts. UniProt dominates: it is the target of 25 queries and used by 31 of the 46 core queries.
- **One condition: `real`** (§4).
  - No emulated restrictions, and no response cache or replay. Every request reaches the live endpoint when Comunica sends it.
  - The proxy is transparent: it passes requests and responses through unchanged and logs them. It gives VoRD-aware Comunica the endpoints' known policies as VoRD. Its safety backstop should never act.
- **Two engines:** baseline Comunica and VoRD-aware Comunica (§5). VoRD-aware Comunica is exactly the baseline plus VoRD.
- **Three query set-ups, all tested** (§3):

  | Set-up | Requests per query |
  |---|---|
  | Endpoint-side federation | one |
  | Client-side with SERVICE | many |
  | Client-side without SERVICE | the most by far |

  The set-up without SERVICE is where VoRD should matter most, and it is by far the heaviest for the endpoints.
- **The survey's earlier "service" runs were endpoint-side.** With a single source, Comunica sends the whole query, SERVICE clauses included, to that source (§2.3). That is why the set-up with SERVICE is built separately.
- **Size** (§8):
  - **One pass:** every query runs once in every selected combination of set-up and engine, with no replications.
  - Without SERVICE, a run is capped at 250,000 requests and has no time limit.
  - That makes about 380 runs, including the endpoint-side control of VoRD-aware Comunica (decision 6).
  - The set-up without SERVICE brings almost all of the load and the time. Based on the 2025 runs, both engines together send about 2.5–8.7 million requests and run for about 2.5–10 days. The other set-ups take 4–6 hours.
- **Parts can run on their own** (§5.1): for example, only the queries without SERVICE, with both engines or with VoRD-aware Comunica alone. Every query still gets its reference.
- **Hosting** (§9).
  - **Memory:** the harness now gives Comunica an **11 GB heap** by default, instead of Node's 4.3 GB. That fits on the VM once FedShop's Virtuoso and the WatDiv stack are stopped, and holds about 16–45 million 4-variable bindings, measured with Comunica's own binding objects.
  - **The machine of every campaign** is recorded automatically.
  - **Disk:** 55 GB is free after the cleanup.
  - **The VM's IP address:** the endpoints see it, so the 403s of the 2026 survey runs are diagnosed from the VM first (§10, phase 0).

## 2. The catalogue as it stands

### 2.1 Queries

| Set | Queries | What we know |
|---|---:|---|
| **core** | 46 | Endpoint-side results observed in November 2026. Rows: median 95, 23 at most 100, 10 over 10,000, and 4 over 100,000 (up to 650,302 for UniProt 54). Endpoint-side time: median 7.3 s, 7 over 60 s, 4 over 300 s (up to 871 s for SwissLipids 27), and 46 minutes for all 46 together. |
| **empty** | 2 | SwissLipids `7` (a typo in a class name) and Rhea `19_draft_human_metabolome`. They should return 0 rows, so any row is a false result. |
| **rescue** | 15 | They fail under endpoint-side federation, for three reasons. |

The rescue queries fail endpoint-side for these reasons:
- **10 fail because a remote endpoint refuses the target's SERVICE calls:**
  - UniProt's calls get a Cloudflare bot check from Bgee (`49`, `50`, `109`), an HTTP 500 from identifiers.org (`99`), an HTTP 400 "too many arguments" from OMA (`117`, `118`), and a text/plain service description from MeSH (`90`);
  - OrthoDB's calls get "too many concurrent queries" from Rhea (`19`) and a 403 from STRING (`20`);
  - EMI's calls get a 429 from qlever.dev (`emi#examples012`).
- **4 fail on gateway timeouts:** Cloudflare in front of Bgee ends requests after about 125 s (`018`, `019`, `028`), and EMI's nginx ends them after 60 s (`006`).
- **SwissLipids `26` breaks its result stream** part way. The catalogue computes its count, 136,755, from aggregate queries.

**Structure:**
- No query nests SERVICE clauses, uses `SERVICE SILENT`, or has a variable as SERVICE target. One query writes `SERVICE<…>` without a space (`90`).
- 23 queries have subqueries, 14 `VALUES`, 10 `UNION`, and 2 a SERVICE inside `OPTIONAL`.
- 10 queries have a `LIMIT` without `ORDER BY`, so any subset of the right size is a correct answer (§6).

### 2.2 Endpoints

The 22 distinct URLs collapse to 19 endpoints once the trailing slash is ignored. Three of them are on IDSM's host. Query counts count a query once for every endpoint it uses, as target or in SERVICE.

| Member | Endpoint | Target of | Core / empty / rescue | Known behaviour |
|---|---|---:|---|---|
| `uniprot` | sparql.uniprot.org/sparql | 25 | 31 / 2 / 10 | QLever. 429 with `Retry-After: 10` above about 30 requests/s (measured; the `uniprot` archetype). 403 to GET requests in the June 2026 survey runs. |
| `rhea` | sparql.rhea-db.org/sparql | 6 | 17 / 2 / 4 | 503 "Too many concurrent queries" when OrthoDB sent parallel SERVICE calls |
| `emi` | qlever.earthmetabolome.org/api/metrin-kg | 13 | 11 / 0 / 2 | QLever behind nginx; 504 after 60 s |
| `bgee` | www.bgee.org/sparql | 7 | 4 / 0 / 8 | Cloudflare: 403 to POST, 524 after about 125 s, and a bot check for UniProt's calls. 403 also to GET in the June 2026 survey runs. |
| `oma` | sparql.omabrowser.org/sparql/ | 2 | 6 / 0 / 4 | Virtuoso. Answers 301 without the trailing slash; 400 on UniProt's large SERVICE call. |
| `qlever-wikidata` | qlever.dev/api/wikidata | 0 | 7 / 0 / 1 | 429 to EMI's server-side calls |
| `swisslipids` | beta.sparql.swisslipids.org/sparql | 7 | 5 / 1 / 1 | RDF4J (beta). Breaks long result streams. |
| `wikidata` | query.wikidata.org/sparql | 0 | 5 / 0 / 1 | Documented: User-Agent policy, 5 parallel queries, 60 s timeout (the `wikidata` archetype) |
| `idsm-chebi`, `idsm`, `idsm-wikidata` | idsm.elixir-czech.cz/sparql/endpoint/… | 0 | 5, 1, 1 / 0 / 0 | One host; Sachem similarity search |
| `orthodb` | sparql.orthodb.org/sparql | 3 | 2 / 0 / 2 | Virtuoso; as a target, it sends one SERVICE request per binding, in parallel |
| `epo`, `allie`, `bioregistry`, `glyconnect` | data.epo.org, data.allie.dbcls.jp, bioregistry.io, glyconnect.expasy.org | 0 | 2, 2, 1, 1 / 0 / 0 | Unknown |
| `identifiers`, `mesh`, `string` | sparql.api.identifiers.org, id.nlm.nih.gov/mesh, sparql.string-db.org | 0 | 0 / 0 / 1 each | Only in rescue queries (500, wrong format, 403 to the target's calls) |

The catalogue uses both Wikidata endpoints: the Wikidata Query Service in 6 queries and QLever's mirror in 8. Both stay members, which settles decision 4 of PLAN-SUITES.md.

### 2.3 What the earlier runs show

- **The survey's "service" runs were endpoint-side.**
  - With exactly one source, `passFullOperationToSource` (in `utils-query-operation`) lets Comunica send the whole query to that source, SERVICE clauses included. This holds when no custom SERVICE executor is registered.
  - The survey ran its SERVICE queries with the target as the only source. The `service-control-20-4-26` run indeed shows 2 requests per query: the service description and the query.
  - With zero or several sources, Comunica turns each named SERVICE target into a source of its own and evaluates the clause client-side (`ActorOptimizeQueryOperationQuerySourceIdentify`, `assignExhaustive`).
- **Without SERVICE, Comunica sends very many requests to these endpoints.** These are the no-service runs of autumn 2025, on the original catalogue:

  | Requests per query (highest of 5 configurations) | Queries |
  |---|---:|
  | at most 100 | 24 (many failed at once, e.g. EMI on the dead BioSODA proxy) |
  | 101–10,000 | 11 |
  | 10,001–100,000 | 7 |
  | over 100,000 | 18 |

  - The maximum was 924,299 requests for query `6` (24.7 h). The longest single query ran for 35.7 h (`13`).
  - A run of all 60 queries sent up to 5.4 million requests.
  - At most 10 queries per run produced results.

  This is why the set-up without SERVICE runs with a request cap (§7).
- **The 2026 survey runs got 403s.** No query produced results.
  - In June 2026, UniProt and Bgee refused GET `ASK` requests, as well as requests to their bare endpoint URLs.
  - The catalogue checks of November 2026 got answers from both. They sent GET requests one at a time, with the `python-urllib` User-Agent.
  - The cause is not known: the User-Agent, the client's IP address, or bursts that triggered Cloudflare.
  - In the wild, that is the first thing to settle (§10, phase 0). If the VM's IP address is blocked, the suite cannot run from it.

## 3. The three query set-ups

| Set-up | Query text | Comunica gets | Who federates | Requests |
|---|---|---|---|---|
| **Endpoint-side** | The original, with the real SERVICE IRIs | The target's member, as the only source. Comunica then sends the whole query to it (§2.3). | The target endpoint, with server-to-server calls that bypass the proxy | 1 |
| **With SERVICE** | Parts outside SERVICE are wrapped in `SERVICE <target>`; every SERVICE IRI becomes the proxy URL of its member | No default sources | Comunica. Each part goes to its own endpoint, and Comunica joins the results. | Many: one per part, plus bind joins |
| **Without SERVICE** | SERVICE removed | The members of the target and of every SERVICE endpoint, as sources | Comunica, with source selection over all of them | The most: requests to find sources (ASK and COUNT), plus bind joins over every source that may match (§2.3) |

**Semantics.**
- Endpoint-side and with SERVICE have the same semantics: the target evaluates everything outside SERVICE in both, and the set-up with SERVICE sends exactly those parts to it.
- Without SERVICE is not always equivalent. A pattern may then also match in another endpoint of the query, which can add rows.
- §6 says how runs are judged in each set-up.

**How the set-up with SERVICE is built.**
- It is built on the algebra, not the text:
  - every maximal subtree outside SERVICE that contains a triple or path pattern is wrapped in `SERVICE <target>`;
  - pattern-free `BIND` and `VALUES` stay client-side;
  - the existing SERVICE clauses keep their bodies.
- Two simpler options do not work in Comunica:
  - wrapping the whole query in one `SERVICE <target>` delegates the nested SERVICE clauses to the target;
  - giving the target as the only source sends the whole query to it (§2.3).
- So it runs with no default sources.
  - **To check in the pilot:** that the harness and Comunica accept an empty source list.
  - **Fallback:** pass the query's members as sources. They stay unused, because every pattern sits inside a SERVICE clause.
- **Templates.** The import writes the query as a template with `{{member:uniprot}}` placeholders. The harness fills them in per run with the members' proxy URLs.

**How the set-up without SERVICE is built.**
- Also on the algebra: every SERVICE clause is replaced by its body. The old line-based conversion of `query_sort.py` is not used.
- The sources are the members of the target and of all SERVICE endpoints of the query, as proxy URLs.

## 4. The live environment

### 4.1 What "in the wild" means here

- **The endpoints are the real ones, with their real data, load and policies.** Every request that Comunica sends reaches its endpoint at that moment.
- **Nothing is cached, replayed, or emulated.**
  - No response is served from a cache or a recording.
  - No emulated restrictions: the `simple`, `restrictive` and `archetype-*` profiles are not used in this suite.
  - The endpoints enforce their own policies.
- **The proxy stays in the path,** for four reasons:
  - **measurement:** it logs every request with its run, member, status, bytes, rows and latency;
  - **descriptions:** it serves the known policies to VoRD-aware Comunica (§4.3);
  - **the safety backstop** (§7);
  - **the client-side set-ups need a URL per member.**
- **The proxy changes nothing else in the exchange.** It passes the method, the query string (as the client encoded it), the headers and the body through, except its own run header. It also passes the responses through: status, headers (every `Set-Cookie` included) and body.
  - Its overhead was 1–2 ms per request in the WatDiv check.
  - `Accept-Encoding` passes through whenever fetch decodes every coding it lists (Comunica's `br,gzip,deflate` does). The proxy passes bodies back decoded, without `Content-Encoding`.
  - The local part of phase 0 checks all of this against an echo server, with the suite's own proxy configuration and both engines (§12).
  - A transparency check in the pilot confirms it on live endpoints: 3 light queries, run with baseline Comunica once directly and once through the proxy.
- **Two exchanges change, and both are logged:**
  - **The endpoint's URL in its service description** (found in phase 0, 27 November 2026).
    - **Why:** Comunica sends its queries to the `sd:endpoint` of a service description (of a blank node, or of the URL it fetched). An endpoint's own description names the endpoint itself, so Comunica would fetch the description through the proxy, then query the endpoint past it. That would mean no log, no safety backstop, no method fallback, and VoRD restrictions attached to the wrong URL. The local check showed exactly this with both engines.
    - **The change:** the proxy maps the endpoint's URL in the description to the member's URL, as a reverse proxy maps `Location` headers. That covers the URL with or without its trailing slash, over http or https, and keeps any query or fragment. Prefix, base and namespace declarations are kept. The description then relates to the member as the original relates to the endpoint, so Comunica behaves as it does in the wild, through the proxy.
    - **Logged:** every rewritten description, with its count (`sdRewritten`).
  - **Bgee refuses POST.** Comunica sends longer queries by POST, and Bgee answers them with 403, as it did in the survey. The proxy passes Comunica's own choice of method through, but a POST that Bgee refuses with 403 is sent once more as a GET (decision 7).
    - Every such retry is logged (`methodFallback`), counted per run, and reported in the analysis as "POST retried as GET".
    - **The safety backstop:** the GET counts against Bgee's budget and rate. The refused POST does not count for Bgee's breaker (30 responses of 403 or 5xx in a minute), which would otherwise stop Bgee after 30 refused POSTs (§13.5).
    - **VoRD-aware Comunica needs no fallback.** Bgee's policy describes that it accepts queries with GET only (`get-only`, a `vord:RequestMethodRestriction`, §13.6), so VoRD-aware Comunica sends its queries to Bgee with GET. Baseline Comunica still sends its longer ones by POST. The difference shows as "POST retried as GET", and as `requestMethod` violations of Bgee's policy.
  - **All runs share the VM's IP address.** An endpoint's memory of earlier traffic (rate windows, error counts, bans) carries from one run to the next, as it does for any real client. §7 limits this effect.

### 4.2 Members

`suites/realworld/endpoints.json`:
- **Members.** 19 members on ports 3200–3218, with the admin port on 3299. The aliases cover the other spellings of each URL (with or without the trailing slash).
- **Every member is a SPARQL endpoint** (decision 8). Every member's URL ends in `/sparql` (`memberPath`), whatever its endpoint's path, so that Comunica treats it as a SPARQL endpoint even when its description is missing or empty (§13.4). The dry run checks this.
- **Pass-through.** Each member forwards to its live endpoint in pass-through mode:
  - no emulation;
  - the method, headers and body unchanged;
  - no timeout parameter added.
- **The service descriptions** are the endpoints' own, passed through, for both engines.
- **`requireSafety: true`**, with backstop limits per host (§7).

### 4.3 What each engine knows

- **Baseline Comunica** knows nothing beyond what the endpoints send back: status codes and `Retry-After`. That is how Comunica runs today.
- **VoRD-aware Comunica** gets the endpoints' known policies as VoRD, through `endpointRestrictions`, as a user who knows them would configure it.
  - **Mode `replace`**, so it still fetches every service description, just as the baseline does.
  - **The files.** Each policy is in `suites/realworld/policies/<member>.json`. Each restriction records its evidence:
    - `documented`: a published policy, with its URL and the date it was read;
    - `measured`: UniProt's rate limit;
    - `observed`: Bgee's 125 s and EMI's 60 s timeouts.
  - **How they reach the engine.** The proxy turns each policy into a VoRD file and serves it on its admin port, for example at `http://localhost:3299/vord/real/uniprot.ttl`. The harness passes the files' URLs as `endpointRestrictions`. They are served over HTTP because the engine cannot read local files. Fetching them never reaches a public endpoint, and these requests are left out of the counts.
  - **Endpoints without a known policy get no restrictions described** (decision 5). That is the situation a VoRD engine is in today.
- **Identification.** Both engines send the same benchmark User-Agent with contact information. The harness's fetch wrapper sets it, as part of a polite deployment.
  - VoRD-aware Comunica also sends the contact wherever a known policy requires identification.
  - For this suite, the contact is the real one (decision 3): the project URL and your email address, as in `vord-bench/0.1.0 (+https://github.com/ecrum19/vord-bench; <email>)`.
    - It lives in `suites/realworld/contact.json`, which git ignores, so the address stays out of the repository.
    - `contact.example.json` shows the format. The harness refuses to start a campaign without a contact.
- **Politeness metric.** The proxy's policy monitor checks every request against the known policies, without enforcing them. It counts the requests of each engine that broke a documented policy.

## 5. Engines, set-ups and runs

| | Choice | Why |
|---|---|---|
| Condition | `real` only | It is the only condition that is the real world; the emulated ones belong to the controlled suites |
| Engines | Baseline (`B-backoff`) and VoRD-aware (`D-vord-full`), both with at most 5 retries (decision 4) | The baseline is Comunica as it is today, with its rate limiter. VoRD-aware Comunica is exactly the baseline plus VoRD, so any difference comes from VoRD. The other engines (A, B′, C) are covered by the other suites. The suite sets the retry count for both engines (`engineContext` in `suite.json`). |
| Set-ups | Endpoint-side, with SERVICE, without SERVICE | §3 |
| Endpoint-side with VoRD-aware Comunica | A control, run once for every query (decision 6) | Endpoint-side, both engines send the same single request, unless VoRD-aware Comunica knows a result-size restriction of the target and pages it. The control shows whether it makes any difference. `analysis/control.md` puts both engines' endpoint-side runs side by side: the same answer, the same number of requests, and time. |
| Replications | None: one pass for every set-up | Each run is one observation of the endpoints at that moment. Repeating runs would multiply the load on public endpoints, so how much outcomes vary over time is not measured. |

**One block per query:**
1. the reference (§6): the answer of the endpoint-side run with baseline Comunica if that run is selected, otherwise one direct endpoint-side request by the harness;
2. then, in random order, the other selected runs:
   - endpoint-side with VoRD-aware Comunica (the control);
   - with SERVICE, with each selected engine;
   - without SERVICE, with each selected engine;
3. a second reference request, only if a run disagrees with the first one.

There is a cool-down per host between runs (§7). Queries run one at a time, in random order.

**Engine memory.** Every run gets the harness's default heap of 11 GB, so that large intermediate joins fit in the client-side set-ups (§9.1). Endpoint-side runs need little, since the endpoint does the joins.

**Research questions:**

| | Question | Hypothesis |
|---|---|---|
| RQ3 (PLAN-SUITES.md) | On real federated queries in the wild, does VoRD-aware Comunica stay within the endpoints' policies, and does it answer as completely as baseline Comunica? | In every set-up, VoRD-aware Comunica breaks no documented policy, the endpoints refuse fewer of its requests than of the baseline's, and its completeness is at least the baseline's. |
| RQ5 | Which of the 15 rescue queries can client-side federation answer? | Some can. Those blocked by remote limits (Rhea's concurrency, qlever.dev's 429) are answered more often by VoRD-aware Comunica than by the baseline. |
| RQ6 | How does the set-up change what VoRD brings? | The gap between the engines grows from endpoint-side to with SERVICE to without SERVICE, as the number of requests grows. Without SERVICE, both engines reach the request cap on the heaviest queries; the baseline gets more refusals, and VoRD-aware Comunica's pacing makes it slower. |

RQ4 (advertised versus provided descriptions) and the emulated profiles are left to the controlled suites.

### 5.1 Running parts of the suite

A campaign can run any part of the suite (implemented; the offline check tests these selections).
- **Set-ups:** `--setups` (or a preset's `setups`).
- **Engines:** `--engines`.
- **Queries:** by set (`--sets`), or by id, file-safe slug or catalogue key (`--queries`).

| To run | Command |
|---|---|
| Everything, in one pass | `node harness/run.mjs --suite realworld` |
| Only without SERVICE, with both engines | `node harness/run.mjs --suite realworld --setups client-no-service` |
| Only without SERVICE, with VoRD-aware Comunica alone | `node harness/run.mjs --suite realworld --setups client-no-service --engines D-vord-full` |
| Both client-side set-ups, with VoRD-aware Comunica alone | `node harness/run.mjs --suite realworld --setups client-service,client-no-service --engines D-vord-full` |
| Only the rescue queries | `node harness/run.mjs --suite realworld --sets rescue` |
| A few queries | `node harness/run.mjs --suite realworld --queries '51,emi#examples013'` |

- **Presets:**
  - `full` (the default);
  - one per set-up: `endpoint-side`, `service` and `no-service`;
  - `control`: endpoint-side with VoRD-aware Comunica only;
  - `references`: only the references;
  - `pilot`: the 6 pilot queries.

  Every preset shares the suite's time limits, request caps, stall guard and cool-downs. Options on the command line narrow a preset further, for example `--preset no-service --engines D-vord-full`.
- **References come first, whatever the selection.** Every query in a selection gets its reference (§6). If the endpoint-side run with baseline Comunica is not selected, the harness sends one direct endpoint-side request per query instead, so no selection runs unjudged.
- **Check before running.** `--dry-run` lists the runs of a selection and its limits. It checks:
  - the catalogue lock;
  - that the engines come from the expected fork commit, and that only VoRD-aware Comunica reads provided restrictions;
  - the contact;
  - the memory;
  - that no other proxy is running.

  It sends nothing to any endpoint.
- **Parts of one campaign.** Parts can run on different days under the same `--name`, with `--resume`. A later part adds its runs to the same results, so the analysis covers all parts together. A part never repeats a run that is already done.

## 6. References and outcomes

**The reference of a block is the endpoint-side answer.** It is the target's own evaluation. It comes from the endpoint-side run with baseline Comunica, which only forwards the query, or, when that run is not selected, from one direct request by the harness.
- **Check against the catalogue.** Its count is compared with `expected-results.json`:
  - **same count:** fine;
  - **different count:** data drift since November 2026. The block's reference still counts, and the difference is recorded;
  - **failure:** the block has no reference, and its runs are judged as for rescue queries.
- **Adaptive second reference.** After the block, the harness sends the endpoint-side query once more, directly, but only if a run disagrees with the reference:
  - if the new answer matches that run, the data changed: the block is `drifted`, and the run counts as complete;
  - otherwise the first verdict stands.

**Per set-up:**
- **With SERVICE:** judged against the reference. The pilot checks that, with SERVICE, VoRD-aware Comunica gives the reference for each pilot query.
- **Without SERVICE:** judged against the reference too, with one extra class, `differs`: the run gave rows that the reference lacks, while the endpoints reported no errors. This is a result of dropping SERVICE, not of the engine.
  - Where both engines give the same `differs` answer, that answer becomes the block's reference for this set-up.
  - The two engines are always compared with each other, whatever the reference.
- **Rescue queries** have no reference. Their runs are reported as:
  - **answered**, with the row count;
  - **agreeing**, when engines or set-ups give the same multiset;
  - for `26`, compared with its computed count, 136,755.
- **`LIMIT` without `ORDER BY`** (10 queries):
  - If the reference has fewer rows than the limit, runs are compared as usual.
  - Otherwise, a run is complete when it has the reference's row count and every row satisfies the query without the limit. Requesting the unlimited answer would add load, so this is checked only where the reference already shows it; elsewhere, the run is "complete by count".

**Outcome classes.** These are added to complete, partial, wrong, error and timeout:
- `differs`: without SERVICE only;
- `drifted`: the data changed during the block;
- `capped`: the run reached its request cap;
- `stalled`: the stall guard ended a run that had stopped making progress (§7);
- `upstream`: an endpoint refused or failed. The run is attributed to the member and the status, and the refusal to a documented, observed or undocumented restriction;
- `safety`: the backstop acted. Such runs are left out of the primary analysis;
- out of memory: the run exhausted its heap. The harness records it as `crashed` with `outOfMemory`.

**Primary metrics, fixed in advance, per engine and set-up:**
- complete runs;
- wrong runs, including any row returned for the empty set;
- requests the endpoints refused (429, 403, 503, 504, 524), per member;
- requests that broke a documented policy;
- time, requests per run, and peak heap.

**Statistics.** The comparison is paired per query: McNemar's test on complete or not, per set-up. The per-query outcome matrices are reported in full.
- With 48 queries with a reference, the power is limited, so effect sizes count more than tests.
- Every run is a single observation, so one run's outcome can reflect that moment's load. The analysis reports it as such.

## 7. Politeness and load

**What the suite costs the endpoints:**

| Set-up | Per run | Per pass, both engines together |
|---|---|---|
| Endpoint-side | 1 request, but the endpoint does all the work (46 min of endpoint-side time for the core queries) | 126 requests: both engines, including the control (decision 6) |
| With SERVICE | Not measured yet; one request per part, plus bind joins | Measured in the pilot |
| Without SERVICE | Capped at 250,000 requests; no time limit | **About 2.5–8.7 million requests**, over about 2.5–10 days |

**How the estimate for the set-up without SERVICE was made.**
- It comes from the 2025 runs of the 51 queries that do not use EMI (EMI's queries failed at once in 2025, so their volume is unknown).
- **Requests.** With the 250,000-request cap, each engine sends about 1.25 million requests at the median configuration, and 4.4 million at the worst.
- **Which queries reach the cap.** 2 of these queries reach it at the median configuration, and 10 at the worst (`6`, `020`, `26`, `11`, `13`, `67_draft_human_metabolome`, `16`, `12`, `019` and `028-biosodafrontend`).
- **Time.** At each run's own request rate in 2025 (a median of 12 requests/s for the heavy runs), each engine needs about 28 hours at the median configuration and 115 hours at the worst.
  - The longest single runs take 10–12 hours before they reach the cap.
  - VoRD-aware Comunica paces itself, so it may take longer.
- **EMI's 12 queries** come on top: their volume is unknown.

**What the cap means.** It only stops the largest queries. Queries that reach it are a finding in themselves: they show that source selection over these endpoints is impractical.

**Rules:**
1. **Backstop**, per host, which should never act:
   - the request cap per run: 20,000 with SERVICE, and 250,000 without SERVICE;
   - a request budget per day, set from the pilot;
   - a breaker that stops a host for the day after a storm of 403s or 5xx;
   - the kill switch.

   Isolated 429s are the endpoints' normal signal, and do not trip the breaker.
2. **Timeouts:**
   - endpoint-side and with SERVICE: 600 s per run, and 1,800 s for the 7 core queries that take over 60 s endpoint-side;
   - without SERVICE: no time limit. The request cap ends the runs that keep sending.
   - **The stall guard** (agreed on 26 November 2026) ends a run that has stopped making progress: for 30 minutes it has sent no request, received no response, and produced no result. Such a run is recorded as `stalled`. Without the guard, one connection that hangs would block the whole campaign. Slow runs that keep making progress are never ended. The guard applies to every set-up, but only matters without SERVICE, where there is no time limit.
3. **Cool-downs:** each host gets a pause between runs that use it, at least its longest documented window. That is 60 s for the Wikidata Query Service, because of its error counts per minute, and 10 s for UniProt (its `Retry-After`). This keeps one run's traffic from affecting the next run's outcome.
4. **One run at a time.** Runs never overlap, so every request belongs to one run.
5. **Identification:** the benchmark User-Agent with contact information (decision 3).
6. **Bans:** if an endpoint starts refusing everything, its queries stop for the day. Which run triggered the ban is a finding, and is reported.
7. **Operators:** you inform the operators of SIB, IDSM and Wikimedia yourself (decision 3); the pilot's request volumes, of the set-up without SERVICE in particular, are the figures to give them.

## 8. Size and duration

| Part | Runs |
|---|---:|
| Endpoint-side, baseline: 63 queries | 63 |
| Endpoint-side, VoRD-aware: the control of decision 6 | 63 |
| With SERVICE, both engines: 63 × 2 | 126 |
| Without SERVICE, both engines: 63 × 2 | 126 |
| Transparency check (3 light queries, baseline, directly) | 3 |
| **Total, everything in one pass** | **381** (`--dry-run` of the full preset: 378 campaign runs in 63 blocks, plus the transparency check) |

Running only part of the suite (§5.1) takes the matching rows. For example, without SERVICE with VoRD-aware Comunica alone takes 63 runs, plus up to 63 reference requests.

**Duration.** The set-up with SERVICE has not run yet, and the one without SERVICE has no time limit, so these are ranges:
- **Endpoint-side:** about 2 hours of endpoint-side time, for both engines.
- **With SERVICE:** 126 runs of 60–120 s each, plus about 30 s of cool-down, so 3–5 hours.
- **Without SERVICE:** about 56–230 hours for both engines (§7), or 2.5–10 days of continuous running. The longest single runs take 10–12 hours.
- **In total,** about 2.5–10 days.

**Against the VM's expiry.**
- At the low end, the campaign fits before the VM expires on 12 December 2026, next to FedShop. At the high end it does not, so decision 2 of PLAN-SUITES.md (extend the VM, or move to the Virtual Wall) becomes pressing.
  - **Decided on 9 December 2026:** the VM was extended to about mid-February 2027.
- **To keep the most important runs if time runs short** (§5.1):
  1. run the set-up without SERVICE first, with VoRD-aware Comunica alone;
  2. then the same set-up with baseline Comunica;
  3. then the other set-ups, which take a few hours.

The VM expires on 12 December 2026, so the pilot has to finish by about 1 December to leave room for the FedShop campaign too.

> **Since:** the VM was extended on 9 December 2026 to about mid-February 2027, so this deadline no longer holds. The pilot has not run yet.

## 9. Hosting on the SLICES VM

Measured on 26 November 2026, on `fed-expt`.

### 9.1 Memory for large joins

**The VM:**
- 4 CPUs and 15.6 GB of RAM, with **no swap**. `vm.overcommit_memory` is 0, and the address space is unlimited.
- **Running at the time:**
  - FedShop's Virtuoso: 3.75 GB;
  - the WatDiv stack (5 Oxigraph stores and the proxy): about 0.35 GB.
  - That left 10–11 GB available.
- **Node 24.15.0** has a default heap limit of **4,288 MB**.

**How much a binding takes.**
- Measured with Comunica's own `BindingsFactory` (`comunica-vord-dev`). Each binding has 4 variables (two IRIs, a language-tagged literal and an integer), held in a `Map` from the join key to lists, like the build side of a hash join:

  | Case | Heap per binding |
  |---|---:|
  | Values repeat (1,000 distinct value sets) | 251 B |
  | Every value distinct (worst case) | 678 B |

- **The VM can use the larger heap.** With an 11 GB limit, Node held 10 million distinct bindings in 6.5 GB of heap (6.8 GB resident) and did not run out of memory. FedShop's Virtuoso was running at the time.
- **Scaling.** Bindings with more variables or longer literals cost proportionally more.
- The measuring script is `~/vord-diag/mem-bindings.cjs` on the VM.

**What the harness does now** (26 November 2026; described in vord-bench's README):
- **The engine's heap is 11 GB by default** (`--max-old-space-size=11264`). It then holds about 16 million distinct, or 45 million repeated, 4-variable bindings at once, against 6–17 million at Node's default: about 2.6 times as much.
- **It is easy to change,** in this order of precedence:
  1. `--heap 8g` (or `--heap 8192`) for one campaign;
  2. the `VORD_BENCH_HEAP_MB` environment variable for every campaign on a machine;
  3. `maxMemoryMb` in a preset.

  WatDiv's `regression` preset keeps the 4 GB of full-2, because it is compared with full-2.
- **The memory check.** Before a campaign, and in a dry run, the harness checks that the heap plus 2 GB of headroom fits in the available memory. If it doesn't fit, the harness stops and suggests a heap that fits.
  - Without swap, an oversized heap would make the kernel kill a process, possibly the proxy, instead of the engine failing cleanly.
  - Checked on the VM: with Virtuoso running, the 11 GB default was refused, and a heap of 8,960 MB was suggested.
- **What every run records:**
  - its peak heap (sampled four times a second), its heap limit and its peak resident memory;
  - out-of-memory crashes, flagged as such.

  On the VM, two WatDiv queries peaked at 49 and 113 MB of heap.
- **What every campaign records:** the machine, in `results/<name>/environment.jsonl`, when the campaign starts, resumes, stops and ends:
  - CPU, memory and swap, and free disk;
  - the OS, Node, and the engine's heap as set and as Node applies it;
  - the running Docker containers with their memory use;
  - the git state of vord-bench and the Comunica checkout.

**For this suite:**
- Stop FedShop's Virtuoso and the WatDiv stack during realworld windows. The suite needs no local stores, which leaves about 14 GB, so the 11 GB default fits.
- The remaining 3 GB is for the operating system, the proxy, the harness process (which compares results; the largest reference has 650,302 rows), and Node's off-heap buffers.
- If Virtuoso has to stay up, run with `--heap 7g`.
- Adding swap is not recommended: it would turn memory errors into slow runs, which distorts the times.

### 9.2 Disk

- **Before the cleanup:** 77 of 95 GB used (81%), with 19 GB free.
- **Deleted on 26 November 2026, with your approval:**
  - Docker's build cache (38.8 GB, from VCF-RDFizer image builds);
  - `~/.cache/yarn`, `pip` and `node-gyp` (2 GB);
  - the system journal, from 568 MB down to 120 MB;
  - the Jest and nx caches in `/tmp`.
- **Now:** 40 GB used (43%), with **55 GB free**. On 9 December 2026, with the FedShop suite set up, 49.5 GB was free. This suite needs a few GB for references, logs and results; FedShop needs about 7 GB at peak.
- **More that could go later.** All of it can be rebuilt or downloaded again; you decided to keep it for now:
  - **FedShop duplicates in `~/fedshop-probe`** (4.5 GB): the original `fedshop-virtuoso.db` (the container uses `db/`), `fedshop_dataset.zip`, and the two model zips, which are already unpacked. All are on Zenodo 12204740.
  - **Old fork builds** `~/comunica-vord` (aa8f9f0bc) and `~/comunica-vord-suites` (3259c326c), 2.6 GB. Both commits are on GitHub.
  - **Survey copies:** the survey's Comunica 4.4.1 and its venv (1.0 GB), and the `fed-survey-results` clone (1.7 GB, nothing unpushed).
  - **Scratch VoRD copies:** `~/vord-check`, `~/vord-e2e` and `~/vord-dev` (0.1 GB).
- **Not ours, so not touched:** the VCF-RDFizer experiments (`~/vcf-rdfizer-expts`, 9.3 GB, not in git), its images (4.2 GB reclaimable), and `~/work/VCF-RDFizer`.
- **Kept, because they exist only on the VM:**
  - the raw WatDiv results (`~/vord-bench/results`, 972 MB, ignored by git);
  - `~/vord-suites/results`;
  - the FedShop pilots (`~/fedshop-probe/pilot-*`, 1.6 GB of JSONL, which could be compressed);
  - the live Virtuoso database `~/fedshop-probe/db`.

### 9.3 Network identity

The VM's IP address is the client that the endpoints see. The phase 0 diagnosis must therefore run from the VM, and so must the campaign. A different host after 12 December would mean a different IP address, which is part of the environment. (The VM was extended to about mid-February 2027, so the campaign can stay on this host.) Every campaign records its host name in `environment.jsonl`, so campaigns on different hosts can be told apart.

## 10. Implementation steps

Every test runs on the VM, as for the other suites.

| Step | Work | Done when |
|---|---|---|
| 0. Diagnosis and policies | **Done** on 27 November 2026 (§13). From the VM, per endpoint, one GET of its service description with the benchmark User-Agent (19 requests). For UniProt and Bgee, one more with Comunica's default User-Agent. Collect published policies with URL and date. Note result caps (`X-SPARQL-MaxRows`) that targets announce. | Every member is usable, blocked or down, and has `policies/<member>.json` with evidence |
| 1. Import | `suites/realworld/import-catalogue.mjs` reads the catalogue at the pinned commit and writes `catalogue.lock.json`. It holds the commit, the files' SHA-256 (`647ee2d3…` json, `061ede23…` expected results, `f7de4f36…` md) and, per query: key, set, target member, members, the endpoint-side text, the with-SERVICE template, the without-SERVICE text and its sources, and the expected result. | Every SERVICE IRI maps to a member, all three set-ups parse, and both client-side set-ups keep all triple patterns of the original |
| 2. Suite files | `suite.json`, with the three set-ups as scenarios and these presets: `full` (everything, the default), `endpoint-side`, `service`, `no-service`, `control` (decision 6), `references` (only the references) and `pilot`. `endpoints.json` (§4.2) and the policies. The client contact is overridden with the real one. | The configuration checks pass |
| 3. Proxy | A pass-through mode for live members: no emulation, and requests and responses unchanged apart from the run header. VoRD files built from the policies. The breaker ignores isolated 429s. The method fallback (decision 7). Unit tests with a fake upstream. | Tests pass; the existing ones still pass |
| 4. Harness | **Reading and running:** the `catalogue` reader; sources and query text per set-up and query; blocks with the reference, random order and adaptive second references; cool-downs per host; the benchmark User-Agent in the fetch wrapper. **Selection (§5.1):** `--setups` and a preset's `setups`; `--sets` and `--queries`; a direct reference request when the endpoint-side baseline run is not selected. **Limits:** runs without a time limit (`timeoutMs: null`), the request cap per run, and the stall guard. **Judging:** comparison for `LIMIT` and the `differs` class; the new outcome classes; attribution per member in `analyze`. | Tests pass, and every command of §5.1 selects the right runs in `--dry-run` |
| 5. Engines | Compile both engines from the current fork: `ed710f35f1` since 9 December 2026 (it adds request method restrictions, §13.6), before that `3c44d5a413`. Check it out cleanly first (`~/comunica-vord-ed710f35f1` on the VM). | `generate-engines` checks pass and name `ed710f35f1` |
| 6. Pilot | 6 core queries (2 light, 2 medium, 2 heavy, together using UniProt, Rhea, EMI, Bgee and Wikidata), both engines and all three set-ups, with Virtuoso and the WatDiv stack stopped; plus the transparency check | With SERVICE, VoRD-aware Comunica gives the reference for each pilot query; it is known whether the engines' endpoint-side requests differ; VoRD-aware Comunica breaks no documented policy; the backstop never acts; the requests, time and peak heap per run are measured, and the daily budget is set |
| 7. Campaign | One pass, in one go or in parts (§5.1) | Every selected run is recorded |
| 8. Report | A report section for the suite | Reviewed |

Steps 0–5 are done (§12, §13), as are the heap default, the memory check and the recording of the machine (§9.1). Steps 6–8 remain.

The fork needs no change: VoRD-aware Comunica's provided restrictions, pacing, paging and identification already exist.

## 11. Decisions (answered 26 November 2026)

1. **Catalogue pin.** You will merge the branch `catalogue-expected-results-2026-11` of the survey repository and tag a version once the suite is implemented.
   - Until then, the lock pins commit `b6a402b`.
   - Once the tag exists, the import runs again with `--ref <tag>`. The files' hashes in the lock must stay the same.
2. **Phase 0 requests.** Approved: the 21 diagnostic GET requests from the VM. They were sent on 27 November 2026 (§13).
3. **Contact and operators.**
   - **Contact:** the project URL and your university email address. It is configured in `suites/realworld/contact.json`, which git ignores, so the address does not appear in the repository.
   - **Operators:** you will inform the SIB, IDSM and Wikimedia operators yourself.
4. **Engines.** Baseline Comunica with its rate limiter, and at most 5 retries. VoRD-aware Comunica gets the same retries, so it stays exactly the baseline plus VoRD.
5. **Endpoints without a known policy.** Assume nothing: no restrictions are described for them.
6. **Endpoint-side runs of VoRD-aware Comunica.** A control, run once for every query. `analysis/control.md` shows whether it makes any difference: the same answer, the same number of requests, and time, next to the baseline's endpoint-side runs.
7. **HTTP method.** Comunica's own choice passes through. A POST that Bgee refuses with 403 is sent once more as a GET; the retry is logged and counted.
8. **Every member is a SPARQL endpoint** (27 November 2026, after phase 0). The suite assumes it, and tells Comunica through the members' URLs, which all end in `/sparql` (§13.4).

## 12. Implementation (26 November 2026)

Steps 1–5 of §10 are done and tested on the VM, without any request to a public endpoint.

**Where everything is:**

| Part | Files |
|---|---|
| The catalogue import (step 1) | `suites/realworld/import-catalogue.mjs` and `harness/lib/catalogue.mjs` (the set-ups). The output is `suites/realworld/catalogue.lock.json`: 63 queries, 46 core, 2 empty, 15 rescue, no import errors and no failed checks. All 63 are SELECT queries. |
| The suite (step 2) | `suites/realworld/suite.json`: presets `full`, `endpoint-side`, `service`, `no-service`, `control`, `references` and `pilot`. `endpoints.json`: 19 pass-through members on ports 3200–3218, admin 3299. `policies/<member>.json`: restrictions with evidence, and observations. `contact.example.json`. |
| The proxy (step 3) | Pass-through upstreams (`passThrough`); policy files (`policyFile`); the `real` profile, which describes the upstreams' policies without enforcing them; the method fallback (`methodFallback`); safety budgets per window (`budgetWindowDuration`); `--host`, so that a campaign's proxy listens on 127.0.0.1 only. |
| The harness (step 4) | `harness/lib/campaign.mjs`: blocks, references, cool-downs, limits, the managed proxy and the campaign directory. `harness/lib/campaign-analysis.mjs`. `harness/run-query.mjs`: no reference, saved answers, the request cap, the stall guard, no time limit, and the benchmark User-Agent. `--setups`, `--sets`, `--queries` and `--seed` in `harness/run.mjs`. |
| The engines (step 5) | `~/comunica-vord-ed710f35f1` on the VM: a clean checkout of the fork at ed710f35f1, built. The engines are generated from it, and the dry run checks that commit. |
| Phase 0 | `suites/realworld/phase0.mjs` (§13) |
| The offline check | `suites/realworld-offline/`: 5 fixture queries in the catalogue's format, over 3 local Oxigraph stores and an address where nothing listens. `setup.sh` loads the stores and imports the fixture; `check.mjs` runs three campaigns and checks them. |

**The campaign directory.** A campaign keeps everything about itself in `results/<name>/`:

| Path | Contents |
|---|---|
| `README.md` | What is where |
| `campaign.json` | The suite, preset and selection, the settings, the identification, the versions of vord-bench, the fork and the catalogue, and every start and resume |
| `environment.jsonl` | The machine at every start, resume, stop and end |
| `inputs/` | The inputs as used: the catalogue lock, the suite and endpoints files, the policies, the VoRD files as served, and the engine definitions and manifest |
| `references/<query>.json.gz` | The reference answers, and a second reference where one was needed |
| `runs/<query>/<set-up>__<engine>/` | One run: `job.json` (exactly what was run), `result.json` (its measurements and outcome), `answers.jsonl.gz`, `requests.jsonl.gz` and `stderr.log` |
| `runs.jsonl` and `blocks.jsonl` | One line per run, and one per query (the reference, the check against the catalogue, drift) |
| `proxy/` | The proxy's log of every request of the campaign, with its run, and its output |
| `analysis/` | `summary.md`, `control.md`, `references.md`, `rescue.md` and `runs.csv` |

**Checks, on the VM:**
- **Unit tests:** all 193 pass. These are vord-bench's earlier tests plus new ones:
  - the proxy's pass-through, method fallback, policy files and budget windows;
  - the catalogue transforms and the lock;
  - the campaign's runs, blocks, cool-downs, judging and selection;
  - the realworld suite's configuration.
- **The offline check passes 67 of 67 checks**, in three campaigns:
  1. **Everything:** 30 runs. The fixture queries are complete in every set-up and with both engines, except:
     - without SERVICE, the extra row of the names store makes `core-optional` *differs*;
     - the query on the dead endpoint fails everywhere, with the refusals attributed to it.

     The references come from the endpoint-side baseline runs and match the catalogue's counts. The control shows the same answer and the same requests for both engines on all 5 queries. Every run directory and analysis file is in place.
  2. **Only without SERVICE, with VoRD-aware Comunica alone:** 5 runs, judged against 5 direct reference requests.
  3. **Two parts of one campaign:** endpoint-side, then with SERVICE after `--resume`. The second part is judged against the references of the first.
- **Dry runs of the real suite** list 378 runs for `full`, 63 runs and 63 direct references for `no-service` with VoRD-aware Comunica alone, and 36 for `pilot`. Every check passes, except the 11 GB heap while FedShop's Virtuoso runs; it fits with `--heap 7g`, or once Virtuoso is stopped.

**Findings while implementing:**
- **Comunica accepts an empty source list** with SERVICE. Every part then goes to the member that its SERVICE clause names, so the fallback of §3 is not needed.
- **Query 38's target part is only two BINDs.** With SERVICE, Comunica computes them itself and only calls Wikidata. The answer is the same, but UniProt is not contacted.
- **Seven queries use blank nodes `[ … ]`**, among them IDSM's Sachem searches (`002`, `18`, `60`, `70`, `71`). sparqljs writes them with labels in the client-side set-ups, which means the same in SPARQL. The pilot should confirm that IDSM answers them as before.
- **Ten queries are nondeterministic:** a (sub)query with LIMIT and without ORDER BY. They are judged as complete by count when the row count matches.

**Left to do:**
- **Phase 0:** done (§13).
- **Then:** the pilot, the campaign and the report. The decision of §13.4 is made (decision 8).
- **Before the campaign:**
  - **done on 9 December 2026:** the fork's support for request method restrictions is committed as `ed710f35f1` (§13.6), the suite is pinned to it, and the engines are generated again on the VM;
  - stop FedShop's Virtuoso, or give a smaller `--heap`. Virtuoso was stopped on 27 November 2026, but runs again since 9 December for the FedShop suite (`vord-bench-fedshop`, about 4.6 GB);
  - set the daily safety budgets from the pilot;
  - re-import the catalogue at its tag.

## 13. Phase 0 (27 November 2026)

`suites/realworld/phase0.mjs` diagnoses the endpoints from the VM and checks the proxy. Its results are in `results/phase0-2026-11-27/` on the VM (`report.md`, `checks.jsonl`, every request and response), and those of the rerun with the fixes in `results/phase0-2026-11-27-fixed/` (§13.5). FedShop's Virtuoso was stopped first (`docker start fedshop-virtuoso` brings it back).

### 13.1 What ran

- **Local checks, which send nothing to an endpoint.** The suite's own proxy configuration runs with every upstream replaced by an echo server, which records what it receives. Both engines run a query through the proxy and directly, and the echo server must receive the same requests. The checks also cover a client's requests and the responses, the rewritten descriptions, the method fallback, the log, the safety backstop (concurrency, kill switch, breaker), the VoRD files, and the listening address.
- **44 live requests,** one at a time, with the cool-downs:
  - **the 21 approved requests:** per member, a GET of its service description through the proxy with the headers Comunica sends; and for UniProt and Bgee, once more with Comunica's own User-Agent (`Comunica/5.0 (linux; x64) ActorHttpFetch/5.4.0 Node.js/24`);
  - **19 direct controls:** the same GETs without the proxy;
  - **4 query checks:** a constant query (`VALUES`, no data) as a POST to UniProt and Bgee, through the proxy and directly. Bgee's refused POST adds one GET.
- **The published policies,** searched on 27 November 2026, with the sources in the policy files.

### 13.2 The proxy: three problems found

1. **Comunica queried past the proxy.**
   - **The cause:** Comunica sends its queries to the `sd:endpoint` of a description (of a blank node, or of the URL it fetched). The endpoints' descriptions name the endpoints themselves.
   - **The evidence:** the local check showed both engines fetching the description through the proxy and then querying the echo server directly.
   - **The fix:** the proxy maps the endpoint's URL in its description to the member's URL (§4.1). For the Wikidata Query Service, whose description names Blazegraph's path (`/bigdata/namespace/wdq/sparql`), `endpointAliases` maps that path too. Its queries then go through the proxy to `https://query.wikidata.org/sparql` instead of the Blazegraph path, which serves the same.
2. **Member URLs ending in `/sparql` changed how Comunica recognises endpoints.**
   - **The cause:** without a usable description, Comunica recognises a SPARQL endpoint only by a URL ending in `/sparql` (or `/sparql/`), or by a Virtuoso or Fuseki `Server` header.
   - **The evidence:** the local check showed that, directly, Comunica fails on an endpoint like EMI (`/api/metrin-kg`, description 404, "Request failed"), and gets no results from one like IDSM's ChEBI endpoint (`/sparql/endpoint/chebi`, empty description). Through the proxy, as `/real/sparql`, it answered both.
   - **The resolution:** the proxy can give a pass-through member its endpoint's own path (its default, `memberPath`). For this suite, decision 8 makes the difference intended: every member is a SPARQL endpoint, so every member's URL ends in `/sparql` (§13.4).
3. **Requests were not passed on exactly as sent.** The proxy re-encoded query strings (`%20` became `+`), dropped Comunica's `Accept-Encoding: br,gzip,deflate`, and kept only the last `Set-Cookie`. All three now pass through unchanged.

**Since the fixes,** every local check passes (39, and 1 note: Comunica's behaviour when a description is refused). All 203 unit tests pass, and the offline check passes 67 of 67. The saved live responses, analysed again with the fixes (`reanalysis/`, 40 checks passed and 4 notes), show every live exchange matching its direct control apart from the endpoints' own variation:
- **Variation:** Cloudflare tokens and nonces, request IDs, and Wikidata's description timing out once.
- **Logging:** the proxy logged all 23 proxied requests with the client's status and bytes.
- **Safety:** the safety layer counted every request and refused none.
- **Bgee's refused POST** was sent once more as a GET, and answered with the same rows as the direct GET.

The live rerun with these fixes is in §13.5.

### 13.3 The endpoints

| Member | Description (GET without a query) | Comunica recognises it as SPARQL in the wild |
|---|---|---|
| uniprot, rhea, swisslipids, oma, idsm, allie, bioregistry, identifiers, mesh | 200, a description | yes |
| string | 200, an HTML page | yes (`/sparql`) |
| wikidata | 200, 20.8 MB of VoID statistics, in 37 s; once 504 after 65 s | yes (`/sparql`) |
| bgee | 403, Cloudflare's bot challenge, for both User-Agents | yes (`/sparql/`); queries are answered |
| orthodb | 502 | yes (`/sparql/`) |
| glyconnect | 400 | yes (`/sparql`) |
| emi, qlever-wikidata, epo | 404 | **no:** the query fails |
| idsm-chebi, idsm-wikidata | 200, empty | **no:** read as an empty document, so no results |

The last column is Comunica's behaviour in the wild. In the suite, every member's URL ends in `/sparql`, so Comunica recognises all 19 (decision 8, §13.4).

- **No member is blocked from the VM.** The 403s of June 2026 do not recur for UniProt. Bgee's 403 is a bot challenge on the bare URL only; its queries are answered.
- **The User-Agent makes no difference:** UniProt and Bgee answered the benchmark's and Comunica's own alike.
- **No endpoint announced a result cap** (`X-SPARQL-MaxRows`) in these responses.
- **Wikidata's description** costs 20.8 MB and up to a minute at the start of every run that fetches it.
- **The policies** (`policies/<member>.json`) now have every documented limit with numbers that covers the SPARQL endpoint:
  - UniProt, Rhea and SwissLipids: 45 minutes;
  - IDSM: 1000 s, from the operator's deployment configuration;
  - EPO: about 60 s;
  - MeSH: 500 requests per minute, and 1,000 results per request.
- **Wikidata's processing-time budget (60 s per 60 s) and error limit (30 per minute)** are documented but not described: VoRD has no metric for them, and the fork reads any rate or quota with a window as a request count. This is a gap in the vocabulary, written up in the VoRD repository's `notes/limits-not-expressible.md` (§13.4).
- **The other limits** go in the observations: QLever's lower bound, settings inferred from code, a third-party paper, and STRING's REST API guidelines.
- **During the policy search,** opening IDSM's overview page in a browser on the laptop sent about 18 SPARQL requests to IDSM (its page runs queries). This was not from the VM, and no other endpoint was requested.

### 13.4 Every member is a SPARQL endpoint (decision 8)

20 of the 63 queries (18 core; 13 with EMI as target) use a member that Comunica cannot recognise as a SPARQL endpoint in the wild (§13.3). You decided on 27 November 2026 that the suite assumes every member is a SPARQL endpoint, and tells Comunica so.

**How:** every member's URL ends in `/sparql` (`memberPath: "/sparql"` in `endpoints.json`, as in `http://localhost:3202/real/sparql` for EMI). Comunica then treats every member as a SPARQL endpoint:
- **Set-ups:** in all three set-ups, with SERVICE clauses as well as with sources;
- **Engines:** for both engines alike;
- **Descriptions:** whether its description is missing, empty or refused.

It still fetches every description, as it does by default. The proxy forwards to each endpoint's own URL, whatever the member's path.

**Why not typed sources:** typed sources (`{ type: 'sparql', value }`) would tell Comunica the same for the sources it is given, but:
- **SERVICE clauses:** they cannot reach the IRIs in SERVICE clauses without changing both engines' configurations (`forceSparqlEndpoint`).
- **Descriptions:** with a single typed source (endpoint-side), Comunica skips the description, but with several it fetches them. The set-ups would then differ in more than the federation.

**Checks:**
- **Dry run:** it checks that every member's URL ends in `/sparql`.
- **Phase 0's local check:** through the proxy, Comunica queries an endpoint like EMI (description 404) and one like IDSM's ChEBI endpoint (empty description), endpoint-side, with SERVICE and without SERVICE. Directly, it does neither.

**The limits that VoRD cannot express:** Wikidata's processing-time budget and error-query limit, and the smaller cases of §13.3, are written up as candidates for a later VoRD version in the VoRD repository: `notes/limits-not-expressible.md`.

### 13.5 The live rerun with the fixes

**Where:** `results/phase0-2026-11-27-fixed/` on the VM. It ran on 27 November 2026, 09:33–09:39 UTC, with the fixed proxy and decision 8.

**What ran:**
- **The local checks and the 44 live requests of §13.1.**
- **A new round E:** both engines run `SELECT ?s WHERE { ?s ?p ?o } LIMIT 1`, endpoint-side, through the proxy. It covers the five members where the proxy's handling of descriptions and URLs matters.
- **In all, 65 requests to the endpoints:**
  - 43 through the proxy;
  - Bgee's fallback GET;
  - 21 direct controls.

**Round E:** every engine request went through the proxy, none went past it, and every query was answered.

| Member | Its description through the proxy | Baseline Comunica | VoRD-aware Comunica |
|---|---|---|---|
| uniprot | 200; endpoint IRI rewritten 63× | 1 result, 2.7 s | 1 result, 4.0 s |
| wikidata | 200, 20.4 MB; the Blazegraph path rewritten 1× | 1 result, 2.9 s | 1 result, 2.3 s |
| emi | 404 | 1 result, 0.2 s | 1 result, 0.2 s |
| idsm-chebi | 200, empty | 1 result, 0.2 s | 1 result, 0.2 s |
| bgee | 403 (Cloudflare's challenge) | 1 result, 0.3 s | 1 result, 0.2 s |

- **What this shows:**
  - The rewritten descriptions keep the engines on their members.
  - With member URLs ending in `/sparql`, Comunica treats endpoints without a usable description as SPARQL endpoints.
- **The provided VoRD file:** VoRD-aware Comunica first fetched it from the admin port. IDSM's ChEBI endpoint is the exception: it has no known restrictions, so there is no file.

**The checks:**
- **As run:** 89 passed and 7 notes.
- **Four of the notes** came from a comparison that was too strict: it required identical bytes. Now the body must be identical, the same RDF graph (blank-node labels aside), or identical apart from per-response tokens. A header that a cache adds or drops is ignored when only one side came from the cache. In the reanalysis (`reanalysis/`):
  - **Bioregistry:** its description is RDF/XML served as `application/xml`, with new blank-node labels in every response. As graphs, both responses have the same 20 triples.
  - **STRING and Bgee:** the pages differ only in tokens. STRING's has one Cloudflare email-protection token. Bgee's challenge page has 13 nonces, timestamps and challenge tokens.
  - **Wikidata:** the proxied request came first and missed Wikimedia's cache. The direct control, 94 s later, got the cached copy (`x-cache-status: hit-local`, and no `accept-ranges`). The 20.4 MB bodies are identical once the one endpoint IRI is mapped back.
- **Three notes remain**, and none is the proxy's:
  - **QLever's Wikidata endpoint** answered the proxied GET with nginx's 429, without `Retry-After`; the direct control, 66 s later, got 404. A re-probe at 12:15 UTC got 404 three times: directly, through the proxy, and directly again (`qlever-reprobe.jsonl`). The policy file notes this transient limit.
  - **Wikidata's description names the Blazegraph path.** In the wild Comunica queries that URL; through the proxy, it queries the member (§13.2).
  - **Comunica when a description is refused** (local, as in §13.2).

**A gap in the safety backstop, now fixed:**
- **What the counts showed:** for Bgee's host, 7 requests, where the proxy had sent 8.
- **The cause:**
  - The GET of the method fallback counted against neither the budget nor the rate.
  - Worse, the refused POST's 403 counted for Bgee's breaker (30 responses of 403 or 5xx in a minute). Comunica sends its longer queries by POST, so the runs without SERVICE could have opened Bgee's breaker on refused POSTs alone, stopping every Bgee run.
- **The fix:** the GET counts against the budget and rate (`SafetyLayer.again`), and is refused if the budget is spent. The expected refusal does not count for the breaker.
- **Checked on the VM:**
  - 2 new unit tests, and all 205 pass;
  - a new local check, `safety-fallback`: 35 POSTs refused within a minute were all answered by their GET, 70 requests were counted, and the breaker stayed closed. 41 local checks pass, with the 1 note (`results/phase0-local-2026-11-27-c/`);
  - the offline check passes 67 of 67.
- **The live part was not run again for this fix.** Its local check covers the same code. The reanalysis of the rerun reports the old count as a failure of its safety check (`www.bgee.org: used 7, sent 8`), as it should.

**After the reanalysis:** 51 live checks pass, 1 fails (the safety count above, fixed since), and 2 are notes.

### 13.6 Bgee accepts queries with GET only

**The evidence (27 November 2026):**
- **GET:** a query sent with GET is answered (200).
- **URL-encoded POST:** refused with 403 (the live query check of §13.1, and Comunica's runs of June 2026).
- **POST with the query as its body** (`application/sparql-query`): refused with 403 too, by Cloudflare's challenge (`cf-mitigated: challenge`). One request from the VM, saved in `results/phase0-2026-11-27-fixed/bgee-direct-post.jsonl`.

**VoRD 0.4** describes this with `vord:RequestMethodRestriction` and `vord:allowedRequestMethod vord:QueryViaGet` (ecrum19/vord#5, `examples/bgee.ttl`). The values name the SPARQL protocol's three ways of sending a query, so the two kinds of POST stay apart.

**vord-bench:**
- **The policy:** `policies/bgee.json` has the restriction `get-only` (observed, status 403). Bgee's VoRD file describes it.
- **The proxy:**
  - describes the restriction (`allowedRequestMethods` in the restriction format);
  - emulates it in generic profiles: other ways are refused with `returnsStatusCode`, or 405 with `Allow`;
  - counts a request sent in another way as a `requestMethod` violation of an upstream's policy.
- **Phase 0's local check `engine-get-only`:** on a long query to Bgee's member, with the echo server refusing POSTs:
  - baseline Comunica sends a POST, which the proxy sends once more as a GET, and breaks Bgee's policy;
  - VoRD-aware Comunica sends GETs only.

**Comunica's fork (`ed710f35f1` on `feature/vord-restrictions`, pushed on 9 December 2026):**
- **What it reads:** the VoRD extractor and the provided restrictions read the restriction (type `requestMethod`, `allowedRequestMethods`).
- **What it sends:** the SPARQL source sends queries only in an allowed way:
  - the preferred kind of POST if it is allowed;
  - otherwise the other kind;
  - otherwise GET, also for long queries.
- **Short queries** go by GET only if GET is allowed.
- **Independent of planning:** this applies with or without `restrictionAwarePlanning`, as other ways are refused (so also for C-vord-http).

**Checked on the VM:**
- **The fork,** in `~/comunica-vord-dev`: build, lint of the changed files, `test:types`, and the full Jest suite (8,396 tests pass, 19 skipped, 100% coverage).
- **vord-bench,** in a test copy (`~/vord-realworld-dev`, with engines from that build):
  - all 209 tests pass;
  - phase 0's local checks pass, 42 of them, with the 1 note.
- **Live:** no live request was sent for this change.
- **Pinned (9 December 2026):** with the suite pinned to `ed710f35f1` and its engines generated from `~/comunica-vord-ed710f35f1`, in `~/vord-realworld`: all 209 tests pass; phase 0's local checks pass, 42 of them with the 1 note, `engine-get-only` included (`results/phase0-local-2026-12-09/`); the offline check passes 67 of 67.


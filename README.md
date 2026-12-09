# vord-bench

This benchmark measures whether Comunica queries endpoints that have restrictions better when it knows those restrictions. The restrictions are described with [VoRD](https://w3id.org/vord) in SPARQL service descriptions.

It compares engines built from the Comunica fork ([`ecrum19/comunica@feature/vord-restrictions`](https://github.com/ecrum19/comunica/tree/feature/vord-restrictions)) against dummy endpoints. The dummy endpoints describe their restrictions with VoRD and also enforce them.

The [report](report/REPORT.md) describes the implementation, this setup, the exact VoRD terms tested, and the results of the run `full-2`. [PLAN.md](PLAN.md) lists the planned changes to the Comunica fork that follow from it. [PLAN-SUITES.md](PLAN-SUITES.md) plans a client-side restriction proxy and switchable benchmark suites (WatDiv, FedShop, LargeRDFBench and real-world queries).

## How it works

```
harness --suite <name> (one Node process per run)
   │  Comunica engine A/B/B′/C/D, fetch wrapped to record every request and tag it with the run
   ▼
vord-proxy :3000-3004 ── one port per endpoint; profile (and description mode) in the path
   │  emulation: describes and enforces the profile's restrictions
   │  safety: protects real upstreams (rate, concurrency, budget, breaker, kill switch)
   │  logs every request: emulated and upstream outcome, bytes, rows, waits
   ▼
upstream ── watdiv: Oxigraph (read-only) all │ users │ products │ offers │ reviews
```

The harness runs a **suite**, which bundles the endpoints, data, queries, ground truth and run presets ([suites/](suites/)):
- **`watdiv`:** described below.
- **`realworld`:** the SIB federated query catalogue on its live public endpoints, in the wild: baseline and VoRD-aware Comunica, endpoint-side and client-side federation, in one pass. See [suites/realworld/README.md](suites/realworld/README.md) and [PLAN-REALWORLD.md](PLAN-REALWORLD.md).
  - Its campaigns keep everything about their runs in one directory.
  - `realworld-offline` runs the same machinery on fixture queries over local stores.
- **`fedshop`:** FedShop's batch 0, 10 vendors and 10 rating sites, each a named graph of one Virtuoso and its own proxy port. Restrictions are emulated in real time with the suite-agnostic archetype profiles. See [suites/fedshop/README.md](suites/fedshop/README.md) and [PLAN-FEDSHOP.md](PLAN-FEDSHOP.md).
- **Planned:** LargeRDFBench ([PLAN-SUITES.md](PLAN-SUITES.md)).

- **Data and queries.** The data is WatDiv at scale 10 (1.09M triples, from [comunica-performance-assets](https://github.com/comunica/comunica-performance-assets)). The queries are the WatDiv templates (L, S, F, C) and eight challenge queries (X), see [Queries](#queries).
  - [data/split.mjs](data/split.mjs) splits the dataset by subject type into 4 endpoints: `users`, `products`, `offers` and `reviews` ([data/partitions.json](data/partitions.json)).
  - Every triple ends up in exactly one partition, so the federated scenario has the same answers as the `all` endpoint.
- **Scenarios.** In `single`, Comunica queries the `all` endpoint. In `federated`, it queries the 4 partitions.
- **[vord-proxy](proxy/vord-proxy.mjs).** A client-side Node server with no dependencies, which emulates restricted endpoints in front of any SPARQL endpoint. See [The proxy](#the-proxy).
- **Ground truth.** Each query is evaluated directly on the unrestricted `all` store. A run is *complete* if it returns exactly these results, compared as a multiset.

### Queries

WatDiv fills the placeholders of its templates with values that are sampled independently of the data, so at scale 10 many of its instances have no results. [`harness/generate-queries.mjs`](harness/generate-queries.mjs) therefore instantiates the templates again, with values that give results on the full dataset:

- The placeholders of a template are the entity constants whose value differs between its WatDiv instances. Constants that are equal in all instances, such as `wsdbm:Role2` in S2, are part of the template.
- For every combination of placeholder values, the generator counts the results on the unrestricted store. It picks up to five combinations with results, at the 50th, 25th, 75th, 10th and 90th percentile of the result counts. The first instance, which the benchmark uses by default, has the median count.
- If no placeholder values give results, the template's own constants are also replaced (*relaxed*; this is the case for C2, whose `wsdbm:Country5` gives no results).
- Templates without results for any values are excluded: C1 has no constants and no results at this scale.

The generator records the placeholders, picked values and result counts in `data/generated/queries/instances.json`.

The challenge queries in [`data/challenge/`](data/challenge/) go beyond the basic graph patterns of WatDiv. Each one stresses a way in which restrictions can silently change or slow down results in a federation:

| Query | Results | What it tests |
|---|---|---|
| X1 | 4470 | A large result from one endpoint: truncated by result size limits unless the client pages |
| X2 | 238 | A small result that joins a large intermediate result (reviews of products) with a selective one (top-rated reviews with a title) across endpoints |
| X3 | 854 | `OPTIONAL` across endpoints: products of a genre with their reviews and ratings, if any |
| X4 | 13 | Aggregation (`COUNT`, `SUM`) over a join across endpoints: truncated input gives wrong counts and sums |
| X5 | 10 | Top-k (`ORDER BY` and `LIMIT`) over thousands of offers: truncated input gives a wrong top 10, and the join needs many requests |
| X6 | 66 | A numeric `FILTER` over a chain across three endpoints |
| X7 | 323 | `UNION` of likes and purchases, whose patterns are spread over two endpoints |
| X8 | 100 | A chain over all four endpoints, from a retailer to the ages of reviewers |

Ratings and prices are plain literals in WatDiv, so the challenge queries cast them to `xsd:integer` where they compare or sum them.

### Restriction profiles

There are two sets of profiles:
- **P0–P8** below belong to the WatDiv suite.
- **Suite-agnostic archetypes and mixes** run with every suite. They are documented in [profiles/README.md](profiles/README.md):
  - **`simple`:** what popular public endpoints do: rate limits with bursts and queues, concurrency limits, result caps, timeouts.
  - **`restrictive`:** hard mode, with all 14 archetypes and only 5% of the endpoints open. It adds usage budgets in cost units, identified access, zero tolerance, a tarpit, empty answers under load, and a budget shared with other users.
  - **`archetype-<id>`:** one archetype on every endpoint.

  They are modelled on real policies, assigned to endpoints in blocks of 20 with a seed, and run in real time.

In P0–P8, time windows are compressed, roughly 10×, so that a run takes seconds instead of minutes.

| Profile | Restrictions |
|---|---|
| P0-none | None. A sanity check: every engine should be complete |
| P1-rate | 10 requests per 6 s (Wikidata's 10/min) |
| P2-burst | 60 per 6 s, in bursts of at most 15 |
| P3-truncate | Results truncated at 1,000 bindings |
| P4-concurrency | 3 concurrent requests |
| P5-timeout | 2 s evaluation time |
| P6-combined | 30 per 6 s with bursts of 10, truncation at 1,000, 3 concurrent requests, 2 s timeout, and a soft daily quota |
| P7-mixed | Federated only: `users` P1, `products` P3, `offers` P2 + P4, `reviews` none |
| P8-unadvertised | P6's restrictions are enforced but not described. A control: the VoRD engines get no information |

`burstValue` is interpreted the same way as in the fork's `limit-restrictions` actor: at most `burstValue` requests within `windowDuration × burstValue / maxValue`.

### Engines

The engines are defined in [engines/engines.json](engines/engines.json). All of them are built from the same fork commit and differ only in config and context. [harness/generate-engines.mjs](harness/generate-engines.mjs) derives each config from the fork's `config-default-v5-4-1.json` and compiles it once.

| Engine | Setup |
|---|---|
| A-naive | No `limit-rate`, no retries, no VoRD |
| B-backoff | Comunica's current behaviour: `limit-rate` plus retries (3 retries, honouring `Retry-After`) |
| Bp-backoff-eager | B with `limitByDefault: true`, `correctionMultiplier: 0.3` and `failureMultiplier: 1` |
| C-vord-http | B plus the VoRD extractor and `limit-restrictions`, with `restrictionAwarePlanning: false` |
| D-vord-full | B plus VoRD in the HTTP layer and in planning and execution: paging, request-time metadata and COUNT skipping |

The fork can also read restrictions that users provide in the `endpointRestrictions` context entry. Only C and D, marked `providedRestrictions` in engines.json, have the actor that reads them. A, B and B′ replace it by the upstream context actors, and `generate-engines` checks every compiled engine for this, so that restrictions provided to the VoRD engines can never reach the regular ones.

### Measurements

Each run is one query, with one engine, under one profile and scenario, in a fresh process. Before each run, the proxy's limiter state is reset. A run records:

- its status (`ok`, `error`, `timeout` or `crashed`; a run that ran out of heap is `crashed` with `outOfMemory: true`)
- recall and precision against the ground truth
- total time and time to first result
- HTTP requests by status and by host, as recorded on the client side, retries included
- the engine's memory: its peak heap (`peakHeapMb`, sampled four times a second), its heap limit (`heapLimitMb`) and its peak resident memory (`peakRssMb`)
- the proxy's view of the same run, including how many responses it truncated

Every campaign also records the machine it ran on in `results/<name>/environment.jsonl`: a snapshot when it starts, resumes, stops and ends. A snapshot has the CPU, memory and swap, free disk, the OS, Node, the engine's heap (as set and as Node applies it), the running Docker containers with their memory use, and the git state of vord-bench and the Comunica checkout.

[harness/analyze.mjs](harness/analyze.mjs) aggregates the runs per profile, scenario and engine (and description mode, if other modes were run).

## The proxy

[`proxy/vord-proxy.mjs`](proxy/vord-proxy.mjs) runs next to the query engine. Every federation member gets its own port, because Comunica's HTTP actors keep their state per host. The path selects the restriction profile and how the restrictions are described:

| Path | Description mode |
|---|---|
| `/<profile>/sparql` | `advertised`: the service description lists the profile's VoRD restrictions |
| `/<profile>/provided/sparql` | `provided`: the service description lists none; the restrictions are served as a VoRD file at `<admin>/vord/<profile>/<endpoint>.ttl`, which the harness passes to the VoRD engines in the `endpointRestrictions` context entry |
| `/<profile>/none/sparql` | `none`: the restrictions are enforced but not described |

Each profile is defined once in [profiles/](profiles/), and that file drives both what the proxy enforces and what clients read. A query passes through three layers:

1. **Emulation** of the profile's hard restrictions, per client:
   - rate and quota limits, with a sliding window: 429 with `Retry-After`; queueing, optionally with a queue limit beyond which requests get 503; or delays that grow with the excess (a tarpit). The limit can be shared with seeded background tenants.
   - bans after repeated violations (`penaltyThreshold`, `penaltyDuration`)
   - identification: a contact in `From` or the User-Agent, else 403; clients that switch identity are blocked
   - usage budgets in cost units, reported in `X-RateLimit-*` headers (429 when spent)
   - concurrency: 503, queueing, or an empty partial answer with `X-SQL-State`
   - evaluation time: 503, or an empty partial answer (anytime queries)
   - result size, by truncation (with or without `X-SPARQL-MaxRows`) or rejection (413)

   Soft restrictions are only described. A request that the emulation rejects never reaches the upstream.
2. **Safety**, per upstream host, for real endpoints: a rate (requests wait, up to a maximum), a concurrency cap, a budget of requests, a breaker that opens after repeated 403, 429 or 5xx responses, and a kill switch. Refusals are 503 with `X-Vord-Proxy-Safety`, and are logged separately from the emulated restrictions. The harness stops a campaign when a breaker opens or the kill switch is on.
3. **Upstream**: GET or POST, with configured headers (such as a User-Agent), a default graph per member, and the emulated evaluation time as a timeout parameter if the upstream accepts one. Responses stream through a scanner that counts the results (SPARQL JSON, XML, TSV, CSV, N-Triples) and cuts them off at the result limit, so that the rest is not read. A response is held back only while its outcome can still change (a result limit, a timeout or recording).

Optionally, the proxy **records** upstream responses, and **replays** them with their recorded latency (`--record <dir>`, `--replay <dir>`). Replays are for debugging and for estimating client-side variance, not for primary results.

Every request is logged to `results/proxy/requests.jsonl` with: the run (from the `x-vord-bench-run` header that the harness sets on every request), the endpoint, profile and description mode, the emulated outcome (status, reason, truncation), the upstream outcome (status, latency, bytes), the bytes sent to the client, the result rows, the time queued by the emulation and by the safety layer, and the violations of the upstream's published policy (`policy`, the politeness metric).

The endpoints file of a suite configures the proxy. For the `watdiv` suite ([suites/watdiv/endpoints.json](suites/watdiv/endpoints.json)), each endpoint only names its upstream store. An upstream can also be configured in full:

```json
{
  "adminPort": 3099,
  "upstreams": {
    "uniprot": {
      "url": "https://sparql.uniprot.org/sparql",
      "method": "GET",
      "headers": { "User-Agent": "vord-bench/0.2 (+https://github.com/ecrum19/vord-bench)" },
      "timeoutParameter": { "name": "timeout", "value": "{ms}" },
      "serviceDescription": "passthrough",
      "policy": { "source": "<where the policy is published>", "retrieved": "2026-11-18", "restrictions": [ ] },
      "safety": {
        "rate": { "maxValue": 1, "windowDuration": "PT1S" },
        "concurrency": 2,
        "budget": 5000,
        "maxWaitMs": 60000,
        "breaker": { "statuses": [ 403, 429, "5xx" ], "threshold": 5, "windowDuration": "PT1M" }
      }
    }
  },
  "endpoints": {
    "uniprot": { "port": 3010, "upstream": "uniprot", "aliases": [ "https://sparql.uniprot.org/sparql/" ] },
    "vendor0": { "port": 3100, "upstream": "http://virtuoso:8890/sparql", "defaultGraph": "http://www.vendor0.fr/" }
  },
  "requireSafety": true
}
```

- `policy.restrictions` are written like the restrictions of a profile. They are not enforced, only checked, for the politeness metric.
- `safety` requires a `User-Agent` header. With `requireSafety`, every upstream must have safety limits. Upstreams on the same host must have the same limits, which they share.
- `serviceDescription: "passthrough"` serves the upstream's own service description in the `provided` and `none` modes.
- `aliases` are other URLs of the same endpoint, which map to the same member.
- **Live endpoints** (the `realworld` suite) use more options:
  - `passThrough: true`: the client's request (method, query string as encoded, headers, body) and the upstream's response pass unchanged, except the run header. No configured User-Agent is needed; the engine's own is forwarded. In the upstream's service description, the upstream's URL becomes the member's URL (logged as `sdRewritten`), because Comunica sends its queries to a description's `sd:endpoint` and would otherwise query past the proxy.
  - `policyFile`: the policy in a separate file (restrictions with evidence, and observations).
  - `methodFallback: { "status": 403 }`: a POST refused with that status is sent once more as a GET. The GET counts against the host's safety budget and rate, and the expected refusal does not count for its breaker.
  - `endpointAliases`: other URLs that the upstream's service description gives for the endpoint (such as the Wikidata Query Service's Blazegraph path); the proxy maps them to the member's URL too.
  - `memberPath`: the path of the member's URL after its profile (and mode). A pass-through member keeps its endpoint's path by default (`/real/api/metrin-kg`), because Comunica recognises a SPARQL endpoint without a usable description only by a path ending in `/sparql`; other members use `/sparql`.
  - `safety.budgetWindowDuration`: a budget per window, such as `P1D`.
- **Local stores** (the `fedshop` suite) can use two more options, which pass-through upstreams refuse:
  - `socketRetry: true`: a request that fails on a broken connection before any response (a keep-alive connection that the store closed while idle) is sent once more. The retry is logged (`upstream.retries`) and counted per run (`upstreamRetries`).
  - `rewriteEmptyValues: true`: inline data blocks without variables and with one empty row, `VALUES () { () }`, are removed before the query is sent. They do not change the answer, but Virtuoso 7.2.13 rejects them. The rewrite is logged (`rewritten`) and counted per run.
- **Statistics per member.** `GET /stats?run=<id>` also gives, per member (`byEndpoint`), its requests and statuses, how many identified the client (From or a User-Agent with contact information), how long they waited in the emulation, and the first failure of every kind. The harness derives each run's failure attribution and contact disclosure from them.
- **The `real` profile** emulates nothing, and describes each upstream's policy, for example in the VoRD files of the provided mode.
- **Listening address.** The proxy's `--host 127.0.0.1` keeps it from being reachable from other machines; the harness starts the realworld suite's proxy that way.

The admin port has:
- `POST /reset?run=<id>` and `GET /stats?run=<id>`
- `GET /health`
- `GET /vord/<profile>/<endpoint>.ttl`
- `GET /safety`, `POST /safety/kill`, `POST /safety/resume` and `POST /safety/close[?host=<host>]`

## Running

The setup requires Docker with Compose, Node 20 or later, git, curl and unzip.

```bash
npm run setup          # watdiv: fork build, data, stores, endpoints, engines, queries, ground truth (idempotent)
npm test               # unit tests; with the fork built, also checks how the fork reads the proxy's descriptions
npm run bench:dry      # prints the run matrix and checks that everything is in place
npm run bench:smoke    # a small subset: 4 queries x 4 profiles x 4 engines, with request traces
npm run bench -- --name full-1
npm run analyze -- results/full-1
npm run plot -- results/full-1   # figures in results/full-1/figures/ (needs Python 3 with matplotlib)
```

The endpoints of the `watdiv` suite are started with `docker compose -f suites/watdiv/docker-compose.yml up -d` (the setup does this). Two checks belong to every change of the proxy or the harness:

```bash
npm run overhead                                         # proxy overhead: direct versus proxied under P0
npm run bench:regression -- --name regression-1          # P0, P1, P3 and P7 with all queries and engines
npm run compare -- results/regression-1 results/full-2   # same outcomes per run as full-2?
```

The overhead check passes if every query gives identical results directly and through the proxy, with a median overhead of at most 10 ms or 10% of the direct time. The comparison passes if every run has an outcome (complete, incomplete, wrong, timeout or error) that the reference had in one of its replications.

The `setup` script reads these environment variables:

| Variable | Default |
|---|---|
| `COMUNICA_DIR` | `../comunica-vord` |
| `COMUNICA_REPO` | `https://github.com/ecrum19/comunica.git` |
| `COMUNICA_REF` | `feature/vord-restrictions` |

`harness/run.mjs` takes these options:

- `--suite <name>` (default `watdiv`) and `--preset <name>`: the presets of the `watdiv` suite are `full` (the default), `smoke`, `regression` and `descriptions` (C and D with advertised and provided restrictions). The `fedshop` suite's are listed in [suites/fedshop/README.md](suites/fedshop/README.md)
- selection: `--profiles`, `--scenarios`, `--engines`, `--descriptions`, `--templates`, `--instances`, `--replications`. Description modes other than `advertised` only apply to the engines marked `providedRestrictions` in [engines/engines.json](engines/engines.json)
- `--timeout <ms>`
- `--trace`, which writes every request to `results/<name>/traces/`
- `--resume`, which continues an interrupted benchmark
- `--heap <size>`: the engine's heap, in MB (`8192`) or GB (`8g`). See below.
- `--skip-memory-check`, which runs even if the heap does not fit in the available memory

The proxy also writes every request to `results/proxy/requests.jsonl`, tagged with the run id.

**The engine's heap** is Node's `--max-old-space-size` for every run, so it limits how large Comunica's intermediate results (such as the build side of a hash join) can grow.
- **It is 11 GB by default.** The `regression` preset keeps the 4 GB of full-2, because it is compared with full-2.
- **Ways to change it,** each overriding the ones after it:
  1. `--heap` for one campaign;
  2. the `VORD_BENCH_HEAP_MB` environment variable for every campaign on a machine (in MB or GB, like `--heap`);
  3. `maxMemoryMb` in a preset.
- **Memory check.** Before a campaign, and in `--dry-run`, the harness checks that the heap plus 2 GB of headroom fits in the available memory. On a machine without swap, a heap that does not fit makes the kernel kill a process (possibly a store or the proxy) instead of the engine failing cleanly. If it does not fit, the harness stops and suggests a heap that fits. Stop services you don't need (`docker ps`), or pass a smaller `--heap`.
- **On the SLICES VM** (15.6 GB RAM, no swap), 11 GB fits once FedShop's Virtuoso (about 3.75 GB) is stopped. With it running, use `--heap 7g`. A 4-variable binding takes about 250–680 bytes of heap, so 11 GB holds roughly 16–45 million of them, against 6–17 million with Node's default of about 4.3 GB.

## Layout

| Path | Contents |
|---|---|
| `suites/<name>/` | A suite: `suite.json` (queries, sources, ground truth, presets of the run matrix), the proxy's endpoints file, and its setup. `suites/watdiv/` also has the Docker Compose file of the stores and the proxy |
| `profiles/` | The restriction profiles, shared by the suites |
| `proxy/` | vord-proxy and its layers: emulation, safety, the upstream adapter, streaming scanners, recording and the policy check |
| `engines/` | Engine definitions. Generated configs and compiled engines go in `engines/generated/` |
| `data/` | The split script, partition map and challenge queries. Downloads, partitions, generated queries and stores go in `data/generated/` and `data/stores/` |
| `harness/` | Engine and query generation, ground truth, the runner, the per-run worker, the analysis and the plots, the overhead check and the regression comparison |
| `test/` | Tests (`node --test`) |

# The `realworld` suite

The SIB federated query catalogue, run in the wild on its live public endpoints (design: [PLAN-REALWORLD.md](../../PLAN-REALWORLD.md)):
- **one condition:** the endpoints' own policies;
- **two engines:**
  - baseline Comunica (`B-backoff`), with its rate limiter and at most 5 retries;
  - VoRD-aware Comunica (`D-vord-full`), which also gets the endpoints' known policies as VoRD;
- **three query set-ups:**

  | Set-up | Who federates |
  |---|---|
  | `endpoint-side` | The original query goes whole to its target endpoint, which federates itself |
  | `client-service` | Comunica: each part goes to the endpoint its SERVICE clause names |
  | `client-no-service` | Comunica, without SERVICE: it selects sources itself |

Every run happens once.

## Before a campaign

1. **The contact.** Copy `contact.example.json` to `contact.json` (which git ignores) and fill it in. Every engine identifies itself as `vord-bench/<version> (+<url>; <email>)`, and VoRD-aware Comunica also gets the contact as its client contact.
2. **The catalogue lock.** `catalogue.lock.json` is committed. To import the catalogue again, for example at the survey repository's version tag:
   ```bash
   COMUNICA_DIR=../comunica-vord-ed710f35f1 node suites/realworld/import-catalogue.mjs --repo ../FederatedSparqlSurveyExperiments --ref <tag>
   ```
3. **The engines,** from the fork at ed710f35f1 (`comunicaDir` in `suite.json`):
   ```bash
   COMUNICA_DIR=../comunica-vord-ed710f35f1 npm run generate-engines
   ```
4. **Memory.** Stop what this suite does not need, such as FedShop's Virtuoso, so that the 11 GB engine heap fits. Otherwise, pass a smaller `--heap`.
5. **Check, without sending anything to an endpoint:**
   ```bash
   node harness/run.mjs --suite realworld --dry-run
   ```
6. **Phase 0** (`phase0.mjs`) diagnoses the endpoints from this host and checks the proxy:
   ```bash
   node suites/realworld/phase0.mjs --local-only   # only the local checks: nothing is sent to an endpoint
   node suites/realworld/phase0.mjs --dry-run      # list the 44 live requests and the 10 engine runs
   node suites/realworld/phase0.mjs                # the local checks, then the live requests
   ```
   - **The local checks** run the suite's own proxy configuration against an echo server, with every upstream replaced. They check:
     - what reaches the upstream and what reaches the client, with and without the proxy, for both engines and for a client's requests;
     - the rewritten service descriptions and the method fallback;
     - that VoRD-aware Comunica sends Bgee's queries with GET, as Bgee's policy requires, while baseline Comunica needs the method fallback for its long queries;
     - the log and the statistics;
     - the safety backstop;
     - the VoRD files;
     - that the proxy listens on 127.0.0.1 only.
   - **The live requests,** one at a time with the cool-downs:
     - per endpoint, one GET of its service description through the proxy and one directly;
     - UniProt and Bgee once more with Comunica's own User-Agent;
     - a constant query to UniProt and Bgee, through the proxy and directly;
     - round E: both engines run a light query endpoint-side through the proxy on UniProt, Wikidata, EMI, IDSM's ChEBI endpoint and Bgee, the members where the proxy's handling of descriptions and URLs matters.

     The live checks compare every proxied exchange with its direct control: the status, the headers (apart from those that change with every response, or with a cache hit on one side only), and the body. The body must be identical, the same RDF graph (blank-node labels aside), or identical apart from per-response tokens such as Cloudflare's nonces. They also derive from each service description the URL that Comunica would query. In round E, every engine request must go through the proxy, and the query must be answered.
   - **Output:** `results/<name>/`, with `report.md` and `checks.jsonl`. The live run stops if a local check fails.

The campaign starts its own proxy on 127.0.0.1 (admin port 3299) and stops it at the end, so no other proxy may use those ports.

## Running

| To run | Command |
|---|---|
| Everything, in one pass | `node harness/run.mjs --suite realworld --name <name>` |
| Only without SERVICE, with both engines | `node harness/run.mjs --suite realworld --setups client-no-service` |
| Only without SERVICE, with VoRD-aware Comunica alone | `node harness/run.mjs --suite realworld --setups client-no-service --engines D-vord-full` |
| Only the rescue queries | `node harness/run.mjs --suite realworld --sets rescue` |
| A few queries | `node harness/run.mjs --suite realworld --queries '51,emi#examples013'` |
| A preset | `--preset full`, `endpoint-side`, `service`, `no-service`, `control`, `references` or `pilot` |
| A later part of the same campaign | the same `--name`, with `--resume` |

**Limits per run:**

| Set-up | Time limit | Request cap |
|---|---|---|
| `endpoint-side` | 600 s (1,800 s for queries that take over 60 s endpoint-side) | none |
| `client-service` | 600 s (1,800 s for slow queries, as above) | 20,000 requests |
| `client-no-service` | none | 250,000 requests |

- **Stall guard:** a run that sends no request, receives no response and produces no result for 30 minutes ends as `stalled`.
- **Cool-downs:** each endpoint host gets a pause between runs: 60 s for the Wikidata Query Service, 10 s for UniProt, and 5 s otherwise.
- **The safety backstop** in `endpoints.json`, per host:
  - at most 32 requests in flight;
  - a daily request budget, provisional until the pilot;
  - a breaker on storms of 403 or 5xx.

  Runs whose endpoints it has stopped are skipped, and `--resume` tries them again.

**Analysis:** `node harness/analyze.mjs results/<name>` writes the summary, the control of decision 6, the references and the rescue queries to `results/<name>/analysis/`.

## What a campaign keeps

Everything about a campaign is in `results/<name>/`. Its `README.md` lists the parts:
- `campaign.json`: selection, settings, identification, versions;
- `environment.jsonl`: the machine;
- `inputs/`: the catalogue lock, the endpoints file and policies, the VoRD files as served, and the engines;
- `references/`;
- `runs/<query>/<set-up>__<engine>/`: the job, result, answers, requests and stderr of each run;
- `runs.jsonl` and `blocks.jsonl`;
- `proxy/`: the proxy's log of every request;
- `analysis/`.

## Files

| File | Contents |
|---|---|
| `suite.json` | The suite, its presets and limits |
| `endpoints.json` | The 19 endpoints, as pass-through members on ports 3200–3218. Every member's URL ends in `/sparql` (`memberPath`), such as `http://localhost:3202/real/sparql` for EMI, because the suite assumes that every member is a SPARQL endpoint |
| `policies/<member>.json` | The known policy of each endpoint: restrictions with their evidence (documented, measured or observed), observations (phase 0's included), and sources. Endpoints without a known policy describe nothing. |
| `phase0.mjs` | Phase 0: the local checks of the proxy, and the diagnosis of the endpoints |
| `catalogue.lock.json` | The imported catalogue: per query, its set, target, members, expected result, and the text of each set-up |
| `import-catalogue.mjs` | The import |
| `contact.example.json` | The format of `contact.json` |

The offline check in [`../realworld-offline/`](../realworld-offline/) runs the same machinery on fixture queries over local stores:
```bash
bash suites/realworld-offline/setup.sh
node suites/realworld-offline/check.mjs
```

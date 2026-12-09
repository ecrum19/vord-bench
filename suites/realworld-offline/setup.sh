#!/usr/bin/env bash
# Set up the offline check of the realworld suite: start the three local stores, load their data, and import the
# fixture catalogue into suites/realworld-offline/catalogue.lock.json. Nothing is sent to a public endpoint.
# Then run the check: node suites/realworld-offline/check.mjs
set -euo pipefail
cd "$(dirname "$0")/../.."

docker compose -f suites/realworld-offline/docker-compose.yml up -d
for store in proteins:7911 reactions:7912 names:7913; do
  name="${store%%:*}"
  port="${store##*:}"
  for attempt in $(seq 1 30); do
    if curl -sf -o /dev/null "http://127.0.0.1:${port}/query?query=ASK%7B%7D"; then
      break
    fi
    sleep 1
  done
  curl -sf -X POST -H 'content-type: application/sparql-update' --data 'CLEAR DEFAULT' "http://127.0.0.1:${port}/update"
  curl -sf -X POST -H 'content-type: text/turtle' --data-binary "@suites/realworld-offline/data/${name}.ttl" "http://127.0.0.1:${port}/store?default"
  echo "loaded ${name} on 127.0.0.1:${port}"
done

node suites/realworld/import-catalogue.mjs \
  --catalogue suites/realworld-offline/catalogue/catalogue.json \
  --expected suites/realworld-offline/catalogue/expected-results.json \
  --endpoints suites/realworld-offline/endpoints.json \
  --out suites/realworld-offline/catalogue.lock.json

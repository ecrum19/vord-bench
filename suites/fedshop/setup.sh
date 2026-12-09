#!/usr/bin/env bash
# Set up the fedshop suite of vord-bench (PLAN-FEDSHOP.md): FedShop's pinned files, Virtuoso with FedShop's database,
# the proxy, the engines and the ground truth. Steps whose output already exists are skipped, so the script can be re-run.
#
# Environment:
#   COMUNICA_DIR       checkout of the Comunica fork (default: comunicaDir of suites/fedshop/suite.json)
#   COMUNICA_REPO      repository to clone it from, if it is missing (default: https://github.com/ecrum19/comunica.git)
#   COMUNICA_REF       commit to check out when cloning (default: the commit in the name of comunicaDir)
#   FEDSHOP_DOWNLOADS  a directory that already holds FedShop's files (for example from an earlier download); files
#                      with the right MD5 are linked from there instead of downloaded
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
SUITE=suites/fedshop
DATA=data/fedshop
RECORD=12204740
DEFAULT_COMUNICA=$(node -p "require('./$SUITE/suite.json').comunicaDir")
COMUNICA_DIR=$(realpath -m "${COMUNICA_DIR:-$ROOT/$DEFAULT_COMUNICA}")
COMUNICA_REPO=${COMUNICA_REPO:-https://github.com/ecrum19/comunica.git}
COMUNICA_REF=${COMUNICA_REF:-${DEFAULT_COMUNICA##*-}}
HOST_UID=$(id -u)
HOST_GID=$(id -g)
export COMUNICA_DIR HOST_UID HOST_GID
COMPOSE=(docker compose -f "$SUITE/docker-compose.yml")

# The files of Zenodo record 12204740 (FedShop200, version 8) that the suite uses, with their MD5 sums.
FILES=(
  "fedshop-virtuoso.db 2afaf9008f09e29d482b73be7f6a0559"
  "fedshop-workload.txt 8dbb970d51c2f603a44810a63853a474"
  "gen-model.zip 950255769910784b8af62b3ec1972c40"
)

step() { printf '\n== %s\n' "$*"; }
md5() { md5sum "$1" | cut -d' ' -f1; }

step "Checking tools"
docker compose version
for tool in curl unzip md5sum; do command -v "$tool" > /dev/null || { echo "$tool is needed"; exit 1; }; done
node -e 'const [major] = process.versions.node.split("."); if (major < 20) { console.error(`Node ${process.version} is too old; use Node 20 or later`); process.exit(1); } console.log(`Node ${process.version}`)'

step "Comunica fork -> $COMUNICA_DIR"
if [ ! -d "$COMUNICA_DIR" ]; then
  YARN=(yarn)
  command -v yarn > /dev/null || YARN=(npx --yes yarn@1.22.22)
  git clone "$COMUNICA_REPO" "$COMUNICA_DIR"
  git -C "$COMUNICA_DIR" checkout --quiet "$COMUNICA_REF"
  (cd "$COMUNICA_DIR" && "${YARN[@]}" install --frozen-lockfile && "${YARN[@]}" run build:engines)
fi
echo "Using $(git -C "$COMUNICA_DIR" log --oneline -1)"

step "FedShop's files (Zenodo record $RECORD)"
mkdir -p "$DATA/downloads"
for entry in "${FILES[@]}"; do
  read -r name sum <<< "$entry"
  target="$DATA/downloads/$name"
  if [ -f "$target" ] && [ "$(md5 "$target")" = "$sum" ]; then
    echo "$name: present"
    continue
  fi
  rm -f "$target"
  if [ -n "${FEDSHOP_DOWNLOADS:-}" ] && [ -f "$FEDSHOP_DOWNLOADS/$name" ] && [ "$(md5 "$FEDSHOP_DOWNLOADS/$name")" = "$sum" ]; then
    ln "$FEDSHOP_DOWNLOADS/$name" "$target" 2> /dev/null || cp "$FEDSHOP_DOWNLOADS/$name" "$target"
    echo "$name: from $FEDSHOP_DOWNLOADS"
  else
    curl -fL --retry 3 -o "$target.part" "https://zenodo.org/api/records/$RECORD/files/$name/content"
    mv "$target.part" "$target"
  fi
  [ "$(md5 "$target")" = "$sum" ] || { echo "$name: MD5 mismatch"; exit 1; }
done

step "FedShop's reference answers at batch 0"
if [ ! -d "$DATA/reference/benchmark/generation" ]; then
  unzip -q "$DATA/downloads/gen-model.zip" 'benchmark/generation/q*/instance_*/batch_0/results.csv' -d "$DATA/reference"
fi
echo "$(find "$DATA/reference" -name results.csv | wc -l) reference answers"

step "Virtuoso"
mkdir -p "$DATA/db" results/proxy-fedshop
if [ ! -f "$DATA/db/virtuoso.db" ]; then
  # A copy, not a link: Virtuoso writes to its database file.
  cp "$DATA/downloads/fedshop-virtuoso.db" "$DATA/db/virtuoso.db"
fi
"${COMPOSE[@]}" up -d virtuoso
for _ in $(seq 1 90); do
  curl -fsS -o /dev/null 'http://localhost:8890/sparql?query=ASK%7B%7D' 2> /dev/null && break
  sleep 2
done
curl -fsS -o /dev/null 'http://localhost:8890/sparql?query=ASK%7B%7D'
# The image applies the settings of docker-compose.yml only when it creates virtuoso.ini, so check the file: every
# occurrence of these keys (outside comments) must have the suite's value.
settings=$("${COMPOSE[@]}" exec -T virtuoso sed -nE 's/;.*//; s/[[:space:]]//g; /^(ServerThreads|MaxClientConnections|ResultSetMaxRows|MaxQueryExecutionTime|MaxQueryCostEstimationTime|NumberOfBuffers)=/p' /database/virtuoso.ini)
wrong=""
for want in ServerThreads=20 MaxClientConnections=20 ResultSetMaxRows=0 MaxQueryExecutionTime=0 MaxQueryCostEstimationTime=0 NumberOfBuffers=680000; do
  values=$(grep "^${want%%=*}=" <<< "$settings" || true)
  if [ -z "$values" ] || grep -qvx "$want" <<< "$values"; then
    wrong="$wrong ${want%%=*}"
  fi
done
if [ -n "$wrong" ]; then
  echo "Virtuoso's settings differ from docker-compose.yml in:$wrong"
  echo "$settings"
  echo "Stop it (docker compose -f $SUITE/docker-compose.yml down), remove $DATA/db/virtuoso.ini (it belongs to root), and run this again."
  exit 1
fi
echo "Virtuoso is ready: 20 threads, no row cap, no timeouts"

step "Proxy"
"${COMPOSE[@]}" up -d proxy
for _ in $(seq 1 30); do
  curl -fsS -o /dev/null http://localhost:4099/health 2> /dev/null && break
  sleep 1
done
curl -fsS http://localhost:4099/health | head -c 300 && echo

step "Engines"
node harness/generate-engines.mjs --suite fedshop

step "Ground truth"
node harness/ground-truth.mjs --suite fedshop

step "Done"
echo "Check the setup with: node harness/run.mjs --suite fedshop --dry-run; then run the minimal check: node harness/run.mjs --suite fedshop --preset minimal"

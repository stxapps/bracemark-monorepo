#!/usr/bin/env bash
#
# Deploy one of the two static-export Next apps to its S3 bucket and invalidate
# the CloudFront distribution in front of it.
#
#   tools/scripts/deploy-static.sh <web|site> <staging|production> [options]
#
# Normally reached through the root package.json aliases:
#
#   npm run deploy:web:staging      npm run deploy:web:production
#   npm run deploy:site:staging     npm run deploy:site:production
#
# Bucket names, the two tiers and the hosts they serve are fixed by
# docs/hosting.md, _naming conventions_ — keep the table below in step with it.
#
# WHY THIS SCRIPT BUILDS RATHER THAN JUST UPLOADING `out/`
#
# `NEXT_PUBLIC_API_URL` and friends are baked into the bundle at build time, so
# staging and production are genuinely different artifacts from the same commit
# and are never promoted (docs/hosting.md, _cors & frontend↔backend wiring_).
# A deploy script that only uploads whatever is sitting in `out/` will happily
# push a staging bundle — pointing at api.dryrunbase.com, with the Paddle
# sandbox token — to the production bucket, and nothing about the resulting site
# looks wrong until someone tries to sign in. So this script owns the build, and
# verifies the tier afterwards regardless of who built it (see `verify_tier`),
# which is also what makes `--skip-build` safe.
#
# It also records WHICH COMMIT it shipped — `/deploy.json` in the bucket, and on
# production a git tag, pushed to origin — and refuses to ship uncommitted work
# to production, because a tag on a commit the build did not come from is worse
# than no tag
# (tools/scripts/deploy-commit.sh; docs/hosting.md, _which commit is live_).
#
# Requires: aws-cli v2, git, and this tier's AWS credentials.

set -euo pipefail

readonly REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# --- Cache-Control ---------------------------------------------------------
#
# Three classes, keyed off the path/extension rather than a hand-maintained list
# of filenames — a list rots silently the first time someone adds an icon.
#
#   immutable  everything under `_next/` is content-hashed or build-ID-scoped
#              (`_next/static/chunks/…`, `_next/<buildId>/…`), so a given URL can
#              never change meaning. Cache forever, never delete (see below).
#   week       icons, social images, favicon, and the marketing site's demo
#              clip — real files with stable names, so a changed one needs the
#              CloudFront invalidation to appear.
#   document   HTML, the `.txt` RSC payloads Next 16 emits beside it,
#              manifest.json, build.json, robots.txt, sitemap.xml, feed.xml.
#              They change under a stable name, so a BROWSER revalidates them
#              on every load (`max-age=0, must-revalidate`). CloudFront does
#              not: `s-maxage` is read by shared caches only, and the deploy's
#              `/*` invalidation is what makes the edge fetch a new copy. Without it
#              every page view was a conditional GET from the edge to S3 — a
#              `RefreshHit`, ~0.9 s to first byte from a far POP against ~0.13 s
#              for a `Hit`. A week is the bound for a deploy run with
#              `--no-invalidate`, the same as the week class above.
#   revalidate bracemark-web's sw.js and /deploy.json — never held at the edge.
#              sw.js because a worker that installs while the edge still holds
#              the previous build's HTML precaches that HTML under THIS build's
#              revisions, and keeps it until the next deploy; so it is also
#              uploaded last, once the invalidation has completed (_publish the
#              worker_, below). deploy.json because it is written before the
#              invalidation and must be true with `--no-invalidate` too.
#              docs/hosting.md, _deploying the static sites_.
readonly CACHE_IMMUTABLE="public, max-age=31536000, immutable"
readonly CACHE_WEEK="public, max-age=604800"
readonly CACHE_DOCUMENT="public, max-age=0, must-revalidate, s-maxage=604800"
readonly CACHE_REVALIDATE="public, max-age=0, must-revalidate"

usage() {
  cat >&2 <<'USAGE'
Usage: deploy-static.sh <web|site> <staging|production> [options]

Options:
  --skip-build          Deploy the existing out/ instead of rebuilding.
                        The tier check still runs.
  --dry-run             Print what would sync; upload nothing, invalidate nothing.
  --no-invalidate       Skip the CloudFront invalidation (opt out explicitly).
                        Pages already at the edge stay for up to a week.
                        web: also leaves sw.js unpublished and unchecked.
  --no-wait             Create the invalidation but don't wait for it to finish.
                        web: also leaves sw.js unpublished and unchecked.
  --distribution-id ID  Override the distribution id for this run.
  --allow-dirty         Deploy with uncommitted changes, untagged.
                        A warning on staging; required on production.
  --no-push             Tag a production deploy but don't push the tag to origin.
  --yes, -y             Don't prompt before a production deploy.
  -h, --help            Show this message.

Environment (read from the shell first, then from a gitignored root .env.local):
  CLOUDFRONT_DISTRIBUTION_ID_<APP>_<TIER>   e.g. CLOUDFRONT_DISTRIBUTION_ID_WEB_PRODUCTION
  AWS_PROFILE / AWS_REGION                  passed through to the aws cli
USAGE
}

die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
step() { printf '\n\033[1m==>\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }

# --- arguments -------------------------------------------------------------

case "${1:-}" in -h|--help) usage; exit 0 ;; esac
[ "$#" -ge 2 ] || { usage; exit 1; }

readonly APP="$1"
readonly TIER="$2"
shift 2

case "$APP" in
  web|site) ;;
  *) die "unknown app '$APP' (expected 'web' or 'site')" ;;
esac
case "$TIER" in
  staging|production) ;;
  *) die "unknown tier '$TIER' (expected 'staging' or 'production')" ;;
esac

SKIP_BUILD=false
DRY_RUN=false
INVALIDATE=true
WAIT_FOR_INVALIDATION=true
ALLOW_DIRTY=false
PUSH_TAGS=true
ASSUME_YES=false
DISTRIBUTION_ID=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=true ;;
    --dry-run) DRY_RUN=true ;;
    --no-invalidate) INVALIDATE=false ;;
    --no-wait) WAIT_FOR_INVALIDATION=false ;;
    --distribution-id) shift; [ "$#" -gt 0 ] || die "--distribution-id needs a value"; DISTRIBUTION_ID="$1" ;;
    --allow-dirty) ALLOW_DIRTY=true ;;
    --no-push) PUSH_TAGS=false ;;
    --yes|-y) ASSUME_YES=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option '$1'" ;;
  esac
  shift
done

readonly PROJECT="@stxapps/bracemark-$APP"
readonly APP_DIR="$REPO_ROOT/apps/bracemark-$APP"
readonly OUT_DIR="$APP_DIR/out"
readonly BUCKET="bracemark-$APP-$TIER"          # docs/hosting.md, _naming conventions_
readonly S3_URI="s3://$BUCKET"

# The build reads .env.staging via the target's `envFile`; production is what
# `next build` loads by itself from .env.production (docs/env-files.md).
if [ "$TIER" = "staging" ]; then
  readonly ENV_FILE="$APP_DIR/.env.staging"
  readonly OTHER_ENV_FILE="$APP_DIR/.env.production"
else
  readonly ENV_FILE="$APP_DIR/.env.production"
  readonly OTHER_ENV_FILE="$APP_DIR/.env.staging"
fi

# --- preflight -------------------------------------------------------------

# The distribution ids and AWS_PROFILE are per-machine values that don't belong
# in a tracked file, so they live in the gitignored root `.env.local`
# (docs/env-files.md, _what's committed vs ignored_). Nx auto-loads the root
# `.env`/`.env.local` for `nx run*`, but the npm alias reaches this script
# through bash, which loads nothing — so read the file here, before the aws cli
# is asked for anything. Parsed rather than sourced: a dotenv line is not shell
# (`FOO=a b` is a syntax error to `.`, and a stray command in there would run).
# Anything already exported WINS — CI passes these as real env vars, and a
# developer's `AWS_PROFILE=… npm run deploy:…` has to beat the file too.
load_root_env_local() {
  local file="$REPO_ROOT/.env.local" line key value
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"          # leading whitespace
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac      # not a KEY=value line
    line="${line#export }"
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in ''|*[!A-Za-z0-9_]*) continue ;; esac   # not a shell name
    if [ -n "${!key:-}" ]; then continue; fi
    case "$value" in                                 # one layer of quotes
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
    export "$key=$value"
  done < "$file"
}
load_root_env_local

command -v aws >/dev/null 2>&1 || die "aws cli not found — https://aws.amazon.com/cli/"
[ -f "$ENV_FILE" ] || die "missing $ENV_FILE"

step "Deploying bracemark-$APP → $S3_URI ($TIER)"

# Before any credential is asked for: nothing below can make a dirty production
# deploy acceptable, so it is the cheapest thing to fail on.
. "$REPO_ROOT/tools/scripts/deploy-commit.sh"
resolve_deploy_commit

if ! CALLER="$(aws sts get-caller-identity --query 'Account' --output text 2>/dev/null)"; then
  die "no usable AWS credentials (check AWS_PROFILE / aws configure)"
fi
note "aws account: $CALLER${AWS_PROFILE:+  (profile: $AWS_PROFILE)}"

# Credentials are scoped per tier, so the wrong ones may not reach this bucket at
# all. Failing here beats discovering it half-synced.
aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 \
  || die "bucket '$BUCKET' is not reachable from account $CALLER"

# Resolve the distribution id BEFORE anything is uploaded. Finding out it is
# missing after the syncs have run would leave the bucket updated and the CDN
# still serving the previous build.
if [ "$INVALIDATE" = true ] && [ "$DRY_RUN" = false ]; then
  if [ -z "$DISTRIBUTION_ID" ]; then
    APP_UPPER="$(printf '%s' "$APP" | tr '[:lower:]' '[:upper:]')"
    TIER_UPPER="$(printf '%s' "$TIER" | tr '[:lower:]' '[:upper:]')"
    VAR_NAME="CLOUDFRONT_DISTRIBUTION_ID_${APP_UPPER}_${TIER_UPPER}"
    eval "DISTRIBUTION_ID=\${$VAR_NAME:-}"
    [ -n "$DISTRIBUTION_ID" ] || die "\$$VAR_NAME is not set (shell or $REPO_ROOT/.env.local).
       Set it, pass --distribution-id, or pass --no-invalidate to skip on purpose."
  fi
  note "cloudfront: $DISTRIBUTION_ID"
fi

if [ "$TIER" = "production" ] && [ "$DRY_RUN" = false ] && [ "$ASSUME_YES" = false ]; then
  if [ ! -t 0 ]; then
    die "production deploy in a non-interactive shell — pass --yes if you mean it"
  fi
  printf '\n    This is \033[1mPRODUCTION\033[0m (%s). Type the bucket name to continue: ' "$BUCKET"
  read -r CONFIRM
  [ "$CONFIRM" = "$BUCKET" ] || die "aborted"
fi

# --- build -----------------------------------------------------------------

if [ "$SKIP_BUILD" = true ]; then
  step "Skipping build (--skip-build)"
  [ -d "$OUT_DIR" ] || die "$OUT_DIR does not exist — drop --skip-build"
else
  step "Building $PROJECT for $TIER"
  # The Node a build runs on is part of what a rebuild has to match, and the
  # check rebuilds on the one `.nvmrc` pins (tools/scripts/verify-build.mjs,
  # docs/reproducible-builds.md, _what a stranger needs to rebuild_). A warning,
  # not a refusal: a staging build on another Node is a normal thing to try.
  PINNED_NODE="$(tr -d '[:space:]' < "$REPO_ROOT/.nvmrc")"
  if [ "$(node --version)" != "v${PINNED_NODE#v}" ]; then
    warn "building on Node $(node --version), but .nvmrc pins $PINNED_NODE: a rebuild on $PINNED_NODE may not match this deploy (docs/reproducible-builds.md)"
  fi
  # `production` is the default configuration: .env.production is what plain
  # `next build` loads. Only staging needs to be named.
  if [ "$TIER" = "staging" ]; then
    (cd "$REPO_ROOT" && npx nx build "$PROJECT" --configuration=staging)
  else
    (cd "$REPO_ROOT" && npx nx build "$PROJECT")
  fi
fi

[ -f "$OUT_DIR/index.html" ] || die "$OUT_DIR/index.html missing — the export did not produce a site"

# --- the tier check --------------------------------------------------------
#
# The two tiers sit on different REGISTRABLE DOMAINS — bracemark.com vs
# dryrunbase.com (docs/hosting.md, _why staging is a separate registrable
# domain_) — and every NEXT_PUBLIC_*_URL is inlined into the bundle at build
# time. So the artifact carries proof of which tier it was built for, and a
# mis-tiered deploy is catchable before it lands.
#
# Keyed on each var's ORIGIN (scheme + host), NOT on its registrable domain.
# The domain is the tempting key — it is what actually separates the tiers — but
# bracemark-site's own CONTENT names `bracemark.com` in prose that is
# deliberately tier-independent: support@/security@/abuse@bracemark.com, the
# "bracemark.com and app.bracemark.com" scope lines in /terms and /privacy, and
# the `https://bracemark.com/extractor` User-Agent that /extractor publishes to
# the operators of sites we fetch (docs/link-extraction-server.md). None of that
# moves per tier, so a domain-keyed check rejects
# EVERY `deploy:site:staging` and no rebuild can fix it. An origin is specific
# enough to miss all of it and still catch what a mis-tiered bundle actually
# carries: the other tier's baked `https://api.*` / `https://app.*` values.
#
# Still satisfied by ANY of this tier's origins rather than all of them:
# bracemark-site declares NEXT_PUBLIC_API_URL but never mentions the api at all,
# so an all-of check would reject every site deploy for the opposite reason.
#
# The discriminating origins are computed as the difference between the two env
# files, so a third-party origin present in both tiers (Paddle, say) cancels out
# automatically.
#
# Matching is by substring, deliberately: `https://dryrunbase.com` has to catch
# `https://dryrunbase.com/support`. The trap that leaves is an env file naming a
# bare apex that PREFIXES a hard-coded content URL — add
# `NEXT_PUBLIC_SITE_URL=https://bracemark.com` to bracemark-site's env files and
# the /extractor User-Agent above starts matching again. That fails loudly here
# rather than shipping something wrong, but it is why this is not narrowed to
# whole-URL equality either: the bundle rewrites these into longer strings.

# Origin (scheme + host) of every NEXT_PUBLIC_*_URL in an env file.
env_origins() {
  sed -n 's|^[[:space:]]*NEXT_PUBLIC_[A-Z0-9_]*=\(https\{0,1\}://[^/"'"'"'[:space:]]*\).*|\1|p' "$1" \
    | sort -u
}

# Binary chunks under _next/static/media would only produce noise.
GREP_IN=( --include='*.js' --include='*.html' --include='*.txt' --include='*.json' )

verify_tier() {
  local want forbid o found
  want="$(comm -23 <(env_origins "$ENV_FILE") <(env_origins "$OTHER_ENV_FILE"))"
  forbid="$(comm -13 <(env_origins "$ENV_FILE") <(env_origins "$OTHER_ENV_FILE"))"

  if [ -z "$want" ]; then
    note "skipped: $ENV_FILE and $OTHER_ENV_FILE name no distinguishing origin"
    return 0
  fi

  found=false
  for o in $want; do
    if grep -rlF "${GREP_IN[@]}" -e "$o" "$OUT_DIR" >/dev/null 2>&1; then
      found=true
      note "ok: bundle references $o"
    fi
  done
  [ "$found" = true ] \
    || die "the build in out/ never mentions $(echo $want) — it is not a $TIER build.
       Rebuild without --skip-build."

  for o in $forbid; do
    if grep -rlF "${GREP_IN[@]}" -e "$o" "$OUT_DIR" >/dev/null 2>&1; then
      die "the build in out/ references '$o', which belongs to the other tier.
       Refusing to publish it to $BUCKET.
       Either it is a stale build (rebuild without --skip-build), or something in
       the source hard-codes that origin instead of reading it from $ENV_FILE:
       grep -rl '$o' $OUT_DIR"
    fi
  done
}

step "Verifying the bundle is a $TIER build"
verify_tier

# --- the worker check ------------------------------------------------------
#
# bracemark-web only: the marketing site has no service worker.
#
# A browser that has installed the worker keeps it until a NEW one finishes
# installing, and that install is all-or-nothing — one precache URL that does not
# answer 200 throws the new worker away and leaves the previous one, with its
# precache, in control of every installed browser, silently: online the new
# pages still arrive from the network, so nothing looks wrong, while the build
# a device opens offline stays the old one
# (docs/offline-mode.md, _`/sw.js` is permanent_). So the manifest
# is checked twice: here against `out/`, before a byte is published, and again
# against the real host once the CDN serves the new build (`verify_service_worker_live`
# below) — the half no local server can stand in for, because whether a URL
# resolves there is the CloudFront function's and the bucket's doing.
readonly CHECK_SERVICE_WORKER="$REPO_ROOT/tools/scripts/check-service-worker.mjs"

# The host this tier's app answers on — the build's own NEXT_PUBLIC_APP_URL.
app_origin() {
  sed -n 's|^[[:space:]]*NEXT_PUBLIC_APP_URL=["'"'"']\{0,1\}\(https\{0,1\}://[^/"'"'"'[:space:]]*\).*|\1|p' "$ENV_FILE" \
    | head -n 1
}

verify_service_worker_live() {
  local origin status=0
  origin="$(app_origin)"
  [ -n "$origin" ] || die "$ENV_FILE names no NEXT_PUBLIC_APP_URL — cannot check the deployed worker"
  step "Checking the deployed service worker at $origin"
  node "$CHECK_SERVICE_WORKER" "$OUT_DIR" --origin "$origin" || status=$?
  [ "$status" -ne 0 ] || return 0
  # 3: no answer, after retries. The upload and the invalidation are done, so there is
  # nothing to fix or redeploy, only a check to finish.
  [ "$status" -ne 3 ] || die "the deploy is complete, but its worker is NOT checked: $origin
       could not be reached from this machine. Check it once it can be:
       node tools/scripts/check-service-worker.mjs apps/bracemark-$APP/out --origin $origin"
  die "the bucket IS updated, but the worker users will fetch cannot install.
       Fix and redeploy: until then every installed browser keeps the previous
       worker, and opens the previous build whenever this host is unreachable."
}

if [ "$APP" = "web" ]; then
  step "Checking the service worker's precache against out/"
  node "$CHECK_SERVICE_WORKER" "$OUT_DIR" || die "refusing to publish a worker that cannot install"
fi

# --- sync ------------------------------------------------------------------
#
# Order matters: hashed assets go up BEFORE the HTML that references them, so a
# client that loads a fresh page mid-deploy can always resolve its chunks.

SYNC_FLAGS=( --no-progress )
[ "$DRY_RUN" = true ] && SYNC_FLAGS=( --no-progress --dryrun )

# .DS_Store is a real hazard here: apps/bracemark-web/public/.DS_Store gets
# copied into out/ by `next build` and would otherwise be published.
JUNK=( --exclude "*.DS_Store" )

# Anything not under `_next/` that a browser treats as an image — and `.mp4`,
# which is the same kind of file: a stable name, bytes that change only when it
# is re-rendered. Left out of this list it falls into DOCUMENTS below and is
# revalidated on every play. Ordering of the filters is significant — the aws
# cli applies them left to right, last match wins — so the `_next/*` exclusion
# comes last to keep the hashed fonts and images of `_next/static/media` out
# of this pass and in the immutable one above.
MEDIA=(
  --exclude "*"
  --include "*.png" --include "*.jpg" --include "*.jpeg" --include "*.gif"
  --include "*.svg" --include "*.webp" --include "*.avif" --include "*.ico"
  --include "*.mp4"
  --exclude "_next/*"
)

# The inverse of the two passes above: HTML, the `.txt` RSC payloads, sw.js,
# manifest.json, robots.txt, sitemap.xml — everything whose content changes
# under a stable name.
#
# `deploy.json` is excluded because it is not in out/ at all: `record_deploy`
# below writes it straight to the bucket, and without the exclusion this pass's
# --delete would remove the previous deploy's copy a moment before it is replaced.
#
# `sw.js` is excluded for the reason in the cache classes above: it goes up on
# its own, after the invalidation (_publish the worker_). Excluded rather than
# synced, so this pass's --delete leaves the live copy alone until then. The
# marketing site has no worker, so for it the filter matches nothing.
DOCUMENTS=(
  --exclude "_next/*"
  --exclude "deploy.json"
  --exclude "sw.js"
  --exclude "*.png" --exclude "*.jpg" --exclude "*.jpeg" --exclude "*.gif"
  --exclude "*.svg" --exclude "*.webp" --exclude "*.avif" --exclude "*.ico"
  --exclude "*.mp4"
)

step "Syncing _next/ (immutable, 1 year)"
# No --delete: a client that loaded the previous build is still fetching its
# chunks by hash, and deleting them breaks navigation for anyone mid-session.
# Old builds accumulate, and are left to. --size-only is safe precisely because
# these names are content-addressed — and it is also why `_next/` must never get
# an S3 lifecycle rule by age: an unchanged chunk is never re-uploaded, so its
# LastModified is its FIRST deploy, and the rule would expire chunks the live
# build still loads (docs/hosting.md, _deploying the static sites_).
aws s3 sync "$OUT_DIR/_next" "$S3_URI/_next" "${SYNC_FLAGS[@]}" \
  --size-only \
  "${JUNK[@]}" \
  --cache-control "$CACHE_IMMUTABLE"

step "Syncing images, icons and video (1 week)"
aws s3 sync "$OUT_DIR" "$S3_URI" "${SYNC_FLAGS[@]}" \
  --delete \
  "${MEDIA[@]}" \
  "${JUNK[@]}" \
  --cache-control "$CACHE_WEEK"

step "Syncing HTML, RSC payloads and manifests (browser revalidates; edge holds until invalidated)"
# Deliberately NOT --size-only: an edited page very often keeps its byte count.
aws s3 sync "$OUT_DIR" "$S3_URI" "${SYNC_FLAGS[@]}" \
  --delete \
  "${DOCUMENTS[@]}" \
  "${JUNK[@]}" \
  --cache-control "$CACHE_DOCUMENT"

# `aws s3 sync` guesses `.xml` as generic XML and does not preserve the build
# route's Content-Type. Re-upload the site's small feed with its RSS MIME type.
if [ "$APP" = "site" ]; then
  step "Setting the RSS feed content type"
  aws s3 cp "$OUT_DIR/feed.xml" "$S3_URI/feed.xml" "${SYNC_FLAGS[@]}" \
    --content-type "application/rss+xml; charset=utf-8" \
    --cache-control "$CACHE_DOCUMENT"
  # /llms.txt carries curly quotes, and sync publishes `.txt` as bare
  # `text/plain` — no charset, so a reader is left to guess the encoding.
  step "Setting the llms.txt charset"
  aws s3 cp "$OUT_DIR/llms.txt" "$S3_URI/llms.txt" "${SYNC_FLAGS[@]}" \
    --content-type "text/plain; charset=utf-8" \
    --cache-control "$CACHE_DOCUMENT"
fi

# --- record ----------------------------------------------------------------
#
# The bucket now holds this build, so this is the moment "which commit is live"
# changes — before the invalidation, not after it: a failed invalidation or a
# failed worker check below leaves the bucket updated all the same.
#
# Recorded twice on production, because the two answer different questions. The
# TAG is the history; it is pushed at the very end (`push_deploy_tags`), once
# nothing below is waiting on this script. `/deploy.json` is the deployed site's
# own answer, readable from anywhere with a `curl` — and on staging, which is
# never tagged, the only one.
#
# It is a deploy-time file rather than a field in the build (bracemark-web's
# `/build.json`, say), deliberately. `nx build` is cached and `--skip-build`
# exists, so a commit baked in at build time names the commit of the BUILD, which
# need not be this one — and forcing a rebuild per commit to fix that would mint
# a new build id, and with it a service worker update and an update pill, for
# every deploy that changed nothing in the app (docs/offline-mode.md, _which
# build is this page_). Written straight to the bucket for the same reason: out/
# is the build target's cached output and stays exactly what the build produced.
#
# It is the operator's record, NOT a claim to anyone else: a self-reported sha
# proves nothing about the bytes beside it (docs/brand-assets.md, _the source —
# what we may claim_).
record_deploy() {
  local tag_field=""
  name_deploy
  step "Recording the deploy"
  tag_deploy
  [ -z "$DEPLOY_TAG" ] || tag_field="$(printf ',"tag":"%s"' "$DEPLOY_TAG")"
  printf '{"commit":"%s","dirty":%s,"deployedAt":"%s"%s}\n' \
    "$DEPLOY_COMMIT" "$DEPLOY_DIRTY" "$DEPLOY_AT" "$tag_field" \
    | aws s3 cp - "$S3_URI/deploy.json" --no-progress \
        --content-type "application/json" \
        --cache-control "$CACHE_REVALIDATE" \
    || die "the bucket IS updated, but /deploy.json still names the previous deploy.
       Re-run the deploy to correct it."
  note "wrote $S3_URI/deploy.json"
}

if [ "$DRY_RUN" = false ]; then record_deploy; fi

# --- invalidate ------------------------------------------------------------

#
# _publish the worker_ — bracemark-web's `/sw.js` goes up only once the edge can
# no longer answer with the previous build's documents. The DOCUMENTS pass held
# it back. Two orders were possible, and only one of them heals by itself:
#
#   - new worker, old edge (what uploading it with the HTML allowed): a browser
#     that re-fetches /sw.js mid-invalidation installs the new worker, whose
#     precache then fetches each page THROUGH the edge — still holding the old
#     HTML for up to a week (CACHE_DOCUMENT) — and files it under the new
#     revision. Nothing re-fetches it until a later deploy changes the revision,
#     so the device opens the old build offline, against a worker that thinks it
#     is current. Silent: every URL still answers 200 (docs/offline-mode.md,
#     _`/sw.js` is permanent_, case 3).
#   - old worker, new edge (this order): a browser still on the old worker sees
#     new pages online, exactly as it does after any deploy, and installs the
#     new worker on its next navigation once it is up.
#
# No second invalidation for it: sw.js is CACHE_REVALIDATE, so the edge keeps
# any copy it fetched in between for CachingOptimized's minimum TTL (1 s) only.
publish_service_worker() {
  step "Publishing the service worker (after the invalidation)"
  aws s3 cp "$OUT_DIR/sw.js" "$S3_URI/sw.js" --no-progress \
    --content-type "text/javascript" \
    --cache-control "$CACHE_REVALIDATE" \
    || die "the bucket holds this build EXCEPT /sw.js, which is still the previous
       build's. Re-run the deploy with --skip-build to publish it."
}

# Printed whenever the run ends without publishing it, so the bucket is never
# left on the previous worker without saying how to finish.
service_worker_unpublished() {
  note "/sw.js NOT published — the bucket still serves the previous build's worker,"
  note "so installed browsers stay on the previous precache. To finish, once the"
  note "invalidation has completed, re-run: npm run deploy:web:$TIER -- --skip-build"
}

if [ "$DRY_RUN" = true ]; then
  if [ "$APP" = "web" ]; then note "(a real run uploads sw.js last, after the invalidation completes)"; fi
  step "Dry run — nothing was uploaded and no invalidation was created"
  exit 0
fi

if [ "$INVALIDATE" = false ]; then
  step "Skipping CloudFront invalidation (--no-invalidate)"
  note "the 1-week assets and any page already at the edge serve stale for up to a week"
  if [ "$APP" = "web" ]; then service_worker_unpublished; fi
  push_deploy_tags
  exit 0
fi

step "Invalidating CloudFront $DISTRIBUTION_ID"
# `/*` counts as a single path against the free tier, and re-fetching an
# immutable asset costs one conditional request, so there is nothing to gain
# from a narrower path list.
INVALIDATION_ID="$(aws cloudfront create-invalidation \
  --distribution-id "$DISTRIBUTION_ID" \
  --paths '/*' \
  --query 'Invalidation.Id' --output text)"
note "invalidation: $INVALIDATION_ID"

if [ "$WAIT_FOR_INVALIDATION" = true ]; then
  note "waiting for it to complete (usually under 3 minutes; --no-wait to skip)"
  aws cloudfront wait invalidation-completed \
    --distribution-id "$DISTRIBUTION_ID" --id "$INVALIDATION_ID"
  # Only now can no edge answer with the previous build's documents.
  if [ "$APP" = "web" ]; then
    publish_service_worker
    verify_service_worker_live
  fi
elif [ "$APP" = "web" ]; then
  service_worker_unpublished
fi

push_deploy_tags

step "Deployed bracemark-$APP to $TIER"

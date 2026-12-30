#!/usr/bin/env bash
#
# The commits production's api may never go back past. SOURCED by
# tools/scripts/deploy-worker.sh, never run.
#
# An older Worker is safe against a newer schema, because migrations only add. It isn't
# always safe against the DATA and the CLIENTS a newer one has met since
# (docs/hosting.md, _rolling back_). Each commit below changed what production holds, and
# an api from before it does harm that nothing reports: it answers, and is wrong.
#
# A floor counts from the first production deploy that has it, read from the `api/*` tags.
# Until then an older commit is still an ordinary deploy, a hotfix included. The tags are
# fetched first, since the deploy may have been made from another clone. One that was never
# tagged can't be seen from here, so an older commit is never let through without a word.
#
# ⚠ `wrangler rollback` does not come through here. The doc is the only thing in its way.
#
# Expects from the caller: REPO_ROOT, and the `die` and `warn` helpers.

# <commit> <what an api from before it does>
#
# Key rotation came in with 915570c9, but its floor is the commit that made it safe to ship:
# nothing in between was ever on production, or should be.
readonly API_FLOORS=(
  "99f81b12 it answers 400 to every sign-in, new account, password change and account deletion from an app that signs v2 proofs"
  "542dd213 it shows an account that changed its encryption key an EMPTY library, and that account's devices then erase their own copies"
)

# Die if DEPLOY_COMMIT ($1) lacks a floor that production has already had. A floor commit this
# clone doesn't have is an error and not a pass: a shallow clone can't answer the question.
check_api_floors() {
  local target="$1" entry floor why shipped fetched=false
  for entry in "${API_FLOORS[@]}"; do
    floor="${entry%% *}"
    why="${entry#* }"
    git -C "$REPO_ROOT" rev-parse --verify --quiet "$floor^{commit}" >/dev/null \
      || die "this clone does not have commit $floor, so it can't be told whether this deploy goes back past it. Fetch the full history first."
    git -C "$REPO_ROOT" merge-base --is-ancestor "$floor" "$target" && continue
    if [ "$fetched" = false ]; then
      GIT_TERMINAL_PROMPT=0 git -C "$REPO_ROOT" fetch --quiet origin 'refs/tags/api/*:refs/tags/api/*' \
        || die "this commit is from before $floor, and origin's api tags could not be fetched to see whether production already had that."
      fetched=true
    fi
    shipped="$(git -C "$REPO_ROOT" tag --contains "$floor" -l 'api/*' | sed -n 1p)"
    if [ -z "$shipped" ]; then
      warn "this api is from before $floor. No api tag has that commit, so production should not either.
       If an untagged deploy ever shipped it, STOP: $why."
      continue
    fi
    die "refusing to put an api from before $floor on production: $shipped already had it.
       From there on, $why.
       Fix forward instead (docs/hosting.md, _rolling back_)."
  done
}

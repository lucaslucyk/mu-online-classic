#!/usr/bin/env bash
# Auto-deploy of the dev branch on the Raspberry Pi (docs/DOCKER.md, "Auto-deploy").
# Run every 2 minutes by mu-deploy.timer (docker/install-autodeploy.sh) as the
# repository owner, who must be in the docker group. Safe to run by hand:
#   bash docker/deploy.sh
#
# When origin/dev has moved: wait until CI has published <image>:sha-<commit>,
# pull it, fast-forward the checkout, pin that tag in compose.override.yaml and
# run `docker compose up -d --wait`. If the services do not become healthy, go
# back to the previous commit, pin and image, and skip the failed commit until
# dev moves again. Nothing is built or tested here: CI has done that.
#
# State: .deploy/ (gitignored, outside the build context and not mounted into
# any container, so the gateway cannot change what this script reads).
#
# Optional environment:
#   MU_IMAGE_REPO         image without tag (default: ghcr.io/<owner>/<repo> of the origin remote)
#   MU_DEPLOY_WAIT_MIN    minutes to wait for CI to publish a commit's image (default 120: test and publish may take 60 each)
#   MU_DEPLOY_UP_TIMEOUT  seconds `up --wait` may take to report healthy (default 300)
set -euo pipefail

BRANCH=dev
REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
STATE=$REPO_DIR/.deploy
PIN=$REPO_DIR/compose.override.yaml
PIN_MARKER='# Written by docker/deploy.sh'
WAIT_MIN=${MU_DEPLOY_WAIT_MIN:-120}
UP_TIMEOUT=${MU_DEPLOY_UP_TIMEOUT:-300}

log() { printf '%s\n' "$*"; }
die() {
    printf 'ERROR: %s\n' "$*" >&2
    exit 1
}

# One value per state file; get prints nothing when the file is missing.
get() { if [[ -f $STATE/$1 ]]; then cat -- "$STATE/$1"; fi; }
put() { printf '%s\n' "$2" >"$STATE/$1.tmp" && mv -f -- "$STATE/$1.tmp" "$STATE/$1"; }

# ghcr.io/<owner>/<repo>, lowercase, from the origin remote (the repository whose CI publishes).
image_repo() {
    if [[ -n ${MU_IMAGE_REPO:-} ]]; then
        printf '%s\n' "$MU_IMAGE_REPO"
        return
    fi
    local url path
    url=$(git remote get-url origin)
    [[ $url =~ github\.com[:/](.+)$ ]] || die "origin ($url) is not a GitHub repository: set MU_IMAGE_REPO"
    path=${BASH_REMATCH[1]%/}
    path=${path%.git}
    printf 'ghcr.io/%s\n' "${path,,}"
}

write_pin() {
    printf '%s\n' \
        "$PIN_MARKER (docs/DOCKER.md, Auto-deploy): the image it deployed last." \
        '# Pause the timer before you edit or delete this file.' \
        'services:' \
        '  gateway:' \
        "    image: $1" \
        '    build: !reset null   # never build here what CI has not published' >"$PIN.tmp"
    mv -f -- "$PIN.tmp" "$PIN"
}

gateway_image_id() {
    local cid
    cid=$(docker compose ps -a -q gateway 2>/dev/null | head -n 1) || true
    if [[ -n $cid ]]; then docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true; fi
}

compose_up() { docker compose up -d --no-build --wait --wait-timeout "$UP_TIMEOUT"; }

# Exits 0 while CI may still publish $2; marks $1 failed (exit 1) once the deadline has passed.
wait_for_ci() {
    local target=$1 ref=$2 now sha='' deadline=''
    now=$(date +%s)
    read -r sha deadline < <(get waiting) || true
    if [[ $sha != "$target" || ! $deadline =~ ^[0-9]+$ ]]; then
        put waiting "$target $((now + WAIT_MIN * 60))"
        log "waiting up to $WAIT_MIN min for CI to publish $ref"
        exit 0
    fi
    ((now >= deadline)) || exit 0
    rm -f -- "$STATE/waiting"
    put failed "$target"
    die "$ref was not published within $WAIT_MIN min: CI failed (see the repository's Actions tab), or the package is private and this user has not run docker login ghcr.io. Nothing was changed; $target is skipped until $BRANCH moves (retry it: rm .deploy/failed)"
}

# Puts back the commit, pin and image recorded before the switch. Always exits 1.
# Called after `||`, where set -e does not apply: every step is checked by hand.
rollback() {
    local failed=$1 prev_commit prev_ref prev_id rc=0
    prev_commit=$(get prev-commit)
    prev_ref=$(get prev-ref)
    prev_id=$(get prev-id)
    put failed "$failed" || rc=1
    log "deploy of $failed failed: rolling back to ${prev_commit:-?} (${prev_ref:-?})"
    docker compose logs --no-color --tail 40 gateway 2>&1 || true
    [[ $prev_commit =~ ^[0-9a-f]{40}$ ]] || die "ROLLBACK FAILED: no previous commit in .deploy/prev-commit (docs/DOCKER.md, Recovery)"
    git reset --keep --quiet "$prev_commit" || rc=1
    if [[ -f $STATE/prev-pin ]]; then cp -f -- "$STATE/prev-pin" "$PIN" || rc=1; else rm -f -- "$PIN"; fi
    # The previous tag may have moved since (a manual pull of :dev): point it at the old image again.
    if [[ $prev_id == sha256:* && -n $prev_ref ]]; then docker tag "$prev_id" "$prev_ref" || rc=1; fi
    if ((rc == 0)) && compose_up; then
        rm -f -- "$STATE/inprogress"
        die "rolled back to $prev_commit; $failed is skipped until $BRANCH moves (retry it: rm .deploy/failed)"
    fi
    die "ROLLBACK FAILED: the server may be down (docs/DOCKER.md, Recovery)"
}

main() {
    cd "$REPO_DIR"
    mkdir -p "$STATE"
    exec 9>"$STATE/lock"
    if ! flock -n 9; then
        log "another deploy is running"
        exit 0
    fi

    local branch cur tip target inprogress repo ref prev_ref prev_id
    branch=$(git symbolic-ref -q --short HEAD) || branch=''
    [[ $branch == "$BRANCH" ]] || die "the checkout is on '${branch:-a detached HEAD}', not $BRANCH: git switch $BRANCH"
    git fetch --quiet --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" ||
        die "git fetch origin $BRANCH failed (network?). Nothing was changed"
    cur=$(git rev-parse HEAD)
    tip=$(git rev-parse "refs/remotes/origin/$BRANCH")
    target=$tip

    # inprogress: a previous run stopped between the switch and its result (power loss, kill).
    inprogress=$(get inprogress)
    if [[ -n $inprogress ]]; then
        [[ $(get failed) != "$inprogress" ]] || rollback "$inprogress"
        # dev has moved on to a commit that failed (e.g. never published): finish the
        # interrupted deploy (its image is pulled) instead of waiting for that commit again.
        [[ $(get failed) != "$target" ]] || target=$inprogress
        log "resuming an interrupted deploy (last good commit: $(get prev-commit))"
    else
        [[ $cur != "$target" ]] || exit 0
        [[ $(get failed) != "$target" ]] || exit 0
    fi

    git update-index -q --refresh >/dev/null 2>&1 || true
    git diff --quiet HEAD -- ||
        die "tracked files have local changes (git status). Nothing was changed. Commit or stash them, or drop them: git checkout -- <file>"
    git merge-base --is-ancestor HEAD "$target" ||
        die "local $BRANCH is not an ancestor of origin/$BRANCH (force push, or local commits). Nothing was changed. Inspect: git log --oneline --graph HEAD origin/$BRANCH. To follow origin/$BRANCH (local commits leave the branch): git reset --keep \$(git merge-base HEAD origin/$BRANCH); the next run then deploys origin/$BRANCH"
    if [[ -f $PIN && $(head -n 1 "$PIN") != "$PIN_MARKER"* ]]; then
        die "compose.override.yaml was not written by docker/deploy.sh, which needs that file: move it away. Nothing was changed"
    fi

    repo=$(image_repo)
    ref=$repo:sha-$target
    docker manifest inspect "$ref" >/dev/null 2>&1 || wait_for_ci "$target" "$ref"
    rm -f -- "$STATE/waiting"

    log "deploying ${cur:0:12}..${target:0:12}: $ref"
    docker pull --quiet "$ref" >/dev/null ||
        die "docker pull $ref failed. Nothing was changed; the next run tries again"

    # Record what runs now, before anything changes (kept when resuming: it is the last good state).
    if [[ -z $inprogress ]]; then
        prev_ref=$(docker compose config --images gateway)
        prev_id=$(gateway_image_id)
        put prev-commit "$cur"
        put prev-ref "$prev_ref"
        put prev-id "$prev_id"
        if [[ -f $PIN ]]; then cp -f -- "$PIN" "$STATE/prev-pin"; else rm -f -- "$STATE/prev-pin"; fi
        put inprogress "$target"
    fi

    write_pin "$ref"
    git merge --ff-only --quiet "$target" || rollback "$target"
    if [[ $(docker compose config --images gateway) != "$ref" ]]; then
        log "Compose does not apply compose.override.yaml (COMPOSE_FILE set in .env?)"
        rollback "$target"
    fi
    compose_up || rollback "$target"

    rm -f -- "$STATE/inprogress"
    # Keep the mark when this finished an interrupted deploy instead of the failed tip.
    [[ $(get failed) == "$tip" ]] || rm -f -- "$STATE/failed"
    log "deployed $target:"
    git --no-pager log --oneline --no-decorate "$(get prev-commit)..$target" || true

    # Keep the deployed and the previous image; drop older sha-* tags, the :dev tag
    # of the unpinned setup once it is not the previous image, and dangling images.
    prev_ref=$(get prev-ref)
    docker image ls --format '{{.Repository}}:{{.Tag}}' "$repo" | while read -r img; do
        [[ ($img == "$repo:sha-"* || $img == "$repo:dev") && $img != "$ref" && $img != "$prev_ref" ]] || continue
        docker image rm "$img" >/dev/null 2>&1 || true
    done || true
    docker image prune -f >/dev/null || true
}

# Braces: bash parses the whole line before running it, so `git merge` replacing
# this file mid-run cannot change what runs.
{ main "$@"; exit $?; }

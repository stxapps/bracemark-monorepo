/**
 * `api-floor.sh`, pinned.
 *
 *   npm run test:api-floor
 *
 * NOT part of `npm run test`, for the reason `tools/cloudfront/rewrite-url.test.mjs`
 * gives. What it guards against erases libraries, and a check that passes everything
 * looks exactly like one that works, so each refusal has a passing control beside it.
 * The real floors are replaced by commits of a throwaway repo; the last test holds the
 * real ones against this one.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO = join(SCRIPTS, '../..');
const SCRIPT = join(SCRIPTS, 'api-floor.sh');

let dir;
let origin;
const git = (...args) => {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const commit = (message) => {
  git(
    ...['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'],
    ...['commit', '--allow-empty', '-q', '-m', message],
  );
  return git('rev-parse', 'HEAD');
};

// The script with its list swapped, so the function under test is the shipped one.
const check = (target, floors) =>
  spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
       die() { printf '%s\\n' "$*" >&2; exit 1; }
       warn() { printf 'warning: %s\\n' "$*" >&2; }
       REPO_ROOT="$1"
       # A file, not \`source <(…)\`: macOS's own bash reads nothing from that.
       sed '/^readonly API_FLOORS=(/,/^)/d' "$2" > "$REPO_ROOT/.git/floors.sh"
       . "$REPO_ROOT/.git/floors.sh"
       target="$3"; shift 3
       API_FLOORS=("$@")
       check_api_floors "$target"
       echo passed`,
      ...['bash', dir, SCRIPT, target, ...floors],
    ],
    { encoding: 'utf8' },
  );

describe('check_api_floors', () => {
  let old;
  let floor;
  let next;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'api-floor-'));
    git('init', '-q');
    origin = mkdtempSync(join(tmpdir(), 'api-floor-origin-'));
    spawnSync('git', ['init', '-q', '--bare', origin]);
    git('remote', 'add', 'origin', origin);
    old = commit('before the floor');
    floor = commit('the floor');
    next = commit('after the floor');
  });
  after(() => {
    for (const made of [dir, origin]) rmSync(made, { recursive: true, force: true });
  });

  it('lets an older commit through while production has never had the floor', () => {
    git('tag', 'api/20260101-000000', old);
    // Another app's deploy says nothing about the api.
    git('tag', 'web/20260102-000000', next);

    const { stdout, stderr } = check(old, [`${floor} it breaks`]);
    assert.equal(stdout.trim(), 'passed');
    // Never without a word: a deploy that was not tagged can't be seen.
    assert.match(stderr, /warning: .*from before/);
  });

  it('learns of a deploy another clone made', () => {
    git('push', '-q', 'origin', `${next}:refs/tags/api/20260102-120000`);
    assert.equal(git('tag', '-l', 'api/20260102-120000'), '');

    assert.match(check(old, [`${floor} it breaks`]).stderr, /api\/20260102-120000 already had it/);
  });

  it('refuses to guess when the tags can’t be fetched', () => {
    git('remote', 'set-url', 'origin', join(origin, 'gone'));
    const { status, stderr } = check(old, [`${floor} it breaks`]);
    git('remote', 'set-url', 'origin', origin);
    assert.equal(status, 1);
    assert.match(stderr, /could not be fetched/);
  });

  it('refuses it once production has, naming the deploy and the harm', () => {
    git('tag', 'api/20260103-000000', next);

    const { status, stdout, stderr } = check(old, [`${floor} it breaks`]);

    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /api\/20260102-120000/);
    assert.match(stderr, /it breaks/);
  });

  it('lets the floor itself, and anything after it, through', () => {
    for (const target of [floor, next]) {
      const { stdout, stderr } = check(target, [`${floor} it breaks`]);
      assert.deepEqual([stdout.trim(), stderr], ['passed', '']);
    }
  });

  it('checks every floor, not only the first', () => {
    assert.equal(check(old, [`${old} fine`, `${floor} it breaks`]).status, 1);
  });

  it('refuses to guess about a commit this clone does not have', () => {
    const { status, stderr } = check(next, ['0123456789abcdef0123456789abcdef01234567 it breaks']);
    assert.equal(status, 1);
    assert.match(stderr, /Fetch the full history/);
  });
});

it('is asked by the deploy, for production’s api, about commits that exist', () => {
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8' });
  const floors = [...run('cat', SCRIPT).stdout.matchAll(/^ {2}"([0-9a-f]{8}) /gm)].map((m) => m[1]);
  assert.ok(floors.length >= 2);
  for (const sha of floors) {
    assert.equal(run('git', 'merge-base', '--is-ancestor', sha, 'HEAD').status, 0, sha);
  }
  const deploy = run('cat', join(SCRIPTS, 'deploy-worker.sh')).stdout;
  assert.match(deploy, /check_api_floors "\$DEPLOY_COMMIT"/);
});

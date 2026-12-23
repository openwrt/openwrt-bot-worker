import { describe, test } from 'node:test';
import assert from 'node:assert';
import { findCherryPickOrigins } from '../../src/core/cherry-pick-origin.ts';

const MAKEFILE = 'net/foo/Makefile';
const bump = (to, from = '1.0', path = MAKEFILE) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -3,2 +3,2 @@
 PKG_NAME:=foo
-PKG_VERSION:=${from}
+PKG_VERSION:=${to}
`;
const fix = (path) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,1 +1,2 @@
 context
+fix
`;

// One commit against the subjects the default branch has for its file, newest
// first. Each gets its place in the list as its sha.
async function find(subject, patch, subjects, { base = 'openwrt-25.12', branch = 'master', headroom = true } = {}) {
  const asked = [];
  const origins = await findCherryPickOrigins([{ sha: 'c1', subject, patch }], base, {
    hasHeadroom: () => headroom,
    probe: async (paths) => {
      asked.push(paths);
      return { branch, commits: new Map(paths.map(path => [path, subjects.map((text, i) => ({ sha: `m${i}`, subject: text }))])) };
    }
  });
  return { origin: origins.get('c1'), asked };
}

describe('findCherryPickOrigins', () => {
  test('finds the commit with the same subject, whatever the release tag or case', async () => {
    const { origin, asked } = await find('[25.12] foo: Fix build', fix('net/foo/files/foo.init'), ['foo: update to 2.0', 'foo: fix build', 'foo: add']);
    assert.deepStrictEqual(asked, [['net/foo/files/foo.init']]);
    assert.deepStrictEqual(origin, { branch: 'master', sha: 'm1', sameSubject: true });
  });

  test('finds a subject GitHub cut', async () => {
    const subject = 'foo: fix a crash that only shows up when the interface goes down early';
    const { origin } = await find(subject, fix(MAKEFILE), [`${subject.slice(0, 60)}…`]);
    assert.strictEqual(origin.sha, 'm0');
  });

  test('only guesses when the subject repeats or was reverted', async () => {
    const repeated = await find('foo: refresh patches', fix(MAKEFILE), ['foo: refresh patches', 'foo: refresh patches']);
    assert.deepStrictEqual(repeated.origin, { branch: 'master', sha: 'm0', sameSubject: false });
    const reverted = await find('foo: fix build', fix(MAKEFILE), ['Revert "foo: fix build"', 'foo: fix build']);
    assert.deepStrictEqual(reverted.origin, { branch: 'master', sha: 'm1', sameSubject: false });
  });

  test('guesses the update by its version, not a commit that followed it', async () => {
    const { origin, asked } = await find('foo: security update', bump('1.1'), [
      'foo: bump 1.1 to 1.2', 'foo: fix build after update to 1.1', 'foo: revert to 1.1', 'foo: bump to v1.1', 'foo: update to 1.10'
    ]);
    assert.deepStrictEqual(asked, [[MAKEFILE]]);
    assert.deepStrictEqual(origin, { branch: 'master', sha: 'm3', sameSubject: false });
  });

  test('takes a version for a whole one only', async () => {
    for (const subject of ['foo: update to 1.10', 'foo: update to 11.1', 'foo: update to 1.1-rc1', 'foo: update to 1.1.2', 'foo: 1.1 -> 1.2']) {
      assert.strictEqual((await find('foo: security update', bump('1.1'), [subject])).origin, undefined, subject);
    }
  });

  test('ignores a version line that changes nothing or is far too long', async () => {
    assert.strictEqual((await find('foo: tidy up', bump('1.1', '1.1'), ['foo: update to 1.1'])).origin, undefined);
    const long = '1.'.repeat(5000) + '1';
    assert.strictEqual((await find('foo: update', bump(long), [`foo: update to ${long}`])).origin, undefined);
  });

  test('does not read a version out of a file that is no Makefile', async () => {
    const { asked, origin } = await find('foo: notes', bump('1.1', '1.0', 'net/foo/README'), ['foo: update to 1.1']);
    assert.deepStrictEqual(asked, [['net/foo/README']]);
    assert.strictEqual(origin, undefined);
  });

  test('asks about six files at most, in one request', async () => {
    const asked = [];
    const commits = Array.from({ length: 9 }, (_, i) => ({ sha: `c${i}`, subject: `p${i}: fix`, patch: fix(`net/p${i % 8}/Makefile`) }));
    const origins = await findCherryPickOrigins(commits, 'openwrt-25.12', {
      hasHeadroom: () => true,
      probe: async (paths) => {
        asked.push(paths);
        return { branch: 'master', commits: new Map(paths.map(path => [path, [{ sha: 'm', subject: `${path.split('/')[1]}: fix` }]])) };
      }
    });
    assert.strictEqual(asked.length, 1);
    assert.strictEqual(asked[0].length, 6);
    assert.deepStrictEqual([...origins.keys()], ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
  });

  test('answers nothing without a diff, without headroom or for an odd branch', async () => {
    assert.deepStrictEqual((await find('foo: fix', null, ['foo: fix'])).asked, []);
    assert.deepStrictEqual((await find('foo: fix', fix(MAKEFILE), ['foo: fix'], { headroom: false })).asked, []);
    assert.strictEqual((await find('foo: fix', fix(MAKEFILE), ['foo: fix'], { base: 'master' })).origin, undefined);
    assert.strictEqual((await find('foo: fix', fix(MAKEFILE), ['foo: fix'], { branch: 'a`b' })).origin, undefined);
  });
});

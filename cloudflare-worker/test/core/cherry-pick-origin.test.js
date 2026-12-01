import { describe, test } from 'node:test';
import assert from 'node:assert';
import { compareVersions, resolveCherryPickOrigins } from '../../src/core/cherry-pick-origin.ts';

const makefile = (version) => `include $(TOPDIR)/rules.mk\n\nPKG_NAME:=foo\nPKG_VERSION:=${version}\nPKG_RELEASE:=1\n`;
const bump = (root, from, to) => `diff --git a/${root}/Makefile b/${root}/Makefile
--- a/${root}/Makefile
+++ b/${root}/Makefile
@@ -3,3 +3,3 @@
 PKG_NAME:=foo
-PKG_VERSION:=${from}
+PKG_VERSION:=${to}
 PKG_RELEASE:=1
`;
const fix = (root, file = 'files/foo.init') => `diff --git a/${root}/${file} b/${root}/${file}
--- a/${root}/${file}
+++ b/${root}/${file}
@@ -1,1 +1,2 @@
 #!/bin/sh /etc/rc.common
+START=50
`;

// One commit resolved against the given state of its packages on master.
async function resolve(commit, packages, { branch = 'master', base = 'openwrt-25.12', headroom = true, known = 'master', earlier = [] } = {}) {
  const asked = [];
  const origins = await resolveCherryPickOrigins(
    [...earlier, { sha: 'c1', subject: 'foo: update', marked: false, ...commit }], base, known,
    {
      hasHeadroom: () => headroom,
      probe: async (roots) => {
        asked.push(roots);
        if (packages instanceof Error) throw packages;
        return { defaultBranch: branch, packages: new Map(Object.entries(packages)) };
      }
    });
  return { origin: origins.get('c1'), asked };
}
const quietly = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

describe('compareVersions', () => {
  for (const [a, b, expected] of [
    ['2.1.4', '2.0.12', 1], ['2.0.12', '2.1.4', -1], ['3.4.6', '3.4.6', 0], ['v3.2.28', '3.4.6', -1],
    ['2026.10.08', '2026.94', -1], ['1.2', '1.2.0', 0], ['8.9p1', '8.9', null], ['1.2rc1', '1.2', null], ['1.x', '1.x', 0]
  ]) {
    test(`${a} against ${b}`, () => assert.strictEqual(compareVersions(a, b), expected));
  }
});

describe('resolveCherryPickOrigins', () => {
  test('needs no line when master is past the version the commit sets', async () => {
    const { origin, asked } = await resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') },
      { 'net/dnsdist': { commits: [{ sha: 'm1', subject: 'dnsdist: update to 2.1.4' }], defaultMakefile: makefile('2.1.4'), baseMakefile: makefile('2.0.11') } });
    assert.deepStrictEqual(asked, [['net/dnsdist']]);
    assert.deepStrictEqual(origin, { kind: 'none', reason: '`master` carries `net/dnsdist` 2.1.4, so the update to 2.0.12 has no commit there to pick' });
  });

  test('names the commit when master carried that version on its way to a newer one', async () => {
    const { origin } = await resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') },
      { 'net/dnsdist': { commits: [{ sha: 'm2', subject: 'dnsdist: update to 2.1.0' }, { sha: 'm1', subject: 'dnsdist: update to 2.0.12' }], defaultMakefile: makefile('2.1.0'), baseMakefile: makefile('2.0.11') } });
    assert.deepStrictEqual(origin, { kind: 'pick', sha: 'm1', branch: 'master' });
  });

  test('does not take 2.0.120 or 12.0.12 for 2.0.12', async () => {
    const { origin } = await resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') },
      { 'net/dnsdist': { commits: [{ sha: 'm1', subject: 'dnsdist: update to 2.0.120' }, { sha: 'm2', subject: 'dnsdist: update to 12.0.12' }], defaultMakefile: makefile('12.0.12'), baseMakefile: makefile('2.0.11') } });
    assert.strictEqual(origin.kind, 'none');
  });

  test('needs no line when master dropped the package', async () => {
    const { origin } = await resolve({ patch: bump('net/gone', '1.0', '1.1') },
      { 'net/gone': { commits: [{ sha: 'm1', subject: 'gone: drop package' }], defaultMakefile: null, baseMakefile: makefile('1.0') } });
    assert.deepStrictEqual(origin, { kind: 'none', reason: '`master` no longer has `net/gone`' });
  });

  test('stays unknown for a directory that has no Makefile on either branch', async () => {
    const patch = 'diff --git a/lang/python/python3-version.mk b/lang/python/python3-version.mk\n--- a/lang/python/python3-version.mk\n+++ b/lang/python/python3-version.mk\n@@ -8,2 +8,2 @@\n-PYTHON3_VERSION_MICRO:=17\n+PYTHON3_VERSION_MICRO:=18\n';
    const { origin, asked } = await resolve({ subject: 'python3: update to 3.11.18', patch },
      { 'lang/python': { commits: [], defaultMakefile: null, baseMakefile: null } });
    assert.deepStrictEqual(asked, [['lang/python']]);
    assert.deepStrictEqual(origin, { kind: 'unknown' });
  });

  test('does not name a revert on master that only mentions the version', async () => {
    const { origin } = await resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') },
      { 'net/dnsdist': { commits: [{ sha: 'm2', subject: 'Revert "dnsdist: update to 2.0.12"' }, { sha: 'm1', subject: 'dnsdist: update to 2.0.12' }], defaultMakefile: makefile('2.0.11'), baseMakefile: makefile('2.0.11') } });
    assert.deepStrictEqual(origin, { kind: 'pick', sha: 'm1', branch: 'master' });
  });

  test('warns about a fix on a package whose version differs from master', async () => {
    const { origin } = await resolve({ subject: '[24.10] nginx: backport security fixes', patch: fix('net/nginx', 'patches/900-cve.patch') },
      { 'net/nginx': { commits: [{ sha: 'm1', subject: 'nginx: update to 1.28.0' }], defaultMakefile: makefile('1.28.0'), baseMakefile: makefile('1.24.0') } });
    assert.deepStrictEqual(origin, { kind: 'maybe', reason: '`net/nginx` is at 1.24.0 here and at 1.28.0 on `master`' });
  });

  test('reads the version a fix applies to from an earlier commit of the same series', async () => {
    const state = { 'utils/telegraf': { commits: [{ sha: 'm1', subject: 'telegraf: update to 1.40.1' }], defaultMakefile: makefile('1.40.1'), baseMakefile: makefile('1.39.3') } };
    const fixCommit = { subject: 'telegraf: target go 1.27 on openwrt-25.12', patch: fix('utils/telegraf', 'Makefile.go') };
    const alone = await resolve(fixCommit, state);
    assert.strictEqual(alone.origin.kind, 'maybe');
    // The cherry-picked bump before it leaves the package where master is.
    const after = await resolve(fixCommit, state, { earlier: [{ sha: 'c0', subject: 'telegraf: update to 1.40.1', patch: bump('utils/telegraf', '1.39.3', '1.40.1'), marked: true }] });
    assert.deepStrictEqual(after.origin, { kind: 'unknown' });
    assert.deepStrictEqual(after.asked, [['utils/telegraf']]);
  });

  test('names the commit when master has a fix under the same subject', async () => {
    const { origin } = await resolve({ subject: '[25.12] foo: fix the init script', patch: fix('net/foo') },
      { 'net/foo': { commits: [{ sha: 'm9', subject: 'foo: Fix the init script' }], defaultMakefile: makefile('1.0'), baseMakefile: makefile('0.9') } });
    assert.deepStrictEqual(origin, { kind: 'pick', sha: 'm9', branch: 'master' });
  });

  test('stays unknown for a fix on a package that tracks master', async () => {
    const { origin } = await resolve({ subject: 'foo: fix build', patch: fix('net/foo') },
      { 'net/foo': { commits: [], defaultMakefile: makefile('1.0'), baseMakefile: makefile('1.0') } });
    assert.deepStrictEqual(origin, { kind: 'unknown' });
  });

  test('stays unknown when master is behind, at the same version or not comparable', async () => {
    for (const onMaster of ['2.0.11', '2.0.12', '$(UPSTREAM)', '2.0.12a']) {
      const { origin } = await resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') },
        { 'net/dnsdist': { commits: [], defaultMakefile: makefile(onMaster), baseMakefile: makefile('2.0.11') } });
      assert.deepStrictEqual(origin, { kind: 'unknown' }, onMaster);
    }
  });

  test('stays unknown, without asking, for files outside any package it can name', async () => {
    const kernel = 'diff --git a/include/kernel-6.12 b/include/kernel-6.12\n--- a/include/kernel-6.12\n+++ b/include/kernel-6.12\n@@ -1,1 +1,1 @@\n-LINUX_VERSION-6.12 = .118\n+LINUX_VERSION-6.12 = .119\n';
    for (const patch of [kernel, bump('net/foo', '1', '2') + kernel, null]) {
      const { origin, asked } = await resolve({ patch }, {});
      assert.deepStrictEqual(origin, { kind: 'unknown' });
      assert.deepStrictEqual(asked, []);
    }
  });

  test('stays unknown for a version that is not plain version text', async () => {
    for (const version of ['$(PKG_UPSTREAM_VERSION)', '@someone', '1.0`x`']) {
      const { origin } = await resolve({ patch: bump('net/foo', '1.0', version) },
        { 'net/foo': { commits: [], defaultMakefile: makefile('9.9'), baseMakefile: makefile('1.0') } });
      assert.deepStrictEqual(origin, { kind: 'unknown' }, version);
    }
  });

  test('takes the package root from a changed Makefile the fast lookup does not know', async () => {
    const root = 'package/network/services/dropbear';
    const { origin, asked } = await resolve({ patch: bump(root, '2026.92', '2026.94') + fix(root, 'files/dropbear.init') },
      { [root]: { commits: [], defaultMakefile: makefile('2027.01'), baseMakefile: makefile('2026.92') } }, { branch: 'main', known: 'main' });
    assert.deepStrictEqual(asked, [[root]]);
    assert.strictEqual(origin.kind, 'none');
  });

  test('lets the strictest package of a commit decide', async () => {
    const { origin } = await resolve({ patch: bump('net/a', '1.0', '1.1') + bump('net/b', '1.0', '1.1') }, {
      'net/a': { commits: [], defaultMakefile: makefile('2.0'), baseMakefile: makefile('1.0') },
      'net/b': { commits: [], defaultMakefile: makefile('1.1'), baseMakefile: makefile('1.0') }
    });
    assert.deepStrictEqual(origin, { kind: 'unknown' });
  });

  test('asks nothing when the base is the default branch or the budget is spent', async () => {
    const state = { 'net/dnsdist': { commits: [], defaultMakefile: makefile('2.1.4'), baseMakefile: makefile('2.0.11') } };
    const patch = bump('net/dnsdist', '2.0.11', '2.0.12');
    for (const options of [{ base: 'master' }, { headroom: false }]) {
      const { origin, asked } = await resolve({ patch }, state, options);
      assert.deepStrictEqual(origin, { kind: 'unknown' });
      assert.deepStrictEqual(asked, []);
    }
    // The payload may not name the default branch, and the answer then does.
    const answered = await resolve({ patch }, state, { base: 'master', known: null });
    assert.deepStrictEqual(answered.origin, { kind: 'unknown' });
    assert.strictEqual(answered.asked.length, 1);
  });

  test('stays unknown when the lookup fails', async () => {
    const { origin } = await quietly(() => resolve({ patch: bump('net/dnsdist', '2.0.11', '2.0.12') }, new Error('HTTP 502')));
    assert.deepStrictEqual(origin, { kind: 'unknown' });
  });

  test('asks about at most six packages in one request', async () => {
    const commits = Array.from({ length: 8 }, (_, i) => ({ sha: `c${i}`, subject: `p${i}: update to 1.1`, patch: bump(`net/p${i}`, '1.0', '1.1'), marked: false }));
    const asked = [];
    const origins = await resolveCherryPickOrigins(commits, 'openwrt-25.12', 'master', {
      hasHeadroom: () => true,
      probe: async (roots) => {
        asked.push(roots);
        return { defaultBranch: 'master', packages: new Map(roots.map(root => [root, { commits: [], defaultMakefile: makefile('2.0'), baseMakefile: makefile('1.0') }])) };
      }
    });
    assert.strictEqual(asked.length, 1);
    assert.strictEqual(asked[0].length, 6);
    assert.deepStrictEqual([...origins.values()].map(o => o.kind), ['none', 'none', 'none', 'none', 'none', 'none', 'unknown', 'unknown']);
  });
});

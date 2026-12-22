import { describe, test } from 'node:test';
import assert from 'node:assert';
import { dropCommitMessage, parseDiffLine, plainPaths } from '../../src/core/patch-headers.ts';
import { getChangedFilesFromPatch, getPresentFilesFromPatch, splitPrPatchByCommit } from '../../src/core/patch-utils.ts';
import { resolvePatchesAndCommits } from '../../src/handlers/pull-request/patches.ts';
import { runValidations } from '../../src/handlers/pull-request/validation.ts';
import { validateEmbeddedPatches, collectBinaryFiles } from '../../src/validators.js';
import { DEFAULT_CONFIG } from '../../src/config.js';

const SHA = (n) => n.toString(16).padStart(40, 'a');
const addFile = (name, line = 'x') => `diff --git ${name('a')} ${name('b')}
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ ${name('b')}
@@ -0,0 +1 @@
+${line}
`;
const plain = (path) => (side) => `${side}/${path}`;
const quoted = (path) => (side) => `"${side}/${path}"`;
const mail = (sha, message, diff) => {
  const [subject, ...body] = message.split('\n\n');
  return `From ${sha} Mon Sep 17 00:00:00 2001\nFrom: Jane Doe <jane@example.com>\nDate: Mon, 1 Dec 2026 10:00:00 +0100\nSubject: [PATCH] ${subject}\n\n${body.join('\n\n')}\n---\n 1 file changed, 1 insertion(+)\n\n${diff}-- \n2.43.0\n\n`;
};
const commit = (sha, message, changed_files = 1) => ({ sha, commit: { message }, parents: [{}], changed_files });

const context = (commits, raw) => ({
  commits,
  client: {
    budget: { limit: 45, used: 5, reserve: 15 },
    hasHeadroom: () => true,
    trackedApiCall: async () => ({ code: 200, raw }),
    optionalApiCall: async () => ({ code: 200, raw })
  },
  fileBatchLoader: { hasRefSource: () => false, setRefSource: () => {} },
  isBackportPr: false,
  repoFullname: 'openwrt/packages',
  prData: {},
  startPrPatchFetch: async () => ({ code: 200, raw })
});

describe('plainPaths', () => {
  test('writes a path git put in quotes as it is', () => {
    const { text, unreadFiles } = plainPaths(addFile(quoted('net/foo/patches/001-ev\\303\\255l.patch')));
    assert.strictEqual(unreadFiles, 0);
    assert.strictEqual(text, addFile(plain('net/foo/patches/001-evíl.patch')));
  });

  test('reads a rename with one quoted side, a quote and a backslash', () => {
    const { text } = plainPaths('diff --git a/files/x "b/files/\\"y\\\\"\nsimilarity index 100%\nrename from files/x\nrename to "files/\\"y\\\\"\n');
    assert.strictEqual(text, 'diff --git a/files/x b/files/"y\\\nsimilarity index 100%\nrename from files/x\nrename to files/"y\\\n');
    assert.deepStrictEqual(getPresentFilesFromPatch(text), ['files/"y\\']);
  });

  test('drops the tab git writes after a path with a space', () => {
    const { text } = plainPaths('diff --git a/a b.patch b/a b.patch\n--- a/a b.patch\t\n+++ b/a b.patch\t\n@@ -1 +1 @@\n-x\n+y\t\n');
    assert.match(text, /^\+\+\+ b\/a b\.patch$/m);
    assert.match(text, /^\+y\t$/m);
  });

  test('leaves hunk lines alone', () => {
    const patch = 'diff --git a/x.sql b/x.sql\n--- a/x.sql\n+++ b/x.sql\n@@ -1 +1 @@\n--- "a/\\303\\255"\n+++ "b/\\303\\255"\n';
    assert.strictEqual(plainPaths(patch).text, patch);
  });

  for (const [what, name] of [['a newline', 'a\\n+++ b/README'], ['a byte that is not UTF-8', 'a\\377']]) {
    test(`counts a path with ${what} as unread`, () => {
      const patch = addFile(quoted(name));
      assert.deepStrictEqual(plainPaths(patch), { text: patch, unreadFiles: 1 });
    });
  }

  test('keeps a line separator in the content from starting a file', () => {
    const { text } = plainPaths(addFile(plain('a'), 'x\u2028diff --git a/b b/b'));
    assert.strictEqual(text.split(/^diff --git /m).length, 2);
  });
});

describe('file headers', () => {
  test('reads a path that contains " b/"', () => {
    assert.deepStrictEqual(parseDiffLine('diff --git a/x b/y b/x b/y'), { oldPath: 'x b/y', newPath: 'x b/y' });
    assert.deepStrictEqual(parseDiffLine('diff --git a/old b/new'), { oldPath: 'old', newPath: 'new' });
  });

  test('takes no file name from a hunk', () => {
    const patch = addFile(plain('README'), '++ b/net/foo/Makefile');
    assert.deepStrictEqual(getChangedFilesFromPatch(patch), ['README']);
  });
});

describe('dropCommitMessage', () => {
  const real = addFile(plain('net/foo/Makefile'));
  const fake = 'diff --git a/README b/README\n+++ b/README\n@@ -1,9999 +1,9999 @@';

  test('starts at the diff, not at one the message quotes', () => {
    const message = `foo: fix\n\n---\n${fake}`;
    const text = dropCommitMessage(mail(SHA(1), message, real), commit(SHA(1), message));
    assert.ok(!text.includes('README'));
    assert.ok(text.includes(real));
  });

  test('does not count a subject that git joins into one line', () => {
    const message = 'foo: fix\ndiff --git a/x b/x\n\nBody.';
    const patch = mail(SHA(1), 'foo: fix diff --git a/x b/x\n\nBody.', real);
    assert.ok(dropCommitMessage(patch, commit(SHA(1), message)).includes(real));
  });

  // What git writes for each message, taken from `git format-patch`.
  for (const [what, message, inPatch, changedFiles, found] of [
    ['git trims the quoted line', 'foo: a\n\nbody\ndiff --git \t', 'foo: a\n\nbody\ndiff --git', 1, true],
    ['the message quotes a real file that is not repeated', 'foo: a\n\ndiff --git a/net/foo/Makefile b/net/foo/Makefile', 'foo: a\n\n', 1, false],
    ['the number of files does not match', `foo: a\n\n${fake}`, `foo: a\n\n${fake}`, 2, false],
    ['the number of files is not known', `foo: a\n\n${fake}`, `foo: a\n\n${fake}`, null, false]
  ]) {
    test(`loses no file when ${what}`, async () => {
      const raw = mail(SHA(1), inPatch, real);
      const subject = commit(SHA(1), message, changedFiles);
      assert.strictEqual(dropCommitMessage(raw, subject) !== null, found);
      const { commitDetails, patchHasQuotedDiff } = await resolvePatchesAndCommits(context([subject], raw));
      assert.strictEqual(patchHasQuotedDiff, !found);
      assert.ok(commitDetails[0].commitPatch.includes(real));
    });
  }

  test('takes a form feed for text, as git does', () => {
    const message = 'foo: b\n\f\ndiff --git a/x b/x\n\nbody';
    const raw = mail(SHA(1), 'foo: b \f diff --git a/x b/x\n\nbody', real);
    assert.ok(dropCommitMessage(raw, commit(SHA(1), message)).includes(real));
  });

  test('a quoted diff no longer keeps a commit out of the split', () => {
    const message = `treewide: tidy up\n\nWith this script:\n\n${fake}`;
    const parts = splitPrPatchByCommit(mail(SHA(1), message, real), [commit(SHA(1), message)]);
    assert.deepStrictEqual(getChangedFilesFromPatch(parts.get(SHA(1))), ['net/foo/Makefile']);
  });
});

describe('patches as the checks receive them', () => {
  const evil = 'net/foo/patches/001-evil.patch';
  const audit = (patch) => validateEmbeddedPatches(patch, { ...DEFAULT_CONFIG, check_patch_headers: true }, async () => '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n');

  test('finds a patch file and a binary file with a quoted name', async () => {
    const raw = mail(SHA(1), 'foo: add', addFile(quoted('net/foo/patches/001-ev\\303\\255l.patch')) +
      'diff --git "a/files/bl\\303\\266b" "b/files/bl\\303\\266b"\nnew file mode 100644\nindex 0000000..1111111\nBinary files /dev/null and "b/files/bl\\303\\266b" differ\n');
    const { commitDetails, unreadFileNames } = await resolvePatchesAndCommits(context([commit(SHA(1), 'foo: add', 2)], raw));
    assert.strictEqual((await audit(commitDetails[0].commitPatch)).errors.length, 1);
    assert.deepStrictEqual([...collectBinaryFiles(commitDetails[0].commitPatch)], ['files/blöb']);
    assert.strictEqual(unreadFileNames, false);
  });

  test('a deletion quoted in a later message does not hide a patch file', async () => {
    const messages = Array.from({ length: 16 }, (_, i) => `foo: step ${i}\n\nBody.`);
    messages[15] = `foo: last step\n\ndiff --git a/${evil} b/${evil}\ndeleted file mode 100644`;
    const commits = messages.map((message, i) => commit(SHA(i), message));
    const raw = messages.map((message, i) => mail(SHA(i), message, addFile(plain(i === 0 ? evil : `net/foo/files/${i}`)))).join('');
    const { usePrWidePatch, prPatch, patchHasQuotedDiff } = await resolvePatchesAndCommits(context(commits, raw));
    assert.strictEqual(usePrWidePatch, true);
    assert.strictEqual((await audit(prPatch)).errors.length, 1);
    assert.strictEqual(patchHasQuotedDiff, false);
  });

  test('says when the messages could not be taken out or a name could not be read', async () => {
    const commits = Array.from({ length: 16 }, (_, i) => commit(SHA(i), i === 3 ? 'foo: step\n\ndiff --git a/x b/x' : 'foo: step', i === 3 ? 7 : 1));
    const raw = commits.map((c, i) => mail(c.sha, c.commit.message, addFile(i === 5 ? quoted('a\\377') : plain(evil)))).join('');
    const { patchHasQuotedDiff, unreadFileNames } = await resolvePatchesAndCommits(context(commits, raw));
    assert.strictEqual(patchHasQuotedDiff, true);
    assert.strictEqual(unreadFileNames, true);
  });

  for (const flag of ['unreadFileNames', 'patchHasQuotedDiff']) {
    test(`leaves all three checks open on ${flag}`, async () => {
      const ctx = {
        prNumber: 1, prTitle: 'foo: add', baseBranch: 'main', headSha: SHA(1), baseSha: SHA(2), isBackportPr: false,
        repoFullname: 'openwrt/packages', config: DEFAULT_CONFIG, configError: null, commitsCount: 1, commits: [],
        fileBatchLoader: { fetchFileContentCached: async () => null, isFileMissing: () => false },
        getCommentsScanWithRetry: async () => ({}), branchCheckError: null, branchCheckOutputText: ''
      };
      const run = (extra) => runValidations(ctx, { usePrWidePatch: false, prPatch: null, commitDetails: [], packageState: {}, ...extra });
      const open = (r) => [r.formalityChecksIncomplete, r.makefileChecksIncomplete, r.patchChecksIncomplete];
      assert.deepStrictEqual(open(await run({})), [false, false, false]);
      const result = await run({ [flag]: true });
      assert.deepStrictEqual(open(result), [true, true, true]);
      assert.strictEqual(result.allPrWarnings.length, 1);
    });
  }
});

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { globMatcher, parseReviewRules, matchReviewRules, reviewRulesCover, validateReviewRules } from '../../src/core/review-rules.ts';
import { globToRegex } from '../../src/labeler.js';
import { dropCommitMessage, plainPaths } from '../../src/core/patch-headers.ts';
import { getChangedFilesFromPatch } from '../../src/core/patch-utils.ts';
import { resolvePatchesAndCommits } from '../../src/handlers/pull-request/patches.ts';

const RULES = `# LLM review rules

## Deprecated device-tree patterns

- **MAC from MTD.** \`mediatek,mtd-eeprom = <&factory 0xNNNN>;\` --> use
  \`nvmem-cells\`.

  \`\`\`formality-rule
  files: target/linux/*/dts/**
  added: mediatek,mtd-eeprom
  message: Use nvmem-cells instead of mediatek,mtd-eeprom.
  \`\`\`

## Out-of-tree apps

~~~formality-rule
# Maintained upstream, not here.
files: applications/luci-app-example/**
added: PKG_RELEASE
message: This app lives in its own repository.
level: error
~~~

\`\`\`yaml
files: not/a/rule/**
\`\`\`
`;

const diff = (path, hunks) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
${hunks}`;

describe('parseReviewRules', () => {
  test('reads fenced rule blocks, also indented under a bullet, and ignores other fences', () => {
    const { rules, problems } = parseReviewRules(RULES);
    assert.deepStrictEqual(problems, []);
    assert.strictEqual(rules.length, 2);
    assert.deepStrictEqual(rules.map(r => r.line), [8, 16]);
    assert.deepStrictEqual(rules[0].added, ['mediatek,mtd-eeprom']);
    assert.strictEqual(rules[0].level, 'warning');
    assert.deepStrictEqual(rules[1].added, ['PKG_RELEASE']);
    assert.strictEqual(rules[1].level, 'error');
    assert.ok(rules[0].files[0]('target/linux/mediatek/dts/mt7621_example.dts'.split('/')));
    assert.ok(!rules[0].files[0]('package/kernel/mt76/Makefile'.split('/')));
  });

  test('keeps a value as written, colons and quotes included', () => {
    const { rules } = parseReviewRules('```formality-rule\nfiles: **/*.dts\nadded: label = "green:\nmessage: Use color and function: see the rule.\n```\n');
    assert.deepStrictEqual(rules[0].added, ['label = "green:']);
    assert.strictEqual(rules[0].message, 'Use color and function: see the rule.');
  });

  test('names a broken block by its line and checks the rest', () => {
    const text = [
      '```formality-rule',
      'files: a/**',
      'adds: typo',
      'message: one',
      '```',
      '```formality-rule',
      'added: x',
      'level: fatal',
      '```',
      '```formality-rule',
      'files: b/**',
      'added: y',
      'message: fine',
      '```',
      '```formality-rule',
      'files: c/**'
    ].join('\n');
    const { rules, problems } = parseReviewRules(text);
    assert.strictEqual(rules.length, 1);
    assert.strictEqual(rules[0].message, 'fine');
    assert.strictEqual(problems.length, 3);
    assert.match(problems[0], /line 1 .*line 3 is not one of files, added, message or level/);
    assert.match(problems[0], /names no added text/);
    assert.match(problems[1], /line 6 .*names no files, it needs exactly one message, its level must be warning or error/);
    assert.match(problems[2], /line 15 .*never closed/);
  });

  test('reads at most 20 rules with 80 added lines between them, and says where it stopped', () => {
    const block = '```formality-rule\nfiles: a/**\nadded: x\nmessage: m\n```\n';
    const many = parseReviewRules(block.repeat(21));
    assert.strictEqual(many.rules.length, 20);
    assert.deepStrictEqual(many.problems, ['The rules from line 101 of `.github/llm-review-rules.md` on were not checked: the bot reads at most 20 rules with 80 `added` lines between them.']);
    const wide = '```formality-rule\nfiles: a/**\n' + 'added: x\n'.repeat(41) + 'message: m\n```\n';
    const long = parseReviewRules(wide.repeat(2));
    assert.strictEqual(long.rules.length, 1);
    assert.match(long.problems[0], /^The rules from line 46 /);
  });

  test('takes the tag in any case, and prose that starts with a code span for no fence', () => {
    const block = (tag) => '```' + tag + '\nfiles: a/**\nadded: x\nmessage: m\n```\n';
    assert.strictEqual(parseReviewRules(block('Formality-Rule')).rules.length, 1);
    const { rules, problems } = parseReviewRules('```formality-rule``` blocks are read by the bot.\n\n' + block('formality-rule'));
    assert.strictEqual(rules.length, 1);
    assert.deepStrictEqual(problems, []);
  });

  test('skips any other code block, an example of the syntax included', () => {
    const text = [
      '````markdown',
      '```formality-rule',
      'files: a/**',
      'added: x',
      'message: an example',
      '```',
      '````',
      '``` text with words',
      '```formality-rule',
      '```',
      '```formality-rule',
      'files: b/**',
      'added: y',
      'message: real',
      '```'
    ].join('\n');
    const { rules, problems } = parseReviewRules(text);
    assert.deepStrictEqual(rules.map(r => r.message), ['real']);
    assert.deepStrictEqual(problems, []);
  });

  test('names a code block that never closes, since it hides the rules after it', () => {
    const { rules, problems } = parseReviewRules('```text\n```formality-rule\nfiles: a/**\nadded: x\nmessage: m\n');
    assert.strictEqual(rules.length, 0);
    assert.deepStrictEqual(problems, ['The code block at line 1 of `.github/llm-review-rules.md` is never closed, so no rule after it was checked.']);
  });

  test('answers no rules for a missing file', () => {
    assert.deepStrictEqual(parseReviewRules(null), { rules: [], problems: [] });
  });
});

describe('globMatcher', () => {
  test('answers as the globs of labeler.yml do', () => {
    const paths = ['a', 'a/b', 'a/b/c', 'a/x/y/c', 'a/c', 'b/a.dts', 'a/b.dtsi', 'a/b/x-y-z.dts', 'ab/c'];
    for (const glob of ['a', 'a/*', 'a/**', '**', '**/c', 'a/**/c', '**/b/**', '**/*.dts*', 'a/**/*-*-*.dts', 'a?/c', '*', './a/b', 'a*/**/c', 'a/***']) {
      for (const path of paths) {
        assert.strictEqual(globMatcher(glob)(path.split('/')), globToRegex(glob).test(path), `${glob} against ${path}`);
      }
    }
  });

  test('takes a long file name against many stars', () => {
    const matches = globMatcher('dts/' + '*-'.repeat(40) + '*.dts');
    assert.strictEqual(matches(['dts', '-'.repeat(255)]), false);
    assert.strictEqual(matches(['dts', `${'-'.repeat(250)}.dts`]), true);
  });
});

describe('matchReviewRules', () => {
  const { rules } = parseReviewRules(RULES);
  const [eeprom, outOfTree] = rules;

  test('matches added lines only, with their line in the new file', () => {
    const patch = diff('target/linux/ramips/dts/mt7621_example.dts', `@@ -10,3 +10,4 @@
 &wifi {
-	mediatek,mtd-eeprom = <&factory 0x0>;
+	mediatek,mtd-eeprom = <&factory 0x8000>;
+	status = "okay";
 };
`);
    const { applied, hits } = matchReviewRules(rules, [{ sha: 'abc', patch }]);
    assert.deepStrictEqual([...applied], [eeprom]);
    assert.deepStrictEqual(hits.get(eeprom), { count: 1, shown: [{ sha: 'abc', path: 'target/linux/ramips/dts/mt7621_example.dts', line: 11 }] });
  });

  test('does not take an added line for a file header', () => {
    const patch = diff('package/example/Makefile', `@@ -1,1 +1,3 @@
 PKG_NAME:=example
+++ b/target/linux/ramips/dts/fake.dts
+mediatek,mtd-eeprom
`);
    assert.strictEqual(matchReviewRules(rules, [{ sha: 'a', patch }]).applied.size, 0);
  });

  // The message ends at the first `---` for a reader of the patch, so what
  // follows it there can pass for a diff with a hunk that never ends.
  test('is not misled by a diff in the commit message', () => {
    const quoted = diff('README', '@@ -1,9999 +1,9999 @@');
    const message = `ramips: add an example device\n\n---\n${quoted}\n\nSigned-off-by: Jane Doe <jane@example.com>`;
    const raw = `From ${'a'.repeat(40)} Mon Sep 17 00:00:00 2001
From: Jane Doe <jane@example.com>
Subject: [PATCH] ${message}
---
 mt7621_example.dts | 1 +

${diff('target/linux/ramips/dts/mt7621_example.dts', '@@ -1,1 +1,2 @@\n / {\n+\tmediatek,mtd-eeprom = <&factory 0x0>;\n')}`;
    const cleaned = dropCommitMessage(raw, { commit: { message }, changed_files: 1 });
    for (const patch of [raw, cleaned]) {
      assert.deepStrictEqual(matchReviewRules(rules, [{ sha: 'a', patch }]).hits.get(eeprom)?.shown,
        [{ sha: 'a', path: 'target/linux/ramips/dts/mt7621_example.dts', line: 2 }]);
    }
  });

  test('keeps three places of a rule that matches more often', () => {
    const patch = diff('target/linux/x/dts/a.dts', `@@ -1,0 +1,50 @@\n${'+mediatek,mtd-eeprom\n'.repeat(50)}`);
    const { count, shown } = matchReviewRules(rules, [{ sha: 'a', patch }]).hits.get(eeprom);
    assert.strictEqual(count, 50);
    assert.deepStrictEqual(shown.map(hit => hit.line), [1, 2, 3]);
    const report = validateReviewRules([{ sha: 'a', commitPatch: patch }], { rules, problems: [] }, 'openwrt/openwrt', 'main');
    assert.match(report.warnings[0], /a\.dts#L3\) and 47 more\. See/);
  });

  test('reads a line however long, and a path with a space', () => {
    const long = diff('target/linux/x/dts/a.dts', `@@ -1,0 +1,1 @@\n+${'x'.repeat(5000)} mediatek,mtd-eeprom\n`);
    assert.strictEqual(matchReviewRules(rules, [{ sha: 'a', patch: long }]).hits.get(eeprom).count, 1);
    const spaced = 'diff --git a/target/linux/x/dts/a b.dts b/target/linux/x/dts/a b.dts\n--- a/target/linux/x/dts/a b.dts\t\n+++ b/target/linux/x/dts/a b.dts\t\n@@ -1,0 +1,1 @@\n+mediatek,mtd-eeprom\n';
    assert.deepStrictEqual(matchReviewRules(rules, [{ sha: 'a', patch: plainPaths(spaced).text }]).hits.get(eeprom).shown, [{ sha: 'a', path: 'target/linux/x/dts/a b.dts', line: 1 }]);
  });

  test('stops at 200000 characters of added text and says it was cut short', () => {
    const line = `+${'x'.repeat(999)}\n`;
    const big = diff('target/linux/x/dts/a.dts', `@@ -1,0 +1,250 @@\n${line.repeat(249)}+mediatek,mtd-eeprom\n`);
    const result = matchReviewRules(rules, [{ sha: 'a', patch: big }]);
    assert.strictEqual(result.capped, true);
    assert.strictEqual(result.hits.size, 0);
    const report = validateReviewRules([{ sha: 'a', commitPatch: big }], { rules, problems: [] }, 'openwrt/openwrt', 'main');
    assert.deepStrictEqual(report.notices, ['The repository rules were not checked against every added line: the diff is larger than this check scans in one run.']);
    assert.strictEqual(report.incomplete, true);
    assert.deepStrictEqual(report.successes, []);
  });

  test('applies a rule to a file however long its path', () => {
    const path = `target/linux/x/dts/${'d'.repeat(150)}/${'e'.repeat(150)}/a.dts`;
    const result = matchReviewRules(rules, [{ sha: 'a', patch: diff(path, '@@ -1,0 +1,1 @@\n+mediatek,mtd-eeprom\n') }]);
    assert.strictEqual(result.hits.get(eeprom).count, 1);
  });

  test('does not report a line a commit deletes', () => {
    const deleted = `diff --git a/applications/luci-app-example/Makefile b/applications/luci-app-example/Makefile
deleted file mode 100644
--- a/applications/luci-app-example/Makefile
+++ /dev/null
@@ -1,1 +0,0 @@
-PKG_RELEASE:=1
`;
    const { hits } = matchReviewRules(rules, [{ sha: 'abc', patch: deleted }]);
    assert.strictEqual(hits.get(outOfTree), undefined);
  });
});

describe('validateReviewRules', () => {
  const ruleSet = parseReviewRules(RULES);
  const eepromPatch = diff('target/linux/ramips/dts/mt7621_example.dts', `@@ -1,0 +1,1 @@
+	mediatek,mtd-eeprom = <&factory 0x8000>;
`);

  test('reports a hit with a link to the line and to the rule', () => {
    const report = validateReviewRules([{ sha: 'abc123', commitPatch: eepromPatch }], ruleSet, 'openwrt/openwrt', 'main');
    assert.deepStrictEqual(report.errors, []);
    assert.deepStrictEqual(report.warnings, [
      '- Use nvmem-cells instead of mediatek,mtd-eeprom. Found in [`target/linux/ramips/dts/mt7621_example.dts:1`](https://github.com/openwrt/openwrt/blob/abc123/target/linux/ramips/dts/mt7621_example.dts#L1). See [the rule](https://github.com/openwrt/openwrt/blob/main/.github/llm-review-rules.md#L8).'
    ]);
    assert.strictEqual(report.incomplete, false);
  });

  test('encodes a path in the link', () => {
    const report = validateReviewRules([{ sha: 'abc123', commitPatch: diff('target/linux/x/dts/a++.dts', '@@ -1,0 +1,1 @@\n+mediatek,mtd-eeprom\n') }], ruleSet, 'openwrt/openwrt', 'main');
    assert.ok(report.warnings[0].includes('[`target/linux/x/dts/a++.dts:1`](https://github.com/openwrt/openwrt/blob/abc123/target/linux/x/dts/a%2B%2B.dts#L1)'), report.warnings[0]);
  });

  test('does not print a file name that could close the link around it', () => {
    const patch = diff('target/linux/x/dts/a]@victim[b.dts', '@@ -1,0 +1,1 @@\n+mediatek,mtd-eeprom\n');
    const report = validateReviewRules([{ sha: 'abc123', commitPatch: patch }], ruleSet, 'openwrt/openwrt', 'main');
    assert.ok(report.warnings[0].includes('Found in line 1 of a file with an unusual name. See '), report.warnings[0]);
    assert.ok(!report.warnings[0].includes('@victim'));
  });

  test('reports an error-level rule as an error', () => {
    const patch = diff('applications/luci-app-example/Makefile', '@@ -1,0 +1,1 @@\n+PKG_RELEASE:=2\n');
    const report = validateReviewRules([{ sha: 'abc123', commitPatch: patch }], ruleSet, 'openwrt/luci', 'master');
    assert.strictEqual(report.errors.length, 1);
    assert.match(report.errors[0], /^- This app lives in its own repository\. Found in/);
  });

  test('says the rules held when they applied and nothing matched', () => {
    const patch = diff('target/linux/ramips/dts/mt7621_example.dts', '@@ -1,0 +1,1 @@\n+	status = "okay";\n');
    const report = validateReviewRules([{ sha: 'abc123', commitPatch: patch }], ruleSet, 'openwrt/openwrt', 'main');
    assert.deepStrictEqual(report.successes, ['✅ No added line breaks the repository rule that applies to the changed files']);
  });

  test('skips what the caller marks, and reports an unread diff as a gap', () => {
    const report = validateReviewRules([
      { sha: 'merge1', commitPatch: eepromPatch, skip: true },
      { sha: 'lost1', commitPatch: null }
    ], ruleSet, 'openwrt/openwrt', 'main');
    assert.deepStrictEqual(report.warnings, []);
    assert.strictEqual(report.incomplete, true);
    assert.deepStrictEqual(report.notices, ['The repository rules were not checked against 1 commit whose diff could not be read.']);
  });

  test('leaves out a line the upstream commit of a backport added too, but not a second copy', () => {
    const twice = diff('target/linux/ramips/dts/mt7621_example.dts', `@@ -1,0 +1,2 @@
+	mediatek,mtd-eeprom = <&factory 0x8000>;
+	mediatek,mtd-eeprom = <&factory 0x8000>;
`);
    const carried = validateReviewRules([{ sha: 'abc123', commitPatch: eepromPatch, upstreamPatch: eepromPatch }], ruleSet, 'openwrt/openwrt', 'openwrt-25.12');
    assert.deepStrictEqual(carried.warnings, []);
    const added = validateReviewRules([{ sha: 'abc123', commitPatch: twice, upstreamPatch: eepromPatch }], ruleSet, 'openwrt/openwrt', 'openwrt-25.12');
    assert.match(added.warnings[0], /mt7621_example\.dts:2`\]/);
  });

  test('does nothing without rules', () => {
    const report = validateReviewRules([{ sha: 'abc', commitPatch: eepromPatch }], { rules: [], problems: [] }, 'openwrt/openwrt', 'main');
    assert.deepStrictEqual(report, { errors: [], warnings: [], notices: [], successes: [], incomplete: false });
  });
});

test('applies a rule in a long series to a file git writes in quotes', async () => {
  const sha = (n) => n.toString(16).padStart(40, 'a');
  const commits = Array.from({ length: 20 }, (_, i) => ({
    sha: sha(i), parents: [{}], changed_files: 1,
    commit: { message: `ramips: change ${i}`, author: { name: 'Jane Doe', email: 'jane@example.com' }, committer: { name: 'Jane Doe', email: 'jane@example.com' } }
  }));
  const name = (side, i) => `"${side}/target/linux/ramips/dts/\\303\\251${i}.dts"`;
  const raw = commits.map((c, i) => `From ${c.sha} Mon Sep 17 00:00:00 2001\nFrom: Jane Doe <jane@example.com>\nSubject: [PATCH] ${c.commit.message}\n\n---\n` +
    `diff --git ${name('a', i)} ${name('b', i)}\nnew file mode 100644\n--- /dev/null\n+++ ${name('b', i)}\n@@ -0,0 +1 @@\n+${i === 0 ? 'mediatek,mtd-eeprom' : 'x'}\n`).join('');
  const patches = await resolvePatchesAndCommits({
    commits, isBackportPr: false, repoFullname: 'openwrt/openwrt', prData: {},
    client: { budget: { limit: 45, used: 5, reserve: 15 }, hasHeadroom: () => true },
    fileBatchLoader: { hasRefSource: () => false, setRefSource: () => {} },
    startPrPatchFetch: async () => ({ code: 200, raw })
  });
  assert.strictEqual(patches.usePrWidePatch, true);
  const ruleSet = parseReviewRules(RULES);
  assert.ok(reviewRulesCover(ruleSet, getChangedFilesFromPatch(patches.prPatch)));
  const details = commits.map(c => ({ sha: c.sha, commitPatch: patches.splitCommitPatches.get(c.sha) }));
  assert.strictEqual(validateReviewRules(details, ruleSet, 'openwrt/openwrt', 'main').warnings.length, 1);
});

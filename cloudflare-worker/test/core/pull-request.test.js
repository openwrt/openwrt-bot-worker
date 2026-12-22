import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { findOverrides } from '../../src/core/policy.ts';
import { handlePullRequestEvent } from '../../src/handlers/pull-request/index.ts';

const APP_ID = 12345;
const PULL = 'https://api.github.com/repos/o/r/pulls/1';
const GOOD_MESSAGE = 'readme: fix a typo\n\nThe word was misspelled in the introduction.\n\nSigned-off-by: Jane Doe <jane@example.com>';
const NO_BODY_MESSAGE = 'readme: fix a typo\n\nSigned-off-by: Jane Doe <jane@example.com>';

const shaOf = (n) => n.toString(16).padStart(40, 'c');
const person = { name: 'Jane Doe', email: 'jane@example.com', user: { login: 'janedoe' } };
const commitNode = (sha, message) => ({
  oid: sha,
  url: `https://github.com/o/r/commit/${sha}`,
  message,
  changedFilesIfAvailable: 1,
  author: person,
  committer: person,
  parents: { totalCount: 1 },
  signature: null
});
const patchOf = (sha) => [
  `From ${sha} Mon Sep 17 00:00:00 2001`,
  'From: Jane Doe <jane@example.com>',
  'Subject: [PATCH] readme: fix a typo',
  '',
  '---',
  'diff --git a/README.md b/README.md',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1 +1 @@',
  '-teh',
  '+the',
  ''
].join('\n');

// Just enough of GitHub to take one delivery from the event to its writes.
function mockGitHub({ messages, configText = '{"check_signature":false}', configLost = false, pull = {}, permission = null }) {
  const commits = messages.map((message, i) => commitNode(shaOf(i + 1), message));
  const github = {
    checks: [],
    comments: [],
    labels: [],
    permissionLookups: 0,
    pull: {
      number: 1,
      title: 'readme: fix a typo',
      body: '',
      state: 'open',
      url: PULL,
      commits: commits.length,
      labels: [],
      user: { login: 'privatemaintainer', type: 'User' },
      author_association: 'CONTRIBUTOR',
      head: { ref: 'fix-typo', sha: commits.at(-1).oid },
      base: { ref: 'main', sha: 'b'.repeat(40) },
      ...pull
    }
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    if (url.endsWith('/graphql')) {
      if (!body.query.includes('cfg: object(')) return json({ data: {} });
      return json({
        data: {
          repository: {
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
            cfg: configLost ? null : { text: configText },
            labeler: null,
            pullRequest: {
              commits: { totalCount: commits.length, pageInfo: { hasNextPage: false }, nodes: commits.map(commit => ({ commit })) },
              comments: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }
            }
          }
        },
        ...(configLost ? { errors: [{ message: 'Something went wrong.', path: ['repository', 'cfg'] }] } : {})
      });
    }
    if (url.includes('/permission')) {
      github.permissionLookups++;
      return permission ? json({ permission, user: { permissions: { push: true } } }) : json({ message: 'Not Found' }, 404);
    }
    if (url === PULL) {
      return String(options.headers?.Accept).includes('patch')
        ? new Response(commits.map(c => patchOf(c.oid)).join(''))
        : json(github.pull);
    }
    const commitUrl = url.match(/\/commits\/([0-9a-f]+)$/);
    if (commitUrl) return new Response(patchOf(commitUrl[1]));
    if (method === 'POST' && url.endsWith('/check-runs')) github.checks.push(body);
    if (method === 'POST' && url.endsWith('/issues/1/comments')) github.comments.push(body.body);
    if (method === 'POST' && url.endsWith('/issues/1/labels')) github.labels.push(...body.labels);
    return json({}, 201);
  };
  return github;
}

const deliver = (github) => handlePullRequestEvent(
  { action: 'opened', pull_request: structuredClone(github.pull) }, 'pull_request', {}, 'token', 'o/r', APP_ID, 1
);

describe('a pull request event from delivery to check runs', { concurrency: 1 }, () => {
  const original = { fetch: globalThis.fetch, warn: console.warn, error: console.error };

  beforeEach(() => {
    console.warn = () => {};
    console.error = () => {};
  });

  afterEach(() => {
    globalThis.fetch = original.fetch;
    console.warn = original.warn;
    console.error = original.error;
  });

  // The missing body breaks a default rule the repository may have switched off.
  for (const [name, options] of [
    ['a config that does not parse', { configText: '{"require_body": false, "enable_comments": false,}' }],
    ['a config lost in transit', { configLost: true }],
    ['a config that is not a text file', { configText: null }]
  ]) {
    test(`${name} fails nothing and writes no label or comment`, async () => {
      const github = mockGitHub({ messages: [NO_BODY_MESSAGE], ...options });
      await deliver(github);

      assert.deepStrictEqual(github.checks.map(c => c.conclusion), ['neutral', 'neutral', 'neutral']);
      for (const { output } of github.checks) {
        assert.match(output.title, /Partially checked$/);
        assert.match(output.text, /formalities\.json` in this repository could not be read/);
      }
      assert.match(github.checks[0].output.summary, /settings could not be read.*does not fail this check\.$/);
      assert.deepStrictEqual(github.labels, []);
      assert.deepStrictEqual(github.comments, []);
    });
  }

  test('a broken config is not blamed on a pull request from a protected branch', async () => {
    const github = mockGitHub({
      messages: [GOOD_MESSAGE],
      configText: '{',
      pull: { head: { ref: 'main', sha: shaOf(1) } }
    });
    await deliver(github);

    assert.strictEqual(github.checks[0].conclusion, 'neutral');
    assert.doesNotMatch(github.checks[0].output.text, /❌/);
  });

  test('the config warning names the branch the file was read from', async () => {
    const github = mockGitHub({ messages: [GOOD_MESSAGE], configText: '{', pull: { base: { ref: 'openwrt-24.10', sha: 'b'.repeat(40) } } });
    await deliver(github);

    assert.match(github.checks[0].output.text, /Fix the file on `openwrt-24\.10`/);
  });

  // Every upstream commit costs a request, so a long backport used to have
  // none left for asking whether the author may give the override.
  for (const count of [5, 25, 40]) {
    test(`an override in the description is honoured on a backport of ${count} commits`, async () => {
      const messages = Array.from({ length: count }, (_, i) =>
        i === 0 ? GOOD_MESSAGE : `${GOOD_MESSAGE}\n(cherry picked from commit ${shaOf(500 + i)})`);
      const github = mockGitHub({
        messages,
        permission: 'write',
        pull: { body: '[allow cherry-pick]', base: { ref: 'openwrt-24.10', sha: 'b'.repeat(40) } }
      });
      await deliver(github);

      assert.notStrictEqual(github.checks[0].conclusion, 'failure');
      assert.match(github.checks[0].output.text, /bypasses cherry-pick requirement via override command/);
    });
  }

  test('no permission is looked up when every commit names its origin', async () => {
    const github = mockGitHub({
      messages: [`${GOOD_MESSAGE}\n(cherry picked from commit ${shaOf(500)})`],
      permission: 'write',
      pull: { body: '[allow cherry-pick]', base: { ref: 'openwrt-24.10', sha: 'b'.repeat(40) } }
    });
    await deliver(github);

    assert.strictEqual(github.permissionLookups, 0);
  });

  test('an override quoted in the description is not one', async () => {
    const github = mockGitHub({
      messages: [GOOD_MESSAGE],
      permission: 'write',
      pull: { body: '> Use `[allow branch]` to override this check', head: { ref: 'main', sha: shaOf(1) } }
    });
    await deliver(github);

    assert.strictEqual(github.checks[0].conclusion, 'failure');
  });

  test('a command in a code block is not an override, one around it is', () => {
    const command = '[allow branch]';
    for (const [text, expected] of [
      [`\`\`\`\r\n${command}\r\n\`\`\`\r\n`, false],
      [`~~~~ text\n~~~\n${command}\n~~~~`, false],
      [`\`\`\`\n${command}`, false],
      [`\`\`\`\r\nx\r\n\`\`\`\r\n${command}`, true],
      [`> \`\`\`\n> x\n\n${command}`, true],
      [`\`\`\`x\`\`\`\n${command}`, true],
      [`> Why does this fail?\n${command}`, true],
      [`\`${command}\``, true]
    ]) {
      assert.strictEqual(findOverrides(text).branch, expected, JSON.stringify(text));
    }
  });

  test('one unusable setting still leaves the others giving verdicts', async () => {
    const github = mockGitHub({ messages: [NO_BODY_MESSAGE], configText: '{"check_signature": false, "check_branch": "yes"}' });
    await deliver(github);

    assert.strictEqual(github.checks[0].conclusion, 'failure');
    assert.strictEqual(github.labels.length, 1);
    assert.strictEqual(github.comments.length, 1);
  });
});

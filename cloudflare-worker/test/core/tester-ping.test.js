import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  parseTesters,
  previouslyPinged,
  buildTesterPingComment,
  handleTesterPingEvent,
  TESTER_PING_MARKER
} from '../../src/handlers/tester-ping.ts';
import { parseGraphqlRequest, graphqlResponse } from '../github-mocks.js';

const logins = (testers, label) => [...(testers.get(label)?.values() || [])];

describe('parseTesters', () => {
  test('matches lines against the pull request labels', () => {
    const { testers } = parseTesters('target/x86: alice\ntarget/ath79: bob\n', ['target/x86', 'RFT']);
    assert.deepStrictEqual([...testers.keys()], ['target/x86']);
    assert.deepStrictEqual(logins(testers, 'target/x86'), ['alice']);
  });

  test('takes several logins per line and strips a leading @', () => {
    const { testers } = parseTesters('target/x86: alice @bob\tcarol\n', ['target/x86']);
    assert.deepStrictEqual(logins(testers, 'target/x86'), ['alice', 'bob', 'carol']);
  });

  test('ignores comments, blank lines and CRLF', () => {
    const { testers, invalid } = parseTesters('# header: x\r\n\r\ntarget/x86: alice  # x86/64: APU2\r\n', ['target/x86']);
    assert.deepStrictEqual(logins(testers, 'target/x86'), ['alice']);
    assert.deepStrictEqual(invalid, []);
  });

  test('never falls back to a shorter label', () => {
    const { testers } = parseTesters('core packages: carol\ncore: bob\n', ['core']);
    assert.deepStrictEqual([...testers.keys()], ['core']);
    assert.deepStrictEqual(logins(testers, 'core'), ['bob']);
  });

  test('takes labels that contain spaces or a colon', () => {
    const { testers } = parseTesters('core packages: alice\nkind: bug: bob\n', ['core packages', 'kind: bug']);
    assert.deepStrictEqual(logins(testers, 'core packages'), ['alice']);
    assert.deepStrictEqual(logins(testers, 'kind: bug'), ['bob']);
  });

  test('skips and reports a line without a colon', () => {
    const { testers, invalid } = parseTesters('target/x86 alice\n', ['target/x86']);
    assert.strictEqual(testers.size, 0);
    assert.deepStrictEqual(invalid, ["line without a colon 'target/x86 alice'"]);
  });

  test('compares labels case-insensitively and keeps the spelling of the pull request', () => {
    const { testers } = parseTesters('Target/X86: alice\n', ['target/x86']);
    assert.deepStrictEqual(logins(testers, 'target/x86'), ['alice']);
  });

  test('reports logins GitHub would not accept', () => {
    const { testers, invalid } = parseTesters(`target/x86: alice -bad a--b openwrt/team ${'a'.repeat(40)}\n`, ['target/x86']);
    assert.deepStrictEqual(logins(testers, 'target/x86'), ['alice']);
    assert.strictEqual(invalid.length, 4);
    assert.strictEqual(invalid[2], "invalid login 'openwrt/team' for target/x86");
  });

  test('deduplicates logins case-insensitively', () => {
    const { testers } = parseTesters('target/x86: Alice\ntarget/x86: alice\n', ['target/x86']);
    assert.strictEqual(testers.get('target/x86').size, 1);
  });

  test('handles a missing file', () => {
    assert.strictEqual(parseTesters(null, ['target/x86']).testers.size, 0);
  });
});

describe('previouslyPinged', () => {
  test('reads mentions from own marked comments only', () => {
    const comments = [
      { performed_via_github_app: { id: 1 }, body: `- \`target/x86\`: @Alice\n${TESTER_PING_MARKER}` },
      { performed_via_github_app: { id: 2 }, body: `- \`target/x86\`: @bob\n${TESTER_PING_MARKER}` },
      { user: { login: 'carol', type: 'User' }, body: `- \`target/x86\`: @carol\n${TESTER_PING_MARKER}` },
      { performed_via_github_app: { id: 1 }, body: '- `target/x86`: @dave' }
    ];
    assert.deepStrictEqual([...previouslyPinged(comments, 1)], ['alice']);
  });

  test('ignores mentions inside a label', () => {
    const comments = [
      { performed_via_github_app: { id: 1 }, body: `- \`odd: @foo\`: @alice\nreport back @here\n${TESTER_PING_MARKER}` }
    ];
    assert.deepStrictEqual([...previouslyPinged(comments, 1)], ['alice']);
  });
});

describe('buildTesterPingComment', () => {
  test('groups by label in order and skips listed logins', () => {
    const { testers } = parseTesters('target/x86: alice bob\ncore packages: carol\n', ['target/x86', 'core packages']);
    const body = buildTesterPingComment(testers, new Set(['bob']));
    assert.match(body, /- `core packages`: @carol\n- `target\/x86`: @alice\n/);
    assert.ok(!body.includes('@bob'));
    assert.ok(body.includes(TESTER_PING_MARKER));
  });

  test('mentions a tester listed under several labels once', () => {
    const { testers } = parseTesters('target/x86: alice\ncore: alice bob\n', ['target/x86', 'core']);
    const body = buildTesterPingComment(testers, new Set());
    assert.strictEqual(body.match(/@alice/g).length, 1);
    assert.match(body, /- `core`: @alice @bob\n/);
    assert.ok(!body.includes('`target/x86`'));
  });

  test('renders a label with markdown or a mention as code', () => {
    const { testers } = parseTesters('evil @foo `x`: alice\n', ['evil @foo `x`']);
    const body = buildTesterPingComment(testers, new Set());
    assert.match(body, /- `` evil @foo `x` ``: @alice\n/);
  });

  test('returns null when nobody is left', () => {
    const { testers } = parseTesters('target/x86: alice\n', ['target/x86']);
    assert.strictEqual(buildTesterPingComment(testers, new Set(['alice'])), null);
  });
});

describe('handleTesterPingEvent', { concurrency: 1 }, () => {
  const realFetch = globalThis.fetch;
  let requests;
  let api;

  const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status });

  beforeEach(() => {
    requests = [];
    // `formalities` and `testers` are the files on the default branch: null
    // for an absent one, undefined for one lost to a partial GraphQL error.
    api = {
      formalities: '{"enable_tester_ping": true}',
      testers: 'target/x86: alice bob\n',
      commentPages: [[]],
      listStatus: 200,
      postStatus: 201
    };
    globalThis.fetch = async (url, options = {}) => {
      const method = options.method || 'GET';
      requests.push({ url, method, body: options.body ? JSON.parse(options.body) : null });
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, (owner, name, ref, path) => {
          if (ref !== 'main') return null;
          return path === '.github/testers' ? api.testers : api.formalities;
        }, { reportOmitted: true });
      }
      if (method === 'GET') {
        const page = Number(new URL(url).searchParams.get('page'));
        return json(api.commentPages[page - 1] || [], api.listStatus);
      }
      if (api.postError) throw api.postError;
      return json({ id: 1 }, api.postStatus);
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const run = ({ label = 'RFT', labels = ['target/x86', 'RFT'], author = 'author' } = {}) => handleTesterPingEvent({
    action: 'labeled',
    label: { name: label },
    pull_request: {
      number: 7, state: 'open', user: { login: author },
      labels: labels.map(name => ({ name })),
      base: { ref: 'master', sha: 'b' }, head: { ref: 'feature', sha: 'h' }
    },
    repository: { full_name: 'o/r', default_branch: 'main' }
  }, 'token', 'o/r', 1);

  const posts = () => requests.filter(r => r.method === 'POST' && r.url.endsWith('/issues/7/comments'));

  test('posts one comment for new testers, skipping the author', async () => {
    const res = await run({ author: 'Bob' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), 'Success: Pinged testers on #7');
    assert.strictEqual(posts().length, 1);
    assert.match(posts()[0].body.body, /- `target\/x86`: @alice\n/);
    // The files, the comment listing and the comment.
    assert.strictEqual(requests.length, 3);
  });

  test('does not ping the same testers twice', async () => {
    api.commentPages = [
      Array(100).fill({ body: 'chatter' }),
      [{ performed_via_github_app: { id: 1 }, body: `- \`target/x86\`: @alice @bob\n${TESTER_PING_MARKER}` }]
    ];
    const res = await run();
    assert.strictEqual(await res.text(), 'Success: Every listed tester was pinged already');
    assert.strictEqual(posts().length, 0);
  });

  test('pings nobody when the thread is too long to read', async () => {
    api.commentPages = Array(11).fill(Array(100).fill({ body: 'chatter' }));
    const res = await run();
    assert.strictEqual(res.status, 502);
    assert.match(await res.text(), /#7 has too many comments/);
    assert.strictEqual(posts().length, 0);
  });

  test('pings nobody when the earlier comments cannot be listed', async () => {
    api.listStatus = 404;
    const res = await run();
    assert.strictEqual(res.status, 502);
    assert.match(await res.text(), /Failed to list comments on #7 \(HTTP 404\)/);
    assert.strictEqual(posts().length, 0);
  });

  test('fails when the comment is not posted', async () => {
    api.postStatus = 403;
    const res = await run();
    assert.strictEqual(res.status, 502);
    assert.match(await res.text(), /Failed to post tester ping on #7 \(HTTP 403\)/);
  });

  for (const [what, setup, code] of [
    ['a 5xx answer', { postStatus: 502 }, 502],
    ['a network error', { postError: new Error('connection reset') }, 599]
  ]) {
    test(`does not retry the comment after ${what}`, async () => {
      Object.assign(api, setup);
      const res = await run();
      assert.strictEqual(res.status, 502);
      assert.strictEqual(await res.text(), `Error: Failed to post tester ping on #7 (HTTP ${code})`);
      assert.strictEqual(posts().length, 1);
    });
  }

  test('honors a custom trigger label', async () => {
    api.formalities = '{"enable_tester_ping": true, "tester_ping_label": "needs testing"}';
    const res = await run({ label: 'Needs Testing' });
    assert.strictEqual(await res.text(), 'Success: Pinged testers on #7');
  });

  test('ignores whitespace around the configured trigger label', async () => {
    api.formalities = '{"enable_tester_ping": true, "tester_ping_label": "RFT "}';
    const res = await run();
    assert.strictEqual(await res.text(), 'Success: Pinged testers on #7');
  });

  for (const [what, setup, event, answer] of [
    ['another label', {}, { label: 'target/x86' }, 'Label is not the tester ping label'],
    ['a repository without a config', { formalities: null }, {}, 'Tester ping disabled for this repository'],
    ['a missing testers file', { testers: null }, {}, 'Success: No testers listed for the labels on this pull request'],
    ['labels nobody tests', {}, { labels: ['target/ath79', 'RFT'] }, 'Success: No testers listed for the labels on this pull request']
  ]) {
    test(`stops after the file query for ${what}`, async () => {
      Object.assign(api, setup);
      const res = await run(event);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), answer);
      assert.strictEqual(requests.length, 1);
    });
  }

  for (const [what, setup, reason] of [
    ['a config lost to a partial error', { formalities: undefined }, /formalities\.json in o\/r was lost to a partial GraphQL error, so the tester ping/],
    ['a config that does not parse', { formalities: '{' }, /could not be parsed, so the tester ping/],
    ['a testers file lost to a partial error', { testers: undefined }, /testers in o\/r was lost to a partial GraphQL error/]
  ]) {
    test(`fails the delivery for ${what}`, async () => {
      Object.assign(api, setup);
      await assert.rejects(run(), reason);
      assert.strictEqual(posts().length, 0);
    });
  }
});

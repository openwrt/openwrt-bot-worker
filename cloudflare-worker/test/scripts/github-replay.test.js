import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOwnAppComment } from '../../src/issue-labeller.js';
import { createReplay, parseGhResponse } from '../../../scripts/lib/github-replay.mjs';

const API = 'https://api.github.com';
// What `gh api --include` prints for one answer.
const printed = (status, body, headers = []) =>
  `HTTP/2.0 ${status} Status\n${['Content-Type: application/json', ...headers].join('\r\n')}\r\n\r\n${body}`;

// A replay over a stand-in for the GitHub CLI that records its calls.
function setup(out, options = {}) {
  const calls = [];
  const aborted = [];
  const replay = createReplay({
    gh: (args, input) => {
      calls.push({ args, input });
      return { out: typeof out === 'function' ? out(args, input) : out, err: 'gh: failed' };
    },
    abort: message => aborted.push(message),
    ...options
  });
  return { replay, calls, aborted };
}

test('a GET is read through the CLI and keeps its status, body and Link header', async () => {
  const link = `<${API}/repositories/1/pulls?page=2>; rel="next"`;
  const { replay, calls } = setup(printed(200, '[{"number":1}]', [`Link: ${link}`, 'X-RateLimit-Remaining: 4999', 'Set-Cookie: a=b']));
  const res = await replay.fetch(`${API}/repos/o/r/pulls?per_page=1`, { headers: { Accept: 'application/vnd.github.patch' } });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('link'), link);
  assert.strictEqual(res.headers.get('x-ratelimit-remaining'), '4999');
  assert.strictEqual(res.headers.get('set-cookie'), null);
  assert.deepStrictEqual(await res.json(), [{ number: 1 }]);
  assert.deepStrictEqual(calls, [{ args: ['api', '--include', '-H', 'Accept: application/vnd.github.patch', 'repos/o/r/pulls?per_page=1'], input: undefined }]);
  assert.deepStrictEqual(replay.summary(), { reads: 1, failedReads: [], ownComments: 0, writes: [] });
});

test('a read GitHub refuses keeps its status and is listed', async () => {
  const { replay, aborted } = setup(printed(404, '{"message":"Not Found"}'));
  const res = await replay.fetch(`${API}/repos/o/r/contents/Makefile`);
  assert.strictEqual(res.status, 404);
  assert.deepStrictEqual(replay.summary().failedReads, ['GET /repos/o/r/contents/Makefile answered HTTP 404']);
  assert.deepStrictEqual(aborted, []);

  const refused = setup(printed(403, '{"message":"Resource not accessible"}'));
  assert.strictEqual((await refused.replay.fetch(`${API}/repos/o/r/collaborators/x/permission`)).status, 403);
  assert.deepStrictEqual(refused.aborted, []);
});

test('an answer without a body stays without one', async () => {
  const { replay } = setup('HTTP/2.0 204 No Content\nX-RateLimit-Remaining: 10\r\n\r\n');
  const res = await replay.fetch(`${API}/repos/o/r/collaborators/x`);
  assert.strictEqual(res.status, 204);
  assert.strictEqual(await res.text(), '');
});

test('no answer from the CLI stops the run and counts as nothing read', async () => {
  for (const out of ['', 'gh: command not found', '{"data":{}}']) {
    const { replay, aborted } = setup(out);
    await assert.rejects(replay.fetch(`${API}/repos/o/r`), /no answer from the GitHub CLI/);
    assert.strictEqual(aborted.length, 1);
    assert.strictEqual(replay.summary().reads, 0);
  }
  const graphql = setup('');
  await assert.rejects(graphql.replay.fetch(`${API}/graphql`, { method: 'POST', body: '{"query":"query { viewer { login } }"}' }));
  assert.strictEqual(graphql.aborted.length, 1);
});

test('an answer that is about the login stops the run', async () => {
  const cases = [
    [printed(401, '{"message":"Bad credentials"}'), /not logged in/],
    [printed(403, '{"message":"API rate limit exceeded"}', ['X-RateLimit-Remaining: 0']), /rate limited/],
    [printed(429, '{"message":"secondary rate limit"}', ['Retry-After: 60']), /rate limited/]
  ];
  for (const [out, message] of cases) {
    const { replay, aborted } = setup(out);
    await assert.rejects(replay.fetch(`${API}/repos/o/r`), message);
    assert.strictEqual(aborted.length, 1);
    assert.strictEqual(replay.summary().reads, 0);
  }
});

test('a query is sent as it is and its errors are listed', async () => {
  const body = JSON.stringify({ query: 'query($o: String!) { repository(owner: $o, name: "r") { id } }', variables: { o: 'o' } });
  const answer = '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a Repository"}]}';
  const { replay, calls } = setup(printed(200, answer));
  const res = await replay.fetch(`${API}/graphql`, { method: 'POST', body });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), answer);
  assert.deepStrictEqual(calls, [{ args: ['api', '--include', 'graphql', '--input', '-'], input: body }]);
  assert.deepStrictEqual(replay.summary().failedReads, ['POST /graphql: Could not resolve to a Repository']);
});

test('a document that is not a plain query never reaches the CLI', async () => {
  const bodies = [
    '{"query":"mutation { addComment(input: {}) { clientMutationId } }"}',
    '{"query":"query A { viewer { login } } mutation B { addStar(input: {}) { clientMutationId } }","operationName":"B"}',
    '{"query":"subscription { x }"}',
    '{"variables":{}}',
    'not json'
  ];
  for (const body of bodies) {
    const { replay, calls, aborted } = setup(printed(200, '{"data":{}}'));
    await assert.rejects(replay.fetch(`${API}/graphql`, { method: 'POST', body }), /only a plain query/);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(aborted.length, 1);
  }
  const { replay, calls } = setup(printed(200, '{}'));
  await assert.rejects(replay.fetch(`${API}/graphql`, { method: 'DELETE' }));
  assert.deepStrictEqual(calls, []);
});

test('a write is recorded and never reaches the CLI', async () => {
  const { replay, calls, aborted } = setup(printed(200, '{}'));
  const statuses = [];
  statuses.push((await replay.fetch(`${API}/repos/o/r/issues/1/comments`, { method: 'POST', body: '{"body":"hello"}' })).status);
  statuses.push((await replay.fetch(`${API}/repos/o/r/pulls/1`, { method: 'PATCH', body: '{"state":"closed"}' })).status);
  statuses.push((await replay.fetch(`${API}/repos/o/r/issues/1/labels`, { method: 'put', body: '{"labels":["a"]}' })).status);
  statuses.push((await replay.fetch(`${API}/repos/o/r/issues/1/labels/stale`, { method: 'DELETE' })).status);

  assert.deepStrictEqual(calls, []);
  assert.deepStrictEqual(aborted, []);
  assert.deepStrictEqual(statuses, [201, 200, 200, 200]);
  assert.deepStrictEqual(replay.summary().writes, [
    { method: 'POST', path: '/repos/o/r/issues/1/comments', body: { body: 'hello' } },
    { method: 'PATCH', path: '/repos/o/r/pulls/1', body: { state: 'closed' } },
    { method: 'PUT', path: '/repos/o/r/issues/1/labels', body: { labels: ['a'] } },
    { method: 'DELETE', path: '/repos/o/r/issues/1/labels/stale', body: null }
  ]);
  assert.strictEqual(replay.summary().reads, 0);
});

test('only the GitHub API is replayed', async () => {
  for (const [url, method] of [['https://example.com/repos/o/r', 'GET'], ['http://api.github.com/repos/o/r', 'GET'], ['https://uploads.github.com/x', 'POST'], [`${API}/repos/o/r`, 'HEAD']]) {
    const { replay, calls, aborted } = setup(printed(200, '{}'));
    await assert.rejects(replay.fetch(url, { method }));
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(aborted.length, 1);
    assert.deepStrictEqual(replay.summary().writes, []);
  }
});

test('what only the app can read is made up, not read', async () => {
  const { replay, calls } = setup(printed(200, '{}'), {
    simulate: (method, path) => (method === 'GET' && path === '/app/installations' ? [{ id: 7 }] : null)
  });
  const token = await replay.fetch(`${API}/app/installations/7/access_tokens`, { method: 'POST' });
  assert.strictEqual(token.status, 201);
  assert.deepStrictEqual(await token.json(), { token: 'replay' });
  assert.deepStrictEqual(await (await replay.fetch(`${API}/app/installations?per_page=100`)).json(), [{ id: 7 }]);
  assert.deepStrictEqual(calls, []);
  assert.deepStrictEqual(replay.summary().writes, []);
});

test('the comments of the app are the bot\'s own, and nobody else\'s are', async () => {
  const node = (login, type, viewerDidAuthor) => ({ body: 'x', viewerDidAuthor, author: { login, __typename: type } });
  const answer = { data: { repository: { pullRequest: { comments: { nodes: [
    node('openwrt', 'Bot', false),
    node('whoever-runs-this', 'User', true),
    node('openwrt', 'User', true),
    node('another-app', 'Bot', true),
    { body: 'x', viewerDidAuthor: true, author: null }
  ] } } } } };
  const body = '{"query":"query { repository { pullRequest { comments { nodes { viewerDidAuthor } } } } }"}';

  const { replay } = setup(printed(200, JSON.stringify(answer)), { botLogin: 'openwrt' });
  const nodes = (await (await replay.fetch(`${API}/graphql`, { method: 'POST', body })).json()).data.repository.pullRequest.comments.nodes;
  assert.deepStrictEqual(nodes.map(n => n.viewerDidAuthor), [true, false, false, false, false]);
  assert.strictEqual(replay.summary().ownComments, 1);

  const untouched = setup(printed(200, JSON.stringify(answer)));
  const same = (await (await untouched.replay.fetch(`${API}/graphql`, { method: 'POST', body })).json()).data.repository.pullRequest.comments.nodes;
  assert.deepStrictEqual(same.map(n => n.viewerDidAuthor), [false, true, true, true, true]);
});

test('the comments of the app are its own in a REST listing too', async () => {
  const comment = (id, login, type, app) => ({ id, user: { login, type }, performed_via_github_app: app });
  const listing = JSON.stringify([
    comment(1, 'openwrt[bot]', 'Bot', { id: 98765 }),
    comment(2, 'another-app[bot]', 'Bot', { id: 7 }),
    comment(3, 'openwrt', 'User', null)
  ]);
  const { replay } = setup(printed(200, listing), { botLogin: 'openwrt', appId: 7 });
  for (let reads = 0; reads < 2; reads++) {
    const comments = await (await replay.fetch(`${API}/repos/o/r/issues/1/comments?per_page=100`)).json();
    assert.deepStrictEqual(comments.map(c => isOwnAppComment(c, 7)), [true, false, false]);
  }
  assert.strictEqual(replay.summary().ownComments, 1);
});

test('run puts fetch and the console back, also after an error', async () => {
  const { replay } = setup(printed(200, '{"ok":true}'));
  const real = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  const inside = await replay.run(async () => {
    assert.notStrictEqual(console.log, real.log);
    return (await fetch(`${API}/repos/o/r`)).json();
  });
  assert.deepStrictEqual(inside, { ok: true });
  await assert.rejects(replay.run(async () => { throw new Error('boom'); }), /boom/);
  assert.deepStrictEqual({ fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error }, real);
});

test('parseGhResponse finds no answer in text that is not one', () => {
  assert.strictEqual(parseGhResponse(''), null);
  assert.strictEqual(parseGhResponse('{"message":"Not Found"}'), null);
  const parsed = parseGhResponse('HTTP/2.0 200 OK\nLink: <a>; rel="next"\r\n\r\nline one\n\nline three');
  assert.strictEqual(parsed.status, 200);
  assert.strictEqual(parsed.body, 'line one\n\nline three');
});

const script = name => fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url));
const runScript = (name, args, env = {}) =>
  spawnSync(process.execPath, [script(name), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('the scripts refuse arguments they cannot use before any request', () => {
  const noCli = { PATH: '' };
  for (const args of [[], ['openwrt/packages'], ['openwrt/packages', 'abc'], ['packages', '1'], ['openwrt/packages', '1', '--nope']]) {
    const res = runScript('replay-pr.mjs', args, noCli);
    assert.strictEqual(res.status, 2, JSON.stringify(args));
    assert.match(res.stderr, /^usage:/m);
  }
  for (const args of [[], ['packages'], ['openwrt/packages', '--nope']]) {
    const res = runScript('stale-dryrun.mjs', args, noCli);
    assert.strictEqual(res.status, 2, JSON.stringify(args));
    assert.match(res.stderr, /^usage:/m);
  }
});

test('a CLI that fails stops both scripts without a result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-test-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "gh: connection refused" >&2\nexit 1\n');
  chmodSync(join(dir, 'gh'), 0o755);
  const env = { PATH: `${dir}${delimiter}${process.env.PATH}` };

  for (const [name, args] of [['replay-pr.mjs', ['openwrt/packages', '1']], ['stale-dryrun.mjs', ['openwrt/packages']]]) {
    const res = runScript(name, args, env);
    assert.strictEqual(res.status, 1, name);
    assert.strictEqual(res.stdout, '', name);
    assert.match(res.stderr, /^Stopped: .*no answer from the GitHub CLI/m, name);
    assert.match(res.stderr, /Nothing was written to GitHub\./, name);
  }
});

test('a run the worker answers with an error does not exit as a success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-test-'));
  const pull = { number: 1, title: 'foo: fix', state: 'open', commits: 1, user: { login: 'x' }, head: { ref: 'x', sha: 'a' }, base: { ref: 'main', sha: 'b' }, url: `${API}/repos/o/r/pulls/1` };
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
printf 'HTTP/2.0 200 OK\\n\\r\\n'
case "$*" in
  *graphql*) echo '{"data":{"repository":null}}' ;;
  *) echo '${JSON.stringify(pull)}' ;;
esac
`);
  chmodSync(join(dir, 'gh'), 0o755);
  const res = runScript('replay-pr.mjs', ['o/r', '1'], { PATH: `${dir}${delimiter}${process.env.PATH}` });
  assert.match(res.stdout, /^response 500:/m, res.stderr);
  assert.strictEqual(res.status, 1);
});

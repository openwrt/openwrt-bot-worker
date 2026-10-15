import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import worker from '../src/index.js';
import { handleScheduled, hasRealActivitySince } from '../src/stale.js';
import { githubApiCall } from '../src/github.js';
import { calculateHmac, parseGraphqlRequest, graphqlResponse, graphqlLabelsHandler } from './github-mocks.js';
import { graphqlOriginHandler } from './github-mocks.js';

// --- STALE SCAN GRAPHQL MOCKING HELPERS ---
// The daily scan asks GitHub two GraphQL questions per repository: the repo
// setup (its formalities.json and whether the `stale` label exists) and the
// open pull requests carrying either label, each with the recent slice of its
// timeline attached. These helpers answer both from plain fixtures, so a test
// declares what GitHub holds instead of the wire format.
function staleTimelineNodes(entries) {
  return (entries || []).map(e => {
    switch (e.kind) {
      case 'labeled':
        return { __typename: 'LabeledEvent', createdAt: e.at, label: { name: e.label } };
      case 'commented':
        return { __typename: 'IssueComment', createdAt: e.at, author: { login: e.login, __typename: e.type || 'User' } };
      case 'reviewed':
        return { __typename: 'PullRequestReview', submittedAt: e.at, author: { login: e.login, __typename: e.type || 'User' } };
      case 'committed':
        return { __typename: 'PullRequestCommit', commit: { committedDate: e.at, authoredDate: e.at } };
      case 'force_pushed':
        return { __typename: 'HeadRefForcePushedEvent', createdAt: e.at, actor: { login: e.login, __typename: e.type || 'User' } };
      case 'reopened':
        return { __typename: 'ReopenedEvent', createdAt: e.at, actor: { login: e.login, __typename: e.type || 'User' } };
      default:
        throw new Error(`unknown timeline entry kind: ${e.kind}`);
    }
  });
}

function staleGraphqlHandler(url, options, { config = null, staleLabelExists = true, prs = [], errors = null } = {}) {
  if (!url.includes('/graphql') || !options?.body) return null;
  const body = JSON.parse(options.body);
  if (body.query.includes('staleLabel: label(')) {
    // One alias per repository of the batch: r0, r1, ...
    const setup = {
      cfg: config === null ? null : { text: JSON.stringify(config) },
      staleLabel: staleLabelExists ? { name: 'stale' } : null
    };
    const aliases = Object.keys(body.variables || {}).filter(k => /^o\d+$/.test(k));
    const data = aliases.length > 0
      ? Object.fromEntries(aliases.map(key => [`r${key.slice(1)}`, setup]))
      : { repository: setup };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }
  if (body.query.includes('pullRequests(states: OPEN')) {
    return new Response(JSON.stringify({
      ...(errors ? { errors } : {}),
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: prs.map(pr => ({
              number: pr.number,
              createdAt: pr.createdAt ?? pr.updatedAt,
              updatedAt: pr.updatedAt,
              labels: { nodes: (pr.labels || []).map(name => ({ name })) },
              commits: { nodes: pr.headSuites ? [{ commit: { checkSuites: { nodes: pr.headSuites.map(createdAt => ({ createdAt })) } } }] : [] },
              timelineItems: {
                totalCount: pr.timelineTotalCount ?? (pr.timeline || []).length,
                nodes: staleTimelineNodes(pr.timeline)
              }
            }))
          }
        }
      }
    }), { status: 200 });
  }
  return null;
}

async function generateTestPrivateKeyPEM() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );

  const exported = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  const exportedB64 = btoa(String.fromCharCode(...new Uint8Array(exported)));
  return `-----BEGIN PRIVATE KEY-----\n${exportedB64}\n-----END PRIVATE KEY-----`;
}

describe('Cloudflare Worker Webhook & Error Handling', { concurrency: 1 }, () => {
  let originalFetch;
  let fetchMock;
  let privateKeyPEM;

  before(async () => {
    privateKeyPEM = await generateTestPrivateKeyPEM();
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (fetchMock) {
        return fetchMock(url, options);
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  test('returns 400 for non-webhook path', async () => {
    const request = new Request('http://localhost/invalid', {
      method: 'POST'
    });
    const response = await worker.fetch(request, {}, {});
    assert.strictEqual(response.status, 400);
    const body = await response.text();
    assert.strictEqual(body, 'Invalid Request');
  });

  test('returns 400 for non-POST method', async () => {
    const request = new Request('http://localhost/webhook', {
      method: 'GET'
    });
    const response = await worker.fetch(request, {}, {});
    assert.strictEqual(response.status, 400);
    const body = await response.text();
    assert.strictEqual(body, 'Invalid Request');
  });

  test('rejects webhook with invalid signature', async () => {
    const payload = JSON.stringify({ action: 'opened' });
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': 'sha256=invalidhashvalueherepathshouldbeforbiddenforinvalidhashvaluehere',
        'x-github-event': 'pull_request'
      }
    });
    const response = await worker.fetch(request, { WEBHOOK_SECRET: 'secret' }, {});
    assert.strictEqual(response.status, 403);
    const body = await response.text();
    assert.strictEqual(body, 'Invalid signature');
  });

  test('catches global exception and returns detailed crashlog JSON (HTTP 500)', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' }
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    const response = await worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'invalidpemkey'
    }, {});

    assert.strictEqual(response.status, 500);
    const resJson = await response.json();
    assert.ok(resJson.exception);
    assert.ok(resJson.exception.message);
    assert.strictEqual(resJson.exception.stack, undefined);
    assert.ok(resJson.exception.timestamp);
    assert.strictEqual(resJson.message, resJson.exception.message);
  });

  test('registers the run with waitUntil so a client hanging up cannot cut it short', async () => {
    const registered = [];
    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      body: '{}',
      headers: { 'x-hub-signature-256': 'sha256=' + 'a'.repeat(64), 'x-github-event': 'pull_request' }
    }), { WEBHOOK_SECRET: 'secret' }, { waitUntil: (promise) => { registered.push(promise); } });
    assert.strictEqual(response.status, 403);
    assert.strictEqual(registered.length, 1);
    await registered[0];
  });

  test('answers 500 with the reason when the setup query that lists the commits is refused', async () => {
    const payload = JSON.stringify({
      action: 'synchronize',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (url.includes('/graphql')) {
        return new Response('API rate limit exceeded', { status: 403 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 500);
      const resJson = await response.json();
      assert.ok(resJson.exception);
      assert.match(resJson.exception.message, /HTTP 403/);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('handles thrown null value in catch block gracefully without secondary TypeError', async () => {
    const badRequest = {
      method: 'POST',
      url: 'http://localhost/webhook',
      headers: {
        get(name) {
          throw null;
        }
      },
      text() {
        return Promise.resolve(JSON.stringify({}));
      }
    };

    const response = await worker.fetch(badRequest, {}, {});
    assert.strictEqual(response.status, 500);
    const resJson = await response.json();
    assert.ok(resJson.exception);
    assert.strictEqual(resJson.exception.message, 'null');
    assert.strictEqual(resJson.message, 'null');
  });

  test('handles thrown custom object in catch block gracefully without secondary TypeError', async () => {
    const badRequest = {
      method: 'POST',
      url: 'http://localhost/webhook',
      headers: {
        get(name) {
          throw { name: 'CustomError', message: 'Something went wrong' };
        }
      },
      text() {
        return Promise.resolve(JSON.stringify({}));
      }
    };

    const response = await worker.fetch(badRequest, {}, {});
    assert.strictEqual(response.status, 500);
    const resJson = await response.json();
    assert.ok(resJson.exception);
    assert.strictEqual(resJson.exception.name, 'CustomError');
    assert.strictEqual(resJson.exception.message, 'Something went wrong');
    assert.strictEqual(resJson.message, 'Something went wrong');
  });

  test('handles large PRs with > 15 commits by fetching overall PR patch and checking PR-wide', async () => {
    // Generate 17 commits with valid 40-character SHAs
    const commitsList = Array.from({ length: 17 }, (_, i) => {
      const sha = (i + 1).toString(16).padStart(40, '0');
      return {
        sha,
        html_url: `https://github.com/commit/${sha}`,
        commit: {
          author: { name: 'John Doe', email: 'john@doe.com' },
          committer: { name: 'John Doe', email: 'john@doe.com' },
          message: i === 0
            ? 'crun: update to 1.15\n\nSigned-off-by: John Doe <john@doe.com>'
            : `mypkg: commit ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
        }
      };
    });

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr crun: update to 1.15',
        body: 'Large PR test',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let overallPrPatchFetched = false;
    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, (owner, name, ref, path) => {
          if (path === 'utils/crun/Makefile') {
            return ref === 'headsha'
              ? 'PKG_NAME:=crun\nPKG_VERSION:=1.15\nPKG_RELEASE:=1\nPKG_LICENSE:=GPL-2.0-or-later\n'
              : 'PKG_NAME:=crun\nPKG_VERSION:=1.14\nPKG_RELEASE:=1\nPKG_LICENSE:=GPL-2.0-or-later\n';
          }
          return null;
        });
      }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commitsList), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        overallPrPatchFetched = true;
        // Return a mock mbox patch covering all 17 commits
        let mockPatch = `From ${commitsList[0].sha} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Fri, 16 Oct 2026 12:00:00 +0000
Subject: [PATCH 1/17] crun: update to 1.15

diff --git a/utils/crun/Makefile b/utils/crun/Makefile
index 123456..789012 100644
--- a/utils/crun/Makefile
+++ b/utils/crun/Makefile
@@ -1,5 +1,5 @@
 PKG_NAME:=crun
-PKG_VERSION:=1.14
+PKG_VERSION:=1.15
 PKG_RELEASE:=1
 PKG_MAINTAINER:=John Doe <john@doe.com>
 PKG_LICENSE:=GPL-2.0-or-later
`;
        for (let i = 1; i <= 16; i++) {
          mockPatch += `From ${commitsList[i].sha} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Fri, 16 Oct 2026 12:00:00 +0000
Subject: [PATCH ${i + 1}/17] mypkg: commit ${i}

diff --git a/utils/crun/file${i}.txt b/utils/crun/file${i}.txt
new file mode 100644
--- /dev/null
+++ b/utils/crun/file${i}.txt
@@ -0,0 +1 @@
+test
`;
        }
        return new Response(mockPatch, { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      assert.ok(overallPrPatchFetched);
      
      const makefileCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
      assert.ok(makefileCheck);
      assert.strictEqual(makefileCheck.conclusion, 'success');
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('handles large PRs modifying > 15 packages by warning and skipping the release bump audit', async () => {
    // Generate 17 commits
    const commitsList = Array.from({ length: 17 }, (_, i) => ({
      sha: `sha123456789${i}`,
      html_url: `https://github.com/commit/sha123456789${i}`,
      commit: {
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' },
        message: `mypkg: commit ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
      }
    }));

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr: update many packages',
        body: 'Large PR test',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let overallPrPatchFetched = false;
    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commitsList), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        overallPrPatchFetched = true;
        let mockPatch = '';
        for (let i = 1; i <= 16; i++) {
          mockPatch += `diff --git a/package/utils/pkg${i}/Makefile b/package/utils/pkg${i}/Makefile
index 123456..789012 100644
--- a/package/utils/pkg${i}/Makefile
+++ b/package/utils/pkg${i}/Makefile
`;
        }
        return new Response(mockPatch, { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      assert.ok(overallPrPatchFetched);
      
      const makefileCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
      assert.ok(makefileCheck);
      assert.strictEqual(makefileCheck.conclusion, 'neutral');
      assert.match(makefileCheck.output.text, /Package release bump audit skipped/);
      assert.match(makefileCheck.output.text, /PR modifies 16 packages/);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('adds a warning naming GitHub\'s limit when a PR has more commits than GitHub serves', async () => {
    const commitsList = Array.from({ length: 350 }, (_, i) => ({
      sha: `sha300${i}`,
      html_url: `https://github.com/commit/sha300${i}`,
      commit: {
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' },
        message: `mypkg: commit ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
      }
    }));

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr: huge commit set',
        body: 'Large PR test',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits: 350,
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        const parsedUrl = new URL(url);
        const page = Number(parsedUrl.searchParams.get('page') || '1');
        const start = (page - 1) * 100;
        const end = page * 100;
        return new Response(JSON.stringify(commitsList.slice(start, end)), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        return new Response('', { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === 'RSASSA-PKCS1-v1_5') {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === 'RSASSA-PKCS1-v1_5') {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      const formalityCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / Git & Commits');
      assert.ok(formalityCheck);
      assert.match(formalityCheck.output.text, /GitHub serves at most 250 commits of a pull request, and this one has 350, so only 250 of their messages were audited/);
      assert.match(formalityCheck.output.text, /wrong base branch/);
      assert.doesNotMatch(formalityCheck.output.text, /Re-running/);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });


  test('does not scan repository if enable_stale_bot is not true in formalities.json', async () => {
    const urls = [];
    const graphqlQueries = [];
    fetchMock = async (url, options) => {
      urls.push(url);
      if (url.includes('/graphql') && options?.body) {
        graphqlQueries.push(JSON.parse(options.body).query);
      }
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      // formalities.json exists but enable_stale_bot is unset / false
      { const sr = staleGraphqlHandler(url, options, { config: { enable_stale_bot: false } }); if (sr) return sr; }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };
      const ctx = {
        waitUntil: async (promise) => {
          await promise;
        }
      };

      // Invoke handleScheduled directly to await execution
      await handleScheduled(env);

      // Should have asked for the repository setup, then stopped: no pull
      // request listing, and no separate label or issue requests at all.
      assert.strictEqual(graphqlQueries.length, 1);
      assert.ok(graphqlQueries[0].includes('staleLabel: label('));
      assert.ok(!graphqlQueries.some(q => q.includes('pullRequests(states: OPEN')));
      assert.ok(!urls.some(u => u.includes('/labels')));
      assert.ok(!urls.some(u => u.includes('/issues')));
    } finally {
      fetchMock = null;
    }
  });

  describe('hasRealActivitySince', () => {
    const labeledAt = new Date('2026-07-01T00:00:00Z');
    const after = '2026-07-02T00:00:00Z';
    const before = '2026-06-01T00:00:00Z';
    const ignored = new Set(['openwrt-ai']);
    const human = { login: 'contributor', type: 'User' };

    test('counts a human comment or review after the labeling', () => {
      assert.strictEqual(hasRealActivitySince([{ event: 'commented', actor: human, created_at: after }], labeledAt, ignored), true);
      assert.strictEqual(hasRealActivitySince([{ event: 'reviewed', user: human, submitted_at: after }], labeledAt, ignored), true);
    });

    test('counts pushed commits and force-pushes', () => {
      assert.strictEqual(hasRealActivitySince([{ event: 'committed', committer: { date: after } }], labeledAt, ignored), true);
      assert.strictEqual(hasRealActivitySince([{ event: 'head_ref_force_pushed', actor: human, created_at: after }], labeledAt, ignored), true);
    });

    test('ignores GitHub Apps, [bot] logins and configured machine accounts', () => {
      const items = [
        { event: 'commented', actor: { login: 'openwrt[bot]', type: 'Bot' }, created_at: after },
        { event: 'commented', actor: { login: 'some-app', type: 'Bot' }, created_at: after },
        { event: 'reviewed', user: { login: 'openwrt-ai', type: 'User' }, submitted_at: after },
        { event: 'reviewed', user: { login: 'OpenWrt-AI', type: 'User' }, submitted_at: after }
      ];
      assert.strictEqual(hasRealActivitySince(items, labeledAt, ignored), false);
    });

    test('ignores activity from a deleted account', () => {
      // GitHub reports actor: null once the account is gone; treating that as
      // human activity would keep a dead PR alive forever.
      const items = [
        { event: 'commented', actor: null, created_at: after },
        { event: 'reviewed', user: null, submitted_at: after }
      ];
      assert.strictEqual(hasRealActivitySince(items, labeledAt, ignored), false);
    });

    test('ignores anything that happened before the labeling', () => {
      const items = [
        { event: 'commented', actor: human, created_at: before },
        { event: 'committed', committer: { date: before } }
      ];
      assert.strictEqual(hasRealActivitySince(items, labeledAt, ignored), false);
    });

    test('ignores timeline entries without a usable timestamp', () => {
      assert.strictEqual(hasRealActivitySince([{ event: 'commented', actor: human }], labeledAt, ignored), false);
      assert.strictEqual(hasRealActivitySince([{ event: 'committed' }], labeledAt, ignored), false);
    });

    test('ignores unrelated timeline events such as labelling itself', () => {
      const items = [
        { event: 'labeled', label: { name: 'stale' }, actor: human, created_at: after },
        { event: 'mentioned', actor: human, created_at: after },
        { event: 'subscribed', actor: human, created_at: after }
      ];
      assert.strictEqual(hasRealActivitySince(items, labeledAt, ignored), false);
    });
  });

  test('marks inactive PRs stale if they violate guidelines', async () => {
    const apiCalls = [];
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // One open guidelines-violating PR (number 55), older than 14 days and
        // without the stale label.
        const daysAgo15 = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{ number: 55, updatedAt: daysAgo15, labels: ['not following guidelines'], timeline: [{ kind: 'labeled', label: 'not following guidelines', at: daysAgo15 }] }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };
      const ctx = {
        waitUntil: async (promise) => {
          await promise;
        }
      };

      await handleScheduled(env);

      // Verify it added the "stale" label and posted a warning comment
      const labelCall = apiCalls.find(c => c.url.includes('/issues/55/labels') && c.method === 'POST');
      assert.ok(labelCall);
      assert.deepStrictEqual(labelCall.body, { labels: ['stale'] });

      const commentCall = apiCalls.find(c => c.url.includes('/issues/55/comments') && c.method === 'POST');
      assert.ok(commentCall);
      assert.ok(commentCall.body.body.includes('no activity for 14 days'));
    } finally {
      fetchMock = null;
    }
  });

  test('removes stale label from active PRs (activity detected post-stale)', async () => {
    const apiCalls = [];
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // PR 66 carries both labels. The stale label was added 1 hour ago and
        // a person commented 1 minute ago.
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const minuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{
            number: 66,
            updatedAt: minuteAgo,
            labels: ['stale', 'not following guidelines'],
            timeline: [
              { kind: 'labeled', label: 'stale', at: hourAgo },
              { kind: 'commented', login: 'contributor', at: minuteAgo }
            ]
          }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };
      const ctx = {
        waitUntil: async (promise) => {
          await promise;
        }
      };

      await handleScheduled(env);

      // Verify it sent a DELETE request for the stale label
      const deleteCall = apiCalls.find(c => c.url.includes('/issues/66/labels/stale') && c.method === 'DELETE');
      assert.ok(deleteCall);
    } finally {
      fetchMock = null;
    }
  });

  test('keeps the stale label when only bots were active and the close threshold is not reached', async () => {
    const apiCalls = [];
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // Stale label added 2 days ago; an AI review followed 1 day ago.
        // Before, that review reset the countdown and the cycle restarted.
        const daysAgo2 = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const daysAgo1 = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{
            number: 99,
            updatedAt: daysAgo1,
            labels: ['stale', 'not following guidelines'],
            timeline: [
              { kind: 'labeled', label: 'stale', at: daysAgo2 },
              { kind: 'reviewed', login: 'openwrt-ai', at: daysAgo1 }
            ]
          }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };

      await handleScheduled(env);

      // The stale label must survive the bot review, and the PR must not be closed yet
      assert.ok(!apiCalls.some(c => c.url.includes('/issues/99/labels/stale') && c.method === 'DELETE'));
      assert.ok(!apiCalls.some(c => c.url.includes('/pulls/99') && c.method === 'PATCH'));
    } finally {
      fetchMock = null;
    }
  });

  test('closes stale PRs if close threshold is reached without activity', async () => {
    const apiCalls = [];
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // Stale label was added 15 days ago; the only activity since came from
        // bots (an app comment and an AI review on a User account), which must
        // not stop the closing. updated_at stays fresh-ish because of them,
        // and that must not matter either.
        const daysAgo15 = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
        const daysAgo14 = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{
            number: 77,
            updatedAt: daysAgo14,
            labels: ['stale', 'not following guidelines'],
            timeline: [
              { kind: 'labeled', label: 'stale', at: daysAgo15 },
              { kind: 'commented', login: 'openwrt[bot]', type: 'Bot', at: daysAgo15 },
              { kind: 'reviewed', login: 'openwrt-ai', at: daysAgo14 }
            ]
          }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };
      const ctx = {
        waitUntil: async (promise) => {
          await promise;
        }
      };

      await handleScheduled(env);

      // Verify it sent a POST comment and a PATCH pulls state:closed
      const commentCall = apiCalls.find(c => c.url.includes('/issues/77/comments') && c.method === 'POST');
      assert.ok(commentCall);
      assert.ok(commentCall.body.body.includes('closed because it had been marked stale'));

      const patchCall = apiCalls.find(c => c.url.includes('/pulls/77') && c.method === 'PATCH');
      assert.ok(patchCall);
      assert.deepStrictEqual(patchCall.body, { state: 'closed' });
    } finally {
      fetchMock = null;
    }
  });

  // The stale scan against one installation: every read answered from the
  // given repositories and pull requests, every request recorded.
  const runStaleScan = async ({ repos = ['testorg/repo1'], prs = [], env = {}, failWrite = null, errors = null } = {}) => {
    const calls = [];
    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      calls.push({ url, method, body: options?.body ? JSON.parse(options.body) : null });
      if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      if (url.includes('/app/installations')) return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      if (url.includes('/installation/repositories')) return new Response(JSON.stringify({ repositories: repos.map(full_name => ({ full_name })) }), { status: 200 });
      const sr = staleGraphqlHandler(url, options, { config: { enable_stale_bot: true }, prs, errors });
      if (sr) return sr;
      if (failWrite && failWrite(url, method)) return new Response(JSON.stringify({ message: 'refused' }), { status: 422 });
      return new Response(JSON.stringify({}), { status: 200 });
    };
    try {
      await handleScheduled({ APP_ID: '12345', PRIVATE_KEY: privateKeyPEM, ...env });
    } finally {
      fetchMock = null;
    }
    return calls;
  };
  const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
  const posted = (calls, pr, kind) => calls.filter(c => c.method === 'POST' && c.url.endsWith(`/issues/${pr}/${kind}`));

  test('marks a PR stale when only bots were active since the threshold', async () => {
    const calls = await runStaleScan({ prs: [{
      number: 55, createdAt: daysAgo(20), updatedAt: daysAgo(1), labels: ['not following guidelines'],
      timeline: [
        { kind: 'labeled', label: 'not following guidelines', at: daysAgo(20) },
        { kind: 'commented', login: 'openwrt-ai', at: daysAgo(1) },
        { kind: 'commented', login: 'openwrt[bot]', type: 'Bot', at: daysAgo(2) }
      ]
    }] });
    assert.strictEqual(posted(calls, 55, 'labels').length, 1);
    assert.strictEqual(posted(calls, 55, 'comments').length, 1);
  });

  test('gives a PR the full threshold after the guidelines label came', async () => {
    const calls = await runStaleScan({ prs: [{
      number: 61, createdAt: daysAgo(40), updatedAt: daysAgo(2), labels: ['not following guidelines'],
      timeline: [{ kind: 'labeled', label: 'not following guidelines', at: daysAgo(2) }]
    }] });
    assert.deepStrictEqual(calls.filter(c => c.method === 'POST' && c.url.includes('/labels')), []);
  });

  // The commit was made 20 days ago and pushed 3 days ago.
  test('counts a push by its check suite, not by the date of its commit', async () => {
    const labelled = { kind: 'labeled', label: 'not following guidelines', at: daysAgo(30) };
    const calls = await runStaleScan({ prs: [
      { number: 66, createdAt: daysAgo(40), updatedAt: daysAgo(3), labels: ['not following guidelines'], timeline: [labelled, { kind: 'committed', at: daysAgo(20) }], headSuites: [daysAgo(3), daysAgo(1)] },
      { number: 67, createdAt: daysAgo(40), updatedAt: daysAgo(3), labels: ['stale', 'not following guidelines'], timeline: [labelled, { kind: 'labeled', label: 'stale', at: daysAgo(15) }, { kind: 'committed', at: daysAgo(20) }], headSuites: [daysAgo(3)] }
    ] });
    assert.deepStrictEqual(posted(calls, 66, 'labels'), [], 'pushed three days ago, so not stale');
    assert.ok(!calls.some(c => c.method === 'PATCH'), 'pushed after the stale label, so not closed');
    assert.ok(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/issues/67/labels/stale')));
  });

  test('keeps scanning a repository whose check suites GitHub would not serve', async () => {
    const calls = await runStaleScan({
      prs: [{ number: 68, createdAt: daysAgo(40), updatedAt: daysAgo(20), labels: ['not following guidelines'], timeline: [{ kind: 'labeled', label: 'not following guidelines', at: daysAgo(20) }] }],
      errors: [{ message: 'Resource not accessible by integration', path: ['repository', 'pullRequests', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'checkSuites'] }]
    });
    assert.strictEqual(posted(calls, 68, 'labels').length, 1);
  });

  test('does not mark a PR whose complete timeline does not say when the guidelines label came', async () => {
    const calls = await runStaleScan({ prs: [{ number: 65, createdAt: daysAgo(40), updatedAt: daysAgo(20), labels: ['not following guidelines'], timeline: [] }] });
    assert.deepStrictEqual(calls.filter(c => c.method === 'POST' && c.url.includes('/labels')), []);
  });

  test('does not mark a PR a person commented on, or one opened recently', async () => {
    const calls = await runStaleScan({ prs: [
      { number: 56, createdAt: daysAgo(20), updatedAt: daysAgo(3), labels: ['not following guidelines'], timeline: [{ kind: 'commented', login: 'jane', at: daysAgo(3) }] },
      { number: 57, createdAt: daysAgo(3), updatedAt: daysAgo(3), labels: ['not following guidelines'], timeline: [] }
    ] });
    assert.deepStrictEqual(calls.filter(c => c.method === 'POST' && c.url.includes('/labels')), []);
  });

  test('leaves a PR open when the stale labelling event is missing', async () => {
    const calls = await runStaleScan({ prs: [{ number: 58, createdAt: daysAgo(60), updatedAt: daysAgo(40), labels: ['stale', 'not following guidelines'], timeline: [] }] });
    assert.deepStrictEqual(posted(calls, 58, 'comments'), []);
    assert.ok(!calls.some(c => c.method === 'PATCH'));
  });

  test('finds a Stale labelling event whatever its case', async () => {
    const calls = await runStaleScan({ prs: [{
      number: 59, createdAt: daysAgo(40), updatedAt: daysAgo(20), labels: ['Stale', 'not following guidelines'],
      timeline: [{ kind: 'labeled', label: 'Stale', at: daysAgo(5) }]
    }] });
    assert.ok(!calls.some(c => c.method === 'PATCH'), 'labelled five days ago, so not closed yet');
  });

  test('does not post the warning when the stale label could not be added', async () => {
    const calls = await runStaleScan({
      prs: [{ number: 60, createdAt: daysAgo(20), updatedAt: daysAgo(20), labels: ['not following guidelines'], timeline: [{ kind: 'labeled', label: 'not following guidelines', at: daysAgo(20) }] }],
      failWrite: (url, method) => method === 'POST' && url.endsWith('/issues/60/labels')
    });
    assert.deepStrictEqual(posted(calls, 60, 'comments'), []);
  });

  test('asks for the setup of all repositories in one query', async () => {
    const calls = await runStaleScan({ repos: ['testorg/a', 'testorg/b', 'testorg/c'] });
    const setups = calls.filter(c => c.url.includes('/graphql') && c.body.query.includes('staleLabel: label('));
    assert.strictEqual(setups.length, 1);
  });

  test('stops between pull requests when the request budget runs out', async () => {
    const prs = [61, 62, 63, 64].map(number => ({ number, createdAt: daysAgo(20), updatedAt: daysAgo(20), labels: ['not following guidelines'], timeline: [{ kind: 'labeled', label: 'not following guidelines', at: daysAgo(20) }] }));
    const calls = await runStaleScan({ prs, env: { SUBREQUEST_BUDGET_LIMIT: '12' } });
    assert.ok(calls.length <= 12, `${calls.length} requests`);
    const labelled = calls.filter(c => c.method === 'POST' && c.url.match(/\/issues\/6\d\/labels$/)).length;
    const warned = calls.filter(c => c.method === 'POST' && c.url.match(/\/issues\/6\d\/comments$/)).length;
    assert.ok(labelled >= 1, 'the first pull request still fits');
    assert.strictEqual(labelled, warned, 'no pull request is labelled without its warning');
  });

  test('scans a repository with two requests, whatever the number of stale PRs', async () => {
    const graphqlQueries = [];
    const restReads = [];
    const daysAgo20 = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    const prs = [11, 22, 33, 44].map(number => ({
      number,
      updatedAt: daysAgo20,
      labels: ['stale', 'not following guidelines'],
      timeline: [{ kind: 'labeled', label: 'stale', at: daysAgo20 }]
    }));

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/graphql')) {
        graphqlQueries.push(JSON.parse(options.body).query);
      } else if (method === 'GET' && !url.includes('/access_tokens')) {
        restReads.push(url);
      }
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      { const sr = staleGraphqlHandler(url, options, { config: { enable_stale_bot: true }, prs }); if (sr) return sr; }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      await handleScheduled({ APP_ID: '12345', PRIVATE_KEY: privateKeyPEM });

      // Setup and pull request listing - and nothing per pull request: the
      // timelines that used to cost one request each travel with the listing.
      assert.strictEqual(graphqlQueries.length, 2);
      assert.deepStrictEqual(restReads.filter(u => u.includes('/repos/')), []);
    } finally {
      fetchMock = null;
    }
  });

  test('skips a repository whose listing came back with errors, even alongside data', async () => {
    const apiCalls = [];
    const daysAgo30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET' });
      if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      if (url.includes('/app/installations')) return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      if (url.includes('/installation/repositories')) return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      {
        // GitHub resolved the pull request but not its timeline: HTTP 200,
        // the data it has, and an errors entry for the rest.
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{ number: 321, updatedAt: daysAgo30, labels: ['stale', 'not following guidelines'], timeline: [] }],
          errors: [{ message: 'Something went wrong while executing your query.', path: ['repository', 'pullRequests', 'nodes', 0, 'timelineItems'] }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
    try {
      await handleScheduled({ APP_ID: '12345', PRIVATE_KEY: privateKeyPEM });
      assert.ok(!apiCalls.some(c => c.url.includes('/pulls/321') && c.method === 'PATCH'), 'must not close on a history it never saw');
      assert.ok(!apiCalls.some(c => c.url.includes('/issues/321/labels/stale') && c.method === 'DELETE'));
    } finally {
      fetchMock = null;
    }
  });

  test('leaves a stale PR alone when its timeline is longer than the fetched window', async () => {
    const apiCalls = [];
    const daysAgo30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET' });
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // The stale labelling happened before the window that was fetched, so
        // when it was applied is unknown - and an unknown date must not be
        // read as "long ago".
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{
            number: 123,
            updatedAt: daysAgo30,
            labels: ['stale', 'not following guidelines'],
            timeline: [{ kind: 'commented', login: 'someone', at: daysAgo30 }],
            timelineTotalCount: 250
          }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      await handleScheduled({ APP_ID: '12345', PRIVATE_KEY: privateKeyPEM });

      assert.ok(!apiCalls.some(c => c.url.includes('/pulls/123') && c.method === 'PATCH'), 'must not close');
      assert.ok(!apiCalls.some(c => c.url.includes('/issues/123/labels/stale') && c.method === 'DELETE'), 'must not unlabel');
    } finally {
      fetchMock = null;
    }
  });

  test('removes stale label immediately if guidelines label was removed (resolved)', async () => {
    const apiCalls = [];
    fetchMock = async (url, options) => {
      apiCalls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'inst-token' }), { status: 200 });
      }
      if (url.includes('/app/installations')) {
        return new Response(JSON.stringify([{ id: 101, account: { login: 'testorg' } }]), { status: 200 });
      }
      if (url.includes('/installation/repositories')) {
        return new Response(JSON.stringify({ repositories: [{ full_name: 'testorg/repo1' }] }), { status: 200 });
      }
      {
        // PR 88 has only the stale label (the guidelines label is missing/resolved)
        const sr = staleGraphqlHandler(url, options, {
          config: { enable_stale_bot: true },
          prs: [{ number: 88, updatedAt: new Date().toISOString(), labels: ['stale'] }]
        });
        if (sr) return sr;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const env = {
        APP_ID: "12345",
        PRIVATE_KEY: privateKeyPEM
      };
      const ctx = {
        waitUntil: async (promise) => {
          await promise;
        }
      };

      await handleScheduled(env);

      // Verify it sent a DELETE request for the stale label of PR 88
      const deleteCall = apiCalls.find(c => c.url.includes('/issues/88/labels/stale') && c.method === 'DELETE');
      assert.ok(deleteCall);
    } finally {
      fetchMock = null;
    }
  });
});

describe('Backport Cherry-pick and Bypass Validation', () => {
  let originalFetch;
  let fetchMock;
  let originalImportKey;
  let originalSign;
  let postedCheckRuns = [];
  let deletedLabelUrls = [];
  // Logins that the handler asked the collaborator permission API about, in order.
  let permissionLookups = [];

  // Mirrors GET /repos/{repo}/collaborators/{user}/permission: the flat
  // `permission` field flattens maintain into write, while `user.permissions`
  // carries the fine-grained rights the resolver actually reads.
  const PERMISSION_BODIES = {
    admin: { permission: 'admin', role_name: 'admin', permissions: { admin: true, maintain: true, push: true, triage: true, pull: true } },
    maintain: { permission: 'write', role_name: 'maintain', permissions: { admin: false, maintain: true, push: true, triage: true, pull: true } },
    write: { permission: 'write', role_name: 'write', permissions: { admin: false, maintain: false, push: true, triage: true, pull: true } },
    triage: { permission: 'read', role_name: 'triage', permissions: { admin: false, maintain: false, push: false, triage: true, pull: true } },
    read: { permission: 'read', role_name: 'read', permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } }
  };

  // `failures` maps a login to how many of its lookups should fail before the
  // real answer is served, so tests can drive the "lookup failed" path.
  function collaboratorPermissionResponse(url, collaboratorPermissions = {}, failures = {}) {
    const username = decodeURIComponent(url.split('/collaborators/')[1].split('/')[0]);
    permissionLookups.push(username);
    if (failures[username] > 0) {
      failures[username]--;
      return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 });
    }
    const level = collaboratorPermissions[username];
    if (!level) {
      // What GitHub answers for a user who is not a collaborator at all.
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    const body = PERMISSION_BODIES[level];
    return new Response(JSON.stringify({
      permission: body.permission,
      role_name: body.role_name,
      user: { login: username, permissions: body.permissions }
    }), { status: 200 });
  }

  before(() => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (fetchMock) {
        return fetchMock(url, options);
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };

    originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };
  });

  after(() => {
    globalThis.fetch = originalFetch;
    crypto.subtle.importKey = originalImportKey;
    crypto.subtle.sign = originalSign;
  });

  async function sendWebhookPR(prBody, baseBranch, authorAssociation, commitMessage, comments = [], prOptions = {}) {
    const { headBranch = 'feature-branch', checkBranch = false, prUser = { login: 'prauthor', type: 'User' }, env = {}, action = 'opened', prLabels = [], rawConfig = null } = prOptions;
    postedCheckRuns = [];
    permissionLookups = [];
    deletedLabelUrls = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/issues/123/labels/') && options?.method === 'DELETE') {
        deletedLabelUrls.push(url);
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        if (rawConfig !== null) {
          return new Response(rawConfig, { status: 200 });
        }
        return new Response(JSON.stringify({
          check_branch: checkBranch,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/issues/123/comments') && (!options || options.method === 'GET')) {
        const parsedUrl = new URL(url);
        const page = parsedUrl.searchParams.get('page') || '1';
        if (page === '1') {
          return new Response(JSON.stringify(comments), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/collaborators/')) {
        return collaboratorPermissionResponse(url, prOptions.collaboratorPermissions, prOptions.permissionFailures);
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          const body = JSON.parse(options.body);
          postedCheckRuns.push(body);
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action,
      pull_request: {
        number: 123,
        title: 'test pr',
        body: prBody,
        base: { ref: baseBranch, sha: 'basesha1234567890' },
        head: { ref: headBranch, sha: 'abcdef1234567890' },
        author_association: authorAssociation,
        user: prUser,
        labels: prLabels,
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    const baseMock = fetchMock;
    fetchMock = async (url, options) => {
      if (url.includes('/commits/abcdef1234567890')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response('Mock patch content', { status: 200 });
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: commitMessage,
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            verification: { verified: true, key_id: 'GPGKEYID' }
          }
        }), { status: 200 });
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'abcdef1234567890',
            html_url: 'https://github.com/test/repo/commit/abcdef1234567890',
            commit: {
              message: commitMessage,
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' },
              verification: { verified: true, key_id: 'GPGKEYID' }
            }
          }
        ]), { status: 200 });
      }
      return baseMock(url, options);
    };

    const response = await worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'YW55Y29udGVudA==',
      ...env
    }, {});

    return response;
  }

  test('drops the stale label when new commits are pushed', async () => {
    const response = await sendWebhookPR('', 'main', 'NONE', 'mypkg: update to 1.2.3\n\nUpdate to latest upstream release.\nhttps://example.com/changelog\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      action: 'synchronize',
      prLabels: [{ name: 'stale' }, { name: 'not following guidelines' }]
    });
    assert.strictEqual(response.status, 200);
    assert.ok(deletedLabelUrls.some(u => u.endsWith('/labels/stale')), `Deleted labels: ${deletedLabelUrls.join(', ')}`);
  });

  test('keeps the stale label on a plain re-run without new commits', async () => {
    const response = await sendWebhookPR('', 'main', 'NONE', 'mypkg: update to 1.2.3\n\nUpdate to latest upstream release.\nhttps://example.com/changelog\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      action: 'opened',
      prLabels: [{ name: 'stale' }]
    });
    assert.strictEqual(response.status, 200);
    assert.ok(!deletedLabelUrls.some(u => u.endsWith('/labels/stale')), `Deleted labels: ${deletedLabelUrls.join(', ')}`);
  });

  test('says so when the repository config could not be parsed', async () => {
    const response = await sendWebhookPR('', 'main', 'NONE', 'mypkg: update to 1.2.3\n\nUpdate to the latest upstream release.\nhttps://example.com/changelog\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      rawConfig: '{ "check_branch": false, '
    });
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.match(commitCheck.output.text, /could not be read/);
    assert.match(commitCheck.output.text, /default setting instead of the configured one/);
  });

  test('says so when the repository config is valid JSON but not an object', async () => {
    const response = await sendWebhookPR('', 'main', 'NONE', 'mypkg: update to 1.2.3\n\nUpdate to the latest upstream release.\nhttps://example.com/changelog\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      rawConfig: '"just a string"'
    });
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.match(commitCheck.output.text, /does not contain a JSON object/);
  });

  test('stays quiet when the repository config parses', async () => {
    const response = await sendWebhookPR('', 'main', 'NONE', 'mypkg: update to 1.2.3\n\nUpdate to the latest upstream release.\nhttps://example.com/changelog\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.doesNotMatch(commitCheck.output.text, /could not be read/);
  });

  test('fails on stable branch backport if commit message lacks cherry-picked context line', async () => {
    const response = await sendWebhookPR('', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);
    
    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
    assert.match(commitCheck.output.text, /Commit to stable branch must be marked as cherry-picked/);
  });

  test('accepts the hyphenated cherry-picked marker on stable branch backports', async () => {
    const response = await sendWebhookPR('', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\ncherry-picked from commit a1b2c3d4e5f61111222233334444555566667777\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.match(commitCheck.output.text, /Commit explicitly specifies cherry-pick origin context/);
    assert.doesNotMatch(commitCheck.output.text, /must be marked as cherry-picked/);
  });

  test('rejects a cherry-pick note without a commit sha on stable branches', async () => {
    const response = await sendWebhookPR('', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\ncherry picked from master\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
    assert.match(commitCheck.output.text, /must be marked as cherry-picked/);
  });

  test('passes on stable branch backport with warning if commit message lacks cherry-picked context line but PR description contains [allow cherry-pick] and author is a maintainer', async () => {
    const response = await sendWebhookPR('Please [allow cherry-pick] for this PR', 'openwrt-25.12', 'OWNER', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
    assert.match(commitCheck.output.text, /bypasses cherry-pick requirement via override command/);
  });

  test('fails on stable branch backport if commit message lacks cherry-picked context line and non-maintainer specifies [allow cherry-pick] in PR description', async () => {
    const response = await sendWebhookPR('Please [allow cherry-pick] for this PR', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>');
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
    assert.match(commitCheck.output.text, /Commit to stable branch must be marked as cherry-picked/);
  });

  test('passes on stable branch backport with warning if commit message lacks cherry-picked context line, PR description is from contributor, but a maintainer posted an [allow cherry-pick] comment', async () => {
    const comments = [
      { body: 'Contribute comment', author_association: 'NONE' },
      { body: 'Looks good, [allow cherry-pick] please', author_association: 'MEMBER' }
    ];
    const response = await sendWebhookPR('Contribute feature', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>', comments);
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
    assert.match(commitCheck.output.text, /bypasses cherry-pick requirement via override command/);
  });

  test('fails on stable branch backport if commit message lacks cherry-picked context line, PR description is from contributor, and a non-maintainer posted an [allow cherry-pick] comment', async () => {
    const comments = [
      { body: 'Can someone [allow cherry-pick] please?', author_association: 'NONE' }
    ];
    const response = await sendWebhookPR('Contribute feature', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>', comments);
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
    assert.match(commitCheck.output.text, /Commit to stable branch must be marked as cherry-picked/);
  });

  test('passes on stable branch backport with warning if PR comment contains hyphenated [allow-cherry-pick]', async () => {
    const comments = [
      { body: 'Please [allow-cherry-pick]', author_association: 'MEMBER' }
    ];
    const response = await sendWebhookPR('Contribute feature', 'openwrt-25.12', 'NONE', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>', comments);
    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
    assert.match(commitCheck.output.text, /bypasses cherry-pick requirement via override command/);
  });

  test('passes on stable branch backport if the PR author has write access despite a CONTRIBUTOR author_association', async () => {
    const response = await sendWebhookPR('Please [allow cherry-pick] for this PR', 'openwrt-25.12', 'CONTRIBUTOR', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      prUser: { login: 'privatemaintainer', type: 'User' },
      collaboratorPermissions: { privatemaintainer: 'admin' }
    });
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(permissionLookups, ['privatemaintainer']);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
    assert.match(commitCheck.output.text, /bypasses cherry-pick requirement via override command/);
  });

  test('does not spend a permission lookup on a backport whose description asks for no bypass', async () => {
    const response = await sendWebhookPR('Contribute feature', 'openwrt-25.12', 'CONTRIBUTOR', 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>', [], {
      prUser: { login: 'somecontributor', type: 'User' }
    });
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(permissionLookups, []);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
  });

  describe('Target Branch Bypass via [allow branch]', () => {
    const validCommit = 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>';
    const findCommitCheck = () => postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');

    test('fails on protected head branch if no bypass override exists', async () => {
      const response = await sendWebhookPR('', 'main', 'NONE', validCommit, [], { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });

    test('passes on protected head branch with warning if PR description contains [allow branch] and author is a maintainer', async () => {
      const response = await sendWebhookPR('Intentional PR from stable.\n\n[allow branch]', 'main', 'MEMBER', validCommit, [], { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('fails on protected head branch if PR description contains [allow branch] but author is a contributor', async () => {
      const response = await sendWebhookPR('Please [allow branch]', 'main', 'NONE', validCommit, [], { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });

    test('passes on protected head branch with warning if a maintainer posted an [allow branch] comment', async () => {
      const comments = [
        { body: 'Contributor comment', author_association: 'NONE' },
        { body: 'Looks intentional, [allow branch]', author_association: 'MEMBER' }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('fails on protected head branch if a non-maintainer posted an [allow branch] comment', async () => {
      const comments = [
        { body: 'Can someone [allow branch] please?', author_association: 'NONE' }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });

    test('passes on protected head branch with warning if PR comment contains hyphenated [allow-branch]', async () => {
      const comments = [
        { body: 'Please [allow-branch]', author_association: 'OWNER' }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('does not bypass branch check via [allow cherry-pick] comment (commands are independent)', async () => {
      const comments = [
        { body: '[allow cherry-pick]', author_association: 'OWNER' }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, { headBranch: 'stable', checkBranch: true });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });

    test('passes on protected head branch if maintainer with CONTRIBUTOR author_association posted an [allow branch] comment', async () => {
      const comments = [
        { body: 'Looks intentional, [allow branch]', author_association: 'CONTRIBUTOR', user: { login: 'nmeyerhans' } }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true,
        collaboratorPermissions: { nmeyerhans: 'admin' }
      });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('passes on protected head branch if the PR author has write access despite a CONTRIBUTOR author_association', async () => {
      const response = await sendWebhookPR('Intentional PR from stable.\n\n[allow branch]', 'main', 'CONTRIBUTOR', validCommit, [], {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'privatemaintainer', type: 'User' },
        collaboratorPermissions: { privatemaintainer: 'maintain' }
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, ['privatemaintainer']);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('fails on protected head branch if the PR author requesting the bypass is not a collaborator', async () => {
      const response = await sendWebhookPR('Please [allow branch]', 'main', 'CONTRIBUTOR', validCommit, [], {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'outsider', type: 'User' }
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, ['outsider']);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });

    test('fails on protected head branch if the PR author only holds the triage role', async () => {
      const response = await sendWebhookPR('Please [allow branch]', 'main', 'CONTRIBUTOR', validCommit, [], {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'triager', type: 'User' },
        collaboratorPermissions: { triager: 'triage' }
      });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
    });

    test('does not spend a permission lookup when neither the description nor a comment asks for the bypass', async () => {
      const comments = [
        { body: 'Please rebase this', author_association: 'CONTRIBUTOR', user: { login: 'reviewer' } }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'CONTRIBUTOR', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'somecontributor', type: 'User' }
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, [], 'Neither the PR author nor plain comments are worth resolving');

      const commitCheck = findCommitCheck();
      assert.strictEqual(commitCheck.conclusion, 'failure');
    });

    test('ignores an [allow branch] comment posted by a bot, whatever association it carries', async () => {
      const comments = [
        { body: 'Use `[allow branch]` in PR description or comment to override this check', author_association: 'COLLABORATOR', user: { login: 'openwrt-formality-bot[bot]', type: 'Bot' } }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, []);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
    });

    test('retries a login whose first permission lookup failed instead of remembering the failure', async () => {
      const comments = [
        { body: 'first thought: [allow branch]', author_association: 'CONTRIBUTOR', user: { login: 'privatemaintainer' } },
        { body: 'still think so, [allow branch]', author_association: 'CONTRIBUTOR', user: { login: 'privatemaintainer' } }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true,
        collaboratorPermissions: { privatemaintainer: 'write' },
        permissionFailures: { privatemaintainer: 1 }
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, ['privatemaintainer', 'privatemaintainer']);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
      assert.match(commitCheck.output.text, /allowed via override command/);
    });

    test('resolves a login only once even when payloads spell it with different casing', async () => {
      const comments = [
        { body: 'go ahead, [allow branch]', author_association: 'CONTRIBUTOR', user: { login: 'PrivateMaintainer' } }
      ];
      const response = await sendWebhookPR('Please [allow branch]', 'main', 'CONTRIBUTOR', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'privatemaintainer', type: 'User' },
        collaboratorPermissions: { privatemaintainer: 'write', PrivateMaintainer: 'write' }
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(permissionLookups.length, 1, 'GitHub logins are case-insensitive, so one lookup must answer both questions');

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'success');
    });

    test('skips permission lookups once the subrequest reserve is reached', async () => {
      const response = await sendWebhookPR('Intentional PR from stable.\n\n[allow branch]', 'main', 'CONTRIBUTOR', validCommit, [], {
        headBranch: 'stable',
        checkBranch: true,
        prUser: { login: 'privatemaintainer', type: 'User' },
        collaboratorPermissions: { privatemaintainer: 'admin' },
        env: { SUBREQUEST_BUDGET_LIMIT: '20', SUBREQUEST_RESERVE_HEADROOM: '20' }
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(permissionLookups, [], 'The reserve must stay untouched for the terminal writes');

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'neutral', 'an override nobody could verify is not a missing one');
    });

    test('fails on protected head branch if contributor with CONTRIBUTOR author_association posted [allow branch] comment but lacks write permission', async () => {
      const comments = [
        { body: 'Can someone [allow branch] please?', author_association: 'CONTRIBUTOR', user: { login: 'someuser' } }
      ];
      const response = await sendWebhookPR('Contribute feature', 'main', 'NONE', validCommit, comments, {
        headBranch: 'stable',
        checkBranch: true,
        collaboratorPermissions: { someuser: 'read' }
      });
      assert.strictEqual(response.status, 200);

      const commitCheck = findCommitCheck();
      assert.ok(commitCheck);
      assert.strictEqual(commitCheck.conclusion, 'failure');
      assert.match(commitCheck.output.text, /Pull request must originate from a feature branch/);
    });
  });

  test('successfully paginates to find bypass comment on page 2 when page 1 is full of other comments', async () => {
    const page1Comments = Array.from({ length: 100 }, (_, i) => ({
      body: `Dummy comment ${i}`,
      author_association: 'NONE'
    }));
    const page2Comments = [
      { body: 'Please [allow cherry-pick]', author_association: 'OWNER' }
    ];

    postedCheckRuns = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/commits')) {
        const commitData = {
          sha: 'abcdef123456',
          html_url: 'https://github.com/commit/abcdef',
          commit: {
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>'
          }
        };
        if (url.includes('/commits?') || url.endsWith('/commits')) {
          return new Response(JSON.stringify([commitData]), { status: 200 });
        }
        return new Response(JSON.stringify(commitData), { status: 200 });
      }
      if (url.includes('/issues/123/comments') && (!options || options.method === 'GET')) {
        const parsedUrl = new URL(url);
        const page = parsedUrl.searchParams.get('page') || '1';
        if (page === '1') {
          return new Response(JSON.stringify(page1Comments), { status: 200 });
        }
        if (page === '2') {
          return new Response(JSON.stringify(page2Comments), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          const body = JSON.parse(options.body);
          postedCheckRuns.push(body);
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr',
        body: 'Contribute feature',
        base: { ref: 'openwrt-25.12', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha123' },
        author_association: 'NONE',
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        user: { login: 'somecontributor', type: 'User' }
      },
      repository: {
        full_name: 'test/repo',
        owner: { login: 'test' }
      },
      installation: { id: 456 }
    });

    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signature
      },
      body: payload
    }), {
      WEBHOOK_SECRET: secret,
      APP_ID: '123',
      PRIVATE_KEY: 'YW55Y29udGVudA=='
    });

    assert.strictEqual(response.status, 200);

    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
    assert.match(commitCheck.output.text, /bypasses cherry-pick requirement via override command/);
  });

  test('lists the thread through REST, retrying once, when the inline comments cannot say whose the report is', async () => {
    let callCount = 0;
    const comments = [
      { body: 'Looks good, [allow cherry-pick]', author_association: 'OWNER' }
    ];
    // A Formality Check comment by some GitHub App that the setup query does
    // not mark as the viewer's own: only the REST listing can tell.
    const reportByAnApp = { id: 7, body: '## Formality Check: Failed\n\nold', user: { login: 'openwrt[bot]', type: 'Bot' }, author_association: 'NONE' };

    postedCheckRuns = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/commits')) {
        const commitData = {
          sha: 'abcdef123456',
          html_url: 'https://github.com/commit/abcdef',
          commit: {
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>'
          }
        };
        if (url.includes('/commits?') || url.endsWith('/commits')) {
          return new Response(JSON.stringify([commitData]), { status: 200 });
        }
        return new Response(JSON.stringify(commitData), { status: 200 });
      }
      if (url.includes('/issues/123/comments') && (!options || options.method === 'GET')) {
        if (url.includes('_setup=1')) {
          return new Response(JSON.stringify([...comments, reportByAnApp]), { status: 200 });
        }
        callCount++;
        if (callCount === 1) {
          return new Response('Internal Server Error', { status: 500 });
        }
        return new Response(JSON.stringify(comments), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          const body = JSON.parse(options.body);
          postedCheckRuns.push(body);
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr',
        body: 'Contribute feature',
        base: { ref: 'openwrt-25.12', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha123' },
        author_association: 'NONE',
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        user: { login: 'somecontributor', type: 'User' }
      },
      repository: {
        full_name: 'test/repo',
        owner: { login: 'test' }
      },
      installation: { id: 456 }
    });

    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signature
      },
      body: payload
    }), {
      WEBHOOK_SECRET: secret,
      APP_ID: '123',
      PRIVATE_KEY: 'YW55Y29udGVudA=='
    });

    assert.strictEqual(response.status, 200);
    assert.strictEqual(callCount, 2);
  });

  test('processes issue_comment created event on a pull request', async () => {
    let prFetched = false;
    postedCheckRuns = [];
    
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.endsWith('/pulls/123')) {
        prFetched = true;
        return new Response(JSON.stringify({
          number: 123,
          title: 'test pr',
          body: 'Bypass cherry-pick please',
          base: { ref: 'openwrt-25.12', sha: 'base-sha' },
          head: { ref: 'feature-branch', sha: 'abcdef1234567890' },
          author_association: 'NONE',
          commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
          user: { login: 'somecontributor', type: 'User' }
        }), { status: 200 });
      }
      if (url.includes('/commits/abcdef1234567890')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response('Mock patch content', { status: 200 });
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: 'mypkg: update\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            verification: { verified: true, key_id: 'GPGKEYID' }
          }
        }), { status: 200 });
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'abcdef1234567890',
            html_url: 'https://github.com/test/repo/commit/abcdef1234567890',
            commit: {
              message: 'mypkg: update\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' },
              verification: { verified: true, key_id: 'GPGKEYID' }
            }
          }
        ]), { status: 200 });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([
          { body: '[allow cherry-pick]', author_association: 'MEMBER' }
        ]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          const body = JSON.parse(options.body);
          postedCheckRuns.push(body);
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'created',
      issue: {
        number: 123,
        pull_request: {
          url: 'https://api.github.com/repos/test/repo/pulls/123'
        }
      },
      comment: {
        body: '[allow cherry-pick]',
        author_association: 'MEMBER'
      },
      repository: {
        full_name: 'test/repo'
      },
      installation: { id: 456 }
    });

    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': signature
      },
      body: payload
    }), {
      WEBHOOK_SECRET: secret,
      APP_ID: '123',
      PRIVATE_KEY: 'YW55Y29udGVudA=='
    });

    assert.strictEqual(response.status, 200);
    assert.ok(prFetched);
    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'success');
  });

  // A comment on a pull request that is already closed must not restart the
  // whole audit: nothing about it can be fixed any more (issue #71).
  async function sendCommentOnClosedPr(prState) {
    postedCheckRuns = [];
    let commitsFetched = false;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.endsWith('/pulls/123')) {
        return new Response(JSON.stringify({
          number: 123,
          title: 'test pr',
          body: '',
          state: prState.state,
          merged: prState.merged,
          base: { ref: 'main', sha: 'base-sha' },
          head: { ref: 'feature-branch', sha: 'abcdef1234567890' },
          author_association: 'MEMBER',
          commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
          user: { login: 'somecontributor', type: 'User' }
        }), { status: 200 });
      }
      if (url.includes('/commits')) {
        commitsFetched = true;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/check-runs') && options?.method === 'POST') {
        postedCheckRuns.push(JSON.parse(options.body));
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'created',
      issue: { number: 123, pull_request: { url: 'https://api.github.com/repos/test/repo/pulls/123' } },
      comment: { body: 'thanks!', author_association: 'MEMBER' },
      repository: { full_name: 'test/repo' },
      installation: { id: 456 }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-github-event': 'issue_comment', 'x-hub-signature-256': signature },
      body: payload
    }), { WEBHOOK_SECRET: secret, APP_ID: '123', PRIVATE_KEY: 'YW55Y29udGVudA==' });

    return { response, commitsFetched };
  }

  test('ignores a comment on a merged pull request', async () => {
    const { response, commitsFetched } = await sendCommentOnClosedPr({ state: 'closed', merged: true });
    assert.strictEqual(response.status, 200);
    assert.match(await response.text(), /merged pull request/);
    assert.strictEqual(commitsFetched, false, 'a merged PR must not be re-audited');
    assert.strictEqual(postedCheckRuns.length, 0, 'no check-runs on a merged PR');
    fetchMock = null;
  });

  test('ignores a comment on a closed, unmerged pull request', async () => {
    const { response, commitsFetched } = await sendCommentOnClosedPr({ state: 'closed', merged: false });
    assert.strictEqual(response.status, 200);
    assert.match(await response.text(), /closed pull request/);
    assert.strictEqual(commitsFetched, false);
    fetchMock = null;
  });

  // Maintainers with private organization membership are reported as
  // CONTRIBUTOR/NONE, so the handler falls back to their repository permission.
  async function sendIssueComment(comment, collaboratorPermissions = {}, permissionFailures = {}) {
    postedCheckRuns = [];
    permissionLookups = [];
    let prFetched = false;
    let tokenMinted = false;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        tokenMinted = true;
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({ check_branch: false, require_linked_github_account: false, require_body: false }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/collaborators/')) {
        return collaboratorPermissionResponse(url, collaboratorPermissions, permissionFailures);
      }
      if (url.endsWith('/pulls/123')) {
        prFetched = true;
        return new Response(JSON.stringify({
          number: 123,
          title: 'test pr',
          body: '',
          base: { ref: 'main', sha: 'base-sha' },
          head: { ref: 'feature-branch', sha: 'abcdef1234567890' },
          author_association: 'NONE',
          commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
          user: { login: 'somecontributor', type: 'User' }
        }), { status: 200 });
      }
      if (url.includes('/commits/abcdef1234567890')) {
        if (options?.headers?.Accept === 'application/vnd.github.patch') {
          return new Response('Mock patch content', { status: 200 });
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: 'mypkg: update\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            verification: { verified: true, key_id: 'GPGKEYID' }
          }
        }), { status: 200 });
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([{
          sha: 'abcdef1234567890',
          html_url: 'https://github.com/test/repo/commit/abcdef1234567890',
          commit: {
            message: 'mypkg: update\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            verification: { verified: true, key_id: 'GPGKEYID' }
          }
        }]), { status: 200 });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          postedCheckRuns.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'created',
      issue: { number: 123, pull_request: { url: 'https://api.github.com/repos/test/repo/pulls/123' } },
      comment,
      repository: { full_name: 'test/repo' },
      installation: { id: 456 }
    });

    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const response = await worker.fetch(new Request('http://localhost/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': signature
      },
      body: payload
    }), { WEBHOOK_SECRET: secret, APP_ID: '123', PRIVATE_KEY: 'YW55Y29udGVudA==' });

    return { response, prFetched, tokenMinted, permissionLookups };
  }

  test('processes a comment from a maintainer whose organization membership is private', async () => {
    const { response, prFetched, permissionLookups } = await sendIssueComment(
      { body: 'recheck please', author_association: 'CONTRIBUTOR', user: { login: 'privatemaintainer', type: 'User' } },
      { privatemaintainer: 'admin' }
    );

    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(permissionLookups, ['privatemaintainer']);
    assert.ok(prFetched);
    assert.ok(postedCheckRuns.some(cr => cr.name === 'FormalityCheck / Git & Commits'));
  });

  test('ignores a comment from a user without write access without fetching the pull request', async () => {
    const { response, prFetched, permissionLookups } = await sendIssueComment(
      { body: 'recheck please', author_association: 'CONTRIBUTOR', user: { login: 'randomuser', type: 'User' } },
      { randomuser: 'read' }
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'Ignored non-maintainer issue comment');
    assert.deepStrictEqual(permissionLookups, ['randomuser']);
    assert.strictEqual(prFetched, false, 'Non-maintainer comments must not pay for the pull request lookup');
  });

  test('ignores bot comments before minting an installation token', async () => {
    const { response, prFetched, tokenMinted, permissionLookups } = await sendIssueComment(
      { body: '[allow branch]', author_association: 'NONE', user: { login: 'github-actions[bot]', type: 'Bot' } }
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'Ignored non-maintainer issue comment');
    assert.deepStrictEqual(permissionLookups, []);
    assert.strictEqual(prFetched, false);
    assert.strictEqual(tokenMinted, false, 'Bot comments must not cost an installation token');
  });

  test('ignores a bot comment carrying a maintainer association, so the app cannot re-trigger itself', async () => {
    const { response, prFetched, tokenMinted } = await sendIssueComment(
      { body: 'Use `[allow branch]` in PR description or comment to override this check', author_association: 'COLLABORATOR', user: { login: 'openwrt-formality-bot[bot]', type: 'Bot' } }
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'Ignored non-maintainer issue comment');
    assert.strictEqual(prFetched, false);
    assert.strictEqual(tokenMinted, false);
  });

  test('still runs the checks for an override when the permission lookup failed', async () => {
    const { response, prFetched, permissionLookups } = await sendIssueComment(
      { body: '[allow cherry-pick]', author_association: 'CONTRIBUTOR', user: { login: 'privatemaintainer', type: 'User' } },
      { privatemaintainer: 'admin' },
      { privatemaintainer: 1 }
    );

    assert.strictEqual(response.status, 200);
    assert.ok(permissionLookups.includes('privatemaintainer'));
    assert.ok(prFetched);
    assert.ok(postedCheckRuns.some(cr => cr.name === 'FormalityCheck / Git & Commits'));
  });

  test('ignores any other comment when the permission lookup failed', async () => {
    const { response, prFetched, permissionLookups } = await sendIssueComment(
      { body: 'thanks, looks good', author_association: 'CONTRIBUTOR', user: { login: 'privatemaintainer', type: 'User' } },
      { privatemaintainer: 'admin' },
      { privatemaintainer: 1 }
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'Ignored non-maintainer issue comment');
    assert.deepStrictEqual(permissionLookups, ['privatemaintainer']);
    assert.strictEqual(prFetched, false);
  });

  async function sendBackportWebhookPR(prTitle, baseBranch, commitMessage, prPatchContent, upstreamPatchContent = null, envOverrides = {}, upstreamBranches = ['main']) {
    postedCheckRuns = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      { const origin = graphqlOriginHandler(url, options, () => upstreamBranches); if (origin) return origin; }
      if (url.includes('/issues/123/comments') && (!options || options.method === 'GET')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          const body = JSON.parse(options.body);
          postedCheckRuns.push(body);
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      if (url.includes('/commits/abcdef1234567890')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response(prPatchContent, { status: 200 });
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: commitMessage,
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' },
            verification: { verified: true, key_id: 'GPGKEYID' }
          }
        }), { status: 200 });
      }
      if (url.includes('/commits/a1b2c3d4e5f61111222233334444555566667777')) {
        // An object stands for an answer other than the patch.
        if (upstreamPatchContent && typeof upstreamPatchContent === 'object') {
          return new Response(JSON.stringify(upstreamPatchContent.body), { status: upstreamPatchContent.status });
        }
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response(upstreamPatchContent, { status: 200 });
        }
      }
      if (url.includes('/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'abcdef1234567890',
            html_url: 'https://github.com/test/repo/commit/abcdef1234567890',
            commit: {
              message: commitMessage,
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' },
              verification: { verified: true, key_id: 'GPGKEYID' }
            }
          }
        ]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: prTitle,
        body: '',
        base: { ref: baseBranch, sha: 'basesha1234567890' },
        head: { ref: 'feature-branch', sha: 'abcdef1234567890' },
        author_association: 'NONE',
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });

    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    return worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'YW55Y29udGVudA==',
      ...envOverrides
    }, {});
  }

  test('backport PR by title fails if commit lacks cherry-picked context line', async () => {
    const response = await sendBackportWebhookPR(
      '[24.10] mypkg: update to 1.2.3',
      'master',
      'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
      'diff --git a/Makefile b/Makefile'
    );
    assert.strictEqual(response.status, 200);
    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.strictEqual(commitCheck.conclusion, 'failure');
    assert.match(commitCheck.output.text, /Commit to stable branch must be marked as cherry-picked/);
  });

  test('verbatim backport by title skips style validation errors', async () => {
    const prPatchContent = `From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,5 +1,5 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+endef
`;
    const response = await sendBackportWebhookPR(
      '[24.10] mypkg: update to 1.2.3',
      'master',
      'mypkg: update to 1.2.3\n\ncherry-picked from commit a1b2c3d4e5f61111222233334444555566667777\n\nSigned-off-by: John Doe <john@doe.com>',
      prPatchContent,
      prPatchContent
    );
    assert.strictEqual(response.status, 200);
    const checkRun = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.ok(checkRun);
    assert.strictEqual(checkRun.conclusion, 'success');
    assert.match(checkRun.output.text, /Backport matches upstream commit verbatim/);
  });

  test('backport by title with deviations filters upstream errors but flags new deviations', async () => {
    const upstreamPatchContent = `From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,5 +1,5 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+endef
`;
    const prPatchContent = `From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,7 +1,7 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+ /etc/config/bar
+endef
`;
    const response = await sendBackportWebhookPR(
      '[24.10] mypkg: update to 1.2.3',
      'master',
      'mypkg: update to 1.2.3\n\ncherry-picked from commit a1b2c3d4e5f61111222233334444555566667777\n\nSigned-off-by: John Doe <john@doe.com>',
      prPatchContent,
      upstreamPatchContent
    );
    assert.strictEqual(response.status, 200);
    const checkRun = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.ok(checkRun);
    assert.strictEqual(checkRun.conclusion, 'failure');
    assert.match(checkRun.output.text, /bar.*must not contain any spaces/);
    assert.doesNotMatch(checkRun.output.text, /foo.*must not contain any spaces/);
  });

  // routing#1210: the cherry-picked commit is in another repository.
  test('checks a backport in full when GitHub has no such upstream commit', async () => {
    const prPatchContent = `From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,5 +1,5 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+endef
`;
    const response = await sendBackportWebhookPR(
      '[24.10] mypkg: update to 1.2.3',
      'master',
      'mypkg: update to 1.2.3\n\n(cherry picked from commit a1b2c3d4e5f61111222233334444555566667777)\n\nSigned-off-by: John Doe <john@doe.com>',
      prPatchContent,
      { status: 422, body: { message: 'No commit found for SHA: a1b2c3d4e5f61111222233334444555566667777' } }
    );
    assert.strictEqual(response.status, 200);
    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.notStrictEqual(commitCheck.conclusion, 'neutral', commitCheck.output.text);
    assert.match(commitCheck.output.text, /Commit a1b2c3d from the cherry-pick line is not on the default branch or a recent release branch of test\/repo/);
    const makefileCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.match(makefileCheck.output.text, /foo.*must not contain any spaces/);
  });

  for (const [name, branches, conclusion] of [
    ['compares a backport with a commit of a release branch', ['openwrt-25.12'], 'success'],
    ['checks a backport in full when no trusted branch has the commit it names', [], 'failure'],
    ['leaves the comparison open when the branches could not be asked', null, 'neutral']
  ]) {
    test(name, async () => {
      const patch = `From a1b2c3d4e5f61111222233334444555566667777 Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,5 +1,5 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+endef
`;
      await sendBackportWebhookPR(
        'mypkg: update to 1.2.3',
        'openwrt-24.10',
        'mypkg: update to 1.2.3\n\n(cherry picked from commit a1b2c3d4e5f61111222233334444555566667777)\n\nSigned-off-by: John Doe <john@doe.com>',
        patch, patch, {}, branches
      );
      const check = (suffix) => postedCheckRuns.find(cr => cr.name === `FormalityCheck / ${suffix}`);
      const verbatim = /matches upstream commit verbatim/.test(check('Git & Commits').output.text);
      assert.strictEqual(verbatim, conclusion === 'success');
      assert.strictEqual(check('OpenWrt Makefiles').conclusion, conclusion === 'success' ? 'success' : 'failure');
      assert.strictEqual(check('Git & Commits').conclusion, conclusion === 'neutral' ? 'neutral' : 'success');
    });
  }

  test('skips the upstream comparison when the subrequest budget is exhausted', async () => {
    const prPatchContent = `From: John Doe <john@doe.com>
Subject: mypkg: update to 1.2.3

diff --git a/package/utils/mypkg/Makefile b/package/utils/mypkg/Makefile
index 123456..789012 100644
--- a/package/utils/mypkg/Makefile
+++ b/package/utils/mypkg/Makefile
@@ -1,5 +1,5 @@
+define Package/mypkg/conffiles
+ /etc/config/foo
+endef
`;
    // With a zero budget every upstream lookup is skipped: the commit is
    // validated as a regular change (the conffiles error surfaces instead of
    // being waved through as a verbatim backport), the coverage warning is
    // reported, and the check-runs still get posted.
    const response = await sendBackportWebhookPR(
      '[24.10] mypkg: update to 1.2.3',
      'master',
      'mypkg: update to 1.2.3\n\ncherry-picked from commit a1b2c3d4e5f61111222233334444555566667777\n\nSigned-off-by: John Doe <john@doe.com>',
      prPatchContent,
      prPatchContent,
      { SUBREQUEST_BUDGET_LIMIT: '0', SUBREQUEST_RESERVE_HEADROOM: '0' }
    );
    assert.strictEqual(response.status, 200);
    const commitCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / Git & Commits');
    assert.ok(commitCheck);
    assert.match(commitCheck.output.text, /Upstream comparison skipped for 1 cherry-picked commit/);
    const makefileCheck = postedCheckRuns.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.ok(makefileCheck);
    assert.doesNotMatch(makefileCheck.output.text, /Backport matches upstream commit verbatim/);
  });

  // --- PULL REQUEST EDIT (base branch retarget) ---
  async function sendPullRequestEdit(changes) {
    const requests = [];
    fetchMock = async (url, options) => {
      requests.push({ url, method: options?.method || 'GET' });
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const payload = JSON.stringify({
      action: 'edited',
      ...(changes ? { changes } : {}),
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'openwrt-25.12', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo', default_branch: 'main' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
    });
    const response = await worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'YW55Y29udGVudA=='
    }, {});
    return { response, requests };
  }

  test('pull_request: title edit is re-evaluated, it can affect backport detection', async () => {
    try {
      const { requests } = await sendPullRequestEdit({ title: { from: 'old title' } });
      assert.ok(requests.length > 0, 'a title change must reach the GitHub API, not be dropped');
    } finally {
      fetchMock = null;
    }
  });

  test('pull_request: unrelated edit (e.g. milestone) is dropped before any API call', async () => {
    try {
      const { response, requests } = await sendPullRequestEdit({ milestone: { from: 'old milestone' } });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(await response.text(), 'Pull request edit changed neither the title, base branch nor the description');
      assert.strictEqual(requests.length, 0);
    } finally {
      fetchMock = null;
    }
  });

  test('pull_request: description edit is re-evaluated, it can carry an override', async () => {
    try {
      // [allow branch] and [allow cherry-pick] are read out of the pull
      // request body, so adding one has to reach the checks.
      const { requests } = await sendPullRequestEdit({ body: { from: 'old body' } });
      assert.ok(requests.length > 0, 'a description change must reach the GitHub API, not be dropped');
    } finally {
      fetchMock = null;
    }
  });

  test('pull_request: retargeting to another base is re-evaluated', async () => {
    try {
      const { requests } = await sendPullRequestEdit({ base: { ref: { from: 'master' } } });
      // The run is not carried through here (the mock answers everything with
      // an empty body), only that the event was not dropped by the action
      // filter: a base change has to reach the GitHub API.
      assert.ok(requests.length > 0, 'a base change must reach the GitHub API, not be dropped');
    } finally {
      fetchMock = null;
    }
  });

  // --- PULL REQUEST LABELED (tester ping) ---
  async function sendLabeledWebhook({ sender = { login: 'maint', type: 'User' }, state = 'open' } = {}) {
    const requests = [];
    fetchMock = async (url, options) => {
      requests.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, (owner, name, ref, path) =>
          path === '.github/testers' ? 'target/x86: alice\n' : '{"enable_tester_ping": true}');
      }
      if (options?.method === 'POST') {
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const payload = JSON.stringify({
      action: 'labeled',
      label: { name: 'RFT' },
      sender,
      pull_request: {
        number: 42, state, user: { login: 'author', type: 'User' },
        labels: [{ name: 'target/x86' }, { name: 'RFT' }],
        base: { ref: 'master', sha: 'b' }, head: { ref: 'feature', sha: 'h' }
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo', default_branch: 'main' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
    });
    const response = await worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'YW55Y29udGVudA=='
    }, {});
    return { response, requests };
  }

  test('pull_request labeled: pings the testers and runs no checks', async () => {
    try {
      const { response, requests } = await sendLabeledWebhook();
      assert.strictEqual(await response.text(), 'Success: Pinged testers on #42');
      const post = requests.find(r => r.method === 'POST' && r.url.endsWith('/issues/42/comments'));
      assert.match(post.body.body, /- `target\/x86`: @alice/);
      assert.ok(!requests.some(r => r.url.includes('/check-runs')));
    } finally {
      fetchMock = null;
    }
  });

  test('pull_request labeled: bot labels and closed pull requests cost no API call', async () => {
    try {
      for (const opts of [{ sender: { login: 'openwrt-bot[bot]', type: 'Bot' } }, { state: 'closed' }]) {
        const { response, requests } = await sendLabeledWebhook(opts);
        assert.strictEqual(await response.text(), 'Ignored pull request label');
        assert.strictEqual(requests.length, 0);
      }
    } finally {
      fetchMock = null;
    }
  });

  // --- ISSUES EVENT (issue labeller) ---
  async function sendIssuesWebhook(action, issue, { changes = null, labellerYml = null, formalities = '{"enable_issue_labeller": true}', env = {}, commentListing = null } = {}) {
    const requests = [];
    fetchMock = async (url, options) => {
      requests.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, (owner, name, ref, path) => {
          if (path === '.github/formalities.json') return formalities;
          if (path === '.github/issue-labeller.yml') return labellerYml;
          return null;
        });
      }
      if (url.includes('/comments') && (!options || options.method === 'GET')) {
        if (commentListing) return commentListing();
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const payload = JSON.stringify({
      action,
      issue,
      ...(changes ? { changes } : {}),
      installation: { id: 456 },
      repository: { full_name: 'test/repo', default_branch: 'main' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: { 'x-hub-signature-256': signature, 'x-github-event': 'issues' }
    });
    const response = await worker.fetch(request, {
      WEBHOOK_SECRET: secret,
      APP_ID: '12345',
      PRIVATE_KEY: 'YW55Y29udGVudA==',
      ...env
    }, {});
    return { response, requests };
  }

  test('issues: title-only edit is dropped before any API call', async () => {
    try {
      const { response, requests } = await sendIssuesWebhook('edited',
        { number: 9, body: '### Release\n\n24.10.0', labels: [{ name: 'to-triage' }] },
        { changes: { title: { from: 'old title' } } }
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(await response.text(), 'Issue edit did not change the body');
      assert.strictEqual(requests.length, 0);
    } finally {
      fetchMock = null;
    }
  });

  test('issues: fetches both config files in one GraphQL query and labels the issue', async () => {
    try {
      const { response, requests } = await sendIssuesWebhook('opened',
        { number: 9, body: '### Release\n\n24.10-SNAPSHOT', labels: [{ name: 'to-triage' }], author_association: 'NONE' }
      );
      assert.strictEqual(response.status, 200);
      assert.match(await response.text(), /Processed issue labeller/);

      // Both config files travel in a single batched GraphQL query...
      const batchCalls = requests.filter(r => r.url.includes('/graphql') && r.body?.query?.includes('object('));
      assert.strictEqual(batchCalls.length, 1);
      // ...and no REST /contents/ lookup happens for either of them.
      assert.ok(!requests.some(r => r.url.includes('/contents/')));

      const labelPost = requests.find(r => r.method === 'POST' && r.url.endsWith('/issues/9/labels'));
      assert.deepStrictEqual(labelPost.body.labels, ['release/24.10']);
    } finally {
      fetchMock = null;
    }
  });

  test('issues: a config that does not parse fails the delivery instead of reading as disabled', async () => {
    try {
      const { response, requests } = await sendIssuesWebhook('opened',
        { number: 9, body: '### Release\n\n24.10-SNAPSHOT', labels: [{ name: 'to-triage' }], author_association: 'NONE' },
        { formalities: '{"enable_issue_labeller": true,}' }
      );
      assert.strictEqual(response.status, 500);
      assert.ok(!requests.some(r => r.url.includes('/issues/9/')));
    } finally {
      fetchMock = null;
    }
  });

  test('issues: label listing is skipped when there is nothing to add', async () => {
    try {
      // No trigger label, no invalid label, no _require_form: the labeller
      // returns an empty verdict and the repository label listing is never
      // fetched.
      const { response, requests } = await sendIssuesWebhook('opened',
        { number: 9, body: '### Release\n\n24.10-SNAPSHOT', labels: [], author_association: 'NONE' }
      );
      assert.strictEqual(response.status, 200);
      const labelListings = requests.filter(r => r.url.includes('/graphql') && r.body?.query?.includes('labels(first:'));
      assert.strictEqual(labelListings.length, 0);
      assert.ok(!requests.some(r => r.method === 'POST' && r.url.endsWith('/issues/9/labels')));
    } finally {
      fetchMock = null;
    }
  });

  test('issues: a budget down to its reserve still labels the issue instead of failing the delivery', async () => {
    try {
      // The config query and the label listing leave only the reserve, which
      // belongs to the writes: the comment scan is skipped and the labelling
      // writes go out. Charging a scan page twice spends that reserve, and a
      // declined write answers the delivery with a 502 GitHub re-sends.
      const { response, requests } = await sendIssuesWebhook('opened',
        {
          number: 9,
          body: '### OpenWrt target\n\nmediatek',
          labels: [{ name: 'to-triage' }],
          author_association: 'NONE'
        },
        {
          labellerYml: 'target/ramips:\n  - field: target\n    format: "^ramips$"\n',
          env: { SUBREQUEST_BUDGET_LIMIT: '3', SUBREQUEST_RESERVE_HEADROOM: '1' }
        }
      );

      assert.strictEqual(response.status, 200);
      assert.ok(!requests.some(r => r.url.includes('/comments')));
      const labelPost = requests.find(r => r.method === 'POST' && r.url.endsWith('/issues/9/labels'));
      assert.deepStrictEqual(labelPost.body.labels, ['invalid']);
      assert.ok(requests.some(r => r.method === 'DELETE' && r.url.endsWith('/issues/9/labels/to-triage')));
    } finally {
      fetchMock = null;
    }
  });

  test('issues: a comment page the run could not read must not earn a second bot comment', async () => {
    try {
      // A thread this run never finished reading may already hold the bot's
      // comment on a page it never saw, and a second one never goes away.
      const flagged = {
        number: 9,
        body: '### OpenWrt target\n\nmediatek',
        labels: [{ name: 'to-triage' }],
        author_association: 'NONE'
      };
      const opts = { labellerYml: 'target/ramips:\n  - field: target\n    format: "^ramips$"\n' };

      // The budget comes out of the run itself rather than a guessed number:
      // every request before the scan is charged once, so the index of the
      // first listing is what the scan starts from.
      const probe = await sendIssuesWebhook('opened', flagged, opts);
      const beforeScan = probe.requests.findIndex(r => r.method === 'GET' && r.url.includes('/comments?'));
      assert.ok(beforeScan > 0, 'the scan has to run for this test to mean anything');
      assert.ok(probe.requests.some(r => r.method === 'POST' && r.url.endsWith('/issues/9/comments')),
        'the verdict has a comment to post once the thread reads clean');

      const reserve = 1;
      // One 500, then a clean empty listing: whether the retry goes out at all
      // is the budget's decision, and `spare` is the room left for it.
      const run = async (spare) => {
        let listings = 0;
        const { response, requests } = await sendIssuesWebhook('opened', flagged, {
          ...opts,
          commentListing: () => (++listings === 1
            ? new Response('upstream failure', { status: 500 })
            : new Response(JSON.stringify([]), { status: 200 })),
          env: {
            SUBREQUEST_BUDGET_LIMIT: String(reserve + beforeScan + spare),
            SUBREQUEST_RESERVE_HEADROOM: String(reserve)
          }
        });
        return { response, requests, listings };
      };

      const declined = await run(1);
      assert.strictEqual(declined.listings, 1, 'room for page 1 only: the retry must not be made');
      assert.strictEqual(declined.response.status, 200);
      assert.ok(!declined.requests.some(r => r.method === 'POST' && r.url.endsWith('/issues/9/comments')),
        'a thread the run never read must not get a comment beside the one it may already carry');
      // The reserve exists for these, so an unread thread still costs no labels.
      assert.ok(declined.requests.some(r => r.method === 'DELETE' && r.url.endsWith('/issues/9/labels/to-triage')));
      assert.deepStrictEqual(
        declined.requests.find(r => r.method === 'POST' && r.url.endsWith('/issues/9/labels')).body.labels,
        ['invalid']
      );

      // One request more and the retry fits, reads the thread and the comment
      // goes out. The pair also pins the accounting: page 1 charged twice
      // would decline this retry too, charged not at all would have let the
      // declined one through.
      const allowed = await run(2);
      assert.strictEqual(allowed.listings, 2, 'the retry fits above the reserve');
      assert.ok(allowed.requests.some(r => r.method === 'POST' && r.url.endsWith('/issues/9/comments')),
        'a scan that did finish reading the thread still posts the first comment');
    } finally {
      fetchMock = null;
    }
  });

  test('truncates check run output text if it exceeds GitHub limits', async () => {
    // Generate a long list of commits with long messages to bloat the output text
    const commitsList = Array.from({ length: 300 }, (_, i) => ({
      sha: `sha${i}`.padEnd(40, 'x'),
      html_url: `https://github.com/commit/sha${i}`,
      commit: {
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' },
        message: `mypkg: ` + 'a'.repeat(250) + ` ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
      }
    }));

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr: long output test',
        body: 'Large PR test',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commitsList), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        return new Response('', { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      
      const commitCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / Git & Commits');
      assert.ok(commitCheck);
      const byteLength = new TextEncoder().encode(commitCheck.output.text).length;
      assert.ok(byteLength <= 65000);
      assert.ok(commitCheck.output.text.includes('[Output truncated due to GitHub character limit]'));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('does not append truncation marker when check run output stays below limit', async () => {
    const commitsList = Array.from({ length: 20 }, (_, i) => ({
      sha: `sha${i}`.padEnd(40, 'x'),
      html_url: `https://github.com/commit/sha${i}`,
      commit: {
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' },
        message: `mypkg: short message ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
      }
    }));

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr: non-truncated output',
        body: 'Small PR test',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commitsList), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        return new Response('', { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      const commitCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / Git & Commits');
      assert.ok(commitCheck);
      const byteLength = new TextEncoder().encode(commitCheck.output.text).length;
      assert.ok(byteLength < 65000);
      assert.ok(!commitCheck.output.text.includes('[Output truncated due to GitHub character limit]'));
    } finally {
      fetchMock = null;
    }
  });

  test('caps truncated check run output at exactly 65000 characters', async () => {
    const commitsList = Array.from({ length: 350 }, (_, i) => ({
      sha: `sha${i}`.padEnd(40, 'x'),
      html_url: `https://github.com/commit/sha${i}`,
      commit: {
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' },
        message: `mypkg: ` + 'b'.repeat(260) + ` ${i}\n\nSigned-off-by: John Doe <john@doe.com>`
      }
    }));

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'test pr: exact truncation cap',
        body: 'Large PR test',
        commits: 350,
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body: payload,
      headers: {
        'x-hub-signature-256': signature,
        'x-github-event': 'pull_request'
      }
    });

    let checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commitsList), { status: 200 });
      }
      if (url.includes('/repos/test/repo/commits/')) {
        throw new Error(`Unexpected per-commit patch fetch in PR-wide mode: ${url}`);
      }
      if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        return new Response('', { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      const commitCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / Git & Commits');
      assert.ok(commitCheck);
      const byteLength = new TextEncoder().encode(commitCheck.output.text).length;
      assert.strictEqual(byteLength, 65000);
      assert.ok(commitCheck.output.text.includes('[Output truncated due to GitHub character limit]'));
    } finally {
      fetchMock = null;
    }
  });

  test('githubApiCall: does not log 404 error for GET requests to /contents/', async () => {
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => {
      loggedError = msg;
    };

    try {
      fetchMock = (url, options) => {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/cros-vboot/Makefile?ref=abc', 'token', 'GET');
      assert.strictEqual(res.code, 404);
      assert.strictEqual(loggedError, null);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: does not log 404/422 error for GET requests to /commits/ when silent: true', async () => {
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => {
      loggedError = msg;
    };

    try {
      for (const status of [404, 422]) {
        loggedError = null;
        fetchMock = (url, options) => {
          return new Response(JSON.stringify({ message: "No commit found for SHA" }), { status });
        };

        const res = await githubApiCall('https://api.github.com/repos/forkuser/packages/commits/abcdef1', 'token', 'GET', null, 'application/vnd.github.patch', { silent: true });
        assert.strictEqual(res.code, status);
        assert.strictEqual(loggedError, null);
      }
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: logs 422 error for GET requests to /commits/ without silent option', async () => {
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => {
      loggedError = msg;
    };

    try {
      fetchMock = (url, options) => {
        return new Response(JSON.stringify({ message: "No commit found for SHA" }), { status: 422 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/commits/abcdef1', 'token', 'GET', null, 'application/vnd.github.patch');
      assert.strictEqual(res.code, 422);
      assert.ok(loggedError);
      assert.match(loggedError, /HTTP 422/);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: logs 404 error for GET requests to other endpoints', async () => {
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => {
      loggedError = msg;
    };

    try {
      fetchMock = (url, options) => {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/issues/1', 'token', 'GET');
      assert.strictEqual(res.code, 404);
      assert.match(loggedError, /GitHub API call failed: GET https:\/\/api.github.com\/repos\/openwrt\/packages\/issues\/1 -> HTTP 404:/);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: logs 404 error for POST requests to /contents/', async () => {
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => {
      loggedError = msg;
    };

    try {
      fetchMock = (url, options) => {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/cros-vboot/Makefile', 'token', 'POST', { message: 'test' });
      assert.strictEqual(res.code, 404);
      assert.match(loggedError, /GitHub API call failed: POST https:\/\/api.github.com\/repos\/openwrt\/packages\/contents\/utils\/cros-vboot\/Makefile -> HTTP 404:/);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: retries on 5xx status codes for GET requests and succeeds', async () => {
    let callCount = 0;
    try {
      fetchMock = (url, options) => {
        callCount++;
        if (callCount === 1) {
          return new Response('Gateway Error', { status: 502 });
        }
        return new Response(JSON.stringify({ content: "ok" }), { status: 200 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/foo', 'token', 'GET');
      assert.strictEqual(res.code, 200);
      assert.strictEqual(callCount, 2);
      assert.strictEqual(res.raw, '{"content":"ok"}');
    } finally {
      fetchMock = null;
    }
  });

  test('githubApiCall: retries on 5xx status codes for GET requests and fails after max attempts', async () => {
    let callCount = 0;
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => { loggedError = msg; };

    try {
      fetchMock = (url, options) => {
        callCount++;
        return new Response('Gateway Error', { status: 502 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/foo', 'token', 'GET');
      assert.strictEqual(res.code, 502);
      assert.strictEqual(callCount, 3);
      assert.match(loggedError, /GitHub API call failed: GET https:\/\/api.github.com\/repos\/openwrt\/packages\/contents\/utils\/foo -> HTTP 502:/);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: retries on 5xx status codes for POST requests', async () => {
    let callCount = 0;
    let loggedError = null;
    const originalConsoleError = console.error;
    console.error = (msg) => { loggedError = msg; };

    try {
      fetchMock = (url, options) => {
        callCount++;
        return new Response('Gateway Error', { status: 502 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/foo', 'token', 'POST', { data: 'test' });
      assert.strictEqual(res.code, 502);
      assert.strictEqual(callCount, 3);
      assert.match(loggedError, /GitHub API call failed: POST https:\/\/api.github.com\/repos\/openwrt\/packages\/contents\/utils\/foo -> HTTP 502:/);
    } finally {
      console.error = originalConsoleError;
      fetchMock = null;
    }
  });

  test('githubApiCall: retries on network error for GET requests', async () => {
    let callCount = 0;
    try {
      fetchMock = (url, options) => {
        callCount++;
        if (callCount === 1) {
          throw new Error('Connection failed');
        }
        return new Response('{"content":"ok"}', { status: 200 });
      };

      const res = await githubApiCall('https://api.github.com/repos/openwrt/packages/contents/utils/foo', 'token', 'GET');
      assert.strictEqual(res.code, 200);
      assert.strictEqual(callCount, 2);
    } finally {
      fetchMock = null;
    }
  });

  test('includes or excludes force push TIP based on CONFIG.show_force_push_tip', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const runTestWithConfig = async (config) => {
      let postedComments = [];
      fetchMock = async (url, options) => {
        if (url.includes('/access_tokens')) {
          return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
        }
        if (url.includes('/formalities.json')) {
          return new Response(JSON.stringify({
            check_branch: false,
            enable_comments: true,
            require_linked_github_account: false,
            require_body: false,
            ...config
          }), { status: 200 });
        }
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        if (url.includes('/pulls/123/commits')) {
          return new Response(JSON.stringify([
            {
              sha: 'sha123',
              html_url: 'https://github.com/test/repo/commit/sha123',
              commit: {
                message: 'INVALID COMMIT MESSAGE',
                author: { name: 'John Doe', email: 'john@doe.com' },
                committer: { name: 'John Doe', email: 'john@doe.com' }
              }
            }
          ]), { status: 200 });
        }
        if (url.includes('/commits/sha123')) {
          return new Response(JSON.stringify({
            parents: [{ sha: 'parent-sha' }],
            commit: {
              message: 'INVALID COMMIT MESSAGE',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }), { status: 200 });
        }
        if (url.endsWith('/pulls/123') && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response('Mock patch', { status: 200 });
        }
        if (url.includes('/issues/123/comments')) {
          if (options && (options.method === 'POST' || options.method === 'PATCH')) {
            postedComments.push(JSON.parse(options.body).body);
          }
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      };

      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      return postedComments;
    };

    try {
      // 1. With show_force_push_tip enabled (default behavior)
      const commentsWithTip = await runTestWithConfig({ show_force_push_tip: true });
      assert.ok(commentsWithTip.length > 0);
      assert.ok(commentsWithTip[0].includes('git push --force-with-lease --force-if-includes'));

      // 2. With show_force_push_tip disabled
      const commentsWithoutTip = await runTestWithConfig({ show_force_push_tip: false });
      assert.ok(commentsWithoutTip.length > 0);
      assert.ok(!commentsWithoutTip[0].includes('git push --force-with-lease'));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('caches file content requests during handler execution to minimize subrequests', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    // Two files under two different packages, so that both files' Makefile
    // lookups (and separately their two content lookups) genuinely land in
    // the same batching window and combine into far fewer GraphQL requests
    // than one HTTP call per file — this is the whole point of the
    // batching loader in fetchFileContentCached.
    const expressionRequestCounts = {}; // "ref:path" -> times requested across all /graphql calls
    let graphqlCallCount = 0;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: true,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: true
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg, otherpkg: update configs\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.includes('/commits/sha123')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response(
            'diff --git a/net/mypkg/files/etc/config/mypkg b/net/mypkg/files/etc/config/mypkg\n' +
            '--- a/net/mypkg/files/etc/config/mypkg\n' +
            '+++ b/net/mypkg/files/etc/config/mypkg\n' +
            '+config mypkg global\n' +
            '+option enabled 1\n' +
            'diff --git a/net/otherpkg/files/etc/config/otherpkg b/net/otherpkg/files/etc/config/otherpkg\n' +
            '--- a/net/otherpkg/files/etc/config/otherpkg\n' +
            '+++ b/net/otherpkg/files/etc/config/otherpkg\n' +
            '+config otherpkg global\n' +
            '+option enabled 1\n',
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: 'mypkg, otherpkg: update configs\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }), { status: 200 });
      }
      if (url.includes('/graphql')) {
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        graphqlCallCount++;
        const { groups } = parseGraphqlRequest(options);
        for (const group of groups) {
          for (const probe of group.probes) {
            const key = `${probe.ref}:${probe.path}`;
            expressionRequestCounts[key] = (expressionRequestCounts[key] || 0) + 1;
          }
        }
        return graphqlResponse(groups, (owner, name, ref, path) => {
          if (path === 'net/mypkg/Makefile') return 'PKG_NAME:=mypkg\ndefine Package/mypkg/conffiles\n/etc/config/mypkg\nendef\n';
          if (path === 'net/mypkg/files/etc/config/mypkg') return 'config mypkg global\noption enabled 1\n';
          if (path === 'net/otherpkg/Makefile') return 'PKG_NAME:=otherpkg\n';
          if (path === 'net/otherpkg/files/etc/config/otherpkg') return 'config otherpkg global\noption enabled 1\n';
          return null;
        });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // Each distinct (ref, path) pair is requested at most once, even
      // though both files' Makefile lookups target the same ref.
      for (const [key, count] of Object.entries(expressionRequestCounts)) {
        assert.strictEqual(count, 1, `expected '${key}' to be requested exactly once, saw ${count}`);
      }
      assert.ok(expressionRequestCounts['sha123:net/mypkg/Makefile'] >= 1);
      assert.ok(expressionRequestCounts['sha123:net/otherpkg/Makefile'] >= 1);
      assert.ok(expressionRequestCounts['sha123:net/mypkg/files/etc/config/mypkg'] >= 1);
      assert.ok(expressionRequestCounts['sha123:net/otherpkg/files/etc/config/otherpkg'] >= 1);

      // Four distinct file lookups across two packages should combine into
      // far fewer than 4 GraphQL calls (one REST call per file would have
      // been the pre-batching baseline).
      assert.ok(graphqlCallCount < 4, `expected file content lookups to batch, but saw ${graphqlCallCount} separate GraphQL calls`);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('falls back to PR-wide patch when individual commit patch fetch returns 404', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: {
          ref: 'feature',
          sha: 'headsha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    let baseRepoCommitFetchCount = 0;
    let headRepoCommitFetchCount = 0;
    let prWidePatchFetchCount = 0;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        baseRepoCommitFetchCount++;
        return new Response('Not Found', { status: 404 });
      }
      if (url.match(/\/repos\/forked\/repo\/commits\/sha123/)) {
        headRepoCommitFetchCount++;
        return new Response('Not Found', { status: 404 });
      }
      if (url.match(/\/repos\/test\/repo\/pulls\/123/) && options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
        prWidePatchFetchCount++;
        return new Response(
          'diff --git a/package/utils/bash/Makefile b/package/utils/bash/Makefile\n' +
          '--- a/package/utils/bash/Makefile\n' +
          '+++ b/package/utils/bash/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/contents/package/utils/bash/Makefile')) {
        return new Response(
          'PKG_NAME:=bash\n' +
          'PKG_VERSION:=2.0\n' +
          'PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      assert.strictEqual(baseRepoCommitFetchCount, 1);
      assert.strictEqual(headRepoCommitFetchCount, 1);
      assert.strictEqual(prWidePatchFetchCount, 1);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('fetchFileContentCached: probes base and fork repo together in one GraphQL call when a ref is unresolved, and uses the fork content when base has none', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha456' },
        head: {
          ref: 'feature',
          sha: 'headsha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    // 'headsha123' (the PR head sha, distinct from the commit sha below)
    // is not known-resolvable ahead of time, so each lookup at this ref
    // proactively probes base AND fork together in a single GraphQL call.
    let graphqlCallCount = 0;
    const callsByRef = {}; // ref -> array of { hasBaseGroup, hasForkGroup }

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: true
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/package/utils/bash/Makefile b/package/utils/bash/Makefile\n' +
          '--- a/package/utils/bash/Makefile\n' +
          '+++ b/package/utils/bash/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/graphql')) {
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        graphqlCallCount++;
        const { groups } = parseGraphqlRequest(options);
        const hasBaseGroup = groups.some(g => g.owner === 'test' && g.name === 'repo');
        const hasForkGroup = groups.some(g => g.owner === 'forked' && g.name === 'repo');
        // A single call probes base+fork together for the same ref, so
        // count distinct refs touched by this call once each (not once per
        // probe) when tallying "how many calls touched this ref".
        const refsInThisCall = new Set();
        for (const group of groups) {
          for (const probe of group.probes) {
            refsInThisCall.add(probe.ref);
          }
        }
        for (const ref of refsInThisCall) {
          if (!callsByRef[ref]) callsByRef[ref] = [];
          callsByRef[ref].push({ hasBaseGroup, hasForkGroup });
        }
        // Base repo has no content at either unresolved ref; the fork does.
        return graphqlResponse(groups, (owner, name) => {
          if (owner === 'test' && name === 'repo') return null;
          return 'PKG_NAME:=bash\nPKG_VERSION:=2.0\nPKG_RELEASE:=1\n';
        });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // The head and base Makefile lookups go out together in one GraphQL
      // call. For the unresolved ref ('headsha123'), base and fork are probed
      // together in that single call.
      assert.strictEqual(graphqlCallCount, 1);
      assert.strictEqual(Object.keys(callsByRef).length, 2);
      assert.strictEqual(callsByRef['headsha123'].length, 1);
      assert.strictEqual(callsByRef['headsha123'][0].hasBaseGroup, true);
      assert.strictEqual(callsByRef['headsha123'][0].hasForkGroup, true);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('fetchFileContentCached: skips fork fallback for 404 when the base repo already resolved the ref', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha456' },
        head: {
          ref: 'feature',
          sha: 'sha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    // Both the head sha ('sha123', resolved via the 200 commit-patch fetch
    // below) and the base sha ('basesha456', pre-seeded as base-resolvable
    // because it's the PR's base branch tip) are already known-resolvable
    // before any file content lookup happens, so every GraphQL call for
    // this PR should probe the base repo only — never the fork.
    let graphqlCallCount = 0;
    let sawForkGroup = false;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      // The base repo resolves the commit SHA, marking the ref as base-resolvable
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/package/utils/bash/Makefile b/package/utils/bash/Makefile\n' +
          '--- a/package/utils/bash/Makefile\n' +
          '+++ b/package/utils/bash/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/graphql')) {
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        graphqlCallCount++;
        const { groups } = parseGraphqlRequest(options);
        if (groups.some(g => g.owner === 'forked' && g.name === 'repo')) {
          sawForkGroup = true;
        }
        // Base repo has nothing at this path for either ref (e.g. package dropped).
        return graphqlResponse(groups, () => null);
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      // The Makefile lookup resolves to null under the base repo, but since
      // the base repo already resolved both refs, that's authoritative and
      // the fork must never be queried at all.
      assert.ok(graphqlCallCount >= 1);
      assert.strictEqual(sawForkGroup, false);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('fetchFileContentCached: goes straight to the fork once the ref is known to be fork-only', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha456' },
        head: {
          ref: 'feature',
          sha: 'sha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    // groupsByRef[ref] records, for every GraphQL call that touched that
    // ref, which repos (base 'test/repo', fork 'forked/repo') were probed.
    const groupsByRef = {};

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      const commitPatch =
        'diff --git a/package/utils/bash/Makefile b/package/utils/bash/Makefile\n' +
        '--- a/package/utils/bash/Makefile\n' +
        '+++ b/package/utils/bash/Makefile\n' +
        '+PKG_VERSION:=2.0\n' +
        '+PKG_RELEASE:=1\n';
      // The base repo cannot resolve the commit SHA (force-pushed fork commit)
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(JSON.stringify({ message: 'No commit found for SHA: sha123' }), { status: 422 });
      }
      if (url.match(/\/repos\/forked\/repo\/commits\/sha123/)) {
        return new Response(commitPatch, { status: 200 });
      }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        for (const group of groups) {
          for (const probe of group.probes) {
            if (!groupsByRef[probe.ref]) groupsByRef[probe.ref] = new Set();
            groupsByRef[probe.ref].add(`${group.owner}/${group.name}`);
          }
        }
        return graphqlResponse(groups, (owner) => owner === 'forked' ? 'PKG_NAME:=bash\nPKG_VERSION:=2.0\nPKG_RELEASE:=1\n' : null);
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      // The commit SHA only resolved under the fork, so content lookups at
      // that ref must go straight to the fork — the base repo is never
      // probed for it at all.
      assert.deepStrictEqual(groupsByRef['sha123'], new Set(['forked/repo']));
      // The base branch tip is pre-marked as base-resolvable, so lookups at
      // that ref must never include the fork.
      assert.deepStrictEqual(groupsByRef['basesha456'], new Set(['test/repo']));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('subrequest budget guard: still posts check-runs and a PR comment (with a friendly warning) when the file-content budget is exhausted', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    let graphqlCallCount = 0;
    let commentBody = null;
    const checkRunsPosted = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: true,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: true
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update config\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.includes('/commits/sha123')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response(
            'diff --git a/net/mypkg/files/etc/config/mypkg b/net/mypkg/files/etc/config/mypkg\n' +
            '--- a/net/mypkg/files/etc/config/mypkg\n' +
            '+++ b/net/mypkg/files/etc/config/mypkg\n' +
            '+config mypkg global\n' +
            '+option enabled 1\n',
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: 'mypkg: update config\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }), { status: 200 });
      }
      // The budget is forced to zero below, so this must never be hit.
      if (url.includes('/graphql')) {
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        graphqlCallCount++;
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      if (url.includes('/issues/123/comments')) {
        if (options && options.method === 'POST') {
          commentBody = JSON.parse(options.body).body;
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        if (options && options.method === 'POST') {
          checkRunsPosted.push(JSON.parse(options.body));
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA==',
        // Force the file-content budget headroom to be exhausted before any lookup,
        // so every optional deep-validation fetch must be skipped rather
        // than attempted while preserving the reserve for closing status writes.
        SUBREQUEST_BUDGET_LIMIT: '15',
        SUBREQUEST_RESERVE_HEADROOM: '15'
      }, {});

      assert.strictEqual(response.status, 200);
      // No GraphQL call was even attempted once the budget was exhausted.
      assert.strictEqual(graphqlCallCount, 0);

      // The terminal writes still happened despite the exhausted budget —
      // this is the core fix: a PR too large to fully audit still gets a
      // clear status instead of no response at all.
      assert.strictEqual(checkRunsPosted.length, 3);
      const makefileCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / OpenWrt Makefiles');
      assert.ok(makefileCheck);
      // Content simply being unavailable must not be reported as a false
      // validation failure - but it must not be reported as a pass either,
      // because the files were never looked at. 'neutral' is the honest
      // answer and does not block the pull request.
      assert.strictEqual(makefileCheck.conclusion, 'neutral');
      assert.match(makefileCheck.output.title, /Partially checked/);
      assert.match(makefileCheck.output.summary, /could not be inspected/);
      const patchesCheck = checkRunsPosted.find(cr => cr.name === 'FormalityCheck / Code Patches');
      assert.strictEqual(patchesCheck.conclusion, 'neutral');

      // The 15 reserved subrequests ensure the live PR state is verified,
      // comments are synchronized, and the budget warning is visible to contributors.
      assert.ok(commentBody);
      assert.ok(commentBody.includes('Deep file-content validation skipped'));
      assert.ok(commentBody.includes('file lookup(s)'));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('subrequest budget guard: does not warn or skip anything when the budget is not exhausted', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'feature', sha: 'headsha123' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    let graphqlCallCount = 0;
    let commentBody = null;

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: true,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: true
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update config\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.includes('/commits/sha123')) {
        if (options && options.headers && options.headers.Accept === 'application/vnd.github.patch') {
          return new Response(
            'diff --git a/net/mypkg/files/etc/config/mypkg b/net/mypkg/files/etc/config/mypkg\n' +
            '--- a/net/mypkg/files/etc/config/mypkg\n' +
            '+++ b/net/mypkg/files/etc/config/mypkg\n' +
            '+config mypkg global\n' +
            '+option enabled 1\n',
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({
          parents: [{ sha: 'parent-sha' }],
          commit: {
            message: 'mypkg: update config\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }), { status: 200 });
      }
      if (url.includes('/graphql')) {
        { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
        graphqlCallCount++;
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, (owner, name, ref, path) => {
          if (path === 'net/mypkg/Makefile') return 'PKG_NAME:=mypkg\n';
          if (path === 'net/mypkg/files/etc/config/mypkg') return 'config mypkg global\noption enabled 1\n';
          return null;
        });
      }
      if (url.includes('/issues/123/comments')) {
        if (options && options.method === 'POST') {
          commentBody = JSON.parse(options.body).body;
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      // The lookups actually happened this time (default budget is ample).
      assert.ok(graphqlCallCount >= 1);
      // Whether or not this fixture's PR comment fires for unrelated
      // business-logic reasons (e.g. a package-release-bump finding), it
      // must never carry the budget-skip warning when the budget wasn't
      // actually exhausted.
      if (commentBody) {
        assert.ok(!commentBody.includes('Deep file-content validation skipped'));
      }
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('labeler.yml integration: applies matching labels from .github/labeler.yml', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: {
          ref: 'feature',
          sha: 'headsha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const apiCalls = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      apiCalls.push({ url, method, body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          enable_labeler_yml: true
        }), { status: 200 });
      }
      if (url.includes('/labeler.yml')) {
        const labelerYaml = `
"target/airoha":
- changed-files:
  - any-glob-to-any-file:
    - "target/linux/airoha/**"
"target/at91":
- changed-files:
  - any-glob-to-any-file:
    - "target/linux/at91/**"
`;
        return new Response(labelerYaml, { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/target/linux/airoha/Makefile b/target/linux/airoha/Makefile\n' +
          '--- a/target/linux/airoha/Makefile\n' +
          '+++ b/target/linux/airoha/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // Verify labels added
      const labelPostCalls = apiCalls.filter(c => c.url.includes('/issues/123/labels') && c.method === 'POST');
      assert.ok(labelPostCalls.some(c => c.body?.labels?.includes('target/airoha')));
      assert.ok(!labelPostCalls.some(c => c.body?.labels?.includes('target/at91')));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  async function labelsPostedForAddedMakefile(makefilePath) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'add a Makefile',
        body: 'Adds a Makefile',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const apiCalls = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      apiCalls.push({ url, method, body: options?.body ? JSON.parse(options.body) : null });
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, ['add package']); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123',
          html_url: 'https://github.com/test/repo/commit/sha123',
          commit: {
            message: 'foo: add Makefile\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          `diff --git a/${makefilePath} b/${makefilePath}\n` +
          'new file mode 100644\n' +
          '--- /dev/null\n' +
          `+++ b/${makefilePath}\n` +
          '@@ -0,0 +1,2 @@\n' +
          '+include $(TOPDIR)/rules.mk\n' +
          '+# placeholder\n',
          { status: 200 }
        );
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});
      assert.strictEqual(response.status, 200);
      return apiCalls
        .filter(c => c.url.includes('/issues/123/labels') && c.method === 'POST')
        .flatMap(c => c.body?.labels || []);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  test('a new package Makefile earns the "add package" label', async () => {
    const labels = await labelsPostedForAddedMakefile('package/utils/newpkg/Makefile');
    assert.ok(labels.includes('add package'), `labels posted: ${JSON.stringify(labels)}`);
  });

  test('a new target Makefile is build infrastructure, not a package', async () => {
    const labels = await labelsPostedForAddedMakefile('target/linux/newtarget/Makefile');
    assert.ok(!labels.includes('add package'), `labels posted: ${JSON.stringify(labels)}`);
  });

  const SPLIT_SHA_1 = '1111111111111111111111111111111111111111';
  const SPLIT_SHA_2 = '2222222222222222222222222222222222222222';
  const SPLIT_SHA_3 = '3333333333333333333333333333333333333333';

  function envelopePatch(sha, index, total, subject, file) {
    return `From ${sha} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Tue, 7 Jul 2026 20:09:55 +0300
Subject: [PATCH ${index}/${total}] ${subject}

Signed-off-by: John Doe <john@doe.com>
---
 ${file} | 1 +
 1 file changed, 1 insertion(+)

diff --git a/${file} b/${file}
--- a/${file}
+++ b/${file}
@@ -1,3 +1,4 @@
 PKG_NAME:=mypkg
+PKG_RELEASE:=2
 PKG_LICENSE:=MIT
--
2.45.0

`;
  }

  // Drives one pull_request webhook through the worker and reports which
  // patch requests it made and what it posted as check-runs.
  async function runPatchScenario({ commits, prPatchResponse, perCommitPatches = {}, envOverrides = {}, payloadCommits = undefined }) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        commits: payloadCommits,
        title: 'mypkg: bump release',
        body: 'Bump release',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: commits[commits.length - 1].sha },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const prPatchFetches = [];
    const perCommitFetches = [];
    const checkRunsPosted = [];
    const order = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      if (url.includes('/graphql') && options?.body && JSON.parse(options.body).query.includes('labels(first:')) order.push('setup');
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        return graphqlResponse(groups, () => null);
      }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commits), { status: 200 });
      }
      if (url.endsWith('/pulls/123') && options?.headers?.Accept === 'application/vnd.github.patch') {
        prPatchFetches.push(url);
        order.push('patch');
        return prPatchResponse();
      }
      const commitMatch = url.match(/\/repos\/test\/repo\/commits\/([0-9a-f]{40})$/);
      if (commitMatch) {
        perCommitFetches.push(commitMatch[1]);
        const body = perCommitPatches[commitMatch[1]];
        if (body === undefined) {
          throw new Error(`Unexpected per-commit patch fetch: ${url}`);
        }
        return new Response(body, { status: 200 });
      }
      if (url.includes('/check-runs') && method === 'POST') {
        checkRunsPosted.push(JSON.parse(options.body));
        return new Response(JSON.stringify({}), { status: 201 });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA==',
        ...envOverrides
      }, {});
      assert.strictEqual(response.status, 200, await response.text());
      return { prPatchFetches, perCommitFetches, checkRunsPosted, order };
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  function splitCommit(sha, subject, parents = 1, extra = {}) {
    return {
      ...extra,
      sha,
      html_url: `https://github.com/test/repo/commit/${sha}`,
      parents: Array.from({ length: parents }, (_, i) => ({ sha: `parent${i}` })),
      commit: {
        message: `${subject}\n\nSigned-off-by: John Doe <john@doe.com>`,
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' }
      }
    };
  }

  test('fetches the pull request patch once and splits it per commit', async () => {
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: second')];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 2, 'mypkg: first', 'utils/mypkg/Makefile') +
      envelopePatch(SPLIT_SHA_2, 2, 2, 'mypkg: second', 'utils/mypkg/Makefile');

    const { prPatchFetches, perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response(prPatch, { status: 200 })
    });

    assert.strictEqual(prPatchFetches.length, 1, 'exactly one PR-wide patch request');
    assert.deepStrictEqual(perCommitFetches, [], 'no per-commit patch requests');
    const makefileRun = checkRunsPosted.find(r => r.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.ok(makefileRun, 'Makefile check-run posted');
    assert.ok(makefileRun.output.text.includes(`[${SPLIT_SHA_1.slice(0, 7)}]`), 'first commit audited on its own');
    assert.ok(makefileRun.output.text.includes(`[${SPLIT_SHA_2.slice(0, 7)}]`), 'second commit audited on its own');
  });

  test('fetches only the commits the pull request patch does not carry, and never a merge commit', async () => {
    // git leaves merge commits out of the PR patch. What GitHub would serve
    // for one is the whole merged-in branch, so it is not fetched at all; a
    // regular commit the patch lacks (pushed while the run was in flight)
    // still gets its own request.
    const commits = [
      splitCommit(SPLIT_SHA_1, 'mypkg: first'),
      splitCommit(SPLIT_SHA_2, "Merge branch 'main' into feature", 2),
      splitCommit(SPLIT_SHA_3, 'mypkg: third')
    ];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 1, 'mypkg: first', 'utils/mypkg/Makefile');

    const { prPatchFetches, perCommitFetches } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response(prPatch, { status: 200 }),
      perCommitPatches: { [SPLIT_SHA_3]: envelopePatch(SPLIT_SHA_3, 1, 1, 'mypkg: third', 'utils/mypkg/Makefile') }
    });

    assert.strictEqual(prPatchFetches.length, 1);
    assert.deepStrictEqual(perCommitFetches, [SPLIT_SHA_3], 'the merge commit is skipped, the missing regular commit fetched');
  });

  test('fetches a commit on its own when its part of the split does not match its file count', async () => {
    // GitHub says the second commit changed one file; the part the split hands
    // it carries two diffs, so the boundaries cannot be trusted for it.
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: second', 1, { changed_files: 1 })];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 2, 'mypkg: first', 'utils/mypkg/Makefile') +
`From ${SPLIT_SHA_2} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Tue, 7 Jul 2026 20:09:55 +0300
Subject: [PATCH 2/2] mypkg: second

Signed-off-by: John Doe <john@doe.com>
---
diff --git a/utils/mypkg/Makefile b/utils/mypkg/Makefile
--- a/utils/mypkg/Makefile
+++ b/utils/mypkg/Makefile
@@ -1,3 +1,4 @@
 PKG_NAME:=mypkg
+PKG_RELEASE:=3
 PKG_LICENSE:=MIT
diff --git a/utils/mypkg/README b/utils/mypkg/README
--- a/utils/mypkg/README
+++ b/utils/mypkg/README
@@ -1 +1 @@
-a
+b
`;
    const { perCommitFetches } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response(prPatch, { status: 200 }),
      perCommitPatches: { [SPLIT_SHA_2]: envelopePatch(SPLIT_SHA_2, 1, 1, 'mypkg: second', 'utils/mypkg/Makefile') }
    });
    assert.deepStrictEqual(perCommitFetches, [SPLIT_SHA_2]);
  });

  test('starts the pull request patch before the setup query when the payload says several commits', async () => {
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: second')];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 2, 'mypkg: first', 'utils/mypkg/Makefile') +
      envelopePatch(SPLIT_SHA_2, 2, 2, 'mypkg: second', 'utils/mypkg/Makefile');
    const { order, prPatchFetches } = await runPatchScenario({
      commits,
      payloadCommits: 2,
      prPatchResponse: () => new Response(prPatch, { status: 200 })
    });
    assert.strictEqual(prPatchFetches.length, 1);
    assert.deepStrictEqual(order.slice(0, 2), ['patch', 'setup'], 'the patch request overlaps the setup query instead of waiting behind it');
  });

  const manyShas = Array.from({ length: 20 }, (_, i) => 'c'.repeat(38) + String(i).padStart(2, '0'));

  test('falls back to one request per commit when GitHub refuses the patch of a large pull request', async () => {
    const commits = manyShas.map((sha, i) => splitCommit(sha, `mypkg: change ${i}`));
    const perCommitPatches = Object.fromEntries(manyShas.map((sha, i) => [sha, envelopePatch(sha, 1, 1, `mypkg: change ${i}`, 'utils/mypkg/Makefile')]));
    const { perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response('Sorry, the diff exceeded the maximum number of lines', { status: 406 }),
      perCommitPatches
    });
    assert.strictEqual(perCommitFetches.length, 20);
    assert.strictEqual(checkRunsPosted.length, 3, 'the run still reports instead of dying');
    assert.strictEqual(checkRunsPosted.find(r => r.name === 'FormalityCheck / OpenWrt Makefiles').conclusion, 'success');
  });

  test('reports neutral when the refused patch cannot be replaced within the request budget', async () => {
    const commits = manyShas.map((sha, i) => splitCommit(sha, `mypkg: change ${i}`));
    const { perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response('Sorry, the diff exceeded the maximum number of lines', { status: 406 }),
      envOverrides: { SUBREQUEST_BUDGET_LIMIT: '20', SUBREQUEST_RESERVE_HEADROOM: '15' }
    });
    assert.deepStrictEqual(perCommitFetches, [], 'twenty fetches would not fit');
    const makefileRun = checkRunsPosted.find(r => r.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.strictEqual(makefileRun.conclusion, 'neutral');
    assert.ok(makefileRun.output.text.includes("did not serve this pull request's patch"), makefileRun.output.text);
    assert.strictEqual(checkRunsPosted.find(r => r.name === 'FormalityCheck / Code Patches').conclusion, 'neutral');
  });

  test('is not fooled by a commit message quoting an upstream mail header', async () => {
    // openwrt/openwrt commit bcd8d530 is a real example: the message quotes the
    // upstream submission, mail envelope and all, and git writes that body out
    // verbatim. Splitting on it would leave the commit with headers and no
    // diff, which every check reports as clean.
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: import upstream fix')];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 2, 'mypkg: first', 'utils/mypkg/Makefile') +
`From ${SPLIT_SHA_2} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Tue, 7 Jul 2026 20:09:55 +0300
Subject: [PATCH 2/2] mypkg: import upstream fix

Taken from the upstream submission:

From 939fb2bc7c770984925de3ad2d94829377488df2 Mon Sep 17 00:00:00 2001
From: Upstream Author <up@stream.tld>
Date: Fri, 27 Apr 2012 14:17:52 -0400
Subject: [PATCH] the upstream change

Signed-off-by: John Doe <john@doe.com>
---
 utils/mypkg/patches/001-fix.patch | 3 +++
 1 file changed, 3 insertions(+)

diff --git a/utils/mypkg/patches/001-fix.patch b/utils/mypkg/patches/001-fix.patch
new file mode 100644
--- /dev/null
+++ b/utils/mypkg/patches/001-fix.patch
@@ -0,0 +1,3 @@
+--- a/src/main.c
++++ b/src/main.c
+ a change with no Git headers above it
--
2.45.0

`;

    const { perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response(prPatch, { status: 200 })
    });

    assert.deepStrictEqual(perCommitFetches, [], 'the quoted header is not a commit of this pull request');
    const patchesRun = checkRunsPosted.find(r => r.name === 'FormalityCheck / Code Patches');
    assert.ok(patchesRun.output.text.includes('mbox separator line'),
      `the second commit's diff must actually be inspected: ${patchesRun.output.text}`);
  });

  test('does not re-split on a quoted header naming an earlier commit of the same pull request', async () => {
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: fix the first')];
    const prPatch = envelopePatch(SPLIT_SHA_1, 1, 2, 'mypkg: first', 'utils/mypkg/Makefile') +
`From ${SPLIT_SHA_2} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Tue, 7 Jul 2026 20:09:55 +0300
Subject: [PATCH 2/2] mypkg: fix the first

Fixes the commit quoted below:

From ${SPLIT_SHA_1} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Subject: [PATCH 1/2] mypkg: first

Signed-off-by: John Doe <john@doe.com>
---
 utils/mypkg/patches/002-fix.patch | 3 +++
 1 file changed, 3 insertions(+)

diff --git a/utils/mypkg/patches/002-fix.patch b/utils/mypkg/patches/002-fix.patch
new file mode 100644
--- /dev/null
+++ b/utils/mypkg/patches/002-fix.patch
@@ -0,0 +1,3 @@
+--- a/src/main.c
++++ b/src/main.c
+ another change with no Git headers
--
2.45.0

`;

    const { perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response(prPatch, { status: 200 })
    });

    assert.deepStrictEqual(perCommitFetches, []);
    const patchesRun = checkRunsPosted.find(r => r.name === 'FormalityCheck / Code Patches');
    assert.ok(patchesRun.output.text.includes('mbox separator line'), patchesRun.output.text);

    // The finding has to sit under the commit that actually carries the patch
    // file. Splitting on the quoted header would hand the first commit the
    // second one's diff and leave the second with nothing.
    const sectionFor = (sha) => {
      const sections = patchesRun.output.text.split('#### Commit [');
      const section = sections.find(part => part.startsWith(sha.slice(0, 7)));
      assert.ok(section, `no section for commit ${sha.slice(0, 7)} in ${patchesRun.output.text}`);
      return section;
    };
    assert.ok(sectionFor(SPLIT_SHA_2).includes('mbox separator line'), 'reported under the second commit');
    assert.ok(!sectionFor(SPLIT_SHA_1).includes('mbox separator line'), 'not under the first commit');
  });

  test('falls back to per-commit patches when the pull request patch is unavailable', async () => {
    const commits = [splitCommit(SPLIT_SHA_1, 'mypkg: first'), splitCommit(SPLIT_SHA_2, 'mypkg: second')];

    const { prPatchFetches, perCommitFetches, checkRunsPosted } = await runPatchScenario({
      commits,
      prPatchResponse: () => new Response('Sorry, the diff exceeded the maximum number of lines', { status: 406 }),
      perCommitPatches: {
        [SPLIT_SHA_1]: envelopePatch(SPLIT_SHA_1, 1, 1, 'mypkg: first', 'utils/mypkg/Makefile'),
        [SPLIT_SHA_2]: envelopePatch(SPLIT_SHA_2, 1, 1, 'mypkg: second', 'utils/mypkg/Makefile')
      }
    });

    assert.strictEqual(prPatchFetches.length, 1);
    assert.deepStrictEqual(perCommitFetches.sort(), [SPLIT_SHA_1, SPLIT_SHA_2]);
    assert.strictEqual(checkRunsPosted.length, 3);
  });

  // Runs one webhook with the given comment thread and reports the REST
  // comment listings the worker made itself (the setup query's re-entry into
  // the mock is marked `_setup=1` and does not count).
  async function commentListingsFor(thread) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'mypkg: update to 1.2.3',
        body: 'Update',
        comments: thread.length,
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const commentListings = [];
    const commentWrites = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: true,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123',
          html_url: 'https://github.com/test/repo/commit/sha123',
          commit: {
            message: 'mypkg: update to 1.2.3',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response('diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -1 +1 @@\n-a\n+b\n', { status: 200 });
      }
      if (url.includes('/issues/123/comments?')) {
        if (!url.includes('_setup=1')) commentListings.push(url);
        return new Response(JSON.stringify(thread), { status: 200 });
      }
      if (url.includes('/issues/comments/') || url.endsWith('/issues/123/comments')) {
        commentWrites.push(`${options?.method} ${url.replace('https://api.github.com', '')}`);
        return new Response(JSON.stringify({ id: 7 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});
      assert.strictEqual(response.status, 200, await response.text());
      return { listings: commentListings, writes: commentWrites };
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  test('never lists comments separately on a pull request without any', async () => {
    const { listings, writes } = await commentListingsFor([]);
    assert.deepStrictEqual(listings, []);
    assert.deepStrictEqual(writes, ['POST /repos/test/repo/issues/123/comments'], 'a fresh report is posted');
  });

  test('reads the comments that came with the setup query instead of listing them', async () => {
    const thread = [{ id: 1, body: 'Thanks!', user: { login: 'someone', type: 'User' }, author_association: 'NONE' }];
    const { listings } = await commentListingsFor(thread);
    assert.deepStrictEqual(listings, []);
  });

  test('updates its own earlier report when the setup query marks it as the viewer\'s', async () => {
    const thread = [{ id: 7, body: '## Formality Check: Failed\n\nold', user: { login: 'openwrt[bot]', type: 'Bot' }, author_association: 'NONE', performed_via_github_app: { id: 12345 } }];
    const { listings, writes } = await commentListingsFor(thread);
    assert.deepStrictEqual(listings, []);
    assert.deepStrictEqual(writes, ['PATCH /repos/test/repo/issues/comments/7']);
  });

  async function runWithCheckRunAnswer(answer) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'mypkg: update to 1.2.3',
        body: 'Update',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const checkRunPosts = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123',
          html_url: 'https://github.com/test/repo/commit/sha123',
          commit: {
            message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response('diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -1 +1 @@\n-a\n+b\n', { status: 200 });
      }
      if (url.includes('/check-runs') && options?.method === 'POST') {
        checkRunPosts.push(JSON.parse(options.body).name);
        return answer(checkRunPosts.length);
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});
      return { status: response.status, text: await response.text(), checkRunPosts };
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  test('a refused check-run turns the webhook answer into an error naming it', async () => {
    const { status, text, checkRunPosts } = await runWithCheckRunAnswer((n) =>
      n === 2
        ? new Response('{"message":"Resource not accessible by integration"}', { status: 403 })
        : new Response('{}', { status: 201 }));
    assert.strictEqual(status, 502);
    assert.ok(text.includes('check-run "OpenWrt Makefiles" (HTTP 403)'), text);
    assert.strictEqual(checkRunPosts.length, 3, 'the remaining check-runs are still posted');
  });

  test('check-runs are posted one after another, not as a burst', async () => {
    let inFlight = 0;
    let burst = false;
    const { status } = await runWithCheckRunAnswer(async () => {
      inFlight++;
      if (inFlight > 1) burst = true;
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      return new Response('{}', { status: 201 });
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(burst, false);
  });

  // Drives a pull request that passes every check while still carrying the
  // guidelines label, so the run removes it, and lets the test decide how
  // GitHub answers that removal.
  async function runWithLabelRemovalAnswer(answer, { action = 'opened', labels = ['not following guidelines'] } = {}) {
    const payload = JSON.stringify({
      action,
      pull_request: {
        number: 123,
        title: 'mypkg: update to 1.2.3',
        body: 'Update',
        labels: labels.map(name => ({ name })),
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const removals = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, ['not following guidelines']); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123',
          html_url: 'https://github.com/test/repo/commit/sha123',
          commit: {
            message: 'mypkg: update to 1.2.3\n\nA proper description of the change.\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response('diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -1 +1 @@\n-a\n+b\n', { status: 200 });
      }
      if (url.includes('/issues/123/labels/') && method === 'DELETE') {
        removals.push(decodeURIComponent(url.split('/labels/')[1]));
        return answer();
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 201 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});
      return { status: response.status, text: await response.text(), removals };
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  test('a refused label removal is reported, not swallowed', async () => {
    const { status, text, removals } = await runWithLabelRemovalAnswer(() =>
      new Response('{"message":"Server Error"}', { status: 500 }));
    // A 500 is retried, so the removal is attempted more than once.
    assert.deepStrictEqual([...new Set(removals)], ['not following guidelines']);
    assert.strictEqual(status, 502, text);
    assert.ok(text.includes('label removal "not following guidelines"'), text);
  });

  test('label removals go out one after another, not as a burst', async () => {
    let inFlight = 0;
    let burst = false;
    const { status, removals } = await runWithLabelRemovalAnswer(async () => {
      inFlight++;
      if (inFlight > 1) burst = true;
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight--;
      return new Response('[]', { status: 200 });
    }, { action: 'synchronize', labels: ['stale', 'not following guidelines'] });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(removals.sort(), ['not following guidelines', 'stale']);
    assert.strictEqual(burst, false);
  });

  test('a label that is already gone is not a failed write', async () => {
    const { status, removals } = await runWithLabelRemovalAnswer(() =>
      new Response('{"message":"Label does not exist"}', { status: 404 }));
    assert.deepStrictEqual(removals, ['not following guidelines']);
    assert.strictEqual(status, 200);
  });

  test('looks up the files of every commit in one batched request', async () => {
    const shas = [SPLIT_SHA_1, SPLIT_SHA_2, SPLIT_SHA_3];
    const commits = shas.map((sha, i) => splitCommit(sha, `mypkg: patch ${i}`));
    // Each commit refreshes a different downstream patch file, so the header
    // check has to read all three files - one lookup per commit.
    const prPatch = shas.map((sha, i) => `From ${sha} Mon Sep 17 00:00:00 2001
From: John Doe <john@doe.com>
Date: Tue, 7 Jul 2026 20:09:55 +0300
Subject: [PATCH ${i + 1}/3] mypkg: patch ${i}

Signed-off-by: John Doe <john@doe.com>
---
 utils/mypkg/patches/00${i}-fix.patch | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

diff --git a/utils/mypkg/patches/00${i}-fix.patch b/utils/mypkg/patches/00${i}-fix.patch
--- a/utils/mypkg/patches/00${i}-fix.patch
+++ b/utils/mypkg/patches/00${i}-fix.patch
@@ -10,6 +10,6 @@
-old_code
+new_code
--
2.45.0

`).join('');

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'mypkg: refresh patches',
        body: 'Refresh',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: SPLIT_SHA_3 },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const batchCalls = [];

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/graphql')) {
        const { groups } = parseGraphqlRequest(options);
        const probes = groups.flatMap(g => g.probes.filter(p => p.path !== null));
        if (probes.length > 0) batchCalls.push(probes.map(p => p.path));
        return graphqlResponse(groups, () =>
          'From 939fb2bc7c770984925de3ad2d94829377488df2 Mon Sep 17 00:00:00 2001\nFrom: John Doe <john@doe.com>\nDate: Tue, 7 Jul 2026 20:09:55 +0300\nSubject: [PATCH] Fix\n');
      }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify(commits), { status: 200 });
      }
      if (url.endsWith('/pulls/123') && options?.headers?.Accept === 'application/vnd.github.patch') {
        return new Response(prPatch, { status: 200 });
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});
      assert.strictEqual(response.status, 200, await response.text());

      assert.strictEqual(batchCalls.length, 1, `expected one batched lookup, got ${JSON.stringify(batchCalls)}`);
      for (let i = 0; i < 3; i++) {
        assert.ok(batchCalls[0].includes(`utils/mypkg/patches/00${i}-fix.patch`), `commit ${i}'s patch file is in the batch`);
      }
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('lists the thread through REST when a report by some app is not marked as the viewer\'s own', async () => {
    const thread = [{ id: 7, body: '## Formality Check: Failed\n\nold', user: { login: 'openwrt[bot]', type: 'Bot' }, author_association: 'NONE' }];
    const { listings } = await commentListingsFor(thread);
    assert.strictEqual(listings.length, 1, JSON.stringify(listings));
  });
  // Drives one webhook whose deep-validation lookups and comment listing can be
  // made to fail, and reports how many times each was really fetched plus what
  // the run said about its own coverage.
  async function runWithBudget({ budgetLimit, reserve, commentAnswers = [], graphqlBatchStatus = null }) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123,
        title: 'mypkg: refresh patch',
        body: 'Refresh',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const commentFetches = [];
    const batchFetches = [];
    let commentBody = null;
    let commentCall = 0;

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          check_pkg_release: false
        }), { status: 200 });
      }
      if (url.includes('/graphql') && options?.body && !JSON.parse(options.body).query.includes('labels(first:')) {
        batchFetches.push(url);
        return new Response('upstream hiccup', { status: graphqlBatchStatus || 503 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123',
          html_url: 'https://github.com/test/repo/commit/sha123',
          commit: {
            message: 'mypkg: refresh patch\n\nSigned-off-by: John Doe <john@doe.com>',
            author: { name: 'John Doe', email: 'john@doe.com' },
            committer: { name: 'John Doe', email: 'john@doe.com' }
          }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        // One modified patch file, so the run needs one file-content lookup.
        return new Response(
          'diff --git a/utils/mypkg/patches/001-fix.patch b/utils/mypkg/patches/001-fix.patch\n' +
          '--- a/utils/mypkg/patches/001-fix.patch\n' +
          '+++ b/utils/mypkg/patches/001-fix.patch\n' +
          '@@ -10,6 +10,6 @@\n-old\n+new\n',
          { status: 200 });
      }
      if (url.includes('/issues/123/comments') && method === 'GET') {
        // The setup query re-enters this listing to build its inline comments;
        // that is not one of the worker's own requests, and it must see a
        // report by some GitHub App so the run still takes the REST road.
        if (url.includes('_setup=1')) {
          return new Response(JSON.stringify([
            { id: 7, body: '## Formality Check: Failed', user: { login: 'openwrt[bot]', type: 'Bot' }, author_association: 'NONE' }
          ]), { status: 200 });
        }
        commentFetches.push(url);
        const answer = commentAnswers[commentCall++];
        if (answer) return new Response(answer.body, { status: answer.status });
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/issues/123/comments') && method === 'POST') {
        commentBody = JSON.parse(options.body).body;
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA==',
        SUBREQUEST_BUDGET_LIMIT: String(budgetLimit),
        SUBREQUEST_RESERVE_HEADROOM: String(reserve)
      }, {});
      return { status: response.status, commentFetches, batchFetches, commentBody };
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  test('does not retry a file lookup once only the reserve is left', async () => {
    // The budget allows the first attempt of the batched lookup and nothing
    // more. Retrying it would spend the headroom kept for the closing writes,
    // which Cloudflare counts whether or not those writes still fit.
    const { batchFetches, status } = await runWithBudget({ budgetLimit: 6, reserve: 1 });
    assert.strictEqual(status, 200);
    assert.strictEqual(batchFetches.length, 1, `the 503 must not be retried into the reserve: ${batchFetches.length} attempts`);
  });

  test('retries a file lookup while the budget still has room', async () => {
    const { batchFetches } = await runWithBudget({ budgetLimit: 45, reserve: 15 });
    assert.strictEqual(batchFetches.length, 3, 'with headroom the transient failure is retried as before');
  });

  test('counts every attempt of the comment listing, not every page', async () => {
    // The listing is served 503, 503, 200: three fetches Cloudflare counts.
    // Counting one leaves the run believing it has two requests it does not
    // have, and the file lookup it then attempts is one the cap refuses.
    const answers = [
      { status: 503, body: 'upstream hiccup' },
      { status: 503, body: 'upstream hiccup' },
      { status: 200, body: '[]' }
    ];
    const { commentFetches, batchFetches } = await runWithBudget({ budgetLimit: 9, reserve: 1, commentAnswers: answers });
    assert.strictEqual(commentFetches.length, 3, 'the listing really was retried twice');
    assert.strictEqual(batchFetches.length, 2,
      'with all three of those fetches on the bill, the lookup that follows has room for two attempts, not three');
  });

  test('does not retry the upstream lookups of a backport into the reserve', async () => {
    // A backport carries one upstream lookup per commit. They are optional -
    // the run already skips them once the headroom is gone - but a retried
    // failure used to spend the reserve anyway, and with enough commits the
    // closing writes then fell past Cloudflare's cap and were refused.
    const commits = Array.from({ length: 15 }, (_, i) => ({
      sha: String(i).padStart(40, 'a'),
      html_url: `https://github.com/test/repo/commit/${i}`,
      parents: [{}],
      commit: {
        message: `mypkg: change ${i}\n\n(cherry picked from commit ${String(i).padStart(40, 'b')})\n\nSigned-off-by: John Doe <john@doe.com>`,
        author: { name: 'John Doe', email: 'john@doe.com' },
        committer: { name: 'John Doe', email: 'john@doe.com' }
      }
    }));
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123, title: '[24.10] backport', body: 'Backport',
        base: { ref: 'openwrt-24.10', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 }, repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const fetches = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      fetches.push(`${method} ${url}`);
      if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({ check_branch: false, require_linked_github_account: false, require_body: false, check_uci_config: false, check_pkg_release: false }), { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) return new Response(JSON.stringify(commits), { status: 200 });
      if (/\/repos\/test\/repo\/commits\/b/.test(url)) return new Response('upstream hiccup', { status: 503 });
      if (/\/repos\/test\/repo\/commits\/a/.test(url)) {
        return new Response('diff --git a/utils/mypkg/Makefile b/utils/mypkg/Makefile\n--- a/utils/mypkg/Makefile\n+++ b/utils/mypkg/Makefile\n@@ -1 +1 @@\n-a\n+b\n', { status: 200 });
      }
      if (url.includes('/comments') && method === 'GET') return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) =>
      algorithm.name === 'RSASSA-PKCS1-v1_5' ? { type: 'private', extractable: false, algorithm, usages: keyUsages }
        : originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) =>
      algorithm === 'RSASSA-PKCS1-v1_5' ? new ArrayBuffer(256) : originalSign.call(crypto.subtle, algorithm, key, data);

    try {
      const response = await worker.fetch(new Request('http://localhost/webhook', {
        method: 'POST', body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      }), { WEBHOOK_SECRET: secret, APP_ID: '12345', PRIVATE_KEY: 'YW55Y29udGVudA==' }, {});
      assert.strictEqual(response.status, 200);

      const upstream = fetches.filter(f => /\/commits\/b+$/.test(f));
      const attemptedShas = new Set(upstream.map(f => f.split('/commits/')[1]));
      assert.strictEqual(upstream.length, attemptedShas.size,
        `each upstream lookup gets one attempt, not a retry into the reserve: ${upstream.length} fetches for ${attemptedShas.size} commits`);

      // The whole invocation has to stay inside Cloudflare's cap, or the
      // closing writes at the end are the ones GitHub never sees.
      assert.ok(fetches.length <= 50, `the run made ${fetches.length} requests, past Cloudflare's cap of 50`);
      assert.strictEqual(fetches.filter(f => f.includes('/check-runs')).length, 3);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('stops paging a long comment thread rather than spending the reserve', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i, body: `comment ${i}`, user: { login: 'someone', type: 'User' }, author_association: 'NONE'
    }));
    const { commentFetches, commentBody } = await runWithBudget({
      budgetLimit: 7, reserve: 1,
      commentAnswers: [
        { status: 200, body: JSON.stringify(fullPage) },
        { status: 200, body: JSON.stringify(fullPage) },
        { status: 200, body: JSON.stringify([]) }
      ]
    });
    assert.ok(commentFetches.length < 3, `the scan must stop at the reserve, it made ${commentFetches.length} listings`);
    assert.strictEqual(commentBody, null, 'a scan that stopped short must not be acted on');
  });

  test('reports neutral when a patch file could not be read, not a pass', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123, title: 'mypkg: refresh patch', body: 'Refresh',
        base: { ref: 'main', sha: 'basesha' }, head: { ref: 'feature-branch', sha: 'headsha' },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 }, repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const checkRunsPosted = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({ check_branch: false, enable_comments: false, require_linked_github_account: false, require_body: false, check_uci_config: false, check_pkg_release: false }), { status: 200 });
      }
      if (url.includes('/graphql') && options?.body && !JSON.parse(options.body).query.includes('labels(first:')) {
        // The batched file lookup fails, so the patch file cannot be read.
        return new Response('upstream hiccup', { status: 503 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([{
          sha: 'sha123', html_url: 'https://github.com/test/repo/commit/sha123',
          commit: { message: 'mypkg: refresh patch\n\nSigned-off-by: John Doe <john@doe.com>', author: { name: 'John Doe', email: 'john@doe.com' }, committer: { name: 'John Doe', email: 'john@doe.com' } }
        }]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/utils/mypkg/patches/001-fix.patch b/utils/mypkg/patches/001-fix.patch\n' +
          '--- a/utils/mypkg/patches/001-fix.patch\n+++ b/utils/mypkg/patches/001-fix.patch\n@@ -10,6 +10,6 @@\n-old\n+new\n',
          { status: 200 });
      }
      if (url.includes('/check-runs') && method === 'POST') { checkRunsPosted.push(JSON.parse(options.body)); return new Response('{}', { status: 201 }); }
      if (url.includes('/issues/123/comments')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) =>
      algorithm.name === 'RSASSA-PKCS1-v1_5' ? { type: 'private', extractable: false, algorithm, usages: keyUsages }
        : originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) =>
      algorithm === 'RSASSA-PKCS1-v1_5' ? new ArrayBuffer(256) : originalSign.call(crypto.subtle, algorithm, key, data);

    try {
      const response = await worker.fetch(new Request('http://localhost/webhook', {
        method: 'POST', body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      }), { WEBHOOK_SECRET: secret, APP_ID: '12345', PRIVATE_KEY: 'YW55Y29udGVudA==' }, {});
      assert.strictEqual(response.status, 200, await response.text());

      const patches = checkRunsPosted.find(r => r.name === 'FormalityCheck / Code Patches');
      assert.ok(patches, 'the Code Patches check is published');
      assert.strictEqual(patches.conclusion, 'neutral', 'a file the run never read must not be reported as a pass');
      assert.match(patches.output.title, /Partially checked/);
      assert.match(patches.output.text, /could not be read, so its Git headers were not checked/, 'the details name the file that was skipped');
      assert.doesNotMatch(patches.output.summary, /All downstream patch files contain correct/, 'the summary must not vouch for the file it could not read');
      const makefiles = checkRunsPosted.find(r => r.name === 'FormalityCheck / OpenWrt Makefiles');
      assert.strictEqual(makefiles.conclusion, 'success', 'the Makefile audit read everything it needed');
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  // Runs one webhook on a pull request with the given patch and returns the
  // check-runs it posted. More than 15 commits are judged from the whole
  // patch, fewer from each commit's own. Every file lookup fails unless
  // `lookup` answers it, the way graphqlResponse's resolver does.
  async function checkRunsForPatch(patchText, { commitCount = 16, lookup = null, headRepo = null } = {}) {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 123, title: 'mypkg: refresh patches', body: 'Refresh',
        base: { ref: 'main', sha: 'basesha' },
        head: { ref: 'feature-branch', sha: 'headsha', ...(headRepo ? { repo: { full_name: headRepo } } : {}) },
        user: { login: 'johndoe', type: 'User' },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        url: 'https://api.github.com/repos/test/repo/pulls/123'
      },
      installation: { id: 456 }, repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);
    const checkRunsPosted = [];
    const commits = Array.from({ length: commitCount }, (_, i) => ({
      sha: `sha${i}`, html_url: `https://github.com/test/repo/commit/sha${i}`, parents: [{ sha: `p${i}` }],
      commit: { message: `mypkg: refresh patch ${i}\n\nRefresh it.\n\nSigned-off-by: John Doe <john@doe.com>`, author: { name: 'John Doe', email: 'john@doe.com' }, committer: { name: 'John Doe', email: 'john@doe.com' } }
    }));

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({ check_branch: false, enable_comments: false, require_linked_github_account: false, require_body: false, check_uci_config: false, check_pkg_release: false }), { status: 200 });
      }
      if (url.includes('/graphql') && options?.body && !JSON.parse(options.body).query.includes('labels(first:')) {
        if (!lookup) return new Response('upstream hiccup', { status: 503 });
        return graphqlResponse(parseGraphqlRequest(options).groups, lookup, { reportOmitted: true });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) return new Response(JSON.stringify(commits), { status: 200 });
      if (url === 'https://api.github.com/repos/test/repo/pulls/123') return new Response(patchText, { status: 200 });
      if (/^https:\/\/api\.github\.com\/repos\/test\/repo\/commits\/sha\d+$/.test(url)) return new Response(patchText, { status: 200 });
      if (url.includes('/check-runs') && method === 'POST') { checkRunsPosted.push(JSON.parse(options.body)); return new Response('{}', { status: 201 }); }
      if (url.includes('/issues/123/comments')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) =>
      algorithm.name === 'RSASSA-PKCS1-v1_5' ? { type: 'private', extractable: false, algorithm, usages: keyUsages }
        : originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) =>
      algorithm === 'RSASSA-PKCS1-v1_5' ? new ArrayBuffer(256) : originalSign.call(crypto.subtle, algorithm, key, data);

    try {
      const response = await worker.fetch(new Request('http://localhost/webhook', {
        method: 'POST', body: payload,
        headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }
      }), { WEBHOOK_SECRET: secret, APP_ID: '12345', PRIVATE_KEY: 'YW55Y29udGVudA==' }, {});
      assert.strictEqual(response.status, 200, await response.text());
      return checkRunsPosted;
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  }

  const mailEnvelope = (sha) => `From ${sha} Mon Sep 17 00:00:00 2001\nFrom: John Doe <john@doe.com>\nDate: Mon, 1 Sep 2026 10:00:00 +0200\nSubject: [PATCH] mypkg: refresh patch\n\nSigned-off-by: John Doe <john@doe.com>\n---\n`;
  const modifyPatchFile = 'diff --git a/utils/mypkg/patches/001-fix.patch b/utils/mypkg/patches/001-fix.patch\n--- a/utils/mypkg/patches/001-fix.patch\n+++ b/utils/mypkg/patches/001-fix.patch\n@@ -10,6 +10,6 @@\n-old\n+new\n\n';
  const deletePatchFile = 'diff --git a/utils/mypkg/patches/001-fix.patch b/utils/mypkg/patches/001-fix.patch\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/utils/mypkg/patches/001-fix.patch\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-old\n-new\n\n';

  test('reports neutral for an unreadable patch file when judging the whole patch too', async () => {
    const runs = await checkRunsForPatch(mailEnvelope('a'.repeat(40)) + modifyPatchFile);
    const patches = runs.find(r => r.name === 'FormalityCheck / Code Patches');
    const makefiles = runs.find(r => r.name === 'FormalityCheck / OpenWrt Makefiles');
    assert.strictEqual(patches.conclusion, 'neutral', patches.output.text);
    // The file lives in a feed package, and the 16-commit series maps a single
    // envelope, so the Makefile audit has no per-commit attribution either —
    // and its own body has to say which gap left it neutral.
    assert.strictEqual(makefiles.conclusion, 'neutral', makefiles.output.text);
    assert.match(makefiles.output.text, /Could not safely verify commit boundaries or coverage in PR-wide patch series \(0\/16 commits mapped\)/);
    assert.match(patches.output.text, /could not be read, so its Git headers were not checked/, 'the details name the file that was skipped');
    // Details short enough to post whole need no list above them: the file is
    // named once, in the block it belongs to, and not again as a summary list.
    const namedTwice = patches.output.text.split('could not be read, so its Git headers were not checked').length - 1;
    assert.strictEqual(namedTwice, 1, patches.output.text);
    // The coverage note goes under the heading whatever the length, so the cut
    // that takes a long body's tail cannot take the reason for the verdict.
    assert.ok(patches.output.text.startsWith('### Checking PR #123: mypkg: refresh patches (Embedded Patches Compliance)\n\n⚠️ Warning: Deep file-content validation could not read 1 file(s)'), patches.output.text);
  });

  // A refresh of `readable` patch files, long enough that the Code Patches
  // details are cut, plus patch files whose lookups fail (`unread`), that the
  // pull request adds with no Git headers (`bad`), or that it edits while they
  // already have none (`old`). Returns the Code Patches check-run.
  const patchName = (i) => `target/linux/generic/pending-6.12/${String(i).padStart(3, '0')}-net-a-long-descriptive-name-for-a-refreshed-patch.patch`;
  async function codePatchesFor({ readable = 800, unread = [], bad = [], old = [], commitCount = 16 }) {
    const files = [...Array.from({ length: readable }, (_, i) => patchName(i)), ...bad, ...old, ...unread];
    const modify = (p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -10,6 +10,6 @@\n-old\n+new\n\n`;
    const add = (p) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,1 @@\n+no headers\n\n`;
    const headers = 'From 0123456789012345678901234567890123456789 Mon Sep 17 00:00:00 2001\nFrom: A <a@b.c>\nDate: Mon, 1 Sep 2026 10:00:00 +0200\nSubject: [PATCH] fix\n';
    const runs = await checkRunsForPatch(mailEnvelope('a'.repeat(40)) + files.map(p => (bad.includes(p) ? add(p) : modify(p))).join(''), {
      commitCount,
      lookup: (owner, name, ref, path) => (unread.includes(path) ? undefined : (bad.includes(path) || old.includes(path) ? 'no headers' : headers))
    });
    return runs.find(r => r.name === 'FormalityCheck / Code Patches');
  }
  // The Code Patches details before the first commit or diff section.
  const listedAboveDetails = (text) => text.slice(0, text.indexOf('\n#### '));

  test('names an unread patch file above details that are too long to post whole', async () => {
    const patches = await codePatchesFor({ unread: [patchName(900)] });
    assert.strictEqual(patches.conclusion, 'neutral');
    assert.match(patches.output.text, /Output truncated/, 'the details are long enough to be cut');
    assert.ok(listedAboveDetails(patches.output.text).includes(`'${patchName(900)}' could not be read`), 'the neutral conclusion points at a file the details still name');
    assert.strictEqual(patches.output.text.split('(Embedded Patches Compliance)').length, 2, 'the heading appears once');
  });

  test('names an unread patch file once above the details, whatever the number of commits changing it', async () => {
    const patches = await codePatchesFor({ readable: 400, unread: [patchName(900)], commitCount: 2 });
    assert.strictEqual(listedAboveDetails(patches.output.text).split(`'${patchName(900)}' could not be read`).length - 1, 1, listedAboveDetails(patches.output.text));
  });

  for (const [count, more] of [[21, '⚠️ 1 more patch file could not be read'], [25, '⚠️ 5 more patch files could not be read']]) {
    test(`lists only the first 20 of ${count} unread patch files above the details`, async () => {
      const above = listedAboveDetails((await codePatchesFor({ unread: Array.from({ length: count }, (_, i) => patchName(900 + i)) })).output.text);
      assert.strictEqual(above.split('could not be read, so').length - 1, 20, above);
      assert.ok(above.split('\n').includes(more), above);
    });
  }

  test('lists no unread patch files above the details of a failed check', async () => {
    const patches = await codePatchesFor({ unread: [patchName(900)], bad: [patchName(901)] });
    assert.strictEqual(patches.conclusion, 'failure');
    assert.ok(!listedAboveDetails(patches.output.text).includes('could not be read'), listedAboveDetails(patches.output.text));
  });

  // An older patch file the pull request only edits is reported, not failed,
  // and the check-run says it passed with warnings rather than that every
  // patch file has its headers.
  test('passes with warnings when an edited patch file already lacked its headers', async () => {
    const patches = await codePatchesFor({ readable: 1, old: [patchName(902)] });
    assert.strictEqual(patches.conclusion, 'success', patches.output.text);
    assert.strictEqual(patches.output.title, 'Code Patches: Passed with warnings');
    assert.doesNotMatch(patches.output.summary, /correct Git tracking headers/);
    assert.match(patches.output.text, new RegExp(`⚠️ Warning: Embedded patch file '${patchName(902)}' is missing .* It predates this pull request`));
  });

  test('does not call a patch file that a later commit deletes unreadable', async () => {
    // It is not at the head commit, so no run could ever read it.
    const runs = await checkRunsForPatch(mailEnvelope('a'.repeat(40)) + modifyPatchFile + mailEnvelope('b'.repeat(40)) + deletePatchFile);
    const patches = runs.find(r => r.name === 'FormalityCheck / Code Patches');
    assert.strictEqual(patches.conclusion, 'success', patches.output.text);
  });

  // The whole patch leaves merge commits out, so a patch file that a merge
  // deleted is still named in it, and only the lookup at the head finds it
  // gone. Each case is a different answer to that lookup.
  for (const [title, options, conclusion] of [
    ['has nothing to check in a patch file that is not in the head commit',
      { lookup: () => null }, 'success'],
    ['still calls a patch file unreadable when an error hid the answer',
      { lookup: () => undefined }, 'neutral'],
    ["does not take an empty answer at a commit's own head as the file being gone",
      // That commit changes the file, so the file is there at that commit.
      { commitCount: 1, lookup: () => null }, 'neutral'],
    ['takes an empty answer from the fork that serves the head commit',
      { headRepo: 'fork/repo', lookup: (owner, name, ref, path) => (path === null && owner === 'fork' ? 'resolves' : null) }, 'success'],
    ['does not take an empty answer while no repository is known to serve the head commit',
      { headRepo: 'fork/repo', lookup: (owner, name, ref, path) => (path === null ? undefined : null) }, 'neutral']
  ]) {
    test(title, async () => {
      const runs = await checkRunsForPatch(mailEnvelope('a'.repeat(40)) + modifyPatchFile, options);
      const patches = runs.find(r => r.name === 'FormalityCheck / Code Patches');
      assert.strictEqual(patches.conclusion, conclusion, patches.output.text);
      if (conclusion === 'success') assert.match(patches.output.text, /no longer in the pull request/);
    });
  }

  test('labeler.yml integration: handles missing (404) .github/labeler.yml gracefully', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: {
          ref: 'feature',
          sha: 'headsha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          enable_labeler_yml: true
        }), { status: 200 });
      }
      if (url.includes('/labeler.yml')) {
        return new Response('Not Found', { status: 404 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/target/linux/airoha/Makefile b/target/linux/airoha/Makefile\n' +
          '--- a/target/linux/airoha/Makefile\n' +
          '+++ b/target/linux/airoha/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('labeler.yml integration: respects enable_labeler_yml: false config', async () => {
    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        url: 'https://api.github.com/repos/test/repo/pulls/123',
        user: { login: 'someuser', type: 'User' },
        number: 123,
        title: 'test pr',
        base: { ref: 'main', sha: 'basesha123' },
        head: {
          ref: 'feature',
          sha: 'headsha123',
          repo: { full_name: 'forked/repo' }
        },
        commits_url: 'https://api.github.com/repos/test/repo/pulls/123/commits',
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const apiCalls = [];

    fetchMock = async (url, options) => {
      const method = options?.method || 'GET';
      apiCalls.push({ url, method, body: options?.body ? JSON.parse(options.body) : null });

      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/formalities.json')) {
        return new Response(JSON.stringify({
          check_branch: false,
          enable_comments: false,
          require_linked_github_account: false,
          require_body: false,
          check_uci_config: false,
          enable_labeler_yml: false
        }), { status: 200 });
      }
      if (url.includes('/labeler.yml')) {
        const labelerYaml = `
"target/airoha":
- changed-files:
  - any-glob-to-any-file:
    - "target/linux/airoha/**"
`;
        return new Response(labelerYaml, { status: 200 });
      }
      { const lr = graphqlLabelsHandler(url, options, []); if (lr) return lr; }
      if (url.includes('/pulls/123/commits')) {
        return new Response(JSON.stringify([
          {
            sha: 'sha123',
            html_url: 'https://github.com/test/repo/commit/sha123',
            commit: {
              message: 'mypkg: update to 1.2.3\n\nSigned-off-by: John Doe <john@doe.com>',
              author: { name: 'John Doe', email: 'john@doe.com' },
              committer: { name: 'John Doe', email: 'john@doe.com' }
            }
          }
        ]), { status: 200 });
      }
      if (url.match(/\/repos\/test\/repo\/commits\/sha123/)) {
        return new Response(
          'diff --git a/target/linux/airoha/Makefile b/target/linux/airoha/Makefile\n' +
          '--- a/target/linux/airoha/Makefile\n' +
          '+++ b/target/linux/airoha/Makefile\n' +
          '+PKG_VERSION:=2.0\n' +
          '+PKG_RELEASE:=1\n',
          { status: 200 }
        );
      }
      if (url.includes('/issues/123/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // Verify that the labeler label was NOT added since the config flag was disabled
      const labelPostCalls = apiCalls.filter(c => c.url.includes('/issues/123/labels') && c.method === 'POST');
      assert.ok(!labelPostCalls.some(c => c.body?.labels?.includes('target/airoha')));
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot opened PR for npm_and_yarn creates dependencies and javascript labels and applies them to PR', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 99,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        body: 'Bumps [lodash](https://github.com/lodash/lodash).',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'abc123' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const labelCreates = [];
    const labelApplies = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/repos/test/repo/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelCreates.push(body);
        return new Response(JSON.stringify({ name: body.name }), { status: 201 });
      }
      if (url.includes('/repos/test/repo/issues/99/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelApplies.push(body);
        return new Response(JSON.stringify(body.labels.map(l => ({ name: l }))), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      const body = await response.text();
      assert.ok(body.includes('Ignored PR from bot/system user'), `Expected ignored-bot response, got: ${body}`);

      // Only dependencies and javascript should be created for npm_and_yarn
      assert.strictEqual(labelCreates.length, 2, `Expected 2 label creates, got ${labelCreates.length}`);
      const names = labelCreates.map(l => l.name).sort();
      assert.deepStrictEqual(names, ['dependencies', 'javascript']);
      assert.strictEqual(labelCreates.find(l => l.name === 'dependencies').color, '0366d6');
      assert.strictEqual(labelCreates.find(l => l.name === 'javascript').color, 'f1e05a');

      // Labels must be attached to the PR so the initial PR is not left unlabeled
      assert.strictEqual(labelApplies.length, 1, `Expected 1 label application to PR, got ${labelApplies.length}`);
      assert.deepStrictEqual(labelApplies[0].labels.sort(), ['dependencies', 'javascript']);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot opened PR for github_actions creates dependencies, GitHub/CI, and github_actions and applies them', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 100,
        title: 'Bump actions/checkout from 3 to 4',
        body: 'Bumps [actions/checkout](https://github.com/actions/checkout).',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/github_actions/actions/checkout-4', sha: 'def456' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const labelCreates = [];
    const labelApplies = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/repos/test/repo/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelCreates.push(body);
        return new Response(JSON.stringify({ name: body.name }), { status: 201 });
      }
      if (url.includes('/repos/test/repo/issues/100/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelApplies.push(body);
        return new Response(JSON.stringify(body.labels.map(l => ({ name: l }))), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // dependencies, GitHub/CI, and github_actions should be created
      assert.strictEqual(labelCreates.length, 3, `Expected 3 label creates, got ${labelCreates.length}`);
      const names = labelCreates.map(l => l.name).sort();
      assert.deepStrictEqual(names, ['GitHub/CI', 'dependencies', 'github_actions']);
      assert.strictEqual(labelCreates.find(l => l.name === 'GitHub/CI').color, 'e6a742');
      assert.strictEqual(labelCreates.find(l => l.name === 'github_actions').color, '2088ff');

      // Labels must be attached to PR 100
      assert.strictEqual(labelApplies.length, 1, `Expected 1 label application to PR, got ${labelApplies.length}`);
      assert.deepStrictEqual(labelApplies[0].labels.sort(), ['GitHub/CI', 'dependencies', 'github_actions']);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot opened PR skips creation and application when labels are already attached', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 101,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        body: 'Bumps [lodash](https://github.com/lodash/lodash).',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'abc123' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: [{ name: 'dependencies' }, { name: 'javascript' }]
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    let apiCallsCount = 0;
    fetchMock = async (url) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      apiCallsCount++;
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      // No label creates or label attachments should have been made
      assert.strictEqual(apiCallsCount, 0, `Expected 0 API calls when labels already exist, got ${apiCallsCount}`);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot opened PR for github_actions with npm substring in action name does not get javascript label', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 102,
        title: 'Bump actions/setup-npm-cache from 1 to 2',
        body: 'Bumps actions/setup-npm-cache.',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/github_actions/actions/setup-npm-cache-2.0.0', sha: 'def789' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const labelCreates = [];
    const labelApplies = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/repos/test/repo/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelCreates.push(body);
        return new Response(JSON.stringify({ name: body.name }), { status: 201 });
      }
      if (url.includes('/repos/test/repo/issues/102/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelApplies.push(body);
        return new Response(JSON.stringify(body.labels.map(l => ({ name: l }))), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // Must NOT include 'javascript', only github_actions and GitHub/CI
      const names = labelCreates.map(l => l.name).sort();
      assert.deepStrictEqual(names, ['GitHub/CI', 'dependencies', 'github_actions']);
      assert.strictEqual(labelApplies.length, 1);
      assert.deepStrictEqual(labelApplies[0].labels.sort(), ['GitHub/CI', 'dependencies', 'github_actions']);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot opened PR with partial existing labels only creates and attaches missing ones', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      pull_request: {
        number: 103,
        title: 'Bump actions/checkout from 3 to 4',
        body: 'Bumps actions/checkout.',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/github_actions/actions/checkout-4', sha: 'def456' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: [{ name: 'dependencies' }, { name: 'github_actions' }]
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const labelCreates = [];
    const labelApplies = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/repos/test/repo/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelCreates.push(body);
        return new Response(JSON.stringify({ name: body.name }), { status: 201 });
      }
      if (url.includes('/repos/test/repo/issues/103/labels') && options?.method === 'POST') {
        const body = JSON.parse(options.body);
        labelApplies.push(body);
        return new Response(JSON.stringify(body.labels.map(l => ({ name: l }))), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);

      // Only GitHub/CI was missing, so only GitHub/CI is ensured and applied
      assert.strictEqual(labelCreates.length, 1);
      assert.strictEqual(labelCreates[0].name, 'GitHub/CI');
      assert.strictEqual(labelApplies.length, 1);
      assert.deepStrictEqual(labelApplies[0].labels, ['GitHub/CI']);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });

  test('Dependabot synchronize event does not attempt label creation', async () => {
    const payload = JSON.stringify({
      action: 'synchronize',
      pull_request: {
        number: 99,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        body: 'Bumps [lodash](https://github.com/lodash/lodash).',
        base: { ref: 'main', sha: 'basesha123' },
        head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'def456' },
        user: { login: 'dependabot[bot]', type: 'Bot' },
        labels: []
      },
      installation: { id: 456 },
      repository: { full_name: 'test/repo' }
    });
    const secret = 'mysecret';
    const signature = await calculateHmac(secret, payload);

    const labelCreates = [];
    fetchMock = async (url, options) => {
      if (url.includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'mocktoken' }), { status: 200 });
      }
      if (url.includes('/repos/test/repo/labels') && options?.method === 'POST') {
        labelCreates.push(JSON.parse(options.body));
        return new Response(JSON.stringify({}), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const originalImportKey = crypto.subtle.importKey;
    crypto.subtle.importKey = async (format, keyData, algorithm, extractable, keyUsages) => {
      if (algorithm.name === "RSASSA-PKCS1-v1_5") {
        return { type: 'private', extractable: false, algorithm, usages: keyUsages };
      }
      return originalImportKey.call(crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
    const originalSign = crypto.subtle.sign;
    crypto.subtle.sign = async (algorithm, key, data) => {
      if (algorithm === "RSASSA-PKCS1-v1_5") {
        return new ArrayBuffer(256);
      }
      return originalSign.call(crypto.subtle, algorithm, key, data);
    };

    try {
      const request = new Request('http://localhost/webhook', {
        method: 'POST',
        body: payload,
        headers: {
          'x-hub-signature-256': signature,
          'x-github-event': 'pull_request'
        }
      });
      const response = await worker.fetch(request, {
        WEBHOOK_SECRET: secret,
        APP_ID: '12345',
        PRIVATE_KEY: 'YW55Y29udGVudA=='
      }, {});

      assert.strictEqual(response.status, 200);
      // No labels should have been created on synchronize
      assert.strictEqual(labelCreates.length, 0, `Expected 0 label creates on synchronize, got ${labelCreates.length}`);
    } finally {
      crypto.subtle.importKey = originalImportKey;
      crypto.subtle.sign = originalSign;
      fetchMock = null;
    }
  });
});


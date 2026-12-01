// Stands in for `fetch` while the worker runs on real data. A read goes to
// GitHub through the GitHub CLI and a write is recorded, never sent.
//
// The reads run under the login of whoever runs the script, not under the
// app's. What only the app can read is made up by the caller, and an answer
// that is about that login (not logged in, rate limited) stops the run,
// because it says nothing about the bot.
import { execFileSync } from 'node:child_process';

const API_HOST = 'api.github.com';
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
// The response headers the worker reads.
const KEPT_HEADER = /^(?:content-type|link|retry-after|x-ratelimit-[a-z]+)$/;
const NO_BODY = new Set([204, 205, 304]);

// The CLI exits with an error for every answer that is not a plain success
// and still prints that answer, so a failed call is not thrown.
export function runGh(args, input) {
  try {
    return { out: execFileSync('gh', args, { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).toString(), err: '' };
  } catch (e) {
    return { out: e.stdout?.toString() || '', err: e.stderr?.toString() || e.message || '' };
  }
}

// Splits what `gh api --include` prints into the status, the headers and the
// body. Null when it holds no answer from GitHub.
export function parseGhResponse(out) {
  const status = out.match(/^HTTP\/[0-9.]+ ([0-9]{3})[^\n]*\n/);
  if (!status) return null;
  const headers = new Headers();
  let at = status[0].length;
  while (at < out.length) {
    const end = out.indexOf('\n', at);
    const line = out.slice(at, end === -1 ? out.length : end).replace(/\r$/, '');
    at = end === -1 ? out.length : end + 1;
    if (line === '') break;
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).trim().toLowerCase();
    if (colon > 0 && KEPT_HEADER.test(name)) headers.append(name, line.slice(colon + 1).trim());
  }
  return { status: Number(status[1]), headers, body: out.slice(at) };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// `abort(message)` ends the run and is expected not to return.
// `simulate(method, path)` answers what only the app can read, or null.
// `botLogin` is the app whose comments count as the bot's own, and `appId`
// the id the worker runs under.
export function createReplay({ gh = runGh, abort, simulate = () => null, botLogin = null, appId = 1 }) {
  const writes = [];
  const failedReads = [];
  const counts = { reads: 0 };
  const ownComments = new Set();

  // The run ends from outside the worker. An error thrown at the worker is
  // only retried and then reported as one more failed request.
  const stop = message => {
    abort(message);
    throw new Error(message);
  };

  const ask = (what, args, input) => {
    const { out, err } = gh(args, input);
    const answer = parseGhResponse(out);
    if (!answer) stop(`${what}: no answer from the GitHub CLI. ${err.trim() || 'Is it installed?'}`);
    if (answer.status === 401) stop(`${what}: the GitHub CLI is not logged in.`);
    const limited = answer.headers.get('x-ratelimit-remaining') === '0' || answer.headers.has('retry-after');
    if ((answer.status === 403 || answer.status === 429) && limited) stop(`${what}: the login of the GitHub CLI is rate limited.`);
    counts.reads++;
    if (answer.status >= 400) failedReads.push(`${what} answered HTTP ${answer.status}`);
    return answer;
  };
  const respond = ({ status, headers, body }) => new Response(NO_BODY.has(status) ? null : body, { status, headers });

  // Under the app's token `viewerDidAuthor` marks the bot's own comments.
  // Under a personal login it marks that person's, so it is set again. REST
  // names the app a comment came from, and here that has to be the worker's.
  const markOwnComments = value => {
    if (value === null || typeof value !== 'object') return;
    if (typeof value.viewerDidAuthor === 'boolean') {
      value.viewerDidAuthor = value.author?.__typename === 'Bot' && value.author.login === botLogin;
      if (value.viewerDidAuthor) ownComments.add(value.databaseId);
    } else if ('performed_via_github_app' in value) {
      const own = value.user?.type === 'Bot' && value.user.login === `${botLogin}[bot]`;
      value.performed_via_github_app = own ? { id: appId } : null;
      if (own) ownComments.add(value.id);
    }
    Object.values(value).forEach(markOwnComments);
  };

  const graphql = body => {
    let query;
    try { query = JSON.parse(body).query; } catch {}
    // A document can hold several operations and name the one to run, so one
    // that starts with a query can still run a mutation.
    if (typeof query !== 'string' || /\b(?:mutation|subscription)\b/.test(query)) {
      stop('POST /graphql: only a plain query is replayed, and this document is not one.');
    }
    const answer = ask('POST /graphql', ['api', '--include', 'graphql', '--input', '-'], body);
    let data;
    try { data = JSON.parse(answer.body); } catch { return respond(answer); }
    for (const error of data?.errors || []) failedReads.push(`POST /graphql: ${error.message}`);
    if (botLogin !== null) {
      markOwnComments(data);
      answer.body = JSON.stringify(data);
    }
    return respond(answer);
  };

  const fetch = async (input, options = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = (options.method || 'GET').toUpperCase();
    const what = `${method} ${url.pathname}`;
    if (url.protocol !== 'https:' || url.host !== API_HOST) stop(`${method} ${url.origin}: only the GitHub API is replayed.`);

    // No personal login can mint the app's token, so it is made up.
    if (method === 'POST' && /^\/app\/installations\/[0-9]+\/access_tokens$/.test(url.pathname)) return json(201, { token: 'replay' });
    const simulated = simulate(method, url.pathname);
    if (simulated !== null) return json(200, simulated);

    if (url.pathname === '/graphql') {
      if (method !== 'POST') stop(`${what}: only a POST is replayed there.`);
      return graphql(options.body);
    }
    if (method === 'GET') {
      const accept = new Headers(options.headers).get('accept') || 'application/vnd.github+json';
      const answer = ask(what, ['api', '--include', '-H', `Accept: ${accept}`, url.pathname.slice(1) + url.search]);
      if (botLogin !== null && answer.status === 200 && /\/issues\/[0-9]+\/comments$/.test(url.pathname)) {
        const comments = JSON.parse(answer.body);
        markOwnComments(comments);
        answer.body = JSON.stringify(comments);
      }
      return respond(answer);
    }
    if (!WRITE_METHODS.has(method)) stop(`${what}: the replay does not know this method.`);

    let body = options.body ?? null;
    try { body = JSON.parse(options.body); } catch {}
    writes.push({ method, path: url.pathname, body });
    // The worker reads the status of a write and nothing else.
    return json(method === 'POST' ? 201 : 200, {});
  };

  // Runs `work` with the replay in place of `fetch` and with the console
  // silent, because the worker logs every step. Both come back afterwards.
  const run = async work => {
    const realFetch = globalThis.fetch;
    const realConsole = { log: console.log, warn: console.warn, error: console.error };
    globalThis.fetch = fetch;
    console.log = console.warn = console.error = () => {};
    try {
      return await work();
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(console, realConsole);
    }
  };

  const summary = () => ({ reads: counts.reads, failedReads, ownComments: ownComments.size, writes });
  return { fetch, run, summary };
}

// Written straight to the terminal, because the console is silent while the
// worker runs.
export function abortRun(message) {
  process.stderr.write(`Stopped: ${message}\nNothing was written to GitHub.\n`);
  process.exit(1);
}

export const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

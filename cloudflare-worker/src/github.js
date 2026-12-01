// --- GITHUB API HELPER ---
// `options.onAttempt` is invoked immediately before every outgoing fetch,
// retries included, with the attempt number. Cloudflare counts each of those
// against the per-invocation subrequest cap, so a caller that only counted the
// call itself would treat a request that failed twice as one — and could then
// exhaust the real cap while still believing it had headroom left (see
// subrequestBudget in index.js). Returning `false` from it declines the
// attempt: the request is not made and the last answer is returned as is, or,
// when there was none, a 599 saying so - never null, because every caller
// reads `.code`. That lets an optional lookup stop short of the headroom kept
// for the writes that must always go out.

// The longest Retry-After a webhook run waits out. GitHub expects the answer
// to a delivery within ten seconds, and a run has other work left after a
// rate-limited write.
const MAX_RETRY_AFTER_SECONDS = 5;

// The body a declined attempt answers with, in one place: a caller that has
// to tell "not asked" apart from "answered no" matches on it, because the 599
// code alone is also what a network failure reports.
const DECLINED_ATTEMPT_RAW = 'Request not made: the caller declined the attempt';

// Says whether an answer is that body rather than one GitHub sent. A caller
// that cannot tell the two apart reports a request the budget held back as a
// request GitHub refused, which is an audit result claimed about input nobody
// read.
export function wasAttemptDeclined(res) {
  return !!res && res.code === 599 && res.raw === DECLINED_ATTEMPT_RAW;
}

// The answer a request that was never made carries. Exported so a wrapper
// standing in for such a call - a label create that reports whether GitHub
// confirmed it, say - can say "not asked" in the same words githubApiCall
// uses, instead of picking a status code that blames GitHub.
export const DECLINED_ATTEMPT = Object.freeze({ code: 599, data: null, raw: DECLINED_ATTEMPT_RAW });

// How many times githubApiCall tries one request. Exported because the write
// queue reserves room for the closing writes in attempts, not operations: the
// two numbers are one truth, and a retry ceiling raised here without the
// reserve following would leave two thirds of the worst case unreserved.
export const MAX_ATTEMPTS = 3;

/** @returns {Promise<{ code: number; data: any; raw: string; headers: any }>} */
export async function githubApiCall(url, token, method = 'GET', payload = null, customAccept = 'application/vnd.github+json', options = {}) {
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': customAccept,
    'User-Agent': 'FormalityCheck-Bot'
  };

  const fetchOptions = {
    method,
    headers
  };

  if (payload && (method === 'POST' || method === 'PATCH')) {
    fetchOptions.body = JSON.stringify(payload);
    headers['Content-Type'] = 'application/json';
  }

  const isTestEnv = typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'test';
  let delay = isTestEnv ? 1 : 500;

  // What a declined attempt returns when nothing was tried yet. Shaped like
  // every other answer so callers can read it without a null check; 599 is the
  // same code a network failure reports, and no caller treats it as success.
  let lastResult = {
    code: 599,
    data: null,
    raw: DECLINED_ATTEMPT_RAW,
    headers: { get: () => null }
  };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      if (options.onAttempt?.(attempt) === false) {
        console.warn(`GitHub API call not retried, no request budget left: ${method} ${url}`);
        return lastResult;
      }
      const response = await fetch(url, fetchOptions);
      const text = await response.text();

      // Retry on 5xx status codes for all requests (transient GitHub issues)
      const isRetryable5xx = response.status >= 500 && response.status < 600;
      if (isRetryable5xx && attempt < MAX_ATTEMPTS) {
        lastResult = { code: response.status, data: null, raw: text, headers: response.headers };
        console.warn(`GitHub API call failed with HTTP ${response.status} (attempt ${attempt}/${MAX_ATTEMPTS}). Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay *= 2;
        continue;
      }

      // GitHub's secondary rate limits (too many writes in a short burst)
      // answer with 403 or 429 and a Retry-After header. Retrying before that
      // time has passed only earns the same answer again, so the wait is
      // either honoured in full or, when it would not fit inside a webhook,
      // the answer is taken as final. Without the header a 403 is a real
      // refusal and is not retried.
      const retryAfterSeconds = Number(response.headers?.get?.('retry-after'));
      const isRateLimited = (response.status === 403 || response.status === 429) && retryAfterSeconds > 0;
      if (isRateLimited && attempt < MAX_ATTEMPTS) {
        if (retryAfterSeconds > MAX_RETRY_AFTER_SECONDS) {
          console.warn(`GitHub API rate limited: ${method} ${url} -> HTTP ${response.status}, Retry-After ${retryAfterSeconds}s is longer than a webhook can wait. Giving up.`);
        } else {
          // Remember it before waiting: if the caller declines the retry that
          // follows, this rate-limited answer is what it must be told about.
          lastResult = { code: response.status, data: null, raw: text, headers: response.headers };
          const wait = isTestEnv ? 1 : retryAfterSeconds * 1000;
          console.warn(`GitHub API rate limited: ${method} ${url} -> HTTP ${response.status} (attempt ${attempt}/${MAX_ATTEMPTS}). Retrying in ${wait}ms...`);
          await new Promise(resolve => setTimeout(resolve, wait));
          continue;
        }
      }

      if (response.status >= 400) {
        // 404 on GET /contents/ is always expected noise: file lookups routinely
        // probe paths that may not exist (e.g. Makefile discovery in findPkgRoot).
        const isExpected404 = response.status === 404 &&
          method === 'GET' && url.includes('/contents/');
        // 404/422 is expected only for opt-in callers (options.silent): the
        // fork fallback when a commit SHA vanished after a force-push / rebase,
        // permission probes for users who are not collaborators, and label
        // deletions racing another writer.
        const isSilencedMiss = options.silent === true &&
          (response.status === 404 || response.status === 422);
        if (!isExpected404 && !isSilencedMiss) {
          console.error(`GitHub API call failed: ${method} ${url} -> HTTP ${response.status}: ${text.trim().slice(0, 500)}`);
        }
      }

      let data = null;
      try {
        data = JSON.parse(text);
      } catch (e) {}

      return {
        code: response.status,
        data,
        raw: text,
        headers: response.headers
      };
    } catch (error) {
      // Retry network/fetch errors for all requests
      const isRetryableError = true;
      if (isRetryableError && attempt < MAX_ATTEMPTS) {
        lastResult = { code: 599, data: null, raw: error.message, headers: { get: () => null } };
        console.warn(`GitHub API call network error (attempt ${attempt}/${MAX_ATTEMPTS}): ${error.message}. Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay *= 2;
        continue;
      }

      console.error(`GitHub API call failed permanently: ${method} ${url} -> ${error.message}`);
      return {
        code: 599,
        data: null,
        raw: error.message,
        headers: { get: () => null }
      };
    }
  }
}

// --- GRAPHQL BATCH FILE FETCH ---
// Fetches raw content for many (repo, ref, path) triples in as few HTTP
// subrequests as possible. GitHub's REST Contents API only serves one file
// per call; GraphQL lets us alias dozens of `object(expression: "ref:path")`
// lookups across multiple repos into a single POST, which matters a great
// deal under Cloudflare Workers' per-invocation subrequest cap.
export const GRAPHQL_URL = 'https://api.github.com/graphql';

// probes: Array<{ key: string, repoFullname: string, ref: string, path: string | null }>
// `key` is caller-defined and just echoed back so results can be matched up;
// it must be unique across the whole `probes` array passed to one call
// (regardless of which repo each probe targets). A probe with a null/empty
// `path` resolves the ref itself instead of a file — its `exists` answers
// "does this repo know this ref at all", which a null file lookup cannot
// (GraphQL returns the same null both for a missing path and for a ref the
// repo cannot resolve).
// Returns Map<key, { content, exists, isBinary, failed? } | { error: Error }>:
//   content  string when the path resolved to a readable text blob, else null
//   exists   true when the ref (and path, if given) resolved at all — a
//            binary or oversized blob has exists: true with content: null
//   isBinary true when the path resolved to a binary blob
//   failed   true when a partial GraphQL error took this field's content away,
//            so the empty result says nothing about the file. Callers that
//            treat an empty result as "not there" have to check it.
export async function graphqlBatchFetchFiles(token, probes, onCall) {
  const results = new Map();
  if (!probes || probes.length === 0) return results;

  // Group probes by repo so each distinct repo gets its own aliased
  // `repository(owner:, name:)` selection within a single query.
  const groups = new Map(); // repoFullname -> probes[]
  for (const probe of probes) {
    if (!groups.has(probe.repoFullname)) groups.set(probe.repoFullname, []);
    groups.get(probe.repoFullname).push(probe);
  }

  const varDefs = [];
  const variables = {};
  const queryParts = [];
  // probeMeta mirrors `probes` order and records where to find each probe's
  // result in the response shape (repository alias + field alias).
  const probeMeta = [];

  let repoIndex = 0;
  for (const [repoFullname, groupProbes] of groups) {
    const slashIndex = repoFullname.indexOf('/');
    const owner = repoFullname.slice(0, slashIndex);
    const name = repoFullname.slice(slashIndex + 1);
    const repoAlias = `repo${repoIndex}`;
    const oVar = `o${repoIndex}`;
    const nVar = `n${repoIndex}`;
    varDefs.push(`$${oVar}: String!`, `$${nVar}: String!`);
    variables[oVar] = owner;
    variables[nVar] = name;

    const fieldParts = [];
    groupProbes.forEach((probe, probeIndex) => {
      const fieldAlias = `f${probeIndex}`;
      const eVar = `e${repoIndex}_${probeIndex}`;
      varDefs.push(`$${eVar}: String!`);
      // A bare ref expression (no ":path") resolves the ref itself — used
      // by ref-existence probes. `oid` lives on the GitObject interface, so
      // one selection shape serves both commit and blob results.
      variables[eVar] = probe.path ? `${probe.ref}:${probe.path}` : `${probe.ref}`;
      fieldParts.push(`${fieldAlias}: object(expression: $${eVar}) { oid ... on Blob { text isBinary } }`);
      probeMeta.push({ key: probe.key, repoAlias, fieldAlias });
    });

    queryParts.push(`${repoAlias}: repository(owner: $${oVar}, name: $${nVar}) {\n    ${fieldParts.join('\n    ')}\n  }`);
    repoIndex++;
  }

  const query = `query(${varDefs.join(', ')}) {\n  ${queryParts.join('\n  ')}\n}`;

  const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables }, 'application/vnd.github+json', { onAttempt: onCall });

  if (res.code !== 200 || !res.data) {
    const cleanRaw = (res.raw || "").trim().slice(0, 200);
    const err = new Error(`GraphQL batch file fetch failed (HTTP ${res.code}): ${cleanRaw}`);
    for (const probe of probes) results.set(probe.key, { error: err });
    return results;
  }

  const topLevelData = res.data.data;
  if (!topLevelData) {
    const errMsgs = Array.isArray(res.data.errors) ? res.data.errors.map(e => e.message).join('; ') : 'no data returned';
    const err = new Error(`GraphQL batch file fetch returned no data: ${errMsgs}`);
    for (const probe of probes) results.set(probe.key, { error: err });
    return results;
  }

  // Where the partial errors happened: a repository alias, a field under it,
  // or '*' when GitHub did not say.
  const failedAt = new Set();
  if (Array.isArray(res.data.errors) && res.data.errors.length > 0) {
    // Partial errors (e.g. a single expression failing to parse) still come
    // back with HTTP 200 and a top-level `data` object for the fields that
    // did resolve. Treat the affected fields as "not found" below rather
    // than failing the whole batch, and log once for visibility.
    console.warn(`GraphQL batch file fetch returned partial errors: ${res.data.errors.map(e => e.message).join('; ').slice(0, 500)}`);
    for (const error of res.data.errors) {
      failedAt.add(Array.isArray(error.path) ? error.path.slice(0, 2).join('.') : '*');
    }
  }

  for (const meta of probeMeta) {
    const repoData = topLevelData[meta.repoAlias];
    const field = repoData ? repoData[meta.fieldAlias] : undefined;
    const hasError = failedAt.has('*') || failedAt.has(meta.repoAlias) || failedAt.has(`${meta.repoAlias}.${meta.fieldAlias}`);
    if (field) {
      const result = {
        content: typeof field.text === 'string' ? field.text : null,
        exists: true,
        isBinary: field.isBinary === true
      };
      if (hasError && result.content === null) {
        result.failed = true;
      }
      results.set(meta.key, result);
    } else {
      const result = { content: null, exists: false, isBinary: false };
      // A field lost to an error is empty too, so it is marked: only an
      // unmarked empty field says the file is not there.
      if (hasError) {
        result.failed = true;
      }
      results.set(meta.key, result);
    }
  }

  return results;
}

// --- GRAPHQL REPOSITORY LABELS FETCH ---
// Collects label pages into `labels`, starting after `cursor` (null for the
// first page). Shared by graphqlFetchRepoLabels and graphqlFetchRepoSetup.
// `onCall` is invoked once per outgoing fetch — retries included — so callers
// can count every one against their subrequest budget.
async function fetchLabelPages(token, owner, name, labels, cursor, onCall) {
  let hasNextPage = true;

  while (hasNextPage) {
    // The cursor travels as a variable: interpolating an externally supplied
    // value into the query string is the one thing GraphQL variables exist to
    // avoid.
    const query = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    labels(first: 100, after: $after) {
      nodes { name }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

    const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables: { owner, name, after: cursor } }, 'application/vnd.github+json', { onAttempt: onCall });

    if (res.code !== 200 || !res.data?.data?.repository?.labels) {
      const cleanRaw = (res.raw || '').trim().slice(0, 200);
      throw new Error(`GraphQL label fetch failed (HTTP ${res.code}): ${cleanRaw}`);
    }

    const labelData = res.data.data.repository.labels;
    for (const node of labelData.nodes) {
      labels.add(node.name.toLowerCase());
    }
    hasNextPage = labelData.pageInfo.hasNextPage;
    cursor = labelData.pageInfo.endCursor;
  }
}

// Fetches all repository label names in a single paginated GraphQL query,
// replacing multiple REST calls (one per 100-label page). Returns a Set of
// lowercased label names for O(1) existence checks.
export async function graphqlFetchRepoLabels(token, repoFullname, onCall) {
  const slashIndex = repoFullname.indexOf('/');
  const owner = repoFullname.slice(0, slashIndex);
  const name = repoFullname.slice(slashIndex + 1);

  // A repository past 100 labels pages inside fetchLabelPages, and every page
  // and retry is a subrequest, so the counter has to reach them.
  const labels = new Set();
  await fetchLabelPages(token, owner, name, labels, null, onCall);
  return labels;
}

// --- GRAPHQL PR SETUP FETCH ---
// Everything a pull_request event needs before validation starts, in one
// round trip: the repository's labels, .github/formalities.json and
// .github/labeler.yml, and - when a pull request number is given - that pull
// request's commits and issue comments. The commits come back in the shape
// the REST commits listing delivered (see restCommitFromGraphql), so the
// checks that consume them did not have to learn a second vocabulary.
//
// Returns { labels, configText, configFailed, labelerText, labelerFailed,
// commits, commitsTotal, comments }.
// A missing file yields null text (callers fall back to their defaults, like
// the REST 404 used to), and `configFailed`/`labelerFailed` tell that absence
// apart from a file a partial GraphQL error took away: only an unmarked null
// text says the file is not there. `comments` is null when the thread is
// longer than one page, so the caller lists it through REST instead. Throws
// when the query itself fails, matching the strictness of the config fetch
// this replaces; a failure while paging labels past the first 100 degrades to
// labels: null instead, because label bookkeeping is not worth failing the
// run over (see ensureLabelExists).
const COMMIT_FIELDS = `oid
          url
          message
          changedFilesIfAvailable
          author { name email user { login } }
          committer { name email user { login } }
          parents(first: 2) { totalCount }
          signature {
            isValid
            state
            signature
            ... on GpgSignature { keyId }
          }`;

// A GraphQL error only explains a missing commits connection when it stands
// at repository.pullRequest.commits or at one of its parents. Anything longer
// points inside a commit the connection did deliver.
const COMMITS_FIELD_PATH = ['repository', 'pullRequest', 'commits'];
function atOrAboveCommits(path) {
  return Array.isArray(path) && path.length > 0 && path.length <= COMMITS_FIELD_PATH.length
    && path.every((segment, index) => segment === COMMITS_FIELD_PATH[index]);
}

// What to quote when commits really are missing: the errors that point at the
// connection, or every message when none does, so GitHub's pathless soft
// error still names the cause.
function commitsErrorMessages(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  const atCommits = errors.filter(e => atOrAboveCommits(e.path));
  return (atCommits.length > 0 ? atCommits : errors).map(e => e.message).join('; ');
}

// Which selections a partial error emptied, keyed the way graphqlBatchFetchFiles
// keys them: the field's alias under `repository`, or '*' when GitHub named no
// path at all and any empty field may be the one it lost.
function graphqlFailedFields(errors) {
  const failedAt = new Set();
  for (const error of Array.isArray(errors) ? errors : []) {
    failedAt.add(Array.isArray(error.path) && error.path.length > 0 ? error.path.slice(0, 2).join('.') : '*');
  }
  return failedAt;
}

// Partial errors the response survived: logged once, never fatal.
function warnPartialErrors(errors, where) {
  if (!Array.isArray(errors) || errors.length === 0) return;
  console.warn(`GraphQL ${where} returned partial errors, continuing with what resolved: ${errors.map(e => e.message).join('; ').slice(0, 500)}`);
}

// Maps the commit nodes of one page into `commits`, and returns how many nodes
// the page carried. PullRequestCommit.commit and the fields selected under it
// are non-null, so a partial error inside one commit nulls that whole list
// element while the nodes list itself survives: reading `.commit` off it threw,
// which left the run with no check-runs at all. Such an element is skipped
// instead - and still counted, so the caller sees a listing shorter than
// commitsTotal and reports a capped scan rather than a silent pass.
function pushGraphqlCommits(nodes, commits, where) {
  const list = Array.isArray(nodes) ? nodes : [];
  let dropped = 0;
  for (const node of list) {
    if (!node?.commit) {
      dropped++;
      continue;
    }
    commits.push(restCommitFromGraphql(node.commit));
  }
  if (dropped > 0) {
    console.warn(`GraphQL ${where} returned ${dropped} commit node(s) without a commit, continuing with the ${list.length - dropped} that resolved`);
  }
  return list.length;
}

// GitHub serves at most 250 commits of a pull request, through GraphQL and REST.
export const GITHUB_PR_COMMIT_LIMIT = 250;

/** @param {string} token @param {string} repoFullname @param {string} ref @param {string} configPath @param {string} labelerPath @param {any} onCall @param {number|null} [prNumber] @param {number} [maxCommitPages] */
export async function graphqlFetchRepoSetup(token, repoFullname, ref, configPath, labelerPath, onCall, prNumber = null, maxCommitPages = 3) {
  const slashIndex = repoFullname.indexOf('/');
  const owner = repoFullname.slice(0, slashIndex);
  const name = repoFullname.slice(slashIndex + 1);
  const withPr = Number.isInteger(prNumber);

  const query = `query($owner: String!, $name: String!, $cfgExpr: String!, $labExpr: String!${withPr ? ', $pr: Int!' : ''}) {
  repository(owner: $owner, name: $name) {
    labels(first: 100) {
      nodes { name }
      pageInfo { hasNextPage endCursor }
    }
    cfg: object(expression: $cfgExpr) { ... on Blob { text } }
    labeler: object(expression: $labExpr) { ... on Blob { text } }${withPr ? `
    pullRequest(number: $pr) {
      commits(first: 100) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { commit {
          ${COMMIT_FIELDS}
        } }
      }
      comments(first: 100) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          databaseId
          body
          authorAssociation
          viewerDidAuthor
          author { login __typename }
        }
      }
    }` : ''}
  }
}`;

  const variables = { owner, name, cfgExpr: `${ref}:${configPath}`, labExpr: `${ref}:${labelerPath}` };
  if (withPr) variables.pr = prNumber;
  const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables },
    'application/vnd.github+json', { onAttempt: onCall });

  const repo = res.code === 200 ? res.data?.data?.repository : null;
  if (!repo) {
    const cleanRaw = (res.raw || '').trim().slice(0, 200);
    throw new Error(`GraphQL repository setup fetch failed (HTTP ${res.code}): ${cleanRaw}`);
  }

  let labels = new Set();
  for (const node of repo.labels?.nodes || []) {
    labels.add(node.name.toLowerCase());
  }
  const pageInfo = repo.labels?.pageInfo;
  if (pageInfo?.hasNextPage) {
    try {
      await fetchLabelPages(token, owner, name, labels, pageInfo.endCursor, onCall);
    } catch (err) {
      console.warn(`Repository label listing failed past the first page, continuing without it: ${err.message}`);
      labels = null;
    }
  }

  // The commits path raises and the comments path falls back to REST when a
  // partial error takes their field away. These two files had no such answer:
  // an emptied `cfg` read exactly like a repository that ships no config, so
  // the audit ran on the defaults - possibly enabling a check the repository
  // disabled - and still reported itself complete. Same for the labeler rules.
  const failedFields = graphqlFailedFields(res.data?.errors);
  const fieldLost = (alias) => failedFields.has('*') || failedFields.has('repository') || failedFields.has(`repository.${alias}`);
  const configText = typeof repo.cfg?.text === 'string' ? repo.cfg.text : null;
  const labelerText = typeof repo.labeler?.text === 'string' ? repo.labeler.text : null;

  const setup = {
    labels,
    configText,
    configFailed: configText === null && fieldLost('cfg'),
    labelerText,
    labelerFailed: labelerText === null && fieldLost('labeler'),
    commits: null,
    commitsTotal: 0,
    commitsPagingCapped: false,
    comments: null
  };
  // Logged here rather than with the partial errors below, because the
  // no-pull-request path returns before those are ever looked at.
  const lost = [setup.configFailed && configPath, setup.labelerFailed && labelerPath].filter(Boolean);
  if (lost.length > 0) {
    console.warn(`GraphQL repository setup for ${repoFullname} lost ${lost.join(' and ')} to a partial error: reported as unread, not as absent`);
  }
  if (!withPr) return setup;

  const pr = repo.pullRequest;
  if (!pr) {
    const cleanRaw = (res.raw || '').trim().slice(0, 200);
    const errMsgs = Array.isArray(res.data?.errors) ? res.data.errors.map(e => e.message).join('; ') : '';
    throw new Error(`GraphQL repository setup fetch failed: pull request #${prNumber} not found in ${repoFullname}${errMsgs ? ` (${errMsgs})` : (cleanRaw ? `: ${cleanRaw}` : '')}`);
  }

  // Partial errors beside a populated commits connection are not fatal: the
  // commits that resolved are what the checks read, so the run carries on
  // with them rather than answering the webhook with a failure.
  if (!pr.commits) {
    throw new Error(`GraphQL repository setup fetch failed to retrieve commits for PR #${prNumber}: ${commitsErrorMessages(res.data?.errors) || 'pullRequest.commits is null'}`);
  }
  warnPartialErrors(res.data?.errors, `repository setup for PR #${prNumber}`);

  const commits = [];
  let nodesSeen = pushGraphqlCommits(pr.commits.nodes, commits, `repository setup for PR #${prNumber}`);
  let commitsPage = pr.commits.pageInfo;
  let pagesFetched = 1;
  while (commitsPage?.hasNextPage && pagesFetched < maxCommitPages) {
    const pageRes = await githubApiCall(GRAPHQL_URL, token, 'POST', {
      query: `query($owner: String!, $name: String!, $pr: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      commits(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { commit {
          ${COMMIT_FIELDS}
        } }
      }
    }
  }
}`,
      variables: { owner, name, pr: prNumber, after: commitsPage.endCursor }
    }, 'application/vnd.github+json', { onAttempt: onCall });
    const page = pageRes.code === 200 ? pageRes.data?.data?.repository?.pullRequest?.commits : null;
    if (!page) {
      const cleanRaw = (pageRes.raw || '').trim().slice(0, 200);
      throw new Error(`GraphQL commit listing failed past page ${pagesFetched} (HTTP ${pageRes.code}): ${commitsErrorMessages(pageRes.data?.errors) || cleanRaw}`);
    }
    warnPartialErrors(pageRes.data?.errors, `commit listing past page ${pagesFetched}`);
    nodesSeen += pushGraphqlCommits(page.nodes, commits, `commit listing past page ${pagesFetched}`);
    commitsPage = page.pageInfo;
    pagesFetched++;
  }
  // Counted from the nodes the pages carried, not from the commits that
  // survived them: a dropped node must not shrink the total too, or the short
  // listing it leaves behind would be invisible to the caller.
  setup.commitsTotal = Math.max(pr.commits.totalCount ?? 0, nodesSeen);
  setup.commits = commits;
  // A page left unfetched is the paging cap; a listing short of the total
  // without one means GitHub withheld records it counted. The two read as the
  // same shortfall and want different words, so which it was is recorded here.
  setup.commitsPagingCapped = Boolean(commitsPage?.hasNextPage);

  const commentsErrors = Array.isArray(res.data?.errors)
    ? res.data.errors.filter(e => e.path && Array.isArray(e.path) && e.path.includes('comments'))
    : [];
  if (commentsErrors.length === 0 && pr.comments && !pr.comments.pageInfo?.hasNextPage) {
    setup.comments = (pr.comments.nodes || []).map(restCommentFromGraphql);
  }
  return setup;
}

// GraphQL names a signature's outcome with an enum; the REST listing spelled
// the same states in lower case, which is what the commit checks print.
const SIGNATURE_REASONS = {
  MALFORMED_SIG: 'malformed_signature',
  UNKNOWN_SIG_TYPE: 'unknown_signature_type'
};

// Reshapes one GraphQL commit into the object the REST commits listing used to
// deliver - only the fields the checks read. `parents` keeps just its length,
// `author`/`committer` the linked account (null when the email is not linked
// to one), and `signature` becomes REST's `verification`. `changed_files` is
// extra: it lets the caller verify a patch split against the commit.
export function restCommitFromGraphql(commit) {
  const linked = (identity) => identity?.user?.login ? { login: identity.user.login } : null;
  const signature = commit.signature;
  const verification = signature
    ? {
      verified: signature.isValid === true,
      reason: SIGNATURE_REASONS[signature.state] || String(signature.state || '').toLowerCase(),
      signature: signature.signature ?? null,
      ...(signature.keyId ? { key_id: signature.keyId } : {})
    }
    : { verified: false, reason: 'unsigned', signature: null };
  return {
    sha: commit.oid,
    html_url: commit.url,
    parents: Array.from({ length: commit.parents?.totalCount ?? 1 }, () => ({})),
    author: linked(commit.author),
    committer: linked(commit.committer),
    changed_files: Number.isInteger(commit.changedFilesIfAvailable) ? commit.changedFilesIfAvailable : null,
    commit: {
      message: commit.message || '',
      author: { name: commit.author?.name || '', email: commit.author?.email || '' },
      committer: { name: commit.committer?.name || '', email: commit.committer?.email || '' },
      verification
    }
  };
}

// Reshapes one GraphQL issue comment into the REST shape scanPrComments reads.
// GitHub Apps come back as `Bot` authors with a bare slug; REST spells them
// `<slug>[bot]`, which the bot-account rule looks for. Whether the comment is
// this app's own is answered by `viewerDidAuthor` - the viewer under an
// installation token is the app itself - and exposed as `viewer_did_author`.
export function restCommentFromGraphql(node) {
  const isBot = node.author?.__typename === 'Bot';
  return {
    id: node.databaseId,
    body: node.body || '',
    author_association: node.authorAssociation || 'NONE',
    user: node.author ? { login: isBot ? `${node.author.login}[bot]` : node.author.login, type: isBot ? 'Bot' : 'User' } : null,
    viewer_did_author: node.viewerDidAuthor === true
  };
}

// Creates a repository label if it does not already exist. Shared by both
// the PR labeler and the issue labeller. Returns true if created, false if
// it already existed.
// `existingLabels` may be null when the label listing could not be fetched:
// the create is then attempted blindly, with the 422 GitHub answers for an
// already-existing label silenced — labelling must keep working even when
// the listing call failed.
export async function ensureLabelExists(token, repoFullname, name, color, description, existingLabels, onCall) {
  if (existingLabels && existingLabels.has(name.toLowerCase())) return false;
  const url = `https://api.github.com/repos/${repoFullname}/labels`;
  // 422 is GitHub for "already exists" — a benign race with another writer
  // (or the blind-create path working as intended), so it is silenced.
  const res = await githubApiCall(url, token, 'POST', { name, color: color || 'ededed', description: description || '' }, 'application/vnd.github+json', { silent: true, onAttempt: onCall });
  if (res.code === 422) {
    existingLabels?.add(name.toLowerCase());
    return false;
  }
  if (res.code >= 200 && res.code < 300) {
    existingLabels?.add(name.toLowerCase());
    return true;
  }
  // A failed create must not be recorded as existing, so a later attempt
  // can retry it.
  return false;
}

// A GraphQL error that only says the lookup missed. GitHub answers an unknown
// repository with HTTP 200, a null `repository` and this error, which is a
// real answer: the tag and the path are not there. Every other error leaves
// the question unanswered, wherever it sits in the response.
const GRAPHQL_NOT_FOUND_MESSAGE = /could not resolve to a/i;
const isLookupMiss = (error) => error?.type === 'NOT_FOUND' || GRAPHQL_NOT_FOUND_MESSAGE.test(error?.message || '');

// Whether an answer without a resolved repository still says something about
// existence. Only two shapes do: a 404, and a 200 that carried a `data` object
// and named the miss - at least one error, all of them lookup misses.
// Everything else asked the question without getting it answered: a 5xx that
// survived githubApiCall's retries, a network failure or a declined attempt
// (both 599), a rejected token, a rate limit, a 200 whose `errors` report that
// GitHub could not execute the query, and a null repository that comes with no
// reason at all - GitHub names a NOT_FOUND for a repository that is really
// gone. Reading any of those as "the tag is not there" is what stamps a
// correct issue `invalid`.
function existenceAnswerSaysAbsent(res) {
  if (res.code === 404) return true;
  if (res.code !== 200 || !res.data?.data) return false;
  const errors = Array.isArray(res.data.errors) ? res.data.errors : [];
  return errors.length > 0 && errors.every(isLookupMiss);
}

// --- GRAPHQL ISSUE VALIDATION HELPERS ---
// Checks tag existence and file/directory presence in a single batched query.
// probes: Array<{ key: string, type: 'tag' | 'path', value: string }>
//   type 'tag': checks if refs/tags/<value> exists
//   type 'path': checks if <ref>:<value> object exists (file or tree)
// Returns Map<key, boolean>, or raises when GitHub did not answer: the
// consumer reads a probe as "absent" both when it is false and when its key is
// missing, so there is no value that means "unknown" and a query that failed
// has to leave the whole run rather than report into that map.
export async function graphqlCheckExistence(token, repoFullname, ref, probes, onCall) {
  const results = new Map();
  if (!probes || probes.length === 0) return results;

  const slashIndex = repoFullname.indexOf('/');
  const owner = repoFullname.slice(0, slashIndex);
  const name = repoFullname.slice(slashIndex + 1);

  const varDefs = ['$owner: String!', '$name: String!'];
  const variables = { owner, name };
  const fieldParts = [];

  probes.forEach((probe, i) => {
    const alias = `p${i}`;
    const eVar = `expr${i}`;
    varDefs.push(`$${eVar}: String!`);
    if (probe.type === 'tag') {
      variables[eVar] = `refs/tags/${probe.value}`;
      fieldParts.push(`${alias}: ref(qualifiedName: $${eVar}) { name }`);
    } else {
      variables[eVar] = `${ref}:${probe.value}`;
      fieldParts.push(`${alias}: object(expression: $${eVar}) { oid }`);
    }
  });

  const query = `query(${varDefs.join(', ')}) {\n  repository(owner: $owner, name: $name) {\n    ${fieldParts.join('\n    ')}\n  }\n}`;

  const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables }, 'application/vnd.github+json', { onAttempt: onCall });

  if (res.code !== 200 || !res.data?.data?.repository) {
    // GitHub saying the repository or the ref is not there is an answer, and
    // keeps marking every probe non-existent.
    if (existenceAnswerSaysAbsent(res)) {
      for (const probe of probes) results.set(probe.key, false);
      return results;
    }
    // Nothing was answered, so nothing may be reported: the labeller would
    // annotate the issue as if the repository were empty - `invalid` added,
    // the derived label lost, a comment calling a correct value invalid. The
    // failure is raised instead, which leaves the issue alone and shows up in
    // the delivery log. A query that went out but failed and one the caller
    // declined are the same case here; only the wording tells them apart.
    const unanswered = wasAttemptDeclined(res)
      ? 'was not sent (no request budget left)'
      : `was not answered (HTTP ${res.code}: ${(res.raw || '').trim().slice(0, 200)})`;
    throw new Error(`GraphQL existence probe for ${repoFullname} ${unanswered}, so existence is unknown`);
  }

  const repoData = res.data.data.repository;
  // The repository resolved, but a partial error can still have emptied a
  // single probe field - same HTTP 200, `errors` naming the field it lost.
  // That field is empty because the answer went missing, not because the tag
  // is, and the one probe decides a label on its own. An error that only
  // reports the miss is left out: it draws the same line as the guard above.
  const failedAt = new Set();
  if (Array.isArray(res.data.errors)) {
    for (const error of res.data.errors) {
      if (isLookupMiss(error)) continue;
      failedAt.add(Array.isArray(error.path) ? error.path.slice(0, 2).join('.') : '*');
    }
  }

  probes.forEach((probe, i) => {
    const field = repoData[`p${i}`];
    const resolved = field !== null && field !== undefined;
    if (!resolved && (failedAt.has('*') || failedAt.has('repository') || failedAt.has(`repository.p${i}`))) {
      throw new Error(`GraphQL existence probe ${probe.key} for ${repoFullname} was lost to a partial GraphQL error, so existence is unknown`);
    }
    results.set(probe.key, resolved);
  });

  return results;
}

// --- GRAPHQL DEFAULT-BRANCH PACKAGE STATE ---
// What the default branch says about each package root, in one query: the
// last commits that touched it and its Makefile, next to the Makefile at the
// pull request's base. Returns { defaultBranch, packages: Map<root,
// { commits: [{ sha, subject }], defaultMakefile, baseMakefile }> }, where a
// Makefile that is not there is null. Raises when the query went unanswered
// or came back with errors: a null that only stands for a failed field would
// read as a package the default branch dropped.
export const PACKAGE_ORIGIN_HISTORY = 30;

export async function graphqlPackageOrigins(token, repoFullname, roots, baseSha, onCall) {
  const packages = new Map();
  if (!roots || roots.length === 0) return { defaultBranch: null, packages };

  const slashIndex = repoFullname.indexOf('/');
  const variables = { o: repoFullname.slice(0, slashIndex), n: repoFullname.slice(slashIndex + 1) };
  const varDefs = ['$o: String!', '$n: String!'];
  const historyParts = [];
  const fileParts = [];
  roots.forEach((root, i) => {
    varDefs.push(`$p${i}: String!`, `$d${i}: String!`, `$b${i}: String!`);
    variables[`p${i}`] = root;
    variables[`d${i}`] = `HEAD:${root}/Makefile`;
    variables[`b${i}`] = `${baseSha}:${root}/Makefile`;
    historyParts.push(`h${i}: history(path: $p${i}, first: ${PACKAGE_ORIGIN_HISTORY}) { nodes { oid messageHeadline } }`);
    fileParts.push(`d${i}: object(expression: $d${i}) { ... on Blob { text } }`, `b${i}: object(expression: $b${i}) { ... on Blob { text } }`);
  });
  const query = `query(${varDefs.join(', ')}) {\n  repository(owner: $o, name: $n) {\n    defaultBranchRef { name }\n    object(expression: "HEAD") {\n      ... on Commit {\n        ${historyParts.join('\n        ')}\n      }\n    }\n    ${fileParts.join('\n    ')}\n  }\n}`;

  const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables }, 'application/vnd.github+json', { onAttempt: onCall });
  const repo = res.code === 200 ? res.data?.data?.repository : null;
  const commit = repo?.object;
  const defaultBranch = repo?.defaultBranchRef?.name;
  const errors = Array.isArray(res.data?.errors) ? res.data.errors : [];
  if (!commit || typeof defaultBranch !== 'string' || defaultBranch === '' || errors.length > 0) {
    const unanswered = wasAttemptDeclined(res)
      ? 'was not sent (no request budget left)'
      : `was not answered in full (HTTP ${res.code}: ${(errors.map(e => e.message).join('; ') || res.raw || '').trim().slice(0, 200)})`;
    throw new Error(`GraphQL package origin query for ${repoFullname} ${unanswered}`);
  }
  roots.forEach((root, i) => {
    const nodes = commit[`h${i}`]?.nodes;
    if (!Array.isArray(nodes)) throw new Error(`GraphQL package origin query for ${repoFullname} returned no history for '${root}'`);
    const text = (blob) => typeof blob?.text === 'string' ? blob.text : null;
    packages.set(root, {
      commits: nodes.map(node => ({ sha: node.oid, subject: node.messageHeadline || '' })),
      defaultMakefile: text(repo[`d${i}`]),
      baseMakefile: text(repo[`b${i}`])
    });
  });
  return { defaultBranch, packages };
}

// --- GRAPHQL DEFAULT-BRANCH PATH HISTORY ---
// Asks the repository's default branch, in one query, how many commits ever
// touched each path. History rather than presence: a package the default
// branch later moved or dropped is gone from its tree but not from its log.
// `HEAD` resolves the default branch, whose name comes back with the counts.
// Returns { defaultBranch, counts: Map<path, number> }, or raises when any
// path went unanswered: as with graphqlCheckExistence there is no count that
// means "unknown", and a zero that only stands for a failed query is a
// package reported as never having existed.
export async function graphqlPathHistoryCounts(token, repoFullname, paths, onCall) {
  const counts = new Map();
  if (!paths || paths.length === 0) return { defaultBranch: null, counts };

  const slashIndex = repoFullname.indexOf('/');
  const variables = { o: repoFullname.slice(0, slashIndex), n: repoFullname.slice(slashIndex + 1) };
  const varDefs = ['$o: String!', '$n: String!'];
  const fieldParts = [];
  paths.forEach((path, i) => {
    varDefs.push(`$p${i}: String!`);
    variables[`p${i}`] = path;
    fieldParts.push(`c${i}: history(path: $p${i}, first: 1) { totalCount }`);
  });
  const query = `query(${varDefs.join(', ')}) {\n  repository(owner: $o, name: $n) {\n    defaultBranchRef { name }\n    object(expression: "HEAD") {\n      ... on Commit {\n        ${fieldParts.join('\n        ')}\n      }\n    }\n  }\n}`;

  const res = await githubApiCall(GRAPHQL_URL, token, 'POST', { query, variables }, 'application/vnd.github+json', { onAttempt: onCall });
  const repo = res.code === 200 ? res.data?.data?.repository : null;
  const commit = repo?.object;
  const defaultBranch = repo?.defaultBranchRef?.name;
  if (!commit || typeof defaultBranch !== 'string' || defaultBranch === '') {
    const unanswered = wasAttemptDeclined(res)
      ? 'was not sent (no request budget left)'
      : `was not answered (HTTP ${res.code}: ${(res.raw || '').trim().slice(0, 200)})`;
    throw new Error(`GraphQL path history query for ${repoFullname} ${unanswered}`);
  }
  paths.forEach((path, i) => {
    const count = commit[`c${i}`]?.totalCount;
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`GraphQL path history query for ${repoFullname} returned no count for '${path}'`);
    }
    counts.set(path, count);
  });
  return { defaultBranch, counts };
}

// Fallback for responses without the `user.permissions` object. The flat
// `permission` field only ever reports admin/write/read/none — a `maintain` or
// custom role that grants push is already folded into `write` there, so those
// two levels are the whole set. `role_name` is deliberately not consulted: it
// can name a custom organization role whose actual rights are unknown.
const WRITE_PERMISSION_LEVELS = ['admin', 'write'];

// Checks whether a user holds write access to a repository. Used as a fallback
// when author_association is CONTRIBUTOR or NONE, which is what GitHub reports
// for maintainers whose organization membership is private.
// Returns true/false when GitHub answered authoritatively — including 404,
// which is the normal answer for "not a collaborator" and is therefore
// silenced rather than logged as an API failure — and null when the lookup
// itself failed (403 without the required app permission, 5xx, network error),
// so callers can tell "no access" apart from "no answer".
export async function fetchUserRepoPermission(repoFullname, username, token, onCall) {
  if (!repoFullname || !username) return false;
  const url = `https://api.github.com/repos/${repoFullname}/collaborators/${encodeURIComponent(username)}/permission`;
  const res = await githubApiCall(url, token, 'GET', null, 'application/vnd.github+json', { silent: true, onAttempt: onCall });
  if (res.code === 404) {
    return false;
  }
  if (res.code !== 200 || !res.data) {
    return null;
  }
  // `user.permissions` is the documented signal for push access and covers the
  // maintain and custom roles that the flat field flattens away.
  const permissions = res.data.user?.permissions;
  if (permissions && typeof permissions === 'object') {
    return permissions.admin === true || permissions.maintain === true || permissions.push === true;
  }
  return WRITE_PERMISSION_LEVELS.includes((res.data.permission || '').toLowerCase());
}

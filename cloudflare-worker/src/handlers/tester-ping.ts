import { graphqlBatchFetchFiles } from '../github.js';
import { isOwnAppComment } from '../issue-labeller.js';
import { readDefaultBranchConfig } from '../core/default-branch-config.ts';
import { createGitHubClient, type GitHubClient } from '../core/github-client.ts';
import { codeSpan } from '../core/markdown.ts';
import { parseEnvInt } from '../core/utils.ts';
import { isPullRequestPayload, type PullRequestData } from '../types/github.ts';
import type { Env, SubrequestBudget } from '../types/env.ts';

export const TESTER_PING_MARKER = '<!-- tester-ping -->';
export const TESTERS_PATH = '.github/testers';

// GitHub login rules: letters, numbers and single hyphens, max 39 chars.
// This also keeps out team slugs like org/team.
const LOGIN_PATTERN = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

const MAX_COMMENT_PAGES = 10;

// Label as spelled on the pull request -> lowercased login -> login.
type Testers = Map<string, Map<string, string>>;

// Reads the testers for the labels on a pull request. A line is a label, a
// colon and one or more logins, # starts a comment:
//
//   target/x86: alice bob  # x86/64: APU2
//
// A login has no colon, so the last one on the line ends the label.
// `invalid` describes what was ignored, for the log.
export function parseTesters(text: string | null, prLabels: string[]): { testers: Testers; invalid: string[] } {
  const testers: Testers = new Map();
  const invalid: string[] = [];
  const onPr = new Map(prLabels.map(label => [label.toLowerCase(), label]));

  for (const raw of (text || '').split('\n')) {
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;

    const colon = line.lastIndexOf(':');
    if (colon === -1) {
      invalid.push(`line without a colon '${line}'`);
      continue;
    }
    const label = onPr.get(line.slice(0, colon).trim().toLowerCase());
    if (label === undefined) continue;

    for (const word of line.slice(colon + 1).split(/\s+/).filter(Boolean)) {
      const login = word.replace(/^@/, '');
      if (!LOGIN_PATTERN.test(login)) {
        invalid.push(`invalid login '${word}' for ${label}`);
        continue;
      }
      if (!testers.has(label)) testers.set(label, new Map());
      testers.get(label)!.set(login.toLowerCase(), login);
    }
  }

  return { testers, invalid };
}

// Lowercased logins an earlier comment of this app pinged. Only the mentions
// that end a '- label: @a @b' line count, not one inside a label.
export function previouslyPinged(comments: any[], appId: number | null): Set<string> {
  const pinged = new Set<string>();
  for (const comment of comments) {
    const body: string = comment.body || '';
    if (!isOwnAppComment(comment, appId) || !body.includes(TESTER_PING_MARKER)) continue;
    for (const line of body.split('\n')) {
      const list = line.startsWith('- ') && line.match(/:((?:\s+@[A-Za-z0-9-]+)+)\s*$/);
      if (!list) continue;
      for (const mention of list[1].matchAll(/@([A-Za-z0-9-]+)/g)) {
        pinged.add(mention[1].toLowerCase());
      }
    }
  }
  return pinged;
}

// Leaves out the lowercased logins in `skip` and lists everyone else once,
// under their first label. Returns null when nobody is left.
export function buildTesterPingComment(testers: Testers, skip: Set<string>): string | null {
  const seen = new Set(skip);
  const lines: string[] = [];
  for (const [label, logins] of [...testers].sort(([a], [b]) => a.localeCompare(b))) {
    const fresh = [...logins].filter(([key]) => !seen.has(key));
    if (!fresh.length) continue;
    for (const [key] of fresh) seen.add(key);
    lines.push(`- ${codeSpan(label)}: ${fresh.map(([, login]) => `@${login}`).join(' ')}`);
  }
  if (!lines.length) return null;

  return [
    'Testing requested. If you have a device on one of these targets, please build this PR, run it and report back here.',
    '',
    ...lines,
    '',
    `To opt in or out, edit \`${TESTERS_PATH}\`.`,
    '',
    TESTER_PING_MARKER
  ].join('\n');
}

// Pages through the whole thread, or throws: without every earlier comment
// there is no telling who was pinged already.
async function listComments(client: GitHubClient, commentsUrl: string, prNumber: number): Promise<any[]> {
  const comments: any[] = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const listed = await client.trackedApiCall<any[]>(`${commentsUrl}?per_page=100&page=${page}`);
    if (listed.code !== 200 || !Array.isArray(listed.data)) {
      throw new Error(`Failed to list comments on #${prNumber} (HTTP ${listed.code})`);
    }
    comments.push(...listed.data);
    if (listed.data.length < 100) return comments;
  }
  throw new Error(`#${prNumber} has too many comments to tell who was pinged already`);
}

async function pingTesters(client: GitHubClient, pr: PullRequestData, testers: Testers, repoFullname: string, appId: number | null): Promise<string> {
  const commentsUrl = `https://api.github.com/repos/${repoFullname}/issues/${pr.number}/comments`;
  const skip = previouslyPinged(await listComments(client, commentsUrl, pr.number), appId);
  if (pr.user?.login) skip.add(pr.user.login.toLowerCase());

  const body = buildTesterPingComment(testers, skip);
  if (!body) return 'Every listed tester was pinged already';

  // One attempt: GitHub may have created the comment although the answer was
  // lost. A redelivery reads the thread again before it posts.
  const posted = await client.trackedApiCall(commentsUrl, 'POST', { body }, undefined, { maxAttempts: 1 });
  if (posted.code !== 201) {
    throw new Error(`Failed to post tester ping on #${pr.number} (HTTP ${posted.code})`);
  }
  return `Pinged testers on #${pr.number}`;
}

export async function handleTesterPingEvent(
  data: unknown,
  token: string,
  repoFullname: string,
  appId: number | null,
  env?: Env,
  tokenMintAttempts = 0
): Promise<Response> {
  if (!isPullRequestPayload(data)) {
    return new Response("Invalid payload: expected pull_request event payload with pull_request object", { status: 400 });
  }

  const subrequestBudget: SubrequestBudget = {
    limit: parseEnvInt(env?.SUBREQUEST_BUDGET_LIMIT, 45),
    reserve: parseEnvInt(env?.SUBREQUEST_RESERVE_HEADROOM, 15),
    used: tokenMintAttempts
  };
  const client = createGitHubClient(token, subrequestBudget);

  // From the default branch, so a pull request cannot change who it pings.
  const defaultBranch = data.repository?.default_branch || "main";
  const files = await graphqlBatchFetchFiles(token, [
    { key: 'config', repoFullname, ref: defaultBranch, path: '.github/formalities.json' },
    { key: 'testers', repoFullname, ref: defaultBranch, path: TESTERS_PATH }
  ], () => { subrequestBudget.used++; });

  const config = readDefaultBranchConfig(files.get('config'), repoFullname, 'tester ping');
  if (!config.enable_tester_ping) {
    return new Response("Tester ping disabled for this repository", { status: 200 });
  }
  const label = (data.label as { name?: string } | undefined)?.name || '';
  if (label.toLowerCase() !== config.tester_ping_label?.trim().toLowerCase()) {
    return new Response("Label is not the tester ping label", { status: 200 });
  }

  const testersFile = files.get('testers');
  if (testersFile?.failed) {
    throw new Error(`${TESTERS_PATH} in ${repoFullname} was lost to a partial GraphQL error, so nobody can be pinged from it`);
  }
  if (testersFile?.exists && testersFile.content === null) {
    throw new Error(`${TESTERS_PATH} in ${repoFullname} is not a text file, so nobody can be pinged from it`);
  }

  const pr = data.pull_request;
  const prLabels = (pr.labels || []).map(l => (typeof l === 'string' ? l : l.name));
  const { testers, invalid } = parseTesters(testersFile?.content ?? null, prLabels);
  for (const problem of invalid) {
    console.warn(`${TESTERS_PATH} in ${repoFullname}: ignoring ${problem}`);
  }
  if (!testers.size) {
    return new Response("Success: No testers listed for the labels on this pull request", { status: 200 });
  }

  try {
    return new Response(`Success: ${await pingTesters(client, pr, testers, repoFullname, appId)}`, { status: 200 });
  } catch (err: any) {
    console.error(`Error pinging testers on #${pr.number}: ${err.message}`);
    return new Response(`Error: ${err.message}`, { status: 502 });
  }
}

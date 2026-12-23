import { collectFileLineChanges } from '../validators.js';
import { getChangedFilesFromPatch } from './patch-utils.ts';

// The commit of the default branch that a release branch commit without a
// cherry-pick line may come from. It only adds advice to the error about the
// missing line, so a commit this cannot place is reported as before.
export interface CherryPickOrigin {
  branch: string;
  sha: string;
  // The one commit there with the same subject. Any other match is a guess.
  sameSubject: boolean;
}

export interface UnmarkedCommit {
  sha: string;
  subject: string;
  patch: string | null;
}

export interface PathHistory {
  branch: string;
  // Newest first, per path.
  commits: Map<string, Array<{ sha: string; subject: string }>>;
}

export interface OriginLookup {
  hasHeadroom: () => boolean;
  probe: (paths: string[]) => Promise<PathHistory>;
}

// One request serves the whole pull request, so it asks about a few files only.
const MAX_PATHS = 6;
const SAFE_BRANCH = /^[A-Za-z0-9._\/-]+$/;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/;
const VERSION_LINE = /^PKG_VERSION[ \t]*:?=[ \t]*(\S+)[ \t\r]*$/;
const REVERT = /\brevert/i;

const plainSubject = (subject: string) => subject.replace(/^\[[^\]]*\]\s*/, '').trim().toLowerCase();

// GitHub cuts a long subject and ends it with an ellipsis.
const isSubject = (listed: string, subject: string) => listed.endsWith('…')
  ? plainSubject(subject).startsWith(plainSubject(listed.slice(0, -1)))
  : plainSubject(listed) === plainSubject(subject);

// Whether a subject names the version as a whole and as the new one: not
// 2.0.12 in 2.0.120, and not 1.1 in "bump 1.1 to 1.2".
function namesVersion(subject: string, version: string): boolean {
  const literal = version.replace(/^v/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![0-9A-Za-z.])v?${literal}(?![0-9A-Za-z]|[._~+-][0-9A-Za-z])(?!\\s*(?:to\\b|->|=>|→))`, 'i').test(subject);
}

// The file whose history is asked for: the Makefile that gets a new version,
// or else the first file the commit changes.
function lookupKey(patch: string): { path: string; version: string | null } | null {
  for (const [path, change] of Object.entries(collectFileLineChanges(patch)) as Array<[string, { added: string[]; deleted: string[] }]>) {
    if (!path.endsWith('/Makefile')) continue;
    const version = (lines: string[]) => lines.map(line => line.match(VERSION_LINE)?.[1]).find(Boolean);
    const set = version(change.added);
    if (set && SAFE_VERSION.test(set) && set !== version(change.deleted)) return { path, version: set };
  }
  const path = getChangedFilesFromPatch(patch)[0];
  return path ? { path, version: null } : null;
}

function findOrigin(subject: string, version: string | null, commits: Array<{ sha: string; subject: string }>): { sha: string; sameSubject: boolean } | null {
  const same = commits.filter(commit => isSubject(commit.subject, subject));
  if (same.length > 0) {
    const reverted = commits.some(commit => REVERT.test(commit.subject) && commit.subject.toLowerCase().includes(plainSubject(subject)));
    return { sha: same[0].sha, sameSubject: same.length === 1 && !reverted };
  }
  if (version === null) return null;
  // The oldest one, because what names the version later follows the update.
  const update = commits.filter(commit => !REVERT.test(commit.subject) && namesVersion(commit.subject, version)).pop();
  return update ? { sha: update.sha, sameSubject: false } : null;
}

export async function findCherryPickOrigins(commits: UnmarkedCommit[], baseBranch: string, lookup: OriginLookup): Promise<Map<string, CherryPickOrigin>> {
  const origins = new Map<string, CherryPickOrigin>();
  const keys = new Map<string, { path: string; version: string | null }>();
  const paths = new Set<string>();
  for (const { sha, patch } of commits) {
    const key = patch ? lookupKey(patch) : null;
    if (!key || (paths.size === MAX_PATHS && !paths.has(key.path))) continue;
    paths.add(key.path);
    keys.set(sha, key);
  }
  if (paths.size === 0 || !lookup.hasHeadroom()) return origins;

  const history = await lookup.probe([...paths]);
  if (history.branch === baseBranch || !SAFE_BRANCH.test(history.branch)) return origins;
  for (const { sha, subject } of commits) {
    const key = keys.get(sha);
    const origin = key && findOrigin(subject, key.version, history.commits.get(key.path) ?? []);
    if (origin) origins.set(sha, { branch: history.branch, ...origin });
  }
  return origins;
}

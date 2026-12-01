import { getFastPkgRoot, isPackageMakefilePath, resolveMakefileVar } from '../validators.js';
import { getChangedFilesFromPatch } from './patch-utils.ts';

// A commit on a release branch without a cherry-pick line, looked up on the
// default branch. Anything the lookup cannot settle stays `unknown`, which
// the caller reports as the missing line it is today.
export type CherryPickOrigin =
  // The default branch has the change: this is the commit to pick.
  | { kind: 'pick'; sha: string; branch: string }
  // The default branch has moved past this version or dropped the package.
  | { kind: 'none'; reason: string }
  // A fix on a package whose version differs there, so it may have no source.
  | { kind: 'maybe'; reason: string }
  | { kind: 'unknown' };

export interface PackageOrigin {
  commits: Array<{ sha: string; subject: string }>;
  defaultMakefile: string | null;
  baseMakefile: string | null;
}

export interface OriginLookup {
  hasHeadroom: () => boolean;
  probe: (roots: string[]) => Promise<{ defaultBranch: string | null; packages: Map<string, PackageOrigin> }>;
}

// Every commit of the pull request, in order. The ones with a cherry-pick
// line are not looked up, but a version they set is the one a later fix in
// the same series applies to.
export interface SeriesCommit {
  sha: string;
  subject: string;
  patch: string | null;
  marked: boolean;
}

// One request serves the whole pull request, so it names a few packages only.
const MAX_ROOTS = 6;
// What ends up in a comment, so nothing but version and path characters.
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+~-]*$/;
const SAFE_ROOT = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;
const UNKNOWN: CherryPickOrigin = { kind: 'unknown' };

// 1 when `a` is newer, -1 when older, 0 when equal, null when the two do not
// compare part by part (a letter against a number, `1.2rc1` against `1.2`).
export function compareVersions(a: string, b: string): number | null {
  const parts = (v: string) => v.replace(/^v/, '').split(/[._-]/);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0';
    const y = pb[i] ?? '0';
    if (!/^\d+$/.test(x) || !/^\d+$/.test(y)) {
      if (x === y) continue;
      return null;
    }
    if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1;
  }
  return 0;
}

function makefileVersion(text: string | null): string | null {
  const version = text === null ? null : resolveMakefileVar(text, 'PKG_VERSION');
  return typeof version === 'string' && SAFE_VERSION.test(version) ? version : null;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentionsVersion = (subject: string, version: string) =>
  new RegExp(`(?<![0-9.])v?${escapeRegex(version)}(?![0-9]|\\.[0-9])`).test(subject);
const normalizeSubject = (subject: string) => subject.replace(/^\[[^\]]*\]\s*/, '').trim().toLowerCase();

// The package roots a commit touches and the version each Makefile is set to,
// or null when a file belongs to no package this can name.
function commitPackages(patch: string): Map<string, string | null> | null {
  const files = getChangedFilesFromPatch(patch);
  const roots = new Map<string, string | null>();
  for (const file of files) {
    if (file.endsWith('/Makefile') && isPackageMakefilePath(file)) roots.set(file.slice(0, -'/Makefile'.length), null);
  }
  for (const file of files) {
    if ([...roots.keys()].some(root => file.startsWith(`${root}/`))) continue;
    const root = getFastPkgRoot(file);
    if (typeof root !== 'string') return null;
    roots.set(root, null);
  }
  if (roots.size === 0 || [...roots.keys()].some(root => !SAFE_ROOT.test(root))) return null;

  let file: string | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).trim().replace(/^b\//, '');
    } else if (file !== null && file.endsWith('/Makefile') && roots.has(file.slice(0, -'/Makefile'.length))) {
      const set = line.match(/^\+PKG_VERSION\s*:?=\s*(\S+)/);
      if (set) roots.set(file.slice(0, -'/Makefile'.length), set[1]);
    }
  }
  return roots;
}

function packageOrigin(root: string, newVersion: string | null, seriesVersion: string | null, subject: string, state: PackageOrigin, branch: string): CherryPickOrigin {
  const onDefault = makefileVersion(state.defaultMakefile);
  if (newVersion !== null) {
    if (!SAFE_VERSION.test(newVersion)) return UNKNOWN;
    // First, because the default branch may have carried this version on its
    // way to a newer one, and that commit is then the one to pick.
    const same = state.commits.find(commit => !/^revert\b/i.test(commit.subject) && mentionsVersion(commit.subject, newVersion));
    if (same) return { kind: 'pick', sha: same.sha, branch };
    if (state.defaultMakefile === null) return { kind: 'none', reason: `\`${branch}\` no longer has \`${root}\`` };
    if (onDefault !== null && compareVersions(onDefault, newVersion) === 1) {
      return { kind: 'none', reason: `\`${branch}\` carries \`${root}\` ${onDefault}, so the update to ${newVersion} has no commit there to pick` };
    }
    return UNKNOWN;
  }
  const same = state.commits.find(commit => normalizeSubject(commit.subject) === normalizeSubject(subject));
  if (same) return { kind: 'pick', sha: same.sha, branch };
  // A directory with no Makefile here either is not a package that was dropped.
  if (state.baseMakefile === null) return UNKNOWN;
  if (state.defaultMakefile === null) return { kind: 'none', reason: `\`${branch}\` no longer has \`${root}\`` };
  const here = seriesVersion !== null
    ? (SAFE_VERSION.test(seriesVersion) ? seriesVersion : null)
    : makefileVersion(state.baseMakefile);
  if (here !== null && onDefault !== null && here !== onDefault) {
    return { kind: 'maybe', reason: `\`${root}\` is at ${here} here and at ${onDefault} on \`${branch}\`` };
  }
  return UNKNOWN;
}

// The strictest answer wins: a commit to pick, then anything unsettled, then
// a fix that may have no source.
const RANK = { pick: 0, unknown: 1, maybe: 2, none: 3 };

export async function resolveCherryPickOrigins(
  series: SeriesCommit[],
  baseBranch: string,
  defaultBranch: string | null,
  lookup: OriginLookup
): Promise<Map<string, CherryPickOrigin>> {
  const commits = series.filter(commit => !commit.marked);
  const origins = new Map<string, CherryPickOrigin>(commits.map(commit => [commit.sha, UNKNOWN]));
  if (defaultBranch !== null && defaultBranch === baseBranch) return origins;

  const perCommit = new Map<string, Map<string, string | null>>();
  const seriesVersions = new Map<string, string>();
  const roots: string[] = [];
  for (const commit of series) {
    const packages = commit.patch ? commitPackages(commit.patch) : null;
    if (packages === null) continue;
    for (const [root, version] of packages) {
      if (version !== null) seriesVersions.set(root, version);
    }
    if (commit.marked) continue;
    const fresh = [...packages.keys()].filter(root => !roots.includes(root));
    if (roots.length + fresh.length > MAX_ROOTS) continue;
    roots.push(...fresh);
    perCommit.set(commit.sha, packages);
  }
  if (roots.length === 0 || !lookup.hasHeadroom()) return origins;

  let answer;
  try {
    answer = await lookup.probe(roots);
  } catch (err: any) {
    console.warn(`Could not ask the default branch where unmarked backports come from: ${err?.message || err}`);
    return origins;
  }
  const branch = answer.defaultBranch;
  if (!branch || branch === baseBranch || !/^[A-Za-z0-9._\/-]+$/.test(branch)) return origins;

  for (const commit of commits) {
    const packages = perCommit.get(commit.sha);
    if (!packages) continue;
    let result: CherryPickOrigin | null = null;
    for (const [root, newVersion] of packages) {
      const state = answer.packages.get(root);
      const origin = state ? packageOrigin(root, newVersion, seriesVersions.get(root) ?? null, commit.subject, state, branch) : UNKNOWN;
      if (result === null || RANK[origin.kind] < RANK[result.kind]) result = origin;
    }
    origins.set(commit.sha, result ?? UNKNOWN);
  }
  return origins;
}

import { GRAPHQL_URL, wasAttemptDeclined } from '../github.js';
import { isStableBaseBranch } from './policy.ts';
import type { GitHubClient } from './github-client.ts';

// One query for the default branch, one for the release branches.
export const ORIGIN_LOOKUP_ATTEMPTS = 2;

// Comparing with a release branch is slow for GitHub, so only the newest ones
// are asked. A fix is picked from the default branch or from a newer release.
const RELEASE_BRANCHES_ASKED = 4;

export interface CommitOrigins {
  // Whether a trusted branch contains the commit. A commit that is missing
  // here is one GitHub gave no answer for.
  onBranch: Map<string, boolean>;
  // Whether the request budget, not GitHub, left an answer out.
  declined: boolean;
}

// Every sha has to be one this repository's API already served: a single
// unknown one makes GitHub fail the whole query.
export async function findCommitOrigins(
  repoFullname: string,
  shas: string[],
  apiCall: GitHubClient['optionalApiCall']
): Promise<CommitOrigins> {
  const onBranch = new Map<string, boolean>();
  const [owner, name] = repoFullname.split('/');

  const ask = async (asked: string[], branches: (compares: string) => string) => {
    const variables: Record<string, string> = { owner, name };
    asked.forEach((sha, i) => { variables[`s${i}`] = sha; });
    const compares = asked.map((_, i) => `c${i}: compare(headRef: $s${i}) { aheadBy }`).join(' ');
    const query = `query($owner: String!, $name: String!, ${asked.map((_, i) => `$s${i}: String!`).join(', ')}) {
  repository(owner: $owner, name: $name) { ${branches(compares)} }
}`;
    const res = await apiCall(GRAPHQL_URL, 'POST', { query, variables });
    const repository = res?.code === 200 ? (res.data as any)?.data?.repository : null;
    return { repository, declined: wasAttemptDeclined(res) };
  };
  // A commit that is no commits ahead of a branch is part of it.
  const contains = (branch: any, i: number): boolean | null => {
    const aheadBy = branch?.[`c${i}`]?.aheadBy;
    return Number.isInteger(aheadBy) ? aheadBy === 0 : null;
  };

  const unique = [...new Set(shas)];
  const first = await ask(unique, compares => `defaultBranchRef { ${compares} }`);
  const elsewhere = unique.filter((sha, i) => {
    const answer = contains(first.repository?.defaultBranchRef, i);
    if (answer) onBranch.set(sha, true);
    return answer === false;
  });
  if (elsewhere.length === 0) return { onBranch, declined: first.declined };

  const second = await ask(elsewhere, compares =>
    `refs(refPrefix: "refs/heads/", query: "openwrt-", first: ${RELEASE_BRANCHES_ASKED}, orderBy: { field: ALPHABETICAL, direction: DESC }) { nodes { name ${compares} } }`);
  const nodes = second.repository?.refs?.nodes;
  if (Array.isArray(nodes)) {
    // A branch GitHub left empty may be the one that has the commit.
    const releases = nodes.filter((node: any) => !node || isStableBaseBranch(node.name));
    elsewhere.forEach((sha, i) => {
      const answers = releases.map((branch: any) => contains(branch, i));
      if (answers.includes(true)) onBranch.set(sha, true);
      else if (!answers.includes(null)) onBranch.set(sha, false);
    });
  }
  return { onBranch, declined: second.declined };
}

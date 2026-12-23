import { parseAndValidateConfig } from '../../types/config.ts';
import { graphqlFetchRepoSetup, ensureLabelExists, DECLINED_ATTEMPT } from '../../github.js';
import { GitHubWriteQueue } from '../../core/github-write-queue.ts';
import { parseEnvInt } from '../../core/utils.ts';
import { createMaintainerResolver } from '../../core/maintainer-resolver.ts';
import { scanCommentList, scanPrComments, incompleteCommentScan } from '../../core/comment-scanner.ts';
import { createFileBatchLoader } from '../../core/file-batch-loader.ts';
import { createGitHubClient } from '../../core/github-client.ts';
import {
  IGNORED_USERS,
  MAINTAINER_ASSOCIATIONS,
  findOverrides,
  CHERRY_PICK_MARKER,
  isProtectedHeadBranch
} from '../../core/policy.ts';
import type { Env, SubrequestBudget } from '../../types/env.ts';
import {
  isIssueCommentPayload,
  isPullRequestPayload,
  type PullRequestData,
  type GitHubApiResponse,
  type CommitData,
  type GitHubUser,
  type PullRequestEventPayload,
  type IssueCommentEventPayload
} from '../../types/github.ts';
import type { FormalitiesConfig } from '../../types/config.ts';
import type { FileBatchLoader } from '../../core/file-batch-loader.ts';
import type { GitHubClient } from '../../core/github-client.ts';
import type { CommentScanResult } from '../../core/comment-scanner.ts';

export interface PullRequestContext {
  prNumber: number;
  prTitle: string;
  prBody: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  baseSha: string;
  isBackportPr: boolean;
  repoFullname: string;
  token: string;
  client: GitHubClient;
  config: FormalitiesConfig;
  configError: string | null;
  configPartial: boolean;
  // The repository's own settings, and the labeler rules, could not be read at
  // all - not "are not there". Every check below ran on the defaults, so what
  // reads them has to report itself unchecked instead of answering for rules
  // this repository may well have written differently.
  configUnread: boolean;
  labelerUnread: boolean;
  reviewRulesUnread: boolean;
  existingLabels: Set<string> | null;
  labelerText: string | null;
  reviewRulesText: string | null;
  commits: CommitData[];
  commitsCount: number;
  commitScanCapped: boolean;
  commitsPagingCapped: boolean;
  fileBatchLoader: FileBatchLoader;
  action: string;
  prData: PullRequestData;
  startPrPatchFetch: () => Promise<GitHubApiResponse<string>>;
  getCommentsScanWithRetry: () => Promise<CommentScanResult>;
  // Both answer null when the permission lookup itself failed; null is not
  // false (see createMaintainerResolver).
  isMaintainerUser: (user: GitHubUser | null | undefined, assoc?: string | null) => Promise<boolean | null>;
  isAuthorMaintainer: (bodyRequestsBypass: boolean) => Promise<boolean | null>;
  bodyRequestsCherryPickBypass: boolean;
  branchCheckViolated: boolean;
  bypassBranchCheck: boolean;
  branchCheckError: string | null;
  branchCheckWarning: string | null;
  branchCheckOutputText: string;
}

export interface LivePrState {
  livePr: any;
  branchMoved: boolean;
  verdictMoved: boolean;
}

const livePrStateCache = new WeakMap<object, Promise<LivePrState>>();

export function fetchLivePrState(ctx: PullRequestContext): Promise<LivePrState> {
  let cached = livePrStateCache.get(ctx);
  if (!cached) {
    cached = (async () => {
      const { prData, prNumber, repoFullname, headSha, headBranch, baseBranch, baseSha, client } = ctx;
      // Set only when the re-read never happened for want of budget. A
      // re-read that happened and failed is a different thing: the payload
      // still describes the pull request the event was sent for.
      let liveStateUnread = false;
      let livePr: any = prData || {};

      if (typeof client?.optionalApiCall === 'function') {
        const hasReserveForClosingWrites = client?.budget
          ? (client.budget.limit - client.budget.used >= 6)
          : false;
        const canCheckLiveState = (typeof client?.hasHeadroom === 'function')
          ? (client.hasHeadroom() || hasReserveForClosingWrites)
          : true;

        if (!canCheckLiveState) {
          liveStateUnread = true;
          console.warn(`Skipping live PR state check for #${prNumber}: no API budget headroom left. Treating PR as moved to preserve check-run writes.`);
        } else {
          const prUrl = prData?.url || `https://api.github.com/repos/${repoFullname}/pulls/${prNumber}`;
          const isBudgetExhausted = typeof client?.hasHeadroom === 'function' && !client.hasHeadroom();
          const apiCall = (isBudgetExhausted && typeof client?.trackedApiCall === 'function')
            ? client.trackedApiCall
            : client.optionalApiCall;
          const liveRes = await apiCall(prUrl);
          if (liveRes && liveRes.code >= 200 && liveRes.code < 300 && liveRes.data) {
            if (Array.isArray(liveRes.data.labels) || liveRes.data.head || liveRes.data.base) {
              livePr = { ...prData, ...liveRes.data };
            }
          } else {
            console.warn(`Failed to re-read current PR state for #${prNumber}; falling back to the state the event payload carries`);
          }
        }
      }

      const prClosed = Boolean(livePr?.state && livePr.state !== 'open');
      if (prClosed) {
        console.warn(`Skipping PR operations: PR #${prNumber} is no longer open (state: ${livePr.state})`);
      }

      // A re-read that could not be made at all says nothing about the pull
      // request, so it stays suppressed. A re-read that failed leaves the
      // payload, which is as good as the event that triggered this run: the
      // labels and the comment it describes are still worth writing.
      const branchMoved = liveStateUnread || prClosed ||
        Boolean(livePr.head?.sha && headSha && livePr.head.sha !== headSha) ||
        Boolean(livePr.head?.ref && headBranch && livePr.head.ref !== headBranch) ||
        Boolean(livePr.base?.ref && baseBranch && livePr.base.ref !== baseBranch) ||
        Boolean(livePr.base?.sha && baseSha && livePr.base.sha !== baseSha);
      const verdictMoved = branchMoved ||
        Boolean(livePr.body !== undefined && prData?.body !== undefined && livePr.body !== prData.body);

      return { livePr, branchMoved, verdictMoved };
    })();
    livePrStateCache.set(ctx, cached);
  }
  return cached;
}

export type ContextResult =
  | { kind: 'response'; response: Response }
  | { kind: 'context'; context: PullRequestContext };

export async function loadPullRequestContext(
  data: PullRequestEventPayload | IssueCommentEventPayload,
  _event: string,
  env: Env,
  token: string,
  repoFullname: string,
  appId: number | null,
  tokenMintAttempts: number
): Promise<ContextResult> {
  const subrequestBudget: SubrequestBudget = {
    limit: parseEnvInt(env.SUBREQUEST_BUDGET_LIMIT, 45),
    reserve: parseEnvInt(env.SUBREQUEST_RESERVE_HEADROOM, 15),
    used: tokenMintAttempts
  };

  const client = createGitHubClient(token, subrequestBudget);
  const isMaintainerUser = createMaintainerResolver(repoFullname, token, subrequestBudget);

  let prData: PullRequestData;

  if (isIssueCommentPayload(data)) {
    const prNumberFromIssue = data.issue.number;
    if (!prNumberFromIssue) {
      console.error("Webhook processing failed: Missing pull request number in issue_comment payload.");
      return { kind: 'response', response: new Response("Missing pull request number", { status: 400 }) };
    }

    // A failed lookup (null) runs the checks only for a comment with an
    // override, which the scan then reports as unverified. Any other comment
    // would cost a full run for as long as the lookup keeps failing.
    const commenter = await isMaintainerUser(data.comment?.user, data.comment?.author_association);
    const commentOverrides = findOverrides(data.comment?.body);
    const carriesOverride = commentOverrides.branch || commentOverrides.cherryPick;
    if (commenter === false || (commenter === null && !carriesOverride)) {
      return { kind: 'response', response: new Response("Ignored non-maintainer issue comment", { status: 200 }) };
    }

    const prUrl = `https://api.github.com/repos/${repoFullname}/pulls/${prNumberFromIssue}`;
    const prRes = await client.trackedApiCall<PullRequestData>(prUrl);
    if (!prRes || prRes.code !== 200 || !prRes.data) {
      throw new Error(`Failed to fetch PR details from ${prUrl} (HTTP ${prRes?.code})`);
    }

    if (prRes.data.state === 'closed') {
      return { kind: 'response', response: new Response(`Ignored comment on ${prRes.data.merged ? 'merged' : 'closed'} pull request #${prNumberFromIssue}`, { status: 200 }) };
    }
    prData = prRes.data;
  } else if (isPullRequestPayload(data)) {
    prData = data.pull_request;
  } else {
    return { kind: 'response', response: new Response("Invalid payload for pull request context", { status: 400 }) };
  }

  const prAuthor = prData.user?.login || 'unknown';
  const senderType = prData.user?.type || 'User';

  if (IGNORED_USERS.map(u => u.toLowerCase()).includes(prAuthor.toLowerCase()) || senderType === 'Bot') {
    if (prAuthor.toLowerCase().startsWith('dependabot') && (data.action === 'opened')) {
      const currentPrLabels = new Set(
        (prData.labels || []).map((l: any) => (typeof l === 'string' ? l : l.name).toLowerCase())
      );
      const headRef = prData.head?.ref || '';
      const dependabotLabels = [
        { name: 'dependencies', color: '0366d6', description: 'Pull requests that update a dependency file' }
      ];

      if (headRef.includes('/github_actions/') || headRef.includes('/github-actions/')) {
        dependabotLabels.push(
          { name: 'GitHub/CI',      color: 'e6a742', description: 'Pull requests/issues for GitHub, CI and related stuff' },
          { name: 'github_actions', color: '2088ff', description: 'Pull requests that update GitHub Actions code' }
        );
      }
      if (headRef.includes('/npm_and_yarn/')) {
        dependabotLabels.push(
          { name: 'javascript', color: 'f1e05a', description: 'Pull requests that update Javascript code' }
        );
      }

      const labelsToEnsure = dependabotLabels.filter(lbl => !currentPrLabels.has(lbl.name.toLowerCase()));

      if (labelsToEnsure.length > 0) {
        const prNumber = prData.number || 0;
        // Both writes count every attempt they make and stop retrying once
        // only the reserve is left: this path has no check-run to protect,
        // but it shares the invocation's subrequest cap with nothing to spare
        // either, and a counter that cannot refuse would retry past it.
        const queue = new GitHubWriteQueue(prNumber);

        // The label listing is not fetched on this path, so the create is
        // blind and the 422 GitHub answers for a label that already exists is
        // silenced rather than logged as an error. An empty set creates just
        // as blindly, and records which of the creates the API confirmed: a
        // refused one must answer the webhook 502, not 200.
        const confirmedLabels = new Set<string>();
        for (const lbl of labelsToEnsure) {
          queue.enqueue(`ensure label "${lbl.name}"`, async () => {
            const chargedBefore = client.budget.used;
            const created = await ensureLabelExists(token, repoFullname, lbl.name, lbl.color, lbl.description, confirmedLabels, client.countOptionalAttempt);
            // Nothing charged means nothing was sent: the counter declined the
            // attempt to keep the reserve. That is this worker's decision, so
            // it is reported as a request never made rather than as a create
            // GitHub refused.
            if (!created && client.budget.used === chargedBefore) return DECLINED_ATTEMPT;
            return (created || confirmedLabels.has(lbl.name.toLowerCase())) ? { code: 200 } : { code: 502 };
          });
        }

        if (prNumber) {
          const prLabelUrl = `https://api.github.com/repos/${repoFullname}/issues/${prNumber}/labels`;
          queue.enqueue('apply Dependabot labels', () =>
            client.optionalApiCall(prLabelUrl, 'POST', { labels: labelsToEnsure.map(l => l.name) })
          );
        }

        const writeError = await queue.execute();
        if (writeError) {
          return { kind: 'response', response: writeError };
        }
      }
    }
    return { kind: 'response', response: new Response(`Success: Ignored PR from bot/system user (@${prAuthor})`, { status: 200 }) };
  }

  const baseBranch = prData.base.ref;
  const headBranch = prData.head.ref;
  const prNumber = prData.number;
  const prTitle = prData.title || '';
  const prBody = prData.body || '';
  const headSha = prData.head.sha;
  const baseSha = prData.base.sha;
  const isBackportPr = /^(stable|openwrt-)/.test(baseBranch) || /^\[\d{2}\.\d{2}\]/.test(prTitle);

  const fileBatchLoader = createFileBatchLoader({
    token,
    repoFullname,
    headRepoFullname: prData.head?.repo?.full_name,
    subrequestBudget,
    countOptionalAttempt: client.countOptionalAttempt,
    graphqlChunkSize: parseEnvInt(env.GRAPHQL_CHUNK_SIZE, 50, 1),
    initialBaseSha: baseSha
  });

  let prPatchPromise: Promise<GitHubApiResponse<string>> | null = null;
  const startPrPatchFetch = (): Promise<GitHubApiResponse<string>> => {
    if (prPatchPromise === null) {
      const prUrl = prData.url || `https://api.github.com/repos/${repoFullname}/pulls/${prNumber}`;
      prPatchPromise = client.trackedApiCall<string>(prUrl, 'GET', null, 'application/vnd.github.patch');
    }
    return prPatchPromise;
  };
  if ((prData.commits || 1) > 1) {
    void startPrPatchFetch();
  }

  const setup = await graphqlFetchRepoSetup(
    token,
    repoFullname,
    baseBranch,
    '.github/formalities.json',
    '.github/labeler.yml',
    () => { subrequestBudget.used++; },
    prNumber
  );

  // parseAndValidateConfig answers the defaults, with no error, for a null
  // text - which is the right answer for a repository that ships no config and
  // the wrong one for a config GitHub would not serve.
  const labelerUnread = Boolean(setup.labelerFailed);
  const reviewRulesUnread = Boolean(setup.rulesFailed);
  if (setup.configFailed) {
    console.warn(`Repository config .github/formalities.json in ${repoFullname} could not be read, so every check below ran with its default setting: the checks that read it report themselves unchecked rather than passing or failing on settings this repository may not have.`);
  }
  if (labelerUnread) {
    console.warn(`Labeler rules .github/labeler.yml in ${repoFullname} could not be read, so no label was derived from them. This is not a repository without labeler rules.`);
  }

  const { config, error: parseError, partial: configPartial } = parseAndValidateConfig(setup.configText);
  const configError = setup.configNotText ? 'it is not a text file' : parseError;
  if (configError) {
    console.warn(`Repository config .github/formalities.json in ${repoFullname}: ${configPartial ? 'the fields named below fell back to their defaults, the rest of the file was used' : 'could not be used at all, falling back to the defaults'}: ${configError}`);
  }
  // A file that does not parse says as little about the repository's rules as
  // one GitHub would not serve.
  const configUnread = Boolean(setup.configFailed) || Boolean(configError && !configPartial);

  const commits = setup.commits || [];
  const commitsCount = setup.commitsTotal || commits.length;
  if (!Array.isArray(commits) || commits.length === 0) {
    throw new Error(`GraphQL setup fetch returned no commits for PR #${prNumber} in ${repoFullname}. Aborting validation to prevent premature pass.`);
  }
  const commitScanCapped = commitsCount > commits.length;
  const commitsPagingCapped = Boolean(setup.commitsPagingCapped);

  let fetchCommentsPromise: Promise<CommentScanResult> | null = null;
  let fetchCommentsRetried = false;

  // The comments came with the setup query. The one thing they cannot settle
  // on their own is whether a Formality Check comment left by some GitHub App
  // is this app's: GraphQL's viewerDidAuthor should say so under the
  // installation token, but until that has been seen in production a thread
  // where it denies such a comment is listed through REST instead, which
  // names the app outright. A thread longer than one page takes that road too.
  const inlineComments = setup.comments as any[] | null;
  const inlineCommentsSuffice = Array.isArray(inlineComments) && !inlineComments.some((c: any) =>
    c.user?.type === 'Bot' && c.viewer_did_author !== true && (c.body || '').startsWith('## Formality Check:'));

  const getCommentsScan = (): Promise<CommentScanResult> => {
    if (fetchCommentsPromise === null) {
      fetchCommentsPromise = inlineCommentsSuffice
        ? scanCommentList(inlineComments, isMaintainerUser, appId).catch(() => incompleteCommentScan())
        : scanPrComments(repoFullname, prNumber, token, client.countOptionalAttempt, isMaintainerUser, appId, client.hasHeadroom).catch(() => incompleteCommentScan());
    }
    return fetchCommentsPromise;
  };

  const getCommentsScanWithRetry = async (): Promise<CommentScanResult> => {
    const result = await getCommentsScan();
    // A scan that stopped because the budget ran out is not a transient
    // failure: running it again would spend the very headroom it stopped to
    // protect, and end the same way.
    if (!result.incomplete || fetchCommentsRetried || !client.hasHeadroom()) {
      return result;
    }
    fetchCommentsRetried = true;
    fetchCommentsPromise = null;
    return getCommentsScan();
  };

  const branchCheckViolated = !!config.check_branch && isProtectedHeadBranch(headBranch);
  if (config.enable_comments || isBackportPr || branchCheckViolated) {
    void getCommentsScan();
  }

  if (!Array.isArray(commits)) {
    throw new Error(`Expected commits list to be an array, but received: ${typeof commits}`);
  }

  const association = (prData.author_association || 'NONE').toUpperCase();
  const { branch: bodyRequestsBranchBypass, cherryPick: bodyRequestsCherryPickBypass } = findOverrides(prBody);

  // Resolved on demand, like the comment scan above: for an outside
  // contributor the answer costs a subrequest (see createMaintainerResolver),
  // so it is only worth asking when the description actually carries an
  // override. Without one the association alone decides, which at most picks
  // the wording of the hint printed with the failure.
  const isAuthorMaintainer = (bodyRequestsBypass: boolean) => bodyRequestsBypass
    ? isMaintainerUser(prData.user, association)
    : Promise.resolve(MAINTAINER_ASSOCIATIONS.includes(association));

  // Asked before the upstream patches of a long backport spend the budget. The
  // resolver remembers the answer for the cherry-pick rule.
  if (isBackportPr && bodyRequestsCherryPickBypass && config.check_cherry_pick && config.check_cherry_pick !== 'disabled' &&
      commits.some((c: any) => !CHERRY_PICK_MARKER.test(c.commit?.message || ''))) {
    void isAuthorMaintainer(true).catch(() => null);
  }

  let bypassBranchCheck = false;
  let branchCheckError: string | null = null;
  let branchCheckWarning: string | null = null;
  let branchCheckOutputText = '';

  if (config.check_branch) {
    if (isProtectedHeadBranch(headBranch)) {
      const isMaintainer = await isAuthorMaintainer(bodyRequestsBranchBypass);
      const scanResult = await getCommentsScanWithRetry();
      bypassBranchCheck = scanResult.hasBranchBypassComment || (bodyRequestsBranchBypass && isMaintainer === true);
      // An override whose author's write access GitHub would not confirm: not
      // honoured, and not absent either. The description carries one as often
      // as a comment does, and both ask the same unanswered question.
      const overrideUnverified = scanResult.branchOverrideUnverified ||
        (bodyRequestsBranchBypass && isMaintainer === null);

      if (bypassBranchCheck) {
        branchCheckOutputText = `⚠️ Pull request originates from protected branch \`${headBranch}\` but was allowed via override command\n\n`;
      } else if (configUnread) {
        // Whether this repository enables the rule at all was unreadable, so
        // the default that filled in for it cannot carry a verdict.
        branchCheckWarning = `Pull request originates from protected branch \`${headBranch}\`, but \`.github/formalities.json\` could not be read, so whether this repository enables the targeting rule is unknown. The rule was left unchecked rather than reported as a failure.`;
        branchCheckOutputText = `⚠️ Could not check the origin branch of the pull request: this repository's own setting for the rule was unreadable\n\n`;
      } else if (scanResult.incomplete || overrideUnverified) {
        // The override is what the pull request would be waved through with,
        // and this run could not read it: either the thread stopped short, or
        // the author's write access could not be checked. Failing the pull
        // request on that evidence is exactly what the override exists to
        // prevent, so the violation is reported as unchecked and the check-run
        // goes neutral.
        branchCheckWarning = scanResult.incomplete
          ? `Pull request originates from protected branch \`${headBranch}\`, but the comment thread could not be read in full, so an \`[allow branch]\` override may have been missed. The targeting rule was left unchecked rather than reported as a failure.`
          : `Pull request originates from protected branch \`${headBranch}\`, and the \`[allow branch]\` override it carries was left by a user whose write access could not be verified, so the override was not honoured. The targeting rule was left unchecked rather than reported as a failure.`;
        branchCheckOutputText = `⚠️ Could not check whether the pull request from \`${headBranch}\` was allowed via override command\n\n`;
      } else {
        let errorMsg = `### PR Targeting Violation\n- Pull requests must originate from a dedicated feature branch. Cannot use \`${headBranch}\` directly.`;
        if (isMaintainer) {
          errorMsg += ` (Use \`[allow branch]\` in PR description or comment to override this check)`;
        } else {
          errorMsg += ` (A maintainer can override this check by commenting \`[allow branch]\` on this PR)`;
        }
        branchCheckError = errorMsg;
        branchCheckOutputText = `❌ Pull request must originate from a feature branch\n       Reason: Target branch \`${headBranch}\` used as origin.\n\n`;
      }
    } else {
      branchCheckOutputText = `✅ Pull request originates from a dedicated feature branch (\`${headBranch}\`)\n\n`;
    }
  }

  return {
    kind: 'context',
    context: {
      prNumber,
      prTitle,
      prBody,
      baseBranch,
      headBranch,
      headSha,
      baseSha,
      isBackportPr,
      repoFullname,
      token,
      client,
      config,
      configError,
      configPartial,
      configUnread,
      labelerUnread,
      reviewRulesUnread,
      existingLabels: setup.labels,
      labelerText: setup.labelerText,
      reviewRulesText: setup.rulesText,
      commits,
      commitsCount,
      commitScanCapped,
      commitsPagingCapped,
      fileBatchLoader,
      action: data.action || '',
      prData,
      startPrPatchFetch,
      getCommentsScanWithRetry,
      isMaintainerUser,
      isAuthorMaintainer,
      bodyRequestsCherryPickBypass,
      branchCheckViolated,
      bypassBranchCheck,
      branchCheckError,
      branchCheckWarning,
      branchCheckOutputText
    }
  };
}

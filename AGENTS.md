# Working in this repository

For coding agents and for people new to the code. [README.md](README.md) says what the bot does, and [docs/](docs/) lists every check and every configuration key.

## Build and test

The Worker lives in `cloudflare-worker/` and has no production dependencies. Keep it that way.

```sh
cd cloudflare-worker
npm ci
npm test
npm run typecheck
```

`npm test` and `npm run typecheck` must both pass on every commit of a series, not only on the last one. Use Node 24 or newer, as CI does. The tests run the `.ts` files in Node as they are. Node only strips the types and does not compile TypeScript, so use only syntax that can be stripped: no `enum`, no `namespace`, no parameter properties.

Every push to `main` is deployed to production once the tests pass. There is no staging, so try a change on real pull requests first, from the root of the repository:

```sh
node scripts/replay-pr.mjs openwrt/packages 31530
node scripts/stale-dryrun.mjs openwrt/packages openwrt/routing
```

The first runs the whole handler on one pull request and the second runs the stale scan. Both read through the GitHub CLI, under your login and not the app's, and print what the bot would write, without writing it. Add `--json` to compare two versions of the bot.

## Layout

*   `src/index.js` verifies the webhook and routes it.
*   `src/handlers/pull-request/` is the pull request flow: `context`, `patches`, `validation` and `report`, then `label-sync`, `comment-report` and `check-run-report`.
*   `src/validators.js` holds the rules.
*   `src/github.js` is the only file that talks to GitHub. `src/core/github-client.ts` counts its requests and `src/core/github-write-queue.ts` sends the writes at the end.
*   `src/stale.js` is the scheduled cleanup. `src/issue-labeller.js` and `src/handlers/issues.ts` handle issues.
*   `src/handlers/tester-ping.ts` mentions the testers of a labeled pull request.
*   `test/validators/` tests the rules by topic. `test/core/` tests the handlers and `src/core/`, and `test/scripts/` the replay scripts. `test/github-mocks.js` stands in for GitHub.

## Limits

The Worker runs on the Cloudflare free plan, which allows 50 requests to other hosts per invocation and little CPU time.

*   Every request to GitHub is counted, through the client from `createGitHubClient` or through `onAttempt`. A retry counts too.
*   A request the bot can do without goes through `optionalApiCall`, which declines it when the budget runs low.
*   Do not add a request per commit or per file. Extend an existing GraphQL query where you can.
*   Do not build a regular expression from text a contributor controls, such as a commit message, a diff or a file name. Compare it as plain text or escape it first. Patterns from the repository's own configuration are fine.
*   Put a cap on whatever grows with the size of the pull request.

## When the bot cannot tell

*   A check that could not read its input reports `neutral`, shown as *Partially checked*. It never reports a pass.
*   A comment, a mention or a label cannot be taken back. When a read fails, the bot leaves them alone and does not guess.
*   Configuration comes from the branch the pull request targets or from the default branch, never from the head of the pull request. A pull request must not be able to switch off its own checks.

## What the bot writes

*   A finding says what is wrong and how to fix it.
*   Text from a pull request can mention people or break the markup. Print it in a code span, the way the issue labeller does, or only after checking it against a safe set of characters.
*   A new or changed finding goes into `docs/checks.md`. A new configuration key gets its default in `DEFAULT_CONFIG` and a row in `docs/configuration.md`, and `test/docs.test.js` compares the two. Its allowed values go into `ALLOWED_VALUES_BY_FIELD`.

## Tests

*   A change in behaviour comes with a test that fails without it.
*   New tests use made-up people and devices, such as `John Doe <john@doe.com>`.

## Commits

*   One topic per commit, with the subject `component: what changed`. `git log` shows the components in use.
*   The body says why, in a few sentences wrapped at 72 characters.
*   Every commit ends with a `Signed-off-by:` line that carries the real name and address of the person who submits it.
*   Few comments in the code. A comment says why, not what.
*   Reuse a helper that exists before adding one.

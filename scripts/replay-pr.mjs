#!/usr/bin/env node
// Runs the whole webhook handler on a real pull request and prints what the
// bot would write, without writing it:
//
//   node scripts/replay-pr.mjs <owner/repo> <number> [action] [--bot=<login>] [--json]
//
// `action` is the pull_request action to replay and defaults to
// `synchronize`. The worker ignores the actions it does not handle, and an
// `edited` is replayed as an edit of the description.
//
// Reads go to GitHub through `gh`, under your login and not the app's. Every
// write is recorded instead of sent. The comments of the app named by `--bot`
// (`openwrt` by default) are read as the bot's own, as they are under the
// app's token. `--json` prints the whole result, to compare two versions of
// the bot.
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { parseArgs } from 'node:util';
import { REPO_NAME, abortRun, createReplay, parseGhResponse, runGh } from './lib/github-replay.mjs';

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { bot: { type: 'string', default: 'openwrt' }, json: { type: 'boolean', default: false } } });
} catch {}
const [repo, number, action = 'synchronize'] = args?.positionals || [];
if (!REPO_NAME.test(repo || '') || !/^[1-9][0-9]*$/.test(number || '')) {
  console.error('usage: node scripts/replay-pr.mjs <owner/repo> <number> [action] [--bot=<login>] [--json]');
  process.exit(2);
}

const read = path => {
  const { out, err } = runGh(['api', '--include', path]);
  const answer = parseGhResponse(out);
  if (!answer) abortRun(`GET /${path}: no answer from the GitHub CLI. ${err.trim() || 'Is it installed?'}`);
  if (answer.status !== 200) abortRun(`GET /${path} answered HTTP ${answer.status}.`);
  return JSON.parse(answer.body);
};
const pr = read(`repos/${repo}/pulls/${number}`);
const repoInfo = read(`repos/${repo}`);

const env = {
  WEBHOOK_SECRET: 'replay',
  APP_ID: '1',
  PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  DEPLOY_HASH: 'replay',
  DEPLOY_DATE: 'replay'
};
const payload = JSON.stringify({
  action,
  number: pr.number,
  pull_request: pr,
  ...(action === 'edited' ? { changes: { body: { from: '' } } } : {}),
  repository: { full_name: repo, default_branch: repoInfo.default_branch },
  installation: { id: 1 },
  sender: pr.user
});
const signature = 'sha256=' + createHmac('sha256', env.WEBHOOK_SECRET).update(payload).digest('hex');

const replay = createReplay({ abort: abortRun, botLogin: args.values.bot, appId: Number(env.APP_ID) });
const worker = (await import(new URL('../cloudflare-worker/src/index.js', import.meta.url))).default;
const response = await replay.run(() => worker.fetch(new Request('http://localhost/webhook', {
  method: 'POST',
  headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': signature },
  body: payload
}), env, {}));

// A failed run is no result, also for whoever only reads the exit code.
if (!response.ok) process.exitCode = 1;

const result = { repo, number: pr.number, action, status: response.status, answer: await response.text(), ...replay.summary() };
if (args.values.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`${repo}#${number} "${pr.title.slice(0, 60)}" draft=${pr.draft} action=${action}`);
  console.log(`response ${result.status}: ${result.answer.slice(0, 100)}`);
  console.log(`reads ${result.reads}, writes ${result.writes.length}, comments read as the bot's own ${result.ownComments}`);
  for (const failed of result.failedReads) console.log(`  read failed: ${failed}`);
  for (const w of result.writes) {
    const what = w.path.endsWith('/check-runs') ? `${w.body.name} -> ${w.body.conclusion}`
      : w.body?.labels ? `labels ${JSON.stringify(w.body.labels)}`
      : w.body?.body ? `comment, ${w.body.body.length} characters: ${w.body.body.split('\n')[0]}`
      : w.body ? JSON.stringify(w.body).slice(0, 80) : '';
    console.log(`  ${w.method} ${w.path.replace(`/repos/${repo}`, '')} ${what}`);
  }
}

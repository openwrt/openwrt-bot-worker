#!/usr/bin/env node
// Runs the scheduled stale scan against real repositories and prints what it
// would write, without writing it:
//
//   node scripts/stale-dryrun.mjs <owner/repo>... [--json]
//
// Reads go to GitHub through `gh`, under your login and not the app's. Every
// write is recorded instead of sent. `--json` prints the whole result.
//
// That login cannot list where the app is installed, so the script pretends
// it is installed on the repositories you name and nowhere else. A real run
// shares one request budget between all of its repositories, so it can stop
// earlier than this one does.
import { generateKeyPairSync } from 'node:crypto';
import { parseArgs } from 'node:util';
import { REPO_NAME, abortRun, createReplay } from './lib/github-replay.mjs';

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean', default: false } } });
} catch {}
const repos = args?.positionals || [];
if (repos.length === 0 || !repos.every(repo => REPO_NAME.test(repo))) {
  console.error('usage: node scripts/stale-dryrun.mjs <owner/repo>... [--json]');
  process.exit(2);
}

const replay = createReplay({
  abort: abortRun,
  simulate: (method, path) => {
    if (method !== 'GET') return null;
    if (path === '/app/installations') return [{ id: 1, account: { login: 'simulated' } }];
    if (path === '/installation/repositories') return { total_count: repos.length, repositories: repos.map(full_name => ({ full_name })) };
    return null;
  }
});
const { handleScheduled } = await import(new URL('../cloudflare-worker/src/stale.js', import.meta.url));
await replay.run(() => handleScheduled({
  APP_ID: '1',
  PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
}));

const result = { repos, ...replay.summary() };
if (args.values.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`reads ${result.reads}, writes ${result.writes.length}`);
  for (const failed of result.failedReads) console.log(`  read failed: ${failed}`);
  for (const w of result.writes) {
    const comment = typeof w.body?.body === 'string' ? w.body.body : null;
    console.log(`  ${w.method} ${w.path}${comment === null && w.body ? ' ' + JSON.stringify(w.body) : ''}`);
    if (comment !== null) console.log(comment.replace(/^/gm, '      '));
  }
}

import { globToRegex } from '../labeler.js';

export const REVIEW_RULES_PATH = '.github/llm-review-rules.md';

const RULE_TAG = 'formality-rule';
const RULE_KEYS = new Set(['files', 'added', 'message', 'level']);
// Literal matching only, and bounded: neither a pattern from the file nor a
// huge diff may take the run past its CPU limit.
const MAX_RULES = 20;
const MAX_ADDED_STRINGS = 80;
const MAX_SCANNED_CHARS = 200000;
// `**` becomes `.*`, and three of them on a long path backtrack for seconds.
const MAX_GLOB_WILDCARDS = 2;
const MAX_PATH_CHARS = 300;
const LOCATIONS_SHOWN = 3;
const MBOX_ENVELOPE = /^From [0-9a-f]{40} /;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const FENCE = /^(`{3,}|~{3,})(.*)$/;
const LINKABLE_PATH = /^[A-Za-z0-9._+\/-]+$/;

export interface ReviewRule {
  line: number;
  files: RegExp[];
  added: string[];
  message: string;
  level: 'warning' | 'error';
}

export interface ReviewRuleSet {
  rules: ReviewRule[];
  problems: string[];
}

const closesFence = (line: string, fence: string) =>
  line.length >= fence.length && [...line].every(c => c === fence[0]);

export function parseReviewRules(text: string | null | undefined): ReviewRuleSet {
  const rules: ReviewRule[] = [];
  const problems: string[] = [];
  if (!text) return { rules, problems };
  const lines = text.split('\n');
  let addedStrings = 0;

  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].trim().match(FENCE);
    // As in Markdown, a backtick fence cannot have a backtick after it, so
    // prose that starts with an inline code span opens nothing.
    if (!open || (open[1][0] === '`' && open[2].includes('`'))) continue;
    const fence = open[1];
    const at = i + 1;
    // Any other code block is skipped whole, so an example of the syntax
    // inside one is not taken for a rule.
    if (open[2].trim().split(/\s+/)[0].toLowerCase() !== RULE_TAG) {
      for (i++; i < lines.length && !closesFence(lines[i].trim(), fence); i++);
      if (i === lines.length) problems.push(`The code block at line ${at} of \`${REVIEW_RULES_PATH}\` is never closed, so no rule after it was checked.`);
      continue;
    }

    const fields: Record<string, string[]> = {};
    const errors: string[] = [];
    let closed = false;
    for (i++; i < lines.length; i++) {
      const line = lines[i].trim();
      if (closesFence(line, fence)) {
        closed = true;
        break;
      }
      if (line === '' || line.startsWith('#')) continue;
      const colon = line.indexOf(':');
      const key = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : '';
      const value = colon > 0 ? line.slice(colon + 1).trim() : '';
      if (!RULE_KEYS.has(key)) {
        errors.push(`line ${i + 1} is not one of files, added, message or level`);
      } else if (value === '') {
        errors.push(`its ${key} on line ${i + 1} is empty`);
      } else {
        (fields[key] ??= []).push(value);
      }
    }

    if (!closed) errors.push('it is never closed');
    if (!fields.files) errors.push('it names no files');
    if (fields.files?.some(glob => glob.split('**').length - 1 > MAX_GLOB_WILDCARDS)) errors.push(`a files glob uses \`**\` more than ${MAX_GLOB_WILDCARDS} times`);
    if (!fields.added) errors.push('it names no added text');
    if (fields.message?.length !== 1) errors.push('it needs exactly one message');
    const level = fields.level?.[0] ?? 'warning';
    if ((fields.level?.length ?? 0) > 1 || (level !== 'warning' && level !== 'error')) {
      errors.push('its level must be warning or error');
    }
    if (errors.length > 0) {
      problems.push(`The rule at line ${at} of \`${REVIEW_RULES_PATH}\` was not checked: ${errors.join(', ')}.`);
      continue;
    }
    addedStrings += fields.added.length;
    if (rules.length === MAX_RULES || addedStrings > MAX_ADDED_STRINGS) {
      problems.push(`The rules from line ${at} of \`${REVIEW_RULES_PATH}\` on were not checked: the bot reads at most ${MAX_RULES} rules with ${MAX_ADDED_STRINGS} \`added\` lines between them.`);
      break;
    }
    rules.push({
      line: at,
      files: fields.files.map(glob => globToRegex(glob)),
      added: fields.added,
      message: fields.message[0],
      level: level as 'warning' | 'error'
    });
  }
  return { rules, problems };
}

function patchPath(header: string): string | null {
  // git puts a tab after a path that has a space in it.
  let path = header.replace(/[\t\r]+$/, '');
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  if (path === '/dev/null') return null;
  return path.startsWith('b/') ? path.slice(2) : path;
}

// Calls `onLine` for every line a patch adds. Only the hunks of a `diff --git`
// section count, each read by the line counts in its header, and in a mailbox
// patch only the sections after the `---` that ends the commit message: a
// diff quoted in a message is not code. Stops when `onLine` answers false.
function eachAddedLine(patch: string, onLine: (path: string, line: number, text: string) => boolean): void {
  let inMessage = false;
  let inFile = false;
  let path: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;
  for (const raw of patch.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const lead = raw.charCodeAt(0);
      if (lead === 45 /* - */) {
        oldLeft--;
      } else if (lead === 43 /* + */) {
        newLeft--;
        if (path !== null && !onLine(path, newLine, raw.slice(1))) return;
        newLine++;
      } else if (lead !== 92 /* \ */) {
        oldLeft--;
        newLeft--;
        newLine++;
      }
      continue;
    }
    if (MBOX_ENVELOPE.test(raw)) {
      inMessage = true;
      inFile = false;
      path = null;
    } else if (inMessage) {
      if (raw === '---') inMessage = false;
    } else if (raw.startsWith('diff --git ')) {
      inFile = true;
      path = null;
    } else if (!inFile) {
      continue;
    } else if (raw.startsWith('+++ ')) {
      path = patchPath(raw.slice(4));
    } else {
      const hunk = raw.match(HUNK_HEADER);
      if (hunk) {
        oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
        newLine = Number(hunk[2]);
        newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
      }
    }
  }
}

export interface ReviewRuleHit {
  sha: string | null;
  path: string;
  line: number;
}

export interface ReviewRuleMatches {
  applied: Set<ReviewRule>;
  hits: Map<ReviewRule, ReviewRuleHit[]>;
  capped: boolean;
}

// `inherited` is the upstream commit of a backport. A line it added as well
// is the backport carrying it over, so it is not reported. Lines are counted,
// so a copy the backport adds on top of it still is.
export function matchReviewRules(
  rules: ReviewRule[],
  commits: Array<{ sha: string | null; patch: string; inherited?: string | null }>
): ReviewRuleMatches {
  const applied = new Set<ReviewRule>();
  const hits = new Map<ReviewRule, ReviewRuleHit[]>();
  // Per path, its rules and one expression of all their `added` strings. A
  // line is tried against that first, which costs a fraction of trying every
  // string, and it is literals only, so it runs in linear time.
  const byPath = new Map<string, { rules: ReviewRule[]; any: RegExp } | null>();
  const anyOf = new Map<string, RegExp>();
  const rulesFor = (path: string) => {
    let entry = byPath.get(path);
    if (entry === undefined) {
      const list = path.length > MAX_PATH_CHARS ? [] : rules.filter(rule => rule.files.some(re => re.test(path)));
      const key = list.map(rule => rule.line).join(',');
      if (list.length > 0 && !anyOf.has(key)) {
        anyOf.set(key, new RegExp(list.flatMap(rule => rule.added).map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')));
      }
      entry = list.length > 0 ? { rules: list, any: anyOf.get(key) as RegExp } : null;
      byPath.set(path, entry);
      list.forEach(rule => applied.add(rule));
    }
    return entry;
  };
  let budget = MAX_SCANNED_CHARS;

  for (const { sha, patch, inherited } of commits) {
    const carried = new Map<string, number>();
    if (inherited) {
      eachAddedLine(inherited, (path, _line, text) => {
        const entry = rulesFor(path);
        if (entry === null) return true;
        budget -= text.length + 1;
        if (entry.any.test(text)) {
          const key = `${path}\n${text}`;
          carried.set(key, (carried.get(key) || 0) + 1);
        }
        return budget > 0;
      });
    }
    eachAddedLine(patch, (path, line, text) => {
      const entry = rulesFor(path);
      if (entry === null) return true;
      budget -= text.length + 1;
      if (budget <= 0) return false;
      if (!entry.any.test(text)) return true;
      if (carried.size > 0) {
        const key = `${path}\n${text}`;
        const left = carried.get(key) || 0;
        if (left > 0) {
          carried.set(key, left - 1);
          return true;
        }
      }
      for (const rule of entry.rules) {
        if (!rule.added.some(s => text.includes(s))) continue;
        let list = hits.get(rule);
        if (!list) hits.set(rule, list = []);
        list.push({ sha, path, line });
      }
      return true;
    });
    if (budget <= 0) return { applied, hits, capped: true };
  }
  return { applied, hits, capped: false };
}

export interface ReviewRuleDetail {
  sha: string | null;
  commitPatch: string | null;
  upstreamPatch?: string | null;
  skip?: boolean;
}

export interface ReviewRuleReport {
  errors: string[];
  warnings: string[];
  notices: string[];
  successes: string[];
  incomplete: boolean;
}

// A file name is the pull request's own text, so one that could close the
// link around it is not printed.
function locationText(hit: ReviewRuleHit, repoFullname: string): string {
  const name = LINKABLE_PATH.test(hit.path) ? `${hit.path}:${hit.line}` : `line ${hit.line} of a file with an unusual name`;
  if (!hit.sha) return name;
  return `[${name}](https://github.com/${repoFullname}/blob/${hit.sha}/${hit.path.split('/').map(encodeURIComponent).join('/')}#L${hit.line})`;
}

export function validateReviewRules(
  details: ReviewRuleDetail[],
  ruleSet: ReviewRuleSet,
  repoFullname: string,
  ref: string
): ReviewRuleReport {
  const report: ReviewRuleReport = { errors: [], warnings: [], notices: [], successes: [], incomplete: false };
  if (ruleSet.rules.length === 0) return report;

  const items = details.filter(item => !item.skip);
  const unread = items.filter(item => !item.commitPatch);
  if (unread.length > 0) {
    report.notices.push(`The repository rules were not checked against ${unread.length} commit${unread.length === 1 ? '' : 's'} whose diff could not be read.`);
    report.incomplete = true;
  }

  const { applied, hits, capped } = matchReviewRules(
    ruleSet.rules,
    items.filter(item => item.commitPatch).map(item => ({ sha: item.sha, patch: item.commitPatch as string, inherited: item.upstreamPatch }))
  );
  if (capped) {
    report.notices.push('The repository rules were not checked against every added line: the diff is larger than this check scans in one run.');
    report.incomplete = true;
  }

  const rulesUrl = `https://github.com/${repoFullname}/blob/${ref.split('/').map(encodeURIComponent).join('/')}/${REVIEW_RULES_PATH}`;
  for (const [rule, list] of hits) {
    const shown = list.slice(0, LOCATIONS_SHOWN).map(hit => locationText(hit, repoFullname)).join(', ');
    const more = list.length > LOCATIONS_SHOWN ? ` and ${list.length - LOCATIONS_SHOWN} more` : '';
    const text = `- ${rule.message} Found in ${shown}${more}. See [the rule](${rulesUrl}#L${rule.line}).`;
    (rule.level === 'error' ? report.errors : report.warnings).push(text);
  }
  if (applied.size > 0 && hits.size === 0 && !report.incomplete) {
    const rules = applied.size === 1 ? 'the repository rule that applies' : `the ${applied.size} repository rules that apply`;
    report.successes.push(`✅ No added line breaks ${rules} to the changed files`);
  }
  return report;
}

// Whether a rule can apply to any of these files, so that a diff the run
// could not split is only a gap when a rule would have read it.
export const reviewRulesCover = (ruleSet: ReviewRuleSet, files: string[]) =>
  files.some(file => file.length <= MAX_PATH_CHARS && ruleSet.rules.some(rule => rule.files.some(re => re.test(file))));

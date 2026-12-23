import { normalizePath } from '../labeler.js';

export const REVIEW_RULES_PATH = '.github/llm-review-rules.md';

const RULE_TAG = 'formality-rule';
const RULE_KEYS = new Set(['files', 'added', 'message', 'level']);
// Literal matching only, and bounded: neither a pattern from the file nor a
// huge diff may take the run past its CPU limit.
const MAX_RULES = 20;
const MAX_ADDED_STRINGS = 80;
const MAX_SCANNED_CHARS = 200000;
const LOCATIONS_SHOWN = 3;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const FENCE = /^(`{3,}|~{3,})(.*)$/;
const LINKABLE_PATH = /^[A-Za-z0-9._+\/-]+$/;

export interface ReviewRule {
  line: number;
  files: Array<(segments: string[]) => boolean>;
  added: string[];
  message: string;
  level: 'warning' | 'error';
}

export interface ReviewRuleSet {
  rules: ReviewRule[];
  problems: string[];
}

// Walks the text once and returns only to the last star, which can take one
// more item. `least` is how many items a star has to take.
function matchesStars<T>(
  pattern: ArrayLike<T>, text: ArrayLike<string>, star: T, least: number,
  same: (wanted: T, item: string) => boolean
): boolean {
  let p = 0;
  let t = 0;
  let afterStar = -1;
  let taken = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === star) {
      afterStar = ++p;
      taken = t += least;
    } else if (p < pattern.length && same(pattern[p], text[t])) {
      p++;
      t++;
    } else if (afterStar !== -1) {
      p = afterStar;
      t = ++taken;
    } else {
      return false;
    }
  }
  while (least === 0 && p < pattern.length && pattern[p] === star) p++;
  return p === pattern.length;
}

// One segment of a glob, with the text before its first wildcard to turn most
// names away at once.
interface GlobSegment {
  text: string;
  start: string;
}

const ANY_SEGMENTS: GlobSegment = { text: '**', start: '' };
const sameChar = (wanted: string, char: string) => wanted === char || wanted === '?';
const sameSegment = (wanted: GlobSegment, name: string) => wanted.start === wanted.text
  ? name === wanted.text
  : name.startsWith(wanted.start) && matchesStars(wanted.text, name, '*', 0, sameChar);

// The globs of labeler.yml, against a path split at its slashes. As a regular
// expression, a few stars and a long name take hundreds of milliseconds.
export function globMatcher(glob: string): (segments: string[]) => boolean {
  const pattern = (normalizePath(glob) as string).split(/\/+/)
    .map(text => text === '**' ? ANY_SEGMENTS : { text, start: text.replace(/[*?].*$/, '') });
  return segments => matchesStars(pattern, segments, ANY_SEGMENTS, 1, sameSegment);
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
      files: fields.files.map(globMatcher),
      added: fields.added,
      message: fields.message[0],
      level: level as 'warning' | 'error'
    });
  }
  return { rules, problems };
}

// Calls `onLine` for every line a commit's patch adds. Only a file header
// names the file, a line of a hunk can say `+++ b/<path>` as well. Stops when
// `onLine` answers false.
function eachAddedLine(patch: string, onLine: (path: string, line: number, text: string) => boolean): void {
  let path: string | null = null;
  let inHeader = false;
  let newLine = 0;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      path = null;
      inHeader = true;
    } else if (inHeader && raw.startsWith('+++ b/')) {
      path = raw.slice(6).replace(/\r$/, '');
    } else if (path === null) {
      continue;
    } else if (raw.startsWith('@@')) {
      inHeader = false;
      newLine = Number(raw.match(HUNK_HEADER)?.[1] ?? 0);
    } else if (raw.startsWith('+')) {
      if (!onLine(path, newLine, raw.slice(1))) return;
      newLine++;
    } else if (!raw.startsWith('-') && !raw.startsWith('\\')) {
      newLine++;
    }
  }
}

export interface ReviewRuleHit {
  sha: string;
  path: string;
  line: number;
}

// Every hit counts, but only the ones the report shows are kept.
export interface ReviewRuleHits {
  count: number;
  shown: ReviewRuleHit[];
}

export interface ReviewRuleMatches {
  applied: Set<ReviewRule>;
  hits: Map<ReviewRule, ReviewRuleHits>;
  capped: boolean;
}

// `inherited` is the upstream commit of a backport. A line it added as well
// is the backport carrying it over, so it is not reported. Lines are counted,
// so a copy the backport adds on top of it still is.
export function matchReviewRules(
  rules: ReviewRule[],
  commits: Array<{ sha: string; patch: string; inherited?: string | null }>
): ReviewRuleMatches {
  const applied = new Set<ReviewRule>();
  const hits = new Map<ReviewRule, ReviewRuleHits>();
  // Per path, its rules and one expression of all their `added` strings. A
  // line is tried against that first, which costs a fraction of trying every
  // string, and it is literals only, so it runs in linear time.
  const byPath = new Map<string, { rules: ReviewRule[]; any: RegExp } | null>();
  const anyOf = new Map<string, RegExp>();
  const rulesFor = (path: string) => {
    let entry = byPath.get(path);
    if (entry === undefined) {
      const segments = path.split('/');
      const list = rules.filter(rule => rule.files.some(matches => matches(segments)));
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
        let found = hits.get(rule);
        if (!found) hits.set(rule, found = { count: 0, shown: [] });
        found.count++;
        if (found.shown.length < LOCATIONS_SHOWN) found.shown.push({ sha, path, line });
      }
      return true;
    });
    if (budget <= 0) return { applied, hits, capped: true };
  }
  return { applied, hits, capped: false };
}

export interface ReviewRuleDetail {
  sha: string;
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
// link around it is neither printed nor linked.
function locationText(hit: ReviewRuleHit, repoFullname: string): string {
  if (!LINKABLE_PATH.test(hit.path)) return `line ${hit.line} of a file with an unusual name`;
  return `[\`${hit.path}:${hit.line}\`](https://github.com/${repoFullname}/blob/${hit.sha}/${hit.path.split('/').map(encodeURIComponent).join('/')}#L${hit.line})`;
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
  for (const [rule, { count, shown }] of hits) {
    const places = shown.map(hit => locationText(hit, repoFullname)).join(', ');
    const more = count > shown.length ? ` and ${count - shown.length} more` : '';
    const text = `- ${rule.message} Found in ${places}${more}. See [the rule](${rulesUrl}#L${rule.line}).`;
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
  files.map(file => file.split('/')).some(segments => ruleSet.rules.some(rule => rule.files.some(matches => matches(segments))));

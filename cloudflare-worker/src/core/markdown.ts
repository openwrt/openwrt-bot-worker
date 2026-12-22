// Text by the author of a pull request or an issue ends up in reports the bot
// posts under its own name. These keep such text from acting as markdown.

const CODE_SPAN_MAX = 200;

// A code span around text the reporter wrote, on one line because a span
// cannot cross a blank line. Its fence is one backtick longer than any run
// inside, so neither can end it early and let an @mention out of it.
export function codeSpan(value: unknown): string {
  // A lone CR ends a line in markdown as well.
  const flat = String(value).replace(/\s*[\r\n]\s*/g, ' ').trim();
  const text = flat.length > CODE_SPAN_MAX ? `${flat.slice(0, CODE_SPAN_MAX)}…` : flat;
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = /^`|`$/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

// The only links a report makes itself: the commit a section is about, a line
// of a file in the same repository and the pages some findings refer to.
const OWN_LINK_MAX = 600;
const OWN_PAGES = [
  'https://openwrt.org/submitting-patches)',
  'https://github.com/openwrt/openwrt/blob/main/.github/llm-review-rules.md)'
];
// A browser resolves `..` in a link, also an encoded one, and would leave the
// repository.
const FILE_LINE = /^(?!(?:.*\/)?(?:\.|%2e){1,2}\/)[\w.%\/~!*'-]+#L\d+\)$/i;

function escapeInline(text: string, isOwnLink: (target: string) => boolean): string {
  return text
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    // An empty comment splits the mention for GitHub and stays out of sight.
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9])/g, '@<!-- -->')
    // The target is looked at, not consumed: it can hold the start of a link.
    .replace(/\]\(/g, (link, at, whole) => {
      if (!whole.startsWith('https://', at + 2)) return ']&#40;';
      const target = whole.slice(at + 2, at + 2 + OWN_LINK_MAX);
      return isOwnLink(target.slice(0, target.indexOf(')') + 1)) ? link : ']&#40;';
    });
}

function escapeLine(line: string, isOwnLink: (target: string) => boolean): string {
  if (!/[<@&`]|\]\(/.test(line)) return line;
  // Where the backtick runs of each length start. A code span ends at the next
  // run as long as the one that opened it, and only outside of a span does a
  // backslash take the backtick after it out of play.
  const runs = new Map<number, number[]>();
  for (const run of line.matchAll(/`+/g)) {
    const starts = runs.get(run[0].length);
    if (starts) starts.push(run.index); else runs.set(run[0].length, [run.index]);
  }

  let out = '';
  let plainFrom = 0;
  const next = new Map<number, number>();
  const token = /\\[\s\S]|`+/g;
  for (let match = token.exec(line); match; match = token.exec(line)) {
    if (match[0].startsWith('\\')) continue;
    const length = match[0].length;
    const starts = runs.get(length) || [];
    let at = next.get(length) || 0;
    while (at < starts.length && starts[at] < token.lastIndex) at++;
    next.set(length, at);
    // Left alone, a run without a partner would pair with one on a later line
    // of the same paragraph and turn the spans there inside out.
    if (at === starts.length) {
      out += escapeInline(line.slice(plainFrom, match.index), isOwnLink) + '&#96;'.repeat(length);
      plainFrom = token.lastIndex;
      continue;
    }
    const end = starts[at] + length;
    out += escapeInline(line.slice(plainFrom, match.index), isOwnLink) + line.slice(match.index, end);
    plainFrom = end;
    token.lastIndex = end;
  }
  return out + escapeInline(line.slice(plainFrom), isOwnLink);
}

// Escapes HTML, mentions and links in an assembled report. Its code spans, the
// diffs some findings show and its own links stay as they are.
export function escapeReport(text: string, repoFullname: string): string {
  const commits = `https://github.com/${repoFullname}/commit/`;
  const files = `https://github.com/${repoFullname}/blob/`;
  const isOwnLink = (target: string) => OWN_PAGES.includes(target) ||
    (target.startsWith(commits) && /^\w+\)$/.test(target.slice(commits.length))) ||
    (target.startsWith(files) && FILE_LINE.test(target.slice(files.length)));

  let inDiff = false;
  return text.replace(/\r+/g, ' ').split('\n').map(line => {
    if (inDiff) {
      if (line.trim() === '```') inDiff = false;
      return line;
    }
    if (/^ *```diff$/.test(line)) {
      inDiff = true;
      return line;
    }
    return escapeLine(line, isOwnLink);
  }).join('\n');
}

// --- FILE HEADERS OF A GIT PATCH ---

const DIFF_LINE = 'diff --git ';

// Where each file's part starts. No line of a hunk starts with a letter, so
// once the commit message is gone only git writes such a line.
function diffStarts(text: string): number[] {
  const starts: number[] = [];
  if (text.startsWith(DIFF_LINE)) starts.push(0);
  for (let at = text.indexOf(`\n${DIFF_LINE}`); at !== -1; at = text.indexOf(`\n${DIFF_LINE}`, at + 1)) starts.push(at + 1);
  return starts;
}

// The header of each file: from its `diff --git` line to its first hunk.
// Past that a line can say anything, `+++ b/<path>` included.
function headerRanges(text: string): Array<[number, number]> {
  const starts = diffStarts(text);
  let hunk = -1;
  return starts.map((start, i) => {
    const next = i + 1 < starts.length ? starts[i + 1] : text.length;
    if (hunk < start && hunk !== text.length) {
      hunk = text.indexOf('\n@@', start);
      if (hunk === -1) hunk = text.length;
    }
    return [start, Math.min(hunk, next)];
  });
}

export function getFileHeaders(text: string): string[] {
  return headerRanges(text).map(([start, end]) => text.slice(start, end));
}

// `a/<path> b/<path>` is only ambiguous when a path contains ` b/`, and git
// writes the same path twice unless the file was renamed.
export function parseDiffLine(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith(`${DIFF_LINE}a/`)) return null;
  const names = line.slice(DIFF_LINE.length).replace(/\r$/, '');
  const half = (names.length - 1) / 2;
  if (Number.isInteger(half) && names.startsWith(' b/', half) && names.slice(2, half) === names.slice(half + 3)) {
    return { oldPath: names.slice(2, half), newPath: names.slice(2, half) };
  }
  const split = names.indexOf(' b/');
  return split === -1 ? null : { oldPath: names.slice(2, split).trim(), newPath: names.slice(split + 3).trim() };
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

// Git puts a path with a byte outside printable ASCII in quotes and writes
// the byte as an octal escape. Null for a path that is not UTF-8 or that
// would break the header line it is written back to.
function unquotePath(quoted: string): string | null {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (const [token, octal, letter] of quoted.matchAll(/\\([0-3][0-7]{2})|\\(.)|[^\\]+/g)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (letter) {
      if (!(letter in ESCAPES)) return null;
      bytes.push(ESCAPES[letter]);
    } else for (const byte of encoder.encode(token)) bytes.push(byte);
  }
  let path: string;
  try {
    path = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
  return /[\x00-\x1f\x7f\x85\u2028\u2029]/.test(path) ? null : path;
}

const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
const QUOTED_DIFF_LINE = new RegExp(`^diff --git (?:${QUOTED}|([^"]+)) (?:${QUOTED}|([^"]+))$`);
const QUOTED_NAME_LINE = new RegExp(`^(---|\\+\\+\\+|rename from|rename to|copy from|copy to) ${QUOTED}\\t?$`);

function plainHeaderLine(line: string): string | null {
  if (line.startsWith(DIFF_LINE) && line.includes('"')) {
    const match = line.match(QUOTED_DIFF_LINE);
    if (!match) return null;
    const oldPath = match[1] === undefined ? match[2] : unquotePath(match[1]);
    const newPath = match[3] === undefined ? match[4] : unquotePath(match[3]);
    return oldPath === null || newPath === null ? null : `${DIFF_LINE}${oldPath} ${newPath}`;
  }
  const match = line.match(QUOTED_NAME_LINE);
  if (match) {
    const path = unquotePath(match[2]);
    return path === null ? null : `${match[1]} ${path}`;
  }
  // Git ends these two lines with a tab when the path has a space in it.
  return /^(?:---|\+\+\+) .*\t$/.test(line) ? line.slice(0, -1) : line;
}

export interface PlainPatch {
  text: string;
  // Files whose name cannot be written plainly, so no check sees them.
  unreadFiles: number;
}

// The same patch with every path in its file headers written plainly, the
// one form the checks read.
export function plainPaths(patch: string): PlainPatch {
  // A regular expression's `^` also matches after these three, and the checks
  // would take the rest of such a line for the next file.
  const text = patch.replace(/[\r\u2028\u2029](?=diff --git )/g, ' ');
  const parts: string[] = [];
  let unreadFiles = 0;
  let copied = 0;
  for (const [start, end] of headerRanges(text)) {
    const header = text.slice(start, end);
    if (!header.includes('"') && !header.includes('\t')) continue;
    const lines = header.split('\n').map(plainHeaderLine);
    if (lines.includes(null)) {
      unreadFiles++;
      continue;
    }
    parts.push(text.slice(copied, start), lines.join('\n'));
    copied = end;
  }
  return { text: parts.length === 0 ? text : parts.join('') + text.slice(copied), unreadFiles };
}

export function quotesDiff(message: string | null | undefined): boolean {
  return (message || '').includes(DIFF_LINE);
}

// The lines of the message that look like the start of a file once git has
// written it into the patch: the first paragraph joined into the subject and
// trailing blanks gone. Git takes only these characters for blank.
function quotedDiffLines(message: string): string[] {
  const lines = message.split('\n').map(line => line.replace(/[ \t\r]+$/, ''));
  const subject = lines.findIndex(line => line !== '');
  const body = lines.indexOf('', subject);
  return body === -1 ? [] : lines.slice(body).filter(line => line.startsWith(DIFF_LINE));
}

// One commit's patch without its message, which can quote a diff of its own.
// The patch does not say where the message ends. The message does, and the
// number of files GitHub counts has to agree. Null when they do not, because
// a wrong guess would drop a part of the real diff.
export function dropCommitMessage(patch: string, commit: { commit?: { message?: string }; changed_files?: number | null }): string | null {
  if (!patch.startsWith('From ')) return patch;
  const headersEnd = patch.search(/\r?\n\r?\n/);
  if (headersEnd === -1) return patch;
  const starts = diffStarts(patch);
  const message = commit.commit?.message || '';
  const quoted = quotesDiff(message) ? quotedDiffLines(message) : [];
  if (quotesDiff(message)) {
    const inPatch = quoted.every((line, i) => patch.startsWith(`${line}\n`, starts[i] ?? patch.length));
    if (!inPatch || starts.length - quoted.length !== commit.changed_files) return null;
  }
  const start = starts[quoted.length];
  return `${patch.slice(0, headersEnd)}\n\n---\n${start === undefined ? '' : patch.slice(start)}`;
}

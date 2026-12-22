import { SPDX_LICENSE_IDS, SPDX_EXCEPTION_IDS, SPDX_DEPRECATED } from './spdx-licenses.js';
import { getChangedFilesFromPatch as parseChangedFiles, getPresentFilesFromPatch as parsePresentFiles, splitMboxPatch } from './core/patch-utils.ts';
import { parseDiffLine } from './core/patch-headers.ts';
import { isStableBaseBranch } from './core/policy.ts';
export { splitMboxPatch };

// The grammar of a commit subject prefix: a package name (`bash`, `lua5.4`),
// a repository file (`CONTRIBUTING.md`, `README.md`, `feeds.conf.default`,
// `rules.mk`, `.gitignore`), or a source tree path with subdirectories
// (`tools/cmake`, `toolchain/musl`, `.github/workflows`), followed by `: `.
// Defined once and reused by every place that has to recognize one, so the
// subject check and the revert parser cannot drift apart again.
//
// The grammar is written so that no two parts of it can match the same
// character: a word is alphanumeric runs joined by non-empty `_+-` runs, and
// `.` and `/` only ever separate. An earlier spelling put `[a-zA-Z0-9]+` next
// to `[a-zA-Z0-9_+-]*`, which let both consume the same letters - every
// alphanumeric run then had as many parses as it had characters, multiplied
// per dotted segment and again by the `(?:...)+` in the strip pattern. One
// call on the 70-character subject
// `lua5.1.foo.bar.baz.qux.quux.corge.grault.garply.waldo.fred.plugh.xyzzy`
// cost seconds of CPU against the Worker's 10 ms budget, so the invocation
// died before any check-run was written. The language is unchanged.
const SUBJECT_PREFIX_WORD = '[a-zA-Z0-9]+(?:[_+-]+[a-zA-Z0-9]+)*\\+*';
const SUBJECT_PREFIX_SEGMENT = `\\.?${SUBJECT_PREFIX_WORD}(?:\\.${SUBJECT_PREFIX_WORD})*`;
export const SUBJECT_PREFIX_SOURCE = `${SUBJECT_PREFIX_SEGMENT}(?:\\/${SUBJECT_PREFIX_SEGMENT})*: `;
const SUBJECT_PREFIX_RE = new RegExp(`^${SUBJECT_PREFIX_SOURCE}`);
const SUBJECT_PREFIX_STRIP_RE = new RegExp(`^(?:${SUBJECT_PREFIX_SOURCE})+\\s*`);

// Subject prefixes that stand for the whole tree rather than for one package.
// `treewide: ` is what openwrt/packages uses for a change applied everywhere;
// four of its merged commits spell it `tree-wide: `.
const TREEWIDE_SUBJECT_ENTITIES = new Set(['treewide', 'tree-wide']);

// The word after the prefix is a verb and starts in lower case, but a name
// keeps its spelling: a word with a second capital, a digit or `_` (`USXGMII`,
// `DTS`, `ES6`, `OpenWrt`, `VM_MESSAGEFILE`) is not a capitalised verb.
function startsWithCapitalisedVerb(text) {
  return /^[A-Z][^A-Z\d_]*$/.test(text.match(/^\S*/)[0]);
}

// A full name is two or more words, or one Han, Hangul or Kana word of two or
// more characters. Words may be separated by commas or be quoted nicknames, and
// one parenthesised group may close the name. Each part starts on a character
// no other part can, so the match stays linear in the name's length.
const NAME_WORD = `(?:[\\p{L}'.-]+|"[\\p{L}\\d._-]+"|'[\\p{L}._-]*\\d[\\p{L}\\d._-]*')`;
const NAME_CJK = '[\\p{sc=Han}\\p{sc=Hangul}\\p{sc=Hiragana}\\p{sc=Katakana}\\u30FC]{2,}';
const NAME_GROUP = " \\([\\p{L}\\d'.,-]+(?: [\\p{L}\\d'.,-]+)*\\)";
const NAME_RE = new RegExp(`^(?<words>${NAME_WORD}(?:,? ${NAME_WORD})+|${NAME_CJK})(?:${NAME_GROUP})?$`, 'u');
const NAME_PLAIN_WORD_RE = /^[\p{L}'.-]+$/u;
const NAME_LETTER_RE = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}]/u;

export function isValidName(name) {
  const words = NAME_RE.exec(name)?.groups?.words;
  return words !== undefined &&
    words.split(/,? /).some(word => NAME_PLAIN_WORD_RE.test(word) && NAME_LETTER_RE.test(word));
}

export function isNoreplyEmail(email) {
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const domain = parts[1].toLowerCase();
  return domain === 'noreply.github.com' || domain === 'users.noreply.github.com';
}

/**
 * Extracts the target entity (package name, tool name, or file) from a commit subject prefix.
 * For paths ('tools/cmake: ', 'package/libs/libnl-tiny: '), extracts the last path segment ('cmake', 'libnl-tiny').
 * For chained prefixes ('ci: labeler: '), extracts the target prefix ('labeler').
 * For files with an extension ('CONTRIBUTING.md: ', 'rules.mk: '), includes both the full filename and the base name.
 * Returns an array of string tokens to be ignored when checking for duplicate bodies.
 */
export function extractSubjectEntity(subject) {
  if (typeof subject !== 'string') return [];
  const match = subject.match(SUBJECT_PREFIX_STRIP_RE);
  if (!match) return [];

  const rawPrefix = match[0].replace(/:\s*$/, '');
  const prefixes = rawPrefix.split(/:\s+/).filter(Boolean);
  const targetPrefix = prefixes[prefixes.length - 1];
  const lastSegment = targetPrefix.split('/').pop();
  if (!lastSegment) return [];

  const entities = new Set([lastSegment]);
  const extMatch = lastSegment.match(/^(.+)\.([a-zA-Z]+)$/);
  if (extMatch) {
    entities.add(extMatch[1]);
  }
  return Array.from(entities);
}

export function getNormalizedText(str, entities) {
  let cleaned = str.toLowerCase();
  if (entities) {
    const list = Array.isArray(entities) ? entities : [entities];
    for (const entity of list) {
      if (entity) {
        cleaned = cleaned.replaceAll(entity.toLowerCase(), '');
      }
    }
  }
  // Remove common list bullet markers and generic words
  cleaned = cleaned.replace(/^[\s\-*+•#]+/, '');
  // Remove leading 'v' before a digit (e.g., v1.2 -> 1.2, but keep words like version)
  cleaned = cleaned.replace(/\bv(?=\d)/g, '');
  // Remove all non-alphanumeric characters
  return cleaned.replace(/[^a-z0-9]/g, '');
}

export function isVirtuallyIdentical(subject, body, entities) {
  const normSubject = getNormalizedText(subject, entities);
  const normBody = getNormalizedText(body, entities);

  // 1. Direct or substring matching
  if (normSubject === normBody || 
      (normBody.includes(normSubject) && normBody.length < normSubject.length + 20) || 
      (normSubject.includes(normBody) && normSubject.length < normBody.length + 20)) {
    return true;
  }

  // 2. Token-based synonym/meaningless body check
  const genericWords = new Set([
    'bump', 'bumps', 'bumped',
    'update', 'updates', 'updated',
    'upgrade', 'upgrades', 'upgraded',
    'newest', 'latest', 'new', 'old', 'current', 'currently', 'recent', 'available',
    'from', 'to', 'the', 'a', 'an', 'and', 'or', 'in', 'of', 'for', 'with', 'by', 'on', 'at', 'it', 'its',
    'version', 'versions', 'v', 'cli', 'package', 'packages', 'release', 'releases', 'revision', 'revisions',
    // Qualifiers that describe the kind of release without saying what changed
    'upstream', 'downstream', 'stable', 'maintenance', 'point', 'minor', 'major',
    'bugfix', 'bugfixes', 'hotfix', 'hotfixes', 'fix', 'fixes', 'bug', 'bugs',
    'source', 'sources', 'tarball', 'changes', 'changelog',
    'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
    'about', 'again', 'all', 'any', 'both', 'each', 'few', 'more', 'other', 'some', 'such', 'than', 'too', 'very',
    'just', 'only', 'then', 'here', 'there', 'when', 'where', 'why', 'how', 'this'
  ]);

  const entityWords = new Set();
  const entityList = Array.isArray(entities) ? entities : (entities ? [entities] : []);
  for (const entity of entityList) {
    if (entity) {
      entityWords.add(entity.toLowerCase());
      entity.toLowerCase().split(/[-_.]/).forEach(w => {
        if (w) entityWords.add(w);
      });
    }
  }

  // Split body into lowercase alphanumeric tokens
  const bodyTokens = body.toLowerCase()
    .replace(/[^a-z0-9\s.-]/g, '') // Keep dots and hyphens/dashes for version numbers or compound words
    .split(/\s+/);

  let hasMeaningfulWord = false;
  for (let token of bodyTokens) {
    token = token.trim();
    if (!token) continue;
    // Strip trailing period or comma from token
    token = token.replace(/[.,]$/, '');
    
    if (entityWords.has(token)) continue;
    if (genericWords.has(token)) continue;
    // Check if version number (e.g. 29.6.1, v2.0, 2026.27, etc.)
    if (/^v?\d+(?:[.-]\d+)*$/.test(token)) continue;

    // If it is any other word, it is considered meaningful
    hasMeaningfulWord = true;
    break;
  }

  return !hasMeaningfulWord;
}

// `git revert` builds the subject from the reverted commit verbatim as
// `Revert "<original subject>"`, reverting a revert nests the wrapper another
// level, and OpenWrt also uses a prefixed `<pkg>: Revert "<original>"` variant.
// None of these can satisfy the regular subject rules - the package prefix sits
// inside the quotes, `Revert` is capitalized, and the wrapper eats into the
// length budget - and the author cannot rewrite the quoted part without losing
// the reference to the commit being reverted.
// Returns { prefix, original, depth } for a revert subject, null otherwise.
export function parseRevertSubject(subject) {
  if (typeof subject !== 'string') return null;

  // `(?:<name>: )*` also covers `tools/cmake: ` and chained `toolchain: binutils: ` prefixes.
  const outer = subject.trim().match(new RegExp(`^((?:${SUBJECT_PREFIX_SOURCE})*)[Rr]evert "(.+)"$`));
  if (!outer) return null;

  let original = outer[2];
  let depth = 1;
  let nested;
  while ((nested = original.match(/^[Rr]evert "(.+)"$/))) {
    original = nested[1];
    depth++;
  }

  return { prefix: outer[1], original, depth };
}

// Besides the subject, `git revert` records the commit being undone in the body
// as `This reverts commit <sha>.`; the revert button on GitHub references the
// reverted pull request instead. Requiring one of the two ties the relaxed
// revert rules to a commit that really is a revert, rather than to any subject
// that happens to be shaped like one. Read line by line, as a multiline `^\s*`
// over the whole body was quadratic on blank lines, and only as far as the
// reference can be.
const REVERT_BODY_CHARS = 8192;

export function hasRevertReference(body) {
  if (typeof body !== 'string') return false;
  // A line cut short by the limit could end where a reference would.
  const head = body.length > REVERT_BODY_CHARS ? body.slice(0, body.lastIndexOf('\n', REVERT_BODY_CHARS) + 1) : body;
  for (const line of head.split('\n')) {
    if (/^\s*this reverts commit\s+[0-9a-f]{7,40}\b/i.test(line) ||
        /^\s*reverts\s+[\w.-]+\/[\w.-]+#\d+\s*$/i.test(line)) return true;
  }
  return false;
}

// Returns { prefix, original, depth } when a full commit message is a revert -
// its subject and its body both have to say so - and null otherwise.
export function parseRevertCommit(message) {
  if (typeof message !== 'string') return null;

  const nl = message.indexOf('\n');
  if (nl < 0 || !hasRevertReference(message.slice(nl + 1))) return null;

  return parseRevertSubject(message.slice(0, nl).trim().replace(/^(fixup!|squash!)\s+/, ''));
}

async function getSshKeyFingerprint(sigText) {
  try {
    let cleanSig = sigText.replace(/-----[a-zA-Z0-9\s]+-----/g, '');
    cleanSig = cleanSig.replace(/[^a-zA-Z0-9+\/=]/g, '');

    const binaryString = atob(cleanSig);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    if (bytes[0] !== 0x53 || bytes[1] !== 0x53 || bytes[2] !== 0x48 || 
        bytes[3] !== 0x53 || bytes[4] !== 0x49 || bytes[5] !== 0x47) {
      return null;
    }

    const pubKeyLen = (bytes[10] << 24) | (bytes[11] << 16) | (bytes[12] << 8) | bytes[13];
    if (pubKeyLen <= 0 || pubKeyLen + 14 > bytes.length) {
      return null;
    }

    const pubKeyBlob = bytes.slice(14, 14 + pubKeyLen);
    const hashBuffer = await crypto.subtle.digest("SHA-256", pubKeyBlob);
    const hashBytes = new Uint8Array(hashBuffer);

    let binaryHash = '';
    for (let i = 0; i < hashBytes.length; i++) {
      binaryHash += String.fromCharCode(hashBytes[i]);
    }
    return btoa(binaryHash).replace(/=+$/, '');
  } catch (e) {
    return null;
  }
}

// Body lines that carry verbatim terminal output, which must never be
// re-wrapped to satisfy the width limit. One space of indent is deliberately
// not enough: single-space bullets are how contributors write ordinary prose
// lists, and those should wrap like any other prose.
const VERBATIM_LINE_PATTERNS = [
  /^(?:\t| {2,})/,            // quoted material indented with a tab or 2+ spaces
  /^\S+:\d+(?::\d+)?: /,      // compiler/linker diagnostic: file.c:12:34: error: ...
  /^\[ *\d+\.\d+\] /,         // kernel log timestamp: [   10.933640] ...
  /^make(?:\[\d+\])?: /,      // make output: make[3]: *** ...
  /^[$#] /,                   // shell prompt / git bisect transcript
  /^Fixes: [0-9a-f]{7,40}\b/, // Fixes: <sha> ("...") — never wrapped, per git convention
  /^[─-╿]/          // box-drawing tool output: diffoscope, tree (│ │ ├── ...)
];

// --- ENGINE CHECKS ---
// A URL inside prose. The scheme is bounded so the pattern cannot retry a
// long letter run at every starting position, which is what turns a long
// commit-message line into a denial of service. Two constants, because a
// global regex carries lastIndex between calls and would make .test() answer
// every second line wrongly.
const URL_IN_TEXT_ALL = /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/\S+/g;
const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/\S+/;

export async function validateFormalities(fullCommit, CONFIG) {
  const errors = [];
  const successes = [];
  const warnings = [];

  const commit = fullCommit.commit;
  const message = commit.message || '';

  const authorName = commit.author?.name || '';
  const authorEmail = commit.author?.email || '';
  const committerName = commit.committer?.name || '';
  const committerEmail = commit.committer?.email || '';

  if (!message.trim()) {
    return { errors: ["- Commit message is completely empty"], successes: [], warnings: [] };
  }

  const lines = message.split("\n");
  let subject = lines[0].trim();

  // Commits made through GitHub's web interface (file editor, "Commit
  // suggestion", "Update branch") are committed as `GitHub <noreply@github.com>`
  // on the user's behalf. GitHub resolves that committer to its own `web-flow`
  // account, which the API reports and a local git config cannot claim, so
  // prefer it and fall back to the identity itself when the account is absent.
  const isGitHubWebCommit = fullCommit.committer?.login === 'web-flow' ||
    (committerName === 'GitHub' && committerEmail === 'noreply@github.com');

  // Identity Check
  const identityErrors = [];
  if (!isValidName(authorName)) identityErrors.push(`Author name format is invalid ('${authorName}'). Please set your full name (first and last, e.g. 'Jane Doe').`);
  // The committer of a web commit is GitHub itself, so its name and email say
  // nothing about the contributor and cannot be corrected by them either.
  if (!isGitHubWebCommit && !isValidName(committerName)) identityErrors.push(`Committer name format is invalid ('${committerName}'). Please set your full name (first and last, e.g. 'Jane Doe').`);
  if (CONFIG.check_noreply_email) {
    if (isNoreplyEmail(authorEmail)) identityErrors.push(`Author email must not be a GitHub noreply address ('${authorEmail}'). Please use a real email address that is linked to your GitHub account.`);
    if (!isGitHubWebCommit && isNoreplyEmail(committerEmail)) identityErrors.push(`Committer email must not be a GitHub noreply address ('${committerEmail}'). Please use a real email address that is linked to your GitHub account.`);
  }
  if (CONFIG.require_linked_github_account && CONFIG.require_linked_github_account !== 'disabled') {
    if (!fullCommit.author || !fullCommit.author.login) {
      const msg = `Commit author email '${authorEmail}' is not linked to any registered GitHub account. Please add and verify this email in your GitHub profile settings.`;
      if (CONFIG.require_linked_github_account === 'warning') {
        warnings.push(msg);
      } else {
        identityErrors.push(msg);
      }
    }
  }

  if (identityErrors.length === 0) {
    successes.push(isGitHubWebCommit
      ? "✅ Author identity is valid (committed through the GitHub web interface)"
      : "✅ Author and committer identities are valid");
  } else {
    identityErrors.forEach(err => errors.push("- " + err));
  }

  // Merge commits check
  if (CONFIG.check_merge_commits) {
    if ((fullCommit.parents || []).length > 1) {
      errors.push("- Merge commits are not allowed within the pull request");
    } else {
      successes.push("✅ Commit is not a merge commit");
    }
  }

  // Subject layout checks
  const subjectErrors = [];
  let isAutosquash = false;
  if (CONFIG.allow_autosquash && /^(fixup!|squash!)\s+/.test(subject)) {
    isAutosquash = true;
    subject = subject.replace(/^(fixup!|squash!)\s+/, '');
  }

  const revert = CONFIG.allow_revert === false ? null : parseRevertCommit(message);

  // Measure a revert against the subject underneath the `Revert "..."` wrapper:
  // the wrapper is generated from the reverted commit, so the author cannot
  // shorten it without breaking the reference. Everything else is measured on
  // the normalized subject, so an `fixup!`/`squash!` marker that disappears on
  // autosquash does not eat into the budget of the subject it is applied to.
  //
  // The length is settled before the prefix grammar runs, and the grammar then
  // reads only the subject cut to the hard limit (below), so the cost of an
  // abnormally long subject is bounded by the limit itself rather than by its
  // length.
  const subjectLen = revert ? (revert.prefix + revert.original).length : subject.length;
  const lenSuffix = revert ? ' chars, excluding the `Revert "..."` wrapper' : ' chars';
  const subjectOverHardLimit = subjectLen > CONFIG.max_subject_len_hard;
  if (subjectOverHardLimit) {
    subjectErrors.push(`Subject line exceeds hard limit (${subjectLen}/${CONFIG.max_subject_len_hard}${lenSuffix})`);
  } else if (subjectLen > CONFIG.max_subject_len_soft) {
    warnings.push(`Subject line exceeds soft limit (${subjectLen}/${CONFIG.max_subject_len_soft}${lenSuffix})`);
  }

  if (!isAutosquash) {
    if (/^\s/.test(lines[0])) subjectErrors.push("Commit subject must not start with whitespace");

    // Subject, blank line, then the description: without the separator, git
    // and every tool reading the log treat the whole first paragraph as one
    // overlong subject.
    if (lines.length > 1 && lines[1].trim() !== '') {
      subjectErrors.push("Commit subject must be followed by a blank line separating it from the description body");
    }

    // The quoted part of a revert subject is copied from the reverted commit,
    // so the prefix/lower-case/period rules apply to the original subject and
    // not to the wrapper `git revert` generated around it.
    if (!revert) {
      // The prefix is a package name (`bash: `) or a source tree path with
      // subdirectories (`tools/cmake: `, `toolchain/musl: `) - openwrt.git
      // history uses both shapes, so any of them satisfies the prefix rule.
      //
      // Measured on the subject cut to the hard limit: an overlong subject
      // earns these verdicts as well, or the contributor hears about the
      // capital and the period only after shortening the line and pushing
      // again. Both the prefix and the word after it sit at the start, so the
      // cut cannot change either verdict; the period is read off the real end.
      const gradedSubject = subject.slice(0, CONFIG.max_subject_len_hard);
      if (!SUBJECT_PREFIX_RE.test(gradedSubject)) {
        subjectErrors.push("Commit subject must start with `<package name or prefix>: `");
      } else {
        const afterPrefix = gradedSubject.replace(SUBJECT_PREFIX_STRIP_RE, '');
        if (startsWithCapitalisedVerb(afterPrefix)) {
          subjectErrors.push("Commit subject must start with a lower-case word after the prefix");
        }
        if (subject.endsWith('.')) {
          subjectErrors.push("Commit subject must not end with a period");
        }
      }
    }
  }

  // A subject shaped like a revert but without the reference in the body is held
  // to the regular rules. Say why, because the prefix and lower-case complaints
  // that follow from the `Revert "..."` wrapper do not point at what is missing.
  if (subjectErrors.length > 0 && !revert && !subjectOverHardLimit &&
      CONFIG.allow_revert !== false && parseRevertSubject(subject)) {
    subjectErrors.push('Subject is formatted as a revert, but the body does not reference the reverted commit. Keep the `This reverts commit <sha>.` line that `git revert` generates, or reword the subject to follow the regular `<package name or prefix>: ` format');
  }

  if (subjectErrors.length === 0) {
    if (revert) {
      successes.push(`✅ Commit subject layout and length are valid (revert of "${revert.original}")`);
    } else {
      successes.push(`✅ Commit subject layout and length are valid: "${lines[0]}"`);
    }
  } else {
    subjectErrors.forEach(err => errors.push("- " + err));
  }

  // Description Quality Warnings
  const bodyLines = lines.slice(1);
  const cleanBodyLines = [];
  bodyLines.forEach(line => {
    const trimmed = line.trim();
    if (trimmed === '' || /^(signed-off-by:|\(?cherry[ -]picked from)/i.test(trimmed)) {
      return;
    }
    cleanBodyLines.push(trimmed);
  });
  const fullCleanBody = cleanBodyLines.join(" ");

  // Require meaningful commit body (not just trailers)
  if (CONFIG.require_body && fullCleanBody.length === 0) {
    errors.push("- Commit description body is empty or contains only trailers (e.g. Signed-off-by). Please provide a meaningful description of what this change does and why");
  }

  // Imperative mood: the guidelines ask for "add support for X", not
  // "added support for X". Only forms that map cleanly back to an
  // imperative are flagged, so the warning can always say what to write
  // instead; anything ambiguous passes silently.
  if (CONFIG.warn_imperative_mood && !isAutosquash && !revert) {
    const NON_IMPERATIVE = {
      added: 'add', adding: 'add',
      fixed: 'fix', fixing: 'fix',
      updated: 'update', updating: 'update',
      bumped: 'bump', bumping: 'bump',
      upgraded: 'upgrade', upgrading: 'upgrade',
      removed: 'remove', removing: 'remove',
      dropped: 'drop', dropping: 'drop',
      changed: 'change', changing: 'change',
      moved: 'move', moving: 'move',
      renamed: 'rename', renaming: 'rename',
      switched: 'switch', switching: 'switch',
      improved: 'improve', improving: 'improve',
      corrected: 'correct', correcting: 'correct',
      reworked: 'rework', reworking: 'rework',
      refactored: 'refactor', refactoring: 'refactor',
      introduced: 'introduce', introducing: 'introduce',
      implemented: 'implement', implementing: 'implement',
      enabled: 'enable', enabling: 'enable',
      disabled: 'disable', disabling: 'disable',
      replaced: 'replace', replacing: 'replace'
    };
    const afterPrefix = subject.replace(SUBJECT_PREFIX_STRIP_RE, '');
    const firstWord = (afterPrefix.match(/^[A-Za-z]+/) || [''])[0].toLowerCase();
    const imperative = NON_IMPERATIVE[firstWord];
    if (imperative) {
      warnings.push(`Subject should use the imperative mood: write '${imperative} ...', not '${firstWord} ...' (e.g. "add support for X", not "added support for X").`);
    }
  }

  // Generic phrase checking
  if (CONFIG.warn_generic_subjects) {
    const genericPatterns = [
      /update to latest version/i, /bump to latest/i,
      /minor update/i, /fix bugs/i
    ];
    for (const pattern of genericPatterns) {
      if (pattern.test(lines[0])) {
        warnings.push(`Subject uses generic phrase matching '${pattern.source}'. Please specify explicitly what changed.`);
        break;
      }
    }
  }

  if (fullCleanBody.length > 0) {
    if (CONFIG.warn_duplicate_body) {
      const subjectEntities = extractSubjectEntity(lines[0]);

      if (isVirtuallyIdentical(lines[0], fullCleanBody, subjectEntities)) {
        warnings.push("Commit subject and description body are identical or virtually identical. Avoid repeating the subject line in the body; provide context instead.");
      }
    }
    if (CONFIG.require_release_notes && !/https?:\/\/[^\s]+/i.test(fullCleanBody)) {
      warnings.push("No reference link (e.g., upstream release notes, changelog, or history URL) detected in description.");
    }
  }

  // OpenWrt spelling capitalization check
  if (CONFIG.check_openwrt_spelling) {
    const incorrectCasingPattern = /\bopenwrt\b/gi;
    let foundIncorrect = null;
    let spellingInCodeBlock = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (i > 0) {
        if (trimmed.startsWith('```')) {
          spellingInCodeBlock = !spellingInCodeBlock;
          continue;
        }
        if (spellingInCodeBlock) {
          continue;
        }
        if (/^(signed-off-by:|\(?cherry[ -]picked from)/i.test(trimmed)) {
          continue;
        }
      }

      // Remove URLs to avoid false positives inside links. The line is only
      // scanned when it can hold one at all: an unbounded `[a-zA-Z]+` retries
      // the whole letter run at every position, and a commit message is
      // written by whoever opens the pull request.
      const lineWithoutUrls = line.includes('://') ? line.replace(URL_IN_TEXT_ALL, '') : line;

      let match;
      while ((match = incorrectCasingPattern.exec(lineWithoutUrls)) !== null) {
        const word = match[0];
        if (word !== 'OpenWrt' && word !== 'openwrt') {
          foundIncorrect = word;
          break;
        }
      }
      if (foundIncorrect) {
        break;
      }
    }

    if (foundIncorrect) {
      warnings.push(`Incorrect capitalization of 'OpenWrt' detected: '${foundIncorrect}'. Please use the correct spelling 'OpenWrt' (or lowercase 'openwrt' where appropriate).`);
    }
  }

  // Body lines width check
  const bodyErrors = [];
  let inCodeBlock = false;
  lines.forEach((line, index) => {
    if (index === 0) return;
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      return;
    }
    if (inCodeBlock) {
      return;
    }
    if (line.includes('://') && URL_IN_TEXT.test(line)) {
      return;
    }
    if (line.length > CONFIG.max_body_line_len) {
      // A line whose overflow comes from a single unbreakable token — a file
      // path, a kernel symbol, a checksum — cannot be wrapped under the limit
      // no matter where it breaks. Verbatim build logs and error messages
      // ('ERROR: module .../ip6_tables.ko is missing.') are quoted exactly so
      // they stay searchable, and inserting a break inside the token would
      // corrupt what it quotes.
      const hasUnbreakableToken = line.trim().split(/\s+/).some(token => token.length > CONFIG.max_body_line_len);
      // Verbatim terminal output must not be re-wrapped even when its words
      // are short. These shapes cover what openwrt/openwrt contributors
      // actually paste (measured over the repo's full history): material
      // quoted with an indent, compiler/linker diagnostics, kernel log
      // lines, make output, shell or bisect transcripts, and 'Fixes:'
      // references, which git convention forbids wrapping.
      const looksVerbatim = VERBATIM_LINE_PATTERNS.some(pattern => pattern.test(line));
      if (!hasUnbreakableToken && !looksVerbatim) {
        bodyErrors.push(`Line ${index + 1} in commit body exceeds max width (${line.length}/${CONFIG.max_body_line_len} chars)`);
      }
    }
  });
  if (bodyErrors.length === 0) {
    successes.push("✅ Commit description lines adhere to width formatting rules");
  } else {
    bodyErrors.forEach(err => errors.push("- " + err));
  }

  // Signed-off-by check
  if (CONFIG.check_signoff) {
    // No \s* around the name: it also matches a space, and so does [^<],
    // so the two used to compete for every space in the line and the engine
    // walked all the ways of splitting them. A trailer with no '<' at all -
    // "Signed-off-by:" and three thousand spaces, which anyone can put in a
    // commit message - took six seconds of CPU, and five thousand took half a
    // minute, so the run was killed and the pull request got no checks at all.
    // Reading everything up to '<' and trimming it in JS, as the code below
    // already does, leaves nothing to backtrack over.
    const signoffPattern = /Signed-off-by:([^<]*)<([^>]+)>/i;
    let hasSignoff = false;
    const signoffEntries = [];
    const noreplyErrors = [];
    lines.forEach(line => {
      const matches = line.match(signoffPattern);
      // A trailer with no name is not a sign-off: nobody signed it. The old
      // pattern said so only when there was no space either, and accepted
      // "Signed-off-by:  <a@b.c>" as a nameless entry that then failed the
      // identity comparison with a confusing message. Both spellings now
      // count as a missing trailer, which is what they are.
      if (matches && matches[1].trim()) {
        hasSignoff = true;
        const entry = {
          name: matches[1].trim(),
          email: matches[2].trim()
        };
        signoffEntries.push(entry);
        if (isNoreplyEmail(entry.email)) {
          noreplyErrors.push(`Signed-off-by email must not be a GitHub noreply address ('${entry.email}'). Please use a real email address that is linked to your GitHub account.`);
        }
      }
    });
    if (!hasSignoff) {
      errors.push("- Missing 'Signed-off-by:' line. Please add a line at the end of the commit message in the format 'Signed-off-by: Your Name <your@email.com>', matching your commit author or committer identity.");
    } else {
      const signoffErrors = [];

      // Check that at least one Signed-off-by matches the commit author
      const authorMatch = signoffEntries.some(entry =>
        entry.name.toLowerCase() === authorName.toLowerCase() &&
        entry.email.toLowerCase() === authorEmail.toLowerCase()
      );

      // Check that at least one Signed-off-by matches the commit committer.
      // A web commit's committer is GitHub itself, so nobody can sign off as it.
      const committerMatch = !isGitHubWebCommit && signoffEntries.some(entry =>
        entry.name.toLowerCase() === committerName.toLowerCase() &&
        entry.email.toLowerCase() === committerEmail.toLowerCase()
      );

      // After a rebase, the committer changes but the original author's SOB
      // remains valid. Require at least one SOB matching author OR committer.
      if (!authorMatch && !committerMatch) {
        // Naming the committer in the error only helps when signing off as the
        // committer is an option at all: not on a web commit, and not when the
        // committer is the author anyway.
        const authorIsOnlyOption = isGitHubWebCommit ||
          (authorName.toLowerCase() === committerName.toLowerCase() &&
           authorEmail.toLowerCase() === committerEmail.toLowerCase());
        if (authorIsOnlyOption) {
          signoffErrors.push(`No Signed-off-by matches commit author (\`${authorName} <${authorEmail}>\`). Please add a 'Signed-off-by: ${authorName} <${authorEmail}>' line that matches this name and email exactly.`);
        } else {
          signoffErrors.push(`No Signed-off-by matches commit author (\`${authorName} <${authorEmail}>\`) or committer (\`${committerName} <${committerEmail}>\`). Please add a 'Signed-off-by:' line matching either identity exactly (name and email).`);
        }
      }

      // Add noreply errors
      noreplyErrors.forEach(err => signoffErrors.push(err));

      // If there are multiple SOB entries but none matched, provide a helpful hint
      if (signoffEntries.length > 1 && !authorMatch && !committerMatch) {
        const sobList = signoffEntries.map(e => `\`${e.name} <${e.email}>\``).join(', ');
        signoffErrors.push(`Found Signed-off-by entries: ${sobList}`);
      }

      if (signoffErrors.length > 0) {
        signoffErrors.forEach(err => errors.push("- " + err));
      } else {
        successes.push("✅ Commit contains a valid 'Signed-off-by:' line matching author or committer");
      }
    }
  }

  // Signature check
  if (CONFIG.check_signature) {
    const verification = fullCommit.commit.verification || {};
    if (verification.verified === true) {
      let keyDetails = "";
      const reason = verification.reason || '';
      const sigText = verification.signature || '';

      if (verification.key_id) {
        keyDetails = ` (GPG Key ID: ${verification.key_id})`;
      } else if (sigText.includes('SSH SIGNATURE')) {
        const fingerprint = await getSshKeyFingerprint(sigText);
        if (fingerprint) {
          keyDetails = ` (SSH Key Fingerprint: SHA256:${fingerprint})`;
        } else {
          keyDetails = " (Verified via SSH)";
        }
      } else if (reason === 'valid' || reason === 'valid_signature') {
        keyDetails = " (Verified via GitHub Profile)";
      }
      successes.push("✅ Excellent! Commit contains a valid cryptographic signature (GPG/SSH). Thank you for signing your work!" + keyDetails);
    } else {
      const reason = verification.reason || 'unsigned';
      warnings.push(`Commit is unsigned or cryptographic signature verification failed (Reason: ${reason}). Signing commits is a recommended best practice for verifying identity, but is not mandatory.`);
    }
  }

  return { errors, successes, warnings };
}

// --- SUBJECT SCOPE ---
// openwrt.org/submitting-patches: the subject "must have a prefix that depends
// from what you are doing in the commit" - a package, a target, a tool, or a
// part of the build - and openwrt/packages' CONTRIBUTING.md asks for the
// package name. This compares that prefix with the paths the commit changes,
// and only when no path explains it with the package names the touched
// Makefiles define. A commit is reported when the prefix explains none of its
// files. Over 18,000 merged commits that was 0.54% of the ones graded, and
// about half of those were deliberate: `dropbear:` on a base-files change is
// the same input as `hostapd:` typed on dropbear's files, which is why the
// check warns by default.
//
// The file list and the Makefiles are contributor-writable, hence every cap.
const SUBJECT_SCOPE_FILE_CAP = 120;
const SUBJECT_SCOPE_TOKEN_CAP = 12;
const SUBJECT_SCOPE_FUZZY_DIRS = 48;
const SUBJECT_SCOPE_PROBE_DIRS = 8;
const SUBJECT_SCOPE_ROOT_CAP = 5;
const SUBJECT_SCOPE_NAME_CAP = 512;
// Longer than any package or directory name a prefix could spell: a segment
// past it is never rewritten or looked up, so a path of long segments costs
// what one of short segments does.
const SUBJECT_SCOPE_SEGMENT_CHARS = 64;

// One per run, shared by every commit in it: the path segments the exact pass
// may still scan (about 3 ms of CPU), the commits that may still read their
// Makefiles, and how much Makefile text those may still read, the probed
// ones included, before anything scans it (about 1.3 ms;
// the largest package Makefile in the feeds, telephony's asterisk, is 61 KB).
// Fifteen commits of 120 deep paths each cost ~24 ms without the first, and
// three commits of five 256 KB Makefiles over 50 ms without the last.
export function createSubjectScopeBudget() {
  return { segments: 3000, passBCommits: 3, makefileChars: 96 * 1024, segmentsScanned: 0 };
}

const scopeUnder = (...dirs) => (path) => dirs.some(dir => path.startsWith(dir));
const scopeBaseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const SCOPE_COVERS_CI = scopeUnder('.github/', '.ci/', '.gitlab', '.keys/', '.circleci/');
const SCOPE_COVERS_BUILD = (path) =>
  scopeUnder('include/', 'scripts/', 'config/', 'build/', 'tools/', 'toolchain/')(path) ||
  path === 'Makefile' || path === 'Config.in' || (!path.includes('/') && path.endsWith('.mk'));
const SCOPE_COVERS_TARGET = scopeUnder('target/');

// The subsystem words the submission guidelines name, and what each covers.
// A feed has no kernel, target, tools or toolchain of its own.
const SUBJECT_SCOPE_SUBSYSTEMS = new Map([
  ['kernel', { inFeeds: false, covers: scopeUnder('target/linux/', 'include/kernel', 'config/Config-kernel', 'package/kernel/') }],
  ['build', { inFeeds: true, covers: SCOPE_COVERS_BUILD }],
  ['buildsystem', { inFeeds: true, covers: SCOPE_COVERS_BUILD }],
  ['ci', { inFeeds: true, covers: SCOPE_COVERS_CI }],
  ['github', { inFeeds: true, covers: SCOPE_COVERS_CI }],
  ['actions', { inFeeds: true, covers: SCOPE_COVERS_CI }],
  ['toolchain', { inFeeds: false, covers: scopeUnder('toolchain/') }],
  ['tools', { inFeeds: false, covers: scopeUnder('tools/') }],
  ['target', { inFeeds: false, covers: SCOPE_COVERS_TARGET }],
  ['targets', { inFeeds: false, covers: SCOPE_COVERS_TARGET }],
  ['scripts', { inFeeds: true, covers: scopeUnder('scripts/') }],
  ['config', { inFeeds: false, covers: scopeUnder('config/') }],
  ['docs', { inFeeds: true, covers: (path) => path.startsWith('docs/') || path.endsWith('.md') || scopeBaseName(path).startsWith('README') || scopeBaseName(path).startsWith('LICENSE') }],
  ['i18n', { inFeeds: true, covers: (path) => path.startsWith('po/') || path.includes('/po/') || path.endsWith('.po') || path.endsWith('.pot') }],
  ['imagebuilder', { inFeeds: false, covers: scopeUnder('target/imagebuilder', 'include/image') }],
]);

// A quilt or upstream patch keeps the upstream subject, whose prefix names an
// upstream subsystem (`net: phy: as21xxx:`, `kbuild:`), not an OpenWrt path.
function isQuiltPatchPath(path) {
  if (path.endsWith('.patch') || path.endsWith('.diff')) return true;
  const segments = path.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    const s = segments[i];
    if (s === 'patches' || s.startsWith('patches-') || s.startsWith('pending-') ||
        s.startsWith('hack-') || s.startsWith('backport-')) return true;
  }
  return false;
}

// Shared machinery, legitimately named after what it serves: `base-files: add
// warning to distfeeds.list` edits include/feeds.mk.
const SCOPE_SHARED_DIRS = new Set(['include', 'scripts', 'config', 'build', '.github', '.ci',
  '.keys', '.vscode', '.devcontainer', 'docs', 'test', 'tests']);
function isSharedBuildPath(path) {
  const slash = path.indexOf('/');
  return slash < 0 || SCOPE_SHARED_DIRS.has(path.slice(0, slash));
}

function scopeNorm(s) {
  let i = 0;
  while (i < s.length && s.charCodeAt(i) === 46) i++;
  return s.slice(i).toLowerCase().replaceAll('_', '-').replaceAll('+', 'plus');
}

const scopeIsAlnum = (c) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122);

// `rules.mk` -> `rules`, `asterisk-13.x` -> `asterisk-13`: a last dotted part
// of one to six letters or digits. Written out rather than as a pattern, and
// so are the two below, because they run on contributor-written path segments.
function scopeStripExt(s) {
  const dot = s.lastIndexOf('.');
  const tail = s.length - dot - 1;
  if (dot <= 0 || tail < 1 || tail > 6) return null;
  for (let i = dot + 1; i < s.length; i++) {
    if (!scopeIsAlnum(s.charCodeAt(i))) return null;
  }
  return s.slice(0, dot);
}

// `patches-6.12` -> `patches`: a trailing `-<digit>` run of digits and dots.
function scopeStripVersion(s) {
  let i = s.length;
  while (i > 0) {
    const c = s.charCodeAt(i - 1);
    if ((c >= 48 && c <= 57) || c === 46) i--;
    else break;
  }
  if (i === s.length || i < 1 || s.charCodeAt(i - 1) !== 45) return null;
  const first = s.charCodeAt(i);
  if (first < 48 || first > 57) return null;
  return s.slice(0, i - 1);
}

// Letters and digits only, a trailing `x` dropped: `asterisk-13.x` and
// `asterisk13` are the same name.
function scopeSquash(s) {
  const out = s.replace(/[^a-z0-9]+/g, '');
  return out.endsWith('x') ? out.slice(0, -1) : out;
}

const SCOPE_LANG_PREFIX = /^(?:python3?|lua|perl|php[78]?|ruby|node|golang)-(.+)$/;
const SCOPE_LUCI_KIND = /^luci-(?:app|mod|proto|theme|lib|base|compat|ssl)-(.+)$/;

// Every spelling a subject token may stand for, built once per token so that
// each path segment costs a handful of lookups whatever the subject says:
// `libtiff` for `tiff`, `python3-lxml` for `lxml`, `luci-app-vpnc` for
// `luci-proto-vpnc`, `targets` for `target`. These are the forms measured
// against the merged history; every widening costs typos it no longer sees.
function scopeTokenVariants(raw) {
  const out = new Set();
  const add = (v) => {
    if (!v || v.length < 2) return;
    out.add(v);
    out.add(v.endsWith('s') ? v.slice(0, -1) : `${v}s`);
  };
  const base = scopeNorm(raw);
  add(base);
  add(scopeStripExt(base));
  for (const v of [...out]) {
    add(scopeStripVersion(v));
    if (v.startsWith('lib')) add(v.slice(3));
    add(`lib${v}`);
    const lang = v.match(SCOPE_LANG_PREFIX);
    if (lang) add(lang[1]);
    const luci = v.match(SCOPE_LUCI_KIND);
    if (luci) add(`luci-x-${luci[1]}`);
    if (v.startsWith('python3-')) add(`python-${v.slice(8)}`);
    else if (v.startsWith('python-')) add(`python3-${v.slice(7)}`);
  }
  for (const v of [...out]) {
    const squashed = scopeSquash(v);
    if (squashed.length >= 2) out.add(squashed);
  }
  return out;
}

// The raw token one of a name's few cheap forms stands for, or undefined.
function scopeExactMatch(name, tokenForms) {
  if (name.length > SUBJECT_SCOPE_SEGMENT_CHARS) return undefined;
  const n = scopeNorm(name);
  if (tokenForms.has(n)) return tokenForms.get(n);
  const ext = scopeStripExt(n);
  if (ext && tokenForms.has(ext)) return tokenForms.get(ext);
  const ver = scopeStripVersion(ext || n);
  if (ver && tokenForms.has(ver)) return tokenForms.get(ver);
  const squashed = scopeSquash(n);
  if (squashed.length >= 2 && tokenForms.has(squashed)) return tokenForms.get(squashed);
  if (n.startsWith('luci-')) {
    const luci = n.match(SCOPE_LUCI_KIND);
    if (luci && tokenForms.has(`luci-x-${luci[1]}`)) return tokenForms.get(`luci-x-${luci[1]}`);
  }
  return undefined;
}

const scopeComponents = (v) => v.split('-').filter(Boolean);

// `a` in order inside `b`, gaps allowed.
function scopeSubsequence(a, b) {
  let i = 0;
  for (const x of b) {
    if (x === a[i] && ++i === a.length) return true;
  }
  return false;
}

// One component list contains the other in order: `luci-app-ipsec` and
// `luci-app-strongswan-ipsec`, `mediatek` and `uboot-mediatek`. No bare
// string-prefix rule (`olsr` ~ `olsrd`): measured, it lost more real typos
// (`onigumura`, `libmvme`, `xl2tp`) than it spared deliberate prefixes.
function scopeFuzzyMatch(name, tokenComps) {
  if (name.length > SUBJECT_SCOPE_SEGMENT_CHARS) return undefined;
  const n = scopeNorm(name);
  const comps = scopeComponents(n);
  if (comps.length === 0) return undefined;
  for (const token of tokenComps) {
    if (scopeSubsequence(token.comps, comps) || scopeSubsequence(comps, token.comps)) return token.raw;
  }
  return undefined;
}

function scopePrefixChain(text) {
  const match = text.match(SUBJECT_PREFIX_STRIP_RE);
  if (!match) return null;
  const chain = match[0].trim().replace(/:$/, '');
  return { chain, parts: chain.split(/:\s+/).filter(Boolean) };
}

// The prefix chain as written, and the tokens it is graded on: every part of
// `ci: labeler:` and every piece of `tools/cmake:`. A revert is graded on the
// subject `git revert` quoted, which belongs to the files it puts back, and
// the outer `<pkg>: Revert "..."` prefix counts as well. Null when the
// subject has no prefix at all, which is the shape check's complaint alone.
function subjectScopePrefix(message, CONFIG) {
  if (typeof message !== 'string' || !message) return null;
  const nl = message.indexOf('\n');
  const hard = Number.isInteger(CONFIG.max_subject_len_hard) ? CONFIG.max_subject_len_hard : 80;
  // Room for a few `Revert "..."` wrappers, which the length limit ignores.
  const subject = (nl < 0 ? message : message.slice(0, nl)).trim().slice(0, hard + 36);
  if (CONFIG.allow_autosquash && /^(fixup!|squash!)\s+/.test(subject)) return null;

  let graded = subject;
  let outer = null;
  const revert = parseRevertSubject(subject);
  if (revert && hasRevertReference(nl < 0 ? '' : message.slice(nl + 1))) {
    graded = revert.original;
    outer = revert.prefix ? scopePrefixChain(revert.prefix) : null;
  }
  const inner = scopePrefixChain(graded.slice(0, hard));
  if (!inner && !outer) return null;

  const tokens = [];
  for (const part of [...(inner ? inner.parts : []), ...(outer ? outer.parts : [])]) {
    for (const token of [part, ...(part.includes('/') ? part.split('/') : [])]) {
      if (token && tokens.length < SUBJECT_SCOPE_TOKEN_CAP && !tokens.includes(token)) tokens.push(token);
    }
  }
  return { chain: (inner || outer).chain, tokens };
}

// The package names a Makefile defines: PKG_NAME, every `define Package/<x>`
// and every kernel module as `kmod-<x>`. `templated` when a name is still a
// make expansion after resolving (`define Package/gnunet-$(1)`): such a
// Makefile generates names that cannot be listed.
//
// Only `$(PKG_NAME)` is resolved, the one variable the feeds spell package
// names with, and within a few expansions; a name built from any other
// variable counts as templated. Resolving every variable a name used cost
// 12 ms for one 8 KB Makefile of `define Package/$(Vn)-x` over a chain of
// variables, and a PKG_NAME chained past the budget is no name to compare.
const SUBJECT_SCOPE_NAME_EXPANSIONS = 16;
const SUBJECT_SCOPE_NAME_CHARS = 1024;

function subjectScopeMakefileNames(text) {
  const names = new Set();
  let templated = false;
  let pkgName;
  const ownName = () => {
    if (pkgName === undefined) {
      // The text makefilePkgNameResolver resolves against, so a name comes
      // out the same as the package audits read it.
      const unmarked = text.split('\n')
        .filter(line => !line.startsWith('-'))
        .map(line => line.replace(/^[ +]/, ''))
        .join('\n');
      const limits = { expansions: SUBJECT_SCOPE_NAME_EXPANSIONS, chars: SUBJECT_SCOPE_NAME_CHARS, raw: new Map() };
      const value = resolveMakefileVar(unmarked, 'PKG_NAME', new Set(), limits);
      // A resolution that ran out returned '' for what it did not reach.
      pkgName = value && limits.expansions > 0 && limits.chars > 0 ? value : null;
    }
    return pkgName;
  };
  const resolve = (name) => (/\$[({]/.test(name) ? name.replace(/\$\(PKG_NAME\)|\$\{PKG_NAME\}/g, (ref) => ownName() ?? ref) : name);
  const take = (name) => {
    if (!name) return;
    if (/\$[({]/.test(name)) templated = true;
    else if (names.size <= SUBJECT_SCOPE_NAME_CAP) names.add(name);
  };
  if (parseMakefileVar(text, 'PKG_NAME') !== null) take(resolve('$(PKG_NAME)'));
  // extractDefinedPackages' pattern, without its resolution of every variable.
  for (const m of text.matchAll(/(?:^|\n)[ \t+]*define\s+Package\/([^\s/]+)/g)) take(resolve(m[1]));
  for (const m of text.matchAll(/(?:^|\n)[ \t]*define[ \t]+KernelPackage\/([^\s/]+)/g)) take(`kmod-${resolve(m[1])}`);
  for (const m of text.matchAll(/\$\(call[ \t]+KernelPackage[ \t]*,[ \t]*([^)\s]+)/g)) take(`kmod-${resolve(m[1])}`);
  return { names: [...names], templated };
}

/**
 * Whether the commit subject's prefix names something the commit changes.
 * Returns { errors, warnings, successes, notices, incomplete }: a finding goes
 * to `errors` or `warnings` by `check_subject_scope`, a commit left unchecked
 * says why in `notices`, and `incomplete` is set only when an input could not
 * be read or a per-run budget ran out.
 *
 * Pass A reads nothing: the prefix against every path segment, then against
 * the directory names with a component match. Pass B, only on a miss, reads
 * the Makefiles of the touched packages, and only ever widens what passes.
 *
 * `options`: `isMissing(path)`, whether a null read is a file that is not
 * there rather than one that failed; `budget`, from createSubjectScopeBudget()
 * and shared by every commit of one run; `patchUnavailable`, the reason this
 * commit's diff could not be had, when the caller knows it was expected.
 */
export async function validateSubjectScope(fullCommit, commitPatch, CONFIG, repoFullname, fetchFileContent, options = {}) {
  const errors = [];
  const warnings = [];
  const successes = [];
  const notices = [];
  let incomplete = false;
  const result = () => ({ errors, warnings, successes, notices, incomplete });
  const unchecked = (reason, gap = true) => {
    notices.push(`Could not check the subject prefix against the files this commit changes (${reason}), so the prefix was left unchecked rather than reported as wrong.`);
    if (gap) incomplete = true;
    return result();
  };

  const level = CONFIG.check_subject_scope;
  if (!level || level === 'disabled') return result();
  const findings = (level === true || level === 'error') ? errors : warnings;

  const prefix = subjectScopePrefix(fullCommit?.commit?.message, CONFIG);
  if (!prefix) return result();
  if (!commitPatch) {
    return options.patchUnavailable ? unchecked(options.patchUnavailable) : result();
  }

  const files = getChangedFilesFromPatch(commitPatch);
  if (files.length === 0) return result();
  const mainRepo = isMainRepo(repoFullname);
  const repoName = typeof repoFullname === 'string' ? repoFullname.slice(repoFullname.lastIndexOf('/') + 1).toLowerCase() : '';
  const normTokens = prefix.tokens.map(scopeNorm);

  // Whole-commit exemptions: no finding and no success line.
  if (normTokens.some(t => TREEWIDE_SUBJECT_ENTITIES.has(t) || (repoName && t === repoName))) return result();
  const allowed = new Set((Array.isArray(CONFIG.subject_scope_prefixes) ? CONFIG.subject_scope_prefixes : [])
    .filter(p => typeof p === 'string').map(scopeNorm));
  if (normTokens.some(t => allowed.has(t))) return result();
  // A commit this big is tree-wide in effect, and costs nothing past here.
  if (files.length > SUBJECT_SCOPE_FILE_CAP) return result();
  for (const t of normTokens) {
    const subsystem = SUBJECT_SCOPE_SUBSYSTEMS.get(t);
    if (subsystem && (mainRepo || subsystem.inFeeds) && files.some(subsystem.covers)) return result();
  }
  if (files.every(isQuiltPatchPath)) return result();
  if (files.every(isSharedBuildPath)) return result();
  // A target, subtarget, SoC or device family (`sata:`, `ipq50xx:`,
  // `chromium:`) names no path, and listing them takes reads.
  if (mainRepo && files.every(SCOPE_COVERS_TARGET)) return result();

  const budget = options.budget || createSubjectScopeBudget();
  const outOfScanBudget = 'the commits before it used up the paths one run may scan';

  // Pass A, exact: a handful of forms per distinct path segment, looked up
  // among the token spellings. One hit explains the commit.
  const tokenForms = new Map();
  for (const token of prefix.tokens) {
    for (const form of scopeTokenVariants(token)) {
      if (!tokenForms.has(form)) tokenForms.set(form, token);
    }
  }
  const seen = new Set();
  const dirs = new Set();
  for (const file of files) {
    const segments = file.split('/');
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (!segment) continue;
      if (i < segments.length - 1 && dirs.size < SUBJECT_SCOPE_FUZZY_DIRS) dirs.add(segment);
      if (seen.has(segment)) continue;
      if (budget.segments <= 0) return unchecked(outOfScanBudget);
      budget.segments--;
      budget.segmentsScanned++;
      seen.add(segment);
      const hit = scopeExactMatch(segment, tokenForms);
      if (hit !== undefined) {
        successes.push(`✅ Subject prefix \`${hit}\` names a path this commit changes`);
        return result();
      }
    }
  }

  // Pass A, fuzzy: the directory names only, component lists precomputed.
  const tokenComps = [];
  for (const token of prefix.tokens) {
    const n = scopeNorm(token);
    for (const form of new Set([n, scopeStripExt(n)])) {
      if (form && form.length >= 2) {
        const comps = scopeComponents(form);
        if (comps.length > 0) tokenComps.push({ raw: token, comps });
      }
    }
  }
  for (const dir of dirs) {
    const hit = scopeFuzzyMatch(dir, tokenComps);
    if (hit !== undefined) {
      successes.push(`✅ Subject prefix \`${hit}\` names a path this commit changes`);
      return result();
    }
  }

  // Pass B: the touched packages' own names. Roots are settled before the
  // first await, so these reads join the batch the Makefile audit fills with
  // the same Makefiles, and the budget is spent in commit order.
  const deleted = parseDiffFileStates(commitPatch).deletedFiles;
  const fastRoots = new Set();
  const probeFiles = [];
  const probeDirs = new Set();
  for (const file of files) {
    if (isSharedBuildPath(file) || (mainRepo && SCOPE_COVERS_TARGET(file))) continue;
    const fast = getFastPkgRoot(file);
    if (fast === null) continue;
    if (typeof fast === 'string') {
      // A dropped package has no Makefile at the head, and that is no failed read.
      if (!deleted.has(`${fast}/Makefile`)) fastRoots.add(fast);
      continue;
    }
    probeFiles.push(file);
    for (const dir of pkgRootProbeCandidates(file)) probeDirs.add(dir);
  }
  if (probeDirs.size > SUBJECT_SCOPE_PROBE_DIRS) {
    return unchecked(`finding its packages would take more than ${SUBJECT_SCOPE_PROBE_DIRS} directories looked up`);
  }
  if (fastRoots.size > SUBJECT_SCOPE_ROOT_CAP) {
    return unchecked(`it changes more than ${SUBJECT_SCOPE_ROOT_CAP} packages`);
  }
  // No package among the files: nothing a Makefile could add, and nothing to
  // say the prefix should have named instead.
  if (fastRoots.size === 0 && probeFiles.length === 0) return result();
  if (budget.passBCommits <= 0) {
    return unchecked('only the first commits of a run whose prefix matched no path have their Makefiles read');
  }
  budget.passBCommits--;

  const isMissing = typeof options.isMissing === 'function' ? options.isMissing : () => false;
  const unread = new Set();
  // Every text is charged to the run's budget as it arrives, before the
  // probe's tests or the name parse read any of it, once per commit: the
  // probe and the root it finds read the same Makefile. A text past what is
  // left is never looked at, and the commit is left unchecked.
  const charged = new Set();
  let overBudget = false;
  const outOfTextBudget = 'its Makefiles are larger than what is left for one run to read';
  // Called synchronously, so the read joins the current batch. A null for a
  // path the loader does not know to be absent is a read that failed.
  const read = (path) => {
    let pending;
    try {
      pending = Promise.resolve(fetchFileContent(path));
    } catch (err) {
      pending = Promise.reject(err);
    }
    return pending.then(
      (content) => {
        if (typeof content === 'string') {
          if (!charged.has(path)) {
            if (content.length > budget.makefileChars) {
              overBudget = true;
              return null;
            }
            budget.makefileChars -= content.length;
            charged.add(path);
          }
          return content;
        }
        if (!isMissing(path)) unread.add(path);
        return null;
      },
      () => { unread.add(path); return null; });
  };
  const probeCache = Object.create(null);
  const fastReads = [...fastRoots].map(root => read(`${root}/Makefile`).then(text => [root, text]));
  const probed = probeFiles.map(file => findPkgRoot(file, read, probeCache).catch(() => { unread.add(file); return null; }));
  const [fastTexts, probedRoots] = await Promise.all([Promise.all(fastReads), Promise.all(probed)]);
  const unreadReason = () => `\`${[...unread][0]}\` could not be read`;
  if (unread.size > 0) return unchecked(unreadReason());
  if (overBudget) return unchecked(outOfTextBudget);

  const roots = new Map(fastTexts);
  const found = [...new Set(probedRoots.filter(root => typeof root === 'string' && !roots.has(root)))];
  if (roots.size + found.length > SUBJECT_SCOPE_ROOT_CAP) {
    return unchecked(`it changes more than ${SUBJECT_SCOPE_ROOT_CAP} packages`);
  }
  // The probe already read these; the loader answers from its cache.
  for (const [root, text] of await Promise.all(found.map(root => read(`${root}/Makefile`).then(text => [root, text])))) {
    roots.set(root, text);
  }
  if (unread.size > 0) return unchecked(unreadReason());
  if (overBudget) return unchecked(outOfTextBudget);
  if (roots.size === 0) return result();

  const ownNames = new Map();
  let unlisted = null;
  let nameCount = 0;
  for (const [root, text] of roots) {
    const collected = text ? subjectScopeMakefileNames(text) : { names: [], templated: false };
    ownNames.set(root, collected.names);
    nameCount += collected.names.length;
    if (!unlisted && collected.templated) unlisted = `\`${root}/Makefile\` builds package names from make expansions`;
    // An included `.mk` beside the Makefile (lang/perl/perlbase.mk) defines
    // packages the Makefile itself does not show.
    if (!unlisted) {
      const mk = files.find(f => f.startsWith(`${root}/`) && f.endsWith('.mk') && !f.slice(root.length + 1).includes('/'));
      if (mk) unlisted = `\`${mk}\` defines package names the package Makefile does not show`;
    }
  }
  if (!unlisted && nameCount > SUBJECT_SCOPE_NAME_CAP) unlisted = `the packages it changes define more than ${SUBJECT_SCOPE_NAME_CAP} names`;

  let checked = 0;
  for (const names of ownNames.values()) {
    for (const name of names) {
      if (++checked > SUBJECT_SCOPE_NAME_CAP) break;
      const hit = scopeExactMatch(name, tokenForms) ?? scopeFuzzyMatch(name, tokenComps);
      if (hit !== undefined) {
        successes.push(`✅ Subject prefix \`${hit}\` names a package this commit changes`);
        return result();
      }
    }
  }
  // Not a gap in this run: the names are generated, and no read would list them.
  if (unlisted) return unchecked(unlisted, false);

  const rootList = [...roots.keys()];
  const describe = (root) => {
    const name = (ownNames.get(root) || [])[0];
    return name ? `\`${root}/\` (package \`${name}\`)` : `\`${root}/\``;
  };
  const shown = rootList.slice(0, 3).map(describe);
  const more = rootList.length - shown.length;
  const list = more > 0
    ? `${shown.join(', ')} and ${more} more`
    : (shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0]);
  const suggestion = (ownNames.get(rootList[0]) || [])[0] || rootList[0].slice(rootList[0].lastIndexOf('/') + 1);
  findings.push(`Subject prefix \`${prefix.chain}\` does not name anything this commit changes: it changes ${list}. ` +
    `Name the package or subsystem the commit changes (\`${suggestion}: …\`), or \`treewide: \` for a change that spans the tree. ` +
    `If the prefix is deliberate — the fix belongs to a different package than the file it edits, or it names a device, ` +
    `a subtarget or an upstream kernel subsystem — nothing needs changing here.`);
  return result();
}

// Whether the subject names the version. apk's version format makes a Makefile
// respell what upstream calls it (`10.3_p1` for `10.3p1`), so any separator
// matches any other, and one next to a letter may be missing.
export function matchVersionString(subject, version) {
  // Longer than any version, and a pattern built from it could be too big.
  if (version.length > 200) return subject.includes(version);
  const parts = version.match(/\d+|[a-z]+/gi) || [];
  const pattern = parts.map((part, i) => {
    const betweenNumbers = /^\d/.test(part) && /^\d/.test(parts[i - 1] || '');
    const separator = i === 0 ? '' : `[^\\da-z\\s]${betweenNumbers ? '+' : '*'}`;
    return separator + part.replace(/^0*(?=\d)/, '0*');
  }).join('');
  // Not a piece of a longer number or version: 1.2 is not in 11.25 or 3.1.2.
  return new RegExp(`(?<!\\d|\\d\\.)${pattern}(?!\\d|\\.\\d)`, 'i').test(subject);
}

// PKG_LICENSE holds SPDX identifiers, and every judgement below is made
// against the official SPDX license list shipped in ./spdx-licenses.js -
// nothing here is hand-maintained guesswork. A suggestion is only ever
// offered after it has been confirmed to be a real identifier.
const SPDX_ID_BY_LOWERCASE = new Map();
for (const id of SPDX_LICENSE_IDS) {
  SPDX_ID_BY_LOWERCASE.set(id.toLowerCase(), id);
}

const quoteList = (ids) => ids.map(id => `'${id}'`).join(' or ');

// A bare version reads as either the -only or the -or-later variant, so both
// are offered; a '+' suffix says -or-later on its own.
function versionedSuggestions(family, version, orLater) {
  const wanted = orLater
    ? [`${family}-${version}-or-later`]
    : [`${family}-${version}-only`, `${family}-${version}-or-later`];
  const real = wanted.filter(id => SPDX_LICENSE_IDS.has(id));
  return real.length > 0 ? quoteList(real) : null;
}

// Returns null for a valid identifier, otherwise { reason, suggestion }.
// `suggestion` may be null when SPDX retired an id without a successor and
// nothing can honestly be recommended in its place.
export function checkSpdxIdentifier(token) {
  // 'LicenseRef-...' is how SPDX names a license it does not list, so a
  // proprietary or vendor license spelled that way is already correct.
  if (SPDX_LICENSE_IDS.has(token) || SPDX_EXCEPTION_IDS.has(token) || /^LicenseRef-/i.test(token)) {
    return null;
  }

  if (SPDX_DEPRECATED.has(token)) {
    const replacement = SPDX_DEPRECATED.get(token);
    return {
      reason: 'is deprecated by SPDX',
      suggestion: replacement ? quoteList(replacement.split(' or ')) : null
    };
  }

  // Right identifier, wrong capitalization (e.g. 'BSD-2-clause').
  const exact = SPDX_ID_BY_LOWERCASE.get(token.toLowerCase());
  if (exact) {
    return { reason: 'is written with the wrong capitalization', suggestion: `'${exact}'` };
  }

  // Informal GPL-family spellings: GPLv2, GPL2, LGPLv2.1+, AGPLv3, GPL-2 ...
  const informal = token.match(/^([AaLl]?[Gg][Pp][Ll])[\s_-]*v?(\d)(\.\d+)?(\+)?$/);
  if (informal) {
    const family = informal[1].toUpperCase();
    const version = `${informal[2]}${informal[3] || '.0'}`;
    const suggestion = versionedSuggestions(family, version, !!informal[4]);
    if (suggestion) {
      return { reason: 'is not an SPDX identifier', suggestion };
    }
  }

  // 'GPL-2.0-or-later-with-Autoconf-exception-2.0' spells with a hyphen what
  // SPDX joins with the WITH operator.
  const withExc = token.match(/^(.+?)-with-(.+)$/i);
  if (withExc) {
    const base = SPDX_ID_BY_LOWERCASE.get(withExc[1].toLowerCase());
    const exception = [...SPDX_EXCEPTION_IDS].find(id => id.toLowerCase() === withExc[2].toLowerCase());
    if (base && exception) {
      return { reason: 'is not an SPDX identifier', suggestion: `'${base} WITH ${exception}'` };
    }
  }

  // '-later' instead of '-or-later', a common slip.
  if (/-later$/.test(token)) {
    const fixed = token.replace(/-later$/, '-or-later');
    if (SPDX_LICENSE_IDS.has(fixed)) {
      return { reason: 'is not an SPDX identifier', suggestion: `'${fixed}'` };
    }
  }

  // Slash-joined pairs such as 'MIT/X11' name two identifiers at once.
  if (token.includes('/')) {
    const parts = token.split('/').map(p => SPDX_ID_BY_LOWERCASE.get(p.toLowerCase())).filter(Boolean);
    if (parts.length > 0) {
      return {
        reason: 'is not an SPDX identifier',
        suggestion: `${quoteList(parts)} (one identifier per license, joined with OR when a package really is dual-licensed)`
      };
    }
  }

  // A license family without the variant that SPDX actually names.
  const families = {
    bsd: ['BSD-3-Clause', 'BSD-2-Clause'],
    apache: ['Apache-2.0'],
    lgpl: ['LGPL-2.1-or-later', 'LGPL-3.0-or-later'],
    gpl: ['GPL-2.0-or-later', 'GPL-3.0-or-later'],
    mpl: ['MPL-2.0'],
    zlib: ['Zlib'],
    'public-domain': ['CC0-1.0', 'Unlicense'],
    publicdomain: ['CC0-1.0', 'Unlicense'],
    'public domain': ['CC0-1.0', 'Unlicense']
  };
  const family = families[token.toLowerCase()];
  if (family) {
    const real = family.filter(id => SPDX_LICENSE_IDS.has(id));
    if (real.length > 0) {
      return { reason: 'names a license family rather than an SPDX identifier', suggestion: quoteList(real) };
    }
  }

  return { reason: 'is not a known SPDX identifier', suggestion: null };
}

// Trees whose Makefiles describe build infrastructure instead of a software
// package: `target/` holds target/subtarget and image definitions, `tools/` and
// `toolchain/` host-side build helpers. None of them carry PKG_MAINTAINER,
// PKG_LICENSE or PKG_LICENSE_FILES, so adding such a Makefile must not be
// reported as a new package missing its mandatory metadata.
const NON_PACKAGE_MAKEFILE_ROOTS = new Set(['target', 'tools', 'toolchain']);

export function isPackageMakefilePath(filePath) {
  if (!filePath) return false;
  const normalized = filePath.trim().replace(/^\.\//, '');
  if (normalized !== 'Makefile' && !normalized.endsWith('/Makefile')) return false;

  const parts = normalized.split('/');
  // The top-level Makefile is the build system entry point, not a package.
  if (parts.length === 1) return false;
  if (NON_PACKAGE_MAKEFILE_ROOTS.has(parts[0])) return false;
  return true;
}

// Every package recipe in the OpenWrt trees includes $(TOPDIR)/rules.mk, and
// none of the kbuild or source-tree Makefiles kept beside them does.
const RULES_MK_INCLUDE = {
  added: /^\+[ \t]*-?include[ \t]+\$(?:\(TOPDIR\)|\{TOPDIR\})\/rules\.mk[ \t]*(?:#.*)?\r?$/m,
  removed: /^-[ \t]*-?include[ \t]+\$(?:\(TOPDIR\)|\{TOPDIR\})\/rules\.mk[ \t]*(?:#.*)?\r?$/m
};

// 'added' or 'removed' when the diff's header says the patch adds or deletes
// the whole file, else null. Only the header is read: a content line can
// spell '--- /dev/null' too.
function wholeFileSide(fileDiff) {
  for (let start = 0; start < fileDiff.length;) {
    let end = fileDiff.indexOf('\n', start);
    if (end === -1) end = fileDiff.length;
    const line = fileDiff.slice(start, end);
    if (line.startsWith('@@')) break;
    if (/^---[ \t]+\/dev\/null\r?$/.test(line)) return 'added';
    if (/^\+\+\+[ \t]+\/dev\/null\r?$/.test(line)) return 'removed';
    start = end + 1;
  }
  return null;
}

// Whether a Makefile sits inside a package rather than at a package root: a
// kbuild file or a source tree's own Makefile, which follows its project's
// conventions, not a recipe's. `fileDiff` is the file's part of the patch;
// `side` says whether it adds or removes the whole file, and is read from its
// header when not given. Build infrastructure, the top-level Makefile and
// hidden paths never are: the rules.mk test below holds for package trees
// only, and toolchain/ recipes reach rules.mk through a common.mk.
export function isNestedMakefile(filePath, fileDiff, side) {
  if (!isPackageMakefilePath(filePath)) return false;
  const path = filePath.trim().replace(/^\.\//, '');
  if (!tooDeepForPackageRoot(path)) {
    const fast = getFastPkgRoot(path);
    if (fast === null) return false;
    // A root other than its own directory: package/kernel/foo/src/Makefile.
    if (typeof fast === 'string') return fast !== path.slice(0, -'/Makefile'.length);
  }
  // The path does not tell. An added or removed file is all in the patch, so
  // its content decides; a changed one is only partly there, so it is not
  // left out on a guess.
  const whole = side === undefined ? wholeFileSide(fileDiff || '') : side;
  if (whole !== 'added' && whole !== 'removed') return false;
  return !RULES_MK_INCLUDE[whole].test(fileDiff || '');
}

// Whether a Makefile is an OpenWrt package recipe, the one kind with PKG_*
// metadata and package blocks: neither build infrastructure nor nested.
export function isPackageRecipeMakefile(filePath, fileDiff, side) {
  return isPackageMakefilePath(filePath) && !isNestedMakefile(filePath, fileDiff, side);
}

// Collect the package recipes a patch adds (`--- /dev/null`) or removes
// (`+++ /dev/null`), as isPackageRecipeMakefile() tells them apart from
// build infrastructure and from the Makefiles nested inside a package.
export function collectPackageMakefiles(commitPatch, direction) {
  const regex = direction === 'added'
    ? /^---\s+\/dev\/null\r?\n\+\+\+\s+b\/(.*)\r?$/gm
    : /^---\s+a\/(.*)\r?\n\+\+\+\s+\/dev\/null\r?$/gm;

  const paths = [];
  for (const fileDiff of commitPatch.split(/^diff --git /m)) {
    let match;
    while ((match = regex.exec(fileDiff)) !== null) {
      const filePath = match[1].trim();
      if (isPackageRecipeMakefile(filePath, fileDiff, direction)) {
        paths.push(filePath);
      }
    }
  }
  return paths;
}

// The only repository where a package's own DEFAULT assignment is allowed to
// pull it into buildbot default images; everywhere else (feeds) that
// decision belongs to the main repo, not the package itself.
const MAIN_REPO_FULLNAME = 'openwrt/openwrt';

// GitHub treats owner/repo case-insensitively, so normalise both sides. The
// constant is lowercase today, but nothing stops a later edit from spelling it
// OpenWrt/OpenWrt and silently exempting nobody. An absent value counts as
// "not the main repo" (fail towards reporting) rather than skipping the check.
function isMainRepo(repoFullname) {
  return typeof repoFullname === 'string' &&
    repoFullname.toLowerCase() === MAIN_REPO_FULLNAME.toLowerCase();
}

// A make expansion is `$(...)` or `${...}`, and it nests: `$(if $(CONFIG_X),/x)`
// is one expansion, not two. Returns the top-level spans as [start, end) in
// order, or null when a `$(` is never closed and the line cannot be read.
export function makeExpansionSpans(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') continue;
    const open = text[i + 1];
    if (open !== '(' && open !== '{') continue;
    const close = open === '(' ? ')' : '}';
    let depth = 0;
    let j = i + 1;
    for (; j < text.length; j++) {
      if (text[j] === open) depth++;
      else if (text[j] === close && --depth === 0) break;
    }
    if (depth !== 0) return null;
    spans.push([i, j + 1]);
    i = j;
  }
  return spans;
}

// Just the literal text, with every expansion cut out. Cutting can only ever
// remove characters, so whitespace left here is whitespace the author typed
// outside any expansion - never a seam introduced by the cut.
export function literalOutsideExpansions(text, spans) {
  let out = '';
  let at = 0;
  for (const [s, e] of spans) {
    out += text.slice(at, s);
    at = e;
  }
  return out + text.slice(at);
}

// Make functions: their name is followed by whitespace that separates it from
// the arguments and never reaches the expanded text.
const MAKE_FUNCTIONS = new Set([
  'abspath', 'addprefix', 'addsuffix', 'and', 'basename', 'call', 'dir', 'error',
  'eval', 'file', 'filter', 'filter-out', 'findstring', 'firstword', 'flavor',
  'foreach', 'guile', 'if', 'info', 'intcmp', 'join', 'lastword', 'let', 'notdir',
  'or', 'origin', 'patsubst', 'realpath', 'shell', 'sort', 'strip', 'subst',
  'suffix', 'value', 'warning', 'wildcard', 'word', 'wordlist', 'words',
]);

// Whether a line holds whitespace that can end up in what it expands to: any
// in the literal text, and inside an expansion any but the separator after a
// function name, at every level of nesting. An unterminated `$(` cannot be
// read, so only its indentation is judged.
function hasStrayWhitespace(text, spans = makeExpansionSpans(text)) {
  if (spans === null) return /^[ \t]/.test(text);
  if (/[ \t]/.test(literalOutsideExpansions(text, spans))) return true;
  for (const [start, end] of spans) {
    let inner = text.slice(start + 2, end - 1);
    const fn = inner.match(/^([a-z-]+)[ \t]+/);
    if (fn && MAKE_FUNCTIONS.has(fn[1])) inner = inner.slice(fn[0].length);
    if (hasStrayWhitespace(inner)) return true;
  }
  return false;
}

const PKG_NAME_REF = /\$(?:\(PKG_NAME\)|{PKG_NAME})/;

// Whether $(PKG_NAME) is passed to a `call` or `eval`, at any depth. The name
// beside one, as in PKG_SOURCE's `$(call version_abbrev,...)`, does not count.
// A `foreach` is judged whole, and a line make cannot parse keeps the old word
// match.
function pkgNameInCallOrEval(text) {
  const spans = makeExpansionSpans(text);
  if (spans === null) return /\b(?:call|eval)\b/.test(text);
  for (const [start, end] of spans) {
    const inner = text.slice(start + 2, end - 1);
    const passes = /^(?:call|eval)[ \t]/.test(inner) ||
      (/^foreach[ \t]/.test(inner) && /\$[({](?:call|eval)[ \t]/.test(inner));
    if (passes && PKG_NAME_REF.test(inner)) return true;
    if (pkgNameInCallOrEval(inner)) return true;
  }
  return false;
}

const NON_VERSION_MAKEFILE_VARS = new Set([
  'PKG_NAME', 'PKG_RELEASE', 'PKG_HASH', 'PKG_MIRROR_HASH',
  'PKG_MAINTAINER', 'PKG_LICENSE', 'PKG_LICENSE_FILES',
  'PKG_BUILD_DEPENDS', 'PKG_CONFIG_DEPENDS', 'PKG_BUILD_DIR',
  'PKG_BUILD_PARALLEL', 'PKG_INSTALL', 'PKG_FIXUP', 'PKG_FORTIFY_SOURCE',
  'PKG_SSP', 'PKG_ASLR_PIE', 'PKG_RELRO', 'PKG_SOURCE', 'PKG_SOURCE_URL',
  'PKG_SOURCE_PROTO', 'PKG_SOURCE_SUBDIR', 'PKG_CPE_ID', 'PKG_ABI_VERSION',
  'CMAKE_OPTIONS', 'CMAKE_INSTALL', 'MESON_ARGS', 'CONFIGURE_ARGS',
  'CONFIGURE_VARS', 'MAKE_FLAGS', 'MAKE_VARS', 'TARGET_CFLAGS',
  'TARGET_LDFLAGS', 'TARGET_CPPFLAGS', 'HOST_CFLAGS', 'HOST_LDFLAGS'
]);

// A package name written as a make expansion - `define Package/$(PKG_NAME)/...`,
// the near-universal recipe spelling across the feeds - still names one real
// package: resolve it against the Makefile's own variables so the install
// recipe and the conffiles block are matched by the package they both stand
// for, however each of them is spelled. A name that cannot be resolved (built
// by $(shell ...), or assigned outside the diff window) is returned unchanged
// and stays unsettled for the caller.
//
// One resolver per text, because every name resolved against it wants the same
// two things: the patch markers stripped off, and what each variable resolves
// to. Rebuilding both per name made a Makefile of N package blocks cost N
// passes over the whole text.
function makefilePkgNameResolver(makefileText) {
  const settled = new Map();
  let resolveVar = null;
  return (name) => {
    if (!name || !/\$[({]/.test(name) || !makefileText) return name;
    const known = settled.get(name);
    if (known !== undefined) return known;
    if (resolveVar === null) {
      // In a patch every assignment carries its own +/space marker, which the
      // line anchor in parseMakefileVar does not allow for. Removed lines are
      // dropped, as everywhere else in this audit.
      resolveVar = makefileVarResolver(makefileText.split('\n')
        .filter(line => !line.startsWith('-'))
        .map(line => line.replace(/^[ +]/, ''))
        .join('\n'));
    }
    const value = name.replace(/\$\(([A-Za-z0-9_-]+)\)|\$\{([A-Za-z0-9_-]+)\}/g, (match, p1, p2) => {
      const resolved = resolveVar((p1 || p2).trim());
      return resolved ? resolved : match;
    });
    settled.set(name, value);
    return value;
  };
}

// `Package/<x>/conffiles = <value>`, with or without the diff marker.
const CONFFILES_ASSIGNMENT = /^[ \t+]*Package\/([^\/\s]+)\/conffiles[ \t]*[:?+]?=(.*)$/;

export function extractConffilesMap(makefileText) {
  const map = new Map();
  if (!makefileText) return map;

  // Extract all define blocks for potential macro calls like $(call Package/foo/Default/conffiles)
  const defineBlocks = new Map();
  // A variant can take another package's list by assignment (weechat, zabbix).
  // Kept apart, so that it never shadows a define of that name.
  const assignedBlocks = new Map();
  const rawLines = makefileText.split('\n');
  let currentMacro = null;
  let currentLines = [];

  for (const rawLine of rawLines) {
    if (currentMacro === null) {
      if (rawLine.startsWith('-')) continue;
      const assignMatch = rawLine.match(CONFFILES_ASSIGNMENT);
      if (assignMatch) {
        const value = assignMatch[2].trim();
        if (value) {
          const name = `Package/${assignMatch[1]}/conffiles`;
          if (!assignedBlocks.has(name)) assignedBlocks.set(name, []);
          assignedBlocks.get(name).push(value);
        }
        continue;
      }
      // A define name runs to the first whitespace, parentheses included:
      // `define Package/$(PKG_NAME)/conffiles` is the ordinary spelling across
      // the feeds, and stopping at `(` captured `Package/$` instead, so the
      // block was invisible and the Makefile was reported as having none. The
      // expansion is captured whole and resolved where the map is keyed
      // below, so both halves compare the same package.
      const match = rawLine.match(/^[ \t+]*define\s+(\S+)/);
      if (match) {
        currentMacro = match[1];
        currentLines = [];
      }
    } else {
      if (/^[ \t+]*endef\b/.test(rawLine)) {
        defineBlocks.set(currentMacro, currentLines);
        currentMacro = null;
        currentLines = [];
      } else {
        if (!rawLine.startsWith('-')) {
          const cleaned = rawLine.replace(/^[ \t+]/, '').trim();
          if (cleaned && !cleaned.startsWith('#')) {
            currentLines.push(cleaned);
          }
        }
      }
    }
  }

  // Every block resolves against this one text, so a name's value is the same
  // wherever it appears: resolve it once for the whole extraction rather than
  // once per occurrence.
  const resolveOnce = makefileVarResolver(makefileText);
  // The block names resolve against the same text with its patch markers
  // stripped, which is a different text, so it gets a resolver of its own.
  const resolvePkgName = makefilePkgNameResolver(makefileText);

  const blockLines = (name) => defineBlocks.get(name) || assignedBlocks.get(name);

  function expandLines(lines, seenMacros = new Set()) {
    const result = [];
    for (const line of lines) {
      const callMatch = line.match(/^\$\(call\s+([^\)\s]+)\)/);
      // A block can also be referenced as a variable, `$(Package/foo/conffiles)`.
      const refMatch = callMatch ? null : line.match(/^\$\(([^\)\s]+)\)$/);
      if (callMatch || (refMatch && blockLines(refMatch[1]))) {
        const macroName = (callMatch || refMatch)[1];
        if (blockLines(macroName) && !seenMacros.has(macroName)) {
          const nextSeen = new Set(seenMacros);
          nextSeen.add(macroName);
          result.push(...expandLines(blockLines(macroName), nextSeen));
        }
      } else {
        // Expand known variables
        const expandedLine = line.replace(/\$\(([A-Za-z0-9_-]+)\)|\$\{([A-Za-z0-9_-]+)\}/g, (match, p1, p2) => {
          const varName = (p1 || p2).trim();
          if (varName === 'CONF_DIR') {
            return resolveOnce('CONF_DIR') || '/etc';
          }
          if (varName === 'config_directory') {
            return resolveOnce('config_directory') || '/etc/config';
          }
          const resolved = resolveOnce(varName);
          return resolved !== null ? resolved : match;
        });
        result.push(expandedLine);
      }
    }
    return result;
  }

  for (const [name, lines] of [...defineBlocks.entries(), ...assignedBlocks.entries()]) {
    const conffilesMatch = name.match(/^Package\/([^\/\s]+)\/conffiles$/);
    if (conffilesMatch) {
      const pkg = resolvePkgName(conffilesMatch[1]);
      if (!map.has(pkg)) map.set(pkg, new Set());
      const expanded = expandLines(lines);
      for (const l of expanded) {
        map.get(pkg).add(l);
      }
    }
  }

  return map;
}

export function extractDefinedPackages(makefileText) {
  const pkgs = new Set();
  if (!makefileText) return pkgs;
  // The name runs to the next `/` or to whitespace, parentheses included, so
  // `define Package/$(PKG_NAME)` names the package `$(PKG_NAME)` the same way
  // the conffiles map and the install scanner do. The `\b` this replaces could
  // not follow a `)`, so an expansion was dropped here too.
  const regex = /(?:^|\n)[ \t+]*define\s+Package\/([^\s/]+)/g;
  const resolvePkgName = makefilePkgNameResolver(makefileText);
  let m;
  while ((m = regex.exec(makefileText)) !== null) {
    pkgs.add(resolvePkgName(m[1]));
  }
  return pkgs;
}

// The paths an install line puts under the destination root, or
// `unresolvable: true` when the line names a set that cannot be known from the
// Makefile. `paths` is always an array: one install line can install several
// files, and resolving only the one next to `$(1)` left the rest unchecked
// while the line still reported a pass.
// Which package's install recipe each line of a Makefile sits in, keyed by the
// line's own text. A diff is a window: the hunk that changes an install line
// often shows neither its `define Package/<pkg>/install` nor a funcname
// context naming it, and the whole file does. Reads a diff chunk as well as a
// plain Makefile - a removed line is skipped and the markers stripped, as in
// extractConffilesMap. A line that appears in two recipes maps to null,
// because then it names no single package.
export function extractInstallLinePackages(makefileText) {
  const map = new Map();
  if (!makefileText) return map;

  let currentPkg = null;
  for (const rawLine of makefileText.split('\n')) {
    if (rawLine.startsWith('-')) continue;
    const defineMatch = rawLine.match(/^[ \t+]*define\s+(\S+)/);
    if (defineMatch) {
      const installMatch = defineMatch[1].match(/^Package\/([^\/\s]+)\/install$/);
      currentPkg = installMatch ? installMatch[1] : null;
      continue;
    }
    if (/^[ \t+]*endef\b/.test(rawLine)) {
      currentPkg = null;
      continue;
    }
    if (currentPkg === null) continue;
    const key = rawLine.replace(/^[ \t+]/, '').trim();
    if (!key) continue;
    map.set(key, map.has(key) && map.get(key) !== currentPkg ? null : currentPkg);
  }
  return map;
}

// `$(if <condition>,<command>)` runs the one command, so that is what gets
// read. With an else branch the line is left as it is, and ends unresolved.
function unwrapConditionalCommand(command) {
  let text = command.trim();
  // No recipe nests deeper, and every level reads the text again.
  for (let level = 0; level < 4 && /^\$\(if\s/.test(text) && text.endsWith(')'); level++) {
    const commas = [];
    let depth = 0;
    let end = -1;
    for (let i = 1; i < text.length && end < 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) end = i;
      else if (text[i] === ',' && depth === 1) commas.push(i);
    }
    if (end !== text.length - 1 || commas.length === 0) return text;
    if (commas.length > 1 && text.slice(commas[1] + 1, end).trim()) return text;
    text = text.slice(commas[0] + 1, commas[1] ?? end).trim();
  }
  return text;
}

const CREATES_DIRECTORY = /\$[({]INSTALL_DIR[)}]|\bmkdir\b|\binstall\s+-d\b/;
const NOT_INSTALLING = /^[@+-]*(?:#|(?:rm|rmdir|mkdir|chmod|chown|\$[({]RM[)}]|install\s+-d)\s)/;

// Only genuine configuration asks for a conffiles entry: INSTALL_CONF is the
// macro for installing it and /etc/config/ is the UCI home. A bare `$(1)/etc`
// also holds capability files, profile.d snippets and other payload that is
// not user configuration at all.
function installsConfiguration(command) {
  if (NOT_INSTALLING.test(command)) return false;
  // The end of a multi-line `$(INSTALL_DIR) \` that starts above the hunk.
  const words = command.split(/\s+/).filter(word => word && word !== '\\');
  if (words.length > 1 && words.every(word => /^\$\$?[({]1[)}]\//.test(word))) return false;
  return command.includes('INSTALL_CONF') ||
    (command.includes('$(1)/etc/config') && !command.includes('INSTALL_DIR'));
}

// The directories the recipes of a Makefile or its diff create under the
// destination root. `$(INSTALL_CONF) foo.conf $(1)/etc/foo` installs
// /etc/foo/foo.conf when /etc/foo is one of them.
function extractCreatedDirectories(makefileText, resolveVar) {
  const directories = new Set();
  if (!makefileText || !CREATES_DIRECTORY.test(makefileText)) return directories;
  const text = makefileText.split('\n').filter(line => !line.startsWith('-'))
    .map(line => line.replace(/^[ +]/, '')).join('\n').replace(/\\\r?\n/g, ' ');
  for (const line of text.split('\n')) {
    if (!CREATES_DIRECTORY.test(line)) continue;
    for (const command of line.split(/[;&|]+/)) {
      if (!CREATES_DIRECTORY.test(command)) continue;
      for (const word of command.replace(/['"]/g, '').split(/\s+/)) {
        // Longer than any real path, and each prefix of it is stored below.
        if (word.length > 512) continue;
        const match = word.match(/^\$\$?(?:\(1\)|\{1\})(\/.*)$/);
        if (!match) continue;
        let directory = expandInstallPath(match[1], resolveVar).replace(/\/+/g, '/').replace(/\/$/, '');
        // Creating a directory creates the ones above it as well.
        while (directory && !directories.has(directory)) {
          directories.add(directory);
          directory = directory.slice(0, directory.lastIndexOf('/'));
        }
      }
    }
  }
  return directories;
}

function expandInstallPath(text, resolveVar) {
  const out = text
    .replace(/\$(?:\(CONF_DIR\)|\{CONF_DIR\})/g, '/etc')
    .replace(/\$(?:\(config_directory\)|\{config_directory\})/g, '/etc/config');
  if (!resolveVar) return out;
  return out.replace(/\$\(([A-Za-z0-9_-]+)\)|\$\{([A-Za-z0-9_-]+)\}/g, (m, p1, p2) => {
    const resolved = resolveVar((p1 || p2).trim());
    return resolved !== null ? resolved : m;
  });
}

// `resolveVar` lets the caller resolve a name once for all the install lines it
// reads out of one Makefile, instead of once per line: resolution is a pure
// function of the text and the name, so a resolver belonging to one text
// answers exactly as a fresh resolution would. Omit it and every line builds
// its own. `directories` are the ones the recipes create, see above.
//
// Only a single command is read. Its destination is the word after `-t`, or
// else its last word, and has to start with `$(1)`. A line that chains
// commands, or that continues without `-t`, is left undetermined.
export function extractInstalledConfigPath(contentLine, makefileText, resolveVar = null, directories = null) {
  if (/;|&&|\|/.test(contentLine)) return { paths: [], unresolvable: true };
  const continued = /\\\s*$/.test(contentLine);
  const words = contentLine.replace(/\\\s*$/, '').trim().split(/\s+/).filter(Boolean);
  const t = words.findIndex(word => word === '-t' || word === '--target-directory');
  let last;
  if (t !== -1 && t + 1 < words.length) {
    last = words.splice(t, 2)[1];
  } else if (continued && words.length > 1) {
    return { paths: [], unresolvable: true };
  } else {
    last = words.pop() || '';
  }
  const destination = last.replace(/['"]/g, '').match(/^\$\$?(?:\(1\)|\{1\})(.*)$/);
  if (!destination) return { paths: [], unresolvable: true };

  // Everything between the install macro and the destination is a source. The
  // leading word is the macro or command - `$(INSTALL_CONF)`, `$(CP)`, `ln` -
  // which a source is told apart from by carrying a path. An option is not a
  // source either, and only `install`'s mode, owner and group take a value of
  // their own; `cp -r` does not, so a flag must not swallow the file after it.
  const TAKES_A_VALUE = /^(?:-[mog]|--mode|--owner|--group)$/;
  if (words.length > 0 && !words[0].includes('/')) words.shift();
  const rawSources = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].startsWith('-')) {
      if (TAKES_A_VALUE.test(words[i])) i++;
      continue;
    }
    rawSources.push(words[i].replace(/['"]/g, ''));
  }
  let target = destination[1];

  const resolve = resolveVar || (makefileText ? makefileVarResolver(makefileText) : null);
  const expandVars = (str) => expandInstallPath(str, resolve);

  target = expandVars(target).replace(/['"]/g, '').replace(/\/+/g, '/');

  // A `)` left over belongs to a make function around the command.
  if (/\$[({]|\)/.test(target) || !target.startsWith('/')) {
    return { paths: [], unresolvable: true };
  }

  // Only a directory, with the command that names it above the hunk.
  if (words.length === 0 && (/^\/etc\/config\/?$/.test(target) || directories?.has(target.replace(/\/$/, '')))) {
    return { paths: [], unresolvable: false };
  }

  const underEtc = (path) => path === '/etc' || path.startsWith('/etc/');

  // A destination that is a directory takes each source under its own name.
  if (target === '/etc' || target === '/etc/config' || target.endsWith('/') || directories?.has(target)) {
    const dir = target.endsWith('/') ? target : target + '/';
    if (!underEtc(dir)) return { paths: [], unresolvable: false };
    const paths = [];
    for (const rawSource of rawSources) {
      const basename = expandVars(rawSource).replace(/['"]/g, '').split('/').pop();
      // A glob, an unresolved expansion or a directory source ('.', '..', a
      // trailing slash) names no single file, so what lands in the directory
      // is unknowable - not equal to the directory itself. Returning the bare
      // directory made a Makefile that correctly lists '/etc/config/foo' look
      // as though it were missing an entry for '/etc/config/'.
      if (!basename || basename === '.' || basename === '..' || /[*?[\]$({]/.test(basename)) {
        return { paths: [], unresolvable: true, directory: dir };
      }
      paths.push(dir + basename);
    }
    // Nothing recognisable to append: judge the destination on its own, as
    // before, rather than claiming the line installs nothing.
    if (paths.length === 0) {
      return { paths: underEtc(target) ? [target] : [], unresolvable: false };
    }
    return { paths: paths.filter(underEtc), unresolvable: false };
  }

  return { paths: underEtc(target) ? [target] : [], unresolvable: false };
}

// A conffiles entry that still holds make expansions is compared with an
// installed path piece by piece rather than through a regex built from it.
// Turning each expansion into one '[^/]+' group gave the engine every way of
// splitting a path segment between adjacent groups, which is seconds of CPU on
// a path that does not match - the whole Worker budget on an entry a
// contributor can write. The expansions a group was built for are the ones
// recognised here; anything else (a nested call, a name holding a regex
// metacharacter) stays literal and so matches no resolved path, exactly as the
// escaped pattern did.
const MAKEFILE_EXPANSION_IN_PATH = /\$\([^.*+?^${}()|[\]\\]+\)|\$\{[^.*+?^${}()|[\]\\]+\}/g;

// The entry as literal pieces with a number for each run of unknown
// characters. Two expansions side by side are one run, not two: that leaves no
// ambiguity about where the first ends and the second begins. The number is how
// many expansions the run collapses, and so the fewest characters it can stand
// for - an expansion was a `[^/]+` group, which never matched an empty string,
// so `$(A)$(B)` must still need two characters rather than one.
function tokenizeConffilesEntry(entry) {
  const parts = [];
  const pushLiteral = (text) => { if (text) parts.push(text); };
  let last = 0;
  let match;
  MAKEFILE_EXPANSION_IN_PATH.lastIndex = 0;
  while ((match = MAKEFILE_EXPANSION_IN_PATH.exec(entry)) !== null) {
    pushLiteral(entry.slice(last, match.index));
    if (typeof parts[parts.length - 1] === 'number') parts[parts.length - 1]++;
    else parts.push(1);
    last = match.index + match[0].length;
  }
  pushLiteral(entry.slice(last));
  return parts;
}

// An expansion names characters inside one path segment, never a '/' of its
// own, so the two sides must have the same number of segments.
function conffilesEntrySegments(parts) {
  const segments = [[]];
  for (const part of parts) {
    if (typeof part === 'number') {
      segments[segments.length - 1].push(part);
      continue;
    }
    const chunks = part.split('/');
    if (chunks[0]) segments[segments.length - 1].push(chunks[0]);
    for (let i = 1; i < chunks.length; i++) segments.push(chunks[i] ? [chunks[i]] : []);
  }
  return segments;
}

// One segment: the literals before and after an unknown run are anchored, the
// ones between it and the next are found left to right, and every run must eat
// as many characters as it collapsed expansions. Taking the leftmost occurrence
// of each literal leaves the most room for the rest, so one pass decides the
// segment.
function conffilesSegmentMatches(items, text) {
  if (!items.some(item => typeof item === 'number')) return items.join('') === text;

  let pos = 0;
  let from = 0;
  let to = items.length;
  if (typeof items[0] !== 'number') {
    if (!text.startsWith(items[0])) return false;
    pos = items[0].length;
    from = 1;
  }
  let end = text.length;
  if (typeof items[items.length - 1] !== 'number') {
    const suffix = items[items.length - 1];
    if (!text.endsWith(suffix)) return false;
    end = text.length - suffix.length;
    to = items.length - 1;
  }

  for (let i = from; i < to; i++) {
    if (typeof items[i] === 'number') {
      pos += items[i];
      continue;
    }
    const at = text.indexOf(items[i], pos);
    if (at < 0 || at + items[i].length > end) return false;
    pos = at + items[i].length;
  }
  return pos <= end;
}

function conffilesEntryCoversPath(entrySegments, pathSegments) {
  if (entrySegments.length !== pathSegments.length) return false;
  for (let i = 0; i < entrySegments.length; i++) {
    if (!conffilesSegmentMatches(entrySegments[i], pathSegments[i])) return false;
  }
  return true;
}

// What a set of conffiles entries can cover, read once for the whole set
// instead of once per entry per install line.
//
// `literals` holds every entry's own text, because the three questions asked
// of that text - is it the path, is it a directory holding the path - are
// answered below by looking the path's own prefixes up rather than by walking
// the entries. Only an entry that still holds a make expansion reaches the
// segment matcher, and the tokenizer keeps no variable names, so entries that
// differ only in which variables they name are one shape to it.
function conffilesEntryIndex(entries) {
  const literals = new Set();
  const shapesBySegmentCount = new Map();
  const seenShapes = new Set();
  let anyTooVague = false;
  for (const entry of entries) {
    literals.add(entry);
    if (!entry.includes('$')) continue;
    const segments = conffilesEntrySegments(tokenizeConffilesEntry(entry));
    // What makes an entry unjudgeable is several runs competing for the
    // characters of one path segment. Runs in different segments do not
    // compete - '/etc/$(A)/$(B)/$(C)/$(D)' names one path per segment and is
    // as clear as a single expansion - so the count below is per segment.
    let maxRuns = 0;
    for (const items of segments) {
      let runs = 0;
      for (const item of items) if (typeof item === 'number') runs++;
      if (runs > maxRuns) maxRuns = runs;
    }
    // More unresolved runs in one segment than any recipe in the feeds
    // writes: such a segment stands for too many paths to hold an install
    // line to, so the entry is not judged at all rather than judged on a
    // guess. It is still reported, below, for every path it leaves unchecked.
    if (maxRuns > 3) {
      anyTooVague = true;
      continue;
    }
    if (maxRuns === 0) continue;
    const shapeKey = JSON.stringify(segments);
    if (seenShapes.has(shapeKey)) continue;
    seenShapes.add(shapeKey);
    const bucket = shapesBySegmentCount.get(segments.length);
    if (bucket) bucket.push(segments);
    else shapesBySegmentCount.set(segments.length, [segments]);
  }
  return { literals, shapesBySegmentCount, anyTooVague };
}

// An entry covers a path by its own text when it is the path, when it ends in
// '/' and the path starts with it, or when the path starts with it plus a '/'.
// Each of those says the entry is the join of a prefix of the path's own
// segments, with or without a trailing slash, and a path has a handful of
// prefixes however many entries the block lists.
function conffilesLiteralCovers(literals, path, pathSegments) {
  if (literals.has(path)) return true;
  let prefix = '';
  for (let i = 0; i < pathSegments.length - 1; i++) {
    prefix = i === 0 ? pathSegments[0] : `${prefix}/${pathSegments[i]}`;
    if (literals.has(prefix) || literals.has(`${prefix}/`)) return true;
  }
  return false;
}

export function validateConffilesCoverage(conffilesMap, installedFiles, defaultPkg, errors, successes, definedPackages = new Set(), isAddedMakefile = true, notices = null) {
  if (conffilesMap.size === 0) {
    // A Makefile with no conffiles block at all is only asked for one when the
    // pull request wrote the Makefile. Asking an established package for a
    // block it never had turns a pull request red over lines nobody in it
    // wrote - it only starts installing configuration from a recipe that was
    // already there. What a block that does exist must list is verified below.
    if (!isAddedMakefile) return { incomplete: false };
    errors.push("- Makefile installs configuration files under /etc/, but is missing the required 'conffiles' section. Please add a 'define Package/<pkgname>/conffiles' block listing each installed config file path (e.g. '/etc/config/<pkgname>'), terminated with 'endef'.");
    return { incomplete: false };
  }

  if (!installedFiles || installedFiles.length === 0) {
    return { incomplete: false };
  }

  // Reading a set of entries is a pure function of the set, so each one is
  // read once for the whole pairing rather than once per install line.
  const indexes = new Map();
  const indexOf = (entries) => {
    let index = indexes.get(entries);
    if (index === undefined) {
      index = conffilesEntryIndex(entries);
      indexes.set(entries, index);
    }
    return index;
  };

  // The union of every block the Makefile really defines, for an install line
  // whose own package is unsettled. It is the same union for every such line,
  // so build it once instead of per line.
  let definedUnion;
  const definedBlocks = () => {
    if (definedUnion === undefined) {
      const candidates = [...conffilesMap.keys()]
        .filter(pkg => definedPackages.size === 0 || definedPackages.has(pkg));
      definedUnion = candidates.length > 0
        ? new Set(candidates.flatMap(pkg => [...conffilesMap.get(pkg)]))
        : null;
    }
    return definedUnion;
  };

  let missingCount = 0;
  let unverifiableCount = 0;
  for (const item of installedFiles) {
    let pkgEntries = null;
    let targetPkg = item.pkg || defaultPkg;

    if (item.pkg) {
      pkgEntries = conffilesMap.get(item.pkg);
    } else if (defaultPkg && conffilesMap.has(defaultPkg)) {
      pkgEntries = conffilesMap.get(defaultPkg);
      targetPkg = defaultPkg;
    }

    // The package behind the install line is not settled: the recipe was not
    // in the diff window, or the funcname context for the hunk was an `ifeq`
    // from inside it rather than its `define`. Judge the path against every
    // conffiles block the Makefile really defines, rather than insisting on
    // the directory name - which a Makefile shipping only sub-packages
    // (foo-server, foo-client) never uses - or on the Makefile defining
    // exactly one package.
    //
    // A name that is still a make expansion got here unresolved, so it names
    // no package either. A resolved one does, and is held to its own block:
    // accepting the union for it passed a '$(PKG_NAME)/install' recipe whose
    // package has no block at all, on the strength of a sub-package's. Either
    // way the finding below names the recipe the install line sits in - naming
    // the first block in the map instead told the contributor to add the path
    // to a package their line has nothing to do with.
    const pkgUnsettled = !item.pkg || item.pkgCertain === false || /\$[({]/.test(item.pkg);
    if (!pkgEntries && pkgUnsettled) {
      pkgEntries = definedBlocks();
    }

    if (!pkgEntries) {
      missingCount++;
      const pkgDesc = item.pkg || (defaultPkg ? `'${defaultPkg}'` : 'the target package');
      errors.push(`- Makefile installs configuration files under /etc/, but is missing the required 'conffiles' section for package ${pkgDesc.startsWith("'") ? pkgDesc : `'${pkgDesc}'`}. Please add a 'define Package/${item.pkg || defaultPkg || '<pkgname>'}/conffiles' block listing each installed config file path (e.g. '/etc/config/<pkgname>'), terminated with 'endef'.`);
      continue;
    }

    const { literals, shapesBySegmentCount, anyTooVague } = indexOf(pkgEntries);
    const pathSegments = item.path.split('/');
    let hasPath = conffilesLiteralCovers(literals, item.path, pathSegments);
    if (!hasPath) {
      const shapes = shapesBySegmentCount.get(pathSegments.length);
      if (shapes) hasPath = shapes.some(segments => conffilesEntryCoversPath(segments, pathSegments));
    }
    // An entry too vague to judge only matters for a path nothing else covers.
    const tooVague = !hasPath && anyTooVague;

    if (!hasPath) {
      if (tooVague) {
        unverifiableCount++;
        notices?.push(`Could not verify that 'define Package/${targetPkg}/conffiles' lists '${item.path}': its entries name the path only through unresolved make expansions.`);
        continue;
      }
      missingCount++;
      errors.push(`- Makefile installs '${item.path}', but 'define Package/${targetPkg}/conffiles' does not list it. Please add it to the conffiles section, terminated with 'endef'.`);
    }
  }

  // An entry nobody could resolve leaves a path unchecked, so the block is not
  // confirmed either: say what was skipped and let the check go neutral.
  if (missingCount === 0 && unverifiableCount === 0) {
    successes.push("✅ Makefile conffiles macro properly registers INSTALL_CONF tracking parameters");
  }
  return { incomplete: unverifiableCount > 0 };
}

// A version variable first, or a literal version and nothing but the archive
// suffix: `3proxy-$(PKG_VERSION).tar.gz` starts with a digit and names a package.
const VERSION_ONLY_SOURCE = /^v?(?:\$[({][A-Za-z0-9_]*(?:VERSION|REV)[A-Za-z0-9_]*[)}]|\d+(?:[._-]\d+)*(?:[._~+-]?(?:rc|alpha|beta|pre|post|dev|p)\d*)*(?:[._-](?:src|source))?\.(?:tar(?:\.[a-z0-9]+)?|tgz|tbz2?|txz|zip|gz|bz2|xz|zst)$)/i;

export function validateMakefileContext(fullCommit, commitPatch, CONFIG, state, repoFullname, fetchFileContent) {
  const errors = [];
  const successes = [];
  // `warnings` carries the findings a repository asked to have reported as
  // warnings; `notices` carries the gaps that stopped a check. Both print as
  // the same indented line, but only a finding can have been inherited from an
  // upstream commit, which is what the report's backport caveat is about.
  const warnings = [];
  const notices = [];
  const pendingAsyncChecks = [];
  let isValidationIncomplete = false;
  const subject = (fullCommit.commit.message || '').split("\n")[0].trim();

  if (!commitPatch) {
    return { errors: [], successes: ["✅ No codebase text files changed to analyze"], warnings: [], notices: [] };
  }

  let isNewPackageThisCommit = false;
  if (collectPackageMakefiles(commitPatch, 'added').length > 0) {
    state.isNewPackage = true;
    isNewPackageThisCommit = true;
  }

  if (collectPackageMakefiles(commitPatch, 'removed').length > 0) {
    state.isDroppedPackage = true;
  }

  // Every Makefile check below wants the same thing: the patch split per file,
  // narrowed to Makefiles, split into lines. Compute it once (lazily, so
  // configurations with all Makefile checks off pay nothing) instead of
  // re-scanning the whole patch once per enabled check. A kbuild file or a
  // package's src/Makefile follows its own project's style, not OpenWrt's.
  let cachedMakefileChunks = null;
  const getMakefileChunks = () => {
    if (cachedMakefileChunks !== null) return cachedMakefileChunks;
    cachedMakefileChunks = [];
    for (const fileDiff of commitPatch.split(/^diff --git /m)) {
      const fileMatch = fileDiff.match(/^\+\+\+\s+b\/(.*)$/m);
      if (!fileMatch) continue;
      const filePath = fileMatch[1].trim();
      if (!filePath.endsWith('/Makefile') && filePath !== 'Makefile') continue;
      if (isNestedMakefile(filePath, fileDiff)) continue;
      cachedMakefileChunks.push({ filePath, lines: fileDiff.split('\n'), rawChunk: fileDiff });
    }
    return cachedMakefileChunks;
  };

  if (CONFIG.check_pkg_version) {
    // Judge each changed Makefile on its own instead of taking the first
    // PKG_VERSION line in the whole patch: a commit that bumps two packages
    // used to have only its first bump validated, and one new package
    // anywhere in the PR used to switch the check off for every commit.
    const cleanSubject = subject.replace(/^(fixup!|squash!)\s+/, '');
    const isAutosquash = CONFIG.allow_autosquash && /^(fixup!|squash!)\s+/.test(subject);
    const isRevert = CONFIG.allow_revert !== false && parseRevertCommit(fullCommit.commit.message || '') !== null;

    const commitsList = (fullCommit.isPrWidePatch && Array.isArray(fullCommit.commits))
      ? fullCommit.commits
      : [fullCommit];

    const commitMatches = (newVer, targetFilePath) => {
      const pkgDir = targetFilePath ? targetFilePath.replace(/\/Makefile$/, '') : '';
      const pkgName = pkgDir ? pkgDir.split('/').pop().toLowerCase() : '';

      for (const c of commitsList) {
        const cMsg = c.commit?.message || '';
        const rawSubject = cMsg.split('\n')[0].trim();
        const unPrefixed = rawSubject.replace(/^(fixup!|squash!)\s+/, '');
        const revertMatch = parseRevertCommit(cMsg);
        // parseRevertCommit returns { prefix, original, depth }; the rest of
        // this file reads `original`, and reading a field it never returns
        // left every revert measured against its own `Revert "..."` wrapper.
        const cleanSub = revertMatch ? (revertMatch.original || unPrefixed) : unPrefixed;

        let pertainsToPackage = false;
        // Whether the commit's subject names no package at all - a tree-wide
        // prefix, or no prefix to read a package name from.
        let namesNoPackage = false;
        if (c.commitPatch && targetFilePath) {
          // The file list, not a substring of the patch body: a `b/<path>`
          // written in an embedded patch or quoted in a commit message is not
          // this commit touching that package.
          const touched = getChangedFilesFromPatch(c.commitPatch);
          pertainsToPackage = touched.some(file =>
            file === targetFilePath || (pkgDir && file.startsWith(pkgDir + '/')));
        } else if (!c.commitPatch && pkgName) {
          const entities = extractSubjectEntity(cleanSub).map(e => e.toLowerCase());
          // A tree-wide change names no package, and neither does a subject
          // with no prefix at all, so neither can be narrowed to some other
          // package: both still have to be read for this one. Without this,
          // 'treewide: bump foo to 1.2.3' - the standard openwrt/packages
          // prefix for exactly this - never matched the Makefile it bumped,
          // and the autosquash and revert escapes below were unreachable.
          namesNoPackage = entities.length === 0 ||
            entities.every(entity => TREEWIDE_SUBJECT_ENTITIES.has(entity));
          if (namesNoPackage ||
              entities.includes(pkgName) ||
              cleanSub.toLowerCase().startsWith(pkgName + ':') ||
              (pkgDir && cleanSub.toLowerCase().startsWith(pkgDir.toLowerCase() + ':'))) {
            pertainsToPackage = true;
          }
        }

        if (!pertainsToPackage && commitsList.length === 1 && !c.commitPatch) {
          pertainsToPackage = true;
        }

        if (!pertainsToPackage) {
          continue;
        }

        // A commit that names no package is read for this one for want of
        // anything better, and its subject can still carry the version. The
        // escapes are a different claim - that this commit's subject cannot
        // name the version - and only answer for the package the commit is
        // about: one `fixup!` or one `Revert "..."` anywhere in a series used
        // to satisfy the check for every package in the pull request. A single
        // commit with no patch to scope it by is all there is, so it keeps
        // them.
        if (!namesNoPackage || commitsList.length === 1) {
          if (CONFIG.allow_autosquash && /^(fixup!|squash!)\s+/.test(rawSubject)) return true;
          if (CONFIG.allow_revert !== false && revertMatch !== null) return true;
        }
        if (matchVersionString(cleanSub, newVer)) return true;
      }
      return false;
    };

    const validateVersionAgainstCommit = (newVersion, filePath) => {
      if (newVersion.includes('$')) {
        successes.push(`✅ PKG_VERSION is dynamically defined: '${newVersion}', skipping subject validation`);
      } else if (fullCommit.isPrWidePatch) {
        // The pull request title is the series' own summary, and in PR-wide
        // mode it is the subject the whole patch is measured against: a
        // seventeen-commit series titled 'foo: update to 1.2.4' names the
        // version plainly, even when no single commit subject repeats it.
        if (!matchVersionString(cleanSubject, newVersion) && !commitMatches(newVersion, filePath)) {
          errors.push(`- Makefile introduces PKG_VERSION '${newVersion}', but this version string is missing in pull request commit subjects. Please mention the new version in the relevant commit subject, e.g. '<package>: update to ${newVersion}'.`);
        } else {
          successes.push(`✅ PKG_VERSION bump matches context information inside commit subjects (${newVersion})`);
        }
      } else if (isRevert) {
        successes.push(`✅ Commit reverts a previous change, skipping subject validation for restored PKG_VERSION '${newVersion}'`);
      } else if (isAutosquash) {
        successes.push(`✅ Autosquash commit, skipping subject validation for PKG_VERSION '${newVersion}'`);
      } else if (!matchVersionString(cleanSubject, newVersion)) {
        errors.push(`- Makefile introduces PKG_VERSION '${newVersion}', but this version string is missing in the commit subject line. Please mention the new version in the subject, e.g. '<package>: update to ${newVersion}'.`);
      } else {
        successes.push(`✅ PKG_VERSION bump matches context information inside subject line (${newVersion})`);
      }
    };

    // A nested Makefile's PKG_VERSION, if it has one, is its project's own.
    for (const { filePath, rawChunk: fileDiff } of getMakefileChunks()) {
      // A brand-new Makefile is a package addition, not a version bump: its
      // subject says what is added and carries no old-to-new version context.
      if (/^---\s+\/dev\/null/m.test(fileDiff)) continue;

      // A line that only changes how the same version is written, such as `=`
      // to `:=`, introduces nothing.
      const assigned = (sign) => [...fileDiff.matchAll(new RegExp(`^${sign}[ \\t]*PKG_VERSION[ \\t]*:?=[ \\t]*([^\\s#][^#\\r\\n]*)`, 'gm'))]
        .map(match => match[1].replace(/["']/g, '').trim());
      const removedVersions = assigned('-');
      const addedVersions = assigned('\\+');
      let newVersion = addedVersions.find(version => !removedVersions.includes(version)) ?? null;
      if (newVersion === null) {
        // Check if an indirect version helper variable was modified in this diff (e.g. GO_VERSION_PATCH)
        const unchangedVersion = addedVersions[0] ?? assigned(' ')[0];
        const hasStaticUnchangedPkgVersion = Boolean(unchangedVersion && !unchangedVersion.includes('$'));

        const touchedVars = new Set();
        if (!hasStaticUnchangedPkgVersion) {
          const fileLines = fileDiff.split('\n');
          for (const line of fileLines) {
            if (!line.startsWith('+') || line.startsWith('+++')) continue;
            const assign = line.slice(1).match(/^\s*([A-Za-z0-9_-]+)\s*(?::=|\+=|\?=|=)/);
            if (assign) {
              const vName = assign[1];
              if (!NON_VERSION_MAKEFILE_VARS.has(vName)) {
                touchedVars.add(vName);
              }
            }
          }
        }

        if (touchedVars.size > 0) {
          const resolveIndirect = (content) => {
            if (!content) return null;
            const trackingVars = collectResolutionVarNames(content, 'PKG_VERSION');
            const touchesAny = [...touchedVars].some(v => trackingVars.has(v));
            if (touchesAny) {
              return resolveMakefileVar(content, 'PKG_VERSION');
            }
            return null;
          };

          const resolvedFromDiff = resolveIndirect(fileDiff);
          if (resolvedFromDiff && !resolvedFromDiff.includes('$')) {
            newVersion = resolvedFromDiff.trim();
          } else if (typeof fetchFileContent === 'function') {
            pendingAsyncChecks.push(async () => {
              try {
                const headText = await fetchFileContent(filePath);
                if (headText === null || headText === undefined) {
                  notices.push(`Could not fetch '${filePath}' to verify indirect PKG_VERSION.`);
                  return { incomplete: true };
                }
                const resolvedFromHead = resolveIndirect(headText);
                if (resolvedFromHead && !resolvedFromHead.includes('$')) {
                  validateVersionAgainstCommit(resolvedFromHead.trim(), filePath);
                }
              } catch (err) {
                notices.push(`Could not complete PKG_VERSION check because of an error fetching '${filePath}': ${err?.message || err}`);
                return { incomplete: true };
              }
            });
            continue;
          }
        }
      }

      if (newVersion) {
        validateVersionAgainstCommit(newVersion, filePath);
      }
    }
  }

  if (CONFIG.check_openwrt_meta) {
    if (isNewPackageThisCommit) {
      const addedChunks = getMakefileChunks().filter(c =>
        isPackageMakefilePath(c.filePath) && c.lines.some(l => /^---\s+\/dev\/null\r?$/.test(l))
      );

      for (const chunk of addedChunks) {
        let requiredMeta = ['PKG_MAINTAINER', 'PKG_LICENSE', 'PKG_LICENSE_FILES'];
        if (Array.isArray(CONFIG.check_openwrt_meta)) {
          requiredMeta = [...CONFIG.check_openwrt_meta];
        }

        const provided = new Set(includedPackageHelpers(addedDiffText(chunk.lines)).flatMap(helper => helper.provides));
        requiredMeta = requiredMeta.filter(meta => !provided.has(meta));

        requiredMeta.forEach(meta => {
          const escapedMeta = meta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const metaRegex = new RegExp(`^\\+[ \\t]*${escapedMeta}[ \\t]*(?::=|=)`, 'm');
          if (!metaRegex.test(chunk.rawChunk)) {
            const fileSuffix = addedChunks.length > 1 ? ` (in ${chunk.filePath})` : '';
            errors.push(`- New OpenWrt package is missing the mandatory parameter: '${meta}'${fileSuffix}`);
          } else {
            successes.push(`✅ Mandatory structural metadata present: '${meta}'`);
          }
        });
      }
    }

    const maintainerLines = commitPatch.split('\n').filter(line => line.startsWith('+') && line.includes('PKG_MAINTAINER'));
    for (const line of maintainerLines) {
      const match = line.match(/^\+\s*PKG_MAINTAINER\s*(?::=|=)\s*(.+)$/);
      if (match) {
        const value = match[1].trim();
        // `[^>]` matches '<' too, so a run of them made the engine restart
        // the scan at every position: 160 000 of them, well inside one added
        // Makefile line, cost half a minute of CPU. An address cannot contain
        // '<', and 320 characters is far past the longest real one.
        const emails = (value.match(/<([^<>]{1,320})>/g) || []).map(m => m.slice(1, -1).trim());
        if (emails.length === 0) {
          errors.push(`- PKG_MAINTAINER format is invalid; it should contain an email address inside angle brackets '<>'`);
        } else {
          for (const email of emails) {
            if (email.includes('://') || email.includes('http') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              errors.push(`- PKG_MAINTAINER contains an invalid email address: '${email}'. In angle brackets '<>' must be a valid email address and not a website/URL.`);
            } else {
              successes.push(`✅ PKG_MAINTAINER email address format is valid: '${email}'`);
            }
          }
        }
      }
    }
  }

  if (CONFIG.check_spdx_license) {
    // `+=` counts too: multi-license packages append identifiers that way.
    // Trailing `#` comments are not part of the license expression.
    const licenseLineRegex = /^\+[ \t]*PKG_LICENSE[ \t]*(?::=|\+=|=)[ \t]*([^\s#][^#\r\n]*)/gm;
    let licenseChecked = false;
    let licenseWarned = false;
    let licenseMatch;
    while ((licenseMatch = licenseLineRegex.exec(commitPatch)) !== null) {
      const value = licenseMatch[1].replace(/["']/g, '').trim();
      if (value.includes('$')) continue;
      licenseChecked = true;
      // A PKG_LICENSE value is an SPDX expression: identifiers joined by
      // OR/AND/WITH (OpenWrt also space-separates several of them). Judge
      // each identifier on its own.
      for (const rawToken of value.split(/\s+/)) {
        const token = rawToken.replace(/[()]/g, '');
        if (!token || token === '\\' || /^(or|and|with)$/i.test(token)) continue;
        const problem = checkSpdxIdentifier(token);
        if (problem) {
          licenseWarned = true;
          const fix = problem.suggestion
            ? `Use ${problem.suggestion} instead.`
            : 'Pick the matching identifier from https://spdx.org/licenses/, or write it as `LicenseRef-<name>` if this license is not on the SPDX list.';
          warnings.push(`PKG_LICENSE value '${token}' ${problem.reason}. ${fix}`);
        }
      }
    }
    if (licenseChecked && !licenseWarned) {
      successes.push('✅ PKG_LICENSE uses no deprecated or informal SPDX identifiers');
    }
  }

  // OpenWrt init scripts are usually rc.common procedures: rc.common's
  // `enable()` only creates the `/etc/rc.d/S<START><name>` symlink when
  // `START` is set, so a script without it is not started at boot through
  // that path. Which files are init scripts is decided from the path alone,
  // and a package may legitimately install something else there, so both
  // findings are warnings phrased as something to confirm.
  if (CONFIG.check_init_scripts) {
    const fileDiffs = commitPatch.split(/^diff --git /m);
    let initCheckRun = false;
    let initWarned = false;

    for (const fileDiff of fileDiffs) {
      const fileMatch = fileDiff.match(/^\+\+\+\s+b\/(.*)$/m);
      if (!fileMatch) continue;
      const filePath = fileMatch[1].trim();
      // Patches, templates and docs can live under etc/init.d/ paths too -
      // their content is not an init script and must not be judged as one.
      const isInitScript = (/\.init$/.test(filePath) || /\/etc\/init\.d\//.test(filePath)) &&
        !/\.(patch|in|txt|md)$/.test(filePath);
      if (!isInitScript) continue;
      // Only whole new scripts: an edited line of an existing script does not
      // bring its shebang or START= into the diff.
      if (!/^---\s+\/dev\/null/m.test(fileDiff)) continue;

      const addedLines = fileDiff.split('\n')
        .filter(l => l.startsWith('+') && !l.startsWith('+++'))
        .map(l => l.slice(1));
      if (addedLines.length === 0) continue;
      initCheckRun = true;

      if (!/^#!\/bin\/sh \/etc\/rc\.common\s*$/.test(addedLines[0])) {
        initWarned = true;
        warnings.push(`'${filePath}' looks like an init script but does not start with '#!/bin/sh /etc/rc.common' (currently: '${addedLines[0].trim()}'). OpenWrt init scripts normally use rc.common — please confirm this one deliberately uses a different mechanism.`);
      }
      if (!addedLines.some(l => /^START=\d+/.test(l))) {
        initWarned = true;
        warnings.push(`'${filePath}' looks like an init script but defines no 'START=' priority. rc.common only creates the /etc/rc.d boot symlink when START is set, so unless the service is started some other way, add e.g. 'START=95' (and 'STOP=' if shutdown ordering matters).`);
      }
    }

    if (initCheckRun && !initWarned) {
      successes.push('✅ New init scripts declare the rc.common interpreter and a START= priority');
    }
  }

  if (CONFIG.check_conffiles) {
    let conffilesCheckRun = false;
    let conffilesCheckErrors = 0;

    for (const { lines, filePath, rawChunk } of getMakefileChunks()) {
      // A diff of an existing Makefile is a window, not the file: the conffiles
      // block usually sits far from the install recipe and never shows up in
      // the hunks, so its absence here proves nothing. Only a newly added
      // Makefile arrives in full, which is where a missing block is real.
      const isAddedMakefile = lines.some(line => /^---\s+\/dev\/null\r?$/.test(line));

      // Validate conffiles and detect config installations
      let MakefileInstallsConfig = false;
      let MakefileHasConffiles = false;
      let inConffiles = false;
      let currentPackage = '';
      let currentInstallPackage = '';
      // Whether a `define` or `endef` settled `currentInstallPackage`, or it
      // was only carried over from an earlier hunk whose context said nothing.
      let installPackageCertain = true;
      const rawInstalledConfigLines = [];

      // A command can run over several lines and is judged as a whole, once
      // any of them was added.
      let command = null;
      const finishCommand = () => {
        if (command === null) return;
        const { parts, added } = command;
        command = null;
        if (!added) return;
        const text = unwrapConditionalCommand(parts
          .map((part, i) => i < parts.length - 1 ? part.replace(/\\$/, '') : part).join(' '));
        if (!installsConfiguration(text)) return;
        MakefileInstallsConfig = true;
        rawInstalledConfigLines.push({
          pkg: currentInstallPackage,
          pkgCertain: installPackageCertain,
          contentLine: text,
          parts
        });
      };

      for (const line of lines) {
        // Also check diff hunk headers (lines starting with @@) for endef/define
        // since they may contain context lines that close or open blocks
        if (/^@@/.test(line)) {
          finishCommand();
          // Git shows the nearest preceding function-like context line after
          // the second '@@'. If that context is anything other than a conffiles
          // define, the hunk lives outside any conffiles block seen in an
          // earlier hunk, so state must not leak across hunks.
          const hunkContextMatch = line.match(/^@@[^@]*@@\s*(.*)$/);
          const hunkContext = hunkContextMatch ? hunkContextMatch[1].trim() : '';

          if (hunkContext) {
            const hunkDefineMatch = hunkContext.match(/^define\s+(Package\/\S+)/);
            if (hunkDefineMatch) {
              const installMatch = hunkDefineMatch[1].match(/^Package\/([^\/\s]+)\/install$/);
              if (installMatch) {
                currentInstallPackage = installMatch[1];
              } else {
                currentInstallPackage = '';
              }
              installPackageCertain = true;
              if (/^Package\/[^\s]*conffiles$/.test(hunkDefineMatch[1])) {
                inConffiles = true;
                currentPackage = hunkDefineMatch[1];
                MakefileHasConffiles = true;
              } else {
                inConffiles = false;
                currentPackage = '';
              }
            } else {
              inConffiles = false;
              currentPackage = '';
              // Without a diff driver git picks any line starting with a
              // letter, '_' or '$' as the funcname context, and `ifeq`,
              // `endif` and `endef` are all written at column 0 inside an
              // install recipe. `endef` does end the recipe; the others say
              // nothing about where the hunk sits, so the package an install
              // line belongs to must not be thrown away - doing so sent the
              // entry to the directory name and reported a conffiles block
              // that is right there in the Makefile as missing.
              if (/^endef\b/.test(hunkContext)) {
                currentInstallPackage = '';
                installPackageCertain = true;
              } else {
                installPackageCertain = false;
              }
            }
          } else {
            // No funcname at all: the hunk sits above the first define.
            inConffiles = false;
            currentPackage = '';
            currentInstallPackage = '';
            installPackageCertain = true;
          }
          continue;
        }

        if (line.startsWith('+') || line.startsWith(' ')) {
          const contentLine = line.slice(1);
          // Any define opens a new block, so one that is not a conffiles block
          // (e.g. 'define Build/Configure') closes the current one just as
          // 'endef' does — its body must not be validated as conffiles paths.
          const defineMatch = contentLine.match(/^define\s+(\S+)/);
          if (defineMatch) {
            finishCommand();
            const installMatch = defineMatch[1].match(/^Package\/([^\/\s]+)\/install$/);
            if (installMatch) {
              currentInstallPackage = installMatch[1];
            } else {
              currentInstallPackage = '';
            }
            installPackageCertain = true;
            if (/^Package\/[^\s]*conffiles$/.test(defineMatch[1])) {
              inConffiles = true;
              currentPackage = defineMatch[1];
              MakefileHasConffiles = true;
            } else {
              inConffiles = false;
              currentPackage = '';
            }
            continue;
          }
          if (contentLine.match(/^endef/)) {
            finishCommand();
            inConffiles = false;
            currentPackage = '';
            currentInstallPackage = '';
            installPackageCertain = true;
            continue;
          }

          if (command === null) command = { parts: [], added: false };
          command.parts.push(contentLine.trim());
          if (line.startsWith('+')) command.added = true;
          if (!/\\\s*$/.test(contentLine)) finishCommand();

          if (line.startsWith('+')) {
            if (inConffiles) {
              conffilesCheckRun = true;

              const trimmedLine = contentLine.trim();

              // A make expansion is `$(...)` or `${...}`, and it nests, so
              // `$(if $(CONFIG_X),/x)` is one expansion and not two. An
              // unterminated `$(` returns null: make will refuse the Makefile
              // itself, so only the indentation rule is applied to such a line.
              const spans = makeExpansionSpans(contentLine);

              // An entry is one path per line. Whitespace splits it into two
              // words, and `scripts/ipkg-build` rewrites only the first: its
              // `sed -e "s!^/!$pkg_dir/!"` anchors at the start of the line,
              // leaving every later word an absolute *host* path. Inside a make
              // expansion only the separator after a function name cannot reach
              // the expanded text, so that is the only whitespace accepted -
              // `$(call Package/tac_plus/Default/conffiles)` passes,
              // `$(if $(CONFIG_X),/etc/a /etc/b)` does not. Indentation is never
              // legitimate, expansion or not.
              const strayWhitespace = hasStrayWhitespace(contentLine, spans);
              if (strayWhitespace) {
                conffilesCheckErrors++;
                errors.push(`- ${currentPackage} line '${contentLine}' must not contain any spaces or indentation`);
              }

              if (trimmedLine.length > 0 && spans !== null) {
                // A line that *begins* with an expansion is not a path yet and
                // cannot be judged for a leading slash: `$(CONF_DIR)/my.cnf`
                // and `$(config_directory)` are settled at build time. A line
                // that begins with literal text can be judged, however many
                // expansions follow it - `/etc/$(PKG_NAME).conf` is fine,
                // `foo$(WHATEVER)` is not.
                if (!/^\$[({]/.test(trimmedLine) && !trimmedLine.startsWith('/')) {
                  conffilesCheckErrors++;
                  errors.push(`- ${currentPackage} line '${trimmedLine}' must be an absolute path starting with '/'`);
                }

                // A trailing slash on an individual file leaves it untracked.
                // package-pack.mk gives a checksum only to an entry that is a
                // regular file of the package, and writes every other entry - a
                // directory, or `file/` - to /lib/upgrade/keep.d, which
                // sysupgrade expands with `find`. `find` fails on `file/` with
                // "Not a directory", and so does the `find` scripts/ipkg-build
                // runs over the list, so the file is never kept and a sysupgrade
                // overwrites whatever the user had changed.
                //
                // A directory is a different matter, and no slash is asked for
                // there: `find` walks it the same with or without one. The tree
                // writes it both ways too - `/etc/ipsec.d` and `/etc/dnsmasq.d/`
                // are both shipped today.
                //
                // Whether a path names a file cannot be known from the Makefile,
                // so this looks for what makes one recognisable: a place under
                // /etc/config/, which holds no directories, or an extension the
                // tree's configuration files carry. A trailing slash also means
                // the tail is literal, so this reads real text whether or not an
                // expansion sits earlier.
                if (trimmedLine.endsWith('/')) {
                  const looksLikeFile =
                    /\.(conf|json|cfg|txt|crt|key|pem|sh|ini|xml|yaml|yml|cnf|config|toml|nft|lua|list|user|rules)\/$/i.test(trimmedLine) ||
                    (trimmedLine.startsWith('/etc/config/') && trimmedLine.length > '/etc/config/'.length);
                  if (looksLikeFile) {
                    conffilesCheckErrors++;
                    errors.push(`- ${currentPackage} line '${trimmedLine}' is an individual file and must not end with a trailing slash`);
                  }
                }
              }
            }
          }
        }
      }

      finishCommand();

      const defaultPkgName = filePath ? filePath.replace(/\/Makefile$/, '').split('/').pop() : '';
      const definedPackages = extractDefinedPackages(rawChunk);

      const resolveConfigEntries = (sourceText) => {
        const files = [];
        let undetermined = false;
        // The text being resolved against also says which install recipe each
        // line sits in, which the diff window often cannot.
        const linePackages = extractInstallLinePackages(sourceText);
        // Every line below resolves its variables against this one text, so
        // they share what each name resolves to, and so do the recipe names.
        const resolveVar = makefileVarResolver(sourceText);
        const resolvePkgName = makefilePkgNameResolver(sourceText);
        const directories = extractCreatedDirectories(sourceText, resolveVar);
        let conffilesMap = null;
        const listsDirectory = (pkg, directory) => {
          conffilesMap ??= extractConffilesMap(sourceText);
          const entries = conffilesMap.get(pkg);
          return entries !== undefined && conffilesLiteralCovers(entries, directory, directory.split('/'));
        };
        for (const item of rawInstalledConfigLines) {
          const { paths: resolvedPaths, unresolvable, directory } = extractInstalledConfigPath(item.contentLine, sourceText, resolveVar, directories);
          let pkg = item.pkg;
          let pkgCertain = item.pkgCertain !== false;
          if (!pkg || !pkgCertain) {
            const fromText = item.parts.map(part => linePackages.get(part)).find(name => typeof name === 'string');
            if (fromText !== undefined) {
              pkg = fromText;
              pkgCertain = true;
            }
          }
          // Both sides are named against the same text, so a recipe written as
          // `define Package/$(PKG_NAME)/install` is compared with the block of
          // the package it really installs.
          pkg = resolvePkgName(pkg);
          if (resolvedPaths.length > 0) {
            for (const resolvedPath of resolvedPaths) {
              files.push({ pkg, pkgCertain, path: resolvedPath });
            }
          } else if (unresolvable) {
            // An INSTALL_CONF outside /etc installs no conffile. Only a
            // destination that could not be read leaves the check open, unless
            // the list names the whole directory the files go to.
            if (!directory || !listsDirectory(pkg, directory)) undetermined = true;
          }
        }
        return { files, undetermined };
      };

      if (MakefileInstallsConfig) {
        const { files: installedConfigFiles, undetermined: hasUndeterminedConfigPath } = resolveConfigEntries(rawChunk);
        if (!hasUndeterminedConfigPath && installedConfigFiles.length === 0) {
          // Every install line resolved, and none of them under /etc.
        } else if (!isAddedMakefile && typeof fetchFileContent === 'function') {
          pendingAsyncChecks.push(async () => {
            try {
              const headText = await fetchFileContent(filePath);
              if (headText === null || headText === undefined) {
                notices.push(`Could not fetch '${filePath}' to verify conffiles section.`);
                return { incomplete: true };
              }
              // The head Makefile shows the whole recipe each install line
              // sits in, which the hunk around it often does not: the package
              // it belongs to and the directories created for it. The
              // conffiles blocks are read from the same text, so the two sides
              // always name packages the same way.
              const { files, undetermined } = resolveConfigEntries(headText);
              if (undetermined) {
                notices.push(`Could not safely determine installed configuration path(s) under /etc/ to verify conffiles coverage.`);
              }
              if (files.length === 0) return { incomplete: undetermined };
              const res = validateConffilesCoverage(extractConffilesMap(headText), files, defaultPkgName, errors,
                undetermined ? [] : successes, extractDefinedPackages(headText), isAddedMakefile, notices);
              return { incomplete: undetermined || Boolean(res?.incomplete) };
            } catch (err) {
              notices.push(`Could not complete conffiles validation because of an error fetching '${filePath}': ${err?.message || err}`);
              return { incomplete: true };
            }
          });
        } else if (hasUndeterminedConfigPath) {
          notices.push(`Could not safely determine installed configuration path(s) under /etc/ to verify conffiles coverage.`);
          isValidationIncomplete = true;
        } else if (isAddedMakefile) {
          const diffMap = extractConffilesMap(rawChunk);
          const res = validateConffilesCoverage(diffMap, installedConfigFiles, defaultPkgName, errors, successes, definedPackages, isAddedMakefile, notices);
          if (res?.incomplete) isValidationIncomplete = true;
        } else if (MakefileHasConffiles) {
          const diffMap = extractConffilesMap(rawChunk);
          const res = validateConffilesCoverage(diffMap, installedConfigFiles, defaultPkgName, errors, successes, definedPackages, isAddedMakefile, notices);
          if (res?.incomplete) isValidationIncomplete = true;
        }
      }
    }

    if (conffilesCheckRun && conffilesCheckErrors === 0) {
      successes.push("✅ Makefile conffiles block contains no spaces or indentation and paths are correctly formatted");
    }
  }

  // Variables like PROVIDES or TITLE describe one package and only take effect
  // inside its `define Package/<name>` block: BuildPackage evaluates
  // Package/Default (include/package-defaults.mk) first, which resets every one
  // of them, so a value assigned at the top level of the Makefile is silently
  // thrown away. LuCI packages never write the block themselves — luci.mk
  // generates it and reads dedicated variables instead (PKG_PROVIDES,
  // LUCI_TITLE, ...), so the fix differs per context. Deliberately not
  // configurable: such an assignment is dead code in every repository.
  const deadVarLines = new Set();
  {
    // Package-block fields that Package/Default resets. The ones seeded from a
    // PKG_* twin map to that twin; LuCI passes some through LUCI_*/PKG_* names.
    const PKG_TWINS = {
      MAINTAINER: 'PKG_MAINTAINER', URL: 'PKG_URL', LICENSE: 'PKG_LICENSE',
      LICENSE_FILES: 'PKG_LICENSE_FILES', FILE_MODES: 'PKG_FILE_MODES'
    };
    const LUCI_TWINS = {
      PROVIDES: 'PKG_PROVIDES', TITLE: 'LUCI_TITLE', DEPENDS: 'LUCI_DEPENDS',
      EXTRA_DEPENDS: 'LUCI_EXTRA_DEPENDS', PKGARCH: 'LUCI_PKGARCH',
      SECTION: 'LUCI_SECTION', CATEGORY: 'LUCI_CATEGORY', URL: 'LUCI_URL',
      MAINTAINER: 'LUCI_MAINTAINER', DEFAULT: 'LUCI_DEFAULT',
      LICENSE: 'PKG_LICENSE', LICENSE_FILES: 'PKG_LICENSE_FILES'
    };
    const packageBlockVars = new Set([
      'SECTION', 'CATEGORY', 'SUBMENU', 'TITLE', 'DEPENDS', 'MDEPENDS',
      'EXTRA_DEPENDS', 'CONFLICTS', 'PROVIDES', 'MAINTAINER', 'URL',
      'LICENSE', 'LICENSE_FILES', 'FILE_MODES', 'PKGARCH', 'USERID', 'MENU',
      'DEFAULT', 'HIDDEN', 'BUILDONLY', 'KCONFIG', 'VARIANT', 'ALTERNATIVES',
      'ABI_VERSION', 'CONFIGFILE'
    ]);

    const fileDiffs = commitPatch.split(/^diff --git /m);
    let deadVarCheckRun = false;
    let deadVarErrors = 0;

    for (const fileDiff of fileDiffs) {
      const fileMatch = fileDiff.match(/^\+\+\+\s+b\/(.*)$/m);
      if (!fileMatch) continue;
      const filePath = fileMatch[1].trim();
      if (!isPackageRecipeMakefile(filePath, fileDiff)) continue;
      deadVarCheckRun = true;

      const isLuci = fileDiff.includes('luci.mk') || /^[+ ]LUCI_[A-Z]/m.test(fileDiff);

      // Track define/endef state of the *new* file ('+' and context lines) so
      // block contents are never flagged, even when written without the
      // conventional indentation. Hunk headers carry the nearest preceding
      // define/endef as context; reset there so state cannot leak across hunks.
      let inDefine = false;
      const lines = fileDiff.split('\n');
      for (const line of lines) {
        if (/^@@/.test(line)) {
          const hunkContextMatch = line.match(/^@@[^@]*@@\s*(.*)$/);
          const hunkContext = hunkContextMatch ? hunkContextMatch[1].trim() : '';
          if (hunkContext) inDefine = /^define\s/.test(hunkContext);
          continue;
        }
        if (!line.startsWith('+') && !line.startsWith(' ')) continue;
        const contentLine = line.slice(1);
        const trimmed = contentLine.trim();
        if (/^define\s/.test(trimmed)) { inDefine = true; continue; }
        if (/^endef\b/.test(trimmed)) { inDefine = false; continue; }
        if (!line.startsWith('+') || inDefine) continue;

        const match = contentLine.match(/^([A-Z_]+)\s*(?::=|\+=|\?=|=)\s*(.*)$/);
        if (!match || !packageBlockVars.has(match[1])) continue;

        const varName = match[1];
        const value = match[2].trim();
        deadVarLines.add(contentLine);
        deadVarErrors++;

        const luciTwin = LUCI_TWINS[varName];
        const pkgTwin = PKG_TWINS[varName];
        if (isLuci && luciTwin) {
          errors.push(`- Use '${luciTwin}:=${value}' instead of '${trimmed}': LuCI packages generate the package definition in luci.mk, which ignores a top-level '${varName}'.`);
        } else if (pkgTwin) {
          errors.push(`- Use '${pkgTwin}:=${value}' instead of '${trimmed}': the build system resets '${varName}' before reading the package definition, so this line has no effect.`);
        } else {
          errors.push(`- Move '${trimmed}' into the 'define Package/<name>' block: the build system resets '${varName}' before reading the package definition, so a top-level assignment has no effect.`);
        }
      }
    }

    if (deadVarCheckRun && deadVarErrors === 0) {
      successes.push("✅ Makefile does not assign per-package variables at the top level");
    }
  }

  // The archive is saved in dl/ and on the mirror under PKG_SOURCE, so a name
  // that is only the version collides with other packages' archives.
  {
    let sourceNameChecked = false;
    let sourceNameErrors = 0;
    for (const { lines } of getMakefileChunks()) {
      for (const line of lines) {
        const match = line.match(/^\+\s*PKG_SOURCE\s*[:?]?=\s*(\S.*?)\s*$/);
        if (!match) continue;
        sourceNameChecked = true;
        const value = match[1].replace(/\s+#.*$/, '');
        if (!VERSION_ONLY_SOURCE.test(value)) continue;
        sourceNameErrors++;
        const named = `$(PKG_NAME)-${value.replace(/^v(?=[$\d])/, '')}`;
        errors.push(`- PKG_SOURCE:=${value} names the archive after its version alone, so it can collide with another package's archive in dl/ and on the download mirror. Use PKG_SOURCE:=${named}, and set PKG_SOURCE_URL_FILE:=${value} if the download URL needs the upstream file name.`);
      }
    }
    if (sourceNameChecked && sourceNameErrors === 0) {
      successes.push("✅ PKG_SOURCE names the package, not only its version");
    }
  }

  if (CONFIG.check_missing_colon || CONFIG.check_space_after_assignment) {
    let assignmentCheckRun = false;
    let assignmentErrors = 0;

    for (const { filePath, lines } of getMakefileChunks()) {
      // Device and image variables there are written `DEVICE_VENDOR := Foo`.
      const isTargetMakefile = filePath.startsWith('target/linux/');
      for (const line of lines) {
        if (line.startsWith('+')) {
          const contentLine = line.slice(1);
          if (contentLine.trim().startsWith('#') || contentLine.startsWith('\t')) {
            continue;
          }
          // Already reported as a dead top-level assignment — suggesting a
          // ':=' or spacing fix for a line that must go away would mislead.
          if (deadVarLines.has(contentLine)) {
            continue;
          }
          const match = contentLine.match(/^(\s*)([^\s:=?+]+)\s*(:=|\+=|\?=|=)(.*)$/);
          if (match) {
            const indent = match[1];
            const varName = match[2].trim();
            const op = match[3];
            const varValue = match[4];

            if (CONFIG.check_missing_colon && op === '=') {
              const standardVars = ['TITLE', 'URL', 'SECTION', 'CATEGORY', 'SUBMENU', 'DEPENDS', 'USERID', 'PROVIDES', 'MAINTAINER', 'LICENSE', 'LICENSE_FILES'];
              if (varName.startsWith('PKG_') || standardVars.includes(varName)) {
                assignmentErrors++;
                errors.push(`- Makefile line '${contentLine.trim()}' uses '=' instead of ':=' for assignment. Use '${varName}:=${varValue.trim()}' to ensure simple expansion.\n` +
                            `  \`\`\`diff\n` +
                            `  - ${contentLine}\n` +
                            `  + ${indent}${varName}:=${varValue.trim()}\n` +
                            `  \`\`\``);
              }
            } else if (CONFIG.check_space_after_assignment && op === ':=' && (!isTargetMakefile || varName.startsWith('PKG_'))) {
              if (/^[\t ]/.test(varValue) && varValue.trim() !== '\\') {
                assignmentErrors++;
                errors.push(`- Makefile line '${contentLine.trim()}' has a space after ':='. Use '${varName}:=${varValue.trim()}' without leading spaces.\n` +
                            `  \`\`\`diff\n` +
                            `  - ${contentLine}\n` +
                            `  + ${indent}${varName}:=${varValue.trim()}\n` +
                            `  \`\`\``);
              }
            }
          }
        }
      }
      assignmentCheckRun = true;
    }

    if (assignmentCheckRun && assignmentErrors === 0) {
      if (CONFIG.check_missing_colon && CONFIG.check_space_after_assignment) {
        successes.push("✅ Makefile contains valid assignment operators and no spaces after ':='");
      } else if (CONFIG.check_missing_colon) {
        successes.push("✅ Makefile contains valid assignment operators");
      } else if (CONFIG.check_space_after_assignment) {
        successes.push("✅ Makefile does not contain spaces after ':=' assignment operator");
      }
    }
  }

  if (CONFIG.check_makefile_indentation) {
    let indentationCheckRun = false;
    let indentationErrors = 0;

    for (const { lines } of getMakefileChunks()) {
      let inBlock = null; // 'metadata', 'description', 'recipe'
      let blockName = '';
      let isContinuation = false;

      for (const line of lines) {
        // Diff hunk headers (@@ ... @@ <context>) carry the nearest preceding
        // define/endef line as context. A block opened in an earlier hunk may
        // be closed between hunks, so state must not leak across them:
        // reset on every hunk boundary and re-derive from the header context.
        if (/^@@/.test(line)) {
          inBlock = null;
          blockName = '';
          isContinuation = false;

          const hunkContextMatch = line.match(/^@@[^@]*@@\s*(.*)$/);
          const hunkContext = hunkContextMatch ? hunkContextMatch[1] : '';
          if (!/\bendef\b/.test(hunkContext)) {
            const hunkMetadataMatch = hunkContext.match(/^define\s+(Package\/[^\s/]+(?:\/Default)?)$/);
            const hunkDescriptionMatch = hunkContext.match(/^define\s+(Package\/[^\s/]+\/description)$/);
            const hunkRecipeMatch = hunkContext.match(/^define\s+(Package\/[^\s/]+\/install|Build\/[^\s]+|Host\/[^\s]+)$/);
            if (hunkMetadataMatch) {
              inBlock = 'metadata';
              blockName = hunkMetadataMatch[1];
              indentationCheckRun = true;
            } else if (hunkDescriptionMatch) {
              inBlock = 'description';
              blockName = hunkDescriptionMatch[1];
              indentationCheckRun = true;
            } else if (hunkRecipeMatch) {
              inBlock = 'recipe';
              blockName = hunkRecipeMatch[1];
              indentationCheckRun = true;
            }
          }
          continue;
        }

        if (line.startsWith('+') || line.startsWith(' ')) {
          const contentLine = line.slice(1);

          const metadataMatch = contentLine.match(/^define\s+(Package\/[^\s/]+(?:\/Default)?)$/);
          const descriptionMatch = contentLine.match(/^define\s+(Package\/[^\s/]+\/description)$/);
          const recipeMatch = contentLine.match(/^define\s+(Package\/[^\s/]+\/install|Build\/[^\s]+|Host\/[^\s]+)$/);

          if (metadataMatch) {
            inBlock = 'metadata';
            blockName = metadataMatch[1];
            isContinuation = false;
            indentationCheckRun = true;
            continue;
          } else if (descriptionMatch) {
            inBlock = 'description';
            blockName = descriptionMatch[1];
            isContinuation = false;
            indentationCheckRun = true;
            continue;
          } else if (recipeMatch) {
            inBlock = 'recipe';
            blockName = recipeMatch[1];
            isContinuation = false;
            indentationCheckRun = true;
            continue;
          } else if (contentLine.trim() === 'endef') {
            inBlock = null;
            blockName = '';
            isContinuation = false;
            continue;
          } else if (contentLine.startsWith('define ')) {
            inBlock = null;
            blockName = '';
            isContinuation = false;
            continue;
          }

          if (line.startsWith('+') && inBlock) {
            const trimmed = contentLine.trim();
            const isEmpty = trimmed === '';
            const isComment = trimmed.startsWith('#');
            // Inside a define, make reads a conditional at column 0. With a tab the shell would run it.
            const isConditional = /^(ifeq|ifneq|ifdef|ifndef|else|endif)\b/.test(trimmed);

            if (!isEmpty && !isComment && !isContinuation && !isConditional) {
              if (inBlock === 'metadata') {
                // A bare make expansion is how a package inherits shared
                // metadata - `$(call Package/foo/Default)` as the first line
                // of the block - and the tree writes it at every indentation:
                // counted over package/ and the packages feed, 769 of these
                // lines use two spaces, 601 sit at column 0 and 148 start
                // with a tab, the column-0 form being the majority inside
                // openwrt/openwrt itself. There is no convention to enforce
                // here, so its indentation is not judged.
                const isExpansion = trimmed.startsWith('$(') && trimmed.endsWith(')');
                if (!isExpansion && !/^ {2}[^ \t]/.test(contentLine)) {
                  indentationErrors++;
                  errors.push(`- Makefile line '${contentLine.trim()}' inside '${blockName}' must be indented with exactly 2 spaces`);
                }
              } else if (inBlock === 'description') {
                if (!/^ {2}/.test(contentLine) || contentLine.startsWith('\t')) {
                  indentationErrors++;
                  errors.push(`- Makefile line '${contentLine.trim()}' inside '${blockName}' must be indented with at least 2 spaces`);
                }
              } else if (inBlock === 'recipe') {
                if (!contentLine.startsWith('\t')) {
                  indentationErrors++;
                  errors.push(`- Makefile line '${contentLine.trim()}' inside '${blockName}' must be indented with a tab`);
                }
              }
            }
          }

          isContinuation = contentLine.endsWith('\\');
        }
      }
    }

    if (indentationCheckRun && indentationErrors === 0) {
      successes.push("✅ Makefile blocks contain valid indentation (spaces for metadata/description, tabs for build/install recipes)");
    }
  }

  if (
    CONFIG.check_buildbot_default &&
    CONFIG.check_buildbot_default !== 'disabled' &&
    !isMainRepo(repoFullname)
  ) {
    let buildbotCheckRun = false;
    const buildbotDefaultMessages = new Set();

    for (const { lines } of getMakefileChunks()) {
      buildbotCheckRun = true;

      // Track which Package/* block an added line lives in, purely to produce
      // a friendlier message. Re-derived from hunk header context (like the
      // indentation check) so state does not leak across hunks.
      let currentPackage = '';
      // A DEFAULT assignment may be spread over backslash continuation lines;
      // BUILDBOT can then sit on a line that does not start with DEFAULT.
      // The assignment is tracked whether it starts on an added or a context
      // line — adding an 'if BUILDBOT' continuation under a pre-existing
      // 'DEFAULT:=y \' is the easiest way to sneak the condition in — and
      // reported only when the diff actually introduces or re-arms it:
      // either its value line is added/changed, or an added line carries
      // BUILDBOT itself.
      let pendingDefault = null;

      const flushPending = () => {
        if (pendingDefault && (pendingDefault.startAdded || pendingDefault.buildbotAdded) && /\bBUILDBOT\b/.test(pendingDefault.text)) {
          const pkgLabel = pendingDefault.pkg ? ` inside '${pendingDefault.pkg}'` : '';
          buildbotDefaultMessages.add(
            `- Makefile line '${pendingDefault.text}'${pkgLabel} conditions DEFAULT on BUILDBOT, which forces this feed package into the buildbot default images. Default package selection belongs in the main ${MAIN_REPO_FULLNAME} repository, so please propose it there instead of setting it from a feed package's own Makefile.`
          );
        }
        pendingDefault = null;
      };

      for (const line of lines) {
        if (/^@@/.test(line)) {
          flushPending();
          const hunkContextMatch = line.match(/^@@[^@]*@@\s*(.*)$/);
          // Trimmed for the same reason the in-loop define/endef matches are:
          // Make tolerates leading whitespace, and an indented define carried
          // as hunk context would otherwise lose the package attribution.
          const hunkContext = hunkContextMatch ? hunkContextMatch[1].trim() : '';
          const hunkDefineMatch = /\bendef\b/.test(hunkContext)
            ? null
            : hunkContext.match(/^define\s+(Package\/\S+)/);
          currentPackage = hunkDefineMatch ? hunkDefineMatch[1] : '';
          continue;
        }

        if (!line.startsWith('+') && !line.startsWith(' ')) continue;
        const contentLine = line.slice(1);
        const trimmed = contentLine.trim();

        // Make tolerates leading whitespace on define/endef, so match on the
        // trimmed line: an indented endef that failed to close the block would
        // otherwise label a later DEFAULT with the wrong package name.
        const defineMatch = trimmed.match(/^define\s+(Package\/\S+)/);
        if (defineMatch) {
          flushPending();
          currentPackage = defineMatch[1];
          continue;
        }
        if (/^endef\b/.test(trimmed)) {
          flushPending();
          currentPackage = '';
          continue;
        }

        // Continuation of a DEFAULT assignment whose previous line ended in
        // a backslash. Added and context lines are both part of the
        // post-image; deleted lines never reach this point (see the guard
        // above), which is right for the same reason. An added continuation
        // only implicates the assignment when it carries BUILDBOT itself:
        // an untouched 'DEFAULT:=y if BUILDBOT \' must not be re-reported
        // just because an unrelated clause was appended to it.
        if (pendingDefault) {
          pendingDefault.text += ` ${trimmed.replace(/\\$/, '').trim()}`;
          if (line.startsWith('+') && /\bBUILDBOT\b/.test(trimmed)) pendingDefault.buildbotAdded = true;
          if (!trimmed.endsWith('\\')) flushPending();
          continue;
        }

        if (trimmed.startsWith('#')) continue;

        // Accept every Makefile assignment flavour: =, :=, ::=, +=, ?=
        // `startAdded` means the value line itself is new or changed — that
        // covers flipping 'DEFAULT:=n' to 'DEFAULT:=y' above an untouched
        // 'if BUILDBOT' continuation, which an added-BUILDBOT test alone
        // would miss.
        if (/^DEFAULT\s*(?::{1,2}|[+?])?=/.test(trimmed)) {
          pendingDefault = { pkg: currentPackage, text: trimmed.replace(/\\$/, '').trim(), startAdded: line.startsWith('+'), buildbotAdded: false };
          if (!trimmed.endsWith('\\')) flushPending();
        }
      }

      flushPending();
    }

    if (buildbotDefaultMessages.size > 0) {
      const isWarning = CONFIG.check_buildbot_default === 'warning';
      for (const msg of buildbotDefaultMessages) {
        if (isWarning) {
          warnings.push(msg);
        } else {
          errors.push(msg);
        }
      }
    } else if (buildbotCheckRun) {
      successes.push("✅ No feed package forces its own inclusion into buildbot default images via DEFAULT+BUILDBOT");
    }
  }

  if (CONFIG.check_pkg_name_reuse) {
    let pkgNameCheckRun = false;
    let pkgNameCheckErrors = 0;

    for (const { lines } of getMakefileChunks()) {
      for (const line of lines) {
        if (line.startsWith('+')) {
          const contentLine = line.slice(1);
          if (contentLine.trim().startsWith('#')) {
            continue;
          }
          if (PKG_NAME_REF.test(contentLine)) {
            if (/^\s*(?:(?:override|export)\s+)*define\s/.test(contentLine) || pkgNameInCallOrEval(contentLine)) {
              pkgNameCheckErrors++;
              errors.push(`- Makefile line '${contentLine.trim()}' reuses PKG_NAME in a call, define, or eval. Use the literal package name instead.`);
            }
          }
        }
      }
      pkgNameCheckRun = true;
    }

    if (pkgNameCheckRun && pkgNameCheckErrors === 0) {
      successes.push("✅ Makefile does not reuse PKG_NAME in call, define, or eval lines");
    }
  }

  if (CONFIG.check_binary_files && CONFIG.check_binary_files !== 'disabled') {
    const binaryFiles = collectBinaryFiles(commitPatch);
    const isWarning = CONFIG.check_binary_files === 'warning';
    if (binaryFiles.length > 0) {
      binaryFiles.forEach(file => {
        const msg = `- File '${file}' is not text. Commit the source it is generated from and have the build generate it`;
        if (isWarning) {
          warnings.push(msg);
        } else {
          errors.push(msg);
        }
      });
    } else {
      successes.push("✅ File additions are text");
    }
  }

  if (CONFIG.check_crlf) {
    // A patch for a file with CRLF line endings has to carry them to apply.
    const crlfFiles = Object.entries(collectFileLineChanges(commitPatch))
      .filter(([file, { added }]) => !/\.(?:patch|diff)$/.test(file) && added.some(line => line.endsWith('\r')))
      .map(([file]) => file);
    for (const file of crlfFiles) {
      errors.push(`- File '${file}' has Windows style line endings (CRLF) in added lines. Use UNIX (LF) formatting exclusively`);
    }
    if (crlfFiles.length === 0) {
      successes.push("✅ File additions contain clean UNIX (LF) line termination");
    }
  }

  if (CONFIG.check_trailing_newline && CONFIG.check_trailing_newline !== 'disabled') {
    let currentFile = null;
    let prevLine = null;
    const missingNewlineFiles = [];
    const changedFiles = new Set();

    // Git stores a symlink's target without a newline. The mode is in the header.
    let nextIsSymlink = false;
    const patchLines = commitPatch.split('\n');
    for (const line of patchLines) {
      if (line.startsWith('diff --git ')) {
        nextIsSymlink = false;
      } else if (/^(?:new file mode|new mode) 120000\r?$/.test(line) || /^index [0-9a-f]+\.\.[0-9a-f]+ 120000\r?$/.test(line)) {
        nextIsSymlink = true;
      } else if (line.startsWith('+++ b/')) {
        currentFile = nextIsSymlink ? null : line.slice(6).trim().replace(/\r$/, '');
        nextIsSymlink = false;
        if (currentFile !== null && currentFile !== '/dev/null') {
          changedFiles.add(currentFile);
        }
      } else if (line.startsWith('+++ /dev/null')) {
        currentFile = null;
      } else if (line.trim() === '\\ No newline at end of file') {
        if (currentFile && prevLine && prevLine.startsWith('+')) {
          missingNewlineFiles.push(currentFile);
        }
      }
      prevLine = line;
    }

    if (missingNewlineFiles.length > 0) {
      const isWarning = CONFIG.check_trailing_newline === 'warning';
      missingNewlineFiles.forEach(file => {
        const msg = `- File '${file}' is missing a trailing newline`;
        if (isWarning) {
          warnings.push(msg);
        } else {
          errors.push(msg);
        }
      });
    } else if (changedFiles.size > 0) {
      successes.push("✅ All modified files contain a trailing newline");
    }
  }

  const promise = (async () => {
    let incomplete = isValidationIncomplete;
    for (const check of pendingAsyncChecks) {
      try {
        const res = await check();
        if (res?.incomplete) incomplete = true;
      } catch (err) {
        notices.push(`Could not complete async Makefile validation: ${err?.message || err}`);
        incomplete = true;
      }
    }
    return { errors, successes, warnings, notices, incomplete };
  })();

  return Object.assign(promise, {
    errors,
    successes,
    warnings,
    notices,
    incomplete: isValidationIncomplete
  });
}

// A patch file the pull request added has to carry the headers; one it only
// edits is reported without failing, unless the edit took a header out.
// `isAddedByPullRequest` names the files any commit of the series added,
// which a per-commit audit cannot see in its own diff.
export async function validateEmbeddedPatches(commitPatch, CONFIG, fetchFileContent, isMissing, isAddedByPullRequest) {
  const errors = [];
  const warnings = [];
  const successes = [];

  const checkHeaders = CONFIG.check_patch_headers !== false && CONFIG.check_patch_headers !== 'disabled';
  // Unset reads as off, like its siblings in a config that never names it;
  // DEFAULT_CONFIG is what turns it on.
  const refreshLevel = CONFIG.check_patch_refresh;
  const checkRefresh = Boolean(refreshLevel) && refreshLevel !== 'disabled';

  if (!checkHeaders && !checkRefresh) {
    return { errors: [], warnings: [], successes: [], skipped: [], incomplete: false };
  }

  if (!commitPatch) {
    return { errors: [], warnings: [], successes: ["✅ No diff footprint present for patches validation"], skipped: [], incomplete: false };
  }

  // Anchored at the end of the line: without that, the greedy match reads
  // "foo.patch.bak" - a leftover a contributor did not mean to commit - as a
  // patch file named "foo.patch", and the checks then run against a file that
  // was never touched.
  const patchFiles = [];
  const patchHeader = /^\+\+\+\s+b\/(.*\.patch)\r?$/mg;
  let patchHeaderMatch;
  while ((patchHeaderMatch = patchHeader.exec(commitPatch)) !== null) {
    patchFiles.push(patchHeaderMatch[1]);
  }

  if (patchFiles.length === 0) {
    return { errors: [], warnings: [], successes: ["✅ No downstream raw embedded patch files modified or introduced"], skipped: [], incomplete: false };
  }

  // Collect (chunk, patchFile) matches upfront rather than checking each
  // patch file's header inline in the loop: this lets every needed
  // fetchFileContent(patchFile) call fire together (via Promise.all below)
  // instead of one-at-a-time, so a batching loader upstream (see
  // fetchFileContentCached in index.js) can combine them into a single
  // GraphQL request instead of one HTTP call per patch file.
  //
  // Each chunk is paired with the patch file its own `+++ b/` header names,
  // followed through later renames (see followPatchFiles). Testing every
  // chunk against every patch file instead is quadratic in the number of
  // files: a kernel bump that refreshes 800 patches would spend ~180 ms of
  // CPU here alone, far past what a Worker invocation gets.
  const fileChunks = commitPatch.split(/^diff\s+--git\s+/m);
  const matches = followPatchFiles(fileChunks);
  // Whether the pull request added a file, and whether it took a header out,
  // are questions about the file, not about one chunk of it: a file added in
  // one commit and edited in the next is still new.
  const addedHere = collectAddedPatchFiles(fileChunks);
  const chunksOf = new Map();
  for (const { chunk, patchFile } of matches) {
    chunksOf.set(patchFile, (chunksOf.get(patchFile) || []).concat(chunk));
  }

  async function checkPatchHeader({ chunk, patchFile }) {
    let present = null;

    if (fetchFileContent) {
      try {
        const rawContent = await fetchFileContent(patchFile);
        if (rawContent !== null) {
          present = PATCH_HEADERS.map(h => h.inFile.test(rawContent));
        }
      } catch (e) {
        // The lookup failed outright. `present` stays null, which the branch
        // below already treats as "this file was not read".
      }
    }

    if (present === null) {
      // Fallback: only validate if it is a new file
      const isNewFile = /^(?:new file mode|--- \/dev\/null)/m.test(chunk);
      if (!isNewFile) {
        // A file that is not there is not unreadable, e.g. a merge commit,
        // which the whole patch leaves out, deleted it.
        if (isMissing?.(patchFile)) {
          return { success: `✅ Embedded patch '${patchFile}' is no longer in the pull request, so there is nothing to check` };
        }
        // An edited patch shows only its changed lines, not its headers, so
        // without the file there is nothing to judge.
        return { skipped: `⚠️ Embedded patch '${patchFile}' could not be read, so its Git headers were not checked` };
      }
      present = PATCH_HEADERS.map(h => h.added.test(chunk));
    }

    const missing = PATCH_HEADERS.filter((_, i) => !present[i]);
    if (missing.length === 0) {
      return { success: `✅ Embedded patch '${patchFile}' contains valid Git compliance headers` };
    }

    // Only the headers that are absent are named: listing all of them
    // whatever was missing read as a false claim (issue #76).
    const names = (headers) => headers.map(h => h.name).join(', ');
    const howToFix = "Add the missing lines above the diff as 'git format-patch' writes them, so that 'git am' can apply the patch, and keep the diff as the refresh target writes it" +
      (missing.includes(PATCH_HEADERS[0])
        ? ". Patches are also concatenated into a single mbox stream for 'git am', where the separator line is the only thing that keeps them apart"
        : '');
    // 'git am' applies a lone patch without the separator, so its absence
    // alone does not block.
    const fails = (headers) => headers.some(h => h !== PATCH_HEADERS[0]);
    if (addedHere.has(patchFile) || isAddedByPullRequest?.(patchFile)) {
      const finding = `Embedded patch file '${patchFile}' is missing ${names(missing)}. ${howToFix}`;
      return fails(missing) ? { error: `- ${finding}` } : { warning: finding };
    }

    // The file is read after the change, so a header absent now may have
    // been absent all along, or this change may have taken it out: a removed
    // line carrying it. Nothing in the diff put it back, or the file would
    // have it.
    const removed = missing.filter(h => chunksOf.get(patchFile).some(c => h.removed.test(c)));
    if (removed.length > 0) {
      const finding = `Embedded patch file '${patchFile}' loses ${names(removed)} in this change. ${howToFix}`;
      return fails(removed) ? { error: `- ${finding}` } : { warning: finding };
    }
    // Over a third of the patches in the OpenWrt trees predate the rule.
    // Editing one inherits a problem its author did not create, so it is
    // reported without blocking the change. One file per warning keeps the
    // backport filter able to drop a single one. They are folded into one list
    // at render time (see groupInheritedPatches).
    return { warning: `Embedded patch file '${patchFile}' is missing ${names(missing)}. It predates this pull request, so this does not block it. ${howToFix}` };
  }

  const results = checkHeaders ? await Promise.all(matches.map(checkPatchHeader)) : [];
  const skipped = [];
  // A file in more than one chunk is judged once per chunk, alike.
  const reported = new Set();
  for (const result of results) {
    const finding = result.error || result.warning;
    if (finding) {
      if (reported.has(finding)) continue;
      reported.add(finding);
    }
    if (result.error) {
      errors.push(result.error);
    } else if (result.warning) {
      warnings.push(result.warning);
    } else if (result.skipped) {
      skipped.push(result.skipped);
    } else if (result.success) {
      successes.push(result.success);
    }
  }

  // Judged from the diff alone: it reads no file, so it has nothing it could
  // fail to read and never makes the result incomplete.
  if (checkRefresh) {
    const refresh = checkPatchRefresh(fileChunks, matches);
    successes.push(...refresh.successes);
    (refreshLevel === 'warning' ? warnings : errors).push(...refresh.findings);
  }

  // A file that was skipped was not checked, so the result is not a pass.
  return { errors, warnings, successes, skipped, incomplete: skipped.length > 0 };
}

const INHERITED_PATCH_WARNING = /^Embedded patch file '(.+?)' is missing (.+?)\. It predates this pull request, so this does not block it\. (.+)$/;
const INHERITED_PATCHES_LISTED = 10;

// Old patches that miss the same headers share one warning: a refresh of a
// long series used to repeat the sentence once per file.
export function groupInheritedPatches(warnings) {
  const groups = new Map();
  const others = [];
  for (const warning of warnings) {
    const [, file, missing, howToFix] = warning.match(INHERITED_PATCH_WARNING) || [];
    if (!file) {
      others.push(warning);
      continue;
    }
    const key = `${missing}\n${howToFix}`;
    if (!groups.has(key)) groups.set(key, { missing, howToFix, files: [], first: warning });
    groups.get(key).files.push(file);
  }
  const grouped = [...groups.values()].map(({ missing, howToFix, files, first }) => {
    if (files.length === 1) return first;
    // Sorted, so the list does not follow the order of the chunks.
    const quoted = files.sort().map(file => `'${file}'`);
    const listed = quoted.slice(0, INHERITED_PATCHES_LISTED).join(', ') +
      (quoted.length > INHERITED_PATCHES_LISTED ? ` and ${quoted.length - INHERITED_PATCHES_LISTED} more` : '');
    return `${quoted.length} embedded patch files are missing ${missing}: ${listed}. They predate this pull request, so this does not block it. ${howToFix}`;
  });
  return [...grouped, ...others];
}

// What an embedded patch needs for 'git am'. The envelope is required because
// tree patches are also concatenated into one mbox stream, where it is the
// only separator: without it, 'git am' makes a single commit of two patches.
// It is only warned about, since a patch applied by itself does without it.
// 'Date:' is not required, 'git am' fills it in.
const PATCH_HEADERS = [
  ["the 'From <commit hash> Mon Sep 17 00:00:00 2001' mbox separator line", /From\s+[0-9a-fA-F]{40,64}\s+Mon\s+Sep\s+17\s+00:00:00\s+2001\r?$/],
  ["the 'From:' author line", /From:\s+.+/],
  ["a 'Subject:' line", /Subject:\s+.+/]
].map(([name, { source }]) => ({
  name,
  inFile: new RegExp(`^${source}`, 'm'),
  // Not \s*, which runs past the line end: in a whole pull request an added
  // blank line can be followed by the next commit's own mail header.
  added: new RegExp(`^\\+[ \\t]*${source}`, 'm'),
  removed: new RegExp(`^-${source}`, 'm')
}));

// The patch files a diff adds, under every name a rename in it later gives
// them. Takes the diff's chunks, split at each `diff --git`, in order.
export function collectAddedPatchFiles(fileChunks) {
  const added = new Set();
  for (const chunk of fileChunks) {
    const hunkStart = chunk.indexOf('\n@@');
    const head = hunkStart === -1 ? chunk : chunk.slice(0, hunkStart);
    const renamedFrom = head.match(/^rename from (.*?)\r?$/m);
    const renamedTo = head.match(/^rename to (.*?)\r?$/m);
    if (renamedFrom && renamedTo && added.has(renamedFrom[1])) added.add(renamedTo[1]);
    if (/^(?:new file mode|--- \/dev\/null)/m.test(head)) {
      const header = head.match(/^\+\+\+\s+b\/(.*\.patch)\r?$/m);
      if (header) added.add(header[1]);
    }
  }
  return added;
}

// The parsers below walk a whole patch line by line, and the validators
// ask each of them more than once for the same commit patch: the UCI check,
// the release audit and the hash audit all start from the same file lists.
// Their results are remembered per patch text so the walk happens once. The
// cache stays small and bounded - a Worker isolate serves many webhooks in a
// row, and old pull requests must not pile up in memory. Every caller shares
// one result, so it is frozen; freezing does not reach inside the two Sets it
// holds, which callers must therefore treat as read-only.
const PATCH_PARSE_CACHE_LIMIT = 32;
function rememberPerPatch(parse) {
  const cache = new Map();
  return (patch) => {
    if (!patch) return parse(patch);
    const remembered = cache.get(patch);
    if (remembered !== undefined) return remembered;
    const result = parse(patch);
    if (cache.size >= PATCH_PARSE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(patch, result);
    return result;
  };
}

export const getChangedFilesFromPatch = rememberPerPatch((patch) => Object.freeze(parseChangedFiles(patch)));

// Only the paths the patch leaves behind, for callers that read the file at
// the head commit: the `a/` side of a rename is not there to be read.
export const getPresentFilesFromPatch = rememberPerPatch((patch) => Object.freeze(parsePresentFiles(patch)));

export const parseDiffFileStates = rememberPerPatch(function parseDiffFileStates(patch) {
  const addedFiles = new Set();
  const deletedFiles = new Set();
  if (!patch) return { addedFiles, deletedFiles };

  const lines = patch.split('\n');
  let currentFile = null;
  let oldFile = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      ({ oldPath: oldFile, newPath: currentFile } = parseDiffLine(line) ?? { oldPath: null, newPath: null });
    } else if (currentFile || oldFile) {
      if (line.startsWith('--- /dev/null')) {
        addedFiles.add(currentFile || oldFile);
      } else if (line.startsWith('+++ /dev/null')) {
        deletedFiles.add(oldFile || currentFile);
      }
    }
  }

  return Object.freeze({ addedFiles, deletedFiles });
});

// Pairs each chunk that changes a patch file with the name the file has once
// the whole diff is applied. A pull request is its commits in order, so a
// later commit can delete the file, leaving nothing to check, or rename it.
// A rename that keeps the content has no `+++` line, so it is followed here.
function followPatchFiles(fileChunks) {
  const matches = [];
  const heldAt = new Map();
  for (const chunk of fileChunks) {
    // File headers end where the first hunk starts, and hunk lines can say
    // anything.
    const hunkStart = chunk.indexOf('\n@@');
    const head = hunkStart === -1 ? chunk : chunk.slice(0, hunkStart);
    const renamedFrom = head.match(/^rename from (.*?)\r?$/m);
    const renamedTo = head.match(/^rename to (.*?)\r?$/m);
    if (renamedFrom && renamedTo && heldAt.has(renamedFrom[1])) {
      const moved = heldAt.get(renamedFrom[1]);
      heldAt.delete(renamedFrom[1]);
      heldAt.set(renamedTo[1], (heldAt.get(renamedTo[1]) || []).concat(moved));
    }
    if (/^deleted file mode /m.test(head)) {
      const deleted = head.match(/^a\/(.+) b\/\1\r?\n/);
      if (deleted) heldAt.delete(deleted[1]);
    }
    const header = head.match(/^\+\+\+\s+b\/(.*\.patch)\r?$/m);
    if (header) {
      const match = { chunk, patchFile: null };
      matches.push(match);
      heldAt.set(header[1], (heldAt.get(header[1]) || []).concat(match));
    }
  }
  for (const [path, held] of heldAt) {
    for (const match of held) match.patchFile = path;
  }
  return matches.filter(match => match.patchFile !== null);
}

// The buildroot's refresh target runs quilt as `QUILT_DIFF_OPTS="-p" quilt
// refresh -p ab --no-index --no-timestamps` (openwrt/packages CONTRIBUTING.md,
// "Refreshing"). Each signal below is something that invocation never writes,
// so a diff carrying one did not come out of it. Who or what wrote it instead
// is not something the text can tell, and the finding does not guess.
//
// Only a quilt series is judged: a `.patch` under `files/` is installed and
// applied at run time, not by quilt.
const QUILT_PATCH_DIR = /(^|\/)(?:patches(?:-[^/]+)?|backport-[^/]+|pending-[^/]+|hack-[^/]+)\//;

const DIFF_GIT = 1;
const GIT_INDEX = 2;
const QUILT_INDEX = 4;
const TIMESTAMP = 8;
const NO_AB_PREFIX = 16;
const REFRESH_SIGNAL_CLAUSES = [
  [DIFF_GIT, "it still has git's `diff --git` file header, which quilt never emits"],
  [GIT_INDEX, "it still has git's `index <hash>..<hash>` line, which quilt never emits"],
  [QUILT_INDEX, 'it has an `Index:` line, which `--no-index` removes'],
  [TIMESTAMP, 'its `---`/`+++` lines still carry working-copy timestamps, which `--no-timestamps` removes'],
  [NO_AB_PREFIX, 'its `---`/`+++` lines do not use the `a/` and `b/` prefixes that `-p ab` gives']
];

// One pass over a file's hunks finds the lines that can carry a signal: the
// outer diff's `+`, `-` or space, then the line. A `--- ` line counts only
// with a `+++ ` line of the same side straight under it: alone it is a hunk
// line, one removing a `-- comment`, and a `+++ ` line alone is one adding
// `++ x`. An `index` line counts only in git's full form. Every branch is
// literal after a line break, `[^\n]*` cannot run past one, and the hex runs
// are bounded, so nothing here backtracks further than one line. In a series,
// the next commit's mail envelope ends the file: its message is not part of
// it.
const REFRESH_CANDIDATE = /\n(?:([-+ ])(?:diff --git |index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: [0-7]{6})?\r?(?=\n|$)|Index: |--- [^\n]*\n\1\+\+\+ )|From [0-9a-f]{40,64} Mon Sep 17 00:00:00 2001)/g;
// What git writes on the line straight under `diff --git`. A description
// that quotes a `diff --git` line has none of these under it.
const GIT_EXTENDED_HEADER = /(?:index |--- |new file mode |old mode |deleted file mode |similarity index |dissimilarity index |rename from |copy from )/y;

// A u-boot bump can move dozens of upstream-format patches at once.
const REFRESH_FINDINGS_LISTED = 10;
const REFRESH_FINDING_TAIL = 'so this does not undo the patch-header check.';
const REFRESH_OVERFLOW_TAIL = 'with a diff the refresh target did not write.';

// The renderer grades the header rule's errors by that rule's key, and these
// by their own. Both kinds end in fixed text, after the file name.
export function isPatchRefreshFinding(message) {
  return message.endsWith(REFRESH_FINDING_TAIL) || message.endsWith(REFRESH_OVERFLOW_TAIL);
}

// isHiddenOrSpecial, without splitting the path.
const isQuiltPatch = (path) =>
  path.endsWith('.patch') && !path.startsWith('.') && !path.includes('/.') && QUILT_PATCH_DIR.test(path);

// The signals of one `---`/`+++` line whose path runs from `from` to `to`,
// read in place: a patch repeats the pair once per file it touches.
function headerLineSignals(body, from, to, prefix) {
  let signals = 0;
  // Not indexOf: with no tab on this line it would search the rest of the
  // patch, once per pair.
  let pathEnd = from;
  while (pathEnd < to && body.charCodeAt(pathEnd) !== 9) pathEnd++;
  if (pathEnd < to) signals |= TIMESTAMP;
  else if (body.charCodeAt(to - 1) === 13) pathEnd = to - 1;
  const devNull = pathEnd - from === 9 && body.startsWith('/dev/null', from);
  if (!devNull && !body.startsWith(prefix, from)) signals |= NO_AB_PREFIX;
  return signals;
}

const SIDE_ADDED = 43; // '+'
const SIDE_REMOVED = 45; // '-'
const SIDE_KEPT = 32; // ' '

// Whether the line under the `diff --git` line at `at` is one git writes
// there, on the same side or as context. git prints a change as its removed
// lines and then its added ones, so the old line under a removed one, or under
// a kept one, comes after the other side's lines of the same change. Each of
// those is passed over once, by the one line above them.
function followedByGitHeader(body, at, side) {
  let next = body.indexOf('\n', at) + 1;
  while (next !== 0) {
    const lead = body.charCodeAt(next);
    if (lead === side || lead === SIDE_KEPT) {
      GIT_EXTENDED_HEADER.lastIndex = next + 1;
      return GIT_EXTENDED_HEADER.test(body);
    }
    if (lead !== SIDE_ADDED && lead !== SIDE_REMOVED) return false;
    next = body.indexOf('\n', next) + 1;
  }
  return false;
}

// The signals on each side of one file's hunks, which start at `from`: what
// the pull request added, what it removed, and what it left standing.
function scanRefreshMarkers(body, from) {
  let added = 0;
  let removed = 0;
  let kept = 0;
  REFRESH_CANDIDATE.lastIndex = from;
  let match;
  while ((match = REFRESH_CANDIDATE.exec(body)) !== null) {
    const at = match.index + 1;
    const side = body.charCodeAt(at);
    let signals;
    switch (body.charCodeAt(at + 1)) {
      case 100: // diff --git
        signals = (side === SIDE_ADDED ? added : side === SIDE_REMOVED ? removed : kept) & DIFF_GIT ||
          (followedByGitHeader(body, at, side) ? DIFF_GIT : 0);
        break;
      case 105: signals = GIT_INDEX; break; // index
      case 73: signals = QUILT_INDEX; break; // Index:
      case 45: { // --- and the +++ line under it
        const oldEnd = body.indexOf('\n', at);
        let newEnd = body.indexOf('\n', oldEnd + 1);
        if (newEnd === -1) newEnd = body.length;
        signals = headerLineSignals(body, at + 5, oldEnd, 'a/') | headerLineSignals(body, oldEnd + 6, newEnd, 'b/');
        break;
      }
      default: // the next commit's envelope
        return { added, removed, kept };
    }
    if (side === SIDE_ADDED) added |= signals;
    else if (side === SIDE_REMOVED) removed |= signals;
    else kept |= signals;
  }
  return { added, removed, kept };
}

// How to regenerate the file, read off its path alone. A path the package
// name cannot be read off gets no command: `make toolchain/gcc/refresh`, for
// one, is documented nowhere.
function refreshRemedy(patchFile) {
  const owner = patchFile.slice(0, QUILT_PATCH_DIR.exec(patchFile).index);
  if (owner === 'target/linux' || owner.startsWith('target/linux/')) {
    return 'Regenerate it with `make target/linux/refresh` (with the matching target selected in `.config`)';
  }
  const segments = owner.split('/');
  const name = segments[segments.length - 1];
  // The resolver knows fewer layouts than the path does, so it only gets a
  // say when it is sure: then it must name the same package.
  const root = owner && segments[0] !== 'tools' && segments[0] !== 'toolchain' ? getFastPkgRoot(patchFile) : null;
  if (!owner || root === null || (typeof root === 'string' && root !== owner)) {
    return owner
      ? `Regenerate it with the buildroot's refresh target for \`${owner}\``
      : "Regenerate it with the buildroot's refresh target for the package that applies it";
  }
  return `Regenerate it with \`make package/${name}/{clean,prepare} QUILT=1\` followed by \`make package/${name}/refresh\``;
}

// Patch files whose diff the pull request wrote in a form the refresh target
// does not. Only what the pull request introduces counts: a signal also on a
// removed line of the same file was there already, and one on a removed line
// of a file with the same name travelled with it, as when a kernel bump shows
// up as a delete and an add rather than a rename.
function checkPatchRefresh(fileChunks, matches) {
  const scans = new Map();
  const scanOf = (chunk, hunkStart) => {
    let scan = scans.get(chunk);
    if (!scan) {
      scan = scanRefreshMarkers(chunk, hunkStart);
      scans.set(chunk, scan);
    }
    return scan;
  };
  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);

  const removedByName = new Map();
  for (const chunk of fileChunks) {
    const hunkStart = chunk.indexOf('\n@@');
    if (hunkStart === -1) continue;
    const oldPath = chunk.slice(0, hunkStart).match(/^--- a\/(.*?)\r?$/m)?.[1];
    if (!oldPath || !isQuiltPatch(oldPath)) continue;
    const { removed } = scanOf(chunk, hunkStart);
    if (removed === 0) continue;
    const name = baseName(oldPath);
    removedByName.set(name, (removedByName.get(name) || 0) | removed);
  }

  const files = new Map();
  for (const { chunk, patchFile } of matches) {
    if (!isQuiltPatch(patchFile)) continue;
    // A rename or mode change with no hunks introduces nothing.
    const hunkStart = chunk.indexOf('\n@@');
    if (hunkStart === -1) continue;
    const head = chunk.slice(0, hunkStart);
    const { added, removed, kept } = scanOf(chunk, hunkStart);
    const carried = /^(?:new file mode |--- \/dev\/null)/m.test(head)
      ? removedByName.get(baseName(head.match(/^\+\+\+\s+b\/(.*\.patch)\r?$/m)[1])) || 0
      : 0;
    const file = files.get(patchFile) || { introduced: 0, added: 0, removed: 0, kept: 0 };
    // A signal left standing in this chunk's context is already in the file:
    // a bump that adds a section to a git-format patch repeats its markers.
    file.introduced |= added & ~removed & ~kept & ~carried;
    file.added |= added;
    file.removed |= removed;
    file.kept |= kept;
    files.set(patchFile, file);
  }

  const offending = [];
  const successes = [];
  for (const [patchFile, file] of files) {
    if (file.introduced !== 0) {
      offending.push([patchFile, file.introduced]);
    } else if (file.kept === 0 && (file.removed & ~file.added) !== 0) {
      // Only when nothing is left standing in the context either: a refresh
      // takes every marker out, not just the ones on the lines it touched.
      successes.push(`✅ Embedded patch '${patchFile}' was regenerated with the buildroot's refresh target`);
    }
  }

  const findings = offending.slice(0, REFRESH_FINDINGS_LISTED).map(([patchFile, signals]) => {
    const clause = REFRESH_SIGNAL_CLAUSES.find(([signal]) => (signals & signal) !== 0)[1];
    return `- Embedded patch file '${patchFile}' carries a diff the buildroot's refresh target did not write: ${clause}. ${refreshRemedy(patchFile)}, which rewrites the diff the way quilt writes it (\`quilt refresh -p ab --no-index --no-timestamps\`). The mail header and the description above the diff are preserved, ${REFRESH_FINDING_TAIL}`;
  });
  const more = offending.length - findings.length;
  if (more > 0) findings.push(`- … and ${more} more embedded patch file(s) ${REFRESH_OVERFLOW_TAIL}`);
  if (files.size > 0 && offending.length === 0) {
    successes.push("✅ Embedded patch diffs match what the buildroot's refresh target writes");
  }
  return { findings, successes };
}

// The added and deleted lines of a patch, per file. The input is GitHub's
// application/vnd.github.patch text for a commit or a whole pull request,
// which repeats git's mail format per commit, so a file's lines end at the
// next `diff --git` or at the next commit's `From <sha>` envelope.
const MAIL_ENVELOPE = /^From [0-9a-f]{40,64} Mon Sep 17 00:00:00 2001\r?$/;

export const collectFileLineChanges = rememberPerPatch(function collectFileLineChanges(patch) {
  // Keyed by a path the patch chooses, so a null prototype: on a plain object
  // a file named `constructor` read back as Object.prototype.constructor
  // instead of as absent, and the push below then crashed the whole audit.
  const changes = Object.create(null);
  if (!patch) return Object.freeze(changes);

  let currentFile = null;
  let inHeader = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = parseDiffLine(line)?.newPath ?? null;
      inHeader = true;
      continue;
    }
    if (line.startsWith('From ') && MAIL_ENVELOPE.test(line)) {
      currentFile = null;
      continue;
    }
    if (!currentFile) continue;
    if (inHeader) {
      // The preamble runs from `diff --git` to the end of the `--- `/`+++ `
      // pair, or to the first hunk when git omits the pair (a mode change, a
      // pure rename). Only here do `---` and `+++` name files; after it they
      // are ordinary content.
      if (line.startsWith('@@')) inHeader = false;
      else if (line.startsWith('+++')) inHeader = false;
      continue;
    }
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+') || line.startsWith('-')) {
      if (!changes[currentFile]) changes[currentFile] = { added: [], deleted: [] };
      changes[currentFile][line.startsWith('+') ? 'added' : 'deleted'].push(line.slice(1));
    }
  }
  for (const file of Object.keys(changes)) Object.freeze(changes[file]);
  return Object.freeze(changes);
});

// Files whose content git could not express as hunks, which it marks in the
// file header and then carries as a base85 payload or not at all. Such a file
// has no `+++ b/` line, so every parser above walks straight past it and none
// of the content checks ever see it. Deletions are left out: removing one is
// the remedy, not the offence.
export const collectBinaryFiles = rememberPerPatch(function collectBinaryFiles(patch) {
  const files = [];
  if (!patch) return Object.freeze(files);

  let currentFile = null;
  let deleted = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = parseDiffLine(line)?.newPath ?? null;
      deleted = false;
      continue;
    }
    if (line.startsWith('From ') && MAIL_ENVELOPE.test(line)) {
      currentFile = null;
      continue;
    }
    if (!currentFile) continue;
    // Past the file header the markers below are ordinary content, and an
    // in-tree .patch file legitimately carries them.
    if (line.startsWith('@@')) {
      currentFile = null;
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      deleted = true;
      continue;
    }
    if (line === 'GIT binary patch' || /^Binary files .* differ\r?$/.test(line)) {
      if (!deleted) files.push(currentFile);
      currentFile = null;
    }
  }
  return Object.freeze(files);
});

export function isHiddenOrSpecial(filePath) {
  return filePath.split('/').some(part => part.startsWith('.'));
}

// getFastPkgRoot's tables, built once: the release-branch check runs it for
// every package Makefile a pull request adds, and building them per call was
// most of what a call cost.
const FAST_ROOT_SKIP_DIRS = new Set(['patches', 'files', 'src', 'images', '.github', '.git',
  'root', 'htdocs', 'luasrc', 'ucode', 'po']);
const FAST_ROOT_CATEGORIES = new Set([
  'utils', 'net', 'libs', 'lang', 'kernel', 'firmware', 'devel', 'boot',
  'system', 'multimedia', 'mail', 'sound', 'network', 'frameworks', 'games'
]);
const FAST_ROOT_NESTED_LANGS = new Set(['python', 'perl', 'php', 'ruby', 'lua', 'golang']);

function fastRootSkippableDir(name) {
  return FAST_ROOT_SKIP_DIRS.has(name) ||
    name.startsWith('.') ||
    name.startsWith('patches-') ||
    name.startsWith('files-');
}

function fastRootCategoryLevel(parts) {
  if (parts.length === 0) return true;
  if (parts.length === 1 && FAST_ROOT_CATEGORIES.has(parts[0])) return true;
  if (parts[0] === 'package' && parts.length === 2 && FAST_ROOT_CATEGORIES.has(parts[1])) return true;
  if (parts.length === 2 && FAST_ROOT_CATEGORIES.has(parts[1])) return true;
  return false;
}

function fastRootPayloadDir(dirParts) {
  return fastRootSkippableDir(dirParts[dirParts.length - 1]) && !fastRootCategoryLevel(dirParts.slice(0, -1));
}

export function getFastPkgRoot(filePath) {
  const CATEGORIES = FAST_ROOT_CATEGORIES;
  const NESTED_LANGS = FAST_ROOT_NESTED_LANGS;
  const isPayloadDir = fastRootPayloadDir;

  let parts = filePath.split('/');
  if (parts.length > 0) {
    parts.pop();
  }

  while (parts.length > 0) {
    if (isPayloadDir(parts)) {
      parts.pop();
    } else {
      break;
    }
  }

  if (parts.length === 0 || parts.some(p => p.startsWith('.'))) {
    return null;
  }

  // Fast path for common OpenWrt layouts: no network calls needed.
  if (parts[0] === 'package') {
    if (parts.length >= 3 && CATEGORIES.has(parts[1])) {
      if (parts[1] === 'lang' && NESTED_LANGS.has(parts[2])) {
        if (parts.length >= 4) {
          return `package/lang/${parts[2]}/${parts[3]}`;
        }
        return `package/lang/${parts[2]}`;
      }
      if (parts.length === 3) {
        return `package/${parts[1]}/${parts[2]}`;
      }
    }
    if (parts.length === 2 && !CATEGORIES.has(parts[1])) {
      return `package/${parts[1]}`;
    }
  }

  if (parts.length >= 2 && CATEGORIES.has(parts[0])) {
    if (parts[0] === 'lang' && NESTED_LANGS.has(parts[1])) {
      if (parts.length >= 3) {
        return `lang/${parts[1]}/${parts[2]}`;
      }
      return `lang/${parts[1]}`;
    }
    if (parts.length === 2) {
      return `${parts[0]}/${parts[1]}`;
    }
  }

  if (parts.length >= 3 && CATEGORIES.has(parts[1])) {
    if (parts[1] === 'lang' && NESTED_LANGS.has(parts[2])) {
      if (parts.length >= 4) {
        return `${parts[0]}/lang/${parts[2]}/${parts[3]}`;
      }
      return `${parts[0]}/lang/${parts[2]}`;
    }
    if (parts.length === 3) {
      return `${parts[0]}/${parts[1]}/${parts[2]}`;
    }
  }

  return undefined;
}

// The directories findPkgRoot probes for a package Makefile, deepest first:
// every ancestor of the file's directory once payload directories (`files/`,
// `patches/`, ...) are cut off, leaving out category levels and `package`
// itself. Single-segment candidates cover feeds that keep packages at the
// repository root - the routing feed is `babeld/`, `batman-adv/`, ... with no
// category level at all; whether such a directory really is a package is
// decided by the Makefile probe, so non-package roots still resolve to null.
// Shared with the subject scope check, which caps how many it will ask for.
export function pkgRootProbeCandidates(filePath) {
  const parts = filePath.split('/');
  if (parts.length > 0) {
    parts.pop();
  }
  while (parts.length > 0 && fastRootPayloadDir(parts)) {
    parts.pop();
  }
  const candidates = [];
  for (let i = parts.length; i >= 1; i--) {
    const candidateParts = parts.slice(0, i);
    const last = candidateParts[candidateParts.length - 1];
    if (last === 'package' || fastRootPayloadDir(candidateParts)) continue;
    if (fastRootCategoryLevel(candidateParts)) continue;
    const candidate = candidateParts.join('/');
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

export async function findPkgRoot(filePath, fetchFileContent, cache = Object.create(null)) {
  const fast = getFastPkgRoot(filePath);
  if (fast !== undefined) return fast;

  const hasPkgName = async (dir) => {
    if (!fetchFileContent) return false;
    if (dir in cache) return cache[dir];

    const makefilePath = `${dir}/Makefile`;
    const content = await fetchFileContent(makefilePath);
    const ok = !!(content && (
      /^PKG_(?:NAME|DISTNAME)\s*(?::=|=)/m.test(content) ||
      includedPackageHelpers(content, true).length > 0
    ));
    cache[dir] = ok;
    return ok;
  };

  const viableCandidates = pkgRootProbeCandidates(filePath);

  if (!fetchFileContent) {
    // Dry mode (unit tests / no fetch available): trust the first viable
    // heuristic candidate without probing anything. Single-segment candidates
    // are only trustworthy after the Makefile probe below - without it, a
    // repository-root directory like scripts/ or include/ would be guessed to
    // be a package - so dry mode keeps requiring a category level.
    const dryCandidates = viableCandidates.filter(candidate => candidate.includes('/'));
    return dryCandidates.length > 0 ? dryCandidates[0] : null;
  }

  // Probe every viable candidate's Makefile in one shot instead of walking
  // up the tree one fetch at a time: still resolves to the same deepest-
  // first match (first `true` in original candidate order), but lets a
  // batching loader upstream (see fetchFileContentCached in index.js)
  // combine all these lookups into a single GraphQL request instead of N
  // sequential HTTP calls.
  const hasPkgNameResults = await Promise.all(viableCandidates.map(candidate => hasPkgName(candidate)));
  for (let i = 0; i < viableCandidates.length; i++) {
    if (hasPkgNameResults[i]) {
      return viableCandidates[i];
    }
  }

  return null;
}

// Helpers that make the including Makefile a package without a PKG_NAME.
// `provides` is the metadata a new package on one need not write, and
// `exemptFromRelease` marks the helpers whose packages never use PKG_RELEASE.
export const PACKAGE_HELPER_MKS = Object.freeze([
  { mk: 'luci.mk', provides: ['PKG_MAINTAINER', 'PKG_LICENSE_FILES'], exemptFromRelease: true },
  { mk: 'u-boot.mk', provides: ['PKG_LICENSE', 'PKG_LICENSE_FILES'], exemptFromRelease: true },
  { mk: 'trusted-firmware-a.mk', provides: ['PKG_LICENSE', 'PKG_LICENSE_FILES'], exemptFromRelease: true },
  { mk: 'optee-os.mk', provides: ['PKG_LICENSE', 'PKG_LICENSE_FILES'], exemptFromRelease: true }
].map(helper => Object.freeze({ ...helper, provides: Object.freeze(helper.provides) })));

// The helpers a Makefile includes, in order. A line whose first word is
// `include`, `-include` or `sinclude` names them, as a file name or a path
// ending in `/<name>`, before any `#`. Line by line, so the scan stays linear.
function includedPackageHelpers(content, firstOnly = false) {
  const found = [];
  for (const line of content.split('\n')) {
    const files = /^[ \t\v\f\r]*(?:-|s)?include[ \t\v\f\r]+([^#]*)/.exec(line)?.[1];
    if (!files) continue;
    for (const file of files.split(/[ \t\v\f\r]+/)) {
      const helper = PACKAGE_HELPER_MKS.find(h => file === h.mk || file.endsWith(`/${h.mk}`));
      if (helper && !found.includes(helper)) {
        found.push(helper);
        if (firstOnly) return found;
      }
    }
  }
  return found;
}

// The lines a diff of one file adds, as the text a helper include is read in.
function addedDiffText(lines) {
  return lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n');
}

// `cache`, when given, holds what this same content already yielded for a
// name. One resolution reads a handful of names up to its whole expansion
// budget of times, and compiling a pattern and scanning the Makefile again for
// an answer already in hand is what made a bounded resolution still cost
// milliseconds. The caller owns the cache and never reuses one across two
// different texts.
function parseMakefileVar(content, varName, cache = null) {
  if (!content) return null;
  if (cache) {
    const cached = cache.get(varName);
    if (cached !== undefined) return cached;
  }
  const regex = new RegExp(`^${varName}[ \\t]*(?::=|=)[ \\t]*([^\\s#][^#\\r\\n]*)`, 'm');
  const match = content.match(regex);
  const value = match ? match[1].replace(/["']/g, "").trim() : null;
  if (cache) cache.set(varName, value);
  return value;
}

// The transitive set of variable names a variable's value is built from:
// PKG_VERSION:=$(GO_VERSION_MAJOR_MINOR).$(GO_VERSION_PATCH) contributes all
// three names. Used to decide whether a diff that never assigns PKG_VERSION
// itself still changed it through one of its helpers.
export function collectResolutionVarNames(content, varName, out = new Set()) {
  if (!content || out.has(varName)) return out;
  out.add(varName);
  const rawValue = parseMakefileVar(content, varName);
  if (rawValue === null) return out;
  const varRegex = /\$\(([A-Za-z0-9_-]+)\)|\$\{([A-Za-z0-9_-]+)\}/g;
  let match;
  while ((match = varRegex.exec(rawValue)) !== null) {
    collectResolutionVarNames(content, (match[1] || match[2]).trim(), out);
  }
  return out;
}

// Each branch of the walk below carries its own `seen`, so `seen` only breaks a
// cycle down one path: a doubling chain (V0:=$(V1)$(V1), V1:=$(V2)$(V2), ...)
// expands both siblings in full, which costs 2^n calls and builds a
// 2^n-character value - a 400-byte Makefile spends seconds here. One budget
// shared by the whole resolution bounds both how many expansions it may do and
// how long the value they build may grow; a real PKG_VERSION or PKG_RELEASE
// needs a handful of expansions and a value of a few characters.
const MAKEFILE_VAR_EXPANSIONS = 500;
const MAKEFILE_VAR_VALUE_CHARS = 8192;

export function resolveMakefileVar(content, varName, seen = new Set(), budget = null) {
  if (!content || !varName) return null;
  if (seen.has(varName)) {
    return '';
  }
  const limits = budget || { expansions: MAKEFILE_VAR_EXPANSIONS, chars: MAKEFILE_VAR_VALUE_CHARS, raw: new Map() };
  if (limits.expansions <= 0 || limits.chars <= 0) {
    return '';
  }
  limits.expansions--;

  const rawValue = parseMakefileVar(content, varName, limits.raw);
  if (rawValue === null) {
    return null;
  }

  // `seen` is the names between the first resolution and this one, which is
  // what breaks a cycle. The walk is depth first, so adding this name before
  // its references and removing it after leaves every one of them the same
  // view a copy of the set did, without copying it once per expansion.
  seen.add(varName);

  // Find and replace variable references like $(VAR) or ${VAR}
  const varRegex = /\$\(([A-Za-z0-9_-]+)\)|\$\{([A-Za-z0-9_-]+)\}/g;
  const value = rawValue.replace(varRegex, (match, p1, p2) => {
    const refVarName = (p1 || p2).trim();
    const resolved = resolveMakefileVar(content, refVarName, seen, limits);
    return resolved !== null ? resolved : '';
  });
  seen.delete(varName);
  limits.chars -= value.length;
  return value;
}

// Reading a name out of a text is a pure function of the two, so the raw
// assignments a resolution reads belong to the text and not to that one
// resolution: a text whose names lead into the same deep chain re-read it
// once per name otherwise. Each top-level resolution keeps its own expansion
// budget - sharing that would let one name spend another's - so what the
// resolver shares changes the cost and never the answer. A top-level name
// resolves to the same value every time, so that too is remembered.
function makefileVarResolver(content) {
  const raw = new Map();
  const values = new Map();
  return (varName) => {
    let value = values.get(varName);
    if (value === undefined) {
      value = resolveMakefileVar(content, varName, new Set(), {
        expansions: MAKEFILE_VAR_EXPANSIONS,
        chars: MAKEFILE_VAR_VALUE_CHARS,
        raw,
      });
      values.set(varName, value);
    }
    return value;
  };
}

const C_LIKE_FILE = /\.(?:[ch]|cc|cpp|cxx|hpp|hh|m?js|ts|uc|css|go|rs|java|dtsi?|dtso)$/;
const DASH_COMMENT_FILE = /\.(?:lua|sql)$/;

// Whether a changed line is only a comment, in the syntax of its own file.
// `--disable-ssl` in a Makefile, `#define` in C and `*)` in a shell script are
// code. So are a shebang and `# CONFIG_FOO is not set`, although they look
// like comments.
function isCommentLine(filePath, line) {
  const text = line.trim();
  if (C_LIKE_FILE.test(filePath)) {
    if (text.startsWith('//')) return true;
    const end = text.indexOf('*/');
    if (end !== -1 && end !== text.length - 2) return false;
    return text.startsWith('/*') || /^\*(?:\s|\/|$)/.test(text) || (end !== -1 && !text.includes('/*'));
  }
  if (DASH_COMMENT_FILE.test(filePath)) return text.startsWith('--');
  return /^#(?!!| CONFIG_\w+ is not set)/.test(text);
}

// A README next to the Makefile or straight in files/ is for readers of the
// feed. One any deeper can be part of what the package installs.
const FEED_README = /^(?!.*\/(?:files\/.+|src|root)\/).*\/README(?:\.(?:md|txt|rst))?$/;

function isFileChangeMinor(filePath, added, deleted) {
  if (FEED_README.test(filePath)) return true;

  // Helper to check if a line is a minor Makefile variable definition
  const isMinorVar = (l) => {
    const trimmed = l.trim();
    return /^(PKG_MAINTAINER|PKG_SOURCE_URL|PKG_HASH)\s*(?::=|=)/.test(trimmed);
  };

  const isMakefile = filePath.endsWith('/Makefile');

  // Filter out comments, minor vars, and pure whitespace
  const remainingAdded = added.filter(l => {
    if (l.trim() === '') return false;
    if (isCommentLine(filePath, l)) return false;
    if (isMakefile && isMinorVar(l)) return false;
    return true;
  });

  const remainingDeleted = deleted.filter(l => {
    if (l.trim() === '') return false;
    if (isCommentLine(filePath, l)) return false;
    if (isMakefile && isMinorVar(l)) return false;
    return true;
  });

  // If nothing is left, then all changes are comments, minor variables, or blank lines!
  if (remainingAdded.length === 0 && remainingDeleted.length === 0) {
    return true;
  }

  // Now check if the remaining changes are just whitespace/formatting edits of the same lines.
  // We strip all whitespace characters and see if the resulting lines match.
  const stripWs = (l) => l.replace(/\s+/g, '');
  const strippedAdded = remainingAdded.map(stripWs).sort();
  const strippedDeleted = remainingDeleted.map(stripWs).sort();

  if (strippedAdded.length !== strippedDeleted.length) {
    return false;
  }

  for (let i = 0; i < strippedAdded.length; i++) {
    if (strippedAdded[i] !== strippedDeleted[i]) {
      return false;
    }
  }

  return true;
}

// Many Makefiles define a repeatable per-item template (e.g. optional Prometheus
// exporter collectors, kmod sub-packages, LuCI theme variants) that is invoked via
// `$(eval $(call SomeMacro,name,...))` once per item, several times over. Adding one
// more invocation of an already-established template - without touching any existing
// invocation or other already-shipped file - only introduces a brand-new sub-package
// that has never been released before, so there is nothing installed for existing
// users to be out of sync with. This mirrors the exemption already granted to
// brand-new packages (see the `isNew` branch above), just scoped to one new
// sub-package inside an existing Makefile instead of a whole new package directory.
function isNewSubPackageMakefileAddition(added, deleted, headMakefileContent) {
  const isBlankOrComment = (l) => {
    const trimmed = l.trim();
    return trimmed === '' || trimmed.startsWith('#');
  };

  const meaningfulDeleted = deleted.filter(l => !isBlankOrComment(l));
  if (meaningfulDeleted.length > 0) {
    // Existing directives were touched or removed - not a pure addition.
    return false;
  }

  const meaningfulAdded = added.filter(l => !isBlankOrComment(l));
  if (meaningfulAdded.length === 0) {
    return false;
  }

  const callRegex = /\$\(eval\s+\$\(call\s+([A-Za-z0-9_]+)\s*,/;
  const macroNames = new Set();
  for (const line of meaningfulAdded) {
    const match = line.match(callRegex);
    if (!match) {
      // Some added line isn't a template macro invocation, e.g. it tweaks
      // shared build logic that affects already-shipped sub-packages too.
      return false;
    }
    macroNames.add(match[1]);
  }

  for (const macroName of macroNames) {
    const escaped = macroName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const occurrences = (headMakefileContent.match(new RegExp(`\\$\\(eval\\s+\\$\\(call\\s+${escaped}\\s*,`, 'g')) || []).length;
    if (occurrences < 2) {
      // The macro is only invoked once - it's the package's primary/sole
      // definition, not an established repeatable per-item template.
      return false;
    }
  }

  return true;
}

// One package per error keeps the backport filter able to drop a single one;
// they are folded into a single list at render time (see groupReleaseErrors).
export const MISSING_BUMP_ERROR = /^Package `([^`]+)` content changed without a PKG_RELEASE or version bump/;
export const MISSING_BUMP_SUMMARY = 'Content changed in these packages, but without a `PKG_RELEASE` or version bump:';
export const MISSING_BUMP_ACTION = 'Increment `PKG_RELEASE` by 1 (or bump `PKG_VERSION`/`PKG_SOURCE_DATE` and reset `PKG_RELEASE` to 1) so users receive the update.';
const MINOR_CHANGE_ADVICE = '**Do not increment release for minor changes.** Cosmetic edits (e.g., typos in comments, copyright updates, formatting/whitespace), updating the README, changing the package maintainer (`PKG_MAINTAINER`), or updating source download info (`PKG_SOURCE_URL` / `PKG_HASH`) do not require incrementing `PKG_RELEASE`.';

// Splits the audit's errors into the packages that are missing a bump — one
// finding stated once, however many packages it names — and everything else.
export function groupReleaseErrors(errors) {
  const packages = [];
  const others = [];
  for (const err of errors) {
    const match = err.match(MISSING_BUMP_ERROR);
    if (match) packages.push(match[1]);
    else others.push(err);
  }
  return { packages, others };
}

function extractMakefileVarFromDiff(diff, varName) {
  if (!diff || !diff.added) return null;
  const regex = new RegExp(`^\\s*${varName}\\s*(?::=|=)\\s*([^#\\r\\n]+)`);
  for (let i = diff.added.length - 1; i >= 0; i--) {
    const line = diff.added[i];
    const match = line.match(regex);
    if (match) {
      return match[1].replace(/["']/g, '').trim();
    }
  }
  return null;
}

function diffTouchesVar(diff, varNames) {
  if (!diff) return false;
  for (const line of [...(diff.added || []), ...(diff.deleted || [])]) {
    const assign = line.match(/^\s*([A-Za-z0-9_-]+)\s*(?::=|\+=|\?=|=)/);
    if (assign && varNames.has(assign[1])) return true;
  }
  return false;
}

const isStrictInt = (v) => typeof v === 'string' && /^\d+$/.test(v.trim());

// The scripts the packages CI runs, which no build installs.
const CI_ONLY_SCRIPTS = new Set(['test.sh', 'test-version.sh', 'pre-test.sh']);

export async function validatePkgReleaseBumps(commitDetails, CONFIG, fetchFileContentAtHead, fetchFileContentAtBase) {
  const errors = [];
  // The gaps that stopped the audit, apart from whatever it found; see
  // validateMakefileContext. Findings are errors here, which the report
  // downgrades to warnings where a repository asked it to. `notes` below is
  // advice about the rule, not about this run.
  const notices = [];
  const successes = [];

  if (CONFIG.check_pkg_release === false || CONFIG.check_pkg_release === 'disabled') {
    return { errors, notices, successes, notes: [] };
  }

  // 1. Collect all modified package roots and file changes.
  // Every map below is keyed by a repository path, which comes from the patch
  // and is therefore attacker-chosen: on a plain object a file named
  // `constructor` or `__proto__` reads back as something inherited rather than
  // as absent, so the audit either skipped its own bookkeeping or crashed on a
  // value that is not a string.
  const pkgRootCache = Object.create(null);

  const addedFiles = new Set();
  const deletedFiles = new Set();
  // Paths an earlier commit of the series deleted and a later one added again.
  // Folding those into addedFiles alone makes the final diff look like a fresh
  // package, which it need not be - the base branch may well have the file and
  // the series only replaced it. The patch cannot settle that, so the audit
  // asks the base, instead of either assuming a new package or going back to
  // skipping the path outright.
  const readdedFiles = new Set();
  const modifiedFiles = new Set();
  const fileChanges = Object.create(null); // filePath -> { added: [], deleted: [] }
  const candidateFiles = [];

  // A revert puts PKG_VERSION and PKG_RELEASE back to the values that preceded
  // the reverted commit, so the version moves backwards and PKG_RELEASE is
  // whatever it was before instead of 1. Record which commits touched a file so
  // packages changed by reverts alone can skip the bump requirements. The
  // PR-wide patch fallback carries no per-commit message and therefore never
  // qualifies, keeping the audit strict when the origin of a change is unknown.
  const nonRevertedFiles = new Set();

  let effectiveCommitDetails = commitDetails;
  if (Array.isArray(commitDetails) && commitDetails.length === 1 && commitDetails[0]?.commitPatch) {
    const splitResult = splitMboxPatch(commitDetails[0].commitPatch);
    if (splitResult === false) {
      return {
        errors: [],
        successes: [],
        notices: ["Could not safely verify commit boundaries in PR-wide patch series"],
        notes: [],
        incomplete: true
      };
    }
    if (splitResult) {
      effectiveCommitDetails = splitResult;
    }
  }

  for (const item of effectiveCommitDetails) {
    const isRevertCommit = CONFIG.allow_revert !== false &&
      parseRevertCommit(item.fullCommit?.commit?.message || '') !== null;

    if (item.commitPatch) {
      const states = parseDiffFileStates(item.commitPatch);
      states.addedFiles.forEach(f => {
        if (deletedFiles.has(f)) readdedFiles.add(f);
        addedFiles.add(f);
        deletedFiles.delete(f);
      });
      states.deletedFiles.forEach(f => {
        deletedFiles.add(f);
        addedFiles.delete(f);
        readdedFiles.delete(f);
      });

      // Changes per file in this commit patch
      for (const [file, change] of Object.entries(collectFileLineChanges(item.commitPatch))) {
        if (!fileChanges[file]) {
          fileChanges[file] = { added: [], deleted: [] };
        }
        for (const line of change.added) fileChanges[file].added.push(line);
        for (const line of change.deleted) fileChanges[file].deleted.push(line);
      }
    }

    const files = getChangedFilesFromPatch(item.commitPatch);
    for (const file of files) {
      modifiedFiles.add(file);
      if (!isRevertCommit) nonRevertedFiles.add(file);
      if (isHiddenOrSpecial(file)) continue;

      const filename = file.split('/').pop();
      if (CI_ONLY_SCRIPTS.has(filename)) {
        continue;
      }

      candidateFiles.push(file);
    }
  }

  // Resolve every candidate file's package root together instead of one
  // sequential findPkgRoot call at a time, so a batching loader upstream
  // (see fetchFileContentCached in index.js) can combine the underlying
  // Makefile probes into far fewer GraphQL requests. The >15-package cap
  // below is checked against the full, precomputed set rather than bailing
  // out mid-scan, so the reported count is now always the true total.
  const fastRoots = candidateFiles.map(file => pkgRootCache[file] !== undefined ? pkgRootCache[file] : getFastPkgRoot(file));
  let resolvedRoots;
  if (fastRoots.every(r => r !== undefined)) {
    resolvedRoots = fastRoots;
  } else {
    resolvedRoots = await Promise.all(candidateFiles.map((file, i) =>
      fastRoots[i] !== undefined ? fastRoots[i] : findPkgRoot(file, fetchFileContentAtHead, pkgRootCache)
    ));
  }
  const pkgRoots = new Set();
  for (const pkgRoot of resolvedRoots) {
    if (pkgRoot) pkgRoots.add(pkgRoot);
  }

  if (pkgRoots.size > 15) {
    notices.push(`Package release bump audit skipped: PR modifies ${pkgRoots.size} packages. Batch updates of >15 packages are not automatically audited to prevent hitting API rate/subrequest limits.`);
    return { errors, notices, successes, notes: [], incomplete: true };
  }

  // 2. Process each package root — each root's Makefile-diff analysis runs
  // in its own async function returning { errors, successes } instead of
  // pushing into shared arrays directly, so every root can be processed via
  // Promise.all below. This lets multiple roots' head/base Makefile fetches
  // land in the same microtask tick, which a batching loader upstream (see
  // fetchFileContentCached in index.js) can combine into far fewer GraphQL
  // requests than one pair of HTTP calls per package.
  async function processPkgRoot(pkgRoot) {
    const empty = { errors: [], successes: [] };
    const makefilePath = `${pkgRoot}/Makefile`;

    // `tools/` and `toolchain/` hold host-side build helpers that are never
    // shipped to users; their rebuilds are driven by Makefile-hash stamps, so
    // most of them (51 of 73 tools/, 7 of 9 toolchain/ as of 2026) never
    // define PKG_RELEASE at all. Only enforce the release conventions there
    // when the tool itself has adopted PKG_RELEASE (e.g. tools/squashfs4).
    const isHostToolRoot = pkgRoot.startsWith('tools/') || pkgRoot.startsWith('toolchain/');

    // A package on a helper that never uses PKG_RELEASE is not asked for one.
    // Nor demand one where there is nothing at all to bump. A Makefile with no
    // PKG_RELEASE and no version anyone could move cannot carry a release:
    // package/kernel/linux is the kernel itself (PKG_NAME, PKG_FLAGS and
    // nothing else), and package/kernel/bpf-headers takes its PKG_VERSION from
    // the kernel's. A computed value counts as unmovable for the same reason -
    // it follows whatever it is derived from. A package that still has a
    // literal PKG_SOURCE_VERSION or PKG_SOURCE_DATE, like package/kernel/nat46,
    // has something to bump and is asked for it as before.
    const BUMPABLE_VARS = ['PKG_VERSION', 'PKG_SOURCE_VERSION', 'PKG_SOURCE_DATE'];
    const hasNothingToBump = (content) => BUMPABLE_VARS.every(name => {
      const raw = parseMakefileVar(content, name);
      return raw === null || raw.includes('$');
    });

    const isReleaseExemptMakefile = (content, release) =>
      release === null && !!content &&
      (includedPackageHelpers(content).some(helper => helper.exemptFromRelease) || hasNothingToBump(content));

    // `PKG_RELEASE:=$(AUTORELEASE)` leaves the number to the buildsystem,
    // which is the supported way to carry none: there is nothing for a
    // contributor to reset on a version bump, and nothing to bump on a plain
    // change. resolveMakefileVar expands it to '' rather than to null, so the
    // exemption above cannot see it - only the raw assignment can. Returns the
    // assignment, so the report can quote what the Makefile says.
    const derivedRelease = (content) => {
      const raw = parseMakefileVar(content, 'PKG_RELEASE');
      return raw !== null && raw.includes('$') ? raw : null;
    };

    if (deletedFiles.has(makefilePath)) {
      // Package was deleted/dropped, skip checks
      return empty;
    }

    // Only revert commits touched this package, so its PKG_VERSION and
    // PKG_RELEASE are back at the values that preceded the reverted commit.
    const pkgFiles = [...modifiedFiles].filter(file => file === pkgRoot || file.startsWith(pkgRoot + '/'));
    const isRevertOnly = pkgFiles.length > 0 && pkgFiles.every(file => !nonRevertedFiles.has(file));

    // OPTIMIZATION: If the Makefile itself was not modified in the PR,
    // then the version and release cannot have changed (bumped = false).
    // We can skip fetching the Makefile contents entirely!
    let bumped = false;
    let versionChanged = false;
    let headRelease = null;
    let baseRelease = null;
    let headVersion = null;
    let baseVersion = null;
    let headSourceVer = null;
    let baseSourceVer = null;
    let headSourceDate = null;
    let baseSourceDate = null;
    let headMakefileContent = null;
    let baseMakefileContent = null;
    let isReleaseExempt = false;

    if (modifiedFiles.has(makefilePath)) {
      // A Makefile the series deletes and then adds again is only a new
      // package when the base branch really does not have it, so the base
      // content is fetched and decides; everything else keeps the state the
      // final diff reports.
      const isReadded = readdedFiles.has(makefilePath);
      const addsMakefile = addedFiles.has(makefilePath);
      // Ask for both versions at once: the loader behind these callbacks
      // (fetchFileContentCached in index.js) batches lookups that are in
      // flight together into one request instead of one round trip each.
      const [headContent, baseContent] = await Promise.all([
        fetchFileContentAtHead(makefilePath),
        addsMakefile && !isReadded ? Promise.resolve(null) : fetchFileContentAtBase(makefilePath)
      ]);
      const isNew = addsMakefile && (!isReadded || baseContent === null);
      headMakefileContent = headContent;
      baseMakefileContent = baseContent;
      if (headContent === null) {
        // Package was deleted/dropped, skip checks
        return empty;
      }

      headRelease = resolveMakefileVar(headContent, 'PKG_RELEASE');
      isReleaseExempt = isReleaseExemptMakefile(headContent, headRelease);

      if (isNew) {
        if (isRevertOnly) {
          // Reverting the removal of a package restores it with the PKG_RELEASE
          // it was dropped with; it is not a new package starting from scratch.
          return { errors: [], successes: [`✅ Package \`${pkgRoot}\` is restored by a revert with its previous PKG_RELEASE ('${headRelease || 'not defined'}')`] };
        }
        if (isHostToolRoot && headRelease === null) {
          return { errors: [], successes: [`✅ New package \`${pkgRoot}\` is a host-side build tool without PKG_RELEASE, which tools/ and toolchain/ packages are not required to define`] };
        }
        if (isReleaseExempt) {
          return { errors: [], successes: [`✅ New package \`${pkgRoot}\` has no PKG_RELEASE to initialize: it builds on a shared helper that does not use one, or defines no version anyone could bump`] };
        }
        if (headRelease !== '1') {
          return { errors: [`New package \`${pkgRoot}\` must start with PKG_RELEASE set to 1 (currently: '${headRelease || 'not defined'}')`], successes: [] };
        }
        return { errors: [], successes: [`✅ New package \`${pkgRoot}\` correctly initializes PKG_RELEASE to 1`] };
      }

      // Existing package modified
      baseVersion = resolveMakefileVar(baseContent, 'PKG_VERSION');
      headVersion = resolveMakefileVar(headContent, 'PKG_VERSION');

      baseRelease = resolveMakefileVar(baseContent, 'PKG_RELEASE');

      baseSourceVer = resolveMakefileVar(baseContent, 'PKG_SOURCE_VERSION');
      headSourceVer = resolveMakefileVar(headContent, 'PKG_SOURCE_VERSION');

      baseSourceDate = resolveMakefileVar(baseContent, 'PKG_SOURCE_DATE');
      headSourceDate = resolveMakefileVar(headContent, 'PKG_SOURCE_DATE');

      // The PR's own diff is the authority on what this pull request changed;
      // the base/head contents only supply the values. GitHub freezes
      // pull_request.base.sha at the moment the PR is opened, so on a branch
      // created before an in-main version bump the two Makefiles differ in
      // PKG_SOURCE_VERSION even though the PR never touched it - and the
      // content comparison alone then reports main's own bump, backwards, as
      // if this PR had made it and forgot to reset PKG_RELEASE. A variable
      // counts as touched when the diff assigns it or any variable its value
      // is resolved through (PKG_VERSION built from GO_VERSION_PATCH, ...).
      const makefileDiff = fileChanges[makefilePath];
      const diffTouches = (varName) => {
        if (!makefileDiff) return false;
        const names = collectResolutionVarNames(headContent, varName);
        collectResolutionVarNames(baseContent, varName, names);
        for (const line of [...makefileDiff.added, ...makefileDiff.deleted]) {
          const assign = line.match(/^\s*([A-Za-z0-9_-]+)\s*(?::=|\+=|\?=|=)/);
          if (assign && names.has(assign[1])) return true;
        }
        return false;
      };

      versionChanged = ((baseVersion !== headVersion) && diffTouches('PKG_VERSION')) ||
        ((baseSourceVer !== headSourceVer) && diffTouches('PKG_SOURCE_VERSION')) ||
        ((baseSourceDate !== headSourceDate) && diffTouches('PKG_SOURCE_DATE'));
      const releaseChanged = (baseRelease !== headRelease) && diffTouches('PKG_RELEASE');
      bumped = versionChanged || releaseChanged;
    }

    if (!bumped) {
      // Check if package changes are minor
      let packageHasOnlyMinorChanges = true;
      let packageModifiedFilesCount = 0;
      let hasDisqualifyingChange = false;
      let hasQualifyingSubPackageMakefileEdit = false;
      let hasNewFileAdded = false;

      for (const file in fileChanges) {
        if (file === pkgRoot || file.startsWith(pkgRoot + '/')) {
          const filename = file.split('/').pop();
          if (CI_ONLY_SCRIPTS.has(filename)) {
            continue;
          }

          packageModifiedFilesCount++;
          const changes = fileChanges[file];

          if (deletedFiles.has(file)) {
            // Removing an already-shipped file changes what's installed.
            packageHasOnlyMinorChanges = false;
            hasDisqualifyingChange = true;
            break;
          }

          if (addedFiles.has(file)) {
            packageHasOnlyMinorChanges = false;
            hasNewFileAdded = true;
            continue;
          }

          if (isFileChangeMinor(file, changes.added, changes.deleted)) {
            continue;
          }

          if (file === makefilePath && isNewSubPackageMakefileAddition(changes.added, changes.deleted, headMakefileContent)) {
            packageHasOnlyMinorChanges = false;
            hasQualifyingSubPackageMakefileEdit = true;
            continue;
          }

          packageHasOnlyMinorChanges = false;
          hasDisqualifyingChange = true;
          break;
        }
      }

      if (packageModifiedFilesCount === 0) {
        packageHasOnlyMinorChanges = false;
        hasDisqualifyingChange = true;
      }

      // A new sub-package registered via an already-established per-item template
      // (see isNewSubPackageMakefileAddition) has no prior release for existing
      // users to be out of sync with, as long as nothing else already shipped changed.
      const isNewSubPackageAddition = !hasDisqualifyingChange && hasQualifyingSubPackageMakefileEdit && hasNewFileAdded;

      if (packageHasOnlyMinorChanges) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` content changed with only minor/cosmetic updates, no PKG_RELEASE bump required`] };
      }
      // A patch-only change leaves the Makefile untouched, so it was never
      // fetched above; fetch it now to learn whether the package follows the
      // PKG_RELEASE convention at all - host tools by their location, u-boot/
      // trusted-firmware/LuCI builds by the shared helper they include.
      // Common for LuCI packages, whose changes usually live under htdocs/
      // or root/.
      if (headMakefileContent === null) {
        headMakefileContent = await fetchFileContentAtHead(makefilePath);
        if (headMakefileContent === null) {
          return empty;
        }
        headRelease = resolveMakefileVar(headMakefileContent, 'PKG_RELEASE');
        isReleaseExempt = isReleaseExemptMakefile(headMakefileContent, headRelease);
      }
      if (isHostToolRoot && headRelease === null) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` is a host-side build tool that doesn't follow the PKG_RELEASE convention (no PKG_RELEASE defined), skipping release bump requirement`] };
      }
      if (isReleaseExempt) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` has no PKG_RELEASE and no version to bump (a shared build helper provides it, or the version follows the kernel), skipping release bump requirement`] };
      }
      const derivedOnChange = derivedRelease(headMakefileContent);
      if (derivedOnChange) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` derives PKG_RELEASE from the build system ('${derivedOnChange}'), so there is nothing to bump`] };
      }
      if (isNewSubPackageAddition) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` only registers a new sub-package via an existing template (e.g. an optional collector/module/kmod) without modifying already-shipped files, no PKG_RELEASE bump required`] };
      }
      // A package changed without touching its Makefile never had it fetched
      // above (the optimization at the top), so read it now: whether the
      // package follows the PKG_RELEASE convention at all decides between the
      // exemption and the missing-bump finding. Common for LuCI packages,
      // whose changes usually live under htdocs/ or root/.
      if (headMakefileContent === null) {
        headMakefileContent = await fetchFileContentAtHead(makefilePath);
        if (headMakefileContent === null) {
          return empty;
        }
        headRelease = resolveMakefileVar(headMakefileContent, 'PKG_RELEASE');
        isReleaseExempt = isReleaseExemptMakefile(headMakefileContent, headRelease);
      }
      if (isReleaseExempt) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` has no PKG_RELEASE and no version to bump (a shared build helper provides it, or the version follows the kernel), skipping release bump requirement`] };
      }
      return {
        errors: [`Package \`${pkgRoot}\` content changed without a PKG_RELEASE or version bump.`],
        successes: []
      };
    }

    // A revert takes the package back to a state that was already released, so
    // its version legitimately moves backwards and PKG_RELEASE keeps the value
    // it had before the reverted commit. Requiring a reset to 1 here would ask
    // for a version bump that a revert must not make.
    if (isRevertOnly) {
      const restoredVersion = headVersion || headSourceVer || headSourceDate;
      const restoredState = restoredVersion
        ? `PKG_VERSION '${restoredVersion}' with PKG_RELEASE '${headRelease || 'not defined'}'`
        : `PKG_RELEASE '${headRelease || 'not defined'}'`;
      return { errors: [], successes: [`✅ Package \`${pkgRoot}\` is reverted to ${restoredState}, matching its state before the reverted commit`] };
    }

    let versionResetTo1InSeries = false;
    if (effectiveCommitDetails && effectiveCommitDetails.length > 1 && versionChanged) {
      let simRelease = baseRelease;
      let simVersionReset = false;
      let releaseBumpedAfterResetInSeries = false;

      const versionVarNames = collectResolutionVarNames(headMakefileContent || '', 'PKG_VERSION');
      collectResolutionVarNames(baseMakefileContent || '', 'PKG_VERSION', versionVarNames);
      const trackingVarNames = new Set([...versionVarNames, 'PKG_SOURCE_VERSION', 'PKG_SOURCE_DATE']);

      for (const item of effectiveCommitDetails) {
        if (!item || !item.commitPatch) continue;
        const commitFileChanges = collectFileLineChanges(item.commitPatch);
        const commitDiff = commitFileChanges ? commitFileChanges[makefilePath] : null;
        if (!commitDiff) continue;

        const touchesVersion = diffTouchesVar(commitDiff, trackingVarNames);
        const addedRel = extractMakefileVarFromDiff(commitDiff, 'PKG_RELEASE');

        if (touchesVersion) {
          if (addedRel !== null) {
            simRelease = addedRel;
          }
          if (simRelease === '1') {
            simVersionReset = true;
          } else {
            simVersionReset = false;
          }
        } else if (addedRel !== null) {
          if (simVersionReset && isStrictInt(simRelease) && isStrictInt(addedRel)) {
            const prevNum = parseInt(simRelease.trim(), 10);
            const nextNum = parseInt(addedRel.trim(), 10);
            if (nextNum > prevNum) {
              releaseBumpedAfterResetInSeries = true;
            }
          }
          simRelease = addedRel;
        }
      }

      if (simVersionReset && releaseBumpedAfterResetInSeries && simRelease === headRelease) {
        versionResetTo1InSeries = true;
      }
    }

    if (versionChanged) {
      // Deliberately keyed on head alone, not base: dropping PKG_RELEASE
      // together with a version update is accepted OpenWrt practice for host
      // tools (upstream cbf8c76d0a "tools/meson: update to 1.2.1",
      // c2d4abc380 "tools/libressl: bump to 3.7.1", 6988fe3d98 "tools/llvm:
      // update to 18.1.7") and equivalent to resetting it to 1.
      if (isHostToolRoot && headRelease === null) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}'; host-side build tools without PKG_RELEASE don't require a reset to 1`] };
      }
      // The build does without a PKG_RELEASE, so a package that never had one
      // has nothing to reset.
      if (headRelease === null && baseRelease === null) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}'; it never had a PKG_RELEASE, so there is nothing to reset`] };
      }
      if (isReleaseExempt) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}'; packages on a shared helper without PKG_RELEASE don't require a reset to 1`] };
      }
      const derivedOnBump = derivedRelease(headMakefileContent);
      if (derivedOnBump) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}' and derives PKG_RELEASE from the build system ('${derivedOnBump}'), so there is nothing to reset`] };
      }
      if (headRelease !== '1') {
        if (versionResetTo1InSeries && isStrictInt(headRelease)) {
          return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}' (reset to 1 and subsequently bumped to '${headRelease}' in commit series)`] };
        }
        return { errors: [`Package \`${pkgRoot}\` version updated from '${baseVersion || baseSourceVer || baseSourceDate}' to '${headVersion || headSourceVer || headSourceDate}', but PKG_RELEASE was not reset to 1 (currently: '${headRelease || 'not defined'}')`], successes: [] };
      }
      return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version updated to '${headVersion || headSourceVer || headSourceDate}' and PKG_RELEASE correctly reset to 1`] };
    }

    const isNumericBase = isStrictInt(baseRelease);
    const isNumericHead = isStrictInt(headRelease);

    if (!isNumericHead) {
      // Not every PKG_RELEASE that fails to read as an integer is malformed,
      // and the escapes the version path takes above apply here just the same:
      // host tools and packages on a shared helper (luci.mk, u-boot.mk) may
      // define none at all, so a LuCI package dropping the line reported the
      // literal 'value null is not a valid integer'. `$(AUTORELEASE)` is the
      // supported way to leave the number to the buildsystem, and it resolves
      // to '' rather than to null, so the exemption above cannot see it -
      // judge the raw assignment, as hasNothingToBump does.
      if (isHostToolRoot && headRelease === null) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` is a host-side build tool without PKG_RELEASE, which tools/ and toolchain/ packages are not required to define`] };
      }
      if (isReleaseExempt) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` has no PKG_RELEASE of its own: it builds on a shared helper that does not use one, or defines no version anyone could bump`] };
      }
      const rawHeadRelease = derivedRelease(headMakefileContent);
      if (rawHeadRelease !== null) {
        return { errors: [], successes: [`✅ Package \`${pkgRoot}\` derives PKG_RELEASE from the build system ('${rawHeadRelease}'), so there is no integer to check`] };
      }
      return {
        errors: [`Package \`${pkgRoot}\` PKG_RELEASE value '${headRelease || 'not defined'}' is not a valid integer.`],
        successes: []
      };
    }
    if (!isNumericBase) {
      return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version unchanged, but PKG_RELEASE updated to '${headRelease}'`] };
    }

    const baseRelNum = parseInt(baseRelease.trim(), 10);
    const headRelNum = parseInt(headRelease.trim(), 10);

    if (headRelNum < baseRelNum) {
      return {
        errors: [`Package \`${pkgRoot}\` PKG_RELEASE was decreased from '${baseRelease}' to '${headRelease}' without a version update.`],
        successes: []
      };
    }
    if (headRelNum === baseRelNum) {
      return {
        errors: [`Package \`${pkgRoot}\` content changed without a PKG_RELEASE or version bump.`],
        successes: []
      };
    }

    return { errors: [], successes: [`✅ Package \`${pkgRoot}\` version unchanged, but PKG_RELEASE bumped from '${baseRelease}' to '${headRelease}'`] };
  }

  const pkgResults = await Promise.all([...pkgRoots].map(processPkgRoot));
  for (const result of pkgResults) {
    errors.push(...result.errors);
    successes.push(...result.successes);
  }

  // The advice on when a bump is *not* needed is about the rule, not about any
  // one package: a PR touching twelve Makefiles used to repeat it twelve times.
  const notes = errors.some(e => MISSING_BUMP_ERROR.test(e)) ? [MINOR_CHANGE_ADVICE] : [];

  return { errors, notices, successes, notes };
}

// PKG_HASH (or PKG_MIRROR_HASH for repository checkouts) pins the exact
// source archive a package is built from; PKG_VERSION / PKG_SOURCE_VERSION /
// PKG_SOURCE_DATE name it. The pair has to move together: a version bump that
// keeps the old checksum makes every download fail verification.
//
// The severities follow what the build system itself does with a value
// (include/download.mk, scripts/download.pl): a checksum that is neither 64
// hex characters nor 'skip' makes download.pl abort, so that is an error; a
// 32-character MD5 only trips check_hash's "uses deprecated hash" warning;
// and 'skip' is explicitly honored, so it is reported as verification being
// switched off rather than as an invalid value.
export async function validatePkgHashes(commitDetails, CONFIG, fetchFileContentAtHead, fetchFileContentAtBase) {
  // `errors` are deterministic - the download step provably cannot use the
  // value - and stay errors at any severity. `findings` are the heuristic
  // half: the bot infers that the sources must have changed, which it cannot
  // prove, so they are warnings unless a repository opts into
  // `check_pkg_hash: "error"`. `warnings` is what the build system itself
  // only warns about.
  const errors = [];
  const warnings = [];
  const findings = [];
  // The gaps that stopped the audit, apart from whatever it found; see
  // validateMakefileContext.
  const notices = [];
  const successes = [];

  if (CONFIG.check_pkg_hash === false || CONFIG.check_pkg_hash === 'disabled') {
    return { errors, warnings, notices, findings, successes };
  }

  const addedFiles = new Set();
  const deletedFiles = new Set();
  // Deleted and then added again in the same series; see the release audit.
  const readdedFiles = new Set();
  const makefiles = new Set();
  // Per-Makefile added/deleted lines from the PR's own diff: like the release
  // audit, the bump comparison below must not trust a base/head content
  // difference alone, because pull_request.base.sha is frozen when the PR is
  // opened and drifts as the base branch moves.
  const makefileLineChanges = Object.create(null); // path -> { added: [], deleted: [] }

  let effectiveCommitDetails = commitDetails;
  if (Array.isArray(commitDetails) && commitDetails.length === 1 && commitDetails[0]?.commitPatch) {
    const splitResult = splitMboxPatch(commitDetails[0].commitPatch);
    if (splitResult === false) {
      return {
        errors: [],
        successes: [],
        warnings: [],
        notices: ["Could not safely verify commit boundaries in PR-wide patch series"],
        findings: [],
        incomplete: true
      };
    }
    if (splitResult) {
      effectiveCommitDetails = splitResult;
    }
  }

  for (const item of effectiveCommitDetails) {
    if (!item.commitPatch) continue;
    const states = parseDiffFileStates(item.commitPatch);
    states.addedFiles.forEach(f => {
      if (deletedFiles.has(f)) readdedFiles.add(f);
      addedFiles.add(f);
      deletedFiles.delete(f);
    });
    states.deletedFiles.forEach(f => {
      deletedFiles.add(f);
      addedFiles.delete(f);
      readdedFiles.delete(f);
    });
    for (const file of getChangedFilesFromPatch(item.commitPatch)) {
      if (file !== 'Makefile' && !file.endsWith('/Makefile')) continue;
      // A Makefile nested inside a package has no PKG_HASH to audit.
      if (isHiddenOrSpecial(file) || isNestedMakefile(file)) continue;
      makefiles.add(file);
    }

    for (const [file, change] of Object.entries(collectFileLineChanges(item.commitPatch))) {
      if (!makefiles.has(file)) continue;
      if (!makefileLineChanges[file]) makefileLineChanges[file] = { added: [], deleted: [] };
      for (const line of change.added) makefileLineChanges[file].added.push(line);
      for (const line of change.deleted) makefileLineChanges[file].deleted.push(line);
    }
  }

  const paths = [...makefiles].filter(f => !deletedFiles.has(f) || addedFiles.has(f));
  if (paths.length > 15) {
    notices.push(`Package hash audit skipped: PR modifies ${paths.length} Makefiles. Batch updates of >15 Makefiles are not automatically audited to prevent hitting API rate/subrequest limits.`);
    return { errors, warnings, notices, findings, successes, incomplete: true };
  }

  // The raw right-hand side, unresolved: a '$(...)' reference marks the value
  // as computed, which the format checks must leave alone. '+=' is accepted
  // alongside ':='/'=' so an appended definition is not read as absent.
  const rawVar = (content, name) => {
    if (!content) return null;
    const match = content.match(new RegExp(`^${name}[ \\t]*(?::=|\\+=|=)[ \\t]*([^\\s#][^#\\r\\n]*)`, 'm'));
    return match ? match[1].trim() : null;
  };

  async function processMakefile(path) {
    const out = { errors: [], warnings: [], findings: [], successes: [] };
    const headContent = await fetchFileContentAtHead(path);
    if (headContent === null) return out;

    const headHash = rawVar(headContent, 'PKG_HASH');
    const headMirror = rawVar(headContent, 'PKG_MIRROR_HASH');

    const checkFormat = (name, value) => {
      if (value === null || value.includes('$')) return true;
      // The build compares the literal `skip` exactly; `SKIP` reaches
      // download.pl unchanged and aborts there.
      if (value === 'skip') {
        out.warnings.push(`${name} in '${path}' is set to 'skip', which turns off checksum verification for this download. That is supported, but the source is then taken on trust — set the SHA256 of the archive unless the download genuinely cannot be pinned.`);
        return false;
      }
      if (/^[0-9a-fA-F]{32}$/.test(value)) {
        out.warnings.push(`${name} in '${path}' is an MD5 checksum ('${value}'), which the build system reports as a deprecated hash. Use the SHA256 of the source archive (64 hex characters) instead.`);
        return false;
      }
      if (!/^[0-9a-fA-F]{64}$/.test(value)) {
        out.errors.push(`- ${name} in '${path}' is not a usable checksum ('${value}'). The download step accepts a 64-character SHA256, a 32-character MD5 or the literal 'skip', and aborts on anything else.`);
        return false;
      }
      return true;
    };

    // A Makefile the series deletes and then adds again is only new when the
    // base branch really does not have it, so ask the base before judging it
    // as a package addition; see validatePkgReleaseBumps. A plain addition
    // still costs no base lookup.
    const baseContent = addedFiles.has(path) && !readdedFiles.has(path)
      ? null
      : await fetchFileContentAtBase(path);

    if (addedFiles.has(path) && baseContent === null) {
      // Only a plain archive download is judged here. A PKG_SOURCE_PROTO
      // checkout (git, svn, hg, ...) builds its own tarball, and the docs
      // name cases where that tarball is not reproducible and PKG_MIRROR_HASH
      // is deliberately left out - the bot cannot tell those apart.
      const usesVcs = rawVar(headContent, 'PKG_SOURCE_PROTO') !== null;
      if (!usesVcs && rawVar(headContent, 'PKG_SOURCE_URL') !== null && headHash === null && headMirror === null) {
        out.findings.push(`- New package Makefile '${path}' downloads from PKG_SOURCE_URL but defines no PKG_HASH. Add the SHA256 checksum of the source archive so the download is verified.`);
        return out;
      }
      let formatsOk = true;
      if (headHash !== null) formatsOk = checkFormat('PKG_HASH', headHash) && formatsOk;
      if (headMirror !== null) formatsOk = checkFormat('PKG_MIRROR_HASH', headMirror) && formatsOk;
      if (formatsOk && (headHash !== null || headMirror !== null)) {
        out.successes.push(`✅ New package Makefile '${path}' pins its source with a valid SHA256 checksum`);
      }
      return out;
    }

    if (baseContent === null) return out;

    const baseHash = rawVar(baseContent, 'PKG_HASH');
    const baseMirror = rawVar(baseContent, 'PKG_MIRROR_HASH');

    // A version comparison counts only when this PR's diff assigns the
    // variable - or one its value resolves through - so a difference caused
    // by a stale base.sha alone never claims the sources changed.
    const lineChanges = makefileLineChanges[path];
    const diffTouches = (varName) => {
      if (!lineChanges) return false;
      const names = collectResolutionVarNames(headContent, varName);
      collectResolutionVarNames(baseContent, varName, names);
      for (const line of [...lineChanges.added, ...lineChanges.deleted]) {
        const assign = line.match(/^\s*([A-Za-z0-9_-]+)\s*(?::=|\+=|\?=|=)/);
        if (assign && names.has(assign[1])) return true;
      }
      return false;
    };

    const versionChanged = ['PKG_VERSION', 'PKG_SOURCE_VERSION', 'PKG_SOURCE_DATE']
      .some(v => rawVar(baseContent, v) !== rawVar(headContent, v) && diffTouches(v));
    const hashChanged = (baseHash !== headHash && diffTouches('PKG_HASH')) ||
      (baseMirror !== headMirror && diffTouches('PKG_MIRROR_HASH'));

    if (versionChanged && !hashChanged && (baseHash !== null || baseMirror !== null)) {
      const varName = baseHash !== null ? 'PKG_HASH' : 'PKG_MIRROR_HASH';
      out.findings.push(`- Package Makefile '${path}' changes the version but keeps the old ${varName}. If the sources really did change, update it to the SHA256 of the new archive - otherwise every download fails verification.`);
      return out;
    }

    if (hashChanged) {
      // Dropping the only checksum is a change too, and not one to praise:
      // an archive download without one is taken on trust from then on.
      if (headHash === null && headMirror === null) {
        const usesVcs = rawVar(headContent, 'PKG_SOURCE_PROTO') !== null;
        if (!usesVcs && rawVar(headContent, 'PKG_SOURCE_URL') !== null) {
          out.findings.push(`- Package Makefile '${path}' drops its ${baseHash !== null ? 'PKG_HASH' : 'PKG_MIRROR_HASH'} while still downloading from PKG_SOURCE_URL, so the archive is no longer verified. Put back the SHA256 of the archive.`);
        }
        return out;
      }
      let formatsOk = true;
      if (headHash !== baseHash && headHash !== null && diffTouches('PKG_HASH')) formatsOk = checkFormat('PKG_HASH', headHash) && formatsOk;
      if (headMirror !== baseMirror && headMirror !== null && diffTouches('PKG_MIRROR_HASH')) formatsOk = checkFormat('PKG_MIRROR_HASH', headMirror) && formatsOk;
      if (formatsOk && versionChanged) {
        out.successes.push(`✅ Package Makefile '${path}' updates the source checksum together with the version`);
      }
    }
    return out;
  }

  // All head/base lookups fire together so the batching loader upstream (see
  // fetchFileContentCached in index.js) can merge them - and share them with
  // the release audit's fetches of the very same files - into one request.
  const results = await Promise.all(paths.map(processMakefile));
  for (const result of results) {
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    findings.push(...result.findings);
    successes.push(...result.successes);
  }

  return { errors, warnings, notices, findings, successes };
}

// PKG_SOURCE_DATE and PKG_SOURCE_VERSION pin a repository checkout. The
// package policies ask for the date as YYYY-MM-DD and for the revision
// identifier itself, but the build takes any string: include/download.mk only
// dots the date and rules.mk cuts the revision to eight characters. So nothing
// here breaks a build, every finding rides on check_pkg_source_pin, and only
// the lines a pull request writes are judged. PKG_RELEASE and the checksums
// stay with the two audits above.
const SOURCE_PIN_LINE_BUDGET = 6000;
// How much head-file text one audit may scan. A contributor's new Makefile can
// be megabytes, and every head scan costs about 4 ms per MB on the worst
// shapes; the largest real package Makefile is about 61 KB.
export const SOURCE_PIN_HEAD_CHARS = 256 * 1024;
// The names the audit reads share a prefix and differ in the character after
// it, so a line is compared against one name at most. Each comparison reads
// characters out of a slice of the whole patch, which is what dominates the
// cost of the scan.
const SOURCE_PIN_PREFIX = 'PKG_SOURCE_';
const SOURCE_PIN_NAME_BY_CHAR = new Map([
  [68 /* D */, { name: 'PKG_SOURCE_DATE', tail: 'DATE' }],
  [86 /* V */, { name: 'PKG_SOURCE_VERSION', tail: 'VERSION' }],
  [80 /* P */, { name: 'PKG_SOURCE_PROTO', tail: 'PROTO' }]
]);
// Compared whole and lowercased: a tag such as `release-0.1` or
// `lf-6.18.2-1.0.0` must never match by prefix.
const MOVING_REFS = new Set(['master', 'main', 'head', 'trunk', 'dev', 'devel', 'develop', 'development', 'next', 'stable', 'latest']);
const MOVING_REF_PREFIXES = ['refs/heads/', 'refs/remotes/', 'origin/'];
const EARLIEST_SOURCE_YEAR = 1991;
// Timezones and a pull request that waited a few days.
const FUTURE_SLACK_MS = 7 * 86400000;
const SOURCE_DATE_FORM = /^\d{4}-\d{2}-\d{2}$/;
// Bounded so a line padded with megabytes of blanks costs no more than any
// other: past 64 the next character is a blank, not an operator, and the line
// is not read as an assignment.
const SOURCE_PIN_MAX_BLANKS = 64;

// The PKG_SOURCE_* name a line starts with at column 0, where make reads an
// assignment, or null.
function sourcePinName(line) {
  if (line.charCodeAt(0) !== 80 /* P */ || !line.startsWith(SOURCE_PIN_PREFIX)) return null;
  const candidate = SOURCE_PIN_NAME_BY_CHAR.get(line.charCodeAt(SOURCE_PIN_PREFIX.length));
  return candidate !== undefined && line.startsWith(candidate.tail, SOURCE_PIN_PREFIX.length) ? candidate.name : null;
}

// The right-hand side of a column-0 assignment of `name`, unquoted and without
// its comment, or null.
function sourcePinAssignment(line, name) {
  if (line.charCodeAt(0) !== 80 /* P */ || !line.startsWith(name)) return null;
  return assignedValueAfter(line, name.length);
}

// The value assigned after a name that ends at `end`: `=`, `:=`, `::=`, `+=`
// or `?=`, after optional blanks. No backtracking regex: it runs on every
// added Makefile line, and `PKG_SOURCE_DATE_EPOCH = ...` must not read as the
// date.
function assignedValueAfter(line, end) {
  // `PKG_SOURCE_DATE_EPOCH`, `PKG_SOURCE_DATEX`: a longer name, not this one.
  const next = line.charCodeAt(end);
  if (next !== 32 && next !== 9 && next !== 61 && next !== 58 && next !== 43 && next !== 63) return null;
  let i = end;
  const blanksEnd = Math.min(line.length, end + SOURCE_PIN_MAX_BLANKS);
  while (i < blanksEnd && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
  const c = line.charCodeAt(i);
  if (c === 61) i += 1; // =
  else if ((c === 58 || c === 43 || c === 63) && line.charCodeAt(i + 1) === 61) i += 2; // := += ?=
  else if (c === 58 && line.charCodeAt(i + 1) === 58 && line.charCodeAt(i + 2) === 61) i += 3; // ::=
  else return null;
  const hash = line.indexOf('#', i);
  return line.slice(i, hash === -1 ? line.length : hash).replace(/["']/g, '').trim();
}

// Whether `content` assigns `name` anywhere, indented or under a condition
// included. It settles an absence, so any doubt counts as assigned.
function assignsAnywhere(content, name) {
  for (let at = content.indexOf(name); at !== -1; at = content.indexOf(name, at + 1)) {
    let i = at + name.length;
    while (content.charCodeAt(i) === 32 || content.charCodeAt(i) === 9) i++;
    const c = content.charCodeAt(i);
    if (c === 61 || ((c === 58 || c === 43 || c === 63) && (content.charCodeAt(i + 1) === 61 || content.charCodeAt(i + 1) === 58))) return true;
  }
  return false;
}

// Whether every include of `content` points into the build system itself. No
// include/*.mk assigns PKG_VERSION, but a feed helper such as luci.mk does.
function includesOnlyBuildSystem(content) {
  for (const raw of content.split('\n')) {
    const line = raw.trimStart();
    const keyword = line.startsWith('include') ? 7 : (line.startsWith('-include') || line.startsWith('sinclude')) ? 8 : 0;
    if (keyword === 0 || (line.charCodeAt(keyword) !== 32 && line.charCodeAt(keyword) !== 9)) continue;
    const hash = line.indexOf('#');
    for (const target of line.slice(keyword, hash === -1 ? line.length : hash).split(/[ \t]/)) {
      const t = target.trim();
      if (t === '') continue;
      if (!(t.startsWith('$(INCLUDE_DIR)/') || t.startsWith('$(TOPDIR)/')) || t.includes('..') || t.includes('/feeds/')) return false;
    }
  }
  return true;
}

// The first column-0 assignment of `name` in a whole Makefile, the line
// parseMakefileVar reads too.
function firstSourcePinAssignment(content, name) {
  for (const line of content.split('\n')) {
    const value = sourcePinAssignment(line, name);
    if (value !== null) return value;
  }
  return null;
}

// The version include/download.mk builds when PKG_VERSION is unset:
// `$(subst -,.,$(PKG_SOURCE_DATE))` (or `0` without a date), `~`, and the
// revision cut by rules.mk's version_abbrev (`printf '%.8s'`).
export function sourcePinVersion(date, revision) {
  return `${date ? date.replace(/-/g, '.') : '0'}~${revision.slice(0, 8)}`;
}

// null for a usable PKG_SOURCE_DATE, else what is wrong with it.
function sourceDateProblem(value, nowMs) {
  if (!SOURCE_DATE_FORM.test(value)) return 'form';
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return 'unreal';
  if (y < EARLIEST_SOURCE_YEAR) return 'early';
  if (date.getTime() > nowMs + FUTURE_SLACK_MS) return 'future';
  return null;
}

// The YYYY-MM-DD spelling of a date written another unambiguous way
// (`2025.10.06`, `20241017`, `2026-2-3`), or null.
function dashedSourceDate(value) {
  const parts = /^(\d{4})(\d{2})(\d{2})$/.exec(value) || /^(\d{4})([./_-])(\d{1,2})\2(\d{1,2})$/.exec(value);
  if (!parts) return null;
  const [y, m, d] = parts.length === 4 ? parts.slice(1) : [parts[1], parts[3], parts[4]];
  const dashed = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const problem = sourceDateProblem(dashed, Infinity);
  return problem === null || problem === 'early' ? dashed : null;
}

// A contributor-written value as a finding quotes it.
const quotePinValue = (value) => (value.length > 64 ? `${value.slice(0, 64)}…` : value);

export async function validatePkgSourcePins(commitDetails, CONFIG, fetchFileContentAtHead, now = Date.now) {
  // `errors` stays empty: the build accepts every value judged here, so all of
  // it is in `findings`, at the level the repository configured.
  const errors = [];
  const warnings = [];
  const findings = [];
  const notices = [];
  const successes = [];
  let incomplete = false;

  if (CONFIG.check_pkg_source_pin === false || CONFIG.check_pkg_source_pin === 'disabled') {
    return { errors, warnings, notices, findings, successes };
  }

  let effectiveCommitDetails = commitDetails;
  if (Array.isArray(commitDetails) && commitDetails.length === 1 && commitDetails[0]?.commitPatch) {
    const splitResult = splitMboxPatch(commitDetails[0].commitPatch);
    if (splitResult === false) {
      return {
        errors: [],
        successes: [],
        warnings: [],
        notices: ["Could not safely verify commit boundaries in PR-wide patch series"],
        findings: [],
        incomplete: true
      };
    }
    if (splitResult) {
      effectiveCommitDetails = splitResult;
    }
  }

  const addedFiles = new Set();
  const deletedFiles = new Set();
  // Deleted and then added again in the same series; see the release audit.
  const readdedFiles = new Set();
  const makefiles = new Set();
  // A revert restores whatever was there before, a dotted date included, so a
  // Makefile only reverts touch is not the contributor's choice.
  const nonRevertedFiles = new Set();
  // Per Makefile, the added/deleted lines of each commit that changed it, in
  // series order: the latest commit to write a name is the one whose value
  // the head holds, so a fixup that corrects a date is not reported.
  const commitChanges = Object.create(null);

  for (const item of effectiveCommitDetails) {
    if (!item.commitPatch) continue;
    const isRevertCommit = CONFIG.allow_revert !== false &&
      parseRevertCommit(item.fullCommit?.commit?.message || '') !== null;
    const states = parseDiffFileStates(item.commitPatch);
    states.addedFiles.forEach(f => {
      if (deletedFiles.has(f)) readdedFiles.add(f);
      addedFiles.add(f);
      deletedFiles.delete(f);
    });
    states.deletedFiles.forEach(f => {
      deletedFiles.add(f);
      addedFiles.delete(f);
      readdedFiles.delete(f);
    });
    for (const file of getChangedFilesFromPatch(item.commitPatch)) {
      if (file !== 'Makefile' && !file.endsWith('/Makefile')) continue;
      // A Makefile nested inside a package pins no package source.
      if (isHiddenOrSpecial(file) || isNestedMakefile(file)) continue;
      makefiles.add(file);
      if (!isRevertCommit) nonRevertedFiles.add(file);
    }
    for (const [file, change] of Object.entries(collectFileLineChanges(item.commitPatch))) {
      if (!makefiles.has(file)) continue;
      if (!commitChanges[file]) commitChanges[file] = [];
      commitChanges[file].push(change);
    }
  }

  const paths = [...makefiles].filter(f => !deletedFiles.has(f) || addedFiles.has(f));
  if (paths.length > 15) {
    notices.push(`Package source pin audit skipped: PR modifies ${paths.length} Makefiles. Batch updates of >15 Makefiles are not automatically audited to prevent hitting API rate/subrequest limits.`);
    return { errors, warnings, notices, findings, successes, incomplete: true };
  }

  // One budget for the whole audit, spent in path order before any read: a
  // diff of thousands of `PKG_SOURCE_DATE_EPOCH` lines never completes both
  // names, so without it the scan is as long as the patch.
  let lineBudget = SOURCE_PIN_LINE_BUDGET;
  let budgetSpent = false;

  // Per name: undefined when the series does not write it, null when it
  // removes it, else the value it leaves.
  const scanPins = (changes) => {
    const pins = { PKG_SOURCE_DATE: undefined, PKG_SOURCE_VERSION: undefined, PKG_SOURCE_PROTO: undefined };
    const decided = () => pins.PKG_SOURCE_DATE !== undefined && pins.PKG_SOURCE_VERSION !== undefined;
    for (let c = changes.length - 1; c >= 0 && !decided(); c--) {
      for (const line of changes[c].added) {
        if (--lineBudget < 0) return { pins, truncated: true };
        const name = sourcePinName(line);
        if (name === null || pins[name] !== undefined) continue;
        const value = assignedValueAfter(line, name.length);
        if (value === null) continue;
        pins[name] = value;
        if (decided()) break;
      }
      if (decided()) break;
      // An assignment this commit deletes without writing a new one is gone
      // from the head, whatever an earlier commit wrote.
      for (const line of changes[c].deleted) {
        if (--lineBudget < 0) return { pins, truncated: true };
        const name = sourcePinName(line);
        if (name !== null && pins[name] === undefined && assignedValueAfter(line, name.length) !== null) pins[name] = null;
      }
    }
    return { pins, truncated: false };
  };

  const scanned = [];
  for (const path of paths) {
    if (!nonRevertedFiles.has(path)) continue;
    const { pins, truncated } = scanPins(commitChanges[path] || []);
    if (truncated && !budgetSpent) {
      budgetSpent = true;
      incomplete = true;
      notices.push(`Package source pin audit stopped after ${SOURCE_PIN_LINE_BUDGET} changed Makefile lines, so the remaining Makefiles in this pull request were not checked.`);
    }
    if (pins.PKG_SOURCE_DATE !== undefined || pins.PKG_SOURCE_VERSION !== undefined) {
      scanned.push({ path, pins, truncated });
    }
  }

  const isLiteral = (value) => typeof value === 'string' && value !== '' && !value.includes('$');

  // What the patch settles, and whether the head must be read for the rest.
  // The head is read only for what the patch cannot settle; with the hash
  // audit on, it already asked for this very file.
  function plan({ path, pins, truncated }) {
    const date = isLiteral(pins.PKG_SOURCE_DATE) ? pins.PKG_SOURCE_DATE : null;
    const revision = isLiteral(pins.PKG_SOURCE_VERSION) ? pins.PKG_SOURCE_VERSION : null;
    const dateProblem = date === null ? null : sourceDateProblem(date, now());
    const abbreviated = revision !== null && /^[0-9a-f]{7,39}$/i.test(revision) && !/^\d+$/.test(revision);
    const isNew = addedFiles.has(path) && !readdedFiles.has(path);
    const needsProto = abbreviated && pins.PKG_SOURCE_PROTO === undefined;
    const needsAbsence = isNew && revision !== null && (pins.PKG_SOURCE_DATE === undefined || pins.PKG_SOURCE_DATE === null);
    const readsHead = needsProto || needsAbsence || dateProblem === 'form';
    return { path, pins, truncated, date, revision, dateProblem, abbreviated, needsProto, needsAbsence, readsHead };
  }

  function judge({ path, pins, truncated, date, revision, dateProblem, abbreviated, needsProto, needsAbsence }, headContent, overBudget) {
    const out = { findings: [], notices: [], successes: [], incomplete: false };
    if (headContent === null && (needsProto || needsAbsence)) {
      out.notices.push(overBudget
        ? `'${path}' at the head commit is larger than what this audit has left to read, so its PKG_SOURCE_DATE and PKG_SOURCE_VERSION were not fully checked.`
        : `Could not read '${path}' at the head commit, so its PKG_SOURCE_DATE and PKG_SOURCE_VERSION were not fully checked.`);
      out.incomplete = true;
    }

    if (dateProblem === 'form') {
      const dashed = dashedSourceDate(date);
      // Quoting the version is only right where download.mk builds it.
      const pinnedRevision = revision ?? (headContent === null ? null : firstSourcePinAssignment(headContent, 'PKG_SOURCE_VERSION'));
      const builtVersion = dashed !== null && isLiteral(pinnedRevision) && headContent !== null && !assignsAnywhere(headContent, 'PKG_VERSION')
        ? sourcePinVersion(dashed, pinnedRevision)
        : null;
      const advice = dashed === null
        ? 'Write it in that form, so a reader can tell it is a date.'
        : builtVersion === null
          ? `Write it as '${dashed}', so a reader can tell it is a date.`
          : `Write it as '${dashed}' — the build system turns it into the package version '${builtVersion}', so the dashes are what tell a reader it is a date.`;
      out.findings.push(`- PKG_SOURCE_DATE in '${path}' is '${quotePinValue(date)}', which is not the YYYY-MM-DD form the package policies ask for: the value "must correspond to the modification date in the format YYYY-MM-DD of the source repository revision being packaged". ${advice}`);
    } else if (dateProblem !== null) {
      const why = { unreal: 'not a real date', early: 'too early to be the date of a source revision', future: 'in the future' }[dateProblem];
      out.findings.push(`- PKG_SOURCE_DATE in '${path}' is '${date}', which is ${why}. Use the day of the revision PKG_SOURCE_VERSION pins, in YYYY-MM-DD form.`);
    }

    if (revision !== null) {
      const ref = revision.toLowerCase();
      if (MOVING_REFS.has(ref) || MOVING_REF_PREFIXES.some(prefix => ref.startsWith(prefix))) {
        out.findings.push(`- PKG_SOURCE_VERSION in '${path}' is '${quotePinValue(revision)}', which names a branch instead of a revision. A branch head moves, so every build can fetch different sources — "using the head of a branch will create unpredictable results which can be different each build" (openwrt/packages CONTRIBUTING.md). Pin the commit hash of the revision you tested, and set PKG_SOURCE_DATE to that revision's date.`);
      } else if (abbreviated) {
        const proto = pins.PKG_SOURCE_PROTO !== undefined
          ? pins.PKG_SOURCE_PROTO
          : (headContent === null ? null : firstSourcePinAssignment(headContent, 'PKG_SOURCE_PROTO'));
        if (proto === 'git') {
          out.findings.push(`- PKG_SOURCE_VERSION in '${path}' is the abbreviated hash '${revision}'. The policies ask for the revision identifier itself — the full 40-character commit hash — which stays unambiguous as upstream grows; the build system shortens it to eight characters for the version string by itself.`);
        }
      }
    }

    // A new Makefile whose version download.mk would build from nothing but
    // the revision. Settled on the whole head file, never on the first
    // column-0 assignment: an indented or conditional PKG_SOURCE_DATE, or a
    // helper that sets PKG_VERSION, is not an absence.
    if (needsAbsence && headContent !== null &&
      !headContent.includes('PKG_SOURCE_DATE') &&
      !assignsAnywhere(headContent, 'PKG_VERSION') &&
      includesOnlyBuildSystem(headContent)) {
      out.findings.push(`- New package Makefile '${path}' pins the revision '${quotePinValue(revision)}' but sets neither PKG_SOURCE_DATE nor PKG_VERSION, so the build system has no date to build a version from and this package becomes version '${sourcePinVersion(null, revision)}'. Add PKG_SOURCE_DATE with the date of that revision (YYYY-MM-DD).`);
    }

    // Only the halves that were literal, and so actually checked. The bot
    // never knows whether the date matches the revision, so it never says so.
    if (out.findings.length === 0 && !out.incomplete && !truncated) {
      const halves = [];
      if (revision !== null) halves.push(`PKG_SOURCE_VERSION '${revision.length > 12 ? `${revision.slice(0, 12)}…` : revision}'`);
      if (date !== null) halves.push(`PKG_SOURCE_DATE '${date}'`);
      if (halves.length > 0) out.successes.push(`✅ Package Makefile '${path}' pins its source with ${halves.join(' and ')}`);
    }
    return out;
  }

  // Every head read fires together so the batching loader merges them, and
  // shares them with the hash and release audits' reads of the same files.
  const plans = scanned.map(plan);
  const heads = await Promise.all(plans.map(p => (p.readsHead ? fetchFileContentAtHead(p.path) : null)));
  // Every scan of a head costs its length, and the line budget above counts
  // only patch lines. Charged in path order, so the same pull request always
  // stops at the same file; a head past what is left is treated as unread.
  let headChars = SOURCE_PIN_HEAD_CHARS;
  const results = plans.map((p, i) => {
    let head = typeof heads[i] === 'string' ? heads[i] : null;
    const overBudget = head !== null && head.length > headChars;
    if (overBudget) head = null;
    else if (head !== null) headChars -= head.length;
    return judge(p, head, overBudget);
  });
  for (const result of results) {
    findings.push(...result.findings);
    notices.push(...result.notices);
    successes.push(...result.successes);
    if (result.incomplete) incomplete = true;
  }

  return incomplete
    ? { errors, warnings, notices, findings, successes, incomplete: true }
    : { errors, warnings, notices, findings, successes };
}

// The DTS checklist on openwrt.org/submitting-patches, reduced to the three
// items a diff settles on its own, and only for device trees a pull request
// adds: then the patch carries the whole file, so no read is needed. The rest
// of the checklist was measured against the tree and left out on purpose -
// re-measure before adding any of it back:
// - `/dts-v1/;` presence: 1,638 of 2,527 in-tree files rightly rely on the
//   parent .dtsi, and settling it needs the include chain.
// - `device_type`: the 75 survivors are pci/ethernet-phy nodes whose
//   bindings require it; both additions in 8 months were correct.
// - model/compatible agreement: deriving one from the other disagrees,
//   legitimately, in 17% of the tree.
// - diag.sh LED aliases, node naming, tabs-only indentation, file placement:
//   hardware judgement, the kernel's binding docs, or merged as written.
// Every one of the 11 findings these three items produced on 120 added
// device trees in 8 months sits on a commit maintainers merged unchanged,
// which is why the check warns by default.

// Measured: the largest device tree added in 8 months was 1,048 lines and a
// three-file device-support pull request about 2,500, at ~22 characters a
// line. The scan costs by the character, so lines alone do not bound it:
// 6,000 lines at the 512-character limit below are 3 MB and took ~4 ms
// locally, against ~1 ms for 6,000 lines inside 256 KiB. Both caps hold, and
// 25 files bounds many tiny ones.
const DTS_FILE_CAP = 25;
const DTS_LINE_CAP = 6000;
const DTS_CHAR_CAP = 256 * 1024;
// One batched GraphQL request on the shared loader; past it the rest are
// reported as unchecked.
const DTS_CONFIRM_READ_CAP = 10;
// No device-tree property line is this long. A longer line is skipped before
// trim() copies it.
const DTS_MAX_LINE_CHARS = 512;
// The colour half of `label = "<colour>:<function>"`. Of 2,446 colon-bearing
// labels in the tree, every one starting with one of these is an LED; `0:APPSBL`
// partitions and the function-first `system:red` never match.
const DTS_LED_COLOURS = new Set(['white', 'red', 'green', 'blue', 'amber', 'yellow', 'orange', 'purple', 'violet', 'cyan', 'pink', 'ir', 'rgb']);
// The kernel bindings mark both as deprecated in favour of
// qcom,calibration-variant; ath12k never had a prefixed form.
const DTS_PREFIXED_CALIBRATION = ['qcom,ath10k-calibration-variant', 'qcom,ath11k-calibration-variant'];
const DTS_EXCERPTS = 3;
const DTS_NOTE_PATHS = 5;

const isDeviceTreePath = (path) =>
  (path.endsWith('.dts') || path.endsWith('.dtsi') || path.endsWith('.dtso')) && !isHiddenOrSpecial(path);

// The first string of `<name> = "<value>"...`, or null. `line` is trimmed and
// starts with `name`; a longer name (`label-mac-device`, `compatible-x`) is
// not this one.
function deviceTreeString(line, name) {
  let i = name.length;
  while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) i++;
  if (line.charCodeAt(i) !== 61 /* = */) return null;
  i++;
  while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) i++;
  if (line.charCodeAt(i) !== 34 /* " */) return null;
  const end = line.indexOf('"', i + 1);
  return end === -1 ? null : line.slice(i + 1, end);
}

// One pass over a device tree's lines, given as a list of line arrays so the
// folded commits are not copied into one. `default-state = "off"` counts only
// when the nearest enclosing node with a `compatible` is `gpio-leds`, which
// is the scope of openwrt/openwrt 0d23fd2 ("from all gpio LED nodes"): a
// `register-bit-led` node beside a `gpio-leds` one is not reported. The owner
// is settled when the node closes, so a `compatible` written after the
// property still counts. A frame is pushed for every line that opens a node,
// `/ {` and `&leds {` included, so the stack stays balanced; an override
// whose `gpio-leds` lives in an included .dtsi has no owner here and is not
// reported.
function scanDeviceTree(chunks) {
  // `inherited` is the nearest ancestor's compatible, taken when the node
  // opens: dtc requires properties before subnodes, so it is final by then,
  // and settling a node costs the same however deep it sits.
  const frames = [{ name: '', compatible: null, inherited: null, pending: null }];
  const defaultOff = [];
  const labels = [];
  const calibration = [];
  let sawSpdx = false;
  let inBlockComment = false;

  const settle = (frame) => {
    if (frame.pending === null || (frame.compatible ?? frame.inherited) !== 'gpio-leds') return;
    for (const name of frame.pending) defaultOff.push(name);
  };

  for (const lines of chunks) {
    for (const raw of lines) {
      if (raw.length > DTS_MAX_LINE_CHARS) continue;
      // The header is a comment, so this comes before comments are skipped.
      if (!sawSpdx && raw.includes('SPDX-License-Identifier')) sawSpdx = true;
      const line = raw.trim();
      if (inBlockComment) {
        if (line.includes('*/')) inBlockComment = false;
        continue;
      }
      if (line === '') continue;
      const lead = line.charCodeAt(0);
      if (lead === 47 /* / */ && (line.charCodeAt(1) === 47 || line.charCodeAt(1) === 42)) {
        if (line.charCodeAt(1) === 42 && line.indexOf('*/', 2) === -1) inBlockComment = true;
        continue;
      }
      // Comment continuations and preprocessor lines (#include, #define, and
      // #address-cells, which matters to nothing here).
      if (lead === 42 /* * */ || lead === 35 /* # */) continue;

      const top = frames.length - 1;
      if (lead === 125 /* } */) {
        if (top > 0) {
          settle(frames[top]);
          frames.pop();
        }
        continue;
      }
      if (line.charCodeAt(line.length - 1) === 123 /* { */) {
        const name = line.slice(0, -1).trim();
        const colon = name.lastIndexOf(':');
        const parent = frames[top];
        frames.push({ name: colon === -1 ? name : name.slice(colon + 1).trim(), compatible: null, inherited: parent.compatible ?? parent.inherited, pending: null });
        continue;
      }
      if (lead === 99 /* c */ && line.startsWith('compatible')) {
        const value = deviceTreeString(line, 'compatible');
        if (value !== null && frames[top].compatible === null) frames[top].compatible = value;
      } else if (lead === 100 /* d */ && line.startsWith('default-state')) {
        if (deviceTreeString(line, 'default-state') === 'off') {
          (frames[top].pending ??= []).push(frames[top].name);
        }
      } else if (lead === 108 /* l */ && line.startsWith('label')) {
        const value = deviceTreeString(line, 'label');
        const colon = value === null ? -1 : value.indexOf(':');
        if (colon > 0 && DTS_LED_COLOURS.has(value.slice(0, colon))) labels.push(value);
      } else if (lead === 113 /* q */ && line.startsWith('qcom,ath1')) {
        for (const name of DTS_PREFIXED_CALIBRATION) {
          if (!line.startsWith(name)) continue;
          const value = deviceTreeString(line, name);
          if (value !== null) calibration.push(`${name} = "${value}"`);
        }
      }
    }
  }
  for (const frame of frames) settle(frame);
  return { missingSpdx: !sawSpdx, defaultOff, labels, calibration };
}

// At most `limit` lines of `text`, or null when it has more: a head that a
// later commit grew past the cap is not split whole.
function boundedLines(text, limit) {
  const lines = [];
  let start = 0;
  while (start <= text.length) {
    if (lines.length === limit) return null;
    const end = text.indexOf('\n', start);
    if (end === -1) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, end));
    start = end + 1;
  }
  return lines;
}

const quoteDeviceTreeValue = (value) => `'${value.length > 64 ? `${value.slice(0, 64)}…` : value}'`;

function deviceTreeExcerpts(values) {
  const shown = values.slice(0, DTS_EXCERPTS).map(quoteDeviceTreeValue).join(', ');
  return values.length > DTS_EXCERPTS ? `${shown}, and ${values.length - DTS_EXCERPTS} more` : shown;
}

function deviceTreeFindings(path, result) {
  const out = [];
  if (result.missingSpdx) {
    out.push(`- New device tree '${path}' has no 'SPDX-License-Identifier' comment in its file header. OpenWrt's [DTS checklist](https://openwrt.org/submitting-patches) asks for one on every new .dts/.dtsi; 1487 of the tree's device trees use '// SPDX-License-Identifier: GPL-2.0-or-later OR MIT', which is the usual choice — pick the identifier that matches the license you are placing the file under, not a full license text.`);
  }
  if (result.defaultOff.length > 0) {
    const n = result.defaultOff.length;
    out.push(`- New device tree '${path}' sets 'default-state = "off"' on ${n} LED node${n === 1 ? '' : 's'} inside a 'compatible = "gpio-leds"' block (${deviceTreeExcerpts(result.defaultOff)}). 'off' is already the default when the property is absent, so [the DTS checklist](https://openwrt.org/submitting-patches) asks for these to be dropped — see openwrt/openwrt commit 0d23fd2 ("treewide: dts: Remove default-state=off property from all gpio LED nodes"). LEDs that are not 'gpio-leds' are not reported.`);
  }
  if (result.labels.length > 0) {
    const n = result.labels.length;
    out.push(`- New device tree '${path}' names ${n} LED${n === 1 ? '' : 's'} with the deprecated 'label = "<colour>:<function>"' form (${deviceTreeExcerpts(result.labels)}). openwrt/openwrt's [.github/llm-review-rules.md](https://github.com/openwrt/openwrt/blob/main/.github/llm-review-rules.md) replaces it with 'color = <LED_COLOR_ID_<COLOUR>>;' plus 'function = LED_FUNCTION_<FUNC>;' from 'include/dt-bindings/leds/common.h' — and with 'function = "<func>";' where no 'LED_FUNCTION_*' constant matches, which is the case for names like 'rssi', 'signal1', 'sfp' or 'user'. Older device trees in the tree still use the label form; new ones are asked not to.`);
  }
  if (result.calibration.length > 0) {
    const n = result.calibration.length;
    out.push(`- New device tree '${path}' sets the deprecated prefixed calibration variant ${n} time${n === 1 ? '' : 's'} (${deviceTreeExcerpts(result.calibration)}). The kernel bindings mark 'qcom,ath10k-calibration-variant' and 'qcom,ath11k-calibration-variant' as deprecated, and openwrt/openwrt's [.github/llm-review-rules.md](https://github.com/openwrt/openwrt/blob/main/.github/llm-review-rules.md) asks for 'qcom,calibration-variant = "...";' with the same value instead. Older device trees in the tree may still use the prefixed form; new ones are asked not to.`);
  }
  return out;
}

const hasDeviceTreeHit = (result) => result.missingSpdx || result.defaultOff.length > 0 || result.labels.length > 0 || result.calibration.length > 0;

export async function validateDeviceTrees(commitDetails, CONFIG, fetchFileContentAtHead, isBackportPr = false) {
  const errors = [];
  const warnings = [];
  const notices = [];
  const successes = [];
  // About scope, not about this run: what the check did not look at by
  // design. It never sets `incomplete`.
  const notes = [];
  let incomplete = false;

  if (CONFIG.check_dts_checklist === false || CONFIG.check_dts_checklist === 'disabled') {
    return { errors, warnings, notices, successes, notes, incomplete };
  }
  const findings = CONFIG.check_dts_checklist === 'error' ? errors : warnings;

  let effectiveCommitDetails = Array.isArray(commitDetails) ? commitDetails : [];
  // Nearly every pull request touches no device tree; the file list is
  // shared with the other audits, the mbox split below is not.
  if (!effectiveCommitDetails.some(item => !item?.commitPatch || getChangedFilesFromPatch(item.commitPatch).some(isDeviceTreePath))) {
    return { errors, warnings, notices, successes, notes, incomplete };
  }
  if (effectiveCommitDetails.length === 1 && effectiveCommitDetails[0]?.commitPatch) {
    const splitResult = splitMboxPatch(effectiveCommitDetails[0].commitPatch);
    if (splitResult === false) {
      return {
        errors, warnings, successes, notes,
        notices: ['Could not safely verify commit boundaries in PR-wide patch series'],
        incomplete: true
      };
    }
    if (splitResult) effectiveCommitDetails = splitResult;
  }

  const addedFiles = new Set();
  const deletedFiles = new Set();
  // Deleted and added again: a replacement of a file the base may have, not
  // a new one.
  const readdedFiles = new Set();
  // A revert restores a device tree as it was and is not asked to modernise it.
  const revertedFiles = new Set();
  const touchedFiles = new Set();
  // Per path, the added lines of each commit, and how many commits changed
  // it, skipped ones included: only a file more than one commit wrote can
  // differ at the head from its folded added lines.
  const addedLines = Object.create(null);
  const touchCount = Object.create(null);
  // A commit whose patch is missing could have changed anything.
  let seriesUncertain = false;

  for (const item of effectiveCommitDetails) {
    if (!item?.commitPatch) {
      seriesUncertain = true;
      continue;
    }
    for (const file of getChangedFilesFromPatch(item.commitPatch)) {
      if (isDeviceTreePath(file)) touchCount[file] = (touchCount[file] || 0) + 1;
    }
    if ((item.fullCommit?.parents?.length || 0) > 1) continue;
    // llm-review-rules.md: a backport must match the upstream commit verbatim.
    if (isBackportPr && item.isVerbatim) continue;
    const isRevertCommit = CONFIG.allow_revert !== false &&
      parseRevertCommit(item.fullCommit?.commit?.message || '') !== null;

    const states = parseDiffFileStates(item.commitPatch);
    states.addedFiles.forEach(f => {
      if (deletedFiles.has(f)) readdedFiles.add(f);
      addedFiles.add(f);
      deletedFiles.delete(f);
    });
    states.deletedFiles.forEach(f => {
      deletedFiles.add(f);
      addedFiles.delete(f);
      readdedFiles.delete(f);
    });
    for (const file of getPresentFilesFromPatch(item.commitPatch)) {
      if (isDeviceTreePath(file)) touchedFiles.add(file);
    }
    for (const [file, change] of Object.entries(collectFileLineChanges(item.commitPatch))) {
      if (!isDeviceTreePath(file)) continue;
      if (isRevertCommit) {
        revertedFiles.add(file);
        continue;
      }
      if (!addedLines[file]) addedLines[file] = [];
      addedLines[file].push(change.added);
    }
  }

  // An added file with no added lines (empty, or a diff GitHub left out) has
  // nothing to judge, and an empty diff is not a missing header.
  const candidates = [...addedFiles].filter(f =>
    isDeviceTreePath(f) && !readdedFiles.has(f) && !revertedFiles.has(f) && addedLines[f] !== undefined);

  const notAdded = [...touchedFiles].filter(f => !addedFiles.has(f) && !deletedFiles.has(f) && !revertedFiles.has(f));
  if (notAdded.length > 0) {
    const shown = notAdded.slice(0, DTS_NOTE_PATHS).map(f => `'${f}'`).join(', ');
    const more = notAdded.length > DTS_NOTE_PATHS ? `, and ${notAdded.length - DTS_NOTE_PATHS} more` : '';
    notes.push(`The DTS checklist runs only on device trees a pull request adds, so the changes to ${shown}${more} were not checked against it.`);
  }

  // Both caps against the whole candidate set first, so the count reported
  // is the true one.
  const scanned = [];
  let lineBudget = DTS_LINE_CAP;
  let charBudget = DTS_CHAR_CAP;
  for (const file of candidates) {
    if (scanned.length === DTS_FILE_CAP) break;
    let count = 0;
    let chars = 0;
    for (const lines of addedLines[file]) {
      count += lines.length;
      // A line the scan skips costs it nothing.
      for (const line of lines) if (line.length <= DTS_MAX_LINE_CHARS) chars += line.length;
    }
    if (count > lineBudget || chars > charBudget) break;
    lineBudget -= count;
    charBudget -= chars;
    scanned.push(file);
  }
  if (scanned.length < candidates.length) {
    notices.push(`Device tree checklist not run on ${candidates.length - scanned.length} of ${candidates.length} added device trees: the diff is larger than this check scans in one run.`);
    incomplete = true;
  }

  const results = scanned.map(file => ({ file, result: scanDeviceTree(addedLines[file]) }));

  // Folded added lines can hold one a later commit took out again, so a hit
  // in a file several commits wrote stands only if the head still shows it.
  const toConfirm = results.filter(r => hasDeviceTreeHit(r.result) && (seriesUncertain || touchCount[r.file] > 1));
  const confirmed = toConfirm.slice(0, DTS_CONFIRM_READ_CAP);
  const unconfirmed = new Set(toConfirm.slice(DTS_CONFIRM_READ_CAP).map(r => r.file));
  if (unconfirmed.size > 0) {
    const names = [...unconfirmed].slice(0, DTS_NOTE_PATHS).map(f => `'${f}'`).join(', ');
    const more = unconfirmed.size > DTS_NOTE_PATHS ? `, and ${unconfirmed.size - DTS_NOTE_PATHS} more` : '';
    notices.push(`Device tree checklist findings in ${unconfirmed.size} added device trees (${names}${more}) were not confirmed at the head commit, which this check reads for at most ${DTS_CONFIRM_READ_CAP} files, so they are not reported.`);
    incomplete = true;
  }
  // Fired together so the batching loader folds them into one request.
  const heads = await Promise.all(confirmed.map(r =>
    Promise.resolve().then(() => fetchFileContentAtHead(r.file)).catch(() => null)));
  const headResult = new Map();
  // The head scans draw on what the diff scan left of the same caps, so the
  // whole check reads at most DTS_LINE_CAP lines.
  let headLineBudget = lineBudget;
  let headCharBudget = charBudget;
  confirmed.forEach((r, i) => {
    const head = heads[i];
    const lines = typeof head === 'string' && head.length <= headCharBudget ? boundedLines(head, headLineBudget) : null;
    if (lines === null) {
      notices.push(typeof head === 'string'
        ? `Device tree '${r.file}' is too large at the head commit for what is left of this check's scan limit, so the DTS checklist items it appeared to miss were not confirmed and are not reported.`
        : `Device tree '${r.file}' could not be read at the head commit, so the DTS checklist items it appeared to miss were not confirmed and are not reported.`);
      incomplete = true;
      headResult.set(r.file, null);
      return;
    }
    headLineBudget -= lines.length;
    headCharBudget -= head.length;
    const atHead = scanDeviceTree([lines]);
    headResult.set(r.file, {
      missingSpdx: r.result.missingSpdx && atHead.missingSpdx,
      defaultOff: r.result.defaultOff.length > 0 ? atHead.defaultOff : [],
      labels: r.result.labels.length > 0 ? atHead.labels : [],
      calibration: r.result.calibration.length > 0 ? atHead.calibration : []
    });
  });

  for (const { file, result } of results) {
    if (unconfirmed.has(file)) continue;
    const final = headResult.has(file) ? headResult.get(file) : result;
    if (final === null) continue;
    const fileFindings = deviceTreeFindings(file, final);
    if (fileFindings.length > 0) findings.push(...fileFindings);
    else successes.push(`✅ New device tree '${file}' carries an SPDX header and uses no deprecated LED or calibration pattern`);
  }

  return { errors, warnings, notices, successes, notes, incomplete };
}

// How many package roots one run asks the default branch about. A path the
// branch never had walks its whole history, and that is the slow answer: 12
// such paths took GitHub 2.2 s on openwrt/openwrt, 25 took 3.8 s.
export const NEW_PACKAGE_PROBE_CAP = 12;
// The largest package Makefile in the OpenWrt trees is about 61 KB. Twice
// that is the most one added Makefile is read for: findPkgRoot's scan is
// linear but not free, and twelve contributor-sized files of anything must
// not cost more CPU than the whole invocation has.
export const NEW_PACKAGE_HEAD_CHARS = 128 * 1024;

// No OpenWrt layout keeps a package root more than four directories deep
// (package/network/services/hostapd); six leaves room. A deeper Makefile is a
// sub-Makefile, and the root helpers walk a path's segments once per segment,
// which on a path a pull request can make kilobytes long is the whole budget.
const NEW_PACKAGE_ROOT_MAX_DEPTH = 6;
function tooDeepForPackageRoot(path) {
  let at = -1;
  for (let depth = 0; depth <= NEW_PACKAGE_ROOT_MAX_DEPTH; depth++) {
    at = path.indexOf('/', at + 1);
    if (at === -1) return false;
  }
  return true;
}

// The rule is openwrt/packages' CONTRIBUTING.md, quoted, and the wiki's order
// (https://openwrt.org/submitting-patches#patch_backports): default branch
// first, then the backport. Worded as "not there yet", because the one
// legitimate shape this check cannot see is the default-branch pull request
// still open beside this one.
function newPackageFinding(roots, branch) {
  const one = roots.length === 1;
  const head = one
    ? `This pull request adds a package that has never existed on \`${branch}\`: \`${roots[0]}\`. `
    : `This pull request adds packages that have never existed on \`${branch}\`:\n${roots.map(r => `  - \`${r}\``).join('\n')}\n\n  `;
  return `${head}Release branches carry backports only — openwrt/packages' \`CONTRIBUTING.md\` asks contributors to "ONLY cherry-pick or commit security and bug-fixes to these branches" and to "NOT add new packages" here, and the documented order is to land the change on \`${branch}\` first and then propose it for the release branch (\`git cherry-pick --signoff -x <commit>\`). If the \`${branch}\` pull request for ${one ? 'this package' : 'these packages'} is already open, link it here and treat this as a note rather than a finding: this check only asks whether the path exists in \`${branch}\`'s history yet.`;
}

// A package the pull request adds to a release branch that the default branch
// has never carried. `added`/`removed` are the package Makefiles the patches
// add and remove (collectPackageMakefiles). `lookup.probe(paths)` answers
// { defaultBranch, counts } for the default branch's history and raises when
// it could not; `lookup.hasHeadroom()` says whether the budget allows it.
// Returns ungraded findings in `errors` (the caller grades them by
// check_new_package_on_stable), the one-line form of them in `summary`, and
// the gaps in `notices`.
export async function validateNewPackageOnStable(makefiles, branches, CONFIG, fetchFileContentAtHead, lookup) {
  const successes = [];
  const errors = [];
  const notices = [];
  let summary = null;
  let incomplete = false;
  const result = () => ({ successes, errors, notices, summary, incomplete });

  const level = CONFIG.check_new_package_on_stable;
  if (!level || level === 'disabled') return result();
  const baseBranch = branches?.base || '';
  if (!isStableBaseBranch(baseBranch)) return result();
  // A fork whose default branch is the release branch has nowhere else to
  // land a package first.
  if (branches?.default && branches.default === baseBranch) return result();

  // Added and removed again, or removed and added again, is no addition: the
  // pull request's whole diff would show neither, and in per-commit mode the
  // two halves arrive in different commits.
  const removed = new Set(makefiles?.removed || []);
  const dirs = new Set();
  const unknownLayout = new Set();
  for (const path of makefiles?.added || []) {
    if (removed.has(path) || tooDeepForPackageRoot(path)) continue;
    const dir = path.slice(0, -'/Makefile'.length);
    const fast = getFastPkgRoot(path);
    // null is a hidden or build-infrastructure path; a root that is not the
    // Makefile's own directory makes it a sub-Makefile (net/foo/src/Makefile).
    if (fast === null || (typeof fast === 'string' && fast !== dir)) continue;
    dirs.add(dir);
    if (fast === undefined) unknownLayout.add(dir);
  }
  if (dirs.size === 0) return result();

  const sorted = [...dirs].sort();
  const checked = sorted.slice(0, NEW_PACKAGE_PROBE_CAP);
  const defaultLabel = branches?.default ? `'${branches.default}'` : 'the default branch';
  if (sorted.length > checked.length) {
    notices.push(`This pull request adds ${sorted.length} package Makefiles; only the first ${checked.length} were checked against ${defaultLabel}, so the rest were left unchecked.`);
    incomplete = true;
  }

  // findPkgRoot settles the layouts the path alone does not (luci's
  // applications/<name>, the routing feed's top-level <name>/) by reading
  // Makefiles. Only the added Makefile itself is served to it: its answer is
  // the Makefile's own directory exactly when that Makefile marks a package,
  // and the parents it would probe next cannot change that. A read that came
  // back empty leaves the path unresolved - the file is at the head, so empty
  // is a read that failed, not a Makefile without a package in it.
  const resolved = await Promise.all(checked.map(async (dir) => {
    if (!unknownLayout.has(dir)) return { dir, root: true };
    const own = `${dir}/Makefile`;
    let unread = false;
    const fetchOwn = async (path) => {
      if (path !== own) return null;
      // Asked in the same tick the other audits ask theirs, so the batching
      // loader folds this read into their request instead of one of its own.
      let pending;
      try {
        pending = Promise.resolve(fetchFileContentAtHead(path));
      } catch {
        pending = Promise.resolve(null);
      }
      const content = await pending.catch(() => null);
      if (typeof content !== 'string') unread = true;
      // Too large to be a package Makefile anyone writes: not read, so the
      // rule is left unchecked here rather than judged on a partial scan.
      if (typeof content === 'string' && content.length > NEW_PACKAGE_HEAD_CHARS) {
        oversized = true;
        return null;
      }
      return content;
    };
    let oversized = false;
    const root = await findPkgRoot(own, fetchOwn, Object.create(null));
    if (root === dir) return { dir, root: true };
    return { dir, root: false, unread: unread || oversized, oversized };
  }));

  const roots = [];
  for (const r of resolved) {
    if (r.root) {
      roots.push(r.dir);
    } else if (r.unread) {
      const why = r.oversized
        ? `its package Makefile is larger than this check reads (${NEW_PACKAGE_HEAD_CHARS / 1024} KiB)`
        : 'its package Makefile could not be read';
      notices.push(`Could not check whether '${r.dir}' exists on ${defaultLabel}: ${why}, so the release-branch rule was left unchecked rather than reported as a failure.`);
      incomplete = true;
    }
  }
  if (roots.length === 0) return result();

  if (!lookup?.hasHeadroom?.()) {
    notices.push(`Could not ask GitHub which packages ${defaultLabel} carries (no request budget left outside the reserve kept for the closing writes), so the release-branch rule was left unchecked rather than reported as a failure.`);
    incomplete = true;
    return result();
  }

  let answer;
  try {
    answer = await lookup.probe(roots.map(r => `${r}/Makefile`));
  } catch (err) {
    notices.push(`Could not ask GitHub which packages ${defaultLabel} carries (${err?.message || err}), so the release-branch rule was left unchecked rather than reported as a failure.`);
    incomplete = true;
    return result();
  }
  const branch = answer.defaultBranch;
  if (branch === baseBranch) return { successes: [], errors: [], notices: [], summary: null, incomplete: false };

  const missing = [];
  for (const r of roots) {
    const count = answer.counts.get(`${r}/Makefile`);
    if (count === 0) {
      missing.push(r);
    } else if (!Number.isInteger(count) || count < 0) {
      // Not an answer, so neither a finding nor a pass.
      notices.push(`Could not check whether '${r}' exists on '${branch}': GitHub returned no history for it, so the release-branch rule was left unchecked rather than reported as a failure.`);
      incomplete = true;
    }
  }
  if (missing.length > 0) {
    errors.push(newPackageFinding(missing, branch));
    summary = `Adds ${missing.length} package${missing.length === 1 ? '' : 's'} not present in '${branch}' history: ${missing.join(', ')}`;
  } else if (!incomplete) {
    successes.push(`✅ Packages added by this pull request already exist on '${branch}'`);
  }
  return result();
}

// The lines that can install a file: an install block, a tab-indented recipe
// line, or an install or copy command.
function recipeLineFlags(lines) {
  const flags = new Array(lines.length).fill(false);
  let inInstall = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const define = trimmed.match(/^define\s+(\S+)/);
    if (define) {
      inInstall = /\/install$/.test(define[1]);
      continue;
    }
    if (/^endef\b/.test(trimmed)) {
      inInstall = false;
      continue;
    }
    flags[i] = inInstall || line.startsWith('\t') ||
      /^(?:\$\((?:INSTALL_[A-Z]+|CP|LN)\)|cp|install|ln)\s/.test(trimmed);
  }
  return flags;
}

export async function validateUciConfigs(commitPatch, CONFIG, fetchFileContent) {
  const errors = [];
  const successes = [];

  if (CONFIG.check_uci_config === false || CONFIG.check_uci_config === 'disabled') {
    return { errors, successes, notices: [], incomplete: false };
  }

  if (!commitPatch) {
    return { errors, successes, notices: [], incomplete: false };
  }

  const { deletedFiles } = parseDiffFileStates(commitPatch);
  const changedFiles = getPresentFilesFromPatch(commitPatch);
  const pkgRootCache = Object.create(null);

  // Each file's check chain runs in its own async function returning
  // { errors, successes } instead of pushing into shared arrays directly,
  // so all files can be processed via Promise.all below. This lets multiple
  // files' findPkgRoot/Makefile/content lookups land in the same microtask
  // tick, which a batching loader upstream (see fetchFileContentCached in
  // index.js) can combine into far fewer GraphQL requests than one HTTP
  // call per file.
  async function processFile(file) {
    const empty = { errors: [], successes: [] };
    if (deletedFiles.has(file)) return empty;
    if (isHiddenOrSpecial(file)) return empty;

    // A file could be destined for /etc/config/ if its path contains /etc/config/
    // or if it's in a files/ directory.
    const isCandidate = file.includes('/etc/config/') || file.includes('/files/');
    if (!isCandidate) return empty;

    const pkgRoot = await findPkgRoot(file, fetchFileContent, pkgRootCache);
    if (!pkgRoot) return empty;

    let makefileContent = null;
    try {
      makefileContent = await fetchFileContent(`${pkgRoot}/Makefile`);
    } catch (e) {
      // Ignore errors fetching the Makefile
    }

    const filename = file.split('/').pop();
    const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
    const skipExtensions = new Set(['init', 'sh', 'hotplug', 'py', 'pl', 'lua', 'cron', 'md', 'patch', 'sed', 'defaults', 'uc']);
    if (skipExtensions.has(ext)) return empty;

    let isDestinedForEtcConfig = false;
    if (file.includes('/etc/config/')) {
      isDestinedForEtcConfig = true;
    } else if (makefileContent) {
      // Distinguish extensionless siblings such as files/etc/config/mwan3
      // and files/usr/share/rpcd/ucode/mwan3. Join continued recipe lines
      // before checking the destination of this exact source token.
      const sourcePath = file.substring(pkgRoot.length + 1);
      const escapedSource = sourcePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const sourceToken = new RegExp(`(?:^|[\\s"'])(?:\\./)?${escapedSource}(?=$|[\\s"'])`);
      const sourceLines = makefileContent.replace(/\\\r?\n/g, ' ').split('\n')
        .filter(l => /^\s*(?:\$\((?:INSTALL_(?:BIN|DATA|CONF)|CP)\)|cp|install)\s/.test(l) && sourceToken.test(l));
      const rootDestination = /(?:^|[\s"'])(?:\$\(1\)|\$\{1\})\/([^\s"']*)["']?\s*$/;
      const destinations = sourceLines.map(l => l.match(rootDestination)?.[1]);
      if (destinations.length > 0 && destinations.every(d => d !== undefined) &&
          !destinations.some(d => d === 'etc/config' || d.startsWith('etc/config/'))) {
        return empty;
      }

      // A Makefile line naming this exact file is authoritative about where
      // it goes: `$(INSTALL_DATA) ./files/uhttpd.acl $(1)/usr/share/acl.d/...`
      // settles uhttpd.acl, however many siblings share its base name
      // (uhttpd.config, uhttpd.init, ...). Only when no line names the file
      // itself may the base-name matching below speak — without this guard,
      // every such sibling matched the /etc/config/uhttpd conffiles entry
      // through the shared stem and was rejected as invalid UCI.
      // Only a recipe line installs anything, not a package description.
      const lines = makefileContent.split('\n');
      const isRecipe = recipeLineFlags(lines);
      const namingLines = lines
        .filter((l, i) => isRecipe[i] && !l.trim().startsWith('#') && l.includes(filename));

      if (namingLines.length > 0 && !namingLines.some(l => l.includes('etc/config'))) {
        return empty;
      }

      const nameWithoutExt = filename.includes('.') ? filename.substring(0, filename.lastIndexOf('.')) : filename;
      let inConffiles = false;

      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        const trimmed = line.trim();
        if (trimmed.startsWith('#')) continue;

        // Parse conffiles section boundaries
        if (trimmed.match(/^define\s+(Package\/[^\s]*conffiles)/)) {
          inConffiles = true;
          continue;
        }
        if (trimmed.match(/^endef/)) {
          inConffiles = false;
          continue;
        }

        if (inConffiles) {
          if (trimmed.startsWith('/etc/config/')) {
            // If the file is under a files/ subdirectory like files/etc/init.d/,
            // skip matching against /etc/config/ conffiles entries to avoid false
            // positives (e.g., an init script named 'foo' matching conffile /etc/config/foo).
            // But if the file is not under an etc/ subdirectory at all (e.g., files/lib/foo.uc),
            // still allow matching via install commands.
            const filesIndex = file.indexOf('/files/');
            if (filesIndex !== -1) {
              const relativePath = file.substring(filesIndex + 7);
              if (relativePath.startsWith('etc/') && !relativePath.startsWith('etc/config/')) {
                continue;
              }
            }
            const conffilePart = trimmed.substring('/etc/config/'.length);
            if (conffilePart === filename || conffilePart === nameWithoutExt) {
              isDestinedForEtcConfig = true;
              break;
            }
          }
        } else if (isRecipe[lineIndex]) {
          // Look for install/cp commands
          const filesIndex = file.indexOf('/files/');
          const relativePath = filesIndex !== -1 ? file.substring(filesIndex + 7) : '';

          // If the file is under a files/ subdirectory that is clearly not
          // files/etc/config/ (e.g., files/etc/init.d/), skip matching against
          // /etc/config/ install commands to avoid false positives.
          const isUnderFilesButNotEtcConfig = filesIndex !== -1 && relativePath.startsWith('etc/') && !relativePath.startsWith('etc/config/');

          // When matching 'files/*' wildcard, verify the file is actually under files/etc/config/
          // to avoid false positives for files destined for other paths (e.g., files/etc/init.d/)
          const isDestinedForEtcConfigViaFiles = !isUnderFilesButNotEtcConfig && trimmed.includes('files/*') && relativePath.startsWith('etc/config/');

          if (!isUnderFilesButNotEtcConfig && trimmed.includes('etc/config') &&
              (trimmed.includes(filename) || trimmed.includes(nameWithoutExt) || isDestinedForEtcConfigViaFiles)) {
            isDestinedForEtcConfig = true;
            break;
          }
        }
      }
    }

    if (isDestinedForEtcConfig) {
      let content = null;
      try {
        content = await fetchFileContent(file);
      } catch (err) {
        return {
          errors: [],
          successes: [],
          notices: [`Could not complete UCI config validation for '${file}': ${err?.message || err}`],
          incomplete: true
        };
      }
      if (content === null || content === undefined) {
        return {
          errors: [],
          successes: [],
          notices: [`Could not fetch content for configuration file '${file}' to validate UCI syntax`],
          incomplete: true
        };
      }
      const uciLines = content.split('\n');
      let isValidUci = true;
      let invalidLine = '';
      let invalidLineNum = 0;

      for (let i = 0; i < uciLines.length; i++) {
        const trimmedLine = uciLines[i].trim();
        if (trimmedLine === '' || trimmedLine.startsWith('#')) {
          continue;
        }
        if (!/^(?:package|config|option|list)[ \t]/.test(trimmedLine)) {
          isValidUci = false;
          invalidLine = uciLines[i];
          invalidLineNum = i + 1;
          break;
        }
      }

      if (!isValidUci) {
        return { errors: [`- File '${file}' is destined for '/etc/config/' but is not a valid UCI configuration file. In OpenWrt, '/etc/config/' is reserved for UCI-formatted configuration files. Raw files (such as TOML, JSON, or YAML) are not allowed at this path. Invalid line ${invalidLineNum}: '${invalidLine}'`], successes: [] };
      }
      return { errors: [], successes: [`✅ Configuration file '${file}' destined for '/etc/config/' is a valid UCI configuration file`] };
    }

    return empty;
  }

  // Findings here are errors; `notices` carries the files the audit could not
  // read, which is what leaves it incomplete.
  const notices = [];
  let incomplete = false;
  const results = await Promise.all(changedFiles.map(processFile));
  for (const result of results) {
    if (result.errors) errors.push(...result.errors);
    if (result.successes) successes.push(...result.successes);
    if (result.notices) notices.push(...result.notices);
    if (result.incomplete) incomplete = true;
  }

  return { errors, successes, notices, incomplete };
}


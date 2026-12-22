import { describe, test } from 'node:test';
import assert from 'node:assert';
import { codeSpan, escapeReport } from '../../src/core/markdown.ts';

const escape = (text) => escapeReport(text, 'openwrt/openwrt');

describe('escapeReport', () => {
  test('leaves ordinary findings as they are', () => {
    for (const text of [
      '**Commit [abc1234](https://github.com/openwrt/openwrt/commit/abc1234)** - *foo: fix a & b_c*:\n- Subject is too long',
      "- Set `PKG_MAINTAINER:=Jane Doe <jane@example.com>` in 'net/foo/Makefile'",
      "- New device tree 'a.dts' has no header, see [submitting patches](https://openwrt.org/submitting-patches).",
      '- mail jane@example.com'
    ]) {
      assert.strictEqual(escape(text), text);
    }
  });

  test('takes HTML, mentions, links and entities out of play', () => {
    assert.strictEqual(escape('foo: </em><details>'), 'foo: &lt;/em>&lt;details>');
    assert.strictEqual(escape("'@someone' and @org/team"), "'@<!-- -->someone' and @<!-- -->org/team");
    assert.strictEqual(escape('[a](https://example.com) ![b](https://example.com)'),
      '[a]&#40;https://example.com) ![b]&#40;https://example.com)');
    assert.strictEqual(escape('&#64;someone &lt;b'), '&amp;#64;someone &amp;lt;b');
  });

  test('sees a link that starts inside the target of another', () => {
    assert.strictEqual(escape(']([x](https://example.com)'), ']&#40;[x]&#40;https://example.com)');
  });

  test('keeps a link to a line of a file in the same repository', () => {
    const file = `https://github.com/openwrt/openwrt/blob/${'a'.repeat(40)}`;
    const text = `Found in [\`a/b.dts:2\`](${file}/a/b%2Bc.dts#L2). See [the rule](https://github.com/openwrt/openwrt/blob/main/.github/llm-review-rules.md#L1).`;
    assert.strictEqual(escape(text), text);
    for (const target of [`${file}/../../../../someone#L1`, `${file}/%2E%2e/x#L1`, `${file}/.%2e/x#L1`, `${file}/a?x#L1`, 'https://github.com/someone/openwrt/blob/main/a#L1']) {
      assert.strictEqual(escape(`[x](${target})`), `[x]&#40;${target})`);
    }
  });

  test('takes only the exact pages of the bot for its own links', () => {
    const outside = '[x](https://github.com/openwrt/openwrt/commit/../../../someone)';
    assert.strictEqual(escape(outside), outside.replace('](', ']&#40;'));
  });

  test('pairs backticks the way markdown does', () => {
    // A run of another length ends nothing.
    assert.strictEqual(escape('`a `` @x` @y'), '`a `` @x` @<!-- -->y');
    // Outside of a span a backslash escapes the backtick, inside it does not.
    assert.strictEqual(escape('\\`@x`'), '\\`@<!-- -->x&#96;');
    assert.strictEqual(escape('`a\\` @x `'), '`a\\` @<!-- -->x &#96;');
  });

  test('keeps a stray backtick from pairing with one on the next line', () => {
    assert.strictEqual(escape('a ` b\n` @x `'), 'a &#96; b\n` @x `');
    assert.strictEqual(escape('``` a\n@x'), '&#96;&#96;&#96; a\n@<!-- -->x');
  });

  test('does not let a lone CR start a line', () => {
    assert.strictEqual(escape('a\r\r# b'), 'a # b');
  });

  test('keeps the diff a finding shows, and escapes again after it', () => {
    const text = "- Use ':='.\n  ```diff\n  - PKG_MAINTAINER=Jane <jane@example.com>\n  ```\n- @x";
    assert.strictEqual(escape(text), text.replace('@x', '@<!-- -->x'));
  });
});

describe('codeSpan', () => {
  test('keeps text with a lone CR on one line', () => {
    assert.strictEqual(codeSpan('x\r\r@someone'), '`x @someone`');
    assert.strictEqual(codeSpan('a\r\nb'), '`a b`');
  });
});

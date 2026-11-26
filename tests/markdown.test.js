import { test, describe } from 'node:test';
import assert from 'node:assert';
import { parseMarkdown, parseInline, renderMarkdown, MARKDOWN_LABELS } from '../src/public/chat/markdown.js';
import { createDocument } from './helpers/fake-dom.js';

const doc = createDocument();
const render = (text) => renderMarkdown(doc, doc.createElement('div'), text);
const html = (text) => render(text).innerHTML;

describe('Markdown of a message: what is drawn', () => {
  test('a message with script and image tags is shown as text: no element is made from it', () => {
    const root = render("<script>alert('x')</script> <img src=x onerror=alert(1)> **ok**");
    assert.equal(root.byTag('script').length, 0);
    assert.equal(root.byTag('img').length, 0);
    assert.ok(root.innerHTML.includes('&lt;script&gt;alert'), 'the tag is escaped text');
    assert.ok(root.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(root.innerHTML.includes('<strong>ok</strong>'));
  });

  test('a quote or an ampersand cannot leave a text or an attribute', () => {
    const out = html('a "quoted" & <b>bold</b> [x](https://example.com/?a=1&b="2")');
    assert.ok(!out.includes('<b>'));
    assert.ok(out.includes('&quot;quoted&quot; &amp; &lt;b&gt;bold&lt;/b&gt;'));
  });

  test('links: only http(s); javascript:, data: and relative targets stay text', () => {
    assert.ok(html('[go](https://example.com/x?y=1&z=2)').includes('<a href="https://example.com/x?y=1&amp;z=2" target="_blank" rel="noopener noreferrer">go</a>'));
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'vbscript:x', '//evil.example/x', '/local', 'JaVaScRiPt:alert(1)']) {
      const root = render(`[x](${bad})`);
      assert.equal(root.byTag('a').length, 0, bad);
      assert.ok(root.textContent.includes(`[x](${bad})`), 'the text is kept as written: ' + bad);
    }
    const bare = render('see https://example.com/p, then (https://example.com/q).');
    assert.deepEqual(bare.byTag('a').map((a) => a.attrs.href), ['https://example.com/p', 'https://example.com/q']);
  });

  test('a link label cannot hold another link, and a bare address cannot break the attribute', () => {
    const root = render('[see https://example.com/a](https://example.com/b)');
    assert.equal(root.byTag('a').length, 1);
    assert.equal(root.byTag('a')[0].attrs.href, 'https://example.com/b');
    const q = render('go to https://example.com/p"onmouseover="x');
    assert.ok(q.byTag('a').every((a) => !/onmouseover/.test(a.attrs.href)));
  });

  test('fenced code is never formatted, keeps its text, and has a Copy button', () => {
    const root = render('```js\nconst a = **x** <b>;\n```\nand `*y*`');
    const code = root.byClass('md-code')[0];
    assert.ok(code, 'a code block');
    assert.equal(code.byClass('md-code-lang')[0].textContent, 'js');
    assert.equal(code.byTag('pre')[0].textContent, 'const a = **x** <b>;');
    assert.ok(code.innerHTML.includes('const a = **x** &lt;b&gt;;'));
    assert.equal(code.byClass('md-code-copy')[0].textContent, MARKDOWN_LABELS.copy);
    assert.ok(root.innerHTML.includes('<code>*y*</code>'));
  });

  test('headings, bold, italic, strike, quotes, rules', () => {
    const out = html('# Title\n\n*it* _it2_ ~~no~~ snake_case_name **b**\n\n> quoted\n> more\n\n---');
    assert.ok(out.includes('<p class="md-h md-h1">Title</p>'));
    assert.ok(out.includes('<em>it</em> <em>it2</em> <del>no</del> snake_case_name <strong>b</strong>'));
    const quote = render('> quoted\n> more').byTag('blockquote');
    assert.equal(quote.length, 1, 'two quoted lines make one quote');
    assert.equal(quote[0].textContent, 'quotedmore');
    assert.equal(quote[0].byTag('br').length, 1);
    assert.ok(out.includes('<hr>'));
  });

  test('lists: bullets, numbers from their own start, one level of nesting', () => {
    const blocks = parseMarkdown('- one\n- two\n  - two a\n  - two b\n- three\n\n3. third\n4. fourth');
    assert.equal(blocks[0].t, 'ul');
    assert.equal(blocks[0].items.length, 3);
    assert.equal(blocks[0].items[1].children[0].items.length, 2);
    assert.equal(blocks[1].t, 'ol');
    assert.equal(blocks[1].start, 3);
    const out = html('1. a\n2. b');
    assert.ok(out.includes('<ol><li>a</li><li>b</li></ol>'));
  });

  test('a table needs its separator line, keeps its alignment, and holds only text', () => {
    const out = render('| A | B |\n|:--|--:|\n| 1 | <i>x</i> |\n| 2 | **y** |');
    assert.equal(out.byTag('table').length, 1);
    assert.deepEqual(out.byTag('th').map((n) => n.textContent), ['A', 'B']);
    assert.equal(out.byTag('th')[1].attrs.style, 'text-align:right');
    assert.equal(out.byTag('td').length, 4);
    assert.equal(out.byTag('i').length, 0);
    assert.equal(render('a | b\nplain').byTag('table').length, 0, 'no separator line, no table');
  });

  test('a line break inside a paragraph is kept, a blank line starts a new paragraph', () => {
    const root = render('one\ntwo\n\nthree');
    assert.equal(root.byTag('p').length, 2);
    assert.equal(root.byTag('br').length, 1);
  });

  test('an empty or non-text message draws nothing, and never throws', () => {
    for (const v of ['', null, undefined, '   \n\n']) assert.equal(render(v).children.length, 0);
    assert.doesNotThrow(() => render('`'.repeat(500) + '*'.repeat(500) + '['.repeat(500)));
  });

  test('inline parser: an unfinished marker stays as typed', () => {
    assert.deepEqual(parseInline('2 * 3 and a_b and **open'), [{ t: 'text', v: '2 * 3 and a_b and **open' }]);
  });
});

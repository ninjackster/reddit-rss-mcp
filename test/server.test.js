'use strict';

// Made-up Atom feeds served by a stubbed fetch: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decodeEntities, dispatch } = require('../server.js');

function entry({ title = 'T', author = '/u/made_up', link = 'https://example.com/p', content = '' }) {
  return (
    `<entry><author><name>${author}</name></author><category term="test" label="r/test"/>` +
    `<content type="html">${content}</content><id>t3_x</id><link href="${link}" />` +
    `<updated>2026-01-01T00:00:00+00:00</updated><title>${title}</title></entry>`
  );
}

async function posts(t, ...entries) {
  t.mock.method(globalThis, 'fetch', async () => new Response(`<feed>${entries.map(entry).join('')}</feed>`));
  return (await dispatch('browse_subreddit', { subreddit: 'test' })).posts;
}

test('decimal and hex entities are decoded', async (t) => {
  const [post] = await posts(t, {
    title: 'It&#x2019;s&#32;here &#X1F600; &#39;a&#039; a&#x2F;b',
    author: '/u/a&#95;b',
    content: '&amp;#32; It&amp;#x2019;s &lt;b&gt;bold&lt;/b&gt; &#x2014; done &amp;#32;',
  });
  assert.equal(post.title, "It\u2019s here \u{1F600} 'a' a/b");
  assert.equal(post.author, '/u/a_b');
  assert.equal(post.excerpt, 'It\u2019s bold \u2014 done');
});

test('&amp; is decoded in text and links', async (t) => {
  const [post] = await posts(t, {
    title: 'Q&amp;A',
    link: 'https://example.com/p?a=1&amp;b=2&#38;c=3',
    content: '&lt;p&gt;salt &amp;amp; pepper&lt;/p&gt;',
  });
  assert.equal(post.title, 'Q&A');
  assert.equal(post.link, 'https://example.com/p?a=1&b=2&c=3');
  assert.equal(post.excerpt, 'salt & pepper');
});

test('the subreddit is read from a category tag, self-closing or not', async (t) => {
  const [post] = await posts(t, {});
  assert.equal(post.subreddit, 'r/test');
  const feed = (category) => `<feed>${entry({}).replace(/<category[^>]*>/, category)}</feed>`;
  for (const [category, want] of [['<category term="a" label="r/a&amp;b"></category>', 'r/a&b'], ['<category term="a"/>', ''], ['', '']]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(feed(category)));
    const [other] = (await dispatch('browse_subreddit', { subreddit: 'test' })).posts;
    assert.equal(other.subreddit, want, category);
  }
});

test('escaped tags stay in titles', async (t) => {
  const [post] = await posts(t, { title: 'How to use &lt;div&gt; tags' });
  assert.equal(post.title, 'How to use <div> tags');
});

test('each layer of escaping is decoded once', async (t) => {
  const [post] = await posts(t, {
    title: 'Write &amp;lt; or &amp;#32; or &#38;amp;',
    link: 'https://example.com/p?q=&amp;lt;',
    // Content is HTML inside XML: two layers, so three levels of escaping leave one.
    content: 'type &amp;amp;lt; to get &amp;lt;',
  });
  assert.equal(post.title, 'Write &lt; or &#32; or &amp;');
  assert.equal(post.link, 'https://example.com/p?q=&lt;');
  assert.equal(post.excerpt, 'type &lt; to get <');
});

test('CDATA contents are left as written', () => {
  assert.equal(decodeEntities('<![CDATA[a &amp; <b>]]> &amp; c'), 'a &amp; <b> & c');
});

test('numbers that are not characters become U+FFFD instead of throwing', async (t) => {
  const bad = ['&#0;', '&#x0;', '&#x110000;', '&#1114112;', '&#xD800;', '&#xDFFF;', `&#${'9'.repeat(400)};`];
  for (const ref of bad) assert.equal(decodeEntities(ref), '\uFFFD', ref);
  assert.equal(decodeEntities('&#x10FFFF;&#xD7FF;&#xE000;'), '\u{10FFFF}\uD7FF\uE000');
  assert.equal(decodeEntities('&#; &#x; &#xZZ; &#12'), '&#; &#x; &#xZZ; &#12');
  const [post] = await posts(t, { title: 'a&#x110000;b', content: '&amp;#xD800;' });
  assert.equal(post.title, 'a\uFFFDb');
  assert.equal(post.excerpt, '\uFFFD');
});

test('comment links are decoded too', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(`<feed>${entry({ link: 'https://example.com/c?a=1&amp;b=2', content: 'hi' })}</feed>`));
  const { comments } = await dispatch('get_post_comments', { url: '/r/test/comments/x/y/' });
  assert.equal(comments[0].link, 'https://example.com/c?a=1&b=2');
});

test('the server still starts directly and through a bin link', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reddit-rss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = path.join(__dirname, '..', 'server.js');
  const link = path.join(dir, 'reddit-rss-mcp');
  fs.symlinkSync(server, link);
  for (const script of [server, link]) {
    const run = spawnSync(process.execPath, [script], {
      input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(run.stdout, '{"jsonrpc":"2.0","id":1,"result":{}}\n', script);
    assert.equal(run.status, 0);
  }
});

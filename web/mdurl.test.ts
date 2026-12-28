import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marked } from 'marked';
import { urlEnd } from './mdurl.ts';

const html = (s: string) => new Marked({ gfm: true, breaks: true }, urlEnd).parseInline(s, { async: false });

test('a bare address in a message ends at punctuation outside ASCII, as every link finder ends it', () => {
  assert.equal(html('见 https://example.com/a，然后看'), '见 <a href="https://example.com/a">https://example.com/a</a>，然后看');
  assert.equal(html('https://example.com/路径。'), '<a href="https://example.com/%E8%B7%AF%E5%BE%84">https://example.com/路径</a>。');
  assert.equal(html('见 www.example.com」'), '见 <a href="http://www.example.com">www.example.com</a>」');
  assert.equal(html('https://example.com/a.，b'), '<a href="https://example.com/a">https://example.com/a</a>.，b');
  assert.equal(html('ver https://example.com/x।'), 'ver <a href="https://example.com/x">https://example.com/x</a>।');
});

test('letters of every script and ASCII stay in the address; marked keeps its own rules', () => {
  assert.equal(html('https://ja.wikipedia.org/wiki/東京 ok'), '<a href="https://ja.wikipedia.org/wiki/%E6%9D%B1%E4%BA%AC">https://ja.wikipedia.org/wiki/東京</a> ok');
  assert.equal(html('(https://example.com/a_(b))'), '(<a href="https://example.com/a_(b)">https://example.com/a_(b)</a>)');
  assert.equal(html('See https://example.com.'), 'See <a href="https://example.com">https://example.com</a>.');
  assert.equal(html("see https://example.com's page"), 'see <a href="https://example.com">https://example.com</a>&#39;s page');
  assert.equal(html('https://example.com/a`'), '<a href="https://example.com/a">https://example.com/a</a>`');
  assert.equal(html("https://example.com/Schindler's_List ok"), '<a href="https://example.com/Schindler&#39;s_List">https://example.com/Schindler&#39;s_List</a> ok');
  assert.equal(html('mail name@example.com，谢谢'), 'mail <a href="mailto:name@example.com">name@example.com</a>，谢谢');
});

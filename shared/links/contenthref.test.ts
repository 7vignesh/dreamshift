import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contentHref } from './contenthref.ts';

test('outside content keeps web, mail, phone and in-page links, nothing that reaches the app', () => {
  for (const ok of ['https://example.com/a', 'HTTP://example.com', ' mailto:jane@example.com', 'tel:+4930123', '#part-2']) assert.equal(contentHref(ok), true, ok);
  for (const no of ['taskdesk://chat/1', 'dreamshift://x', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'vbscript:x', '/local-browser/t/a.html', 'slack://open']) assert.equal(contentHref(no), false, no);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marked } from 'marked';
import { FORBID_ATTR, FORBID_TAGS, keptClasses, keptInput, textTags } from './mdclean.ts';

test('a message keeps a code block\'s language and the chat\'s own chips, no other class name', () => {
  assert.equal(keptClasses('language-bash'), 'language-bash');
  assert.equal(keptClasses('language-c++'), 'language-c++');
  assert.equal(keptClasses('img-ref pick-ref'), 'img-ref pick-ref');
  assert.equal(keptClasses('pick-ico'), 'pick-ico');
  // The app's own class names: an overlay over the whole window, a dialog, the sidebar.
  for (const c of ['lightbox', 'modal', 'side', 'chat-foot', 'md', 'language-', 'img-ref-x']) assert.equal(keptClasses(c), '', c);
  assert.equal(keptClasses('  lightbox   language-sh\tside '), 'language-sh');
  assert.equal(keptClasses(''), '');
});

test('of the form controls only a task list\'s check box stays', () => {
  assert.equal(keptInput('checkbox'), true);
  assert.equal(keptInput('CHECKBOX'), true);
  for (const t of ['password', 'text', 'submit', 'image', 'hidden', '', null]) assert.equal(keptInput(t), false, String(t));
});

test('styles and forms are on the lists md.tsx hands to the sanitizer', () => {
  for (const a of ['style', 'overflow', 'transform', 'role']) assert.ok(FORBID_ATTR.includes(a), a);
  for (const tag of ['style', 'form', 'button', 'textarea', 'select', 'dialog']) assert.ok(FORBID_TAGS.includes(tag), tag);
});

test('a <title> or <script> in a message shows as written and takes no text along, code keeps its tags (#7808)', () => {
  const md = new Marked({ gfm: true, breaks: true }, textTags);
  for (const [text, html] of [
    ['Why does the <title> tag show **twice**?', '<p>Why does the &lt;title> tag show <strong>twice</strong>?</p>'],
    ['<script> is old.\n\nRemove **it**', '<p>&lt;script> is old.</p>\n<p>Remove <strong>it</strong></p>'],
    ['<div>\n<textarea>a</textarea> <b>b</b>\n</div>', '<div>\n&lt;textarea>a&lt;/textarea> <b>b</b>\n</div>'],
    ['`<title>` and <kbd>K</kbd>', '<p><code>&lt;title&gt;</code> and <kbd>K</kbd></p>'],
    // After an inline <script> or <code>, marked passes the paragraph's text on as it is.
    ['<script> and <title then more\n\nNext para', '<p>&lt;script> and &lt;title then more</p>\n<p>Next para</p>'],
    ['a <code>x and <title y\n\nNext', '<p>a <code>x and &lt;title y</p>\n<p>Next</p>'],
    // An unclosed comment or processing instruction stays text; a closed comment stays markup.
    ['<?php echo 1;\n\nNext para', '&lt;?php echo 1;\n\nNext para'],
    ['<!-- hidden -->\nShown', '<!-- hidden -->\n<p>Shown</p>'],
  ]) assert.equal(md.parse(text, { async: false }).trim(), html, text);
});

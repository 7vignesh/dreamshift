import { test } from 'node:test';
import assert from 'node:assert/strict';

// No DOM in these tests: a tiny Element whose closest() matches by tag name, class or attribute along its parents.
class El {
  tagName: string;
  parent: El | null;
  cls: string;
  attrs: Record<string, string>;
  constructor(tagName: string, parent: El | null = null, cls = '', attrs: Record<string, string> = {}) {
    this.tagName = tagName;
    this.parent = parent;
    this.cls = cls;
    this.attrs = attrs;
  }
  matches(sel: string) {
    return sel.split(',').map((s) => s.trim()).some((s) => {
      if (s.startsWith('.')) return s.slice(1).split('.').every((c) => this.cls.split(' ').includes(c));
      const attr = /^\[([\w-]+)(?:=([\w-]+))?\]$/.exec(s);
      if (attr) return attr[1] in this.attrs && (attr[2] === undefined || this.attrs[attr[1]] === attr[2]);
      if (s.startsWith('[contenteditable]')) return 'contenteditable' in this.attrs && this.attrs.contenteditable !== 'false';
      return this.tagName.toLowerCase() === s;
    });
  }
  closest(sel: string): El | null {
    for (let e: El | null = this; e; e = e.parent) if (e.matches(sel)) return e;
    return null;
  }
}
(globalThis as any).Element = El;
const doc = { activeElement: null as El | null, querySelector: () => null };
(globalThis as any).document = doc;
const { escUsed, fieldKey, guardComposing, inField, inOverlay, isTyping, isWebKit, ownEsc } = await import('./typing.ts');

const body = new El('BODY');
const key = (target: El) => ({ target }) as unknown as Event;

test('Esc in a field that cancels by itself (data-own-esc) is the field\'s own, any other Esc or key is not', () => {
  const own = new El('INPUT', new El('DIV', body, 'issues-pg'), '', { 'data-own-esc': '' });
  const plain = new El('INPUT', body);
  const press = (k: string, target: El) => ownEsc({ key: k, target } as unknown as KeyboardEvent);
  assert.equal(press('Escape', own), true);
  assert.equal(press('Escape', plain), false);
  assert.equal(press('Enter', own), false);
});

test('text fields, selects, editable text and the terminal are fields', () => {
  for (const el of [new El('INPUT', body), new El('TEXTAREA', body), new El('SELECT', body), new El('DIV', body, '', { contenteditable: 'true' }), new El('SPAN', new El('DIV', body, 'term'))])
    assert.equal(inField(el as unknown as Element), true, el.tagName);
  assert.equal(inField(new El('DIV', body, '', { contenteditable: 'false' }) as unknown as Element), false);
  assert.equal(inField(new El('BUTTON', body) as unknown as Element), false);
  assert.equal(inField(null), false);
});

test('a key the preview passes on (target body, focus on its <webview> or iframe) is typing, not a shortcut', () => {
  for (const tag of ['WEBVIEW', 'IFRAME']) {
    doc.activeElement = new El(tag, body);
    assert.equal(isTyping(key(body)), true, tag);
    assert.equal(isTyping(), true, tag);
  }
});

test('a key on the page with nothing focused is a shortcut', () => {
  doc.activeElement = body;
  assert.equal(isTyping(key(body)), false);
  assert.equal(isTyping(key(new El('INPUT', body))), true);
});

test('a page shortcut leaves every key but Esc to the field being typed in (search, terminal), and has them all elsewhere', () => {
  const press = (k: string, target: El) => fieldKey({ key: k, target } as unknown as KeyboardEvent);
  doc.activeElement = body;
  for (const field of [new El('INPUT', body), new El('SPAN', new El('DIV', body, 'xterm'))]) {
    for (const k of ['2', 'n', 'Backspace', 'Enter']) assert.equal(press(k, field), true, k);
    assert.equal(press('Escape', field), false);
  }
  for (const k of ['2', 'n', 'Escape']) assert.equal(press(k, body), false, k);
});

test('a key inside an open dropdown, menu or popover belongs to it, not to the page keys', () => {
  doc.activeElement = null;
  const portal = new El('DIV', body, '', { 'data-radix-popper-content-wrapper': '' });
  const item = new El('DIV', new El('DIV', portal, '', { 'data-slot': 'select-content' }), '', { role: 'option' });
  assert.equal(inOverlay(key(item)), true);
  assert.equal(isTyping(key(item)), true);
  const menu = new El('DIV', new El('DIV', body, '', { 'data-slot': 'dropdown-menu-content' }));
  assert.equal(inOverlay(key(menu)), true);
  const picker = new El('BUTTON', new El('SPAN', body, 'select open'));
  assert.equal(inOverlay(key(picker)), true);
  assert.equal(inOverlay(key(new El('BUTTON', new El('SPAN', body, 'select')))), false);
  assert.equal(inOverlay(key(new El('BUTTON', body))), false);
  doc.activeElement = item;
  assert.equal(inOverlay(key(body)), true, 'the focus counts too');
  doc.activeElement = null;
  const trigger = new El('BUTTON', body, '', { role: 'combobox' });
  const press = (k: string) => ({ target: trigger, key: k }) as unknown as Event;
  assert.equal(inOverlay(press('Enter')), true, 'Enter opens the dropdown');
  assert.equal(inOverlay(press('ArrowDown')), true);
  assert.equal(inOverlay(press('j')), false, 'J still moves the page');
  assert.equal(inOverlay(press('Escape')), false);
  doc.activeElement = null;
});

// The guard as main.tsx starts it: a window that only keeps its listeners, and keys that count what stopped them.
function guarded(webkit = false) {
  const on: Record<string, (e: any) => void> = {};
  let capture: unknown;
  guardComposing({ addEventListener: (type: string, fn: (e: any) => void, c: unknown) => ((on[type] = fn), (capture = c)) }, webkit);
  const press = (k: { key: string; isComposing?: boolean; keyCode?: number; target?: El; timeStamp?: number }) => {
    const e = { target: new El('INPUT', body), timeStamp: 0, ...k, stopped: 0, prevented: 0, stopImmediatePropagation: () => void e.stopped++, preventDefault: () => void e.prevented++ };
    on.keydown(e);
    return e;
  };
  const end = (timeStamp: number) => on.compositionend?.({ timeStamp });
  return { press, end, capture: () => capture };
}

test('a key the input method is composing with is its own: no handler of the app gets it', () => {
  const { press, capture } = guarded();
  assert.equal(capture(), true, 'capture phase on the window: before every other handler');
  for (const k of ['Escape', 'Enter', 'Tab', 'ArrowDown']) {
    const e = press({ key: k, isComposing: true, keyCode: 229 });
    assert.equal(e.stopped, 1, k);
    assert.equal(e.prevented, 0, `${k} still reaches the input method`);
  }
});

test('keys outside a composition reach the app, and the terminal keeps its composing keys', () => {
  const { press } = guarded();
  for (const k of ['Escape', 'Enter', 'j']) assert.equal(press({ key: k, isComposing: false, keyCode: 13 }).stopped, 0, k);
  // Android's on-screen keyboards send key code 229 for nearly every key, also outside a composition: those pass.
  for (const k of ['Enter', 'Unidentified']) assert.equal(press({ key: k, isComposing: false, keyCode: 229 }).stopped, 0, k);
  // xterm.js reads the keys of a composition itself.
  for (const cls of ['xterm', 'term']) assert.equal(press({ key: 'Enter', isComposing: true, keyCode: 229, target: new El('TEXTAREA', new El('DIV', body, cls)) }).stopped, 0, cls);
});

test('Safari: the Enter that confirms a composition right after compositionend is still the input method\'s', () => {
  const safari = guarded(true);
  safari.end(1000);
  assert.equal(safari.press({ key: 'Enter', isComposing: false, keyCode: 229, timeStamp: 1002 }).stopped, 1);
  assert.equal(safari.press({ key: 'Enter', isComposing: false, keyCode: 13, timeStamp: 1500 }).stopped, 0, 'a later Enter sends');
  // Chrome on Android ends Gboard's word right before a real Enter: that Enter sends.
  const android = guarded(false);
  android.end(1000);
  assert.equal(android.press({ key: 'Enter', isComposing: false, keyCode: 229, timeStamp: 1002 }).stopped, 0);
});

test('only WebKit without Blink counts as Safari', () => {
  assert.equal(isWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), true);
  assert.equal(isWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1'), true);
  assert.equal(isWebKit('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), false);
  assert.equal(isWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Dreamshift Chrome/138.0 Electron/37.0 Safari/537.36'), false);
});

test('a used Escape is used up: no default (Safari stays in full screen), no other listener, no bubbling past a React handler', () => {
  const win = new EventTarget();
  let later = false;
  win.addEventListener('keydown', (e) => escUsed(e));
  win.addEventListener('keydown', () => void (later = true));
  const e = new Event('keydown', { cancelable: true });
  win.dispatchEvent(e);
  assert.equal(e.defaultPrevented, true);
  assert.equal(later, false);
  const calls: string[] = [];
  escUsed({ preventDefault: () => calls.push('default'), stopPropagation: () => calls.push('bubble') });
  assert.deepEqual(calls, ['default', 'bubble']);
});

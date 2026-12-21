import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { WIDGET_CSP, commentsText, embedAspect, fileName, isPage, readWidgetMsg, widgetDoc, widgetVersions } from './widget.ts';

const t = { ink: '#111', muted: '#555', line: '#ddd', surface: '#fff', soft: '#eee', accent: '#46a', add: '#0a0', del: '#a00', font: 'Inter', dark: false };

test('the frame blocks the network and carries the theme and the bridge', () => {
  const doc = widgetDoc('<b>Hi</b>', 'w1', t);
  assert.ok(doc.includes(WIDGET_CSP));
  assert.match(WIDGET_CSP, /default-src 'none'/);
  assert.ok(!/connect-src/.test(WIDGET_CSP));
  // The only hosts: Google Fonts (styles and font files), nothing for scripts, images or fetch.
  assert.deepEqual([...WIDGET_CSP.matchAll(/https:\/\/[^ ;]+/g)].map((m) => m[0]).sort(), ['https://fonts.googleapis.com', 'https://fonts.gstatic.com']);
  assert.match(WIDGET_CSP, /script-src 'unsafe-inline';/);
  assert.ok(doc.includes('--ink:#111'));
  assert.ok(doc.includes('"w1"'));
  assert.ok(doc.endsWith('<body><b>Hi</b></body></html>'));
  // The CSP meta comes before the agent's HTML.
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<b>Hi</b>'));
});

test('messages: only the frame id, height capped, prompt trimmed', () => {
  assert.equal(readWidgetMsg({ dreamshiftWidget: 'other', height: 300 }, 'w1'), null);
  assert.deepEqual(readWidgetMsg({ dreamshiftWidget: 'w1', height: 5000 }, 'w1'), { height: 640 });
  assert.deepEqual(readWidgetMsg({ dreamshiftWidget: 'w1', height: 3 }, 'w1'), { height: 40 });
  assert.deepEqual(readWidgetMsg({ dreamshiftWidget: 'w1', prompt: '  Explain this  ' }, 'w1'), { prompt: 'Explain this' });
  assert.equal(readWidgetMsg({ dreamshiftWidget: 'w1', prompt: '   ' }, 'w1'), null);
  assert.equal(readWidgetMsg('x', 'w1'), null);
});

test('a whole page keeps its own styles, gets the CSP first, and shows in a fixed shape', () => {
  const page = '<!doctype html><html lang="de"><head><meta name="taskdesk-embed-aspect" content="4:3"><style>body{color:red}</style></head><body><h1>Entwürfe</h1></body></html>';
  assert.equal(isPage(page), true);
  assert.equal(isPage('<div>Hi</div>'), false);
  assert.equal(isPage('<!-- x -->\n<html><body>x</body></html>'), true);
  const doc = widgetDoc(page, 'w2', t);
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('body{color:red}'));
  assert.ok(!doc.includes('padding:16px'));
  assert.ok(doc.includes('"w2"'));
  assert.equal(embedAspect(page), '4:3');
  assert.equal(embedAspect(page, '1:1'), '1:1');
  assert.equal(embedAspect('<html><body></body></html>'), '16:9');
  assert.equal(embedAspect('<html><head><meta name="conductor-embed-aspect" content="2:1"></head></html>'), '2:1');
  assert.equal(embedAspect('<html><head><meta name="taskdesk-embed-aspect" content="3:7"></head></html>'), '16:9');
  assert.equal(embedAspect('<b>small</b>'), null);
  // A page without <head> still gets the CSP before its content.
  const bare = widgetDoc('<html><body><p>x</p></body></html>', 'w3', t);
  assert.ok(bare.indexOf('Content-Security-Policy') < bare.indexOf('<p>x</p>'));
  // <header> must never match <head>: CSP lands inside <head>...</head>, not inside <header>.
  const withHeader = widgetDoc('<!doctype html><html><body><header>Hi</header></body></html>', 'w4', t);
  assert.match(withHeader, /<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"[\s\S]*<\/head><body><header>Hi<\/header><\/body><\/html>$/);
  assert.ok(withHeader.includes('<header>Hi</header>'));
});

test('a whole page gets the CSP in its real <head>, never inside a comment, a script or an attribute', () => {
  const csp = '<meta http-equiv="Content-Security-Policy"';
  // A <head> inside a leading comment: the CSP would be commented out (#3093).
  const commented = widgetDoc('<!doctype html><!-- <head> --><html><head></head><body><img src="https://example.com/x"></body></html>', 'w5', t);
  assert.ok(commented.startsWith('<!doctype html><!-- <head> --><html><head><meta charset="utf-8">' + csp), commented.slice(0, 120));
  // A page without <head> whose script names one: the CSP goes before the body, not into the script.
  const script = widgetDoc('<html><body><script>var s="<head>"</script></body></html>', 'w7', t);
  assert.ok(script.startsWith('<html><head><meta charset="utf-8">' + csp), script.slice(0, 120));
  assert.ok(script.endsWith('<body><script>var s="<head>"</script></body></html>'));
});

test('comments: a picked element from the frame, and the text for the reply box', () => {
  assert.deepEqual(readWidgetMsg({ dreamshiftWidget: 'w1', picked: { n: 2, label: 'button "OK"', x: 10, y: 20 } }, 'w1'), { picked: { n: 2, label: 'button "OK"', x: 10, y: 20 } });
  assert.equal(readWidgetMsg({ dreamshiftWidget: 'w1', picked: { n: 'x', label: 'a', x: 1, y: 1 } }, 'w1'), null);
  assert.equal(readWidgetMsg({ dreamshiftWidget: 'w2', picked: { n: 1, label: 'a', x: 1, y: 1 } }, 'w1'), null);
  assert.equal(commentsText('Entwürfe', []), '');
  assert.equal(commentsText('Entwürfe', [{ n: 1, label: 'div "Retry payment"', text: ' make it amber ' }, { n: 2, label: 'button "OK"', text: '  ' }]), 'Comments on "Entwürfe":\n1. div "Retry payment": make it amber');
  assert.equal(fileName('Felix-Hinweis (nur Admins): vier Entwürfe'), 'felix-hinweis-nur-admins-vier-entwurfe.html');
  assert.equal(fileName('***'), 'visual.html');
});

test('versions: the widgets with the same title, oldest first, without rewound ones', () => {
  const ev = (id: string, at: number, title: string, extra: Record<string, unknown> = {}) => ({ id, at, kind: 'activity', act: 'widget', title, html: `<b>${id}</b>`, ...extra });
  const events = [ev('a', 1, 'Designs'), { id: 'm', at: 2, kind: 'assistant' }, ev('b', 3, 'Other'), ev('c', 4, 'Designs', { aspect: '4:3' }), ev('d', 5, 'Designs', { hidden: 'rewound' })];
  assert.deepEqual(widgetVersions(events, 'Designs').map((v) => v.id), ['a', 'c']);
  assert.equal(widgetVersions(events, 'Designs')[1].aspect, '4:3');
});

test('bridge: clicking another element while a draft note is empty reuses pin 1, and clicking a pin ignores it', () => {
  const doc = widgetDoc('<button>First</button><button>Second</button>', 'w1', t);
  const script = /<script>([\s\S]*?)<\/script>/.exec(doc)?.[1];
  assert.ok(script);

  type El = {
    tagName: string;
    className: string;
    textContent: string;
    innerText?: string;
    style: Record<string, string>;
    children: El[];
    parent: El | null;
    classList: { add(c: string): void; remove(c: string): void };
    appendChild(child: El): void;
    remove(): void;
    getAttribute(): null;
    getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; height: number };
    closest(sel: string): El | null;
  };
  const makeEl = (tag: string, text = ''): El => {
    const classes = new Set<string>();
    const el: El = {
      tagName: tag.toUpperCase(),
      get className() {
        return [...classes].join(' ');
      },
      set className(v: string) {
        classes.clear();
        for (const c of v.split(/\s+/).filter(Boolean)) classes.add(c);
      },
      textContent: text,
      innerText: text,
      style: {},
      children: [],
      parent: null,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
      appendChild(child) {
        child.parent = el;
        el.children.push(child);
      },
      remove() {
        if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
      },
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 90, bottom: 50, height: 30 }),
      closest(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        for (let cur: El | null = el; cur; cur = cur.parent) {
          if (cls && cur.className.split(/\s+/).includes(cls)) return cur;
        }
        return null;
      },
    };
    return el;
  };

  const head = makeEl('head');
  const body = makeEl('body');
  const first = makeEl('button', 'First');
  const second = makeEl('button', 'Second');
  body.appendChild(first);
  body.appendChild(second);

  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const posted: Record<string, unknown>[] = [];
  const parentWin = { postMessage: (m: Record<string, unknown>) => posted.push(m) };
  const ctx: Record<string, unknown> = {
    window: {},
    parent: parentWin,
    scrollX: 0,
    scrollY: 0,
    ResizeObserver: class {
      observe() {}
    },
    document: { documentElement: makeEl('html'), head, body, createElement: (tag: string) => makeEl(tag) },
    addEventListener(type: string, fn: (e: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
  };
  vm.runInNewContext(script, ctx);

  const send = (data: Record<string, unknown>, source: unknown = parentWin) => {
    for (const fn of listeners.get('message') ?? []) fn({ source, data });
  };
  const click = (target: El) => {
    for (const fn of listeners.get('click') ?? []) {
      fn({ target, clientX: 30, clientY: 25, preventDefault() {}, stopPropagation() {} });
    }
  };
  const pinsInDom = () => body.children.filter((c) => c.className.includes('td-pin'));

  send({ dreamshiftWidget: 'w1', pick: true });
  click(first);
  assert.equal(pinsInDom().length, 1);
  assert.deepEqual(readWidgetMsg(posted.at(-1), 'w1'), { picked: { n: 1, label: 'button "First"', x: 30, y: 25 } });

  // Empty note left open: clicking Second replaces the abandoned pin 1 instead of jumping to pin 2.
  click(second);
  assert.equal(pinsInDom().length, 1);
  assert.equal(String(pinsInDom()[0].children[0]?.textContent), '1');
  assert.deepEqual(readWidgetMsg(posted.at(-1), 'w1'), { picked: { n: 1, label: 'button "Second"', x: 30, y: 25 } });

  // Clicking on the pin badge itself or on empty document/body background is ignored.
  const countBefore = posted.length;
  click(pinsInDom()[0].children[0]);
  click(body);
  click((ctx.document as { documentElement: El }).documentElement);
  assert.equal(posted.length, countBefore);
  assert.equal(pinsInDom().length, 1);

  // Once the user types into pin 1's note (draft cleared to 0), clicking First keeps pin 1 and creates pin 2.
  send({ dreamshiftWidget: 'w1', draft: 0 });
  click(first);
  assert.equal(pinsInDom().length, 2);
  assert.deepEqual(readWidgetMsg(posted.at(-1), 'w1'), { picked: { n: 2, label: 'button "First"', x: 30, y: 25 } });
});

test('messages: a long prompt and picked label keep whole emoji at their limits', () => {
  const prompt = readWidgetMsg({ dreamshiftWidget: 'w1', prompt: `${'p'.repeat(3999)}\u{1F600}tail` }, 'w1');
  assert.deepEqual(prompt, { prompt: 'p'.repeat(3999) });
  const picked = readWidgetMsg({ dreamshiftWidget: 'w1', picked: { n: 1, label: `${'l'.repeat(79)}\u{1F600}tail`, x: 1, y: 2 } }, 'w1');
  assert.deepEqual(picked, { picked: { n: 1, label: 'l'.repeat(79), x: 1, y: 2 } });
});

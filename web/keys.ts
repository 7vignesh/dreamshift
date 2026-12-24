// Keys on Windows and Linux. The app writes its key hints the Mac's way (⌘K, ⇧⌘I, ⌥⌘L, ⌃⌥R) in many places: keycaps
// (<kbd>), tooltips (data-tip), the ⌘K palette and the ? help. Outside the Mac they read as Ctrl+K, Ctrl+Shift+I,
// Ctrl+Alt+L, Ctrl+Alt+R: `keyText` translates one text, `localizeKeys` keeps every <kbd> and hint attribute of the
// page translated (also what React draws later), so a new hint needs nothing extra. The handlers take Ctrl where the
// Mac takes ⌘ through `modKey`. Tested in keys.test.ts.

/** The Mac (and iPhone/iPad, whose keyboards have ⌘). Everything else uses Ctrl. */
export const isMacLike = (ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent) => /Mac|iPhone|iPad|iPod/.test(ua);

const IS_MAC = isMacLike();

/** ⌘ on the Mac, Ctrl elsewhere: the key that holds an app shortcut (⌘K / Ctrl+K). */
export const modKey = (e: { metaKey: boolean; ctrlKey: boolean }, mac = IS_MAC) => (mac ? e.metaKey : e.ctrlKey);

/** `modKey` without the other one: ⌘ but not ⌃ on the Mac, Ctrl but not ⊞ elsewhere. For a shortcut whose key the
 *  system also uses with both held: ⌃⌘F is the Mac's Enter Full Screen (the item macOS adds to the desktop app's menu),
 *  which only gets the key when the page leaves it alone; Ctrl+F alone is forward one character in a Mac text field. */
export const onlyModKey = (e: { metaKey: boolean; ctrlKey: boolean }, mac = IS_MAC) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

/**
 * A character typed with AltGr, which Windows reports with Ctrl and Alt held: "\\", "@" or "€" on a German keyboard,
 * "ą" on a Polish one. It is text, not a Ctrl shortcut. Ctrl+Alt with a plain letter or digit stays a shortcut.
 */
export function altGrText(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; getModifierState?: (k: string) => boolean }, mac = IS_MAC): boolean {
  if (mac || e.metaKey || e.key.length !== 1) return false;
  return !!e.getModifierState?.('AltGraph') || (e.ctrlKey && e.altKey && !/^[a-z0-9]$/i.test(e.key));
}

/** ⌘\\ (Ctrl+\\), the right panel. Not with Alt: on Windows, AltGr+ß types "\\" on a German keyboard as Ctrl+Alt+"\\". */
export const isPanelKey = (e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, mac = IS_MAC) => modKey(e, mac) && !e.altKey && e.key === '\\';

/** 1–9 for a number key, else null: the digit it types, or its position (`e.code`) where the number row types other
 *  characters without Shift (AZERTY: & é "). */
export function numberKey(e: { key: string; code: string }): number | null {
  const digit = /^[1-9]$/.exec(e.key)?.[0] ?? /^Digit([1-9])$/.exec(e.code)?.[1];
  return digit ? Number(digit) : null;
}

const NAME: Record<string, string> = { '⌃': 'Ctrl', '⌘': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };
const ORDER = ['Ctrl', 'Alt', 'Shift'];

/**
 * A text with Mac key symbols the way Windows writes keys: "⇧⌘I" → "Ctrl+Shift+I", "⌘[ / ⌘]" → "Ctrl+[ / Ctrl+]",
 * a lone "⌘" → "Ctrl". Modifiers in Windows' order (Ctrl, Alt, Shift), ⌃ and ⌘ both Ctrl. Other text stays as it is;
 * on the Mac (mac = true) nothing changes.
 */
export function keyText(text: string, mac = IS_MAC): string {
  if (mac || !/[⌃⌘⌥⇧]/.test(text)) return text;
  // Modifiers may stand apart ("⌥ ⌘ L", the palette's way); "⌘-click" stays one word ("Ctrl-click"); "⌘," is the
  // settings key when nothing follows the comma.
  return text.replace(/((?:[⌃⌘⌥⇧] ?)+)(,(?=$|\)|\s·)|[^\s⌃⌘⌥⇧·,()]*)/g, (_m, mods: string, key: string) => {
    const names = [...new Set([...mods.replace(/ /g, '')].map((c) => NAME[c]))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    const head = names.join('+');
    const spaced = mods.endsWith(' ');
    // "hold ⌘ to see numbers": a word after a lone modifier and a space goes on with the sentence, it is no key.
    if (!key || (spaced && /^\p{L}{2,}/u.test(key))) return head + (spaced ? ' ' : '') + key;
    return key.startsWith('-') ? `${head}${key}` : `${head}+${key}`;
  });
}

const ATTRS = ['data-tip', 'title', 'aria-label', 'placeholder'];
const MAC_KEY = /[⌃⌘⌥⇧]/;
/** Text that is the person's or an agent's own (Markdown, code, fields): never translated. */
const SKIP = '.md, .markdown, pre, code, textarea, [contenteditable]';

function fixAttrs(el: Element) {
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (v && /[⌃⌘⌥⇧]/.test(v)) {
      const t = keyText(v);
      if (t !== v) el.setAttribute(a, t);
    }
  }
}

function fixText(node: Text) {
  const v = node.data;
  if (!/[⌃⌘⌥⇧]/.test(v)) return;
  const t = keyText(v);
  if (t !== v) node.data = t;
}

const inKbd = (n: Node) => !!n.parentElement?.closest('kbd');

function fixTree(root: Element) {
  if (root.matches('kbd') || root.closest('kbd')) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) fixText(walk.currentNode as Text);
  }
  fixAttrs(root);
  for (const el of root.querySelectorAll('kbd, [data-tip], [title], [aria-label], [placeholder]')) {
    fixAttrs(el);
    if (el.tagName === 'KBD') {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) fixText(walk.currentNode as Text);
    }
  }
}

/**
 * Outside the Mac: translate the key hints of the page now and whenever React draws or changes one. Translated text
 * has no Mac symbols left, so the observer's own changes end there. Markdown (an agent's or a person's text) is
 * left alone. Does nothing on the Mac.
 */
export function localizeKeys(root: Element = document.body, mac = IS_MAC): () => void {
  if (mac || typeof MutationObserver === 'undefined') return () => {};
  const skip = (n: Node) => !!(n instanceof Element ? n : n.parentElement)?.closest(SKIP);
  fixTree(root);
  // Cheap tests first: most records (streamed chat text, React's attribute updates) carry no Mac key symbol at all, and
  // a parent with many added children is looked up once per batch, not once per child.
  const obs = new MutationObserver((list) => {
    const skipped = new Map<Node, boolean>();
    const skipOf = (n: Node) => {
      let v = skipped.get(n);
      if (v === undefined) skipped.set(n, (v = skip(n)));
      return v;
    };
    for (const m of list) {
      if (m.type === 'attributes') {
        const v = (m.target as Element).getAttribute(m.attributeName ?? '');
        if (v && MAC_KEY.test(v) && !skipOf(m.target)) fixAttrs(m.target as Element);
      } else if (m.type === 'characterData') {
        if (MAC_KEY.test((m.target as Text).data) && inKbd(m.target) && !skipOf(m.target)) fixText(m.target as Text);
      } else if (m.addedNodes.length && !skipOf(m.target)) {
        for (const n of m.addedNodes) {
          if (n instanceof Element) {
            if (!n.matches(SKIP)) fixTree(n);
          } else if (n instanceof Text && MAC_KEY.test(n.data) && inKbd(n)) fixText(n);
        }
      }
    }
  });
  obs.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  return () => obs.disconnect();
}

const ARIA_MOD: Record<string, (mac: boolean) => string> = { '⌃': () => 'Control', '⌘': (mac) => (mac ? 'Meta' : 'Control'), '⌥': () => 'Alt', '⇧': () => 'Shift' };
const ARIA_MOD_ORDER = ['Control', 'Alt', 'Shift', 'Meta'];
const ARIA_KEY: Record<string, string> = { '↵': 'Enter', esc: 'Escape', '↑': 'ArrowUp', '↓': 'ArrowDown', '←': 'ArrowLeft', '→': 'ArrowRight', '⌫': 'Backspace', '⇥': 'Tab', space: 'Space' };

/**
 * A key hint the app shows ("⇧⌘I", "⌘↵", "esc", "E", 3) as the value of aria-keyshortcuts ("Shift+Meta+I" on the
 * Mac, "Control+Shift+I" elsewhere; "Escape", "E", "3"), so a control whose key cap is hidden from screen readers
 * (`<Kbd hint>`) still tells them its key. Modifiers first (Control, Alt, Shift, Meta), then the key as
 * KeyboardEvent.key names it. Nothing (undefined) for no hint (false, null, ""), a modifier alone or text that is no
 * single key ("1–9", a sequence like the palette's "G T" or "⇧ D, I"): then the attribute is left out. Modifiers
 * may stand apart ("⇧ ⌘ E", the palette's way). Tested in keys.test.ts.
 */
export function ariaKeys(hint: string | number | false | null | undefined, mac = IS_MAC): string | undefined {
  if (hint === false || hint === null || hint === undefined) return undefined;
  const m = /^((?:(?:[⌃⌘⌥⇧]|Ctrl\+) ?)*)(.+)$/.exec(String(hint).trim());
  if (!m) return undefined;
  const mods = [...new Set([...m[1].replace(/Ctrl\+/g, '⌃').replace(/ /g, '')].map((c) => ARIA_MOD[c](mac)))].sort((a, b) => ARIA_MOD_ORDER.indexOf(a) - ARIA_MOD_ORDER.indexOf(b));
  const raw = m[2];
  const key = ARIA_KEY[raw] ?? ARIA_KEY[raw.toLowerCase()] ?? ([...raw].length === 1 && !/[⌃⌘⌥⇧\s–-]/.test(raw) ? raw.toUpperCase() : /^F(?:[1-9]|1[0-2])$/.test(raw) ? raw : '');
  return key ? [...mods, key].join('+') : undefined;
}

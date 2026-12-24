import { test } from "node:test";
import assert from "node:assert/strict";
import { altGrText, ariaKeys, isMacLike, isPanelKey, keyText, modKey, numberKey, onlyModKey } from "./keys.ts";
import { eventInit, parseStep } from "./keymap.ts";

test("keyText: Mac symbols read the Windows way, the Mac keeps them", () => {
  const win = (s: string) => keyText(s, false);
  assert.equal(win("⌘K"), "Ctrl+K");
  assert.equal(win("⇧⌘I"), "Ctrl+Shift+I");
  assert.equal(win("⌘⇧Y"), "Ctrl+Shift+Y");
  assert.equal(win("⌥⌘L"), "Ctrl+Alt+L");
  assert.equal(win("⌃⌥R"), "Ctrl+Alt+R");
  assert.equal(win("⌘↵"), "Ctrl+↵");
  assert.equal(win("⌘\\"), "Ctrl+\\");
  assert.equal(win("⌘,"), "Ctrl+,");
  assert.equal(win("⌘"), "Ctrl");
  assert.equal(win("⇧"), "Shift");
  assert.equal(win("⌥ ⌘ L"), "Ctrl+Alt+L");
  assert.equal(win("⌘[ / ⌘]   or   ⌘← / ⌘→"), "Ctrl+[ / Ctrl+]   or   Ctrl+← / Ctrl+→");
  assert.equal(win("Send them to this chat’s agent · ⌘↵"), "Send them to this chat’s agent · Ctrl+↵");
  assert.equal(win("⌘K → Model"), "Ctrl+K → Model");
  assert.equal(win("⇧1 – ⇧9, then ⇧↵"), "Shift+1 – Shift+9, then Shift+↵");
  assert.equal(win("⌥1–9"), "Alt+1–9");
  assert.equal(win("⌘-click opens it here"), "Ctrl-click opens it here");
  assert.equal(win("Details panel (⌘\\)"), "Details panel (Ctrl+\\)");
  assert.equal(win("no keys here"), "no keys here");
  assert.equal(keyText("⇧⌘I", true), "⇧⌘I");
});

test("modKey: ⌘ on the Mac, Ctrl elsewhere", () => {
  assert.equal(modKey({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(modKey({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(modKey({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(modKey({ metaKey: true, ctrlKey: false }, false), false);
});

test("numberKey: the digit typed, or the key's position on a layout that types digits with Shift", () => {
  assert.equal(numberKey({ key: "1", code: "Digit1" }), 1);
  assert.equal(numberKey({ key: "&", code: "Digit1" }), 1, "AZERTY");
  assert.equal(numberKey({ key: "ç", code: "Digit9" }), 9, "AZERTY");
  assert.equal(numberKey({ key: "4", code: "Numpad4" }), 4);
  assert.equal(numberKey({ key: "à", code: "Digit0" }), null);
  assert.equal(numberKey({ key: "a", code: "KeyQ" }), null);
});

test("isMacLike: Mac, iPhone and iPad have ⌘; Windows, Linux and Android do not", () => {
  assert.ok(isMacLike("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Electron/45.5.0"));
  assert.ok(isMacLike("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"));
  assert.ok(!isMacLike("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Electron/45.5.0"));
  assert.ok(!isMacLike("Mozilla/5.0 (X11; Linux x86_64)"));
  assert.ok(!isMacLike("Mozilla/5.0 (Linux; Android 15)"));
});

test("keyText: ⌘, is the settings key at the end, a comma after a key is punctuation", () => {
  assert.equal(keyText("Settings · ⌘,", false), "Settings · Ctrl+,");
  assert.equal(keyText("(⌘,)", false), "(Ctrl+,)");
  assert.equal(keyText("⌘K, then a word", false), "Ctrl+K, then a word");
});

test("ariaKeys: a key hint as aria-keyshortcuts, ⌘ is Meta on the Mac and Control elsewhere", () => {
  const mac = (h: Parameters<typeof ariaKeys>[0]) => ariaKeys(h, true);
  const win = (h: Parameters<typeof ariaKeys>[0]) => ariaKeys(h, false);
  assert.equal(mac("E"), "E");
  assert.equal(mac("e"), "E");
  assert.equal(mac(3), "3");
  assert.equal(mac("⇧U"), "Shift+U");
  assert.equal(mac("⌘↵"), "Meta+Enter");
  assert.equal(win("⌘↵"), "Control+Enter");
  assert.equal(mac("⇧⌘I"), "Shift+Meta+I");
  assert.equal(win("⇧⌘I"), "Control+Shift+I");
  assert.equal(mac("⌘⇧J"), "Shift+Meta+J", "the order of the symbols does not matter");
  assert.equal(mac("⌃⌥R"), "Control+Alt+R");
  assert.equal(win("Ctrl+3"), "Control+3", "ModelPicker writes Ctrl+ itself off the Mac");
  assert.equal(mac("⇧↵"), "Shift+Enter");
  assert.equal(mac("⌥↵"), "Alt+Enter");
  for (const esc of ["esc", "Esc"]) assert.equal(mac(esc), "Escape");
  assert.equal(mac("↑"), "ArrowUp");
  assert.equal(mac("→"), "ArrowRight");
  assert.equal(mac("?"), "?");
  assert.equal(mac("/"), "/");
  assert.equal(mac("⌘,"), "Meta+,");
  assert.equal(mac("⌘\\"), "Meta+\\");
  assert.equal(mac("F5"), "F5");
  assert.equal(mac("⇧ ⌘ E"), "Shift+Meta+E", "the palette writes modifiers apart");
  assert.equal(win("⌥ ⌘ L"), "Control+Alt+L");
});

test("ariaKeys: no attribute for no hint, a modifier alone or text that is no single key", () => {
  for (const h of [undefined, null, false, "", "  ", "⇧", "⌘", "1–9", "Open", "J K", "G T", "⇧ D, I"] as Parameters<typeof ariaKeys>[0][]) assert.equal(ariaKeys(h, true), undefined, String(h));
});

test("AltGr characters are typing, not Ctrl shortcuts (Windows reports AltGr as Ctrl+Alt)", () => {
  const k = (key: string, m: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {}) => ({ key, ctrlKey: false, altKey: false, metaKey: false, ...m });
  const altGr = { ctrlKey: true, altKey: true };
  // German "\\", "@", "€" and Polish "ą"
  for (const key of ["\\", "@", "€", "ą"]) assert.equal(altGrText(k(key, altGr), false), true, key);
  assert.equal(altGrText({ ...k("2", altGr), getModifierState: (s) => s === "AltGraph" }, false), true);
  assert.equal(altGrText(k("d", altGr), false), false, "Ctrl+Alt+D stays a shortcut");
  assert.equal(altGrText(k("2", altGr), false), false, "Ctrl+Alt+2 stays a shortcut");
  assert.equal(altGrText(k("a", { ctrlKey: true }), false), false);
  assert.equal(altGrText(k("Enter", altGr), false), false);
  assert.equal(altGrText(k("@", altGr), true), false, "the Mac has no AltGr");

  assert.equal(isPanelKey(k("\\", { ctrlKey: true }), false), true);
  assert.equal(isPanelKey(k("\\", { metaKey: true }), true), true);
  assert.equal(isPanelKey(k("\\", altGr), false), false, "AltGr+ß types a backslash");
});

test("onlyModKey: ⌘ alone on the Mac (⌃⌘F is full screen), Ctrl alone elsewhere", () => {
  assert.equal(onlyModKey({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(onlyModKey({ metaKey: true, ctrlKey: true }, true), false);
  assert.equal(onlyModKey({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(onlyModKey({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(onlyModKey({ metaKey: true, ctrlKey: true }, false), false);
});

test("onlyModKey: a rebound find key's synthetic ⌘F still counts", () => {
  for (const mac of [true, false]) {
    const init = eventInit(parseStep("⌘F")!, mac);
    assert.equal(onlyModKey({ metaKey: !!init.metaKey, ctrlKey: !!init.ctrlKey }, mac), true);
  }
});

test("keyText: a word after a lone modifier and a space is the sentence going on, not the key", () => {
  assert.equal(keyText("Open your first to ninth chat or Bot (hold ⌘ to see numbers)", false), "Open your first to ninth chat or Bot (hold Ctrl to see numbers)");
  assert.equal(keyText("(⌘ gedrückt halten für Nummern)", false), "(Ctrl gedrückt halten für Nummern)");
  // The palette's spaced hints stay keys.
  assert.equal(keyText("⌥ ⌘ L", false), "Ctrl+Alt+L");
  assert.equal(keyText("⇧ D", false), "Shift+D");
});

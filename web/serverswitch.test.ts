import { test } from "node:test";
import assert from "node:assert/strict";
import { browserView, encodeHandover, handoverTrust, entryFor, forget, mergeStores, normalizeAddress, readStore, serverSwitchIndex, switchHref, takeHandover, withHere } from "./serverswitch.ts";

test("serverSwitchIndex: Ctrl+Alt+1-9 (Meta+Alt on the Mac), not AltGr digits", () => {
  const k = (key: string, code: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; getModifierState: (s: string) => boolean }> = {}) => ({
    key, code, ctrlKey: true, metaKey: false, altKey: true, shiftKey: false, ...mods,
  });
  assert.equal(serverSwitchIndex(k("7", "Digit7")), 7);
  assert.equal(serverSwitchIndex(k("7", "Digit7", { ctrlKey: false, metaKey: true })), 7);
  assert.equal(serverSwitchIndex(k("{", "Digit7")), null); // German AltGr+7
  assert.equal(serverSwitchIndex(k("7", "Digit7", { getModifierState: (s: string) => s === "AltGraph" })), null);
  assert.equal(serverSwitchIndex(k("7", "Digit7", { shiftKey: true })), null);
  assert.equal(serverSwitchIndex(k("0", "Digit0")), null);
  assert.equal(serverSwitchIndex(k("7", "Digit7", { altKey: false })), null);
});

test("normalizeAddress: https by default, the origin only, no other schemes or credentials", () => {
  assert.equal(normalizeAddress(" home.example.com/settings "), "https://home.example.com");
  assert.equal(normalizeAddress("http://192.0.2.10:5270/"), "http://192.0.2.10:5270");
  assert.equal(normalizeAddress("HTTPS://Home.Example.com:443"), "https://home.example.com");
  assert.throws(() => normalizeAddress(""));
  assert.throws(() => normalizeAddress("ftp://example.com"));
  assert.throws(() => normalizeAddress("https://me:pw@example.com"));
});

test("readStore: broken text, wrong shapes and bad addresses give what is usable", () => {
  assert.deepEqual(readStore(null), []);
  assert.deepEqual(readStore("{nope"), []);
  assert.deepEqual(readStore('{"a":1}'), []);
  assert.deepEqual(readStore(JSON.stringify([{ url: "https://a.example.com", name: "A" }, { url: "javascript:alert(1)" }, 5, { url: "https://a.example.com:443" }])), [
    { id: "https://a.example.com", name: "A", host: "a.example.com", url: "https://a.example.com" },
  ]);
});

test("withHere: this origin is always in the list, a known name fills in", () => {
  const one = withHere([], "https://a.example.com");
  assert.deepEqual(one, [entryFor("https://a.example.com")]);
  const named = withHere(one, "https://a.example.com", "Home");
  assert.equal(named[0].name, "Home");
  assert.equal(withHere(named, "https://a.example.com")[0].name, "Home");
});

test("mergeStores: theirs join at the end, mine keep their place and names", () => {
  const mine = [entryFor("https://a.example.com", "Mine A"), entryFor("https://b.example.com")];
  const theirs = [entryFor("https://b.example.com", "B"), entryFor("https://a.example.com", "Their A"), entryFor("https://c.example.com", "C")];
  assert.deepEqual(
    mergeStores(mine, theirs).map((s) => [s.host, s.name]),
    [["a.example.com", "Mine A"], ["b.example.com", "B"], ["c.example.com", "C"]],
  );
});

test("the fragment hand-over: encode with where it comes from, take it out, keep the rest of the fragment", () => {
  const list = [entryFor("https://a.example.com", "Bürö ✓"), entryFor("http://192.0.2.10:5270")];
  const href = switchHref(list[1], list, "https://a.example.com");
  assert.ok(href.startsWith("http://192.0.2.10:5270/#td-servers="));
  const got = takeHandover(`#x=1&${encodeHandover(list, "https://a.example.com")}`);
  assert.deepEqual(got, { from: "https://a.example.com", list, hash: "#x=1" });
  assert.deepEqual(takeHandover(`#${encodeHandover(list, "https://a.example.com")}`)?.hash, "");
  assert.equal(takeHandover("#settings"), null);
  assert.equal(takeHandover(""), null);
  assert.deepEqual(takeHandover("#td-servers=%%%"), { from: null, list: [], hash: "" });
});

test("handoverTrust: only our own switch from a listed server; a known one merges, a new one asks, a stranger's link never", () => {
  const a = entryFor("https://a.example.com");
  const evil = entryFor("https://evil.example.net");
  const got = takeHandover(`#${encodeHandover([a, entryFor("https://b.example.com")], "https://a.example.com")}`);
  assert.equal(handoverTrust(got, "https://a.example.com/", [a]), "merge");
  assert.equal(handoverTrust(got, "https://a.example.com/", []), "ask");
  // Another page links here with a list naming a server: its referrer is not that server.
  assert.equal(handoverTrust(got, "https://evil.example.net/", [a]), "ignore");
  assert.equal(handoverTrust(got, "", [a]), "ignore");
  // A page lists itself and links here: it is the referrer, but not one of mine, so the person is asked.
  const own = takeHandover(`#${encodeHandover([evil], "https://evil.example.net")}`);
  assert.equal(handoverTrust(own, "https://evil.example.net/", []), "ask");
  // `from` not in the list it sends: never.
  const odd = takeHandover(`#${encodeHandover([entryFor("https://b.example.com")], "https://a.example.com")}`);
  assert.equal(handoverTrust(odd, "https://a.example.com/", [a]), "ignore");
  assert.equal(handoverTrust(null, "https://a.example.com/", [a]), "ignore");
});

test("browserView and forget: this origin current, never forgotten", () => {
  const list = [entryFor("https://a.example.com", "Dreamshift"), entryFor("https://b.example.com", "Dreamshift"), entryFor("https://c.example.com")];
  assert.deepEqual(browserView(list, "https://b.example.com"), {
    current: "https://b.example.com",
    list: [
      { id: "https://a.example.com", name: "Dreamshift (a.example.com)", host: "a.example.com", current: false },
      { id: "https://b.example.com", name: "Dreamshift (b.example.com)", host: "b.example.com", current: true },
      { id: "https://c.example.com", name: "c.example.com", host: "c.example.com", current: false },
    ],
  });
  assert.equal(forget(list, "https://b.example.com", "https://b.example.com").length, 3);
  assert.deepEqual(forget(list, "https://b.example.com", "https://a.example.com").map((s) => s.host), ["b.example.com", "c.example.com"]);
});

test("entryFor keeps a long server name whole at 80 characters", () => {
  const e = entryFor("https://home.example.com", `${"n".repeat(79)}\u{1F600}tail`);
  assert.equal(e.name, "n".repeat(79));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { chatOnScreen, parseRoute, settingsSection, routeHash, type Route } from "./route.ts";

test("every route survives a round trip through its address", () => {
  const all: Route[] = [
    { page: "home" },
    { page: "settings", section: "phone" },
    { page: "welcome" },
    { page: "todos" },
    { page: "inbox" },
    { page: "inbox", thread: "a1b2c3" },
    { page: "snippets" },
    { page: "later" },
    { page: "design" },
    { page: "project", id: "project-abc" },
    { page: "workflows" },
    { page: "bots" },
    { page: "hire" },
    { page: "hire", template: "inbox" },
    { page: "bot", id: "t_abc123" },
  ];
  for (const r of all) assert.deepEqual(parseRoute(routeHash(r)), r);
});

test("one-key shortcuts of a chat work only while that chat is on screen", () => {
  for (const page of ["home", "settings"] as const) assert.equal(chatOnScreen(page), true, page);
  for (const page of ["todos", "later", "workflows", "inbox", "project"] as const) assert.equal(chatOnScreen(page), false, page);
  assert.equal(chatOnScreen("home", true), false, "New chat covers the chat behind it");
});

test("#/issues opens the To-dos page", () => {
  assert.deepEqual(parseRoute("#/issues"), { page: "todos" });
  assert.equal(routeHash(parseRoute("#/issues")), "#/todos");
});

test("old #settings= links open their section", () => {
  assert.deepEqual(parseRoute("#settings=accounts"), { page: "settings", section: "accounts" });
});

test("the old iPhone section address opens the phone app section", () => {
  for (const h of ["#settings=iphone", "#/settings/iphone"]) assert.deepEqual(parseRoute(h), { page: "settings", section: "phone" }, h);
  assert.equal(routeHash(parseRoute("#settings=iphone")), "#/settings/phone");
});

test("Settings without a section opens General", () => {
  assert.deepEqual(parseRoute("#/settings"), { page: "settings", section: "general" });
});

test("unknown or odd addresses are home", () => {
  for (const h of ["", "#", "#foo", "#/nope", "#/setup/x", "#/bots/a/b", "#/todos/x", "#/inbox/a/b", "#/later/x", "#/design/x", "#/workflows/x", "#/scheduled/x", "#/bots/%3Cscript%3E", "#/bots/%E0%A4%A"]) assert.deepEqual(parseRoute(h), { page: "home" }, h);
});

test("Scheduled has its own address; the old Workflows address still opens it", () => {
  assert.deepEqual(parseRoute("#/scheduled"), { page: "workflows" });
  assert.deepEqual(parseRoute("#/workflows"), { page: "workflows" });
  assert.equal(routeHash({ page: "workflows" }), "#/scheduled");
});

test("the old Settings › GitHub address opens the GitHub row's detail in Connectors (until 2027-06-30)", () => {
  for (const h of ["#settings=github", "#/settings/github"]) assert.deepEqual(parseRoute(h), { page: "settings", section: "connector-github" }, h);
  assert.equal(routeHash(parseRoute("#/settings/github")), "#/settings/connector-github");
  // The old address is kept for a few releases only: remove it (and this test) after 2027-06-30.
  assert.ok(Date.now() < Date.parse("2027-07-01"), "remove the github → connector-github alias in web/route.ts now");
});

test("an agent's #/settings/<section> link names its section (it opens Settings beside the chat, issue #1127)", () => {
  assert.equal(settingsSection("#/settings/whatsapp"), "whatsapp");
  assert.equal(settingsSection("#/settings/iphone"), "phone");
  assert.equal(settingsSection("#/settings"), "general");
  for (const u of [undefined, "", "/preview/abc/", "https://example.com/#/settings/whatsapp", "#/settingsx", "#/todos", "#/settings/<b>"])
    assert.equal(settingsSection(u), null, String(u));
});

test("the old Home IP and Network exit per site addresses open Residential IP (until 2027-06-30)", () => {
  for (const h of ["#/settings/home-ip", "#/settings/browser-sites"]) assert.deepEqual(parseRoute(h), { page: "settings", section: "residential-ip" }, h);
  // The old addresses are kept for a few releases only: remove them (and this test) after 2027-06-30.
  assert.ok(Date.now() < Date.parse("2027-07-01"), "remove the home-ip/browser-sites → residential-ip aliases in web/route.ts now");
});

test('settings aliases preserve section names inherited from Object.prototype', () => {
  for (const section of ['constructor', 'toString', '__proto__']) {
    const hash = `#/settings/${section}`;
    assert.deepEqual(parseRoute(hash), { page: 'settings', section });
    assert.equal(routeHash(parseRoute(hash)), hash);
  }
  assert.deepEqual(parseRoute('#settings=constructor'), { page: 'settings', section: 'constructor' });
});

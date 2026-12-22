import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SHARE_HREF, previewUrlHere, routeLink, shareLink, shareUrlHere } from "./netlinks.ts";

const { cases } = JSON.parse(fs.readFileSync(new URL("./netlinks.cases.json", import.meta.url), "utf8"));

for (const c of cases)
  test(`routeLink: ${c.name}`, () => {
    assert.deepEqual(routeLink(c.url, c.ctx), c.want);
  });

test("shareLink is the app's deep link", () => {
  assert.equal(shareLink("0123456789abcdef"), "taskdesk://netshare/0123456789abcdef");
});

test("shareUrlHere: the desktop app on the Dreamshift network opens the share's own origin on its proxy", () => {
  assert.equal(shareUrlHere("0123456789abcdef", "/", "http://127.0.0.1:23456"), "http://0123456789abcdef.share.localhost:23456/");
  assert.equal(shareUrlHere("0123456789abcdef", "/a?b=1", "http://localhost:5270"), "http://0123456789abcdef.share.localhost:5270/a?b=1");
  assert.equal(shareUrlHere("0123456789abcdef", "/", "http://dreamshift.localhost:5270"), "http://0123456789abcdef.share.localhost:5270/");
});

test("shareUrlHere: elsewhere the server's /s/ path on this origin", () => {
  assert.equal(shareUrlHere("0123456789abcdef", "/", "https://Box.Example.com"), "https://box.example.com/s/0123456789abcdef/");
});

test("previewUrlHere: share links of any form become this page's address, other links stay", () => {
  const o = "http://127.0.0.1:23456";
  assert.equal(previewUrlHere("taskdesk://netshare/0123456789abcdef", o), "http://0123456789abcdef.share.localhost:23456/");
  assert.equal(previewUrlHere("/s/0123456789abcdef/x", "https://Box.Example.com"), "https://box.example.com/s/0123456789abcdef/x");
  assert.equal(previewUrlHere("https://example.com/", o), "https://example.com/");
  assert.equal(previewUrlHere("/preview/abc/index.html", o), "/preview/abc/index.html");
});

test("SHARE_HREF: the chat keeps share links only", () => {
  assert.ok(SHARE_HREF.test("taskdesk://netshare/0123456789abcdef"));
  assert.ok(SHARE_HREF.test("taskdesk://netshare/0123456789abcdef/app?x=1"));
  assert.ok(SHARE_HREF.test("taskdesk://netshare/0123456789abcdef?tab=1"));
  assert.ok(SHARE_HREF.test("taskdesk://netshare/0123456789abcdef#top"));
  assert.ok(SHARE_HREF.test("taskdesk://share/0123456789abcdef/app?x=1"));
  assert.ok(SHARE_HREF.test("dreamshift://netshare/0123456789abcdef"));
  assert.ok(SHARE_HREF.test("dreamshift://share/0123456789abcdef"));
  assert.ok(!SHARE_HREF.test("taskdesk://join?control=https://example.com"));
  assert.ok(!SHARE_HREF.test("taskdesk://setup?c=x"));
  assert.ok(!SHARE_HREF.test("javascript:alert(1)"));
});

test("the preview allowlist is the same in the web and the desktop app", async () => {
  const { PREVIEW_OK } = await import("./links.ts");
  const main = fs.readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
  const m = /const WEBVIEW_OK =\s*\/(.+)\/;\n/.exec(main);
  assert.ok(m, "WEBVIEW_OK in electron/main.cjs");
  assert.equal(m[1], PREVIEW_OK.source);
  assert.ok(PREVIEW_OK.test("http://0123456789abcdef.share.localhost:23456/"));
  assert.ok(!PREVIEW_OK.test("http://evil.share.localhost:23456/"));
});

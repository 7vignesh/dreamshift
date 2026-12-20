// An agent's Settings page for its chat (`ui` open_local_browser "#/settings/<section>"): the cases the web shares with
// the phone apps (settingsask.cases.json; iOS SettingsAskTests, Android SettingsAskTest). The web reads the section
// (`settingsSection`) and opens it beside the chat; the phones open the page the cases name over the chat.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { settingsSection } from "./route.ts";

type Page = { name: string; url: string; section: string | null; page: string | null };
type Spec = { pages: Page[]; open: { name: string; want: boolean }[] };
const read = (f: string) => fs.readFileSync(new URL(f, import.meta.url), "utf8");
const spec = JSON.parse(read("./settingsask.cases.json")) as Spec;
const tree = JSON.parse(read("./settings.cases.json")) as { sections: { id: string }[] };

test("settingsSection: the shared cases", () => {
  assert.ok(spec.pages.length >= 20);
  for (const c of spec.pages) assert.equal(settingsSection(c.url), c.section, c.name);
});

test("every page the phones open is a section of the shared Settings (or the profile)", () => {
  const ids = new Set([...tree.sections.map((s) => s.id), "profile"]);
  for (const c of spec.pages) if (c.page !== null) assert.ok(ids.has(c.page), `${c.name}: ${c.page} is no Settings section`);
  // Every section of the spec opens itself on a phone.
  for (const s of tree.sections) assert.ok(spec.pages.some((c) => c.url === `#/settings/${s.id}` && c.page === s.id), `no case for ${s.id}`);
});

test("every section the web can open has a case, so the phones know where it opens", () => {
  const ids = [...(read("./Settings.tsx").match(/export type SettingsId =([^;]+);/)?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length > 20);
  for (const id of [...ids, "add-phone"]) assert.ok(spec.pages.some((c) => c.section === id), `no case for the web's section ${id}`);
});

test("the open rule has cases for both answers", () => {
  assert.ok(spec.open.some((c) => c.want) && spec.open.some((c) => !c.want));
});

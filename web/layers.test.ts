// Layers (z-index): what opens over the app always shows on top of what was open before.
//
// The rule: everything that opens over the app (popovers, menus, selects, dialogs and their scrim, the ⓘ card, the
// lightbox, the big QR code, the link choice) sits on ONE layer, --z-float, in a portal on <body>. Among equals the
// browser stacks by document order, and a portal is added to the end of <body> when it opens: whatever opened last
// is on top, also when it opens from inside another one (a link in an ⓘ card, a select in a dialog, a dialog over
// the tour). Separate layers per kind broke that whenever a lower kind opened from a higher one (a link's choice
// under the ⓘ card, the setup's selects under the tour).
//
// Order of the layers (design/tokens.json): the app's own screens and bars (--z-sticky … --z-top, or a small number)
// < --z-float < --z-toast (toasts, the demo bar) < --z-tooltip (the hover pill only: it never takes a click).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const walk = (dir: string, ext: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "i18n" ? [] : walk(rel, ext);
    return e.name.endsWith(ext) && !e.name.includes(".test.") ? [rel] : [];
  });
const tokens = JSON.parse(read("design/tokens.json")).static as Record<string, string>;
const Z = Object.fromEntries(Object.entries(tokens).filter(([k]) => k.startsWith("z-")).map(([k, v]) => [k, Number(v)]));
const cssFiles = walk("web", ".css").filter((f) => f !== "web/tokens.css");
const tsxFiles = walk("web", ".tsx");
const noComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

/** Every CSS rule (selector list, z-index value) with its file, nested @media blocks included. */
const zRules = cssFiles.flatMap((file) => {
  const css = noComments(read(file));
  return [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].flatMap((m) => {
    const z = /(?:^|;|\s)z-index\s*:\s*([^;]+)/.exec(m[2]);
    return z ? [{ file, sel: m[1].trim(), z: z[1].trim(), line: css.slice(0, m.index).split("\n").length }] : [];
  });
});
const where = (r: { file: string; line: number; sel: string }) => `${r.file}:${r.line} ${r.sel}`;
const isFloat = (z: string) => z === "var(--z-float)";

test("the layers keep their order", () => {
  assert.deepEqual(Object.keys(Z).sort((a, b) => Z[a] - Z[b]), ["z-sticky", "z-dropdown", "z-overlay", "z-top", "z-float", "z-toast", "z-tooltip"]);
});

test("every z-index is a layer of the tokens or sits below the floating layer", () => {
  const bad: string[] = [];
  for (const r of zRules) {
    for (const [, name] of r.z.matchAll(/var\(--(z-[a-z]+)\)/g)) if (!(name in Z)) bad.push(`${where(r)}: unknown layer --${name}`);
    const n = /^-?\d+$/.test(r.z) ? Number(r.z) : null;
    if (n !== null && n >= Z["z-float"]) bad.push(`${where(r)}: ${n} is at or above --z-float; use a layer token`);
    if (r.z.includes("--z-tooltip") && !/\.tip-pill\b|^@utility /.test(r.sel)) bad.push(`${where(r)}: --z-tooltip is only for the hover pill (.tip-pill), which never takes a click`);
  }
  assert.deepEqual(bad, []);
});

test("Tailwind z- classes in the components are layers of the tokens", () => {
  const utilities = new Set([...read("web/tailwind.css").matchAll(/@utility (z-[a-z]+)/g)].map((m) => m[1]));
  for (const u of utilities) assert.ok(u in Z, `tailwind.css: @utility ${u} is not a token`);
  const bad: string[] = [];
  for (const file of tsxFiles) {
    const text = read(file);
    for (const m of text.matchAll(/["'`\s(]z-(\[[^\]]*\]|\d+|[a-z]+)(?=["'`\s)])/g)) {
      const name = `z-${m[1]}`;
      if (name === "z-index") continue;
      if (!utilities.has(name)) bad.push(`${file}:${text.slice(0, m.index).split("\n").length} ${name}`);
    }
  }
  assert.deepEqual(bad, [], "a z- class that is not a layer utility (Tailwind's own z-50 or z-[…] bypass the layers)");
});

test("the shared parts that open in a portal are on the floating layer", () => {
  for (const file of walk("web/components/ui", ".tsx")) {
    let text = read(file);
    if (!/\.Portal\b/.test(text)) continue;
    if (/\bmenuContent\b/.test(text) && !file.endsWith("/dropdown-menu.tsx")) text += read("web/components/ui/dropdown-menu.tsx"); // the menus share its classes
    const want = file.endsWith("/tooltip.tsx") ? "z-tooltip" : "z-float";
    const used = [...text.matchAll(/["'`\s]z-([a-z]+)(?=["'`\s])/g)].map((m) => `z-${m[1]}`);
    assert.ok(used.includes(want), `${file}: its content must carry ${want}`);
    assert.deepEqual(used.filter((u) => u !== want), [], `${file}: a portal's content only takes ${want}`);
  }
});

/** The static class names of an element's className="…" or className={`…`}. */
const classesOf = (attr: string) => attr.replace(/\$\{[^}]*\}/g, " ").split(/\s+/).filter((c) => /^[a-z][\w-]*$/i.test(c));
/** CSS rules whose last compound names the class and set a z-index. */
const rulesFor = (cls: string) => zRules.filter((r) => r.sel.split(",").some((s) => new RegExp(`\\.${cls}(?![\\w-])[^\\s>+~]*$`).test(s.trim())));

test("everything else that opens over the app is on the floating layer too", () => {
  const roots = new Set(["scrim"]); // the frame dialog (web/surface.tsx) and SendTiming's picker
  const PORTALED = /<(Popover|DropdownMenu|DropdownMenuSub|ContextMenu|ContextMenuSub|Select|Dialog|AlertDialog)Content\b([^>]*?)className=(?:"([^"]*)"|\{`([^`]*)`\})/g;
  for (const file of tsxFiles) {
    const text = read(file);
    for (const m of text.matchAll(PORTALED)) for (const c of classesOf(m[3] ?? m[4] ?? "")) roots.add(c);
    for (const m of text.matchAll(/createPortal\(\s*<\w+[^>]*?className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
      const first = classesOf(m[1] ?? m[2] ?? "")[0];
      assert.ok(first, `${file}: a createPortal root needs a class`);
      assert.ok(rulesFor(first).some((r) => isFloat(r.z)), `${file}: .${first} opens in a portal, so its CSS needs z-index: var(--z-float)`);
      roots.add(first);
    }
  }
  const bad = [...roots].flatMap((c) => rulesFor(c).filter((r) => !isFloat(r.z) && !/^-?\d$/.test(r.z)).map((r) => `${where(r)}: z-index ${r.z}`));
  assert.deepEqual(bad, [], "a surface that opens over the app must stay on var(--z-float), or a later one opens under it");
  assert.ok(rulesFor("scrim").some((r) => isFloat(r.z)), ".scrim must be on var(--z-float)");
});

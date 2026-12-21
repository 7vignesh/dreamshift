import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_FILES, chatPath, closeFile, filterPaths, foldersTo, groupHits, openFile, readOpen, readQuery, takeFileLine } from "./filetree.ts";

test("readQuery: names by words, ? for text, empty for nothing", () => {
  assert.deepEqual(readQuery("  "), { kind: "none" });
  assert.deepEqual(readQuery("App  TSX"), { kind: "name", words: ["app", "tsx"] });
  assert.deepEqual(readQuery("? useState "), { kind: "text", text: "useState" });
  assert.deepEqual(readQuery("?"), { kind: "none" });
});

test("filterPaths: every word, own name first, then shorter", () => {
  const paths = ["web/App.tsx", "web/apps/list.ts", "server/app.ts", "docs/x.md"];
  assert.deepEqual(filterPaths(paths, ["app"]), ["web/App.tsx", "server/app.ts", "web/apps/list.ts"]);
  assert.deepEqual(filterPaths(paths, ["web", "tsx"]), ["web/App.tsx"]);
  // A Turkish İ in a file's name counts as i, as in the sidebar search (find.ts): "istanbul" finds it.
  assert.deepEqual(readQuery("İSTANBUL"), { kind: "name", words: ["istanbul"] });
  assert.deepEqual(filterPaths(["src/İstanbul.ts", "src/plain.ts"], ["istanbul"]), ["src/İstanbul.ts"]);
});

test("groupHits keeps the files' order", () => {
  const g = groupHits([{ path: "b", line: 1 }, { path: "a", line: 2 }, { path: "b", line: 3 }]);
  assert.deepEqual(g.map((x) => [x.path, x.hits.length]), [["b", 2], ["a", 1]]);
});

test("foldersTo", () => {
  assert.deepEqual(foldersTo("a/b/c.ts"), ["a", "a/b"]);
  assert.deepEqual(foldersTo("c.ts"), []);
});

test("open and close files", () => {
  let s = openFile(NO_FILES, "a.ts");
  s = openFile(s, "b.ts", 12);
  assert.deepEqual(s, { open: ["a.ts", "b.ts"], active: "b.ts", line: { number: 12 } });
  s = openFile(s, "a.ts");
  assert.deepEqual(s, { open: ["a.ts", "b.ts"], active: "a.ts" });
  assert.deepEqual(closeFile(s, "a.ts"), { open: ["b.ts"], active: "b.ts" });
  assert.deepEqual(closeFile({ open: ["a", "b", "c"], active: "c" }, "c"), { open: ["a", "b"], active: "b" });
  assert.deepEqual(closeFile({ open: ["a"], active: "a" }, "a"), { open: [], active: null });
});

test("readOpen drops broken values", () => {
  assert.deepEqual(readOpen(null), NO_FILES);
  assert.deepEqual(readOpen({ open: ["a", "a", 3, ""], active: "x" }), { open: ["a"], active: "a" });
});

test("chatPath: paths of the folder, with lines; not commands, URLs or words", () => {
  const cwd = "/home/u/proj";
  assert.deepEqual(chatPath("web/App.tsx", cwd), { path: "web/App.tsx" });
  assert.deepEqual(chatPath("web/App.tsx:120", cwd), { path: "web/App.tsx", line: 120 });
  assert.deepEqual(chatPath("./a.md:3:7", cwd), { path: "a.md", line: 3 });
  assert.deepEqual(chatPath("README.md", cwd), { path: "README.md" });
  assert.deepEqual(chatPath("/home/u/proj/server/x.ts:9", cwd), { path: "server/x.ts", line: 9 });
  assert.deepEqual(chatPath(".github/workflows/ci.yml", cwd), { path: ".github/workflows/ci.yml" });
  assert.equal(chatPath("/etc/passwd", cwd), null);
  assert.equal(chatPath("/home/u/project2/a.ts", cwd), null);
  assert.equal(chatPath("pnpm test", cwd), null);
  assert.equal(chatPath("https://example.com/a.js", cwd), null);
  assert.equal(chatPath("useState", cwd), null);
  assert.equal(chatPath("1.5", cwd), null);
  assert.equal(chatPath("../x.ts", cwd), null);
  assert.equal(chatPath("~/.zshrc", cwd), null);
  assert.equal(chatPath("a/b", cwd), null);
});

test("chatPath: route folders and files of Next.js, SvelteKit, Remix and TanStack Router are paths", () => {
  const cwd = "/home/u/proj";
  assert.deepEqual(chatPath("app/(marketing)/about/page.tsx", cwd), { path: "app/(marketing)/about/page.tsx" });
  assert.deepEqual(chatPath("src/routes/(app)/+page.svelte:12", cwd), { path: "src/routes/(app)/+page.svelte", line: 12 });
  assert.deepEqual(chatPath("app/(.)photo/[id]/page.tsx", cwd), { path: "app/(.)photo/[id]/page.tsx" });
  assert.deepEqual(chatPath("app/routes/posts.$postId.tsx", cwd), { path: "app/routes/posts.$postId.tsx" });
  assert.deepEqual(chatPath("src/routes/$postId.tsx", cwd), { path: "src/routes/$postId.tsx" });
  assert.deepEqual(chatPath("app/blog/[...slug]/page.tsx", cwd), { path: "app/blog/[...slug]/page.tsx" });
  // Shell words and calls stay code.
  for (const s of ["$HOME/x.ts", "$(pwd)/a.ts", "fn(a.ts)", "(a.ts)", "app/(a/b.ts", "app/x$.ts", "app/$(pwd)/a.ts", "app/`x`/a.ts", "app/(a;b)/c.ts"]) assert.equal(chatPath(s, cwd), null, s);
});

test("chatPath: a range of lines opens at its first line", () => {
  const cwd = "/home/u/proj";
  assert.deepEqual(chatPath("web/App.tsx:120-135", cwd), { path: "web/App.tsx", line: 120 });
  assert.equal(chatPath("web/App.tsx:120-", cwd), null);
});

test("closing a background file preserves the active file's line target", () => {
  const files = openFile(openFile(NO_FILES, "background.ts"), "active.ts", 42);
  assert.deepEqual(closeFile(files, "background.ts"), { open: ["active.ts"], active: "active.ts", line: { number: 42 } });
  assert.deepEqual(closeFile(files, "active.ts"), { open: ["background.ts"], active: "background.ts" });
});

test("a repeated click requests a fresh jump and a consumed jump does not replay", () => {
  const first = openFile(NO_FILES, "notes.md", 42);
  const second = openFile(first, "notes.md", 42);
  assert.notStrictEqual(first.line, second.line);
  assert.strictEqual(takeFileLine(second, first.line!), second);
  assert.deepEqual(takeFileLine(second, second.line!), { open: ["notes.md"], active: "notes.md" });
});

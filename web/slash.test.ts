import { test } from "node:test";
import assert from "node:assert/strict";
import { commandText, isAgentCommand, matchSlash, parseSlash, shownCommands, slashAction, slashList, slashQuery } from "./slash.ts";

const session = shownCommands(
  [
    { name: "compact", description: "Clear history but keep a summary", argumentHint: "<optional instructions>", builtin: true },
    { name: "review", description: "Review a pull request", argumentHint: "", builtin: true },
    { name: "deploy", description: "Deploy the app (project)", argumentHint: "[env]" },
    { name: "vim", description: "Toggle vim mode", builtin: true },
    { name: "plugin:skill", description: "A plugin skill" },
    { name: "two words", description: "cannot be typed" },
    { name: "deploy", description: "dupe" },
  ],
  ["vim"],
);

test("the session's list: terminal commands, names with a space and repeats are left out", () => {
  assert.deepEqual(session.map((c) => c.name), ["compact", "review", "deploy", "plugin:skill"]);
});

test("the menu: Dreamshift's buttons first, then the session's commands A-Z; defaults before a session", () => {
  const list = slashList(session);
  assert.equal(list[0].name, "compact");
  assert.ok(list.some((s) => s.name === "clear"));
  assert.ok(list.find((s) => s.name === "model")?.own);
  const rest = list.filter((s) => !s.own).map((s) => s.name);
  assert.deepEqual(rest, ["deploy", "plugin:skill", "review"]);
  assert.equal(list.find((s) => s.name === "compact")?.argumentHint, "<optional instructions>");
  assert.ok(slashList(null).some((s) => s.name === "init" && s.run.kind === "agent"));
});

test("typing: only '/' and a name opens the menu; matches by name start, alias, then text", () => {
  assert.equal(slashQuery("/"), "");
  assert.equal(slashQuery("/mo"), "mo");
  assert.equal(slashQuery("/model x"), null);
  assert.equal(slashQuery("hi /model"), null);
  const list = slashList(session);
  assert.equal(matchSlash("mo", list)[0].name, "model");
  assert.equal(matchSlash("cost", list)[0].name, "usage");
  assert.equal(matchSlash("dep", list)[0].name, "deploy");
  assert.ok(matchSlash("pull request", list).some((s) => s.name === "review"));
  assert.deepEqual(matchSlash("zzz", list), []);
  assert.ok(!matchSlash("re", list).some((s) => s.name === "usage"));
});

test("sending: a mapped command runs in Dreamshift; /compact with instructions and other commands go to the agent", () => {
  const list = slashList(session);
  assert.deepEqual(parseSlash("/review 123"), { name: "review", args: "123" });
  assert.equal(parseSlash("no command"), null);
  // A Chinese or Japanese keyboard's full-width name is the same command; its arguments stay as typed.
  assert.deepEqual(parseSlash("／ｒｅｖｉｅｗ １２３"), { name: "review", args: "１２３" });
  assert.equal(commandText("／ｃｏｍｐａｃｔ 要点，保留"), "/compact 要点，保留");
  assert.equal(commandText("不是命令／ｘ"), "不是命令／ｘ");
  assert.equal(slashAction("／ｍｏｄｅｌ", list)?.slash.name, "model");
  assert.equal(slashAction("/model", list)?.slash.name, "model");
  assert.equal(slashAction("/Model", list)?.slash.name, "model");
  assert.equal(slashAction("/cost", list)?.slash.name, "usage");
  assert.equal(slashAction("/COST", list)?.slash.name, "usage");
  assert.equal(slashAction("/clear", list)?.slash.run.kind, "clear");
  assert.equal(slashAction("/CLEAR", list)?.slash.run.kind, "clear");
  assert.equal(slashAction("/compact", list)?.slash.name, "compact");
  assert.equal(slashAction("/COMPACT", list)?.slash.name, "compact");
  assert.equal(slashAction("/compact keep the API notes", list), null);
  assert.equal(slashAction("/COMPACT keep the API notes", list), null);
  assert.equal(slashAction("/review 12", list), null);
  assert.equal(slashAction("/tmp is full", list), null);
});

test("the server sends a known command to the agent as typed; other text starting with / stays a message", () => {
  assert.equal(isAgentCommand("/deploy staging", session), true);
  assert.equal(isAgentCommand("/Deploy staging", session), true);
  assert.equal(isAgentCommand("/compact keep X", session), true);
  assert.equal(isAgentCommand("/COMPACT keep X", session), true);
  assert.equal(isAgentCommand("/tmp is full", session), false);
  assert.equal(isAgentCommand("/init", null), true);
  assert.equal(isAgentCommand("/INIT", null), true);
});

test("an MCP prompt whose name ends in ' (MCP)' is recognized as the session's command", () => {
  const list = shownCommands([{ name: "mcp__demo__ask (MCP)", description: "Ask the demo server" }]);
  assert.deepEqual(parseSlash("/mcp__demo__ask (MCP)"), { name: "mcp__demo__ask (MCP)", args: "" });
  assert.equal(isAgentCommand("/mcp__demo__ask (MCP)", list), true);
  assert.equal(isAgentCommand("/mcp__demo__ask (MCP) briefly", list), true);
});

test("a command named with letters outside English opens the menu and is recognized", () => {
  const list = shownCommands([{ name: "düzelt", description: "Fix it" }]);
  assert.equal(slashQuery("/dü"), "dü");
  assert.deepEqual(matchSlash("dü", slashList(list)).map((s) => s.name), ["düzelt"]);
  assert.deepEqual(parseSlash("/düzelt bir şey"), { name: "düzelt", args: "bir şey" });
});

test("shownCommands keeps a long description and argument hint whole at their limits", () => {
  const [c] = shownCommands([{ name: "x", description: `${"d".repeat(199)}\u{1F600}tail`, argumentHint: `${"h".repeat(79)}\u{1F600}tail` }]);
  assert.equal(c.description, "d".repeat(199));
  assert.equal(c.argumentHint, "h".repeat(79));
});

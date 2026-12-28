import assert from "node:assert/strict";
import test from "node:test";
import { emojiChar, inline, onlyEmoji, parseMrkdwn, placeOf } from "./slackview.ts";

test("inline: bold, italic, strike, code, nested", () => {
  assert.deepEqual(inline("a *bold* _it_ ~gone~ `x*y*`"), [
    { k: "text", text: "a " },
    { k: "b", kids: [{ k: "text", text: "bold" }] },
    { k: "text", text: " " },
    { k: "i", kids: [{ k: "text", text: "it" }] },
    { k: "text", text: " " },
    { k: "s", kids: [{ k: "text", text: "gone" }] },
    { k: "text", text: " " },
    { k: "code", text: "x*y*" },
  ]);
  assert.deepEqual(inline("*_both_*"), [{ k: "b", kids: [{ k: "i", kids: [{ k: "text", text: "both" }] }] }]);
  // No style inside words or with spaces next to the marker; snake_case stays.
  assert.deepEqual(inline("2*3*4 and snake_case_name and * not *"), [{ k: "text", text: "2*3*4 and snake_case_name and * not *" }]);
});

test("inline: Slack's entities", () => {
  assert.deepEqual(inline("hi <@U1> in <#C1|general> <!here> <!subteam^S1|@devs>"), [
    { k: "text", text: "hi " },
    { k: "user", id: "U1" },
    { k: "text", text: " in " },
    { k: "channel", id: "C1", name: "general" },
    { k: "text", text: " " },
    { k: "special", label: "@here" },
    { k: "text", text: " " },
    { k: "special", label: "@devs" },
  ]);
  assert.deepEqual(inline("<https://x.example/a?b=1&amp;c=2|the *docs*>"), [{ k: "link", href: "https://x.example/a?b=1&c=2", kids: [{ k: "text", text: "the " }, { k: "b", kids: [{ k: "text", text: "docs" }] }] }]);
  assert.deepEqual(inline("<mailto:a@example.com|a@example.com>"), [{ k: "link", href: "mailto:a@example.com", kids: [{ k: "text", text: "a@example.com" }] }]);
  assert.deepEqual(inline("<tel:+4930123>"), [{ k: "link", href: "tel:+4930123", kids: [{ k: "text", text: "+4930123" }] }]);
  // Never a link with another scheme.
  assert.deepEqual(inline("<javascript:alert(1)|click>"), [{ k: "text", text: "click" }]);
  assert.deepEqual(inline("<!date^1392734382^{date}|Feb 18, 2014>"), [{ k: "text", text: "Feb 18, 2014" }]);
  assert.deepEqual(inline("1 &lt; 2 &amp;&amp; 3 &gt; 2"), [{ k: "text", text: "1 < 2 && 3 > 2" }]);
});

test("inline: emoji with skin tones", () => {
  assert.deepEqual(inline("ok :thumbsup::skin-tone-3: :party-parrot:"), [
    { k: "text", text: "ok " },
    { k: "emoji", name: "thumbsup", skin: 3, text: ":thumbsup::skin-tone-3:" },
    { k: "text", text: " " },
    { k: "emoji", name: "party-parrot", text: ":party-parrot:" },
  ]);
  const map = { wave: "👋", "skin-tone-3": "🏼" };
  assert.equal(emojiChar(map, "wave", 3), "👋🏼");
  assert.equal(emojiChar(map, "nope"), null);
});

test("inline: a :Word: that is no emoji keeps its text as written", () => {
  // Looked up in lower case, shown as written when nothing has the name ("Foo::Bar::Baz.new" stays as it is).
  const kids = inline("Call Foo::Bar::Baz.new or :Thumbsup:");
  assert.deepEqual(kids[1], { k: "emoji", name: "bar", text: ":Bar:" });
  assert.deepEqual(kids.at(-1), { k: "emoji", name: "thumbsup", text: ":Thumbsup:" });
  assert.equal(kids.map((x) => (x.k === "emoji" ? x.text : x.k === "text" ? x.text : "")).join(""), "Call Foo::Bar::Baz.new or :Thumbsup:");
});

test("parseMrkdwn: code blocks, quotes and paragraphs", () => {
  assert.deepEqual(parseMrkdwn("look:\n```\nconst a = 1 &lt; 2\n<https://x.example>\n```\n&gt; quoted *bit*\n&gt; more\nafter"), [
    { k: "p", kids: [{ k: "text", text: "look:" }] },
    { k: "pre", text: "const a = 1 < 2\nhttps://x.example" },
    { k: "quote", kids: [{ k: "p", kids: [{ k: "text", text: "quoted " }, { k: "b", kids: [{ k: "text", text: "bit" }] }, { k: "text", text: "\nmore" }] }] },
    { k: "p", kids: [{ k: "text", text: "after" }] },
  ]);
  assert.deepEqual(parseMrkdwn("a\n&gt;&gt;&gt;rest\nall quoted"), [
    { k: "p", kids: [{ k: "text", text: "a" }] },
    { k: "quote", kids: [{ k: "p", kids: [{ k: "text", text: "rest\nall quoted" }] }] },
  ]);
  // An unclosed fence stays text.
  assert.deepEqual(parseMrkdwn("a ``` b"), [{ k: "p", kids: [{ k: "text", text: "a ``` b" }] }]);
  assert.equal(onlyEmoji(parseMrkdwn(":tada: :tada:")), true);
  assert.equal(onlyEmoji(parseMrkdwn(":tada: yes")), false);
});

test("placeOf: DM, group DM, channel", () => {
  const n = (id: string) => ({ U1: "Ana" })[id] ?? id;
  assert.equal(placeOf({ kind: "dm", user: "U1" }, n), "Ana");
  assert.equal(placeOf({ kind: "group", name: "mpdm-ana--bo-1" }, n), "ana, bo");
  assert.equal(placeOf({ kind: "group" }, n, ["Ana", "Bo"]), "Ana, Bo");
  assert.equal(placeOf({ kind: "channel", name: "general" }, n), "#general");
});

test("emojify: known shortcodes in plain text", async () => {
  const { emojify } = await import("./slackview.ts");
  assert.equal(emojify("Launch :rocket: at 10:30:00 :nope:", { rocket: "🚀" }), "Launch 🚀 at 10:30:00 :nope:");
  assert.equal(emojify(":rocket:", null), ":rocket:");
});

test("compose: a bot or my own name cannot take the mention I picked", async () => {
  const { mentionPool, insertMention, toSlackText } = await import("./slackview.ts");
  const view = { me: "U1", ok: true, people: { U0: { name: "Sam", bot: true }, U1: { name: "Sam" }, U2: { name: "Sam" } } };
  const pool = mentionPool(view, [{ id: "U1", name: "Sam" }, { id: "U3", name: "Sam" }]);
  assert.deepEqual(pool.map((p) => p.id), ["U2", "U3"]);
  const { text } = insertMention("@Sa", 0, 3, pool[0].name);
  assert.equal(toSlackText(text, pool), "<@U2> ");
});

test("toggleReaction and searchEmoji", async () => {
  const { toggleReaction, searchEmoji } = await import("./slackview.ts");
  const list = [{ name: "eyes", count: 2, users: ["U1", "U2"], mine: false }];
  const on = toggleReaction(list, "eyes", "ME", true);
  assert.deepEqual(on, [{ name: "eyes", count: 3, users: ["U1", "U2", "ME"], mine: true }]);
  assert.deepEqual(toggleReaction(on, "eyes", "ME", false), [{ name: "eyes", count: 2, users: ["U1", "U2"], mine: false }]);
  assert.deepEqual(toggleReaction(list, "tada", "ME", true).at(-1), { name: "tada", count: 1, users: ["ME"], mine: true });
  assert.deepEqual(toggleReaction([{ name: "tada", count: 1, users: ["ME"], mine: true }], "tada", "ME", false), []);
  assert.equal(toggleReaction(list, "eyes", "ME", false), list, "nothing to take away");
  const map = { thumbsup: "👍", "+1": "👍", smile: "😄", smiley_cat: "😺", heart: "❤️", "skin-tone-2": "🏻" };
  assert.deepEqual(searchEmoji(map, { partyparrot: "/p.gif" }, "par"), ["partyparrot"]);
  assert.deepEqual(searchEmoji(map, {}, ":smi"), ["smile", "smiley_cat"]);
  assert.deepEqual(searchEmoji(map, {}, "cat"), ["smiley_cat"]);
  assert.equal(searchEmoji(map, {}, "").length, 8);
  assert.deepEqual(searchEmoji(map, {}, "skin"), []);
});

test("compose: a picked name with an ampersand takes precedence over a shorter name", async () => {
  const { insertMention, toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U1", name: "Sam" }, { id: "U2", name: "Sam (R&D)" }];
  const picked = insertMention("@sa", 0, 3, "Sam (R&D)");
  assert.equal(toSlackText(picked.text + "& @Sam", people), "<@U2> &amp; <@U1>");
  assert.equal(toSlackText("@Sam (R&D) 1 < 2", people.slice(1)), "<@U2> 1 &lt; 2");
});

test("compose: mention query, match, insert, Slack's form, wrap", async () => {
  const { mentionQuery, matchMembers, insertMention, toSlackText, wrapSelection, hasMarkup } = await import("./slackview.ts");
  assert.deepEqual(mentionQuery("hi @an", 6), { start: 3, q: "an" });
  assert.deepEqual(mentionQuery("@", 1), { start: 0, q: "" });
  assert.equal(mentionQuery("mail me@ex", 10), null, "not inside an address");
  assert.equal(mentionQuery("hi @ana there", 13), null);
  const ms = [{ id: "U1", name: "Ana", full: "Ana Diaz" }, { id: "U2", name: "Bo Chen" }, { id: "U3", name: "dana", full: "Dana Smith" }];
  assert.deepEqual(matchMembers(ms, "an").map((m) => m.id), ["U1"]);
  assert.deepEqual(matchMembers(ms, "ch").map((m) => m.id), ["U2"]);
  assert.deepEqual(matchMembers(ms, "").map((m) => m.id), ["U1", "U2", "U3"]);
  const accents = [{ id: "U4", name: "José Núñez" }, { id: "U5", name: "Lukas", full: "Łukasz Groß" }];
  for (const [q, id] of [["jose", "U4"], ["nun", "U4"], ["JOSÉ", "U4"], ["lukasz", "U5"], ["gross", "U5"]]) assert.deepEqual(matchMembers(accents, q).map((m) => m.id), [id], q);
  assert.deepEqual(insertMention("hi @an thanks", 3, 6, "Ana"), { text: "hi @Ana thanks", caret: 8 });
  assert.equal(toSlackText("@Ana Diaz and @Bo Chen: 1 < 2 & @here, not ana@example.com or @Anabel", ms), "<@U1> and <@U2>: 1 &lt; 2 &amp; <!here>, not ana@example.com or @Anabel");
  assert.equal(toSlackText("> quoted\nsee <https://x.example> and <@U9>", ms), "> quoted\nsee <https://x.example> and <@U9>");
  assert.deepEqual(wrapSelection("make bold", 5, 9, "*"), { text: "make *bold*", s: 6, e: 10 });
  assert.deepEqual(wrapSelection("make *bold*", 6, 10, "*"), { text: "make bold", s: 5, e: 9 });
  // Spaces at the ends of the selection stay outside, or Slack shows the markers as text.
  assert.deepEqual(wrapSelection("say hello now", 4, 10, "*"), { text: "say *hello* now", s: 5, e: 10 });
  assert.deepEqual(wrapSelection("say hello now", 3, 9, "_"), { text: "say _hello_ now", s: 5, e: 10 });
  assert.deepEqual(wrapSelection("say *hello* now", 5, 10, "*"), { text: "say hello now", s: 4, e: 9 });
  assert.deepEqual(wrapSelection("a ", 2, 2, "*"), { text: "a **", s: 3, e: 3 }, "nothing selected: the cursor goes between the markers");
  assert.equal(hasMarkup("plain words"), false);
  assert.equal(hasMarkup("a *b*"), true);
});

test("compose: keep @ in pasted URLs while converting nearby Slack mentions", async () => {
  const { toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U3", name: "Alex" }];
  assert.equal(toSlackText("@Alex see https://example.com/@Alex/docs", people), "<@U3> see https://example.com/@Alex/docs");
  assert.equal(toSlackText("https://example.com/@channel/42 @here", people), "https://example.com/@channel/42 <!here>");
  assert.equal(toSlackText("HTTP://example.com/?tag=@Alex&team=@here", people), "HTTP://example.com/?tag=@Alex&amp;team=@here");
  assert.equal(toSlackText("<https://example.com/@Alex|profile> @Alex", people), "<https://example.com/@Alex|profile> <@U3>");
});

test("compose: spaces in a Slack link label do not turn its text into mentions", async () => {
  const { toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U3", name: "Alex" }];
  const link = "<https://example.com/docs|Guide for @channel and @Alex>";
  assert.equal(toSlackText(`${link} @Alex & @here`, people), `${link} <@U3> &amp; <!here>`);
  assert.equal(toSlackText("<https://example.com/a b>", people), "&lt;https://example.com/a b&gt;");
});

test("inline: link labels and text entities unescape once without re-parsing angle brackets", () => {
  assert.deepEqual(inline("<https://docs.example.com|Array&lt;string&gt;>"), [
    { k: "link", href: "https://docs.example.com", kids: [{ k: "text", text: "Array<string>" }] },
  ]);
  assert.deepEqual(inline("<https://example.com|use &lt;@U1&gt;>"), [
    { k: "link", href: "https://example.com", kids: [{ k: "text", text: "use <@U1>" }] },
  ]);
  assert.deepEqual(inline("<https://example.com|a &amp;lt; b>"), [
    { k: "link", href: "https://example.com", kids: [{ k: "text", text: "a &lt; b" }] },
  ]);
  assert.deepEqual(inline("<!date^123^{date}|a &amp;lt; b>"), [
    { k: "text", text: "a &lt; b" },
  ]);
  assert.deepEqual(inline("<https://example.com|*bold* &amp; _it_>"), [
    {
      k: "link",
      href: "https://example.com",
      kids: [
        { k: "b", kids: [{ k: "text", text: "bold" }] },
        { k: "text", text: " & " },
        { k: "i", kids: [{ k: "text", text: "it" }] },
      ],
    },
  ]);
});

test("parseMrkdwn: multiline >>> quote after mid-line >>>", () => {
  assert.deepEqual(parseMrkdwn("foo &gt;&gt;&gt; bar\n&gt;&gt;&gt; first\nsecond"), [
    { k: "p", kids: [{ k: "text", text: "foo >>> bar" }] },
    { k: "quote", kids: [{ k: "p", kids: [{ k: "text", text: "first\nsecond" }] }] },
  ]);
  assert.deepEqual(parseMrkdwn("a &gt;&gt;&gt; b\nc &gt;&gt;&gt; d\n&gt;&gt;&gt;\nline 1\nline 2"), [
    { k: "p", kids: [{ k: "text", text: "a >>> b\nc >>> d" }] },
    { k: "quote", kids: [{ k: "p", kids: [{ k: "text", text: "line 1\nline 2" }] }] },
  ]);
  assert.deepEqual(parseMrkdwn("only mid-line &gt;&gt;&gt; here"), [
    { k: "p", kids: [{ k: "text", text: "only mid-line >>> here" }] },
  ]);
  assert.deepEqual(parseMrkdwn("&gt;&gt;&gt; starts at line zero\nstill quoted"), [
    { k: "quote", kids: [{ k: "p", kids: [{ k: "text", text: "starts at line zero\nstill quoted" }] }] },
  ]);
});

test("a picked Slack name starting with _ or - still mentions the member on send", async () => {
  const { mentionQuery, matchMembers, insertMention, toSlackText } = await import("./slackview.ts");
  for (const name of ["_alex", "-alex"]) {
    const people = [{ name, id: "U123" }];
    const typed = "@" + name.slice(0, 2);
    const query = mentionQuery(typed, typed.length);
    assert.ok(query);
    const [member] = matchMembers(people, query.q);
    const picked = insertMention(typed, query.start, typed.length, member.name);
    assert.equal(toSlackText(picked.text, people), "<@U123> ");
    assert.equal(toSlackText("@" + name + "a", people), "@" + name + "a");
  }
});
test("toSlackText: a package scope starting with here, channel or everyone stays as typed (#6233)", async () => {
  const { toSlackText } = await import("./slackview.ts");
  assert.equal(toSlackText("npm install @channel-tools/sdk", []), "npm install @channel-tools/sdk");
  assert.equal(toSlackText("npm install @here-maps/core", []), "npm install @here-maps/core");
  assert.equal(toSlackText("@everyone/pkg", []), "@everyone/pkg");
  assert.equal(toSlackText("see @here.io/docs", []), "see @here.io/docs");
  // real broadcasts still work
  assert.equal(toSlackText("@channel - heads up", []), "<!channel> - heads up");
  assert.equal(toSlackText("thanks @here.", []), "thanks <!here>.");
  assert.equal(toSlackText("@everyone, deploy at 5", []), "<!everyone>, deploy at 5");
});

test("toSlackText: a decomposed accent after here is still part of the word (#7699)", async () => {
  const { toSlackText } = await import("./slackview.ts");
  assert.equal(toSlackText("@here", []), "<!here>");
  const nfc = "@heré";
  const nfd = nfc.normalize("NFD");
  assert.equal(toSlackText(nfc, []), nfc, "precomposed: unchanged");
  assert.equal(toSlackText(nfd, []), nfd, "NFD: unchanged");
  assert.ok(!toSlackText(nfd, []).includes("<!here>"));
});

test("toSlackText: a mention inside a code span or fenced block stays as typed (#6976)", async () => {
  const { toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U123", name: "alex" }];
  assert.equal(toSlackText("`npm install @alex/tool` and @alex", people), "`npm install @alex/tool` and <@U123>");
  assert.equal(toSlackText("```\n@here\n```", []), "```\n@here\n```");
});

test("compose: a vowel sign belongs to the name", async () => {
  const { insertMention, mentionQuery, toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U1", name: "राम" }, { id: "U2", name: "प्रिया" }];
  assert.equal(toSlackText("@रामू hello", people), "@रामू hello", "another name, not राम");
  assert.equal(toSlackText("@प्रिया hello @राम", people), "<@U2> hello <@U1>");
  assert.deepEqual(mentionQuery("hi @प्रि", 8), { start: 3, q: "प्रि" });
  assert.deepEqual(insertMention("hi @प्रिया ok", 3, 5, "प्रिया"), { text: "hi @प्रिया ok", caret: 11 });
});

test("fromSlackText: a reply given back in Slack's form reads as typed, and sends the same again", async () => {
  const { fromSlackText, toSlackText } = await import("./slackview.ts");
  const people = [{ id: "U1", name: "Ana" }, { id: "U2", name: "Ana", full: "Ana Berg" }, { id: "U3", name: "Ana" }];
  const typed = "Sure @Ana, @Ana Berg & I take it. a < b > c, type &amp; @here";
  const sent = toSlackText(typed, people);
  assert.equal(fromSlackText(sent, people), typed);
  assert.equal(toSlackText(fromSlackText(sent, people), people), sent);
  assert.equal(fromSlackText("Hi <@U3>", people), "Hi <@U3>");
});

import test from "node:test";
import assert from "node:assert/strict";
import { fileSize, firstName, formatAddr, isProse, linkify, matchLabels, proxyCss, parseAddrs, recipientsLine, replyRecipients, styledHtml, trimText } from "./mailview.ts";

test("parseAddrs keeps quoted commas and bare addresses", () => {
  assert.deepEqual(parseAddrs('"Stecher, Stefanie - LBV" <s@example.com>, jakob@example.com'), [
    { name: "Stecher, Stefanie - LBV", email: "s@example.com" },
    { name: "", email: "jakob@example.com" },
  ]);
});

test("parseAddrs: a semicolon separates, a group gives its members, formatAddr quotes what would split (#3037)", () => {
  assert.deepEqual(parseAddrs('a@example.com; "Doe; Max" <max@example.com>;').map((a) => a.email), ["a@example.com", "max@example.com"]);
  assert.deepEqual(parseAddrs("undisclosed-recipients:;"), []);
  assert.deepEqual(parseAddrs('Team: a@example.com, "Weber: Jo" <jo@example.com>;').map((a) => [a.name, a.email]), [["", "a@example.com"], ["Weber: Jo", "jo@example.com"]]);
  for (const name of ["Doe; Max", "Support: Acme"]) assert.deepEqual(parseAddrs(formatAddr({ name, email: "x@example.com" })), [{ name, email: "x@example.com" }]);
  assert.deepEqual(replyRecipients("Jane <jane@example.com>", "undisclosed-recipients:;", undefined, ["me@example.com"], true), { to: "Jane <jane@example.com>", cc: "" });
});

test("parseAddrs reads a quoted name with escaped quotes (a nickname)", () => {
  assert.deepEqual(parseAddrs(String.raw`"Robert \"Bob\" Smith" <bob@example.com>, Jane <jane@example.com>`), [
    { name: 'Robert "Bob" Smith', email: "bob@example.com" },
    { name: "Jane", email: "jane@example.com" },
  ]);
  assert.deepEqual(parseAddrs('"Jane <jane@example.com>'), [{ name: "Jane", email: "jane@example.com" }]);
});

test("recipientsLine: first names, me last, like Superhuman", () => {
  const to = '"Stecher, Stefanie - LBV-Unternehmensberatungsdienste" <s@example.com>, Reiner Oslislo <r@example.com>';
  assert.equal(recipientsLine(to, "Me Person <me@example.com>", ["me@example.com"], "Me"), "Stefanie, Reiner & Me");
  assert.equal(recipientsLine("jane.doe@example.com", undefined, [], "Me"), "Jane");
  assert.equal(firstName({ name: "", email: "support@example.com" }), "Support");
});

test("recipientsLine: a title or degree is no first name, as in a snippet's {first_name}", () => {
  const to = "Dr. Jane Doe <j@example.com>, Prof. Dr. Max Muster <m@example.com>, \"Lee, Ann, PhD\" <a@example.com>";
  assert.equal(recipientsLine(to, undefined, [], "Me"), "Jane, Max & Ann");
  assert.equal(firstName({ name: "Jane Doe, PhD", email: "j@example.com" }), "Jane");
  assert.equal(firstName({ name: "Mr John Smith", email: "js@example.com" }), "John");
  // the rest reads as before
  assert.equal(firstName({ name: "Doe, Jane", email: "j@example.com" }), "Jane");
  assert.equal(firstName({ name: "Jane (Sales)", email: "j@example.com" }), "Jane");
  assert.equal(firstName({ name: "", email: "noreply@example.com" }), "Noreply");
});

test("isProse: a sentence ends with any script's full stop, a colon ends none", () => {
  assert.equal(isProse("Ուղարկեք մինչև Ուրբաթ։"), true, "the Armenian full stop");
  assert.equal(isProse("Bitte bis Freitag!"), true);
  assert.equal(isProse("Kontakt: Jane Doe:"), false);
  assert.equal(isProse("Jane Doe, Head of Sales"), false);
  // A lower-case word ends with the same stops: "dir。" and "du؟" are words, as "dir." and "du?" are.
  assert.equal(isProse("Danke dir。"), true);
  assert.equal(isProse("Und du؟"), true);
  assert.equal(isProse("Ich melde mich…"), true, "an ellipsis ends it too");
});

test("trimText folds the tail after the sign-off and drops cid lines", () => {
  const t = "Guten Morgen,\n\nbitte prüfen.\n\nViele Grüße\n\n*Jakob*Founding Engineer, Example GmbH\nStraße 1\n[cid:image007.png@01DD]";
  assert.deepEqual(trimText(t), { body: "Guten Morgen,\n\nbitte prüfen.\n\nViele Grüße", rest: "*Jakob*Founding Engineer, Example GmbH\nStraße 1" });
  assert.deepEqual(trimText("Danke\nGruß Reiner\n\nReiner Example | Example AG\nTel. +49 30 0"), { body: "Danke\nGruß Reiner", rest: "Reiner Example | Example AG\nTel. +49 30 0" });
  assert.equal(trimText("Hi\nThanks for everything here\nok\nx").rest, "");
  assert.deepEqual(trimText("Just a line"), { body: "Just a line", rest: "" });
  // A sign-off as the very last line folds nothing; "-- " starts a signature.
  assert.equal(trimText("Hello there, all good.\nThanks!").rest, "");
  assert.equal(trimText("Hi\nok\n-- \nJane\n+49 1").rest, "-- \nJane\n+49 1");
});

test("plain-text mail folds 'Mit ... Grüßen' sign-offs", () => {
  for (const signoff of ["Mit freundlichen Grüßen", "Mit besten Grüßen", "Mit herzlichen Grüßen"]) {
    const t = `Hi Max,\n\nsee below.\n\n${signoff}\nJane Doe\nAcme Inc`;
    assert.equal(trimText(t).rest, "Jane Doe\nAcme Inc", signoff);
  }
});

test("plain-text mail folds Swiss sign-offs, written with ss for ß", () => {
  for (const signoff of ["Freundliche Grüsse", "Mit freundlichen Grüssen", "Herzliche Grüsse", "Liebe Grüsse", "Gruss"]) {
    const t = `Hoi Max,\n\nsiehe unten.\n\n${signoff}\nJane Muster\nMuster AG`;
    assert.equal(trimText(t).rest, "Jane Muster\nMuster AG", signoff);
  }
});

test("plain-text mail folds the other 'Mit ... Grüßen' sign-offs the Email channel's SIGNOFF knows", () => {
  for (const signoff of ["Mit lieben Grüßen", "Mit vielen Grüßen", "Mit sonnigen Grüßen"]) {
    const t = `Hi Max,\n\nsiehe unten.\n\n${signoff}\nJane Doe\nAcme Inc`;
    assert.equal(trimText(t).rest, "Jane Doe\nAcme Inc", signoff);
  }
});

test("plain-text mail folds sign-offs written with ue for ü", () => {
  for (const signoff of ["Viele Gruesse", "Mit freundlichen Gruessen", "Freundliche Gruesse", "Gruesse", "Viele Gruesse, Jakob"]) {
    const t = `Hallo Max,\n\nsiehe unten.\n\n${signoff}\nJane Muster\nMuster GmbH`;
    assert.equal(trimText(t).rest, "Jane Muster\nMuster GmbH", signoff);
  }
  // A sentence that greets is no sign-off.
  assert.equal(trimText("Hallo Max,\n\nsiehe unten.\n\nGruesse an alle im Team\nJane Muster").rest, "");
});

test("plain-text mail folds Spanish and French sign-offs", () => {
  for (const signoff of ["Saludos,", "Un saludo,", "Atentamente,", "Cordialmente,", "Cordialement,", "Merci beaucoup !"]) assert.equal(trimText(`Hola Max:\n\nTe mando el archivo.\n\n${signoff}\nAna López\nEjemplo S.A.`).rest, "Ana López\nEjemplo S.A.", signoff);
});

test("plain-text mail folds English business sign-offs: Thanks & Regards, Yours faithfully, Respectfully", () => {
  for (const signoff of ["Thanks & Regards,", "Thanks and Regards,", "Thanks & regards", "Thanks and best regards,", "Thanks & Kind Regards,", "Yours faithfully,", "Respectfully,", "Respectfully yours,"]) {
    const t = `Hi team,\n\nPlease find the report attached.\n\n${signoff}\nJane Doe\nSenior Analyst | Example Corp`;
    assert.equal(trimText(t).rest, "Jane Doe\nSenior Analyst | Example Corp", signoff);
  }
  // With the name on the same line, like "Warm regards, Jane": only with its comma.
  assert.equal(trimText("Hi team,\n\nPlease find the report attached.\n\nThanks & Regards, Jane\nExample Corp").rest, "Example Corp");
  // A sentence that thanks is no sign-off.
  assert.equal(trimText("Hi team,\n\nsee below.\n\nThanks and regards to everyone who helped\nJane Doe").rest, "");
});

test("plain-text mail folds more sign-offs with the name on the same line", () => {
  for (const signoff of ["Warm regards, Jane", "Best wishes, Jane Doe", "All the best, Jane", "Sincerely, Jane Doe", "Mit freundlichen Grüßen, Jakob", "Mit freundlichen Gruessen Jakob Muster", "Schöne Grüße, Jakob"]) {
    const t = `Hi Max,\n\nsee below.\n\n${signoff}\nHead of Sales\nAcme Inc`;
    assert.equal(trimText(t).rest, "Head of Sales\nAcme Inc", signoff);
  }
  // A sentence that starts like one is no sign-off.
  for (const line of ["All the best Christmas Markets", "Warm regards to Jane", "Mit freundlichen Grüßen an alle"]) {
    assert.equal(trimText(`Hi Max,\n\nsee below.\n\n${line}\nHead of Sales`).rest, "", line);
  }
});

test("trimText keeps a message that goes on after its thanks", () => {
  for (const next of ["Could you send me the signed contract by Friday?", "Kannst du mir den Vertrag bis Freitag schicken?", "One more thing: the meeting moved to\n3pm.\n\nSam", "See attached.", "Can you call me"]) {
    const t = `Hi Max,\n\nThanks!\n\n${next}`;
    assert.deepEqual(trimText(t), { body: t, rest: "" });
  }
  // A name, a title, a company, a phone's footer or a quote still folds, also with a footer in full sentences below it.
  for (const tail of ["Sam", "Jane Doe, Ph.D.", "Acme Inc.", "Dr. Jane Doe, Head of Sales", "Jane Doe | e: jane@example.com | w: example.com | t: +1 555 0100", "Sent from my iPhone", "> could you send it by Friday?", "Jane Doe\nAcme Inc\n\nThis mail is confidential and meant for you only."]) {
    assert.equal(trimText(`Hi Max,\n\nsee below.\n\nThanks,\n${tail}`).rest, tail);
  }
});

test("linkify: Outlook mailto mentions become names, URLs and addresses links", () => {
  const s = linkify("Hallo @Jakob Hölterhoff<mailto:j@example.com> und see https://example.com/x. or a@example.com");
  assert.deepEqual(s.filter((x) => x.href).map((x) => [x.text, x.href]), [
    ["Jakob Hölterhoff", "mailto:j@example.com"],
    ["https://example.com/x", "https://example.com/x"],
    ["a@example.com", "mailto:a@example.com"],
  ]);
  assert.equal(s.map((x) => x.text).join(""), "Hallo @Jakob Hölterhoff und see https://example.com/x. or a@example.com");
  assert.deepEqual(linkify("Click here<https://example.com>").map((x) => x.text), ["Click ", "here"]);
});

test("linkify: mixed-case schemes keep the whole URL and its original path", () => {
  const reset = "HTTPS://example.com/Reset?email=jane@example.com";
  assert.deepEqual(linkify(reset), [{ text: reset, href: reset }]);
  assert.deepEqual(linkify("Open<HtTp://example.com/Report>"), [{ text: "Open", href: "HtTp://example.com/Report" }]);
  assert.deepEqual(linkify("<MAILTO:jane@example.com>"), [{ text: "jane@example.com", href: "MAILTO:jane@example.com" }]);
});

test("linkify: brackets that belong to an address stay in it, the ones around it do not", () => {
  const links = (text: string) => linkify(text).filter((x) => x.href).map((x) => x.href);
  const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
  for (const text of [wiki, `See ${wiki}.`, `(see ${wiki})`]) assert.deepEqual(links(text), [wiki], text);
  assert.deepEqual(links("(https://example.com/x)"), ["https://example.com/x"]);
});

test("linkify: Chinese punctuation separates a bare URL from the rest of the sentence", () => {
  const url = "https://example.org/报告?日期=今天";
  const text = `请看 ${url}，明天确认。备用：https://example.org。`;
  const parts = linkify(text);
  assert.deepEqual(parts.filter((part) => part.href).map((part) => part.href), [url, "https://example.org"]);
  assert.equal(parts.map((part) => part.text).join(""), text);
  assert.deepEqual(linkify(`<${url}，附录>`), [{ text: `${url}，附录`, href: `${url}，附录` }]);
});

test("linkify: Japanese and Chinese brackets, curly quotes and full-width colons end a bare URL", () => {
  const ja = "https://example.org/資料?項目=計画";
  const jaText = `詳細は「${ja}」と『https://example.org/spec』をご覧ください。`;
  const jaParts = linkify(jaText);
  assert.deepEqual(jaParts.filter((part) => part.href).map((part) => part.href), [ja, "https://example.org/spec"]);
  assert.equal(jaParts.map((part) => part.text).join(""), jaText);

  const zhText = "请看《https://example.org/report》和“https://example.org/notes”以及〈https://example.org/a〉：明天确认。";
  const zhParts = linkify(zhText);
  assert.deepEqual(zhParts.filter((part) => part.href).map((part) => part.href), [
    "https://example.org/report",
    "https://example.org/notes",
    "https://example.org/a",
  ]);
  assert.equal(zhParts.map((part) => part.text).join(""), zhText);
});

test("linkify: an apostrophe inside an address stays in it, one around it does not", () => {
  const links = (text: string) => linkify(text).filter((x) => x.href).map((x) => x.href);
  assert.deepEqual(links("Write to sean.o'brien@example.com please"), ["mailto:sean.o'brien@example.com"]);
  assert.deepEqual(links("D'Angelo: d'angelo@example.com."), ["mailto:d'angelo@example.com"]);
  assert.deepEqual(links("'jane@example.com'"), ["mailto:jane@example.com"]);
  assert.deepEqual(links("it's jane@example.com"), ["mailto:jane@example.com"]);
  assert.deepEqual(links("https://example.com'jo@example.com"), ["https://example.com", "mailto:jo@example.com"]);
  assert.equal(linkify("Write to sean.o'brien@example.com please").map((x) => x.text).join(""), "Write to sean.o'brien@example.com please");
});

test("replyRecipients: Reply goes to the sender, Reply all adds the others, never me", () => {
  const r = replyRecipients("Jane <jane@example.com>", "me@example.com, Max <max@example.com>", "team@example.com", ["me@example.com"], true);
  assert.deepEqual(r, { to: "Jane <jane@example.com>", cc: "Max <max@example.com>, team@example.com" });
  assert.equal(replyRecipients("a@example.com", '"Doe, Max" <max@example.com>', undefined, [], true).cc, '"Doe, Max" <max@example.com>');
  assert.deepEqual(replyRecipients("Jane <jane@example.com>", "me@example.com, max@example.com", undefined, ["me@example.com"], false), { to: "Jane <jane@example.com>", cc: "" });
  assert.equal(replyRecipients("Me <me@example.com>", "jane@example.com", undefined, ["me@example.com"], false).to, "jane@example.com");
});

test("replyRecipients: a Reply-To (a mailing list, a notification's reply address) is where the reply goes, as the send does", () => {
  const gh = "GitHub <notifications@github.com>";
  const rt = "acme/app <reply+abc@reply.github.com>";
  assert.deepEqual(replyRecipients(gh, "acme/app <app@noreply.github.com>", "Me <me@example.com>", ["me@example.com"], false, rt), { to: "acme/app <reply+abc@reply.github.com>", cc: "" });
  // Reply all: the others in Cc, the From that the Reply-To stands for is not added.
  assert.deepEqual(replyRecipients("Jane <jane@example.com>", "me@example.com, max@example.com", undefined, ["me@example.com"], true, "list@example.com"), { to: "list@example.com", cc: "max@example.com" });
  // A Reply-To that is only me: my own message, its recipients again (gmailReply does the same).
  assert.equal(replyRecipients("Jane <jane@example.com>", "max@example.com", undefined, ["me@example.com"], false, "me@example.com").to, "max@example.com");
  // No or an empty Reply-To: the From, as before.
  assert.equal(replyRecipients("Jane <jane@example.com>", "me@example.com", undefined, ["me@example.com"], false, "").to, "Jane <jane@example.com>");
});

test("styledHtml tells newsletters from plain mail", () => {
  assert.equal(styledHtml('<table width="600" bgcolor="#fff">'), true);
  assert.equal(styledHtml("<div dir=ltr>Hi<br>there</div>"), false);
});

test("proxyCss: remote url()s through Dreamshift, unknown ones emptied; matchLabels: every word, any order", () => {
  const via = (u: string) => (u === "https://example.com/a.png" ? "/mailimg/s/a" : null);
  assert.equal(proxyCss(`div{background:url('https://example.com/a.png') no-repeat}`, via), `div{background:url("/mailimg/s/a") no-repeat}`);
  assert.equal(proxyCss(`background-image: url( "http://tracker.example/p.gif" )`, via), "background-image: none");
  assert.equal(proxyCss("background:url(data:image/png;base64,AA==)", via), "background:url(data:image/png;base64,AA==)");
  const all = [{ id: "Label_1", name: "Kunden/Offen" }, { id: "Label_2", name: "Rechnungen" }];
  assert.deepEqual(matchLabels(all, "offen kun").map((l) => l.id), ["Label_1"]);
  assert.deepEqual(matchLabels(all, "").length, 2);
  assert.deepEqual(matchLabels([{ id: "a", name: "Contracts" }, { id: "b", name: "Travel" }], "tra").map((l) => l.id), ["b", "a"]);
  const accented = [{ id: "f", name: "Facturación" }, { id: "m", name: "Kunden/Müller" }];
  assert.deepEqual(matchLabels(accented, "facturacion").map((l) => l.id), ["f"], "typed without accents");
  assert.deepEqual(matchLabels(accented, "FACTURACIÓN").map((l) => l.id), ["f"], "typed with accents");
  assert.deepEqual(matchLabels(accented, "muller kun").map((l) => l.id), ["m"]);
});

test("plain-text mail folds the standard signature separator with CRLF line endings", () => {
  assert.deepEqual(trimText("Hello\r\n\r\nHere are the notes.\r\n-- \r\nExample Team\r\n"), {
    body: "Hello\n\nHere are the notes.",
    rest: "-- \nExample Team",
  });
});

test("trimText keeps follow-up questions in scripts without letter case after a sign-off", () => {
  for (const line of ["请在今天下午三点前确认报价，可以吗？", "오늘 오후 3시까지 확인해 주실 수 있나요?", "هل يمكنك التأكيد اليوم؟"]) {
    const body = `Updated the quote.\nThanks!\n${line}`;
    assert.deepEqual(trimText(body), { body, rest: "" });
  }
});

test("fileSize: an attachment just under 1 MB reads 1.0 MB, not 1024 KB", () => {
  assert.equal(fileSize(0), "");
  assert.equal(fileSize(512), "512 B");
  assert.equal(fileSize(1023 * 1024), "1023 KB");
  assert.equal(fileSize(1023.5 * 1024), "1.0 MB");
  assert.equal(fileSize(1024 * 1024 - 1), "1.0 MB");
  assert.equal(fileSize(1.5 * 1024 * 1024), "1.5 MB");
});

test("linkify: an address with an accented letter links whole, Chinese or Hindi right before one stays text", () => {
  for (const mail of ["jürgen@example.com", "rene\u0301e@example.com", "info@shop.müller.example"]) assert.deepEqual(linkify(mail), [{ text: mail, href: `mailto:${mail}` }]);
  for (const text of ["请联系", "नमस्ते"]) assert.deepEqual(linkify(`${text}anna@example.com`), [{ text }, { text: "anna@example.com", href: "mailto:anna@example.com" }]);
});

test("linkify: Amharic punctuation ends a bare URL", () => {
  const url = "https://example.org/report";
  assert.deepEqual(linkify(`ሪፖርቱን ${url}፣ ነገ`), [{ text: "ሪፖርቱን " }, { text: url, href: url }, { text: "፣ ነገ" }]);
});

test("linkify: Hindi, Urdu and Arabic punctuation ends a bare URL", () => {
  const url = "https://example.org/report";
  for (const mark of ["\u0964", "\u0965", "\u06d4", "\u060c", "\u061b", "\u061f"]) {
    assert.deepEqual(linkify(`रिपोर्ट ${url}${mark} कल`), [{ text: "रिपोर्ट " }, { text: url, href: url }, { text: `${mark} कल` }]);
  }
});

test("linkify: an earlier @mention does not swallow a later web link or another mailto mention", () => {
  assert.deepEqual(linkify("Hi @Alice, see docs<https://example.com/docs>"), [
    { text: "Hi @Alice, see " },
    { text: "docs", href: "https://example.com/docs" },
  ]);
  assert.deepEqual(linkify("Ask @Alice and @Bob Smith<mailto:bob@example.com>"), [
    { text: "Ask @Alice and " },
    { text: "@" },
    { text: "Bob Smith", href: "mailto:bob@example.com" },
  ]);
  assert.deepEqual(linkify("Ask @Alice and @Bob Smith<MAILTO:bob@example.com>"), [
    { text: "Ask @Alice and " },
    { text: "@" },
    { text: "Bob Smith", href: "MAILTO:bob@example.com" },
  ]);
});

test("formatAddr escapes backslashes so parseAddrs keeps the recipient list intact", () => {
  const header = [
    formatAddr({ name: "Foo, Bar \\", email: "a@example.com" }),
    formatAddr({ name: "A\\B, C", email: "c@example.com" }),
    formatAddr({ name: "Jane", email: "jane@example.com" }),
  ].join(", ");
  assert.deepEqual(parseAddrs(header), [
    { name: "Foo, Bar \\", email: "a@example.com" },
    { name: "A\\B, C", email: "c@example.com" },
    { name: "Jane", email: "jane@example.com" },
  ]);
  assert.deepEqual(parseAddrs(formatAddr({ name: "Foo\\Bar", email: "fb@example.com" })), [
    { name: "Foo\\Bar", email: "fb@example.com" },
  ]);
});

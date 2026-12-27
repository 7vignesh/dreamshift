import XCTest
@testable import Dreamshift

final class MessageActionsTests: XCTestCase {
    func testReactionsToggleAndChips() {
        let added = Reactions.toggle(nil, emoji: "👍", by: "person", who: "alice", on: true, at: 1)
        XCTAssertEqual(added.count, 1)
        let again = Reactions.toggle(added, emoji: "👍", by: "person", who: "alice", on: true, at: 2)
        XCTAssertEqual(again.count, 1)
        let withAgent = Reactions.toggle(again, emoji: "👍", by: "agent", who: nil, on: true, at: 3)
        let withOther = Reactions.toggle(withAgent, emoji: "🎉", by: "person", who: "bob", on: true, at: 4)
        let chips = Reactions.chips(withOther, me: "alice")
        XCTAssertEqual(chips, [
            Reactions.Chip(emoji: "👍", count: 2, mine: true, agent: true),
            Reactions.Chip(emoji: "🎉", count: 1, mine: false, agent: false),
        ])
        let removed = Reactions.toggle(withOther, emoji: "👍", by: "person", who: "alice", on: false, at: 5)
        let chipsAfter = Reactions.chips(removed, me: "alice")
        XCTAssertEqual(chipsAfter.first, Reactions.Chip(emoji: "👍", count: 1, mine: false, agent: true))
    }

    func testReactionsApplyingPending() {
        let base = [ChatEvent.Reaction(emoji: "👍", by: "agent", who: nil, at: 1)]
        let shown = Reactions.applying(base, pending: [.init(emoji: "👍", on: true), .init(emoji: "❤️", on: true)], who: nil)
        let chips = Reactions.chips(shown, me: nil)
        XCTAssertEqual(chips.count, 2)
        XCTAssertEqual(chips[0], Reactions.Chip(emoji: "👍", count: 2, mine: true, agent: true))
        XCTAssertEqual(chips[1], Reactions.Chip(emoji: "❤️", count: 1, mine: true, agent: false))
    }

    func testCitesSplitCitedEventAndRepliesTo() {
        let plain = Cites.split("Plain text")
        XCTAssertEqual(plain, Cites.Split(on: nil, quote: nil, body: "Plain text"))

        let both = Cites.split("[On: Fix the offline start]\n[Replying to Alice's message]\n> my local mac app should …\n\nDone, it works.")
        XCTAssertEqual(both.on, "Fix the offline start")
        XCTAssertEqual(both.quote, Quote(who: "Alice's message", excerpt: "my local mac app should …"))
        XCTAssertEqual(both.body, "Done, it works.")

        let onOnly = Cites.split("[On: Docs]\n\nWrote the guide.")
        XCTAssertEqual(onOnly, Cites.Split(on: "Docs", quote: nil, body: "Wrote the guide."))

        let evs = [
            ChatEvent(id: "u1", at: 1, kind: "user", text: "Fix the login", by: "person"),
            ChatEvent(id: "u2", at: 2, kind: "user", text: "And then: my local **Mac app** should also work without the server, please", by: "person"),
            ChatEvent(id: "a1", at: 3, kind: "assistant", text: "[Replying to my message]\n> my local Mac app should also work without …\n\nOn it."),
            ChatEvent(id: "a2", at: 4, kind: "assistant", text: "[Replying to my message]\n> Fix the login\n\nFixed."),
            ChatEvent(id: "a3", at: 5, kind: "assistant", text: "[Replying to my message]\n> nothing like that\n\nHm."),
        ]
        XCTAssertEqual(Cites.citedEvent(evs, quote: Quote(who: "my message", excerpt: "my local Mac app should also work without …"))?.id, "u2")
        XCTAssertEqual(Cites.citedEvent(evs, quote: Quote(who: "x", excerpt: "fix the LOGIN"))?.id, "u1")
        XCTAssertNil(Cites.citedEvent(evs, quote: Quote(who: "x", excerpt: "nothing like that")))
        XCTAssertNil(Cites.citedEvent(evs, quote: Quote(who: "x", excerpt: "Fix the login"), before: 0))
        XCTAssertEqual(Cites.repliesTo(evs), ["u2": ["a1"], "u1": ["a2"]])

        // One pass gives both: a quote finds only messages before it, and a teammate's message names them.
        let team = evs + [
            ChatEvent(id: "u3", at: 6, kind: "user", text: "Ship the beta today", by: "person", person: "bob"),
            ChatEvent(id: "a4", at: 7, kind: "assistant", text: "[On: Release]\n[Replying to Bob's message]\n> Ship the beta\n\nShipped."),
            ChatEvent(id: "a5", at: 8, kind: "assistant", text: "No quote here."),
        ]
        let r = Cites.resolve(team, me: "alice") { $0 == "bob" ? "Bob" : $0 }
        XCTAssertEqual(r.replies, ["u2": ["a1"], "u1": ["a2"], "u3": ["a4"]])
        XCTAssertEqual(r.cites["a4"], Cites.Resolved(on: "Release", quote: Quote(who: "Bob's message", excerpt: "Ship the beta"), sourceId: "u3", body: "Shipped."))
        XCTAssertEqual(r.cites["a1"]?.quote?.who, "my message")
        XCTAssertEqual(r.cites["a3"]?.sourceId, nil)
        XCTAssertNil(r.cites["a5"])
        XCTAssertEqual(Cites.resolveAll(team, me: "alice") { $0 == "bob" ? "Bob" : $0 }, r.cites)

        // Two messages with the same first 60 characters: the quote finds the one it came from, not the newer one.
        let prefix = String(repeating: "a", count: 60)
        let twins = [
            ChatEvent(id: "old", at: 1, kind: "user", text: "\(prefix) invoice", by: "person"),
            ChatEvent(id: "new", at: 2, kind: "user", text: "\(prefix) receipt", by: "person"),
            ChatEvent(id: "a1", at: 3, kind: "assistant", text: "[Replying to my message]\n> \(prefix) invoice\n\nDone."),
        ]
        XCTAssertEqual(Cites.citedEvent(twins, quote: Quote(who: "x", excerpt: "\(prefix) invoice"))?.id, "old")
        XCTAssertEqual(Cites.resolve(twins, me: nil) { $0 }.replies, ["old": ["a1"]])
    }

    func testSpeakableStripsMarkdownAndCites() {
        let md = "[On: Build]\n[Replying to my message]\n> check it\n\n**Done** with [PR #1](https://example.com/pr/1).\n```swift\nlet x = 1\n```\nCheck `foo`."
        XCTAssertEqual(MessageSpeech.speakable(md), "Done with PR 1. Check foo.")
    }

    func testChatLinksExtractsCardsThenMessagesDeduplicated() {
        let evs = [
            ChatEvent(id: "a1", at: 1, kind: "assistant", text: "See [Docs](https://docs.example.com/guide) and https://example.com/a."),
            ChatEvent(id: "k1", at: 2, kind: "ask", question: "Pick one", links: [LinkItem(label: "Preview", url: "https://preview.example.com/1")]),
            ChatEvent(id: "a2", at: 3, kind: "assistant", text: "Again https://preview.example.com/1 and https://example.com/b;"),
        ]
        let links = ChatLinks.extract(evs)
        XCTAssertEqual(links.map(\.url), [
            "https://preview.example.com/1",
            "https://example.com/b",
            "https://docs.example.com/guide",
            "https://example.com/a",
        ])
        XCTAssertEqual(links[0].label, "Preview")
        XCTAssertEqual(links[0].host, "preview.example.com")
        XCTAssertEqual(links[2].label, "Docs")
    }

    /// A link in bold ends where the chat ends it, without its "**" (web/panellinks.test.ts, #4721).
    func testChatLinksEndWhereTheChatEndsThem() {
        let evs = [ChatEvent(id: "a1", at: 1, kind: "assistant", text: "Live at **http://localhost:5173**!")]
        XCTAssertEqual(ChatLinks.extract(evs).map(\.url), ["http://localhost:5173"])
    }

    /// A bracket is part of a link only in pairs, as in the chat (web/panellinks.test.ts).
    func testChatLinksKeepPairedBrackets() {
        let evs = [ChatEvent(id: "a1", at: 1, kind: "assistant", text: "See https://en.wikipedia.org/wiki/Mercury_(planet), [Venus](https://en.wikipedia.org/wiki/Venus_(planet)) and (https://example.com/docs).")]
        XCTAssertEqual(ChatLinks.extract(evs).map(\.url), [
            "https://en.wikipedia.org/wiki/Mercury_(planet)",
            "https://en.wikipedia.org/wiki/Venus_(planet)",
            "https://example.com/docs",
        ])
    }

    /// A link ends at the punctuation of every script, letters and symbols stay in it, as on the web (web/urlfind.ts urlChar).
    func testChatLinksEndAtOtherScriptsPunctuation() {
        let evs = [ChatEvent(id: "a1", at: 1, kind: "assistant", text: "见 https://example.com/a，然后 https://example.com/b「x」 और https://example.com/c। y https://example.com/d، z https://example.com/e། ཀ https://example.com/f։ ա https://example.com/路/é?x=€")]
        XCTAssertEqual(ChatLinks.extract(evs).map(\.url), ["https://example.com/a", "https://example.com/b", "https://example.com/c", "https://example.com/d", "https://example.com/e", "https://example.com/f", "https://example.com/路/é?x=€"])
    }


    func testQueuedEditRestoreExtractsQuoteAndBody() {
        let evs = [
            ChatEvent(id: "a1", at: 1, kind: "assistant", text: "Hello world"),
            ChatEvent(id: "q1", at: 2, kind: "user", text: "[Replying to the agent's message]\n> Hello world\n\nFollow up text\n\nAttached files (open them with the Read tool):\n- /tmp/a.png", by: "person", queued: true),
        ]
        let r = QueuedEdit.restore(evs[1].text ?? "", events: evs, eventId: "q1")
        XCTAssertEqual(r.text, "Follow up text")
        XCTAssertEqual(r.quote?.eventId, "a1")
        XCTAssertEqual(r.quote?.quote.who, "the agent's message")
    }

    func testToolInputJsonFallback() {
        let plan = ChatEvent(id: "t1", at: 1, kind: "tool", name: "TaskCreate", args: "{\"subject\":\"A\"}")
        XCTAssertEqual(ToolInputJson.fallback(plan), "{\"subject\":\"A\"}")
        let bash = ChatEvent(id: "t2", at: 2, kind: "tool", name: "Bash", kv: [ChatEvent.ArgRow(k: "description", v: "List")], cmd: "ls -la")
        let fallback = ToolInputJson.fallback(bash)
        XCTAssertTrue(fallback.contains("\"command\""))
        XCTAssertTrue(fallback.contains("ls -la"))
        XCTAssertTrue(fallback.contains("\"description\""))
    }
}

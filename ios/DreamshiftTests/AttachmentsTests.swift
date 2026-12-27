import XCTest
@testable import Dreamshift

/// The file list the composers append to a message (web/Attach.tsx, web/imagerefs.ts) read back on the phone.
final class AttachmentsTests: XCTestCase {
    func testSplitKeepsPathsAndImageNumbers() {
        let text = "See [image #1] and [image #2].\n\nAttached files (open them with the Read tool):\n- /u/x.png (image #1)\n- /u/b.pdf\n- /u/my file (1).png (image #2)"
        let m = Attachments.split(text)
        XCTAssertEqual(m.body, "See [image #1] and [image #2].")
        XCTAssertEqual(m.files, ["/u/x.png", "/u/b.pdf", "/u/my file (1).png"])
        XCTAssertEqual(m.refs, [1: "/u/x.png", 2: "/u/my file (1).png"])
        XCTAssertEqual(Attachments.split("plain").refs, [:])
    }

    func testRefMarkdownLinksOnlyAttachedImages() {
        XCTAssertEqual(Attachments.refMarkdown("a [image #1] b [image #3]", numbers: [1]), "a [image #1](taskdesk-image://1) b [image #3]")
        let a = Markdown.inline(Attachments.refMarkdown("**see** [image #2]", numbers: [2]))
        XCTAssertEqual(a.runs.compactMap(\.link).map(\.absoluteString), ["taskdesk-image://2"])
    }

    /// The cases of web/strike.test.ts, and a link and a code span that keep their `~`.
    func testOnlyTwoTildesStrike() {
        for s in ["It takes 3~5 days and costs 10~20 dollars.", "PATH=~/bin:~/go/bin", "https://x.com/~u/~v"] {
            let a = Markdown.inline(s)
            XCTAssertEqual(String(a.characters), s)
            XCTAssertFalse(a.runs.contains { $0.inlinePresentationIntent?.contains(.strikethrough) == true }, s)
        }
        XCTAssertEqual(String(Markdown.inline("`3~5` and `10~20`").characters), "3~5 and 10~20")
        let old = Markdown.inline("~~3~5~~ 4 days")
        XCTAssertEqual(old.runs.filter { $0.inlinePresentationIntent?.contains(.strikethrough) == true }.map { String(old[$0.range].characters) }, ["3~5"])
    }

    /// The cases of web/mdurl.test.ts: a bare address ends at punctuation outside ASCII; no link takes the Chinese comma
    /// or the words after it, and a labeled link stays as written.
    func testBareLinkEndsAtPunctuationOutsideAscii() {
        for (s, address) in [("见 https://example.com/a，然后看", "https://example.com/a"), ("https://example.com/x.，b", "https://example.com/x"), ("ver https://example.com/x।", "https://example.com/x")] {
            let a = Markdown.inline(s)
            XCTAssertEqual(String(a.characters), s)
            let linked = a.runs.filter { $0.link != nil }.map { String(a[$0.range].characters) }
            // Where the parser links a bare address at all, it is the address alone.
            XCTAssertTrue(linked.allSatisfy { $0 == address }, "\(s): \(linked)")
            XCTAssertTrue(a.runs.compactMap(\.link).allSatisfy { $0.absoluteString == address }, s)
        }
        let labeled = Markdown.inline("[看这里](https://example.com/a)，然后")
        XCTAssertEqual(labeled.runs.compactMap(\.link).map(\.absoluteString), ["https://example.com/a"])
    }

    func testRefPiecesCutWordsAndChips() {
        let a = Markdown.inline(Attachments.refMarkdown("see [image #1] now\nok", numbers: [1]))
        let words = Attachments.refPieces(a).map { p -> String in
            switch p {
            case let .text(t): return String(t.characters)
            case .lineBreak: return "⏎"
            case let .chip(n): return "#\(n)"
            }
        }
        XCTAssertEqual(words, ["see ", "#1", " ", "now", "⏎", "ok"])
    }

    /// A fork hands the message over as the new chat's draft: its files open as tiles, and sent again it is the same message.
    @MainActor func testAForkedMessageOpensWithItsFilesAsTiles() {
        let message = "Build the page like [image #1]\n\nAttached files (open them with the Read tool):\n- /u/plan.png (image #1)\n- /u/notes.pdf"
        Drafts.set("forked", message)
        defer { Drafts.set("forked", "") }
        let chat = ChatModel(taskId: "forked", store: Store())
        XCTAssertEqual(chat.draftBox.text, "Build the page like [image #1]")
        XCTAssertEqual(chat.files.items.map(\.name), ["plan.png", "notes.pdf"])
        XCTAssertEqual(chat.files.compose(chat.draftBox.text), message)
    }

    /// A failed upload is tried again (and offers Try again) only when another try can help (web/uploadfile.ts retryable).
    func testUploadRetriesOnlyPassingFailures() {
        for code in [500, 502, 503, 408, 429] { XCTAssertTrue(AttachmentDraft.retryable(APIError.http(code, "")), "\(code)") }
        for code in [400, 403, 404, 413] { XCTAssertFalse(AttachmentDraft.retryable(APIError.http(code, "")), "\(code)") }
        XCTAssertTrue(AttachmentDraft.retryable(APIError.offline("no answer")))
        XCTAssertTrue(AttachmentDraft.retryable(URLError(.networkConnectionLost)))
        XCTAssertFalse(AttachmentDraft.retryable(APIError.viewOnly))
        XCTAssertFalse(AttachmentDraft.retryable(APIError.notPaired))
    }
}

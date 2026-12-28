import XCTest
@testable import Dreamshift

final class BrowserToolsTests: XCTestCase {
    func testPreviewAddressParsing() {
        XCTAssertNil(PreviewAddress.parse(""))
        XCTAssertNil(PreviewAddress.parse("   "))
        XCTAssertEqual(PreviewAddress.parse("taskdesk://netshare/abc123"), "taskdesk://netshare/abc123")
        XCTAssertEqual(PreviewAddress.parse("/local-browser/task1/index.html"), "/local-browser/task1/index.html")
        XCTAssertEqual(PreviewAddress.parse("/preview/abc/index.html"), "/preview/abc/index.html")
        XCTAssertNil(PreviewAddress.parse("/etc/passwd"))
        XCTAssertNil(PreviewAddress.parse("~/secret"))
        XCTAssertNil(PreviewAddress.parse("javascript:alert(1)"))
        XCTAssertNil(PreviewAddress.parse("file:///tmp/a.html"))
        XCTAssertNil(PreviewAddress.parse("https://user:pass@example.com/"))
        XCTAssertEqual(PreviewAddress.parse("https://example.com/page"), "https://example.com/page")
        XCTAssertEqual(PreviewAddress.parse("example.com/docs?q=1"), "https://example.com/docs?q=1")
        XCTAssertEqual(PreviewAddress.parse("https://example.com/?q=a b"), "https://example.com/?q=a%20b")
        XCTAssertEqual(PreviewAddress.parse("hello world"), "https://www.google.com/search?q=hello%20world")
        XCTAssertEqual(PreviewAddress.parse("c++"), "https://www.google.com/search?q=c%2B%2B")
        // Words with a colon are searched, not refused as a scheme.
        XCTAssertEqual(PreviewAddress.parse("TypeError: x"), "https://www.google.com/search?q=TypeError%3A%20x")
    }

    func testNumbersAndVersionsAreSearchedLikeTheWeb() {
        // A number or a version is words to search for, as on the web (numberLike in web/omnibox.ts, #4530).
        XCTAssertEqual(PreviewAddress.parse("3.14"), "https://www.google.com/search?q=3.14")
        XCTAssertEqual(PreviewAddress.parse("1.2.3"), "https://www.google.com/search?q=1.2.3")
        XCTAssertEqual(PreviewAddress.parse("v1.2.3"), "https://www.google.com/search?q=v1.2.3")
        XCTAssertEqual(PreviewAddress.parse("2.0.1-beta.4"), "https://www.google.com/search?q=2.0.1-beta.4")
        XCTAssertEqual(PreviewAddress.parse("1.2.3.4.5"), "https://www.google.com/search?q=1.2.3.4.5")
        XCTAssertEqual(PreviewAddress.parse("127.1"), "https://www.google.com/search?q=127.1")
        // A four-part IPv4 address and a site whose last label has a letter stay addresses.
        XCTAssertEqual(PreviewAddress.parse("10.0.0.1:3000"), "http://10.0.0.1:3000")
        XCTAssertEqual(PreviewAddress.parse("192.168.1.1/x"), "http://192.168.1.1/x")
        XCTAssertEqual(PreviewAddress.parse("example.com"), "https://example.com")
        XCTAssertEqual(PreviewAddress.parse("v2.example.com"), "https://v2.example.com")
    }

    func testBrowserPickVisibleRect() {
        let pick = BrowserPick(name: "button", selector: "#save", component: "Toolbar", url: "https://example.com", rect: ["x": 0.25, "y": 0.5, "w": 0.5, "h": 0.25])
        let visible = pick.visible(in: CGRect(x: 0, y: 0, width: 400, height: 800))
        XCTAssertEqual(visible, CGRect(x: 100, y: 400, width: 200, height: 200))

        let offscreen = BrowserPick(name: "div", selector: "div", component: nil, url: nil, rect: ["x": 2.0, "y": 2.0, "w": 0.2, "h": 0.2])
        XCTAssertNil(offscreen.visible(in: CGRect(x: 0, y: 0, width: 400, height: 800)))

        let zero = BrowserPick(name: "div", selector: "div", component: nil, url: nil, rect: ["x": 0.1, "y": 0.1, "w": 0, "h": 0.2])
        XCTAssertNil(zero.visible(in: CGRect(x: 0, y: 0, width: 400, height: 800)))
    }

    func testBrowserDraftMessage() {
        let pick = BrowserPick(name: "button\nprimary", selector: "#go", component: "Header · at App.tsx:10", url: "https://example.com", rect: ["x": 0, "y": 0, "w": 1, "h": 1])
        let withImage = BrowserDraft(url: "https://example.com", image: Data([1, 2, 3]), pick: pick).message("Make it blue", path: "/tmp/shot.png")
        XCTAssertTrue(withImage.hasPrefix("Make it blue\n\n\(PickedBlock.head)\n- [image #1]: button primary\n  selector: #go\n  page: https://example.com\n  react: Header · at App.tsx:10"))
        XCTAssertTrue(withImage.hasSuffix("\(Attachments.marker)\n- /tmp/shot.png (image #1)"))

        let parsed = PickedBlock.split(Attachments.split(withImage).body)
        XCTAssertEqual(parsed.body, "Make it blue")
        XCTAssertEqual(parsed.picks.count, 1)
        XCTAssertEqual(parsed.picks[0].n, 1)
        XCTAssertEqual(parsed.picks[0].selector, "#go")

        let noImage = BrowserDraft(url: "https://example.com", image: nil, pick: pick).message("Fix padding", path: nil)
        XCTAssertTrue(noImage.contains("- element: button primary"))
        XCTAssertFalse(noImage.contains(Attachments.marker))

        let areaShot = BrowserDraft(url: "https://example.com", image: Data([9]), pick: nil).message("Check layout", path: "/tmp/area.png")
        XCTAssertTrue(areaShot.contains("Screenshot of https://example.com"))
        XCTAssertTrue(areaShot.contains("- /tmp/area.png (image #1)"))
    }

    func testBrowserEventParsing() throws {
        func parse(_ json: String) throws -> BrowserEvent? {
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
            return BrowserEvent.parse(obj)
        }

        if case let .suggest(id, list) = try XCTUnwrap(parse(#"{"t":"suggest","id":7,"list":[{"url":"https://a.test","title":"A"}]}"#)) {
            XCTAssertEqual(id, 7)
            XCTAssertEqual(list.count, 1)
            XCTAssertEqual(list[0].url, "https://a.test")
            XCTAssertEqual(list[0].title, "A")
        } else {
            XCTFail("expected suggest")
        }

        if case let .downloads(list) = try XCTUnwrap(parse(#"{"t":"downloads","list":[{"id":"d1","task":"t1","name":"report.pdf","url":"https://a.test/r","state":"done","path":"/tmp/report.pdf"}]}"#)) {
            XCTAssertEqual(list.count, 1)
            XCTAssertEqual(list[0].id, "d1")
            XCTAssertEqual(list[0].path, "/tmp/report.pdf")
        } else {
            XCTFail("expected downloads")
        }

        if case let .pins(list) = try XCTUnwrap(parse(#"{"t":"pins","list":[{"id":3,"task":"t1","url":"https://a.test#top","note":"Align","n":1}]}"#)) {
            XCTAssertEqual(list.count, 1)
            XCTAssertEqual(list[0].id, 3)
            XCTAssertEqual(list[0].n, 1)
        } else {
            XCTFail("expected pins")
        }

        let thumb = Data([0xFF, 0xD8]).base64EncodedString()
        if case let .steps(list) = try XCTUnwrap(parse(#"{"t":"steps","steps":[{"id":1,"task":"t1","tool":"browser_click","url":"https://a.test","thumb":"\#(thumb)"}]}"#)) {
            XCTAssertEqual(list.count, 1)
            XCTAssertEqual(list[0].tool, "browser_click")
            XCTAssertEqual(list[0].thumb, Data([0xFF, 0xD8]))
        } else {
            XCTFail("expected steps")
        }

        if case let .step(step) = try XCTUnwrap(parse(#"{"t":"step","step":{"id":2,"task":"t1","tool":"browser_navigate","url":"https://b.test"}}"#)) {
            XCTAssertEqual(step.id, 2)
            XCTAssertNil(step.thumb)
        } else {
            XCTFail("expected step")
        }

        let fileData = Data("hello".utf8).base64EncodedString()
        if case let .file(name, data) = try XCTUnwrap(parse(#"{"t":"file","name":"../dir/note.txt","data":"\#(fileData)"}"#)) {
            XCTAssertEqual(name, "note.txt")
            XCTAssertEqual(data, Data("hello".utf8))
        } else {
            XCTFail("expected file")
        }

        let png = Data([1, 2, 3]).base64EncodedString()
        if case let .capture(pick, image) = try XCTUnwrap(parse(##"{"t":"picked","info":{"name":"a","selector":"#x","url":"https://a.test","rect":{"x":10,"y":20,"w":30,"h":40}},"shot":"\##(png)"}"##)) {
            XCTAssertEqual(pick?.selector, "#x")
            XCTAssertEqual(image, Data([1, 2, 3]))
        } else {
            XCTFail("expected picked")
        }

        if case let .capture(pick, image) = try XCTUnwrap(parse(#"{"t":"shot","data":"\#(png)"}"#)) {
            XCTAssertNil(pick)
            XCTAssertEqual(image, Data([1, 2, 3]))
        } else {
            XCTFail("expected shot")
        }

        XCTAssertTrue(sameBrowserPage("https://a.test/p#one", "https://a.test/p#two"))
        XCTAssertFalse(sameBrowserPage("https://a.test/p", "https://a.test/q"))
    }
}

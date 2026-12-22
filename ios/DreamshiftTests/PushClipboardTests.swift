import XCTest
@testable import Dreamshift

final class PushClipboardTests: XCTestCase {
    func testClipboardPushRoutesToNamedSavedServer() {
        let saved = ["net:a.example.com", "net:b.example.com"]
        XCTAssertEqual(Push.clipboardServer(info: ["open": "clipboard", "clip": "c1", "sid": "net:b.example.com"], saved: saved, current: "net:a.example.com"), "net:b.example.com")
        XCTAssertNil(Push.clipboardServer(info: ["open": "clipboard", "clip": "c1", "sid": "net:removed.example.com"], saved: saved, current: "net:a.example.com"))
        XCTAssertEqual(Push.clipboardServer(info: ["open": "clipboard", "clip": "c1"], saved: saved, current: "net:a.example.com"), "net:a.example.com")
    }
}

import XCTest
@testable import Dreamshift

final class PushFailureTests: XCTestCase {
    func testRefusedButtonShowsTheServersReason() {
        XCTAssertEqual(Push.failureText(APIError.http(403, "Only Max can set a reminder on this chat.")), "Only Max can set a reminder on this chat.")
        XCTAssertEqual(Push.failureText(APIError.http(502, "")), "Error 502")
        XCTAssertEqual(Push.failureText(APIError.offline("timeout")), "Dreamshift was not reachable. Open the chat to answer.")
    }
}

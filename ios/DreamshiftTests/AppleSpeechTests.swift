import XCTest
@testable import Dreamshift

final class AppleSpeechTests: XCTestCase {
    func testCandidateLocalesKeepsSingleConfiguredLanguage() {
        XCTAssertEqual(AppleSpeech.candidateLocales(chosen: nil, heard: "", languages: ["en"]).map(\.identifier), ["en-US"])
        XCTAssertEqual(AppleSpeech.candidateLocales(chosen: nil, heard: "", languages: ["fr"]).map(\.identifier), ["fr"])
        XCTAssertEqual(AppleSpeech.candidateLocales(chosen: nil, heard: "", languages: ["de", "fr"]).map(\.identifier).count, 2)
        XCTAssertEqual(AppleSpeech.candidateLocales(chosen: nil, heard: "", languages: []).map(\.identifier).count, 2)
    }
}

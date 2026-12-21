import AVFoundation
import Foundation
import NaturalLanguage
import Speech

/// Settings › Voice › Speech service (this device only): who makes the final text of a dictation.
/// - This device (the default where the phone has it, `standard`): Apple's on-device speech to text (SpeechAnalyzer, iOS 26). The audio never leaves the phone; the AI
///   clean-up (POST /api/dictate/cleanup) still runs in Dreamshift. Voice messages stay with Dreamshift either way.
/// - Dreamshift (the default before iOS 26): the server or the computer (POST /api/dictate).
enum SpeechToText {
    static let key = "speechToText"
    static let taskdesk = "taskdesk"
    static let device = "device"

    /// Apple's on-device engine can run here: iOS 26, an app built with the iOS 26 SDK, and a device that has it.
    static var deviceAvailable: Bool {
        #if compiler(>=6.2)
        if #available(iOS 26, *) { return SpeechTranscriber.isAvailable }
        #endif
        return false
    }

    /// This device's speech to text unless the person picked Dreamshift: the default where the phone has it (nothing to
    /// download, nothing on the server's CPU).
    static var onDevice: Bool { (UserDefaults.standard.string(forKey: key) ?? device) == device && deviceAvailable }
    /// What Settings › Voice shows while the person picked nothing.
    static var standard: String { deviceAvailable ? device : taskdesk }
}

/// Apple's on-device speech to text for the final text of a dictation.
enum AppleSpeech {
    enum Failure: LocalizedError {
        case unavailable, unsupported, noModel
        var errorDescription: String? {
            switch self {
            case .unavailable: return tr("Apple's speech to text needs iOS 26.")
            case .unsupported: return tr("Apple's speech to text does not support this language.")
            case .noModel: return tr("Apple's speech model could not be downloaded.")
            }
        }
    }

    /// The language to transcribe: the live text's language when one is set; for German + English the one the live
    /// text reads like, else the phone's own language (English or German).
    /// `languages`: the person's speech languages (Settings › Voice): one is always used; several: the one the live
    /// text reads like (German and English by their own scores, others by Apple's language recognizer).
    static func locale(chosen: Locale?, heard: String, languages: [String] = []) -> Locale {
        if let chosen { return chosen }
        let de = Locale(identifier: "de-DE"), en = Locale(identifier: "en-US")
        let text = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        let mine = languages.map { $0.lowercased() }
        if mine.count == 1 { return mine[0] == "de" ? de : mine[0] == "en" ? en : Locale(identifier: mine[0]) }
        if mine.count > 1, Set(mine) != Set(["de", "en"]) {
            if text.split(separator: " ").count >= 2 {
                let r = NLLanguageRecognizer()
                r.languageConstraints = mine.map { NLLanguage(rawValue: $0) }
                r.processString(text)
                if let l = r.dominantLanguage?.rawValue, mine.contains(l) { return l == "de" ? de : l == "en" ? en : Locale(identifier: l) }
            }
            let phone = Locale.preferredLanguages.compactMap { $0.split(separator: "-").first.map { String($0).lowercased() } }
            let first = phone.first(where: mine.contains) ?? mine[0]
            return first == "de" ? de : first == "en" ? en : Locale(identifier: first)
        }
        if text.split(separator: " ").count >= 2 {
            return DualLive.score(text, .english) > DualLive.score(text, .german) ? en : de
        }
        return Locale.preferredLanguages.first?.hasPrefix("en") == true ? en : de
    }

    /// Candidate locales in priority order for automatic language detection: the predicted locale first, followed by
    /// the remaining configured languages (or German + English by default, up to 3 total).
    static func candidateLocales(chosen: Locale?, heard: String, languages: [String] = []) -> [Locale] {
        if let chosen { return [chosen] }
        let de = Locale(identifier: "de-DE"), en = Locale(identifier: "en-US")
        let first = locale(chosen: nil, heard: heard, languages: languages)
        let mine = languages.map { $0.lowercased() }
        if mine.count == 1 { return [first] }
        let all: [Locale] = mine.count > 1
            ? mine.prefix(3).map { $0 == "de" ? de : $0 == "en" ? en : Locale(identifier: $0) }
            : [de, en]
        var out: [Locale] = [first]
        for loc in all where !out.contains(where: { $0.identifier.lowercased() == loc.identifier.lowercased() }) {
            out.append(loc)
        }
        return Array(out.prefix(3))
    }

    /// Transcribes a recorded WAV file on this device, automatically verifying the language when multiple languages
    /// are active: tries the predicted locale first and only runs the remaining candidate(s) sequentially if confidence
    /// is low (< 0.82) or empty, so iOS never runs two SpeechAnalyzers concurrently.
    static func transcribeAuto(file: URL, chosen: Locale?, heard: String, languages: [String] = [], downloading: @escaping @MainActor @Sendable (Bool) -> Void) async throws -> String {
        let candidates = candidateLocales(chosen: chosen, heard: heard, languages: languages)
        guard candidates.count > 1 else {
            return try await transcribe(file: file, locale: candidates[0], downloading: downloading)
        }
        #if compiler(>=6.2)
        if #available(iOS 26, *), SpeechTranscriber.isAvailable {
            var best: (text: String, confidence: Double)?
            var lastError: Error?
            for (index, wanted) in candidates.enumerated() {
                do {
                    let resolved = try await AppleSpeechEngine.prepare(wanted, downloading: downloading)
                    let r = try await AppleSpeechEngine.scored(resolved, file: file)
                    if best == nil || (!r.text.isEmpty && r.confidence > best!.confidence) {
                        best = r
                    }
                    if index == 0, !r.text.isEmpty, r.confidence >= 0.82 {
                        return r.text
                    }
                } catch {
                    lastError = error
                }
            }
            if let best { return best.text }
            throw lastError ?? Failure.unavailable
        }
        #endif
        throw Failure.unavailable
    }

    /// The text of a recorded WAV file, made on this device. `downloading(true)` while Apple's model for the language
    /// downloads (once per language).
    static func transcribe(file: URL, locale: Locale, downloading: @escaping @MainActor @Sendable (Bool) -> Void) async throws -> String {
        #if compiler(>=6.2)
        if #available(iOS 26, *), SpeechTranscriber.isAvailable {
            let resolved = try await AppleSpeechEngine.prepare(locale, downloading: downloading)
            return try await AppleSpeechEngine.transcribe(resolved, file: file)
        }
        #endif
        throw Failure.unavailable
    }
}

#if compiler(>=6.2)
// SpeechAnalyzer needs the iOS 26 SDK (Xcode 26) to build; on older SDKs this part is left out.
@available(iOS 26, *)
enum AppleSpeechEngine {
    static func makeTranscriber(for locale: Locale) -> SpeechTranscriber {
        let preset = SpeechTranscriber.Preset.timeIndexedTranscriptionWithAlternatives
        return SpeechTranscriber(
            locale: locale,
            transcriptionOptions: preset.transcriptionOptions,
            reportingOptions: preset.reportingOptions.subtracting([.alternativeTranscriptions]),
            attributeOptions: preset.attributeOptions.union([.transcriptionConfidence])
        )
    }

    /// Downloads Apple's model for the locale when it is not on the device yet; the supported locale.
    static func prepare(_ wanted: Locale, downloading: @escaping @MainActor @Sendable (Bool) -> Void) async throws -> Locale {
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) else { throw AppleSpeech.Failure.unsupported }
        let transcriber = makeTranscriber(for: locale)
        switch await AssetInventory.status(forModules: [transcriber]) {
        case .installed:
            break
        case .supported, .downloading:
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                await downloading(true)
                do {
                    try await request.downloadAndInstall()
                } catch {
                    await downloading(false)
                    throw AppleSpeech.Failure.noModel
                }
                await downloading(false)
            }
        case .unsupported:
            throw AppleSpeech.Failure.unsupported
        @unknown default:
            throw AppleSpeech.Failure.noModel
        }
        return locale
    }

    static func transcribe(_ locale: Locale, file: URL) async throws -> String {
        try await scored(locale, file: file).text
    }

    static func scored(_ locale: Locale, file: URL) async throws -> (text: String, confidence: Double) {
        let audioFile = try AVAudioFile(forReading: file)
        let transcriber = makeTranscriber(for: locale)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let collector = Task { () throws -> ([String], Double, Double) in
            var texts: [String] = []
            var weighted = 0.0
            var total = 0.0
            for try await result in transcriber.results where result.isFinal {
                let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { texts.append(text) }
                for run in result.text.runs {
                    guard let c = run.transcriptionConfidence else { continue }
                    let n = Double(result.text[run.range].characters.count)
                    weighted += c * n
                    total += n
                }
            }
            return (texts, weighted, total)
        }
        if let last = try await analyzer.analyzeSequence(from: audioFile) {
            try await analyzer.finalizeAndFinish(through: last)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        let (texts, weighted, total) = try await collector.value
        return (texts.joined(separator: " "), total > 0 ? weighted / total : 0)
    }
}
#endif

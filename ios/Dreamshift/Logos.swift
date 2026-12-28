// Made by scripts/phone-logos.mjs from web/Logo.tsx and the tints in web/styles.css: do not edit.
import SwiftUI

/// The provider logos (asset catalog `logo-<key>`, template images) and their brand tints, as on the web.
enum Logos {
    static let keys: Set<String> = ["claude", "codex", "openrouter", "ollama", "lmstudio", "antigravity", "kiro", "opencode", "cursor", "gemini", "github-copilot-cli", "muse-code", "goose", "qwen-code", "grok-build", "devin", "anthropic"]
    static let tints: [String: UInt32] = ["claude": 0xD97757, "openrouter": 0x8B8EF5, "antigravity": 0x4285F4]
}

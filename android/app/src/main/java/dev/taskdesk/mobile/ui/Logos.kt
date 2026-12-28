// Made by scripts/phone-logos.mjs from web/Logo.tsx and the tints in web/styles.css: do not edit.
package dev.taskdesk.mobile.ui

import dev.taskdesk.mobile.R

/** The provider logos (res/drawable/logo_*.xml) and their brand tints, as on the web. */
object Logos {
    val drawables: Map<String, Int> = mapOf(
        "claude" to R.drawable.logo_claude,
        "codex" to R.drawable.logo_codex,
        "openrouter" to R.drawable.logo_openrouter,
        "ollama" to R.drawable.logo_ollama,
        "lmstudio" to R.drawable.logo_lmstudio,
        "antigravity" to R.drawable.logo_antigravity,
        "kiro" to R.drawable.logo_kiro,
        "opencode" to R.drawable.logo_opencode,
        "cursor" to R.drawable.logo_cursor,
        "gemini" to R.drawable.logo_gemini,
        "github-copilot-cli" to R.drawable.logo_github_copilot_cli,
        "muse-code" to R.drawable.logo_muse_code,
        "goose" to R.drawable.logo_goose,
        "qwen-code" to R.drawable.logo_qwen_code,
        "grok-build" to R.drawable.logo_grok_build,
        "devin" to R.drawable.logo_devin,
        "anthropic" to R.drawable.logo_anthropic,
    )
    val tints: Map<String, Long> = mapOf("claude" to 0xFFD97757, "openrouter" to 0xFF8B8EF5, "antigravity" to 0xFF4285F4)
}

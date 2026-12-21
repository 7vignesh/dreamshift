// Cua Driver must never take the person's real mouse, keyboard focus or window order while they work.
// One rule for both guards: Dreamshift's proxy for `cua_mac` and `cua_pc` (server/macpointer.ts) and the kit hook
// `cua-background` (hooks/cua-background.mjs) for sessions on the Mac itself (`cua-driver`). Pure.
//
// Refused:
// - `delivery_mode: "foreground"` on any tool (fronts the window, drives the real pointer or HID keys)
// - pointer actions on the desktop scope (`scope: "desktop"` or a desktop `target`): they move the real pointer
// - keyboard actions on the desktop scope: they go to whatever app is in front, the person's app
// - `bring_to_front` (activates an app and leaves it in front) and `set_window_frame` (moves the person's windows)
// - the same inside `run_steps` and `run_script`

/** Pointer actions whose desktop scope moves the real pointer (reads such as get_desktop_state stay allowed). */
const POINTER = new Set(['click', 'double_click', 'right_click', 'move_cursor', 'drag', 'scroll'])
/** Keyboard actions whose desktop scope types into the frontmost app. */
const KEYS = new Set(['press_key', 'hotkey', 'type_text'])
/** Tools that always take the front or move the person's windows. */
const ALWAYS = new Map([
  ['bring_to_front', 'bring_to_front (it activates the app and leaves it in front)'],
  ['set_window_frame', 'set_window_frame (it moves and resizes the person\'s windows)'],
])

/** The tool name without an MCP prefix: `mcp__cua-driver__click` and `mcp__cua_mac__click` are `click`. */
export function bareTool(name) {
  const n = String(name ?? '')
  return n.startsWith('mcp__') ? n.slice(n.lastIndexOf('__') + 2) : n
}

/** Why this Cua Driver call would take the person's real pointer, focus or windows; null when it stays in the background. */
export function realPointerUse(tool, args) {
  const always = ALWAYS.get(tool)
  if (always) return always
  if (!args || typeof args !== 'object') return null
  if (args.delivery_mode === 'foreground') return `${tool} with delivery_mode "foreground"`
  const desktop = args.scope === 'desktop' || args.target?.kind === 'desktop'
  if (desktop && POINTER.has(tool)) return `${tool} on the desktop scope`
  if (desktop && KEYS.has(tool)) return `${tool} on the desktop scope (it types into the app in front)`
  if (tool === 'run_steps' && Array.isArray(args.steps)) {
    for (const s of args.steps) {
      const why = typeof s?.tool === 'string' ? realPointerUse(bareTool(s.tool), s.args) : null
      if (why) return `run_steps: ${why}`
    }
  }
  if (tool === 'run_script') {
    const src = JSON.stringify(args)
    if (/delivery_mode\W{0,6}foreground/.test(src)) return 'run_script with delivery_mode "foreground"'
    if (/scope\W{0,6}desktop|kind\W{0,6}desktop/.test(src)) return 'run_script with a desktop-scoped action'
    const t = [...ALWAYS.keys()].find(k => new RegExp(`\\b${k}\\b`).test(src))
    if (t) return `run_script with ${t}`
  }
  return null
}

/** Browsers by name or bundle id, for `open -a`/`-b`. */
const BROWSER = /\b(google chrome|chrome|chromium|microsoft edge|brave browser|arc|safari|firefox|vivaldi|opera)\b|\bcom\.(google\.chrome|apple\.safari|microsoft\.edgemac|brave\.browser|vivaldi\.vivaldi|operasoftware\.opera)|\bcompany\.thebrowser\.browser|\borg\.(chromium\.chromium|mozilla\.firefox)/i
/** One `open` call of a shell command: its arguments up to the next ; & | ) or line end. */
const OPEN = /(?:^|[;&|(\n`]|\$\()\s*(?:sudo\s+)?(?:command\s+)?(?:\/usr\/bin\/)?open\s+([^;&|\n`)]*)/g

/**
 * Why this shell command on the Mac (run_on_mac) would bring an app to the front while the person works; null when it
 * would not. `open <url>` and `open -a <browser>` front the browser (Chrome activates itself, also with -g; tested on
 * macOS 26), and so does AppleScript's `activate`. Cua Driver's launch_app with `urls` opens the page with the browser
 * left in the background.
 */
export function frontingCommand(command) {
  const s = String(command ?? '')
  for (const m of s.matchAll(OPEN)) {
    const a = m[1]
    if (/(^|\s)["']?[a-z][a-z0-9+.-]*:(\/\/|[^\s"']*@)/i.test(a)) return '`open` with an address (macOS brings the browser or app to the front, also with -g)'
    if (BROWSER.test(a)) return '`open` of a browser (it comes to the front, also with -g)'
  }
  if (/\bosascript\b/.test(s) && /\bactivate\b/.test(s)) return 'osascript with `activate` (it brings the app to the front)'
  return null
}

/** The text the agent reads instead of the call's result. */
export function refusalText(why, who = 'the person', where = 'the Mac') {
  return (
    `Refused: ${why} would take ${who}'s real mouse pointer, keyboard focus or windows on ${where} while they work. ` +
    'Stay in the background: element tokens (AX), background pixel clicks, set_value, invoke_menu, browser_* tools ' +
    'with their default delivery, browser_pointer, launch_app (it launches in the background; with `urls` it opens a page in the browser without fronting it). ' +
    'Open/Save panels: in list view (view menu button, then "List"), click a row\'s AXRow by element_token to select it, then press the panel\'s Open button; a sidebar place takes action "open" (it works even when it reports -25205). ' +
    `If a step truly needs the front window, ask ${who} to do that one step.`
  )
}

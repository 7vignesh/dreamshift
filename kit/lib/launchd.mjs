// LaunchAgents of the kit (sync, watcher, dashboard): write the plist, (re)load it, ask if it is loaded.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BIN, HOME, NODE, tryRun } from './util.mjs'

export const PLIST = label => path.join(HOME, 'Library', 'LaunchAgents', `${label}.plist`)
const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')

/** `<key>EnvironmentVariables</key>…` for the extra part of installAgent. */
export const envXml = env =>
  `<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join('')}</dict>`

// AssociatedBundleIdentifiers: macOS names these node jobs Dreamshift in Login Items (not "Node.js Foundation").
const plistXml = (label, args, extra, log) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${[NODE, BIN, ...args].map(a => `<string>${esc(a)}</string>`).join('')}</array>
  <key>AssociatedBundleIdentifiers</key><array><string>dev.taskdesk.app</string></array>
  ${extra}
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict></plist>
`

/** True when the agent is loaded and its plist already says exactly this. */
export function agentCurrent(label, args, extra, log) {
  let have
  try {
    have = fs.readFileSync(PLIST(label), 'utf8')
  } catch {
    return false
  }
  return have === plistXml(label, args, extra, log) && agentStatus(label) === 'loaded'
}

/**
 * Writes the plist for `taskdesk <args>` and loads it; returns null or the launchctl error.
 * `ifChanged` (Dreamshift's update): an agent that is loaded with the same plist keeps running. `afterPid`: this
 * agent is the one running us (the sync job), so it is reloaded only once that process has ended.
 */
export function installAgent(label, args, extra, log, { ifChanged = false, afterPid } = {}) {
  if (ifChanged && agentCurrent(label, args, extra, log)) return null
  const uid = process.getuid()
  fs.mkdirSync(path.dirname(PLIST(label)), { recursive: true })
  fs.mkdirSync(path.dirname(log), { recursive: true })
  fs.writeFileSync(PLIST(label), plistXml(label, args, extra, log))
  if (afterPid) {
    // bootout would end this very process (and setup with it); a detached shell does it afterwards.
    const sh = 'while kill -0 "$0" 2>/dev/null; do sleep 1; done; launchctl bootout "gui/$1/$2"; sleep 1; launchctl bootstrap "gui/$1" "$3"'
    spawn('/bin/sh', ['-c', sh, String(afterPid), String(uid), label, PLIST(label)], { detached: true, stdio: 'ignore' }).unref()
    return null
  }
  tryRun('launchctl', ['bootout', `gui/${uid}/${label}`])
  // launchd may still be stopping the old instance ("Bootstrap failed: 5"), so try a few times.
  let r
  for (let i = 0; i < 6; i++) {
    r = tryRun('launchctl', ['bootstrap', `gui/${uid}`, PLIST(label)])
    if (r.ok) return null
    tryRun('sleep', ['0.5'])
  }
  return r.err.trim()
}

/** Restarts a loaded agent in place (new code, same plist); false when it is not loaded. */
export function restartAgent(label) {
  if (agentStatus(label) !== 'loaded') return false
  return tryRun('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${label}`]).ok
}

/** Stops the agent and deletes its plist. */
export function removeAgent(label) {
  const uid = process.getuid?.()
  if (uid !== undefined) tryRun('launchctl', ['bootout', `gui/${uid}/${label}`])
  fs.rmSync(PLIST(label), { force: true })
}

export function agentStatus(label) {
  // launchd exists on a Mac; Windows has no process.getuid (and no launchctl).
  const uid = process.getuid?.()
  const r = uid === undefined ? { ok: false } : tryRun('launchctl', ['print', `gui/${uid}/${label}`])
  return r.ok ? 'loaded' : 'not loaded'
}

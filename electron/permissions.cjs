// The macOS permissions Taskdesk.app itself uses, for the first-start screen "Allow Dreamshift on this Mac".
//   Accessibility     paste dictated text into other apps
//   Input Monitoring  see the fn key (dictation)
//   Microphone        dictation
// (Notifications are the page's own: Notification.permission. Cua Driver's two permissions belong to CuaDriver.app;
// the server reports them: server/macperms.ts.) Pure parts here, so a test can run them without Electron.
const PANES = {
  accessibility: 'Privacy_Accessibility',
  inputMonitoring: 'Privacy_ListenEvent',
  microphone: 'Privacy_Microphone',
  screenRecording: 'Privacy_ScreenCapture',
};
const KINDS = Object.keys(PANES);

/** The System Settings address of a permission's pane, or null for an unknown kind. */
const paneUrl = (kind) => (PANES[kind] ? `x-apple.systempreferences:com.apple.preference.security?${PANES[kind]}` : null);

/**
 * The state of each permission as the page shows it.
 * @param {{ accessibility: boolean, microphone: string, helper: string }} raw
 *   microphone: Electron's media access status; helper: the fn helper's state (starting | ready | noperm | missing).
 */
function describe(raw) {
  return {
    accessibility: !!raw.accessibility,
    microphone: raw.microphone === 'granted',
    // The fn helper checks Input Monitoring itself and says so; before it answers (or without Xcode tools) it is unknown.
    inputMonitoring: raw.helper === 'ready' ? true : raw.helper === 'noperm' ? false : null,
  };
}

/**
 * What `permissions:status` answers on this platform. The Mac: its three permissions (`describe`). Windows: only the
 * microphone, its Settings › Privacy & security › Microphone switch (Electron reads it there too), so the "blocked" line
 * under a box with a mic clears once the person turned it on and comes back to the app, as on the Mac (#1348). Linux
 * has no such switch: null. `read` gives the raw values, only for the platform that has them.
 * @param {string} platform process.platform
 * @param {() => { accessibility?: boolean, microphone: string, helper?: string }} read
 */
function statusFor(platform, read) {
  if (platform === 'darwin') return describe(read());
  if (platform === 'win32') return { microphone: read().microphone === 'granted' };
  return null;
}

/**
 * Whether the Mac's fn helper (native/fnkey.swift) runs: only on a Mac while the person's voice input is on (Settings ›
 * Behavior). It never asks macOS for a permission by itself, and its start checks only Input Monitoring, never
 * Accessibility: AXIsProcessTrusted() alone puts Dreamshift into the Accessibility list (#1426).
 */
const wantsFnHelper = ({ platform, voiceOff = false, quitting = false }) => platform === 'darwin' && !voiceOff && !quitting;

// Pages from outside (the local browser, a shared page) get no permissions: Electron grants every request when a
// session has no handler. Full screen and writing to the clipboard stay, like a browser tab without prompts.
const WEB_ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write']);
/** Sets the handlers of an Electron session so that only WEB_ALLOWED permissions pass. */
function denyPermissions(ses) {
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(WEB_ALLOWED.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => WEB_ALLOWED.has(permission));
  ses.setDevicePermissionHandler(() => false);
}

module.exports = { WEB_ALLOWED, denyPermissions, PANES, KINDS, paneUrl, describe, statusFor, wantsFnHelper };

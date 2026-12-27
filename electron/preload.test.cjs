// The desktop app offers the page the same calls on every platform (preload.cjs). A call that exists only on some
// platforms must be named in ONLY_ON with its reason; anything else fails here, so a new call cannot end up Mac-only
// by accident (it has happened before).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');

function bridges(platform) {
  const named = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => (named[name] = value) },
    ipcRenderer: { invoke: () => Promise.resolve(), send: () => {}, on: () => {}, removeListener: () => {} },
  };
  const sandbox = {
    require: (m) => (m === 'electron' ? electron : require(m)),
    window: { addEventListener: () => {} },
    process: { platform },
  };
  vm.runInNewContext(SRC, sandbox);
  return named;
}

function exposed(platform) {
  return Object.keys(bridges(platform).dreamshiftApp).sort();
}

test('the calls are window.dreamshiftApp, and window.taskdeskApp too for pages of older servers (until 2027-06-30)', () => {
  for (const platform of PLATFORMS) {
    const b = bridges(platform);
    assert.deepEqual(Object.keys(b).sort(), ['dreamshiftApp', 'taskdeskApp'], platform);
    assert.equal(b.taskdeskApp, b.dreamshiftApp, platform);
  }
});

const PLATFORMS = ['darwin', 'win32', 'linux'];
// Calls allowed to differ, and where they exist. Keep it in step with ONLY_ON in preload.cjs: adding a line here is
// a decision (is there really no way to have it everywhere?), not a way to make the test pass.
const EXPECTED_ONLY_ON = {
  permissions: ['darwin', 'win32'],
  askPermission: ['darwin', 'win32'],
  chromeProfiles: ['darwin'],
  useChromeSignIn: ['darwin'],
  appleSpeech: ['darwin'],
  setAppleSpeech: ['darwin'],
  appleSpeechTest: ['darwin'],
  appleSpeechLiveStart: ['darwin'],
  appleSpeechLiveChunk: ['darwin'],
  appleSpeechLiveStop: ['darwin'],
  onAppleSpeechLive: ['darwin'],
};

test('every platform gets the same calls, except the named ones', () => {
  const all = new Set(PLATFORMS.flatMap(exposed));
  for (const platform of PLATFORMS) {
    const has = new Set(exposed(platform));
    for (const name of all) {
      const only = EXPECTED_ONLY_ON[name];
      const want = !only || only.includes(platform);
      assert.equal(has.has(name), want, `${name} on ${platform}: ${want ? 'missing' : 'should not be there'}`);
    }
  }
});

test('the shared settings are there everywhere', () => {
  for (const platform of PLATFORMS) {
    const has = exposed(platform);
    for (const name of ['dictate', 'bringToFront', 'capture', 'openApproval', 'updateNow', 'updateProgress', 'onUpdateProgress', 'appUpdate', 'onAppUpdate', 'updateChannel', 'setUpdateChannel', 'servers', 'switchServer', 'removeServer', 'signOut', 'deviceRemoved', 'addServer', 'nameServer', 'onServersChanged', 'joinServer', 'setupServer', 'serverSetupStart', 'serverSetupState', 'onServerSetup', 'serverSetupJoin', 'serverSetupForget', 'setLanguage', 'setBrand', 'openCreateServer', 'leaveSetup', 'createServerStart', 'createServerState', 'onCreateServer', 'createServerAct', 'createServerToken', 'createServerOpenUrl', 'cloudAvailable', 'openCloud', 'oauthCallbackStart', 'oauthCallbackExpect', 'oauthCallbackCancel', 'onOAuthCallbackDone', 'meshSsh']) {
      assert.ok(has.includes(name), `${name} on ${platform}`);
    }
  }
});

test('clipboard_set: the desktop app writes the clipboard on every platform (Mac, Windows, Linux)', () => {
  for (const platform of PLATFORMS) assert.ok(exposed(platform).includes('clipboardWrite'), platform);
});

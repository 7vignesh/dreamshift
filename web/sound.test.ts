import assert from "node:assert/strict";
import { test } from "node:test";

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
};
const { desktopSoundBridge, isDesktopAudioHost, loadSharedSounds, pickedSound, pickSound, playSound, soundChoices, soundOnAt } = await import("./sound.ts");

test("the picked sound: a built-in or a shared id, else the chime", () => {
  assert.equal(pickedSound(), "chime");
  pickSound("marimba");
  assert.equal(pickedSound(), "marimba");
  pickSound("s-mxgam55gab12");
  assert.equal(pickedSound(), "s-mxgam55gab12");
  pickSound("nope");
  assert.equal(pickedSound(), "chime");
});

test("the built-ins come first, Chime the default", () => {
  assert.deepEqual(soundChoices().map((c) => c.id).slice(0, 2), ["chime", "pop"]);
});

test("the Needs you sound: off on a new device, kept on a device that used Dreamshift before, a saved choice wins", () => {
  const at = (m: Record<string, string>) => soundOnAt((k) => m[k] ?? null);
  assert.deepEqual(at({}), { on: false, keep: "1" });
  assert.deepEqual(at({ widgetSince: "1797400000000" }), { on: true, keep: "0" });
  assert.deepEqual(at({ tab: "needs" }), { on: true, keep: "0" });
  assert.deepEqual(at({ widgetSince: "1797400000000", needsYouSoundOff: "1" }), { on: false });
  assert.deepEqual(at({ needsYouSoundOff: "0" }), { on: true });
  assert.deepEqual(at({ needsYouSoundOff: "1" }), { on: false });
});

test("desktop audio host detection covers same-origin practice iframes and Electron user agents (#5179)", () => {
  const bridge = { soundAllowed: async () => false };
  const topDesktop = { dreamshiftApp: bridge } as unknown as Window;
  const practiceIframe = { parent: topDesktop } as unknown as Window;
  const crossOriginIframe = {} as Window;
  Object.defineProperty(crossOriginIframe, "parent", {
    get() {
      throw new Error("SecurityError");
    },
  });
  const plainBrowser = {} as Window;
  const electronNav = { userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/134.0 Electron/45.7.0 Safari/537.36" };
  const chromeNav = { userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/134.0 Safari/537.36" };

  assert.equal(desktopSoundBridge(topDesktop), bridge);
  assert.equal(desktopSoundBridge(practiceIframe), bridge);
  assert.equal(desktopSoundBridge(crossOriginIframe), undefined);
  assert.equal(desktopSoundBridge(plainBrowser), undefined);

  assert.equal(isDesktopAudioHost(topDesktop, chromeNav), true);
  assert.equal(isDesktopAudioHost(practiceIframe, chromeNav), true);
  assert.equal(isDesktopAudioHost(crossOriginIframe, electronNav), true);
  assert.equal(isDesktopAudioHost(plainBrowser, chromeNav), false);
});

test("playSound fails closed on macOS Electron when soundAllowed is missing or rejects (#5179)", async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevAudio = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  let audioCreated = 0;
  try {
    Object.defineProperty(globalThis, "AudioContext", {
      configurable: true,
      value: class FakeAudioContext {
        constructor() {
          audioCreated++;
        }
      },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 (Macintosh) Electron/45.7.0",
      },
    });

    // Unbridged Electron subframe on macOS: must not create AudioContext.
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    playSound("chime");
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(audioCreated, 0);

    // Same-origin iframe whose parent bridge rejects on macOS: must not create AudioContext.
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { parent: { dreamshiftApp: { soundAllowed: async () => { throw new Error("not allowed"); } } } },
    });
    playSound("chime");
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(audioCreated, 0);

    // Same-origin iframe whose parent bridge returns false: must not create AudioContext.
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { parent: { dreamshiftApp: { soundAllowed: async () => false } } },
    });
    playSound("chime");
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(audioCreated, 0);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete (globalThis as { window?: unknown }).window;
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (prevAudio) Object.defineProperty(globalThis, "AudioContext", prevAudio);
    else delete (globalThis as { AudioContext?: unknown }).AudioContext;
  }
});

test("loadSharedSounds: a picked shared sound that was removed falls back to the chime", async () => {
  const { plainApi } = await import("./api.ts");
  const prev = plainApi.sounds;
  try {
    pickSound("s-gone1234");
    plainApi.sounds = async () => [];
    await loadSharedSounds();
    assert.equal(pickedSound(), "chime");
    const kept = { id: "s-keep1234", name: "Keep", at: 1, mine: true, removable: true };
    pickSound(kept.id);
    plainApi.sounds = async () => [kept];
    await loadSharedSounds();
    assert.equal(pickedSound(), kept.id);
  } finally {
    plainApi.sounds = prev;
  }
});

// Settings › Voice (web/VoiceSettings.tsx): the local speech models (download, use, delete), where speech becomes text,
// the person's language, dictionary, filtering and clean-up, the machine's hardware and idle time, a test recording,
// and cloud keys. Agents may change the person's choices (every button of the app);
// keys and the machine's own settings only the person (an admin on a shared server).
import type { Router } from './router.ts';
import { chunksOf, json, readBody, route, tooLarge } from './router.ts';
import { isAdmin } from '../authz.ts';
import { isMultiplayer } from '../people.ts';
import { caps } from '../mode.ts';
import { getSettings } from '../settings.ts';
import { setLocalKey, storeKeyFor } from '../providers.ts';
import { cleanup, dictationStatus, speechRoute, transcribe } from '../dictate.ts';
import { SPEECH_MODELS, fitsMachine, recommend, speechModel } from '../speech/catalog.ts';
import { CLOUD_LABELS, DEFAULT_MODELS, KEY_NAMES, checkCloudKey, cloudKey, openRouterSpeechModels } from '../speech/cloud.ts';
import { engineLoaded, engineSupported, machineConfig, setMachineConfig, speechDevices, speechTier } from '../speech/engine.ts';
import { cleanupChoices, mainCleanupModel } from '../speech/llm.ts';
import { CLOUD_PROVIDERS, DEFAULT_CLEANUP_PROMPT, languagesOf, learnSpeechWords, prefsOf, setSpeechPrefs, speechPrefs, type CloudProvider } from '../speech/prefs.ts';
import { MODELS_DIR, cancel, download, ensureSilero, remove, stateOf, usedBytes } from '../speech/store.ts';

async function appleInfo(): Promise<{ available: boolean; locales: string[] }> {
  try {
    const a = await import('../speech/apple.ts');
    if (!a.appleSpeechHelper()) return { available: false, locales: [] };
    const locales = await a.appleSpeechLocales();
    return { available: locales.length > 0, locales };
  } catch {
    return { available: false, locales: [] };
  }
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] !== 'speech') return false;
    const person = ctx.person;
    const byPerson = ctx.actor.kind !== 'agent' && !ctx.via;
    const machineOwner = isAdmin(ctx) && byPerson;

    if (parts.length === 2 && method === 'GET') {
      const prefs = speechPrefs(person);
      const supported = engineSupported();
      const tier = supported ? await speechTier() : undefined;
      // No languages picked yet: only the app's language.
      const appLanguage = getSettings(person).language;
      const roles = recommend(SPEECH_MODELS, languagesOf(prefs, appLanguage), tier);
      const r = speechRoute(person);
      return json(res, 200, {
        supported,
        ...(supported ? {} : { reason: `no native speech library for ${process.platform}-${process.arch}` }),
        tier,
        devices: supported ? (await speechDevices()).map((d) => ({ name: d.description || d.name, type: d.deviceType })) : [],
        machine: { ...machineConfig(), editable: machineOwner, loaded: engineLoaded(), used: usedBytes(), dir: isMultiplayer() ? undefined : MODELS_DIR },
        canDownload: !isMultiplayer() || isAdmin(ctx),
        prefs,
        appLanguage,
        route: { engine: r.engine, label: r.label, ...(r.slow ? { slow: true } : {}) },
        status: dictationStatus(person),
        // Only models that fit this machine (fast enough on its hardware); one already here stays, to use or delete.
        models: SPEECH_MODELS.filter((m) => fitsMachine(m, tier) || stateOf(m.id).state !== 'downloadable').map((m) => ({ ...m, ...stateOf(m.id), active: (prefs.engine === 'local' || prefs.engine === 'auto') && r.model?.id === m.id, role: roles.get(m.id) })),
        apple: caps.keychain ? await appleInfo() : { available: false, locales: [] },
        cloud: CLOUD_PROVIDERS.map((p) => ({ id: p, label: CLOUD_LABELS[p], key: KEY_NAMES[p], hasKey: !!cloudKey(p, person), defaultModel: DEFAULT_MODELS[p] })),
        keysHere: caps.keychain || isMultiplayer(),
        cleanupChoices: await cleanupChoices(person),
        // The model the clean-up takes while the person picked none (shown as Recommended, preselected).
        cleanupDefault: await mainCleanupModel(person),
        defaultPrompt: DEFAULT_CLEANUP_PROMPT,
      });
    }
    // The person's dictation choices alone (languages, dictionary, snippets), for the phone apps' Settings › Voice.
    if (parts[2] === 'prefs' && parts.length === 3 && method === 'GET') return json(res, 200, { prefs: speechPrefs(person), appLanguage: getSettings(person).language });
    if (parts[2] === 'prefs' && method === 'POST') {
      const body = await readBody(req);
      if (body.model !== undefined && body.model !== null && !speechModel(String(body.model))) return json(res, 400, { error: 'Unknown model' });
      // Only the person points speech at a custom address: an agent could otherwise send their audio and key anywhere.
      if (!byPerson && body.cloud !== undefined) {
        const cur = speechPrefs(person).cloud;
        const next = prefsOf({ cloud: body.cloud }).cloud;
        const urlOf = (c: typeof cur) => (c?.provider === 'custom' ? (c.url ?? '') : null);
        if (urlOf(next) !== null && urlOf(next) !== urlOf(cur)) return json(res, 403, { error: 'Only the person can set a custom speech address.' });
      }
      return json(res, 200, { prefs: setSpeechPrefs(person, body) });
    }
    if (parts[2] === 'learn' && method === 'POST') {
      const body = await readBody(req);
      const list = Array.isArray(body.words) ? body.words.map(String) : [];
      return json(res, 200, learnSpeechWords(person, list));
    }
    if (parts[2] === 'machine' && method === 'POST') {
      if (!machineOwner) return json(res, 403, { error: isMultiplayer() ? 'Only an admin changes this server’s speech hardware.' : 'Only the person can do this.' });
      const body = await readBody(req);
      try {
        return json(res, 200, setMachineConfig({ ...(body.acceleration !== undefined ? { acceleration: body.acceleration as never } : {}), ...(body.unload !== undefined ? { unload: Number(body.unload) as never } : {}) }));
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }
    if (parts[2] === 'models' && parts[3] && method === 'POST') {
      const id = decodeURIComponent(parts[3]);
      const m = speechModel(id);
      if (!m) return json(res, 404, { error: 'Unknown model' });
      const action = parts[4];
      // A model too slow for this machine is not downloaded (also not by an agent's call).
      if ((action === 'download' || action === 'use') && stateOf(id).state === 'downloadable' && !fitsMachine(m, engineSupported() ? await speechTier() : undefined))
        return json(res, 400, { error: `${m.name} is too slow on this computer. Use Apple Speech on your Mac or iPhone, a smaller model, or a cloud service.` });
      if (action === 'download') {
        if (isMultiplayer() && !isAdmin(ctx)) return json(res, 403, { error: 'Ask an admin to download models on this server.' });
        if (!engineSupported()) return json(res, 400, { error: 'Local speech to text does not run on this machine.' });
        void download(m).then(() => ensureSilero()).catch(() => {});
        return json(res, 200, stateOf(id));
      }
      if (action === 'cancel') {
        if (isMultiplayer() && !isAdmin(ctx)) return json(res, 403, { error: 'Ask an admin to stop downloads on this server.' });
        return json(res, 200, { cancelled: cancel(id) });
      }
      if (action === 'delete') {
        if (isMultiplayer() && !isAdmin(ctx)) return json(res, 403, { error: 'Ask an admin to delete models on this server.' });
        remove(m);
        return json(res, 200, stateOf(id));
      }
      if (action === 'use') {
        // On a shared server only an admin's pick downloads (the disk is everyone's); others use what is there.
        if (!isMultiplayer() || isAdmin(ctx)) void download(m).catch(() => {});
        else if (!['installed', 'downloading', 'verifying'].includes(stateOf(id).state)) return json(res, 403, { error: 'Ask an admin to download this model on this server.' });
        return json(res, 200, { prefs: setSpeechPrefs(person, { engine: 'local', model: id }) });
      }
    }
    // The person's own key for a cloud service: kept like a provider key, never sent back.
    if (parts[2] === 'key' && method === 'POST') {
      if (!byPerson) return json(res, 403, { error: 'Only the person can set a key.' });
      const body = await readBody(req);
      const provider = body.provider as CloudProvider;
      if (!CLOUD_PROVIDERS.includes(provider)) return json(res, 400, { error: 'Unknown provider' });
      const value = typeof body.value === 'string' ? body.value.trim() : '';
      if (isMultiplayer() && !person) return json(res, 403, { error: 'Sign in first.' });
      // A new key is saved only when the service takes it (one second of quiet audio); removing one needs no check. A
      // custom address on a shared server is not tried: its answer would tell the person about hosts the server reaches
      // (a name may resolve to another address for the request than for checkCustomHost), and it only ever gets this
      // person's own key.
      if (value && !(provider === 'custom' && isMultiplayer())) {
        const url = provider === 'custom' ? (typeof body.url === 'string' && body.url.trim() ? body.url.trim() : speechPrefs(person).cloud?.url) : undefined;
        if (provider === 'custom' && !url) return json(res, 400, { error: 'Set the address first.' });
        const check = await checkCloudKey({ provider, ...(url ? { url } : {}) }, value);
        if (!check.ok) return json(res, 422, { error: check.message, reason: check.reason });
      }
      try {
        if (isMultiplayer()) {
          if (!person) return json(res, 403, { error: 'Sign in first.' });
          storeKeyFor(person, KEY_NAMES[provider], value);
        } else setLocalKey(KEY_NAMES[provider], value);
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
      return json(res, 200, { hasKey: !!cloudKey(provider, person) });
    }
    if (parts[2] === 'openrouter-models' && method === 'GET') return json(res, 200, { models: await openRouterSpeechModels() });
    // A test recording: the text the person's engine makes of it now, and how long it took.
    if (parts[2] === 'test' && method === 'POST') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of chunksOf(req)) {
        size += chunk.length;
        if (size > 30 * 1024 * 1024) return tooLarge(req, res, 'The recording is too long.');
        chunks.push(chunk);
      }
      const started = Date.now();
      try {
        const raw = await transcribe(Buffer.concat(chunks), 'auto', { person });
        const ms = Date.now() - started;
        // Then the clean-up, as a dictation does it (the raw text when it is off or fails).
        const t = Date.now();
        const text = raw ? await cleanup(raw, person).catch(() => raw) : '';
        return json(res, 200, { raw, text, ms, cleanupMs: raw ? Date.now() - t : 0, engine: speechRoute(person).label });
      } catch (e) {
        return json(res, 503, { error: (e as Error).message });
      }
    }
    return false;
  });
}

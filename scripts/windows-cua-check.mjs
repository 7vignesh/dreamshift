// CI (Desktop app (Windows)): Cua Driver's real install as the desktop app does it (electron/cuadriver.cjs): the newest
// stable release out for 3 days from GitHub, checked against SHA256SUMS and GitHub's digests, unpacked by .NET, every
// .exe's Authenticode signature checked, and `cua-driver --version` answers. Then a second check updates nothing.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createKeeper, ownRoot } = require('../electron/cuadriver.cjs');
const local = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cua-ci-'));
const env = { ...process.env, LOCALAPPDATA: local };
// GitHub's shared runners hit the API's anonymous rate limit (HTTP 403); the workflow's token lifts it, like mac-cua-check.mjs.
const token = process.env.GH_TOKEN;
const fetchImpl = (url, opts = {}) => (token && String(url).startsWith('https://api.github.com/') ? fetch(url, { ...opts, headers: { ...opts.headers, authorization: `Bearer ${token}` } }) : fetch(url, opts));
const keeper = createKeeper({ platform: 'windows', env, stateFile: path.join(local, 'state.json'), fetchImpl, log: (m) => console.log(`cua: ${m}`) });
const r = await keeper.check();
console.log(JSON.stringify(r));
if (r.did !== 'installed') throw new Error(`expected an install, got ${JSON.stringify(r)}`);
const exe = keeper.path();
if (!exe || !exe.startsWith(ownRoot(env))) throw new Error(`driver not in Dreamshift's folder: ${exe}`);
const again = await keeper.check();
if (again.did !== 'nothing' || again.version !== r.version) throw new Error(`second check: ${JSON.stringify(again)}`);
console.log(`ok: ${exe} (${r.version})`);

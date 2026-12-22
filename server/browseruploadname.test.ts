// A live view upload's file name never reaches outside its own temp folder: "." and ".." become "file", and the
// cleanup two hours later removes only that upload's folder (never the uploads folder or the server browser's data).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-bupn-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

mock.timers.enable({ apis: ['setTimeout'] });
const { LiveView, BROWSER_DIR } = await import('./browser.ts');

const upload = (v: any, name: string) => (LiveView.prototype as any).uploadChunk.call({}, v, { id: `u${Math.random().toString(36).slice(2, 8)}`, name, data: Buffer.from('hi').toString('base64') });

for (const name of ['.', '..', '../..', '']) {
  test(`an upload named ${JSON.stringify(name)} stays in its own folder, and its cleanup removes only that`, () => {
    const profile = path.join(BROWSER_DIR, 'profiles', 'td-bob');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(path.join(BROWSER_DIR, 'uploads'), { recursive: true });
    const other = fs.mkdtempSync(path.join(BROWSER_DIR, 'uploads', 'taskdesk-upload-'));
    const v: any = {};
    upload(v, name);
    const u = [...v.uploads.values()][0];
    assert.equal(path.basename(u.path), 'file');
    assert.equal(fs.readFileSync(u.path, 'utf8'), 'hi');
    mock.timers.tick(2 * 60 * 60 * 1000 + 1);
    assert.ok(!fs.existsSync(path.dirname(u.path)), 'the upload’s own folder is gone');
    assert.ok(fs.existsSync(profile), 'the server browser’s profiles stay');
    assert.ok(fs.existsSync(other), 'other uploads stay');
  });
}

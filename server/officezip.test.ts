import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Zip, decodeEntities, parseXml } from './officezip.ts';

function buildZip(entries: { name: string; data: Buffer }[], comment = Buffer.alloc(0)): Buffer {
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(e.data.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, e.data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(e.data.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cds.push(cd, nameBuf);

    offset += 30 + nameBuf.length + e.data.length;
  }
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, cdBuf, eocd, comment]);
}

test('Zip: ignores embedded EOCD signature inside archive comment by verifying comment length', () => {
  const commentWithFakeEocd = Buffer.concat([
    Buffer.from('note: '),
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    Buffer.alloc(22),
  ]);
  const buf = buildZip([{ name: 'doc.xml', data: Buffer.from('<a/>') }], commentWithFakeEocd);
  const z = new Zip(buf);
  assert.equal(z.text('doc.xml'), '<a/>');
});

test('decodeEntities: uses Object.hasOwn so Object.prototype properties are not expanded', () => {
  assert.equal(decodeEntities('&lt;&amp;&gt;&quot;&apos;'), '<&>"\'');
  assert.equal(decodeEntities('&toString;&constructor;&valueOf;&__proto__;'), '&toString;&constructor;&valueOf;&__proto__;');
  assert.equal(decodeEntities('&#0;&#xD800;&#55296;'), '&#0;&#xD800;&#55296;');
});

test('parseXml: a crafted part takes time in step with its size', () => {
  // Each unclosed `<!--`, `<?`, `<` … used to search the rest of the text again: 150 KB of one took the service
  // seconds to minutes (an .xlsx of 499 bytes froze it for 45 s).
  for (const unit of ['<!--', '<?', '<![CDATA[x', '<!DOCTYPE', '<', '<a', '</', '</a']) {
    const t0 = Date.now();
    parseXml(unit.repeat(Math.ceil(150_000 / unit.length)));
    const ms = Date.now() - t0;
    assert.ok(ms < 1500, `${unit} over 150 KB took ${ms} ms`);
  }
  // Unclosed, they run to the end of the text, as a real XML reader stops there.
  assert.equal(parseXml('<a>x<!-- <b/>').children[0]!.children.length, 0);
  assert.equal(parseXml('<a><![CDATA[<b/>').children[0]!.text, '<b/>');
  // Well-formed parts read as before: declarations, comments, CDATA, both quotes, spaces around `=` and before `>`.
  const t = parseXml('<?xml version="1.0"?>\r\n<!DOCTYPE x><x:a p=\'1\' q = "a &amp; b" ><!-- c --><b/><![CDATA[<r>]]>t</x:a >');
  const a = t.children[0]!;
  assert.deepEqual([a.name, a.attrs, a.children.map((c) => c.name), a.text], ['a', { p: '1', q: 'a & b' }, ['b'], '<r>t']);
});

test('parseXml: close tags with no open element of that name stay linear', () => {
  // Each `</b>` used to walk every open `<a>` (quadratic: 80 000 of each took over 10 s). The bound is wide: the
  // linear walk takes well under 100 ms here.
  const n = 80000;
  const started = performance.now();
  const root = parseXml('<a>'.repeat(n) + '</b>'.repeat(n));
  assert.ok(performance.now() - started < 2500, `took ${Math.round(performance.now() - started)} ms`);
  assert.equal(root.children[0]?.name, 'a');
  // Closing still finds the matching element below others, and a later sibling lands in the right place.
  const nested = parseXml('<r><x><y><z>t</x><w/></r>');
  const r = nested.children[0]!;
  assert.deepEqual(r.children.map((c) => c.name), ['x', 'w']);
  assert.equal(r.children[0]!.children[0]!.children[0]!.text, 't');
  // A stray close tag changes nothing; one of the same name as an outer element closes up to it.
  const stray = parseXml('<r><x></q>a</x><x>b</x></r>');
  assert.deepEqual(stray.children[0]!.children.map((c) => c.text), ['a', 'b']);
});

test('isOn: 1 and true are on, 0 and false off, anything else the fallback', async () => {
  const { isOn } = await import('./officezip.ts');
  for (const v of ['1', 'true']) assert.equal(isOn(v), true, v);
  for (const v of ['0', 'false']) assert.equal(isOn(v, true), false, v);
  // An element such as <b/> without a value is on; a missing attribute is off unless the caller says otherwise.
  assert.equal(isOn(undefined), false);
  assert.equal(isOn(undefined, true), true);
  assert.equal(isOn('', true), true);
  assert.equal(isOn('yes'), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeEntities } from './entities.ts';

test('decodeEntities: XML names in any case, numbers, extra names', () => {
  assert.equal(decodeEntities('&lt;&amp;&gt;&quot;&apos;'), '<&>"\'');
  assert.equal(decodeEntities('&AMP; &#38; &#x26; &#X26;'), '& & & &');
  assert.equal(decodeEntities('a&nbsp;b'), 'a&nbsp;b');
  assert.equal(decodeEntities('a&NBSP;b', { extra: { nbsp: ' ' } }), 'a b');
  assert.equal(decodeEntities('no entities'), 'no entities');
});

test('decodeEntities: Object.prototype names and code points that are no character stay as written', () => {
  assert.equal(decodeEntities('&toString;&constructor;&valueOf;&__proto__;'), '&toString;&constructor;&valueOf;&__proto__;');
  assert.equal(decodeEntities('&#0;&#xD800;&#55296;&#x110000;'), '&#0;&#xD800;&#55296;&#x110000;');
  assert.equal(decodeEntities('&#xD800;&#55296;ok&amp;', { invalid: '' }), 'ok&');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceLabel, deviceModel } from './devicename.ts';

test('Spanish names the kind of a device in words', () => {
  assert.equal(deviceModel({ name: 'xyz' }, 'es'), 'ordenador');
  assert.equal(deviceModel({ name: 'Desktop-AB12CD3', platform: 'windows' }, 'es'), 'PC con Windows');
  assert.equal(deviceModel({ name: 'xyz', platform: 'linux' }, 'es'), 'ordenador Linux');
  assert.equal(deviceModel({ name: 'Android' }, 'es'), 'móvil Android');
  assert.equal(deviceModel({ name: 'MacBook-Pro-de-Alex' }, 'es'), 'MacBook Pro');
});

test('Spanish keeps brand casing in "<model> de <name>"', () => {
  assert.equal(deviceLabel({ name: 'ipad' }, 'Alex', 'es'), 'iPad de Alex');
  assert.equal(deviceLabel({ name: 'Alexs-iMac.local', platform: 'mac' }, 'Alex', 'es'), 'iMac de Alex');
  assert.equal(deviceLabel({ name: 'xyz' }, 'Alex', 'es'), 'Ordenador de Alex');
});

// The devices' names, "<name>'s <model>" (devicename.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceLabel, deviceLabels, deviceModel } from './devicename.ts';

test('the model comes from the name the device gave itself', () => {
  assert.equal(deviceModel({ name: 'Alexs-MacBook-Pro-2.fritz.box' }), 'MacBook Pro');
  assert.equal(deviceModel({ name: 'alexs-macbook-pro-2-fritz-box' }), 'MacBook Pro');
  assert.equal(deviceModel({ name: 'Alex-MacBook-Air.local' }), 'MacBook Air');
  assert.equal(deviceModel({ name: 'mac-mini' }), 'Mac mini');
  assert.equal(deviceModel({ name: 'iphone-18-3' }), 'iPhone 17');
  assert.equal(deviceModel({ name: 'iphone-18-4' }), 'iPhone Air');
  assert.equal(deviceModel({ name: 'iphone-99-1' }), 'iPhone');
  assert.equal(deviceModel({ name: 'iphone' }), 'iPhone');
  assert.equal(deviceModel({ name: 'iphone-2' }), 'iPhone');
  assert.equal(deviceModel({ name: 'iphone-18-3-2' }), 'iPhone 17');
  assert.equal(deviceModel({ name: 'iphone-k3j2x' }), 'iPhone');
  assert.equal(deviceModel({ name: 'iphone-18-3-k2x9a1bq' }), 'iPhone 17');
  assert.equal(deviceModel({ name: 'android-pixel-7-pro-k2x9a1bq' }), 'Pixel 7 Pro');
  assert.equal(deviceModel({ name: 'ipad' }), 'iPad');
  assert.equal(deviceModel({ name: 'android-pixel-7-pro' }), 'Pixel 7 Pro');
  assert.equal(deviceModel({ name: 'android-pixel-8a' }), 'Pixel 8a');
  assert.equal(deviceModel({ name: 'android-pixel-8a-k2x9a1bq' }), 'Pixel 8a');
  assert.equal(deviceModel({ name: 'android-sm-s918b' }), 'SM S918B');
  assert.equal(deviceModel({ name: 'android' }), 'Android phone');
  assert.equal(deviceModel({ name: 'DESKTOP-4F2K9QZ' }), 'Windows PC');
  assert.equal(deviceModel({ name: 'build-box', platform: 'linux' }), 'Linux computer');
  assert.equal(deviceModel({ name: 'build-box' }), 'computer');
  assert.equal(deviceModel({ name: 'build-box' }, 'de'), 'Computer');
});

test('the person\'s name in front, in English and German; "Your" without a name', () => {
  assert.equal(deviceLabel({ name: 'iphone-18-3' }, 'Alex'), "Alex's iPhone 17");
  assert.equal(deviceLabel({ name: 'iphone-18-3' }, 'Bea', 'de'), 'Beas iPhone 17');
  assert.equal(deviceLabel({ name: 'Max-MacBook-Pro.local' }, 'Max', 'de'), "Max' MacBook Pro");
  assert.equal(deviceLabel({ name: 'android-pixel-7-pro' }, null), 'Your Pixel 7 Pro');
  assert.equal(deviceLabel({ name: 'android-pixel-7-pro' }, null, 'de'), 'Dein Pixel 7 Pro');
});

test('the same device twice is numbered, the place first; a server keeps its name', () => {
  const list = [
    { name: 'iphone-18-3', kind: 'phone' as const },
    { name: 'alexs-macbook-pro', kind: 'computer' as const },
    { name: 'iphone', kind: 'phone' as const },
    { name: 'alexs-macbook-pro-2', kind: 'computer' as const, first: true },
    { name: 'iphone-18-3', kind: 'phone' as const },
    { name: 'taskdesk-server', kind: 'server' as const },
  ];
  assert.deepEqual(deviceLabels(list, 'Alex'), [
    "Alex's iPhone 17",
    "Alex's MacBook Pro (2)",
    "Alex's iPhone",
    "Alex's MacBook Pro",
    "Alex's iPhone 17 (2)",
    'taskdesk-server',
  ]);
});

test('French puts the owner after the model, elided before a vowel or h', () => {
  assert.equal(deviceLabel({ name: 'iphone-18-3' }, 'Sina', 'fr'), 'iPhone 17 de Sina');
  assert.equal(deviceLabel({ name: 'Max-MacBook-Pro.local' }, 'Alex', 'fr'), 'MacBook Pro d’Alex');
  assert.equal(deviceLabel({ name: 'Max-MacBook-Pro.local' }, null, 'fr'), 'Votre MacBook Pro');
});

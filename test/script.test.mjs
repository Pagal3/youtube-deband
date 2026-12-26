// The userscript's header, which no browser test reads

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { SCRIPT } from './helpers.mjs';

const header = SCRIPT.slice(0, SCRIPT.indexOf('// ==/UserScript=='));
const values = (key) => [...header.matchAll(new RegExp(`^// @${key} +(.+)$`, 'gm'))].map((m) => m[1].trim());

test('is valid JavaScript', () => {
    new Script(SCRIPT);
});

test('has the same version in the header and in VERSION', () => {
    assert.deepEqual(values('version'), [/const VERSION = '([^']+)'/.exec(SCRIPT)[1]]);
});

test('is granted exactly the manager functions it uses', () => {
    const code = SCRIPT.slice(header.length);
    const used = new Set([...code.matchAll(/\bGM_\w+/g)].map((m) => m[0]));
    for (const [, name] of code.matchAll(/\bmanager\.(\w+)/g))
        used.add('GM.' + name);
    assert.deepEqual(values('grant').sort(), [...used].sort());
});

test('runs on YouTube before its page does, apart from the page\'s scripts', () => {
    assert.deepEqual(values('match'), ['*://*.youtube.com/*', '*://www.youtube-nocookie.com/*']);
    assert.deepEqual(values('run-at'), ['document-start']);
    assert.deepEqual(values('inject-into'), ['content']);
});

test('updates from the repository', () => {
    for (const key of ['downloadURL', 'updateURL'])
        assert.deepEqual(values(key), ['https://raw.githubusercontent.com/Pagal3/youtube-deband/main/youtube-deband.user.js']);
});

// Are the settings kept, shared between sites and followed between tabs?

import assert from 'node:assert/strict';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { EMBED, Manager, OTHER_SITE, WATCH, canvasShown, launch, open, press, savedSettings, until } from './helpers.mjs';

let browser, context;
before(async () => { browser = await launch('--disable-gpu'); });
after(() => browser.close());
beforeEach(async () => { context = await browser.createBrowserContext(); });
afterEach(() => context.close());

const OLD = { 'yt-deband-settings': { revision: 2, algo: 'fast', threshold: 77 }, 'yt-deband-presets': [{ name: 'Mine', iterations: 2, threshold: 50, range: 12, grain: 8 }] };
const local = (target) => target.evaluate(() => JSON.parse(localStorage.getItem('yt-deband-settings')));
const embedIn = (page) => until('the embed', () => page.frames().find((f) => f.url() === EMBED));
const started = (target) => target.waitForFunction(() => document.querySelector('.yt-deband-canvas'));
const enabled = (manager) => manager.settings().enabled;

test('settings from before 1.21.0 move to the manager', async () => {
    const manager = new Manager();
    await open(context, WATCH, { manager, local: OLD });
    await until('the manager to have them', () => manager.settings());
    assert.equal(manager.settings().threshold, 77);
    assert.equal(manager.settings().algo, 'fast');
    assert.deepEqual(JSON.parse(JSON.parse(manager.values['yt-deband-presets']).json), OLD['yt-deband-presets']);
});

test('they win over what an embed saved before', async () => {
    const manager = new Manager();
    const embed = await embedIn(await open(context, OTHER_SITE, { manager }));
    await started(embed);
    await (await embed.$('body')).click({ offset: { x: 300, y: 400 } });
    await press(embed.page(), 'd');
    await until('the embed to save', () => manager.settings());
    assert.equal(enabled(manager), false);
    const page = await open(context, WATCH, { manager, local: OLD });
    await until('the old settings to win', () => manager.settings().threshold === 77);
    assert.equal(enabled(manager), undefined);
    // From then on the manager's copy does
    await page.evaluate(() => localStorage.setItem('yt-deband-settings', '{"threshold":5,"revision":2}'));
    await page.reload();
    await started(page);
    assert.equal((await local(page)).threshold, 77);
});

test('an embed on another site uses them, and changes go both ways', async () => {
    const manager = new Manager('sync', { 'yt-deband-settings': savedSettings({ threshold: 77 }) });
    const page = await open(context, WATCH, { manager });
    await started(page);
    const site = await open(context, OTHER_SITE, { manager });
    const embed = await embedIn(site);
    await started(embed);
    assert.equal((await local(embed)).threshold, 77);
    await (await embed.$('body')).click({ offset: { x: 300, y: 400 } });
    await press(site, 'd');
    await until('the watch page to follow', async () => (await local(page)).enabled === false);
    await page.bringToFront();
    await press(page, 'd');
    await until('the embed to follow', async () => (await local(embed)).enabled === true);
    assert.equal((await local(embed)).threshold, 77);
});

test('clearing YouTube\'s site data keeps them', async () => {
    const manager = new Manager();
    const page = await open(context, WATCH, { manager, local: OLD });
    await until('the manager to have them', () => manager.settings());
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await started(page);
    assert.equal((await local(page)).threshold, 77);
});

test('they work where the site\'s own storage is blocked', async () => {
    const blocked = `<script>for (const k of ['localStorage', 'sessionStorage'])
        Object.defineProperty(window, k, { get() { throw new DOMException('blocked', 'SecurityError'); } });</script>`;
    const manager = new Manager('sync', { 'yt-deband-settings': savedSettings({ threshold: 77 }) });
    const page = await open(context, WATCH, { manager, head: blocked });
    await started(page);
    await press(page, 'd');
    await until('the change to be saved', () => enabled(manager) === false);
    assert.equal(manager.settings().threshold, 77);
    assert.deepEqual(page.errors, []);
});

test('a manager that only answers later works too', async () => {
    const manager = new Manager('async', { 'yt-deband-settings': savedSettings({ threshold: 77, enabled: false }) });
    const page = await open(context, WATCH, { manager });
    await started(page);
    await until('its settings to arrive', async () => (await local(page) || {}).threshold === 77);
    await press(page, 'd');
    await until('the change to be saved', () => enabled(manager) === true);
    assert.equal(manager.settings().threshold, 77);
});

test('without a manager\'s storage they stay in the site\'s, and tabs follow', async () => {
    const manager = new Manager('none');
    const page = await open(context, WATCH, { manager, local: OLD });
    await started(page);
    const other = await open(context, WATCH, { manager });
    await started(other);
    await page.evaluate(() => addEventListener('storage', () => { window.followed = true; }));
    await press(other, 'd');
    assert.equal((await local(page)).enabled, false);
    // The first tab takes it up, rather than undoing it with its own
    await until('the first tab to follow', () => page.evaluate(() => window.followed));
    await page.bringToFront();
    await press(page, 'd');
    assert.equal((await local(page)).enabled, true);
    assert.equal((await local(page)).threshold, 77);
    assert.deepEqual(manager.values, {});
});

test('a stored value it can\'t read is ignored', async () => {
    const manager = new Manager('sync', { 'yt-deband-settings': '{broken', 'yt-deband-presets': '{"json":5}' });
    const page = await open(context, WATCH, { manager });
    await started(page);
    assert.deepEqual(page.errors, []);
    await press(page, 'd');
    await until('a change to be saved', () => { try { return enabled(manager) === false; } catch (e) { return false; } });
    await until('the canvas to go', async () => !await canvasShown(page));
});

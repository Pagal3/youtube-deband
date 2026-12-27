// The settings panel and the keyboard shortcuts

import assert from 'node:assert/strict';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { Manager, WATCH, clickText, inPanel, launch, open, panelShown, press, sleep } from './helpers.mjs';

let browser, context, manager, page;
before(async () => { browser = await launch('--disable-gpu'); });
after(() => browser.close());
beforeEach(async () => {
    context = await browser.createBrowserContext();
    manager = new Manager();
    page = await open(context, WATCH, { manager });
    await page.waitForFunction(() => document.querySelector('.yt-deband-settings'));
    await press(page, 'b');
});
afterEach(async () => {
    assert.deepEqual(page.errors, []);
    await context.close();
});

const NAME = 'input[type=text]:not(.key)';
// What the manager has stored, read on the page, where it is saved at once
const stored = (key) => page.evaluate((key) => {
    const saved = window.managerValues[key];
    return saved ? JSON.parse(JSON.parse(saved).json) : null;
}, key);
const setting = async (key) => (await stored('yt-deband-settings') || {})[key];
const click = async (selector) => (await inPanel(page, selector)).click();
const calls = () => page.evaluate(() => window.calls);
const importText = async (text) => {
    await clickText(page, 'Advanced');
    await (await inPanel(page, 'textarea')).evaluate((e, text) => {
        e.value = text;
        e.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
};

test('the player\'s button opens and closes it', async () => {
    const button = () => page.evaluate(() => document.querySelector('.yt-deband-settings').click());
    assert.equal(await panelShown(page), true);
    await button();
    assert.equal(await panelShown(page), false);
    await button();
    assert.equal(await panelShown(page), true);
});

test('the PiP button can be removed from the player and brought back', async () => {
    const shown = (name) => page.evaluate((name) => getComputedStyle(document.querySelector(name)).display !== 'none', name);
    const flip = () => page.evaluate(() => [...document.querySelector('.yt-deband-panel').shadowRoot.querySelectorAll('.line')]
        .find((line) => line.textContent.includes('PiP button in the player')).querySelector('.switch').click());
    await clickText(page, 'Picture');
    assert.equal(await shown('.yt-deband-pip'), true);
    await flip();
    assert.equal(await setting('pipButton'), false);
    assert.equal(await shown('.yt-deband-pip'), false);
    assert.equal(await shown('.yt-deband-settings'), true);
    await page.reload();
    await page.waitForSelector('.yt-deband-settings');
    assert.equal(await shown('.yt-deband-pip'), false);
    await press(page, 'b');
    await clickText(page, 'Picture');
    await flip();
    assert.equal(await shown('.yt-deband-pip'), true);
});

test('shortcuts work wherever the focus is in it', async () => {
    let on = true;
    for (const control of ['.seg button:nth-child(3)', 'input[type=range]', 'input[type=number]']) {
        await click(control);
        await press(page, 'd');
        on = !on;
        assert.equal(await setting('enabled'), on, control);
    }
    await press(page, 'b');
    assert.equal(await panelShown(page), false);
});

test('a shortcut field records keys instead of acting on them', async () => {
    await clickText(page, 'Advanced');
    await click('input.key');
    await press(page, 'd');
    assert.notEqual(await setting('enabled'), false);
    await click('input.key');
    await page.keyboard.press('x');
    assert.equal(await setting('hotkeyToggle'), 'x');
    // A single key acts on a button, and types in a text field
    await clickText(page, 'Deband');
    await page.keyboard.press('x');
    assert.equal(await setting('enabled'), false);
    await click(NAME);
    await page.keyboard.type('x1');
    assert.equal(await setting('enabled'), false);
    assert.equal(await (await inPanel(page, NAME)).evaluate((e) => e.value), 'x1');
});

test('Esc cancels a shortcut field, then closes the panel', async () => {
    await clickText(page, 'Advanced');
    await click('input.key');
    await page.keyboard.press('Escape');
    assert.equal(await panelShown(page), true);
    await clickText(page, 'Deband');
    await page.keyboard.press('Escape');
    assert.equal(await panelShown(page), false);
});

test('Esc on the page closes it, but is left to the page\'s text fields', async () => {
    const seen = () => page.evaluate(() => window.keys.filter((k) => k === 'Escape').length);
    await page.click('#search');
    await page.keyboard.press('Escape');
    assert.equal(await panelShown(page), true);
    assert.equal(await seen(), 1);
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Escape');
    assert.equal(await panelShown(page), false);
    assert.equal(await seen(), 1, 'the page doesn\'t see the one that closes it');
    await page.keyboard.press('Escape');
    assert.equal(await seen(), 2);
});

test('scrolling over it doesn\'t scroll the page', async () => {
    for (const part of ['.body', '.head']) {
        const box = await (await inPanel(page, part)).boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        for (let i = 0; i < 12; i++) {
            await page.mouse.wheel({ deltaY: 300 });
            await sleep(50);
        }
        await sleep(300);
        assert.equal(await page.evaluate(() => scrollY), 0, part);
    }
});

test('a preferred quality applies at once, and resetting it goes back to Auto', async () => {
    const reset = async () => {
        await clickText(page, 'Advanced');
        await clickText(page, 'Reset all settings');
        await clickText(page, 'Click again to reset');
    };
    await reset();
    assert.deepEqual(await calls(), [], 'nothing changed, so the player is left alone');
    await clickText(page, 'Picture');
    await page.evaluate(() => {
        const select = [...document.querySelector('.yt-deband-panel').shadowRoot.querySelectorAll('select')]
            .find((e) => [...e.options].some((o) => o.value === 'hd720'));
        select.value = 'hd720';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.deepEqual(await calls(), [['quality', 'hd720', 'hd720']]);
    await reset();
    assert.deepEqual(await calls(), [['quality', 'hd720', 'hd720'], ['quality', 'auto', 'auto']]);
});

test('updating with every frame can be turned off in Fastest only', async () => {
    const line = () => page.evaluateHandle(() => [...document.querySelector('.yt-deband-panel').shadowRoot.querySelectorAll('.line')]
        .find((e) => e.textContent.startsWith('Update with every frame')));
    const shown = async () => (await line()).evaluate((e) => e.offsetHeight > 0);
    assert.equal(await shown(), false);
    await clickText(page, 'Fastest');
    assert.equal(await shown(), true);
    assert.equal(await setting('everyFrame'), true, 'on unless turned off');
    await (await line()).click();
    assert.equal(await setting('everyFrame'), false);
    await clickText(page, 'Fast');
    assert.equal(await shown(), false);
    assert.equal(await setting('everyFrame'), false, 'kept for next time');
});

test('exported settings and presets import again', async () => {
    await clickText(page, 'Fastest');
    await (await inPanel(page, '.line:not([hidden]) .switch')).click();
    await clickText(page, 'Fast');
    await click(NAME);
    await page.keyboard.type('Mine');
    await clickText(page, 'Save');
    await clickText(page, 'Advanced');
    const text = await page.evaluate(async () => {
        let copied = null;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { copied = t; } } });
        [...document.querySelector('.yt-deband-panel').shadowRoot.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Copy').click();
        return copied;
    });
    assert.match(text, /"Mine"/);
    // Into another browser
    await context.close();
    context = await browser.createBrowserContext();
    manager = new Manager();
    page = await open(context, WATCH, { manager });
    await page.waitForFunction(() => document.querySelector('.yt-deband-settings'));
    await press(page, 'b');
    await importText(text);
    assert.equal(await stored('yt-deband-settings'), null, 'only previewed so far');
    await clickText(page, 'Import');
    assert.equal(await setting('algo'), 'fast');
    assert.equal(await setting('everyFrame'), false);
    assert.equal((await stored('yt-deband-presets'))[0].name, 'Mine');
});

test('mpv options import', async () => {
    await importText('--deband-iterations=3 --deband-threshold=60 --deband-range=20 --deband-grain=10');
    await clickText(page, 'Apply');
    assert.deepEqual([await setting('iterations'), await setting('threshold'), await setting('range'), await setting('grain')], [3, 60, 20, 10]);
});

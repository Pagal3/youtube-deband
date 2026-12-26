// What the script does to YouTube's page: codecs, quality, picture-in-picture
// and Ambient mode

import assert from 'node:assert/strict';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { Manager, WATCH, canvasShown, launch, open, playerResponse, press, savedSettings, until } from './helpers.mjs';

let browser, context;
before(async () => { browser = await launch(); });
after(() => browser.close());
beforeEach(async () => { context = await browser.createBrowserContext(); });
afterEach(() => context.close());

const withSettings = (settings) => new Manager('sync', { 'yt-deband-settings': savedSettings(settings) });
const codecs = (response) => response.streamingData.adaptiveFormats.map((f) => /codecs="(\w+)/.exec(f.mimeType)[1]);
const firstResponse = (page) => page.evaluate(() => window.ytInitialPlayerResponse);
const fetched = (page) => page.evaluate(async () => (await fetch('/youtubei/v1/player', { method: 'POST' })).json());

test('YouTube\'s formats are left alone on Auto', async () => {
    const page = await open(context, WATCH);
    assert.deepEqual(codecs(await fetched(page)), ['av01', 'vp9', 'avc1', 'opus']);
});

test('a preferred codec leaves only its formats, and a new one applies to the next video', async () => {
    const manager = withSettings({ codec: 'vp9' });
    const page = await open(context, WATCH, { manager });
    assert.deepEqual(codecs(await fetched(page)), ['vp9', 'opus']);
    await page.evaluate((r) => { window.ytInitialPlayerResponse = r; }, playerResponse('first'));
    assert.deepEqual(codecs(await firstResponse(page)), ['vp9', 'opus']);
    // Changed in another tab
    await manager.set('yt-deband-settings', savedSettings({ codec: 'av1' }));
    assert.deepEqual(codecs(await fetched(page)), ['av01', 'opus']);
});

test('a preferred quality is set once a video plays', async () => {
    const page = await open(context, WATCH, { manager: withSettings({ quality: 'hd720' }) });
    await until('the quality to be set', () => page.evaluate(() => window.calls.length));
    assert.deepEqual(await page.evaluate(() => window.calls), [['quality', 'hd720', 'hd720']]);
});

test('picture-in-picture takes the video and canvas along, and brings them back', async (t) => {
    const page = await open(context, WATCH);
    if (!await page.evaluate(() => 'documentPictureInPicture' in window))
        return t.skip('this browser has no Document Picture-in-Picture');
    await until('the canvas', () => canvasShown(page));
    await press(page, 'p');
    const inWindow = () => page.evaluate(() => {
        const w = documentPictureInPicture.window;
        const video = w && w.document.querySelector('video'), canvas = w && w.document.querySelector('.yt-deband-canvas');
        return !!video && !!canvas && !video.paused && canvas.style.display === 'block';
    });
    await until('the debanded window', inWindow);
    assert.equal(await page.evaluate(() => document.querySelector('#movie_player video')), null);
    await press(page, 'p');
    await until('the video to be back', () => page.evaluate(() => !documentPictureInPicture.window && !!document.querySelector('.html5-video-container video')));
    await until('it to be debanded there', () => canvasShown(page));
    assert.deepEqual(page.errors, []);
});

test('Ambient mode is redrawn, and given back when switched off', async () => {
    const page = await open(context, WATCH);
    // Drawn like YouTube's: two small blurred canvases, one over the other
    await page.evaluate(() => {
        const pair = document.createElement('div');
        pair.id = 'pair';
        pair.style.cssText = 'position:absolute;left:0;top:400px;width:600px;height:200px';
        const parent = document.createElement('div');
        parent.append(pair);
        document.body.append(parent);
        const image = document.createElement('canvas');
        image.width = 110;
        image.height = 75;
        image.getContext('2d').fillRect(0, 0, 55, 75);
        for (let i = 0; i < 2; i++) {
            const canvas = document.createElement('canvas');
            canvas.width = 110;
            canvas.height = 75;
            canvas.style.cssText = 'position:absolute;width:100%;height:100%';
            pair.append(canvas);
        }
        for (const canvas of pair.children) {
            const context = canvas.getContext('2d');
            context.filter = 'blur(5px)';
            context.drawImage(image, 0, 0);
        }
    });
    const redrawn = () => page.evaluate(() => {
        const canvas = document.querySelector('.yt-deband-ambient');
        return !!canvas && canvas.style.display === 'block' && document.getElementById('pair').style.visibility === 'hidden';
    });
    await until('it to be redrawn', redrawn);
    await press(page, 'd');
    await until('YouTube\'s own to be back', async () => !await redrawn() &&
        await page.evaluate(() => document.getElementById('pair').style.visibility === ''));
    assert.deepEqual(page.errors, []);
});

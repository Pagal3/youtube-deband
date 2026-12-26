// Does the picture come out debanded, in every mode and on every renderer?

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Manager, WATCH, canvasShown, inPanel, largestStep, launch, open, press, savedSettings, statusOf, until } from './helpers.mjs';

let browser;
before(async () => { browser = await launch(); });
after(() => browser.close());

const STRONG = { iterations: 4, threshold: 100, range: 20, grain: 0 };
const MODES = [
    ['gpu-next', {}], ['gpu-next with CfL', { chroma: 'cfl' }], ['gpu-next with CfL Lite', { chroma: 'cfl-lite' }],
    ['gpu', { algo: 'gpu' }], ['gpu with CfL', { algo: 'gpu', chroma: 'cfl' }], ['gpu with CfL Lite', { algo: 'gpu', chroma: 'cfl-lite' }],
    ['Fast', { algo: 'fast' }], ['Fastest', { algo: 'fastest' }],
];

// A page whose panel shows what is drawn, hidden from the pictures taken. It is
// closed with test t, also when that fails: left open it slows down the rest.
async function watch(t, settings) {
    const manager = new Manager('sync', { 'yt-deband-settings': savedSettings(settings) });
    const context = await browser.createBrowserContext();
    t.after(() => context.close());
    const page = await open(context, WATCH, { manager });
    await page.waitForFunction(() => document.querySelector('video').currentTime > 0);
    await press(page, 'b');
    await page.evaluate(() => { document.querySelector('.yt-deband-panel').style.opacity = '0'; });
    return { manager, page };
}

const drawing = (page, api, details = () => true) => until(`${api} to draw`, async () => {
    const status = await statusOf(page) || '';
    assert.doesNotMatch(status, /Error/);
    return status.startsWith('Debanding 640\u00d7360') && status.includes(api) && await canvasShown(page) &&
           details(await (await inPanel(page, '.now')).evaluate((e) => e.textContent));
});

// Whether the picture shows the bands or not, a few frames from now at most:
// the screen lags a little behind what the page says
async function shows(page, bands, what, ...columns) {
    let step;
    await until('', async () => {
        step = await largestStep(page, ...columns);
        return bands ? step > 1.9 : step < 0.5;
    }, 2000).catch(() => assert.fail(`${what}: steps of ${step.toFixed(2)}`));
}

test('the browser renders on the CPU', async () => {
    const page = await browser.newPage();
    const renderer = await page.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl2');
        return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    });
    assert.match(renderer, /SwiftShader/);
    await page.close();
});

// Snapping rounds luma back to the video's own codes, which the browser's RGB
// can't show. The picture has to end up with that luma, or the browser's
// rounding comes back as steps where one code became two.
for (const [backend, api] of [['webgl2', 'WebGL2'], ['webgl1', 'WebGL1'], ['webgpu', 'WebGPU']]) {
    for (const snap of [false, true]) {
        test(`${api} smooths the bands in every mode${snap ? ' that snaps luma' : ''}`, async (t) => {
            const settings = { ...STRONG, backend, snap };
            const { manager, page } = await watch(t, { ...settings, enabled: false });
            if (backend === 'webgpu' && !await page.evaluate(async () => {
                const adapter = navigator.gpu && await navigator.gpu.requestAdapter();
                return !!adapter && /swiftshader/i.test(adapter.info.architecture + adapter.info.description);
            }))
                return t.skip('this browser has no WebGPU on the CPU');
            await shows(page, true, 'the video itself');
            const failed = [];
            for (const [name, mode] of MODES) {
                const overlay = mode.algo === 'fastest', single = mode.algo === 'fast';
                if (snap && (overlay || single))
                    continue; // they don't
                await manager.set('yt-deband-settings', savedSettings({ ...settings, ...mode, enabled: true }));
                const chroma = { cfl: 'CfL chroma', 'cfl-lite': 'CfL Lite chroma' }[mode.chroma];
                // Fastest is always drawn with WebGL
                await drawing(page, overlay ? 'WebGL' : api, (details) =>
                    details.includes('overlay') === overlay && details.includes('single pass') === single &&
                    (chroma ? details.includes(chroma) : !details.includes('CfL')));
                await shows(page, false, name).catch((e) => failed.push(e.message));
            }
            assert.deepEqual(failed, []);
            assert.deepEqual(page.errors, []);
        });
    }
}

test('split view leaves the left half as it is', async (t) => {
    const { page } = await watch(t, { ...STRONG, snap: false, split: true });
    await drawing(page, 'WebGL2');
    await shows(page, false, 'the right half', 340, 600);
    await shows(page, true, 'the left half', 40, 300);
});

test('switching debanding off shows the video itself', async (t) => {
    const { page } = await watch(t, { ...STRONG, snap: false });
    await drawing(page, 'WebGL2');
    await press(page, 'd');
    await until('the canvas to go', async () => !await canvasShown(page));
    await shows(page, true, 'switched off');
    await press(page, 'd');
    await until('the canvas to come back', () => canvasShown(page));
    await shows(page, false, 'switched on again');
});

test('shaders compile without the page waiting for them', async (t) => {
    // A browser that isn't done compiling until compiled is set
    const slow = `
        window.asked = [];
        window.compiled = false;
        const P = WebGL2RenderingContext.prototype, { getExtension, getProgramParameter } = P;
        P.getExtension = function (name) {
            return name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: 0x91B1 } : getExtension.call(this, name);
        };
        P.getProgramParameter = function (program, name) {
            if (name === 0x91B1) return window.compiled;
            if (!window.compiled) window.asked.push(name);
            return getProgramParameter.call(this, program, name);
        };`;
    const manager = new Manager('sync', { 'yt-deband-settings': savedSettings(STRONG) });
    const context = await browser.createBrowserContext();
    t.after(() => context.close());
    const page = await open(context, WATCH, { manager, head: `<script>${slow}</script>` });
    await page.waitForFunction(() => document.querySelector('video').currentTime > 0.5);
    await press(page, 'b');
    assert.equal(await canvasShown(page), false, 'the video plays as it is meanwhile');
    await page.evaluate(() => { window.compiled = true; });
    await drawing(page, 'WebGL2');
    // Another mode: the one before stays until it is ready
    await page.evaluate(() => { window.compiled = false; });
    await manager.set('yt-deband-settings', savedSettings({ ...STRONG, chroma: 'cfl' }));
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.equal(await canvasShown(page), true);
    await page.evaluate(() => { window.compiled = true; });
    await drawing(page, 'WebGL2', (details) => details.includes('CfL chroma'));
    assert.deepEqual(await page.evaluate(() => window.asked), [], 'nothing else was asked about them before');
});

test('360\u00b0 videos are left to YouTube', async (t) => {
    const { page } = await watch(t, STRONG);
    await drawing(page, 'WebGL2');
    await page.evaluate(() => document.getElementById('movie_player').classList.add('ytp-webgl-spherical'));
    await until('the video to be skipped', async () => /^Skipped: 360/.test(await statusOf(page)) && !await canvasShown(page));
    await page.evaluate(() => document.getElementById('movie_player').classList.remove('ytp-webgl-spherical'));
    await drawing(page, 'WebGL2');
});

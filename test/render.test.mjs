// Does the picture come out debanded, in every mode and on every renderer?

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Manager, WATCH, canvasShown, inPanel, launch, measure, open, press, savedSettings, statusOf, until } from './helpers.mjs';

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
async function watch(t, settings, head = '', video = 'bands') {
    const manager = new Manager('sync', { 'yt-deband-settings': savedSettings(settings) });
    const context = await browser.createBrowserContext();
    t.after(() => context.close());
    const page = await open(context, WATCH, { manager, head, video });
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

// Whether the picture is there and shows the bands or not, a few frames from
// now at most: the screen lags a little behind what the page says
async function shows(page, bands, what, left = 40, right = 600) {
    let step, rise;
    await until('', async () => {
        ({ step, rise } = await measure(page, left, right));
        return rise > (right - left) / 64 && (bands ? step > 1.9 : step < 0.5);
    }, 2000).catch(() => assert.fail(`${what}: steps of ${step.toFixed(2)}, brighter by ${rise.toFixed(1)} from left to right`));
}

// Split view: the bands on the left, none on the right
async function showsSplit(page, what) {
    await shows(page, true, `${what}, left half of split view`, 40, 300);
    await shows(page, false, `${what}, right half of split view`, 340, 600);
}

const hasWebGPU = (page) => page.evaluate(async () => {
    const adapter = navigator.gpu && await navigator.gpu.requestAdapter();
    return !!adapter && /swiftshader/i.test(adapter.info.architecture + adapter.info.description);
});
const NO_WEBGPU = 'this browser has no WebGPU on the CPU';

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
//
// Split view goes on and off in every mode, as the video stands still: a
// canvas that no longer changes would look just as smooth.
for (const [backend, api] of [['webgl2', 'WebGL2'], ['webgl1', 'WebGL1'], ['webgpu', 'WebGPU']]) {
    for (const snap of [false, true]) {
        test(`${api} smooths the bands in every mode${snap ? ' with luma snapped' : ''}`, async (t) => {
            const settings = { ...STRONG, backend, snap };
            const { manager, page } = await watch(t, { ...settings, enabled: false });
            if (backend === 'webgpu' && !await hasWebGPU(page))
                return t.skip(NO_WEBGPU);
            await shows(page, true, 'the video itself');
            const failed = [];
            for (const [name, mode] of MODES) {
                const overlay = mode.algo === 'fastest', single = mode.algo === 'fast';
                const use = (split) => manager.set('yt-deband-settings', savedSettings({ ...settings, ...mode, split, enabled: true }));
                await use(true);
                const chroma = { cfl: 'CfL chroma', 'cfl-lite': 'CfL Lite chroma' }[mode.chroma];
                // Fastest is always drawn with WebGL
                await drawing(page, overlay ? 'WebGL' : api, (details) =>
                    details.includes('overlay') === overlay && details.includes('single pass') === single &&
                    (chroma ? details.includes(chroma) : !details.includes('CfL')));
                await showsSplit(page, name).catch((e) => failed.push(e.message));
                await use(false);
                await shows(page, false, name).catch((e) => failed.push(e.message));
            }
            assert.deepEqual(failed, []);
            assert.deepEqual(page.errors, []);
        });
    }
}

// An overlay can hardly darken what is nearly black. Where it can't, only the
// brightening is left of debanding and grain, and the shadows get lighter.
test('Fastest smooths shadows without making them brighter', async (t) => {
    const settings = { ...STRONG, algo: 'fastest' };
    const { manager, page } = await watch(t, { ...settings, enabled: false }, '', 'dark');
    await shows(page, true, 'the video itself');
    const { mean } = await measure(page);
    for (const grain of [0, 128]) {
        await manager.set('yt-deband-settings', savedSettings({ ...settings, grain, enabled: true }));
        await drawing(page, 'WebGL', (details) => details.includes('overlay'));
        if (!grain)
            await shows(page, false, 'without grain');
        // The screen may still show what was drawn before the grain changed
        let lift;
        await until('', async () => {
            lift = (await measure(page)).mean - mean;
            return Math.abs(lift) < 0.15;
        }, 2000).catch(() => assert.fail(`grain ${grain}: brighter by ${lift.toFixed(2)}`));
    }
    assert.deepEqual(page.errors, []);
});

const firefox = (system) => `Mozilla/5.0 (${system}; rv:162.0) Gecko/20100101 Firefox/162.0`;
const pretend = (userAgent) => `if ('${userAgent}') Object.defineProperty(navigator, 'userAgent', { get: () => '${userAgent}' });`;

// The overlay is drawn once for each frame, and in Firefox twice (see
// schedule()). With everyFrame off it is drawn less often than there are frames.
test('Fastest updates its overlay with every frame, or now and then', async (t) => {
    const settings = { ...STRONG, algo: 'fastest' };
    for (const [name, userAgent, perFrame] of [['this browser', '', 1], ['Firefox', firefox('X11; Linux x86_64'), 2]]) {
        const { manager, page } = await watch(t, settings, `<script>
            ${pretend(userAgent)}
            window.draws = [];
            const { drawArrays } = WebGL2RenderingContext.prototype;
            WebGL2RenderingContext.prototype.drawArrays = function (...args) {
                drawArrays.apply(this, args);
                if (this.canvas.classList && this.canvas.classList.contains('yt-deband-canvas')) window.draws.push(performance.now());
            };
        </script>`);
        // Frames as the script sees them there, and when it drew, for a while
        const record = () => page.evaluate(async (counted) => {
            const video = document.querySelector('video');
            let frames = 0, displays = 0, last = -1, going = true;
            const onFrame = () => { frames++; if (going) video.requestVideoFrameCallback(onFrame); };
            const onDisplay = () => {
                const count = video.getVideoPlaybackQuality().totalVideoFrames;
                displays++;
                if (counted) frames += count !== last;
                last = count;
                if (going) requestAnimationFrame(onDisplay);
            };
            window.draws.length = 0;
            onDisplay();
            if (!counted) video.requestVideoFrameCallback(onFrame);
            await new Promise((resolve) => setTimeout(resolve, counted ? 3000 : 1500));
            going = false;
            const gaps = window.draws.slice(1).map((time, i) => time - window.draws[i]);
            return { perFrame: window.draws.length / frames, shortest: Math.min(...gaps), displays: displays / (counted ? 3 : 1.5) };
        }, perFrame === 2);
        const use = async (everyFrame) => {
            await manager.set('yt-deband-settings', savedSettings({ ...settings, everyFrame }));
            await drawing(page, 'WebGL2', (details) => details.includes('overlay') &&
                details.includes(everyFrame ? 'drawn per video frame' : 'times a second'));
        };
        // 45 frames a second, so that now and then is well below that. For
        // Firefox 4, as the CPU is too slow to draw 15 of them twice.
        await page.evaluate((rate) => { document.querySelector('video').playbackRate = rate; }, perFrame === 2 ? 0.25 : 3);
        for (const everyFrame of [false, true, false]) {
            await use(everyFrame);
            const { perFrame: drawn, shortest, displays } = await record();
            const what = `${name}, everyFrame ${everyFrame}: ${drawn.toFixed(2)} draws per frame, ${shortest.toFixed(0)} ms apart at least, at ${displays.toFixed(0)} pictures a second`;
            if (everyFrame)
                assert.ok(drawn > perFrame * 0.8 && drawn < perFrame * 1.2, what);
            else
                assert.ok(drawn < 1.2 && shortest > 45, what);
        }
        await shows(page, false, name);
        assert.deepEqual(page.errors, []);
    }
});

// Color without the alpha to cover it adds light. Browsers that convert the
// canvas to the display's color profile drop it, and all brightening with it.
test('Fastest covers its colors with alpha where the browser would drop them', async (t) => {
    for (const [name, userAgent, covered] of [
        ['Firefox on macOS', firefox('Macintosh; Intel Mac OS X 10.15'), true],
        ['Firefox on Windows', firefox('Windows NT 10.0; Win64; x64'), false],
        ['Firefox on Linux', firefox('X11; Linux x86_64'), false],
        ['this browser', '', true],
    ]) {
        const { page } = await watch(t, { ...STRONG, algo: 'fastest' }, `<script>
            ${pretend(userAgent)}
            window.brighter = window.uncovered = 0;
            const { drawArrays } = WebGL2RenderingContext.prototype;
            WebGL2RenderingContext.prototype.drawArrays = function (...args) {
                drawArrays.apply(this, args);
                if (!this.canvas.classList || !this.canvas.classList.contains('yt-deband-canvas')) return;
                const { width, height } = this.canvas, p = new Uint8Array(width * height * 4);
                this.readPixels(0, 0, width, height, this.RGBA, this.UNSIGNED_BYTE, p);
                for (let i = 0; i < p.length; i += 4) {
                    window.brighter += p[i + 1] > 0;
                    window.uncovered += p[i + 1] > p[i + 3];
                }
            };
        </script>`, 'dark');
        await drawing(page, 'WebGL2', (details) => details.includes('overlay'));
        await until(`${name} to brighten something`, () => page.evaluate(() => window.brighter > 0));
        assert.equal(await page.evaluate(() => window.uncovered === 0), covered, name);
        assert.deepEqual(page.errors, []);
    }
});

// The browser's rounding makes one band edge in six two codes high, however
// evenly the video goes up. That unevenness is too wide to be debanded away.
for (const [backend, api] of [['webgl2', 'WebGL2'], ['webgpu', 'WebGPU']]) {
    test(`snapping luma evens out the browser's rounding in ${api}`, async (t) => {
        const { manager, page } = await watch(t, { enabled: false, backend });
        if (backend === 'webgpu' && !await hasWebGPU(page))
            return t.skip(NO_WEBGPU);
        const bends = {};
        for (const algo of ['gpu-next', 'fast', 'fastest']) {
            for (const snap of [false, true]) {
                // Split view first, so that what is measured is known to be new
                for (const split of [true, false]) {
                    await manager.set('yt-deband-settings', savedSettings({ ...STRONG, backend, algo, snap, split }));
                    await drawing(page, algo === 'fastest' ? 'WebGL' : api, (details) => details.includes('overlay') === (algo === 'fastest'));
                    if (split)
                        await showsSplit(page, algo);
                    else
                        await shows(page, false, algo);
                }
                bends[`${algo} ${snap}`] = (await measure(page)).bend;
            }
        }
        for (const algo of ['gpu-next', 'fast', 'fastest'])
            assert.ok(bends[`${algo} true`] < 0.6 * bends[`${algo} false`], `${algo}: ${JSON.stringify(bends)}`);
        assert.deepEqual(page.errors, []);
    });
}

// Chrome does this by itself where it can't show a WebGPU canvas
test('WebGPU starts over when the browser drops it, and gives up the second time', async (t) => {
    const settings = { ...STRONG, snap: false, backend: 'webgpu' };
    const { manager, page } = await watch(t, settings, `<script>
        window.devices = [];
        if (window.GPUAdapter) {
            const { requestDevice } = GPUAdapter.prototype;
            GPUAdapter.prototype.requestDevice = async function (...args) {
                const device = await requestDevice.apply(this, args);
                window.devices.push(device);
                return device;
            };
        }
    </script>`);
    if (!await hasWebGPU(page))
        return t.skip(NO_WEBGPU);
    const devices = () => page.evaluate(() => window.devices.length);
    const drop = () => page.evaluate(() => window.devices.at(-1).destroy());
    await drawing(page, 'WebGPU');
    await shows(page, false, 'at first');
    await drop();
    await until('WebGPU to start over', async () => await devices() === 2);
    await manager.set('yt-deband-settings', savedSettings({ ...settings, split: true }));
    await drawing(page, 'WebGPU');
    await showsSplit(page, 'started over');
    await drop();
    await until('the error', async () => /^Error: WebGPU failed/.test(await statusOf(page)));
    assert.equal(await canvasShown(page), false);
    await shows(page, true, 'the video itself');
    assert.equal(await devices(), 2);
    assert.deepEqual(page.errors, []);
});

test('switching debanding off shows the video itself', async (t) => {
    const { page } = await watch(t, { ...STRONG, snap: false });
    // The message about it covers part of the picture for a moment
    const messageGone = () => until('the message to go', () => page.evaluate(() =>
        ![...document.querySelectorAll('[role=status]')].some((e) => /^Debanding (on|off)$/.test(e.textContent))));
    await drawing(page, 'WebGL2');
    await press(page, 'd');
    await until('the canvas to go', async () => !await canvasShown(page));
    await messageGone();
    await shows(page, true, 'switched off');
    await press(page, 'd');
    await until('the canvas to come back', () => canvasShown(page));
    await messageGone();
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

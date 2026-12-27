// What the browser tests share: a headless browser that renders on the CPU, a
// stand-in for YouTube's pages and stand-ins for the userscript managers.
// Nothing here goes online: every request is answered from this folder.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)));
export const SCRIPT = read('../youtube-deband.user.js').toString();
const VIDEOS = { '/bands.webm': read('bands.webm'), '/dark.webm': read('dark.webm') };

export const WATCH = 'https://www.youtube.com/watch?v=test';
export const EMBED = 'https://www.youtube.com/embed/test';
export const OTHER_SITE = 'https://other-site.test/';

const BROWSERS = [
    process.env.BROWSER_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

// SwiftShader renders on the CPU, so the tests see the same picture on every
// machine and need no GPU. On Linux Chrome can only show a WebGPU canvas with
// Vulkan, which is SwiftShader's as well.
export async function launch(...args) {
    const executablePath = BROWSERS.find((path) => path && existsSync(path));
    if (!executablePath)
        throw new Error('No Chrome or Edge found; set BROWSER_PATH to one');
    return puppeteer.launch({
        executablePath,
        headless: true,
        args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-webgpu',
               ...(process.platform === 'linux' ? ['--enable-features=Vulkan', '--use-vulkan=swiftshader'] : []),
               '--mute-audio', '--autoplay-policy=no-user-gesture-required',
               ...(process.env.CI ? ['--no-sandbox'] : []), ...args],
    });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until f returns something true, and returns that
export async function until(what, f, ms = 10000) {
    const end = Date.now() + ms;
    for (;;) {
        const value = await f();
        if (value)
            return value;
        if (Date.now() > end)
            throw new Error(`Timed out waiting for ${what}`);
        await sleep(50);
    }
}

// ----------------------------------------------------------------------
// The userscript managers
// ----------------------------------------------------------------------

// kind: 'sync' (Violentmonkey, Tampermonkey), 'async' (Greasemonkey, only
// GM.*) or 'none' (no storage of its own). values are what it has stored,
// which all pages opened with it share.
export class Manager {
    constructor(kind = 'sync', values = {}) {
        this.kind = kind;
        this.values = { ...values };
        this.pages = new Set();
    }

    // Stores a value, as a page did (from) or another device would
    async set(key, value, from = null) {
        this.values[key] = value;
        for (const frame of [...this.pages].flatMap((page) => (page.isClosed() ? [] : page.frames())))
            await frame.evaluate((k, v, own) => window.managerChanged && window.managerChanged(k, v, own), key, value, from).catch(() => {});
    }

    settings() {
        const saved = this.values['yt-deband-settings'];
        return saved ? JSON.parse(JSON.parse(saved).json) : null;
    }

    // The userscript as this manager runs it. It gets a window of the
    // manager's making, like the real ones give a script with grants.
    wrap(script) {
        return `(() => {
            const values = ${JSON.stringify(this.values)}, listeners = [], id = Math.random();
            const save = (key, value) => { values[key] = value; window.managerSet(key, value, id); };
            window.managerValues = values;
            window.managerChanged = (key, value, from) => {
                const before = values[key];
                values[key] = value;
                for (const [k, f] of listeners)
                    if (k === key) f(key, before, value, from !== id);
            };
            const proxy = new Proxy({}, {
                get: (_, k) => { const v = window[k]; return typeof v === 'function' && !v.prototype ? v.bind(window) : v; },
                has: (_, k) => k in window,
                set: (_, k, v) => { window[k] = v; return true; },
            });
            const later = (f) => new Promise((resolve) => setTimeout(() => resolve(f()), 30));
            (function (window, GM_getValue, GM_setValue, GM_addValueChangeListener, GM) {
                ${script}
            })(${{
                sync: 'proxy, (k) => values[k], save, (k, f) => listeners.push([k, f]), undefined',
                async: 'proxy, undefined, undefined, undefined, { getValue: (k) => later(() => values[k]), setValue: (k, v) => later(() => save(k, v)) }',
                none: 'window, undefined, undefined, undefined, undefined',
            }[this.kind]});
        })();`;
    }
}

// ----------------------------------------------------------------------
// The pages
// ----------------------------------------------------------------------

// A page laid out like YouTube's, with a player that logs the calls made to
// it. The video steps up one code of luma every 32 pixels: banding, in dark
// grey (bands.webm) or in shadows (dark.webm). It lasts a minute, as the canvas
// hides for a moment where a video starts over.
const PLAYER = `<!doctype html><html><head>HEAD</head><body style="margin:0;background:#111;color:#fff">
<div id="movie_player" class="html5-video-player" style="position:relative;width:640px;height:360px">
<div class="html5-video-container"><video class="html5-main-video" muted loop autoplay src="/bands.webm" style="position:absolute;left:0;top:0;width:640px;height:360px"></video></div>
<div class="ytp-right-controls" style="position:absolute;right:0;bottom:0;z-index:20"></div></div>
<input id="search">
<div style="height:3000px">page</div>
<script>
    const player = document.getElementById('movie_player');
    window.calls = [];
    window.keys = [];
    document.addEventListener('keydown', (e) => keys.push(e.key));
    Object.assign(player, {
        getAvailableQualityLevels: () => ['hd1080', 'hd720', 'large', 'auto'],
        getPreferredQuality: () => 'auto',
        setPlaybackQualityRange: (...levels) => calls.push(['quality', ...levels]),
        loadVideoById: (id) => calls.push(['load', id]),
        getVideoData: () => ({ video_id: 'test' }),
        getPlayerState: () => 1,
        getCurrentTime: () => 0,
        getPlayerResponse: () => null,
    });
</script></body></html>`;

// What a manager has stored for settings
export const savedSettings = (settings) => JSON.stringify({ json: JSON.stringify({ revision: 2, ...settings }), takenOver: true });

// Opens url with the script run by manager. local is youtube.com's
// localStorage before that, head goes before the page's own scripts. Pages of
// one browser share localStorage; context (createBrowserContext) keeps apart.
export async function open(context, url, { manager = new Manager(), local = null, script = SCRIPT, head = '', video = 'bands' } = {}) {
    const page = await context.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    await page.setViewport({ width: 1200, height: 700 });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
        const { host, pathname } = new URL(request.url());
        const html = (body) => request.respond({
            contentType: 'text/html; charset=utf-8', body,
            // As YouTube does, so scripts can only be put on the page by policy
            headers: { 'content-security-policy': 'require-trusted-types-for \'script\'' },
        });
        if (VIDEOS[pathname])
            return request.respond({ contentType: 'video/webm', headers: { 'accept-ranges': 'none' }, body: VIDEOS[pathname] });
        if (pathname === '/script.js')
            return request.respond({ contentType: 'text/javascript; charset=utf-8', body: manager.wrap(script) });
        if (pathname === '/youtubei/v1/player')
            return request.respond({ contentType: 'application/json', body: JSON.stringify(playerResponse('later')) });
        if (request.resourceType() !== 'document')
            return request.respond({ status: 404 });
        if (host === 'www.youtube.com' && pathname !== '/empty')
            return html(PLAYER.replace('HEAD', `${head}<script src="/script.js"></script>`).replace('/bands.webm', `/${video}.webm`));
        return html(host === 'www.youtube.com' ? '' : `<!doctype html><iframe src="${EMBED}" width="700" height="500" allow="autoplay"></iframe>`);
    });
    await page.exposeFunction('managerSet', (key, value, from) => manager.set(key, value, from));
    manager.pages.add(page);
    if (local) {
        await page.goto('https://www.youtube.com/empty');
        await page.evaluate((values) => {
            for (const [k, v] of Object.entries(values))
                localStorage.setItem(k, JSON.stringify(v));
        }, local);
    }
    await page.goto(url);
    return page;
}

// YouTube's description of a video that comes in three codecs
export const playerResponse = (id) => ({
    videoDetails: { videoId: id },
    playabilityStatus: { status: 'OK' },
    streamingData: {
        adaptiveFormats: ['video/mp4; codecs="av01.0.08M.08"', 'video/webm; codecs="vp9"', 'video/mp4; codecs="avc1.640028"', 'audio/webm; codecs="opus"']
            .map((mimeType, itag) => ({ itag, mimeType })),
    },
});

// ----------------------------------------------------------------------
// The script on those pages
// ----------------------------------------------------------------------

export async function press(page, key) {
    await page.keyboard.down('Control');
    await page.keyboard.down('Alt');
    await page.keyboard.press(key);
    await page.keyboard.up('Alt');
    await page.keyboard.up('Control');
}

export const inPanel = (page, selector) => page.$(`.yt-deband-panel >>> ${selector}`);

export async function clickText(page, text) {
    const button = await page.evaluateHandle((text) => [...document.querySelector('.yt-deband-panel').shadowRoot.querySelectorAll('button')]
        .find((e) => e.textContent.trim() === text), text);
    if (!button.asElement())
        throw new Error(`The panel has no button "${text}"`);
    await button.asElement().click();
}

export const panelShown = (page) => page.evaluate(() => {
    const panel = document.querySelector('.yt-deband-panel');
    return !!panel && panel.style.display !== 'none';
});

// The status line, as the panel shows it
export const statusOf = (page) => page.evaluate(() => {
    const panel = document.querySelector('.yt-deband-panel');
    return panel && panel.shadowRoot.querySelector('.status').textContent;
});

export const canvasShown = (target) => target.evaluate(() => {
    const canvas = document.querySelector('.yt-deband-canvas');
    return !!canvas && canvas.style.display === 'block';
});

// The largest step between neighboring columns of the player as shown on
// screen, in 8-bit codes, averaged over rows so dithering and grain mostly
// cancel out: a bit over 1 for the bands as they are. rise is how much
// brighter the last column is than the first, about 1 per 28 columns for the
// video and 0 for a blank picture, which has no steps either. mean is the
// average brightness, and bend how far the columns are from a straight line.
export async function measure(page, left = 40, right = 600) {
    const png = await page.screenshot({ encoding: 'base64', clip: { x: 0, y: 40, width: 640, height: 240 } });
    return page.evaluate(async (png, left, right) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
        const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
        context.drawImage(image, 0, 0);
        const { data, width, height } = context.getImageData(0, 0, image.width, image.height);
        const columns = Array.from({ length: width }, (_, x) => {
            let sum = 0;
            for (let y = 0; y < height; y++)
                sum += data[(y * width + x) * 4 + 1];
            return sum / height;
        });
        let step = 0;
        for (let x = left; x < right; x++)
            step = Math.max(step, Math.abs(columns[x + 1] - columns[x]));
        const shown = columns.slice(left, right + 1), mean = shown.reduce((a, b) => a + b) / shown.length;
        const middle = (shown.length - 1) / 2;
        const slope = shown.reduce((sum, v, i) => sum + v * (i - middle), 0) / shown.reduce((sum, _, i) => sum + (i - middle) ** 2, 0);
        const bend = Math.sqrt(shown.reduce((sum, v, i) => sum + (v - mean - slope * (i - middle)) ** 2, 0) / shown.length);
        return { step, rise: columns[right] - columns[left], mean, bend };
    }, png, left, right);
}

// Checks the script on the real YouTube, which changes often: `npm run test:live`.
// Not part of `npm test`, as YouTube may turn automated machines away. It
// signs in to nothing and declines cookies.

import { SCRIPT, canvasShown, launch, press, sleep, statusOf, until } from './helpers.mjs';

const VIDEO = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'; // Big Buck Bunny, in every codec

const browser = await launch();
let failed = 0;
async function check(what, f) {
    try {
        const said = await f();
        console.log(`ok    ${what}${typeof said === 'string' ? ': ' + said : ''}`);
    } catch (e) {
        failed++;
        console.log(`FAIL  ${what}: ${e.message}`);
    }
}

try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => { if (/yt-?deband/i.test(e.message + e.stack)) errors.push(e.message); });
    await page.setViewport({ width: 1280, height: 720 });
    await page.setCookie({ name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/', secure: true });
    // In a world of its own, as userscript managers run it
    const session = await page.createCDPSession();
    await session.send('Page.enable');
    await session.send('Page.addScriptToEvaluateOnNewDocument', {
        worldName: 'youtube-deband',
        source: `(() => { const run = () => { ${SCRIPT} };
            if (window !== window.top) return;
            if (document.documentElement) return run();
            new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); run(); } }).observe(document, { childList: true });
        })();`,
    });

    const info = () => page.evaluate(() => {
        const video = document.querySelector('#movie_player video');
        return video && JSON.parse(video.getAttribute('data-yt-deband-codec'));
    });
    const playing = () => until('the video to play', () => page.evaluate(() => {
        const player = document.querySelector('#movie_player'), video = player && player.querySelector('video');
        return !!video && !player.classList.contains('ad-showing') && video.currentTime > 0.5 && !video.paused;
    }).catch(() => false), 45000);

    await page.goto(VIDEO, { waitUntil: 'domcontentloaded' });
    await check('the video plays', playing);
    await check('the player bar has the DB button', () => until('it', () => page.$('.ytp-right-controls .yt-deband-settings')).then(() => {}));
    await check('the player bar has the PiP button', () => until('it', () => page.$('.ytp-right-controls .yt-deband-pip')).then(() => {}));
    await press(page, 'b');
    await check('it is debanded', async () => {
        await until('the canvas', () => canvasShown(page));
        return until('the status', async () => { const s = await statusOf(page); return /^Debanding/.test(s) && s; });
    });
    await check('the player response lists the codecs', async () => {
        const { family, offered, unreadable } = await until('the codec', info);
        if (unreadable || offered.length < 2)
            throw new Error(`found only ${offered.join(', ') || 'none'}`);
        return `${family} of ${offered.join(', ')}`;
    });
    for (const [label, codec] of [['VP9', 'vp9'], ['H.264', 'h264']]) {
        await check(`it switches to ${label}`, async () => {
            await page.evaluate((label) => {
                const { shadowRoot } = document.querySelector('.yt-deband-panel');
                const tab = [...shadowRoot.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Picture');
                tab.click();
                [...shadowRoot.querySelectorAll('button')].find((e) => e.textContent.trim() === label).click();
            }, label);
            await until(label, async () => (await info() || {}).family === codec, 20000);
            await playing();
        });
    }
    await check('the player\'s quality can be set', async () => {
        const levels = await page.evaluate(() => {
            const player = document.querySelector('#movie_player');
            return ['getAvailableQualityLevels', 'setPlaybackQualityRange', 'getPreferredQuality', 'loadVideoById', 'getVideoData']
                .filter((name) => typeof player[name] !== 'function').concat(player.getAvailableQualityLevels().length ? [] : ['no levels']);
        });
        if (levels.length)
            throw new Error('missing: ' + levels.join(', '));
    });
    await check('picture-in-picture opens and closes', async () => {
        await press(page, 'p');
        await until('the window', () => page.evaluate(() => {
            const w = documentPictureInPicture.window, canvas = w && w.document.querySelector('.yt-deband-canvas');
            return !!canvas && canvas.style.display === 'block';
        }));
        await press(page, 'p');
        await until('the video to be back', () => page.evaluate(() => !documentPictureInPicture.window && !!document.querySelector('#movie_player .html5-video-container video')));
    });
    await check('the script threw no errors', async () => {
        await sleep(200);
        if (errors.length)
            throw new Error(errors.join('; '));
    });
} finally {
    await browser.close();
}
console.log(failed ? `${failed} failed` : 'All good');
process.exitCode = failed ? 1 : 0;

// ==UserScript==
// @name         YouTube Deband (mpv / libplacebo)
// @namespace    youtube-deband
// @version      1.23.0
// @description  Debands YouTube video in WebGL or WebGPU using a port of mpv's deband shaders (vo=gpu-next / libplacebo and legacy vo=gpu), with mpv's parameters.
// @match        *://*.youtube.com/*
// @match        *://www.youtube-nocookie.com/*
// @exclude      *://music.youtube.com/*
// @exclude      *://accounts.youtube.com/*
// @exclude      *://*.youtube.com/live_chat*
// @license      LGPL-2.1-or-later
// @homepageURL  https://github.com/Pagal3/youtube-deband
// @downloadURL  https://raw.githubusercontent.com/Pagal3/youtube-deband/main/youtube-deband.user.js
// @updateURL    https://raw.githubusercontent.com/Pagal3/youtube-deband/main/youtube-deband.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM.getValue
// @grant        GM.setValue
// @inject-into  content
// @run-at       document-start
// ==/UserScript==

/*
 * How it works
 *
 * mpv debands the decoded planes (Y and the subsampled CbCr) before any color
 * conversion. A browser only hands out RGB, so this script reverses the
 * browser's YCbCr->RGB conversion, rebuilds a full-res Y plane and a half-res
 * CbCr plane, debands each plane at its own resolution exactly like mpv does
 * (so the chroma radius is in chroma pixels and the PRNG is seeded per plane
 * pixel), then converts back to RGB and draws onto a canvas laid over the
 * <video>. Luma is debanded inside that final pass to save a render target.
 * Optionally the browser's chroma upscaling is replaced with Chroma from
 * Luma prediction on the rebuilt planes.
 *
 * Renders with WebGL2, or WebGL1 where the browser has no WebGL2. WebGPU can
 * be picked instead: it imports the video frame as an external texture rather
 * than uploading a copy of it.
 *
 * Shaders:
 *   gpu-next: libplacebo src/shaders/sampling.c pl_shader_deband() with
 *             mpv's option mapping from video/out/vo_gpu_next.c
 *   gpu:      mpv video/out/gpu/video_shaders.c pass_sample_deband()
 *   fast:     gpu-next cut down to one pass over the RGB frame, for weak GPUs
 *   fastest:  fast's change alone, worked out for blocks of pixels, on a
 *             transparent canvas over the video; for the weakest GPUs
 *   CfL:      CfL_Prediction.glsl and CfL_Prediction_Lite.glsl from
 *             github.com/Artoriuz/glsl-chroma-from-luma-prediction (MIT,
 *             notice with the port)
 *
 * Codecs: the player is steered to AV1, VP9 or H.264 by dropping the other
 * codecs' formats from YouTube's player responses, from a script run in the
 * page's own JavaScript world (see the Codecs section). The preferred quality
 * is set from there too, through the player's own API.
 *
 * Ambient mode: YouTube's glow around the player is redrawn from its own
 * tiny canvases, upscaled smoothly and dithered (see the Ambient mode
 * section).
 *
 * Picture-in-picture: the browser's own window shows the video itself, so the
 * script opens one of its own that the video and the canvas move to (see the
 * Picture-in-picture section).
 *
 * Hotkeys (default): Ctrl+Alt+D toggles debanding, Ctrl+Alt+B opens the
 * settings panel, Ctrl+Alt+P picture-in-picture; all can be re-recorded in
 * the panel. The DB and PiP buttons in the player's control bar also open the
 * panel and picture-in-picture.
 */

(function () {
    'use strict';

    // Userscript managers put an object of their own in place of window, which
    // isn't window.top or an element's window
    const window = document.defaultView;

    const STORAGE_KEY = 'yt-deband-settings';
    const PRESETS_KEY = 'yt-deband-presets'; // the user's own presets, apart so Reset keeps them
    const PANEL_POS_KEY = 'yt-deband-panel-pos'; // where the panel was dragged to, apart so Reset keeps it
    const SWITCH_KEY = 'yt-deband-codec-switch'; // in sessionStorage: { video, codec } switched to for one video
    const VERSION = '1.23.0'; // keep in sync with @version

    // Option ranges match mpv's deband_conf (video/out/gpu/video_shaders.c)
    const DEFAULTS = {
        enabled: true,
        algo: 'gpu-next',   // 'gpu-next' (libplacebo) | 'gpu' (legacy mpv shader) | 'fast' (single pass) | 'fastest' (overlay)
        everyFrame: true,   // Fastest: update the overlay with every video frame, not every OVERLAY_INTERVAL
        iterations: 1,      // --deband-iterations=<0..16>
        threshold: 48,      // --deband-threshold=<0..4096>
        range: 16,          // --deband-range=<1..64>
        grain: 32,          // --deband-grain=<0..4096>
        preset: 'Default',  // preset picked last, shown while the four values above still match it
        chroma: 'browser',  // chroma upscaling: 'browser' (keep its) | 'cfl' | 'cfl-lite' (Chroma from Luma)
        matrix: 'auto',     // YCbCr matrix the browser used to make RGB: 'auto' (ask it) | '709' | '601'
        snap: true,         // round the recovered luma to the 8-bit code grid
        dither: true,       // dither the output down to 8 bits like mpv does
        backend: 'auto',    // 'auto' (WebGL2, or WebGL1 without it) | 'webgl2' | 'webgl1' | 'webgpu'
        codec: 'auto',      // video codec to steer YouTube to: 'auto' (its own pick) | 'av1' | 'vp9' | 'h264'
        quality: 'auto',    // quality to play videos in: 'auto' (YouTube's pick) | 'highest' | a QUALITIES level
        ambient: true,      // redraw YouTube's Ambient mode glow smoothly, without banding
        hotkeyToggle: 'Ctrl+Alt+d',
        hotkeyPanel: 'Ctrl+Alt+b',
        hotkeyPip: 'Ctrl+Alt+p',
        pip: true,          // open the debanded picture-in-picture window in place of the browser's own
        pipButton: true,    // show the PiP button in the player's control bar
        split: false,       // left half original, right half debanded
        hintsOff: '',       // modes not to offer a lighter one in, when they can't keep up
        revision: 2,        // of the saved settings, for one-time migrations in loadSettings
    };
    const LIMITS = {
        iterations: [0, 16],
        threshold: [0, 4096],
        range: [1, 64],
        grain: [0, 4096],
    };
    const inLimits = (key, v) => typeof v === 'number' && v >= LIMITS[key][0] && v <= LIMITS[key][1] &&
        (key !== 'iterations' || Number.isInteger(v));
    const MATRICES = { '709': [0.2126, 0.0722], '601': [0.299, 0.114] };

    // A preset sets the four deband parameters; the mode and the rest stay
    const PRESET_KEYS = ['iterations', 'threshold', 'range', 'grain'];
    const FACTORY_PRESETS = [
        { name: 'Default', iterations: 1, threshold: 48, range: 16, grain: 32,
          about: 'mpv\'s defaults: a light touch that keeps fine detail.' },
        { name: 'Subtle', iterations: 1, threshold: 32, range: 16, grain: 16,
          about: 'Only the faintest steps, with little grain. For high bitrate 1080p and up.' },
        { name: 'Animation', iterations: 4, threshold: 35, range: 16, grain: 4,
          about: 'Four gentle passes and almost no grain, which would show on the flat colors of anime and cartoons.' },
        // 64 would be 0.996 luma codes, just under the step of one code between bands
        { name: 'Strong', iterations: 4, threshold: 66, range: 20, grain: 32,
          about: 'Four wide passes: smooths broad bands in skies, fog and gradients.' },
        { name: 'Aggressive', iterations: 4, threshold: 100, range: 8, grain: 32,
          about: 'A high threshold over a short reach: flattens hard, close-set steps like blocky dark scenes. Softens fine texture.' },
        { name: 'Low bitrate', iterations: 4, threshold: 128, range: 16, grain: 48,
          about: 'For 480p and below or heavily compressed uploads: smooths hard and adds grain to hide the rest. Loses fine texture.' },
    ];

    // ------------------------------------------------------------------
    // Storage
    //
    // The userscript manager keeps what is saved, one copy for every site the
    // script runs on. localStorage alone wouldn't do: browsers give YouTube
    // embeds a separate one on each site, and some clear youtube.com's when
    // they close. It still has a copy to start with, for managers whose
    // storage only answers later (Greasemonkey, Userscripts), and managers
    // without any.
    // ------------------------------------------------------------------

    const STORED = [STORAGE_KEY, PRESETS_KEY, PANEL_POS_KEY];
    const savedJson = {}; // by key: the JSON saved, or null
    const savedHere = new Set(); // keys saved since this page loaded
    // By key: whether the manager's copy took over what www.youtube.com's
    // localStorage had from before 1.21.0, which kept everything there. Until
    // then that comes before a copy an embed may have saved.
    const takenOver = {};
    const isMainSite = window === window.top && location.hostname === 'www.youtube.com';

    const manager = typeof GM === 'object' && GM || {};
    const readManager = typeof GM_getValue === 'function' ? GM_getValue : manager.getValue ? (key) => manager.getValue(key) : () => null;
    const writeManager = typeof GM_setValue === 'function' ? GM_setValue : manager.setValue ? (key, v) => manager.setValue(key, v) : () => {};

    function writeLocal(key) {
        try {
            if (savedJson[key] === null)
                localStorage.removeItem(key);
            else
                localStorage.setItem(key, savedJson[key]);
        } catch (e) { /* storage blocked */ }
    }

    function shareStored(key) {
        takenOver[key] = takenOver[key] || isMainSite;
        try {
            const done = writeManager(key, JSON.stringify({ json: savedJson[key], takenOver: takenOver[key] }));
            if (done && done.catch)
                done.catch(() => {});
        } catch (e) { /* the extension was updated or removed; kept in this page */ }
    }

    // Saves JSON, or null for nothing
    function store(key, json) {
        savedJson[key] = json;
        savedHere.add(key);
        writeLocal(key);
        shareStored(key);
    }

    // Takes over the manager's copy, or gives it this site's. Returns whether
    // that changed what is stored here.
    function takeShared(key, value) {
        let copy = null;
        try {
            copy = JSON.parse(value);
        } catch (e) { /* none yet */ }
        if (isMainSite && savedJson[key] !== null && !(copy && copy.takenOver)) {
            shareStored(key);
            return false;
        }
        if (!copy || (copy.json !== null && typeof copy.json !== 'string'))
            return false;
        takenOver[key] = !!copy.takenOver;
        if (copy.json === savedJson[key])
            return false;
        savedJson[key] = copy.json;
        writeLocal(key);
        return true;
    }

    for (const key of STORED) {
        savedJson[key] = null;
        try {
            savedJson[key] = localStorage.getItem(key);
        } catch (e) { /* storage blocked */ }
        try {
            const value = readManager(key);
            if (value && value.then) {
                value.then((v) => {
                    if (!savedHere.has(key) && takeShared(key, v))
                        storedChanged(key);
                }, () => {});
            } else {
                takeShared(key, value);
            }
        } catch (e) { /* localStorage's, then */ }
    }

    // Follow changes made in another tab, or an embed. Saving writes every
    // setting, so a tab left with old ones would undo them. Only one of the two
    // ways, as one lagging behind the other would bring back old values.
    if (typeof GM_addValueChangeListener === 'function') {
        for (const key of STORED) {
            GM_addValueChangeListener(key, (name, before, value, remote) => {
                if (remote && takeShared(key, value))
                    storedChanged(key);
            });
        }
    } else {
        window.addEventListener('storage', (e) => {
            if (!STORED.includes(e.key))
                return;
            savedJson[e.key] = e.newValue;
            storedChanged(e.key);
        });
    }

    function storedChanged(key) {
        if (key === PRESETS_KEY) {
            customPresets = loadPresets();
            refreshPanel();
        } else if (key === STORAGE_KEY) {
            const before = Object.assign({}, settings);
            Object.assign(settings, loadSettings());
            tellPage();
            settingsChanged((k) => settings[k] !== before[k]);
        }
    }

    const settings = loadSettings();
    let customPresets = loadPresets();
    console.info(`[yt-deband] ${VERSION} running; ${settings.hotkeyPanel} or the DB player button opens the settings`);

    function loadSettings() {
        try {
            const saved = JSON.parse(savedJson[STORAGE_KEY] || '{}');
            // Before revision 2 the matrix was BT.709 unless set by hand
            if (!(saved.revision >= 2) && saved.matrix === '709')
                saved.matrix = 'auto';
            return Object.assign({}, DEFAULTS, saved, { revision: DEFAULTS.revision });
        } catch (e) {
            return Object.assign({}, DEFAULTS);
        }
    }

    function saveSettings() {
        store(STORAGE_KEY, JSON.stringify(settings));
    }

    // The user's presets: [{ name, iterations, threshold, range, grain }]
    function loadPresets() {
        try {
            const saved = JSON.parse(savedJson[PRESETS_KEY] || '[]');
            return saved.filter((p) => p && typeof p.name === 'string' &&
                                       PRESET_KEYS.every((k) => typeof p[k] === 'number'));
        } catch (e) {
            return [];
        }
    }

    function savePresets() {
        store(PRESETS_KEY, JSON.stringify(customPresets));
    }

    // ------------------------------------------------------------------
    // Shaders
    //
    // Written in the common subset of GLSL ES 1.00 and 3.00 so the same code
    // runs on WebGL2 and on WebGL1 (Tor/Mullvad Browser disable WebGL2 and
    // hide extensions). Differences are handled with these defines:
    //   TEX/FRAG   texture lookup and fragment output
    //   PACKED     planes are stored as 16-bit fixed point split over two
    //              8-bit channels, for contexts without float render targets
    //   UINT_PRNG  integer pcg3d; otherwise an exact emulation with floats
    // ------------------------------------------------------------------

    const VS1 = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;
    const VS2 = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

    function fsHeader(caps) {
        return (caps.webgl2
            ? '#version 300 es\nprecision highp float;\nprecision highp int;\nout vec4 o_frag;\n#define FRAG o_frag\n#define TEX texture\n'
            : 'precision highp float;\n#define FRAG gl_FragColor\n#define TEX texture2D\n')
            + (caps.packed ? '#define PACKED 1\n' : '')
            + (caps.uintPrng ? '#define UINT_PRNG 1\n' : '')
            + PLANE_IO;
    }

    const PLANE_IO = `
vec2 pack16(float v) {
    float q = floor(clamp(v, 0.0, 1.0) * 65535.0 + 0.5);
    float hi = floor(q / 256.0);
    return vec2(hi, q - hi * 256.0) / 255.0;
}
float unpack16(vec2 e) {
    e = floor(e * 255.0 + 0.5);
    return (e.x * 256.0 + e.y) / 65535.0;
}

// A plane has up to two components (Y, or Cb and Cr)
vec4 storePlane(vec2 v) {
#ifdef PACKED
    return vec4(pack16(v.x), pack16(v.y));
#else
    return vec4(v, 0.0, 1.0);
#endif
}
vec2 loadPlane(sampler2D t, vec2 uv) {
    vec4 c = TEX(t, uv);
#ifdef PACKED
    return vec2(unpack16(c.rg), unpack16(c.ba));
#else
    return c.rg;
#endif
}
// Packed planes can't hold negative values, so changes are stored offset
#ifdef PACKED
#define DELTA_BIAS 0.5
#else
#define DELTA_BIAS 0.0
#endif
// Bilinear sampling, done by hand when the plane is packed
vec2 loadPlaneLinear(sampler2D t, vec2 uv, vec2 size) {
#ifdef PACKED
    vec2 p = uv * size - 0.5;
    vec2 f = fract(p);
    vec2 b = (floor(p) + 0.5) / size;
    vec2 d = 1.0 / size;
    return mix(mix(loadPlane(t, b),                   loadPlane(t, b + vec2(d.x, 0.0)), f.x),
               mix(loadPlane(t, b + vec2(0.0, d.y)), loadPlane(t, b + d),              f.x), f.y);
#else
    return TEX(t, uv).rg;
#endif
}
`;

    // Limited range YCbCr, normalized the way libplacebo sees an 8-bit plane
    // (code value / 255)
    const YCC = `
uniform vec2 u_k; // Kr, Kb
vec3 rgb2ycc(vec3 c) {
    float kr = u_k.x, kb = u_k.y, kg = 1.0 - kr - kb;
    float y = kr * c.r + kg * c.g + kb * c.b;
    return vec3(16.0  + 219.0 * y,
                128.0 + 224.0 * (c.b - y) / (2.0 - 2.0 * kb),
                128.0 + 224.0 * (c.r - y) / (2.0 - 2.0 * kr)) / 255.0;
}
// RGB change for a YCbCr change (the linear part of YCbCr -> RGB)
vec3 dycc2rgb(vec3 d) {
    float kr = u_k.x, kb = u_k.y, kg = 1.0 - kr - kb;
    float y  = d.x * 255.0 / 219.0;
    float cb = d.y * 255.0 / 224.0;
    float cr = d.z * 255.0 / 224.0;
    float r = y + (2.0 - 2.0 * kr) * cr;
    float b = y + (2.0 - 2.0 * kb) * cb;
    return vec3(r, (y - kr * r - kb * b) / kg, b);
}
// Luma on the video's own 8-bit code grid, which the browser's RGB rounds off
float snapLuma(float y) { return floor(y * 255.0 + 0.5) / 255.0; }`;

    // Full resolution luma plane
    const FS_PREP_Y = YCC + `
uniform sampler2D u_src;
uniform vec2 u_srcSize;
uniform bool u_snap;
void main() {
    float y = rgb2ycc(TEX(u_src, gl_FragCoord.xy / u_srcSize).rgb).x;
    if (u_snap)
        y = snapLuma(y);
    FRAG = storePlane(vec2(y, 0.0));
}`;

    // Half resolution (4:2:0) chroma plane, center sited: the average of each
    // 2x2 block. YCbCr is linear in RGB, so one bilinear fetch from the
    // block's middle averages it (clamping to the edge for odd sizes).
    // With u_luma it makes luma at that resolution instead, for CfL Lite
    // (libplacebo samples its LUMA there bilinearly, which is the same).
    const FS_PREP_C = YCC + `
uniform sampler2D u_src;
uniform vec2 u_srcSize;
uniform bool u_luma;
void main() {
    vec2 mid = floor(gl_FragCoord.xy) * 2.0 + 1.0;
    vec3 c = rgb2ycc(TEX(u_src, mid / u_srcSize).rgb);
    FRAG = storePlane(u_luma ? vec2(c.x, 0.0) : c.yz);
}`;

    // Luma at chroma resolution for the full CfL: the 4x4 luma pixels
    // around each chroma pixel weighted by its Hermite kernel,
    // smoothstep(1 - d) at d = 0.75 and 0.25 chroma pixels, i.e. 0.078 0.422
    // 0.422 0.078 on each axis. Each pair is one bilinear fetch, 0.65625
    // pixels either side of the middle.
    const FS_PREP_YL = YCC + `
uniform sampler2D u_src;
uniform vec2 u_srcSize;
void main() {
    vec2 mid = floor(gl_FragCoord.xy) * 2.0 + 1.0;
    vec3 rgb = TEX(u_src, (mid + vec2(-0.65625, -0.65625)) / u_srcSize).rgb
             + TEX(u_src, (mid + vec2( 0.65625, -0.65625)) / u_srcSize).rgb
             + TEX(u_src, (mid + vec2(-0.65625,  0.65625)) / u_srcSize).rgb
             + TEX(u_src, (mid + vec2( 0.65625,  0.65625)) / u_srcSize).rgb;
    FRAG = storePlane(vec2(rgb2ycc(0.25 * rgb).x, 0.0));
}`;

    // libplacebo sh_prng(): pcg3d (http://jcgt.org/published/0009/03/02/),
    // result made from the 24 high bits
    const PRNG = `
#ifdef UINT_PRNG
#define PRNG_STATE uvec3 state
#define PRNG_INIT(xy, idx) state = uvec3(uvec2(xy), uint(idx))
#define RAND prng(state)
vec3 prng(inout uvec3 s) {
    s = 1664525u * s + uvec3(1013904223u);
    s.x += s.y * s.z;
    s.y += s.z * s.x;
    s.z += s.x * s.y;
    s ^= s >> 16u;
    s.x += s.y * s.z;
    s.y += s.z * s.x;
    s.z += s.x * s.y;
    return vec3(s >> 8u) * (1.0/16777216.0);
}
#else
// The same generator without integers: each uint32 is four 8-bit limbs
// (least significant first) held in floats, which stay exact below 2^24
#define PRNG_STATE vec4 sx, sy, sz
#define PRNG_INIT(xy, idx) sx = u32(xy.x); sy = u32(xy.y); sz = u32(idx)
#define RAND prng(sx, sy, sz)
vec4 u32(float v) {
    vec4 b;
    b.x = mod(v, 256.0); v = floor(v / 256.0);
    b.y = mod(v, 256.0); v = floor(v / 256.0);
    b.z = mod(v, 256.0); v = floor(v / 256.0);
    b.w = mod(v, 256.0);
    return b;
}
vec4 carry(vec4 v) {
    float c;
    c = floor(v.x / 256.0); v.x -= c * 256.0; v.y += c;
    c = floor(v.y / 256.0); v.y -= c * 256.0; v.z += c;
    c = floor(v.z / 256.0); v.z -= c * 256.0; v.w += c;
    v.w = mod(v.w, 256.0);
    return v;
}
vec4 mul32(vec4 a, vec4 b) {
    return carry(vec4(a.x * b.x,
                      a.x * b.y + a.y * b.x,
                      a.x * b.z + a.y * b.y + a.z * b.x,
                      a.x * b.w + a.y * b.z + a.z * b.y + a.w * b.x));
}
// 256x256 lookup texture of a ^ b; ~5x faster than looping over the bits
uniform sampler2D u_xor;
float xor8(float a, float b) {
    return floor(TEX(u_xor, (vec2(a, b) + 0.5) / 256.0).r * 255.0 + 0.5);
}
vec4 xorshift16(vec4 s) { return vec4(xor8(s.x, s.z), xor8(s.y, s.w), s.z, s.w); }
float top24(vec4 s) { return (s.y + s.z * 256.0 + s.w * 65536.0) * (1.0/16777216.0); }
vec3 prng(inout vec4 x, inout vec4 y, inout vec4 z) {
    const vec4 A = vec4(13.0, 102.0, 25.0, 0.0);   // 1664525
    const vec4 C = vec4(95.0, 243.0, 110.0, 60.0); // 1013904223
    x = carry(mul32(A, x) + C);
    y = carry(mul32(A, y) + C);
    z = carry(mul32(A, z) + C);
    x = carry(x + mul32(y, z));
    y = carry(y + mul32(z, x));
    z = carry(z + mul32(x, y));
    x = xorshift16(x);
    y = xorshift16(y);
    z = xorshift16(z);
    x = carry(x + mul32(y, z));
    y = carry(y + mul32(z, x));
    z = carry(z + mul32(x, y));
    return vec3(top24(x), top24(y), top24(z));
}
#endif
`;

    // libplacebo pl_shader_deband() on the plane pixel px, NC = number of
    // plane components. Returns the change it makes to the pixel.
    const debandNext = (nc) => `
#define NC ${nc}
#if NC == 1
#define T float
#define SW x
#define GREATER(a, b) float((a) > (b))
#else
#define T vec2
#define SW xy
#define GREATER(a, b) vec2(greaterThan(a, b))
#endif
uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform float u_frame;
uniform int u_iter;
uniform float u_radius, u_threshold, u_grain;
uniform vec2 u_neutral;
${PRNG}
T deband(vec2 px) {
    vec2 pt = 1.0 / u_texSize;
    vec2 pos = (px + 0.5) * pt;
    PRNG_STATE;
    PRNG_INIT(px, u_frame);
#define GET(X, Y) (loadPlane(u_tex, pos + pt * vec2(X, Y)).SW)
    T avg, diff, bound;
    T orig = GET(0.0, 0.0);
    T res = orig;
    vec2 d;

    // For each iteration, compute the average at a given distance and
    // pick it instead of the color if the difference is below the threshold.
    for (int i = 1; i <= 16; i++) {
        if (i > u_iter)
            break;
        d = RAND.xy * vec2(float(i) * u_radius, 6.283185);
        d = d.x * vec2(cos(d.y), sin(d.y));
        avg = T(0.0);
        avg += GET(+d.x, +d.y);
        avg += GET(-d.x, +d.y);
        avg += GET(-d.x, -d.y);
        avg += GET(+d.x, -d.y);
        avg *= 0.25;
        diff = abs(res - avg);
        bound = T(u_threshold / float(i));
        res = mix(avg, res, GREATER(diff, bound));
    }

    // Add some random noise to smooth out residual differences, avoiding
    // grain near true black
    if (u_grain > 0.0) {
        bound = T(u_neutral);
        T strength = min(abs(res - bound), T(u_grain));
        res += strength * (T(RAND) - T(0.5));
    }
    return res - orig;
}`;

    // mpv vo=gpu pass_sample_deband() on the plane pixel px. mpv works on
    // vec4s; only the plane's own components matter, so this uses vec2.
    // Returns the change it makes to the pixel.
    const DEBAND_LEGACY = `
uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform float u_random;
uniform int u_iter;
uniform float u_range, u_threshold, u_gain;

float mod289(float x)  { return x - floor(x * 1.0/289.0) * 289.0; }
float permute(float x) { return mod289( mod289(34.0*x + 1.0) * (fract(x) + 1.0) ); }
float rand(float x)    { return fract(x * 1.0/41.0); }

vec2 pos, pt;
vec2 texOff(vec2 off) { return loadPlaneLinear(u_tex, pos + pt * off, u_texSize); }

// Stochastic approximation of the avg color around a pixel
vec2 average(float range, inout float h) {
    float dist = rand(h) * range;     h = permute(h);
    float dir  = rand(h) * 6.2831853; h = permute(h);
    vec2 off = dist * vec2(cos(dir), sin(dir));
    vec2 ref0 = texOff(vec2( off.x,  off.y));
    vec2 ref1 = texOff(vec2(-off.y,  off.x));
    vec2 ref2 = texOff(vec2(-off.x, -off.y));
    vec2 ref3 = texOff(vec2( off.y, -off.x));
    return (ref0 + ref1 + ref2 + ref3)*0.25;
}

vec2 deband(vec2 px) {
    pt = 1.0 / u_texSize;
    pos = (px + 0.5) * pt;
    vec3 _m = vec3(pos, u_random) + vec3(1.0);
    float h = permute(permute(permute(_m.x)+_m.y)+_m.z);

    vec2 orig = loadPlaneLinear(u_tex, pos, u_texSize);
    vec2 color = orig;
    vec2 avg, diff;
    for (int i = 1; i <= 16; i++) {
        if (i > u_iter)
            break;
        avg = average(float(i) * u_range, h);
        diff = abs(color - avg);
        color = mix(avg, color, vec2(greaterThan(diff, vec2(u_threshold / (float(i) * 16384.0)))));
    }

    vec3 noise;
    noise.x = rand(h); h = permute(h);
    noise.y = rand(h); h = permute(h);
    noise.z = rand(h); h = permute(h);
    color += u_gain * (noise.xy - vec2(0.5));
    return color - orig;
}`;

    // Chroma pass: stores the change debanding makes to each chroma pixel
    const fsChroma = (deband) => deband + `
void main() {
    FRAG = storePlane(deband(floor(gl_FragCoord.xy)) + DELTA_BIAS);
}`;

    // The canvas pixel: dithered to 8 bits if asked, clamped, opaque
    const FINISH = `
uniform bool u_dither;
vec4 finish(vec3 rgb) {
    if (u_dither) {
        float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        rgb = floor(rgb * 255.0 + n) / 255.0;
    }
    return vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;

    // Deband luma at this pixel (the luma pass is folded in here, saving a
    // full resolution render target), add the chroma change, convert the
    // change to RGB, dither, flip onto the canvas. Only the change is added on
    // top of the source pixel, so the lossy RGB -> 4:2:0 -> RGB round trip
    // never shows up where nothing was debanded (e.g. sharp colored edges).
    // Snapping changes luma too: without that change the source pixel would
    // bring back the browser's rounding, a step where it made one code two.
    // lumaDelta is the expression for the luma change at plane pixel p.
    // upscale is code for chroma upscaling that replaces the browser's (see
    // UPSCALE_CFL), or empty.
    const fsFinal = (deband, lumaDelta, upscale) => YCC + deband + FINISH + `
uniform sampler2D u_c, u_src;
uniform vec2 u_size, u_csize;
uniform float u_split;
uniform bool u_snap;
${upscale}
void main() {
    vec2 p = vec2(floor(gl_FragCoord.x), u_size.y - 1.0 - floor(gl_FragCoord.y));
    vec2 uv = (p + 0.5) / u_size;
    vec3 rgb = TEX(u_src, uv).rgb;
    if (p.x >= u_split * u_size.x) {
        vec2 cuv = (p + 0.5) / (2.0 * u_csize);
        vec2 dc = loadPlaneLinear(u_c, cuv, u_csize) - DELTA_BIAS;
        float dy = ${lumaDelta};
        vec3 ycc = rgb2ycc(rgb);
        if (u_snap)
            dy += snapLuma(ycc.x) - ycc.x;
#ifdef UPSCALE_CHROMA
        // The change from the browser's upscaled chroma is a chroma change too
        dc += upscaleChroma(p, uv, ycc.x) - ycc.yz;
#endif
        rgb += dycc2rgb(vec3(dy, dc));
    }
    FRAG = finish(rgb);
}`;

    // Fast mode for weak GPUs: one pass straight from the RGB frame, with no
    // render targets, float textures or extensions, and 1 + 4 * iterations
    // texture fetches per pixel (the other modes make four passes). Same
    // algorithm and parameters as gpu-next, with two shortcuts: chroma is
    // debanded at full resolution with the same samples as luma, and the
    // random numbers come from a cheap float hash instead of pcg3d.
    const FAST = `
uniform sampler2D u_src;
uniform vec2 u_texSize;
uniform float u_frame;
uniform int u_iter;
uniform float u_radius, u_threshold, u_grain;
uniform bool u_snap;

// A few multiply-adds and fracts: no integers (slow or missing on old GPUs
// and WebGL1) and no trig. Inputs up to a few thousand, outputs ~9 bits.
vec3 rand3(vec3 p) {
    p = fract(p * vec3(0.1347, 0.1593, 0.1771) + p.yzx * vec3(0.0719, 0.0547, 0.0613));
    p += dot(p, p.zxy + 19.19);
    return fract((p + p.yzx) * p.zxy * 3.71);
}

float fastSeed() { return mod(u_frame, 256.0) * 17.0; }

// A color of the frame in YCbCr, with the luma the video has for it
vec3 fastYcc(vec3 rgb) {
    vec3 ycc = rgb2ycc(rgb);
    if (u_snap)
        ycc.x = snapLuma(ycc.x);
    return ycc;
}

// The frame debanded at texture coordinate pos, whose fastYcc is orig, with
// the random numbers of pixel p. Where there is nothing to deband it is kept.
vec3 fastDeband(vec2 p, vec2 pos, vec3 orig, vec3 kept) {
    vec2 pt = 1.0 / u_texSize;
    vec3 res = kept;
    for (int i = 1; i <= 16; i++) {
        if (i > u_iter)
            break;
        vec2 d = rand3(vec3(p, fastSeed() + float(i))).xy * vec2(float(i) * u_radius, 6.283185);
        d = d.x * vec2(cos(d.y), sin(d.y)) * pt;
        vec3 avg = 0.25 * (fastYcc(TEX(u_src, pos + d).rgb) +
                           fastYcc(TEX(u_src, pos + vec2(-d.x, d.y)).rgb) +
                           fastYcc(TEX(u_src, pos - d).rgb) +
                           fastYcc(TEX(u_src, pos + vec2(d.x, -d.y)).rgb));
        vec3 keep = vec3(greaterThan(abs(orig - avg), vec3(u_threshold / float(i))));
        orig = mix(avg, orig, keep);
        res = mix(avg, res, keep);
    }
    return res;
}

// The grain to add at pixel p to the debanded YCbCr res
vec3 fastGrain(vec2 p, vec3 res) {
    vec3 strength = min(abs(res - vec3(16.0, 128.0, 128.0) / 255.0), vec3(u_grain));
    return strength * (rand3(vec3(p, fastSeed())) - 0.5);
}
`;
    const FS_FAST = YCC + FAST + FINISH + `
uniform float u_split;
void main() {
    vec2 p = vec2(floor(gl_FragCoord.x), u_texSize.y - 1.0 - floor(gl_FragCoord.y));
    vec2 pos = (p + 0.5) / u_texSize;
    vec3 rgb = TEX(u_src, pos).rgb;
    if (p.x >= u_split * u_texSize.x) {
        vec3 ycc = fastYcc(rgb);
        vec3 res = fastDeband(p, pos, ycc, ycc);
        if (u_grain > 0.0)
            res += fastGrain(p, res);
        rgb += dycc2rgb(res - rgb2ycc(rgb));
    }
    FRAG = finish(rgb);
}`;

    // Fastest mode: the browser goes on showing the video itself, and a small
    // transparent canvas over it holds only the change Fast's debanding makes,
    // worked out for blocks of the frame (2x2 pixels at 1080p). So nothing is
    // drawn at the video's resolution, and as the video doesn't wait for the
    // canvas, that needn't keep up with it (see OVERLAY_INTERVAL).
    //
    // The browser composites the canvas as c + (1 - a) * video in 8 bits, so
    // the change is dithered to whole code values here, D, and made from the
    // smallest alpha that can: a = m / 255 takes round(m * video) codes away
    // and c puts back all but D of them. No change is fully transparent. For
    // darkening, m * video is kept just over half a code, which comes out the
    // same where the compositor rounds down instead, as Firefox's software one
    // does.
    //
    // Brightening needs no alpha if c may exceed it (u_add). Firefox adds such
    // a c as it is, except on macOS. There, as in Chromium, it is dropped when
    // the canvas is converted to the display's color profile, so alpha covers
    // c. That isn't done everywhere, as a compositor that rounds down would
    // then lose the brightening of shadows.
    //
    // The canvas can show a few frames longer than the video frame it was made
    // for, so what it does to a different one has to stay hard to see. m is
    // at most 8 for brightening, 3% of the brightness, and 32 for darkening,
    // 13%, which only shadows come near: it takes one code value away down to
    // code 5 and two down to 13, where 8 would stop at 17 and 49. A channel
    // too dark to lose any is left out, or it would raise m for nothing.
    //
    // Darkening near black would take more, and so would brightening near
    // white without u_add, so the change is shifted by half a code value
    // there, up in the shadows and down in the highlights, away from the side
    // that can't be reached. Pure black and white stay as they are.
    const FS_FASTEST = YCC + FAST + `
uniform sampler2D u_block; // the frame, filtered so the middle of a block is its average
uniform vec2 u_size;
uniform bool u_dither, u_add;
uniform float u_split;
void main() {
    vec2 p = vec2(floor(gl_FragCoord.x), u_size.y - 1.0 - floor(gl_FragCoord.y));
    vec4 o = vec4(0.0);
    if (p.x >= u_split * u_size.x) {
        vec2 pos = (p + 0.5) / u_size;
        vec3 rgb = TEX(u_block, pos).rgb;
        // A block's average is only a luma code of the video where it is flat.
        // Elsewhere, where it isn't debanded, snapping would make it wrong.
        vec3 orig = rgb2ycc(rgb);
        vec3 res = fastDeband(p, pos, fastYcc(rgb), orig);
        if (u_grain > 0.0)
            res += fastGrain(p, res);
        vec3 code = rgb * 255.0;
        vec3 D = dycc2rgb(res - orig) * 255.0;
        if (u_dither) {
            // The pattern moves with each frame: these are blocks, not pixels
            vec2 q = gl_FragCoord.xy + 5.588238 * mod(u_frame, 64.0);
            D += min(code, 0.5) * clamp(2.0 - code / 8.0, 0.0, 1.0)
               + fract(52.9829189 * fract(dot(q, vec2(0.06711056, 0.00583715))));
            if (!u_add)
                D -= min(255.0 - code, 0.5) * clamp(2.0 - (255.0 - code) / 24.0, 0.0, 1.0);
        } else {
            D += 0.5;
        }
        D = floor(D);
        vec3 need = max(-D - 0.48, 0.0) * step(0.5, 32.0 * rgb) / max(rgb, 0.002);
        if (!u_add)
            need = max(need, min(max(D, 0.0) / max(1.0 - rgb, 0.002), 8.0));
        float m = min(ceil(max(need.r, max(need.g, need.b))), 32.0);
        o = vec4(clamp(D + floor(m * rgb + 0.5), 0.0, u_add ? 255.0 : m), m) / 255.0;
    }
    FRAG = o;
}`;

    // ------------------------------------------------------------------
    // Chroma from Luma (CfL) prediction, ported from CfL_Prediction.glsl and
    // CfL_Prediction_Lite.glsl of
    // https://github.com/Artoriuz/glsl-chroma-from-luma-prediction in their
    // default configuration, under this notice:
    //
    // MIT License
    //
    // Copyright (c) 2023 João Chrisóstomo
    //
    // Permission is hereby granted, free of charge, to any person obtaining a copy
    // of this software and associated documentation files (the "Software"), to deal
    // in the Software without restriction, including without limitation the rights
    // to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    // copies of the Software, and to permit persons to whom the Software is
    // furnished to do so, subject to the following conditions:
    //
    // The above copyright notice and this permission notice shall be included in all
    // copies or substantial portions of the Software.
    //
    // THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    // IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    // FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    // AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    // LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    // OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    // SOFTWARE.
    //
    // Least squares fits of chroma to luma over the chroma pixels around a
    // pixel predict its chroma from its own luma, and the prediction is mixed
    // into a spatial interpolation by how well luma and chroma correlate
    // there. mpv runs it on the debanded planes; here it runs on the planes
    // before debanding and the final pass adds the deband change on top, so
    // luma needn't be debanded into a plane of its own first.
    // ------------------------------------------------------------------

    // CfL on the 4:2:0 planes: luma u_yl and chroma u_cl, both at chroma
    // resolution u_csize (declared by the including shader). cfl(p, y) is the
    // chroma at the full resolution pixel p, whose luma is y. Written without
    // arrays, which GLSL ES 1.00 can only index by loop counters.
    const CFL = `
uniform sampler2D u_yl, u_cl;

vec2 lowUv(vec2 t) {
    return (clamp(t, vec2(0.0), u_csize - 1.0) + 0.5) / u_csize;
}

// Sums for a least squares fit of chroma to luma over n samples, each
// taken relative to a reference sample to keep float precision
struct Fit { float n, y, yy; vec2 c, cc, yc; };

Fit fitAdd(Fit a, Fit b) {
    return Fit(a.n + b.n, a.y + b.y, a.yy + b.yy, a.c + b.c, a.cc + b.cc, a.yc + b.yc);
}

// Chroma the fit predicts for luma y; (y0, c0) is the reference sample
vec2 fitPredict(Fit f, float y, float y0, vec2 c0) {
    float yvar = max(f.yy - f.y * f.y / f.n, 0.0);
    vec2 alpha = (f.yc - f.y * f.c / f.n) / max(yvar, 1e-6);
    return clamp(c0 + f.c / f.n + alpha * (y - y0 - f.y / f.n), 0.0, 1.0);
}

// Correlation of luma and chroma over the fit's samples
vec2 fitCorr(Fit f) {
    float yvar = max(f.yy - f.y * f.y / f.n, 0.0);
    vec2 cvar = max(f.cc - f.c * f.c / f.n, 0.0);
    return clamp(abs(f.yc - f.y * f.c / f.n) / max(sqrt(yvar * cvar), 1e-6), 0.0, 1.0);
}

// Weight in the spatial interpolation of a chroma pixel v chroma pixels away
float cflWeight(vec2 v) {
#ifdef CFL_LITE
    float d2 = min(dot(v, v), 4.0);
    float d4 = d2 * d2;
    return (d4 - 8.0 * d2 + 16.0) * (d4 - 5.0 * d2 + 4.0);
#else
    float d = min(length(v), 2.0);
    float d2 = d * d;
    float d3 = d2 * d;
    return d < 1.0 ? 1.25 * d3 - 2.25 * d2 + 1.0 : -0.75 * d3 + 3.75 * d2 - 6.0 * d + 3.0;
#endif
}

vec2 cfl(vec2 p, float y) {
    // The chroma pixel up-left of p, and p's position from it
    vec2 pp = (p + 0.5) * 0.5 - 0.5;
    vec2 fp = floor(pp);
    pp -= fp;

    // Over the 4x4 chroma pixels around p: the spatial interpolation, the
    // chroma range of the inner 2x2 to limit its ringing, the luma range,
    // and fits over the inner 2x2 (fi), above and below it (fv) and either
    // side of it (fh). The corners only count in the full variant's
    // interpolation.
    float y0 = loadPlane(u_yl, lowUv(fp)).x;
    vec2 c0 = loadPlane(u_cl, lowUv(fp));
    float ymin = y0, ymax = y0, wt = 0.0;
    vec2 cmin = c0, cmax = c0, ct = vec2(0.0);
    Fit fi = Fit(0.0, 0.0, 0.0, vec2(0.0), vec2(0.0), vec2(0.0));
    Fit fv = fi, fh = fi;
    for (int j = -1; j <= 2; j++) {
        for (int i = -1; i <= 2; i++) {
            bool inx = i == 0 || i == 1, iny = j == 0 || j == 1;
            bool corner = !inx && !iny;
#ifdef CFL_LITE
            if (corner)
                continue;
#endif
            vec2 o = vec2(float(i), float(j));
            vec2 uv = lowUv(fp + o);
            vec2 c = loadPlane(u_cl, uv);
            float w = cflWeight(o - pp);
            wt += w;
            ct += w * c;
            if (corner)
                continue;
            float yl = loadPlane(u_yl, uv).x;
            ymin = min(ymin, yl);
            ymax = max(ymax, yl);
            float dy = yl - y0;
            vec2 dc = c - c0;
            Fit s = Fit(1.0, dy, dy * dy, dc, dc * dc, dy * dc);
            if (inx && iny) {
                cmin = min(cmin, c);
                cmax = max(cmax, c);
                fi = fitAdd(fi, s);
            } else if (inx) {
                fv = fitAdd(fv, s);
            } else {
                fh = fitAdd(fh, s);
            }
        }
    }
    vec2 spatial = ct / wt;
    spatial = clamp(mix(spatial, clamp(spatial, cmin, cmax), 0.8), 0.0, 1.0);

    // Mix in the prediction by the correlation over all 12, less where y is
    // far outside their luma range
    Fit f12 = fitAdd(fitAdd(fi, fv), fh);
    vec2 corr = fitCorr(f12);
    corr *= corr;
    float extrapolation = max(max(y - ymax, ymin - y), 0.0) / max(ymax - ymin, 1e-6);
    vec2 mixCoeff = 0.8 * corr * corr * clamp((8.0 - extrapolation) / 4.0, 0.0, 1.0);
#ifdef CFL_LITE
    vec2 pred = fitPredict(f12, y, y0, c0);
#else
    vec2 pred8 = mix(fitPredict(fitAdd(fi, fv), y, y0, c0), fitPredict(fitAdd(fi, fh), y, y0, c0), 0.5);
    vec2 pred = mix(fitPredict(f12, y, y0, c0), pred8, 0.5);
#endif
    return clamp(mix(spatial, pred, mixCoeff), 0.0, 1.0);
}
`;

    // The full CfL's prediction at each full resolution pixel. It gets a pass
    // of its own because its last step (UPSCALE_CFL) needs the neighbors'.
    const FS_CFL = YCC + `
uniform sampler2D u_src;
uniform vec2 u_size, u_csize;
` + CFL + `
void main() {
    vec2 p = floor(gl_FragCoord.xy);
    FRAG = storePlane(cfl(p, rgb2ycc(TEX(u_src, (p + 0.5) / u_size).rgb).x));
}`;

    // Chroma upscaling in the final pass (see fsFinal): upscaleChroma(p, uv, y)
    // is the chroma at plane pixel p, at texture coordinate uv, with luma y.
    // The full CfL's last step: a 3x3 joint bilateral filter over its
    // prediction u_pred, weighted by distance and luma difference with the
    // default distance_coeff (2) and intensity_coeff (128). u_tex is the
    // deband code's luma plane.
    const UPSCALE_CFL = `
uniform sampler2D u_pred;
#define UPSCALE_CHROMA
vec2 upscaleChroma(vec2 p, vec2 uv, float y) {
    vec2 d = 1.0 / u_size;
    float y0 = loadPlane(u_tex, uv).x;
    float wt = 0.0;
    vec2 ct = vec2(0.0);
    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 o = vec2(float(i), float(j));
            float dy = y0 - loadPlane(u_tex, uv + o * d).x;
            float w = max(100.0 * exp(-2.0 * dot(o, o) - 128.0 * dy * dy), 1e-32);
            wt += w;
            ct += w * loadPlane(u_pred, uv + o * d);
        }
    }
    return clamp(ct / wt, 0.0, 1.0);
}`;
    // CfL Lite has no such step, so it runs in the final pass
    const UPSCALE_CFL_LITE = '#define CFL_LITE\n' + CFL + `
#define UPSCALE_CHROMA
vec2 upscaleChroma(vec2 p, vec2 uv, float y) { return cfl(p, y); }`;

    // Fragment shader of each program. They are compiled on first use, so a
    // weak GPU only compiles the mode it runs.
    const PROGRAMS = {
        prepY: FS_PREP_Y,
        prepC: FS_PREP_C,
        prepYL: FS_PREP_YL,
        cfl: FS_CFL,
        nextC: fsChroma(debandNext(2)),
        nextFinal: fsFinal(debandNext(1), 'deband(p)', ''),
        nextFinalCfl: fsFinal(debandNext(1), 'deband(p)', UPSCALE_CFL),
        nextFinalCflLite: fsFinal(debandNext(1), 'deband(p)', UPSCALE_CFL_LITE),
        legacyC: fsChroma(DEBAND_LEGACY),
        legacyFinal: fsFinal(DEBAND_LEGACY, 'deband(p).x', ''),
        legacyFinalCfl: fsFinal(DEBAND_LEGACY, 'deband(p).x', UPSCALE_CFL),
        legacyFinalCflLite: fsFinal(DEBAND_LEGACY, 'deband(p).x', UPSCALE_CFL_LITE),
        fast: FS_FAST,
        fastest: FS_FASTEST,
    };
    // Final pass program suffix per chroma upscaling
    const FINAL_CHROMA = { browser: '', cfl: 'Cfl', 'cfl-lite': 'CflLite' };
    // Renderer description suffix per chroma upscaling
    const CHROMA_DESCRIPTION = { browser: '', cfl: ', CfL chroma', 'cfl-lite': ', CfL Lite chroma' };

    // ------------------------------------------------------------------
    // WGSL shaders (WebGPU)
    //
    // Ports of the shaders above. WebGPU always has float render targets and
    // integers, so there is no PACKED or float PRNG variant, and its
    // framebuffer origin is top left like the video's, so nothing is flipped.
    // Passes read the video through srcPixel() and srcLinear(): from an
    // external texture (the browser's frame, imported without a copy), or
    // from a copy where the browser can't import video.
    // ------------------------------------------------------------------

    // The uniforms every pass gets, as [name, components, type], in WGSL
    // layout order (the vec2s first, so nothing is padded)
    const WGSL_PARAMS = [
        ['k', 2], ['srcSize', 2], ['texSize', 2], ['size', 2], ['csize', 2], ['neutral', 2],
        ['frame', 1], ['iter', 1, 'i32'], ['radius', 1], ['threshold', 1], ['grain', 1],
        ['random', 1], ['range', 1], ['gain', 1], ['split', 1],
        ['snap', 1, 'u32'], ['luma', 1, 'u32'], ['dither', 1, 'u32'],
    ];
    // Rounded up to the struct's alignment, that of a vec2
    const PARAMS_SIZE = Math.ceil(WGSL_PARAMS.reduce((n, [, c]) => n + 4 * c, 0) / 8) * 8;
    const PARAMS_STRIDE = 256; // the largest minUniformBufferOffsetAlignment

    const WGSL_COMMON = `
struct Params {
${WGSL_PARAMS.map(([name, c, type]) => `    ${name}: ${c > 1 ? 'vec2f' : type || 'f32'},`).join('\n')}
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var s_near: sampler;
@group(0) @binding(2) var s_lin: sampler;

// One triangle covering the viewport
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    return vec4f(vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}

// A plane has up to two components (Y, or Cb and Cr)
fn plane(t: texture_2d<f32>, uv: vec2f) -> vec2f {
    return textureSampleLevel(t, s_near, uv, 0.0).rg;
}
fn planeLinear(t: texture_2d<f32>, uv: vec2f) -> vec2f {
    return textureSampleLevel(t, s_lin, uv, 0.0).rg;
}

// As in YCC
fn rgb2ycc(c: vec3f) -> vec3f {
    let kr = P.k.x;
    let kb = P.k.y;
    let kg = 1.0 - kr - kb;
    let y = kr * c.r + kg * c.g + kb * c.b;
    return vec3f(16.0  + 219.0 * y,
                 128.0 + 224.0 * (c.b - y) / (2.0 - 2.0 * kb),
                 128.0 + 224.0 * (c.r - y) / (2.0 - 2.0 * kr)) / 255.0;
}
fn dycc2rgb(d: vec3f) -> vec3f {
    let kr = P.k.x;
    let kb = P.k.y;
    let kg = 1.0 - kr - kb;
    let y  = d.x * 255.0 / 219.0;
    let cb = d.y * 255.0 / 224.0;
    let cr = d.z * 255.0 / 224.0;
    let r = y + (2.0 - 2.0 * kr) * cr;
    let b = y + (2.0 - 2.0 * kb) * cb;
    return vec3f(r, (y - kr * r - kb * b) / kg, b);
}
fn snapLuma(y: f32) -> f32 { return floor(y * 255.0 + 0.5) / 255.0; }

// The canvas pixel at fc: dithered to 8 bits if asked, clamped, opaque
fn finish(fc: vec2f, rgb: vec3f) -> vec4f {
    var c = rgb;
    if (P.dither != 0u) {
        let n = fract(52.9829189 * fract(dot(fc, vec2f(0.06711056, 0.00583715))));
        c = floor(c * 255.0 + n) / 255.0;
    }
    return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

    // The video as an external texture. The browser may hand it over as the
    // decoder's YCbCr planes, which are converted per sample, so a pixel is
    // read bilinearly at its center: that is exact for luma (and for RGB)
    // and upscales chroma the way the browser does for display. Nearest
    // sampling would upscale chroma blockily.
    const WGSL_SRC_EXTERNAL = `
@group(0) @binding(3) var u_src: texture_external;
fn srcPixel(uv: vec2f) -> vec3f {
    let size = vec2f(textureDimensions(u_src));
    return textureSampleBaseClampToEdge(u_src, s_lin, (floor(uv * size) + 0.5) / size).rgb;
}
fn srcLinear(uv: vec2f) -> vec3f {
    return textureSampleBaseClampToEdge(u_src, s_lin, uv).rgb;
}`;
    // The video copied into an RGBA texture
    const WGSL_SRC_COPY = `
@group(0) @binding(3) var u_src: texture_2d<f32>;
fn srcPixel(uv: vec2f) -> vec3f {
    return textureSampleLevel(u_src, s_near, uv, 0.0).rgb;
}
fn srcLinear(uv: vec2f) -> vec3f {
    return textureSampleLevel(u_src, s_lin, uv, 0.0).rgb;
}`;

    // As FS_PREP_Y, FS_PREP_C and FS_PREP_YL
    const WGSL_PREP_Y = `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    var y = rgb2ycc(srcPixel(fc.xy / P.srcSize)).x;
    if (P.snap != 0u) {
        y = snapLuma(y);
    }
    return vec4f(y, 0.0, 0.0, 1.0);
}`;
    const WGSL_PREP_C = `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    let mid = floor(fc.xy) * 2.0 + 1.0;
    let c = rgb2ycc(srcLinear(mid / P.srcSize));
    if (P.luma != 0u) {
        return vec4f(c.x, 0.0, 0.0, 1.0);
    }
    return vec4f(c.yz, 0.0, 1.0);
}`;
    const WGSL_PREP_YL = `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    let mid = floor(fc.xy) * 2.0 + 1.0;
    let rgb = srcLinear((mid + vec2f(-0.65625, -0.65625)) / P.srcSize)
            + srcLinear((mid + vec2f( 0.65625, -0.65625)) / P.srcSize)
            + srcLinear((mid + vec2f(-0.65625,  0.65625)) / P.srcSize)
            + srcLinear((mid + vec2f( 0.65625,  0.65625)) / P.srcSize);
    return vec4f(rgb2ycc(0.25 * rgb).x, 0.0, 0.0, 1.0);
}`;

    // pcg3d as in PRNG
    const WGSL_PRNG = `
var<private> state: vec3u;
fn prng() -> vec3f {
    var s = 1664525u * state + vec3u(1013904223u);
    s.x += s.y * s.z;
    s.y += s.z * s.x;
    s.z += s.x * s.y;
    s ^= s >> vec3u(16u);
    s.x += s.y * s.z;
    s.y += s.z * s.x;
    s.z += s.x * s.y;
    state = s;
    return vec3f(s >> vec3u(8u)) * (1.0 / 16777216.0);
}`;

    // pl_shader_deband() as in debandNext, always on two components: luma
    // only uses the first, which comes out the same
    const WGSL_DEBAND_NEXT = WGSL_PRNG + `
@group(0) @binding(4) var u_tex: texture_2d<f32>;
fn deband(px: vec2f) -> vec2f {
    let pt = 1.0 / P.texSize;
    let pos = (px + 0.5) * pt;
    state = vec3u(vec2u(px), u32(P.frame));
    let orig = plane(u_tex, pos);
    var res = orig;

    // For each iteration, compute the average at a given distance and
    // pick it instead of the color if the difference is below the threshold.
    for (var i = 1; i <= P.iter; i++) {
        var d = prng().xy * vec2f(f32(i) * P.radius, 6.283185);
        d = d.x * vec2f(cos(d.y), sin(d.y));
        let avg = 0.25 * (plane(u_tex, pos + pt * vec2f( d.x,  d.y)) +
                          plane(u_tex, pos + pt * vec2f(-d.x,  d.y)) +
                          plane(u_tex, pos + pt * vec2f(-d.x, -d.y)) +
                          plane(u_tex, pos + pt * vec2f( d.x, -d.y)));
        res = select(avg, res, abs(res - avg) > vec2f(P.threshold / f32(i)));
    }

    // Add some random noise to smooth out residual differences, avoiding
    // grain near true black
    if (P.grain > 0.0) {
        let strength = min(abs(res - P.neutral), vec2f(P.grain));
        res += strength * (prng().xy - 0.5);
    }
    return res - orig;
}`;

    // pass_sample_deband() as in DEBAND_LEGACY
    const WGSL_DEBAND_LEGACY = `
@group(0) @binding(4) var u_tex: texture_2d<f32>;
fn mod289(x: f32) -> f32 { return x - floor(x * (1.0 / 289.0)) * 289.0; }
fn permute(x: f32) -> f32 { return mod289(mod289(34.0 * x + 1.0) * (fract(x) + 1.0)); }
fn rand(x: f32) -> f32 { return fract(x * (1.0 / 41.0)); }

// Stochastic approximation of the avg color around a pixel
fn average(pos: vec2f, pt: vec2f, range: f32, h: ptr<function, f32>) -> vec2f {
    let dist = rand(*h) * range;     *h = permute(*h);
    let dir  = rand(*h) * 6.2831853; *h = permute(*h);
    let off = dist * vec2f(cos(dir), sin(dir));
    let ref0 = planeLinear(u_tex, pos + pt * vec2f( off.x,  off.y));
    let ref1 = planeLinear(u_tex, pos + pt * vec2f(-off.y,  off.x));
    let ref2 = planeLinear(u_tex, pos + pt * vec2f(-off.x, -off.y));
    let ref3 = planeLinear(u_tex, pos + pt * vec2f( off.y, -off.x));
    return (ref0 + ref1 + ref2 + ref3) * 0.25;
}

fn deband(px: vec2f) -> vec2f {
    let pt = 1.0 / P.texSize;
    let pos = (px + 0.5) * pt;
    let m = vec3f(pos, P.random) + vec3f(1.0);
    var h = permute(permute(permute(m.x) + m.y) + m.z);

    let orig = planeLinear(u_tex, pos);
    var color = orig;
    for (var i = 1; i <= P.iter; i++) {
        let avg = average(pos, pt, f32(i) * P.range, &h);
        let diff = abs(color - avg);
        color = select(avg, color, diff > vec2f(P.threshold / (f32(i) * 16384.0)));
    }

    let noise = vec2f(rand(h), rand(permute(h)));
    color += P.gain * (noise - vec2f(0.5));
    return color - orig;
}`;

    // As fsChroma
    const wgslChroma = (deband) => deband + `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    return vec4f(deband(floor(fc.xy)), 0.0, 1.0);
}`;

    // As fsFinal; upscale defines UPSCALE_CHROMA and upscaleChroma()
    const wgslFinal = (deband, upscale) => deband + upscale + `
@group(0) @binding(5) var u_c: texture_2d<f32>;
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    let p = floor(fc.xy);
    let uv = (p + 0.5) / P.size;
    var rgb = srcPixel(uv);
    if (p.x >= P.split * P.size.x) {
        var dc = planeLinear(u_c, (p + 0.5) / (2.0 * P.csize));
        var dy = deband(p).x;
        let ycc = rgb2ycc(rgb);
        if (P.snap != 0u) {
            dy += snapLuma(ycc.x) - ycc.x;
        }
        if (UPSCALE_CHROMA) {
            // The change from the browser's upscaled chroma is a chroma change too
            dc += upscaleChroma(p, uv, ycc.x) - ycc.yz;
        }
        rgb += dycc2rgb(vec3f(dy, dc));
    }
    return finish(fc.xy, rgb);
}`;

    // As FAST
    const WGSL_FAST_COMMON = `
fn rand3(q: vec3f) -> vec3f {
    var p = fract(q * vec3f(0.1347, 0.1593, 0.1771) + q.yzx * vec3f(0.0719, 0.0547, 0.0613));
    p += dot(p, p.zxy + 19.19);
    return fract((p + p.yzx) * p.zxy * 3.71);
}

fn fastSeed() -> f32 { return (P.frame % 256.0) * 17.0; }

fn fastYcc(rgb: vec3f) -> vec3f {
    var ycc = rgb2ycc(rgb);
    if (P.snap != 0u) {
        ycc.x = snapLuma(ycc.x);
    }
    return ycc;
}

fn fastDeband(p: vec2f, pos: vec2f, orig: vec3f) -> vec3f {
    let pt = 1.0 / P.texSize;
    var res = orig;
    for (var i = 1; i <= P.iter; i++) {
        var d = rand3(vec3f(p, fastSeed() + f32(i))).xy * vec2f(f32(i) * P.radius, 6.283185);
        d = d.x * vec2f(cos(d.y), sin(d.y)) * pt;
        let avg = 0.25 * (fastYcc(srcPixel(pos + d)) +
                          fastYcc(srcPixel(pos + vec2f(-d.x, d.y))) +
                          fastYcc(srcPixel(pos - d)) +
                          fastYcc(srcPixel(pos + vec2f(d.x, -d.y))));
        res = select(avg, res, abs(res - avg) > vec3f(P.threshold / f32(i)));
    }
    return res;
}

fn fastGrain(p: vec2f, res: vec3f) -> vec3f {
    let strength = min(abs(res - vec3f(16.0, 128.0, 128.0) / 255.0), vec3f(P.grain));
    return strength * (rand3(vec3f(p, fastSeed())) - 0.5);
}
`;

    // As FS_FAST
    const WGSL_FAST = WGSL_FAST_COMMON + `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    let p = floor(fc.xy);
    let pos = (p + 0.5) / P.texSize;
    var rgb = srcPixel(pos);
    if (p.x >= P.split * P.texSize.x) {
        var res = fastDeband(p, pos, fastYcc(rgb));
        if (P.grain > 0.0) {
            res += fastGrain(p, res);
        }
        rgb += dycc2rgb(res - rgb2ycc(rgb));
    }
    return finish(fc.xy, rgb);
}`;

    // CFL ported to WGSL (same notice), the lite variant if lite
    const wgslCfl = (lite) => `
const CFL_LITE = ${lite};
@group(0) @binding(6) var u_yl: texture_2d<f32>;
@group(0) @binding(7) var u_cl: texture_2d<f32>;

fn lowUv(t: vec2f) -> vec2f {
    return (clamp(t, vec2f(0.0), P.csize - 1.0) + 0.5) / P.csize;
}

struct Fit { n: f32, y: f32, yy: f32, c: vec2f, cc: vec2f, yc: vec2f }

fn fitAdd(a: Fit, b: Fit) -> Fit {
    return Fit(a.n + b.n, a.y + b.y, a.yy + b.yy, a.c + b.c, a.cc + b.cc, a.yc + b.yc);
}

fn fitPredict(f: Fit, y: f32, y0: f32, c0: vec2f) -> vec2f {
    let yvar = max(f.yy - f.y * f.y / f.n, 0.0);
    let alpha = (f.yc - f.y * f.c / f.n) / max(yvar, 1e-6);
    return clamp(c0 + f.c / f.n + alpha * (y - y0 - f.y / f.n), vec2f(0.0), vec2f(1.0));
}

fn fitCorr(f: Fit) -> vec2f {
    let yvar = max(f.yy - f.y * f.y / f.n, 0.0);
    let cvar = max(f.cc - f.c * f.c / f.n, vec2f(0.0));
    return clamp(abs(f.yc - f.y * f.c / f.n) / max(sqrt(yvar * cvar), vec2f(1e-6)), vec2f(0.0), vec2f(1.0));
}

fn cflWeight(v: vec2f) -> f32 {
    if (CFL_LITE) {
        let d2 = min(dot(v, v), 4.0);
        let d4 = d2 * d2;
        return (d4 - 8.0 * d2 + 16.0) * (d4 - 5.0 * d2 + 4.0);
    }
    let d = min(length(v), 2.0);
    let d2 = d * d;
    let d3 = d2 * d;
    return select(-0.75 * d3 + 3.75 * d2 - 6.0 * d + 3.0, 1.25 * d3 - 2.25 * d2 + 1.0, d < 1.0);
}

fn cfl(p: vec2f, y: f32) -> vec2f {
    var pp = (p + 0.5) * 0.5 - 0.5;
    let fp = floor(pp);
    pp -= fp;

    let y0 = plane(u_yl, lowUv(fp)).x;
    let c0 = plane(u_cl, lowUv(fp));
    var ymin = y0;
    var ymax = y0;
    var wt = 0.0;
    var cmin = c0;
    var cmax = c0;
    var ct = vec2f(0.0);
    var fi = Fit();
    var fv = Fit();
    var fh = Fit();
    for (var j = -1; j <= 2; j++) {
        for (var i = -1; i <= 2; i++) {
            let inx = i == 0 || i == 1;
            let iny = j == 0 || j == 1;
            let corner = !inx && !iny;
            if (CFL_LITE && corner) {
                continue;
            }
            let o = vec2f(f32(i), f32(j));
            let uv = lowUv(fp + o);
            let c = plane(u_cl, uv);
            let w = cflWeight(o - pp);
            wt += w;
            ct += w * c;
            if (corner) {
                continue;
            }
            let yl = plane(u_yl, uv).x;
            ymin = min(ymin, yl);
            ymax = max(ymax, yl);
            let dy = yl - y0;
            let dc = c - c0;
            let s = Fit(1.0, dy, dy * dy, dc, dc * dc, dy * dc);
            if (inx && iny) {
                cmin = min(cmin, c);
                cmax = max(cmax, c);
                fi = fitAdd(fi, s);
            } else if (inx) {
                fv = fitAdd(fv, s);
            } else {
                fh = fitAdd(fh, s);
            }
        }
    }
    var spatial = ct / wt;
    spatial = clamp(mix(spatial, clamp(spatial, cmin, cmax), vec2f(0.8)), vec2f(0.0), vec2f(1.0));

    let f12 = fitAdd(fitAdd(fi, fv), fh);
    var corr = fitCorr(f12);
    corr *= corr;
    let extrapolation = max(max(y - ymax, ymin - y), 0.0) / max(ymax - ymin, 1e-6);
    let mixCoeff = 0.8 * corr * corr * clamp((8.0 - extrapolation) / 4.0, 0.0, 1.0);
    var pred = fitPredict(f12, y, y0, c0);
    if (!CFL_LITE) {
        let pred8 = mix(fitPredict(fitAdd(fi, fv), y, y0, c0), fitPredict(fitAdd(fi, fh), y, y0, c0), vec2f(0.5));
        pred = mix(pred, pred8, vec2f(0.5));
    }
    return clamp(mix(spatial, pred, mixCoeff), vec2f(0.0), vec2f(1.0));
}
`;

    // As FS_CFL
    const WGSL_CFL_PASS = `
@fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
    let p = floor(fc.xy);
    return vec4f(cfl(p, rgb2ycc(srcPixel((p + 0.5) / P.size)).x), 0.0, 1.0);
}`;

    // As UPSCALE_CFL and UPSCALE_CFL_LITE, and the browser's upscaling
    const WGSL_UPSCALE_NONE = `
const UPSCALE_CHROMA = false;
fn upscaleChroma(p: vec2f, uv: vec2f, y: f32) -> vec2f { return vec2f(0.0); }`;
    const WGSL_UPSCALE_CFL = `
@group(0) @binding(8) var u_pred: texture_2d<f32>;
const UPSCALE_CHROMA = true;
fn upscaleChroma(p: vec2f, uv: vec2f, y: f32) -> vec2f {
    let d = 1.0 / P.size;
    let y0 = plane(u_tex, uv).x;
    var wt = 0.0;
    var ct = vec2f(0.0);
    for (var j = -1; j <= 1; j++) {
        for (var i = -1; i <= 1; i++) {
            let o = vec2f(f32(i), f32(j));
            let dy = y0 - plane(u_tex, uv + o * d).x;
            let w = max(100.0 * exp(-2.0 * dot(o, o) - 128.0 * dy * dy), 1e-32);
            wt += w;
            ct += w * plane(u_pred, uv + o * d);
        }
    }
    return clamp(ct / wt, vec2f(0.0), vec2f(1.0));
}`;
    const WGSL_UPSCALE_CFL_LITE = wgslCfl(true) + `
const UPSCALE_CHROMA = true;
fn upscaleChroma(p: vec2f, uv: vec2f, y: f32) -> vec2f { return cfl(p, y); }`;

    // The fragment shader of each program, by the names of PROGRAMS
    const WGSL_PROGRAMS = {
        prepY: WGSL_PREP_Y,
        prepC: WGSL_PREP_C,
        prepYL: WGSL_PREP_YL,
        cfl: wgslCfl(false) + WGSL_CFL_PASS,
        nextC: wgslChroma(WGSL_DEBAND_NEXT),
        nextFinal: wgslFinal(WGSL_DEBAND_NEXT, WGSL_UPSCALE_NONE),
        nextFinalCfl: wgslFinal(WGSL_DEBAND_NEXT, WGSL_UPSCALE_CFL),
        nextFinalCflLite: wgslFinal(WGSL_DEBAND_NEXT, WGSL_UPSCALE_CFL_LITE),
        legacyC: wgslChroma(WGSL_DEBAND_LEGACY),
        legacyFinal: wgslFinal(WGSL_DEBAND_LEGACY, WGSL_UPSCALE_NONE),
        legacyFinalCfl: wgslFinal(WGSL_DEBAND_LEGACY, WGSL_UPSCALE_CFL),
        legacyFinalCflLite: wgslFinal(WGSL_DEBAND_LEGACY, WGSL_UPSCALE_CFL_LITE),
        fast: WGSL_FAST,
    };

    // ------------------------------------------------------------------
    // WebGL programs
    //
    // Compiling takes up to a quarter of a second for CfL's the first time.
    // Browsers with KHR_parallel_shader_compile do it in the background and
    // say when it is done, as long as nothing else is asked about a program
    // before: that freezes the page until it is. Without the extension even
    // asking whether it is done would, so there they count as done.
    // ------------------------------------------------------------------

    // Starts compiling a program, with its attribute a_pos at 0
    function startProgram(gl, vs, fs) {
        const parallel = gl.getExtension('KHR_parallel_shader_compile');
        const prog = gl.createProgram();
        const shaders = [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].map(([type, source]) => {
            const sh = gl.createShader(type);
            gl.shaderSource(sh, source);
            gl.compileShader(sh);
            gl.attachShader(prog, sh);
            return sh;
        });
        gl.bindAttribLocation(prog, 0, 'a_pos');
        gl.linkProgram(prog);
        return { prog, shaders, parallel, loc: null };
    }

    function programDone(gl, p) {
        return !!p.loc || !p.parallel || gl.getProgramParameter(p.prog, p.parallel.COMPLETION_STATUS_KHR);
    }

    // Checks a program the first time and looks up its uniforms, as p.loc
    function finishProgram(gl, p) {
        if (p.loc)
            return p;
        if (!gl.getProgramParameter(p.prog, gl.LINK_STATUS)) {
            const failed = p.shaders.find((sh) => !gl.getShaderParameter(sh, gl.COMPILE_STATUS));
            throw new Error(failed ? 'Shader compile failed: ' + gl.getShaderInfoLog(failed)
                : 'Program link failed: ' + gl.getProgramInfoLog(p.prog));
        }
        p.loc = {};
        const n = gl.getProgramParameter(p.prog, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) {
            const { name } = gl.getActiveUniform(p.prog, i);
            p.loc[name] = gl.getUniformLocation(p.prog, name);
        }
        return p;
    }

    // ------------------------------------------------------------------
    // WebGL renderer
    // ------------------------------------------------------------------

    class WebGLDebander {
        // backend: 'auto' | 'webgl2' | 'webgl1'
        constructor(canvas, backend) {
            this.canvas = canvas;
            this.frame = 0;
            this.w = 0;
            this.h = 0;
            this.fast = false;
            this.chroma = 'browser';
            this.textures = [];
            this.fbos = [];
            this.init(backend);
        }

        get attributes() {
            return {
                alpha: false, antialias: false, depth: false, stencil: false,
                premultipliedAlpha: false, preserveDrawingBuffer: false,
                powerPreference: 'high-performance',
            };
        }

        init(backend) {
            const attrs = this.attributes;
            let gl = backend !== 'webgl1' ? this.canvas.getContext('webgl2', attrs) : null;
            const webgl2 = !!gl;
            if (!gl && backend !== 'webgl2')
                gl = this.canvas.getContext('webgl', attrs);
            if (!gl)
                throw new Error(backend === 'webgl2' ? 'WebGL2 is not available'
                    : 'WebGL is not available (disabled by the browser, a security level or NoScript?)');
            if (!webgl2) {
                const hp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
                if (!hp || hp.precision < 23)
                    throw new Error('The GPU has no highp float in fragment shaders');
            }
            this.gl = gl;
            this.webgl2 = webgl2;
            // Fingerprinting protection (Tor/Mullvad) reports minimum limits,
            // e.g. 2048px textures
            this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
            if (webgl2) {
                this.packed = !gl.getExtension('EXT_color_buffer_float');
            } else {
                // WebGL1 can still render to half float textures through
                // extensions; fall back to packing planes into RGBA8 without them
                const half = gl.getExtension('OES_texture_half_float');
                this.halfType = half && half.HALF_FLOAT_OES;
                this.packed = !(half && gl.getExtension('OES_texture_half_float_linear') &&
                                gl.getExtension('EXT_color_buffer_half_float') && this.halfTargetsWork());
            }
            const caps = { webgl2, packed: this.packed, uintPrng: webgl2 };

            this.vs = webgl2 ? VS2 : VS1;
            this.fsHeader = fsHeader(caps);
            this.progs = {};

            if (!caps.uintPrng) {
                const lut = new Uint8Array(256 * 256);
                for (let b = 0; b < 256; b++)
                    for (let a = 0; a < 256; a++)
                        lut[b * 256 + a] = a ^ b;
                this.xorLut = gl.createTexture();
                gl.bindTexture(gl.TEXTURE_2D, this.xorLut);
                gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, 256, 256, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, lut);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            }

            // One triangle covering the viewport
            this.vbo = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        }

        // Frees the GPU memory now rather than whenever the canvas is collected
        destroy() {
            const lose = this.gl.getExtension('WEBGL_lose_context');
            if (lose)
                lose.loseContext();
        }

        get api() {
            return this.webgl2 ? 'WebGL2' : 'WebGL1';
        }

        get description() {
            return `${this.api}, ` +
                   `${this.fast ? 'single pass' : (this.packed ? 'packed 16-bit' : 'float') + ' planes'}, ` +
                   'RGBA8 upload' + CHROMA_DESCRIPTION[this.chroma];
        }

        // The programs renderFrame() uses with settings s
        programs(s) {
            if (s.algo === 'fast')
                return ['fast'];
            const algo = s.algo === 'gpu' ? 'legacy' : 'next';
            return ['prepY', 'prepC', ...(s.chroma === 'cfl' ? ['prepYL', 'cfl'] : []),
                    algo + 'C', algo + 'Final' + (FINAL_CHROMA[s.chroma] || '')];
        }

        // Whether those are compiled; starts compiling the ones that aren't
        compiled(s) {
            return this.programs(s).map((name) => this.started(name)).every((p) => programDone(this.gl, p));
        }

        started(name) {
            return this.progs[name] ||
                   (this.progs[name] = startProgram(this.gl, this.vs, this.fsHeader + PROGRAMS[name]));
        }

        prog(name) {
            return finishProgram(this.gl, this.started(name));
        }

        // Some drivers expose the extensions but can't render to the format
        halfTargetsWork() {
            const gl = this.gl;
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, this.halfType, null);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(tex);
            return ok;
        }

        // A texture without storage yet, left bound
        texture() {
            const gl = this.gl;
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            this.textures.push(tex);
            return tex;
        }

        // floatFormat is a WebGL2 sized format, half float RGBA on WebGL1
        target(w, h, floatFormat) {
            const gl = this.gl;
            const byte = this.packed;
            const tex = this.texture();
            if (this.webgl2)
                gl.texStorage2D(gl.TEXTURE_2D, 1, byte ? gl.RGBA8 : floatFormat, w, h);
            else
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, byte ? gl.UNSIGNED_BYTE : this.halfType, null);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
                throw new Error('Framebuffer incomplete');
            this.fbos.push(fbo);
            return { tex, fbo, w, h };
        }

        resize(w, h, s) {
            const gl = this.gl;
            const fast = s.algo === 'fast';
            // Snapped luma is exactly on the 8-bit grid, so an 8-bit plane
            // holds it losslessly with half the memory traffic. Not for the
            // legacy shader: it filters luma bilinearly, and 8-bit textures
            // aren't guaranteed to filter with more than 8 bits of precision.
            // Fast has no planes.
            const yFormat = fast ? null : s.snap && s.algo !== 'gpu' ? gl.R8 : gl.R16F;
            // CfL works on the planes, which Fast doesn't make
            const chroma = !fast && (s.chroma === 'cfl' || s.chroma === 'cfl-lite') ? s.chroma : 'browser';
            if (w === this.w && h === this.h && yFormat === this.yFormat &&
                chroma === this.chroma)
                return;
            for (const t of this.textures) gl.deleteTexture(t);
            for (const f of this.fbos) gl.deleteFramebuffer(f);
            this.textures = [];
            this.fbos = [];

            const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
            this.src = this.texture(); // upload() gives it its storage
            if (!fast) {
                this.yPrep = this.target(w, h, yFormat);
                this.cPrep = this.target(cw, ch, gl.RG16F);
                this.cDelta = this.target(cw, ch, gl.RG16F);
            }
            // CfL's luma at chroma resolution, and the full CfL's prediction
            // before its last step
            if (chroma !== 'browser')
                this.yLow = this.target(cw, ch, gl.R16F);
            if (chroma === 'cfl')
                this.cPred = this.target(w, h, gl.RG16F);

            this.canvas.width = w;
            this.canvas.height = h;
            this.w = w;
            this.h = h;
            this.yFormat = yFormat;
            this.fast = fast;
            this.chroma = chroma;
            this.checkUpload = true;
        }

        // With texImage2D into an unsized format on every frame, not
        // texSubImage2D into a texture allocated once: only then does Chromium
        // copy the video straight into the texture. With a sized format, a
        // given size or texSubImage2D it goes through copies in between, at
        // about twice the GPU time. 8 bits lose nothing: browsers convert the
        // frame to 8-bit RGB first, so a half float texture gets the same values.
        upload(video) {
            const gl = this.gl;
            gl.bindTexture(gl.TEXTURE_2D, this.src);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        }

        // inputs: [uniform name, texture, linear filtering]
        pass(p, out, inputs, setUniforms) {
            const gl = this.gl;
            gl.useProgram(p.prog);
            gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fbo : null);
            gl.viewport(0, 0, out ? out.w : this.w, out ? out.h : this.h);
            inputs.forEach(([name, tex, linear], unit) => {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, tex);
                const filter = linear ? gl.LINEAR : gl.NEAREST;
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
                gl.uniform1i(p.loc[name], unit);
            });
            if (setUniforms)
                setUniforms(p.loc);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }

        // Uploads the frame and binds the triangle
        begin(video) {
            const gl = this.gl;
            this.upload(video);
            if (this.checkUpload) {
                this.checkUpload = false;
                const err = gl.getError();
                if (err !== gl.NO_ERROR)
                    throw new Error('Video upload failed (GL error ' + err + ')');
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        }

        // While on, counts the frames drawn (timed) and those drawn while the
        // GPU was still busy with the one before (late). WebGL1 can't tell.
        set timing(on) {
            this.timed = this.late = 0;
            this.fencing = on && this.webgl2;
            if (!on && this.fence) {
                this.gl.deleteSync(this.fence);
                this.fence = null;
            }
        }
        timeFrame() {
            const gl = this.gl;
            if (this.fence) {
                this.timed++;
                if (gl.getSyncParameter(this.fence, gl.SYNC_STATUS) !== gl.SIGNALED)
                    this.late++;
                gl.deleteSync(this.fence);
            }
            this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        }

        // k is the Kr and Kb of the matrix the browser made RGB with
        render(video, s, k) {
            this.renderFrame(video, s, k);
            if (this.fencing)
                this.timeFrame();
        }

        renderFrame(video, s, k) {
            const gl = this.gl;
            this.resize(video.videoWidth, video.videoHeight, s);
            this.begin(video);

            // Hardware filtering only works on unpacked float planes
            const linear = !this.packed;
            this.frame = (this.frame + 1) % 16777216;
            const legacy = s.algo === 'gpu';
            const random = Math.random();
            // Inputs and uniforms of the deband code for a plane
            const debandInputs = (plane) => {
                // The legacy shader samples bilinearly, gpu-next the nearest pixel
                const inputs = [['u_tex', plane.tex, legacy && linear]];
                if (this.xorLut && !legacy)
                    inputs.push(['u_xor', this.xorLut, false]);
                return inputs;
            };
            const setDeband = (loc, plane, neutral) => {
                gl.uniform2f(loc.u_texSize, plane.w, plane.h);
                gl.uniform1i(loc.u_iter, s.iterations);
                if (legacy) {
                    gl.uniform1f(loc.u_random, random);
                    gl.uniform1f(loc.u_range, s.range);
                    gl.uniform1f(loc.u_threshold, s.threshold);
                    gl.uniform1f(loc.u_gain, s.grain / 8192.0);
                } else {
                    // Option mapping from mpv's vo_gpu_next.c, then the /1000
                    // (8-bit sources have a normalization scale of 1) from
                    // libplacebo's pl_shader_deband()
                    gl.uniform1f(loc.u_frame, this.frame);
                    gl.uniform1f(loc.u_radius, s.range);
                    gl.uniform1f(loc.u_threshold, s.threshold / 16.384 / 1000);
                    gl.uniform1f(loc.u_grain, s.grain / 8.192 / 1000);
                    gl.uniform2f(loc.u_neutral, neutral, neutral);
                }
            };
            const setOutput = (loc) => {
                gl.uniform2f(loc.u_k, k[0], k[1]);
                gl.uniform1i(loc.u_dither, s.dither ? 1 : 0);
                gl.uniform1f(loc.u_split, s.split ? 0.5 : -1.0);
            };

            if (this.fast) {
                this.pass(this.prog('fast'), null, [['u_src', this.src, false]], (loc) => {
                    setDeband(loc, this, 0); // the frame is the plane; neutral is set in the shader
                    gl.uniform1i(loc.u_snap, s.snap ? 1 : 0);
                    setOutput(loc);
                });
                return;
            }

            const setSrc = (loc) => {
                gl.uniform2f(loc.u_k, k[0], k[1]);
                gl.uniform2f(loc.u_srcSize, this.w, this.h);
            };
            this.pass(this.prog('prepY'), this.yPrep, [['u_src', this.src, false]], (loc) => {
                setSrc(loc);
                gl.uniform1i(loc.u_snap, s.snap ? 1 : 0);
            });
            // The 2x2 average needs bilinear filtering of the source
            const prepLow = (out, luma) => this.pass(this.prog('prepC'), out, [['u_src', this.src, true]], (loc) => {
                setSrc(loc);
                gl.uniform1i(loc.u_luma, luma ? 1 : 0);
            });
            prepLow(this.cPrep, false);

            // CfL Lite finishes in the final pass, the full CfL before it
            let upscaleInputs = [];
            if (this.chroma === 'cfl-lite') {
                prepLow(this.yLow, true);
                upscaleInputs = [['u_yl', this.yLow.tex, false], ['u_cl', this.cPrep.tex, false]];
            } else if (this.chroma === 'cfl') {
                this.pass(this.prog('prepYL'), this.yLow, [['u_src', this.src, true]], setSrc);
                this.pass(this.prog('cfl'), this.cPred, [
                    ['u_yl', this.yLow.tex, false],
                    ['u_cl', this.cPrep.tex, false],
                    ['u_src', this.src, false],
                ], (loc) => {
                    gl.uniform2f(loc.u_k, k[0], k[1]);
                    gl.uniform2f(loc.u_size, this.w, this.h);
                    gl.uniform2f(loc.u_csize, this.cPrep.w, this.cPrep.h);
                });
                upscaleInputs = [['u_pred', this.cPred.tex, false]];
            }

            this.pass(this.prog(legacy ? 'legacyC' : 'nextC'), this.cDelta,
                      debandInputs(this.cPrep), (loc) => setDeband(loc, this.cPrep, 128 / 255));

            this.pass(this.prog((legacy ? 'legacyFinal' : 'nextFinal') + FINAL_CHROMA[this.chroma]), null, [
                ...debandInputs(this.yPrep),
                ['u_c', this.cDelta.tex, linear],
                ['u_src', this.src, false],
                ...upscaleInputs,
            ], (loc) => {
                setDeband(loc, this.yPrep, 16 / 255);
                setOutput(loc);
                gl.uniform1i(loc.u_snap, s.snap ? 1 : 0);
                gl.uniform2f(loc.u_size, this.w, this.h);
                gl.uniform2f(loc.u_csize, this.cDelta.w, this.cDelta.h);
            });
        }
    }

    // Fastest works on blocks of the frame, as many as fit in this many pixels
    // (960x540 for 16:9), or on every pixel of smaller videos. Its cost
    // depends little on the video's resolution then.
    const OVERLAY_PIXELS = 960 * 540;
    // and with the everyFrame setting off it updates on the first video frame
    // after this many ms: 15 times a second at 60 and 30 fps, 12 at 24 fps.
    // Showing a new canvas costs the browser more GPU time than all that is
    // drawn into it, so that saves over half. But the overlay is then up to
    // five frames behind the video, and in a scene that moves the changes land
    // beside the steps they are for, which mostly stay.
    //
    // Even drawn with every frame it reaches the screen one display refresh
    // after the video, in Brave and Firefox (seen in recordings of a 60 Hz
    // screen). Only a canvas that shows the picture as well avoids that.
    const OVERLAY_INTERVAL = 55;

    // The Fastest mode's renderer (see FS_FASTEST): one small pass into a
    // transparent canvas over the video. Always WebGL: WebGPU took more GPU
    // time for the same.
    class OverlayDebander extends WebGLDebander {
        constructor(canvas, backend) {
            super(canvas, backend === 'webgpu' ? 'auto' : backend);
            const gl = this.gl;
            this.overlay = true;
            this.src = this.texture();
            // The block's average is one bilinear fetch, while the scattered
            // ones stay nearest, which touch fewer cache lines. WebGL1 has one
            // filter per texture; there a pixel stands in for its block.
            if (this.webgl2) {
                this.blockSampler = gl.createSampler();
                gl.samplerParameteri(this.blockSampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.samplerParameteri(this.blockSampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.samplerParameteri(this.blockSampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.samplerParameteri(this.blockSampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.bindSampler(1, this.blockSampler);
            }
            // Whole blocks, or the dithering would blur into partial changes
            canvas.style.imageRendering = 'pixelated';
        }

        // The browser's own GPU, which has the video: another one would need
        // every frame copied over
        get attributes() {
            return {
                alpha: true, antialias: false, depth: false, stencil: false,
                premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'default',
            };
        }

        get description() {
            return `${this.api}, ${this.canvas.width}\u00d7${this.canvas.height} overlay on the browser's own video`;
        }

        programs() {
            return ['fastest'];
        }

        renderFrame(video, s, k) {
            const gl = this.gl;
            const w = video.videoWidth, h = video.videoHeight;
            if (w !== this.w || h !== this.h) {
                const scale = Math.min(1, Math.sqrt(OVERLAY_PIXELS / (w * h)));
                this.canvas.width = Math.max(1, Math.round(w * scale));
                this.canvas.height = Math.max(1, Math.round(h * scale));
                this.w = w;
                this.h = h;
                this.checkUpload = true;
            }
            gl.activeTexture(gl.TEXTURE0);
            this.begin(video);
            this.frame = (this.frame + 1) % 16777216;
            const cw = this.canvas.width, ch = this.canvas.height;
            const { prog, loc } = this.prog('fastest');
            gl.useProgram(prog);
            gl.viewport(0, 0, cw, ch);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, this.src);
            gl.uniform1i(loc.u_src, 0);
            gl.uniform1i(loc.u_block, 1);
            gl.uniform2f(loc.u_k, k[0], k[1]);
            gl.uniform2f(loc.u_texSize, w, h);
            gl.uniform2f(loc.u_size, cw, ch);
            // Mapped as in WebGLDebander.renderFrame()
            gl.uniform1f(loc.u_frame, this.frame);
            gl.uniform1i(loc.u_iter, s.iterations);
            gl.uniform1f(loc.u_radius, s.range);
            gl.uniform1f(loc.u_threshold, s.threshold / 16.384 / 1000);
            gl.uniform1f(loc.u_grain, s.grain / 8.192 / 1000);
            gl.uniform1i(loc.u_dither, s.dither ? 1 : 0);
            gl.uniform1i(loc.u_snap, s.snap ? 1 : 0);
            gl.uniform1i(loc.u_add, isFirefox && !/Macintosh/.test(navigator.userAgent) ? 1 : 0);
            gl.uniform1f(loc.u_split, s.split ? 0.5 : -1.0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
    }

    // ------------------------------------------------------------------
    // WebGPU renderer: the WebGL renderer's passes in WGSL, recorded into one
    // command buffer per frame
    // ------------------------------------------------------------------

    class WebGPUDebander {
        static async create(canvas) {
            if (!navigator.gpu)
                throw new Error('WebGPU is not available');
            // The default adapter: on laptops with two GPUs, usually the one
            // decoding the video
            const adapter = await navigator.gpu.requestAdapter();
            if (!adapter)
                throw new Error('WebGPU has no adapter (GPU blocklisted or disabled?)');
            return new WebGPUDebander(canvas, await adapter.requestDevice());
        }

        constructor(canvas, device) {
            this.canvas = canvas;
            this.device = device;
            this.frame = 0;
            this.w = 0;
            this.h = 0;
            this.copyFormat = null;
            this.pending = 0; // frames the GPU hasn't finished, while timing
            this.fast = false;
            this.chroma = 'browser';
            this.textures = [];
            this.pipelines = {};
            this.maxSize = device.limits.maxTextureDimension2D;
            // Video is imported as an external texture until the browser
            // turns that down
            this.external = typeof device.importExternalTexture === 'function';
            this.near = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
            this.lin = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
            // A slot of uniforms per pass, written in one go each frame
            const maxPasses = 6;
            this.params = device.createBuffer({
                size: PARAMS_STRIDE * maxPasses, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
            this.paramData = new DataView(new ArrayBuffer(PARAMS_STRIDE * maxPasses));
            this.format = navigator.gpu.getPreferredCanvasFormat();
            this.context = canvas.getContext('webgpu');
            if (!this.context) {
                device.destroy();
                throw new Error('The canvas has no WebGPU context');
            }
            this.context.configure({ device, format: this.format, alphaMode: 'opaque' });
        }

        get api() {
            return 'WebGPU';
        }

        get description() {
            return `WebGPU, ${this.fast ? 'single pass' : 'float planes'}, ` +
                   (this.external ? 'imported video' : 'RGBA8 copy') +
                   CHROMA_DESCRIPTION[this.chroma];
        }

        destroy() {
            this.device.destroy();
        }

        lumaFormat(s) {
            return s.algo === 'fast' ? null : s.snap && s.algo !== 'gpu' ? 'r8unorm' : 'r16float';
        }

        // As WebGLDebander's, each with the format it renders to
        programs(s) {
            if (s.algo === 'fast')
                return [['fast', this.format]];
            const algo = s.algo === 'gpu' ? 'legacy' : 'next';
            return [['prepY', this.lumaFormat(s)], ['prepC', 'rg16float'],
                    ...(s.chroma === 'cfl' ? [['prepYL', 'r16float'], ['cfl', 'rg16float']]
                        : s.chroma === 'cfl-lite' ? [['prepC', 'r16float']] : []),
                    [algo + 'C', 'rg16float'], [algo + 'Final' + (FINAL_CHROMA[s.chroma] || ''), this.format]];
        }
        compiled(s) {
            return this.programs(s).map(([name, format]) => this.pipeline(name, format)).every((p) => p.pipeline);
        }

        // The program name rendering to format, whose pipeline is null until
        // it is compiled. Its bind group layout comes from the bindings the
        // code declares, used or not.
        pipeline(name, format) {
            const key = name + ' ' + format;
            if (this.pipelines[key])
                return this.pipelines[key];
            const device = this.device;
            const code = WGSL_COMMON + (this.external ? WGSL_SRC_EXTERNAL : WGSL_SRC_COPY) + WGSL_PROGRAMS[name];
            const module = device.createShaderModule({ code });
            module.getCompilationInfo().then((info) => {
                for (const m of info.messages) {
                    if (m.type === 'error')
                        console.error(`[yt-deband] WGSL ${name} ${m.lineNum}:${m.linePos}: ${m.message}`);
                }
            }, () => {}); // the device was lost, which watchDevice() handles
            const bindings = [...code.matchAll(/@binding\((\d+)\) var(<uniform>)? (\w+): (\w+)/g)]
                .map(([, binding, uniform, name, type]) => ({ binding: +binding, name, type: uniform ? 'uniform' : type }));
            const layout = device.createBindGroupLayout({
                entries: bindings.map(({ binding, type }) => Object.assign({ binding, visibility: GPUShaderStage.FRAGMENT },
                    type === 'uniform' ? { buffer: {} }
                        : type === 'sampler' ? { sampler: {} }
                            : type === 'texture_external' ? { externalTexture: {} } : { texture: {} })),
            });
            const descriptor = {
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module, entryPoint: 'vs' },
                fragment: { module, entryPoint: 'fs', targets: [{ format }] },
            };
            const p = this.pipelines[key] = { pipeline: null, layout, bindings };
            // For use now, which freezes the page. It also reports what is
            // wrong with one that fails.
            p.wait = () => p.pipeline || (p.pipeline = device.createRenderPipeline(descriptor));
            device.createRenderPipelineAsync(descriptor).then((pipeline) => { p.pipeline = pipeline; }, p.wait);
            return p;
        }

        texture(w, h, format, copyDst) {
            const tex = this.device.createTexture({
                size: [w, h], format,
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
                       (copyDst ? GPUTextureUsage.COPY_DST : 0),
            });
            this.textures.push(tex);
            return { tex, view: tex.createView(), format, w, h };
        }

        // Formats as in WebGLDebander.resize()
        resize(w, h, s) {
            const fast = s.algo === 'fast';
            // An imported frame needs no texture to copy it into
            const copyFormat = this.external ? null : 'rgba8unorm';
            const yFormat = this.lumaFormat(s);
            const chroma = !fast && (s.chroma === 'cfl' || s.chroma === 'cfl-lite') ? s.chroma : 'browser';
            if (w === this.w && h === this.h && copyFormat === this.copyFormat && yFormat === this.yFormat &&
                chroma === this.chroma)
                return;
            for (const t of this.textures)
                t.destroy();
            this.textures = [];

            const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
            this.src = copyFormat && this.texture(w, h, copyFormat, true);
            if (!fast) {
                this.yPrep = this.texture(w, h, yFormat);
                this.cPrep = this.texture(cw, ch, 'rg16float');
                this.cDelta = this.texture(cw, ch, 'rg16float');
            }
            if (chroma !== 'browser')
                this.yLow = this.texture(cw, ch, 'r16float');
            if (chroma === 'cfl')
                this.cPred = this.texture(w, h, 'rg16float');

            this.canvas.width = w;
            this.canvas.height = h;
            this.w = w;
            this.h = h;
            this.copyFormat = copyFormat;
            this.yFormat = yFormat;
            this.fast = fast;
            this.chroma = chroma;
        }

        // Params into the uniform slot at offset, in WGSL_PARAMS layout;
        // missing ones are 0
        writeParams(offset, params) {
            const view = this.paramData;
            for (const [name, n, type] of WGSL_PARAMS) {
                const v = params[name];
                for (let i = 0; i < n; i++, offset += 4) {
                    const x = v === undefined ? 0 : n > 1 ? v[i] : v;
                    if (type === 'i32')
                        view.setInt32(offset, x, true);
                    else if (type === 'u32')
                        view.setUint32(offset, x, true);
                    else
                        view.setFloat32(offset, x, true);
                }
            }
        }

        render(video, s, k) {
            const device = this.device;
            this.resize(video.videoWidth, video.videoHeight, s);
            let src;
            if (this.external) {
                try {
                    src = device.importExternalTexture({ source: video });
                } catch (e) {
                    console.info('[yt-deband] WebGPU can\'t import the video, copying it instead:', e.message);
                    this.external = false;
                    this.pipelines = {};
                    return this.render(video, s, k);
                }
            } else {
                device.queue.copyExternalImageToTexture({ source: video }, { texture: this.src.tex }, [this.w, this.h]);
                src = this.src.view;
            }

            this.frame = (this.frame + 1) % 16777216;
            const legacy = s.algo === 'gpu';
            const random = Math.random();
            const encoder = device.createCommandEncoder();
            let slots = 0;
            // Draws program name into target (null for the canvas) with
            // params and the textures in inputs, by binding name
            const pass = (name, target, inputs, params) => {
                const p = this.pipeline(name, target ? target.format : this.format);
                const offset = PARAMS_STRIDE * slots++;
                this.writeParams(offset, params);
                const resources = Object.assign({
                    P: { buffer: this.params, offset, size: PARAMS_SIZE },
                    s_near: this.near, s_lin: this.lin, u_src: src,
                }, inputs);
                const group = device.createBindGroup({
                    layout: p.layout,
                    entries: p.bindings.map(({ binding, name }) => ({ binding, resource: resources[name] })),
                });
                const rp = encoder.beginRenderPass({
                    colorAttachments: [{
                        view: target ? target.view : this.context.getCurrentTexture().createView(),
                        loadOp: 'clear', storeOp: 'store',
                    }],
                });
                rp.setPipeline(p.wait());
                rp.setBindGroup(0, group);
                rp.draw(3);
                rp.end();
            };
            // Deband params for a plane, mapped as in WebGLDebander.renderFrame()
            const deband = (plane, neutral) => Object.assign({ texSize: [plane.w, plane.h], iter: s.iterations }, legacy
                ? { random, range: s.range, threshold: s.threshold, gain: s.grain / 8192.0 }
                : { frame: this.frame, radius: s.range, threshold: s.threshold / 16.384 / 1000,
                    grain: s.grain / 8.192 / 1000, neutral: [neutral, neutral] });
            const output = { k, dither: s.dither ? 1 : 0, split: s.split ? 0.5 : -1.0 };

            if (this.fast) {
                pass('fast', null, {}, Object.assign(deband(this, 0), { snap: s.snap ? 1 : 0 }, output));
            } else {
                const srcParams = { k, srcSize: [this.w, this.h] };
                pass('prepY', this.yPrep, {}, Object.assign({ snap: s.snap ? 1 : 0 }, srcParams));
                pass('prepC', this.cPrep, {}, srcParams);

                let upscaleInputs = {};
                if (this.chroma === 'cfl-lite') {
                    pass('prepC', this.yLow, {}, Object.assign({ luma: 1 }, srcParams));
                    upscaleInputs = { u_yl: this.yLow.view, u_cl: this.cPrep.view };
                } else if (this.chroma === 'cfl') {
                    pass('prepYL', this.yLow, {}, srcParams);
                    pass('cfl', this.cPred, { u_yl: this.yLow.view, u_cl: this.cPrep.view },
                         { k, size: [this.w, this.h], csize: [this.cPrep.w, this.cPrep.h] });
                    upscaleInputs = { u_pred: this.cPred.view };
                }

                pass(legacy ? 'legacyC' : 'nextC', this.cDelta, { u_tex: this.cPrep.view },
                     deband(this.cPrep, 128 / 255));
                pass((legacy ? 'legacyFinal' : 'nextFinal') + FINAL_CHROMA[this.chroma], null,
                     Object.assign({ u_tex: this.yPrep.view, u_c: this.cDelta.view }, upscaleInputs),
                     Object.assign(deband(this.yPrep, 16 / 255), output,
                                   { snap: s.snap ? 1 : 0, size: [this.w, this.h], csize: [this.cDelta.w, this.cDelta.h] }));
            }
            device.queue.writeBuffer(this.params, 0, this.paramData.buffer, 0, PARAMS_STRIDE * slots);
            if (this.fencing) {
                this.timed++;
                if (this.pending)
                    this.late++;
                this.pending++;
                const done = () => { this.pending--; };
                device.queue.submit([encoder.finish()]);
                device.queue.onSubmittedWorkDone().then(done, done);
            } else {
                device.queue.submit([encoder.finish()]);
            }
        }

        // As WebGLDebander's
        set timing(on) {
            this.timed = this.late = 0;
            this.fencing = on;
        }
    }

    // ------------------------------------------------------------------
    // Attaching to the YouTube player
    // ------------------------------------------------------------------

    let video = null;
    let canvas = null;
    let debander = null;
    // The window the video is in: this one, or the picture-in-picture one,
    // whose frames keep coming while this tab is hidden
    let view = window;
    // The picture-in-picture window while it is open (see openPip)
    let pip = null;
    let frameCallbackId = null;
    let rafId = null;
    let boxObservers = [];
    // Render per animation frame instead of per video frame callback
    let perDisplayFrame = false;
    // Then only when the video's frame count says there is a new one
    let countFrames = false;
    // Video frame callbacks are available and watched for throttling
    let watchFrames = false;
    let lastPresented = -1;
    // The canvas is Fastest's overlay, on which less is drawn, less often,
    // and the timer until its next update
    let overlay = false;
    let overlayTimer = null;
    // With the everyFrame setting off the overlay is only updated every
    // OVERLAY_INTERVAL. Otherwise it is drawn as often as the other modes'
    // canvas.
    let sparse = false;

    // Fingerprinting protection (Tor/Mullvad Browser) rounds timers to whole
    // 60 Hz frames (16.7 ms) and throttles video frame callbacks with them;
    // normal browsers step in well under a millisecond. Spins until three
    // timer steps are seen, at most a few dozen ms, once.
    const coarseTimers = (() => {
        const steps = [];
        let a = performance.now();
        for (let i = 0; i < 5e6 && steps.length < 3; i++) {
            const b = performance.now();
            if (b !== a) {
                steps.push(b - a);
                a = b;
            }
        }
        return steps.length > 0 && steps.every((d) => d >= 10);
    })();
    // Device pixels per CSS pixel, or null until known. The same protection
    // reports devicePixelRatio as 2 whatever the screen's scaling, which
    // would put the canvas's edges between device pixels where Firefox draws
    // it a pixel narrower than the video. A ResizeObserver's device-pixel
    // size isn't spoofed; a probe a million pixels wide makes that rounded
    // size exact enough.
    let devicePixels = null;
    (() => {
        const probe = document.createElement('div'), inner = document.createElement('div');
        probe.style.cssText = 'position: fixed; left: 0; top: 0; width: 0; height: 0; overflow: hidden; visibility: hidden; pointer-events: none';
        inner.style.cssText = 'width: 1000000px; height: 0';
        probe.append(inner);
        try {
            new ResizeObserver(([entry]) => {
                const size = entry.devicePixelContentBoxSize?.[0]?.inlineSize;
                if (!size)
                    return;
                devicePixels = size / 1e6;
                syncBox();
            }).observe(inner, { box: 'device-pixel-content-box' });
        } catch {
            return;
        }
        document.documentElement.append(probe);
    })();
    // Firefox on Windows shows video through a DirectComposition overlay
    // scaled to an even number of device pixels each way (NV12 needs it):
    // one more than the rounded picture when that's odd, the extra cut off
    // by the box's edge (DCSurfaceVideo::CalculateSwapChainSize). The canvas
    // follows, or the picture's right or bottom edge moves when toggling.
    const isFirefox = /Firefox\//.test(navigator.userAgent);
    const evenVideoOverlay = /Windows/.test(navigator.userAgent) && isFirefox;
    // Video frame callbacks in the current second and how many saw
    // presentedFrames skip ahead, and seconds in a row that called for the
    // other render mode
    let frameWindow = { since: -1, callbacks: 0, skips: 0 };
    let modeStreak = 0;
    let status = '';
    let statusDetails = '';
    // Whether the video is in or near the window; it isn't drawn otherwise
    let onScreen = true;
    // When this canvas's WebGL context was lost, or 0
    let contextLost = 0;
    // Render rate and CPU time, summarized once a second in the panel
    const stats = { count: 0, cpu: 0, since: performance.now() };

    // details go with it on the Advanced tab
    function setStatus(text, details = '') {
        status = text;
        statusDetails = details;
        if (panel)
            panel.showStatus();
        if (text.startsWith('Error') && !(panel && panel.root.style.display !== 'none'))
            showNotice('YouTube Deband: ' + text);
    }

    // Adds a short-lived message to the page, in the fullscreen element if
    // there is one, as only that is drawn then, or to the picture-in-picture
    // window while the video is there
    function addMessage(text, ms, style) {
        const n = document.createElement('div');
        n.textContent = text;
        n.setAttribute('role', 'status');
        Object.assign(n.style, {
            position: 'fixed', zIndex: '2147483647', color: '#fff', padding: '8px 12px', borderRadius: '6px',
            font: '13px/1.4 system-ui, sans-serif', pointerEvents: 'none',
        }, style);
        (pip ? pip.window.document.body : document.fullscreenElement || document.body || document.documentElement).append(n);
        setTimeout(() => n.remove(), ms);
        return n;
    }

    // So failures are noticed without opening the panel
    function showNotice(text) {
        addMessage(text, 8000, { bottom: '24px', left: '24px', maxWidth: '480px', background: 'rgba(120, 20, 20, 0.95)' });
    }

    // What a hotkey did, over the top of the player: debanding is subtle, so
    // the picture alone may not tell
    let toast = null;
    function showToast(text) {
        if (toast)
            toast.remove();
        const box = video && onScreen ? video.getBoundingClientRect() : { left: 0, top: 0, width: view.innerWidth };
        toast = addMessage(text, 1200, {
            left: box.left + box.width / 2 + 'px', top: Math.max(box.top, 0) + 32 + 'px', transform: 'translateX(-50%)',
            padding: '8px 16px', borderRadius: '18px', background: 'rgba(0, 0, 0, 0.7)', fontSize: '15px', fontWeight: '500',
        });
    }

    // What redraws a video besides its frames
    const RENDER_EVENTS = ['seeked', 'loadeddata', 'resize', 'pause', 'enterpictureinpicture', 'leavepictureinpicture'];

    function resetFrameWatch() {
        lastPresented = -1;
        frameWindow = { since: -1, callbacks: 0, skips: 0 };
        modeStreak = 0;
    }

    function attach(v) {
        detach();
        video = v;
        view = v.ownerDocument.defaultView || window;
        overlay = settings.algo === 'fastest';
        const c = canvas = document.createElement('canvas');
        canvas.className = 'yt-deband-canvas';
        Object.assign(canvas.style, {
            position: 'absolute', pointerEvents: 'none', display: 'none',
        });
        v.after(canvas);
        // Renderers let go of lose their context too; those don't count
        c.addEventListener('webglcontextlost', (e) => {
            if (c !== canvas)
                return;
            e.preventDefault();
            debander = null;
            contextLost = performance.now();
            setStatus('Waiting for the GPU: the WebGL context was lost');
            requestRender();
        });
        c.addEventListener('webglcontextrestored', () => {
            if (c !== canvas)
                return;
            contextLost = 0;
            createDebander();
        });
        for (const ev of RENDER_EVENTS)
            v.addEventListener(ev, requestRender);
        v.addEventListener('enterpictureinpicture', takeOverPip);
        // While paused nothing redraws, so follow the video's box separately
        // (theater mode and fullscreen resize and move it; YouTube sets
        // left/top in its inline style)
        const resize = new ResizeObserver(syncBox);
        resize.observe(v);
        const style = new MutationObserver(syncBox);
        style.observe(v, { attributes: true, attributeFilter: ['style', 'class'] });
        // Scrolled away, to the comments say, it needn't be drawn. The margin
        // has it drawn again just before it comes back into view.
        const inView = new IntersectionObserver((entries) => {
            const now = entries[entries.length - 1].isIntersecting;
            if (now && !onScreen)
                requestRender();
            onScreen = now;
        }, { rootMargin: '200px' });
        if (view === window)
            inView.observe(v);
        onScreen = true;
        boxObservers = [resize, style, inView];
        pickTiming();
        createDebander();
        schedule();
    }

    const wantsSparse = () => overlay && !settings.everyFrame;

    // Settles what schedule() goes by for this video, mode and browser
    function pickTiming() {
        unschedule();
        sparse = wantsSparse();
        // Throttled callbacks still come as often as a sparse overlay updates
        countFrames = isFirefox && !coarseTimers && !sparse && !!video.getVideoPlaybackQuality;
        watchFrames = !!video.requestVideoFrameCallback && (sparse || !(coarseTimers || countFrames));
        perDisplayFrame = !watchFrames;
        resetFrameWatch();
    }

    function unschedule() {
        if (frameCallbackId !== null && video.cancelVideoFrameCallback)
            video.cancelVideoFrameCallback(frameCallbackId);
        if (rafId !== null)
            view.cancelAnimationFrame(rafId);
        view.clearTimeout(overlayTimer);
        frameCallbackId = rafId = overlayTimer = null;
    }

    function detach() {
        if (!video)
            return;
        for (const ev of RENDER_EVENTS)
            video.removeEventListener(ev, requestRender);
        video.removeEventListener('enterpictureinpicture', takeOverPip);
        // A picture-in-picture window closing takes its callbacks with it
        unschedule();
        if (renderRequest !== null)
            view.cancelAnimationFrame(renderRequest);
        renderRequest = null;
        load.reset();
        for (const o of boxObservers)
            o.disconnect();
        boxObservers = [];
        canvas.remove();
        const old = debander;
        video = canvas = debander = creating = null;
        contextLost = 0;
        if (old)
            old.destroy();
    }

    // Token of the renderer being set up, while it is (WebGPU sets up
    // asynchronously)
    let creating = null;

    // Auto is WebGL2, or WebGL1 without it. WebGPU reads the decoder's frame
    // without copying it, but in Brave a vertical line flashed across the
    // video for a frame now and then, which it never did on WebGL2, and with
    // upload() as it is WebGPU measured heavier. So it is only used when picked.
    async function makeDebander(c, backend) {
        return overlay ? new OverlayDebander(c, backend)
            : backend === 'webgpu' ? WebGPUDebander.create(c) : new WebGLDebander(c, backend);
    }

    // Only while debanding is on: a renderer takes GPU memory, and on laptops
    // with two GPUs may keep the faster one awake
    function createDebander() {
        if (!settings.enabled)
            return;
        const token = creating = {};
        makeDebander(canvas, settings.backend).then((d) => {
            if (creating !== token) {
                // Detached or replaced meanwhile
                if (d.canvas !== canvas)
                    d.destroy();
                return;
            }
            creating = null;
            debander = d;
            if (d.device)
                watchDevice(d);
            setStatus(`Ready on ${d.api}`, d.description);
            requestRender();
            d.compiled(settings); // starts on its shaders before there is a frame
        }, (e) => {
            if (creating !== token)
                return;
            creating = null;
            debander = null;
            setStatus('Error: ' + e.message);
            console.error('[yt-deband]', e);
        });
    }

    // Turning debanding off lets go of the renderer, but only after a while,
    // so switching it on and off to compare stays instant. Turning it on
    // also tries again after an error.
    let releaseTimer = null;
    function enabledChanged() {
        clearTimeout(releaseTimer);
        if (!settings.enabled) {
            releaseTimer = setTimeout(() => {
                if (video && debander)
                    attach(video);
            }, 30000);
        } else if (video && !debander && !creating) {
            attach(video);
        }
    }

    // A lost device (driver reset, GPU process crash) is set up again on a new
    // canvas, unless that one is soon lost too; an error stops the renderer.
    // The reason isn't looked at: Chrome also says "destroyed" where it can't
    // show a WebGPU canvas, which stays blank over the video then. Renderers
    // let go of here are no longer the debander by the time this runs.
    let deviceLost = -Infinity;
    function watchDevice(d) {
        d.device.lost.then((info) => {
            if (debander !== d)
                return;
            const now = performance.now(), again = now - deviceLost < 30000;
            deviceLost = now;
            if (again)
                return webgpuFailed('The browser dropped it twice: ' + info.message);
            console.warn('[yt-deband] WebGPU device lost:', info.message);
            attach(video);
        });
        d.device.addEventListener('uncapturederror', (e) => {
            if (debander === d)
                webgpuFailed(e.error.message);
        });
    }

    // WebGPU broke while rendering
    function webgpuFailed(message) {
        console.error('[yt-deband] WebGPU:', message);
        canvas.style.display = 'none';
        setStatus('Error: WebGPU failed; pick Auto under Renderer to use WebGL. ' + message);
        debander.destroy();
        debander = null;
    }

    // Render on every new video frame with requestVideoFrameCallback.
    //
    // Firefox only gives about 25 of those callbacks a second, too few even
    // for 24 fps, and often a little before the picture changes. So there a
    // look at the video's frame count on every animation frame says when to
    // render. The count runs up to one display frame ahead of the picture an
    // upload gets, so each new frame is rendered twice, on the display frame
    // that finds it and on the next. In tests with numbered frames at 60 to
    // 280 Hz that missed none, and showed an old one for about 1% of the time.
    //
    // Fingerprinting protection (Tor/Mullvad Browser) slows the callbacks too
    // and makes the count up (30 a second, whatever the video), which is known
    // up front from coarse timers. Then every animation frame is rendered
    // while playing (each upload takes whatever frame is current). currentTime
    // can't detect new frames either, as it is rounded the same way.
    //
    // As a fallback the callbacks are watched for skips, and keep being
    // watched while rendering per display frame. Throttling skips steadily,
    // while page loads, seeks and quality switches stall the page in bursts,
    // so the mode only changes after 3 seconds in a row that call for it,
    // either way. A wrong switch is costly: on a high refresh rate display it
    // uploads and debands each video frame several times.
    //
    // Nothing is scheduled while debanding is off, so it costs nothing then;
    // turning it on schedules again.
    function schedule() {
        if (!video || !settings.enabled)
            return;
        if (watchFrames && frameCallbackId === null && overlayTimer === null)
            frameCallbackId = video.requestVideoFrameCallback(onVideoFrame);
        if (perDisplayFrame && rafId === null) {
            let lastTime = -1, lastDraw = -1e9;
            // The frame count last seen, and how many draws are still due for
            // it: the second one, which only counts as a frame of its own if
            // the video moved on by more than one
            let lastCount = -1, again = false, skipped = false;
            const tick = (now) => {
                rafId = null;
                if (!settings.enabled)
                    return;
                rafId = view.requestAnimationFrame(tick);
                if (sparse && now - lastDraw < OVERLAY_INTERVAL)
                    return;
                lastDraw = now;
                if (!video || (video.paused && video.currentTime === lastTime))
                    return;
                lastTime = video.currentTime;
                const count = countFrames && !video.paused ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
                // It stays 0 where Firefox's video statistics are turned off
                if (!count) {
                    draw();
                } else if (count !== lastCount) {
                    skipped = lastCount >= 0 && count - lastCount > 1;
                    lastCount = count;
                    again = true;
                    draw();
                } else if (again) {
                    again = false;
                    draw(!skipped);
                }
            };
            rafId = view.requestAnimationFrame(tick);
        }
    }

    function onVideoFrame(now, meta) {
        frameCallbackId = null;
        if (!settings.enabled)
            return resetFrameWatch();
        // Asking for the next callback only when an update is due also spares
        // the page a rendering update for every frame in between
        if (sparse) {
            draw();
            overlayTimer = view.setTimeout(() => {
                overlayTimer = null;
                schedule();
            }, OVERLAY_INTERVAL);
            return;
        }
        if (lastPresented >= 0) {
            frameWindow.callbacks++;
            if (meta.presentedFrames - lastPresented > 1)
                frameWindow.skips++;
        }
        lastPresented = meta.presentedFrames;
        if (frameWindow.since < 0)
            frameWindow.since = now;
        // Seconds with few callbacks (low frame rate, paused) say nothing
        if (now - frameWindow.since >= 1000) {
            if (frameWindow.callbacks >= 10) {
                // At 20 Hz, 24 fps video skips in 1 callback of 5, 60 fps in
                // all. More callbacks than 30 a second with skips is a busy
                // computer, which drawing more often would only slow down
                // further.
                const rate = frameWindow.callbacks * 1000 / (now - frameWindow.since);
                const throttled = rate <= 30 && frameWindow.skips * 6 >= frameWindow.callbacks;
                modeStreak = throttled !== perDisplayFrame ? modeStreak + 1 : 0;
                if (modeStreak >= 3) {
                    modeStreak = 0;
                    perDisplayFrame = throttled;
                    if (!throttled) {
                        view.cancelAnimationFrame(rafId);
                        rafId = null;
                    }
                    console.info(throttled
                        ? '[yt-deband] video frame callbacks are throttled; rendering per display frame'
                        : '[yt-deband] video frame callbacks keep up again; rendering per video frame');
                }
            }
            frameWindow = { since: now, callbacks: 0, skips: 0 };
        }
        if (!perDisplayFrame)
            draw();
        schedule();
    }

    // Lay the canvas over exactly where the browser draws the video's picture.
    // YouTube positions the video element with inline styles, sized to the
    // aspect ratio of the video's top resolution, and each stream is fitted
    // into that box with object-fit (contain or cover), so streams whose
    // rounded size is off that ratio don't fill it exactly. Browsers draw the
    // picture with its edges rounded to device pixels, but Firefox only
    // rounds a canvas's origin and keeps its fractional size, so a canvas
    // given the same object-fit came out a fraction of a pixel larger,
    // shifting the picture toward the right or bottom edge. So the picture's
    // rect is worked out here and rounded like the video's, and the canvas
    // fills it (clipped to the box where cover crops). Fractions of a CSS
    // pixel matter throughout, so nothing goes through offsetWidth and the
    // like, which round to whole pixels.
    function syncBox() {
        if (!video || !canvas)
            return;
        const cs = view.getComputedStyle(video);
        const box = video.getBoundingClientRect();
        const vw = video.videoWidth, vh = video.videoHeight;
        let w = box.width, h = box.height;
        if (vw && vh && cs.objectFit !== 'fill') {
            const fit = cs.objectFit === 'cover' ? Math.max : Math.min;
            let scale = cs.objectFit === 'none' ? 1 : fit(box.width / vw, box.height / vh);
            if (cs.objectFit === 'scale-down')
                scale = Math.min(1, scale);
            w = vw * scale;
            h = vh * scale;
        }
        // object-position computes to "<x> <y>" in percentages or pixels
        const [px, py] = cs.objectPosition.split(' ');
        const offset = (v, free) => (v && v.endsWith('%') ? free * parseFloat(v) / 100
            : v && v.endsWith('px') ? parseFloat(v) : free / 2);
        // The picture-in-picture window may be on a screen with other scaling
        const dpr = (view.devicePixelRatio === window.devicePixelRatio && devicePixels) || view.devicePixelRatio || 1;
        const device = (v) => Math.round(v * dpr);
        const snap = (v) => device(v) / dpr;
        const x = box.left + offset(px, box.width - w), y = box.top + offset(py, box.height - h);
        const [l, t, r, b] = [x, y, x + w, y + h].map(device);
        const left = l / dpr, top = t / dpr;
        const right = (evenVideoOverlay ? r + (r - l) % 2 : r) / dpr;
        const bottom = (evenVideoOverlay ? b + (b - t) % 2 : b) / dpr;
        // Where the box is, in the coordinates the canvas is positioned in
        const boxLeft = cs.left.endsWith('px') ? parseFloat(cs.left) : video.offsetLeft;
        const boxTop = cs.top.endsWith('px') ? parseFloat(cs.top) : video.offsetTop;
        // The box clips the picture where cover crops; that edge is rounded too
        const clip = [snap(box.top) - top, right - snap(box.right), bottom - snap(box.bottom), snap(box.left) - left]
            .map((v) => Math.max(0, v));
        Object.assign(canvas.style, {
            left: boxLeft + left - box.left + 'px',
            top: boxTop + top - box.top + 'px',
            width: right - left + 'px',
            height: bottom - top + 'px',
            clipPath: clip.some((v) => v > 0) ? `inset(${clip.map((v) => v + 'px').join(' ')})` : '',
        });
    }
    document.addEventListener('fullscreenchange', syncBox);

    // Redraw the current frame (settings changed, seeked while paused...),
    // once however often it is asked for before the next one
    let renderRequest = null;
    function requestRender() {
        if (renderRequest !== null)
            return;
        renderRequest = view.requestAnimationFrame(() => {
            renderRequest = null;
            draw();
        });
    }

    // Why the current video can't be debanded, or null
    function skipReason() {
        // EME protected video uploads as black (or not at all)
        if (video.mediaKeys)
            return 'protected (DRM) video, which browsers do not let WebGL or WebGPU read.';
        if (video.videoWidth > debander.maxSize || video.videoHeight > debander.maxSize)
            return `${video.videoWidth}x${video.videoHeight} video exceeds this browser's ` +
                   `${debander.maxSize}px texture limit (fingerprinting protection). Use 1080p or lower.`;
        // YouTube draws the view into these on a canvas over the video. In the
        // picture-in-picture window the video is on its own.
        const player = !pip && playerOf();
        if (player && player.classList.contains('ytp-webgl-spherical'))
            return '360\u00b0 or VR video, whose view YouTube draws itself, over the video.';
        if (streamColor().hdr)
            return 'HDR video (PQ/HLG or BT.2020); only SDR BT.709/BT.601 is supported.';
        return null;
    }

    // Whether the stream is HDR, which YouTube only serves to HDR displays,
    // and the matrix the browser converts it to RGB with. Both come from a
    // WebCodecs VideoFrame, probed once per stream and resolution; without
    // WebCodecs it is assumed to be SDR and BT.709.
    const DEFAULT_COLOR = { key: null, hdr: false, matrix: '709' };
    let colorProbe = DEFAULT_COLOR;
    function streamColor() {
        const key = `${video.currentSrc} ${video.videoWidth}x${video.videoHeight}`;
        if (colorProbe.key === key || typeof VideoFrame === 'undefined')
            return colorProbe;
        try {
            const frame = new VideoFrame(video);
            const cs = frame.colorSpace;
            frame.close();
            colorProbe = {
                key,
                hdr: cs.transfer === 'pq' || cs.transfer === 'hlg' ||
                     cs.primaries === 'bt2020' || cs.matrix === 'bt2020-ncl',
                // BT.601 goes by two names, for 525 and 625 lines
                matrix: cs.matrix === 'smpte170m' || cs.matrix === 'bt470bg' ? '601' : '709',
            };
        } catch (e) {
            return DEFAULT_COLOR; // no frame yet, retry on the next draw
        }
        return colorProbe;
    }

    // repeat: the frame drawn before may be drawn again (see schedule), which
    // the rate leaves out
    function draw(repeat = false) {
        if (!video || !canvas)
            return;
        const ready = settings.enabled && debander && video.readyState >= 2 && video.videoWidth > 0;
        if (!ready) {
            canvas.style.display = 'none';
            return;
        }
        // The browser's own picture-in-picture shows the video itself, and a
        // placeholder here
        if (document.pictureInPictureElement === video) {
            canvas.style.display = 'none';
            if (!status.startsWith('Paused'))
                setStatus('Paused: the browser\'s picture-in-picture shows the video without debanding' +
                          (PIP ? `; ${settings.pipButton ? 'the PiP button' : formatCombo(settings.hotkeyPip)} opens a debanded one` : ''));
            return;
        }
        if (!onScreen)
            return;
        // Video this script can't handle: play it undebanded and pick up again
        // when that changes (not an error that stops retrying)
        const skip = skipReason();
        if (skip) {
            canvas.style.display = 'none';
            const msg = 'Skipped: ' + skip;
            if (status !== msg) {
                setStatus(msg);
                showNotice('YouTube Deband: ' + msg);
            }
            return;
        }
        try {
            const t0 = performance.now();
            // A mode's shaders compile in the background the first time. Until
            // they are ready the mode before goes on, or the video plays as it
            // is where there was none.
            let s = settings;
            if (debander.compiled(settings)) {
                debander.last = { algo: settings.algo, chroma: settings.chroma, snap: settings.snap };
            } else {
                requestRender();
                if (!debander.last)
                    return;
                s = Object.assign({}, settings, debander.last);
            }
            syncBox();
            canvas.style.display = 'block';
            debander.render(video, s, MATRICES[settings.matrix] || MATRICES[streamColor().matrix]);
            const t1 = performance.now();
            if (!repeat)
                stats.count++;
            stats.cpu += t1 - t0;
            const working = `Debanding ${debander.w}\u00d7${debander.h}`;
            if (video.paused) {
                setStatus(`${working} on ${debander.api}, paused`, debander.description);
                stats.count = stats.cpu = 0;
                stats.since = t1;
            } else if (t1 - stats.since >= 1000 || !status.startsWith(working) || status.endsWith('paused')) {
                const rate = stats.count * 1000 / (t1 - stats.since);
                // After a pause or a switch the rate isn't known for a second
                const known = t1 - stats.since >= 1000 && t1 - stats.since < 2000;
                if (!overlay)
                    load.check(known ? rate : 0, t1);
                setStatus(`${working}${known && !sparse ? ` at ${rate.toFixed(0)} fps` : ''} on ${debander.api}`,
                          `${debander.description}, ${sparse ? (known ? `updated ${rate.toFixed(0)} times a second` : 'updated')
                              : `drawn per ${perDisplayFrame && !countFrames ? 'display' : 'video'} frame`}, ` +
                          `${(stats.cpu / stats.count).toFixed(2)} ms of CPU time each`);
                stats.count = 0;
                stats.cpu = 0;
                stats.since = t1;
            }
        } catch (e) {
            if (debander.device)
                return webgpuFailed(e.message);
            canvas.style.display = 'none';
            if (debander.gl.isContextLost())
                return; // its event sorts that out
            setStatus('Error: ' + e.message);
            console.error('[yt-deband]', e);
            debander = null;
        }
    }

    // Notices when debanding can't keep up with the video, and offers the next
    // lighter mode: fewer frames drawn than the video has, for 5 seconds in a
    // row, while the GPU is mostly late with them. The second part tells it
    // from a page that is busy loading, or a display or browser (saving
    // power) that shows fewer frames than the video has. Fastest isn't
    // watched, as the video doesn't wait for it.
    const load = {
        behind: null, // { drawn, fps } while it doesn't keep up
        streak: 0,
        frames: -1, // the video's frame count at the last check, and when
        at: 0,
        offered: new Set(), // modes it was offered in, on this page

        reset() {
            this.streak = 0;
            this.frames = -1;
            if (this.behind) {
                this.behind = null;
                refreshPanel();
            }
        },

        // rate: the frames drawn a second since the last check, or 0 if not
        // known
        check(rate, now) {
            const frames = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
            const fps = this.frames < 0 ? 0 : (frames - this.frames) * 1000 / (now - this.at);
            this.frames = frames;
            this.at = now;
            // Sped up, a video has more frames than a display may show
            if (!rate || fps < 10 || video.playbackRate > 1 || document.hidden)
                return;
            const slow = rate < 0.85 * fps;
            // Timing starts with the first slow second and says nothing about it
            const late = !debander.fencing || (debander.timed > 0 && debander.late >= debander.timed / 2);
            if (slow || debander.fencing)
                debander.timing = slow;
            const was = this.streak;
            this.streak = slow && late ? Math.min(was + 1, 5) : Math.max(was - 1, 0);
            if (this.streak === 5) {
                this.behind = { drawn: Math.round(rate), fps: Math.round(fps) };
                refreshPanel();
                this.offer();
            } else if (!this.streak && this.behind) {
                this.behind = null;
                refreshPanel();
            }
        },

        get lighter() {
            return settings.algo === 'fast' ? ['fastest', 'Fastest'] : ['fast', 'Fast'];
        },

        // Once per mode, and not again after Not now
        offer() {
            const mode = settings.algo;
            if (this.offered.has(mode) || settings.hintsOff.split(' ').includes(mode) ||
                (panel && panel.root.style.display !== 'none'))
                return;
            this.offered.add(mode);
            const [algo, name] = this.lighter;
            const { drawn, fps } = this.behind;
            const n = addMessage(`Debanding can't keep up: ${drawn} of ${fps} frames a second. ${name} mode is lighter.`, 20000, {
                bottom: '80px', left: '24px', maxWidth: '360px', background: 'rgba(28, 28, 28, 0.95)', pointerEvents: 'auto',
            });
            const button = (text, primary, onclick) => el('button', {
                type: 'button', textContent: text,
                style: {
                    font: 'inherit', fontWeight: '500', cursor: 'pointer', border: '0', borderRadius: '14px', padding: '5px 12px',
                    color: primary ? '#0f0f0f' : '#fff', background: primary ? '#fff' : 'rgba(255, 255, 255, 0.15)',
                },
                onclick: (e) => {
                    e.stopPropagation();
                    n.remove();
                    onclick();
                },
            });
            n.append(el('div', { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
                button(`Switch to ${name}`, true, () => applySetting('algo', algo)),
                button('Not now', false, () => applySetting('hintsOff', `${settings.hintsOff} ${mode}`.trim()))));
        },
    };

    // Buttons in the player's control bar: DB opens the settings panel, PiP
    // the picture-in-picture window
    function ensurePlayerButton() {
        const controls = document.querySelector('#movie_player .ytp-right-controls');
        if (!controls || controls.querySelector('.yt-deband-button'))
            return;
        const button = (name, text, onclick) => el('button', {
            type: 'button', className: `ytp-button yt-deband-button ${name}`, textContent: text,
            style: { font: 'bold 13px system-ui, sans-serif', textAlign: 'center', verticalAlign: 'top' },
            onclick: (e) => {
                e.stopPropagation();
                onclick();
            },
        });
        controls.prepend(button('yt-deband-settings', 'DB', () => togglePanel()),
                         ...(PIP ? [button('yt-deband-pip', 'PiP', togglePip)] : []));
        refreshPlayerButton();
    }

    // The buttons are dimmed while debanding is off
    function refreshPlayerButton() {
        for (const b of document.querySelectorAll('.yt-deband-button')) {
            b.style.color = settings.enabled ? '' : 'rgba(255, 255, 255, 0.45)';
            const isPip = b.classList.contains('yt-deband-pip');
            b.style.display = isPip && !settings.pipButton ? 'none' : '';
            const [does, key] = isPip ? [pip ? 'Close picture-in-picture' : 'Debanded picture-in-picture', 'hotkeyPip']
                : ['Deband settings', 'hotkeyPanel'];
            b.title = `${does} (${formatCombo(settings[key])})${settings.enabled ? '' : ', debanding is off'}`;
            b.setAttribute('aria-label', b.title);
        }
    }

    // ------------------------------------------------------------------
    // Picture-in-picture
    //
    // The browser's own picture-in-picture shows the <video>, so without
    // debanding. Giving it a second <video> fed from the canvas doesn't help:
    // Chromium turns such a stream back into 8-bit YCbCr, which brought the
    // banding back, and fingerprinting protection (Tor/Mullvad) doesn't let a
    // canvas be captured. So this opens a window of its own (Document
    // Picture-in-Picture) and moves the video there with the canvas over it,
    // which works as it does on the page. The player goes on controlling its
    // <video>, which returns to its place when the window closes.
    //
    // Such a window only opens on a click or key press. Chromium says when
    // its own one opens, from the video's right-click menu say, and that
    // click still counts, so this one takes its place. Firefox doesn't tell
    // pages about its button, which stays as it is.
    // ------------------------------------------------------------------

    const PIP_CSS = `
html, body { height: 100%; margin: 0; overflow: hidden; background: #000; color: #fff; font: 13px/1.4 Roboto, Arial, system-ui, sans-serif; }
video {
    position: absolute !important; left: 0 !important; top: 0 !important; width: 100% !important; height: 100% !important;
    object-fit: contain !important;
}
.captions {
    position: absolute; left: 4%; right: 4%; bottom: 5%; text-align: center; white-space: pre-line; pointer-events: none;
    font-size: clamp(12px, 5.5vmin, 40px); transition: bottom 0.15s;
}
.captions span { padding: 0.1em 0.4em; background: rgba(8, 8, 8, 0.75); box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.bar {
    position: absolute; left: 0; right: 0; bottom: 0; display: flex; align-items: center; gap: 10px; padding: 24px 12px 8px;
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.75)); opacity: 0; transition: opacity 0.15s;
}
body:hover .bar, .bar:focus-within, .paused .bar { opacity: 1; }
body:hover .captions, .paused .captions { bottom: 52px; }
.bar button { flex: none; width: 32px; height: 32px; padding: 6px; border: 0; border-radius: 50%; background: transparent; color: inherit; cursor: pointer; }
.bar button:hover { background: rgba(255, 255, 255, 0.2); }
.bar svg { display: block; width: 20px; height: 20px; fill: currentColor; }
.bar input { flex: 1; min-width: 0; height: 20px; margin: 0; accent-color: #f03; cursor: pointer; }
.bar span { flex: none; font-variant-numeric: tabular-nums; }
:focus-visible { outline: 2px solid #3ea6ff; outline-offset: 1px; }
[hidden] { display: none !important; }
`;

    // Pages in a frame, such as embeds, can't open one
    const PIP = window === window.top && window.documentPictureInPicture || null;
    let pipOpening = false;

    // The player the video belongs to, which it leaves for the window
    const playerOf = () => (pip ? pip.player : video && video.closest('.html5-video-player'));

    function togglePip() {
        if (pip)
            pip.window.close(); // its pagehide brings the video back
        else
            openPip();
    }

    async function openPip() {
        if (!PIP || !video || pip || pipOpening)
            return;
        pipOpening = true;
        try {
            // About the area of 480x270 to begin with; browsers go on with
            // the size it was last given
            const ratio = video.videoWidth / video.videoHeight || 16 / 9;
            const width = Math.round(Math.sqrt(480 * 270 * ratio));
            // Chromium closes its own window for this one, but unless it is
            // closed first the page goes on seeing the video as in it
            if (document.pictureInPictureElement)
                await document.exitPictureInPicture().catch(() => {});
            const w = await PIP.requestWindow({ width, height: Math.round(width / ratio) });
            if (!video) {
                w.close();
                return;
            }
            movePip(w);
        } catch (e) {
            showNotice('YouTube Deband: can\'t open picture-in-picture: ' + e.message);
        } finally {
            pipOpening = false;
        }
    }

    // The browser's own picture-in-picture opened with the video
    let pipHinted = false;
    function takeOverPip() {
        if (!PIP || !settings.pip || !settings.enabled || pip || pipOpening)
            return;
        if (navigator.userActivation && navigator.userActivation.isActive)
            return openPip();
        // Opened from the browser's toolbar, say, so it can't be replaced
        if (!pipHinted)
            addMessage(`This picture-in-picture isn't debanded. ${settings.pipButton ? 'The PiP button in the player or ' : ''}${formatCombo(settings.hotkeyPip)} opens one that is.`, 8000,
                       { bottom: '80px', left: '24px', maxWidth: '360px', background: 'rgba(28, 28, 28, 0.95)' });
        pipHinted = true;
    }

    // Moves the video to the picture-in-picture window w, until that closes
    function movePip(w) {
        const v = video, doc = w.document, player = playerOf();
        const stop = new AbortController(), { signal } = stop;
        // Marks the video's place, and says there where it went
        const home = document.createComment('yt-deband-pip');
        v.before(home);
        const note = el('div', {
            textContent: 'Playing in picture-in-picture',
            style: {
                position: 'absolute', inset: '0', display: 'grid', placeItems: 'center', pointerEvents: 'none',
                background: '#000', color: '#aaa', font: '16px system-ui, sans-serif',
            },
        });
        (player || home.parentNode).prepend(note);

        const bar = pipControls(v, player, signal);
        const captions = el('div', { className: 'captions' });
        doc.title = document.title;
        doc.head.append(el('style', { textContent: PIP_CSS }));
        doc.body.append(v, captions, bar);
        pip = { window: w, video: v, player, home, note, stop };

        // YouTube goes on writing the captions on the page, in an element it
        // may add only once there are some
        let written = null;
        const copy = () => {
            const lines = written ? [...written.querySelectorAll('.caption-visual-line')].map((line) => line.textContent).filter((t) => t.trim()) : [];
            captions.replaceChildren(...(lines.length ? [el('span', { textContent: lines.join('\n') })] : []));
        };
        const observer = new MutationObserver(copy);
        const findCaptions = () => {
            const found = player && player.querySelector('#ytp-caption-window-container, .ytp-caption-window-container');
            if (found === written)
                return;
            observer.disconnect();
            written = found;
            if (written)
                observer.observe(written, { childList: true, subtree: true, characterData: true });
            copy();
        };
        findCaptions();
        v.addEventListener('timeupdate', findCaptions, { signal });
        signal.addEventListener('abort', () => observer.disconnect());

        watchDocument(doc);
        w.addEventListener('keydown', (e) => {
            if (!onHotkey(e))
                bar.onKey(e);
        }, true);
        w.addEventListener('resize', () => {
            syncBox();
            requestRender();
        });
        w.addEventListener('pagehide', returnPip, { once: true });
        attach(v);
        refreshPanel();
    }

    // Puts the video back in its place in the player
    function returnPip() {
        if (!pip)
            return;
        const { video: v, home, note, stop } = pip;
        pip = null;
        stop.abort();
        note.remove();
        // Unless YouTube has put it, or another one, there itself
        if (v.ownerDocument !== document && home.parentNode && !home.parentNode.querySelector('video'))
            home.before(v);
        home.remove();
        if (v.ownerDocument === document)
            attach(v);
        else
            detach();
        refreshPanel();
    }

    // Play, seek and the time, along the bottom of the window. Everything
    // goes through the <video>, whose player follows it.
    function pipControls(v, player, signal) {
        const PLAY = 'M8 5v14l11-7z', PAUSE = 'M6 5h4v14H6zM14 5h4v14h-4z';
        const play = el('button', { type: 'button', onclick: () => toggle() });
        const seek = el('input', { type: 'range', min: 0, step: 'any', 'aria-label': 'Seek', oninput: () => { v.currentTime = +seek.value; } });
        const time = el('span');
        const bar = el('div', { className: 'bar' }, play, seek, time);
        const toggle = () => (v.paused ? v.play().catch(() => {}) : v.pause());
        // Ads play as they do on the page, and live video has no end
        const seekable = () => isFinite(v.duration) && !(player && player.classList.contains('ad-showing'));
        const clock = (t) => {
            const [h, m, s] = [t / 3600, t / 60 % 60, t % 60].map(Math.floor);
            return (h ? `${h}:${String(m).padStart(2, '0')}` : m) + ':' + String(s).padStart(2, '0');
        };
        const refresh = () => {
            const does = v.paused ? 'Play' : 'Pause';
            if (play.title !== does) {
                play.title = does;
                play.setAttribute('aria-label', does);
                play.replaceChildren(svg(v.paused ? PLAY : PAUSE));
            }
            if (bar.parentNode)
                bar.parentNode.classList.toggle('paused', v.paused);
            seek.hidden = !seekable();
            time.hidden = !isFinite(v.duration);
            if (!time.hidden) {
                seek.max = v.duration;
                seek.value = v.currentTime;
                time.textContent = `${clock(v.currentTime)} / ${clock(v.duration)}`;
            }
        };
        for (const ev of ['play', 'pause', 'timeupdate', 'durationchange', 'seeking', 'loadedmetadata'])
            v.addEventListener(ev, refresh, { signal });
        queueMicrotask(refresh); // once it is in the window
        // YouTube's keys for the same
        bar.onKey = (e) => {
            if (e.ctrlKey || e.altKey || e.metaKey)
                return;
            const step = { ArrowLeft: -5, ArrowRight: 5, j: -10, l: 10 }[e.key];
            if (e.key === 'k' || (e.key === ' ' && e.target !== play))
                toggle();
            else if (step && seekable())
                v.currentTime = Math.min(Math.max(v.currentTime + step, 0), v.duration);
            else
                return;
            e.preventDefault();
        };
        return bar;
    }

    // ------------------------------------------------------------------
    // Codecs
    //
    // YouTube's player picks AV1, VP9 or H.264 from the formats a video's
    // player response lists. To make it pick another codec, the formats of
    // the other codecs are dropped from the response, if the video comes in
    // the wanted one; videos that don't, play as YouTube picks. A page's
    // first video comes in ytInitialPlayerResponse, later ones and reloads
    // from fetching /youtubei/v1/player. Ads don't come either way, so they
    // play as they would. (Hiding codecs from MediaSource.isTypeSupported
    // instead also hid them from the ads, which can't be told apart from the
    // video there, and a pre-roll ad without the codec stalled the player.)
    //
    // That has to happen in the page's own JavaScript world, which this
    // script doesn't run in (@inject-into content), so pageCodecs runs there
    // from a <script> element. The two halves talk over the DOM, which both
    // see: pageCodecs starts with the preferences below and gets them again in
    // a yt-deband-preferences event when they change, puts what a <video>
    // plays in its data-yt-deband-codec attribute with a yt-deband-codec
    // event, and reloads a video in place on a yt-deband-reload event.
    //
    // The preferred quality needs no steering: the player's own
    // setPlaybackQualityRange sets it, and pageCodecs calls that once a
    // video plays, and on a yt-deband-quality event when the preference
    // changes. No formats are dropped, so YouTube's quality menu stays whole
    // and a pick there holds for that video.
    // ------------------------------------------------------------------

    const CODECS = [['av1', 'AV1'], ['vp9', 'VP9'], ['h264', 'H.264']];
    // The player's quality levels that can be preferred, best first
    const QUALITIES = [
        ['highres', '4320p (8K)'], ['hd2880', '2880p (5K)'], ['hd2160', '2160p (4K)'], ['hd1440', '1440p'], ['hd1080', '1080p'], ['hd720', '720p'],
        ['large', '480p'], ['medium', '360p'], ['small', '240p'], ['tiny', '144p'],
    ];

    // Runs fn(...args) in the page's JavaScript world. fn goes over as
    // source, so it can only use its arguments. YouTube's CSP lets an inline
    // script added from a script run; Trusted Types, which YouTube enforces
    // in the page's world, want the source from a policy.
    let scriptPolicy = null;
    function runInPage(fn, ...args) {
        const source = `(${fn})(${args.map((a) => JSON.stringify(a)).join(', ')});`;
        const script = document.createElement('script');
        try {
            script.textContent = source;
        } catch (e) {
            scriptPolicy = scriptPolicy || trustedTypes.createPolicy('yt-deband', { createScript: (s) => s });
            script.textContent = scriptPolicy.createScript(source);
        }
        document.documentElement.append(script);
        script.remove();
    }

    // Steers YouTube's codec choice, sets the preferred quality and reports
    // what each player plays. Runs in the page's world (see runInPage).
    function pageCodecs(preferences, qualities) {
        const MS = window.MediaSource;
        if (!MS || window.ytDebandCodecs)
            return;
        window.ytDebandCodecs = true;
        const FAMILY = { av01: 'av1', vp9: 'vp9', vp09: 'vp9', avc1: 'h264', avc3: 'h264' };
        const SAMPLE = {
            av1: 'video/mp4; codecs="av01.0.08M.08"',
            vp9: 'video/webm; codecs="vp9"',
            h264: 'video/mp4; codecs="avc1.4d401f"',
        };
        // The codec a video MIME type names ('av1', 'vp9', 'h264' or 'other'
        // for VP8, HEVC...), or null for audio and types without codecs
        const family = (type) => {
            const m = /^\s*video\/[^;]*;.*codecs\s*=\s*"?\s*([a-z0-9]+)/i.exec(type);
            return m ? FAMILY[m[1].toLowerCase()] || 'other' : null;
        };
        const playable = {};
        const plays = (f) => (f in playable ? playable[f] : (playable[f] = MS.isTypeSupported(SAMPLE[f])));
        document.addEventListener('yt-deband-preferences', (e) => {
            preferences = JSON.parse(e.detail);
        });
        // The codecs a player response offers its video in
        const codecsIn = (response) => {
            const formats = (response && response.streamingData && response.streamingData.adaptiveFormats) || [];
            const has = new Set(formats.map((f) => family(f.mimeType)));
            return Object.keys(SAMPLE).filter((f) => has.has(f));
        };
        // Those codecs, and whether there are none though the video plays
        // and doesn't come from HLS: then the response isn't laid out the
        // way this reads it, and YouTube has likely changed it
        const offer = (response) => {
            const codecs = codecsIn(response);
            const ok = response && response.playabilityStatus && response.playabilityStatus.status === 'OK';
            const hls = response && response.streamingData && response.streamingData.hlsManifestUrl;
            return { codecs, unreadable: !codecs.length && !!ok && !hls };
        };
        let warned = false;
        // By video ID: the codecs it comes in, from before any were dropped,
        // and whether they were
        const seen = new Map();
        // Drops the formats of the codecs other than the one to steer to from
        // a player response, if the video comes in it and the browser plays
        // it: the one switched to for this video, else the preferred one.
        // Returns whether it dropped any.
        const steer = (response) => {
            try {
                const id = response && response.videoDetails && response.videoDetails.videoId;
                const { codecs, unreadable } = offer(response);
                if (id && unreadable) {
                    seen.set(id, { codecs, steered: false, unreadable });
                    if (!warned)
                        console.warn('[yt-deband] Can\'t find the video formats in YouTube\'s player response, so codecs can\'t be switched. YouTube may have changed it.');
                    warned = true;
                }
                if (!id || !codecs.length)
                    return false;
                const s = preferences.switched;
                const codec = s && s.video === id ? s.codec : preferences.codec;
                const steered = codecs.includes(codec) && plays(codec);
                seen.set(id, { codecs, steered });
                if (steered) {
                    const data = response.streamingData;
                    data.adaptiveFormats = data.adaptiveFormats.filter((f) => [null, codec].includes(family(f.mimeType)));
                }
                return steered;
            } catch (e) {
                return false;
            }
        };

        // The page's first video. Its inline script assigns this global,
        // which runs the setter. A content blocker may have trapped it
        // already (uBlock Origin prunes the ads from it that way), so an
        // earlier accessor is kept in the chain, not replaced.
        const prior = Object.getOwnPropertyDescriptor(window, 'ytInitialPlayerResponse');
        if (!prior || prior.configurable) {
            let initial = prior && !prior.get && !prior.set ? prior.value : undefined;
            Object.defineProperty(window, 'ytInitialPlayerResponse', {
                configurable: true,
                enumerable: true,
                get: () => (prior && prior.get ? prior.get.call(window) : initial),
                set: (v) => {
                    steer(v);
                    if (prior && prior.set)
                        prior.set.call(window, v);
                    else
                        initial = v;
                },
            });
        }
        // Later videos, and the same one again. A blocker's own fetch wrapper
        // may sit inside or outside this one; the response handed on looks
        // like the one fetched (url and all), so either way it still matches.
        const fetch = window.fetch;
        window.fetch = function (input) {
            const pending = fetch.apply(this, arguments);
            if (!/\/youtubei\/v1\/player\b/.test(input instanceof Request ? input.url : input))
                return pending;
            return pending.then((res) => res.clone().json().then((response) => {
                if (!steer(response))
                    return res;
                const steered = new Response(JSON.stringify(response), { status: res.status, statusText: res.statusText, headers: res.headers });
                Object.defineProperties(steered, {
                    url: { value: res.url },
                    type: { value: res.type },
                    redirected: { value: res.redirected },
                });
                return steered;
            }, () => res));
        };

        // What a MediaSource's video plays, on the <video> it is attached to
        // (by object URL; Safari can also attach it as srcObject)
        const urls = new WeakMap();
        // The player of a <video>, which it has left while it is in the
        // script's picture-in-picture window
        const players = new WeakMap();
        const playerOf = (v) => {
            const player = v.closest && v.closest('.html5-video-player');
            if (player)
                players.set(v, player);
            return player || players.get(v);
        };
        const videos = () => {
            const w = window.documentPictureInPicture && documentPictureInPicture.window;
            return [document, ...(w ? [w.document] : [])].flatMap((d) => [...d.querySelectorAll('video')]);
        };
        const createObjectURL = URL.createObjectURL;
        URL.createObjectURL = function (obj) {
            const url = createObjectURL.apply(this, arguments);
            if (obj instanceof MS)
                urls.set(obj, url);
            return url;
        };
        const report = (source, type) => {
            try {
                const f = family(type);
                const url = source && urls.get(source);
                const v = f && videos().find((e) => e.srcObject === source || (url && e.src === url));
                const player = v && playerOf(v);
                if (!player || !player.getVideoData)
                    return;
                const id = player.getVideoData().video_id;
                const known = seen.get(id) || { ...offer(player.getPlayerResponse && player.getPlayerResponse()), steered: false };
                v.setAttribute('data-yt-deband-codec', JSON.stringify({
                    codec: /codecs\s*=\s*"?\s*([^",]+)/i.exec(type)[1].trim(),
                    family: f,
                    video: id,
                    offered: known.codecs,
                    steered: known.steered,
                    unreadable: !!known.unreadable,
                    playable: Object.keys(SAMPLE).filter(plays),
                }));
                v.dispatchEvent(new Event('yt-deband-codec', { bubbles: true }));
            } catch (e) { /* only a report */ }
        };
        const owners = new WeakMap();
        const addSourceBuffer = MS.prototype.addSourceBuffer;
        MS.prototype.addSourceBuffer = function (type) {
            const buffer = addSourceBuffer.apply(this, arguments);
            owners.set(buffer, this);
            report(this, type);
            return buffer;
        };
        const changeType = window.SourceBuffer && SourceBuffer.prototype.changeType;
        if (changeType) {
            SourceBuffer.prototype.changeType = function (type) {
                changeType.apply(this, arguments);
                report(owners.get(this), type);
            };
        }

        // By player: the quality last set, as { video, wanted, level }
        const qualitySet = new WeakMap();
        // Sets a player to a quality, or the best below it if the video
        // doesn't reach it. Returns whether the player had levels yet.
        const setQuality = (player, wanted) => {
            const levels = player.getAvailableQualityLevels().filter((q) => q !== 'auto');
            if (!levels.length)
                return false;
            const within = (q) => qualities.includes(q) && qualities.indexOf(q) >= qualities.indexOf(wanted);
            const level = wanted === 'auto' ? 'auto'
                : wanted === 'highest' ? levels[0]
                : levels.find(within) || levels[levels.length - 1];
            player.setPlaybackQualityRange(level, level);
            qualitySet.set(player, { video: player.getVideoData().video_id, wanted, level });
            return true;
        };

        // Loads a player's video again where it was, so the player picks its
        // codec anew; a paused video stays paused
        const reload = (e) => {
            const player = playerOf(e.target);
            if (!player || !player.loadVideoById || player.classList.contains('ad-showing'))
                return;
            const data = player.getVideoData();
            const paused = player.getPlayerState() === 2;
            // Loading forgets a set quality, and YouTube would adapt again.
            // What was asked for goes back, not what it came to, which
            // another codec may not have offered more than.
            const set = qualitySet.get(player);
            const level = player.getPreferredQuality();
            const wanted = set && set.level === level ? set.wanted : level;
            player.loadVideoById(data.video_id, data.isLive ? undefined : player.getCurrentTime());
            if (wanted !== 'auto')
                e.target.addEventListener('playing', () => setQuality(player, wanted), { once: true });
            if (paused) {
                const since = performance.now();
                e.target.addEventListener('playing', () => {
                    if (performance.now() - since < 10000)
                        player.pauseVideo();
                }, { once: true });
            }
        };

        // The preferred quality, once per video so a pick in YouTube's menu
        // holds. Auto leaves the player alone, and so do ads and the previews
        // that play over thumbnails.
        const playing = (e) => {
            try {
                const player = playerOf(e.target);
                if (!player || !player.setPlaybackQualityRange || player.id === 'inline-preview-player' || player.classList.contains('ad-showing'))
                    return;
                const set = qualitySet.get(player);
                const wanted = preferences.quality;
                if (wanted !== 'auto' && !(set && set.video === player.getVideoData().video_id))
                    setQuality(player, wanted);
            } catch (err) { /* plays as YouTube picks */ }
        };
        // A new preference applies to the video at once, or after its ad
        const quality = (e) => {
            try {
                const player = playerOf(e.target);
                if (!player || !player.setPlaybackQualityRange)
                    return;
                qualitySet.delete(player);
                if (!player.classList.contains('ad-showing'))
                    setQuality(player, preferences.quality);
            } catch (err) { /* plays as YouTube picks */ }
        };
        const listen = (doc) => {
            doc.addEventListener('yt-deband-reload', reload);
            doc.addEventListener('playing', playing, true);
            doc.addEventListener('yt-deband-quality', quality);
        };
        listen(document);
        // Also in the picture-in-picture window, before the video gets there
        if (window.documentPictureInPicture)
            documentPictureInPicture.addEventListener('enter', (e) => listen(e.window.document));
    }

    // The codec switched to for one video, as { video, codec }. In
    // sessionStorage it outlives a reload of the page.
    let switched = null;
    try {
        switched = JSON.parse(sessionStorage.getItem(SWITCH_KEY));
    } catch (e) { /* storage blocked */ }
    function switchTo(to) {
        switched = to;
        try {
            if (to)
                sessionStorage.setItem(SWITCH_KEY, JSON.stringify(to));
            else
                sessionStorage.removeItem(SWITCH_KEY);
        } catch (e) { /* storage blocked */ }
        tellPage();
    }

    const preferences = () => ({ codec: settings.codec, quality: settings.quality, switched });
    // As JSON, since objects don't pass between the two worlds everywhere
    function tellPage() {
        document.dispatchEvent(new CustomEvent('yt-deband-preferences', { detail: JSON.stringify(preferences()) }));
    }

    try {
        runInPage(pageCodecs, preferences(), QUALITIES.map(([q]) => q));
    } catch (e) {
        console.error('[yt-deband] codec and quality switching unavailable:', e);
    }

    // What the main <video> plays, as pageCodecs put it: { codec (as in its
    // MIME type), family ('av1', 'vp9', 'h264', 'other'), video (ID),
    // offered and playable (codec families), steered (whether formats were
    // dropped), unreadable (whether the player response listed no formats
    // though the video plays) }, or null
    function codecInfo() {
        try {
            return video && JSON.parse(video.getAttribute('data-yt-deband-codec'));
        } catch (e) {
            return null;
        }
    }

    // The codec just switched to ('auto' for YouTube's pick), until the
    // player reports its new one
    let codecSwitching = null;

    // Plays this video in another codec, where it was. Only this video: the
    // next plays in the preferred codec.
    function switchCodec(codec) {
        const info = codecInfo();
        if (!info || info.family === codec)
            return;
        switchTo({ video: info.video, codec });
        codecSwitching = codec;
        video.dispatchEvent(new Event('yt-deband-reload', { bubbles: true }));
        refreshPanel();
    }

    // A new preferred codec drops a switch and applies to this video at once:
    // it reloads in that codec if it comes in it, or, if not (or Auto) and
    // it was steered, in what YouTube picks
    function codecPreferenceChanged() {
        switchTo(null);
        const info = codecInfo();
        if (!info)
            return;
        const codec = settings.codec;
        const to = info.offered.includes(codec) && info.playable.includes(codec) ? codec : null;
        if (to ? info.family !== to : info.steered) {
            codecSwitching = to || 'auto';
            video.dispatchEvent(new Event('yt-deband-reload', { bubbles: true }));
        }
    }

    // What the video says of itself, in the document it is in
    function watchDocument(doc) {
        doc.addEventListener('yt-deband-codec', (e) => {
            if (e.target !== video)
                return;
            codecSwitching = null;
            refreshPanel();
        }, true);
        // The player changes the <video>'s size when it changes quality
        doc.addEventListener('resize', (e) => {
            if (e.target === video)
                refreshPanel();
        }, true);
        // A video starting to load or play needn't wait for followVideo's timer
        for (const ev of ['loadedmetadata', 'playing'])
            doc.addEventListener(ev, followVideo, true);
    }
    watchDocument(document);

    // The player's <video>. YouTube keeps the players of pages gone from in
    // the document, hidden, such as a watch page's behind Shorts, so it is
    // the largest one shown, or the first while none is. If YouTube renames
    // the player's classes, the largest video on the page that has a picture,
    // so debanding outlives the selectors (small ones are thumbnails' hover
    // previews).
    function findVideo() {
        const largest = (videos, minArea) => {
            let best = null, bestArea = minArea;
            for (const e of videos) {
                const box = e.getBoundingClientRect();
                const area = box.width * box.height;
                if (area >= bestArea) {
                    best = e;
                    bestArea = area;
                }
            }
            return best;
        };
        const players = [...document.querySelectorAll('video.html5-main-video, #movie_player video')];
        if (players.length)
            return largest(players.filter((e) => !e.closest('#inline-preview-player')), 1) || players[0];
        return largest([...document.querySelectorAll('video')].filter((e) => e.readyState >= 1), 320 * 180);
    }

    // YouTube is a single page app and may swap the <video> element
    function followVideo() {
        // YouTube has put the video, or another one, back in the player
        if (pip && (pip.video.ownerDocument === document || (pip.home.parentNode && pip.home.parentNode.querySelector('video'))))
            pip.window.close();
        const v = pip ? pip.video : findVideo();
        if (v !== video) {
            if (v)
                attach(v);
            else
                detach();
        } else if (contextLost) {
            // The browser may not give the context back; try a new canvas
            if (performance.now() - contextLost > 5000)
                attach(video);
        } else if (video && !debander && !creating && settings.enabled && !status.startsWith('Error')) {
            createDebander();
        }
    }
    setInterval(() => {
        ensurePlayerButton();
        followVideo();
    }, 1000);

    // ------------------------------------------------------------------
    // Ambient mode
    //
    // YouTube's Ambient mode isn't drawn from the video: it draws the
    // current storyboard thumbnail, blurred and at 40% over the page's
    // background, into a canvas about 110x75 pixels, crossfades it in over
    // the previous one (a second canvas behind it), and has the browser
    // stretch the pair over an area 1.5 to 2 times the player's. That
    // stretch is bilinear and rounded to 8 bits, so the faint gradients come
    // out as wide steps with creases between them.
    //
    // This redraws the pair onto a canvas of its own at the screen's
    // resolution: a cubic B-spline upscale (smooth, without bilinear's
    // creases) and the crossfade worked out in float, then dithered to 8
    // bits. YouTube's canvases stay where they are, hidden, and keep being
    // read. Reading them needs them untainted, so the storyboard images are
    // loaded with CORS, which i.ytimg.com allows, from the page's world.
    // ------------------------------------------------------------------

    // Runs in the page's world (see runInPage). Loads storyboard images with
    // CORS, and fires yt-deband-ambient on a canvas of an Ambient mode pair
    // whenever it is drawn on. A pair is recognized by its first blurred
    // draw or draw of a storyboard, and its parent is marked.
    function pageAmbient() {
        if (window.ytDebandAmbient || !window.CanvasRenderingContext2D)
            return;
        window.ytDebandAmbient = true;
        const STORYBOARD = /^(https?:)?\/\/i\d*\.ytimg\.com\/sb\//;
        const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        if (src && src.set && src.configurable) {
            // Should a storyboard ever refuse CORS, it loads as before, and
            // that Ambient mode stays YouTube's own
            const retried = new WeakSet();
            Object.defineProperty(HTMLImageElement.prototype, 'src', {
                configurable: true,
                enumerable: src.enumerable,
                get: src.get,
                set(v) {
                    try {
                        if (this.crossOrigin === null && STORYBOARD.test(String(v))) {
                            this.crossOrigin = 'anonymous';
                            this.addEventListener('error', () => {
                                if (retried.has(this))
                                    return;
                                retried.add(this);
                                this.removeAttribute('crossorigin');
                                src.set.call(this, v);
                            }, { once: true });
                        }
                    } catch (e) { /* loads as YouTube asked */ }
                    src.set.call(this, v);
                },
            });
        }

        const BLUR = /^blur\((?!0(px)?\))/;
        const pairs = new WeakSet();
        const pending = new Set();
        const flush = () => {
            for (const c of pending)
                c.dispatchEvent(new Event('yt-deband-ambient', { bubbles: true }));
            pending.clear();
        };
        const drawn = (ctx, canMark, source) => {
            const c = ctx.canvas;
            if (!pairs.has(c)) {
                if (!canMark || !c.parentElement)
                    return;
                const storyboard = source instanceof HTMLImageElement && STORYBOARD.test(source.src);
                if (!storyboard && !BLUR.test(ctx.filter || ''))
                    return;
                for (const s of c.parentElement.children) {
                    if (s instanceof HTMLCanvasElement)
                        pairs.add(s);
                }
                c.parentElement.setAttribute('data-yt-deband-ambient', '');
            }
            if (!pending.size)
                queueMicrotask(flush);
            pending.add(c);
        };
        const P = CanvasRenderingContext2D.prototype;
        for (const [name, canMark] of [['drawImage', true], ['fillRect', true], ['clearRect', false], ['putImageData', false]]) {
            const f = P[name];
            P[name] = function (source) {
                const result = f.apply(this, arguments);
                try {
                    drawn(this, canMark, source);
                } catch (e) { /* only a notice */ }
                return result;
            };
        }
    }

    try {
        runInPage(pageAmbient);
    } catch (e) {
        console.error('[yt-deband] Ambient mode smoothing unavailable:', e);
    }

    // GLSL ES 1.00, which WebGL2 runs too. Samples a premultiplied pair with
    // a cubic B-spline from 16 nearest texels (8-bit textures may filter
    // with only 8 bits of weight), crossfades it the way the browser
    // composites it, and dithers to 8 bits. Exact code values, such as the
    // flat background around the glow, come out unchanged.
    const AMBIENT_VS = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;
    const AMBIENT_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_back, u_front;
uniform vec2 u_size, u_out;
uniform float u_opBack, u_opFront;

vec4 texel(sampler2D t, vec2 i) {
    return texture2D(t, (clamp(i, vec2(0.0), u_size - 1.0) + 0.5) / u_size);
}
vec4 row(sampler2D t, vec2 i, vec4 wx) {
    return texel(t, i + vec2(-1.0, 0.0)) * wx.x + texel(t, i) * wx.y +
           texel(t, i + vec2(1.0, 0.0)) * wx.z + texel(t, i + vec2(2.0, 0.0)) * wx.w;
}
vec4 bspline(sampler2D t, vec2 p) {
    vec2 q = p - 0.5;
    vec2 i = floor(q);
    vec2 f = q - i, f2 = f * f, f3 = f2 * f;
    vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
    vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
    vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
    vec2 w3 = f3 / 6.0;
    vec4 wx = vec4(w0.x, w1.x, w2.x, w3.x);
    return row(t, i + vec2(0.0, -1.0), wx) * w0.y + row(t, i, wx) * w1.y +
           row(t, i + vec2(0.0, 1.0), wx) * w2.y + row(t, i + vec2(0.0, 2.0), wx) * w3.y;
}
void main() {
    // The canvases' top row is texture row 0
    vec2 p = vec2(gl_FragCoord.x, u_out.y - gl_FragCoord.y) * u_size / u_out;
    vec4 c = vec4(0.0);
    if (u_opBack > 0.0)
        c = bspline(u_back, p) * u_opBack;
    if (u_opFront > 0.0) {
        vec4 f = bspline(u_front, p) * u_opFront;
        c = f + c * (1.0 - f.a);
    }
    float a = floor(c.a * 255.0 + 0.5) / 255.0;
    float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    gl_FragColor = vec4(min(floor(c.rgb * 255.0 + n) / 255.0, vec3(a)), a);
}`;
    // The glow covers up to twice the player each way, so a big screen in
    // theater mode would make a canvas of 8 MP and more. Past this many
    // pixels it renders at a lower resolution and the browser scales it up;
    // the content is so smooth that this loses next to nothing.
    // Fastest has it render far fewer, and update its crossfade less often.
    const AMBIENT_MAX_PIXELS = 4e6;
    const AMBIENT_FASTEST_PIXELS = 4e5;

    const AMBIENT_CONTEXT = {
        alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
        preserveDrawingBuffer: false,
    };

    // One Ambient mode pair and the canvas drawn in its place
    class AmbientView {
        constructor(inner) {
            this.inner = inner;
            [this.back, this.front] = [...inner.children].filter((e) => e.tagName === 'CANVAS');
            this.canvas = document.createElement('canvas');
            this.canvas.className = 'yt-deband-ambient';
            Object.assign(this.canvas.style, { position: 'absolute', pointerEvents: 'none', display: 'none', margin: '0' });
            const gl = this.canvas.getContext('webgl2', AMBIENT_CONTEXT) || this.canvas.getContext('webgl', AMBIENT_CONTEXT);
            if (!gl)
                throw new Error('WebGL is not available');
            this.gl = gl;
            this.program = startProgram(gl, AMBIENT_VS, AMBIENT_FS);
            this.textures = [0, 1].map((unit) => {
                const tex = gl.createTexture();
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
                return tex;
            });
            gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
            gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
            this.canvas.addEventListener('webglcontextlost', () => this.destroy());

            inner.after(this.canvas);
            this.raf = null;
            this.timer = null;
            this.placed = false;
            // YouTube sets the pair's size and scale in its inline style;
            // resizing the page or the player resizes it
            const replace = () => {
                this.placed = false;
                this.request();
            };
            this.observers = [new ResizeObserver(replace), new MutationObserver(replace)];
            this.observers[0].observe(inner);
            this.observers[1].observe(inner, { attributes: true, attributeFilter: ['style'] });
        }

        // Draws on the next frame; changed says the pair or its box did,
        // rather than only the crossfade moving on
        request(changed = true) {
            if (changed)
                this.changed = true;
            if (this.raf === null && this.gl)
                this.raf = requestAnimationFrame(() => {
                    this.raf = null;
                    this.draw();
                });
        }

        // Shows this canvas instead of YouTube's pair, or the pair again
        show(on) {
            this.canvas.style.display = on ? 'block' : 'none';
            // Only on a change: the style observer would draw again
            const visibility = on ? 'hidden' : '';
            if (this.inner.style.visibility !== visibility)
                this.inner.style.visibility = visibility;
        }

        // Lays the canvas over the pair's box, edges on device pixels, and
        // sizes it to the screen's pixels there. Returns false if the pair
        // isn't laid out.
        place() {
            const rect = this.inner.getBoundingClientRect();
            if (rect.width < 1 || rect.height < 1)
                return false;
            const c = this.canvas;
            // The origin the canvas is positioned from
            Object.assign(c.style, { display: 'block', left: '0px', top: '0px' });
            const origin = c.getBoundingClientRect();
            const dpr = devicePixels || window.devicePixelRatio || 1;
            const [l, t, r, b] = [rect.left, rect.top, rect.right, rect.bottom].map((v) => Math.round(v * dpr) / dpr);
            const most = settings.algo === 'fastest' ? AMBIENT_FASTEST_PIXELS : AMBIENT_MAX_PIXELS;
            const scale = Math.min(1, Math.sqrt(most / ((r - l) * (b - t) * dpr * dpr)));
            Object.assign(c.style, {
                left: l - origin.left + 'px', top: t - origin.top + 'px',
                width: r - l + 'px', height: b - t + 'px',
                filter: getComputedStyle(this.inner).filter,
            });
            const w = Math.max(1, Math.round((r - l) * dpr * scale));
            const h = Math.max(1, Math.round((b - t) * dpr * scale));
            if (c.width !== w || c.height !== h) {
                c.width = w;
                c.height = h;
            }
            this.placed = true;
            return true;
        }

        draw() {
            if (!this.gl)
                return;
            const ready = settings.enabled && settings.ambient && this.inner.isConnected &&
                          this.back.width > 0 && this.back.height > 0 &&
                          this.front.width === this.back.width && this.front.height === this.back.height;
            // YouTube's pair stays while the shader compiles
            const waiting = ready && !programDone(this.gl, this.program);
            if (waiting)
                this.request(false);
            if (!ready || waiting || (!this.placed && !this.place()))
                return this.show(false);
            const gl = this.gl;
            const opacity = (e) => parseFloat(getComputedStyle(e).opacity);
            const opFront = opacity(this.front);
            // An opaque front covers the back
            const opBack = opFront < 1 ? opacity(this.back) : 0;
            // Follow the crossfade to its end, drawing only when it moves (it
            // may go in steps, and displays may refresh far faster)
            if (this.front.getAnimations().length) {
                if (settings.algo !== 'fastest')
                    this.request(false);
                else if (this.timer === null)
                    this.timer = setTimeout(() => {
                        this.timer = null;
                        this.request(false);
                    }, OVERLAY_INTERVAL);
            }
            const same = !this.changed && opFront === this.opFront && opBack === this.opBack;
            this.changed = false;
            this.opFront = opFront;
            this.opBack = opBack;
            if (same)
                return;
            let loc;
            try {
                ({ loc } = finishProgram(gl, this.program));
            } catch (e) {
                console.info('[yt-deband] Ambient mode left as YouTube draws it:', e.message);
                return this.destroy();
            }
            try {
                [this.back, this.front].forEach((source, unit) => {
                    gl.activeTexture(gl.TEXTURE0 + unit);
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
                });
            } catch (e) {
                // Tainted: something drawn on it came without CORS. That
                // stays so for the canvas's life, so the pair stays YouTube's.
                console.info('[yt-deband] Can\'t read this Ambient mode, leaving it as YouTube draws it:', e.message);
                return this.destroy();
            }
            gl.viewport(0, 0, this.canvas.width, this.canvas.height);
            gl.useProgram(this.program.prog);
            gl.uniform1i(loc.u_back, 0);
            gl.uniform1i(loc.u_front, 1);
            gl.uniform2f(loc.u_size, this.back.width, this.back.height);
            gl.uniform2f(loc.u_out, this.canvas.width, this.canvas.height);
            gl.uniform1f(loc.u_opBack, opBack);
            gl.uniform1f(loc.u_opFront, opFront);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            this.show(true);
        }

        // Gives the pair back for good (until YouTube makes a new one)
        destroy() {
            if (!this.gl)
                return;
            if (this.raf !== null)
                cancelAnimationFrame(this.raf);
            clearTimeout(this.timer);
            for (const o of this.observers)
                o.disconnect();
            this.show(false);
            this.canvas.remove();
            const lose = this.gl.getExtension('WEBGL_lose_context');
            this.gl = null;
            if (lose)
                lose.loseContext();
        }
    }

    // By the pair's parent: its view, or null where it couldn't be set up
    const ambientViews = new Map();
    // Each WebGL context counts against the browser's limit (16 in
    // Chromium), and pages normally have one Ambient mode
    const AMBIENT_MAX_VIEWS = 4;

    function ambientDrawn(inner) {
        if (!settings.enabled || !settings.ambient || !inner || !inner.isConnected)
            return;
        let view = ambientViews.get(inner);
        if (view === undefined) {
            pruneAmbient();
            const pair = [...inner.children].filter((e) => e.tagName === 'CANVAS');
            if (ambientViews.size >= AMBIENT_MAX_VIEWS || pair.length !== 2 || !inner.parentElement ||
                !pair.every((c) => c.style.position === 'absolute'))
                return;
            try {
                view = new AmbientView(inner);
            } catch (e) {
                console.info('[yt-deband] Ambient mode left as YouTube draws it:', e.message);
                view = null;
            }
            ambientViews.set(inner, view);
        }
        if (view)
            view.request();
    }

    // Drops the views of pairs YouTube has taken off the page
    function pruneAmbient() {
        for (const [inner, view] of ambientViews) {
            if (!inner.isConnected) {
                if (view)
                    view.destroy();
                ambientViews.delete(inner);
            }
        }
    }

    // Settings changed: show or hide every view, and take on pairs drawn
    // while it was off
    function refreshAmbient() {
        pruneAmbient();
        for (const inner of document.querySelectorAll('[data-yt-deband-ambient]'))
            ambientDrawn(inner);
        for (const view of ambientViews.values()) {
            if (view) {
                view.placed = false; // Fastest renders it smaller
                view.request();
            }
        }
    }

    document.addEventListener('yt-deband-ambient', (e) => ambientDrawn(e.target.parentElement), true);
    setInterval(pruneAmbient, 5000);

    // ------------------------------------------------------------------
    // Settings panel (built with DOM calls: YouTube enforces Trusted Types,
    // so innerHTML is not allowed)
    // ------------------------------------------------------------------

    let panel = null;

    function el(tag, props, ...children) {
        const e = document.createElement(tag);
        if (props) {
            for (const [k, v] of Object.entries(props)) {
                if (k === 'style')
                    Object.assign(e.style, v);
                else if (k.startsWith('on'))
                    e.addEventListener(k.slice(2), v);
                else if (k === 'role' || k.startsWith('aria-'))
                    e.setAttribute(k, v);
                else
                    e[k] = v;
            }
        }
        for (const c of children)
            e.append(c);
        return e;
    }

    // An icon from one path, 24 units each way
    function svg(d) {
        const NS = 'http://www.w3.org/2000/svg';
        const s = document.createElementNS(NS, 'svg');
        s.setAttribute('viewBox', '0 0 24 24');
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', d);
        s.append(path);
        return s;
    }

    function applySetting(key, value) {
        applySettings({ [key]: value });
    }

    function applySettings(values) {
        const { codec, quality } = settings;
        Object.assign(settings, values);
        saveSettings();
        tellPage();
        // Only if they are new: resetting or importing the same ones leaves
        // a pick made for this video alone
        if (settings.codec !== codec)
            codecPreferenceChanged();
        if (settings.quality !== quality && video)
            video.dispatchEvent(new Event('yt-deband-quality', { bubbles: true }));
        settingsChanged((key) => key in values);
    }

    // Puts settings changed here or in another tab into effect; changed(key)
    // says whether one was. The codec and quality of the video playing only
    // follow a change made here.
    function settingsChanged(changed) {
        if (changed('enabled') || changed('ambient') || changed('algo'))
            refreshAmbient();
        // A canvas keeps its first context, so another backend, or going to or
        // from Fastest's transparent one, needs a new one. Picking a renderer
        // again also retries one that failed.
        if (video && (changed('backend') || overlay !== (settings.algo === 'fastest')))
            attach(video);
        else if (changed('algo'))
            load.reset();
        if (video && sparse !== wantsSparse())
            pickTiming();
        if (changed('enabled'))
            enabledChanged();
        refreshPanel();
        schedule();
        requestRender();
    }

    const presetValues = (s) => Object.fromEntries(PRESET_KEYS.map((k) => [k, s[k]]));
    const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

    // A list in words whose lines only break between its items
    const inOneLine = (items) => items.map((s) => s.replace(/ /g, '\u00a0')).join(', ');
    // The four deband parameters in words, marking the ones nothing set
    const inWords = (values) => inOneLine(PRESET_KEYS.map((k) => {
        const v = values[k] ?? DEFAULTS[k];
        return (k === 'iterations' ? `${v} iteration${v === 1 ? '' : 's'}` : `${k} ${v}`) + (k in values ? '' : ' (default)');
    }));

    // The preset the deband parameters come from: the one picked last while
    // they still match it, otherwise the first that matches, or null
    function activePreset() {
        const all = FACTORY_PRESETS.concat(customPresets);
        const matches = (p) => PRESET_KEYS.every((k) => p[k] === settings[k]);
        return all.find((p) => p.name === settings.preset && matches(p)) || all.find(matches) || null;
    }

    function applyPreset(name) {
        const p = FACTORY_PRESETS.concat(customPresets).find((q) => q.name === name);
        if (p)
            applySettings(Object.assign({ preset: p.name }, presetValues(p)));
    }

    // Keeps presets as the user's, each replacing theirs with the same name
    // in any case
    function keepPresets(presets) {
        for (const p of presets) {
            const preset = Object.assign({ name: p.name }, presetValues(p));
            const i = customPresets.findIndex((q) => sameName(q.name, p.name));
            if (i >= 0)
                customPresets[i] = preset;
            else
                customPresets.push(preset);
        }
        savePresets();
        refreshPanel();
    }

    // Saves the current deband parameters as one of the user's presets.
    // Returns whether that replaced one.
    function savePreset(name) {
        const replaces = customPresets.some((p) => sameName(p.name, name));
        keepPresets([Object.assign({}, settings, { name })]);
        applySettings({ preset: name });
        return replaces;
    }

    function deletePreset(name) {
        customPresets = customPresets.filter((p) => p.name !== name);
        savePresets();
        refreshPanel();
    }

    // One line of mpv.conf as [[option, value or null]], following mpv's
    // options/parse_configfile.c: # starts a comment outside quotes, values
    // may be "quoted", 'quoted' or %length%quoted. A command line gives each
    // of its flags, whatever program or files it names.
    function mpvLineOptions(line) {
        line = line.trim();
        if (!/^(?:#|[a-z][\w-]*\s*(?:=|#|$))/i.test(line) && /(?:^|\s)["']?--?[a-z]/i.test(line)) {
            const options = [];
            // Split into words as a shell does, with quotes anywhere in them
            for (const word of line.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)) {
                const arg = word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2');
                if (arg === '--' || arg.startsWith('#'))
                    break; // only files, or a comment, from here on
                const flag = /^--?([a-z][\w-]*)(?:=(.*))?$/i.exec(arg);
                if (flag)
                    options.push([flag[1], flag[2] ?? null]);
            }
            return options;
        }
        const m = /^([\w-]+)\s*(?:=\s*(?:"([^"]*)"\s*(?:#.*)?|'([^']*)'\s*(?:#.*)?|%(\d+)%(.*)|(.*))|(?:#.*)?)$/.exec(line);
        if (!m)
            return []; // blank, a comment or not an option
        let value = m[2] ?? m[3] ?? null;
        if (m[4] !== undefined)
            value = m[5].slice(0, +m[4]);
        else if (m[6] !== undefined)
            value = m[6].split('#')[0].trim(); // unquoted: up to the comment
        return [[m[1], value]];
    }

    // Profiles that come with mpv (etc/builtin.conf). None of them sets a
    // deband option or a shader.
    const MPV_PROFILES = ['default', 'pseudo-gui', 'builtin-pseudo-gui', 'libmpv', 'encoding', 'fast', 'high-quality',
                          'gpu-hq', 'low-latency', 'sw-fast', 'osd-box', 'sub-box', 'box'];

    // Reads mpv.conf text or a command line the way mpv would at startup,
    // without changing anything. Returns
    //   changes   settings the top level gives, with the profiles it applies:
    //             deband=yes, the four deband-* values, vo (gpu or gpu-next as
    //             the mode; Fast and Fastest count as gpu-next and stay) and
    //             glsl-shaders (a CfL shader as the chroma upscaling)
    //   found     the same in words
    //   profiles  every profile that sets deband-* values, with the four it
    //             ends up with: [{ name, iterations, threshold, range, grain,
    //             about }]
    //   more      whether one of those also sets vo or shaders
    //   notes     what was left out, and why
    // Text that sets any deband-* value gets mpv's defaults for the others.
    function readMpvOptions(text) {
        const notes = new Set();
        const top = [];
        const profiles = new Map();
        let section = top;
        for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
            const header = /^\s*\[([^\]]*)\]\s*(?:#.*)?$/.exec(line);
            if (header) {
                const name = header[1];
                section = !name || name === 'default' ? top : profiles.get(name) || [];
                if (section !== top)
                    profiles.set(name, section);
                continue;
            }
            for (let [name, value] of mpvLineOptions(line)) {
                // no-name stands for name=no
                if (name.startsWith('no-') && value === null) {
                    name = name.slice(3);
                    value = 'no';
                }
                // mpv leaves out values it can't take, so the ones before stay
                const skip = (takes) => notes.add(`Skipped ${name}${value === null ? '' : '=' + value}: mpv takes ${takes}.`);
                const param = /^deband-(iterations|threshold|range|grain)$/.exec(name);
                if (param) {
                    const [lo, hi] = LIMITS[param[1]];
                    const v = value ? Number(value) : NaN;
                    if (!inLimits(param[1], v)) {
                        skip(`a ${param[1] === 'iterations' ? 'whole ' : ''}number from ${lo} to ${hi}`);
                        continue;
                    }
                    value = v;
                } else if (name === 'deband' && ![null, 'yes', 'no'].includes(value)) {
                    skip('yes or no');
                    continue;
                } else if (name === 'include' && value) {
                    notes.add(`Can't open include=${value} from here. If it sets deband options, paste its lines in place of that one.`);
                }
                section.push([name, value]);
            }
        }

        // What a list of options sets, through the profiles it applies
        const read = (options, to = { values: {}, shaders: null }, within = []) => {
            for (const [name, value] of options) {
                if (name === 'deband') {
                    to.enabled = value !== 'no';
                } else if (name.startsWith('deband-') && PRESET_KEYS.includes(name.slice(7))) {
                    to.values[name.slice(7)] = value;
                } else if (value === null) {
                    if (name === 'glsl-shaders-clr')
                        to.shaders = [];
                } else if (name === 'vo') {
                    to.vo = value.split(',')[0].trim();
                } else if (name === 'glsl-shaders') {
                    // Paths are separated by ; on Windows and : elsewhere
                    to.shaders = value.split(/;|:(?![\\/])/).map((s) => s.trim()).filter(Boolean);
                } else if (/^glsl-shaders?(-append|-add)?$/.test(name)) {
                    to.shaders = (to.shaders || []).concat(value);
                } else if (name === 'glsl-shaders-pre') {
                    to.shaders = [value].concat(to.shaders || []);
                } else if (name === 'glsl-shaders-remove') {
                    to.shaders = (to.shaders || []).filter((s) => s !== value);
                } else if (name === 'glsl-shaders-toggle') {
                    to.shaders = (to.shaders || []).includes(value) ? to.shaders.filter((s) => s !== value) : (to.shaders || []).concat(value);
                } else if (name === 'profile') {
                    for (const p of value.split(',').map((s) => s.trim()).filter(Boolean)) {
                        if (profiles.has(p) && !within.includes(p))
                            read(profiles.get(p), to, within.concat(p));
                        else if (!profiles.has(p) && !MPV_PROFILES.includes(p))
                            notes.add(`Profile ${p} is applied but isn't in this text.`);
                    }
                }
            }
            return to;
        };
        const base = read(top);
        const changes = {};
        const found = [];
        // deband=no is left out: an mpv.conf often has it at the top with an
        // auto profile turning debanding back on for some videos (streams,
        // say), which can't be told apart here
        if (base.enabled) {
            changes.enabled = true;
            found.push('Debanding on');
        } else if (base.enabled === false) {
            notes.add('Left out deband=no; the switch at the top of this panel turns debanding off.');
        }
        if (Object.keys(base.values).length) {
            Object.assign(changes, presetValues(DEFAULTS), base.values);
            found.push(inWords(base.values));
        }
        if (base.vo === 'gpu' || base.vo === 'gpu-next') {
            const stays = base.vo === 'gpu-next' && { fast: 'Fast', fastest: 'Fastest' }[settings.algo];
            changes.algo = stays ? settings.algo : base.vo;
            found.push(stays ? `Mode stays ${stays}, which counts as gpu-next` : `Mode ${base.vo}`);
        }
        if (base.shaders) {
            const cfl = base.shaders.map((s) => /CfL_Prediction(_Lite)?\.glsl$/i.exec(s)).find(Boolean);
            changes.chroma = !cfl ? 'browser' : cfl[1] ? 'cfl-lite' : 'cfl';
            found.push('Chroma upscaling ' + (cfl ? (cfl[1] ? 'CfL Lite' : 'CfL') : 'Browser, as no CfL shader is loaded'));
        }

        // Applying a profile puts its values over the top level's
        const presets = [];
        let more = false;
        for (const [name, options] of profiles) {
            const own = read(options, undefined, [name]);
            if (!name.trim() || !Object.keys(own.values).length)
                continue;
            const values = Object.assign({}, base.values, own.values);
            presets.push(Object.assign({ name: name.trim(), about: inWords(values) }, presetValues(DEFAULTS), values));
            more = more || !!own.vo || !!own.shaders;
        }
        return { changes, found, profiles: presets, more, notes: [...notes] };
    }

    // The debanding settings as mpv.conf lines, which readMpvOptions() reads
    // back: the ones in effect, then the user's presets as profiles
    function mpvConfig() {
        const values = (p) => PRESET_KEYS.map((k) => `deband-${k}=${p[k]}`);
        // Starting with [default], they aren't taken as part of a profile
        // when pasted after one
        const lines = ['# From YouTube Deband', '[default]', 'deband=yes', ...values(settings),
                       `vo=${settings.algo === 'gpu' ? 'gpu' : 'gpu-next'}`];
        if (settings.chroma !== 'browser' && !settings.algo.startsWith('fast'))
            lines.push(`glsl-shaders-append=~~/CfL_Prediction${settings.chroma === 'cfl-lite' ? '_Lite' : ''}.glsl`);
        for (const p of customPresets)
            lines.push('', `[${p.name.replace(/[[\]]/g, '')}]`, ...values(p));
        return lines.join('\n') + '\n';
    }

    // The settings with a set of options: [value, name, what it does]
    const CHOICES = {
        algo: [
            ['gpu-next', 'gpu-next', 'mpv\'s default: vo=gpu-next debanding (libplacebo).'],
            ['gpu', 'gpu', 'mpv\'s older vo=gpu debanding shader.'],
            ['fast', 'Fast', 'For weak GPUs: gpu-next in a single pass, a fraction of the GPU work, nearly the same result.'],
            ['fastest', 'Fastest', 'Only if Fast stutters: the browser plays the video itself, under a small overlay of changes. That trails the video, so moving scenes keep some banding or show ghosting. Coarser grain.'],
        ],
        chroma: [
            ['browser', 'Browser', 'The browser\'s own chroma upscaling, usually bilinear: color bleeds a little over sharp edges.'],
            ['cfl', 'CfL', 'Chroma from Luma prediction: sharper color edges, as with mpv\'s CfL_Prediction.glsl.'],
            ['cfl-lite', 'CfL Lite', 'CfL_Prediction_Lite.glsl: fewer samples and no smoothing pass. A bit cheaper.'],
        ],
        codec: [
            ['auto', 'Auto', 'YouTube\'s own pick, usually AV1 or VP9.'],
            ['av1', 'AV1', 'The best picture for the data, but GPUs from before about 2020 leave it to the CPU, which can stutter.'],
            ['vp9', 'VP9', 'Decoded by the GPU on most systems from 2016 on, and offered up to 4K and beyond.'],
            ['h264', 'H.264', 'Decoded by the GPU nearly everywhere, but YouTube usually offers it only up to 1080p, and it takes the most data.'],
        ],
        quality: [['auto', 'Auto'], ['highest', 'Highest'], ...QUALITIES],
        matrix: [
            ['auto', 'Auto', 'The one the browser converts this video with: BT.709 for nearly all of YouTube, BT.601 for some SD videos.'],
            ['709', 'BT.709', 'The matrix of HD video, and of most video on YouTube.'],
            ['601', 'BT.601', 'The matrix of some SD videos.'],
        ],
        backend: [
            ['auto', 'Auto', 'WebGL2 where the browser has it, otherwise WebGL1.'],
            ['webgl2', 'WebGL2', 'Copies each frame, then debands the copy. What Auto uses in most browsers.'],
            ['webgl1', 'WebGL1', 'For browsers without WebGL2, such as Tor Browser and Mullvad Browser.'],
            ['webgpu', 'WebGPU', 'Reads frames straight from the decoder. In Brave this could flash a line across the video now and then.'],
        ],
    };

    // The settings an export holds, by what an import calls them. Left out are
    // the messages dismissed (hintsOff), which go by this computer's GPU.
    const EXPORTED = {
        enabled: 'Debanding', algo: 'Mode', everyFrame: 'Update with every frame',
        iterations: 'Iterations', threshold: 'Threshold', range: 'Range', grain: 'Grain', preset: 'Preset',
        chroma: 'Chroma upscaling', matrix: 'YCbCr matrix', snap: 'Snap luma', dither: 'Dither',
        backend: 'Renderer', codec: 'Preferred codec', quality: 'Preferred quality', ambient: 'Smooth Ambient mode',
        hotkeyToggle: 'Toggle shortcut', hotkeyPanel: 'Panel shortcut', hotkeyPip: 'Picture-in-picture shortcut',
        pip: 'Replace the browser\'s picture-in-picture', pipButton: 'PiP button in the player', split: 'Split compare',
    };
    const HOTKEYS = ['hotkeyToggle', 'hotkeyPanel', 'hotkeyPip'];

    // Every setting and the user's presets as text, which readExport() reads
    // back. The revision is for migrating it, should the settings change.
    function settingsExport() {
        const values = Object.fromEntries(Object.keys(EXPORTED).map((k) => [k, settings[k]]));
        return JSON.stringify({
            'youtube-deband': VERSION, revision: DEFAULTS.revision, settings: values, presets: customPresets,
        }, null, 2) + '\n';
    }

    // Whether the panel could have given a setting this value
    function takesValue(key, value) {
        if (key in LIMITS)
            return inLimits(key, value);
        if (key in CHOICES)
            return CHOICES[key].some(([v]) => v === value);
        if (key.startsWith('hotkey')) // as comboFromEvent() writes them
            return typeof value === 'string' && /^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?(.|[A-Z]\w+)$/u.test(value);
        return typeof value === typeof DEFAULTS[key];
    }

    // Reads settingsExport() text without changing anything. It may have been
    // edited, or come from another version or person, so only values the panel
    // could have set are taken. Returns what readMpvOptions() does, with the
    // presets as profiles and only the settings that differ from the current
    // ones as changes, and
    //   exported   true
    //   settings   whether it holds any settings, changed or not
    function readExport(text) {
        const options = { exported: true, settings: false, changes: {}, found: [], profiles: [], notes: [] };
        const { changes } = options;
        let data;
        try {
            data = JSON.parse(text.trim());
        } catch (e) {
            options.notes.push('Can\'t read these settings. Part of them may be missing: copy everything from the first { to the last }.');
            return options;
        }
        const isObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
        if (!('youtube-deband' in data) || !(isObject(data.settings) || Array.isArray(data.presets))) {
            options.notes.push('These settings aren\'t from YouTube Deband.');
            return options;
        }

        const left = [];
        for (const [key, value] of Object.entries(isObject(data.settings) ? data.settings : {})) {
            const known = Object.keys(EXPORTED).includes(key);
            options.settings = options.settings || known;
            if (!known || !takesValue(key, value))
                left.push(known ? EXPORTED[key] : key);
            else if (value !== settings[key])
                changes[key] = value;
        }
        const after = Object.assign({}, settings, changes);
        if (new Set(HOTKEYS.map((k) => after[k])).size < HOTKEYS.length && HOTKEYS.some((k) => k in changes)) {
            left.push('the shortcuts, two of which would be the same');
            for (const k of HOTKEYS)
                delete changes[k];
        }
        options.found = Object.keys(changes).filter((k) => k !== 'preset').map((k) => `${EXPORTED[k]}: ` + (
            k in CHOICES ? CHOICES[k].find(([v]) => v === changes[k])[1]
            : k.startsWith('hotkey') ? formatCombo(changes[k])
            : typeof changes[k] === 'boolean' ? (changes[k] ? 'on' : 'off') : changes[k]));

        for (const p of Array.isArray(data.presets) ? data.presets : []) {
            const name = isObject(p) && typeof p.name === 'string' ? p.name.trim() : '';
            if (name && PRESET_KEYS.every((k) => inLimits(k, p[k])))
                options.profiles.push(Object.assign({ name, about: inWords(p) }, presetValues(p)));
            else
                left.push(name ? `preset ${name}` : 'a preset without a name');
        }
        if (left.length)
            options.notes.push(`Left out what this version doesn't have or can't take: ${left.join(', ')}.`);
        return options;
    }

    // What the import box takes: exported settings or mpv options
    const readImport = (text) => (/^\s*\{/.test(text) ? readExport(text) : readMpvOptions(text));

    // The panel lives in a shadow root, so YouTube's styles don't reach it and
    // these don't leak out. YouTube sets no style-src, so a <style> is allowed.
    const PANEL_CSS = `
:host { all: initial; color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.panel {
    --line: rgba(255, 255, 255, 0.1); --field: rgba(0, 0, 0, 0.35); --raised: rgba(255, 255, 255, 0.08);
    --hover: rgba(255, 255, 255, 0.14); --text: #f1f1f1; --muted: #aaa; --accent: #3ea6ff;
    --ok: #2ba640; --warn: #f2a33a; --error: #ff6b63;
    display: flex; flex-direction: column; width: 340px; max-width: calc(100vw - 32px); max-height: calc(100vh - 88px);
    overflow: hidden; overscroll-behavior: contain; background: rgb(28, 28, 28); color: var(--text);
    border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.55);
    font: 13px/1.4 Roboto, Arial, system-ui, sans-serif;
}
button, input, select, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.head { display: flex; align-items: center; gap: 10px; padding: 12px 10px 10px 14px; cursor: move; user-select: none; touch-action: none; }
.logo {
    flex: none; width: 22px; height: 22px; border-radius: 6px;
    background: linear-gradient(#8ccbff 0 25%, #4fadff 25% 50%, #2584e6 50% 75%, #1660bd 75%) left / 50% 100% no-repeat,
                linear-gradient(#8ccbff, #1660bd) right / 50% 100% no-repeat;
}
.title { flex: 1; min-width: 0; font-size: 15px; font-weight: 500; white-space: nowrap; }
.version { margin-left: 6px; color: var(--muted); font-size: 11px; font-weight: 400; }
.state { min-width: 22px; color: var(--muted); font-size: 12px; text-align: right; }
.icon {
    display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0;
    border: 0; border-radius: 50%; background: transparent; color: var(--muted); cursor: pointer;
}
.icon:hover { background: var(--hover); color: var(--text); }
.icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }

.tabs { display: flex; padding: 0 8px; border-bottom: 1px solid var(--line); }
.tab {
    flex: 1; padding: 8px 0 9px; margin-bottom: -1px; border: 0; border-bottom: 2px solid transparent;
    background: none; color: var(--muted); font-weight: 500; cursor: pointer;
}
.tab:hover { color: var(--text); }
.tab[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }

.body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 14px; scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.2) transparent; }
.group { padding: 12px 0; border-bottom: 1px solid var(--line); }
.group:last-child { border-bottom: 0; }
.label { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 8px; font-weight: 500; }
.about { min-height: 2.8em; margin-top: 8px; color: var(--muted); font-size: 12px; }
.only { display: none; color: var(--warn); font-size: 11px; font-weight: 400; }
.fast .full-only { opacity: 0.55; }
.fast .only { display: inline; }

.seg { display: flex; gap: 3px; padding: 3px; background: var(--field); border: 1px solid var(--line); border-radius: 9px; }
.seg button {
    flex: 1; min-width: 0; padding: 6px 4px; border: 0; border-radius: 6px; background: transparent;
    white-space: nowrap; cursor: pointer; transition: background 0.15s, color 0.15s;
}
.seg button:hover { background: var(--hover); }
.seg button[aria-checked="true"] { background: var(--accent); color: #0f0f0f; font-weight: 500; }
.seg button:disabled { background: transparent; opacity: 0.4; cursor: default; }

input[type="text"], input[type="number"], select, textarea {
    min-width: 0; padding: 6px 9px; background: var(--field); border: 1px solid var(--line); border-radius: 8px;
    outline: none; transition: border-color 0.15s;
}
input:focus, select:focus, textarea:focus { border-color: var(--accent); }
::placeholder { color: #777; }
select {
    appearance: none; padding-right: 28px; cursor: pointer;
    background: var(--field) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5l3 3 3-3' fill='none' stroke='%23aaa' stroke-width='1.5'/%3E%3C/svg%3E") right 9px center / 12px no-repeat;
}
option, optgroup { background: #282828; }
textarea { width: 100%; resize: vertical; font: 12px/1.5 ui-monospace, Consolas, monospace; }

.btn {
    flex: none; padding: 6px 14px; border: 0; border-radius: 18px; background: var(--raised);
    font-weight: 500; white-space: nowrap; cursor: pointer; transition: background 0.15s;
}
.btn:hover { background: var(--hover); }
.btn.primary { background: var(--accent); color: #0f0f0f; }
.btn.primary:hover { background: #65b8ff; }
.btn:disabled { opacity: 0.4; pointer-events: none; }
.btn.danger { color: var(--error); }
.btn.danger.armed { background: var(--error); color: #fff; }

.row { display: flex; align-items: center; gap: 8px; }
.row > select, .row > input { flex: 1; }
.end { justify-content: flex-end; margin-top: 8px; }

.param { display: grid; grid-template-columns: 70px 1fr 56px; align-items: center; gap: 10px; margin: 4px 0; }
.param input[type="number"] { width: 100%; padding: 4px 6px; text-align: right; appearance: textfield; -moz-appearance: textfield; }
.param.over { --accent: var(--warn); }
.param.over input[type="number"] { border-color: var(--warn); color: var(--warn); }
.advice { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: rgba(242, 163, 58, 0.1); color: var(--warn); font-size: 12px; }
.advice div + div { margin-top: 4px; }
.param input::-webkit-inner-spin-button, .param input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
input[type="range"] { width: 100%; height: 20px; margin: 0; background: transparent; cursor: pointer; -webkit-appearance: none; appearance: none; }
input[type="range"]::-webkit-slider-runnable-track {
    height: 4px; border-radius: 2px;
    background: linear-gradient(to right, var(--accent) calc(7px + var(--f, 0) * (100% - 14px)), rgba(255, 255, 255, 0.2) 0);
}
input[type="range"]::-webkit-slider-thumb {
    width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.5); transition: transform 0.1s; -webkit-appearance: none;
}
input[type="range"]::-moz-range-track { height: 4px; border-radius: 2px; background: rgba(255, 255, 255, 0.2); }
input[type="range"]::-moz-range-progress { height: 4px; border-radius: 2px; background: var(--accent); }
input[type="range"]::-moz-range-thumb { width: 14px; height: 14px; border: 0; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.5); }
input[type="range"]:hover::-webkit-slider-thumb { transform: scale(1.15); }

.line { display: flex; align-items: center; gap: 12px; padding: 7px 0; cursor: pointer; }
.line + .line { margin-top: 4px; }
.text { flex: 1; min-width: 0; }
.desc { display: block; margin-top: 2px; color: var(--muted); font-size: 12px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.switch {
    position: relative; flex: none; width: 36px; height: 20px; padding: 0; border: 0; border-radius: 10px;
    background: rgba(255, 255, 255, 0.25); cursor: pointer; transition: background 0.15s;
}
.switch::after {
    content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
    background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.4); transition: transform 0.15s;
}
.switch[aria-checked="true"] { background: var(--accent); }
.switch[aria-checked="true"]::after { transform: translateX(16px); }
.key { flex: none; width: 128px; text-align: center; font-weight: 500; cursor: pointer; caret-color: transparent; }
.key:focus { color: var(--accent); }

.drop textarea { border-color: var(--accent); }
.found { margin-top: 10px; border-radius: 8px; background: var(--raised); font-size: 12px; overflow-wrap: anywhere; }
.part { padding: 8px 10px; }
.part:not([hidden]) + .part { border-top: 1px solid var(--line); }
.check { display: flex; align-items: flex-start; gap: 8px; margin-top: 6px; cursor: pointer; }
.check input { flex: none; width: 14px; height: 14px; margin: 1px 0 0; accent-color: var(--accent); }
.check .text > :first-child { font-weight: 500; }
.note { color: var(--muted); }

.now { margin-top: 6px; color: var(--muted); font-size: 11.5px; }

.status {
    display: flex; align-items: flex-start; gap: 8px; padding: 9px 14px; border-top: 1px solid var(--line);
    background: rgba(0, 0, 0, 0.25); color: var(--muted); font-size: 11.5px; overflow-wrap: anywhere;
}
.dot { flex: none; width: 8px; height: 8px; margin-top: 4px; border-radius: 50%; background: #717171; }
.status.ok .dot { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
.status.warn .dot { background: var(--warn); }
.status.warn { color: var(--warn); }
.status.error .dot { background: var(--error); }
.status.error { color: var(--error); }
.status.said { color: var(--text); }
.status.said .dot { background: var(--accent); }
`;

    // Upper ends of the sliders where mpv's range is far wider than useful;
    // the number fields still take the full range
    const SLIDER_TOP = { iterations: 8, threshold: 256, grain: 128 };
    // Values past the point of diminishing returns (mpv's manual), flagged
    // with why; no preset trips these
    const PARAM_ADVICE = [
        ['iterations', (s) => s.iterations > 4, 'Past 4 iterations each step adds almost nothing but still costs GPU time.'],
        ['threshold', (s) => s.threshold > 128, 'Thresholds past 128 erase fine detail along with the banding.'],
        ['grain', (s) => s.grain > 64, 'Grain past 64 shows as visible noise.'],
        ['range', (s) => s.iterations > 1 && s.range > 24, 'The radius grows with each iteration, so with several a lower range usually works better.'],
    ];

    // "Ctrl+Alt+d" as "Ctrl + Alt + D"
    const formatCombo = (combo) => (combo.match(/[^+]+|\+$/g) || [])
        .map((p) => (p.length === 1 ? p.toUpperCase() : p)).join(' + ');

    function buildPanel() {
        const iconButton = (d, title, onclick) => el('button', { type: 'button', className: 'icon', title, 'aria-label': title, onclick }, svg(d));
        const button = (text, onclick, kind) => el('button', {
            type: 'button', className: kind ? 'btn ' + kind : 'btn', textContent: text, onclick,
        });
        // A titled block of the panel. Settings Fast and Fastest ignore are
        // dimmed while one of them is picked.
        const group = (title, fullOnly, ...content) => el('div', { className: fullOnly ? 'group full-only' : 'group' },
            ...(title ? [el('div', { className: 'label' },
                el('span', { textContent: title }),
                ...(fullOnly ? [el('span', { className: 'only', textContent: 'Not used by Fast and Fastest' })] : []))] : []),
            ...content);
        // A setting with its description on the left and its control on the
        // right; clicking anywhere on it works the control
        const line = (title, desc, control) => el('label', { className: 'line' },
            el('span', { className: 'text' },
                el('span', { textContent: title }),
                el('span', { className: 'desc', textContent: desc })),
            control);

        const toggle = (key) => {
            const sw = el('button', {
                type: 'button', className: 'switch', role: 'switch',
                onclick: () => applySetting(key, !settings[key]),
            });
            sw.refresh = (on) => sw.setAttribute('aria-checked', !!on);
            return sw;
        };
        // A slider and a number field for one deband parameter
        const param = (key, title) => {
            const [lo, hi] = LIMITS[key];
            const top = Math.min(hi, SLIDER_TOP[key] || hi);
            const clamp = (v) => Math.min(hi, Math.max(lo, key === 'iterations' ? Math.round(v) : v));
            const slider = el('input', {
                type: 'range', min: lo, max: top, step: 1, 'aria-label': title,
                oninput: (e) => applySetting(key, clamp(parseFloat(e.target.value))),
            });
            const number = el('input', {
                type: 'number', min: lo, max: hi, step: 1, 'aria-label': title,
                onchange: (e) => {
                    const v = parseFloat(e.target.value);
                    applySetting(key, clamp(isFinite(v) ? v : DEFAULTS[key]));
                },
            });
            const row = el('div', { className: 'param', title: `--deband-${key}=<${lo}..${hi}> (default ${DEFAULTS[key]})` },
                el('span', { textContent: title }), slider, number);
            row.refresh = (v) => {
                const s = Math.min(v, top);
                slider.value = s;
                slider.style.setProperty('--f', (s - lo) / (top - lo));
                number.value = v;
                row.classList.toggle('over', PARAM_ADVICE.some(([k, over]) => k === key && over(settings)));
            };
            return row;
        };
        // Why the values flagged above aren't worth it
        const advice = el('div', { className: 'advice' });
        advice.refresh = () => {
            const notes = PARAM_ADVICE.filter(([, over]) => over(settings));
            advice.replaceChildren(...notes.map(([, , text]) => el('div', { textContent: text })));
            advice.hidden = !notes.length;
        };
        // That the mode picked can't keep up, with a lighter one to switch to
        const behind = el('div', { className: 'advice' });
        behind.refresh = () => {
            behind.hidden = !load.behind;
            if (load.behind) {
                const [algo, name] = load.lighter;
                behind.replaceChildren(
                    el('div', { textContent: `Can't keep up with this video: ${load.behind.drawn} of ${load.behind.fps} frames a second are drawn.` }),
                    el('div', { className: 'row', style: { marginTop: '6px' } }, button(`Switch to ${name}`, () => applySetting('algo', algo))));
            }
        };
        // Click, then press the combination; Escape cancels
        const hotkey = (key) => {
            const input = el('input', {
                type: 'text', readOnly: true, className: 'key',
                onfocus: (e) => { e.target.value = 'Press keys\u2026'; },
                onblur: () => refreshPanel(),
                onkeydown: (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                        e.target.blur();
                        return;
                    }
                    // A letter of another script is kept as the Latin one,
                    // which works in either layout
                    const combo = comboFromEvent(e, (isLetter(e.key) && latinLetter(e)) || e.key);
                    if (!combo)
                        return;
                    e.target.blur();
                    if (HOTKEYS.some((k) => k !== key && settings[k] === combo))
                        return say(`${formatCombo(combo)} is already another shortcut here; pick another`);
                    applySetting(key, combo);
                },
            });
            input.refresh = (combo) => {
                if (input.getRootNode().activeElement !== input)
                    input.value = formatCombo(combo);
            };
            return input;
        };
        // Makes a group of buttons with one selected a single Tab stop, whose
        // arrow keys pick the next or previous one. Returns what selects one.
        const oneOf = (buttons, attribute) => {
            for (const b of buttons) {
                b.addEventListener('keydown', (e) => {
                    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
                    if (!step)
                        return;
                    e.preventDefault();
                    const next = buttons[(buttons.indexOf(b) + step + buttons.length) % buttons.length];
                    next.focus();
                    next.click();
                });
            }
            return (selected) => buttons.forEach((b, i) => {
                b.setAttribute(attribute, i === selected);
                b.tabIndex = i === Math.max(selected, 0) ? 0 : -1;
            });
        };
        // A button per option, the selected one highlighted, with what it
        // does written underneath
        const choice = (key, title) => {
            const options = CHOICES[key];
            const buttons = options.map(([v, text, about]) => el('button', {
                type: 'button', role: 'radio', textContent: text, title: about,
                onclick: () => applySetting(key, v),
            }));
            const about = el('div', { className: 'about' });
            const root = el('div', null, el('div', { className: 'seg', role: 'radiogroup', 'aria-label': title }, ...buttons), about);
            const select = oneOf(buttons, 'aria-checked');
            root.refresh = (value) => {
                const i = options.findIndex(([v]) => v === value);
                select(i);
                about.textContent = i < 0 ? '' : options[i][2];
            };
            return root;
        };
        // The preset list, with Delete for the user's own presets and what the
        // picked one is for written underneath. Values that match no preset
        // show as Custom.
        const presetPicker = () => {
            const select = el('select', {
                'aria-label': 'Preset',
                onchange: (e) => applyPreset(e.target.value),
            });
            const del = iconButton('M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3', 'Delete this preset', () => {
                const active = activePreset();
                if (customPresets.includes(active)) {
                    deletePreset(active.name);
                    say(`Deleted preset ${active.name}`);
                }
            });
            const about = el('div', { className: 'about' });
            const root = el('div', null, el('div', { className: 'row' }, select, del), about);
            root.refresh = () => {
                const active = activePreset();
                const own = customPresets.includes(active);
                const option = (p) => el('option', { value: p.name, textContent: p.name });
                select.replaceChildren(
                    el('option', { value: '', textContent: 'Custom', hidden: true, disabled: true }),
                    el('optgroup', { label: 'Built-in' }, ...FACTORY_PRESETS.map(option)),
                    ...(customPresets.length ? [el('optgroup', { label: 'Yours' }, ...customPresets.map(option))] : []));
                select.value = active ? active.name : '';
                about.textContent = !active ? 'These values aren\'t a preset. Name them below and click Save to keep them.'
                    : own ? 'One of your presets.' : active.about;
                del.hidden = !own;
            };
            return root;
        };
        // A text box for exported settings or mpv options, with what they come
        // to written underneath before anything changes. For mpv options that
        // is what the top level sets, with Apply, and the profiles that set
        // deband values, with ticks to keep as presets. For an export it is
        // one list of ticks, for the settings and each preset.
        const importBox = () => {
            const text = el('textarea', {
                rows: 3, spellcheck: false, 'aria-label': 'Exported settings or mpv options',
                placeholder: 'deband-iterations=2\ndeband-threshold=35\nglsl-shaders=~~/CfL_Prediction.glsl',
                oninput: () => {
                    const first = result.hidden;
                    root.refresh();
                    if (first)
                        reveal();
                },
            });
            // Scrolls down to what the text comes to, as far as the text box
            // stays in view
            const reveal = () => {
                const view = root.closest('.body');
                const r = root.getBoundingClientRect(), v = view.getBoundingClientRect();
                view.scrollTop += Math.max(0, Math.min(r.bottom - v.bottom, r.top - v.top));
            };
            const open = async (files) => {
                if (files.length !== 1)
                    return say('Open one file at a time');
                if (files[0].size > 1e6)
                    return say(`${files[0].name} is too big to be a settings file`);
                try {
                    text.value = await files[0].text();
                } catch (e) {
                    return say(`Can't read ${files[0].name}: ${e.message}`);
                }
                root.refresh();
                reveal();
            };
            const picker = el('input', {
                type: 'file', accept: '.json,.conf,.txt', hidden: true,
                onchange: () => {
                    if (picker.files.length)
                        open([...picker.files]);
                    picker.value = ''; // so the same file can be opened again
                },
            });

            const found = el('div');
            const apply = el('div', { className: 'row end' }, button('Apply', () => {
                const options = readMpvOptions(text.value);
                applySettings(options.changes);
                say(`Applied: ${options.found.join('; ')}`);
            }, 'primary'));

            // Names of presets, or '' for the settings; kept while the text is edited
            const unticked = new Set();
            let rows = []; // [{ preset (null for the settings), tick }]
            const title = el('div');
            const list = el('div');
            const more = el('div', { className: 'desc', textContent: 'Presets keep the four deband values, not a profile\'s vo or shaders.' });
            const ticked = () => rows.filter((r) => r.tick.checked && !r.tick.disabled);
            const save = button('', () => {
                const options = readImport(text.value);
                const picked = ticked();
                const presets = picked.map((r) => r.preset).filter(Boolean);
                const withSettings = picked.length > presets.length;
                if (withSettings)
                    applySettings(options.changes);
                if (presets.length)
                    keepPresets(presets);
                if (options.exported)
                    say('Imported ' + [withSettings && 'the settings', presets.length && `${presets.length} preset${presets.length === 1 ? '' : 's'}`]
                        .filter(Boolean).join(' and '));
                else
                    say(`Saved ${presets.map((p) => p.name).join(', ')}; pick ${presets.length === 1 ? 'it' : 'one'} under Preset on the Deband tab`);
            }, 'primary');
            const refreshSave = () => { save.disabled = !ticked().length; };
            const profiles = el('div', { className: 'part' }, title, list, more, el('div', { className: 'row end' }, save));
            // A line of the list; what is done already can't be ticked off
            const row = (preset, name, about, note, done) => {
                const key = preset ? name : '';
                const tick = el('input', {
                    type: 'checkbox', checked: done || !unticked.has(key), disabled: done,
                    onchange: () => {
                        unticked[tick.checked ? 'delete' : 'add'](key);
                        refreshSave();
                    },
                });
                rows.push({ preset, tick });
                return el('label', { className: 'check' }, tick, el('span', { className: 'text' },
                    el('span', { textContent: name }),
                    ...(note ? [el('span', { className: 'note', textContent: ' \u00b7 ' + note })] : []),
                    el('span', { className: 'desc', textContent: about })));
            };

            const notes = el('div', { className: 'advice' });
            const top = el('div', { className: 'part' }, found, apply);
            const result = el('div', { className: 'found' }, top, profiles);

            const root = el('div', {
                ondragover: (e) => {
                    if (!e.dataTransfer.types.includes('Files'))
                        return;
                    e.preventDefault();
                    root.classList.add('drop');
                },
                ondragleave: (e) => {
                    if (!root.contains(e.relatedTarget))
                        root.classList.remove('drop');
                },
                ondrop: (e) => {
                    root.classList.remove('drop');
                    if (!e.dataTransfer.files.length)
                        return; // dropped text goes where it was dropped
                    e.preventDefault();
                    open([...e.dataTransfer.files]);
                },
            },
                text,
                el('div', { className: 'row end' },
                    el('span', { className: 'desc', style: { flex: '1', marginTop: '0' }, textContent: 'Paste or drop exported settings, your mpv.conf or some of its lines, or an mpv command line.' }),
                    button('Open file', () => picker.click()), picker),
                result, notes);

            root.refresh = () => {
                const options = readImport(text.value);
                const any = options.found.length > 0;
                found.replaceChildren(...(any ? options.found : [options.profiles.length
                    ? 'Nothing to apply outside the profiles.' : 'No deband, vo or shader options to apply.'])
                    .map((line) => el('div', { textContent: line })));
                apply.hidden = !any;
                top.hidden = !!options.exported;

                rows = [];
                list.replaceChildren(
                    ...(options.settings ? [row(null, 'Settings', inOneLine(options.found), any ? '' : 'Same as now', !any)] : []),
                    ...options.profiles.map((p) => {
                        // Presets are told apart by name in any case, and the
                        // built-in ones keep theirs
                        const builtIn = FACTORY_PRESETS.some((q) => sameName(q.name, p.name));
                        const base = builtIn ? `${p.name} (${options.exported ? 'imported' : 'mpv'})` : p.name;
                        let name = base;
                        for (let i = 2; rows.some((r) => r.preset && sameName(r.preset.name, name)); i++)
                            name = `${base} ${i}`;
                        const own = customPresets.find((q) => sameName(q.name, name));
                        const saved = !!own && PRESET_KEYS.every((k) => own[k] === p[k]);
                        const note = saved ? 'Already saved' : own ? 'Replaces your preset' : builtIn ? `${p.name} is a built-in preset` : '';
                        return row(Object.assign({}, p, { name }), name, p.about, note, saved);
                    }));
                title.textContent = options.exported ? 'Exported settings' : 'Profiles with deband values';
                save.textContent = options.exported ? 'Import' : 'Save as presets';
                more.hidden = !options.more;
                profiles.hidden = !rows.length;
                refreshSave();

                notes.replaceChildren(...options.notes.map((note) => el('div', { textContent: note })));
                notes.hidden = !options.notes.length;
                result.hidden = !text.value.trim() || (top.hidden && profiles.hidden);
            };
            return root;
        };
        const copy = async (text, done) => {
            try {
                await navigator.clipboard.writeText(text);
            } catch (e) {
                // Not allowed here (in an embed, say): copy a selection
                const area = el('textarea', { value: text, style: { position: 'fixed', opacity: '0' } });
                box.append(area);
                area.select();
                const copied = document.execCommand('copy');
                area.remove();
                if (!copied)
                    return say('The browser didn\'t allow copying');
            }
            say(done);
        };
        // ", with <the user's presets><as>", or nothing if there are none
        const withPresets = (one, several) => {
            const n = customPresets.length;
            return !n ? '' : n === 1 ? `, with your preset${one}` : `, with your ${n} presets${several}`;
        };
        const copyMpvConfig = () => copy(mpvConfig(), 'Copied mpv.conf lines' + withPresets(' as a profile', ' as profiles'));
        const copySettings = () => copy(settingsExport(), 'Copied all settings' + withPresets('', ''));
        const saveSettingsFile = () => {
            const url = URL.createObjectURL(new Blob([settingsExport()], { type: 'application/json' }));
            const name = 'youtube-deband-settings.json';
            el('a', { href: url, download: name }).click();
            setTimeout(() => URL.revokeObjectURL(url), 60000); // the browser may ask where to first
            say(`Saving ${name}${withPresets('', '')}`);
        };
        // A button per codec that switches this video to it, the one playing
        // highlighted, and the codec to prefer for every video
        const codecPicker = () => {
            const preferences = CHOICES.codec;
            const buttons = CODECS.map(([c, text]) => el('button', {
                type: 'button', role: 'radio', textContent: text,
                onclick: () => switchCodec(c),
            }));
            const playing = el('div', { className: 'about' });
            const select = el('select', {
                'aria-label': 'Preferred codec',
                onchange: (e) => applySetting('codec', e.target.value),
            }, ...preferences.map(([v, text]) => el('option', { value: v, textContent: text })));
            const about = el('div', { className: 'about' });
            const root = el('div', null,
                el('div', { className: 'seg', role: 'radiogroup', 'aria-label': 'This video\'s codec' }, ...buttons),
                playing,
                el('div', { className: 'row', style: { marginTop: '10px' } }, el('span', { textContent: 'Preferred' }), select),
                about);
            const name = (c) => (CODECS.find(([v]) => v === c) || [, c])[1];
            root.refresh = (preferred) => {
                const info = codecInfo();
                const player = playerOf();
                const ad = !!(player && player.classList.contains('ad-showing'));
                CODECS.forEach(([c, text], i) => {
                    const why = !info ? '' : ad ? 'Wait for the ad to end'
                        : !info.playable.includes(c) ? `This browser can't play ${text}`
                        : info.unreadable ? 'YouTube\'s player response can\'t be read'
                        : !info.offered.includes(c) ? `This video doesn't come in ${text}` : '';
                    buttons[i].disabled = !info || !!why;
                    buttons[i].title = why || (info ? `Play this video in ${text}` : '');
                    buttons[i].setAttribute('aria-checked', !!info && info.family === c && !codecSwitching);
                });
                playing.textContent = codecSwitching ? `Switching to ${codecSwitching === 'auto' ? 'YouTube\'s pick' : name(codecSwitching)}\u2026`
                    : info && info.unreadable ? `Playing ${info.family === 'other' ? info.codec : name(info.family)}. ` +
                             'This video\'s formats can\'t be found in YouTube\'s player response, so its codec can\'t be switched. YouTube may have changed it.'
                    : info ? `Playing ${info.family === 'other' ? info.codec : name(info.family)}. ` +
                             'The buttons switch this video; the next plays in the preferred codec.'
                    : video && video.readyState >= 2 ? 'This player doesn\'t say which codec it plays, so it can\'t be switched here.'
                    : 'Shows the codec once a video plays.';
                select.value = preferred;
                about.textContent = preferences.find(([v]) => v === preferred)[2] +
                    (preferred !== 'auto' ? ' Videos without it play as YouTube picks.' : '');
            };
            return root;
        };
        // The quality to prefer for every video, and the size playing now
        const qualityPicker = () => {
            const select = el('select', {
                'aria-label': 'Preferred quality',
                onchange: (e) => applySetting('quality', e.target.value),
            }, ...CHOICES.quality.map(([v, text]) => el('option', { value: v, textContent: text })));
            const about = el('div', { className: 'about' });
            const root = el('div', null,
                el('div', { className: 'row' }, el('span', { textContent: 'Preferred' }), select),
                about);
            root.refresh = (preferred) => {
                select.value = preferred;
                const size = video && video.videoHeight ? `Playing ${video.videoWidth}\u00d7${video.videoHeight}. ` : '';
                about.textContent = size + (preferred === 'auto' ? 'YouTube picks the quality, and changes it to suit the connection.'
                    : preferred === 'highest' ? 'The best each video comes in, held as if picked in YouTube\'s quality menu, so a slow connection buffers.'
                    : 'Held as if picked in YouTube\'s quality menu, so a slow connection buffers. Videos that don\'t reach it play in the best they have.');
            };
            return root;
        };

        const enabled = toggle('enabled');
        const state = el('span', { className: 'state' });
        const refreshEnabled = enabled.refresh;
        enabled.refresh = (on) => {
            refreshEnabled(on);
            state.textContent = on ? 'On' : 'Off';
            enabled.title = `Turn debanding ${on ? 'off' : 'on'} (${formatCombo(settings.hotkeyToggle)})`;
        };

        const inputs = {
            enabled,
            algo: choice('algo', 'Mode'),
            everyFrame: toggle('everyFrame'),
            preset: presetPicker(),
            iterations: param('iterations', 'Iterations'),
            threshold: param('threshold', 'Threshold'),
            range: param('range', 'Range'),
            grain: param('grain', 'Grain'),
            split: toggle('split'),
            chroma: choice('chroma', 'Chroma upscaling'),
            codec: codecPicker(),
            quality: qualityPicker(),
            matrix: choice('matrix', 'YCbCr matrix'),
            snap: toggle('snap'),
            dither: toggle('dither'),
            ambient: toggle('ambient'),
            backend: choice('backend', 'Renderer'),
            hotkeyToggle: hotkey('hotkeyToggle'),
            hotkeyPanel: hotkey('hotkeyPanel'),
            hotkeyPip: hotkey('hotkeyPip'),
            pip: toggle('pip'),
            pipButton: toggle('pipButton'),
            importBox: importBox(), // no setting of its own; refreshed as settings and presets change
        };

        const presetName = el('input', {
            type: 'text', maxLength: 40, placeholder: 'Name these values',
            onkeydown: (e) => {
                if (e.key === 'Enter')
                    saveAsPreset();
            },
        });
        const saveAsPreset = () => {
            const name = presetName.value.trim();
            if (!name)
                return say('Type a name for the preset first');
            if (FACTORY_PRESETS.some((p) => sameName(p.name, name)))
                return say(`${name} is a built-in preset; pick another name`);
            const replaced = savePreset(name);
            presetName.value = '';
            say(`${replaced ? 'Updated' : 'Saved'} preset ${name}`);
        };
        const saveButton = button('Save', saveAsPreset);
        saveButton.title = 'Save the four values above as a preset; an existing name of yours is updated';

        // Reset asks for a second click, since it can't be undone
        let disarm = null;
        const reset = button('Reset all settings', () => {
            if (!disarm) {
                reset.classList.add('armed');
                reset.textContent = 'Click again to reset';
                const timer = setTimeout(() => disarm(), 3000);
                disarm = () => {
                    clearTimeout(timer);
                    disarm = null;
                    reset.classList.remove('armed');
                    reset.textContent = 'Reset all settings';
                };
                return;
            }
            disarm();
            applySettings(Object.assign({}, DEFAULTS));
        }, 'danger');
        reset.title = 'Every setting back to its default; your presets and the panel\'s position stay';

        // What the renderer is doing
        const now = el('div', { className: 'now' });
        const pipButton = button('', togglePip);

        // Only there while Fastest is picked
        const everyFrame = line('Update with every frame', 'Keeps the overlay as close behind the video as it can be. Turned off it takes less GPU work, but updates only 12 to 15 times a second and hardly smooths scenes that move.', inputs.everyFrame);

        const pages = {
            deband: el('div', { role: 'tabpanel', 'aria-label': 'Deband' },
                group('Mode', false, inputs.algo, everyFrame, behind),
                group('Preset', false, inputs.preset),
                group('Parameters', false,
                    inputs.iterations, inputs.threshold, inputs.range, inputs.grain, advice,
                    el('div', { className: 'row', style: { marginTop: '10px' } }, presetName, saveButton)),
                group(null, false,
                    line('Split compare', 'Left half original, right half debanded', inputs.split))),
            picture: el('div', { role: 'tabpanel', 'aria-label': 'Picture' },
                group('Codec', false, inputs.codec),
                group('Quality', false, inputs.quality),
                group('Chroma upscaling', true, inputs.chroma),
                group('YCbCr matrix', false, inputs.matrix),
                group(null, false,
                    line('Snap luma', 'Round recovered luma to the 8-bit code grid, undoing the browser\'s RGB rounding.', inputs.snap),
                    line('Dither', 'Dither the output down to 8 bits, as mpv does.', inputs.dither)),
                group('Ambient mode', false,
                    line('Smooth Ambient mode', 'Redraw the glow YouTube\'s Ambient mode puts around the player smoothly and dithered, without its banding. Follows the on/off switch.', inputs.ambient)),
                ...(PIP ? [group('Picture-in-picture', false,
                    el('div', { className: 'row end', style: { margin: '0 0 12px', justifyContent: 'flex-start' } }, pipButton),
                    line('Replace the browser\'s own', 'Open the debanded window when the browser\'s picture-in-picture opens, where the browser allows it. Firefox\'s own button can\'t be replaced.', inputs.pip),
                    line('PiP button in the player', 'Show the button next to DB in the player\'s control bar. Without it, the shortcut and the button above still open the window.', inputs.pipButton))] : [])),
            advanced: el('div', { role: 'tabpanel', 'aria-label': 'Advanced' },
                group('Renderer', false, inputs.backend, now),
                group('Shortcuts', false,
                    line('Toggle debanding', 'Turns debanding on and off', inputs.hotkeyToggle),
                    line('Open this panel', 'Shows and hides these settings', inputs.hotkeyPanel),
                    ...(PIP ? [line('Picture-in-picture', 'Opens and closes the debanded window', inputs.hotkeyPip)] : []),
                    el('div', { className: 'desc', textContent: 'Click a shortcut, then press the new keys; Esc cancels.' })),
                group('Export', false,
                    line('All settings', 'With your presets, to keep or for another browser', el('span', { className: 'row' },
                        button('Copy', copySettings), button('Save file', saveSettingsFile))),
                    line('For mpv', 'Debanding and presets as mpv.conf lines', button('Copy', copyMpvConfig))),
                group('Import', false, inputs.importBox),
                group(null, false, el('div', { className: 'row' }, reset)),
                group('About', false,
                    el('div', { className: 'desc', style: { marginTop: '0' } },
                        `YouTube Deband ${VERSION} \u00b7 `,
                        el('a', { href: 'https://github.com/Pagal3/youtube-deband', target: '_blank', rel: 'noopener', textContent: 'GitHub' })))),
        };
        const tabNames = [['deband', 'Deband'], ['picture', 'Picture'], ['advanced', 'Advanced']];
        const tabs = tabNames.map(([id, text]) => el('button', {
            type: 'button', className: 'tab', role: 'tab', textContent: text,
            onclick: () => showTab(id),
        }));
        const body = el('div', { className: 'body' }, ...Object.values(pages));
        const selectTab = oneOf(tabs, 'aria-selected');
        const showTab = (id) => {
            selectTab(tabNames.findIndex(([t]) => t === id));
            for (const [t] of tabNames)
                pages[t].hidden = t !== id;
            body.scrollTop = 0;
        };
        showTab('deband');

        const statusText = el('span');
        const statusEl = el('div', { className: 'status' }, el('span', { className: 'dot' }), statusText);
        // An answer to something done in the panel stands in for the status
        // for a while, which changes every second while a video plays
        let answered = null;
        const say = (text) => {
            clearTimeout(answered);
            answered = setTimeout(() => {
                answered = null;
                showStatus();
            }, Math.max(4000, text.length * 60));
            statusText.textContent = text;
            statusEl.className = 'status said';
        };
        const showStatus = () => {
            const on = settings.enabled;
            now.textContent = on && statusDetails ? `Now: ${statusDetails}.` : '';
            now.hidden = !now.textContent;
            if (answered)
                return;
            statusText.textContent = !on ? 'Off: the video plays as YouTube shows it' : status || 'Waiting for a video';
            statusEl.className = 'status ' + (!on ? '' : status.startsWith('Error') ? 'error' : status.startsWith('Skipped') ? 'warn'
                : debander && !status.startsWith('Paused') ? 'ok' : '');
        };

        const box = el('div', { className: 'panel' },
            el('div', {
                className: 'head',
                title: 'Drag to move the panel; double-click to put it back',
                onpointerdown: startPanelDrag,
                ondblclick: (e) => {
                    if (e.target.closest('button'))
                        return;
                    savePanelPos(null);
                    placePanel();
                },
            },
                el('span', { className: 'logo' }),
                el('span', { className: 'title' }, 'Deband', el('span', { className: 'version', textContent: 'v' + VERSION })),
                state, enabled,
                iconButton('M6 6l12 12M18 6L6 18', 'Close', () => togglePanel(false))),
            el('div', { className: 'tabs', role: 'tablist' }, ...tabs),
            body,
            statusEl);

        const root = el('div', {
            className: 'yt-deband-panel',
            style: { position: 'fixed', top: '72px', right: '16px', zIndex: '2147483647', display: 'none' },
            // Keep YouTube's hotkeys from reacting while typing in the panel
            onkeydown: (e) => {
                e.stopPropagation();
                if (e.key === 'Escape')
                    togglePanel(false);
            },
        });
        root.attachShadow({ mode: 'open' }).append(el('style', { textContent: PANEL_CSS }), box);
        document.body.append(root);
        return { root, box, inputs, everyFrame, advice, behind, pipButton, showStatus };
    }

    function refreshPanel() {
        refreshPlayerButton();
        if (!panel)
            return;
        panel.pipButton.textContent = pip ? 'Close debanded window' : 'Open debanded window';
        for (const [key, input] of Object.entries(panel.inputs))
            input.refresh(settings[key]);
        panel.everyFrame.hidden = settings.algo !== 'fastest';
        panel.advice.refresh();
        panel.behind.refresh();
        panel.box.classList.toggle('fast', settings.algo === 'fast' || settings.algo === 'fastest');
        panel.showStatus();
    }

    function togglePanel(show) {
        try {
            showPanel(show);
        } catch (e) {
            console.error('[yt-deband]', e);
            showNotice('YouTube Deband: settings panel failed: ' + e.message);
        }
    }

    function showPanel(show) {
        if (!panel)
            panel = buildPanel();
        const visible = show !== undefined ? show : panel.root.style.display === 'none';
        // In fullscreen only the fullscreen element is drawn, so the panel has to live inside it
        const host = document.fullscreenElement || document.body;
        if (panel.root.parentNode !== host)
            host.append(panel.root);
        panel.root.style.display = visible ? 'block' : 'none';
        refreshPanel();
        if (visible)
            placePanel();
    }

    // The dragged-to position as { left, top } in px, or null for the default
    // top right corner
    function loadPanelPos() {
        try {
            const p = JSON.parse(savedJson[PANEL_POS_KEY] || 'null');
            return p && isFinite(p.left) && isFinite(p.top) ? p : null;
        } catch (e) {
            return null;
        }
    }

    function savePanelPos(p) {
        store(PANEL_POS_KEY, p && JSON.stringify(p));
    }

    // Moves the panel to (left, top), kept wholly inside the window so it
    // can't be lost off screen; returns where it ended up
    function movePanel(left, top) {
        const r = panel.root.getBoundingClientRect();
        left = Math.round(Math.max(0, Math.min(left, window.innerWidth - r.width)));
        top = Math.round(Math.max(0, Math.min(top, window.innerHeight - r.height)));
        Object.assign(panel.root.style, { left: left + 'px', top: top + 'px', right: 'auto' });
        return { left, top };
    }

    // Puts the panel at its saved position, or the default one
    function placePanel() {
        if (!panel || panel.root.style.display === 'none')
            return;
        const p = loadPanelPos();
        if (p)
            movePanel(p.left, p.top);
        else
            Object.assign(panel.root.style, { left: 'auto', top: '72px', right: '16px' });
    }

    // Dragging by the header; the position is saved when the drag ends
    function startPanelDrag(e) {
        if (e.button !== 0 || e.target.closest('button'))
            return;
        e.preventDefault();
        const header = e.currentTarget;
        const r = panel.root.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top;
        let pos = null;
        header.setPointerCapture(e.pointerId);
        const move = (ev) => { pos = movePanel(ev.clientX - dx, ev.clientY - dy); };
        const end = () => {
            header.removeEventListener('pointermove', move);
            header.removeEventListener('pointerup', end);
            header.removeEventListener('pointercancel', end);
            if (pos)
                savePanelPos(pos);
        };
        header.addEventListener('pointermove', move);
        header.addEventListener('pointerup', end);
        header.addEventListener('pointercancel', end);
    }

    // Keep the panel on screen when the window shrinks, and in or out of the
    // fullscreen element with the player
    window.addEventListener('resize', () => placePanel());
    document.addEventListener('fullscreenchange', () => {
        if (panel && panel.root.style.display !== 'none')
            togglePanel(true);
    });

    // Hotkeys are stored as the combination the browser reports, e.g.
    // "Ctrl+Alt+d". Matching what was recorded keeps them working where e.key
    // is an AltGr character (Ctrl+Alt is AltGr on many Windows layouts) and
    // e.code is blanked (fingerprinting protection in Tor/Mullvad Browser).
    function comboFromEvent(e, key = e.key) {
        if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'OS'].includes(e.key))
            return null;
        const parts = [];
        if (e.ctrlKey) parts.push('Ctrl');
        if (e.altKey) parts.push('Alt');
        if (e.shiftKey) parts.push('Shift');
        if (e.metaKey) parts.push('Meta');
        parts.push(key.length === 1 ? key.toLowerCase() : key);
        return parts.join('+');
    }

    const isLetter = (key) => /^\p{L}$/u.test(key);

    // The Latin letter of the key pressed where the layout gives something
    // else for it, or null: another script's letter (Cyrillic, Greek), or a
    // symbol, as where Ctrl+Alt is AltGr and B gives "{". Such a symbol may be
    // meant for the text field it is typed in.
    function latinLetter(e) {
        const code = /^Key([A-Z])$/.exec(e.code || '');
        if (!code || /\p{Script=Latin}/u.test(e.key) && e.key !== 'Dead' || (!isLetter(e.key) && isEditable(targetOf(e))))
            return null;
        return code[1].toLowerCase();
    }

    // Whether typing goes into target; a slider only takes a few keys
    function isEditable(target) {
        return !!target && (target.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || '') && target.type !== 'range'));
    }

    // What an event happened on, also inside the panel's shadow root, which
    // e.target gives as the panel
    const targetOf = (e) => e.composedPath()[0] || e.target;
    const inPanel = (target) => !!panel && panel.root.shadowRoot.contains(target);

    // Registered at document-start so it runs before YouTube's own key
    // handlers, which can stop the event from reaching later listeners.
    window.addEventListener('keydown', (e) => {
        if (onHotkey(e) || e.key !== 'Escape' || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing)
            return;
        // Esc closes the panel from the page too, where the focus stays when
        // a hotkey opens it. The panel's own controls and the page's text
        // fields come first.
        const target = targetOf(e);
        if (!panel || panel.root.style.display === 'none' || inPanel(target) || isEditable(target))
            return;
        togglePanel(false);
        e.preventDefault();
        e.stopPropagation();
    }, true);

    // Does what a hotkey is for; returns whether it was one
    function onHotkey(e) {
        const target = targetOf(e), modified = e.ctrlKey || e.altKey || e.metaKey;
        // The panel's hotkey fields record keys themselves, and its other
        // controls are worked with these
        if (inPanel(target) && (target.classList.contains('key') ||
                                (!modified && /^(Enter|Tab|Escape| |Arrow.*|Home|End|Page.*)$/.test(e.key))))
            return false;
        const combo = comboFromEvent(e);
        if (!combo)
            return false;
        const letter = latinLetter(e);
        const latin = letter && comboFromEvent(e, letter);
        const pressed = (hotkey) => combo === hotkey || latin === hotkey;
        // A hotkey without Ctrl/Alt/Meta must not fire while typing
        if (!modified && isEditable(target))
            return false;
        if (pressed(settings.hotkeyToggle)) {
            applySetting('enabled', !settings.enabled);
            showToast(`Debanding ${settings.enabled ? 'on' : 'off'}`);
        } else if (pressed(settings.hotkeyPanel)) {
            togglePanel();
        } else if (PIP && pressed(settings.hotkeyPip)) {
            togglePip();
        } else {
            return false;
        }
        e.preventDefault();
        e.stopPropagation();
        return true;
    }
})();

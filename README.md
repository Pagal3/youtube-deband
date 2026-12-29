# YouTube Deband

A userscript that removes color banding from YouTube video in the browser, using
WebGL and WebGPU ports of [mpv](https://mpv.io/)'s deband shaders with mpv's own
parameters.

![Original above, debanded below: the bands in a dark night sky turn into a smooth gradient](docs/deband-night.png)

<sub>Top: the video as the browser shows it. Bottom: debanded with the default settings.
Colors and contrast are untouched. YouTube's 480p stream of HERO at 1:40, as shown
in fullscreen on a 1080p screen; more in [Comparison](#comparison).</sub>

**Features**

- mpv's **gpu-next** (libplacebo) and **gpu** debanding, plus **Fast** and
  **Fastest** modes for weak GPUs and integrated graphics
- mpv's four deband parameters, presets, and import from your own `mpv.conf`
- Export and import of all settings, as a backup or for another browser
- Optional **CfL** chroma upscaling, ported from the shaders mpv users load
- Switching the video between YouTube's **AV1**, **VP9** and **H.264** streams,
  and a preferred codec and quality for every video
- Debanded picture-in-picture, in Chromium browsers and Firefox
- Renders with WebGL2, WebGL1 or WebGPU, so it also runs in Tor and Mullvad Browser
- A settings panel in the player and a split-screen comparison view

**Contents:** [Install](#install) · [Usage](#usage) · [Comparison](#comparison) ·
[Modes](#modes) · [Chroma upscaling](#chroma-upscaling) · [Codecs](#codecs) ·
[Quality](#quality) · [Picture-in-picture](#picture-in-picture) · [Renderers](#renderers) · [Compatibility](#compatibility) · [How it works](#how-it-works) ·
[License](#license)

## Install

1. Install a userscript manager such as [Violentmonkey](https://violentmonkey.github.io/)
   or [Tampermonkey](https://www.tampermonkey.net/).
2. Open the [raw script](https://raw.githubusercontent.com/Pagal3/youtube-deband/main/youtube-deband.user.js)
   and confirm the install. Your userscript manager will pick up updates from
   the same URL.

## Usage

| Shortcut                          | Action                   |
|-----------------------------------|--------------------------|
| **Ctrl+Alt+D**                    | Toggle debanding         |
| **Ctrl+Alt+B** or the **DB** button in the player's control bar | Open the settings panel |
| **Ctrl+Alt+P** or the **PiP** button next to it | Open and close [debanded picture-in-picture](#picture-in-picture) |

Toggling shows a short message over the player, since the change can be hard
to see, and the DB and PiP buttons are dimmed while debanding is off. The
shortcuts can be re-recorded on the panel's **Advanced** tab. They also work on
Cyrillic, Greek and other non-Latin keyboard layouts, by the place of the key.

### Settings panel

<p>
  <img src="docs/panel-deband.png" width="270" align="top" alt="Settings panel, Deband tab: mode, preset, the four parameters and split compare">
  <img src="docs/panel-picture.png" width="270" align="top" alt="Settings panel, Picture tab: codec, quality, chroma upscaling, YCbCr matrix, luma snapping, dither, Smooth Ambient mode and picture-in-picture">
  <img src="docs/panel-advanced.png" width="270" align="top" alt="Settings panel, Advanced tab: renderer, shortcuts, export, import and reset">
</p>

The panel has three tabs:

- **Deband**: the mode, presets, the four parameters and the split-screen
  comparison
- **Picture**: the video codec, the preferred quality, chroma upscaling, the
  YCbCr matrix, luma snapping, output dithering, smoothing Ambient mode and
  picture-in-picture
- **Advanced**: the renderer, shortcuts, exporting and importing settings and
  mpv options, and resetting

The switch in its title bar turns debanding on and off, and Esc closes it.
Drag the panel by its title bar to move it (it remembers where);
double-click the title bar to put it back. Settings that Fast and Fastest
don't use are dimmed while one of them is picked. Changes apply to every open
YouTube tab at once, except that a preferred codec or quality leaves the
videos already playing in other tabs alone.

The line at the bottom says what is being debanded and how fast; the Advanced
tab adds the details under **Renderer**.

If the GPU can't keep up with a video for 5 seconds, a message over the page
says so and offers the next lighter [mode](#modes). **Not now** stops it for
the mode you're in; the Deband tab goes on saying so while it lasts.

| Setting          | Default    | mpv option                           |
|------------------|------------|--------------------------------------|
| Mode             | `gpu-next` | `--vo`                               |
| Iterations       | 1          | `--deband-iterations`                |
| Threshold        | 48         | `--deband-threshold`                 |
| Range            | 16         | `--deband-range`                     |
| Grain            | 32         | `--deband-grain`                     |
| Chroma upscaling | Browser    | `--glsl-shaders=CfL_Prediction.glsl` |

The parameter sliders only cover the useful part of mpv's ranges (iterations
up to 8, threshold up to 256, grain up to 128), while the number fields next to
them take everything mpv does. Values past the point of diminishing returns
that mpv's manual describes turn amber with a note on why: more than 4
iterations, a threshold over 128, grain over 64, or a range over 24 with
several iterations.

### Presets

Pick a preset under **Preset** to set the four deband values at once. The mode
and the other settings stay as they are.

| Preset      | Iterations | Threshold | Range | Grain | For                                              |
|-------------|------------|-----------|-------|-------|--------------------------------------------------|
| Default     | 1          | 48        | 16    | 32    | mpv's defaults                                   |
| Subtle      | 1          | 32        | 16    | 16    | High bitrate 1080p and up                        |
| Animation   | 4          | 35        | 16    | 4     | Anime and cartoons, where grain shows on flat colors |
| Strong      | 4          | 66        | 20    | 32    | Broad bands in skies, fog and gradients          |
| Aggressive  | 4          | 100       | 8     | 32    | Hard, close-set steps like blocky dark scenes    |
| Low bitrate | 4          | 128       | 16    | 48    | 480p and below, heavily compressed uploads       |

To make your own, set the values, type a name under them and click **Save**, or
[import the profiles of your mpv.conf](#importing-from-mpv). Saving under a name
you already used updates that preset, and the bin button next to the list
removes the selected one. When the values match no preset, the list shows
**Custom**. **Reset all settings** doesn't remove your presets.

### Exporting and importing settings

**Export** on the Advanced tab gives every setting and your presets as text:
**Copy** puts it on the clipboard, and **Save file** saves it as
`youtube-deband-settings.json`. Use it as a backup, since removing the script
from your userscript manager can remove the settings with it, or to move them to
another browser.

To bring them back, paste the text into **Import** under it, drop the file on it
or pick it with **Open file**. That lists the settings that differ from yours
and each preset, and changes nothing until you click **Import**. Untick what you
don't want, such as the settings when someone sent you their presets. A preset
named like one of yours replaces it, which the list says first.

Values this version can't take are left out and listed, so an edited file or
one from another version can't break anything. The panel's position and the
messages dismissed with **Not now** aren't exported.

### Importing from mpv

<img src="docs/panel-import.png" width="270" align="right" alt="Import: a pasted config, the values it sets with an Apply button, and two profiles ticked to save as presets">

**Import** on the Advanced tab also takes a whole `mpv.conf` (pasted, dropped
on it or picked with **Open file**), a few lines of one, or an mpv command line.
It reads them the way mpv does at startup and shows what they come to, without
changing anything yet:

- **Apply** sets what the top level gives, including the profiles a top-level
  `profile=<name>` applies: `deband=yes`, the four `deband-*` values, `vo`
  (`gpu` or `gpu-next` as the mode; Fast and Fastest count as gpu-next and stay
  picked) and `glsl-shaders` (a CfL shader as the chroma upscaling).
- **Save as presets** keeps the ticked profiles as [presets](#presets). Every
  profile that sets `deband-*` values is listed, also auto profiles
  (`profile-cond`), whose conditions can't be checked in a browser. A preset
  holds the four deband values the profile ends up with on top of the profiles
  it includes and the top level, but not its `vo` or shaders.

A profile named like one of your presets replaces it, which the list says
first. One named like a built-in preset is saved as, for example, "Strong (mpv)".

If the text sets any of the four `deband-*` values, the ones it leaves out get
mpv's defaults, as they would in mpv, and are marked as such. Other settings it
doesn't mention stay as they are.

Whatever can't be used is listed underneath: values mpv would reject, profiles
that aren't in the text, and `include` lines, since the script can't open other
files.

`deband=no` is left out, so an import never turns debanding off. Configs often
set it at the top level and turn debanding back on in an auto profile, for
example one for network streams, which is what YouTube is.

### Copying to mpv

**Copy** next to **For mpv** on the Advanced tab copies the debanding settings in
effect as `mpv.conf` lines, with your presets as profiles. Fast and Fastest are
copied as `vo=gpu-next`. For a backup or another browser,
[export all settings](#exporting-and-importing-settings) instead, since mpv has
no counterpart for the codec, quality, renderer and other settings.

## Comparison

Each image shows the same part of one frame of a YouTube stream, original on the
left or top and debanded on the right or bottom, as they look in fullscreen on
a 1080p screen.
Except in the one marked ×5, colors and contrast are the video's own. Click an
image to see it at full size, and turn up the screen's brightness for the dark
ones.

A cloudy sky in Cosmos Laundromat at 3:52, 480p, default settings. The original
is a patchwork of flat blocks:

![Original above, debanded below: the blocky sky behind a character turns smooth](docs/deband-sky.png)

The same sky in 1080p, where the blocks are smaller but still there:

![Original vs debanded, a cloudy sky in 1080p](docs/deband-1080p.png)

Dark fog in Spring at 5:34, 1080p, default settings. Dark areas band the most,
since the encoder spends the fewest bits there:

![Original vs debanded, dark fog in 1080p](docs/deband-dark.png)

The same picture with the contrast of both sides stretched 5×, to show what is
there on any screen. The default settings soften most of the blocks and leave
faint traces of the hardest ones:

![Original vs debanded, the same dark fog with the contrast stretched 5×](docs/deband-contrast.png)

Lamplight on a wall in Charge at 1:58, 480p, with the **Low bitrate** preset,
which smooths the hard edges of heavily compressed video and adds some grain:

![Original vs debanded, lamplight on a wall in 480p](docs/deband-lowbitrate.png)

<sub>HERO and [Cosmos Laundromat](https://gooseberry.blender.org) © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
Spring and Charge © Blender Foundation, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), [studio.blender.org](https://studio.blender.org).
All cropped and labeled, one with the contrast stretched.</sub>

## Modes

| Mode         | Based on                                    | For                                   |
|--------------|---------------------------------------------|---------------------------------------|
| **gpu-next** | libplacebo's `pl_shader_deband()`, mpv's default | Most systems (the default)       |
| **gpu**      | mpv's legacy `pass_sample_deband()`         | Matching mpv's `vo=gpu`               |
| **Fast**     | gpu-next cut down to a single pass          | Weak GPUs                             |
| **Fastest**  | Fast's changes alone, on a small overlay    | GPUs on which Fast stutters           |

- **gpu-next** ports [libplacebo](https://code.videolan.org/videolan/libplacebo)'s
  `pl_shader_deband()`
  ([`src/shaders/sampling.c`](https://code.videolan.org/videolan/libplacebo/-/blob/master/src/shaders/sampling.c)),
  with mpv's option mapping from
  [`video/out/vo_gpu_next.c`](https://github.com/mpv-player/mpv/blob/master/video/out/vo_gpu_next.c).
- **gpu** ports mpv's `pass_sample_deband()`
  ([`video/out/gpu/video_shaders.c`](https://github.com/mpv-player/mpv/blob/master/video/out/gpu/video_shaders.c)).

### Fast

If video stutters with debanding on, click **Fast** under **Mode** at the top
of the settings panel. It runs the gpu-next algorithm with the same
parameters, but in one pass straight from the video frame instead of four:

- no intermediate textures and no float textures or WebGL extensions
- a cheap float hash instead of the pcg3d generator, which is slow on
  WebGL1, where it is emulated without integers
- shaders are only compiled for the mode in use

To keep it cheap, it debands chroma at full resolution with the same samples as
luma (gpu-next works on half-resolution chroma), so the result is close to
gpu-next but not identical.

On a GeForce RTX 3060 at 1080p, the debanding itself (without the frame upload
that every mode shares) takes about a third of the GPU time of gpu-next on
WebGL2, and a twentieth on WebGL1. That was measured before Fast snapped luma,
which adds 10 to 20% to its total.

### Fastest

Try Fast first, and pick **Fastest** only if that stutters, as it can with 60
fps video on laptop integrated graphics. The other modes redraw every video frame on a canvas. Fastest
leaves the video to the browser and lays a small transparent canvas over it
that holds only the changes debanding makes:

- It works on at most about half a megapixel (960×540 for 16:9), whatever the
  video's resolution, and nothing is redrawn at full size.
- The video never waits for it. When the GPU is busy the overlay updates less
  often, and the video plays on.
- [Ambient mode](#ambient-mode) smoothing renders fewer pixels too.

It uses Fast's algorithm and parameters, and in still scenes it removes about as
much banding. In scenes that move, the overlay trails the video, which leaves
some banding and can look like ghosting. The browser shows the two separately,
and the overlay reaches the screen one display refresh later. On a 60 Hz laptop
it matched the picture 60% of the time with 24 fps video, and hardly ever with 60
fps, where it was a frame behind. Fast draws both together and doesn't have this.

The grain is coarser, 2×2 pixels at 1080p, and the darkest shadows are
lifted and the brightest highlights lowered by up to half a code value (of 255),
as an overlay can hardly darken what is nearly black. Black stays black.

For the least GPU work, turn off **Update with every frame**, which the panel
shows under the mode while Fastest is picked. The overlay then updates only 12
to 15 times a second, since handing the browser a new canvas costs more than
drawing it. Still scenes look the same, but the overlay is then up to five frames
behind, and a pan keeps most of its banding.

Measured in Edge on a GeForce RTX 3060, counting only what comes on top of
plain playback, Fastest takes about four fifths of Fast's GPU work at 1080p60,
and less than half with the switch off. On a laptop's Intel UHD 620, in Brave at
1080p, this is how busy the GPU was in one short run each:

| Mode                | 24 fps | 60 fps |
|---------------------|--------|--------|
| No debanding        | 6%     | 12%    |
| Fastest, switch off | 14%    | 20%    |
| Fastest             | 16%    | 30%    |
| Fast                | 22%    | 36%    |

Fast played 24 fps video about as smoothly as Fastest there, but showed fewer
frames of 60 fps video.

If video still stutters in Fastest with the switch off, the debanding isn't what
holds it up: pick 720p in YouTube's quality menu, and check that the browser
decodes video in hardware.

## Chroma upscaling

YouTube video stores color (chroma) at half the resolution of brightness
(luma), and browsers upscale it bilinearly, so color bleeds a pixel or two
over sharp edges, most visibly red and blue on dark backgrounds. Under
**Chroma upscaling** on the Picture tab, **CfL** and **CfL Lite** replace that
with ports of `CfL_Prediction.glsl` and `CfL_Prediction_Lite.glsl` from
[GLSL Chroma from Luma (CfL) Prediction](https://github.com/Artoriuz/glsl-chroma-from-luma-prediction)
by João Chrisóstomo, the shaders mpv users load with `--glsl-shaders`. They
predict each pixel's color from its full resolution luma with least squares
fits over the chroma pixels around it, and fall back to a plain interpolation
where luma and chroma don't correlate. CfL Lite takes fewer samples and skips
the final smoothing pass.

- They work with gpu-next and gpu, not Fast or Fastest. On a GeForce RTX 3060
  at 1080p, where gpu-next debanding takes about 0.16 ms of GPU time per
  frame, CfL adds about 0.5 ms and CfL Lite about 0.4 ms.
- They start from the chroma plane the script rebuilds from the browser's
  RGB, which has already been through the browser's bilinear upscaling, so
  edges come out sharper than the browser's but a little softer than mpv's
  on the original file.
- mpv runs CfL on the debanded planes. Here it runs on the planes before
  debanding and the deband change is added on top, which saves debanding luma
  into a render target first.
- An `mpv.conf` pasted into **Import** that loads either shader picks it.

## Codecs

YouTube offers most videos in three codecs, and its player picks one, usually
AV1 where the browser can decode it and VP9 elsewhere. **Codec** on the
Picture tab shows which one the video is playing and changes it:

- The **AV1**, **VP9** and **H.264** buttons switch the video you're watching.
  It carries on from where it was, at the same speed, and stays paused if it
  was. The switch lasts for that video; the next one plays in the preferred
  codec. Codecs the video doesn't come in, or the browser can't play, are
  dimmed, with the reason when you hover over them.
- **Preferred** picks the codec for every video. Videos that don't come in it
  play in what YouTube picks, and changing it applies to the video you're
  watching straight away.

| Codec | Decoded by the GPU on                                   | But                                                                    |
|-------|---------------------------------------------------------|------------------------------------------------------------------------|
| AV1   | GPUs from about 2020 on (NVIDIA RTX 30, Intel 11th gen) | Older GPUs leave it to the CPU, which can stutter at high resolutions  |
| VP9   | Most GPUs from 2016 on                                  | Takes more data than AV1 for the same picture                          |
| H.264 | Nearly every GPU                                        | YouTube usually offers it only up to 1080p, and it takes the most data |

Debanding works the same on all three. On integrated graphics without AV1
decoding, VP9 or H.264 leaves it more headroom.

Ads play in whatever YouTube picks for them. The script steers the player by
removing the other codecs' streams from the list it picks from, and doesn't
touch what the browser reports it can play, which the ads and YouTube's own
capability checks rely on.

## Quality

**Quality** on the Picture tab picks the quality for every video, and shows
the size of the video playing. Changing it applies to the video you're
watching straight away.

- **Auto** (the default) leaves it to YouTube, which goes by your connection
  and the size of the player.
- **Highest** plays the best each video comes in.
- **144p** to **4320p** plays that quality. Videos that don't reach it play in
  the best they have, so 1440p on a 1080p video plays 1080p.

The quality is held, as when you pick one in YouTube's own quality menu, so on
a slow connection the video buffers instead of dropping to a lower one. That
menu keeps working: a pick there lasts for that video, also when you switch
its codec, and the next one plays in the preferred quality.

The codec counts too: H.264 usually stops at 1080p, so a preferred H.264 caps
the quality there. Ads and the previews that play over thumbnails are left
alone.

Another extension that sets the quality, such as Video Quality Fixer for
YouTube, overrides this one, since the script takes any later change for a
pick in YouTube's menu. Use one or the other.

## Ambient mode

YouTube's Ambient mode is the colored glow around the player: on the sides in
theater mode, under and around the player in the default view, around
Shorts, and in fullscreen when the video doesn't fill the screen. It bands
badly, and not because of the video: YouTube draws a blurred storyboard
thumbnail into a canvas of about 110×75 pixels and lets the browser stretch
it over an area up to twice the player's size, rounding the result to 8 bits.

![YouTube's Ambient mode glow, in vertical stripes, vs the smoothed one](docs/ambient.png)

<sub>Part of the glow left of the player in theater mode, Big Buck Bunny at 2:27, paused.
Left: YouTube's. Right: smoothed. Enlarged 3×, with the colors and contrast untouched.
Big Buck Bunny © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).</sub>

**Smooth Ambient mode** on the Picture tab (on by default) redraws it on a
canvas of its own at the screen's resolution, from YouTube's own small
canvases: a cubic B-spline upscale without bilinear stretching's creases, and
YouTube's crossfade between thumbnails worked out in float, then dithered to 8
bits. It keeps YouTube's colors and timing; only the steps go. It follows the
on/off switch and Ctrl+Alt+D, so toggling compares both.

To read YouTube's canvases, the script has the storyboard images load with
CORS, which YouTube's image server allows. If one ever doesn't, that glow is
left as YouTube draws it. The redraw only runs when YouTube changes the
thumbnail (every few seconds while playing) and during its crossfade, and a
large glow is rendered at up to 4 megapixels and scaled up by the browser.

## Picture-in-picture

The browser's own picture-in-picture shows the video without debanding. The
**PiP** button in the player's control bar, Ctrl+Alt+P or **Open debanded
window** on the Picture tab open a window that is debanded, in whichever mode you
use. It stays on top of other windows, keeps playing while the YouTube tab is in
the background, and goes on with the next video.

Moving the mouse over it shows play and pause, a seek bar and the time. Space or
K pauses, ← and → skip 5 seconds, J and L 10, and the script's shortcuts work in
it too. YouTube's captions are shown in it as plain text. Closing it, or pressing
Ctrl+Alt+P again, puts the video back in the page.

What happens with the browser's own picture-in-picture depends on the browser:

| Browser                    | Its own picture-in-picture                             |
|----------------------------|--------------------------------------------------------|
| Chrome, Edge, Brave, Opera | Replaced by the debanded window if it opens within a few seconds of a click in the page, such as from the video's right-click menu. Otherwise, from the browser's toolbar say, it stays, with a hint about the PiP button. |
| Firefox, Tor / Mullvad Browser | Stays as it is. Firefox doesn't tell pages that its button was used, so use the PiP button instead. |

**Replace the browser's own** on the Picture tab turns the replacing off.
**PiP button in the player**, below it, removes the PiP button from the control
bar when turned off; the shortcut and the panel still open the window.

The window needs a browser with Document Picture-in-Picture; without it there is
no PiP button. It was tested in Edge 159, Firefox 162 and Mullvad Browser 153.
Shorts have no PiP button, but the shortcut and the panel work there. Browsers
don't allow the window from inside another page, so embeds don't have it.

## Renderers

**Renderer** on the Advanced tab picks the graphics API. **Auto** (the
default) uses WebGL2, or WebGL1 where the browser has no WebGL2.

- WebGL copies each video frame into a texture and debands the copy. The copy
  is made in the one form Chromium can do straight from the decoded frame on
  the GPU; the other forms took about twice the GPU work on an RTX 3060.
- The WebGPU renderer runs the same passes with the shaders ported to WGSL.
  Given the same frame, gpu-next and CfL produce the same pixels as on WebGL2.
  gpu and Fast differ by a code value or two in places, because their
  random numbers come from float hashes that round differently on each API.
- WebGPU imports the video frame as an external texture instead of copying
  it. Where a browser can't import video it copies the frame like WebGL2 does.
- WebGL2 is also the lighter one since 1.17.0 made its copy cheaper: in Edge on
  an RTX 3060 at 1080p60, WebGPU took about 17% more GPU work in gpu-next and
  85% more in Fast. Other GPUs may differ.
- Auto used to prefer WebGPU, but in Brave a vertical line would flash across
  the video for a single frame now and then, and that hasn't been seen on
  WebGL2. The likely cause is WebGPU reading a frame before the decoder has
  finished it, though that isn't confirmed.
- [Fastest](#fastest) always uses WebGL, also with WebGPU picked, which took
  more GPU time for the same overlay.
- Each video frame is debanded once. In Firefox it is done twice, on two display
  frames in a row, because Firefox doesn't tell exactly when the picture changes.
- If the browser takes the GPU away (a driver reset, say), the renderer is set
  up again. If WebGPU fails while rendering, or is taken away twice within half
  a minute, the video plays as it is and the panel says so. Picking Auto goes
  back to WebGL.

Nothing is drawn while debanding is off, while the player is scrolled out of
view, or while the video plays in the browser's own picture-in-picture window
(which shows it without debanding, unlike [the script's](#picture-in-picture)). Half a minute after debanding is turned
off, its GPU memory is freed too.

## Compatibility

### Browsers

| Browser                         | Status                                                          |
|---------------------------------|-----------------------------------------------------------------|
| Chrome, Edge, Brave, Opera      | Full support                                                    |
| Firefox                         | Full support                                                    |
| Safari 15.4+                    | Should work, less tested                                        |
| Tor / Mullvad Browser           | WebGL1 fallback; fingerprinting protection limits video to 1080p and has it render per display frame instead of per video frame |
| WebGL disabled (NoScript, safest security level) | Not supported; the video plays normally        |

WebGPU, if you pick it, needs Chrome or Edge 113+, Safari 26+ or Firefox 141+
on Windows, and has only been tested in Chromium.

### Userscript managers

Violentmonkey (recommended), Tampermonkey, Greasemonkey, FireMonkey and
Userscripts for Safari. Since 1.21.0 the settings have been tested in
Violentmonkey, in Edge, Firefox and Mullvad Browser.

The manager keeps your settings and presets, one copy for YouTube and for
embeds on every site. Clearing YouTube's site data, or a browser that does so
when it closes, doesn't touch them. Up to 1.20.0 they were in youtube.com's
`localStorage`; the first www.youtube.com page you open after updating moves
them over.

### Pages

Watch pages, theater mode, fullscreen and embeds (including
youtube-nocookie.com). YouTube Music is excluded. Shorts work, their Ambient
mode included (tried in Edge). m.youtube.com is untested, and on mobile there
is no DB button. Live chat is left out, so the shortcuts don't work while it
has the focus. The preferred codec and
quality apply in embeds too (tried in Edge).

### Videos it skips

It shows a notice, and the video plays undebanded:

- DRM protected video (purchased or rented movies, some Premium content).
  Browsers don't let WebGL or WebGPU read it.
- HDR (PQ/HLG, BT.2020). Browsers don't give scripts the full HDR signal:
  WebGL receives it cut to 8 bits, and WebGPU receives it already converted
  to SDR, so debanding it would look worse than the video it replaces.
  YouTube sends HDR only to HDR displays, so on an SDR display you get the SDR
  version, which is debanded as usual. Detecting HDR needs WebCodecs
  (`VideoFrame`).
- 360° and VR video. YouTube draws the part you look at itself, on a canvas over
  the video. In the [picture-in-picture](#picture-in-picture) window, which shows
  the whole flat picture, it is debanded.
- Resolutions above the browser's texture limit.

Some SD videos are encoded as BT.601 rather than BT.709. The script asks the
browser which one it converts a video with, which needs WebCodecs too; without it, set
**YCbCr matrix** to BT.601 on the Picture tab for those. 4K and higher work,
but the cost grows with resolution.

## How it works

Like mpv, the script debands the Y and subsampled CbCr planes separately
before color conversion. It undoes the browser's YCbCr→RGB conversion,
rebuilds the planes, debands each one, converts back and draws on a canvas
laid over the `<video>`. Toggling it swaps that canvas in and out, placed so
the picture doesn't move. For picture-in-picture, the `<video>` and the canvas
move to a window of the script's own. In [Fastest](#fastest) that canvas is transparent and
holds only the changes.

A mode's shaders are compiled in the background the first time you use it. Until
they are ready, the mode before goes on, or the video plays as it is.

## Development

The script is one file without a build step. The tests need Node.js 22.12 or
later and Chrome or Edge:

```
npm install
npm test
```

They run the script in a headless browser on a stand-in for YouTube's page, with
nothing going online, and check the picture, the panel, the settings, codecs and
picture-in-picture. Everything is drawn on the CPU, so no GPU is needed. Set
`BROWSER_PATH` to use another Chromium browser.

The picture tests take most of the time. `npm run test:quick` leaves them out.

GitHub runs all the tests on every push to `next` or `main`. Userscript managers
update from `main`, so push to `next` first, and to `main` once the tests pass:

```
git push origin main:next
git push origin main
```

`npm run test:live` checks the parts that depend on YouTube on a real watch page.
Run it when something stops working, as YouTube changes often.

## License

LGPL-2.1-or-later, matching libplacebo and mpv, whose shaders this ports.
See [LICENSE](LICENSE). The CfL shaders are ported from MIT licensed code,
whose notice is kept with the port in the script.

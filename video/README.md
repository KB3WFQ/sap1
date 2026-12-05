# One-minute videos of every program on every machine

`trace.js` runs each program on each machine it lists, with the same emulator core and data as the web dashboard, and records every clock cycle. `render.py` turns one trace into a 3840 x 2160, 30 fps, 60-second H.264 video in the dashboard's layout (Night theme):

- 0-3 s: title card.
- Then the clock steps at 1.5 Hz for about 14 s, with a caption for every step (what drives the bus, what latches it, the control lines on), and speeds up over 8 s so the run ends inside the minute. Short programs run slowly the whole way.
- Once the clock is faster than the frame rate, each LED glows for the share of the frame it was lit, and the listing marks the lines that ran.
- The output tape fills in against the program's `@expect` list.
- Last 6 s: a PASS / FAIL / DONE card with the reason for the known failures (the 2018 ROMs, the Logisim ROM before the STA fix).

```
node video/trace.js video/traces                       # all machine:program pairs (or list some: h02:primes)
python3 video/render.py video/traces/h02__primes.json video/out/h02__primes.mp4
python3 video/render.py TRACE OUT.mp4 --no-video --stills 200,1400   # check frames as PNG
python3 video/render.py TRACE OUT.mp4 --thumb OUT.jpg                # 1280 x 720 thumbnail
python3 video/render_queue.py NAME ...                 # a list of traces into video/out/, skipping finished ones
```

## Shorts and Reels

`render_short.py` is the same run laid out vertically, 1080 x 1920, for YouTube Shorts and Instagram / Facebook Reels: two columns of registers with the bus card between them, the step caption, four lines of the listing and the output tape. It is centred left to right (it also plays on desktop, covers and grids, where nothing sits on the video); the empty band along the bottom stays for the apps' caption, and in the lower half the readouts stay left of the like / comment buttons while their cards run full width. Each Short runs the program once and is as long as it needs (at most 30 s): a short slow start, then the clock gains the same number of Hz every second until the end. It opens on a splash with the full R3 Radio Research logo and carries the R3 tile in the top right corner of every frame. `--thumb` makes a 1080 x 1920 cover: the logo on a white circle, the title, machine and result inside the middle 3:4 that profile grids show, in the same places on every cover. The logos aren't in this repo: put `r3-logo-color-dark-1024.png` (splash), `r3-logo-color-1024.png` (cover) and `r3-mark-tile-light-opt75-512.png` (tile, optically centred) in `video/assets/` (git-ignored), or set `R3_FULL_LOGO`, `R3_COVER_LOGO` and `R3_LOGO`.

`soundtrack.py` adds sound made from the run itself: a tick on every clock edge (they run together into a buzz as the clock speeds up; above 100 Hz the tick rate keeps rising, but more slowly), a note for each output picked by its value, a sour low note for a wrong output, and a chime or buzz on the result card. It copies the video stream untouched and replaces the audio track.

Each Short comes in two sets with the same stack of cards (modules 52 high, three listing lines, and an output card with room for three rows of output boxes; each program uses one to three rows, with boxes sized to its number of outputs, so every output is in view from the start). `NAME_YouTube.mp4` starts the stack near the top and has the clock / cycle line and the "R3 Radio Research · link" footer under the progress bar. `NAME_Insta.mp4` is for Facebook and Instagram Reels, whose top bar (avatar, page name, "Reels · 26 seconds", pause / mute) covers the top 13% of the frame: `R3_LAYOUT=insta` starts the stack 80 units lower, at 14%, and leaves the text under the progress bar out to stay clear of the bottom bar. Both use the same cover.

```
python3 video/render_short.py TRACE video/out_short/NAME.mp4      # or: render_queue.py --short NAME ...
R3_LAYOUT=insta python3 video/render_short.py TRACE video/out_short_insta/NAME.mp4   # or: render_queue.py --short --insta
python3 video/render_short.py TRACE x.mp4 --thumb NAME.jpg         # cover image
python3 video/soundtrack.py TRACE video/out_short/NAME.mp4 video/shorts_final/NAME_YouTube.mp4 --short
python3 video/soundtrack.py TRACE video/out_short_insta/NAME.mp4 video/shorts_final/NAME_Insta.mp4 --short
```

Needs Python 3 with Pillow and NumPy, ffmpeg with libx264 (`FFMPEG=` to pick one), Lato and DejaVu Sans Mono (looked up in `video/fonts/` first, then the usual system folders). Display names (Title Case) are in `names.py`.

Cost: about 4 minutes per video on a 2-core / 4-thread i3 (x264 `-preset slow -crf 16`); about 55 MB per video.

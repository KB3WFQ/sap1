#!/usr/bin/env python3
"""Vertical 1080 x 1920 version of render.py, for YouTube Shorts and Instagram / Facebook Reels.

Same trace, pacing, LED persistence and result card as the 16:9 videos, laid out for a phone: two columns of
registers with the bus card between them (bus LEDs in a row, their wires running down the card), a caption of
the current step, four lines of the listing and the output tape. Centred left to right; what matters stays clear of
the apps' overlays: the caption and channel name along the bottom, and (in the lower half) the like / comment buttons.

Usage: render_short.py TRACE.json OUT.mp4 [--frames N] [--start F] [--stills a,b] [--crf 16] [--preset slow]
       [--threads N] [--no-video] [--thumb COVER.jpg]
"""
import math
import os
import pathlib
import re

import numpy as np  # noqa: F401  (render's helpers return numpy arrays)
from PIL import Image, ImageDraw

import render
from render import (C, DRV, LAT, LEVELS, LINK, S, Ctx, digit_img, format_display, hz_text, lerp, put_led,
                    put_text, wrap)

HERE = pathlib.Path(__file__).resolve().parent

# design units: 540 x 960 (S = 2 pixels per unit)
UW, UH = 540, 960

# The R3 tile, burned into every frame and the cover, the same 104 px as the channel's other Shorts (they put it at
# the top left; here the title is there, so top right). On this dark layout the white tile (black-and-red mark on
# white) reads better than the dark one the camera Shorts use. This is the optically centred version (the mark moved
# right and down by 75% of the gap between the tile centre and the ink's centre of mass), chosen 2026-12-04. The logo
# isn't in this repo: put r3-mark-tile-light-opt75-512.png in video/assets/ (git-ignored) or point R3_LOGO at it.
LOGO = pathlib.Path(os.environ.get("R3_LOGO", HERE / "assets" / "r3-mark-tile-light-opt75-512.png"))
LOGO_PX, LOGO_X, LOGO_Y = 104, UW * S - 48 - 104, 110   # pixels; right edge lines up with the content (X1)
# The opening splash shows the full R3 logo (logo A, dark-background colours) in the middle instead of the tile.
FULL_LOGO = pathlib.Path(os.environ.get("R3_FULL_LOGO", HERE / "assets" / "r3-logo-color-dark-1024.png"))
# The cover shows the normal black-and-red logo A on a white circle, the whole logo inside it (no crop).
COVER_LOGO = pathlib.Path(os.environ.get("R3_COVER_LOGO", HERE / "assets" / "r3-logo-color-1024.png"))

# One fixed layout for every splash and cover (design units). Everything sits in the same place on every Short;
# only the title's size and line spacing change, and only when it can't fit its box at full size.
CARD_LOGO_Y = 340                      # logo centre (the cover's circle and the splash's logo)
CARD_TITLE = (480, 620)                # title box: the title is centred in it
CARD_TITLE_SIZE, CARD_TITLE_MIN = 36, 26
CARD_TEXT_W = 470                      # widest line
CARD_MACHINE_Y = 656                   # machine name baseline
SPLASH_LOGO_W = 300                    # the full logo on the splash
COVER_BAND = (190, 770)                # the cover's band (the 3:4 grid crop is 120..840)
COVER_CIRCLE_D = 220
COVER_LOGO_FIT = 0.68                  # logo width / circle diameter: its corners stay inside the circle
COVER_PILL = (686, 730, 132)           # result pill: top, bottom, width (always shown: PASS, FAIL or DONE)
# Centred left to right (user 2026-12-04: the earlier left shift, 16 | 72, looked off on desktop, covers and grids,
# where nothing sits on the video). The like / comment column only covers the right edge below about mid-height, so
# readouts in the lower half (caption text, output count and tape) stay left of SAFE_R; their cards run full width.
# The empty band at the bottom stays: the apps' title, channel and caption cover it on phones.
X0, X1 = 24, 516                       # content, 24 units each side
SAFE_R = 468                           # lower-half readouts end left of this
COLW, BUSW, GAP = 190, 96, 8
LEFT = (X0, X0 + COLW)
BUS = (LEFT[1] + GAP, LEFT[1] + GAP + BUSW)
RIGHT = (BUS[1] + GAP, X1)
MOD_H, LED_Y = 52, 34                  # module height; LED row from a module's top
OUT_ROWS = 3                           # the output card always has room for 3 rows of standard boxes

# Two sets (user 2026-12-05). Both use the same stack of cards, top to bottom: header, board (modules 52 high),
# step caption, listing (3 lines), output card with room for 3 rows of output boxes (user: "enough room for 3
# rows of output on all"; how many rows a program uses and how big its boxes are is chosen per program, see
# draw_outputs), then the progress bar. Only where the stack starts and the text under the bar differ:
#   youtube: header at the top (YouTube's overlay sits right on it, Robert checked on his phone); clock and cycle
#            text and the "R3 Radio Research · link" footer under the bar.
#   insta:   R3_LAYOUT=insta (render_queue.py --insta, out_short_insta/): Facebook's Reel top bar covers the top
#            13.2% of the frame (measured in Business Suite's preview), so the header and tile start 80 units
#            lower, at 14%; to stay clear of the bottom bar (from 93.7%) there is no text under the progress bar.
LAYOUT = os.environ.get("R3_LAYOUT", "youtube")
if LAYOUT not in ("youtube", "insta"):
    raise SystemExit(f"R3_LAYOUT must be youtube or insta, not {LAYOUT!r}")
DY = 80 if LAYOUT == "insta" else 10    # youtube: "the tiniest smidge" lower than the top (Robert, 12-05)
LOGO_Y = 110 + DY * S
HEAD_Y = (74 + DY, 98 + DY)            # title and machine-line baselines
BOARD = (HEAD_Y[0] + 44, HEAD_Y[0] + 44 + 352)
CAP = (BOARD[1] + 8, BOARD[1] + 8 + 76)
LIST = (CAP[1] + 8, CAP[1] + 8 + 92)    # 3 listing lines
OUT_BOX = (32, 22, 4)                  # standard output box: width, height, gap
OUTP = (LIST[1] + 8, LIST[1] + 8 + 25 + OUT_ROWS * OUT_BOX[1] + (OUT_ROWS - 1) * OUT_BOX[2] + 10)
TL = OUTP[1] + 16                      # progress bar
TL_TEXT = LAYOUT == "youtube"          # "Clock 133 Hz" / "cycle 848 of 1,938" under the bar
FOOTER = LAYOUT == "youtube"           # "R3 Radio Research · link" under that

# Timing: each Short is as long as its program needs, at most 30 s. The clock starts slow enough to read the first
# captions and then gains the same number of Hz every second until the program ends (no cruise at a fixed speed).
# The run time grows with the number of outputs, so they arrive at a countable pace; tiny programs get enough time
# to see each step.
S_INTRO, S_HOLD, S_OUTRO = 2.5, 1.0, 4.5
S_R0 = 1.5                             # clock rate at the start (Hz)
S_SLOW = 3.0                           # seconds at S_R0 before the clock starts speeding up
S_MAX_RUN = 30.0 - S_INTRO - S_HOLD - S_OUTRO
S_MIN_RUN = 8.0


def balanced_wrap(text, fname, size, maxw):
    """Wrap into the fewest lines, with the lines as even as possible (no lone word on the last line)."""
    lines = wrap(text, fname, size, maxw)
    w = maxw
    while w > 40 and len(wrap(text, fname, size, w - 4)) == len(lines):
        w -= 4
    return wrap(text, fname, size, w)


def title_lines(title, fname, size, maxw):
    """Wrap a title; when it doesn't fit on one line, a part in parentheses, like (3n + 1), gets its own line."""
    if render.font(fname, int(size * S)).getlength(title) <= maxw * S:
        return [title]
    out = []
    for seg in re.split(r"\s*(\([^)]*\))\s*", title):
        if seg:
            out += balanced_wrap(seg, fname, size, maxw)
    return out


def short_spec(m):
    ab = m["addrBits"]
    left = [dict(id="clock", title="Clock", kind="clockt"),
            dict(id="pc", title="Program counter", colors=["green"] * ab, val="pc", drv="PC", lat=[], kind="pc")]
    if m["hasSP"]:
        left.append(dict(id="sp", title="Stack pointer", colors=["blue"] * 8, val="sp", drv="SP", lat=["SP"]))
    left += [dict(id="mar", title="Memory address", colors=["yellow"] * ab, val="mar", lat=["MAR"]),
             dict(id="ram", title="RAM", colors=["red"] * 8, val="ram", drv="RAM", lat=["RAM"]),
             dict(id="ir", title="Instruction", colors=["blue"] * 4 + ["yellow"] * 4, val="ir", drv="IR", lat=["IR"])]
    right = [dict(id="a", title="A register", colors=["red"] * 8, val="a", drv="A", lat=["A"]),
             dict(id="alu", title="ALU", colors=["red"] * 8, val="alu", drv="ALU", drv2="LOGIC", lat=[], kind="alu"),
             dict(id="b", title="B register", colors=["red"] * 8, val="b", drv="B", lat=["B"]),
             dict(id="flags", title="Flags", kind="flags", lat=["FLAGS"]),
             dict(id="out", title="Output", kind="out", lat=["OUT"], h=92)]
    return left, right


def place(items, x0, x1):
    y0, y1 = BOARD
    hs = [it.get("h", MOD_H) for it in items]
    gap = min(28.0, (y1 - y0 - sum(hs)) / max(1, len(items) - 1))
    y = y0 + (y1 - y0 - sum(hs) - gap * (len(items) - 1)) / 2
    out = []
    for it, h in zip(items, hs):
        out.append((it, (x0, y, x1, y + h), False))
        y += h + gap
    return out


class Short(render.Video):
    W, H = UW * S, UH * S

    def __init__(self, tr):
        super().__init__(tr)
        left, right = short_spec(self.m)
        lmods, rmods = place(left, *LEFT), place(right, *RIGHT)
        self.mods = lmods + rmods
        self.side = {**{s["id"]: "L" for s, _, _ in lmods}, **{s["id"]: "R" for s, _, _ in rmods}}
        self.lh = 16.5
        self.lcol = dict(num=22, bytes=48, code=118, fs=12, base=12.5)
        self.list_box = (X0 + 8, LIST[0] + 26, X1 - 8, LIST[1] - 8)
        self.vis = int((self.list_box[3] - self.list_box[1] - 8) // self.lh)
        self.fade_h = 6
        self.scroll_lead = 1           # the running line sits second from the top
        if not LOGO.exists():
            raise SystemExit(f"R3 tile not found: {LOGO} (copy r3-mark-tile-dark-256.png into video/assets/ or set "
                             "R3_LOGO)")
        self.logo = Image.open(LOGO).convert("RGBA").resize((LOGO_PX, LOGO_PX), Image.LANCZOS)

    def finish(self, img, t=None):
        """The R3 tile in the top right of every frame, splash and result card included."""
        img.paste(self.logo, (LOGO_X, LOGO_Y), self.logo)
        return img

    # ------------------------------------------------------------------ pacing
    def pacing(self):
        M = float(self.n - 1)
        self.M = M
        nout = len(self.tr["outputs"])
        run = min(S_MAX_RUN, max(S_MIN_RUN, 6.0 + 1.0 * nout, min(M / S_R0, 14.0)))
        self.run_s = run
        self.intro, self.hold, self.outro = S_INTRO, S_HOLD, S_OUTRO
        self.content = run + S_HOLD
        self.total = S_INTRO + self.content + S_OUTRO
        if M <= S_R0 * run:
            self.mode = ("uniform", M / run)
            return
        # S_R0 for S_SLOW seconds, then constant acceleration (the same Hz gained every second) to the end:
        # M = S_R0 * run + accel * (run - S_SLOW)^2 / 2
        self.mode = ("accel", 2 * (M - S_R0 * run) / (run - S_SLOW) ** 2)

    def pos(self, t):
        if t <= 0:
            return 0.0
        if self.mode[0] == "uniform":
            return min(self.M, t * self.mode[1])
        t = min(t, self.run_s)
        u = max(0.0, t - S_SLOW)
        return min(self.M, S_R0 * t + self.mode[1] * u * u / 2)

    def rate(self, t):
        if self.mode[0] == "uniform":
            return self.mode[1]
        return S_R0 + self.mode[1] * max(0.0, min(t, self.run_s) - S_SLOW)

    def thumb_frame(self):
        return int((self.intro + 0.75 * self.run_s) * render.FPS)

    # ------------------------------------------------------------------ static layer
    def led_geom(self, spec, box):
        x0, y0, x1, y1 = box
        kind = spec.get("kind")
        extra_at, extra = None, 0
        if kind == "clockt":
            cols = ["blue", "red"] + ["green"] * self.tn
            extra_at, extra = 2, 8
        elif kind == "flags":
            if not self.m["hasFlags"]:
                return []
            cols = ["green"] * 3
        elif kind == "out":
            return []
        else:
            cols = list(spec["colors"])
            if kind == "pc":
                cols.append("blue")
                extra_at, extra = len(cols) - 1, 6
        n = len(cols)
        d = 14.0
        sp = min(23.0, ((x1 - x0) - 20 - d - extra) / max(1, n - 1))   # 8 LEDs span the 190-unit module
        d = min(d, sp - 3)
        geo, x = [], x0 + 10 + d / 2
        for i, col in enumerate(cols):
            if i == extra_at:
                x += extra
            geo.append((x, y0 + LED_Y, col, d))
            x += sp
        return geo

    def build_static(self):
        ss = 2
        img = Image.new("RGB", (self.W * ss, self.H * ss), C["bg"])
        ctx = Ctx(img, S * ss)
        m = self.m
        hw = LOGO_X / S - 10 - X0              # header width, stopping short of the R3 tile
        size = 26
        while ctx.length(self.title, "ui-b", size) > hw and size > 16:
            size -= 1
        ctx.text(X0, HEAD_Y[0], self.title, "ui-b", size, C["text"], maxw=hw)
        ctx.text(X0, HEAD_Y[1], self.sub, "ui", 14, C["muted"], maxw=hw)
        # modules
        self.geo = {}
        for spec, box, _ in self.mods:
            x0, y0, x1, y1 = box
            ctx.rect(x0, y0, x1, y1, fill=C["card"], outline=C["line"], width=1.5, r=8)
            ctx.text(x0 + 10, y0 + 17, spec["title"], "ui-sb", 12, C["text"])
            geo = self.led_geom(spec, box)
            self.geo[spec["id"]] = geo
            for cx, cy, color, d in geo:
                ctx.circle(cx, cy, d / 2, fill=C["ledoff"], outline=(22, 25, 31), width=0.08 * d)
            if spec.get("kind") == "flags" and not m["hasFlags"]:
                ctx.text(x0 + 10, y0 + 40, "none: JC tests A bit 7", "ui", 11, C["muted"])
            if spec.get("kind") == "out":
                dw, gap = 28, 6
                dh = dw * 50 / 30
                tw = 4 * dw + 3 * gap + 16
                bx = (x0 + x1) / 2 - tw / 2
                ctx.rect(bx, y0 + 25, bx + tw, y0 + 25 + dh + 12, fill=C["disp"], outline=C["line"], width=1, r=6)
                self.disp = (bx + 8, y0 + 31, dw, gap)
        # bus card: LEDs in a row at the top, a wire per bit running down
        bx0, bx1 = BUS
        by0, by1 = BOARD
        ctx.rect(bx0, by0, bx1, by1, fill=C["card"], outline=C["line"], width=1.5, r=8)
        ctx.text((bx0 + bx1) / 2, by0 + 17, "Bus", "ui-sb", 12, C["text"], align="c")
        self.bus_x = [(bx0 + bx1) / 2 + (i - 3.5) * 10.5 for i in range(8)]
        self.bus_led_y = by0 + 66
        for cx in self.bus_x:
            ctx.circle(cx, self.bus_led_y, 4.5, fill=C["ledoff"], outline=(22, 25, 31), width=0.8)
            ctx.rect(cx - 1.25, by0 + 76, cx + 1.25, by1 - 8, fill=C["ledoff"])
        # stubs from each module to the bus card
        self.stubs = {}
        for spec, box, _ in self.mods:
            if spec.get("kind") in ("clockt", "flags"):
                continue
            x0, y0, x1, y1 = box
            cy = y0 + LED_Y
            st = (x1, cy - 2, bx0 + 1, cy + 2) if self.side[spec["id"]] == "L" else (bx1 - 1, cy - 2, x0, cy + 2)
            self.stubs[spec["id"]] = st
            ctx.rect(*st, fill=C["line"])
        # caption, listing and output cards
        ctx.rect(X0, CAP[0], X1, CAP[1], fill=C["card"], outline=C["line"], width=1.5, r=8)
        ctx.rect(X0, LIST[0], X1, LIST[1], fill=C["card"], outline=C["line"], width=1.5, r=8)
        ctx.text(X0 + 10, LIST[0] + 17, "Program", "ui-sb", 12, C["text"])
        ctx.text(X0 + 10 + ctx.length("Program  ", "ui-sb", 12), LIST[0] + 17, self.p["file"], "mono", 11, C["muted"])
        lx0, ly0, lx1, ly1 = self.list_box
        ctx.rect(lx0, ly0, lx1, ly1, fill=C["card2"], r=5)
        ctx.rect(X0, OUTP[0], X1, OUTP[1], fill=C["card"], outline=C["line"], width=1.5, r=8)
        ctx.text(X0 + 10, OUTP[0] + 17, "Output", "ui-sb", 12, C["text"])
        # timeline track and credit (the apps' caption may cover these; nothing here is needed to follow along)
        ctx.rect(X0, TL, X1, TL + 4, fill=C["line"], r=2)
        if FOOTER:
            ctx.text(X0, TL + 46, f"R3 Radio Research · {LINK}", "ui", 11, C["muted"])
        self.static = img.resize((self.W, self.H), Image.LANCZOS)
        self.listing_layers()
        self.list_bg = self.static.crop((int(lx0 * S), int(ly0 * S), int(lx1 * S), int(ly1 * S)))

    # ------------------------------------------------------------------ one frame
    def frame(self, canvas, t_content, p0, p1, intro_a, outro_a):
        c = self.c
        k = min(int(math.floor(p1)), self.n - 1)
        finished = p1 >= self.M - 1e-9
        rate = self.rate(t_content) if 0 < t_content < self.content - self.hold and not finished else 0.0
        fast = rate > 6
        vec = self.avg(p0, p1)
        halted = bool(c["halted"][k])
        stopped = finished and not halted
        draw = ImageDraw.Draw(canvas)
        drv = self.g(vec, "drv")[::-1]
        lat = self.g(vec, "lat")[::-1]

        def dfrac(name):
            return drv[int(math.log2(DRV[name]))]

        def lfrac(name):
            return lat[int(math.log2(LAT[name]))]

        # module borders and stubs: orange while driving the bus, green while latching from it
        for spec, box, _ in self.mods:
            sid = spec["id"]
            fd = 0.0
            if spec.get("drv"):
                fd = dfrac(spec["drv"])
                if spec.get("drv2"):
                    fd = max(fd, dfrac(spec["drv2"]))
            fl = max([lfrac(x) for x in spec.get("lat", [])] + [0.0])
            if sid == "pc":
                fl = max(fl, lfrac("PCLOAD"))
            if halted or stopped:
                fd = fl = 0.0
            f = max(fd, fl)
            if f > 0.02:
                col = lerp(C["line"], C["drive"] if fd >= fl else C["latch"], min(1.0, f * 1.6))
                x0, y0, x1, y1 = box
                draw.rounded_rectangle([x0 * S, y0 * S, x1 * S - 1, y1 * S - 1], radius=8 * S, outline=col, width=3)
                if sid in self.stubs:
                    st = self.stubs[sid]
                    draw.rectangle([st[0] * S, (st[1] - 0.5) * S, st[2] * S, (st[3] + 0.5) * S], fill=col)
        # module LEDs
        for spec, box, _ in self.mods:
            geo = self.geo[spec["id"]]
            if not geo:
                continue
            kind = spec.get("kind")
            if kind == "clockt":
                clk = 0.0 if (halted or stopped or finished) else self.clock_frac(p0, p1)
                fr = [clk, 1.0 if halted else 0.0] + list(self.g(vec, "t"))
            elif kind == "flags":
                fr = list(self.g(vec, "flags"))
            else:
                fr = list(self.g(vec, spec["val"]))
                if kind == "pc":
                    fr.append(self.g(vec, "jump")[0])
            for (cx, cy, color, d), f in zip(geo, fr):
                if f > 0.5 / LEVELS:
                    put_led(canvas, cx, cy, color, d, f)
        # bus LEDs and wires
        bus = self.g(vec, "bus")
        by0, by1 = BOARD
        for i, cx in enumerate(self.bus_x):
            f = bus[i]
            if f > 0.5 / LEVELS:
                put_led(canvas, cx, self.bus_led_y, "red", 9, f)
                draw.rectangle([(cx - 3.5) * S, (by0 + 76) * S, (cx + 3.5) * S, (by1 - 8) * S],
                               fill=lerp(C["card"], C["red"], 0.28 * f))
                draw.rectangle([(cx - 1.25) * S, (by0 + 76) * S, (cx + 1.25) * S, (by1 - 8) * S],
                               fill=lerp(C["ledoff"], C["red"], f))
        # module texts
        hexv = lambda v: f"0x{v:02X}"  # noqa: E731
        for spec, box, _ in self.mods:
            sid = spec["id"]
            x0, y0, x1, y1 = box
            kind = spec.get("kind")
            vx, ty = x1 - 10, y0 + 17
            after_title = x0 + 10 + render.font("ui-sb", int(12 * S)).getlength(spec["title"]) / S + 6
            if kind == "clockt":
                val = "halted" if halted else "stopped" if stopped else "ready" if t_content <= 0 else hz_text(rate)
                put_text(canvas, after_title, ty, val, "mono", 11, C["muted"])
                put_text(canvas, vx, ty, f"T{int(c['t'][k])}", "mono-b", 12, C["text"], align="r")
            elif kind == "flags":
                if self.m["hasFlags"]:
                    fl = int(c["fl"][k])
                    put_text(canvas, vx, ty, f"S{fl >> 2 & 1} C{fl >> 1 & 1} Z{fl & 1}", "mono", 11, C["muted"], align="r")
            elif kind == "out":
                v = int(c["out"][k])
                put_text(canvas, vx, ty, f"{hexv(v)} {v}", "mono", 12, C["muted"], align="r")
                dx, dy, dw, gap = self.disp
                txt = format_display(v, self.p["display"]) if int(c["nout"][k]) or v else "   0"
                for i, ch in enumerate(txt):
                    canvas.paste(digit_img(ch, dw / 30), (int(round((dx + i * (dw + gap)) * S)), int(round(dy * S))))
            else:
                v = int(c[spec["val"]][k])
                if sid == "ir":
                    txt = "fetching…" if int(c["t"][k]) < 2 and not halted else self.tr["opNames"][v]
                elif sid in ("pc", "mar", "sp"):
                    txt = hexv(v)
                else:
                    txt = f"{hexv(v)} {v}"
                put_text(canvas, vx, ty, txt, "mono", 12, C["muted"], align="r", maxw=vx - after_title)
                if sid == "alu":
                    put_text(canvas, after_title, ty, self.strings[int(c["aluname"][k])], "mono", 11, C["accent2"],
                             maxw=vx - after_title - 56)
        # bus texts
        bx0, bx1 = BUS
        bc = (bx0 + bx1) / 2
        bv = int(c["bus"][k])
        drivers = [n for n, b in DRV.items() if int(c["drv"][k]) & b]
        if fast:
            put_text(canvas, bc, by0 + 36, "running", "mono-b", 12, C["text"], align="c")
        else:
            put_text(canvas, bc, by0 + 36, f"{hexv(bv)} {bv}", "mono-b", 12, C["text"], align="c")
            dtxt = "" if halted or stopped else "CONFLICT" if len(drivers) > 1 else \
                f"from {drivers[0]}" if drivers else "not driven"
            if dtxt:
                put_text(canvas, bc, by0 + 51, dtxt, "ui", 10.5, C["bp"] if len(drivers) > 1 else C["muted"], align="c")
        self.caption(canvas, k, fast, rate, halted, stopped, finished)
        self.draw_listing(canvas, k, p0, p1, fast)
        self.draw_outputs(canvas, k)
        # timeline
        frac = k / max(1, self.n - 1)
        draw.rounded_rectangle([X0 * S, TL * S, (X0 + (X1 - X0) * frac) * S + 1, (TL + 4) * S - 1], radius=2 * S,
                               fill=C["accent"])
        if TL_TEXT:
            left = "Halted" if halted else "Stopped" if stopped else "Ready" if t_content <= 0 else \
                f"Clock {hz_text(rate)}" + (" (fast forward)" if fast else "")
            put_text(canvas, X0, TL + 22, left, "ui-sb", 12, C["text"])
            put_text(canvas, X1, TL + 22, f"cycle {int(c['cycle'][k]):,} of {int(c['cycle'][-1]):,}", "mono", 11,
                     C["muted"], align="r")

    def caption(self, canvas, k, fast, rate, halted, stopped, finished):
        c = self.c
        t = int(c["t"][k])
        op = self.tr["opNames"][int(c["op"][k])]
        l3 = ""
        if halted:
            l1, l2 = "Halted", "HLT stopped the clock"
        elif stopped:
            l1, l2 = "Stopped", self.stop_text()
        elif fast:
            l1 = f"Running at {hz_text(rate)}"
            per = rate / render.FPS
            l2 = f"about {per:,.0f} clock cycles per video frame" if per >= 1.5 else "faster than the eye can follow"
            l3 = "Each LED glows for the share of the frame it was lit"
        else:
            l1 = f"T{t} · " + ("Fetch" if t < 2 else f"Execute {op}")
            l2 = self.strings[int(c["cap"][k])]
            word = int(c["cw"][k])
            on = [n for i, n in enumerate(self.m["signals"]) if n and (word >> i) & 1]
            l3 = "Control lines on: " + (" ".join(on) if on else "none")
        x0, y0 = X0 + 12, CAP[0]
        mw = SAFE_R - 12 - x0                  # long lines shrink before they reach the like / comment buttons
        put_text(canvas, x0, y0 + 26, l1, "ui-b", 18, C["text"], maxw=mw)
        put_text(canvas, x0, y0 + 48, l2, "mono", 12.5, C["accent"], maxw=mw)
        if l3:
            put_text(canvas, x0, y0 + 67, l3, "ui", 11.5, C["muted"], maxw=mw)

    def draw_outputs(self, canvas, k):
        x0, y0, x1 = X0, OUTP[0], X1
        exp = self.p["expect"] or []
        n = int(self.c["nout"][k])
        got = [v for _, v in self.tr["outputs"][:n]]
        mode = self.p["display"]
        total = max(len(exp), len(got))
        if not exp and not got:
            put_text(canvas, x0 + 10, y0 + 40, "This program shows its work on the bus LEDs; it has no output.", "ui",
                     11.5, C["muted"], maxw=x1 - x0 - 20)
            return
        first_bad = next((i for i, v in enumerate(got) if i >= len(exp) or exp[i] != v), -1)
        if not exp:
            summ, col = f"{len(got)} outputs", C["muted"]
        elif first_bad >= 0:
            e = exp[first_bad] if first_bad < len(exp) else None
            summ = f"#{first_bad + 1} is {got[first_bad]}" + (f", expected {e}" if e is not None else ", expected no more")
            col = C["bad"]
        elif len(got) >= len(exp):
            summ = f"all {len(exp)} expected outputs match" if len(exp) > 1 else "matches the expected output"
            col = C["ok"]
        else:
            summ, col = f"{len(got)} of {len(exp)} expected, all matching", C["muted"]
        # next to the card's "Output" title, not at its right edge (where the like / comment buttons sit)
        sx = x0 + 10 + render.font("ui-sb", int(12 * S)).getlength("Output  ") / S
        put_text(canvas, sx, y0 + 17, summ, "ui-sb", 11, col)
        rows, per_row, s = self.out_layout()
        bw, bh, gap = OUT_BOX
        cw_, ch_ = bw * s, bh * s
        area_h = OUT_ROWS * bh + (OUT_ROWS - 1) * gap
        top = y0 + 25 + (area_h - (rows * ch_ + (rows - 1) * gap)) / 2   # the rows in use, centred in the space
        page = rows * per_row
        start = 0 if total <= page else (max(len(got), 1) - 1) // page * page
        draw = ImageDraw.Draw(canvas)
        for i in range(start, min(total, start + page)):
            j = i - start
            x = x0 + 10 + (j % per_row) * (cw_ + gap)
            y = top + (j // per_row) * (ch_ + gap)
            box = [x * S, y * S, (x + cw_) * S - 1, (y + ch_) * S - 1]
            if i < len(got):
                v = got[i]
                if exp and not (i < len(exp) and exp[i] == v):
                    draw.rounded_rectangle(box, radius=5 * s * S, fill=C["bad"])
                else:
                    draw.rounded_rectangle(box, radius=5 * s * S, fill=C["card2"],
                                           outline=C["ok"] if exp else C["line"], width=3)
                put_text(canvas, x + cw_ / 2, y + 15.5 * s, format_display(v, mode).strip(), "mono-b", 11 * s,
                         C["text"], align="c")
            else:
                draw.rounded_rectangle(box, radius=5 * s * S, outline=C["line"], width=2)
                put_text(canvas, x + cw_ / 2, y + 15.5 * s, format_display(exp[i], mode).strip(), "mono", 11 * s,
                         C["dim"], align="c")

    def out_layout(self):
        """(rows, boxes per row, scale) for this program's output boxes, fixed for the whole Short: of 1, 2 or 3
        rows, the one that allows the biggest boxes in the card's 3-row space (fewer rows on a tie), boxes at most
        1.6x the standard size. A program with more outputs than 3 rows of standard boxes hold pages through
        them 3 rows at a time (none of the current programs does: primes, the longest, has 31)."""
        if getattr(self, "_outl", None):
            return self._outl
        exp = self.p["expect"] or []
        total = max(len(exp), len(self.tr["outputs"]), 1)
        bw, bh, gap = OUT_BOX
        w = SAFE_R - (X0 + 10)
        h = OUT_ROWS * bh + (OUT_ROWS - 1) * gap
        best = None
        for rows in range(1, OUT_ROWS + 1):
            per_row = math.ceil(total / rows)
            s = min((w - (per_row - 1) * gap) / per_row / bw, (h - (rows - 1) * gap) / rows / bh, 1.6)
            if best is None or s > best[2] + 1e-9:
                best = (rows, per_row, s)
        if best[2] < 1.0:
            best = (OUT_ROWS, int((w + gap) // (bw + gap)), 1.0)
        self._outl = best
        return best

    # ------------------------------------------------------------------ cards
    def card_text(self, ctx):
        """The title (centred in its fixed box) and the machine name (on its fixed line), shared by the splash and
        the cover. The title keeps its full size unless it can't fit the box; then size and spacing shrink together."""
        y0, y1 = CARD_TITLE
        size = CARD_TITLE_SIZE
        while True:
            lines = title_lines(self.title, "ui-b", size, CARD_TEXT_W)
            lh = size * 1.2
            if len(lines) * lh <= y1 - y0 or size <= CARD_TITLE_MIN:
                break
            size -= 2
        top = y0 + ((y1 - y0) - len(lines) * lh) / 2
        for i, ln in enumerate(lines):
            ctx.text(UW / 2, top + lh * i + lh / 2 + 0.36 * size, ln, "ui-b", size, C["text"], align="c")
        msize = 19
        while ctx.length(self.sub, "ui-sb", msize) > CARD_TEXT_W and msize > 14:
            msize -= 1
        ctx.text(UW / 2, CARD_MACHINE_Y, self.sub, "ui-sb", msize, C["accent"], align="c")

    def intro_card(self):
        """Splash: the full R3 logo, the program and machine in the same places as on the cover, then what the video
        is and the link."""
        im = Image.new("RGB", (self.W, self.H), C["bg"])
        if not FULL_LOGO.exists():
            raise SystemExit(f"R3 logo not found: {FULL_LOGO} (copy r3-logo-color-dark-1024.png into video/assets/ "
                             "or set R3_FULL_LOGO)")
        logo = Image.open(FULL_LOGO).convert("RGBA")
        lw = int(SPLASH_LOGO_W * S)
        lh = round(logo.height * lw / logo.width)
        logo = logo.resize((lw, lh), Image.LANCZOS)
        im.paste(logo, (int((UW * S - lw) / 2), int(CARD_LOGO_Y * S - lh / 2)), logo)
        ctx = Ctx(im, S)
        self.card_text(ctx)
        y = 696
        for ln in wrap("Every clock cycle emulated from this machine's own control ROM contents", "ui", 13, 380):
            ctx.text(UW / 2, y, ln, "ui", 13, C["muted"], align="c")
            y += 18
        if self.p["broken"]:
            ctx.text(UW / 2, 748, "This ROM fails this program: watch where it goes wrong", "ui-sb", 13.5, C["drive"],
                     align="c")
        ctx.text(UW / 2, 774, LINK, "mono", 12, C["muted"], align="c")
        return im

    def draw_outro(self, base, a):
        dark = Image.new("RGB", (self.W, self.H), (14, 16, 20))
        im = Image.blend(base, dark, 0.68 * a)
        if a <= 0:
            return im
        tag, tagc, head, detail, why = self.outro_card()
        x0, x1 = X0 + 4, X1 - 4
        tw = x1 - x0 - 40
        # (baseline from the card's top, text, font, size, colour)
        rows, y = [], 84
        for ln in wrap(head, "ui-b", 20, tw):
            rows.append((y, ln, "ui-b", 20, C["text"]))
            y += 26
        y += 2
        for ln in wrap(detail, "ui", 14, tw):
            rows.append((y, ln, "ui", 14, C["muted"]))
            y += 20
        if why:
            y += 8
            for ln in wrap(why, "ui", 14, tw):
                rows.append((y, ln, "ui", 14, C["text"]))
                y += 20
        y += 10
        for ln in wrap("Emulated clock by clock from the machine's control ROM contents", "ui", 12, tw):
            rows.append((y, ln, "ui", 12, C["muted"]))
            y += 17
        y += 5
        rows.append((y, LINK, "mono", 12, C["accent"]))
        h = y + 18
        y0 = 400 - h / 2
        card = Image.new("RGB", (self.W, self.H), C["bg"])
        ctx = Ctx(card, S)
        ctx.rect(x0, y0, x1, y0 + h, fill=C["card"], outline=tagc, width=2, r=12)
        pw = ctx.length(tag, "ui-b", 16) + 24
        ctx.rect(x0 + 20, y0 + 20, x0 + 20 + pw, y0 + 50, fill=tagc, r=15)
        ctx.text(x0 + 20 + pw / 2, y0 + 41, tag, "ui-b", 16, C["bg"], align="c")
        for yy, ln, fname, size, col in rows:
            ctx.text(x0 + 20, y0 + yy, ln, fname, size, col)
        mask = Image.new("L", (self.W, self.H), 0)
        ImageDraw.Draw(mask).rounded_rectangle([x0 * S, y0 * S, x1 * S, (y0 + h) * S], radius=12 * S, fill=int(255 * a))
        im.paste(card, (0, 0), mask)
        return im

    def thumb(self, frame_rgb, out_path):
        """1080 x 1920 cover for Shorts and Reels: the running board, dimmed, with a band holding the black-and-red
        R3 logo on a white circle, the program, machine and result in large type, all inside the middle 3:4 (the part
        a profile grid shows), and the R3 tile in the top right at full strength, as on every frame."""
        im = Image.blend(frame_rgb, Image.new("RGB", frame_rgb.size, C["bg"]), 0.45)
        self.finish(im)
        tag, tagc, *_ = self.outro_card()
        if not COVER_LOGO.exists():
            raise SystemExit(f"R3 logo not found: {COVER_LOGO} (copy r3-logo-color-1024.png into video/assets/ "
                             "or set R3_COVER_LOGO)")
        d = int(COVER_CIRCLE_D * S)
        ss = 4                                           # the circle is drawn 4x and scaled down for a clean edge
        disc = Image.new("RGBA", (d * ss, d * ss), (255, 255, 255, 0))
        ImageDraw.Draw(disc).ellipse([0, 0, d * ss - 1, d * ss - 1], fill=(255, 255, 255, 255))
        disc = disc.resize((d, d), Image.LANCZOS)
        logo = Image.open(COVER_LOGO).convert("RGBA")
        lw = int(d * COVER_LOGO_FIT)
        lh = round(logo.height * lw / logo.width)
        logo = logo.resize((lw, lh), Image.LANCZOS)
        disc.alpha_composite(logo, ((d - lw) // 2, (d - lh) // 2))
        b0, b1 = COVER_BAND
        band = Image.new("RGB", im.size, C["bg"])
        mask = Image.new("L", im.size, 0)
        ImageDraw.Draw(mask).rectangle([0, int(b0 * S), im.width, int(b1 * S)], fill=235)
        im.paste(band, (0, 0), mask)
        im.paste(disc, (int((UW * S - d) / 2), int(CARD_LOGO_Y * S - d / 2)), disc)
        ctx = Ctx(im, S)
        ctx.rect(0, b0, UW, b0 + 3, fill=C["accent"])
        ctx.rect(0, b1 - 3, UW, b1, fill=C["accent"])
        self.card_text(ctx)
        p0, p1, pw = COVER_PILL                          # every cover has the pill: PASS, FAIL or DONE
        ctx.rect(UW / 2 - pw / 2, p0, UW / 2 + pw / 2, p1, fill=tagc, r=(p1 - p0) / 2)
        ctx.text(UW / 2, (p0 + p1) / 2 + 8, tag, "ui-b", 22, C["bg"], align="c")
        im.save(out_path, quality=92)


if __name__ == "__main__":
    render.main(cls=Short)

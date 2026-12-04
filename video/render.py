#!/usr/bin/env python3
"""Render one 4K, 30 fps, one-minute video of a program running on one machine.

Input is a trace from video/trace.js (one snapshot per clock cycle, from the same emulator core the web
dashboard uses). The picture follows the dashboard's layout in its Night theme: the board on the left with the
bus card between the two halves, the control word and a caption of the current step under it, the listing
with the running line highlighted on the right, and the output tape checked against the program's @expect list.

Pacing: the first ~14 s step the clock slowly (the caption explains each step), then it speeds up so every run
ends inside the minute. Once the clock runs faster than the frame rate, LEDs show the fraction of the frame they
were lit, like a camera filming the real board.

Usage: render.py TRACE.json OUT.mp4 [--frames N] [--stills 0,120,900] [--crf 16] [--preset slow]
"""
import argparse
import base64
import json
import math
import os
import pathlib
import subprocess
import sys
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = pathlib.Path(__file__).resolve().parent
W, H = 3840, 2160
S = 2                    # design units are 1920 x 1080
FPS = 30
INTRO, OUTRO, TOTAL = 3.0, 6.0, 60.0
SLOW_RATE, SLOW_SECONDS, RAMP_SECONDS, HOLD_SECONDS = 1.5, 14.0, 8.0, 1.5
LEVELS = 16              # LED brightness steps
FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
LINK = "r3radioresearch.com/sap1"   # shown on screen: the SAP-1 Redux article (alias of /p/sap1-redux/)


def hexc(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


C = {k: hexc(v) for k, v in dict(
    bg="#242933", card="#2e3440", card2="#343b48", line="#434c5e", text="#eceff4", muted="#a4adbd",
    accent="#88c0d0", accent2="#81a1c1", drive="#d08770", latch="#a3be8c", hl="#5a5631", hl2="#403f2e",
    read="#2f4155", bp="#bf616a", ledoff="#3b4252", red="#e5484d", green="#2fb36a", yellow="#f0b400",
    blue="#3b7ddd", purple="#9b5de5", white="#9aa5b8", segon="#ff5a5f", segoff="#3a2c2e", disp="#1b1f26",
    ok="#a3be8c", bad="#bf616a", dim="#59627a",
).items()}


def lerp(c0, c1, f):
    f = 0.0 if f < 0 else 1.0 if f > 1 else f
    return tuple(int(round(a + (b - a) * f)) for a, b in zip(c0, c1))


# ---------------------------------------------------------------------------------------------- fonts
FONT_FILES = {
    "ui": ["Lato-Regular.ttf"], "ui-b": ["Lato-Bold.ttf"], "ui-sb": ["Lato-Semibold.ttf"],
    "mono": ["DejaVuSansMono.ttf"], "mono-b": ["DejaVuSansMono-Bold.ttf"],
}
FONT_DIRS = [HERE / "fonts", pathlib.Path("/usr/share/fonts/truetype/lato"), pathlib.Path("/usr/share/fonts/truetype/dejavu")]
_fonts = {}


def font(name, px):
    key = (name, px)
    if key not in _fonts:
        for d in FONT_DIRS:
            for f in FONT_FILES[name]:
                if (d / f).exists():
                    _fonts[key] = ImageFont.truetype(str(d / f), px)
                    break
            if key in _fonts:
                break
        else:
            raise SystemExit(f"font {FONT_FILES[name]} not found in {FONT_DIRS}")
    return _fonts[key]


class Ctx:
    """Drawing in design units on an image at `scale` pixels per unit."""

    def __init__(self, img, scale):
        self.img = img
        self.k = scale
        self.d = ImageDraw.Draw(img)

    def p(self, v):
        return int(round(v * self.k))

    def rect(self, x0, y0, x1, y1, fill=None, outline=None, width=0, r=0):
        box = [self.p(x0), self.p(y0), self.p(x1) - 1, self.p(y1) - 1]
        if r:
            self.d.rounded_rectangle(box, radius=self.p(r), fill=fill, outline=outline, width=self.p(width) if width else 0)
        else:
            self.d.rectangle(box, fill=fill, outline=outline, width=self.p(width) if width else 0)

    def circle(self, cx, cy, rad, fill=None, outline=None, width=0):
        self.d.ellipse([self.p(cx - rad), self.p(cy - rad), self.p(cx + rad), self.p(cy + rad)], fill=fill,
                       outline=outline, width=self.p(width) if width else 0)

    def text(self, x, y, s, fname, size, color, align="l", maxw=None):
        f = font(fname, self.p(size))
        if maxw is not None:
            s = clip_text(s, f, self.p(maxw))
        if align != "l":
            w = f.getlength(s)
            x = x - (w / self.k if align == "r" else w / self.k / 2)
        self.d.text((self.p(x), self.p(y)), s, font=f, fill=color, anchor="ls")
        return s

    def length(self, s, fname, size):
        return font(fname, self.p(size)).getlength(s) / self.k


def clip_text(s, f, maxpx):
    if f.getlength(s) <= maxpx:
        return s
    while s and f.getlength(s + "…") > maxpx:
        s = s[:-1]
    return s.rstrip() + "…"


# Text drawn every frame on the 4K canvas, cached as RGBA stamps.
_stamps = {}


def stamp(s, fname, size, color):
    key = (s, fname, size, color)
    st = _stamps.get(key)
    if st is None:
        f = font(fname, int(round(size * S)))
        l, t, r, b = f.getbbox(s, anchor="ls")
        im = Image.new("RGBA", (max(1, r - l), max(1, b - t)), color + (0,))
        ImageDraw.Draw(im).text((-l, -t), s, font=f, fill=color + (255,), anchor="ls")
        st = (im, l, t, f.getlength(s))
        if len(_stamps) > 20000:
            _stamps.clear()
        _stamps[key] = st
    return st


def put_text(canvas, x, y, s, fname, size, color, align="l", maxw=None):
    if maxw is not None:
        s = clip_text(s, font(fname, int(round(size * S))), maxw * S)
    im, l, t, adv = stamp(s, fname, size, color)
    px = x * S
    if align == "r":
        px -= adv
    elif align == "c":
        px -= adv / 2
    canvas.paste(im, (int(round(px)) + l, int(round(y * S)) + t), im)


# ---------------------------------------------------------------------------------------------- LEDs
_leds = {}


def led_sprite(color, d, level):
    """RGBA sprite of an LED of diameter d (design units) at brightness level/LEVELS, with glow."""
    key = (color, d, level)
    if key in _leds:
        return _leds[key]
    g = 0.75 * d
    px = int(round((d + 2 * g) * S))
    ss = 4
    big = Image.new("RGBA", (px * ss, px * ss), (0, 0, 0, 0))
    k = S * ss
    c = (d / 2 + g) * k
    f = level / LEVELS
    on = C[color]
    if f > 0:
        glow = Image.new("RGBA", big.size, on + (0,))
        gd = ImageDraw.Draw(glow)
        r = d / 2 * 1.25 * k
        gd.ellipse([c - r, c - r, c + r, c + r], fill=on + (int(170 * f),))
        glow = glow.filter(ImageFilter.GaussianBlur(g * 0.45 * k))
        big = Image.alpha_composite(big, glow)
    bd = ImageDraw.Draw(big)
    r = d / 2 * k
    body = lerp(C["ledoff"], on, f)
    bd.ellipse([c - r, c - r, c + r, c + r], fill=body + (255,), outline=lerp((22, 25, 31), on, 0.35 * f) + (255,),
               width=max(1, int(0.08 * d * k)))
    if f > 0.3:
        hr = r * 0.32
        hx, hy = c - r * 0.28, c - r * 0.3
        bd.ellipse([hx - hr, hy - hr, hx + hr, hy + hr], fill=lerp(body, (255, 255, 255), 0.45) + (int(140 * f),))
    sp = big.resize((px, px), Image.LANCZOS)
    _leds[key] = (sp, (d / 2 + g))
    return _leds[key]


def put_led(canvas, cx, cy, color, d, frac):
    level = int(round(frac * LEVELS))
    sp, off = led_sprite(color, d, max(0, min(LEVELS, level)))
    canvas.paste(sp, (int(round((cx - off) * S)), int(round((cy - off) * S))), sp)


# ---------------------------------------------------------------------------------------------- seven segments
SEG_POINTS = {
    "a": "6,2 24,2 26,4 24,6 6,6 4,4", "b": "26,5 28,7 28,22 26,24 24,22 24,7",
    "c": "26,26 28,28 28,43 26,45 24,43 24,28", "d": "6,44 24,44 26,46 24,48 6,48 4,46",
    "e": "4,26 6,28 6,43 4,45 2,43 2,28", "f": "4,5 6,7 6,22 4,24 2,22 2,7", "g": "6,23 24,23 26,25 24,27 6,27 4,25",
}
GLYPH = {"0": "abcdef", "1": "bc", "2": "abdeg", "3": "abcdg", "4": "bcfg", "5": "acdfg", "6": "acdefg", "7": "abc",
         "8": "abcdefg", "9": "abcdfg", "A": "abcefg", "B": "cdefg", "C": "adef", "D": "bcdeg", "E": "adefg",
         "F": "aefg", "-": "g", " ": ""}
_digits = {}


def digit_img(ch, scale_units):
    """A seven-segment digit (30 x 50 viewbox scaled by scale_units design units per unit), on the display colour."""
    key = (ch, scale_units)
    if key not in _digits:
        ss = 4
        k = scale_units * S * ss
        w, h = int(round(30 * k)), int(round(50 * k))
        im = Image.new("RGB", (w, h), C["disp"])
        d = ImageDraw.Draw(im)
        on = GLYPH.get(ch, "")
        for seg, pts in SEG_POINTS.items():
            xy = [(float(a) * k, float(b) * k) for a, b in (p.split(",") for p in pts.split())]
            d.polygon(xy, fill=C["segon"] if seg in on else C["segoff"])
        _digits[key] = im.resize((w // ss, h // ss), Image.LANCZOS)
    return _digits[key]


def format_display(v, mode):
    signed = mode[0] == "s"
    base = {"dec": 10, "hex": 16, "oct": 8}[mode[1:]]
    mag, neg = v, False
    if signed and v >= 128:
        neg, mag = True, 256 - v
    digits = "0123456789ABCDEF"
    s = ""
    while True:
        s = digits[mag % base] + s
        mag //= base
        if not mag:
            break
    if neg:
        s = "-" + s
    return s.rjust(4)[-4:]


# ---------------------------------------------------------------------------------------------- trace
def load_trace(path):
    tr = json.loads(pathlib.Path(path).read_text())
    dt = {"cw": "<u4", "lat": "<u2", "nout": "<u4", "ninstr": "<u4", "cycle": "<u4", "cap": "<u4", "aluname": "<u4"}
    cols = {}
    for k, v in tr["cols"].items():
        cols[k] = np.frombuffer(base64.b64decode(v), dtype=dt.get(k, "u1")).astype(np.int64)
    tr["c"] = cols
    return tr


def bits(values, n):
    """(N, n) uint8, most significant bit first."""
    return ((values[:, None] >> np.arange(n - 1, -1, -1)[None, :]) & 1).astype(np.uint8)


DRV = {"A": 1, "B": 2, "IR": 4, "ALU": 8, "LOGIC": 16, "PC": 32, "RAM": 64, "SP": 128}
LAT = {"A": 1, "B": 2, "IR": 4, "MAR": 8, "SP": 16, "OUT": 32, "RAM": 64, "FLAGS": 128, "PCLOAD": 256, "PCCOUNT": 512}


# ---------------------------------------------------------------------------------------------- layout
BOARD = (100, 712)
LEFT = (24, 448)
BUS = (464, 624)
RIGHT = (640, 1064)
PANEL = (1088, 1896)


def board_spec(m):
    ab = m["addrBits"]
    left = [dict(id="clock", title="Clock", kind="clock")]
    if m["hasSP"]:
        left.append(dict(id="sp", title="Stack pointer (C register)", colors=["purple"] * 8, val="sp", drv="SP", lat=["SP"]))
    left += [
        dict(id="mar", title="Memory address register", colors=["yellow"] * ab, val="mar", lat=["MAR"]),
        dict(id="ram", title="RAM at the address", colors=["red"] * 8, val="ram", drv="RAM", lat=["RAM"]),
        [dict(id="tstate", title="T-state", kind="tstate"),
         dict(id="ir", title="Instruction reg.", colors=["blue"] * 4 + ["yellow"] * 4, val="ir", drv="IR", lat=["IR"], short=True)],
    ]
    right = [
        [dict(id="pc", title="Program counter", colors=["green"] * ab, val="pc", drv="PC", lat=[], kind="pc"),
         dict(id="flags", title="Flags", kind="flags", lat=["FLAGS"], nobus=True)],
        dict(id="a", title="A register", colors=["red"] * 8, val="a", drv="A", lat=["A"]),
        dict(id="alu", title=m["aluTitle"], colors=["red"] * 8, val="alu", drv="ALU", drv2="LOGIC", lat=[], kind="alu"),
        dict(id="b", title="B register", colors=["red"] * 8, val="b", drv="B", lat=["B"]),
        dict(id="out", title="Output register and display", kind="out", lat=["OUT"], h=150),
    ]
    return left, right


def place_column(items, x0, x1):
    """Assign boxes to every module; returns list of (spec, box)."""
    y0, y1 = BOARD
    heights = [max(s.get("h", 100) for s in it) if isinstance(it, list) else it.get("h", 100) for it in items]
    total = sum(heights)
    gap = min(40, max(10, (y1 - y0 - total) / max(1, len(items) - 1)))
    used = total + gap * (len(items) - 1)
    y = y0 + (y1 - y0 - used) / 2
    out = []
    for it, h in zip(items, heights):
        if isinstance(it, list):
            widths = [250, 162] if it[0]["id"] == "pc" else [206, 206]
            gx = x0
            for s, w in zip(it, widths):
                out.append((s, (gx, y, gx + w, y + h), True))
                gx += w + 12
        else:
            out.append((it, (x0, y, x1, y + h), False))
        y += h + gap
    return out


class Video:
    W, H = W, H              # output pixels (render_short.py's subclass is 1080 x 1920)

    def __init__(self, tr):
        self.tr = tr
        self.m = tr["machine"]
        self.p = tr["program"]
        self.c = tr["c"]
        self.n = tr["n"]
        self.strings = tr["strings"]
        self.res = tr["result"]
        # Title Case display names (names.py), falling back to the program's @title and the machine name
        try:
            import names
            self.title = names.PROGRAMS[self.p["id"]][0]
            self.sub = names.MACHINES[self.m["id"]][1]
        except (ImportError, KeyError):
            self.title, self.sub = self.p["title"], self.m["name"]
        left, right = board_spec(self.m)
        self.mods = place_column(left, *LEFT) + place_column(right, *RIGHT)
        self.side = {s["id"]: ("L" if i < len(place_column(left, *LEFT)) else "R") for i, (s, _, _) in enumerate(self.mods)}
        self.tn = 5 if self.m["tReset"] == "at5" else 8
        self.build_leds()
        self.build_listing()
        self.pacing()

    # ------------------------------------------------------------------ per-cycle LED matrix
    def build_leds(self):
        c = self.c
        cols = []
        self.groups = {}

        def add(name, arr):
            self.groups[name] = (sum(a.shape[1] for a in cols), arr.shape[1])
            cols.append(arr)

        ab = self.m["addrBits"]
        add("pc", bits(c["pc"], ab))
        add("mar", bits(c["mar"], ab))
        add("ram", bits(c["ram"], 8))
        add("ir", bits(c["ir"], 8))
        add("sp", bits(c["sp"], 8))
        add("a", bits(c["a"], 8))
        add("b", bits(c["b"], 8))
        add("alu", bits(c["alu"], 8))
        add("bus", bits(c["bus"], 8))
        add("t", (c["t"][:, None] == np.arange(self.tn)[None, :]).astype(np.uint8))
        add("flags", bits(c["sfl"], 3))
        add("cw", bits(c["cw"], self.m["width"]))
        load = (c["lat"] & LAT["PCLOAD"]) > 0
        add("jump", (~load & (c["halted"] == 0)).astype(np.uint8)[:, None])
        add("hlt", c["halted"].astype(np.uint8)[:, None])
        add("drv", bits(c["drv"], 8))
        add("lat", bits(c["lat"], 10))
        mat = np.concatenate(cols, axis=1)
        self.mat = mat
        self.cs = np.zeros((mat.shape[0] + 1, mat.shape[1]), dtype=np.int32)
        np.cumsum(mat, axis=0, out=self.cs[1:])

    def avg(self, p0, p1):
        """Mean of every LED over clock positions [p0, p1] (a position in [k, k+1) shows snapshot k)."""
        last = self.n - 1
        if p1 - p0 < 1e-6:
            return self.mat[min(int(p1), last)].astype(np.float64)

        def F(x):
            k = int(math.floor(x))
            if k >= last:
                return self.cs[last].astype(np.float64) + (x - last) * self.mat[last]
            return self.cs[k].astype(np.float64) + (x - k) * self.mat[k]
        return (F(p1) - F(p0)) / (p1 - p0)

    def g(self, vec, name):
        a, n = self.groups[name]
        return vec[a:a + n]

    # ------------------------------------------------------------------ listing
    def build_listing(self):
        L = self.tr["listing"]
        self.lines = [(i, t) for i, t in enumerate(L["lines"]) if not t.lstrip().startswith(("// @", "; @", "# @"))]
        self.row_of = {orig: r for r, (orig, _) in enumerate(self.lines)}
        lineOf = np.array(L["lineOf"], dtype=np.int64)
        self.kindOf = L["kindOf"]
        self.opStart = L["opStart"]
        self.lineOf = L["lineOf"]
        mem = L["memory"]
        self.bytes_of = {}
        for a, ln in enumerate(L["lineOf"]):
            if ln >= 0:
                self.bytes_of.setdefault(ln, []).append(mem[a])
        hl = self.c["hl"]
        cur = lineOf[np.clip(hl, 0, len(lineOf) - 1)]
        self.cur_row = np.array([self.row_of.get(int(x), -1) for x in cur], dtype=np.int64) if self.n < 5000 else \
            np.vectorize(lambda x: self.row_of.get(int(x), -1))(cur)
        self.lh = 23.0
        # listing columns (design units from the box's left edge): line number (right-aligned), bytes, code
        self.lcol = dict(num=38, bytes=64, code=152, fs=16, base=17)
        self.list_box = (PANEL[0] + 12, 140, PANEL[1] - 12, 800)
        self.vis = int((self.list_box[3] - self.list_box[1] - 8) // self.lh)
        self.scroll = 0.0
        self.heat = np.zeros(len(self.lines))

    def listing_layers(self):
        """Tall RGBA image of the listing text (4K pixels), made once."""
        x0, _, x1, _ = self.list_box
        w = int((x1 - x0) * S)
        h = int((len(self.lines) * self.lh + 10) * S)
        im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        ctx = Ctx(im, S)
        lc = self.lcol
        fs, cx0 = lc["fs"], lc["code"]
        for r, (orig, text) in enumerate(self.lines):
            base = r * self.lh + lc["base"]
            ctx.text(lc["num"], base, str(orig + 1), "mono", fs - 2, C["dim"], align="r")
            bs = self.bytes_of.get(orig, [])
            if bs:
                ctx.text(lc["bytes"], base, " ".join(f"{b:02x}" for b in bs[:3]), "mono", fs - 1, C["accent2"])
            code, _, comment = text.partition("//")
            if not _:
                code, sep, comment = text.partition(";")
                if not sep:
                    comment = ""
            else:
                comment = "//" + comment
            if code.strip():
                code = code.rstrip()
            avail = (x1 - x0) - cx0
            shown = ctx.text(cx0, base, code, "mono", fs, C["text"], maxw=avail)
            if comment and shown == code:
                cx = cx0 + ctx.length(code + (" " if code else ""), "mono", fs)
                if avail - (cx - cx0) > 40:
                    ctx.text(cx, base, (comment if comment.startswith(("//", ";", "#")) else ";" + comment), "mono", fs,
                             C["muted"], maxw=avail - (cx - cx0))
        self.list_img = im

    # ------------------------------------------------------------------ pacing
    def pacing(self):
        # timing of this video (render_short.py's subclass sets its own, per program)
        self.intro, self.outro, self.hold, self.total = INTRO, OUTRO, HOLD_SECONDS, TOTAL
        self.content = TOTAL - INTRO - OUTRO
        run = self.content - HOLD_SECONDS
        M = float(self.n - 1)
        self.M = M
        if M <= SLOW_RATE * run:
            self.mode = ("uniform", M / run)
            return
        r0, S1, R = SLOW_RATE, SLOW_SECONDS, RAMP_SECONDS

        def total(rc):
            ramp = R * (rc - r0) / math.log(rc / r0) if rc > r0 * 1.0001 else R * r0
            return r0 * S1 + ramp + rc * (run - S1 - R)
        lo, hi = r0, 1e7
        for _ in range(200):
            mid = math.sqrt(lo * hi)
            if total(mid) < M:
                lo = mid
            else:
                hi = mid
        self.mode = ("ramp", hi)

    def pos(self, t):
        """Clock position (snapshot index, fractional) at content time t."""
        M = self.M
        run = self.content - HOLD_SECONDS
        if t <= 0:
            return 0.0
        if self.mode[0] == "uniform":
            return min(M, t * self.mode[1])
        rc = self.mode[1]
        r0, S1, R = SLOW_RATE, SLOW_SECONDS, RAMP_SECONDS
        if t <= S1:
            p = r0 * t
        elif t <= S1 + R:
            u = t - S1
            k = math.log(rc / r0) / R
            p = r0 * S1 + r0 * (math.exp(k * u) - 1) / k
        else:
            p = r0 * S1 + R * (rc - r0) / math.log(rc / r0) + rc * (t - S1 - R)
        return min(M, p)

    def rate(self, t):
        if self.mode[0] == "uniform":
            return self.mode[1]
        rc = self.mode[1]
        if t <= SLOW_SECONDS:
            return SLOW_RATE
        if t <= SLOW_SECONDS + RAMP_SECONDS:
            return SLOW_RATE * math.exp(math.log(rc / SLOW_RATE) * (t - SLOW_SECONDS) / RAMP_SECONDS)
        return rc

    # ------------------------------------------------------------------ static layer
    def module_led_geom(self, spec, box, split):
        x0, y0, x1, y1 = box
        kind = spec.get("kind")
        if kind == "clock":
            n, labels, colors = 2, ["CLK", "HLT"], ["blue", "red"]
        elif kind == "tstate":
            n, labels, colors = self.tn, [f"T{i}" for i in range(self.tn)], ["green"] * self.tn
        elif kind == "flags":
            if not self.m["hasFlags"]:
                return []
            n, labels, colors = 3, ["S", "C", "Z"], ["green"] * 3
        elif kind == "out":
            return []
        else:
            colors = spec["colors"]
            n = len(colors)
            labels = [str(n - 1 - i) for i in range(n)]
        d = 15 if split else 18
        sp = 22 if split else 30
        if kind == "clock":
            sp = 44
        cy = y0 + 52
        geo = []
        for i in range(n):
            geo.append((x0 + 14 + d / 2 + i * sp, cy, colors[i], d, labels[i]))
        if kind == "pc":
            geo.append((x0 + 14 + d / 2 + n * sp + 8, cy, "blue", d, "jump"))
        return geo

    def build_static(self):
        ss = 2
        k = S * ss
        img = Image.new("RGB", (self.W * ss, self.H * ss), C["bg"])
        ctx = Ctx(img, k)
        m, p = self.m, self.p
        # header
        ctx.text(32, 50, self.title, "ui-b", 32, C["text"], maxw=1300)
        ctx.text(32, 78, self.sub, "ui", 19, C["muted"], maxw=1300)
        ctx.text(1888, 44, "R3 Radio Research", "ui-b", 22, C["text"], align="r")
        ctx.text(1888, 72, LINK, "mono", 15, C["muted"], align="r")
        # modules
        self.geo = {}
        for spec, box, split in self.mods:
            x0, y0, x1, y1 = box
            ctx.rect(x0, y0, x1, y1, fill=C["card"], outline=C["line"], width=2, r=10)
            ctx.text(x0 + 14, y0 + 27, spec["title"], "ui-sb", 15.5 if split else 17, C["text"],
                     maxw=(x1 - x0) * (0.62 if split else 0.68))
            geo = self.module_led_geom(spec, box, split)
            self.geo[spec["id"]] = geo
            for cx, cy, color, d, lab in geo:
                ctx.circle(cx, cy, d / 2, fill=C["ledoff"], outline=(22, 25, 31), width=0.08 * d)
                ctx.text(cx, cy + d / 2 + 13, lab, "mono", 10.5 if split else 11, C["dim"], align="c")
            if spec.get("kind") == "flags" and not m["hasFlags"]:
                ctx.text(x0 + 14, y0 + 58, "no flags register", "ui", 13, C["muted"])
            if spec.get("kind") == "out":
                dw, dh, gap = 33, 55, 8
                tw = 4 * dw + 3 * gap + 24
                bx = (x0 + x1) / 2 - tw / 2
                ctx.rect(bx, y0 + 38, bx + tw, y0 + 38 + dh + 18, fill=C["disp"], outline=C["line"], width=1, r=8)
                self.disp = (bx + 12, y0 + 47, dw, gap)
        # bus card
        bx0, bx1 = BUS
        by0, by1 = BOARD
        ctx.rect(bx0, by0, bx1, by1, fill=C["card"], outline=C["line"], width=2, r=10)
        ctx.text((bx0 + bx1) / 2, by0 + 27, "Bus", "ui-sb", 17, C["text"], align="c")
        cxs = [(bx0 + bx1) / 2 + (i - 3.5) * 18 for i in range(8)]
        self.bus_x = cxs
        for i, cx in enumerate(cxs):
            ctx.circle(cx, by0 + 94, 7, fill=C["ledoff"], outline=(22, 25, 31), width=1.1)
            ctx.text(cx, by0 + 94 + 21, str(7 - i), "mono", 10, C["dim"], align="c")
            ctx.rect(cx - 2.5, by0 + 124, cx + 2.5, by1 - 12, fill=C["ledoff"])
        # stubs (idle colour)
        self.stubs = {}
        for spec, box, split in self.mods:
            if spec.get("kind") in ("clock", "tstate", "flags"):
                continue
            x0, y0, x1, y1 = box
            cy = y0 + 52
            if self.side[spec["id"]] == "L":
                st = (x1, cy - 2.5, bx0 + 2, cy + 2.5)
            else:
                st = (bx1 - 2, cy - 2.5, x0, cy + 2.5)
            self.stubs[spec["id"]] = st
            ctx.rect(*st, fill=C["line"])
        # control word
        cx0, cx1, cy0, cy1 = 24, 1064, 724, 848
        ctx.rect(cx0, cy0, cx1, cy1, fill=C["card"], outline=C["line"], width=2, r=10)
        ctx.text(cx0 + 16, cy0 + 26, "Control word", "ui-sb", 17, C["text"])
        groups = m["groups"]
        gn = len(groups)
        gw = (cx1 - cx0 - 32 - 12 * (gn - 1)) / gn
        self.cw_geo = []
        for gi, grp in enumerate(groups):
            gx0 = cx0 + 16 + gi * (gw + 12)
            ctx.rect(gx0, cy0 + 38, gx0 + gw, cy1 - 10, fill=C["card2"], r=8)
            ctx.text(gx0 + 10, cy0 + 56, grp["label"], "ui", 13, C["muted"])
            spn = (gw - 20) / len(grp["bits"])
            for j, bit in enumerate(grp["bits"]):
                cx = gx0 + 10 + spn * (j + 0.5)
                name = m["signals"][bit] or "-"
                ctx.circle(cx, cy0 + 75, 8, fill=C["ledoff"], outline=(22, 25, 31), width=1.2)
                ctx.text(cx, cy0 + 102, name, "mono", 12, C["dim"] if name == "-" else C["muted"], align="c")
                self.cw_geo.append((bit, cx, cy0 + 75, name, gi))
            self.cw_geo_groups = getattr(self, "cw_geo_groups", []) + [(gx0, gw, grp)]
        # caption card
        ctx.rect(24, 862, 1064, 1000, fill=C["card"], outline=C["line"], width=2, r=10)
        # listing card
        px0, px1 = PANEL
        ctx.rect(px0, 100, px1, 812, fill=C["card"], outline=C["line"], width=2, r=10)
        ctx.text(px0 + 16, 126, "Program", "ui-sb", 17, C["text"])
        ctx.text(px0 + 16 + ctx.length("Program  ", "ui-sb", 17), 126, self.p["file"], "mono", 15, C["muted"])
        isa_name = {"hw": "RMX instruction set", "logisim8": "Logisim 8-bit instruction set",
                    "eater": "Ben Eater SAP-1 instruction set"}[m["family"]]
        ctx.text(px1 - 16, 126, isa_name, "ui", 14, C["muted"], align="r")
        lx0, ly0, lx1, ly1 = self.list_box
        ctx.rect(lx0, ly0, lx1, ly1, fill=C["card2"], r=6)
        # output card
        ctx.rect(px0, 826, px1, 1000, fill=C["card"], outline=C["line"], width=2, r=10)
        ctx.text(px0 + 16, 852, "Output", "ui-sb", 17, C["text"])
        # timeline track
        ctx.rect(24, 1046, 1896, 1054, fill=C["line"], r=4)
        self.static = img.resize((self.W, self.H), Image.LANCZOS)
        self.listing_layers()
        # listing panel without text, for repainting the scrolled area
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

        drv = self.g(vec, "drv")[::-1]     # bit 0 first
        lat = self.g(vec, "lat")[::-1]

        def dfrac(name):
            return drv[int(math.log2(DRV[name]))]

        def lfrac(name):
            return lat[int(math.log2(LAT[name]))]

        # module borders, stubs
        for spec, box, split in self.mods:
            sid = spec["id"]
            fd = 0.0
            if spec.get("drv"):
                fd = dfrac(spec["drv"])
                if spec.get("drv2"):
                    fd = max(fd, dfrac(spec["drv2"]))
            fl = max([lfrac(x) for x in spec.get("lat", [])] + [0.0])
            if sid == "pc":
                fl = max(fl, lfrac("PCLOAD"))
            if sid == "flags":
                fl = lfrac("FLAGS")
            if halted or stopped:
                fd = fl = 0.0
            col = None
            f = max(fd, fl)
            if f > 0.02:
                base = C["drive"] if fd >= fl else C["latch"]
                col = lerp(C["line"], base, min(1.0, f * 1.6))
                x0, y0, x1, y1 = box
                draw.rounded_rectangle([x0 * S, y0 * S, x1 * S - 1, y1 * S - 1], radius=10 * S, outline=col, width=3 * S)
            if sid in self.stubs:
                st = self.stubs[sid]
                if f > 0.02:
                    draw.rectangle([st[0] * S, (st[1] - 1) * S, st[2] * S, (st[3] + 1) * S], fill=col)
        # LEDs in modules
        hz_clock = 0.0
        for spec, box, split in self.mods:
            sid = spec["id"]
            geo = self.geo[sid]
            if not geo:
                continue
            kind = spec.get("kind")
            if kind == "clock":
                if halted or stopped or finished:
                    fr = [0.0, 1.0 if halted else 0.0]
                else:
                    fr = [self.clock_frac(p0, p1), 0.0]
            elif kind == "tstate":
                fr = list(self.g(vec, "t"))
            elif kind == "flags":
                fr = list(self.g(vec, "flags"))
            else:
                fr = list(self.g(vec, spec["val"]))
                if kind == "pc":
                    fr.append(self.g(vec, "jump")[0])
            for (cx, cy, color, d, lab), f in zip(geo, fr):
                if f > 0.5 / LEVELS:
                    put_led(canvas, cx, cy, color, d, f)
        # bus LEDs and wires
        bus = self.g(vec, "bus")
        by0, by1 = BOARD
        for i, cx in enumerate(self.bus_x):
            f = bus[i]
            if f > 0.5 / LEVELS:
                put_led(canvas, cx, by0 + 94, "red", 14, f)
                glow = lerp(C["card"], C["red"], 0.28 * f)
                draw.rectangle([(cx - 6) * S, (by0 + 124) * S, (cx + 6) * S, (by1 - 12) * S], fill=glow)
                draw.rectangle([(cx - 2.5) * S, (by0 + 124) * S, (cx + 2.5) * S, (by1 - 12) * S],
                               fill=lerp(C["ledoff"], C["red"], f))
        # control word LEDs and labels
        cwv = self.g(vec, "cw")[::-1]
        for bit, cx, cy, name, gi in self.cw_geo:
            f = cwv[bit]
            if f > 0.5 / LEVELS:
                put_led(canvas, cx, cy, "blue", 16, f)
                if f > 0.45:
                    put_text(canvas, cx, cy + 27, name, "mono-b", 12, C["text"], align="c")
        # ---- texts
        hexv = lambda v: f"0x{v:02X}"
        for spec, box, split in self.mods:
            sid = spec["id"]
            x0, y0, x1, y1 = box
            kind = spec.get("kind")
            vx = x1 - 14
            if kind == "clock":
                if halted:
                    val = "halted"
                elif stopped:
                    val = "stopped"
                elif t_content <= 0:
                    val = "ready"
                else:
                    val = hz_text(rate)
                put_text(canvas, vx, y0 + 27, val, "mono-b", 15, C["text"], align="r")
                put_text(canvas, x0 + 120, y0 + 57, f"cycle {int(c['cycle'][k]):,}", "mono", 14, C["muted"])
                put_text(canvas, x0 + 120, y0 + 80, f"instruction {int(c['ninstr'][k]):,}", "mono", 14, C["muted"])
            elif kind == "tstate":
                put_text(canvas, vx, y0 + 27, f"T{int(c['t'][k])}", "mono-b", 15, C["text"], align="r")
            elif kind == "flags":
                if self.m["hasFlags"]:
                    fl = int(c["fl"][k])
                    put_text(canvas, vx, y0 + 27, f"S{fl >> 2 & 1} C{fl >> 1 & 1} Z{fl & 1}", "mono", 13, C["muted"], align="r")
                    if (int(c["cw"][k]) >> self.m["signals"].index("INV")) & 1 if "INV" in self.m["signals"] else False:
                        put_text(canvas, x0 + 14, y0 + 92, "INV: inverted", "mono", 12, C["drive"])
                else:
                    put_text(canvas, x0 + 14, y0 + 80, "JC tests A bit 7", "mono", 12, C["muted"])
            elif kind == "out":
                v = int(c["out"][k])
                put_text(canvas, vx, y0 + 27, f"{hexv(v)}  {v}", "mono", 15, C["muted"], align="r")
                dx, dy, dw, gap = self.disp
                txt = format_display(v, self.p["display"]) if int(c["nout"][k]) or v else "   0"
                for i, ch in enumerate(txt):
                    im = digit_img(ch, dw / 30)
                    canvas.paste(im, (int(round((dx + i * (dw + gap)) * S)), int(round(dy * S))))
                no = int(c["nout"][k])
                put_text(canvas, x0 + 14, y1 - 14, f"{no} output{'s' if no != 1 else ''}", "mono", 13, C["muted"])
            else:
                v = int(c[spec["val"]][k])
                txt = hexv(v) if split else f"{hexv(v)}  {v}"
                put_text(canvas, vx, y0 + 27, txt, "mono", 15, C["muted"], align="r")
                note = ""
                if sid == "ir":
                    note = self.tr["opNames"][v]
                    if int(c["t"][k]) < 2 and not halted:
                        note = "fetching…"
                elif sid == "ram":
                    note = f"RAM[{hexv(int(c['mar'][k]))}]"
                elif sid == "alu":
                    note = self.strings[int(c["aluname"][k])]
                elif sid in ("a", "b") and v >= 128:
                    note = f"signed {v - 256}"
                elif sid == "pc":
                    note = "jump LED lit = no jump"
                if note:
                    put_text(canvas, x0 + 14, y1 - 12, note, "mono", 12.5, C["muted"], maxw=(x1 - x0) - 28)
        # bus texts
        bx0, bx1 = BUS
        bv = int(c["bus"][k])
        bc = (bx0 + bx1) / 2
        drivers = [n for n, b in DRV.items() if int(c["drv"][k]) & b]
        if fast:
            put_text(canvas, bc, by0 + 52, "running", "mono-b", 16, C["text"], align="c")
        else:
            put_text(canvas, bc, by0 + 52, f"{hexv(bv)} {bv}", "mono-b", 16, C["text"], align="c")
            if halted or stopped:
                dtxt = ""
            elif len(drivers) > 1:
                dtxt = "CONFLICT"
            elif drivers:
                dtxt = f"from {drivers[0]}"
            else:
                dtxt = "not driven"
            if dtxt:
                put_text(canvas, bc, by0 + 72, dtxt, "ui", 13, C["bp"] if len(drivers) > 1 else C["muted"], align="c")
        # control word texts
        word = int(c["cw"][k])
        ir, t = int(c["ir"][k]), int(c["t"][k])
        addr = ((ir >> 4) << 3 | t) if self.m["family"] == "eater" else (ir << 3 | t)
        digits = math.ceil(self.m["width"] / 4)
        put_text(canvas, 1048, 750, f"ROM address 0x{addr:03X} · word 0x{word:0{digits}X}", "mono", 14, C["muted"], align="r")
        for gx0, gw, grp in self.cw_geo_groups:
            hi, lo = grp["bits"][0], grp["bits"][-1]
            put_text(canvas, gx0 + gw - 10, 724 + 56, f"0x{(word >> lo) & ((1 << (hi - lo + 1)) - 1):02X}", "mono", 13,
                     C["muted"], align="r")
        # caption
        self.caption(canvas, k, fast, rate, halted, stopped, finished)
        # listing
        self.draw_listing(canvas, k, p0, p1, fast)
        # outputs
        self.draw_outputs(canvas, k)
        # timeline
        frac = k / max(1, self.n - 1)
        draw.rounded_rectangle([24 * S, 1046 * S, (24 + 1872 * frac) * S + 1, 1054 * S - 1], radius=4 * S, fill=C["accent"])
        if halted:
            left = "Halted: the clock has stopped"
        elif stopped:
            left = "Stopped"
        elif t_content <= 0:
            left = "Clock stopped, ready to run"
        else:
            left = f"Clock {hz_text(rate)}" + (" (fast forward)" if fast else "")
        put_text(canvas, 24, 1034, left, "ui-sb", 17, C["text"])
        put_text(canvas, 1896, 1034, f"cycle {int(c['cycle'][k]):,} of {int(c['cycle'][-1]):,}", "mono", 15, C["muted"], align="r")

    def clock_frac(self, p0, p1):
        """Clock LED: high for the first half of each cycle (it rises at the edge that latches)."""
        def G(x):
            fl = math.floor(x)
            return fl * 0.5 + min(x - fl, 0.5)
        if p1 - p0 < 1e-6:
            return 1.0 if (p1 - math.floor(p1)) < 0.5 else 0.0
        return (G(p1) - G(p0)) / (p1 - p0)

    def caption(self, canvas, k, fast, rate, halted, stopped, finished):
        c = self.c
        t = int(c["t"][k])
        op = self.tr["opNames"][int(c["op"][k])]
        if halted:
            l1, l2 = "Halted", "HLT stopped the clock"
        elif stopped:
            l1, l2 = "Stopped", self.stop_text()
        elif fast:
            l1 = f"Running at {hz_text(rate)}"
            per = rate / FPS
            l2 = f"about {per:,.0f} clock cycles per video frame" if per >= 1.5 else "faster than the eye can follow"
        else:
            phase = "Fetch" if t < 2 else f"Execute {op}"
            l1 = f"T{t} · {phase}"
            l2 = self.strings[int(c["cap"][k])]
        put_text(canvas, 44, 898, l1, "ui-b", 24, C["text"], maxw=700)
        if not fast and not halted and not stopped:
            put_text(canvas, 1044, 898, f"instruction at 0x{int(c['hl'][k]):02X}", "ui", 16, C["muted"], align="r")
        put_text(canvas, 44, 940, l2, "mono", 21, C["accent"], maxw=1000)
        if not fast and not halted and not stopped:
            word = int(c["cw"][k])
            on = [n for i, n in enumerate(self.m["signals"]) if n and (word >> i) & 1]
            put_text(canvas, 44, 976, "Control lines on: " + (" ".join(on) if on else "none"), "ui", 16, C["muted"], maxw=1000)
        elif fast:
            put_text(canvas, 44, 976, "Each LED glows for the share of the video frame it was lit; the listing marks the lines "
                     "that ran.", "ui", 16, C["muted"], maxw=1000)

    def stop_text(self):
        r = self.res
        if r["stop"] == "done" and not self.p["expect"]:
            return "back at the start: one pass done"
        return {"done": "the program loops on; the expected list is complete",
                "wrong": "the output went wrong", "stuck": "no more output", "limit": "end of the recording"}.get(r["stop"], "")

    def listing_state(self, k, p0, p1, fast):
        """Heat (which lines ran during the frame) and the smoothed scroll position."""
        nrows = len(self.lines)
        cur = int(self.cur_row[k])
        # heat when running fast
        if fast:
            a, b = int(math.floor(p0)), min(int(math.floor(p1)), self.n - 1)
            rows = self.cur_row[a:b + 1]
            rows = rows[rows >= 0]
            if len(rows):
                cnt = np.bincount(rows, minlength=nrows).astype(np.float64)
                cnt /= cnt.max()
                self.heat = np.maximum(self.heat * 0.82, cnt)
            focus = float((self.heat * np.arange(nrows)).sum() / max(1e-9, self.heat.sum())) if self.heat.sum() else cur
        else:
            self.heat *= 0.82
            focus = cur
        # scroll
        lead = getattr(self, "scroll_lead", None)
        if nrows > self.vis and lead is not None:
            # short listings (render_short.py): keep the focus `lead` rows from the top, settling on whole lines
            want = max(0.0, min(nrows - self.vis, focus - lead))
            self.target = getattr(self, "target", float(round(want)))
            if abs(want - self.target) >= 0.9:
                self.target = float(round(want))
            self.scroll += (self.target - self.scroll) * 0.3
        elif nrows > self.vis:
            top = self.scroll
            if not (top + 2 <= focus <= top + self.vis - 3):
                target = focus - self.vis / 3
            else:
                target = top
            target = max(0.0, min(nrows - self.vis, target))
            self.target = getattr(self, "target", target)
            self.target = target if abs(target - self.target) > 0.5 else self.target
            self.scroll += (self.target - self.scroll) * 0.3
        return cur

    def draw_listing(self, canvas, k, p0, p1, fast):
        lx0, ly0, lx1, ly1 = self.list_box
        canvas.paste(self.list_bg, (int(lx0 * S), int(ly0 * S)))
        nrows = len(self.lines)
        cur = self.listing_state(k, p0, p1, fast)
        off = self.scroll * self.lh
        y_base = ly0 + 4 - off
        draw = ImageDraw.Draw(canvas)

        def row_rect(r, color, x_from=None, x_to=None):
            y0 = y_base + r * self.lh
            y1 = y0 + self.lh
            if min(y1, ly1 - 2) - max(y0, ly0 + 2) < 0.4 * self.lh:
                return
            y0, y1 = max(y0, ly0 + 2), min(y1, ly1 - 2)
            draw.rectangle([(x_from if x_from is not None else lx0 + 2) * S, y0 * S,
                            (x_to if x_to is not None else lx1 - 2) * S, y1 * S - 1], fill=color)
        # heat bars
        num, bcol, ccol = self.lcol["num"], self.lcol["bytes"], self.lcol["code"]
        for r in np.nonzero(self.heat > 0.04)[0]:
            row_rect(int(r), lerp(C["card2"], C["yellow"], 0.25 + 0.55 * float(self.heat[r])), lx0 + num + 6, lx0 + num + 12)
        if cur >= 0:
            hl = int(self.c["hl"][k])
            orig = self.lineOf[hl] if hl < len(self.lineOf) else -1
            for a in range(hl + 1, min(hl + 4, len(self.lineOf))):
                if self.opStart[a] == hl and self.kindOf[a] == "arg" and self.lineOf[a] != orig:
                    ar = self.row_of.get(self.lineOf[a], -1)
                    if ar >= 0:
                        row_rect(ar, C["hl2"], lx0 + num + 14)
            row_rect(cur, C["hl"], lx0 + num + 14)
            row_rect(cur, C["yellow"], lx0 + num + 14, lx0 + num + 18)
        if int(self.c["rd"][k]) and not fast:
            mar = int(self.c["mar"][k])
            if mar < len(self.lineOf) and self.lineOf[mar] >= 0:
                rr = self.row_of.get(self.lineOf[mar], -1)
                if rr >= 0:
                    row_rect(rr, C["accent"], lx1 - 8, lx1 - 3)
                    row_rect(rr, C["read"], lx0 + bcol - 4, lx0 + ccol - 4)
        # text
        top_px = int(round(off * S))
        h = int((ly1 - ly0 - 8) * S)
        crop = self.list_img.crop((0, top_px, self.list_img.width, top_px + h))
        canvas.paste(crop, (int(lx0 * S), int((ly0 + 4) * S)), crop)
        # soft edges where lines scroll in and out
        if nrows > self.vis:
            if not hasattr(self, "fades"):
                fw, fh = int((lx1 - lx0) * S), int(getattr(self, "fade_h", 12) * S)
                ramp = np.linspace(255, 0, fh, dtype=np.float64)[:, None].repeat(fw, axis=1).astype(np.uint8)
                col = Image.new("RGB", (fw, fh), C["card2"])
                self.fades = (col, Image.fromarray(ramp, "L"), Image.fromarray(ramp[::-1].copy(), "L"))
            col, top_m, bot_m = self.fades
            canvas.paste(col, (int(lx0 * S), int((ly0 + 2) * S)), top_m)
            canvas.paste(col, (int(lx0 * S), int((ly1 - 2) * S) - col.height), bot_m)
        if nrows > self.vis:
            # scroll indicator
            frac0 = self.scroll / nrows
            frac1 = (self.scroll + self.vis) / nrows
            sy0 = ly0 + 6 + (ly1 - ly0 - 12) * frac0
            sy1 = ly0 + 6 + (ly1 - ly0 - 12) * frac1
            draw.rounded_rectangle([(lx1 - 6) * S, sy0 * S, (lx1 - 2) * S, sy1 * S], radius=2 * S, fill=C["line"])

    def draw_outputs(self, canvas, k):
        px0, px1 = PANEL
        exp = self.p["expect"] or []
        n = int(self.c["nout"][k])
        got = [v for _, v in self.tr["outputs"][:n]]
        mode = self.p["display"]
        total = max(len(exp), len(got))
        if not exp and not got:
            put_text(canvas, px0 + 16, 900, "This program shows its work on the bus LEDs; it has no output.", "ui", 16, C["muted"])
            return
        first_bad = -1
        for i, v in enumerate(got):
            if i >= len(exp) or exp[i] != v:
                first_bad = i
                break
        if not exp:
            summ, col = f"{len(got)} outputs", C["muted"]
        elif first_bad >= 0:
            e = exp[first_bad] if first_bad < len(exp) else None
            summ = f"#{first_bad + 1} is {got[first_bad]}" + (f", expected {e}" if e is not None else ", expected no more")
            col = C["bad"]
        elif len(got) >= len(exp):
            summ, col = (f"all {len(exp)} expected outputs match" if len(exp) > 1 else "matches the expected output"), C["ok"]
        else:
            summ, col = f"{len(got)} of {len(exp)} expected, all matching", C["muted"]
        put_text(canvas, px1 - 16, 852, summ, "ui-sb", 15, col, align="r")
        cw_, ch_, gap = 58, 28, 6
        per_row = int((px1 - px0 - 32 + gap) // (cw_ + gap))
        max_rows = 4
        start = 0
        if total > per_row * max_rows:
            start = ((max(len(got), 1) - 1) // per_row - (max_rows - 1)) * per_row
            start = max(0, start)
        draw = ImageDraw.Draw(canvas)
        for i in range(start, min(total, start + per_row * max_rows)):
            j = i - start
            x = px0 + 16 + (j % per_row) * (cw_ + gap)
            y = 866 + (j // per_row) * (ch_ + gap)
            box = [x * S, y * S, (x + cw_) * S - 1, (y + ch_) * S - 1]
            if i < len(got):
                v = got[i]
                okv = i < len(exp) and exp[i] == v
                if exp and not okv:
                    draw.rounded_rectangle(box, radius=6 * S, fill=C["bad"])
                    tc = C["text"]
                else:
                    draw.rounded_rectangle(box, radius=6 * S, fill=C["card2"], outline=C["ok"] if exp else C["line"], width=2 * S)
                    tc = C["text"]
                put_text(canvas, x + cw_ / 2, y + 20, format_display(v, mode).strip(), "mono-b", 14, tc, align="c")
            else:
                draw.rounded_rectangle(box, radius=6 * S, outline=C["line"], width=1 * S)
                put_text(canvas, x + cw_ / 2, y + 20, format_display(exp[i], mode).strip(), "mono", 14, C["dim"], align="c")

    # ------------------------------------------------------------------ overlays
    def intro_card(self):
        im = Image.new("RGB", (self.W, self.H), C["bg"])
        ctx = Ctx(im, S)
        p, m = self.p, self.m
        ctx.text(960, 440, self.title, "ui-b", 56, C["text"], align="c", maxw=1700)
        ctx.text(960, 510, self.sub, "ui", 32, C["muted"], align="c", maxw=1700)
        ctx.text(960, 580, "Every clock cycle emulated from this machine's own control ROM contents", "ui", 24, C["muted"], align="c")
        if p["broken"]:
            ctx.text(960, 660, "This ROM fails this program: watch where it goes wrong", "ui-sb", 26, C["drive"], align="c")
        ctx.text(960, 960, "R3 Radio Research", "ui-b", 28, C["text"], align="c")
        ctx.text(960, 1000, LINK, "mono", 18, C["muted"], align="c")
        return im

    def outro_card(self):
        p, r = self.p, self.res
        exp = p["expect"] or []
        got = r["outputs"]
        fb = r["firstBad"]
        cyc = f"{r['cycles']:,} clock cycles, {r['instructions']:,} instructions"
        if not exp:
            tag, tagc = "DONE", C["accent"]
            head = f"One pass: {r['cycles']:,} clock cycles"
            detail = "This program only drives the bus; it has no output to check. Then it jumps back to the start."
        elif fb < 0 and not p["broken"]:
            tag, tagc = "PASS", C["ok"]
            head = (f"All {len(exp)} outputs match the expected list" if len(exp) > 1 else
                    f"The output is {exp[0]}, as expected")
            detail = (f"Halted after {cyc}." if r["halted"] else
                      f"The program loops forever; the run stops after the last expected output ({cyc}).")
        else:
            tag, tagc = "FAIL", C["bad"]
            if r["stop"] == "stuck" or fb >= len(got):
                prev = f" after #{fb} ({got[fb - 1]})" if fb > 0 else ""
                head = f"The output stops{prev}; {exp[fb]} should come next" if fb < len(exp) else "The output stops"
            else:
                head = f"Output #{fb + 1} is {got[fb]}; expected {exp[fb]}"
            detail = f"Halted after {cyc}." if r["halted"] else f"Stopped after {cyc}."
        return tag, tagc, head, detail, p["why"]

    def thumb(self, frame_rgb, out_path):
        make_thumb(self, frame_rgb, out_path)

    def finish(self, img, t=None):
        """Last touch on every output frame at video time t (render_short.py stamps the R3 tile here)."""
        return img

    def thumb_frame(self):
        """A moment with the clock running: late in the fast section, or two thirds in for short runs."""
        return int((INTRO + SLOW_SECONDS + RAMP_SECONDS + 12) * FPS) if self.mode[0] == "ramp" else int(TOTAL * FPS * 0.62)

    def draw_outro(self, base, a):
        """Darken the frozen final frame and lay the result card over it (a = 0..1)."""
        dark = Image.new("RGB", (self.W, self.H), (14, 16, 20))
        im = Image.blend(base, dark, 0.68 * a)
        if a <= 0:
            return im
        tag, tagc, head, detail, why = self.outro_card()
        card = Image.new("RGB", (self.W, self.H), C["bg"])
        ctx = Ctx(card, S)
        x0, x1 = 400, 1520
        dlines = wrap(detail, "ui", 22, x1 - x0 - 80)
        lines = wrap(why, "ui", 22, x1 - x0 - 80) if why else []
        h = 230 + 34 * len(dlines) + (16 + 34 * len(lines) if lines else 0)
        y0 = 540 - h / 2
        ctx.rect(x0, y0, x1, y0 + h, fill=C["card"], outline=tagc, width=3, r=16)
        tw = ctx.length(tag, "ui-b", 26) + 36
        ctx.rect(x0 + 40, y0 + 40, x0 + 40 + tw, y0 + 84, fill=tagc, r=22)
        ctx.text(x0 + 40 + tw / 2, y0 + 72, tag, "ui-b", 26, C["bg"], align="c")
        ctx.text(x0 + 60 + tw, y0 + 74, head, "ui-b", 32, C["text"], maxw=x1 - x0 - 100 - tw)
        yy = y0 + 134
        for ln in dlines:
            ctx.text(x0 + 40, yy, ln, "ui", 22, C["muted"])
            yy += 34
        yy += 16
        for ln in lines:
            ctx.text(x0 + 40, yy, ln, "ui", 22, C["text"])
            yy += 34
        ctx.text(x0 + 40, y0 + h - 70, "Emulated clock by clock from the machine's control ROM contents", "ui", 19, C["muted"])
        ctx.text(x0 + 40, y0 + h - 38, LINK, "mono", 19, C["accent"])
        mask = Image.new("L", (self.W, self.H), 0)
        ImageDraw.Draw(mask).rounded_rectangle([x0 * S, y0 * S, x1 * S, (y0 + h) * S], radius=16 * S, fill=int(255 * a))
        im.paste(card, (0, 0), mask)
        return im


def make_thumb(v, frame_rgb, out_path):
    """1280 x 720 YouTube thumbnail: a running frame with the program and machine in large type."""
    import names
    tw, th = 1280, 720
    im = frame_rgb.resize((tw, th), Image.LANCZOS)
    k = tw / 1920                          # design units -> thumbnail pixels
    band_top = int(th * 0.62)
    shade = Image.new("RGB", (tw, th - band_top), C["bg"])
    ramp = np.concatenate([np.linspace(120, 244, 40), np.full(th - band_top - 40, 244)])
    mask = Image.fromarray(ramp[:, None].repeat(tw, axis=1).astype(np.uint8), "L")
    im.paste(shade, (0, band_top), mask)
    d = ImageDraw.Draw(im)
    pname = names.PROGRAMS.get(v.p["id"], (v.p["title"],))[0]
    mname = names.MACHINES.get(v.m["id"], (None, v.m["name"]))[1]
    f1 = font("ui-b", int(84 * k))
    f2 = font("ui-sb", int(46 * k))
    size = 84
    while f1.getlength(pname) > tw - 260 and size > 48:
        size -= 4
        f1 = font("ui-b", int(size * k))
    d.text((40, th - 120), pname, font=f1, fill=C["text"], anchor="ls")
    d.text((40, th - 50), mname, font=f2, fill=C["accent"], anchor="ls")
    tag, tagc, *_ = v.outro_card()
    if tag != "DONE":
        f3 = font("ui-b", int(44 * k))
        w = f3.getlength(tag) + 44
        y = th - 112
        d.rounded_rectangle([tw - 40 - w, y, tw - 40, y + 64], radius=32, fill=tagc)
        d.text((tw - 40 - w / 2, y + 46), tag, font=f3, fill=C["bg"], anchor="ms")
    im.save(out_path, quality=92)


def wrap(text, fname, size, maxw):
    f = font(fname, int(size * S))
    words = text.split()
    lines, cur = [], ""
    for w_ in words:
        t = (cur + " " + w_).strip()
        if f.getlength(t) <= maxw * S:
            cur = t
        else:
            lines.append(cur)
            cur = w_
    if cur:
        lines.append(cur)
    return lines


def hz_text(r):
    if r >= 1000:
        return f"{r / 1000:.1f} kHz"
    if r >= 10:
        return f"{r:.0f} Hz"
    return f"{r:.1f} Hz"


# ---------------------------------------------------------------------------------------------- main
def main(cls=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("trace")
    ap.add_argument("out")
    ap.add_argument("--frames", type=int, default=None, help="render only this many frames (a pilot)")
    ap.add_argument("--start", type=int, default=0, help="first frame (with --frames)")
    ap.add_argument("--stills", default="", help="comma-separated frame numbers to save as PNG next to OUT")
    ap.add_argument("--crf", type=int, default=16)
    ap.add_argument("--preset", default="slow")
    ap.add_argument("--encoder", choices=["x264", "nvenc"], default="x264",
                    help="nvenc: the NVIDIA GPU encoder (needs a shell that can see the GPU)")
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--no-video", action="store_true", help="only the stills")
    ap.add_argument("--thumb", default=None, help="write a 1280x720 JPEG thumbnail here instead of a video")
    ap.add_argument("--thumb-frame", type=int, default=None)
    a = ap.parse_args()
    if a.thumb:
        a.no_video = True

    t_start = time.time()
    v = (cls or Video)(load_trace(a.trace))
    v.build_static()
    intro = v.intro_card()
    total_frames = int(round(v.total * FPS))
    first = a.start
    last = total_frames if a.frames is None else min(total_frames, first + a.frames)
    stills = {int(x) for x in a.stills.split(",") if x.strip()}
    thumb_frame = None
    if a.thumb:
        thumb_frame = a.thumb_frame if a.thumb_frame is not None else v.thumb_frame()
        stills = {thumb_frame}
        last = thumb_frame + 1
    out = pathlib.Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)

    proc = None
    if not a.no_video:
        cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
               "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{v.W}x{v.H}", "-r", str(FPS), "-i", "-",
               "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
               "-map", "0:v", "-map", "1:a", "-shortest",
               # setparams tags the frames themselves: newer ffmpeg copies colour tags from the frames to the
               # encoder, so -color_primaries/-color_trc alone came out "unknown"
               "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,"
                      "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
               *(["-c:v", "h264_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", str(a.crf + 2), "-b:v", "0",
                  "-spatial-aq", "1"] if a.encoder == "nvenc" else
                 ["-c:v", "libx264", "-preset", a.preset, "-crf", str(a.crf), "-tune", "animation"]),
               "-profile:v", "high", "-level:v", "5.1", "-g", "15", "-bf", "2", "-rc-lookahead", "20",
               "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
               "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
        if a.threads:
            cmd += ["-threads", str(a.threads)]
        cmd.append(str(out))
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)

    intro_n = int(v.intro * FPS)
    content_n = int(v.content * FPS)
    prev_p = 0.0
    final = None
    last_key, last_bytes = None, None
    t_draw = 0.0
    # run the pacing from frame 0 so the listing scroll state matches a full render
    for f in range(0, last):
        t = f / FPS
        tc = t - v.intro
        p1 = v.pos(tc) if f >= intro_n else 0.0
        p0 = prev_p if f > intro_n else p1
        prev_p = p1
        if f < first or (a.no_video and f not in stills):
            if intro_n <= f < intro_n + content_n:
                k = min(int(math.floor(p1)), v.n - 1)
                fin = p1 >= v.M - 1e-9
                v.listing_state(k, p0, p1, (v.rate(tc) > 6) and not fin and tc < v.content - v.hold)
            continue
        t0 = time.time()
        if f < intro_n + content_n:
            canvas = v.static.copy()
            v.frame(canvas, tc, p0, p1, 0, 0)
            if f < intro_n:
                fade = 0.0 if t < v.intro - 0.6 else (t - (v.intro - 0.6)) / 0.6
                canvas = Image.blend(intro, canvas, max(0.0, min(1.0, fade)))
            if f == intro_n + content_n - 1:
                final = canvas
            img = canvas
        else:
            if final is None:
                canvas = v.static.copy()
                v.frame(canvas, v.content, v.M, v.M, 0, 0)
                final = canvas
            a_ = min(1.0, (t - (v.total - v.outro)) / 0.5)
            key = ("outro", round(a_, 3))
            if key == last_key:
                img = None
            else:
                img = v.draw_outro(final, a_)
                last_key = key
        t_draw += time.time() - t0
        if img is not None:
            raw = img.copy() if a.thumb else None             # the cover starts from the frame before finish()
            last_bytes = v.finish(img, t).tobytes()
        if f in stills:
            if a.thumb:
                v.thumb(raw if raw is not None else Image.frombytes("RGB", (v.W, v.H), last_bytes), a.thumb)
            else:
                Image.frombytes("RGB", (v.W, v.H), last_bytes).save(out.with_name(f"{out.stem}_f{f:04d}.png"))
        if proc:
            proc.stdin.write(last_bytes)
    if proc:
        proc.stdin.close()
        rc = proc.wait()
        if rc:
            raise SystemExit(f"ffmpeg failed ({rc})")
    n = last - first
    el = time.time() - t_start
    print(f"{out.name}: {n} frames in {el:.1f} s ({n / el:.1f} fps overall, drawing {t_draw / max(1, n) * 1000:.0f} ms/frame)",
          flush=True)


if __name__ == "__main__":
    main()

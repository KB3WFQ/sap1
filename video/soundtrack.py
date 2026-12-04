#!/usr/bin/env python3
"""Sound for the videos, made from the emulation itself (no samples, no music):

- a tick on every rising clock edge, in step with the picture; as the clock speeds up the ticks run together
  into a buzz. Up to 100 Hz the tick rate is the real clock rate; above that it keeps rising, but more slowly
  (100 Hz x (rate / 100)^0.35), so a kHz clock doesn't turn into a whine. Each tick is quieter the faster they
  come, so the level stays even.
- a note for each output, from a pentatonic scale picked by the value (so Fibonacci plays a little tune); an
  output that doesn't match the expected list gets a low, sour note instead.
- a short rising chime on the PASS card, a low two-tone buzz on FAIL, one soft note on DONE; two soft notes
  under the title card.

Usage: soundtrack.py TRACE.json IN.mp4 OUT.mp4 [--short] [--wav OUT.wav]
       (copies the video stream untouched and replaces the audio track)
"""
import argparse
import os
import pathlib
import subprocess
import sys

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import render  # noqa: E402

SR = 48000
PENTA = [0, 2, 4, 7, 9]
C5 = 523.25


def tone(freq, dur, amp, decay, attack=0.004, harm=(1.0, 0.25, 0.08)):
    t = np.arange(int(dur * SR)) / SR
    env = np.minimum(1.0, t / attack) * np.exp(-t / decay)
    s = sum(a * np.sin(2 * np.pi * freq * (i + 1) * t) for i, a in enumerate(harm))
    return amp * s * env


def tick_kernel():
    t = np.arange(int(0.008 * SR)) / SR
    k = 0.7 * np.sin(2 * np.pi * 2300 * t) * np.exp(-t / 0.0012) + 0.35 * np.sin(2 * np.pi * 1150 * t) * np.exp(-t / 0.0025)
    k += 0.12 * np.random.default_rng(1).standard_normal(len(t)) * np.exp(-t / 0.0006)
    return k / np.abs(k).max()


def note_for(value):
    octave, deg = divmod(value % 10, 5)
    return C5 * 2 ** ((PENTA[deg] + 12 * octave) / 12)


def add(buf, t, sig):
    i = int(round(t * SR))
    if i < 0 or i >= len(buf):
        return
    n = min(len(sig), len(buf) - i)
    buf[i:i + n] += sig[:n]


def soundtrack(v, total=None):
    """Mono float signal for the whole video (intro + run + result card), peak about -3 dBFS."""
    total = render.TOTAL if total is None else total
    intro = render.INTRO
    buf = np.zeros(int(total * SR))
    # clock position over content time, on a 1 ms grid
    tg = np.arange(0.0, v.content + 1e-9, 0.001)
    pg = np.array([v.pos(t) for t in tg])
    rate = np.gradient(pg, tg)
    rate[pg >= v.M - 1e-9] = 0.0
    f_eff = np.where(rate <= 100, rate, 100 * (np.maximum(rate, 1e-9) / 100) ** 0.35)
    phi = np.concatenate([[0.0], np.cumsum((f_eff[1:] + f_eff[:-1]) / 2 * np.diff(tg))])
    # ticks: rising edges where the tick phase crosses a whole number (the clock's cycle edges while <= 100 Hz)
    kern = tick_kernel()
    end = int(np.searchsorted(phi, phi[-1]))          # first index of the flat tail
    for k in range(1, int(np.floor(phi[-1])) + 1):
        t = float(np.interp(k, phi[:end + 1], tg[:end + 1]))
        f = float(np.interp(t, tg, f_eff))
        add(buf, intro + t, 0.60 * min(1.0, (20.0 / max(f, 1e-9)) ** 0.5) * kern)
    # outputs
    exp = v.p["expect"] or []
    last = -1.0
    for i, (cyc, val) in enumerate(v.tr["outputs"]):
        if cyc > v.M:
            break
        t = float(np.interp(cyc, pg[:end + 1], tg[:end + 1]))
        if t - last < 0.05:
            continue
        last = t
        if exp and (i >= len(exp) or exp[i] != val):
            sig = tone(110, 0.35, 0.30, 0.15, harm=(1.0, 0.6, 0.4, 0.3)) + tone(116.5, 0.35, 0.22, 0.15, harm=(1.0, 0.5))
        else:
            sig = tone(note_for(val), 0.30, 0.45, 0.09)
        add(buf, intro + t, sig)
    # title card and result card
    add(buf, 0.25, tone(C5, 0.5, 0.16, 0.18))
    add(buf, 0.40, tone(C5 * 1.5, 0.6, 0.16, 0.22))
    tag = v.outro_card()[0]
    t_card = total - render.OUTRO + 0.1
    if tag == "PASS":
        for j, semis in enumerate([0, 4, 7, 12]):
            add(buf, t_card + 0.07 * j, tone(C5 * 2 ** (semis / 12), 1.4, 0.13, 0.45))
    elif tag == "FAIL":
        add(buf, t_card, tone(164.8, 0.45, 0.24, 0.25, harm=(1.0, 0.5, 0.35, 0.25)))
        add(buf, t_card + 0.32, tone(130.8, 0.8, 0.24, 0.35, harm=(1.0, 0.5, 0.35, 0.25)))
    else:
        add(buf, t_card, tone(C5 * 1.5, 1.0, 0.18, 0.4))
    # gentle low-pass on everything (one-pole, ~6 kHz), fade out, normalise
    a = np.exp(-2 * np.pi * 6000 / SR)
    y = np.empty_like(buf)
    acc = 0.0
    for i0 in range(0, len(buf), SR):                  # chunked so the Python loop stays small per call
        seg = buf[i0:i0 + SR]
        out = np.empty_like(seg)
        for j, x in enumerate(seg):
            acc = a * acc + (1 - a) * x
            out[j] = acc
        y[i0:i0 + SR] = out
    fade = int(0.6 * SR)
    y[-fade:] *= np.linspace(1, 0, fade)
    # level: the run's loudest moments (99.9th percentile) to about -4 dBFS, then a soft limiter for the peaks
    ref = np.percentile(np.abs(y[: int((total - render.OUTRO) * SR)]), 99.9)
    y *= 0.62 / ref if ref > 0 else 1.0
    return 0.89 * np.tanh(y / 0.89)


def mux(sig, in_mp4, out_mp4):
    st = np.repeat(sig.astype(np.float32)[:, None], 2, axis=1)
    cmd = [os.environ.get("FFMPEG", "ffmpeg"), "-hide_banner", "-loglevel", "error", "-y", "-i", str(in_mp4),
           "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-",
           "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest",
           "-movflags", "+faststart", str(out_mp4)]
    p = subprocess.run(cmd, input=st.tobytes())
    if p.returncode:
        raise SystemExit(f"ffmpeg failed ({p.returncode})")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("trace")
    ap.add_argument("inp")
    ap.add_argument("out")
    ap.add_argument("--short", action="store_true", help="the trace was rendered with render_short.py")
    ap.add_argument("--wav", default=None, help="also write the soundtrack as a 16-bit WAV")
    a = ap.parse_args()
    if a.short:
        import render_short
        v = render_short.Short(render.load_trace(a.trace))
    else:
        v = render.Video(render.load_trace(a.trace))
    sig = soundtrack(v)
    if a.wav:
        import wave
        with wave.open(a.wav, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes((sig * 32767).astype(np.int16).tobytes())
    mux(sig, a.inp, a.out)
    print(f"{pathlib.Path(a.out).name}: soundtrack added ({len(sig) / SR:.1f} s)")


if __name__ == "__main__":
    main()

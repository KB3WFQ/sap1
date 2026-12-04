#!/usr/bin/env python3
"""Render a list of traces to video/out/, skipping finished videos; meant to run in tmux on a compute host.

Usage: render_queue.py [--threads N] [--preset slow] NAME [NAME ...]   (NAME = machine__program, a trace in traces/)
Each video is written to out/NAME.part.mp4 and renamed when ffmpeg finishes, so a stopped queue never leaves a
truncated file under the final name. One line per video goes to out/queue.log.
"""
import argparse
import pathlib
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("names", nargs="+")
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--preset", default="slow")
    a = ap.parse_args()
    out = HERE / "out"
    out.mkdir(exist_ok=True)
    log = out / "queue.log"
    for name in a.names:
        final = out / f"{name}.mp4"
        if final.exists():
            continue
        part = out / f"{name}.part.mp4"
        t0 = time.time()
        cmd = [sys.executable, str(HERE / "render.py"), str(HERE / "traces" / f"{name}.json"), str(part),
               "--preset", a.preset]
        if a.threads:
            cmd += ["--threads", str(a.threads)]
        rc = subprocess.call(cmd)
        el = time.time() - t0
        with log.open("a") as f:
            if rc == 0:
                part.rename(final)
                f.write(f"{time.strftime('%F %T')} done {name} {el:.0f} s\n")
            else:
                f.write(f"{time.strftime('%F %T')} FAILED {name} rc={rc} {el:.0f} s\n")


if __name__ == "__main__":
    main()

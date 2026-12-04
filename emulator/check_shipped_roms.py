"""Check that the shipped ROM images match their Python 2 generators.

The generators in hardware/roms/ were written for Python 2 (text-mode
writes of chr(x)). This re-runs the ORIGINAL generator source under
Python 3 with a fake open() that captures the text, encodes it as
latin-1 (chr(x) -> byte x, as Python 2 wrote it) and compares the result
with the .bin files beside it.

Usage: python3 check_shipped_roms.py <generator.py> <bin dir>
"""
import io
import pathlib
import sys

SIGNALS = {
    0: "OI", 1: "BI", 2: "BO", 3: "AI", 4: "AO", 5: "II", 6: "IO", 7: "EO",
    8: "M", 9: "S0", 10: "S1", 11: "S2", 12: "S3", 13: "L0", 14: "L1", 15: "L2",
    16: "J", 17: "JZ", 18: "JC", 19: "JLZ", 20: "CO", 21: "CE", 22: "RI", 23: "RO",
    24: "MI", 25: "SPI", 26: "SPO", 27: "Cn", 28: "INV", 29: "FI", 30: "TR", 31: "HLT",
}


def run_generator(src_path):
    captured = {}

    class FakeFile(io.StringIO):
        def __init__(self, name):
            super().__init__()
            self.fname = name

        def close(self):
            captured[self.fname] = self.getvalue().encode("latin-1")
            super().close()

    def fake_open(name, mode="r", *args, **kwargs):
        return FakeFile(name)

    code = compile(src_path.read_text(), str(src_path), "exec")
    exec(code, {"open": fake_open, "__name__": "__generator__"})
    return captured


def names(word):
    return " ".join(SIGNALS[b] for b in range(31, -1, -1) if word >> b & 1) or "-"


def main():
    src = pathlib.Path(sys.argv[1]).resolve()
    bin_dir = pathlib.Path(sys.argv[2]).resolve()
    captured = run_generator(src)
    all_ok = True
    for fname in sorted(captured):
        shipped = (bin_dir / fname).read_bytes()
        made = captured[fname]
        if made == shipped:
            print(f"{fname}: identical ({len(made)} bytes)")
            continue
        all_ok = False
        diffs = [i for i in range(max(len(made), len(shipped)))
                 if i >= len(made) or i >= len(shipped) or made[i] != shipped[i]]
        print(f"{fname}: {len(diffs)} bytes differ (generator {len(made)} bytes, shipped {len(shipped)})")
        for i in diffs[:40]:
            g = made[i] if i < len(made) else None
            s = shipped[i] if i < len(shipped) else None
            print(f"  addr {i:#06x} (instr {i >> 3:#04x}, T{i & 7}): generator {g} shipped {s}")
    if all_ok and len(captured) == 4:
        # decode the combined control words for a readable dump of anything non-trivial
        print("control ROMs reproduce exactly")
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()

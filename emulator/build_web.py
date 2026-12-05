"""Build the static dashboard in ../dashboard.

1. Regenerates the H0.2 control ROMs and the shift ROM in hardware/roms/.
2. Reads the Logisim designs' ROMs from the .circ files themselves (what Logisim runs) and
   reports any difference from the .rom files beside them.
3. Copies rmx_core.js into dashboard/ (the dashboard folder is self-contained).
4. Writes dashboard/rmx_data.js: every machine variant (control words as little-endian uint32,
   plus the shift or logic ROM) and every program in programs/ with its @isa and @machines.
5. Stamps index.html's links to the scripts and the stylesheet with ?v=<content hash>, so a browser
   never runs a cached old copy after an update (the server sends no Cache-Control for them).

Nothing in the result makes a network request: open dashboard/index.html from disk, or copy
the folder to any web server.

Usage: python3 build_web.py
"""
import base64
import datetime
import hashlib
import importlib.util
import io
import json
import pathlib
import re
import shutil
import struct
import xml.etree.ElementTree as ET

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent
ROMS = REPO / "hardware" / "roms"
LOGISIM = REPO / "logisim"
WEB = REPO / "dashboard"

PROGRAM_ORDER = ["fibonacci", "primes", "collatz", "stack_test", "isa_fixes_test",
                 "l8_sar_test", "l8_blinky",
                 "eater_first", "eater_42", "eater_count_by_3", "eater_fibonacci", "eater_multiply"]


def load_module(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def b64(data):
    return base64.b64encode(bytes(data)).decode()


def words_b64(words):
    return b64(struct.pack(f"<{len(words)}I", *words))


def hw_words(directory):
    roms = [(directory / f"control_rom_{n}.bin").read_bytes() for n in range(1, 5)]
    return [roms[0][i] | roms[1][i] << 8 | roms[2][i] << 16 | roms[3][i] << 24 for i in range(len(roms[0]))]


def parse_logisim_words(text, addr_width):
    """Logisim 'v2.0 raw' / 'addr/data:' contents, with N*value runs."""
    out = []
    for tok in text.split():
        if tok in ("v2.0", "raw") or tok.startswith("addr/data"):
            continue
        if "*" in tok:
            n, v = tok.split("*")
            out += [int(v, 16)] * int(n)
        else:
            out.append(int(tok, 16))
    return out


def logisim_contents(raw):
    lines = raw.strip().splitlines()
    head = lines[0].split()            # "addr/data:", A, D
    addr_w, data_w = int(head[1]), int(head[2])
    words = parse_logisim_words(" ".join(lines[1:]), addr_w)
    words += [0] * ((1 << addr_w) - len(words))
    return addr_w, data_w, words


def rom_file_words(path):
    text = path.read_text().split("\n", 1)[1]
    return parse_logisim_words(text, 0)


def circ_roms(path):
    """Every ROM in the main circuit: (location, addr width, data width, words)."""
    root = ET.parse(path).getroot()
    main = [c for c in root.findall("circuit") if c.get("name") == "main"][0]
    roms = []
    for comp in main.findall("comp"):
        if comp.get("name") != "ROM":
            continue
        contents = [a.text for a in comp.findall("a") if a.get("name") == "contents"]
        aw, dw, words = logisim_contents(contents[0])
        roms.append((comp.get("loc"), aw, dw, words))
    return roms


def compare(label, circ_words, rom_path):
    file_words = rom_file_words(rom_path)
    n = max(len(file_words), len(circ_words))
    a = circ_words + [0] * (n - len(circ_words))
    b = file_words + [0] * (n - len(file_words))
    diffs = [i for i in range(n) if a[i] != b[i]]
    if diffs:
        shown = ", ".join(f"{i:#05x}: circ {a[i]:06x} file {b[i]:06x}" for i in diffs[:6])
        print(f"  {label}: {len(diffs)} words differ between the .circ and {rom_path.name} ({shown})")
    else:
        print(f"  {label}: .circ matches {rom_path.name}")
    return diffs


def generator_words(path):
    """Run a Logisim ROM generator (it writes 'v2.0 raw' text) with open() captured; return its words."""
    captured = {}

    class Capture(io.StringIO):
        def close(self):
            captured["text"] = self.getvalue()
            super().close()

    exec(compile(path.read_text(), str(path), "exec"), {"open": lambda *a, **k: Capture(), "__name__": "generator"})
    return parse_logisim_words(captured["text"], 0)


def program_meta(src):
    meta = {}
    for m in re.finditer(r"^\s*(?://|;|#)\s*@([\w-]+)\s*:\s*(.*)$", src, re.M):
        meta[m.group(1).lower()] = m.group(2).strip()
    return meta


def main():
    load_module(ROMS / "control_rom.py").write_roms(ROMS)
    (ROMS / "bitshift_rom.bin").write_bytes(load_module(ROMS / "bitshift_rom.py").image())

    print("Logisim ROMs:")
    l8 = circ_roms(LOGISIM / "sap1" / "sap1.circ")
    l8_instr = [r for r in l8 if r[2] == 24][0]
    l8_logic = [r for r in l8 if r[1] == 11 and r[2] == 8]
    compare("sap1 instruction ROM", l8_instr[3], LOGISIM / "sap1" / "roms" / "instruction_rom.rom")
    for loc, _, _, words in l8_logic:
        compare(f"sap1 logic ROM at {loc}", words, LOGISIM / "sap1" / "roms" / "logic_rom.rom")
    if len(l8_logic) == 2 and l8_logic[0][3] != l8_logic[1][3]:
        print("  WARNING: the two logic ROMs in sap1.circ differ; using the first")
    l8_gen = generator_words(LOGISIM / "sap1" / "roms" / "instruction_rom.py")
    l8_gen += [0] * (2048 - len(l8_gen))
    gen_diff = [i for i in range(2048) if l8_gen[i] != l8_instr[3][i]]
    print(f"  sap1 instruction_rom.py vs the ROM in sap1.circ: {len(gen_diff)} word(s) differ"
          + (": " if gen_diff else "") +
          ", ".join(f"instr {i >> 3:#04x} T{i & 7} gen {l8_gen[i]:06X} circ {l8_instr[3][i]:06X}" for i in gen_diff))
    # the instruction ROM as saved before the 2026-12-04 STA fix, kept like the 2018 hardware ROMs
    l8_prefix = rom_file_words(HERE / "roms_as_built" / "logisim8_instruction_rom_before_sta_fix.rom")
    l8_prefix += [0] * (2048 - len(l8_prefix))
    pre_diff = [i for i in range(2048) if l8_prefix[i] != l8_gen[i]]
    print(f"  pre-fix ROM vs instruction_rom.py: {len(pre_diff)} word(s) differ: "
          + ", ".join(f"instr {i >> 3:#04x} T{i & 7} {l8_prefix[i]:06X} (generator {l8_gen[i]:06X})" for i in pre_diff))
    eater = circ_roms(LOGISIM / "sap1_ben_eater" / "sap1_ben_eater.circ")
    eater_instr = [r for r in eater if r[2] == 24][0]
    compare("Ben Eater instruction ROM", eater_instr[3], LOGISIM / "sap1_ben_eater" / "roms" / "instruction_rom.rom")

    WEB.mkdir(exist_ok=True)
    shutil.copyfile(HERE / "rmx_core.js", WEB / "rmx_core.js")

    machines = [
        {"id": "h02", "family": "hw", "isa": "rmx", "call": "jmp",
         "name": "Hardware, H0.2 microcode (fixed)",
         "notes": "The breadboard computer with the fixed control ROMs: CALL target is 3 bytes (0x90, 0x60, target); CALL and RET keep A.",
         "words": words_b64(hw_words(ROMS)), "aux": b64((ROMS / "bitshift_rom.bin").read_bytes())},
        {"id": "h01", "family": "hw", "isa": "rmx", "call": "direct", "buggy": True,
         "name": "Hardware, H0.1 microcode (2018 ROMs)",
         "notes": "The ROMs on GitHub as built in 2018. CALL and RET are broken; NOT, CMP_NLD, B_OUT and OUTI misbehave.",
         "words": words_b64(hw_words(HERE / "roms_as_built")), "aux": b64((HERE / "roms_as_built" / "bitshift_rom.bin").read_bytes())},
        {"id": "logisim8gen", "family": "logisim8", "isa": "logisim8",
         "name": "Logisim 8-bit design",
         "notes": "The Logisim model the hardware grew from: 8-bit opcodes, adder + logic ROMs, S/C/Z flags, no stack pointer. ROMs read from logisim/sap1/sap1.circ; the instruction ROM matches instruction_rom.py word for word (STA fixed on 2026-12-04).",
         "words": words_b64(l8_instr[3]), "aux": b64(l8_logic[0][3])},
        {"id": "logisim8", "family": "logisim8", "isa": "logisim8", "buggy": True,
         "name": "Logisim 8-bit design, ROM before the STA fix",
         "notes": "The same circuit with the instruction ROM as saved in sap1.circ before 2026-12-04 (emulator/roms_as_built/). STA's T5 was RO+AI+CE instead of RI+AO+CE, so STA loaded A from RAM instead of storing it.",
         "words": words_b64(l8_prefix), "aux": b64(l8_logic[0][3])},
        {"id": "eater", "family": "eater", "isa": "eater",
         "name": "Logisim Ben Eater design + JLZ (16-byte RAM)",
         "notes": "Ben Eater's SAP-1: 4-bit opcodes, 16 bytes of RAM, no flags register; JC jumps when A bit 7 is set. sap1_16_byte_ram.circ is the same circuit. Its ROM is read from sap1_ben_eater.circ.",
         "words": words_b64(eater_instr[3]), "aux": None},
    ]

    found = {p.stem: p for p in (HERE / "programs").glob("*.rmx")}
    order = [n for n in PROGRAM_ORDER if n in found] + sorted(n for n in found if n not in PROGRAM_ORDER)
    programs = []
    for n in order:
        src = found[n].read_text()
        meta = program_meta(src)
        programs.append({
            "id": n, "file": found[n].name, "source": src,
            "isa": meta.get("isa", "rmx"),
            "machines": meta.get("machines", "h02").split(),
            "broken": meta.get("broken-on", "").split(),
        })

    data = {"built": datetime.date.today().isoformat(), "machines": machines, "programs": programs}
    (WEB / "rmx_data.js").write_text(
        "// Generated by emulator/build_web.py. Do not edit; edit the programs or the ROM generators.\n"
        f"window.RMX_DATA = {json.dumps(data, indent=1)};\n")
    print(f"wrote {WEB / 'rmx_data.js'} ({len(programs)} programs, {len(machines)} machines)")
    stamp_index()


def stamp_index():
    """Point index.html at dashboard.css, rmx_core.js, rmx_data.js and dashboard.js with ?v=<hash of the
    file>, so each update gets new URLs and no browser keeps running a cached copy of the old code."""
    page = WEB / "index.html"
    html = page.read_text()

    def stamp(m):
        name = m.group(2)
        digest = hashlib.sha256((WEB / name).read_bytes()).hexdigest()[:10]
        return f'{m.group(1)}="{name}?v={digest}"'

    new = re.sub(r'(src|href)="((?:dashboard|rmx_core|rmx_data)\.(?:js|css))(?:\?v=[0-9a-f]+)?"', stamp, html)
    if new != html:
        page.write_text(new)
    print("stamped index.html: " + ", ".join(re.findall(r'(?:src|href)="([^"]+\?v=[0-9a-f]+)"', new)))


if __name__ == "__main__":
    main()

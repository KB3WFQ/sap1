"""Summarize a Logisim .circ: every circuit's components with their key attributes,
tunnel labels, and ROM/RAM sizes. Used to model the Logisim variants in the emulator.

Usage: python3 circ_summary.py <file.circ>
"""
import collections
import sys
import xml.etree.ElementTree as ET

KEEP = {"label", "width", "addrWidth", "dataWidth", "incoming", "fanout", "facing", "trigger",
        "max", "ongoal", "type", "databus", "text", "bit0", "inputs", "size", "appear"}


def main():
    root = ET.parse(sys.argv[1]).getroot()
    for circ in root.findall("circuit"):
        print(f"\n=== circuit {circ.get('name')}")
        counts = collections.Counter()
        tunnels = collections.Counter()
        for comp in circ.findall("comp"):
            name = comp.get("name")
            attrs = {a.get("name"): a.get("val") for a in comp.findall("a")}
            counts[name] += 1
            if name == "Tunnel":
                tunnels[(attrs.get("label"), attrs.get("width", "1"))] += 1
                continue
            if name in ("Splitter", "Pin", "Probe", "Constant", "Pull Resistor", "Text") and not attrs.get("label") and name != "Text":
                continue
            shown = {k: v for k, v in attrs.items() if k in KEEP}
            contents = attrs.get("contents")
            if contents:
                lines = contents.strip().splitlines()
                shown["contents"] = f"{lines[0]} ... ({sum(len(l.split()) for l in lines[1:])} words)"
            print(f"  {name:<18} {comp.get('loc'):<12} {shown}")
        print("  -- counts:", dict(counts))
        print("  -- tunnels:", ", ".join(f"{l}/{w}x{n}" for (l, w), n in sorted(tunnels.items(), key=lambda x: str(x[0][0]))))


if __name__ == "__main__":
    main()

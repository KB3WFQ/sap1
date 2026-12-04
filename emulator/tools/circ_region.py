"""Print the tunnels with the given labels (and where they are), then every component and wire inside a box.

Usage: python3 circ_region.py <file.circ> <labels,comma,separated> [x0 y0 x1 y1]
"""
import re
import sys
import xml.etree.ElementTree as ET


def xy(s):
    m = re.match(r"\((-?\d+),(-?\d+)\)", s)
    return int(m.group(1)), int(m.group(2))


def main():
    root = ET.parse(sys.argv[1]).getroot()
    labels = set(sys.argv[2].split(",")) if sys.argv[2] else set()
    box = list(map(int, sys.argv[3:7])) if len(sys.argv) >= 7 else None
    main_c = [c for c in root.findall("circuit") if c.get("name") == "main"][0]
    inside = lambda p: box and box[0] <= p[0] <= box[2] and box[1] <= p[1] <= box[3]
    for comp in main_c.findall("comp"):
        attrs = {a.get("name"): a.get("val") for a in comp.findall("a")}
        loc = xy(comp.get("loc"))
        if comp.get("name") == "Tunnel" and attrs.get("label") in labels:
            print("TUNNEL", attrs.get("label"), loc, "facing", attrs.get("facing", "west"))
        elif inside(loc):
            print("COMP", comp.get("name"), loc, {k: v for k, v in attrs.items() if k != "contents"})
    if box:
        for w in main_c.findall("wire"):
            a, b = xy(w.get("from")), xy(w.get("to"))
            if inside(a) or inside(b):
                print("WIRE", a, "->", b)


if __name__ == "__main__":
    main()

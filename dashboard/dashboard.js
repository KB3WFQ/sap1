/* dashboard.js: front panel for the 8-bit breadboard computer emulator.
 * Uses window.RMX (rmx_core.js) and window.RMX_DATA (rmx_data.js).
 * Everything runs in this page: no requests, no uploads. */
(function () {
  "use strict";
  const R = window.RMX;
  const D = window.RMX_DATA;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const hex2 = (v) => "0x" + (v & 0xff).toString(16).toUpperCase().padStart(2, "0");
  const hexW = (v, n) => "0x" + (v >>> 0).toString(16).toUpperCase().padStart(n, "0");

  if (!R || !D) {
    document.body.textContent = "rmx_core.js or rmx_data.js is missing. Run emulator/build_web.py.";
    return;
  }

  // ------------------------------------------------------------------ state
  const state = {
    set: D.romSets[0],
    programId: D.programs[0].id,
    source: D.programs[0].source,
    fileName: D.programs[0].file,
    asm: null,
    cpu: null,
    running: false,
    speed: 10,
    budget: 0,
    lastTs: 0,
    resumeStep: false,
    breakpoints: new Set(),
    edits: {},             // rom set id -> { "ir,t": control word }
    displayMode: "udec",
    expect: null,
    halts: false,
    written: new Set(),
    tapeCount: 0,
    warnCount: 0,
    mcKey: null,
    hlLines: [],
    lineEls: [],
    memCells: [],
    memCache: new Array(256).fill(-1),
    msg: "",
  };
  const romCache = {};
  function romsFor(set) {
    if (!romCache[set.id]) {
      romCache[set.id] = { control: set.control.map(R.decodeB64), shift: R.decodeB64(set.shift) };
    }
    return romCache[set.id];
  }

  // opcode -> mnemonic, for titles
  const OPNAME = new Array(256).fill(null);
  for (const [mn, [code]] of Object.entries(R.FIXED)) OPNAME[code] = mn;
  for (const [mn, [base, lo, hi]] of Object.entries(R.IMM4)) {
    for (let n = lo; n <= hi; n++) if (!OPNAME[base + n]) OPNAME[base + n] = `${mn} ${n}`;
  }
  const opName = (op) => OPNAME[op] || "NOP (unused)";

  // ------------------------------------------------------------------ LEDs
  function ledRow(parent, colors, labels) {
    const row = el("div", "leds");
    const leds = colors.map((c, i) => {
      const cell = el("div", "led-cell");
      const led = el("div", "led " + c);
      cell.append(led);
      if (labels) cell.append(el("span", "lbl", labels[i]));
      row.append(cell);
      return led;
    });
    parent.append(row);
    return leds;
  }
  function setLeds(leds, value) {
    const n = leds.length;
    for (let i = 0; i < n; i++) leds[i].classList.toggle("on", ((value >> (n - 1 - i)) & 1) === 1);
  }
  const BIT_LABELS = ["7", "6", "5", "4", "3", "2", "1", "0"];
  const solid = (c) => new Array(8).fill(c);

  // ------------------------------------------------------------------ modules
  // Laid out like the board: the bus runs down the middle; an inner array is a row split in two,
  // with the card that connects to the bus on the bus side.
  const LEFT = [
    { id: "clock", title: "Clock", kind: "clock" },
    { id: "sp", title: "Stack pointer (C register)", colors: solid("purple"), get: (c) => c.sp, out: "SPO", ins: ["SPI"], bused: true },
    { id: "mar", title: "Memory address register", colors: solid("yellow"), get: (c) => c.mar, ins: ["MI"], bused: true },
    { id: "ram", title: "RAM at the address", colors: solid("red"), get: (c) => c.ram[c.mar], out: "RO", ins: ["RI"], bused: true },
    [
      { id: "tstate", title: "T-state counter", kind: "tstate" },
      { id: "ir", title: "Instruction register", colors: ["blue", "blue", "blue", "blue", "yellow", "yellow", "yellow", "yellow"], get: (c) => c.ir, out: "IO", ins: ["II"], bused: true },
    ],
  ];
  const RIGHT = [
    [
      { id: "pc", title: "Program counter", colors: solid("green"), get: (c) => c.pc, out: "CO", ins: [], kind: "pc", bused: true },
      { id: "flags", title: "Flags", kind: "flags", ins: ["FI"] },
    ],
    { id: "a", title: "A register", colors: solid("red"), get: (c) => c.a, out: "AO", ins: ["AI"], bused: true },
    { id: "alu", title: "ALU (two 74LS181s + shift ROM)", colors: solid("red"), get: (c, v) => v.alu.value, out: "EO", ins: [], kind: "alu", bused: true },
    { id: "b", title: "B register", colors: solid("red"), get: (c) => c.b, out: "BO", ins: ["BI"], bused: true },
    { id: "out", title: "Output register and display", kind: "out", ins: ["OI"], bused: true },
  ];
  function makeColumn(specs, parent) {
    for (const s of specs) {
      if (Array.isArray(s)) {
        const row = el("div", "split-row");
        parent.append(row);
        s.forEach((x) => makeModule(x, row));
      } else {
        makeModule(s, parent);
      }
    }
  }
  const mods = {};

  function makeModule(spec, parent) {
    const box = el("div", spec.bused ? "module bused" : "module");
    const head = el("div", "module-head");
    const title = el("span", "module-title", spec.title);
    const value = el("span", "module-value");
    head.append(title, value);
    box.append(head);
    const m = { spec, box, value };
    if (spec.kind === "clock") {
      [m.clk, m.hlt] = ledRow(box, ["blue", "red"], ["CLK", "HLT"]);
    } else if (spec.kind === "tstate") {
      m.tleds = ledRow(box, solid("green"), ["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7"]);
    } else if (spec.kind === "flags") {
      m.fleds = ledRow(box, ["green", "green", "green"], ["S", "C", "Z"]);
    } else if (spec.kind === "out") {
      m.display = el("div", "display");
      m.digits = [];
      for (let i = 0; i < 4; i++) m.digits.push(makeDigit(m.display));
      box.append(m.display);
      const sel = el("select", "display-mode");
      sel.id = "display-mode";
      sel.setAttribute("aria-label", "Display mode");
      [["udec", "Decimal, unsigned"], ["sdec", "Decimal, signed"], ["uhex", "Hex, unsigned"],
        ["shex", "Hex, signed"], ["uoct", "Octal, unsigned"], ["soct", "Octal, signed"]].forEach(([v, t]) => {
        const o = el("option", "", t);
        o.value = v;
        sel.append(o);
      });
      sel.addEventListener("change", () => { state.displayMode = sel.value; render(); });
      m.modeSelect = sel;
      box.append(sel);
    } else {
      const leds = ledRow(box, spec.colors, BIT_LABELS);
      if (spec.kind === "pc") {
        // the blue jump LED sits on the PC's row, as on the board
        const row = leds[0].parentElement.parentElement;
        const cell = el("div", "led-cell");
        m.jump = el("div", "led blue");
        cell.append(m.jump, el("span", "lbl", "jump"));
        row.append(el("div", "led-gap"), cell);
      }
      m.leds = leds;
    }
    m.note = el("div", "module-note");
    m.badges = el("div", "badges");
    box.append(m.badges, m.note);
    parent.append(box);
    mods[spec.id] = m;
  }

  // seven-segment digit
  const SEG_POINTS = {
    a: "6,2 24,2 26,4 24,6 6,6 4,4", b: "26,5 28,7 28,22 26,24 24,22 24,7",
    c: "26,26 28,28 28,43 26,45 24,43 24,28", d: "6,44 24,44 26,46 24,48 6,48 4,46",
    e: "4,26 6,28 6,43 4,45 2,43 2,28", f: "4,5 6,7 6,22 4,24 2,22 2,7", g: "6,23 24,23 26,25 24,27 6,27 4,25",
  };
  const GLYPH = {
    0: "abcdef", 1: "bc", 2: "abdeg", 3: "abcdg", 4: "bcfg", 5: "acdfg", 6: "acdefg", 7: "abc", 8: "abcdefg",
    9: "abcdfg", A: "abcefg", B: "cdefg", C: "adef", D: "bcdeg", E: "adefg", F: "aefg", "-": "g", " ": "",
  };
  function makeDigit(parent) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 30 50");
    const segs = {};
    for (const [k, pts] of Object.entries(SEG_POINTS)) {
      const p = document.createElementNS(ns, "polygon");
      p.setAttribute("points", pts);
      p.setAttribute("class", "seg");
      svg.append(p);
      segs[k] = p;
    }
    parent.append(svg);
    return segs;
  }
  function formatDisplay(v, mode) {
    const signed = mode[0] === "s";
    const base = { dec: 10, hex: 16, oct: 8 }[mode.slice(1)];
    let mag = v;
    let neg = false;
    if (signed && v >= 128) { neg = true; mag = 256 - v; }
    let s = mag.toString(base).toUpperCase();
    if (neg) s = "-" + s;
    return s.padStart(4, " ").slice(-4);
  }

  // bus: a tall card between the halves; LEDs in a row at the top, 8 vertical wires that light per bit
  const bus = {};
  function makeBus() {
    const col = $("bus-col");
    const head = el("div", "bus-head");
    bus.value = el("div", "bus-value");
    bus.driver = el("div", "bus-driver");
    head.append(el("div", "module-title", "Bus"), bus.value, bus.driver);
    col.append(head);
    bus.leds = ledRow(col, solid("red"), BIT_LABELS);
    const wires = el("div", "bus-wires");
    bus.wires = BIT_LABELS.map(() => {
      const w = el("div", "vwire");
      wires.append(w);
      return w;
    });
    col.append(wires);
  }

  // control word panel
  const cw = { groups: [] };
  function makeControlWord() {
    const box = $("eeproms");
    for (const g of R.EEPROMS) {
      const card = el("div", "eeprom");
      const head = el("div", "eeprom-head");
      head.append(el("span", "", `EEPROM ${g.rom}`), el("span", ""));
      card.append(head);
      const leds = ledRow(card, solid("blue"), g.bits);
      const labels = Array.from(card.querySelectorAll(".lbl"));
      labels.forEach((l, i) => { l.title = `${g.bits[i]}: ${R.SIGNAL_INFO[g.bits[i]]}`; });
      cw.groups.push({ g, leds, labels, addr: head.lastChild });
      box.append(card);
    }
  }

  // ------------------------------------------------------------------ microcode table
  const MC_ORDER = R.EEPROMS.flatMap((g) => g.bits);
  function renderMicrocode(force) {
    const cpu = state.cpu;
    const ir = cpu.ir;
    const editKey = JSON.stringify(state.edits[state.set.id] || {});
    const key = `${state.set.id}|${ir}|${editKey}`;
    const t = cpu.t;
    if (force || key !== state.mcKey) {
      state.mcKey = key;
      const table = $("mc-table");
      table.textContent = "";
      const thead = el("thead");
      const r1 = el("tr");
      r1.append(el("th", "grp", ""));
      for (const g of R.EEPROMS) {
        const th = el("th", "grp", `EEPROM ${g.rom}`);
        th.colSpan = 8;
        r1.append(th);
      }
      r1.append(el("th", "grp", "step"));
      const r2 = el("tr");
      r2.append(el("th", "", "T"));
      for (const n of MC_ORDER) {
        const th = el("th", "", n);
        th.title = R.SIGNAL_INFO[n];
        r2.append(th);
      }
      r2.append(el("th", "", ""));
      thead.append(r1, r2);
      table.append(thead);
      const tbody = el("tbody");
      const edits = state.edits[state.set.id] || {};
      let dead = false;
      state.mcRows = [];
      for (let s = 0; s < 8; s++) {
        const word = cpu.controlWord(ir, s);
        const tr = el("tr");
        if (dead) tr.classList.add("dead");
        tr.append(el("td", "t", `T${s}`));
        for (const n of MC_ORDER) {
          const td = el("td", "bit");
          if (R.has(word, n)) td.classList.add("on");
          const editedHere = edits[`${ir},${s}`] !== undefined &&
            ((edits[`${ir},${s}`] ^ originalWord(ir, s)) >>> R.IDX[n]) & 1;
          if (editedHere) td.classList.add("edited");
          td.title = `${n} at T${s}: ${R.SIGNAL_INFO[n]}`;
          td.addEventListener("click", () => toggleBit(ir, s, n));
          tr.append(td);
        }
        tr.append(el("td", "desc", R.signalNames(word).join(" ") || "-"));
        tbody.append(tr);
        state.mcRows.push(tr);
        if (R.has(word, "TR") || R.has(word, "HLT")) dead = true;
      }
      table.append(tbody);
      const shown = t < 2 ? `Fetch (shared by every instruction); IR still holds ${hex2(ir)} ${opName(ir)}` :
        `Microcode for ${hex2(ir)} ${opName(ir)}`;
      $("mc-title").textContent = shown;
    }
    state.mcRows.forEach((tr, s) => tr.classList.toggle("cur", s === t));
    if (t < 2) $("mc-title").textContent = `Fetch (shared by every instruction); IR still holds ${hex2(ir)} ${opName(ir)}`;
    else $("mc-title").textContent = `Microcode for ${hex2(ir)} ${opName(ir)}`;
  }

  function originalWord(ir, t) {
    const base = romsFor(state.set);
    const a = (ir << 3) | t;
    return (base.control[0][a] | (base.control[1][a] << 8) | (base.control[2][a] << 16) | (base.control[3][a] << 24)) >>> 0;
  }

  function toggleBit(ir, t, name) {
    const cpu = state.cpu;
    const word = (cpu.controlWord(ir, t) ^ ((1 << R.IDX[name]) >>> 0)) >>> 0;
    cpu.setControlWord(ir, t, word);
    const edits = state.edits[state.set.id] || (state.edits[state.set.id] = {});
    const key = `${ir},${t}`;
    if (word === originalWord(ir, t)) delete edits[key];
    else edits[key] = word;
    state.mcKey = null;
    if (!$("export-box").hidden) showExport();
    render();
  }

  function pythonLine(ir, t, word) {
    const names = R.SIGNALS.filter((n) => R.has(word, n));
    return `\tinstructions[0x${ir.toString(16).padStart(2, "0")}][${t}] = ${names.length ? names.join(" + ") : "0"}`;
  }
  function showExport() {
    const edits = state.edits[state.set.id] || {};
    const keys = Object.keys(edits).sort((p, q) => {
      const [a1, b1] = p.split(",").map(Number);
      const [a2, b2] = q.split(",").map(Number);
      return a1 - a2 || b1 - b2;
    });
    const lines = keys.map((k) => {
      const [ir, t] = k.split(",").map(Number);
      return `${pythonLine(ir, t, edits[k])}    # ${opName(ir)}, was ${R.signalNames(originalWord(ir, t)).join(" + ") || "0"}`;
    });
    $("export-text").value = lines.length ? lines.join("\n") : "# no edits to the " + state.set.name + " ROMs";
    $("export-box").hidden = false;
  }

  // ------------------------------------------------------------------ program loading
  function titleOf(src) {
    const m = src.match(/@title\s*:\s*(.*)/);
    return m ? m[1].trim() : "Untitled";
  }

  function loadSource(source, opts) {
    const asm = R.assemble(source, { call: state.set.call });
    const errBox = $("asm-errors");
    errBox.textContent = "";
    if (asm.errors.length) {
      for (const e of asm.errors.slice(0, 12)) errBox.append(el("div", "", `line ${e.line + 1}: ${e.text}`));
      return false;
    }
    state.source = source;
    state.asm = asm;
    state.expect = R.parseExpect(asm.meta.expect);
    state.halts = (asm.meta.halts || "").toLowerCase() === "yes";
    if (!opts || !opts.keepBreakpoints) state.breakpoints = new Set();
    if (asm.meta.display && /^[us](dec|hex|oct)$/.test(asm.meta.display)) state.displayMode = asm.meta.display;
    mods.out.modeSelect.value = state.displayMode;
    $("listing-title").textContent = titleOf(source);
    buildCpu();
    renderListing();
    return true;
  }

  function buildCpu() {
    pause();
    const cpu = new R.CPU(romsFor(state.set), { carryFlag: $("carry-select").value });
    const edits = state.edits[state.set.id] || {};
    for (const k of Object.keys(edits)) {
      const [ir, t] = k.split(",").map(Number);
      cpu.setControlWord(ir, t, edits[k]);
    }
    cpu.loadProgram(state.asm.memory);
    state.cpu = cpu;
    resetTracking();
  }

  function resetTracking() {
    state.written = new Set();
    state.tapeCount = 0;
    state.warnCount = 0;
    state.msg = "";
    state.mcKey = null;
    state.memCache.fill(-1);
    $("tape").textContent = "";
    $("warnings").textContent = "";
    render();
  }

  // ------------------------------------------------------------------ listing
  function renderListing() {
    const box = $("listing");
    box.textContent = "";
    const asm = state.asm;
    const byLine = new Map();
    for (let a = 0; a < 256; a++) {
      const ln = asm.lineOf[a];
      if (ln < 0) continue;
      if (!byLine.has(ln)) byLine.set(ln, []);
      byLine.get(ln).push(a);
    }
    state.lineEls = asm.lines.map((text, i) => {
      const row = el("div", "ln");
      const num = el("span", "num", String(i + 1));
      num.title = "Toggle breakpoint";
      num.addEventListener("click", () => {
        if (state.breakpoints.has(i)) state.breakpoints.delete(i);
        else state.breakpoints.add(i);
        row.classList.toggle("bp", state.breakpoints.has(i));
      });
      const addrs = byLine.get(i) || [];
      const bytes = el("span", "bytes", addrs.map((a) => asm.memory[a].toString(16).padStart(2, "0")).join(" "));
      if (addrs.length) bytes.title = `at ${hex2(addrs[0])}`;
      const src = el("span", "src");
      const m = text.match(/^(.*?)((?:\/\/|;|#).*)?$/);
      src.append(document.createTextNode(m[1]));
      if (m[2]) src.append(el("span", "c", m[2]));
      row.append(num, bytes, src);
      if (state.breakpoints.has(i)) row.classList.add("bp");
      box.append(row);
      return row;
    });
    state.hlLines = [];
  }

  function highlightListing(v) {
    for (const [ln, cls] of state.hlLines) if (state.lineEls[ln]) state.lineEls[ln].classList.remove(cls);
    state.hlLines = [];
    const cpu = state.cpu;
    const asm = state.asm;
    const addr = cpu.t === 0 && !cpu.halted ? cpu.pc : cpu.instrAddr;
    const mark = (ln, cls) => {
      if (ln >= 0 && state.lineEls[ln]) {
        state.lineEls[ln].classList.add(cls);
        state.hlLines.push([ln, cls]);
      }
    };
    const cur = asm.lineOf[addr];
    mark(cur, "cur");
    for (let a = addr + 1; a <= addr + 3 && a < 256; a++) {
      if (asm.opStart[a] === addr && asm.kindOf[a] === "arg" && asm.lineOf[a] !== cur) mark(asm.lineOf[a], "arg");
    }
    if (v.drivers.some((d) => d[0] === "RAM") || R.has(v.cw, "RI")) mark(asm.lineOf[cpu.mar], "read");
    const row = state.lineEls[cur];
    if (row) {
      const box = $("listing");
      const r = row.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - b.height / 3;
    }
  }

  // ------------------------------------------------------------------ memory grid
  function makeMemory() {
    const box = $("memory");
    box.append(el("div", "h", ""));
    for (let c = 0; c < 16; c++) box.append(el("div", "h", c.toString(16).toUpperCase()));
    for (let r = 0; r < 16; r++) {
      box.append(el("div", "h", r.toString(16).toUpperCase() + "0"));
      for (let c = 0; c < 16; c++) {
        const cell = el("div", "");
        cell.title = hex2(r * 16 + c);
        box.append(cell);
        state.memCells.push(cell);
      }
    }
  }
  function renderMemory() {
    const cpu = state.cpu;
    for (let a = 0; a < 256; a++) {
      const v = cpu.ram[a];
      const cell = state.memCells[a];
      if (state.memCache[a] !== v) {
        cell.textContent = v.toString(16).padStart(2, "0");
        state.memCache[a] = v;
      }
      const cls = [];
      if (v === 0) cls.push("z");
      if (a === cpu.pc) cls.push("pc");
      if (a === cpu.mar) cls.push("mar");
      if (a === cpu.sp) cls.push("sp");
      if (state.written.has(a)) cls.push("wr");
      const c = cls.join(" ");
      if (cell.className !== c) cell.className = c;
    }
  }

  // ------------------------------------------------------------------ render
  function badge(m, kind, text) {
    const b = el("span", "badge " + kind, text);
    m.badges.append(b);
  }

  function describe(v) {
    const parts = [];
    const cw = v.cw;
    if (R.has(cw, "HLT")) return "HLT: the clock stops";
    const dst = [];
    if (R.has(cw, "AI")) dst.push("A");
    if (R.has(cw, "BI")) dst.push("B");
    if (R.has(cw, "II")) dst.push("IR");
    if (R.has(cw, "MI")) dst.push("MAR");
    if (R.has(cw, "SPI")) dst.push("SP");
    if (R.has(cw, "OI")) dst.push("OUT");
    if (R.has(cw, "RI")) dst.push("RAM[MAR]");
    if (v.load) dst.push("PC");
    const src = v.drivers.map((d) => (d[0] === "ALU" ? `ALU(${v.alu.name})` : d[0])).join(" + ");
    if (src || dst.length) parts.push(`${src || "nothing"} ${hex2(v.bus)} -> ${dst.join(", ") || "nobody"}`);
    if (R.has(cw, "CE") && !v.load) parts.push("PC + 1");
    const jumpBits = ["J", "JZ", "JC", "JLZ"].filter((n) => R.has(cw, n));
    if (jumpBits.length && !v.load) parts.push("jump not taken");
    if (R.has(cw, "FI")) parts.push(`flags <- S${v.alu.sign} C${v.alu.carry} Z${v.alu.zero}`);
    if (R.has(cw, "TR")) parts.push("T-state reset");
    return parts.join(" · ") || "idle step";
  }

  function render() {
    const cpu = state.cpu;
    if (!cpu) return;
    const v = cpu.peek();
    const drivers = new Set(v.drivers.map((d) => d[0]));
    const driverOf = { sp: "SP", ram: "RAM", ir: "IR", pc: "PC", a: "A", alu: "ALU", b: "B" };

    for (const m of Object.values(mods)) {
      const s = m.spec;
      m.badges.textContent = "";
      let drive = false;
      let latch = false;
      if (driverOf[s.id] && drivers.has(driverOf[s.id])) { drive = true; badge(m, "drive", "-> bus"); }
      for (const n of s.ins || []) if (R.has(v.cw, n)) { latch = true; badge(m, "latch", "<- bus"); }
      if (s.id === "pc") {
        if (v.load) { latch = true; badge(m, "latch", "<- bus (jump)"); } else if (R.has(v.cw, "CE")) badge(m, "latch", "+1");
      }
      m.box.classList.toggle("drive", drive && !cpu.halted);
      m.box.classList.toggle("latch", latch && !cpu.halted);
      if (m.leds) {
        const val = s.get(cpu, v);
        setLeds(m.leds, val);
        m.value.innerHTML = `<b>${hex2(val)}</b> ${val}`;
      }
    }

    // clock and T-state counter
    const ck = mods.clock;
    ck.clk.classList.toggle("on", state.running && !cpu.halted);
    ck.hlt.classList.toggle("on", cpu.halted);
    ck.value.innerHTML = cpu.halted ? "<b>halted</b>" : state.running ? `<b>running</b> ${$("speed-label").textContent}` : "<b>stopped</b>";
    ck.note.textContent = `cycle ${cpu.cycle} · instruction ${cpu.instrCount}`;
    const ts = mods.tstate;
    ts.tleds.forEach((l, i) => l.classList.toggle("on", i === cpu.t));
    ts.value.innerHTML = `<b>T${cpu.t}</b>`;
    ts.note.textContent = `ROM address ${hexW((cpu.ir << 3) | cpu.t, 3)}`;
    // registers' notes
    mods.sp.note.textContent = cpu.sp ? `points at ${hex2(cpu.sp)} = ${hex2(cpu.ram[cpu.sp])}` : "";
    mods.ram.note.textContent = `RAM[${hex2(cpu.mar)}]`;
    mods.ir.note.textContent = `${opName(cpu.ir)}${cpu.t < 2 ? " (previous; fetch in progress)" : ""}`;
    mods.pc.note.textContent = "jump LED lit = no jump";
    mods.pc.jump.classList.toggle("on", !v.load);
    const a = v.alu;
    mods.alu.note.textContent = `${a.name} · S=${a.s.toString(2).padStart(4, "0")} M=${a.m} Cn=${a.cnPin} L=${a.l.toString(2).padStart(3, "0")} · carry ${a.carry}`;
    mods.a.note.textContent = cpu.a >= 128 ? `signed ${cpu.a - 256}` : "";
    mods.b.note.textContent = cpu.b >= 128 ? `signed ${cpu.b - 256}` : "";
    // flags: the LEDs sit after the INV gates, as on the board
    const f = v.shownFlags;
    setLeds(mods.flags.fleds, (f.s << 2) | (f.c << 1) | f.z);
    mods.flags.value.innerHTML = `stored <b>S${cpu.flags.s} C${cpu.flags.c} Z${cpu.flags.z}</b>`;
    mods.flags.note.textContent = R.has(v.cw, "INV") ? "INV is on: the LEDs show the inverted flags" : "";
    // output
    const text = formatDisplay(cpu.out, state.displayMode);
    mods.out.digits.forEach((segs, i) => {
      const on = GLYPH[text[i]] || "";
      for (const [k, p] of Object.entries(segs)) p.setAttribute("class", on.includes(k) ? "seg on" : "seg");
    });
    mods.out.value.innerHTML = `<b>${hex2(cpu.out)}</b> ${cpu.out}`;
    mods.out.note.textContent = `${cpu.outputs.length} outputs`;

    // bus
    setLeds(bus.leds, v.bus);
    bus.wires.forEach((w, i) => w.classList.toggle("on", ((v.bus >> (7 - i)) & 1) === 1));
    bus.value.textContent = `${hex2(v.bus)} ${v.bus}`;
    bus.driver.textContent = v.drivers.length === 0 ? "nothing driving" :
      v.drivers.length > 1 ? `CONFLICT: ${v.drivers.map((d) => d[0]).join(" + ")}` : `driven by ${v.drivers[0][0]}`;
    bus.driver.classList.toggle("conflict", v.drivers.length > 1);

    // control word
    const addr = (cpu.ir << 3) | cpu.t;
    $("cw-addr").textContent = `address ${hexW(addr, 3)} = IR ${hex2(cpu.ir)} << 3 | T${cpu.t} · word ${hexW(v.cw, 8)}`;
    cw.groups.forEach((grp) => {
      const byte = (v.cw >>> (8 * (grp.g.rom - 1))) & 0xff;
      setLeds(grp.leds, byte);
      grp.labels.forEach((l, i) => l.classList.toggle("on", ((byte >> (7 - i)) & 1) === 1));
      grp.addr.textContent = hex2(byte);
    });

    renderMicrocode(false);
    highlightListing(v);
    renderMemory();
    renderTape();
    renderWarnings();

    const instrAddr = cpu.t === 0 && !cpu.halted ? cpu.pc : cpu.instrAddr;
    const op = cpu.t < 2 && !cpu.halted ? cpu.ram[instrAddr] : cpu.ir;
    $("status-step").textContent = `${cpu.halted ? "HALTED · " : ""}T${cpu.t} of ${opName(op)} (${hex2(op)}) at ${hex2(instrAddr)}`;
    $("status-desc").textContent = describe(v);
    $("status-msg").textContent = state.msg;
    const btn = $("btn-run");
    btn.textContent = state.running ? "Pause" : "Run";
    btn.classList.toggle("running", state.running);
  }

  function renderTape() {
    const cpu = state.cpu;
    const tape = $("tape");
    const outs = cpu.outputs;
    const exp = state.expect;
    if (state.tapeCount > outs.length) { tape.textContent = ""; state.tapeCount = 0; }
    for (let i = state.tapeCount; i < outs.length; i++) {
      const v = outs[i].value;
      const span = el("span", "", formatDisplay(v, state.displayMode).trim());
      span.title = `#${i + 1}: ${hex2(v)} at cycle ${outs[i].cycle}`;
      if (exp && i < exp.length) span.className = exp[i] === v ? "ok" : "bad";
      tape.append(span);
    }
    state.tapeCount = outs.length;
    while (tape.childElementCount > 300) tape.firstChild.remove();
    if (outs.length) tape.scrollTop = tape.scrollHeight;
    // summary
    let sum = "no expected list";
    if (exp) {
      let bad = -1;
      const n = Math.min(outs.length, exp.length);
      for (let i = 0; i < n; i++) if (outs[i].value !== exp[i]) { bad = i; break; }
      if (bad >= 0) sum = `differs at #${bad + 1}: got ${outs[bad].value}, expected ${exp[bad]}`;
      else if (outs.length >= exp.length) sum = `all ${exp.length} expected outputs match`;
      else sum = `${outs.length} of ${exp.length} expected outputs, all matching`;
    }
    $("expect-summary").textContent = sum;
  }

  function renderWarnings() {
    const cpu = state.cpu;
    const list = $("warnings");
    if (state.warnCount > cpu.warnings.length) { list.textContent = ""; state.warnCount = 0; }
    for (let i = state.warnCount; i < cpu.warnings.length && i < 200; i++) {
      const w = cpu.warnings[i];
      list.append(el("li", "", `cycle ${w.cycle}, ${opName(w.ir)} T${w.t} at ${hex2(w.instrAddr)}: ${w.text}`));
    }
    state.warnCount = Math.min(cpu.warnings.length, 200);
    $("warn-count").textContent = cpu.warnings.length ? `${cpu.warnings.length}` : "none";
  }

  // ------------------------------------------------------------------ running
  // One clock pulse, with the pause checks. Returns false when the run should stop.
  function pulse(checkBreak) {
    const cpu = state.cpu;
    if (cpu.halted) { state.msg = haltMessage(); return false; }
    if (checkBreak && cpu.t === 0 && state.breakpoints.has(state.asm.lineOf[cpu.pc])) {
      state.msg = `Breakpoint at line ${state.asm.lineOf[cpu.pc] + 1}`;
      return false;
    }
    const mar = cpu.mar;
    const info = cpu.step();
    if (!info) return false;
    if (R.has(info.cw, "RI") && !info.halt) state.written.add(mar);
    if (info.halt) { state.msg = haltMessage(); return false; }
    if (info.output !== undefined && state.expect && $("opt-mismatch").checked) {
      const i = cpu.outputs.length - 1;
      if (i < state.expect.length && state.expect[i] !== info.output) {
        state.msg = `Output #${i + 1} is ${info.output}; expected ${state.expect[i]}`;
        return false;
      }
    }
    if (info.warnings.length && $("opt-warn").checked) {
      state.msg = `Warning: ${info.warnings[0].text}`;
      return false;
    }
    return true;
  }

  function haltMessage() {
    const cpu = state.cpu;
    if (!state.expect) return "Halted";
    const outs = cpu.outputs.map((o) => o.value);
    const ok = outs.length === state.expect.length && outs.every((x, i) => x === state.expect[i]);
    return ok ? `Halted. All ${outs.length} outputs match.` : `Halted after ${outs.length} outputs (expected ${state.expect.length}).`;
  }

  function frame(ts) {
    if (!state.running) return;
    const dt = Math.min(0.1, (ts - state.lastTs) / 1000);
    state.lastTs = ts;
    const max = state.speed === Infinity;
    state.budget += max ? 1e9 : state.speed * dt;
    let n = Math.floor(state.budget);
    state.budget -= n;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      const check = !state.resumeStep;
      state.resumeStep = false;
      if (!pulse(check)) { pause(); break; }
      if ((i & 4095) === 4095 && performance.now() - t0 > 12) break;
    }
    if (max) state.budget = 0;
    render();
    if (state.running) requestAnimationFrame(frame);
  }

  function run() {
    if (state.running || state.cpu.halted) return;
    state.running = true;
    state.msg = "";
    state.resumeStep = true; // don't stop on the breakpoint we're sitting on
    state.budget = 0;
    state.lastTs = performance.now();
    render();
    requestAnimationFrame(frame);
  }
  function pause() {
    state.running = false;
  }

  function stepClock() {
    pause();
    state.msg = "";
    pulse(false);
    render();
  }
  function stepInstruction() {
    pause();
    state.msg = "";
    const cpu = state.cpu;
    let n = 0;
    do {
      if (!pulse(false)) break;
      n++;
    } while (!cpu.halted && cpu.t !== 0 && n < 64);
    render();
  }

  // speed slider: 0..60 -> 1 Hz .. 1 MHz (log), 61 -> max
  function setSpeedFromSlider() {
    const v = Number($("speed").value);
    state.speed = v >= 61 ? Infinity : Math.round(Math.pow(10, v / 10));
    const s = state.speed;
    $("speed-label").textContent = s === Infinity ? "max" : s >= 1e6 ? `${s / 1e6} MHz` :
      s >= 1000 ? `${(s / 1000).toFixed(s >= 10000 ? 0 : 1)} kHz` : `${s} Hz`;
  }

  // ------------------------------------------------------------------ setup
  function init() {
    makeColumn(LEFT, $("col-left"));
    makeColumn(RIGHT, $("col-right"));
    makeBus();
    makeControlWord();
    makeMemory();

    const psel = $("program-select");
    for (const p of D.programs) {
      const o = el("option", "", titleOf(p.source));
      o.value = p.id;
      psel.append(o);
    }
    psel.addEventListener("change", () => {
      const p = D.programs.find((q) => q.id === psel.value);
      if (!p) return;
      state.programId = p.id;
      state.fileName = p.file;
      exitEditor();
      loadSource(p.source);
    });

    const rsel = $("romset-select");
    for (const s of D.romSets) {
      const o = el("option", "", s.name);
      o.value = s.id;
      o.title = s.notes;
      rsel.append(o);
    }
    rsel.addEventListener("change", () => {
      state.set = D.romSets.find((s) => s.id === rsel.value);
      rsel.title = state.set.notes;
      $("export-box").hidden = true;
      loadSource(state.source, { keepBreakpoints: true });
    });
    rsel.title = state.set.notes;

    $("btn-reset").addEventListener("click", () => { pause(); state.cpu.reset(); resetTracking(); });
    $("btn-reload").addEventListener("click", () => { loadSource(state.source, { keepBreakpoints: true }); });
    $("btn-step").addEventListener("click", stepClock);
    $("btn-instr").addEventListener("click", stepInstruction);
    $("btn-run").addEventListener("click", () => { if (state.running) { pause(); render(); } else run(); });
    $("speed").addEventListener("input", setSpeedFromSlider);
    setSpeedFromSlider();

    $("btn-export").addEventListener("click", showExport);
    $("btn-revert").addEventListener("click", () => {
      delete state.edits[state.set.id];
      $("export-box").hidden = true;
      loadSource(state.source, { keepBreakpoints: true });
    });
    $("carry-select").addEventListener("change", () => {
      state.cpu.hw.carryFlag = $("carry-select").value;
      render();
    });

    // editor
    $("btn-edit").addEventListener("click", () => {
      $("editor-text").value = state.source;
      $("listing").hidden = true;
      $("editor").hidden = false;
      $("editor-text").focus();
    });
    $("btn-cancel-edit").addEventListener("click", () => { exitEditor(); $("asm-errors").textContent = ""; });
    $("btn-assemble").addEventListener("click", () => {
      if (loadSource($("editor-text").value, { keepBreakpoints: false })) {
        markCustom();
        exitEditor();
      }
    });
    $("btn-download").addEventListener("click", () => {
      const blob = new Blob([state.source], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = state.fileName || "program.rmx";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    $("file-open").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        state.fileName = file.name;
        exitEditor();
        if (loadSource(String(reader.result))) markCustom();
      };
      reader.readAsText(file);
      e.target.value = "";
    });

    // theme
    const setTheme = (t) => {
      document.documentElement.dataset.theme = t;
      $("btn-theme").textContent = t === "night" ? "Light" : "Night";
      try { localStorage.setItem("rmx-theme", t); } catch (err) { /* private mode */ }
    };
    let saved = "light";
    try { saved = localStorage.getItem("rmx-theme") || "light"; } catch (err) { /* ignore */ }
    setTheme(saved);
    $("btn-theme").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "night" ? "light" : "night"));

    // keys
    document.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "input" || tag === "select" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === " ") { e.preventDefault(); stepClock(); }
      else if (e.key === "n" || e.key === "N") stepInstruction();
      else if (e.key === "r" || e.key === "R") { if (state.running) { pause(); render(); } else run(); }
      else if (e.key === "Backspace") { e.preventDefault(); pause(); state.cpu.reset(); resetTracking(); }
    });

    $("built").textContent = `Build ${D.built}.`;

    // Optional link state: #program=collatz&microcode=h01&cycles=500&display=shex
    const params = new URLSearchParams(location.hash.slice(1));
    const want = D.programs.find((p) => p.id === params.get("program"));
    if (want) {
      state.programId = want.id;
      state.source = want.source;
      state.fileName = want.file;
      psel.value = want.id;
    }
    const wantSet = D.romSets.find((s) => s.id === params.get("microcode"));
    if (wantSet) {
      state.set = wantSet;
      rsel.value = wantSet.id;
      rsel.title = wantSet.notes;
    }
    loadSource(state.source);
    if (/^[us](dec|hex|oct)$/.test(params.get("display") || "")) {
      state.displayMode = params.get("display");
      mods.out.modeSelect.value = state.displayMode;
    }
    const cycles = Math.min(5e6, Number(params.get("cycles")) || 0);
    while (state.cpu.cycle < cycles && !state.cpu.halted) {
      const mar = state.cpu.mar;
      const info = state.cpu.step();
      if (info && R.has(info.cw, "RI") && !info.halt) state.written.add(mar);
    }
    render();
  }

  function exitEditor() {
    $("editor").hidden = true;
    $("listing").hidden = false;
  }
  function markCustom() {
    const psel = $("program-select");
    let o = psel.querySelector('option[value="custom"]');
    if (!o) {
      o = el("option", "", "");
      o.value = "custom";
      psel.append(o);
    }
    o.textContent = `Your program: ${titleOf(state.source)}`;
    psel.value = "custom";
    state.programId = "custom";
  }

  init();
})();

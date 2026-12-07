/* dashboard.js: front panel for the 8-bit computer emulators.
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

  if (!R || !D || !D.machines) {
    document.body.textContent = "rmx_core.js or rmx_data.js is missing or out of date. Run emulator/build_web.py.";
    return;
  }

  // ------------------------------------------------------------------ state
  const state = {
    variant: D.machines[0],
    def: R.MACHINES[D.machines[0].family],
    opName: null,
    programId: null,
    source: "",
    fileName: "",
    asm: null,
    cpu: null,
    running: false,
    pulses: 0,
    speed: 10,
    budget: 0,
    lastTs: 0,
    resumeStep: false,
    breakpoints: new Set(),
    edits: {},             // variant id -> { romAddress: control word }
    displayMode: "udec",
    expect: null,
    halts: false,
    written: new Set(),
    tapeCount: 0,
    warnCount: 0,
    mcKey: null,
    mcRows: [],
    hlLines: [],
    lineEls: [],
    memCells: [],
    memCache: [],
    msg: "",
  };
  const romCache = {};
  function romsFor(variant) {
    if (!romCache[variant.id]) romCache[variant.id] = R.loadVariant(variant).roms;
    return romCache[variant.id];
  }
  const programsFor = (variant) => D.programs.filter((p) => p.machines.includes(variant.id));

  function setVariant(variant) {
    state.variant = variant;
    state.def = R.MACHINES[variant.family];
    const names = R.opNames(state.def.isa);
    state.opName = (op) => names[op & 0xff] || (state.def.family === "eater" ? "NOP" : "NOP (unused)");
  }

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
  const bitLabels = (n) => Array.from({ length: n }, (_, i) => String(n - 1 - i));
  const solid = (c, n = 8) => new Array(n).fill(c);

  // ------------------------------------------------------------------ board
  // Laid out like the board: the bus runs down the middle; an inner array is a row split in two,
  // with the card that connects to the bus on the bus side.
  function boardSpec(def) {
    const ab = def.addrBits;
    const left = [{ id: "clock", title: "Clock", kind: "clock" }];
    if (def.hasSP) left.push({ id: "sp", title: "Stack pointer (C register)", colors: solid("blue"), get: (c) => c.sp, out: "SP", ins: ["SPI"], bused: true });
    left.push(
      { id: "mar", title: "Memory address register", colors: solid("yellow", ab), get: (c) => c.mar, ins: ["MI"], bused: true },
      { id: "ram", title: "RAM at the address", colors: solid("red"), get: (c) => c.ram[c.mar], out: "RAM", ins: ["RI"], bused: true },
      [
        { id: "tstate", title: "T-state counter", kind: "tstate" },
        { id: "ir", title: "Instruction register", colors: ["blue", "blue", "blue", "blue", "yellow", "yellow", "yellow", "yellow"], get: (c) => c.ir, out: "IR", ins: ["II"], bused: true },
      ],
    );
    const right = [
      [
        { id: "pc", title: "Program counter", colors: solid("green", ab), get: (c) => c.pc, out: "PC", ins: [], kind: "pc", bused: true },
        { id: "flags", title: def.hasFlags ? "Flags" : "Flags (none)", kind: "flags", ins: ["FI"] },
      ],
      { id: "a", title: "A register", colors: solid("red"), get: (c) => c.a, out: "A", ins: ["AI"], bused: true },
      { id: "alu", title: def.aluTitle, colors: solid("red"), get: (c, v) => v.alu.value, out: "ALU", out2: "LOGIC", ins: [], kind: "alu", bused: true },
      { id: "b", title: "B register", colors: solid("red"), get: (c) => c.b, out: "B", ins: ["BI"], bused: true },
      { id: "out", title: "Output register and display", kind: "out", ins: ["OI"], bused: true },
    ];
    return { left, right };
  }
  let mods = {};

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

  function makeModule(spec, parent) {
    const box = el("div", spec.bused ? "module bused" : "module");
    const head = el("div", "module-head");
    const value = el("span", "module-value");
    head.append(el("span", "module-title", spec.title), value);
    box.append(head);
    const m = { spec, box, value };
    if (spec.kind === "clock") {
      [m.clk, m.hlt] = ledRow(box, ["blue", "red"], ["CLK", "HLT"]);
    } else if (spec.kind === "tstate") {
      const n = state.def.tReset === "at5" ? 5 : 8;
      m.tleds = ledRow(box, solid("green", n), Array.from({ length: n }, (_, i) => `T${i}`));
    } else if (spec.kind === "flags") {
      if (state.def.hasFlags) m.fleds = ledRow(box, ["green", "green", "green"], ["S", "C", "Z"]);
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
      sel.value = state.displayMode;
      sel.addEventListener("change", () => { state.displayMode = sel.value; render(); });
      m.modeSelect = sel;
      box.append(sel);
    } else {
      const leds = ledRow(box, spec.colors, bitLabels(spec.colors.length));
      if (spec.kind === "pc") {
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
    col.textContent = "";
    const head = el("div", "bus-head");
    bus.value = el("div", "bus-value");
    bus.driver = el("div", "bus-driver");
    head.append(el("div", "module-title", "Bus"), bus.value, bus.driver);
    col.append(head);
    bus.leds = ledRow(col, solid("red"), bitLabels(8));
    const wires = el("div", "bus-wires");
    bus.wires = bitLabels(8).map(() => {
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
    box.textContent = "";
    cw.groups = [];
    for (const g of state.def.groups) {
      const card = el("div", "eeprom");
      const head = el("div", "eeprom-head");
      head.append(el("span", "", g.label), el("span", ""));
      card.append(head);
      const names = g.bits.map((b) => state.def.signals[b] || "-");
      const leds = ledRow(card, solid("blue", g.bits.length), names);
      const labels = Array.from(card.querySelectorAll(".lbl"));
      labels.forEach((l, i) => {
        const n = state.def.signals[g.bits[i]];
        l.title = n ? `${n} (bit ${g.bits[i]}): ${R.SIGNAL_INFO[n] || ""}` : `bit ${g.bits[i]}: not used`;
        if (!n) l.classList.add("unused");
      });
      cw.groups.push({ g, leds, labels, addr: head.lastChild });
      box.append(card);
    }
  }

  function buildBoard() {
    mods = {};
    $("col-left").textContent = "";
    $("col-right").textContent = "";
    const spec = boardSpec(state.def);
    makeColumn(spec.left, $("col-left"));
    makeColumn(spec.right, $("col-right"));
    makeBus();
    makeControlWord();
    makeMemory();
    $("hw-options").hidden = state.def.unit !== "181";
    $("export-file").textContent = state.def.generator;
    $("export-box").hidden = true;
    state.mcKey = null;
  }

  // ------------------------------------------------------------------ microcode table
  function usedBits() {
    return state.def.groups.map((g) => ({ g, bits: g.bits.filter((b) => state.def.signals[b]) }));
  }
  function originalWord(ir, t) {
    return romsFor(state.variant).words[state.def.romAddr(ir, t)] >>> 0;
  }
  function renderMicrocode() {
    const cpu = state.cpu;
    const ir = cpu.ir;
    const t = cpu.t;
    const editKey = JSON.stringify(state.edits[state.variant.id] || {});
    const key = `${state.variant.id}|${state.def.romAddr(ir, 0)}|${editKey}`;
    if (key !== state.mcKey) {
      state.mcKey = key;
      const table = $("mc-table");
      table.textContent = "";
      const groups = usedBits();
      const thead = el("thead");
      const r1 = el("tr");
      r1.append(el("th", "grp", ""));
      for (const { g, bits } of groups) {
        const th = el("th", "grp", g.label);
        th.colSpan = bits.length;
        r1.append(th);
      }
      r1.append(el("th", "grp", "step"));
      const r2 = el("tr");
      r2.append(el("th", "", "T"));
      for (const { bits } of groups) {
        for (const b of bits) {
          const n = state.def.signals[b];
          const th = el("th", "", n);
          th.title = `${n} (bit ${b}): ${R.SIGNAL_INFO[n] || ""}`;
          r2.append(th);
        }
      }
      r2.append(el("th", "", ""));
      thead.append(r1, r2);
      table.append(thead);
      const tbody = el("tbody");
      let dead = false;
      state.mcRows = [];
      for (let s = 0; s < 8; s++) {
        const word = cpu.controlWord(ir, s);
        const orig = originalWord(ir, s);
        const tr = el("tr");
        if (dead || (state.def.tReset === "at5" && s >= 5)) tr.classList.add("dead");
        tr.append(el("td", "t", `T${s}`));
        for (const { bits } of groups) {
          for (const b of bits) {
            const n = state.def.signals[b];
            const td = el("td", "bit");
            if ((word >>> b) & 1) td.classList.add("on");
            if (((word ^ orig) >>> b) & 1) td.classList.add("edited");
            td.title = `${n} at T${s}: ${R.SIGNAL_INFO[n] || ""}`;
            td.addEventListener("click", () => toggleBit(ir, s, b));
            tr.append(td);
          }
        }
        tr.append(el("td", "desc", cpu.names(word).join(" ") || "-"));
        tbody.append(tr);
        state.mcRows.push(tr);
        if (cpu.has(word, "TR") || cpu.has(word, "HLT")) dead = true;
      }
      table.append(tbody);
    }
    state.mcRows.forEach((tr, s) => tr.classList.toggle("cur", s === t));
    const op = state.def.family === "eater" ? hexW(ir >> 4, 1) : hex2(ir);
    $("mc-title").textContent = t < 2 ?
      `Fetch (shared by every instruction); IR still holds ${hex2(ir)} ${state.opName(ir)}` :
      `Microcode for ${op} ${state.opName(ir)}`;
  }

  function toggleBit(ir, t, bit) {
    const cpu = state.cpu;
    const word = (cpu.controlWord(ir, t) ^ ((1 << bit) >>> 0)) >>> 0;
    cpu.setControlWord(ir, t, word);
    const edits = state.edits[state.variant.id] || (state.edits[state.variant.id] = {});
    const addr = state.def.romAddr(ir, t);
    if (word === originalWord(ir, t)) delete edits[addr];
    else edits[addr] = word;
    state.mcKey = null;
    if (!$("export-box").hidden) showExport();
    render();
  }

  function pythonNames(word) {
    const names = [];
    state.def.signals.forEach((n, b) => { if (n && ((word >>> b) & 1)) names.push(n); });
    return names.length ? names.join(" + ") : "0";
  }
  function showExport() {
    const edits = state.edits[state.variant.id] || {};
    const base = romsFor(state.variant).words;
    const lines = Object.keys(edits).map(Number).sort((a, b) => a - b).map((addr) => {
      const op = addr >> 3;
      const t = addr & 7;
      const ir = state.def.family === "eater" ? op << 4 : op;
      const idx = state.def.family === "eater" ? `0x${op.toString(16)}` : `0x${op.toString(16).padStart(2, "0")}`;
      return `\tinstructions[${idx}][${t}] = ${pythonNames(edits[addr])}    # ${state.opName(ir)}, was ${pythonNames(base[addr])}`;
    });
    $("export-text").value = lines.length ? lines.join("\n") : `# no edits to the ${state.variant.name} ROM`;
    $("export-box").hidden = false;
  }

  // ------------------------------------------------------------------ program loading
  function titleOf(src) {
    const m = src.match(/@title\s*:\s*(.*)/);
    return m ? m[1].trim() : "Untitled";
  }
  function isaOf(src) {
    const m = src.match(/@isa\s*:\s*(\w+)/);
    return m ? m[1] : state.def.isa;
  }

  function loadSource(source, opts) {
    const asm = R.assemble(source, { isa: isaOf(source), call: state.variant.call, memSize: state.def.ramSize });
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
    const cpu = new R.CPU(state.def, romsFor(state.variant), { carryFlag: $("carry-select").value });
    const edits = state.edits[state.variant.id] || {};
    for (const addr of Object.keys(edits)) cpu.words[Number(addr)] = edits[addr];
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
    state.memCache = new Array(state.def.ramSize).fill(-1);
    $("tape").textContent = "";
    $("warnings").textContent = "";
    render();
  }

  function fillProgramSelect() {
    const psel = $("program-select");
    psel.textContent = "";
    for (const p of programsFor(state.variant)) {
      const broken = p.broken.includes(state.variant.id) ? " (fails on this machine)" : "";
      const o = el("option", "", titleOf(p.source) + broken);
      o.value = p.id;
      psel.append(o);
    }
  }

  function selectProgram(p) {
    state.programId = p.id;
    state.fileName = p.file;
    $("program-select").value = p.id;
    exitEditor();
    loadSource(p.source);
  }

  function switchMachine(variant, keepProgram) {
    setVariant(variant);
    $("romset-select").value = variant.id;
    $("romset-select").title = variant.notes;
    $("romset-select").classList.toggle("buggy", !!variant.buggy);
    buildBoard();
    fillProgramSelect();
    const list = programsFor(variant);
    const same = keepProgram && list.find((p) => p.id === state.programId);
    if (same) selectProgram(same);
    else if (keepProgram && state.programId === "custom" && isaOf(state.source) === variant.isa) {
      loadSource(state.source, { keepBreakpoints: true });
      markCustom();
    } else selectProgram(list[0]);
  }

  // ------------------------------------------------------------------ listing
  function renderListing() {
    const box = $("listing");
    box.textContent = "";
    const asm = state.asm;
    const byLine = new Map();
    for (let a = 0; a < asm.lineOf.length; a++) {
      const ln = asm.lineOf[a];
      if (ln < 0) continue;
      if (!byLine.has(ln)) byLine.set(ln, []);
      byLine.get(ln).push(a);
    }
    // Bytes column as wide as the longest line (H0.2's CALL is 3 bytes), 2 to 4 hex pairs; a longer .db line
    // ends in an ellipsis and lists every byte in its tooltip.
    let longest = 0;
    for (const addrs of byLine.values()) longest = Math.max(longest, addrs.length);
    const pairs = Math.min(4, Math.max(2, longest));
    box.style.setProperty("--bytes-ch", String(pairs * 3 - 1));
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
      const hexBytes = addrs.map((a) => asm.memory[a].toString(16).padStart(2, "0")).join(" ");
      const bytes = el("span", "bytes", hexBytes);
      if (addrs.length) bytes.title = addrs.length > pairs ? `at ${hex2(addrs[0])}: ${hexBytes}` : `at ${hex2(addrs[0])}`;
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
    for (let a = addr + 1; a <= addr + 3 && a < asm.lineOf.length; a++) {
      if (asm.opStart[a] === addr && asm.kindOf[a] === "arg" && asm.lineOf[a] !== cur) mark(asm.lineOf[a], "arg");
    }
    if (v.drivers.some((d) => d[0] === "RAM") || cpu.has(v.cw, "RI")) mark(asm.lineOf[cpu.mar], "read");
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
    box.textContent = "";
    state.memCells = [];
    box.append(el("div", "h", ""));
    for (let c = 0; c < 16; c++) box.append(el("div", "h", c.toString(16).toUpperCase()));
    const rows = state.def.ramSize / 16;
    for (let r = 0; r < rows; r++) {
      box.append(el("div", "h", r.toString(16).toUpperCase() + "0"));
      for (let c = 0; c < 16; c++) {
        const cell = el("div", "");
        cell.title = hex2(r * 16 + c);
        box.append(cell);
        state.memCells.push(cell);
      }
    }
    state.memCache = new Array(state.def.ramSize).fill(-1);
  }
  function renderMemory() {
    const cpu = state.cpu;
    for (let a = 0; a < cpu.ram.length; a++) {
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
      if (state.def.hasSP && a === cpu.sp) cls.push("sp");
      if (state.written.has(a)) cls.push("wr");
      const c = cls.join(" ");
      if (cell.className !== c) cell.className = c;
    }
  }

  // ------------------------------------------------------------------ render
  function badge(m, kind, text) {
    m.badges.append(el("span", "badge " + kind, text));
  }

  function describe(v) {
    const cpu = state.cpu;
    const w = v.cw;
    if (cpu.has(w, "HLT")) return "HLT: the clock stops";
    const parts = [];
    const dst = [];
    if (cpu.has(w, "AI")) dst.push("A");
    if (cpu.has(w, "BI")) dst.push("B");
    if (cpu.has(w, "II")) dst.push("IR");
    if (cpu.has(w, "MI")) dst.push("MAR");
    if (cpu.has(w, "SPI")) dst.push("SP");
    if (cpu.has(w, "OI")) dst.push("OUT");
    if (cpu.has(w, "RI")) dst.push("RAM[MAR]");
    if (v.load) dst.push("PC");
    const src = v.drivers.map((d) => (d[0] === "ALU" || d[0] === "LOGIC" ? `${d[0]}(${d[0] === "LOGIC" ? R.LOGIC_OPS[v.alu.lop] : (v.alu.adder !== undefined ? (v.alu.su ? "A-B" : "A+B") : v.alu.name)})` : d[0])).join(" + ");
    if (src || dst.length) parts.push(`${src || "nothing"} ${hex2(v.bus)} -> ${dst.join(", ") || "nobody"}`);
    if (cpu.has(w, "CE") && !v.load) parts.push("PC + 1");
    if (["J", "JZ", "JC", "JLZ"].some((n) => cpu.has(w, n)) && !v.load) parts.push("jump not taken");
    if (cpu.has(w, "FI")) parts.push(state.def.unit === "181" ? `flags <- S${v.alu.sign} C${v.alu.carry} Z${v.alu.zero}` : "flags <- from A on the falling edge");
    if (cpu.has(w, "TR")) parts.push("T-state reset");
    return parts.join(" · ") || "idle step";
  }

  function render() {
    const cpu = state.cpu;
    if (!cpu) return;
    const v = cpu.peek();
    const drivers = new Set(v.drivers.map((d) => d[0]));

    for (const m of Object.values(mods)) {
      const s = m.spec;
      m.badges.textContent = "";
      let drive = false;
      let latch = false;
      if ((s.out && drivers.has(s.out)) || (s.out2 && drivers.has(s.out2))) { drive = true; badge(m, "drive", "-> bus"); }
      for (const n of s.ins || []) if (cpu.has(v.cw, n)) { latch = true; badge(m, "latch", "<- bus"); }
      if (s.id === "pc") {
        if (v.load) { latch = true; badge(m, "latch", "<- bus (jump)"); } else if (cpu.has(v.cw, "CE")) badge(m, "latch", "+1");
      }
      m.box.classList.toggle("drive", drive && !cpu.halted);
      m.box.classList.toggle("latch", latch && !cpu.halted);
      if (m.leds) {
        const val = s.get(cpu, v);
        setLeds(m.leds, val);
        m.value.innerHTML = `<b>${hex2(val)}</b> ${val}`;
      }
    }

    const ck = mods.clock;
    ck.clk.classList.toggle("on", state.running && !cpu.halted);
    ck.hlt.classList.toggle("on", cpu.halted);
    ck.value.innerHTML = cpu.halted ? "<b>halted</b>" : state.running ? `<b>running</b> ${$("speed-label").textContent}` : "<b>stopped</b>";
    ck.note.textContent = `cycle ${cpu.cycle} · instruction ${cpu.instrCount}`;
    const ts = mods.tstate;
    ts.tleds.forEach((l, i) => l.classList.toggle("on", i === cpu.t));
    ts.value.innerHTML = `<b>T${cpu.t}</b>`;
    ts.note.textContent = `ROM address ${hexW(state.def.romAddr(cpu.ir, cpu.t), 3)}`;
    if (mods.sp) mods.sp.note.textContent = cpu.sp ? `points at ${hex2(cpu.sp)} = ${hex2(cpu.ram[cpu.sp])}` : "";
    mods.ram.note.textContent = `RAM[${hex2(cpu.mar)}]`;
    mods.ir.note.textContent = `${state.opName(cpu.ir)}${cpu.t < 2 ? " (previous; fetch in progress)" : ""}`;
    mods.pc.note.textContent = "jump LED lit = no jump";
    mods.pc.jump.classList.toggle("on", !v.load);
    mods.alu.note.textContent = `${v.alu.name} · ${v.alu.detail}`;
    mods.a.note.textContent = cpu.a >= 128 ? `signed ${cpu.a - 256}` : "";
    mods.b.note.textContent = cpu.b >= 128 ? `signed ${cpu.b - 256}` : "";
    if (state.def.hasFlags) {
      const f = v.shownFlags;
      setLeds(mods.flags.fleds, (f.s << 2) | (f.c << 1) | f.z);
      mods.flags.value.innerHTML = `stored <b>S${cpu.flags.s} C${cpu.flags.c} Z${cpu.flags.z}</b>`;
      mods.flags.note.textContent = cpu.has(v.cw, "INV") ? "INV is on: the LEDs show the inverted flags" : "";
    } else {
      mods.flags.value.textContent = "";
      mods.flags.note.textContent = `no flags register: JC jumps when A bit 7 is set (now ${(cpu.a >> 7) & 1})`;
    }
    const text = formatDisplay(cpu.out, state.displayMode);
    mods.out.digits.forEach((segs, i) => {
      const on = GLYPH[text[i]] || "";
      for (const [k, p] of Object.entries(segs)) p.setAttribute("class", on.includes(k) ? "seg on" : "seg");
    });
    mods.out.value.innerHTML = `<b>${hex2(cpu.out)}</b> ${cpu.out}`;
    mods.out.note.textContent = `${cpu.outputs.length} outputs`;

    setLeds(bus.leds, v.bus);
    bus.wires.forEach((w, i) => w.classList.toggle("on", ((v.bus >> (7 - i)) & 1) === 1));
    bus.value.textContent = `${hex2(v.bus)} ${v.bus}`;
    bus.driver.textContent = v.drivers.length === 0 ? "nothing driving" :
      v.drivers.length > 1 ? `CONFLICT: ${v.drivers.map((d) => d[0]).join(" + ")}` : `driven by ${v.drivers[0][0]}`;
    bus.driver.classList.toggle("conflict", v.drivers.length > 1);

    const addr = state.def.romAddr(cpu.ir, cpu.t);
    const digits = Math.ceil(state.def.width / 4);
    $("cw-addr").textContent = `ROM address ${hexW(addr, 3)} · word ${hexW(v.cw, digits)}`;
    cw.groups.forEach((grp) => {
      grp.leds.forEach((led, i) => {
        const on = ((v.cw >>> grp.g.bits[i]) & 1) === 1;
        led.classList.toggle("on", on);
        grp.labels[i].classList.toggle("on", on);
      });
      const hi = grp.g.bits[0];
      const lo = grp.g.bits[grp.g.bits.length - 1];
      grp.addr.textContent = hex2((v.cw >>> lo) & ((1 << (hi - lo + 1)) - 1));
    });

    renderMicrocode();
    highlightListing(v);
    renderMemory();
    renderTape();
    renderWarnings();

    const instrAddr = cpu.t === 0 && !cpu.halted ? cpu.pc : cpu.instrAddr;
    const op = cpu.t < 2 && !cpu.halted ? cpu.ram[instrAddr] : cpu.ir;
    $("status-machine").textContent = state.variant.name;
    $("status-step").textContent = `${cpu.halted ? "HALTED · " : ""}T${cpu.t} of ${state.opName(op)} (${hex2(op)}) at ${hex2(instrAddr)}`;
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
      list.append(el("li", "", `cycle ${w.cycle}, ${state.opName(w.ir)} T${w.t} at ${hex2(w.instrAddr)}: ${w.text}`));
    }
    state.warnCount = Math.min(cpu.warnings.length, 200);
    $("warn-count").textContent = cpu.warnings.length ? `${cpu.warnings.length}` : "none";
  }

  // ------------------------------------------------------------------ sound
  // A tick on every clock pulse, the same tick as the videos' soundtrack (video/soundtrack.py). Up to 100 Hz it is
  // one tick per real pulse, in step with the LEDs; faster clocks run the ticks together into a buzz whose rate
  // keeps rising, but slowly (100 Hz x (rate / 100)^0.35), each tick quieter the faster they come. Made here with
  // Web Audio, no sound files. Browsers keep a page silent until its first click or key press.
  const sound = { on: true, ctx: null, out: null, tick: null, next: 0, loop: null, loopGain: null, loopRate: 0 };
  const tickRate = (hz) => (hz <= 100 ? hz : 100 * Math.pow(Math.min(hz, 1e6) / 100, 0.35));
  const tickAmp = (f) => 0.6 * Math.min(1, Math.sqrt(20 / Math.max(f, 1e-9)));
  const audible = () => sound.on && sound.ctx && sound.ctx.state === "running";

  function tickSamples(sr) {
    const n = Math.round(0.008 * sr);
    const k = new Float32Array(n);
    let seed = 1;
    const noise = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      k[i] = 0.7 * Math.sin(2 * Math.PI * 2300 * t) * Math.exp(-t / 0.0012) +
        0.35 * Math.sin(2 * Math.PI * 1150 * t) * Math.exp(-t / 0.0025) +
        0.2 * noise() * Math.exp(-t / 0.0006);
      peak = Math.max(peak, Math.abs(k[i]));
    }
    for (let i = 0; i < n; i++) k[i] /= peak;
    return k;
  }

  // Start (or wake) the audio. Browsers allow it during a click, tap or key press, or at load when the visitor
  // has already let this site play sound; otherwise the context stays suspended until the next try.
  function unlockAudio() {
    if (!sound.on) return;
    if (!sound.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      sound.ctx = new AC();
      sound.out = sound.ctx.createGain();
      sound.out.gain.value = 0.5;
      sound.out.connect(sound.ctx.destination);
      const k = tickSamples(sound.ctx.sampleRate);
      sound.tick = sound.ctx.createBuffer(1, k.length, sound.ctx.sampleRate);
      sound.tick.getChannelData(0).set(k);
      sound.ctx.onstatechange = updateSoundButton;
    }
    if (sound.ctx.state !== "running") {
      const p = sound.ctx.resume();
      if (p && p.then) p.then(updateSoundButton, () => { /* not allowed yet: the next click tries again */ });
    }
    updateSoundButton();
  }
  // At load: only where the browser says sound may start without a click (so it never logs an autoplay warning).
  function soundAllowedNow() {
    try {
      if (navigator.getAutoplayPolicy) return navigator.getAutoplayPolicy("audiocontext") === "allowed";
    } catch (err) { /* not supported */ }
    return !!(navigator.userActivation && navigator.userActivation.hasBeenActive);
  }
  // The button says what a click will do: wake the sound the browser is holding back, mute it, or unmute it.
  function updateSoundButton() {
    const b = $("btn-sound");
    if (!b) return;
    const waiting = sound.on && !audible();
    b.textContent = !sound.on ? "Unmute" : waiting ? "Turn sound on" : "Mute";
    b.classList.toggle("waiting", waiting);
    b.title = waiting ? "Your browser keeps pages silent until you click or press a key (M)" : "Clock tick sound on or off (M)";
    b.setAttribute("aria-pressed", sound.on ? "false" : "true");
  }
  // A press records whether the sound was being held back, so the click that wakes it never also mutes it.
  function onPress() {
    sound.pressWasSilent = sound.on && !audible();
    unlockAudio();
  }
  function toggleSoundFromUser() {
    if (sound.pressWasSilent) {
      sound.pressWasSilent = false;
      unlockAudio();
      return;
    }
    setSound(!sound.on, true);
  }

  // n clock pulses just happened, `spacing` seconds apart.
  function ticks(n, spacing) {
    if (!n || !audible()) return;
    const ctx = sound.ctx;
    const now = ctx.currentTime;
    let t = Math.max(now, sound.next);
    if (t > now + 0.15) t = now;
    const amp = tickAmp(1 / spacing);
    for (let i = 0; i < n; i++) {
      const src = ctx.createBufferSource();
      src.buffer = sound.tick;
      const g = ctx.createGain();
      g.gain.value = amp;
      src.connect(g).connect(sound.out);
      src.start(t);
      t += spacing;
    }
    sound.next = t;
  }

  // Faster than 100 Hz: a looped second of ticks at the tick rate, kept going by each animation frame.
  function buzz(hz) {
    if (!audible()) return;
    const ctx = sound.ctx;
    const f = tickRate(hz);
    if (!sound.loop || Math.abs(sound.loopRate - f) > 0.5) {
      stopBuzz();
      const periods = Math.max(1, Math.round(f));
      const len = Math.round((ctx.sampleRate * periods) / f);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      const k = sound.tick.getChannelData(0);
      const amp = tickAmp(f);
      for (let p = 0; p < periods; p++) {
        const i0 = Math.round((p * len) / periods);
        for (let j = 0; j < k.length; j++) d[(i0 + j) % len] += amp * k[j];
      }
      sound.loop = ctx.createBufferSource();
      sound.loop.buffer = buf;
      sound.loop.loop = true;
      sound.loopGain = ctx.createGain();
      sound.loop.connect(sound.loopGain).connect(sound.out);
      sound.loop.start();
      sound.loopRate = f;
    }
    // goes quiet by itself within a quarter second if the page stops drawing frames (hidden tab)
    const g = sound.loopGain.gain;
    const now = ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(1, now);
    g.setValueAtTime(0, now + 0.25);
  }
  function stopBuzz() {
    if (!sound.loop) return;
    try { sound.loop.stop(); } catch (err) { /* already stopped */ }
    sound.loop.disconnect();
    sound.loop = null;
    sound.loopRate = 0;
  }

  function setSound(on, fromUser) {
    sound.on = on;
    if (!on) stopBuzz();
    else if (fromUser || soundAllowedNow()) unlockAudio();
    updateSoundButton();
    try { localStorage.setItem("rmx-sound", on ? "on" : "off"); } catch (err) { /* private mode */ }
  }

  // ------------------------------------------------------------------ running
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
    state.pulses++;
    if (cpu.has(info.cw, "RI") && !info.halt) state.written.add(mar);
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
    const n = Math.floor(state.budget);
    state.budget -= n;
    const t0 = performance.now();
    const p0 = state.pulses;
    for (let i = 0; i < n; i++) {
      const check = !state.resumeStep;
      state.resumeStep = false;
      if (!pulse(check)) { pause(); break; }
      if ((i & 4095) === 4095 && performance.now() - t0 > 12) break;
    }
    if (max) state.budget = 0;
    if (state.speed <= 100) { stopBuzz(); ticks(state.pulses - p0, 1 / state.speed); }
    else if (state.running) buzz(state.speed);
    render();
    if (state.running) requestAnimationFrame(frame);
  }

  function run() {
    if (state.running || state.cpu.halted) return;
    state.running = true;
    state.msg = "";
    state.resumeStep = true;
    state.budget = 0;
    state.lastTs = performance.now();
    render();
    requestAnimationFrame(frame);
  }
  function pause() {
    state.running = false;
    stopBuzz();
  }
  function stepClock() {
    pause();
    state.msg = "";
    const p0 = state.pulses;
    pulse(false);
    ticks(state.pulses - p0, 0.05);
    render();
  }
  function stepInstruction() {
    pause();
    state.msg = "";
    const cpu = state.cpu;
    const p0 = state.pulses;
    let n = 0;
    do {
      if (!pulse(false)) break;
      n++;
    } while (!cpu.halted && cpu.t !== 0 && n < 64);
    ticks(state.pulses - p0, 0.05);
    render();
  }

  function setSpeedFromSlider() {
    const v = Number($("speed").value);
    state.speed = v >= 61 ? Infinity : Math.round(Math.pow(10, v / 10));
    const s = state.speed;
    $("speed-label").textContent = s === Infinity ? "max" : s >= 1e6 ? `${s / 1e6} MHz` :
      s >= 1000 ? `${(s / 1000).toFixed(s >= 10000 ? 0 : 1)} kHz` : `${s} Hz`;
  }

  // ------------------------------------------------------------------ setup
  function init() {
    // working machines first; the ones with known ROM bugs greyed out in their own group, still selectable
    const rsel = $("romset-select");
    const buggyGroup = el("optgroup", "buggy");
    buggyGroup.label = "Known bugs (try them if you like)";
    for (const m of D.machines) {
      const o = el("option", m.buggy ? "buggy" : "", m.name);
      o.value = m.id;
      o.title = m.notes;
      (m.buggy ? buggyGroup : rsel).append(o);
    }
    if (buggyGroup.childElementCount) rsel.append(buggyGroup);
    rsel.addEventListener("change", () => {
      const v = D.machines.find((m) => m.id === rsel.value);
      if (v) switchMachine(v, true);
    });
    $("program-select").addEventListener("change", () => {
      const p = D.programs.find((q) => q.id === $("program-select").value);
      if (p) selectProgram(p);
    });

    $("btn-reset").addEventListener("click", () => { pause(); state.cpu.reset(); resetTracking(); });
    $("btn-reload").addEventListener("click", () => { loadSource(state.source, { keepBreakpoints: true }); });
    $("btn-step").addEventListener("click", stepClock);
    $("btn-instr").addEventListener("click", stepInstruction);
    $("btn-run").addEventListener("click", () => { if (state.running) { pause(); render(); } else run(); });
    $("speed").addEventListener("input", setSpeedFromSlider);
    setSpeedFromSlider();

    $("btn-export").addEventListener("click", showExport);
    $("btn-revert").addEventListener("click", () => {
      delete state.edits[state.variant.id];
      $("export-box").hidden = true;
      loadSource(state.source, { keepBreakpoints: true });
    });
    $("carry-select").addEventListener("change", () => {
      state.cpu.opts.carryFlag = $("carry-select").value;
      render();
    });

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

    // Night is the default (owner, 2026-12-06: light is hard to read). Only a click on the
    // switch is remembered, under a new key: the old "rmx-theme" was written on every load,
    // so it can't tell a real choice of light from a visit, and is ignored.
    const setTheme = (t, remember) => {
      document.documentElement.dataset.theme = t;
      $("btn-theme").textContent = t === "night" ? "Light" : "Night";
      if (remember) {
        try { localStorage.setItem("rmx-theme-choice", t); } catch (err) { /* private mode */ }
      }
    };
    let saved = "night";
    try { saved = localStorage.getItem("rmx-theme-choice") === "light" ? "light" : "night"; } catch (err) { /* ignore */ }
    setTheme(saved, false);
    $("btn-theme").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "night" ? "light" : "night", true));

    let soundSaved = "on";
    try { soundSaved = localStorage.getItem("rmx-sound") || "on"; } catch (err) { /* ignore */ }
    setSound(soundSaved !== "off", false);
    $("btn-sound").addEventListener("click", toggleSoundFromUser);
    // Any click, tap or key press wakes the sound (a linked program is already running by then). Browsers differ
    // on which of these events may start audio (Safari and Firefox want the click or release, not the press).
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("keydown", onPress, true);
    for (const type of ["pointerup", "mouseup", "click", "touchend", "keyup"]) document.addEventListener(type, unlockAudio, true);

    document.addEventListener("keydown", (e) => {
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "input" || tag === "select" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "m" || e.key === "M") { toggleSoundFromUser(); return; }
      if (e.key === " ") { e.preventDefault(); stepClock(); }
      else if (e.key === "n" || e.key === "N") stepInstruction();
      else if (e.key === "r" || e.key === "R") { if (state.running) { pause(); render(); } else run(); }
      else if (e.key === "Backspace") { e.preventDefault(); pause(); state.cpu.reset(); resetTracking(); }
    });

    $("built").textContent = `Build ${D.built}.`;

    // Link state: #machine=eater&program=eater_multiply&cycles=50&display=shex ("microcode" works too)
    const params = new URLSearchParams(location.hash.slice(1));
    const wantM = D.machines.find((m) => m.id === (params.get("machine") || params.get("microcode"))) || D.machines[0];
    setVariant(wantM);
    const wantP = programsFor(wantM).find((p) => p.id === params.get("program"));
    if (wantP) state.programId = wantP.id;
    switchMachine(wantM, !!wantP);
    if (/^[us](dec|hex|oct)$/.test(params.get("display") || "")) {
      state.displayMode = params.get("display");
      mods.out.modeSelect.value = state.displayMode;
    }
    const cycles = Math.min(5e6, Number(params.get("cycles")) || 0);
    while (state.cpu.cycle < cycles && !state.cpu.halted) {
      const mar = state.cpu.mar;
      const info = state.cpu.step();
      if (info && state.cpu.has(info.cw, "RI") && !info.halt) state.written.add(mar);
    }
    render();
    // A link that names a program opens it already running, as in the videos (the Shorts' post links). A link
    // to a moment (cycles=) stays stopped there; run=0 keeps any link stopped, run=1 runs even from a moment.
    const runParam = params.get("run");
    if (runParam !== "0" && (params.has("run") || (wantP && !params.has("cycles")))) run();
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

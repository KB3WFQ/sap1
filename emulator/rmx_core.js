/* rmx_core.js: clock-level model of the 8-bit breadboard computer (SAP-1 derivative)
 * and an RMX (Robert Meade Assembly) assembler.
 *
 * The CPU is driven by the real control ROM images (four 28C16s, 2048 bytes each,
 * address = instruction << 3 | T-state) and the bit-shift ROM, so whatever is in the
 * .bin files is exactly what runs. Works in the browser (window.RMX) and in Node.
 *
 * Model per clock cycle (one T-state):
 *   1. control word = ROMs[IR << 3 | T]
 *   2. HLT stops the clock (the step stays on screen).
 *   3. ALU: two 74LS181s as one 8-bit 181 (active-high data, Cn pin active-low),
 *      or the shift ROM when any of L2..L0 is set (address L << 8 | A).
 *   4. Bus = OR of every enabled driver (AO BO IO EO CO RO SPO); more than one is a conflict.
 *   5. Jump logic: flags XOR INV, ANDed with JZ/JC/JLZ, ORed with J -> PC load.
 *   6. Clock edge: every *I signal latches the bus; RI writes RAM[MAR as it was];
 *      FI latches flags from the ALU result; PC loads (priority) or counts on CE.
 *   7. T = 0 after a TR step, else T + 1 (3-bit counter, wraps 7 -> 0).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RMX = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------------------------------------------------------------- control word
  const SIGNALS = [
    "OI", "BI", "BO", "AI", "AO", "II", "IO", "EO",      // ROM 1, bits 0-7
    "M", "S0", "S1", "S2", "S3", "L0", "L1", "L2",       // ROM 2, bits 8-15
    "J", "JZ", "JC", "JLZ", "CO", "CE", "RI", "RO",      // ROM 3, bits 16-23
    "MI", "SPI", "SPO", "Cn", "INV", "FI", "TR", "HLT",  // ROM 4, bits 24-31
  ];
  const IDX = {};
  SIGNALS.forEach((n, i) => { IDX[n] = i; });

  // As on the board's control-word display: one byte per EEPROM, MSB first.
  const EEPROMS = [
    { rom: 4, bits: ["HLT", "TR", "FI", "INV", "Cn", "SPO", "SPI", "MI"] },
    { rom: 3, bits: ["RO", "RI", "CE", "CO", "JLZ", "JC", "JZ", "J"] },
    { rom: 2, bits: ["L2", "L1", "L0", "S3", "S2", "S1", "S0", "M"] },
    { rom: 1, bits: ["EO", "IO", "II", "AO", "AI", "BO", "BI", "OI"] },
  ];

  const SIGNAL_INFO = {
    OI: "Output register in", BI: "B register in", BO: "B register out", AI: "A register in",
    AO: "A register out", II: "Instruction register in", IO: "Instruction register out (low 4 bits)",
    EO: "ALU out", M: "74LS181 mode (1 = logic)", S0: "74LS181 S0", S1: "74LS181 S1",
    S2: "74LS181 S2", S3: "74LS181 S3", L0: "Shift ROM op bit 0", L1: "Shift ROM op bit 1",
    L2: "Shift ROM op bit 2", J: "Jump unconditionally", JZ: "Jump if zero flag",
    JC: "Jump if carry flag", JLZ: "Jump if sign flag", CO: "Counter (PC) out",
    CE: "Count enable (PC + 1)", RI: "RAM in (write)", RO: "RAM out", MI: "Memory address register in",
    SPI: "Stack pointer in", SPO: "Stack pointer out", Cn: "74LS181 carry-in pin (high = no carry)",
    INV: "Invert flags for the jump logic", FI: "Flags register in", TR: "T-state reset",
    HLT: "Halt",
  };

  const has = (cw, name) => ((cw >>> IDX[name]) & 1) === 1;
  const signalNames = (cw) => SIGNALS.filter((n) => has(cw, n));

  const SHIFT_OPS = ["none", "SHL", "SHR", "ROL", "ROR", "SAL", "SAR", "(111)"];

  // --------------------------------------------------------------- 74LS181 ALU
  // Two chained 181s behave as one 8-bit 181. Per bit:
  //   p = A | (S0 & B) | (S1 & ~B),  g = (S2 & A & ~B) | (S3 & A & B)   (g is a subset of p)
  //   arithmetic (M = 0): F = p + g + carry_in;  logic (M = 1): F = ~(p ^ g)
  // which reproduces the datasheet's active-high function table. The Cn pin is active-low:
  // pin high = no carry in. Cn+8 (the carry-out pin) is also active-low.
  const ALU_LOGIC_NAMES = ["~A", "~(A|B)", "~A&B", "0", "~(A&B)", "~B", "A^B", "A&~B",
    "~A|B", "~(A^B)", "B", "A&B", "0xFF", "A|~B", "A|B", "A"];
  const ALU_ARITH_NAMES = ["A", "A|B", "A|~B", "-1", "A+(A&~B)", "(A|B)+(A&~B)", "A-B-1", "(A&~B)-1",
    "A+(A&B)", "A+B", "(A|~B)+(A&B)", "(A&B)-1", "A+A", "(A|B)+A", "(A|~B)+A", "A-1"];

  function alu181(a, b, s, m, cnPin) {
    const nb = ~b & 0xff;
    const p = (a | ((s & 1) ? b : 0) | ((s & 2) ? nb : 0)) & 0xff;
    const g = (((s & 4) ? (a & nb) : 0) | ((s & 8) ? (a & b) : 0)) & 0xff;
    const cin = cnPin ? 0 : 1;
    const sum = p + g + cin;
    const carryOut = sum > 0xff;
    const f = m ? (~(p ^ g)) & 0xff : sum & 0xff;
    return { f, carryOut, cn8Pin: carryOut ? 0 : 1 };
  }

  function aluName(s, m, cnPin) {
    if (m) return ALU_LOGIC_NAMES[s];
    const base = ALU_ARITH_NAMES[s];
    return cnPin ? base : base + " +1";
  }

  // ----------------------------------------------------------------- hardware
  const HW_DEFAULTS = {
    // Which level the carry flag stores. "pin": the raw 74LS181 Cn+8 pin, which is low when
    // there is a carry (active-high data). "true": the real carry. Not yet confirmed on the
    // board; no test program depends on it (they avoid JC/JNC).
    carryFlag: "pin",
  };

  function decodeB64(b64) {
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  class CPU {
    constructor(roms, hw) {
      this.control = roms.control.map((r) => Uint8Array.from(r));
      this.shiftRom = Uint8Array.from(roms.shift);
      this.hw = Object.assign({}, HW_DEFAULTS, hw || {});
      this.ram = new Uint8Array(256);
      this.reset();
    }

    // The board's reset button: registers and counters to zero, RAM untouched.
    reset() {
      this.a = 0; this.b = 0; this.ir = 0; this.mar = 0; this.pc = 0; this.sp = 0; this.out = 0;
      this.flags = { s: 0, c: 0, z: 0 };
      this.t = 0; this.halted = false;
      this.cycle = 0; this.instrCount = 0; this.instrAddr = 0;
      this.outputs = []; this.warnings = []; this.last = null;
    }

    loadProgram(bytes) {
      this.ram.fill(0);
      for (let i = 0; i < 256; i++) if (bytes[i] !== undefined) this.ram[i] = bytes[i];
    }

    controlWord(ir = this.ir, t = this.t) {
      const addr = ((ir & 0xff) << 3) | (t & 7);
      return (this.control[0][addr] | (this.control[1][addr] << 8) |
        (this.control[2][addr] << 16) | (this.control[3][addr] << 24)) >>> 0;
    }

    setControlWord(ir, t, cw) {
      const addr = ((ir & 0xff) << 3) | (t & 7);
      for (let k = 0; k < 4; k++) this.control[k][addr] = (cw >>> (8 * k)) & 0xff;
    }

    // Combinational view of the current step, without clocking anything.
    peek() {
      const cw = this.controlWord();
      const alu = this.aluStage(cw);
      const drivers = [];
      if (has(cw, "AO")) drivers.push(["A", this.a]);
      if (has(cw, "BO")) drivers.push(["B", this.b]);
      if (has(cw, "IO")) drivers.push(["IR", this.ir & 0x0f]);
      if (has(cw, "EO")) drivers.push(["ALU", alu.value]);
      if (has(cw, "CO")) drivers.push(["PC", this.pc]);
      if (has(cw, "RO")) drivers.push(["RAM", this.ram[this.mar]]);
      if (has(cw, "SPO")) drivers.push(["SP", this.sp]);
      let bus = 0;
      for (const d of drivers) bus |= d[1];
      const inv = has(cw, "INV") ? 1 : 0;
      const fs = this.flags.s ^ inv, fc = this.flags.c ^ inv, fz = this.flags.z ^ inv;
      const load = has(cw, "J") || (has(cw, "JZ") && fz === 1) ||
        (has(cw, "JC") && fc === 1) || (has(cw, "JLZ") && fs === 1);
      return { cw, alu, drivers, bus, load, shownFlags: { s: fs, c: fc, z: fz } };
    }

    aluStage(cw) {
      const s = (cw >>> 9) & 0xf;
      const m = (cw >>> 8) & 1;
      const l = (cw >>> 13) & 7;
      const cnPin = (cw >>> 27) & 1;
      const r = alu181(this.a, this.b, s, m, cnPin);
      let value = r.f;
      let carry = this.hw.carryFlag === "true" ? (r.carryOut ? 1 : 0) : r.cn8Pin;
      if (l !== 0) {
        value = this.shiftRom[(l << 8) | this.a];
        carry = (l & 1) ? (this.a >> 7) & 1 : this.a & 1; // left ops from the MSB, right ops from the LSB
      }
      return {
        value, f181: r.f, s, m, l, cnPin, carry,
        zero: value === 0 ? 1 : 0, sign: (value >> 7) & 1,
        name: l ? SHIFT_OPS[l] + "(A)" : aluName(s, m, cnPin),
      };
    }

    warn(text) {
      const w = { cycle: this.cycle, t: this.t, ir: this.ir, instrAddr: this.instrAddr, text };
      this.warnings.push(w);
      return w;
    }

    // One clock cycle (one T-state).
    step() {
      if (this.halted) return null;
      const t = this.t;
      if (t === 0) this.instrAddr = this.pc;
      const v = this.peek();
      const cw = v.cw;
      const info = {
        cycle: this.cycle, t, ir: this.ir, cw, instrAddr: this.instrAddr,
        bus: v.bus, drivers: v.drivers.map((d) => d[0]), load: v.load, alu: v.alu, warnings: [],
      };
      if (has(cw, "HLT")) {
        this.halted = true;
        info.halt = true;
        this.last = info;
        return info;
      }
      if (v.drivers.length > 1) info.warnings.push(this.warn("bus conflict: " + info.drivers.join(" + ")));
      const latches = ["AI", "BI", "II", "MI", "SPI", "OI", "RI"].filter((n) => has(cw, n));
      if (latches.length && !v.drivers.length) {
        info.warnings.push(this.warn("latching a floating bus: " + latches.join(" ")));
      }
      if (has(cw, "RI") && has(cw, "MI")) {
        info.warnings.push(this.warn("RI and MI in one step: the write address is ambiguous"));
      }
      if (has(cw, "TR") && signalNames(cw).length > 1) {
        info.warnings.push(this.warn("TR shares its step with other signals"));
      }

      // clock edge
      const bus = v.bus;
      if (has(cw, "RI")) this.ram[this.mar] = bus;
      if (has(cw, "MI")) this.mar = bus;
      if (has(cw, "AI")) this.a = bus;
      if (has(cw, "BI")) this.b = bus;
      if (has(cw, "II")) this.ir = bus;
      if (has(cw, "SPI")) this.sp = bus;
      if (has(cw, "OI")) {
        this.out = bus;
        this.outputs.push({ value: bus, cycle: this.cycle, instrAddr: this.instrAddr });
        info.output = bus;
      }
      if (has(cw, "FI")) this.flags = { s: v.alu.sign, c: v.alu.carry, z: v.alu.zero };
      if (v.load) this.pc = bus;
      else if (has(cw, "CE")) this.pc = (this.pc + 1) & 0xff;
      this.t = has(cw, "TR") ? 0 : (t + 1) & 7;
      this.cycle++;
      if (this.t === 0) this.instrCount++;
      this.last = info;
      return info;
    }

    stepInstruction() {
      let n = 0;
      do { this.step(); n++; } while (!this.halted && this.t !== 0 && n < 64);
    }

    // Run until halted, until `outputs` values have been printed, or until maxCycles.
    run({ maxCycles = 2e6, outputs = Infinity } = {}) {
      while (!this.halted && this.cycle < maxCycles && this.outputs.length < outputs) this.step();
      return { halted: this.halted, cycles: this.cycle, outputs: this.outputs.map((o) => o.value) };
    }
  }

  // ---------------------------------------------------------------- assembler
  // Fixed-opcode instructions: [opcode, length in bytes].
  const FIXED = {
    NOP: [0x00, 1], HLT: [0xff, 1],
    LDA: [0x01, 2], LDAN: [0x02, 2], STA: [0x03, 2],
    ADD: [0x20, 2], ADDN: [0x2f, 2], SUB: [0x30, 2], SUBN: [0x3f, 2],
    NOT: [0x40, 1], AND: [0x41, 2], ANDN: [0x42, 2], OR: [0x43, 2], ORN: [0x44, 2],
    XOR: [0x45, 2], XORN: [0x46, 2],
    SHL: [0x47, 1], SHR: [0x48, 1], ROL: [0x49, 1], ROR: [0x4a, 1], SAL: [0x4b, 1], SAR: [0x4c, 1],
    JMP: [0x60, 2], JLZ: [0x61, 2], JGZ: [0x62, 2], JC: [0x63, 2], JNC: [0x64, 2],
    JZ: [0x65, 2], JNZ: [0x66, 2],
    CMP: [0x07, 2], CMPN: [0x7f, 2], CMP_NLD: [0xf1, 1],
    LSP: [0x80, 2], LSPN: [0x81, 2], PSH: [0x82, 1], POP: [0x83, 1], PEEK: [0x84, 1],
    CALL: [0x90, 2], RET: [0x91, 1],
    A_OUT: [0xe0, 1], B_OUT: [0xe1, 1], SP_OUT: [0xe2, 1], OUT: [0x0d, 2], OUTN: [0x0e, 2],
  };
  // Instructions whose low 4 bits are the operand: [base, min, max, default].
  const IMM4 = {
    LDAI: [0x10, 0, 15, null], INC: [0x20, 1, 14, 1], DEC: [0x30, 1, 14, 1],
    CMPI: [0x70, 0, 14, null], OUTI: [0xd0, 0, 15, null],
  };
  const ALIASES = { ADDI: "INC", SUBI: "DEC", PUSH: "PSH", HCF: "HLT" };

  const NUM_RE = /^(0x[0-9a-f]+|0b[01]+|\d+)$/i;
  const parseNum = (s) => {
    const t = s.toLowerCase();
    if (t.startsWith("0x")) return parseInt(t.slice(2), 16);
    if (t.startsWith("0b")) return parseInt(t.slice(2), 2);
    return parseInt(t, 10);
  };

  // opts.call: "jmp" (H0.2: CALL target = 0x90, 0x60, target; RET returns past the JMP)
  //            "direct" (H0.1 as built: CALL target = 0x90, target)
  function assemble(source, opts) {
    const callMode = (opts && opts.call) || "jmp";
    const lines = source.split(/\r?\n/);
    const meta = {};
    const errors = [];
    const symbols = {};
    const items = []; // { line, addr, kind, bytes: [number | {sym, line}] }
    let lc = 0;
    let pendingArg = null; // opcode item still waiting for its argument byte (listing style)

    const err = (line, text) => errors.push({ line, text });

    lines.forEach((raw, li) => {
      const m = raw.match(/^\s*(?:\/\/|;|#)\s*@([\w-]+)\s*:\s*(.*)$/);
      if (m) { meta[m[1].toLowerCase()] = m[2].trim(); return; }
      let text = raw.replace(/(\/\/|;|#).*$/, "").trim();
      if (!text) return;

      // explicit address "0x1a:" or label "name:"
      let explicitAddr = null;
      for (;;) {
        const am = text.match(/^([A-Za-z_.$][\w.$/]*|0x[0-9a-fA-F]+|\d+)\s*:\s*(.*)$/);
        if (!am) break;
        if (NUM_RE.test(am[1])) {
          explicitAddr = parseNum(am[1]);
          lc = explicitAddr;
        } else {
          if (symbols[am[1]] !== undefined) err(li, `label ${am[1]} defined twice`);
          symbols[am[1]] = lc;
        }
        text = am[2].trim();
      }
      // label line "(name)" as in the hand-written listings
      const lm = text.match(/^\(([A-Za-z_.$][\w.$/]*)\)$/);
      if (lm) { symbols[lm[1]] = lc; return; }
      if (!text) return;

      // directives
      const dm = text.match(/^\.(\w+)\s*(.*)$/);
      if (dm) {
        const d = dm[1].toLowerCase();
        if (d === "org") { lc = parseNum(dm[2].trim()); return; }
        if (d === "byte" || d === "db") {
          const vals = dm[2].split(/[\s,]+/).filter(Boolean);
          items.push({ line: li, addr: lc, kind: "data", bytes: vals.map((v) => (NUM_RE.test(v) ? parseNum(v) : { sym: v, line: li })) });
          lc += vals.length;
          pendingArg = null;
          return;
        }
        err(li, `unknown directive .${d}`);
        return;
      }

      // trailing "(0x12)" opcode annotation, as in the listings
      let check = null;
      const cm = text.match(/\((0x[0-9a-fA-F]+)\)\s*$/);
      if (cm) { check = parseNum(cm[1]); text = text.slice(0, cm.index).trim(); }

      const toks = text.split(/[\s,]+/).filter(Boolean);
      let mn = toks[0].toUpperCase();
      if (ALIASES[mn]) mn = ALIASES[mn];

      if (!FIXED[mn] && !IMM4[mn]) {
        if (toks.length === 1 && NUM_RE.test(toks[0])) {
          // a raw byte: usually the argument of the instruction above it
          items.push({ line: li, addr: lc, kind: pendingArg ? "arg" : "data", bytes: [parseNum(toks[0])] });
          lc += 1;
          pendingArg = null;
          return;
        }
        if (toks.length === 1 && explicitAddr !== null) {
          // "0xf0: mod_result": names a variable's address, emits nothing
          symbols[toks[0]] = explicitAddr;
          return;
        }
        if (toks.length === 1 && pendingArg) {
          // a label used as the argument byte
          items.push({ line: li, addr: lc, kind: "arg", bytes: [{ sym: toks[0], line: li }] });
          lc += 1;
          pendingArg = null;
          return;
        }
        err(li, `unknown instruction "${toks[0]}"`);
        return;
      }
      if (pendingArg) err(pendingArg.line, `${pendingArg.mn} has no argument byte`);
      pendingArg = null;

      const operand = toks[1];
      let opcode;
      const bytes = [];
      if (IMM4[mn]) {
        const [base, lo, hi, def] = IMM4[mn];
        let n;
        if (operand !== undefined) n = parseNum(operand);
        else if (check !== null) n = check - base;
        else n = def;
        if (n === null || Number.isNaN(n) || n < lo || n > hi) {
          err(li, `${mn} needs an operand from ${lo} to ${hi}`);
          n = lo;
        }
        opcode = base + n;
        bytes.push(opcode);
      } else {
        const [op, len] = FIXED[mn];
        opcode = op;
        bytes.push(op);
        if (mn === "CALL" && callMode === "jmp") {
          // H0.2: CALL pushes the address of the JMP that follows it; RET returns past that JMP.
          if (operand !== undefined) {
            bytes.push(0x60, NUM_RE.test(operand) ? parseNum(operand) : { sym: operand, line: li });
          }
        } else if (len === 2) {
          if (operand !== undefined) bytes.push(NUM_RE.test(operand) ? parseNum(operand) : { sym: operand, line: li });
          else pendingArg = { line: li, mn };
        } else if (operand !== undefined) {
          err(li, `${mn} takes no operand`);
        }
      }
      if (check !== null && check !== opcode) {
        err(li, `listing says ${mn} is 0x${check.toString(16)}, but it assembles to 0x${opcode.toString(16)}`);
      }
      items.push({ line: li, addr: lc, kind: "op", mn, bytes });
      lc += bytes.length;
    });
    if (pendingArg) err(pendingArg.line, `${pendingArg.mn} has no argument byte`);

    // pass 2: resolve symbols, lay out memory
    const memory = new Array(256).fill(undefined);
    const lineOf = new Array(256).fill(-1);
    const kindOf = new Array(256).fill(null);
    const opStart = new Array(256).fill(-1); // for every byte, the address of its instruction
    for (const it of items) {
      it.bytes.forEach((b, k) => {
        const addr = it.addr + k;
        if (addr > 0xff) { err(it.line, "program runs past 0xFF"); return; }
        let v = b;
        if (typeof b === "object") {
          v = symbols[b.sym];
          if (v === undefined) { err(b.line, `unknown label "${b.sym}"`); v = 0; }
        }
        if (memory[addr] !== undefined) err(it.line, `address 0x${addr.toString(16)} is written twice`);
        memory[addr] = v & 0xff;
        lineOf[addr] = it.line;
        kindOf[addr] = it.kind === "op" ? (k === 0 ? "op" : "arg") : it.kind;
        opStart[addr] = it.kind === "op" ? it.addr : (it.kind === "arg" ? -2 : -1);
      });
    }
    // listing-style argument bytes belong to the opcode just before them
    for (let a = 0; a < 256; a++) {
      if (opStart[a] === -2) opStart[a] = a > 0 && opStart[a - 1] >= 0 ? opStart[a - 1] : -1;
    }
    return { memory, lineOf, kindOf, opStart, symbols, errors, meta, lines, items };
  }

  function parseExpect(text) {
    if (!text) return null;
    return text.split(/[\s,]+/).filter(Boolean).map(parseNum);
  }

  // Disassemble one instruction for display.
  function disassemble(mem, addr) {
    const op = mem[addr] || 0;
    for (const [mn, [code, len]] of Object.entries(FIXED)) {
      if (code === op) return len === 2 ? `${mn} 0x${(mem[(addr + 1) & 0xff] || 0).toString(16).padStart(2, "0")}` : mn;
    }
    for (const [mn, [base, lo, hi]] of Object.entries(IMM4)) {
      if (op >= base + lo && op <= base + hi) return `${mn} ${op - base}`;
    }
    return `?? 0x${op.toString(16)}`;
  }

  return {
    SIGNALS, IDX, EEPROMS, SIGNAL_INFO, SHIFT_OPS, has, signalNames,
    alu181, aluName, CPU, HW_DEFAULTS, decodeB64, assemble, parseExpect, disassemble, FIXED, IMM4,
  };
});

/* rmx_core.js: clock-level models of Robert Meade's 8-bit computers and their assemblers.
 *
 * Machines (one CPU class, driven by each machine's own control ROM contents):
 *   hw        the breadboard hardware: four 28C16s (32-bit control word), two 74LS181s + shift ROM,
 *             stack pointer, S/C/Z flags from the ALU result. ROM sets H0.2 (fixed) and H0.1 (2018).
 *   logisim8  logisim/sap1/sap1.circ: 8-bit opcodes, 24-bit control word, adder + SU, two logic ROMs
 *             (AND/OR/XOR per nibble, NOT/SHL/SHR/SAR on A), S/C/Z latched on the falling edge from the
 *             A register, carry picked by an 8-way mux on the logic-ROM op. TR clears the T counter at once.
 *   eater     logisim/sap1_ben_eater/sap1_ben_eater.circ (and the identical sap1_16_byte_ram.circ):
 *             Ben Eater's design, 4-bit opcodes, 16 bytes of RAM, 4-bit PC and MAR, adder + SU, no flags
 *             register; "JC" jumps when A bit 7 is set (the README's "JLZ added"). The T counter resets at T5.
 *
 * Per clock cycle: control word = ROM[romAddr(IR, T)]; HLT stops; bus = OR of the enabled drivers (more
 * than one is a conflict); jump logic decides the PC load; at the edge every *I signal latches the bus,
 * RI writes RAM[MAR as it was], the PC loads (priority) or counts on CE; flags latch per machine; T advances.
 * Works in the browser (window.RMX) and in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RMX = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------------ control words
  // Signal name per bit (index = bit number); null = unused bit.
  const HW_SIGNALS = [
    "OI", "BI", "BO", "AI", "AO", "II", "IO", "EO",      // EEPROM 1, bits 0-7
    "M", "S0", "S1", "S2", "S3", "L0", "L1", "L2",       // EEPROM 2, bits 8-15
    "J", "JZ", "JC", "JLZ", "CO", "CE", "RI", "RO",      // EEPROM 3, bits 16-23
    "MI", "SPI", "SPO", "Cn", "INV", "FI", "TR", "HLT",  // EEPROM 4, bits 24-31
  ];
  const LOGISIM8_SIGNALS = [
    "L0", "L1", "L2", "JC", "JZ", "JLZ", "INV", "FI",
    "TR", "J", "CO", "CE", "OI", "BI", "SU", "EO",
    "AO", "AI", "II", "IO", "RO", "RI", "MI", "HLT",
  ];
  const EATER_SIGNALS = [
    null, null, null, null, null, null, null, null,
    "JC", "J", "CO", "CE", "OI", "BI", "SU", "EO",
    "AO", "AI", "II", "IO", "RO", "RI", "MI", "HLT",
  ];
  const range = (hi, lo) => { const r = []; for (let b = hi; b >= lo; b--) r.push(b); return r; };

  const SIGNAL_INFO = {
    OI: "Output register in", BI: "B register in", BO: "B register out", AI: "A register in",
    AO: "A register out", II: "Instruction register in", IO: "Instruction register out (low 4 bits)",
    EO: "ALU out", M: "74LS181 mode (1 = logic)", S0: "74LS181 S0", S1: "74LS181 S1",
    S2: "74LS181 S2", S3: "74LS181 S3", L0: "Shift/logic ROM op bit 0", L1: "Shift/logic ROM op bit 1",
    L2: "Shift/logic ROM op bit 2", J: "Jump unconditionally", JZ: "Jump if zero flag",
    JC: "Jump if carry flag", JLZ: "Jump if sign flag", CO: "Counter (PC) out",
    CE: "Count enable (PC + 1)", RI: "RAM in (write)", RO: "RAM out", MI: "Memory address register in",
    SPI: "Stack pointer in", SPO: "Stack pointer out", Cn: "74LS181 carry-in pin (high = no carry)",
    INV: "Invert flags for the jump logic", FI: "Flags register in", TR: "T-state reset",
    HLT: "Halt", SU: "Subtract (invert B, carry in)",
  };

  const MACHINES = {
    hw: {
      family: "hw", isa: "rmx", signals: HW_SIGNALS, width: 32,
      groups: [
        { label: "EEPROM 4", bits: range(31, 24) }, { label: "EEPROM 3", bits: range(23, 16) },
        { label: "EEPROM 2", bits: range(15, 8) }, { label: "EEPROM 1", bits: range(7, 0) },
      ],
      ramSize: 256, addrMask: 0xff, romWords: 2048, romAddr: (ir, t) => ((ir & 0xff) << 3) | (t & 7),
      hasSP: true, hasFlags: true, unit: "181", tReset: "tr-cycle",
      drivers: ["AO", "BO", "IO", "EO", "CO", "RO", "SPO"],
      aluTitle: "ALU (two 74LS181s + shift ROM)",
      generator: "hardware/roms/control_rom.py",
    },
    logisim8: {
      family: "logisim8", isa: "logisim8", signals: LOGISIM8_SIGNALS, width: 24,
      groups: [
        { label: "bits 23-16", bits: range(23, 16) }, { label: "bits 15-8", bits: range(15, 8) },
        { label: "bits 7-0", bits: range(7, 0) },
      ],
      ramSize: 256, addrMask: 0xff, romWords: 2048, romAddr: (ir, t) => ((ir & 0xff) << 3) | (t & 7),
      hasSP: false, hasFlags: true, unit: "adder+logic", tReset: "tr-async",
      drivers: ["AO", "IO", "EO", "CO", "RO", "LOGIC"],
      aluTitle: "ALU (adder + two logic ROMs)",
      generator: "logisim/sap1/roms/instruction_rom.py",
    },
    eater: {
      family: "eater", isa: "eater", signals: EATER_SIGNALS, width: 24,
      groups: [{ label: "bits 23-16", bits: range(23, 16) }, { label: "bits 15-8", bits: range(15, 8) }],
      ramSize: 16, addrMask: 0x0f, romWords: 128, romAddr: (ir, t) => (((ir >> 4) & 0xf) << 3) | (t & 7),
      hasSP: false, hasFlags: false, unit: "adder", tReset: "at5",
      drivers: ["AO", "IO", "EO", "CO", "RO"],
      aluTitle: "ALU (8-bit adder)",
      generator: "logisim/sap1_ben_eater/roms/instruction_rom.py",
    },
  };
  for (const m of Object.values(MACHINES)) {
    m.idx = {};
    m.signals.forEach((n, i) => { if (n) m.idx[n] = i; });
    m.addrBits = m.addrMask === 0xff ? 8 : 4;
  }

  const SHIFT_OPS = ["none", "SHL", "SHR", "ROL", "ROR", "SAL", "SAR", "(111)"];
  const LOGIC_OPS = ["none", "A&B", "A|B", "A^B", "~A", "SHL(A)", "SHR(A)", "SAR(A)"];

  // ------------------------------------------------------------------ 74LS181
  // Two chained 181s act as one 8-bit 181. Per bit:
  //   p = A | (S0 & B) | (S1 & ~B),  g = (S2 & A & ~B) | (S3 & A & B)   (g is a subset of p)
  //   arithmetic (M = 0): F = p + g + carry_in;  logic (M = 1): F = ~(p ^ g)
  // which reproduces the datasheet's active-high table. The Cn and Cn+8 pins are active-low.
  const ALU_LOGIC_NAMES = ["~A", "~(A|B)", "~A&B", "0", "~(A&B)", "~B", "A^B", "A&~B",
    "~A|B", "~(A^B)", "B", "A&B", "0xFF", "A|~B", "A|B", "A"];
  const ALU_ARITH_NAMES = ["A", "A|B", "A|~B", "-1", "A+(A&~B)", "(A|B)+(A&~B)", "A-B-1", "(A&~B)-1",
    "A+(A&B)", "A+B", "(A|~B)+(A&B)", "(A&B)-1", "A+A", "(A|B)+A", "(A|~B)+A", "A-1"];

  function alu181(a, b, s, m, cnPin) {
    const nb = ~b & 0xff;
    const p = (a | ((s & 1) ? b : 0) | ((s & 2) ? nb : 0)) & 0xff;
    const g = (((s & 4) ? (a & nb) : 0) | ((s & 8) ? (a & b) : 0)) & 0xff;
    const sum = p + g + (cnPin ? 0 : 1);
    const carryOut = sum > 0xff;
    return { f: m ? (~(p ^ g)) & 0xff : sum & 0xff, carryOut, cn8Pin: carryOut ? 0 : 1 };
  }
  function aluName(s, m, cnPin) {
    if (m) return ALU_LOGIC_NAMES[s];
    return cnPin ? ALU_ARITH_NAMES[s] : ALU_ARITH_NAMES[s] + " +1";
  }

  // Ben Eater style adder: B through the SU inverter, SU also the carry in.
  function adder(a, b, su) {
    const sum = a + (su ? (~b & 0xff) : b) + (su ? 1 : 0);
    return { value: sum & 0xff, carry: sum > 0xff ? 1 : 0 };
  }

  // ------------------------------------------------------------------ ROM data
  function bytesFromB64(b64) {
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // Control words are stored as little-endian uint32.
  function wordsFromB64(b64) {
    const bytes = bytesFromB64(b64);
    const out = new Uint32Array(bytes.length >> 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = (bytes[4 * i] | (bytes[4 * i + 1] << 8) | (bytes[4 * i + 2] << 16) | (bytes[4 * i + 3] << 24)) >>> 0;
    }
    return out;
  }
  // A machine variant from rmx_data.js -> { def, roms }
  function loadVariant(v) {
    return { def: MACHINES[v.family], roms: { words: wordsFromB64(v.words), aux: v.aux ? bytesFromB64(v.aux) : new Uint8Array(0) } };
  }

  // ------------------------------------------------------------------ CPU
  class CPU {
    constructor(def, roms, opts) {
      this.m = def;
      this.words = Uint32Array.from(roms.words);
      this.aux = Uint8Array.from(roms.aux || []);
      this.opts = Object.assign({ carryFlag: "pin" }, opts || {});
      this.ram = new Uint8Array(def.ramSize);
      this.reset();
    }

    has(cw, name) {
      const i = this.m.idx[name];
      return i !== undefined && ((cw >>> i) & 1) === 1;
    }
    names(cw) {
      return this.m.signals.filter((n, i) => n && ((cw >>> i) & 1) === 1);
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
      for (let i = 0; i < this.ram.length; i++) if (bytes[i] !== undefined) this.ram[i] = bytes[i];
    }

    controlWord(ir = this.ir, t = this.t) {
      return this.words[this.m.romAddr(ir, t)] >>> 0;
    }
    setControlWord(ir, t, cw) {
      this.words[this.m.romAddr(ir, t)] = cw >>> 0;
    }

    aluStage(cw) {
      const a = this.a, b = this.b;
      if (this.m.unit === "181") {
        const s = (cw >>> 9) & 0xf, m = (cw >>> 8) & 1, l = (cw >>> 13) & 7, cnPin = (cw >>> 27) & 1;
        const r = alu181(a, b, s, m, cnPin);
        let value = r.f;
        let carry = this.opts.carryFlag === "true" ? (r.carryOut ? 1 : 0) : r.cn8Pin;
        if (l !== 0) {
          value = this.aux[(l << 8) | a];
          carry = (l & 1) ? (a >> 7) & 1 : a & 1; // left ops from the MSB, right ops from the LSB
        }
        return {
          value, carry, zero: value === 0 ? 1 : 0, sign: (value >> 7) & 1,
          name: l ? SHIFT_OPS[l] + "(A)" : aluName(s, m, cnPin),
          detail: `S=${s.toString(2).padStart(4, "0")} M=${m} Cn=${cnPin} L=${l.toString(2).padStart(3, "0")}`,
        };
      }
      const su = this.has(cw, "SU") ? 1 : 0;
      const add = adder(a, b, su);
      if (this.m.unit === "adder+logic") {
        const lop = (this.has(cw, "L2") ? 4 : 0) | (this.has(cw, "L1") ? 2 : 0) | (this.has(cw, "L0") ? 1 : 0);
        const logic = lop ? this.logicRom(lop, a, b) : 0;
        return {
          value: lop ? logic : add.value, adder: add.value, logic, lop, su, carry: add.carry,
          zero: 0, sign: 0,
          name: lop ? LOGIC_OPS[lop] : (su ? "A-B" : "A+B"),
          detail: `SU=${su} LOP=${lop.toString(2).padStart(3, "0")} · adder ${add.value} carry ${add.carry}`,
        };
      }
      return {
        value: add.value, adder: add.value, su, carry: add.carry, zero: 0, sign: 0,
        name: su ? "A-B" : "A+B", detail: `SU=${su} · carry ${add.carry}`,
      };
    }

    // The two logic ROMs of logisim/sap1: AND/OR/XOR per nibble ({A nibble, B nibble} address),
    // NOT/SHL/SHR/SAR on the whole of A (both ROMs addressed by A).
    logicRom(lop, a, b) {
      const hiAddr = (lop << 8) | (lop >= 4 ? a : (a & 0xf0) | (b >> 4));
      const loAddr = (lop << 8) | (lop >= 4 ? a : ((a & 0x0f) << 4) | (b & 0x0f));
      return (this.aux[hiAddr] & 0xf0) | (this.aux[loAddr] & 0x0f);
    }

    // Combinational view of the current step, without clocking anything.
    peek() {
      const cw = this.controlWord();
      const alu = this.aluStage(cw);
      const drivers = [];
      const d = this.m.drivers;
      if (d.includes("AO") && this.has(cw, "AO")) drivers.push(["A", this.a]);
      if (d.includes("BO") && this.has(cw, "BO")) drivers.push(["B", this.b]);
      if (d.includes("IO") && this.has(cw, "IO")) drivers.push(["IR", this.ir & 0x0f]);
      if (d.includes("EO") && this.has(cw, "EO")) drivers.push(["ALU", alu.adder !== undefined ? alu.adder : alu.value]);
      if (d.includes("LOGIC") && alu.lop) drivers.push(["LOGIC", alu.logic]);
      if (d.includes("CO") && this.has(cw, "CO")) drivers.push(["PC", this.pc]);
      if (d.includes("RO") && this.has(cw, "RO")) drivers.push(["RAM", this.ram[this.mar]]);
      if (d.includes("SPO") && this.has(cw, "SPO")) drivers.push(["SP", this.sp]);
      let bus = 0;
      for (const x of drivers) bus |= x[1];
      let load = false;
      let shownFlags = null;
      if (this.m.hasFlags) {
        const inv = this.has(cw, "INV") ? 1 : 0;
        shownFlags = { s: this.flags.s ^ inv, c: this.flags.c ^ inv, z: this.flags.z ^ inv };
        load = this.has(cw, "J") || (this.has(cw, "JZ") && shownFlags.z === 1) ||
          (this.has(cw, "JC") && shownFlags.c === 1) || (this.has(cw, "JLZ") && shownFlags.s === 1);
      } else {
        // Ben Eater + JLZ: with JC asserted the PC loads when A bit 7 is set; otherwise J decides.
        load = this.has(cw, "JC") ? ((this.a >> 7) & 1) === 1 : this.has(cw, "J");
      }
      return { cw, alu, drivers, bus, load, shownFlags };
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
        bus: v.bus, drivers: v.drivers.map((x) => x[0]), load: v.load, alu: v.alu, warnings: [],
      };
      if (this.has(cw, "HLT")) {
        this.halted = true;
        info.halt = true;
        this.last = info;
        return info;
      }
      if (v.drivers.length > 1) info.warnings.push(this.warn("bus conflict: " + info.drivers.join(" + ")));
      const latches = ["AI", "BI", "II", "MI", "SPI", "OI", "RI"].filter((n) => this.has(cw, n));
      if (latches.length && !v.drivers.length) info.warnings.push(this.warn("latching a floating bus: " + latches.join(" ")));
      if (this.has(cw, "RI") && this.has(cw, "MI")) info.warnings.push(this.warn("RI and MI in one step: the write address is ambiguous"));
      if (this.m.tReset === "tr-cycle" && this.has(cw, "TR") && this.names(cw).length > 1) {
        info.warnings.push(this.warn("TR shares its step with other signals"));
      }

      // rising edge
      const bus = v.bus;
      const mask = this.m.addrMask;
      if (this.has(cw, "RI")) this.ram[this.mar] = bus;
      if (this.has(cw, "MI")) this.mar = bus & mask;
      if (this.has(cw, "AI")) this.a = bus;
      if (this.has(cw, "BI")) this.b = bus;
      if (this.has(cw, "II")) this.ir = bus;
      if (this.has(cw, "SPI")) this.sp = bus;
      if (this.has(cw, "OI")) {
        this.out = bus;
        this.outputs.push({ value: bus, cycle: this.cycle, instrAddr: this.instrAddr });
        info.output = bus;
      }
      if (this.has(cw, "FI")) {
        if (this.m.unit === "181") {
          this.flags = { s: v.alu.sign, c: v.alu.carry, z: v.alu.zero };
        } else if (this.m.unit === "adder+logic") {
          // falling edge, after A has latched: S and Z from the A register; C from the 8-way mux on LOP
          // (0: adder carry; SHL: A bit 7; SHR/SAR: A bit 0; AND/OR/XOR/NOT: input not connected).
          const lop = v.alu.lop;
          let c = 0;
          if (lop === 0) c = adder(this.a, this.b, v.alu.su).carry;
          else if (lop === 5) c = (this.a >> 7) & 1;
          else if (lop >= 6) c = this.a & 1;
          this.flags = { s: (this.a >> 7) & 1, c, z: this.a === 0 ? 1 : 0 };
        }
      }
      if (v.load) this.pc = bus & mask;
      else if (this.has(cw, "CE")) this.pc = (this.pc + 1) & mask;

      // T-state counter
      let next = (t + 1) & 7;
      if (this.m.tReset === "tr-cycle") {
        if (this.has(cw, "TR")) next = 0;
      } else if (this.m.tReset === "tr-async") {
        if (next !== 0 && this.has(this.controlWord(this.ir, next), "TR")) next = 0;
      } else if (this.m.tReset === "at5") {
        if (next >= 5) next = 0;
      }
      this.t = next;
      this.cycle++;
      if (this.t === 0) this.instrCount++;
      this.last = info;
      return info;
    }

    stepInstruction() {
      let n = 0;
      do { this.step(); n++; } while (!this.halted && this.t !== 0 && n < 64);
    }

    run({ maxCycles = 2e6, outputs = Infinity } = {}) {
      while (!this.halted && this.cycle < maxCycles && this.outputs.length < outputs) this.step();
      return { halted: this.halted, cycles: this.cycle, outputs: this.outputs.map((o) => o.value) };
    }
  }

  // ------------------------------------------------------------------ assemblers
  // fixed: [opcode, length]; imm4: [base, min, max, default] (operand in the low 4 bits)
  const ISAS = {
    rmx: {
      name: "RMX (breadboard hardware)",
      fixed: {
        NOP: [0x00, 1], HLT: [0xff, 1],
        LDA: [0x01, 2], LDAN: [0x02, 2], STA: [0x03, 2],
        ADD: [0x20, 2], ADDN: [0x2f, 2], SUB: [0x30, 2], SUBN: [0x3f, 2],
        NOT: [0x40, 1], AND: [0x41, 2], ANDN: [0x42, 2], OR: [0x43, 2], ORN: [0x44, 2],
        XOR: [0x45, 2], XORN: [0x46, 2],
        SHL: [0x47, 1], SHR: [0x48, 1], ROL: [0x49, 1], ROR: [0x4a, 1], SAL: [0x4b, 1], SAR: [0x4c, 1],
        JMP: [0x60, 2], JLZ: [0x61, 2], JGZ: [0x62, 2], JC: [0x63, 2], JNC: [0x64, 2], JZ: [0x65, 2], JNZ: [0x66, 2],
        CMP: [0x07, 2], CMPN: [0x7f, 2], CMP_NLD: [0xf1, 1],
        LSP: [0x80, 2], LSPN: [0x81, 2], PSH: [0x82, 1], POP: [0x83, 1], PEEK: [0x84, 1],
        CALL: [0x90, 2], RET: [0x91, 1],
        A_OUT: [0xe0, 1], B_OUT: [0xe1, 1], SP_OUT: [0xe2, 1], OUT: [0x0d, 2], OUTN: [0x0e, 2],
      },
      imm4: {
        LDAI: [0x10, 0, 15, null], INC: [0x20, 1, 14, 1], DEC: [0x30, 1, 14, 1],
        CMPI: [0x70, 0, 14, null], OUTI: [0xd0, 0, 15, null],
      },
      aliases: { ADDI: "INC", SUBI: "DEC", PUSH: "PSH", HCF: "HLT" },
    },
    logisim8: {
      name: "Logisim 8-bit opcodes (sap1.circ)",
      fixed: {
        NOP: [0x00, 1], HLT: [0xff, 1], LDA: [0x01, 2], LDN: [0x02, 2], STA: [0x03, 2],
        ADD: [0x20, 2], ADDN: [0x2f, 2], SUB: [0x30, 2], SUBN: [0x3f, 2],
        NOT: [0x40, 1], AND: [0x41, 2], ANDN: [0x42, 2], OR: [0x43, 2], ORN: [0x44, 2],
        XOR: [0x45, 2], XORN: [0x46, 2], SHL: [0x47, 1], SHR: [0x48, 1], SAR: [0x49, 1],
        JMP: [0x60, 2], JLZ: [0x61, 2], JGZ: [0x62, 2], JC: [0x63, 2], JNC: [0x64, 2], JZ: [0x65, 2], JNZ: [0x66, 2],
        OUT: [0xe0, 1],
      },
      imm4: { LDI: [0x10, 0, 15, null], INC: [0x20, 1, 14, 1], DEC: [0x30, 1, 14, 1] },
      aliases: {},
    },
    eater: {
      name: "Ben Eater SAP-1 (4-bit opcodes)",
      fixed: { NOP: [0x00, 1], OUT: [0xe0, 1], HLT: [0xf0, 1] },
      imm4: {
        LDA: [0x10, 0, 15, null], ADD: [0x20, 0, 15, null], SUB: [0x30, 0, 15, null], STA: [0x40, 0, 15, null],
        LDI: [0x50, 0, 15, null], JMP: [0x60, 0, 15, null], JC: [0x70, 0, 15, null],
      },
      aliases: { JLZ: "JC" },
    },
  };

  const NUM_RE = /^(0x[0-9a-f]+|0b[01]+|\d+)$/i;
  const parseNum = (s) => {
    const t = s.toLowerCase();
    if (t.startsWith("0x")) return parseInt(t.slice(2), 16);
    if (t.startsWith("0b")) return parseInt(t.slice(2), 2);
    return parseInt(t, 10);
  };

  // opts.isa: "rmx" (default), "logisim8", "eater"; opts.memSize: 256 or 16
  // opts.call (rmx only): "jmp" (H0.2: CALL target = 0x90, 0x60, target) or "direct" (H0.1: 0x90, target)
  function assemble(source, opts) {
    opts = opts || {};
    const isa = ISAS[opts.isa || "rmx"];
    const memSize = opts.memSize || 256;
    const callMode = opts.call || "jmp";
    const lines = source.split(/\r?\n/);
    const meta = {};
    const errors = [];
    const symbols = {};
    const items = [];
    let lc = 0;
    let pendingArg = null;
    const err = (line, text) => errors.push({ line, text });
    const ref = (s, li, extra) => Object.assign({ sym: s, line: li }, extra || {});

    lines.forEach((raw, li) => {
      const m = raw.match(/^\s*(?:\/\/|;|#)\s*@([\w-]+)\s*:\s*(.*)$/);
      if (m) { meta[m[1].toLowerCase()] = m[2].trim(); return; }
      let text = raw.replace(/(\/\/|;|#).*$/, "").trim();
      if (!text) return;
      let explicitAddr = null;
      for (;;) {
        const am = text.match(/^([A-Za-z_.$][\w.$/]*|0x[0-9a-fA-F]+|\d+)\s*:\s*(.*)$/);
        if (!am) break;
        if (NUM_RE.test(am[1])) { explicitAddr = parseNum(am[1]); lc = explicitAddr; }
        else {
          if (symbols[am[1]] !== undefined) err(li, `label ${am[1]} defined twice`);
          symbols[am[1]] = lc;
        }
        text = am[2].trim();
      }
      const lm = text.match(/^\(([A-Za-z_.$][\w.$/]*)\)$/);
      if (lm) { symbols[lm[1]] = lc; return; }
      if (!text) return;

      const dm = text.match(/^\.(\w+)\s*(.*)$/);
      if (dm) {
        const d = dm[1].toLowerCase();
        if (d === "org") { lc = parseNum(dm[2].trim()); return; }
        if (d === "byte" || d === "db") {
          const vals = dm[2].split(/[\s,]+/).filter(Boolean);
          items.push({ line: li, addr: lc, kind: "data", bytes: vals.map((x) => (NUM_RE.test(x) ? parseNum(x) : ref(x, li))) });
          lc += vals.length;
          pendingArg = null;
          return;
        }
        err(li, `unknown directive .${d}`);
        return;
      }

      let check = null;
      const cm = text.match(/\((0x[0-9a-fA-F]+)\)\s*$/);
      if (cm) { check = parseNum(cm[1]); text = text.slice(0, cm.index).trim(); }
      const toks = text.split(/[\s,]+/).filter(Boolean);
      let mn = toks[0].toUpperCase();
      if (isa.aliases[mn]) mn = isa.aliases[mn];

      if (!isa.fixed[mn] && !isa.imm4[mn]) {
        if (toks.length === 1 && NUM_RE.test(toks[0])) {
          items.push({ line: li, addr: lc, kind: pendingArg ? "arg" : "data", bytes: [parseNum(toks[0])] });
          lc += 1;
          pendingArg = null;
          return;
        }
        if (toks.length === 1 && explicitAddr !== null) { symbols[toks[0]] = explicitAddr; return; }
        if (toks.length === 1 && pendingArg) {
          items.push({ line: li, addr: lc, kind: "arg", bytes: [ref(toks[0], li)] });
          lc += 1;
          pendingArg = null;
          return;
        }
        err(li, `unknown instruction "${toks[0]}" for ${isa.name}`);
        return;
      }
      if (pendingArg) err(pendingArg.line, `${pendingArg.mn} has no argument byte`);
      pendingArg = null;

      const operand = toks[1];
      let opcode = null;
      const bytes = [];
      if (isa.imm4[mn]) {
        const [base, lo, hi, def] = isa.imm4[mn];
        if (operand !== undefined && !NUM_RE.test(operand)) {
          bytes.push(ref(operand, li, { base, lo, hi, mn }));   // a label as the 4-bit operand
        } else {
          let n;
          if (operand !== undefined) n = parseNum(operand);
          else if (check !== null) n = check - base;
          else n = def;
          if (n === null || Number.isNaN(n) || n < lo || n > hi) { err(li, `${mn} needs an operand from ${lo} to ${hi}`); n = lo; }
          opcode = base + n;
          bytes.push(opcode);
        }
      } else {
        const [op, len] = isa.fixed[mn];
        opcode = op;
        bytes.push(op);
        if (mn === "CALL" && opts.isa !== "eater" && callMode === "jmp") {
          if (operand !== undefined) bytes.push(0x60, NUM_RE.test(operand) ? parseNum(operand) : ref(operand, li));
        } else if (len === 2) {
          if (operand !== undefined) bytes.push(NUM_RE.test(operand) ? parseNum(operand) : ref(operand, li));
          else pendingArg = { line: li, mn };
        } else if (operand !== undefined) {
          err(li, `${mn} takes no operand`);
        }
      }
      if (check !== null && opcode !== null && check !== opcode) {
        err(li, `listing says ${mn} is 0x${check.toString(16)}, but it assembles to 0x${opcode.toString(16)}`);
      }
      items.push({ line: li, addr: lc, kind: "op", mn, bytes });
      lc += bytes.length;
    });
    if (pendingArg) err(pendingArg.line, `${pendingArg.mn} has no argument byte`);

    const memory = new Array(memSize).fill(undefined);
    const lineOf = new Array(memSize).fill(-1);
    const kindOf = new Array(memSize).fill(null);
    const opStart = new Array(memSize).fill(-1);
    for (const it of items) {
      it.bytes.forEach((b, k) => {
        const addr = it.addr + k;
        if (addr >= memSize) { err(it.line, `program runs past 0x${(memSize - 1).toString(16)}`); return; }
        let v = b;
        if (typeof b === "object") {
          v = symbols[b.sym];
          if (v === undefined) { err(b.line, `unknown label "${b.sym}"`); v = 0; }
          if (b.base !== undefined) {
            if (v < b.lo || v > b.hi) err(b.line, `${b.mn} ${b.sym}: ${v} doesn't fit in 4 bits`);
            v = b.base + (v & 0x0f);
          }
        }
        if (memory[addr] !== undefined) err(it.line, `address 0x${addr.toString(16)} is written twice`);
        memory[addr] = v & 0xff;
        lineOf[addr] = it.line;
        kindOf[addr] = it.kind === "op" ? (k === 0 ? "op" : "arg") : it.kind;
        opStart[addr] = it.kind === "op" ? it.addr : (it.kind === "arg" ? -2 : -1);
      });
    }
    for (let a = 0; a < memSize; a++) {
      if (opStart[a] === -2) opStart[a] = a > 0 && opStart[a - 1] >= 0 ? opStart[a - 1] : -1;
    }
    return { memory, lineOf, kindOf, opStart, symbols, errors, meta, lines, items };
  }

  function parseExpect(text) {
    if (!text) return null;
    return text.split(/[\s,]+/).filter(Boolean).map(parseNum);
  }

  // opcode -> display name for one instruction set
  function opNames(isaName) {
    const isa = ISAS[isaName];
    const names = new Array(256).fill(null);
    for (const [mn, [code]] of Object.entries(isa.fixed)) names[code] = mn;
    for (const [mn, [base, lo, hi]] of Object.entries(isa.imm4)) {
      for (let n = lo; n <= hi; n++) if (!names[base + n]) names[base + n] = `${mn} ${n}`;
    }
    return names;
  }

  return {
    MACHINES, ISAS, SIGNAL_INFO, SHIFT_OPS, LOGIC_OPS,
    alu181, aluName, adder, CPU, assemble, parseExpect, opNames,
    bytesFromB64, wordsFromB64, loadVariant,
  };
});

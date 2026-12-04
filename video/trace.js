// Record every clock cycle of every program on every machine it lists, for the video renderer.
// Uses the same core (emulator/rmx_core.js) and data (dashboard/rmx_data.js) as the web page and run_tests.js,
// so the videos show exactly what the emulator does.
//
// Usage: node video/trace.js <out_dir> [machine:program ...]
// Writes <out_dir>/<machine>__<program>.json: metadata, the assembled listing, and one snapshot per clock cycle
// (registers + the combinational view of the step about to be clocked), packed as base64 typed arrays.
"use strict";
const fs = require("fs");
const path = require("path");
const RMX = require("../emulator/rmx_core.js");

const dataFile = path.join(__dirname, "..", "dashboard", "rmx_data.js");
const text = fs.readFileSync(dataFile, "utf8");
const DATA = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

const hex2 = (v) => "0x" + v.toString(16).padStart(2, "0").toUpperCase();

// Why a machine fails a program (shown on the end card of the broken runs).
const BROKEN_WHY = {
  h01: "The 2018 ROMs predate the stack fixes: CALL and RET don't keep the return address, and NOT, B_OUT, OUTI and CMP_NLD misbehave. H0.2 fixes them.",
  logisim8: "The ROM saved in sap1.circ had one wrong word: STA's last step read RAM into A instead of writing A to RAM, so nothing was ever stored. The repo now has the fix.",
};

const DRV = { A: 1, B: 2, IR: 4, ALU: 8, LOGIC: 16, PC: 32, RAM: 64, SP: 128 };
const LAT = { A: 1, B: 2, IR: 4, MAR: 8, SP: 16, OUT: 32, RAM: 64, FLAGS: 128, PCLOAD: 256, PCCOUNT: 512 };

function describe(cpu, def, v) {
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
  if (v.load) dst.push("PC (jump)");
  const src = v.drivers.map((d) => {
    if (d[0] === "LOGIC") return `LOGIC ${RMX.LOGIC_OPS[v.alu.lop]}`;
    if (d[0] === "ALU") return `ALU ${v.alu.adder !== undefined ? (v.alu.su ? "A-B" : "A+B") : v.alu.name}`;
    return d[0];
  }).join(" + ");
  if (src || dst.length) parts.push(`${src || "nothing"} ${hex2(v.bus)} → ${dst.join(", ") || "nobody"}`);
  if (cpu.has(w, "CE") && !v.load) parts.push("PC + 1");
  if (["J", "JZ", "JC", "JLZ"].some((n) => cpu.has(w, n)) && !v.load) parts.push("jump not taken");
  if (cpu.has(w, "FI")) parts.push(def.unit === "181" ? `flags ← S${v.alu.sign} C${v.alu.carry} Z${v.alu.zero}` : "flags ← from A");
  if (cpu.has(w, "TR")) parts.push("T-state reset");
  return parts.join(" · ") || "idle step";
}

function b64(typed) {
  return Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString("base64");
}

function trace(variant, prog) {
  const { def, roms } = RMX.loadVariant(variant);
  const asm = RMX.assemble(prog.source, { isa: prog.isa, call: variant.call, memSize: def.ramSize });
  if (asm.errors.length) throw new Error(`${variant.id}/${prog.id}: ${asm.errors.map((e) => e.text).join("; ")}`);
  const expect = RMX.parseExpect(asm.meta.expect);
  const halts = (asm.meta.halts || "no").toLowerCase() === "yes";
  const cpu = new RMX.CPU(def, roms);
  cpu.loadProgram(asm.memory);
  const broken = prog.broken.includes(variant.id);

  const snaps = [];
  const strings = [];
  const strIdx = new Map();
  const sid = (s) => {
    if (!strIdx.has(s)) { strIdx.set(s, strings.length); strings.push(s); }
    return strIdx.get(s);
  };
  const outputs = [];          // [snapshot index where the value is first shown, value]
  let stop = "limit";
  let firstBad = -1;           // index of the first wrong output
  let badSnap = -1;
  let longestGap = 0;
  let lastOutSnap = 0;
  const LIMIT = 3e6;

  for (;;) {
    const v = cpu.peek();
    const cw = v.cw;
    let drv = 0;
    for (const d of v.drivers) drv |= DRV[d[0]];
    let lat = 0;
    if (cpu.has(cw, "AI")) lat |= LAT.A;
    if (cpu.has(cw, "BI")) lat |= LAT.B;
    if (cpu.has(cw, "II")) lat |= LAT.IR;
    if (cpu.has(cw, "MI")) lat |= LAT.MAR;
    if (cpu.has(cw, "SPI")) lat |= LAT.SP;
    if (cpu.has(cw, "OI")) lat |= LAT.OUT;
    if (cpu.has(cw, "RI")) lat |= LAT.RAM;
    if (cpu.has(cw, "FI")) lat |= LAT.FLAGS;
    if (v.load) lat |= LAT.PCLOAD;
    else if (cpu.has(cw, "CE")) lat |= LAT.PCCOUNT;
    const sf = v.shownFlags || { s: 0, c: 0, z: 0 };
    const hlAddr = cpu.t === 0 && !cpu.halted ? cpu.pc : cpu.instrAddr;
    const reads = v.drivers.some((d) => d[0] === "RAM") || cpu.has(cw, "RI");
    const op = cpu.t < 2 && !cpu.halted ? cpu.ram[hlAddr] : cpu.ir;
    snaps.push({
      pc: cpu.pc, mar: cpu.mar, ir: cpu.ir, t: cpu.t, a: cpu.a, b: cpu.b, sp: cpu.sp, out: cpu.out,
      fl: (cpu.flags.s << 2) | (cpu.flags.c << 1) | cpu.flags.z, sfl: (sf.s << 2) | (sf.c << 1) | sf.z,
      halted: cpu.halted ? 1 : 0, cw, bus: v.bus, drv, lat, alu: v.alu.value & 0xff, ram: cpu.ram[cpu.mar],
      hl: hlAddr, rd: reads ? 1 : 0, nout: cpu.outputs.length, ninstr: cpu.instrCount, cycle: cpu.cycle,
      op, cap: sid(cpu.halted ? "halted" : describe(cpu, def, v)), aluname: sid(v.alu.name),
      conflict: v.drivers.length > 1 ? 1 : 0,
    });
    const k = snaps.length - 1;
    if (cpu.halted) { stop = "halted"; break; }
    const before = cpu.outputs.length;
    cpu.step();
    if (cpu.outputs.length > before) {
      const val = cpu.outputs[cpu.outputs.length - 1].value;
      const i = cpu.outputs.length - 1;
      outputs.push([k + 1, val]);
      longestGap = Math.max(longestGap, k + 1 - lastOutSnap);
      lastOutSnap = k + 1;
      if (expect && firstBad < 0 && (i >= expect.length ? halts : expect[i] !== val)) { firstBad = i; badSnap = k + 1; }
    }
    const n = cpu.outputs.length;
    // where the video ends
    if (cpu.halted) continue;                                   // record the halted snapshot next
    if (cpu.cycle >= LIMIT) { stop = "limit"; snaps.push(null); break; }
    // one pass only, never a second run through: a program with no outputs ends when it jumps back to its start
    if (!expect) {
      if (cpu.t === 0 && cpu.pc === 0 && cpu.instrCount > 0) { stop = "done"; snaps.push(null); break; }
      if (cpu.cycle >= 3000) { stop = "limit"; snaps.push(null); break; }
      continue;
    }
    if (firstBad >= 0) {
      // a wrong output: stop once that instruction finishes
      if (cpu.t === 0 || cpu.cycle >= badSnap + 20000) { stop = "wrong"; snaps.push(null); break; }
      continue;
    }
    if (!halts && n >= expect.length && cpu.t === 0) { stop = "done"; snaps.push(null); break; }
    // no output for a long time after a partial list: stuck
    if (n < expect.length && n > 0 && cpu.cycle - lastOutSnap > Math.max(4 * longestGap, 4000)) {
      stop = "stuck"; firstBad = n; badSnap = lastOutSnap; snaps.push(null); break;
    }
    if (n === 0 && cpu.cycle > 20000) { stop = "stuck"; firstBad = 0; badSnap = 0; snaps.push(null); break; }
  }
  // a null marks "record the final state": take one more snapshot without stepping
  if (snaps[snaps.length - 1] === null) {
    snaps.pop();
    const v = cpu.peek();
    const last = snaps[snaps.length - 1];
    snaps.push(Object.assign({}, last, {
      pc: cpu.pc, mar: cpu.mar, ir: cpu.ir, t: cpu.t, a: cpu.a, b: cpu.b, sp: cpu.sp, out: cpu.out,
      fl: (cpu.flags.s << 2) | (cpu.flags.c << 1) | cpu.flags.z, cw: v.cw, bus: v.bus, drv: 0, lat: 0,
      alu: v.alu.value & 0xff, ram: cpu.ram[cpu.mar], hl: cpu.t === 0 ? cpu.pc : cpu.instrAddr,
      rd: 0, nout: cpu.outputs.length, ninstr: cpu.instrCount, cycle: cpu.cycle, cap: sid("stopped"),
    }));
  }
  if (halts && expect && firstBad < 0 && cpu.outputs.length < expect.length) { firstBad = cpu.outputs.length; badSnap = snaps.length - 1; }

  const N = snaps.length;
  const col = (key, Arr) => { const a = new Arr(N); for (let i = 0; i < N; i++) a[i] = snaps[i][key]; return b64(a); };
  const names = RMX.opNames(def.isa);
  return {
    machine: { id: variant.id, name: variant.name, family: def.family, notes: variant.notes, signals: def.signals,
      groups: def.groups, width: def.width, addrBits: def.addrBits, hasSP: def.hasSP, hasFlags: def.hasFlags,
      unit: def.unit, tReset: def.tReset, aluTitle: def.aluTitle, ramSize: def.ramSize },
    program: { id: prog.id, file: prog.file, title: asm.meta.title || prog.id, display: asm.meta.display || "udec",
      expect, halts, broken, why: broken ? (BROKEN_WHY[variant.id] || "") : "" },
    result: { stop, firstBad, badSnap, cycles: cpu.cycle, instructions: cpu.instrCount, halted: cpu.halted,
      outputs: cpu.outputs.map((o) => o.value), warnings: cpu.warnings.length },
    listing: { lines: asm.lines, lineOf: asm.lineOf, kindOf: asm.kindOf, opStart: asm.opStart,
      memory: asm.memory.map((x) => (x === undefined ? null : x)) },
    opNames: names.map((n) => n || (def.family === "eater" ? "NOP" : "NOP (unused)")),
    strings,
    outputs,
    n: N,
    cols: {
      pc: col("pc", Uint8Array), mar: col("mar", Uint8Array), ir: col("ir", Uint8Array), t: col("t", Uint8Array),
      a: col("a", Uint8Array), b: col("b", Uint8Array), sp: col("sp", Uint8Array), out: col("out", Uint8Array),
      fl: col("fl", Uint8Array), sfl: col("sfl", Uint8Array), halted: col("halted", Uint8Array),
      cw: col("cw", Uint32Array), bus: col("bus", Uint8Array), drv: col("drv", Uint8Array), lat: col("lat", Uint16Array),
      alu: col("alu", Uint8Array), ram: col("ram", Uint8Array), hl: col("hl", Uint8Array), rd: col("rd", Uint8Array),
      nout: col("nout", Uint32Array), ninstr: col("ninstr", Uint32Array), cycle: col("cycle", Uint32Array),
      op: col("op", Uint8Array), cap: col("cap", Uint32Array), aluname: col("aluname", Uint32Array),
      conflict: col("conflict", Uint8Array),
    },
  };
}

const outDir = process.argv[2];
if (!outDir) { console.error("usage: node trace.js <out_dir> [machine:program ...]"); process.exit(2); }
const wanted = process.argv.slice(3);
fs.mkdirSync(outDir, { recursive: true });
for (const variant of DATA.machines) {
  for (const prog of DATA.programs.filter((p) => p.machines.includes(variant.id))) {
    const key = `${variant.id}:${prog.id}`;
    if (wanted.length && !wanted.includes(key)) continue;
    const tr = trace(variant, prog);
    const file = path.join(outDir, `${variant.id}__${prog.id}.json`);
    fs.writeFileSync(file, JSON.stringify(tr));
    const r = tr.result;
    console.log(`${key.padEnd(32)} ${String(tr.n).padStart(7)} snapshots  stop=${r.stop.padEnd(6)} outputs=${r.outputs.length}` +
      (r.firstBad >= 0 ? ` first wrong #${r.firstBad + 1}` : ""));
  }
}

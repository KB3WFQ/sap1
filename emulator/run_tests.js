// Headless test run: every program in programs/ on every ROM set.
// Usage: node run_tests.js [romset ...]   (romsets: as-built, working)
"use strict";
const fs = require("fs");
const path = require("path");
const RMX = require("./rmx_core.js");

const HERE = __dirname;
const ROM_SETS = {
  "as-built": { dir: path.join(HERE, "roms_as_built"), call: "direct", label: "H0.1 as built (GitHub master)" },
  working: { dir: path.join(HERE, "..", "hardware", "roms"), call: "jmp", label: "working copy (hardware/roms)" },
};

function loadRoms(dir) {
  const control = [1, 2, 3, 4].map((n) => fs.readFileSync(path.join(dir, `control_rom_${n}.bin`)));
  const shift = fs.readFileSync(path.join(dir, "bitshift_rom.bin"));
  return { control, shift };
}

function runProgram(roms, file, call) {
  const src = fs.readFileSync(file, "utf8");
  const asm = RMX.assemble(src, { call });
  if (asm.errors.length) {
    return { ok: false, detail: asm.errors.map((e) => `line ${e.line + 1}: ${e.text}`).join("; ") };
  }
  const expect = RMX.parseExpect(asm.meta.expect) || [];
  const halts = (asm.meta.halts || "no").toLowerCase() === "yes";
  const cpu = new RMX.CPU(roms);
  cpu.loadProgram(asm.memory);
  const res = cpu.run({ maxCycles: 3e6, outputs: halts ? Infinity : expect.length });
  const got = res.outputs;
  let firstBad = -1;
  for (let i = 0; i < expect.length; i++) if (got[i] !== expect[i]) { firstBad = i; break; }
  const extra = halts && got.length > expect.length;
  let ok = firstBad < 0 && !extra && (halts ? res.halted : got.length >= expect.length);
  const conflicts = cpu.warnings.length;
  let detail = `${res.cycles} cycles, ${cpu.instrCount} instructions`;
  if (firstBad >= 0) {
    detail += `; output #${firstBad + 1} is ${got[firstBad]}, expected ${expect[firstBad]}` +
      ` (got ${got.slice(0, firstBad + 3).join(" ")}${got.length > firstBad + 3 ? " ..." : ""})`;
  } else if (extra) {
    detail += `; extra output ${got.slice(expect.length).join(" ")}`;
  } else if (halts && !res.halted) {
    detail += "; never halted";
  }
  if (conflicts) {
    const first = cpu.warnings[0];
    detail += `; ${conflicts} warnings, first: ${first.text} (IR 0x${first.ir.toString(16)} T${first.t} at 0x${first.instrAddr.toString(16)})`;
    if (ok) ok = false;
  }
  return { ok, detail };
}

const wanted = process.argv.slice(2);
const sets = wanted.length ? wanted : Object.keys(ROM_SETS);
const progDir = path.join(HERE, "programs");
const programs = fs.readdirSync(progDir).filter((f) => f.endsWith(".rmx")).sort();
let failures = 0;
for (const name of sets) {
  const set = ROM_SETS[name];
  const roms = loadRoms(set.dir);
  console.log(`\n== ${name}: ${set.label}`);
  for (const p of programs) {
    const r = runProgram(roms, path.join(progDir, p), set.call);
    if (!r.ok) failures++;
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${p.padEnd(16)} ${r.detail}`);
  }
}
process.exitCode = failures ? 1 : 0;

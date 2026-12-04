// Headless test run: every program on every machine it lists (@machines), using the same
// dashboard/rmx_data.js the web page loads. Run emulator/build_web.py first.
// Usage: node run_tests.js [machine-id ...]
"use strict";
const fs = require("fs");
const path = require("path");
const RMX = require("./rmx_core.js");

const dataFile = path.join(__dirname, "..", "dashboard", "rmx_data.js");
const text = fs.readFileSync(dataFile, "utf8");
const DATA = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

function runOne(variant, prog) {
  const { def, roms } = RMX.loadVariant(variant);
  const asm = RMX.assemble(prog.source, { isa: prog.isa, call: variant.call, memSize: def.ramSize });
  if (asm.errors.length) return { ok: false, detail: asm.errors.map((e) => `line ${e.line + 1}: ${e.text}`).join("; ") };
  const expect = RMX.parseExpect(asm.meta.expect);
  const halts = (asm.meta.halts || "no").toLowerCase() === "yes";
  const cpu = new RMX.CPU(def, roms);
  cpu.loadProgram(asm.memory);
  const limit = expect ? 3e6 : 3000;
  const res = cpu.run({ maxCycles: limit, outputs: halts || !expect ? Infinity : expect.length });
  const got = res.outputs;
  let ok = true;
  let detail = `${res.cycles} cycles, ${cpu.instrCount} instructions`;
  if (expect) {
    let bad = -1;
    for (let i = 0; i < expect.length; i++) if (got[i] !== expect[i]) { bad = i; break; }
    if (bad >= 0) {
      ok = false;
      detail += `; output #${bad + 1} is ${got[bad]}, expected ${expect[bad]} (got ${got.slice(0, bad + 3).join(" ")}${got.length > bad + 3 ? " ..." : ""})`;
    } else if (halts && got.length > expect.length) {
      ok = false;
      detail += `; extra output ${got.slice(expect.length).join(" ")}`;
    }
  } else if (got.length) {
    detail += `; outputs ${got.slice(0, 8).join(" ")}`;
  }
  if (halts && !res.halted) { ok = false; detail += "; never halted"; }
  if (!halts && res.halted) { ok = false; detail += "; halted"; }
  if (cpu.warnings.length) {
    const w = cpu.warnings[0];
    ok = false;
    detail += `; ${cpu.warnings.length} warnings, first: ${w.text} (IR 0x${w.ir.toString(16)} T${w.t} at 0x${w.instrAddr.toString(16)})`;
  }
  return { ok, detail };
}

const wanted = process.argv.slice(2);
let unexpected = 0;
for (const variant of DATA.machines) {
  if (wanted.length && !wanted.includes(variant.id)) continue;
  console.log(`\n== ${variant.id}: ${variant.name}`);
  for (const prog of DATA.programs.filter((p) => p.machines.includes(variant.id))) {
    const r = runOne(variant, prog);
    const broken = prog.broken.includes(variant.id);
    let tag = r.ok ? "PASS" : "FAIL";
    if (broken) tag = r.ok ? "PASS (marked broken!)" : "FAIL (expected)";
    if (!r.ok && !broken) unexpected++;
    if (r.ok && broken) unexpected++;
    console.log(`${tag.padEnd(16)} ${prog.file.padEnd(22)} ${r.detail}`);
  }
}
console.log(unexpected ? `\n${unexpected} unexpected result(s)` : "\nall results as expected");
process.exitCode = unexpected ? 1 : 0;

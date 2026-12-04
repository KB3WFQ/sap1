# RMX emulator and dashboard

A clock-level model of the 8-bit breadboard computer, driven by its real control ROM images, and a static web front panel for it.

| Path | What |
|---|---|
| `emulator/rmx_core.js` | CPU model (bus, two 74LS181s, shift ROM, flags, jump logic, T-state counter) and the RMX assembler. Browser and Node. |
| `emulator/programs/*.rmx` | Fibonacci and primes (as listed in the videos), Collatz, a stack test, an H0.2 fixes test. Each has `@expect` outputs. |
| `emulator/run_tests.js` | Runs every program on both ROM sets. |
| `emulator/build_web.py` | Regenerates the ROMs, copies the core into `dashboard/`, writes `dashboard/rmx_data.js`. |
| `emulator/roms_as_built/` | The 2018 (H0.1) ROM images, as on GitHub. |
| `emulator/check_shipped_roms.py` | Re-runs a Python 2 ROM generator under Python 3 and compares it with the shipped `.bin`. |
| `dashboard/` | The web page. Static files only: open `index.html` from disk or copy the folder to any web server. |

## Use

```
python3 emulator/build_web.py              # after editing control_rom.py or a program
node emulator/run_tests.js                 # both ROM sets; H0.1 is expected to fail the stack tests
node emulator/run_tests.js working         # H0.2 only
```

Node is in the `devtools` conda env (`/home/robbie/miniforge3/envs/devtools/bin/node`).

Results on 2026-12-04: H0.1 runs Fibonacci and primes correctly, and fails Collatz and the stack test at the first CALL. H0.2 passes all five programs.

## Dashboard

- **Step clock** pulses the clock once; the panel shows the step about to be clocked: control word, bus, ALU output.
- Modules outlined orange drive the bus this step, green ones latch it.
- **Microcode** shows the current instruction's 8 steps. Clicking a cell toggles that bit in the browser's copy of the ROMs; **Export edits** prints the matching `control_rom.py` lines.
- The listing highlights the instruction being executed (yellow), its argument bytes (pale) and the byte RAM is reading (blue bar). Click a line number for a breakpoint.
- Programs can be edited, opened and downloaded as `.rmx`. Nothing leaves the browser.
- Link state: `index.html#program=collatz&microcode=h01&cycles=500&display=shex`.

## Assembler

It reads the hand-written listing format as is (`0x05: STA (0x03)` then `0x06: 0xf1`; `(label)` lines; `0xf0: name` variables) and checks every `(0x..)` opcode against the ISA. It also takes label style: `loop: A_OUT`, `STA tmp`, `CALL step`, `.org`, `.byte`. Comments: `//`, `;`, `#`. Metadata comments: `// @title:`, `// @expect:`, `// @halts:`, `// @display:`.

## Model assumptions (check against the board)

- Flags latch the ALU result of the same step. The board clocks the flags register on the falling edge; the results in the videos (Fibonacci stops at 89, primes) match this model.
- The carry flag stores the 74LS181 carry-out pin (low on a carry) by default. A dashboard option switches to the true carry. No bundled program uses JC or JNC.
- Shift ops take the carry from bit 7 (left) or bit 0 (right). L = 111 is treated as left.
- A T-state-reset step uses one clock cycle.

## The CALL decision

With 8 T-states, 6 are free after the fetch. A 2-byte CALL that keeps A needs 7 steps (save A, SP to A, SP - 1, push PC, restore A, fetch the target, jump), because SP arithmetic goes through the ALU and needs SP in A. H0.2 therefore makes CALL 3 bytes (`0x90, 0x60, target`). A hardware revision could restore a 2-byte CALL by either:
- using 16 T-states (the T counter's fourth bit plus 28C64 control ROMs), or
- making SP an up/down counter (74LS193 pair), so push, pop, call and return don't need the ALU.

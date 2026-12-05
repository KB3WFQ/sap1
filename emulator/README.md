# RMX emulator and dashboard

Clock-level models of every machine in this repo, each driven by its own control ROM contents, and a static web front panel that switches between them.

| Path | What |
|---|---|
| `emulator/rmx_core.js` | The machines (bus, ALU, flags, jump logic, T-state counter per design) and their assemblers. Browser and Node. |
| `emulator/programs/*.rmx` | Programs with `@isa`, `@machines`, `@broken-on` and `@expect` metadata. |
| `emulator/run_tests.js` | Runs every program on every machine it lists, using the same `dashboard/rmx_data.js` the page loads. |
| `emulator/build_web.py` | Regenerates the hardware ROMs, reads the Logisim ROMs out of the `.circ` files, copies the core into `dashboard/`, writes `dashboard/rmx_data.js`. |
| `emulator/roms_as_built/` | The 2018 (H0.1) hardware ROM images, as on GitHub. |
| `emulator/check_shipped_roms.py` | Re-runs a Python 2 ROM generator under Python 3 and compares it with the shipped `.bin`. |
| `emulator/tools/circ_summary.py`, `circ_region.py` | Read a Logisim `.circ`: component list, tunnels, and the wiring inside a box. |
| `dashboard/` | The web page. Static files only: open `index.html` from disk or copy the folder to any web server. |

## Machines

| Machine | Source | What it is |
|---|---|---|
| Hardware, H0.2 | `hardware/roms/control_rom.py` | The breadboard computer with the fixed microcode. |
| Hardware, H0.1 | `emulator/roms_as_built/` | The same board with the 2018 ROMs. |
| Logisim 8-bit | `logisim/sap1/sap1.circ` (checked against `instruction_rom.py`) | The Logisim design the hardware grew from. |
| Logisim 8-bit, ROM before the STA fix | `emulator/roms_as_built/logisim8_instruction_rom_before_sta_fix.rom` | The same circuit with the instruction ROM as saved before 2026-12-04. |
| Logisim Ben Eater + JLZ | `logisim/sap1_ben_eater/sap1_ben_eater.circ` | Ben Eater's SAP-1. `sap1_16_byte_ram.circ` and its folder are byte-identical. |

What the circuits showed (traced with the tools above):

- **Ben Eater + JLZ:** 16 bytes of RAM, 4-bit PC and MAR, 4-bit opcodes (ROM address = opcode nibble × T-state), adder + SU inverter, no flags register. The control line called JC selects A bit 7 as the jump condition: the README's "JLZ added". The T-state decoder clears the counter at T5, so instructions are 5 steps.
- **Logisim 8-bit:** 24-bit control word, adder + SU, and two logic ROMs addressed by the op (L2..L0) plus a nibble of A and of B: AND/OR/XOR per nibble, and NOT/SHL/SHR/SAR on the whole of A. The S/C/Z register latches on the falling edge from the A register (S = A bit 7, Z = A is 0). An 8-way mux on the op picks the carry: the adder's carry, A bit 7 for SHL, A bit 0 for SHR/SAR. AND/OR/XOR/NOT leave that input unconnected. TR clears the T counter at once.
- **The saved `sap1.circ` ROM differed from `instruction_rom.py` in one word (fixed 2026-12-04):** STA's T5 was `RO + AI + CE` (`120800`) instead of `RI + AO + CE` (`210800`), so in the saved circuit STA read RAM into A instead of writing it. `instruction_rom.rom` had the same word. Both now match the generator; the old ROM is kept in `emulator/roms_as_built/` so the dashboard can still show the bug. Every other ROM in both circuits matches its generator and its `.rom` file.
- The hardware's Fibonacci and primes listings run unchanged on the Logisim 8-bit design (with the generator's ROM), in fewer clock cycles.

## Use

```
python3 emulator/build_web.py              # after editing a ROM generator or a program
node emulator/run_tests.js                 # every machine; results marked @broken-on are expected to fail
node emulator/run_tests.js h02 eater       # some machines only
```

Any recent Node runs them (no packages needed).

Results on 2026-12-04: every result as expected. H0.2 passes all 5 hardware programs. H0.1 fails only the stack and fixes tests. The Logisim 8-bit design passes Fibonacci, primes, the SAR test and the blinky, and fails Fibonacci and primes with the ROM from before the STA fix. The Ben Eater design passes its 5 programs.

## Dashboard

Live at **[r3radioresearch.com/sap1](https://r3radioresearch.com/sap1/)** (the files in `dashboard/`, served as they are).

- **Machine** picks the design; the board, control word, microcode grid, memory map and program list follow it.
- **Step clock** pulses the clock once; the panel shows the step about to be clocked: control word, bus, ALU output.
- Modules outlined orange drive the bus this step, green ones latch it.
- **Microcode** shows the current instruction's 8 steps. Clicking a cell toggles that bit in the browser's copy of the ROM; **Export edits** prints lines for that machine's generator.
- The listing highlights the instruction being executed (yellow), its argument bytes (pale) and the byte RAM is reading (blue bar). Click a line number for a breakpoint.
- Programs can be edited, opened and downloaded as `.rmx`. Nothing leaves the browser.
- Link state: `index.html#machine=eater&program=eater_multiply&cycles=50&display=shex`. A link that names a program starts running at once (as the videos do); one with `cycles=` stops at that cycle. `run=0` keeps any link stopped, `run=1` runs even after `cycles=`.
- Sound: a tick on every clock pulse (the videos' tick), a buzz above 100 Hz. **Mute** or M turns it off. Browsers keep it silent until the first click or key press.
- The listing's bytes column is as wide as the program's longest line (H0.2's `CALL` is 3 bytes).

## Assembler

Each program names its instruction set with `@isa`: `rmx` (hardware), `logisim8`, or `eater`. The assembler reads the hand-written listing format as is (`0x05: STA (0x03)` then `0x06: 0xf1`; `(label)` lines; `0xf0: name` variables) and checks every `(0x..)` opcode. It also takes label style: `loop: A_OUT`, `STA tmp`, `CALL step`, `.org`, `.byte`. Comments: `//`, `;`, `#`. Metadata: `@title`, `@isa`, `@machines`, `@broken-on`, `@expect`, `@halts`, `@display`.

## Model assumptions (check against the board)

- Hardware: flags latch the ALU result of the same step. The board clocks the flags register on the falling edge; the results in the videos (Fibonacci stops at 89, primes) match this model.
- Hardware: the carry flag stores the 74LS181 carry-out pin (low on a carry) by default; a dashboard option switches to the true carry. Shift ops take the carry from bit 7 (left) or bit 0 (right).
- Hardware: a T-state-reset step uses one clock cycle.

## The CALL decision

With 8 T-states, 6 are free after the fetch. A 2-byte CALL that keeps A needs 7 steps (save A, SP to A, SP - 1, push PC, restore A, fetch the target, jump), because SP arithmetic goes through the ALU and needs SP in A. H0.2 therefore makes CALL 3 bytes (`0x90, 0x60, target`). A hardware revision could restore a 2-byte CALL by either:
- using 16 T-states (the T counter's fourth bit plus 28C64 control ROMs), or
- making SP an up/down counter (74LS193 pair), so push, pop, call and return don't need the ALU.

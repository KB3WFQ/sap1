"""Display names for the YouTube videos: Title Case titles, playlists and one-line descriptions."""

# machine id -> (playlist title, short name for video titles, playlist description)
MACHINES = {
    "h02": ("8-Bit Breadboard Computer: H0.2 Microcode",
            "8-Bit Breadboard CPU, H0.2 Microcode",
            "The 8-bit breadboard computer with the fixed H0.2 control ROMs: four 28C16 EEPROMs (a 32-bit control "
            "word), two 74LS181 ALUs plus a shift ROM, a stack pointer and S/C/Z flags. CALL and RET keep the return "
            "address, so the stack programs work."),
    "h01": ("8-Bit Breadboard Computer: Original 2018 ROMs (H0.1)",
            "8-Bit Breadboard CPU, 2018 ROMs (H0.1)",
            "The same breadboard computer with the control ROMs as built in 2018 (H0.1). Fibonacci and the prime "
            "generator run fine; the stack programs show what was broken: CALL and RET lose the return address, "
            "and NOT, B_OUT, OUTI and CMP_NLD misbehave."),
    "logisim8gen": ("Logisim 8-Bit Design",
                    "Logisim 8-Bit Design",
                    "The Logisim design the breadboard computer grew from: 8-bit opcodes, a 24-bit control word, an "
                    "adder plus two logic ROMs, and S/C/Z flags. Its instruction ROM matches its Python generator "
                    "word for word. The hardware's Fibonacci and prime listings run on it unchanged."),
    "logisim8": ("Logisim 8-Bit Design (ROM Before the STA Fix)",
                 "Logisim 8-Bit Design, ROM Before the STA Fix",
                 "The same Logisim circuit with the instruction ROM as it was saved in sap1.circ before the fix. One "
                 "word differed from the generator: STA's last step read RAM into A instead of writing A to RAM, so "
                 "any program that stores a value goes wrong. The repo now has the fix."),
    "eater": ("Ben Eater SAP-1 in Logisim (+JLZ)",
              "Ben Eater SAP-1 + JLZ (Logisim)",
              "A Logisim build of Ben Eater's SAP-1: 4-bit opcodes, 16 bytes of RAM, an 8-bit adder and no flags "
              "register. Its conditional jump (JLZ, wired as JC) jumps when A bit 7 is set."),
}

MACHINE_ORDER = ["h02", "h01", "logisim8gen", "logisim8", "eater"]

# program id -> (Title Case title, one-sentence description)
PROGRAMS = {
    "fibonacci": ("Fibonacci Series",
                  "Prints the Fibonacci series 0, 1, 1, 2 ... 89, then the sign flag comes on at 144 and JLZ starts "
                  "it over. This is the listing from the July 2018 video."),
    "primes": ("Prime Number Generator",
               "Tests every odd number by trial division (the modulo is repeated subtraction) and prints the primes "
               "from 2 to 127, then starts over. This is the program from the May 2020 video."),
    "collatz": ("Collatz Conjecture (3n + 1) With the Stack",
                "Prints the Collatz sequence from 7 while pushing every term, shows how deep the stack got, then "
                "pops the terms back out in reverse and halts. It uses LSPN, PSH, POP, SP_OUT, and CALL and RET two "
                "levels deep."),
    "stack_test": ("Stack Instruction Test",
                   "One check per output for LSP, LSPN, PSH, POP, PEEK, SP_OUT, CALL and RET; a wrong value points "
                   "at the instruction that failed."),
    "isa_fixes_test": ("H0.2 Instruction Fixes Test",
                       "Checks the five instructions the H0.2 microcode fixed: NOT, B_OUT, OUTI, CMPI 14 and "
                       "CMP_NLD."),
    "l8_sar_test": ("Arithmetic Shift Right Test",
                    "Shifts 0x80 right with SAR until the carry comes on, printing each step: 192, 224, 240 ... 255, "
                    "then starts over. SAR keeps the sign bit, so the ones fill in from the left."),
    "l8_blinky": ("Bus Blinky",
                  "Loads 0xAA, then NOT drives 0x55 onto the bus for one step, over and over. Nothing is output; "
                  "watch the bus LEDs."),
    "eater_first": ("First Program (0xAA + 0x55 = 255)",
                    "Loads 0xAA, adds 0x55 and outputs 255: the first program from the Ben Eater design's folder."),
    "eater_42": ("28 + 14 = 42", "Loads 28, adds 14 and outputs 42."),
    "eater_count_by_3": ("Count by 3", "Adds 3 over and over and outputs every step: 3, 6, 9 ..."),
    "eater_fibonacci": ("Fibonacci Series (Modulo 256)",
                        "The Fibonacci series with the same add-then-subtract trick as the hardware version. With "
                        "no sign flag to stop it at 89, it carries on modulo 256: 144, 233, 121, 98 ..."),
    "eater_multiply": ("Multiply 3 x 4 by Repeated Addition",
                       "Multiplies 3 by 4 by adding 3 four times, counting the second argument down until it goes "
                       "negative, then outputs 12 and halts."),
}

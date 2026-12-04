"""Control ROM generator for the 8-bit breadboard computer, RMX version H0.2.

Writes control_rom_1.bin .. control_rom_4.bin (one 28C16 each) next to this file.
ROM address = instruction byte << 3 | T-state; ROM n holds control-word byte n - 1.

Changes from H0.1 (the 2018 ROMs), each checked in the emulator (../../emulator):
  - Python 3: the ROMs are written as bytes. The Python 2 version wrote chr() in
    text mode, which Python 3 turns into UTF-8 and corrupts every byte >= 0x80.
  - CALL (0x90) now works and keeps A. Its 6 free T-states can't fit a full
    2-byte call (save A, SP - 1, push, restore A, fetch target, jump = 7 steps),
    so CALL pushes the address of the instruction after it and that instruction
    is a JMP to the subroutine: CALL target assembles to 0x90, 0x60, target.
    H0.1 never decremented SP (it overwrote the top of the stack) and jumped to
    the byte stored AT the target address instead of to the target.
  - RET (0x91) increments SP (H0.1 decremented it) and returns past that JMP.
    A is kept, so a subroutine can return a value in A.
  - NOT (0x40) and CMP_NLD (0xf1) no longer assert CE: they have no argument
    byte, so CE made them skip the next instruction.
  - B_OUT (0xe1) outputs B (H0.1 output A).
  - OUTI (0xd0-0xdf) asserts OI instead of CE, and covers 0xdf.
  - CMPI covers 0x70-0x7e as documented (H0.1 stopped at 0x7d).
Stack convention (unchanged): PSH pre-decrements SP, POP post-increments it, so
SP points at the top item and the stack grows down. PSH, CALL and RET overwrite B.
"""
import pathlib

# rom1 control bits
OI = 1 # output register In
BI = 1 << 1 # B register In
BO = 1 << 2 # B register Out
AI = 1 << 3 # A register In
AO = 1 << 4 # A register Out
II = 1 << 5 # Instruction Register In
IO = 1 << 6 # Instruction Register Out (4 LSB Only)
EO = 1 << 7 # ALU Out

# rom2 control bits
M = 1 << 8 # 74ls181 ALU Mode Select
S0 = 1 << 9 # 74ls181 ALU S0
S1 = 1 << 10 # 74ls181 ALU S1
S2 = 1 << 11 # 74ls181 ALU S2
S3 = 1 << 12 # 74ls181 ALU S3
L0 = 1 << 13 # Bit Shift Rom Input 0
L1 = 1 << 14 # Bit Shift Rom Input 1
L2 = 1 << 15 # Bit Shift Rom Input 2

# rom3 control bits
J = 1 << 16 # Unconditional Jump
JZ = 1 << 17 # Jump Zero Flag
JC = 1 << 18 # Jump Carry Flag
JLZ = 1 << 19 # Jump Less than Zero Flag
CO = 1 << 20 # Counter Out
CE = 1 << 21 # Count Enable
RI = 1 << 22 # RAM In
RO = 1 << 23 # RAM Out

# rom4 control bits
MI = 1 << 24 # Memory Register in
SPI = 1 << 25 # Stack Pointer In
SPO = 1 << 26 # Stack Pointer Out
Cn = 1 << 27 # ALU Carry In
INV = 1 << 28 # Flag Invert Action
FI = 1 << 29 # Flags Register Input
TR = 1 << 30 # T-State Reset
HLT = 1 << 31 # Halt and Catch Fire

# ALU shorthands (74LS181, active-high data; the Cn pin is active-low)
ALU_A_MINUS_1 = Cn + S3 + S2 + S1 + S0 # S=1111, M=0, Cn high: A - 1
ALU_A_PLUS_1 = 0 # S=0000, M=0, Cn low (carry in): A + 1


def build():
	# initialize rom instruction array
	instructions = [[0 for i in range(0,8)] for j in range(0, 256)]

	# make fetch cycle for all instructions
	for instr in instructions:
		instr[0] = CO + MI
		instr[1] = RO + II + CE

	# this is where the fun begins...

	# NOP-0x00

	# memory operations
	#################################################

	# LDA-0x01
	instructions[1][2] = MI + CO
	instructions[1][3] = MI + RO
	instructions[1][4] = RO + AI + CE
	instructions[1][5] = TR

	# LDAI-0x10->1f
	for i in range(0, 16):
		instructions[0x10+i][2] = IO + AI
		instructions[0x10+i][3] = TR

	# LDAN-0x02
	instructions[2][2] = MI + CO
	instructions[2][3] = RO + AI + CE
	instructions[2][4] = TR

	# STA-0x03
	instructions[0x3][2] = MI + CO
	instructions[0x3][3] = MI + RO
	instructions[0x3][4] = RI + AO + CE
	instructions[0x3][5] = TR


	# arithmetic operators
	#################################################

	# ADD-0x20
	instructions[0x20][2] = MI + CO
	instructions[0x20][3] = MI + RO
	instructions[0x20][4] = RO + BI
	instructions[0x20][5] = EO + AI + S3 + S0 + Cn + CE + FI # CN,S3,S0 -> S=0010, Cn=1, M=0 -> 74ls181 A plus B
	instructions[0x20][6] = TR

	# INC- 0x21->0x2e
	for i in range(0, 0xe):
		instructions[0x21+i][2] = IO + BI
		instructions[0x21+i][3] = EO + AI + S3 + S0 + Cn + FI # CN,S3,S0 -> S=0010, Cn=1, M=0 -> 74ls181 A plus B
		instructions[0x21+i][4] = TR

	# ADDN-0x2f
	instructions[0x2f][2] = MI + CO
	instructions[0x2f][3] = RO + BI
	instructions[0x2f][4] = EO + AI + S3 + S0 + Cn + CE + FI # CN,S3,S0 -> S=0010, Cn=1, M=0 -> 74ls181 A plus B
	instructions[0x2f][5] = TR

	# SUB-0x30
	instructions[0x30][2] = MI + CO
	instructions[0x30][3] = MI + RO
	instructions[0x30][4] = RO + BI
	instructions[0x30][5] = EO + AI + S2 + S1 + CE + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
	instructions[0x30][6] = TR

	# DEC- 0x31->0x3e
	for i in range(0, 0xe):
		instructions[0x31+i][2] = IO + BI
		instructions[0x31+i][3] = EO + AI + S2 + S1 + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
		instructions[0x31+i][4] = TR

	# SUBN-0x3f (T3 is an idle step, kept as in H0.1)
	instructions[0x3f][2] = MI + CO
	instructions[0x3f][4] = RO + BI
	instructions[0x3f][5] = EO + AI + S2 + S1 + CE + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
	instructions[0x3f][6] = TR

	# Logical Operators
	#################################################

	# NOT-0x40 (H0.2: no CE, NOT has no argument byte)
	instructions[0x40][2] = EO + Cn + M + AI + FI # M,Cn -> S=0000, Cn=1, M=1 -> 74ls181 !A
	instructions[0x40][3] = TR

	# AND-0x41
	instructions[0x41][2] = MI + CO
	instructions[0x41][3] = RO + MI
	instructions[0x41][4] = RO + BI
	instructions[0x41][5] = EO + AI + S3 + S1 + S0 + M + Cn + CE + FI # S3,S1,S0,M,Cn -> S=1011, Cn=1, M=1 -> 74ls181 AB
	instructions[0x41][6] = TR

	# ANDN-0x42
	instructions[0x42][2] = MI + CO
	instructions[0x42][3] = RO + BI
	instructions[0x42][4] = EO + AI + S3 + S1 + S0 + M + Cn + CE + FI # S3,S1,S0,M,Cn -> S=1011, Cn=1, M=1 -> 74ls181 AB
	instructions[0x42][5] = TR

	# OR- 0x43
	instructions[0x43][2] = MI + CO
	instructions[0x43][3] = RO + MI
	instructions[0x43][4] = RO + BI
	instructions[0x43][5] = EO + AI + S0 + Cn + CE + FI # S0,Cn -> S=0001, Cn=1, M=0 -> 74ls181 A + B
	instructions[0x43][6] = TR

	# ORN- 0x44
	instructions[0x44][2] = MI + CO
	instructions[0x44][3] = RO + BI
	instructions[0x44][4] = EO + AI + S0 + Cn + CE + FI # S0,Cn -> S=0001, Cn=1, M=0 -> 74ls181 A + B
	instructions[0x44][5] = TR

	# XOR- 0x45
	instructions[0x45][2] = MI + CO
	instructions[0x45][3] = RO + MI
	instructions[0x45][4] = RO + BI
	instructions[0x45][5] = EO + AI + S2 + S1 + Cn + M + CE + FI # S2,S1,Cn,M -> S=0110, Cn=1, M=1 -> 74ls181 A xor B
	instructions[0x45][6] = TR

	# XORN- 0x46
	instructions[0x46][2] = MI + CO
	instructions[0x46][3] = RO + BI
	instructions[0x46][4] = EO + AI + S2 + S1 + Cn + M + CE + FI
	instructions[0x46][5] = TR

	# SHL-0x47
	instructions[0x47][2] = EO + AI + L0 + M + FI
	instructions[0x47][3] = TR

	# SHR-0x48
	instructions[0x48][2] = EO + AI + L1 + FI
	instructions[0x48][3] = TR

	# ROL-0x49
	instructions[0x49][2] = EO + AI + L1 + L0 + FI
	instructions[0x49][3] = TR

	# ROR-0x4a
	instructions[0x4a][2] = EO + AI + L2 + FI
	instructions[0x4a][3] = TR

	# SAL-0x4b
	instructions[0x4b][2] = EO + AI + L2 + L0 + FI
	instructions[0x4b][3] = TR

	# SAR-0x4c
	instructions[0x4c][2] = EO + AI + L2 + L1 + FI
	instructions[0x4c][3] = TR

	# Jump Instructions
	#################################################

	# JMP-0x60
	instructions[0x60][2] = MI + CO
	instructions[0x60][3] = RO + J + CE
	instructions[0x60][4] = TR

	# JLZ-0x61
	instructions[0x61][2] = MI + CO
	instructions[0x61][3] = RO + JLZ + CE
	instructions[0x61][4] = TR

	# JGZ-0x62
	instructions[0x62][2] = MI + CO
	instructions[0x62][3] = RO + JLZ + INV + CE
	instructions[0x62][4] = TR

	# JC-0x63
	instructions[0x63][2] = MI + CO
	instructions[0x63][3] = RO + JC + CE
	instructions[0x63][4] = TR

	# JNC-0x64
	instructions[0x64][2] = MI + CO
	instructions[0x64][3] = RO + JC + INV + CE
	instructions[0x64][4] = TR

	# JZ-0x65
	instructions[0x65][2] = MI + CO
	instructions[0x65][3] = RO + JZ + CE
	instructions[0x65][4] = TR

	# JNZ-0x66
	instructions[0x66][2] = MI + CO
	instructions[0x66][3] = RO + JZ + INV + CE
	instructions[0x66][4] = TR

	# Comparison Instructions
	#############################################

	# CMP-0x07
	instructions[0x07][2] = MI + CO
	instructions[0x07][3] = MI + RO
	instructions[0x07][4] = RO + BI
	instructions[0x07][5] = EO + S2 + S1 + CE + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
	instructions[0x07][6] = TR

	# CMPI-0x70->0x7e (H0.2: includes 0x7e)
	for i in range(0, 0xf):
		instructions[0x70+i][2] = IO + BI
		instructions[0x70+i][3] = EO + S2 + S1 + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
		instructions[0x70+i][4] = TR

	# CMPN-0x7f (T3 is an idle step, kept as in H0.1)
	instructions[0x7f][2] = MI + CO
	instructions[0x7f][4] = RO + BI
	instructions[0x7f][5] = EO + S2 + S1 + CE + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
	instructions[0x7f][6] = TR

	# CMP_NLD-0xf1 (H0.2: no CE, no argument byte)
	instructions[0xf1][2] = EO + S2 + S1 + FI # S2,S1 -> S=0110, Cn=0, M=0 -> 74ls181 A minus B
	instructions[0xf1][3] = TR

	# Stack Operations
	# SP points at the top item; the stack grows toward 0x00.
	#############################

	# LSP-0x80
	instructions[0x80][2] = MI + CO
	instructions[0x80][3] = MI + RO
	instructions[0x80][4] = RO + SPI + CE
	instructions[0x80][5] = TR

	# LSPN-0x81
	instructions[0x81][2] = MI + CO
	instructions[0x81][3] = RO + SPI + CE
	instructions[0x81][4] = TR

	# PSH-0x82: SP = SP - 1, RAM[SP] = A (B is left holding A)
	instructions[0x82][2] = AO + BI
	instructions[0x82][3] = SPO + AI
	instructions[0x82][4] = EO + ALU_A_MINUS_1 + SPI # decrement stack pointer by 1
	instructions[0x82][5] = SPO + MI
	instructions[0x82][6] = BO + RI + AI
	instructions[0x82][7] = TR

	# POP-0x83: A = RAM[SP], SP = SP + 1
	instructions[0x83][2] = SPO + MI + AI
	instructions[0x83][3] = EO + ALU_A_PLUS_1 + SPI # increment stack pointer
	instructions[0x83][4] = RO + AI
	instructions[0x83][5] = TR

	# PEEK-0x84
	instructions[0x84][2] = SPO + MI
	instructions[0x84][3] = RO + AI
	instructions[0x84][4] = TR

	# CALL-0x90 (H0.2): push the address of the next instruction, which is
	# JMP target (0x60, target). A is kept; B is left holding A.
	instructions[0x90][2] = AO + BI                          # save A in B
	instructions[0x90][3] = SPO + AI                         # A = SP
	instructions[0x90][4] = EO + ALU_A_MINUS_1 + SPI + MI    # SP = MAR = SP - 1
	instructions[0x90][5] = CO + RI                          # RAM[SP] = PC (address of the JMP)
	instructions[0x90][6] = BO + AI                          # restore A
	instructions[0x90][7] = TR

	# RET-0x91 (H0.2): PC = RAM[SP] + 2 (past the JMP), SP = SP + 1.
	# A is kept (return values); B is left holding A.
	instructions[0x91][2] = SPO + MI                         # MAR = SP
	instructions[0x91][3] = RO + J                           # PC = return address (the JMP)
	instructions[0x91][4] = AO + BI + CE                     # save A in B; PC + 1
	instructions[0x91][5] = SPO + AI + CE                    # A = SP; PC + 1 (past the JMP's argument)
	instructions[0x91][6] = EO + ALU_A_PLUS_1 + SPI          # SP = SP + 1
	instructions[0x91][7] = BO + AI                          # restore A (T-state wraps to 0)

	# Output Instructions
	#############################

	# A_OUT-0xe0
	instructions[0xe0][2] = AO + OI
	instructions[0xe0][3] = TR

	# B_OUT-0xe1 (H0.2: B, not A)
	instructions[0xe1][2] = BO + OI
	instructions[0xe1][3] = TR

	# SP_OUT-0xe2
	instructions[0xe2][2] = SPO + OI
	instructions[0xe2][3] = TR

	# OUT-0x0d
	instructions[0x0d][2] = MI + CO
	instructions[0x0d][3] = MI + RO
	instructions[0x0d][4] = RO + OI + CE
	instructions[0x0d][5] = TR

	# OUTI-0xd0->0xdf (H0.2: OI instead of CE, all 16)
	for i in range(0, 0x10):
		instructions[0xd0+i][2] = IO + OI
		instructions[0xd0+i][3] = TR

	# OUTN-0x0e
	instructions[0x0e][2] = MI + CO
	instructions[0x0e][3] = RO + OI + CE
	instructions[0x0e][4] = TR

	#############################################

	# HLT-0xff
	instructions[0xff][2] = HLT

	return instructions


def rom_images(instructions):
	"""The four ROM images as bytes, ROM 1 first."""
	images = [bytearray(), bytearray(), bytearray(), bytearray()]
	for instr in instructions:
		for microcode in instr:
			for k in range(4):
				images[k].append((microcode >> (8 * k)) & 0xff)
	return [bytes(img) for img in images]


def write_roms(out_dir=None):
	out_dir = pathlib.Path(out_dir) if out_dir else pathlib.Path(__file__).resolve().parent
	for k, img in enumerate(rom_images(build())):
		(out_dir / f"control_rom_{k + 1}.bin").write_bytes(img)


if __name__ == "__main__":
	write_roms()

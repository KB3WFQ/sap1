"""Bit-shift ROM generator (Python 3). Writes bitshift_rom.bin next to this file.

Address = L2 L1 L0 << 8 | A. The output is identical to the 2018 Python 2
version; only the file handling changed (bytes instead of chr() in text mode).
"""
import pathlib


def image():
	rom = bytearray()

	# Output Disabled (NOP)
	# LOP=000
	rom += bytes(256)

	# Logical Left Shift (SHL)
	# LOP=001
	rom += bytes((i << 1) % 256 for i in range(256))

	# Logical Right Shift (SHR)
	# LOP=010
	rom += bytes(i >> 1 for i in range(256))

	# Rotate Left (ROL)
	# LOP=011
	rom += bytes((i << 1) % 256 + 1 if i & 128 == 128 else (i << 1) % 256 for i in range(256))

	# Rotate Right (ROR)
	# LOP=100
	rom += bytes(i >> 1 if i & 1 == 0 else (i >> 1) + 128 for i in range(256))

	# Arithmetic Shift Left (SAL)
	# note: same as SHL
	# LOP=101
	rom += bytes((i << 1) % 256 for i in range(256))

	# Arithmetic Shift Right (SAR)
	# LOP=110
	rom += bytes((i >> 1) if i < 128 else (128 + (i >> 1)) for i in range(256))

	# NOP
	# LOP=111
	rom += bytes(256)
	return bytes(rom)


if __name__ == "__main__":
	(pathlib.Path(__file__).resolve().parent / "bitshift_rom.bin").write_bytes(image())

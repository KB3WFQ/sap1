# 8 Bit Breadboard Computer (SAP-1)
The Model and Software Supporting my implementations of the SAP-1 Computer Architecture as inspired by Ben Eater in both logisim and TTL hardware logic.

## Try It in Your Browser:
**[r3radioresearch.com/sap1](https://r3radioresearch.com/sap1/)** runs this computer clock by clock from its real control ROMs: the breadboard hardware with the 2018 (H0.1) or fixed (H0.2) microcode, the Logisim designs, and Ben Eater's SAP-1. Step the clock, watch the bus and the microcode, flip ROM bits, or write your own programs. Everything runs in your browser; nothing is sent anywhere.

[![The emulator running Collatz (3n + 1) on the H0.2 hardware, two subroutine calls deep](images/emulator.png)](https://r3radioresearch.com/sap1/#machine=h02&program=collatz)

A link can open a program already running, e.g. [Collatz on the H0.2 hardware](https://r3radioresearch.com/sap1/#machine=h02&program=collatz). The page is the [`dashboard/`](dashboard/) folder; see [`emulator/README.md`](emulator/README.md).

## Hardware Design:
![https://github.com/MeadeRobert/sap1/blob/master/images/hardware.jpg](https://github.com/MeadeRobert/sap1/blob/master/images/hardware.jpg)
### [Youtube Design Overview Video](https://www.youtube.com/watch?v=9Msc9BiX_9E)

## 8-Bit Computer Assembly RMX (Robert Meade Assembly)
### [Version H0.1 (Hardware 0.1)](https://github.com/MeadeRobert/sap1/blob/master/hardware/documentation/assembly.md) - Currently Running on the Hardware Implementation

## Current Logisim Design:
![https://github.com/MeadeRobert/sap1/blob/master/images/sar_test_0.PNG](https://github.com/MeadeRobert/sap1/blob/master/images/sar_test_0.PNG)

## Ben Eater's Design with JLZ instruction added:
![https://github.com/MeadeRobert/sap1/blob/master/images/fibonacci_0.PNG](https://github.com/MeadeRobert/sap1/blob/master/images/fibonacci_0.PNG)


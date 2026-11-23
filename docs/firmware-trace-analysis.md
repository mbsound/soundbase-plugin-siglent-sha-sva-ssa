# SHA850A 1.8R10 trace query analysis

This note records a static inspection of the firmware update supplied with this
project. It does not replace a test on an analyzer.

## Input and method

- Update file: `SHA850A_V1.8R10.r1.ADS`, SHA-256
  `52eca88d85e4f4a9c0979b2c3fd0c77fc373b1a3509691c25434fccffb6862bd`.
- Decoded with the community [Siglent ADS format decoder](https://github.com/JaredCabot/siglent-ads-format).
  The decoder reported that the length and both container checks matched and
  that all 281 archived files passed their CRC checks.
- The extracted `siglent/july_sptr` is a stripped 32-bit ARM ELF executable,
  SHA-256 `b5c2ed2c9da37abed05868dddc68319ab382da9d0040f8315add7d5b67f89549`.
  Addresses below are Ghidra program addresses for this exact executable.
- Ghidra 12.2's automatic analysis timed out after 300 seconds; the relevant
  functions were then disassembled and decompiled directly. Function names
  below are generated names, not original source symbols.

## Finding

The firmware's trace query registration string at `0x01c0cec8` is
`:TRACe#[:DATA]?`. One registration assigns this pattern to the handler at
`0x0033cd0c`; other mode-specific handlers include `0x009aaa24` and
`0x0097f614`. All three show the same two-stage selection logic:

1. `FUN_019934d8` attempts to parse an optional query argument using a choice
   table. The table at `0x01cf0580`, used by the first two handlers, maps
   `TRACE1`, `A`, and `1` to zero-based index 0. The table at `0x01cea248`,
   used by the third, also maps those three values to index 0.
2. If no choice is returned, `FUN_01994348` calls the header matcher
   `FUN_01996dd0`, which extracts the number represented by `#` in the
   registered command pattern. The handlers convert a supplied header number
   to a zero-based index and default an absent header number to index 0.

`FUN_019933bc` reads the optional parameter token; `FUN_019931b0` compares it
with the choice table using `FUN_01996a70`. The header matcher also calls that
matching routine. The table and handlers therefore support both the plug-in's
`:TRAC? 1` argument form and the manual's `:TRAC1?` header form as selections
of trace 1. An argument, when recognized, is used before the header number.
The firmware does not merely ignore the `1` argument in these handlers.

This is a static conclusion from the shipped executable. It does not establish
that every instrument configuration reaches a particular handler, that a
specific instrument has this exact update installed, or that transport and
trace timing work on a real analyzer. The manual documents the header form;
the argument form is also used by Siglent's included LabVIEW driver. No
physical-device test was performed for this analysis.

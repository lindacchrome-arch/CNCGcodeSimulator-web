# Supported G-code

| Code | Meaning |
| --- | --- |
| `G0`, `G1` | Rapid move, cutting move |
| `G2`, `G3` | Clockwise and counter-clockwise arcs (`I J K` or `R`), including helixes |
| `G4` | Dwell (`P` seconds) |
| `G17`, `G18`, `G19` | Arc plane XY, XZ, YZ |
| `G20`, `G21` | Inches, millimetres |
| `G28`, `G30` | Return to machine home |
| `G53` | Machine coordinates for one line |
| `G73`, `G81`, `G82`, `G83`, `G85`, `G89` | Drilling and boring cycles (`Z R Q P L`), cancelled by `G80` |
| `G90`, `G91` | Absolute, relative positions |
| `G90.1`, `G91.1` | Absolute, relative arc centres |
| `G98`, `G99` | Cycle retract to start height or to `R` |
| `M0`, `M1`, `M2`, `M30` | Stops and program end |
| `M3`, `M4`, `M5` | Spindle on and off |
| `M6` with `T` | Tool change |
| `M7`, `M8`, `M9` | Coolant (accepted, not drawn) |

`G43`, `G49`, `G61`, `G64` and `G94` are accepted with no effect.

## Subprograms

`M98 P100 L3` runs the lines from `O100` to its `M99`, three times. Put subprograms after `M30`.

## Work offsets

`G54` starts at the stock's zero and `G55` to `G59` match it until set. `G10 L2 P1`-`P6` sets an offset (measured from the stock's zero), `G10 L20` sets it so the tool's current position reads the given values, `G52` adds a local shift, `G92` renames the current position (`G92.1` cancels) and `G53` moves in machine coordinates. On the lathe use `G50 X Z` in place of `G92`, which is the threading cycle there.

## Reported as not simulated

`G84`, `G93`, `G95`, macro variables and expressions, and the `B U V W` axes. `A` and `C` are simulated on the mill only.

## Assumptions

- `Z0` is the top of the stock.
- Machine home is `X0 Y0 Z75`.
- Rapid moves run at 6000 mm/min and a tool change takes 3 seconds, for time estimates only.

## Stock and tool comments

```gcode
(STOCK X0 Y0 W100 L80 T20)   corner X and Y, width, length, thickness
(TOOL T1 FLAT D6)            FLAT, BALL, VBIT or DRILL; D = diameter
(TOOL T2 VBIT D8 A90)        A = tip angle for VBIT and DRILL
```

## Tool radius compensation

| Code | Meaning |
| --- | --- |
| `G41` | Keep the tool to the left of the programmed path |
| `G42` | Keep it to the right |
| `G40` | Cancel |

On the mill the radius is half the diameter of tool `D` (or of the tool in the spindle). On the lathe it is the nose radius of the `TURN` or `BORE` tool; with the usual turning toward the chuck, use `G42` outside and `G41` inside. The first move after `G41`/`G42` leads in. Outside corners are rolled round, and an inside corner too tight for the tool is reported.

## 5-axis mill

A mill program that uses `A`, `C` or `G43.4` runs on a 5-axis trunnion mill: `A` tilts the table about X (-120 to 120 degrees) and `C` turns it.

- `X Y Z` are the tool tip measured on the part, as with tool centre point control (`G43.4`). The part's zero turns with the table.
- At `A0 C0` the tool points along +Z. With `A90 C0` it points along +Y, and with `A90 C90` along +X.
- `A` and `C` move in step with `X Y Z` on the same line. Rapid table moves run at 60 degrees a second, and cutting moves at no more than 30.
- Not simulated here: `G41`/`G42`, arcs that also turn `A` or `C`, and drilling cycles with the table tilted.
- The stock is the usual block, or a round bar standing on the table, centred on `X0 Y0`:

```gcode
(STOCK ROUND D44 H62)        diameter and height; the top is Z0
```

[examples/compressor-blade.nc](../examples/compressor-blade.nc) machines a turbine compressor blade this way.

## Lathe

| Code | Meaning |
| --- | --- |
| `G0`, `G1`, `G2`, `G3` | Rapid, cut and arcs (`R`, or `I` radius offset and `K` Z offset). `G3` rounds the end of a bar, `G2` cuts a hollow curve. |
| `G7`, `G8` | `X` is a diameter (default), or a radius |
| `U`, `W` | Increments of `X` and `Z` |
| `T0101` | Tool 1 with offset 1; the change happens immediately |
| `G96`, `G97` | Constant surface speed (`S` in m/min, or ft/min with `G20`), constant rpm |
| `G50 S`, `G92 S` | Highest spindle speed for `G96` (3000 if not given) |
| `G95`, `G99` | Feed per revolution |
| `G94`, `G98` | Feed per minute (default) |
| `G28` | Home; `G28 U0 W0` goes straight there |

### Threading

| Code | Meaning |
| --- | --- |
| `G32`, `G33` | One pass; `F` is the pitch |
| `G92 X Z F` | One pass and return; a new `X` repeats it |
| `G76 P(mmrraa) Q(min depth) R(finish)` then `G76 X(root) Z P(height) Q(first cut) F(pitch)` | The whole thread. `P` and `Q` on the second line, and `Q` on the first, are in microns |

The spindle must be running. Passes with the same end point cut the same groove. Lead-in chamfers and multi-start threads are not simulated.

### Canned cycles

| Code | Meaning |
| --- | --- |
| `G90 X Z [R]` | Turning (or boring) pass and return; a new `X` repeats it. `G90` on its own still means absolute |
| `G94 X Z [R]` | Facing pass and return. `G94` on its own still means feed per minute |
| `G71 U R` then `G71 P Q U W F` | Rough along Z, in layers of `U` (radius), following the profile in blocks `N`*P* to `N`*Q* |
| `G72 W R` then `G72 P Q U W F` | The same in facing layers |
| `G73 U W R` then `G73 P Q U W F` | Repeat the profile `R` times, closing in |
| `G70 P Q` | Finish the profile |
| `G74 R` then `G74 X Z P Q F` | Peck along Z (`P`, `Q` in microns) |
| `G75 R` then `G75 X Z P Q F` | Peck along X |
| `G81` to `G83 Z R Q` | Drill on the centre line |

Not simulated on the lathe: live tooling. Without `G41`/`G42` the rounded tool tip leaves a little extra on tapers and arcs, as it would on a real lathe.

```gcode
(STOCK BAR D40 L80 B10 F1)   diameter, length out of the chuck, bore, face allowance
(TOOL T1 TURN R0.4)          TURN or BORE with nose radius R
(TOOL T2 GROOVE W3)          width; Z is the edge nearer the chuck
(TOOL T3 DRILL D10 A118)     drills cut only on X0
(TOOL T4 THREAD A60)          THREAD or THREADBORE; A = angle of the thread form
```
## What the crash checks look for

- Rapid moves through stock, cuts into the table or chuck, and drills off the centre line.
- Holders: a mill tool sticks out 25 mm, or four diameters if that is more. A turning insert reaches 15 mm into the bar, a grooving blade 26 mm, and a boring bar needs a 7 mm hole. These are typical sizes, not your tooling; check yours.
- Moves more than 200 mm beyond a mill's stock (150 mm above it), or past 150 mm radius or Z300 on the lathe.

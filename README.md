# CNC G-code Simulator (browser version)

Write G-code and watch it machined on a 3D mill (3-axis or 5-axis) or lathe.

**[Open the simulator](https://lindacchrome-arch.github.io/CNCGcodeSimulator-web/)**

Nothing to install and no account. It needs a browser with WebGL 2, which any current one has.

![The mill finishing a rippled surface](docs/mill.jpg)

![A bushing on the lathe, cut away to show the bore](docs/lathe-cutaway.jpg)

## 5-axis mill

Open `compressor-blade.nc` to machine a turbine compressor blade on a tilting, turning table. The whole program is in [examples/compressor-blade.nc](examples/compressor-blade.nc); the rules are in the [G-code reference](docs/gcode-reference.md#5-axis-mill).

![The compressor blade on the 5-axis mill](docs/five-axis.png)

## What it does

- **Mill and lathe**, with the [supported G-code listed here](docs/gcode-reference.md): arcs, drilling cycles, work offsets, subprograms, cutter and tool-nose compensation, turning cycles and threading.
- **Crash checks:** rapids through the stock, rubbing holders, the table and the chuck.
- **Add operation:** fill in a form and get G-code for facing, pockets, outlines, holes, turning, grooving, threading and more.
- **Editor:** coloured G-code, problems marked on their lines, help when you hover over a code (Ctrl+Space lists them), find and replace.
- **Finished part:** a tab showing the part by itself, to turn and zoom. At the end of a lathe program it also drops off the chuck.
- **Backgrounds:** View menu: a plain backdrop, or an industrial plant, machine shop or production hall.
- **Playback:** play, step, scrub, run to the cursor, and slow motion.
- **Click any line** to see the part as cut up to that line, with the tool where the line leaves it.

## Your files

Programs are kept in your browser's storage, on your computer. Nothing is uploaded. Clearing the site's data removes them, so use **Download** to keep copies. In Chrome and Edge, **Open folder** works directly on a folder on your computer.

## Controls

Drag to turn the view, right-drag to slide it, scroll to zoom. On a touch screen, drag with one finger and pinch with two.

| Keys | |
| --- | --- |
| F5 / Shift+F5 | Play or pause / back to the start |
| F10 / Ctrl+F10 / Shift+F10 | Next line / run to cursor / jump to end |
| Ctrl+S, Ctrl+F, Ctrl+Shift+A | Save, find, add operation |

## Safety

This is a practice and checking tool. It does not know your machine, tooling or work holding. Always dry-run a program on the real machine before cutting.

## For developers

Plain JavaScript modules and WebGL 2, with no libraries and no build step. Opening `index.html` from disk will not work, so to try changes start the included local server (needs Node.js), then open the address it prints:

```
node serve.cjs
```

Run the tests with:

```
node --test
```

Every change has an issue, and pushing to `main` updates the public site.

| Folder | |
| --- | --- |
| `js/engine` | G-code interpreter, material removal, operation forms |
| `js/view` | 3D machines |
| `js/app` | Editor, files, page |

This follows a C++ desktop version. `test/reference.json` is written by that version's engine, and the tests require this engine to give the same toolpaths, messages, finished shapes and generated G-code.

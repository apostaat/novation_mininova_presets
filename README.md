# MiniNova Tools

A librarian, memory layout editor and sound-design console for the **Novation MiniNova** synthesizer over USB.
Runs locally on macOS: a Go server talks to the synth through CoreMIDI, and the UI opens in your browser.

Two tools:

| Command | What it does | Address |
|---|---|---|
| `make run` | **Memory layout**: assemble banks A/B/C from patches of different packs and write them to the synth | http://127.0.0.1:8765 |
| `make synthesize` | **Console**: tweak the MiniNova sound from the computer and save it to a slot or a file | http://127.0.0.1:8766/synth.html |

Both can run at the same time. The browser opens automatically; press Ctrl+C in the terminal to quit.

---

## Installation

Requirements:

- macOS with Xcode Command Line Tools (`xcode-select --install`) — the MIDI driver is built with cgo;
- Go 1.27+ (`brew install go`);
- a MiniNova connected over USB;
- Node.js 20+ for the codec tests (optional).

```sh
git clone https://github.com/apostaat/novation_mininova_presets.git
cd novation_mininova_presets
make run
```

The first build downloads `gitlab.com/gomidi/midi/v2` and compiles RtMidi, which takes about a minute.

**Patch packs.** Put `.syx` files (MiniNova or UltraNova sound packs) into the project folder or any
subfolder — they are picked up automatically. `.syx` files are not committed (see `.gitignore`),
except for your own banks in `my-banks/`.

**Memory protection.** To write to the synth, turn off *Global → Protect → Off* on the MiniNova.
Protection may come back after the synth is power-cycled. The tool shows its state as an orange badge
in the header and re-checks it when you press “Connect”.

---

## Memory layout (`make run`)

Packs are on the left; all 384 MiniNova slots (banks A, B, C × 128) are on the right, showing what is in the synth now.

1. Press **“Read from synth”**. All 384 patches are read in about 4 seconds and saved to `backups/`.
2. Click the slot to start from, e.g. `B000`.
3. Choose a pack and select patches: click, Shift+click, Cmd+click, Cmd+A.
4. Press **“→ to layout”** (or Enter), or drag the patches onto a slot. They are placed in a row and the
   selected slot moves past them, so the next pack follows right after.
   Example: 19 patches from one pack fill `B000–B018`, 30 from another fill `B019–B048`.
5. Press **“Write changes (N)”**. All changed slots in all banks are written in one go,
   after a confirmation that lists “before → after”.

Details:

- A pack with more than 128 patches (e.g. a 384-patch backup) continues across banks: `A127 → B000 → … → C127`.
  To restore a whole backup, select `A000`, open the backup and press “whole pack →”.
- Slots can be dragged within the layout; displaced patches swap places with the moved ones.
- Changed slots are highlighted with the old name struck through. **Del** or “Revert selected”
  undoes a slot change; “Discard all changes” undoes everything.
- Nothing is written to the synth until you press “Write changes”. The layout is kept in the browser between sessions.
- Click a patch to audition it: it goes to the synth's edit buffer and memory is not changed.
  Turn this off with the “audition on select” checkbox.
- Double-click opens the parameter editor. Edits to a pack patch go into the list and are saved to disk
  with “Save file”; edits to a slot become a layout change.
- “Layout → file” saves all 384 slots into one `.syx`.
- Dumps sent from the synth's own Dump menu are received and can be saved to `captures/`.

## Console (`make synthesize`)

The MiniNova itself makes the sound; the computer is a control surface. Every change is sent to the edit
buffer immediately. All 504 parameters are organized into tabs: oscillators, mixer, filters, envelopes,
LFOs, effects, arpeggiator/gator, vocoder, mod matrix, Tweak.

**“Free” mode.** Start from the synth's current sound (loaded automatically on open), a slot, or a patch
from a pack. Tweak it, then **“Save…”** to any slot or append it to a file (`my-banks/my-sounds.syx` by default).

**“To slot” mode.** Choose a slot, press **“Load slot”** (the sound is read from the synth),
tweak it, then press **“Save to B017”**.

| Keys | Action |
|---|---|
| A W S E D F T G Y H U J K O L P | play notes on the MiniNova (also works with a Russian keyboard layout) |
| Z / X | octave down / up |
| Esc | silence all notes |
| Cmd+Z / Shift+Cmd+Z | undo / redo |
| ` (or the A/B button) | switch the synth between the original sound and your edit |
| double-click a parameter name | restore its original value |

The console does not follow knobs turned on the synth itself. To pick up a sound tweaked on the MiniNova,
use “Grab current sound”.

---

## Data safety

- Every write to the synth requires a confirmation that lists the slots being replaced.
- Before the first write of each session the whole memory is read and saved
  (`backups/mininova-YYYYMMDD-HHMMSS.syx`). If the backup fails, nothing is written.
- After writing, every slot is read back and compared with what was sent. If the synth returns
  something else (e.g. Protect is on), writing stops with an error.
- When a file on disk is overwritten, its previous version goes to `.mininova/trash/`.
- Auditioning and editing only change the edit buffer (the current sound), which is lost when you switch
  patches on the synth; memory is untouched.

## Files and folders

| Path | Contents |
|---|---|
| `*.syx`, subfolders | your packs, shown in the pack list |
| `backups/` | full backups of the synth memory (also shown as packs) |
| `my-banks/` | your own files: layouts and saved sounds (committed to git) |
| `captures/` | dumps sent from the synth's Dump menu |
| `.mininova/synth.syx` | last known synth memory contents (cache) |
| `.mininova/trash/` | previous versions of overwritten files |

## Development

```sh
make build   # build bin/mininova
make test    # go test + Node tests for the parameter codec
make clean
```

Flags: `bin/mininova -dir <folder> -addr 127.0.0.1:8765 -open /synth.html -no-browser`.

| File | Purpose |
|---|---|
| `main.go` | startup, HTTP server, opening the browser |
| `synth.go` | MIDI: connection, dump requests, verified slot writes |
| `syx.go` | patch format: `.syx` parsing, headers, names |
| `app.go` | file library, memory cache, backups, background jobs |
| `server.go` | HTTP API (`/api/...`) |
| `web/codec.js`, `web/params.json` | reading and writing the 504 patch parameters |
| `web/editor.js` | parameter panel shared by both pages |
| `web/index.html`, `web/app.js` | memory layout |
| `web/synth.html`, `web/synth.js` | console |

### MiniNova protocol (verified on hardware)

Every message starts with `F0 00 20 29 03 01 7F`.

| Message | Bytes after the header |
|---|---|
| Identify | `60 21 00 00 00 00 F7`. Reply `20 …`: byte 11 is Protect (1 = on), byte 13 is the MIDI channel |
| Request edit buffer | `40 21 00 00 00 00 F7` |
| Request a slot | `41 00 00 00 <bank 1..3> <slot 0..127> F7` |

A patch is one 526-byte message: `[7]` 00 = edit buffer / 01 = slot, `[11]` bank, `[12]` slot,
`[15..30]` name (16 ASCII characters), `[31..524]` parameters.

- **Writing to a slot:** `[7]=01 [8]=01 [11]=bank [12]=slot`. With `[8]=00` the MiniNova ignores the bank number
  and writes to bank A, even though its own replies carry `[8]=00`.
- **Edit buffer:** `[7] [8] [11] [12] = 00`.
- **Arpeggiator:** if byte 325 is 0 or 64 (“unset”), the synth substitutes its own values (50, 47, 127)
  in bytes 324–326. Read-back verification takes this into account.

## Credits

- The parameter table `web/params.json` comes from [MininovaLiteEditor](https://github.com/hunterboo/MininovaLiteEditor) (MIT).
- The dump request messages were found in the UltraNova adaptation of [KnobKraft Orm](https://github.com/christofmuc/KnobKraft-orm).
- MIDI: [gomidi/midi](https://gitlab.com/gomidi/midi) with the RtMidi driver.

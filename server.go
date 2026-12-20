package main

import (
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strconv"
)

//go:embed web
var webFS embed.FS

func (a *App) Routes() http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	mux.Handle("GET /", http.FileServer(http.FS(sub)))

	mux.HandleFunc("GET /api/status", a.hStatus)
	mux.HandleFunc("POST /api/connect", a.hConnect)
	mux.HandleFunc("GET /api/library", a.hLibrary)
	mux.HandleFunc("GET /api/file", a.hFile)
	mux.HandleFunc("POST /api/file", a.hSaveFile)
	mux.HandleFunc("GET /api/synth", a.hSynth)
	mux.HandleFunc("GET /api/synth/slot", a.hSlot)
	mux.HandleFunc("GET /api/synth/all", a.hSynthAll)
	mux.HandleFunc("POST /api/synth/backup", a.hBackup)
	mux.HandleFunc("POST /api/synth/buffer/read", a.hReadBuffer)
	mux.HandleFunc("POST /api/synth/buffer", a.hSendBuffer)
	mux.HandleFunc("POST /api/synth/midi", a.hMidi)
	mux.HandleFunc("POST /api/synth/write", a.hWrite)
	mux.HandleFunc("POST /api/capture/save", a.hSaveCapture)
	return mux
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
}

func readJSON(r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, 4<<20)
	return json.NewDecoder(r.Body).Decode(v)
}

func decodePatch(h string) ([]byte, error) {
	b, err := hex.DecodeString(h)
	if err != nil {
		return nil, fmt.Errorf("bad hex: %w", err)
	}
	return b, ValidatePatch(b)
}

func parseSlot(bs, ss string) (int, int, error) {
	if len(bs) != 1 || bs[0] < 'A' || bs[0] >= 'A'+NumBanks {
		return 0, 0, errors.New("bank must be A, B or C")
	}
	s, err := strconv.Atoi(ss)
	if err != nil || s < 0 || s >= BankSize {
		return 0, 0, errors.New("slot must be 0..127")
	}
	return int(bs[0] - 'A'), s, nil
}

func (a *App) hStatus(w http.ResponseWriter, _ *http.Request) {
	ins, outs := ListPorts()
	writeJSON(w, map[string]any{
		"connected": a.synth.Connected(),
		"port":      a.synth.PortName(),
		"identity":  a.Identity(),
		"ins":       ins,
		"outs":      outs,
		"job":       a.JobState(),
		"log":       a.Log(),
		"root":      a.root,
	})
}

func (a *App) hConnect(w http.ResponseWriter, _ *http.Request) {
	if err := a.Connect(); err != nil {
		fail(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "identity": a.Identity()})
}

func (a *App) hLibrary(w http.ResponseWriter, _ *http.Request) {
	files, err := a.ScanLibrary()
	if err != nil {
		fail(w, 500, err)
		return
	}
	writeJSON(w, files)
}

func (a *App) hFile(w http.ResponseWriter, r *http.Request) {
	lf, err := a.LoadFile(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	writeJSON(w, lf)
}

func (a *App) hSaveFile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path    string   `json:"path"`
		Patches []string `json:"patches"`
	}
	if err := readJSON(r, &req); err != nil {
		fail(w, 400, err)
		return
	}
	var msgs [][]byte
	for i, h := range req.Patches {
		m, err := decodePatch(h)
		if err != nil {
			fail(w, 400, fmt.Errorf("patch %d: %w", i, err))
			return
		}
		msgs = append(msgs, m)
	}
	if err := a.SaveFile(req.Path, msgs); err != nil {
		fail(w, 400, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) hSynth(w http.ResponseWriter, _ *http.Request) { writeJSON(w, a.SynthView()) }

// hSlot returns a patch from the cache; with fresh=1 it re-reads it from the synth.
func (a *App) hSlot(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	bank, slot, err := parseSlot(q.Get("bank"), q.Get("slot"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	m := a.SlotPatch(bank, slot)
	if m == nil || q.Get("fresh") == "1" {
		if !a.synth.Connected() {
			fail(w, 409, errors.New("slot has not been read yet and the synth is not connected"))
			return
		}
		m, err = a.synth.ReadSlot(bank, slot)
		if err != nil {
			fail(w, 502, err)
			return
		}
		a.mu.Lock()
		a.slots[bank*BankSize+slot] = m
		a.saveSynthCacheLocked()
		a.mu.Unlock()
	}
	writeJSON(w, LibPatch{Name: PatchName(m), Hex: hex.EncodeToString(m)})
}

func (a *App) hBackup(w http.ResponseWriter, _ *http.Request) {
	if err := a.StartBackup(); err != nil {
		fail(w, 409, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) hReadBuffer(w http.ResponseWriter, _ *http.Request) {
	m, err := a.synth.ReadBuffer()
	if err != nil {
		fail(w, 502, err)
		return
	}
	writeJSON(w, LibPatch{Name: PatchName(m), Hex: hex.EncodeToString(m)})
}

func (a *App) hSendBuffer(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hex string `json:"hex"`
	}
	if err := readJSON(r, &req); err != nil {
		fail(w, 400, err)
		return
	}
	m, err := decodePatch(req.Hex)
	if err != nil {
		fail(w, 400, err)
		return
	}
	if err := a.synth.SendBuffer(m); err != nil {
		fail(w, 502, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) hWrite(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Items []struct {
			Hex  string `json:"hex"`
			Bank string `json:"bank"`
			Slot int    `json:"slot"`
		} `json:"items"`
	}
	if err := readJSON(r, &req); err != nil {
		fail(w, 400, err)
		return
	}
	if !a.synth.Connected() {
		fail(w, 409, errors.New("synth is not connected"))
		return
	}
	var items []WriteItem
	for _, it := range req.Items {
		m, err := decodePatch(it.Hex)
		if err != nil {
			fail(w, 400, err)
			return
		}
		bank, slot, err := parseSlot(it.Bank, strconv.Itoa(it.Slot))
		if err != nil {
			fail(w, 400, err)
			return
		}
		items = append(items, WriteItem{Patch: m, Bank: bank, Slot: slot})
	}
	if err := a.StartWrite(items); err != nil {
		fail(w, 409, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) hSaveCapture(w http.ResponseWriter, _ *http.Request) {
	rel, err := a.SaveCapture()
	if err != nil {
		fail(w, 400, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "path": rel})
}

// hSynthAll returns all known synth memory: 384 hex strings ("" means the slot has not been read).
func (a *App) hSynthAll(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	out := make([]string, NumSlots)
	for i, m := range a.slots {
		if m != nil {
			out[i] = hex.EncodeToString(m)
		}
	}
	v := map[string]any{"slots": out, "time": a.slotsTime, "backupDone": a.backupDone, "capture": len(a.capture)}
	a.mu.Unlock()
	writeJSON(w, v)
}

// hMidi sends short channel messages (notes, CC) so the computer keyboard can play the synth.
func (a *App) hMidi(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Msgs [][]int `json:"msgs"`
	}
	if err := readJSON(r, &req); err != nil {
		fail(w, 400, err)
		return
	}
	for _, m := range req.Msgs {
		if len(m) < 2 || len(m) > 3 || m[0] < 0x80 || m[0] > 0xEF {
			fail(w, 400, errors.New("only channel messages (notes, CC) are allowed"))
			return
		}
		b := make([]byte, len(m))
		for i, x := range m {
			if (i > 0 && (x < 0 || x > 0x7F)) || x < 0 || x > 0xFF {
				fail(w, 400, errors.New("byte out of range"))
				return
			}
			b[i] = byte(x)
		}
		if err := a.synth.rawSend(b); err != nil {
			fail(w, 502, err)
			return
		}
	}
	writeJSON(w, map[string]any{"ok": true})
}

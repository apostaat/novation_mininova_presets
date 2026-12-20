package main

import (
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	backupDir  = "backups"
	stateDir   = ".mininova"
	synthCache = "synth.syx" // last known contents of the synth memory
	captureDir = "captures"  // dumps sent from the synth itself (Dump menu)
)

// App holds the state: the file library, the synth memory cache and the current background job.
type App struct {
	root  string
	synth *Synth

	mu         sync.Mutex
	slots      [][]byte // NumSlots entries, nil = unknown
	slotsTime  time.Time
	backupDone bool // a full backup has already been taken in this session
	identity   *Identity
	job        Job
	logLines   []string
	capture    [][]byte
	captureAt  time.Time
}

type Job struct {
	Name     string `json:"name"`
	Running  bool   `json:"running"`
	Done     int    `json:"done"`
	Total    int    `json:"total"`
	Message  string `json:"message"`
	Error    string `json:"error"`
	Finished bool   `json:"finished"`
	Seq      int    `json:"seq"`
}

func NewApp(root string) *App {
	a := &App{root: root, synth: &Synth{}, slots: make([][]byte, NumSlots)}
	a.synth.OnUnsolicited = a.onUnsolicited
	a.loadSynthCache()
	return a
}

func (a *App) logf(format string, args ...any) {
	line := time.Now().Format("15:04:05 ") + fmt.Sprintf(format, args...)
	log.Println(line)
	a.mu.Lock()
	a.logLines = append(a.logLines, line)
	if len(a.logLines) > 200 {
		a.logLines = a.logLines[len(a.logLines)-200:]
	}
	a.mu.Unlock()
}

// ---------- paths ----------

// resolve turns a relative path from the UI into an absolute one and keeps it inside the folder.
func (a *App) resolve(rel string) (string, error) {
	if rel == "" || filepath.IsAbs(rel) {
		return "", errors.New("a relative path is required")
	}
	p := filepath.Join(a.root, filepath.FromSlash(rel))
	r, err := filepath.Rel(a.root, p)
	if err != nil || r == ".." || strings.HasPrefix(r, ".."+string(filepath.Separator)) {
		return "", errors.New("path is outside the library folder")
	}
	return p, nil
}

func (a *App) rel(p string) string {
	r, err := filepath.Rel(a.root, p)
	if err != nil {
		return p
	}
	return filepath.ToSlash(r)
}

// ---------- library ----------

type LibPatch struct {
	Name string `json:"name"`
	Hex  string `json:"hex,omitempty"`
}

type LibFile struct {
	Path    string     `json:"path"`
	Count   int        `json:"count"`
	Other   int        `json:"other"`
	ModTime time.Time  `json:"modTime"`
	Patches []LibPatch `json:"patches"`
}

func (a *App) ScanLibrary() ([]LibFile, error) {
	var files []LibFile
	err := filepath.WalkDir(a.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != a.root && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.EqualFold(filepath.Ext(p), ".syx") {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > 8<<20 {
			return nil
		}
		patches, other, err := ReadSyxFile(p)
		if err != nil {
			return nil
		}
		lf := LibFile{Path: a.rel(p), Count: len(patches), Other: other, ModTime: info.ModTime()}
		for _, m := range patches {
			lf.Patches = append(lf.Patches, LibPatch{Name: PatchName(m)})
		}
		files = append(files, lf)
		return nil
	})
	sort.Slice(files, func(i, j int) bool {
		bi := strings.HasPrefix(files[i].Path, backupDir+"/")
		bj := strings.HasPrefix(files[j].Path, backupDir+"/")
		if bi != bj {
			return !bi // backups go to the end of the list
		}
		if bi {
			return files[i].Path > files[j].Path // newest backups first
		}
		return strings.ToLower(files[i].Path) < strings.ToLower(files[j].Path)
	})
	return files, err
}

func (a *App) LoadFile(rel string) (*LibFile, error) {
	p, err := a.resolve(rel)
	if err != nil {
		return nil, err
	}
	patches, other, err := ReadSyxFile(p)
	if err != nil {
		return nil, err
	}
	lf := &LibFile{Path: rel, Count: len(patches), Other: other}
	for _, m := range patches {
		lf.Patches = append(lf.Patches, LibPatch{Name: PatchName(m), Hex: hex.EncodeToString(m)})
	}
	return lf, nil
}

// SaveFile saves a set of patches. An existing file is copied to .mininova/trash before it is overwritten.
func (a *App) SaveFile(rel string, patches [][]byte) error {
	if !strings.EqualFold(filepath.Ext(rel), ".syx") {
		rel += ".syx"
	}
	p, err := a.resolve(rel)
	if err != nil {
		return err
	}
	for i, m := range patches {
		if err := ValidatePatch(m); err != nil {
			return fmt.Errorf("patch %d: %w", i, err)
		}
	}
	if old, err := os.ReadFile(p); err == nil {
		trash := filepath.Join(a.root, stateDir, "trash")
		if err := os.MkdirAll(trash, 0o755); err != nil {
			return err
		}
		name := time.Now().Format("20060102-150405-") + strings.ReplaceAll(a.rel(p), "/", "_")
		if err := os.WriteFile(filepath.Join(trash, name), old, 0o644); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	if err := WriteSyxFile(p, patches); err != nil {
		return err
	}
	a.logf("saved file %s (%d patches)", a.rel(p), len(patches))
	return nil
}

// ---------- synth memory cache ----------

func (a *App) cachePath() string { return filepath.Join(a.root, stateDir, synthCache) }

func (a *App) loadSynthCache() {
	p := a.cachePath()
	info, err := os.Stat(p)
	if err != nil {
		return
	}
	patches, _, err := ReadSyxFile(p)
	if err != nil {
		return
	}
	for _, m := range patches {
		if m[7] == 0x01 && m[11] >= 1 && int(m[11]) <= NumBanks && m[12] < BankSize {
			a.slots[(int(m[11])-1)*BankSize+int(m[12])] = m
		}
	}
	a.slotsTime = info.ModTime()
}

// saveSynthCacheLocked must be called with a.mu held.
func (a *App) saveSynthCacheLocked() {
	var msgs [][]byte
	for _, m := range a.slots {
		if m != nil {
			msgs = append(msgs, m)
		}
	}
	if err := os.MkdirAll(filepath.Join(a.root, stateDir), 0o755); err == nil {
		if err := WriteSyxFile(a.cachePath(), msgs); err != nil {
			log.Println("synth cache:", err)
		}
	}
	a.slotsTime = time.Now()
}

type SynthView struct {
	Known   int         `json:"known"`
	Time    time.Time   `json:"time"`
	Banks   [][]*string `json:"banks"`
	Backup  bool        `json:"backupDone"`
	Capture int         `json:"capture"`
}

func (a *App) SynthView() SynthView {
	a.mu.Lock()
	defer a.mu.Unlock()
	v := SynthView{Time: a.slotsTime, Backup: a.backupDone, Capture: len(a.capture)}
	for b := 0; b < NumBanks; b++ {
		bank := make([]*string, BankSize)
		for s := 0; s < BankSize; s++ {
			if m := a.slots[b*BankSize+s]; m != nil {
				n := PatchName(m)
				bank[s] = &n
				v.Known++
			}
		}
		v.Banks = append(v.Banks, bank)
	}
	return v
}

func (a *App) SlotPatch(bank, slot int) []byte {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.slots[bank*BankSize+slot]
}

// ---------- dumps that arrive from the synth unrequested ----------

func (a *App) onUnsolicited(m []byte) {
	if !IsPatch(m) {
		a.logf("received a %d-byte SysEx message (not a patch)", len(m))
		return
	}
	a.mu.Lock()
	if time.Since(a.captureAt) > 5*time.Second {
		a.capture = nil // a new series of dumps
	}
	a.capture = append(a.capture, m)
	a.captureAt = time.Now()
	n := len(a.capture)
	a.mu.Unlock()
	if n == 1 || n%32 == 0 {
		a.logf("received from the synth: %d patch(es), last %q", n, PatchName(m))
	}
}

// SaveCapture saves the received dumps to captures/.
func (a *App) SaveCapture() (string, error) {
	a.mu.Lock()
	msgs := a.capture
	a.capture = nil
	a.mu.Unlock()
	if len(msgs) == 0 {
		return "", errors.New("nothing has been received from the synth")
	}
	rel := fmt.Sprintf("%s/capture-%s.syx", captureDir, time.Now().Format("20060102-150405"))
	p, _ := a.resolve(rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	if err := WriteSyxFile(p, msgs); err != nil {
		return "", err
	}
	a.logf("saved %d received patches to %s", len(msgs), rel)
	return rel, nil
}

// ---------- background jobs ----------

func (a *App) JobState() Job {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.job
}

func (a *App) startJob(name string, total int, fn func(progress func(int, string)) (string, error)) error {
	a.mu.Lock()
	if a.job.Running {
		a.mu.Unlock()
		return fmt.Errorf("already running: %s", a.job.Name)
	}
	a.job = Job{Name: name, Running: true, Total: total, Seq: a.job.Seq + 1}
	a.mu.Unlock()
	a.logf("start: %s", name)
	go func() {
		msg, err := fn(func(done int, m string) {
			a.mu.Lock()
			a.job.Done = done
			if m != "" {
				a.job.Message = m
			}
			a.mu.Unlock()
		})
		a.mu.Lock()
		a.job.Running, a.job.Finished = false, true
		a.job.Message = msg
		if err != nil {
			a.job.Error = err.Error()
		}
		a.mu.Unlock()
		if err != nil {
			a.logf("error: %s: %v", name, err)
		} else {
			a.logf("done: %s. %s", name, msg)
		}
	}()
	return nil
}

// backupAll reads the whole synth memory, saves a backup to backups/ and updates the cache.
func (a *App) backupAll(progress func(int, string)) (string, error) {
	all, err := a.synth.ReadAll(func(i int) { progress(i, fmt.Sprintf("reading %d / %d", i, NumSlots)) })
	if err != nil {
		return "", err
	}
	rel := fmt.Sprintf("%s/mininova-%s.syx", backupDir, time.Now().Format("20060102-150405"))
	p, _ := a.resolve(rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	if err := WriteSyxFile(p, all); err != nil {
		return "", err
	}
	a.mu.Lock()
	copy(a.slots, all)
	a.backupDone = true
	a.saveSynthCacheLocked()
	a.mu.Unlock()
	return rel, nil
}

func (a *App) StartBackup() error {
	return a.startJob("backup of the whole synth memory", NumSlots, func(progress func(int, string)) (string, error) {
		rel, err := a.backupAll(progress)
		if err != nil {
			return "", err
		}
		return "backup saved: " + rel, nil
	})
}

type WriteItem struct {
	Patch []byte
	Bank  int
	Slot  int
}

// StartWrite stores patches in slots. If no backup has been taken in this session, it takes one first.
func (a *App) StartWrite(items []WriteItem) error {
	if len(items) == 0 {
		return errors.New("nothing to write")
	}
	for _, it := range items {
		if err := ValidatePatch(it.Patch); err != nil {
			return err
		}
		if it.Bank < 0 || it.Bank >= NumBanks || it.Slot < 0 || it.Slot >= BankSize {
			return fmt.Errorf("invalid slot %d/%d", it.Bank, it.Slot)
		}
	}
	a.mu.Lock()
	needBackup := !a.backupDone
	a.mu.Unlock()
	total := len(items)
	if needBackup {
		total += NumSlots
	}
	name := fmt.Sprintf("writing %d patch(es) to the synth", len(items))
	if len(items) == 1 {
		name = fmt.Sprintf("writing %q to %s", PatchName(items[0].Patch), SlotLabel(items[0].Bank, items[0].Slot))
	}
	return a.startJob(name, total, func(progress func(int, string)) (string, error) {
		base := 0
		backupMsg := ""
		if needBackup {
			rel, err := a.backupAll(func(i int, m string) { progress(i, "backup before writing: "+m) })
			if err != nil {
				return "", fmt.Errorf("backup before writing failed, nothing was written: %w", err)
			}
			base = NumSlots
			backupMsg = " Backup: " + rel + "."
		}
		for i, it := range items {
			label := SlotLabel(it.Bank, it.Slot)
			progress(base+i, fmt.Sprintf("writing %s ← %q", label, PatchName(it.Patch)))
			back, err := a.synth.WriteSlot(it.Patch, it.Bank, it.Slot)
			if back != nil {
				a.mu.Lock()
				a.slots[it.Bank*BankSize+it.Slot] = back
				a.saveSynthCacheLocked()
				a.mu.Unlock()
			}
			if err != nil {
				return fmt.Sprintf("written %d of %d.%s", i, len(items), backupMsg), err
			}
			a.logf("wrote %s ← %q", label, PatchName(it.Patch))
		}
		progress(base+len(items), "")
		return fmt.Sprintf("written and verified: %d.%s", len(items), backupMsg), nil
	})
}

func (a *App) Connect() error {
	if err := a.synth.Connect("mininova"); err != nil {
		a.mu.Lock()
		a.identity = nil
		a.mu.Unlock()
		return err
	}
	id, err := a.synth.Identify()
	a.mu.Lock()
	a.identity = id
	a.mu.Unlock()
	if err != nil {
		a.logf("port %s is open, but the synth did not answer the identify request: %v", a.synth.PortName(), err)
		return nil
	}
	a.logf("connected: %s, channel %d, protect byte %d", a.synth.PortName(), id.Channel, id.Protect)
	return nil
}

func (a *App) Identity() *Identity {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.identity
}

func (a *App) Log() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string{}, a.logLines...)
}

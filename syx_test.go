package main

import (
	"os"
	"path/filepath"
	"testing"
)

func fakePatch(bank, slot byte, name string) []byte {
	m := make([]byte, PatchLen)
	copy(m, []byte{0xF0, 0x00, 0x20, 0x29, 0x03, 0x01, 0x7F, 0x01, 0x00, 0x09, 0x04, bank, slot, 0x00, 0x2A})
	SetPatchName(m, name)
	for i := NameOff + NameLen; i < PatchLen-1; i++ {
		m[i] = byte(i % 128)
	}
	m[PatchLen-1] = 0xF7
	return m
}

func TestSplitAndParse(t *testing.T) {
	a, b := fakePatch(1, 0, "One"), fakePatch(1, 1, "Two")
	data := append(append(append([]byte{0x00}, a...), 0xF0, 0x7E, 0xF7), b...)
	msgs := SplitSysex(data)
	if len(msgs) != 3 {
		t.Fatalf("сообщений %d, ожидалось 3", len(msgs))
	}
	if !IsPatch(msgs[0]) || IsPatch(msgs[1]) || !IsPatch(msgs[2]) {
		t.Fatal("неверная классификация")
	}
	if PatchName(msgs[2]) != "Two" {
		t.Fatalf("имя %q", PatchName(msgs[2]))
	}
}

func TestHeaders(t *testing.T) {
	p := fakePatch(3, 77, "X")
	eb := ToEditBuffer(p)
	if eb[7] != 0 || eb[8] != 0 || eb[11] != 0 || eb[12] != 0 || !IsBufferDump(eb) {
		t.Fatalf("edit buffer header % x", eb[:15])
	}
	s := ToSlot(eb, 1, 5)
	if s[7] != 1 || s[8] != 1 || s[11] != 2 || s[12] != 5 {
		t.Fatalf("slot header % x", s[:15])
	}
	if !SamePatchContent(p, s) || p[11] != 3 {
		t.Fatal("тело патча изменилось или исходник испорчен")
	}
	// синтезатор подставляет арпеджиатор по умолчанию — это не расхождение
	p[324], p[325], p[326] = 0, 0, 0
	got := clonePatch(p)
	got[324], got[325], got[326] = 50, 47, 127
	if !SamePatchContent(p, got) {
		t.Fatal("подстановка арпеджиатора должна игнорироваться")
	}
	got[200] ^= 1
	if SamePatchContent(p, got) {
		t.Fatal("реальное расхождение не замечено")
	}
	if SlotLabel(2, 7) != "C007" {
		t.Fatal(SlotLabel(2, 7))
	}
}

func TestSetNameSanitizes(t *testing.T) {
	p := fakePatch(1, 0, "")
	SetPatchName(p, "Привет")
	for _, c := range p[NameOff : NameOff+NameLen] {
		if c < 32 || c > 126 {
			t.Fatalf("непечатный байт %x", c)
		}
	}
	if err := ValidatePatch(p); err != nil {
		t.Fatal(err)
	}
}

func TestValidateRejects(t *testing.T) {
	p := fakePatch(1, 0, "x")
	p[100] = 0x80
	if ValidatePatch(p) == nil {
		t.Fatal("байт > 0x7F должен отклоняться")
	}
	if ValidatePatch(p[:100]) == nil {
		t.Fatal("короткое сообщение должно отклоняться")
	}
}

func TestSaveFileAndResolve(t *testing.T) {
	dir := t.TempDir()
	a := NewApp(dir)
	if err := a.SaveFile("my-banks/test", [][]byte{fakePatch(1, 0, "A"), fakePatch(1, 1, "B")}); err != nil {
		t.Fatal(err)
	}
	lf, err := a.LoadFile("my-banks/test.syx")
	if err != nil || lf.Count != 2 || lf.Patches[1].Name != "B" {
		t.Fatalf("%v %+v", err, lf)
	}
	// повторное сохранение кладёт старую версию в корзину
	if err := a.SaveFile("my-banks/test.syx", [][]byte{fakePatch(1, 0, "C")}); err != nil {
		t.Fatal(err)
	}
	trash, _ := os.ReadDir(filepath.Join(dir, stateDir, "trash"))
	if len(trash) != 1 {
		t.Fatalf("в корзине %d файлов", len(trash))
	}
	for _, bad := range []string{"../x.syx", "/etc/x.syx", "a/../../x.syx"} {
		if _, err := a.resolve(bad); err == nil {
			t.Fatalf("путь %q должен отклоняться", bad)
		}
	}
	files, _ := a.ScanLibrary()
	if len(files) != 1 || files[0].Path != "my-banks/test.syx" {
		t.Fatalf("библиотека %+v", files)
	}
}

// Все реальные паки в папке должны разбираться.
func TestRealPacks(t *testing.T) {
	matches, _ := filepath.Glob("*.syx")
	more, _ := filepath.Glob("*/*.syx")
	for _, f := range append(matches, more...) {
		patches, _, err := ReadSyxFile(f)
		if err != nil || len(patches) == 0 {
			t.Errorf("%s: %v, патчей %d", f, err, len(patches))
		}
		for i, p := range patches {
			if err := ValidatePatch(p); err != nil {
				t.Errorf("%s #%d: %v", f, i, err)
			}
		}
	}
}

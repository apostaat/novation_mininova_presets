package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"strings"
)

// Формат патча MiniNova / UltraNova: одно SysEx-сообщение длиной 526 байт.
//
//	0..6   F0 00 20 29 03 01 7F  — заголовок Novation
//	7      00 = edit buffer, 01 = сохранённый патч
//	8      при записи должен быть 01 (иначе пишется в банк A); в ответах синтезатора 00
//	9..10  версия формата (09 04, 08 04, 09 06 …) — не трогаем
//	11     банк (1..3 = A..C у MiniNova; 0 = edit buffer)
//	12     номер патча в банке 0..127
//	13..14 обычно 00 2A
//	15..30 имя, 16 ASCII-символов
//	31..524 параметры
//	525    F7
const (
	PatchLen  = 526
	NameOff   = 15
	NameLen   = 16
	NumBanks  = 3
	BankSize  = 128
	NumSlots  = NumBanks * BankSize
	DataStart = NameOff // всё, что начиная с имени, — содержимое патча
)

var novationHeader = []byte{0xF0, 0x00, 0x20, 0x29, 0x03, 0x01, 0x7F}

// SplitSysex разбивает поток байт на отдельные SysEx-сообщения F0..F7.
func SplitSysex(data []byte) [][]byte {
	var out [][]byte
	start := -1
	for i, b := range data {
		switch {
		case b == 0xF0:
			start = i
		case b == 0xF7 && start >= 0:
			msg := make([]byte, i-start+1)
			copy(msg, data[start:i+1])
			out = append(out, msg)
			start = -1
		}
	}
	return out
}

// IsPatch сообщает, что сообщение — дамп патча MiniNova/UltraNova.
func IsPatch(m []byte) bool {
	return len(m) == PatchLen && bytes.HasPrefix(m, novationHeader) && m[PatchLen-1] == 0xF7 && (m[7] == 0x00 || m[7] == 0x01)
}

// IsBufferDump — дамп текущего (редактируемого) патча.
func IsBufferDump(m []byte) bool { return IsPatch(m) && m[7] == 0x00 }

// PatchName возвращает имя патча без хвостовых пробелов.
func PatchName(m []byte) string {
	if len(m) < NameOff+NameLen {
		return ""
	}
	var sb strings.Builder
	for _, c := range m[NameOff : NameOff+NameLen] {
		if c >= 32 && c < 127 {
			sb.WriteByte(c)
		} else {
			sb.WriteByte(' ')
		}
	}
	return strings.TrimRight(sb.String(), " ")
}

// SetPatchName записывает имя (только печатный ASCII, дополняется пробелами).
func SetPatchName(m []byte, name string) {
	for i := 0; i < NameLen; i++ {
		c := byte(' ')
		if i < len(name) {
			c = name[i]
			if c < 32 || c >= 127 {
				c = '_'
			}
		}
		m[NameOff+i] = c
	}
}

func clonePatch(m []byte) []byte {
	c := make([]byte, len(m))
	copy(c, m)
	return c
}

// ToEditBuffer превращает любой дамп патча в сообщение для edit buffer:
// звук сразу слышен, но ни один слот памяти не перезаписывается.
func ToEditBuffer(m []byte) []byte {
	c := clonePatch(m)
	c[7], c[8], c[11], c[12] = 0, 0, 0, 0
	return c
}

// ToSlot превращает дамп в сообщение записи в слот bank (0..2 = A..C), slot (0..127).
func ToSlot(m []byte, bank, slot int) []byte {
	c := clonePatch(m)
	// [8]=01 — «сохранить в указанный банк». С [8]=00 MiniNova игнорирует байт банка
	// и пишет в банк A (проверено на железе), хотя сама отдаёт дампы именно с 00.
	c[7], c[8] = 0x01, 0x01
	c[11] = byte(bank + 1)
	c[12] = byte(slot)
	return c
}

// Байты 324..326 — настройки арпеджиатора. В большинстве паков они нулевые
// («не заданы»), и MiniNova при приёме подставляет свои значения (50, 47, 127).
const arpLo, arpHi = 324, 326

func arpUnwritten(m []byte) bool { return m[325] == 0 || m[325] == 64 }

// SamePatchContent сравнивает имя и параметры sent (что отправили) и got (что вернул синтезатор),
// игнорируя заголовок и подстановку арпеджиатора по умолчанию.
func SamePatchContent(sent, got []byte) bool {
	if len(sent) != PatchLen || len(got) != PatchLen {
		return false
	}
	if !arpUnwritten(sent) {
		return bytes.Equal(sent[DataStart:PatchLen-1], got[DataStart:PatchLen-1])
	}
	return bytes.Equal(sent[DataStart:arpLo], got[DataStart:arpLo]) &&
		bytes.Equal(sent[arpHi+1:PatchLen-1], got[arpHi+1:PatchLen-1])
}

// ValidatePatch проверяет то, что пришло из браузера, прежде чем отправить это в синтезатор.
func ValidatePatch(m []byte) error {
	if !IsPatch(m) {
		return errors.New("это не патч MiniNova (ожидается SysEx 526 байт)")
	}
	for i := 1; i < PatchLen-1; i++ {
		if m[i] > 0x7F {
			return fmt.Errorf("байт %d = %#x: в теле SysEx допустимы только 0..127", i, m[i])
		}
	}
	return nil
}

func SlotLabel(bank, slot int) string {
	return fmt.Sprintf("%c%03d", 'A'+bank, slot)
}

// ReadSyxFile читает файл и возвращает только дампы патчей и число прочих сообщений.
func ReadSyxFile(path string) (patches [][]byte, other int, err error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, 0, err
	}
	for _, m := range SplitSysex(data) {
		if IsPatch(m) {
			patches = append(patches, m)
		} else {
			other++
		}
	}
	return patches, other, nil
}

// WriteSyxFile атомарно записывает сообщения в файл.
func WriteSyxFile(path string, msgs [][]byte) error {
	var buf bytes.Buffer
	for _, m := range msgs {
		buf.Write(m)
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, buf.Bytes(), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

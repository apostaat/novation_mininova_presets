package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"strings"
)

// MiniNova / UltraNova patch format: a single 526-byte SysEx message.
//
//	0..6   F0 00 20 29 03 01 7F  — Novation header
//	7      00 = edit buffer, 01 = stored patch
//	8      must be 01 when writing (otherwise the patch lands in bank A); 00 in the synth's replies
//	9..10  format version (09 04, 08 04, 09 06 …) — left untouched
//	11     bank (1..3 = A..C on the MiniNova; 0 = edit buffer)
//	12     patch number within the bank, 0..127
//	13..14 usually 00 2A
//	15..30 name, 16 ASCII characters
//	31..524 parameters
//	525    F7
const (
	PatchLen  = 526
	NameOff   = 15
	NameLen   = 16
	NumBanks  = 3
	BankSize  = 128
	NumSlots  = NumBanks * BankSize
	DataStart = NameOff // everything from the name onwards is patch content
)

var novationHeader = []byte{0xF0, 0x00, 0x20, 0x29, 0x03, 0x01, 0x7F}

// SplitSysex splits a byte stream into individual F0..F7 SysEx messages.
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

// IsPatch reports whether the message is a MiniNova/UltraNova patch dump.
func IsPatch(m []byte) bool {
	return len(m) == PatchLen && bytes.HasPrefix(m, novationHeader) && m[PatchLen-1] == 0xF7 && (m[7] == 0x00 || m[7] == 0x01)
}

// IsBufferDump reports whether the message is a dump of the current (edit buffer) patch.
func IsBufferDump(m []byte) bool { return IsPatch(m) && m[7] == 0x00 }

// PatchName returns the patch name without trailing spaces.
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

// SetPatchName writes the name (printable ASCII only, padded with spaces).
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

// ToEditBuffer turns any patch dump into an edit-buffer message:
// the sound is heard immediately, but no memory slot is overwritten.
func ToEditBuffer(m []byte) []byte {
	c := clonePatch(m)
	c[7], c[8], c[11], c[12] = 0, 0, 0, 0
	return c
}

// ToSlot turns a dump into a message that stores it in bank (0..2 = A..C), slot (0..127).
func ToSlot(m []byte, bank, slot int) []byte {
	c := clonePatch(m)
	// [8]=01 means "store in the given bank". With [8]=00 the MiniNova ignores the bank byte
	// and writes to bank A (verified on hardware), even though its own dumps carry 00.
	c[7], c[8] = 0x01, 0x01
	c[11] = byte(bank + 1)
	c[12] = byte(slot)
	return c
}

// Bytes 324..326 hold arpeggiator settings. In most packs they are zero
// ("unset"), and the MiniNova substitutes its defaults (50, 47, 127) on receipt.
const arpLo, arpHi = 324, 326

func arpUnwritten(m []byte) bool { return m[325] == 0 || m[325] == 64 }

// SamePatchContent compares name and parameters of sent (what we sent) and got (what the synth returned),
// ignoring the header and the default arpeggiator substitution.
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

// ValidatePatch checks data coming from the browser before it is sent to the synth.
func ValidatePatch(m []byte) error {
	if !IsPatch(m) {
		return errors.New("not a MiniNova patch (expected a 526-byte SysEx message)")
	}
	for i := 1; i < PatchLen-1; i++ {
		if m[i] > 0x7F {
			return fmt.Errorf("byte %d = %#x: only 0..127 is allowed inside SysEx data", i, m[i])
		}
	}
	return nil
}

func SlotLabel(bank, slot int) string {
	return fmt.Sprintf("%c%03d", 'A'+bank, slot)
}

// ReadSyxFile reads a file and returns only patch dumps plus the count of other messages.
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

// WriteSyxFile writes messages to a file atomically.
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

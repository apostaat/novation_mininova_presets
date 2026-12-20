package main

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"gitlab.com/gomidi/midi/v2"
	"gitlab.com/gomidi/midi/v2/drivers"
	_ "gitlab.com/gomidi/midi/v2/drivers/rtmididrv"
)

// Сообщения-запросы MiniNova/UltraNova (проверены на железе):
//
//	7F 60 21 00 00 00 00  — идентификация, ответ 7F 20 …
//	7F 40 21 00 00 00 00  — дамп edit buffer
//	7F 41 00 00 00 BB PP  — дамп патча из банка BB (1..3), слота PP
var (
	reqIdentify = []byte{0x60, 0x21, 0, 0, 0, 0}
	reqBuffer   = []byte{0x40, 0x21, 0, 0, 0, 0}
)

const (
	replyTimeout = 1500 * time.Millisecond
	writeGap     = 250 * time.Millisecond // пауза после записи патча во флеш
)

func wrapSysex(body []byte) []byte {
	m := append([]byte{}, novationHeader...)
	m = append(m, body...)
	return append(m, 0xF7)
}

type Identity struct {
	Raw      string `json:"raw"`
	Channel  int    `json:"channel"`
	Protect  int    `json:"protect"` // байт 11 ответа; 1 — похоже, защита памяти включена
	Firmware string `json:"firmware"`
}

type waiter struct {
	match func([]byte) bool
	ch    chan []byte
}

// Synth — соединение с MiniNova по USB-MIDI.
type Synth struct {
	mu       sync.Mutex // защищает поля соединения и waiter
	in       drivers.In
	out      drivers.Out
	send     func(midi.Message) error
	stop     func()
	waiter   *waiter
	sysexBuf []byte
	portName string

	opMu sync.Mutex // одна операция обмена с синтезатором за раз

	// OnUnsolicited вызывается для дампов, которые пришли без запроса
	// (например, пользователь нажал Dump на самом синтезаторе).
	OnUnsolicited func([]byte)
}

func (s *Synth) Connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.send != nil
}

func (s *Synth) PortName() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.portName
}

func ListPorts() (ins, outs []string) {
	for _, p := range midi.GetInPorts() {
		ins = append(ins, p.String())
	}
	for _, p := range midi.GetOutPorts() {
		outs = append(outs, p.String())
	}
	return
}

// Connect ищет порты, в имени которых есть match (без учёта регистра).
func (s *Synth) Connect(match string) error {
	s.Disconnect()
	match = strings.ToLower(match)
	var in drivers.In
	var out drivers.Out
	for _, p := range midi.GetInPorts() {
		if strings.Contains(strings.ToLower(p.String()), match) {
			in = p
			break
		}
	}
	for _, p := range midi.GetOutPorts() {
		if strings.Contains(strings.ToLower(p.String()), match) {
			out = p
			break
		}
	}
	if in == nil || out == nil {
		ins, outs := ListPorts()
		return fmt.Errorf("порт %q не найден (входы: %v, выходы: %v)", match, ins, outs)
	}
	stop, err := midi.ListenTo(in, s.receive, midi.UseSysEx())
	if err != nil {
		return fmt.Errorf("не удалось открыть вход %s: %w", in, err)
	}
	send, err := midi.SendTo(out)
	if err != nil {
		stop()
		return fmt.Errorf("не удалось открыть выход %s: %w", out, err)
	}
	s.mu.Lock()
	s.in, s.out, s.send, s.stop, s.portName = in, out, send, stop, strings.TrimSpace(out.String())
	s.mu.Unlock()
	return nil
}

func (s *Synth) Disconnect() {
	s.mu.Lock()
	stop, out, in := s.stop, s.out, s.in
	s.in, s.out, s.send, s.stop, s.portName = nil, nil, nil, nil, ""
	s.mu.Unlock()
	if stop != nil {
		stop()
	}
	if out != nil {
		out.Close()
	}
	if in != nil {
		in.Close()
	}
}

// receive собирает SysEx (на случай, если драйвер отдаёт его кусками) и
// отдаёт его ожидающему запросу или в OnUnsolicited.
func (s *Synth) receive(msg midi.Message, _ int32) {
	b := []byte(msg)
	if len(b) == 0 {
		return
	}
	s.mu.Lock()
	switch {
	case b[0] == 0xF0:
		s.sysexBuf = append(s.sysexBuf[:0], b...)
	case len(s.sysexBuf) > 0:
		s.sysexBuf = append(s.sysexBuf, b...)
	default:
		s.mu.Unlock()
		return // обычные ноты/CC нам не нужны
	}
	if s.sysexBuf[len(s.sysexBuf)-1] != 0xF7 {
		s.mu.Unlock()
		return
	}
	full := append([]byte{}, s.sysexBuf...)
	s.sysexBuf = s.sysexBuf[:0]
	w := s.waiter
	if w != nil && w.match(full) {
		s.waiter = nil
		s.mu.Unlock()
		w.ch <- full
		return
	}
	cb := s.OnUnsolicited
	s.mu.Unlock()
	if cb != nil {
		cb(full)
	}
}

func (s *Synth) rawSend(m []byte) error {
	s.mu.Lock()
	send := s.send
	s.mu.Unlock()
	if send == nil {
		return errors.New("синтезатор не подключён")
	}
	return send(midi.Message(m))
}

// request отправляет сообщение и ждёт ответ, удовлетворяющий match.
func (s *Synth) request(m []byte, match func([]byte) bool) ([]byte, error) {
	w := &waiter{match: match, ch: make(chan []byte, 1)}
	s.mu.Lock()
	s.waiter = w
	s.mu.Unlock()
	if err := s.rawSend(m); err != nil {
		s.mu.Lock()
		s.waiter = nil
		s.mu.Unlock()
		return nil, err
	}
	select {
	case r := <-w.ch:
		return r, nil
	case <-time.After(replyTimeout):
		s.mu.Lock()
		if s.waiter == w {
			s.waiter = nil
		}
		s.mu.Unlock()
		return nil, errors.New("синтезатор не ответил")
	}
}

func (s *Synth) Identify() (*Identity, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	r, err := s.request(wrapSysex(reqIdentify), func(m []byte) bool {
		return len(m) >= 14 && m[7] == 0x20
	})
	if err != nil {
		return nil, err
	}
	return &Identity{
		Raw:      fmt.Sprintf("% X", r),
		Channel:  int(r[13]&0x0F) + 1,
		Protect:  int(r[11]),
		Firmware: fmt.Sprintf("%d.%d / %d", r[9], r[10], r[12]),
	}, nil
}

func (s *Synth) ReadBuffer() ([]byte, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	return s.request(wrapSysex(reqBuffer), IsBufferDump)
}

func (s *Synth) readSlot(bank, slot int) ([]byte, error) {
	req := wrapSysex([]byte{0x41, 0, 0, 0, byte(bank + 1), byte(slot)})
	return s.request(req, func(m []byte) bool {
		return IsPatch(m) && m[7] == 0x01 && int(m[11]) == bank+1 && int(m[12]) == slot
	})
}

func (s *Synth) ReadSlot(bank, slot int) ([]byte, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	return s.readSlot(bank, slot)
}

// ReadAll читает все 384 слота. progress(i) вызывается после каждого.
func (s *Synth) ReadAll(progress func(done int)) ([][]byte, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	all := make([][]byte, NumSlots)
	for i := 0; i < NumSlots; i++ {
		bank, slot := i/BankSize, i%BankSize
		var p []byte
		var err error
		for try := 0; try < 3; try++ {
			if p, err = s.readSlot(bank, slot); err == nil {
				break
			}
		}
		if err != nil {
			return nil, fmt.Errorf("%s: %w", SlotLabel(bank, slot), err)
		}
		all[i] = p
		if progress != nil {
			progress(i + 1)
		}
	}
	return all, nil
}

// SendBuffer отправляет патч в edit buffer: звук меняется сразу, память не трогается.
func (s *Synth) SendBuffer(p []byte) error {
	return s.rawSend(ToEditBuffer(p))
}

// WriteSlot записывает патч в слот и перечитывает его для проверки.
func (s *Synth) WriteSlot(p []byte, bank, slot int) ([]byte, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	if err := s.rawSend(ToSlot(p, bank, slot)); err != nil {
		return nil, err
	}
	time.Sleep(writeGap)
	back, err := s.readSlot(bank, slot)
	if err != nil {
		return nil, fmt.Errorf("записано, но не удалось перечитать %s для проверки: %w", SlotLabel(bank, slot), err)
	}
	if !SamePatchContent(back, p) {
		return back, fmt.Errorf("после записи в %s синтезатор вернул другой патч (%q). Скорее всего, включена защита памяти: Global → Protect → Off", SlotLabel(bank, slot), PatchName(back))
	}
	return back, nil
}

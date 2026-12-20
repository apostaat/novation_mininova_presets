// mininova — библиотекарь и редактор патчей Novation MiniNova.
// Запуск: make run (откроется браузер на http://127.0.0.1:8765).
package main

import (
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"

	"gitlab.com/gomidi/midi/v2"
)

func main() {
	dir := flag.String("dir", ".", "папка с .syx-файлами (библиотека, бэкапы)")
	addr := flag.String("addr", "127.0.0.1:8765", "адрес веб-интерфейса")
	noBrowser := flag.Bool("no-browser", false, "не открывать браузер")
	page := flag.String("open", "/", "какую страницу открыть: / — раскладка, /synth.html — пульт")
	flag.Parse()

	root, err := filepath.Abs(*dir)
	if err != nil {
		log.Fatal(err)
	}
	defer midi.CloseDriver()

	app := NewApp(root)
	if err := app.Connect(); err != nil {
		app.logf("синтезатор пока не найден: %v", err)
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("не удалось занять %s: %v (утилита уже запущена?)", *addr, err)
	}
	url := "http://" + ln.Addr().String()
	log.Printf("библиотека: %s", root)
	log.Printf("интерфейс: %s  (Ctrl+C — выход)", url)
	if !*noBrowser {
		_ = exec.Command("open", url+*page).Start()
	}

	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt)
		<-sig
		app.synth.Disconnect()
		midi.CloseDriver()
		os.Exit(0)
	}()
	log.Fatal(http.Serve(ln, app.Routes()))
}

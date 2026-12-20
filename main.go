// mininova is a patch librarian and editor for the Novation MiniNova.
// Run: make run (opens a browser at http://127.0.0.1:8765).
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
	dir := flag.String("dir", ".", "folder with .syx files (library, backups)")
	addr := flag.String("addr", "127.0.0.1:8765", "web UI address")
	noBrowser := flag.Bool("no-browser", false, "do not open a browser")
	page := flag.String("open", "/", "page to open: / is the memory layout, /synth.html is the console")
	flag.Parse()

	root, err := filepath.Abs(*dir)
	if err != nil {
		log.Fatal(err)
	}
	defer midi.CloseDriver()

	app := NewApp(root)
	if err := app.Connect(); err != nil {
		app.logf("synth not found yet: %v", err)
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("could not listen on %s: %v (is the tool already running?)", *addr, err)
	}
	url := "http://" + ln.Addr().String()
	log.Printf("library: %s", root)
	log.Printf("UI: %s  (Ctrl+C to quit)", url)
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

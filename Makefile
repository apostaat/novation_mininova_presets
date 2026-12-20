BIN := bin/mininova

.PHONY: run synthesize build test clean

# раскладка памяти и библиотекарь
run: build
	./$(BIN) -dir .

# пульт: крутим звук MiniNova с компьютера (можно запускать одновременно с run)
synthesize: build
	./$(BIN) -dir . -addr 127.0.0.1:8766 -open /synth.html

build:
	@mkdir -p bin
	CGO_CFLAGS=-w CGO_CXXFLAGS=-w go build -o $(BIN) .

test:
	go test ./...
	node --test web/codec.test.js

clean:
	rm -rf bin

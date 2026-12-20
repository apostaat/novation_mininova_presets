BIN := bin/mininova

.PHONY: run synthesize build test clean

# memory layout and librarian
run: build
	./$(BIN) -dir .

# console: tweak the MiniNova sound from the computer (can run alongside `run`)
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

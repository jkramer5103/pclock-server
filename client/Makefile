VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
PREFIX ?= /usr
DESTDIR ?=
OUT ?= pclock

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o $(OUT) ./cmd/pclock

install: build
	install -Dm755 $(OUT) $(DESTDIR)$(PREFIX)/bin/pclock
	install -Dm644 packaging/pclock.service $(DESTDIR)$(PREFIX)/lib/systemd/user/pclock.service

check:
	go vet ./...
	test -z "$$(gofmt -l .)"

.PHONY: build install check

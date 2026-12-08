PLUGIN_ID := gemini-web
DIST_DIR := dist

UNAME_S := $(shell uname -s 2>/dev/null || echo Windows_NT)
GOARCH ?= $(strip $(shell go env GOARCH))
GOAMD64 ?= v1
GOARM64 ?= v8.0

ifeq ($(GOARCH),amd64)
GO_PLUGIN_CGO_CFLAGS ?= -march=x86-64
else ifeq ($(GOARCH),arm64)
GO_PLUGIN_CGO_CFLAGS ?= -march=armv8-a
endif

ifeq ($(OS),Windows_NT)
PLUGIN_EXT := dll
else ifeq ($(UNAME_S),Darwin)
PLUGIN_EXT := dylib
else
PLUGIN_EXT := so
endif

OUTPUT := $(DIST_DIR)/$(PLUGIN_ID).$(PLUGIN_EXT)

.PHONY: build test clean

build:
	mkdir -p $(DIST_DIR)
	CGO_ENABLED=1 GOARCH=$(GOARCH) GOAMD64=$(GOAMD64) GOARM64=$(GOARM64) CGO_CFLAGS="$(strip $(GO_PLUGIN_CGO_CFLAGS) $(CGO_CFLAGS))" go build -buildmode=c-shared -trimpath -ldflags="-s -w" -o $(OUTPUT) .
	rm -f $(DIST_DIR)/$(PLUGIN_ID).h

test:
	go test -v ./...

clean:
	rm -rf $(DIST_DIR)

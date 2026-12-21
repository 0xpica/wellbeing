BIN       := wellbeing
UUID      := wellbeing@0xpica.github.io
EXT_SRC   := gnome-extension/$(UUID)
EXT_DIR   := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
APP_ID    := io.github._0xpica.WellbeingApp
APP_DIR   := $(HOME)/.local/share/wellbeing/app
DATA_DIR  := $(HOME)/.local/share
VERSION   ?= $(shell git describe --tags --dirty 2>/dev/null || cat VERSION)

.PHONY: build test install update dist install-extension install-app uninstall logs app

build:
	go build -ldflags "-X main.version=$(VERSION)" -o bin/$(BIN) ./cmd/wellbeing

test:
	go vet ./...
	go test ./...

# Install (or reinstall) for the current user; settings and data are kept.
install: build
	./scripts/install.sh

# Update an existing install; settings, tasks, notes and stats are kept.
update:
	./scripts/update.sh

# Release tarballs (any distro, no Go needed) and .deb packages in dist/.
dist:
	./scripts/dist.sh

install-app:
	rm -rf $(APP_DIR)
	mkdir -p $(APP_DIR)
	cp -r app/wellbeing-app.js app/ui $(APP_DIR)/
	install -Dm644 packaging/$(APP_ID).svg $(DATA_DIR)/icons/hicolor/scalable/apps/$(APP_ID).svg
	sed 's|@APPDIR@|$(APP_DIR)|' packaging/$(APP_ID).desktop > $(DATA_DIR)/applications/$(APP_ID).desktop
	-gtk-update-icon-cache -q -t $(DATA_DIR)/icons/hicolor
	-update-desktop-database -q $(DATA_DIR)/applications

# Run the app from the source tree (WELLBEING_DEBUG enables the web inspector).
app:
	WELLBEING_DEBUG=1 gjs -m app/wellbeing-app.js

install-extension:
	mkdir -p $(EXT_DIR)
	cp $(EXT_SRC)/* $(EXT_DIR)/

uninstall:
	./scripts/uninstall.sh

logs:
	journalctl --user -u wellbeing -f

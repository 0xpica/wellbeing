package desktop

import (
	"os/exec"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

// IdleTime returns how long the user has been idle, using Mutter's idle
// monitor (works on GNOME Wayland). ok is false if it is unavailable.
func IdleTime(conn *dbus.Conn) (time.Duration, bool) {
	var ms uint64
	err := conn.Object("org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core").
		Call("org.gnome.Mutter.IdleMonitor.GetIdletime", 0).Store(&ms)
	if err != nil {
		return 0, false
	}
	return time.Duration(ms) * time.Millisecond, true
}

// ScreenLocked reports whether the GNOME screen shield is active.
func ScreenLocked(conn *dbus.Conn) bool {
	var active bool
	err := conn.Object("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver").
		Call("org.gnome.ScreenSaver.GetActive", 0).Store(&active)
	return err == nil && active
}

const notifSchema = "org.gnome.desktop.notifications"

// SetDND toggles GNOME's "Do Not Disturb" (notification banners).
func SetDND(on bool) error {
	banners := "true"
	if on {
		banners = "false"
	}
	return exec.Command("gsettings", "set", notifSchema, "show-banners", banners).Run()
}

// DNDEnabled reports whether banners are currently suppressed.
func DNDEnabled() bool {
	out, err := exec.Command("gsettings", "get", notifSchema, "show-banners").Output()
	return err == nil && strings.TrimSpace(string(out)) == "false"
}

// Open opens a URL with the default handler.
func Open(url string) error {
	return exec.Command("xdg-open", url).Start()
}

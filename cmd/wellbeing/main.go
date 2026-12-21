// Command wellbeing is a personal assistant daemon for the GNOME desktop:
// calendar sync, meeting alerts, break and water reminders, focus sessions
// and the occasional quote, surfaced in a top-bar "notch".
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/godbus/dbus/v5"

	"github.com/0xpica/wellbeing/internal/assistant"
	"github.com/0xpica/wellbeing/internal/bus"
	"github.com/0xpica/wellbeing/internal/calendar"
	"github.com/0xpica/wellbeing/internal/config"
	"github.com/0xpica/wellbeing/internal/data"
	"github.com/0xpica/wellbeing/internal/desktop"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `wellbeing — your personal assistant in the GNOME top bar

Usage:
  wellbeing daemon          run the background service (normally via systemd)
  wellbeing status          show agenda, break timer and today's stats
  wellbeing break           start a break now
  wellbeing skip            skip the current / pending break
  wellbeing snooze          snooze break reminders
  wellbeing focus [MIN]     start a focus session (DND on)
  wellbeing unfocus         end the focus session
  wellbeing quote           show a new quote
  wellbeing water           log a glass of water
  wellbeing remind KIND     show the water or break reminder now (KIND: water, break)
  wellbeing pause|resume    pause or resume wellbeing reminders
  wellbeing sync            re-sync calendars now
  wellbeing config          print the config file path
  wellbeing version         print the version
`

func main() {
	if len(os.Args) < 2 {
		fmt.Print(usage)
		os.Exit(2)
	}
	var err error
	switch cmd := os.Args[1]; cmd {
	case "daemon":
		err = runDaemon()
	case "config":
		fmt.Println(config.Path())
	case "version", "--version":
		fmt.Println(version)
	case "-h", "--help", "help":
		fmt.Print(usage)
	default:
		err = runClient(cmd, os.Args[2:])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "wellbeing:", err)
		os.Exit(1)
	}
}

func runDaemon() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return fmt.Errorf("session bus: %w", err)
	}
	defer conn.Close()

	store, err := data.Open(data.Dir())
	if err != nil {
		return fmt.Errorf("load tasks and notes: %w", err)
	}
	notifier := desktop.NewNotifier(conn)
	a := assistant.New(cfg, conn, notifier, store)
	if err := bus.Export(conn, a); err != nil {
		return err
	}

	if err := calendar.WatchSources(conn); err != nil {
		slog.Warn("cannot watch online accounts", "err", err)
	}
	signals := make(chan *dbus.Signal, 64)
	conn.Signal(signals)
	go func() {
		for sig := range signals {
			notifier.HandleSignal(sig)
			a.HandleSignal(sig)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	slog.Info("wellbeing started", "config", config.Path(), "calendars", len(cfg.Calendars))
	a.Run(ctx)
	slog.Info("wellbeing stopped")
	return nil
}

func runClient(cmd string, args []string) error {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return err
	}
	defer conn.Close()
	obj := conn.Object(bus.Name, bus.Path)
	call := func(method string, a ...any) *dbus.Call {
		return obj.Call(bus.Iface+"."+method, 0, a...)
	}

	var c *dbus.Call
	switch cmd {
	case "status":
		var js string
		if err := call("GetState").Store(&js); err != nil {
			return notRunning(err)
		}
		var s assistant.State
		if err := json.Unmarshal([]byte(js), &s); err != nil {
			return err
		}
		printStatus(s)
		return nil
	case "quote":
		var js string
		if err := call("NewQuote").Store(&js); err != nil {
			return notRunning(err)
		}
		var q struct{ Text, Author string }
		_ = json.Unmarshal([]byte(js), &q)
		fmt.Printf("“%s”\n  — %s\n", q.Text, q.Author)
		return nil
	case "break":
		c = call("TakeBreak")
	case "skip":
		c = call("SkipBreak")
	case "snooze":
		c = call("SnoozeBreak")
	case "focus":
		var mins uint64
		if len(args) > 0 {
			if mins, err = strconv.ParseUint(args[0], 10, 32); err != nil {
				return fmt.Errorf("focus: minutes must be a number")
			}
		}
		c = call("StartFocus", uint32(mins))
	case "unfocus":
		c = call("StopFocus")
	case "water":
		c = call("DrankWater")
	case "remind":
		if len(args) != 1 {
			return fmt.Errorf("usage: wellbeing remind water|break")
		}
		c = call("RemindNow", args[0])
	case "pause":
		c = call("SetPaused", true)
	case "resume":
		c = call("SetPaused", false)
	case "sync":
		c = call("Sync")
	default:
		fmt.Print(usage)
		return fmt.Errorf("unknown command %q", cmd)
	}
	if c.Err != nil {
		return notRunning(c.Err)
	}
	fmt.Println("ok")
	return nil
}

func notRunning(err error) error {
	if strings.Contains(err.Error(), "ServiceUnknown") || strings.Contains(err.Error(), "was not provided") {
		return fmt.Errorf("daemon is not running (systemctl --user start wellbeing)")
	}
	return err
}

func printStatus(s assistant.State) {
	now := time.Now()
	fmt.Printf("Today, %s\n", now.Format("Mon 2 Jan"))
	if len(s.Today) == 0 {
		fmt.Println("  (no events)")
	}
	for _, e := range s.Today {
		when := e.Start.Format("15:04") + "–" + e.End.Format("15:04")
		if e.AllDay {
			when = "all day    "
		}
		mark := " "
		switch {
		case !e.AllDay && !e.Start.After(now) && e.End.After(now):
			mark = "●"
		case !e.AllDay && !e.End.After(now):
			mark = "✓"
		}
		join := ""
		if e.JoinURL != "" {
			join = "  ↗ " + e.JoinURL
		}
		fmt.Printf("  %s %s  %s  [%s]%s\n", mark, when, e.Title, e.Calendar, join)
	}

	fmt.Println()
	switch {
	case s.Paused:
		fmt.Println("Reminders: paused")
	case !s.FocusUntil.IsZero():
		fmt.Printf("Focus: until %s (%s left)\n", s.FocusUntil.Format("15:04"), short(s.FocusUntil.Sub(now)))
	}
	switch {
	case s.Break.Active != "":
		fmt.Printf("On a %s break — %s left\n", s.Break.Active, short(s.Break.EndsAt.Sub(now)))
	case s.Break.Pending != "":
		fmt.Println("A break is due! Run `wellbeing break`.")
	case !s.Break.NextLongAt.IsZero():
		fmt.Printf("Next eye break ~%s · next long break ~%s\n",
			s.Break.NextMicroAt.Format("15:04"), s.Break.NextLongAt.Format("15:04"))
	}
	fmt.Printf("Active today: %s · breaks taken: %d · skipped: %d\n",
		short(time.Duration(s.ActiveMins)*time.Minute), s.BreaksTaken, s.BreaksSkip)

	fmt.Printf("\n“%s”\n  — %s\n", s.Quote.Text, s.Quote.Author)

	if len(s.Calendars) > 0 {
		fmt.Println()
		for _, c := range s.Calendars {
			state := "ok"
			switch {
			case !c.Enabled:
				state = "hidden"
			case c.Error != "":
				state = "error: " + c.Error
			}
			name := c.Name
			if c.Account != "" {
				name = c.Account + " / " + c.Name
			}
			fmt.Printf("  %s: %d events, synced %s ago (%s)\n", name, c.Events,
				short(now.Sub(c.LastSync)), state)
		}
	} else {
		fmt.Println("\nNo calendars yet. Sign in under Settings > Online Accounts, or open the Wellbeing app.")
	}
}

func short(d time.Duration) string {
	d = d.Round(time.Second)
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	default:
		return fmt.Sprintf("%dh%02dm", int(d.Hours()), int(d.Minutes())%60)
	}
}

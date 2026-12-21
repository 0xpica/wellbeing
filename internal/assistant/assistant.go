// Package assistant is the brain of the daemon: it tracks activity, decides
// when to nudge you, and publishes a State snapshot for the panel extension.
package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/godbus/dbus/v5"

	"github.com/0xpica/wellbeing/internal/calendar"
	"github.com/0xpica/wellbeing/internal/config"
	"github.com/0xpica/wellbeing/internal/data"
	"github.com/0xpica/wellbeing/internal/desktop"
	"github.com/0xpica/wellbeing/internal/quotes"
)

const (
	tickEvery = 5 * time.Second
	// Input within this window counts as "actively working".
	activeIdle = 60 * time.Second

	BreakMicro = "micro"
	BreakLong  = "long"

	tagBreak   = "break"
	tagWater   = "water"
	tagMeeting = "meeting"
)

type Assistant struct {
	cfg      config.Config
	conn     *dbus.Conn
	notifier *desktop.Notifier
	store    *calendar.Store
	syncNow  chan struct{}
	reload   chan struct{}
	onChange func(state string)
	onData   func(kind string)
	hist     *history
	data     *data.Store

	mu sync.Mutex

	lastTick      time.Time
	sinceMicro    time.Duration // active time since the last eye break
	sinceLong     time.Duration // active time since the last proper break
	idleResetDone bool
	snoozeUntil   time.Time
	pending       string    // break that is due and waiting for the user
	pendingAt     time.Time // when we last nagged about it
	onBreak       string
	breakEnds     time.Time

	focusUntil   time.Time
	focusStarted time.Time
	setDND       bool

	quote      quotes.Quote
	quoteTimes []time.Time

	lastWater  time.Time
	waterDue   bool            // reminded, waiting for "I drank it"
	waterAskAt time.Time       // when to ask again if not confirmed
	notified   map[string]bool // meeting reminders already sent

	day          string
	activeToday  time.Duration
	focusToday   time.Duration
	water        int
	lastSave     time.Time
	started      time.Time
	breaksTaken  int
	breaksSkip   int
	morningDone  bool
	eveningDone  bool
	paused       bool
	lastSnapshot string
}

func New(cfg config.Config, conn *dbus.Conn, n *desktop.Notifier, d *data.Store) *Assistant {
	cache := os.Getenv("XDG_CACHE_HOME")
	if cache == "" {
		home, _ := os.UserHomeDir()
		cache = filepath.Join(home, ".cache")
	}
	now := time.Now()
	a := &Assistant{
		cfg:       cfg,
		conn:      conn,
		notifier:  n,
		store:     calendar.NewStore(filepath.Join(cache, "wellbeing")),
		syncNow:   make(chan struct{}, 1),
		reload:    make(chan struct{}, 1),
		hist:      loadHistory(historyPath()),
		data:      d,
		onData:    func(string) {},
		onChange:  func(string) {},
		lastTick:  now,
		lastWater: now,
		quote:     quotes.Random(quotes.Quote{}),
		notified:  map[string]bool{},
		lastSave:  now,
		started:   now,
	}
	a.rollDay(now)
	a.store.SetStyles(cfg.Styles)
	n.SetSound(cfg.Sound.ThemeName(), cfg.Sound.PlayFor == "all")
	return a
}

// Notifier returns the notification sender, for the D-Bus API.
func (a *Assistant) Notifier() *desktop.Notifier { return a.notifier }

// OnChange registers the callback fired with the JSON state whenever it changes.
func (a *Assistant) OnChange(f func(string)) { a.onChange = f }

// OnData registers the callback fired when tasks or notes change.
func (a *Assistant) OnData(f func(kind string)) { a.onData = f }

// Data returns the task and note store.
func (a *Assistant) Data() *data.Store { return a.data }

// Changed tells listeners that tasks or notes changed ("tasks", "notes").
func (a *Assistant) Changed(kind string) {
	a.onData(kind)
	a.publish()
}

// Store returns the calendar store.
func (a *Assistant) Calendars() *calendar.Store { return a.store }

// Run drives the assistant until ctx is cancelled.
func (a *Assistant) Run(ctx context.Context) {
	go a.syncLoop(ctx)
	t := time.NewTicker(tickEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			a.shutdown()
			return
		case now := <-t.C:
			a.tick(now)
			a.publish()
		}
	}
}

// syncLoop reads account calendars every minute (a cheap local read from
// Evolution's cache) and downloads iCal feeds every sync_interval.
func (a *Assistant) syncLoop(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	var lastFull time.Time
	force := true
	for {
		cfg := a.Config()
		full := force || time.Since(lastFull) >= cfg.SyncInterval.Duration
		sctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		if full {
			lastFull = time.Now()
			a.store.SyncFeeds(sctx, cfg.Calendars)
		}
		exclude := cfg.Accounts.Exclude
		if !cfg.Accounts.Enabled {
			exclude = nil
		}
		accErr := a.store.SyncAccounts(sctx, a.conn, exclude, full)
		cancel()
		if !cfg.Accounts.Enabled {
			a.store.DisableAccounts()
		}
		if full {
			if accErr != nil {
				slog.Warn("account calendars", "err", accErr)
			}
			for _, st := range a.store.Statuses() {
				if st.Error != "" {
					slog.Warn("calendar sync", "calendar", st.Name, "err", st.Error)
				} else if st.Enabled {
					slog.Info("calendar synced", "calendar", st.Name, "kind", st.Kind, "events", st.Events)
				}
			}
		}
		a.publish()

		force = false
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-a.syncNow:
			force = true
		case <-a.reload:
			force = true
		}
		// Coalesce bursts (e.g. a new account adds several calendars at once).
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
		select {
		case <-a.syncNow:
		default:
		}
	}
}

// HandleSignal re-syncs when accounts or calendars change in GNOME.
func (a *Assistant) HandleSignal(sig *dbus.Signal) {
	if calendar.IsSourceChange(sig) {
		a.requestSync()
	}
}

func (a *Assistant) tick(now time.Time) {
	idle, idleOK := desktop.IdleTime(a.conn)
	locked := desktop.ScreenLocked(a.conn)
	timed, current := a.upcoming(now)
	a.tickTasks(now)

	a.mu.Lock()
	defer a.mu.Unlock()

	dt := now.Sub(a.lastTick)
	a.lastTick = now
	if dt > time.Minute {
		// Suspended or the daemon was stalled: treat the gap as time away.
		idle = max(idle, dt)
		a.requestSync()
	}
	if now.Format(time.DateOnly) != a.day {
		a.rollDay(now)
	}

	active := !locked && (!idleOK || idle < activeIdle)
	if active {
		a.idleResetDone = false
		a.sinceMicro += dt
		a.sinceLong += dt
		a.activeToday += dt
		if now.Before(a.focusUntil) {
			a.focusToday += dt
		}
	}
	if now.Sub(a.lastSave) >= time.Minute {
		a.lastSave = now
		a.saveStats()
	}
	if (locked || idle >= a.cfg.Breaks.IdleReset.Duration) && !a.idleResetDone {
		// You stepped away on your own: that counts as a break.
		a.idleResetDone = true
		a.sinceMicro, a.sinceLong = 0, 0
		if a.pending != "" {
			a.pending = ""
			a.notifier.Close(tagBreak)
		}
	}

	work := a.cfg.WorkHours.InWorkHours(now)
	focusing := now.Before(a.focusUntil)
	inMeeting := current != nil

	a.tickFocus(focusing)
	a.tickBreaks(now, work && !a.paused && !focusing && !inMeeting)
	if a.cfg.Meetings.Enabled {
		a.tickMeetings(now, timed)
	}
	if work && active && !a.paused && !focusing && !inMeeting {
		a.tickQuotes(now)
		a.tickWater(now)
		a.tickMorning(now)
	}
	a.tickEvening(now, work)
}

func (a *Assistant) rollDay(now time.Time) {
	if a.day != "" {
		a.saveStats()
	}
	a.day = now.Format(time.DateOnly)
	// Restore today's counters if the daemon restarted mid-day.
	d := a.hist.days[a.day]
	a.activeToday = time.Duration(d.ActiveMinutes) * time.Minute
	a.focusToday = time.Duration(d.FocusMinutes) * time.Minute
	a.breaksTaken, a.breaksSkip, a.water = d.BreaksTaken, d.BreaksSkipped, d.Water
	a.morningDone, a.eveningDone = false, false
	a.notified = map[string]bool{}
	a.scheduleQuotes(now)
}

// --- breaks ---------------------------------------------------------------

func (a *Assistant) tickBreaks(now time.Time, allowed bool) {
	b := a.cfg.Breaks
	if a.onBreak != "" && !now.Before(a.breakEnds) {
		kind := a.onBreak
		a.onBreak = ""
		if kind == BreakLong {
			a.notifier.Send(desktop.Notification{
				Summary: "Break's over — welcome back",
				Body:    a.quote.Text + "\n— " + a.quote.Author,
				Tag:     tagBreak, Urgency: desktop.Low, Icon: "emblem-ok-symbolic", Reminder: true,
			})
		} else {
			a.notifier.Close(tagBreak)
		}
	}
	if !b.Enabled || !allowed || a.onBreak != "" || now.Before(a.snoozeUntil) {
		return
	}

	switch {
	case a.sinceLong >= b.LongInterval.Duration:
		// The reminder stays on screen until answered; if it was closed
		// without an answer, ask again after the snooze interval.
		if a.pending == BreakLong && (a.notifier.IsOpen(tagBreak) || now.Sub(a.pendingAt) < b.Snooze.Duration) {
			return
		}
		a.pending, a.pendingAt = BreakLong, now
		a.notifier.Send(desktop.Notification{
			Summary: fmt.Sprintf("Time for a %s break", humanDur(b.LongDuration.Duration)),
			Body: fmt.Sprintf("You've been at it for %s. Stand up, stretch, refill your water.",
				humanDur(a.sinceLong)),
			Icon: "preferences-desktop-accessibility", Tag: tagBreak, Persistent: true,
			Actions: []desktop.Action{
				{Key: "start", Label: "Start break", Do: func() { a.TakeBreak() }},
				{Key: "snooze", Label: "Snooze " + humanDur(b.Snooze.Duration), Do: func() { a.SnoozeBreak() }},
				{Key: "skip", Label: "Skip", Do: func() { a.SkipBreak() }},
			},
		})
	case a.sinceMicro >= b.MicroInterval.Duration:
		// Eye breaks are short, so they start right away.
		a.startBreakLocked(now, BreakMicro)
		a.notifier.Send(desktop.Notification{
			Summary: "Eye break",
			Body: fmt.Sprintf("Look at something ~20 feet away for %s. Blink a few times.",
				humanDur(b.MicroDuration.Duration)),
			Icon: "view-reveal-symbolic", Urgency: desktop.Normal, Tag: tagBreak, Reminder: true,
			Actions: []desktop.Action{{Key: "skip", Label: "Skip", Do: func() { a.SkipBreak() }}},
		})
	}
}

func (a *Assistant) startBreakLocked(now time.Time, kind string) {
	dur := a.cfg.Breaks.MicroDuration.Duration
	if kind == BreakLong {
		dur = a.cfg.Breaks.LongDuration.Duration
		a.sinceLong = 0
		a.breaksTaken++
	}
	a.sinceMicro = 0
	a.pending = ""
	a.onBreak = kind
	a.breakEnds = now.Add(dur)
}

// TakeBreak starts the pending (or a long) break now.
func (a *Assistant) TakeBreak() {
	a.mu.Lock()
	a.startBreakLocked(time.Now(), BreakLong)
	a.mu.Unlock()
	a.notifier.Send(desktop.Notification{
		Summary: "Break started",
		Body:    "Step away from the screen. I'll let you know when it's over.",
		Icon:    "preferences-desktop-accessibility", Urgency: desktop.Low, Tag: tagBreak,
	})
	a.publish()
}

// SkipBreak dismisses the current or pending break.
func (a *Assistant) SkipBreak() {
	a.mu.Lock()
	kind := a.pending
	if a.onBreak != "" {
		kind = a.onBreak
	}
	a.onBreak, a.pending = "", ""
	a.sinceMicro = 0
	if kind == BreakLong || kind == "" {
		a.sinceLong = 0
		a.breaksSkip++
	}
	a.mu.Unlock()
	a.notifier.Close(tagBreak)
	a.publish()
}

// SnoozeBreak postpones break reminders.
func (a *Assistant) SnoozeBreak() {
	a.mu.Lock()
	a.pending = ""
	a.onBreak = ""
	a.snoozeUntil = time.Now().Add(a.cfg.Breaks.Snooze.Duration)
	a.mu.Unlock()
	a.notifier.Close(tagBreak)
	a.publish()
}

// --- focus ----------------------------------------------------------------

func (a *Assistant) tickFocus(focusing bool) {
	if focusing || a.focusUntil.IsZero() {
		return
	}
	a.focusUntil = time.Time{}
	a.restoreDND()
	a.notifier.Send(desktop.Notification{
		Summary: "Focus session complete",
		Body:    "Nice work. A short break will help you keep going.",
		Icon:    "emblem-ok-symbolic", Tag: tagBreak, Reminder: true,
		Actions: []desktop.Action{
			{Key: "start", Label: "Take a break", Do: func() { a.TakeBreak() }},
			{Key: "again", Label: "Another round", Do: func() { a.StartFocus(0) }},
		},
	})
}

// StartFocus begins a focus session; minutes == 0 uses the configured default.
func (a *Assistant) StartFocus(minutes uint32) {
	a.mu.Lock()
	d := a.cfg.Focus.Default.Duration
	if minutes > 0 {
		d = time.Duration(minutes) * time.Minute
	}
	a.focusStarted = time.Now()
	a.focusUntil = a.focusStarted.Add(d)
	if a.cfg.Focus.DND && !a.setDND && !desktop.DNDEnabled() {
		if err := desktop.SetDND(true); err == nil {
			a.setDND = true
		}
	}
	a.mu.Unlock()
	a.publish()
}

func (a *Assistant) StopFocus() {
	a.mu.Lock()
	a.focusUntil = time.Time{}
	a.restoreDND()
	a.mu.Unlock()
	a.publish()
}

func (a *Assistant) restoreDND() {
	if a.setDND {
		_ = desktop.SetDND(false)
		a.setDND = false
	}
}

func (a *Assistant) shutdown() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.restoreDND()
	a.saveStats()
}

func (a *Assistant) todayStats() DayStats {
	return DayStats{
		Day:           a.day,
		ActiveMinutes: int(a.activeToday / time.Minute),
		FocusMinutes:  int(a.focusToday / time.Minute),
		BreaksTaken:   a.breaksTaken,
		BreaksSkipped: a.breaksSkip,
		Water:         a.water,
	}
}

func (a *Assistant) saveStats() {
	a.hist.put(a.todayStats())
	if err := a.hist.save(); err != nil {
		slog.Warn("save history", "err", err)
	}
}

// Config returns a copy of the live configuration.
func (a *Assistant) Config() config.Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cfg
}

// SetConfig validates, saves and applies a new configuration without a restart.
func (a *Assistant) SetConfig(cfg config.Config) error {
	if err := config.Save(cfg); err != nil {
		return err
	}
	a.mu.Lock()
	a.cfg = cfg
	a.scheduleQuotes(time.Now())
	a.mu.Unlock()
	a.store.SetStyles(cfg.Styles)
	a.notifier.SetSound(cfg.Sound.ThemeName(), cfg.Sound.PlayFor == "all")
	select {
	case a.reload <- struct{}{}:
	default:
	}
	a.requestSync()
	a.publish()
	return nil
}

// --- tasks ----------------------------------------------------------------

func (a *Assistant) tickTasks(now time.Time) {
	due := a.data.DueReminders(now)
	for _, t := range due {
		a.sendTaskReminder(t)
	}
	if len(due) > 0 {
		a.Changed("tasks")
	}
}

func (a *Assistant) sendTaskReminder(t data.Task) {
	body := "Due now"
	if when, hasTime, ok := t.DueTime(); ok && hasTime {
		body = "Due " + when.Format("15:04")
	}
	emoji := ""
	if l, ok := a.data.List(t.ListID); ok {
		body += " · " + l.Name
		emoji = l.Emoji
	}
	if t.Notes != "" {
		body += "\n" + t.Notes
	}
	id := t.ID
	a.notifier.Send(desktop.Notification{
		Summary: strings.TrimSpace(emoji + " " + t.Title),
		Body:    body, Icon: "task-due", Tag: "task" + id, Reminder: true,
		Urgency: map[bool]desktop.Urgency{true: desktop.Critical, false: desktop.Normal}[t.Priority == 3],
		Actions: []desktop.Action{
			{Key: "done", Label: "Mark done", Do: func() {
				if _, err := a.data.SetDone(id, true); err == nil {
					a.Changed("tasks")
				}
			}},
			{Key: "snooze", Label: "Snooze 10 min", Do: func() {
				if err := a.data.Snooze(id, 10*time.Minute); err == nil {
					a.Changed("tasks")
				}
			}},
		},
	})
}

// --- meetings -------------------------------------------------------------

// upcoming returns timed events in the next 24h and the event happening now.
func (a *Assistant) upcoming(now time.Time) (timed []calendar.Event, current *calendar.Event) {
	for _, e := range a.store.Between(now, now.Add(24*time.Hour)) {
		if e.AllDay {
			continue
		}
		timed = append(timed, e)
		if current == nil && !e.Start.After(now) && e.End.After(now) {
			current = &e
		}
	}
	return timed, current
}

func (a *Assistant) tickMeetings(now time.Time, events []calendar.Event) {
	offsets := a.cfg.Meetings.RemindBefore
	sort.Slice(offsets, func(i, j int) bool { return offsets[i].Duration < offsets[j].Duration })
	for _, e := range events {
		if !e.Start.After(now) {
			continue
		}
		until := e.Start.Sub(now)
		// Send only the tightest reminder that applies, once.
		for _, off := range offsets {
			if until > off.Duration {
				continue
			}
			key := fmt.Sprintf("%s|%s", e.Key(), off)
			if !a.notified[key] {
				a.sendMeetingReminder(e, until)
				for _, o := range offsets {
					if o.Duration >= off.Duration {
						a.notified[fmt.Sprintf("%s|%s", e.Key(), o)] = true
					}
				}
			}
			break
		}
	}
}

func (a *Assistant) sendMeetingReminder(e calendar.Event, until time.Duration) {
	body := e.Start.Format("15:04") + " – " + e.End.Format("15:04")
	if e.Location != "" && !strings.HasPrefix(e.Location, "http") {
		body += " · " + e.Location
	}
	body += " · " + e.Calendar
	n := desktop.Notification{
		Summary: strings.TrimSpace(e.Emoji + " " + fmt.Sprintf("%s in %s", e.Title, humanDur(until.Round(time.Minute)))),
		Body:    body, Icon: "x-office-calendar", Tag: tagMeeting + e.Key(), Reminder: true,
		Urgency: desktop.Normal,
	}
	if until <= 2*time.Minute {
		n.Urgency = desktop.Critical
	}
	if e.JoinURL != "" {
		url := e.JoinURL
		n.Actions = []desktop.Action{{Key: "join", Label: "Join", Do: func() { _ = desktop.Open(url) }}}
	}
	a.notifier.Send(n)
}

// --- quotes, water, daily summaries --------------------------------------

func (a *Assistant) scheduleQuotes(now time.Time) {
	a.quoteTimes = nil
	if !a.cfg.Quotes.Enabled || a.cfg.Quotes.PerDay <= 0 {
		return
	}
	start, _ := time.Parse("15:04", a.cfg.WorkHours.Start)
	end, _ := time.Parse("15:04", a.cfg.WorkHours.End)
	y, m, d := now.Date()
	from := time.Date(y, m, d, start.Hour(), start.Minute(), 0, 0, time.Local).Add(30 * time.Minute)
	to := time.Date(y, m, d, end.Hour(), end.Minute(), 0, 0, time.Local)
	if to.Sub(from) <= 0 {
		return
	}
	// One random moment per equal slice of the day keeps them spread out.
	slice := to.Sub(from) / time.Duration(a.cfg.Quotes.PerDay)
	for i := range a.cfg.Quotes.PerDay {
		t := from.Add(time.Duration(i)*slice + time.Duration(rand.Int64N(int64(slice))))
		if t.After(now) {
			a.quoteTimes = append(a.quoteTimes, t)
		}
	}
}

func (a *Assistant) tickQuotes(now time.Time) {
	if len(a.quoteTimes) == 0 || now.Before(a.quoteTimes[0]) {
		return
	}
	a.quoteTimes = a.quoteTimes[1:]
	a.quote = quotes.Random(a.quote)
	a.notifier.Send(desktop.Notification{
		Summary: a.quote.Author,
		Body:    a.quote.Text,
		Icon:    "starred-symbolic", Urgency: desktop.Low, Tag: "quote",
	})
}

// waterRetry is how long to wait before asking again when a water
// reminder was closed or postponed without confirming.
const waterRetry = 15 * time.Minute

// tickWater asks you to drink water and keeps asking until you confirm.
func (a *Assistant) tickWater(now time.Time) {
	h := a.cfg.Hydration
	if !h.Enabled {
		a.waterDue = false
		return
	}
	if !a.waterDue {
		if now.Sub(a.lastWater) < h.Interval.Duration {
			return
		}
		a.waterDue = true
	} else if a.notifier.IsOpen(tagWater) || now.Before(a.waterAskAt) {
		return
	}
	a.waterAskAt = now.Add(waterRetry)
	a.notifier.Send(desktop.Notification{
		Summary:    "Time for a glass of water",
		Body:       "Stay hydrated. Confirm once you've had a glass.",
		Icon:       "weather-showers-scattered-symbolic",
		Tag:        tagWater,
		Persistent: true,
		Actions: []desktop.Action{
			{Key: "drank", Label: "I drank it", Do: func() { a.DrankWater() }},
			{Key: "later", Label: "Remind me in 15 min", Do: func() { a.LaterWater() }},
		},
		OnDismiss: func() { a.LaterWater() },
	})
}

// RemindNow shows the water or break reminder immediately (for testing
// and for the "remind" CLI command), outside the usual schedule.
func (a *Assistant) RemindNow(kind string) error {
	now := time.Now()
	a.mu.Lock()
	defer a.mu.Unlock()
	switch kind {
	case "water":
		a.waterDue, a.waterAskAt = true, time.Time{}
		a.notifier.Close(tagWater)
		a.tickWater(now)
	case "break":
		a.onBreak, a.pending, a.snoozeUntil = "", "", time.Time{}
		a.sinceLong = a.cfg.Breaks.LongInterval.Duration
		a.notifier.Close(tagBreak)
		a.tickBreaks(now, true)
	default:
		return fmt.Errorf("unknown reminder %q (use water or break)", kind)
	}
	return nil
}

// LaterWater postpones an unconfirmed water reminder.
func (a *Assistant) LaterWater() {
	a.mu.Lock()
	a.waterAskAt = time.Now().Add(waterRetry)
	a.mu.Unlock()
	a.notifier.Close(tagWater)
	a.publish()
}

func (a *Assistant) tickMorning(now time.Time) {
	// Wait for the first calendar sync so the brief isn't empty.
	if a.morningDone || a.lastTick.Sub(a.started) < 20*time.Second {
		return
	}
	a.morningDone = true
	y, m, d := now.Date()
	eod := time.Date(y, m, d, 23, 59, 59, 0, time.Local)
	var timed []calendar.Event
	for _, e := range a.store.Between(now, eod) {
		if !e.AllDay {
			timed = append(timed, e)
		}
	}
	body := "Your calendar is clear today. Great day for deep work."
	if len(timed) > 0 {
		body = fmt.Sprintf("%d event%s left today. Next: %s at %s.",
			len(timed), plural(len(timed)), timed[0].Title, timed[0].Start.Format("15:04"))
	}
	a.notifier.Send(desktop.Notification{
		Summary: greeting(now),
		Body:    body + "\n\n“" + a.quote.Text + "” — " + a.quote.Author,
		Icon:    "weather-clear-symbolic", Urgency: desktop.Low, Tag: "brief",
	})
}

func (a *Assistant) tickEvening(now time.Time, work bool) {
	if work || a.eveningDone || a.activeToday < 30*time.Minute || now.Format(time.DateOnly) != a.day {
		return
	}
	end, _ := time.Parse("15:04", a.cfg.WorkHours.End)
	if now.Hour()*60+now.Minute() < end.Hour()*60+end.Minute() {
		return // before work started, not after it ended
	}
	a.eveningDone = true
	a.notifier.Send(desktop.Notification{
		Summary: "Time to wrap up",
		Body: fmt.Sprintf("You were active for %s today and took %d break%s. Log off and recharge.",
			humanDur(a.activeToday.Round(time.Minute)), a.breaksTaken, plural(a.breaksTaken)),
		Icon: "weather-clear-night-symbolic", Urgency: desktop.Low, Tag: "brief",
	})
}

// NewQuote replaces the current quote.
func (a *Assistant) NewQuote() quotes.Quote {
	a.mu.Lock()
	a.quote = quotes.Random(a.quote)
	q := a.quote
	a.mu.Unlock()
	a.publish()
	return q
}

func (a *Assistant) DrankWater() {
	a.mu.Lock()
	a.lastWater = time.Now()
	a.water++
	a.waterDue = false
	a.mu.Unlock()
	a.notifier.Close(tagWater)
	a.publish()
}

func (a *Assistant) SetPaused(p bool) {
	a.mu.Lock()
	a.paused = p
	if p {
		a.pending, a.onBreak = "", ""
	}
	a.mu.Unlock()
	a.notifier.Close(tagBreak)
	a.publish()
}

// Sync triggers an immediate calendar refresh.
func (a *Assistant) Sync() { a.requestSync() }

func (a *Assistant) requestSync() {
	select {
	case a.syncNow <- struct{}{}:
	default:
	}
}

// --- state ----------------------------------------------------------------

type BreakState struct {
	Enabled     bool      `json:"enabled"`
	Active      string    `json:"active,omitempty"` // "micro" | "long" while on a break
	EndsAt      time.Time `json:"ends_at,omitzero"`
	Pending     string    `json:"pending,omitempty"`
	NextMicroAt time.Time `json:"next_micro_at,omitzero"`
	NextLongAt  time.Time `json:"next_long_at,omitzero"`
	SnoozedTill time.Time `json:"snoozed_until,omitzero"`
}

type State struct {
	Current     *calendar.Event   `json:"current"`
	Next        *calendar.Event   `json:"next"`
	Today       []calendar.Event  `json:"today"`
	Tomorrow    []calendar.Event  `json:"tomorrow"`
	Week        []calendar.Event  `json:"week"` // today and the next 6 days
	Break       BreakState        `json:"break"`
	FocusUntil  time.Time         `json:"focus_until,omitzero"`
	FocusStart  time.Time         `json:"focus_started,omitzero"`
	Quote       quotes.Quote      `json:"quote"`
	Paused      bool              `json:"paused"`
	InWorkHours bool              `json:"in_work_hours"`
	ActiveMins  int               `json:"active_minutes"`
	BreaksTaken int               `json:"breaks_taken"`
	BreaksSkip  int               `json:"breaks_skipped"`
	FocusMins   int               `json:"focus_minutes"`
	Water       int               `json:"water"`
	WaterDue    bool              `json:"water_due"`
	History     []DayStats        `json:"history"` // last 7 days, oldest first
	Calendars   []calendar.Status `json:"calendars"`
	// Open tasks due today or earlier, most urgent first.
	TasksToday   []data.Task `json:"tasks_today"`
	TasksOverdue int         `json:"tasks_overdue"`
}

func (a *Assistant) State() State {
	now := time.Now()
	y, m, d := now.Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, time.Local)
	timed, current := a.upcoming(now)

	s := State{
		Current:   current,
		Today:     a.store.Between(today, today.AddDate(0, 0, 1)),
		Tomorrow:  a.store.Between(today.AddDate(0, 0, 1), today.AddDate(0, 0, 2)),
		Week:      a.store.Between(today, today.AddDate(0, 0, 7)),
		Calendars: a.store.Statuses(),
	}
	s.TasksToday, s.TasksOverdue = a.data.Agenda(now)
	if s.TasksToday == nil {
		s.TasksToday = []data.Task{}
	}
	for _, e := range timed {
		if e.Start.After(now) {
			s.Next = &e
			break
		}
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	s.InWorkHours = a.cfg.WorkHours.InWorkHours(now)
	b := a.cfg.Breaks
	s.Break = BreakState{Enabled: b.Enabled, Active: a.onBreak, Pending: a.pending}
	if a.onBreak != "" {
		s.Break.EndsAt = a.breakEnds
	}
	if b.Enabled && !a.paused {
		// Assumes continuous activity; minute precision avoids churn while idle.
		s.Break.NextMicroAt = now.Add(max(0, b.MicroInterval.Duration-a.sinceMicro)).Truncate(time.Minute)
		s.Break.NextLongAt = now.Add(max(0, b.LongInterval.Duration-a.sinceLong)).Truncate(time.Minute)
	}
	if now.Before(a.snoozeUntil) {
		s.Break.SnoozedTill = a.snoozeUntil
	}
	if now.Before(a.focusUntil) {
		s.FocusUntil, s.FocusStart = a.focusUntil, a.focusStarted
	}
	s.Quote = a.quote
	s.Paused = a.paused
	s.ActiveMins = int(a.activeToday / time.Minute)
	s.BreaksTaken, s.BreaksSkip = a.breaksTaken, a.breaksSkip
	s.FocusMins, s.Water = int(a.focusToday/time.Minute), a.water
	s.WaterDue = a.waterDue
	a.hist.put(a.todayStats())
	s.History = a.hist.last(now, 7)
	return s
}

// StateJSON returns the current state as JSON.
func (a *Assistant) StateJSON() string {
	b, _ := json.Marshal(a.State())
	return string(b)
}

// publish emits the state if it changed since the last emission.
func (a *Assistant) publish() {
	js := a.StateJSON()
	a.mu.Lock()
	changed := js != a.lastSnapshot
	a.lastSnapshot = js
	a.mu.Unlock()
	if changed {
		a.onChange(js)
	}
}

// --- helpers --------------------------------------------------------------

func humanDur(d time.Duration) string {
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%d min", int(d.Minutes()))
	case d%time.Hour == 0:
		return fmt.Sprintf("%dh", int(d.Hours()))
	default:
		return fmt.Sprintf("%dh %dm", int(d.Hours()), int(d.Minutes())%60)
	}
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func greeting(t time.Time) string {
	switch h := t.Hour(); {
	case h < 12:
		return "Good morning"
	case h < 17:
		return "Good afternoon"
	default:
		return "Good evening"
	}
}

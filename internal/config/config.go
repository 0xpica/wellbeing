// Package config loads the wellbeing configuration from
// $XDG_CONFIG_HOME/wellbeing/config.toml, writing a commented default on first run.
package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
)

// Duration is a time.Duration that (un)marshals from strings like "25m".
type Duration struct{ time.Duration }

func (d *Duration) UnmarshalText(b []byte) error {
	v, err := time.ParseDuration(string(b))
	if err != nil {
		return err
	}
	d.Duration = v
	return nil
}

func (d Duration) MarshalText() ([]byte, error) { return []byte(d.String()), nil }

// String formats compactly: "20m", "1h30m", "20s" (not "20m0s").
func (d Duration) String() string {
	s := d.Duration.String()
	if strings.HasSuffix(s, "m0s") {
		s = strings.TrimSuffix(s, "0s")
	}
	if strings.HasSuffix(s, "h0m") {
		s = strings.TrimSuffix(s, "0m")
	}
	return s
}

type Config struct {
	SyncInterval Duration  `toml:"sync_interval" json:"sync_interval"`
	WorkHours    WorkHours `toml:"work_hours" json:"work_hours"`
	Breaks       Breaks    `toml:"breaks" json:"breaks"`
	Meetings     Meetings  `toml:"meetings" json:"meetings"`
	Quotes       Quotes    `toml:"quotes" json:"quotes"`
	Hydration    Hydration `toml:"hydration" json:"hydration"`
	Focus        Focus     `toml:"focus" json:"focus"`
	Sound        Sound     `toml:"sound" json:"sound"`
	Accounts     Accounts  `toml:"accounts" json:"accounts"`
	// Styles overrides the color and emoji of a calendar, keyed by calendar id
	// ("account:<uid>" or "feed:<name>").
	Styles    map[string]Style `toml:"styles" json:"styles"`
	Calendars []Calendar       `toml:"calendar" json:"calendar"`
}

// Style is a calendar's display color and emoji.
type Style struct {
	Color string `toml:"color" json:"color,omitempty"`
	Emoji string `toml:"emoji" json:"emoji,omitempty"`
}

// Accounts controls calendars from GNOME Online Accounts (Settings > Online
// Accounts): Google, Microsoft 365, Exchange, Nextcloud and local calendars.
type Accounts struct {
	Enabled bool `toml:"enabled" json:"enabled"`
	// Exclude lists Evolution calendar UIDs to ignore.
	Exclude []string `toml:"exclude" json:"exclude"`
}

type WorkHours struct {
	Start string   `toml:"start" json:"start"`
	End   string   `toml:"end" json:"end"`
	Days  []string `toml:"days" json:"days"`
}

type Breaks struct {
	Enabled       bool     `toml:"enabled" json:"enabled"`
	MicroInterval Duration `toml:"micro_interval" json:"micro_interval"`
	MicroDuration Duration `toml:"micro_duration" json:"micro_duration"`
	LongInterval  Duration `toml:"long_interval" json:"long_interval"`
	LongDuration  Duration `toml:"long_duration" json:"long_duration"`
	Snooze        Duration `toml:"snooze" json:"snooze"`
	// Being idle at least this long counts as a break you took on your own.
	IdleReset Duration `toml:"idle_reset" json:"idle_reset"`
}

type Meetings struct {
	Enabled      bool       `toml:"enabled" json:"enabled"`
	RemindBefore []Duration `toml:"remind_before" json:"remind_before"`
}

type Quotes struct {
	Enabled bool `toml:"enabled" json:"enabled"`
	PerDay  int  `toml:"per_day" json:"per_day"`
}

type Hydration struct {
	Enabled  bool     `toml:"enabled" json:"enabled"`
	Interval Duration `toml:"interval" json:"interval"`
}

type Focus struct {
	Default Duration `toml:"default" json:"default"`
	// DND silences GNOME notification banners while a focus session runs.
	DND bool `toml:"dnd" json:"dnd"`
}

// Sound picks the notification tone.
type Sound struct {
	// Tone is one of Tones: "off", "chime", "bell" or "pop".
	Tone string `toml:"tone" json:"tone"`
	// PlayFor is "reminders" (breaks, water, meetings, tasks) or "all".
	PlayFor string `toml:"play_for" json:"play_for"`
}

// Tones maps each tone to its freedesktop sound-theme name.
var Tones = map[string]string{
	"chime": "complete",
	"bell":  "bell",
	"pop":   "message-new-instant",
}

// ThemeName returns the sound-theme name to play, or "" when sounds are off.
func (s Sound) ThemeName() string {
	if s.Tone == "" {
		return Tones["chime"]
	}
	return Tones[s.Tone]
}

type Calendar struct {
	Name  string `toml:"name" json:"name"`
	URL   string `toml:"url" json:"url"`
	Color string `toml:"color" json:"color"`
}

func d(v time.Duration) Duration { return Duration{v} }

// Default returns the built-in configuration.
func Default() Config {
	return Config{
		SyncInterval: d(10 * time.Minute),
		WorkHours: WorkHours{
			Start: "09:00",
			End:   "19:00",
			Days:  []string{"mon", "tue", "wed", "thu", "fri"},
		},
		Breaks: Breaks{
			Enabled:       true,
			MicroInterval: d(20 * time.Minute),
			MicroDuration: d(20 * time.Second),
			LongInterval:  d(60 * time.Minute),
			LongDuration:  d(5 * time.Minute),
			Snooze:        d(10 * time.Minute),
			IdleReset:     d(5 * time.Minute),
		},
		Meetings:  Meetings{Enabled: true, RemindBefore: []Duration{d(10 * time.Minute), d(time.Minute)}},
		Quotes:    Quotes{Enabled: true, PerDay: 3},
		Hydration: Hydration{Enabled: true, Interval: d(90 * time.Minute)},
		Focus:     Focus{Default: d(25 * time.Minute), DND: true},
		Sound:     Sound{Tone: "chime", PlayFor: "reminders"},
		Accounts:  Accounts{Enabled: true},
	}
}

// Dir returns the configuration directory.
func Dir() string {
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".config")
	}
	return filepath.Join(base, "wellbeing")
}

// Path returns the configuration file path.
func Path() string { return filepath.Join(Dir(), "config.toml") }

// Load reads the config file, creating it from the template if missing.
func Load() (Config, error) {
	cfg := Default()
	path := Path()
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return cfg, err
		}
		// 0600: calendar feed URLs are secrets.
		if err := os.WriteFile(path, []byte(Template), 0o600); err != nil {
			return cfg, err
		}
	}
	if _, err := toml.DecodeFile(path, &cfg); err != nil {
		return cfg, fmt.Errorf("parse %s: %w", path, err)
	}
	return cfg, cfg.Validate()
}

// Save atomically writes cfg to the config file.
func Save(cfg Config) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	path := Path()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.toml")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	fmt.Fprintln(tmp, "# wellbeing configuration (managed by the Wellbeing app; hand edits are fine too).")
	fmt.Fprintln(tmp, "# See `wellbeing config` and the README for every option.")
	fmt.Fprintln(tmp)
	if err := toml.NewEncoder(tmp).Encode(cfg); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Validate checks and normalises the configuration.
func (c *Config) Validate() error {
	for _, s := range []string{c.WorkHours.Start, c.WorkHours.End} {
		if _, err := time.Parse("15:04", s); err != nil {
			return fmt.Errorf("work_hours: invalid time %q (want HH:MM)", s)
		}
	}
	for i, day := range c.WorkHours.Days {
		day = strings.ToLower(strings.TrimSpace(day))
		if len(day) < 3 || !strings.Contains("sunmontuewedthufrisat", day[:3]) {
			return fmt.Errorf("work_hours: invalid day %q", c.WorkHours.Days[i])
		}
		c.WorkHours.Days[i] = day[:3]
	}
	for i, cal := range c.Calendars {
		if cal.URL == "" {
			return fmt.Errorf("calendar #%d (%s): url is required", i+1, cal.Name)
		}
		if cal.Name == "" {
			c.Calendars[i].Name = fmt.Sprintf("calendar-%d", i+1)
		}
	}
	if c.SyncInterval.Duration < time.Minute {
		c.SyncInterval = d(time.Minute)
	}
	if c.Sound.Tone == "" {
		c.Sound.Tone = "chime"
	}
	if _, ok := Tones[c.Sound.Tone]; !ok && c.Sound.Tone != "off" {
		return fmt.Errorf("sound.tone: %q is not one of off, chime, bell, pop", c.Sound.Tone)
	}
	if c.Sound.PlayFor != "all" {
		c.Sound.PlayFor = "reminders"
	}
	for name, v := range map[string]Duration{
		"breaks.micro_interval": c.Breaks.MicroInterval, "breaks.long_interval": c.Breaks.LongInterval,
		"breaks.micro_duration": c.Breaks.MicroDuration, "breaks.long_duration": c.Breaks.LongDuration,
		"breaks.snooze": c.Breaks.Snooze, "breaks.idle_reset": c.Breaks.IdleReset,
		"hydration.interval": c.Hydration.Interval, "focus.default": c.Focus.Default,
	} {
		if v.Duration <= 0 {
			return fmt.Errorf("%s must be positive", name)
		}
	}
	return nil
}

// InWorkHours reports whether t falls inside the configured working hours.
func (w WorkHours) InWorkHours(t time.Time) bool {
	day := strings.ToLower(t.Weekday().String()[:3])
	ok := false
	for _, d := range w.Days {
		if d == day {
			ok = true
			break
		}
	}
	if !ok {
		return false
	}
	start, _ := time.Parse("15:04", w.Start)
	end, _ := time.Parse("15:04", w.End)
	mins := t.Hour()*60 + t.Minute()
	return mins >= start.Hour()*60+start.Minute() && mins < end.Hour()*60+end.Minute()
}

// Template is written to disk on first run.
const Template = `# wellbeing configuration. Restart the daemon after editing:
#   systemctl --user restart wellbeing

sync_interval = "10m"

[work_hours]
# Break, water and quote reminders are only shown inside working hours.
start = "09:00"
end   = "19:00"
days  = ["mon", "tue", "wed", "thu", "fri"]

[breaks]
enabled        = true
micro_interval = "20m"   # 20-20-20 eye break: look 20 ft away for 20 seconds
micro_duration = "20s"
long_interval  = "60m"   # stand up, stretch, walk
long_duration  = "5m"
snooze         = "10m"
idle_reset     = "5m"    # being away this long counts as a break

[meetings]
enabled       = true
remind_before = ["10m", "1m"]

[quotes]
enabled = true
per_day = 3              # random times during working hours

[hydration]
enabled  = true
interval = "90m"

[focus]
default = "25m"
dnd     = true           # silence notification banners during focus

[sound]
tone     = "chime"       # off, chime, bell or pop
play_for = "reminders"   # reminders (breaks, water, meetings, tasks) or all

# Google, Microsoft 365 and Exchange calendars: sign in under
# Settings > Online Accounts and they are picked up automatically.
[accounts]
enabled = true
exclude = []             # calendar UIDs to ignore (toggle them in the app)

# You can also add private iCal (ICS) feed URLs, one block per calendar.
#
# Google:   Calendar settings > (your calendar) > Integrate calendar >
#           "Secret address in iCal format"
# Outlook / Microsoft 365: Settings > Calendar > Shared calendars >
#           Publish a calendar > "Can view all details" > copy the ICS link
# iCloud:   Calendar app > share calendar > Public Calendar > copy link
#           (webcal:// links are fine)
# Local:    url = "file:///home/you/calendar.ics"
#
# [[calendar]]
# name  = "Work"
# url   = "https://calendar.google.com/calendar/ical/.../basic.ics"
# color = "#4285f4"
`

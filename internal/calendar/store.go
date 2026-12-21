package calendar

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/0xpica/wellbeing/internal/config"
)

const (
	KindFeed    = "feed"    // an iCal (ICS) link from the config file
	KindAccount = "account" // a calendar from GNOME Online Accounts / Evolution
)

// Status reports the sync health of one calendar.
type Status struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Kind     string    `json:"kind"`
	Account  string    `json:"account,omitempty"`  // e.g. "you@gmail.com"
	Provider string    `json:"provider,omitempty"` // google, microsoft365, ews, local, ...
	Color    string    `json:"color,omitempty"`
	Emoji    string    `json:"emoji,omitempty"`
	Enabled  bool      `json:"enabled"`
	Writable bool      `json:"writable"`
	OK       bool      `json:"ok"`
	LastSync time.Time `json:"last_sync,omitzero"`
	Error    string    `json:"error,omitempty"`
	Events   int       `json:"events"`
}

// Store keeps the expanded events of all calendars in memory, with an
// on-disk copy of each feed so the agenda works offline.
type Store struct {
	cacheDir string
	client   *http.Client

	mu     sync.RWMutex
	events map[string][]Event // by Status.ID
	status map[string]Status
	styles map[string]config.Style
}

// SetStyles sets per-calendar color and emoji overrides.
func (s *Store) SetStyles(styles map[string]config.Style) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.styles = styles
}

// decorate applies calendar styles and resolves each event's emoji: an emoji
// at the start of the title wins, then the calendar's emoji, then a keyword match.
func (s *Store) decorate(e Event) Event {
	st := s.styles[e.CalendarID]
	if st.Color != "" {
		e.Color = st.Color
	}
	if emoji, rest := LeadingEmoji(e.Title); emoji != "" && rest != "" {
		e.Emoji, e.Title = emoji, rest
	} else if st.Emoji != "" {
		e.Emoji = st.Emoji
	} else {
		e.Emoji = KeywordEmoji(e.Title)
	}
	return e
}

func NewStore(cacheDir string) *Store {
	return &Store{
		cacheDir: cacheDir,
		client:   &http.Client{Timeout: 30 * time.Second},
		events:   map[string][]Event{},
		status:   map[string]Status{},
	}
}

// Window is how far around "now" recurring events are expanded.
func Window(now time.Time) (time.Time, time.Time) {
	return now.Add(-24 * time.Hour), now.AddDate(0, 0, 14)
}

func feedID(name string) string { return KindFeed + ":" + name }

// SyncFeeds refreshes every iCal feed concurrently.
func (s *Store) SyncFeeds(ctx context.Context, cals []config.Calendar) {
	var wg sync.WaitGroup
	keep := map[string]bool{}
	for _, c := range cals {
		keep[feedID(c.Name)] = true
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.syncFeed(ctx, c)
		}()
	}
	wg.Wait()
	s.prune(KindFeed, keep)
}

func (s *Store) syncFeed(ctx context.Context, c config.Calendar) {
	st := Status{ID: feedID(c.Name), Name: c.Name, Kind: KindFeed, Color: c.Color, Enabled: true, LastSync: time.Now()}
	cachePath := filepath.Join(s.cacheDir, safeName(c.Name)+".ics")

	data, err := s.fetch(ctx, c.URL)
	if err == nil {
		_ = os.MkdirAll(s.cacheDir, 0o700)
		_ = os.WriteFile(cachePath, data, 0o600)
	} else {
		st.Error = err.Error()
		cached, cerr := os.ReadFile(cachePath)
		if cerr != nil {
			s.put(st, nil, false)
			return
		}
		data = cached
	}

	from, to := Window(time.Now())
	events, perr := Parse(data, Source{ID: st.ID, Name: c.Name, Color: c.Color}, from, to)
	if perr != nil {
		st.Error = "parse: " + perr.Error()
		s.put(st, nil, false)
		return
	}
	st.OK = err == nil
	s.put(st, events, true)
}

// put records a sync result. On failure the previous events are kept.
func (s *Store) put(st Status, events []Event, replace bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if replace {
		s.events[st.ID] = events
	} else if prev, ok := s.status[st.ID]; ok && prev.OK {
		st.LastSync = prev.LastSync
	}
	st.Events = len(s.events[st.ID])
	s.status[st.ID] = st
}

// DisableAccounts hides all account calendars (accounts turned off in settings).
func (s *Store) DisableAccounts() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, st := range s.status {
		if st.Kind == KindAccount {
			st.Enabled = false
			s.status[id] = st
		}
	}
}

// prune drops calendars of a kind that are no longer configured.
func (s *Store) prune(kind string, keep map[string]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, st := range s.status {
		if st.Kind == kind && !keep[id] {
			delete(s.status, id)
			delete(s.events, id)
		}
	}
}

func (s *Store) fetch(ctx context.Context, url string) ([]byte, error) {
	if strings.HasPrefix(url, "webcal://") {
		url = "https://" + strings.TrimPrefix(url, "webcal://")
	}
	if strings.HasPrefix(url, "file://") || strings.HasPrefix(url, "/") {
		return os.ReadFile(strings.TrimPrefix(url, "file://"))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "wellbeing/0.1 (+https://github.com/0xpica/wellbeing)")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, redact(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 50<<20))
}

var urlRe = regexp.MustCompile(`"?https?://[^\s"]+"?`)

// redact keeps secret feed URLs out of errors and logs.
func redact(err error) error {
	return fmt.Errorf("%s", urlRe.ReplaceAllString(err.Error(), "<url>"))
}

func safeName(s string) string {
	return regexp.MustCompile(`[^A-Za-z0-9_-]+`).ReplaceAllString(s, "_")
}

// Between returns all events overlapping [from, to), sorted by start time.
// It never returns nil, so the JSON state always has a list.
func (s *Store) Between(from, to time.Time) []Event {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []Event{}
	for id, evs := range s.events {
		if !s.status[id].Enabled {
			continue
		}
		for _, e := range evs {
			if overlaps(e, from, to) {
				out = append(out, s.decorate(e))
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].AllDay != out[j].AllDay {
			return out[i].AllDay
		}
		return out[i].Start.Before(out[j].Start)
	})
	return out
}

// Statuses returns per-calendar sync status: accounts first, then by name.
func (s *Store) Statuses() []Status {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Status, 0, len(s.status))
	for _, st := range s.status {
		if style, ok := s.styles[st.ID]; ok {
			if style.Color != "" {
				st.Color = style.Color
			}
			st.Emoji = style.Emoji
		}
		out = append(out, st)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Kind != b.Kind {
			return a.Kind == KindAccount
		}
		if a.Account != b.Account {
			return a.Account < b.Account
		}
		return strings.ToLower(a.Name) < strings.ToLower(b.Name)
	})
	return out
}

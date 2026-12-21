package assistant

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// DayStats is one day of wellbeing activity, persisted across restarts.
type DayStats struct {
	Day           string `json:"day"` // YYYY-MM-DD
	ActiveMinutes int    `json:"active_minutes"`
	FocusMinutes  int    `json:"focus_minutes"`
	BreaksTaken   int    `json:"breaks_taken"`
	BreaksSkipped int    `json:"breaks_skipped"`
	Water         int    `json:"water"`
}

const keepDays = 60

type history struct {
	path string
	days map[string]DayStats
}

func historyPath() string {
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(base, "wellbeing", "history.json")
}

func loadHistory(path string) *history {
	h := &history{path: path, days: map[string]DayStats{}}
	data, err := os.ReadFile(path)
	if err != nil {
		return h
	}
	var list []DayStats
	if json.Unmarshal(data, &list) == nil {
		for _, d := range list {
			h.days[d.Day] = d
		}
	}
	return h
}

func (h *history) put(d DayStats) { h.days[d.Day] = d }

// last returns the n days ending at today, oldest first, with gaps filled.
func (h *history) last(today time.Time, n int) []DayStats {
	out := make([]DayStats, n)
	for i := range n {
		day := today.AddDate(0, 0, i-n+1).Format(time.DateOnly)
		d, ok := h.days[day]
		if !ok {
			d = DayStats{Day: day}
		}
		out[i] = d
	}
	return out
}

func (h *history) save() error {
	cutoff := time.Now().AddDate(0, 0, -keepDays).Format(time.DateOnly)
	list := make([]DayStats, 0, len(h.days))
	for day, d := range h.days {
		if day < cutoff {
			delete(h.days, day)
			continue
		}
		list = append(list, d)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Day < list[j].Day })
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(h.path), 0o700); err != nil {
		return err
	}
	tmp := h.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, h.path)
}

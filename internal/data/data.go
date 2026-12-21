// Package data stores tasks and notes as JSON files under
// $XDG_DATA_HOME/wellbeing. The daemon is the only writer; the app and the
// notch read and change them over D-Bus.
package data

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------- tasks --

type TaskList struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color string `json:"color,omitempty"`
	Emoji string `json:"emoji,omitempty"`
}

type Task struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Notes  string `json:"notes,omitempty"`
	ListID string `json:"list_id,omitempty"` // "" is the Inbox
	// Due is local time: "2026-10-22" or "2026-10-22T16:00".
	Due      string `json:"due,omitempty"`
	Priority int    `json:"priority,omitempty"` // 0 none, 1 low, 2 medium, 3 high
	Remind   bool   `json:"remind,omitempty"`
	Done     bool   `json:"done"`

	DoneAt      time.Time `json:"done_at,omitzero"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	NotifiedFor string    `json:"notified_for,omitempty"` // Due value we already reminded for
}

// DueTime parses Due. hasTime is false for date-only tasks.
func (t Task) DueTime() (due time.Time, hasTime, ok bool) {
	if v, err := time.ParseInLocation("2006-01-02T15:04", t.Due, time.Local); err == nil {
		return v, true, true
	}
	if v, err := time.ParseInLocation(time.DateOnly, t.Due, time.Local); err == nil {
		return v, false, true
	}
	return time.Time{}, false, false
}

type Tasks struct {
	Lists []TaskList `json:"lists"`
	Tasks []Task     `json:"tasks"`
}

// ---------------------------------------------------------------- notes --

type Folder struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Note struct {
	ID        string    `json:"id"`
	FolderID  string    `json:"folder_id,omitempty"` // "" is the default "Notes" folder
	Body      string    `json:"body"`
	Pinned    bool      `json:"pinned,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

type Notes struct {
	Folders []Folder `json:"folders"`
	Notes   []Note   `json:"notes"`
}

// ---------------------------------------------------------------- store --

type Store struct {
	dir string

	mu    sync.Mutex
	tasks Tasks
	notes Notes
}

func Dir() string {
	base := os.Getenv("XDG_DATA_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(base, "wellbeing")
}

// Open loads tasks and notes from dir, starting empty if the files don't exist.
func Open(dir string) (*Store, error) {
	s := &Store{dir: dir}
	if err := load(filepath.Join(dir, "tasks.json"), &s.tasks); err != nil {
		return nil, err
	}
	if err := load(filepath.Join(dir, "notes.json"), &s.notes); err != nil {
		return nil, err
	}
	return s, nil
}

func load(path string, v any) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func (s *Store) save(name string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(s.dir, name)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Tasks returns a copy of all task lists and tasks.
func (s *Store) Tasks() Tasks {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Tasks{
		Lists: append([]TaskList{}, s.tasks.Lists...),
		Tasks: append([]Task{}, s.tasks.Tasks...),
	}
}

// SaveTask creates (empty ID) or updates a task.
func (s *Store) SaveTask(t Task) (Task, error) {
	t.Title = strings.TrimSpace(t.Title)
	if t.Title == "" {
		return t, errors.New("a task needs a title")
	}
	if t.Due != "" {
		if _, _, ok := t.DueTime(); !ok {
			return t, errors.New("due must be YYYY-MM-DD or YYYY-MM-DDTHH:MM")
		}
	}
	t.Priority = min(max(t.Priority, 0), 3)

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	i := s.taskIndex(t.ID)
	if i < 0 {
		t.ID, t.CreatedAt = newID(), now
	} else {
		prev := s.tasks.Tasks[i]
		t.CreatedAt = prev.CreatedAt
		t.NotifiedFor = prev.NotifiedFor
		t.DoneAt = prev.DoneAt
	}
	switch {
	case t.Done && t.DoneAt.IsZero():
		t.DoneAt = now
	case !t.Done:
		t.DoneAt = time.Time{}
	}
	if t.ListID != "" && s.listIndex(t.ListID) < 0 {
		t.ListID = ""
	}
	t.UpdatedAt = now
	if i < 0 {
		s.tasks.Tasks = append(s.tasks.Tasks, t)
	} else {
		s.tasks.Tasks[i] = t
	}
	return t, s.save("tasks.json", s.tasks)
}

// SetDone marks a task done or not done.
func (s *Store) SetDone(id string, done bool) (Task, error) {
	s.mu.Lock()
	i := s.taskIndex(id)
	if i < 0 {
		s.mu.Unlock()
		return Task{}, errors.New("task not found")
	}
	t := s.tasks.Tasks[i]
	s.mu.Unlock()
	t.Done = done
	return s.SaveTask(t)
}

// Snooze moves a task's due time to now + d and re-arms its reminder.
func (s *Store) Snooze(id string, d time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.taskIndex(id)
	if i < 0 {
		return errors.New("task not found")
	}
	s.tasks.Tasks[i].Due = time.Now().Add(d).Format("2006-01-02T15:04")
	s.tasks.Tasks[i].Remind = true
	s.tasks.Tasks[i].UpdatedAt = time.Now()
	return s.save("tasks.json", s.tasks)
}

func (s *Store) DeleteTask(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.taskIndex(id)
	if i < 0 {
		return nil
	}
	s.tasks.Tasks = append(s.tasks.Tasks[:i], s.tasks.Tasks[i+1:]...)
	return s.save("tasks.json", s.tasks)
}

func (s *Store) SaveTaskList(l TaskList) (TaskList, error) {
	l.Name = strings.TrimSpace(l.Name)
	if l.Name == "" {
		return l, errors.New("a list needs a name")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.listIndex(l.ID); i >= 0 {
		s.tasks.Lists[i] = l
	} else {
		l.ID = newID()
		s.tasks.Lists = append(s.tasks.Lists, l)
	}
	return l, s.save("tasks.json", s.tasks)
}

// DeleteTaskList removes a list; its tasks move to the Inbox.
func (s *Store) DeleteTaskList(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.listIndex(id)
	if i < 0 {
		return nil
	}
	s.tasks.Lists = append(s.tasks.Lists[:i], s.tasks.Lists[i+1:]...)
	for j := range s.tasks.Tasks {
		if s.tasks.Tasks[j].ListID == id {
			s.tasks.Tasks[j].ListID = ""
		}
	}
	return s.save("tasks.json", s.tasks)
}

// DueReminders returns open tasks whose reminder time has come, marking
// them so each due time is only announced once.
func (s *Store) DueReminders(now time.Time) []Task {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Task
	for i, t := range s.tasks.Tasks {
		if t.Done || !t.Remind || t.NotifiedFor == t.Due {
			continue
		}
		due, hasTime, ok := t.DueTime()
		if !ok {
			continue
		}
		if !hasTime {
			due = due.Add(9 * time.Hour) // date-only tasks remind at 09:00
		}
		if due.After(now) {
			continue
		}
		s.tasks.Tasks[i].NotifiedFor = t.Due
		out = append(out, t)
	}
	if len(out) > 0 {
		_ = s.save("tasks.json", s.tasks)
	}
	return out
}

// Agenda returns open tasks due today or earlier, most urgent first.
func (s *Store) Agenda(now time.Time) (today []Task, overdue int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	y, m, d := now.Date()
	endOfDay := time.Date(y, m, d, 23, 59, 59, 0, time.Local)
	startOfDay := time.Date(y, m, d, 0, 0, 0, 0, time.Local)
	for _, t := range s.tasks.Tasks {
		due, _, ok := t.DueTime()
		if t.Done || !ok || due.After(endOfDay) {
			continue
		}
		if due.Before(startOfDay) {
			overdue++
		}
		today = append(today, t)
	}
	sort.SliceStable(today, func(i, j int) bool {
		if today[i].Priority != today[j].Priority {
			return today[i].Priority > today[j].Priority
		}
		return today[i].Due < today[j].Due
	})
	return today, overdue
}

func (s *Store) List(id string) (TaskList, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.listIndex(id); i >= 0 {
		return s.tasks.Lists[i], true
	}
	return TaskList{}, false
}

func (s *Store) taskIndex(id string) int {
	for i, t := range s.tasks.Tasks {
		if id != "" && t.ID == id {
			return i
		}
	}
	return -1
}

func (s *Store) listIndex(id string) int {
	for i, l := range s.tasks.Lists {
		if id != "" && l.ID == id {
			return i
		}
	}
	return -1
}

// ---------------------------------------------------------------- notes --

// Notes returns a copy of all folders and notes, most recently edited first.
func (s *Store) Notes() Notes {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := Notes{
		Folders: append([]Folder{}, s.notes.Folders...),
		Notes:   append([]Note{}, s.notes.Notes...),
	}
	sort.SliceStable(n.Notes, func(i, j int) bool { return n.Notes[i].UpdatedAt.After(n.Notes[j].UpdatedAt) })
	return n
}

// SaveNote creates (empty ID) or updates a note.
func (s *Store) SaveNote(n Note) (Note, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	i := s.noteIndex(n.ID)
	if i < 0 {
		n.ID, n.CreatedAt = newID(), now
	} else {
		n.CreatedAt = s.notes.Notes[i].CreatedAt
	}
	if n.FolderID != "" && s.folderIndex(n.FolderID) < 0 {
		n.FolderID = ""
	}
	n.UpdatedAt = now
	if i < 0 {
		s.notes.Notes = append(s.notes.Notes, n)
	} else {
		s.notes.Notes[i] = n
	}
	return n, s.save("notes.json", s.notes)
}

func (s *Store) DeleteNote(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.noteIndex(id)
	if i < 0 {
		return nil
	}
	s.notes.Notes = append(s.notes.Notes[:i], s.notes.Notes[i+1:]...)
	return s.save("notes.json", s.notes)
}

func (s *Store) SaveFolder(f Folder) (Folder, error) {
	f.Name = strings.TrimSpace(f.Name)
	if f.Name == "" {
		return f, errors.New("a folder needs a name")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.folderIndex(f.ID); i >= 0 {
		s.notes.Folders[i] = f
	} else {
		f.ID = newID()
		s.notes.Folders = append(s.notes.Folders, f)
	}
	return f, s.save("notes.json", s.notes)
}

// DeleteFolder removes a folder; its notes move to the default folder.
func (s *Store) DeleteFolder(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.folderIndex(id)
	if i < 0 {
		return nil
	}
	s.notes.Folders = append(s.notes.Folders[:i], s.notes.Folders[i+1:]...)
	for j := range s.notes.Notes {
		if s.notes.Notes[j].FolderID == id {
			s.notes.Notes[j].FolderID = ""
		}
	}
	return s.save("notes.json", s.notes)
}

func (s *Store) noteIndex(id string) int {
	for i, n := range s.notes.Notes {
		if id != "" && n.ID == id {
			return i
		}
	}
	return -1
}

func (s *Store) folderIndex(id string) int {
	for i, f := range s.notes.Folders {
		if id != "" && f.ID == id {
			return i
		}
	}
	return -1
}

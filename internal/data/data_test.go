package data

import (
	"testing"
	"time"
)

func TestTasksLifecycle(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveTask(Task{Title: "  "}); err == nil {
		t.Error("empty title should be rejected")
	}
	list, _ := s.SaveTaskList(TaskList{Name: "Work", Emoji: "💼"})
	past := time.Now().Add(-time.Minute).Format("2006-01-02T15:04")
	task, err := s.SaveTask(Task{Title: "Review PR", ListID: list.ID, Due: past, Remind: true, Priority: 9})
	if err != nil {
		t.Fatal(err)
	}
	if task.Priority != 3 {
		t.Errorf("priority not clamped: %d", task.Priority)
	}

	if got := s.DueReminders(time.Now()); len(got) != 1 {
		t.Fatalf("want 1 reminder, got %d", len(got))
	}
	if got := s.DueReminders(time.Now()); len(got) != 0 {
		t.Fatalf("reminder repeated: %d", len(got))
	}
	if today, overdue := s.Agenda(time.Now()); len(today) != 1 || overdue != 0 {
		t.Errorf("agenda = %d tasks, %d overdue", len(today), overdue)
	}

	// Reload from disk: everything persisted, reminder stays fired.
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(s2.Tasks().Tasks) != 1 || len(s2.DueReminders(time.Now())) != 0 {
		t.Error("tasks or reminder state not persisted")
	}

	if err := s2.Snooze(task.ID, 10*time.Minute); err != nil {
		t.Fatal(err)
	}
	if got := s2.DueReminders(time.Now().Add(11 * time.Minute)); len(got) != 1 {
		t.Error("snoozed task should remind again")
	}
	done, _ := s2.SetDone(task.ID, true)
	if done.DoneAt.IsZero() {
		t.Error("DoneAt not set")
	}
	if err := s2.DeleteTaskList(list.ID); err != nil {
		t.Fatal(err)
	}
	if s2.Tasks().Tasks[0].ListID != "" {
		t.Error("task should move to Inbox when its list is deleted")
	}
}

func TestNotes(t *testing.T) {
	s, _ := Open(t.TempDir())
	f, _ := s.SaveFolder(Folder{Name: "Ideas"})
	a, _ := s.SaveNote(Note{Body: "First\n#work", FolderID: f.ID})
	time.Sleep(2 * time.Millisecond)
	b, _ := s.SaveNote(Note{Body: "Second"})
	if n := s.Notes().Notes; n[0].ID != b.ID {
		t.Error("notes should be sorted newest first")
	}
	a.Body = "First edited"
	time.Sleep(2 * time.Millisecond)
	if _, err := s.SaveNote(a); err != nil {
		t.Fatal(err)
	}
	if n := s.Notes().Notes; n[0].ID != a.ID {
		t.Error("edited note should move to the top")
	}
	_ = s.DeleteFolder(f.ID)
	for _, n := range s.Notes().Notes {
		if n.FolderID != "" {
			t.Error("notes should move to default folder")
		}
	}
}

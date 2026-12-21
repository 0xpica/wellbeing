//go:build integration

package calendar

import (
	"context"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
)

// Creates, edits and deletes one event in the local "Personal" calendar.
// go test -tags integration -run TestWriteRoundTrip -v ./internal/calendar
func TestWriteRoundTrip(t *testing.T) {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Skip("no session bus")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	const cal = "account:system-calendar"
	start := time.Now().Add(48 * time.Hour).Truncate(time.Hour)
	in := EventInput{Calendars: []string{cal}, Title: "Wellbeing test event, safe to delete", Emoji: "🧪",
		Location: "Desk", Notes: "line1\nline2, with; punctuation", Start: start.Format(time.RFC3339), End: start.Add(30 * time.Minute).Format(time.RFC3339)}

	res := CreateEvent(ctx, conn, in)
	if len(res) != 1 || res[0].Error != "" {
		t.Fatalf("create: %+v", res)
	}
	uid := res[0].UID
	defer func() {
		if err := DeleteEvent(ctx, conn, cal, uid); err != nil {
			t.Errorf("delete: %v", err)
		}
		if find(t, ctx, conn, uid) != nil {
			t.Error("event still present after delete")
		}
	}()

	got := find(t, ctx, conn, uid)
	if got == nil {
		t.Fatal("created event not found")
	}
	if got.Title != "🧪 Wellbeing test event, safe to delete" || got.Description != "line1\nline2, with; punctuation" || !got.Editable {
		t.Errorf("read back: title=%q desc=%q editable=%v", got.Title, got.Description, got.Editable)
	}
	if !got.Start.Equal(start) {
		t.Errorf("start %v, want %v", got.Start, start)
	}

	in.UID, in.Title = uid, "Wellbeing test event (edited)"
	if err := UpdateEvent(ctx, conn, in); err != nil {
		t.Fatalf("update: %v", err)
	}
	if got := find(t, ctx, conn, uid); got == nil || got.Title != "🧪 Wellbeing test event (edited)" {
		t.Errorf("after update: %+v", got)
	}

	// iCal links are read-only.
	if r := CreateEvent(ctx, conn, EventInput{Calendars: []string{"feed:x"}, Title: "x", Start: in.Start, End: in.End}); r[0].Error == "" {
		t.Error("writing to a feed should fail")
	}
}

func find(t *testing.T, ctx context.Context, conn *dbus.Conn, uid string) *Event {
	t.Helper()
	from, to := Window(time.Now())
	evs, _, err := FetchAccountEvents(ctx, conn, AccountCalendar{UID: "system-calendar", Name: "Personal"}, from, to, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range evs {
		if e.UID == uid {
			return &e
		}
	}
	return nil
}

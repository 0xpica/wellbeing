package calendar

import (
	"testing"
	"time"
)

func TestTextUnescaped(t *testing.T) {
	data := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\n" +
		`SUMMARY:Lunch\, then review\; ok` + "\r\n" +
		`DESCRIPTION:line1\nline2` + "\r\n" +
		"DTSTART:20261020T093000Z\r\nDTEND:20261020T103000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	from := time.Date(2026, 10, 19, 0, 0, 0, 0, time.UTC)
	evs, err := Parse([]byte(data), Source{ID: "account:a", Writable: true}, from, from.AddDate(0, 0, 3))
	if err != nil || len(evs) != 1 {
		t.Fatal(err, len(evs))
	}
	e := evs[0]
	if e.Title != "Lunch, then review; ok" || e.Description != "line1\nline2" {
		t.Errorf("text not unescaped: %q / %q", e.Title, e.Description)
	}
	if !e.Editable || e.CalendarID != "account:a" {
		t.Errorf("editable=%v cal=%q", e.Editable, e.CalendarID)
	}
}

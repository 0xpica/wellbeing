package calendar

import (
	"strings"
	"testing"
	"time"
)

const feed = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:test
BEGIN:VEVENT
UID:standup
SUMMARY:Standup
DTSTART;TZID=India Standard Time:20261019T100000
DTEND;TZID=India Standard Time:20261019T101500
RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR
EXDATE;TZID=India Standard Time:20261021T100000
DESCRIPTION:Join: https://meet.google.com/abc-defg-hij
END:VEVENT
BEGIN:VEVENT
UID:standup
RECURRENCE-ID;TZID=India Standard Time:20261022T100000
SUMMARY:Standup (moved)
DTSTART;TZID=India Standard Time:20261022T113000
DTEND;TZID=India Standard Time:20261022T114500
END:VEVENT
BEGIN:VEVENT
UID:holiday
SUMMARY:Diwali
DTSTART;VALUE=DATE:20261020
DTEND;VALUE=DATE:20261021
END:VEVENT
BEGIN:VEVENT
UID:review
SUMMARY:Design review
DTSTART:20261020T093000Z
DURATION:PT1H
LOCATION:https://acme.zoom.us/j/123456789?pwd=xyz
END:VEVENT
BEGIN:VEVENT
UID:gone
SUMMARY:Cancelled thing
STATUS:CANCELLED
DTSTART:20261020T120000Z
DTEND:20261020T130000Z
END:VEVENT
END:VCALENDAR
`

func TestParse(t *testing.T) {
	ist, _ := time.LoadLocation("Asia/Kolkata")
	from := time.Date(2026, 10, 19, 0, 0, 0, 0, ist)
	to := from.AddDate(0, 0, 5) // Mon..Fri

	evs, err := Parse([]byte(strings.ReplaceAll(feed, "\n", "\r\n")), Source{Name: "Work"}, from, to)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string][]time.Time{}
	for _, e := range evs {
		got[e.Title] = append(got[e.Title], e.Start)
	}

	standups := got["Standup"]
	// Mon, Tue, Thu skipped (Wed EXDATE, Thu moved) -> Mon, Tue, Fri.
	want := []int{19, 20, 23}
	if len(standups) != len(want) {
		t.Fatalf("standups = %v, want days %v", standups, want)
	}
	for i, d := range want {
		if s := standups[i].In(ist); s.Day() != d || s.Hour() != 10 {
			t.Errorf("standup %d = %v, want Oct %d 10:00 IST", i, s, d)
		}
	}
	if m := got["Standup (moved)"]; len(m) != 1 || m[0].In(ist).Hour() != 11 {
		t.Errorf("moved standup = %v", m)
	}
	if len(got["Cancelled thing"]) != 0 {
		t.Error("cancelled event should be dropped")
	}

	for _, e := range evs {
		switch e.Title {
		case "Standup":
			if e.JoinURL != "https://meet.google.com/abc-defg-hij" {
				t.Errorf("standup join url = %q", e.JoinURL)
			}
			if e.End.Sub(e.Start) != 15*time.Minute {
				t.Errorf("standup duration = %v", e.End.Sub(e.Start))
			}
		case "Design review":
			if e.End.Sub(e.Start) != time.Hour {
				t.Errorf("review duration = %v", e.End.Sub(e.Start))
			}
			if !strings.HasPrefix(e.JoinURL, "https://acme.zoom.us/j/123456789") {
				t.Errorf("review join url = %q", e.JoinURL)
			}
		case "Diwali":
			if !e.AllDay || e.End.Sub(e.Start) != 24*time.Hour {
				t.Errorf("all-day event wrong: %+v", e)
			}
		}
	}
}

func TestParseISODuration(t *testing.T) {
	for in, want := range map[string]time.Duration{
		"PT1H30M": 90 * time.Minute,
		"P1D":     24 * time.Hour,
		"P1W":     7 * 24 * time.Hour,
		"PT45S":   45 * time.Second,
	} {
		if got, ok := parseISODuration(in); !ok || got != want {
			t.Errorf("parseISODuration(%q) = %v, %v; want %v", in, got, ok, want)
		}
	}
}

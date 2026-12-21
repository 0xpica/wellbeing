package calendar

import (
	"testing"
	"time"
)

func TestParseKeyFile(t *testing.T) {
	kf := parseKeyFile("[Data Source]\nDisplayName=Work\nEnabled=true\nParent=abc\n\n[Calendar]\nBackendName=caldav\nColor=#3584e4\n")
	if kf.get("Data Source", "DisplayName") != "Work" || kf.get("Calendar", "Color") != "#3584e4" || !kf.has("Calendar") {
		t.Fatalf("bad parse: %v", kf)
	}
}

// Evolution returns bare VEVENTs (no VCALENDAR) with libical-style TZIDs.
func TestWrapObjects(t *testing.T) {
	objs := []string{
		"BEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Standup\r\nDTSTART;TZID=/freeassociation.sourceforge.net/Asia/Kolkata:20261019T100000\r\nDTEND;TZID=/freeassociation.sourceforge.net/Asia/Kolkata:20261019T101500\r\nRRULE:FREQ=DAILY;COUNT=5\r\nEND:VEVENT\r\n",
		"BEGIN:VEVENT\nUID:b\nSUMMARY:Review\nDTSTART:20261020T093000Z\nDTEND:20261020T103000Z\nEND:VEVENT",
	}
	ist, _ := time.LoadLocation("Asia/Kolkata")
	from := time.Date(2026, 10, 19, 0, 0, 0, 0, ist)
	evs, err := Parse(wrapObjects(objs), Source{Name: "Work"}, from, from.AddDate(0, 0, 7))
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 6 {
		t.Fatalf("got %d events, want 6 (5 standups + review)", len(evs))
	}
	if s := evs[0].Start.In(ist); s.Hour() != 10 || s.Minute() != 0 {
		t.Errorf("standup at %v, want 10:00 IST", s)
	}
}

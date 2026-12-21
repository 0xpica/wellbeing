package calendar

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

// EventInput is a new or edited event coming from the app.
type EventInput struct {
	UID       string   `json:"uid,omitempty"` // set when editing
	Calendars []string `json:"calendars"`     // Status IDs, e.g. "account:system-calendar"
	Title     string   `json:"title"`
	Emoji     string   `json:"emoji,omitempty"`
	Location  string   `json:"location,omitempty"`
	Notes     string   `json:"notes,omitempty"`
	AllDay    bool     `json:"all_day"`
	// Timed events: RFC 3339 instants. All-day events: "YYYY-MM-DD", end inclusive.
	Start string `json:"start"`
	End   string `json:"end"`
}

// EventResult reports what happened for one target calendar.
type EventResult struct {
	Calendar string `json:"calendar"`
	UID      string `json:"uid,omitempty"`
	Error    string `json:"error,omitempty"`
}

// toVEvent validates in and renders it as an iCalendar VEVENT.
func (in EventInput) toVEvent(uid string, now time.Time) (string, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return "", errors.New("an event needs a title")
	}
	if e := strings.TrimSpace(in.Emoji); e != "" {
		if _, rest := LeadingEmoji(title); rest != "" {
			title = rest
		}
		title = e + " " + title
	}

	var dtstart, dtend string
	if in.AllDay {
		start, err1 := time.Parse(time.DateOnly, in.Start)
		end, err2 := time.Parse(time.DateOnly, in.End)
		if err1 != nil || err2 != nil {
			return "", errors.New("all-day events need start and end dates")
		}
		if end.Before(start) {
			return "", errors.New("the event ends before it starts")
		}
		dtstart = "DTSTART;VALUE=DATE:" + start.Format("20060102")
		dtend = "DTEND;VALUE=DATE:" + end.AddDate(0, 0, 1).Format("20060102")
	} else {
		start, err1 := time.Parse(time.RFC3339, in.Start)
		end, err2 := time.Parse(time.RFC3339, in.End)
		if err1 != nil || err2 != nil {
			return "", errors.New("events need a start and end time")
		}
		if !end.After(start) {
			return "", errors.New("the event must end after it starts")
		}
		const utc = "20060102T150405Z"
		dtstart = "DTSTART:" + start.UTC().Format(utc)
		dtend = "DTEND:" + end.UTC().Format(utc)
	}

	stamp := now.UTC().Format("20060102T150405Z")
	lines := []string{
		"BEGIN:VEVENT",
		"UID:" + uid,
		"DTSTAMP:" + stamp,
		"CREATED:" + stamp,
		"LAST-MODIFIED:" + stamp,
		"SUMMARY:" + escapeText(title),
		dtstart,
		dtend,
		"TRANSP:OPAQUE",
	}
	if l := strings.TrimSpace(in.Location); l != "" {
		lines = append(lines, "LOCATION:"+escapeText(l))
	}
	if n := strings.TrimSpace(in.Notes); n != "" {
		lines = append(lines, "DESCRIPTION:"+escapeText(n))
	}
	lines = append(lines, "END:VEVENT")
	return strings.Join(lines, "\r\n") + "\r\n", nil
}

func escapeText(s string) string {
	return strings.NewReplacer(`\`, `\\`, ";", `\;`, ",", `\,`, "\r\n", `\n`, "\n", `\n`).Replace(s)
}

func newUID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b) + "@wellbeing"
}

// accountUID extracts the Evolution source UID from a Status ID.
func accountUID(id string) (string, error) {
	uid, ok := strings.CutPrefix(id, KindAccount+":")
	if !ok || uid == "" {
		return "", fmt.Errorf("%q is not an account calendar; iCal links are read-only", id)
	}
	return uid, nil
}

// openCalendar opens an Evolution calendar for writing.
func openCalendar(ctx context.Context, conn *dbus.Conn, sourceUID string) (dbus.BusObject, func(), error) {
	var objPath, busName string
	err := conn.Object(edsCalendar, edsFactoryPath).
		CallWithContext(ctx, edsFactoryIface+".OpenCalendar", 0, sourceUID).Store(&objPath, &busName)
	if err != nil {
		return nil, nil, err
	}
	obj := conn.Object(busName, dbus.ObjectPath(objPath))
	closeFn := func() { obj.Call(edsCalIface+".Close", 0) }
	var props []string
	if err := obj.CallWithContext(ctx, edsCalIface+".Open", 0).Store(&props); err != nil {
		closeFn()
		return nil, nil, err
	}
	return obj, closeFn, nil
}

// CreateEvent saves a copy of the event in each target calendar.
func CreateEvent(ctx context.Context, conn *dbus.Conn, in EventInput) []EventResult {
	if len(in.Calendars) == 0 {
		return []EventResult{{Error: "choose at least one calendar"}}
	}
	now := time.Now()
	var out []EventResult
	for _, id := range in.Calendars {
		res := EventResult{Calendar: id}
		uid := newUID()
		err := func() error {
			src, err := accountUID(id)
			if err != nil {
				return err
			}
			ics, err := in.toVEvent(uid, now)
			if err != nil {
				return err
			}
			obj, closeFn, err := openCalendar(ctx, conn, src)
			if err != nil {
				return err
			}
			defer closeFn()
			var uids []string
			return obj.CallWithContext(ctx, edsCalIface+".CreateObjects", 0, []string{ics}, uint32(0)).Store(&uids)
		}()
		if err != nil {
			res.Error = cleanDBusError(err)
		} else {
			res.UID = uid
		}
		out = append(out, res)
	}
	return out
}

// UpdateEvent rewrites a single (non-recurring) event in place.
func UpdateEvent(ctx context.Context, conn *dbus.Conn, in EventInput) error {
	if in.UID == "" || len(in.Calendars) != 1 {
		return errors.New("editing needs the event's uid and its calendar")
	}
	src, err := accountUID(in.Calendars[0])
	if err != nil {
		return err
	}
	ics, err := in.toVEvent(in.UID, time.Now())
	if err != nil {
		return err
	}
	obj, closeFn, err := openCalendar(ctx, conn, src)
	if err != nil {
		return errors.New(cleanDBusError(err))
	}
	defer closeFn()
	if err := obj.CallWithContext(ctx, edsCalIface+".ModifyObjects", 0, []string{ics}, "all", uint32(0)).Err; err != nil {
		return errors.New(cleanDBusError(err))
	}
	return nil
}

// DeleteEvent removes an event (all occurrences) from a calendar.
func DeleteEvent(ctx context.Context, conn *dbus.Conn, calendarID, uid string) error {
	src, err := accountUID(calendarID)
	if err != nil {
		return err
	}
	obj, closeFn, err := openCalendar(ctx, conn, src)
	if err != nil {
		return errors.New(cleanDBusError(err))
	}
	defer closeFn()
	type uidRid struct{ UID, RID string }
	if err := obj.CallWithContext(ctx, edsCalIface+".RemoveObjects", 0, []uidRid{{uid, ""}}, "all", uint32(0)).Err; err != nil {
		return errors.New(cleanDBusError(err))
	}
	return nil
}

// cleanDBusError turns "org.gnome.evolution.dataserver.Calendar.PermissionDenied: ..."
// into the human-readable part.
func cleanDBusError(err error) string {
	var de dbus.Error
	if errors.As(err, &de) && len(de.Body) > 0 {
		if msg, ok := de.Body[0].(string); ok && msg != "" {
			return msg
		}
	}
	return err.Error()
}

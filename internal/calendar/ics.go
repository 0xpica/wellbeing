// Package calendar fetches ICS feeds from any provider (Google, Outlook,
// iCloud, ...) and expands them into concrete event occurrences.
package calendar

import (
	"bytes"
	"regexp"
	"sort"
	"strings"
	"time"

	ics "github.com/arran4/golang-ical"
	"github.com/teambition/rrule-go"
)

// Event is a single concrete occurrence of a calendar event.
type Event struct {
	UID         string    `json:"uid"`
	Title       string    `json:"title"`
	Location    string    `json:"location,omitempty"`
	Description string    `json:"description,omitempty"`
	JoinURL     string    `json:"join_url,omitempty"`
	Calendar    string    `json:"calendar"`
	CalendarID  string    `json:"cal_id"`
	Color       string    `json:"color,omitempty"`
	Emoji       string    `json:"emoji,omitempty"`
	Start       time.Time `json:"start"`
	End         time.Time `json:"end"`
	AllDay      bool      `json:"all_day"`
	Recurring   bool      `json:"recurring,omitempty"`
	// Editable events live in a writable account calendar and don't repeat.
	Editable bool `json:"editable,omitempty"`
}

// Key identifies an occurrence (recurring events share a UID).
func (e Event) Key() string {
	return e.CalendarID + "|" + e.UID + "|" + e.Start.UTC().Format(time.RFC3339)
}

type Source struct {
	ID       string
	Name     string
	Color    string
	Writable bool
}

var joinURLRe = regexp.MustCompile(`https://(?:meet\.google\.com/[a-z0-9-]+|[\w.-]*zoom\.us/(?:j|my|w)/[^\s"<>\\]+|teams\.microsoft\.com/l/meetup-join/[^\s"<>\\]+|teams\.live\.com/meet/[^\s"<>\\]+|[\w.-]*webex\.com/[^\s"<>\\]+|[\w.-]*whereby\.com/[^\s"<>\\]+)`)

// Parse expands all events in data that overlap [from, to).
func Parse(data []byte, src Source, from, to time.Time) ([]Event, error) {
	cal, err := ics.ParseCalendarWithOptions(bytes.NewReader(data), ics.TimezoneMapper(mapTimezone))
	if err != nil {
		return nil, err
	}

	type override struct {
		ev        Event
		cancelled bool
	}
	overrides := map[string]map[int64]override{} // uid -> RECURRENCE-ID -> replacement
	var out []Event

	for _, ve := range cal.Events() {
		ev, ok := convert(ve, src)
		if !ok {
			continue
		}
		cancelled := strings.EqualFold(propValue(ve, ics.ComponentPropertyStatus), "CANCELLED")

		if rid, err := ve.GetRecurrenceID(); err == nil {
			if overrides[ev.UID] == nil {
				overrides[ev.UID] = map[int64]override{}
			}
			ev.Recurring = true
			overrides[ev.UID][rid.Unix()] = override{ev, cancelled}
			continue
		}
		if cancelled {
			continue
		}

		rules := ve.GetProperties(ics.ComponentPropertyRrule)
		if len(rules) == 0 {
			if overlaps(ev, from, to) {
				out = append(out, ev)
			}
			continue
		}
		out = append(out, expand(ve, ev, rules, from, to)...)
	}

	// Apply per-occurrence modifications and cancellations.
	if len(overrides) > 0 {
		kept := out[:0]
		for _, ev := range out {
			if _, replaced := overrides[ev.UID][ev.Start.Unix()]; !replaced {
				kept = append(kept, ev)
			}
		}
		out = kept
		for _, byID := range overrides {
			for _, o := range byID {
				if !o.cancelled && overlaps(o.ev, from, to) {
					out = append(out, o.ev)
				}
			}
		}
	}

	for i := range out {
		if out[i].Recurring {
			out[i].Editable = false
		}
	}
	// Expansion happens in the event's own zone (so DST is right); present in local time.
	for i := range out {
		out[i].Start, out[i].End = out[i].Start.Local(), out[i].End.Local()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Start.Before(out[j].Start) })
	return out, nil
}

func expand(ve *ics.VEvent, ev Event, rules []*ics.IANAProperty, from, to time.Time) []Event {
	dur := ev.End.Sub(ev.Start)
	excluded := map[int64]bool{}
	if exdates, err := ve.GetExDates(); err == nil {
		for _, t := range exdates {
			excluded[exdateKey(t, ev)] = true
		}
	}

	seen := map[int64]bool{}
	var starts []time.Time
	for _, p := range rules {
		opt, err := rrule.StrToROptionInLocation(p.Value, ev.Start.Location())
		if err != nil {
			continue
		}
		opt.Dtstart = ev.Start
		r, err := rrule.NewRRule(*opt)
		if err != nil {
			continue
		}
		starts = append(starts, r.Between(from.Add(-dur), to, true)...)
	}
	if rdates, err := ve.GetRDates(); err == nil {
		starts = append(starts, rdates...)
	}

	var out []Event
	for _, s := range starts {
		if seen[s.Unix()] || excluded[exdateKey(s, ev)] {
			continue
		}
		seen[s.Unix()] = true
		occ := ev
		occ.Recurring = true
		occ.Start, occ.End = s, s.Add(dur)
		if overlaps(occ, from, to) {
			out = append(out, occ)
		}
	}
	return out
}

// exdateKey normalises EXDATEs: all-day events are matched by date only.
func exdateKey(t time.Time, ev Event) int64 {
	if ev.AllDay {
		y, m, d := t.Date()
		return time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Unix()
	}
	return t.Unix()
}

func convert(ve *ics.VEvent, src Source) (Event, bool) {
	ev := Event{
		UID:         ve.Id(),
		Title:       propValue(ve, ics.ComponentPropertySummary),
		Location:    propValue(ve, ics.ComponentPropertyLocation),
		Description: truncate(propValue(ve, ics.ComponentPropertyDescription), 4000),
		Calendar:    src.Name,
		CalendarID:  src.ID,
		Color:       src.Color,
		Editable:    src.Writable,
	}
	if ev.Title == "" {
		ev.Title = "(no title)"
	}

	dtstart := ve.GetProperty(ics.ComponentPropertyDtStart)
	if dtstart == nil {
		return ev, false
	}
	ev.AllDay = len(dtstart.Value) == 8 || hasParam(dtstart, "VALUE", "DATE")

	var err error
	if ev.AllDay {
		if ev.Start, err = ve.GetAllDayStartAt(); err != nil {
			return ev, false
		}
		ev.Start = localDate(ev.Start)
		if end, err := ve.GetAllDayEndAt(); err == nil {
			ev.End = localDate(end)
		} else {
			ev.End = ev.Start.AddDate(0, 0, 1)
		}
	} else {
		if ev.Start, err = ve.GetStartAt(); err != nil {
			return ev, false
		}
		if end, err := ve.GetEndAt(); err == nil {
			ev.End = end
		} else if d, ok := parseISODuration(propValue(ve, ics.ComponentPropertyDuration)); ok {
			ev.End = ev.Start.Add(d)
		} else {
			ev.End = ev.Start
		}
	}

	for _, text := range []string{
		propValue(ve, ics.ComponentProperty("X-GOOGLE-CONFERENCE")),
		propValue(ve, ics.ComponentPropertyUrl),
		ev.Location,
		propValue(ve, ics.ComponentPropertyDescription),
	} {
		if m := joinURLRe.FindString(text); m != "" {
			ev.JoinURL = strings.TrimRight(m, ".,;)>")
			break
		}
	}
	return ev, true
}

// localDate pins an all-day date to local midnight so it renders on the right day.
func localDate(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.Local)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func overlaps(ev Event, from, to time.Time) bool {
	end := ev.End
	if !end.After(ev.Start) {
		end = ev.Start.Add(time.Minute)
	}
	return ev.Start.Before(to) && end.After(from)
}

func propValue(ve *ics.VEvent, p ics.ComponentProperty) string {
	if prop := ve.GetProperty(p); prop != nil {
		return strings.TrimSpace(prop.Value)
	}
	return ""
}

func hasParam(p *ics.IANAProperty, key, val string) bool {
	for _, v := range p.ICalParameters[key] {
		if strings.EqualFold(v, val) {
			return true
		}
	}
	return false
}

var isoDurRe = regexp.MustCompile(`^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$`)

func parseISODuration(s string) (time.Duration, bool) {
	m := isoDurRe.FindStringSubmatch(strings.ToUpper(s))
	if m == nil || s == "" {
		return 0, false
	}
	units := []time.Duration{7 * 24 * time.Hour, 24 * time.Hour, time.Hour, time.Minute, time.Second}
	var total time.Duration
	for i, u := range units {
		if m[i+2] == "" {
			continue
		}
		var n int
		for _, c := range m[i+2] {
			n = n*10 + int(c-'0')
		}
		total += time.Duration(n) * u
	}
	if m[1] == "-" {
		total = -total
	}
	return total, true
}

// mapTimezone resolves IANA names, plus the Windows zone names Outlook
// emits. Unknown zones fall back to local time instead of failing the parse.
func mapTimezone(tzid string) *time.Location {
	tzid = strings.Trim(tzid, `"`)
	if loc, err := time.LoadLocation(tzid); err == nil {
		return loc
	}
	if iana, ok := windowsZones[tzid]; ok {
		if loc, err := time.LoadLocation(iana); err == nil {
			return loc
		}
	}
	// Some producers prefix IANA names, e.g. "/mozilla.org/20050126_1/Europe/Berlin"
	// or "/freeassociation.sourceforge.net/America/Argentina/Buenos_Aires".
	parts := strings.Split(strings.Trim(tzid, "/"), "/")
	for i := 1; i < len(parts)-1; i++ {
		if loc, err := time.LoadLocation(strings.Join(parts[i:], "/")); err == nil {
			return loc
		}
	}
	return time.Local
}

var windowsZones = map[string]string{
	"India Standard Time":            "Asia/Kolkata",
	"Pacific Standard Time":          "America/Los_Angeles",
	"Mountain Standard Time":         "America/Denver",
	"US Mountain Standard Time":      "America/Phoenix",
	"Central Standard Time":          "America/Chicago",
	"Eastern Standard Time":          "America/New_York",
	"Atlantic Standard Time":         "America/Halifax",
	"Alaskan Standard Time":          "America/Anchorage",
	"Hawaiian Standard Time":         "Pacific/Honolulu",
	"E. South America Standard Time": "America/Sao_Paulo",
	"UTC":                            "UTC",
	"Coordinated Universal Time":     "UTC",
	"GMT Standard Time":              "Europe/London",
	"Greenwich Standard Time":        "Atlantic/Reykjavik",
	"W. Europe Standard Time":        "Europe/Berlin",
	"Central Europe Standard Time":   "Europe/Budapest",
	"Central European Standard Time": "Europe/Warsaw",
	"Romance Standard Time":          "Europe/Paris",
	"E. Europe Standard Time":        "Europe/Chisinau",
	"FLE Standard Time":              "Europe/Kiev",
	"GTB Standard Time":              "Europe/Bucharest",
	"Russian Standard Time":          "Europe/Moscow",
	"Israel Standard Time":           "Asia/Jerusalem",
	"Arabian Standard Time":          "Asia/Dubai",
	"Arab Standard Time":             "Asia/Riyadh",
	"Pakistan Standard Time":         "Asia/Karachi",
	"Sri Lanka Standard Time":        "Asia/Colombo",
	"Nepal Standard Time":            "Asia/Kathmandu",
	"Bangladesh Standard Time":       "Asia/Dhaka",
	"SE Asia Standard Time":          "Asia/Bangkok",
	"Singapore Standard Time":        "Asia/Singapore",
	"China Standard Time":            "Asia/Shanghai",
	"Taipei Standard Time":           "Asia/Taipei",
	"Tokyo Standard Time":            "Asia/Tokyo",
	"Korea Standard Time":            "Asia/Seoul",
	"AUS Eastern Standard Time":      "Australia/Sydney",
	"E. Australia Standard Time":     "Australia/Brisbane",
	"W. Australia Standard Time":     "Australia/Perth",
	"New Zealand Standard Time":      "Pacific/Auckland",
	"South Africa Standard Time":     "Africa/Johannesburg",
	"Egypt Standard Time":            "Africa/Cairo",
}

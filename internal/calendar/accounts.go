package calendar

import (
	"bufio"
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

// Calendars from GNOME Online Accounts (Google, Microsoft 365, Exchange,
// Nextcloud, ...) are synced by Evolution Data Server. We read them from its
// local cache over D-Bus, so sign-in and tokens stay with GNOME.

const (
	edsSources      = "org.gnome.evolution.dataserver.Sources5"
	SourceManager   = "/org/gnome/evolution/dataserver/SourceManager"
	edsCalendar     = "org.gnome.evolution.dataserver.Calendar8"
	edsFactoryPath  = "/org/gnome/evolution/dataserver/CalendarFactory"
	edsFactoryIface = "org.gnome.evolution.dataserver.CalendarFactory"
	edsCalIface     = "org.gnome.evolution.dataserver.Calendar"
	edsSourceIface  = "org.gnome.evolution.dataserver.Source"
)

// AccountCalendar is one calendar known to Evolution Data Server.
type AccountCalendar struct {
	UID      string
	Name     string
	Color    string
	Account  string
	Provider string
}

// keyFile is a parsed ESource definition (GKeyFile format).
type keyFile map[string]map[string]string

func parseKeyFile(data string) keyFile {
	kf := keyFile{}
	section := ""
	sc := bufio.NewScanner(strings.NewReader(data))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		switch {
		case line == "" || strings.HasPrefix(line, "#"):
		case strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]"):
			section = line[1 : len(line)-1]
			kf[section] = map[string]string{}
		case section != "":
			if k, v, ok := strings.Cut(line, "="); ok {
				kf[section][strings.TrimSpace(k)] = strings.TrimSpace(v)
			}
		}
	}
	return kf
}

func (kf keyFile) get(section, key string) string { return kf[section][key] }
func (kf keyFile) has(section string) bool        { _, ok := kf[section]; return ok }

// ListAccountCalendars returns every enabled calendar in Evolution Data Server.
func ListAccountCalendars(ctx context.Context, conn *dbus.Conn) ([]AccountCalendar, error) {
	var objs map[dbus.ObjectPath]map[string]map[string]dbus.Variant
	err := conn.Object(edsSources, SourceManager).
		CallWithContext(ctx, "org.freedesktop.DBus.ObjectManager.GetManagedObjects", 0).Store(&objs)
	if err != nil {
		return nil, fmt.Errorf("evolution data server unavailable: %w", err)
	}

	sources := map[string]keyFile{}
	for _, ifaces := range objs {
		props, ok := ifaces[edsSourceIface]
		if !ok {
			continue
		}
		uid, _ := props["UID"].Value().(string)
		data, _ := props["Data"].Value().(string)
		if uid != "" {
			sources[uid] = parseKeyFile(data)
		}
	}

	var out []AccountCalendar
	for uid, kf := range sources {
		if !kf.has("Calendar") || kf.get("Data Source", "Enabled") == "false" {
			continue
		}
		cal := AccountCalendar{
			UID:      uid,
			Name:     kf.get("Data Source", "DisplayName"),
			Color:    kf.get("Calendar", "Color"),
			Provider: kf.get("Calendar", "BackendName"),
		}
		if parent, ok := sources[kf.get("Data Source", "Parent")]; ok && parent.has("Collection") {
			if parent.get("Data Source", "Enabled") == "false" || parent.get("Collection", "CalendarEnabled") == "false" {
				continue
			}
			cal.Provider = parent.get("Collection", "BackendName")
			cal.Account = parent.get("Collection", "Identity")
			if cal.Account == "" {
				cal.Account = parent.get("Data Source", "DisplayName")
			}
		}
		if cal.Name == "" {
			cal.Name = uid
		}
		out = append(out, cal)
	}
	return out, nil
}

// FetchAccountEvents reads the events of one calendar overlapping [from, to).
// refresh asks the backend to re-sync with the server in the background.
func FetchAccountEvents(ctx context.Context, conn *dbus.Conn, cal AccountCalendar, from, to time.Time, refresh bool) ([]Event, bool, error) {
	var objPath, busName string
	err := conn.Object(edsCalendar, edsFactoryPath).
		CallWithContext(ctx, edsFactoryIface+".OpenCalendar", 0, cal.UID).Store(&objPath, &busName)
	if err != nil {
		return nil, false, err
	}
	obj := conn.Object(busName, dbus.ObjectPath(objPath))
	defer obj.Call(edsCalIface+".Close", 0)

	var props []string
	if err := obj.CallWithContext(ctx, edsCalIface+".Open", 0).Store(&props); err != nil {
		return nil, false, err
	}
	writable := false
	if v, err := obj.GetProperty(edsCalIface + ".Writable"); err == nil {
		writable, _ = v.Value().(bool)
	}
	if refresh {
		rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		obj.CallWithContext(rctx, edsCalIface+".Refresh", 0) // best effort
		cancel()
	}

	const ts = "20060102T150405Z"
	query := fmt.Sprintf(`(occur-in-time-range? (make-time "%s") (make-time "%s"))`,
		from.UTC().Format(ts), to.UTC().Format(ts))
	var objects []string
	if err := obj.CallWithContext(ctx, edsCalIface+".GetObjectList", 0, query).Store(&objects); err != nil {
		return nil, writable, err
	}
	src := Source{ID: KindAccount + ":" + cal.UID, Name: cal.Name, Color: cal.Color, Writable: writable}
	events, err := Parse(wrapObjects(objects), src, from, to)
	return events, writable, err
}

// wrapObjects turns the bare VEVENTs Evolution returns into one VCALENDAR
// with consistent CRLF line endings.
func wrapObjects(objects []string) []byte {
	var b strings.Builder
	b.WriteString("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//wellbeing//eds//EN\r\n")
	for _, o := range objects {
		o = strings.ReplaceAll(o, "\r\n", "\n")
		for _, line := range strings.Split(strings.TrimRight(o, "\n"), "\n") {
			b.WriteString(line)
			b.WriteString("\r\n")
		}
	}
	b.WriteString("END:VCALENDAR\r\n")
	return []byte(b.String())
}

// SyncAccounts refreshes all account calendars. Calendars whose UID is in
// exclude are listed (so they can be re-enabled) but not read.
func (s *Store) SyncAccounts(ctx context.Context, conn *dbus.Conn, exclude []string, refresh bool) error {
	cals, err := ListAccountCalendars(ctx, conn)
	if err != nil {
		s.prune(KindAccount, nil)
		return err
	}
	skip := map[string]bool{}
	for _, uid := range exclude {
		skip[uid] = true
	}
	keep := map[string]bool{}
	from, to := Window(time.Now())
	for _, c := range cals {
		id := KindAccount + ":" + c.UID
		keep[id] = true
		st := Status{ID: id, Name: c.Name, Kind: KindAccount, Account: c.Account, Provider: c.Provider,
			Color: c.Color, Enabled: !skip[c.UID], LastSync: time.Now()}
		if !st.Enabled {
			s.put(st, nil, true)
			continue
		}
		events, writable, err := FetchAccountEvents(ctx, conn, c, from, to, refresh)
		st.Writable = writable
		if err != nil {
			st.Error = err.Error()
			s.put(st, nil, false)
			continue
		}
		st.OK = true
		s.put(st, events, true)
	}
	s.prune(KindAccount, keep)
	return nil
}

// IsSourceChange reports whether sig means accounts or calendars were
// added, removed or changed in Evolution Data Server.
func IsSourceChange(sig *dbus.Signal) bool {
	if !strings.HasPrefix(string(sig.Path), SourceManager) {
		return false
	}
	switch sig.Name {
	case "org.freedesktop.DBus.ObjectManager.InterfacesAdded",
		"org.freedesktop.DBus.ObjectManager.InterfacesRemoved",
		"org.freedesktop.DBus.Properties.PropertiesChanged":
		return true
	}
	return false
}

// WatchSources subscribes conn to source-change signals (see IsSourceChange).
func WatchSources(conn *dbus.Conn) error {
	return conn.AddMatchSignal(dbus.WithMatchSender(edsSources))
}

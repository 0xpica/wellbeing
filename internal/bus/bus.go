// Package bus exposes the assistant on the session D-Bus so the GNOME Shell
// extension and the CLI can read state and send commands.
package bus

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/godbus/dbus/v5"
	"github.com/godbus/dbus/v5/introspect"

	"github.com/0xpica/wellbeing/internal/assistant"
	"github.com/0xpica/wellbeing/internal/calendar"
	"github.com/0xpica/wellbeing/internal/config"
)

const (
	Name  = "io.github._0xpica.Wellbeing"
	Path  = dbus.ObjectPath("/io/github/_0xpica/Wellbeing")
	Iface = "io.github._0xpica.Wellbeing"
)

const introspectXML = `
<node>
  <interface name="` + Iface + `">
    <method name="GetState"><arg direction="out" type="s"/></method>
    <method name="TakeBreak"/>
    <method name="SkipBreak"/>
    <method name="SnoozeBreak"/>
    <method name="StartFocus"><arg name="minutes" direction="in" type="u"/></method>
    <method name="StopFocus"/>
    <method name="NewQuote"><arg direction="out" type="s"/></method>
    <method name="DrankWater"/>
    <method name="LaterWater"/>
    <method name="RemindNow"><arg name="kind" direction="in" type="s"/></method>
    <method name="SetPaused"><arg name="paused" direction="in" type="b"/></method>
    <method name="Sync"/>
    <method name="GetConfig"><arg direction="out" type="s"/></method>
    <method name="SetConfig"><arg name="config" direction="in" type="s"/></method>
    <method name="GetTasks"><arg direction="out" type="s"/></method>
    <method name="SaveTask"><arg name="task" direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="SetTaskDone"><arg name="id" direction="in" type="s"/><arg name="done" direction="in" type="b"/></method>
    <method name="DeleteTask"><arg name="id" direction="in" type="s"/></method>
    <method name="SaveTaskList"><arg name="list" direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="DeleteTaskList"><arg name="id" direction="in" type="s"/></method>
    <method name="GetNotes"><arg direction="out" type="s"/></method>
    <method name="SaveNote"><arg name="note" direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="DeleteNote"><arg name="id" direction="in" type="s"/></method>
    <method name="SaveFolder"><arg name="folder" direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="DeleteFolder"><arg name="id" direction="in" type="s"/></method>
    <method name="CreateEvent"><arg name="event" direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="UpdateEvent"><arg name="event" direction="in" type="s"/></method>
    <method name="DeleteEvent"><arg name="calendar" direction="in" type="s"/><arg name="uid" direction="in" type="s"/></method>
    <method name="PlaySound"><arg name="tone" direction="in" type="s"/></method>
    <method name="NotificationAction"><arg name="id" direction="in" type="u"/><arg name="action" direction="in" type="s"/></method>
    <method name="NotificationClosed"><arg name="id" direction="in" type="u"/><arg name="reason" direction="in" type="u"/></method>
    <signal name="ShowNotification"><arg name="notification" type="s"/></signal>
    <signal name="WithdrawNotification"><arg name="id" type="u"/></signal>
    <signal name="PlaySound"><arg name="name" type="s"/></signal>
    <signal name="StateChanged"><arg name="state" type="s"/></signal>
    <signal name="DataChanged"><arg name="kind" type="s"/></signal>
  </interface>` + introspect.IntrospectDataString + `</node>`

type service struct {
	a    *assistant.Assistant
	conn *dbus.Conn
}

func (s service) GetState() (string, *dbus.Error) { return s.a.StateJSON(), nil }
func (s service) TakeBreak() *dbus.Error          { s.a.TakeBreak(); return nil }
func (s service) SkipBreak() *dbus.Error          { s.a.SkipBreak(); return nil }
func (s service) SnoozeBreak() *dbus.Error        { s.a.SnoozeBreak(); return nil }
func (s service) StopFocus() *dbus.Error          { s.a.StopFocus(); return nil }
func (s service) DrankWater() *dbus.Error         { s.a.DrankWater(); return nil }
func (s service) LaterWater() *dbus.Error         { s.a.LaterWater(); return nil }

func (s service) RemindNow(kind string) *dbus.Error {
	if err := s.a.RemindNow(kind); err != nil {
		return fail(err)
	}
	s.a.Changed("state")
	return nil
}

// PlaySound previews a tone ("chime", "bell", "pop").
func (s service) PlaySound(tone string) *dbus.Error {
	name := config.Sound{Tone: tone}.ThemeName()
	if name == "" {
		return fail(fmt.Errorf("unknown tone %q", tone))
	}
	s.a.Notifier().PlaySound(name)
	return nil
}

// NotificationAction and NotificationClosed are called by the notch
// extension for the notifications it shows on our behalf.
func (s service) NotificationAction(id uint32, action string) *dbus.Error {
	s.a.Notifier().Invoke(id, action)
	return nil
}

func (s service) NotificationClosed(id, reason uint32) *dbus.Error {
	s.a.Notifier().Closed(id, reason)
	return nil
}

func (s service) Sync() *dbus.Error            { s.a.Sync(); return nil }
func (s service) SetPaused(p bool) *dbus.Error { s.a.SetPaused(p); return nil }

func (s service) StartFocus(minutes uint32) *dbus.Error {
	s.a.StartFocus(minutes)
	return nil
}

func (s service) GetConfig() (string, *dbus.Error) {
	b, err := json.Marshal(s.a.Config())
	if err != nil {
		return "", dbus.MakeFailedError(err)
	}
	return string(b), nil
}

func (s service) SetConfig(js string) *dbus.Error {
	var cfg config.Config
	if err := json.Unmarshal([]byte(js), &cfg); err != nil {
		return dbus.MakeFailedError(err)
	}
	if err := s.a.SetConfig(cfg); err != nil {
		return dbus.MakeFailedError(err)
	}
	return nil
}

func (s service) NewQuote() (string, *dbus.Error) {
	b, _ := json.Marshal(s.a.NewQuote())
	return string(b), nil
}

// --- tasks & notes ------------------------------------------------------

func fail(err error) *dbus.Error { return dbus.MakeFailedError(err) }

func toJSON(v any) (string, *dbus.Error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", fail(err)
	}
	return string(b), nil
}

func (s service) GetTasks() (string, *dbus.Error) { return toJSON(s.a.Data().Tasks()) }
func (s service) GetNotes() (string, *dbus.Error) { return toJSON(s.a.Data().Notes()) }

// save decodes js into a T, stores it and announces the change.
func save[T any](s service, kind, js string, store func(T) (T, error)) (string, *dbus.Error) {
	var v T
	if err := json.Unmarshal([]byte(js), &v); err != nil {
		return "", fail(err)
	}
	out, err := store(v)
	if err != nil {
		return "", fail(err)
	}
	s.a.Changed(kind)
	return toJSON(out)
}

func (s service) remove(kind string, err error) *dbus.Error {
	if err != nil {
		return fail(err)
	}
	s.a.Changed(kind)
	return nil
}

func (s service) SaveTask(js string) (string, *dbus.Error) {
	return save(s, "tasks", js, s.a.Data().SaveTask)
}

func (s service) SaveTaskList(js string) (string, *dbus.Error) {
	return save(s, "tasks", js, s.a.Data().SaveTaskList)
}

func (s service) SaveNote(js string) (string, *dbus.Error) {
	return save(s, "notes", js, s.a.Data().SaveNote)
}

func (s service) SaveFolder(js string) (string, *dbus.Error) {
	return save(s, "notes", js, s.a.Data().SaveFolder)
}

func (s service) SetTaskDone(id string, done bool) *dbus.Error {
	_, err := s.a.Data().SetDone(id, done)
	return s.remove("tasks", err)
}

func (s service) DeleteTask(id string) *dbus.Error {
	return s.remove("tasks", s.a.Data().DeleteTask(id))
}
func (s service) DeleteTaskList(id string) *dbus.Error {
	return s.remove("tasks", s.a.Data().DeleteTaskList(id))
}
func (s service) DeleteNote(id string) *dbus.Error {
	return s.remove("notes", s.a.Data().DeleteNote(id))
}
func (s service) DeleteFolder(id string) *dbus.Error {
	return s.remove("notes", s.a.Data().DeleteFolder(id))
}

// --- calendar events -----------------------------------------------------

func (s service) CreateEvent(js string) (string, *dbus.Error) {
	var in calendar.EventInput
	if err := json.Unmarshal([]byte(js), &in); err != nil {
		return "", fail(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	res := calendar.CreateEvent(ctx, s.conn, in)
	s.a.Sync()
	return toJSON(res)
}

func (s service) UpdateEvent(js string) *dbus.Error {
	var in calendar.EventInput
	if err := json.Unmarshal([]byte(js), &in); err != nil {
		return fail(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := calendar.UpdateEvent(ctx, s.conn, in); err != nil {
		return fail(err)
	}
	s.a.Sync()
	return nil
}

func (s service) DeleteEvent(calendarID, uid string) *dbus.Error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := calendar.DeleteEvent(ctx, s.conn, calendarID, uid); err != nil {
		return fail(err)
	}
	s.a.Sync()
	return nil
}

// ErrAlreadyRunning is returned when another daemon owns the bus name.
type ErrAlreadyRunning struct{}

func (ErrAlreadyRunning) Error() string { return "wellbeing daemon is already running" }

// Export publishes the assistant on conn and wires StateChanged.
func Export(conn *dbus.Conn, a *assistant.Assistant) error {
	if err := conn.Export(service{a, conn}, Path, Iface); err != nil {
		return err
	}
	if err := conn.Export(introspect.Introspectable(introspectXML), Path,
		"org.freedesktop.DBus.Introspectable"); err != nil {
		return err
	}
	reply, err := conn.RequestName(Name, dbus.NameFlagDoNotQueue)
	if err != nil {
		return err
	}
	if reply != dbus.RequestNameReplyPrimaryOwner {
		return ErrAlreadyRunning{}
	}
	a.OnChange(func(state string) {
		_ = conn.Emit(Path, Iface+".StateChanged", state)
	})
	a.Notifier().Emit = func(signal string, args ...any) {
		_ = conn.Emit(Path, Iface+"."+signal, args...)
	}
	a.OnData(func(kind string) {
		_ = conn.Emit(Path, Iface+".DataChanged", kind)
	})
	return nil
}

// Package desktop talks to the GNOME / freedesktop session services:
// notifications, idle time and do-not-disturb.
package desktop

import (
	"encoding/json"
	"log/slog"
	"os/exec"
	"sync"

	"github.com/godbus/dbus/v5"
)

const (
	notifyDest  = "org.freedesktop.Notifications"
	notifyPath  = "/org/freedesktop/Notifications"
	notifyIface = "org.freedesktop.Notifications"
)

// ShellName is owned by the notch extension while it shows our notifications
// itself. Buttons on those run straight in GNOME Shell; buttons on freedesktop
// notifications start an app-launch (busy cursor) that a windowless daemon
// can never complete, so the cursor spins until GNOME gives up.
const ShellName = "io.github._0xpica.Wellbeing.Notch"

// Action is a button on a notification.
type Action struct {
	Key   string
	Label string
	Do    func()
}

type Urgency byte

const (
	Low Urgency = iota
	Normal
	Critical
)

type Notification struct {
	Summary string
	Body    string
	Icon    string
	Urgency Urgency
	Actions []Action
	// Replaces an earlier notification sent with the same tag.
	Tag string
	// Persistent notifications stay on screen until the user picks an
	// action or closes them (GNOME only keeps critical banners up).
	Persistent bool
	// Reminder marks breaks, water, meetings and tasks: they play the tone
	// even when sounds are limited to reminders.
	Reminder bool
	// OnDismiss runs when the user closes the notification without
	// choosing an action.
	OnDismiss func()
}

// The launcher GNOME groups our notifications under (Settings > Notifications).
const desktopEntry = "io.github._0xpica.WellbeingApp"

// Reasons in NotificationClosed (freedesktop notification spec).
const closedByUser = 2

type sent struct {
	tag       string
	shell     bool
	actions   []Action
	onDismiss func()
	acted     bool
}

// Notifier sends desktop notifications and dispatches their action buttons.
type Notifier struct {
	conn *dbus.Conn
	// Emit sends a signal from our bus object; set once the bus is exported.
	Emit func(signal string, args ...any)

	mu        sync.Mutex
	open      map[uint32]*sent
	tags      map[string]uint32
	nextShell uint32
	sound     string // sound-theme name, "" for silent
	soundAll  bool
}

func NewNotifier(conn *dbus.Conn) *Notifier {
	// Shell ids live in the upper half so they never clash with the
	// notification server's.
	n := &Notifier{conn: conn, open: map[uint32]*sent{}, tags: map[string]uint32{}, nextShell: 1 << 31}
	_ = conn.AddMatchSignal(dbus.WithMatchInterface(notifyIface), dbus.WithMatchObjectPath(notifyPath))
	_ = conn.AddMatchSignal(dbus.WithMatchInterface("org.freedesktop.DBus"),
		dbus.WithMatchMember("NameOwnerChanged"), dbus.WithMatchArg(0, ShellName))
	return n
}

// SetSound picks the sound-theme name to play ("" for none) and whether every
// notification plays it or only reminders.
func (n *Notifier) SetSound(name string, all bool) {
	n.mu.Lock()
	n.sound, n.soundAll = name, all
	n.mu.Unlock()
}

// HandleSignal must be fed signals from the session bus.
func (n *Notifier) HandleSignal(sig *dbus.Signal) {
	if sig.Name == "org.freedesktop.DBus.NameOwnerChanged" && len(sig.Body) == 3 {
		if name, _ := sig.Body[0].(string); name == ShellName {
			if owner, _ := sig.Body[2].(string); owner == "" {
				n.shellGone()
			}
		}
		return
	}
	if sig.Path != notifyPath || len(sig.Body) < 2 {
		return
	}
	id, _ := sig.Body[0].(uint32)
	switch sig.Name {
	case notifyIface + ".ActionInvoked":
		key, _ := sig.Body[1].(string)
		n.Invoke(id, key)
	case notifyIface + ".NotificationClosed":
		reason, _ := sig.Body[1].(uint32)
		n.Closed(id, reason)
	}
}

// Invoke runs the action key of notification id.
func (n *Notifier) Invoke(id uint32, key string) {
	n.mu.Lock()
	s := n.open[id]
	if s != nil {
		s.acted = true
		if s.shell {
			// The extension closes it right after and doesn't report that.
			delete(n.open, id)
			if n.tags[s.tag] == id {
				delete(n.tags, s.tag)
			}
		}
	}
	n.mu.Unlock()
	if s == nil {
		return
	}
	for _, a := range s.actions {
		if a.Key == key && a.Do != nil {
			go a.Do()
		}
	}
}

// Closed records that notification id went away; reason 2 means the user
// dismissed it.
func (n *Notifier) Closed(id, reason uint32) {
	n.mu.Lock()
	s := n.open[id]
	delete(n.open, id)
	if s != nil && n.tags[s.tag] == id {
		delete(n.tags, s.tag)
	}
	n.mu.Unlock()
	if s != nil && !s.acted && reason == closedByUser && s.onDismiss != nil {
		go s.onDismiss()
	}
}

// shellGone forgets the notifications the extension was showing (it was
// disabled, e.g. on the lock screen), so reminders are sent again later.
func (n *Notifier) shellGone() {
	n.mu.Lock()
	var ids []uint32
	for id, s := range n.open {
		if s.shell {
			ids = append(ids, id)
		}
	}
	n.mu.Unlock()
	for _, id := range ids {
		n.Closed(id, 3)
	}
}

// shellUp reports whether the notch extension is showing our notifications.
func (n *Notifier) shellUp() bool {
	if n.Emit == nil {
		return false
	}
	var ok bool
	err := n.conn.BusObject().Call("org.freedesktop.DBus.NameHasOwner", 0, ShellName).Store(&ok)
	return err == nil && ok
}

// ShellNotification is the payload of the ShowNotification signal.
type ShellNotification struct {
	ID         uint32        `json:"id"`
	Title      string        `json:"title"`
	Body       string        `json:"body"`
	Icon       string        `json:"icon"`
	Urgency    Urgency       `json:"urgency"`
	Persistent bool          `json:"persistent"`
	Sound      string        `json:"sound,omitempty"`
	Actions    []ShellAction `json:"actions"`
}

type ShellAction struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

func (n *Notifier) Send(nt Notification) {
	if nt.Icon == "" {
		nt.Icon = "preferences-desktop-accessibility"
	}
	if nt.Persistent {
		nt.Urgency = Critical
		nt.Reminder = true
	}

	n.mu.Lock()
	replaces := n.tags[nt.Tag]
	sound := ""
	if nt.Reminder || n.soundAll {
		sound = n.sound
	}
	n.mu.Unlock()

	var id uint32
	shell := n.shellUp()
	if shell {
		id = n.sendShell(nt, replaces, sound)
	} else {
		id = n.sendFdo(nt, replaces, sound)
	}
	if id == 0 {
		return
	}
	n.mu.Lock()
	if nt.Tag != "" {
		n.tags[nt.Tag] = id
	}
	if replaces != id {
		if old := n.open[replaces]; old != nil {
			old.acted = true // replaced, not dismissed
		}
	}
	n.open[id] = &sent{tag: nt.Tag, shell: shell, actions: nt.Actions, onDismiss: nt.OnDismiss}
	n.mu.Unlock()
}

func (n *Notifier) sendShell(nt Notification, replaces uint32, sound string) uint32 {
	n.mu.Lock()
	id := replaces
	if old := n.open[replaces]; old == nil || !old.shell {
		n.nextShell++
		id = n.nextShell
	}
	n.mu.Unlock()
	if replaces != id && replaces != 0 {
		n.withdraw(replaces) // an older freedesktop copy
	}

	p := ShellNotification{ID: id, Title: nt.Summary, Body: nt.Body, Icon: nt.Icon,
		Urgency: nt.Urgency, Persistent: nt.Persistent, Sound: sound, Actions: []ShellAction{}}
	for _, a := range nt.Actions {
		p.Actions = append(p.Actions, ShellAction{a.Key, a.Label})
	}
	b, _ := json.Marshal(p)
	n.Emit("ShowNotification", string(b))
	return id
}

func (n *Notifier) sendFdo(nt Notification, replaces uint32, sound string) uint32 {
	n.mu.Lock()
	if old := n.open[replaces]; old != nil && old.shell {
		n.mu.Unlock()
		n.withdraw(replaces)
		replaces = 0
	} else {
		n.mu.Unlock()
	}
	var actions []string
	for _, a := range nt.Actions {
		actions = append(actions, a.Key, a.Label)
	}
	hints := map[string]dbus.Variant{
		"urgency":       dbus.MakeVariant(byte(nt.Urgency)),
		"desktop-entry": dbus.MakeVariant(desktopEntry),
	}
	if sound != "" {
		hints["sound-name"] = dbus.MakeVariant(sound)
	}
	timeout := int32(-1)
	if nt.Persistent {
		timeout = 0 // never expire
	}
	var id uint32
	err := n.conn.Object(notifyDest, notifyPath).Call(notifyIface+".Notify", 0,
		"Wellbeing", replaces, nt.Icon, nt.Summary, nt.Body, actions, hints, timeout).Store(&id)
	if err != nil {
		slog.Warn("notify failed", "err", err)
		return 0
	}
	return id
}

// PlaySound plays a sound-theme name once, for previewing tones.
func (n *Notifier) PlaySound(name string) {
	if n.shellUp() {
		n.Emit("PlaySound", name)
		return
	}
	if path, err := exec.LookPath("canberra-gtk-play"); err == nil {
		cmd := exec.Command(path, "-i", name, "-d", "Wellbeing tone")
		if cmd.Start() == nil {
			go cmd.Wait()
			return
		}
	}
	// Otherwise a short transient notification carries the sound.
	_ = n.conn.Object(notifyDest, notifyPath).Call(notifyIface+".Notify", 0,
		"Wellbeing", uint32(0), "", "Wellbeing", "Sound preview", []string{},
		map[string]dbus.Variant{
			"sound-name":    dbus.MakeVariant(name),
			"transient":     dbus.MakeVariant(true),
			"urgency":       dbus.MakeVariant(byte(Low)),
			"desktop-entry": dbus.MakeVariant(desktopEntry),
		}, int32(1500)).Err
}

// IsOpen reports whether the notification last sent with tag is still showing.
func (n *Notifier) IsOpen(tag string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	id, ok := n.tags[tag]
	if !ok {
		return false
	}
	_, open := n.open[id]
	return open
}

// Close dismisses the notification last sent with tag.
func (n *Notifier) Close(tag string) {
	n.mu.Lock()
	id, ok := n.tags[tag]
	delete(n.tags, tag)
	if s := n.open[id]; s != nil {
		s.acted = true // closed by us, not a user dismissal
	}
	n.mu.Unlock()
	if ok {
		n.withdraw(id)
	}
}

func (n *Notifier) withdraw(id uint32) {
	n.mu.Lock()
	s := n.open[id]
	if s != nil {
		s.acted = true
	}
	n.mu.Unlock()
	if s != nil && s.shell {
		n.Emit("WithdrawNotification", id)
		n.Closed(id, 3)
		return
	}
	n.conn.Object(notifyDest, notifyPath).Call(notifyIface+".CloseNotification", 0, id)
}

// Wellbeing Notch: a pill in the centre of the GNOME top bar that mirrors the
// wellbeing daemon (next meeting, break countdown, focus timer) and opens a
// dropdown with today's agenda, controls and a quote.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Notifier} from './notifications.js';

const BUS_NAME = 'io.github._0xpica.Wellbeing';
const OBJ_PATH = '/io/github/_0xpica/Wellbeing';
const IFACE = 'io.github._0xpica.Wellbeing';

const PILL_STYLES = ['meeting', 'soon', 'alert', 'break', 'focus', 'offline'];

const pad = n => String(n).padStart(2, '0');
const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

function countdown(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s >= 3600)
        return `${Math.floor(s / 3600)}h ${pad(Math.floor(s % 3600 / 60))}m`;
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

function relative(ms) {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 1)
        return 'now';
    if (m < 60)
        return `${m}m`;
    return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

function ellipsize(s, n) {
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function openApp() {
    const app = Gio.DesktopAppInfo.new('io.github._0xpica.WellbeingApp.desktop');
    if (app)
        app.launch([], null);
    else
        Main.notify('Wellbeing', 'The Wellbeing app is not installed. Run make install.');
}

const Notch = GObject.registerClass(
class Notch extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Wellbeing');
        this.add_style_class_name('wellbeing-notch');

        this._pill = new St.BoxLayout({
            style_class: 'wellbeing-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon = new St.Icon({
            icon_name: 'weather-clear-symbolic',
            style_class: 'wellbeing-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({text: '', y_align: Clutter.ActorAlign.CENTER});
        this._pill.add_child(this._icon);
        this._pill.add_child(this._label);
        this.add_child(this._pill);

        this._state = null;
        this._online = false;

        this._watchId = Gio.bus_watch_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameWatcherFlags.NONE,
            () => {
                this._online = true;
                this._refresh();
            },
            () => {
                this._online = false;
                this._state = null;
                this._rebuildMenu();
                this._render();
            });

        this._signalId = Gio.DBus.session.signal_subscribe(BUS_NAME, IFACE, 'StateChanged',
            OBJ_PATH, null, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                this._setState(params.deepUnpack()[0]);
            });

        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._render();
            return GLib.SOURCE_CONTINUE;
        });

        this._rebuildMenu();
        this._render();
    }

    _call(method, params = null, onReply = null) {
        Gio.DBus.session.call(BUS_NAME, OBJ_PATH, IFACE, method, params, null,
            Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    onReply?.(reply);
                } catch (e) {
                    console.warn(`wellbeing: ${method} failed: ${e.message}`);
                }
            });
    }

    _refresh() {
        this._call('GetState', null, reply => this._setState(reply.deepUnpack()[0]));
    }

    _setState(json) {
        try {
            this._state = JSON.parse(json);
        } catch (e) {
            console.warn(`wellbeing: bad state: ${e.message}`);
            return;
        }
        this._rebuildMenu();
        this._render();
    }

    // --- the pill -------------------------------------------------------

    _render() {
        const {icon, text, style} = this._pillContent();
        this._icon.icon_name = icon;
        this._label.text = text;
        this._label.visible = text !== '';
        for (const s of PILL_STYLES)
            this._pill.remove_style_class_name(s);
        if (style)
            this._pill.add_style_class_name(style);
    }

    _pillContent() {
        const s = this._state;
        if (!this._online || !s)
            return {icon: 'face-sleepy-symbolic', text: '', style: 'offline'};

        const now = Date.now();
        const b = s.break;

        if (b.active) {
            const left = countdown(new Date(b.ends_at) - now);
            return b.active === 'micro'
                ? {icon: 'view-reveal-symbolic', text: `Look away ${left}`, style: 'break'}
                : {icon: 'preferences-desktop-accessibility-symbolic', text: `Break ${left}`, style: 'break'};
        }
        if (b.pending)
            return {icon: 'preferences-desktop-accessibility-symbolic', text: 'Time for a break', style: 'alert'};
        if (s.water_due && !s.current)
            return {icon: 'weather-showers-scattered-symbolic', text: 'Drink water', style: 'soon'};

        const label = e => `${e.emoji ? `${e.emoji} ` : ''}${ellipsize(e.title, 22)}`;
        if (s.current) {
            const left = relative(new Date(s.current.end) - now);
            return {icon: 'x-office-calendar-symbolic',
                text: `${label(s.current)} · ${left} left`, style: 'meeting'};
        }
        if (s.focus_until) {
            return {icon: 'find-location-symbolic',
                text: `Focus ${countdown(new Date(s.focus_until) - now)}`, style: 'focus'};
        }
        if (s.next) {
            const until = new Date(s.next.start) - now;
            if (until <= 60 * 60 * 1000) {
                return {icon: 'x-office-calendar-symbolic',
                    text: `${label(s.next)} in ${relative(until)}`,
                    style: until <= 5 * 60 * 1000 ? 'soon' : null};
            }
        }
        if (s.paused)
            return {icon: 'media-playback-pause-symbolic', text: 'Paused', style: null};
        if (s.in_work_hours && b.next_long_at) {
            return {icon: 'weather-clear-symbolic',
                text: `Break in ${relative(new Date(b.next_long_at) - now)}`, style: null};
        }
        return {icon: 'weather-clear-symbolic', text: '', style: null};
    }

    // --- the dropdown ---------------------------------------------------

    _rebuildMenu() {
        this.menu.removeAll();
        const s = this._state;

        if (!this._online || !s) {
            this._addHeader('Wellbeing daemon is not running');
            const start = new PopupMenu.PopupMenuItem('Start daemon');
            start.connect('activate', () => {
                Gio.Subprocess.new(['systemctl', '--user', 'start', 'wellbeing'],
                    Gio.SubprocessFlags.NONE);
            });
            this.menu.addMenuItem(start);
            return;
        }

        this._addAgenda('Today', s.today, 10);
        if (s.tomorrow?.length)
            this._addAgenda('Tomorrow', s.tomorrow, 3);

        if (s.tasks_today?.length)
            this._addTasks(s.tasks_today);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addBreakControls(s);
        this._addFocusControls(s);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._addQuote(s.quote);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const hrs = Math.floor(s.active_minutes / 60);
        const stats = `Active ${hrs ? `${hrs}h ` : ''}${s.active_minutes % 60}m · ` +
            `${s.breaks_taken} break${s.breaks_taken === 1 ? '' : 's'} taken`;
        this._addButtons(s.water_due ? `Time for a glass of water · ${stats}` : stats, s.water_due
            ? [['I drank it', () => this._call('DrankWater')], ['Later', () => this._call('LaterWater')]]
            : [['Log water', () => this._call('DrankWater')]]);

        const pause = new PopupMenu.PopupSwitchMenuItem('Pause reminders', s.paused);
        pause.connect('toggled', (_item, on) =>
            this._call('SetPaused', new GLib.Variant('(b)', [on])));
        this.menu.addMenuItem(pause);

        const open = new PopupMenu.PopupMenuItem('Open Wellbeing');
        open.connect('activate', () => openApp());
        this.menu.addMenuItem(open);

        const sync = new PopupMenu.PopupMenuItem(this._syncSummary(s.calendars));
        sync.label.add_style_class_name('wellbeing-muted');
        sync.connect('activate', () => this._call('Sync'));
        this.menu.addMenuItem(sync);
    }

    _addHeader(text) {
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false, can_focus: false});
        item.label.add_style_class_name('wellbeing-menu-header');
        this.menu.addMenuItem(item);
    }

    _addAgenda(title, events, limit) {
        this._addHeader(title);
        if (!events?.length) {
            const empty = new PopupMenu.PopupMenuItem('Nothing scheduled', {reactive: false});
            empty.label.add_style_class_name('wellbeing-muted');
            this.menu.addMenuItem(empty);
            return;
        }
        const now = Date.now();
        for (const e of events.slice(0, limit)) {
            const start = new Date(e.start);
            const end = new Date(e.end);
            const item = new PopupMenu.PopupBaseMenuItem({reactive: Boolean(e.join_url)});
            const row = new St.BoxLayout({style_class: 'wellbeing-event', x_expand: true});

            const dot = new St.Widget({style_class: 'wellbeing-event-dot', y_expand: true});
            if (e.color)
                dot.style = `background-color: ${e.color};`;
            row.add_child(dot);

            row.add_child(new St.Label({
                text: e.all_day ? 'All day' : `${hhmm(start)} – ${hhmm(end)}`,
                style_class: 'wellbeing-event-time',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            row.add_child(new St.Label({
                text: `${e.emoji ? `${e.emoji}  ` : ''}${ellipsize(e.title, 40)}`,
                style_class: 'wellbeing-event-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (e.join_url) {
                row.add_child(new St.Label({
                    text: 'Join ↗', style_class: 'wellbeing-join',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                item.connect('activate', () =>
                    Gio.AppInfo.launch_default_for_uri(e.join_url, null));
            }

            if (!e.all_day && end <= now)
                row.add_style_class_name('past');
            else if (!e.all_day && start <= now)
                row.add_style_class_name('now');

            item.add_child(row);
            this.menu.addMenuItem(item);
        }
    }

    _addTasks(tasks) {
        this._addHeader(`Tasks due · ${tasks.length}`);
        for (const t of tasks.slice(0, 5)) {
            const item = new PopupMenu.PopupMenuItem(`○  ${ellipsize(t.title, 44)}${t.priority === 3 ? '  !!!' : ''}`);
            item.connect('activate', () =>
                this._call('SetTaskDone', new GLib.Variant('(sb)', [t.id, true])));
            this.menu.addMenuItem(item);
        }
    }

    _addButtons(text, buttons) {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 6px;',
        });
        if (text)
            col.add_child(new St.Label({text, style_class: 'wellbeing-status'}));
        const row = new St.BoxLayout({style_class: 'wellbeing-buttons'});
        for (const [label, onClick] of buttons) {
            const btn = new St.Button({label, style_class: 'button wellbeing-btn', can_focus: true});
            btn.connect('clicked', () => {
                onClick();
                this.menu.close();
            });
            row.add_child(btn);
        }
        col.add_child(row);
        item.add_child(col);
        this.menu.addMenuItem(item);
    }

    _addBreakControls(s) {
        const b = s.break;
        if (!b.enabled)
            return;
        let text;
        if (b.active === 'long')
            text = `On a break until ${hhmm(new Date(b.ends_at))}`;
        else if (b.pending)
            text = 'A break is due — your body will thank you';
        else if (s.paused)
            text = 'Break reminders paused';
        else if (b.snoozed_until)
            text = `Snoozed until ${hhmm(new Date(b.snoozed_until))}`;
        else if (b.next_long_at)
            text = `Next break around ${hhmm(new Date(b.next_long_at))}`;

        const buttons = [];
        if (b.active)
            buttons.push(['End break', () => this._call('SkipBreak')]);
        else
            buttons.push(['Take a break', () => this._call('TakeBreak')]);
        if (b.pending) {
            buttons.push(['Snooze', () => this._call('SnoozeBreak')]);
            buttons.push(['Skip', () => this._call('SkipBreak')]);
        }
        this._addButtons(text, buttons);
    }

    _addFocusControls(s) {
        if (s.focus_until) {
            this._addButtons(`Focusing until ${hhmm(new Date(s.focus_until))} · notifications muted`,
                [['Stop focus', () => this._call('StopFocus')]]);
            return;
        }
        const focus = mins => () => this._call('StartFocus', new GLib.Variant('(u)', [mins]));
        this._addButtons('Focus session', [
            ['25 min', focus(25)],
            ['50 min', focus(50)],
            ['90 min', focus(90)],
        ]);
    }

    _addQuote(q) {
        if (!q?.text)
            return;
        const item = new PopupMenu.PopupBaseMenuItem({can_focus: true});
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 4px;',
        });
        const text = new St.Label({text: `“${q.text}”`, style_class: 'wellbeing-quote'});
        text.clutter_text.line_wrap = true;
        text.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        text.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        col.add_child(text);
        col.add_child(new St.Label({
            text: `— ${q.author}   ·   click for another`,
            style_class: 'wellbeing-quote-author',
        }));
        item.add_child(col);
        // Keep the menu open so you can flip through a few.
        item.activate = () => this._call('NewQuote');
        this.menu.addMenuItem(item);
    }

    _syncSummary(cals) {
        cals = (cals ?? []).filter(c => c.enabled !== false && (c.account || c.kind !== 'account'));
        if (!cals.length)
            return 'No calendar connected · Open Wellbeing to connect';
        const failed = cals.filter(c => c.error);
        const last = Math.max(...cals.map(c => new Date(c.last_sync).getTime()));
        const ago = relative(Date.now() - last);
        const base = `${cals.length} calendar${cals.length === 1 ? '' : 's'} · synced ${ago === 'now' ? 'just now' : `${ago} ago`}`;
        return failed.length
            ? `${base} · ⚠ ${failed.map(c => c.name).join(', ')} failed · Sync now`
            : `${base} · Sync now`;
    }

    destroy() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._signalId) {
            Gio.DBus.session.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        super.destroy();
    }
});

export default class WellbeingExtension extends Extension {
    enable() {
        this._notch = new Notch();
        // Index 1 in the centre box: right after the clock.
        Main.panel.addToStatusArea(this.uuid, this._notch, 1, 'center');
        this._notifier = new Notifier();
    }

    disable() {
        this._notifier?.destroy();
        this._notifier = null;
        this._notch?.destroy();
        this._notch = null;
    }
}

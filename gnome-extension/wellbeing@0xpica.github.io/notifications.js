// Shows the daemon's notifications inside GNOME Shell.
//
// Buttons on ordinary (freedesktop) notifications make GNOME start an
// app launch so the sender can raise a window; the daemon has none, so the
// mouse cursor stays busy for several seconds after every click. Shown from
// here, a button press just calls the daemon over D-Bus.
//
// While this is running it owns NOTIFIER_NAME; the daemon checks that before
// each notification and falls back to freedesktop notifications otherwise.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const BUS_NAME = 'io.github._0xpica.Wellbeing';
const OBJ_PATH = '/io/github/_0xpica/Wellbeing';
const IFACE = 'io.github._0xpica.Wellbeing';
const NOTIFIER_NAME = 'io.github._0xpica.Wellbeing.Notch';
const APP_ID = 'io.github._0xpica.WellbeingApp.desktop';

const URGENCY = [MessageTray.Urgency.LOW, MessageTray.Urgency.NORMAL, MessageTray.Urgency.CRITICAL];

export class Notifier {
    constructor() {
        this._source = null;
        this._shown = new Map(); // daemon id -> {notification, quiet}

        const subscribe = (signal, handler) => Gio.DBus.session.signal_subscribe(
            BUS_NAME, IFACE, signal, OBJ_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                try {
                    handler(...params.deepUnpack());
                } catch (e) {
                    console.warn(`wellbeing: ${signal}: ${e.message}`);
                }
            });
        this._signals = [
            subscribe('ShowNotification', json => this._show(JSON.parse(json))),
            subscribe('WithdrawNotification', id => this._withdraw(id)),
            subscribe('PlaySound', name => this._play(name)),
        ];
        // Own the name only once the signals above are being received.
        this._nameId = Gio.bus_own_name(Gio.BusType.SESSION, NOTIFIER_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null, null);
    }

    _call(method, params) {
        Gio.DBus.session.call(BUS_NAME, OBJ_PATH, IFACE, method, params, null,
            Gio.DBusCallFlags.NO_AUTO_START, -1, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    console.warn(`wellbeing: ${method} failed: ${e.message}`);
                }
            });
    }

    _getSource() {
        if (!this._source) {
            const app = Shell.AppSystem.get_default().lookup_app(APP_ID);
            // An app policy follows Settings > Notifications > Wellbeing.
            this._source = new MessageTray.Source({
                title: 'Wellbeing',
                iconName: 'preferences-desktop-accessibility',
                policy: MessageTray.NotificationPolicy.newForApp(app),
            });
            if (app)
                this._source.icon = app.get_icon();
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        return this._source;
    }

    _show(n) {
        this._close(n.id, MessageTray.NotificationDestroyedReason.REPLACED);

        const source = this._getSource();
        const notification = new MessageTray.Notification({
            source,
            title: n.title,
            body: n.body,
            gicon: new Gio.ThemedIcon({name: n.icon || 'preferences-desktop-accessibility'}),
            urgency: URGENCY[n.urgency] ?? MessageTray.Urgency.NORMAL,
            sound: n.sound ? new MessageTray.Sound(null, n.sound) : null,
        });
        const entry = {notification, quiet: false};
        for (const a of n.actions ?? []) {
            notification.addAction(a.label, () => {
                entry.quiet = true; // the daemon forgets it on the action
                this._call('NotificationAction', new GLib.Variant('(us)', [n.id, a.key]));
            });
        }
        notification.connect('destroy', (_n, reason) => {
            if (this._shown.get(n.id) === entry)
                this._shown.delete(n.id);
            if (!entry.quiet)
                this._call('NotificationClosed', new GLib.Variant('(uu)', [n.id, reason]));
        });
        this._shown.set(n.id, entry);
        source.addNotification(notification);
    }

    _withdraw(id) {
        this._close(id, MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    }

    // Closes a notification without reporting it back to the daemon.
    _close(id, reason) {
        const entry = this._shown.get(id);
        if (!entry)
            return;
        entry.quiet = true;
        this._shown.delete(id);
        entry.notification.destroy(reason);
    }

    _play(name) {
        global.display.get_sound_player().play_from_theme(name, 'Wellbeing tone', null);
    }

    destroy() {
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        for (const id of this._signals)
            Gio.DBus.session.signal_unsubscribe(id);
        this._signals = [];
        // The daemon notices the name going away and re-sends what matters.
        for (const id of [...this._shown.keys()])
            this._close(id, MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
        this._source?.destroy();
        this._source = null;
    }
}

#!/usr/bin/env -S gjs -m
// Wellbeing desktop app: a GTK window hosting the local web UI in ui/.
// The page talks to this host through a WebKit script message handler,
// and the host relays calls to the wellbeing daemon over D-Bus.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk?version=3.0';
import Gtk from 'gi://Gtk?version=3.0';
import WebKit2 from 'gi://WebKit2?version=4.1';
import System from 'system';

const APP_ID = 'io.github._0xpica.WellbeingApp';
const BUS_NAME = 'io.github._0xpica.Wellbeing';
const OBJ_PATH = '/io/github/_0xpica/Wellbeing';
const IFACE = 'io.github._0xpica.Wellbeing';

const appDir = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const uiIndex = GLib.build_filenamev([appDir, 'ui', 'index.html']);

// Daemon methods the page may call, with their D-Bus input signatures.
const DAEMON_METHODS = {
    GetState: null,
    GetConfig: null,
    SetConfig: '(s)',
    TakeBreak: null,
    SkipBreak: null,
    SnoozeBreak: null,
    StartFocus: '(u)',
    StopFocus: null,
    NewQuote: null,
    DrankWater: null,
    LaterWater: null,
    PlaySound: '(s)',
    SetPaused: '(b)',
    Sync: null,
    GetTasks: null,
    SaveTask: '(s)',
    SetTaskDone: '(sb)',
    DeleteTask: '(s)',
    SaveTaskList: '(s)',
    DeleteTaskList: '(s)',
    GetNotes: null,
    SaveNote: '(s)',
    DeleteNote: '(s)',
    SaveFolder: '(s)',
    DeleteFolder: '(s)',
    CreateEvent: '(s)',
    UpdateEvent: '(s)',
    DeleteEvent: '(ss)',
};

// GNOME Online Accounts provider ids the page may ask to add.
const ACCOUNT_PROVIDERS = new Set(['google', 'ms_graph', 'exchange', 'owncloud', 'webdav']);

class Host {
    constructor(app) {
        this._app = app;
        this._ready = false;
        this._queue = [];

        this._window = new Gtk.ApplicationWindow({
            application: app,
            title: 'Wellbeing',
            default_width: 1180,
            default_height: 780,
        });
        this._window.set_size_request(880, 600);
        this._window.set_icon_name(APP_ID);

        const header = new Gtk.HeaderBar({show_close_button: true, title: 'Wellbeing'});
        this._window.set_titlebar(header);

        const ucm = new WebKit2.UserContentManager();
        ucm.register_script_message_handler('wellbeing');
        ucm.connect('script-message-received::wellbeing', (_m, result) => {
            const value = result.get_js_value ? result.get_js_value() : result;
            this._onMessage(value.to_string());
        });

        this._view = new WebKit2.WebView({user_content_manager: ucm});
        const settings = this._view.get_settings();
        settings.enable_developer_extras = Boolean(GLib.getenv('WELLBEING_DEBUG'));
        settings.enable_write_console_messages_to_stdout = Boolean(GLib.getenv('WELLBEING_DEBUG'));
        settings.allow_file_access_from_file_urls = true;
        settings.enable_back_forward_navigation_gestures = false;

        // Keep navigation inside the app; open external links in the browser.
        this._view.connect('decide-policy', (_v, decision, type) => {
            if (type !== WebKit2.PolicyDecisionType.NAVIGATION_ACTION &&
                type !== WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION)
                return false;
            const uri = decision.get_navigation_action().get_request().get_uri();
            if (uri.startsWith('file://') && type === WebKit2.PolicyDecisionType.NAVIGATION_ACTION)
                return false;
            decision.ignore();
            this._openURI(uri);
            return true;
        });
        this._view.connect('context-menu', () => !settings.enable_developer_extras);
        this._view.connect('load-changed', (_v, event) => {
            if (event !== WebKit2.LoadEvent.FINISHED)
                return;
            this._ready = true;
            this._push('_init', {
                online: this._online,
                user: GLib.get_real_name() || GLib.get_user_name(),
                theme: this._theme(),
            });
            for (const [fn, arg] of this._queue.splice(0))
                this._push(fn, arg);
        });

        this._applyTheme();
        this._window.add(this._view);
        this._view.load_uri(GLib.filename_to_uri(uiIndex, null));
        this._window.show_all();

        this._watchDaemon();
        this._watchTheme();
    }

    present() {
        this._window.present();
    }

    // --- daemon ------------------------------------------------------------

    _watchDaemon() {
        this._online = false;
        this._bus = Gio.DBus.session;
        Gio.bus_watch_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameWatcherFlags.NONE,
            () => {
                this._online = true;
                this._push('_online', true);
            },
            () => {
                this._online = false;
                this._push('_online', false);
            });
        this._bus.signal_subscribe(BUS_NAME, IFACE, 'StateChanged', OBJ_PATH, null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => this._push('_state', params.deepUnpack()[0]));
        this._bus.signal_subscribe(BUS_NAME, IFACE, 'DataChanged', OBJ_PATH, null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => this._push('_data', params.deepUnpack()[0]));
    }

    _callDaemon(method, args) {
        return new Promise((resolve, reject) => {
            const sig = DAEMON_METHODS[method];
            const params = sig ? new GLib.Variant(sig, args) : null;
            this._bus.call(BUS_NAME, OBJ_PATH, IFACE, method, params, null,
                Gio.DBusCallFlags.NONE, 10000, null, (conn, res) => {
                    try {
                        const reply = conn.call_finish(res).deepUnpack();
                        resolve(reply.length ? reply[0] : null);
                    } catch (e) {
                        Gio.DBusError.strip_remote_error(e);
                        reject(new Error(e.message));
                    }
                });
        });
    }

    // --- bridge ------------------------------------------------------------

    async _onMessage(raw) {
        let msg;
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }
        const {id, method, args = []} = msg;
        try {
            let result;
            if (method in DAEMON_METHODS)
                result = await this._callDaemon(method, args);
            else if (method === 'openURL')
                result = this._openURI(String(args[0]));
            else if (method === 'startDaemon')
                result = this._run(['systemctl', '--user', 'start', 'wellbeing.service']);
            else if (method === 'connectAccount')
                result = this._connectAccount(String(args[0] ?? ''));
            else if (method === 'capabilities')
                result = {microsoft: this._packageInstalled('evolution-ews')};
            else if (method === 'copyText')
                result = this._copy(String(args[0] ?? ''));
            else if (method === 'openConfigFile')
                result = this._run(['xdg-open', GLib.build_filenamev([GLib.get_user_config_dir(), 'wellbeing', 'config.toml'])]);
            else
                throw new Error(`unknown method ${method}`);
            this._push('_resolve', {id, result});
        } catch (e) {
            this._push('_resolve', {id, error: e.message});
        }
    }

    _push(fn, arg) {
        if (!this._ready) {
            this._queue.push([fn, arg]);
            return;
        }
        // JSON.stringify twice: the payload arrives in the page as a string literal.
        const script = `window.wb && window.wb.${fn}(${JSON.stringify(JSON.stringify(arg ?? null))})`;
        this._view.evaluate_javascript(script, -1, null, null, null, null);
    }

    _openURI(uri) {
        if (!/^(https?|mailto):/i.test(uri))
            return false;
        Gio.AppInfo.launch_default_for_uri(uri, null);
        return true;
    }

    _run(argv) {
        Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        return true;
    }

    // Opens Settings > Online Accounts, straight to the provider's sign-in when given.
    _connectAccount(provider) {
        const argv = ['gnome-control-center', 'online-accounts'];
        if (provider) {
            if (!ACCOUNT_PROVIDERS.has(provider))
                throw new Error(`unknown provider ${provider}`);
            argv.push('add', provider);
        }
        return this._run(argv);
    }

    // true / false on Debian-based systems, null when it can't be determined.
    _packageInstalled(name) {
        try {
            const proc = Gio.Subprocess.new(['dpkg-query', '-W', '-f=${Status}', name],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const [, out] = proc.communicate_utf8(null, null);
            return (out ?? '').includes('install ok installed');
        } catch {
            return null;
        }
    }

    _copy(text) {
        Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).set_text(text, -1);
        return true;
    }

    // --- theme -------------------------------------------------------------

    _theme() {
        try {
            const s = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            return s.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light';
        } catch {
            return 'light';
        }
    }

    _applyTheme() {
        const dark = this._theme() === 'dark';
        Gtk.Settings.get_default().gtk_application_prefer_dark_theme = dark;
        const bg = new Gdk.RGBA();
        bg.parse(dark ? '#141414' : '#f7f7f5');
        this._view.set_background_color(bg);
    }

    _watchTheme() {
        try {
            this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._ifaceSettings.connect('changed::color-scheme', () => {
                this._applyTheme();
                this._push('_theme', this._theme());
            });
        } catch {}
    }
}

const app = new Gtk.Application({application_id: APP_ID, flags: Gio.ApplicationFlags.DEFAULT_FLAGS});
let host = null;
app.connect('activate', () => {
    host ??= new Host(app);
    host.present();
});
app.run([System.programInvocationName, ...ARGV]);

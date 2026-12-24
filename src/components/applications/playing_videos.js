import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SESSION_MANAGER = 'org.gnome.SessionManager';
const SESSION_MANAGER_PATH = '/org/gnome/SessionManager';
const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';

// several signals follow each other when a video starts
const UPDATE_DELAY = 250;
// keep the window opaque through a short pause, like when seeking or between two videos
const STOP_DELAY = 3000;

/// Chromium browsers are "chrome" as inhibitor and "chromium.instance1" as player.
function same_app(a, b) {
    const [first, second] = [a, b].map(id => id.toLowerCase().replace('chromium', 'chrome'));
    return first.includes(second) || second.includes(first);
}

/// Knows which windows are playing a video. Applications inhibit the session while they play one,
/// with a reason like "Playing video" or "Video Wake Lock", and MPRIS tells its title, to find the
/// right window among those of a browser.
export class PlayingVideos {
    constructor(on_change) {
        this.on_change = on_change;
        this.videos = [];
        this.subscriptions = [];
        this.timeout_id = 0;
        this.cancellable = null;
    }

    enable() {
        if (this.subscriptions.length > 0)
            return;

        const listen = (sender, iface, member, path) => this.subscriptions.push(
            Gio.DBus.session.signal_subscribe(
                sender, iface, member, path, null, Gio.DBusSignalFlags.NONE,
                () => this.schedule_update(UPDATE_DELAY)
            )
        );
        listen(SESSION_MANAGER, SESSION_MANAGER, 'InhibitorAdded', SESSION_MANAGER_PATH);
        listen(SESSION_MANAGER, SESSION_MANAGER, 'InhibitorRemoved', SESSION_MANAGER_PATH);
        listen(null, 'org.freedesktop.DBus.Properties', 'PropertiesChanged', MPRIS_PATH);

        this.update();
    }

    disable() {
        this.subscriptions.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        this.subscriptions = [];
        this.clear_timeout();
        this.cancellable?.cancel();
        this.cancellable = null;
        this.videos = [];
    }

    includes(meta_window) {
        const wm_class = meta_window.get_wm_class();
        const window_title = meta_window.get_title() ?? '';
        return Boolean(wm_class) && this.videos.some(({ app, titles }) =>
            same_app(app, wm_class)
            // a muted video has no title, so any window of the application could be playing it
            && (titles.length === 0 || titles.some(title => window_title.includes(title)))
        );
    }

    clear_timeout() {
        if (this.timeout_id)
            GLib.Source.remove(this.timeout_id);
        this.timeout_id = 0;
    }

    schedule_update(delay) {
        this.clear_timeout();
        this.timeout_id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this.timeout_id = 0;
            this.update(delay === STOP_DELAY);
            return GLib.SOURCE_REMOVE;
        });
    }

    async update(stop_now = false) {
        this.cancellable?.cancel();
        const cancellable = this.cancellable = new Gio.Cancellable();

        let videos;
        try {
            videos = await this.find_videos(cancellable);
        } catch (e) {
            if (!cancellable.is_cancelled())
                console.warn(`[Blur my Shell > playing videos] ${e.message}`);
            return;
        }
        if (cancellable.is_cancelled())
            return;

        if (videos.length === 0 && this.videos.length > 0 && !stop_now) {
            this.schedule_update(STOP_DELAY);
            return;
        }
        if (JSON.stringify(videos) === JSON.stringify(this.videos))
            return;

        this.videos = videos;
        this.on_change();
    }

    async find_videos(cancellable) {
        const apps = await this.get_video_apps(cancellable);
        if (apps.length === 0)
            return [];

        const players = await this.get_players(cancellable);
        return apps.map(app => {
            const titles = players.filter(({ name }) => same_app(app, name)).map(({ title }) => title);
            // the title goes away slightly before the inhibitor when a video is paused
            const last_titles = this.videos.find(video => video.app === app)?.titles ?? [];
            return { app, titles: titles.length > 0 ? titles : last_titles };
        });
    }

    async get_video_apps(cancellable) {
        const [paths] = await this.call(
            SESSION_MANAGER, SESSION_MANAGER_PATH, SESSION_MANAGER, 'GetInhibitors', null, cancellable
        );
        const apps = await Promise.all(paths.map(async path => {
            const get = async method => (await this.call(
                SESSION_MANAGER, path, `${SESSION_MANAGER}.Inhibitor`, method, null, cancellable
            ))[0];
            try {
                if (!/video/i.test(await get('GetReason')))
                    return null;
                return GLib.path_get_basename(await get('GetAppId')).replace(/\.desktop$/, '');
            } catch {
                // the inhibitor was removed in the meantime
                return null;
            }
        }));
        return [...new Set(apps.filter(Boolean))];
    }

    async get_players(cancellable) {
        const [names] = await this.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames',
            null, cancellable
        );
        const players = await Promise.all(
            names.filter(name => name.startsWith(MPRIS_PREFIX)).map(async name => {
                try {
                    const [player] = await this.call(
                        name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
                        new GLib.Variant('(s)', ['org.mpris.MediaPlayer2.Player']), cancellable
                    );
                    return {
                        name: name.slice(MPRIS_PREFIX.length).split('.instance')[0],
                        title: player.PlaybackStatus === 'Playing'
                            && player.Metadata?.['xesam:title']?.trim(),
                    };
                } catch {
                    // the player was closed in the meantime, or does not answer
                    return null;
                }
            })
        );
        return players.filter(player => player?.title);
    }

    call(name, path, iface, method, parameters, cancellable) {
        return new Promise((resolve, reject) => Gio.DBus.session.call(
            name, path, iface, method, parameters, null,
            Gio.DBusCallFlags.NO_AUTO_START, 2000, cancellable,
            (connection, result) => {
                try {
                    resolve(connection.call_finish(result).recursiveUnpack());
                } catch (e) {
                    reject(e);
                }
            }
        ));
    }
}

document.addEventListener('DOMContentLoaded', function () {
    'use strict';

    // ==========================================================================
    // Config / constants
    // ==========================================================================
    var PLAYLISTS_KEY = 'iptv_playlists';
    var ACTIVE_PLAYLISTS_KEY = 'iptv_active_playlist_id';
    var FAVORITES_KEY = 'iptv_favorites';
    var OVERLAY_HIDE_MS = 5000;
    var TOAST_MS = 3000;
    var FETCH_TIMEOUT_MS = 15000;

    // The default playlist fetches the upstream catalog and falls back to the
    // bundled snapshot when the device cannot reach it. The snapshot is what
    // makes the channel list work with no network at all.
    // iptv-org's Vietnam list replaced the VMT TV playlist, which had moved
    // most VTV/HTV entries behind freem3u.xyz and vmttv.dpdns.org proxies:
    // the first answered 502 for every channel, the second flipped between a
    // working tv360 redirect and 404. Measured on this TV with hls.js, the
    // iptv-org VTV1 and VTV3 entries played (1080p and 576p).
    var IPTV_ORG_VN_URL = 'https://iptv-org.github.io/iptv/countries/vn.m3u';
    var IPTV_ORG_VN_BUNDLED = 'playlists/iptv-org-vn.m3u';

    var DEFAULT_PLAYLIST = {
        id: 'default',
        name: 'iptv-org (Việt Nam)',
        url: IPTV_ORG_VN_URL,
        fallbackUrl: IPTV_ORG_VN_BUNDLED
    };

    // One-tap additions offered in Settings. Each is hidden once a playlist
    // with the same url is already in the list.
    var SUGGESTED_PLAYLISTS = [
        // Auto-updated daily; its VTV1-VTV9 entries also played on this TV and
        // serve as a second source when an iptv-org link dies.
        { name: 'All-In-One IPTV (Việt Nam)', url: 'https://raw.githubusercontent.com/khanh71/All-In-One-IPTV/main/http-iptv.m3u' },
        { name: 'Internet Archive — phim public domain', url: 'playlists/archive-org.m3u' }
    ];

    // Category display order. The upstream playlist lists groups in no useful
    // order, and a plain alphabetical sort buries VTV/HTV/SCTV underneath the
    // emoji-prefixed sports relays ("🔴 ⚽ ...") that sort before letters — so
    // the Vietnamese broadcasters are pinned to the front explicitly, then the
    // Vietnamese live/event groups. Anything not named here keeps sorting
    // alphabetically, after these, so a renamed or new upstream group still
    // shows up rather than disappearing.
    var CATEGORY_PRIORITY = [
        'VTV', 'VTVcab', 'SCTV', 'HTV', 'HTVC', 'Địa phương',
        'Giải Trí', 'Thể Thao', '🌐| Thiết yếu',
        'Sự Kiện TV360', 'Sự Kiện VTVPrime', 'LIVE EVENTS 🔴'
    ];

    // Custom D-pad keyboard (not the Tizen IME). Query-string characters
    // (?&=%) must sit on this always-visible punctuation row — IPTV playlist
    // URLs almost always look like .../get.php?username=...&password=...
    var KEYBOARD_ROWS = [
        ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
        ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
        ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
        ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
        [':', '/', '.', '-', '_', '?', '&', '=', '%', '@', '#', '+'],
        [{ label: 'SPACE', action: 'space', wide: 'extra-wide' },
         { label: 'DEL', action: 'backspace', wide: 'wide' },
         { label: 'CLEAR', action: 'clear', wide: 'wide' },
         { label: 'DONE', action: 'done', wide: 'wide' }]
    ];

    // ==========================================================================
    // State
    // ==========================================================================
    var state = {
        playlists: [],
        activePlaylistIds: [DEFAULT_PLAYLIST.id],
        channels: [],
        categories: [],          // [{ name, code, channels: [...] }] — grouped by group-title
        activeCategoryIndex: 0,
        favorites: [],
        nowPlaying: null,
        zapContext: 'category',  // 'category' | 'favorites'
        zapList: [],
        hls: null,
        dash: null,
        stallTimeoutId: null,
        durationBaseline: null,   // first duration seen for the current channel
        overlayTimeoutId: null,
        toastTimeoutId: null,
        keyboardBuffer: 'http://'
    };

    var editingPlaylistId = null;

    var videoPlayer = document.getElementById('videoPlayer');

    // ==========================================================================
    // Remote control keys — ChannelUp/Down and MediaPlayPause need explicit
    // registration. Arrow/Enter/Back are automatic on Tizen TVs.
    // ==========================================================================
    if (window.tizen && tizen.tvinputdevice) {
        try {
            tizen.tvinputdevice.registerKeyBatch(['ChannelUp', 'ChannelDown', 'MediaPlayPause']);
        } catch (e) {
            console.error('registerKeyBatch failed:', e);
        }
    }

    // ==========================================================================
    // Focus manager — zones backed by a matrix (array of rows) of elements.
    // ==========================================================================
    var Focus = {
        zones: {},
        currentZone: null,
        row: 0,
        col: 0,

        setZone: function (name, row, col) {
            this.currentZone = name;
            this.row = row || 0;
            this.col = col || 0;
            this.apply();
        },

        getMatrix: function () {
            var zone = this.zones[this.currentZone];
            return zone ? zone.getMatrix() : [];
        },

        apply: function () {
            var focused = document.querySelectorAll('.focused');
            for (var i = 0; i < focused.length; i++) focused[i].classList.remove('focused');

            var matrix = this.getMatrix();
            if (!matrix.length) return;
            if (this.row >= matrix.length) this.row = matrix.length - 1;
            if (this.row < 0) this.row = 0;
            var rowArr = matrix[this.row] || [];
            if (this.col >= rowArr.length) this.col = rowArr.length - 1;
            if (this.col < 0) this.col = 0;

            var el = rowArr[this.col];
            if (el) {
                el.classList.add('focused');
                el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
            }
        },

        move: function (dir) {
            var zone = this.zones[this.currentZone];
            if (!zone) return;
            var matrix = this.getMatrix();
            if (!matrix.length) return;
            var rowArr = matrix[this.row] || [];

            if (dir === 'left') {
                if (this.col > 0) { this.col--; this.apply(); }
                else if (zone.onEdge) zone.onEdge('left');
            } else if (dir === 'right') {
                if (this.col < rowArr.length - 1) { this.col++; this.apply(); }
                else if (zone.onEdge) zone.onEdge('right');
            } else if (dir === 'up') {
                if (this.row > 0) { this.row--; this.apply(); }
                else if (zone.onEdge) zone.onEdge('up');
            } else if (dir === 'down') {
                if (this.row < matrix.length - 1) { this.row++; this.apply(); }
                else if (zone.onEdge) zone.onEdge('down');
            }
        },

        select: function () {
            var matrix = this.getMatrix();
            var rowArr = matrix[this.row];
            var el = rowArr && rowArr[this.col];
            if (el) el.click();
        }
    };

    // Groups elements into visual rows by comparing their actual rendered
    // offsetTop, instead of assuming a fixed column count from pixel math.
    // This stays correct regardless of tile size, padding, or screen width —
    // a hardcoded column count silently drifts out of sync with the real
    // flex-wrap layout the moment either one changes.
    function rowsByLayout(elements) {
        var rows = [];
        var currentRow = [];
        var currentTop = null;
        for (var i = 0; i < elements.length; i++) {
            var el = elements[i];
            if (currentTop === null || el.offsetTop === currentTop) {
                currentRow.push(el);
            } else {
                rows.push(currentRow);
                currentRow = [el];
            }
            currentTop = el.offsetTop;
        }
        if (currentRow.length) rows.push(currentRow);
        return rows;
    }

    function leftEdgeToRail(zoneName) {
        Focus.zones[zoneName].onEdge = (function (existing) {
            return function (dir) {
                if (dir === 'left') {
                    Focus.setZone('iconRail', currentRailRow(), 0);
                } else if (existing) {
                    existing(dir);
                }
            };
        })(Focus.zones[zoneName].onEdge);
    }

    function currentRailRow() {
        if (document.getElementById('screen-categories').classList.contains('active') ||
            document.getElementById('screen-category-channels').classList.contains('active')) return 1;
        if (document.getElementById('screen-favorites').classList.contains('active')) return 2;
        if (document.getElementById('screen-donate').classList.contains('active')) return 3;
        if (document.getElementById('screen-settings').classList.contains('active')) return 4;
        return 0;
    }

    // ==========================================================================
    // UI feedback helpers — loading indicator and toast popup
    // ==========================================================================
    function showLoading(visible) {
        document.getElementById('loadingIndicator').hidden = !visible;
    }

    // window.confirm() is not usable here: this UI is driven entirely by
    // synthetic clicks from remote-control key events (see Focus below), and
    // Tizen's WebKit does not expose the native confirm dialog to that D-pad
    // navigation. This modal is just another Focus zone instead.
    var pendingConfirmCallback = null;
    var confirmReturnZone = null;

    function showConfirm(message, confirmLabel, onConfirm) {
        confirmReturnZone = { name: Focus.currentZone, row: Focus.row, col: Focus.col };
        pendingConfirmCallback = onConfirm;
        document.getElementById('confirmMessage').textContent = message;
        document.getElementById('confirmYesBtn').textContent = confirmLabel;
        document.getElementById('confirmModal').hidden = false;
        Focus.setZone('confirmActions', 0, 0);
    }

    function hideConfirm() {
        document.getElementById('confirmModal').hidden = true;
        pendingConfirmCallback = null;
        if (confirmReturnZone) Focus.setZone(confirmReturnZone.name, confirmReturnZone.row, confirmReturnZone.col);
    }

    Focus.zones.confirmActions = {
        getMatrix: function () {
            return [[document.getElementById('confirmCancelBtn'), document.getElementById('confirmYesBtn')]];
        }
    };

    document.getElementById('confirmCancelBtn').addEventListener('click', hideConfirm);
    document.getElementById('confirmYesBtn').addEventListener('click', function () {
        var cb = pendingConfirmCallback;
        hideConfirm();
        if (cb) cb();
    });

    function showToast(message) {
        var toast = document.getElementById('toast');
        toast.textContent = message;
        toast.classList.add('visible');
        if (state.toastTimeoutId) clearTimeout(state.toastTimeoutId);
        state.toastTimeoutId = setTimeout(function () { toast.classList.remove('visible'); }, TOAST_MS);
    }

    // ==========================================================================
    // Screen switching
    // ==========================================================================
    function showScreen(id) {
        var screens = document.querySelectorAll('.screen');
        for (var i = 0; i < screens.length; i++) screens[i].classList.remove('active');
        document.getElementById(id).classList.add('active');
    }

    function switchToScreen(id) {
        showScreen(id);
        document.getElementById('navHome').classList.toggle('active', id === 'screen-grid');
        document.getElementById('navCategories').classList.toggle('active', id === 'screen-categories' || id === 'screen-category-channels');
        document.getElementById('navFavorites').classList.toggle('active', id === 'screen-favorites');
        document.getElementById('navDonate').classList.toggle('active', id === 'screen-donate');
        document.getElementById('navSettings').classList.toggle('active', id === 'screen-settings');

        if (id === 'screen-grid') {
            Focus.setZone(visibleFavorites().length ? 'favoritesRow' : 'iconRail', 0, 0);
        } else if (id === 'screen-categories') {
            renderCategoriesScreen();
            Focus.setZone(state.categories.length ? 'categoriesGrid' : 'iconRail', state.categories.length ? 0 : 1, 0);
        } else if (id === 'screen-favorites') {
            renderFavoritesScreen();
            // With no favourites there is nothing focusable on the screen, so
            // focus stays on the rail rather than vanishing.
            Focus.setZone(visibleFavorites().length ? 'favoritesGrid' : 'iconRail', visibleFavorites().length ? 0 : 2, 0);
        } else if (id === 'screen-donate') {
            Focus.setZone('iconRail', 3, 0);
        } else if (id === 'screen-settings') {
            renderPlaylistList();
            Focus.setZone('playlistList', 0, 0);
        }
    }

    document.getElementById('navHome').addEventListener('click', function () { switchToScreen('screen-grid'); });
    document.getElementById('navCategories').addEventListener('click', function () { switchToScreen('screen-categories'); });
    document.getElementById('navFavorites').addEventListener('click', function () { switchToScreen('screen-favorites'); });
    document.getElementById('navDonate').addEventListener('click', function () { switchToScreen('screen-donate'); });
    document.getElementById('navSettings').addEventListener('click', function () { switchToScreen('screen-settings'); });

    Focus.zones.iconRail = {
        getMatrix: function () {
            return [[document.getElementById('navHome')], [document.getElementById('navCategories')],
                    [document.getElementById('navFavorites')], [document.getElementById('navDonate')],
                    [document.getElementById('navSettings')]];
        },
        onEdge: function (dir) {
            if (dir !== 'right') return;
            if (document.getElementById('screen-categories').classList.contains('active') && state.categories.length) {
                Focus.setZone('categoriesGrid', 0, 0);
            } else if (document.getElementById('screen-category-channels').classList.contains('active')) {
                Focus.setZone('categoryChannelsGrid', 0, 0);
            } else if (document.getElementById('screen-settings').classList.contains('active')) {
                Focus.setZone('playlistList', 0, 0);
            } else if (document.getElementById('screen-donate').classList.contains('active')) {
                // no focusable content on the donate screen besides the rail
            } else if (visibleFavorites().length) {
                Focus.setZone('favoritesRow', 0, 0);
            }
        }
    };

    // ==========================================================================
    // M3U parsing
    //
    // #EXTVLCOPT:http-user-agent is deliberately NOT honoured. User-Agent is a
    // forbidden header name, so neither XHR nor fetch can set it — the platform
    // rejects the attempt outright ("Refused to set unsafe header User-Agent"),
    // and that applies to hls.js's xhrSetup and dash.js's request modifiers
    // too. Verified against the servers this playlist points at: they return
    // the same 307 -> 200 with a valid token whether the header is sent or not,
    // so the directive is vestigial (carried over from Kodi configs).
    // ==========================================================================
    function parseM3U(text) {
        var lines = text.split(/\r?\n/);
        var channels = [];
        var pending = null;
        var attrRegex = /([a-zA-Z0-9-]+)="([^"]*)"/g;

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line) continue;

            if (line.indexOf('#EXTINF') === 0) {
                var attrs = {};
                var m;
                attrRegex.lastIndex = 0;
                while ((m = attrRegex.exec(line)) !== null) attrs[m[1].toLowerCase()] = m[2];
                var nameMatch = line.match(/,(.*)$/);
                pending = {
                    name: nameMatch ? nameMatch[1].trim() : 'Unnamed Channel',
                    logo: attrs['tvg-logo'] || '',
                    group: attrs['group-title'] || 'Other',
                    tvgId: attrs['tvg-id'] || '',
                    tvgCountry: attrs['tvg-country'] || ''
                };
            } else if (line.indexOf('#KODIPROP:') === 0) {
                // Kodi's inputstream.adaptive directives, which this playlist
                // uses to mark its DASH channels and carry their ClearKey keys.
                // Anything else (Widevine/PlayReady license servers) is left
                // alone — those need a real license server, not a local key.
                if (pending) {
                    var prop = line.slice('#KODIPROP:'.length);
                    var eq = prop.indexOf('=');
                    if (eq > 0) {
                        var pKey = prop.slice(0, eq).trim();
                        var pVal = prop.slice(eq + 1).trim();
                        if (pKey === 'inputstream.adaptive.manifest_type') pending.manifestType = pVal.toLowerCase();
                        else if (pKey === 'inputstream.adaptive.license_type') pending.licenseType = pVal.toLowerCase();
                        else if (pKey === 'inputstream.adaptive.license_key') pending.licenseKey = pVal;
                    }
                }
            } else if (line.indexOf('#') !== 0) {
                if (pending) { pending.url = line; channels.push(pending); pending = null; }
            }
        }
        return channels;
    }

    // Categories are grouped per source playlist (not merged across
    // playlists that happen to share a group-title) so multiple active
    // playlists stay visually separate, per playlist, on the Categories screen.
    // Index in CATEGORY_PRIORITY, or one past the end for groups not listed —
    // so unlisted groups all tie and fall through to the alphabetical compare.
    function categoryRank(name) {
        var i = CATEGORY_PRIORITY.indexOf(name);
        return i === -1 ? CATEGORY_PRIORITY.length : i;
    }

    function rebuildCategories() {
        var order = [];
        var byPlaylist = {};
        state.channels.forEach(function (ch) {
            var pid = ch.playlistId || '';
            if (!byPlaylist[pid]) { byPlaylist[pid] = {}; order.push(pid); }
            var key = ch.group || 'Other';
            if (!byPlaylist[pid][key]) {
                byPlaylist[pid][key] = { name: key, code: ch.tvgCountry || '', channels: [], playlistId: pid, playlistName: ch.playlistName || '' };
            }
            byPlaylist[pid][key].channels.push(ch);
        });
        state.categories = [];
        order.forEach(function (pid) {
            var groups = Object.keys(byPlaylist[pid]).map(function (k) { return byPlaylist[pid][k]; })
                .sort(function (a, b) {
                    var ra = categoryRank(a.name), rb = categoryRank(b.name);
                    return ra !== rb ? ra - rb : a.name.localeCompare(b.name);
                });
            state.categories = state.categories.concat(groups);
        });
        state.activeCategoryIndex = 0;
    }

    // ==========================================================================
    // Playlists (multiple, persisted; add/edit/delete via Settings). The
    // built-in default is the real iptv-org country-indexed catalog, not a
    // local test stub.
    // ==========================================================================
    function loadPlaylistsFromStorage() {
        var stored = null;
        try { stored = JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || 'null'); } catch (e) { stored = null; }
        state.playlists = (stored && stored.length) ? stored : [DEFAULT_PLAYLIST];

        // The built-in entry (id === DEFAULT_PLAYLIST.id) always tracks the
        // current default URL — a device that ran an older build with a
        // different built-in URL would otherwise keep loading that stale
        // playlist forever, since it's indistinguishable from a user's own
        // saved playlist once it's in storage.
        var builtIn = state.playlists.find(function (p) { return p.id === DEFAULT_PLAYLIST.id; });
        if (builtIn && builtIn.url !== DEFAULT_PLAYLIST.url) {
            builtIn.url = DEFAULT_PLAYLIST.url;
            builtIn.name = DEFAULT_PLAYLIST.name;
            // playlistFallbackUrl prefers the stored value, so leaving the old
            // one here would fall back to a snapshot of the previous playlist.
            builtIn.fallbackUrl = DEFAULT_PLAYLIST.fallbackUrl;
            savePlaylists();
        }

        var raw = null;
        try { raw = localStorage.getItem(ACTIVE_PLAYLISTS_KEY); } catch (e) { raw = null; }
        var storedActive;
        if (raw === null) {
            storedActive = [DEFAULT_PLAYLIST.id];
        } else {
            try {
                var parsed = JSON.parse(raw);
                storedActive = Array.isArray(parsed) ? parsed : [raw];
            } catch (e) {
                // Pre-multi-playlist storage held a single id as a bare string,
                // not JSON — JSON.parse throws on it, so fall back to that raw value.
                storedActive = [raw];
            }
        }
        var validIds = state.playlists.map(function (p) { return p.id; });
        state.activePlaylistIds = storedActive.filter(function (id) { return validIds.indexOf(id) !== -1; });
    }

    function savePlaylists() {
        try { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(state.playlists)); } catch (e) { /* non-fatal */ }
    }

    function saveActivePlaylistIds() {
        try { localStorage.setItem(ACTIVE_PLAYLISTS_KEY, JSON.stringify(state.activePlaylistIds)); } catch (e) { /* non-fatal */ }
    }

    function deriveNameFromUrl(url) {
        try {
            var u = new URL(url);
            var last = u.pathname.split('/').filter(Boolean).pop();
            return u.hostname + (last ? ' / ' + last : '');
        } catch (e) {
            return url.length > 40 ? url.slice(0, 40) + '…' : url;
        }
    }

    // Fetches every currently-active playlist in parallel and merges their
    // channels. Each playlist is fetched/parsed independently — one bad URL
    // shows an error for that playlist without blanking out the others.
    // Used only for the initial bulk load at boot; interactive add/toggle/
    // remove use the targeted helpers below instead, so a single playlist
    // change doesn't have to wait on (or re-fetch) every other active one.
    // A hung fetch (no route to the host, rather than a fast connection
    // refusal) would otherwise never resolve or reject, leaving the loading
    // indicator stuck on screen forever with nothing left to clear it.
    function fetchWithTimeout(url) {
        return new Promise(function (resolve, reject) {
            var settled = false;
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                reject(new Error('Timed out'));
            }, FETCH_TIMEOUT_MS);
            fetch(url).then(function (res) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(res);
            }, function (err) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(err);
            });
        });
    }

    // Read from storage, so a playlist saved before fallbackUrl existed still
    // gets one: the built-in entry takes it from the current constant rather
    // than from whatever shape was persisted.
    function playlistFallbackUrl(pl) {
        if (pl.fallbackUrl) return pl.fallbackUrl;
        return pl.id === DEFAULT_PLAYLIST.id ? DEFAULT_PLAYLIST.fallbackUrl : null;
    }

    // iptv-org groups by genre ("General", "Undefined"), which scatters the
    // VTV/HTV channels across unrelated categories. Channels it tags as
    // Vietnamese (tvg-id "<Name>.vn@<feed>") are regrouped by broadcaster
    // instead, into the names CATEGORY_PRIORITY already pins to the front.
    // Everything else keeps its upstream group, so playlists that already
    // group by broadcaster are untouched.
    var BROADCASTER_GROUPS = [
        [/^VTV\s?\d/, 'VTV'],
        [/^HTVC\b/, 'HTVC'],
        [/^HTV/, 'HTV'],
        [/^SCTV/, 'SCTV'],
        // VTVcab rebranded its channels as "ON <name>".
        [/^ON\s/, 'VTVcab']
    ];
    // Province stations are named "<Province> TV [n]" ("Can Tho TV 2",
    // "HanoiTV1"); these national and brand channels share that shape.
    // ("Lao Cai TV" is a province; "Lao SV TV" and "Lao-Thai TV" are not.)
    var NOT_LOCAL_TV = /^(an ninh|tea|lao[\s-](sv|thai)|you|hi|tvb|box|music)/i;

    function broadcasterGroup(ch) {
        if (!/\.vn@/i.test(ch.tvgId)) return ch.group;
        var name = ch.name.replace(/\([^)]*\)|\[[^\]]*\]/g, '').trim();
        for (var i = 0; i < BROADCASTER_GROUPS.length; i++) {
            if (BROADCASTER_GROUPS[i][0].test(name)) return BROADCASTER_GROUPS[i][1];
        }
        if (/TV\s?\d*$/.test(name) && !NOT_LOCAL_TV.test(name)) return 'Địa phương';
        return ch.group;
    }

    function loadPlaylistText(pl, url) {
        return fetchWithTimeout(url)
            .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.text(); })
            .then(function (text) {
                var parsed = parseM3U(text);
                if (!parsed.length) throw new Error('No channels found');
                parsed.forEach(function (ch) {
                    ch.playlistId = pl.id;
                    ch.playlistName = pl.name;
                    ch.group = broadcasterGroup(ch);
                });
                return parsed;
            });
    }

    function fetchPlaylistChannels(pl) {
        return loadPlaylistText(pl, pl.url).catch(function (err) {
            var fallback = playlistFallbackUrl(pl);
            if (!fallback || fallback === pl.url) throw err;
            // Covers both a dead network and an upstream that answered with
            // something unparseable; either way the bundled copy still works.
            console.warn('Playlist "' + pl.name + '" failed (' + err.message + '); using ' + fallback);
            return loadPlaylistText(pl, fallback);
        });
    }

    function refreshActiveChannels(options) {
        options = options || {};
        var activePlaylists = state.playlists.filter(function (p) { return state.activePlaylistIds.indexOf(p.id) !== -1; });

        if (!activePlaylists.length) {
            state.channels = [];
            rebuildCategories();
            renderHero();
            renderFavoritesRow();
            showLoading(false);
            if (options.screen) switchToScreen(options.screen);
            return;
        }

        showLoading(true);
        Promise.all(activePlaylists.map(function (pl) {
            return fetchPlaylistChannels(pl)
                .then(function (channels) { return { channels: channels, error: null, name: pl.name }; })
                .catch(function (err) { return { channels: [], error: err, name: pl.name }; });
        })).then(function (results) {
            var allChannels = [];
            var failures = [];
            results.forEach(function (r) {
                if (r.error) failures.push(r.name + ': ' + r.error.message);
                else allChannels = allChannels.concat(r.channels);
            });
            state.channels = allChannels;
            relinkFavorites();
            rebuildCategories();
            renderHero();
            renderFavoritesRow();
            showLoading(false);
            if (failures.length) showToast('Could not load ' + failures.join('; '));
            if (options.screen) switchToScreen(options.screen);
        });
    }

    // Instantly drops a playlist's channels from the merged list — no
    // network round-trip needed since the remaining playlists' channels are
    // already loaded in memory.
    function removeChannelsForPlaylist(playlistId) {
        state.channels = state.channels.filter(function (ch) { return ch.playlistId !== playlistId; });
        rebuildCategories();
        renderHero();
        renderFavoritesRow();
    }

    // Fetches one playlist and merges its channels in, replacing any it
    // already contributed (e.g. re-activating it, or after editing its URL).
    function loadChannelsForPlaylist(pl) {
        showLoading(true);
        return fetchPlaylistChannels(pl)
            .then(function (channels) {
                state.channels = state.channels.filter(function (ch) { return ch.playlistId !== pl.id; }).concat(channels);
                rebuildCategories();
                renderHero();
                renderFavoritesRow();
                showLoading(false);
                return null;
            })
            .catch(function (err) {
                state.channels = state.channels.filter(function (ch) { return ch.playlistId !== pl.id; });
                rebuildCategories();
                renderHero();
                renderFavoritesRow();
                showLoading(false);
                return err;
            });
    }

    // ==========================================================================
    // Favorites — the saved list persists regardless of which playlists are
    // active (deactivating a playlist doesn't delete its favorites, only
    // deleting the playlist does), but what's actually *shown* is filtered
    // to favorites whose playlist is currently active, same as Categories.
    // ==========================================================================
    function loadFavorites() {
        try {
            var raw = localStorage.getItem(FAVORITES_KEY);
            state.favorites = raw ? JSON.parse(raw) : [];
        } catch (e) { state.favorites = []; }
    }

    function saveFavorites() {
        try { localStorage.setItem(FAVORITES_KEY, JSON.stringify(state.favorites)); } catch (e) { /* non-fatal */ }
    }

    // Favorites are keyed by stream URL, so when a playlist swaps a channel's
    // URL (or the built-in playlist itself changes) the saved entry points at
    // a dead link. Re-point it at the same-named channel from the same
    // playlist. Names differ across sources ("VTV1" vs "VTV1 HD (720p)"), so
    // they are compared without resolution and quality suffixes.
    function favoriteNameKey(name) {
        return (name || '').toLowerCase()
            .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
            .replace(/\b(f?hd|sd|uhd|4k)\b/g, ' ')
            .replace(/[^a-z0-9À-ỹ]+/g, '');
    }

    function relinkFavorites() {
        var urls = {};
        var byName = {};
        state.channels.forEach(function (ch) {
            urls[ch.url] = true;
            var key = ch.playlistId + '|' + favoriteNameKey(ch.name);
            if (!byName[key]) byName[key] = ch;
        });
        var changed = false;
        state.favorites.forEach(function (f) {
            if (urls[f.url]) return;
            var match = byName[f.playlistId + '|' + favoriteNameKey(f.name)];
            if (!match) return;
            f.url = match.url;
            f.logo = match.logo;
            f.group = match.group;
            changed = true;
        });
        if (changed) saveFavorites();
    }

    function visibleFavorites() {
        return state.favorites.filter(function (f) {
            return !f.playlistId || state.activePlaylistIds.indexOf(f.playlistId) !== -1;
        });
    }

    function isFavorited(ch) {
        return state.favorites.some(function (f) { return f.url === ch.url; });
    }

    function toggleFavorite(ch) {
        if (!ch) return;
        var idx = state.favorites.findIndex(function (f) { return f.url === ch.url; });
        if (idx === -1) {
            state.favorites.push({ name: ch.name, url: ch.url, logo: ch.logo, group: ch.group, tvgCountry: ch.tvgCountry, playlistId: ch.playlistId });
            showToast('Added to Favorites');
        } else {
            state.favorites.splice(idx, 1);
            showToast('Removed from Favorites');
        }
        saveFavorites();
        renderFavoritesRow();
        // Keep the Favorites screen in step when a channel is un-starred while
        // that screen is the one on display.
        if (document.getElementById('screen-favorites').classList.contains('active')) renderFavoritesScreen();
        updateFavoriteButton();
    }

    // ==========================================================================
    // Hero banner
    // ==========================================================================
    function renderHero() {
        var featured = visibleFavorites()[0] || (state.categories[0] && state.categories[0].channels[0]) || null;
        var bg = document.getElementById('heroBg');
        var title = document.getElementById('heroTitle');
        var subtitle = document.getElementById('heroSubtitle');

        if (!featured) {
            bg.style.backgroundImage = '';
            title.textContent = 'TVapp';
            subtitle.textContent = 'Add a playlist to get started';
            return;
        }

        bg.style.backgroundImage = featured.logo ? ('url(' + JSON.stringify(featured.logo) + ')') : '';
        title.textContent = featured.name;
        subtitle.textContent = featured.group || '';
    }

    // ==========================================================================
    // Rendering — Favorites row (Home screen)
    // ==========================================================================
    function renderFavoritesRow() {
        var row = document.getElementById('favoritesRow');
        row.innerHTML = '';

        var visible = visibleFavorites();
        if (!visible.length) {
            var hint = document.createElement('div');
            hint.className = 'empty-hint';
            hint.textContent = 'No favorites yet — press the Favorite button while watching a channel';
            row.appendChild(hint);
            return;
        }

        visible.forEach(function (ch) {
            row.appendChild(buildChannelTile(ch, function () { playChannel(ch, 'favorites'); }));
        });
    }

    Focus.zones.favoritesRow = {
        getMatrix: function () { return [Array.prototype.slice.call(document.querySelectorAll('#favoritesRow .channel-tile'))]; }
    };
    leftEdgeToRail('favoritesRow');

    // The heart in the rail opens this: the same favourites as the row on the
    // home screen, but as a full wrapping grid, since that row only shows as
    // many as fit on one line.
    function renderFavoritesScreen() {
        var grid = document.getElementById('favoritesGrid');
        grid.innerHTML = '';

        var visible = visibleFavorites();
        document.getElementById('favoritesEmpty').hidden = visible.length > 0;

        visible.forEach(function (ch) {
            grid.appendChild(buildChannelTile(ch, function () { playChannel(ch, 'favorites'); }));
        });
    }

    Focus.zones.favoritesGrid = {
        getMatrix: function () { return rowsByLayout(Array.prototype.slice.call(document.querySelectorAll('#favoritesGrid .channel-tile'))); }
    };
    leftEdgeToRail('favoritesGrid');

    // ==========================================================================
    // Rendering — Categories browse screen. A two-column alphabetical list:
    // more scannable than tiles for 100+ text entries with no imagery, and
    // the row-pair layout (two per row, filled in order) keeps vertical
    // scrolling to half of a single-column list.
    // ==========================================================================
    function renderCategoriesScreen() {
        var grid = document.getElementById('categoriesGrid');
        grid.innerHTML = '';

        if (!state.categories.length) {
            var hint = document.createElement('div');
            hint.className = 'empty-hint';
            hint.textContent = 'No channels yet — activate a playlist in Settings';
            grid.appendChild(hint);
            return;
        }

        var section = null;
        var lastPlaylistId = null;
        state.categories.forEach(function (cat, i) {
            if (cat.playlistId !== lastPlaylistId) {
                lastPlaylistId = cat.playlistId;
                var header = document.createElement('div');
                header.className = 'category-section-header';
                header.textContent = cat.playlistName || 'Playlist';
                grid.appendChild(header);

                section = document.createElement('div');
                section.className = 'category-section-grid';
                grid.appendChild(section);
            }

            var row = document.createElement('button');
            row.className = 'category-row-item';
            row.tabIndex = -1;

            var letter = document.createElement('span');
            letter.className = 'category-letter';
            letter.textContent = cat.name.charAt(0).toUpperCase();
            row.appendChild(letter);

            var label = document.createElement('span');
            label.className = 'category-label';
            label.textContent = cat.name;
            row.appendChild(label);

            var count = document.createElement('span');
            count.className = 'category-count';
            count.textContent = cat.channels.length;
            row.appendChild(count);

            row.addEventListener('click', function () { openCategoryChannels(i); });
            section.appendChild(row);
        });
    }

    Focus.zones.categoriesGrid = {
        getMatrix: function () { return rowsByLayout(Array.prototype.slice.call(document.querySelectorAll('#categoriesGrid .category-row-item'))); }
    };
    leftEdgeToRail('categoriesGrid');

    // ==========================================================================
    // Rendering — Channels within a selected category
    // ==========================================================================
    function openCategoryChannels(index) {
        state.activeCategoryIndex = index;
        renderCategoryChannelsScreen();
        showScreen('screen-category-channels');
        document.getElementById('navCategories').classList.add('active');
        Focus.setZone('categoryChannelsGrid', 0, 0);
    }

    function renderCategoryChannelsScreen() {
        var cat = state.categories[state.activeCategoryIndex];
        document.getElementById('categoryChannelsTitle').textContent = cat ? cat.name + ' Channels' : 'Channels';
        var grid = document.getElementById('categoryChannelsGrid');
        grid.innerHTML = '';
        if (!cat) return;
        cat.channels.forEach(function (ch) {
            grid.appendChild(buildChannelTile(ch, function () { playChannel(ch, 'category'); }));
        });
    }

    Focus.zones.categoryChannelsGrid = {
        getMatrix: function () { return rowsByLayout(Array.prototype.slice.call(document.querySelectorAll('#categoryChannelsGrid .channel-tile'))); }
    };
    leftEdgeToRail('categoryChannelsGrid');

    // ==========================================================================
    // Shared channel tile builder
    // ==========================================================================
    // What this app can actually play, decided from the playlist entry alone:
    //   'ok'          HLS, or DASH with no DRM — plays.
    //   'drm'         DASH carrying ClearKey keys. Plays only while those keys
    //                 still match the stream; live channels rotate them, and
    //                 when they have, the picture never starts. Worth a warning
    //                 badge but not worth blocking — some of them do work.
    //   'unsupported' FLV and anything else. There is no player for these here,
    //                 so they can never play and the tile is not clickable.
    function channelSupport(ch) {
        var url = (ch.url || '').split('?')[0].toLowerCase();
        var isDash = ch.manifestType === 'mpd' || /\.mpd$/.test(url);
        if (isDash) return (ch.licenseType === 'clearkey' && ch.licenseKey) ? 'drm' : 'ok';
        if (/\.flv$/.test(url)) return 'unsupported';
        if (ch.manifestType && ch.manifestType !== 'hls') return 'unsupported';
        return 'ok';
    }

    function buildChannelTile(ch, onClick) {
        var support = channelSupport(ch);

        var tile = document.createElement('button');
        tile.className = 'channel-tile' + (support === 'unsupported' ? ' tile-unsupported' : '');
        tile.tabIndex = -1;
        tile.__channel = ch;

        var thumb = document.createElement('div');
        thumb.className = 'tile-thumb';
        if (ch.logo) {
            applyThumbImage(thumb, ch.logo, ch.name);
        } else {
            thumb.appendChild(fallbackLetter(ch.name));
        }
        thumb.appendChild(liveBadge());
        if (support !== 'ok') {
            var warn = document.createElement('div');
            warn.className = 'support-badge' + (support === 'drm' ? ' support-drm' : '');
            warn.textContent = support === 'drm' ? 'DRM' : 'N/A';
            thumb.appendChild(warn);
        }
        if (isFavorited(ch)) {
            var star = document.createElement('div');
            star.className = 'fav-badge';
            star.textContent = '\u2605';
            thumb.appendChild(star);
        }

        var nameEl = document.createElement('div');
        nameEl.className = 'tile-name';
        nameEl.textContent = ch.name;

        tile.appendChild(thumb);
        tile.appendChild(nameEl);
        // Still focusable, so D-pad travel across the grid does not develop
        // holes — it just says why instead of opening a player that would sit
        // on a black screen for 12 seconds before the watchdog spoke up.
        tile.addEventListener('click', support === 'unsupported'
            ? function () { showToast('This channel\'s format is not supported'); }
            : onClick);
        return tile;
    }

    // Fit artwork into the fixed 16:9 thumbnail box so tiles read as one size.
    // One background-size cannot serve this playlist: measured across it the
    // ratios run 0.74 to 3.61. `contain` leaves the film stills in LIVE EVENTS
    // (1.50–1.78) floating with side bars, while plain `cover` would shave 37%
    // off the banner-shaped station logos and cut their wordmarks in half. So
    // crop when the loss is small — true for 89% of the playlist, and at most
    // 10% for LIVE EVENTS — and fit the whole image when cropping would eat a
    // quarter of it.
    var THUMB_BOX_RATIO = 16 / 9;
    var THUMB_MAX_CROP = 0.25;

    function applyThumbImage(thumb, url, name) {
        var probe = new Image();
        probe.onload = function () {
            var ratio = probe.naturalWidth / probe.naturalHeight;
            if (!ratio || !isFinite(ratio)) ratio = THUMB_BOX_RATIO;
            var loss = ratio > THUMB_BOX_RATIO
                ? 1 - THUMB_BOX_RATIO / ratio
                : 1 - ratio / THUMB_BOX_RATIO;
            thumb.style.backgroundSize = loss <= THUMB_MAX_CROP ? 'cover' : 'contain';
            // Set the image only once it has loaded, so the box never shows a
            // half-painted logo at the wrong background-size.
            thumb.style.backgroundImage = 'url(' + JSON.stringify(url) + ')';
        };
        probe.onerror = function () {
            // Dead logo URL — show the letter rather than an empty dark box.
            thumb.appendChild(fallbackLetter(name));
        };
        probe.src = url;
    }

    function liveBadge() {
        var el = document.createElement('div');
        el.className = 'live-badge';
        el.textContent = 'LIVE';
        return el;
    }

    function fallbackLetter(name) {
        var el = document.createElement('div');
        el.className = 'tile-fallback';
        el.textContent = (name || '?').charAt(0).toUpperCase();
        return el;
    }

    // ==========================================================================
    // Settings screen — playlist list with explicit Edit / Delete buttons
    // ==========================================================================
    function renderPlaylistList() {
        var list = document.getElementById('playlistList');
        list.innerHTML = '';

        state.playlists.forEach(function (pl) {
            var isActive = state.activePlaylistIds.indexOf(pl.id) !== -1;

            var wrapper = document.createElement('div');
            wrapper.className = 'playlist-row-wrapper';

            var main = document.createElement('button');
            main.className = 'playlist-row' + (isActive ? ' active' : '');
            main.tabIndex = -1;

            var checkbox = document.createElement('span');
            checkbox.className = 'playlist-checkbox' + (isActive ? ' checked' : '');
            checkbox.textContent = isActive ? '✓' : '';
            main.appendChild(checkbox);

            var textWrap = document.createElement('div');
            textWrap.className = 'playlist-row-text';

            var name = document.createElement('div');
            name.className = 'playlist-name';
            name.textContent = pl.name;

            var url = document.createElement('div');
            url.className = 'playlist-url';
            url.textContent = pl.url;

            textWrap.appendChild(name);
            textWrap.appendChild(url);
            main.appendChild(textWrap);
            main.addEventListener('click', function () { toggleActivePlaylist(pl); });

            var editBtn = document.createElement('button');
            editBtn.className = 'playlist-action-btn';
            editBtn.tabIndex = -1;
            editBtn.textContent = 'Edit';
            editBtn.addEventListener('click', function () { openAddPlaylistScreen(pl); });

            var deleteBtn = document.createElement('button');
            deleteBtn.className = 'playlist-action-btn delete';
            deleteBtn.tabIndex = -1;
            deleteBtn.textContent = 'Delete';
            deleteBtn.addEventListener('click', function () { removePlaylist(pl); });

            wrapper.appendChild(main);
            wrapper.appendChild(editBtn);
            wrapper.appendChild(deleteBtn);
            list.appendChild(wrapper);
        });

        var addRow = document.createElement('button');
        addRow.className = 'playlist-row add-row';
        addRow.tabIndex = -1;
        addRow.textContent = '+ Add New Playlist';
        addRow.addEventListener('click', function () { openAddPlaylistScreen(null); });
        list.appendChild(addRow);

        SUGGESTED_PLAYLISTS.forEach(function (entry) {
            if (state.playlists.some(function (p) { return p.url === entry.url; })) return;
            var row = document.createElement('button');
            row.className = 'playlist-row add-row';
            row.tabIndex = -1;
            row.textContent = '+ ' + entry.name;
            row.addEventListener('click', function () { addSuggestedPlaylist(entry); });
            list.appendChild(row);
        });
    }

    Focus.zones.playlistList = {
        getMatrix: function () {
            var wrappers = document.querySelectorAll('.playlist-row-wrapper');
            var rows = Array.prototype.map.call(wrappers, function (w) {
                return Array.prototype.slice.call(w.querySelectorAll('button'));
            });
            var otherRows = document.querySelectorAll('.playlist-row.add-row');
            Array.prototype.forEach.call(otherRows, function (btn) { rows.push([btn]); });
            return rows;
        }
    };
    leftEdgeToRail('playlistList');

    function toggleActivePlaylist(pl) {
        var idx = state.activePlaylistIds.indexOf(pl.id);
        if (idx === -1) {
            state.activePlaylistIds.push(pl.id);
            saveActivePlaylistIds();
            renderPlaylistList();
            Focus.setZone('playlistList', 0, 0);
            loadChannelsForPlaylist(pl).then(function (err) {
                if (err) showToast('Could not load "' + pl.name + '": ' + err.message);
            });
        } else {
            state.activePlaylistIds.splice(idx, 1);
            saveActivePlaylistIds();
            renderPlaylistList();
            Focus.setZone('playlistList', 0, 0);
            removeChannelsForPlaylist(pl.id);
        }
    }

    function addSuggestedPlaylist(entry) {
        var newPl = { id: 'pl_' + Date.now(), name: entry.name, url: entry.url };
        state.playlists.push(newPl);
        state.activePlaylistIds.push(newPl.id);
        savePlaylists();
        saveActivePlaylistIds();
        switchToScreen('screen-settings');
        showToast('Playlist added');
        loadChannelsForPlaylist(newPl).then(function (err) {
            if (err) showToast('Could not load "' + newPl.name + '": ' + err.message);
        });
    }

    function removePlaylist(pl) {
        if (state.playlists.length <= 1) { showToast('You need at least one playlist'); return; }
        showConfirm('Remove "' + pl.name + '"?', 'Delete', function () {
            state.playlists = state.playlists.filter(function (p) { return p.id !== pl.id; });
            state.activePlaylistIds = state.activePlaylistIds.filter(function (id) { return id !== pl.id; });
            savePlaylists();
            saveActivePlaylistIds();

            // Favorited channels sourced from the deleted playlist no longer exist.
            var hadFavorites = state.favorites.some(function (f) { return f.playlistId === pl.id; });
            if (hadFavorites) {
                state.favorites = state.favorites.filter(function (f) { return f.playlistId !== pl.id; });
                saveFavorites();
            }

            removeChannelsForPlaylist(pl.id);
            renderPlaylistList();
            Focus.setZone('playlistList', 0, 0);
            showToast('Playlist removed');
        });
    }

    // ==========================================================================
    // Add / Edit Playlist screen (on-screen keyboard)
    // ==========================================================================
    function openAddPlaylistScreen(playlist) {
        editingPlaylistId = playlist ? playlist.id : null;
        state.keyboardBuffer = playlist ? playlist.url : 'http://';
        document.getElementById('addPlaylistTitle').textContent = playlist ? 'Edit Playlist' : 'Add M3U Playlist';
        updateUrlDisplay();
        showScreen('screen-add');
        Focus.setZone('keyboard', 0, 0);
    }

    function updateUrlDisplay() {
        document.getElementById('urlText').textContent = state.keyboardBuffer;
    }

    function buildKeyboard() {
        var container = document.getElementById('keyboard');
        container.innerHTML = '';
        KEYBOARD_ROWS.forEach(function (row) {
            var rowEl = document.createElement('div');
            rowEl.className = 'keyboard-row';
            row.forEach(function (keyDef) {
                var isObj = typeof keyDef === 'object';
                var btn = document.createElement('button');
                btn.className = 'key' + (isObj && keyDef.wide ? ' ' + keyDef.wide : '');
                btn.textContent = isObj ? keyDef.label : keyDef;
                btn.tabIndex = -1;
                btn.addEventListener('click', function () {
                    if (!isObj) state.keyboardBuffer += keyDef;
                    else if (keyDef.action === 'space') state.keyboardBuffer += ' ';
                    else if (keyDef.action === 'backspace') state.keyboardBuffer = state.keyboardBuffer.slice(0, -1);
                    else if (keyDef.action === 'clear') state.keyboardBuffer = '';
                    else if (keyDef.action === 'done') { submitPlaylistUrl(); return; }
                    updateUrlDisplay();
                });
                rowEl.appendChild(btn);
            });
            container.appendChild(rowEl);
        });
    }

    function submitPlaylistUrl() {
        var url = state.keyboardBuffer.trim();
        if (!url || url === 'http://' || url === 'https://') { showToast('Enter a valid playlist URL first'); return; }

        if (editingPlaylistId) {
            var pl = state.playlists.find(function (p) { return p.id === editingPlaylistId; });
            if (!pl) return;
            pl.url = url;
            pl.name = deriveNameFromUrl(url);
            savePlaylists();
            switchToScreen('screen-settings');
            showToast('Playlist updated');
            if (state.activePlaylistIds.indexOf(pl.id) !== -1) {
                loadChannelsForPlaylist(pl).then(function (err) {
                    if (err) showToast('Could not load "' + pl.name + '": ' + err.message);
                });
            }
        } else {
            var newPl = { id: 'pl_' + Date.now(), name: deriveNameFromUrl(url), url: url };
            state.playlists.push(newPl);
            state.activePlaylistIds.push(newPl.id);
            savePlaylists();
            saveActivePlaylistIds();
            switchToScreen('screen-settings');
            showToast('Playlist added');
            loadChannelsForPlaylist(newPl).then(function (err) {
                if (err) showToast('Could not load "' + newPl.name + '": ' + err.message);
            });
        }
    }

    Focus.zones.keyboard = {
        getMatrix: function () {
            var rows = document.querySelectorAll('#keyboard .keyboard-row');
            return Array.prototype.map.call(rows, function (r) { return Array.prototype.slice.call(r.querySelectorAll('.key')); });
        },
        onEdge: function (dir) { if (dir === 'down') Focus.setZone('addActions', 0, 0); }
    };
    Focus.zones.addActions = {
        getMatrix: function () { return [Array.prototype.slice.call(document.querySelectorAll('.add-actions .btn'))]; },
        onEdge: function (dir) { if (dir === 'up') Focus.setZone('keyboard', KEYBOARD_ROWS.length - 1, 0); }
    };

    document.getElementById('loadPlaylistBtn').addEventListener('click', submitPlaylistUrl);
    document.getElementById('cancelAddBtn').addEventListener('click', function () {
        switchToScreen(editingPlaylistId ? 'screen-settings' : 'screen-grid');
    });

    // ==========================================================================
    // Player screen — fullscreen, favorite toggled via a real focusable button
    // (long-press proved unreliable on this remote/WebKit combination).
    // ==========================================================================
    function playChannel(ch, context) {
        state.nowPlaying = ch;
        state.zapContext = context;
        state.zapList = context === 'favorites' ? visibleFavorites() : (state.categories[state.activeCategoryIndex] || { channels: [] }).channels;
        showScreen('screen-player');
        startPlayback();
    }

    function zapChannel(delta) {
        var list = state.zapList;
        if (!list || !list.length) return;
        var idx = list.findIndex(function (c) { return c.url === state.nowPlaying.url; });
        if (idx === -1) idx = 0;
        idx = (idx + delta + list.length) % list.length;
        playChannel(list[idx], state.zapContext);
    }

    // ClearKey keys arrive from #KODIPROP as colon-separated hex
    // ("<kid>:<key>", comma-separated for more than one) — Kodi's format.
    // dash.js wants them base64url-encoded, the same encoding the EME ClearKey
    // JWK set uses.
    function hexToBase64Url(hex) {
        var bytes = '';
        for (var i = 0; i + 1 < hex.length; i += 2) {
            bytes += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
        }
        return btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    // { "<kid base64url>": "<key base64url>" } for dash.js, or null when the
    // channel carries no usable ClearKey pair.
    //
    // This playlist uses two different license_key encodings, so both are
    // handled: 55 channels give colon-separated hex ("<kid>:<key>"), and 10
    // give a ready-made EME ClearKey JWK set whose kid/k are already base64url
    // (and whose key order varies, so they are read by name, not position).
    function clearKeysFor(ch) {
        if (ch.licenseType !== 'clearkey' || !ch.licenseKey) return null;
        var raw = ch.licenseKey.trim();
        var keys = {};
        var found = false;

        if (raw.charAt(0) === '{') {
            var jwk;
            try { jwk = JSON.parse(raw); } catch (e) { return null; }
            (jwk && jwk.keys ? jwk.keys : []).forEach(function (k) {
                if (!k || !k.kid || !k.k) return;
                keys[k.kid] = k.k;
                found = true;
            });
            return found ? keys : null;
        }

        raw.split(',').forEach(function (pair) {
            var parts = pair.trim().split(':');
            if (parts.length !== 2) return;
            var kid = parts[0].trim(), key = parts[1].trim();
            if (!/^[0-9a-fA-F]+$/.test(kid) || !/^[0-9a-fA-F]+$/.test(key)) return;
            keys[hexToBase64Url(kid)] = hexToBase64Url(key);
            found = true;
        });
        return found ? keys : null;
    }

    // A channel that never advances past its first frame is the common failure
    // here and it is otherwise silent: segments keep downloading, the video
    // element reports a size, and the screen just stays black. That happens
    // whenever a DRM-protected stream's keys have rotated away from the ones
    // the playlist carries, and equally for an HLS URL whose server has gone
    // away. Watch the playhead instead of trusting player error events, which
    // for the DRM case only report a license-server error we deliberately
    // ignore (ClearKey is meant to make that request unnecessary).
    var STALL_TIMEOUT_MS = 12000;

    function armStallWatchdog() {
        clearStallWatchdog();
        var startedAt = videoPlayer.currentTime;
        state.stallTimeoutId = setTimeout(function () {
            state.stallTimeoutId = null;
            if (videoPlayer.currentTime <= startedAt || videoPlayer.readyState < 3) {
                showToast('This channel could not be played');
            }
        }, STALL_TIMEOUT_MS);
    }

    function clearStallWatchdog() {
        if (state.stallTimeoutId) { clearTimeout(state.stallTimeoutId); state.stallTimeoutId = null; }
    }

    function destroyPlayers() {
        clearStallWatchdog();
        state.durationBaseline = null;
        if (state.hls) { state.hls.destroy(); state.hls = null; }
        if (state.dash) {
            // reset() detaches the media element too, which matters because the
            // next channel may hand the same <video> to a different player.
            try { state.dash.reset(); } catch (e) { /* already torn down */ }
            state.dash = null;
        }
    }

    // Hand the URL straight to the TV's own player. Used for HLS on Tizen and
    // for any progressive file anywhere.
    function playNativeSource(url) {
        videoPlayer.src = url;
        videoPlayer.addEventListener('loadedmetadata', function () { playVideo(); }, { once: true });
        // The native player reports failure only through the element, so
        // without this a dead stream (or a .flv entry this playlist also
        // carries) would just sit on a black screen with no feedback.
        videoPlayer.addEventListener('error', function () {
            showToast('This channel could not be played');
        }, { once: true });
    }

    function startPlayback() {
        var ch = state.nowPlaying;
        if (!ch) return;

        destroyPlayers();
        videoPlayer.removeAttribute('src');
        videoPlayer.load();

        document.getElementById('nowPlayingName').textContent = ch.name;
        document.getElementById('nowPlayingGroup').textContent = ch.group || '';
        var logoEl = document.getElementById('nowPlayingLogo');
        logoEl.style.backgroundImage = ch.logo ? ('url(' + JSON.stringify(ch.logo) + ')') : '';
        updateFavoriteButton();

        // HLS always routes through hls.js, including on Tizen. The native
        // player was faster when the playlist used plain FPT URLs (short,
        // no redirect), but the current upstream has moved to proxies like
        // freem3u.xyz that redirect to tv360.vn with a long JWT token in the
        // path: measured on this TV, the native player sits at readyState 0
        // and 0x0 for those, while hls.js plays them at 1920x1080. hls.js
        // fetches and parses the manifest itself, so the token redirect never
        // reaches the native pipeline. The CPU cost of MSE is worth it to
        // keep channels playable.
        // The `typeof` guard matters on both paths — a bare `Hls` reference
        // throws if the script ever fails to load, killing playback before the
        // native fallback below can run.
        var nativeHls = !!videoPlayer.canPlayType('application/vnd.apple.mpegurl');
        var preferNative = false;

        // DASH has to go through dash.js even on Tizen: the TV reports "maybe"
        // from canPlayType('application/dash+xml'), but handing an .mpd straight
        // to <video> fails with MEDIA_ERR_DECODE. dash.js drives MSE instead
        // (fMP4 is supported there, unlike mpegts) and can apply the ClearKey
        // keys this playlist ships inline via #KODIPROP.
        var isDash = ch.manifestType === 'mpd' || /\.mpd($|\?)/i.test(ch.url);

        if (isDash) {
            if (typeof dashjs === 'undefined') { showToast('DASH playback is unavailable'); showOverlay(); return; }
            state.dash = dashjs.MediaPlayer().create();
            // Streams here routinely advertise PlayReady/Widevine as well, and
            // dash.js tries those first (they come before ClearKey in its key
            // system order). With no license server we can reach, that request
            // 403s; leaving the default 3 retries only delays the failure by
            // several seconds, so fail the license leg immediately and let the
            // stall watchdog below report it.
            state.dash.updateSettings({
                streaming: { retryAttempts: { license: 0 }, retryIntervals: { license: 0 } }
            });
            var clearKeys = clearKeysFor(ch);
            if (clearKeys) state.dash.setProtectionData({ 'org.w3.clearkey': { clearkeys: clearKeys } });
            state.dash.on('error', function (e) {
                var err = (e && e.error) || {};
                // Streams that declare PlayReady/Widevine alongside ClearKey make
                // dash.js try the license server too, which 403s with no license
                // URL to call. Playback still runs off the ClearKey path, so only
                // a non-DRM error means the channel is actually dead.
                if (err.code === 114 && clearKeys) { console.warn('DASH DRM side-channel error (ignored):', err.message); return; }
                console.error('dash.js error:', err);
                showToast('This channel could not be played');
            });
            state.dash.initialize(videoPlayer, ch.url, true);
            armStallWatchdog();
            showOverlay();
            return;
        }

        // A plain media file has to bypass hls.js entirely — it is not an HLS
        // manifest, so loadSource would hand MSE something it cannot parse and
        // leave a blob: src that never loads. Routing therefore follows the
        // media type first and the platform second: off-device preferNative is
        // false, and without this check the Internet Archive source's MP4s went
        // to hls.js and sat at readyState 0.
        var isProgressive = /\.(mp4|m4v|mov|webm|ogv|ogg|mp3|m4a)($|\?)/i.test(ch.url);

        if (isProgressive || preferNative) {
            playNativeSource(ch.url);
        } else if (typeof Hls !== 'undefined' && Hls.isSupported()) {
            state.hls = new Hls();
            state.hls.loadSource(ch.url);
            state.hls.attachMedia(videoPlayer);
            state.hls.on(Hls.Events.MANIFEST_PARSED, function () { playVideo(); });
            state.hls.on(Hls.Events.ERROR, function (event, data) {
                console.error('HLS.js error:', data);
                if (!data.fatal) return;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR) state.hls.startLoad();
                else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) state.hls.recoverMediaError();
                else showToast('This channel could not be played');
            });
        } else if (nativeHls) {
            playNativeSource(ch.url);
        } else {
            showToast('HLS is not supported on this device');
            showOverlay();
            return;
        }

        armStallWatchdog();
        showOverlay();
    }

    function updateFavoriteButton() {
        var btn = document.getElementById('favoriteBtn');
        var icon = document.getElementById('favoriteIcon');
        if (!state.nowPlaying) return;
        var fav = isFavorited(state.nowPlaying);
        icon.textContent = fav ? '\u2605' : '\u2606';
        btn.classList.toggle('active', fav);
    }

    document.getElementById('favoriteBtn').addEventListener('click', function () {
        toggleFavorite(state.nowPlaying);
    });

    // An empty matrix on purpose: Focus.apply() clears the highlight and bails,
    // which is the "watching, nothing selected" state the player starts in and
    // what lets Left/Right mean seek rather than button-to-button movement.
    Focus.zones.playerIdle = {
        getMatrix: function () { return []; }
    };

    Focus.zones.playerControls = {
        getMatrix: function () {
            return [[document.getElementById('playPauseBtn'), document.getElementById('favoriteBtn')]];
        }
    };

    Focus.zones.playerStrip = {
        getMatrix: function () { return [Array.prototype.slice.call(document.querySelectorAll('#stripRow .channel-tile'))]; }
    };

    // ==========================================================================
    // Player channel strip — the rest of the current channel's category,
    // reachable with Down without leaving playback.
    // ==========================================================================
    function isStripOpen() {
        return !document.getElementById('channelStrip').hidden;
    }

    function openChannelStrip() {
        var list = state.zapList || [];
        if (!list.length) { showToast('No other channels in this category'); return; }

        var row = document.getElementById('stripRow');
        row.innerHTML = '';
        document.getElementById('stripTitle').textContent =
            state.zapContext === 'favorites' ? 'Favorites' : ((state.nowPlaying && state.nowPlaying.group) || 'Channels');

        var currentIdx = 0;
        list.forEach(function (ch, i) {
            var tile = buildChannelTile(ch, function () {
                closeChannelStrip();
                playChannel(ch, state.zapContext);
            });
            if (state.nowPlaying && ch.url === state.nowPlaying.url) {
                tile.classList.add('now-playing-tile');
                currentIdx = i;
            }
            row.appendChild(tile);
        });

        document.getElementById('channelStrip').hidden = false;
        // Open on the channel already playing, so Left/Right steps to its
        // neighbours rather than starting from the far end of a long category.
        Focus.setZone('playerStrip', 0, currentIdx);
    }

    function closeChannelStrip() {
        document.getElementById('channelStrip').hidden = true;
        document.getElementById('stripRow').innerHTML = '';
        if (document.getElementById('screen-player').classList.contains('active')) {
            Focus.setZone('playerIdle', 0, 0);
        }
    }

    // ==========================================================================
    // Player transport — play/pause, seek, position readout
    //
    // Two very different kinds of stream come through the same <video>:
    //   VOD   — the "LIVE EVENTS" group is 59 films. duration is the whole
    //           film and seekable starts at 0, so scrubbing works normally.
    //   Live  — the broadcast channels expose a ~30s sliding DVR window
    //           (measured: seekable [[7.7, 38.4]] on VTV1). Seeking is possible
    //           but only inside that window, and the window keeps moving: a
    //           seek to its very start is outside it a few seconds later and
    //           the picture stalls. Hence SEEK_EDGE_MARGIN_SEC.
    // The discriminator is seekable.start: live windows have slid past 0,
    // VOD always begins there.
    // ==========================================================================
    var SEEK_STEP_SEC = 10;
    // Keep this far clear of seekable.start on a live stream. The window slides
    // forward about a second per second, and a seek takes a few seconds to
    // settle, so a small margin is not enough: a 3s margin measured on the TV
    // put the playhead at 18.4s against a window that had already moved to
    // start at 19.2s — behind the window, which stalls. 8s survives the slide
    // and still leaves ~20s of usable rewind in a 30s window.
    var SEEK_EDGE_MARGIN_SEC = 8;
    var LIVE_EDGE_SEC = 5;

    function seekRange() {
        var sk = videoPlayer.seekable;
        if (!sk || !sk.length) return null;
        return { start: sk.start(0), end: sk.end(sk.length - 1) };
    }

    // Live vs VOD cannot be read off seekable alone, because the answer depends
    // on which player is driving: the TV's native player exposes a live stream
    // as an absolute sliding window (seekable [[7.7, 38.4]] — start has moved
    // off zero), while hls.js numbers its MSE timeline from zero and simply
    // grows it, so a live channel there looks exactly like a film. Duration
    // growth settles it in either case: a live duration keeps climbing, a VOD
    // one is announced once and never changes.
    function isVodStream() {
        var r = seekRange();
        if (!r) return false;
        if (r.start > 1) return false;
        if (!isFinite(videoPlayer.duration)) return false;
        if (state.durationBaseline !== null && videoPlayer.duration - state.durationBaseline > 2) return false;
        return true;
    }

    videoPlayer.addEventListener('durationchange', function () {
        if (state.durationBaseline === null && isFinite(videoPlayer.duration) && videoPlayer.duration > 0) {
            state.durationBaseline = videoPlayer.duration;
        }
    });

    function formatTime(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;
        var s = Math.floor(sec % 60), m = Math.floor(sec / 60) % 60, h = Math.floor(sec / 3600);
        var mm = (h && m < 10 ? '0' : '') + m;
        return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' : '') + s;
    }

    function seekBy(delta) {
        var r = seekRange();
        if (!r) { showToast('This channel cannot be seeked'); return; }

        var lo = isVodStream() ? 0 : r.start + SEEK_EDGE_MARGIN_SEC;
        var hi = Math.max(lo, r.end - 1);
        if (hi - lo < 1) { showToast('This channel cannot be seeked'); return; }

        var target = Math.min(hi, Math.max(lo, videoPlayer.currentTime + delta));
        videoPlayer.currentTime = target;
        updatePlayerProgress();
        showOverlay();
    }

    function updatePlayerProgress() {
        var fill = document.getElementById('dvrFill');
        var label = document.getElementById('dvrLabel');
        var r = seekRange();
        if (!r || r.end - r.start < 1) {
            fill.style.width = '100%';
            label.textContent = 'LIVE';
            return;
        }

        var pos = Math.min(r.end, Math.max(r.start, videoPlayer.currentTime));
        fill.style.width = ((pos - r.start) / (r.end - r.start) * 100).toFixed(1) + '%';

        if (isVodStream()) {
            label.textContent = formatTime(pos) + ' / ' + formatTime(r.end);
        } else {
            var behind = Math.round(r.end - pos);
            label.textContent = behind <= LIVE_EDGE_SEC ? 'LIVE' : '-' + behind + 's LIVE';
        }
    }

    // play() returns a promise that rejects routinely — AbortError whenever a
    // channel change interrupts a pending play, NotSupportedError when the
    // source turns out to be unplayable. Unhandled, each one surfaces as an
    // "Uncaught (in promise)" in the TV log and buries real errors.
    function playVideo() {
        var pending = videoPlayer.play();
        if (pending && pending.catch) {
            pending.catch(function (e) {
                if (e && e.name === 'AbortError') return;
                console.warn('play() rejected:', e && e.name, e && e.message);
            });
        }
    }

    function setPlayPauseIcon() {
        // Shows the action the button performs, not the current state.
        document.getElementById('playPauseIcon').innerHTML = videoPlayer.paused ? '&#9654;' : '&#10074;&#10074;';
    }

    videoPlayer.addEventListener('timeupdate', updatePlayerProgress);
    videoPlayer.addEventListener('play', setPlayPauseIcon);
    videoPlayer.addEventListener('pause', setPlayPauseIcon);

    // Last-resort recovery for the sliding window. Even with the margin above,
    // a slow seek or a long buffering pause can leave the playhead behind
    // seekable.start, and from there the stream never recovers on its own — it
    // just sits there. Snapping forward costs the viewer the rewind they asked
    // for, which is still better than a frozen picture.
    videoPlayer.addEventListener('waiting', function () {
        var r = seekRange();
        if (!r || isVodStream()) return;
        if (videoPlayer.currentTime < r.start) {
            videoPlayer.currentTime = Math.min(r.end - 1, r.start + SEEK_EDGE_MARGIN_SEC);
        }
    });

    function showOverlay() {
        var overlay = document.getElementById('playerOverlay');
        overlay.classList.add('visible');
        setPlayPauseIcon();
        updatePlayerProgress();
        // Focus nothing by default, so Left/Right reach seekBy instead of
        // walking between the overlay's buttons. Up moves into the controls.
        if (!isStripOpen() && Focus.currentZone !== 'playerControls') Focus.setZone('playerIdle', 0, 0);
        if (state.overlayTimeoutId) clearTimeout(state.overlayTimeoutId);
        state.overlayTimeoutId = setTimeout(function () {
            overlay.classList.remove('visible');
            if (Focus.currentZone === 'playerControls') Focus.setZone('playerIdle', 0, 0);
        }, OVERLAY_HIDE_MS);
    }

    function togglePlayPause() {
        if (videoPlayer.paused) {
            // A live stream paused for longer than its DVR window leaves the
            // playhead behind seekable.start, where resuming just stalls — jump
            // back to the live edge instead.
            var r = seekRange();
            if (r && !isVodStream() && videoPlayer.currentTime < r.start) {
                videoPlayer.currentTime = Math.max(r.start + SEEK_EDGE_MARGIN_SEC, r.end - LIVE_EDGE_SEC);
            }
            playVideo();
        } else {
            videoPlayer.pause();
        }
        setPlayPauseIcon();
        showOverlay();
    }

    document.getElementById('playPauseBtn').addEventListener('click', togglePlayPause);

    function exitPlayerToGrid() {
        closeChannelStrip();
        destroyPlayers();
        videoPlayer.removeAttribute('src');
        videoPlayer.load();
        switchToScreen('screen-grid');
    }

    // ==========================================================================
    // Back handling
    // ==========================================================================
    function handleBack() {
        if (!document.getElementById('confirmModal').hidden) { hideConfirm(); return; }
        if (document.getElementById('screen-player').classList.contains('active')) { exitPlayerToGrid(); return; }
        if (document.getElementById('screen-category-channels').classList.contains('active')) { switchToScreen('screen-categories'); return; }
        if (document.getElementById('screen-add').classList.contains('active')) {
            switchToScreen(editingPlaylistId ? 'screen-settings' : 'screen-grid');
            return;
        }
        if (document.getElementById('screen-settings').classList.contains('active')) { switchToScreen('screen-grid'); return; }
        if (document.getElementById('screen-favorites').classList.contains('active')) { switchToScreen('screen-grid'); return; }
        if (document.getElementById('screen-donate').classList.contains('active')) { switchToScreen('screen-grid'); return; }
        if (document.getElementById('screen-categories').classList.contains('active')) { switchToScreen('screen-grid'); return; }
        showConfirm('Are you sure you want to exit the app?', 'Exit', function () {
            tizen.application.getCurrentApplication().exit();
        });
    }

    // ==========================================================================
    // Global remote-control key handling — keyCode only. Samsung's own docs
    // and every real Tizen sample use keyCode; this platform's WebKit does not
    // reliably populate the modern event.key/event.repeat properties.
    // ==========================================================================
    var KEYCODE = {
        LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009,
        CH_UP: 427, CH_DOWN: 428, MEDIA_PLAY_PAUSE: 10252
    };

    document.addEventListener('keydown', function (event) {
        var onPlayer = document.getElementById('screen-player').classList.contains('active');

        if (onPlayer) {
            var overlay = document.getElementById('playerOverlay');
            if (overlay.classList.contains('visible') && state.overlayTimeoutId) {
                clearTimeout(state.overlayTimeoutId);
                state.overlayTimeoutId = setTimeout(function () { overlay.classList.remove('visible'); }, OVERLAY_HIDE_MS);
            }
        }

        // The player screen reassigns the D-pad: there is only ever one
        // focusable control there, so plain Focus.move would waste Left/Right
        // on nothing. Instead Left/Right seek while nothing is selected, Up
        // reaches the transport buttons, and Down opens the category strip.
        if (onPlayer) {
            var zone = Focus.currentZone;
            switch (event.keyCode) {
                case KEYCODE.UP:
                    if (isStripOpen()) { closeChannelStrip(); showOverlay(); return; }
                    showOverlay();
                    Focus.setZone('playerControls', 0, 0);
                    return;
                case KEYCODE.DOWN:
                    if (isStripOpen()) return;
                    if (zone === 'playerControls') { Focus.setZone('playerIdle', 0, 0); return; }
                    openChannelStrip();
                    return;
                case KEYCODE.LEFT:
                    if (zone === 'playerControls' || zone === 'playerStrip') { Focus.move('left'); return; }
                    seekBy(-SEEK_STEP_SEC);
                    return;
                case KEYCODE.RIGHT:
                    if (zone === 'playerControls' || zone === 'playerStrip') { Focus.move('right'); return; }
                    seekBy(SEEK_STEP_SEC);
                    return;
                case KEYCODE.ENTER:
                    if (zone === 'playerControls' || zone === 'playerStrip') { Focus.select(); return; }
                    togglePlayPause();
                    return;
                case KEYCODE.BACK:
                    if (isStripOpen()) { closeChannelStrip(); return; }
                    handleBack();
                    return;
                case KEYCODE.CH_UP: zapChannel(1); return;
                case KEYCODE.CH_DOWN: zapChannel(-1); return;
                case KEYCODE.MEDIA_PLAY_PAUSE: togglePlayPause(); return;
                default: return;
            }
        }

        switch (event.keyCode) {
            case KEYCODE.UP: Focus.move('up'); break;
            case KEYCODE.DOWN: Focus.move('down'); break;
            case KEYCODE.LEFT: Focus.move('left'); break;
            case KEYCODE.RIGHT: Focus.move('right'); break;
            case KEYCODE.ENTER: Focus.select(); break;
            case KEYCODE.BACK: handleBack(); break;
            // Channel Up/Down and Play/Pause only mean anything on the player,
            // which returns above before reaching this switch.
        }
    });

    // ==========================================================================
    // Boot
    // ==========================================================================
    buildKeyboard();
    loadFavorites();
    loadPlaylistsFromStorage();

    refreshActiveChannels({ screen: 'screen-grid' });

    Focus.setZone('iconRail', 0, 0);
});
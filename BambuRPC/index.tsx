// BambuRPC: Discord Rich Presence for a Bambu Lab printer, via Home Assistant.
// Vencord userplugin. See README.md for setup.

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import definePlugin, { OptionType } from "@utils/types";
import { findStore } from "@webpack";
import { Alerts, FluxDispatcher, showToast } from "@webpack/common";

const logger = new Logger("BambuRPC");

const settings = definePluginSettings({
    haUrl: {
        type: OptionType.STRING,
        description: "Home Assistant WebSocket URL",
        default: "wss://homeassistant.local:8123/api/websocket",
    },
    haToken: {
        type: OptionType.STRING,
        description: "Home Assistant long-lived access token (read-only)",
        default: "",
    },
    appId: {
        type: OptionType.STRING,
        description: "Discord application ID (discord.com/developers/applications)",
        default: "",
    },
    largeImage: {
        type: OptionType.STRING,
        description: "Large image asset ID (optional)",
        default: "",
    },
    smallImage: {
        type: OptionType.STRING,
        description: "Small image asset ID (optional)",
        default: "",
    },
    printerName: {
        type: OptionType.STRING,
        description: "Printer name shown in Discord",
        default: "My Printer",
    },
    printerPrefix: {
        type: OptionType.STRING,
        description: "Entity prefix for the printer (the part before _print_status), e.g. my_printer",
        default: "",
    },
    amsPrefixes: {
        type: OptionType.STRING,
        description: "Comma-separated entity prefixes for AMS units, e.g. my_ams_2_pro,my_ams_ht. Empty for no AMS.",
        default: "",
    },
    notifyOnFinish: {
        type: OptionType.BOOLEAN,
        description: "Show a Discord notification when a print finishes or fails",
        default: true,
    },
    pauseForSpotify: {
        type: OptionType.BOOLEAN,
        description: "Hide the printer status while Spotify is playing, so Spotify shows above it (Discord ranks Listening lowest, so it can never outrank the printer status)",
        default: true,
    },
});

const FINISH_TO_IDLE_MS = 10 * 60 * 1000;
const IDLE_ROTATE_MS = 30_000;

type States = Record<string, string | undefined>;

type AmsUnit = {
    label: string;
    drying: string | undefined;
    temp: string | undefined;
    humidity: string | undefined;
    remain: string | undefined;
    trays: (string | undefined)[];
};

type Card = { details: string; state: string; word: string; timestamps?: Record<string, number> };

// Entity IDs for the printer, built from the configured prefix.
function printerEntities(prefix: string): Record<string, string> {
    const s = (name: string) => `sensor.${prefix}_${name}`;
    const b = (name: string) => `binary_sensor.${prefix}_${name}`;
    return {
        status: s("print_status"),
        progress: s("print_progress"),
        task: s("task_name"),
        layer: s("current_layer"),
        total: s("total_layer_count"),
        remain: s("remaining_time"),
        end: s("end_time"),
        start: s("start_time"),
        online: b("online"),
        printError: b("print_error"),
        hmsError: b("hms_errors"),
        activeFilament: s("active_tray"),
        chamberTemp: s("chamber_temperature"),
        nozzleTemp: s("nozzle_temperature"),
        bedTemp: s("bed_temperature"),
        totalUsage: s("total_usage"),
        printWeight: s("print_weight"),
        printLength: s("print_length"),
    };
}

// One AMS unit's entity IDs, built from its prefix.
function amsEntities(prefix: string) {
    const s = (name: string) => `sensor.${prefix}_${name}`;
    const b = (name: string) => `binary_sensor.${prefix}_${name}`;
    return {
        label: amsLabel(prefix),
        drying: b("drying"),
        temp: s("temperature"),
        humidity: s("humidity"),
        remain: s("remaining_drying_time"),
        trays: [s("tray_1"), s("tray_2"), s("tray_3"), s("tray_4")],
    };
}

// "my_ams_2_pro" -> "AMS 2 Pro", "my_ams_ht" -> "AMS HT"
function amsLabel(prefix: string): string {
    const idx = prefix.lastIndexOf("ams_");
    const tail = idx >= 0 ? prefix.slice(idx + 4) : prefix;
    if (tail.toLowerCase() === "ams") return "AMS";
    const words = tail.split("_").filter(Boolean).map(w =>
        w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1));
    return words.length ? `AMS ${words.join(" ")}` : "AMS";
}

function fmtRemaining(minutes: number | undefined): string | null {
    if (minutes === undefined || isNaN(minutes) || minutes <= 0) return null;
    const h = Math.floor(minutes / 60), mm = Math.floor(minutes % 60);
    return h > 0 ? `${h}h ${mm}m left` : `${mm}m left`;
}

function fmtDuration(minutes: number | undefined): string | null {
    if (minutes === undefined || isNaN(minutes) || minutes <= 0) return null;
    const h = Math.floor(minutes / 60), mm = Math.round(minutes % 60);
    return h > 0 ? `${h}h ${mm}m` : `${mm}m`;
}

function shortFilament(s: string | undefined): string | null {
    if (!s || s === "unknown" || s === "unavailable" || s.toLowerCase() === "empty") return null;
    return s.replace(/^Bambu\s+/i, "").trim();
}

function cleanTask(s: string | undefined): string {
    return (s ?? "").trim().replace(/\.stl$/i, "").trim().slice(0, 100);
}

function isoToMs(s: string | undefined): number | undefined {
    if (!s || s === "unknown" || s === "unavailable") return undefined;
    const t = Date.parse(s);
    return isNaN(t) ? undefined : t;
}

// One idle card, picked by rotation index. Only cards with live data are
// offered; "Idle" is always last so there is always one.
function idleCard(s: States, ams: AmsUnit[], index: number): Card {
    const cards: Card[] = [];
    const num = (v: string | undefined) => { const n = parseFloat(v ?? ""); return isNaN(n) ? undefined : n; };

    // Drying. Carries a countdown (end = now + remaining time, rounded to
    // the minute so the end stays stable and dispatch dedupe keeps working).
    for (const unit of ams) {
        if (unit.drying !== "on") continue;
        const bits = [unit.label];
        const t = num(unit.temp); if (t !== undefined) bits.push(`${t}°C`);
        const r = num(unit.remain);
        let timestamps: Record<string, number> | undefined;
        if (r !== undefined && r > 0) {
            const d = fmtDuration(r * 60); if (d) bits.push(`${d} left`);
            timestamps = { end: Math.round((Date.now() + r * 3600000) / 60000) * 60000 };
        }
        cards.push({ details: "Drying filament", state: bits.join(" · "), word: "Drying", timestamps });
    }
    // Cooling down after a print.
    const nozzle = num(s.nozzleTemp), bed = num(s.bedTemp), chamber = num(s.chamberTemp);
    if ((nozzle !== undefined && nozzle > 40) || (bed !== undefined && bed > 40) || (chamber !== undefined && chamber > 30)) {
        const bits: string[] = [];
        if (nozzle !== undefined) bits.push(`Nozzle ${nozzle}°C`);
        if (bed !== undefined) bits.push(`Bed ${bed}°C`);
        if (chamber !== undefined) bits.push(`Chamber ${chamber}°C`);
        cards.push({ details: "Cooling down", state: bits.join(" · "), word: "Cooling down" });
    }
    // Last print recap.
    const task = (s.task ?? "").replace(/\.stl$/i, "").trim();
    if (task) {
        const bits: string[] = [];
        const start = isoToMs(s.start), end = isoToMs(s.end);
        if (start && end) { const d = fmtDuration((end - start) / 60000); if (d) bits.push(d); }
        const w = num(s.printWeight); if (w !== undefined && w > 0) bits.push(`${w}g`);
        const l = num(s.printLength); if (l !== undefined && l > 0) bits.push(`${l}m`);
        cards.push({ details: `Last print: ${task.slice(0, 100)}`, state: bits.join(" · ") || "Done", word: "Last print" });
    }
    // What's loaded (duplicates collapsed: "PLA Basic ×3").
    const trays = ams.flatMap(u => u.trays).map(shortFilament).filter((x): x is string => x !== null);
    if (trays.length) {
        const counts = new Map<string, number>();
        for (const t of trays) counts.set(t, (counts.get(t) ?? 0) + 1);
        const text = [...counts.entries()].map(([name, n]) => n > 1 ? `${name} ×${n}` : name).join(" · ");
        cards.push({ details: "Filament loaded", state: text, word: "Filament" });
    }
    // Humidity for each AMS unit that isn't drying.
    for (const unit of ams) {
        if (unit.drying === "on") continue;
        const h = num(unit.humidity);
        if (h !== undefined) cards.push({ details: `${unit.label} humidity`, state: `${h}%`, word: "Humidity" });
    }
    // Lifetime stat.
    const usage = num(s.totalUsage);
    if (usage !== undefined) cards.push({ details: "Total print time", state: `${usage}h`, word: "Total" });
    // Always available.
    cards.push({ details: "Idle", state: "Ready to print", word: "Idle" });
    return cards[index % cards.length];
}

// The toast to show when a print ends, or null. Only fires on a transition
// out of a live print state, so starting the plugin on an already finished
// print stays quiet.
function finishToast(prevStatus: string | undefined, status: string, task: string): { text: string; variant: "success" | "critical" } | null {
    if (prevStatus === undefined) return null;
    if (!["running", "prepare", "slicing", "pause"].includes(prevStatus)) return null;
    const label = task ? `: ${task}` : "";
    if (status === "finish") return { text: `Print finished${label}`, variant: "success" };
    if (status === "failed" || status === "error") return { text: `Print failed${label}`, variant: "critical" };
    return null;
}

function buildActivity(s: States, ams: AmsUnit[], idleIndex: number, finishAt: number | undefined, rotateAt: number): Record<string, unknown> | "clear" | null {
    if (s.online === undefined && s.status === undefined) return null; // no data yet
    if (s.online === "off") return "clear";

    const status = (s.status ?? "unknown").toLowerCase();
    const task = cleanTask(s.task) || "Unknown print";
    const progress = s.progress ?? "0";
    const start = isoToMs(s.start);
    const end = isoToMs(s.end);
    // Prefer end_time over the remaining_time sensor; the sensor lags it.
    const endMins = end !== undefined ? (end - Date.now()) / 60000 : parseFloat(s.remain ?? "");
    const remain = fmtRemaining(endMins);

    let card: Card;
    if (s.printError === "on" || s.hmsError === "on") {
        // Active HMS or print error beats every other card.
        const errTask = cleanTask(s.task);
        card = { details: "Printer error", state: errTask || "Check the printer", word: "Printer error" };
    } else if (status === "running" || status === "prepare" || status === "slicing") {
        // Watching shows Discord's own progress bar from start+end, so the
        // state line is just the numbers.
        const bits = [`${progress}%`];
        if (s.layer && s.total && s.layer !== "unknown" && s.total !== "unknown")
            bits.push(`Layer ${s.layer}/${s.total}`);
        const filament = shortFilament(s.activeFilament);
        if (filament) bits.push(filament);
        if (remain) bits.push(remain);
        const ts: Record<string, number> = {};
        if (start) ts.start = start;
        if (end) ts.end = end;
        card = { details: `Printing "${task}"`, state: bits.join(" · "), word: "Printing", timestamps: Object.keys(ts).length ? ts : undefined };
    } else if (status === "pause") {
        const bits = [`${progress}%`, `Layer ${s.layer ?? "?"}/${s.total ?? "?"}`];
        const filament = shortFilament(s.activeFilament);
        if (filament) bits.push(filament);
        card = { details: `Paused — ${task}`, state: bits.join(" · "), word: "Paused" };
        if (start) card.timestamps = { start };
    } else if (status === "finish") {
        // 10 min after the print ends, stop bragging and join the idle rotation.
        const pastIdle = finishAt !== undefined && Date.now() - finishAt > FINISH_TO_IDLE_MS;
        card = pastIdle
            ? idleCard(s, ams, idleIndex)
            : { details: "Print finished", state: task, word: "Print finished" };
        // Rotation cards count down to the next swap; the fixed
        // "Print finished" card has no rotation, so it gets none.
        if (pastIdle && !card.timestamps) card.timestamps = { end: rotateAt };
    } else if (status === "failed" || status === "error") {
        card = { details: "Print failed", state: task, word: "Print failed" };
    } else if (status === "idle") {
        card = idleCard(s, ams, idleIndex);
        // Untimed rotation cards count down to the next 30s swap.
        // Drying cards keep their own countdown.
        if (!card.timestamps) card.timestamps = { end: rotateAt };
    } else {
        card = { details: `${settings.store.printerName}: ${status}`, state: task, word: status };
    }

    const base: Record<string, unknown> = {
        application_id: settings.store.appId,
        name: settings.store.printerName,
        type: 3, // Watching
        details: card.details,
        state: card.state,
    };
    if (card.timestamps) base.timestamps = card.timestamps;
    else base.timestamps = null;
    const assets: Record<string, unknown> = {};
    if (settings.store.largeImage) {
        assets.large_image = settings.store.largeImage;
        assets.large_text = settings.store.printerName;
    }
    if (settings.store.smallImage) {
        assets.small_image = settings.store.smallImage;
        assets.small_text = card.word;
    }
    if (Object.keys(assets).length) base.assets = assets;
    return base;
}

// Discord ranks the Listening activity type lowest, so Spotify can never
// sort above the printer's Watching status. The only way Spotify shows on
// top is to not send the printer activity at all while it's playing.
// SpotifyStore.getActivity() is null when nothing is playing.
let spotifyStore: any = null;
function isSpotifyPlaying(): boolean {
    try {
        spotifyStore ??= findStore("SpotifyStore");
        if (!spotifyStore?.getActivity) return false;
        if (!spotifyStore.getActivity()) return false;
        return spotifyStore.shouldShowActivity ? !!spotifyStore.shouldShowActivity() : true;
    } catch {
        return false;
    }
}

export default definePlugin({
    name: "BambuRPC",
    description: "Discord Rich Presence for a Bambu Lab printer, pulled live from Home Assistant.",
    authors: [{ name: "kmoeta", id: 0n }],
    settings,

    ws: null as WebSocket | null,
    msgId: 1,
    states: {} as States,
    reconnectTimer: null as ReturnType<typeof setTimeout> | null,
    reconnectDelay: 5000,
    authFailed: false,
    rotateTimer: null as ReturnType<typeof setTimeout> | null,
    spotifyTimer: null as ReturnType<typeof setInterval> | null,
    spotifyPlaying: false,
    rotateAt: 0,
    idleIndex: 0,
    lastPrintWeight: undefined as number | undefined,
    lastPrintLength: undefined as number | undefined,
    finishSince: null as number | null,
    prevStatus: undefined as string | undefined,
    lastActivityJson: "",
    started: false,
    printer: {} as Record<string, string>,
    ams: [] as ReturnType<typeof amsEntities>[],
    watched: new Set<string>(),

    start() {
        this.started = true;
        this.authFailed = false;
        this.reconnectDelay = 5000;
        this.prevStatus = undefined;
        if (!settings.store.appId || !settings.store.haToken || !settings.store.printerPrefix.trim()) {
            logger.warn("Set your Discord application ID, HA token, and printer entity prefix in the plugin settings first.");
            return;
        }
        this.buildEntities();
        if (this.rotateTimer) clearTimeout(this.rotateTimer);
        this.rotateAt = Date.now() + IDLE_ROTATE_MS;
        this.scheduleRotate();
        // Watch for Spotify starting/stopping so the status can get out of
        // its way within seconds instead of waiting for the next HA event
        // or 30s rotation tick.
        if (this.spotifyTimer) clearInterval(this.spotifyTimer);
        this.spotifyPlaying = isSpotifyPlaying();
        this.spotifyTimer = setInterval(() => {
            const playing = isSpotifyPlaying();
            if (playing !== this.spotifyPlaying) {
                this.spotifyPlaying = playing;
                this.refresh();
            }
        }, 5000);
        this.ensureCspAndConnect();
    },

    stop() {
        this.started = false;
        if (this.rotateTimer) { clearTimeout(this.rotateTimer); this.rotateTimer = null; }
        if (this.spotifyTimer) { clearInterval(this.spotifyTimer); this.spotifyTimer = null; }
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (this.ws) { try { this.ws.close(); } catch { /* already closed */ } this.ws = null; }
        this.pushActivity("clear");
    },

    // Entity IDs come from the printer and AMS prefixes in settings.
    // Changing them needs a plugin restart to take effect.
    buildEntities() {
        const printerPrefix = settings.store.printerPrefix.trim();
        const amsPrefixes = settings.store.amsPrefixes.split(",").map(p => p.trim()).filter(Boolean);
        this.printer = printerEntities(printerPrefix);
        this.ams = amsPrefixes.map(amsEntities);
        this.watched = new Set([
            ...Object.values(this.printer),
            ...this.ams.flatMap(a => [a.drying, a.temp, a.humidity, a.remain, ...a.trays]),
        ]);
    },

    // HA's WebSocket API has no origin check, unlike its REST API, so this
    // works from Discord's renderer where fetch() would be CORS-blocked.
    // Discord's CSP still blocks the host until Vencord allows it (first start).
    async ensureCspAndConnect() {
        let origin: string;
        try {
            const u = new URL(settings.store.haUrl);
            origin = `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}`;
        } catch {
            logger.warn("Home Assistant URL is not a valid WebSocket URL. Check it in the plugin settings.");
            return;
        }
        if (await VencordNative.csp.isDomainAllowed(origin, ["connect-src"])) {
            this.connect();
            return;
        }
        const res = await VencordNative.csp.requestAddOverride(origin, ["connect-src"], "BambuRPC");
        if (res === "ok") {
            Alerts.show({
                title: "Permission added",
                body: "Discord must be relaunched for the new permission to take effect. Relaunch now?",
                confirmText: "Relaunch",
                cancelText: "Later",
                onConfirm: relaunch,
            });
            return;
        }
        Alerts.show({
            title: "BambuRPC needs permission to reach Home Assistant",
            body: `Discord blocks the connection to ${origin} until you allow it. Click Retry to show the permission prompt again.`,
            confirmText: "Retry",
            cancelText: "Cancel",
            onConfirm: () => this.ensureCspAndConnect(),
        });
    },

    connect() {
        if (!this.started || this.authFailed) return;
        // Close any live socket and clear any pending reconnect timer first,
        // so a second connect() can't orphan the old socket.
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } this.ws = null; }
        logger.info("Connecting to Home Assistant…");
        const ws = new WebSocket(settings.store.haUrl);
        this.ws = ws;

        ws.onopen = () => logger.info("WebSocket open, waiting for auth_required…");

        ws.onmessage = (ev: MessageEvent) => {
            let msg: any;
            try { msg = JSON.parse(ev.data); } catch { return; }

            if (msg.type === "auth_required") {
                ws.send(JSON.stringify({ type: "auth", access_token: settings.store.haToken }));
                return;
            }
            if (msg.type === "auth_ok") {
                logger.info("Authenticated with Home Assistant.");
                this.reconnectDelay = 5000;
                ws.send(JSON.stringify({ type: "get_states", id: this.msgId++ }));
                ws.send(JSON.stringify({ type: "subscribe_events", event_type: "state_changed", id: this.msgId++ }));
                return;
            }
            if (msg.type === "auth_invalid") {
                // HA closes the socket after auth_invalid; retrying a dead
                // token forever is a busy loop, so stop here.
                logger.error("HA rejected the token. Check the token in plugin settings, then toggle the plugin off and on.");
                this.authFailed = true;
                try { ws.close(); } catch { /* ignore */ }
                return;
            }
            if (msg.type === "result" && msg.success && Array.isArray(msg.result)) {
                for (const st of msg.result) {
                    if (this.watched.has(st.entity_id))
                        this.states[st.entity_id] = st.state;
                }
                this.refresh();
                return;
            }
            if (msg.type === "event" && msg.event?.event_type === "state_changed") {
                const data = msg.event.data;
                if (data?.entity_id && this.watched.has(data.entity_id)) {
                    this.states[data.entity_id] = data.new_state?.state;
                    this.refresh();
                }
                return;
            }
        };

        ws.onerror = () => logger.warn("WebSocket error, will retry…");

        ws.onclose = () => {
            if (this.ws === ws) this.ws = null;
            if (!this.started || this.authFailed) return;
            const delay = this.reconnectDelay;
            this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60_000);
            logger.info(`WebSocket closed, reconnecting in ${delay / 1000}s…`);
            this.reconnectTimer = setTimeout(() => this.connect(), delay);
        };
    },

    // Schedule the next rotation for exactly when the current card's
    // countdown ends, so the card swaps the moment it hits 0:00. Polling
    // for it (even every 5s) left a gap after 0:00 where Discord fell back
    // to counting up until the next poll.
    scheduleRotate() {
        if (this.rotateTimer) { clearTimeout(this.rotateTimer); this.rotateTimer = null; }
        if (!this.started) return;
        if (!this.rotateAt || this.rotateAt <= Date.now()) return;
        this.rotateTimer = setTimeout(() => {
            this.rotateTimer = null;
            this.refresh();
        }, this.rotateAt - Date.now());
    },

    refresh() {
        const short: States = {};
        for (const [key, entityId] of Object.entries(this.printer))
            short[key] = this.states[entityId];
        const status = (short.status ?? "").toLowerCase();
        if (status === "finish" && this.finishSince === null) this.finishSince = Date.now();
        if (status !== "finish") this.finishSince = null;
        if (settings.store.notifyOnFinish) {
            const toast = finishToast(this.prevStatus, status, cleanTask(short.task));
            if (toast) showToast(toast);
        }
        this.prevStatus = status;
        // HA resets print_weight/print_length to 0 once a print ends, so
        // remember the live values while the print runs; the idle "Last
        // print" card reads them back once the sensors have reset.
        const liveW = parseFloat(short.printWeight ?? "");
        const liveL = parseFloat(short.printLength ?? "");
        if (["running", "prepare", "slicing", "pause"].includes(status)) {
            if (!isNaN(liveW) && liveW > 0) this.lastPrintWeight = liveW;
            if (!isNaN(liveL) && liveL > 0) this.lastPrintLength = liveL;
        } else if (status === "idle" || status === "finish") {
            if ((isNaN(liveW) || liveW === 0) && this.lastPrintWeight !== undefined)
                short.printWeight = String(this.lastPrintWeight);
            if ((isNaN(liveL) || liveL === 0) && this.lastPrintLength !== undefined)
                short.printLength = String(this.lastPrintLength);
        }
        const amsUnits: AmsUnit[] = this.ams.map(a => ({
            label: a.label,
            drying: this.states[a.drying],
            temp: this.states[a.temp],
            humidity: this.states[a.humidity],
            remain: this.states[a.remain],
            trays: a.trays.map(t => this.states[t]),
        }));
        const finishAt = isoToMs(short.end) ?? this.finishSince ?? undefined;
        // Advance the idle rotation when the current card's time is up.
        // This is the single place that moves the rotation, so the
        // countdown end and the card always change together: a state
        // change can never move the end without moving the card, and the
        // end can never go stale while the same card is still showing
        // (which is what made Discord fall back to counting up).
        const isRotation = status === "idle" ||
            (status === "finish" && finishAt !== undefined && Date.now() - finishAt > FINISH_TO_IDLE_MS);
        if (isRotation && (!this.rotateAt || this.rotateAt <= Date.now())) {
            this.idleIndex++;
            this.rotateAt = Date.now() + IDLE_ROTATE_MS;
        }
        const activity = buildActivity(short, amsUnits, this.idleIndex, finishAt, this.rotateAt);
        // Spotify can never outrank the printer status (Listening is
        // Discord's lowest activity priority), so hide the printer status
        // while it's playing and let Spotify have the top slot.
        const hideForSpotify = settings.store.pauseForSpotify && activity !== null && activity !== "clear" && isSpotifyPlaying();
        this.pushActivity(hideForSpotify ? "clear" : activity);
        this.scheduleRotate();
    },

    pushActivity(activity: Record<string, unknown> | "clear" | null) {
        if (activity === null) return; // no data yet: leave presence alone
        const json = JSON.stringify(activity);
        if (json === this.lastActivityJson) return; // unchanged: don't spam dispatch
        this.lastActivityJson = json;
        FluxDispatcher.dispatch({
            type: "LOCAL_ACTIVITY_UPDATE",
            activity: activity === "clear" ? null : activity,
            socketId: "BambuRPC",
        });
    },
});

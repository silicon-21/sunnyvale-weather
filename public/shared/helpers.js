// Small utility functions and constants shared by every page's own script
// (dashboard/script.js, forecast/forecast.js, history/history.js) — pulled
// out here once they started drifting as copy-pasted duplicates. Loaded as
// a plain global <script>, same as chart.js/banner.js.

// Temperature ring/line color, interpolated between stops (always keyed on
// raw °F so it doesn't shift when the unit toggle flips to Celsius) — shared
// by the dashboard's temperature ring and the forecast's day-tile temps.
const TEMP_COLOR_STOPS = [
    [15, [28, 92, 171]], // deep blue
    [30, [57, 135, 229]], // blue
    [45, [27, 175, 122]], // teal green
    [60, [252, 236, 3]], // yellow
    [75, [237, 161, 0]], // amber
    [90, [208, 59, 59]], // red
    [105, [181, 0, 131]], // magenta
];

function fToC(f) {
    return (f - 32) * (5 / 9);
}

function inHgToHpa(inHg) {
    return inHg * 33.8639;
}

function hpaToInHg(hpa) {
    return hpa / 33.8639;
}

function inToMm(inches) {
    return inches * 25.4;
}

function mphToKmh(mph) {
    return mph * 1.60934;
}

function round(value, places = 1) {
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
}

// Unlike round(), always pads to the given number of decimal places (e.g.
// "5.0" not "5") so values don't visually jitter in width between renders.
function formatFixed(value, places) {
    return value.toFixed(places);
}

function rgbToHex([r, g, b]) {
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function tempColor(tempF) {
    const stops = TEMP_COLOR_STOPS;
    if (tempF <= stops[0][0]) return rgbToHex(stops[0][1]);
    if (tempF >= stops[stops.length - 1][0]) return rgbToHex(stops[stops.length - 1][1]);

    for (let i = 0; i < stops.length - 1; i++) {
        const [t0, c0] = stops[i];
        const [t1, c1] = stops[i + 1];
        if (tempF >= t0 && tempF <= t1) {
            const t = (tempF - t0) / (t1 - t0);
            const rgb = c0.map((v, idx) => Math.round(v + (c1[idx] - v) * t));
            return rgbToHex(rgb);
        }
    }
}

// Every page's status line follows the same text + optional [data-state]
// pattern, driven off that page's own `els.statusLine`.
function setStatus(text, state) {
    els.statusLine.textContent = text;
    if (state) {
        els.statusLine.setAttribute("data-state", state);
    } else {
        els.statusLine.removeAttribute("data-state");
    }
}

function chartCard(name) {
    return document.querySelector(`.chart-card[data-chart="${name}"]`);
}

// Date's month argument is 0-indexed, so passing the 1-indexed `month`
// itself (not month - 1) rolls over to the next month's day 0 — i.e. this
// month's last day.
function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const pacificPartsFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});
function pacificToday() {
    const parts = pacificPartsFmt.formatToParts(new Date());
    const get = (type) => Number(parts.find((p) => p.type === type).value);
    return { year: get("year"), month: get("month"), day: get("day") };
}

// 1991-2020 PRISM daily climate normals for the station's coordinates —
// shared by the History, Yearly Comparisons, and (eventually) Climatology
// pages, so it lives here rather than duplicated per page. A static asset
// under public/ (plain CSV, not a Worker route) since it only changes once
// a decade; see public/climatology/ for the file itself.
const CLIMATOLOGY_CSV_URL =
    "/climatology/PRISM_ppt_tmin_tmean_tmax_stable_800m_daily_normals_37.3696_-122.0520.csv";

const CLIMATOLOGY_MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

// Every caller looks a day up by calendar month/day only (never a year) —
// this is the one place that string gets built, so every lookup agrees on
// its shape.
function climatologyDayKey(month, day) {
    return `${month}-${day}`;
}

// The file has 10 metadata lines before its header row (see the file
// itself), then one row per calendar day — including February 29, which
// PRISM gives its own normal for rather than leaving it to be interpolated
// — as "Month-DD,ppt,tmin,tmean,tmax" with no year. Returns a Map keyed by
// climatologyDayKey(month, day) to { ppt, tmin, tmean, tmax } (inches/°F).
function parseClimatologyCsv(text) {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    const headerIndex = lines.findIndex((line) => line.startsWith("Date,"));
    const byDay = new Map();
    for (const line of lines.slice(headerIndex + 1)) {
        const [dateLabel, ppt, tmin, tmean, tmax] = line.split(",");
        const [monthName, dayStr] = dateLabel.split("-");
        const month = CLIMATOLOGY_MONTH_NAMES.indexOf(monthName) + 1;
        byDay.set(climatologyDayKey(month, Number(dayStr)), {
            ppt: Number(ppt),
            tmin: Number(tmin),
            tmean: Number(tmean),
            tmax: Number(tmax),
        });
    }
    return byDay;
}

// Fetched once and memoized (every page that needs it calls this rather
// than fetching the CSV itself), since it's the same file for everyone and
// never changes within a page load.
let climatologyPromise = null;
function fetchClimatologyNormals() {
    if (!climatologyPromise) {
        climatologyPromise = fetch(CLIMATOLOGY_CSV_URL)
            .then((res) => {
                if (!res.ok) throw new Error(`Request failed: ${res.status}`);
                return res.text();
            })
            .then(parseClimatologyCsv);
    }
    return climatologyPromise;
}

// Looks up a "YYYY-MM-DD" date's normal in a Map from parseClimatologyCsv,
// ignoring its year — or null if that map isn't loaded (yet, or at all; the
// CSV fetch is best-effort) or the day isn't in it.
function climatologyForDate(byDay, dateString) {
    if (!byDay) return null;
    const [, month, day] = dateString.split("-").map(Number);
    return byDay.get(climatologyDayKey(month, day)) ?? null;
}

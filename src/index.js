// Worker entry point: serves the static dashboard from the assets binding and
// proxies /api/current to Ambient Weather, so the API key and application key
// never reach the browser. Set AMBIENT_API_KEY, AMBIENT_APPLICATION_KEY, and
// AMBIENT_MAC_ADDRESS as Worker environment variables/secrets (dashboard, or
// .dev.vars locally) — never commit them.

// Apps Script webapp backing a hand-maintained daily-observations spreadsheet.
// Not a secret (it's a public webapp URL), but proxied here for a consistent
// architecture and to sidestep its redirect-to-googleusercontent.com hop.
const SHEETS_API_URL =
    "https://script.google.com/macros/s/AKfycbw0LodV_rPSxFXvf1jOOE-oYzU4jJq_-RagrsP8VMAbDmnMdNBf5PaHnf39GRt5dCN-4g/exec";

// Approximate station location, used only to resolve the NWS forecast
// gridpoint and active alerts — the National Weather Service's grid
// resolution (~2.5km) makes a precise rooftop coordinate unnecessary.
const STATION_LAT = 37.3606;
const STATION_LON = -122.0520;

// api.weather.gov asks every client to identify itself in the User-Agent
// (no API key is used). This is a generic app identifier, not tied to any
// individual.
const NWS_USER_AGENT = "sunnyvale-weather-dashboard (Cloudflare Worker)";

const PAGE_ASSET_PATHS = {
    "/": "/dashboard/",
    "/forecast": "/forecast/",
    "/history": "/history/",
    "/yearly": "/yearly/",
};

// Before the current console (connected to Ambient Weather), the station
// uploaded to Weather Underground's network under two now-retired personal
// weather station IDs, covering the date ranges below (and only those —
// the ~1-month gap between the two IDs, and the ~7 months between the
// second ID and the new console taking over, were never uploaded anywhere
// queryable, so a day in one of those gaps has no intraday data available
// either way). Past days on or after WU_CUTOFF_DATE are served from Ambient
// Weather instead (see handleHistory) — that's when the new console took
// over reporting there.
const WU_STATIONS = [
    { start: "2018-09-12", end: "2019-08-11", stationId: "KCASUNNY203" },
    { start: "2019-09-08", end: "2023-05-17", stationId: "KCASUNNY223" },
];
const WU_CUTOFF_DATE = "2023-12-01";
const WU_API_BASE = "https://api.weather.com/v2/pws/history/all";

function wuStationForDate(dateString) {
    const station = WU_STATIONS.find((s) => dateString >= s.start && dateString <= s.end);
    return station?.stationId ?? null;
}

// The Ambient Weather console was replaced on 2023-12-20 without
// recalibrating its sea-level pressure offset for the station's ~40m
// elevation, so every relative-pressure (baromrelin, and the spreadsheet's
// derived hPa columns) reading since then reads gauge pressure rather than
// true sea-level pressure. This factor is multiplicative, so it's the same
// whether applied in inHg or hPa. The console was properly recalibrated on
// 2026-12-29 at 2:40 PM Pacific (inclusive), so the correction only spans
// readings strictly after the swap and no later than that instant.
const PRESSURE_CORRECTION_FACTOR = 1.0064016173;
const PRESSURE_CORRECTION_CUTOFF_DATE = "2023-12-20";
const PRESSURE_CORRECTION_CUTOFF_MS = pacificDayBoundsMs(parsePacificDateString(PRESSURE_CORRECTION_CUTOFF_DATE)).dayEndMs;
const PRESSURE_CORRECTION_END_DATE = "2026-12-29";
const PRESSURE_CORRECTION_END_MS =
    pacificDayBoundsMs(parsePacificDateString(PRESSURE_CORRECTION_END_DATE)).dayStartMs + (14 * 60 + 40) * 60_000;

// A power reset on the console before this one erased its own calibration
// settings, leaving every relative-pressure reading off by a smaller,
// different factor for its own window — found by comparing against nearby
// Moffett Field history. This predates PRESSURE_CORRECTION_CUTOFF_DATE's own
// window entirely (that one starts the day after this one ends), and
// applies across every source that carries a reading from this stretch: the
// spreadsheet, the WU-sourced graphs (through WU's own May 17, 2023
// cutoff), and the short stretch (Dec 1-19, 2023) still within Ambient's own
// retention window.
const PRESSURE_CORRECTION_2_FACTOR = 1.0045;
const PRESSURE_CORRECTION_2_START_DATE = "2022-10-26";
const PRESSURE_CORRECTION_2_END_DATE = "2023-12-19";
const PRESSURE_CORRECTION_2_START_MS = pacificDayBoundsMs(parsePacificDateString(PRESSURE_CORRECTION_2_START_DATE)).dayStartMs;
const PRESSURE_CORRECTION_2_END_MS = pacificDayBoundsMs(parsePacificDateString(PRESSURE_CORRECTION_2_END_DATE)).dayEndMs;

// `dateString` is a "YYYY-MM-DD" spreadsheet date; lexicographic comparison
// works directly on that format. The spreadsheet only has day-granularity
// stats, so there's no way to apply the newer correction to just the
// pre-2:40 PM portion of that recalibration day itself — it's excluded
// entirely, along with every day after it, rather than corrected as if the
// whole day still needed it.
function correctPressure(value, dateString) {
    if (typeof value !== "number") return value;
    if (dateString >= PRESSURE_CORRECTION_2_START_DATE && dateString <= PRESSURE_CORRECTION_2_END_DATE) {
        return value * PRESSURE_CORRECTION_2_FACTOR;
    }
    if (dateString > PRESSURE_CORRECTION_CUTOFF_DATE && dateString < PRESSURE_CORRECTION_END_DATE) {
        return value * PRESSURE_CORRECTION_FACTOR;
    }
    return value;
}

// Same two windows, but for a millisecond timestamp instead of a
// spreadsheet date string — used by the per-point Ambient and WU graph
// data, both of which can resolve a reading's time of day precisely.
function correctBaromrelin(value, dateUtcMs) {
    if (typeof value !== "number") return value;
    if (dateUtcMs >= PRESSURE_CORRECTION_2_START_MS && dateUtcMs < PRESSURE_CORRECTION_2_END_MS) {
        return value * PRESSURE_CORRECTION_2_FACTOR;
    }
    if (dateUtcMs >= PRESSURE_CORRECTION_CUTOFF_MS && dateUtcMs <= PRESSURE_CORRECTION_END_MS) {
        return value * PRESSURE_CORRECTION_FACTOR;
    }
    return value;
}

// Same console swap also left the wind vane reporting 90° short of true
// (e.g. a reading of 20° was actually 110°) until it was recalibrated on
// 2026-12-29 at 2:55 PM Pacific (exclusive — that reading itself is already
// correct). Reuses the pressure fix's swap boundary as the correction's
// start, since it's the same console install.
const WIND_DIR_CORRECTION_AMBIENT_DEGREES = 90;
const WIND_DIR_CORRECTION_AMBIENT_START_MS = PRESSURE_CORRECTION_CUTOFF_MS;
const WIND_DIR_CORRECTION_AMBIENT_END_MS =
    pacificDayBoundsMs(parsePacificDateString("2026-12-29")).dayStartMs + (14 * 60 + 55) * 60_000;

function correctAmbientWindDir(deg, dateUtcMs) {
    if (typeof deg !== "number") return deg;
    if (dateUtcMs >= WIND_DIR_CORRECTION_AMBIENT_START_MS && dateUtcMs < WIND_DIR_CORRECTION_AMBIENT_END_MS) {
        return ((deg + WIND_DIR_CORRECTION_AMBIENT_DEGREES) % 360 + 360) % 360;
    }
    return deg;
}

// The older of the two retired Weather Underground stations (see
// WU_STATIONS) had its own, unrelated wind vane offset — about 40° the
// other way (e.g. a reading of 20° was actually 340°) — for its entire
// reporting stretch. The earlier KCASUNNY203 stretch's own readings were
// confirmed accurate and need no correction.
const WIND_DIR_CORRECTION_WU_STATION_ID = "KCASUNNY223";
const WIND_DIR_CORRECTION_WU_DEGREES = -40;

function correctWuWindDir(deg, stationId) {
    if (typeof deg !== "number") return deg;
    if (stationId === WIND_DIR_CORRECTION_WU_STATION_ID) {
        return ((deg + WIND_DIR_CORRECTION_WU_DEGREES) % 360 + 360) % 360;
    }
    return deg;
}

// A console glitch during the 2026-12-29 2:40 PM pressure recalibration (see
// PRESSURE_CORRECTION_END_DATE) produced one bad reading: baromrelin spiked
// and dailyrainin reset to 0 for a single 5-minute interval. Overridden with
// the station owner's known-good values for that instant, taken from the
// readings immediately before and after it.
const MISCALIBRATION_GLITCH_MS = 1798584480000;
const MISCALIBRATION_GLITCH_BAROMRELIN = 29.63;
const MISCALIBRATION_GLITCH_DAILYRAININ = 0.15;

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (url.pathname === "/api/current") {
            return handleCurrent(env);
        }

        if (url.pathname === "/api/history") {
            return handleHistory(env, ctx, url.searchParams.get("date"));
        }

        if (url.pathname === "/api/season-rain") {
            return handleSeasonRain(env, ctx);
        }

        if (url.pathname === "/api/month-rain") {
            return handleMonthRain(env, ctx);
        }

        if (url.pathname === "/api/forecast") {
            return handleForecast();
        }

        if (url.pathname === "/api/history-range") {
            return handleHistoryRange(env, ctx, url.searchParams.get("start"), url.searchParams.get("end"));
        }

        if (url.pathname === "/api/month-records") {
            return handleMonthRecords(env, ctx, url.searchParams.get("month"));
        }

        // Each page's HTML lives under its own folder (public/<page>/index.html)
        // for organization, but keeps its original clean URL — mapped
        // explicitly here rather than relying on the assets binding's own
        // clean-URL/trailing-slash handling, so moving files around never
        // risks changing a URL anyone's linked to or bookmarked.
        const pageAsset = PAGE_ASSET_PATHS[url.pathname];
        if (pageAsset) {
            const assetUrl = new URL(request.url);
            assetUrl.pathname = pageAsset;
            return env.ASSETS.fetch(new Request(assetUrl, request));
        }

        return env.ASSETS.fetch(request);
    },
};

async function handleCurrent(env) {
    const { AMBIENT_API_KEY, AMBIENT_APPLICATION_KEY, AMBIENT_MAC_ADDRESS } = env;

    if (!AMBIENT_API_KEY || !AMBIENT_APPLICATION_KEY || !AMBIENT_MAC_ADDRESS) {
        return jsonResponse({ error: "Server is missing Ambient Weather credentials." }, 500);
    }

    // /v1/devices (no MAC in the path) returns each device's `lastData` — Ambient
    // Weather's persistent last-known-reading snapshot. /v1/devices/{mac} is the
    // historical-data endpoint (for graphs) and can come back empty if the
    // station hasn't reported within its retention window, even though the
    // device itself still has a valid last reading.
    const upstreamUrl = new URL("https://api.ambientweather.net/v1/devices");
    upstreamUrl.searchParams.set("apiKey", AMBIENT_API_KEY);
    upstreamUrl.searchParams.set("applicationKey", AMBIENT_APPLICATION_KEY);

    let upstream;
    try {
        upstream = await fetch(upstreamUrl);
    } catch (err) {
        return jsonResponse({ error: "Failed to reach Ambient Weather." }, 502);
    }

    if (!upstream.ok) {
        return jsonResponse(
            { error: `Ambient Weather returned ${upstream.status}` },
            upstream.status === 429 ? 429 : 502
        );
    }

    const devices = await upstream.json();
    const device = Array.isArray(devices)
        ? devices.find((d) => d.macAddress === AMBIENT_MAC_ADDRESS) ?? devices[0]
        : null;

    if (!device?.lastData) {
        return jsonResponse({ error: "No data returned for this station." }, 502);
    }

    // The live reading is always "now," which is always after the
    // uncalibrated-console cutoff, but — unlike a past reading — whether
    // it's also before each fix's own end instant depends on when this
    // request happens to land.
    const nowMs = Date.now();
    let lastData = device.lastData;
    if (typeof lastData.baromrelin === "number" && nowMs <= PRESSURE_CORRECTION_END_MS) {
        lastData = { ...lastData, baromrelin: lastData.baromrelin * PRESSURE_CORRECTION_FACTOR };
    }
    if (typeof lastData.winddir === "number") {
        lastData = { ...lastData, winddir: correctAmbientWindDir(lastData.winddir, nowMs) };
    }

    return jsonResponse(lastData, 200, { "cache-control": "public, max-age=30" });
}

// Today's high/low and the "from yesterday" comparison, both derived from a
// single 24-hour history pull, plus the day's raw points for the graphs. The
// station reports every 5 minutes, so the API's max limit (288) lines up
// exactly with a 24-hour window, newest first.
//
// `requestedDate` (a "YYYY-MM-DD" Pacific date string, from the graphs' date
// picker) switches this to a specific past day instead of today: the
// upstream request is bounded with `endDate` at that day's Pacific midnight,
// and the today-only stats (todayHigh/sunshineHours/yesterday delta) are
// skipped, since those are the main dashboard's and always mean *today*
// regardless of what the graphs are showing.
async function handleHistory(env, ctx, requestedDate) {
    const now = new Date();
    const isValidDateString = typeof requestedDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate);
    const isToday = !isValidDateString || requestedDate === pacificDateString(now);

    // A day this far back predates the current Ambient-connected console
    // entirely (see WU_CUTOFF_DATE) — Ambient has nothing for it at any
    // resolution, so it's served from Weather Underground's history instead.
    if (!isToday && requestedDate < WU_CUTOFF_DATE) {
        return handleHistoryFromWu(env, ctx, requestedDate);
    }

    const { AMBIENT_API_KEY, AMBIENT_APPLICATION_KEY, AMBIENT_MAC_ADDRESS } = env;

    if (!AMBIENT_API_KEY || !AMBIENT_APPLICATION_KEY || !AMBIENT_MAC_ADDRESS) {
        return jsonResponse({ error: "Server is missing Ambient Weather credentials." }, 500);
    }

    const { dayStartMs, dayEndMs } = isToday ? pacificDayBoundsMs(now) : pacificDayBoundsMs(parsePacificDateString(requestedDate));

    const upstreamUrl = new URL(`https://api.ambientweather.net/v1/devices/${AMBIENT_MAC_ADDRESS}`);
    upstreamUrl.searchParams.set("apiKey", AMBIENT_API_KEY);
    upstreamUrl.searchParams.set("applicationKey", AMBIENT_APPLICATION_KEY);
    if (isToday) {
        upstreamUrl.searchParams.set("limit", "288");
    } else {
        // A few extra past a full day's 288 readings, so that if Ambient's
        // `endDate` bound turns out to be inclusive of the next day's first
        // reading, that doesn't crowd the target day's own first reading out
        // of the limit — the explicit dayStartMs/dayEndMs filter below trims
        // back to exactly the requested day either way.
        upstreamUrl.searchParams.set("limit", "300");
        upstreamUrl.searchParams.set("endDate", String(dayEndMs));
    }

    let upstream;
    try {
        upstream = await fetch(upstreamUrl);
    } catch (err) {
        return jsonResponse({ error: "Failed to reach Ambient Weather." }, 502);
    }

    if (!upstream.ok) {
        return jsonResponse(
            { error: `Ambient Weather returned ${upstream.status}` },
            upstream.status === 429 ? 429 : 502
        );
    }

    const readings = await upstream.json();
    if (!Array.isArray(readings) || readings.length === 0) {
        return jsonResponse({ error: "No history returned for this station." }, 502);
    }

    // A "sunshine hour" is an hour where solar radiation clears 120 W/m^2. At a
    // 5-minute reporting interval that's 12 datapoints per hour, so counting
    // the day's datapoints above the threshold and dividing by 12 gives hours.
    const SUNSHINE_THRESHOLD_WM2 = 120;
    const SUNSHINE_POINTS_PER_HOUR = 12;

    let dayHigh = null;
    let dayLow = null;
    let sunshinePoints = 0;
    const points = [];
    for (const r of readings) {
        if (r.dateutc < dayStartMs || r.dateutc >= dayEndMs) continue;
        if (typeof r.tempf === "number") {
            if (dayHigh === null || r.tempf > dayHigh) dayHigh = r.tempf;
            if (dayLow === null || r.tempf < dayLow) dayLow = r.tempf;
        }
        if (typeof r.solarradiation === "number" && r.solarradiation > SUNSHINE_THRESHOLD_WM2) {
            sunshinePoints++;
        }
        const isGlitch = r.dateutc === MISCALIBRATION_GLITCH_MS;
        points.push({
            t: r.dateutc,
            tempf: r.tempf,
            feelsLike: r.feelsLike,
            dewPoint: r.dewPoint,
            windspeedmph: r.windspeedmph,
            windgustmph: r.windgustmph,
            winddir: correctAmbientWindDir(r.winddir, r.dateutc),
            dailyrainin: isGlitch ? MISCALIBRATION_GLITCH_DAILYRAININ : r.dailyrainin,
            hourlyrainin: r.hourlyrainin,
            baromrelin: isGlitch ? MISCALIBRATION_GLITCH_BAROMRELIN : correctBaromrelin(r.baromrelin, r.dateutc),
            solarradiation: r.solarradiation,
        });
    }
    points.sort((a, b) => a.t - b.t);

    if (!isToday) {
        // A past day is immutable once it's over, so this can cache much
        // longer than "today," which is still filling in.
        return jsonResponse({ dayStartMs, dayEndMs, points }, 200, { "cache-control": "public, max-age=86400" });
    }

    const sunshineHours = sunshinePoints / SUNSHINE_POINTS_PER_HOUR;
    const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
    const yesterday = readings.reduce((closest, r) =>
        Math.abs(r.dateutc - dayAgoMs) < Math.abs(closest.dateutc - dayAgoMs) ? r : closest
    );

    return jsonResponse(
        {
            todayHigh: dayHigh,
            todayLow: dayLow,
            yesterdayTempF: typeof yesterday?.tempf === "number" ? yesterday.tempf : null,
            yesterdayAt: yesterday?.dateutc ?? null,
            sunshineHours,
            dayStartMs,
            dayEndMs,
            points,
        },
        200,
        { "cache-control": "public, max-age=120" }
    );
}

// Weather Underground's "all observations" history gives one row per
// upload interval for the day (the same shape Ambient's own per-day history
// has), each already pre-aggregated into high/low/avg for that interval —
// so, like Ambient's reading, it's treated as a single point using the
// average. `epoch` is in seconds (unlike Ambient's millisecond `dateutc`).
function wuObservationToPoint(obs, stationId) {
    const imperial = obs.imperial ?? {};
    const tempAvg = typeof imperial.tempAvg === "number" ? imperial.tempAvg : null;

    // WU doesn't report a single "feels like" field the way Ambient does,
    // but it does already compute both wind chill and heat index for the
    // interval — picking between them the same way Ambient's own feelsLike
    // does (wind chill when cold, heat index when hot, plain temp between)
    // approximates it without reimplementing either formula.
    let feelsLike = tempAvg;
    if (typeof tempAvg === "number") {
        if (tempAvg <= 50 && typeof imperial.windchillAvg === "number") feelsLike = imperial.windchillAvg;
        else if (tempAvg >= 80 && typeof imperial.heatindexAvg === "number") feelsLike = imperial.heatindexAvg;
    }

    // No pressureAvg field exists here, only the interval's max/min.
    const pressureMax = typeof imperial.pressureMax === "number" ? imperial.pressureMax : null;
    const pressureMin = typeof imperial.pressureMin === "number" ? imperial.pressureMin : null;
    const baromrelin = pressureMax !== null && pressureMin !== null ? (pressureMax + pressureMin) / 2 : pressureMax ?? pressureMin;

    return {
        t: obs.epoch * 1000,
        tempf: tempAvg,
        feelsLike,
        dewPoint: typeof imperial.dewptAvg === "number" ? imperial.dewptAvg : null,
        windspeedmph: typeof imperial.windspeedAvg === "number" ? imperial.windspeedAvg : null,
        windgustmph: typeof imperial.windgustAvg === "number" ? imperial.windgustAvg : null,
        winddir: correctWuWindDir(typeof obs.winddirAvg === "number" ? obs.winddirAvg : null, stationId),
        // precipTotal is already a running day-to-date total, and precipRate
        // an instantaneous rate — the same roles dailyrainin/hourlyrainin
        // play in Ambient's own data.
        dailyrainin: typeof imperial.precipTotal === "number" ? imperial.precipTotal : null,
        hourlyrainin: typeof imperial.precipRate === "number" ? imperial.precipRate : null,
        // These predate the 2023-12-20 console swap, so they never need that
        // swap's own correction — but the earlier, different-console
        // miscalibration (PRESSURE_CORRECTION_2_*) overlaps the start of
        // WU's own reporting window and does still apply here.
        baromrelin: correctBaromrelin(baromrelin, obs.epoch * 1000),
        solarradiation: typeof obs.solarRadiationHigh === "number" ? obs.solarRadiationHigh : null,
    };
}

async function fetchWuDayPoints(stationId, dateString, apiKey) {
    const upstreamUrl = new URL(WU_API_BASE);
    upstreamUrl.searchParams.set("stationId", stationId);
    upstreamUrl.searchParams.set("format", "json");
    upstreamUrl.searchParams.set("units", "e");
    upstreamUrl.searchParams.set("date", dateString.replaceAll("-", ""));
    upstreamUrl.searchParams.set("numericPrecision", "decimal");
    upstreamUrl.searchParams.set("apiKey", apiKey);

    let upstream;
    try {
        upstream = await fetch(upstreamUrl);
    } catch (err) {
        return { error: "Failed to reach Weather Underground." };
    }

    if (!upstream.ok) {
        return { error: `Weather Underground returned ${upstream.status}` };
    }

    const body = await upstream.json();
    const observations = Array.isArray(body?.observations) ? body.observations : [];
    return { points: observations.map((obs) => wuObservationToPoint(obs, stationId)) };
}

// Serves a single past day's graph points from Weather Underground instead
// of Ambient Weather, for days old enough to predate the current console
// (see WU_CUTOFF_DATE in handleHistory). Every call here is necessarily a
// past, already-closed day — WU is never used for "today" — so, like the
// Ambient past-day branch above, results are cached hard: both in the
// response's own Cache-Control and (if available) in HISTORY_CACHE, since a
// closed historical day here is just as immutable as a closed day of
// spreadsheet history.
async function handleHistoryFromWu(env, ctx, dateString) {
    const { WU_API_KEY, HISTORY_CACHE } = env;
    if (!WU_API_KEY) {
        return jsonResponse({ error: "Server is missing the Weather Underground API key." }, 500);
    }

    const stationId = wuStationForDate(dateString);
    if (!stationId) {
        return jsonResponse({ error: "No station on record for this date." }, 502);
    }

    // Bumped each time a wuObservationToPoint mapping bug is fixed (v2: wrong
    // casing on the wind chill/heat index field names; v3: the KCASUNNY223
    // wind-direction offset correction; v4: the pre-2023-12-20 pressure
    // offset correction), so any day already cached under an older key with
    // the wrong values gets refetched instead of served stale for the rest
    // of its TTL. Orphaned older-version entries just expire on their own
    // original schedule.
    const cacheKey = `wu:v4:${stationId}:${dateString}`;
    let points = HISTORY_CACHE ? await HISTORY_CACHE.get(cacheKey, "json") : null;

    if (!points) {
        const result = await fetchWuDayPoints(stationId, dateString, WU_API_KEY);
        if (result.error) return jsonResponse({ error: result.error }, 502);

        points = result.points;
        if (points.length === 0) {
            return jsonResponse({ error: "No history returned for this station." }, 502);
        }
        points.sort((a, b) => a.t - b.t);

        if (HISTORY_CACHE) {
            const write = HISTORY_CACHE.put(cacheKey, JSON.stringify(points), {
                expirationTtl: HISTORY_CACHE_TTL_PAST_SECONDS,
            });
            if (ctx) ctx.waitUntil(write);
            else await write;
        }
    }

    const { dayStartMs, dayEndMs } = pacificDayBoundsMs(parsePacificDateString(dateString));
    return jsonResponse({ dayStartMs, dayEndMs, points }, 200, { "cache-control": "public, max-age=86400" });
}

function pacificUtcOffsetMinutes(date) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        timeZoneName: "shortOffset",
    }).formatToParts(date);
    const offset = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT-8";
    const match = offset.match(/GMT([+-]\d+)/);
    return match ? Number(match[1]) * 60 : -480;
}

// A Pacific calendar day's [start, end) bounds, in UTC ms, derived from that
// instant's current UTC offset rather than hardcoding PST/PDT.
function pacificDayBoundsMs(date) {
    const offsetMinutes = pacificUtcOffsetMinutes(date);
    const { year, month, day } = pacificDateParts(date);
    const dayStartMs = Date.UTC(year, month - 1, day, 0, 0, 0) - offsetMinutes * 60_000;
    return { dayStartMs, dayEndMs: dayStartMs + 24 * 60 * 60 * 1000 };
}

// A "YYYY-MM-DD" date string has no instant of its own — this just needs
// *some* instant on that calendar date to resolve PST vs. PDT for it, so
// noon UTC (safely clear of the date's actual midnight boundaries in either
// direction) stands in.
function parsePacificDateString(dateString) {
    const [year, month, day] = dateString.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12));
}

function pacificDateParts(date) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date);
    const get = (type) => Number(parts.find((p) => p.type === type).value);
    return { year: get("year"), month: get("month"), day: get("day") };
}

function pacificDateString(date) {
    const { year, month, day } = pacificDateParts(date);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// The user's rain season always starts July 1st — not a meteorological
// quarter — and rolls into the next calendar year's Jan-Jun stretch.
function getRainSeasonStart(now) {
    const { year, month } = pacificDateParts(now);
    const seasonYear = month >= 7 ? year : year - 1;
    return `${seasonYear}-07-01`;
}

// A cached range whose `end` date has already fully elapsed (per the Pacific
// calendar) describes only immutable spreadsheet history, so it's kept a
// long time — long enough that repeat requests for the same span (the
// common case: every page here always asks for the same month/year-aligned
// boundaries) essentially never re-hit the Apps Script endpoint, which is
// what's been tripping its per-account simultaneous-execution quota (see the
// 429s). It's finite rather than permanent so a hand-corrected row in the
// spreadsheet still surfaces within a bounded window without needing a
// manual purge (see purgeHistoryCache below for an immediate one). A range
// that still touches today or later is still being filled in by the station,
// so it only gets a short cache lifetime — long enough to absorb a burst of
// concurrent page loads, not so long that today's still-accumulating figures
// go stale.
const HISTORY_CACHE_TTL_PAST_SECONDS = 60 * 60 * 24 * 30; // 30 days
const HISTORY_CACHE_TTL_LIVE_SECONDS = 60 * 60; // 1 hour

function historyCacheKey(startDate, endDate) {
    return `hist:${startDate}:${endDate ?? ""}`;
}

// Fetches the spreadsheet's daily rows over [startDate, endDate] (endDate
// omitted means "through today", per the sheet API's own default), through a
// KV cache keyed on that exact [startDate, endDate] pair — see
// HISTORY_CACHE_TTL_PAST_SECONDS above for why. `ctx` is optional (and the
// whole cache is skipped if `env.HISTORY_CACHE` isn't bound, e.g. in an
// environment that hasn't set the binding up) so this still works as a
// plain passthrough if either is omitted.
async function fetchSheetRows(startDate, endDate, env, ctx) {
    const cache = env?.HISTORY_CACHE;
    const cacheKey = cache ? historyCacheKey(startDate, endDate) : null;

    if (cacheKey) {
        const cached = await cache.get(cacheKey, "json");
        if (cached) return { rows: cached };
    }

    const upstreamUrl = new URL(SHEETS_API_URL);
    upstreamUrl.searchParams.set("start", startDate);
    if (endDate) upstreamUrl.searchParams.set("end", endDate);

    let upstream;
    try {
        upstream = await fetch(upstreamUrl);
    } catch (err) {
        return { error: "Failed to reach weather spreadsheet." };
    }

    if (!upstream.ok) {
        return { error: `Spreadsheet API returned ${upstream.status}` };
    }

    const rows = await upstream.json();
    if (!Array.isArray(rows)) {
        return { error: "Unexpected spreadsheet response shape." };
    }

    if (cacheKey) {
        const isPast = !!endDate && endDate < pacificDateString(new Date());
        const ttl = isPast ? HISTORY_CACHE_TTL_PAST_SECONDS : HISTORY_CACHE_TTL_LIVE_SECONDS;
        const write = cache.put(cacheKey, JSON.stringify(rows), { expirationTtl: ttl });
        // Don't make the caller wait on the cache write; still let the Worker
        // finish it after the response has gone out, instead of risking it
        // getting cut off mid-write if `ctx` isn't available to keep the
        // Worker alive for it.
        if (ctx) ctx.waitUntil(write);
        else await write;
    }

    return { rows };
}

function sumPrecip(rows) {
    return rows.reduce((sum, row) => {
        const precip = row["Precip (in)"];
        return sum + (typeof precip === "number" ? precip : 0);
    }, 0);
}

function tempRange(rows) {
    let high = null;
    let low = null;
    for (const row of rows) {
        const rowHigh = row["High Temp (F)"];
        const rowLow = row["Low Temp (F)"];
        if (typeof rowHigh === "number" && (high === null || rowHigh > high)) high = rowHigh;
        if (typeof rowLow === "number" && (low === null || rowLow < low)) low = rowLow;
    }
    return { high, low };
}

// Season-to-date rain, summed from the spreadsheet through *yesterday* — the
// client combines this with today's live station reading, same split (and
// same reason: the spreadsheet and station occasionally disagree on today's
// still-in-progress numbers) as handleMonthRain. Ambient Weather's device
// only tracks day/week/month/year/total rain, nothing season-scoped.
async function handleSeasonRain(env, ctx) {
    const now = new Date();
    const seasonStart = getRainSeasonStart(now);
    const yesterday = pacificDateString(new Date(now.getTime() - 24 * 60 * 60 * 1000));

    if (yesterday < seasonStart) {
        return jsonResponse({ seasonToYesterdayIn: 0, seasonStart }, 200, { "cache-control": "public, max-age=3600" });
    }

    const { rows, error } = await fetchSheetRows(seasonStart, yesterday, env, ctx);
    if (error) return jsonResponse({ error }, 502);

    return jsonResponse(
        { seasonToYesterdayIn: sumPrecip(rows), seasonStart },
        200,
        { "cache-control": "public, max-age=3600" }
    );
}

// Month-to-date rain and temperature range, both computed as the
// spreadsheet's figures through *yesterday* — the client combines these with
// today's live station reading. Kept separate because the spreadsheet and
// the station occasionally disagree on today's still-in-progress numbers
// (station hiccups), so a bad spreadsheet row for today can't throw off the
// whole month.
async function handleMonthRain(env, ctx) {
    const now = new Date();
    const { year, month } = pacificDateParts(now);
    const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
    const yesterday = pacificDateString(new Date(now.getTime() - 24 * 60 * 60 * 1000));

    if (yesterday < monthStart) {
        return jsonResponse(
            { monthToYesterdayIn: 0, monthHighThroughYesterdayF: null, monthLowThroughYesterdayF: null, monthStart },
            200,
            { "cache-control": "public, max-age=3600" }
        );
    }

    const { rows, error } = await fetchSheetRows(monthStart, yesterday, env, ctx);
    if (error) return jsonResponse({ error }, 502);

    const { high, low } = tempRange(rows);

    return jsonResponse(
        {
            monthToYesterdayIn: sumPrecip(rows),
            monthHighThroughYesterdayF: high,
            monthLowThroughYesterdayF: low,
            monthStart,
        },
        200,
        { "cache-control": "public, max-age=3600" }
    );
}

// Daily high/mean/low temperature and precipitation over an arbitrary date
// range, sourced from the same hand-maintained spreadsheet as the rain
// tiles — Ambient Weather's own history endpoint only retains a rolling
// window, not the years of daily data the History tab's month/year charts
// need. `start`/`end` are both required "YYYY-MM-DD" strings.
async function handleHistoryRange(env, ctx, start, end) {
    const isDateString = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (!isDateString(start) || !isDateString(end)) {
        return jsonResponse({ error: "start and end must be YYYY-MM-DD dates." }, 400);
    }

    const { rows, error } = await fetchSheetRows(start, end, env, ctx);
    if (error) return jsonResponse({ error }, 502);

    return jsonResponse(
        {
            days: rows.map((row) => ({
                date: row["Date"],
                highF: typeof row["High Temp (F)"] === "number" ? row["High Temp (F)"] : null,
                meanF: typeof row["Daily Mean (F)"] === "number" ? row["Daily Mean (F)"] : null,
                lowF: typeof row["Low Temp (F)"] === "number" ? row["Low Temp (F)"] : null,
                precipIn: typeof row["Precip (in)"] === "number" ? row["Precip (in)"] : null,
                avgHighF: typeof row["Avg High Temp (F)"] === "number" ? row["Avg High Temp (F)"] : null,
                avgMeanF: typeof row["Avg Daily Mean(F)"] === "number" ? row["Avg Daily Mean(F)"] : null,
                avgLowF: typeof row["Avg Low Temp (F)"] === "number" ? row["Avg Low Temp (F)"] : null,
                pressureHighHpa: correctPressure(
                    typeof row["Pressure High (hPa)"] === "number" ? row["Pressure High (hPa)"] : null,
                    row["Date"]
                ),
                pressureAvgHpa: correctPressure(
                    typeof row["Pressure Avg"] === "number" ? row["Pressure Avg"] : null,
                    row["Date"]
                ),
                pressureLowHpa: correctPressure(
                    typeof row["Pressure Low"] === "number" ? row["Pressure Low"] : null,
                    row["Date"]
                ),
                sunshineHrs: typeof row["Sunshine Hrs"] === "number" ? row["Sunshine Hrs"] : null,
            })),
        },
        200,
        { "cache-control": "public, max-age=3600" }
    );
}

// The spreadsheet's recorded daily history starts in September 2018 — see
// the matching client-side constant in history.js.
const EARLIEST_YEAR = 2018;

// Date's month argument is 0-indexed, so passing the 1-indexed `month`
// itself (not month - 1) rolls over to the next month's day 0 — i.e. this
// month's last day.
function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Per-day temperature/rain records for a given calendar month, across every
// year the spreadsheet has data for — backs the History tab's monthly table.
// Queried as one request per year (rather than one big multi-year range)
// since only ~1/12th of each year's rows are actually wanted.
async function handleMonthRecords(env, ctx, monthParam) {
    const month = Number(monthParam);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
        return jsonResponse({ error: "month must be an integer from 1 to 12." }, 400);
    }

    const { year: currentYear } = pacificDateParts(new Date());
    const years = [];
    for (let y = EARLIEST_YEAR; y <= currentYear; y++) years.push(y);

    const monthStr = String(month).padStart(2, "0");
    const results = await Promise.all(
        years.map((y) =>
            fetchSheetRows(`${y}-${monthStr}-01`, `${y}-${monthStr}-${String(daysInMonth(y, month)).padStart(2, "0")}`, env, ctx)
        )
    );

    // Keyed by day-of-month (1-31); tracks the record low/high/precip seen
    // for that day across every year fetched above, and which year set it.
    const byDay = new Map();
    for (let i = 0; i < years.length; i++) {
        const { rows, error } = results[i];
        if (error || !rows) continue;
        const year = years[i];

        for (const row of rows) {
            const day = Number(row["Date"]?.slice(8, 10));
            if (!day) continue;

            let entry = byDay.get(day);
            if (!entry) {
                entry = {
                    day,
                    recordLowF: null,
                    recordLowYear: null,
                    recordHighF: null,
                    recordHighYear: null,
                    recordPrecipIn: null,
                    recordPrecipYear: null,
                };
                byDay.set(day, entry);
            }

            const lowF = row["Low Temp (F)"];
            if (typeof lowF === "number" && (entry.recordLowF === null || lowF < entry.recordLowF)) {
                entry.recordLowF = lowF;
                entry.recordLowYear = year;
            }

            const highF = row["High Temp (F)"];
            if (typeof highF === "number" && (entry.recordHighF === null || highF > entry.recordHighF)) {
                entry.recordHighF = highF;
                entry.recordHighYear = year;
            }

            const precipIn = row["Precip (in)"];
            if (typeof precipIn === "number" && (entry.recordPrecipIn === null || precipIn > entry.recordPrecipIn)) {
                entry.recordPrecipIn = precipIn;
                entry.recordPrecipYear = year;
            }
        }
    }

    const days = Array.from(byDay.values()).sort((a, b) => a.day - b.day);
    return jsonResponse({ month, days }, 200, { "cache-control": "public, max-age=3600" });
}

// NWS's forecast is keyed off a gridpoint resolved from lat/lon, and active
// alerts are queried directly by point — fetched in parallel since neither
// depends on the other. The periods array is the only thing the client
// needs for the day/night forecast cards; alerts come through as-is.
async function handleForecast() {
    const pointsUrl = `https://api.weather.gov/points/${STATION_LAT},${STATION_LON}`;
    const alertsUrl = `https://api.weather.gov/alerts/active?point=${STATION_LAT},${STATION_LON}`;

    const [pointsResult, alertsResult] = await Promise.all([fetchNws(pointsUrl), fetchNws(alertsUrl)]);

    if (pointsResult.error) {
        return jsonResponse({ error: pointsResult.error }, 502);
    }

    const forecastUrl = pointsResult.data?.properties?.forecast;
    const forecastHourlyUrl = pointsResult.data?.properties?.forecastHourly;
    if (!forecastUrl || !forecastHourlyUrl) {
        return jsonResponse({ error: "NWS did not return a forecast gridpoint." }, 502);
    }

    const [forecastResult, forecastHourlyResult] = await Promise.all([fetchNws(forecastUrl), fetchNws(forecastHourlyUrl)]);
    if (forecastResult.error) {
        return jsonResponse({ error: forecastResult.error }, 502);
    }

    const periods = forecastResult.data?.properties?.periods ?? [];
    // The hourly endpoint can briefly 500 even when the daily forecast
    // succeeds — not worth failing the whole response over, since the day
    // tiles/detail panel don't depend on it.
    const hourlyPeriods = forecastHourlyResult.error ? [] : forecastHourlyResult.data?.properties?.periods ?? [];
    const alerts = alertsResult.error ? [] : alertsResult.data?.features ?? [];

    return jsonResponse(
        {
            periods: periods.map((p) => ({
                name: p.name,
                startTime: p.startTime,
                endTime: p.endTime,
                isDaytime: p.isDaytime,
                temperature: p.temperature,
                temperatureUnit: p.temperatureUnit,
                probabilityOfPrecipitation: p.probabilityOfPrecipitation?.value ?? null,
                windSpeed: p.windSpeed,
                windDirection: p.windDirection,
                icon: p.icon,
                shortForecast: p.shortForecast,
                detailedForecast: p.detailedForecast,
            })),
            hourlyPeriods: hourlyPeriods.map((p) => ({
                startTime: p.startTime,
                endTime: p.endTime,
                temperature: p.temperature,
                temperatureUnit: p.temperatureUnit,
                dewpointF: fahrenheitFromNwsQuantity(p.dewpoint),
                probabilityOfPrecipitation: p.probabilityOfPrecipitation?.value ?? null,
                windSpeed: p.windSpeed,
                windDirection: p.windDirection,
                shortForecast: p.shortForecast,
            })),
            alerts: alerts.map((f) => ({
                id: f.properties.id,
                event: f.properties.event,
                severity: f.properties.severity,
                headline: f.properties.headline,
                areaDesc: f.properties.areaDesc,
                effective: f.properties.effective,
                expires: f.properties.expires,
                description: f.properties.description,
                instruction: f.properties.instruction,
            })),
        },
        200,
        { "cache-control": "public, max-age=600" }
    );
}

// NWS's hourly periods report dewpoint as a { value, unitCode } quantity
// (wmoUnit:degC), unlike the whole-period temperature's plain-F convention —
// normalized to °F here so the client only ever deals in one unit per field.
function fahrenheitFromNwsQuantity(quantity) {
    if (typeof quantity?.value !== "number") return null;
    const isCelsius = typeof quantity.unitCode === "string" && quantity.unitCode.endsWith("degC");
    return isCelsius ? (quantity.value * 9) / 5 + 32 : quantity.value;
}

async function fetchNws(url) {
    let response;
    try {
        response = await fetch(url, {
            headers: { "User-Agent": NWS_USER_AGENT, Accept: "application/geo+json" },
        });
    } catch (err) {
        return { error: "Failed to reach the National Weather Service." };
    }

    if (!response.ok) {
        return { error: `National Weather Service returned ${response.status}` };
    }

    return { data: await response.json() };
}

function jsonResponse(body, status, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...extraHeaders },
    });
}

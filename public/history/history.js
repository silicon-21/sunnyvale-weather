// The spreadsheet's recorded daily history starts in September 2018 — used
// only to bound how far back the year dropdown offers, not fetched
// dynamically (the history section as a whole already tolerates a
// period/year with no rows via the "No data" status message).
const EARLIEST_YEAR = 2018;

const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

const els = {
    statusLine: document.getElementById("status-line"),
    unitToggle: document.getElementById("unit-toggle"),
    rangeModeMonth: document.getElementById("range-mode-month"),
    rangeModeYear: document.getElementById("range-mode-year"),
    monthSelect: document.getElementById("history-month"),
    yearSelect: document.getElementById("history-year"),
    historyPrev: document.getElementById("history-prev"),
    historyNext: document.getElementById("history-next"),
    historyTableSection: document.getElementById("history-table-section"),
    historyTableBody: document.getElementById("history-table-body"),
    historyTableFoot: document.getElementById("history-table-foot"),
    historyGo: document.getElementById("history-go"),
    historyTempCols: document.querySelectorAll(".tempheader"),
    historyPrecipCols: document.querySelectorAll(".precipheader"),
    monthlyStatusLine: document.getElementById("monthly-status-line"),
    monthlyFromMonth: document.getElementById("monthly-from-month"),
    monthlyFromYear: document.getElementById("monthly-from-year"),
    monthlyToMonth: document.getElementById("monthly-to-month"),
    monthlyToYear: document.getElementById("monthly-to-year"),
    monthlyGo: document.getElementById("monthly-go"),
};

let useMetric = localStorage.getItem("units") === "metric";
let rangeMode = "month"; // "month" | "year"
let days = [];
// 1991-2020 PRISM daily normals (see helpers.js) — null until fetchClimatologyNormals()
// resolves (or if it fails), in which case the Avg High/Mean/Low series/columns
// just render as gaps until it does.
let climatologyByDay = null;
// Per-day record low/high/precip (and the year each happened), across every
// year on record for the selected month — null in year mode, where the
// table doesn't show. Keyed by day-of-month via recordsByDay() below.
let monthRecords = null;

// One point per calendar month in the Monthly Trends range, aggregated
// client-side from the same daily rows the main section uses.
let monthlyPoints = [];

function pad2(n) {
    return String(n).padStart(2, "0");
}

function populateSelects() {
    for (const [i, name] of MONTH_NAMES.entries()) {
        const opt = document.createElement("option");
        opt.value = String(i + 1);
        opt.textContent = name;
        els.monthSelect.appendChild(opt);
    }

    const { year: currentYear } = pacificToday();
    for (let y = currentYear; y >= EARLIEST_YEAR; y--) {
        const opt = document.createElement("option");
        opt.value = String(y);
        opt.textContent = String(y);
        els.yearSelect.appendChild(opt);
    }
}

function populateMonthlySelects() {
    for (const select of [els.monthlyFromMonth, els.monthlyToMonth]) {
        for (const [i, name] of MONTH_NAMES.entries()) {
            const opt = document.createElement("option");
            opt.value = String(i + 1);
            opt.textContent = name;
            select.appendChild(opt);
        }
    }

    const { year: currentYear } = pacificToday();
    for (const select of [els.monthlyFromYear, els.monthlyToYear]) {
        for (let y = currentYear; y >= EARLIEST_YEAR; y--) {
            const opt = document.createElement("option");
            opt.value = String(y);
            opt.textContent = String(y);
            select.appendChild(opt);
        }
    }
}

function updateControlsVisibility() {
    els.monthSelect.hidden = rangeMode === "year";
    els.rangeModeMonth.setAttribute("aria-pressed", String(rangeMode === "month"));
    els.rangeModeYear.setAttribute("aria-pressed", String(rangeMode === "year"));
    updateNavButtons();
}

// The arrows walk the same bounds the controls themselves are built from —
// the year <select>'s own [EARLIEST_YEAR, current year] range, and (in
// month mode) the current Pacific month as the forward limit — so they
// never land on a selection the dropdowns couldn't already produce.
function updateNavButtons() {
    const { year: todayYear, month: todayMonth } = pacificToday();
    const year = Number(els.yearSelect.value);

    if (rangeMode === "year") {
        els.historyNext.disabled = year >= todayYear;
        els.historyPrev.disabled = year <= EARLIEST_YEAR;
        return;
    }

    const month = Number(els.monthSelect.value);
    els.historyNext.disabled = year > todayYear || (year === todayYear && month >= todayMonth);
    els.historyPrev.disabled = year < EARLIEST_YEAR || (year === EARLIEST_YEAR && month <= 1);
}

function shiftHistory(delta) {
    let year = Number(els.yearSelect.value);

    if (rangeMode === "year") {
        els.yearSelect.value = String(year + delta);
    } else {
        let month = Number(els.monthSelect.value) + delta;
        if (month < 1) {
            month = 12;
            year -= 1;
        } else if (month > 12) {
            month = 1;
            year += 1;
        }
        els.yearSelect.value = String(year);
        els.monthSelect.value = String(month);
    }

    updateNavButtons();
    fetchHistory();
}

function currentRange() {
    const year = Number(els.yearSelect.value);
    if (rangeMode === "year") {
        return { start: `${year}-01-01`, end: `${year}-12-31` };
    }
    const month = Number(els.monthSelect.value);
    return {
        start: `${year}-${pad2(month)}-01`,
        end: `${year}-${pad2(month)}-${pad2(daysInMonth(year, month))}`,
    };
}

// Anchored at UTC noon (rather than midnight) so the date this represents
// can't shift a calendar day in either direction under any timezone math
// downstream — these are day-level aggregates with no timezone of their
// own, not real instants.
function dayToMs(dateString) {
    const [y, m, d] = dateString.split("-").map(Number);
    return Date.UTC(y, m - 1, d, 12);
}

function dayAxisLabel(ms) {
    const d = new Date(ms);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

const monthAxisFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" });
function yearAxisLabel(ms) {
    return monthAxisFmt.format(new Date(ms));
}

// Each point is a whole day, not a moment within one, so the tooltip's time
// line shows the date instead of the shared chart engine's default clock
// time (which would otherwise show the UTC-noon anchor's Pacific clock time,
// e.g. "5:00 AM" — meaningless for a daily aggregate).
const tooltipDateFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
function tooltipDateLabel(ms) {
    return tooltipDateFmt.format(new Date(ms));
}

const TICK_COUNT = 5;

// Steps through `n` points at a fixed index interval (~n / targetCount
// apart) rather than picking `targetCount` points spread evenly across the
// whole range — so consecutive ticks are always the same number of points
// apart, which (combined with chart.js's xScale: "index") keeps them evenly
// spaced in pixels too. The last tick can fall short of the final point if
// `n` isn't a clean multiple of the step, rather than always anchoring a
// tick to the last point — a deliberate trade so the *spacing* stays
// constant instead of bunching up to force both ends to line up exactly
// with the plot's edges.
function pickTicks(n, labelForIndex, targetCount = TICK_COUNT) {
    if (n === 0) return [];
    const step = Math.max(1, Math.round(n / targetCount));
    const ticks = [];
    for (let i = 0; i < n; i += step) {
        ticks.push({ i, label: labelForIndex(i) });
    }
    return ticks;
}

// One tick per quarter (Jan/Apr/Jul/Oct), anchored to that month's 1st —
// unlike pickTicks' constant index step (which lands wherever it falls, e.g.
// mid-month), this guarantees "Jul" sits exactly at July 1st. Quarters
// differ in length by at most a couple days, so under chart.js's
// xScale: "index" these land close enough to evenly spaced for the eye,
// without sacrificing the actual alignment.
const QUARTER_START_MONTHS = [0, 3, 6, 9];
function monthStartTicks(points) {
    const ticks = [];
    points.forEach((p, i) => {
        const d = new Date(p.t);
        if (d.getUTCDate() === 1 && QUARTER_START_MONTHS.includes(d.getUTCMonth())) {
            ticks.push({ i, label: yearAxisLabel(p.t) });
        }
    });
    return ticks;
}

// Names the period the daily charts/table are currently showing — the
// selected month ("November 2026") in month mode, or just the year ("2026")
// in year mode — for the "Save as PNG/SVG" buttons (see exportLabel in
// chart.js) to build a filename from.
function historyPeriodLabel() {
    const year = els.yearSelect.value;
    if (rangeMode === "year") return year;
    const monthName = els.monthSelect.options[els.monthSelect.selectedIndex]?.textContent ?? "";
    return `${monthName} ${year}`;
}

function renderHistoryTempChart(points, xDomain, xTicks) {
    const card = chartCard("history-temp");
    const tempUnit = useMetric ? "°C" : "°F";
    const convert = (f) => (useMetric ? fToC(f) : f);
    // Climatological averages share their recorded counterpart's hue, just
    // faded — so "this year ran hot" reads as a solid line pulling away from
    // its own lighter shadow, not as six unrelated series.
    const AVG_OPACITY = 0.4;
    const series = [
        { color: "var(--chart-red)", label: "High", getValue: (p) => (typeof p.highF === "number" ? convert(p.highF) : null) },
        {
            color: "var(--chart-red)",
            label: "Avg High",
            opacity: AVG_OPACITY,
            getValue: (p) => (typeof p.avgHighF === "number" ? convert(p.avgHighF) : null),
        },
        { color: "var(--chart-secondary)", label: "Mean", getValue: (p) => (typeof p.meanF === "number" ? convert(p.meanF) : null) },
        {
            color: "var(--chart-secondary)",
            label: "Avg Mean",
            opacity: AVG_OPACITY,
            getValue: (p) => (typeof p.avgMeanF === "number" ? convert(p.avgMeanF) : null),
        },
        { color: "var(--accent-rain)", label: "Low", getValue: (p) => (typeof p.lowF === "number" ? convert(p.lowF) : null) },
        {
            color: "var(--accent-rain)",
            label: "Avg Low",
            opacity: AVG_OPACITY,
            getValue: (p) => (typeof p.avgLowF === "number" ? convert(p.avgLowF) : null),
        },
    ];

    const tooltipSeries = [series[0], series[2], series[4]].map(({ label, ...rest }) => rest);
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        tooltipSeries,
        height: 180,
        yFormat: (v) => `${formatFixed(v, 1)}${tempUnit}`,
        yAxisFormat: (v) => `${formatFixed(v, 0)}°`,
        xTicks,
        xScale: "index",
        tooltipTimeFormat: tooltipDateLabel,
        exportLabel: historyPeriodLabel(),
    });
}

function renderHistoryRainChart(points, xDomain, xTicks) {
    const card = chartCard("history-rain");
    const rainUnit = useMetric ? "mm" : "in";
    const convert = (inches) => (useMetric ? inToMm(inches) : inches);
    const places = useMetric ? 1 : 2;
    const series = [
        {
            color: "var(--accent-rain)",
            mode: "bar",
            getValue: (p) => (typeof p.precipIn === "number" ? convert(p.precipIn) : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 140,
        minZero: true,
        yFormat: (v) => `${formatFixed(v, places)} ${rainUnit}`,
        yAxisFormat: (v) => formatFixed(v, places),
        xTicks,
        xScale: "index",
        tooltipTimeFormat: tooltipDateLabel,
        yTickDecimals: places,
        yTickPreferredStep: useMetric ? 1 : 0.1,
        exportLabel: historyPeriodLabel(),
    });
}

// Pressure and sunshine only render for the year view — a month's worth of
// daily pressure/sunshine swings isn't informative the way a year's
// seasonal shape is, and the table already covers the monthly detail.
function renderHistoryPressureChart(points, xDomain, xTicks) {
    const card = chartCard("history-pressure");
    const pressureUnit = useMetric ? "hPa" : "inHg";
    const convert = (hpa) => (useMetric ? hpa : hpaToInHg(hpa));
    const places = useMetric ? 0 : 2;
    const axisPlaces = useMetric ? 1 : 2;
    const series = [
        {
            color: "var(--text-primary)",
            getValue: (p) => (typeof p.pressureAvgHpa === "number" ? convert(p.pressureAvgHpa) : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 180,
        yFormat: (v) => `${formatFixed(v, places)} ${pressureUnit}`,
        yAxisFormat: (v) => formatFixed(v, axisPlaces),
        xTicks,
        xScale: "index",
        tooltipTimeFormat: tooltipDateLabel,
        yTickDecimals: axisPlaces,
        yTickPreferredStep: useMetric ? 0.5 : 0.05,
        exportLabel: historyPeriodLabel(),
    });
}

function renderHistorySunshineChart(points, xDomain, xTicks) {
    const card = chartCard("history-sunshine");
    const series = [
        {
            color: "var(--accent-sun-core)",
            area: true,
            getValue: (p) => (typeof p.sunshineHrs === "number" ? p.sunshineHrs : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 140,
        minZero: true,
        yFormat: (v) => formatFixed(v, 1),
        xTicks,
        xScale: "index",
        tooltipTimeFormat: tooltipDateLabel,
        exportLabel: historyPeriodLabel(),
    });
}

function clearCharts() {
    for (const svg of document.querySelectorAll("#history-charts .chart-svg")) {
        while (svg.firstChild) svg.removeChild(svg.firstChild);
    }
}

// A month-range point (unlike a day-range one) can span several calendar
// years, so its x-axis/tooltip labels always carry the year rather than
// relying on a single-year assumption like yearAxisLabel/tooltipDateLabel.
const monthlyAxisFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", year: "2-digit" });
function monthlyAxisLabel(ms) {
    return monthlyAxisFmt.format(new Date(ms));
}

const monthlyTooltipFmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
function monthlyTooltipLabel(ms) {
    return monthlyTooltipFmt.format(new Date(ms));
}

// Anchored at a month's UTC noon on the 1st, for the same reason dayToMs
// anchors at noon: these are whole-month aggregates with no timezone of
// their own, not real instants.
function monthToMs(year, month) {
    return Date.UTC(year, month - 1, 1, 12);
}

function ymIndex(year, month) {
    return year * 12 + (month - 1);
}

function monthlyRangeValues() {
    return {
        fromYear: Number(els.monthlyFromYear.value),
        fromMonth: Number(els.monthlyFromMonth.value),
        toYear: Number(els.monthlyToYear.value),
        toMonth: Number(els.monthlyToMonth.value),
    };
}

// Keeps the range valid after either edge changes, by snapping the other
// edge to match rather than allowing a "from" after the "to".
function clampMonthlyRange(justChanged) {
    const { fromYear, fromMonth, toYear, toMonth } = monthlyRangeValues();
    if (ymIndex(fromYear, fromMonth) <= ymIndex(toYear, toMonth)) return;

    if (justChanged === "from") {
        els.monthlyToYear.value = String(fromYear);
        els.monthlyToMonth.value = String(fromMonth);
    } else {
        els.monthlyFromYear.value = String(toYear);
        els.monthlyFromMonth.value = String(toMonth);
    }
}

// Like total(), but null (not 0) for an empty/no-data month, so a month
// with nothing recorded reads as a gap in the line rather than a false
// zero — distinguishing "no data yet" from "a genuinely dry month."
function sumOrNull(values) {
    const nums = values.filter((v) => typeof v === "number" && !Number.isNaN(v));
    return nums.length > 0 ? nums.reduce((sum, v) => sum + v, 0) : null;
}

// Buckets the day rows by calendar month and reduces each bucket to the
// averages/totals the Monthly Trends charts need. Walks every month in
// [fromYear/fromMonth, toYear/toMonth] explicitly (not just the months that
// happened to have rows), so a gap in the data shows as a gap in the chart
// at the right x-position instead of silently compressing the timeline.
function aggregateMonthly(days, fromYear, fromMonth, toYear, toMonth) {
    const byMonth = new Map();
    for (const d of days) {
        const key = d.date.slice(0, 7);
        let bucket = byMonth.get(key);
        if (!bucket) {
            bucket = [];
            byMonth.set(key, bucket);
        }
        bucket.push(d);
    }

    const points = [];
    let year = fromYear;
    let month = fromMonth;
    while (ymIndex(year, month) <= ymIndex(toYear, toMonth)) {
        const bucket = byMonth.get(`${year}-${pad2(month)}`) ?? [];
        points.push({
            t: monthToMs(year, month),
            avgHighF: average(bucket.map((d) => d.highF)),
            avgMeanF: average(bucket.map((d) => d.meanF)),
            avgLowF: average(bucket.map((d) => d.lowF)),
            avgPressureHpa: average(bucket.map((d) => d.pressureAvgHpa)),
            sunshineHrsTotal: sumOrNull(bucket.map((d) => d.sunshineHrs)),
            precipInTotal: sumOrNull(bucket.map((d) => d.precipIn)),
        });
        month++;
        if (month > 12) {
            month = 1;
            year++;
        }
    }
    return points;
}

// Names the range the Monthly Trends charts are currently showing (e.g.
// "Jan 2019 to Nov 2026") — see historyPeriodLabel above for the daily
// section's equivalent.
function monthlyTrendsPeriodLabel() {
    const fromMonth = els.monthlyFromMonth.options[els.monthlyFromMonth.selectedIndex]?.textContent ?? "";
    const toMonth = els.monthlyToMonth.options[els.monthlyToMonth.selectedIndex]?.textContent ?? "";
    return `${fromMonth} ${els.monthlyFromYear.value} to ${toMonth} ${els.monthlyToYear.value}`;
}

function renderMonthlyTempChart(points, xDomain, xTicks) {
    const card = chartCard("monthly-temp");
    const tempUnit = useMetric ? "°C" : "°F";
    const convert = (f) => (useMetric ? fToC(f) : f);
    const series = [
        { color: "var(--chart-red)", label: "High", getValue: (p) => (typeof p.avgHighF === "number" ? convert(p.avgHighF) : null) },
        { color: "var(--chart-secondary)", label: "Mean", getValue: (p) => (typeof p.avgMeanF === "number" ? convert(p.avgMeanF) : null) },
        { color: "var(--accent-rain)", label: "Low", getValue: (p) => (typeof p.avgLowF === "number" ? convert(p.avgLowF) : null) },
    ];

    const tooltipSeries = series.map(({ label, ...rest }) => rest);
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        tooltipSeries,
        height: 180,
        yFormat: (v) => `${formatFixed(v, 1)}${tempUnit}`,
        yAxisFormat: (v) => `${formatFixed(v, 0)}°`,
        xTicks,
        xScale: "index",
        tooltipTimeFormat: monthlyTooltipLabel,
        exportLabel: monthlyTrendsPeriodLabel(),
    });
}

function renderMonthlyPressureChart(points, xDomain, xTicks) {
    const card = chartCard("monthly-pressure");
    const pressureUnit = useMetric ? "hPa" : "inHg";
    const convert = (hpa) => (useMetric ? hpa : hpaToInHg(hpa));
    const places = useMetric ? 0 : 2;
    const axisPlaces = useMetric ? 1 : 2;
    const series = [
        {
            color: "var(--text-primary)",
            getValue: (p) => (typeof p.avgPressureHpa === "number" ? convert(p.avgPressureHpa) : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 180,
        yFormat: (v) => `${formatFixed(v, places)} ${pressureUnit}`,
        yAxisFormat: (v) => formatFixed(v, axisPlaces),
        xTicks,
        xScale: "index",
        tooltipTimeFormat: monthlyTooltipLabel,
        yTickDecimals: axisPlaces,
        yTickPreferredStep: useMetric ? 0.5 : 0.05,
        exportLabel: monthlyTrendsPeriodLabel(),
    });
}

function renderMonthlySunshineChart(points, xDomain, xTicks) {
    const card = chartCard("monthly-sunshine");
    const series = [
        {
            color: "var(--accent-sun-core)",
            area: true,
            getValue: (p) => (typeof p.sunshineHrsTotal === "number" ? p.sunshineHrsTotal : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 140,
        minZero: true,
        yFormat: (v) => `${formatFixed(v, 1)}`,
        xTicks,
        xScale: "index",
        tooltipTimeFormat: monthlyTooltipLabel,
        exportLabel: monthlyTrendsPeriodLabel(),
    });
}

function renderMonthlyRainChart(points, xDomain, xTicks) {
    const card = chartCard("monthly-rain");
    const rainUnit = useMetric ? "mm" : "in";
    const convert = (inches) => (useMetric ? inToMm(inches) : inches);
    const places = useMetric ? 1 : 2;
    const series = [
        {
            color: "var(--accent-rain)",
            mode: "bar",
            getValue: (p) => (typeof p.precipInTotal === "number" ? convert(p.precipInTotal) : null),
        },
    ];
    renderTimeChart({
        wrapEl: card.querySelector(".chart-wrap"),
        xaxisEl: card.querySelector(".chart-xaxis"),
        points,
        xDomain,
        series,
        height: 140,
        minZero: true,
        yFormat: (v) => `${formatFixed(v, places)} ${rainUnit}`,
        yAxisFormat: (v) => formatFixed(v, places),
        xTicks,
        xScale: "index",
        tooltipTimeFormat: monthlyTooltipLabel,
        yTickDecimals: places,
        yTickPreferredStep: useMetric ? 1 : 0.1,
        exportLabel: monthlyTrendsPeriodLabel(),
    });
}

function clearMonthlyCharts() {
    for (const svg of document.querySelectorAll("#monthly-charts .chart-svg")) {
        while (svg.firstChild) svg.removeChild(svg.firstChild);
    }
}

function renderMonthly() {
    if (monthlyPoints.length === 0) {
        clearMonthlyCharts();
        return;
    }

    // A single-month range would otherwise collapse the x-domain to one
    // instant and divide by zero in the chart's scale — padded a half
    // month either side instead, same idea as the daily section's
    // single-day padding.
    const HALF_MONTH_MS = 15 * 24 * 60 * 60 * 1000;
    const xDomain = monthlyPoints.length > 1
        ? [monthlyPoints[0].t, monthlyPoints[monthlyPoints.length - 1].t]
        : [monthlyPoints[0].t - HALF_MONTH_MS, monthlyPoints[0].t + HALF_MONTH_MS];
    const xTicks = pickTicks(monthlyPoints.length, (i) => monthlyAxisLabel(monthlyPoints[i].t));

    renderMonthlyTempChart(monthlyPoints, xDomain, xTicks);
    renderMonthlyPressureChart(monthlyPoints, xDomain, xTicks);
    renderMonthlySunshineChart(monthlyPoints, xDomain, xTicks);
    renderMonthlyRainChart(monthlyPoints, xDomain, xTicks);
}

function dayOfMonth(dateString) {
    return Number(dateString.slice(8, 10));
}

function tempCellText(f) {
    if (typeof f !== "number") return "–";
    return `${formatFixed(useMetric ? fToC(f) : f, 1)}`;
}

function rainCellText(inches) {
    if (typeof inches !== "number") return "–";
    const places = useMetric ? 1 : 2;
    return `${formatFixed(useMetric ? inToMm(inches) : inches, places)}`;
}

function average(values) {
    const nums = values.filter((v) => typeof v === "number" && !Number.isNaN(v));
    return nums.length > 0 ? nums.reduce((sum, v) => sum + v, 0) / nums.length : null;
}

function total(values) {
    return values.filter((v) => typeof v === "number" && !Number.isNaN(v)).reduce((sum, v) => sum + v, 0);
}

function appendCell(row, text) {
    const td = document.createElement("td");
    td.textContent = text;
    row.appendChild(td);
}

// A record cell carries both the value and the year it happened, the year
// in a smaller/muted span — appendCell alone can't express that.
function appendRecordCell(row, value, year, formatFn) {
    const td = document.createElement("td");
    if (typeof value === "number") {
        td.appendChild(document.createTextNode(formatFn(value)));
        if (typeof year === "number") {
            const yearSpan = document.createElement("span");
            yearSpan.className = "record-year";
            yearSpan.textContent = ` (${year})`;
            td.appendChild(yearSpan);
        }
    } else {
        td.textContent = "–";
    }
    row.appendChild(td);
}

function clearTable() {
    els.historyTableSection.hidden = true;
    els.historyTableBody.innerHTML = "";
    els.historyTableFoot.innerHTML = "";
}

// The table only makes sense for a single month — a year's worth of rows
// (365) would be unreadable — so it stays hidden in year mode regardless of
// whether `days` has data.
function renderHistoryTable() {
    if (rangeMode !== "month" || days.length === 0) {
        clearTable();
        return;
    }

    els.historyTableSection.hidden = false;
    els.historyTableBody.innerHTML = "";
    els.historyTableFoot.innerHTML = "";

    const recordsByDay = new Map((monthRecords ?? []).map((r) => [r.day, r]));

    for (const d of days) {
        const row = document.createElement("tr");
        const record = recordsByDay.get(dayOfMonth(d.date));
        const clim = climatologyForDate(climatologyByDay, d.date);

        appendCell(row, String(dayOfMonth(d.date)));
        appendCell(row, tempCellText(d.highF));
        appendCell(row, tempCellText(d.lowF));
        appendCell(row, tempCellText(clim?.tmax));
        appendCell(row, tempCellText(clim?.tmin));
        appendRecordCell(row, record?.recordHighF, record?.recordHighYear, tempCellText);
        appendRecordCell(row, record?.recordLowF, record?.recordLowYear, tempCellText);
        appendCell(row, rainCellText(d.precipIn));
        appendRecordCell(row, record?.recordPrecipIn, record?.recordPrecipYear, rainCellText);

        els.historyTableBody.appendChild(row);
    }

    // Cumulative row: averages for the temperature columns, a total for
    // rain — the record columns have no sensible single-row aggregate, so
    // they're left blank rather than, say, the single coldest/hottest/
    // wettest record of the month (which would read as "the record for the
    // whole month" and overstate what it actually means).
    const footRow = document.createElement("tr");
    appendCell(footRow, "Month");
    appendCell(footRow, tempCellText(average(days.map((d) => d.highF))));
    appendCell(footRow, tempCellText(average(days.map((d) => d.lowF))));
    appendCell(footRow, tempCellText(average(days.map((d) => climatologyForDate(climatologyByDay, d.date)?.tmax))));
    appendCell(footRow, tempCellText(average(days.map((d) => climatologyForDate(climatologyByDay, d.date)?.tmin))));
    appendCell(footRow, "–");
    appendCell(footRow, "–");
    appendCell(footRow, rainCellText(total(days.map((d) => d.precipIn))));
    appendCell(footRow, "–");
    els.historyTableFoot.appendChild(footRow);
}

function render() {
    els.unitToggle.textContent = useMetric ? "°C" : "°F";

    // Initialize column titles with units
    const tempUnit = useMetric ? "°C" : "°F";
    const rainUnit = useMetric ? "mm" : "in";

    const tempColTitles = ["High", "Low", "Avg High", "Avg Low", "Record High", "Record Low"];
    const rainColTitles = ["Rain", "Record Rain"];

    els.historyTempCols.forEach((element, idx) => {
        element.innerHTML = `${tempColTitles[idx]}<br>(${tempUnit})`;
    });

    els.historyPrecipCols.forEach((element, idx) => {
        element.innerHTML = `${rainColTitles[idx]}<br>(${rainUnit})`;
    });

    const showYearCharts = rangeMode === "year";
    chartCard("history-pressure").hidden = !showYearCharts;
    chartCard("history-sunshine").hidden = !showYearCharts;

    if (days.length === 0) {
        clearCharts();
        clearTable();
        return;
    }

    const points = days.map((d) => {
        const clim = climatologyForDate(climatologyByDay, d.date);
        return {
            t: dayToMs(d.date),
            highF: d.highF,
            meanF: d.meanF,
            lowF: d.lowF,
            precipIn: d.precipIn,
            avgHighF: clim?.tmax ?? null,
            avgMeanF: clim?.tmean ?? null,
            avgLowF: clim?.tmin ?? null,
            pressureAvgHpa: d.pressureAvgHpa,
            sunshineHrs: d.sunshineHrs,
        };
    });
    // A single-row month (e.g. viewing the current month on its first day)
    // would otherwise collapse the x-domain to one instant and divide by
    // zero in the chart's scale — padded a half day either side instead.
    const xDomain = points.length > 1
        ? [points[0].t, points[points.length - 1].t]
        : [points[0].t - 12 * 60 * 60 * 1000, points[0].t + 12 * 60 * 60 * 1000];
    const xTicks = rangeMode === "year"
        ? monthStartTicks(points)
        : pickTicks(points.length, (i) => dayAxisLabel(points[i].t));

    renderHistoryTempChart(points, xDomain, xTicks);
    renderHistoryRainChart(points, xDomain, xTicks);
    if (showYearCharts) {
        renderHistoryPressureChart(points, xDomain, xTicks);
        renderHistorySunshineChart(points, xDomain, xTicks);
    }
    renderHistoryTable();
}

// Guards against an in-flight request resolving after a newer one — the
// spreadsheet's backend doesn't guarantee responses land in request order,
// so without this a slow small request (say, a month) could overwrite a
// slower-starting but already-finished large one (a year) if the user
// switches the selection again before the first settles.
let fetchToken = 0;

async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Request failed: ${res.status} ${res.body}`);
    return res.json();
}

// Caches /api/history-range responses by their [start, end] span. The daily
// section and Monthly Trends both hit this same endpoint, and users tend to
// narrow an already-fetched range (a year down to one month, or a wide
// custom month range down to a smaller one) far more often than they widen
// it — a request whose span falls entirely inside one already fetched is
// served from that cached payload instead of re-hitting the spreadsheet API.
// Keyed by plain "YYYY-MM-DD" string comparison, which works directly since
// that format sorts lexicographically the same as chronologically.
const historyRangeCache = [];

async function fetchHistoryRangeCached(start, end) {
    const hit = historyRangeCache.find((entry) => start >= entry.start && end <= entry.end);
    if (hit) {
        return { days: hit.days.filter((d) => d.date >= start && d.date <= end) };
    }

    const data = await fetchJson(`/api/history-range?start=${start}&end=${end}`);
    if (data && Array.isArray(data.days)) {
        historyRangeCache.push({ start, end, days: data.days });
    }
    return data;
}

async function fetchHistory() {
    const token = ++fetchToken;
    const { start, end } = currentRange();
    const isMonthMode = rangeMode === "month";
    const month = Number(els.monthSelect.value);
    setStatus("Loading history…");

    const historyPromise = fetchHistoryRangeCached(start, end);
    // Records are a nice-to-have on top of the main history fetch — a
    // failure here shouldn't blank out the charts, so it's caught on its
    // own and just leaves the table's record columns as "–".
    const recordsPromise = isMonthMode
        ? fetchJson(`/api/month-records?month=${month}`).catch((err) => {
              console.error(err);
              return null;
          })
        : Promise.resolve(null);

    try {
        const [historyData, recordsData] = await Promise.all([historyPromise, recordsPromise]);
        if (!historyData || !Array.isArray(historyData.days)) throw new Error("Unexpected response shape");
        if (token !== fetchToken) return;

        days = historyData.days;
        monthRecords = isMonthMode && recordsData && Array.isArray(recordsData.days) ? recordsData.days : null;
        setStatus(days.length === 0 ? "No data available for this period." : "");
        render();
    } catch (err) {
        if (token !== fetchToken) return;
        days = [];
        monthRecords = null;
        setStatus("Unable to load history right now.", "error");
        render();
    }
}

function setRangeMode(mode) {
    rangeMode = mode;
    updateControlsVisibility();
    fetchHistory();
}

// A separate status line/fetch-token pair from the daily section's (setStatus
// is hardwired to els.statusLine) — the two sections load independently and
// shouldn't block or race each other.
let monthlyFetchToken = 0;

function setMonthlyStatus(text, state) {
    els.monthlyStatusLine.textContent = text;
    if (state) {
        els.monthlyStatusLine.setAttribute("data-state", state);
    } else {
        els.monthlyStatusLine.removeAttribute("data-state");
    }
}

async function fetchMonthlyHistory() {
    const token = ++monthlyFetchToken;
    const { fromYear, fromMonth, toYear, toMonth } = monthlyRangeValues();
    const start = `${fromYear}-${pad2(fromMonth)}-01`;
    const end = `${toYear}-${pad2(toMonth)}-${pad2(daysInMonth(toYear, toMonth))}`;
    setMonthlyStatus("Loading monthly averages…");

    try {
        const data = await fetchHistoryRangeCached(start, end);
        if (!data || !Array.isArray(data.days)) throw new Error("Unexpected response shape");
        if (token !== monthlyFetchToken) return;

        monthlyPoints = aggregateMonthly(data.days, fromYear, fromMonth, toYear, toMonth);
        setMonthlyStatus(monthlyPoints.length === 0 ? "No data available for this range." : "");
        renderMonthly();
    } catch (err) {
        if (token !== monthlyFetchToken) return;
        monthlyPoints = [];
        setMonthlyStatus("Unable to load monthly trends right now.", "error");
        renderMonthly();
    }
}

els.unitToggle.addEventListener("click", () => {
    useMetric = !useMetric;
    localStorage.setItem("units", useMetric ? "metric" : "imperial");
    render();
    renderMonthly();
});

els.rangeModeMonth.addEventListener("click", () => setRangeMode("month"));
els.rangeModeYear.addEventListener("click", () => setRangeMode("year"));
els.historyPrev.addEventListener("click", () => shiftHistory(-1));
els.historyNext.addEventListener("click", () => shiftHistory(1));
// The month/year selects only update their own enabled/disabled nav-arrow
// state live — the actual (re)fetch waits for the Go button, so picking
// through several months/years in a row doesn't fire a request per click.
els.monthSelect.addEventListener("change", updateNavButtons);
els.yearSelect.addEventListener("change", updateNavButtons);
els.historyGo.addEventListener("click", fetchHistory);

els.monthlyFromMonth.addEventListener("change", () => clampMonthlyRange("from"));
els.monthlyFromYear.addEventListener("change", () => clampMonthlyRange("from"));
els.monthlyToMonth.addEventListener("change", () => clampMonthlyRange("to"));
els.monthlyToYear.addEventListener("change", () => clampMonthlyRange("to"));
els.monthlyGo.addEventListener("click", fetchMonthlyHistory);

// Read live at click time (rather than baked in once) so the exported file
// always names the month/year actually showing, not whatever was selected
// when the page loaded.
function historyTableLabel() {
    const monthName = els.monthSelect.options[els.monthSelect.selectedIndex]?.textContent ?? "history";
    return `history-${monthName}-${els.yearSelect.value}`;
}
addExportButtons(els.historyTableSection, {
    onSvg: () => exportTableAsSvg(els.historyTableSection, historyTableLabel()),
    onPng: () => exportTableAsPng(els.historyTableSection, historyTableLabel()),
});

populateSelects();
const today = pacificToday();
els.monthSelect.value = String(today.month);
els.yearSelect.value = String(today.year);
updateControlsVisibility();
fetchHistory();

// Best-effort and independent of the main history fetch: the daily
// section's Avg High/Mean/Low series/columns just render as gaps until
// this resolves, rather than blocking the rest of the page on it.
fetchClimatologyNormals()
    .then((byDay) => {
        climatologyByDay = byDay;
        render();
    })
    .catch((err) => console.error(err));

// Monthly Trends defaults to the current calendar year, same convention as
// the daily section's own "Year" range mode (full Jan-Dec even if the year
// isn't over yet).
populateMonthlySelects();
els.monthlyFromMonth.value = "1";
els.monthlyFromYear.value = String(today.year);
els.monthlyToMonth.value = "12";
els.monthlyToYear.value = String(today.year);
fetchMonthlyHistory();

// This page has no other reason to fetch live station data, so the banner
// swap (shared with the dashboard/forecast pages via banner.js) runs on its
// own independent poll.
fetchCurrentForBanner();
setInterval(fetchCurrentForBanner, BANNER_POLL_INTERVAL_MS);

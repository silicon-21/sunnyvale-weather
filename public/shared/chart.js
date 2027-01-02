// Shared SVG time-series chart engine, used by the dashboard's history
// graphs (script.js) and the forecast page's hourly graphs (forecast.js).
// Every chart renders into a fixed CHART_W x `height` viewBox that scales
// with its container via the SVG's own width:100%, so hover math has to work
// in viewBox units (see ensureChartHover) rather than screen pixels.

const CHART_W = 600;
const CHART_PAD = { left: 36, right: 8, top: 10, bottom: 6 };
const X_TICK_FRACTIONS = [0, 0.25, 0.5, 0.75, 1];

const clockFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" });
function formatClockTime(ms) {
    return clockFmt.format(new Date(ms));
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function svgEl(tag, attrs) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
}

// Pads the data's own min/max rather than using fixed scales — these are
// auto-scaled so e.g. a calm day's wind chart isn't all flat line at the
// bottom of a 0-40 scale. minZero forces the floor to 0 for quantities that
// can't go negative.
function niceDomain(values, { minZero = false } = {}) {
    const nums = values.filter((v) => typeof v === "number" && !Number.isNaN(v));
    if (nums.length === 0) return [0, 1];
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    if (minZero) return [0, max <= 0 ? 1 : max * 1.15];
    if (min === max) return [min - 1, max + 1];
    const pad = (max - min) * 0.15;
    return [min - pad, max + pad];
}

function roundTo(value, decimals) {
    return Number(value.toFixed(decimals));
}

function ticksForStep(lo, hi, step, decimals) {
    const ticks = [];
    const start = Math.ceil((lo - step * 1e-9) / step) * step;
    for (let v = start; v <= hi + step * 1e-6; v += step) {
        ticks.push(roundTo(v, decimals));
    }
    return ticks;
}

// base, 2*base, 5*base, 10*base, 20*base, 50*base, ... — the standard
// "nice number" progression, scaled to start at an arbitrary base step
// instead of 1 (so it can generate either the plain 1-2-5 sequence or a
// multiples-of-5 family, by passing base=1 or base=5 respectively).
function* stepSequence(base) {
    let magnitude = 1;
    while (true) {
        for (const m of [1, 2, 5]) yield base * m * magnitude;
        magnitude *= 10;
    }
}

function firstStepAtLeast(sequence, minValue) {
    for (const step of sequence) {
        if (step >= minValue - minValue * 1e-9) return step;
    }
    return undefined;
}

const MIN_NICE_TICKS = 3;

// Picks "nice" axis tick values within the domain rather than naively
// dividing it into equal fractions — the old approach produced labels with
// implied precision the data doesn't have (e.g. a ~11.2-wide step rounding
// to "11, 22, 34, 45"). Tries `preferredStep` (and its round multiples)
// first, and only falls back to a finer plain 1-2-5 progression when the
// preferred step would leave too few gridlines to usefully fill the
// chart's vertical space. `decimals` caps how fine a tick value may ever
// be (0 = integers only).
function niceTicks([lo, hi], { targetCount = 4, decimals = 0, preferredStep = 5 } = {}) {
    if (!(hi > lo)) return [roundTo(lo, decimals)];
    const minStep = Math.pow(10, -decimals);
    const rawStep = (hi - lo) / targetCount;

    const preferred = firstStepAtLeast(stepSequence(preferredStep), rawStep);
    if (preferred !== undefined) {
        const ticks = ticksForStep(lo, hi, preferred, decimals);
        if (ticks.length >= MIN_NICE_TICKS) return ticks;
    }

    const fine = firstStepAtLeast(stepSequence(minStep), rawStep);
    return ticksForStep(lo, hi, fine, decimals);
}

// Renders each tick's label at its own exact horizontal position (as a
// percentage of the shared CHART_W coordinate space, which .chart-xaxis's
// CSS keeps in lockstep with the SVG plot via absolute positioning) rather
// than spreading a fixed number of labels evenly across the row — needed
// because `ticks` isn't always evenly spaced (see xTicks in renderTimeChart).
// The first/last labels are anchored by their own left/right edge rather
// than centered, so they don't overhang the card.
function renderXAxisLabels(xaxisEl, ticks) {
    xaxisEl.innerHTML = "";
    ticks.forEach((tick, i) => {
        const span = document.createElement("span");
        span.textContent = tick.label;
        span.style.left = `${(tick.x / CHART_W) * 100}%`;
        span.style.transform = i === 0 ? "translateX(0)" : i === ticks.length - 1 ? "translateX(-100%)" : "translateX(-50%)";
        xaxisEl.appendChild(span);
    });
}

// Scatter dots render as an <ellipse> rather than a <circle> because the
// chart's viewBox is stretched non-uniformly to fill its container
// (preserveAspectRatio="none" — see the file header), so a fixed r would
// come out taller than wide (or vice versa) whenever the container's aspect
// ratio departs from the viewBox's, which is common on narrow/mobile
// widths. Measuring the SVG's actual rendered box lets us pick per-axis
// radii that land back on a true circle in screen pixels.
const SCATTER_DOT_R_PX = 2.4;

function scatterDotRadii(svg, viewBoxHeight) {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { rx: SCATTER_DOT_R_PX, ry: SCATTER_DOT_R_PX };
    return {
        rx: SCATTER_DOT_R_PX / (rect.width / CHART_W),
        ry: SCATTER_DOT_R_PX / (rect.height / viewBoxHeight),
    };
}

// The y-axis tick labels are plain SVG <text>, so the same non-uniform
// stretch distorts them too — their font comes out taller or shorter than it
// should (worse the further the chart's rendered aspect ratio departs from
// its viewBox's, e.g. a short wide card or a tall narrow one). Unlike the
// scatter dots, a <text> element doesn't have separate x/y "radii" to
// correct independently, so instead this counter-scales each label
// vertically, around its own anchor point, by exactly the ratio needed to
// cancel the viewBox's own vertical-vs-horizontal scale mismatch — leaving
// the label's rendered size matched to its horizontal (unstretched) scale,
// same as everything else sized in screen pixels (vector-effect:
// non-scaling-stroke) rather than viewBox units.
function axisTextYCorrection(svg, viewBoxHeight) {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 1;
    return (rect.width / CHART_W) / (rect.height / viewBoxHeight);
}

function correctAxisTextScale(svg, viewBoxHeight) {
    const correction = axisTextYCorrection(svg, viewBoxHeight);
    for (const text of svg.querySelectorAll(".chart-axis-text")) {
        const x = text.getAttribute("x");
        const y = text.getAttribute("y");
        text.setAttribute("transform", `translate(${x} ${y}) scale(1 ${correction}) translate(${-x} ${-y})`);
    }
}

// Keeps scatter dots circular and axis labels un-stretched across resizes
// (e.g. a phone rotation) by re-measuring the SVG and correcting the
// already-rendered elements in place, rather than requiring a full chart
// re-render. Bound once per chart, like ensureChartHover.
function ensureChartResize(wrapEl) {
    if (wrapEl.dataset.resizeBound) return;
    wrapEl.dataset.resizeBound = "1";
    const svg = wrapEl.querySelector(".chart-svg");
    const ro = new ResizeObserver(() => {
        const state = wrapEl._chartState;
        if (!state) return;
        const { rx, ry } = scatterDotRadii(svg, state.height);
        for (const dot of svg.querySelectorAll(".chart-scatter-dot")) {
            dot.setAttribute("rx", rx);
            dot.setAttribute("ry", ry);
        }
        correctAxisTextScale(svg, state.height);
    });
    ro.observe(svg);
}

// Hover/touch crosshair + tooltip, bound once per chart and driven off
// whatever `wrapEl._chartState` the most recent render left behind — so a
// re-render just swaps the state the listener reads, no listener churn.
function ensureChartHover(wrapEl) {
    if (wrapEl.dataset.hoverBound) return;
    wrapEl.dataset.hoverBound = "1";
    const svg = wrapEl.querySelector(".chart-svg");
    const tooltip = wrapEl.querySelector(".chart-tooltip");

    function update(clientX) {
        const state = wrapEl._chartState;
        if (!state) return;
        const rect = svg.getBoundingClientRect();
        if (rect.width === 0) return;

        // The plotted data only spans [state.plotLeft, state.plotRight] of the
        // viewBox (the rest is the y-axis label gutter), so the cursor
        // fraction has to be measured against that inset range, not the full
        // SVG width — otherwise every lookup resolves to a later point than
        // the cursor's actual position.
        const localX = clamp(clientX - rect.left, 0, rect.width);
        const viewBoxX = (localX / rect.width) * CHART_W;
        const { plotLeft, plotRight } = state;
        const relX = clamp((viewBoxX - plotLeft) / (plotRight - plotLeft), 0, 1);

        // Index mode: each point owns an equal-width "band" of the plot
        // (see xScale in renderTimeChart), so the cursor's band is just its
        // fraction of the point count — no need to search, unlike time mode
        // below where points aren't necessarily evenly spaced.
        let nearest = null;
        let nearestIdx = -1;
        if (state.indexMode) {
            nearestIdx = clamp(Math.round(relX * state.points.length - 0.5), 0, state.points.length - 1);
            nearest = state.points[nearestIdx];
        } else {
            const xValue = state.xDomain[0] + relX * (state.xDomain[1] - state.xDomain[0]);
            let nearestDist = Infinity;
            for (const p of state.points) {
                const d = Math.abs(p.t - xValue);
                if (d < nearestDist) {
                    nearestDist = d;
                    nearest = p;
                }
            }
        }
        if (!nearest) return;

        const px = state.indexMode ? state.scaleX(nearestIdx) : state.scaleX(nearest.t);
        state.crosshair.setAttribute("x1", px);
        state.crosshair.setAttribute("x2", px);
        state.crosshair.removeAttribute("display");

        tooltip.innerHTML = "";
        const timeEl = document.createElement("div");
        timeEl.className = "tooltip-time";
        timeEl.textContent = (state.tooltipTimeFormat ?? formatClockTime)(nearest.t);
        tooltip.appendChild(timeEl);

        for (const s of state.tooltipSeries) {
            const value = s.getValue(nearest);
            if (typeof value !== "number" || Number.isNaN(value)) continue;
            const format = s.format ?? state.yFormat;
            const row = document.createElement("div");
            row.className = "tooltip-row";
            const dot = document.createElement("span");
            dot.className = "tooltip-dot";
            dot.style.background = s.color;
            row.appendChild(dot);
            const text = document.createElement("span");
            if (s.label) {
                // boldLabel marks out one series (e.g. the current year, among
                // many on a crowded chart) so its name still stands out even
                // though every row otherwise reads the same.
                const labelEl = document.createElement(s.boldLabel ? "strong" : "span");
                labelEl.textContent = `${s.label}: `;
                text.appendChild(labelEl);
                labelEl.appendChild(document.createTextNode(format(value)));
            } else {
                text.textContent = format(value);
            }
            row.appendChild(text);
            tooltip.appendChild(row);
        }

        tooltip.hidden = false;
        const wrapWidth = wrapEl.clientWidth;
        const tooltipWidth = tooltip.offsetWidth;
        const pxReal = (px / CHART_W) * wrapWidth;
        let left = pxReal + 10;
        if (left + tooltipWidth > wrapWidth) left = pxReal - tooltipWidth - 10;
        tooltip.style.left = `${clamp(left, 0, Math.max(0, wrapWidth - tooltipWidth))}px`;
    }

    function hide() {
        tooltip.hidden = true;
        if (wrapEl._chartState) wrapEl._chartState.crosshair.setAttribute("display", "none");
    }

    svg.addEventListener("pointermove", (e) => update(e.clientX));
    svg.addEventListener("pointerdown", (e) => update(e.clientX));
    svg.addEventListener("pointerleave", hide);
}

// Width (in viewBox units) for one bar in a `mode: "bar"` series — derived
// from the typical spacing between the chart's own points (so it adapts to
// a month of daily bars vs. a year of them) rather than a fixed constant,
// leaving a visible gap between bars. `posX` is whichever position function
// the chart is actually using (see xScale in renderTimeChart) — time-based
// or index-based — so this works the same either way.
function barWidth(pts, posX, plotWidth) {
    if (pts.length < 2) return plotWidth * 0.1;
    const gaps = pts.slice(1).map((p, i) => posX(p) - posX(pts[i])).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    return Math.max(median * 0.7, 1);
}

// Generic time-series renderer shared by every chart on both pages. `series`
// entries are { color, label, getValue(point), area?, mode?, format?, opacity?, dash? }.
// `opacity` (line mode only) fades a series — e.g. a climatological average
// plotted in the same hue as its recorded counterpart, but lighter. `dash`
// (line mode only, a valid SVG stroke-dasharray value e.g. "6 3") marks a
// series as a reference line rather than recorded data — e.g. a
// climatological normal plotted alongside several solid per-year/season
// lines — without needing a color that competes with the rest of the
// palette.
// Per-series `mode: "scatter"` (overriding the chart-level default) draws
// dots instead of a connected line — used for wind direction, which wraps at
// 0/360, and for event-like readings (a gust, say) rather than a continuous
// quantity. `mode: "bar"` draws one rect per point, anchored to the 0
// baseline — used for daily/monthly rainfall totals, where each point is a
// discrete period rather than a continuous reading. `format` overrides the
// chart-level `yFormat` for that series' tooltip row only — used when series
// share one scale but not a unit (rain total vs. rate). `xAxisFormat`
// overrides the default fixed day-boundary x-axis labels — see
// renderXAxisLabels. `tooltipTimeFormat` overrides the tooltip's own time
// line (default: a clock time) — needed wherever a point represents a whole
// day rather than a moment within one. `tooltipSeries` overrides which
// series appear in the tooltip and in what order — defaults to `series`
// itself (same order the lines are drawn in), but a caller can pass its own
// list (reusing the same getValue/color/label/format shape) when it wants a
// different tooltip order than draw order (e.g. so an occluded line's value
// still reads first) or wants to leave some series out of the tooltip
// entirely. A tooltipSeries entry with no `label` shows just its value (no
// "Name: " prefix) — useful on a simple chart where the legend/swatch
// already makes each row's identity obvious and spelling it out again in
// the tooltip is just noise. `boldLabel: true` renders that entry's label in
// <strong> — for a chart with many same-role series (e.g. one per year)
// where the label still earns its keep, but one entry (the current year)
// should stand out from the rest. `xScale: "index"` (default "time") treats
// `points` as evenly-spaced categorical buckets instead of a continuous
// timeline — each point gets an equal-width slot of the plot, centered at
// `(i + 0.5) / points.length`, so gridlines/bars are always evenly spaced
// in pixels and the first/last bars sit a half-slot in from the plot edges
// instead of overhanging them. Use this wherever the points are discrete,
// roughly-equal-length calendar units whose exact real-world length varies
// (e.g. one bar per calendar month — 28 to 31 days), where a genuine
// elapsed-time axis would stretch that variation into uneven bar widths and
// gridline spacing most people read as a rendering glitch rather than a
// meaningful signal. `xTicks` overrides the default 5 evenly-spaced
// gridlines/labels with an explicit list — `{t, label}` in time mode, or
// `{i, label}` (point index) in index mode — needed wherever the default
// spacing doesn't land where the caller wants (e.g. pickTicks in history.js,
// which steps through points at a fixed index interval so ticks stay evenly
// spaced even when that means the last one falls short of the final point).
// `exportLabel` names the period this particular render is showing (e.g. "Nov
// 2026", "Jan 2019 to Nov 2026") — the caller's own job, since only it knows
// what's currently selected; used (prefixed with the card's own title) to
// name the file when a viewer uses the "Save as PNG/SVG" buttons (export.js).
// Falls back to just the card's title if omitted.
function renderTimeChart({
    wrapEl,
    xaxisEl,
    points,
    xDomain,
    series,
    tooltipSeries,
    height,
    yFormat,
    yAxisFormat,
    xAxisFormat,
    xTicks,
    xScale = "time",
    tooltipTimeFormat,
    mode = "line",
    yDomain: yDomainOverride,
    yTicks: yTicksOverride,
    yTickDecimals = 0,
    yTickPreferredStep = 5,
    minZero = false,
    exportLabel,
}) {
    const indexMode = xScale === "index";
    const svg = wrapEl.querySelector(".chart-svg");
    svg.setAttribute("viewBox", `0 0 ${CHART_W} ${height}`);
    // .chart-wrap's CSS only sets a height as a pre-render fallback — pinning
    // it to the caller's own `height` here keeps the container in lockstep
    // with the viewBox's vertical size, so the only non-uniform stretch left
    // for axisTextYCorrection/scatterDotRadii to correct for is the
    // responsive *width*, not a height mismatch nobody asked for (a caller
    // passing a taller `height` now actually renders taller, rather than
    // silently exaggerating that stretch inside a box that never grew).
    wrapEl.style.height = `${height}px`;
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const yDomain = yDomainOverride ?? niceDomain(points.flatMap((p) => series.map((s) => s.getValue(p))), { minZero });
    const axisFormat = yAxisFormat ?? yFormat;

    const plotLeft = CHART_PAD.left;
    const plotRight = CHART_W - CHART_PAD.right;
    const plotTop = CHART_PAD.top;
    const plotBottom = height - CHART_PAD.bottom;

    // Index mode takes a point's position in `points` (not its timestamp) as
    // the scale's input — every point is the same "width" apart regardless
    // of how much real time separates it from its neighbor. `posX` is the
    // position function series-rendering code should actually call per
    // point; it exists so that code doesn't need its own indexMode branches.
    const scaleX = indexMode
        ? (i) => plotLeft + ((i + 0.5) / points.length) * (plotRight - plotLeft)
        : (t) => plotLeft + ((t - xDomain[0]) / (xDomain[1] - xDomain[0])) * (plotRight - plotLeft);
    const posX = indexMode ? (p) => scaleX(p.i) : (p) => scaleX(p.t);
    const scaleY = (v) => plotBottom - ((v - yDomain[0]) / (yDomain[1] - yDomain[0])) * (plotBottom - plotTop);

    // Vertical gridlines at the same positions the x-axis labels mark.
    // Default (no xTicks) ticks are plain fractions of the x-axis — exactly
    // right for a continuous/near-uniform domain (a day of near-continuous
    // samples, a range of equal-length calendar days) where every fraction
    // already lands on or next to a real point; see renderTimeChart's doc
    // comment for why a caller with unevenly-spaced (but still discrete)
    // points wants xScale: "index" plus its own xTicks instead.
    const defaultHourLabels = ["12am", "6am", "12pm", "6pm", "12am"];
    const xTickDefs =
        xTicks ??
        (indexMode
            ? X_TICK_FRACTIONS.map((frac) => ({ i: Math.round(frac * (points.length - 1)) }))
            : X_TICK_FRACTIONS.map((frac) => ({ t: xDomain[0] + frac * (xDomain[1] - xDomain[0]) })));
    const xTickPositions = xTickDefs.map((tick, i) => ({
        x: indexMode ? scaleX(tick.i) : scaleX(tick.t),
        label: tick.label ?? (xAxisFormat ? xAxisFormat(indexMode ? points[tick.i].t : tick.t) : defaultHourLabels[i]),
    }));
    for (const { x } of xTickPositions) {
        svg.appendChild(svgEl("line", { x1: x, x2: x, y1: plotTop, y2: plotBottom, class: "chart-grid-line" }));
    }

    const yTicks =
        yTicksOverride ??
        niceTicks(yDomain, { targetCount: 4, decimals: yTickDecimals, preferredStep: yTickPreferredStep }).map((v) => ({
            value: v,
            label: axisFormat(v),
        }));
    for (const tick of yTicks) {
        const y = scaleY(tick.value);
        svg.appendChild(svgEl("line", { x1: plotLeft, x2: plotRight, y1: y, y2: y, class: "chart-grid-line" }));
        const text = svgEl("text", { x: 2, y: y + 3, class: "chart-axis-text" });
        text.textContent = tick.label;
        svg.appendChild(text);
    }
    correctAxisTextScale(svg, height);

    for (const s of series) {
        const seriesMode = s.mode ?? mode;
        const pts = points
            .map((p, i) => ({ i, t: p.t, v: s.getValue(p) }))
            .filter((p) => typeof p.v === "number" && !Number.isNaN(p.v));
        if (pts.length === 0) continue;

        if (seriesMode === "scatter") {
            const { rx, ry } = scatterDotRadii(svg, height);
            for (const p of pts) {
                const dot = svgEl("ellipse", { cx: posX(p), cy: scaleY(p.v), rx, ry, class: "chart-scatter-dot" });
                dot.style.fill = s.color;
                svg.appendChild(dot);
            }
            continue;
        }

        if (seriesMode === "bar") {
            const width = barWidth(pts, posX, plotRight - plotLeft);
            const baseline = scaleY(Math.max(yDomain[0], 0));
            for (const p of pts) {
                const cx = posX(p);
                const y = scaleY(p.v);
                // In index mode every point already sits a half-slot in
                // from the plot edges (see xScale above), so this is just a
                // defensive clamp for time mode's continuous axis, where a
                // bar centered exactly on the first/last point would
                // otherwise stick out past the plot area by half its own
                // width.
                let barX = cx - width / 2;
                let barW = width;
                if (barX < plotLeft) {
                    barW -= plotLeft - barX;
                    barX = plotLeft;
                }
                if (barX + barW > plotRight) barW = plotRight - barX;
                const rect = svgEl("rect", {
                    x: barX,
                    y: Math.min(y, baseline),
                    width: Math.max(barW, 0),
                    height: Math.abs(baseline - y),
                    class: "chart-bar",
                });
                rect.style.fill = s.color;
                svg.appendChild(rect);
            }
            continue;
        }

        if (s.area) {
            const baseline = scaleY(Math.max(yDomain[0], 0));
            let d = `M ${posX(pts[0])},${baseline}`;
            for (const p of pts) d += ` L ${posX(p)},${scaleY(p.v)}`;
            d += ` L ${posX(pts[pts.length - 1])},${baseline} Z`;
            const area = svgEl("path", { d, class: "chart-series-area" });
            area.style.fill = s.color;
            svg.appendChild(area);
        }

        let d = `M ${posX(pts[0])},${scaleY(pts[0].v)}`;
        for (const p of pts.slice(1)) d += ` L ${posX(p)},${scaleY(p.v)}`;
        const path = svgEl("path", { d, class: "chart-series-line", "vector-effect": "non-scaling-stroke" });
        path.style.stroke = s.color;
        if (typeof s.opacity === "number") path.style.opacity = s.opacity;
        if (typeof s.strokeWidth === "number") path.style.strokeWidth = s.strokeWidth;
        if (s.dash) path.style.strokeDasharray = s.dash;
        svg.appendChild(path);
    }

    const crosshair = svgEl("line", {
        x1: plotLeft,
        x2: plotLeft,
        y1: plotTop,
        y2: plotBottom,
        class: "chart-crosshair",
        "vector-effect": "non-scaling-stroke",
        display: "none",
    });
    svg.appendChild(crosshair);

    wrapEl._chartState = {
        xDomain, points, series, tooltipSeries: tooltipSeries ?? series,
        scaleX, indexMode, yFormat, tooltipTimeFormat, crosshair, plotLeft, plotRight, height,
        exportLabel,
    };
    ensureChartHover(wrapEl);
    ensureChartResize(wrapEl);
    ensureChartExport(wrapEl);

    renderXAxisLabels(xaxisEl, xTickPositions);
}

// Wires up the "Save as PNG/SVG" buttons (see export.js) once per chart
// card — bound off the card itself, not wrapEl, since addExportButtons
// needs to move the card's own <h2> into a header row alongside them. The
// label is read fresh from wrapEl._chartState at click time (not captured
// here), since a re-render (new data, a different selected period) replaces
// that state wholesale — this is the one place that still has `wrapEl` in
// scope to read it back off of.
function ensureChartExport(wrapEl) {
    const card = wrapEl.closest(".chart-card");
    if (!card) return;
    function label() {
        const title = card.querySelector("h2")?.textContent ?? "chart";
        const period = wrapEl._chartState?.exportLabel;
        return period ? `${title} — ${period}` : title;
    }
    addExportButtons(card, {
        onSvg: () => exportChartAsSvg(card, label()),
        onPng: () => exportChartAsPng(card, label()),
    });
}

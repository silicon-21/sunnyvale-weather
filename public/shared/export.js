// "Save as SVG/PNG" for chart cards and data tables, so a chart or table can
// be posted elsewhere (forums, social media) as a normal, self-contained
// image file rather than a screenshot. Shared across every page via
// addExportButtons(); chart.js calls it for every chart card it renders,
// and each page's own script calls it once for its own data table(s).
//
// The tricky part in both cases is that the live DOM leans on the page's own
// stylesheet and CSS custom properties (theme colors, dark mode) to look
// right — neither of which exist once the content is serialized out into its
// own standalone SVG file. So every exported element gets its *resolved*
// paint/text properties (via getComputedStyle, which always returns the
// actual used color/size regardless of whether it came from a class or a
// var()) copied on as explicit inline styles, rather than carrying any
// class names or CSS variables into the export.

const SVGNS = "http://www.w3.org/2000/svg";
const XHTMLNS = "http://www.w3.org/1999/xhtml";

const EXPORT_PAD = 16;

function svgElNS(tag, attrs = {}) {
    const el = document.createElementNS(SVGNS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    return el;
}

function slugify(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "");
}

// `label` is expected to already carry whatever's needed to identify the
// file (chart/table name plus the period it's showing — a day, a month, a
// month range, etc. — built by each page's own script, which is the only
// place that knows which period is actually on screen). This intentionally
// does *not* stamp on the export date itself — a file saved today showing
// last November shouldn't be named after today.
function exportFilenameBase(label) {
    return `swx-${slugify(label)}`;
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

function serializeSvg(svgNode) {
    return new XMLSerializer().serializeToString(svgNode);
}

// Exports always render in light mode, independent of the site's own current
// theme (which may be dark, via prefers-color-scheme or an explicit
// data-theme="dark") — these files get posted elsewhere, where the viewer
// has no say in and no context for "this chart assumes a dark background".
// Setting data-theme="light" on <html> overrides both of those (see the
// :root[data-theme] / :root:not([data-theme="light"]) rules in style.css),
// so every getComputedStyle() read inside `fn` resolves against light-theme
// values. This never actually flashes the page: `fn` only reads styles
// synchronously (no awaiting mid-flight), and the attribute is restored
// before this function returns — i.e. before the browser gets a chance to
// paint the temporarily-changed state.
function withLightTheme(fn) {
    const root = document.documentElement;
    const previous = root.getAttribute("data-theme");
    root.setAttribute("data-theme", "light");
    try {
        return fn();
    } finally {
        if (previous === null) root.removeAttribute("data-theme");
        else root.setAttribute("data-theme", previous);
    }
}

// Copies a fixed set of resolved style properties from `srcEl` onto `dstEl`
// (its clone) as an explicit inline style, then recurses into children —
// `srcEl`/`dstEl` must have identical structure (i.e. dstEl came from
// srcEl.cloneNode(true) and hasn't been modified since), since children are
// paired up purely by index.
function inlineComputedStyle(srcEl, dstEl, props) {
    const computed = getComputedStyle(srcEl);
    const existing = dstEl.getAttribute("style");
    const resolved = props.map((p) => `${p}:${computed.getPropertyValue(p)}`).join(";");
    dstEl.setAttribute("style", existing ? `${existing};${resolved}` : resolved);
    for (let i = 0; i < srcEl.children.length; i++) {
        inlineComputedStyle(srcEl.children[i], dstEl.children[i], props);
    }
}

function rasterizeSvgToPng(svgString, width, height, scale, filename) {
    const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const ctx = canvas.getContext("2d");
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        canvas.toBlob((pngBlob) => {
            if (!pngBlob) return;
            downloadBlob(pngBlob, filename);
        }, "image/png");
    };
    img.onerror = (err) => {
        URL.revokeObjectURL(url);
        console.error("Failed to rasterize export to PNG", err);
    };
    img.src = url;
}

// ---- Chart cards ----

const SVG_PAINT_PROPS = ["fill", "stroke", "stroke-width", "stroke-linejoin", "stroke-linecap", "opacity", "font-size", "font-family"];

// Builds a standalone <svg> reproducing a chart card's title, legend, plot,
// and x-axis labels — the first three of those already live in/near the
// card's own <svg>.chart-svg; the x-axis labels are plain HTML (positioned
// by left% to line up with the plot, see chart.js's renderXAxisLabels) and
// get converted to SVG <text> here using that same left% against the plot's
// own width.
function buildChartExportSvg(cardEl) {
    return withLightTheme(() => buildChartExportSvgInLightTheme(cardEl));
}

function buildChartExportSvgInLightTheme(cardEl) {
    const titleEl = cardEl.querySelector("h2");
    const legendEl = cardEl.querySelector(".chart-legend");
    const wrapEl = cardEl.querySelector(".chart-wrap");
    const chartSvg = wrapEl.querySelector(".chart-svg");
    const xaxisEl = cardEl.querySelector(".chart-xaxis");

    const cardWidth = Math.ceil(wrapEl.getBoundingClientRect().width);
    const plotHeight = wrapEl._chartState?.height ?? Math.ceil(wrapEl.getBoundingClientRect().height);
    const legendRect = legendEl ? legendEl.getBoundingClientRect() : null;

    const TITLE_H = 22;
    const TITLE_GAP = 10;
    const LEGEND_GAP = 10;
    const AXIS_GAP = 16;
    const AXIS_H = 14;

    const legendH = legendRect ? Math.ceil(legendRect.height) : 0;
    const plotY = EXPORT_PAD + TITLE_H + TITLE_GAP + (legendEl ? legendH + LEGEND_GAP : 0);
    const axisY = plotY + plotHeight + AXIS_GAP;

    const width = cardWidth + EXPORT_PAD * 2;
    const height = axisY + AXIS_H + EXPORT_PAD;

    const svg = svgElNS("svg", { xmlns: SVGNS, width, height, viewBox: `0 0 ${width} ${height}` });
    svg.appendChild(svgElNS("rect", { x: 0, y: 0, width, height, fill: getComputedStyle(cardEl).backgroundColor }));

    if (titleEl) {
        const s = getComputedStyle(titleEl);
        const text = svgElNS("text", {
            x: EXPORT_PAD,
            y: EXPORT_PAD + TITLE_H - 6,
            style: `fill:${s.color};font-size:${s.fontSize};font-weight:${s.fontWeight};font-family:${s.fontFamily}`,
        });
        text.textContent = titleEl.textContent;
        svg.appendChild(text);
    }

    if (legendEl && legendRect) {
        const legendTop = EXPORT_PAD + TITLE_H + TITLE_GAP;
        for (const item of legendEl.querySelectorAll(".legend-item")) {
            const itemRect = item.getBoundingClientRect();
            const swatchEl = item.querySelector(".legend-swatch");
            const swatchRect = swatchEl.getBoundingClientRect();
            const s = getComputedStyle(item);

            const cx = EXPORT_PAD + (swatchRect.left - legendRect.left) + swatchRect.width / 2;
            const cy = legendTop + (swatchRect.top - legendRect.top) + swatchRect.height / 2;
            svg.appendChild(
                svgElNS("circle", { cx, cy, r: swatchRect.width / 2, fill: getComputedStyle(swatchEl).backgroundColor })
            );

            const text = svgElNS("text", {
                x: EXPORT_PAD + (swatchRect.right - legendRect.left) + 6,
                y: legendTop + (itemRect.top - legendRect.top) + itemRect.height / 2 + 4,
                style: `fill:${s.color};font-size:${s.fontSize};font-family:${s.fontFamily}`,
            });
            // The item's own text content excludes the swatch (an empty
            // <span>), so this is just its label.
            text.textContent = item.textContent.trim();
            svg.appendChild(text);
        }
    }

    const plotClone = chartSvg.cloneNode(true);
    inlineComputedStyle(chartSvg, plotClone, SVG_PAINT_PROPS);
    plotClone.querySelector(".chart-crosshair")?.remove();
    plotClone.setAttribute("x", EXPORT_PAD);
    plotClone.setAttribute("y", plotY);
    plotClone.setAttribute("width", cardWidth);
    plotClone.setAttribute("height", plotHeight);
    svg.appendChild(plotClone);

    if (xaxisEl) {
        const axisStyle = getComputedStyle(xaxisEl);
        for (const span of xaxisEl.querySelectorAll("span")) {
            const leftPct = parseFloat(span.style.left) || 0;
            const transform = span.style.transform;
            const anchor = transform.includes("-100%") ? "end" : transform.includes("-50%") ? "middle" : "start";
            const text = svgElNS("text", {
                x: EXPORT_PAD + (leftPct / 100) * cardWidth,
                y: axisY + AXIS_H - 4,
                "text-anchor": anchor,
                style: `fill:${axisStyle.color};font-size:${axisStyle.fontSize};font-family:${axisStyle.fontFamily}`,
            });
            text.textContent = span.textContent;
            svg.appendChild(text);
        }
    }

    return { svg, width, height };
}

function exportChartAsSvg(cardEl, label) {
    const { svg } = buildChartExportSvg(cardEl);
    downloadBlob(
        new Blob([serializeSvg(svg)], { type: "image/svg+xml;charset=utf-8" }),
        `${exportFilenameBase(label)}.svg`
    );
}

const CHART_PNG_SCALE = 2;

function exportChartAsPng(cardEl, label) {
    const { svg, width, height } = buildChartExportSvg(cardEl);
    rasterizeSvgToPng(serializeSvg(svg), width, height, CHART_PNG_SCALE, `${exportFilenameBase(label)}.png`);
}

// ---- Data tables ----

const TABLE_STYLE_PROPS = [
    "color",
    "background-color",
    "font-family",
    "font-size",
    "font-weight",
    "text-align",
    "text-transform",
    "letter-spacing",
    "white-space",
    "width",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
    "border-collapse",
    "border-top-width",
    "border-top-style",
    "border-top-color",
    "border-bottom-width",
    "border-bottom-style",
    "border-bottom-color",
];

// Tables render as HTML, not SVG, so there's no equivalent of chart.js's
// classed <path>/<rect> elements to walk and inline paint onto — instead the
// whole cloned <table> is embedded via <foreignObject>, with every element
// in it (not just the table itself) getting its own resolved styles inlined,
// since inheritance alone can't be relied on once the real stylesheet is
// gone.
function buildTableExportSvg(sectionEl) {
    return withLightTheme(() => buildTableExportSvgInLightTheme(sectionEl));
}

function buildTableExportSvgInLightTheme(sectionEl) {
    const titleEl = sectionEl.querySelector("h2");
    const tableEl = sectionEl.querySelector("table");

    const TITLE_H = 22;
    const TITLE_GAP = 10;

    const tableRect = tableEl.getBoundingClientRect();
    const tableWidth = Math.ceil(tableRect.width);
    const tableHeight = Math.ceil(tableRect.height);
    const tableY = EXPORT_PAD + TITLE_H + TITLE_GAP;

    const width = tableWidth + EXPORT_PAD * 2;
    const height = tableY + tableHeight + EXPORT_PAD;

    const svg = svgElNS("svg", { xmlns: SVGNS, width, height, viewBox: `0 0 ${width} ${height}` });
    svg.appendChild(svgElNS("rect", { x: 0, y: 0, width, height, fill: getComputedStyle(sectionEl).backgroundColor }));

    if (titleEl) {
        const s = getComputedStyle(titleEl);
        const text = svgElNS("text", {
            x: EXPORT_PAD,
            y: EXPORT_PAD + TITLE_H - 6,
            style: `fill:${s.color};font-size:${s.fontSize};font-weight:${s.fontWeight};font-family:${s.fontFamily}`,
        });
        text.textContent = titleEl.textContent;
        svg.appendChild(text);
    }

    const tableClone = tableEl.cloneNode(true);
    inlineComputedStyle(tableEl, tableClone, TABLE_STYLE_PROPS);
    tableClone.setAttribute("xmlns", XHTMLNS);

    const fo = svgElNS("foreignObject", { x: EXPORT_PAD, y: tableY, width: tableWidth, height: tableHeight });
    fo.appendChild(tableClone);
    svg.appendChild(fo);

    return { svg, width, height };
}

function exportTableAsSvg(sectionEl, label) {
    const { svg } = buildTableExportSvg(sectionEl);
    downloadBlob(
        new Blob([serializeSvg(svg)], { type: "image/svg+xml;charset=utf-8" }),
        `${exportFilenameBase(label)}.svg`
    );
}

// Unlike the chart export's PNG path (which rasterizes a plain SVG via
// <img>/canvas just fine), a table's SVG embeds its content in a
// <foreignObject> — and Chrome (and others) permanently taint any canvas
// that ever drew an SVG containing one, even same-origin, so canvas.toBlob
// silently produces nothing. The PNG path instead draws the table directly
// with Canvas 2D text/line primitives, reading the same live geometry and
// computed styles the SVG path's inlining would have used.
function measureTableLayout(tableEl) {
    const tableRect = tableEl.getBoundingClientRect();
    const rows = [];
    for (const tr of tableEl.querySelectorAll("tr")) {
        const trRect = tr.getBoundingClientRect();
        const cells = [];
        for (const cell of tr.children) {
            const rect = cell.getBoundingClientRect();
            const s = getComputedStyle(cell);
            cells.push({
                text: cell.textContent,
                x: rect.left - tableRect.left,
                y: rect.top - tableRect.top,
                width: rect.width,
                height: rect.height,
                textAlign: s.textAlign,
                textTransform: s.textTransform,
                color: s.color,
                font: `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`,
                paddingLeft: parseFloat(s.paddingLeft) || 0,
                paddingRight: parseFloat(s.paddingRight) || 0,
                borderBottomWidth: parseFloat(s.borderBottomWidth) || 0,
                borderBottomColor: s.borderBottomColor,
                borderTopWidth: parseFloat(s.borderTopWidth) || 0,
                borderTopColor: s.borderTopColor,
            });
        }
        rows.push({ cells });
    }
    return { width: tableRect.width, height: tableRect.height, rows };
}

function drawTableOnCanvas(ctx, layout, offsetX, offsetY) {
    ctx.textBaseline = "middle";
    for (const row of layout.rows) {
        for (const cell of row.cells) {
            ctx.font = cell.font;
            ctx.fillStyle = cell.color;
            let textX;
            if (cell.textAlign === "right") {
                ctx.textAlign = "right";
                textX = offsetX + cell.x + cell.width - cell.paddingRight;
            } else if (cell.textAlign === "center") {
                ctx.textAlign = "center";
                textX = offsetX + cell.x + cell.width / 2;
            } else {
                ctx.textAlign = "left";
                textX = offsetX + cell.x + cell.paddingLeft;
            }
            const text = cell.textTransform === "uppercase" ? cell.text.toUpperCase() : cell.text;
            ctx.fillText(text, textX, offsetY + cell.y + cell.height / 2);

            if (cell.borderBottomWidth > 0) {
                const y = offsetY + cell.y + cell.height;
                ctx.strokeStyle = cell.borderBottomColor;
                ctx.lineWidth = cell.borderBottomWidth;
                ctx.beginPath();
                ctx.moveTo(offsetX + cell.x, y);
                ctx.lineTo(offsetX + cell.x + cell.width, y);
                ctx.stroke();
            }
            if (cell.borderTopWidth > 0) {
                const y = offsetY + cell.y;
                ctx.strokeStyle = cell.borderTopColor;
                ctx.lineWidth = cell.borderTopWidth;
                ctx.beginPath();
                ctx.moveTo(offsetX + cell.x, y);
                ctx.lineTo(offsetX + cell.x + cell.width, y);
                ctx.stroke();
            }
        }
    }
}

const TABLE_PNG_SCALE = 2;

function exportTableAsPng(sectionEl, label) {
    // Everything that reads a resolved color/font (measureTableLayout, the
    // two getComputedStyle calls below) happens inside withLightTheme, same
    // as the SVG paths — see its doc comment. getComputedStyle returns a
    // *live* CSSStyleDeclaration, so its properties are read into plain
    // strings here rather than carrying the object itself back out — reading
    // it after the theme's been restored would silently give the reverted
    // (dark) colors instead. The actual canvas drawing below only consumes
    // those already-extracted strings, so it's fine to run after.
    const titleEl = sectionEl.querySelector("h2");
    const { layout, bgColor, titleColor, titleFont } = withLightTheme(() => {
        const titleStyle = titleEl ? getComputedStyle(titleEl) : null;
        return {
            layout: measureTableLayout(sectionEl.querySelector("table")),
            bgColor: getComputedStyle(sectionEl).backgroundColor,
            titleColor: titleStyle?.color,
            titleFont: titleStyle ? `${titleStyle.fontWeight} ${titleStyle.fontSize} ${titleStyle.fontFamily}` : null,
        };
    });

    const TITLE_H = 22;
    const TITLE_GAP = 10;
    const width = Math.ceil(layout.width) + EXPORT_PAD * 2;
    const height = EXPORT_PAD + TITLE_H + TITLE_GAP + Math.ceil(layout.height) + EXPORT_PAD;

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * TABLE_PNG_SCALE);
    canvas.height = Math.round(height * TABLE_PNG_SCALE);
    const ctx = canvas.getContext("2d");
    ctx.scale(TABLE_PNG_SCALE, TABLE_PNG_SCALE);

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    if (titleEl && titleColor) {
        ctx.fillStyle = titleColor;
        ctx.font = titleFont;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(titleEl.textContent, EXPORT_PAD, EXPORT_PAD + TITLE_H - 6);
    }

    drawTableOnCanvas(ctx, layout, EXPORT_PAD, EXPORT_PAD + TITLE_H + TITLE_GAP);

    canvas.toBlob((blob) => {
        if (!blob) return;
        downloadBlob(blob, `${exportFilenameBase(label)}.png`);
    }, "image/png");
}

// ---- Shared button UI ----

// Adds a small "PNG"/"SVG" button pair into `cardEl`'s header, next to its
// <h2> — used for both chart cards and table cards, which share the same
// title-then-content markup shape. Idempotent (per cardEl), since both
// chart.js and the per-page scripts that call this may do so across
// multiple re-renders of the same card.
function addExportButtons(cardEl, { onSvg, onPng }) {
    if (cardEl.dataset.exportBound) return;
    cardEl.dataset.exportBound = "1";

    const titleEl = cardEl.querySelector("h2");
    const header = document.createElement("div");
    header.className = "chart-card-header";
    titleEl.replaceWith(header);
    header.appendChild(titleEl);

    const group = document.createElement("div");
    group.className = "chart-export";
    for (const [label, handler] of [
        ["PNG", onPng],
        ["SVG", onSvg],
    ]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "chart-export-btn";
        btn.textContent = label;
        btn.addEventListener("click", handler);
        group.appendChild(btn);
    }
    header.appendChild(group);
}

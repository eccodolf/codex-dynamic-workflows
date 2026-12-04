/** A deterministic projection of journaled definitions and uniquely identified reports. */
export class Dashboards {
    definitions = new Map();
    history = new Map();
    seen = new Set();
    define(id, input, options = {}) {
        if (!/^[\w-][\w.-]{0,63}$/.test(id) || id === "." || id === "..")
            throw new Error("Chart id must be a file-safe identifier (1–64 characters).");
        if (!input || typeof input !== "object")
            throw new Error("A chart needs static points or x/y field definitions.");
        const spec = JSON.parse(JSON.stringify(input));
        const prev = this.definitions.get(id);
        if (prev && JSON.stringify([prev.spec, prev.options]) === JSON.stringify([spec, options]))
            return false;
        const isStatic = "points" in spec;
        let points = [];
        let limit = 2000;
        if (isStatic) {
            if (!Array.isArray(spec.points) || spec.points.some((p) => !p || typeof p.label !== "string" || !Number.isFinite(p.value)))
                throw new Error("Chart points must be [{ label: string, value: finite number }].");
            points = spec.points.map((p) => ({ label: p.label, value: p.value }));
        }
        else {
            validateAxis(spec.x);
            validateAxis(spec.y);
            limit = spec.maxPoints ?? 2000;
            if (!Number.isInteger(limit) || limit < 1 || limit > 10000)
                throw new Error("Chart maxPoints must be an integer between 1 and 10000.");
            if (spec.type !== undefined && spec.type !== "line" && spec.type !== "bar")
                throw new Error("Chart type must be line or bar.");
        }
        const dashboard = {
            id, title: options.title ?? spec.title ?? id,
            mode: isStatic ? "static" : "stream",
            type: isStatic ? "bar" : (spec.type ?? "line"),
            xLabel: isStatic ? "label" : (spec.x.label ?? spec.x.field),
            yLabel: isStatic ? "value" : (spec.y.label ?? spec.y.field),
            points, invalidItems: 0, revision: 1,
        };
        const definition = { spec: JSON.parse(JSON.stringify(spec)), options: { ...options }, dashboard, limit };
        if (!isStatic)
            for (const item of this.history.get(id) ?? [])
                this.project(definition, item);
        this.definitions.set(id, definition);
        return true;
    }
    /** Returns the ids whose materialized charts changed. The report is retained even if its chart is declared later. */
    report(eventId, item, tag) {
        if (this.seen.has(eventId))
            return [];
        this.seen.add(eventId);
        if (tag === undefined)
            return [];
        const items = this.history.get(tag) ?? [];
        items.push(item);
        this.history.set(tag, items);
        const definition = this.definitions.get(tag);
        if (!definition || definition.dashboard.mode === "static")
            return [];
        this.project(definition, item);
        return [tag];
    }
    snapshots() {
        return [...this.definitions.values()].map((d) => ({ ...d.dashboard, points: d.dashboard.points.map((p) => ({ ...p })) }));
    }
    project(d, item) {
        if ("points" in d.spec)
            return;
        const x = field(item, d.spec.x.field);
        const y = field(item, d.spec.y.field);
        if ((typeof x !== "string" && typeof x !== "number") || (typeof x === "number" && !Number.isFinite(x)) || typeof y !== "number" || !Number.isFinite(y)) {
            d.dashboard.invalidItems++;
        }
        else {
            d.dashboard.points.push({ label: String(x), value: y });
            if (d.dashboard.points.length > d.limit)
                d.dashboard.points.splice(0, d.dashboard.points.length - d.limit);
        }
        d.dashboard.revision++;
    }
}
function validateAxis(axis) {
    if (!axis || typeof axis.field !== "string" || !/^[\w]+(?:\.[\w]+)*$/.test(axis.field) || axis.field.split(".").some((k) => ["__proto__", "constructor", "prototype"].includes(k)))
        throw new Error("A chart axis needs a safe, non-empty field path.");
}
function field(item, key) {
    let value = item;
    for (const part of key.split(".")) {
        if (!value || typeof value !== "object" || !Object.hasOwn(value, part))
            return undefined;
        value = value[part];
    }
    return value;
}
/** A persisted, downloadable fallback; the live panel draws these same points as SVG. */
export function renderChart(chart) {
    const escape = (s) => s.replace(/\|/g, "\\|").replace(/[\r\n]/g, " ");
    const max = chart.points.reduce((m, p) => Math.max(m, Math.abs(p.value)), 0) || 1;
    return [
        `# ${escape(chart.title)}`, "",
        `| ${escape(chart.xLabel)} | ${escape(chart.yLabel)} | |`, "| --- | ---: | --- |",
        ...chart.points.map((p) => `| ${escape(p.label)} | ${p.value} | \`${"#".repeat(Math.round(Math.abs(p.value) / max * 30))}\` |`),
    ].join("\n");
}

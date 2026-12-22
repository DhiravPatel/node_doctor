import { Fragment, useMemo, useState } from "react";
import rulesData from "../data/diagnostics.json";
import { CATEGORY_COLORS } from "../data/site.ts";

interface Diagnostic {
  id: string;
  title: string;
  category: string;
  severity: string;
  tags: string[];
  requires: string[];
  disabledWhen: string[];
  optIn: boolean;
  recommendation: string;
}

const CATEGORIES = ["Security", "Reliability", "Bugs", "Performance", "Maintainability"];
const COUNTS = rulesData.byCategory as Record<string, number>;
const PAGE = 20;
const SEVERITIES = [
  { key: null, label: "All" },
  { key: "error", label: "Errors" },
  { key: "warn", label: "Warnings" },
] as const;

/** Render `backticked` spans of a recommendation as inline code. */
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : <Fragment key={i}>{part}</Fragment>))}
    </>
  );
}

export function Rules() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [severity, setSeverity] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const diagnostics = rulesData.diagnostics as Diagnostic[];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return diagnostics.filter((r) => {
      if (category && r.category !== category) return false;
      if (severity && r.severity !== severity) return false;
      if (!q) return true;
      return (
        r.id.includes(q) ||
        r.title.toLowerCase().includes(q) ||
        r.tags.some((t) => t.includes(q)) ||
        r.recommendation.toLowerCase().includes(q)
      );
    });
  }, [diagnostics, query, category, severity]);

  const reset = (): void => setLimit(PAGE);
  const shown = filtered.slice(0, limit);

  return (
    <div>
      <div className="dx-bar" aria-hidden="true">
        {CATEGORIES.map((cat, i) => (
          <span key={cat} style={{ flex: COUNTS[cat] ?? 0, background: CATEGORY_COLORS[cat], animationDelay: `${i * 90}ms` }} />
        ))}
      </div>
      <div className={`dx-cats ${category === null ? "all" : ""}`}>
        {CATEGORIES.map((cat) => (
          <button
            key={cat}
            className={`dx-cat ${category === cat ? "on" : ""}`}
            aria-pressed={category === cat}
            onClick={() => { setCategory(category === cat ? null : cat); reset(); }}
          >
            <b>{COUNTS[cat] ?? 0}</b>
            <span><i style={{ background: CATEGORY_COLORS[cat] }} />{cat}</span>
          </button>
        ))}
      </div>

      <div className="dx-tools">
        <label className="dx-search">
          <span aria-hidden="true">⌕</span>
          <input
            value={query}
            onChange={(e) => { setQuery(e.target.value); reset(); }}
            placeholder="Search by name, id or tag"
            aria-label="Search diagnostics"
          />
        </label>
        <div className="pg-tabs">
          {SEVERITIES.map((s) => (
            <button key={s.label} className={severity === s.key ? "on" : ""} onClick={() => { setSeverity(s.key); reset(); }}>
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <p className="dx-count">
        Showing {shown.length} of {filtered.length}
        {category ? ` in ${category}` : ""}
      </p>

      {filtered.length === 0 ? (
        <div className="dx-empty">Nothing matches. Try a shorter search.</div>
      ) : (
        <div className="dx-list">
          {shown.map((r) => {
            const isOpen = open === r.id;
            const meta = [
              `node-doctor/${r.id}`,
              ...r.requires.map((t) => `requires ${t}`),
              ...r.disabledWhen.map((t) => `off on ${t}`),
              ...(r.optIn ? ["opt-in"] : []),
            ];
            return (
              <div className={`dx-row ${isOpen ? "open" : ""}`} key={r.id}>
                <button aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.id)}>
                  <span className={`dx-sev ${r.severity}`} title={r.severity === "error" ? "Error" : "Warning"} />
                  <span className="dx-title">{r.title}</span>
                  <span className="dx-id">{r.optIn ? "opt-in" : ""}</span>
                  <span className="dx-catname"><i style={{ background: CATEGORY_COLORS[r.category] }} />{r.category}</span>
                  <span className="dx-chev">+</span>
                </button>
                {isOpen && (
                  <div className="dx-body">
                    <p><Rich text={r.recommendation} /></p>
                    <div className="dx-meta">{meta.join("  ·  ")}</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {filtered.length > limit && (
        <div className="dx-more">
          <button className="btn btn-ghost" onClick={() => setLimit(limit + PAGE)}>
            Show {Math.min(PAGE, filtered.length - limit)} more
          </button>
          <button className="pg-link" style={{ background: "none", border: 0, cursor: "pointer", font: "inherit" }} onClick={() => setLimit(filtered.length)}>
            Show all {filtered.length}
          </button>
        </div>
      )}
    </div>
  );
}

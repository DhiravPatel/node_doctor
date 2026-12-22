/* Animated illustrations for the landing page. All motion is CSS (landing.css),
   so nothing here re-renders and reduced-motion users get a still frame. */

const BEAT = "M0 30 H70 l8 -6 l8 6 h14 l7 9 l11 -34 l11 46 l8 -21 h16 l10 -9 l10 9 H260";

/** A heartbeat trace with a bright pulse travelling along it. */
export function Pulse({ className = "" }: { className?: string }) {
  return (
    <svg className={`g-pulse ${className}`} viewBox="0 0 1040 60" preserveAspectRatio="none" aria-hidden="true">
      {[0, 260, 520, 780].map((x) => (
        <path key={x} className="g-pulse-base" d={BEAT} transform={`translate(${x} 0)`} />
      ))}
      {[0, 260, 520, 780].map((x, i) => (
        <path key={x} className="g-pulse-run" d={BEAT} transform={`translate(${x} 0)`} style={{ animationDelay: `${i * 0.55}s` }} pathLength={100} />
      ))}
    </svg>
  );
}

const CODE: { text: string; flag?: "err" | "warn"; note?: string; mark?: string }[] = [
  { text: 'app.post("/pay", async (req, res) => {' },
  { text: "  const { id } = req.body" },
  { text: "  const rows = await db.query(`… ${id}`)", flag: "err", note: "SQL injection", mark: "`… ${id}`" },
  { text: "  const tpl = fs.readFileSync(path)", flag: "err", note: "Blocks every request", mark: "fs.readFileSync(path)" },
  { text: "  await Promise.all(ids.map(charge))", flag: "warn", note: "Unbounded fan-out", mark: "Promise.all(ids.map(charge))" },
  { text: "  res.send(render(tpl, rows))" },
  { text: "})" },
];

function CodeText({ text, mark }: { text: string; mark?: string }) {
  if (!mark) return <>{text}</>;
  const at = text.indexOf(mark);
  return (
    <>
      {text.slice(0, at)}
      <span className="g-mark">{mark}</span>
      {text.slice(at + mark.length)}
    </>
  );
}

/** The hero graphic: a file being scanned, findings marked as the beam passes,
    and the health dial falling as they land. */
export function ScanGraphic() {
  let n = 0;
  return (
    <div className="g-scan" role="img" aria-label="node.doctor scanning a route handler and marking three findings">
      <div className="g-scan-head">
        <span className="g-file">routes/pay.ts</span>
        <div className="g-dial">
          <svg viewBox="0 0 64 38" aria-hidden="true">
            <path className="g-dial-track" d="M6 34 A26 26 0 0 1 58 34" />
            <path className="g-dial-fill" d="M6 34 A26 26 0 0 1 58 34" pathLength={100} />
            <line className="g-dial-needle" x1="32" y1="34" x2="32" y2="13" />
            <circle className="g-dial-hub" cx="32" cy="34" r="2.6" />
          </svg>
          <span className="g-dial-num" />
          <span className="g-dial-of">/100</span>
        </div>
      </div>
      <div className="g-scan-body">
        <div className="g-beam" />
        {CODE.map((l, i) => {
          const k = l.flag ? ++n : 0;
          return (
            <div className={`g-row${l.flag ? ` g-flag g-${l.flag} g-f${k}` : ""}`} key={i}>
              <span className="g-ln">{i + 1}</span>
              <code><CodeText text={l.text} mark={l.mark} /></code>
              {l.note && <span className="g-note">{l.note}</span>}
            </div>
          );
        })}
      </div>
      <Pulse className="g-scan-pulse" />
    </div>
  );
}

/** forEach(async) — the handler responds while its work is still in flight. */
export function DroppedWork() {
  return (
    <svg className="g-fig g-drop" viewBox="0 0 240 120" aria-hidden="true">
      <text x="0" y="22" className="g-lbl">handler</text>
      <line className="g-ink g-drop-main" x1="62" y1="18" x2="140" y2="18" pathLength={100} />
      <g className="g-drop-done">
        <line className="g-ink" x1="140" y1="8" x2="140" y2="112" strokeDasharray="2 4" />
        <text x="146" y="14" className="g-lbl g-lbl-ink">200 OK</text>
      </g>
      {[48, 72, 96].map((y, i) => (
        <g key={y} className={`g-drop-task g-dt${i + 1}`}>
          <text x="0" y={y + 4} className="g-lbl">task {i + 1}</text>
          <line className="g-task" x1="62" y1={y} x2={196 + i * 14} y2={y} pathLength={100} />
          <text x={202 + i * 14} y={y + 4} className="g-x">✕</text>
        </g>
      ))}
    </svg>
  );
}

/** A sync call stalls the loop while requests pile up behind it. */
export function BlockedLoop() {
  return (
    <svg className="g-fig g-loop" viewBox="0 0 240 120" aria-hidden="true">
      <circle className="g-ink g-loop-ring" cx="60" cy="60" r="36" />
      <g className="g-loop-orbit">
        <circle className="g-loop-dot" cx="60" cy="24" r="6" />
      </g>
      <text x="60" y="64" textAnchor="middle" className="g-lbl">loop</text>
      {[0, 1, 2, 3, 4].map((i) => (
        <rect key={i} className={`g-req g-q${i + 1}`} x={128 + i * 22} y="48" width="14" height="24" rx="3" />
      ))}
      <text x="128" y="96" className="g-lbl g-loop-wait">5 requests waiting</text>
    </svg>
  );
}

/** Request data concatenated into a query changes what the query means. */
export function Injection() {
  return (
    <svg className="g-fig g-inj" viewBox="0 0 240 120" aria-hidden="true">
      <text x="0" y="26" className="g-lbl">req.body.id</text>
      <g className="g-inj-chip">
        <rect x="0" y="36" width="92" height="22" rx="4" />
        <text x="8" y="51">1 OR 1=1</text>
      </g>
      <text x="0" y="96" className="g-code">WHERE id =</text>
      <line className="g-ink g-inj-slot" x1="96" y1="101" x2="196" y2="101" />
      <line className="g-inj-bad" x1="0" y1="110" x2="196" y2="110" pathLength={100} />
    </svg>
  );
}

/** The same call under two contexts, with two different verdicts. */
export function ContextSwitch() {
  return (
    <div className="g-ctx" aria-hidden="true">
      <div className="g-ctx-where">
        <span className="g-ctx-a">server.ts · at startup</span>
        <span className="g-ctx-b">routes/pay.ts · inside a handler</span>
      </div>
      <code className="g-ctx-code">fs.readFileSync(path)</code>
      <div className="g-ctx-verdict">
        <span className="g-ctx-a g-ok">✓ fine, runs once</span>
        <span className="g-ctx-b g-bad">✕ flagged, blocks every request</span>
      </div>
    </div>
  );
}

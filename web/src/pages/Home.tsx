import type { ReactNode } from "react";
import { Reveal, CopyCommand, Counter } from "../components/ui.tsx";
import { ScanGraphic, Pulse, DroppedWork, BlockedLoop, Injection, ContextSwitch } from "../components/Graphics.tsx";
import { Marquee } from "../components/Marquee.tsx";
import { Link } from "../router.tsx";
import rulesData from "../data/diagnostics.json";
import { IconArrow } from "../components/Icons.tsx";
import "../landing.css";

const GITHUB = "https://github.com/DhiravPatel/node_doctor";
const INSTALL = "npx @dhiravpatel/node-doctor@latest .";

const FRAMEWORKS = [
  "Express", "Fastify", "NestJS", "Hono", "Koa", "AdonisJS", "Next.js", "Prisma",
  "Drizzle", "Knex", "Mongoose", "TypeORM", "Sequelize", "TypeScript",
];

const PROBLEMS: { figure: ReactNode; title: string; body: string }[] = [
  { figure: <DroppedWork />, title: "Async that drops work", body: "forEach(async …) returns before anything finishes. The response goes out, the work is still in flight, and its errors vanish." },
  { figure: <BlockedLoop />, title: "One call that blocks everyone", body: "A sync read inside a handler stops the event loop. Every other request in the process waits behind it." },
  { figure: <Injection />, title: "Input that becomes a command", body: "SQL, shell commands and file paths built from request data let the caller rewrite what they do." },
];

const FEATURES: { title: string; body: string }[] = [
  { title: "Version-aware", body: "Reads your manifest and retires checks that no longer apply." },
  { title: "Follows data across files", body: "Traces request input through helpers to the query that uses it." },
  { title: "Tuned on real code", body: "Every rule is measured on 72 real projects to cut false positives." },
  { title: "Works with your agent", body: "An agent skill and an MCP server catch issues as code is written." },
  { title: "Offline", body: "No account, no telemetry, no network call during a scan." },
  { title: "Deterministic", body: "Same code in, same report out, byte for byte." },
];

function Hero() {
  return (
    <header className="lp-hero">
      <div className="wrap lp-hero-grid">
        <div className="lp-hero-copy">
          <p className="lp-kicker">Static analysis for Node.js backends</p>
          <h1 className="lp-title">
            Catch the Node.js bugs that{" "}
            <span className="lp-underline">
              pass code review.
              <svg viewBox="0 0 300 14" preserveAspectRatio="none" aria-hidden="true">
                <path d="M2 9 C 50 2, 96 12, 150 6 S 250 3, 298 8" pathLength={100} />
              </svg>
            </span>
          </h1>
          <p className="lp-sub">
            node.doctor finds the defects that compile, pass tests, and break under real traffic. One offline command.
          </p>
          <div className="lp-actions">
            <Link to="/install" className="btn btn-primary">
              Get started <IconArrow className="arrow" />
            </Link>
            <Link to={GITHUB} className="lp-link">View on GitHub</Link>
          </div>
          <div className="lp-install">
            <CopyCommand text={INSTALL} />
          </div>
        </div>
        <ScanGraphic />
      </div>
    </header>
  );
}

function Stats() {
  return (
    <section className="lp-stats-band">
      <div className="wrap">
        <div className="lp-stats">
          <div className="lp-stat">
            <div className="lp-stat-value"><Counter to={rulesData.total} /></div>
            <div className="lp-stat-label">diagnostics</div>
          </div>
          <div className="lp-stat">
            <div className="lp-stat-value"><Counter to={72} /></div>
            <div className="lp-stat-label">real codebases tested</div>
          </div>
          <div className="lp-stat">
            <div className="lp-stat-value">13.6M</div>
            <div className="lp-stat-label">lines scanned in testing</div>
          </div>
          <div className="lp-stat">
            <div className="lp-stat-value">0</div>
            <div className="lp-stat-label">network calls</div>
          </div>
        </div>
      </div>
      <div className="lp-stack">
        <Marquee items={FRAMEWORKS} />
      </div>
    </section>
  );
}

function Problems() {
  return (
    <section className="lp-section">
      <div className="wrap lp-split">
        <Reveal className="lp-split-head">
          <p className="lp-kicker">The problem</p>
          <h2 className="lp-h2">Agent-written Node looks right. Under load, it isn't.</h2>
        </Reveal>
        <div className="lp-rows">
          {PROBLEMS.map((p, i) => (
            <Reveal key={p.title} delay={i * 60}>
              <div className="lp-row">
                <div className="lp-row-fig">{p.figure}</div>
                <div>
                  <h3>{p.title}</h3>
                  <p>{p.body}</p>
                </div>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function Steps() {
  return (
    <section className="lp-section">
      <div className="wrap">
        <Reveal>
          <p className="lp-kicker">How it works</p>
          <h2 className="lp-h2">Scan. Score. Ship.</h2>
        </Reveal>
        <Reveal>
          <div className="lp-track">
            <div className="lp-track-line" aria-hidden="true"><span /></div>
            <div className="lp-stop">
              <span className="lp-stop-node" />
              <span className="lp-stop-num">1</span>
              <h3>Scan</h3>
              <p>One command. No config, no account, no network.</p>
              <div className="lp-artifact mono"><span className="lp-dim">$</span> npx @dhiravpatel/node-doctor .</div>
            </div>
            <div className="lp-stop">
              <span className="lp-stop-node" />
              <span className="lp-stop-num">2</span>
              <h3>Score</h3>
              <p>A 0–100 health score, and every finding with its file and line.</p>
              <div className="lp-artifact mono">
                <span className="lp-meter"><span /></span> 86<span className="lp-dim">/100</span>
              </div>
            </div>
            <div className="lp-stop">
              <span className="lp-stop-node" />
              <span className="lp-stop-num">3</span>
              <h3>Ship</h3>
              <p>Fail a pull request only on the issues it introduced.</p>
              <div className="lp-artifact mono"><span className="lp-ok">✓</span> 0 new findings <span className="lp-dim">· 3 fixed</span></div>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

function Features() {
  return (
    <section className="lp-section">
      <div className="wrap">
        <Reveal>
          <p className="lp-kicker">Why node.doctor</p>
          <h2 className="lp-h2">Precise by design, so you can trust every finding.</h2>
        </Reveal>
        <Reveal>
          <div className="lp-context">
            <div>
              <h3>Same call. Different verdict.</h3>
              <p>Sync I/O at startup is fine. The same call inside a handler is a defect. node.doctor knows which one it is looking at.</p>
            </div>
            <ContextSwitch />
          </div>
        </Reveal>
        <div className="lp-list">
          {FEATURES.map((f, i) => (
            <Reveal key={f.title} delay={(i % 3) * 60}>
              <div className="lp-item">
                <span className="lp-item-num mono">{String(i + 1).padStart(2, "0")}</span>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

function Closing() {
  return (
    <section className="lp-close">
      <Pulse className="lp-close-pulse" />
      <div className="wrap">
        <h2 className="lp-close-title">Run it on your service.</h2>
        <p className="lp-close-cmd mono" aria-label={INSTALL}>
          <span className="lp-dim">$</span> <span className="lp-typed">{INSTALL}</span>
        </p>
        <p className="lp-close-sub">Free and open source. Nothing leaves your machine.</p>
        <div className="lp-actions">
          <Link to="/install" className="btn btn-light">
            Get started <IconArrow className="arrow" />
          </Link>
          <Link to="/diagnostics" className="lp-link">Browse all {rulesData.total} diagnostics</Link>
        </div>
      </div>
    </section>
  );
}

export function Home() {
  return (
    <div className="page-fade lp">
      <Hero />
      <Stats />
      <Problems />
      <Steps />
      <Features />
      <Closing />
    </div>
  );
}

import { Reveal, CopyCommand } from "../components/ui.tsx";
import "../pages.css";

const CLIENTS = ["Claude Code", "Cursor", "Windsurf", "Codex", "Cline", "GitHub Copilot"];

const MCP_CONFIG = `{
  "mcpServers": {
    "node-doctor": {
      "command": "npx",
      "args": ["--yes", "@dhiravpatel/node-doctor@latest", "mcp"]
    }
  }
}`;

const TOOLS = [
  ["node_doctor_scan", "Scan a directory → 0–100 score + full findings report."],
  ["node_doctor_diagnostics", "List every diagnostic with category, severity, and gating."],
  ["node_doctor_explain", "Explain one diagnostic: what it catches and the exact fix."],
  ["node_doctor_deslop", "Find unused files, exports, and dependencies."],
  ["node_doctor_check_snippet", "Lint a code fragment before it is written to disk."],
  ["node_doctor_scan_diff", "Report only the findings a change introduced against a baseline."],
];

const FIX_MENU = `$ npx @dhiravpatel/node-doctor@latest fix .

  38 findings · 21/100 critical

  What would you like to do?
    1) Fix with Claude Code  (claude)
    2) Fix with Codex        (codex)
    c) Copy the prompt to your clipboard
    p) Print the prompt
    s) Skip
  > 1

  → Handing 38 finding(s) to Claude Code. It asks
    before each change. Pass --auto-approve to let it
    work alone, in a repository you trust.`;

const QUESTIONS = [
  ["Where does a post-await rejection go?", "Is there a try/catch that calls next(err), or an async wrapper? An unhandled rejection after the first await hangs the client."],
  ["Does anything block the event loop?", "Any *Sync call, a big JSON.parse, a CPU loop, or a catastrophic-backtracking regex on the request path freezes every concurrent request."],
  ["Does it fan out with caller input?", "Promise.all over a caller-supplied array opens one socket per element — bound it, or the first large request is a self-inflicted DoS."],
  ["Where does caller data land?", "Track input to every sink: shell (execFile, not exec), SQL (bound params), the filesystem (containment check), and any eval-family call."],
];

/** The write, check, fix loop an agent runs with node.doctor attached. */
function LoopGraphic() {
  return (
    <svg className="g-agent" viewBox="-90 0 500 270" role="img" aria-label="The agent writes code, node.doctor checks it, the agent fixes it">
      <circle className="g-agent-ring" cx="160" cy="150" r="96" />
      <g className="g-agent-orbit"><circle cx="160" cy="54" r="6" /></g>
      <circle className="g-agent-node n1" cx="160" cy="54" r="9" />
      <circle className="g-agent-node n2" cx="243" cy="198" r="9" />
      <circle className="g-agent-node n3" cx="77" cy="198" r="9" />
      <text x="160" y="28" textAnchor="middle">Agent writes</text>
      <text x="262" y="203" textAnchor="start">node.doctor checks</text>
      <text x="58" y="203" textAnchor="end">Agent fixes</text>
      <text className="sub" x="160" y="146" textAnchor="middle">before the code</text>
      <text className="sub" x="160" y="162" textAnchor="middle">reaches review</text>
    </svg>
  );
}

export function AgentPage() {
  return (
    <div className="page-fade pg">
      <header className="pg-head">
        <div className="wrap pg-head-grid">
          <div>
            <p className="pg-kicker">Agent skill</p>
            <h1 className="pg-title">Teach your agent the rules before it writes the code.</h1>
            <p className="pg-lede">
              A linter catches bad code after it is written. node.doctor also installs into your coding
              agent, so the code is right the first time.
            </p>
          </div>
          <LoopGraphic />
        </div>
      </header>

      <section className="pg-section">
        <div className="wrap">
          <Reveal>
            <p className="pg-kicker">Two ways in</p>
            <h2 className="pg-h2">A skill file, or an MCP server.</h2>
          </Reveal>
          <div className="pg-cols">
            <Reveal className="pg-col">
              <h3>Install the skill</h3>
              <p>Writes a small skill file into each client. It is bundled locally, with nothing fetched at runtime.</p>
              <CopyCommand text="npx @dhiravpatel/node-doctor@latest install" />
              <p className="ag-clients">{CLIENTS.join(" · ")}</p>
            </Reveal>
            <Reveal className="pg-col" delay={80}>
              <h3>Run as an MCP server</h3>
              <p>Register it once and any MCP client can call node.doctor as a native tool.</p>
              <CopyCommand text="npx @dhiravpatel/node-doctor@latest mcp" />
              <pre className="pg-code">{MCP_CONFIG}</pre>
            </Reveal>
          </div>
          <Reveal>
            <dl className="pg-dl">
              {TOOLS.map(([name, desc]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{desc}</dd>
                </div>
              ))}
            </dl>
          </Reveal>
        </div>
      </section>

      <section className="pg-section">
        <div className="wrap">
          <Reveal>
            <p className="pg-kicker">Fix, not just find</p>
            <h2 className="pg-h2">Hand the findings straight to your agent.</h2>
            <p className="pg-sub">
              <code>node-doctor fix</code> scans, then passes every finding to Claude Code, Codex or Cursor
              with the exact fix for each.
            </p>
          </Reveal>
          <div className="pg-cols">
            <Reveal>
              <CopyCommand text="npx @dhiravpatel/node-doctor@latest fix ." />
              <pre className="pg-code" style={{ marginTop: 16 }}>{FIX_MENU}</pre>
            </Reveal>
            <Reveal delay={80}>
              <ul className="pg-points">
                <li><b>Root cause first</b>Findings are grouped by cause and ranked by severity, so each cause is fixed once.</li>
                <li><b>The exact mechanism</b>Shell becomes <code>execFile</code>, SQL gets bound parameters, a path gets a containment check.</li>
                <li><b>Never suppress to pass</b>A false positive is a bug to report, not something to silence.</li>
                <li><b>Verified</b>The agent re-runs the scan and confirms the score rose.</li>
              </ul>
            </Reveal>
          </div>
        </div>
      </section>

      <section className="pg-section pg-end">
        <div className="wrap">
          <Reveal>
            <p className="pg-kicker">What the skill teaches</p>
            <h2 className="pg-h2">Four questions to ask of every handler.</h2>
            <p className="pg-sub">A clean scan means no detected defects, not correct code. The skill teaches the reasoning the scanner cannot automate.</p>
          </Reveal>
          <div className="pg-grid4">
            {QUESTIONS.map(([q, a], i) => (
              <Reveal key={q} delay={(i % 2) * 60}>
                <div className="pg-item">
                  <span className="pg-item-num">0{i + 1}</span>
                  <h3>{q}</h3>
                  <p>{a}</p>
                </div>
              </Reveal>
            ))}
          </div>
          <Reveal>
            <p className="pg-note">
              Every inline suppression must carry a reason. One without a reason is itself reported.
            </p>
          </Reveal>
        </div>
      </section>
    </div>
  );
}

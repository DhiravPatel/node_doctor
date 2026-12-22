import { useEffect, useState, type ReactNode } from "react";
import { CopyCommand } from "../components/ui.tsx";
import { Link } from "../router.tsx";
import "../pages.css";

const PKG = "@dhiravpatel/node-doctor";

const FIRST_OUTPUT = `  node.doctor v1.0.1  checkout-service
  148 files · 21,904 lines · 112/200 diagnostics active
  detected: typescript esm express prisma

  ██████░░░░░░░░░░░░░░░░░░░░░░░░  21/100  critical
  38 errors · 17 warnings · 71.4 weighted/kLOC

  Security (19)
  ✖ SQL built by string interpolation · 6 sites
     src/orders/repository.ts:88:24
     → Use parameter binding: db.query("… WHERE id = $1", [id])
     node-doctor/no-sql-template-interpolation`;

const CONFIG = `// node-doctor.config.js
export default {
  // Rules that are noisy on YOUR codebase, off — with a reason.
  diagnostics: {
    "no-console-log-in-committed-code": "off",
    "max-function-length": "warn",
  },
  // Opt into the precision-first rules you want.
  //   node-doctor diagnostics --off   lists everything currently disabled.
  ignore: ["**/legacy/**", "**/*.generated.ts"],
};`;

const RATCHET = `# Pin today's debt. The build now fails only on NEW findings.
npx ${PKG}@latest ratchet init

# In CI:
npx ${PKG}@latest ratchet check`;

const STEPS = ["Run it", "Install it", "Read the report", "Tune it", "Adopt it", "Add your agent", "More commands", "Troubleshooting"];

const COMMANDS = [
  ["node-doctor paths", "Proof a finding is reachable: the chain from request handler to sink, with file and line at every hop."],
  ["node-doctor data-map", "Which routes touch which database tables, and whether they read, write or delete."],
  ["node-doctor architecture", "Import cycles and layer violations."],
  ["node-doctor openapi", "An OpenAPI 3.1 spec generated from the routes themselves."],
  ["node-doctor review --diff main", "Who should review a change, and how hard, from its blast radius."],
  ["node-doctor context", "Files an AI agent must never read, and the ignore rules to fence them off."],
];

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="doc-step" id={`step-${n}`} data-step={n}>
      <div className="doc-n">{n}</div>
      <div>
        <h2>{title}</h2>
        {children}
      </div>
    </section>
  );
}

export function InstallPage() {
  const [active, setActive] = useState(1);
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setActive(Number((e.target as HTMLElement).dataset.step));
      },
      { rootMargin: "-20% 0px -70% 0px" },
    );
    document.querySelectorAll(".doc-step").forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
  const go = (n: number): void => document.getElementById(`step-${n}`)?.scrollIntoView({ behavior: "smooth" });

  return (
    <div className="page-fade pg">
      <header className="pg-head">
        <div className="wrap">
          <p className="pg-kicker">Docs</p>
          <h1 className="pg-title">From nothing to a scored codebase in one command.</h1>
          <p className="pg-lede">
            One CLI. No sign-up, no config, no network call. Only step 1 is required.
          </p>
        </div>
      </header>

      <div className="wrap doc pg-end">
        <nav className="doc-toc" aria-label="On this page">
          {STEPS.map((s, i) => (
            <button key={s} className={active === i + 1 ? "on" : ""} onClick={() => go(i + 1)}>
              {s}
            </button>
          ))}
        </nav>

        <div>
          <Step n={1} title="Run it, no install required">
            <p>
              <code>npx</code> fetches and runs the latest version. Nothing is added to your project.
            </p>
            <CopyCommand text={`npx ${PKG}@latest .`} />
            <pre className="pg-code">
              <code>{FIRST_OUTPUT}</code>
            </pre>
            <p className="muted">
              Requires <b>Node 20.19+</b>. The score is computed on your machine, and the same input always
              gives the same number.
            </p>
          </Step>

          <Step n={2} title="Install it into the project (optional)">
            <p>Add it as a dev dependency when you want a pinned version.</p>
            <CopyCommand text={`npm install --save-dev ${PKG}`} />
            <pre className="pg-code">
              <code>{`{
  "scripts": {
    "lint:doctor": "node-doctor ."
  }
}`}</code>
            </pre>
            <p className="muted">
              The binary is called <code>node-doctor</code> even though the package is scoped.
            </p>
          </Step>

          <Step n={3} title="Read the report">
            <CopyCommand text="node-doctor ." />
            <p className="muted">Scan the current directory and print the score plus findings.</p>
            <CopyCommand text="node-doctor . --json" />
            <p className="muted">
              The same report as JSON. Its shape is versioned by <code>schemaVersion</code>.
            </p>
            <CopyCommand text="node-doctor explain no-sql-template-interpolation" />
            <p className="muted">Why a rule exists, what it looks for, and what it stays silent on.</p>
          </Step>

          <Step n={4} title="Tune it to your codebase">
            <p>
              About a quarter of the catalog is <b>opt-in</b>: rules that are correct but noisy on some
              architectures. Generate a config and adjust.
            </p>
            <CopyCommand text="node-doctor init" />
            <pre className="pg-code">
              <code>{CONFIG}</code>
            </pre>
            <p>To silence one line you must say why. A suppression with no reason is itself a finding.</p>
            <pre className="pg-code">
              <code>{`// node-doctor-disable-next-line no-weak-hash-for-password -- legacy checksum, not a password
const digest = createHash("md5").update(input).digest("hex");`}</code>
            </pre>
          </Step>

          <Step n={5} title="Adopt it on an existing codebase">
            <p>
              The <b>ratchet</b> pins today's findings as accepted debt and fails only on what a change
              introduces. It can only tighten.
            </p>
            <pre className="pg-code">
              <code>{RATCHET}</code>
            </pre>
            <p className="muted">
              <Link to="/ci" className="pg-link">CI setup</Link> covers the alternative, which compares a PR
              with its own base branch.
            </p>
          </Step>

          <Step n={6} title="Put it in front of your agent">
            <p>Install it as a skill, or run it as an MCP server so an agent can check its own work.</p>
            <CopyCommand text="node-doctor install" />
            <CopyCommand text="node-doctor mcp" />
            <p className="muted">
              More on the <Link to="/agent" className="pg-link">agent skill</Link> page.
            </p>
          </Step>

          <Step n={7} title="More commands">
            <p>The same engine answers questions a linter cannot.</p>
            <ul className="doc-cmds">
              {COMMANDS.map(([cmd, desc]) => (
                <li key={cmd}>
                  <code>{cmd}</code>
                  <span>{desc}</span>
                </li>
              ))}
            </ul>
            <p className="muted">
              <code>node-doctor --help</code> lists all of them.
            </p>
          </Step>

          <Step n={8} title="Troubleshooting">
            <div className="doc-faq">
              <details>
                <summary>“command not found: node-doctor”</summary>
                <p>
                  It is installed locally, not globally. Use <code>npx @dhiravpatel/node-doctor .</code> inside
                  the project, or add an npm script (step 2).
                </p>
              </details>
              <details>
                <summary>It found nothing on a project I know has problems</summary>
                <p>
                  The header line prints how many diagnostics are active. Many depend on what your project
                  uses, and opt-in ones start disabled. Run <code>node-doctor diagnostics</code> to see why
                  each is on or off.
                </p>
              </details>
              <details>
                <summary>A finding is wrong</summary>
                <p>
                  That is a bug, not something to suppress. Please{" "}
                  <Link to="https://github.com/DhiravPatel/node_doctor/issues" className="pg-link">open an issue</Link>{" "}
                  with the snippet.
                </p>
              </details>
              <details>
                <summary>It exits 1 and fails my build</summary>
                <p>
                  That is the CI gate working. Use <code>--blocking none</code> to always exit 0, or{" "}
                  <code>--blocking error</code> to fail only on errors.
                </p>
              </details>
            </div>
          </Step>
        </div>
      </div>
    </div>
  );
}

import { useState } from "react";
import { Reveal } from "../components/ui.tsx";
import "../pages.css";

const WORKFLOW = `name: node-doctor
on: pull_request
jobs:
  scan:
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: |
          git checkout --detach origin/\${{ github.base_ref }}
          npx @dhiravpatel/node-doctor@latest . --json-out /tmp/base.json --blocking none
          git checkout --detach \${{ github.sha }}
          npx @dhiravpatel/node-doctor@latest . --json-out /tmp/head.json --blocking none
          npx @dhiravpatel/node-doctor@latest delta \\
            --baseline /tmp/base.json --current /tmp/head.json \\
            --blocking error`;

const DELTA_OUT = `  ✓ 1 finding resolved by this change

  2 new findings introduced:

  ✖ src/invoices/routes.ts:94:26
    Async route handler with no error path
    → Wrap the handler or add try/catch that calls next(error).
    node-doctor/express-async-handler-unprotected`;

const GITLAB = `node-doctor:
  image: node:20
  script:
    - git fetch origin $CI_MERGE_REQUEST_TARGET_BRANCH_NAME
    - git checkout FETCH_HEAD
    - npx @dhiravpatel/node-doctor@latest . --json-out base.json --blocking none
    - git checkout $CI_COMMIT_SHA
    - npx @dhiravpatel/node-doctor@latest . --json-out head.json --blocking none
    - npx @dhiravpatel/node-doctor@latest delta --baseline base.json --current head.json --blocking error
  diagnostics:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"`;

const HUSKY = `{
  "scripts": {
    "precommit:node-doctor": "node-doctor . --blocking error"
  }
}

# .husky/pre-commit
npm run precommit:node-doctor`;

const SETUPS = [
  { label: "GitHub Actions", file: ".github/workflows/node-doctor.yml", code: WORKFLOW },
  { label: "GitLab CI", file: ".gitlab-ci.yml", code: GITLAB },
  { label: "Pre-commit", file: "package.json + husky", code: HUSKY },
];

const STEPS = [
  ["Scan the base branch", "Writes a JSON baseline. It never fails the job."],
  ["Scan your PR", "The same scan on your commit, written to a second report."],
  ["Compare the two", "Every finding has a stable id, so unchanged ones match and drop out."],
  ["Block on what is new", "Only introduced findings can fail the check, at the severity you choose."],
];

const FINDINGS: { name: string; kind: "old" | "fixed" | "new"; tag: string }[] = [
  { name: "orders/repo.ts:88  SQL interpolation", kind: "old", tag: "already there" },
  { name: "auth/session.ts:41  weak hash", kind: "old", tag: "already there" },
  { name: "jobs/sync.ts:17  unbounded fan-out", kind: "old", tag: "already there" },
  { name: "users/routes.ts:63  sync I/O", kind: "fixed", tag: "✓ fixed" },
  { name: "invoices/routes.ts:94  no error path", kind: "new", tag: "new" },
];

/** A PR's findings being sorted into old, fixed and new. */
function DeltaGraphic() {
  return (
    <div className="g-delta" role="img" aria-label="Five findings: three already existed, one was fixed, one is new and blocks the pull request">
      <div className="g-delta-head">
        <span>base → your PR</span>
        <span>5 findings</span>
      </div>
      {FINDINGS.map((f) => (
        <div className={`g-delta-row ${f.kind}`} key={f.name}>
          <span>{f.name}</span>
          <span className="g-delta-tag">{f.tag}</span>
        </div>
      ))}
      <div className="g-delta-foot">1 new finding blocks this PR. 3 old ones do not.</div>
    </div>
  );
}

export function CiPage() {
  const [tab, setTab] = useState(0);
  const setup = SETUPS[tab]!;
  return (
    <div className="page-fade pg">
      <header className="pg-head">
        <div className="wrap pg-head-grid">
          <div>
            <p className="pg-kicker">Continuous integration</p>
            <h1 className="pg-title">Fail a pull request only on what it introduced.</h1>
            <p className="pg-lede">
              Point any analyzer at an existing codebase and it reports thousands of old issues. node.doctor
              compares your PR with its base branch and blocks on the difference.
            </p>
          </div>
          <DeltaGraphic />
        </div>
      </header>

      <section className="pg-section">
        <div className="wrap">
          <Reveal>
            <p className="pg-kicker">How it works</p>
            <h2 className="pg-h2">Scan base, scan head, report the difference.</h2>
          </Reveal>
          <Reveal>
            <div className="ci-steps">
              {STEPS.map(([h, p]) => (
                <div className="ci-step" key={h}>
                  <h3>{h}</h3>
                  <p>{p}</p>
                </div>
              ))}
            </div>
          </Reveal>
        </div>
      </section>

      <section className="pg-section pg-end">
        <div className="wrap">
          <Reveal>
            <p className="pg-kicker">Set it up</p>
            <h2 className="pg-h2">Copy one file.</h2>
          </Reveal>
          <div className="ci-setup">
            <div>
              <div className="pg-tabs" role="tablist">
                {SETUPS.map((s, i) => (
                  <button key={s.label} role="tab" aria-selected={tab === i} className={tab === i ? "on" : ""} onClick={() => setTab(i)}>
                    {s.label}
                  </button>
                ))}
              </div>
              <span className="pg-label">{setup.file}</span>
              <pre className="pg-code">{setup.code}</pre>
            </div>
            <div>
              <span className="pg-label">what the check prints</span>
              <pre className="pg-code">{DELTA_OUT}</pre>
              <ul className="pg-points" style={{ marginTop: 28 }}>
                <li><b>Exit 0</b>No blocking findings.</li>
                <li><b>Exit 1</b>Blocking findings were introduced.</li>
                <li><b>Exit 2</b>The tool itself failed.</li>
              </ul>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

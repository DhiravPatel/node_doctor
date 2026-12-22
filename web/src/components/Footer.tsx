import { Link } from "../router.tsx";

const GITHUB = "https://github.com/DhiravPatel/node_doctor";
const NPM = "https://www.npmjs.com/package/@dhiravpatel/node-doctor";

const COLUMNS = [
  {
    title: "Product",
    links: [
      { to: "/install", label: "Get started" },
      { to: "/diagnostics", label: "Diagnostics" },
      { to: "/ci", label: "CI integration" },
      { to: "/agent", label: "Agent skill" },
    ],
  },
  {
    title: "Resources",
    links: [
      { to: GITHUB, label: "GitHub" },
      { to: NPM, label: "npm" },
      { to: `${GITHUB}/blob/main/CHANGELOG.md`, label: "Changelog" },
      { to: `${GITHUB}/blob/main/SECURITY.md`, label: "Security" },
    ],
  },
];

export function Footer() {
  return (
    <footer>
      <div className="wrap">
        <div className="footer-grid">
          <div className="footer-brand">
            <Link to="/" className="brand">
              <span className="brand-mark">+</span>
              node<span className="dot">.</span>doctor
            </Link>
            <p>Static analysis for Node.js backends. Offline and deterministic.</p>
          </div>
          <div className="footer-cols">
            {COLUMNS.map((col) => (
              <div key={col.title}>
                <div className="footer-title">{col.title}</div>
                {col.links.map((l) => (
                  <Link key={l.label} to={l.to}>{l.label}</Link>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="footnote">
          <span>© {new Date().getFullYear()} node.doctor · MIT licensed</span>
          <span>No telemetry. No network calls during a scan.</span>
        </div>
      </div>
    </footer>
  );
}

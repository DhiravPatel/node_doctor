import { Link } from "../router.tsx";

const GITHUB = "https://github.com/DhiravPatel/node_doctor";

const NAV = [
  { to: "/diagnostics", label: "Diagnostics" },
  { to: "/ci", label: "CI" },
  { to: "/agent", label: "Agent skill" },
  { to: "/install", label: "Docs" },
];

export function Nav({ route }: { route: string }) {
  return (
    <nav className="nav">
      <div className="wrap nav-inner">
        <Link to="/" className="brand always">
          <span className="brand-mark">+</span>
          node<span className="dot">.</span>doctor
        </Link>
        <div className="nav-links">
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={route === n.to ? "active" : ""}>
              {n.label}
            </Link>
          ))}
        </div>
        <div className="nav-actions">
          <Link to={GITHUB} className="nav-github always">GitHub</Link>
          <Link to="/install" className="btn btn-primary btn-sm always">Get started</Link>
        </div>
      </div>
    </nav>
  );
}

import { Rules } from "../components/Rules.tsx";
import rulesData from "../data/diagnostics.json";
import "../pages.css";

export function RulesPage() {
  return (
    <div className="page-fade pg">
      <header className="pg-head">
        <div className="wrap">
          <p className="pg-kicker">Diagnostics</p>
          <h1 className="pg-title">{rulesData.total} checks, each one built to stay quiet when it is unsure.</h1>
          <p className="pg-lede">
            {rulesData.defaultOn} run by default. The other {rulesData.optIn} are opt-in, because they are
            correct but noisy on some codebases. Pick a row to see the fix.
          </p>
        </div>
      </header>
      <section className="pg-end">
        <div className="wrap">
          <Rules />
        </div>
      </section>
    </div>
  );
}

/**
 * Phase 24: bugs the rules knew but did not recognize in the form real code writes them,
 * and one class of wrong finding. Every silent case is paired with one that differs only
 * in the fact the rule is supposed to judge.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-local-date-as-iso-datestring follows the date it judges", () => {
  const RULE = "no-local-date-as-iso-datestring";

  it("judges each variable, not every variable of that name in the file", () => {
    const month = `function month(now) { const start = new Date(now.getFullYear(), now.getMonth(), 1); return start.toISOString().slice(0, 10); }\n`;
    const parsed = `function parsed(raw) { const start = new Date(raw); return start.toISOString().slice(0, 10); }\n`;
    const found = expectFires(RULE, month + parsed);
    assert.deepEqual(found.map((f) => f.line), [1]);
  });

  it("reads a date assigned in branches after an empty declaration", () => {
    const code = (last: string) => `
      function since(range, now) {
        let start;
        if (range === "month") start = new Date(now.getFullYear(), now.getMonth(), 1);
        else start = ${last};
        return start.toISOString().split("T")[0];
      }`;
    expectFires(RULE, code("new Date(now.getFullYear(), 0, 1)"));
    expectSilent(RULE, code("new Date(range)"));
  });

  it("does not trust a loop variable or a parameter", () => {
    expectSilent(RULE, `for (const day of days) out.push(day.toISOString().slice(0, 10));`);
    expectSilent(RULE, `function f(day) { if (!day) day = new Date(y, m, 1); return day.toISOString().slice(0, 10); }`);
  });

  it("knows setHours(0, 0, 0, 0) is local midnight", () => {
    const code = (reset: string) => `const day = new Date(); ${reset} const key = day.toISOString().slice(0, 10);`;
    expectFires(RULE, code("day.setHours(0, 0, 0, 0);"));
    expectFires(RULE, code("day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - 7);"));
    expectSilent(RULE, code("day.setUTCHours(0, 0, 0, 0);"));
    expectSilent(RULE, code("day.setHours(23, 59, 59, 999);"));
    expectSilent(RULE, code("day.setHours(0, 0, 0, 0); day.setHours(12);"));
    expectSilent(RULE, code("if (wholeDay) { day.setHours(0, 0, 0, 0); }"));
  });

  it("accepts a date moved off midnight before it is written", () => {
    const code = (fix: string) => `const d = new Date(y, m, 1); ${fix} const key = d.toISOString().slice(0, 10);`;
    expectFires(RULE, code(""));
    expectSilent(RULE, code("d.setHours(12);"));
    expectSilent(RULE, code("d.setMinutes(d.getMinutes() - d.getTimezoneOffset());"));
  });

  it("follows the date into a formatter, and reports the formatter once", () => {
    const pad = `const ymd = (d: Date) => d.toISOString().slice(0, 10);\n`;
    const found = expectFires(RULE, `${pad}const from = ymd(new Date(y, m, 1));\nconst to = ymd(new Date(y, m + 1, 0));`);
    assert.deepEqual(found.map((f) => f.line), [2]);
    assert.match(found[0]!.message, /on line 1/);
    expectSilent(RULE, `${pad}const from = ymd(new Date(Date.UTC(y, m, 1)));\nconst to = ymd(new Date());`);
  });

  it("follows the date into a method of the same class", () => {
    const cls = (arg: string) => `class Report {
      private ymd(d: Date) { return d.toISOString().slice(0, 10); }
      range(y, m) { return this.ymd(${arg}); }
    }`;
    expectFires(RULE, cls("new Date(y, m, 1)"));
    expectSilent(RULE, cls("new Date()"));
  });

  it("reports a UTC date joined to a local clock", () => {
    const stamp = (hours: string) => `function stamp(date) {
      const day = date.toISOString().substring(0, 10);
      return day + " " + date.${hours}() + ":00";
    }`;
    const [found] = expectFires(RULE, stamp("getHours"));
    assert.match(found!.message, /yesterday's date/);
    expectSilent(RULE, stamp("getUTCHours"));
  });

  it("reports one wrong date once, however many filters it goes into", () => {
    const found = expectFires(
      RULE,
      `const start = new Date(y, m, 1);
       const a = "a >= " + start.toISOString().split("T")[0];
       const b = "b >= " + start.toISOString().split("T")[0];`,
    );
    assert.equal(found.length, 1);
  });
});

describe("no-unclamped-month-shift", () => {
  const RULE = "no-unclamped-month-shift";
  const calendar = (first: string, reset: string) => `
    const [month, setMonth] = useState(() => { const today = new Date(); return ${first}; });
    const open = () => setMonth(${reset});
    const next = () => setMonth(new Date(month.setMonth(month.getMonth() + 1)));`;
  const FIRST = "new Date(today.getFullYear(), today.getMonth(), 1)";

  it("is silent when React state only ever holds a first of the month", () => {
    expectSilent(RULE, calendar(FIRST, FIRST));
    expectFires(RULE, calendar("new Date()", FIRST));
    expectFires(RULE, calendar(FIRST, "new Date()"));
  });

  it("does not trust a setter handed to other code", () => {
    expectSilent(RULE, calendar(FIRST, FIRST));
    expectFires(RULE, `${calendar(FIRST, FIRST)}\n<Picker onChange={setMonth} />;`, { filePath: "calendar.jsx" });
  });

  it("reports a copy shifted where it is made", () => {
    const code = (today: string) => `const today = ${today}; const end = new Date(new Date(today).setMonth(today.getMonth() + months));`;
    expectFires(RULE, code("new Date()"));
    expectSilent(RULE, code("new Date(y, m, 1)"));
    expectSilent(RULE, `${code("new Date()")} if (end.getDate() !== today.getDate()) end.setDate(0);`);
  });

  it("reports the constructor asked for the same day of another month", () => {
    const code = (day: string) => `const now = new Date(); const past = new Date(now.getFullYear(), now.getMonth() - 18, ${day});`;
    expectFires(RULE, code("now.getDate()"));
    expectSilent(RULE, code("1"));
    expectSilent(RULE, code("Math.min(now.getDate(), 28)"));
  });
});

describe("no-async-array-callback reads a callback passed by name", () => {
  const RULE = "no-async-array-callback";

  it("reports an async predicate declared elsewhere in the file", () => {
    const code = (kind: string) => `const isMine = ${kind} (e) => { return e.owner === me; }; const mine = events.filter(isMine);`;
    expectFires(RULE, code("async"));
    expectSilent(RULE, code(""));
  });

  it("reports named work that forEach does not wait for", () => {
    const code = (call: string) => `async function send(user) { await mail(user); } ${call}`;
    expectFires(RULE, code("users.forEach(send);"));
    expectSilent(RULE, code("await Promise.all(users.map(send));"));
  });

  it("does not guess at a name that can hold another function", () => {
    expectSilent(RULE, `let keep = async (e) => load(e); keep = (e) => e.ok; events.filter(keep);`);
  });
});

describe("express-missing-return-after-response in a branch with an else", () => {
  const RULE = "express-missing-return-after-response";
  const handler = (refuse: string, end = "res.send(redeem(order));") => `
    app.post("/redeem", async (req, res) => {
      let order;
      if (req.body.id) { order = load(req.body.id); }
      else { ${refuse} }
      ${end}
    });`;

  it("reports a refusal that is certain to be followed by a second response", () => {
    const [found] = expectFires(RULE, handler(`res.send({ error: "save the order first" });`));
    assert.match(found!.message, /again on line 6/);
    expectSilent(RULE, handler(`return res.send({ error: "save the order first" });`));
  });

  it("needs the second response to be certain", () => {
    expectSilent(RULE, handler(`res.send({ error: "x" });`, "if (order) res.send(redeem(order));"));
    expectSilent(RULE, handler(`res.send({ error: "x" });`, "if (!order) return; res.send(redeem(order));"));
    expectSilent(RULE, handler(`res.send({ error: "x" });`, "await audit(order);"));
  });

  it("allows an empty end() after the response", () => {
    expectSilent(RULE, handler(`res.json({ error: "x" });`, "res.end();"));
    expectFires(RULE, handler(`res.json({ error: "x" });`, "res.end(body);"));
  });

  it("sees a catch that answers and then lets the handler answer again", () => {
    const code = (exit: string) => `
      app.get("/u", async (req, res) => {
        let user;
        try { user = await find(req.params.id); } catch (e) { ${exit} res.status(500).json({ error: "failed" }); }
        res.json(user);
      });`;
    expectFires(RULE, code(""));
    expectSilent(RULE, code("return"));
  });
});

describe("no-error-response-with-success-status", () => {
  const RULE = "no-error-response-with-success-status";
  const caught = (reply: string) => `async function show({ response }) { try { return await load(); } catch (error) { ${reply} } }`;

  it("knows AdonisJS names the status in the method", () => {
    expectFires(RULE, caught(`return response.ok({ status: false, message: "failed" });`));
    expectSilent(RULE, caught(`return response.internalServerError({ status: false, message: "failed" });`));
    expectSilent(RULE, caught(`return response.ok({ status: true, data: cached });`));
  });

  it("reads a failure spelled as a word or a zero", () => {
    expectFires(RULE, caught(`return response.json({ status: "error", message: "failed" });`));
    expectFires(RULE, caught(`return response.json({ success: 0, message: "failed" });`));
    expectSilent(RULE, caught(`return response.json({ status: "success", data: [] });`));
    expectSilent(RULE, caught(`return response.json({ status: 0, data: [] });`));
  });

  it("reads a payload declared before it is sent", () => {
    const code = (payload: string) => caught(`const body = ${payload}; return response.json(body);`);
    expectFires(RULE, code(`{ error: error.message }`));
    expectSilent(RULE, code(`{ data: [] }`));
  });

  it("does not judge a payload built before the failure", () => {
    const body = `const body = { error: "none yet" };`;
    expectSilent(RULE, `${body} ${caught(`return response.json(body);`)}`);
    expectFires(RULE, caught(`${body} return response.json(body);`));
  });
});

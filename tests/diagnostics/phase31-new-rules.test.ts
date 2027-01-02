/** Four rules from serious bugs that a hand review found and the tool did not. Silent cases marked "corpus" copy a correct implementation of a real project. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-signature-over-timestamp-only", () => {
  const R = "no-signature-over-timestamp-only";
  const handler = (signed: string, body = "const { order_id, status } = req.body; await pay(order_id, status);", compare = "if (req.headers['x-signature'] !== expected) return res.sendStatus(401);") => `
    import { createHmac, createHash, timingSafeEqual } from "node:crypto";
    export async function callback(req, res) {
      const timestamp = req.headers["x-timestamp"];
      const expected = createHmac("sha256", process.env.SECRET).update(${signed}).digest("hex");
      ${compare}
      ${body}
    }`;

  test("an HMAC of the timestamp lets any body through", () => {
    const [f] = expectFires(R, handler("timestamp"));
    assert.match(f!.message, /covers only `timestamp`, not the request body that `callback` acts on/);
    for (const signed of ["String(timestamp)", "`${timestamp}`", "`v0:${timestamp}`", "req.headers.timestamp"]) expectFires(R, handler(signed));
    expectFires(R, handler("timestamp", undefined, "if (!timingSafeEqual(Buffer.from(req.headers.sig), Buffer.from(expected))) return res.sendStatus(401);"));
    expectFires(R, handler("timestamp", "await save(req.body);"));
  });

  test("the check in a method of the same class (corpus)", () => {
    const controller = (read: string) => `
      import crypto from "node:crypto";
      export default class Admin {
        private authenticate(token: string, timestamp: string) {
          const expected = crypto.createHmac("sha256", env.get("SECRET")).update(timestamp).digest("hex");
          if (token !== expected) return false;
          return Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
        }
        async update({ request, response }) {
          ${read}
          if (!this.authenticate(body.token, body.timestamp)) return response.unauthorized();
          await apply(body);
        }
      }`;
    expectFires(R, controller("const body = request.all() as Record<string, string>;"));
    // Nothing of the body is read, as far as this file shows.
    expectSilent(R, controller("const body = credentialsOf(request);"));
  });

  test("the body is signed (corpus)", () => {
    for (const signed of ["timestamp + req.rawBody", "`${timestamp}.${JSON.stringify(req.body)}`", "req.rawBody", "`${req.body.order_id}|${req.body.payment_id}`", "payload"]) expectSilent(R, handler(signed));
    // The body is covered by a digest of its own.
    expectSilent(R, handler("timestamp", "if (createHash('sha256').update(req.rawBody).digest('hex') !== req.headers.digest) return; await pay(req.body.order_id);"));
  });

  test("the side that signs, a CSRF nonce, and a body that holds only the proof", () => {
    expectSilent(R, `export const headers = (body) => { const timestamp = String(Date.now()); const token = createHmac("sha256", KEY).update(timestamp).digest("hex"); return axios.post(URL, { ...body, token, timestamp }); };`);
    expectSilent(R, handler("nonce"));
    expectSilent(R, handler("timestamp", "await runNightlyJob();"));
    expectSilent(R, handler("timestamp", "const { signature, timestamp: at } = req.body; log(at);"));
  });
});

describe("no-security-check-switched-off", () => {
  const R = "no-security-check-switched-off";
  const middleware = (top: string, first: string, rest = "if (!ALLOWED.includes(req.ip)) return res.status(403).json({ message: 'Forbidden' }); next();") =>
    `${top}\nexport function allowlist(req, res, next) { ${first} ${rest} }`;

  test("a constant lets every request past the check", () => {
    const [f] = expectFires(R, middleware("const IS_PRODUCTION = false;", "if (!IS_PRODUCTION) return next();"));
    assert.match(f!.message, /`IS_PRODUCTION` is a fixed value in this file, so `allowlist` always lets the request through/);
    expectFires(R, middleware("const SKIP = true;", "if (SKIP) { next(); return; }"));
    expectFires(R, middleware("const SKIP = true;", "if (SKIP || req.path === '/health') return next();"));
    expectFires(R, middleware("", "if (true || isAllowed(req.ip)) return next();"));
    expectFires(R, `const OFF = true; class RolesGuard { canActivate(ctx) { if (OFF) return true; if (!ok(ctx)) throw new ForbiddenException(); return true; } }`);
  });

  test("a refusal behind a constant that is false", () => {
    const [f] = expectFires(R, middleware("const ENFORCE = false;", "if (ENFORCE && !ok(req)) return res.sendStatus(401);", "next();"));
    assert.match(f!.message, /never refused: `ENFORCE` is a fixed value/);
    expectFires(R, middleware("const LIMIT = false;", "if (LIMIT && hits(req) > 100) throw createHttpError(429);", "next();").replace("createHttpError", "new HttpError"));
  });

  test("the switch is read from somewhere, or leaves the check on", () => {
    for (const top of [
      "const IS_PRODUCTION = process.env.NODE_ENV === 'production';",
      "import { IS_PRODUCTION } from './config';",
      "let IS_PRODUCTION = false; export const enable = () => { IS_PRODUCTION = true; };",
      "const IS_PRODUCTION = true;",
    ]) expectSilent(R, middleware(top, "if (!IS_PRODUCTION) return next();"));
    expectSilent(R, middleware("const SKIP = false;", "if (SKIP && req.query.debug) return next();"));
  });

  test("nothing is refused, or another rule reports it", () => {
    expectSilent(R, middleware("const VERBOSE = false;", "if (!VERBOSE) return next();", "console.log(req.url); next();"));
    expectSilent(R, `const BANNER = false; function page(req, res) { if (!BANNER) return res.render("plain"); res.status(403).end(); }`);
    expectSilent(R, middleware("", "if (true) return next();"));
    expectFires("no-constant-condition", middleware("", "if (true) return next();"));
    expectSilent(R, middleware("", "return next();"));
    expectFires("no-unreachable-code", middleware("", "return next();"));
  });
});

describe("no-unlimited-otp-attempts", () => {
  const R = "no-unlimited-otp-attempts";
  const verify = (mid: string, read = "await Otp.findOne({ phone }).sort({ createdAt: -1 })", top = "") => `${top}
    export async function verifyOtp(req, res) {
      const { phone, otp } = req.body;
      const row = ${read};
      if (!row || row.expires_at < new Date()) return res.status(400).json({ message: "Expired" });
      ${mid}
      row.is_verified = true;
      await row.save();
      return res.json({ ok: true });
    }`;
  const WRONG = `if (row.otp !== otp) { return res.status(400).json({ message: "Invalid" }); }`;

  test("a wrong code leaves no trace (corpus)", () => {
    const [f] = expectFires(R, verify(WRONG));
    assert.match(f!.message, /nothing in this code counts it/);
    expectFires(R, verify(`const isMatch = String(row.otp).trim() === String(otp).trim(); if (!isMatch) return res.json({ ok: false });`));
    expectFires(R, verify(`const stored = String(row.demo_otp || "").trim(); if (stored !== otp) throw new BadRequest("Invalid");`));
    expectFires(R, `class S { async verifyOtp(phone, otp) { const [row] = await db.select().from(otps).where(eq(otps.phone, phone)).limit(1); if (!row) return { ok: false };
      const valid = await bcrypt.compare(otp, row.otpHash); if (!valid) return { ok: false }; await db.update(otps).set({ verified: 1 }); return { ok: true }; } }`);
    expectFires(R, `async function check({ request, response }) { const { otp, phone } = request.body(); const row = await store.findOne({ phone }); const isMatch = row.otp === otp; return response.ok({ status: isMatch }); }`);
    expectFires(R, verify(`if (row.otp === otp) { row.ok = true; await row.save(); return res.json({ ok: true }); } return res.status(400).end();`).replace(/row\.is_verified = true;\s+await row\.save\(\);/, ""));
  });

  test("wrong answers are counted, or the code is used up (corpus)", () => {
    expectSilent(R, verify(`if (row.otp !== otp) { await addWrong(row.id); return res.status(400).end(); }`));
    expectSilent(R, verify(`if (row.otp !== otp) { row.n += 1; row.save().catch(log); return res.status(400).end(); }`));
    expectSilent(R, verify(`if (row.otp !== otp) { await row.deleteOne(); return res.status(400).end(); }`));
    expectSilent(R, verify(`if (row.wrong_tries >= 5) return res.status(429).end(); ${WRONG}`));
    expectSilent(R, verify(WRONG, "await Otp.findOneAndUpdate({ phone, n: { $lt: 5 } }, { $inc: { n: 1 } })"));
    expectSilent(R, verify(`if (row.otp === otp) { await done(row); } else { await note(row); return res.status(400).end(); }`));
    expectSilent(R, `async function check(phone, otp) { const row = await Otp.findOne({ phone }); return row.otp === otp; }
      async function login(req, res) { const user = await load(req); if (user.failedAttempts > 5) return res.status(429).end(); if (!(await check(req.body.phone, req.body.otp))) return res.status(401).end(); }`);
  });

  test("something that may be a limit", () => {
    expectSilent(R, verify(`await checkLimit(phone); ${WRONG}`));
    expectSilent(R, verify(WRONG, undefined, `import rateLimit from "express-rate-limit";`));
    expectSilent(R, `import { Throttle } from "@nestjs/throttler"; class C { @Throttle(5, 60) async verify(phone, otp) { const row = await this.repo.findOne({ phone }); if (row.otp !== otp) return false; return true; } }`);
    const route = (middle: string) => `app.post("/verify", ${middle} async (req, res) => { const row = await Otp.findOne({ phone: req.body.phone }); if (row.otp !== req.body.otp) return res.sendStatus(400); res.json({ ok: true }); });`;
    expectSilent(R, route("slowDown,"));
    expectFires(R, route("validateBody(schema),"));
    expectFires(R, route(""));
  });

  test("no code to guess", () => {
    expectSilent(R, verify(`if (row.status !== status) return res.status(400).end();`));
    expectSilent(R, verify(`if (row.otp !== null) return res.status(400).end();`));
    expectSilent(R, `async function login(req, res) { const user = await User.findOne({ id: req.body.id }); if (!totp.verify(req.body.code, user.otpSecret)) return res.sendStatus(401); }`);
    expectSilent(R, `async function same(otp) { const row = await Otp.findOne({ a: 1 }); return row.otp === row.previousOtp; }`);
  });
});

describe("no-create-before-status-claim", () => {
  const R = "no-create-before-status-claim";
  const approve = (body: string, read = "await Requests.findOne({ id: req.params.id })") => `
    app.post("/approve/:id", async (req, res) => {
      const row = ${read};
      if (!row) return res.status(404).end();
      if (row.status !== Status.PENDING) { return res.status(409).end(); }
      ${body}
      res.json({ ok: true });
    });`;
  const CREATE = "const lead = await Lead.create({ name: row.name });";
  const SAVE = "row.status = Status.APPROVED; row.at = new Date(); await row.save();";

  test("the record is made before the status is taken (corpus)", () => {
    const [f] = expectFires(R, approve(`${CREATE} ${SAVE}`));
    assert.match(f!.message, /both find the old `status`.*can then be created twice/);
    expectFires(R, approve(`if (req.body.action === "reject") { row.status = Status.REJECTED; await row.save(); return res.end(); } ${CREATE} ${SAVE}`));
    expectFires(R, approve(`await prisma.lead.create({ data: { name: row.name } }); ${SAVE}`));
    // One call away, in the same class.
    expectFires(R, `import type { HttpContext } from "@adonisjs/core/http";
      export default class C { async act({ request, response }: HttpContext) { const row = await Requests.findOne({ id: request.input("id") }); if (row.status !== "PENDING") return response.conflict();
        const lead = await this.makeLead(row); row.status = "APPROVED"; await row.save(); return response.ok(lead); }
        private async makeLead(row) { const form = await Form.findOne({ id: row.form }); const lead = await Lead.create({ form, name: row.name }); return lead; } }`);
  });

  test("the status is claimed first (corpus)", () => {
    expectSilent(R, approve(`${CREATE}`, `await Requests.findOneAndUpdate({ id: req.params.id, status: "PENDING" }, { $set: { status: "APPROVED" } })`));
    expectSilent(R, approve(`const won = await Requests.updateOne({ id: row.id, status: "PENDING" }, { $set: { status: "WORKING" } }); if (!won.modifiedCount) return res.end(); ${CREATE} ${SAVE}`));
    expectSilent(R, approve(`${SAVE} ${CREATE}`));
  });

  test("a lock, a transaction, or a status that depends on more (corpus)", () => {
    expectSilent(R, approve(`await redlock.acquire([row.id], 5000); ${CREATE} ${SAVE}`));
    expectSilent(R, approve(`const s = await mongoose.startSession(); s.startTransaction(); ${CREATE} ${SAVE}`));
    expectSilent(R, approve(`await CouponUsage.create({ id: row.id }); row.used += 1; if (row.used >= row.max) { row.status = "exhausted"; } await row.save();`));
  });

  test("nothing is created, or it is not a request", () => {
    expectSilent(R, approve(`await notify(row); ${SAVE}`));
    expectSilent(R, `async function nightly(id) { const row = await Requests.findOne({ id }); if (row.status !== "PENDING") return; await Lead.create({ id }); row.status = "DONE"; await row.save(); }`);
  });
});

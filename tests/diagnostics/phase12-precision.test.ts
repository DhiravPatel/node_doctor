/** Missed-detection pairs: each firing case is a shape found in real code that no rule reported. */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("cors-credentials-reflect: every place CORS options are written", () => {
  const R = "cors-credentials-reflect";
  const adonis = (body: string): string =>
    `import { defineConfig } from "@adonisjs/cors"; const corsConfig = defineConfig({ ${body} }); export default corsConfig;`;
  test("fires on AdonisJS, Nest, Fastify, Socket.IO and a named options object", () => {
    expectFires(R, adonis(`enabled: true, origin: true, credentials: true`));
    expectFires(R, adonis(`origin: "*", credentials: true`));
    expectFires(R, `app.enableCors({ origin: true, credentials: true });`);
    expectFires(R, `await fastify.register(cors, { origin: true, credentials: true });`);
    expectFires(R, `const io = new Server(http, { cors: { origin: true, credentials: true } });`);
    expectFires(R, `const corsOptions = { origin: true, credentials: true }; app.use(cors(corsOptions));`);
  });
  test("silent when switched off, listed, environment-dependent, or another package's config", () => {
    expectSilent(R, adonis(`enabled: false, origin: true, credentials: true`));
    expectSilent(R, adonis(`origin: true, credentials: false`));
    expectSilent(R, adonis(`origin: app.inDev ? true : [], credentials: true`));
    expectSilent(R, adonis(`origin: ["https://app.example.com"], credentials: true`));
    expectSilent(R, `import { defineConfig } from "vite"; export default defineConfig({ origin: true, credentials: true });`);
    expectSilent(R, `await fastify.register(cors, { origin: config.origins, credentials: true });`);
  });
});

describe("no-nosql-object-injection: one raw body field", () => {
  const R = "no-nosql-object-injection";
  const h = (body: string): string => `export const handler = async (req, res) => { ${body} };`;
  const adonis = (body: string): string => `class C { async run({ request, response }) { ${body} } }`;
  test("fires when it selects a bulk write", () => {
    expectFires(R, h(`await Event.deleteMany({ groupId: req.body.groupId });`));
    expectFires(R, h(`const { groupId } = req.body; if (!groupId) return; await Event.updateMany({ groupId }, { $set: { off: true } });`));
    expectFires(R, adonis(`const { form_id } = request.body(); await Step.deleteMany({ form_id });`));
    expectFires(R, adonis(`const id = request.input("id"); await Step.deleteMany({ form_id: id });`));
    expectFires(R, adonis(`const user = await this.validateUser(request); const { id } = request.all(); await Step.deleteMany({ form_id: id });`));
  });
  test("fires when the other fields narrow nothing", () => {
    expectFires(R, h(`const { projectId } = req.body; await Ad.deleteMany({ projectId, status: "old", uid: { $nin: keep } });`));
    expectFires(R, h(`const { projectId, userId } = req.body; await Ad.deleteMany({ projectId, userId });`));
  });
  test("silent when a trusted field keeps the write inside one account", () => {
    expectSilent(R, h(`const { projectId } = req.body; await Ad.deleteMany({ projectId, userId: req.user.id });`));
    expectSilent(R, h(`const { projectId } = req.body; await Ad.deleteMany({ projectId, uid: { $in: ids } });`));
  });
  test("fires when it is the secret being checked", () => {
    expectFires(R, h(`const user = await User.findOne({ resetToken: req.body.token });`));
    expectFires(R, h(`const { email, otp } = req.body; const row = await Login.findOne({ email, otp });`));
  });
  test("silent when the handler casts or checks the field", () => {
    expectSilent(R, h(`await Event.deleteMany({ groupId: String(req.body.groupId) });`));
    expectSilent(R, h(`const { groupId } = req.body; if (typeof groupId !== "string") return; await Event.deleteMany({ groupId });`));
    expectSilent(R, h(`const { groupId } = req.body; const clean = groupId.trim(); await Event.deleteMany({ groupId });`));
    expectSilent(R, h(`const { groupId } = req.body; if (!isValidObjectId(groupId)) return; await Event.deleteMany({ groupId });`));
    expectSilent(R, h(`const { groupId } = schema.parse(req.body); await Event.deleteMany({ groupId });`));
    expectSilent(R, h(`const errors = validationResult(req); const { groupId } = req.body; await Event.deleteMany({ groupId });`));
    expectSilent(R, adonis(`const { id } = await request.validateUsing(v); await Step.deleteMany({ id });`));
  });
  test("silent on path params, ordinary lookups and SQL ORMs", () => {
    expectSilent(R, h(`await Event.deleteMany({ groupId: req.params.groupId });`));
    expectSilent(R, h(`const { id } = req.body; const row = await Event.findOne({ id });`));
    expectSilent(R, h(`const { user_id, sessionId } = req.body; const row = await Event.findOne({ user_id, sessionId });`));
    expectSilent(R, h(`await prisma.event.deleteMany({ where: { groupId: req.body.groupId } });`));
    expectSilent(R, h(`const user = await User.findOne({ email: "a", token: hash(req.body.token) });`));
  });
});

describe("no-math-random-for-token: PINs and codes", () => {
  const R = "no-math-random-for-token";
  test("fires on a PIN, a verification code, and a fallback", () => {
    expectFires(R, `let pin; pin = Math.floor(100000 + Math.random() * 900000).toString();`);
    expectFires(R, `const loginPin = String(Math.random()).slice(2, 8);`);
    expectFires(R, `const verificationCode = Math.floor(Math.random() * 1e6);`);
    expectFires(R, `const token = given || Math.random().toString(36);`);
    expectFires("no-weak-hash-for-password", `const passwordMatches = createHash("md5").update(input).digest("hex") === row.hash;`);
    expectFires(R, `const token = given ? given : Math.random().toString(36);`);
  });
  test("silent on postal codes, spin, map pins and a coin toss", () => {
    expectSilent(R, `const pin_code = Math.floor(Math.random() * 1e6);`);
    expectSilent(R, `const p = { spin: (Math.random() - 0.5) * 0.4 };`);
    expectSilent(R, `const pin = { lat: Math.random() * 90, lng: 2 };`);
    expectSilent(R, `const discountCode = Math.random().toString(36);`);
    expectSilent(R, `const token = Math.random() < 0.5 ? a : b;`);
    expectSilent(R, `const isToken = kind && Math.random() < 0.5;`);
    expectSilent("no-predictable-security-token", `const isTokenValid = token.lifetime && Date.now() < expiry;`);
  });
});

describe("require-secure-cookie-flags: flags that depend on the environment", () => {
  const R = "require-secure-cookie-flags";
  test("silent when the author decided the flag, or it is spread in", () => {
    expectSilent(R, `res.cookie("jwt", t, { httpOnly: true, secure: process.env.NODE_ENV === "production" });`);
    expectSilent(R, `res.cookie("jwt", t, { ...baseOptions, maxAge: 1 });`);
    expectSilent(R, `response.cookie("jwt", t);`, { capabilities: ["node", "adonis"] });
    expectSilent(R, `response.cookie("jwt", t, { maxAge: 60 });`, { capabilities: ["node", "adonis"] });
  });
  test("fires on a flag switched off, and on Fastify's setCookie", () => {
    expectFires(R, `res.cookie("jwt", t, { httpOnly: true, secure: false });`);
    expectFires(R, `res.cookie("jwt", t, { httpOnly: undefined, secure: true });`);
    expectFires(R, `reply.setCookie("token", t, { httpOnly: true });`);
    expectFires(R, `response.cookie("jwt", t, { httpOnly: false, secure: true });`, { capabilities: ["node", "adonis"] });
  });
});

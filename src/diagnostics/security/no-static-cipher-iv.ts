import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext, RefuteContext } from "../../core/types.ts";
import { enclosingFunctionName, findEnclosingFunction, getCalleeName, getMethodName, findAncestor, getStaticStringValue, staticMemberPath } from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { isTestFile } from "../../core/test-file.ts";

/**
 * `createCipheriv` with an initialization vector that never changes.
 *
 *   ❌ crypto.createCipheriv("aes-256-cbc", key, "1234567812345678")
 *   ❌ crypto.createCipheriv("aes-256-gcm", key, Buffer.alloc(12))
 *   ✅ const iv = crypto.randomBytes(16);
 *      crypto.createCipheriv("aes-256-cbc", key, iv);   // store iv with the ciphertext
 *
 * An IV exists to make the same plaintext encrypt differently every time. Fix it
 * and the cipher becomes a deterministic function of the plaintext. MEASURED,
 * rather than asserted — the same key, the same plaintext, twice:
 *
 *   CBC, fixed IV:  2bb3f4f2bd6704d2e52480cca69d3ecf…
 *                   2bb3f4f2bd6704d2e52480cca69d3ecf…   identical
 *   CBC, random IV: different every time
 *
 * That leaks equality — an observer learns which records hold the same value,
 * which is enough to de-anonymise a column of statuses, salaries or IDs — and
 * because CBC chains block by block, two messages sharing a prefix share a
 * ciphertext prefix: measured, 32 identical hex characters for
 * `"transfer 100 to alice"` and `"transfer 100 to bob"`.
 *
 * For GCM and any counter mode it is worse than a leak, it is a break. Reusing a
 * nonce reuses the keystream, so `ct1 XOR ct2 == pt1 XOR pt2` exactly — measured:
 * both sides came out `030303030303030303030303`. Authentication falls with it,
 * because the authentication key can be recovered from two messages under one
 * nonce.
 *
 * FOUND IN THE CORPUS at three sites, all the same helper copied across a
 * monorepo's variants: a `static encrypt()` holding a hardcoded key AND a
 * hardcoded 16-character IV, so every value the application ever encrypts uses
 * the same pair. node.doctor reported nothing on that file before this rule —
 * `no-weak-cipher` judges the ALGORITHM, and `aes-256-cbc` is a fine algorithm.
 *
 * PRECISION MODEL. The IV must be provably constant: a literal, a
 * `Buffer.from(<literal>)`, a `Buffer.alloc(n)` (all zero bytes), an environment
 * variable, or a `const` binding initialised to one of those. Anything the file cannot
 * decide — a parameter, a call result, a property read — is silence.
 *
 *   - An IV from the ENVIRONMENT (`env.get("IV")`, `process.env.ENCRYPTION_IV`) cannot
 *     change between two messages of one process, so the claim holds, but it is a
 *     WARNING. The one in the corpus with callers elsewhere encrypts an id and looks the
 *     record up by the result, which works only because equal input gives equal output.
 *     The variable has to be named for an IV and nothing else: `HDFC_IV` or `PARTNER_IV` is fixed by the other
 *     side of a protocol, and the developer cannot change it. An encrypt helper that no
 *     file in the project mentions is dropped once the project is known (`refute`).
 *   - `crypto.randomBytes(…)` / `randomFillSync` are the correct form and are
 *     never reported, inline or through a binding.
 *   - Only ENCRYPTION is judged. `createDecipheriv` must be given the very IV the
 *     ciphertext was produced with, so a literal there is a consequence of the
 *     defect, not the defect.
 *   - A `null` IV is ECB, which is `no-weak-cipher`'s business, not this rule's.
 *   - Test and fixture files are excluded: a fixed IV is how you write a
 *     reproducible crypto test.
 */

/**
 * Test and fixture paths, alongside `isTestFile`.
 *
 * That helper demands proof — a runner import, or a test path AND real test
 * declarations — so a `.test.ts` holding only crypto helpers is correctly not
 * "provably a test". Here the path alone is enough: a fixed IV is exactly how you
 * write a reproducible crypto test.
 */
const TEST_OR_FIXTURE =
  /(^|[/\\])(__tests__|tests?|spec|fixtures?|mocks?)[/\\]|[.-](test|spec|fixture|mock)\.[cm]?[jt]sx?$/i;

/** Random sources that make an IV unique per message. */
const RANDOM_SOURCES = new Set(["randomBytes", "randomFillSync", "getRandomValues", "randomUUID"]);

/**
 * The object literal a `this.x` / `obj.x` read refers to.
 *
 * For `this`, that is the object literal whose property holds the enclosing
 * function — `var crypt = { iv: "…", encrypt: function () { this.iv } }`. Only a
 * literal is resolved: a class field or an imported object is not decidable here,
 * and undecidable is silence.
 */
const objectLiteralFor = (object: AstNode | null | undefined): AstNode | null => {
  if (!object) return null;
  if (object.type === "ObjectExpression") return object;
  if (object.type === "ThisExpression") {
    // Climb to the function this `this` belongs to, then to the object literal
    // that function sits in as a property value.
    const fn = findAncestor(object, (n) => n.type === "FunctionExpression" || n.type === "FunctionDeclaration");
    if (!fn) return null;
    const property = fn.parent as AstNode | undefined;
    if (property?.type !== "Property") return null;
    const owner = property.parent as AstNode | undefined;
    return owner?.type === "ObjectExpression" ? owner : null;
  }
  return null;
};

const NAMES_AN_IV = new Set(["iv", "vector", "nonce"]);
/** Words that say what the IV is for in this program. Any other word may name a partner. */
const OWN_IV_WORDS = new Set([
  ...NAMES_AN_IV, "init", "initialization", "initialisation", "encryption", "encrypt", "crypto", "cipher", "aes", "cbc", "gcm", "ctr",
  "128", "256", "secret", "key", "app", "jwt", "token", "auth", "refresh", "data", "db", "database", "field", "static", "fixed", "default",
]);

const isOwnIvName = (name: string): boolean => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w) => NAMES_AN_IV.has(w)) && words.every((w) => OWN_IV_WORDS.has(w));
};

const PASSES_VALUE = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression", "ParenthesizedExpression"]);

/** The variable in `process.env.IV`, `process.env["IV"]!` and `env.get("IV")`, when it is named as this program's own IV. */
const environmentIv = (raw: AstNode): string | null => {
  let node = raw;
  while (PASSES_VALUE.has(node.type)) node = node.expression as AstNode;
  if (node.type === "LogicalExpression") return environmentIv(node.left as AstNode);
  let name: string | null = null;
  if (node.type === "MemberExpression" && staticMemberPath(node.object as AstNode) === "process.env") {
    name = node.computed ? getStaticStringValue(node.property) : (node.property?.name ?? null);
  } else if (node.type === "CallExpression" && /^env\.get$/i.test(getCalleeName(node) ?? "")) {
    name = getStaticStringValue((node.arguments as AstNode[])[0]);
  }
  return name !== null && isOwnIvName(name) ? name : null;
};

/** Reads a name's one value: a `const`, or a `var`/`let` that nothing assigns again. */
const settledValues = ({ program, scope }: Pick<DiagnosticContext, "program" | "scope">) => {
  /** Names assigned anywhere in the file — a reassigned binding is unknown. */
  let reassigned: Set<string> | null = null;
  const isReassigned = (name: string): boolean => {
    if (reassigned === null) {
      reassigned = new Set<string>();
      for (const node of collectDescendants(program, (n) => n.type === "AssignmentExpression")) {
        const left = node.left as AstNode | undefined;
        if (left?.type === "Identifier") reassigned.add(String(left.name));
      }
    }
    return reassigned.has(name);
  };

  return (name: string, from: AstNode): AstNode | undefined => {
    const binding = scope.getBinding(name, from);
    if (!binding) return undefined;
    // A `const` is settled. A `var`/`let` counts only if nothing ever assigns
    // to it — the corpus's second defect is `var iv = this.iv`, written once
    // and never touched again, and requiring `const` alone missed it.
    if (binding.kind !== "const" && isReassigned(name)) return undefined;
    return binding.initNode as AstNode | undefined;
  };
};

/** What makes an IV the same every time: text in the source, or a variable set once per process. */
type Constant = { reason: string; variable?: string };

/** Why this IV is constant, or null when it is not decidably constant. */
const constantIvReason = (
  node: AstNode | null | undefined,
  resolve: (name: string, from: AstNode) => AstNode | undefined,
  depth = 0,
): Constant | null => {
  if (!node || depth > 3) return null;

  const variable = environmentIv(node);
  if (variable !== null) return { reason: `read from the environment variable \`${variable}\``, variable };

  if (node.type === "Literal") {
    // `null` is ECB — a different rule's subject.
    if (node.value === null) return null;
    if (typeof node.value === "string") return { reason: "a string literal" };
    return null;
  }

  if (node.type === "TemplateLiteral") {
    return ((node.expressions as AstNode[] | undefined) ?? []).length === 0 ? { reason: "a template literal" } : null;
  }

  if (node.type === "CallExpression") {
    const method = getMethodName(node) ?? getCalleeName(node);
    if (method !== null && RANDOM_SOURCES.has(method.split(".").pop() ?? method)) return null;
    const callee = node.callee as AstNode | undefined;
    if (callee?.type === "MemberExpression") {
      const object = callee.object as AstNode | undefined;
      const property = callee.property as AstNode | undefined;
      if (
        object?.type === "Identifier" &&
        String(object.name) === "Buffer" &&
        property?.type === "Identifier"
      ) {
        const name = String(property.name);
        const first = ((node.arguments as AstNode[] | undefined) ?? [])[0];
        // `Buffer.alloc(16)` is sixteen zero bytes — the most fixed IV there is.
        if (name === "alloc") return { reason: "`Buffer.alloc`, which is all zero bytes" };
        if (name === "from") {
          const inner = first?.type === "ArrayExpression" ? null : constantIvReason(first, resolve, depth + 1);
          return inner && (inner.variable ? inner : { reason: "`Buffer.from` of a literal" });
        }
      }
    }
    return null;
  }

  if (node.type === "Identifier") {
    const initializer = resolve(String(node.name), node);
    return constantIvReason(initializer, resolve, depth + 1);
  }

  // `this.iv`, where the enclosing object literal declares `iv: "…"`.
  //
  // This is a real corpus shape and the first version missed it:
  //
  //   var crypt = {
  //     iv: "<16 characters>",
  //     encrypt: function (data, key) {
  //       var iv = this.iv;                       // ← one hop
  //       var cipher = crypto.createCipheriv(algo, key, iv);
  //
  // The IV is as fixed as a literal argument — more so, because every method on
  // the object shares it. Resolving it needs a property lookup on the object
  // literal the method is defined in, which no amount of binding resolution
  // reaches.
  if (node.type === "MemberExpression" && node.computed !== true) {
    const property = node.property as AstNode | undefined;
    if (property?.type !== "Identifier") return null;
    const owner = objectLiteralFor(node.object as AstNode);
    if (!owner) return null;
    for (const member of (owner.properties as AstNode[] | undefined) ?? []) {
      if (member.type !== "Property" || member.computed) continue;
      const key = member.key as AstNode | undefined;
      const name = key?.type === "Identifier" ? String(key.name) : key?.type === "Literal" ? String(key.value) : null;
      if (name !== String(property.name)) continue;
      const found = constantIvReason(member.value as AstNode | undefined, resolve, depth + 1);
      return found && { ...found, reason: `${found.reason}, shared by every method on the object` };
    }
  }

  return null;
};

/** Every file `from` reads, and the files those read. */
const readBy = (from: string, edges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> => {
  const seen = new Set([from]);
  for (const file of seen) for (const next of edges.get(file) ?? []) seen.add(next);
  return seen;
};

/**
 * Does no file mention the function this IV is used in? A scan of a few changed files
 * loads only what they import, so an answer needs a file that is there for another reason.
 */
const isNeverCalled = (iv: AstNode, { module, graph }: RefuteContext): boolean => {
  let fn = findEnclosingFunction(iv);
  while (fn && enclosingFunctionName(fn) === null) fn = findEnclosingFunction(fn.parent);
  const name = enclosingFunctionName(fn);
  if (!fn || !name || name === "constructor") return false;
  const own = (n: AstNode): boolean => n === fn!.id || (n.parent?.value === fn && n.parent!.key === n) || n.parent?.id === n || n.parent?.type === "ExportSpecifier";
  if (findDescendant(module.program, (n) => n.type === "Identifier" && n.name === name && !own(n))) return false;
  const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
  const loaded = readBy(module.filePath, graph.dependencyEdges());
  let others = false;
  for (const other of graph.modules.values()) {
    if (other === module) continue;
    if (word.test(other.sourceText)) return false;
    others ||= !loaded.has(other.filePath);
  }
  return others;
};

export const noStaticCipherIv = defineDiagnostic({
  id: "no-static-cipher-iv",
  title: "Cipher initialization vector is the same every time",
  severity: "error",
  category: "Security",
  confidence: "high",
  tags: ["crypto", "encryption"],
  recommendation:
    "Generate the IV per message — `const iv = crypto.randomBytes(16)` — and store it alongside the ciphertext; it is not secret, only unique. A fixed IV makes the cipher deterministic, so equal plaintexts produce equal ciphertexts and shared prefixes stay shared. In GCM or any counter mode a repeated nonce repeats the keystream, which reveals the XOR of two plaintexts and lets the authentication key be recovered. If you genuinely need deterministic encryption for searching, use a construction designed for it (AES-SIV) rather than a fixed IV.",
  // Asked of the environment form only: a warning about a helper nobody calls helps no one.
  refute: (iv, project) => constantIvReason(iv, settledValues(project.module))?.variable !== undefined && isNeverCalled(iv, project),
  create: (ctx) => {
    const resolve = settledValues(ctx);

    let inert: boolean | null = null;

    return {
      CallExpression: (node) => {
        const name = getMethodName(node) ?? getCalleeName(node);
        if (name === null || !name.endsWith("createCipheriv")) return;

        if (inert === null) {
          inert = isTestFile(ctx.program, ctx.normalizedFilePath) || TEST_OR_FIXTURE.test(ctx.normalizedFilePath);
        }
        if (inert) return;

        const iv = ((node.arguments as AstNode[] | undefined) ?? [])[2];
        if (!iv) return;
        const constant = constantIvReason(iv, resolve);
        if (constant === null) return;
        const { reason, variable } = constant;

        if (variable !== undefined) {
          ctx.report(
            iv,
            `This initialization vector is ${reason}, so every message is encrypted with the same one. Equal values then encrypt to equal text, and anyone who sees the output can tell which records hold the same value.`,
            {
              severity: "warn",
              recommendation:
                "Generate the IV per message with `crypto.randomBytes(16)` and store it with the ciphertext. If the encrypted value is also used to look records up, a random IV would break that: use AES-SIV, or keep an HMAC of the value beside it as the lookup key. If another company's protocol fixes the IV, there is nothing to change here.",
            },
          );
          return;
        }

        ctx.report(
          iv,
          `This initialization vector is ${reason}, so every encryption uses the same one and the cipher becomes deterministic — equal plaintexts produce byte-identical ciphertexts, and in CBC two messages sharing a prefix share a ciphertext prefix (measured: 32 identical hex characters). In GCM or a counter mode a repeated nonce repeats the keystream, so \`ct1 XOR ct2\` equals \`pt1 XOR pt2\` and authentication is broken outright. Generate it per message with \`crypto.randomBytes\` and store it with the ciphertext.`,
        );
      },
    };
  },
});

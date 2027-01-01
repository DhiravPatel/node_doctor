import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  findAncestor,
  findEnclosingFunction,
  getMethodName,
  getStaticStringValue,
  isUrlOperand,
  looksCallerControlled,
  namesConcreteHost,
  operandName,
  staticMemberPath,
  unwrapChain,
} from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A host allowlist written as a SUBSTRING test. `startsWith`, `includes` and
 * `endsWith` all answer a question about the text of a URL, and the browser and
 * `fetch` answer a question about its parsed host — so the two disagree, and the
 * attacker picks the gap.
 *
 *   ❌ if (!url.startsWith("https://trusted.com")) throw new Error("bad host");
 *   ❌ if (url.includes("trusted.com")) redirect(url);
 *   ✅ if (new URL(url).hostname !== "trusted.com") throw new Error("bad host");
 *   ✅ const h = new URL(url).hostname;
 *      if (h !== "trusted.com" && !h.endsWith(".trusted.com")) throw …
 *
 * MEASURED with Node's own `URL` parser — the same one `fetch` and every redirect
 * follow — against `ALLOW = "https://trusted.com"`:
 *
 *   url                                       startsWith includes endsWith  real hostname
 *   https://trusted.com/ok                    true       true     false     trusted.com
 *   https://trusted.com.evil.com/steal        TRUE       TRUE     false     trusted.com.evil.com
 *   https://trusted.com@evil.com/steal        TRUE       TRUE     false     evil.com
 *   https://evil.com/?next=https://trusted.com false     TRUE     TRUE      evil.com
 *
 * Every attack passes at least one of the three. `startsWith` falls to the
 * subdomain suffix `trusted.com.evil.com` and, worse, to `trusted.com@evil.com` —
 * where everything before the `@` is USERINFO and the real host is `evil.com`.
 * `includes` falls to anything at all, including a query parameter. `endsWith` on
 * a full URL is answered by the query string.
 *
 * A parsed hostname is safer but not automatically safe. Measured on the
 * hostname alone, against `"trusted.com"`:
 *
 *   hostname               ===     endsWith("trusted.com")  endsWith(".trusted.com")  startsWith
 *   trusted.com            true    true                     false                     true
 *   trusted.com.evil.com   false   false                    false                     TRUE
 *   nottrusted.com         false   TRUE                     false                     false
 *   api.trusted.com        false   true                     true                      false
 *
 * So `hostname.endsWith("trusted.com")` accepts `nottrusted.com`, and
 * `hostname.startsWith("trusted.com")` accepts `trusted.com.evil.com`. Only `===`
 * and a **dot-prefixed** suffix (`.trusted.com`) hold.
 *
 * WHY THIS MATTERS MORE THAN AN ORDINARY GAP. `no-ssrf-unvalidated-url` and
 * `no-open-redirect` both count `startsWith` as evidence that validation exists,
 * and go quiet when they see it. That is correct for their purpose — they ask
 * whether a check is present — but it means a developer who writes the bypassable
 * check gets SILENCE from this analyzer today, which reads as approval. This rule
 * is what makes that silence honest.
 *
 * PRECISION MODEL, and it is narrow, because a substring test on a string is one
 * of the most common operations in any program. All of these must hold:
 *
 *   - The method is `startsWith`, `includes`, `endsWith`, or an `indexOf`
 *     compared against `0` / `-1` — the hand-written spelling of the same test.
 *   - The receiver is named like a URL or a host, using the same vocabulary
 *     `no-unanchored-security-regex` uses, now shared rather than duplicated.
 *   - The argument is a STRING LITERAL naming a concrete host: a real TLD, a
 *     dotted IPv4, or `localhost`. A bare scheme (`url.startsWith("https://")`)
 *     is an "is this absolute?" detector with no trusted host to smuggle past,
 *     and is never reported. Neither is a non-literal argument.
 *   - The call is a BOOLEAN GATE — an `if`/`while`/ternary test, an operand of
 *     `&&`/`||`, under `!`, or returned — rather than a value being computed.
 *   - The branch does not REWRITE the value it just tested.
 *     `if (url.startsWith("git@github.com:")) url = …` is normalization: a
 *     dispatch on which spelling arrived, with no trust decision in it. That
 *     exclusion was not designed in advance — node.doctor's own self-scan
 *     reported its `normalizeRepoUrl`, which rewrites an SSH remote read out of
 *     the project's package.json, and the branch's EFFECT is what separates a
 *     rewrite from an allowlist.
 *
 *     `return url.replace("github.com", "raw.…")` next to `return url` is the same thing,
 *     and so is writing back to the setting the value was read from.
 *
 *   - The branch does not merely LABEL it (`return "github"`), and the value is not
 *     the server's own setting (`WEBAPP_URL`), which no caller chooses.
 *   - A match does not THROW. `if (webhookUrl.includes("//localhost")) throw …` is a
 *     refusal, and nothing is admitted by matching it. On a caller's URL it still
 *     fires: there it is a blocklist that `127.0.0.1` walks past.
 *
 * And the receiver's shape decides which spellings are wrong, because the two
 * tiers are measured separately: on a raw URL string every one of the four is
 * bypassable, while on a parsed hostname (`new URL(x).hostname`, or a binding
 * initialized from one) only `includes`, `startsWith` and a **dotless**
 * `endsWith` are — a dot-prefixed `endsWith` is the documented correct check and
 * is silent.
 */

/**
 * The substring tests this rule judges. `search`/`match` take a regex and belong
 * to `no-unanchored-security-regex`, which already models anchoring.
 */
const SUBSTRING_METHODS = new Set(["startsWith", "includes", "endsWith", "indexOf"]);

const HOST_NORMALIZERS = new Set(["toLowerCase", "toUpperCase", "trim", "replace", "toString"]);

/** A value NAMED as a bare host, as opposed to `url`, `origin` or `href`. */
const HOST_NAME_RE = /(?:host|hostname|domain)$/; // `operandName` lower-cases

/** Is this expression a parsed hostname — `new URL(x).hostname` / `.host`? */
const isParsedHostExpression = (node: AstNode | null | undefined): boolean => {
  const n = unwrapChain(node);
  // `new URL(u).hostname.toLowerCase()` is still the parsed hostname.
  if (n?.type === "CallExpression" && HOST_NORMALIZERS.has(getMethodName(n) ?? "")) {
    return isParsedHostExpression((unwrapChain(n.callee as AstNode)?.object as AstNode | undefined) ?? null);
  }
  if (!n || n.type !== "MemberExpression" || n.computed) return false;
  const property = n.property as AstNode | undefined;
  if (property?.type !== "Identifier") return false;
  if (String(property.name) !== "hostname" && String(property.name) !== "host") return false;
  const object = unwrapChain(n.object as AstNode);
  if (object?.type === "NewExpression") {
    const callee = object.callee as AstNode | undefined;
    return callee?.type === "Identifier" && String(callee.name) === "URL";
  }
  return false;
};

/**
 * Does the receiver hold a PARSED hostname? Either written inline, or a binding
 * initialized from one in the same scope — `const host = new URL(u).hostname`.
 */
const receiverIsParsedHost = (receiver: AstNode, scope: AstNode): boolean => {
  if (isParsedHostExpression(receiver)) return true;
  const name = unwrapChain(receiver);
  if (!name || name.type !== "Identifier") return false;
  const binding = String(name.name);
  return (
    findDescendant(scope, (n) => {
      if (n.type !== "VariableDeclarator") return false;
      const id = n.id as AstNode | undefined;
      return id?.type === "Identifier" && String(id.name) === binding && isParsedHostExpression(n.init as AstNode);
    }) !== null
  );
};

/** Is this call used as a boolean gate rather than as a computed value? */
const isBooleanGate = (node: AstNode): boolean => {
  let current: AstNode = node;
  let parent = node.parent as AstNode | undefined;
  while (parent) {
    switch (parent.type) {
      case "UnaryExpression":
        if (parent.operator !== "!") return false;
        current = parent;
        parent = parent.parent as AstNode | undefined;
        continue;
      case "LogicalExpression":
        return true;
      case "BinaryExpression": {
        // `indexOf(…) === 0` / `!== -1` is the hand-written spelling.
        const operator = String(parent.operator);
        if (operator !== "===" && operator !== "!==" && operator !== "==" && operator !== "!=") return false;
        current = parent;
        parent = parent.parent as AstNode | undefined;
        continue;
      }
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ConditionalExpression":
        return parent.test === current;
      case "ReturnStatement":
      case "ArrowFunctionExpression":
        return true;
      default:
        return false;
    }
  }
  return false;
};

/**
 * Is the enclosing branch REWRITING the value it just tested, rather than
 * admitting or refusing it? `if (url.startsWith("git@github.com:")) url = …` is
 * normalization — a dispatch on which spelling arrived, with no trust decision in
 * it and no attacker to smuggle anything past.
 *
 * This exclusion was not designed in advance. node.doctor's self-scan reported
 * its own `normalizeRepoUrl`, which rewrites an SSH remote read out of the
 * project's own package.json — a false positive, and the shape a gate check alone
 * cannot tell from an allowlist. The branch's EFFECT is what separates them.
 */
const isNormalizingBranch = (node: AstNode, receiver: AstNode, ctx: DiagnosticContext): boolean => {
  const root = unwrapChain(receiver);
  if (!root || root.type !== "Identifier") return false;
  const name = String(root.name);
  const branch = findAncestor(node, (n) => n.type === "IfStatement" || n.type === "ConditionalExpression");
  if (!branch) return false;
  // `const url = app.pollUrl; if (url.includes("a.com")) app.pollUrl = "https://b.com"`.
  const source = constInitializer(ctx.scope.resolveIdentifier(root));
  const isSource = (path: string): boolean => source !== null && findDescendant(source, (n) => n.type === "MemberExpression" && staticMemberPath(n) === path) !== null;
  return (
    findDescendant(branch, (n) => {
      if (n.type !== "AssignmentExpression") return false;
      const left = unwrapChain(n.left as AstNode);
      if (left?.type === "Identifier") return String(left.name) === name;
      const path = left?.type === "MemberExpression" ? staticMemberPath(left) : null;
      return path !== null && isSource(path);
    }) !== null
  );
};

/** The value under `url.replace(…).replace(…)`, or null when nothing is replaced. */
const rewrittenValue = (node: AstNode | null | undefined): AstNode | null => {
  let at = unwrapChain(node);
  let replaced = false;
  while (at?.type === "CallExpression" && /^(?:replace|replaceAll|trim)$/.test(getMethodName(at) ?? "")) {
    replaced ||= getMethodName(at) !== "trim";
    at = unwrapChain((unwrapChain(at.callee as AstNode)?.object as AstNode | undefined) ?? null);
  }
  return replaced ? at : null;
};

/**
 * `if (url.includes("github.com")) return url.replace(…); return url;` changes the spelling
 * of one host and passes every other value on, so a match admits nothing.
 */
const returnsRewritten = (node: AstNode, receiver: AstNode): boolean => {
  const name = unwrapChain(receiver);
  const decision = decisionOf(node);
  if (name?.type !== "Identifier" || !decision?.matched) return false;
  const isName = (n: AstNode | null | undefined): boolean => n?.type === "Identifier" && n.name === name.name;
  const { owner } = decision;
  if (owner.type === "ConditionalExpression") return isName(rewrittenValue(owner.consequent)) && isName(owner.alternate);
  if (owner.type !== "IfStatement") return false;
  const statement = onlyStatement(owner.consequent);
  if (statement?.type !== "ReturnStatement" || !isName(rewrittenValue(statement.argument))) return false;
  const siblings = (owner.parent?.body as AstNode[] | undefined) ?? [];
  const next = owner.alternate ? onlyStatement(owner.alternate) : Array.isArray(siblings) ? siblings[siblings.indexOf(owner) + 1] : null;
  return next?.type === "ReturnStatement" && isName(next.argument);
};

/** The one statement a branch runs, unwrapped from its braces. */
const onlyStatement = (branch: AstNode | null | undefined): AstNode | null => {
  if (branch?.type !== "BlockStatement") return branch ?? null;
  return branch.body.length === 1 ? branch.body[0] : null;
};

const isText = (node: AstNode | null | undefined): boolean => getStaticStringValue(node) !== null;

/** What the test decides, climbing out of `!`, `&&`, `||` and comparisons with their polarity. */
const decisionOf = (node: AstNode): { owner: AstNode; child: AstNode; matched: boolean } | null => {
  let child = node;
  let matched = true;
  for (let parent = node.parent as AstNode | undefined; parent; child = parent, parent = parent.parent as AstNode | undefined) {
    if (parent.type === "UnaryExpression") matched = !matched;
    else if (parent.type === "BinaryExpression") {
      const other = parent.left === child ? parent.right : parent.left;
      // Compared with -1 or `false`: equality means there was no match.
      const absent = other?.type === "UnaryExpression" || (other?.type === "Literal" && other.value === false);
      if (absent === !String(parent.operator).startsWith("!")) matched = !matched;
    } else if (parent.type !== "LogicalExpression" || (parent.left === child && isText(parent.right))) return { owner: parent, child, matched };
  }
  return null;
};

/** Does a match only pick a NAME for what arrived: `return "github"`, `x && "address"`? */
const onlyLabels = (node: AstNode): boolean => {
  const decision = decisionOf(node);
  if (!decision?.matched) return false;
  const { owner, child } = decision;
  if (owner.type === "LogicalExpression") return owner.operator === "&&" && owner.left === child;
  if (owner.type === "ConditionalExpression") return isText(owner.consequent) && isText(owner.alternate);
  if (owner.type !== "IfStatement") return false;
  const statement = onlyStatement(owner.consequent);
  if (statement?.type === "ReturnStatement") return isText(statement.argument);
  const assignment = statement?.type === "ExpressionStatement" ? statement.expression : null;
  return assignment?.type === "AssignmentExpression" && isText(assignment.right);
};

/** Does a match end in a `throw`, so that matching admits nothing? */
const refusesMatch = (node: AstNode): boolean => {
  const decision = decisionOf(node);
  if (!decision?.matched || decision.owner.type !== "IfStatement") return false;
  const consequent = decision.owner.consequent as AstNode;
  const last = consequent.type === "BlockStatement" ? consequent.body.at(-1) : consequent;
  return last?.type === "ThrowStatement";
};

/** `WEBAPP_URL`, `new URL(WEBAPP_URL).hostname`, `process.env.APP_URL`: set by whoever deploys. */
const isOwnSetting = (receiver: AstNode, ctx: DiagnosticContext): boolean => {
  const n = unwrapChain(receiver);
  if (n?.type === "Identifier") {
    if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(n.name)) return false;
    const binding = ctx.scope.resolveIdentifier(n);
    return !binding || binding.scopeKind === "module";
  }
  if (n?.type === "NewExpression") return n.callee?.name === "URL" && n.arguments.length === 1 && isOwnSetting(n.arguments[0], ctx);
  if (n?.type === "CallExpression") return HOST_NORMALIZERS.has(getMethodName(n) ?? "") && isOwnSetting(n.callee.object, ctx);
  if (n?.type !== "MemberExpression") return false;
  return staticMemberPath(n)?.startsWith("process.env.") === true || isOwnSetting(n.object, ctx);
};

/** `indexOf` only counts when compared with 0 or -1; the others always count. */
const indexOfIsGate = (node: AstNode): boolean => {
  const parent = node.parent as AstNode | undefined;
  if (parent?.type !== "BinaryExpression") return false;
  const other = (parent.left === node ? parent.right : parent.left) as AstNode | undefined;
  if (other?.type === "Literal" && other.value === 0) return true;
  return (
    other?.type === "UnaryExpression" &&
    other.operator === "-" &&
    (other.argument as AstNode | undefined)?.type === "Literal" &&
    ((other.argument as AstNode).value as unknown) === 1
  );
};

export const noSubstringHostCheck = defineDiagnostic({
  id: "no-substring-host-check",
  title: "Host allowlist written as a substring test, which the parsed URL disagrees with",
  severity: "error",
  category: "Security",
  confidence: "high",
  tags: ["injection", "ssrf", "redirect", "owasp:a01"],
  recommendation:
    'Parse it and compare the host: `const h = new URL(url).hostname; if (h !== "trusted.com" && !h.endsWith(".trusted.com")) throw …`. Measured with Node\'s own URL parser, `"https://trusted.com.evil.com/steal".startsWith("https://trusted.com")` is **true** and so is `"https://trusted.com@evil.com/steal"` — where everything before the `@` is userinfo and the real host is `evil.com`. `includes` falls to a query parameter. On a parsed hostname, a dotless `endsWith("trusted.com")` still accepts `nottrusted.com`, so the leading dot is not optional.',
  create: (ctx) => ({
    CallExpression: (node) => {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type !== "MemberExpression" || callee.computed) return;
      const property = callee.property as AstNode | undefined;
      if (property?.type !== "Identifier") return;
      const method = String(property.name);
      if (!SUBSTRING_METHODS.has(method)) return;

      const receiver = callee.object as AstNode | undefined;
      if (!receiver) return;

      // The argument must name a concrete host, written out.
      const argument = ((node.arguments as AstNode[] | undefined) ?? [])[0];
      const literal = getStaticStringValue(argument);
      if (literal === null || !namesConcreteHost(literal)) return;

      // The receiver must be the URL or host an allowlist guards.
      const name = operandName(receiver);
      const parsedHost = receiverIsParsedHost(receiver, findEnclosingFunction(node) ?? ctx.program);
      if (!parsedHost && !isUrlOperand(name)) return;
      // The documented correct check, on a host that was parsed out of sight.
      if (method === "endsWith" && literal.startsWith(".") && HOST_NAME_RE.test(name)) return;

      if (method === "indexOf" ? !indexOfIsGate(node) : !isBooleanGate(node)) return;
      // A branch that rewrites the tested value is normalization, not admission.
      if (isNormalizingBranch(node, receiver, ctx) || returnsRewritten(node, receiver) || onlyLabels(node) || isOwnSetting(receiver, ctx)) return;
      if (refusesMatch(node) && !looksCallerControlled(receiver, ctx.taintedBindings)) return;

      if (parsedHost) {
        // Measured: on a hostname, only `===` and a DOT-PREFIXED suffix hold.
        if (method === "endsWith" && literal.startsWith(".")) return;
        if (method === "indexOf") return; // an index into a hostname is not a gate we model
        const bypass =
          method === "endsWith"
            ? `\`nottrusted.com\` ends with \`${literal}\` too`
            : `\`${literal}.evil.com\` starts with \`${literal}\` too`;
        ctx.report(
          node,
          `This gates on a **substring of a hostname**, and ${bypass} — measured, \`"nottrusted.com".endsWith("trusted.com")\` is \`true\` and \`"trusted.com.evil.com".startsWith("trusted.com")\` is \`true\`. Compare the hostname exactly (\`=== "${literal}"\`), and for subdomains use a **dot-prefixed** suffix (\`.endsWith(".${literal.replace(/^\./, "")}")\`) — the leading dot is what makes it a boundary rather than a substring.`,
        );
        return;
      }

      // An origin is scheme and host and nothing after, so only the front can be forged.
      if (method === "endsWith" && name.endsWith("origin")) {
        if (/^\.|:\/\//.test(literal)) return;
        ctx.report(
          node,
          `\`https://evil${literal}\` ends with \`${literal}\` too, and anyone can register that name. A page there passes this check. Compare the whole origin instead (\`origin === "https://${literal}"\`), and for subdomains test for \`".${literal}"\` with the leading dot.`,
        );
        return;
      }

      ctx.report(
        node,
        `This gates on a **substring of the URL text**, while \`fetch\` and every redirect act on its PARSED host — so the two disagree and the attacker picks the gap. Measured with Node's own URL parser: \`"https://trusted.com.evil.com/steal".startsWith("https://trusted.com")\` is **true**, and so is \`"https://trusted.com@evil.com/steal"\`, where everything before the \`@\` is USERINFO and the real hostname is \`evil.com\`. \`includes\` falls to a query parameter (\`https://evil.com/?next=https://trusted.com\`), and \`endsWith\` on a full URL is answered by the query string. Parse it instead: \`const h = new URL(url).hostname; if (h !== "…" && !h.endsWith(".…")) throw\`. Note that \`no-ssrf-unvalidated-url\` and \`no-open-redirect\` count this call as validation and stay quiet — this finding is what makes that silence honest.`,
      );
    },
  }),
});

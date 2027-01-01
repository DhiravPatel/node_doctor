/**
 * Reading SQL text out of code: what a template or concatenation says, which of its
 * pieces could carry data, and whether one of them is the caller's own text.
 *
 * Shared by the file rule (`no-sql-template-interpolation`, which documents the
 * precision model) and the project rule that follows a value into a helper.
 */

import type { AstNode } from "./types.ts";
import type { Binding } from "./scope.ts";
import { getCalleeName, getMethodName, getPropertyValue, getReceiverName, isFunctionLike, hasInterpolation, looksCallerControlled, REQUEST_ROOTS, unwrapChain } from "./ast.ts";
import { doublesQuotes, enclosingFunction, escapesBackslashes, functionInFile, isSameValue, isSettledHere, isValidator, isWholeRequest, passedValues, replacementsIn, requestText, sourceOf, unwrap, variableOf, type PassedValue, type RequestDataContext, type WeakEscape } from "./request-data.ts";
import { calleeSource } from "./import-source.ts";
import { constInitializer } from "./scope.ts";
import { childNodes, collectDescendants, walk } from "./walk.ts";

// Always-SQL Prisma raw sinks — no keyword heuristic needed.
export const RAW_SINKS = new Set(["$queryRawUnsafe", "$executeRawUnsafe"]);
// Ambiguous method names — require a SQL keyword to avoid flagging non-SQL calls.
export const AMBIGUOUS_SINKS = new Set(["query", "execute", "raw", "unsafe"]);
export const SQL_KEYWORD_RE = /\b(select|insert\s+into|update|delete\s+from|from|where|join|values|drop|alter|truncate)\b/i;

/** Concatenate the static text of a template/concat so we can keyword-test it. */
export const staticText = (node: AstNode): string => {
  if (node.type === "TemplateLiteral") {
    return (node.quasis as AstNode[]).map((q) => q.value?.cooked ?? q.value?.raw ?? "").join(" ");
  }
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return `${staticText(node.left)} ${staticText(node.right)}`;
  }
  return "";
};

/** The interpolated (non-literal) pieces of a template or `+` concatenation. */
export const interpolatedParts = (node: AstNode): AstNode[] => {
  if (node.type === "TemplateLiteral") return (node.expressions as AstNode[]) ?? [];
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return [...interpolatedParts(node.left), ...interpolatedParts(node.right)];
  }
  if (node.type === "Literal") return [];
  return [node];
};

/** `"?"`, `"$1"`, `":name"`, `"@p"`, or `` `$${i + 1}` `` — a bind placeholder, not data. */
const isPlaceholderText = (n: AstNode | null | undefined): boolean => {
  if (!n) return false;
  if (n.type === "Literal" && typeof n.value === "string") return /^\s*(?:\?|\$\d+|:\w+|@\w+)\s*$/.test(n.value);
  if (n.type === "TemplateLiteral") {
    const text = ((n.quasis as AstNode[]) ?? []).map((q) => q.value?.cooked ?? "").join("");
    const exprs = (n.expressions as AstNode[]) ?? [];
    return exprs.length > 0 && /^\s*[$@:]?\s*$/.test(text);
  }
  return false;
};

/** A callback whose body is a placeholder: `() => "?"`, `(_, i) => \`$${i + 1}\``. */
const returnsPlaceholder = (fn: AstNode | null | undefined): boolean => {
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return false;
  const body = fn.body as AstNode;
  if (body?.type !== "BlockStatement") return isPlaceholderText(body);
  const stmts = (body.body as AstNode[]) ?? [];
  return stmts.length === 1 && stmts[0]!.type === "ReturnStatement" && isPlaceholderText(stmts[0]!.argument);
};

const calleeObject = (call: AstNode): AstNode | null => {
  const c = call.callee as AstNode | undefined;
  return c?.type === "MemberExpression" ? (c.object as AstNode) : null;
};

/** `xs.map(() => "?").join(",")`, `Array(n).fill("?").join(",")`, `"?, ".repeat(n)`. */
const isPlaceholderList = (n: AstNode): boolean => {
  if (n.type !== "CallExpression") return false;
  const method = getMethodName(n);
  if (method === "repeat") return isPlaceholderText(calleeObject(n)) || /^[\s?,]+$/.test(String(calleeObject(n)?.value ?? "x"));
  if (method !== "join") return false;
  const inner = calleeObject(n);
  if (inner?.type !== "CallExpression") return false;
  const innerMethod = getMethodName(inner);
  const arg = ((inner.arguments as AstNode[]) ?? [])[0];
  if (innerMethod === "map") return returnsPlaceholder(arg);
  if (innerMethod === "fill") return isPlaceholderText(arg);
  return false;
};

/** Names of escaping/quoting functions across mysql, pg, pg-format, knex and hand-rolled helpers. */
const ESCAPE_CALL_RE = /^(?:escape(?:Id|Identifier|Literal|String|Value)?|quote(?:Ident|Identifier|Literal|Name|Table|Column)?|quote_ident|quote_literal|sqlIdent|ident|escapeSql(?:Identifier|Literal|String|Value)?)$/i;

/** `escape` in `driver.escape`, handed over without calling it. */
const nameOfReference = (n: AstNode | null | undefined): string => String((n?.type === "MemberExpression" && !n.computed ? n.property?.name : n?.type === "Identifier" ? n.name : null) ?? "");

const isEscapeCall = (n: AstNode): boolean => {
  if (n.type !== "CallExpression") return false;
  const method = getMethodName(n);
  if (method && ESCAPE_CALL_RE.test(method)) return true;
  return doublesQuotes(n);
};

/** `+` is absent: it concatenates strings. */
const ARITHMETIC = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);
const NUMERIC_CALLS = new Set(["Number", "parseInt", "parseFloat"]);

const isNumeric = (n: AstNode): boolean => {
  if (n.type === "Literal" && typeof n.value === "number") return true;
  if (n.type === "UpdateExpression" || (n.type === "BinaryExpression" && ARITHMETIC.has(n.operator))) return true;
  if (n.type === "UnaryExpression" && (n.operator === "+" || n.operator === "-")) return true;
  if (n.type === "MemberExpression" && !n.computed && n.property?.name === "length") return true;
  if (n.type === "CallExpression") {
    const c = n.callee as AstNode;
    if (c?.type === "Identifier" && NUMERIC_CALLS.has(c.name)) return true;
    if (c?.type === "MemberExpression" && c.object?.type === "Identifier") {
      return c.object.name === "Math" || (c.object.name === "Number" && NUMERIC_CALLS.has(getMethodName(n) ?? ""));
    }
  }
  return false;
};

/** Every value a binding ever holds: its initializers, assignments, and pushed elements. */
const bindingWrites = new WeakMap<AstNode, Map<Binding, AstNode[]>>();
const ARRAY_ADDERS = new Set(["push", "unshift", "splice"]);

export const writesTo = (binding: Binding, ctx: Pick<RequestDataContext, "program" | "scope">): AstNode[] => {
  let index = bindingWrites.get(ctx.program);
  if (!index) {
    index = new Map();
    const add = (id: AstNode, value: AstNode | null | undefined): void => {
      const target = variableOf(id, ctx);
      if (target && value) index!.set(target, [...(index!.get(target) ?? []), value]);
    };
    walk(ctx.program, {
      enter: (n) => {
        // A destructured or loop-bound name takes a value this cannot follow. The
        // pattern (or loop) itself is recorded as the write, which is never inert.
        const opaque = (pattern: AstNode, marker: AstNode): void => {
          for (const id of collectDescendants(pattern, (x) => x.type === "Identifier", undefined, true)) add(id, marker);
        };
        if (n.type === "VariableDeclarator") {
          // `for (const { id } of rows)`: the loop is the write, recorded below.
          if (/^For(?:Of|In)/.test(String(n.parent?.parent?.type)) && n.parent!.parent!.left === n.parent) return;
          if (n.id?.type === "Identifier") add(n.id, n.init);
          else if (n.id?.type === "ObjectPattern") {
            // `{ where }` records the property itself, which names the part taken.
            for (const p of n.id.properties as AstNode[]) opaque((p.value ?? p.argument) as AstNode, p);
          } else opaque(n.id, n.id);
        } else if (n.type === "ForOfStatement" || n.type === "ForInStatement") {
          opaque(n.left.type === "VariableDeclaration" ? n.left.declarations[0].id : n.left, n);
        } else if (n.type === "AssignmentExpression" && /Pattern$/.test(n.left.type)) {
          opaque(n.left, n.left);
        } else if (n.type === "AssignmentExpression") {
          // `parts[i] = x` writes into `parts` just as `parts = x` replaces it.
          let target = n.left as AstNode;
          while (target?.type === "MemberExpression") target = target.object as AstNode;
          if (target?.type === "Identifier") add(target, n.right);
        } else if (n.type === "CallExpression" && ARRAY_ADDERS.has(getMethodName(n) ?? "")) {
          const target = calleeObject(n);
          if (target?.type === "Identifier") for (const arg of n.arguments as AstNode[]) add(target, arg);
        }
      },
    });
    bindingWrites.set(ctx.program, index);
  }
  return index.get(binding) ?? [];
};

/** The function a call runs: one declared in this file, or any the project graph can follow. */
const functionBehind = (call: AstNode, ctx: RequestDataContext): { fn: AstNode; ctx: RequestDataContext; topLevel: boolean } | null => {
  const binding = call.callee?.type === "Identifier" ? ctx.scope.resolveIdentifier(call.callee) : null;
  const fn = binding?.scopeKind === "module" && binding.kind !== "let" ? binding.initNode : null;
  const found = fn && isFunctionLike(fn) ? { fn, ctx } : (ctx.resolveCall?.(call, ctx) ?? null);
  // Only a top-level function depends on nothing but its arguments; a closure reads the variables around it.
  return found && { fn: found.fn, topLevel: found.fn === fn, ctx: { ...found.ctx, args: passedValues(found.fn, found.ctx, call, ctx) } };
};

/**
 * What a function returns, or null when that is not plain to see. With `key`, the
 * value of that property of the returned object: `const { where, params } =
 * buildWhere(filters)` takes only `where`.
 */
const returnedValues = (raw: AstNode | null | undefined, key: string | null, ctx: RequestDataContext): { values: AstNode[]; ctx: RequestDataContext; topLevel: boolean } | null => {
  // `const check = await validate(req); const { id } = check;`
  const made = raw?.type === "Identifier" && key !== null ? constInitializer(ctx.scope.resolveIdentifier(raw)) : raw;
  const awaited = made?.type === "AwaitExpression";
  const call = awaited ? (made!.argument as AstNode) : made;
  if (call?.type !== "CallExpression") return null;
  const found = functionBehind(call, ctx);
  if (!found || !found.fn.body || (found.fn.async && !awaited) || found.fn.generator) return null;
  const { fn } = found;
  const returned: (AstNode | null)[] =
    fn.body.type === "BlockStatement"
      ? collectDescendants(fn.body, (n) => n.type === "ReturnStatement", isFunctionLike).map((r) => r.argument)
      : [fn.body];
  const values = returned.flatMap((r) => {
    const value = r?.type === "ParenthesizedExpression" ? (r.expression as AstNode) : r;
    // A spread could override the property, so it hides what is returned.
    if (key === null || value?.type !== "ObjectExpression") return [key === null ? value : null];
    if (value.properties.some((p: AstNode) => p.type !== "Property" || p.computed)) return [null];
    // `return { ok: false, error }` gives `undefined` for the others.
    return getPropertyValue(value, key) ?? [];
  });
  return values.length > 0 && values.every((v): v is AstNode => !!v) ? { values, ctx: found.ctx, topLevel: found.topLevel } : null;
};

/** Every mention of a variable other than its declaration. A local one is only visible in its own function. */
const usesOf = (binding: Binding, ctx: RequestDataContext): AstNode[] => {
  const isLocal = binding.kind === "const" || binding.kind === "let" || binding.kind === "var";
  const within = (isLocal && enclosingFunction(binding.declNode)) || ctx.program;
  return collectDescendants(within, (n) => n.type === "Identifier" && n.name === binding.name && n !== binding.declNode && ctx.scope.resolveIdentifier(n) === binding);
};

const READ_ONLY_CALL_RE = /^(?:console\.\w+|JSON\.stringify|Array\.isArray|String|Boolean)$/;
const handedOver = new WeakMap<Binding, AstNode[]>();

/** Calls given this array itself. Each may push into it: `addFilters(conditions, req.query)`. */
const callsGiven = (binding: Binding, ctx: RequestDataContext): AstNode[] => {
  let calls = handedOver.get(binding);
  if (!calls) {
    calls = usesOf(binding, ctx)
      .filter((n) => n.parent?.type === "CallExpression" && n.parent.callee !== n && !READ_ONLY_CALL_RE.test(getCalleeName(n.parent) ?? ""))
      .map((n) => n.parent as AstNode);
    handedOver.set(binding, calls);
  }
  return calls;
};

/** Every place a module-level or local function's name is used, or null once it is used as a value. */
const fileCalls = new WeakMap<AstNode, Map<Binding, AstNode[] | null>>();

const callsTo = (binding: Binding, ctx: RequestDataContext): AstNode[] | null => {
  let index = fileCalls.get(ctx.program);
  if (!index) fileCalls.set(ctx.program, (index = new Map()));
  let calls = index.get(binding);
  if (calls === undefined) {
    calls = [];
    for (const use of usesOf(binding, ctx)) {
      const parent = use.parent as AstNode;
      if (parent.id === use) continue; // where it is declared
      // `obj.name` and `{ name: … }` only share the spelling.
      if (!parent.computed && ((parent.type === "MemberExpression" && parent.property === use) || (parent.type === "Property" && parent.key === use && parent.value !== use))) continue;
      if (parent.type === "CallExpression" && parent.callee === use) calls.push(parent);
      else {
        calls = null; // exported, stored or handed over: callers we cannot see
        break;
      }
    }
    index.set(binding, calls);
  }
  return calls;
};

/**
 * What a private function's parameter is given, by every one of its callers. Null when
 * the function is exported or passed around, or when a caller's arguments are unclear.
 */
export const givenByCallers = (param: Binding, ctx: RequestDataContext): PassedValue[] | null => {
  const holder = param.declNode.parent as AstNode;
  const isDefault = holder.type === "AssignmentPattern" && holder.left === param.declNode;
  const slot = isDefault ? holder : param.declNode;
  const fn = slot.parent as AstNode;
  const at = isFunctionLike(fn) ? (fn.params as AstNode[]).indexOf(slot) : -1;
  if (at === -1) return null;
  const declarator = fn.parent as AstNode;
  const id = fn.type === "FunctionDeclaration" ? fn.id : declarator?.type === "VariableDeclarator" && declarator.id?.type === "Identifier" ? declarator.id : null;
  const statement = (fn.type === "FunctionDeclaration" ? fn : declarator?.parent) as AstNode | undefined;
  const name = id ? ctx.scope.resolveIdentifier(id) : null;
  if (!name || name.kind === "let" || name.kind === "var" || /^Export/.test(String(statement?.parent?.type))) return null;
  const calls = callsTo(name, ctx);
  if (!calls || calls.length === 0) return null;
  const given: PassedValue[] = isDefault ? [{ node: holder.right as AstNode, ctx }] : [];
  for (const call of calls) {
    const args = call.arguments as AstNode[];
    if (args.some((a) => a.type === "SpreadElement")) return null;
    // Left out: `undefined`, or the default counted above.
    if (args[at]) given.push({ node: args[at]!, ctx: { ...ctx, args: undefined } });
  }
  return given.length > 0 ? given : null;
};

/** `SalesforceObject.CONTACT`: an enum member or constant, by the convention for both. */
const isConstantMember = (n: AstNode): boolean =>
  n.type === "MemberExpression" &&
  !n.computed &&
  n.object?.type === "Identifier" &&
  /^[A-Z]/.test(n.object.name) &&
  /^[A-Z][A-Z0-9_]*$/.test(String(n.property?.name ?? ""));

/** Letters, digits and the separators of a date. No space: `1 OR 1` is made of words. */
const SAFE_PATTERN_RE = /^(?:\\[dwb]|\[(?:\\[dw]|\w-\w|\w)+\]|\{\d+(?:,\d*)?\}|\(\?:|[\w^$()|?*+]|[:,-](?![*+?{]))*$/;

/** `m[1]` after `const m = /^(\d{4})-(\d{2})$/.exec(day)`: nothing but what the pattern lets through, and it names harmless characters only. */
const isPlainMatch = (n: AstNode, ctx: RequestDataContext): boolean => {
  const held = unwrap(n.object)?.type === "Identifier" ? unwrap(constInitializer(ctx.scope.resolveIdentifier(unwrap(n.object)!))) : null;
  if (!n.computed || typeof n.property?.value !== "number" || held?.type !== "CallExpression") return false;
  const method = getMethodName(held);
  const pattern = method === "exec" ? calleeObject(held) : method === "match" ? held.arguments[0] : null;
  return typeof pattern?.regex?.pattern === "string" && SAFE_PATTERN_RE.test(pattern.regex.pattern);
};

/** `MONTHS[i]`, where `MONTHS` is a list or a map written out here. */
const elementsOf = (n: AstNode, ctx: RequestDataContext): AstNode[] | null => {
  const binding = n.computed && n.object?.type === "Identifier" ? ctx.scope.resolveIdentifier(n.object) : null;
  const held = unwrap(constInitializer(binding));
  if (!held || writesTo(binding!, ctx).length !== 1 || callsGiven(binding!, ctx).length > 0) return null;
  if (held.type === "ArrayExpression") return held.elements.every(Boolean) ? held.elements : null;
  return held.type === "ObjectExpression" && held.properties.every((p: AstNode) => p.type === "Property") ? held.properties.map((p: AstNode) => p.value) : null;
};

/** Of harmless text these make harmless text. */
const RESHAPES = new Set(["slice", "substring", "substr", "trim", "toString", "toUpperCase", "toLowerCase", "padStart", "padEnd"]);

/**
 * Is this interpolated piece incapable of carrying data into the SQL grammar?
 *
 * Structural: a value is inert when everything it is assembled FROM is. That
 * covers the ordinary query builder — a `conditions` array of literal clauses
 * joined with `AND`, a column list, a ternary between two fragments — with every
 * write to the variable checked, so one `conditions.push(req.query.x)` disproves it.
 */
export const isInert = (n: AstNode | null | undefined, ctx: RequestDataContext, hops: number): boolean =>
  inert(n, ctx, hops, { open: new Map(), left: MAX_STEPS });

interface Search {
  /**
   * Variables being judged further up. `where = where + " AND x = ?"` adds only the
   * new piece: the question about `where` itself is the one already being asked.
   */
  open: Map<Binding, Set<unknown>>;
  /** Steps before giving up, whatever the shape of the code. */
  left: number;
}

const MAX_STEPS = 4000;

/** The `i` of `names.map((name, i) => …)`: a number. */
const isMapIndex = (binding: Binding | null): boolean => {
  const fn = binding?.kind === "param" ? binding.declNode.parent : null;
  return !!fn && isFunctionLike(fn) && fn.params[1] === binding!.declNode && fn.parent?.type === "CallExpression" && fn.parent.arguments[0] === fn && getMethodName(fn.parent) === "map";
};

const inert = (n: AstNode | null | undefined, ctx: RequestDataContext, hops: number, search: Search): boolean => {
  if (!n || search.left-- <= 0) return false;
  const all = (nodes: (AstNode | null)[]): boolean => nodes.every((x) => inert(x, ctx, hops, search));
  const passed = (values: readonly PassedValue[]): boolean => values.every((v) => inert(v.node, v.ctx, hops - 1, search));
  switch (n.type) {
    case "Literal":
      return true;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return inert(n.expression, ctx, hops, search);
    case "SpreadElement":
      return inert(n.argument, ctx, hops, search);
    case "TemplateLiteral":
      return all(n.expressions);
    case "ArrayExpression":
      return all(n.elements);
    case "ConditionalExpression":
      return all([n.consequent, n.alternate]);
    case "LogicalExpression":
      return all([n.left, n.right]);
    case "BinaryExpression":
      return n.operator === "+" ? all([n.left, n.right]) : isNumeric(n);
    case "MemberExpression":
      if (isNumeric(n) || isConstantMember(n) || isPlainMatch(n, ctx) || isSettledHere(n, ctx, writesTo)) return true;
      return hops > 0 && !!elementsOf(n, ctx)?.every((e) => inert(e, ctx, hops - 1, search));
    case "Identifier": {
      if (isSettledHere(n, ctx, writesTo)) return true;
      const binding = hops > 0 ? ctx.scope.resolveIdentifier(n) : null;
      if (isImportedConstant(n, binding) || isMapIndex(binding)) return true;
      if (!binding || !["const", "let", "var", "param"].includes(binding.kind)) return false;
      const frame = ctx.args ?? ctx.program;
      const open = search.open.get(binding) ?? new Set();
      if (open.has(frame)) return true;
      search.open.set(binding, open.add(frame));
      const writes = writesTo(binding, ctx);
      const given = binding.kind === "param" ? (ctx.args?.get(binding) ?? (ctx.args ? null : givenByCallers(binding, ctx))) : [];
      const answer = given !== null && given !== undefined && writes.length + given.length > 0 && passed(given) && writes.every((w) => inert(w, ctx, hops - 1, search)) && (!writes.some((w) => w.type === "ArrayExpression") || filledSafely(binding, ctx, hops, search));
      open.delete(frame);
      return answer;
    }
    case "AwaitExpression": {
      const found = hops > 0 ? returnedValues(n, null, ctx) : null;
      return found !== null && found.values.every((v) => inert(v, found.ctx, hops - 1, search));
    }
    case "ForOfStatement":
      // The marker of a loop variable: it holds an element of the list.
      return n.left?.type === "VariableDeclaration" && n.left.declarations[0].id?.type === "Identifier" && inert(n.right, ctx, hops - 1, search);
    case "Property": {
      // A destructured name: `const { where } = buildWhere(filters)`.
      const declarator = n.parent?.parent as AstNode | undefined;
      if (n.computed || n.value?.type !== "Identifier" || declarator?.type !== "VariableDeclarator") return false;
      const found = hops > 0 ? returnedValues(declarator.init, String(n.key.name ?? n.key.value), ctx) : null;
      return found !== null && found.values.every((v) => inert(v, found.ctx, hops - 1, search));
    }
    case "CallExpression": {
      // For ClickHouse, doubling the quotes only helps once the backslashes are dealt with.
      if (ctx.backslashEscapes && doublesQuotes(n) && !escapesBackslashes(n)) return inert(calleeObject(n), ctx, hops, search);
      if (isPlaceholderList(n) || (!ctx.isNotSql && isEscapeCall(n)) || isNumeric(n)) return true;
      if (n.callee?.type === "Identifier" && n.callee.name === "String" && n.arguments.length === 1) return inert(n.arguments[0], ctx, hops, search);
      if (RESHAPES.has(getMethodName(n) ?? "") && calleeObject(n)) return inert(calleeObject(n), ctx, hops, search) && all(n.arguments);
      if (getMethodName(n) === "join" && calleeObject(n)) return inert(calleeObject(n), ctx, hops, search) && all(n.arguments);
      // `names.map(driver.escape)`
      if (!ctx.isNotSql && getMethodName(n) === "map" && ESCAPE_CALL_RE.test(nameOfReference(n.arguments[0]))) return true;
      // `cols.map((c) => `${quoteIdent(c.name)} ${quote(c.type)}`)`: the callback decides.
      if (getMethodName(n) === "map" && isFunctionLike(n.arguments[0]) && !n.arguments[0].async) {
        const body = n.arguments[0].body as AstNode;
        if (body.type !== "BlockStatement") return inert(body, ctx, hops, search);
        const results = collectDescendants(body, (x) => x.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null);
        return results.length > 0 && all(results);
      }
      // `dtSelect(DATE_COLUMNS)`: a module-level function of constants is a constant.
      const found = hops > 0 ? returnedValues(n, null, ctx) : null;
      if (!found) return false;
      return (found.topLevel && n.arguments.length > 0 && all(n.arguments)) || found.values.every((v) => inert(v, found.ctx, hops - 1, search));
    }
    default:
      return isNumeric(n);
  }
};

/** Does every function handed this array put only fixed text into it? */
const filledSafely = (array: Binding, ctx: RequestDataContext, hops: number, search: Search): boolean =>
  callsGiven(array, ctx).every((call) => {
    const found = functionBehind(call, ctx);
    if (!found) return false;
    const slots = (call.arguments as AstNode[]).flatMap((a, i) => (a.type === "Identifier" && ctx.scope.resolveIdentifier(a) === array ? [(found.fn.params as AstNode[])[i]] : []));
    // The array is already being judged, so this asks only what the function adds.
    return slots.every((p) => p?.type === "Identifier" && inert(p, found.ctx, hops - 1, search));
  });

/** `const { EXCEL_COUNT } = require("./limits")`, or the `import` form: a constant by name. */
const isImportedConstant = (id: AstNode, binding: Binding | null): boolean => {
  if (binding?.scopeKind !== "module" || !/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(String(id.name))) return false;
  if (binding.kind === "import") return true;
  const init = binding.initNode;
  return binding.kind === "const" && init?.type === "CallExpression" && init.callee?.name === "require";
};

/**
 * Does this fragment arrive together with its bind values? Both names must come out
 * of one destructured call, and the other one must reach this query's arguments.
 */
export const travelsWithItsParams = (part: AstNode, bound: AstNode[], ctx: RequestDataContext): boolean => {
  if (part.type !== "Identifier") return false;
  const declarator = ctx.scope.resolveIdentifier(part)?.declNode.parent?.parent?.parent as AstNode | undefined;
  const init = declarator?.type === "VariableDeclarator" && declarator.id?.type === "ObjectPattern" ? declarator.init : null;
  const call = init?.type === "AwaitExpression" ? init.argument : init;
  if (call?.type !== "CallExpression" || !isDefinedElsewhere(call, ctx)) return false;
  const siblings = new Set(
    (declarator!.id.properties as AstNode[]).map((p) => p.value).filter((v) => v?.type === "Identifier" && v.name !== part.name).map((v) => ctx.scope.resolveIdentifier(v)),
  );
  const isSibling = (n: AstNode): boolean => n.type === "Identifier" && siblings.has(ctx.scope.resolveIdentifier(n));
  return bound.some((arg) => isSibling(arg) || collectDescendants(arg, isSibling).length > 0);
};

/** Is the called function imported, so that its body is out of sight? */
const isDefinedElsewhere = (call: AstNode, ctx: RequestDataContext): boolean => {
  if (call.callee?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(call.callee);
  if (binding?.kind === "import") return true;
  return binding?.initNode?.type === "CallExpression" && binding.initNode.callee?.name === "require";
};

/** Enough for clause → clauses array → spread sub-array → column constant. */
export const MAX_HOPS = 5;
/** Further, once other files can be read: a builder that calls a shared builder. */
export const PROJECT_HOPS = 12;

/** Calls that run SQL: sqlite's `all/get/run/each/prepare`, and any wrapper named for a query. */
const RUNS_SQL_RE = /^(?:all|get|run|each|prepare|exec|execute|unsafe|raw|\w*(?:query|sql)|(?:exec|execute|run|raw|query|get)\w*)$/i;
const ONLY_TEXT_RE = /^(?:log|print|debug|trace|format|build|parse|explain|highlight|escape|normali[sz]e|validate|prepareRange)/i;
/** ClickHouse changes rows with `ALTER TABLE t UPDATE …` and `ALTER TABLE t DELETE WHERE …`. */
const STATEMENT_RE = /^\s*(?:select\s[\s\S]*\bfrom\b|insert\s+(?:or\s+\w+\s+)?into\s|replace\s+into\s|update\s+\S+[\s\S]*\bset\b|delete\s+from\s|with\s+(?:\w+\s+as\s*\(|[\s\S]*\bselect\s[\s\S]*\bfrom\b)|alter\s+table\s[\s\S]*\b(?:update|delete)\s)/i;
/** The clauses that stand after a whole `SELECT`. */
const GOES_ON_AS_SQL_RE = /^\s*(?:limit\b|offset\b|(?:order|group)\s+by\s|union\s+(?:all\s+)?select\b)/i;
const SQL_OPTION_KEYS = ["query", "sql", "text", "rawQuery"];
/** Query-builder methods whose text goes into the statement as it is. The plain ones (`where`, `orderBy`) quote a name. */
const RAW_FRAGMENTS = new Set(["whereRaw", "orWhereRaw", "andWhereRaw", "havingRaw", "orHavingRaw", "orderByRaw", "groupByRaw", "joinRaw", "fromRaw", "selectRaw"]);
/** TypeORM's builder takes these as text. */
const TYPEORM_FRAGMENTS = new Set(["where", "andWhere", "orWhere", "having", "andHaving", "orHaving", "orderBy", "addOrderBy"]);

/** The nearest list of statements around a node. */
const blockOf = (n: AstNode): AstNode | null => {
  let at = n.parent as AstNode | null | undefined;
  while (at && at.type !== "BlockStatement" && at.type !== "Program" && at.type !== "SwitchCase") at = at.parent as AstNode | null | undefined;
  return at ?? null;
};

const isInside = (n: AstNode, ancestor: AstNode | null): boolean => {
  for (let at: AstNode | null | undefined = n; at; at = at.parent as AstNode | null | undefined) if (at === ancestor) return true;
  return false;
};

const CUTS = new Set(["slice", "substr", "substring", "trim", "trimEnd"]);

/** `sql.slice(0, -1)`, `sql.replace(/,\s*$/, "")`: the text of `name` without its last comma. */
const isCutFrom = (value: AstNode, name: string): boolean => {
  if (value.type !== "CallExpression" || calleeObject(value)?.name !== name) return false;
  const method = getMethodName(value) ?? "";
  // Any other `replace` may be cleaning the text.
  return CUTS.has(method) || (method === "replace" && /^(?:,|;|\\s[*+]?)+\$$/.test(String(value.arguments[0]?.regex?.pattern)));
};

/**
 * The values that make up a string variable when `use` runs: `let sql = "…"` plus each
 * `sql += …`. A plain `sql = …` that always runs before `use` discards what came
 * before it, so one reused variable does not blame an earlier query's input.
 */
export const textPieces = (raw: AstNode, use: AstNode, ctx: RequestDataContext): AstNode[] => {
  if (raw.type !== "Identifier") return [raw];
  const binding = variableOf(raw, ctx);
  if (!binding || !["const", "let", "var"].includes(binding.kind)) return [];
  let pieces: AstNode[] = [];
  for (const value of writesTo(binding, ctx).filter((w) => w.start < use.start).sort((a, b) => a.start - b.start)) {
    if (isCutFrom(value, raw.name)) continue;
    const write = value.parent as AstNode | undefined;
    const replaces = write?.type === "VariableDeclarator" || (write?.type === "AssignmentExpression" && write.operator === "=");
    // `sql = sql + "…"` extends it.
    const extendsItself =
      (value.type === "BinaryExpression" && interpolatedParts(value).some((p) => (p.type === "Identifier" && p.name === raw.name) || isCutFrom(p, raw.name))) ||
      replacementsIn(value)?.template.name === raw.name;
    if (replaces && !extendsItself && isInside(use, blockOf(value))) pieces = [];
    pieces.push(value);
  }
  return pieces;
};

/**
 * The object literal an argument stands for: written there, or held in a `const` that is
 * only handed over and read. One that is written to later may no longer say what it said.
 */
export const objectArgument = (arg: AstNode | null | undefined, ctx: Pick<RequestDataContext, "program" | "scope">): AstNode | null => {
  if (arg?.type === "ObjectExpression") return arg;
  const binding = arg?.type === "Identifier" ? ctx.scope.resolveIdentifier(arg) : null;
  const held = constInitializer(binding);
  return held?.type === "ObjectExpression" && writesTo(binding!, ctx).length === 1 ? held : null;
};

/** A piece of text and where to read the names in it. */
interface Text {
  node: AstNode;
  ctx: RequestDataContext;
  /** It was put into a template, so it is a part of the text though nothing stands around it here. */
  isPutIn?: boolean;
}

/** The function behind a call, with its parameters bound to what the call passes. In another file once the project is known. */
const localCall = (call: AstNode, ctx: RequestDataContext): Text | null => {
  const own = functionInFile(call, ctx);
  const found = own ? { fn: own, ctx } : ctx.resolveCall?.(call, ctx);
  if (!found?.fn.body || found.fn.generator) return null;
  const { fn } = found;
  // It may refuse what it was given, or clean it in place.
  const checks = fn.body.type === "BlockStatement" && findValidation(fn);
  return checks ? null : { node: fn, ctx: { ...found.ctx, backslashEscapes: ctx.backslashEscapes, args: passedValues(fn, found.ctx, call, ctx) } };
};

const validating = new WeakMap<AstNode, boolean>();
const findValidation = (fn: AstNode): boolean => {
  let found = validating.get(fn);
  if (found === undefined) validating.set(fn, (found = collectDescendants(fn.body, (n) => isValidator(n)).length > 0));
  return found;
};

/** The texts an expression can stand for: both sides of a choice, and what a function of this file returns. */
const alternatives = (text: Text, key: string | null, hops = MAX_FRAGMENTS): Text[] => {
  const { node: n, ctx } = text;
  const next = (x: AstNode, from = ctx, left = hops): Text[] => alternatives({ node: x, ctx: from }, key, left);
  // Asked for a property, anything but an object literal gives none.
  const other = key === null ? [text] : [];
  switch (n.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return next(n.expression);
    case "ConditionalExpression":
      return [...next(n.consequent), ...next(n.alternate)];
    case "LogicalExpression":
      return n.operator === "&&" ? next(n.right) : [...next(n.left), ...next(n.right)];
    case "AwaitExpression":
      return next(n.argument);
    case "Identifier": {
      const init = hops > 0 ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
      return init ? next(init, ctx, hops - 1) : other;
    }
    case "ObjectExpression": {
      const value = key === null ? null : getPropertyValue(n, key);
      return value ? [{ node: value, ctx }] : [];
    }
    case "CallExpression": {
      const found = hops > 0 ? localCall(n, ctx) : null;
      if (!found) return other;
      const { body } = found.node;
      const results = body.type === "BlockStatement" ? collectDescendants(body, (x) => x.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null) : [body as AstNode];
      return results.flatMap((r) => (r ? next(r, found.ctx, hops - 1) : []));
    }
    default:
      return other;
  }
};

/** `validate(options)`, `Object.assign(options, …)`: may refuse the object, or change what it says. */
const isWorkedOn = (id: AstNode, ctx: RequestDataContext): boolean =>
  callsGiven(ctx.scope.resolveIdentifier(id)!, ctx).some((call) => isValidator(call) || getCalleeName(call) === "Object.assign");

/** The SQL a call is given: its first argument, `{ rawQuery: sql }`, or what a function of this file returns for either. */
const sqlArguments = (call: AstNode, ctx: RequestDataContext): Text[] => {
  const first = unwrap((call.arguments as AstNode[])[0]);
  if (!first) return [];
  const object = objectArgument(first, ctx);
  if (object) {
    const key = SQL_OPTION_KEYS.find((k) => getPropertyValue(object, k));
    return key && !(first.type === "Identifier" && isWorkedOn(first, ctx)) ? [{ node: getPropertyValue(object, key)!, ctx }] : [];
  }
  const built = first.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(first)) : first;
  if (built?.type !== "CallExpression") return [{ node: first, ctx }];
  for (const key of SQL_OPTION_KEYS) {
    const found = alternatives({ node: built, ctx }, key);
    if (found.length > 0) return found;
  }
  return alternatives({ node: built, ctx }, null);
};

/** The caller's text inside a call's SQL, and where to read it. */
export interface InjectedPart extends Text {
  /** Its quotes were doubled, and why that does not help here. */
  weak?: WeakEscape;
}

const CLICKHOUSE_RE = /click_?house/i;
const forClickHouse = new WeakMap<RequestDataContext, RequestDataContext>();

/** `getClickhouseData(…)`, `clickhouse.query(…)`, or a client made by its library. */
export const runsOnClickHouse = (call: AstNode, ctx: RequestDataContext): boolean => {
  if (CLICKHOUSE_RE.test(getCalleeName(call) ?? getMethodName(call) ?? "")) return true;
  const on = unwrap(calleeObject(call));
  const made = on?.type === "Identifier" ? unwrap(constInitializer(ctx.scope.resolveIdentifier(on))) : null;
  return made?.type === "CallExpression" && CLICKHOUSE_RE.test(calleeSource(made, ctx) ?? "");
};

/** The context to read this call's SQL in: another one when it runs on ClickHouse. */
export const inDialectOf = (call: AstNode, ctx: RequestDataContext): RequestDataContext => {
  if (ctx.backslashEscapes || !runsOnClickHouse(call, ctx)) return ctx;
  let own = forClickHouse.get(ctx);
  if (!own) forClickHouse.set(ctx, (own = { ...ctx, backslashEscapes: true }));
  return own;
};

/** The caller's own text, joined into a statement that this call runs. Parts in `seen` were reported already. */
export const injectedPart = (call: AstNode, name: string, ctx: RequestDataContext, seen: ReadonlySet<AstNode> = NOTHING_SEEN): InjectedPart | null => {
  const found = partJoinedInto(call, name, inDialectOf(call, ctx), seen);
  return found && neverRuns(call) ? null : found;
};

/** Does a plain `return` or `throw` stand before this node in one of the blocks around it? */
export const neverRuns = (node: AstNode): boolean => {
  for (let n = node, by = node.parent; by; n = by, by = by.parent) {
    if (by.type === "BlockStatement") {
      for (const s of by.body as AstNode[]) {
        if (s === n) break;
        if (s.type === "ReturnStatement" || s.type === "ThrowStatement") return n.type !== "FunctionDeclaration";
      }
    }
    // A function declared above the `return` runs when it is called.
    if (by.type === "FunctionDeclaration") return false;
  }
  return false;
};

const partJoinedInto = (call: AstNode, name: string, ctx: RequestDataContext, seen: ReadonlySet<AstNode>): InjectedPart | null => {
  if (isRawFragment(call, name)) {
    const text = { node: call.arguments[0] as AstNode, ctx };
    return rawPartOf(piecesOf(text, call), call, seen, MAX_FRAGMENTS) ?? (requestText(text.node, ctx, writesTo) && !TYPEORM_FRAGMENTS.has(name) && !seen.has(text.node) ? text : null);
  }
  if (!RUNS_SQL_RE.test(name) || ONLY_TEXT_RE.test(name)) return null;
  for (const text of sqlArguments(call, ctx)) {
    const pieces = piecesOf(text, call);
    if (!isStatement(pieces, call)) continue;
    const found = rawPartOf(pieces, call, seen, MAX_FRAGMENTS);
    if (found) return found;
  }
  return wholeStatement(call, ctx, seen);
};

/** `cluster.getConnection(region)` is named like a query and runs none. */
const RUNS_WHOLE_RE = /^(?:query|execute|exec|prepare|run|all|get|each|unsafe|queryRaw|rawQuery)$/;
const SQL_CLIENT_RE = /^(?:pg|postgres|mysql2?(?:\/promise)?|mariadb|mssql|oracledb|sqlite3?|better-sqlite3|@clickhouse\/client)$/;

/** `pool.query(…)`, where `pool` is a database client made in this file. */
const runsOnOwnClient = (call: AstNode, ctx: Pick<RequestDataContext, "scope">): boolean => {
  const client = calleeObject(call);
  const made = client?.type === "Identifier" ? unwrap(constInitializer(ctx.scope.resolveIdentifier(client))) : null;
  return (made?.type === "NewExpression" || made?.type === "CallExpression") && SQL_CLIENT_RE.test(calleeSource(made, ctx) ?? "");
};

/** What a call named like one that runs SQL is given for it: `query(text)`, `run({ sql: text })`. */
export const statementGivenTo = (call: AstNode, ctx: Pick<RequestDataContext, "program" | "scope">): { text: AstNode; key: string | null } | null => {
  const name = getMethodName(call) ?? "";
  const first = unwrap((call.arguments as AstNode[])[0]);
  if (!first || !RUNS_SQL_RE.test(name) || ONLY_TEXT_RE.test(name)) return null;
  const object = objectArgument(first, ctx);
  const key = object ? (SQL_OPTION_KEYS.find((k) => getPropertyValue(object, k)) ?? null) : null;
  return object ? key === null ? null : { text: getPropertyValue(object, key)!, key } : { text: first, key };
};

/**
 * Does this call run its text on an SQL database, as far as one file can show? `query` alone
 * is also what a search index is asked, so the receiver, the option or the name has to say it.
 */
export const isSqlDatabaseCall = (call: AstNode, key: string | null, ctx: RequestDataContext): boolean => {
  if (key === "sql" || key === "rawQuery" || RAW_SINKS.has(getMethodName(call) ?? "") || runsOnClickHouse(call, ctx)) return true;
  return runsOnOwnClient(call, ctx) || (RUNS_WHOLE_RE.test(getMethodName(call) ?? "") && SQL_RECEIVER_RE.test(getReceiverName(call) ?? ""));
};
/** `db`, `pool` and the names of SQL drivers. `client` and `store` may be anything. */
const SQL_RECEIVER_RE = /(?:^|\.|_)(?:db|pool|sql|pg|knex|sequelize|\w*(?:postgres|mysql|sqlite|database|dataSource)\w*|queryRunner)$/i;

/**
 * `pool.query(req.body.sql)`. There is no SQL to recognise, so the receiver has to be a
 * database client made in this file: `search.query(req.body.query)` looks the same.
 */
const wholeStatement = (call: AstNode, ctx: RequestDataContext, seen: ReadonlySet<AstNode>): InjectedPart | null => {
  const text = unwrap((call.arguments as AstNode[])[0]);
  // A parameter may hold SQL its caller joined, which is reported where it was joined.
  if (!RUNS_WHOLE_RE.test(getMethodName(call) ?? "")) return null;
  if (!text || ctx.rawParams || seen.has(text) || (text.type !== "MemberExpression" && text.type !== "Identifier")) return null;
  if (!runsOnOwnClient(call, ctx)) return null;
  return requestText(text, ctx, writesTo) ? { node: text, ctx } : null;
};

/** `knex("t").whereRaw(…)`, `sequelize.literal(…)`, `createQueryBuilder("u").where("…")`. */
const isRawFragment = (call: AstNode, name: string): boolean => {
  if (!call.arguments[0] || unwrapChain(call.callee)?.type !== "MemberExpression") return false;
  if (RAW_FRAGMENTS.has(name)) return true;
  const on = calleeObject(call);
  if (name === "literal") return /(?:^|\.)sequelize$/i.test(getCalleeName(on) ?? "");
  if (!TYPEORM_FRAGMENTS.has(name)) return false;
  for (let at = on; at?.type === "CallExpression"; at = calleeObject(at)) if (getMethodName(at) === "createQueryBuilder") return true;
  return false;
};

/** Inside a function that returns SQL, what counts is what was written before the text there, not before the query. */
const piecesOf = ({ node, ctx, isPutIn }: Text, use: AstNode): Text[] =>
  textPieces(node, ctx.args ? node : use, ctx).flatMap((piece) => {
    const filled = replacementsIn(piece);
    if (!filled) return alternatives({ node: piece, ctx, isPutIn }, null);
    // `sql = sql.replace("{id}", id)`: what `sql` held is among the pieces already.
    const isItself = node.type === "Identifier" && node !== piece && filled.template.name === node.name;
    return [...(isItself ? [] : piecesOf({ node: filled.template, ctx }, use)), ...filled.values.map((value) => ({ node: value, ctx, isPutIn: true }))];
  });

/** Does the text start as SQL that reads or changes rows? A variable at its very start is read as well. */
const isStatement = (pieces: Text[], use: AstNode): boolean => {
  if (pieces.length === 0) return false;
  if (STATEMENT_RE.test(pieces.map((p) => staticText(p.node)).join(" "))) return true;
  const start = pieces[0]!;
  const first = interpolatedParts(start.node)[0];
  if (!first || first.type !== "Identifier" || first === start.node || start.node.type === "BinaryExpression" && firstOperand(start.node) !== first) return false;
  if (start.node.type === "TemplateLiteral" && String(start.node.quasis[0].value?.cooked ?? "").trim() !== "") return false;
  // `${base} LIMIT 50 OFFSET 0`: what stands there came from elsewhere, and only SQL goes on like this.
  const after = start.node.type === "TemplateLiteral" ? start.node.quasis[1].value?.cooked : first.parent?.left === first ? first.parent.right.value : null;
  if (typeof after === "string" && GOES_ON_AS_SQL_RE.test(after)) return true;
  const opening = piecesOf({ node: first, ctx: start.ctx }, use);
  return STATEMENT_RE.test([...opening, ...pieces].map((p) => staticText(p.node)).join(" "));
};

const firstOperand = (n: AstNode): AstNode => (n.type === "BinaryExpression" ? firstOperand(n.left) : n);

/** `sql` ← `where` ← `filters`: how many named fragments deep to look for the caller's text. */
const MAX_FRAGMENTS = 3;
/** Marks text as a piece of a statement, not a value wrapped for one (`%${name}%`). */
const SQL_PIECE_RE = /['"=<>(]|\b(?:and|or|where|in|like|set|limit|order|values|interval)\b/i;

const isJoined = (n: AstNode): boolean => hasInterpolation(n) || n.type === "BinaryExpression";
const isListJoin = (n: AstNode): boolean => n.type === "CallExpression" && getMethodName(n) === "join" && calleeObject(n)?.type === "Identifier";

/**
 * The first part of these texts that is the caller's own. A named fragment is looked
 * into first: `where += " AND day = '" + req.body.day + "'"` is one mistake however many
 * queries `where` goes into, and that line is where to fix it.
 */
const rawPartOf = (pieces: Text[], use: AstNode, seen: ReadonlySet<AstNode>, fragments: number, isList = false, asked: Asked = new Map(), isSafe = false): InjectedPart | null => {
  for (const { node, ctx, isPutIn } of pieces) {
    // Every element of a list ends up in the text, joined to something or not.
    if (!isJoined(node) && !isList && !isPutIn) continue;
    for (const part of interpolatedParts(node)) {
      // Two texts built from each other in thirty branches lead to the same parts again and again.
      let clean = asked.get(ctx);
      if (!clean) asked.set(ctx, (clean = new Map()));
      if ((clean.get(part) ?? -1) >= fragments) continue;
      const isEscapedInVain = !seen.has(part) && mayBeEscaped(part, ctx) && standsUnquoted(part, node);
      if (isEscapedInVain && !requestText(part, ctx, writesTo, use) && requestText(part, ctx, writesTo, use, "unquoted")) return { node: part, ctx, weak: "unquoted" };
      // In text that is safe as a whole, all that is left to find is an escape in the wrong place.
      const isHarmless = isSafe || isInert(part, ctx, MAX_HOPS) || isPagedBy(part, node, ctx);
      const inside = fragments > 0 ? fragmentPieces(part, use, ctx) : [];
      const isFragment = inside.length > 1 || isListJoin(part) || inside.some((p) => p.node !== part && SQL_PIECE_RE.test(staticText(p.node)));
      const deeper = isFragment ? rawPartOf(inside, use, isHarmless ? seen : NOTHING_SEEN, fragments - 1, isListJoin(part), asked, isHarmless) : null;
      if (deeper) {
        if (!seen.has(deeper.node)) return deeper;
        const other = rawPartOf(inside, use, seen, fragments - 1, isListJoin(part));
        if (other) return other;
      } else if (isHarmless) {
        if (!isSafe) clean.set(part, fragments);
      } else if (isListJoin(part) && inside.length > 0) {
        // All that was put in before this query has been looked at; what comes later is for another one.
        clean.set(part, fragments);
      } else if (!seen.has(part) && requestText(part, ctx, writesTo, use)) {
        return { node: part, ctx };
      } else if (!seen.has(part) && ctx.backslashEscapes && requestText(part, ctx, writesTo, use, "backslash")) {
        return { node: part, ctx, weak: "backslash" };
      } else if (!seen.has(part)) clean.set(part, fragments);
    }
  }
  return null;
};

/** `escape(id)`, `id.replace(/'/g, "''")`, or a name for either. */
const mayBeEscaped = (part: AstNode, ctx: RequestDataContext): boolean =>
  part.type === "CallExpression" || (part.type === "Identifier" && constInitializer(ctx.scope.resolveIdentifier(part))?.type === "CallExpression");

/** `… WHERE id = ${part}`: where a value goes, with no quote around it. */
export const standsUnquoted = (part: AstNode, joined: AstNode): boolean => {
  const pieces = inOrder(joined);
  const at = pieces.indexOf(part);
  const before = pieces[at - 1];
  const after = pieces[at + 1];
  if (typeof before !== "string" || !/(?:[=<>(,]|\b(?:limit|offset|in|then|else))\s*$/i.test(before) || (typeof after === "string" && /^['"`]/.test(after))) return false;
  const text = pieces.slice(0, at).filter((p) => typeof p === "string").join("");
  return (text.match(/'/g) ?? []).length % 2 === 0;
};
/** Parts already found to hold nothing of the caller's, with how deep the search went, for one query. */
type Asked = Map<RequestDataContext, Map<AstNode, number>>;
const NOTHING_SEEN: ReadonlySet<AstNode> = new Set();

/** The text and the values of a template or concatenation, in order. */
const inOrder = (n: AstNode): (string | AstNode)[] => {
  if (n.type === "TemplateLiteral") return (n.quasis as AstNode[]).flatMap((q, i) => [String(q.value?.cooked ?? ""), ...(n.expressions[i] ? [n.expressions[i] as AstNode] : [])]);
  if (n.type === "BinaryExpression" && n.operator === "+") return [...inOrder(n.left), ...inOrder(n.right)];
  return [n.type === "Literal" ? String(n.value) : n];
};

/**
 * The second half of `LIMIT ${start},${size}` where `start = page * size`. Text in `size`
 * makes `start` NaN, which stands first and which no database reads as a number, so the
 * statement is refused as a whole. In `LIMIT ${size} OFFSET ${start}` the text comes first.
 */
const isPagedBy = (part: AstNode, joined: AstNode, ctx: RequestDataContext): boolean => {
  if (part.type !== "Identifier" && part.type !== "MemberExpression") return false;
  const pieces = inOrder(joined);
  const at = pieces.indexOf(part);
  const [before, start, comma] = pieces.slice(Math.max(0, at - 3), at);
  if (at < 3 || typeof before !== "string" || !/\blimit\s*$/i.test(before) || typeof comma !== "string" || comma.trim() !== ",") return false;
  const multiplies = (n: AstNode): boolean =>
    n.type === "BinaryExpression" && n.operator === "*" && [n.left, n.right].some((x: AstNode) => isSameValue(x, part, n.start, ctx, writesTo));
  const from = typeof start === "object" && start.type === "Identifier" ? ctx.scope.resolveIdentifier(start) : null;
  if (!from) return typeof start === "object" && multiplies(start);
  const writes = writesTo(from, ctx);
  return writes.some(multiplies) && writes.every((w) => multiplies(w) || w.type === "Literal");
};

/** What a named fragment, or a list joined into one, is made of. */
const fragmentPieces = (part: AstNode, use: AstNode, ctx: RequestDataContext): Text[] => {
  if (part.type === "Identifier") return piecesOf({ node: part, ctx }, use);
  if (isListJoin(part)) {
    return textPieces(calleeObject(part)!, ctx.args ? part : use, ctx).flatMap((value) => (value.type === "ArrayExpression" ? (value.elements as (AstNode | null)[]).filter((e): e is AstNode => !!e) : [value])).map((node) => ({ node, ctx }));
  }
  return ["CallExpression", "ConditionalExpression", "LogicalExpression"].includes(part.type) ? alternatives({ node: part, ctx }, null, 1) : [];
};

/** ORM calls that answer with a stored record: `findOne`, `findById`, `prisma.x.create`, `stripe.x.retrieve`. */
const RECORD_METHOD_RE = /^(?:create|retrieve|find|find[A-Z_]\w*)$/;
const DECRYPTS_RE = /decrypt|decipher/i;
const TOKEN_CALL_RE = /^(?:sign|verify)|^jwt(?:sign|verify)/i;
const TOKEN_LIBRARY_RE = /jwt|jose|jsonwebtoken/i;

/**
 * A call the caller only chose the answer of. `Users.findById(req.params.id)`, a query
 * and `decrypt(state)` give back what the server stored or wrote itself. One handed the
 * whole request may give it back (`create(req.body)`), so it does not count, and neither
 * does a search in the caller's own list.
 */
const isLookup = (call: AstNode, ctx: RequestDataContext): boolean => {
  const name = getMethodName(call) ?? "";
  if (DECRYPTS_RE.test(name)) return true;
  if (TOKEN_CALL_RE.test(name) && TOKEN_LIBRARY_RE.test(`${getReceiverName(call) ?? ""} ${name}`)) return true;
  // `Users.find({ … }).sort({ … }).lean()`
  const on = calleeObject(call);
  if (on?.type === "CallExpression" && isLookup(on, ctx)) return true;
  const args = call.arguments as AstNode[];
  if (args.some((a) => isWholeRequest(a, ctx))) return false;
  // `_.find(req.body.items, …)` searches the caller's own list, `findFile(name)` hands a path on.
  if (/^(?:_|lodash|R|ramda)$/.test(getCalleeName(on) ?? "") || (!on && /file|path|dir/i.test(name))) return false;
  if (RECORD_METHOD_RE.test(name)) return !(on && (getCalleeName(on) === "Object" || comesFromCaller(on, ctx)));
  return RUNS_SQL_RE.test(name) && !ONLY_TEXT_RE.test(name) && sqlArguments(call, ctx).some((text) => isStatement(piecesOf(text, call), call));
};

/**
 * `const doc = await Document.create({ name: req.body.name })`: `doc.name` is what the
 * caller sent, though a record came back. `session.url` after `sessions.create({ email })`
 * is not.
 */
const echoesCaller = (id: AstNode, ctx: RequestDataContext): boolean => {
  const binding = ctx.scope.resolveIdentifier(id);
  if (!binding || !["const", "let", "var"].includes(binding.kind)) return false;
  const own = binding.declNode.parent;
  const taken = own?.type === "Property" && own.value === binding.declNode ? own.key?.name : null;
  const read = taken ?? (id.parent?.type === "MemberExpression" && id.parent.object === id && !id.parent.computed ? id.parent.property.name : null);
  if (typeof read !== "string") return false;
  return writesTo(binding, ctx).some((w) => {
    const call = unwrap(sourceOf(w));
    if (call?.type !== "CallExpression" || !/^(?:create|findOrCreate|upsert)$/.test(getMethodName(call) ?? "")) return false;
    return collectDescendants(call, (n) => n.type === "Property" && !n.computed && n.key?.name === read && !/^Object(?:Expression|Pattern)$/.test(n.value?.type), isFunctionLike).some(
      (p) => looksCallerControlled(p.value, ctx.taintedBindings),
    );
  });
};

/** What the server put on a request or a context itself: `ctx.user`, `req.session.cart`, `ctx.prisma`. */
const SERVER_PUT_RE = /^(?:user|session|auth|app|db|prisma|logger|log|env)$/;

const isServerPart = (root: AstNode): boolean => {
  const by = root.parent as AstNode | undefined;
  return REQUEST_ROOTS.has(root.name) && by?.type === "MemberExpression" && by.object === root && !by.computed && SERVER_PUT_RE.test(String(by.property?.name));
};

const callersBindings = { text: new WeakMap<Binding, boolean>(), key: new WeakMap<Binding, boolean>() };

/**
 * Does the caller's data reach this expression other than through the answer of a
 * lookup? Narrower than `looksCallerControlled`, which also marks a record fetched by a
 * request id. Every other call keeps the doubt: `await schema.parseAsync(req.body)` and
 * `await readBody(req)` hand the caller's text on.
 *
 * Used as a `key`, harmless characters prove nothing: a list that allows `constructor`
 * settles what stands in a query and still lets the caller pick that property.
 */
export const comesFromCaller = (n: AstNode | null | undefined, ctx: RequestDataContext, use: "text" | "key" = "text", open: Set<Binding> = new Set()): boolean => {
  if (!n || !looksCallerControlled(n, ctx.taintedBindings)) return false;
  const reaches = (id: AstNode): boolean => {
    const binding = ctx.scope.resolveIdentifier(id);
    if (!binding || !["const", "let", "var"].includes(binding.kind)) return true;
    if (open.has(binding)) return false;
    let known = callersBindings[use].get(binding);
    if (known === undefined) {
      const isFirst = open.size === 0;
      open.add(binding);
      // As in the taint pass, only a write to the whole variable marks it.
      const writes = writesTo(binding, ctx).filter((w) => w.parent?.type !== "CallExpression" && !(w.parent?.type === "AssignmentExpression" && w.parent.left.type === "MemberExpression"));
      known = writes.length === 0 || writes.some((w) => comesFromCaller(sourceOf(w), ctx, use, open));
      // Judged on the way to another variable, a "no" may lean on that one.
      if (isFirst || known) callersBindings[use].set(binding, known);
    }
    return known;
  };
  const stack = [n];
  while (stack.length > 0) {
    const at = stack.pop()!;
    if ((at !== n && isFunctionLike(at)) || (at.type === "CallExpression" && isLookup(at, ctx))) continue;
    // `readConfig(id)` with a number made of the request cannot give its text back.
    if (at.type === "Identifier" && !isServerPart(at) && ctx.taintedBindings.hasRef(at) && (echoesCaller(at, ctx) || reaches(at)) && (use === "key" || !isInert(at, { ...ctx, isNotSql: true }, PROJECT_HOPS))) return true;
    stack.push(...childNodes(at));
  }
  return false;
};

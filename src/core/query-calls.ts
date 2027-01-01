/**
 * Which calls reach the database, and which leave for some other service?
 *
 * A name says it when it can: `prisma.user.update()`. A project's own wrapper,
 * `const plans = new MongoHelper("plans")`, says nothing until the class is read, and
 * the class is in another file. So these answers need the project, and like every
 * answer from it they are yes-only-when-proven.
 */

import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import type { SettlesInProcess } from "./local-work.ts";
import type { AstNode } from "./types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, getObjectProperty, getReceiverName, isFunctionLike, rootObjectName, unwrapChain } from "./ast.ts";
import { isDbReceiver, isTransactionHandle } from "./db-receiver.ts";
import { calleeSource } from "./import-source.ts";
import { isLocalCall } from "./local-work.ts";
import { constInitializer, type Binding } from "./scope.ts";
import { QUERY_METHODS } from "./signals.ts";
import { requiredPath } from "./value-resolver.ts";
import { collectDescendants } from "./walk.ts";

type SourceFile = Pick<ModuleFacts, "scope">;

/** Names only a database API uses; each reads one row or document. */
export const SINGLE_READS = new Set(["findOne", "findById", "findByPk"]);
/** The MongoDB writes that `bulkWrite` or `insertMany` would send together. */
export const SINGLE_WRITES = new Set(["updateOne", "deleteOne", "insertOne", "replaceOne"]);
/** `Array.find` takes a function, so a literal filter marks these as queries. */
export const FILTER_METHODS = new Set(["find", "findAll"]);

const ORM_WRITES = new Set(["create", "createMany", "update", "updateMany", "upsert", "deleteMany", "insert", "save", "delete", "destroy", "remove", "$executeRaw", "$executeRawUnsafe"]);

const MODEL_SOURCE_RE = /(?:^|[/#@.])(?:models?|entit(?:y|ies)|schemas?)(?:[/.]|$)/i;
const MODEL_FACTORIES = new Set(["model", "define"]);

/** `User` from `#models/user`, or `const User = mongoose.model("User", schema)`. */
export const isModelClass = (object: AstNode | null | undefined, file: SourceFile): boolean => {
  if (object?.type !== "Identifier" || !/^[A-Z]/.test(object.name)) return false;
  const binding = file.scope.resolveIdentifier(object);
  if (binding?.kind === "import") return MODEL_SOURCE_RE.test(String((binding.initNode?.source as AstNode | undefined)?.value ?? ""));
  const init = constInitializer(binding);
  return init?.type === "CallExpression" && MODEL_FACTORIES.has((getCalleeName(init) ?? "").split(".").pop()!);
};

/** The object a method is called on. */
export const receiverOf = (call: AstNode): AstNode | null => unwrapChain(unwrapChain(call.callee as AstNode)?.object as AstNode | undefined);

/** The name a member chain starts with: `tx` in `tx.user.update`. */
export const rootOf = (raw: AstNode | null | undefined): AstNode | null => {
  let n = unwrapChain(raw);
  while (n?.type === "MemberExpression") n = unwrapChain(n.object as AstNode);
  return n;
};

/** Is this called on a database client, a repository, or the connection of a transaction? */
export const isOnDatabase = (call: AstNode, file: SourceFile): boolean => {
  const receiver = getReceiverName(call);
  return receiver !== null && (isDbReceiver(receiver) || isTransactionHandle(rootOf(receiverOf(call)), file.scope));
};

const SQL_VERB = /^\s*(?:--[^\n]*\n\s*|\/\*[^*]*\*\/\s*)*(WITH|SELECT|INSERT|UPDATE|DELETE|MERGE|CALL|REPLACE)\b/i;

/** The verb a statement starts with, from its literal text. */
const sqlVerb = (raw: AstNode | null | undefined): string | null => {
  const text = raw?.type === "TemplateLiteral" ? raw.quasis[0]?.value?.cooked : raw?.type === "Literal" ? raw.value : null;
  return typeof text === "string" ? (SQL_VERB.exec(text)?.[1]?.toUpperCase() ?? null) : null;
};

/** `await sql`UPDATE …``: awaited, so it is sent and not a fragment for another statement. */
export const isAwaitedSqlTag = (node: AstNode): boolean =>
  node.type === "TaggedTemplateExpression" && node.parent?.type === "AwaitExpression" && sqlVerb(node.quasi) !== null;

/** Is this call, seen inside a wrapper, the query itself? */
const isDriverQuery = (n: AstNode, file: SourceFile): boolean => {
  if (n.type === "TaggedTemplateExpression") return isAwaitedSqlTag(n);
  if (n.type !== "CallExpression") return false;
  const method = getMethodName(n) ?? "";
  const single = SINGLE_READS.has(method) || SINGLE_WRITES.has(method) || (FILTER_METHODS.has(method) && !isFunctionLike((n.arguments as AstNode[])[0]));
  if (!single && !QUERY_METHODS.has(method)) return false;
  // `db.collection("plans").findOne(…)`, the MongoDB driver's own form.
  const object = receiverOf(n);
  return isOnDatabase(n, file) || (single && (isModelClass(object, file) || getMethodName(object) === "collection"));
};

/** Does this query change rows? */
export const isWriteQuery = (n: AstNode, file: SourceFile): boolean => {
  if (n.type === "TaggedTemplateExpression") return /^(?:INSERT|UPDATE|DELETE|MERGE|REPLACE)$/.test(sqlVerb(n.quasi) ?? "");
  const method = getMethodName(n) ?? "";
  if (SINGLE_WRITES.has(method) || ORM_WRITES.has(method)) return true;
  const text = unwrapChain((n.arguments as AstNode[])[0]);
  const statement = text?.type === "Identifier" ? constInitializer(file.scope.resolveIdentifier(text)) : text;
  return /^(?:INSERT|UPDATE|DELETE|MERGE|REPLACE)$/.test(sqlVerb(statement) ?? "");
};

/** The calls a function makes itself, not those of functions written inside it. */
const ownNodes = (fn: AstNode, wanted: (n: AstNode) => boolean): AstNode[] => collectDescendants(fn.body as AstNode, wanted, isFunctionLike, true);

/**
 * Is this called on something the code constructed, imported or holds in a field? Whether
 * that is a wrapper around the database only its class can tell.
 */
export const mayBeWrapper = (call: AstNode, file: SourceFile): boolean => {
  if (unwrapChain(call.callee as AstNode)?.type !== "MemberExpression") return false;
  const object = receiverOf(call);
  if (object?.type === "NewExpression") return true;
  if (object?.type === "MemberExpression") return unwrapChain(object.object as AstNode)?.type === "ThisExpression";
  if (object?.type !== "Identifier") return false;
  const binding = file.scope.resolveIdentifier(object);
  return binding?.kind === "import" || binding?.kind === "class" || unwrapChain(binding?.initNode)?.type === "NewExpression";
};

/**
 * `let h = new Store("a"); … h = new Store("b"); h.find(q)`: whichever of the two it holds, the
 * method is the same one. The same call, made on a `new Store(…)` in place, for the resolver to follow.
 */
const callOnSameClass = (call: AstNode, module: ModuleFacts): AstNode | null => {
  const object = receiverOf(call);
  const binding = object?.type === "Identifier" ? module.scope.resolveIdentifier(object) : null;
  const made = unwrapChain(binding?.initNode);
  if (binding?.rewritten !== true || made?.type !== "NewExpression" || made.callee.type !== "Identifier") return null;
  let same = sameClassBindings.get(binding);
  if (same === undefined) {
    const isWrite = (n: AstNode): boolean => n.type === "AssignmentExpression" && n.left.type === "Identifier" && n.left.name === binding.name && module.scope.resolveIdentifier(n.left) === binding;
    const values = collectDescendants(module.program, isWrite).map((n) => (n.operator === "=" ? unwrapChain(n.right as AstNode) : null));
    same = values.length > 0 && values.every((v) => v?.type === "NewExpression" && v.callee.type === "Identifier" && v.callee.name === made.callee.name);
    sameClassBindings.set(binding, same);
  }
  return same ? { ...call, callee: { ...unwrapChain(call.callee as AstNode)!, object: made } } as AstNode : null;
};
const sameClassBindings = new WeakMap<Binding, boolean>();

const isMethodOfClass = (fn: AstNode): boolean => fn.parent?.type === "MethodDefinition" || fn.parent?.type === "PropertyDefinition";

/** Is this argument one of the function's own parameters, or an object that looks a row up by one: `{ _id: id }`? */
const comesFromCaller = (raw: AstNode | null | undefined, fn: AstNode, file: SourceFile): boolean => {
  const n = unwrapChain(raw);
  if (n?.type === "ObjectExpression") return (n.properties as AstNode[]).some((p) => p.type === "Property" && comesFromCaller(p.value as AstNode, fn, file));
  const binding = n?.type === "Identifier" ? file.scope.resolveIdentifier(n) : null;
  return binding?.kind === "param" && findEnclosingFunction(binding.declNode) === fn;
};

/**
 * Does every path through this block send a query that `isTheQuery` accepts? An `if` does when
 * both its sides do. One that can leave first, `if (cached) return cached;`, proves nothing.
 */
const alwaysSends = (statements: readonly AstNode[], isTheQuery: (n: AstNode) => boolean): boolean => {
  for (const s of statements) {
    if (s.type === "IfStatement") {
      if (collectDescendants(s.test as AstNode, isTheQuery, isFunctionLike, true).length > 0) return true;
      if (s.alternate && [s.consequent, s.alternate].every((side) => alwaysSends(sideOf(side as AstNode), isTheQuery))) return true;
    } else if (s.type === "BlockStatement" || s.type === "TryStatement") {
      if (alwaysSends(sideOf((s.type === "TryStatement" ? s.block : s) as AstNode), isTheQuery)) return true;
    } else if (/^(?:Expression|Return)Statement$|^VariableDeclaration$/.test(s.type)) {
      const maybe = (n: AstNode): boolean => isFunctionLike(n) || n.type === "ConditionalExpression" || n.type === "LogicalExpression";
      if (collectDescendants(s, isTheQuery, maybe).length > 0) return true;
    }
    if (collectDescendants(s, (n) => n.type === "ReturnStatement", isFunctionLike, true).length > 0) return false;
  }
  return false;
};
const sideOf = (side: AstNode): readonly AstNode[] => (side.type === "BlockStatement" ? (side.body as AstNode[]) : [side]);

/** The value under `await`, `.lean()`, `.toArray()`: the call the chain starts with. */
const chainStart = (raw: AstNode): AstNode | null => {
  let n = unwrapChain(raw);
  for (let next = n?.type === "CallExpression" ? receiverOf(n) : null; next?.type === "CallExpression"; next = receiverOf(n)) n = next;
  return n;
};

/** What a function waits for, or hands to its caller to wait for. */
const waitedCalls = (fn: AstNode): AstNode[] => {
  const values = ownNodes(fn, (n) => n.type === "AwaitExpression" || n.type === "ReturnStatement").map((n) => n.argument as AstNode | null);
  if (fn.body.type !== "BlockStatement") values.push(fn.body as AstNode);
  return values.map((v) => unwrapChain(v)).filter((v): v is AstNode => v?.type === "CallExpression");
};

/** Does its function wait for this call? `void notify(row)` and a bare `notify(row);` go their own way. */
export const isWaitedFor = (call: AstNode): boolean => {
  for (let n = call.parent as AstNode | null | undefined; n; n = n.parent as AstNode | null | undefined) {
    if (/^(?:AwaitExpression|ReturnStatement|YieldExpression|VariableDeclarator|AssignmentExpression)$/.test(n.type)) return true;
    if (n.type === "UnaryExpression" && n.operator === "void") return false;
    if (n.type === "NewExpression") return true;
    if (n.type !== "ExpressionStatement") continue;
    // A statement in `new Promise((resolve) => { … })` is waited for by whoever waits for that.
    const callback = findEnclosingFunction(n);
    if (callback?.parent?.type !== "CallExpression" && callback?.parent?.type !== "NewExpression") return false;
    n = callback;
  }
  return false;
};

export interface QueryProof {
  /** The method of a project class this call runs, when running it is one trip to the database and little else. */
  wrapperOf(call: AstNode, module: ModuleFacts): { writes: boolean } | null;
  /** Is this a method of a project class that gives back a promise which settles when its query has? */
  givesQueryPromise(call: AstNode, module: ModuleFacts): boolean;
  /** Does this call make another service do something: a charge, a mail, an upload? Fetching a page does not. */
  changesOutside(call: AstNode, module: ModuleFacts): boolean;
  /** Is all that this call waits for a query or work in this process? */
  staysInside(call: AstNode, module: ModuleFacts): boolean;
}

/** A method that runs more statements than this does a job of its own, and one bigger query could not do it. */
const MOST_QUERIES = 2;

/** Clients of other people's services. A package not listed here proves nothing. */
const OUTSIDE_PACKAGE =
  /^(?:axios|got|ky|needle|superagent|request|request-promise(?:-native)?|node-fetch|undici|(?:node:)?https?|nodemailer|stripe|razorpay|twilio|openai|@anthropic-ai\/.+|@aws-sdk\/.+|aws-sdk|@google-cloud\/.+|googleapis|@slack\/.+|firebase-admin(?:\/.+)?|@sendgrid\/.+|resend|@azure\/.+|ssh2(?:-sftp-client)?|basic-ftp)$/;
const OUTSIDE_DEPTH = 5;

/** Telling somebody about it is not the work of the loop. */
const REPORTING = /(?:^|[._])(?:log|logs|logger|alert|metrics?|track|audit|sentry)|(?:log|logger|alert|metrics?|sentry)s?(?:\w*service|\w*helper)?(?:\.|$)/i;

/** `axios.get(url)`, `fetch(url)`: asked again, it does no harm. */
const isPlainRead = (call: AstNode): boolean => {
  const method = getMethodName(call) ?? "";
  if (method === "get" || method === "head") return true;
  if (method !== "fetch") return false;
  const options = unwrapChain((call.arguments as AstNode[])[1]);
  const verb = options?.type === "ObjectExpression" ? (getObjectProperty(options, "method")?.value as AstNode | undefined) : undefined;
  const spreads = options?.type === "ObjectExpression" && (options.properties as AstNode[]).some((p) => p.type === "SpreadElement");
  return !options || (options.type === "ObjectExpression" && !spreads && (!verb || /^(?:GET|HEAD)$/i.test(String(verb.value))));
};

const proofs = new WeakMap<ProjectGraph, QueryProof>();

export const queryProofOf = (graph: ProjectGraph, settles: SettlesInProcess): QueryProof => {
  const known = proofs.get(graph);
  if (known) return known;

  /** Does the method only talk to the database: is every call it waits for a query, a result, or local work? */
  const onlyQueries = (fn: AstNode, module: ModuleFacts): boolean => {
    const waited = ownNodes(fn, (n) => n.type === "AwaitExpression" || n.type === "ReturnStatement").map((n) => n.argument as AstNode | null);
    if (fn.body.type !== "BlockStatement") waited.push(fn.body);
    return waited.every((value) => {
      const call = value && chainStart(value);
      if (!call || call.type === "AwaitExpression" || (call.type !== "CallExpression" && call.type !== "TaggedTemplateExpression")) return true;
      if (isDriverQuery(call, module) || isLocalCall(call) || settles(call, module)) return true;
      // `await rows.toArray()` on something the method itself was given back.
      const root = rootOf(call.callee as AstNode);
      const binding = root?.type === "Identifier" ? module.scope.resolveIdentifier(root) : null;
      return !!binding && binding.kind !== "param" && binding.kind !== "import" && findEnclosingFunction(binding.declNode) === fn;
    });
  };

  /**
   * `updateRecord(filter, update)`: whatever else it notes down, each way through it writes the
   * row its caller names, on what the class holds: `this.collection`. A method of several reads
   * is left alone: `findPage(filter, { limit: 1, sort })` is the latest row, and has no batched form.
   */
  const passesOn = (fn: AstNode, module: ModuleFacts): boolean =>
    fn.body.type === "BlockStatement" &&
    alwaysSends(
      fn.body.body as AstNode[],
      (n) => n.type === "CallExpression" && rootOf(n.callee as AstNode)?.type === "ThisExpression" && isDriverQuery(n, module) && isWriteQuery(n, module) && comesFromCaller((n.arguments as AstNode[])[0], fn, module),
    );

  const resolve = (call: AstNode, module: ModuleFacts): { fn: AstNode; module: ModuleFacts } | null => {
    const found = graph.resolveCall(call, module.filePath);
    const same = found ? null : callOnSameClass(call, module);
    return same ? graph.resolveCall(same, module.filePath) : found;
  };

  const wrappers = new Map<AstNode, { writes: boolean } | null>();
  const wrapperOf = (call: AstNode, module: ModuleFacts): { writes: boolean } | null => {
    const found = resolve(call, module);
    if (!found || !isMethodOfClass(found.fn) || !found.fn.body) return null;
    const name = getMethodName(call) ?? "";
    let answer = wrappers.get(found.fn);
    if (answer === undefined) {
      const queries = ownNodes(found.fn, (n) => isDriverQuery(n, found.module));
      // A class that copies the names of a database API is a wrapper, whatever else it notes down.
      const copiesApi = SINGLE_READS.has(name) || SINGLE_WRITES.has(name) || FILTER_METHODS.has(name) || QUERY_METHODS.has(name);
      const proven = queries.length > 0 && (copiesApi || (queries.length <= MOST_QUERIES && onlyQueries(found.fn, found.module)) || passesOn(found.fn, found.module));
      answer = proven ? { writes: queries.some((q) => isWriteQuery(q, found.module)) } : null;
      wrappers.set(found.fn, answer);
    }
    return answer;
  };

  const givesQueryPromise = (call: AstNode, module: ModuleFacts): boolean => {
    if (!wrapperOf(call, module)) return false;
    const { fn, module: home } = resolve(call, module)!;
    // Without `async` only the declared type says so: a synchronous store has the same method names.
    if (fn.async !== true && fn.returnType?.typeAnnotation?.typeName?.name !== "Promise") return false;
    return ownNodes(fn, (n) => isDriverQuery(n, home) && isWaitedFor(n)).length > 0;
  };

  /** `this.s3 = new S3Client()` in the same class file. */
  const fieldSource = (name: string, module: ModuleFacts): string | null => {
    for (const n of collectDescendants(module.program, (x) => x.type === "PropertyDefinition" || x.type === "AssignmentExpression")) {
      const value = (n.type === "PropertyDefinition" ? n.value : n.right) as AstNode | null;
      const target = n.type === "PropertyDefinition" ? n.key : n.left?.object?.type === "ThisExpression" ? n.left.property : null;
      if (target?.name === name && (value?.type === "NewExpression" || value?.type === "CallExpression")) return calleeSource(value, module);
    }
    return null;
  };
  const fields = new Map<ModuleFacts, Map<string, string | null>>();

  const isOutsideClient = (call: AstNode, module: ModuleFacts): boolean => {
    const root = rootOf(call.callee as AstNode);
    if (root?.type === "ThisExpression") {
      const field = (getCalleeName(call) ?? "").split(".")[1] ?? "";
      const known = fields.get(module) ?? new Map<string, string | null>();
      fields.set(module, known);
      if (!known.has(field)) known.set(field, fieldSource(field, module));
      return OUTSIDE_PACKAGE.test(known.get(field) ?? "");
    }
    if (root?.type !== "Identifier") return OUTSIDE_PACKAGE.test(requiredPath(root) ?? "");
    const binding = module.scope.resolveIdentifier(root);
    if (!binding) return root.name === "fetch";
    if (OUTSIDE_PACKAGE.test(calleeSource(call, module) ?? "")) return true;
    const init = binding.initNode;
    if (binding.kind === "import" || (init?.type !== "NewExpression" && init?.type !== "CallExpression")) return false;
    return OUTSIDE_PACKAGE.test(calleeSource(init, module) ?? "") || (init.type === "CallExpression" && makesClient(init, module));
  };

  /** `const twilio = createClient()`, where `createClient` ends in `return Twilio(sid, token)`. */
  const makesClient = (call: AstNode, module: ModuleFacts): boolean => {
    const found = graph.resolveCall(call, module.filePath);
    if (!found?.fn.body) return false;
    const returned = found.fn.body.type === "BlockStatement" ? ownNodes(found.fn, (n) => n.type === "ReturnStatement").map((r) => unwrapChain(r.argument as AstNode | null)) : [unwrapChain(found.fn.body as AstNode)];
    return returned.some((v) => (v?.type === "CallExpression" || v?.type === "NewExpression") && OUTSIDE_PACKAGE.test(calleeSource(v, found.module) ?? ""));
  };

  const outside = new Map<AstNode, boolean>();
  const leaves = (call: AstNode, module: ModuleFacts, depth: number): boolean => {
    if (REPORTING.test(getCalleeName(call) ?? rootObjectName(call) ?? "")) return false;
    if (isOutsideClient(call, module)) return !isPlainRead(call);
    if (depth === 0) return false;
    const found = graph.resolveCall(call, module.filePath);
    if (!found?.fn.body) return false;
    const seen = outside.get(found.fn);
    if (seen !== undefined) return seen;
    outside.set(found.fn, false); // a function that calls itself
    const answer = collectDescendants(found.fn.body as AstNode, (n) => n.type === "CallExpression" && (n === found.fn.body || isWaitedFor(n)), (n) => n.type === "CatchClause", true).some((n) => leaves(n, found.module, depth - 1));
    if (answer || depth === OUTSIDE_DEPTH) outside.set(found.fn, answer);
    else outside.delete(found.fn);
    return answer;
  };

  const inside = new Map<AstNode, boolean>();
  const stays = (call: AstNode, module: ModuleFacts, depth: number): boolean => {
    // `await users.find(q).toArray()` is explained by the `find` it starts with.
    for (let n: AstNode | null = call; n?.type === "CallExpression"; n = receiverOf(n)) {
      if (isDriverQuery(n, module) || isOnDatabase(n, module) || isModelClass(receiverOf(n), module)) return true;
      if (isLocalCall(n) || getReceiverName(n) === "Promise" || REPORTING.test(getCalleeName(n) ?? "") || settles(n, module)) return true;
    }
    if (wrapperOf(call, module)) return true;
    const found = depth > 0 ? graph.resolveCall(call, module.filePath) : null;
    if (!found?.fn.body) return false;
    const seen = inside.get(found.fn);
    if (seen !== undefined) return seen;
    inside.set(found.fn, true); // a function that calls itself adds nothing new
    const answer = waitedCalls(found.fn).every((n) => stays(n, found.module, depth - 1));
    if (!answer || depth === OUTSIDE_DEPTH) inside.set(found.fn, answer);
    else inside.delete(found.fn);
    return answer;
  };

  const proof: QueryProof = {
    wrapperOf,
    givesQueryPromise,
    changesOutside: (call, module) => leaves(call, module, OUTSIDE_DEPTH),
    staysInside: (call, module) => stays(call, module, OUTSIDE_DEPTH),
  };
  proofs.set(graph, proof);
  return proof;
};

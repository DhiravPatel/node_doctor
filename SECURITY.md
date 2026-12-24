# Security Policy

node.doctor reads code nobody has vouched for yet: a pull request, a dependency, a
repository you just cloned. It treats everything in that repository as hostile,
including the config, the file names, the links and `.git/config`.

## What a scan does, and does not do

- It reads source files locally and analyzes them in-process. It does not run them.
- It makes **no network calls**. There is **no telemetry**.
- It does not change your source. Only `--fix`, `fix` (which starts a coding agent)
  and the commands that say they write a file do.

What a scanned repository cannot make it do:

| The repository contains | What happens |
| --- | --- |
| `node-doctor.config.js` with code in it | It is parsed, never run. Computed values are refused with a message. |
| a `rootDir` or workspace pattern that leads outside | It is ignored with a message. |
| `.git/config` naming programs (`fsmonitor`, filters, `textconv`, hooks) | They are switched off for every git command. |
| a link where a file is read or written | Reads need an ordinary file. Writes never leave the folder you named. |
| escape codes or `::commands` in names or code | They are shown as text in the terminal and in CI logs. |
| mentions, links or images in names or code | They do not work in the pull request comment. |
| a program called `git` or `chcp` | Programs are looked up on `PATH` only, never in the scanned folder. |
| a committed `.node-doctor-cache` | It is ignored, so it cannot hide findings. |

## Where you decide what to trust

These run or obey something from the repository, and only happen when you ask:

- `--config <file>` runs that file when it is JavaScript.
- `--typed` loads the TypeScript compiler from the project's `node_modules`.
- `fix` starts a coding agent in the repository. It asks before each change unless you
  pass `--auto-approve`. Text in the code can try to give the agent orders, so keep
  that flag for repositories you trust.
- `install --package-script` with a dependency runs your package manager there.
- A config or an inline comment can switch a rule off, as in any linter. In a pull
  request from a stranger, read changes to `node-doctor.config.*` and use `--audit`
  to ignore inline comments.

## Supply chain

A security tool with a large dependency tree is a contradiction. node.doctor
ships with a deliberately small set of production dependencies:

- `oxc-parser` — the Rust-backed parser (the one heavy dependency),
- `fast-glob` — file discovery,
- `picocolors` — terminal color (zero-dependency).

The package is **`@dhiravpatel/node-doctor`**. The unscoped `node-doctor` on npm
belongs to someone else.

Everything else is the Node standard library. Every new production dependency
must be justified in its pull request.

## Reporting a vulnerability

If you find a security issue in node.doctor itself — a rule that leaks data, a
crash that could be weaponized, a dependency concern, or any network activity
during a scan — please **do not open a public issue**.

Instead, email the maintainers or use GitHub's private vulnerability reporting
("Report a vulnerability" under the repository's *Security* tab). Include:

- a description of the issue and its impact,
- a minimal reproduction (a small source file plus the command you ran),
- the node.doctor version (`node-doctor --version`) and your Node version.

We aim to acknowledge reports within a few business days and to ship a fix or a
mitigation promptly, crediting reporters who wish to be credited.

## Reporting a false positive

A false positive is not a vulnerability, but it is the failure mode we care about
most. Please open a normal issue with a minimal reproduction — it is treated as a
bug in the rule, exactly as the agent skill instructs.

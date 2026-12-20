# Drift Guard — specification

Status: v0.5, implemented in this repository. Package `@michaelatham/driftguard`, command `drift`.

## 1. Problem

Software rots from the outside in. The code in a repository stays the same while everything it depends on moves: packages get deprecated, runtimes reach end-of-life, SDK methods are marked for removal, HTTP APIs drop endpoints and retire model or version identifiers. Nothing in the repository changes, so nothing tells you, until a request fails in production.

Y Combinator's Fall 2026 Requests for Startups names this "Self-Maintaining APIs": track each provider for breaking changes, find where a customer's code is affected, and generate the fix as a pull request, with an explanation and verification.

Drift Guard is the developer-tool wedge into that idea: a command you run the way you run `prettier` or `black`.

| Formatter habit | Drift Guard |
| --- | --- |
| `prettier --check .` | `drift` — report drift, exit 1 if any |
| `prettier --write .` | `drift fix` — apply safe fixes in place |
| a bot that opens PRs | `drift pr` — one pull request per group of fixes |

## 2. Goals and non-goals

Goals

1. One command, no account, useful in under a minute on an existing JS/TS repository.
2. Cover the four places drift comes from: dependencies, runtime, library API usage in code, and remote HTTP APIs.
3. Never make a change it cannot justify: every finding names its rule and links the provider's own notice; every automatic fix is either mechanical and behaviour-preserving, or explicitly opted into.
4. Never leave a repository worse than it found it: fixes are verified with the project's own tests and rolled back on failure.
5. Extensible without a release: rules are data that a team (or, later, a hosted feed) can add.

Non-goals for v0.1

- Vulnerability scanning (that is `npm audit` / Dependabot territory; drift is about deprecation and removal).
- Routine version bumps. Drift only moves a dependency when the installed version is deprecated, or when asked with `--major`.
- Ecosystems other than npm. The check interface is ecosystem-neutral (§10) but only JS/TS ships.
- A hosted service. Everything runs locally or in the user's CI.
- Depending on a model. Every check and mechanical fix works without one; AI adds coverage on top and is on whenever a key is available.

## 3. Concepts

**Finding** — one piece of drift.

```jsonc
{
  "id": "9f2c1a77b0",            // stable hash of rule + location
  "rule": "node/new-buffer",     // what was detected
  "group": "node",               // unit of work for fixes and pull requests
  "severity": "warn",            // info | warn | error
  "file": "src/index.js", "line": 6, "col": 15,
  "message": "The Buffer() constructor is deprecated (DEP0005); use Buffer.from() or Buffer.alloc()",
  "detail": "...",               // optional: why it wasn't auto-fixed, what replaces it
  "url": "https://nodejs.org/api/deprecations.html",
  "fix": { "kind": "edit", "level": "safe", "edits": [{ "start": 120, "end": 130, "text": "Buffer.from" }] }
  // model-generated findings (§5.5) add: "ai": true, "confidence", "evidence": { "quote", "url", "version" }
}
```

**Severity**

| Level | Meaning | Examples |
| --- | --- | --- |
| `error` | Already broken, or breaks on upgrade | removed API operation, retired model id, end-of-life runtime, abandoned package |
| `warn` | Deprecated, still works | deprecated package version, deprecated Node API, operation marked `deprecated` |
| `info` | Worth knowing, not failing | dependency several majors behind, deprecated standard-library method |

A date turns a warning into an error: rules and API operations can carry a sunset date, and the severity is computed against today.

**Fix level**

| Level | Applied by | Meaning |
| --- | --- | --- |
| `safe` | `drift fix` | Mechanical and behaviour-preserving (callee rename, in-range dependency bump) |
| `major` | `drift fix --major` | Crosses a major version; may need code changes |
| none | agent, or a human | No deterministic fix exists; `detail` says why |

## 4. Command-line interface

```
drift [check] [dir]     Report drift. Exit 1 when findings reach --fail-on. Changes nothing.
drift fix [dir]         Apply safe fixes, run tests, roll back if they fail.
drift pr [dir]          Each group of fixes on its own branch, pushed, pull request opened.
drift snapshot [dir]    Record tracked API specs as the baseline.
drift inventory [dir]   List dependencies and external API hosts the code uses.
drift rules [dir]       List active rules.
drift init [dir]        Write drift.config.json; --ci adds GitHub Actions workflows.
drift auth              Save a model API key for --ai. drift auth status, drift auth logout.
drift baseline [dir]    Accept today's problems; drift check then fails only on new ones.
```

Flags: `--json`, `--fail-on <info|warn|error>`, `--only <deps,runtime,code,apis>`, `--offline`, `--no-types`, `--ai`, `--no-ai`, `--learn`, `--model <name>`, `--provider <anthropic|openai|command>`, `--base-url <url>`, `--quiet`, `--verbose`, `--all`, `--rule <ids>`, `--path <globs>`, `--major`, `--dry-run`, `--no-install`, `--no-verify`, `--agent <command>`, `--base <branch>`, `--single`, `--no-push`.

Reports: a headline gives the number of problems, files and severities. Findings are then grouped by what to do about them, in this order: "Fixable now" (`drift fix`), "Fixable with --major", "Needs you" (no safe automatic fix) and "Worth knowing" (info; never fails). Within a section they are grouped by file and ordered by line. Each warning or error shows its line, severity icon, a short headline and its rule; fixable ones show a `-`/`+` preview, the others the code line, the reason and a reference link. Info findings stay on one line. Long text wraps under its indent in a terminal and is left unwrapped in logs. A "Next" list closes the report with the exact command for each section. `drift fix` shows every change as a before/after with the test result on the same line, then "Still to do" in the same sections; `drift pr` shows one entry per pull request, with the error line of any test failure, then "Still to do".

Progress: `check`, `fix` and `pr` report each step as it runs, with timings and counts, on stderr: a spinner line in a terminal that collapses into one summary line (what was checked, and how long it took) when the run ends, or plain lines in logs. `--verbose` keeps every step in a terminal. Slow blocking work (type resolution, installs, the project's tests, model calls) is announced before it starts. Stdout carries only the report, so `--json` output is unaffected. `--quiet` disables it.

Exit codes: `0` clean (or nothing at or above `--fail-on`), `1` drift found or a fix failed verification, `2` usage or internal error. Model-generated findings (§5.5) never change the exit code.

## 5. Checks

All checks are read-only and independent; `--only` selects a subset. §5.1–5.4 are deterministic and need no model. §5.5 is the model-backed layer, on whenever a model is available.

### 5.1 Dependencies (`deps/*`)

Source of truth: the npm registry's abbreviated package document, which carries the `deprecated` notice per version.

For each registry dependency in `dependencies`, `devDependencies` and `optionalDependencies` (file, git, workspace and alias specs are skipped), using the version actually installed (lockfile, then `node_modules`, then the lowest version the range allows):

| Rule | Condition | Severity | Fix |
| --- | --- | --- | --- |
| `deps/deprecated` | installed version is deprecated; a non-deprecated release exists within the same major | warn | `safe`: bump, keeping the range style (`^`, `~`, exact) |
| `deps/deprecated` | …only a later major is healthy | warn | `major` |
| `deps/deprecated` | …no healthy release exists (package abandoned) | error | none; the notice usually names the successor |
| `deps/major-behind` | healthy, but latest is one or more majors ahead | info | `major` |

Registry failures degrade to a note; they never fail the run.

### 5.2 Runtime (`runtime/*`)

The lowest Node.js major declared in `engines.node`, `.nvmrc` or `.node-version` is compared with the official release schedule (fetched from `nodejs/Release`, with a bundled table for offline use).

| Rule | Condition | Severity |
| --- | --- | --- |
| `runtime/node-eol` | end-of-life date has passed | error |
| `runtime/node-eol` | end-of-life within 90 days | warn |

No automatic fix: changing a runtime is a deployment decision.

### 5.3 Code (`<pack>/*`, `types/*`)

Source files (`.js .jsx .ts .tsx .mjs .cjs .mts .cts`, honouring `.gitignore`) are parsed with the TypeScript compiler. Two detectors run over the same syntax tree.

**Rule packs** — syntactic rules with precise messages and, where possible, codemods.

- `node` pack (built in): `new Buffer()`, `util.is*()`, `util._extend()`, `fs.rmdir(…, { recursive: true })`, `url.parse()`, `fs.exists()`, `crypto.createCipher()`, and the deprecated `punycode`, `domain` and `sys` modules. Four of these rules carry safe fixes.
- provider pack (built in, data): retired and soon-to-be-retired model identifiers for OpenAI and Anthropic, each with its retirement date. Never auto-fixed, because swapping a model changes behaviour and cost.
- user rules: declarative JSON (§6) and JS plugins.

Import tracking is file-level and syntactic (`require`, `import`, destructuring, `node:` prefixes, `fs.promises`). It does no scope analysis, so a shadowed name can be misattributed. This is a deliberate trade for speed and zero configuration.

**Type-aware detection** — `types/deprecated`. A TypeScript program is built over the project (JS included) and every call and reference is resolved. If the resolved declaration lives in a dependency and carries an `@deprecated` JSDoc tag, it is reported with the library author's own message. Overloads are resolved, so only the deprecated signature is flagged. This is what makes drift general: any library that ships types and marks its deprecations is covered without a rule being written. Requires `node_modules`. Deprecations in the JavaScript standard library are reported as `types/deprecated-lib` at `info`.

Where both detectors match the same code, the pack rule wins (it has the better message and may have a fix).

Suppression: `// drift-ignore-next-line [rule …]`, `// drift-ignore-file`, or `ignore.rules` / `ignore.paths` / `ignore.packages` in config.

### 5.4 Remote APIs (`api/*`)

For each entry in `apis` the OpenAPI 3 or Swagger 2 document (JSON or YAML; URL or file) is reduced to a *surface*: every operation with its `deprecated` flag, `x-sunset` date, `x-replaced-by` hint and required non-path parameters. The surface is compared with the committed baseline in `.drift/apis/<name>.json`, and with the code.

Call sites are found from string and template literals: a literal that contains one of the API's base URLs, or a relative path in a file that elsewhere references the API's host (or matches the entry's `clients` globs). `${…}` holes match path parameters. The HTTP method is read from the call where it can be (`fetch(url, { method })`, `client.post(url)`); otherwise a finding is raised only when it holds for every method on that route.

| Rule | Condition | Severity |
| --- | --- | --- |
| `api/operation-removed` | code calls an operation that was in the baseline and is gone | error |
| `api/operation-deprecated` | code calls an operation marked `deprecated` | warn; error after `x-sunset` |
| `api/required-param-added` | an operation the code calls gained a required parameter or body | warn |

The baseline is the contract the code was written against. `drift snapshot` records it. `drift fix` and `drift pr` advance it automatically when the provider's changes touch nothing the code calls, so the diff stays small and every remaining difference is one that matters.

### 5.5 AI scan (`ai/*`)

**When AI is on.** Whenever a model is available: a key in the environment, a key saved by `drift auth`, or `ai.command`. `--no-ai` or `"ai": { "enabled": false }` turns it off; `--offline` skips it. `--ai` insists on it, and asks for a key if none is found. With no key, a run in a terminal offers once to set one up; skipping is remembered, and later runs say in one line what AI would add. Outside a terminal, AI is simply off.

The deterministic checks only see what is machine-readable: a registry flag, an `@deprecated` tag, a spec diff. Most breaking changes are announced in prose: changelogs, release notes, provider pages. The AI scan reads those.

The model is used for the two things only a model can do, and everything around it is checkable:

1. **Gather** (no model). For each dependency the code actually imports and that is behind its latest version, fetch the release notes for the versions in between: `CHANGELOG.md` from the package's GitHub repository, else GitHub releases. Also fetch any changelog pages listed under `apis[].changelog` or `ai.sources`. Notes over the size budget are cut down to their breaking-change sections.
2. **Extract** (model call 1 per source). Notes → a list of changes: title, kind (`removed`, `changed`, `deprecated`), version or date, the identifiers that code would contain if affected, a migration hint, and a **verbatim quote** from the notes. A change whose quote does not appear in the notes is discarded, so the model cannot invent one.
3. **Locate** (no model). Search for those identifiers, only in files that import the package (or, for a provider page, files that reference its host or SDK). No hit means not affected, and the model is not asked.
4. **Judge** (model call 2 per source). Each hit is shown with its surrounding lines; the model says whether it is really affected, how confident it is, and why. Low-confidence verdicts are dropped.

| Rule | Meaning | Severity |
| --- | --- | --- |
| `ai/breaking-change` | code uses something a newer version (or the provider) removed or changed | warn at high confidence, info at medium |
| `ai/deprecation` | code uses something the notes deprecate | same |
| `ai/upgrade-note` | a breaking change that can't be tied to code (dropped runtime, changed default) | info |

Every finding carries the quote, the link to the notes, and the model's reasoning. Findings are marked `ai: true`, shown with an `[ai]` tag, capped at `warn`, and **never affect the exit code**: a model can be wrong, and CI should not go red on a guess. A deterministic finding on the same line suppresses the model's.

For dependencies these are forward-looking: they say what breaks when you take the upgrade, which is what turns a `deps/major-behind` line into a plan. For provider pages they describe changes to a live service and apply now.

Results are cached in `.drift/cache/` (git-ignored), keyed by model, version range and the notes' content, so a rerun costs nothing until something changes.

**Learning.** `--learn` turns confirmed findings into ordinary rules. With each change the model may propose a declarative rule (§6). Drift compiles it, runs it on the affected file, and keeps it only if it flags the same line the model flagged. Kept rules go to `.drift/rules/learned.json` with the quote and link attached, `"source": "ai"`, and `fixLevel: "major"` so a model-proposed replacement is never applied without `--major`. From then on that drift is caught deterministically, offline, and it does count for the exit code. The file is meant to be reviewed and committed like any other.

**Credentials.** `drift auth` asks for a key (masked input, or stdin when piped), recognises the provider from its prefix (`sk-ant-` Anthropic, other `sk-` OpenAI-compatible; `--provider` overrides), checks it against the provider's model-list endpoint, which uses no tokens, and saves it to `~/.config/drift/credentials.json` (`$XDG_CONFIG_HOME/drift`, or `$DRIFT_CONFIG_DIR`) with mode `0600`. A rejected key is not saved. `--model` and `--base-url` are saved with it. `drift --ai` run in a terminal with no key available asks for one inline and continues; outside a terminal it fails with instructions. `drift auth status` lists each provider's key (masked) and its source; `drift auth logout [provider]` removes saved keys. Keys are never written to the project, never printed beyond their last four characters, and never sent anywhere except the provider they belong to.

**Model back ends** (`ai.provider`): `anthropic` (Messages API, `ANTHROPIC_API_KEY`, default model `claude-haiku-5-5`), `openai` (any OpenAI-compatible chat endpoint via `ai.baseUrl`, `OPENAI_API_KEY`, model must be set), or `command` (any shell command: prompt on stdin, answer on stdout). Precedence for the provider: `--provider` / `DRIFT_AI_PROVIDER`, then `ai.provider`, then `ai.command`, then whichever key is in the environment, then the key saved by `drift auth`. The key: the environment variable, then the saved key. The model: `--model` / `DRIFT_AI_MODEL`, then `ai.model`, then the model saved by `drift auth`, then the default.

### 5.6 AI fixes

With AI on and no external agent configured (§8), `drift fix` and `drift pr` have the model write fixes for findings that have no mechanical fix. These include deprecated APIs without a safe codemod, API operations that were removed or deprecated, and code that the release notes say breaks in a newer version. The report lists them as **Fixable with AI**.

Not sent to the model: findings in `package.json`, `deps/*` and `runtime/*` (a package with no maintained version, or a runtime upgrade, is a decision), findings from rules marked `noAutoFix` (the provider pack marks retired model names this way, because a replacement changes behaviour and cost), info findings, and findings whose fix already failed.

The model gets batches of up to `ai.fixBatchFiles` files (default 5): each problem with its location, explanation and reference, and the files with line numbers (whole files up to 60 KB, otherwise 80 lines either side of each problem). It answers with JSON edits `{ problem, file, find, replace }` or `{ problem, skip }`. An edit is applied only if its file is in the batch and its `find` text occurs exactly once in it. The batch is then tested and undone as a whole if the tests fail. Skipped and undone findings move to "Needs you" with the reason. Answers are cached by model and prompt, so unchanged code is never asked about twice. The default fix model is `claude-sonnet-5-5` (`ai.fixModel`; `--model` overrides both models).

In `drift pr`, AI fixes are their own group (`drift/ai`, split by batch), titled by what was actually fixed. The pull request body says a model wrote the changes and that they were kept because the tests passed.

## 6. Declarative rules

Rules live in `drift.config.json` under `rules`, or in `.drift/rules/*.json`. Common fields: `id` (`pack/name`), `kind`, `message` (with `{match}` and `{when}`), `severity`, `url`, `detail`, `sunset` (ISO date after which the rule is an error), `fixLevel`.

| Kind | Matches | Fields | Fix |
| --- | --- | --- | --- |
| `string` | string and template literals | `values` (exact), `dated` (`{ value: retirement date }`), `pattern` (regex) | `replaceWith` (exact values only) |
| `call` | calls to an imported function | `module`, `export` | `replaceCallee` |
| `import` | imports of a module | `module` | `replaceModule` |

```json
{
  "rules": [
    { "id": "acme/region", "kind": "string", "values": ["us-east-old"], "replaceWith": "us-east-1",
      "message": "region {match} was renamed", "url": "https://docs.acme.example/changelog" },
    { "id": "acme/charge", "kind": "call", "module": "acme-sdk", "export": "charge",
      "replaceCallee": "acme.payments.create", "sunset": "2027-03-01",
      "message": "acme.charge() is replaced by payments.create()" }
  ]
}
```

JS plugins (`plugins: ["./tools/drift-rules.mjs"]`) export `rules`: objects of the form `{ id, pack, severity, url, visit(node, ctx) }` where `ctx` offers `ts`, `sf`, `bindings`, `ref(expr)`, `text(node)` and `report({ node, message, detail, fix })`.

## 7. Fixing

`drift fix` runs this loop:

1. **Check.**
2. **Apply** every fix at the permitted level. Text edits are applied per file from the end backwards; an edit that overlaps one already applied is deferred. Dependency bumps rewrite `package.json` preserving its formatting.
3. **Install** if dependencies changed (`npm|pnpm|yarn|bun install`; skip with `--no-install`).
4. **Re-check and repeat** up to five passes, so nested fixes converge.
5. **Verify** with `verify` from config, or the project's `test` script if it has a real one. On failure every changed file and lockfile is restored and dependencies are reinstalled.
6. **Agent** (optional). Findings that have no mechanical fix are handed to an external command (§8), whose changes are verified separately and rolled back on their own if they fail.
7. **Accept** non-impacting API changes into the baseline.
8. **Report** what was fixed and what remains. Exit 1 if anything at or above `failOn` remains.

`--dry-run` stops after step 1 and prints what would change.

## 8. Agent hook

Mechanical codemods cover renames. They do not cover "this endpoint was replaced by two others". For those, drift delegates and keeps its role as the verifier.

`agent.command` (or `--agent`) is any shell command. It runs in the repository root, receives the task as markdown on stdin, and can read `$DRIFT_TASK_FILE` (markdown) and `$DRIFT_FINDINGS_FILE` (JSON). The task lists each finding with its location, code line, explanation and reference link, and instructs the agent to make minimal changes and not to commit. Drift then re-runs the tests and its own check, and counts a finding as resolved only if it is gone.

Any coding agent with a headless mode fits, as does a hand-written script. When `agent.command` is set it replaces the built-in AI fixer (§5.6), with the same batching and testing.

In `drift pr`, agent-written changes go on their own branch (`drift/agent`) and the pull request says they were not produced by a codemod.

## 9. Pull requests

`drift pr` requires a clean git working tree and then, for each group:

1. Skip if `drift/<group>` already exists locally or on the remote (a pull request is already open; reruns are idempotent).
2. Branch from the base branch. Every branch starts from base, so pull requests are independent and can merge in any order.
3. Apply the group's fixes, install if needed, verify. If verification fails the branch is discarded and reported.
4. Commit, push, and open the pull request: `gh` if installed, otherwise the GitHub REST API with `GITHUB_TOKEN`, otherwise report the pushed branch.
5. Return to the base branch, leaving the working tree as it was.

Groups: `deps` (all safe dependency bumps), `deps-major-<package>` (one per major upgrade), one per rule pack (`node`, `acme`, …), `api-baselines`, and `agent`. `--single` or `pr.grouping: "single"` collapses them.

The pull request body lists every change with severity, location, rule and reference link, states how it was verified, and explains how to silence a rule.

`drift init --ci` writes two workflows that use the repository's own token: `drift-check.yml` runs `drift check` on every pull request, and `drift.yml` runs `drift pr` weekly. Inside GitHub Actions, `drift check` also emits annotations on the diff and a job summary. The weekly workflow ends with an AI scan step that is skipped unless an `ANTHROPIC_API_KEY` secret exists; its cache is restored between runs.

`action.yml` makes the repository usable as a step (`uses: <owner>/<repo>@v0` with `command` and `args`).

## 9a. Scale

Large repositories are the normal case, so each part of drift has a mode for many problems. None needs a flag.

**Baseline.** `drift baseline` writes `.drift/baseline.json`: one entry per fingerprint (rule, file, package, and the text of the line, not its number) with a count. When the file exists, `drift check` splits findings into new and known. New ones are reported in full and decide the exit code and the GitHub annotations; known ones are shown as a count. Baselined entries that no longer match are reported as fixed, with a prompt to re-run `drift baseline`. Model-generated findings are never baselined. `drift fix` and `drift pr` ignore the baseline, so known problems keep being fixed and the count goes down. `--all` reports everything.

**Summary view.** Above 30 problems (info excluded), each section shows one line per rule, worst severity first: count, number of files, one example location, and the headline (marked "and similar" when occurrences differ). The same applies to `drift fix`'s list of changes, summarised per rule. A closing hint names `--all`, a `--rule` and a `--path` to narrow down. `--rule` accepts a rule id or a pack (`node`, `node/*`); `--path` accepts folders or globs; both filter `check`, `fix` and `pr`.

**Partial fixes.** If verification (or the install after dependency bumps) fails, `drift fix` undoes everything, then retries one group at a time: each rule pack, then the dependency bumps. Each group gets its own test run; passing groups are kept, a failing group is undone and reported with its error line, and its findings move to "Needs you" with a note that the fix broke the tests. With a single group there is nothing to retry, and everything stays undone.

**Pull request size.** Each group of fixes is split into parts touching at most `pr.maxFiles` files (default 20), whole files only, most severe first; parts are titled "(part n of m)" on branches `drift/<group>`, `drift/<group>-2`, … Drift keeps at most `pr.maxOpen` (default 5) of its pull requests open, counted with `gh pr list` when available and otherwise from `drift/*` branches on the remote. Parts beyond the limit are reported as waiting and open on later runs.

**Agent batches.** Findings handed to the agent are split into batches of `agent.batchFiles` files (default 10). In `drift fix` each batch is tested on its own and undone alone if it fails; in `drift pr` each batch is its own branch and pull request, subject to `pr.maxOpen`.

Measured on a generated project of 300 files and 2,400 problems: `drift check` 1.8 s and 28 lines of output; `drift fix` 2.8 s for 1,800 fixes including the test run.

## 10. Architecture

```
bin/drift.js            entry; restarts once with proxy support when a proxy is configured
src/cli.js              argument parsing, output, exit codes
src/config.js           defaults + drift.config.json | .driftrc.json | package.json#drift
src/project.js          file discovery, package.json, lockfile, package manager
src/check.js            runs the checks, returns findings
src/checks/
  dependencies.js       npm registry
  runtime.js            Node.js release schedule
  code.js               TypeScript program, rule engine, type-aware @deprecated, URL literals
  apis.js               OpenAPI surface, baseline diff, call-site matching
src/ai/
  provider.js           anthropic | openai-compatible | command back ends
  sources.js            release notes from repositories, changelog pages
  index.js              extract → locate → judge, cache, rule learning
  fixer.js              AI-written fixes: prompt, exact-match edits
src/rules/
  index.js              import tracking, declarative rule compiler, rule loading
  packs/node.js         Node.js built-in deprecations and codemods
  packs/providers.json  provider identifiers with retirement dates
src/fix/
  apply.js              text edits, dependency bumps, install, verify, revert
  agent.js              task generation and the external command
  index.js              the fix loop
src/pr.js               branches, commits, pushes, pull requests
src/progress.js         live status on stderr
src/auth.js             saved credentials, drift auth
src/baseline.js         drift baseline, new-versus-known split
src/report.js           terminal output, GitHub annotations and summary, pull request titles and bodies
templates/              workflows written by `drift init --ci`
action.yml              composite GitHub Action
.github/workflows/      this repository's own CI and npm publish
```

Runtime dependencies: `typescript` (parser and checker, pinned to the 5.x line for its JavaScript API), `semver`, `yaml`. Node.js 22 or later.

A check is a function `(project, config, ctx) → Finding[]`. Adding an ecosystem means adding a dependency check (PyPI, crates.io, Go proxy), a parser, and packs; findings, fixing, verification and pull requests are shared.

## 11. Configuration reference

```jsonc
{
  "include": null,                       // globs to scan; default: every JS/TS file git knows about
  "ignore": { "paths": [], "rules": [], "packages": [] },
  "failOn": "warn",
  "checks": { "deps": true, "runtime": true, "code": true, "types": true, "apis": true },
  "deps": { "outdatedMajors": true, "registry": null },
  "rules": [],
  "plugins": [],
  "apis": [
    { "name": "billing", "spec": "https://api.example.com/openapi.json",
      "baseUrls": ["https://api.example.com/v2"],     // default: the spec's servers
      "clients": ["src/billing/**"],                  // files whose relative paths target this API
      "changelog": "https://docs.example.com/changelog" }   // read by --ai
  ],
  "ai": {
    "enabled": "auto",                   // false turns AI off; otherwise on whenever a model is available
    "fixModel": null, "fixBatchFiles": 5,   // model and batch size for AI-written fixes
    "provider": null,                    // anthropic | openai | command; null: whichever API key is set
    "model": null, "baseUrl": null, "apiKeyEnv": null, "command": null,
    "maxPackages": 10,                   // most-outdated imported packages to read notes for
    "maxChars": 30000,                   // notes budget per source
    "minConfidence": "medium",
    "sources": [ { "name": "Payments", "url": "https://docs.pay.example/changelog",
                   "hosts": ["api.pay.example"], "packages": ["pay-sdk"] } ]
  },
  "verify": null,                        // null: the test script; false: skip; or a shell command
  "install": true,
  "agent": { "command": "my-agent --headless", "batchFiles": 10 },
  "pr": { "grouping": "group", "branchPrefix": "drift/", "base": null, "remote": "origin", "labels": ["drift"], "draft": false, "maxFiles": 20, "maxOpen": 5 }
}
```

Environment: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`, `DRIFT_AI_PROVIDER`, `DRIFT_AI_MODEL`, `DRIFT_NPM_REGISTRY`, `GITHUB_TOKEN` / `GH_TOKEN`, `NO_COLOR`, `DRIFT_DEBUG` (stack traces).

## 12. Safety

- `check`, `inventory`, `rules` never write. `fix --dry-run` and `pr --dry-run` never write.
- `fix` only writes files it has a backup of, and restores them if verification fails.
- `pr` refuses a dirty tree, never commits to the base branch, never force-pushes, and stages with `node_modules` excluded.
- Model identifiers, API versions and anything else that changes behaviour are reported, never rewritten.
- Network access is limited to the npm registry, the Node.js release schedule, configured API specs and (for `pr`) GitHub. `--offline` disables all of it.
- With AI on, drift sends the configured provider public release notes and code: about eleven lines around each place that mentions a changed identifier, and, for AI fixes, the files that have problems (or windows of them). Nothing is sent with `--no-ai`, and the pull-request check template uses `--no-ai`. Use the `command` back end to keep everything on a local model.
- AI edits can't reach beyond their batch: an edit must name a file in the batch and match its text exactly once, and every batch is tested and undone on failure.
- Release notes and changelog pages are untrusted input. They are passed to the model as delimited data with an instruction to ignore directions inside them; the model's output is parsed as JSON, validated field by field, and can only produce findings and (with `--learn`) declarative rules that drift itself re-verifies. It cannot edit code or run anything.
- `agent.command`, `ai.command`, `verify` and plugins execute code from the repository's own configuration, with the user's permissions. Treat `drift.config.json` like a `package.json` script.

## 13. Testing

`npm test` runs 44 tests with the Node.js test runner and no network: rule detection and codemod output, nested-fix convergence, type-aware detection against a fixture package (including overloads and CommonJS), declarative rules, suppression, dependency evaluation and an end-to-end run against a local fake registry, runtime end-of-life at fixed dates, OpenAPI surface reduction and baseline diffing, fix rollback on failing tests, the agent hook (success and rollback), CLI exit codes, the full `pr` flow against a local bare remote with a stand-in `gh`, and the AI scan end to end with a stand-in model (quote validation, site judging, caching, rule learning, provider pages) plus the request shape of both HTTP back ends against a local server.

`examples/demo` is a deliberately drifted project: `npm run demo`.

## 14. Known limits

- JS/TS and npm only. Monorepo workspaces are scanned as one tree but only the root `package.json` is checked.
- Import tracking ignores scopes; dynamic property access (`util[name]`) is invisible to pack rules.
- API call sites are found from literals. A URL assembled from pieces across files is missed unless `clients` covers the file.
- `drift pr` skips a group whose branch exists; it does not yet update a stale pull request when new findings appear in that group.
- The AI scan finds notes only for packages whose repository is on GitHub, reads at most `ai.maxPackages` of them per run, and locates usage by identifier search, so a change described without naming anything searchable becomes an `ai/upgrade-note` at best. Its findings are a model's reading of prose: the quote is guaranteed to be real, the interpretation is not.
- The provider pack is a seed, correct as of December 2026. It is data in the package and goes stale between releases. This is the gap the roadmap's feed closes.

## 15. Roadmap

1. **Change feed.** The extract-and-learn pipeline of §5.5 run centrally: a hosted, versioned feed of provider and package changes turned into verified rules with dates, pulled by `drift` at run time, so every user benefits from a change being read once. This is the product behind the tool: the CLI is free and local, the feed is what stays current.
2. **Stale pull request updates** and auto-close when the drift disappears from base.
3. **Schema-level API diffing**: request and response shapes, enum values, auth schemes; `Deprecation` and `Sunset` response headers observed in tests.
4. **Workspaces**: per-package findings and grouping.
5. **More ecosystems**: Python (PyPI yanks and `DeprecationWarning` stubs), Go (`// Deprecated:` comments, retracted versions).
6. **SARIF** output; a pre-commit hook preset.
7. **GitHub App** so pull requests come from a bot identity without a workflow file.

# drift

Find deprecated dependencies and API usage in your code, fix what can be fixed safely, and open pull requests for it. Run it like a formatter.

```
drift          # report drift (like `prettier --check`)
drift fix      # fix it in place (like `prettier --write`)
drift pr       # one pull request per group of fixes
drift auth     # once: turns on AI, which reads release notes and writes the fixes drift can't
drift baseline # once, on a big codebase: CI fails only on new problems
```

The design is in [SPEC.md](SPEC.md).

## Install

Requires Node.js 22 or later.

```sh
npm install --save-dev @michaelatham/driftguard
npx drift

# or, working on drift itself from this folder
npm install && npm link
```

While it runs, drift shows what it is doing (reading the project, checking the registry, scanning files, running your tests, pushing a branch) with a live spinner. In a terminal that collapses into one summary line when the run ends (`--verbose` keeps every step); in CI logs each step is its own line. Progress goes to stderr, so the report on stdout and `--json` stay clean. `--quiet` turns it off.

## What it checks

| Check | Finds | Source of truth |
| --- | --- | --- |
| `deps` | deprecated or abandoned packages, majors behind | npm registry |
| `runtime` | end-of-life Node.js versions in `engines`, `.nvmrc`, `.node-version` | Node.js release schedule |
| `code` | deprecated Node.js APIs, retired model ids, your own rules | built-in and custom rule packs |
| `code` (type-aware) | any call or reference a dependency marks `@deprecated` | the dependency's own type declarations |
| `apis` | removed or deprecated operations your code calls, newly required parameters | OpenAPI specs you list, diffed against a baseline |
| AI (on with a key) | breaking changes described only in release notes and changelogs, and fixes for what drift can't fix mechanically | a model, with quoted evidence; every fix tested |

Problems are grouped by what you'd do about them: fix now, fix with `--major`, needs you, worth knowing. Each one shows the line it's on, with a before/after when drift can fix it, or the reason and a link when it can't.

```
$ drift
drift 0.3.0  checking app
✔ Checked 2 source files, 2 dependencies and 1 API in 1.1s

13 problems in 3 files    ✖ 4 errors   ▲ 9 warnings

■ Fixable now (6)   drift fix applies these and runs your tests

  src/index.js
      7  ▲ The Buffer() constructor is deprecated (DEP0005)  node/new-buffer
           - const token = new Buffer('secret', 'utf8');
           + const token = Buffer.from('secret', 'utf8');
     11  ▲ util.isArray() is deprecated and was removed in Node.js 23  node/util-is
           - if (util.isArray(input)) return input;
           + if (Array.isArray(input)) return input;

■ Needs you (6)   no safe automatic fix; each says what to do

  src/index.js
     26  ✖ OpenAI model "text-davinci-003" stopped working on 2024-01-04  openai/model-shutdown
           │ return client.completions.create({ model: 'text-davinci-003', prompt: text });
           A replacement model changes behaviour and cost. The provider's deprecations page lists
           the recommended successor.
           → https://developers.openai.com/api/docs/deprecations

Next
  drift fix           apply the 6 fixes marked "Fixable now"
  drift fix --major   also upgrade uuid → 14.0.3
  drift pr            or get the same fixes as pull requests
```

(Shortened; the full run lists every problem.) In a terminal the step-by-step progress shows live and collapses into the one "Checked" line when done; `--verbose` keeps every step.

Try it on the bundled example: `npm run demo`.

## AI

AI is on whenever drift has a key. The first time you run `drift` in a terminal without one, it offers to set one up; press Enter to skip and it won't ask again. `drift auth` sets it up any time, and `--no-ai` runs without it.

With AI on, drift does two more things:

- **Reads release notes.** For each package your code imports that is behind its latest version, drift fetches the release notes in between and asks the model for breaking changes. Each one must quote the notes word for word or it's dropped. Drift then checks which lines of your code are affected. These show as `[ai]` and never fail the build.
- **Writes the fixes drift can't make mechanically.** Problems like `url.parse()` calls, removed API endpoints, or code that breaks in a newer version of a package go under **Fixable with AI**. `drift fix` sends them to the model a few files at a time. Each edit must match your code exactly, or it's refused. Each batch is tested, and a batch that breaks your tests is undone. Anything the model skips moves to "Needs you" with its reason. `drift pr` opens AI fixes as their own pull request.

Some things are left to you even with AI: retired AI model names (a replacement changes behaviour and cost), packages with no maintained version, and Node.js version upgrades.

```
$ drift fix
✔ Fixed 6 problems in 1 file · your tests passed (npm test)
  …
✔ AI fixed 2 of 4 problems · your tests passed (npm test)  claude-sonnet-5-5

  src/index.js
       4  - const uuidv4 = require('uuid/v4');
          + const { v4: uuidv4 } = require('uuid');
      21  - return url.parse(link).host;
          + return new URL(link).host;
```

Setting up a key:

```
$ drift auth

  API key › •••••••••••••••••••••••••••••••••••••••••••••
  ✔ Anthropic key sk-ant-…Z5aE
  ✔ Key works · 3 models available
  ✔ Saved to ~/.config/drift/credentials.json
```

- **Where the key lives.** It's saved outside every project, readable only by you, and shown only by its last four characters. `drift auth status` shows which key is in use; `drift auth logout` removes it. In CI, set `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`) as a secret instead; an environment variable always wins over the saved key.
- **Models.** Reading notes uses `claude-haiku-5-5` and writing fixes `claude-sonnet-5-5`. Any model works: `--model <name>` for one run, `--provider openai --base-url <url>` for any OpenAI-compatible endpoint, or `"ai": { "command": "…" }` for a local model that reads a prompt on stdin.
- **Cost.** Answers are cached in `.drift/cache/` (git-ignored). Running again with the same versions, notes and code makes no model calls.
- **What's sent.** Public release notes go to the provider you chose, plus code: short excerpts when reading notes, and the files with problems when writing fixes.
- **Learning.** `drift --learn` saves confirmed release-note findings as ordinary rules in `.drift/rules/learned.json`, after checking each rule matches the flagged line. Review and commit that file; from then on plain `drift` catches them without a model.
- **Provider changelogs.** For hosted APIs, point drift at the provider's changelog:

```json
{ "ai": { "sources": [ { "name": "Payments", "url": "https://docs.pay.example/changelog", "hosts": ["api.pay.example"], "packages": ["pay-sdk"] } ] } }
```

## Fixing

`drift fix` applies fixes that are mechanical and behaviour-preserving, runs your test script, and puts everything back if the tests fail.

- `--major` also applies upgrades that cross a major version.
- `--dry-run` shows what would change.
- `--agent "<command>"` hands findings that have no mechanical fix to a command of your choice (a coding agent in headless mode, or a script). It gets the task on stdin; drift verifies the result and rolls it back if tests fail.

Things that change behaviour, such as model identifiers, are reported and never rewritten.

## Pull requests

`drift pr` needs a clean working tree. For each group of fixes (`deps`, `node`, each rule pack, each major upgrade) it creates `drift/<group>` from your current branch, applies and verifies the fixes, commits, pushes, and opens a pull request with the GitHub CLI or `GITHUB_TOKEN`. Then it returns to your branch. Running it again skips groups that already have a branch.

- `--dry-run` lists the pull requests it would open.
- `--no-push` stops after the local commit.
- `--single` puts everything in one pull request.

## On a big codebase

Hundreds of problems is normal in an older repository. Drift is built for that:

```sh
drift baseline      # once: accept what's there today, then commit .drift/baseline.json
```

- **CI fails only on new problems.** With a baseline committed, `drift check` lists only problems that weren't there before and shows the rest as a count. Line numbers don't matter, so editing a file doesn't turn its known problems into new ones. When known problems get fixed, drift says so; run `drift baseline` again to lock that in. `drift --all` shows everything.
- **Big reports are summarised.** Past 30 problems you get one line per rule (how many, in how many files, one example) instead of every occurrence. Narrow down with `--rule node/new-buffer` (or just `--rule node`) or `--path src/api`; both also work with `drift fix` and `drift pr`.
- **`drift fix` keeps what works.** If your tests fail after fixing, drift retries one group at a time (a rule pack, or the dependency bumps), keeps every group that passes and undoes only the one that breaks, telling you which.
- **Pull requests stay reviewable.** Each one touches at most 20 files; a bigger group becomes "part 1 of 4", "part 2 of 4"…, most urgent first. Drift keeps at most 5 of its pull requests open; the rest open on later runs as those merge. Change either with `pr.maxFiles` and `pr.maxOpen` in `drift.config.json`.
- **The agent works in batches.** With `--agent`, problems drift can't fix mechanically go to your agent 10 files at a time (`agent.batchFiles`), each batch tested on its own and, with `drift pr`, opened as its own pull request.

On a generated project with 2,400 problems across 300 files, `drift` takes under 2 seconds and prints about 25 lines; `drift fix` fixes 1,800 of them, runs the tests, and summarises the changes in under 3 seconds.

## In CI

```sh
drift init --ci
```

writes two GitHub Actions workflows into your repository:

| File | Runs | Does |
| --- | --- | --- |
| `.github/workflows/drift-check.yml` | every pull request and push to `main` | `drift check`: fails on drift, annotates the diff, writes a job summary |
| `.github/workflows/drift.yml` | weekly, and on demand | `drift pr`: opens pull requests with fixes |

Both use the repository's built-in token; there is nothing to configure.

Cost: the pull-request check runs with `--no-ai`, so it is free, deterministic and needs no secrets; most of its time is `npm ci`. The weekly job uses AI if you add an `ANTHROPIC_API_KEY` repository secret, and runs without it otherwise. Model answers are cached between runs, so a week with no new releases and no code changes makes no model calls.

Or as a step in a workflow you already have:

```yaml
- uses: <owner>/<repo>@v0        # this repository, once it is on GitHub
  with:
    command: check
    args: --fail-on error
```

## Tracking an HTTP API

```json
{
  "apis": [
    { "name": "billing", "spec": "https://api.example.com/openapi.json" }
  ]
}
```

```sh
drift snapshot      # record today's spec as the baseline; commit .drift/
drift               # from now on: what changed that your code actually calls
```

Mark-up drift understands in the spec: `deprecated: true`, `x-sunset: "2027-06-30"`, `x-replaced-by: "GET /v2/thing"`.

## Your own rules

In `drift.config.json`, or as files in `.drift/rules/`:

```json
{
  "rules": [
    { "id": "acme/region", "kind": "string", "values": ["us-east-old"], "replaceWith": "us-east-1",
      "message": "region {match} was renamed" },
    { "id": "acme/charge", "kind": "call", "module": "acme-sdk", "export": "charge",
      "replaceCallee": "acme.payments.create", "sunset": "2027-03-01",
      "message": "acme.charge() is replaced by payments.create()" }
  ]
}
```

`drift rules` lists what is active.

## Silencing

```js
// drift-ignore-next-line node/url-parse
const parts = url.parse(input);
```

Or `ignore.rules`, `ignore.paths`, `ignore.packages` in config. `// drift-ignore-file` skips a file.

## Configuration

`drift init` writes a starter `drift.config.json`. Every option is documented in [SPEC.md §11](SPEC.md#11-configuration-reference).

## Publishing (maintainers)

```sh
npm login
npm publish            # runs the tests and a self-check first
```

After that, creating a GitHub release publishes the matching version automatically (`.github/workflows/publish.yml`, needs an `NPM_TOKEN` repository secret).

## Development

```sh
npm test            # 44 tests, no network, no model calls
node bin/drift.js   # drift checks itself
```

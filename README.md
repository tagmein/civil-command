# civil-command

A lightweight, zero-dependency project management, live scripting, and communication workspace built in the browser on **FieldScript** (`*.fs`) — a small custom async S-expression-inspired language.

---

## Features

- **Multi-lane workspace** — Open, create, rename, and close side-by-side lanes inside a floating, auto-expanding workspace wrapper.
- **URL-synced state** — Open lane IDs are reflected directly in the URL pathname (`/<lane-id-1>/<lane-id-2>`), supporting page reloads and browser Back/Forward navigation via `popstate`.
- **Per-lane live FieldScript notebooks** — Every lane includes `Source` | `Input` | `Scope` tabs directly above its contents:
  - **Source** *(default)* — Numbered, line-by-line FieldScript notebook with live top-to-bottom evaluation on every keystroke, inline JSON previews, per-line syntax/runtime error reporting (with filename, line, column, and source snippet), keyboard-friendly editing (`Enter` inserts a line below, `+` appends, `+ Import` adds a cross-lane import line with a Scope browser picker instead of raw input, `×` removes, multi-line paste splits across rows), and automatic persistence under `<lane-id>.script`.
  - **Cross-lane imports** — Dedicated import lines (`; to <name> !importLane <lane-id> <path...>`) render an inline alias + picker control instead of a raw line input, await completion of the source lane until idle, let you pick any value from that lane's final Scope browser under the same or a custom name, detect cycles, and automatically re-evaluate when the upstream lane finishes running.
  - **Input** — Table of assumed primitive scope variables (`string`, `number`, `boolean`, `null`, `undefined`) persisted under `<lane-id>.inputs` and seeded into lane scope as typed function arguments without executing `Source` while editing inputs.
  - **Scope** — Multi-column Miller-column browser of the final total scope (everything reachable via `get`), running `Source` automatically when active so clicking an object reveals its properties in a new column and clicking a property reveals its formatted value.
- **Lane Data tables** — In the **Cell menu**, choose **Requested** to highlight a cell in blue when it’s ready to be filled out. Use the **is flagged Requested** column filter to find those cells, or choose **None** to clear the flag.
- **Open Lane modal** — Browse, filter (by title or UUID), re-open, and close any known lane stored in the persistent KV database (`Escape` or backdrop click to dismiss).
- **Configure Lane modal** — Each lane header has a gear icon aligned with the top controls to edit lane settings (currently editing lane Title with **Cancel** / **Save changes**, persisted to both the lane namespace and the known-lanes catalog).
- **Zero npm dependencies** — Native ES modules in the browser, a tiny Node.js HTTP server (`start`), and a built-in `node:test` test suite.

---

## Quick Start

### Prerequisites

- **Node.js** (v18+ recommended, with native ESM and `node:test`)
- A local KV HTTP service listening on `http://localhost:3333` for `/api/data` persistence (see [Persistence & Backend API](#persistence--backend-api))

### Run the App

```bash
./start
# or:
node start
```

Open [http://localhost:8080](http://localhost:8080) in your browser.

For remote deployments, see the [Nginx setup and performance verification guide](documentation/SETUP.md). Civil Command batches KV reads without changing the backend's split storage format.

### Local Configuration (`.env.local`)

Machine-specific server settings can be placed in a `.env.local` file next to `start` (one `KEY=value` per line, `#` comments and optional `export ` prefixes supported). Values already present in the process environment take precedence, so systemd `Environment=` entries and shell exports win over the file.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` / `CC_HOST` | all interfaces | Address for `server.listen`; use `127.0.0.1` to expose the app only on loopback. |
| `PORT` / `CC_PORT` | `8080` | HTTP listen port. |
| `CC_ALLOWED_HOSTS` | loopback hosts | Extra `Host`/`Origin` hosts accepted by the security boundary (comma-separated), e.g. a public reverse-proxy hostname. |
| `CC_DATA_BACKEND_URL` | `http://localhost:3333/?mode=disk` (or `http://localhost:3333/` when `CC_DISABLE_SESSION_DIRS=1`) | KV backend URL used by the `/api/data` proxy. |
| `CC_DISABLE_SESSION_DIRS` | `false` | Set to `1`/`true` when `civil-memory` runs in single-directory mode (only `?key=` supported): disables per-session directory selection/UI, blocks `/api/fs/*` and `basePath` overrides (`403`), and strips `mode`/`modeOptions.*` query params. |
| `CC_KEEP_ALIVE_TIMEOUT_MS` | Node default | HTTP keep-alive timeout; useful for long-lived SSE/WebSocket sessions. |
| `CC_HEADERS_TIMEOUT_MS` | Node default | Request header timeout; must exceed `CC_KEEP_ALIVE_TIMEOUT_MS`. |
| `CC_LISTEN_BACKLOG` | `511` | Listen backlog. |

A typical production `.env.local`:

```dotenv
HOST=127.0.0.1
PORT=8000
CC_ALLOWED_HOSTS=app.example.com
CC_DATA_BACKEND_URL=http://127.0.0.1:3333/?mode=disk
CC_KEEP_ALIVE_TIMEOUT_MS=130000
CC_HEADERS_TIMEOUT_MS=135000
CC_LISTEN_BACKLOG=2048
```

### Use `./cc` Against a Remote Host

The agent CLI works with the same KV and agent APIs as the browser app, so it can target a remote Civil Command origin with HTTP Basic or Bearer auth:

```bash
export CC_USER='agent@example.com' CC_PASSWORD='secret'
./cc sessions --host https://civil.example.com
./cc lane 'Bench 1' --host https://civil.example.com --session Scratch
./cc eval 'Bench 1' --host https://civil.example.com --session Scratch
```

- `--host <origin>` derives `<origin>/api/data?mode=disk` (a lane route path in the URL is ignored). Use `--url` for an explicit KV endpoint instead.
- `--user` / `--password` (or `CC_USER` / `CC_PASSWORD`) send HTTP Basic auth; `--token` (or `CC_TOKEN`) sends Bearer auth; credentials may also be embedded as `https://user:pass@host`.
- `--header 'Name: value'` adds custom headers and can be repeated.
- `--host`, `--url`, and credentials can be supplied via `CC_HOST`, `CC_DATA_URL`, `CC_USER`, `CC_PASSWORD`, and `CC_TOKEN`. `./cc mcp` uses the same settings.

### Run the Tests

```bash
./test
# or a single suite: ./test field.rails.test.mjs
```

---

## Architecture & Repository Map

| Path | Role |
| --- | --- |
| [index.html](index.html) | App entry point, dark workspace, tab, scope browser & modal CSS, initializes `field({ console, data, document, runLines, resolveScopeColumns, primitiveTypes, defaultValueForType, normalizePrimitiveType })` and loads `/src/main.fs`. |
| [start](start) | Zero-dependency Node.js HTTP server (`:8080` by default, configurable via `.env.local`); serves static files, proxies `/api/data` to the configured KV backend, and falls back to `index.html` for SPA lane routes. |
| [field.mjs](field.mjs) | FieldScript parser (`parse`), lexically-scoped async runtime (`field`), line-by-line notebook runner (`runLines`, `formatValue`), primitive input type helpers (`PRIMITIVE_TYPES`, `defaultValueForType`, `normalizePrimitiveType`), and scope browser introspection (`describeValue`, `listScopeEntries`, `resolveScopeColumns`). |
| [data.mjs](data.mjs) | Namespaced HTTP key-value client (`httpKV`) backed by `/api/data?mode=disk`. |
| [src/main.fs](src/main.fs) | Application bootstrap, base DOM table skeleton, `+ Lane` / `Open` controls, and module wiring. |
| [src/lane-control.fs](src/lane-control.fs) | Lane lifecycle manager (`mount`, `add`, `open`, `close`, `rename`, `configure`, `clear`, `sync`, `init`, `update-url`) and persistent known-lanes catalog (`load-catalog`, `register`, `list-known`). |
| [src/lane-notebook.fs](src/lane-notebook.fs) | Per-lane tabbed notebook UI (`Source` \| `Input` \| `Scope`), code lines & cross-lane import picker lines, live evaluator with idle tracking and run gating, renumbering, multi-line paste, and KV save/restore. |
| [src/lane-inputs.fs](src/lane-inputs.fs) | Per-lane `Input` tab table of assumed primitive scope variables persisted under `inputs` and seeded into lane execution scope. |
| [src/lane-scope.fs](src/lane-scope.fs) | Per-lane `Scope` tab multi-column Miller-column browser of everything reachable via `get` in the final total scope. |
| [src/lane-import-modal.fs](src/lane-import-modal.fs) | **Import from Lane** modal picker embedding the Scope browser of another lane's final idle state to assign a value under the same or a custom name. |
| [src/lane-modal.fs](src/lane-modal.fs) | Full-screen **Open Lane** modal for searching, opening, and closing saved lanes. |
| [src/lane-config-modal.fs](src/lane-config-modal.fs) | **Configure Lane** modal dialog opened by each lane's SVG gear button. |
| [field.fixtures.mjs](field.fixtures.mjs) | Shared test harness and runtime fixtures imported by the test suites. |
| [field.test.mjs](field.test.mjs), `field.*.test.mjs` | Unit and end-to-end integration test suites (`lanes`, `data`, `rails`, `sessions`, `deploy`, `story`) covering the parser, runtime, notebook evaluator, and all `.fs` modules. |
| [AGENTS.md](AGENTS.md) | Detailed FieldScript syntax reference, runtime semantics, and repository coding conventions. |

### Bootstrap Flow

1. [index.html](index.html) imports `field` and `runLines` from [field.mjs](field.mjs) and `data` from [data.mjs](data.mjs), then calls `main.load('/src/main.fs')`.
2. [src/main.fs](src/main.fs) builds the table layout (`+ Lane`, `Open`, lane header row, and lane body row), loads [src/lane-control.fs](src/lane-control.fs) and [src/lane-modal.fs](src/lane-modal.fs), and calls `!lane-control.init`.
3. [src/lane-control.fs](src/lane-control.fs) loads [src/lane-notebook.fs](src/lane-notebook.fs) and [src/lane-config-modal.fs](src/lane-config-modal.fs), subscribes to `popstate`, and mounts every lane ID present in `location.pathname`.
4. Each mounted lane loads its saved `title` and `script` lines from KV and immediately evaluates its notebook top-to-bottom.

---

## Persistence & Backend API

[data.mjs](data.mjs) exposes a namespaced HTTP KV client (`httpKV`) targeting `/api/data?mode=disk`. Requests are proxied by [start](start) to `http://localhost:3333/` with `/api/data` stripped from the path:

| Operation | HTTP Request | Behavior |
| --- | --- | --- |
| `get(key)` | `GET /api/data?mode=disk&key=<qualified>` | Returns response text, or `null` on HTTP `404`. |
| `set(key, value)` | `POST /api/data?mode=disk&key=<qualified>` | Persists string body under `<qualified>`. |
| `delete(key)` | `DELETE /api/data?mode=disk&key=<qualified>` | Deletes `<qualified>`. |
| `namespace(name)` | *(client-side)* | Returns a child KV client qualifying keys as `<prefix>.<key>`. |

### KV Key Schema

| Key | Format | Description |
| --- | --- | --- |
| `session` | string | Session value read during app bootstrap. |
| `lanes` | JSON object (`{ [id]: { id, title } }`) | Persistent catalog of all known lanes shown in the **Open Lane** modal. |
| `<lane-id>.title` | string | Display title for a specific lane. |
| `<lane-id>.script` | JSON array of strings | Saved lines of the lane's FieldScript notebook. |
| `<lane-id>.inputs` | JSON array of `{ name, type }` | Saved assumed primitive input variables for the lane. |

### URL Routing

- Open lanes are stored in the URL path as `/<lane-id-1>/<lane-id-2>/...`.
- Adding, opening, or closing a lane calls `history.pushState` via `lane-control.update-url`.
- Closing a lane removes it from the current view and URL while preserving its `<lane-id>.*` data and `lanes` catalog entry so it can be re-opened anytime from the **Open** modal.

---

## FieldScript Quick Reference

FieldScript (`*.fs`) is a small, async, lexically-scoped scripting language implemented in [field.mjs](field.mjs). For the full specification, see [AGENTS.md](AGENTS.md).

### Core Syntax

| Syntax | Meaning | Example |
| --- | --- | --- |
| `; cmd args...` | Eager autoblock command (closes at `\n`, `,`, `}`, `]`, `)`, or `-- `) | `; to count ; add $count 1` |
| `[ cmd args... ]` | Explicit eager command block (for inline sub-expressions or multiline calls) | `; set [ !data.get session ] state session` |
| `!obj.method args...` | Invoke autoblock (calls `obj.method(...args)` preserving `this`) | `!firstName.concat ' ' $lastName` |
| `( stmt1 stmt2 )` | Deferred async function (`will`), returns last non-comment expression | `; to greet ( ; to { name } $argv ; add 'Hi ' $name )` |
| `: expr` | Deferred autoblock shorthand for a trailing single-statement `( will )` | `{ $existing : $existing }` |
| `{ a b c }` | List literal (JS `Array`) | `{ alpha beta gamma }` |
| `$name` / `$a.b.c` | Variable or nested property lookup (`[ get a b c ]`) | `$scope.lanes.length`, `$argv.0` |
| `'...'` | Literal string (preserves spaces; supports `\\`, `\'`, `\n`, `\t`) | `'Hello, world'` |
| `-- text` | Line comment preserved in AST as a no-op node | `-- Updates browser URL` |
| `= template` | Compile-time line-expansion macro (`@1`, `@2`, `@N+`) terminated by bare `=` | See [src/main.fs](src/main.fs) |

### Notebook Examples

Inside a lane notebook, each input line is parsed with standard FieldScript syntax (each line provides the trailing `\n`):

```fs
; to firstName Ada
; to lastName Lovelace
!firstName.concat ' ' $lastName
```

Preview output by line:
1. `"Ada"`
2. `"Lovelace"`
3. `"Ada Lovelace"`

Bare multi-token lines without a leading `;`, `!`, or `[ ... ]` evaluate as JSON data arrays rather than invoking commands:

```fs
set foo bar
```

Preview output: `["set","foo","bar"]` (does **not** invoke `set`).

Each notebook runs top-to-bottom in a fresh runtime seeded with `console`, `data` (the lane's own KV namespace), `Math`, `JSON`, and `Date`:

```fs
; to input 5
; to output ; add 3 $input
!Math.max 2 $output
; object { input $input } { output $output }
```

### Runtime Highlights

- **Lexical scoping**: Loaded modules run in fresh child scopes (`Object.create(parentState)`), and every `will` function call gets its own isolated scope and `$argv` — preventing variable collisions across modules or concurrent `async` calls.
- **Destructuring**: `to` and `set` support flat, nested, slot-skipping (`null`/`undefined`), and trailing `...rest` list destructuring (e.g. `; to { id title } $argv`).
- **Control flow**: `match` (lazy branch evaluation), `condition`, `each` (async sequential iteration over any iterable), `while`, `and`, and `ternary`.
- **Objects & mutation**: `object { k v } ...` creates fresh objects; `assign target { k v } $obj ...` merges pairs and objects onto a target.
- **Introspection & error locations**: Compiled `will` functions expose their AST (including `--` comments) on `.ast`, and runtime errors include `(filename:line:col: source)` plus `err.fieldLocation`.

---

## Development & Code Style

- **JavaScript (`.mjs`)**: 1-space indentation, no semicolons, native ESM.
- **FieldScript (`.fs`)**: 1-space indentation for nested blocks; spaces inside delimiters (`{ a }`, `[ cmd ]`, `( ... )`); prefer `:` for single-statement trailing `( will )` blocks.
- **Paths**: Never commit machine-specific absolute filesystem paths; always use repo-relative paths.
- **Tests**: Run `./test` after changes (or `./test field.<suite>.test.mjs` for one suite). The suites cover parser edge cases, scoping, async concurrency, `runLines`, and full mock-DOM integration tests for all `.fs` modules.

---

## License

[MIT](LICENSE) © 2025-2026 TagMeIn

# Ensemble CLI

CLI for logging in, initializing, and pushing app definitions to the Ensemble cloud.

## Installation

```bash
npm install -g @ensembleui/cli
```

### Use the CLI

```bash
ensemble login
ensemble logout
ensemble token
ensemble init
ensemble push
ensemble pull
ensemble release
ensemble add
ensemble enable
ensemble test
ensemble analyze
ensemble update
```

## Commands

| Command            | Description                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `ensemble login`   | Log in to Ensemble (opens browser)                                                              |
| `ensemble logout`  | Log out and clear local auth session                                                            |
| `ensemble token`   | Print token for CI (set as `ENSEMBLE_TOKEN`); run `ensemble login` first                        |
| `ensemble init`    | Initialize or update `ensemble.config.json` in the project                                      |
| `ensemble push`    | Scan the app directory and push changes to the cloud (optionally syncs the app manifest to CDN) |
| `ensemble pull`    | Pull artifacts from the cloud and overwrite local files                                         |
| `ensemble release` | Manage releases (snapshots) of your app (interactive menu or subcommands)                       |
| `ensemble add`     | Add a new screen, widget, script, action, translation, or asset                                 |
| `ensemble enable`  | Enable starter modules (camera, location, google_maps, etc.) in a Flutter app                   |
| `ensemble test`    | Run declarative YAML tests in a Flutter starter project                                         |
| `ensemble analyze` | Analyze Ensemble app definitions locally without changing them                                  |
| `ensemble update`  | Update the CLI to the latest version                                                            |

### Options

- **global** — `--debug` — Print full debug information and stack traces. Can also be enabled with `DEBUG=1`.
- **login** — `--verbose` — Print auth config path
- **push** — `--app <alias>` — App alias / environment key from `ensemble.config.json` (default: `default`)
- **push** — `--verbose` — Write collected data, diff, bundle, and payload JSON files for debugging
- **push** — `--dry-run` — Show what would be pushed without sending anything to the cloud
- **push** — `-y, --yes` — Skip confirmation prompts and sync to CDN after a successful cloud push (useful for CI)
- **pull** — `--app <alias>` — App alias / environment key from `ensemble.config.json` (default: `default`)
- **pull** — `--verbose` — Write fetched cloud JSON to disk
- **pull** — `--dry-run` — Show what would change without modifying local files
- **pull** — `-y, --yes` — Skip confirmation prompt (overwrite without asking)
- **release create** — `--app <alias>` — App alias (default: `default`)
- **release create** — `-m, --message <msg>` — Release message (skips prompt)
- **release create** — `-y, --yes` — Skip message prompt (use empty message)
- **release create** — `--verbose` — Show full Firestore/Storage error response text (debugging)
- **release list** — `--app <alias>` — App alias (default: `default`)
- **release list** — `--limit <n>` — Maximum number of releases to show (default: 20)
- **release list** — `--json` — Print releases as machine-readable JSON (for scripts)
- **release use** — `--app <alias>` — App alias (default: `default`)
- **release use** — `--hash <hash>` — Non-interactive: use release by hash (printed by `release list`)

### `ensemble enable`

`ensemble enable` fetches the latest stable module tooling from [EnsembleUI/ensemble](https://github.com/EnsembleUI/ensemble) (latest GitHub release), caches it under `~/.ensemble/cache/modules_dir/<release-tag>/`, and runs module scripts against your starter project.

- **Interactive**

  ```bash
  ensemble enable
  ```

- **Direct**

  ```bash
  ensemble enable camera
  ensemble enable camera location
  ensemble enable google_maps platform=web webGoogleMapsApiKey=YOUR_KEY ensemble_version=1.2.40
  ensemble enable camera --project ./my-starter-app
  ```

- **Options**
  - `--project <path>` — Starter project root (default: auto-detect from current directory)
  - `--verbose` — Print dart commands
  - Module parameters use `key=value` (keys match cached `src/modules_scripts.ts` and `src/utility_scripts.ts`), or prompts in interactive mode

- **Notes**
  - Does not require `ensemble login`
  - Uses `fvm dart` when the project has `.fvmrc`
  - Checks GitHub for the latest release on each run; re-downloads only when the cached release tag differs (or cache is missing). Offline runs use the cached release.
  - After `pubspec.yaml` changes, run `flutter pub get`
  - Team architecture notes: [docs/ensemble-enable.md](docs/ensemble-enable.md)

### `ensemble test`

Run YAML tests in a Flutter starter project (starter root or `ensemble/apps/<app>`). Other flags pass through to the runner. See [docs/ensemble-test.md](docs/ensemble-test.md).

### `ensemble analyze`

Analyze YAML and JavaScript definitions without pushing or running the app. It works with built-in defaults; create `.ensemble-analyze.json` only to override rules or thresholds. Analysis is read-only unless you pass `--fix`.

```bash
ensemble analyze
ensemble analyze --format json
ensemble analyze --project ./my-app --baseline .ensemble-analyze-baseline.json
ensemble analyze --write-baseline .ensemble-analyze-baseline.json
ensemble analyze --fix
```

The JSON report is deterministic and contains relative source locations and stable rule IDs. JSON mode writes only the report to stdout. Exit codes are `0` when no blocking errors remain, `1` when errors are reported, and `2` when analyzer/configuration execution fails. Warnings and informational findings do not block by default.

JavaScript unused-variable lint is opt-in because Ensemble code frequently uses runtime-provided and cross-context names. Enable it with the `javascript/unused` rule if it suits the project.

The `javascript/unused-function` informational rule checks top-level functions in standalone scripts by default. It preserves names found elsewhere in the project, including in YAML and other scripts, and skips the check when dynamic global access or evaluation is detected. Functions in module-based scripts and functions containing API dispatch are also preserved. `--fix` removes the remaining unreferenced declarations. Disable this rule in `.ensemble-analyze.json` if the host calls script functions by name from outside the project.

The `javascript/duplicate` rule verifies matching JavaScript tokens and line breaks before reporting a clone. It ignores formatting and comments. `--fix` removes adjacent, identical top-level function declarations within the same standalone script, keeping the last declaration. It also extracts equivalent complete API response handlers across files, preferring a related JavaScript file already imported by every caller. When no suitable shared import is found, it uses `scripts/SharedLogic.js` and adds imports as needed. Related functions are identified by meaningful name and code terms. Known dependencies are passed explicitly. The runtime-global `ensemble` is accessed directly. Existing generated handlers are updated when their call sites can be safely matched. Extraction skips handlers with unknown dependencies, unsafe syntax, differing comments, or unsupported YAML layouts. Other matches require review because moving code between scripts or YAML blocks can change scope, execution order, and inputs.

The `api/ownership` rule identifies screen APIs used by a single reachable widget. With `--fix`, it moves the definition into that widget. APIs called by the screen, multiple widgets, or scripts stay on the screen. The fix also skips shared widget files, dynamic API dispatch, and definitions whose bindings cannot be resolved in the destination.

Example `.ensemble-analyze.json`:

```json
{
  "rules": {
    "javascript/undefined": "error",
    "javascript/unused": "warning",
    "widget/unused": false,
    "screen/unused": false,
    "script/unused": false,
    "action/unused": false,
    "api/unused": false,
    "asset/unused": false,
    "definition/size": { "severity": "warning", "threshold": 32768 }
  },
  "thresholds": {
    "duplicateLines": 10,
    "duplicateTokens": 60
  }
}
```

YAML and JavaScript files support targeted suppressions. Put a disable directive on the finding line, the preceding line for `disable-next-line`, or at the top of a file for `disable-file`; add `-- reason` to record why the finding is suppressed:

```yaml
# ensemble-analyze-disable-next-line reference/missing -- Loaded by the host app at runtime
```

Use `--baseline <file>` to report only findings absent from a committed baseline. `--write-baseline <file>` is the explicit operation that writes a baseline; it never modifies app definitions. Baselines contain finding fingerprints only, not source values.

`--fix` is an explicit file-writing operation. It first removes translation keys that have no statically detected app references from every locale, then attempts to translate missing keys only when the key is referenced by the app. It tries [`google-translate-api-x`](https://www.npmjs.com/package/google-translate-api-x) first and automatically falls back to [`bing-translate-api`](https://www.npmjs.com/package/bing-translate-api) if Google fails. Both providers require network access and use their public translation endpoints, which may be limited. When a network requires an HTTP proxy, set `HTTPS_PROXY` (or `HTTP_PROXY`) to the proxy URL; `--fix` routes both providers through it. If both providers fail, those translations are skipped, the missing-translation findings remain in the report, and analysis continues with other fixes. Newly translated entries are reported as `translation/review` findings with the provider in that run so they can be checked before shipping. It does not add marker comments, create locale files, or overwrite existing values. For dynamic translation references with a detectable namespace, keys in that namespace are preserved and considered for missing-locale translation; if a dynamic reference has no detectable scope, deletion is skipped to avoid removing keys that static analysis cannot trace.

`--fix` also removes declared widget or action inputs that have no detected references and unsupported widget or action arguments; when every input in a declaration or call is removed, it removes the entire `inputs` section. It preserves undeclared widget arguments that are statically consumed by the widget body. It removes statically unused widget and screen files before cleaning unused translation keys and adding missing translations. The screen check preserves screens referenced through statically traced navigation, configured app homes, and findings suppressed by the project. Unused scripts and actions remain in place and are reported as possible root cleanups for review because dynamically constructed references may not be visible to static analysis.

### `ensemble add`

`ensemble add` scaffolds common app artifacts in your project and updates `.manifest.json` when needed.

- **Supported kinds**
  - `screen`
  - `widget`
  - `script`
  - `action`
  - `translation`
  - `asset`

- **Usage**
  - Interactive (prompts for kind and name):

    ```bash
    ensemble add
    ```

  - Non-interactive:

    ```bash
    ensemble add screen Home
    ensemble add widget MyWidget
    ensemble add script myUtility
    ensemble add action ShowToast
    ensemble add translation en_US
    ensemble add asset ./logo.png
    ```

- **Naming rules**
  - Artifact names are normalized (trimmed, repeated whitespace collapsed).
  - Names **cannot contain spaces** in the final file name. If you pass a name with spaces, the CLI will suggest a version without spaces (for example, `\"My Screen\"` → `MyScreen`) and let you confirm in interactive mode.

- **Files created**
  - Screens: `screens/<Name>.yaml`
  - Widgets: `widgets/<Name>.yaml`
  - Actions: `actions/<Name>.yaml`
  - Scripts: `scripts/<Name>.js`
  - Translations: `translations/<Name>.yaml`
  - Assets: `assets/<FileName>`

- **Asset upload behavior**
  - `asset` expects a file path (not a generated scaffold name).
  - The file is copied to `assets/`, uploaded to Ensemble cloud, and `.env.config` is upserted:
    - `assets=<assetBaseUrl>` is added only if missing.
    - The cloud-provided env variable key/value is added (or updated).
  - The CLI prints the returned usage key so you can paste it directly in app definitions.

- **Manifest behavior**
  - For `widget`, `script`, `action`, and `translation`, `.manifest.json` is updated to include the new artifact.
  - Screens do not change `.manifest.json`.

## Usage

1. Log in: `ensemble login`
2. From your project root, run `ensemble init` and link an existing app
3. Run `ensemble push` to sync your local app (screens, widgets, scripts, etc.) with the cloud. Interactively you will be asked whether to sync the CDN manifest (for apps using `definitions.from: cdn`); with `-y` CDN sync runs automatically after a successful cloud push.
4. Optionally run `ensemble pull` to refresh local artifacts from the cloud when other collaborators change them

### Environment files

Config and secrets sync on `push`, `pull`, and `release use`:

- **Base**: `.env.config`, `.env.secrets` (shared defaults)
- **Per-alias** (non-default alias, or when both scoped files exist): `.env.config.<alias>`, `.env.secrets.<alias>`
- Default alias with only base files uses the base pair; other aliases never overwrite base on pull
- **Missing** local file → that side skipped on push (no cloud wipe)
- **Empty** local file → wipe cloud keys on that side (with confirmation)

Details: [docs/Env-config-aliases.md](docs/Env-config-aliases.md).

### Versions / releases (snapshots)

You can save and use snapshots of your app state in the cloud:

- **Create a release from local state:** After you have local changes you want to “tag”, run **`ensemble release create`** to save a snapshot (release) of the **current local app state** with an optional message.
- **List releases:** Run **`ensemble release list`** to see recent releases.
- **Use a release locally:** Run **`ensemble release use`** to choose a release and update **local files only** to that snapshot. Then run **`ensemble push`** to apply that state to the cloud.

When you run `ensemble release` **without a subcommand** in an interactive terminal, the CLI opens an interactive menu that lets you choose between **create**, **list**, and **use**. In non-interactive environments (e.g. CI), you must call an explicit subcommand such as `ensemble release list` or `ensemble release use --hash <hash>`.

### Exit codes

- `0` — Command completed successfully (including “Up to date. Nothing to push/pull.”).
- `1` — Error (e.g., not logged in, app not found, or no access).
- `130` — User cancelled an interactive confirmation (push/pull prompt).

### CI/CD

**Auth:** Set `ENSEMBLE_TOKEN` in your CI environment. To get the token:

1. On your machine, run `ensemble login` (browser) once.
2. Run `ensemble token` — it prints the token for CI.
3. Add that value as a secret in your CI (e.g. GitHub Actions → Settings → Secrets → `ENSEMBLE_TOKEN`).

If `ENSEMBLE_TOKEN` is not set, the CLI uses the global config from `ensemble login` (e.g. on your laptop).

**Non-interactive:** Use `-y` so push and pull do not prompt:

- `ensemble push -y` — Push without confirmation and sync to CDN after cloud upload.
- `ensemble pull -y` — Pull without confirmation.

Without `-y`, both commands refuse to run when not attached to a TTY and exit with code 1. Use `--dry-run` in a validation job to inspect changes without applying them. The project must already have `ensemble.config.json`.

> **Tip:** In CI, prefer `ensemble push --dry-run` / `ensemble pull --dry-run` in a validation job, and use `-y` only when you are ready to apply changes.

## Environment variables

For everyday use you do not need to set anything beyond what is described in [CI/CD](#cicd) (`ENSEMBLE_TOKEN` in automation).

**Optional:**

| Variable                          | Purpose                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ENSEMBLE_VERBOSE` / `VERBOSE`    | Truthy values (`1`, `true`, `yes`, `on`) enable verbose mode where supported.                                |
| `DEBUG`                           | Same idea as global `--debug` (truthy values as above).                                                      |
| `CI` / `ENSEMBLE_NO_UPDATE_CHECK` | Truthy values disable the startup “new version available” check (useful in CI or when you want a quiet run). |

Firebase project, auth URL, and API key are fixed for the published CLI (the API key is injected when the package is built). You only need to think about those when [developing the CLI](CONTRIBUTING.md#advanced-firebase-and-backend-configuration).

## Security considerations

- **Secrets and tokens**
  - `ENSEMBLE_TOKEN` (CI token) is a long-lived Firebase refresh token. Store it only in CI secret stores (e.g. GitHub Actions secrets), never in source control or logs.
  - The local auth file at `~/.ensemble/cli-config.json` contains ID tokens and refresh tokens for your user account. Anyone who can read this file can act as you in the CLI.
  - The CLI now writes `~/.ensemble/cli-config.json` with user-only permissions on POSIX systems (`0700` directory, `0600` file), but you should still treat it as sensitive.
- **Auth and authorization model**
  - Authentication is handled via browser sign-in to Ensemble (backed by Firebase). The CLI stores tokens locally and refreshes them via Firebase’s secure token API.
  - Authorization is enforced server-side using Firestore security rules and app-level roles (`write`/`owner`). The CLI passes your Firebase ID token as a Bearer token and does not make its own trust decisions beyond handling HTTP responses.
- **Local login callback**
  - The `ensemble login` flow uses a loopback HTTP callback on `127.0.0.1` with a short timeout and a random `state` value to bind the browser flow to the CLI.
  - Only complete login flows in a browser you trust on the same machine; untrusted local processes with full user access may still interfere, as with most loopback-based OAuth flows.
- **Shell and network usage**
  - All shell commands used by the CLI (`npm view`, `npm install -g`, `open`/`start`/`xdg-open`) are static string literals and must remain so to avoid shell injection.
  - Firestore/network debug hooks intentionally avoid logging Authorization headers or raw tokens; custom debug handlers must preserve this invariant.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development, tests, project layout, and the release workflow.

## License

MIT

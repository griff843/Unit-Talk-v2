---
name: windows-portability
description: Checklist for code and scripts that must run on Windows as well as Linux and macOS. Use when writing Node scripts, spawning processes, handling file paths, writing hooks, or when a test passes on Linux but fails on Windows.
category: implementation
---

# Windows portability checklist

Each item below caused a real failure in Agent-OS before PR #23 fixed it.

## Processes
- **Do not spawn `.cmd` shims without a shell.** `pnpm`, `npm`, `npx`, `tsx` are `.cmd` files on Windows, and Node refuses to spawn them without `shell` (CVE-2024-27980 hardening). Prefer `process.execPath` with the tool's JS entry (`process.env.npm_execpath` for pnpm, `node --import <file URL of tsx>` for tsx). Use `shell: process.platform === 'win32'` only as a fallback, with quoted args.
- **`node --import` needs a `file://` URL** for absolute paths on Windows (`pathToFileURL(p).href`). A bare `D:\...` fails with ERR_UNSUPPORTED_ESM_URL_SCHEME.
- **Package scripts run in cmd.exe.** No `rm -rf`, `mkdir -p`, `&&`-chained POSIX tools or `$VAR`. Move logic into a `.mjs` script using `fs.rmSync` / `fs.mkdirSync`.
- **Hooks should be Node, not bash.** Bash hooks need Git Bash on PATH and fail opaquely otherwise.
- **`tar` and absolute paths.** GNU tar reads `C:` as a remote host. Pass repo-relative forward-slash paths.

## Paths
- **Never compare paths as strings.** `git rev-parse --show-toplevel` prints `C:/Users/runneradmin/...`; `os.tmpdir()` and `process.cwd()` can return `C:\Users\RUNNER~1\...`. Canonicalize both with `fs.realpathSync.native` (Agent-OS: `canonicalizePath`, `isPathInside` from `@agent-os/core`).
- **Build expectations from resolved roots.** `path.resolve('/tmp/x')` is `D:\tmp\x` on Windows.
- **Decide the contract per field.** Internal filesystem paths stay native; paths written to JSON, manifests or packets are forward-slash on every platform.
- **Split command output on `/\r?\n/`.**

## Repository
- Add `.gitattributes` with `* text=auto eol=lf` so fixtures and packed artifacts match across platforms.
- Run CI on `windows-latest` for any repo used from a Windows workstation. On private repos run macOS weekly or on demand, since its minutes are billed at a higher multiplier.

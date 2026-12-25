# Branches

- Always work directly on `dev` and push changes once done. Never commit or push to `main`; releases go through a `dev` to `main` pull request with a regular merge commit.
- Do not change branch rules, required checks, or deployment restrictions unless asked.

# Versions

- Do not bump versions automatically; only bump when the user explicitly asks.
- When bumping, use `YY.M.N` (raise `N`, or restart at `1` in a new month) and update all manifests, `package-lock.json`, the `@serversentinel/contracts` pins, `server/src/buildInfo.ts`, `web/src/app/appConfig.ts`, `docker/Dockerfile`, and `CHANGELOG.md`. `npm run check:versions` verifies it.

# Checks

- Full checks: `npm test`, `npm run typecheck`, `npm run build`, `git diff --check`.
- One file: `npm --workspace server run test -- --run <path>`, or `web`.
- Also run `test:console` for console changes, `test:modules` for optional modules, and `test:mobile` or `test:overview` for layout. Unit tests cannot see those failures.
- `shared/` is published as `@serversentinel/contracts` and used as built output. If the import fails, build it.

# Demo

- Test with `SERVERSENTINEL_ENABLE_DEMO=true` and a separate `SERVERSENTINEL_DATA_DIR`, never with production data. Sign in as `demo` / `demo`; do not create accounts.
- If that login fails, demo startup is broken: report it.

# Writing

- Do not add documentation files. Comment only what the code cannot show, in one line.

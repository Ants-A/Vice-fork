# Repository guidance

- For each new feature, create a feature branch before implementation. Ask the user for permission before merging the completed branch into `main`. After merging, delete the feature branch.
- Run `./install.sh` after completing work to update the user’s installation.
- Commit each completed workpiece. Inspect the working tree first and keep unrelated user changes out of commits. Push completed changes to their branch; do not merge into `main` without the user's permission.
- Use subagents when available to delegate independent work or review, and coordinate their changes.
- Use Bun instead of npm for JavaScript dependency installation and project scripts. Install dependencies with `bun install --frozen-lockfile`.
- `rust-src/` contains the runtime, `ui-src/` contains the interface, and `legacy/python/` is a migration reference, not the current runtime.
- When changing the interface in `ui-src/`, run `bun run build` and include the resulting tracked assets in `vice/ui/`. The application serves those built files, so source changes alone do not update the UI.
- Run checks relevant to the change. For Rust, use `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, and appropriate tests, including `cargo test --locked --all-targets --no-default-features` when the headless configuration is affected. For UI changes, use `bun run typecheck` and relevant tests such as `bun run test:player`; run `bun run i18n:check` when changing translations. See `.github/workflows/tests.yml` for the full CI checks.
- Use the documented `VICE_CONFIG`, `VICE_DATA_DIR`, and `VICE_CACHE_DIR` overrides to isolate application state when tests or manual checks could write to it.
- Report verification limits: automated tests do not establish desktop, capture, compositor, or hardware compatibility. Note when relevant target-environment behavior could not be tested.

# Repository workflow

- Record notable changes under `Unreleased` in `CHANGELOG.md`, following Keep a
  Changelog 1.1.0. Use the applicable Added, Changed, Deprecated, Removed, Fixed,
  and Security categories; omit empty categories.
- For an explicitly requested release, move its entries to a dated `X.Y.Z`
  section, update comparison links, and synchronize `app/package.json` and the
  committed npm lockfile. MCP server version is read from the package metadata.
- The user has authorized publishing ordinary changes to `main` without asking
  again. Create or push release tags and publish releases only on an explicit
  release instruction. Deploy through the Cloud Build tag trigger.
- Work in a separate branch and worktree. Preserve existing user changes.
- Keep runtime credentials out of Git, build substitutions, and logs. The
  operator configures them manually on the function; deployments must preserve
  manually configured values.

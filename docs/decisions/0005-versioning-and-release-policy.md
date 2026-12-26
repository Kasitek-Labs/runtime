# ADR 0005: Versioning and release policy

> Status: accepted (updated 2026-12-26)

## Context

The repository publishes two public npm packages: `@kasitek/runtime` and the project scaffolder `create-kasitek-runtime`. Earlier pre-release notes described an unpublished `0.0.0` placeholder package; both packages are now at `0.1.0` and released from this repository together. Subsequent changes must not be shipped under an existing release version or tarball filename.

## Decision

### Public packages and version relationship

- `@kasitek/runtime` and `create-kasitek-runtime` are versioned and released in lockstep from the same `v<version>` git tag. For example, tag `v0.2.0` must match version `0.2.0` in both `package.json` files.
- The scaffolder template depends on the matching Runtime release line (`^<version>`). A release cannot ship a scaffolder that generates a project for a different version line.
- Release tags are `vMAJOR.MINOR.PATCH` using stable SemVer. The `0.0.0` placeholder cannot be tagged or released. Public prerelease channels are not provided.
- Release candidates use their intended stable package version and remain unpublished until an explicitly authorized release; registry publication is always a separate, approved action.

### Pre-1.0 increments

While the major version is `0`, the public contract is still stabilizing:

- a breaking public contract or behavior change bumps `MINOR` and resets `PATCH` to `0` (`0.1.x` → `0.2.0`);
- a backward-compatible feature also bumps `MINOR` (`0.1.0` → `0.2.0`);
- a backward-compatible fix bumps `PATCH` (`0.1.0` → `0.1.1`).

At `1.0.0` and later, standard SemVer applies: breaking changes bump `MAJOR`, backward-compatible features bump `MINOR`, and backward-compatible fixes bump `PATCH`. Every new public release gets a new package version, a new tag, and a new vendor filename in downstream repositories; published versions and tags are immutable and are never moved or overwritten.

### Changelog and release metadata

- `CHANGELOG.md` follows Keep a Changelog. Work in progress stays under `[Unreleased]`.
- Before tagging, the release change moves the intended notes into a dated heading `## [<version>] - YYYY-MM-DD` matching the package version.
- The release workflow validates the tag against the Runtime package name/version, the scaffolder package name/version, the template dependency, and the dated changelog entry before any publication.
- The release workflow reuses successful CI for the exact release commit. When no CI run exists for that commit, it runs the missing required verification once. It builds and packs the Runtime and scaffolder tarballs once, verifies the Runtime tarball and the packed scaffolder against the exact Runtime tarball, generates `SHA256SUMS.txt`, and publishes or attaches those same verified tarballs.
- Publication uses ordinary GitHub Actions jobs, npm provenance (`id-token: write` and the `NPM_TOKEN` secret), and existing passwordless OIDC where already configured. Missing credentials or registry errors fail clearly; a confirmed already-published version with matching integrity may be skipped on retry, while a different artifact or registry error fails.

## Consequences

- `pnpm verify` continues to work on any candidate change without publishing or requiring release credentials.
- New Runtime releases cannot reuse an old tag/version pair or ship changed bits under an older version; the changelog and downstream vendor filename advance with the version.
- The release process, dry run, retries, and manual Agents dependency/lockfile/checksum update procedure are documented in [`docs/release.md`](../release.md).

## Verification

- `pnpm verify` passes on the release commit.
- Local release rehearsal validates metadata, packs once, writes checksums, and verifies the tarball without registry writes.
- Negative controls reject wrong/malformed tags, package-version mismatches, stale scaffolder/template versions, and missing or undated changelog entries before publication.

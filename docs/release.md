# Releasing @kasitek/runtime and create-kasitek-runtime

This document covers release preparation and publication for the two packages in this repository. Publishing a new version, pushing tags, and updating downstream repositories remain explicit release actions; a local dry run never writes to a registry.

## Version and tag requirements

- Both `@kasitek/runtime` (`package.json`) and `create-kasitek-runtime` (`packages/create-kasitek-runtime/package.json`) share the same stable SemVer version and are released from the matching `v<version>` tag (see [ADR 0005](decisions/0005-versioning-and-release-policy.md)).
- `packages/create-kasitek-runtime/template/package.json` must depend on `@kasitek/runtime` with `^<version>`.
- `CHANGELOG.md` must contain a dated entry for that exact version: `## [<version>] - YYYY-MM-DD`.
- Before a new release, bump both package versions, the template dependency, and the changelog entry together in the release change. The new release uses a new tag and a new tarball/vendor filename; never reuse an existing version or move an existing tag.
- While the major version is `0`: breaking changes and backward-compatible features bump `MINOR` (reset `PATCH` to `0`); fixes bump `PATCH`. A published version can never be overwritten, so an incorrect artifact requires a new version.

`node scripts/release-validate.mjs --tag v<version>` enforces the tag, package versions, template dependency, and dated changelog entry without network access.

## Release workflow jobs

`.github/workflows/release.yml` runs on `v*` tag pushes and on manual dispatch with an explicit existing `tag` input plus optional `dry_run`. The dispatch inputs select the immutable tag commit; an unresolved or mismatched tag fails before any build or publication.

| Job | When | What it does |
|---|---|---|
| `prepare` | Tag push or manual dispatch | Resolves the requested tag to its commit, validates metadata and both package names/versions, requires successful `ci.yml` (`verify` and `bun-smoke`) for that exact commit, or runs the missing verification once if no CI run exists. Builds and packs the Runtime and scaffolder tarballs once into `release-artifacts/`, writes `SHA256SUMS.txt` for both, verifies the Runtime tarball with `scripts/verify-pack.mjs --tarball`, verifies the packed scaffolder generates and runs a project with `scripts/verify-create.mjs --runtime-tarball ... --create-tarball ...`, and uploads the verified artifact set for 7 days. |
| `publish-npm` | Non-dry-run release | Downloads the verified `@kasitek/runtime` tarball, checks `SHA256SUMS.txt`, requires `NPM_TOKEN`, distinguishes a confirmed missing version from registry errors, verifies matching name/version/integrity if the version is already published, and publishes only the verified tarball with `--provenance --access public`. |
| `publish-create` | Non-dry-run release, after `publish-npm` succeeds | Downloads the same verified artifact set, checks `SHA256SUMS.txt`, requires `NPM_TOKEN`, verifies the scaffolder tarball identity and registry name/version/integrity for `create-kasitek-runtime`, and publishes the verified scaffolder tarball with `--provenance --access public` when the version is confirmed missing. Waiting for `publish-npm` ensures a generated project's Runtime dependency is installable. |
| `github-release` | Non-dry-run release | Downloads the same verified Runtime and scaffolder tarballs plus `SHA256SUMS.txt`, verifies the manifest, and attaches both tarballs and the manifest to the GitHub Release for the resolved tag. |

Normal pull requests do not run the release workflow. Only `prepare` runs during `workflow_dispatch` with `dry_run: true`; publication jobs are skipped. Job timeouts are finite (`prepare` 45 minutes, publish jobs 15 minutes, GitHub release 10 minutes).

## Required credentials and repository configuration

- Repository secret `NPM_TOKEN` with publish rights for `@kasitek/runtime` and `create-kasitek-runtime`. Its presence is checked explicitly; a missing secret fails the publish job with a clear error.
- `id-token: write` on publication jobs for npm provenance OIDC. No other secrets are needed by the release workflow.
- The workflow uses the built-in `GITHUB_TOKEN` with `contents: read`/`write` as scoped per job and `actions: read` to query CI results and download artifacts.
- Verify actual npm credentials, provenance permission, and GitHub release permissions during the next explicitly authorized release; repository configuration alone does not prove them.

## Local release rehearsal (dry run, no registry writes)

Run from a clean checkout of the release source with Node 24 and pnpm 10:

```sh
pnpm install --frozen-lockfile
node scripts/release-validate.mjs --tag v<version>
node scripts/release-dry-run.mjs --tag v<version> --out /tmp/kasitek-runtime-release-<version>
```

`release-dry-run.mjs` validates the metadata, runs `pnpm build`, packs `@kasitek/runtime` and `create-kasitek-runtime` once into the chosen empty output directory, checksums both tarballs in `SHA256SUMS.txt`, writes `release-metadata.json`, runs the `scripts/verify-pack.mjs --tarball <runtime-tarball>` consumer/import check, and runs `scripts/verify-create.mjs --runtime-tarball <runtime-tarball> --create-tarball <create-tarball>` to confirm the packed scaffolder generates and runs a project against the exact Runtime tarball. It performs no npm or GitHub writes. `verify-create.mjs` also accepts one supplied tarball at a time and packs anything not supplied; with no options it preserves the original pack-both check. For a complete source check also run `pnpm verify` (which includes `verify:create` and `pack:verify`).

A manual workflow rehearsal can use **Run workflow** with an existing tag and `dry_run: true`; it stops after `prepare` and leaves the verified workflow artifact for inspection.

## Retry and failure handling

- Ordinary failed job retries are supported. Re-run only the failed job(s) from the workflow run, or dispatch the workflow with the same existing `tag` input (never a different tag or commit). All jobs resolve that tag to the same immutable commit and reuse the verified artifact.
- If a publication fails, inspect the job log; a missing credential, permission failure, network/registry error, or integrity mismatch is reported distinctly and does not fall back to publishing another version.
- A confirmed already-published version with matching registry name/version and tarball integrity is skipped on retry (`npm-version-state.mjs` prints the match). If the registry reports a different identity or integrity for the version, or the lookup itself fails, the job fails instead of overwriting or skipping; bump the version for new bits.
- If `prepare` reports that CI has not succeeded for the exact commit (running, queued, failed, or missing required jobs), let CI finish/fix it, then retry the release. When no CI run exists at all for that commit, `prepare` runs the required verification once.
- Do not move release tags, force-push tags, or republish existing versions. A failed GitHub release step can be retried on the same tag; the workflow verifies and attaches the same tarball and checksum manifest.

## Updating Agents after a Runtime release

After the authorized release publishes the new version, update the Agents repository manually in its own dependency-change PR (do not publish automatically from this repository):

1. Copy `kasitek-runtime-<version>.tgz` from the verified release artifact into `agents/vendor/kasitek-runtime-<version>.tgz` alongside the existing vendor files; keep the version in the filename.
2. In `agents/package.json`, update `"@kasitek/runtime": "file:vendor/kasitek-runtime-<version>.tgz"`.
3. Run `pnpm install` in `agents/` to update `pnpm-lock.yaml` so the dependency specifier, tarball path, and integrity hash resolve to the new artifact.
4. Update the pinned artifact checksum/path in `agents/scripts/check-memory-boundaries.mjs` (`dependency`, `file`, and `sha256` for `@kasitek/runtime`) using `sha256sum agents/vendor/kasitek-runtime-<version>.tgz`.
5. Run `pnpm check:memory-boundaries` and the relevant Agents integration tests against the new vendor artifact in the Agents PR; include lockfile/checksum changes in that same PR.

GitHub Release notes use the matching curated changelog entry saved as `RELEASE_NOTES.md` during packaging. Commit-generated notes do not replace that entry.

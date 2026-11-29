# gar-repin

For projects that install from Echo's npm registry through a Google Artifact Registry (GAR) remote repository.

Through GAR, Echo's registry shows each patched build as its own version, `<version>-echo.<N>` (Frontier builds: `<version>-echo.<N>.frntr.<M>`). The plain version is upstream's file, and the dist-tag `echo-<version>` names the build for your tenant. A normal install resolves the plain version. This script points the lockfile at the build instead.

It works the way lockfile generation does: the URL and hash come from the registry's metadata as listed, and nothing is downloaded. Only those two fields change. The version in the lockfile stays plain, so every dependency range still matches.

## Moving a project

1. **Create a new GAR remote repository** whose upstream is `https://npm-gar.echohq.com/artifactory/api/npm/npm` (or `npm-gar.echo.ai`), with the same Echo credentials as your current one.
   - Don't re-point the existing repository. GAR keeps every file it has cached forever, and yours holds Echo's builds under plain versions, which this view lists as upstream's.
   - Don't put the old and the new repository in the same GAR virtual repository: both list the same versions with different files.
2. **On a branch**, point the project's registry config (`.npmrc`, `.yarnrc.yml` or `bunfig.toml`) at the new repository and run the script with `--apply`. Install and test there.
3. **Merge the registry change and the lockfile together.** The lockfile now names the new repository's files, and an old lockfile does not install from it. CI needs read access and credentials for the new repository.

Until it merges, the old repository and the old lockfile keep working as they do today. To undo, revert the commit.

## Usage

Download the script (one file, no dependencies). Pin a release tag instead of `main` if you want a fixed version:

```bash
curl -fsSLO https://raw.githubusercontent.com/buildecho/onboarding-providers/main/gar-repin/gar-repin.mjs
```

Run it in the project directory, with Node 16 or newer (or `bun gar-repin.mjs`):

```bash
node gar-repin.mjs            # dry run: lists what would change
node gar-repin.mjs --apply    # rewrites the lockfile, keeps <lockfile>.repin-bak-<date>-<time>
```

Then install the way your CI does (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` / `--immutable`, `bun install --frozen-lockfile`) and commit the lockfile.

The version stays the same and only the file changes, so two package managers need a clean start once:

- **pnpm:** delete `node_modules` before installing. In a checkout that already has it, pnpm keeps the installed package (pnpm 9) or stops and asks (pnpm 10+).
- **bun:** run `bun pm cache rm` and delete `node_modules`. bun caches packages by name and version, so it keeps the old file otherwise, even with `--force`. In CI, don't restore a bun cache saved before the change.

npm and yarn pick up the new file on their own.

**Run it again whenever the lockfile changes.** `npm install <pkg>`, `npm update`, `yarn up`, Renovate or Dependabot resolve plain versions, which are upstream's files. Run it after Echo ships new builds too: it moves each version to the build the registry names, and an entry on a build that is no longer named goes back to the plain version. In CI, a dry run checks the lockfile: it exits 3 when there is something to change.

| Option | |
|---|---|
| `--apply` | Write the lockfile (default: dry run) |
| `--registry URL` | The GAR repository, `https://REGION-npm.pkg.dev/PROJECT/REPO`. Default: `$GAR_REGISTRY`, then `.yarnrc.yml`, `.yarnrc`, `bunfig.toml` or `.npmrc` |
| `--lockfile FILE` | Which lockfile, if there is more than one |
| `--no-yarn` | Yarn berry: don't run yarn to fill in the checksums |

| Exit status | |
|---|---|
| 0 | The lockfile is up to date, or was updated |
| 1 | Something failed, or some packages could not be checked (they are listed) |
| 2 | Bad usage or configuration |
| 3 | Dry run with changes to make |

Behind a company proxy, it uses `$HTTPS_PROXY` (and `$NO_PROXY`) like npm does. For a company certificate authority, set `$NODE_EXTRA_CA_CERTS` to its PEM file.

Credentials: `$GAR_TOKEN`; else the registry's entry in `.npmrc` (`_authToken`, `_auth`, `username`/`_password`), `.yarnrc.yml` (`npmAuthToken`, `npmAuthIdent`) or `bunfig.toml`; else `gcloud auth print-access-token`.

## What it changes

- A version with an Echo build: to the build the registry names.
- An entry on an Echo build the registry no longer names: back to the plain version.
- An entry that points at another repository on the same GAR host (your previous one): to this repository's file for the same version, but only when this repository has a file with the same hash. Every GAR repository in a region shares the host, so anything else (a private package, or an Echo build no longer listed) is reported and left as it is.
- A plain version whose hash is not this registry's (typically Echo's file from the old view, for a version that now has no Echo build of its own): to the registry's, which is upstream's file. These are listed as "upstream's file".
- A version the registry does not list at all is reported, not changed, and the exit status is 1.

If none of the project's packages has an Echo build listed, the script says so: check the GAR repository's upstream is `npm-gar`, since `npm.echohq.com` does not list them.

## Lockfiles

- `package-lock.json` / `npm-shrinkwrap.json`, lockfileVersion 2 and 3, including entries without a `resolved` URL (`omit-lockfile-registry-resolved`)
- `pnpm-lock.yaml`, lockfileVersion 6 and newer
- `yarn.lock`: classic, and berry. For berry, the script runs `yarn install --mode=update-lockfile` (through `corepack` when it is installed) afterwards to fill in the checksums, since yarn computes them from its own cache format. Projects that commit `.yarn/cache` (zero-installs) also need a full `yarn install` and a commit of the cache afterwards, or `yarn install --immutable --immutable-cache` fails; the script says so when it sees one.
- `bun.lock`, and bun's older binary `bun.lockb` (needs bun 1.2+ on the PATH). The script reads it through bun's own text conversion, made in a scratch copy. With `--apply` it writes `bun.lock`, which bun then uses, and keeps `bun.lockb` as the backup.

## Left alone

- Packages from another registry (counted in the output), and scopes with their own registry in `.npmrc` (`@scope:registry=`) or `.yarnrc.yml` (`npmScopes`), including another repository on the same GAR host.
- Plain versions with no Echo build, whose hash already matches.

## Known limits

- The version in the lockfile stays plain, so `npm audit` and lockfile scanners still report the CVEs Echo's build fixes.
- Yarn berry keeps its own checksums, not npm's hashes, so the hash check above does not apply to it; a mismatch shows up as a checksum error on install.

## Safety

- Nothing is written without `--apply`, and a dated backup is kept.
- The script refuses to save if the set of package versions would change.
- For yarn berry, it restores the lockfile if yarn fails, or if yarn changes any version while filling in checksums.

## Tests

```bash
node --test gar-repin/test/gar-repin.test.mjs
```

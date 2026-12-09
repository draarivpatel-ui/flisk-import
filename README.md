# flisk import

Import the services in a repo's Compose file into [Flisk](https://github.com/flisk-sh/flisk) as `service.json` files, or register the repo's own Tiltfile so `flisk up` runs it. This is the Compose first tier of flisk-sh/flisk#511.

## Quick start

The package ships its own `flisk-import` bin, so you do not need the core `flisk` CLI to try it. From a folder with a root Compose file:

```bash
npx flisk-import . --dry-run     # npm
bunx flisk-import . --dry-run    # or Bun
```

Without `--file`, the root file is selected in Docker Compose's order: `compose.yaml`, `compose.yml`, `docker-compose.yml`, then `docker-compose.yaml`. When more than one exists, the highest-precedence file is read and the rest are named in the plan. Pass `--file <path>` for another filename or a file in a subdirectory; the path is resolved inside the selected project directory and cannot leave it:

```bash
npx flisk-import . --file deploy/compose.prod.yml --dry-run
```

For a one-service Compose file using `node:22-alpine` and port `3000`, the plan starts like this:

```text
Found 1 service(s) and 0 job(s) in /work/demo
Read only: docker-compose.yml. Lines below name what was not translated.

  .flisk/project.json  [create Flisk project]
```

For a service with extra ports, mounts, a profile and a dependency, the service block shows what will be written, not only what was dropped: image or build context, port and extra ports, volumes and bind mounts, healthcheck path and command, dependencies with conditions, profiles, and environment split into committed params and required secrets. For example:

```text
  web  (service)
    from:      docker-compose.yml [compose]
    image:     node:22-alpine
    port:      3000 (from Compose)
    extraPorts: 9229->9229/tcp
    proxy:     routed through Traefik
    volumes:   ./web:/app (bind, read-only, written as ../../../web), web-data:/data (named, docker name demo_web-data)
    health:    /health
    healthcheck: ["curl","-f","http://localhost:3000/health"] (interval 5s, timeout 3s, retries 12)
    depends:   db (service_healthy)
    profiles:  debug
    env:       NODE_ENV, SECRET_TOKEN (committed params: NODE_ENV; required secrets: SECRET_TOKEN)
    write:     services/demo/web/service.json  [create]
```

Drop `--dry-run` to plan and confirm the writes, or add `--yes` to write the `service.json` files and project setup without a prompt.

If you already have the core `flisk` CLI, the same importer is available as:

```bash
flisk import . --dry-run     # plan only
flisk import .               # plan, then ask before writing
flisk import . --yes         # write service.json files and project setup
```

## What to expect

- **Reads one project:** one Compose file, selected with `--file <path>` or by Docker Compose's root-file precedence (`compose.yaml`, `compose.yml`, `docker-compose.yml`, `docker-compose.yaml`), through `docker compose config --no-interpolate --no-env-resolution --no-path-resolution` when docker compose is installed, so `include:`, `extends` and anchors are resolved as `docker compose up` resolves them (wger keeps db, cache and powersync in `services/*.yaml`), `${VAR}` templates stay as written, and an included file's paths stay relative to its own folder. Without docker compose (or with `FLISK_IMPORT_DOCKER=0`) the file is read as YAML, and the plan says when that leaves `include` or `extends` unresolved. Not override files, Dockerfiles on their own, `package.json`, or Procfiles.
- **Writes:** one bring-your-own `service.json` per Compose service, plus `.flisk/project.json` if the repo is not a Flisk project yet. It never edits the Compose file or overwrites a `service.json` without `--force`.
- **Keeps the install's data:** each named volume gets `name`, the Docker volume `docker compose up` created (`<project>_<volume>`, its own `name:`, or an `external` volume), so `flisk up` mounts the same data with no copy (needs the Flisk release with flisk#2964).
- **Keeps:** `profiles` (the service starts only with `flisk up --profile`), `env_file` as `envFile`, `tmpfs` and `deploy.resources.limits` (`container.tmpfs`, `cpus`, `memory`).
- **Keeps (Flisk 1.4.28):** each `depends_on` condition as a `{ name, condition }` entry (the list form as `service_started`), `build.args` as `buildArgs`, `logging` (options as strings), bind paths from the environment (`${OM_AGENTS_DIR:-./agents}`, the default rewritten relative to `service.json`), SELinux labels (`:z`, `:Z`, `bind.selinux`) as `selinux`, and images with `${NAME:?message}`. A bind path from a variable without a default (`${STORAGE_DIR}/redis`) and `extra_hosts` with a variable are still not carried over.
- **Keeps:** `stop_grace_period` (`container.stopGracePeriod`, such as `30s`), the `aliases` of every network (`container.networkAliases`), `extra_hosts` in list or map form (`container.extraHosts`, such as `host.docker.internal:host-gateway`) and `ulimits` (`container.ulimits`). A service renamed to kebab-case (`lychee_api` becomes `lychee-api`) keeps its Compose name as a network alias, so `http://lychee_api:8000` in another service still resolves. `container_name` is dropped with a note: Flisk names containers itself. These fields, an image with variables and `on-failure:N` need the Flisk core release that reads them; an older core does not apply them.
- **Keeps:** the service names (`db` stays `db`, so it stays the hostname), the build context and Dockerfile (or the image), the container port as written (3000, 80, 5432), `depends_on`, and an HTTP health path. Databases and brokers are private, with no proxy route.
- **Runtime keys:** named volumes and bind mounts inside the project (`volumes`), `cap_add`, `cap_drop`, `init`, `read_only`, `user`, `security_opt` and `shm_size` (`container`), extra published ports (`extraPorts`, on the same host address as in Compose: `"80:80"` stays on every interface (written as `publish: "80"`, so IPv6 is kept; `"0.0.0.0:80:80"` is `bind`), `"127.0.0.1:5432:5432"` on loopback, and another address or a `${VAR:-default}` or `${VAR-default}` host side as `publish`), `network_mode: service:<name>` (`sidecarOf`) and `restart`.
- **Environment:** the committed `service.json` `env` gets a literal already written in `docker-compose.yml` (`sqlite`, `worker`, `lychee_db`, `POSTGRES_PASSWORD: postgres`, `http://invidious:3000`) unless the value itself has independent credential evidence (a URL with a user or password, a token query parameter, a long random string, a PEM block). For a credential-like name, a case-insensitive exact local-development placeholder (`pass`, `password`, `passwd`, `secret`, `changeme`, `example`, `postgres`, `mysql`, `mariadb`, `root`, `admin`, `guest`, `test` or `dev`) also stays committed. Otherwise a credential-named literal goes private when it says SECRET, TOKEN, PASSWORD or PASSWD, or when it looks like a chosen password: it is at least six characters, has no whitespace and no `://`, and either consists of ASCII letters, digits and `+/_=.-` with both a letter and a digit or carries one of `!#$%&*^~?@`. Other credential-named literals stay committed, including an all-letter or all-digit passphrase, a value with spaces, and a URL without credential evidence, unless another rule matches. For a name that does not look credential-like, a value that says SECRET, TOKEN, PASSWORD or PASSWD stays conservative too. Moving a plain literal to a gitignored file would not protect it, since the Compose file already commits it, and would break a fresh clone. A pure Compose expression stays in `env` when it carries a default (`${DB_PASSWORD:-password}`, `${PORT-8080}`, `${A:-${B:-file}}`, `${A:-$B}`); a credential-named bare `$VAR` or `${VAR}` has no value in the Compose file, so it goes into `secrets.required`. Literals private under these rules go there too, with their values copied to the project `.env`, which is added to `.gitignore`. Exception: a name referenced by Compose interpolation anywhere in the import, including a nested default such as `${POSTGRES_PASSWORD:-$DB_PASSWORD}`, is reserved for the project environment. Compose interpolation cannot read container environment, so a same-named container literal is not copied into the project `.env`; add the intended project value there. Values in `.env` already are kept.
- **Round trip:** a routed port that Compose also publishes (`"${APP_PORT:-8000}:8000"`) stays in `extraPorts` too, and a `healthcheck` stays as `healthCheck.command` (with `interval`, `timeout`, `retries` and `start_period` as `startPeriod`) even when an HTTP path was read, so `flisk-export compose` writes a file that `docker compose` starts the same way (LycheeOrg/Lychee round-trips with no difference but names and aliases). A service with no `restart` keeps none, so Flisk runs it with its default `unless-stopped` (unlike Compose, Flisk then restarts it after a crash or a reboot; the plan says so). `restart: "no"` is written only when Compose sets it or another service waits for this one with `condition: service_completed_successfully`, because Flisk runs a `restart: "no"` service as a one-shot job and waits for it to exit, `healthcheck: { disable: true }` or `test: ["NONE"]` becomes `healthCheck: false`, a value that mixes `${VAR}` with literal text (`${SERVER_NAME:-localhost}, php:80`) stays in `env` unless it could hold a credential, `*_FILE` paths (`POSTGRES_PASSWORD_FILE=/run/secrets/pg`) stay in `env`, and the Compose project name (`name:` or the folder's, such as `pl_mail`) is recorded as `composeProjectNames.<stack>` in `.flisk/project.json`, so `flisk-export compose` keeps the container names.
- **A tracked `.env`:** a repo that commits its `.env` (Symfony) keeps it as it is, and it is not added to `.gitignore`; values that must stay local go to `.env.local` when git already ignores it, else to `.flisk/.env.import` (added to `.gitignore`), and each service that needs them reads that file as `envFile`.
- **Permissions (POSIX):** whichever of `.env`, `.env.local` or `.flisk/.env.import` the import writes values to is mode `0600`: a new file is created that way, and an existing one is tightened before anything is written. Windows has no such permission bits, so there the file keeps its inherited access rules.
- **Keeps:** a `command` or `entrypoint` as `container.command` / `container.entrypoint` (Flisk 1.4.31; a list as it is, a string split into exec-form arguments as Compose splits it, with no shell, so `command: server /export` on `minio/minio` stays the arguments of its `ENTRYPOINT`; `$$` and `${VAR}` are written as they are, because Flisk puts them into a Compose file again; only a string with unbalanced quotes runs through `sh -c`, and the plan says so; an empty argument, or a control character other than a newline or a tab, is refused by Flisk and not written; the same for a service with `build:`), a `healthcheck` as `healthCheck.command`, a published database port as `extraPorts`, and `restart: on-failure:N` with its retry limit (N from 1 to 100).
- **Drops, and says so:** `command` on a service with a `build`, `env_file` and every other untranslated key; anonymous volumes and paths outside the project; `network_mode` other than `service:<name>`; services with invalid profile names, `extends`, an out-of-tree build, or an image with characters or variable forms other than `${NAME}`, `${NAME:-default}` and `${NAME-default}` (`postgres:${POSTGRES_VERSION:-18}-alpine` is written as it is).
- **Does not start anything.** Run `flisk up` with Flisk core **1.4.31 or later** (`container.entrypoint` needs it; dependsOn conditions, buildArgs, logging, bind paths from the environment, SELinux labels and `${NAME:?message}` images need 1.4.28). The importer does not check the core version.
- **Exit codes:** `0` when the plan succeeds (`--dry-run`, files written, or all `service.json` files already exist), `1` when no supported root Compose file is found, `--file` is invalid, the selected Compose file does not parse, or no mappable service is found, and `2` when the write prompt is declined or closed without an answer (`Nothing written.`).

See [docs/import.md](docs/import.md) for the full mapping and limits. `flisk import` is the core CLI command backed by this package.

## Import a Tiltfile

A repo that already runs on Tilt keeps its own Tiltfile. `flisk-import tiltfile` registers it in `.flisk/project.json`, so `flisk up` runs it unchanged.

```bash
flisk import tiltfile --dry-run          # plan only
flisk import tiltfile                    # plan, then ask before writing
flisk import tiltfile dev/Tiltfile --yes # a named file, or a folder that holds a Tiltfile
```

- **Path:** `[path]` defaults to `Tiltfile`; a folder means `<folder>/Tiltfile`. It is resolved from the current directory. The project root is the nearest folder with `.flisk/project.json`, else the current directory.
- **Writes:** only `.flisk/project.json`, with `"orchestration": { "source": "tiltfile", "path": "<path from the project root>" }`. Every other key is kept. Without a `project.json`, it creates the same minimal one as the Compose import, with only the proxy stack. It never edits the Tiltfile.
- **Refuses (exit 1):** a missing Tiltfile, a path inside `.flisk/` (also through a symlink), a path with a quote or control character, a `project.json` that is not a JSON object or lacks the fields `flisk up` needs, and a `project.json` that sets a different `orchestration` (pass `--force` to replace it). If the same Tiltfile is already registered, the import succeeds without writing unless `--force` is requested.
- **Exit codes:** the same as the Compose import: `0` for `--dry-run`, a write, or an already-registered Tiltfile, `1` for a refusal, `2` when the prompt is declined or closed (`Nothing written.`).
- **Needs** a Flisk core that runs an imported Tiltfile ([flisk#2849](https://github.com/flisk-sh/flisk/pull/2849)). The importer does not check the core version.

Plain `flisk-import [dir]` is still the Compose import. To import Compose from a folder named `tiltfile`, write `flisk-import ./tiltfile`.

## Development

```bash
bun install && bun run build && bun run test
```

## Publishing

`flisk-import` is published to npmjs.org by the workflow in
[`.github/workflows/publish-npm.yml`](.github/workflows/publish-npm.yml), triggered by a
GitHub release. It uses **npm trusted publishing (OIDC)**, so no long-lived npm token
lives in this repository. The package is published under two names: the unscoped
`flisk-import` and the scoped `@flisk-sh/flisk-import` (the same archive with the name
rewritten in the packed manifest).

### One-time owner setup

A trusted publisher has to exist on npm before the first OIDC publish succeeds, and it is
configured per package name:

1. Open the package on npmjs.com → **Settings** → **Trusted Publisher** → **GitHub Actions**
2. Fill in:
   - Organization: `flisk-sh`
   - Repository: `flisk-import`
   - Workflow filename: `publish-npm.yml`
   - Allowed actions: `npm publish`
3. Repeat for `@flisk-sh/flisk-import` once that package exists

The same thing from the command line, for either name:

```bash
npm trust github flisk-import --file publish-npm.yml --repo flisk-sh/flisk-import --allow-publish
npm trust list flisk-import
```

### The first version

A package's first version cannot be published through OIDC — npm has no trusted publisher
for a name that does not exist yet. Version 0.2.2 was therefore published once with a
token; every version after that publishes over OIDC from the release workflow.


# Import a Compose project

`flisk import [dir]` reads exactly one Compose file. Without `--file`, it uses Docker Compose's root-file precedence: `compose.yaml`, `compose.yml`, `docker-compose.yml`, then `docker-compose.yaml`. When more than one of those files exists, the highest-precedence file is read and the rest are named in the plan. `--file <path>` selects another filename or a file in a subdirectory; the path is resolved inside `[dir]`, must exist as a file, and cannot leave the project directory. The command prints a plan, asks before writing, and writes one `service.json` per Compose service. `--dry-run` never writes; `--yes` writes without prompting. It does not start containers. To register a Tiltfile the repo already has instead, see [Import a Tiltfile](#import-a-tiltfile).

```bash
flisk import . --dry-run
flisk import .
flisk import . --yes
flisk import . --file deploy/compose.prod.yml --dry-run
```

Each Compose service becomes `services/<stack>/<service>/service.json`, where the stack is the directory name. When the repo is not already a Flisk project, the write also creates `.flisk/project.json` with the imported stack and the Traefik proxy enabled. Existing `service.json` and `.flisk/project.json` files are kept; `--force` overwrites `service.json` files only. The Compose file and the source tree are never changed.

## What maps

| Compose | `service.json` |
| --- | --- |
| `build` (context inside `dir`) | `buildContext` pointing at the original directory, `dockerfile` (default `Dockerfile`). With `build` and `image`, Flisk builds; it does not pull the tag. `build.target` is shown in the plan but not written; Flisk builds the Dockerfile's final stage. |
| `image` (no `build`) | `image`, with `${NAME}`, `${NAME:-default}` and `${NAME-default}` kept as written (`postgres:${POSTGRES_VERSION:-18}-alpine`) for Flisk to resolve from the project `.env` |
| `restart` | `restart`; `on-failure:N` keeps its retry limit (N from 1 to 100). No `restart` stays absent (Flisk's default `unless-stopped`, which restarts after a crash or a reboot where Compose would not; the plan names these services), except for a service another one waits for with `condition: service_completed_successfully`, which gets `"no"`: Flisk runs `restart: "no"` as a one-shot job and waits for it to exit. |
| `stop_grace_period` (`30s`, `1m30s`, `500ms`) | `container.stopGracePeriod` |
| `networks.<net>.aliases`, from every network | `container.networkAliases`. A service renamed to kebab-case (`lychee_api` becomes `lychee-api`) also gets its Compose name as an alias, so other services that call `http://lychee_api:8000` or set `DB_HOST=lychee_db` still reach it. A sidecar (`network_mode: service:<name>`) gets none: it shares the other service's network. |
| `extra_hosts`, list (`name:address`, `name=address`) or map | `container.extraHosts`, each `name:address`, where the address is an IP or `host-gateway` |
| `ulimits` | `container.ulimits`: a whole number, or `{ soft, hard }` |
| `container_name` | dropped with a note: Flisk names containers itself, and other services reach it by its service name |
| one published container port (for example 80, 3000, 5432 or 8080) | `port`, unchanged, because the image already listens there. A bring-your-own port is the port inside its own container: nothing is published on your machine and Traefik reaches it on the stack network, so two services may both use 5432. |
| no single container port | a placeholder port from 4000-5999, and the service stays private (no route). Exception: an unpublished well-known database image (`postgres`, `mysql`/`mariadb`, `redis`, `mongo`) gets its default container port (5432, 3306, 6379, 27017) instead, so the recorded port matches where the container actually listens; these stay private too. |
| `healthcheck` (`test`, `interval`, `timeout`, `retries`, `start_period`) | `healthCheck.command`, `interval`, `timeout`, `retries` and `startPeriod` in seconds, kept even when an HTTP path is also read (Flisk then probes with the command, which an export writes back as the Compose `healthcheck`). |
| HTTP URL, `host:port/path` or `localhost/path` in `healthcheck.test` | `healthCheckPath`. When no path can be read, `/` is assumed and the plan says so. |
| `depends_on` | `dependsOn`, limited to services in this import |
| `profiles` | `profiles`; the service starts only with `flisk up --profile` |
| `environment` | In the committed `env`: every literal already written in `docker-compose.yml`, even one whose name has `PASS`, `SECRET`, `TOKEN`, `KEY`, `AUTH`, `HMAC`, `SESSION` and the like, unless the value itself has independent credential evidence (a URL with a user or password, a token query parameter, a long random string, a PEM block). For a credential-like name, a case-insensitive exact local-development placeholder (`pass`, `password`, `passwd`, `secret`, `changeme`, `example`, `postgres`, `mysql`, `mariadb`, `root`, `admin`, `guest`, `test` or `dev`) also stays committed. Otherwise a credential-named literal goes private when it says SECRET, TOKEN, PASSWORD or PASSWD, or when it looks like a chosen password: it is at least six characters, has no whitespace and no `://`, and either consists of ASCII letters, digits and `+/_=.-` with both a letter and a digit or carries one of `!#$%&*^~?@`. Other credential-named literals stay committed, including an all-letter or all-digit passphrase, a value with spaces, and a URL without credential evidence, unless another rule matches. For a name that does not look credential-like, a value that says SECRET, TOKEN, PASSWORD or PASSWD stays conservative too. The Compose file already commits that literal, so moving a plain literal to a gitignored file would not protect it and would break a fresh clone. A pure Compose expression with a default (`${X:-default}`, `${X-default}`, nested `${A:-${B:-file}}` or `${A:-$B}`) is committed as written, as is a non-credential bare `$X` or `${X}` reference (the plan names the variables `.env` must set). A credential-named bare `$X` or `${X}` has no value in the Compose file, so it goes in `secrets.required`. Literals private under these rules and names without a value go there too, with literal values appended to the project `.env` (added to `.gitignore`). Exception: a name referenced by Compose interpolation anywhere in the import, including a nested default such as `${POSTGRES_PASSWORD:-$DB_PASSWORD}`, is reserved for the project environment. Compose interpolation cannot read container environment, so a same-named container literal is not copied into the project `.env`; the plan names it and tells you to add the intended project value there. Keys already in `.env` are kept; names Flisk rejects (lowercase) are listed in the plan. |

Every imported service is `appType: "bring-your-own"`. A single rule decides whether a service is non-HTTP (using one list of non-HTTP ports and image names): a service whose port is 22, 25, 1883, 2181, 3306, 5432, 5672, 6379, 9092, 9200, 11211 or 27017, whose image is `postgres`, `mysql`, `mariadb`, `mongo`, `mongodb`, `redis`, `valkey`, `memcached`, `rabbitmq`, `kafka`, `zookeeper` or `openssh-server`, or that publishes no single port, is private: `exposeViaProxy: false`, no Traefik route, no health path. Mailpit, Mailhog, MinIO, Elasticsearch and OpenSearch serve HTTP, so their image names do not make them private. Any other single port, including 8000 and 8080, gets a Traefik route.

## What does not map

The plan names each of these. Nothing below is guessed.

- **include and extends without docker compose.** With docker compose installed the project is read through `docker compose config` (include, extends and merges resolved, `${VAR}` kept, paths kept relative); without it, or with `FLISK_IMPORT_DOCKER=0`, the YAML is read as it is and the plan says so.
- **Other Compose files.** Root Compose files lower in precedence than the selected file are named but not merged. Override files (`docker-compose.override.yml` and the rest) are not applied; plain `docker compose up` merges one during automatic file discovery, while an explicit Compose `-f` selection does not. Nested Compose files are not read unless one is selected with `--file`.
- **Service keys other than** `build`, `image`, `ports`, `environment`, `depends_on`, `healthcheck`, `volumes`, `cap_add`, `cap_drop`, `init`, `read_only`, `user`, `security_opt`, `shm_size`, `network_mode`, `restart`, `stop_grace_period`, `networks` (aliases only), `extra_hosts`, `ulimits` and `container_name`. The plan lists the rest per service. A Compose `command` or `entrypoint` becomes `container.command` / `container.entrypoint` (Flisk 1.4.31) on an image and on a `build:` service: a list as it is, a string split into exec-form arguments as Compose splits it (quotes and backslashes, no shell). `$$` and `${VAR}` are kept as written. A string with unbalanced quotes runs through `sh -c` instead, and the plan says so.
- **Runtime values Flisk cannot take.** An anonymous volume (`/scratch`), an absolute host path (`/var/run/docker.sock`), a path outside the imported directory, or one with `${VAR}` is not mounted. `network_mode` other than `service:<name>` (for example `host`) is not used. A capability, user or security option with characters Flisk refuses, a restart policy other than `no`, `on-failure`, `on-failure:1` to `on-failure:100`, `unless-stopped` and `always`, a `stop_grace_period` that is not a duration, an alias or extra host with characters other than letters, digits, `-`, `_` and `.`, and a ulimit that is not a whole number (or has soft above hard), is left out. Each is named in the plan.
- **Ports.** Every published port, the routed one too when Compose gives it a host side, is written as `extraPorts` on the same host address Compose uses, so a migration does not change who can connect: `"80:80"` (no address) is written as `"publish": "80"`, which the export turns back into the bare `"80:80/tcp"` (every interface, IPv6 too, so `docker compose config` of the original and the generated file agree) and `flisk doctor` lists it; `"0.0.0.0:80:80"` names the address, so it gets `"bind": "0.0.0.0"`; `"127.0.0.1:5432:5432"` stays on loopback; another IPv4 address, or a host side with `${VAR:-default}` or `${VAR-default}` (`"${APP_HTTP_BIND:-80}:80"`, `"${CODECOV_PORT-8080}:8080"`), is kept as `publish` (Flisk 1.4.26+), so the project `.env` still decides. A variable without a default (`"${PORT}:80"`) cannot be published that way and falls back to the container port on `127.0.0.1`. A bare container port (`"3000"`, a random host port in Compose) is published on `127.0.0.1:3000`.
- **Services not written at all:** `extends`, a `build` context outside `dir`, and an `image` with characters or variable forms other than `${NAME}`, `${NAME:-default}` and `${NAME-default}` (for example `postgres:$PG_VERSION`, `${TAG:?required}`, or anything with spaces, quotes or newlines). A dependency on a service that is not written is dropped and noted.
- **Values Flisk would refuse.** A health path with characters other than `a-z`, `0-9`, `/` and `-` is not used.
- **Ports it cannot read**, such as `${PORT}:${PORT}`. If none of a service's port entries can be read, it is imported as private. If some can, the unreadable ones are ignored and the plan names them. Either way the plan says so.
- **Interpolation and merging.** `docker compose config` is not run; `${VAR}` is not resolved. YAML anchors are resolved and noted.

## Before `flisk up`

1. Check the project `.env`: the import copied secret-shaped literal values from `docker-compose.yml` and lists any it could not (`${VAR}` values, or a container literal whose name is reserved by Compose interpolation). For a reserved name, add the intended project value because Compose interpolation cannot read container environment.
2. Use Flisk core **1.4.24 or later**. That release reads `container`, `extraPorts`, `sidecarOf` and `volumes` ([flisk#2911](https://github.com/flisk-sh/flisk/pull/2911), [#2912](https://github.com/flisk-sh/flisk/pull/2912), [#2914](https://github.com/flisk-sh/flisk/pull/2914), [#2917](https://github.com/flisk-sh/flisk/pull/2917)); an older core warns that they are unknown fields and runs the services without them. 1.3.104 added `buildContext` ([flisk#525](https://github.com/flisk-sh/flisk/pull/525)); 1.3.145 starts a project that has `.flisk/project.json` but no Tiltfile yet ([flisk#1018](https://github.com/flisk-sh/flisk/pull/1018)); the release after 1.4.10 accepts a bring-your-own port outside 4000-5999 and two-letter names ([flisk#2646](https://github.com/flisk-sh/flisk/pull/2646)). The importer does not check the installed version.
3. Flisk injects its own `PORT`, `DATABASE_URL` and a `Host: <service>.<project>.localhost` header. An app that validates its host or reads `DATABASE_URL` may need configuration that Compose did not.

The command exits 1 when nothing could be imported (an unreadable file, or every service skipped). A root Compose file that is not valid YAML is an error before any plan is printed: one `Error:` line names the file, line and column, with a `->` hint, and the exit code is 1.

## Import a Tiltfile

`flisk import tiltfile [path]` (the package command is `flisk-import tiltfile [path]`) registers a Tiltfile the repo already has as the project's orchestration source. `flisk up` then runs that Tiltfile unchanged instead of generating one. It prints a plan, asks before writing, and writes only `.flisk/project.json`. `--dry-run` never writes; `--yes` writes without prompting; `--force` replaces an `orchestration` that is already set.

```bash
flisk import tiltfile --dry-run
flisk import tiltfile
flisk import tiltfile dev/Tiltfile --yes
```

### Where it looks

- `path` defaults to `Tiltfile`. A folder means `<folder>/Tiltfile`; any other file name, such as `Tiltfile.dev`, is used as given.
- The path is resolved from the current directory. The project root is the nearest folder at or above the current directory with `.flisk/project.json`; without one, it is the current directory.
- The path is written relative to the project root, with forward slashes, for example `dev/Tiltfile` or `../shared/Tiltfile`.

### What it writes

```json
{
  "orchestration": { "source": "tiltfile", "path": "Tiltfile" }
}
```

The key is added to the existing `.flisk/project.json`, and every other key is kept as it was. When the repo is not a Flisk project yet, the import creates the same minimal `.flisk/project.json` as the Compose import, with only the `proxy` stack enabled, plus the `orchestration` key. The Tiltfile and the rest of the source tree are never changed, and no `service.json` is written.

### What it refuses

Each of these exits 1 with the reason and at least one `->` hint, and writes nothing:

- **No Tiltfile** at the path, or a folder without one.
- **A path inside `.flisk/`**, such as `.flisk/.flisk-out/Tiltfile`: that is where Flisk writes its generated Tiltfile, which includes yours. A symlink that leads there, such as `infra/Tiltfile` pointing at `.flisk/.flisk-out/Tiltfile`, is refused too: the real path is compared with the real `.flisk/` folder.
- **A quote or control character** in the path. `flisk up` puts the path in its generated Tiltfile as a string, so rename the file or folder first.
- **An `orchestration` already set** in `.flisk/project.json`, whatever its value. Pass `--force` to replace it.
- **A `.flisk/project.json` that is not valid JSON**, or not a JSON object.
- **A `.flisk/project.json` without the fields `flisk up` needs**: `version`, `project.name` and `project.version`, `phases` (each of `pre_alpha`, `alpha`, `beta` and `out_of_scope` with an `enabledStacks` list), the five `optional_infra` flags, and `discovery.paths`. The error names each one that is missing or has the wrong type. Add them, or recreate the file with `flisk project --yes --force`, which resets it. Writing `orchestration` into such a file would report success and then fail at `flisk up`.

### Exit codes

`0` after `--dry-run` or a write, `1` for a refusal above, `2` when the write prompt is declined or closed without an answer (`Nothing written.`). The output is plain text, like the Compose import; `flisk import --json` wraps it.

### Before `flisk up`

Use a Flisk core that runs an imported Tiltfile ([flisk#2849](https://github.com/flisk-sh/flisk/pull/2849)). It writes `.flisk/.flisk-out/Tiltfile` as a wrapper that includes yours, so relative paths in your Tiltfile still resolve from its own folder. The importer does not check the installed version.

Plain `flisk import [dir]` is still the Compose import. A Compose folder named `tiltfile` needs a path that is not the bare word: `flisk import ./tiltfile`.

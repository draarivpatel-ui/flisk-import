import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve as resolvePath } from "node:path";
import { basename, dirname, isAbsolute, join, normalize } from "node:path/posix";
import { isAlias, isMap, type Node, parseDocument, visit } from "yaml";
import { ImportError } from "../errors.js";
import {
  findProjectBoundary,
  HEALTH_CHECK_PATH_PATTERN,
  isAnyAbsolute,
  isPathWithin,
  NETWORK_ALIAS,
  parseComposeMode,
  safeCanonicalPath,
} from "../flisk.js";
import { registerDetector } from "../registry.js";
import type {
  Candidate,
  ConfigFile,
  ContainerOptions,
  DependsOnCondition,
  ExtraPort,
  FileSecret,
  HealthCheckProbe,
  ModelRef,
  Skip,
  VolumeMount,
} from "../types.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A short-syntax mapping whose container side is `${VAR:-3000}` or `${VAR-3000}`, with that side replaced by its default. */
function withDefaultContainerPort(mapping: string): string {
  return mapping.replace(/\$\{\w+:?-(\d+)\}$/, "$1");
}

/** Container-side port of one `ports:` entry, in short or long syntax. */
function containerPort(entry: unknown): number | undefined {
  if (typeof entry === "number") return entry;
  if (isObj(entry)) return typeof entry.target === "number" ? entry.target : undefined;
  if (typeof entry !== "string") return undefined;
  const last =
    withDefaultContainerPort(entry.split("/")[0] ?? "")
      .split(":")
      .pop() ?? "";
  const first = last.split("-")[0] ?? "";
  return /^\d+$/.test(first) ? Number.parseInt(first, 10) : undefined;
}

export interface NonHttpService {
  readonly port?: number;
  readonly images?: readonly string[];
  readonly reason: string;
}

/** Well-known non-HTTP protocols, ports, and images. */
export const NON_HTTP_SERVICES: readonly NonHttpService[] = [
  { port: 22, images: ["openssh-server"], reason: "SSH" },
  { port: 25, reason: "SMTP" },
  { port: 1883, reason: "MQTT" },
  { port: 2181, images: ["zookeeper"], reason: "ZooKeeper" },
  { port: 3306, images: ["mysql", "mariadb"], reason: "MySQL / MariaDB" },
  { port: 5432, images: ["postgres"], reason: "PostgreSQL" },
  { port: 5672, images: ["rabbitmq"], reason: "RabbitMQ AMQP" },
  { port: 6379, images: ["redis", "valkey"], reason: "Redis / Valkey" },
  { port: 9092, images: ["kafka"], reason: "Kafka" },
  { port: 9200, reason: "Elasticsearch" },
  { port: 11211, images: ["memcached"], reason: "Memcached" },
  { port: 27017, images: ["mongo", "mongodb"], reason: "MongoDB" },
];

const NON_HTTP_PORTS = new Set(
  NON_HTTP_SERVICES.flatMap((s) => (s.port !== undefined ? [s.port] : [])),
);

/** Images whose primary service protocol is not HTTP. Matched against the image name, not its tag. */
const NON_HTTP_IMAGE = new RegExp(
  `(^|/)(${NON_HTTP_SERVICES.flatMap((s) => s.images ?? []).join("|")})(:|@|$)`,
  "i",
);

export function isNonHttpImage(image: string): boolean {
  return NON_HTTP_IMAGE.test(image);
}

/**
 * Default container ports for database images that publish nothing. Compose itself does not move a
 * service onto a port just because its image is a database; Flisk would otherwise assign a 4000-range
 * port that the container is not listening on (flisk#94). Only the image name before the tag is used;
 * a variable tag such as `postgres:${POSTGRES_VERSION:-18}-alpine` still resolves to `postgres`.
 */
const DATABASE_IMAGE_PORTS: Record<string, number> = {
  postgres: 5432,
  postgresql: 5432,
  mysql: 3306,
  mariadb: 3306,
  redis: 6379,
  mongo: 27017,
  mongodb: 27017,
};

function defaultPortOfImage(image: string): number | undefined {
  const name = image.split("@")[0]?.split(":")[0]?.split("/").pop() ?? "";
  return DATABASE_IMAGE_PORTS[name];
}

/**
 * Service keys this detector translates. Every other key is named in the report: Flisk runs a
 * bring-your-own container without command overrides, env files and the rest.
 * `healthcheck` only contributes an HTTP path; `environment` only contributes names. The runtime keys
 * (capabilities, volumes, network_mode, restart) map onto service.json fields; a value that cannot be
 * carried over is named on its own line instead.
 */
const TRANSLATED_KEYS = new Set([
  "image",
  "build",
  "ports",
  "environment",
  "depends_on",
  "healthcheck",
  "cap_add",
  "cap_drop",
  "init",
  "read_only",
  "user",
  "security_opt",
  "shm_size",
  "network_mode",
  "volumes",
  "restart",
  "command",
  "entrypoint",
  "models",
  "profiles",
  "env_file",
  "tmpfs",
  "deploy",
  "logging",
  "stop_grace_period",
  "extra_hosts",
  "ulimits",
  "secrets",
  "configs",
  // Only `aliases` is read from networks: Flisk gives every service its own stack network.
  "networks",
  "expose",
  // Flisk names every container itself; the plan says so.
  "container_name",
]);

const CAPABILITY = /^[A-Z_]+$/;
const USER = /^[A-Za-z0-9_.:-]+$/;
const SECURITY_OPT = /^[A-Za-z0-9_.:=/-]+$/;
const VOLUME_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const CONTAINER_PATH = /^\/[A-Za-z0-9_./-]*$/;
const HOST_PATH = /^[A-Za-z0-9_./-]+$/;
const RESTART = new Set(["no", "on-failure", "unless-stopped", "always"]);
/** `on-failure:N` with a retry limit from 1 to 100. */
const RESTART_LIMIT = /^on-failure:([1-9][0-9]?|100)$/;
/** A Compose duration such as 30s, 1m30s or 500ms. */
const DURATION = /^(?:[0-9]+(?:\.[0-9]+)?(?:h|ms|us|m|s))+$/;
const EXTRA_HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/;
/** An extra_hosts address: host-gateway, IPv4, or IPv6 (optionally in brackets). */
const EXTRA_HOST_ADDRESS =
  /^(?:host-gateway|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[?[0-9A-Fa-f.]*:[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*\]?)$/;
const ULIMIT_NAME = /^[a-z]+$/;

/** One extra_hosts entry as `name:address`; undefined when either side is not one Flisk accepts. */
function extraHostOf(name: unknown, address: unknown): string | undefined {
  if (typeof name !== "string" || typeof address !== "string") return undefined;
  return EXTRA_HOST_NAME.test(name) && EXTRA_HOST_ADDRESS.test(address)
    ? `${name}:${address}`
    : undefined;
}

/** Compose extra_hosts in list form (`name:address` or `name=address`) or map form. */
function extraHostsOf(value: unknown): { kept: string[]; bad: unknown[] } {
  const kept: string[] = [];
  const bad: unknown[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      const at = typeof entry === "string" ? entry.search(/[:=]/) : -1;
      const host =
        typeof entry === "string" && at > 0
          ? extraHostOf(entry.slice(0, at), entry.slice(at + 1))
          : undefined;
      if (host) kept.push(host);
      else bad.push(entry);
    }
  } else if (isObj(value)) {
    for (const [name, address] of Object.entries(value)) {
      const host = extraHostOf(name, address);
      if (host) kept.push(host);
      else bad.push({ [name]: address });
    }
  } else {
    bad.push(value);
  }
  return { kept: [...new Set(kept)], bad };
}

type Ulimits = NonNullable<ContainerOptions["ulimits"]>;

/** Compose ulimits: each a whole number, or { soft, hard } whole numbers with soft no greater than hard. */
function ulimitsOf(value: unknown): { kept: Ulimits; bad: string[] } {
  const kept: Ulimits = {};
  const bad: string[] = [];
  if (!isObj(value)) return { kept, bad: [JSON.stringify(value)] };
  for (const [name, limit] of Object.entries(value)) {
    if (!ULIMIT_NAME.test(name)) bad.push(name);
    else if (typeof limit === "number" && Number.isInteger(limit)) kept[name] = limit;
    else if (
      isObj(limit) &&
      Number.isInteger(limit.soft) &&
      Number.isInteger(limit.hard) &&
      Object.keys(limit).every((k) => k === "soft" || k === "hard") &&
      (limit.hard === -1 || (limit.soft as number) <= (limit.hard as number))
    )
      kept[name] = { soft: limit.soft as number, hard: limit.hard as number };
    else bad.push(name);
  }
  return { kept, bad };
}

/** Aliases from every network in a `networks` map; the list form names networks only. */
function networkAliasesOf(value: unknown): { kept: string[]; bad: unknown[] } {
  const kept: string[] = [];
  const bad: unknown[] = [];
  if (!isObj(value)) return { kept, bad };
  for (const network of Object.values(value)) {
    if (!isObj(network) || network.aliases === undefined) continue;
    const aliases = Array.isArray(network.aliases) ? network.aliases : [network.aliases];
    for (const alias of aliases) {
      if (typeof alias === "string" && NETWORK_ALIAS.test(alias)) kept.push(alias);
      else bad.push(alias);
    }
  }
  // Sorted, so the YAML reader and docker compose config (which sorts networks) give the same list.
  return { kept: [...new Set(kept)].sort(), bad };
}

/** stop_grace_period, network aliases, extra_hosts and ulimits, and a line for each value that is not carried over. */
function networkOptionsOf(raw: Obj): { options: ContainerOptions; dropped: string[] } {
  const options: ContainerOptions = {};
  const dropped: string[] = [];
  if (raw.stop_grace_period !== undefined) {
    if (typeof raw.stop_grace_period === "string" && DURATION.test(raw.stop_grace_period))
      options.stopGracePeriod = raw.stop_grace_period;
    else
      dropped.push(
        `stop_grace_period ${JSON.stringify(raw.stop_grace_period)} is not a duration such as 30s or 1m30s; not used`,
      );
  }
  const aliases = networkAliasesOf(raw.networks);
  if (aliases.kept.length) options.networkAliases = aliases.kept;
  if (aliases.bad.length)
    dropped.push(
      `network aliases ${JSON.stringify(aliases.bad)} are not DNS names (letters, digits, '-', '_' and '.'); not used`,
    );
  if (raw.extra_hosts !== undefined) {
    const hosts = extraHostsOf(raw.extra_hosts);
    if (hosts.kept.length) options.extraHosts = hosts.kept;
    if (hosts.bad.length)
      dropped.push(
        `extra_hosts ${JSON.stringify(hosts.bad)} are not name:address (an IP or host-gateway); not used`,
      );
  }
  if (raw.ulimits !== undefined) {
    const limits = ulimitsOf(raw.ulimits);
    if (Object.keys(limits.kept).length) options.ulimits = limits.kept;
    if (limits.bad.length)
      dropped.push(
        `ulimits ${limits.bad.join(", ")} are not a whole number or { soft, hard } with soft <= hard; not used`,
      );
  }
  return { options, dropped };
}

/** Compose `shm_size` as a size string such as 256mb; a number is bytes. */
function shmSizeOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return `${value}b`;
  if (typeof value === "string" && /^[0-9]+([bkmg]b?)?$/i.test(value)) return value;
  return undefined;
}

/** `container` for service.json, and the values that could not be carried over. */
function containerOf(raw: Obj): { container?: ContainerOptions; dropped: string[] } {
  const container: ContainerOptions = {};
  const dropped: string[] = [];
  for (const [key, field] of [
    ["cap_add", "capAdd"],
    ["cap_drop", "capDrop"],
  ] as const) {
    if (raw[key] === undefined) continue;
    const caps = Array.isArray(raw[key]) ? (raw[key] as unknown[]) : [];
    const kept = caps.filter((c): c is string => typeof c === "string" && CAPABILITY.test(c));
    if (kept.length !== caps.length || caps.length === 0) dropped.push(key);
    if (kept.length) container[field] = kept;
  }
  if (raw.init !== undefined) {
    if (typeof raw.init === "boolean") container.init = raw.init;
    else dropped.push("init");
  }
  if (raw.read_only !== undefined) {
    if (typeof raw.read_only === "boolean") container.readOnly = raw.read_only;
    else dropped.push("read_only");
  }
  if (raw.user !== undefined) {
    const user = typeof raw.user === "number" ? String(raw.user) : raw.user;
    if (typeof user === "string" && USER.test(user)) container.user = user;
    else dropped.push("user");
  }
  if (raw.security_opt !== undefined) {
    const opts = Array.isArray(raw.security_opt) ? raw.security_opt : [];
    const kept = opts.filter((o): o is string => typeof o === "string" && SECURITY_OPT.test(o));
    if (kept.length !== opts.length || opts.length === 0) dropped.push("security_opt");
    if (kept.length) container.securityOpt = kept;
  }
  if (raw.shm_size !== undefined) {
    const size = shmSizeOf(raw.shm_size);
    if (size) container.shmSize = size;
    else dropped.push("shm_size");
  }
  return { ...(Object.keys(container).length ? { container } : {}), dropped };
}

/** One published port: container port, host port when Compose names a literal one, and protocol. */
/**
 * A `publish` value Flisk accepts: digits, dots, colons and `${NAME:-default}` or `${NAME-default}` with a port or IPv4
 * address:port default.
 */
const PUBLISH = /^(?:[0-9.:]|\$\{[A-Za-z_][A-Za-z0-9_]*:?-[0-9.:]+\})+$/;

/** The host address and port of a published port. Compose publishes on every interface unless an address is given. */
function hostSideOf(port: number, hostIp: string | undefined, hostPort: string | undefined) {
  const hostNumber = hostPort && /^\d+$/.test(hostPort) ? Number.parseInt(hostPort, 10) : undefined;
  const keepHostPort =
    hostNumber !== undefined && hostNumber >= 1 && hostNumber <= 65535 && hostNumber !== port
      ? { hostPort: hostNumber }
      : {};
  if (hostPort?.includes("${")) {
    const publish = hostIp ? `${hostIp}:${hostPort}` : hostPort;
    return PUBLISH.test(publish) ? { publish } : undefined;
  }
  if (hostIp === undefined || hostIp === "") {
    // A bare container port ("3000") gets a random host port from Compose; Flisk keeps it on 127.0.0.1.
    if (hostPort === undefined) return {};
    // "3000:3000" names no host address: Compose listens on every interface, IPv6 too. `publish` writes the same bare mapping
    // ("3000:3000/tcp"); `bind: "0.0.0.0"` would add the IPv4 address and drop IPv6 (flisk#2996).
    return hostNumber !== undefined && hostNumber >= 1 && hostNumber <= 65535
      ? { publish: String(hostNumber) }
      : undefined;
  }
  // The file names 0.0.0.0 on purpose, so that is what is kept.
  if (hostIp === "0.0.0.0") return { ...keepHostPort, bind: "0.0.0.0" as const };
  if (hostIp === "127.0.0.1") return keepHostPort;
  const publish = `${hostIp}:${hostNumber ?? port}`;
  return /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(publish) ? { publish } : undefined;
}

/**
 * The project as `docker compose config` resolves it (include, extends, merges, anchors), with ${VAR} templates and env
 * files left as written. Undefined when docker compose is not available, fails, or FLISK_IMPORT_DOCKER=0.
 */
function composeConfigOf(absPath: string): Obj | undefined {
  if (process.env.FLISK_IMPORT_DOCKER === "0") return undefined;
  try {
    const out = execFileSync(
      "docker",
      [
        "compose",
        "--profile",
        "*",
        "-f",
        absPath,
        "config",
        "--no-interpolate",
        "--no-env-resolution",
        // Paths stay as written in the root file; an included file's are rebased onto the project directory.
        "--no-path-resolution",
        "--format",
        "json",
      ],
      {
        cwd: dirname(absPath),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 60_000,
      },
    );
    const config = JSON.parse(out) as unknown;
    return isObj(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a `ports:` entry names a host port ("8000:8000", "127.0.0.1:8000:8000", `published:`), not only a container port. */
function hasHostSide(entry: unknown): boolean {
  if (isObj(entry)) return entry.published !== undefined && entry.published !== "";
  return typeof entry === "string" && (entry.split("/")[0] ?? "").includes(":");
}

function publishedPort(entry: unknown): ExtraPort | undefined {
  const port = containerPort(entry);
  if (port === undefined) return undefined;
  let protocol: "tcp" | "udp" = "tcp";
  let hostSide: ReturnType<typeof hostSideOf>;
  if (isObj(entry)) {
    const published =
      entry.published === undefined || entry.published === "" ? undefined : String(entry.published);
    const hostIp = typeof entry.host_ip === "string" ? entry.host_ip : undefined;
    if (entry.protocol === "udp") protocol = "udp";
    hostSide = hostSideOf(port, hostIp, published);
  } else if (typeof entry === "string") {
    const [mapping, proto] = entry.split("/");
    if (proto === "udp") protocol = "udp";
    // [HOST_IP:][HOST_PORT:]CONTAINER_PORT, where the host side may hold ${VAR:-default}, which has colons of its own.
    const match = withDefaultContainerPort(mapping ?? "").match(/^(?:(.*):)?([^:]+)$/);
    const host = match?.[1];
    if (host === undefined) hostSide = hostSideOf(port, undefined, undefined);
    else if (host.includes("${")) hostSide = hostSideOf(port, undefined, host);
    else {
      const at = host.lastIndexOf(":");
      hostSide =
        at === -1
          ? hostSideOf(port, undefined, host)
          : hostSideOf(port, host.slice(0, at), host.slice(at + 1));
    }
  } else {
    hostSide = {};
  }
  return {
    port,
    ...(hostSide ?? {}),
    ...(protocol === "udp" ? { protocol } : {}),
  };
}

/** A volume entry in short form for the plan, also when docker compose config wrote it in long form. */
function volumeText(entry: unknown): unknown {
  if (!isObj(entry) || typeof entry.target !== "string") return entry;
  const source = typeof entry.source === "string" && entry.source ? `${entry.source}:` : "";
  return `${source}${entry.target}${entry.read_only === true ? ":ro" : ""}`;
}

/** One `volumes:` entry. Bind sources are resolved against the Compose file's directory. */
function volumeOf(entry: unknown, composeDir: string): VolumeMount | undefined {
  let source: unknown;
  let target: unknown;
  let readOnly = false;
  let type: unknown;
  let selinux: "z" | "Z" | undefined;
  if (typeof entry === "string") {
    // A `${NAME:-./path}` source has a colon of its own.
    const match = entry.match(/^(\$\{[^}]*\}|[^:]*):([^:]*)(?::([^:]*))?$/);
    if (!match) return undefined;
    [, source, target] = match;
    for (const option of match[3] === undefined ? [] : match[3].split(",")) {
      if (option === "ro") readOnly = true;
      else if (option === "z" || option === "Z") selinux = option;
      else if (option !== "rw") return undefined;
    }
  } else if (isObj(entry)) {
    ({ source, target, type } = entry);
    readOnly = entry.read_only === true;
    if (type !== undefined && type !== "volume" && type !== "bind") return undefined;
    const label = isObj(entry.bind) ? entry.bind.selinux : undefined;
    if (label === "z" || label === "Z") selinux = label;
    else if (label !== undefined) return undefined;
  } else {
    return undefined;
  }
  if (typeof source !== "string" || typeof target !== "string" || !CONTAINER_PATH.test(target))
    return undefined;
  // `${NAME:-./path}`: a bind path from the environment, with a default inside the project.
  const fromEnv = source.match(
    /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:?-)(\.{1,2}(?:\/[A-Za-z0-9_.-]+)*\/?)\}$/,
  );
  if (fromEnv) {
    const resolved = normalize(join(composeDir, fromEnv[3] as string));
    if (resolved === ".." || resolved.startsWith("../")) return undefined;
    return {
      source: resolved,
      target,
      ...(readOnly ? { readOnly } : {}),
      bind: true,
      fromEnv: { name: fromEnv[1] as string, op: fromEnv[2] as ":-" | "-" },
      ...(selinux ? { selinux } : {}),
    };
  }
  const bind = type === "bind" || source.startsWith(".") || source.startsWith("/");
  if (!bind && selinux) return undefined;
  if (!bind) {
    return VOLUME_NAME.test(source)
      ? { source, target, ...(readOnly ? { readOnly } : {}), bind }
      : undefined;
  }
  if (isAbsolute(source) || !HOST_PATH.test(source)) return undefined;
  const resolved = normalize(join(composeDir, source));
  if (resolved === ".." || resolved.startsWith("../")) return undefined;
  return {
    source: resolved,
    target,
    ...(readOnly ? { readOnly } : {}),
    bind,
    ...(selinux ? { selinux } : {}),
  };
}

const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Compose build.args (a map, or a list of NAME=value) as strings; undefined when there are none or one is unusable. */
function buildArgsOf(build: unknown): Record<string, string> | undefined {
  if (!isObj(build) || build.args === undefined) return undefined;
  const pairs: [string, unknown][] = Array.isArray(build.args)
    ? build.args.map((a) =>
        typeof a === "string" && a.includes("=")
          ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
          : [String(a), undefined],
      )
    : isObj(build.args)
      ? Object.entries(build.args)
      : [];
  const out: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (!ARG_NAME.test(name) || value === undefined || value === null || typeof value === "object")
      return undefined;
    const text = String(value);
    if (text.includes("\n")) return undefined;
    out[name] = text;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Compose logging: a driver and string options (max-file: 3 becomes "3"). */
function loggingOf(
  value: unknown,
): { driver?: string; options?: Record<string, string> } | undefined {
  if (!isObj(value)) return undefined;
  const out: { driver?: string; options?: Record<string, string> } = {};
  if (value.driver !== undefined) {
    if (typeof value.driver !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/.test(value.driver))
      return undefined;
    out.driver = value.driver;
  }
  if (value.options !== undefined) {
    if (!isObj(value.options)) return undefined;
    const options: Record<string, string> = {};
    for (const [key, v] of Object.entries(value.options)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(key) || v === null || typeof v === "object")
        return undefined;
      const text = String(v);
      if (/[\n\r]/.test(text)) return undefined;
      options[key] = text;
    }
    out.options = options;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Compose's project name: top-level `name`, else the directory name, lowercased with other characters dropped. */
export function projectNameOf(root: unknown, absPath: string): string | undefined {
  const raw =
    isObj(root) && typeof root.name === "string" && !root.name.includes("$")
      ? root.name
      : basename(dirname(absPath));
  const name = raw.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return /^[a-z0-9]/.test(name) ? name : undefined;
}

/**
 * The Docker name of a named volume, as `docker compose up` created it: its own `name:`, the key itself when it is
 * `external`, else `<project>_<key>`. Undefined when the name uses Compose variables.
 */
function dockerVolumeName(
  key: string,
  volumes: unknown,
  project: string | undefined,
): string | undefined {
  const def = isObj(volumes) ? volumes[key] : undefined;
  if (isObj(def) && typeof def.name === "string")
    return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(def.name) ? def.name : undefined;
  if (isObj(def) && (def.external === true || isObj(def.external))) return key;
  return project ? `${project}_${key}` : undefined;
}

function envNames(environment: unknown): string[] {
  if (Array.isArray(environment)) {
    return environment
      .filter((e) => typeof e === "string")
      .map((e) => (e as string).split("=")[0] as string);
  }
  return isObj(environment) ? Object.keys(environment) : [];
}

/** Whether a value holds an unescaped `${VAR}` interpolation opener. */
function hasUnescapedBracedInterpolation(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "$") continue;
    if (value[i + 1] === "$") {
      i++;
      continue;
    }
    if (value[i + 1] === "{") return true;
  }
  return false;
}

/** Whether a value holds an unescaped unbraced `$VAR` reference. */
function hasUnbracedComposeReference(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "$") continue;
    if (value[i + 1] === "$") {
      i++;
      continue;
    }
    if (/^[A-Za-z_]/.test(value.slice(i + 1))) return true;
  }
  return false;
}

/** Literal environment values; interpolated ones (`$VAR` or `${VAR}`) and empty entries are left for the user. */
function envValues(environment: unknown): Record<string, string> {
  const pairs: [string, unknown][] = Array.isArray(environment)
    ? environment
        .filter((e): e is string => typeof e === "string" && e.includes("="))
        .map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])
    : isObj(environment)
      ? Object.entries(environment)
      : [];
  const out: Record<string, string> = {};
  for (const [key, raw] of pairs) {
    if (raw === null || raw === undefined || typeof raw === "object") continue;
    const value = String(raw);
    if (
      hasUnescapedBracedInterpolation(value) ||
      hasUnbracedComposeReference(value) ||
      value.includes("\n")
    )
      continue;
    out[key] = value;
  }
  return out;
}

/** The end of the `${...}` expression that starts at `start`, nested defaults included; undefined when it is not one. */
function expressionEnd(text: string, start: number): number | undefined {
  if (!text.startsWith("${", start)) return undefined;
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(start + 2));
  if (!name) return undefined;
  let i = start + 2 + name[0].length;
  if (text[i] === "}") return i + 1;
  const op = /^:?[-?+]/.exec(text.slice(i));
  if (!op) return undefined;
  i += op[0].length;
  while (i < text.length) {
    if (text.startsWith("${", i)) {
      const end = expressionEnd(text, i);
      if (end === undefined) return undefined;
      i = end;
    } else if (text[i] === "}") return i + 1;
    else if (text[i] === "\n") return undefined;
    else if (text[i] === "$") {
      if (text[i + 1] === "$") {
        i += 2;
        continue;
      }
      i = unbracedReferenceEnd(text, i) ?? i + 1;
    } else i++;
  }
  return undefined;
}

/** The end of the unbraced `$VAR` reference that starts at `start`; undefined when it is not one. */
function unbracedReferenceEnd(text: string, start: number): number | undefined {
  if (text[start] !== "$") return undefined;
  const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(start + 1))?.[0];
  return name ? start + 1 + name.length : undefined;
}

/** The end of a braced or unbraced Compose reference that starts at `start`. */
function referenceEnd(text: string, start: number): number | undefined {
  return text.startsWith("${", start)
    ? expressionEnd(text, start)
    : unbracedReferenceEnd(text, start);
}

/**
 * A value that is nothing but Compose interpolation: `$URL`, `${URL}`, `${PORT:-80}`, `${PORT-80}`,
 * nested `${A:-${B:-file}}`. It holds no secret itself (a default is what the project's Compose file already
 * commits), so it stays in `env`.
 */
export function isComposeExpression(value: string): boolean {
  let i = 0;
  while (i < value.length) {
    const end = referenceEnd(value, i);
    if (end === undefined) return false;
    i = end;
  }
  return value.length > 0;
}

/**
 * A value that mixes Compose expressions with literal text (`${SERVER_NAME:-localhost, :443}, php:80`,
 * `db-$DB_NAME`), every unescaped reference starting a valid expression. A dollar that starts neither form is
 * literal text. Undefined when it is not one; else the literal text with the expressions taken out.
 */
export function composeTemplateText(value: string): string | undefined {
  if (value.includes("\n")) return undefined;
  let literal = "";
  let sawReference = false;
  let i = 0;
  while (i < value.length) {
    if (value[i] === "$" && value[i + 1] === "$") {
      literal += "$";
      i += 2;
      continue;
    }
    const end = referenceEnd(value, i);
    if (end !== undefined) {
      sawReference = true;
      i = end;
      continue;
    }
    if (value[i] === "$" && value[i + 1] === "{") return undefined;
    literal += value[i];
    i++;
  }
  return sawReference ? literal : undefined;
}

/** Values with `$VAR` or `${VAR}` references (alone or in literal text), which service.json `env` can keep as they are (Flisk 1.4.24). */
function envReferences(environment: unknown): Record<string, string> {
  const pairs: [string, unknown][] = Array.isArray(environment)
    ? environment
        .filter((e): e is string => typeof e === "string" && e.includes("="))
        .map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])
    : isObj(environment)
      ? Object.entries(environment)
      : [];
  const out: Record<string, string> = {};
  for (const [key, raw] of pairs) {
    if (typeof raw === "string" && composeTemplateText(raw) !== undefined) out[key] = raw;
  }
  return out;
}

function commandOf(command: unknown): string | undefined {
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((c) => typeof c === "string"))
    return command.join(" ");
  return undefined;
}

/**
 * A Compose `command`/`entrypoint` string split into arguments the way Compose splits it (shell words: whitespace,
 * '...' kept as it is, "..." with \" \\ \$ \` escapes, a backslash escaping the next character). Compose runs no shell.
 * Undefined when the quotes or a trailing backslash do not balance.
 */
export function shellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return undefined;
      word += text.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '"') {
      inWord = true;
      let closed = false;
      for (i++; i < text.length; i++) {
        const c = text[i] as string;
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1] as string)) {
          word += text[i + 1];
          i++;
        } else word += c;
      }
      if (!closed) return undefined;
    } else if (ch === "\\") {
      if (i + 1 >= text.length) return undefined;
      word += text[i + 1];
      inWord = true;
      i++;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

// A newline and a tab are fine (a multi-line `sh -c` script): Flisk writes them as \n and \t escapes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: Flisk refuses any other control character in a command
const REFUSED_COMMAND_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f\u0085\u2028\u2029]/;

/**
 * Compose `command`/`entrypoint` as the argument vector for service.json `container.command` / `container.entrypoint`.
 * A list is kept as it is; a string is split into words as Compose splits it, with no shell, so an image ENTRYPOINT
 * (minio) gets `server /export` as its arguments. `$$` and `${VAR}` stay as written: Flisk writes the vector into the
 * generated Compose file, where Compose reads them exactly as it did in the original file. Only a string whose quotes do
 * not balance runs through `sh -c`, and `note` says so. An empty `entrypoint` list is kept (it drops the image's ENTRYPOINT).
 * Elements Flisk would refuse (empty, or with a control character other than a newline or a tab) give no vector, with a `note`.
 */
function containerCommandOf(
  command: unknown,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): { argv?: string[]; note?: string } | undefined {
  let argv: string[] | undefined;
  let note: string | undefined;
  if (typeof command === "string" && command.trim()) {
    const words = shellWords(command);
    if (words?.length) argv = words;
    else {
      argv = ["sh", "-c", command];
      note = "has unbalanced quotes; it runs through sh -c, which Compose would not do";
    }
  } else if (Array.isArray(command) && command.every((c) => typeof c === "string")) {
    if (command.length > 0 || allowEmpty) argv = command as string[];
  }
  if (!argv) return undefined;
  if (argv.some((part) => part === "" || REFUSED_COMMAND_CHAR.test(part)))
    return {
      note: "has an empty argument or a control character, which Flisk's container.command and container.entrypoint refuse; not written",
    };
  return { argv, ...(note ? { note } : {}) };
}

const DURATION_UNIT: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 0.000001 };

/** Seconds from a Compose duration such as `30s`, `2m` or `1m30s`; undefined for anything it cannot read exactly. */
function secondsOf(value: unknown): number | undefined {
  if (typeof value === "number" && value > 0) return value;
  if (typeof value !== "string") return undefined;
  if (/^\d+$/.test(value)) return Number(value) > 0 ? Number(value) : undefined;
  if (!DURATION.test(value)) return undefined;
  let seconds = 0;
  for (const [, amount, unit] of value.matchAll(/([0-9]+(?:\.[0-9]+)?)(h|ms|us|m|s)/g))
    seconds += Number(amount) * (DURATION_UNIT[unit as string] as number);
  seconds = Math.round(seconds * 1000) / 1000;
  return seconds > 0 ? seconds : undefined;
}

/** Compose `healthcheck` as a probe command (exit 0 is ready). `NONE` and `disable` give no probe. */
function healthProbeOf(healthcheck: unknown): HealthCheckProbe | undefined {
  if (!isObj(healthcheck) || healthcheck.disable === true) return undefined;
  const test = healthcheck.test;
  let command: string[] | undefined;
  if (typeof test === "string") command = ["sh", "-c", test];
  else if (Array.isArray(test) && test.every((t) => typeof t === "string")) {
    const [kind, ...rest] = test as string[];
    if (kind === "CMD" && rest.length > 0) command = rest;
    else if (kind === "CMD-SHELL" && rest.length > 0) command = ["sh", "-c", rest.join(" ")];
  }
  if (!command) return undefined;
  const interval = secondsOf(healthcheck.interval);
  const timeout = secondsOf(healthcheck.timeout);
  const startPeriod = secondsOf(healthcheck.start_period);
  const retries =
    typeof healthcheck.retries === "number" &&
    Number.isInteger(healthcheck.retries) &&
    healthcheck.retries > 0
      ? healthcheck.retries
      : undefined;
  return {
    command,
    ...(interval ? { interval } : {}),
    ...(timeout ? { timeout } : {}),
    ...(retries ? { retries } : {}),
    ...(startPeriod ? { startPeriod } : {}),
  };
}

/** The models a service uses, joined to their top-level definitions. A model without a literal `model` is skipped. */
function modelsOf(uses: unknown, defined: unknown): ModelRef[] | undefined {
  const names = Array.isArray(uses) ? uses : isObj(uses) ? Object.keys(uses) : [];
  const out: ModelRef[] = [];
  for (const name of names) {
    const def = isObj(defined) && typeof name === "string" ? defined[name] : undefined;
    if (
      typeof name === "string" &&
      isObj(def) &&
      typeof def.model === "string" &&
      /^[A-Za-z0-9_.-]+$/.test(name)
    )
      out.push({ name, model: def.model });
  }
  return out.length ? out : undefined;
}

const PROFILE = /^[a-z0-9][a-z0-9-]*$/;
const TMPFS = /^\/[A-Za-z0-9_./-]*(:[a-z0-9=,_-]+)?$/;

function profilesOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every((p) => typeof p === "string" && PROFILE.test(p))
    ? [...new Set(value as string[])]
    : undefined;
}

/** Compose env_file entries (a string, strings, or { path, required }) as paths from the import root; undefined when one leaves it. */
function envFilesOf(value: unknown, composeDir: string): string[] | undefined {
  const entries = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const entry of entries) {
    const path = typeof entry === "string" ? entry : isObj(entry) ? entry.path : undefined;
    if (typeof path !== "string" || isAbsolute(path) || path.includes("$")) return undefined;
    const resolved = normalize(join(composeDir, path));
    if (resolved === ".." || resolved.startsWith("../") || !/^[A-Za-z0-9_./-]+$/.test(resolved))
      return undefined;
    out.push(resolved);
  }
  return out.length ? out : undefined;
}

/** tmpfs and deploy.resources.limits, and the parts that could not be carried over. */
function runtimeLimitsOf(raw: Obj): {
  tmpfs?: string[];
  cpus?: number | string;
  memory?: string;
  dropped: string[];
} {
  const dropped: string[] = [];
  const out: { tmpfs?: string[]; cpus?: number | string; memory?: string } = {};
  if (raw.tmpfs !== undefined) {
    const list =
      typeof raw.tmpfs === "string" ? [raw.tmpfs] : Array.isArray(raw.tmpfs) ? raw.tmpfs : [];
    const kept = list.filter((t): t is string => typeof t === "string" && TMPFS.test(t));
    if (kept.length !== list.length || list.length === 0) dropped.push("tmpfs");
    if (kept.length) out.tmpfs = kept;
  }
  if (raw.deploy !== undefined) {
    const deploy = isObj(raw.deploy) ? raw.deploy : {};
    const resources = isObj(deploy.resources) ? deploy.resources : {};
    const limits = isObj(resources.limits) ? resources.limits : {};
    const cpus = typeof limits.cpus === "number" ? String(limits.cpus) : limits.cpus;
    if (typeof cpus === "string" && /^[0-9]+(\.[0-9]{1,2})?$/.test(cpus) && Number(cpus) > 0)
      out.cpus = Number.isInteger(Number(cpus)) && Number(cpus) >= 1 ? Number(cpus) : cpus;
    else if (limits.cpus !== undefined) dropped.push("deploy.resources.limits.cpus");
    if (typeof limits.memory === "string" && /^[0-9]+([bBkKmMgG][bB]?)?$/.test(limits.memory))
      out.memory = limits.memory;
    else if (limits.memory !== undefined) dropped.push("deploy.resources.limits.memory");
    const other = [
      ...Object.keys(deploy)
        .filter((k) => k !== "resources")
        .map((k) => `deploy.${k}`),
      ...Object.keys(resources)
        .filter((k) => k !== "limits")
        .map((k) => `deploy.resources.${k}`),
    ];
    dropped.push(...other);
  }
  return { ...out, dropped };
}

/** A port in a health URL: digits, or a shell/Compose variable such as `$${PORT:-3000}` that a shell healthcheck uses. */
const URL_PORT = String.raw`(?:\d+|\$+\{[^}\s]*\}|\$+\w+)`;
const HEALTH_URL = new RegExp(
  String.raw`(?:https?:\/\/[^\s"'/]+|(?:^|(?<=[\s"']))(?:[a-z0-9.-]+:${URL_PORT}|(?:localhost|127\.0\.0\.1)(?::${URL_PORT})?))(\/[^\s"']*)`,
  "i",
);

/** The HTTP path a Compose healthcheck command probes (`wget -qO- http://localhost:$${PORT:-3000}/api/health`), if it names one. */
function healthPathOf(healthcheck: unknown): string | undefined {
  if (!isObj(healthcheck) || !Array.isArray(healthcheck.test)) return undefined;
  const test = healthcheck.test
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  const path = test.match(HEALTH_URL)?.[1];
  if (path === undefined) return undefined;
  // The query and fragment are not part of the route Traefik checks. The port may be a variable, so no URL parsing here.
  return path.split(/[?#]/)[0] || "/";
}

/** A literal port on localhost or 127.0.0.1 in a Compose healthcheck command (`curl -f http://localhost:3000/up` gives 3000). */
const LOCAL_HEALTH_PORT =
  /(?:^|[\s"'/@])(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(?=[/\s"']|$)/i;

function healthPortOf(healthcheck: unknown): number | undefined {
  if (!isObj(healthcheck) || !Array.isArray(healthcheck.test)) return undefined;
  const test = healthcheck.test
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  const port = Number(test.match(LOCAL_HEALTH_PORT)?.[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** The one container port a Compose `expose:` list names ("3000", 3000, "3000/tcp"), or undefined for none or several. */
function exposedPortOf(expose: unknown): number | undefined {
  if (!Array.isArray(expose)) return undefined;
  const ports = [
    ...new Set(
      expose
        .map((entry) => String(entry).match(/^(\d{1,5})(?:\/tcp)?$/)?.[1])
        .filter((p): p is string => p !== undefined)
        .map(Number)
        .filter((p) => p >= 1 && p <= 65535),
    ),
  ];
  return ports.length === 1 ? ports[0] : undefined;
}

registerDetector({
  id: "compose",
  claim: (relPath) => /^(docker-)?compose\.ya?ml$/.test(relPath),
  parse(absPath, relPath) {
    const composeDir = dirname(relPath) === "." ? "" : dirname(relPath);
    const base = { file: relPath, detector: "compose" };
    const skips: Skip[] = [];
    const candidates: Candidate[] = [];

    const doc = parseDocument(readFileSync(absPath, "utf8"), { merge: true });
    if (doc.errors.length > 0) {
      const error = doc.errors[0];
      const start = error?.linePos?.[0];
      const at = start ? ` at line ${start.line}, column ${start.col}` : "";
      // The YAML message repeats its own position and appends the source line; the prefix already names both.
      const detail = (error?.message ?? "could not be parsed")
        .split("\n")[0]
        ?.replace(/ at line \d+, column \d+:?$/, "");
      throw new ImportError(`${relPath} is not valid YAML${at}: ${detail}`, [
        `Fix ${relPath}; \`docker compose config\` reports the same parse error`,
      ]);
    }
    let usesAnchors = false;
    visit(doc, {
      Alias() {
        usesAnchors = true;
      },
      Node(_key, node: Node) {
        if ((node as { anchor?: string }).anchor || isAlias(node)) usesAnchors = true;
      },
    });
    if (usesAnchors) {
      skips.push({
        ...base,
        reason: "uses YAML anchors/aliases; values were read after resolution",
      });
    }
    const rawRoot = doc.toJS() as unknown;
    // `docker compose config` resolves include, extends and merges as `docker compose up` does; the YAML is the fallback.
    const resolved = composeConfigOf(absPath);
    const root = resolved ?? rawRoot;
    const resolves =
      isObj(rawRoot) &&
      (rawRoot.include !== undefined ||
        (isObj(rawRoot.services) &&
          Object.values(rawRoot.services).some((s) => isObj(s) && s.extends !== undefined)));
    if (!resolved && resolves)
      skips.push({
        ...base,
        reason:
          "uses include or extends, which only `docker compose config` resolves; docker compose was not available (or failed), so the file was read as YAML",
      });
    const services = isObj(root) && isObj(root.services) ? root.services : null;
    if (!services || (!resolved && !isMap(doc.get("services", true)))) {
      return { candidates, skips: [...skips, { ...base, reason: "no `services:` map" }] };
    }

    const project = projectNameOf(root, absPath);
    const absComposeDir = dirname(absPath);
    const planRoot = resolvePath(
      absComposeDir,
      ...(composeDir ? composeDir.split("/").map(() => "..") : []),
    );
    const projectRoot = findProjectBoundary(planRoot);

    interface TopLevelDef {
      name: string;
      file?: string;
      unsupportedReason?: string;
    }

    const validateResourcePath = (
      resName: string,
      kind: "secret" | "config",
      filePath: string,
    ): { file?: string; error?: string } => {
      if (isAnyAbsolute(filePath)) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} is outside the project root`,
        };
      }
      const absFile = resolvePath(absComposeDir, filePath);
      const safe = safeCanonicalPath(absFile, projectRoot);
      if (safe.error || !safe.canonical) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} cannot be resolved: ${safe.error}`,
        };
      }
      const canonicalTarget = safe.canonical;
      if (!isPathWithin(projectRoot, canonicalTarget)) {
        return {
          error: `${kind} "${resName}" file ${JSON.stringify(filePath)} is outside the project root`,
        };
      }
      const relToPlan = relative(planRoot, absFile).split("\\").join("/");
      return { file: relToPlan };
    };

    const topSecrets = new Map<string, TopLevelDef>();
    if (isObj(root) && isObj(root.secrets)) {
      for (const [secName, def] of Object.entries(root.secrets)) {
        if (!isObj(def)) {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" is not file-backed; not translated`,
          });
        } else if (def.external === true) {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" is external; not translated`,
          });
        } else if (typeof def.environment === "string") {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" uses environment; not translated`,
          });
        } else if (typeof def.file === "string") {
          const res = validateResourcePath(secName, "secret", def.file);
          if (res.error) {
            topSecrets.set(secName, { name: secName, unsupportedReason: res.error });
          } else {
            topSecrets.set(secName, { name: secName, file: res.file });
          }
        } else {
          topSecrets.set(secName, {
            name: secName,
            unsupportedReason: `secret "${secName}" has no file: path; not translated`,
          });
        }
      }
    }

    const topConfigs = new Map<string, TopLevelDef>();
    if (isObj(root) && isObj(root.configs)) {
      for (const [cfgName, def] of Object.entries(root.configs)) {
        if (!isObj(def)) {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" is not file-backed; not translated`,
          });
        } else if (def.external === true) {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" is external; not translated`,
          });
        } else if (typeof def.environment === "string") {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" uses environment; not translated`,
          });
        } else if (typeof def.file === "string") {
          const res = validateResourcePath(cfgName, "config", def.file);
          if (res.error) {
            topConfigs.set(cfgName, { name: cfgName, unsupportedReason: res.error });
          } else {
            topConfigs.set(cfgName, { name: cfgName, file: res.file });
          }
        } else {
          topConfigs.set(cfgName, {
            name: cfgName,
            unsupportedReason: `config "${cfgName}" has no file: path; not translated`,
          });
        }
      }
    }

    // Top-level unsupported secrets and configs diagnostic
    for (const [, s] of topSecrets) {
      if (s.unsupportedReason) skips.push({ ...base, reason: s.unsupportedReason });
    }
    for (const [, c] of topConfigs) {
      if (c.unsupportedReason) skips.push({ ...base, reason: c.unsupportedReason });
    }

    // Services another one waits for with `condition: service_completed_successfully`: one-shot jobs.
    const awaitedJobs = new Set(
      Object.values(services).flatMap((svc) =>
        isObj(svc) && isObj(svc.depends_on)
          ? Object.entries(svc.depends_on)
              .filter(([, dep]) => isObj(dep) && dep.condition === "service_completed_successfully")
              .map(([dep]) => dep)
          : [],
      ),
    );
    const restartedByFlisk: string[] = [];
    for (const [name, raw] of Object.entries(services)) {
      if (!isObj(raw)) {
        skips.push({ ...base, reason: `service "${name}" is not a map` });
        continue;
      }
      if (raw.extends !== undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" uses \`extends\`; values are not resolved`,
        });
        continue;
      }
      const profiles = profilesOf(raw.profiles);
      if (raw.profiles !== undefined && !profiles) {
        skips.push({
          ...base,
          reason: `service "${name}" has profiles ${JSON.stringify(raw.profiles)} that Flisk cannot name (lowercase letters, digits and '-'); not imported`,
        });
        continue;
      }

      let dir = composeDir;
      let dockerfile: string | undefined;
      let buildTarget: string | undefined;
      let standalone = true;
      if (raw.build !== undefined) {
        const build = isObj(raw.build) ? raw.build : { context: raw.build };
        const context = typeof build.context === "string" ? build.context : ".";
        const resolved = normalize(join(composeDir, context));
        if (
          isAbsolute(context) ||
          context.includes("://") ||
          resolved === ".." ||
          resolved.startsWith("../")
        ) {
          skips.push({
            ...base,
            reason: `service "${name}" build context "${context}" is outside the imported directory; not imported`,
          });
          continue;
        }
        dir = resolved === "." ? "" : resolved;
        standalone = false;
        dockerfile = typeof build.dockerfile === "string" ? build.dockerfile : "Dockerfile";
        if (typeof build.target === "string" && build.target.length > 0) buildTarget = build.target;
      }

      const ports = [
        ...new Set(
          (Array.isArray(raw.ports) ? raw.ports : [])
            .map(containerPort)
            .filter((p): p is number => p !== undefined),
        ),
      ];
      const unreadable = (Array.isArray(raw.ports) ? raw.ports : []).filter(
        (entry) => containerPort(entry) === undefined,
      );
      if (unreadable.length > 0) {
        skips.push({
          ...base,
          reason:
            ports.length === 0
              ? `service "${name}" ports not understood (${JSON.stringify(unreadable)}); it is imported as a private service with no route`
              : `service "${name}" has port entries that were not understood and ignored (${JSON.stringify(unreadable)}); only ${ports.join(", ")} was read`,
        });
      }
      const httpPorts = ports.filter((port) => port <= 5999 && !NON_HTTP_PORTS.has(port));
      const selectedPort =
        httpPorts.length === 1 ? httpPorts[0] : ports.length === 1 ? ports[0] : undefined;
      if (ports.length > 1 && selectedPort === undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" lists several ports (${ports.join(", ")}); no single HTTP container port could be identified, so none is routed (all stay published, as extraPorts)`,
        });
      } else if (ports.length > 1) {
        skips.push({
          ...base,
          reason: `service "${name}" publishes extra container ports (${ports.filter((port) => port !== selectedPort).join(", ")}); Flisk routes only ${selectedPort} and keeps the others published as extraPorts`,
        });
      }
      // Every dependency keeps its Compose condition; the list form, and a map entry without one, mean service_started.
      const dependsOnConditions: Record<string, DependsOnCondition> = {};
      const dependencyEntries: [string, unknown][] = Array.isArray(raw.depends_on)
        ? raw.depends_on
            .filter((d): d is string => typeof d === "string")
            .map((d) => [d, undefined])
        : isObj(raw.depends_on)
          ? Object.entries(raw.depends_on)
          : [];
      for (const [dep, value] of dependencyEntries) {
        const condition = isObj(value) ? value.condition : undefined;
        dependsOnConditions[dep] =
          condition === "service_healthy" || condition === "service_completed_successfully"
            ? condition
            : "service_started";
      }
      const buildArgs = buildArgsOf(raw.build);
      if (raw.build !== undefined && isObj(raw.build) && raw.build.args !== undefined && !buildArgs)
        skips.push({
          ...base,
          reason: `service "${name}" build.args ${JSON.stringify(raw.build.args)} has names or values Flisk does not accept; not used`,
        });
      const logging = loggingOf(raw.logging);
      if (raw.logging !== undefined && !logging)
        skips.push({
          ...base,
          reason: `service "${name}" logging ${JSON.stringify(raw.logging)} has a driver or options Flisk does not accept; not used`,
        });
      const dependsOn = Array.isArray(raw.depends_on)
        ? raw.depends_on.filter((d): d is string => typeof d === "string")
        : isObj(raw.depends_on)
          ? Object.keys(raw.depends_on)
          : [];
      const command = commandOf(raw.command);
      const models = modelsOf(raw.models, isObj(root) ? root.models : undefined);
      const commandArgs = containerCommandOf(raw.command);
      const entrypointArgs = containerCommandOf(raw.entrypoint, { allowEmpty: true });
      const containerCommand = commandArgs?.argv;
      const containerEntrypoint = entrypointArgs?.argv;
      for (const [key, args] of [
        ["command", commandArgs],
        ["entrypoint", entrypointArgs],
      ] as const) {
        if (args?.note)
          skips.push({
            ...base,
            reason: `service "${name}" ${key} ${JSON.stringify(raw[key])} ${args.note}`,
          });
      }
      // `disable: true` or `test: ["NONE"]` turns off the image's own HEALTHCHECK too, so it is kept as healthCheck: false.
      const healthOff =
        isObj(raw.healthcheck) &&
        (raw.healthcheck.disable === true ||
          (Array.isArray(raw.healthcheck.test) && raw.healthcheck.test[0] === "NONE"));
      const healthProbe = healthOff ? false : healthProbeOf(raw.healthcheck);
      const envKeys = envNames(raw.environment);
      const env = envValues(raw.environment);
      const envRefs = envReferences(raw.environment);
      const foundHealthPath = healthPathOf(raw.healthcheck);
      const healthCheckPath =
        foundHealthPath && HEALTH_CHECK_PATH_PATTERN.test(foundHealthPath)
          ? foundHealthPath
          : undefined;
      if (foundHealthPath && !healthCheckPath) {
        skips.push({
          ...base,
          reason: `service "${name}" health path "${foundHealthPath}" has characters Flisk does not accept (only a-z, 0-9, / and -); not used`,
        });
      }
      const { container: options, dropped } = containerOf(raw);
      const limits = runtimeLimitsOf(raw);
      const { dropped: limitsDropped, ...limitValues } = limits;
      const network = networkOptionsOf(raw);
      const merged = { ...(options ?? {}), ...limitValues, ...network.options };
      const container = Object.keys(merged).length ? merged : undefined;
      for (const reason of network.dropped) {
        skips.push({ ...base, reason: `service "${name}" ${reason}` });
      }
      if (raw.container_name !== undefined) {
        skips.push({
          ...base,
          reason: `service "${name}" container_name ${JSON.stringify(raw.container_name)} is dropped: Flisk names containers itself; other services reach it by its service name`,
        });
      }
      for (const key of limitsDropped) {
        skips.push({ ...base, reason: `service "${name}" ${key} is not carried over; not used` });
      }
      const envFile = envFilesOf(raw.env_file, composeDir);
      if (raw.env_file !== undefined && !envFile) {
        skips.push({
          ...base,
          reason: `service "${name}" env_file ${JSON.stringify(raw.env_file)} is outside the imported directory or uses Compose variables; not used`,
        });
      }
      for (const key of dropped) {
        skips.push({
          ...base,
          reason: `service "${name}" ${key} ${JSON.stringify(raw[key])} has values Flisk does not accept; not used`,
        });
      }
      // Any single published port that is not a known database/broker port is treated as HTTP,
      // including 8000 and 8080. A service whose image primarily serves another protocol, or one
      // with no published port, stays private.
      const nonHttpImage = typeof raw.image === "string" && isNonHttpImage(raw.image);
      const exposeViaProxy =
        selectedPort !== undefined && !NON_HTTP_PORTS.has(selectedPort) && !nonHttpImage;
      // Every published port stays published on the same host address (service.json extraPorts). The routed port too,
      // when Compose gives it a host side ("${APP_PORT:-8000}:8000"), so the app is still reachable without Traefik
      // (and in an exported docker-compose.yml); a bare routed "8000" is reached through Traefik only.
      const extraPorts = (Array.isArray(raw.ports) ? raw.ports : [])
        .filter(
          (entry) => containerPort(entry) !== selectedPort || !exposeViaProxy || hasHostSide(entry),
        )
        .map(publishedPort)
        .filter((p): p is ExtraPort => p !== undefined);
      let sidecarOf: string | undefined;
      if (raw.network_mode !== undefined) {
        const mode = typeof raw.network_mode === "string" ? raw.network_mode : "";
        if (mode.startsWith("service:") && mode.length > "service:".length) {
          sidecarOf = mode.slice("service:".length);
        } else {
          skips.push({
            ...base,
            reason: `service "${name}" network_mode "${mode}" is not translated; Flisk only shares another service's network (service:<name>)`,
          });
        }
      }
      const volumes: VolumeMount[] = [];
      for (const entry of Array.isArray(raw.volumes) ? raw.volumes : []) {
        const volume = volumeOf(entry, composeDir);
        const dockerName =
          volume && !volume.bind
            ? dockerVolumeName(volume.source, isObj(root) ? root.volumes : undefined, project)
            : undefined;
        if (volume) volumes.push(dockerName ? { ...volume, name: dockerName } : volume);
        else
          skips.push({
            ...base,
            reason: `service "${name}" volume ${JSON.stringify(volumeText(entry))} is not translated (an anonymous volume, a path outside the imported directory, or Compose variables); not mounted`,
          });
      }
      // `on-failure:5` caps the retries at 5; service.json keeps the cap (1 to 100).
      const restart =
        typeof raw.restart === "string" &&
        (RESTART.has(raw.restart) || RESTART_LIMIT.test(raw.restart))
          ? (raw.restart as Candidate["restart"])
          : undefined;
      if (raw.restart !== undefined && !restart) {
        skips.push({
          ...base,
          reason: `service "${name}" restart ${JSON.stringify(raw.restart)} is not a policy Flisk accepts (no, always, unless-stopped, on-failure, on-failure:1 to 100); not used`,
        });
      }
      const untranslated = Object.keys(raw).filter((key) => !TRANSLATED_KEYS.has(key));
      if (untranslated.length) {
        skips.push({
          ...base,
          reason: `service "${name}" keys not translated: ${untranslated.join(", ")}`,
        });
      }
      const secretFiles: FileSecret[] = [];
      if (raw.secrets !== undefined) {
        const entries = Array.isArray(raw.secrets) ? raw.secrets : [];
        for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
          const entry = entries[entryIdx];
          let sourceName: string | undefined;
          let targetPath: string | undefined;
          let uid: string | undefined;
          let gid: string | undefined;
          let mode: number | string | undefined;
          if (typeof entry === "string") {
            sourceName = entry;
            targetPath = `/run/secrets/${entry}`;
          } else if (isObj(entry) && typeof entry.source === "string") {
            sourceName = entry.source;
            targetPath =
              typeof entry.target === "string" ? entry.target : `/run/secrets/${sourceName}`;
            if (typeof entry.uid === "string" || typeof entry.uid === "number")
              uid = String(entry.uid);
            if (typeof entry.gid === "string" || typeof entry.gid === "number")
              gid = String(entry.gid);
            const astNode = doc.getIn(["services", name, "secrets", entryIdx, "mode"], true);
            mode = parseComposeMode(entry.mode, astNode);
          }
          if (!sourceName) {
            skips.push({
              ...base,
              reason: `service "${name}" secret entry is not valid; not mounted`,
            });
            continue;
          }
          const topSec = topSecrets.get(sourceName);
          if (!topSec) {
            skips.push({
              ...base,
              reason: `service "${name}" secret "${sourceName}" is not declared in top-level secrets; not mounted`,
            });
            continue;
          }
          if (topSec.unsupportedReason) {
            skips.push({
              ...base,
              reason: `service "${name}" secret "${sourceName}" is not translated: ${topSec.unsupportedReason}`,
            });
            continue;
          }
          if (topSec.file) {
            // A long-form entry may omit target or give one Compose cannot read as a path; mount at the usual place.
            const target = targetPath ?? `/run/secrets/${sourceName}`;
            secretFiles.push({
              name: sourceName,
              source: topSec.file,
              target,
              ...(uid !== undefined ? { uid } : {}),
              ...(gid !== undefined ? { gid } : {}),
              ...(mode !== undefined ? { mode } : {}),
            });
          }
        }
      }

      const configs: ConfigFile[] = [];
      if (raw.configs !== undefined) {
        const entries = Array.isArray(raw.configs) ? raw.configs : [];
        for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
          const entry = entries[entryIdx];
          let sourceName: string | undefined;
          let targetPath: string | undefined;
          let uid: string | undefined;
          let gid: string | undefined;
          let mode: number | string | undefined;
          if (typeof entry === "string") {
            sourceName = entry;
            targetPath = `/${entry}`;
          } else if (isObj(entry) && typeof entry.source === "string") {
            sourceName = entry.source;
            targetPath = typeof entry.target === "string" ? entry.target : `/${sourceName}`;
            if (typeof entry.uid === "string" || typeof entry.uid === "number")
              uid = String(entry.uid);
            if (typeof entry.gid === "string" || typeof entry.gid === "number")
              gid = String(entry.gid);
            const astNode = doc.getIn(["services", name, "configs", entryIdx, "mode"], true);
            mode = parseComposeMode(entry.mode, astNode);
          }
          if (!sourceName) {
            skips.push({
              ...base,
              reason: `service "${name}" config entry is not valid; not mounted`,
            });
            continue;
          }
          const topCfg = topConfigs.get(sourceName);
          if (!topCfg) {
            skips.push({
              ...base,
              reason: `service "${name}" config "${sourceName}" is not declared in top-level configs; not mounted`,
            });
            continue;
          }
          if (topCfg.unsupportedReason) {
            skips.push({
              ...base,
              reason: `service "${name}" config "${sourceName}" is not translated: ${topCfg.unsupportedReason}`,
            });
            continue;
          }
          if (topCfg.file) {
            // A long-form entry may omit target or give one Compose cannot read as a path; mount at the usual place.
            const target = targetPath ?? `/${sourceName}`;
            configs.push({
              name: sourceName,
              source: topCfg.file,
              target,
              ...(uid !== undefined ? { uid } : {}),
              ...(gid !== undefined ? { gid } : {}),
              ...(mode !== undefined ? { mode } : {}),
            });
          }
        }
      }

      // A service that publishes nothing still listens somewhere inside its container. Flisk passes the service.json
      // port to the container as $PORT, and apps such as Rails/Puma bind to it; an assigned placeholder (4000-4999)
      // therefore moves the app off the port its own healthcheck probes, and the container never turns healthy
      // (flisk#3348, dilolabs/nosia). So the port comes from a single `expose:` entry, or from the localhost port the
      // healthcheck itself calls, or from the default container port of a well-known database image (flisk#94).
      // It stays private either way: nothing new is published or routed.
      const listenPort =
        selectedPort ??
        (ports.length === 0
          ? ((healthOff
              ? exposedPortOf(raw.expose)
              : (exposedPortOf(raw.expose) ?? healthPortOf(raw.healthcheck))) ??
            (typeof raw.image === "string" ? defaultPortOfImage(raw.image) : undefined))
          : undefined);

      candidates.push({
        kind: "service",
        name,
        dir,
        standalone,
        ...(typeof raw.image === "string" ? { image: raw.image } : {}),
        ...(dockerfile ? { dockerfile } : {}),
        ...(buildTarget ? { buildTarget } : {}),
        ...(command ? { command } : {}),
        ...(containerCommand ? { containerCommand } : {}),
        ...(containerEntrypoint ? { containerEntrypoint } : {}),
        ...(models ? { models } : {}),
        ...(profiles ? { profiles } : {}),
        ...(envFile ? { envFile } : {}),
        ...(healthProbe !== undefined ? { healthCheck: healthProbe } : {}),
        ...(listenPort !== undefined ? { port: listenPort } : {}),
        ...(healthCheckPath ? { healthCheckPath } : {}),
        exposeViaProxy,
        ...(envKeys.length ? { envKeys } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(Object.keys(envRefs).length ? { envRefs } : {}),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(Object.keys(dependsOnConditions).length ? { dependsOnConditions } : {}),
        ...(buildArgs ? { buildArgs } : {}),
        ...(logging ? { logging } : {}),
        ...(container ? { container } : {}),
        ...(extraPorts.length ? { extraPorts } : {}),
        ...(sidecarOf ? { sidecarOf } : {}),
        ...(volumes.length ? { volumes } : {}),
        ...(secretFiles.length ? { secretFiles } : {}),
        ...(configs.length ? { configs } : {}),
        // Flisk runs a bring-your-own service with restart "no" as a one-shot job and waits for it to exit, so "no" is
        // written only when Compose says so or another service waits for this one to complete. Otherwise restart is
        // left out (Flisk's unless-stopped).
        ...(restart
          ? { restart }
          : raw.restart === undefined && awaitedJobs.has(name)
            ? { restart: "no" as const }
            : {}),
        confidence: "high",
        sources: [base],
      });
      if (raw.restart === undefined && !awaitedJobs.has(name)) restartedByFlisk.push(name);
    }
    if (restartedByFlisk.length)
      skips.push({
        ...base,
        reason: `restart not set for ${restartedByFlisk.join(", ")}: Flisk restarts them (unless-stopped), where Compose would not restart them after a crash or a reboot`,
      });
    return { candidates, skips };
  },
});

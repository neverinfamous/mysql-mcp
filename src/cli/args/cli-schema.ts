/**
 * Zod boundary schema for validated CLI arguments.
 *
 * Coerces raw string values from `util.parseArgs` into their
 * typed equivalents. Only validates shape and type — deeper
 * business logic lives in the config loaders.
 */
import { z } from "zod/v4";

const transportSchema = z.enum(["stdio", "http", "sse"]);

const logLevelSchema = z.enum([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

function preprocessStrictInteger(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "" || !/^-?\d+$/.test(trimmed)) return Number.NaN;
    return Number(trimmed);
  }
  return val;
}

const strictOptionalBoundedInt = (
  min: number,
  max: number,
): z.ZodType<number | undefined> =>
  z.preprocess(preprocessStrictInteger, z.number().int().min(min).max(max).optional());

const strictOptionalPositiveInt = (): z.ZodType<number | undefined> =>
  z.preprocess(preprocessStrictInteger, z.number().int().positive().optional());

const strictOptionalNonNegativeInt = (): z.ZodType<number | undefined> =>
  z.preprocess(preprocessStrictInteger, z.number().int().nonnegative().optional());

/**
 * Raw CLI args schema — all fields optional because every flag is opt-in.
 */
const cliArgsSchema = z
  .object({
    // Connection
    mysql: z.array(z.string()).optional(),
    "mysql-host": z.string().optional(),
    "mysql-port": strictOptionalBoundedInt(1, 65535),
    "mysql-user": z.string().optional(),
    "mysql-password": z.string().optional(),
    "mysql-database": z.string().optional(),

    // Pool
    "pool-size": strictOptionalPositiveInt(),
    "pool-timeout": strictOptionalNonNegativeInt(),
    "pool-queue-limit": strictOptionalNonNegativeInt(),

    // Server
    config: z.string().optional(),
    "dump-config": z.boolean().optional(),
    transport: transportSchema.optional(),
    port: strictOptionalBoundedInt(1, 65535),
    "server-host": z.string().optional(),
    "tool-filter": z.string().optional(),
    name: z.string().optional(),

    // OAuth
    "oauth-enabled": z.boolean().optional(),
    "oauth-issuer": z.string().optional(),
    "oauth-audience": z.string().optional(),
    "oauth-jwks-uri": z.string().optional(),
    "oauth-clock-tolerance": strictOptionalNonNegativeInt(),

    // Security
    "auth-token": z.string().optional(),
    stateless: z.boolean().optional(),
    "enable-hsts": z.boolean().optional(),
    "trust-proxy": z.boolean().optional(),
    "log-level": logLevelSchema.optional(),
    "metrics-export": z.string().optional(),
    opentelemetry: z.boolean().optional(),

    // Audit
    "audit-log": z.string().optional(),
    "audit-redact": z.boolean().optional(),
    "audit-reads": z.boolean().optional(),
    "audit-log-max-size": strictOptionalNonNegativeInt(),
    "audit-backup": z.boolean().optional(),
    "audit-backup-data": z.boolean().optional(),
    "audit-backup-max-size": strictOptionalNonNegativeInt(),

    // I/O
    "allowed-io-roots": z.string().optional(),

    // Other
    version: z.boolean().optional(),
    help: z.boolean().optional(),
    json: z.boolean().optional(),
  })
  .partial();

/** Validated CLI args with coerced types. */
export type ValidatedCliArgs = z.infer<typeof cliArgsSchema>;

/**
 * Validate and coerce raw `util.parseArgs` values.
 *
 * @param values - The `values` object returned by `util.parseArgs`.
 * @returns Typed, validated CLI arguments.
 * @throws {z.ZodError} on validation failure.
 */
export function validateCliArgs(
  values: Record<string, string | boolean | string[] | undefined>,
): ValidatedCliArgs {
  // Normalise log-level (case-insensitive RFC 5424 + "warn" → "warning") before Zod parses
  const raw = { ...values };
  if (typeof raw["log-level"] === "string") {
    const normalized = raw["log-level"].trim().toLowerCase();
    raw["log-level"] = normalized === "warn" ? "warning" : normalized;
  }

  // Normalise transport to lowercase
  if (typeof raw["transport"] === "string") {
    raw["transport"] = raw["transport"].toLowerCase();
  }

  return cliArgsSchema.parse(raw);
}

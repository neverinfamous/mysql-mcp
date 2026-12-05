/**
 * MySQL Security - Encryption and SSL Tools
 *
 * Tools for SSL/TLS monitoring, encryption status, and password validation.
 */

import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  SecuritySslStatusOutputSchema,
  SecurityEncryptionStatusOutputSchema,
  SecurityPasswordValidateOutputSchema,
} from "../../schemas/security.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { ExtensionNotAvailableError } from "../../../../types/modules/errors.js";
import { logger } from "../../../../utils/logger.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { sanitizeLogText, sanitizeLogValue, redactSensitiveVariableMap } from "../../../../utils/log-sanitizer.js";

// =============================================================================
// Helpers
// =============================================================================

// =============================================================================
// Zod Schemas
// =============================================================================

const PasswordValidateSchemaBase = z.object({
  password: z.union([z.string().max(1024), z.number()]).optional().describe("Password to validate"),
  pass: z.union([z.string().max(1024), z.number()]).optional().describe("Alias for password"),
  pwd: z.union([z.string().max(1024), z.number()]).optional().describe("Alias for password"),
}).strict();

const PasswordValidateSchema = z.object({
  password: z.union([z.string().max(1024), z.number()]).describe("Password to validate").optional(),
  pass: z.union([z.string().max(1024), z.number()]).optional().describe("Alias for password"),
  pwd: z.union([z.string().max(1024), z.number()]).optional().describe("Alias for password"),
}).strict().transform((obj) => {
  const password = obj.password ?? obj.pass ?? obj.pwd;
  return { password: password !== undefined && password !== null ? String(password) : "" };
}).pipe(
  z.object({
    password: z.string().min(1, "Password cannot be empty").max(1024)
  })
);

// =============================================================================
// Tool Creation Functions
// =============================================================================

/**
 * Get SSL/TLS connection status
 */
const EMPTY_ARGS_SCHEMA = z.object({}).strict();

export function createSecuritySSLStatusTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_ssl_status",
    title: "MySQL SSL Status",
    description: "Get SSL/TLS connection and certificate status.",
    group: "security",
    inputSchema: EMPTY_ARGS_SCHEMA.describe("Takes no arguments. Any passed arguments will be rejected."),
    outputSchema: SecuritySslStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_ARGS_SCHEMA.parse(params);

        const [statusResult, varsResult] = await Promise.all([
          adapter.executeReadQuery("SHOW STATUS LIKE 'Ssl%'"),
          adapter.executeReadQuery("SHOW VARIABLES LIKE '%ssl%'"),
        ]);

        const status: Record<string, unknown> = Object.fromEntries(
          (statusResult.rows ?? []).map((r) => {
            const record = r;
            const varName =
              typeof record["Variable_name"] === "string"
                ? record["Variable_name"]
                : "";
            return [varName, record["Value"]];
          }),
        );

        const variables: Record<string, unknown> = Object.fromEntries(
          (varsResult.rows ?? []).map((r) => {
            const record = r;
            const varName =
              typeof record["Variable_name"] === "string"
                ? record["Variable_name"]
                : "";
            return [varName, record["Value"]];
          }),
        );

        // Helper to safely extract string values
        const str = (val: unknown, defaultVal = ""): string =>
          typeof val === "string" && val !== "" ? val : defaultVal;

        return withTokenEstimate({
          success: true,
          data: {
            sslEnabled: str(status["Ssl_cipher"]) !== "",
            currentCipher: sanitizeLogText(str(status["Ssl_cipher"], "None")),
            sslVersion: sanitizeLogText(str(status["Ssl_version"], "N/A")),
            serverCertVerification: false, // Unknown in recent versions via variables
            configuration: {
              sslCa: sanitizeLogText(str(variables["ssl_ca"])),
              sslCert: sanitizeLogText(str(variables["ssl_cert"])),
              sslKey: variables["ssl_key"] !== undefined && str(variables["ssl_key"]) !== "" ? "********" : "",
              requireSecureTransport: sanitizeLogText(
                str(variables["require_secure_transport"], "OFF"),
              ),
            },
            sessionStats: {
              acceptedConnects: sanitizeLogText(str(status["Ssl_accepts"], "0")),
              finishedConnects: sanitizeLogText(str(status["Ssl_finished_accepts"], "0")),
            },
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err, { module: "security", tool: "mysql_security_ssl_status" });
      }
    },
  };
}

async function queryTablespaceEncryption(adapter: MySQLAdapter): Promise<{
  encryptedTablespaces: Record<string, unknown>[];
  encryptedTablespaceCount: number;
}> {
  try {
    const tablespaceResult = await adapter.executeReadQuery(`
              /* admin */ SELECT
                  NAME,
                  ENCRYPTION,
                  COUNT(*) OVER() AS _total_count
              FROM information_schema.INNODB_TABLESPACES
              WHERE ENCRYPTION = 'Y'
              LIMIT 100
          `);
    const rows = tablespaceResult.rows ?? [];
    const encryptedTablespaceCount =
      rows.length > 0
        ? (toFiniteNumber(rows[0]?.["_total_count"]) ?? rows.length)
        : 0;
    const encryptedTablespaces = rows.map((row) => {
      if (!("_total_count" in row)) return row;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k !== "_total_count") {
          out[k] = v;
        }
      }
      return out;
    });
    return { encryptedTablespaces, encryptedTablespaceCount };
  } catch (err: unknown) {
    logger.warn("Encrypted tablespace lookup failed; omitting tablespace encryption details", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { encryptedTablespaces: [], encryptedTablespaceCount: 0 };
  }
}

async function handleEncryptionStatus(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    EMPTY_ARGS_SCHEMA.parse(params);

    const [keyringResult, tablespaceSummary, varsResult] = await Promise.all([
      adapter.executeReadQuery(`
            /* admin */ SELECT PLUGIN_NAME, PLUGIN_STATUS
            FROM information_schema.PLUGINS
            WHERE PLUGIN_NAME LIKE 'keyring%' AND PLUGIN_STATUS = 'ACTIVE'
        `),
      queryTablespaceEncryption(adapter),
      adapter.executeReadQuery("SHOW VARIABLES LIKE '%encrypt%'"),
    ]);

    const variables: Record<string, string> = Object.fromEntries(
      (varsResult.rows ?? []).map((r) => {
        const record = r;
        const varName =
          typeof record["Variable_name"] === "string"
            ? sanitizeLogText(record["Variable_name"])
            : "";
        const rawVal = record["Value"];
        const varVal =
          typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean"
            ? sanitizeLogText(String(rawVal))
            : "";
        return [varName, varVal];
      }),
    );

    return withTokenEstimate({
      success: true,
      data: {
        keyringPlugins: sanitizeLogValue(keyringResult.rows ?? []),
        keyringInstalled: (keyringResult.rows?.length ?? 0) > 0,
        encryptedTablespaces: sanitizeLogValue(tablespaceSummary.encryptedTablespaces),
        encryptedTablespaceCount: tablespaceSummary.encryptedTablespaceCount,
        encryptionSettings: redactSensitiveVariableMap(variables),
        tdeAvailable: (keyringResult.rows?.length ?? 0) > 0,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err, { module: "security", tool: "mysql_security_encryption_status" });
  }
}

/**
 * Check encryption status
 */
export function createSecurityEncryptionStatusTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_encryption_status",
    title: "MySQL Encryption Status",
    description: "Get Transparent Data Encryption (TDE) and keyring status.",
    group: "security",
    inputSchema: z.object({}).strict().describe("Takes no arguments. Any passed arguments will be rejected."),
    outputSchema: SecurityEncryptionStatusOutputSchema,
    requiredScopes: ["admin"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleEncryptionStatus(adapter, params),
  };
}

async function handlePasswordValidate(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { password } = PasswordValidateSchema.parse(params);

    const policyResult = await adapter.executeReadQuery(
      "SHOW VARIABLES LIKE 'validate_password%'",
    );

    const policy: Record<string, string> = Object.fromEntries(
      (policyResult.rows ?? []).map((r) => {
        const record = r;
        const varName =
          typeof record["Variable_name"] === "string"
            ? sanitizeLogText(record["Variable_name"])
            : "";
        const rawVal = record["Value"];
        const varVal =
          typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean"
            ? sanitizeLogText(String(rawVal))
            : "";
        return [varName, varVal];
      }),
    );

    if (Object.keys(policy).length === 0) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("validate_password"),
        { module: "security", tool: "mysql_security_password_validate" }
      );
    }

    const result = await adapter.executeReadQuery(
      "/* admin */ SELECT VALIDATE_PASSWORD_STRENGTH(?) AS strength",
      [password],
    );

    const row = result.rows?.[0];
    const strength = typeof row?.["strength"] === "number" ? row["strength"] : 0;

    let interpretation: string;
    if (strength >= 100) interpretation = "Very Strong";
    else if (strength >= 75) interpretation = "Strong";
    else if (strength >= 50) interpretation = "Medium";
    else if (strength >= 25) interpretation = "Weak";
    else interpretation = "Very Weak";

    return withTokenEstimate({
      success: true,
      data: {
        strength,
        interpretation,
        meetsPolicy: strength === 100, // MySQL returns 100 when policy is fully met
        policy,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();
    if (
      lower.includes("validate_password_strength") ||
      lower.includes("function")
    ) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("validate_password"),
        { module: "security", tool: "mysql_security_password_validate" }
      );
    }
    return formatHandlerErrorResponse(error, { module: "security", tool: "mysql_security_password_validate" });
  }
}

/**
 * Validate password strength
 */
export function createSecurityPasswordValidateTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_password_validate",
    title: "MySQL Password Validation",
    description:
      "Validate password strength using MySQL validate_password component. Note: Requires validate_password component to be installed.",
    group: "security",
    inputSchema: PasswordValidateSchemaBase,
    outputSchema: SecurityPasswordValidateOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handlePasswordValidate(adapter, params),
  };
}

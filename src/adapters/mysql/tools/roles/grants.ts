import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  RoleGrantsOutputSchema,
  RoleGrantPrivilegeOutputSchema,
} from "../../schemas/roles.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
import {
  validateIdentifier,
  validateMySQLUserHost,
  validateMySQLPrivilege,
} from "../../../../utils/validators.js";
import { READ_ONLY, WRITE } from "../../../../utils/annotations.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../../../../utils/sql-secret-redactor.js";

function nonEmptyRoleStr(val: string | undefined): string | undefined {
  return val !== undefined && val !== "" ? val : undefined;
}

export const RoleGrantsSchemaBase = z.object({
  role: z.string().max(128).optional().describe("Role name (e.g. 'my_role')"),
  name: z.string().max(128).optional().describe("Alias for role"),
  roleName: z.string().max(128).optional().describe("Alias for role"),
}).strict();

export const RoleGrantsSchema = RoleGrantsSchemaBase.refine(
  (val) => Boolean(nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName)),
  {
    message: "Must provide 'role', 'name', or 'roleName'",
  },
)  .transform((val) => {
    let role = nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName) ?? "";
    let roleHost = "%";
    if (role.includes("@")) {
      const parts = role.split("@");
      role = parts[0] ?? "";
      if (parts.length > 1) {
        roleHost = parts.slice(1).join("@");
      }
    }
    return { ...val, role, roleHost };
  });

export const RoleGrantPrivilegeSchemaBase = z.object({
  role: z.string().max(128).optional().describe("Role name"),
  name: z.string().max(128).optional().describe("Alias for role"),
  roleName: z.string().max(128).optional().describe("Alias for role"),
  privileges: z.union([z.array(z.string().max(64)).max(50), z.string().max(64)]).optional().describe("Array of privileges to grant"),
  privilege: z.string().max(64).optional().describe("Single privilege to grant"),
  database: z.string().max(64).default("*").describe("Database name or '*'"),
  schema: z.string().max(64).optional().describe("Alias for database"),
  db: z.string().max(64).optional().describe("Alias for database"),
  table: z.string().max(130).default("*").describe("Table name or '*'"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  on: z.string().max(130).optional().describe("Target object (e.g. 'db.table')"),
  object: z.string().max(130).optional().describe("Alias for on"),
}).strict();

export const RoleGrantPrivilegeSchema = RoleGrantPrivilegeSchemaBase.refine(
  (val) => Boolean(nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName)),
  {
    message: "Must provide 'role', 'name', or 'roleName'",
  },
)
  .refine(
    (val) => {
      const targetOn = val.on ?? val.object;
      if (targetOn !== undefined && targetOn !== "" && targetOn.split(".").length > 2) return false;
      return true;
    },
    {
      message: "Column-level privileges are not supported via the 'on' parameter. Use 'database' and 'table' for table-level grants, and provide at most 'db.table'.",
    }
  )
  .transform((val) => {
    let role = nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName) ?? "";
    let roleHost = "%";
    if (role.includes("@")) {
      const parts = role.split("@");
      role = parts[0] ?? "";
      if (parts.length > 1) {
        roleHost = parts.slice(1).join("@");
      }
    }
    const privsRaw = val.privileges ?? (val.privilege !== undefined && val.privilege !== "" ? [val.privilege] : []);
    const privileges = Array.isArray(privsRaw) ? privsRaw : [privsRaw];
    let database = val.db ?? val.schema ?? val.database;
    let table = val.tableName ?? val.table;
    const targetOn = val.on ?? val.object;

    if (targetOn !== undefined && targetOn !== "") {
      if (targetOn.includes(".")) {
        const [db, tbl] = targetOn.split(".");
        database = db !== undefined && db !== "" ? db : "*";
        table = tbl !== undefined && tbl !== "" ? tbl : "*";
      } else {
        database = targetOn;
      }
    }

    return { ...val, role, roleHost, privileges, database, table };
  })
  .refine((val) => val.privileges.length > 0, {
    message: "Must provide 'privileges' array or single 'privilege' string",
  })
  .refine((val) => !(val.database === "*" && val.table !== "*"), {
    message: "Cannot specify a table without a specific database. MySQL does not support granting on a specific table across all databases (*.table). Use database: '*' and table: '*' for global privileges, or provide a specific database.",
  });

async function executeRoleGrants(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { role, roleHost } = RoleGrantsSchema.parse(params);

    validateMySQLUserHost(role, "role");
    validateMySQLUserHost(roleHost, "host");

    const [checkSettled, grantsSettled] = await Promise.allSettled([
      adapter.executeReadQuery(
        `SELECT 1 FROM mysql.user WHERE User = ? AND Host = ? AND account_locked = 'Y' AND password_expired = 'Y' AND (authentication_string = '' OR authentication_string IS NULL)`,
        [role, roleHost],
      ),
      adapter.executeReadQuery(`SHOW GRANTS FOR '${role}'@'${roleHost}'`),
    ]);

    if (checkSettled.status === "rejected") {
      throw checkSettled.reason;
    }
    const checkResult = checkSettled.value;
    if (!checkResult.rows || checkResult.rows.length === 0) {
      const roleStr = roleHost === "%" ? role : `${role}@${roleHost}`;
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Role '${roleStr}' does not exist`,
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }

    if (grantsSettled.status === "rejected") {
      throw grantsSettled.reason;
    }
    const result = grantsSettled.value;
    const grants = (result.rows ?? []).map((r) => {
      const firstVal = Object.values(r)[0];
      const raw =
        typeof firstVal === "string" || typeof firstVal === "number" || typeof firstVal === "boolean"
          ? String(firstVal)
          : "";
      return sanitizeLogText(redactSqlCredentials(raw));
    });
    return withTokenEstimate({ success: true, data: { role: sanitizeLogText(role), grants, exists: true } });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

async function executeRoleGrant(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { role, roleHost, privileges, database, table } =
      RoleGrantPrivilegeSchema.parse(params);

    validateMySQLUserHost(role, "role");
    validateMySQLUserHost(roleHost, "host");

    for (const priv of privileges) {
      validateMySQLPrivilege(priv);
    }

    const checkResult = await adapter.executeReadQuery(
      `SELECT 1 FROM mysql.user WHERE User = ? AND Host = ? AND account_locked = 'Y' AND password_expired = 'Y' AND (authentication_string = '' OR authentication_string IS NULL)`,
      [role, roleHost],
    );
    if (!checkResult.rows || checkResult.rows.length === 0) {
      const roleStr = roleHost === "%" ? role : `${role}@${roleHost}`;
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Role '${roleStr}' does not exist`,
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }

    if (database !== "*") validateIdentifier(database, "database");
    if (table !== "*") validateIdentifier(table, "table");

    const db = database === "*" ? "*" : `\`${database}\``;
    const tbl = table === "*" ? "*" : `\`${table}\``;
    const onClause = database === "*" && table !== "*" ? tbl : `${db}.${tbl}`;

    await adapter.rawQuery(
      `GRANT ${privileges.join(", ")} ON ${onClause} TO '${role}'@'${roleHost}'`,
    );
    return withTokenEstimate({
      success: true,
      data: { role, privileges, database, table },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function getRoleGrantsTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    {
      name: "mysql_role_grants",
      title: "MySQL Role Grants",
      description: "List privileges granted to a role.",
      group: "roles",
      inputSchema: RoleGrantsSchemaBase,
      outputSchema: RoleGrantsOutputSchema,
      requiredScopes: ["read"],
      annotations: READ_ONLY,
      handler: async (params: unknown, _context: RequestContext) =>
        executeRoleGrants(adapter, params),
    },
    {
      name: "mysql_role_grant",
      title: "MySQL Grant to Role",
      description: "Grant privileges to a role.",
      group: "roles",
      inputSchema: RoleGrantPrivilegeSchemaBase,
      outputSchema: RoleGrantPrivilegeOutputSchema,
      requiredScopes: ["admin"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        executeRoleGrant(adapter, params),
    },
  ];
}

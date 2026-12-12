import { ZodError } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  RoleAssignOutputSchema,
  RoleRevokeOutputSchema,
  UserRolesOutputSchema,
} from "../../schemas/roles.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
import {
  validateIdentifier,
  validateMySQLPrivilege,
  validateMySQLUserHost,
} from "../../../../utils/validators.js";
import { READ_ONLY, WRITE } from "../../../../utils/annotations.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import {
  RoleAssignSchemaBase,
  RoleAssignSchema,
  RoleRevokeSchemaBase,
  RoleRevokeSchema,
  UserRolesSchemaBase,
  UserRolesSchema,
} from "./assign-schemas.js";

export {
  RoleAssignSchemaBase,
  RoleAssignSchema,
  RoleRevokeSchemaBase,
  RoleRevokeSchema,
  UserRolesSchemaBase,
  UserRolesSchema,
};

async function executeRoleAssign(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { role, roleHost, user, host, withAdminOption } =
      RoleAssignSchema.parse(params);

    validateMySQLUserHost(role, "role");
    validateMySQLUserHost(roleHost, "host");
    validateMySQLUserHost(user, "user");
    validateMySQLUserHost(host, "host");

    const [checkResult, userCheck] = await Promise.all([
      adapter.executeQuery(
        `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ? AND account_locked = 'Y' AND password_expired = 'Y' AND (authentication_string = '' OR authentication_string IS NULL))`,
        [role, roleHost],
      ),
      adapter.executeQuery(
        `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ?)`,
        [user, host],
      ),
    ]);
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
    if (!userCheck.rows || userCheck.rows.length === 0) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `User '${user}' at host '${host}' does not exist`,
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }

    let sql = `GRANT '${role}'@'${roleHost}' TO '${user}'@'${host}'`;
    if (withAdminOption) sql += " WITH ADMIN OPTION";
    await adapter.rawQuery(sql);
    await adapter.rawQuery(
      `SET DEFAULT ROLE '${role}'@'${roleHost}' TO '${user}'@'${host}'`,
    );
    return withTokenEstimate({ success: true, data: { role, user, host } });
  } catch (error: unknown) {
    if (error instanceof ZodError) {
      return formatHandlerErrorResponse(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("GRANT would create a loop")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          "Cannot assign a role to itself. The GRANT would create a loop.",
          "VALIDATION_ERROR",
          ErrorCategory.VALIDATION,
        ),
      );
    }
    if (message.includes("Unknown authorization ID")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          "User does not exist",
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

function roleOrUserNotFound(msg: string): unknown {
  return formatHandlerErrorResponse(
    new MySQLMcpError(msg, "OBJECT_NOT_FOUND", ErrorCategory.RESOURCE),
  );
}

async function revokeRoleFromUserWithRoleCheck(
  adapter: MySQLAdapter,
  role: string,
  roleHost: string,
  user: string,
  host: string,
): Promise<unknown> {
  validateMySQLUserHost(user, "user");
  validateMySQLUserHost(host, "host");

  const [roleCheck, userCheck, assignCheck] = await Promise.all([
    adapter.executeQuery(
      `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ? AND account_locked = 'Y' AND password_expired = 'Y' AND (authentication_string = '' OR authentication_string IS NULL))`,
      [role, roleHost],
    ),
    adapter.executeQuery(
      `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ?)`,
      [user, host],
    ),
    adapter.executeQuery(
      `(SELECT 1 FROM mysql.role_edges WHERE FROM_USER = ? AND FROM_HOST = ? AND TO_USER = ? AND TO_HOST = ?)`,
      [role, roleHost, user, host],
    ),
  ]);
  const roleStr = roleHost === "%" ? role : `${role}@${roleHost}`;
  if (!roleCheck.rows || roleCheck.rows.length === 0) {
    return roleOrUserNotFound(`Role '${roleStr}' does not exist`);
  }
  if (!userCheck.rows || userCheck.rows.length === 0) {
    return roleOrUserNotFound(`User '${user}' at host '${host}' does not exist`);
  }
  if (!assignCheck.rows || assignCheck.rows.length === 0) {
    return roleOrUserNotFound(`Role '${roleStr}' is not assigned to user '${user}'`);
  }

  await adapter.rawQuery(
    `REVOKE '${role}'@'${roleHost}' FROM '${user}'@'${host}'`,
  );
  return withTokenEstimate({ success: true, data: { role, user, host } });
}

async function revokePrivilegesFromRole(
  adapter: MySQLAdapter,
  role: string,
  roleHost: string,
  privileges: string[],
  database: string,
  table: string,
): Promise<unknown> {
  for (const priv of privileges) {
    validateMySQLPrivilege(priv);
  }

  if (database !== "*") validateIdentifier(database, "database");
  if (table !== "*") validateIdentifier(table, "table");

  const db = database === "*" ? "*" : `\`${database}\``;
  const tbl = table === "*" ? "*" : `\`${table}\``;
  const onClause = database === "*" && table !== "*" ? tbl : `${db}.${tbl}`;

  await adapter.rawQuery(
    `REVOKE ${privileges.join(", ")} ON ${onClause} FROM '${role}'@'${roleHost}'`,
  );
  return withTokenEstimate({
    success: true,
    data: { role, privileges, database, table },
  });
}

async function executeRoleRevoke(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { role, roleHost, user, host, privileges, database, table } =
      RoleRevokeSchema.parse(params);

    validateMySQLUserHost(role, "role");
    validateMySQLUserHost(roleHost, "host");

    if (user) {
      return await revokeRoleFromUserWithRoleCheck(
        adapter,
        role,
        roleHost,
        user,
        host,
      );
    }
    if (privileges.length > 0) {
      const checkResult = await adapter.executeQuery(
        `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ? AND account_locked = 'Y' AND password_expired = 'Y' AND (authentication_string = '' OR authentication_string IS NULL))`,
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
      return await revokePrivilegesFromRole(
        adapter,
        role,
        roleHost,
        privileges,
        database,
        table,
      );
    }
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "Must provide 'user' to revoke role from user, or 'privileges' to revoke privileges from role",
        "VALIDATION_ERROR",
        ErrorCategory.VALIDATION,
      ),
    );
  } catch (error: unknown) {
    if (error instanceof ZodError) {
      return formatHandlerErrorResponse(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Unknown authorization ID")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          "User does not exist",
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }
    if (message.includes("There is no such grant")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          "No such grant exists to revoke",
          "OBJECT_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

async function executeUserRoles(adapter: MySQLAdapter, params: unknown): Promise<unknown> {
  try {
    const { user, host } = UserRolesSchema.parse(params);
    validateMySQLUserHost(user, "user");
    validateMySQLUserHost(host, "host");

    const [userCheck, result] = await Promise.all([
      adapter.executeReadQuery(
        `(SELECT 1 FROM mysql.user WHERE User = ? AND Host = ?)`,
        [user, host],
      ),
      adapter.executeReadQuery(
        `(SELECT FROM_USER as roleName, FROM_HOST as roleHost, WITH_ADMIN_OPTION as admin FROM mysql.role_edges WHERE TO_USER=? AND TO_HOST=?)`,
        [user, host],
      ),
    ]);
    if (!userCheck.rows || userCheck.rows.length === 0) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(`User '${user}' at host '${host}' does not exist`, "OBJECT_NOT_FOUND", ErrorCategory.RESOURCE),
      );
    }

    return withTokenEstimate({
      success: true,
      data: {
        user: sanitizeLogText(user),
        host: sanitizeLogText(host),
        roles: sanitizeLogValue(result.rows ?? []),
      },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function getRoleAssignTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    {
      name: "mysql_role_assign",
      title: "MySQL Assign Role",
      description: "Assign a role to a user.",
      group: "roles",
      inputSchema: RoleAssignSchemaBase,
      outputSchema: RoleAssignOutputSchema,
      requiredScopes: ["admin"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        executeRoleAssign(adapter, params),
    },
    {
      name: "mysql_role_revoke",
      title: "MySQL Revoke Role",
      description: "Revoke a role from a user, or privileges from a role.",
      group: "roles",
      inputSchema: RoleRevokeSchemaBase,
      outputSchema: RoleRevokeOutputSchema,
      requiredScopes: ["admin"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        executeRoleRevoke(adapter, params),
    },
    {
      name: "mysql_user_roles",
      title: "MySQL User Roles",
      description: "List roles assigned to a user.",
      group: "roles",
      inputSchema: UserRolesSchemaBase,
      outputSchema: UserRolesOutputSchema,
      requiredScopes: ["read"],
      annotations: READ_ONLY,
      handler: async (params: unknown, _context: RequestContext) =>
        executeUserRoles(adapter, params),
    },
  ];
}

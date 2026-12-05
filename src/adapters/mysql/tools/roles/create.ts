import { isRecord } from "../../../../utils/type-guards.js";
import { z, ZodError } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { RoleCreateOutputSchema } from "../../schemas/roles.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
import { validateMySQLUserHost } from "../../../../utils/validators.js";
import { WRITE } from "../../../../utils/annotations.js";

function nonEmptyRoleStr(val: string | undefined): string | undefined {
  return val !== undefined && val !== "" ? val : undefined;
}

function preprocessRoleCreateBoolFlag(val: unknown): unknown {
  if (!isRecord(val)) return val;
  const raw = val["ifNotExists"];
  if (raw === "true") return { ...val, ifNotExists: true };
  if (raw === "false") return { ...val, ifNotExists: false };
  return val;
}

export const RoleCreateSchemaBase = z.object({
  name: z.string().max(128).optional().describe("Role name"),
  role: z.string().max(128).optional().describe("Alias for name"),
  roleName: z.string().max(128).optional().describe("Alias for name"),
  ifNotExists: z.boolean().optional().describe("Add IF NOT EXISTS clause (default: false)"),
}).strict();

export const RoleCreateSchema = z.preprocess(
  preprocessRoleCreateBoolFlag,
  RoleCreateSchemaBase.extend({
    ifNotExists: z.boolean().default(false),
  }),
).refine(
  (val) => Boolean(nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.roleName)),
  {
    message: "Must provide 'name', 'role', or 'roleName'",
  },
).transform((val) => {
  const rawName = nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.roleName) ?? "";
  let name = rawName;
  let roleHost = "%";
  if (name.includes("@")) {
    const parts = name.split("@");
    name = parts[0] ?? "";
    if (parts.length > 1) {
      roleHost = parts.slice(1).join("@");
    }
  }
  return { ...val, rawName, name, roleHost };
});

function extractRoleNameFromParams(params: unknown): string {
  if (params === null || typeof params !== "object") return "unknown";
  const record = (isRecord(params) ? params : {});
  for (const key of ["name", "role", "roleName"]) {
    if (typeof record[key] === "string") return record[key];
  }
  return "unknown";
}

async function executeRoleCreate(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { rawName, name, roleHost, ifNotExists } =
      RoleCreateSchema.parse(params);
    validateMySQLUserHost(name, "role");
    validateMySQLUserHost(roleHost, "host");

    if (ifNotExists) {
      const checkResult = await adapter.executeQuery(
        `SELECT account_locked, password_expired, authentication_string FROM mysql.user WHERE User = ? AND Host = ?`,
        [name, roleHost],
      );

      if (checkResult.rows && checkResult.rows.length > 0) {
        const row = checkResult.rows[0];
        if (!row) {
          throw new Error("Unexpected empty row data");
        }
        const isRole =
          row["account_locked"] === "Y" &&
          row["password_expired"] === "Y" &&
          (row["authentication_string"] === "" ||
            row["authentication_string"] === null);

        if (isRole) {
          return withTokenEstimate({
            success: true,
            data: {
              skipped: true,
              roleName: rawName,
              reason: "Role already exists",
            },
          });
        }
        return formatHandlerErrorResponse(
          new MySQLMcpError(
            `Cannot create role '${rawName}': A normal user with this name already exists`,
            "OBJECT_ALREADY_EXISTS",
            ErrorCategory.RESOURCE,
          ),
        );
      }
    }

    const clause = ifNotExists ? "IF NOT EXISTS " : "";
    await adapter.executeQuery(
      `CREATE ROLE ${clause}'${name}'@'${roleHost}'`,
    );
    return withTokenEstimate({ success: true, data: { roleName: rawName } });
  } catch (error: unknown) {
    if (error instanceof ZodError) {
      return formatHandlerErrorResponse(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Operation CREATE ROLE failed")) {
      const roleName = extractRoleNameFromParams(params);
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Role '${roleName}' already exists`,
          "OBJECT_ALREADY_EXISTS",
          ErrorCategory.RESOURCE,
        ),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

export function getRoleCreateTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_role_create",
    title: "MySQL Create Role",
    description: "Create a new role.",
    group: "roles",
    inputSchema: RoleCreateSchemaBase,
    outputSchema: RoleCreateOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) =>
      executeRoleCreate(adapter, params),
  };
}

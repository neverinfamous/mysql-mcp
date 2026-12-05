import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { RoleListOutputSchema } from "../../schemas/roles.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";

export const RoleListSchemaBase = z.object({
  pattern: z.string().max(128).optional().describe("Filter pattern (LIKE syntax)"),
  name: z.string().max(128).optional().describe("Alias for pattern"),
  role: z.string().max(128).optional().describe("Alias for pattern"),
  roleName: z.string().max(128).optional().describe("Alias for pattern"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Max results (default: 50, max: 100)"),
}).strict();

function nonEmptyOrUndef(val: string | undefined): string | undefined {
  return val !== undefined && val !== "" ? val : undefined;
}

export const RoleListSchema = z.object({
  pattern: z.string().max(128).optional(),
  name: z.string().max(128).optional(),
  role: z.string().max(128).optional(),
  roleName: z.string().max(128).optional(),
  limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100)).default(50),
}).strict().transform((val) => {
  const pattern =
    nonEmptyOrUndef(val.pattern) ??
    nonEmptyOrUndef(val.name) ??
    nonEmptyOrUndef(val.role) ??
    nonEmptyOrUndef(val.roleName);
  return {
    limit: val.limit,
    ...(pattern !== undefined ? { pattern } : {}),
  };
});

export function getRoleListTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_role_list",
    title: "MySQL List Roles",
    description: "List all roles defined in MySQL.",
    group: "roles",
    inputSchema: RoleListSchemaBase,
    outputSchema: RoleListOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { pattern, limit } = RoleListSchema.parse(params);
        let query = `WITH _dummy AS (SELECT 1) SELECT u.User as roleName, u.Host FROM mysql.user u
                    WHERE u.account_locked='Y' AND u.password_expired='Y' AND (u.authentication_string='' OR u.authentication_string IS NULL)`;
        const args: unknown[] = [];
        if (pattern !== undefined && pattern !== "") {
          query += ` AND u.User LIKE ?`;
          args.push(pattern);
        }
        if (limit) {
          query += ` LIMIT ${limit}`;
        }
        const result = await adapter.executeReadQuery(query, args);
        const data = {
          roles: sanitizeLogValue(result.rows ?? []),
          count: result.rows?.length ?? 0,
        };
        return withTokenEstimate({ success: true, data });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

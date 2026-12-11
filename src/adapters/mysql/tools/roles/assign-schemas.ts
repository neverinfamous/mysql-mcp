import { z } from "zod";

function nonEmptyRoleStr(val: string | undefined): string | undefined {
  return val !== undefined && val !== "" ? val : undefined;
}

export const RoleAssignSchemaBase = z.object({
  role: z.string().max(128).optional().describe("Role name"),
  name: z.string().max(128).optional().describe("Alias for role"),
  roleName: z.string().max(128).optional().describe("Alias for role"),
  user: z.string().max(128).optional().describe("User name"),
  toUser: z.string().max(128).optional().describe("Alias for user"),
  userName: z.string().max(128).optional().describe("Alias for user"),
  username: z.string().max(128).optional().describe("Alias for user"),
  host: z.string().max(255).default("%").describe("Host name"),
  withAdminOption: z.boolean().default(false).describe("Grant with admin option"),
}).strict();

export const RoleAssignSchema = RoleAssignSchemaBase.refine((val) => Boolean(nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName)), {
  error: "Must provide 'role', 'name', or 'roleName'",
})
  .refine((val) => Boolean(nonEmptyRoleStr(val.user) ?? nonEmptyRoleStr(val.toUser) ?? nonEmptyRoleStr(val.userName) ?? nonEmptyRoleStr(val.username)), {
    error: "Must provide 'user', 'toUser', 'userName', or 'username'",
  })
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
    let user = nonEmptyRoleStr(val.user) ?? nonEmptyRoleStr(val.toUser) ?? nonEmptyRoleStr(val.userName) ?? nonEmptyRoleStr(val.username) ?? "";
    let host = val.host;
    if (user.includes("@")) {
      const parts = user.split("@");
      user = parts[0] ?? "";
      if (parts.length > 1) {
        host = parts.slice(1).join("@");
      }
    }
    return { ...val, role, roleHost, user, host };
  });

export const RoleRevokeSchemaBase = z.object({
  role: z.string().max(128).optional().describe("Role name"),
  name: z.string().max(128).optional().describe("Alias for role"),
  roleName: z.string().max(128).optional().describe("Alias for role"),
  user: z.string().max(128).optional().describe("User name"),
  fromUser: z.string().max(128).optional().describe("Alias for user"),
  userName: z.string().max(128).optional().describe("Alias for user"),
  username: z.string().max(128).optional().describe("Alias for user"),
  host: z.string().max(255).default("%").describe("Host name"),
  privileges: z.union([z.string().max(64), z.array(z.string().max(64)).max(50)]).optional().describe("Privileges to revoke"),
  privilege: z.string().max(64).optional().describe("Single privilege to revoke"),
  database: z.string().max(64).optional().describe("Database name or '*'"),
  schema: z.string().max(64).optional().describe("Alias for database"),
  db: z.string().max(64).optional().describe("Alias for database"),
  table: z.string().max(130).optional().describe("Table name or '*'"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  on: z.string().max(130).optional().describe("Target object (e.g. 'db.table')"),
  object: z.string().max(130).optional().describe("Alias for on"),
}).strict();

export const RoleRevokeSchema = RoleRevokeSchemaBase.refine((val) => Boolean(nonEmptyRoleStr(val.role) ?? nonEmptyRoleStr(val.name) ?? nonEmptyRoleStr(val.roleName)), {
  error: "Must provide 'role', 'name', or 'roleName'",
})
  .refine(
    (val) =>
      Boolean(val.user) ||
      Boolean(val.fromUser) ||
      Boolean(val.userName) ||
      Boolean(val.username) ||
      Boolean(val.privileges) ||
      Boolean(val.privilege),
    {
      error: "Must provide 'user'/'fromUser'/'userName'/'username' OR 'privileges'/'privilege'",
    },
  )
  .refine(
    (val) => {
      const hasUser = Boolean(val.user) || Boolean(val.fromUser) || Boolean(val.userName) || Boolean(val.username);
      const hasPriv = Boolean(val.privileges) || Boolean(val.privilege);
      return !(hasUser && hasPriv);
    },
    {
      error: "Cannot provide both user and privileges. Use 'user' to revoke a role, or 'privileges' to revoke specific privileges.",
    },
  )
  .refine(
    (val) => {
      const targetOn = val.on ?? val.object;
      if (targetOn !== undefined && targetOn !== "" && targetOn.split(".").length > 2) return false;
      return true;
    },
    {
      error: "Column-level privileges are not supported via the 'on' parameter. Use 'database' and 'table' for table-level revokes, and provide at most 'db.table'.",
    },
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
    let user = nonEmptyRoleStr(val.user) ?? nonEmptyRoleStr(val.fromUser) ?? nonEmptyRoleStr(val.userName) ?? nonEmptyRoleStr(val.username) ?? "";
    let host = val.host;
    if (user.includes("@")) {
      const parts = user.split("@");
      user = parts[0] ?? "";
      if (parts.length > 1) {
        host = parts.slice(1).join("@");
      }
    }
    const privsRaw = val.privileges ?? (val.privilege !== undefined && val.privilege !== "" ? [val.privilege] : []);
    const privileges = Array.isArray(privsRaw) ? privsRaw : [privsRaw];
    let database = val.database ?? val.db ?? val.schema ?? "*";
    let table = val.table ?? val.tableName ?? "*";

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

    return { ...val, role, roleHost, user, host, privileges, database, table };
  })
  .refine((val) => {
    if (val.privileges.length > 0) {
      return !(val.database === "*" && val.table !== "*");
    }
    return true;
  }, {
    error: "Cannot specify a table without a specific database. MySQL does not support revoking on a specific table across all databases (*.table). Use database: '*' and table: '*' for global privileges, or provide a specific database.",
  });

export const UserRolesSchemaBase = z.object({
  user: z.string().max(128).optional().describe("User name"),
  targetUser: z.string().max(128).optional().describe("Alias for user"),
  userName: z.string().max(128).optional().describe("Alias for user"),
  username: z.string().max(128).optional().describe("Alias for user"),
  host: z.string().max(255).default("%").describe("Host name"),
}).strict();

export const UserRolesSchema = UserRolesSchemaBase.refine(
  (val) => Boolean(nonEmptyRoleStr(val.user) ?? nonEmptyRoleStr(val.targetUser) ?? nonEmptyRoleStr(val.userName) ?? nonEmptyRoleStr(val.username)),
  {
    error: "Must provide 'user', 'targetUser', 'userName', or 'username'",
  },
).transform((val) => {
  let user = nonEmptyRoleStr(val.user) ?? nonEmptyRoleStr(val.targetUser) ?? nonEmptyRoleStr(val.userName) ?? nonEmptyRoleStr(val.username) ?? "";
  let host = val.host;
  if (user.includes("@")) {
    const parts = user.split("@");
    user = parts[0] ?? "";
    if (parts.length > 1) {
      host = parts.slice(1).join("@");
    }
  }
  return { ...val, user, host };
});

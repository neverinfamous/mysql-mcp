import { z } from "zod";
import { ShellToolBaseSchema } from "./base.js";

// --- ShellConnect ---
export const ShellConnectSchema = ShellToolBaseSchema.extend({
  uri: z.string().max(1024).optional().describe("Connection URI (e.g., user@host:port)"),
  user: z.string().max(128).optional().describe("Username for connection"),
  password: z.string().max(512).optional().describe("Password for connection"),
  host: z.string().max(255).optional().describe("Host for connection"),
  port: z.number().int().min(1).max(65535).optional().describe("Port for connection"),
  database: z.string().max(64).optional().describe("Default database/schema"),
  sslMode: z
    .enum(["DISABLED", "REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY"])
    .optional()
    .describe("SSL mode for connection"),
}).strict();

// --- ShellDisconnect ---
export const ShellDisconnectSchema = ShellToolBaseSchema.extend({
  force: z
    .boolean()
    .optional()
    .default(false)
    .describe("Force disconnection ignoring active transactions"),
}).strict();

import { z } from "zod";

const PortNumberSchema = z.number().int().min(1).max(65535);

// =============================================================================
// ProxySQL Configuration
// =============================================================================

export const ProxySQLConfigSchema = z.object({
  host: z.string().default("localhost"),
  port: PortNumberSchema.default(6032),
  user: z.string().default("admin"),
  password: z.string().default("admin"),
});

export type ProxySQLConfig = z.infer<typeof ProxySQLConfigSchema>;

// =============================================================================
// Stats Response Types
// =============================================================================

export const ProxySQLServerSchema = z
  .object({
    hostgroup_id: z.number(),
    hostname: z.string(),
    port: PortNumberSchema,
    status: z.string(),
    weight: z.number().optional(),
    compression: z.number().optional(),
    max_connections: z.number().optional(),
    max_replication_lag: z.number().optional(),
    use_ssl: z.number().optional(),
    max_latency_ms: z.number().optional(),
    comment: z.string().optional(),
  })
  .loose();

export type ProxySQLServer = z.infer<typeof ProxySQLServerSchema>;

export const ProxySQLHostgroupSchema = z
  .object({
    hostgroup_id: z.number(),
    hostname: z.string(),
    port: PortNumberSchema,
    status: z.string(),
    ConnUsed: z.number().optional(),
    ConnFree: z.number().optional(),
    ConnOK: z.number().optional(),
    ConnERR: z.number().optional(),
    MaxConnUsed: z.number().optional(),
    Queries: z.number().optional(),
    Bytes_data_sent: z.number().optional(),
    Bytes_data_recv: z.number().optional(),
    Latency_us: z.number().optional(),
  })
  .loose();

export type ProxySQLHostgroup = z.infer<typeof ProxySQLHostgroupSchema>;

export const ProxySQLQueryRuleSchema = z
  .object({
    rule_id: z.coerce.number(),
    active: z.coerce.number().optional(),
    username: z.string().nullable().optional(),
    schemaname: z.string().nullable().optional(),
    client_addr: z.string().nullable().optional(),
    proxy_addr: z.string().nullable().optional(),
    proxy_port: z.coerce.number().int().min(1).max(65535).nullable().optional(),
    digest: z.string().nullable().optional(),
    match_digest: z.string().nullable().optional(),
    match_pattern: z.string().nullable().optional(),
    negate_match_pattern: z.coerce.number().optional(),
    re_modifiers: z.string().nullable().optional(),
    replace_pattern: z.string().nullable().optional(),
    destination_hostgroup: z.coerce.number().optional(),
    cache_ttl: z.coerce.number().optional(),
    cache_empty_result: z.coerce.number().nullable().optional(),
    cache_timeout: z.coerce.number().nullable().optional(),
    reconnect: z.coerce.number().nullable().optional(),
    timeout: z.coerce.number().nullable().optional(),
    retries: z.coerce.number().nullable().optional(),
    delay: z.coerce.number().nullable().optional(),
    next_query_flagIN: z.coerce.number().nullable().optional(),
    mirror_flagOUT: z.coerce.number().nullable().optional(),
    mirror_hostgroup: z.coerce.number().nullable().optional(),
    error_msg: z.string().nullable().optional(),
    OK_msg: z.string().nullable().optional(),
    sticky_conn: z.coerce.number().nullable().optional(),
    multiplex: z.coerce.number().optional(),
    gtid_from_hostgroup: z.coerce.number().nullable().optional(),
    log: z.coerce.number().nullable().optional(),
    apply: z.coerce.number().optional(),
    flagIN: z.coerce.number().optional(),
    flagOUT: z.coerce.number().optional(),
    attributes: z.string().nullable().optional(),
    comment: z.string().nullable().optional(),
  })
  .loose();

export type ProxySQLQueryRule = z.infer<typeof ProxySQLQueryRuleSchema>;

export const ProxySQLQueryDigestSchema = z
  .object({
    hostgroup: z.coerce.number(),
    schemaname: z.string().nullable().optional(),
    username: z.string().nullable().optional(),
    digest: z.string(),
    digest_text: z.string(),
    count_star: z.coerce.number(),
    first_seen: z.coerce.number().optional(),
    last_seen: z.coerce.number().optional(),
    sum_time: z.coerce.number().optional(),
    min_time: z.coerce.number().optional(),
    max_time: z.coerce.number().optional(),
  })
  .loose();

export type ProxySQLQueryDigest = z.infer<typeof ProxySQLQueryDigestSchema>;

export const ProxySQLConnectionPoolSchema = z
  .object({
    hostgroup: z.number(),
    srv_host: z.string(),
    srv_port: PortNumberSchema,
    status: z.string(),
    ConnUsed: z.number(),
    ConnFree: z.number(),
    ConnOK: z.number(),
    ConnERR: z.number(),
    MaxConnUsed: z.number(),
    Queries: z.number(),
    Bytes_data_sent: z.number(),
    Bytes_data_recv: z.number(),
    Latency_us: z.number(),
  })
  .loose();

export type ProxySQLConnectionPool = z.infer<
  typeof ProxySQLConnectionPoolSchema
>;

export const ProxySQLUserSchema = z
  .object({
    username: z.string(),
    password: z.string().optional(),
    active: z.number().optional(),
    use_ssl: z.number().optional(),
    default_hostgroup: z.number().optional(),
    default_schema: z.string().optional(),
    transaction_persistent: z.number().optional(),
    max_connections: z.number().optional(),
    comment: z.string().optional(),
  })
  .loose();

export type ProxySQLUser = z.infer<typeof ProxySQLUserSchema>;

export const ProxySQLGlobalVariableSchema = z
  .object({
    variable_name: z.string(),
    variable_value: z.string(),
  })
  .loose();

export type ProxySQLGlobalVariable = z.infer<
  typeof ProxySQLGlobalVariableSchema
>;

export const ProxySQLMemoryStatsSchema = z
  .object({
    Variable_Name: z.string(),
    Variable_Value: z.string(),
  })
  .loose();

export type ProxySQLMemoryStats = z.infer<typeof ProxySQLMemoryStatsSchema>;

export const ProxySQLProcessSchema = z
  .object({
    SessionID: z.number().optional(),
    user: z.string().optional(),
    db: z.string().optional(),
    cli_host: z.string().optional(),
    cli_port: PortNumberSchema.optional(),
    hostgroup: z.number().optional(),
    srv_host: z.string().optional(),
    srv_port: PortNumberSchema.optional(),
    command: z.string().optional(),
    time_ms: z.number().optional(),
    info: z.string().optional(),
  })
  .loose();

export type ProxySQLProcess = z.infer<typeof ProxySQLProcessSchema>;

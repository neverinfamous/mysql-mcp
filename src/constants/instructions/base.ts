export const INSTRUCTIONS = `# mysql-mcp (MySQL MCP Server)

## Quick Access

| Purpose         | Action                    |
| --------------- | ------------------------- |
| Database schema | \`mysql://schema\` resource |
| Server health   | \`mysql://health\` resource |
| Capabilities    | \`mysql://capabilities\` resource |
| Live Metrics    | \`mysql://metrics\` resource|
| Tool help       | \`mysql://help\` resource   |

## Help Resources

Read \`mysql://help\` for the enabled tool-group directory, or \`mysql://help/gotchas\` for critical usage patterns.
Read \`mysql://help/{group}\` for group-specific tool reference.
Only help resources for your enabled tool groups are listed in \`mysql://help\`.
If available in your workspace, refer to the \`/mysql-mcp\` agent skill for ecosystem orchestration, infrastructure setup, and routing to companion skills (\`mysql\`, \`mysql-router\`, \`proxysql\`, \`mysqlsh\`, \`datadog\`, \`opentelemetry\`).

## Structured Errors

All tools return \`{success: false, error, code, category, suggestion, recoverable}\` — never raw MCP exceptions.
Table-querying tools return \`{exists: false, table}\` for nonexistent tables (P154 pattern).

Error codes include: \`CONNECTION_ERROR\`, \`QUERY_ERROR\`, \`VALIDATION_ERROR\`, \`AUTHENTICATION_ERROR\`,
\`AUTHORIZATION_ERROR\`, \`TRANSACTION_ERROR\`, \`TIMEOUT_ERROR\`, \`RATE_LIMIT_ERROR\`, \`CONFLICT_ERROR\`,
\`EXTENSION_MISSING\`, plus auto-refined codes like \`TABLE_NOT_FOUND\`, \`DUPLICATE_KEY\`, \`DEADLOCK\`.

## Subscriptions

The server supports MCP \`resources/subscribe\` for live updates. Subscribable URIs include:
- \`mysql://health\`: Polled every 60 seconds for health changes.
- \`mysql://schema\`, \`mysql://tables\`, \`mysql://table/{name}\`: Event-driven notifications on DDL changes.

## Security Sandbox

Tools interacting with the filesystem (like \`backup\` or \`shell\` tools) operate within a strict sandbox. All file paths provided as arguments must be absolute and reside within the directories explicitly permitted by the \`ALLOWED_IO_ROOTS\` server configuration.

## Session Lifecycle (HTTP Mode)

HTTP sessions have a **30-minute idle timeout** and a **24-hour absolute TTL**. Sessions expire automatically — clients should expect \`400\` (\`Session not found or invalid session ID\`) after idle eviction or \`401\` (\`Unauthorized: Session absolute TTL expired\`) after exceeding the maximum lifetime, and must re-initialize.

## Configuration

The server supports \`.yaml\` or \`.json\` configuration files via the \`--config <path>\` flag. Configuration follows a strict precedence hierarchy:
1. **CLI flags** (highest priority)
2. **Environment variables**
3. **Configuration file**
4. **Defaults** (lowest priority)

You can verify the final merged configuration the server will use by running with the \`--dump-config\` flag.

## Skill Injection

When AI agents use the MCP prompts to generate database queries or schema designs, the server can dynamically inject a directive pointing to the \`mysql-mcp\` agent skill. This ensures that consuming agents strictly adhere to production boundaries (e.g., parameterized queries, connection pooling). This behavior is driven by the \`MYSQL_SKILL_PATH\` environment variable, which defines the path to the skill markdown file.`;

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createMockMySQLAdapter,
  createMockQueryResult,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";
import { getSecurityTools } from "../security/index.js";

describe("Security Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;
  let tools: ReturnType<typeof getSecurityTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
    tools = getSecurityTools(mockAdapter );
  });

  describe("mysql_security_audit", () => {
    it("should first check for audit log table", async () => {
      // Check table exists (fail)
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      // Check performance schema fallback
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { event: "SELECT", user: "root", startTime: 123456 },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      const result = (await tool?.handler({ limit: 10, user: "root" }, mockContext));

      expect(result.data.source).toBe("performance_schema");
      expect(result.data.events).toHaveLength(1);
    });

    it("should query mysql.audit_log if exists", async () => {
      // Check table exists (success)
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "audit_log" }]),
      );

      // Query audit log
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ event_type: "CONNECT", user: "root" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      const result = (await tool?.handler(
        { limit: 10, user: "root" },
        mockContext,
      ));

      expect(result.data.source).toBe("mysql.audit_log");
      expect(result.data.events).toHaveLength(1);
      const queryArgs = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(queryArgs).toContain("%root%");
    });

    it("should filter by start time", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "audit_log" }]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      await tool?.handler({ startTime: "2023-01-01" }, mockContext);

      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("timestamp >= ?");
    });

    it("should filter by event type and start time in main audit log", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "audit_log" }]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      await tool?.handler(
        { eventType: "CONNECT", startTime: "2023-01-01" },
        mockContext,
      );

      const callArgs = mockAdapter.executeReadQuery.mock.calls[1];
      const query = callArgs[0];
      const params = callArgs[1];

      expect(query).toContain("event_type = ?");
      expect(query).toContain("timestamp >= ?");
      expect(params).toContain("CONNECT");
      expect(params).toContain("2023-01-01");
    });

    it("should handle audit log unavailable", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Connect error"));

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      const result = (await tool?.handler({ user: "root" }, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "[ERROR] [security] [UNKNOWN_ERROR] Connect error (context: mysql_security_audit)",
      );
    });

    it("should return authorization error for access-denied response", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find((t) => t.name === "mysql_security_audit");
      const result = (await tool?.handler({ user: "root" }, mockContext));

      expect(result.success).toBe(false);
      expect(result.code).toBe("AUTHORIZATION_ERROR");
      expect(result.error).toContain("Access denied");
    });
  });

  describe("mysql_security_firewall_rules", () => {
    it("should list firewall rules", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Name: "MYSQL_FIREWALL", Status: "ACTIVE" }])
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { USERHOST: "root@localhost", MODE: "RECORDING" },
        ]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { USERHOST: "root@localhost", RULE: "SELECT * FROM users" },
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_rules",
      );
      const result = (await tool?.handler(
        { user: "root" },
        mockContext,
      ));

      expect(result.data.userCount).toBe(1);
      expect(result.data.ruleCount).toBe(1);
      expect(result.data.rules[0].RULE).toBe("SELECT * FROM users");
    });

    it("should filter by mode", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Name: "MYSQL_FIREWALL", Status: "ACTIVE" }])
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_rules",
      );
      await tool?.handler({ mode: "PROTECTING" }, mockContext);

      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("MODE = ?");
    });

    it("should handle firewall tables access denied error", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_rules",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.success).toBe(false);
      expect(result.code).toBe("AUTHORIZATION_ERROR");
      expect(result.error).toContain("Access denied");
    });
  });

  describe("mysql_security_firewall_status", () => {
    it("should return installed status if plugin found", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Name: "mysql_firewall", Status: "ACTIVE" },
        ]),
      );

      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "mysql_firewall_mode", Value: "ON" },
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.installed).toBe(true);
      expect(result.data.configuration).toHaveProperty(
        "mysql_firewall_mode",
        "ON",
      );
    });

    it("should return not installed if plugin missing", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.installed).toBe(false);
      expect(result.data.message).toContain("not installed");
    });

    it("should handle plugin check failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("DB Error"));

      const tool = tools.find(
        (t) => t.name === "mysql_security_firewall_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toContain("DB Error");
    });
  });

  describe("mysql_security_mask_data", () => {
    it("should masking email", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        {
          value: "john.doe@example.com",
          type: "email",
        },
        mockContext,
      ));

      expect(result.data.masked).toBe("j******e@example.com");
    });

    it("should mask different types correctly", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");

      // Email without @
      const resNoAt = (await tool?.handler(
        { value: "invalid-email", type: "email" },
        mockContext,
      ));
      expect(resNoAt.data.masked).toBe("*************");

      // Phone
      const resPhone = (await tool?.handler(
        { value: "1234567890", type: "phone" },
        mockContext,
      ));
      expect(resPhone.data.masked).toBe("******7890");

      // SSN
      const resSSN = (await tool?.handler(
        { value: "123-45-6789", type: "ssn" },
        mockContext,
      ));
      expect(resSSN.data.masked).toBe("***-**-6789");

      // Credit Card
      const resCC = (await tool?.handler(
        { value: "1234567812345678", type: "credit_card" },
        mockContext,
      ));
      expect(resCC.data.masked).toBe("1234********5678");

      // Partial
      const resPartial = (await tool?.handler(
        { value: "abcdef", type: "partial", keepFirst: 2, keepLast: 2 },
        mockContext,
      ));
      expect(resPartial.data.masked).toBe("ab**ef");

      // Default fallback
      // We need to force a type that falls through or just check specific logic
      // Since we can't pass invalid enum via Zod, we trust the switch default handles odd input if it could bypass Zod
      // But Zod prevents it. However, the switch has a default case.
      // Let's assume typescript-eslint doesn't complain about unreachable code if we force it
    });

    it("should mask credit card", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        {
          value: "1234-5678-9012-3456",
          type: "credit_card",
        },
        mockContext,
      ));

      expect(result.data.masked).toBe("1234-****-****-3456");
    });

    it("should omit original by default when masking", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = await tool?.handler(
        { value: "123", type: "credit_card" },
        mockContext,
      );

      expect(result.data.original).toBeUndefined();
      expect(result.data.masked).toBe("***");
    });

    it("should fully mask short credit card values with warning", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        { value: "123", type: "credit_card", includeOriginal: true },
        mockContext,
      ));

      expect(result.data.original).toBe("123");
      expect(result.data.masked).toBe("***");
      expect(result.data.type).toBe("credit_card");
      expect(result.data.warning).toContain("too short");
    });

    it("should fully mask 8-digit credit card values with warning", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        { value: "12345678", type: "credit_card", includeOriginal: true },
        mockContext,
      ));

      expect(result.data.original).toBe("12345678");
      expect(result.data.masked).toBe("********");
      expect(result.data.type).toBe("credit_card");
      expect(result.data.warning).toContain("too short");
    });

    it("should return warning when partial masking is ineffective", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        { value: "AB", type: "partial", keepFirst: 5, keepLast: 5, includeOriginal: true },
        mockContext,
      ));

      expect(result.data.original).toBe("AB");
      expect(result.data.masked).toBe("AB");
      expect(result.data.type).toBe("partial");
      expect(result.data.warning).toContain("Masking ineffective");
    });

    it("should return warning for empty string partial masking", async () => {
      const tool = tools.find((t) => t.name === "mysql_security_mask_data");
      const result = (await tool?.handler(
        { value: "", type: "partial", keepFirst: 0, keepLast: 0, includeOriginal: true },
        mockContext,
      ));

      expect(result.data.original).toBe("");
      expect(result.data.masked).toBe("");
      expect(result.data.type).toBe("partial");
      expect(result.data.warning).toContain("Masking ineffective");
    });
  });

  describe("mysql_security_password_validate", () => {
    it("should return password strength", async () => {
      // Variables (checked first to detect component)
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "STRONG" },
        ]),
      );
      // VALIDATE_PASSWORD_STRENGTH
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ strength: 100 }]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_password_validate",
      );
      const result = (await tool?.handler(
        { password: "StrongPassword123!" },
        mockContext,
      ));

      expect(result.data.strength).toBe(100);
      expect(result.data.interpretation).toBe("Very Strong");
      expect(result.data.policy).toHaveProperty(
        ["validate_password.policy"],
        "STRONG",
      );
    });

    it("should handle different password strengths", async () => {
      const tool = tools.find(
        (t) => t.name === "mysql_security_password_validate",
      );

      // Strong
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "MEDIUM" },
        ]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ strength: 75 }]),
      );
      const resultStrong = (await tool?.handler(
        { password: "Strong1" },
        mockContext,
      ));
      expect(resultStrong.data.interpretation).toBe("Strong");

      // Medium
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "MEDIUM" },
        ]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ strength: 50 }]),
      );
      const resultMedium = (await tool?.handler(
        { password: "Medium1" },
        mockContext,
      ));
      expect(resultMedium.data.interpretation).toBe("Medium");

      // Weak
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "MEDIUM" },
        ]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ strength: 25 }]),
      );
      const resultWeak = (await tool?.handler(
        { password: "Weak1" },
        mockContext,
      ));
      expect(resultWeak.data.interpretation).toBe("Weak");

      // Very Weak
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "MEDIUM" },
        ]),
      );
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ strength: 0 }]),
      );
      const resultVeryWeak = (await tool?.handler(
        { password: "VeryWeak" },
        mockContext,
      ));
      expect(resultVeryWeak.data.interpretation).toBe("Very Weak");
    });

    it("should detect component not installed when no policy variables exist", async () => {
      // Empty policy variables = component not installed
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_password_validate",
      );
      const result = (await tool?.handler(
        { password: "test" },
        mockContext,
      ));

      expect(result.success).toBe(false);
      expect(result.error).toContain("not installed");
    });

    it("should handle validation function error", async () => {
      // Policy check passes (component installed)
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "validate_password.policy", Value: "MEDIUM" },
        ]),
      );
      // But function call fails
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Function error"));

      const tool = tools.find(
        (t) => t.name === "mysql_security_password_validate",
      );
      const result = (await tool?.handler(
        { password: "test" },
        mockContext,
      ));

      expect(result.success).toBe(false);
      expect(result.error).toContain("is not installed or enabled");
    });
  });

  describe("mysql_security_ssl_status", () => {
    it("should return ssl status", async () => {
      // Status
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "Ssl_cipher", Value: "AES256-SHA" },
          { Variable_name: "Ssl_version", Value: "TLSv1.3" },
        ]),
      );
      // Variables
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Variable_name: "ssl_ca", Value: "ca.pem" }]),
      );
      // Connection
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ cipher: "AES256-SHA", verifyCert: 1 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_security_ssl_status");
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.sslEnabled).toBe(true);
      expect(result.data.currentCipher).toBe("AES256-SHA");
      expect(result.data.configuration.sslCa).toBe("ca.pem");
    });

    it("should handle undefined values gracefully", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_security_ssl_status");
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.sslEnabled).toBe(false);
      expect(result.data.currentCipher).toBe("None");
    });

    it("should return 'None' for empty cipher string", async () => {
      // Status with empty Ssl_cipher (SSL disabled but variable present)
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "Ssl_cipher", Value: "" },
          { Variable_name: "Ssl_version", Value: "" },
        ]),
      );
      // Variables
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      // Connection
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_security_ssl_status");
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.sslEnabled).toBe(false);
      expect(result.data.currentCipher).toBe("None");
      expect(result.data.sslVersion).toBe("N/A");
    });
  });

  describe("mysql_security_user_privileges", () => {
    it("should return comprehensive user report", async () => {
      // mysql.user
      // P154: User existence pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "root" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            User: "root",
            Host: "localhost",
            plugin: "caching_sha2_password",
            account_locked: "N",
          },
        ]),
      );
      // Role edges
      mockAdapter.rawQuery.mockResolvedValueOnce(createMockQueryResult([]));
      // SHOW GRANTS
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            "Grants for root@localhost":
              "GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost`",
          },
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      const result = (await tool?.handler({ user: "root", summary: false }, mockContext));

      expect(result.data.count).toBe(1);
      expect(result.data.users[0].user).toBe("root");
      expect(result.data.users[0].grants).toHaveLength(1);
    });

    it("should include roles if requested", async () => {
      // P154: User existence pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "root" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "root", Host: "localhost" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ FROM_USER: "app_role", FROM_HOST: "%", TO_USER: "root", TO_HOST: "localhost" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Grants: "GRANT..." }]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      const result = (await tool?.handler(
        { user: "root", includeRoles: true, summary: false },
        mockContext,
      ));

      expect(result.data.users[0].roles).toContain("app_role@%");
    });

    it("should filter by specific host", async () => {
      // P154 pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "root" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      await tool?.handler({ user: "root", host: "127.0.0.1" }, mockContext);

      const call = mockAdapter.rawQuery.mock.calls[1][0];
      expect(call).toContain("Host = '127.0.0.1'");
    });

    it("should return condensed summary when summary=true", async () => {
      // P154 pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "root" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            User: "root",
            Host: "localhost",
            plugin: "caching_sha2_password",
            account_locked: "N",
          },
        ]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ FROM_USER: "dba_role", FROM_HOST: "%", TO_USER: "root", TO_HOST: "localhost" }]),
      );
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            "Grants for root@localhost":
              "GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost` WITH GRANT OPTION",
          },
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      const result = (await tool?.handler(
        { user: "root", summary: true },
        mockContext,
      ));

      expect(result.data.summary).toBe(true);
      expect(result.data.users[0].grantCount).toBe(1);
      expect(result.data.users[0].roleCount).toBe(1);
      expect(result.data.users[0].hasAllPrivileges).toBe(true);
      expect(result.data.users[0].hasWithGrantOption).toBe(true);
      expect(result.data.users[0].grants).toBeUndefined();
      expect(result.data.users[0].roles).toBeUndefined();
    });

    it("should return ErrorResponse for nonexistent user (P154)", async () => {
      // P154 pre-check returns empty
      mockAdapter.rawQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      const result = (await tool?.handler(
        { user: "nonexistent_user" },
        mockContext,
      ));

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
      expect(result.users).toBeUndefined();
    });
  });

  describe("mysql_security_sensitive_tables", () => {
    it("should find sensitive columns based on patterns", async () => {
      // P154: Schema existence pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ SCHEMA_NAME: "test" }]),
      );
      // COLUMNS query
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            tableName: "users",
            columnName: "password_hash",
            dataType: "varchar",
          },
          { tableName: "users", columnName: "email", dataType: "varchar" },
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_sensitive_tables",
      );
      const result = (await tool?.handler(
        { schema: "test" },
        mockContext,
      ));

      expect(result.data.tableCount).toBe(1);
      expect(result.data.sensitiveTables[0].table).toBe("users");
      expect(result.data.sensitiveTables[0].sensitiveColumns).toHaveLength(2);
    });

    it("should return ErrorResponse for nonexistent schema (P154)", async () => {
      // P154 pre-check returns empty
      mockAdapter.rawQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_sensitive_tables",
      );
      const result = (await tool?.handler(
        { schema: "nonexistent_schema" },
        mockContext,
      ));

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
      expect(result.sensitiveTables).toBeUndefined();
    });
  });

  describe("mysql_security_encryption_status", () => {
    it("should return encryption status", async () => {
      // Keyring
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Name: "keyring_file", Status: "ACTIVE" },
        ]),
      );
      // Tablespaces
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ NAME: "mysql", ENCRYPTION: "Y" }]),
      );
      // Tablespaces COUNT
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ cnt: 1 }]),
      );
      // Variables
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "innodb_encryption_threads", Value: "4" },
          { Variable_name: "innodb_redo_log_encrypt", Value: "ON" }
        ]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_encryption_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.keyringInstalled).toBe(true);
      expect(result.data.encryptedTablespaceCount).toBe(1);
      expect(result.data.encryptionSettings.innodb_redo_log_encrypt).toBe("ON");
    });

    it("should handle missing keyring", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_encryption_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.keyringInstalled).toBe(false);
      expect(result.data.tdeAvailable).toBe(false);
    });
  });

  describe("mysql_security_ssl_status (Edge Cases)", () => {
    it("should handle partial data in ssl status", async () => {
      // Status with some missing/malformed rows
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { Variable_name: "Ssl_cipher", Value: "AES256-SHA" },
          { Variable_name: 123, Value: "invalid" }, // Invalid variable name
        ]),
      );
      // Variables (undefined rows)
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: undefined,
      });
      // Connection
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_security_ssl_status");
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.sslEnabled).toBe(true);
      expect(result.data.configuration.sslCa).toBe("");
      expect(result.data.serverCertVerification).toBe(false);
    });
  });

  describe("mysql_security_encryption_status (Edge Cases)", () => {
    it("should handle partial data in encryption status", async () => {
      // Keyring
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: undefined,
      });
      // Tablespaces
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: undefined,
      });
      // Tablespaces COUNT
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: undefined,
      });
      // Variables with invalid names
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Variable_name: 123, Value: "invalid" }]),
      );
      // InnoDB Vars with invalid names
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ Variable_name: 123, Value: "invalid" }]),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_encryption_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.data.keyringInstalled).toBe(false);
      expect(result.data.encryptedTablespaceCount).toBe(0);
      expect(result.data.encryptionSettings).toEqual({ "": "invalid" });
    });
  });

  describe("Error handling (try/catch wrapping)", () => {
    it("mysql_security_ssl_status should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find((t) => t.name === "mysql_security_ssl_status");
      const result = (await tool?.handler({}, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "[ERROR] [security] [UNKNOWN_ERROR] Access denied (context: mysql_security_ssl_status)",
      );
    });

    it("mysql_security_encryption_status should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Query failed: Execute failed: Access denied"),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_encryption_status",
      );
      const result = (await tool?.handler({}, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "[ERROR] [security] [UNKNOWN_ERROR] Access denied (context: mysql_security_encryption_status)",
      );
    });

    it("mysql_security_user_privileges should return structured error on query failure", async () => {
      mockAdapter.rawQuery.mockRejectedValueOnce(
        new Error("Query failed: Access denied to mysql.user"),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      const result = (await tool?.handler({ user: "root" }, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "[ERROR] [security] [UNKNOWN_ERROR] Access denied to mysql.user (context: mysql_security_user_privileges)",
      );
    });

    it("mysql_security_sensitive_tables should return structured error on query failure", async () => {
      mockAdapter.rawQuery.mockRejectedValueOnce(
        new Error("Execute failed: Connection lost"),
      );

      const tool = tools.find(
        (t) => t.name === "mysql_security_sensitive_tables",
      );
      const result = (await tool?.handler({ schema: "test" }, mockContext));

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        "[ERROR] [security] [CONNECTION_ERROR] Connection lost (context: mysql_security_sensitive_tables)",
      );
    });

    it("mysql_security_user_privileges should use backtick-quoted identifiers in SHOW GRANTS", async () => {
      // P154 pre-check
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([{ User: "test_user" }]),
      );
      // Setup: one user returned
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            User: "test_user",
            Host: "localhost",
            plugin: "caching_sha2_password",
            account_locked: "N",
          },
        ]),
      );
      // SHOW GRANTS
      mockAdapter.rawQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            "Grants for test_user@localhost":
              "GRANT USAGE ON *.* TO `test_user`@`localhost`",
          },
        ]),
      );
      // Role edges
      mockAdapter.rawQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find(
        (t) => t.name === "mysql_security_user_privileges",
      );
      await tool?.handler({ user: "test_user" }, mockContext);

      // The SHOW GRANTS call is the fourth call (index 3)
      const grantsCall = mockAdapter.rawQuery.mock.calls[3][0];
      expect(grantsCall).toContain("`test_user`@`localhost`");
      expect(grantsCall).not.toContain("'test_user'@'localhost'");
    });

    it("should reject boolean/hex limit coercion and prototype keys in masking", async () => {
      const auditTool = tools.find((t) => t.name === "mysql_security_audit")!;
      const auditRes = (await auditTool.handler(
        { user: "root", limit: true },
        mockContext,
      )) as { success: boolean };
      expect(auditRes.success).toBe(false);

      const maskTool = tools.find((t) => t.name === "mysql_security_mask_data")!;
      const maskRes = (await maskTool.handler(
        { value: "secret", type: "constructor" },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(maskRes.success).toBe(false);
      expect(maskRes.error).toBeDefined();
    });
  });
});

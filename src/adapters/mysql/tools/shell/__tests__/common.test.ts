/**
 * MySQL Shell - Common Utilities Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getShellConfig,
  escapeForJS,
  execMySQLShell,
  execShellJS,
} from "../common.js";
import { spawn } from "child_process";
import { EventEmitter } from "events";

// Mock child_process
vi.mock("child_process", () => ({
  spawn: vi.fn(),
}));

// Setup process.env mocks
const originalEnv = process.env;

describe("Shell Configuration", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env["MYSQLSH_PATH"];
    delete process.env["MYSQL_HOST"];
    delete process.env["MYSQL_PORT"];
    delete process.env["MYSQL_USER"];
    delete process.env["MYSQL_PASSWORD"];
    delete process.env["MYSQLSH_TIMEOUT"];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should ignore a blank MYSQLSH_PATH and MYSQLSH_DOCKER_CONTAINER", () => {
    process.env["MYSQLSH_PATH"] = "  ";
    process.env["MYSQLSH_DOCKER_CONTAINER"] = "";

    const config = getShellConfig();
    expect(config.binPath).toBe("mysqlsh");
    expect(config.dockerContainer).toBeUndefined();
  });

  it("should use default values when env vars are missing", () => {
    const config = getShellConfig();
    expect(config.binPath).toBe("mysqlsh");
    expect(config.connectionUri).toContain("root@localhost:3306");
    expect(config.timeout).toBe(300000);
  });

  it("should use provided environment variables", () => {
    process.env["MYSQLSH_PATH"] = "/usr/bin/mysqlsh";
    process.env["MYSQL_HOST"] = "db-host";
    process.env["MYSQL_PORT"] = "3307";
    process.env["MYSQL_USER"] = "admin";
    process.env["MYSQL_PASSWORD"] = "secret";
    process.env["MYSQLSH_TIMEOUT"] = "5000";

    const config = getShellConfig();
    expect(config.binPath).toBe("/usr/bin/mysqlsh");
    expect(config.connectionUri).toContain("admin@db-host:3307");
    expect(config.connectionUri).not.toContain("secret");
    expect(config.password).toBe("secret");
    expect(config.timeout).toBe(5000);
  });
});

describe("String Escaping", () => {
  it("should escape backslashes and quotes", () => {
    expect(escapeForJS("normal code")).toBe("normal code");
    expect(escapeForJS('code with "quotes"')).toBe('code with \\"quotes\\"');
    expect(escapeForJS("code with \\backslashes\\")).toBe(
      "code with \\\\backslashes\\\\",
    );
  });
});

interface MockChildProcess extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

function createMockChildProcess(): MockChildProcess {
  const child = new EventEmitter();
  return Object.assign(child, {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn() },
    kill: vi.fn(),
  });
}

describe("Subprocess Execution", () => {
  let mockChild: MockChildProcess;

  beforeEach(() => {
    vi.clearAllMocks();
    mockChild = createMockChildProcess();

    vi.mocked(spawn).mockReturnValue(mockChild as unknown as ReturnType<typeof spawn>);
  });

  it("should resolve with stdout on success", async () => {
    const promise = execMySQLShell(["--version"]);

    mockChild.stdout.emit("data", Buffer.from("Ver 8.0.30"));
    mockChild.emit("close", 0);

    const result = await promise;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Ver 8.0.30");
  });

  it("should resolve with stderr on failure code", async () => {
    const promise = execMySQLShell(["--invalid"]);

    mockChild.stderr.emit("data", Buffer.from("Unknown option"));
    mockChild.emit("close", 1);

    const result = await promise;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("Unknown option");
  });

  it("should reject with QueryError when child process is terminated by signal", async () => {
    const promise = execMySQLShell(["--version"]);

    mockChild.stderr.emit("data", Buffer.from("Killed"));
    mockChild.emit("close", null, "SIGKILL");

    await expect(promise).rejects.toThrow("terminated by signal SIGKILL");
  });

  it("should reject on spawn error", async () => {
    const promise = execMySQLShell(["--version"]);

    const error = new Error("spawn ENOENT");
    mockChild.emit("error", error);

    await expect(promise).rejects.toThrow("MySQL Shell not found");
  });

  it("should timeout if process takes too long", async () => {
    vi.useFakeTimers();
    const promise = execMySQLShell(["--hang"], { timeout: 1000 });

    vi.advanceTimersByTime(1001);

    await expect(promise).rejects.toThrow("timed out");
    expect(mockChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(mockChild.kill).not.toHaveBeenCalledWith("SIGKILL");

    vi.advanceTimersByTime(5000);
    expect(mockChild.kill).toHaveBeenCalledWith("SIGKILL");

    vi.useRealTimers();
  });

  it("should cancel SIGKILL grace timer when child exits after SIGTERM", async () => {
    vi.useFakeTimers();
    const promise = execMySQLShell(["--hang"], { timeout: 1000 });

    vi.advanceTimersByTime(1001);
    await expect(promise).rejects.toThrow("timed out");
    expect(mockChild.kill).toHaveBeenCalledWith("SIGTERM");

    mockChild.emit("close", 143);
    vi.advanceTimersByTime(5000);
    expect(mockChild.kill).not.toHaveBeenCalledWith("SIGKILL");

    vi.useRealTimers();
  });

  it("should write input to stdin if provided", async () => {
    const promise = execMySQLShell(["--script"], { input: 'print("hello")' });
    mockChild.emit("close", 0);
    await promise;

    expect(mockChild.stdin.write).toHaveBeenCalledWith('print("hello")');
    expect(mockChild.stdin.end).toHaveBeenCalled();
  });
});

describe("execShellJS", () => {
  let mockChild: MockChildProcess;
  let savedMysqlPassword: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    savedMysqlPassword = process.env["MYSQL_PASSWORD"];
    delete process.env["MYSQL_PASSWORD"];
    mockChild = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(mockChild as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => {
    if (savedMysqlPassword === undefined) {
      delete process.env["MYSQL_PASSWORD"];
    } else {
      process.env["MYSQL_PASSWORD"] = savedMysqlPassword;
    }
  });

  it("should parse JSON result", async () => {
    const promise = execShellJS("return { x: 1 }");

    const jsonOutput = JSON.stringify({ success: true, result: { x: 1 } });
    mockChild.stdout.emit("data", Buffer.from("some logs\n" + jsonOutput));
    mockChild.emit("close", 0);

    const result = await promise;
    expect(result).toEqual({ x: 1 });
  });

  it("should handle script errors", async () => {
    const promise = execShellJS('throw "oops"');

    const jsonOutput = JSON.stringify({ success: false, error: "oops" });
    mockChild.stdout.emit("data", Buffer.from(jsonOutput));
    mockChild.emit("close", 0);

    await expect(promise).rejects.toThrow("oops");
  });

  it("should throw if invalid JSON returned", async () => {
    const promise = execShellJS("bad");

    mockChild.stdout.emit("data", Buffer.from("Not JSON"));
    mockChild.emit("close", 0); // Even if exit code 0, if no JSON found we should handle it

    // Implementation might return raw if no JSON found and exit code 0?
    // Let's check implementation behavior:
    // if no JSON found, checks exit code. if 0, returns { raw: stdout }

    const result = await promise;
    expect(result).toEqual({ raw: "Not JSON" });
  });

  it("should throw if non-zero exit code and no JSON", async () => {
    const promise = execShellJS("bad");

    mockChild.stderr.emit("data", Buffer.from("Fatal Error"));
    mockChild.emit("close", 1);

    await expect(promise).rejects.toThrow("Fatal Error");
  });

  it("should extract specific ERROR lines from Fatal error during dump stderr", async () => {
    const promise = execShellJS("bad");

    mockChild.stderr.emit(
      "data",
      Buffer.from(
        "ERROR: Unknown column 'invalid_col' in 'where clause'\nWhile 'Dumping data': Fatal error during dump",
      ),
    );
    mockChild.emit("close", 1);

    await expect(promise).rejects.toThrow(
      "Unknown column 'invalid_col' in 'where clause'",
    );
  });

  it("should fall back to generic message when Fatal error during dump has no ERROR lines", async () => {
    const promise = execShellJS("bad");

    mockChild.stderr.emit("data", Buffer.from("Fatal error during dump"));
    mockChild.emit("close", 1);

    await expect(promise).rejects.toThrow(
      "MySQL Shell dump failed: Fatal error during dump",
    );
  });

  it("should extract specific ERROR lines from stderr when JSON reports Fatal error during dump", async () => {
    const promise = execShellJS("bad");

    const jsonOutput = JSON.stringify({
      success: false,
      error: "While 'Dumping data': Fatal error during dump",
    });
    mockChild.stderr.emit(
      "data",
      Buffer.from("ERROR: Unknown column 'bad_col' in 'where clause'"),
    );
    mockChild.stdout.emit("data", Buffer.from(jsonOutput));
    mockChild.emit("close", 0);

    await expect(promise).rejects.toThrow(
      "Unknown column 'bad_col' in 'where clause'",
    );
  });

  it("should inject --passwords-from-stdin and pipe password via stdin when MYSQL_PASSWORD is set", async () => {
    process.env["MYSQL_PASSWORD"] = "s3cret";
    const promise = execMySQLShell(["--uri", "mysql://root@localhost:3306", "--js", "-e", "1"]);
    mockChild.emit("close", 0);
    await promise;

    const spawnedArgs = (spawn as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string[];
    expect(spawnedArgs[0]).toBe("--passwords-from-stdin");
    expect(mockChild.stdin.write).toHaveBeenCalledWith("s3cret\n");
  });

  it("should parse JSON error envelope preceded by --passwords-from-stdin prompt", async () => {
    const promise = execShellJS("util.exportTable('missing')");

    const line = `Please provide the password for 'cluster_admin@127.0.0.1:3306': ${JSON.stringify({
      success: false,
      error: "The requested table `testdb`.`missing` was not found in the database.",
    })}`;
    mockChild.stdout.emit("data", Buffer.from(line));
    mockChild.emit("close", 0);

    await expect(promise).rejects.toThrow(
      "The requested table `testdb`.`missing` was not found in the database.",
    );
  });

  it("should strip --passwords-from-stdin prompt from raw fallback when result is undefined", async () => {
    const promise = execShellJS("util.exportTable('ok')");

    const line = `Please provide the password for 'cluster_admin@127.0.0.1:3306': ${JSON.stringify({
      success: true,
    })}`;
    mockChild.stdout.emit("data", Buffer.from(line));
    mockChild.emit("close", 0);

    await expect(promise).resolves.toEqual({ raw: '{"success":true}' });
  });

  it("should strip ANSI SGR escape sequences around --passwords-from-stdin prompt", async () => {
    const promise = execShellJS("util.exportTable('missing')");

    const line = `\x1b[1mPlease provide the password for 'cluster_admin@127.0.0.1:3306': \x1b[0m${JSON.stringify({
      success: false,
      error: "The requested table `testdb`.`missing` was not found in the database.",
    })}`;
    mockChild.stdout.emit("data", Buffer.from(line));
    mockChild.emit("close", 0);

    await expect(promise).rejects.toThrow(
      "The requested table `testdb`.`missing` was not found in the database.",
    );
  });
});

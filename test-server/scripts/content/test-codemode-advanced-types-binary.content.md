## Tasks

1. Test inserting and reading binary data (`BLOB`, `BINARY(16)`, `VARBINARY(255)`) in a temporary `stress_binary` table (with explicit `PRIMARY KEY`) inside `mysql_execute_code`, asserting exact returned byte/hex/Buffer round-trip types and values.
2. Test null bytes (`0x00`), high-bit UTF-8-invalid byte sequences (`0xFFFE0080`), and large binary payloads to ensure binary data never breaks JSON serialization or V8 isolate RPC transfer (`1 MiB` bound).
3. Test invalid boundary payloads (oversized `VARBINARY` under strict mode, invalid hex/encoding inputs) and assert structured `{ success: false, error, code, category }` error payloads rather than uncaught exceptions.
4. Aggregate all assertion mismatches into a `failures: string[]` array, `DROP TABLE IF EXISTS stress_binary` in `finally`, and assert `failures.length === 0`.

## Tasks

1. Test inserting and reading deeply nested JSON documents (`object`, `array`, `boolean`, `number`, `null`, Unicode/escapes) in a temporary `stress_json` table (with explicit `PRIMARY KEY`) inside `mysql_execute_code`, asserting exact parsed JSON return types.
2. Test JSON extraction and modification via `mysql.json.*` (`extract`, `set`, `merge`, `contains`, `keys`) and verify round-trip serialization integrity.
3. Test malformed JSON strings, invalid JSONPath expressions, and prototype-pollution keys (`__proto__`, `constructor`) and assert structured `{ success: false, error, code, category }` error payloads.
4. Aggregate all assertion mismatches into a `failures: string[]` array, `DROP TABLE IF EXISTS stress_json` in `finally`, and assert `failures.length === 0`.

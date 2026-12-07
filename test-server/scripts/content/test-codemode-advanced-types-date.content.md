## Tasks

1. Test inserting and reading temporal types (`DATE`, `TIME`, `DATETIME`, `TIMESTAMP`, `YEAR`) in a temporary `stress_temporal` table (with explicit `PRIMARY KEY`) inside `mysql_execute_code`, asserting exact returned string/ISO formats and fractional second precision.
2. Test boundary dates (`1000-01-01`, `9999-12-31`, `1970-01-01 00:00:01` UTC, `2038-01-19`, leap day `2024-02-29`, `YEAR` `1901`..`2155`) and timezone session consistency without breaking JSON serialization.
3. Test invalid date/time literals (`2024-02-30`, out-of-range `TIMESTAMP`/`YEAR`) under strict SQL mode and assert structured `{ success: false, error, code, category }` error payloads.
4. Aggregate all assertion mismatches into a `failures: string[]` array, `DROP TABLE IF EXISTS stress_temporal` in `finally`, and assert `failures.length === 0`.

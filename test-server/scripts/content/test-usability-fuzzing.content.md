## Hallucination & Usability Fuzzing

> **Instructions**: You must organically fuzz the tool group using Code Mode (`mysql_execute_code`) across all 6 anti-hallucination layers:
> 1. **Aliases & Signatures (`METHOD_ALIASES`)**: Test intuitive method synonyms, snake_case vs camelCase parameter drift, and positional/multi-arg coercion (`normalizeParams` inside `createGroupApi`).
> 2. **Proxy & Async Edge Cases**: Test missing `await` (`wrapPromise` proxy handling), wrong types, empty objects `{}`, boundary values, and hallucinated field names.
> 3. **Structured Errors Only**: Ensure uncoercible inputs return structured `{ success: false, error, code, category, suggestion, recoverable }` (or `🛠️ AUTONOMOUS HEALING:` hints) rather than crashing the isolate or returning raw `-32602` / `FAILED_FILE_NOT_FOUND` errors.
> 4. **Scale-Gated Healing**: Apply small, surgical fixes in-pass (never start major refactors unilaterally without notifying the user).

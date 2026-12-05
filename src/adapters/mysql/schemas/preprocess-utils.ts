/**
 * Shared preprocessors for Zod Schemas (barrel re-export; split by domain <= 350L).
 */

export {
  defaultToEmpty,
  coerceBooleanFlag,
  ensureJsonPath,
  isValidJsonPathSyntax,
  MAX_PREPROCESS_STRING_BYTES,
  safePreprocessCsvSplit,
  safePreprocessJsonParse,
  preprocessDatabaseParams,
  preprocessExecuteCodeParams,
  preprocessTableParams,
  preprocessCheckVersionParams,
  preprocessQueryOnlyParams,
  preprocessEventParams,
  preprocessBinlogEventsParams,
  preprocessCreateTableParams,
  preprocessIndexParams,
} from "./preprocess/core.js";

export {
  preprocessJsonColumnParams,
  preprocessDocCollectionParams,
  preprocessDocFilterParams,
  preprocessDocIndexParams,
} from "./preprocess/json-doc.js";

export {
  preprocessConditionalUpdateParams,
  preprocessAdminTableParams,
} from "./preprocess/admin-table.js";

export {
  preprocessQueryParams,
  preprocessTransactionIdParams,
  preprocessSavepointParams,
  preprocessTransactionBeginParams,
  preprocessTransactionExecuteParams,
} from "./preprocess/transactions.js";

export {
  preprocessVectorParams,
  preprocessSpatialParams,
  preprocessStatsParams,
} from "./preprocess/spatial-stats.js";

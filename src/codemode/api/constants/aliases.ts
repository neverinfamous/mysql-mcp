import { METHOD_ALIASES_CORE } from "./aliases-core.js";
import { METHOD_ALIASES_EXTENDED } from "./aliases-extended.js";

/**
 * Method aliases for code mode API.
 * Maps alternate method names to their canonical method names.
 * Format: { groupName: { aliasName: canonicalName } }
 */
export const METHOD_ALIASES: Record<string, Record<string, string>> = {
  ...METHOD_ALIASES_CORE,
  ...METHOD_ALIASES_EXTENDED,
};

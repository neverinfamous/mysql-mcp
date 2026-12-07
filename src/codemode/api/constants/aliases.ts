/**
 * Method aliases for code mode API.
 * Maps alternate method names to their canonical method names.
 * Format: { groupName: { aliasName: canonicalName } }
 */
import { METHOD_ALIASES_CORE } from "./aliases-core.js";
import { METHOD_ALIASES_EXTENDED } from "./aliases-extended.js";

export const METHOD_ALIASES: Record<string, Record<string, string>> = {
  ...METHOD_ALIASES_CORE,
  ...METHOD_ALIASES_EXTENDED,
};

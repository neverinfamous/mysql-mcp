import { toolNameToMethodName } from "../../../src/codemode/api/generator.js";

export function toCodeModeName(toolName: string, groupName: string): string {
  if (toolName === "mysql_execute_code" || groupName === "codemode") {
    return "mysql_execute_code";
  }
  return `mysql.${groupName}.${toolNameToMethodName(toolName, groupName)}`;
}

import type { ToolDefinition, Type } from "@agntn/tools";
import { databasesTools as definitions } from "./tools.ts";

type DatabaseToolName = (typeof definitions)[number]["name"];

/** Keep the tool names literal without binding adapters to one TypeBox version. */
export const databasesTools: readonly ToolDefinition<Type.TObject, unknown, DatabaseToolName>[] =
  definitions;

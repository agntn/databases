import { deepStrictEqual } from "node:assert/strict";
import { createMcpServer } from "@agntn/databases/mcp";
import { databasesTools } from "@agntn/databases/tools";
import { toAiTools } from "@agntn/tools/ai";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

const tools = toAiTools(databasesTools.filter((tool) => tool.name === "databases_explain"));
deepStrictEqual(Object.keys(tools), ["databases_explain"]);

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const server = createMcpServer();
const client = new Client({ name: "tools-consumer", version: "1.0.0" });
try {
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = await client.listTools();
  deepStrictEqual(
    databasesTools.map((tool) => tool.name),
    listed.tools.map((tool) => tool.name),
  );
} finally {
  await Promise.all([client.close(), server.close()]);
}

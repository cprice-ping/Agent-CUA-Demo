import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "local-basic-mcp-server",
  version: "1.0.0",
});

server.registerTool(
  "greet",
  {
    description: "Return a friendly greeting for a name.",
    inputSchema: {
      name: z.string().min(1).describe("The person to greet"),
    },
  },
  async ({ name }) => ({
    content: [{ type: "text", text: `Hello, ${name}!` }],
  }),
);

server.registerTool(
  "add_numbers",
  {
    description: "Add two numbers together.",
    inputSchema: {
      first: z.number().describe("The first number"),
      second: z.number().describe("The second number"),
    },
  },
  async ({ first, second }) => ({
    content: [{ type: "text", text: String(first + second) }],
  }),
);

server.registerTool(
  "get_current_time",
  {
    description: "Return the current time in ISO 8601 format.",
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: new Date().toISOString() }],
  }),
);

server.registerTool(
  "reverse_text",
  {
    description: "Return the supplied text in reverse order.",
    inputSchema: {
      text: z.string().describe("The text to reverse"),
    },
  },
  async ({ text }) => ({
    content: [{ type: "text", text: [...text].reverse().join("") }],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);

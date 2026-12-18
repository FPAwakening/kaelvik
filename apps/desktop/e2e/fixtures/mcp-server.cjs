// A minimal MCP server for the tests: one tool that looks up a ticket.
const lines = require("node:readline").createInterface({ input: process.stdin });
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "tickets", version: "1" },
    });
  }
  if (method === "tools/list") {
    reply(id, {
      tools: [
        {
          name: "lookup",
          description: "Looks up a ticket by number.",
          inputSchema: {
            type: "object",
            properties: { number: { type: "string" } },
            required: ["number"],
          },
        },
      ],
    });
  }
  if (method === "tools/call") {
    reply(id, {
      content: [{ type: "text", text: `Ticket ${params.arguments.number}: WAITING-ON-VENDOR` }],
    });
  }
});

export type ToolName =
  | "greet"
  | "add_numbers"
  | "get_current_time"
  | "reverse_text";

export const toolCatalog = [
  {
    name: "greet",
    label: "Greet",
    description: "Return a friendly greeting for a name.",
    fields: [{ name: "name", label: "Name", type: "text", placeholder: "Fernando" }],
  },
  {
    name: "add_numbers",
    label: "Add numbers",
    description: "Add two numbers together.",
    fields: [
      { name: "first", label: "First number", type: "number", placeholder: "12" },
      { name: "second", label: "Second number", type: "number", placeholder: "30" },
    ],
  },
  {
    name: "get_current_time",
    label: "Current time",
    description: "Return the current time in ISO 8601 format.",
    fields: [],
  },
  {
    name: "reverse_text",
    label: "Reverse text",
    description: "Return the supplied text in reverse order.",
    fields: [{ name: "text", label: "Text", type: "text", placeholder: "Local MCP" }],
  },
] as const;

export function runTool(name: ToolName, arguments_: Record<string, unknown>): string {
  switch (name) {
    case "greet": {
      const value = requireString(arguments_, "name");
      return `Hello, ${value}!`;
    }
    case "add_numbers": {
      const first = requireNumber(arguments_, "first");
      const second = requireNumber(arguments_, "second");
      return String(first + second);
    }
    case "get_current_time":
      return new Date().toISOString();
    case "reverse_text":
      return [...requireString(arguments_, "text")].reverse().join("");
  }
}

function requireString(arguments_: Record<string, unknown>, name: string): string {
  const value = arguments_[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function requireNumber(arguments_: Record<string, unknown>, name: string): number {
  const value = arguments_[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

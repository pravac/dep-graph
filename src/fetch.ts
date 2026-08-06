import { Composio } from "@composio/core";
import { writeFile } from "node:fs/promises";

// Raw tools are direct tools from Composio without any provider wrapping.
// Each tool exposes inputParameters (JSON Schema) + outputParameters (JSON Schema
// with $defs), which is everything we need to reason about dependencies.

const composio = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });

const TOOLKITS = ["googlesuper", "github"] as const;

for (const toolkit of TOOLKITS) {
  console.log(`Fetching raw tools for "${toolkit}" ...`);
  const tools = await composio.tools.getRawComposioTools({
    toolkits: [toolkit],
    limit: 1000,
  });
  const outfile = `${toolkit}_tools.json`;
  await writeFile(outfile, JSON.stringify(tools, null, 2), "utf-8");
  console.log(`  wrote ${tools.length} tools -> ${outfile}`);
}

console.log("Done.");

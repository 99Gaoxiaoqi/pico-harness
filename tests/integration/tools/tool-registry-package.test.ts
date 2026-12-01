import assert from "node:assert/strict";
import test from "node:test";
import { ToolRegistry, createToolRegistrationOwner } from "@pico/pico-host/tool-registry";

test("Host ToolRegistry executes registered tools and preserves owner identity", async () => {
  const diagnostics: string[] = [];
  const registry = new ToolRegistry(undefined, {
    info: (_context, message) => diagnostics.push(message ?? String(_context)),
    warn: (_context, message) => diagnostics.push(message ?? String(_context)),
  });
  registry.register({
    name: () => "package_probe",
    definition: () => ({
      name: "package_probe",
      description: "package boundary probe",
      inputSchema: { type: "object", additionalProperties: false },
    }),
    execute: async () => "ok",
    readOnly: true,
  });
  assert.equal(registry.getTool("package_probe")?.name(), "package_probe");
  assert.equal(diagnostics.length, 1);
  assert.equal(
    (await registry.execute({ id: "probe", name: "package_probe", arguments: "{}" })).output,
    "ok",
  );
  assert.equal(createToolRegistrationOwner("host", "probe").id, "probe");
});

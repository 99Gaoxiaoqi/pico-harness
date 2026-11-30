import { createHookManagementCommands } from "@pico/commands/hook-management-commands";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSessionHookRuntime } from "@pico/pico-host/hooks/runtime";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { PluginManagementService } from "@pico/pico-host/plugins/plugin-management-service";
import { resolvePluginScopeRoots } from "@pico/pico-host/plugins/plugin-manager";
import { loadPluginRuntimeSnapshot } from "@pico/pico-host/plugins/plugin-runtime-snapshot";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";

test("materialized plugin Hook requires current workspace trust and is revoked on dispose", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pico-plugin-hook-trust-"));
  const workspace = join(root, "workspace");
  const picoHome = join(root, "pico-home");
  const pluginRoot = join(workspace, "plugin-source");
  // command Hook 运行在 workspace-write 进程沙箱中，只能写入已授权工作区。
  const marker = join(workspace, "marker.txt");
  await mkdir(join(pluginRoot, ".pico"), { recursive: true });
  await mkdir(join(pluginRoot, "hooks"), { recursive: true });
  await mkdir(join(pluginRoot, "skills", "component"), { recursive: true });
  await mkdir(picoHome, { recursive: true });
  const scopeRoots = resolvePluginScopeRoots(workspace, { picoHome });
  assert.equal(scopeRoots.user, join(picoHome, "plugins"));
  const canonicalWorkspace = await realpath(workspace);
  assert.equal(scopeRoots.project, join(canonicalWorkspace, ".pico", "plugins"));
  assert.equal(
    scopeRoots.local,
    resolvePicoPaths(canonicalWorkspace, { picoHome }).workspace.plugins,
  );
  await writeFile(
    join(pluginRoot, ".pico", "plugin.json"),
    JSON.stringify({ name: "fixture-plugin" }),
  );
  await writeFile(
    join(pluginRoot, "hooks", "hooks.json"),
    JSON.stringify({
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: "node",
              args: ["${CLAUDE_PLUGIN_ROOT}/hook.cjs", marker],
            },
          ],
        },
      ],
    }),
  );
  await writeHookScript(join(pluginRoot, "hook.cjs"), "trusted");
  await writeFile(
    join(pluginRoot, "skills", "component", "SKILL.md"),
    "---\nname: component\ndescription: component hook fixture\n---\nfixture\n",
  );
  context.after(() => rm(root, { recursive: true, force: true }));

  const service = new PluginManagementService({ workDir: workspace, picoHome });
  const installed = await service.install("plugin-source", "local");
  assert.equal(installed.success, true);
  const reference = { id: "fixture-plugin", scope: "local" as const };
  const proposal = await service.prepareTrust(reference);
  await service.trust(proposal);
  await service.enable(reference);

  const env = { ...process.env, PATH: process.env.PATH ?? "" };
  const first = await loadPluginRuntimeSnapshot({ workDir: workspace, picoHome, env });
  assert.equal(first.hookSources.length, 1);
  assert.equal(first.skillSources.length, 1);
  const firstSource = first.hookSources[0]!;
  assert.equal(
    firstSource.trustAuthority?.identity?.resourceDigest,
    proposal.resourceDigest,
    "the Hook authority carries the PluginTrustStore fingerprint identity",
  );
  const workspaceTrustStore = new WorkspaceTrustStore({ userStateDirectory: picoHome });
  const firstRuntime = await createSessionHookRuntime({
    commandFactory: createHookManagementCommands,
    workDir: workspace,
    picoHome,
    sessionId: "plugin-hook-first",
    env,
    extensionSources: first.hookSources,
    workspaceTrustStore,
  });
  context.after(async () => await firstRuntime.dispose());
  assert.equal(firstRuntime.service.currentSnapshot().handlers.PreToolUse[0]?.trusted, true);
  const untrustedDispatch = await firstRuntime.service.dispatch("PreToolUse", {
    tool_name: "read_file",
    tool_input: {},
  });
  assert.equal(
    await exists(marker),
    false,
    "untrusted workspace must keep the Hook from executing",
  );
  assert.ok(untrustedDispatch.diagnostics?.some((item) => /信任已失效/u.test(item.message)));

  await workspaceTrustStore.trust(canonicalWorkspace);
  const firstDispatch = await firstRuntime.service.dispatch("PreToolUse", {
    tool_name: "read_file",
    tool_input: {},
  });
  assert.deepEqual(firstDispatch.diagnostics ?? [], []);
  assert.equal(await readFile(marker, "utf8"), "trusted");
  await rm(marker);

  const skillSource = first.skillSources[0]!;
  const skillTrustAuthority = skillSource.hookTrustAuthority;
  assert.ok(skillTrustAuthority);
  assert.equal(skillTrustAuthority.identity?.resourceDigest, proposal.resourceDigest);
  const componentRuntime = await createSessionHookRuntime({
    commandFactory: createHookManagementCommands,
    workDir: workspace,
    picoHome,
    sessionId: "plugin-component-hook",
    env,
    workspaceTrustStore,
  });
  await componentRuntime.activateComponentSource({
    kind: "skill",
    path: join(skillSource.root, "component", "SKILL.md"),
    componentId: "component",
    inlineHooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: "node",
              args: [join(skillSource.root, "..", "hook.cjs"), marker],
            },
          ],
        },
      ],
    },
    trustAuthority: skillTrustAuthority,
  });
  context.after(async () => await componentRuntime.dispose());
  assert.equal(componentRuntime.service.currentSnapshot().handlers.PreToolUse[0]?.trusted, true);
  await componentRuntime.service.dispatch("PreToolUse", {
    tool_name: "read_file",
    tool_input: {},
  });
  assert.equal(await readFile(marker, "utf8"), "trusted");
  await rm(marker);

  const second = await loadPluginRuntimeSnapshot({ workDir: workspace, picoHome, env });
  assert.equal(second.hookSources.length, 1);
  assert.notEqual(second.hookSources[0]!.path, firstSource.path);
  const secondRuntime = await createSessionHookRuntime({
    commandFactory: createHookManagementCommands,
    workDir: workspace,
    picoHome,
    sessionId: "plugin-hook-second",
    env,
    extensionSources: second.hookSources,
    workspaceTrustStore,
  });
  context.after(async () => await secondRuntime.dispose());
  assert.equal(secondRuntime.service.currentSnapshot().handlers.PreToolUse[0]?.trusted, true);
  await secondRuntime.service.dispatch("PreToolUse", { tool_name: "read_file", tool_input: {} });
  assert.equal(await readFile(marker, "utf8"), "trusted");
  await rm(marker);

  await first.dispose();
  const disposedResult = await firstRuntime.service.dispatch("PreToolUse", {
    tool_name: "read_file",
    tool_input: {},
  });
  assert.equal(await exists(marker), false, "disposed snapshot must fail closed before execution");
  assert.ok(disposedResult.diagnostics?.some((item) => /信任已失效/u.test(item.message)));
  const disposedComponent = await componentRuntime.service.dispatch("PreToolUse", {
    tool_name: "read_file",
    tool_input: {},
  });
  assert.equal(await exists(marker), false);
  assert.ok(disposedComponent.diagnostics?.some((item) => /信任已失效/u.test(item.message)));

  const installedPlugin = (await service.inspect(reference)).installed;
  await writeHookScript(join(installedPlugin.installPath, "hook.cjs"), "changed");
  const changed = await loadPluginRuntimeSnapshot({ workDir: workspace, picoHome, env });
  assert.equal(
    changed.hookSources.length,
    0,
    "changed installed bytes must not enter a new snapshot",
  );
  assert.ok(changed.diagnostics.some((item) => /changed|fingerprint|trusted/u.test(item.message)));
  await changed.dispose();
  await second.dispose();
});

async function writeHookScript(path: string, value: string): Promise<void> {
  await writeFile(
    path,
    `require("node:fs").writeFileSync(process.argv[2], ${JSON.stringify(value)});\n`,
  );
  await chmod(path, 0o700);
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

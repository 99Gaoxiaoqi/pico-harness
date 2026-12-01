import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { folderWorkspaceCapabilities } from "../../../apps/desktop/src/renderer/model.js";
import { shouldBatchHydrateRuntimeNotification } from "../../../apps/desktop/src/renderer/runtime-notification.js";
import { TemporaryWorkspaceRequest } from "../../../apps/desktop/src/renderer/temporary-workspace-request.js";
import {
  TEMPORARY_WORKSPACE_GROUP_LABEL,
  TEMPORARY_WORKSPACE_LABEL,
  newSessionHref,
  workspaceDisplayName,
} from "../../../apps/desktop/src/renderer/workspace-session.js";

test("global new task stays unbound until first send without inheriting a project", async () => {
  const appSource = await rendererSource("pages/ConversationPage.tsx");
  const newTaskPage = appSource.slice(
    appSource.indexOf("function NewTaskPage"),
    appSource.indexOf("export function ConversationPage"),
  );
  assert.doesNotMatch(newTaskPage, /ensureTemporaryWorkspace/u);
  assert.match(newTaskPage, /return <ConversationPage \/>/u);
  assert.doesNotMatch(newTaskPage, /data\.workspacePath[^\n]+newSessionHref/u);
  const submissionSource = await rendererSource("conversation/useConversationSubmission.ts");
  const submit = submissionSource.slice(
    submissionSource.indexOf("const submit = useCallback"),
    submissionSource.indexOf("const implementResearch"),
  );
  assert.ok(
    submit.indexOf("actions.ensureTemporaryWorkspace()") < submit.indexOf("actions.sendMessage({"),
  );
  assert.match(submit, /workspacePath: targetWorkspacePath/u);
  assert.match(submit, /temporaryPathRef\.current = targetWorkspacePath/u);
  assert.match(submit, /sendRouteRef\.current !== sourceDraftKey/u);
  const sendResult = submit.slice(submit.indexOf("const result = await actions.sendMessage({"));
  assert.ok(sendResult.indexOf("if (!result.succeeded)") >= 0);
  assert.ok(sendResult.indexOf("clearIfUnchanged(draft)") >= 0);
  assert.ok(
    sendResult.indexOf("if (!result.succeeded)") < sendResult.indexOf("clearIfUnchanged(draft)"),
  );
  assert.match(
    submit,
    /finally \{[\s\S]*?firstSendSourceRef\.current = undefined;[\s\S]*?setAwaitingFirstSession\(false\)/u,
  );

  const runtimeSource = await rendererSource("runtime.ts");
  const ensureAction = runtimeSource.slice(
    runtimeSource.indexOf("async ensureTemporaryWorkspace"),
    runtimeSource.indexOf(
      "async selectWorkspace",
      runtimeSource.indexOf("async ensureTemporaryWorkspace"),
    ),
  );
  assert.match(ensureAction, /invoke\(bridge, "workspace\.temporary\.ensure", \{\}\)/u);
  assert.match(ensureAction, /temporaryWorkspaceRequest\.current\.run/u);
  assert.doesNotMatch(
    ensureAction,
    /await loadWorkspace/u,
    "first send must not wait for page hydration",
  );
  assert.doesNotMatch(
    ensureAction,
    /loadWorkspaceIndex/u,
    "new task must not wait for every registered workspace to refresh",
  );
});

test("a stale workspace index cannot remove the newly activated workspace", async () => {
  const runtimeSource = await rendererSource("runtime.ts");
  const catalogSource = await rendererSource("useSessionCatalog.ts");
  const connectionSource = await rendererSource("useRuntimeConnection.ts");
  const streamSource = await rendererSource("useConversationStream.ts");
  const indexLoad = catalogSource.slice(
    catalogSource.indexOf("const loadWorkspaceIndex"),
    catalogSource.indexOf("const loadWorkspace ="),
  );
  assert.match(indexLoad, /workspaceIndexLoadGenerationRef\.current \+ 1/u);
  assert.match(
    indexLoad,
    /workspaceIndexLoadGenerationRef\.current !== generation\) return workspaces/u,
  );
  assert.match(
    indexLoad,
    /workspaceIndexLoadGenerationRef\.current !== generation\) return current/u,
  );

  const workspaceLoad = catalogSource.slice(
    catalogSource.indexOf("const loadWorkspace ="),
    catalogSource.indexOf("const loadConversation ="),
  );
  assert.match(workspaceLoad, /workspaceIndexLoadGenerationRef\.current \+= 1/u);
  assert.match(
    workspaceLoad,
    /if \(dataRef\.current\.workspacePath !== workspacePath\) \{\s*workspaceIndexLoadGenerationRef\.current \+= 1/u,
  );
  assert.match(workspaceLoad, /workspaceLoadIntentRef\.current = workspacePath/u);

  const focusRefresh = connectionSource.slice(
    connectionSource.indexOf("const refreshOnFocus"),
    connectionSource.indexOf(
      "window.addEventListener",
      connectionSource.indexOf("const refreshOnFocus"),
    ),
  );
  assert.match(
    focusRefresh,
    /dataRef\.current\.workspacePath === workspacePath[\s\S]*?workspaceLoadIntentRef\.current === workspacePath/u,
  );

  const subscriptionBootstrap = streamSource.slice(
    streamSource.indexOf('const boundary = await bridge.runtime["events.replay"]'),
    streamSource.indexOf("subscription = bridge.events.subscribe"),
  );
  const staleGuard = subscriptionBootstrap.indexOf(
    "workspaceLoadIntentRef.current !== workspacePath",
  );
  const workspaceHydration = subscriptionBootstrap.indexOf(
    "await loadWorkspace(bridge, workspacePath)",
  );
  assert.ok(staleGuard >= 0 && staleGuard < workspaceHydration);
  assert.doesNotMatch(runtimeSource, /const loadWorkspaceIndex/u);
});

test("concurrent new-task effects share one temporary workspace request", async () => {
  const request = new TemporaryWorkspaceRequest();
  let resolve!: (workspacePath: string) => void;
  let calls = 0;
  const operation = () => {
    calls += 1;
    return new Promise<string>((next) => {
      resolve = next;
    });
  };

  const first = request.run(operation);
  const second = request.run(operation);
  assert.strictEqual(second, first);
  assert.equal(calls, 1);

  resolve("/state/temporary-workspace");
  assert.equal(await first, "/state/temporary-workspace");
  await Promise.resolve();

  const next = request.run(async () => {
    calls += 1;
    return "/state/another-temporary-workspace";
  });
  assert.equal(calls, 2, "a new request may start after the previous task is ready");
  assert.equal(await next, "/state/another-temporary-workspace");
});

test("a failed temporary workspace request can be retried", async () => {
  const request = new TemporaryWorkspaceRequest();
  await assert.rejects(request.run(async () => Promise.reject(new Error("unavailable"))));
  await Promise.resolve();
  assert.equal(
    await request.run(async () => "/state/recovered-workspace"),
    "/state/recovered-workspace",
  );
});

test("temporary workspace keeps a stable UI label and can switch to a real project", async () => {
  const temporary = {
    path: "/state/temporary-workspace",
    name: "temporary-workspace",
    temporary: true as const,
  };
  assert.equal(workspaceDisplayName(temporary.path, temporary), TEMPORARY_WORKSPACE_LABEL);
  assert.equal(TEMPORARY_WORKSPACE_LABEL, "无项目");
  assert.equal(TEMPORARY_WORKSPACE_GROUP_LABEL, "未归属项目");
  assert.equal(
    workspaceDisplayName("/projects/pico", {
      path: "/projects/pico",
      name: "pico",
    }),
    "pico",
  );
  assert.match(newSessionHref("/projects/pico"), /workspace=%2Fprojects%2Fpico/u);

  const appSource =
    (await rendererSource("pages/ConversationPage.tsx")) +
    (await rendererSource("conversation/useConversationPageModel.ts")) +
    (await rendererSource("conversation/ConversationPageComposer.tsx")) +
    (await rendererSource("AppShell.tsx"));
  assert.match(appSource, /workspaceDisplayName\(workspacePath, workspace\)/u);
  assert.match(appSource, /!nested && workspace\?\.temporary/u);
  assert.match(appSource, /TEMPORARY_WORKSPACE_GROUP_LABEL/u);
  assert.match(
    appSource,
    /const projectWorkspaceOptions = data\.workspaces\.filter\([\s\S]*?candidate\.temporary !== true/u,
  );
  assert.match(appSource, /projectWorkspaceOptions\.map\(\(workspace\) =>/u);
  assert.match(appSource, /placeholder="无项目"/u);
  assert.match(appSource, /value=\{workspace\?\.temporary \? "" : workspacePath \|\| ""\}/u);
  assert.match(
    appSource,
    /if \(nextWorkspacePath === CHOOSE_PROJECT_OPTION_VALUE\)[\s\S]*?void chooseProjectFolder\(\)/u,
  );
  assert.match(appSource, /value: workspace\.path,\s*label: workspaceDisplayName/u);
  assert.match(appSource, /type: "divider"/u);
  assert.match(appSource, /label: "添加项目…"/u);
  assert.match(appSource, /const chooseProjectFolder = async \(\) =>/u);
  assert.match(
    appSource,
    /const changeNewTaskProject = \(path: string\) =>[\s\S]*?navigate\(newSessionHref\(path\)\)/u,
  );
  assert.match(
    appSource,
    /const chooseProjectFolder[\s\S]*?actions\.chooseWorkspace\(\)[\s\S]*?changeNewTaskProject\(path\)/u,
  );

  const runtimeSource = await rendererSource("useSessionCatalog.ts");
  assert.match(runtimeSource, /workspace\.temporary === true/u);
  assert.match(runtimeSource, /temporary: true as const/u);
});

test("first send leaves the new-task shell as soon as its session appears", async () => {
  const appSource = await rendererSource("conversation/useConversationSubmission.ts");
  assert.match(appSource, /firstSendBaselineRef/u);
  assert.match(appSource, /firstSendSourceRef\.current !== draftKey/u);
  assert.match(appSource, /setAwaitingFirstSession\(true\)/u);
  assert.match(
    appSource,
    /!firstSendBaselineRef\.current\.has\(candidate\.id\)[\s\S]*?sessionHref\(\{ workspacePath: createdSession\.workspacePath, sessionId: createdSession\.id \}\)/u,
  );
});

test("temporary workspace omits trust revocation and Git worktree capabilities", async () => {
  assert.equal(folderWorkspaceCapabilities.isolatedWorktrees, false);
  assert.equal(folderWorkspaceCapabilities.branchMerge, false);

  const appSource = await rendererSource("pages/SettingsPage.tsx");
  const settingsPage = appSource.slice(
    appSource.indexOf("function WorkspaceSettingsPage"),
    appSource.indexOf("function SystemSettingsPage"),
  );
  assert.match(settingsPage, /find\(\(workspace\) => workspace\.temporary === true\)/u);
  assert.match(settingsPage, /filter\(\(workspace\) => workspace\.temporary !== true\)/u);
  assert.match(settingsPage, /Pico 私有任务空间/u);
  assert.match(settingsPage, /temporaryWorkspace \? "ready" : "disabled"/u);
  const projectActions = settingsPage.slice(settingsPage.indexOf("projects.map"));
  assert.match(projectActions, /撤销信任/u);
  assert.match(projectActions, /unregisterWorkspace\(workspace\.path\)/u);
});

test("terminal run notifications batch hydrate so run.finished converges to idle", async () => {
  assert.equal(shouldBatchHydrateRuntimeNotification("run.started"), false);
  assert.equal(shouldBatchHydrateRuntimeNotification("run.timeline"), false);
  for (const topic of ["run.updated", "run.paused", "run.resumed", "run.finished"]) {
    assert.equal(shouldBatchHydrateRuntimeNotification(topic), true, topic);
  }

  const streamSource = await rendererSource("useConversationStream.ts");
  assert.match(streamSource, /applyRuntimeNotification\(/u);
  assert.match(streamSource, /case "hydrate-session":\s*scheduleHydration\(effect\.sessionId\)/u);

  const foldSource = await rendererSource("runtime-notification.ts");
  assert.match(
    foldSource,
    /shouldBatchHydrateRuntimeNotification\(topic\)[\s\S]+kind: "hydrate-session"/u,
  );
});

async function rendererSource(fileName: string): Promise<string> {
  return readFile(
    new URL(`../../../apps/desktop/src/renderer/${fileName}`, import.meta.url),
    "utf8",
  );
}

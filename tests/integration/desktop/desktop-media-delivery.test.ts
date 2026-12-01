import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createRuntimeRequest,
  type RuntimeResult,
  type RuntimeParams,
  type RuntimeMediaReference,
} from "@pico/protocol";
import {
  AgentRuntime,
  type RunAgentCliDependencies,
  type RunAgentCliOptions,
} from "@pico/pico-host/agent-runtime";
import { createProductionRuntimeServices } from "@pico/pico-host/production-host";
import { hostShellDialect } from "@pico/runtime/host-shell";
import { globalSessionManager, Session } from "@pico/pico-host/session";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { createEngineRuntimePort } from "@pico/pico-host/engine-runtime-port-adapter";
import {
  createManagedExecutionBoundary,
  createWorkspaceWritePermissionProfile,
} from "@pico/core/permission-profile";
import { DatabaseSync } from "node:sqlite";
import {
  SqliteSessionWorkbarRepository,
  hasOperationalDatabaseOwner,
  operationalDatabasePath,
} from "@pico/storage";
import { SessionSubscriptionRegistry } from "@pico/pico-host/session-subscription-owner";
import { SqliteSessionContinuitySource } from "@pico/pico-host/sqlite-session-continuity-source";
import { SqliteRuntimeEventStore } from "@pico/pico-host/product-runtime-event-store";
import { initializeRuntimeEventOwner } from "../helpers/runtime-event-owner.js";
import { createArtifactExporter } from "../../../apps/desktop/src/main/artifact-export.js";
import { writeDesktopModelRouting } from "../../fixtures/desktop-model-routing.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY1kAAAAASUVORK5CYII=",
  "base64",
);
const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432000000086d646174", "hex");

function observeMediaCaptureFiles(workspacePath: string) {
  const events: Record<string, unknown>[] = [];
  const original = {
    open: fs.promises.open,
    stat: fs.promises.stat,
    realpath: fs.promises.realpath,
  };
  const started = performance.now();
  const fileName = (path: unknown) => {
    if (typeof path !== "string") return undefined;
    const canonical = (value: string) =>
      process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
    return ["image.png", "movie.mp4"].find(
      (name) => canonical(path) === canonical(join(workspacePath, name)),
    );
  };
  const record = (details: Record<string, unknown>) => {
    if (events.length < 64)
      events.push({ atMs: Date.now(), elapsedMs: performance.now() - started, ...details });
  };
  const prototype = SqliteSessionWorkbarRepository.prototype;
  const originalPublish = prototype.publishArtifactSnapshot;
  prototype.publishArtifactSnapshot = function (input) {
    if (
      !input.artifactId.startsWith("media:") ||
      !(
        (input.mimeType === "image/png" && png.equals(input.content)) ||
        (input.mimeType === "video/mp4" && mp4.equals(input.content))
      )
    )
      return originalPublish.call(this, input);
    const details = {
      phase: "publishArtifactSnapshot",
      mimeType: input.mimeType,
      size: input.content.byteLength,
    };
    try {
      const artifact = originalPublish.call(this, input);
      record({ ...details, outcome: "fulfilled", artifactId: artifact.artifactId });
      return artifact;
    } catch (error) {
      record({
        ...details,
        outcome: "rejected",
        error: String(error).slice(0, 512),
        ...(error instanceof Error && "code" in error ? { code: error.code } : {}),
      });
      throw error;
    }
  };
  const metadata = (value: unknown) => {
    if (!value || typeof value !== "object") return {};
    const fields = value as Record<string, unknown>;
    return {
      ...Object.fromEntries(
        ["dev", "ino", "size", "mtimeMs", "ctimeMs", "mtimeNs", "ctimeNs", "bytesRead"]
          .filter((key) => key in fields)
          .map((key) => [key, typeof fields[key] === "bigint" ? String(fields[key]) : fields[key]]),
      ),
      ...(Buffer.isBuffer(fields.buffer) && typeof fields.bytesRead === "number"
        ? { prefixHex: fields.buffer.subarray(0, Math.min(fields.bytesRead, 32)).toString("hex") }
        : {}),
    };
  };
  const observe = <F extends (...args: never[]) => Promise<unknown>>(
    method: F,
    phase: string,
    name?: string,
    inspect?: (value: Awaited<ReturnType<F>>, args: readonly unknown[]) => Record<string, unknown>,
  ): F =>
    new Proxy(method, {
      apply(target, receiver: unknown, args: unknown[]) {
        const promise = Reflect.apply(target, receiver, args) as ReturnType<F>;
        const file = name ?? fileName(args[0]);
        if (file) {
          const calledAtMs = Date.now();
          // Observe only these two fixture files; return the exact native promise.
          void promise
            .then(
              (value: unknown) =>
                record({
                  phase,
                  file,
                  calledAtMs,
                  outcome: "fulfilled",
                  ...(phase === "realpath" ? { canonical: value } : metadata(value)),
                  ...inspect?.(value as Awaited<ReturnType<F>>, args),
                }),
              (error: unknown) =>
                record({
                  phase,
                  file,
                  calledAtMs,
                  outcome: "rejected",
                  error: String(error).slice(0, 512),
                  ...(error instanceof Error && "code" in error ? { code: error.code } : {}),
                }),
            )
            .catch(() => undefined);
        }
        return promise;
      },
    });
  fs.promises.open = observe(original.open, "open", undefined, (handle, args) => {
    const name = fileName(args[0]);
    if (name) {
      handle.stat = observe(handle.stat, "handle.stat", name);
      handle.read = observe(handle.read, "handle.read", name);
    }
    return {};
  });
  fs.promises.stat = observe(original.stat, "stat");
  fs.promises.realpath = observe(original.realpath, "realpath");
  syncBuiltinESMExports();
  return {
    events,
    record,
    metadata,
    restore() {
      prototype.publishArtifactSnapshot = originalPublish;
      Object.assign(fs.promises, original);
      syncBuiltinESMExports();
    },
  };
}

test(
  "生产回复捕获 bash 生成本地图片/视频，重开及 fork 后按会话读取并另存不可变快照",
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pico-media-production-"));
    const picoHome = join(root, "home");
    await mkdir(picoHome);
    await mkdir(join(root, "workspace"));
    const workspacePath = await realpath(join(root, "workspace"));
    const capture = observeMediaCaptureFiles(workspacePath);
    t.after(() => capture.restore());
    await writeDesktopModelRouting(picoHome);
    const scriptPath = join(root, "generate-media.cjs");
    await writeFile(
      scriptPath,
      `const f=require("node:fs");f.writeFileSync("image.png",Buffer.from("${png.toString("base64")}","base64"));f.writeFileSync("movie.mp4",Buffer.from("${mp4.toString("base64")}","base64"));`,
    );
    const dialect = hostShellDialect();
    const quoteWord = (word: string) =>
      dialect === "powershell"
        ? `'${word.replaceAll("'", "''")}'`
        : `'${word.replaceAll("'", "'\\''")}'`;
    const command = `${dialect === "powershell" ? "& " : ""}${quoteWord(process.execPath)} ${quoteWord(scriptPath)}`;
    let generations = 0;
    const agentRuntime = new (class extends AgentRuntime {
      override execute(options: RunAgentCliOptions, dependencies: RunAgentCliDependencies) {
        let step = 0;
        return super.execute(options, {
          ...dependencies,
          isolatedHeadless: true,
          provider: {
            modelName: "test/media-delivery",
            generate: async (messages) => {
              generations++;
              capture.record({
                phase: "provider.generate",
                generation: generations,
                toolResults: messages
                  .filter((message) => message.toolCallId === "generate-media")
                  .slice(-1)
                  .map((message) => ({
                    role: message.role,
                    toolCallId: message.toolCallId,
                    content: message.content.slice(0, 2048),
                  })),
              });
              if (step++ === 0)
                return {
                  role: "assistant" as const,
                  content: "",
                  toolCalls: [
                    {
                      id: "generate-media",
                      name: "bash",
                      arguments: JSON.stringify({ command }),
                    },
                  ],
                };
              return {
                role: "assistant" as const,
                content: "![图片](image.png)\n\n![视频](movie.mp4)\n\n`![不解析](ignored.png)`",
                images: [
                  {
                    type: "image_base64" as const,
                    mimeType: "image/png",
                    data: png.toString("base64"),
                  },
                ],
              };
            },
          },
        });
      }
    })();
    const makeServices = () =>
      createProductionRuntimeServices({
        env: { PICO_HOME: picoHome, PICO_TEST_TOKEN: "synthetic-token" },
        agentRuntime,
      });
    let services = makeServices();
    const artifactRevisions: number[] = [];
    let unsubscribe = services.desktopService.subscribe((notice) => {
      const payload = notice.payload as Record<string, unknown> | null;
      if (
        notice.topic === "session.resourceChanged" &&
        payload?.["resource"] === "artifacts" &&
        typeof payload["revision"] === "number"
      )
        artifactRevisions.push(payload["revision"]);
    });
    const registry = new SessionSubscriptionRegistry(
      "media-host",
      new SqliteSessionContinuitySource({
        picoHome,
        readMetadata: (workspace, id) =>
          services.desktopService.readSessionContinuityMetadata(workspace, id),
      }),
    );
    const ids: string[] = [];
    t.after(async () => {
      unsubscribe();
      registry.shutdown();
      await services.desktopService.close();
      for (const id of ids)
        await globalSessionManager.delete(id, workspacePath, { picoHome })?.close();
      await services.desktopService.shutdownOwnershipFence().released;
      assert.equal(
        hasOperationalDatabaseOwner(resolvePicoPaths(workspacePath, { picoHome }).workspace.root),
        false,
        "删除媒体夹具前，其工作区的全部 SQLite lease 必须释放",
      );
      await rm(root, { recursive: true, force: true });
    });
    await services.trustStore.trust(workspacePath);
    await services.service.handle(createRuntimeRequest("workspace.register", { workspacePath }));
    const request = createRuntimeRequest("session.send", {
      workspacePath,
      input: { kind: "text", text: "生成图片和视频并在回复中展示" },
      initialSettings: { permissionMode: "full-access", orchestrationMode: "default" },
      idempotencyKey: "media-input",
    });
    const first = (await services.desktopService.handle(
      request,
    )) as unknown as RuntimeResult<"session.send">;
    const sessionId = first.session.sessionId;
    ids.push(sessionId);
    const runtime = await services.service.getWorkspaceRuntime(workspacePath);
    const finished = await runtime.waitForRun(first.run!.runId);
    assert.equal(finished.status, "succeeded", finished.error);
    assert.deepEqual(await readFile(join(workspacePath, "movie.mp4")), mp4);
    const artifactSnapshot = (await services.desktopService.handle(
      createRuntimeRequest("session.artifacts.query", { workspacePath, sessionId, action: "list" }),
    )) as RuntimeResult<"session.artifacts.query">;
    if (
      artifactSnapshot.revision !== 2 ||
      !Array.isArray(artifactSnapshot.artifacts) ||
      artifactSnapshot.artifacts.length !== 2 ||
      artifactRevisions.length !== 1 ||
      artifactRevisions[0] !== 2
    ) {
      let committedMedia: unknown;
      try {
        const projection = (await registry.open(
          { workspacePath, sessionId },
          { connectionId: "media-diagnostic", push: async () => undefined },
        )) as RuntimeResult<"session.subscription.open">;
        committedMedia = projection.durableTail.flatMap((record) =>
          record.item.kind === "assistantMessage"
            ? (record.item.media ?? []).map(({ kind, source, artifactId }) => ({
                kind,
                source,
                artifactId,
              }))
            : [],
        );
      } catch (error) {
        committedMedia = { error: String(error).slice(0, 512) };
      }
      const files = await Promise.all(
        ["image.png", "movie.mp4"].map(async (name) => {
          const path = join(workspacePath, name);
          try {
            const canonical = await realpath(path);
            const info = await stat(path);
            const native = await stat(path, { bigint: true });
            return {
              name,
              canonical,
              dev: info.dev,
              ino: info.ino,
              size: info.size,
              mtimeMs: info.mtimeMs,
              ctimeMs: info.ctimeMs,
              native: capture.metadata(native),
            };
          } catch (error) {
            return { name, error: String(error) };
          }
        }),
      );
      t.diagnostic(
        JSON.stringify({
          workspacePath,
          artifactRevisions,
          artifactSnapshot,
          files,
          committedMedia,
          capturePhases: capture.events,
        }),
      );
    }
    assert.equal(artifactSnapshot.revision, 2);
    assert.ok(Array.isArray(artifactSnapshot.artifacts));
    assert.equal(artifactSnapshot.artifacts.length, 2);
    assert.deepEqual(artifactRevisions, [2], "已订阅的文件面板收到新媒体的artifacts资源事件");
    const view = async (id: string) =>
      (await registry.open(
        { workspacePath, sessionId: id },
        { connectionId: "test", push: async () => undefined },
      )) as RuntimeResult<"session.subscription.open">;
    const references = (await view(sessionId)).durableTail.flatMap((record) =>
      record.item.kind === "assistantMessage" ? (record.item.media ?? []) : [],
    );
    assert.deepEqual(
      references.map((media) => media.kind),
      ["image", "video"],
    );
    assert.deepEqual(
      references.map((media) => media.source),
      ["image.png", "movie.mp4"],
    );
    await rm(join(workspacePath, "image.png"));
    await rm(join(workspacePath, "movie.mp4"));
    unsubscribe();
    await services.desktopService.close();
    await globalSessionManager.delete(sessionId, workspacePath, { picoHome })?.close();
    await services.desktopService.shutdownOwnershipFence().released;
    services = makeServices();
    unsubscribe = services.desktopService.subscribe((notice) => {
      const payload = notice.payload as Record<string, unknown> | null;
      if (
        notice.topic === "session.resourceChanged" &&
        payload?.["resource"] === "artifacts" &&
        typeof payload["revision"] === "number"
      )
        artifactRevisions.push(payload["revision"]);
    });
    const reopened = await view(sessionId);
    assert.deepEqual(
      reopened.durableTail.flatMap((record) =>
        record.item.kind === "assistantMessage" ? (record.item.media ?? []) : [],
      ),
      references,
    );
    await services.desktopService.handle(request);
    assert.equal(generations, 2, "重放输入不能再次执行模型或shell");
    assert.deepEqual(artifactRevisions, [2], "幂等重试不重复发媒体资源事件");
    const fork = (await services.desktopService.handle(
      createRuntimeRequest("session.fork", { workspacePath, sessionId }),
    )) as unknown as RuntimeResult<"session.fork">;
    const forkId = fork.session.sessionId;
    ids.push(forkId);
    const forkRefs = (await view(forkId)).durableTail.flatMap((record) =>
      record.item.kind === "assistantMessage" ? (record.item.media ?? []) : [],
    );
    assert.equal(forkRefs.length, 2);
    assert.notEqual(forkRefs[0]!.artifactId, references[0]!.artifactId);
    assert.equal(forkRefs[0]!.digest, references[0]!.digest);
    const forkSession = new Session(forkId, workspacePath, {
      persistence: true,
      picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    try {
      await forkSession.recover();
      const inheritedImage = forkSession
        .getModelContext()
        .flatMap((message) => message.images ?? [])
        .find((image) => image.type === "image_artifact");
      assert.equal(
        inheritedImage?.type,
        "image_artifact",
        "fork model history retains image attachment identity",
      );
      if (inheritedImage?.type === "image_artifact") {
        assert.equal(inheritedImage.artifactId, forkRefs[0]!.artifactId);
        assert.equal(forkSession.readMediaArtifact(inheritedImage), png.toString("base64"));
      }
    } finally {
      await forkSession.close();
    }

    const query = (params: RuntimeParams<"session.artifacts.query">) =>
      services.desktopService.handle(createRuntimeRequest("session.artifacts.query", params));
    for (const [index, ref] of forkRefs.entries()) {
      const bytes = [png, mp4][index]!;
      const expected = createHash("sha256").update(bytes).digest("hex");
      const part = (await query({
        workspacePath,
        sessionId: forkId,
        artifactId: ref.artifactId,
        action: "read_chunk",
        offsetBytes: 3,
        limitBytes: 7,
      })) as Record<string, unknown>;
      assert.deepEqual(Buffer.from(String(part.contentBase64), "base64"), bytes.subarray(3, 10));
      const destination = join(root, `export-${index}`);
      const exporter = createArtifactExporter({
        query,
        chooseSavePath: async () => destination,
        revealFile: () => assert.fail("不应打开"),
      });
      await exporter.export(
        { workspacePath, sessionId: forkId, artifactId: ref.artifactId },
        "saveAs",
      );
      assert.equal(
        createHash("sha256")
          .update(await readFile(destination))
          .digest("hex"),
        expected,
      );
      await exporter.dispose();
    }
    await assert.rejects(
      query({
        workspacePath,
        sessionId: forkId,
        artifactId: references[0]!.artifactId,
        action: "get",
      }),
    );
  },
);

test("媒体定稿拒绝越界/超限/假引用，保留文字；pure media 与 commitMessageOnce 重试不丢失快照", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-media-session-"));
  await mkdir(join(root, "workspace"));
  const workspace = await realpath(join(root, "workspace"));
  const options = {
    persistence: true,
    picoHome: join(root, "home"),
    runtimePort: createEngineRuntimePort(),
  };
  let session = new Session("media-session", workspace, options);
  t.after(async () => {
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  await session.recover();
  await writeFile(join(workspace, "image.png"), png);
  await writeFile(join(root, "secret.png"), png);
  await symlink(join(root, "secret.png"), join(workspace, "escape.png"));
  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
  png.copy(oversized);
  await writeFile(join(workspace, "large.png"), oversized);
  const original = { role: "assistant" as const, content: "![图](image.png)" };
  const receipt = await session.commitMessageOnce("stable-media", original);
  const saved = await session.runtimeEventStore!.readSessionEvent(session.id, "stable-media");
  assert.equal(saved?.event.kind, "message.committed");
  const refs =
    saved!.event.kind === "message.committed"
      ? (saved!.event.data.message.providerData?.picoMedia as RuntimeMediaReference[])
      : [];
  assert.equal(refs.length, 1);
  await writeFile(join(workspace, "image.png"), "changed");
  await session.close();
  session = new Session("media-session", workspace, options);
  await session.recover();
  const retry = await session.commitMessageOnce("stable-media", original);
  assert.equal(retry.inserted, false);
  assert.deepEqual(retry.cursor, receipt.cursor);
  await writeFile(join(workspace, "link.png"), png);
  await session.commitMessages({
    role: "assistant",
    content:
      "[普通图片链接](link.png)\ntext remains\n![越界](../secret.png)\n![链接](escape.png)\n![过大](large.png)\n![远程](https://example.com/a.png)\n```md\n![代码](image.png)\n```",
    providerData: { picoMedia: refs },
  });
  const last = (await session.runtimeEventStore!.readSession(session.id))
    .filter((event) => event.kind === "message.committed")
    .at(-1)!;
  assert.equal(last.kind, "message.committed");
  if (last.kind === "message.committed")
    assert.equal(last.data.message.providerData?.picoMedia, undefined);
  await session.commitMessages({
    role: "assistant",
    content: "",
    images: [{ type: "image_base64", mimeType: "image/png", data: png.toString("base64") }],
  });
  const projected = await session.runtimeEventStore!.readTranscriptProjectionPage({
    sessionId: session.id,
    maxBytes: 1024 * 1024,
  });
  assert.ok(
    projected.items.some((record) => {
      const item = record.payload as Record<string, unknown>;
      return (
        item.kind === "assistantMessage" &&
        item.content === "" &&
        Array.isArray(item.media) &&
        item.media.length === 1
      );
    }),
  );
  await session.commitMessages(
    {
      role: "assistant",
      content: "",
      images: [{ type: "image_base64", mimeType: "image/png", data: "bad base64" }],
    },
    {
      role: "user",
      content: "",
      images: [{ type: "image_url", url: "https://example.com/remote.png" }],
    },
  );
  const failedMedia = await session.runtimeEventStore!.readTranscriptProjectionPage({
    sessionId: session.id,
    maxBytes: 1024 * 1024,
  });
  assert.equal(
    failedMedia.items.filter(
      (record) => (record.payload as Record<string, unknown>).content === "媒体无法预览",
    ).length,
    2,
  );
  await writeFile(join(workspace, "denied.png"), png);
  const profile = createWorkspaceWritePermissionProfile();
  session.updateRuntimeState({
    boundary: createManagedExecutionBoundary({
      ...profile,
      name: "custom",
      fileSystem: {
        ...profile.fileSystem,
        entries: [
          ...profile.fileSystem.entries,
          { kind: "path", access: "deny", path: join(workspace, "denied.png"), match: "exact" },
        ],
      },
    }),
  });
  await session.commitMessageOnce("denied-media", {
    role: "assistant",
    content: "![禁止](denied.png)",
  });
  const denied = await session.runtimeEventStore!.readSessionEvent(session.id, "denied-media");
  if (denied?.event.kind === "message.committed")
    assert.equal(denied.event.data.message.providerData?.picoMedia, undefined);
  assert.equal(session.getRuntimeStateSnapshot().boundary?.kind, "managed");
  const repository = new SqliteSessionWorkbarRepository({
    storageRoot: session.runtimeStorageRoot,
  });
  assert.equal(
    repository.queryArtifacts({ sessionId: session.id }).artifacts.length,
    1,
    "同bytes复用session snapshot",
  );
  const other = new Session("other-media-session", workspace, options);
  try {
    await other.recover();
    await other.commitMessages({
      role: "assistant",
      content: `![偷取](pico://artifact/${refs[0]!.artifactId})`,
      providerData: { picoMedia: refs },
    });
    assert.equal(repository.queryArtifacts({ sessionId: other.id }).artifacts.length, 0);
  } finally {
    await other.close();
  }
  const projectionStore = new SqliteRuntimeEventStore({ storageRoot: session.runtimeStorageRoot });
  try {
    const projectionId = "media-multi-message";
    const { ownerFence } = await initializeRuntimeEventOwner(projectionStore, {
      sessionId: projectionId,
      workDir: workspace,
    });
    const artifact = repository.publishArtifactSnapshot({
      sessionId: projectionId,
      artifactId: "projection-image",
      title: "图",
      mimeType: "image/png",
      content: png,
    });
    const ref = { ...refs[0]!, artifactId: artifact.artifactId };
    const base = {
      schemaVersion: 2 as const,
      sessionId: projectionId,
      invocationId: "projection",
      runId: "projection-run",
      turnId: "same-turn",
      at: new Date().toISOString(),
      partial: false,
      visibility: "model" as const,
      kind: "message.committed" as const,
    };
    await projectionStore.append(
      {
        ...base,
        eventId: "with-media",
        data: {
          message: {
            role: "assistant",
            content: "![图](image.png)",
            providerData: { picoMedia: [ref] },
          },
        },
      },
      { ownerFence },
    );
    await projectionStore.append(
      {
        ...base,
        eventId: "text-later",
        data: { message: { role: "assistant", content: "媒体已生成" } },
      },
      { ownerFence },
    );
    const page = await projectionStore.readTranscriptProjectionPage({
      sessionId: projectionId,
      maxBytes: 1024 * 1024,
    });
    const item = page.items[0]!.payload as Record<string, unknown>;
    assert.equal(item.content, "媒体已生成");
    assert.deepEqual(item.media, [ref], "同turn后续纯文字保留已登记媒体");
  } finally {
    await projectionStore.close();
  }
  await assert.rejects(
    session.commitMessageOnce("stable-media", { ...original, content: "different" }),
    /another payload/u,
  );
});

test("Markdown 内嵌图片由 host 写入前登记短引用，storage 只持久化结构化引用", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-inline-media-"));
  await mkdir(join(root, "workspace"));
  const workspace = await realpath(join(root, "workspace"));
  const options = {
    persistence: true,
    picoHome: join(root, "home"),
    runtimePort: createEngineRuntimePort(),
  };
  const session = new Session("inline-media", workspace, options);
  t.after(async () => {
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  await session.recover();
  const uri = `data:image/png;base64,${png.toString("base64")}`;
  const content = `\`![代码](${uri})\`\n\n> 说明\n> ![generated image 1](${uri})\n\n- 列表说明\n  ![列表图片](${uri})\n\n[普通链接](${uri})\n\n\`\`\`md\n![代码](${uri})\n\`\`\``;
  const message = {
    role: "assistant" as const,
    content,
    providerData: { signedReplay: "untouched" },
  };
  await session.commitMessageOnce("inline", message);
  const canonical = await session.runtimeEventStore!.readSessionEvent(session.id, "inline");
  assert.equal(canonical?.event.kind, "message.committed");
  if (canonical?.event.kind !== "message.committed") throw new Error("message not durable");
  const saved = canonical.event.data.message;
  assert.ok(!saved.content.includes("data:image/"), "写入前内嵌图片已替换为短引用");
  const refs = saved.providerData?.["picoMedia"] as RuntimeMediaReference[];
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.alt, "generated image 1");
  assert.equal(saved.providerData?.["signedReplay"], "untouched");
  assert.ok(saved.content.includes(`> ![generated image 1](${refs[0]!.source})`));

  const repository = new SqliteSessionWorkbarRepository({
    storageRoot: session.runtimeStorageRoot,
  });
  const first = await session.runtimeEventStore!.readTranscriptProjectionPage({
    sessionId: session.id,
    maxBytes: 1024 * 1024,
  });
  const item = first.items.find((record) =>
    JSON.stringify(record.payload).includes("generated image 1"),
  )!.payload as { content: string; media: RuntimeMediaReference[] };
  assert.deepEqual(item.media, refs);
  const chunk = repository.readArtifactChunk({
    sessionId: session.id,
    artifactId: refs[0]!.artifactId,
  });
  assert.deepEqual(Buffer.from(chunk.contentBase64, "base64"), png);
  const revision = repository.queryArtifacts({ sessionId: session.id }).revision;
  const database = new DatabaseSync(operationalDatabasePath(session.runtimeStorageRoot));
  try {
    database
      .prepare(
        "UPDATE runtime_transcript_projection_state SET projector_version = 10 WHERE session_id = ?",
      )
      .run(session.id);
  } finally {
    database.close();
  }
  const recovered = await session.runtimeEventStore!.readTranscriptProjectionPage({
    sessionId: session.id,
    maxBytes: 1024 * 1024,
  });
  assert.deepEqual(
    recovered.items.find((record) => JSON.stringify(record.payload).includes("generated image 1"))!
      .payload,
    item,
  );
  assert.equal(repository.queryArtifacts({ sessionId: session.id }).revision, revision);

  await session.commitMessageOnce("invalid", {
    role: "assistant",
    content: `![错误格式](data:image/jpeg;base64,${png.toString("base64")})\n![SVG](data:image/svg+xml;base64,PHN2Zy8+)\n![超限](data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64")})`,
  });
  const invalid = await session.runtimeEventStore!.readTranscriptProjectionPage({
    sessionId: session.id,
    maxBytes: 1024 * 1024,
  });
  const failed = invalid.items.at(-1)!.payload as { content: string; media?: unknown[] };
  assert.ok(!failed.media?.length);
  assert.ok(failed.content.length < 200);
  assert.equal(repository.queryArtifacts({ sessionId: session.id }).revision, revision);

  // Storage no longer parses Markdown: an unprepared raw event keeps its data URI
  // and gains no media reference, proving the projector only persists structured refs.
  const rawRoot = await mkdtemp(join(tmpdir(), "pico-inline-media-raw-"));
  const rawStore = new SqliteRuntimeEventStore({ storageRoot: rawRoot });
  try {
    const sessionId = "raw-inline-media";
    const { ownerFence } = await initializeRuntimeEventOwner(rawStore, {
      sessionId,
      workDir: root,
    });
    const rawContent = `![原始](${uri})`;
    await rawStore.append(
      {
        schemaVersion: 2,
        eventId: "raw",
        sessionId,
        invocationId: "raw",
        runId: "raw-run",
        turnId: "raw-turn",
        at: new Date().toISOString(),
        partial: false,
        visibility: "model",
        kind: "message.committed",
        data: { message: { role: "assistant", content: rawContent } },
      },
      { ownerFence },
    );
    const raw = await rawStore.readTranscriptProjectionPage({
      sessionId,
      maxBytes: 1024 * 1024,
    });
    const rawItem = raw.items[0]!.payload as { content: string; media?: unknown[] };
    assert.equal(rawItem.content, rawContent);
    assert.equal(rawItem.media, undefined);
  } finally {
    await rawStore.close();
    await rm(rawRoot, { recursive: true, force: true });
  }
});

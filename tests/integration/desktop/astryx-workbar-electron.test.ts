import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { stopTestChildProcess } from "../helpers/test-runtime-daemon.js";

test(
  "Astryx 工作栏集成：待办修订、地址提交、终端输入与产物菜单",
  { skip: !process.env.PICO_TEST_ELECTRON, timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pico-astryx-workbar-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    await Promise.all([
      build({
        entryPoints: [join(repo, "tests/fixtures/astryx-workbar-electron.renderer.tsx")],
        bundle: true,
        platform: "browser",
        format: "iife",
        jsx: "automatic",
        loader: { ".svg": "dataurl" },
        define: { "process.env.NODE_ENV": '"production"' },
        outfile: join(root, "renderer.js"),
      }),
      build({
        entryPoints: [join(repo, "tests/fixtures/astryx-workbar-electron.ts")],
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        external: ["electron"],
        outfile: join(root, "main.mjs"),
      }),
    ]);
    await writeFile(
      join(root, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="renderer.css"><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden}button{font:inherit}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
    );
    // Windows 上空字符串仍被 Electron 视为已设置（会退化为纯 Node），必须真正删除。
    const environment = { ...process.env };
    delete environment.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.env.PICO_TEST_ELECTRON!, [join(root, "main.mjs"), root], {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => stopTestChildProcess(child));
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(output))));
    });
    assert.match(output, /ASTRYX_WORKBAR_ELECTRON_OK/);
    console.log(output);
  },
);

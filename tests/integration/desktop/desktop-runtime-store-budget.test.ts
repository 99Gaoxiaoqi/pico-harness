import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/** GOV-22 phase C baseline: shrink only as later phases extract more domains. */
const RUNTIME_STORE_LINE_BUDGET = 2_300;

async function rendererSource(fileName: string): Promise<string> {
  return readFile(
    new URL(`../../../apps/desktop/src/renderer/${fileName}`, import.meta.url),
    "utf8",
  );
}

test("runtime store stays a composition layer within its line budget", async () => {
  const source = await rendererSource("runtime.ts");
  const lines = source.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n").length;
  assert.ok(
    lines <= RUNTIME_STORE_LINE_BUDGET,
    `runtime.ts 现有 ${lines} 行，超出预算 ${RUNTIME_STORE_LINE_BUDGET}；请把域逻辑移入 useXxxActions`,
  );

  assert.match(source, /usePendingSendActions\(/u);
  assert.match(source, /useProviderActions\(/u);
  assert.match(source, /useSessionCatalog\(/u);
  assert.match(source, /useRuntimeConnection\(/u);
  assert.match(source, /useConversationStream\(/u);
  assert.match(source, /useMemoryActions\(/u);
  assert.match(source, /useExperienceActions\(/u);
  assert.match(source, /useUsageActions\(/u);
  // Domain actions must not be re-inlined into the store composition layer.
  for (const inlined of [
    "async sendMessage(",
    "async recoverPendingSend(",
    "abandonPendingSend(sourceKey)",
    "async upsertProvider(",
    "async deleteProvider(",
    "async setWebSearch(",
    "async setProviderCredential(",
    "const loadWorkspace = useCallback",
    "const loadConversation = useCallback",
    "const loadWorkspaceIndex = useCallback",
    "const bootstrap = useCallback",
    "async queryUsage(",
    "async queryMemoryScope(",
    "async updateMemoryItem(",
    "async deleteMemoryItem(",
    "async updateUserMemorySettings(",
    "async queryTaskExperiences(",
    "async reviewTaskExperience(",
    "async queryExperienceUses(",
    "const loadMemory = useCallback",
  ])
    assert.ok(!source.includes(inlined), `${inlined.slice(0, -1)} 应留在域 hook 中`);
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteMemoryItemStore } from "../../../packages/storage/src/sqlite/sqlite-memory-item-store.js";
import {
  SQLITE_LONG_TERM_MEMORY_SCHEMA_VERSION,
  initializeSqliteLongTermMemoryDatabase,
} from "../../../packages/storage/src/sqlite/atomic-memory-schema.js";
import { scanExperienceDomainOwnership } from "../../../scripts/check-architecture-boundaries.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const EXPERIENCE_TABLES = [
  "execution_learning_control",
  "execution_learning_admissions",
  "execution_learning_native_facts",
  "execution_learning_candidates",
  "execution_learning_tickets",
  "execution_learning_jobs",
  "execution_learning_tombstones",
  "execution_learning_attempts",
  "execution_learning_items",
  "task_experience_tasks",
  "task_experience_observations",
  "task_experience_actions",
];

test("GOV-34 方案 B：执行学习是经验证据子域，而非第四对等域", () => {
  assert.deepEqual(
    scanExperienceDomainOwnership({ repositoryRoot }),
    [],
    "域所有权门禁必须为零违规：证据端口由 TaskExperienceStore 组合，schema 只有一个所有者",
  );

  // 合并后删除的旧 schema 模块不得复活。
  assert.equal(
    existsSync(resolve(repositoryRoot, "packages/storage/src/sqlite/task-experience-schema.ts")),
    false,
    "task-experience-schema.ts 已并入 experience-schema.ts",
  );

  const store = new SqliteMemoryItemStore(":memory:");
  try {
    assert.equal(store.schemaVersion(), SQLITE_LONG_TERM_MEMORY_SCHEMA_VERSION);
    assert.equal(
      "executionLearning" in store,
      false,
      "合并后只保留一个经验端口，executionLearning 字段必须删除",
    );
    // 同一端口同时承载经验生命周期与命令行/文件证据，调用方不再跨域拼装。
    assert.equal(typeof store.taskExperiences.reviewTaskExperience, "function");
    assert.equal(typeof store.taskExperiences.readExecutionLearningInputEpoch, "function");
    assert.equal(typeof store.taskExperiences.listNativeFacts, "function");
  } finally {
    store.close();
  }
});

test("经验 bounded context 在 memory.sqlite 中声明全部证据与任务经验表", () => {
  const db = new DatabaseSync(":memory:");
  try {
    initializeSqliteLongTermMemoryDatabase(db);
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row) => String(row.name)),
    );
    for (const table of EXPERIENCE_TABLES) assert.ok(tables.has(table), `缺少 ${table}`);
    // v16 迁移把旧复用投影并入反馈账本；旧表不得在初始化后复活。
    assert.equal(tables.has("task_experience_reuse"), false);
    assert.equal(tables.has("experience_uses"), true);
  } finally {
    db.close();
  }
});

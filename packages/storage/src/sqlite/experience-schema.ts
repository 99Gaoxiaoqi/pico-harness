/**
 * 经验（experience）bounded context 的唯一 schema 所有者（GOV-34 方案 B）。
 *
 * execution-learning 是任务经验的证据子域，因此 `execution_learning_*` 表与
 * `task_experience_*` 表由同一模块声明。物理表名保持不变：合并只是语义/所有权收敛，
 * 不做 v21 迁移、外键重建或用户库改名（ADR-0014/0015）。
 */

export const EXECUTION_LEARNING_SCHEMA_SQL = `
CREATE TABLE execution_learning_control(scope TEXT PRIMARY KEY,input_epoch INTEGER NOT NULL DEFAULT 0,management_revision INTEGER NOT NULL DEFAULT 0,resource_revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE execution_learning_admissions(admission_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,session_id TEXT NOT NULL,run_id TEXT NOT NULL,record_json TEXT NOT NULL,UNIQUE(session_id,run_id));
CREATE TABLE execution_learning_native_facts(admission_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,prepared_event_id TEXT NOT NULL,kind TEXT NOT NULL,record_json TEXT NOT NULL,PRIMARY KEY(admission_id,tool_call_id,kind));
CREATE TABLE execution_learning_candidates(candidate_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,session_id TEXT NOT NULL,run_id TEXT NOT NULL,failure_key TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,item_id TEXT,updated_at INTEGER NOT NULL,record_json TEXT NOT NULL);
CREATE INDEX execution_learning_candidates_scope ON execution_learning_candidates(workspace_key,state,updated_at);
CREATE TABLE execution_learning_tickets(ticket_id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL,record_json TEXT NOT NULL,result_json TEXT,FOREIGN KEY(candidate_id) REFERENCES execution_learning_candidates(candidate_id));
CREATE TABLE execution_learning_jobs(job_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,candidate_id TEXT NOT NULL,state TEXT NOT NULL,lease_until INTEGER NOT NULL,fencing_token INTEGER NOT NULL,updated_at INTEGER NOT NULL,record_json TEXT NOT NULL,FOREIGN KEY(candidate_id) REFERENCES execution_learning_candidates(candidate_id));
CREATE INDEX execution_learning_jobs_ready ON execution_learning_jobs(state,lease_until,updated_at);
CREATE TABLE execution_learning_tombstones(failure_key TEXT PRIMARY KEY,created_at INTEGER NOT NULL);
CREATE TABLE execution_learning_attempts(failure_key TEXT NOT NULL,workspace_key TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX execution_learning_attempts_scope ON execution_learning_attempts(workspace_key,created_at);
CREATE TABLE execution_learning_items(item_id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL,item_content_hash TEXT NOT NULL,source_type TEXT NOT NULL DEFAULT 'execution-validated',metadata_json TEXT,FOREIGN KEY(item_id) REFERENCES memory_items(item_id) ON DELETE CASCADE);
`;

export const TASK_EXPERIENCE_SCHEMA_SQL = `
CREATE TABLE task_experience_tasks(task_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,session_id TEXT NOT NULL,task_version INTEGER NOT NULL,through_sequence INTEGER NOT NULL,updated_at INTEGER NOT NULL,record_json TEXT NOT NULL);
CREATE INDEX task_experience_tasks_scope ON task_experience_tasks(workspace_key,session_id,updated_at DESC);
CREATE TABLE task_experience_observations(observation_id TEXT PRIMARY KEY,task_id TEXT NOT NULL,task_version INTEGER NOT NULL,record_json TEXT NOT NULL,FOREIGN KEY(task_id) REFERENCES task_experience_tasks(task_id) ON DELETE CASCADE);
CREATE INDEX task_experience_observations_task ON task_experience_observations(task_id,task_version);
CREATE TABLE task_experience_reuse(reuse_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,session_id TEXT NOT NULL,candidate_id TEXT NOT NULL,content_version INTEGER NOT NULL,record_json TEXT NOT NULL);
CREATE INDEX task_experience_reuse_scope ON task_experience_reuse(workspace_key,session_id);
CREATE TABLE task_experience_actions(operation_id TEXT PRIMARY KEY,workspace_key TEXT NOT NULL,candidate_id TEXT NOT NULL,request_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at INTEGER NOT NULL);
`;

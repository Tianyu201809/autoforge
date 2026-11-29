/** SQLite schema v10 adds local CLI selection and durable Agent thread identifiers. */
export const MIGRATION_010 = `
ALTER TABLE ai_projects ADD COLUMN agent_cli_id TEXT;
ALTER TABLE ai_projects ADD COLUMN agent_thread_id TEXT;
`

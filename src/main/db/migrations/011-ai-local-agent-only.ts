/** SQLite schema v11 removes the retired model-profile association from AI projects. */
export const MIGRATION_011 = `
ALTER TABLE ai_projects DROP COLUMN profile_id;
`

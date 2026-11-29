import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MIGRATION_001 } from '../migrations/001-initial'
import { openSqliteDatabase } from '../sqlite-adapter'
import { ConfigRepository } from './config-repository'

test('drops legacy model profile settings when reading and saving app configuration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'autoforge-config-test-'))
  const db = await openSqliteDatabase(join(directory, 'test.db'))
  try {
    db.exec(MIGRATION_001)
    db.prepare('INSERT INTO app_settings (id, config) VALUES (1, ?)').run(JSON.stringify({
      llmProfiles: [{ id: 'profile-old', apiKey: 'must-be-removed' }],
      activeLlmProfileId: 'profile-old',
      hub: { url: 'https://hub.example.test' }
    }))
    const repository = new ConfigRepository(db)

    const loaded = repository.getConfig()
    assert.equal('llmProfiles' in loaded, false)
    assert.equal('activeLlmProfileId' in loaded, false)
    assert.equal(loaded.hub?.url, 'https://hub.example.test')

    repository.setConfig({})
    const persisted = JSON.parse((db.prepare('SELECT config FROM app_settings WHERE id = 1').get() as { config: string }).config) as Record<string, unknown>
    assert.equal('llmProfiles' in persisted, false)
    assert.equal('activeLlmProfileId' in persisted, false)
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

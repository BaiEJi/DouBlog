import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createVaultIntakeKey, createVaultMaterial, decryptBlob, encryptBlob, unlockVault } from '../src/vault/components/crypto.js'

const target = process.env.DOUBLOG_TEST_VAULT_ORIGIN

test('real Vault stdio MCP manages accounts with local plaintext and remote ciphertext', { skip: !target }, async t => {
  const url = new URL(target)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '20215', 'use the dedicated isolated backend')
  const admin = { Authorization: 'Basic ' + Buffer.from('mindmap-qa:qa-only-isolated-db').toString('base64'),
    'Content-Type': 'application/json' }
  const passwordSource = await readFile(new URL('../../backend/app/vault/default_setup.py', import.meta.url), 'utf8')
  const password = passwordSource.match(/^DEFAULT_VAULT_MASTER_PASSWORD = '([^']+)'$/m)[1]
  const firstPassword = 'first-fake-password-731'
  const secondPassword = 'updated-fake-password-849'
  const totpSeed = 'JBSWY3DPEHPK3PXP'
  const directPassword = '  a  '
  const { account } = await createVaultMaterial(password)
  async function request(path, method = 'GET', body) {
    const response = await fetch(target + path, { method, headers: admin,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.equal(response.ok, true, 'HTTP ' + response.status + ' for ' + path)
    return result.data
  }
  await request('/api/vault/import', 'POST', { format: 'doublog-vault-backup', version: 2, account, items: [], attachments: [] })
  const module = (await request('/api/confcenter/mcp')).find(item => item.key === 'vault')
  assert.equal(module.tools.length, 10)
  await request('/api/confcenter/mcp/vault/tools/add_password', 'PUT', { enabled: true })
  const { token } = await request('/api/confcenter/mcp/vault/tokens', 'POST', { name: 'Vault stdio QA' })
  const key = await unlockVault(account, password)
  const intake_key = await createVaultIntakeKey(key)
  await request('/api/vault/account/intake-key', 'PUT', { expected_key: account.kdf_salt, intake_key })
  const direct = await fetch(target + '/mcp/vault', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'add_password', arguments: { name: '直存密码', username: 'demo', password: directPassword },
    } }),
  })
  assert.equal(direct.status, 200)
  const directResult = (await direct.json()).result
  assert.equal(Boolean(directResult.isError), false)
  const directId = directResult.structuredContent.id
  const directRow = (await request('/api/vault/items')).items.find(item => item.id === directId)
  const intakeVaultKey = await unlockVault(await request('/api/vault/account'), password)
  const directData = await decryptBlob(intakeVaultKey, directRow.blob)
  assert.equal(Object.hasOwn(directData, 'tags'), false)
  assert.equal(Object.hasOwn(directData, 'login_methods'), false)
  for (const tool of module.tools.filter(tool => tool.name !== 'add_password')) {
    await request('/api/confcenter/mcp/vault/tools/' + tool.name, 'PUT', { enabled: true })
  }
  const directory = await mkdtemp(join(tmpdir(), 'doublog-vault-mcp-'))
  t.after(async () => {
    try { await unlink(join(directory, 'demo-vault.json')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    await rmdir(directory)
  })
  const client = new Client({ name: 'vault-integration-test', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['tools/run-vault-mcp.mjs'],
    env: {
      DOUBLOG_VAULT_MCP_URL: target + '/mcp/vault', DOUBLOG_VAULT_MCP_TOKEN: token,
      DOUBLOG_VAULT_MASTER_PASSWORD: password, DOUBLOG_VAULT_BACKUP_DIR: directory,
    },
  })
  t.after(() => client.close())
  await client.connect(transport)
  const localTools = (await client.listTools()).tools
  assert.deepEqual(localTools.map(item => item.name).sort(), [
    'create_category', 'create_password', 'find_password', 'update_password', 'manage_vault_directories',
    'manage_vault_entry', 'manage_vault_attachments', 'manage_vault_backup', 'inspect_vault', 'lock_vault',
  ].sort())
  for (const name of ['create_password', 'update_password', 'find_password']) {
    const schema = JSON.stringify(localTools.find(item => item.name === name).inputSchema)
    assert.doesNotMatch(schema, /"tags"|"login_methods"/)
  }
  async function tool(name, args = {}) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(Boolean(result.isError), false, result.content?.map(item => item.text).join('\n'))
    return result.structuredContent
  }

  const group = await tool('manage_vault_directories', { action: 'create_group', name: '测试分组' })
  const category = await tool('create_category', { name: '测试类别' })
  const id = (await tool('create_password', {
    service: '测试账号', site_name: '测试网站', username: 'user@example.test',
    group_id: group.id, category: category.id, details: { secrets: [{ kind: '2fa_secret', value: totpSeed }] },
    password: firstPassword,
  })).id
  const newRow = (await request('/api/vault/items')).items.find(item => item.id === id)
  const newData = await decryptBlob(key, newRow.blob)
  const legacyFields = { tags: ['historical-tag-qa'], login_methods: ['Passkey'] }
  for (const field of Object.keys(legacyFields)) assert.equal(Object.hasOwn(newData, field), false)
  await request('/api/vault/items/' + id, 'PUT', { blob: await encryptBlob(key, { ...newData, ...legacyFields }) })
  for (const [name, args] of [['create_password', { service: '不应创建' }], ['update_password', { item_id: id }]]) {
    for (const [field, value] of Object.entries(legacyFields)) {
      const result = await client.callTool({ name, arguments: { ...args, details: { [field]: value } } })
      assert(result.isError)
    }
  }
  const match = await tool('find_password', { query: '测试网站', group_id: group.id })
  assert.equal(match.total, 1)
  assert.equal((await tool('find_password', { query: 'historical-tag-qa' })).total, 0)
  const detail = await tool('find_password', { item_id: id })
  assert.equal(detail.entry.has_password, true)
  assert(!JSON.stringify(detail).includes(firstPassword))
  assert(!JSON.stringify(detail).includes(totpSeed))
  assert.doesNotMatch(JSON.stringify([match, detail]), /"tags"|"login_methods"/)
  const occupied = await client.callTool({ name: 'manage_vault_directories', arguments: {
    kind: 'category', action: 'delete', id: category.id,
  } })
  assert(occupied.isError)
  const emptyCategory = await tool('create_category', { name: '空类别' })
  await tool('manage_vault_directories', { kind: 'category', action: 'delete', id: emptyCategory.id })
  await request('/api/confcenter/mcp/vault/tools/read_vault_data', 'PUT', { enabled: false })
  const disabled = await client.callTool({ name: 'find_password', arguments: { item_id: id, view: 'secrets' } })
  assert(disabled.isError)
  assert(!JSON.stringify(disabled).includes(firstPassword))
  await request('/api/confcenter/mcp/vault/tools/read_vault_data', 'PUT', { enabled: true })
  await tool('update_password', { item_id: id, if_revision: detail.revision, password: secondPassword })
  const stale = await client.callTool({ name: 'update_password', arguments: {
    item_id: id, if_revision: detail.revision, details: { notes: '过期写入' },
  } })
  assert(stale.isError)
  const secrets = await tool('find_password', { query: '测试网站', view: 'secrets' })
  assert.equal(secrets.password, secondPassword)
  assert.equal(secrets.password_history[0].value, firstPassword)
  assert.equal(secrets.secrets[0].value, totpSeed)
  assert.equal((await tool('find_password', { item_id: directId, view: 'secrets' })).password, directPassword)
  assert.match((await tool('find_password', { item_id: id, view: 'totp' })).code, /^\d{6}$/)
  const auto = await tool('create_password', { service: '测试账号二', site_name: '测试网站' })
  assert.equal(auto.generated_password.length, 20)
  const ambiguous = await tool('find_password', { query: '测试网站', view: 'secrets' })
  assert.equal(ambiguous.total, 2)
  assert(!JSON.stringify(ambiguous).includes(secondPassword))
  await tool('manage_vault_entry', { action: 'trash', item_id: auto.id })
  await tool('manage_vault_entry', { action: 'purge', item_id: auto.id })

  const attachment = await tool('manage_vault_attachments', { action: 'add', item_id: id, filename: 'dummy.txt', data: 'SGVsbG8=' })
  assert.equal((await tool('manage_vault_attachments', { action: 'get', attachment_id: attachment.id })).data, 'SGVsbG8=')
  assert.equal((await tool('manage_vault_attachments', { action: 'list', item_id: id })).items[0].filename, 'dummy.txt')
  const risks = await tool('inspect_vault', { action: 'security' })
  assert(!JSON.stringify(risks).includes(secondPassword))

  const raw = await request('/api/vault/items')
  assert(!JSON.stringify(raw).includes(secondPassword))
  assert(!JSON.stringify(raw).includes(totpSeed))
  assert((await request('/api/vault/account')).category_catalog)
  assert.equal((await tool('manage_vault_entry', { action: 'favorite', item_id: id, favorite: true })).favorite, true)
  assert((await tool('manage_vault_entry', { action: 'mark_used', item_id: id })).last_used_at)
  await tool('manage_vault_entry', { action: 'trash', item_id: id })
  assert.equal((await tool('find_password', { trashed: true })).total, 1)
  await tool('manage_vault_entry', { action: 'restore', item_id: id })
  await tool('manage_vault_backup', { action: 'export', filename: 'demo-vault.json' })
  const backup = await readFile(join(directory, 'demo-vault.json'), 'utf8')
  assert(!backup.includes(secondPassword))
  assert.equal(JSON.parse(backup).attachments.length, 1)
  await tool('manage_vault_attachments', { action: 'delete', item_id: id, attachment_id: attachment.id })
  await tool('manage_vault_entry', { action: 'trash', item_id: id })
  assert.equal((await tool('manage_vault_entry', { action: 'purge', item_id: id })).attachments_purged, true)
  assert.equal((await tool('manage_vault_backup', { action: 'restore', filename: 'demo-vault.json' })).imported_items, 2)
  const locked = await client.callTool({ name: 'find_password', arguments: {} })
  assert(locked.isError)
  const recovered = await request('/api/vault/items')
  assert.equal(recovered.total, 2)
  assert(!JSON.stringify(recovered).includes('直存密码'))
  const reread = await unlockVault(await request('/api/vault/account'), password)
  const reopened = await Promise.all(recovered.items.map(item => decryptBlob(reread, item.blob)))
  assert.equal(reopened.find(item => item.service === '直存密码').password.value, directPassword)
  const editedLegacy = reopened.find(item => item.service === '测试账号')
  for (const [field, value] of Object.entries(legacyFields)) assert.deepEqual(editedLegacy[field], value)
})

import { mkdir, lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { decryptBlob, encryptBlob, rememberVaultIntakeKey, unlockVault } from '../src/vault/components/crypto.js'
import { analyzeSecurity, applyPasswordChange, emptyItem, generatePassword, itemMatches } from '../src/vault/components/core.js'
import { accountSiteName, loginName } from '../src/vault/components/accountBook.js'
import { changeGroups, readGroups } from '../src/vault/components/groups.js'
import { buildCatalog, changeCategories, validateCategories } from '../src/vault/components/categories.js'
import { restorePayload } from '../src/vault/components/backup.js'
import { clearPwnedCache, pwnedCount } from '../src/vault/components/hibp.js'
import { looksLikeBase32Secret, parseOtpauth, totpNow } from '../src/vault/components/totp.js'

const MAX_ATTACHMENT = 5 * 1024 * 1024
const mutation = () => ({ mutation_id: crypto.randomUUID() })

function wrappingVersion(material) {
  const { t, m, p } = material.kdf_params
  const { n, ct } = material.wrapped_vault_key
  return JSON.stringify([material.kdf_salt, t, m, p, n, ct])
}

async function openBox(key, box, label) {
  try {
    return await decryptBlob(key, box)
  } catch {
    throw new Error(label + '无法解密，请检查密码库或备份版本')
  }
}

function summary(row) {
  return {
    id: row.id, revision: row.blob.n, service: row.data.service, website: accountSiteName(row.data),
    username: loginName(row.data), type: row.data.type, category: row.data.category,
    group_id: row.data.group_id || '', favorite: row.favorite,
    last_used_at: row.last_used_at, updated_at: row.updated_at, deleted_at: row.deleted_at,
  }
}

function fieldView(row) {
  const { password, password_history, secrets, custom_fields, ...entry } = row.data
  delete entry.tags
  delete entry.login_methods
  return {
    ...summary(row), entry: {
      ...entry,
      has_password: Boolean(password?.value),
      password_history_count: password_history?.length ?? 0,
      secrets: (secrets || []).map(({ kind }) => ({ kind })),
      custom_fields: (custom_fields || []).map(field => field.secret ? { key: field.key, secret: true } : field),
    },
  }
}

function sensitive(row) {
  const data = row.data
  return {
    id: row.id, revision: row.blob.n, password: data.password?.value ?? null,
    password_history: data.password_history ?? [], secrets: data.secrets ?? [],
    custom_fields: (data.custom_fields ?? []).filter(field => field.secret),
  }
}

function fileBytes(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(MAX_ATTACHMENT / 3)
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('附件内容需要合法 Base64，原始文件最多 5 MiB')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_ATTACHMENT || bytes.toString('base64') !== encoded) {
    throw new Error('附件内容需要合法 Base64，原始文件最多 5 MiB')
  }
  return bytes.length
}

function verifyAttachment(data) {
  if (typeof data?.filename !== 'string' || typeof data?.mime !== 'string') throw new Error('附件格式无效')
  return fileBytes(data.data)
}

export async function connectVaultClient({ target, bearer }) {
  const url = new URL(target)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search
      || url.hash || !url.pathname.endsWith('/mcp/vault')) throw new Error('需要 DouBlog 的 /mcp/vault 地址')
  const client = new Client({ name: 'doublog-vault-local', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
  }))
  return client
}

export function createVaultOperations({ client, masterPassword, backupDirectory }) {
  let key = null
  let keyVersion = null
  let secret = masterPassword

  async function call(name, args = {}) {
    let result
    try {
      result = await client.callTool({ name, arguments: args })
    } catch {
      throw new Error('DouBlog 未接受 ' + name + '，请检查连接、令牌和工具开关')
    }
    if (result.isError) throw new Error(result.content?.find(entry => entry.type === 'text')?.text || 'DouBlog 密码库请求失败')
    return result.structuredContent
  }

  function lock() {
    key = null
    secret = undefined
    keyVersion = null
    clearPwnedCache()
    return { locked: true }
  }

  async function unlocked() {
    const material = await call('read_vault_data', { action: 'unlock' })
    const version = wrappingVersion(material)
    if (key && keyVersion !== version) lock()
    if (!key) {
      if (!secret) throw new Error('密码库已锁定，请在本机设置主密码并重新连接')
      try {
        key = await unlockVault(material, secret)
        keyVersion = version
      } catch {
        throw new Error('本机解锁失败，请检查主密码')
      }
    }
    rememberVaultIntakeKey(key, material.intake_key)
    return { key, material }
  }

  async function decryptRow(ctx, row) {
    if (!row?.blob) throw new Error('条目密文缺失')
    return { ...row, data: await openBox(ctx.key, row.blob, '条目 #' + row.id) }
  }

  async function entry(ctx, id, revision) {
    const row = await call('read_vault_data', { action: 'get', item_id: id })
    if (revision && row.blob.n !== revision) throw new Error('条目版本已变化，请重新读取')
    return decryptRow(ctx, row)
  }

  async function entries(ctx, trashed = false) {
    const result = []
    for (let page = 1; ; page++) {
      const batch = await call('read_vault_data', { action: 'list', page, page_size: 10, trashed })
      result.push(...await Promise.all(batch.items.map(row => decryptRow(ctx, row))))
      if (!batch.has_more) return result
    }
  }

  async function catalogs(ctx) {
    return {
      groups: await readGroups(ctx.key, ctx.material.group_catalog),
      categories: ctx.material.category_catalog
        ? validateCategories(await openBox(ctx.key, ctx.material.category_catalog, '类别目录')) : [],
    }
  }

  function guard(ctx, row) {
    return { item_id: row.id, expected_key: ctx.material.kdf_salt, expected_item_nonce: row.blob.n, ...mutation() }
  }

  async function setState(name, { item_id, if_revision, ...fields }) {
    const ctx = await unlocked()
    const row = await entry(ctx, item_id, if_revision)
    return call(name, { ...guard(ctx, row), ...fields })
  }

  async function saveEntry({ item_id, if_revision, fields, new_password, generate_length, reason, favorite }) {
    const ctx = await unlocked()
    const existing = item_id ? await entry(ctx, item_id, if_revision) : null
    if (existing?.deleted_at) throw new Error('请先恢复回收站中的条目')
    const data = { ...emptyItem(), ...existing?.data, ...fields }
    data.service = data.service?.trim()
    if (!data.service) throw new Error('账号名称不能为空')
    if (new_password !== undefined && generate_length !== undefined) throw new Error('请选择手动设置或生成密码')
    if (generate_length !== undefined) new_password = generatePassword({ length: generate_length })
    const changed = new_password !== undefined && applyPasswordChange(data, new_password, reason)
    const args = { expected_key: ctx.material.kdf_salt, ...mutation() }
    const assignGroup = Object.hasOwn(fields, 'group_id')
    const assignCategory = Object.hasOwn(fields, 'category')
    if (assignGroup || assignCategory) {
      const { groups, categories } = await catalogs(ctx)
      if (assignGroup) {
        if (data.group_id && !groups.some(group => group.id === data.group_id)) throw new Error('分组不存在')
        args.expected_group_nonce = ctx.material.group_catalog?.n ?? null
      }
      if (assignCategory) {
        if (!buildCatalog(categories, []).some(category => category.key === data.category)) throw new Error('类别不存在')
        args.expected_category_nonce = ctx.material.category_catalog?.n ?? null
      }
    }
    if (existing) Object.assign(args, { item_id, expected_item_nonce: existing.blob.n })
    if (favorite !== undefined) args.favorite = favorite
    if (changed) args.password_updated_at = data.password_updated_at
    args.blob = await encryptBlob(ctx.key, data)
    const result = await call('save_vault_data', { action: 'entry', ...args })
    return { id: result.id, revision: result.nonce, service: data.service, password_changed: Boolean(changed),
      ...(generate_length !== undefined ? { generated_password: new_password } : {}) }
  }

  async function editCatalog({ kind, action, id, name }) {
    const ctx = await unlocked()
    const { groups, categories } = await catalogs(ctx)
    const isGroup = kind === 'group'
    const key = id ?? (isGroup ? 'g_' : 'c_') + crypto.randomUUID()
    const audited = !isGroup && action === 'delete' ? [...await entries(ctx), ...await entries(ctx, true)] : null
    const updated = isGroup
      ? changeGroups(groups, { action, id: key, name })
      : changeCategories(categories, audited ?? [], { action, key, label: name })
    const field = isGroup ? 'group_catalog' : 'category_catalog'
    const result = await call('save_vault_data', {
      action: kind,
      ...mutation(), expected_key: ctx.material.kdf_salt,
      expected_nonce: ctx.material[field]?.n ?? null, blob: await encryptBlob(ctx.key, updated),
      ...(audited ? { expected_items: audited.map(row => [row.id, row.blob.n]) } : {}),
    })
    return { id: key, revision: result.nonce }
  }

  async function backupPath(filename) {
    if (!backupDirectory) throw new Error('请先在本机配置 DOUBLOG_VAULT_BACKUP_DIR')
    await mkdir(backupDirectory, { recursive: true, mode: 0o700 })
    return join(backupDirectory, filename)
  }

  async function exportBackup({ filename }) {
    const path = await backupPath(filename)
    const { backup, snapshot } = await call('manage_vault_backup', { action: 'export' })
    await writeFile(path, JSON.stringify(backup), { flag: 'wx', mode: 0o600 })
    return { filename, snapshot, items: backup.items.length, attachments: backup.attachments.length }
  }

  async function restoreBackup({ filename }) {
    const path = await backupPath(filename)
    if (!(await lstat(path)).isFile()) throw new Error('备份目录中找不到普通备份文件')
    let backup
    try { backup = JSON.parse(await readFile(path, 'utf8')) } catch { throw new Error('无法读取 JSON 备份') }
    const current = await call('get_vault_status')
    const snapshot = current.initialized ? (await call('manage_vault_backup', { action: 'export' })).snapshot : null
    const cursor = restorePayload(backup, undefined)
    delete cursor.expected_key
    if (!secret) throw new Error('请在本机配置固定主密码并重新连接')
    let verificationKey
    try { verificationKey = await unlockVault(cursor.account, secret) }
    catch { throw new Error('备份必须使用当前固定主密码') }
    await readGroups(verificationKey, cursor.account.group_catalog)
    if (cursor.account.category_catalog) validateCategories(await openBox(verificationKey, cursor.account.category_catalog, '备份类别'))
    else if (backup.custom_categories?.length) cursor.account.category_catalog = await encryptBlob(verificationKey, validateCategories(backup.custom_categories))
    for (const row of cursor.items) await openBox(verificationKey, row.blob, '备份条目')
    for (const file of cursor.attachments) verifyAttachment(await openBox(verificationKey, file.blob, '备份附件'))
    const result = await call('manage_vault_backup', { action: 'restore', ...mutation(), expected_snapshot: snapshot, backup: cursor })
    lock()
    return { ...result, locked: true }
  }

  return {
    lock,
    status: () => call('get_vault_status'),
    audit: args => call('list_vault_audit', args),
    async list({ query, group_id, category, favorite, trashed, page, page_size }) {
      const ctx = await unlocked()
      const rows = await entries(ctx, trashed)
      const groups = query || group_id !== undefined ? await readGroups(ctx.key, ctx.material.group_catalog) : []
      const names = new Map(groups.map(group => [group.id, group.name]))
      const found = rows.filter(row => (
        (favorite === undefined || favorite === row.favorite)
        && (group_id === undefined || group_id === (names.has(row.data.group_id) ? row.data.group_id : ''))
        && (category === undefined || category === row.data.category)
        && (!query || itemMatches(row, query, names.get(row.data.group_id)))
      ))
      const offset = (page - 1) * page_size
      return { items: found.slice(offset, offset + page_size).map(summary), total: found.length, page, page_size }
    },
    async get({ item_id, if_revision }) {
      return fieldView(await entry(await unlocked(), item_id, if_revision))
    },
    async secrets({ item_id, if_revision }) {
      return sensitive(await entry(await unlocked(), item_id, if_revision))
    },
    async totp({ item_id, if_revision, index }) {
      const row = await entry(await unlocked(), item_id, if_revision)
      const candidates = (row.data.secrets ?? []).filter(field => field.kind === '2fa_secret' && field.value)
      const value = candidates[index]?.value
      const parsed = typeof value === 'string' ? parseOtpauth(value) : null
      if (parsed?.type === 'totp') return totpNow(parsed.secret, parsed)
      if (looksLikeBase32Secret(value)) return totpNow(value)
      throw new Error('没有有效的 TOTP 密钥')
    },
    saveEntry,
    favorite: args => setState('manage_vault_entry', { ...args, action: 'favorite' }),
    used: args => setState('manage_vault_entry', { ...args, action: 'mark_used' }),
    trash: args => setState('set_vault_trash_state', args),
    purge: args => setState('manage_vault_entry', { ...args, action: 'purge' }),
    async directories() {
      const ctx = await unlocked()
      const { groups, categories } = await catalogs(ctx)
      return { groups, categories: buildCatalog(categories, await entries(ctx)) }
    },
    editCatalog,
    async listAttachments({ item_id }) {
      const ctx = await unlocked()
      const { items } = await call('manage_vault_attachments', { action: 'list', item_id })
      return { items: await Promise.all(items.map(async item => {
        const remote = await call('manage_vault_attachments', { action: 'get', attachment_id: item.id })
        const { filename, mime } = await openBox(ctx.key, remote.blob, '附件')
        return { ...item, filename, mime }
      })) }
    },
    async getAttachment({ attachment_id }) {
      const ctx = await unlocked()
      const { blob, ...file } = await call('manage_vault_attachments', { action: 'get', attachment_id })
      const data = await openBox(ctx.key, blob, '附件')
      verifyAttachment(data)
      return { ...file, filename: data.filename, mime: data.mime, data: data.data }
    },
    async addAttachment({ item_id, if_revision, ...file }) {
      const ctx = await unlocked()
      const row = await entry(ctx, item_id, if_revision)
      const size = verifyAttachment(file)
      const blob = await encryptBlob(ctx.key, file)
      return call('manage_vault_attachments', { action: 'add', ...guard(ctx, row), size, blob })
    },
    deleteAttachment: args => setState('manage_vault_attachments', { ...args, action: 'delete' }),
    async security({ check_breaches }) {
      const ctx = await unlocked()
      const rows = await entries(ctx)
      const { reused, duplicate, ...risks } = analyzeSecurity(rows)
      const data = Object.fromEntries(Object.entries(risks).map(([kind, items]) => [kind, items.map(summary)]))
      data.reused = reused.map(group => group.items.map(summary))
      data.duplicate = duplicate.map(group => group.map(summary))
      if (check_breaches) {
        data.breaches = []
        const passwords = new Map()
        for (const row of rows) {
          const password = row.data.password?.value
          if (!password) continue
          if (!passwords.has(password)) passwords.set(password, await pwnedCount(password))
          const count = passwords.get(password)
          data.breaches.push({ id: row.id, count })
        }
      }
      return data
    },
    exportBackup,
    restoreBackup,
  }
}

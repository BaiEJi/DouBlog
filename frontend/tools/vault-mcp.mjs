import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod/v4'
import { ITEM_TYPES, SECRET_KINDS } from '../src/vault/components/core.js'
import { connectVaultClient, createVaultOperations } from './vault-mcp-client.mjs'

const id = z.number().int().positive().max(2147483647)
const entryRef = z.strictObject({
  item_id: id.describe('账号 ID'),
  if_revision: z.string().min(16).max(64).optional().describe('读取时返回的 revision，指定后拒绝覆盖过期条目'),
})
const page = z.number().int().min(1).max(2147483647).default(1)
const pageSize = z.number().int().min(1).max(100).default(20)
const optionalText = z.string().optional()
const labeled = z.strictObject({ value: z.string(), label: optionalText })
const service = z.string().trim().min(1).max(300).describe('账号名称')
const passwordFields = {
  site_name: optionalText.describe('所属网站，例如谷歌、微软'),
  username: optionalText.describe('登录账号'),
  category: optionalText.describe('类别标识'),
  group_id: optionalText.describe('分组 ID，空字符串移到未分组'),
  password: optionalText.describe('要保存的新密码'),
  generate_length: z.int().min(8).max(128).optional().describe('自动生成的密码长度'),
  favorite: z.boolean().optional(),
}
const details = z.strictObject({
  type: z.enum(ITEM_TYPES).optional(),
  email: optionalText, phone: optionalText,
  account_id: optionalText, real_name: optionalText, app_name: optionalText,
  urls: z.array(labeled).optional(),
  purpose: optionalText, notes: optionalText,
  expiry_days: z.int().min(0).max(3650).nullable().optional(),
  identities: z.array(z.strictObject({
    type: z.enum(['email', 'phone']), value: z.string(), role: z.enum(['primary', 'recovery']),
  })).optional(),
  secrets: z.array(z.strictObject({ kind: z.enum(SECRET_KINDS.map(entry => entry.key)), value: z.string(), question: optionalText })).optional(),
  custom_fields: z.array(z.strictObject({ key: z.string(), value: z.string(), secret: z.boolean() })).optional(),
}).optional().describe('可选的附加账号资料')
const noArgs = z.strictObject({})
const backupFile = z.strictObject({
  action: z.enum(['export', 'restore']).describe('导出或恢复整库加密备份'),
  filename: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,110}\.json$/u)
    .describe('备份目录内的 JSON 文件名，例如 vault-2026-11-29.json'),
})

export function createLocalVaultMcp(operations) {
  const server = new McpServer({ name: 'doublog-vault-local', version: '1.0.0' }, {
    instructions: '本地密码库管理。find_password 的 view=secrets 可直接返回选中账号的明文密码、历史与 TOTP 密钥。',
  })
  let queue = Promise.resolve()
  function tool(name, title, description, schema, run, readOnlyHint = true) {
    server.registerTool(name, {
      title, description, inputSchema: schema, annotations: { readOnlyHint, openWorldHint: false },
    }, args => {
      const result = queue.then(async () => {
        try {
          const data = await run(args)
          return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] }
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error.code
            ? '本机文件操作失败 (' + error.code + ')' : error.message || '操作失败' }] }
        }
      })
      queue = result.then(() => undefined, () => undefined)
      return result
    })
  }

  function save({ item_id, if_revision, password, generate_length, favorite, reason, details, ...fields }) {
    return operations.saveEntry({
      item_id, if_revision, fields: { ...details, ...fields }, new_password: password,
      generate_length: !item_id && password === undefined ? generate_length ?? 20 : generate_length,
      favorite, reason,
    })
  }

  tool('create_category', '新建分类', '按名称新建一个密码分类，返回分类 ID。', z.strictObject({
    name: z.string().trim().min(1).max(12).describe('自定义分类名称'),
  }), ({ name }) => operations.editCatalog({ kind: 'category', action: 'create', name }), false)

  tool('create_password', '新建密码', '保存新账号。可填写密码或生成新密码，省略时自动生成 20 位密码。', z.strictObject({
    service, ...passwordFields, details,
  }), save, false)

  tool('find_password', '查找密码', '按关键词或 ID 查找账号。view=secrets 直接读取匹配账号的明文密码和密钥，view=totp 获取动态验证码。', z.strictObject({
    ...entryRef.partial({ item_id: true }).shape,
    query: optionalText.describe('按账号名称、网站、登录账号等查找'),
    group_id: optionalText, category: optionalText, favorite: z.boolean().optional(),
    trashed: z.boolean().default(false), page, page_size: pageSize,
    view: z.enum(['details', 'secrets', 'totp']).default('details').describe('详情、明文密码及密钥、动态验证码'),
    index: z.int().min(0).default(0).describe('view=totp 时选择第几个 2FA 密钥，从 0 开始'),
  }), async ({ view, item_id, if_revision, index, ...filters }) => {
    if (!item_id) {
      if (view === 'details') return operations.list(filters)
      if (!filters.query?.trim()) throw new Error('读取密码或动态验证码需要账号 ID 或搜索关键词')
      const matched = await operations.list({ ...filters, page: 1, page_size: 20 })
      if (matched.total !== 1) return { ...matched, message: '请从搜索结果选择一个账号 ID' }
      item_id = matched.items[0].id
      if_revision = matched.items[0].revision
    }
    const ref = { item_id, if_revision }
    if (view === 'secrets') return operations.secrets(ref)
    if (view === 'totp') return operations.totp({ ...ref, index })
    return operations.get(ref)
  })

  tool('update_password', '修改密码', '按账号 ID 修改密码或资料。只更新传入字段，换密时保留历史。', entryRef.extend({
    service: service.optional(), ...passwordFields, details, reason: optionalText.describe('改密原因'),
  }), save, false)

  tool('manage_vault_directories', '分组与分类', '查看目录、新建分组、改名或删除目录。', z.strictObject({
    action: z.enum(['list', 'create_group', 'rename', 'delete']),
    kind: z.enum(['group', 'category']).optional().describe('改名或删除时选择目录类型'),
    id: optionalText.describe('改名或删除时提供目录 ID'), name: optionalText.describe('新建分组或改名时填写'),
  }), ({ action, kind, id, name }) => {
    if (action === 'list') return operations.directories()
    if (action === 'create_group') return operations.editCatalog({ kind: 'group', action: 'create', name })
    if (!kind || !id) throw new Error('改名或删除需要目录类型和 ID')
    return operations.editCatalog({ action, kind, id, name })
  }, false)

  tool('manage_vault_entry', '收藏与回收站', '设置收藏、记录使用、移入回收站、恢复或永久删除。', entryRef.extend({
    action: z.enum(['favorite', 'mark_used', 'trash', 'restore', 'purge']),
    favorite: z.boolean().optional().describe('favorite 操作时填写是否收藏'),
  }), ({ action, favorite, ...ref }) => {
    if (action === 'favorite') {
      if (favorite === undefined) throw new Error('请指定 favorite')
      return operations.favorite({ ...ref, favorite })
    }
    if (action === 'mark_used') return operations.used(ref)
    if (action === 'purge') return operations.purge(ref)
    return operations.trash({ ...ref, trashed: action === 'trash' })
  }, false)

  tool('manage_vault_attachments', '安全附件', '列出、下载、添加或删除账号的加密附件。', entryRef.partial({ item_id: true }).extend({
    action: z.enum(['list', 'get', 'add', 'delete']),
    attachment_id: id.optional().describe('下载或删除时的附件 ID'),
    filename: z.string().trim().min(1).max(300).optional(),
    mime: z.string().max(200).optional(),
    data: optionalText.describe('添加附件时的 Base64 内容，原始文件最多 5 MiB'),
  }), ({ action, item_id, if_revision, attachment_id, filename, mime, data }) => {
    if (action === 'get' || action === 'delete') {
      if (!attachment_id) throw new Error('请提供附件 ID')
      if (action === 'get') return operations.getAttachment({ attachment_id })
    }
    if (!item_id) throw new Error('请提供账号 ID')
    if (action === 'list') return operations.listAttachments({ item_id })
    if (action === 'delete') return operations.deleteAttachment({ item_id, if_revision, attachment_id })
    if (!filename || data === undefined) throw new Error('请提供文件名和 Base64 内容')
    return operations.addAttachment({ item_id, if_revision, filename, mime: mime ?? 'application/octet-stream', data })
  }, false)

  tool('manage_vault_backup', '备份与恢复', '在本机导出加密备份，或验证后恢复整个密码库。', backupFile,
    ({ action, filename }) => action === 'export' ? operations.exportBackup({ filename }) : operations.restoreBackup({ filename }), false)

  tool('inspect_vault', '密码库状态与安全检查', '查看状态、审计记录或执行本地安全检查。', z.strictObject({
    action: z.enum(['status', 'audit', 'security']).default('status'),
    page, page_size: pageSize,
    check_breaches: z.boolean().default(false).describe('安全检查是否向泄露查询服务发送密码哈希前缀'),
  }), ({ action, page, page_size, check_breaches }) => {
    if (action === 'security') return operations.security({ check_breaches })
    if (action === 'audit') return operations.audit({ page, page_size })
    return operations.status()
  })
  tool('lock_vault', '锁定本地密码库', '立即清除本地 MCP 进程的会话密钥，重新连接可再次解锁。', noArgs, operations.lock, false)
  return server
}

export async function startLocalVaultMcp(env = process.env) {
  const target = env.DOUBLOG_VAULT_MCP_URL
  const bearer = env.DOUBLOG_VAULT_MCP_TOKEN
  const masterPassword = env.DOUBLOG_VAULT_MASTER_PASSWORD
  const backupDirectory = env.DOUBLOG_VAULT_BACKUP_DIR
  for (const name of ['DOUBLOG_VAULT_MCP_TOKEN', 'DOUBLOG_VAULT_MASTER_PASSWORD']) delete env[name]
  if (!target || !bearer) throw new Error('请在本机设置 DOUBLOG_VAULT_MCP_URL 和 DOUBLOG_VAULT_MCP_TOKEN')
  const client = await connectVaultClient({ target, bearer })
  const operations = createVaultOperations({ client, masterPassword, backupDirectory })
  const server = createLocalVaultMcp(operations)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  return { server, client, operations }
}

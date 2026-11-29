function fields(source, keys) {
  return Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]))
}

function cipherBox(raw) { return fields(raw, ['n', 'ct']) }

// Drop browser-only metadata and unknown file properties at the network boundary.
export function restorePayload(backup, expectedKey) {
  const account = fields(backup.account, ['kdf_algo', 'kdf_salt'])
  const params = typeof backup.account.kdf_params === 'string' ? JSON.parse(backup.account.kdf_params) : backup.account.kdf_params
  account.kdf_params = fields(params, ['t', 'm', 'p'])
  account.wrapped_vault_key = cipherBox(backup.account.wrapped_vault_key)
  if (backup.account.group_catalog != null) account.group_catalog = cipherBox(backup.account.group_catalog)
  const categoryCatalog = backup.account.category_catalog ?? backup.category_catalog
  if (categoryCatalog != null) account.category_catalog = cipherBox(categoryCatalog)
  if (backup.account.intake_key != null) {
    const { public_key, wrapped_private_key } = backup.account.intake_key
    account.intake_key = { public_key, wrapped_private_key: cipherBox(wrapped_private_key) }
  }
  return {
    format: backup.format, version: backup.version ?? 1, account, expected_key: expectedKey,
    items: backup.items.map(item => ({ ...fields(item, ['id', 'favorite', 'last_used_at', 'password_updated_at', 'deleted_at', 'created_at', 'updated_at']), blob: cipherBox(item.blob) })),
    attachments: (backup.attachments || []).map(file => ({ ...fields(file, ['item_id', 'size', 'created_at']), blob: cipherBox(file.blob) })),
  }
}

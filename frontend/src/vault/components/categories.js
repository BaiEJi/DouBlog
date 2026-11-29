import { CATEGORIES, CATEGORY_LABELS } from './core.js'

export function validateCategories(entries) {
  if (!Array.isArray(entries)) throw new Error('类别目录格式错误')
  const keys = new Set(CATEGORIES)
  const labels = new Set(Object.values(CATEGORY_LABELS))
  return entries.map(entry => {
    const key = entry?.key
    const label = typeof entry?.label === 'string' ? entry.label.trim().normalize('NFC') : ''
    if (typeof key !== 'string' || !key || key.length > 100 || keys.has(key)) throw new Error('类别标识无效或重复')
    if (!label || label.length > 12) throw new Error('类别名称需为 1 到 12 个字符')
    if (labels.has(label)) throw new Error('已存在同名类别')
    keys.add(key)
    labels.add(label)
    return { key, label }
  })
}

export function buildCatalog(custom, items) {
  const list = CATEGORIES.map(key => ({ key, label: CATEGORY_LABELS[key] || key, builtin: true }))
  const known = new Set(list.map(category => category.key))
  for (const category of custom || []) {
    if (!known.has(category.key)) {
      known.add(category.key)
      list.push({ ...category, builtin: false })
    }
  }
  for (const item of items || []) {
    const key = item.data?.category
    if (key && !known.has(key)) {
      known.add(key)
      list.push({ key, label: key, builtin: false, orphan: true })
    }
  }
  return list
}

export function changeCategories(entries, items, { action, key, label }) {
  if (CATEGORIES.includes(key)) throw new Error('内置类别不可修改')
  if (action === 'delete') {
    if (items.some(item => item.data?.category === key)) throw new Error('该类别还有账号，请先调整账号的类别')
    return entries.filter(entry => entry.key !== key)
  }
  const current = entries.some(entry => entry.key === key)
  if (action === 'create' && current) throw new Error('类别标识重复')
  if (!['create', 'rename'].includes(action)) throw new Error('未知类别操作')
  const candidate = current ? entries.map(entry => entry.key === key ? { key, label } : entry) : [...entries, { key, label }]
  return validateCategories(candidate)
}

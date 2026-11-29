import { useCallback, useMemo, useState } from 'react'
import { getDataIdentity } from '../../shared/dataEpoch'
import { createUuid } from '../../shared/uuid.js'
import { buildCatalog, changeCategories, validateCategories } from './categories.js'

export function loadCustomCategories() {
  try {
    const raw = JSON.parse(localStorage.getItem('vault_custom_categories:' + getDataIdentity()) || '[]')
    return validateCategories(raw)
  } catch { return [] }
}

export function useCategoryCatalog(items, save) {
  const [custom, setCustom] = useState([])
  const replaceCustom = useCallback(list => setCustom(list ?? []), [])
  const catalog = useMemo(() => buildCatalog(custom, items), [custom, items])

  const change = async update => {
    try {
      const next = changeCategories(custom, items, update)
      await save(next, update)
      setCustom(next)
      return { ok: true }
    } catch (error) {
      return { ok: false, err: error.message }
    }
  }

  const labelOf = useCallback(key => catalog.find(category => category.key === key)?.label ?? key, [catalog])

  return {
    catalog, replaceCustom, labelOf,
    addCategory: label => change({ action: 'create', key: 'c_' + createUuid(), label }),
    renameCategory: (key, label) => change({ action: 'rename', key, label }),
    deleteCategory: key => change({ action: 'delete', key }),
  }
}

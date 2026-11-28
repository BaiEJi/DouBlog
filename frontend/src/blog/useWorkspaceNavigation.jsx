import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useModuleNavigation } from '@/shared/module-navigation'
import { MODULES } from '@/shared/modules'
import CreateWorkspaceDialog from './CreateWorkspaceDialog'
import { Icon } from '@/shared/ui/icons'
import { fetchWorkspaces } from './api'

const workspaceKey = ['blog', 'workspaces']
const folderIcon = (
  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.75 6.5v8a1.5 1.5 0 0 0 1.5 1.5h11.5a1.5 1.5 0 0 0 1.5-1.5V8a1.5 1.5 0 0 0-1.5-1.5H10L8.1 4.6H4.25a1.5 1.5 0 0 0-1.5 1.5Z" />
  </svg>
)

export function workspaceUrl(path, workspaceId, parentId) {
  const params = new URLSearchParams()
  if (workspaceId) params.set('ws', workspaceId)
  if (parentId) params.set('parent_id', parentId)
  const query = params.toString()
  return query ? `${path}?${query}` : path
}

export function useWorkspaceNavigation(workspaceId, { useDefault = false } = {}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [dialogOpen, setDialogOpen] = useState(false)
  const dialogTrigger = useRef(null)
  const { data: workspaces = [], isPending, isError, refetch } = useQuery({
    queryKey: workspaceKey,
    queryFn: async ({ signal }) => {
      const result = await fetchWorkspaces({ signal })
      if (!result.success) throw new Error(result.message || '加载知识库失败')
      return result.data
    },
  })
  const workspace = workspaces.find(item => String(item.id) === String(workspaceId))
    || (useDefault ? workspaces[0] : undefined)
  const selectedId = workspace?.id
  const homeUrl = workspaceUrl('/blog', selectedId)
  const createUrl = workspaceUrl('/create', selectedId)
  const refreshWorkspaces = useCallback(() => queryClient.invalidateQueries({ queryKey: workspaceKey }), [queryClient])

  function showDialog() {
    dialogTrigger.current = document.activeElement
    setDialogOpen(true)
  }

  function closeDialog() {
    setDialogOpen(false)
    dialogTrigger.current?.focus()
  }

  function handleCreated(created) {
    queryClient.setQueryData(workspaceKey, (current = []) =>
      current.some(item => item.id === created.id) ? current : [...current, created])
    void refreshWorkspaces()
    closeDialog()
    navigate(workspaceUrl('/blog', created.id))
  }

  const [section, ...otherSections] = MODULES.blog.items
  useModuleNavigation({
    activeSectionKey: section.key,
    items: [{
      ...section,
      to: homeUrl,
      icon: folderIcon,
      active: !selectedId,
      children: [
        { key: 'new-workspace', label: '新建知识库', icon: Icon.plus, onClick: showDialog },
        { key: 'create', label: '新建文章', icon: Icon.edit, to: createUrl },
        ...workspaces.map(item => ({
          key: `workspace-${item.id}`,
          label: item.name,
          title: item.name,
          icon: folderIcon,
          badge: item.post_count,
          to: workspaceUrl('/blog', item.id),
          active: item.id === selectedId,
        })),
        ...(isError ? [{ key: 'retry-workspaces', label: '重试加载知识库', icon: Icon.refresh, onClick: () => refetch() }] : []),
      ],
    }, ...otherSections],
    sidebar: dialogOpen ? createPortal(
      <CreateWorkspaceDialog onClose={closeDialog} onCreated={handleCreated} />,
      document.body,
    ) : null,
  })

  return { workspaces, workspace, isPending, homeUrl, createUrl, refreshWorkspaces }
}

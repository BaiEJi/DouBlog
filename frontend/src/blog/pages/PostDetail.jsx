import { createUuid } from '../../shared/uuid.js'
import { lazy, Suspense, useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useParams, Link, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { inputCls } from '@/shared/ui/kit'
import { API_BASE, apiFetch, prefetchPost, takeCachedPost, setCachedPost, invalidatePost, invalidateWorkspaceTree, workspaceTreeOptions } from '@/blog/api'
import { getDataEpoch } from '@/shared/dataEpoch'
import { useWorkspaceNavigation, workspaceUrl } from '../useWorkspaceNavigation'
// lightbox 自定义实现，替代 medium-zoom
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

const Icons = {
  search: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>,
  sun: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>,
  moon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>,
  eye: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>,
  clock: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>,
  chevron: <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>,
  chevronRight: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m9 18 6-6-6-6"/></svg>,
  expand: <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m6.5 7.5 3.5-3.5 3.5 3.5m-7 5 3.5 3.5 3.5-3.5"/></svg>,
  collapse: <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m6.5 4.5 3.5 3.5 3.5-3.5m-7 11 3.5-3.5 3.5 3.5"/></svg>,
  doc: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>,
  folder: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>,
  pencil: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>,
  download: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>,
}

// ─── 拖拽手柄 ──────────────────────────────────────────
function ResizeHandle({ onDragStart, onDrag }) {
  const dragging = useRef(false)
  const startPos = useRef(0)

  const onMouseDown = useCallback((e) => {
    e.preventDefault()
    dragging.current = true
    startPos.current = e.clientX
    onDragStart()
    const onMouseMove = (e) => {
      if (!dragging.current) return
      onDrag(e.clientX - startPos.current)
    }
    const onMouseUp = () => {
      dragging.current = false
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
    }
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [onDragStart, onDrag])

  return (
    <div
      onMouseDown={onMouseDown}
      className="w-[3px] shrink-0 cursor-col-resize group h-[calc(100vh-48px)] sticky top-8"
    >
      <div className="w-full h-full transition-colors bg-transparent group-hover:bg-black/10 dark:group-hover:bg-white/15" />
    </div>
  )
}

// ─── 目录树（带记忆） ────────────────────────────────────

function findNodeParentId(nodes, targetId) {
  for (const node of nodes) {
    if (node.children) {
      if (node.children.some(c => c.id === targetId)) return node.id
      const found = findNodeParentId(node.children, targetId)
      if (found !== null) return found
    }
  }
  return null
}

function ConfirmDialog({ title, message, onConfirm, onCancel }) {
  useEffect(() => {
    const handler = (e) => { if (e.key === 'Escape') onCancel() }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onCancel])

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center">
      <div className="absolute inset-0 bg-black/40 dark:bg-black/50" onClick={onCancel} />
      <div className="relative bg-white dark:bg-[#111] border border-black/10 dark:border-white/10 rounded-xl shadow-xl w-[360px] p-5">
        <h3 className="text-[15px] font-semibold text-[#111] dark:text-[#eee] mb-2">{title}</h3>
        <p className="text-[13px] text-[#666] dark:text-[#888] leading-relaxed mb-5">{message}</p>
        <div className="flex items-center justify-end gap-2">
          <button onClick={onCancel} className="px-4 py-1.5 text-[13px] rounded-lg hover:bg-black/[0.03] dark:hover:bg-white/[0.05] text-[#666] dark:text-[#888] transition-colors">
            取消
          </button>
          <button onClick={onConfirm} className="px-4 py-1.5 text-[13px] rounded-lg bg-red-500 text-white hover:bg-red-600 transition-colors">
            删除
          </button>
        </div>
      </div>
    </div>
  )
}

function ContextMenu({ x, y, items, onClose }) {
  const ref = useRef(null)

  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose() }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [onClose])

  // Adjust position to stay within viewport
  const style = { left: x, top: y }
  if (typeof window !== 'undefined') {
    if (x + 180 > window.innerWidth) style.left = x - 180
    if (y + 120 > window.innerHeight) style.top = y - 120
  }

  return (
    <div ref={ref} className="db-menu-surface fixed z-[100] py-1 min-w-[160px]" style={style}>
      {items.map((item, i) =>
        item.separator
          ? <div key={i} className="h-px bg-black/5 dark:bg-white/5 my-1" />
          : <button key={i} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); item.onClick(); onClose(); }}
              className={`w-full px-3 py-1.5 text-left text-[13px] font-mono transition-colors ${item.danger ? 'text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20' : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.05]'}`}>
              {item.label}
            </button>
      )}
    </div>
  )
}

function TreeNode({ node, activeId, expandedMap, onToggle, onContextMenu, filtering }) {
  const isActive = node.id === activeId
  const hasChildren = Boolean(node.children?.length)
  const expanded = hasChildren && (filtering || (expandedMap[node.id] ?? isAncestor(node, activeId)))

  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: node.id,
    disabled: filtering,
  })

  return (
    <div
      className="min-w-0"
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        position: isDragging ? 'relative' : undefined,
        zIndex: isDragging ? 1 : undefined,
        opacity: isDragging ? 0.65 : undefined,
      }}
    >
      <div ref={setNodeRef} {...listeners} onContextMenu={event => onContextMenu(event, node)}
        className={`relative flex min-h-8 min-w-0 items-center gap-1 rounded-lg pl-1 pr-2 text-sm transition-colors ${
          isActive
            ? 'bg-amber-500/12 font-semibold text-amber-900 dark:bg-amber-400/14 dark:text-amber-200'
            : 'text-stone-700 hover:bg-stone-100 dark:text-stone-200 dark:hover:bg-white/[0.06]'
        }`}>
        {isActive && <span aria-hidden="true" className="absolute left-0 h-4 w-0.5 rounded-full bg-amber-600 dark:bg-amber-400" />}
        {hasChildren && !filtering ? (
          <button type="button" aria-expanded={expanded} aria-label={`${expanded ? '折叠' : '展开'}${node.title}`}
            className="grid h-6 w-5 shrink-0 place-items-center rounded-md text-stone-500 hover:bg-black/[0.06] dark:text-stone-400 dark:hover:bg-white/10"
            onClick={() => onToggle(node.id, !expanded)}>
            <span className={`transition-transform ${expanded ? '' : '-rotate-90'}`} aria-hidden="true">{Icons.chevron}</span>
          </button>
        ) : (
          <span className="grid h-6 w-5 shrink-0 place-items-center text-stone-500 dark:text-stone-400" aria-hidden="true">
            {hasChildren ? Icons.chevron : null}
          </span>
        )}
        <Link to={`/post/${node.id}`} state={{ workspaceId: node.workspace_id }} title={node.title} aria-current={isActive ? 'page' : undefined} draggable={false}
          onPointerEnter={() => prefetchPost(node.id)} onFocus={() => prefetchPost(node.id)}
          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-md py-1 leading-5">
          <span className={isActive ? 'shrink-0' : 'shrink-0 text-stone-500 dark:text-stone-400'} aria-hidden="true">
            {hasChildren ? Icons.folder : Icons.doc}
          </span>
          <span className="line-clamp-2 wrap-anywhere">{node.title}</span>
        </Link>
      </div>
      {hasChildren && expanded && (
        <SortableContext items={node.children.map(c => c.id)} strategy={verticalListSortingStrategy}>
          <div className="ml-2.5 space-y-0.5 border-l border-stone-200 pl-1 pt-0.5 dark:border-white/10">
            {node.children.map(child => (
              <TreeNode key={child.id} node={child} {...{ activeId, expandedMap, onToggle, onContextMenu, filtering }} />
            ))}
          </div>
        </SortableContext>
      )}
    </div>
  )
}

// 判断是否是某个节点的祖先
function isAncestor(node, targetId) {
  if (node.id === targetId) return true
  if (!node.children) return false
  return node.children.some(child => isAncestor(child, targetId))
}

function filterTree(nodes, query) {
  return nodes.flatMap(node => {
    const children = filterTree(node.children || [], query)
    return children.length || node.title.toLowerCase().includes(query) ? [{ ...node, children }] : []
  })
}

function collectParentIds(nodes) {
  return nodes.flatMap(node => node.children?.length ? [node.id, ...collectParentIds(node.children)] : [])
}

// ─── 拖拽排序树 ──────────────────────────────────────────
function findSiblings(nodes, targetId) {
  for (const node of nodes) {
    if (node.id === targetId) return nodes
    if (node.children?.length) {
      const found = findSiblings(node.children, targetId)
      if (found) return found
    }
  }
  return null
}

function findParentId(nodes, siblings) {
  for (const n of nodes) {
    if (n.children === siblings) return n.id
    if (n.children?.length) {
      const r = findParentId(n.children, siblings)
      if (r !== null) return r
    }
  }
  return null
}

function SortableTree({ nodes, activeId, expandedMap, onToggle, onReorder, onContextMenu, filtering }) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  )
  const topIds = useMemo(() => nodes.map(n => n.id), [nodes])

  const detectSibling = args => {
    const containerId = args.active.data.current?.sortable?.containerId
    const droppableContainers = args.droppableContainers.filter(
      item => item.data.current?.sortable?.containerId === containerId,
    )
    return closestCenter({ ...args, droppableContainers })
  }

  const handleDragEnd = (event) => {
    const { active, over } = event
    if (!over || active.id === over.id) return

    const siblings = findSiblings(nodes, active.id)
    if (!siblings) return

    const oldIndex = siblings.findIndex(n => n.id === active.id)
    const newIndex = siblings.findIndex(n => n.id === over.id)
    if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) return

    const newOrder = arrayMove(siblings, oldIndex, newIndex).map(n => n.id)
    const parentId = nodes === siblings ? 0 : (findParentId(nodes, siblings) || 0)
    onReorder(parentId, newOrder)
  }

  return (
    <DndContext sensors={sensors} collisionDetection={detectSibling} onDragEnd={handleDragEnd}>
      <SortableContext items={topIds} strategy={verticalListSortingStrategy}>
        {nodes.map(node => (
          <TreeNode
            key={node.id}
            node={node}
            activeId={activeId}
            expandedMap={expandedMap}
            onToggle={onToggle}
            onContextMenu={onContextMenu}
            filtering={filtering}
          />
        ))}
      </SortableContext>
    </DndContext>
  )
}

// ─── 右侧 TOC ──────────────────────────────────────────
const tocLevelStyles = [
  { fontSize: 15, fontWeight: 600, color: '#111', darkColor: '#eee',  indent: 0 },
  { fontSize: 14, fontWeight: 500, color: '#333', darkColor: '#ccc',  indent: 15 },
  { fontSize: 14, fontWeight: 400, color: '#555', darkColor: '#aaa',  indent: 30 },
  { fontSize: 14, fontWeight: 400, color: '#666', darkColor: '#999',  indent: 42 },
  { fontSize: 14, fontWeight: 400, color: '#777', darkColor: '#888',  indent: 54 },
  { fontSize: 14, fontWeight: 400, color: '#888', darkColor: '#777',  indent: 66 },
]

function TableOfContents({ headings, activeId, dark }) {
  if (!headings.length) return null

  const guideColor = dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'

  return (
    <div className="sticky top-8">
      <h4 className="text-[11px] font-semibold text-[#999] dark:text-[#555] uppercase tracking-widest mb-4 font-mono">
        目录
      </h4>
      <nav>
        {headings.map((h, i) => {
          const isActive = activeId === h.id
          const s = tocLevelStyles[Math.min(h.level - 1, tocLevelStyles.length - 1)]
          return (
            <a
              key={i}
              href={`#${h.id}`}
              onClick={(e) => {
                e.preventDefault()
                const target = document.getElementById(h.id)
                if (!target) return
                const article = target.closest('article')
                if (article) {
                  const offset = target.offsetTop - article.offsetTop
                  article.scrollTo({ top: offset, behavior: 'smooth' })
                }
              }}
              className="relative block py-[3px] transition-colors duration-150 border-l-2 font-mono truncate"
              style={{
                paddingLeft: `${8 + s.indent}px`,
                fontSize: `${s.fontSize}px`,
                fontWeight: isActive ? 600 : s.fontWeight,
                color: isActive ? (dark ? '#eee' : '#111') : (dark ? s.darkColor : s.color),
                borderLeftColor: isActive ? (dark ? '#eee' : '#111') : 'transparent',
              }}
            >
              {h.level > 1 && tocLevelStyles.slice(0, h.level - 1).map((ls, j) => (
                <span
                  key={j}
                  className="absolute top-0 bottom-0 w-px pointer-events-none"
                  style={{ left: `${8 + ls.indent}px`, background: guideColor }}
                />
              ))}
              {h.text}
            </a>
          )
        })}
      </nav>
    </div>
  )
}

const EMPTY_TREE = []
const loadPostMarkdown = () => import('./PostMarkdown')
const PostMarkdown = lazy(loadPostMarkdown)

export default function PostDetail({ dark, setDark }) {
  const { id } = useParams()
  const { state } = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [loaded, setLoaded] = useState(null)
  const post = loaded?.id === id ? loaded.post : takeCachedPost(id)
  const loading = loaded?.id !== id && !post
  const directoryWorkspaceId = post?.workspace_id ?? state?.workspaceId
  const directory = useQuery({
    ...workspaceTreeOptions(directoryWorkspaceId),
    enabled: directoryWorkspaceId != null,
  })
  // 路由携带的库仅用于预取。正文未返回时，目录必须包含当前文章才能显示。
  const verified = post || directory.data?.nodes.some(node => isAncestor(node, Number(id)))
  const workspaceId = verified ? directoryWorkspaceId : undefined
  const tree = verified ? directory.data?.nodes ?? EMPTY_TREE : EMPTY_TREE
  const { refreshWorkspaces } = useWorkspaceNavigation(workspaceId)
  const homeUrl = workspaceUrl('/blog', workspaceId)
  const [contextMenu, setContextMenu] = useState(null)
  const [confirmDialog, setConfirmDialog] = useState(null)
  const [treeSearch, setTreeSearch] = useState('')
  const treeQuery = treeSearch.trim().toLowerCase()
  const visibleTree = useMemo(() => treeQuery ? filterTree(tree, treeQuery) : tree, [tree, treeQuery])
  const parentIds = useMemo(() => collectParentIds(tree), [tree])
  const [treeError, setTreeError] = useState('')
  const reorderBusy = useRef(false)
  const [activeTocId, setActiveTocId] = useState('')
  const [toc, setToc] = useState(null)
  const updateHeadings = useCallback(headings => setToc({ id, headings }), [id])
  const [expandedMap, setExpandedMap] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('doublog_tree_expanded') || '{}')
    } catch { return {} }
  })
  const [leftWidth, setLeftWidth] = useState(() => {
    try { return parseInt(localStorage.getItem('doublog_left_width')) || 256 } catch { return 256 }
  })
  const [rightWidth, setRightWidth] = useState(() => {
    try { return parseInt(localStorage.getItem('doublog_right_width')) || 208 } catch { return 208 }
  })
  const leftStartRef = useRef(leftWidth)
  const rightStartRef = useRef(rightWidth)
  const articleRef = useRef(null)

  const onLeftDragStart = useCallback(() => { leftStartRef.current = leftWidth }, [leftWidth])
  const onLeftDrag = useCallback((delta) => {
    setLeftWidth(Math.max(180, Math.min(400, leftStartRef.current + delta)))
  }, [])
  const onRightDragStart = useCallback(() => { rightStartRef.current = rightWidth }, [rightWidth])
  const onRightDrag = useCallback((delta) => {
    setRightWidth(Math.max(140, Math.min(350, rightStartRef.current - delta)))
  }, [])

  useEffect(() => { localStorage.setItem('doublog_left_width', leftWidth) }, [leftWidth])
  useEffect(() => { localStorage.setItem('doublog_right_width', rightWidth) }, [rightWidth])

  const setAllExpanded = expanded => {
    const flags = Object.fromEntries(parentIds.map(id => [id, expanded]))
    setExpandedMap(prev => ({ ...prev, ...flags }))
  }

  const toggleExpand = (nodeId, expanded) => {
    setExpandedMap(prev => ({ ...prev, [nodeId]: expanded }))
  }
  useEffect(() => { localStorage.setItem('doublog_tree_expanded', JSON.stringify(expandedMap)) }, [expandedMap])

  // 右键菜单
  const handleContextMenu = useCallback((e, node) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, node })
  }, [])

  const doDeletePost = useCallback((node) => {
    apiFetch(`/api/posts/id/${node.id}?recursive=1`, { method: 'DELETE' })
      .then(response => response.json())
      .then(d => {
        if (!d.success) {
          setTreeError(d.message || '删除文章失败')
          return
        }
        setTreeError('')
        invalidatePost(node.id)
        void refreshWorkspaces()
        void invalidateWorkspaceTree(workspaceId)
        if (node.id === parseInt(id)) navigate(homeUrl)
      })
      .catch(error => setTreeError(error.message || '删除文章失败'))
  }, [homeUrl, id, navigate, refreshWorkspaces, workspaceId])

  const handleDeletePost = useCallback((node) => {
    setConfirmDialog({
      title: '删除文章',
      message: `确定删除「${node.title}」？将同时删除所有子文章。`,
      onConfirm: () => { setConfirmDialog(null); doDeletePost(node) },
      onCancel: () => setConfirmDialog(null),
    })
  }, [doDeletePost])

  // 拖拽排序回调
  const handleReorder = useCallback(async (parentId, newOrder) => {
    if (reorderBusy.current || workspaceId == null) return
    const epoch = getDataEpoch()
    const { queryKey } = workspaceTreeOptions(workspaceId)
    let snapshot
    const reorderInTree = (nodes, targetParentId) => {
      if (targetParentId === 0) {
        return newOrder.map(id => nodes.find(n => n.id === id)).filter(Boolean)
      }
      return nodes.map(node => {
        if (node.id === targetParentId) {
          const reordered = newOrder.map(id => node.children?.find(c => c.id === id)).filter(Boolean)
          return { ...node, children: reordered }
        }
        if (node.children?.length) {
          return { ...node, children: reorderInTree(node.children, targetParentId) }
        }
        return node
      })
    }
    reorderBusy.current = true
    try {
      await queryClient.cancelQueries({ queryKey })
      if (epoch !== getDataEpoch()) return
      snapshot = queryClient.getQueryData(queryKey)
      if (!snapshot) return
      let expected = snapshot.revision
      if (parentId !== 0) {
        const pending = [...snapshot.nodes]
        while (pending.length) {
          const node = pending.pop()
          if (node.id === parentId) { expected = node.revision; break }
          pending.push(...(node.children || []))
        }
      }
      const ordered = reorderInTree(snapshot.nodes, parentId)
      queryClient.setQueryData(queryKey, { ...snapshot, nodes: ordered })
      const response = await apiFetch('/api/posts/reorder', {
        method: 'PUT', body: JSON.stringify({ parent_id: parentId, workspace_id: workspaceId,
          children_order: newOrder, revision: expected, mutation_id: createUuid() }),
      })
      const result = await response.json()
      if (!response.ok || !result.success) throw new Error(result.message || '排序保存失败')
      const patchRevision = nodes => nodes.map(node => ({
        ...node,
        ...(node.id === parentId ? { revision: result.data.revision } : {}),
        children: patchRevision(node.children || []),
      }))
      await queryClient.cancelQueries({ queryKey })
      if (epoch !== getDataEpoch()) return
      queryClient.setQueryData(queryKey, parentId === 0
        ? { nodes: ordered, revision: result.data.revision }
        : { nodes: patchRevision(ordered), revision: snapshot.revision })
      setTreeError('')
    } catch (error) {
      if (epoch !== getDataEpoch()) return
      if (snapshot) queryClient.setQueryData(queryKey, snapshot)
      setTreeError(error.message || '排序保存失败，正在恢复服务器顺序')
      void invalidateWorkspaceTree(workspaceId)
    } finally { reorderBusy.current = false }
  }, [queryClient, workspaceId])

  useEffect(() => {
    if (directoryWorkspaceId != null && !reorderBusy.current) {
      void queryClient.prefetchQuery(workspaceTreeOptions(directoryWorkspaceId))
    }
  }, [id, directoryWorkspaceId, queryClient])

  useEffect(() => {
    const controller = new AbortController()

    setActiveTocId('')
    setTreeError('')
    apiFetch(`/api/posts/id/${id}`, { signal: controller.signal })
      .then(response => response.json())
      .then(postRes => {
        if (controller.signal.aborted) return
        const data = postRes?.success ? postRes.data : null
        if (data) setCachedPost(id, data)
        setLoaded({ id, post: data })
      })
      .catch(err => {
        if (controller.signal.aborted || err.name === 'AbortError') return
        console.error(err)
        setLoaded({ id, post: takeCachedPost(id) })
      })

    return () => controller.abort()
  }, [id])

  useEffect(() => {
    void loadPostMarkdown().catch(() => {})
  }, [])

  // 切换文章：内容区滚动位置归零（滚动容器被复用，不会自动重置）
  useEffect(() => { articleRef.current?.scrollTo({ top: 0 }) }, [id])

  // 反向链接：谁用 [[双链]] 指向了这篇文章
  const [backlinks, setBacklinks] = useState(null)
  useEffect(() => {
    let stale = false
    setBacklinks(null)
    apiFetch(`/api/posts/id/${id}/backlinks`)
      .then(response => response.json())
      .then(d => { if (!stale && d?.success) setBacklinks(d.data.items) })
      .catch(() => {})
    return () => { stale = true }
  }, [id])

  // Lightbox: 点击图片放大查看
  const [lightbox, setLightbox] = useState(null) // { src, alt }
  const lightboxZoom = useRef(1)
  const lightboxRef = useRef(null)
  lightboxRef.current = setLightbox

  // 事件委托：统一处理图片点击(lightbox)与双链点击(SPA 导航)，不受 React 重渲染影响
  const navigateRef = useRef(navigate)
  navigateRef.current = href => navigate(href, { state: { workspaceId } })
  useEffect(() => {
    const handler = (e) => {
      const img = e.target.closest('.prose-content img')
      if (img) {
        e.preventDefault()
        lightboxRef.current({ src: img.src, alt: img.alt || '' })
        return
      }
      const wiki = e.target.closest('a.wiki-link[href]')
      if (wiki) {
        e.preventDefault()
        navigateRef.current(wiki.getAttribute('href'))
      }
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [])

  const lightboxZoomIn = () => {
    lightboxZoom.current = Math.min(lightboxZoom.current + 0.25, 5)
    const el = document.getElementById('lightbox-img')
    if (el) el.style.transform = `scale(${lightboxZoom.current})`
  }

  const lightboxZoomOut = () => {
    lightboxZoom.current = Math.max(lightboxZoom.current - 0.25, 0.5)
    const el = document.getElementById('lightbox-img')
    if (el) el.style.transform = `scale(${lightboxZoom.current})`
  }

  const lightboxClose = () => {
    setLightbox(null)
    lightboxZoom.current = 1
  }

  useEffect(() => {
    if (!lightbox) return
    const handler = (e) => {
      if (e.key === 'Escape') lightboxClose()
      if (e.key === '+' || e.key === '=') lightboxZoomIn()
      if (e.key === '-') lightboxZoomOut()
    }
    const wheelHandler = (e) => {
      e.preventDefault()
      if (e.deltaY < 0) lightboxZoomIn()
      else lightboxZoomOut()
    }
    document.addEventListener('keydown', handler)
    const overlay = document.getElementById('lightbox-overlay')
    if (overlay) overlay.addEventListener('wheel', wheelHandler, { passive: false })
    return () => {
      document.removeEventListener('keydown', handler)
      if (overlay) overlay.removeEventListener('wheel', wheelHandler)
    }
  }, [lightbox])

  // 导出当前文章为 .md 文件（纯前端：正文已在手，frontmatter + 图片 URL 绝对化）
  const handleExportMd = () => {
    if (!post) return
    const q = (v) => String(v ?? '').replace(/"/g, "'").replace(/\n/g, ' ')
    const fm = ['---',
      `title: "${q(post.title)}"`,
      `name: ${post.name}`,
      post.created_at ? `created_at: ${post.created_at}` : null,
      post.updated_at ? `updated_at: ${post.updated_at}` : null,
      post.summary ? `summary: "${q(post.summary).slice(0, 200)}"` : null,
      '---', ''].filter(v => v !== null).join('\n')
    // /api/images/x.png → 带主机名的完整 URL（导出文件在任意位置图片仍可访问）
    const body = (post.content || '').replace(
      /(?<![\w/])(\/api\/images\/[A-Za-z0-9._-]+)/g,
      (m, path) => API_BASE + path
    )
    const blob = new Blob([fm + body], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = ((post.name || post.title || 'document').replace(/[\/:*?"<>|\s]+/g, '_').slice(0, 80)) + '.md'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  const date = post ? new Date(post.created_at) : null
  const dateStr = date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : ''
  const treeButtonClass = 'grid size-7 place-items-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-800 dark:text-stone-400 dark:hover:bg-white/10 dark:hover:text-stone-200 disabled:opacity-40'

  if (!post && !loading) {
    return (
      <div className="min-h-0 bg-stone-50 dark:bg-[#100f0e]">
        <div className="h-12 border-b border-black/[0.06] dark:border-white/[0.06] bg-stone-50 dark:bg-[#141312] backdrop-blur-xl" />
        <div className="flex items-center justify-center py-32">
          <div className="text-center">
            <p className="text-muted-foreground mb-4">文章不存在</p>
            <Link to="/blog" className="text-sm text-[#111] dark:text-[#eee] hover:underline">返回首页</Link>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-0 bg-stone-50 dark:bg-[#100f0e] text-stone-800 dark:text-stone-100">
      {/* ── Nav ────────────────────────────────────────── */}


      {/* ── Layout ─────────────────────────────────────── */}
      <div className="flex w-full min-w-0">
        {/* Left Sidebar */}
        <aside className="sticky top-8 flex max-h-[calc(100vh-64px)] shrink-0 flex-col self-start overflow-hidden rounded-2xl border border-black/[0.08] bg-white dark:border-white/[0.08] dark:bg-[#1c1b1a]"
          style={{ width: leftWidth }}>
          <div className="shrink-0 space-y-2 border-b border-black/[0.06] px-3 py-2.5 dark:border-white/[0.07]">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold">文章目录</h2>
              <div className="flex items-center gap-0.5">
                <button type="button" onClick={() => setAllExpanded(true)} title="全部展开" aria-label="全部展开"
                  disabled={!parentIds.length || !!treeQuery} className={treeButtonClass}>{Icons.expand}</button>
                <button type="button" onClick={() => setAllExpanded(false)} title="全部折叠" aria-label="全部折叠"
                  disabled={!parentIds.length || !!treeQuery} className={treeButtonClass}>{Icons.collapse}</button>
              </div>
            </div>
            <div className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-stone-500 dark:text-stone-400" aria-hidden="true">{Icons.search}</span>
              <input type="search" aria-label="筛选文章标题" placeholder="筛选文章" value={treeSearch}
                onChange={event => setTreeSearch(event.target.value)}
                className={`${inputCls} h-[30px]! pl-8!`} />
            </div>
          </div>
          <nav aria-label="文章目录" className="min-h-0 space-y-0.5 overflow-y-auto p-1.5">
            {treeError && <p role="alert" className="px-2 py-2 text-xs text-red-600 dark:text-red-400">{treeError}</p>}
            {visibleTree.length ? <SortableTree
              nodes={visibleTree}
              activeId={parseInt(id)}
              expandedMap={expandedMap}
              onToggle={toggleExpand}
              onReorder={handleReorder}
              onContextMenu={handleContextMenu}
              filtering={!!treeQuery}
            /> : directory.isError && post ? (
              <div className="px-2 py-3 text-center text-sm">
                <p role="alert" className="text-red-600 dark:text-red-400">{directory.error.message}</p>
                <button type="button" onClick={() => directory.refetch()} className="mt-1 rounded-md px-2 py-1 text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-white/10">重试加载目录</button>
              </div>
            ) : !treeError && <p role="status" className="px-2 py-3 text-center text-sm text-stone-500 dark:text-stone-400">
              {directory.isPending || !verified ? '正在加载文章目录…' : treeQuery ? '没有匹配的文章' : '暂无可显示的文章'}
            </p>}
          </nav>
        </aside>
        <ResizeHandle onDragStart={onLeftDragStart} onDrag={onLeftDrag} />

        {/* Center Content：切换文章时仅此区域切换，导航/侧栏/目录外壳不动 */}
        <article ref={articleRef} className="flex-1 min-w-0 h-[calc(100vh-48px)] overflow-y-auto overflow-x-hidden">
          {loading ? (
            <div className="max-w-[1150px] mx-auto px-6 pt-6 pb-10 animate-pulse">
              <div className="h-3.5 w-48 bg-black/5 dark:bg-white/5 rounded mb-3" />
              <div className="h-10 w-2/3 bg-black/5 dark:bg-white/5 rounded mb-4" />
              <div className="h-px bg-black/5 dark:bg-white/5 mb-10" />
              <div className="space-y-3">
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-full" />
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-11/12" />
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-4/5" />
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-full mt-7" />
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-5/6" />
                <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-2/3" />
              </div>
            </div>
          ) : (
          <div key={post.id} className="max-w-[1150px] mx-auto px-6 pt-6 pb-10 animate-fade-in">
            <div className="flex items-center justify-between text-[13px] text-[#999] dark:text-[#555] mb-3">
              <div className="flex items-center gap-1.5">
                {post.parent ? (
                  <>
                    <Link to={homeUrl} className="hover:text-[#111] dark:hover:text-[#eee] transition-colors">首页</Link>
                    <span>/</span>
                    <span className="text-[#666] dark:text-[#888]">{post.parent.title}</span>
                    <span>/</span>
                    <span className="text-[#111] dark:text-[#eee] font-medium">{post.title}</span>
                  </>
                ) : (
                  <span />
                )}
              </div>
              <div className="flex items-center gap-4 text-[12px]">
                <Link
                  to={`/post/${id}/edit`}
                  className="inline-flex items-center gap-1 hover:text-[#111] dark:hover:text-[#eee] transition-colors"
                >
                  {Icons.pencil} 编辑
                </Link>
                <button
                  onClick={handleExportMd}
                  title="导出为 Markdown 文件"
                  className="inline-flex items-center gap-1 hover:text-[#111] dark:hover:text-[#eee] transition-colors"
                >
                  {Icons.download} 导出
                </button>
                <span className="inline-flex items-center gap-1">{Icons.eye} {post.view_count}</span>
                <span className="inline-flex items-center gap-1">{Icons.clock} {dateStr}</span>
                {post.children && post.children.length > 0 && (
                  <span className="inline-flex items-center gap-1">{Icons.folder} {post.children.length} 篇</span>
                )}
              </div>
            </div>

            <h1 className="text-4xl font-bold tracking-tight leading-tight mb-3">
              {post.title}
            </h1>

            <div className="mb-6 pb-4 border-b border-black/5 dark:border-white/5" />

            <Suspense fallback={
              <div role="status" aria-label="正在渲染正文" className="space-y-3 animate-pulse">
                <div className="h-5 w-full rounded bg-black/5 dark:bg-white/5" />
                <div className="h-5 w-4/5 rounded bg-black/5 dark:bg-white/5" />
              </div>
            }>
              <PostMarkdown content={post.content} tree={tree} dark={dark} onHeadings={updateHeadings} onActiveHeading={setActiveTocId} />
            </Suspense>

            {post.children && post.children.length > 0 && (
              <div className="mt-16 pt-10 border-t border-black/5 dark:border-white/5">
                <h3 className="text-[11px] font-semibold text-[#999] dark:text-[#555] uppercase tracking-widest mb-5">
                  子文章
                </h3>
                <div className="space-y-2">
                  {post.children.map(child => (
                    <Link
                      key={child.id}
                      to={`/post/${child.id}`}
                      state={{ workspaceId }}
                      onPointerEnter={() => prefetchPost(child.id)}
                      className="flex items-center gap-4 px-5 py-4 rounded-xl border border-black/5 dark:border-white/10 bg-white dark:bg-[#111] hover:border-black/10 dark:hover:border-white/20 transition-all duration-200 group"
                    >
                      <div className="w-8 h-8 rounded-lg bg-black/[0.03] dark:bg-white/[0.06] flex items-center justify-center text-[#999] dark:text-[#555] group-hover:bg-black/[0.06] dark:group-hover:bg-white/10 transition-colors">
                        {Icons.doc}
                      </div>
                      <span className="text-[15px] font-medium">{child.title}</span>
                      <span className="ml-auto text-[#ccc] dark:text-[#444] group-hover:text-[#999] dark:group-hover:text-[#666] transition-colors">
                        {Icons.chevronRight}
                      </span>
                    </Link>
                  ))}
                </div>
              </div>
            )}

            {backlinks && backlinks.length > 0 && (
              <div className="mt-16 pt-10 border-t border-black/5 dark:border-white/5">
                <h3 className="text-[11px] font-semibold text-[#999] dark:text-[#555] uppercase tracking-widest mb-5">
                  反向链接 · {backlinks.length}
                </h3>
                <div className="space-y-2">
                  {backlinks.map(bl => (
                    <Link
                      key={bl.id}
                      to={`/post/${bl.id}`}
                      state={{ workspaceId }}
                      onPointerEnter={() => prefetchPost(bl.id)}
                      className="flex items-center gap-3 px-4 py-3 rounded-xl border border-black/5 dark:border-white/10
                        hover:border-black/15 dark:hover:border-white/20 hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-all group"
                    >
                      <span className="text-[#bbb] dark:text-[#555] group-hover:text-blue-500 transition-colors shrink-0 font-mono text-sm">[[→]]</span>
                      <span className="text-[14px] font-medium text-[#333] dark:text-[#ccc] group-hover:text-[#111] dark:group-hover:text-[#eee] transition-colors truncate">
                        {bl.title}
                      </span>
                      {bl.summary && (
                        <span className="text-[12px] text-[#999] dark:text-[#666] truncate inline">{bl.summary.slice(0, 60)}</span>
                      )}
                    </Link>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-16 pt-8 border-t border-black/5 dark:border-white/5">
              <Link to={homeUrl} className="text-sm text-muted-foreground hover:text-foreground transition-colors">
                &larr; 返回首页
              </Link>
            </div>
          </div>
          )}
        </article>

        {/* Right TOC：切换期间不显示旧文章的目录 */}
        <ResizeHandle onDragStart={onRightDragStart} onDrag={onRightDrag} />
        <aside className="block shrink-0 h-[calc(100vh-48px)] sticky top-8 overflow-y-auto overflow-x-hidden scrollbar-hide py-6 px-4" style={{ width: rightWidth }}>
          <TableOfContents headings={!loading && toc?.id === id ? toc.headings : EMPTY_TREE} activeId={activeTocId} dark={dark} />
        </aside>
      </div>

      {/* Confirm Dialog */}
      {confirmDialog && (
        <ConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          onConfirm={confirmDialog.onConfirm}
          onCancel={confirmDialog.onCancel}
        />
      )}

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={[
            { label: '创建子文章', onClick: () => navigate(workspaceUrl('/create', workspaceId, contextMenu.node.id)) },
            { label: '创建同级文章', onClick: () => {
              const parentId = findNodeParentId(tree, contextMenu.node.id)
              navigate(workspaceUrl('/create', workspaceId, parentId))
            }},
            ...(contextMenu.node.protected ? [] : [
              { separator: true },
              { label: '删除文章', danger: true, onClick: () => handleDeletePost(contextMenu.node) },
            ]),
          ]}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Lightbox */}
      {lightbox && (
        <div
          id="lightbox-overlay"
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85"
          onClick={(e) => { if (e.target === e.currentTarget) lightboxClose() }}
        >
          {/* Toolbar */}
          <div className="absolute top-4 right-4 flex items-center gap-1 z-[201]">
            <button onClick={lightboxZoomIn} className="w-9 h-9 flex items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white text-lg transition-colors" title="放大">+</button>
            <button onClick={lightboxZoomOut} className="w-9 h-9 flex items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white text-lg transition-colors" title="缩小">-</button>
            <button onClick={lightboxClose} className="w-9 h-9 flex items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white text-lg transition-colors ml-2" title="关闭">✕</button>
          </div>
          {/* Image */}
          <img
            id="lightbox-img"
            src={lightbox.src}
            alt={lightbox.alt}
            className="max-w-[90vw] max-h-[90vh] object-contain transition-transform duration-200"
            style={{ transform: `scale(${lightboxZoom.current})` }}
            draggable={false}
          />
        </div>
      )}
    </div>
  )
}

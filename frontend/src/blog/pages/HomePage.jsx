/**
 * 博客/知识库首页 /blog：文章卡片、搜索和最近浏览。
 */
import { useState, useEffect, useMemo, useRef } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { fetchPosts, prefetchPost, fetchRecentPosts, workspaceTreeOptions } from '../api'
import { queryClient } from '@/shared/queryClient'
import { useWorkspaceNavigation } from '../useWorkspaceNavigation'

const Icons = {
  search: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>,
  plus: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14"/></svg>,
  eye: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>,
  doc: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/></svg>,
  sun: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>,
  moon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>,
  pin: <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>,
  folder: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>,
  arrow: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>,
  chevron: <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>,
}

// ─── Post Card ──────────────────────────────────────────
function PostCard({ post, workspaceName }) {
  const date = new Date(post.created_at)
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

  return (
    <Link to={`/post/${post.id}`} state={{ workspaceId: post.workspace_id }} onPointerEnter={() => prefetchPost(post.id)} onFocus={() => prefetchPost(post.id)} className="group block">
      <article className="relative h-full p-6 rounded-2xl border border-black/5 dark:border-white/10 bg-white dark:bg-[#111] hover:border-black/10 dark:hover:border-white/20 transition-all duration-300 hover:shadow-[0_8px_30px_rgb(0,0,0,0.04)] dark:hover:shadow-[0_8px_30px_rgb(255,255,255,0.02)]">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm text-[#999] dark:text-[#666] font-mono shrink-0">{dateStr}</span>
            {workspaceName && (
              <span className="px-1.5 py-0.5 text-[11px] rounded-md bg-blue-500/10 dark:bg-blue-400/15 text-blue-600 dark:text-blue-400 truncate">{workspaceName}</span>
            )}
          </div>
          {post.is_top && (
            <span className="text-amber-500 shrink-0">{Icons.pin}</span>
          )}
        </div>
        <h3 className="text-xl font-semibold text-[#111] dark:text-[#eee] mb-3 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors leading-snug">
          {post.title}
        </h3>
        {post.summary && (
          <p className="text-base text-[#666] dark:text-[#888] leading-relaxed mb-5 line-clamp-2">
            {post.summary}
          </p>
        )}
        <div className="flex items-center justify-between mt-auto">
          <div className="flex items-center gap-4 text-sm text-[#999] dark:text-[#666]">
            <span className="inline-flex items-center gap-1.5">{Icons.eye} {post.view_count || 0}</span>
            {post.children_count > 0 && (
              <span className="inline-flex items-center gap-1.5">{Icons.folder} {post.children_count}</span>
            )}
          </div>
          <span className="text-sm text-[#ccc] dark:text-[#444] group-hover:text-blue-500 transition-colors inline-flex items-center gap-1">
            阅读 {Icons.arrow}
          </span>
        </div>
      </article>
    </Link>
  )
}

// ─── Skeleton ───────────────────────────────────────────
function PostSkeleton() {
  return (
    <div className="p-6 rounded-2xl border border-black/5 dark:border-white/10 bg-white dark:bg-[#111] animate-pulse">
      <div className="flex justify-between mb-4">
        <div className="h-4 w-24 bg-black/5 dark:bg-white/5 rounded" />
        <div className="h-4 w-4 bg-black/5 dark:bg-white/5 rounded" />
      </div>
      <div className="h-6 w-3/4 bg-black/5 dark:bg-white/5 rounded mb-3" />
      <div className="space-y-2.5 mb-5">
        <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-full" />
        <div className="h-5 bg-black/5 dark:bg-white/5 rounded w-2/3" />
      </div>
      <div className="flex justify-between">
        <div className="h-4 w-20 bg-black/5 dark:bg-white/5 rounded" />
        <div className="h-4 w-16 bg-black/5 dark:bg-white/5 rounded" />
      </div>
    </div>
  )
}

// ─── Empty State ────────────────────────────────────────
function EmptyState({ createUrl, searching }) {
  return (
    <div className="col-span-full flex flex-col items-center justify-center py-32 animate-fade-in">
      <div className="w-16 h-16 rounded-2xl bg-black/5 dark:bg-white/5 flex items-center justify-center mb-5 text-[#999] dark:text-[#666]">
        {Icons.doc}
      </div>
      <h3 className="text-xl font-semibold text-[#111] dark:text-[#eee] mb-5">{searching ? '未找到匹配的文章' : '暂无文章'}</h3>
      {!searching && <Link to={createUrl} className="inline-flex items-center gap-1.5 px-4 h-9 bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium rounded-lg">
        {Icons.plus} 新建文章
      </Link>}
    </div>
  )
}

export default function HomePage() {
  const [searchParams] = useSearchParams()
  const requestedWorkspace = searchParams.get('ws')
  const { workspaces, workspace, isPending, createUrl } = useWorkspaceNavigation(requestedWorkspace, { useDefault: true })
  const [recent, setRecent] = useState([])
  const workspaceId = workspace?.id
  const postCount = workspace?.post_count

  useEffect(() => {
    if (workspaceId != null && postCount > 0) {
      void queryClient.prefetchQuery(workspaceTreeOptions(workspaceId))
    }
  }, [workspaceId, postCount])

  useEffect(() => {
    fetchRecentPosts(8)
      .then(result => { if (result.success) setRecent(result.data) })
      .catch(console.error)
  }, [])

  return <WorkspaceArticles key={requestedWorkspace} {...{ workspaces, workspace, isPending, createUrl, recent }} />
}

function WorkspaceArticles({ workspaces, workspace, isPending, createUrl, recent }) {
  const [posts, setPosts] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [loadError, setLoadError] = useState('')

  // 全文搜索：防抖走后端（标题/摘要/英文名/正文，跨所有知识库）
  const searchRef = useRef(null)
  const workspaceId = workspace?.id
  useEffect(() => {
    if (!workspaceId && !search.trim()) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setLoading(true); setLoadError('')
      fetchPosts({ page, page_size: 24, keyword: search.trim(), workspace_id: search.trim() ? undefined : workspaceId }, { signal: controller.signal })
        .then(data => {
          if (!controller.signal.aborted) { setPosts(data.items); setTotal(data.total) }
        })
        .catch(error => { if (!controller.signal.aborted) setLoadError(error.message) })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, search.trim() ? 300 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [workspaceId, search, page])

  // Ctrl/Cmd+K 聚焦搜索框
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const searching = !!search.trim()

  // 搜索结果需要显示所属库名
  const wsNameById = useMemo(() => {
    const m = {}
    workspaces.forEach(w => { m[w.id] = w.name })
    return m
  }, [workspaces])

  return (
    <div className="min-h-0 bg-stone-50 dark:bg-[#100f0e] text-stone-800 dark:text-stone-100 animate-fade-in">
      {/* Nav */}
      <div className="flex items-center justify-between gap-3 mb-6">
        <div className="relative flex-1 max-w-sm">
          <input ref={searchRef} type="search" aria-label="搜索全部内容" placeholder="搜索全部内容" value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} className="w-full h-9 px-3 rounded-lg text-sm border border-black/10 focus:border-black/30 dark:border-white/10 dark:focus:border-white/30 bg-white dark:bg-white/[0.04] outline-none" />
        </div>
        <Link to={createUrl} className="inline-flex items-center gap-1.5 px-4 h-9 bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium rounded-lg">{Icons.plus}新建文章</Link>
      </div>

      {/* Main */}
      <main className="flex-1 w-full max-w-full mx-auto p-0">
        <div className="mb-10 animate-fade-in-up">
          <h1 className="text-4xl font-bold tracking-tight leading-tight mb-4">
            思考，记录，沉淀。
          </h1>
          <p className="text-xl text-[#666] dark:text-[#888]">
            简洁高效的知识管理空间
          </p>
        </div>

        {!loading && recent.length > 0 && !searching && (
          <div className="mb-10 animate-fade-in">
            <h2 className="text-[11px] font-semibold text-[#999] dark:text-[#555] uppercase tracking-widest mb-3 font-mono">
              最近浏览
            </h2>
            <div className="flex gap-2 flex-wrap">
              {recent.map(r => (
                <Link
                  key={r.id}
                  to={`/post/${r.id}`}
                  state={{ workspaceId: r.workspace_id }}
                  onPointerEnter={() => prefetchPost(r.id)}
                  className="group flex items-center gap-2 pl-3 pr-3.5 py-2 rounded-xl border border-black/5 dark:border-white/10
                    bg-white dark:bg-[#111] hover:border-black/15 dark:hover:border-white/20 hover:shadow-sm transition-all max-w-full"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500/70 dark:bg-blue-400/70 shrink-0" />
                  <span className="text-sm text-[#333] dark:text-[#ccc] group-hover:text-[#111] dark:group-hover:text-[#eee] transition-colors truncate max-w-[16rem]">
                    {r.title}
                  </span>
                  <span className="text-[11px] text-[#bbb] dark:text-[#555] shrink-0 truncate max-w-[8rem] inline">
                    {r.workspace_name}
                  </span>
                </Link>
              ))}
            </div>
          </div>
        )}

        {!loading && !loadError && (workspace || searching) && (
          <p className="mb-4 text-sm text-stone-500 dark:text-stone-400 tabular-nums">
            {searching ? `搜索“${search.trim()}” · ${total} 篇` : `${total} 篇文章`}
          </p>
        )}

        {loadError ? <p role="alert" className="mb-4 text-sm text-red-600 dark:text-red-400">{loadError}</p> : null}
        {isPending || (loading && (workspace || searching)) ? (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-4 stagger">
            {[1, 2, 3, 4, 5, 6].map(i => <PostSkeleton key={i} />)}
          </div>
        ) : loadError || (!workspace && !searching) ? null : posts.length === 0 ? (
          <EmptyState createUrl={createUrl} searching={searching} />
        ) : (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-4 stagger">
            {posts.map(post => (
              <PostCard key={post.id} post={post} workspaceName={searching ? wsNameById[post.workspace_id] : undefined} />
            ))}
          </div>
        )}
        {total > 24 && <nav aria-label="文章分页" className="flex items-center justify-center gap-5 my-8 text-sm">
          <button type="button" disabled={page <= 1 || loading} onClick={() => setPage(value => value - 1)} className="disabled:opacity-30">上一页</button>
          <span>{page} / {Math.ceil(total / 24)} · {total} 篇</span>
          <button type="button" disabled={page * 24 >= total || loading} onClick={() => setPage(value => value + 1)} className="disabled:opacity-30">下一页</button>
        </nav>}
      </main>

      {/* Footer */}
      <footer className="border-t border-black/5 dark:border-white/5">
        <div className="w-full px-8 py-8 flex items-center justify-between text-xs text-[#ccc] dark:text-[#444]">
          <span>DouBlog &copy; 2025</span>
          <span className="tabular-nums">Built with React</span>
        </div>
      </footer>
    </div>
  )
}


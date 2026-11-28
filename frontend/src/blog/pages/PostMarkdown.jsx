import { useEffect, useMemo, useRef } from 'react'
import md, { applyWikiLinks, buildWikiMap, renderMermaidDiagrams } from '@/shared/md'

// ─── 渲染结果缓存 ─────────────────────────────────────────
// 缓存最近解析的正文，避免重复执行 Markdown 渲染管线。
const renderCache = new Map()
const RENDER_CACHE_MAX = 16

function renderPostContent(content) {
  if (renderCache.has(content)) return renderCache.get(content)
  const rendered = md.render(content)
  const headings = []
  let idx = 0
  const processed = rendered.replace(/<h([1-6])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>/g, (_, level, inner) => {
    const hId = `heading-${idx++}`
    const text = inner.replace(/<[^>]+>/g, '').trim()
    headings.push({ level: parseInt(level), id: hId, text })
    return `<h${level} id="${hId}">${inner}</h${level}>`
  })
  const result = { html: processed, headings }
  renderCache.set(content, result)
  if (renderCache.size > RENDER_CACHE_MAX) {
    renderCache.delete(renderCache.keys().next().value)
  }
  return result
}

const EMPTY_RENDER = { html: '', headings: [] }

// Mermaid 渲染器：放在内容区内部、随内容 div 挂载/卸载（key 绑定 html）。
// 内容区被重建的任何路径（切换文章 key 变化、骨架屏往返、SWR 刷新内容更新）
// 都会重新挂载本组件从而重新渲染图表；渲染逻辑统一在 md.js 的
// renderMermaidDiagrams（动态加载 mermaid，不打进首屏关键路径）。
function MermaidRunner({ dark, bodyRef }) {
  useEffect(() => {
    if (!bodyRef.current?.querySelector('.mermaid')) return
    const timer = setTimeout(() => { renderMermaidDiagrams(dark) }, 100)
    return () => clearTimeout(timer)
  }, [dark, bodyRef])
  return null
}

export default function PostMarkdown({ content, tree, dark, onHeadings, onActiveHeading }) {
  const bodyRef = useRef(null)
  const { html, headings } = useMemo(() => content ? renderPostContent(content) : EMPTY_RENDER, [content])
  const resolvedHtml = useMemo(() => html.includes('data-wiki-target=')
    ? applyWikiLinks(html, buildWikiMap(tree))
    : html, [html, tree])
  // 保持引用稳定，目录更新和标题高亮时保留已渲染的 Mermaid SVG。
  const proseProps = useMemo(() => ({ __html: resolvedHtml }), [resolvedHtml])

  useEffect(() => { onHeadings(headings) }, [headings, onHeadings])

  useEffect(() => {
    if (!headings.length) return
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) onActiveHeading(entry.target.id)
      }
    }, { rootMargin: '-80px 0px -70% 0px' })
    for (const { id } of headings) {
      const heading = bodyRef.current?.querySelector('#' + id)
      if (heading) observer.observe(heading)
    }
    return () => observer.disconnect()
  }, [headings, resolvedHtml, onActiveHeading])

  return <>
    <div ref={bodyRef} className="prose-content" dangerouslySetInnerHTML={proseProps} />
    <MermaidRunner key={resolvedHtml} dark={dark} bodyRef={bodyRef} />
  </>
}

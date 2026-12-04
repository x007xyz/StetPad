import { Archive, BookMarked, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, post, type Clip, type ClipCounts, type ClipStatus, type Topic } from './api'
import { fmtDate } from './i18n'
import { go } from './App'
import { confirmAction } from './components/confirm'
import { Button } from './components/ui/button'
import { Select } from './components/ui/select'
import { isImeComposing } from './lib/keyboard'
import { cn } from './lib/utils'
import { SidebarToggle, useWorkspace } from './Shell'

type Filter = ClipStatus | 'all'
type AskResult = { answer: string; clips: (Clip & { n: number; cited: boolean })[] }

/** Turns "[1]" citations in an AI answer into links to the cited clips. */
function withCitations(answer: string, clips: AskResult['clips']): ReactNode[] {
  return answer.split(/(\[\d+\])/g).map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/)
    const clip = m ? clips.find((c) => c.n === Number(m[1])) : undefined
    return clip ? <a key={i} href={`#/c/${clip.id}`} className="text-link no-underline hover:underline" title={clip.title}>{part}</a> : part
  })
}

/** 资料库: clipped pages, sorted by inbox, topics and tags. */
export function LibraryPage() {
  const { notify, reloadLibrary } = useWorkspace()
  const [filter, setFilter] = useState<Filter>('inbox')
  const [topic, setTopic] = useState('')
  const [tag, setTag] = useState('')
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [aiMode, setAiMode] = useState(false)
  const [clips, setClips] = useState<Clip[] | null>(null)
  const [counts, setCounts] = useState<ClipCounts>({ inbox: 0, filed: 0, archived: 0 })
  const [topics, setTopics] = useState<Topic[]>([])
  const [tags, setTags] = useState<{ name: string; n: number }[]>([])
  const [renaming, setRenaming] = useState<string | null>(null)
  const [ask, setAsk] = useState<AskResult | null>(null)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState('')
  const seq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const my = ++seq.current
    const params = new URLSearchParams({ status: topic || tag ? 'all' : filter })
    if (topic) params.set('topic', topic)
    if (tag) params.set('tag', tag)
    if (q) params.set('q', q)
    try {
      const [list, meta] = await Promise.all([
        api<{ clips: Clip[]; counts: ClipCounts }>(`/library/clips?${params}`),
        api<{ topics: Topic[]; tags: { name: string; n: number }[] }>('/library/topics'),
      ])
      if (my !== seq.current) return
      setClips(list.clips)
      setCounts(list.counts)
      setTopics(meta.topics)
      setTags(meta.tags)
      setError('')
    } catch (e) {
      if (my === seq.current) setError(e instanceof Error ? e.message : '加载失败')
    }
  }, [filter, topic, tag, q])
  useEffect(() => {
    void load()
  }, [load])
  // Keyword search follows typing; AI search runs on Enter.
  useEffect(() => {
    if (aiMode) return
    const t = setTimeout(() => setQ(query.trim()), 200)
    return () => clearTimeout(t)
  }, [query, aiMode])

  const runAsk = async (): Promise<void> => {
    const question = query.trim()
    if (!question || asking) return
    setAsking(true)
    setAsk(null)
    try {
      setAsk(await post<AskResult>('/library/ask', { q: question }))
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'AI 搜索失败', { error: true })
    } finally {
      setAsking(false)
    }
  }
  const patch = async (c: Clip, body: Record<string, unknown>): Promise<void> => {
    try {
      await api(`/library/clips/${c.id}`, { method: 'PATCH', body: JSON.stringify(body) })
      await load()
      void reloadLibrary()
    } catch (e) {
      notify(e instanceof ApiError ? e.message : '保存失败', { error: true })
    }
  }
  const remove = async (c: Clip): Promise<void> => {
    if (!(await confirmAction({ title: `删除资料"${c.title}"？`, body: '资料会被彻底删除，已导入文章的内容不受影响。', confirmLabel: '删除', danger: true }))) return
    try {
      await api(`/library/clips/${c.id}`, { method: 'DELETE' })
    } catch {
      notify('删除失败，请重试。', { error: true })
    }
    await load()
    void reloadLibrary()
  }
  const createTopic = async (): Promise<void> => {
    const t = await post<Topic>('/library/topics', { name: '新主题' }).catch(() => null)
    if (!t) return notify('新建主题失败', { error: true })
    await load()
    setRenaming(t.id)
  }
  const renameTopic = async (t: Topic, name: string): Promise<void> => {
    setRenaming(null)
    if (!name.trim() || name.trim() === t.name) return
    await api(`/library/topics/${t.id}`, { method: 'PATCH', body: JSON.stringify({ name }) }).catch(() => notify('重命名失败', { error: true }))
    await load()
  }
  const removeTopic = async (t: Topic): Promise<void> => {
    if (!(await confirmAction({ title: `删除主题"${t.name}"？`, body: '主题里的资料不会删除，会回到待整理。', confirmLabel: '删除主题', danger: true }))) return
    await api(`/library/topics/${t.id}`, { method: 'DELETE' }).catch(() => notify('删除主题失败', { error: true }))
    if (topic === t.id) setTopic('')
    await load()
    void reloadLibrary()
  }

  const tabs: { id: Filter; label: string; n?: number }[] = [
    { id: 'inbox', label: '待整理', n: counts.inbox },
    { id: 'all', label: '全部', n: counts.inbox + counts.filed },
    { id: 'archived', label: '已归档', n: counts.archived },
  ]
  const pick = (f: Filter): void => { setFilter(f); setTopic(''); setTag('') }
  const navBtn = (active: boolean) => cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px]', active ? 'bg-accent font-medium' : 'hover:bg-accent/70')

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border bg-background px-3 py-1.5">
        <SidebarToggle />
        <h1 className="flex items-center gap-2 px-2 text-sm font-semibold"><BookMarked className="size-4" />资料库</h1>
        <div className="mx-auto flex w-full max-w-xl items-center gap-2 rounded-md border border-border px-2">
          {aiMode ? <Sparkles className="size-3.5 shrink-0 text-muted-foreground" /> : <Search className="size-3.5 shrink-0 text-muted-foreground" />}
          <input
            aria-label={aiMode ? 'AI 搜索资料' : '搜索资料'}
            placeholder={aiMode ? '用一句话提问，按回车让 AI 从资料里找答案…' : '搜索标题、正文、简介、备注和标签…'}
            className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && aiMode && !isImeComposing(e.nativeEvent)) void runAsk() }}
          />
          <button className={cn('shrink-0 rounded px-1.5 py-0.5 text-xs', aiMode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent')} aria-pressed={aiMode}
            onClick={() => { setAiMode((m) => !m); setAsk(null); setQ('') }}>AI 搜索</button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav aria-label="资料分类" className="hidden w-52 shrink-0 overflow-auto border-r border-border px-2 py-3 md:block">
          {tabs.map((t) => (
            <button key={t.id} className={navBtn(!topic && !tag && filter === t.id)} onClick={() => pick(t.id)}>
              <span className="flex-1">{t.label}</span><span className="text-xs text-muted-foreground">{t.n}</span>
            </button>
          ))}
          <div className="mt-4 flex items-center justify-between px-2 pb-1 text-xs font-medium text-muted-foreground">
            <span>主题</span>
            <button aria-label="新建主题" className="rounded p-0.5 hover:bg-accent" onClick={() => void createTopic()}><Plus className="size-3.5" /></button>
          </div>
          {topics.length === 0 && <p className="px-2 text-xs text-muted-foreground">还没有主题。</p>}
          {topics.map((t) => renaming === t.id ? (
            <input key={t.id} autoFocus aria-label="主题名称" translate="no" defaultValue={t.name} className="w-full rounded border border-ring bg-background px-2 py-0.5 text-[13px] outline-none"
              onBlur={(e) => void renameTopic(t, e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeComposing(e.nativeEvent)) e.currentTarget.blur(); if (e.key === 'Escape') setRenaming(null) }} />
          ) : (
            <div key={t.id} className="group flex items-center">
              <button className={navBtn(topic === t.id)} onClick={() => { setTopic(t.id); setTag('') }}>
                <span translate="no" className="min-w-0 flex-1 truncate">{t.name}</span><span className="text-xs text-muted-foreground">{t.n}</span>
              </button>
              <button aria-label={`重命名 ${t.name}`} className="hidden rounded p-1 text-muted-foreground hover:text-foreground group-hover:block" onClick={() => setRenaming(t.id)}><Pencil className="size-3" /></button>
              <button aria-label={`删除主题 ${t.name}`} className="hidden rounded p-1 text-muted-foreground hover:text-destructive group-hover:block" onClick={() => void removeTopic(t)}><Trash2 className="size-3" /></button>
            </div>
          ))}
          {tags.length > 0 && (
            <>
              <div className="mt-4 px-2 pb-1 text-xs font-medium text-muted-foreground">标签</div>
              <div className="flex flex-wrap gap-1 px-2">
                {tags.map((t) => (
                  <button key={t.name} translate="no" className={cn('rounded-full border border-border px-2 py-0.5 text-xs', tag === t.name ? 'bg-primary text-primary-foreground' : 'hover:bg-accent')}
                    onClick={() => { setTag(tag === t.name ? '' : t.name); setTopic('') }}>#{t.name}</button>
                ))}
              </div>
            </>
          )}
        </nav>
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto w-full max-w-3xl px-4 py-4">
            {aiMode && (asking || ask) && (
              <section aria-label="AI 回答" className="mb-4 rounded-lg border border-border bg-accent/40 p-4 text-sm">
                {asking && <p className="muted">AI 正在查找资料…</p>}
                {ask && !ask.answer && <p className="muted">资料库里没有找到相关资料。</p>}
                {ask?.answer && <p translate="no" className="m-0 whitespace-pre-wrap leading-6">{withCitations(ask.answer, ask.clips)}</p>}
                {ask && ask.clips.length > 0 && (
                  <ol className="mt-3 list-none space-y-1 p-0 text-xs">
                    {ask.clips.map((c) => (
                      <li key={c.id} className={cn(!c.cited && 'opacity-70')}>
                        <a href={`#/c/${c.id}`} className="hover:underline"><span className="text-muted-foreground">[{c.n}]</span> <span translate="no">{c.title}</span></a>
                        {c.site_name && <span translate="no" className="muted"> · {c.site_name}</span>}
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            )}
            {error && <p className="error mb-3 text-sm">{error}</p>}
            {clips === null && !error && <p className="muted text-sm">加载中…</p>}
            {clips?.length === 0 && (
              <p className="muted py-12 text-center text-sm">
                {q ? '没有找到相关资料。' : filter === 'inbox' && !topic && !tag ? '待整理是空的。用浏览器插件剪藏的网页会先放在这里。' : '这里还没有资料。'}
              </p>
            )}
            {clips && clips.length > 0 && (
              <ul className="m-0 list-none divide-y divide-border rounded-lg border border-border p-0">
                {clips.map((c) => (
                  <li key={c.id} className="group flex items-start gap-3 px-3 py-2.5">
                    <button className="min-w-0 flex-1 text-left" onClick={() => go({ page: 'clip', id: c.id })}>
                      <span translate="no" className="block truncate text-sm font-medium">{c.title}</span>
                      <span className="muted block truncate text-xs">
                        <span translate="no">{c.site_name || new URL(c.url).hostname}</span> · {fmtDate(c.created_at)}
                        {c.tags.map((t) => <span key={t} translate="no"> #{t}</span>)}
                      </span>
                      {c.summary && <span translate="no" className="muted mt-0.5 line-clamp-2 block text-xs">{c.summary}</span>}
                    </button>
                    <div className="w-32 shrink-0">
                      <Select size="sm" aria-label={`${c.title} 的主题`} value={c.topic_id ?? ''} onValueChange={(v) => void patch(c, { topicId: v || null })}
                        options={[{ value: '', label: '无主题' }, ...topics.map((t) => ({ value: t.id, label: t.name, translateLabel: false }))]} />
                    </div>
                    {c.status !== 'archived'
                      ? <Button variant="ghost" size="icon" className="size-7" aria-label={`归档 ${c.title}`} onClick={() => void patch(c, { status: 'archived' })}><Archive /></Button>
                      : <Button variant="ghost" size="sm" onClick={() => void patch(c, { status: c.topic_id ? 'filed' : 'inbox' })}>取消归档</Button>}
                    <Button variant="destructive" size="icon" className="size-7" aria-label={`删除 ${c.title}`} onClick={() => void remove(c)}><Trash2 /></Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

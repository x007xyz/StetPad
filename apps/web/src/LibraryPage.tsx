import { BookMarked, Circle, CircleCheck, Link2, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, CLIP_TYPES, clipTypeLabel, post, type Clip, type ClipCounts, type Topic } from './api'
import { fmtDate, t } from './i18n'
import { go } from './App'
import { confirmAction } from './components/confirm'
import { Button } from './components/ui/button'
import { Select } from './components/ui/select'
import { isImeComposing } from './lib/keyboard'
import { cn } from './lib/utils'
import { SidebarToggle, useWorkspace } from './Shell'

/** The sidebar view: everything, unread clips or one topic. */
type View = { kind: 'all' } | { kind: 'unread' } | { kind: 'topic'; id: string }
type Source = { name: string; n: number }
type AskResult = { answer: string; clips: (Clip & { n: number; cited: boolean })[] }

/** Turns "[1]" citations in an AI answer into links to the cited clips. */
function withCitations(answer: string, clips: AskResult['clips']): ReactNode[] {
  return answer.split(/(\[\d+\])/g).map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/)
    const clip = m ? clips.find((c) => c.n === Number(m[1])) : undefined
    return clip ? <a key={i} href={`#/c/${clip.id}`} className="text-link no-underline hover:underline" title={clip.title}>{part}</a> : part
  })
}

/** 资料库: clipped pages as cards, filtered by reading, citation, type, source and topic. */
export function LibraryPage() {
  const { notify, reloadLibrary } = useWorkspace()
  const [view, setView] = useState<View>({ kind: 'all' })
  const [used, setUsed] = useState('')
  const [type, setType] = useState('')
  const [source, setSource] = useState('')
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [aiMode, setAiMode] = useState(false)
  const [clips, setClips] = useState<Clip[] | null>(null)
  const [counts, setCounts] = useState<ClipCounts>({ total: 0, unread: 0 })
  const [topics, setTopics] = useState<Topic[]>([])
  const [sources, setSources] = useState<Source[]>([])
  const [renaming, setRenaming] = useState<string | null>(null)
  const [ask, setAsk] = useState<AskResult | null>(null)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState('')
  const seq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const my = ++seq.current
    const params = new URLSearchParams()
    if (view.kind === 'unread') params.set('read', 'no')
    if (view.kind === 'topic') params.set('topic', view.id)
    if (used) params.set('used', used)
    if (type) params.set('type', type)
    if (source) params.set('source', source)
    if (q) params.set('q', q)
    try {
      const [list, meta] = await Promise.all([
        api<{ clips: Clip[]; counts: ClipCounts }>(`/library/clips?${params}`),
        api<{ topics: Topic[]; sources: Source[] }>('/library/topics'),
      ])
      if (my !== seq.current) return
      setClips(list.clips)
      setCounts(list.counts)
      setTopics(meta.topics)
      setSources(meta.sources)
      setError('')
    } catch (e) {
      if (my === seq.current) setError(e instanceof Error ? e.message : '加载失败')
    }
  }, [view, used, type, source, q])
  useEffect(() => {
    void load()
    // Clips arrive from the browser extension while this page may stay open.
    const onFocus = (): void => { void load() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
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
    if (!(await confirmAction({ title: `删除主题"${t.name}"？`, body: '主题里的资料不会删除，只是不再属于这个主题。', confirmLabel: '删除主题', danger: true }))) return
    await api(`/library/topics/${t.id}`, { method: 'DELETE' }).catch(() => notify('删除主题失败', { error: true }))
    if (view.kind === 'topic' && view.id === t.id) setView({ kind: 'all' })
    await load()
    void reloadLibrary()
  }

  const tabs: { kind: 'all' | 'unread'; label: string; n: number }[] = [
    { kind: 'all', label: '全部', n: counts.total },
    { kind: 'unread', label: '未读', n: counts.unread },
  ]
  const filtered = Boolean(q || used || type || source || view.kind !== 'all')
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
            placeholder={aiMode ? '用一句话提问，按回车让 AI 从资料里找答案…' : '搜索标题、正文、简介、备注和来源…'}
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
        <nav aria-label="资料分类" className="w-36 shrink-0 overflow-auto border-r border-border px-2 py-3 md:w-52">
          {tabs.map((t) => (
            <button key={t.kind} className={navBtn(view.kind === t.kind)} onClick={() => setView({ kind: t.kind })}>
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
              <button className={navBtn(view.kind === 'topic' && view.id === t.id)} onClick={() => setView({ kind: 'topic', id: t.id })}>
                <span translate="no" className="min-w-0 flex-1 truncate">{t.name}</span><span className="text-xs text-muted-foreground">{t.n}</span>
              </button>
              <button aria-label={`重命名 ${t.name}`} className="hidden rounded p-1 text-muted-foreground hover:text-foreground group-hover:block" onClick={() => setRenaming(t.id)}><Pencil className="size-3" /></button>
              <button aria-label={`删除主题 ${t.name}`} className="hidden rounded p-1 text-muted-foreground hover:text-destructive group-hover:block" onClick={() => void removeTopic(t)}><Trash2 className="size-3" /></button>
            </div>
          ))}
        </nav>
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto w-full max-w-6xl px-4 py-4">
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
            <div role="group" aria-label="筛选资料" className="mb-3 flex flex-wrap gap-2">
              <div className="w-32"><Select size="sm" aria-label="引用状态" value={used} onValueChange={setUsed}
                options={[{ value: '', label: '引用状态' }, { value: 'yes', label: '已引用' }, { value: 'no', label: '未引用' }]} /></div>
              <div className="w-32"><Select size="sm" aria-label="类型" value={type} onValueChange={setType}
                options={[{ value: '', label: '全部类型' }, ...CLIP_TYPES]} /></div>
              <div className="w-40"><Select size="sm" aria-label="来源" value={source} onValueChange={setSource}
                options={[{ value: '', label: '全部来源' }, ...sources.map((s) => ({ value: s.name, label: s.name }))]} /></div>
            </div>
            {error && <p className="error mb-3 text-sm">{error}</p>}
            {clips === null && !error && <p className="muted text-sm">加载中…</p>}
            {clips?.length === 0 && (
              <p className="muted py-12 text-center text-sm">
                {q ? '没有找到相关资料。' : view.kind === 'unread' && !filtered ? '未读的资料都看完了。' : filtered ? '这里还没有资料。' : '用浏览器插件剪藏网页后，资料会出现在这里。'}
              </p>
            )}
            {clips && clips.length > 0 && (
              <ul aria-label="资料" className="m-0 grid list-none gap-3 p-0 [grid-template-columns:repeat(auto-fill,minmax(14rem,1fr))]">
                {clips.map((c) => (
                  <ClipCard key={c.id} clip={c} onRead={(read) => void patch(c, { read })} onRemove={() => void remove(c)} />
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function ClipCard({ clip: c, onRead, onRemove }: { clip: Clip; onRead: (read: boolean) => void; onRemove: () => void }) {
  const [broken, setBroken] = useState(false)
  const source = c.source || c.site_name || new URL(c.url).hostname
  return (
    <li className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-background transition-shadow hover:shadow-md">
      <button className="flex flex-1 flex-col text-left" onClick={() => go({ page: 'clip', id: c.id })}>
        {c.cover && !broken
          ? <img src={c.cover} alt="" loading="lazy" referrerPolicy="no-referrer" className="aspect-[16/9] w-full border-b border-border object-cover" onError={() => setBroken(true)} />
          : <span aria-hidden className="flex aspect-[16/9] w-full items-center justify-center border-b border-border bg-accent/60 text-2xl font-semibold text-muted-foreground" translate="no">{t(source).slice(0, 1).toUpperCase()}</span>}
        <span className="flex flex-1 flex-col gap-1 p-3">
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {!c.read && <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label="未读" />}
            <span className="truncate">{source}</span>
            <span>·</span>
            <span className="shrink-0">{clipTypeLabel(c.type)}</span>
            <span className="ml-auto shrink-0">{fmtDate(c.created_at)}</span>
          </span>
          <span translate="no" className={cn('line-clamp-2 text-sm', c.read ? 'font-normal' : 'font-semibold')}>{c.title}</span>
          {c.summary && <span translate="no" className="muted line-clamp-3 text-xs">{c.summary}</span>}
          {c.used > 0 && <span className="mt-auto flex items-center gap-1 pt-1 text-[11px] text-muted-foreground"><Link2 className="size-3" />{`被 ${c.used} 篇文章引用`}</span>}
        </span>
      </button>
      <div className="absolute right-1.5 top-1.5 hidden gap-1 group-focus-within:flex group-hover:flex [@media(hover:none)]:flex">
        <Button variant="secondary" size="icon" className="size-7" aria-label={c.read ? '标为未读' : '标为已读'} title={c.read ? '标为未读' : '标为已读'} onClick={() => onRead(!c.read)}>{c.read ? <Circle /> : <CircleCheck />}</Button>
        <Button variant="destructive" size="icon" className="size-7" aria-label={`删除 ${c.title}`} onClick={onRemove}><Trash2 /></Button>
      </div>
    </li>
  )
}

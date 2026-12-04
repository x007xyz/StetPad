import { Archive, ArrowLeft, ExternalLink, FilePlus2, FileText, Inbox, ListChecks, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, fmtTime, post, type ClipDetail, type DocMeta, type Topic } from './api'
import { go } from './App'
import { ClipBlockView } from './ClipBlocks'
import { confirmAction } from './components/confirm'
import { Button } from './components/ui/button'
import { Dialog, DialogContent } from './components/ui/dialog'
import { Select } from './components/ui/select'
import { isImeComposing } from './lib/keyboard'
import { cn } from './lib/utils'
import { SidebarToggle, useWorkspace } from './Shell'

type ImportMode = 'quote' | 'plain'

/** 资料: a clipped page, read-only. Only its title, note, topic, tags and status can change. */
export function ClipPage({ id }: { id: string }) {
  const { docs, notify, reloadLibrary, reload } = useWorkspace()
  const [clip, setClip] = useState<ClipDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const [topics, setTopics] = useState<Topic[]>([])
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [importing, setImporting] = useState<'new' | 'existing' | null>(null)
  const seq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const my = ++seq.current
    try {
      const [c, t] = await Promise.all([api<ClipDetail>(`/library/clips/${id}`), api<{ topics: Topic[] }>('/library/topics')])
      if (my !== seq.current) return
      setClip(c)
      setTopics(t.topics)
      document.title = `${c.title} · Stetpad`
    } catch {
      if (my === seq.current) setMissing(true)
    }
  }, [id])
  useEffect(() => {
    void load()
  }, [load])

  const patch = async (body: Record<string, unknown>): Promise<void> => {
    try {
      const next = await api<ClipDetail>(`/library/clips/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
      setClip((cur) => cur && { ...cur, ...next })
      void reloadLibrary()
    } catch (e) {
      notify(e instanceof ApiError ? e.message : '保存失败', { error: true })
    }
  }
  const remove = async (): Promise<void> => {
    if (!clip) return
    if (!(await confirmAction({ title: `删除资料"${clip.title}"？`, body: '资料会被彻底删除，已导入文章的内容不受影响。', confirmLabel: '删除', danger: true }))) return
    try {
      await api(`/library/clips/${id}`, { method: 'DELETE' })
    } catch {
      notify('删除失败，请重试。', { error: true })
      return
    }
    void reloadLibrary()
    go({ page: 'library' })
  }

  if (missing) return <div className="center muted">这条资料不存在或已被删除。</div>
  if (!clip) return <div className="center muted">加载中…</div>

  const blockIds = picking && picked.size > 0 ? [...picked] : undefined
  const headings = clip.blocks.filter((b) => b.type === 'heading')
  const toggle = (bid: string): void => setPicked((cur) => {
    const next = new Set(cur)
    if (!next.delete(bid)) next.add(bid)
    return next
  })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-1.5 border-b border-border bg-background px-3 py-1.5">
        <SidebarToggle />
        <Button variant="ghost" size="sm" onClick={() => go({ page: 'library' })}><ArrowLeft />资料库</Button>
        <span className="flex-1" />
        <Button variant={picking ? 'secondary' : 'ghost'} size="sm" aria-pressed={picking} onClick={() => { setPicking((p) => !p); setPicked(new Set()) }}><ListChecks />{picking ? `已选 ${picked.size} 段` : '选择段落'}</Button>
        <Button variant="outline" size="sm" onClick={() => setImporting('new')}><FilePlus2 />新建文章</Button>
        <Button variant="outline" size="sm" onClick={() => setImporting('existing')}><FileText />插入到文章</Button>
        <Button variant="ghost" size="icon" aria-label="打开原网页" asChild><a href={clip.url} target="_blank" rel="noreferrer noopener"><ExternalLink /></a></Button>
        {clip.status === 'archived'
          ? <Button variant="ghost" size="icon" aria-label="移回待整理" onClick={() => void patch({ status: clip.topic_id ? 'filed' : 'inbox' })}><Inbox /></Button>
          : <Button variant="ghost" size="icon" aria-label="归档" onClick={() => void patch({ status: 'archived' })}><Archive /></Button>}
        <Button variant="destructive" size="icon" aria-label="删除资料" onClick={() => void remove()}><Trash2 /></Button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto w-full max-w-3xl px-6 py-6">
          <input
            key={clip.title}
            aria-label="资料标题"
            translate="no"
            className="w-full bg-transparent text-2xl font-bold outline-none"
            defaultValue={clip.title}
            onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== clip.title) void patch({ title: v }) }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeComposing(e.nativeEvent)) e.currentTarget.blur() }}
          />
          <p className="muted mt-1 text-xs">
            <span translate="no">{[clip.site_name, clip.author, clip.published_at].filter(Boolean).join(' · ')}</span>
            {' · '}剪藏于 {fmtTime(clip.created_at)}
            {clip.processing ? <> · {clip.processing === 'clean' ? 'AI 整理' : clip.processing.startsWith('translate') ? 'AI 翻译' : clip.processing}</> : null}
          </p>
          <div className="mt-3 grid gap-2 rounded-lg border border-border p-3 text-sm sm:grid-cols-[5rem_1fr]">
            <span className="muted">状态</span>
            <span>{clip.status === 'inbox' ? '待整理' : clip.status === 'filed' ? '已归类' : '已归档'}</span>
            <span className="muted">主题</span>
            <Select size="sm" aria-label="主题" value={clip.topic_id ?? ''} onValueChange={(v) => void patch({ topicId: v || null })}
              options={[{ value: '', label: '无主题' }, ...topics.map((t) => ({ value: t.id, label: t.name, translateLabel: false }))]} />
            <span className="muted">标签</span>
            <input key={`tags:${clip.tags.join(',')}`} aria-label="标签" placeholder="用逗号分隔" translate="no" className="rounded border border-border bg-background px-2 py-1 text-sm outline-none focus:border-ring"
              defaultValue={clip.tags.join(', ')}
              onBlur={(e) => { const tags = e.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean); if (tags.join(',') !== clip.tags.join(',')) void patch({ tags }) }} />
            {clip.summary && <><span className="muted">简介</span><p translate="no" className="m-0">{clip.summary}</p></>}
            <span className="muted">备注</span>
            <textarea key={`note:${clip.note}`} aria-label="备注" rows={2} translate="no" className="rounded border border-border bg-background px-2 py-1 text-sm outline-none focus:border-ring"
              defaultValue={clip.note} onBlur={(e) => { if (e.target.value !== clip.note) void patch({ note: e.target.value }) }} />
            {clip.usedBy.length > 0 && (
              <>
                <span className="muted">用在</span>
                <span className="flex flex-wrap gap-x-3">{clip.usedBy.map((d) => <a key={d.id} href={`#/d/${d.id}`} translate="no" className="text-link hover:underline">{d.title || '无标题'}</a>)}</span>
              </>
            )}
          </div>
          {headings.length > 1 && (
            <nav aria-label="大纲" className="mt-4 rounded-lg bg-accent/50 px-3 py-2 text-sm">
              {headings.map((h) => (
                <button key={h.id} className="block truncate text-left text-muted-foreground hover:text-foreground" style={{ paddingLeft: `${(Number(h.attrs.level ?? 2) - 1) * 0.75}rem` }}
                  onClick={() => document.getElementById(`clip-b-${h.id}`)?.scrollIntoView({ behavior: 'smooth' })} translate="no">
                  {h.delta.map((r) => r.insert).join('')}
                </button>
              ))}
            </nav>
          )}
          <div translate="no" className="mt-4 select-text" aria-label="资料正文" aria-readonly>
            {clip.blocks.map((b) => (
              <div key={b.id} id={`clip-b-${b.id}`} className={cn('relative', picking && 'cursor-pointer rounded pl-7 hover:bg-accent/50', picked.has(b.id) && 'bg-accent')} onClick={picking ? () => toggle(b.id) : undefined}>
                {picking && <input type="checkbox" aria-label="选择这一段" className="absolute left-1.5 top-2.5" checked={picked.has(b.id)} readOnly />}
                <ClipBlockView block={b} />
              </div>
            ))}
          </div>
        </article>
      </div>
      {importing && (
        <ImportDialog
          target={importing}
          docs={docs ?? []}
          selected={blockIds?.length}
          onClose={() => setImporting(null)}
          onImport={async (mode, docId) => {
            try {
              if (importing === 'new') {
                const doc = await post<DocMeta>(`/library/clips/${id}/to-doc`, { mode, blockIds })
                await reload()
                go({ page: 'doc', id: doc.id })
              } else if (docId) {
                await post(`/docs/${docId}/clips/${id}`, { mode, blockIds })
                notify('已插入到文章末尾')
                void load()
              }
              setImporting(null)
            } catch (e) {
              notify(e instanceof ApiError ? e.message : '导入失败', { error: true })
            }
          }}
        />
      )}
    </div>
  )
}

function ImportDialog({ target, docs, selected, onClose, onImport }: {
  target: 'new' | 'existing'; docs: DocMeta[]; selected?: number; onClose: () => void; onImport: (mode: ImportMode, docId?: string) => Promise<void>
}) {
  const [mode, setMode] = useState<ImportMode>('quote')
  const [docId, setDocId] = useState(docs[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={target === 'new' ? '用资料新建文章' : '插入到文章'} className="max-w-md">
        <p className="muted text-sm">{selected ? `导入选中的 ${selected} 段。` : '导入全文。'}导入后是文章里的普通内容，可以修改，也可以交给 AI 处理；资料本身不变。</p>
        {target === 'existing' && (
          <label className="mt-3 block text-sm">
            <span className="muted mb-1 block text-xs">插入到（文章末尾）</span>
            {docs.length ? <Select aria-label="目标文章" value={docId} onValueChange={setDocId} options={docs.map((d) => ({ value: d.id, label: d.title || '无标题', translateLabel: false }))} />
              : <span className="muted">还没有文章。</span>}
          </label>
        )}
        <fieldset className="mt-3 space-y-1.5 text-sm">
          <legend className="muted mb-1 text-xs">插入方式</legend>
          <label className="flex items-center gap-2"><input type="radio" name="mode" checked={mode === 'quote'} onChange={() => setMode('quote')} />引用块（保留原文样子）</label>
          <label className="flex items-center gap-2"><input type="radio" name="mode" checked={mode === 'plain'} onChange={() => setMode('plain')} />普通段落（直接改写）</label>
        </fieldset>
        <p className="muted mt-2 text-xs">末尾会附上来源链接。</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="default" disabled={busy || (target === 'existing' && !docId)} onClick={async () => { setBusy(true); await onImport(mode, docId); setBusy(false) }}>
            {target === 'new' ? '新建文章' : '插入'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

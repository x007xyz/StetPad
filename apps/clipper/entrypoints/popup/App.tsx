import { blocksToMarkdown, collectImageUrls } from '@stetpad/clip'
import { CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Laptop, Loader2, Settings2, Sparkles, Unplug } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { browser } from 'wxt/browser'
import {
  discoverDesktopUrl,
  exchangePair,
  getMe,
  getModels,
  isUnauthorized,
  listTopics,
  lookupClip,
  requestLocalPair,
  resolveProfile,
} from '../../src/lib/api'
import { autoClipActive } from '../../src/lib/auto-clip'
import { clipOverflowNotice } from '../../src/lib/i18n'
import { extractActiveTab } from '../../src/lib/inject'
import { detectBrowserName, generatePkcePair, parseConnectionCode, randomHex } from '../../src/lib/pkce'
import {
  getPendingPair,
  getPrefs,
  getProfiles,
  removeProfile,
  savePrefs,
  saveProfile,
  setPendingPair,
} from '../../src/lib/storage'
import { AUTO_CLIP_PLATFORMS, type AutoClipPlatform } from '../../src/lib/platforms'
import { CLIP_TYPES } from '../../src/lib/types'
import type {
  BodyMode,
  ClipType,
  ClipperPrefs,
  ClipperProfile,
  ClipSource,
  ExtractedPage,
  LibraryClip,
  ModelItem,
  PreparedClip,
  ProcessOptions,
  SaveClipRequest,
  SaveClipResult,
  TopicItem,
} from '../../src/lib/types'

const LANGS = ['简体中文', '繁體中文', 'English', '日本語', '한국어']
const BODY_MODES: { id: BodyMode; label: string }[] = [
  { id: 'original', label: '原文' },
  { id: 'clean', label: 'AI 整理' },
  { id: 'translate', label: 'AI 翻译' },
]

type Reply<T> = { ok: true; result: T } | { ok: false; error: string; unauthorized?: boolean }
type Saved = Extract<SaveClipResult, { ok: true }> & Pick<PreparedClip, 'uploadedImages' | 'skippedImages'>

function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname
    return host === '127.0.0.1' || host === 'localhost'
  } catch {
    return false
  }
}

const field = 'w-full rounded-lg border border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-xs outline-none focus:border-[var(--ink)]'
const fieldLabel = 'flex flex-col gap-0.5 text-[11px] text-[var(--muted)]'

export function App() {
  const [view, setView] = useState<'loading' | 'connect' | 'clip' | 'done'>('loading')
  const [profiles, setProfiles] = useState<Partial<Record<'local', ClipperProfile>>>({})
  const [desktopDetected, setDesktopDetected] = useState<string | null>(null)
  const [manualCode, setManualCode] = useState('')
  const [showManual, setShowManual] = useState(false)
  const [connBusy, setConnBusy] = useState('')
  const [connError, setConnError] = useState('')

  const [tabId, setTabId] = useState<number | null>(null)
  const [page, setPage] = useState<ExtractedPage | null>(null)
  const [extractError, setExtractError] = useState('')
  const [sourceKind, setSourceKind] = useState<'article' | 'selection'>('article')
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [clipType, setClipType] = useState<ClipType | ''>('')
  const [showPreview, setShowPreview] = useState(false)

  const [topics, setTopics] = useState<TopicItem[]>([])
  const [models, setModels] = useState<ModelItem[]>([])
  const [topicId, setTopicId] = useState('')
  const [localizeImages, setLocalizeImages] = useState(true)
  const [bodyMode, setBodyMode] = useState<BodyMode>('original')
  const [lang, setLang] = useState('简体中文')
  const [wantSummary, setWantSummary] = useState(false)
  const [modelId, setModelId] = useState('')
  const [autoClip, setAutoClip] = useState<Record<string, boolean>>({})

  const [duplicate, setDuplicate] = useState<LibraryClip | null>(null)
  const [prepared, setPrepared] = useState<PreparedClip | null>(null)
  const [summary, setSummary] = useState('')
  const [busy, setBusy] = useState<'' | 'prepare' | 'save'>('')
  const [submitError, setSubmitError] = useState('')
  const [result, setResult] = useState<Saved | null>(null)


  /** The token was revoked or the app's data reset: forget it and pair again. */
  const lostConnection = useCallback(async (message: string) => {
    await removeProfile('local')
    setProfiles({})
    setConnError(message)
    setView('connect')
  }, [])

  const loadWorkspace = useCallback(async (raw: ClipperProfile, savedPrefs: ClipperPrefs, url?: string) => {
    const p = await resolveProfile(raw)
    if (p.baseUrl !== raw.baseUrl) setProfiles((cur) => ({ ...cur, [p.id]: p }))
    const [md, tp, dup] = await Promise.all([getModels(p), listTopics(p), url ? lookupClip(p, url) : Promise.resolve({ clip: null })])
    setModels(md.models)
    setModelId((cur) => cur || savedPrefs.modelId || md.default || md.models[0]?.id || '')
    setTopics(tp.topics)
    setTopicId(tp.topics.some((t) => t.id === savedPrefs.topicId) ? savedPrefs.topicId : '')
    setDuplicate(dup.clip)
  }, [])

  const bootstrap = useCallback(async () => {
    const [profs, pfs, pending, desk] = await Promise.all([
      getProfiles(),
      getPrefs(),
      getPendingPair(),
      discoverDesktopUrl(),
    ])
    setDesktopDetected(desk)
    setLocalizeImages(pfs.localizeImages)
    setBodyMode(pfs.bodyMode)
    setLang(pfs.lang)
    setWantSummary(pfs.summary)
    const active = await Promise.all(AUTO_CLIP_PLATFORMS.map(async (p) => [p.id, await autoClipActive(p, pfs.autoClip)] as const))
    setAutoClip(Object.fromEntries(active))

    // Complete pending PKCE pairing if user already approved in another tab or desktop dialog.
    let updatedProfs = { ...profs }
    if (pending) {
      try {
        const res = await exchangePair(pending.baseUrl, pending.code, pending.verifier)
        if (res.status === 'approved') {
          const bound: ClipperProfile = {
            id: 'local',
            mode: 'local',
            baseUrl: pending.baseUrl,
            token: res.token,
            email: res.user.email,
          }
          await saveProfile(bound)
          await setPendingPair(null)
          updatedProfs = { ...updatedProfs, local: bound }
          await savePrefs({ activeProfile: 'local' })
        }
      } catch {
        // Still pending or expired; user can trigger reconnect.
      }
    }

    setProfiles(updatedProfs)
    if (!updatedProfs.local) {
      setView('connect')
      return
    }
    setView('clip')

    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    let url: string | undefined
    if (tab?.id) {
      setTabId(tab.id)
      try {
        const extracted = await extractActiveTab(tab.id)
        setPage(extracted)
        setTitle(extracted.title)
        setSourceKind(extracted.hasSelection ? 'selection' : 'article')
        url = extracted.url
      } catch (err) {
        setExtractError(err instanceof Error ? err.message : '无法读取当前页面')
      }
    }

    try {
      await loadWorkspace(updatedProfs.local, pfs, url)
    } catch (err) {
      if (isUnauthorized(err)) return lostConnection((err as Error).message)
      setSubmitError(err instanceof Error ? err.message : '连接 Stetpad 失败，请检查服务是否启动')
    }
  }, [loadWorkspace, lostConnection])

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  const connectDesktop = async () => {
    setConnError('')
    setConnBusy('desktop')
    try {
      const runningUrl = (await discoverDesktopUrl()) ?? desktopDetected
      if (runningUrl) {
        const res = await requestLocalPair(runningUrl, detectBrowserName())
        const bound: ClipperProfile = {
          id: 'local',
          mode: 'local',
          baseUrl: runningUrl,
          token: res.token,
          email: res.user.email,
        }
        await saveProfile(bound)
        await savePrefs({ activeProfile: 'local' })
        await bootstrap()
        return
      }
      // Desktop is not currently running: wake via stetpad://pair and poll.
      const { verifier, challenge } = await generatePkcePair()
      const code = randomHex(16)
      const name = detectBrowserName()
      const deep = `stetpad://pair?code=${encodeURIComponent(code)}&challenge=${encodeURIComponent(challenge)}&name=${encodeURIComponent(name)}`
      await browser.tabs.create({ url: deep })
      for (let i = 0; i < 45; i++) {
        const url = await discoverDesktopUrl()
        if (url) {
          await setPendingPair({ baseUrl: url, code, verifier, startedAt: Date.now() })
          const ex = await exchangePair(url, code, verifier).catch(() => ({ status: 'pending' as const }))
          if (ex.status === 'approved') {
            const bound: ClipperProfile = {
              id: 'local',
              mode: 'local',
              baseUrl: url,
              token: ex.token,
              email: ex.user.email,
            }
            await saveProfile(bound)
            await savePrefs({ activeProfile: 'local' })
            await setPendingPair(null)
            await bootstrap()
            return
          }
        }
        await new Promise((r) => setTimeout(r, 1200))
      }
      setConnError('等待桌面端授权超时，请确认 Stetpad 桌面应用已启动并点击“允许连接”。')
    } catch (err) {
      setConnError(err instanceof Error ? err.message : '连接桌面端失败')
    } finally {
      setConnBusy('')
    }
  }

  const connectManual = async () => {
    setConnError('')
    setConnBusy('manual')
    try {
      const parsed = parseConnectionCode(manualCode)
      if (!parsed) throw new Error('连接码格式无效，请在 Stetpad「设置 → 浏览器插件」中重新生成')
      if (!isLocalOrigin(parsed.url)) throw new Error('连接码地址必须是本机 Stetpad 桌面端')
      const candidate: ClipperProfile = {
        id: 'local',
        mode: 'local',
        baseUrl: parsed.url,
        token: parsed.token,
        email: '',
      }
      const me = await getMe(candidate)
      candidate.email = me.user.email
      await saveProfile(candidate)
      await savePrefs({ activeProfile: candidate.id })
      setManualCode('')
      await bootstrap()
    } catch (err) {
      setConnError(err instanceof Error ? err.message : '验证连接码失败')
    } finally {
      setConnBusy('')
    }
  }

  const toggleAutoClip = async (p: AutoClipPlatform, on: boolean) => {
    // Asked for before any other await, while the click still counts as a user gesture.
    const granted = on ? browser.permissions.request({ origins: p.origins }) : Promise.resolve(true)
    const prefs = await getPrefs()
    await savePrefs({ autoClip: { ...prefs.autoClip, [p.id]: on } })
    const ok = await granted
    if (!ok) await savePrefs({ autoClip: { ...prefs.autoClip, [p.id]: false } })
    setAutoClip((cur) => ({ ...cur, [p.id]: on && ok }))
    await browser.runtime.sendMessage({ type: 'stetpad:auto-clip-sync' }).catch(() => undefined)
  }

  const disconnect = async () => {
    await removeProfile('local')
    setProfiles({})
  }

  const activeBlocks = useMemo(() => {
    if (!page) return []
    return sourceKind === 'selection' && page.hasSelection ? page.selectionBlocks : page.articleBlocks
  }, [page, sourceKind])

  const activeMarkdown = useMemo(() => {
    if (!page) return ''
    return sourceKind === 'selection' && page.hasSelection ? page.selectionMarkdown : page.articleMarkdown
  }, [page, sourceKind])

  const imageCount = useMemo(() => collectImageUrls(activeBlocks).length, [activeBlocks])
  const charCount = useMemo(() => activeMarkdown.trim().length, [activeMarkdown])
  const needsAi = bodyMode !== 'original' || wantSummary
  const preview = useMemo(() => (prepared ? blocksToMarkdown(prepared.blocks) : activeMarkdown), [prepared, activeMarkdown])

  // A preview stands for one set of options; changing them asks for a new one.
  useEffect(() => {
    setPrepared(null)
  }, [bodyMode, lang, wantSummary, modelId, sourceKind, localizeImages])

  const source = (): ClipSource | null =>
    page && tabId !== null
      ? {
          tabId,
          title: title.trim() || page.title,
          url: page.url,
          author: page.author,
          siteName: page.siteName,
          publishedAt: page.publishedAt,
          blocks: activeBlocks,
          localizeImages,
        }
      : null

  /** Sends a request to the background script; a lost connection sends the user back to pairing. */
  const call = async <T,>(msg: Record<string, unknown>): Promise<T | null> => {
    const res = (await browser.runtime.sendMessage(msg)) as Reply<T> | undefined
    if (res?.ok) return res.result
    if (res && 'unauthorized' in res && res.unauthorized) {
      await lostConnection(res.error)
      return null
    }
    throw new Error(res?.error || '操作失败')
  }

  const prepare = async (src: ClipSource): Promise<PreparedClip | null> => {
    const options: ProcessOptions = { body: bodyMode, lang, summary: wantSummary, modelId: modelId || undefined }
    await savePrefs({ topicId, localizeImages, bodyMode, lang, summary: wantSummary, modelId })
    const out = await call<PreparedClip>({ type: 'stetpad:prepare', source: src, options })
    if (out) {
      setPrepared(out)
      setSummary(out.summary ?? '')
      if (out.title !== src.title) setTitle(out.title)
    }
    return out
  }

  const runPreview = async () => {
    const src = source()
    if (!src) return
    setBusy('prepare')
    setSubmitError('')
    try {
      await prepare(src)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'AI 处理失败')
    } finally {
      setBusy('')
    }
  }

  const save = async () => {
    const src = source()
    if (!src) return
    setBusy('save')
    setSubmitError('')
    try {
      const ready = prepared ?? (await prepare(src))
      if (!ready) return
      if (!prepared && ready.aiError) return // Show the AI error with the original content first.
      const req: SaveClipRequest = {
        source: src,
        prepared: {
          title: title.trim() || ready.title,
          blocks: ready.blocks,
          summary: wantSummary ? summary.trim() || undefined : undefined,
          processing: ready.processing,
        },
        topicId: topicId || undefined,
        type: clipType || undefined,
        note,
        replace: duplicate?.id,
      }
      await savePrefs({ topicId, localizeImages })
      const res = await call<SaveClipResult>({ type: 'stetpad:save', save: req })
      if (!res) return
      if (!res.ok) {
        setDuplicate(res.duplicate)
        return
      }
      setResult({ ...res, uploadedImages: ready.uploadedImages, skippedImages: ready.skippedImages })
      setDuplicate(null)
      setPrepared(null)
      setView('done')
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy('')
    }
  }

  const openInStetpad = async () => {
    if (!result) return
    await browser.tabs.create({ url: `stetpad://open?clip=${encodeURIComponent(result.clip.id)}` })
  }

  if (view === 'loading') {
    return (
      <div className="flex min-h-[460px] items-center justify-center gap-2 text-[var(--muted)]">
        <Loader2 className="size-4 animate-spin" />
        <span>正在加载 Stetpad…</span>
      </div>
    )
  }

  if (view === 'connect') {
    return (
      <div className="flex flex-col gap-3 p-4">
        <header className="flex items-center justify-between border-b border-[var(--border)] pb-3">
          <div className="flex items-center gap-2">
            <StetpadLogo />
            <div>
              <h1 className="text-sm font-bold leading-tight">连接 Stetpad</h1>
              <p className="text-[11px] text-[var(--muted)]">连接本机 Stetpad 桌面应用后即可剪藏</p>
            </div>
          </div>
          {profiles.local && (
            <button
              type="button"
              onClick={() => void bootstrap()}
              className="rounded-md border border-[var(--border)] bg-[var(--card)] px-2.5 py-1 text-xs hover:bg-[var(--soft)]"
            >
              返回剪藏
            </button>
          )}
        </header>

        {/* Desktop card */}
        <section className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-semibold">
              <Laptop className="size-4" />
              <span>本机桌面端</span>
            </div>
            {profiles.local ? (
              <span className="rounded-full bg-[#e6f4ea] px-2 py-0.5 text-[11px] font-medium text-[var(--ok)]">已连接</span>
            ) : desktopDetected ? (
              <span className="text-[11px] text-[var(--ok)]">运行中</span>
            ) : (
              <span className="text-[11px] text-[var(--muted)]">未运行</span>
            )}
          </div>
          {profiles.local ? (
            <div className="mt-2 flex items-center justify-between text-xs text-[var(--muted)]">
              <span className="truncate">{profiles.local.baseUrl}</span>
              <button
                type="button"
                onClick={() => void disconnect()}
                className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
              >
                <Unplug className="size-3" /> 断开
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!!connBusy}
              onClick={() => void connectDesktop()}
              className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--ink)] px-3 py-1.5 text-xs font-medium text-[var(--paper)] hover:opacity-90"
            >
              {connBusy === 'desktop' ? <Loader2 className="size-3.5 animate-spin" /> : <Laptop className="size-3.5" />}
              <span>{desktopDetected ? '一键连接桌面端' : '唤醒并连接桌面端'}</span>
            </button>
          )}
        </section>

        {profiles.local && (
          <section className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3">
            <div className="font-semibold">自动剪藏</div>
            {AUTO_CLIP_PLATFORMS.map((p) => (
              <label key={p.id} className="mt-2 flex cursor-pointer items-center gap-2 text-xs">
                <input type="checkbox" checked={!!autoClip[p.id]} onChange={(e) => void toggleAutoClip(p, e.target.checked)} />
                <span>在 {p.label} 上收藏帖子时，自动剪藏到资料库</span>
              </label>
            ))}
            <p className="m-0 mt-1.5 text-[11px] text-[var(--muted)]">保存原文，放进上次选的主题。打开时会请求访问该网站的权限。</p>
          </section>
        )}

        {/* Manual fallback */}
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2">
          <button
            type="button"
            onClick={() => setShowManual((v) => !v)}
            className="flex w-full items-center justify-between text-xs font-medium text-[var(--muted)]"
          >
            <span>使用连接码手动绑定（stetpad1:...）</span>
            {showManual ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>
          {showManual && (
            <div className="mt-2 flex gap-1.5">
              <input
                type="text"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                placeholder="粘贴连接码…"
                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--paper)] px-2 py-1 text-xs outline-none focus:border-[var(--ink)]"
              />
              <button
                type="button"
                disabled={!manualCode.trim() || !!connBusy}
                onClick={() => void connectManual()}
                className="rounded-lg border border-[var(--border)] bg-[var(--soft)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--border)]"
              >
                绑定
              </button>
            </div>
          )}
        </div>

        {connError && <p className="m-0 text-xs text-[var(--accent)]">{connError}</p>}
      </div>
    )
  }

  if (view === 'done' && result) {
    const topic = topics.find((t) => t.id === result.clip.topic_id)
    return (
      <div className="flex min-h-[460px] flex-col items-center justify-center gap-3 p-6 text-center">
        <CheckCircle2 className="size-10 text-[var(--ok)]" />
        <h2 className="m-0 text-base font-bold">{result.replaced ? '已覆盖资料库里的这个网页' : '已保存到资料库'}</h2>
        <p className="m-0 text-xs text-[var(--muted)]">
          {topic ? `放在主题“${topic.name}”。` : '资料库里标为未读。'}
          {result.uploadedImages > 0 && `已转存 ${result.uploadedImages} 张图片。`}
          {result.skippedImages > 0 && `${result.skippedImages} 张图片保留原链接。`}
        </p>
        {!!result.omittedBlockCount && (
          <p role="alert" className="m-0 rounded-lg border border-[var(--border)] bg-[var(--soft)] p-2 text-xs text-[var(--ink)]">
            {clipOverflowNotice(result.omittedBlockCount)}
          </p>
        )}
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => window.close()}
            className="rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--soft)]"
          >
            关闭
          </button>
          <button
            type="button"
            onClick={() => void openInStetpad()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
          >
            <span>在 Stetpad 中打开</span>
            <ExternalLink className="size-3.5" />
          </button>
        </div>
      </div>
    )
  }

  const canSubmit = !!page && activeBlocks.length > 0 && !busy
  const seg = (active: boolean) =>
    `rounded-md px-2.5 py-0.5 font-medium ${active ? 'bg-[var(--card)] text-[var(--ink)] shadow-xs' : 'text-[var(--muted)]'}`

  return (
    <div className="flex flex-col gap-2.5 p-3.5">
      <header className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
        <div className="flex items-center gap-2">
          <StetpadLogo />
          <span className="text-sm font-bold tracking-tight">Stetpad 资料库</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setView('connect')}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--card)] px-2 py-0.5 text-[11px] text-[var(--muted)] hover:bg-[var(--soft)]"
            title="管理桌面端连接"
          >
            <Laptop className="size-3" />
            <span>桌面端</span>
          </button>
          <button
            type="button"
            onClick={() => setView('connect')}
            aria-label="连接设置"
            className="rounded-lg p-1 text-[var(--muted)] hover:bg-[var(--soft)] hover:text-[var(--ink)]"
          >
            <Settings2 className="size-4" />
          </button>
        </div>
      </header>

      {extractError ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-4 text-xs text-[var(--accent)]">
          {extractError}
        </div>
      ) : !page ? (
        <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--muted)]">
          <Loader2 className="size-3.5 animate-spin" />
          <span>正在提取网页正文…</span>
        </div>
      ) : (
        <>
          {duplicate && (
            <div role="alert" className="rounded-lg border border-[var(--border)] bg-[var(--soft)] p-2 text-xs text-[var(--ink)]">
              <p className="m-0 font-medium">资料库里已经有这个网页</p>
              <p className="m-0 mt-0.5 text-[var(--muted)]">
                “{duplicate.title}”。保存会用这次的内容覆盖它的正文和标题，备注、主题、类型、阅读状态和引用记录保留。
              </p>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <div className="flex rounded-lg border border-[var(--border)] bg-[var(--soft)] p-0.5 text-xs">
              <button type="button" onClick={() => setSourceKind('article')} className={seg(sourceKind === 'article')}>
                智能正文 ({page.articleBlocks.length})
              </button>
              <button type="button" disabled={!page.hasSelection} onClick={() => setSourceKind('selection')} className={seg(sourceKind === 'selection')}>
                当前选区 ({page.selectionBlocks.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowPreview((v) => !v)}
              className="text-[11px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline"
            >
              {showPreview ? '收起预览' : `${charCount} 字 · ${imageCount} 图`}
            </button>
          </div>

          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="资料标题"
            aria-label="资料标题"
            className={`${field} py-1.5 font-semibold`}
          />

          <div className="flex items-center gap-2">
            <div className="flex rounded-lg border border-[var(--border)] bg-[var(--soft)] p-0.5 text-xs" role="group" aria-label="正文">
              {BODY_MODES.map((m) => (
                <button key={m.id} type="button" aria-pressed={bodyMode === m.id} onClick={() => setBodyMode(m.id)} className={seg(bodyMode === m.id)}>
                  {m.label}
                </button>
              ))}
            </div>
            {bodyMode === 'translate' && (
              <select aria-label="翻译成" value={lang} onChange={(e) => setLang(e.target.value)} className={`${field} w-auto`}>
                {LANGS.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
            )}
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" checked={wantSummary} onChange={(e) => setWantSummary(e.target.checked)} />
            <span>AI 生成简介</span>
          </label>
          {needsAi && (
            <label className={fieldLabel}>
              <span>模型</span>
              <select value={modelId} onChange={(e) => setModelId(e.target.value)} className={field}>
                {models.length === 0 && <option value="">没有可用的模型，请先在桌面端设置里配置密钥</option>}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </label>
          )}

          {prepared?.aiError && (
            <p role="alert" className="m-0 rounded-lg border border-[var(--border)] bg-[var(--soft)] p-2 text-xs text-[var(--ink)]">
              <span className="font-medium">AI 处理失败，可以先保存原文</span>
              <br />
              {prepared.aiError}
            </p>
          )}
          {prepared && !prepared.aiError && needsAi && (
            <p className="m-0 text-[11px] text-[var(--muted)]">已生成 AI 结果，下面是预览，确认后再保存。</p>
          )}
          {(wantSummary || summary) && prepared && (
            <label className={fieldLabel}>
              <span>简介</span>
              <textarea value={summary} onChange={(e) => setSummary(e.target.value)} rows={3} className={field} />
            </label>
          )}
          {(showPreview || (prepared && needsAi)) && (
            <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border)] bg-[var(--card)] p-2 font-sans text-[11px] text-[var(--muted)]">
              {preview.slice(0, 3000)}
            </pre>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className={fieldLabel}>
              <span>主题</span>
              <select value={topicId} onChange={(e) => setTopicId(e.target.value)} className={field}>
                <option value="">无主题</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </label>
            <label className={fieldLabel}>
              <span>类型</span>
              <select value={clipType} onChange={(e) => setClipType(e.target.value as ClipType | '')} className={field}>
                <option value="">自动识别</option>
                {CLIP_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </label>
          </div>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="备注（可选）"
            aria-label="备注"
            className={field}
          />
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" checked={localizeImages} onChange={(e) => setLocalizeImages(e.target.checked)} />
            <span>把图片保存到本机</span>
          </label>

          {submitError && <p role="alert" className="m-0 text-xs text-[var(--accent)]">{submitError}</p>}

          <div className="flex gap-2">
            {duplicate && (
              <button
                type="button"
                onClick={() => window.close()}
                className="rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-xs font-medium hover:bg-[var(--soft)]"
              >
                取消
              </button>
            )}
            {needsAi && !prepared ? (
              <button
                type="button"
                disabled={!canSubmit || models.length === 0}
                onClick={() => void runPreview()}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {busy === 'prepare' ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                <span>{busy === 'prepare' ? 'AI 处理中…' : 'AI 处理并预览'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void save()}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {busy === 'save' && <Loader2 className="size-3.5 animate-spin" />}
                <span>{duplicate ? '覆盖已有资料' : prepared?.aiError ? '保存原文到资料库' : '保存到资料库'}</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function StetpadLogo() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect width="24" height="24" rx="6" fill="#2A251F" />
      <rect x="6" y="6.5" width="9" height="1.8" rx="0.9" fill="#FBF6EC" />
      <rect x="6" y="11" width="11" height="1.8" rx="0.9" fill="#D63F2A" />
      <rect x="6" y="15.5" width="7.5" height="1.8" rx="0.9" fill="#FBF6EC" />
      <path d="M18.5 13.5L19.4 16L21.9 16.9L19.4 17.8L18.5 20.3L17.6 17.8L15.1 16.9L17.6 16L18.5 13.5Z" fill="#D63F2A" />
    </svg>
  )
}

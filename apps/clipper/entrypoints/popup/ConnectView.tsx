import { ChevronDown, ChevronRight, Laptop, Loader2, Unplug } from 'lucide-react'
import { AUTO_CLIP_PLATFORMS, type AutoClipPlatform } from '../../src/lib/platforms'
import type { ClipperProfile } from '../../src/lib/types'
import { StetpadLogo } from './StetpadLogo'

/** Pairing with the desktop app, the auto-clip switches, and the manual connection-code fallback. */
export function ConnectView({
  profile,
  desktopDetected,
  connBusy,
  connError,
  autoClip,
  showManual,
  manualCode,
  onBack,
  onDisconnect,
  onConnectDesktop,
  onToggleAutoClip,
  onToggleManual,
  onManualCode,
  onConnectManual,
}: {
  profile: ClipperProfile | undefined
  desktopDetected: string | null
  connBusy: string
  connError: string
  autoClip: Record<string, boolean>
  showManual: boolean
  manualCode: string
  onBack: () => void
  onDisconnect: () => void
  onConnectDesktop: () => void
  onToggleAutoClip: (p: AutoClipPlatform, on: boolean) => void
  onToggleManual: () => void
  onManualCode: (code: string) => void
  onConnectManual: () => void
}) {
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
      {profile && (
        <button
          type="button"
          onClick={onBack}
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
        {profile ? (
          <span className="rounded-full bg-[#e6f4ea] px-2 py-0.5 text-[11px] font-medium text-[var(--ok)]">已连接</span>
        ) : desktopDetected ? (
          <span className="text-[11px] text-[var(--ok)]">运行中</span>
        ) : (
          <span className="text-[11px] text-[var(--muted)]">未运行</span>
        )}
      </div>
      {profile ? (
        <div className="mt-2 flex items-center justify-between text-xs text-[var(--muted)]">
          <span className="truncate">{profile.baseUrl}</span>
          <button
            type="button"
            onClick={onDisconnect}
            className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
          >
            <Unplug className="size-3" /> 断开
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={!!connBusy}
          onClick={onConnectDesktop}
          className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--ink)] px-3 py-1.5 text-xs font-medium text-[var(--paper)] hover:opacity-90"
        >
          {connBusy === 'desktop' ? <Loader2 className="size-3.5 animate-spin" /> : <Laptop className="size-3.5" />}
          <span>{desktopDetected ? '一键连接桌面端' : '唤醒并连接桌面端'}</span>
        </button>
      )}
    </section>

    {profile && (
      <section className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3">
        <div className="font-semibold">自动剪藏</div>
        {AUTO_CLIP_PLATFORMS.map((p) => (
          <label key={p.id} className="mt-2 flex cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" checked={!!autoClip[p.id]} onChange={(e) => onToggleAutoClip(p, e.target.checked)} />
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
        onClick={onToggleManual}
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
            onChange={(e) => onManualCode(e.target.value)}
            placeholder="粘贴连接码…"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--paper)] px-2 py-1 text-xs outline-none focus:border-[var(--ink)]"
          />
          <button
            type="button"
            disabled={!manualCode.trim() || !!connBusy}
            onClick={onConnectManual}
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

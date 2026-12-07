import { CheckCircle2, ExternalLink } from 'lucide-react'
import { clipOverflowNotice } from '../../src/lib/i18n'
import type { TopicItem } from '../../src/lib/types'
import type { Saved } from './types'

/** Confirmation after a clip is saved. */
export function DoneView({ result, topic, onOpen }: { result: Saved; topic: TopicItem | undefined; onOpen: () => void }) {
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
        onClick={onOpen}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
      >
        <span>在 Stetpad 中打开</span>
        <ExternalLink className="size-3.5" />
      </button>
    </div>
  </div>
  )
}

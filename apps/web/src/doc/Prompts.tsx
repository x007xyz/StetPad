import type { LinkPromptState, UploadProgress } from './types'

/** Offers to turn a pasted link into a link card. */
export function LinkPrompt({ prompt, onConvert, onDismiss }: { prompt: LinkPromptState; onConvert: () => void; onDismiss: () => void }) {
  return (
    <div className="link-prompt" role="dialog" aria-label="转为链接卡片" style={{ left: Math.min(prompt.x, window.innerWidth - 260), top: prompt.y }}>
      <span>{prompt.error || (prompt.busy ? '正在生成卡片…' : '转为链接卡片？')}</span>
      <button type="button" disabled={prompt.busy} onClick={onConvert}>转换</button>
      <button type="button" disabled={prompt.busy} onClick={onDismiss}>忽略</button>
    </div>
  )
}

/** Progress of the running video or attachment uploads. */
export function UploadPill({ upload, onCancel }: { upload: UploadProgress; onCancel: () => void }) {
  return (
    <div className="upload-pill" role="status">
      <span>{`上传${upload.kind === 'video' ? '视频' : '附件'} ${upload.name} · ${Math.round(upload.fraction * 100)}%${upload.total > 1 ? `（${upload.index}/${upload.total}）` : ''}`}</span>
      <button type="button" onClick={onCancel}>取消</button>
    </div>
  )
}

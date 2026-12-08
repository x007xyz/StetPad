import type { Editor } from '@tiptap/core'
import { Bold as BoldIcon, ChevronDown, Code as CodeIcon, Highlighter, Italic as ItalicIcon, MessageSquare, MessageSquarePlus, NotebookPen, PenLine, Sigma, Sparkles, Strikethrough, Underline as UnderlineIcon } from 'lucide-react'
import { Tip } from '../components/ui/tooltip'
import { MentionInput } from '../MentionInput'
import type { BubbleState } from './types'

/** The bubble over a text selection: formatting, comment, footnote and AI actions. */
export function SelectionBubble({
  bubble,
  setBubble,
  editor,
  custom,
  setCustom,
  fnNote,
  setFnNote,
  presets,
  running,
  onComment,
  onFootnote,
  onRunAi,
  onAddToChat,
}: {
  bubble: BubbleState
  setBubble: (b: BubbleState | null) => void
  editor: Editor | null
  custom: string
  setCustom: (text: string) => void
  fnNote: string
  setFnNote: (text: string) => void
  presets: { id: string; label: string }[]
  running: boolean
  onComment: (text: string) => void
  onFootnote: (note: string) => void
  onRunAi: (preset: string | undefined, instruction: string, title: string) => void
  onAddToChat: () => void
}) {
  return (
    <div className="bubble" style={{ left: bubble.x, top: bubble.y }} onMouseDown={(e) => (e.target as HTMLElement).tagName !== 'INPUT' && e.preventDefault()}>
      {bubble.commenting ? (
        <form className="row" onSubmit={(e) => { e.preventDefault(); onComment(custom) }}>
          <MentionInput autoFocus value={custom} placeholder="写下评论，@ 可提及他人或 AI" aria-label="评论" onChange={setCustom} onKeyDown={(e) => e.key === 'Escape' && setBubble(null)} onBlur={() => !custom && setBubble(null)} />
          <button className="primary" disabled={!custom.trim()}>评论</button>
        </form>
      ) : bubble.footnote ? (
        <form className="row" onSubmit={(e) => { e.preventDefault(); onFootnote(fnNote) }}>
          <input autoFocus value={fnNote} placeholder="脚注内容" aria-label="脚注内容" onChange={(e) => setFnNote(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setBubble(null)} onBlur={() => !fnNote && setBubble(null)} />
          <button className="primary" disabled={!fnNote.trim()}>添加脚注</button>
        </form>
      ) : bubble.custom ? (
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (custom.trim()) onRunAi(undefined, custom.trim(), custom.trim()) }}>
          <input autoFocus value={custom} placeholder="告诉 AI 怎么改选中的内容" onChange={(e) => setCustom(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setBubble(null)} onBlur={() => !custom && setBubble(null)} />
          <button className="primary" disabled={!custom.trim() || running}>发送</button>
        </form>
      ) : (
        <>
          {([['bold', '加粗', '⌘B', BoldIcon], ['italic', '斜体', '⌘I', ItalicIcon], ['underline', '下划线', '⌘U', UnderlineIcon], ['strike', '删除线', '⌘⇧S', Strikethrough], ['code', '行内代码', '⌘E', CodeIcon], ['highlight', '高亮', '⌘⇧H', Highlighter]] as const).map(([mark, label, keys, Icon]) => (
            <Tip key={mark} text={`${label} ${keys}`} side="top">
              <button className="ico" aria-label={label} aria-pressed={editor?.isActive(mark) ?? false} onClick={() => editor?.chain().focus().toggleMark(mark).run()}><Icon /></button>
            </Tip>
          ))}
          <span className="sep" />
          <Tip text="行内公式" side="top">
            <button className="ico" aria-label="行内公式" aria-pressed={editor?.isActive('math') ?? false} onClick={() => editor?.chain().focus().toggleMark('math').run()}><Sigma /></button>
          </Tip>
          <Tip text="评论" side="top">
            <button className="ico" aria-label="评论" onClick={() => setBubble({ ...bubble, commenting: true })}><MessageSquare /></button>
          </Tip>
          <Tip text="添加脚注 ⌘⌥F" side="top">
            <button className="ico" aria-label="添加脚注" disabled={editor?.isActive('footnote') ?? false} onClick={() => { setFnNote(''); setBubble({ ...bubble, footnote: true }) }}><NotebookPen /></button>
          </Tip>
          <Tip text="加入 AI 对话" side="top">
            <button className="ico" aria-label="加入 AI 对话" onClick={onAddToChat}><MessageSquarePlus /></button>
          </Tip>
          <Tip text="让 AI 修改选中的内容" side="top">
            <button className="ai-trigger" aria-label="AI 修改" aria-expanded={!!bubble.ai} aria-pressed={!!bubble.ai} disabled={running} onClick={() => setBubble({ ...bubble, ai: !bubble.ai })}><Sparkles /><span>AI</span><ChevronDown className="chev" /></button>
          </Tip>
          {bubble.ai && (
            <div className="bubble-ai" role="menu" aria-label="AI 修改">
              {presets.filter((p) => p.id !== 'continue').map((p) => (
                <button key={p.id} role="menuitem" onClick={() => onRunAi(p.id, '', p.label)}>{p.label}</button>
              ))}
              <span className="bubble-ai-sep" />
              <button role="menuitem" onClick={() => setBubble({ ...bubble, ai: false, custom: true })}><PenLine />自定义指令…</button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

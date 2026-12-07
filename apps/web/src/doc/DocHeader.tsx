import type * as Y from 'yjs'
import { projectBlocks } from '@stetpad/crdt'
import { AlignLeft, ChevronDown, ChevronUp, Columns2, Download, Ellipsis, FilePenLine, ListChecks, ListTree, MessageSquare, type Sparkles } from 'lucide-react'
import { Button } from '../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { Tip } from '../components/ui/tooltip'
import { isImeComposing } from '../lib/keyboard'
import { cn } from '../lib/utils'
import { VersionsMenu } from '../panels/Versions'
import { SidebarToggle } from '../Shell'
import type { ExportFormat, ExportWhich, SyncStatus, Tab, View } from './types'

/** The document toolbar: title, sync state, editing tools, export and the side-panel toggles. */
export function DocHeader({
  docId,
  ydoc,
  title,
  onRename,
  status,
  view,
  onView,
  tracking,
  onToggleTracking,
  changeCount,
  onJump,
  versionsKey,
  onExport,
  narrow,
  tocPinned,
  onTocPinned,
  panelOpen,
  tab,
  unresolved,
  onClosePanel,
  onShowTab,
}: {
  docId: string
  ydoc: Y.Doc
  title: string | undefined
  onRename: (input: HTMLInputElement) => void
  status: SyncStatus
  view: View
  onView: (v: View) => void
  tracking: boolean
  onToggleTracking: () => void
  changeCount: number
  onJump: (dir: 1 | -1) => void
  versionsKey: number
  onExport: (format: ExportFormat, which: ExportWhich) => Promise<void>
  narrow: boolean
  tocPinned: boolean
  onTocPinned: (pinned: boolean) => void
  panelOpen: boolean
  tab: Tab
  unresolved: number
  onClosePanel: () => void
  onShowTab: (t: Tab) => void
}) {
  const panelButtons: [Tab, string, typeof Sparkles, number | boolean][] = [['changes', '修订', ListChecks, changeCount], ['comments', '评论', MessageSquare, unresolved]]
  const exportItems: [string, ExportFormat, ExportWhich, boolean][] = [
    [`Markdown${changeCount ? '（按修改稿）' : ''}`, 'md', 'revised', true],
    ['Markdown（按原文）', 'md', 'original', changeCount > 0],
    [`HTML${changeCount ? '（按修改稿）' : ''}`, 'html', 'revised', true],
    ['HTML（按原文）', 'html', 'original', changeCount > 0],
    [`Word${changeCount ? '（按修改稿）' : ''}`, 'docx', 'revised', true],
    ['Word（按原文）', 'docx', 'original', changeCount > 0],
    [`PDF（打印）${changeCount ? '（按修改稿）' : ''}`, 'pdf', 'revised', true],
    ['文档包（含图片、视频和全部版本）', 'package', 'revised', true],
  ]

  return (
  <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-background px-3 py-1.5">
    {/* Left: where am I */}
    <SidebarToggle />
    <input className="min-w-0 flex-1 basis-40 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-semibold outline-none hover:bg-accent focus:border-ring focus:bg-background" aria-label="文档标题" defaultValue={title ?? ''} key={title} onBlur={(e) => onRename(e.currentTarget)} onKeyDown={(e) => e.key === 'Enter' && !isImeComposing(e.nativeEvent) && e.currentTarget.blur()} />
    <span className={`sync flex items-center gap-1.5 text-xs text-muted-foreground ${status}`}>
      <span aria-hidden className={cn('size-1.5 rounded-full', status === 'connected' ? 'bg-emerald-500' : status === 'connecting' ? 'bg-amber-400' : 'bg-orange-500')} />
      <span role="status" className="max-sm:sr-only">{status === 'connected' ? '已同步' : status === 'connecting' ? '连接中…' : '离线，修改已保存在本机'}</span>
    </span>

    {/* Edit tools */}
    <span aria-hidden className="mx-0.5 h-4 w-px bg-border max-sm:hidden" />
    <div role="group" aria-label="编辑工具" className="flex items-center gap-1.5 max-sm:order-last">
      <div role="group" aria-label="视图" className="flex gap-0.5 rounded-lg bg-secondary p-0.5">
        {([['inline', '行内修订', AlignLeft], ['side', '左右对比', Columns2]] as const).map(([v, label, Icon]) => (
          <Tip key={v} text={label}>
            <Button variant="ghost" size="icon" className={'size-7 ' + (view === v ? 'bg-background shadow-sm' : 'text-muted-foreground')} aria-label={label} aria-pressed={view === v} onClick={() => onView(v)}>
              <Icon />
            </Button>
          </Tip>
        ))}
      </div>
      <Tip text={tracking ? '修订模式已开启：你的修改会记为修订，确认后才生效' : '修订模式已关闭：直接修改正文。点击开启后修改会留痕'}>
        {/* span so the tip still shows when the button is disabled */}
        <span className="inline-flex">
          <Button
            variant="ghost"
            size="icon"
            className={cn('size-7', tracking ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary' : 'text-muted-foreground')}
            aria-label="修订模式"
            aria-pressed={tracking}
            onClick={onToggleTracking}
          >
            <FilePenLine />
          </Button>
        </span>
      </Tip>
      {changeCount > 0 && (
        <span className="flex items-center">
          <Tip text="上一处修订"><Button variant="ghost" size="icon" className="size-7" onClick={() => onJump(-1)} aria-label="上一处修订"><ChevronUp /></Button></Tip>
          <Tip text="下一处修订"><Button variant="ghost" size="icon" className="size-7" onClick={() => onJump(1)} aria-label="下一处修订"><ChevronDown /></Button></Tip>
        </span>
      )}
    </div>

    {/* Document actions: wide screens get icon buttons, narrow ones a "更多" menu */}
    <span aria-hidden className="mx-0.5 h-4 w-px bg-border max-sm:hidden" />
    <div role="group" aria-label="文档操作" className="flex items-center gap-0.5">
      <VersionsMenu docId={docId} refreshKey={versionsKey} current={() => projectBlocks(ydoc, 'revised')} />
      <DropdownMenu>
        <Tip text="导出"><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="size-7 text-muted-foreground max-sm:hidden" aria-label="导出"><Download /></Button></DropdownMenuTrigger></Tip>
        <DropdownMenuContent align="end">
          {exportItems.filter(([, , , show]) => show).map(([label, f, which]) => (
            <DropdownMenuItem key={label} onSelect={() => void onExport(f, which)}>{label}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="size-7 text-muted-foreground sm:hidden" aria-label="更多"><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {exportItems.filter(([, , , show]) => show).map(([label, f, which]) => (
            <DropdownMenuItem key={label} onSelect={() => void onExport(f, which)}>导出 {label}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>

    {/* Side panels */}
    <span aria-hidden className="mx-0.5 h-4 w-px bg-border max-sm:hidden" />
    <div role="group" aria-label="侧边面板" className="flex items-center gap-0.5">
      {!narrow && (
        <Tip text={tocPinned ? '目录：一直显示（点击改为悬停显示）' : '目录：悬停显示（点击改为一直显示）'}>
          <Button variant="ghost" size="icon" className={'size-7 ' + (tocPinned ? 'bg-secondary' : 'text-muted-foreground')} aria-label="目录" aria-pressed={tocPinned} onClick={() => onTocPinned(!tocPinned)}>
            <ListTree />
          </Button>
        </Tip>
      )}
      {panelButtons.map(([t, label, Icon, badge]) => {
        const active = panelOpen && tab === t
        return (
          <Tip key={t} text={active ? `收起${label}` : label}>
            <Button variant="ghost" size="icon" className={'relative size-7 ' + (active ? 'bg-secondary' : 'text-muted-foreground')} aria-label={label} aria-pressed={active} onClick={() => (active ? onClosePanel() : onShowTab(t))}>
              <Icon />
              {badge === true && <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary" />}
              {typeof badge === 'number' && badge > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] leading-4 text-primary-foreground">{badge}</span>}
            </Button>
          </Tip>
        )
      })}
    </div>
  </header>
  )
}

import { useEffect, useState } from 'react'
import { api, post } from '../api'
import { Button } from '../components/ui/button'

interface StorageInfo { bytes: number; freeBytes: number }

const mb = (n: number): string => (n / 1048576).toFixed(1)

/** The 数据 section of Settings: database size and compaction. */
export function StorageSection() {
  const [info, setInfo] = useState<StorageInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    api<StorageInfo>('/storage').then((r) => typeof r.bytes === 'number' && setInfo(r)).catch(() => setInfo(null))
  }, [])
  const compact = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      setInfo(await post<StorageInfo>('/storage/compact'))
    } catch (err) {
      setError(err instanceof Error ? err.message : '压缩失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  if (!info) return null
  return (
    <>
      <h3 className="sect">数据</h3>
      <p className="muted small">{`数据库 ${mb(info.bytes)} MB，其中 ${mb(info.freeBytes)} MB 是删除内容后留下的空闲空间。压缩会把它还给磁盘，文档多时可能需要几秒。`}</p>
      <div className="row">
        <Button disabled={busy || info.freeBytes === 0} onClick={() => void compact()}>{busy ? '正在压缩…' : '压缩数据库'}</Button>
        {error && <span className="error">{error}</span>}
      </div>
    </>
  )
}

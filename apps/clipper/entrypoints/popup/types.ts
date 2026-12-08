import type { PreparedClip, SaveClipResult } from '../../src/lib/types'

/** A saved clip together with how its images were handled. */
export type Saved = Extract<SaveClipResult, { ok: true }> & Pick<PreparedClip, 'uploadedImages' | 'skippedImages'>

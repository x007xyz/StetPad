import Defuddle from 'defuddle'

type DefuddleResult = ReturnType<Defuddle['parse']>

/**
 * Runs Defuddle but keeps the inline image that matches og:image. Defuddle drops that image from the
 * content and only reports it as metadata, which the clip would otherwise lose.
 */
export function parseArticle(doc: Document, url: string): DefuddleResult {
  const defuddle = new Defuddle(doc, { url })
  ;(defuddle as unknown as { _removeCoverImage: () => undefined })._removeCoverImage = () => undefined
  return defuddle.parse()
}

import { memo } from 'react'

export type TextLinks = {onTag?: (tag: string) => void; onMention: (handle: string) => void}
const token = /(?<![\w#@])(#\w{1,64}|@\w{3,30})(?!\w)/g

export default memo(function PostText({text, onTag, onMention}: TextLinks & {text: string}) {
  const parts = []
  let end = 0
  for (const match of text.matchAll(token)) {
    const value = match[0]
    if (value[0] === "#" && !onTag) continue
    parts.push(text.slice(end, match.index), <button type="button" key={match.index} className="post-token"
      onClick={() => (value[0] === '#' ? onTag : onMention)?.(value.slice(1).toLowerCase())}>{value}</button>)
    end = match.index + value.length
  }
  return <>{parts}{text.slice(end)}</>
})

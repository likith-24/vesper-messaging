import {useLayoutEffect, useRef, useState} from 'react'
import data from 'emojibase-data/en/compact.json'

const categories = ['Faces', 'People', 'Animals', 'Food', 'Travel', 'Activities', 'Objects', 'Symbols', 'Flags', 'Hearts']
const groups = [0, 1, 3, 4, 5, 6, 7, 8, 9]
const emojis = data.flatMap(item => item.group === undefined || item.group === 2 ? [] :
  [item, ...(item.skins ?? [])])
const pageSize = 56

export default function EmojiTray({choose, back}: {choose: (emoji: string) => void; back?: () => void}) {
  const [group,setGroup] = useState(0)
  const [query,setQuery] = useState('')
  const [page,setPage] = useState(0)
  const picker = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { picker.current?.focus({preventScroll:true}) }, [])
  const term = query.trim().toLowerCase()
  const matches = emojis.filter(item => term ? item.label.includes(term) || item.unicode === term :
    group === 9 ? item.label.includes('heart') : item.group === groups[group])
  const offset = page * pageSize
  return <div className="chat-emoji-tray" ref={picker} tabIndex={-1}>
    <div className="chat-emoji-search">
      <input type="search" aria-label="Search emojis" placeholder="Search emojis" value={query} onChange={event => {
        setQuery(event.currentTarget.value); setPage(0)
      }}/>
      {back && <button type="button" onClick={back} aria-label="Back from emojis">←</button>}
    </div>
    {!term && <div className="chat-emoji-tabs" role="group" aria-label="Emoji categories">
      {categories.map((name,index) => <button key={name} type="button" aria-pressed={index === group}
        onClick={() => { setGroup(index); setPage(0) }}>{name}</button>)}
    </div>}
    <div className="chat-emoji-grid" key={group + ':' + page + ':' + term}>
      {matches.slice(offset,offset+pageSize).map(({unicode,label}) => <button key={unicode} type="button" title={label}
        onPointerDown={event => { if (event.pointerType === 'mouse') event.preventDefault() }}
        onClick={() => choose(unicode)}>{unicode}</button>)}
    </div>
    {!matches.length && <p role="status">No matching emojis</p>}
    {matches.length > pageSize && <div className="chat-emoji-pages">
      <button type="button" aria-label="Previous emojis" disabled={!page} onClick={() => setPage(page-1)}>←</button>
      <span>{page+1} / {Math.ceil(matches.length/pageSize)}</span>
      <button type="button" aria-label="Next emojis" disabled={offset+pageSize>=matches.length} onClick={() => setPage(page+1)}>→</button>
    </div>}
  </div>
}

export const quickReactions = ['❤️', '😂', '😮', '😢', '👏', '🔥']
const emoji = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}][\p{Emoji_Presentation}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\u{e0020}-\u{e007f}]*|[#*0-9]\ufe0f?\u20e3)$/u
const graphemes = new Intl.Segmenter(undefined,{granularity:'grapheme'})

export const isReaction = (value: string) =>
  value.length <= 32 && emoji.test(value) && graphemes.segment(value)[Symbol.iterator]().next().value?.segment === value

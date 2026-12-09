export type MentionCategory = '机器' | '凭证' | 'Skills' | '文档';
export type Mention = { id: string; name: string; category: MentionCategory };
export function mentionQuery(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  const query = match?.[1];
  return query !== undefined ? { start: caret - query.length - 1, end: caret, query } : null;
}
export function insertMention(text: string, range: { start: number; end: number }, item: Mention) {
  const token = `@[${item.category}:${item.name}](id:${item.id}) `;
  return { text: text.slice(0, range.start) + token + text.slice(range.end), caret: range.start + token.length };
}
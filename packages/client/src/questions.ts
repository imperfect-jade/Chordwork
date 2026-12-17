import type { Questions, Turn } from '@chordwork/contracts';
export type QuestionCard = NonNullable<Turn['questions']>[number];
export type Answer = { id: string; ids: string[]; text: string };
export function pendingQuestion(turn?: Turn) {
  const q = turn?.questions?.at(-1);
  return turn?.status === 'running' && !q?.response ? q : undefined;
}
export function emptyAnswers(items: Questions): Answer[] {
  return items.map(({ id }) => ({ id, ids: [], text: '' }));
}
export function answered(a?: Answer) {
  return !!a && !!(a.ids.length || a.text.trim());
}
export function answerText(q: Questions[number], a?: Answer) {
  if (!a || !answered(a)) return '尚未回答';
  return [
    q.choices
      .filter((c) => a.ids.includes(c.id))
      .map((c) => c.label)
      .join('、'),
    a.text.trim() ? a.text : '',
  ]
    .filter(Boolean)
    .join('\n');
}

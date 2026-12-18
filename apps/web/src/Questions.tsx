import {
  type Answer,
  answered,
  answerText,
  emptyAnswers,
  type QuestionCard,
  type Questions,
} from '@chordwork/client';
import { useEffect, useState } from 'react';
import './questions.css';

function Summary({
  items,
  answers,
  edit,
}: {
  items: Questions;
  answers: Answer[] | undefined;
  edit?: (index: number) => void;
}) {
  return (
    <>
      {items.map((q, i) => {
        const a = answers?.find((x) => x.id === q.id);
        return (
          <div className="questionRow" key={q.id}>
            {edit && (
              <button type="button" onClick={() => edit(i)}>
                {a && answered(a) ? '修改' : '去回答'}
              </button>
            )}
            <div className="questionLabel">{q.title}</div>
            {answers && <p>{answerText(q, a)}</p>}
          </div>
        );
      })}
    </>
  );
}

export function QuestionHistory({ card, paused }: { card: QuestionCard; paused: boolean }) {
  const { response, items } = card;
  const answers = response && 'answers' in response ? response.answers : undefined;
  return (
    <>
      <details className="questionRecord" open={!!answers || paused}>
        <summary>
          {items.length} 个问题 ·{' '}
          {answers
            ? '已提交答案'
            : response
              ? '已在对话中回复'
              : paused
                ? '请在下一轮回复'
                : '已关闭'}
        </summary>
        {paused ? (
          items.map((item) => (
            <div className="questionRow" key={item.id}>
              <strong>{item.title}</strong>
              {item.choices.map((c) => (
                <div key={c.id}>
                  {c.label}
                  {c.hint && ` · ${c.hint}`}
                </div>
              ))}
            </div>
          ))
        ) : (
          <Summary items={items} answers={answers} />
        )}
      </details>
      {response && 'message' in response && <div className="user">{response.message}</div>}
    </>
  );
}

function WaitTime({ card }: { card: QuestionCard }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (card.askedAt === undefined || card.deadline === undefined) return null;
  const elapsed = Math.max(0, Math.floor((now - card.askedAt) / 1000));
  return (
    <small className="waitDuration">
      已等 {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')} · 满{' '}
      {(card.deadline - card.askedAt) / 60000} 分钟将收尾暂停
    </small>
  );
}

export function QuestionsPanel({
  card,
  disabled,
  submit,
}: {
  card: QuestionCard;
  disabled: boolean;
  submit: (answers: Answer[]) => void;
}) {
  const { items } = card;
  const [index, select] = useState(0);
  const [answers, set] = useState(() => emptyAnswers(items));
  const q = items[index];
  const a = answers[index];
  const count = answers.filter(answered).length;
  const final = !q || items.length === 1;
  function update(change: Partial<Answer>) {
    set((old) => old.map((v, i) => (i === index ? { ...v, ...change } : v)));
  }
  return (
    <section className="questions" aria-label="待回答的问题">
      <div className="cardTop">
        {items.length > 1 && (
          <div className="tabs">
            {items.map((item, i) => (
              <button
                type="button"
                key={item.id}
                title={item.title}
                aria-current={index === i}
                onClick={() => select(i)}
              >
                {answered(answers[i]) ? '✓' : i + 1} {item.short ?? '问题'}
              </button>
            ))}
            <button type="button" aria-current={!q} onClick={() => select(items.length)}>
              核对
            </button>
          </div>
        )}
        <span className="progress" role="status">
          已答 {count} / {items.length}
        </span>
      </div>
      <div className="panel" key={index}>
        {q && a ? (
          <>
            <div className="meta">
              <h2 id="questionTitle">{q.title}</h2>
              <span className="tag">
                {!q.choices.length ? '自填' : q.multi ? '可多选' : '单选'}
              </span>
              {!!a.ids.length && (
                <button type="button" className="clear" onClick={() => update({ ids: [] })}>
                  清除选择
                </button>
              )}
            </div>
            <fieldset aria-labelledby="questionTitle">
              {q.choices.map((c) => (
                <label className="choice" key={c.id}>
                  <input
                    type={q.multi ? 'checkbox' : 'radio'}
                    name="questionChoice"
                    checked={a.ids.includes(c.id)}
                    disabled={disabled}
                    onChange={(e) =>
                      update({
                        ids: !e.target.checked
                          ? a.ids.filter((id) => id !== c.id)
                          : q.multi
                            ? [...a.ids, c.id]
                            : [c.id],
                      })
                    }
                  />
                  <span>{c.label}</span>
                  {c.recommended && <span className="tag">推荐</span>}
                  {c.hint && <small>{c.hint}</small>}
                </label>
              ))}
            </fieldset>
            <textarea
              rows={1}
              disabled={disabled}
              aria-label={`${q.title} 自填答案或补充说明`}
              placeholder={a.ids.length ? '补充说明（可选）' : '输入你的答案'}
              value={a.text}
              onChange={(e) => update({ text: e.target.value })}
            />
          </>
        ) : (
          <Summary items={items} answers={answers} edit={select} />
        )}
      </div>
      <WaitTime card={card} />
      <div className="bottom">
        {index > 0 && (
          <button type="button" className="prev" onClick={() => select(index - 1)}>
            上一步
          </button>
        )}
        <button
          type="button"
          className="next"
          disabled={disabled || (final && count !== items.length)}
          onClick={() => (final ? submit(answers) : select(index + 1))}
        >
          {final ? '提交答案' : index + 1 === items.length ? '核对答案' : '下一题'}
        </button>
      </div>
    </section>
  );
}

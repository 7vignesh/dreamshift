import assert from 'node:assert/strict';
import { validateHeaderValue } from 'node:http';
import { test } from 'node:test';
import type { ChatEvent } from './api.ts';
import { eventsToMarkdown, exportDisposition, exportFileName } from './exportmd.ts';

let n = 0;
const ev = (e: Record<string, unknown>): ChatEvent => ({ id: String(e.id ?? ++n), at: 1000, ...e }) as unknown as ChatEvent;

test('a title in another script keeps its letters in the download name', () => {
  const header = exportDisposition('Исправить вход');
  assert.doesNotThrow(() => validateHeaderValue('content-disposition', header));
  assert.equal(decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(header)![1]), 'исправить-вход.md');
});

test('an interrupted code block does not swallow later turns in the Markdown export', () => {
  const task = { title: 'Example', cwd: '', incognito: false };
  const events = [
    ev({ kind: 'assistant', text: 'Example:\n````md\n```js\nconst a = 1;\n```' }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Continue' }),
    ev({ kind: 'assistant', text: '  ~~~ts\nconst b = 2;' }),
    ev({ kind: 'done', summary: 'Finished' }),
  ];
  const md = eventsToMarkdown(task, events);
  assert.ok(md.includes('const a = 1;\n```\n````\n\n## You\n\nContinue'));
  assert.ok(md.includes('const b = 2;\n~~~\n\n## Done'));
});

test('an unfinished code block in a done summary leaves its checklist and later turns visible', () => {
  const fence = '```';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [
    ev({ kind: 'done', summary: `Example:\n${fence}js\nrun()`, todos: [{ text: 'Try the example', done: false }] }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Continue' }),
  ]);
  assert.ok(md.includes(`run()\n${fence}\n\n- [ ] Try the example\n\n## You\n\nContinue`));
});

test('an unfinished code block in a card leaves its options and later turns visible', () => {
  const fence = '```';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [
    ev({ kind: 'ask', question: 'Run this?', context: `Command:\n${fence}sh\nnpm test`, options: [{ label: 'Yes' }], links: [], commands: [] }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Continue' }),
  ]);
  assert.ok(md.includes(`npm test\n${fence}\n\n- [ ] Yes\n\n## You\n\nContinue`));
});

test('a code block in a decision card stays in its card and leaves the later turns visible', () => {
  const fence = '```';
  const yes = (note?: string) => ({ option: 0, label: 'Yes', reply: 'Yes', note, at: 1 });
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [
    ev({ kind: 'stack', title: 'Release', cards: [
      { id: 'a', question: 'Deploy now?', state: 'decided', decision: yes(`Yes, after this:\n${fence}sh\nnpm test\n${fence}`) },
      { id: 'b', question: `Keep this check?\n${fence}js\nif (!ok) return\n${fence}`, state: 'decided', decision: yes() },
      { id: 'c', question: 'Tag it?', state: 'decided', decision: yes('as v2') },
    ] }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Continue' }),
  ]);
  const card = (...lines: string[]) => lines.join('\n  ');
  const list = [card('- Deploy now? — **Yes**', '> Yes, after this:', `> ${fence}sh`, '> npm test', `> ${fence}`), card('- Keep this check?', `${fence}js`, 'if (!ok) return', fence, '— **Yes**'), '- Tag it? — **Yes** (as v2)'];
  assert.ok(md.includes(`## Release\n\n${list.join('\n')}\n\n## You\n\nContinue`));
});

test('an attachment stays outside an unfinished code block in a user message', () => {
  const text = '~~~js\nconst a = 1;\n\nAttached files (open them with the Read tool):\n- /tmp/shot.png (image #1)';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [
    ev({ kind: 'user', by: 'person', mode: 'continue', text }),
  ]);
  assert.ok(md.includes('const a = 1;\n~~~\n\nAttached: `/tmp/shot.png`'));
});

test('picked elements stay in the Markdown export with typed text', () => {
  const text = 'Bigger please\n\nElements picked in the local browser (each one\'s screenshot is the image named):\n- [image #1]: <a class="btn primary"> "Open B live"\n  selector: section > a.btn';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [ev({ kind: 'user', by: 'person', mode: 'continue', text })]);
  assert.ok(md.includes('Bigger please\n\n<a class="btn primary"> "Open B live"'));
});

test('closed code blocks and inline backticks stay as written', () => {
  const text = 'Example:\n```ts\nconst s = "```";\n````\n\nTry ```a``` or\n```inline```';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [ev({ kind: 'assistant', text })]);
  assert.equal(md, '# Example\n\n## Agent\n\n' + text + '\n');
});

test('a fence nested in a list stays inside that list', () => {
  const text = '- ~~~js\n  const x = 1;\n  ~~~';
  const md = eventsToMarkdown({ title: 'Example', cwd: '', incognito: false }, [
    ev({ kind: 'assistant', text }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Looks good' }),
  ]);
  assert.equal(md, '# Example\n\n## Agent\n\n- ~~~js\n  const x = 1;\n  ~~~\n\n## You\n\nLooks good\n');
});

test('the chat as Markdown: what the chat shows, without tools, rewound events or pick messages', () => {
  assert.equal(exportFileName('  Über: API / v2!  '), 'über-api-v2.md');
  assert.equal(exportFileName('...'), 'chat.md');
  const events = [
    ev({ kind: 'user', by: 'person', person: 'u1', mode: 'continue', text: 'Why does login loop?\n\nAttached files (open them with the Read tool):\n- /tmp/shot.png (image #1)' }),
    ev({ kind: 'assistant', text: 'Let me check.' }),
    ev({ kind: 'tool', name: 'Bash', summary: 'env', input: '{"command":"echo $SECRET"}', result: 'key' }),
    ev({ kind: 'user', by: 'orchestrator', mode: 'continue', text: 'Go on' }),
    ev({ kind: 'assistant', text: 'The cookie domain did not match.' }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Wrong turn', hidden: 'rewound' }),
    ev({ id: 'a1', kind: 'ask', question: 'Which fix?', options: [{ label: 'Domain', reply: 'Use the domain fix', description: 'Small' }, { label: 'Proxy', reply: 'Proxy' }], links: [], commands: [], answered: true }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: 'Use the domain fix\n\nKeep it small.' }),
    ev({ kind: 'done', summary: 'Fixed the cookie domain.', links: [], todos: [{ text: 'Check staging', done: false }] }),
  ];
  const md = eventsToMarkdown({ title: 'Fix login', cwd: '/srv/app', incognito: false }, events, { personName: (id) => (id === 'u1' ? 'Alice' : id) });
  assert.equal(
    md,
    [
      '# Fix login',
      '',
      'Folder: `/srv/app`',
      '',
      '## Alice',
      '',
      'Why does login loop?',
      '',
      'Attached: `/tmp/shot.png`',
      '',
      '## Agent',
      '',
      'Let me check.',
      '',
      'The cookie domain did not match.',
      '',
      '## Question',
      '',
      'Which fix?',
      '',
      '- [x] **Domain** — Small',
      '- [ ] Proxy',
      '',
      '> Keep it small.',
      '',
      '## Done',
      '',
      'Fixed the cookie domain.',
      '',
      '- [ ] Check staging',
      '',
    ].join('\n'),
  );
  // An incognito task's folder (its box) stays out.
  assert.ok(!eventsToMarkdown({ title: 'x', cwd: '/home/user', incognito: true }, []).includes('Folder:'));
});

test('a card with several questions exports every question, and the message that answers them', () => {
  const answer = '1. Which database?\n→ Postgres\n\n2. Deploy where?\n→ Fly';
  const md = eventsToMarkdown({ title: 'Plan', cwd: '', incognito: false }, [
    ev({ kind: 'ask', question: 'Which database?', options: [{ label: 'Postgres' }], links: [], commands: [], answered: true, more: [{ question: 'Deploy where?', options: [{ label: 'Fly' }] }] }),
    ev({ kind: 'user', by: 'person', mode: 'continue', text: answer }),
  ]);
  assert.equal(md, `# Plan\n\n## Question\n\nWhich database?\n\n- [ ] Postgres\n\nDeploy where?\n\n- [ ] Fly\n\n## You\n\n${answer}\n`);
});

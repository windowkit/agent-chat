// The Claude driver against a fake SDK: the options it hands `query()`, and
// what a session's messages become. The fake plays the SDK's side of the
// conversation — hooks, `canUseTool`, the in-process tool handler — in the
// order Claude Code calls them.
//
// Every test starts its session before it waits on it. The driver's start
// checks the working directory on disk, and may import a module: real I/O,
// which `until`, counting event-loop turns, has no bound on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { createAgentSession } from '../src/core/session.js';
import { defineTool } from '../src/core/tools.js';
import {
  claudeDriver,
  type ClaudeSdk,
  type SdkMessage,
} from '../src/drivers/claude/index.js';
import { loadClaudeSdk } from '../src/drivers/claude/sdk.js';
import { textOf, tool, until } from './helpers.js';

interface FakeTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
}

function fakeSdk() {
  const out: SdkMessage[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const state = {
    options: null as Record<string, unknown> | null,
    prompts: [] as Array<{ message: { content: unknown }; priority?: string }>,
    tools: [] as FakeTool[],
    interrupted: 0,
    renamed: [] as Array<[string, string | undefined]>,
    /** What `getSessionInfo` reads from disk. */
    saved: undefined as
      | { summary?: string; customTitle?: string; firstPrompt?: string }
      | undefined,
    emit(m: SdkMessage) {
      out.push(m);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    /** What Claude Code does before running a tool: the hook, then, if the
     *  hook asked, `canUseTool`. Answers whether the tool may run. */
    async permit(name: string, input: Record<string, unknown>, id: string) {
      const hooks = (
        state.options!.hooks as { PreToolUse: Array<{ hooks: Function[] }> }
      ).PreToolUse[0]!.hooks;
      const out = (await hooks[0]!({
        tool_name: name,
        tool_input: input,
        tool_use_id: id,
      })) as {
        hookSpecificOutput?: { permissionDecision?: string };
      };
      const decision = out.hookSpecificOutput?.permissionDecision;
      if (decision === 'allow') return true;
      if (decision === 'deny') return false;
      const can = state.options!.canUseTool as Function;
      const result = (await can(name, input, {
        signal: new AbortController().signal,
        toolUseID: id,
      })) as { behavior: string };
      return result.behavior === 'allow';
    },
  };
  const sdk: ClaudeSdk = {
    tool: (name, _description, _shape, handler) => {
      const t = { name, handler };
      state.tools.push(t);
      return t;
    },
    createSdkMcpServer: (o) => ({
      type: 'sdk',
      name: o.name,
      tools: o.tools,
      alwaysLoad: o.alwaysLoad,
    }),
    getSessionInfo: async () => state.saved,
    query({ prompt, options }) {
      state.options = options ?? {};
      void (async () => {
        for await (const m of prompt) state.prompts.push(m);
      })();
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            if (out.length) {
              yield out.shift()!;
              continue;
            }
            if (ended) return;
            await new Promise<void>((r) => (wake = r));
            wake = null;
          }
        },
        async interrupt() {
          state.interrupted++;
        },
        async supportedModels() {
          return [{ value: 'opus', displayName: 'Opus' }];
        },
        async renameSession(title: string, sessionId?: string) {
          state.renamed.push([title, sessionId]);
        },
        close() {
          state.end();
        },
      };
    },
  };
  return { sdk, state };
}

const assistant = (
  id: string,
  content: unknown[],
  parent: string | null = null,
) =>
  ({
    type: 'assistant',
    message: { id, content },
    parent_tool_use_id: parent,
  }) as SdkMessage;
const toolResult = (id: string, content: string, isError = false) =>
  ({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: id, content, is_error: isError },
      ],
    },
    parent_tool_use_id: null,
  }) as SdkMessage;
const success = {
  type: 'result',
  subtype: 'success',
  total_cost_usd: 0.01,
  num_turns: 1,
} as SdkMessage;

test('the options say what the session asked for', async (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'agent-chat-work-'));
  const docs = mkdtempSync(path.join(tmpdir(), 'agent-chat-docs-'));
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(docs, { recursive: true, force: true });
  });
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    cwd: work,
    folders: [docs],
    instructions: 'Be brief.',
    coreTools: { web: false, edit: 'ask' },
    permissions: 'edits',
    settings: 'isolated',
    tools: {
      openTicket: defineTool({
        description: 'Open a ticket',
        parameters: z.object({ id: z.string() }),
        run: () => 'ok',
      }),
    },
    driverOptions: { maxTurns: 3 },
  });
  await session.start();
  const o = state.options!;
  assert.equal(o.cwd, work);
  assert.deepEqual(o.additionalDirectories, [docs]);
  assert.deepEqual(o.systemPrompt, {
    type: 'preset',
    preset: 'claude_code',
    append: 'Be brief.',
  });
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.permissionMode, 'acceptEdits');
  assert.deepEqual(o.disallowedTools, ['WebFetch', 'WebSearch']);
  assert.equal(o.allowedTools, undefined, 'the gate allows app tools');
  assert.equal(o.includePartialMessages, true);
  assert.deepEqual(
    o.thinking,
    { type: 'adaptive', display: 'summarized' },
    'thinking as text to show, which the SDK omits by default on Opus 4.7+',
  );
  assert.equal(o.maxTurns, 3, 'driverOptions are passed through, last');
  const app = (o.mcpServers as Record<string, { alwaysLoad?: boolean }>).app;
  assert.ok(app);
  assert.equal(
    app.alwaysLoad,
    true,
    "the app's tools are in the prompt, not deferred behind tool search",
  );
  assert.equal(
    (o.env as Record<string, string>).CLAUDE_AGENT_SDK_CLIENT_APP,
    '@windowkit/agent-chat',
  );
  await session.close();
});

test('a system prompt replaces the preset, with the instructions after it', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    systemPrompt: 'You are a SQL assistant.',
    instructions: ['Use Postgres.'],
  });
  await session.start();
  assert.equal(
    state.options!.systemPrompt,
    'You are a SQL assistant.\n\nUse Postgres.',
  );
  assert.equal(
    state.options!.permissionMode,
    'default',
    'always passed explicitly',
  );
  await session.close();
});

test('a replaced built-in is removed and aliased to the app tool', async () => {
  const { sdk, state } = fakeSdk();
  const shell = defineTool({
    description: 'Run a command in the app sandbox',
    parameters: z.object({ command: z.string() }),
    run: () => 'sandboxed',
  });
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    coreTools: { shell },
  });
  await session.start();
  assert.deepEqual(state.options!.toolAliases, {
    Bash: 'mcp__app__shell',
    BashOutput: 'mcp__app__shell',
    KillShell: 'mcp__app__shell',
  });
  assert.ok((state.options!.disallowedTools as string[]).includes('Bash'));
  assert.deepEqual(
    state.tools.map((t) => t.name),
    ['shell'],
  );
  await session.close();
});

test('an excerpt is sent after the text, as a block naming its file and lines', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send({
    text: 'tighten [post.mdx:3-4]',
    attachments: [
      {
        kind: 'excerpt',
        label: 'post.mdx:3-4',
        path: 'content/post.mdx',
        lines: { start: 3, end: 4 },
        data: 'line "three"\nline four\n',
      },
    ],
  });
  await until(() => state.prompts.length === 1);
  assert.deepEqual(state.prompts[0]!.message.content, [
    { type: 'text', text: 'tighten [post.mdx:3-4]' },
    {
      type: 'text',
      text: '<excerpt label="post.mdx:3-4" path="content/post.mdx" lines="3-4">\nline "three"\nline four\n</excerpt>',
    },
  ]);
  await session.close();
});

test('a streamed reply, then its finished block, is one text part', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('hi');
  await until(() => state.prompts.length === 1);
  assert.equal(state.prompts[0]!.message.content, 'hi');
  state.emit({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
    model: 'opus',
    slash_commands: ['review'],
  });
  state.emit({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'm1' } },
  });
  state.emit({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text' },
    },
  });
  state.emit({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Hel' },
    },
  });
  await until(() => textOf(session.snapshot) === 'hi|Hel');
  state.emit(assistant('m1', [{ type: 'text', text: 'Hello.' }]));
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');
  assert.equal(textOf(session.snapshot), 'hi|Hello.');
  assert.equal(session.snapshot.info.id, 's1');
  assert.deepEqual(session.snapshot.info.commands, [{ name: 'review' }]);
  await until(() => session.snapshot.info.models.length === 1);
  assert.equal(session.snapshot.info.usage?.costUsd, 0.01);
  await session.close();
});

test('a built-in tool asks, runs, and shows its result; an edit shows its diff', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('fix it');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      {
        type: 'tool_use',
        id: 'b1',
        name: 'Bash',
        input: { command: 'npm test', description: 'Run the tests' },
      },
    ]),
  );
  await until(() => !!tool(session, 'b1'));
  assert.equal(tool(session, 'b1')!.title, 'Run the tests');
  assert.equal(tool(session, 'b1')!.kind, 'execute');

  const permitted = state.permit('Bash', { command: 'npm test' }, 'b1');
  await until(() => tool(session, 'b1')!.state === 'awaiting-approval');
  session.respond('b1', 'allow-once');
  assert.equal(await permitted, true);
  state.emit(toolResult('b1', '2 passing'));
  await until(() => tool(session, 'b1')!.state === 'done');
  assert.deepEqual(tool(session, 'b1')!.output, [
    { type: 'terminal', text: '2 passing' },
  ]);

  state.emit(
    assistant('m2', [
      {
        type: 'tool_use',
        id: 'e1',
        name: 'Edit',
        input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      },
    ]),
  );
  state.emit(toolResult('e1', 'ok'));
  await until(() => tool(session, 'e1')?.state === 'done');
  assert.deepEqual(tool(session, 'e1')!.output, [
    { type: 'diff', path: 'a.ts', oldText: 'x', newText: 'y' },
  ]);
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');
  await session.close();
});

test('an app tool runs in this process, and the card gets what run returned', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    tools: {
      openTicket: defineTool({
        description: 'Open a ticket',
        parameters: z.object({ id: z.string() }),
        run: ({ id }) => ({ id, title: 'Crash' }),
        title: ({ id }) => `Open ${id}`,
      }),
    },
  });
  await session.start();
  session.send('open ACME-1');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'mcp__app__openTicket',
        input: { id: 'ACME-1' },
      },
    ]),
  );
  await until(() => !!tool(session, 't1'));
  assert.equal(tool(session, 't1')!.label, 'openTicket');
  assert.equal(tool(session, 't1')!.title, 'Open ACME-1');
  assert.equal(
    await state.permit('mcp__app__openTicket', { id: 'ACME-1' }, 't1'),
    true,
  );
  const result = (await state.tools[0]!.handler({ id: 'ACME-1' }, {})) as {
    content: Array<{ text: string }>;
  };
  assert.match(result.content[0]!.text, /"title": "Crash"/);
  state.emit(toolResult('t1', result.content[0]!.text));
  await until(() => tool(session, 't1')!.state === 'done');
  assert.deepEqual(tool(session, 't1')!.output, [
    { type: 'value', value: { id: 'ACME-1', title: 'Crash' } },
  ]);
  await session.close();
});

test('AskUserQuestion is a question part, answered through canUseTool', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('help me choose');
  await until(() => state.prompts.length === 1);
  const input = {
    questions: [
      {
        question: 'Which database?',
        header: 'DB',
        options: [{ label: 'Postgres' }, { label: 'SQLite' }],
        multiSelect: false,
      },
    ],
  };
  state.emit(
    assistant('m1', [
      { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input },
    ]),
  );
  const answer = (state.options!.canUseTool as Function)(
    'AskUserQuestion',
    input,
    {
      signal: new AbortController().signal,
      toolUseID: 'q1',
    },
  ) as Promise<{
    behavior: string;
    updatedInput: { answers: Record<string, string> };
  }>;
  await until(() => session.snapshot.status === 'waiting');
  assert.equal(tool(session, 'q1'), undefined, 'not drawn as a tool card');
  session.answer('q1', { 'Which database?': 'SQLite' });
  const result = await answer;
  assert.equal(result.behavior, 'allow');
  assert.deepEqual(result.updatedInput.answers, {
    'Which database?': 'SQLite',
  });
  await session.close();
});

test('TodoWrite is the plan, and a subagent nests under its call', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('go');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      {
        type: 'tool_use',
        id: 'todo',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Read', status: 'completed' },
            { content: 'Fix', status: 'in_progress' },
          ],
        },
      },
      {
        type: 'tool_use',
        id: 'task',
        name: 'Agent',
        input: { description: 'Explore the repo' },
      },
    ]),
  );
  state.emit(
    assistant('m2', [{ type: 'text', text: 'Looking around' }], 'task'),
  );
  await until(() => !!tool(session, 'task')?.children?.length);
  const parts = session.snapshot.messages[1]!.parts;
  assert.deepEqual(
    parts.map((p) => p.type),
    ['plan', 'tool'],
  );
  const plan = parts[0]!;
  assert.deepEqual(plan.type === 'plan' ? plan.entries : null, [
    { text: 'Read', status: 'completed' },
    { text: 'Fix', status: 'in_progress' },
  ]);
  assert.equal(tool(session, 'task')!.title, 'Explore the repo');
  await session.close();
});

test('stop interrupts the query and the result it causes ends nothing new', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('long task');
  await until(() => state.prompts.length === 1);
  await session.stop();
  assert.equal(state.interrupted, 1);
  session.send('next');
  await until(() => state.prompts.length === 2);
  assert.equal(session.snapshot.status, 'running');
  // the interrupted turn's result arrives after the next turn began
  state.emit({
    type: 'result',
    subtype: 'error_during_execution',
  } as SdkMessage);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(
    session.snapshot.status,
    'running',
    'it did not end the new turn',
  );
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');
  await session.close();
});

test('a message sent mid-turn steers rather than queues', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('start');
  await until(() => state.prompts.length === 1);
  session.send('also check the docs');
  await until(() => state.prompts.length === 2);
  assert.equal(state.prompts[1]!.priority, 'next');
  assert.equal(
    session.snapshot.messages.some((m) => m.queued),
    false,
  );
  await session.close();
});

test('a missing SDK makes the session unavailable, saying how to install it', async () => {
  // never the real import: with the SDK installed (a devDependency here) it
  // would start Claude Code
  const session = createAgentSession({
    agent: claudeDriver({ module: '@anthropic-ai/claude-agent-sdk-not-here' }),
  });
  session.send('hi');
  // the start the send began, which a missing package fails
  await session.start();
  assert.equal(session.snapshot.status, 'unavailable');
  assert.match(
    session.snapshot.error!,
    /not installed.*npm install @anthropic-ai\/claude-agent-sdk-not-here/,
  );
});

test('an SDK that fails to load says why, not that it is missing', async () => {
  const broken = `data:text/javascript,${encodeURIComponent(
    "import 'some-package-the-sdk-needs';",
  )}`;
  await assert.rejects(loadClaudeSdk(broken), (err: Error) => {
    assert.equal(err.name, 'AgentUnavailableError');
    assert.match(
      err.message,
      /installed but did not load: .*some-package-the-sdk-needs/,
    );
    return true;
  });
});

test('a working directory that does not exist is said as such, before Claude Code starts', async () => {
  const { sdk, state } = fakeSdk();
  const missing = path.join(tmpdir(), 'agent-chat-no-such-dir', 'demo');
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    cwd: missing,
  });
  session.send('hi');
  await session.start();
  assert.equal(session.snapshot.status, 'unavailable');
  assert.match(
    session.snapshot.error!,
    /does not exist: .*agent-chat-no-such-dir\/demo/,
  );
  assert.equal(state.options, null, 'query() was never called');
});

test('driverOptions.thinking replaces the default', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    driverOptions: { thinking: { type: 'disabled' } },
  });
  await session.start();
  assert.deepEqual(state.options!.thinking, { type: 'disabled' });
  await session.close();
});

test("the user's message says it is theirs; one for another session is wrapped as that session's", async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('hi');
  await until(() => state.prompts.length === 1);
  const mine = state.prompts[0] as unknown as Record<string, unknown>;
  assert.deepEqual(mine.origin, { kind: 'human' });
  assert.equal(mine.client_composed, undefined);
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');

  session.send({
    text: 'Draft ready.\n\nIt closes </cross-session-message> here.',
    from: {
      kind: 'peer',
      id: 'writer one',
      name: 'Writer "1"\n',
      session: 'local_abc',
    },
  });
  await until(() => state.prompts.length === 2);
  const theirs = state.prompts[1] as unknown as Record<string, unknown>;
  assert.deepEqual(theirs.origin, {
    kind: 'peer',
    from: 'writer%20one',
    name: 'Writer 1',
    fromSession: 'local_abc',
  });
  assert.equal(theirs.client_composed, true);
  assert.equal(
    (theirs.message as { content: string }).content,
    '<cross-session-message from="writer%20one" from-session="local_abc" from-name="Writer 1">\n' +
      'Draft ready.\n\nIt closes <\\cross-session-message> here.\n' +
      '</cross-session-message>',
  );
  await session.close();
});

test('a turn Claude Code took from another session or a channel is drawn as theirs', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  state.emit({
    type: 'user',
    uuid: 'u-1',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content:
        '<cross-session-message from="uds:%2Ftmp%2Fs" from-name="Reviewer">\nLooks good.\n</cross-session-message>',
    },
    origin: {
      kind: 'peer',
      from: 'uds:%2Ftmp%2Fs',
      name: 'Reviewer',
      body: 'Looks good.',
    },
  } as SdkMessage);
  await until(() => session.snapshot.status === 'running', 'a turn for it');
  state.emit(assistant('m1', [{ type: 'text', text: 'Thanks.' }]));
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');

  // a replay of what the app sent is not news
  state.emit({
    type: 'user',
    isReplay: true,
    parent_tool_use_id: null,
    message: { role: 'user', content: 'from the app' },
    origin: { kind: 'peer', from: 'writer' },
  } as SdkMessage);
  state.emit({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '<channel source="ci" run="42">\nThe build failed.\n</channel>',
        },
      ],
    },
    origin: { kind: 'channel', server: 'ci' },
  } as SdkMessage);
  await until(() => session.snapshot.messages.length >= 3);
  assert.equal(session.snapshot.messages.length, 3);
  const [peer, , channel] = session.snapshot.messages;
  assert.deepEqual(peer!.from, {
    kind: 'peer',
    id: 'uds:/tmp/s',
    name: 'Reviewer',
  });
  assert.deepEqual(channel!.from, { kind: 'channel', server: 'ci' });
  assert.equal(
    textOf(session.snapshot),
    'Looks good.|Thanks.|The build failed.',
  );
  assert.equal(session.snapshot.status, 'running');
  await session.close();
});

/** A tool's result, with the tool's own output object beside its text. */
const structuredResult = (
  id: string,
  content: unknown,
  result: unknown,
  parent: string | null = null,
) =>
  ({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content }],
    },
    tool_use_result: result,
    parent_tool_use_id: parent,
  }) as SdkMessage;
const call = (id: string, name: string, input: unknown) => ({
  type: 'tool_use',
  id,
  name,
  input,
});

test('the task tools are the plan: the fold of every create and update, across turns', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  session.send('plan it');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      call('c1', 'TaskCreate', {
        subject: 'Read the code',
        description: 'All of it',
        activeForm: 'Reading the code',
      }),
      call('c2', 'TaskCreate', { subject: 'Fix it', description: '' }),
    ]),
  );
  state.emit(
    structuredResult('c1', 'Task #1 created', {
      task: { id: '1', subject: 'Read the code' },
    }),
  );
  state.emit(
    structuredResult('c2', 'Task #2 created', {
      task: { id: '2', subject: 'Fix it' },
    }),
  );
  state.emit(
    assistant('m2', [
      call('u1', 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
    ]),
  );
  state.emit(
    structuredResult('u1', 'Updated task #1 status', {
      success: true,
      taskId: '1',
      updatedFields: ['status'],
      statusChange: { from: 'pending', to: 'in_progress' },
    }),
  );
  state.emit(success);
  await until(() => session.snapshot.status === 'idle', 'the turn to end');

  const first = session.snapshot.messages[1]!;
  assert.deepEqual(
    first.parts.map((p) => p.type),
    ['plan'],
    'no tool card for a task call',
  );
  assert.deepEqual(first.parts[0]!.type === 'plan' && first.parts[0]!.entries, [
    { text: 'Read the code', status: 'in_progress' },
    { text: 'Fix it', status: 'pending' },
  ]);

  // the next turn updates the list the last one made
  session.send('go on');
  await until(() => state.prompts.length === 2);
  state.emit(
    assistant('m3', [
      call('u2', 'TaskUpdate', { taskId: '1', status: 'completed' }),
      call('u3', 'TaskUpdate', { taskId: '2', status: 'deleted' }),
    ]),
  );
  state.emit(
    structuredResult('u2', 'Updated', {
      success: true,
      taskId: '1',
      statusChange: { from: 'in_progress', to: 'completed' },
    }),
  );
  state.emit(structuredResult('u3', 'Deleted', { success: true, taskId: '2' }));
  state.emit(assistant('m4', [call('l1', 'TaskList', {})]));
  state.emit(
    structuredResult('l1', '#1 Read the code', {
      tasks: [
        {
          id: '1',
          subject: 'Read the code',
          status: 'completed',
          blockedBy: [],
        },
        { id: '3', subject: 'Ship it', status: 'pending', blockedBy: [] },
      ],
    }),
  );
  state.emit(success);
  await until(() => session.snapshot.status === 'idle', 'the second turn');
  const second = session.snapshot.messages[3]!;
  assert.deepEqual(
    second.parts.map((p) => p.type),
    ['plan'],
  );
  assert.deepEqual(
    second.parts[0]!.type === 'plan' && second.parts[0]!.entries,
    [
      { text: 'Read the code', status: 'completed' },
      { text: 'Ship it', status: 'pending' },
    ],
    'TaskList corrects the fold',
  );
  await session.close();
});

test('a pull request, a session, an artifact and sent files are data parts beside their cards', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    permissions: 'auto',
  });
  await session.start();
  session.send('ship it');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      call('b1', 'Bash', { command: 'gh pr create' }),
      call('a1', 'Agent', { description: 'Port the tests' }),
      call('p1', 'Artifact', { file_path: 'report.html' }),
      call('s1', 'SendUserFile', { files: ['shot.png', 'notes.md'] }),
    ]),
  );
  state.emit(
    structuredResult('b1', 'https://github.com/o/r/pull/7', {
      stdout: 'https://github.com/o/r/pull/7',
      stderr: '',
      interrupted: false,
      gitOperation: {
        pr: {
          number: 7,
          url: 'https://github.com/o/r/pull/7',
          action: 'created',
        },
      },
    }),
  );
  state.emit(
    structuredResult('a1', 'Launched', {
      status: 'remote_launched',
      taskId: 't',
      sessionUrl: 'https://claude.ai/code/session_1',
      description: 'Port the tests',
      prompt: '…',
    }),
  );
  state.emit(
    structuredResult('p1', 'Published', {
      url: 'https://claude.ai/artifact/abc',
      path: 'report.html',
      title: 'Test report',
    }),
  );
  state.emit(
    structuredResult('s1', 'Sent', {
      attachments: [
        {
          path: 'shot.png',
          size: 2048,
          isImage: true,
          media_type: 'image/png',
        },
        { path: 'notes.md', size: 120, isImage: false },
      ],
      caption: 'Before and after',
    }),
  );
  state.emit(success);
  await until(() => session.snapshot.status === 'idle', 'the turn to end');
  const parts = session.snapshot.messages[1]!.parts;
  const data = parts.filter((p) => p.type === 'data');
  assert.deepEqual(
    data.map((p) => p.type === 'data' && [p.id, p.name, p.value]),
    [
      [
        'b1:pr',
        'pull-request',
        { number: 7, url: 'https://github.com/o/r/pull/7', action: 'created' },
      ],
      [
        'a1:session',
        'session',
        { url: 'https://claude.ai/code/session_1', title: 'Port the tests' },
      ],
      [
        'p1:artifact',
        'artifact',
        {
          url: 'https://claude.ai/artifact/abc',
          path: 'report.html',
          title: 'Test report',
        },
      ],
      [
        's1:files',
        'attachments',
        {
          caption: 'Before and after',
          files: [
            { path: 'shot.png', size: 2048, mime: 'image/png', isImage: true },
            { path: 'notes.md', size: 120, isImage: false },
          ],
        },
      ],
    ],
  );
  assert.equal(
    parts.filter((p) => p.type === 'tool').length,
    4,
    'the cards stay',
  );
  await session.close();
});

test("an image result is an image: Read's file, and image blocks in a result", async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    permissions: 'auto',
  });
  await session.start();
  session.send('look');
  await until(() => state.prompts.length === 1);
  state.emit(
    assistant('m1', [
      call('r1', 'Read', { file_path: 'logo.png' }),
      call('x1', 'mcp__browser__screenshot', {}),
    ]),
  );
  state.emit(
    structuredResult('r1', [], {
      type: 'image',
      file: {
        base64: 'iVBORw0K',
        type: 'image/png',
        originalSize: 100,
        dimensions: { originalWidth: 64, originalHeight: 32 },
      },
    }),
  );
  state.emit(
    structuredResult(
      'x1',
      [
        { type: 'text', text: 'The page' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/jpeg',
            data: '/9j/4AAQ',
          },
        },
      ],
      undefined,
    ),
  );
  state.emit(success);
  await until(() => session.snapshot.status === 'idle', 'the turn to end');
  assert.deepEqual(tool(session, 'r1')!.output, [
    {
      type: 'image',
      mime: 'image/png',
      data: 'iVBORw0K',
      width: 64,
      height: 32,
    },
  ]);
  assert.deepEqual(tool(session, 'x1')!.output, [
    { type: 'text', text: 'The page' },
    { type: 'image', mime: 'image/jpeg', data: '/9j/4AAQ' },
  ]);
  await session.close();
});

test('a suggested reply is offered after the turn, and sending drops it', async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({ agent: claudeDriver({ sdk }) });
  await session.start();
  assert.equal(state.options!.promptSuggestions, true);
  session.send('hi');
  await until(() => state.prompts.length === 1);
  state.emit(assistant('m1', [{ type: 'text', text: 'Hello' }]));
  state.emit(success);
  state.emit({
    type: 'prompt_suggestion',
    suggestion: 'Run the tests',
  } as SdkMessage);
  await until(() => session.snapshot.suggestions.length === 1, 'a suggestion');
  assert.deepEqual(session.snapshot.suggestions, ['Run the tests']);
  session.send('Run the tests');
  assert.deepEqual(session.snapshot.suggestions, []);
  await session.close();
});

test("the session's name: the app's, the hook's, the saved session's, and a rename", async () => {
  const { sdk, state } = fakeSdk();
  const session = createAgentSession({
    agent: claudeDriver({ sdk }),
    title: 'From the app',
  });
  await session.start();
  assert.equal(state.options!.title, 'From the app');
  state.emit({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
  } as SdkMessage);

  // Claude Code tells the prompt hook what the session is called
  const hooks = state.options!.hooks as {
    UserPromptSubmit: Array<{ hooks: Function[] }>;
  };
  await hooks.UserPromptSubmit[0]!.hooks[0]!({
    hook_event_name: 'UserPromptSubmit',
    prompt: 'hi',
    session_title: 'Named by Claude',
  });
  assert.equal(session.snapshot.info.title, 'Named by Claude');

  // after a turn, the saved session; a summary that is the first prompt is
  // not a name
  session.send('fix the flaky test please');
  await until(() => state.prompts.length === 1);
  state.saved = {
    summary: 'fix the flaky test please',
    firstPrompt: 'fix the flaky test please',
  };
  state.emit(success);
  await until(() => session.snapshot.status === 'idle');
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(session.snapshot.info.title, 'Named by Claude');

  session.send('again');
  await until(() => state.prompts.length === 2);
  state.saved = { summary: 'Renamed', customTitle: 'Renamed' };
  state.emit(success);
  await until(
    () => session.snapshot.info.title === 'Renamed',
    '/rename, read from the saved session',
  );

  await session.rename('Mine');
  assert.deepEqual(state.renamed, [['Mine', 's1']]);
  assert.equal(session.snapshot.info.title, 'Mine');
  await session.close();
});

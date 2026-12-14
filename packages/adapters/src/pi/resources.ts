import {
  type BeforeAgentStartEvent,
  createExtensionRuntime,
  type Extension,
  type ResourceLoader,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from '@earendil-works/pi-coding-agent';

type BeforeCompact = (
  event: SessionBeforeCompactEvent,
) => Promise<SessionBeforeCompactResult | undefined>;

// No discovery, including on SDK reload. The host decides which context may leave the machine.
export function resources(
  instructions: string,
  cwd: string | undefined,
  beforeCompact?: BeforeCompact,
): ResourceLoader {
  const runtime = createExtensionRuntime();
  const path = 'builtin:chordwork-session';
  const handlers: Extension['handlers'] = new Map();
  handlers.set('before_agent_start', [
    async (event) => {
      // Pi always renders a cwd section, even with a custom prompt.
      if (!cwd) return { systemPrompt: instructions };
      const { systemPromptOptions } = event as BeforeAgentStartEvent;
      systemPromptOptions.cwd = cwd
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('\n', '&#10;')
        .replaceAll('\r', '&#13;');
    },
  ]);
  if (beforeCompact)
    handlers.set('session_before_compact', [
      (event) => beforeCompact(event as SessionBeforeCompactEvent),
    ]);
  const extensions: Extension[] = [
    {
      path,
      resolvedPath: path,
      sourceInfo: { path, source: 'builtin', scope: 'temporary', origin: 'top-level' },
      handlers,
      tools: new Map(),
      messageRenderers: new Map(),
      entryRenderers: new Map(),
      commands: new Map(),
      flags: new Map(),
      shortcuts: new Map(),
    },
  ];
  return {
    getExtensions: () => ({ extensions, errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => instructions,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  };
}

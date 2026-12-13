import {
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
export function resources(instructions: string, beforeCompact?: BeforeCompact): ResourceLoader {
  const runtime = createExtensionRuntime();
  const path = 'builtin:chordwork-compaction-budget';
  const extensions: Extension[] = beforeCompact
    ? [
        {
          path,
          resolvedPath: path,
          sourceInfo: { path, source: 'builtin', scope: 'temporary', origin: 'top-level' },
          handlers: new Map([
            [
              'session_before_compact',
              [(event) => beforeCompact(event as SessionBeforeCompactEvent)],
            ],
          ]),
          tools: new Map(),
          messageRenderers: new Map(),
          entryRenderers: new Map(),
          commands: new Map(),
          flags: new Map(),
          shortcuts: new Map(),
        },
      ]
    : [];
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

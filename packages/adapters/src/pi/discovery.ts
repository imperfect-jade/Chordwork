import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ChatError } from '@chordwork/core';
import {
  DefaultPackageManager,
  getAgentDir,
  parseFrontmatter,
  SettingsManager,
  stripFrontmatter,
} from '@earendil-works/pi-coding-agent';
import { safeText } from '../sensitive.js';
import type { ProjectFiles } from '../storage/files.js';

const kinds = ['extensions', 'skills', 'prompts', 'themes'] as const;
type Entry = {
  id: string;
  kind: (typeof kinds)[number];
  scope: 'user' | 'project';
  name: string;
  source: string;
};
type Project = { id: string; files: ProjectFiles };
function inside(base: string, path: string) {
  const rel = relative(base, path);
  return (
    !!rel &&
    !rel.startsWith(`..${sep}`) &&
    rel !== '..' &&
    resolve(base, rel) === path &&
    !rel.includes(':')
  );
}

// Use Pi's native discovery without evaluating extension code or applying package install settings.
async function scan(project?: Project, selected?: string) {
  const agentDir = resolve(getAgentDir());
  const home = process.env.HOME || homedir();
  const root = project?.files.checkAvailable();
  const manager = new DefaultPackageManager({
    cwd: root ?? agentDir,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: !!root }),
  });
  const paths = await manager.resolve(async () => 'skip');
  const entries: Entry[] = [];
  for (const kind of kinds) {
    for (const { path, metadata, enabled } of paths[kind]) {
      if (!enabled || metadata.scope === 'temporary') continue;
      const scope = metadata.scope;
      const base = scope === 'user' ? agentDir : root && join(root, '.pi');
      if (!base) continue;
      const roots = [join(base, kind)];
      if (kind === 'skills')
        roots.push(join(scope === 'user' ? home : (root ?? base), '.agents', 'skills'));
      const allowed = roots.find((dir) => inside(dir, path));
      if (!allowed) continue;
      try {
        // Pi includes ancestor skills and follows links. Only return local, regular files in this scope.
        const stat = lstatSync(path);
        if (!stat.isFile() || realpathSync.native(path) !== path || stat.size > 1024 * 1024)
          continue;
        const source = relative(dirname(dirname(allowed)), path)
          .split(sep)
          .join('/');
        let name = basename(path);
        const hash = createHash('sha256').update(
          JSON.stringify([scope, scope === 'project' ? project?.id : null, kind, path]),
        );
        let body = '';
        if (kind === 'skills') {
          const raw =
            scope === 'project' && project
              ? project.files.read(source).text
              : readFileSync(path, 'utf8');
          const { frontmatter } = parseFrontmatter(raw);
          if (name !== 'SKILL.md' && typeof frontmatter.description !== 'string') continue;
          name =
            typeof frontmatter.name === 'string'
              ? frontmatter.name
              : name === 'SKILL.md'
                ? basename(dirname(path))
                : basename(path, '.md');
          body = stripFrontmatter(raw).trim();
          if (!body || !name.trim() || name.length > 128 || /\p{Cc}/u.test(name)) continue;
          hash.update(raw);
        }
        const entry = { id: hash.digest('hex'), kind, scope, name, source };
        entries.push(entry);
        if (kind === 'skills' && selected === entry.id)
          return { entries, skill: { ...entry, body } };
      } catch {
        // A broken manifest or a disappearing resource must not hide unrelated entries.
      }
    }
  }
  return { entries, skill: undefined };
}
// Pi exposes createMcpExtension but no standalone config reader at its public entry.
// Only project non-secret declaration fields. Never resolve variables, merge or start servers.
export function previewMcp(files?: ProjectFiles) {
  const sources = [{ scope: 'user', path: resolve(getAgentDir(), 'mcp.json') }];
  if (files)
    sources.push({ scope: 'project', path: join(files.checkAvailable(), '.pi', 'mcp.json') });
  return sources.flatMap(({ scope, path }) => {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return [];
      if (!stat.isFile() || stat.size > 1024 * 1024 || realpathSync.native(path) !== path)
        throw new Error();
      const raw =
        scope === 'project' && files ? files.read('.pi/mcp.json').text : readFileSync(path, 'utf8');
      const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!record(data)) throw new Error();
      const servers = data.mcpServers === undefined ? {} : data.mcpServers;
      if (!record(servers)) throw new Error();
      const entries = Object.entries(servers).map(([name, value]) => {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name) || !record(value)) throw new Error();
        const kind =
          typeof value.command === 'string'
            ? 'stdio'
            : typeof value.url === 'string'
              ? 'http'
              : scope === 'project' &&
                  Object.keys(value).every((k) =>
                    ['enabled', 'exposure', 'toolExposure'].includes(k),
                  )
                ? 'override'
                : 'unknown';
        return {
          name,
          kind,
          enabled: typeof value.enabled === 'boolean' ? value.enabled : undefined,
        };
      });
      return [{ scope, entries, invalid: false }];
    } catch {
      return [{ scope, entries: [], invalid: true }];
    }
  });
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export async function discoverPiResources(project?: Project) {
  return (await scan(project)).entries;
}
export async function resolvePiSkill(id: string, project?: Project) {
  const { skill } = await scan(project, id);
  if (!skill) throw new ChatError(409, 'Skill 已变化或不在当前范围，请重新选择');
  await safeText(skill.body);
  return { id: skill.id, name: skill.name, scope: skill.scope, body: skill.body };
}

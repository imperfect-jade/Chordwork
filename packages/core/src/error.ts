export class ChatError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class ProjectRulesError extends ChatError {
  constructor() {
    super(403, '无法安全加载根目录 AGENTS.md，请检查其中的疑似凭据后重试');
  }
}

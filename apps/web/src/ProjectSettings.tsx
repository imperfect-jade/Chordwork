import type { ChatIndex, LimitAction, Permission, Project } from '@chordwork/client';
import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { LimitSelect } from './Limits.js';
import PermissionSelect, { ApprovalOptions } from './PermissionSelect.js';
import { folderState } from './ProjectTree.js';

interface Props {
  index: ChatIndex;
  setPolicy: (scope: 'project' | 'reviewer', value: string) => Promise<void>;
  project: Project;
  permission: Permission | undefined;

  disabled: boolean;
  notice: string;
  close: () => void;
  recheck: () => void;
  rebind: () => void;
  changeDefault: (value: Permission | 'inherit') => void;
  setLimit: (
    scope: LimitAction['scope'],
    target: string | undefined,
    requests: LimitAction['requests'],
  ) => Promise<void>;
}

export default function ProjectSettings(props: Props) {
  const { project, disabled, close } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog className="sheet projectSettings" ref={dialog} onCancel={close} aria-label="项目设置">
      <div className="row">
        <h2>项目设置 · {project.name}</h2>
        <button type="button" className="icon" aria-label="关闭项目设置" onClick={close}>
          <X />
        </button>
      </div>
      <dl>
        <dt>
          <label htmlFor="project-default-permission">项目默认权限</label>
        </dt>
        <dd>
          <PermissionSelect
            id="project-default-permission"
            value={project.defaultPermission}
            disabled={disabled}
            change={props.changeDefault}
          />
          <small>
            修改对跟随项目的会话生效。开启文件访问后，发送消息会向模型提供项目绝对路径和根目录
            AGENTS.md（如有）。
          </small>
        </dd>
        <dt>项目默认命令审批{project.sandboxRequired && ' · 强制离线沙箱'}</dt>
        <dd>
          <select
            aria-label="项目默认命令审批"
            value={project.defaultApproval ?? 'ask'}
            disabled={disabled}
            onChange={(e) => void props.setPolicy('project', e.target.value)}
          >
            <ApprovalOptions
              sandboxRequired={project.sandboxRequired}
              writable={project.defaultPermission === 'workspace-write'}
            />
          </select>
          <small>只读会话不能使用完全访问，仍按询问我处理。</small>
        </dd>
        <dt>全局审查模型</dt>
        <dd>
          <select
            aria-label="全局审查模型"
            value={props.index.reviewer ?? ''}
            disabled={disabled}
            onChange={(e) => void props.setPolicy('reviewer', e.target.value)}
          >
            <option value="">跟随执行模型</option>
            {props.index.reviewer &&
              !props.index.models.some((m) => m.key === props.index.reviewer) && (
                <option value={props.index.reviewer}>原连接不可用</option>
              )}
            {props.index.models.map((m) => (
              <option key={m.key} value={m.key}>
                {m.name} · {m.label} · {m.endpoint}
              </option>
            ))}
          </select>
          <small>仅帮我批准时调用。不同连接没有接收授权时转人工，费用按连接计费。</small>
        </dd>
        <dt>每轮模型请求上限</dt>
        <dd>
          <LimitSelect
            scope="project"
            target={project.id}
            index={props.index}
            change={props.setLimit}
            disabled={disabled}
          />
        </dd>
        <dt>工作文件夹 · {folderState[project.status]}</dt>
        <dd>{project.root}</dd>
        <dt>执行主机</dt>
        <dd>{project.host}</dd>
      </dl>
      {props.notice && (
        <p className="error" role="alert">
          {props.notice}
        </p>
      )}
      <div className="row projectSettingActions">
        <button type="button" className="outline" onClick={props.recheck}>
          重新检查
        </button>
        <button type="button" className="outline" disabled={disabled} onClick={props.rebind}>
          重新绑定工作文件夹
        </button>
      </div>
    </dialog>
  );
}

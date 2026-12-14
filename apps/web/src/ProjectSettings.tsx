import type { Permission, Project } from '@chordwork/client';
import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import PermissionSelect from './PermissionSelect.js';
import { folderState } from './ProjectTree.js';

interface Props {
  project: Project;
  permission: Permission | undefined;
  limit: number;
  disabled: boolean;
  notice: string;
  close: () => void;
  recheck: () => void;
  rebind: () => void;
  changeDefault: (value: Permission | 'inherit') => void;
  setLimit: (limit: number) => void;
}

export default function ProjectSettings(props: Props) {
  const { project, disabled, close } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog className="sheet projectSettings" ref={dialog} onCancel={close} aria-label="项目设置">
      <div className="row">
        <h2>项目设置</h2>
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
            修改对跟随项目的会话生效。开启文件访问后，发送消息会向模型提供项目绝对路径。
          </small>
        </dd>
        {props.permission && props.permission !== 'none' && (
          <>
            <dt>
              <label htmlFor="project-request-limit">工作区每轮最多请求</label>
            </dt>
            <dd>
              <select
                id="project-request-limit"
                value={props.limit}
                onChange={(e) => props.setLimit(Number(e.target.value))}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((limit) => (
                  <option key={limit}>{limit}</option>
                ))}
              </select>{' '}
              次 · 可能多次计费
            </dd>
          </>
        )}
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

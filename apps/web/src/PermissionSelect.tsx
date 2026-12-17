import { approvalNames, type Permission } from '@chordwork/client';

const labels: Record<Permission, string> = {
  'workspace-write': '工作区可写',
  'read-only': '只读',
  none: '关闭文件访问',
};
interface Props {
  id?: string;
  value: Permission | 'inherit';
  projectDefault?: Permission;
  disabled: boolean;
  change: (mode: Permission | 'inherit') => void;
}
export default function PermissionSelect({ id, value, projectDefault, disabled, change }: Props) {
  const label = projectDefault ? '会话权限' : '项目默认权限';
  return (
    <select
      id={id}
      aria-label={label}
      className="permissionPicker"
      title={`${label} · 开启文件访问后，发送消息时会将项目绝对路径和根目录及所访问文件沿途的 AGENTS.md（如有）提供给所选模型`}
      value={value}
      disabled={disabled}
      onChange={(e) => change(e.target.value as Props['value'])}
    >
      {projectDefault && <option value="inherit">跟随项目 · {labels[projectDefault]}</option>}
      {Object.entries(labels).map(([key, name]) => (
        <option key={key} value={key}>
          {name}
        </option>
      ))}
    </select>
  );
}

export function ApprovalOptions({
  sandboxRequired,
  writable,
}: {
  sandboxRequired: boolean | undefined;
  writable: boolean;
}) {
  return (
    <>
      <option
        value="ask"
        data-detail={sandboxRequired ? '仅限沙箱，风险命令询问我' : '风险命令和提权询问我'}
      >
        {approvalNames.ask}
      </option>
      <option
        value="review"
        data-detail={
          sandboxRequired
            ? '仅限沙箱，独立审查风险命令'
            : writable
              ? '审查脚本与提权，高风险时询问我'
              : '只读会话提权时仍会询问我'
        }
      >
        {approvalNames.review}
      </option>
      <option
        value="full"
        disabled={sandboxRequired || !writable}
        data-detail={
          sandboxRequired
            ? '此项目强制使用离线沙箱'
            : !writable
              ? '需要先开启工作区写入'
              : '可联网、读写或删除账户可访问的文件'
        }
      >
        {approvalNames.full}
      </option>
    </>
  );
}

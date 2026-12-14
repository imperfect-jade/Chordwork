import type { Permission } from '@chordwork/client';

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
      title={`${label} · 开启文件访问后，发送消息时会将项目绝对路径提供给所选模型`}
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

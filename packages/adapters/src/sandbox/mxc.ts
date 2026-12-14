import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';

export function windowsForegroundAvailable() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return (
    process.platform === 'win32' &&
    ((major === 24 && (minor ?? 0) >= 21) ||
      (major === 26 && (minor ?? 0) >= 8) ||
      (major ?? 0) > 26)
  );
}

// Chordwork selects an explicit backend. The presence of another MXC backend is not a fallback.
export function mxcBackend(platform = process.platform) {
  if (platform === 'win32') return 'processcontainer';
  if (platform === 'linux') return 'bubblewrap';
}

type Backend = NonNullable<ReturnType<typeof mxcBackend>>;

export function configureContainerUi(request: ContainerRequest, enumeratePaths?: string[]) {
  request.ui = { disable: false, clipboard: 'none', allowInputInjection: false };
  request.containment = {
    type: 'processcontainer',
    config: {
      ...(enumeratePaths?.length && { filesystem: { enumeratePaths } }),
      ui: {
        isolation: 'container',
        desktopSystemControl: false,
        systemSettings: 'none',
        ime: false,
      },
    },
  };
}

export function offlineMxcRequest(
  backend: Backend,
  command: string,
  workingDirectory: string,
  filesystem: NonNullable<ContainerRequest['filesystem']>,
  environment: NonNullable<ContainerRequest['environment']>,
): ContainerRequest {
  return {
    containment: { type: backend },
    command,
    workingDirectory,
    filesystem,
    environment,
    inheritDefaultEnvironment: false,
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true },
    timeoutMs: 10000,
  };
}

export async function inspectMxc(
  backend: Backend | undefined,
  request: ContainerRequest | undefined,
  sdk?: Pick<typeof import('@microsoft/mxc-sdk/v1'), 'getPlatformSupport' | 'probe'>,
) {
  if (!backend) return { status: 'unsupported-platform' } as const;
  try {
    const { getPlatformSupport, probe } = sdk ?? (await import('@microsoft/mxc-sdk/v1'));
    const support = getPlatformSupport();
    if (!support.isSupported || !support.availableMethods.includes(backend))
      return { status: 'backend-unavailable', backend } as const;
    if (backend === 'processcontainer') {
      const { tier, probes } = probe(request);
      if (tier !== 'base-container' || !probes.baseContainerSupportsDenyPaths)
        return { status: 'policy-unavailable', backend } as const;
      if (request?.ui?.disable === false) {
        const ui = probes.uiCapabilities;
        if (
          !ui.canBlockClipboardRead ||
          !ui.canBlockClipboardWrite ||
          !ui.canBlockInputInjection ||
          !ui.canBlockExternalUiObjects ||
          !ui.canBlockGlobalUiNamespace
        )
          return { status: 'policy-unavailable', backend } as const;
      }
    }
    return { status: 'detected', backend } as const;
  } catch {
    return { status: 'discovery-failed', backend } as const;
  }
}

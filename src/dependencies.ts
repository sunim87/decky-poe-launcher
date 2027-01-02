export type Dependencies = { ok: boolean; error?: string; library?: string; dependencies?: { appid: number; name: string; installed: boolean }[] };

enum InstallState {
  Idle = 0,
  FreeLicense = 3,
  CDKey = 4,
  Password = 6,
  Config = 7,
  EULA = 8,
  Signup = 13,
  Complete = 14,
  Failed = 15,
  Canceled = 16,
}

type InstallInfo = {
  eInstallState: InstallState;
  rgAppIDs?: { nAppID: number }[];
  rgApps?: { nAppID: number }[];
  currentAppID?: number;
  errorDetail?: string;
};
type DownloadItem = { appid: number; active: boolean; paused: boolean; completed: boolean; queue_index: number };
type SteamInstaller = {
  URL?: { ExecuteSteamURL: (url: string) => void };
  Installs?: {
    GetInstallManagerInfo: () => Promise<InstallInfo>;
    SetCreateShortcuts?: (desktop: boolean, menu: boolean) => void;
    ContinueInstall: () => void;
  };
  Downloads?: {
    RegisterForDownloadItems?: (callback: (downloading: boolean, items: DownloadItem[]) => void) => { unregister(): void };
  };
};

const isActive = (state: InstallState) => state > InstallState.Idle && state < InstallState.Complete;
const needsInput = new Set([InstallState.FreeLicense, InstallState.CDKey, InstallState.Password, InstallState.EULA, InstallState.Signup]);
const queueTimeout = 30_000;
// Steam can report completion well before the files pass our check.
const completeTimeout = 5 * 60_000;

export async function ensureDependencies(
  steam: SteamInstaller,
  read: () => Promise<Dependencies>,
  progress: (message: string) => void,
  {
    wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
    now = () => Date.now(),
    guard = () => {},
  }: { wait?: (ms: number) => Promise<unknown>; now?: () => number; guard?: () => void } = {},
) {
  const check = async () => {
    guard();
    const reply = await read();
    guard();
    if (!reply.ok || !reply.dependencies) throw Error(reply.error || '필수 도구 설치 상태를 확인하지 못했습니다.');
    return reply.dependencies;
  };
  const tools = await check();
  const missing = tools.filter(tool => !tool.installed);
  if (!missing.length) return;

  const installs = steam.Installs;
  const url = steam.URL;
  if (!installs?.GetInstallManagerInfo || !url?.ExecuteSteamURL) {
    throw Error('Steam 설치 기능을 사용할 수 없습니다. Steam 라이브러리의 도구에서 Proton 10.0과 Steam Linux Runtime 3.0 (sniper)를 설치한 뒤 다시 시도하세요.');
  }

  const toolIds = new Set(tools.map(tool => tool.appid));
  let downloads: DownloadItem[] | undefined;
  const subscription = steam.Downloads?.RegisterForDownloadItems?.((_downloading, items) => { downloads = items; });
  try {
    for (const { appid, name } of missing) {
      const isInstalled = async () => (await check()).some(tool => tool.appid === appid && tool.installed);
      // Installing Proton can also queue or install the runtime.
      if (await isInstalled()) continue;
      const queued = () => downloads?.find(item => item.appid === appid && !item.completed &&
        (item.active || item.paused || item.queue_index >= 0));
      const matches = (info: InstallInfo) => {
        const apps = [...(info.rgAppIDs ?? []), ...(info.rgApps ?? [])];
        const ids = apps.map(app => app.nAppID);
        if (info.currentAppID) ids.push(info.currentAppID);
        return ids.includes(appid) && ids.every(id => toolIds.has(id));
      };

      const before = await installs.GetInstallManagerInfo();
      guard();
      let sawWizard = matches(before) && isActive(before.eInstallState);
      if (!queued() && !sawWizard) {
        if (isActive(before.eInstallState)) throw Error('다른 Steam 설치 창을 먼저 완료하거나 닫은 뒤 다시 시도하세요.');
        progress(`${name} 설치를 Steam에 요청하는 중…`);
        await url.ExecuteSteamURL(`steam://install/${appid}`);
      }

      const deadline = now() + 60 * 60 * 1000;
      let queueDeadline = now() + queueTimeout;
      let continued = false;
      let completed = false;
      let finishing = false;
      while (now() < deadline) {
        await wait(1000);
        if (await isInstalled()) {
          completed = true;
          break;
        }
        const download = queued();
        if (download) {
          queueDeadline = now() + queueTimeout;
          finishing = false;
          progress(download.paused
            ? `${name} 다운로드가 일시 정지됐습니다. Steam 다운로드에서 재개해 주세요.`
            : `${name} 다운로드·설치 중…`);
          continue;
        }

        const info = await installs.GetInstallManagerInfo();
        guard();
        const state = info.eInstallState;
        const current = matches(info);
        if (current && isActive(state)) sawWizard = true;
        if (current && (sawWizard || !matches(before) || state !== before.eInstallState)) {
          if (state === InstallState.Failed) {
            throw Error(`${name} 설치 실패. ${info.errorDetail || 'Steam 다운로드와 디스크 여유 공간을 확인하세요.'}`);
          }
          if (state === InstallState.Canceled) throw Error(`${name} 설치가 취소됐습니다. 런처 설치를 다시 눌러주세요.`);
          if (needsInput.has(state)) {
            queueDeadline = now() + queueTimeout;
            progress(`${name} 설치에 확인이 필요합니다. Steam 설치 창을 확인해 주세요.`);
            continue;
          }
          if (state === InstallState.Config && !continued) {
            await installs.SetCreateShortcuts?.(false, false);
            // ContinueInstall operates on the current Steam window, not a specific AppID.
            const latest = await installs.GetInstallManagerInfo();
            guard();
            if (isActive(latest.eInstallState) && !matches(latest)) {
              throw Error('다른 Steam 설치 창을 먼저 완료하거나 닫은 뒤 다시 시도하세요.');
            }
            if (latest.eInstallState !== InstallState.Config || !matches(latest)) continue;
            await installs.ContinueInstall();
            continued = true;
            queueDeadline = now() + queueTimeout;
          }
          if (state === InstallState.Complete) {
            // Extend the wait once. An install that never appears must still end.
            if (!finishing) queueDeadline = now() + completeTimeout;
            finishing = true;
            if (downloads === undefined || now() < queueDeadline) {
              progress(`${name} 설치 완료를 기다리는 중… Steam 다운로드에서 진행 상태를 확인할 수 있습니다.`);
              continue;
            }
          }
        }
        if (now() >= queueDeadline) {
          throw Error(`${name} 다운로드가 시작되지 않았습니다. Steam 다운로드 상태를 확인하거나 라이브러리의 도구에서 해당 항목을 설치한 뒤 런처 설치를 다시 눌러주세요.`);
        }
        progress(`${name} 다운로드 시작 대기 중…`);
      }
      if (!completed) throw Error(`${name} 설치 대기 시간이 초과됐습니다. Steam 다운로드 완료 후 런처 설치를 다시 눌러주세요.`);
    }
  } finally {
    subscription?.unregister();
  }
}

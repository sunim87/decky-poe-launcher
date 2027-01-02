import { callable, definePlugin, toaster, useQuickAccessVisible } from '@decky/api';
import { ButtonItem, DialogButton, Focusable, PanelSection, PanelSectionRow, staticClasses } from '@decky/ui';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { FaBalanceScale, FaCog, FaDragon } from 'react-icons/fa';
import { Dependencies, ensureDependencies } from './dependencies';
import { PriceSettings, refreshOverlay, startOverlay } from './priceCheck';

declare const SteamClient: any;
declare const App: any;
declare const appStore: any;
type Reply = { ok: boolean; error?: string; pending?: boolean; installed?: boolean; registered?: boolean; managed?: boolean; version?: string; appid?: number | null; existing?: number; occupiedIds?: number[]; name?: string; exe?: string; options?: string; home?: string; icon?: string; type?: number; data?: string };
const status = callable<[user: string], Reply>('status');
const dependencies = callable<[user: string], Dependencies>('installation_dependencies');
const prepare = callable<[user: string, created?: number], Reply>('prepare_install');
const finish = callable<[user: string, appid: number], Reply>('finish_install');
const removal = callable<[user: string], Reply>('prepare_remove');
const clean = callable<[user: string, appid: number], Reply>('finish_remove');
const artwork = callable<[name: string], Reply>('artwork');
function account() {
  const steamId = App.m_CurrentUser?.strSteamID;
  if (!steamId || !/^\d+$/.test(steamId)) throw Error('Steam 로그인 상태를 확인하세요.');
  const user = BigInt(steamId) & BigInt(0xffffffff);
  if (!user) throw Error('Steam 로그인 상태를 확인하세요.');
  return String(user);
}
function assertAccount(user: string) {
  if (user !== account()) throw Error('Steam 계정이 변경됐습니다. 현재 계정에서 다시 시도하세요.');
}
const checked = (reply: Reply) => { if (!reply?.ok) throw Error(reply?.error || '작업에 실패했습니다.'); return reply; };
const delay = (time: number) => new Promise(resolve => setTimeout(resolve, time));

async function waitLibrary(user: string, id: number, present: boolean) {
  for (let i = 0; i < 80; i++) {
    assertAccount(user);
    if (!!appStore.GetAppOverviewByAppID(id) === present) return;
    await delay(250);
  }
  throw Error('Steam 라이브러리 갱신을 확인하지 못했습니다. 다시 시도하세요.');
}
function assertStopped(id: number) {
  const overview = appStore.GetAppOverviewByAppID(id);
  if (overview?.BIsRunning?.() || overview?.bIsRunning) throw Error('게임과 런처를 모두 종료하세요.');
}

function checkLibrary(reply: Reply) {
  if (!reply.appid) return;
  assertStopped(reply.appid);
  if (reply.registered !== undefined && !!appStore.GetAppOverviewByAppID(reply.appid) !== reply.registered) {
    throw Error('Steam 바로가기와 저장 기록이 다릅니다. 라이브러리 갱신 후 다시 시도하세요.');
  }
}

// SteamClient targets the active account, even when a backend call was started
// under another one. Recheck after each asynchronous step before changing it.
function assertShortcut(user: string, id: number) {
  assertAccount(user);
  checkLibrary({ ok: true, appid: id, registered: true });
}

// The shortcut that AddShortcut created, until its registration is finished. Steam may
// switch accounts in between. Only the same account may then complete that entry.
const unfinishedKey = 'poe.launcher.unfinished.';
const unfinished = new Map<string, number | undefined>();
function rememberShortcut(user: string, id?: number) {
  unfinished.set(user, id);
  try {
    if (id) window.localStorage.setItem(unfinishedKey + user, String(id));
    else window.localStorage.removeItem(unfinishedKey + user);
  } catch { /* Kept for this session only. */ }
}
function createdShortcut(user: string) {
  if (unfinished.has(user)) return unfinished.get(user);
  try {
    const id = window.localStorage.getItem(unfinishedKey + user);
    return id && /^\d{10}$/.test(id) ? Number(id) : undefined;
  } catch { return undefined; }
}

async function install(user: string, progress: (message: string) => void) {
  progress('필수 Steam 도구 확인 중…');
  await ensureDependencies(SteamClient, () => dependencies(user), progress, { guard: () => assertAccount(user) });
  progress('런처 설치 파일 확인·설치 중…');
  checkLibrary(checked(await status(user)));
  assertAccount(user);
  const created = createdShortcut(user);
  const reply = checked(await (created ? prepare(user, created) : prepare(user)));
  assertAccount(user);
  if (![reply.name, reply.exe, reply.home, reply.options].every(text => typeof text === 'string' && text)) {
    throw Error('설치 준비 정보를 확인할 수 없습니다. 설치/복구를 다시 눌러 주세요.');
  }
  if (created && !reply.existing && !reply.occupiedIds?.includes(created) && appStore.GetAppOverviewByAppID(created)) {
    throw Error('Steam이 이전 바로가기를 저장하는 중입니다. 잠시 후 설치/복구를 다시 눌러 주세요.');
  }
  progress('Steam 바로가기 설정 중…');
  const rawId = reply.existing || await SteamClient.Apps.AddShortcut(reply.name, reply.exe, reply.home, reply.options);
  const id = rawId >>> 0;
  if (!Number.isInteger(rawId) || rawId < -0x80000000 || rawId > 0xffffffff || id < 0x80000000 || id === 0xffffffff) {
    throw Error('Steam 바로가기를 만들지 못했습니다. 설치/복구를 다시 눌러주세요.');
  }
  if (!reply.existing) {
    if (reply.occupiedIds?.includes(id)) throw Error('이미 사용 중인 바로가기 ID입니다. Steam에서 확인하세요.');
    rememberShortcut(user, id);
    await waitLibrary(user, id, true);
  }
  // Steam can expose the initial "bash" entry before it applies AddShortcut's other fields.
  assertShortcut(user, id);
  await SteamClient.Apps.SetShortcutExe(id, reply.exe);
  assertShortcut(user, id);
  await SteamClient.Apps.SetShortcutStartDir(id, reply.home);
  assertShortcut(user, id);
  await SteamClient.Apps.SetShortcutLaunchOptions(id, reply.options);
  assertShortcut(user, id);
  await SteamClient.Apps.SetShortcutName(id, reply.name);
  progress('Steam 바로가기 저장 확인 중…');
  for (let attempt = 0; ; attempt++) {
    assertShortcut(user, id);
    const result = await finish(user, id);
    if (result.ok) {
      if (createdShortcut(user)) rememberShortcut(user);
      break;
    }
    if (!result.pending || attempt >= 79) throw Error(result.error || 'Steam 바로가기 저장을 확인하지 못했습니다.');
    await delay(250);
  }
  progress('라이브러리 이미지 등록 중…');
  assertShortcut(user, id);
  await SteamClient.Apps.SetShortcutIcon(id, reply.icon);
  for (const name of ['capsule', 'hero', 'logo', 'wide']) {
    const image = checked(await artwork(name));
    assertShortcut(user, id);
    await SteamClient.Apps.ClearCustomArtworkForApp(id, image.type);
    await delay(300);
    assertShortcut(user, id);
    await SteamClient.Apps.SetCustomArtworkForApp(id, image.data, 'png', image.type);
  }
  assertShortcut(user, id);
  await SteamClient.Apps.SetCustomLogoPositionForApp(id, JSON.stringify({ pinnedPosition: 'BottomLeft', nWidthPct: 45, nHeightPct: 60 }));
}

async function uninstall(user: string, progress: (message: string) => void) {
  const reply = checked(await removal(user));
  assertAccount(user);
  const id = reply.appid;
  if (id) {
    checkLibrary(reply);
    progress('라이브러리 바로가기·이미지 제거 중…');
    if (appStore.GetAppOverviewByAppID(id)) {
      for (const type of [0, 1, 2, 3]) {
        assertShortcut(user, id);
        await SteamClient.Apps.ClearCustomArtworkForApp(id, type);
      }
      assertShortcut(user, id);
      await SteamClient.Apps.RemoveShortcut(id);
      await waitLibrary(user, id, false);
    }
  }
  progress('런처 파일 제거 중…');
  let last: Reply = { ok: false };
  for (let i = 0; i < 80; i++) {
    assertAccount(user);
    if (id) checkLibrary({ ok: true, appid: id, registered: false });
    last = await clean(user, id || 0);
    if (last.ok) return;
    if (!last.error?.includes('라이브러리 저장')) break;
    await delay(250);
  }
  checked(last);
}

type PanelState = { user?: string; current?: Reply; message: string; busy: boolean };

// Steam can remount the Decky panel while the tool installer is open.
let panel: PanelState = { message: '설치 상태 확인 중…', busy: false };
const panelListeners = new Set<() => void>();
let statusRequest = 0;
const readPanel = () => panel;
function subscribePanel(listener: () => void) {
  panelListeners.add(listener);
  return () => { panelListeners.delete(listener); };
}
function updatePanel(changes: Partial<PanelState>) {
  panel = { ...panel, ...changes };
  for (const listener of panelListeners) listener();
}

async function refreshPanel(afterAction = false) {
  const request = ++statusRequest;
  try {
    const user = account();
    const current = checked(await status(user));
    assertAccount(user);
    if (request === statusRequest) updatePanel({ user, current, message: '' });
  } catch (error) {
    if (request === statusRequest) updatePanel({ user: undefined, current: undefined, message: String(error) });
    if (afterAction) throw error;
  }
}

async function run(remove: boolean) {
  if (panel.busy) return;
  ++statusRequest;
  updatePanel({ busy: true });
  const progress = (message: string) => updatePanel({ message });
  try {
    const user = panel.user ?? account();
    assertAccount(user);
    if (remove) await uninstall(user, progress); else await install(user, progress);
    assertAccount(user);
    await refreshPanel(true);
    assertAccount(user);
    const { current } = readPanel();
    // Other Steam accounts may still own the shared runtime after removal.
    if (remove && (current?.managed || current?.registered))
      throw Error('제거 상태가 일치하지 않습니다. Steam 라이브러리와 설치 상태를 다시 확인하세요.');
    if (!remove && !(current?.installed && current.registered && current.managed))
      throw Error('설치 상태가 일치하지 않습니다. Steam 라이브러리를 확인하고 설치/복구를 다시 눌러 주세요.');
    const message = remove ? '런처·라이브러리 제거 완료. 게임 파일과 저장 데이터는 보존했습니다.' : '설치 완료. 라이브러리의 POE2 Launcher에서 실행하세요.';
    updatePanel({ message });
    toaster.toast({ title: 'POE Launcher', body: message });
  } catch (error) {
    await refreshPanel();
    updatePanel({ message: String(error) });
  } finally {
    updatePanel({ busy: false });
    refreshOverlay();
  }
}

function LauncherStatus({current}: {current?: Reply}) {
  const ready = current?.installed && current.registered;
  return <div style={{display:'flex', gap:8, justifyContent:'space-between', fontSize:13, color:ready?'#8ceacb':'#ffd99c'}}>
    <span>{!current ? '설치 상태 미확인' : ready ? '런처 설치됨' : current.installed ? '등록 필요' : '런처 미설치'}</span>
    {current?.installed && current.version && <span style={{color:'#d1dce6',overflowWrap:'anywhere'}}>{current.version}</span>}
  </div>;
}

function Content() {
  const { current, message, busy } = useSyncExternalStore(subscribePanel, readPanel);
  const [view, setView] = useState<'prices' | 'manage'>();
  const manage = busy || (view ? view === 'manage' : !current?.installed || !current.registered || !!message);
  const visible = useQuickAccessVisible();
  useEffect(() => { if (visible && !readPanel().busy) void refreshPanel(); }, [visible]);
  return <>
    <PanelSection>
      <PanelSectionRow><LauncherStatus current={current}/></PanelSectionRow>
      <PanelSectionRow>
        <Focusable flow-children="row" style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:5,marginTop:10}}>
          {(['prices','manage'] as const).map(id => {
            const active = manage === (id === 'manage');
            return <DialogButton key={id} aria-pressed={active} disabled={busy} onClick={() => setView(id)}
              style={{minWidth:0,padding:'0 3px',fontSize:14,borderBottom:active?'3px solid #f6c37a':'3px solid transparent'}}>
              {id === 'prices' ? <><FaBalanceScale aria-hidden/> 시세 조회</> : <><FaCog aria-hidden/> 런처 관리</>}
            </DialogButton>;
          })}
        </Focusable>
      </PanelSectionRow>
    </PanelSection>
    {manage ? <>
      <PanelSection title="POE1 · POE2">
        <PanelSectionRow><div style={{fontSize:14,lineHeight:1.55}}>
          {current?.registered ? 'Steam 라이브러리 등록됨' : 'Steam 라이브러리에 런처를 추가합니다.'}
          <div style={{color:'#b4c8d7',fontSize:13}}>MAKO · LSFG-VK · FSR 4.1.2 Lite</div>
        </div></PanelSectionRow>
        <PanelSectionRow><ButtonItem layout="below" disabled={busy} onClick={() => { setView('manage'); void run(false); }}>
          {busy ? '작업 중…' : current?.installed ? '런처 설치/복구' : '런처 설치'}
        </ButtonItem></PanelSectionRow>
        <PanelSectionRow><div role="status" style={{ fontSize:13,lineHeight:1.5,whiteSpace:'pre-wrap',overflowWrap:'anywhere',
          color:message?'#ffe0a6':'#b4c8d7',marginTop:6 }}>{message || '게임과 런처를 먼저 종료하세요. Proton 10.0과 Steam Linux Runtime 3.0이 없으면 함께 설치합니다.'}</div></PanelSectionRow>
      </PanelSection>
      {current?.managed && <PanelSection title="런처 제거">
        <PanelSectionRow><ButtonItem layout="below" disabled={busy} onClick={() => void run(true)}
          description="POE 게임 파일과 저장 데이터는 유지됩니다.">런처 및 라이브러리 제거</ButtonItem></PanelSectionRow>
      </PanelSection>}
    </> : <PriceSettings/>}
  </>;
}

export default definePlugin(() => ({
  name: 'Decky POE Launcher', titleView: <div className={staticClasses.Title}>POE Launcher</div>,
  content: <Content />, icon: <FaDragon />,
  onDismount: startOverlay(async () => (await status(account())).appid ?? undefined),
}));

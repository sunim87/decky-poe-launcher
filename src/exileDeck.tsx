import { callable, toaster } from '@decky/api';
import { ButtonItem, DialogButton, DropdownItem, ModalRoot, Navigation, PanelSection, PanelSectionRow, Router, showModal, ToggleField } from '@decky/ui';
import { useEffect, useState } from 'react';
import { bindHotkey, HOTKEYS } from './exileHotkey';

type Mod = { label: string; minimum: number };
type Item = { label: string; baseLabel: string; rarity: string; selected: number[]; mods: Mod[]; stack?: number; corrupted: boolean; level?: number; quality?: number };
type Price = { currency: string; amount: number };
type Quote = {
  error?: string; exchange?: Price & { total: number };
  groups?: { currency: string; low: number; median: number; count: number }[];
  rows?: Price[];
};
const marketOptions = [
  { data: 'auto', label: '자동 선택' },
  { data: 'kakao', label: '카카오' },
  { data: 'global', label: '글로벌' },
] as const;
type MarketMode = typeof marketOptions[number]['data'];
type Market = Exclude<MarketMode, 'auto'>;
type Capture = { error?: string; inactive?: boolean; item?: Item; serial: number; market: Market };
const capture = callable<[MarketMode], Capture>('exiledeck_capture');
const lookup = callable<[number, string, number[]], Quote>('exiledeck_price');
const getLeagues = callable<[], string[] | {error: string}>('exiledeck_leagues');
const prefix = 'poe.exiledeck.';
function load(field: string) {
  try { return window.localStorage.getItem(prefix + field); } catch { return null; }
}
function save(field: string, value: string) {
  try { window.localStorage.setItem(prefix + field, value); }
  catch { toast('설정을 저장할 수 없어 이번 세션에만 적용합니다.'); }
}
const toast = (body: string) => toaster.toast({ title: 'ExileDeck · POE2', body });
const format = (value: number) => value.toLocaleString('ko-KR', { maximumSignificantDigits: 5 });
const leagueName = (name: string) => name === 'Standard' ? '스탠다드' : name === 'Hardcore' ? '하드코어' : name;
let league = load('league') || 'Standard';
let marketMode = marketOptions.find(option => option.data === load('market'))?.data ?? 'auto';
let leagues = Array.from(new Set(['Standard', league]));
let key = HOTKEYS.find(k => k === load('key')) || HOTKEYS[0];
let enabled = load('enabled') === '1';

function Result({ result, stack }: {result: Quote; stack: number}) {
  if (result.error) return <div role="alert" style={{ color: '#ffd3aa' }}>{result.error}</div>;
  const ex = result.exchange;
  if (ex) return <>
    <div style={{ color: '#7de5c4', fontSize: 22 }}>{format(ex.total)} {ex.currency}</div>
    <div>{stack}개 합계 · 개당 {format(ex.amount)} {ex.currency} · poe.ninja 추정가</div>
  </>;
  if (!result.rows?.length) return <div>가격이 표시된 매물이 없습니다. 리그를 확인하거나 옵션을 줄여 보세요.</div>;
  return <>
    <div>거래소 낮은 호가 {result.rows.length}건 · 실제 체결가는 다를 수 있습니다.</div>
    {result.groups?.map(g => <div key={g.currency} style={{ color: '#7de5c4', marginTop: 5 }}>
      {g.currency} {g.count}건　최저 {format(g.low)}　중앙값 {format(g.median)}
    </div>)}
    <div style={{ marginTop: 6, color: '#c3d2de', fontSize: 13 }}>
      {result.rows.map(p => format(p.amount) + ' ' + p.currency).join('  ·  ')}
    </div>
  </>;
}

// Open the modal only after Ctrl+C so that POE2 keeps focus during the copy.
function PriceModal({ item, serial, market, closeModal }: { item: Item; serial: number; market: Market; closeModal?: () => void }) {
  const source = item.rarity === 'Currency' ? 'poe.ninja' : market === 'kakao' ? '카카오 거래소' : '글로벌 거래소';
  const [selected, setSelected] = useState(item.selected);
  const [search, setSearch] = useState(item.selected);
  const [result, setResult] = useState<Quote>();
  const dirty = selected.join() !== search.join();
  useEffect(() => {
    let active = true;
    lookup(serial, league, search).then(q => { if (active) setResult(q); })
      .catch(() => { if (active) setResult({error: '시세 조회 서비스와 연결이 끊어졌습니다.'}); });
    return () => { active = false; };
  }, [serial, search]);
  return <ModalRoot closeModal={closeModal} onCancel={closeModal} bAllowFullSize>
    <div style={{ width: 'min(580px, 76vw)', maxHeight: '74vh', overflowY: 'auto', color: '#e6edf2', fontSize: 15, lineHeight: 1.45 }}>
      <div style={{ color: '#adc6da', letterSpacing: '.5px', fontSize: 13 }}>EXILEDECK　/　POE2　·　{source}　·　{leagueName(league)}</div>
      <div style={{ fontSize: 21, color: '#f1d4a1', margin: '5px 0 10px' }}>
        {item.label}{item.baseLabel !== item.label && ' · ' + item.baseLabel}{item.corrupted && ' · 타락'}
        {item.level && ' · Lv.' + item.level}{item.quality != null && ' · 퀄리티 ' + item.quality + '%'}
      </div>
      <div aria-live="polite" style={{ background: '#122432', padding: '12px 15px', borderRadius: 5 }}>
        {dirty ? '조건이 변경됐습니다. 아래 버튼으로 다시 조회하세요.' :
          result ? <Result result={result} stack={item.stack || 1}/> : '시세를 조회하고 있습니다…'}
      </div>
      {item.rarity !== 'Currency' && item.rarity !== 'Gem' &&
        <div style={{ margin: '12px 0 5px', fontSize: 13 }}>
          {selected.length ? '선택한 옵션만 비교 · 수치의 약 80% 이상' : '기본 아이템과 희귀도 기준 · 옵션 미반영'}
        </div>}
      {item.mods.map((m, i) => <ToggleField key={i} checked={selected.includes(i)}
        label={m.label + '　≥ ' + format(m.minimum)} disabled={!result}
        onChange={on => setSelected(prev => on ? [...prev, i].sort((a,b) => a-b) : prev.filter(n => n !== i))}/>)}
      <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
        <DialogButton disabled={!result} onClick={() => { setResult(undefined); setSearch([...selected]); }}>다시 조회</DialogButton>
        <DialogButton onClick={closeModal}>닫기</DialogButton>
      </div>
    </div>
  </ModalRoot>;
}

let modal: ReturnType<typeof showModal> | undefined;
let pending = false;
let generation = 0;
let lastPress = -Infinity;
const sideMenu = () => window.SteamUIStore?.GetFocusedWindowInstance?.()?.MenuStore;
function returnFocus() {
  if (sideMenu()?.GetQuickAccessTab?.() === 999) Navigation.CloseSideMenus();
}
function dismiss() {
  generation++;
  pending = false;
  const old = modal;
  modal = undefined;
  if (old) { old.Close(); returnFocus(); }
}
async function press() {
  if (performance.now() - lastPress < 350) return;
  lastPress = performance.now();
  if (modal) return dismiss();
  if (pending || !enabled || sideMenu()?.IsAnySideMenuVisible?.()) return;
  pending = true;
  const id = ++generation;
  try {
    const response = await capture(marketMode);
    if (id !== generation || response.inactive || sideMenu()?.IsAnySideMenuVisible?.()) return;
    if (!response.item) return toast(response.error || '아이템을 읽지 못했습니다.');
    const closed = () => {
      if (id === generation && modal) { modal = undefined; returnFocus(); }
    };
    Navigation.OpenQuickAccessMenu(999);
    modal = showModal(<PriceModal item={response.item} serial={response.serial} market={response.market} closeModal={dismiss}/>, undefined, {
      strTitle: 'ExileDeck · POE2', bNeverPopOut: true, fnOnClose: closed,
    });
    void modal.ClosedPromise?.then(closed);
  } catch {
    if (id === generation) {
      returnFocus();
      toast('조회창을 열 수 없습니다. Decky 플러그인을 확인해 주세요.');
    }
  } finally {
    if (generation === id) pending = false;
  }
}

declare const SteamClient: any;
declare const appStore: any;
let detach: (() => void) | undefined;
let lifetime: {unregister(): void} | undefined;
let getApp: (() => Promise<number | undefined>) | undefined;
let activation = 0;
function configure() {
  const version = ++activation;
  dismiss();
  detach?.();
  detach = undefined;
  lifetime?.unregister();
  lifetime = undefined;
  if (!enabled || !getApp) return;
  function running(on: boolean) {
    if (version !== activation) return;
    if (on) detach = bindHotkey(key, press);
    else { detach?.(); detach = undefined; dismiss(); }
  }
  // Steam can report app 0 for non-Steam shortcuts. Backend checks the
  // committed POE2 handoff again on every press, including this fallback.
  void getApp().then(id => {
    if (version !== activation) return;
    const api = SteamClient.GameSessions?.RegisterForAppLifetimeNotifications ? SteamClient.GameSessions : SteamClient.Apps;
    function foreground() {
      return id && (Number(window.SteamUIStore?.MainRunningAppID ?? Router?.MainRunningAppID) >>> 0) === id;
    }
    lifetime = api?.RegisterForAppLifetimeNotifications?.((e: {unAppID: number; bRunning: boolean}) => {
      if (!e.unAppID && !e.bRunning && foreground()) return;
      if (!id || !e.unAppID || (e.unAppID >>> 0) === id) running(e.bRunning);
    });
    const app = id && appStore.GetAppOverviewByAppID(id);
    running(!lifetime || !app || !!foreground() || !!(app.BIsRunning?.() ?? app.bIsRunning ?? true));
  }).catch(() => running(true));
}

export function startOverlay(app: () => Promise<number | undefined>) {
  getApp = app;
  configure();
  return () => { getApp = undefined; configure(); };
}

export function PriceSettings() {
  const [on, setOn] = useState(enabled);
  const [button, setButton] = useState(key);
  const [market, setMarket] = useState(marketMode);
  const [current, setCurrent] = useState(league);
  const [choices, setChoices] = useState(leagues);
  const [loading, setLoading] = useState(false);
  async function refresh() {
    setLoading(true);
    try {
      const list = await getLeagues();
      if (!Array.isArray(list)) return toast(list.error);
      leagues = Array.from(new Set(['Standard', ...list, league]));
      setChoices(leagues);
    } catch { toast('리그 목록을 불러올 수 없습니다.'); }
    finally { setLoading(false); }
  }
  return <PanelSection title="ExileDeck · 베타">
    <PanelSectionRow><ToggleField label="POE2 한글 시세 조회" checked={on} onChange={value => {
      enabled = value; setOn(value); save('enabled', value ? '1' : '0'); configure();
    }}/></PanelSectionRow>
    {on && <>
      <PanelSectionRow><DropdownItem label="단축키" selectedOption={button} rgOptions={HOTKEYS.map(data => ({data, label: data}))}
        onChange={({data}) => { key = data; setButton(key); save('key', key); configure(); }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="거래소" selectedOption={market} rgOptions={[...marketOptions]}
        description={market === 'auto' ? 'POE2 실행 계정에 맞춰 선택합니다.' : '장비와 젬을 선택한 거래소에서 조회합니다.'}
        onChange={({data}) => { marketMode = data; setMarket(marketMode); save('market', marketMode); dismiss(); }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="거래 리그" selectedOption={current} rgOptions={choices.map(data => ({data, label: leagueName(data)}))}
        onChange={({data}) => { league = data; setCurrent(league); save('league', league); dismiss(); }}/></PanelSectionRow>
      <PanelSectionRow><ButtonItem layout="below" disabled={loading} onClick={() => void refresh()}>
        {loading ? '불러오는 중…' : '리그 목록 불러오기'}
      </ButtonItem></PanelSectionRow>
    </>}
    <PanelSectionRow><div style={{ fontSize: 12, lineHeight: 1.5 }}>
      소지품에서 설명을 띄우고 {button}를 누르세요. Ctrl+C로 클립보드를 갱신하고 거래소에 검색 조건을 보냅니다. 화폐·룬은 poe.ninja를 사용합니다. GGG와 무관한 비공식 도구입니다.
    </div></PanelSectionRow>
  </PanelSection>;
}

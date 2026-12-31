import { callable, toaster } from '@decky/api';
import { ButtonItem, DialogButton, DropdownItem, ModalRoot, Navigation, PanelSection, PanelSectionRow, Router, showModal, ToggleField } from '@decky/ui';
import { useEffect, useRef, useState } from 'react';
import { bindHotkey, HOTKEYS } from './exileHotkey';

type Mod = { id: string; label: string; minimum: number; roll: number; step?: number };
type Item = { label: string; baseLabel: string; rarity: string; selected: number[]; mods: Mod[]; stack?: number; corrupted: boolean; level?: number; quality?: number; uncut?: boolean };
type Price = { currency: string; amount: number; indexed?: number };
type Quote = {
  error?: string; checkedAt?: number; exchange?: Price & { total: number; checkedAt?: number };
  groups?: { currency: string; low: number; median: number; count: number }[];
  rows?: Price[]; matches?: number | null;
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
const lookup = callable<[number, string, number[], number[]], Quote>('exiledeck_price');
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
const askingPrice = (value: number) => value.toLocaleString('ko-KR', { maximumSignificantDigits: 15 });
const leagueName = (name: string) => name === 'Standard' ? '스탠다드' : name === 'Hardcore' ? '하드코어' : name;
let league = load('league') || 'Standard';
let marketMode = marketOptions.find(option => option.data === load('market'))?.data ?? 'auto';
let leagues = Array.from(new Set(['Standard', league]));
let key = HOTKEYS.find(k => k === load('key')) || HOTKEYS[0];
let enabled = load('enabled') === '1';

function listingAge(indexed?: number) {
  if (!indexed) return '시간 미상';
  const minutes = Math.floor((Date.now() / 1000 - indexed) / 60);
  if (minutes < -1) return '시간 미상';
  if (minutes < 1) return '방금';
  if (minutes < 60) return minutes + '분 전';
  if (minutes < 1440) return Math.floor(minutes / 60) + '시간 전';
  return Math.floor(minutes / 1440) + '일 전';
}

function Result({ result, stack }: {result: Quote; stack: number}) {
  if (result.error) return <div role="alert" style={{ color: '#ffd3aa' }}>{result.error}</div>;
  const ex = result.exchange;
  if (ex) return <>
    <div style={{ color: '#7de5c4', fontSize: 22 }}>{format(ex.total)} {ex.currency}</div>
    <div>{stack}개 합계 · 개당 {format(ex.amount)} {ex.currency} · poe.ninja 추정가</div>
  </>;
  if (!result.rows?.length) return <div>{result.matches
    ? `검색 결과 ${result.matches.toLocaleString('ko-KR')}건 중 조회한 매물에서 가격을 확인할 수 없습니다.`
    : '가격이 표시된 매물이 없습니다. 리그를 확인하거나 옵션을 줄여 보세요.'}</div>;
  return <>
    <div>{result.matches != null && `검색 ${result.matches.toLocaleString('ko-KR')}건 중 `}
      낮은 호가 {result.rows.length}건 기준 · 실제 체결가는 다를 수 있습니다.</div>
    {result.groups?.map(g => <div key={g.currency} style={{ color: '#7de5c4', marginTop: 5 }}>
      {g.currency} {g.count}건　최저 {askingPrice(g.low)}　중앙값 {askingPrice(g.median)}
    </div>)}
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '3px 18px', marginTop: 8, fontSize: 14 }}>
      {result.rows.map((p, i) => <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <span>{askingPrice(p.amount)} {p.currency}</span>
        <span style={{ color: '#a8c1d2', whiteSpace: 'nowrap' }}>{listingAge(p.indexed)}</span>
      </div>)}
    </div>
  </>;
}

const percentages = [50, 60, 70, 75, 80, 85, 90, 95, 100].map(data => ({data, label: data + '%'}));
const isCount = (m: Mod) => ['type.ilvl', 'equipment.total_augment_sockets', 'misc.gem_sockets'].includes(m.id);
const stepSize = (m: Mod) => m.step ?? (m.roll < 1 ? .01 : Number.isInteger(m.roll) || m.roll >= 100 ? 1 : .1);
function scaled(m: Mod, percent: number) {
  if (percent === 100) return m.roll;
  if (percent === 80) return m.minimum;
  if (!m.step && Number.isInteger(m.roll)) return Math.max(1, Math.floor(m.roll * percent / 100));
  return Math.min(m.roll, Math.max(.01, Math.round(m.roll * percent) / 100));
}

// Open the modal only after Ctrl+C so that POE2 keeps focus during the copy.
function PriceModal({ item, serial, market, league, closeModal }: {
  item: Item; serial: number; market: Market; league: string; closeModal?: () => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const source = item.rarity === 'Currency' ? 'poe.ninja' : market === 'kakao' ? '카카오 거래소' : '글로벌 거래소';
  const [selected, setSelected] = useState(item.selected);
  const [minimums, setMinimums] = useState(() => item.mods.map(m => m.minimum));
  const [percent, setPercent] = useState(80);
  const [search, setSearch] = useState({selected, minimums, percent});
  const [result, setResult] = useState<Quote>();
  const checkedAt = result?.exchange?.checkedAt ?? result?.checkedAt;
  const totals = item.mods.flatMap((m, i) => m.id.startsWith('pseudo.') ? [i] : []);
  const dirty = selected.join() !== search.selected.join() || selected.some(i => minimums[i] !== search.minimums[i]);
  function adjust(i: number, direction: number) {
    const m = item.mods[i];
    const step = stepSize(m);
    setMinimums(prev => prev.map((n, j) => j !== i ? n :
      Math.min(m.roll, Math.max(step, Math.round((n + direction * step) * 100) / 100))));
    if (!isCount(m)) setPercent(0);
  }
  useEffect(() => {
    let active = true;
    // A discarded mount must not take the only in-flight price request.
    queueMicrotask(() => {
      if (!active) return;
      lookup(serial, league, search.selected, search.minimums).then(q => { if (active) setResult(q); })
        .catch(() => { if (active) setResult({error: '시세 조회 서비스와 연결이 끊어졌습니다.'}); });
    });
    return () => { active = false; };
  }, [serial, league, search]);
  return <ModalRoot closeModal={closeModal} onCancel={closeModal} bAllowFullSize>
    <div style={{ width: 'min(580px, 76vw)', maxHeight: '74vh', display: 'flex', flexDirection: 'column', color: '#e6edf2', fontSize: 15, lineHeight: 1.45 }}>
      <div style={{ color: '#adc6da', letterSpacing: '.5px', fontSize: 13 }}>EXILEDECK　/　POE2　·　{source}　·　{leagueName(league)}</div>
      <div style={{ fontSize: 21, color: '#f1d4a1', margin: '5px 0 10px' }}>
        {item.uncut ? item.baseLabel : item.label}
        {!item.uncut && item.baseLabel !== item.label && ' · ' + item.baseLabel}{item.corrupted && ' · 타락'}
        {!item.uncut && !!item.level && ' · Lv.' + item.level}{item.quality != null && ' · 퀄리티 ' + item.quality + '%'}
      </div>
      <div ref={body} style={{ overflowY: 'auto', paddingRight: 5 }}>
        <div aria-live="polite" style={{ background: '#122432', padding: '12px 15px', borderRadius: 5 }}>
          {dirty ? '조건이 변경됐습니다. 다시 조회하거나 변경을 취소하세요.' :
            result ? <Result result={result} stack={item.stack || 1}/> : '시세를 조회하고 있습니다…'}
          {!dirty && checkedAt != null && <div style={{ fontSize: 13, color: '#adc6da', marginTop: 6 }}>
            가격 조회 {new Date(checkedAt * 1000).toLocaleTimeString('ko-KR', { hour12: false })} · 동일 조건 최대 {result?.exchange ? 5 : 3}분간 재사용
          </div>}
        </div>
        {item.mods.length > 0 && <>
          {item.mods.some(m => !isCount(m)) && <DropdownItem label="옵션·DPS 최소 기준" disabled={!result}
            rgOptions={percent ? percentages : [{ data: 0, label: '직접 조절' }, ...percentages]} selectedOption={percent}
            onChange={({data}) => {
              const value = Number(data);
              if (!value) return;
              setPercent(value);
              setMinimums(prev => item.mods.map((m,i) => isCount(m) ? prev[i] : scaled(m, value)));
            }}/>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 6, margin: '8px 0' }}>
            <DialogButton disabled={!result} onClick={() => setSelected(item.mods.map((_, i) => i))}>전체 선택</DialogButton>
            {totals.length > 0 && totals.length < item.mods.length &&
              <DialogButton disabled={!result} onClick={() => setSelected(totals)}>합계만 선택</DialogButton>}
            <DialogButton disabled={!result} onClick={() => setSelected([])}>전체 해제</DialogButton>
            <DialogButton disabled={!result} onClick={() => {
              setSelected(item.selected);
              setMinimums(item.mods.map(m => m.minimum));
              setPercent(80);
            }}>처음 조건</DialogButton>
          </div>
          <div style={{ color: '#adc6da', fontSize: 13 }}>검색 조건 {selected.length}개 · 켠 조건은 모두 충족해야 합니다.</div>
          {item.mods.map((m, i) => {
            const checked = selected.includes(i);
            return <div key={m.id} style={{ display: 'flex', gap: 6, alignItems: 'center', borderBottom: '1px solid #344858' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ToggleField checked={checked} label={m.label} disabled={!result}
                  onChange={on => setSelected(prev => on === prev.includes(i) ? prev :
                    on ? [...prev, i].sort((a,b) => a-b) : prev.filter(n => n !== i))}/>
              </div>
              <DialogButton style={{ minWidth: 38, width: 38, padding: 0 }} aria-label={m.label + ' 최소값 낮추기'}
                disabled={!result || !checked || minimums[i] <= stepSize(m)}
                onClick={() => adjust(i, -1)}>−</DialogButton>
              <span style={{ minWidth: 66, textAlign: 'center', color: checked ? '#7de5c4' : '#a4b3bd' }}>≥ {minimums[i].toLocaleString('ko-KR')}</span>
              <DialogButton style={{ minWidth: 38, width: 38, padding: 0 }} aria-label={m.label + ' 최소값 높이기'}
                disabled={!result || !checked || minimums[i] >= m.roll} onClick={() => adjust(i, 1)}>+</DialogButton>
            </div>;
          })}
        </>}
      </div>
      <div style={{ display: 'flex', gap: 10, marginTop: 12, flexShrink: 0 }}>
        <DialogButton disabled={!result} onClick={() => {
          if (body.current) body.current.scrollTop = 0;
          setResult(undefined);
          setSearch({selected, minimums, percent});
        }}>다시 조회</DialogButton>
        {dirty && <DialogButton onClick={() => {
          if (body.current) body.current.scrollTop = 0;
          setSelected(search.selected);
          setMinimums(search.minimums);
          setPercent(search.percent);
        }}>변경 취소</DialogButton>}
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
  try {
    if (sideMenu()?.GetQuickAccessTab?.() === 999) Navigation.CloseSideMenus();
  } catch { /* Steam may have closed the menu before plugin shutdown. */ }
}
function dismiss() {
  generation++;
  pending = false;
  const old = modal;
  modal = undefined;
  if (old) {
    try { old.Close(); } catch { /* Already disposed by Steam. */ }
    returnFocus();
  }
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
    modal = showModal(<PriceModal key={response.serial} item={response.item} serial={response.serial}
      market={response.market} league={league} closeModal={dismiss}/>, undefined, {
      strTitle: 'ExileDeck · POE2', bNeverPopOut: true, fnOnClose: closed,
    });
    void modal.ClosedPromise?.then(closed, closed);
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
  try { lifetime?.unregister(); } catch { /* Steam disconnected. */ }
  lifetime = undefined;
  if (!enabled || !getApp) return;
  function running(on: boolean) {
    if (version !== activation) return;
    if (on) detach ??= bindHotkey(key, press);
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
  const leagueOptions = choices.map(data => ({data, label: leagueName(data)}));
  if (!choices.includes(current)) leagueOptions.push({data: current, label: leagueName(current) + ' · 목록에 없음'});
  const [loading, setLoading] = useState(false);
  async function refresh() {
    const version = activation;
    setLoading(true);
    try {
      const list = await getLeagues();
      if (version !== activation) return;
      if (!Array.isArray(list)) return toast(list.error);
      leagues = Array.from(new Set(['Standard', ...list]));
      setChoices(leagues);
    } catch { if (version === activation) toast('리그 목록을 불러올 수 없습니다.'); }
    finally { setLoading(false); }
  }
  return <PanelSection title="ExileDeck · 베타">
    <PanelSectionRow><ToggleField label="POE2 한글 시세 조회" checked={on} onChange={value => {
      if (value === enabled) return;
      enabled = value; setOn(value); save('enabled', value ? '1' : '0'); configure();
    }}/></PanelSectionRow>
    {on && <>
      <PanelSectionRow><DropdownItem label="단축키" selectedOption={button} rgOptions={HOTKEYS.map(data => ({data, label: data}))}
        onChange={({data}) => {
          if (data === key) return;
          key = data; setButton(key); save('key', key); configure();
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="거래소" selectedOption={market} rgOptions={[...marketOptions]}
        description={market === 'auto' ? 'POE2 실행 계정에 맞춰 선택합니다.' : '장비와 젬을 선택한 거래소에서 조회합니다.'}
        onChange={({data}) => {
          if (data === marketMode) return;
          marketMode = data; setMarket(marketMode); save('market', marketMode); dismiss();
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="거래 리그" selectedOption={current} rgOptions={leagueOptions}
        onChange={({data}) => {
          if (data === league) return;
          league = data; setCurrent(league); save('league', league); dismiss();
        }}/></PanelSectionRow>
      <PanelSectionRow><ButtonItem layout="below" disabled={loading} onClick={() => void refresh()}>
        {loading ? '불러오는 중…' : '리그 목록 불러오기'}
      </ButtonItem></PanelSectionRow>
    </>}
    <PanelSectionRow><div style={{ fontSize: 12, lineHeight: 1.5 }}>
      소지품에서 설명을 띄우고 {button}를 누르세요. Ctrl+C로 클립보드를 갱신하고 거래소에 검색 조건을 보냅니다. 화폐·룬은 poe.ninja를 사용합니다. GGG와 무관한 비공식 도구입니다.
    </div></PanelSectionRow>
  </PanelSection>;
}

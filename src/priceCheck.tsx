import { callable, toaster } from '@decky/api';
import { ButtonItem, DialogButton, DropdownItem, Focusable, ModalRoot, Navigation, PanelSection, PanelSectionRow, Router, showModal, ToggleField } from '@decky/ui';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { bindHotkey, HOTKEYS } from './priceHotkey';
import { canRestore, checkedTime, Comparison, duration, lifetimeMinutes, QualityNote, Result, retryEnd, RetryNotice, retryTime, thresholdText, useQuoteExpiry } from './priceQuotes';
import type { Mod, Quote, Search, TradeOptions } from './priceQuotes';

type Item = { label: string; baseLabel: string; rarity: string; selected: number[]; most?: number[]; mostFiltered?: (number[] | null)[]; mods: Mod[]; unread?: string[]; unreadCount?: number; stack?: number; maxStack?: number; uniqueChoices?: { label: string }[]; officialOnly?: boolean; corrupted: boolean; twiceCorrupted?: boolean; mirrored?: boolean; sanctified?: boolean; level?: number; quality?: number; uncut?: boolean };
const marketOptions = [
  { data: 'auto', label: '자동 선택' },
  { data: 'kakao', label: '카카오' },
  { data: 'global', label: '글로벌' },
] as const;
type MarketMode = typeof marketOptions[number]['data'];
type Market = Exclude<MarketMode, 'auto'>;
type Capture = { error?: string; inactive?: boolean; expiresAt?: number; item?: Item; serial: number; market: Market };
const capture = callable<[MarketMode, boolean?], Capture>('price_check_capture');
const lookup = callable<[number, string, number[], number[], boolean?, boolean?, (TradeOptions & {uniqueIndex?:number})?], Quote>('price_check_quote');
type LeagueList = { market: Market; choices: { data: string; label: string }[] };
const isMarket = (market: unknown) => market === 'kakao' || market === 'global';
const isLeagueList = (list: any): list is LeagueList => isMarket(list?.market) && Array.isArray(list.choices) &&
  !!list.choices.length && list.choices.every((c: any) => !!c && isText(c.data) && isText(c.label));
const getLeagues = callable<[MarketMode], LeagueList | {error: string; retryAfter?: number; retryAt?: number}>('price_check_leagues');
const prefix = 'poe.pricecheck.';
function load(field: string) {
  try {
    return window.localStorage.getItem(prefix + field) ?? window.localStorage.getItem('poe.exiledeck.' + field);
  } catch { return null; }
}
// Save every field or none. Half of a league choice would be another choice after a restart.
function saveAll(values: Record<string, string>) {
  const old: [string, string | null][] = [];
  try {
    for (const field of Object.keys(values)) old.push([prefix + field, window.localStorage.getItem(prefix + field)]);
    for (const [field, value] of Object.entries(values)) window.localStorage.setItem(prefix + field, value);
  } catch {
    try {
      // Free the space first, so that the earlier values fit again.
      for (const [name] of old) window.localStorage.removeItem(name);
      for (const [name, value] of old) if (value != null) window.localStorage.setItem(name, value);
    } catch { /* Storage is unavailable. */ }
    toast('설정을 저장할 수 없어 이번 세션에만 적용합니다.');
  }
}
const save = (field: string, value: string) => saveAll({[field]: value});
const toast = (body: string) => toaster.toast({ title: 'POE2 시세 조회', body });
const unitOptions = [
  {data:'auto', label:'자동 선택'}, {data:'exalted', label:'엑잘티드 오브'},
  {data:'chaos', label:'카오스 오브'}, {data:'divine', label:'신성한 오브'},
];
const savedUnit = load('unit');
let unit = unitOptions.find(option => option.data === savedUnit) ?? unitOptions[0];
const savedLeague = load('league');
let league = savedLeague || 'Standard';
let leagueChosen = !!savedLeague;
// Only a season picked for the user may be replaced when it ends.
let leagueAuto = load('leagueAuto') === '1';
// The market of an automatic choice. Unknown if an earlier version saved it.
let leagueMarket = (['kakao', 'global'] as const).find(market => market === load('leagueMarket'));
let leagueChoice = 0;
let marketMode = marketOptions.find(option => option.data === load('market'))?.data ?? 'auto';
let leagueList: { list?: LeagueList; loading: boolean; stale?: boolean } = {loading: false};
function leagueName(id: string, market: MarketMode) {
  const list = leagueList.list;
  if (list && (market === 'auto' || market === list.market)) {
    const option = list.choices.find(c => c.data === id);
    if (option) return option.label;
  }
  if (market === 'global' || (market === 'auto' && list?.market === 'global')) return id;
  if (id === 'Standard') return '스탠다드';
  if (id === 'Hardcore') return '하드코어';
  const saved = load('leagueKo')?.split('\n');
  return saved?.[0] === id && saved[1] ? saved[1] : id;
}
let key = HOTKEYS.find(k => k === load('key')) || HOTKEYS[0];
let enabled = load('enabled') === '1';
let advanced = load('advanced') === '1';

// Decky remounts the settings panel when it closes. Keep one user-initiated
// request and share its state with the current panel until it finishes.
const listeners = new Set<() => void>();
function subscribeLeagues(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
function setLeagueList(next: typeof leagueList) {
  leagueList = next;
  listeners.forEach(notify => notify());
}
async function refreshLeagues() {
  if (!enabled || leagueList.loading) return;
  const mode = marketMode;
  const previous = mode === 'auto' || leagueList.list?.market === mode ? leagueList.list : undefined;
  const request = {loading: true, list: previous};
  setLeagueList(request);
  let list: LeagueList | undefined;
  try {
    const response = await getLeagues(mode);
    if (request !== leagueList || mode !== marketMode) return;
    if ('error' in response) {
      const wait = Math.ceil((retryEnd(response) - Date.now()) / 1000);
      toast(response.error + (wait > 0 ? ' ' + duration(wait) + ' 후 다시 시도해 주세요.' : response.retryAfter ? ' 다시 시도해 주세요.' : ''));
      return;
    }
    if ((mode !== 'auto' && response.market !== mode) || !isLeagueList(response)) throw Error();
    list = response;
  } catch {
    if (request === leagueList && mode === marketMode) toast('리그 목록을 불러올 수 없습니다.');
  } finally {
    if (request === leagueList) {
      const fallback = mode === marketMode ? previous : undefined;
      if (list) acceptList(list);
      setLeagueList({list:list ?? fallback, loading:false, stale: !list && !!fallback});
      if (list) reviewAutoLeague(list);
      // The backend serializes requests. Fetch only the last selection after a switch.
      if (mode !== marketMode) void refreshLeagues();
    }
  }
}

// Seasons a market has refused. Its list can keep naming one for a while, so
// never pick it automatically again. Choosing it by hand still works.
const refusedLeagues: Record<Market, string[]> = {kakao: [], global: []};
function acceptList(list: LeagueList) {
  refusedLeagues[list.market] = refusedLeagues[list.market].filter(id => list.choices.some(c => c.data === id));
}
const seasonal = (id: string) => !/^(Standard|Hardcore|HC .*)$/.test(id);
function pickSeason(list: LeagueList) {
  const season = list.choices.find(c => seasonal(c.data) && !refusedLeagues[list.market].includes(c.data));
  if (!season) return false;
  setLeague(season.data, list.market === 'kakao' ? season.label : undefined, list.market);
  toast('거래 리그를 ' + season.label + '(으)로 설정했습니다. 다른 리그라면 시세 조회 탭에서 바꿔 주세요.');
  return true;
}
// Keep leagueAuto, so that a missing season is never replaced by Standard.
function dropAutoLeague() {
  leagueChosen = false;
  save('league', '');
  listeners.forEach(notify => notify());
}
// A new list ends an automatic choice from the same market that it no longer has.
function reviewAutoLeague(list: LeagueList) {
  if (leagueChosen && leagueAuto && (!leagueMarket || leagueMarket === list.market) &&
      !list.choices.some(c => c.data === league) && !pickSeason(list)) dropAutoLeague();
}
// The reply may arrive after its window closed. Leave any choice made since then alone.
function refuseLeague(market: Market, id: string, choice: number) {
  if (!refusedLeagues[market].includes(id)) refusedLeagues[market].push(id);
  if (choice === leagueChoice && id === league && leagueChosen && leagueAuto &&
      (marketMode === 'auto' || marketMode === market)) dropAutoLeague();
}

// Standard prices mislead most seasonal characters. Until a league has been
// chosen, use the season that the trade site lists first, and say so.
// Returns why the league is still unknown. The caller must not search then.
async function chooseSeason(market: Market, id: number): Promise<string | undefined> {
  const before = leagueList;
  const unknown = '거래 리그를 확인하지 못해 시세를 조회하지 않았습니다. ';
  const action = '아이템을 다시 선택하거나 시세 조회 탭에서 리그를 직접 선택해 주세요.';
  try {
    const response = await getLeagues(market).catch(() => undefined);
    if (id !== generation || leagueChosen) return;
    const own = response && !('error' in response) && response.market === market && isLeagueList(response) ? response : undefined;
    // The settings panel may have received a list meanwhile. One list decides both
    // what the panel shows and what is searched. The later request wins.
    const panel = leagueList !== before && !leagueList.loading && !leagueList.stale && leagueList.list?.market === market
      ? leagueList.list : undefined;
    const list = before.loading ? own ?? panel : panel ?? own;
    if (!list) {
      const failure = response && 'error' in response ? response : undefined;
      return (failure ? failure.error + ' ' : '') + unknown +
        (failure && retryEnd(failure) > Date.now() ? retryTime(retryEnd(failure)) + ' 이후 ' : '') + action;
    }
    if (leagueList.loading) return '리그 목록을 불러오는 중입니다. ' + unknown + '잠시 후 ' + action;
    if (list === own) {
      acceptList(list);
      setLeagueList({list, loading: false});
    }
    if (pickSeason(list)) return;
    // Between seasons a valid list can hold only the permanent leagues.
    if (leagueAuto || list.choices.some(c => seasonal(c.data)) || !list.choices.some(c => c.data === league)) return unknown + action;
    toast('거래소 목록에 현재 시즌이 없어 ' + leagueName(league, market) + ' 시세를 조회합니다.');
  } catch { return unknown + action; }
}
function setLeague(id: string, label?: string, autoMarket?: Market) {
  league = id;
  leagueChoice++;
  leagueChosen = true;
  leagueAuto = !!autoMarket;
  leagueMarket = autoMarket;
  saveAll({leagueAuto: leagueAuto ? '1' : '0', leagueMarket: autoMarket ?? '',
    ...(label && {leagueKo: id + '\n' + label}), league: id});
  listeners.forEach(notify => notify());
}

const percentages = [50, 60, 70, 75, 80, 85, 90, 95, 100].map(data => ({data, label: data + '%'}));
const validPercent = (value: unknown) => percentages.find(option => option.data === Number(value))?.data;
let defaultPercent = validPercent(load('percent')) ?? 80;
const isCount = (m: Mod) => m.flag || ['type.ilvl', 'equipment.total_augment_sockets', 'misc.gem_sockets', 'map.map_revives'].includes(m.id);
const stepSize = (m: Mod) => m.step ?? (m.roll < 1 ? .01 : Number.isInteger(m.roll) ? 1 : .1);
function scaled(m: Mod, percent: number) {
  if (percent === 100) return m.roll;
  if (percent === 80) return m.minimum;
  if (!m.step && Number.isInteger(m.roll)) return Math.max(1, Math.floor(m.roll * percent / 100));
  // Decimal ties such as 1.15 × 90 can land just below 103.5 in binary.
  const scale = m.step === .001 ? 1000 : 100;
  const units = m.roll * percent * (scale / 100);
  return Math.min(m.roll, Math.max(1, Math.round(units + Number.EPSILON * units)) / scale);
}

// Step down to the next preset that actually changes each enabled minimum.
// Never raise hand-tuned values or change sockets, item level or inactive mods.
function relaxedThresholds(mods: Mod[], selected: number[], minimums: number[]) {
  const next = minimums.slice();
  for (const i of selected) {
    if (isCount(mods[i])) continue;
    for (let j = percentages.length - 1; j >= 0; j--) {
      const value = scaled(mods[i], percentages[j].data);
      if (value < minimums[i]) {
        next[i] = value;
        break;
      }
    }
  }
  if (!selected.some(i => next[i] < minimums[i])) return;
  const preset = percentages.find(({data}) =>
    mods.every((m, i) => isCount(m) || next[i] === scaled(m, data)));
  return { minimums: next, percent: preset?.data ?? 0 };
}

const allOffers: TradeOptions = {currency:'any', period:'any', collapse:false};
const fees = [0, 1000, 2500, 5000, 10000, 25000, 50000, 100000].map(data => ({
  data, label: data ? '1~' + data.toLocaleString('ko-KR') + ' 골드' : '제한 없음',
}));
const currencies = [
  {data:'any',label:'모든 화폐'}, ...unitOptions.slice(1),
  {data:'exalted_divine',label:'엑잘티드·신성한 오브'},
  {data:'exalted_chaos_divine',label:'엑잘티드·카오스·신성한 오브'},
  {data:'regal',label:'제왕의 오브'}, {data:'vaal',label:'바알 오브'},
  {data:'aug',label:'확장의 오브'}, {data:'transmute',label:'진화의 오브'},
  {data:'alch',label:'연금술의 오브'}, {data:'annul',label:'소멸의 오브'}, {data:'mirror',label:'칼란드라의 거울'},
];
const periods = [
  {data:'any',label:'전체 기간'}, {data:'1hour',label:'1시간'}, {data:'3hours',label:'3시간'},
  {data:'12hours',label:'12시간'}, {data:'1day',label:'24시간'}, {data:'3days',label:'3일'}, {data:'1week',label:'1주일'},
];
function describeOptions(o: TradeOptions) {
  return [currencies.find(c => c.data === o.currency)?.label,
    periods.find(p => p.data === o.period)?.label, o.collapse ? '판매자별 1건' : '판매자 제한 없음',
    o.feeMax && '수수료 1~' + o.feeMax.toLocaleString('ko-KR') + ' 골드'].filter(Boolean).join(' · ');
}
function sameOptions(a: TradeOptions, b: TradeOptions) {
  return a.currency === b.currency && a.period === b.period && a.collapse === b.collapse && a.feeMax === b.feeMax;
}
function sameFilters(search: Search, selected: number[], minimums: number[], options: TradeOptions) {
  return sameOptions(search.options, options) && search.selected.length === selected.length &&
    selected.every((index, i) => index === search.selected[i] && minimums[index] === search.minimums[index]);
}
function sameSearch(a: Search, b: Search) {
  if (a.estimate || b.estimate) return a.estimate === b.estimate;
  return !!a.broader === !!b.broader && sameFilters(a, b.selected, b.minimums, b.options);
}

// Check the reply against its source, including every field that is displayed.
// A damaged one must not look like an empty search or break the window.
const isNumber = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
const isText = (s: unknown) => typeof s === 'string' && !!s;
const all = (check: (value: unknown) => boolean, ...values: unknown[]) => values.every(v => v == null || check(v));
const isPrice = (p: any) => !!p && isText(p.currency) && isNumber(p.amount) && p.amount > 0 &&
  all(isNumber, p.fee, p.indexed, p.stock) &&
  (p.details == null || (typeof p.details === 'object' && Object.values(p.details).every(isText)));
const isGroup = (g: any) => !!g && isText(g.currency) && [g.low, g.median, g.count].every(n => isNumber(n) && n > 0) &&
  all(isNumber, g.distinctCount, g.distinctMedian, g.sellerCount, g.singleSellerCount) && all(isText, g.medianText, g.distinctMedianText);
const isListings = (l: any) => Array.isArray(l?.rows) && l.rows.every(isPrice) &&
  (l.groups == null || (Array.isArray(l.groups) && l.groups.every(isGroup)));
const isEstimate = (ex: any) => isPrice(ex) && isNumber(ex.total) && ex.total > 0 && all(isNumber, ex.fullTotal);
function readQuote(quote: any, estimate?: boolean): Quote {
  const ex = quote?.exchange, limit = quote?.rateLimit;
  const valid = quote?.error ? isText(quote.error) : estimate
    ? isEstimate(ex) && all(isNumber, ex.checkedAt) && (ex.alternatives == null || (Array.isArray(ex.alternatives) && ex.alternatives.every(isEstimate)))
    : isListings(quote) && !ex && (quote.recent == null || isListings(quote.recent)) &&
      all(isNumber, quote.checkedAt, quote.matches, quote.excluded, quote.collapsed) && all(isText, quote.leagueLabel) &&
      (limit == null || (isNumber(limit.remaining) && isNumber(limit.seconds) && all(isNumber, limit.retryAt)));
  return valid ? quote : {error: '시세 응답을 읽을 수 없습니다.'};
}

// The same for a copied item, before a window opens. Each number that is shown,
// adjusted or sent back must be usable.
const isMod = (m: any) => !!m && isText(m.id) && isText(m.label) && all(isNumber, m.step) && all(isText, m.range) &&
  isNumber(m.minimum) && isNumber(m.roll) && m.minimum > 0 && m.minimum <= m.roll && (m.step == null || m.step > 0);
function isCapture(response: any): response is Capture & {item: Item} {
  const item = response?.item;
  if (!item || !Number.isInteger(response.serial) || !isMarket(response.market) || !all(isNumber, response.expiresAt)) return false;
  if (![item.label, item.baseLabel, item.rarity].every(isText) || !Array.isArray(item.mods) || !item.mods.every(isMod)) return false;
  const isSelection = (list: any) => Array.isArray(list) && new Set(list).size === list.length &&
    list.every(i => Number.isInteger(i) && i >= 0 && i < item.mods.length);
  return isSelection(item.selected) && all(isSelection, item.most) &&
    (item.mostFiltered == null || (Array.isArray(item.mostFiltered) && all(isSelection, ...item.mostFiltered))) &&
    (item.unread == null || (Array.isArray(item.unread) && item.unread.every(isText))) &&
    (item.uniqueChoices == null || (Array.isArray(item.uniqueChoices) && !!item.uniqueChoices.length &&
      item.uniqueChoices.every((c: any) => isText(c?.label)))) &&
    all(isNumber, item.stack, item.maxStack, item.level, item.quality, item.unreadCount) &&
    (item.rarity !== 'Currency' || isNumber(item.stack));
}

// Open the modal only after Ctrl+C so that POE2 keeps focus during the copy.
type PriceProps = {
  item: Item; serial: number; market: Market; league: string; expiresAt?: number; closeModal?: () => void;
};
// Once a capture has expired, setting the clock back must not revive its window
// and repeat the search. Each capture has its own window.
function captureEnded(ended: {current: boolean}, end?: number) {
  if (end != null && Date.now() >= end) ended.current = true;
  return ended.current;
}
// Goes first in each view, so that its parent holds only this window's content.
function FocusMark() {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => settleFocus(mark.current!), []);
  return <span ref={mark} hidden/>;
}
function PriceModal(props: PriceProps) {
  const {item, closeModal, expiresAt} = props;
  const choices = item.uniqueChoices;
  const [index, choose] = useState(choices?.length === 1 ? 0 : undefined);
  const ended = useRef(false);
  const end = choices && index == null && expiresAt != null ? Math.ceil(expiresAt * 1000) : undefined;
  useQuoteExpiry(undefined, undefined, undefined, end);
  if (choices && index == null) return <ModalRoot closeModal={closeModal} onCancel={closeModal}>
    <FocusMark/>
    {captureEnded(ended, end) ? <div role="status">시세 조회가 만료됐습니다. 아이템을 다시 선택해 주세요.</div> :
      <Focusable flow-children="column" style={{maxHeight:'65vh', overflowY:'auto'}}>
        <strong>미확인 고유 · {item.baseLabel}</strong>
        <p>감정 후 가능한 후보입니다. 이름을 선택하면 해당 고유 아이템의 감정된 매물을 조회합니다.</p>
        {choices.map((c,i) => <DialogButton key={c.label} onClick={() => choose(i)}>{c.label}</DialogButton>)}
      </Focusable>}
    <DialogButton onClick={closeModal}>닫기</DialogButton>
  </ModalRoot>;
  return <PriceView {...props} key={index} uniqueIndex={index} ended={ended}
    reselect={choices && choices.length > 1 ? () => choose(undefined) : undefined}/>;
}

function PriceView({item, serial, market, league, expiresAt, closeModal, uniqueIndex, reselect, ended}:
  PriceProps & {ended: {current: boolean}; uniqueIndex?:number; reselect?:()=>void}) {
  const body = useRef<HTMLDivElement>(null);
  const stackable = item.rarity === 'Currency';
  const [selected, setSelected] = useState(item.selected);
  const [comparisonStats] = useState(() => {
    const stats = new Map(item.mods.map(m => [m.id, m.label]));
    if (item.rarity === 'Gem' && !item.uncut) {
      if (item.level != null) stats.set('misc.gem_level', '젬 레벨 ' + item.level);
      if (item.quality != null) stats.set('type.quality', '퀄리티 ' + item.quality + '%');
    }
    return stats;
  });
  const [selectedOnly, setSelectedOnly] = useState(false);
  useEffect(() => {
    if (!selected.length) setSelectedOnly(false);
  }, [selected.length]);
  const [displayUnit] = useState(unit.data === 'auto' ? undefined : unit.label);
  const [initialPercent] = useState(defaultPercent);
  const [initialMinimums] = useState(() => item.mods.map(m => isCount(m) ? m.minimum : scaled(m, initialPercent)));
  const [minimums, setMinimums] = useState(initialMinimums);
  const [percent, setPercent] = useState(initialPercent);
  const [expanded, setExpanded] = useState(false);
  const [options, setOptions] = useState(allOffers);
  const [search, setSearch] = useState<Search>({selected, minimums, percent, options});
  const [history, setHistory] = useState<Search[]>([]);
  const [restored, setRestored] = useState(false);
  const [limits, setLimits] = useState<Partial<Record<'official' | 'estimate', { search: Search; result: Quote; retryAt: number }>>>({});
  const limited = search.estimate ? limits.estimate : limits.official;
  // This window keeps its league, so a refused one cannot be searched or restored again.
  const [refusal, setRefusal] = useState<Quote>();
  const refused = !!refusal && !search.estimate;
  const previous = history.find(entry => entry !== search && !!entry.estimate === !!search.estimate &&
    (search.estimate ? entry.result !== search.result : !!entry.broader === !!search.broader) && canRestore(entry.result));
  // This display filter belongs to the current item, even while results are hidden.
  const [recentOnly, setRecentOnly] = useState(false);
  const {result} = search;
  const source = search.estimate || result?.exchange ? 'poe.ninja' : market === 'kakao' ? '카카오 거래소' : '글로벌 거래소';
  const hasPrices = !!(result?.rows?.length || result?.exchange);
  const checkedAt = checkedTime(result);
  const captureEnd = expiresAt == null ? undefined : Math.ceil(expiresAt * 1000);
  useQuoteExpiry(result, previous?.result, limited?.retryAt, captureEnd);
  const captureExpired = captureEnded(ended, captureEnd) || result?.captureExpired;
  const expired = checkedAt != null && !canRestore(result);
  // Each listing filter in use takes the place of an option.
  const filterCount = [options.currency !== 'any', options.period !== 'any', options.collapse, !!options.feeMax].filter(Boolean).length;
  const most = filterCount ? item.mostFiltered?.[filterCount - 1] : item.most;
  const totals = item.mods.flatMap((m, i) => m.id.startsWith('pseudo.') ? [i] : []);
  const dirty = !sameFilters(search, selected, minimums, options);
  const waiting = !!limited && Date.now() < limited.retryAt &&
    (search.estimate || ((refused || !dirty) && result === limited.result) ||
      (!!limited.search.broader === !!search.broader && sameFilters(limited.search, selected, minimums, options)));
  const showRetry = limited && (waiting || ((refused || !dirty) && result === limited.result));
  const limit = !search.estimate && !expired && !result?.error && !showRetry && result?.rateLimit;
  // Inactive thresholds change the form but leave the displayed quote valid.
  const edited = dirty || percent !== search.percent || minimums.some((n, i) => n !== search.minimums[i]);
  const empty = !!result && !result.error && !hasPrices && !result.matches && !result.excluded;
  const relaxed = !expired && !edited && empty
    ? relaxedThresholds(item.mods, selected, minimums) : undefined;
  function adjust(i: number, direction: number) {
    const m = item.mods[i];
    const step = stepSize(m);
    setMinimums(prev => prev.map((n, j) => j !== i ? n :
      Math.min(m.roll, Math.max(step, Math.round((n + direction * step) * 10000) / 10000))));
    if (!isCount(m)) setPercent(0);
  }
  function startSearch(next: Search) {
    if (body.current) body.current.scrollTop = 0;
    // Keep the displayed quote after a comparison swap, even when changing sources.
    if (history[1] === search) setHistory([search, history[0]]);
    setRestored(false);
    setSearch(next);
  }
  function restore(snapshot: Search) {
    if (snapshot !== search && !canRestore(snapshot.result)) {
      setHistory(entries => entries.filter(entry => entry !== snapshot));
      toast('이전 가격이 만료됐습니다. 다시 조회해 주세요.');
      return;
    }
    if (body.current) body.current.scrollTop = 0;
    // Estimates don't carry official filters, including when restoring after a failed refresh.
    if (snapshot.estimate) snapshot = {...snapshot, options, broader: search.broader};
    setSelected(snapshot.selected);
    setMinimums(snapshot.minimums);
    setPercent(snapshot.percent);
    setOptions(snapshot.options);
    if (snapshot !== search) setRestored(true);
    setSearch(snapshot);
  }
  useEffect(() => {
    if (search.result || captureExpired) return;
    let active = true;
    // A discarded mount must not take the only in-flight price request.
    queueMicrotask(() => {
      if (!active) return;
      const choice = leagueChoice, session = activation, opened = windows;
      const finish = (response: Quote) => {
        let quote = readQuote(response, search.estimate);
        // A closed window may still report a refusal, but not after the shortcut was
        // rebound or unloaded, the game stopped, or a newer window searched on its own.
        if (quote.leagueMissing && session === activation && opened === windows) refuseLeague(market, league, choice);
        if (!active) return;
        if (quote.leagueMissing && leagueAuto) {
          quote = {...quote, error: '이전 시즌이 거래소 목록에 없습니다. 창을 닫고 아이템을 다시 선택하면 현재 시즌으로 조회합니다.'};
        }
        if (quote.leagueMissing) {
          setRefusal(quote);
          setHistory(entries => entries.filter(entry => entry.estimate));
          // The settings panel must not keep offering the refused league as a current one.
          if (!leagueList.loading && leagueList.list?.market === market && leagueList.list.choices.some(c => c.data === league))
            setLeagueList({loading: false});
        }
        const completed = {...search, result: quote};
        if (!quote.error && (quote.rows?.length || quote.exchange)) {
          // Only the two latest successful, distinct searches belong in history.
          // Repeating one or failing a refresh must not discard the other.
          setHistory(entries => [completed, ...entries.filter(entry => !sameSearch(entry, search))].slice(0, 2));
        }
        const delay = quote.retryAfter ?? 0;
        if (quote.error && Number.isFinite(delay) && delay > 0) {
          const limit = {search, result: quote, retryAt: retryEnd(quote)};
          setLimits(prev => ({...prev, [search.estimate ? 'estimate' : 'official']: limit}));
        }
        setSearch(completed);
      };
      const request = async () => search.estimate ? lookup(serial, league, [], [], true)
        : uniqueIndex != null ? lookup(serial, league, search.selected, search.minimums, false, !!search.broader, {...search.options, uniqueIndex})
        : !sameOptions(search.options, allOffers) ? lookup(serial, league, search.selected, search.minimums, false, !!search.broader, search.options)
        : search.broader ? lookup(serial, league, search.selected, search.minimums, false, true)
        : lookup(serial, league, search.selected, search.minimums);
      request().then(finish,
        () => finish({error: '시세 조회 서비스와 연결이 끊어졌습니다.'}));
    });
    return () => { active = false; };
  }, [serial, league, search, captureExpired, stackable, uniqueIndex]);
  if (captureExpired) return <ModalRoot closeModal={closeModal} onCancel={closeModal}>
    <FocusMark/>
    {!result?.captureExpired && limited && Date.now() < limited.retryAt
      ? <RetryNotice result={limited.result} retryAt={limited.retryAt} waiting captureEnd={captureEnd}/>
      : <div role="status">시세 조회가 만료됐습니다. 창을 닫고 게임에서 아이템을 다시 선택해 주세요.</div>}
    <DialogButton style={{ marginTop: 12 }} onClick={closeModal}>닫기</DialogButton>
  </ModalRoot>;
  return <ModalRoot closeModal={closeModal} onCancel={closeModal} bAllowFullSize>
    <FocusMark/>
    <div style={{ width: 'min(610px, 76vw)', maxHeight: '76vh', overflowWrap: 'anywhere', display: 'flex', flexDirection: 'column', color: '#e6edf2', fontSize: 15, lineHeight: 1.45, fontVariantNumeric:'tabular-nums' }}>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12,color:'#c8dceb',fontSize:13}}>
        <strong style={{letterSpacing:2,color:'#ffda92'}}>POE2 시세 조회</strong>
        <span style={{textAlign:'right'}}>{source}　·　{result?.leagueLabel ?? leagueName(league, market)}</span>
      </div>
      <div style={{ fontSize: 22, fontWeight:600, color: '#fff0d3', margin: '5px 0 2px' }}>
        {uniqueIndex != null ? item.uniqueChoices?.[uniqueIndex].label : item.uncut ? item.baseLabel : item.label}
        {stackable && ' · 보유 ' + item.stack + '개'}
        {!item.uncut && item.baseLabel !== item.label && ' · ' + item.baseLabel}{item.twiceCorrupted ? ' · 두 번 타락' : item.corrupted && ' · 타락'}
        {item.mirrored && ' · 복제됨'}{item.sanctified && ' · 축성됨'}
        {item.rarity === 'Gem' && !item.uncut && !item.level && ' · 레벨 조건 없음'}
        {item.rarity === 'Gem' && !item.uncut && item.quality == null && ' · 퀄리티 조건 없음'}
        {!item.uncut && !!item.level && ' · Lv.' + item.level}{item.quality != null && ' · 퀄리티 ' + item.quality + '%'}
      </div>
      {uniqueIndex != null && <div style={{fontSize:14,color:'#ffda92',marginBottom:5}}>
        미확인 {item.baseLabel} · 감정된 후보의 호가입니다. 실제 결과는 감정 후 확인하세요.
        {reselect && <DialogButton disabled={!result || refused} onClick={reselect}>다른 후보 선택</DialogButton>}
      </div>}
      {!search.estimate && !item.uncut && <div style={{color: search.broader ? '#ffda92' : '#adc6da', fontSize: 14, marginBottom: 6}}>
        {stackable ? (search.broader ? '오프라인 포함 · 지금 거래할 수 없는 매물이 섞여 있습니다.' : '즉시 구입 및 온라인 직접 거래')
          : (search.broader ? '타락·미타락 매물 함께 조회' : item.twiceCorrupted ? '두 번 타락 매물만 조회' : item.corrupted ? '한 번 타락 매물만 조회' : '미타락 매물만 조회')}
      </div>}
      <Focusable flow-children="column" ref={body} style={{ overflowY: 'auto', minHeight:0, padding:'4px 6px', scrollPaddingBlock:8 }}>
        <div aria-live="polite" style={{ background: '#122432', padding: '12px 14px', borderRadius: 6, borderTop:'2px solid #c89d61' }}>
          {!search.estimate && (!sameOptions(options, allOffers) || !sameOptions(options, search.options)) &&
            <div style={{color:'#ffda92',fontSize:14,marginBottom:5}}>{dirty ? '조회 예정' : '조회 조건'} · {describeOptions(options)}</div>}
          {showRetry && <RetryNotice result={limited.result} retryAt={limited.retryAt} waiting={waiting} captureEnd={captureEnd}/>}
          {limit && limit.remaining <= 2 && (limit.retryAt == null || Date.now() < limit.retryAt * 1000) &&
          <div style={{color:'#ffd3aa',fontSize:14,marginBottom:5}}>
            조회 당시 {limit.source === 'fetch' ? '매물 상세 조회' : limit.source === 'shared' ? '공통' : '검색'} 한도 · {duration(limit.seconds)} 기준 {limit.source === 'shared' && '시세 조회 '}{limit.remaining}회 남음
            {limit.retryAt != null && ' · 재검색 예상 ' + retryTime(limit.retryAt * 1000)}
            {limit.retryAt != null && captureEnd != null && limit.retryAt * 1000 >= captureEnd &&
              ' · 대기 후 아이템을 다시 선택하세요.'}
          </div>}
          {dirty && !refused ? !waiting && '조건이 변경됐습니다. 다시 조회하거나 변경을 취소하세요.' :
            expired ? <div role="status" style={{ color: '#ffd3aa' }}>가격 유효 시간이 지났습니다. 다시 조회하거나 창을 닫고 아이템을 다시 선택해 주세요.</div> :
            showRetry && result?.error ? null :
            result ? <Result key={history.indexOf(search)} result={result} own={comparisonStats} selected={search.selected.map(i => item.mods[i].id)}
              unit={displayUnit} stack={stackable ? item.stack : undefined} maxStack={item.maxStack}
              priceCurrency={search.options.currency} officialOnly={item.officialOnly}
              previousHasOlder={!!previous?.result?.recent && canRestore(previous.result)}
              recentOnly={recentOnly} setRecentOnly={setRecentOnly}/> : '시세를 조회하고 있습니다…'}
          {!dirty && !expired && !!result?.rows?.length && previous &&
            <Comparison mods={item.mods} previous={previous} current={search} recentOnly={recentOnly} restore={restore}
              describeOptions={describeOptions}/>}
          {empty && !dirty && !expired && !search.estimate && !sameOptions(options,allOffers) &&
            <DialogButton style={{marginTop:8}} onClick={() => setOptions(allOffers)}>거래소 제한 풀기</DialogButton>}
          {!search.estimate && !item.uncut && !dirty && !refused && result &&
            (search.broader || (!expired && empty)) &&
            <DialogButton disabled={waiting} style={{marginTop: 8}} onClick={() => {
              setRecentOnly(false);
              startSearch({selected, minimums, percent, options, broader: !search.broader});
            }}>{stackable ? (search.broader ? '거래 가능한 매물만 조회' : '오프라인 포함 조회')
              : (search.broader ? '원래 타락 조건으로 조회' : '타락 구분 없이 조회')}</DialogButton>}
          {relaxed && <DialogButton style={{ marginTop: 8 }} onClick={() => {
            setMinimums(relaxed.minimums);
            setPercent(relaxed.percent);
          }}>옵션 기준 낮추기{relaxed.percent ? ' · ' + relaxed.percent + '%' : ''}</DialogButton>}
          {!dirty && !expired && checkedAt != null && <div style={{ fontSize: 13, color: '#adc6da', marginTop: 6 }}>
            {restored && '이전 결과 · '}가격 조회 {new Date(checkedAt * 1000).toLocaleTimeString('ko-KR', { hour12: false })} · {hasPrices || empty
              ? `동일 조건 최대 ${lifetimeMinutes(result)}분간 재사용` : '다시 조회하면 최신 매물을 요청합니다.'}
          </div>}
        </div>
        {!search.estimate && <>
          <DialogButton aria-expanded={expanded} style={{marginTop:8}} onClick={() => setExpanded(!expanded)}>
            {expanded ? '▴' : '▾'} 거래소 검색 조건
          </DialogButton>
          {expanded && <>
            <div style={{color:'#c3d5e4',fontSize:14,marginTop:6}}>‘다시 조회’를 누르면 거래소에서 이 조건에 맞는 매물을 최대 10건 가져옵니다.</div>
            <DropdownItem label="매물 가격 화폐" disabled={!result} rgOptions={currencies} selectedOption={options.currency}
              onChange={({data}) => { if (currencies.some(c => c.data === data)) setOptions(prev => ({...prev, currency:data})); }}/>
            <DropdownItem label="매물 등록 기간" disabled={!result} rgOptions={periods} selectedOption={options.period}
              onChange={({data}) => { if (periods.some(p => p.data === data)) setOptions(prev => ({...prev, period:data})); }}/>
            <DropdownItem label="골드 수수료" disabled={!result} rgOptions={fees} selectedOption={options.feeMax ?? 0}
              onChange={({data}) => {
                const fee = fees.find(f => String(f.data) === String(data));
                if (fee) setOptions(prev => ({...prev, feeMax:fee.data || undefined}));
              }}/>
            {options.feeMax != null && <div style={{color:'#ffda92',fontSize:14}}>수수료가 없거나 표시되지 않은 매물은 제외합니다.</div>}
            <ToggleField label="판매자별 한 건만 검색" checked={options.collapse} disabled={!result}
              onChange={collapse => setOptions(prev => ({...prev, collapse}))}/>
            <DialogButton disabled={!result || sameOptions(options,allOffers)} onClick={() => setOptions(allOffers)}>거래소 조건 초기화</DialogButton>
          </>}
        </>}
        {!!item.unread?.length && <div style={{color:'#ffd3aa',fontSize:14,marginTop:12}}>
          검색에 넣지 못한 옵션 {item.unreadCount ?? item.unread.length}개 · {item.unread.join(' / ')}{(item.unreadCount ?? 0) > item.unread.length && ' 외'}
          <div style={{color:'#adc6da',fontSize:13}}>이 옵션은 가격 비교에 반영되지 않습니다.</div>
        </div>}
        {item.mods.length > 0 && <>
          <div style={{display:'flex',alignItems:'center',gap:10,marginTop:16,color:'#ffda92',fontSize:14,fontWeight:600}}>
            검색 조건 {selected.length}개 <span style={{height:1,flex:1,background:'#53616a'}}/>전체 {item.mods.length}개
          </div>
          {item.mods.some(m => !isCount(m)) && <DropdownItem label="옵션·장비 수치 최소 기준" disabled={!result}
            rgOptions={percent ? percentages : [{ data: 0, label: '직접 조절' }, ...percentages]} selectedOption={percent}
            onChange={({data}) => {
              const value = validPercent(data);
              if (!value) return;
              setPercent(value);
              setMinimums(prev => item.mods.map((m,i) => isCount(m) ? prev[i] : scaled(m, value)));
            }}/>}
          <Focusable flow-children="row" style={{ display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(0, 1fr)', gap: 6, margin: '8px 0' }}>
            <DialogButton disabled={!result} onClick={() => setSelected(most ?? item.mods.map((_, i) => i))}>{most ? '최대 ' + most.length + '개 선택' : '전체 선택'}</DialogButton>
            {totals.length > 0 && totals.length < item.mods.length &&
              <DialogButton disabled={!result} onClick={() => setSelected(totals)}>합계만 선택</DialogButton>}
            <DialogButton disabled={!result} onClick={() => setSelected([])}>전체 해제</DialogButton>
            <DialogButton disabled={!result} onClick={() => {
              setSelected(item.selected);
              setMinimums(initialMinimums);
              setPercent(initialPercent);
              setOptions(allOffers);
            }}>{search.broader ? '옵션·필터 초기화' : '처음 조건'}</DialogButton>
          </Focusable>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
            <div style={{ color: '#adc6da', fontSize: 13, flex: 1 }}>
              {selected.length ? '선택한 조건을 모두 충족하는 매물만 조회합니다.' : '옵션 해제 · 기본 검색 조건 유지'}
            </div>
            {item.mods.length >= 3 && <DialogButton style={{ width: 'auto', padding: '0 12px' }}
              disabled={!result || !selected.length} aria-pressed={selectedOnly}
              onClick={() => setSelectedOnly(!selectedOnly)}>
              {selectedOnly ? '모든 조건 보기' : '선택한 조건만 보기'}
            </DialogButton>}
          </div>
          <QualityNote ids={selected.map(i => item.mods[i].id)}/>
          {item.mods.map((m, i) => {
            const checked = selected.includes(i);
            if (selectedOnly && selected.length && !checked) return null;
            const adjustButton = (direction: -1 | 1) => {
              const lower = direction < 0;
              const blocked = !result || !checked || (lower ? minimums[i] <= stepSize(m) : minimums[i] >= m.roll);
              const fast = !blocked && !isCount(m) && m.roll > stepSize(m) * 10;
              return <DialogButton style={{ minWidth: 38, width: 38, minHeight: 36, padding: 0 }}
                aria-label={m.label + (lower ? ' 최소값 낮추기' : ' 최소값 높이기')}
                disabled={blocked} onClick={() => adjust(i, direction)}
                onSecondaryActionDescription={fast ? (lower ? '10단계 낮추기' : '10단계 높이기') : undefined}
                onSecondaryButton={fast ? event => {
                  event.stopPropagation();
                  adjust(i, direction * 10);
                } : undefined}>{lower ? '−' : '+'}</DialogButton>;
            };
            return <Focusable flow-children="row" key={m.id} style={{ display: 'flex', gap: 6, alignItems: 'center', padding:'3px 5px 3px 10px',
              background:checked?'#203c43':undefined, borderLeft:checked?'3px solid #7de5c4':'3px solid transparent',borderBottom: '1px solid #344858' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ToggleField checked={checked} disabled={!result}
                  label={m.id === 'type.ilvl' && m.minimum < m.roll ? m.label + ' · 권장 최소 ' + m.minimum : m.label}
                  onChange={on => setSelected(prev => on === prev.includes(i) ? prev :
                    on ? [...prev, i].sort((a,b) => a-b) : prev.filter(n => n !== i))}/>
              </div>
              {!m.flag && <>{adjustButton(-1)}
              <span style={{ minWidth: 66, textAlign: 'center', color: checked ? '#7de5c4' : '#a4b3bd' }}>
                {m.id === 'type.ilvl' && '검색 '}≥ {thresholdText(minimums[i])}
              </span>
              {adjustButton(1)}</>}
            </Focusable>;
          })}
        </>}
      </Focusable>
      <Focusable flow-children="row" style={{ display:'grid',gridAutoFlow:'column',gridAutoColumns:'minmax(0,1fr)', gap:8, paddingTop:10, borderTop:'1px solid #526573', flexShrink:0 }}>
        <DialogButton disabled={!result || waiting || refused} onClick={() => {
          startSearch({selected, minimums, percent, options, estimate: search.estimate, broader: search.broader});
        }}>다시 조회</DialogButton>
        {stackable && !item.officialOnly && <DialogButton disabled={!result || dirty} onClick={() => {
          setRecentOnly(false);
          const other = search.estimate ? limits.official : limits.estimate;
          const saved = history.find(entry => !!entry.estimate !== !!search.estimate && canRestore(entry.result) &&
            (entry.estimate || (!!entry.broader === !!search.broader && sameOptions(entry.options, options))));
          if (saved) {
            restore(saved);
            return;
          }
          startSearch({selected, minimums, percent, options, estimate: !search.estimate, broader: search.broader,
            result: (search.estimate && refusal) || (other && Date.now() < other.retryAt ? other.result : undefined)});
        }}>{search.estimate ? '공식 매물 보기' : 'poe.ninja 환산'}</DialogButton>}
        {edited && <DialogButton onClick={() => restore(search)}>변경 취소</DialogButton>}
        {!edited && result && (!hasPrices || expired) && previous && canRestore(previous.result) &&
          <DialogButton onClick={() => restore(previous)}>이전 결과</DialogButton>}
        <DialogButton onClick={closeModal}>닫기</DialogButton>
      </Focusable>
    </div>
  </ModalRoot>;
}

let modal: ReturnType<typeof showModal> | undefined;
let pending = false;
let generation = 0;
let windows = 0;  // Also counts game stops. A reply belongs to the count it started with.
let lastPress = -Infinity;
function steamWindow() {
  const store = window.SteamUIStore;
  if (!store?.GetFocusedWindowInstance) return;  // Older clients cannot tell.
  const focused = store.GetFocusedWindowInstance();
  // Without a focused window, an open menu cannot be ruled out.
  if (!focused?.MenuStore) throw Error('No focused window');
  return focused;
}
function sideMenu() { return steamWindow()?.MenuStore; }
// The menu of the window where press() opened the Decky tab. Nothing else may be closed.
let openedMenu: any;
let settling: ReturnType<typeof setTimeout> | undefined;
function openMenu(menu: any) { return menu.GetOpenSideMenu?.() ?? menu.m_eOpenSideMenu; }
// Steam hides the menu behind the price window and restores it about 110 ms after closing.
// Until then no window may be focused. Look a few times, close once, then leave menus alone.
function returnFocus() {
  const menu = openedMenu;
  openedMenu = undefined;
  clearTimeout(settling);
  if (!menu) return;
  const closedAt = performance.now();
  let checks = 0;
  function check() {
    try {
      if (performance.now() - closedAt > 400) return;
      const focused = window.SteamUIStore?.GetFocusedWindowInstance?.();
      const open = openMenu(menu);
      // Another window, menu or tab means that the user has moved on.
      if ((focused && focused.MenuStore !== menu) || menu.GetQuickAccessTab() !== 999 || (open !== 0 && open !== 2)) return;
      if (focused && open === 2 && menu.IsAnySideMenuVisible()) return menu.CloseSideMenus();
    } catch { return; } // Steam may detach the menu during shutdown.
    if (++checks <= 6) settling = setTimeout(check, 50);
  }
  check();
}
// Wait for the next frame of the window, but never longer than 100 ms. Steam may not draw it.
let stopWaiting: (() => void) | undefined;
function nextFrame(view: Window) {
  return new Promise<void>(resolve => {
    const done = () => {
      if (stopWaiting === done) stopWaiting = undefined;
      view.cancelAnimationFrame(frame);
      clearTimeout(timer);
      resolve();
    };
    const frame = view.requestAnimationFrame(done);
    const timer = setTimeout(done, 100);
    stopWaiting = done;
  });
}
// Hiding the Decky tab can leave the document of the price window without keyboard focus,
// so that Esc never arrives. Ask for it once, right after this window opened, and only
// while nothing else can own it. The selected button stays as it is.
let opening: {id: number; menu: any; view: Window} | undefined;
function settleFocus(mark: HTMLElement) {
  const own = opening;
  const doc = mark.ownerDocument;
  const view = doc.defaultView;
  if (!own || view !== own.view || !view.requestAnimationFrame) return;
  const openedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    if (own !== opening) return;
    try {
      const store = window.SteamUIStore;
      const focused = store.GetFocusedWindowInstance();
      const open = openMenu(own.menu);
      const shown = own.menu.IsAnySideMenuVisible();
      // Steam may still be hiding the tab that press() opened. Look once more, not repeatedly.
      if (timer == null && own.menu.GetQuickAccessTab() === 999 && (open === 2 || (open === 0 && shown))) {
        timer = setTimeout(check, 150);
        return;
      }
      opening = undefined;
      const active = doc.activeElement;
      if (own.id !== generation || !modal || !mark.isConnected || performance.now() - openedAt > 400 ||
        doc.visibilityState !== 'visible' || doc.hasFocus() || open !== 0 || shown ||
        own.menu.GetQuickAccessTab() !== 999 ||
        (focused && focused.MenuStore !== own.menu) ||
        // Another dialog or field in this document, or another Steam window.
        (active && !active.contains(mark) && !mark.parentElement!.contains(active)) ||
        [...store.WindowStore?.SteamUIWindows ?? []].some((w: any) =>
          w.BrowserWindow && w.BrowserWindow !== view && w.BrowserWindow.document.hasFocus())) return;
      view.focus();
    } catch { opening = undefined; } // Without proof of ownership, leave the focus alone.
  };
  const frame = view.requestAnimationFrame(check);
  return () => { view.cancelAnimationFrame(frame); clearTimeout(timer); };
}
function dismiss() {
  generation++;
  pending = false;
  opening = undefined;
  const old = modal;
  const waiting = stopWaiting;
  modal = undefined;
  waiting?.();
  if (old) {
    try { old.Close(); } catch { /* Already disposed by Steam. */ }
  }
  // While waiting, the Decky tab is already open, but not yet behind a price window.
  if (old || waiting) returnFocus();
}
// Closed by a setting, the game or the plugin. Do not touch a menu later on.
function dismissNow() {
  dismiss();
  clearTimeout(settling);
}
async function press() {
  if (!modal && !pending) {
    try {
      if (!enabled || sideMenu()?.IsAnySideMenuVisible?.()) return;
    } catch { return; } // Steam may detach the focused window during resume.
  }
  const now = performance.now();
  if (now - lastPress < 350) return;
  lastPress = now;
  // A second press can cancel opening the modal while Ctrl+C is in flight.
  if (modal || pending) return dismiss();
  clearTimeout(settling);
  pending = true;
  const id = ++generation;
  try {
    const response = await (advanced ? capture(marketMode, true) : capture(marketMode));
    if (id !== generation || response?.inactive || sideMenu()?.IsAnySideMenuVisible?.()) return;
    if (!response?.item) return toast(response?.error || '아이템을 읽지 못했습니다.');
    if (!isCapture(response)) return toast('아이템 정보를 확인할 수 없습니다. 게임에서 아이템을 다시 선택해 주세요.');
    if (!leagueChosen) {
      const problem = await chooseSeason(response.market, id);
      if (id !== generation || sideMenu()?.IsAnySideMenuVisible?.()) return;
      if (problem) return toast(problem);
    }
    if (marketMode === 'auto' && leagueList.list && leagueList.list.market !== response.market)
      setLeagueList({loading: false});
    const closed = () => {
      if (id === generation && modal) { modal = undefined; opening = undefined; returnFocus(); }
    };
    windows++;
    // Claim the menu only if it is known to be closed right now.
    const steam = steamWindow();
    const menu = steam?.MenuStore;
    openedMenu = menu && openMenu(menu) === 0 ? menu : undefined;
    const view: Window | undefined = openedMenu && steam?.BrowserWindow;
    opening = view ? {id, menu, view} : undefined;
    Navigation.OpenQuickAccessMenu(999);
    let item = response.item;
    if (item.rarity === 'Unique' && item.mods.some(m => m.range))
      item = {...item, mods:item.mods.map(m => m.range ? {...m, label: m.label + ' (범위 ' + m.range + ')'} : m)};
    const content = <PriceModal key={response.serial} item={item} serial={response.serial}
      market={response.market} league={league} expiresAt={response.expiresAt}
      closeModal={() => { if (id === generation) dismiss(); }}/>;
    // Opening the tab and the price window at once may be what loses the keyboard focus.
    if (view?.requestAnimationFrame) {
      const state = () => openMenu(menu) + ' ' + menu!.GetQuickAccessTab?.();
      const before = state();
      await nextFrame(view);
      if (id !== generation) return;
      const focused = window.SteamUIStore.GetFocusedWindowInstance();
      // Anything but our tab, or a tab that Steam has yet to report, was chosen by the user.
      if ((focused && focused.MenuStore !== menu) || ![before, '2 999'].includes(state())) {
        openedMenu = opening = undefined;
        return;
      }
    }
    modal = showModal(content, undefined, {
      strTitle: 'POE2 시세 조회', bNeverPopOut: true, fnOnClose: closed,
    });
    void modal.ClosedPromise?.then(closed, closed);
  } catch {
    if (id === generation) {
      opening = undefined;
      // Leave a menu alone that the user opened while the item was being read.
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
  dismissNow();
  detach?.();
  detach = undefined;
  try { lifetime?.unregister(); } catch { /* Steam disconnected. */ }
  lifetime = undefined;
  if (!enabled || !getApp) {
    if (leagueList.loading) setLeagueList({loading: false});
    return;
  }
  function running(on: boolean) {
    if (version !== activation) return;
    if (on) detach ??= bindHotkey(key, press);
    else {
      detach?.();
      detach = undefined;
      dismissNow();
      windows++;
      // A list requested for the running game must not pick a league for the next one.
      if (leagueList.loading && marketMode === 'auto')
        setLeagueList({list: leagueList.list, loading: false, stale: !!leagueList.list});
    }
  }
  // Steam can report app 0 for non-Steam shortcuts. Backend checks the
  // committed POE2 handoff again on every press, including this fallback.
  // An unreadable install state must not skip the game start/stop events, or
  // the controller would be watched with no game running until Decky restarts.
  void getApp().catch(() => undefined).then(id => {
    if (version !== activation) return;
    const api = SteamClient.GameSessions?.RegisterForAppLifetimeNotifications ? SteamClient.GameSessions : SteamClient.Apps;
    function foreground() {
      return id && (Number(window.SteamUIStore?.MainRunningAppID ?? Router?.MainRunningAppID) >>> 0) === id;
    }
    lifetime = api?.RegisterForAppLifetimeNotifications?.((e: {unAppID: number; bRunning: boolean}) => {
      if (!e.unAppID && !e.bRunning) {
        // Without proof that the game is still in front, stop watching the controller.
        try { if (foreground()) return; } catch { /* Steam may detach its store during resume. */ }
      }
      if (!id || !e.unAppID || (e.unAppID >>> 0) === id) running(e.bRunning);
    });
    const app = id && appStore.GetAppOverviewByAppID(id);
    running(!lifetime || !app || !!foreground() || !!(app.BIsRunning?.() ?? app.bIsRunning ?? true));
  }).catch(() => running(true));
}

// The shortcut ID can change after installing, repairing or removing the launcher.
export function refreshOverlay() { if (enabled) configure(); }

export function startOverlay(app: () => Promise<number | undefined>) {
  getApp = app;
  configure();
  return () => { getApp = undefined; configure(); };
}

export function PriceSettings() {
  const [on, setOn] = useState(enabled);
  const [expanded, setExpanded] = useState(false);
  const [button, setButton] = useState(key);
  const [market, setMarket] = useState(marketMode);
  // An unchosen league must not look like a selected Standard.
  const current = useSyncExternalStore(subscribeLeagues, () => leagueChosen ? league : '');
  const [preferredUnit, setPreferredUnit] = useState(unit.data);
  const [advancedCopy, setAdvancedCopy] = useState(advanced);
  const [startingPercent, setStartingPercent] = useState(defaultPercent);
  const { list: received, loading, stale } = useSyncExternalStore(subscribeLeagues, () => leagueList);
  const list = market === 'auto' || received?.market === market ? received : undefined;
  const leagueOptions = list ? [...list.choices] : [{data:'Standard', label:leagueName('Standard', market)}];
  if (!current) leagueOptions.unshift({data:'', label:'자동 선택 · 조회할 때 현재 시즌 확인'});
  else if (!leagueOptions.some(c => c.data === current))
    leagueOptions.push({data: current, label: leagueName(current, market) + (list ? ' · 목록에 없음' : '')});
  return <PanelSection title="시세 조회">
    <PanelSectionRow><ToggleField label="POE2 한글 시세 조회" checked={on} onChange={value => {
      if (value === enabled) return;
      enabled = value; setOn(value); save('enabled', value ? '1' : '0'); configure();
    }}/></PanelSectionRow>
    <PanelSectionRow><div style={{color:'#c6d7e4',fontSize:13,lineHeight:1.5,marginBottom:6}}>
      <kbd style={{fontFamily:'inherit',fontWeight:700,color:'#ffe0a6',background:'#142332',border:'1px solid #80684b',borderRadius:4,padding:'1px 6px',whiteSpace:'nowrap'}}>{button}</kbd>　{on ? '아이템 설명이 보일 때 누르세요.' : '시세 조회를 켜면 사용할 수 있습니다.'}
    </div></PanelSectionRow>
    {on && <>
      <PanelSectionRow><DropdownItem layout="inline" label="단축키" selectedOption={button} rgOptions={HOTKEYS.map(data => ({data, label: data}))}
        onChange={({data}) => {
          if (data === key || !HOTKEYS.some(option => option === data)) return;
          key = data; setButton(key); save('key', key); configure();
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem layout="inline" label="거래소" selectedOption={market} rgOptions={[...marketOptions]}
        description={market === 'auto' ? '실행 중인 POE2에 맞춥니다.' : undefined}
        onChange={({data}) => {
          if (data === marketMode || !marketOptions.some(option => option.data === data)) return;
          marketMode = data; setMarket(marketMode); save('market', marketMode); dismissNow();
          if (!leagueList.loading) setLeagueList({loading:false});
          void refreshLeagues();
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem layout="below" label="거래 리그" selectedOption={current} rgOptions={leagueOptions}
        disabled={loading} description={list ? (list.market === 'kakao' ? '카카오 거래소' : '글로벌 거래소') +
          (stale ? ' · 갱신 실패, 이전 목록 표시 중' : '') : undefined}
        onChange={({data}) => {
          if (loading || !data || (data === league && leagueChosen && !leagueAuto) || !leagueOptions.some(option => option.data === data)) return;
          setLeague(data, list?.market === 'kakao' ? leagueName(data, 'kakao') : undefined); dismissNow();
        }}/></PanelSectionRow>
      <PanelSectionRow><ButtonItem layout="below" disabled={loading} onClick={() => void refreshLeagues()}>
        {loading ? '불러오는 중…' : '리그 목록 불러오기'}
      </ButtonItem></PanelSectionRow>
      <PanelSectionRow><DialogButton aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        style={{fontSize:14,margin:'6px 0',width:'100%'}}>{expanded ? '▴' : '▾'} 조회 세부 설정</DialogButton></PanelSectionRow>
      {expanded && <>
      <PanelSectionRow><ToggleField label="상세 옵션 복사" checked={advancedCopy}
        description="Ctrl+Alt+C로 고유 옵션의 변동 범위를 읽습니다. 복사가 안 되면 꺼 주세요."
        onChange={value => {
          advanced = value; setAdvancedCopy(value); save('advanced', value ? '1' : '0');
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="첫 조회 최소 기준" selectedOption={startingPercent} rgOptions={percentages}
        description="다음 아이템부터 적용합니다. 아이템 레벨과 소켓 수는 유지합니다."
        onChange={({data}) => {
          const value = validPercent(data);
          if (!value || value === defaultPercent) return;
          defaultPercent = value;
          setStartingPercent(value);
          save('percent', String(value));
        }}/></PanelSectionRow>
      <PanelSectionRow><DropdownItem label="화폐·룬 표시 단위" selectedOption={preferredUnit} rgOptions={unitOptions}
        description="poe.ninja 추정가에만 적용합니다. 환산이 어려우면 자동 선택합니다."
        onChange={({data}) => {
          const choice = unitOptions.find(option => option.data === data);
          if (!choice || choice === unit) return;
          unit = choice;
          setPreferredUnit(unit.data);
          save('unit', unit.data);
        }}/></PanelSectionRow>
      </>}
    </>}
    <PanelSectionRow><div style={{ fontSize: 12, lineHeight: 1.55, color:'#afc2d0', marginTop:10 }}>
      조회 시 {advancedCopy ? 'Ctrl+Alt+C' : 'Ctrl+C'}로 클립보드를 바꾸고 공식 거래소에 검색 조건을 보냅니다. GGG와 무관한 비공식 도구입니다.
    </div></PanelSectionRow>
  </PanelSection>;
}

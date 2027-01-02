import { DialogButton, DropdownItem, Focusable, ToggleField } from '@decky/ui';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type Mod = { id: string; label: string; minimum: number; roll: number; step?: number; range?: string; flag?: boolean };
type Price = { currency: string; amount: number; priceType?: '~price' | '~b/o'; fee?: number; indexed?: number; stock?: number; corrupted?: boolean; twiceCorrupted?: boolean; mirrored?: boolean; sanctified?: boolean; details?: Record<string, string> };
// Only instant purchases carry a gold fee. ~price is an exact price and a plain ~b/o is negotiable.
const instant = (p: Price) => p.priceType === '~b/o' && p.fee != null;
const terms = (p: Price) => (instant(p) ? ' · 즉시 구입' : p.priceType === '~price' ? ' · 고정가' : p.priceType === '~b/o' ? ' · 제시가' : '')
  + (p.mirrored ? ' · 복제됨' : '') + (p.sanctified ? ' · 축성됨' : '');
const corruption = (p: Price) => p.twiceCorrupted ? ' · 두 번 타락' : p.corrupted == null ? '' : p.corrupted ? ' · 타락' : ' · 미타락';
type ExchangeValue = Price & { total: number; fullTotal?: number };
type Group = { currency: string; low: number; median: number; count: number; distinctCount?: number; distinctMedian?: number; medianText?: string; distinctMedianText?: string; singleSellerCount?: number; sellerCount?: number };
type Listings = {
  groups?: Group[];
  rows: Price[];
};
export type Quote = Partial<Listings> & {
  error?: string; captureExpired?: boolean; leagueMissing?: boolean; retryAfter?: number; retryAt?: number; checkedAt?: number; exchange?: ExchangeValue & { checkedAt?: number; alternatives?: ExchangeValue[] };
  rateLimit?: { remaining: number; seconds: number; retryAt?: number; source?: 'fetch' | 'shared' };
  matches?: number | null; excluded?: number; collapsed?: number; recent?: Listings; leagueLabel?: string;
};
export type TradeOptions = { currency: string; period: string; collapse: boolean; feeMax?: number };
export type Search = { selected: number[]; minimums: number[]; percent: number; options: TradeOptions; result?: Quote; estimate?: boolean; broader?: boolean };

const format = (value: number) => value.toLocaleString('ko-KR', { maximumSignificantDigits: 5 });
// A pair of thousandth rolls can average to a half-thousandth.
export const thresholdText = (value: number) => value.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
// Show exactly the digits that identify the number. A fixed limit would round a long price.
const askingPrice = (value: number) => value.toLocaleString('ko-KR', {
  maximumSignificantDigits: value.toExponential().replace(/e.*|\D/g, '').length || 1,
});
const goldFee = (p: Price, prefix = ' · ') => p.fee == null ? '' : prefix + '수수료 ' + askingPrice(p.fee) + ' 골드';

function listingAge(indexed?: number, checkedAt?: number) {
  if (!indexed || (checkedAt != null && indexed > checkedAt)) return '시간 미상';
  const minutes = Math.floor((Date.now() / 1000 - indexed) / 60);
  if (minutes < 0) return '시간 미상';
  if (minutes < 1) return '방금';
  if (minutes < 60) return minutes + '분 전';
  if (minutes < 1440) return Math.floor(minutes / 60) + '시간 전';
  return Math.floor(minutes / 1440) + '일 전';
}

export const checkedTime = (result?: Quote) => result?.exchange?.checkedAt ?? result?.checkedAt;
export const lifetimeMinutes = (result?: Quote) => result?.exchange ? 5 : 3;
function deadline(result?: Quote) {
  const checked = checkedTime(result);
  // Python timestamps have finer precision than the millisecond JS clock.
  return checked == null ? undefined : Math.floor(checked * 1000) + lifetimeMinutes(result) * 60000;
}

// A price stays expired even if the clock is set back afterwards.
const expiredQuotes = new WeakSet<Quote>();
export function canRestore(result?: Quote) {
  const end = deadline(result);
  const now = Date.now();
  if (result && end != null && now >= end) expiredQuotes.add(result);
  return !!result && !expiredQuotes.has(result) && end != null && now < end && end - now <= lifetimeMinutes(result) * 60000;
}

// Redraw once per expiry and on resume. Never poll or reissue a search.
export function useQuoteExpiry(current?: Quote, previous?: Quote, retryAt?: number, captureEnd?: number) {
  const [, redraw] = useState(0);
  const currentEnd = deadline(current), previousEnd = deadline(previous);
  const quotaEnd = current?.rateLimit?.retryAt;
  useEffect(() => {
    const deadlines = new Set([currentEnd, previousEnd, retryAt, captureEnd, quotaEnd && quotaEnd * 1000]);
    const refresh = () => redraw(n => n + 1);
    const timers: number[] = [];
    for (const end of deadlines) {
      if (end == null) continue;
      const delay = Math.max(0, Math.ceil(end - Date.now()));
      if (delay <= 0x7fffffff) timers.push(window.setTimeout(refresh, delay));
    }
    if (!timers.length) return;
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      timers.forEach(timer => window.clearTimeout(timer));
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [currentEnd, previousEnd, retryAt, captureEnd, quotaEnd]);
}

export function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return [hours && hours + '시간', minutes && minutes + '분', seconds % 60 && seconds % 60 + '초'].filter(Boolean).join(' ');
}

// When a wait ends, in milliseconds. The server time counts a reply that was delivered
// late, but a changed clock must not make the wait longer than it was.
export function retryEnd({ retryAfter = 0, retryAt }: { retryAfter?: number; retryAt?: number }) {
  const end = Date.now() + retryAfter * 1000;
  return Number.isFinite(retryAt) ? Math.min(end, retryAt! * 1000) : end;
}

export function retryTime(retryAt: number) {
  const date = new Date(Math.ceil(retryAt / 1000) * 1000);
  const sameDay = date.toDateString() === new Date(Date.now()).toDateString();
  const day = sameDay ? '' : date.toLocaleDateString('ko-KR') + ' ';
  return day + date.toLocaleTimeString('ko-KR', { hour12: false });
}

export function RetryNotice({ result, retryAt, waiting, captureEnd }: {
  result: Quote; retryAt: number; waiting: boolean; captureEnd?: number;
}) {
  // A long server delay can outlast the five-minute item capture.
  // An open window also keeps the league that the server just refused.
  const recapture = result.leagueMissing ||
    (captureEnd != null ? retryAt >= captureEnd : (result.retryAfter ?? 0) >= 300);
  const action = recapture
    ? '창을 닫고 아이템을 다시 선택하세요.' : '다시 조회하세요.';
  const delay = result.retryAfter && result.retryAfter >= 60 ? '요청 당시 대기 ' + duration(result.retryAfter) + ' · ' : '';
  return <div role="status" style={{ color: '#ffd3aa' }}>
    {waiting ? result.error + ' ' + delay + retryTime(retryAt) + ' 이후 ' : '대기 시간이 끝났습니다. '}{action}
  </div>;
}

// The backend adds a decimal text only when a number cannot hold the exact median.
const medianOf = (g: Group) => g.medianText ?? askingPrice(g.median);
const distinctMedianOf = (g: Group) => g.distinctMedian == null ? medianOf(g) : g.distinctMedianText ?? askingPrice(g.distinctMedian);

function medianCell(group?: Group, grouped = false) {
  if (!group) return '—';
  const count = grouped ? group.distinctCount ?? group.count : group.count;
  return (grouped ? distinctMedianOf(group) : medianOf(group)) + ' · ' + count + '건';
}

export function Comparison({ mods, previous, current, recentOnly, restore, describeOptions }: {
  describeOptions: (options: TradeOptions) => string;
  mods: Mod[]; previous: Search; current: Search; recentOnly: boolean; restore: (snapshot: Search) => void;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  if (!canRestore(previous.result) || !canRestore(current.result)) return null;
  const threshold = (search: Search, i: number) =>
    !search.selected.includes(i) ? '해제' : mods[i].flag ? '선택' : '≥ ' + thresholdText(search.minimums[i]);
  const changes = mods.flatMap((m, i) => {
    const before = threshold(previous, i), after = threshold(current, i);
    return before === after ? [] : [{ id: m.id, label: m.label, before, after }];
  });
  const from = describeOptions(previous.options), to = describeOptions(current.options);
  if (from !== to) changes.unshift({id:'trade', label:'거래소 조건', before:from, after:to});
  if (!changes.length) return null;
  const prices = (q?: Quote) => {
    const groups = (recentOnly ? q?.recent ?? q : q)?.groups ?? [];
    return new Map(groups.map(g => [g.currency, g]));
  };
  const before = prices(previous.result), after = prices(current.result);
  const currencies = Array.from(new Set([...before.keys(), ...after.keys()]));
  return <div ref={panel} style={{ marginTop: 8 }}>
    <Focusable flow-children="row" style={{display:'flex',gap:6}}>
      <DialogButton aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '비교 닫기' : '직전 조건과 비교'}</DialogButton>
      {open && <DialogButton onClick={() => restore(previous)}>직전 결과로 전환</DialogButton>}
    </Focusable>
    {open && <table style={{ width: '100%', tableLayout: 'fixed', fontSize: 14, overflowWrap: 'anywhere', textAlign: 'right' }}>
      <caption style={{ color: '#adc6da', textAlign: 'left', marginTop: 6 }}>
        {recentOnly ? '최근 24시간' : '조회 매물 전체'} · 중앙값과 매물 수
      </caption>
      <thead><tr><th style={{ width: '43%', textAlign: 'left' }}>화폐</th><th>직전</th><th>현재</th></tr></thead>
      <tbody>{currencies.map(currency => {
        const left = before.get(currency), right = after.get(currency);
        return <Fragment key={currency}>
          <tr>
            <th scope="row" style={{ textAlign: 'left' }}>{currency}</th>
            <td>{medianCell(left)}</td><td>{medianCell(right)}</td>
          </tr>
          {(left?.distinctCount != null || right?.distinctCount != null) &&
            <tr style={{ color: '#adc6da', fontSize: 13 }}>
              <th scope="row" style={{ textAlign: 'left', fontWeight: 400 }}>같은 판매자·같은 가격 묶음</th>
              <td>{medianCell(left, true)}</td><td>{medianCell(right, true)}</td>
            </tr>}
        </Fragment>;
      })}</tbody>
      <tbody>
        <tr style={{ color: '#adc6da' }}><th colSpan={3} style={{ textAlign: 'left' }}>달라진 검색 조건</th></tr>
        {changes.map(c => <tr key={c.id}>
          <th scope="row" style={{ textAlign: 'left', fontWeight: 400 }}>{c.label}</th>
          <td>{c.before}</td><td>{c.after}</td>
        </tr>)}
      </tbody>
    </table>}
  </div>;
}

// The same five values as _SCALED in price_check/trade.py.
export function QualityNote({ ids }: { ids: string[] }) {
  return ids.some(id => /^equipment\.(ar|ev|es|ward|spirit)$/.test(id)) ? <div style={{ color: '#ffd3aa', fontSize: 13 }}>
    방어 수치·정신력은 플러그인이 퀄리티 20%로 환산해 비교합니다. 퀄리티가 낮은 매물은 표시 수치가 설정값보다 낮을 수 있습니다. 거래소의 공식 계산 방식은 확인되지 않았습니다.
  </div> : null;
}

type ComparisonStats = { own: Map<string, string>; selected: string[] };
function ListingDetails({ rows, own, selected, checkedAt }: ComparisonStats & { rows: Price[]; checkedAt?: number }) {
  const [{ index, page }, select] = useState({ index: -1, page: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const row = rows[index];
  useLayoutEffect(() => {
    if (row) panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [row, page]);
  const first = rows.findIndex(p => p.details && Object.keys(p.details).length);
  if (first < 0) return null;
  const rank = (id: string) => selected.includes(id) ? 2 : own.has(id) ? 1 : 0;
  const entries = Object.entries(row?.details ?? {}).sort(([a], [b]) => rank(b) - rank(a));
  const missing = row ? selected.filter(id => !row.details?.[id]).length : 0;
  const pageSize = 4;
  const pages = Math.ceil(entries.length / pageSize);
  const visible = entries.slice(page * pageSize, (page + 1) * pageSize);
  const shared = visible.filter(([id]) => own.has(id));
  const other = visible.filter(([id]) => !own.has(id));
  return <div ref={panel} style={{ marginTop: 8 }}>
    <Focusable flow-children="row" style={{ display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(0, 1fr)', gap: 6 }}>
      <DialogButton aria-expanded={!!row} onClick={() => select({index: row ? -1 : first, page: 0})}>
        {row ? '상세 닫기' : '매물 상세 비교'}
      </DialogButton>
      {row && rows.length > 1 && <>
        <DialogButton onClick={() => select({index: (index + rows.length - 1) % rows.length, page: 0})}>이전 매물</DialogButton>
        <DialogButton onClick={() => select({index: (index + 1) % rows.length, page: 0})}>다음 매물</DialogButton>
      </>}
    </Focusable>
    {row && <>
      {rows.length > 3 && <DropdownItem label="매물 바로 선택" selectedOption={index}
        rgOptions={rows.map((p, i) => ({ data: i, label: `${i + 1}. ${askingPrice(p.amount)} ${p.currency}${goldFee(p)}${p.details ? '' : ' · 상세 없음'}` }))}
        onChange={({data}) => {
          const target = rows.findIndex((_, i) => String(i) === String(data));
          if (target >= 0) select({index: target, page: 0});
        }}/>}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
        gap: '2px 12px', margin: '6px 0', padding: '5px 9px', background: '#08151f', borderRadius: 4 }}>
        <span>현재 매물 가격　<strong style={{ color: '#ffda92', fontSize: 21 }}>{askingPrice(row.amount)} {row.currency}</strong></span>
        <span style={{ color: '#adc6da' }}>매물 {index + 1}/{rows.length}{terms(row)}{corruption(row)}{goldFee(row)} · {listingAge(row.indexed, checkedAt)}</span>
      </div>
      {pages > 1 && <Focusable flow-children="row" style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 6 }}>
        <DialogButton onClick={() => select({index, page: (page + pages - 1) % pages})}>이전 항목</DialogButton>
        <DialogButton onClick={() => select({index, page: (page + 1) % pages})}>
          항목 {page + 1}/{pages} · {page + 1 === pages ? '첫 항목으로' : '다음 항목'}
        </DialogButton>
      </Focusable>}
      {!!entries.length && missing > 0 && <div style={{ color: '#ffd3aa', fontSize: 14 }}>
        선택한 조건 중 {missing}개는 매물 상세에서 수치를 확인할 수 없습니다.
      </div>}
      {!!shared.length && <table style={{ width: '100%', tableLayout: 'fixed', textAlign: 'left', fontSize: 14 }}>
        <thead style={{color:'#c0d4e3'}}><tr><th>내 아이템</th><th>매물</th></tr></thead>
        <tbody>{shared.map(([id, label]) =>
          <tr key={id}><td style={{background:'#203645',padding:'5px 8px'}}>{own.get(id)}</td>
            <td style={{background:'#1b3a3e',color:'#a2f2da',padding:'5px 8px'}}>{label}</td></tr>)}</tbody>
      </table>}
      {!!other.length && <div style={{ color: '#adc6da', fontSize: 14 }}>
        매물에서 확인한 {shared.length ? '추가 ' : ''}항목
        {other.map(([id, label]) => <div key={id}>{label}</div>)}
      </div>}
      <QualityNote ids={shared.map(([id]) => id).filter(id => selected.includes(id))}/>
      {!entries.length && <div>이 매물은 상세 수치를 확인할 수 없습니다.</div>}
    </>}
  </div>;
}

function PriceSteps({ group, rows }: { group: Group; rows: Price[] }) {
  if (group.count < 2) return null;
  const offers = rows.filter(p => p.currency === group.currency);
  const lowest = offers.filter(p => p.amount === group.low).length;
  const next = Math.min(...offers.filter(p => p.amount > group.low).map(p => p.amount));
  const buyout = Math.min(...offers.filter(instant).map(p => p.amount));
  return <div style={{color:'#adc6da',fontSize:14}}>
    최저가 {lowest}건{Number.isFinite(next) && ` · 다음 호가 ${askingPrice(next)}`}
    {Number.isFinite(buyout) && buyout > group.low && ` · 즉시 구입 최저가 ${askingPrice(buyout)}`}
  </div>;
}

export function Result({ result, own, selected, stack, maxStack, priceCurrency, officialOnly, unit, previousHasOlder, recentOnly, setRecentOnly }: ComparisonStats & {
  result: Quote; stack?: number; maxStack?: number; priceCurrency?: string; officialOnly?: boolean; unit?: string;
  previousHasOlder: boolean; recentOnly: boolean; setRecentOnly: (on: boolean) => void;
}) {
  if (result.error) return <div role="alert" style={{ color: '#ffd3aa' }}>{result.error}</div>;
  const ex = result.exchange;
  if (ex) {
    const rates = [ex, ...(ex.alternatives ?? [])];
    const main = rates.find(rate => rate.currency === unit) ?? ex;
    // Without an exact total, drop the binary noise of the product so that it rounds like a decimal one.
    const full = maxStack && stack && maxStack !== stack
      ? main.fullTotal ?? Number((maxStack * main.amount).toPrecision(15)) : undefined;
    return <>
      <div style={{ color: '#7de5c4', fontSize: 22 }}>{format(main.total)} {main.currency}</div>
      <div>{stack && stack === maxStack && '최대 중첩 '}{stack}개 합계 · 개당 {format(main.amount)} {main.currency} · poe.ninja 추정가</div>
      {full != null && full > 0 && full < 1e16 && <div style={{ color: '#adc6da' }}>
        최대 중첩 {maxStack}개 추정가 · {format(full)} {main.currency}
      </div>}
      {unit && unit !== main.currency && <div style={{ color:'#ffd3aa',fontSize:13 }}>
        {unit} 환산값이 없어 {main.currency} 기준으로 표시합니다.
      </div>}
      {rates.length > 1 && <div style={{ color: '#adc6da', marginTop: 5 }}>
        다른 단위로 본 합계　{rates.filter(rate => rate !== main).map(rate =>
          format(rate.total) + ' ' + rate.currency).join(' / ')}
      </div>}
    </>;
  }
  if (!result.rows?.length) return <div>{result.matches || result.excluded
    ? (result.matches ? `검색 결과 ${result.matches.toLocaleString('ko-KR')}건 중 ` : '') + '조회한 매물에서 가격을 확인할 수 없습니다.'
    : officialOnly ? '가격이 표시된 공식 매물이 없습니다. 리그를 확인해 주세요.'
    : stack ? '이 리그에서 가격이 표시된 공식 매물을 찾지 못했습니다. 필요하면 poe.ninja 환산을 선택하세요.'
    : selected.length ? '가격이 표시된 매물이 없습니다. 리그를 확인하거나 옵션을 줄여 보세요.'
    : '가격이 표시된 매물이 없습니다. 선택한 리그와 아이템 종류를 확인해 주세요.'}</div>;
  const subset = recentOnly ? result.recent : undefined;
  const rows = subset?.rows ?? result.rows;
  const unverified = (result.excluded ?? 0) - (result.collapsed ?? 0);
  const unusual = priceCurrency === 'any' && rows.length >= 4 ? rows.filter(p =>
    !['카오스 오브', '엑잘티드 오브', '신성한 오브'].includes(p.currency) &&
    !(p.amount < 30 && ['확장의 오브', '제왕의 오브', '진화의 오브'].includes(p.currency))).length : 0;
  const undated = result.rows.filter(row => !row.indexed || (result.checkedAt != null && row.indexed > result.checkedAt)).length;
  return <>
    <div style={{color:'#c3d5e4',fontSize:13}}>{subset ? `낮은 호가 ${result.rows.length}건 중 최근 ${rows.length}건` : <>
      {result.matches != null && `검색 ${result.matches.toLocaleString('ko-KR')}건 중 `}낮은 호가 {rows.length}건
    </>} 기준 · 실제 체결가는 다를 수 있습니다.</div>
    {!!result.collapsed && <div style={{color:'#adc6da',fontSize:13}}>
      판매자별 한 건만 선택해 같은 판매자의 추가 매물 {result.collapsed}건을 제외했습니다.
    </div>}
    {unverified > 0 && <div style={{color:'#ffd3aa',fontSize:13}}>
      상세 조회에서 가격이나 조건을 확인하지 못한 {unverified}건은 계산에서 제외했습니다.
    </div>}
    {stack && <div style={{color:'#ffda92'}}>일반 거래소에 등록된 호가입니다. 등록 수량은 판매자 재고입니다.</div>}
    {unusual * 2 > rows.length && <div style={{color:'#ffd3aa',fontSize:13}}>
      낮은 호가 {rows.length}건 중 {unusual}건은 드문 화폐나 수량으로 표시됩니다. 매물 가격 화폐를 지정해 비교해 보세요.
    </div>}
    {(subset ?? result).groups?.map(g => <div key={g.currency} style={{background:'#0a1925',padding:'9px 12px',marginTop:8,borderRadius:5}}>
      <div style={{display:'flex',alignItems:'center',gap:'2px 12px',flexWrap:'wrap',justifyContent:'space-between'}}>
        <span style={{fontSize:16,fontWeight:600}}>{g.currency} <span style={{fontSize:13,color:'#b1ccdf'}}>{g.count}건{g.sellerCount != null && ` · 판매자 ${g.sellerCount}명`}</span></span>
        <span style={{color:'#c3d5e4',fontSize:14}}>최저 <strong style={{fontSize:19,color:'#89ebcb'}}>{askingPrice(g.low)}</strong>　중앙값 <strong style={{fontSize:19,color:'#ffda92'}}>{medianOf(g)}</strong></span>
      </div>
      <PriceSteps group={g} rows={rows}/>
      {g.distinctMedian != null && <div style={{ color: '#adc6da', fontSize: 14 }}>
        같은 판매자·같은 가격을 묶으면 {g.distinctCount}건 · 중앙값 {distinctMedianOf(g)}
      </div>}
      {g.singleSellerCount != null
        ? <div style={{color:'#ffd3aa',fontSize:13}}>한 판매자의 매물이 {g.count}건 중 {g.singleSellerCount}건입니다. 다른 판매자의 가격도 확인하세요.</div>
        : (g.distinctCount ?? g.count) < 3 && <span style={{ color: '#ffd3aa', fontSize: 13 }}> 비교할 매물이 적습니다.</span>}
    </div>)}
    {(result.recent || previousHasOlder || recentOnly) && <ToggleField checked={recentOnly} onChange={setRecentOnly}
      label={`조회 당시 24시간 이내 등록 매물만 보기 (${result.recent?.rows.length ?? rows.length}건) · 받은 결과 기준`}/>}
    {subset && undated > 0 && <div style={{color:'#adc6da',fontSize:13}}>등록 시각을 확인할 수 없는 {undated}건은 최근 매물에서 제외했습니다.</div>}
    {subset && !rows.length && <div>조회한 매물 중 최근 등록이 확인된 건이 없습니다.</div>}
    <ListingDetails key={String(result.checkedAt) + recentOnly} rows={rows} own={own} selected={selected} checkedAt={result.checkedAt}/>
    <div style={{ display: 'grid', gridTemplateColumns: stack ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 215px), 1fr))', columnGap:18, marginTop: 6, fontSize: 14 }}>
      {rows.map((p, i) => <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding:'4px 0',borderBottom:'1px solid #294052' }}>
        <span style={{ minWidth: 0 }}>{askingPrice(p.amount)} {p.currency}{terms(p)}{corruption(p)}
          {p.fee != null && <span style={{display:'block',color:'#d7be91',fontSize:13}}>{goldFee(p, '')}</span>}
        </span>
        {stack && <span>{p.stock == null ? '수량 미확인' : '등록 수량 ' + p.stock + '개'}</span>}
        <span style={{ color: '#a8c1d2', whiteSpace: 'nowrap' }}>{listingAge(p.indexed, result.checkedAt)}</span>
      </div>)}
    </div>
  </>;
}

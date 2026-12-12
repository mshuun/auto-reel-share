import { GROUP_BATCH_SIZE, groupSignature, selectAI } from './ai-config.js';

// USD per million input, output and cached input tokens at standard speed.
const rates = {
  'gpt-6-luna': [0.10, 0.50, 0.01],
  'gpt-6.1-terra': [1, 5, 0.05],
  'gpt-6.2-sol': [2, 10, 0.10],
  'gpt-6.2-astra': [8, 40, 0.40]
};
const audioPerMinute = 0.0045;
const ultraPromotionEnds = Date.parse('2027-03-01T00:00:00-08:00');
const reservationLifetime = 5 * 60_000;
const positive = number => Number.isFinite(number) && number > 0 ? number : 0;

function price(request, tokens = {}) {
  if (request.kind === 'transcription') return request.seconds * audioPerMinute / 60;
  if (!Object.hasOwn(rates, request.model)) return null;
  const [input, output, read] = rates[request.model];
  const speed = request.serviceTier === 'ultrafast' ? (request.at < ultraPromotionEnds ? 3 : 6)
    : request.serviceTier === 'fast' ? 2 : 1;
  const { inputTokens, outputTokens, cachedTokens = 0, writtenTokens = 0 } = tokens;
  const regular = inputTokens - cachedTokens - writtenTokens;
  return ((regular + 1.25 * writtenTokens) * input + cachedTokens * read + outputTokens * output) * speed / 1e6;
}

function allowance(request) {
  // Use byte length as a conservative text token estimate. Reserve extra space
  // for schema overhead, low-detail images and possible cache writes.
  const inputTokens = request.textBytes + 256 + 1024 * request.frames;
  return price(request, { inputTokens, outputTokens: request.maxOutputTokens, writtenTokens: inputTokens });
}

function actual(request, result) {
  const usage = result.usage;
  const measured = Number.isFinite(usage?.input_tokens) && Number.isFinite(usage?.output_tokens);
  const rejected = result.status >= 400 && result.status < 500 && !measured;
  const empty = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, writtenTokens: 0, seconds: 0 };
  if (rejected) return { ...empty, cost: 0, estimated: false };
  if (request.kind === 'transcription') {
    const seconds = positive(usage?.seconds) || request.seconds;
    return { ...empty, seconds, cost: price({ ...request, seconds }), estimated: !positive(usage?.seconds) };
  }
  if (!measured) {
    // A timeout or worker restart does not prove the server discarded the request.
    if (!result.outputBytes) return { ...empty, cost: request.reserved, estimated: true };
    const inputTokens = Math.ceil(request.textBytes / 3) + 256 * request.frames;
    const outputTokens = Math.min(request.maxOutputTokens, Math.ceil(result.outputBytes / 3));
    return { ...empty, inputTokens, outputTokens, cost: price(request, { inputTokens, outputTokens }), estimated: true };
  }
  const inputTokens = positive(usage.input_tokens);
  const outputTokens = positive(usage.output_tokens);
  const details = usage.input_tokens_details;
  const cachedTokens = Math.min(inputTokens, positive(details?.cached_tokens));
  const writtenTokens = Math.min(inputTokens - cachedTokens,
    positive(details?.cache_write_tokens ?? details?.cache_creation_tokens));
  const tokens = { inputTokens, outputTokens, cachedTokens, writtenTokens };
  return { ...empty, ...tokens, cost: price(request, tokens), estimated: false };
}

function bucket(id) {
  return { id, cost: 0, calls: 0, summary: 0, classification: 0, transcription: 0,
    summaryCost: 0, classificationCost: 0, transcriptionCost: 0, retries: 0, retryCost: 0,
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, writtenTokens: 0, seconds: 0, estimated: 0, unpriced: 0 };
}

function periods(app, now) {
  const date = new Date(now);
  const month = date.getFullYear() + '-' + (date.getMonth() + 1);
  return { today: month + '-' + date.getDate(), month, run: app.run?.id ?? null };
}

function current(usage, period, id) {
  return usage?.[period]?.id === id ? usage[period] : bucket(id);
}

function budget(app, now, next = 0) {
  const ids = periods(app, now);
  const today = current(app.usage, 'today', ids.today);
  const month = current(app.usage, 'month', ids.month);
  let reserved = 0, reservedToday = 0;
  for (const item of Object.values(app.usage?.pending ?? {})) {
    if (item.month === ids.month) reserved += item.reserved ?? 0;
    if (item.today === ids.today) reservedToday += item.reserved ?? 0;
  }
  const daily = positive(app.settings?.dailyBudget);
  const monthly = positive(app.settings?.monthlyBudget);
  const over = (amount, limit) => limit && (amount >= limit - 1e-12 || amount + next > limit + 1e-12);
  const overMonth = over(month.cost + reserved, monthly);
  const overDay = over(today.cost + reservedToday, daily);
  const blocked = Boolean(overDay || overMonth);
  let retryAt = null;
  if (blocked) {
    const date = new Date(now);
    // A competing reservation can settle for less. Only settled costs justify
    // waiting past tomorrow for the monthly reset.
    if (over(month.cost, monthly)) date.setMonth(date.getMonth() + 1, 1);
    else date.setDate(date.getDate() + 1);
    retryAt = date.setHours(0, 0, 0, 0);
    if (reserved && !over(today.cost, daily) && !over(month.cost, monthly)) {
      retryAt = Math.min(retryAt, now + 30_000);
    }
  }
  return { today, month, run: current(app.usage, 'run', ids.run), reserved, blocked, retryAt };
}

function budgetError(message, retryAt) {
  return Object.assign(new Error(message), { code: 'budget', retryable: false, retryAt });
}

// Call from the same serialized storage transaction as the budget check.
export function reserve(app, request, now = Date.now()) {
  recoverUsage(app, now);
  const { kind, model, serviceTier, runId, retry, seconds, textBytes, frames, maxOutputTokens } = request;
  const record = { ...periods(app, now), at: now, run: runId === undefined ? app.run?.id ?? null : runId,
    kind, model, serviceTier, retry, seconds: positive(seconds), textBytes: positive(textBytes),
    frames: positive(frames), maxOutputTokens: positive(maxOutputTokens) };
  record.reserved = allowance(record);
  if (record.reserved == null && (app.settings?.dailyBudget > 0 || app.settings?.monthlyBudget > 0)) {
    throw budgetError('요금을 알 수 없는 모델입니다. 예산을 적용하려면 목록의 모델을 선택해 주세요.', null);
  }
  const check = budget(app, now, record.reserved ?? 0);
  if (check.blocked) throw budgetError('남은 AI 예산이 부족해 분석 요청을 보류했습니다.', check.retryAt);
  const token = crypto.randomUUID();
  app.usage.pending[token] = record;
  return token;
}

export function settle(app, token, result, now = Date.now()) {
  const record = app.usage?.pending?.[token];
  if (!record) return false;
  const bill = actual(record, result);
  const cost = bill.cost ?? 0;
  for (const [period, id] of Object.entries(periods(app, now))) {
    if (record[period] !== id || id == null) continue;
    const total = app.usage[period] = current(app.usage, period, id);
    total.calls++;
    total[record.kind]++;
    total[record.kind + 'Cost'] += cost;
    total.cost += cost;
    for (const field of ['inputTokens', 'outputTokens', 'cachedTokens', 'writtenTokens', 'seconds']) {
      total[field] += bill[field];
    }
    if (record.retry) {
      total.retries++;
      total.retryCost += cost;
    }
    if (bill.estimated) total.estimated++;
    if (bill.cost == null) total.unpriced++;
  }
  delete app.usage.pending[token];
  return true;
}

export function recoverUsage(app, now = Date.now(), force = false) {
  let changed = !app.usage?.pending;
  app.usage ??= {};
  app.usage.pending ??= {};
  for (const [token, item] of Object.entries(app.usage.pending)) {
    if (!force && now - item.at < reservationLifetime) continue;
    settle(app, token, {}, now);
    changed = true;
  }
  return changed;
}

// Before capture there are no token counts. Assume typical short captions,
// up to 12 seconds of audio, and one analysis pass without retries or cache hits.
function estimateReel(app, now) {
  const { sources = { caption: true, frame: true }, scanSeconds = 10 } = app.settings ?? {};
  const ai = { ...selectAI(app), at: now };
  if (!Object.hasOwn(rates, ai.model)) return null;
  const frames = (sources.frame ? 1 : 0) + (sources.extraFrames ? 3 : 0);
  const seconds = sources.audio ? Math.min(scanSeconds, 12) : 0;
  const text = (sources.caption ? 150 : 0) + (sources.comments ? 600 : 0) + (seconds ? 100 : 0);
  let cost = seconds * audioPerMinute / 60;
  cost += price(ai, { inputTokens: 350 + text + 256 * frames, outputTokens: 180 });
  const unique = [...new Set(app.groups.map(groupSignature))];
  for (let offset = 0; offset < unique.length; offset += GROUP_BATCH_SIZE) {
    const groups = unique.slice(offset, offset + GROUP_BATCH_SIZE);
    let inputTokens = 540 + text;
    for (const signature of groups) inputTokens += Math.ceil(new TextEncoder().encode(signature).length / 3) + 12;
    cost += price(ai, { inputTokens, outputTokens: 84 * groups.length });
  }
  return cost;
}

export function usageView(app, now = Date.now()) {
  const perReel = estimateReel(app, now);
  return { ...budget(app, now), perReel, projected: perReel == null ? null : perReel * (app.settings?.scanLimit ?? 10) };
}
